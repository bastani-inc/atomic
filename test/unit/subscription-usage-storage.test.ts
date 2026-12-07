import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { drainPendingOAuthRotations, OAUTH_REFRESH_LOCK_HOLD_MS, OAUTH_REFRESH_TIMEOUT_MS } from "@bastani/atomic-ai";
import { test, vi } from "vitest";
import { AuthStorage } from "../../packages/coding-agent/src/core/auth-storage.js";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.js";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import {
	type StoredUsage,
	setUsageObservationStore,
	UsageObservationStore,
	usageObservationStore,
} from "../../packages/coding-agent/src/core/storage/session/usage-observations.js";
import { type AccountUsage, loadAccountUsage } from "../../packages/coding-agent/src/core/subscription-usage.js";
import { withSelectedUsageStore } from "../../packages/coding-agent/src/core/subscription-usage-storage.js";
import { getFixtureModel } from "../helpers/catalog-model-fixtures.js";
import {
	fileExists,
	makeTempDirectory,
	moduleDir,
	readStreamText,
	removeTempDirectory,
	spawnProcess,
	writeFileEnsuringDir,
} from "../helpers/runtime.js";

const oauth = (access: string) => ({
	type: "oauth" as const,
	access,
	refresh: `${access}-refresh`,
	expires: Date.now() + 3_600_000,
});

async function fixture() {
	const root = makeTempDirectory("atomic-usage-identity-");
	const authPath = join(root, "auth.json");
	const first = oauth("sk-ant-oat-fixture-first");
	await writeFileEnsuringDir(authPath, JSON.stringify({ anthropic: first }));
	const sessionPath = join(root, "session.sqlite");
	const db = await openNodeSqliteDatabase(sessionPath);
	const store = new UsageObservationStore(db);
	async function openRuntime() {
		const credentials = await AuthStorage.createAsync(authPath);
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false });
		setUsageObservationStore(runtime, store);
		return { credentials, runtime };
	}
	return {
		root,
		sessionPath,
		db,
		first,
		store,
		openRuntime,
		async close() {
			await db.close();
			removeTempDirectory(root);
		},
	};
}

/**
 * `loadAccountUsage` bounds each step that reads or writes shared usage storage and reports no stored figures when a
 * step runs out of its budget, which can happen on a heavily loaded test runner. Load again until `settled` accepts
 * the result, for up to 20 seconds.
 */
async function loadUsageUntil(
	load: () => Promise<AccountUsage>,
	settled: (usage: AccountUsage) => boolean | Promise<boolean>,
): Promise<AccountUsage> {
	const deadline = performance.now() + 20_000;
	for (;;) {
		const usage = await load();
		if ((await settled(usage)) || performance.now() >= deadline) return usage;
	}
}

test("opaque logins get one id at concurrent first use, preserve it on refresh and replace it on re-login (#6849)", async () => {
	const f = await fixture();
	const { runtime, credentials } = await f.openRuntime();
	const peer = await f.openRuntime();
	vi.stubEnv("ATOMIC_OFFLINE", "1");
	try {
		await loadUsageUntil(
			async () =>
				(
					await Promise.all([loadAccountUsage(runtime, "anthropic"), loadAccountUsage(peer.runtime, "anthropic")])
				)[0],
			async () => (await credentials.read("anthropic"))?.usageObservationId !== undefined,
		);
		const stamped = await credentials.read("anthropic");
		assert.match(stamped?.usageObservationId ?? "", /^[a-f0-9-]{36}$/);
		assert.equal((await peer.credentials.read("anthropic"))?.usageObservationId, stamped?.usageObservationId);
		vi.stubEnv("ATOMIC_OFFLINE", "0");
		const previous = await loadUsageUntil(
			() =>
				loadAccountUsage(runtime, "anthropic", undefined, {
					fetch: Object.assign(
						async () => Response.json({ seven_day: { utilization: 37, resets_at: null } }),
						fetch,
					),
				}),
			async () => (await f.db.all("SELECT account_key FROM session_usage_observations")).length > 0,
		);
		assert.equal(previous.status, "ready");
		const request = vi.spyOn(globalThis, "fetch");
		try {
			for (const token of ["sk-ant-oat-fixture-rotated", "sk-ant-oat-fixture-rotated-again"]) {
				await credentials.modify("anthropic", async (current) =>
					current?.type === "oauth" ? { ...current, expires: 0 } : undefined,
				);
				request.mockImplementationOnce(async (input) => {
					assert.equal(String(input), "https://platform.claude.com/v1/oauth/token");
					return Response.json({
						access_token: token,
						refresh_token: `${token}-refresh`,
						expires_in: 3_600,
						scope: "user:profile user:inference",
					});
				});
				assert.equal((await runtime.getAuth("anthropic"))?.auth.apiKey, token);
				assert.equal((await credentials.read("anthropic"))?.usageObservationId, stamped?.usageObservationId);
			}
		} finally {
			request.mockRestore();
		}
		vi.stubEnv("ATOMIC_OFFLINE", "1");
		const afterRefresh = await loadUsageUntil(
			() => loadAccountUsage(peer.runtime, "anthropic"),
			(usage) => usage.status === "ready",
		);
		assert(afterRefresh.status === "ready");
		assert.equal(afterRefresh.windows[0]?.usedPercent, 37);
		await runtime.saveCredential(
			"anthropic",
			{ ...oauth("sk-ant-oat-fixture-second"), usageObservationId: stamped?.usageObservationId },
			{ refreshCatalog: false },
		);
		const afterLogin = await loadAccountUsage(peer.runtime, "anthropic");
		assert.equal(afterLogin.availability, "unavailable");
		assert.notEqual((await credentials.read("anthropic"))?.usageObservationId, stamped?.usageObservationId);
	} finally {
		vi.unstubAllEnvs();
		await f.close();
	}
});

