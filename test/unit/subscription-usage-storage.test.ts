import assert from "node:assert/strict";
import { join } from "node:path";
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
import { makeTempDirectory, removeTempDirectory, writeFileEnsuringDir } from "../helpers/runtime.js";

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
	const db = await openNodeSqliteDatabase(join(root, "session.sqlite"));
	const store = new UsageObservationStore(db);
	async function openRuntime() {
		const credentials = await AuthStorage.createAsync(authPath);
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false });
		setUsageObservationStore(runtime, store);
		return { credentials, runtime };
	}
	return {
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
		await credentials.modify("anthropic", async (current) =>
			current?.type === "oauth" ? { ...current, expires: 0 } : undefined,
		);
		const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			assert.equal(String(input), "https://platform.claude.com/v1/oauth/token");
			return Response.json({
				access_token: "sk-ant-oat-fixture-rotated",
				refresh_token: "rotated-refresh",
				expires_in: 3_600,
				scope: "user:profile user:inference",
			});
		});
		try {
			assert.equal((await runtime.getAuth("anthropic"))?.auth.apiKey, "sk-ant-oat-fixture-rotated");
			assert.equal((await credentials.read("anthropic"))?.usageObservationId, stamped?.usageObservationId);
		} finally {
			request.mockRestore();
		}
		vi.stubEnv("ATOMIC_OFFLINE", "1");
		const afterRefresh = await loadAccountUsage(peer.runtime, "anthropic");
		assert(afterRefresh.status === "ready");
		assert.equal(afterRefresh.windows[0]?.usedPercent, 37);
		await runtime.saveCredential("anthropic", oauth("sk-ant-oat-fixture-second"), { refreshCatalog: false });
		const afterLogin = await loadAccountUsage(peer.runtime, "anthropic");
		assert.equal(afterLogin.availability, "unavailable");
		assert.notEqual((await credentials.read("anthropic"))?.usageObservationId, stamped?.usageObservationId);
	} finally {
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
