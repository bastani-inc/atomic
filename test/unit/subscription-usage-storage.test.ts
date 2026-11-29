import assert from "node:assert/strict";
import { join } from "node:path";
import { drainPendingOAuthRotations, OAUTH_REFRESH_LOCK_HOLD_MS, OAUTH_REFRESH_TIMEOUT_MS } from "@bastani/atomic-ai";
import { test, vi } from "vitest";
import { AuthStorage } from "../../packages/coding-agent/src/core/auth-storage.js";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import {
	setUsageObservationStore,
	UsageObservationStore,
} from "../../packages/coding-agent/src/core/storage/session/usage-observations.js";
import { loadAccountUsage } from "../../packages/coding-agent/src/core/subscription-usage.js";
import { getFixtureModel } from "../helpers/catalog-model-fixtures.js";
import {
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

test("opaque logins get one id at concurrent first use, preserve it on refresh and replace it on re-login (#6849)", async () => {
	const f = await fixture();
	const { runtime, credentials } = await f.openRuntime();
	const peer = await f.openRuntime();
	vi.stubEnv("ATOMIC_OFFLINE", "1");
	try {
		await Promise.all([loadAccountUsage(runtime, "anthropic"), loadAccountUsage(peer.runtime, "anthropic")]);
		const stamped = await credentials.read("anthropic");
		assert.match(stamped?.usageObservationId ?? "", /^[a-f0-9-]{36}$/);
		assert.equal((await peer.credentials.read("anthropic"))?.usageObservationId, stamped?.usageObservationId);
		vi.stubEnv("ATOMIC_OFFLINE", "0");
		const previous = await loadAccountUsage(runtime, "anthropic", undefined, {
			fetch: Object.assign(async () => Response.json({ seven_day: { utilization: 37, resets_at: null } }), fetch),
		});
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
		const afterRefresh = await loadAccountUsage(peer.runtime, "anthropic");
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
	const { runtime } = await f.openRuntime();
	await runtime.saveCredential("openai", oauth("opaque-fixture"), { refreshCatalog: false });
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