test("a late OAuth refresh keeps the usage identity stamped by a separate process (#6865)", async () => {
	const f = await fixture();
	const { runtime, credentials } = await f.openRuntime();
	const started = Promise.withResolvers<void>();
	const response = Promise.withResolvers<Response>();
	const callerDeadline = new AbortController();
	const lockDeadline = new AbortController();
	const realTimeout = AbortSignal.timeout;
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		if (ms === OAUTH_REFRESH_TIMEOUT_MS) return callerDeadline.signal;
		if (ms === OAUTH_REFRESH_LOCK_HOLD_MS) return lockDeadline.signal;
		return realTimeout(ms);
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		assert.equal(String(input), "https://platform.claude.com/v1/oauth/token");
		started.resolve();
		return response.promise;
	});
	try {
		vi.stubEnv("ATOMIC_OFFLINE", "0");
		await credentials.modify("anthropic", async () => ({ ...f.first, expires: 0 }));
		const refresh = runtime.getAuth("anthropic");
		const rejected = assert.rejects(refresh, /OAuth refresh failed for anthropic/);
		await started.promise;
		callerDeadline.abort(new DOMException("Caller timed out", "TimeoutError"));
		await rejected;
		lockDeadline.abort(new DOMException("Provider lock timed out", "TimeoutError"));
		const stamp = spawnProcess(
			[
				process.execPath,
				"--input-type=module",
				"-e",
				`import { getSubscriptionUsage } from "@bastani/atomic";
			const { accounts } = await getSubscriptionUsage({ accounts: ["anthropic"] });
			if (accounts[0]?.reason !== "offline") throw new Error(JSON.stringify(accounts));`,
			],
			{
				cwd: join(moduleDir(import.meta.url), "../../packages/coding-agent"),
				env: {
					...process.env,
					ATOMIC_CODING_AGENT_DIR: f.root,
					ATOMIC_OFFLINE: "1",
					ATOMIC_SESSIONS_STORAGE: JSON.stringify({ path: f.sessionPath }),
				},
				stderr: "pipe",
			},
		);
		const [status, stderr] = await Promise.all([stamp.exited, readStreamText(stamp.stderr)]);
		assert.equal(status, 0, stderr);
		const stamped = await credentials.read("anthropic");
		assert.match(stamped?.usageObservationId ?? "", /^[a-f0-9-]{36}$/);

		response.resolve(
			Response.json({ access_token: "sk-ant-oat-late", refresh_token: "refresh-late", expires_in: 3_600 }),
		);
		assert.equal(await drainPendingOAuthRotations(), true);
		const saved = await credentials.read("anthropic");
		assert(saved?.type === "oauth");
		assert.equal(saved.refresh, "refresh-late");
		assert.equal(saved.usageObservationId, stamped?.usageObservationId);
	} finally {
		lockDeadline.abort();
		response.resolve(new Response(null, { status: 500 }));
		await drainPendingOAuthRotations();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await f.close();
	}
});

const prompt = { messages: [{ role: "user" as const, content: "hi", timestamp: 1 }] };
const reply = 'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n';

test("a stalled usage write may fail after the model has returned successfully (#6849)", async () => {
	const f = await fixture();
	const { credentials, runtime } = await f.openRuntime();
	await runtime.saveCredential("openai", oauth("opaque-fixture"), { refreshCatalog: false });
	// An opaque login's usage is keyed by its login id. Stamp it up front so the response keys its observation at once
	// and always reaches the stalled write.
	await credentials.modify("openai", async (current) => current && { ...current, usageObservationId: randomUUID() });
	const entered = Promise.withResolvers<void>();
	const rejectWrite = Promise.withResolvers<void>();
	const blocked = vi.spyOn(f.store, "write").mockImplementation(async () => {
		entered.resolve();
		await rejectWrite.promise;
		throw new Error("usage store failed");
	});
	try {
		const result = runtime
			.streamSimple(getFixtureModel("openai", "gpt-5"), prompt, {
				fetch: Object.assign(
					async () =>
						new Response(reply, {
							headers: { "content-type": "text/event-stream", "x-codex-primary-used-percent": "37" },
						}),
					fetch,
				),
			})
			.result();
		assert.equal((await result).stopReason, "stop");
		await entered.promise;
		assert.equal(blocked.mock.calls.length, 1);
	} finally {
		rejectWrite.resolve();
		await f.store.drain();
		await f.close();
	}
});

/** `database`, where every `transaction` and `batch` call made while `slow()` holds starts `delayMs` late. */
function slowWrites(database: SqliteDatabase, slow: () => boolean, delayMs: number): SqliteDatabase {
	return new Proxy(database, {
		get(target, key) {
			const value = Reflect.get(target, key, target) as unknown;
			if (typeof value !== "function") return value;
			if ((key !== "transaction" && key !== "batch") || !slow()) return value.bind(target);
			return async (...args: unknown[]) => {
				await new Promise((resolve) => setTimeout(resolve, delayMs));
				return value.apply(target, args);
			};
		},
	});
}

const observedUsage: StoredUsage = {
	observedAt: Date.parse("2025-02-01T10:00:00Z"),
	details: { windows: [{ label: "Session", usedPercent: 37, durationSeconds: 18_000, resetsAt: null }] },
};

test("closing the session store keeps a usage observation whose first write is slow (#6849)", async () => {
	const root = makeTempDirectory("atomic-usage-close-");
	const path = join(root, "session.sqlite");
	const database = await openNodeSqliteDatabase(path);
	let slow = false;
	try {
		const store = await SqlSessionStore.open(slowWrites(database, () => slow, 400));
		// Each of the observation's two commits, the table's first and the row's, is answered 400 ms late.
		slow = true;
		usageObservationStore(store)?.enqueue("openai", async () => ["account-key", observedUsage]);
		await store.close();
	} finally {
		await database.close();
	}
	const reopened = await openNodeSqliteDatabase(path);
	try {
		assert.deepEqual(await new UsageObservationStore(reopened).read("account-key"), observedUsage);
	} finally {
		await reopened.close();
		removeTempDirectory(root);
	}
});

test("closing the session store also keeps a usage observation queued while it waits (#6849)", async () => {
	const root = makeTempDirectory("atomic-usage-close-");
	const path = join(root, "session.sqlite");
	const database = await openNodeSqliteDatabase(path);
	let slow = false;
	try {
		const writing = Promise.withResolvers<void>();
		const store = await SqlSessionStore.open(
			slowWrites(
				database,
				() => {
					if (slow) writing.resolve();
					return slow;
				},
				400,
			),
		);
		slow = true;
		const usage = usageObservationStore(store);
		usage?.enqueue("openai", async () => ["first-account", observedUsage]);
		const closed = store.close();
		await writing.promise;
		// A response that arrives while the session closes and its first observation is still being saved.
		usage?.enqueue("openai-codex", async () => ["second-account", { ...observedUsage, observedAt: 2 }]);
		await closed;
	} finally {
		await database.close();
	}
	const reopened = await openNodeSqliteDatabase(path);
	try {
		const stored = new UsageObservationStore(reopened);
		assert.deepEqual(
			[await stored.read("first-account"), await stored.read("second-account")],
			[observedUsage, { ...observedUsage, observedAt: 2 }],
		);
	} finally {
		await reopened.close();
		removeTempDirectory(root);
	}
});

test("closing the session store does not wait out a usage write the store refuses (#6849)", async () => {
	const root = makeTempDirectory("atomic-usage-close-");
	const database = await openNodeSqliteDatabase(join(root, "session.sqlite"));
	let down = false;
	const refusing = new Proxy(database, {
		get(target, key) {
			const value = Reflect.get(target, key, target) as unknown;
			if (typeof value !== "function") return value;
			if ((key === "transaction" || key === "batch") && down)
				return async () => {
					throw new Error("database is locked");
				};
			return value.bind(target);
		},
	});
	const warning = vi.spyOn(process, "emitWarning");
	try {
		const store = await SqlSessionStore.open(refusing);
		down = true;
		usageObservationStore(store)?.enqueue("openai", async () => ["account-key", observedUsage]);
		const started = performance.now();
		await store.close();
		const closedAfterMs = performance.now() - started;
		assert.ok(closedAfterMs < 5_000, `close waited ${closedAfterMs} ms`);
		assert.deepEqual(
			warning.mock.calls.filter(([, options]) => JSON.stringify(options).includes("ATOMIC_USAGE_NOT_SAVED")),
			[],
		);
	} finally {
		warning.mockRestore();
		await database.close();
		removeTempDirectory(root);
	}
});

/** `database`, where every statement and transaction stays pending forever: a store that stopped answering. */
function stuckDatabase(database: SqliteDatabase): SqliteDatabase {
	return new Proxy(database, {
		get(target, key) {
			const value = Reflect.get(target, key, target) as unknown;
			if (typeof value !== "function") return value;
			return ["exec", "run", "get", "all", "transaction", "batch"].includes(String(key))
				? () => new Promise(() => {})
				: value.bind(target);
		},
	});
}

const debugModule = "../../packages/coding-agent/src/core/debug.ts";

test("closing stops waiting for a usage write that never finishes after 5 seconds and warns once (#6849)", async () => {
	const root = makeTempDirectory("atomic-usage-close-");
	const database = await openNodeSqliteDatabase(join(root, "session.sqlite"));
	const store = new UsageObservationStore(stuckDatabase(database));
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	vi.stubEnv("ATOMIC_CODING_AGENT_DIR", root);
	vi.stubEnv("ATOMIC_DEBUG", "1");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		store.enqueue("openai", async () => ["account-key", observedUsage]);
		let drained = false;
		const drain = store.drain().then(() => {
			drained = true;
		});
		await vi.advanceTimersByTimeAsync(4_999);
		assert.equal(drained, false);
		assert.equal(warning.mock.calls.length, 0);
		await vi.advanceTimersByTimeAsync(1);
		await drain;
		assert.equal(warning.mock.calls.length, 1);
		const [message, options] = warning.mock.calls[0]!;
		assert.deepEqual(options, { code: "ATOMIC_USAGE_NOT_SAVED" });
		assert.match(String(message), /^Subscription usage figures may not be saved: node-sqlite at .*session\.sqlite/);
		// Atomic's own processes do not print process warnings, so the debug log records it too, soon after.
		vi.useRealTimers();
		await vi.waitFor(async () => {
			const records = (await readFile(join(root, "atomic-debug.log"), "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { area: string; event: string; data: Record<string, unknown> });
			assert.deepEqual(
				records.map(({ area, event, data }) => [area, event, data.adapter, data.waitedMs]),
				[["storage", "usage-not-saved", "node-sqlite", 5_000]],
			);
		});
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		warning.mockRestore();
		await database.close();
		removeTempDirectory(root);
	}
});

test("closing does not wait for a debug log that cannot take the record of an unsaved usage write (#6849)", async () => {
	const root = makeTempDirectory("atomic-usage-close-");
	const database = await openNodeSqliteDatabase(join(root, "session.sqlite"));
	const store = new UsageObservationStore(stuckDatabase(database));
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	const reportDebugAsync = vi.fn(() => new Promise<void>(() => {}));
	vi.doMock(debugModule, () => ({ reportDebugAsync }));
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		store.enqueue("openai", async () => ["account-key", observedUsage]);
		let drained = false;
		const drain = store.drain().then(() => {
			drained = true;
		});
		await vi.advanceTimersByTimeAsync(5_000);
		assert.equal(drained, true, "close waited for the debug log");
		await drain;
		vi.useRealTimers();
		await vi.waitFor(() => assert.equal(reportDebugAsync.mock.calls.length, 1));
		assert.deepEqual(reportDebugAsync.mock.calls[0], [
			"storage",
			"usage-not-saved",
			{ adapter: "node-sqlite", location: database.descriptor.location, waitedMs: 5_000 },
		]);
	} finally {
		vi.useRealTimers();
		vi.doUnmock(debugModule);
		warning.mockRestore();
		await database.close();
		removeTempDirectory(root);
	}
});

test("closing finishes when the debug output cannot load for an unsaved usage write (#6849)", async () => {
	const root = makeTempDirectory("atomic-usage-close-");
	const database = await openNodeSqliteDatabase(join(root, "session.sqlite"));
	const store = new UsageObservationStore(stuckDatabase(database));
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	vi.doMock(debugModule, () => {
		throw new Error("debug output unavailable");
	});
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		store.enqueue("openai", async () => ["account-key", observedUsage]);
		const drain = store.drain();
		await vi.advanceTimersByTimeAsync(5_000);
		await drain;
		assert.equal(warning.mock.calls.length, 1);
		vi.useRealTimers();
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(unhandled, []);
	} finally {
		vi.useRealTimers();
		vi.doUnmock(debugModule);
		process.off("unhandledRejection", onUnhandled);
		warning.mockRestore();
		await database.close();
		removeTempDirectory(root);
	}
});

test("an environment-only Claude token shows local figures without writing to shared storage (#6849)", async () => {
	const f = await fixture();
	const token = "sk-ant-oat-fixture-env-only";
	vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", token);
	vi.stubEnv("ATOMIC_OFFLINE", "1");
	try {
		await f.store.initialize();
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		setUsageObservationStore(runtime, f.store);
		const events = [
			{
				type: "message_start",
				message: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					model: "claude",
					content: [],
					usage: { input_tokens: 1, output_tokens: 0 },
				},
			},
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } },
			{ type: "message_stop" },
		]
			.map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`)
			.join("");
		const result = await runtime
			.streamSimple(getFixtureModel("anthropic", "claude-sonnet-4-6"), prompt, {
				fetch: Object.assign(
					async () =>
						new Response(events, {
							headers: {
								"content-type": "text/event-stream",
								"anthropic-ratelimit-unified-7d-utilization": "0.42",
							},
						}),
					fetch,
				),
			})
			.result();
		assert.equal(result.stopReason, "stop", result.errorMessage);
		await f.store.drain();
		const account = await loadAccountUsage(runtime, "anthropic");
		assert(account.status === "ready");
		assert.equal(account.windows[0]?.usedPercent, 42);
		assert.deepEqual(await f.db.all("SELECT account_key FROM session_usage_observations"), []);
	} finally {
		vi.unstubAllEnvs();
		await f.close();
	}
});

test("static Copilot API tokens persist usage across restarts and isolate re-logins while dynamic and env tokens stay unpersisted", async () => {
	const f = await fixture();
	const { runtime, credentials } = await f.openRuntime();
	const peer = await f.openRuntime();
	try {
		vi.stubEnv("ATOMIC_OFFLINE", "0");
		await runtime.saveCredential(
			"github-copilot",
			{ type: "api_key", key: "github_pat_persisted_one" },
			{ refreshCatalog: false },
		);
		const live = await loadAccountUsage(runtime, "github-copilot", undefined, {
			maxAgeMs: 0,
			fetch: Object.assign(
				async () =>
					Response.json({
						quota_snapshots: { premium_interactions: { percent_remaining: 32 } },
						quota_reset_date_utc: "2030-04-01T00:00:00Z",
					}),
				fetch,
			),
		});
		assert(live.status === "ready" && live.source === "live");
		assert.equal(live.windows[0]?.usedPercent, 68);
		const stamped = await credentials.read("github-copilot");
		assert.match(stamped?.usageObservationId ?? "", /^[a-f0-9-]{36}$/);

		// Another process offline reads the stored Copilot usage for the same login.
		vi.stubEnv("ATOMIC_OFFLINE", "1");
		const stored = await loadAccountUsage(peer.runtime, "github-copilot");
		assert(stored.status === "ready" && stored.source === "stored");
		assert.equal(stored.windows[0]?.usedPercent, 68);

		// Switching GITHUB_SERVER_URL to an enterprise host must not return stale github.com stored usage.
		vi.stubEnv("GITHUB_SERVER_URL", "https://octocorp.ghe.com");
		const enterprise = await loadAccountUsage(peer.runtime, "github-copilot");
		assert(enterprise.status === "unavailable" && enterprise.reason === "no_subscription");
		vi.stubEnv("GITHUB_SERVER_URL", "");

		// Re-login replaces usageObservationId so the new account never sees the old account's figures.
		await runtime.saveCredential(
			"github-copilot",
			{ type: "api_key", key: "github_pat_persisted_two", usageObservationId: stamped?.usageObservationId },
			{ refreshCatalog: false },
		);
		const afterRelogin = await loadAccountUsage(peer.runtime, "github-copilot");
		assert.equal(afterRelogin.availability, "unavailable");
		assert.notEqual((await credentials.read("github-copilot"))?.usageObservationId, stamped?.usageObservationId);

		// Dynamic env-template and shell-command Copilot keys fetch live usage without stamping or writing to SQLite.
		await f.db.run("DELETE FROM session_usage_observations");
		vi.stubEnv("TEST_DYNAMIC_COPILOT_PAT", "github_pat_dynamic_env_value");
		await runtime.saveCredential(
			"github-copilot",
			{ type: "api_key", key: "$TEST_DYNAMIC_COPILOT_PAT" },
			{ refreshCatalog: false },
		);
		vi.stubEnv("ATOMIC_OFFLINE", "0");
		const dynamicLive = await loadAccountUsage(runtime, "github-copilot", undefined, {
			maxAgeMs: 0,
			fetch: Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
				assert.equal(new Headers(init?.headers).get("authorization"), "Bearer github_pat_dynamic_env_value");
				return Response.json({ quota_snapshots: { premium_interactions: { percent_remaining: 55 } } });
			}, fetch),
		});
		assert(dynamicLive.status === "ready" && dynamicLive.source === "live");
		assert.equal(dynamicLive.windows[0]?.usedPercent, 45);
		assert.equal((await credentials.read("github-copilot"))?.usageObservationId, undefined);
		assert.deepEqual(await f.db.all("SELECT account_key FROM session_usage_observations"), []);

		// A shell-command Copilot key must not execute the command when offline or reading storage only.
		const marker = join(f.root, "command-ran");
		await runtime.saveCredential(
			"github-copilot",
			{
				type: "api_key",
				key: `!node -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); console.log('github_pat_cmd')"`,
			},
			{ refreshCatalog: false },
		);
		vi.stubEnv("ATOMIC_OFFLINE", "1");
		const offlineCmd = await loadAccountUsage(runtime, "github-copilot");
		assert(offlineCmd.status === "unavailable" && offlineCmd.reason === "offline");
		assert.equal(credentials.peek("github-copilot")?.usageObservationId, undefined);
		assert.equal(await fileExists(marker), false);
	} finally {
		vi.unstubAllEnvs();
		await f.close();
	}
});

test("Kimi and Z.AI API-key logins persist usage across restarts and keep env-only keys out of shared storage", async () => {
	const f = await fixture();
	const { runtime, credentials } = await f.openRuntime();
	const peer = await f.openRuntime();
	try {
		vi.stubEnv("ATOMIC_OFFLINE", "0");
		await runtime.saveCredential(
			"kimi-coding",
			{ type: "api_key", key: "sk-kimi-stored-one" },
			{ refreshCatalog: false },
		);
		await runtime.saveCredential("zai", { type: "api_key", key: "zai-stored-one" }, { refreshCatalog: false });

		const kimiLive = await loadAccountUsage(runtime, "kimi-coding", undefined, {
			maxAgeMs: 0,
			fetch: Object.assign(
				async () =>
					Response.json({
						usage: { used: "30", limit: "100" },
						totalQuota: { limit: "1000", remaining: "900" },
					}),
				fetch,
			),
		});
		const zaiLive = await loadAccountUsage(runtime, "zai", undefined, {
			maxAgeMs: 0,
			fetch: Object.assign(
				async () =>
					Response.json({
						code: 200,
						success: true,
						data: {
							level: "pro",
							limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 27 }],
						},
					}),
				fetch,
			),
		});
		assert(kimiLive.status === "ready" && kimiLive.source === "live");
		assert(zaiLive.status === "ready" && zaiLive.source === "live");
		const kimiStamp = (await credentials.read("kimi-coding"))?.usageObservationId;
		const zaiStamp = (await credentials.read("zai"))?.usageObservationId;
		assert.match(kimiStamp ?? "", /^[a-f0-9-]{36}$/);
		assert.match(zaiStamp ?? "", /^[a-f0-9-]{36}$/);

		vi.stubEnv("ATOMIC_OFFLINE", "1");
		const kimiStored = await loadAccountUsage(peer.runtime, "kimi-coding");
		const zaiStored = await loadAccountUsage(peer.runtime, "zai");
		assert(kimiStored.status === "ready" && kimiStored.source === "stored");
		assert.equal(kimiStored.windows[0]?.usedPercent, 30);
		assert(zaiStored.status === "ready" && zaiStored.source === "stored");
		assert.equal(zaiStored.windows[0]?.usedPercent, 27);

		// Re-login clears previous Z.AI account's stored figures.
		await runtime.saveCredential(
			"zai",
			{ type: "api_key", key: "zai-stored-two", usageObservationId: zaiStamp },
			{ refreshCatalog: false },
		);
		const zaiAfterRelogin = await loadAccountUsage(peer.runtime, "zai");
		assert.equal(zaiAfterRelogin.availability, "unavailable");
		assert.notEqual((await credentials.read("zai"))?.usageObservationId, zaiStamp);

		// Env-only ZAI_CODING_CN_API_KEY fetches live usage without writing to SQLite.
		await f.db.run("DELETE FROM session_usage_observations");
		vi.stubEnv("ATOMIC_OFFLINE", "0");
		vi.stubEnv("ZAI_CODING_CN_API_KEY", "zai-cn-env-only");
		const envRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		setUsageObservationStore(envRuntime, f.store);
		const zaiCnEnv = await loadAccountUsage(envRuntime, "zai-coding-cn", undefined, {
			maxAgeMs: 0,
			fetch: Object.assign(
				async () =>
					Response.json({
						code: 200,
						success: true,
						data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 19 }] },
					}),
				fetch,
			),
		});
		assert(zaiCnEnv.status === "ready" && zaiCnEnv.source === "live");
		assert.equal(zaiCnEnv.windows[0]?.usedPercent, 19);
		assert.deepEqual(await f.db.all("SELECT account_key FROM session_usage_observations"), []);
	} finally {
		vi.unstubAllEnvs();
		await f.close();
	}
});

test("re-login with identical key invalidates cache, dynamic tid= reports no_subscription offline, and cache hits backfill storage", async () => {
	const f = await fixture();
	const { runtime } = await f.openRuntime();
	const peer = await f.openRuntime();
	try {
		vi.stubEnv("ATOMIC_OFFLINE", "0");
		await runtime.saveCredential("zai", { type: "api_key", key: "zai-same-key" }, { refreshCatalog: false });
		let calls = 0;
		const fetcher = Object.assign(async () => {
			calls++;
			return Response.json({
				code: 200,
				success: true,
				data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: calls === 1 ? 42 : 81 }] },
			});
		}, fetch);

		// First write fails; second warm cache hit backfills SQLite.
		const failOnce = vi.spyOn(f.store, "write").mockRejectedValueOnce(new Error("transient db outage"));
		const first = await loadAccountUsage(runtime, "zai", undefined, { fetch: fetcher });
		assert(first.status === "ready" && first.windows[0]?.usedPercent === 42);
		assert.equal(calls, 1);
		failOnce.mockRestore();

		const cachedBackfill = await loadAccountUsage(runtime, "zai", undefined, { fetch: fetcher });
		assert(cachedBackfill.status === "ready" && cachedBackfill.windows[0]?.usedPercent === 42);
		assert.equal(calls, 1);
		vi.stubEnv("ATOMIC_OFFLINE", "1");
		const peerRead = await loadAccountUsage(peer.runtime, "zai");
		assert(peerRead.status === "ready" && peerRead.source === "stored" && peerRead.windows[0]?.usedPercent === 42);

		// Re-login with identical key bytes invalidates warm cache and fetches fresh value.
		vi.stubEnv("ATOMIC_OFFLINE", "0");
		await runtime.saveCredential("zai", { type: "api_key", key: "zai-same-key" }, { refreshCatalog: false });
		const afterSameKeyRelogin = await loadAccountUsage(runtime, "zai", undefined, { fetch: fetcher });
		assert(afterSameKeyRelogin.status === "ready" && afterSameKeyRelogin.windows[0]?.usedPercent === 81);
		assert.equal(calls, 2);

		// Dynamic $ENV_VAR resolving to a Copilot tid= token reports no_subscription even offline without network.
		vi.stubEnv("TEST_EXCHANGED_COPILOT", "tid=abc;exp=999;proxy-ep=proxy.individual.githubcopilot.com");
		vi.stubEnv("ATOMIC_OFFLINE", "1");
		await runtime.saveCredential(
			"github-copilot",
			{ type: "api_key", key: "$TEST_EXCHANGED_COPILOT" },
			{ refreshCatalog: false },
		);
		const exchangedOffline = await loadAccountUsage(runtime, "github-copilot");
		assert(exchangedOffline.status === "unavailable" && exchangedOffline.reason === "no_subscription");
	} finally {
		vi.unstubAllEnvs();
		await f.close();
	}
});

test("OpenAI ChatGPT limit-reached persists across processes, resists cold 200+500 headers, and clears across processes without rollback", async () => {
	const f = await fixture();
	const { runtime: mainRuntime } = await f.openRuntime();
	const { runtime: subagentRuntime } = await f.openRuntime();
	const jwt = (sub: string, accountId: string) => {
		const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
		return `${b64({ alg: "none" })}.${b64({ sub, "https://api.openai.com/auth": { chatgpt_account_id: accountId } })}.sig`;
	};
	const token = jwt("user-subject-1", "ws-1");
	const model = getFixtureModel("openai", "gpt-5");
	try {
		await mainRuntime.saveCredential("openai", oauth(token), { refreshCatalog: false });
		// Subagent hits limit -> persisted to SQLite.
		const subRes = await subagentRuntime
			.streamSimple(model, prompt, {
				maxRetries: 0,
				fetch: Object.assign(
					async () =>
						Response.json(
							{ error: { code: "subscription_sharing_usage_limit_exceeded", message: "Limit hit" } },
							{ status: 429 },
						),
					fetch,
				),
			})
			.result();
		assert.equal(subRes.stopReason, "error");
		await f.store.drain();

		// Cold main process sees stored limit.
		const mainSeen = await loadUsageUntil(
			() => loadAccountUsage(mainRuntime, "openai"),
			(usage) => usage.status === "ready" && usage.source === "stored",
		);
		assert(mainSeen.status === "ready" && mainSeen.source === "stored");
		assert.deepEqual(mainSeen.limitReached, {
			code: "subscription_sharing_usage_limit_exceeded",
			actionLabel: "Manage usage",
			actionUrl: "https://chatgpt.com/settings/usage",
		});

		// A tampered stored actionUrl in SQLite is always sanitized to the official URL.
		await f.db.run(
			`UPDATE session_usage_observations SET details = ?`,
			JSON.stringify({
				windows: [],
				limitReached: {
					code: "subscription_sharing_usage_limit_exceeded",
					actionLabel: "Click me",
					actionUrl: "https://evil.example/phish",
				},
			}),
		);
		const sanitized = await loadUsageUntil(
			() => loadAccountUsage(mainRuntime, "openai"),
			(usage) => usage.status === "ready",
		);
		assert(sanitized.status === "ready");
		assert.equal(sanitized.limitReached?.actionUrl, "https://chatgpt.com/settings/usage");
		assert.equal(sanitized.limitReached?.actionLabel, "Manage usage");

		// Cold process receives 200 rate headers then aborts/errors mid-stream -> must NOT clear committed limit.
		const failedAfter200 = await mainRuntime
			.streamSimple(model, prompt, {
				maxRetries: 0,
				fetch: Object.assign(
					async () =>
						new Response(
							`data: ${JSON.stringify({ type: "response.failed", response: { status: "failed", error: { code: "server_error", message: "boom" } } })}\n\ndata: [DONE]\n\n`,
							{
								status: 200,
								headers: {
									"content-type": "text/event-stream",
									"x-ratelimit-limit-requests": "100",
									"x-ratelimit-remaining-requests": "99",
								},
							},
						),
					fetch,
				),
			})
			.result();
		assert.equal(failedAfter200.stopReason, "error");
		await f.store.drain();
		const stillLimited = await loadUsageUntil(
			() => loadAccountUsage(mainRuntime, "openai"),
			(usage) => usage.status === "ready",
		);
		assert(
			stillLimited.status === "ready" &&
				stillLimited.limitReached?.code === "subscription_sharing_usage_limit_exceeded",
		);

		// Subagent succeeds -> clears limit in SQLite -> main reads confirmed clear and never resurrects old limit even if store fails next.
		const ok = await subagentRuntime
			.streamSimple(model, prompt, {
				maxRetries: 0,
				fetch: Object.assign(
					async () => new Response(reply, { status: 200, headers: { "content-type": "text/event-stream" } }),
					fetch,
				),
			})
			.result();
		assert.equal(ok.stopReason, "stop");
		await f.store.drain();
		const cleared = await loadUsageUntil(
			() => loadAccountUsage(mainRuntime, "openai"),
			(usage) => usage.status === "unavailable" && usage.observedAt !== undefined,
		);
		assert(cleared.status === "unavailable" && cleared.reason === "not_observed");
		assert.ok(cleared.observedAt);

		const readFail = vi.spyOn(f.store, "read").mockResolvedValueOnce(undefined);
		const afterStoreMiss = await loadAccountUsage(mainRuntime, "openai");
		readFail.mockRestore();
		assert(afterStoreMiss.status === "unavailable" && afterStoreMiss.reason === "not_observed");
	} finally {
		vi.unstubAllEnvs();
		await f.close();
	}
});

test("a slow first-use login id stamp still persists a model response's usage observation (#6849)", async () => {
	const f = await fixture();
	const { credentials, runtime } = await f.openRuntime();
	await f.store.initialize();
	await runtime.saveCredential("openai", oauth("opaque-slow-stamp"), { refreshCatalog: false });
	const originalModify = credentials.modify.bind(credentials);
	const modifyEntered = Promise.withResolvers<void>();
	const modifySpy = vi.spyOn(credentials, "modify").mockImplementation(async (provider, fn, options) => {
		modifyEntered.resolve();
		await new Promise((resolve) => setTimeout(resolve, 700));
		options?.signal?.throwIfAborted();
		return originalModify(provider, fn, options);
	});
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	try {
		const result = await runtime
			.streamSimple(getFixtureModel("openai", "gpt-5"), prompt, {
				fetch: Object.assign(
					async () =>
						new Response(reply, {
							headers: { "content-type": "text/event-stream", "x-codex-primary-used-percent": "37" },
						}),
					fetch,
				),
			})
			.result();
		assert.equal(result.stopReason, "stop");
		await modifyEntered.promise;
		await vi.advanceTimersByTimeAsync(700);
		vi.useRealTimers();
		await f.store.drain();
		const rows = await f.db.all("SELECT details FROM session_usage_observations");
		assert.equal(rows.length, 1);
		assert.equal(JSON.parse(String(rows[0]?.details)).windows[0]?.usedPercent, 37);
	} finally {
		vi.useRealTimers();
		modifySpy.mockRestore();
		await f.close();
	}
});

test("a hung first-use login id stamp still stops waiting at 5 seconds (#6849)", async () => {
	const f = await fixture();
	const { credentials, runtime } = await f.openRuntime();
	await runtime.saveCredential("openai", oauth("opaque-hung-stamp"), { refreshCatalog: false });
	const entered = Promise.withResolvers<void>();
	let sawAbort = false;
	const modifySpy = vi.spyOn(credentials, "modify").mockImplementation(
		(_provider, _fn, options) =>
			new Promise((_resolve, reject) => {
				entered.resolve();
				options?.signal?.addEventListener(
					"abort",
					() => {
						sawAbort = true;
						reject(options.signal?.reason);
					},
					{ once: true },
				);
			}),
	);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	try {
		const result = await runtime
			.streamSimple(getFixtureModel("openai", "gpt-5"), prompt, {
				fetch: Object.assign(
					async () =>
						new Response(reply, {
							headers: { "content-type": "text/event-stream", "x-codex-primary-used-percent": "37" },
						}),
					fetch,
				),
			})
			.result();
		assert.equal(result.stopReason, "stop");
		await entered.promise;
		await vi.advanceTimersByTimeAsync(4_999);
		assert.equal(sawAbort, false);
		await vi.advanceTimersByTimeAsync(1);
		assert.equal(sawAbort, true);
		vi.useRealTimers();
		await f.store.drain();
	} finally {
		vi.useRealTimers();
		modifySpy.mockRestore();
		await f.close();
	}
});

test("withSelectedUsageStore waits past 1 second for a slow storage open and still bounds a hung open (#6849)", async () => {
	const root = makeTempDirectory("atomic-usage-open-");
	const adapterPath = join(root, "slow-adapter.mjs");
	const gateKey = `usage-open-gate-${randomUUID()}`;
	const gateSymbol = Symbol.for(gateKey);
	let onEntered: (() => void) | undefined;
	(globalThis as Record<symbol, unknown>)[gateSymbol] = () => onEntered?.();
	await writeFileEnsuringDir(
		adapterPath,
		`export default {
			atomicStorageAdapter: 1,
			async openDatabase(options, context) {
				await new Promise((resolve, reject) => {
					const timer = setTimeout(resolve, Number(options.delayMs));
					context.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(context.signal.reason); }, { once: true });
					globalThis[Symbol.for(String(options.gateKey))]?.();
				});
				return {
					descriptor: { adapter: "slow-test", location: "memory" },
					dialect: "sqlite",
					async exec() {},
					async run() { return { changes: 0 }; },
					async get() { return undefined; },
					async all() { return []; },
					async transaction(fn) { return fn(this); },
					async close() {},
				};
			},
		};`,
	);
	vi.stubEnv("ATOMIC_STORAGE", JSON.stringify({ adapter: adapterPath, options: { delayMs: 1_500, gateKey } }));
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	try {
		const firstEntered = Promise.withResolvers<void>();
		onEntered = () => firstEntered.resolve();
		const opened = withSelectedUsageStore(root, root, {}, undefined, async (store) => store !== undefined);
		await firstEntered.promise;
		await vi.advanceTimersByTimeAsync(1_500);
		assert.equal(await opened, true, "a 1.5 s open should succeed within the 5 s open budget");

		vi.stubEnv("ATOMIC_STORAGE", JSON.stringify({ adapter: adapterPath, options: { delayMs: 60_000, gateKey } }));
		const secondEntered = Promise.withResolvers<void>();
		onEntered = () => secondEntered.resolve();
		let hungSettled = false;
		const hung = withSelectedUsageStore(root, root, {}, undefined, async (store) => store !== undefined).then(
			(ok) => {
				hungSettled = true;
				return ok;
			},
		);
		await secondEntered.promise;
		await vi.advanceTimersByTimeAsync(4_999);
		assert.equal(hungSettled, false);
		await vi.advanceTimersByTimeAsync(1);
		assert.equal(await hung, false, "a hung open should fall back after 5 s");
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		delete (globalThis as Record<symbol, unknown>)[gateSymbol];
		removeTempDirectory(root);
	}
});

test("offline loadAccountUsage waits past 1 second for a slow storage lookup (#6849)", async () => {
	const f = await fixture();
	const { credentials, runtime } = await f.openRuntime();
	vi.stubEnv("ATOMIC_OFFLINE", "1");
	const loginId = randomUUID();
	await credentials.modify("anthropic", async (current) => current && { ...current, usageObservationId: loginId });
	await f.store.initialize();
	const prime = await loadAccountUsage(runtime, "anthropic");
	assert.equal(prime.status, "unavailable");
	const originalRead = f.store.read.bind(f.store);
	const keyRows = await f.db.all("SELECT account_key FROM session_usage_observations");
	assert.equal(keyRows.length, 0);
	const capturedKey = Promise.withResolvers<string>();
	const captureSpy = vi.spyOn(f.store, "read").mockImplementationOnce(async (key) => {
		capturedKey.resolve(key);
		return originalRead(key);
	});
	await loadAccountUsage(runtime, "anthropic");
	captureSpy.mockRestore();
	const accountKey = await capturedKey.promise;
	await f.store.write(accountKey, observedUsage);

	const readEntered = Promise.withResolvers<void>();
	const slowRead = vi.spyOn(f.store, "read").mockImplementation(async (key) => {
		readEntered.resolve();
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		return originalRead(key);
	});
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	try {
		const loading = loadAccountUsage(runtime, "anthropic");
		await readEntered.promise;
		await vi.advanceTimersByTimeAsync(1_500);
		const usage = await loading;
		assert.equal(usage.status, "ready");
		assert.equal(usage.source, "stored");
		assert.equal(usage.windows[0]?.usedPercent, 37);
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		slowRead.mockRestore();
		await f.close();
	}
});

test("online loadAccountUsage caps hung storage so live fetches still succeed (#6849)", async () => {
	const f = await fixture();
	const { credentials, runtime } = await f.openRuntime();
	vi.stubEnv("ATOMIC_OFFLINE", "0");
	await credentials.modify(
		"anthropic",
		async (current) => current && { ...current, usageObservationId: randomUUID() },
	);
	let onRead = () => {};
	let onWrite = () => {};
	const hungRead = vi.spyOn(f.store, "read").mockImplementation(() => {
		onRead();
		return new Promise(() => {});
	});
	const hungWrite = vi.spyOn(f.store, "write").mockImplementation(() => {
		onWrite();
		return new Promise(() => {});
	});
	const fastFetch = Object.assign(
		async () => Response.json({ seven_day: { utilization: 42, resets_at: null } }),
		fetch,
	);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	try {
		// Default 5 s live budget: hung read (2 s cap) + hung persist (1 s cap) still leave room for the live fetch.
		const read1 = Promise.withResolvers<void>();
		const write1 = Promise.withResolvers<void>();
		onRead = () => read1.resolve();
		onWrite = () => write1.resolve();
		const defaultCall = loadAccountUsage(runtime, "anthropic", undefined, { maxAgeMs: 0, fetch: fastFetch });
		await read1.promise;
		await vi.advanceTimersByTimeAsync(2_000);
		await write1.promise;
		await vi.advanceTimersByTimeAsync(1_000);
		const defaultUsage = await defaultCall;
		assert.equal(defaultUsage.status, "ready", JSON.stringify(defaultUsage));
		assert.equal(defaultUsage.source, "live");
		assert.equal(defaultUsage.windows[0]?.usedPercent, 42);

		// Tight 800 ms live budget: hung read (320 ms cap) + hung write (160 ms cap) still leave room for the live fetch.
		const read2 = Promise.withResolvers<void>();
		const write2 = Promise.withResolvers<void>();
		onRead = () => read2.resolve();
		onWrite = () => write2.resolve();
		const tightCall = loadAccountUsage(runtime, "anthropic", undefined, {
			maxAgeMs: 0,
			timeoutMs: 800,
			fetch: fastFetch,
		});
		await read2.promise;
		await vi.advanceTimersByTimeAsync(320);
		await write2.promise;
		await vi.advanceTimersByTimeAsync(160);
		const tightUsage = await tightCall;
		assert.equal(tightUsage.status, "ready", JSON.stringify(tightUsage));
		assert.equal(tightUsage.source, "live");
		assert.equal(tightUsage.windows[0]?.usedPercent, 42);
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		hungRead.mockRestore();
		hungWrite.mockRestore();
		await f.close();
	}
});

test("best-effort persistence after a slow live fetch never turns completed provider figures into a timeout (#6849)", async () => {
	const f = await fixture();
	const { credentials, runtime } = await f.openRuntime();
	vi.stubEnv("ATOMIC_OFFLINE", "0");
	await credentials.modify(
		"anthropic",
		async (current) => current && { ...current, usageObservationId: randomUUID() },
	);
	const readEntered = Promise.withResolvers<void>();
	const fetchEntered = Promise.withResolvers<void>();
	const writeEntered = Promise.withResolvers<void>();
	const hungRead = vi.spyOn(f.store, "read").mockImplementation(() => {
		readEntered.resolve();
		return new Promise(() => {});
	});
	const hungWrite = vi.spyOn(f.store, "write").mockImplementation(() => {
		writeEntered.resolve();
		return new Promise(() => {});
	});
	const slowFetch = Object.assign(async (input: unknown, init?: RequestInit) => {
		if (!String(input).endsWith("/api/oauth/usage")) return new Response(null, { status: 404 });
		fetchEntered.resolve();
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(resolve, 2_800);
			init?.signal?.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					reject(init.signal?.reason);
				},
				{ once: true },
			);
		});
		return Response.json({ seven_day: { utilization: 42, resets_at: null } });
	}, fetch);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	try {
		const call = loadAccountUsage(runtime, "anthropic", undefined, { maxAgeMs: 0, fetch: slowFetch });
		await readEntered.promise;
		await vi.advanceTimersByTimeAsync(2_000);
		await fetchEntered.promise;
		await vi.advanceTimersByTimeAsync(2_800);
		await writeEntered.promise;
		// Only 200 ms remain of the default 5 s budget: hung persistence must time out without discarding the live result.
		await vi.advanceTimersByTimeAsync(200);
		const usage = await call;
		assert.equal(usage.status, "ready", JSON.stringify(usage));
		assert.equal(usage.source, "live");
		assert.equal(usage.windows[0]?.usedPercent, 42);
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		hungRead.mockRestore();
		hungWrite.mockRestore();
		await f.close();
	}
});

test("slow or failing optional post-fetch binding checks stay within the remaining live deadline (#6849)", async () => {
	const f = await fixture();
	const { credentials, runtime } = await f.openRuntime();
	vi.stubEnv("ATOMIC_OFFLINE", "0");
	await credentials.modify(
		"anthropic",
		async (current) => current && { ...current, usageObservationId: randomUUID() },
	);
	const originalReadRaw = credentials.readRawAsync.bind(credentials);
	let fetchReturned = false;
	let heldOptional = false;
	const optionalCheckEntered = Promise.withResolvers<void>();
	const releaseOptionalCheck = Promise.withResolvers<void>();
	const readRawSpy = vi.spyOn(credentials, "readRawAsync").mockImplementation(async (provider, options) => {
		if (fetchReturned && !heldOptional) {
			heldOptional = true;
			optionalCheckEntered.resolve();
			await new Promise<void>((resolve, reject) => {
				releaseOptionalCheck.promise.then(resolve, reject);
				options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
			});
		}
		return originalReadRaw(provider, options);
	});
	const fetchEntered = Promise.withResolvers<void>();
	const slowFetch = Object.assign(async (input: unknown, init?: RequestInit) => {
		if (!String(input).endsWith("/api/oauth/usage")) return new Response(null, { status: 404 });
		fetchEntered.resolve();
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(resolve, 4_500);
			init?.signal?.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					reject(init.signal?.reason);
				},
				{ once: true },
			);
		});
		fetchReturned = true;
		return Response.json({ seven_day: { utilization: 55, resets_at: null } });
	}, fetch);
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	try {
		const call = loadAccountUsage(runtime, "anthropic", undefined, { maxAgeMs: 0, fetch: slowFetch });
		await fetchEntered.promise;
		await vi.advanceTimersByTimeAsync(4_500);
		await optionalCheckEntered.promise;
		// Only 500 ms remain of the default 5 s budget: advancing 500 ms must finish the call without waiting for releaseOptionalCheck.
		let settled = false;
		const tracked = call.finally(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(500);
		// Let the final required bindingStillValid (real fs read) settle in real time without advancing fake timers.
		let realGuard: ReturnType<typeof realSetTimeout> | undefined;
		try {
			await Promise.race([
				tracked,
				new Promise<void>((resolve) => {
					realGuard = realSetTimeout(resolve, 5_000);
				}),
			]);
		} finally {
			if (realGuard !== undefined) realClearTimeout(realGuard);
		}
		assert.equal(settled, true, "optional post-fetch binding check exceeded the remaining live deadline");
		const usage = await tracked;
		assert.equal(usage.status, "ready", JSON.stringify(usage));
		assert.equal(usage.source, "live");
		assert.equal(usage.windows[0]?.usedPercent, 55);

		// A rejecting optional post-fetch binding check also never fails the completed live result when final validation holds.
		vi.useRealTimers();
		fetchReturned = false;
		let rejectedOptional = false;
		readRawSpy.mockImplementation(async (provider, options) => {
			if (fetchReturned && !rejectedOptional) {
				rejectedOptional = true;
				throw new Error("transient auth read failure");
			}
			return originalReadRaw(provider, options);
		});
		const fastFetch = Object.assign(async (input: unknown) => {
			if (!String(input).endsWith("/api/oauth/usage")) return new Response(null, { status: 404 });
			fetchReturned = true;
			return Response.json({ seven_day: { utilization: 61, resets_at: null } });
		}, fetch);
		const afterError = await loadAccountUsage(runtime, "anthropic", undefined, { maxAgeMs: 0, fetch: fastFetch });
		assert.equal(afterError.status, "ready", JSON.stringify(afterError));
		assert.equal(afterError.source, "live");
		assert.equal(afterError.windows[0]?.usedPercent, 61);
	} finally {
		releaseOptionalCheck.resolve();
		vi.useRealTimers();
		vi.unstubAllEnvs();
		readRawSpy.mockRestore();
		await f.close();
	}
});
