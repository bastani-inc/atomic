import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import { removeTempRootReleasingBroker } from "../../../test/helpers/detached-broker.ts";
import type { AgentSessionEvent } from "../src/core/agent-session.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { normalizeModelFailureSignal } from "../src/core/model-fallback-failures.js";
import { ModelRuntime } from "../src/core/model-runtime.js";
import { providerAccount } from "../src/core/provider-account.js";
import { applyProviderRateLimitObservation } from "../src/core/provider-rate-limits.js";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { runCliProcess } from "./cli-test-helpers.js";
import { linkSharedTranspileCache } from "./helpers/shared-transpile-cache.js";
import { createTestResourceLoader } from "./utilities.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const pinnedId = "pinned-model";
const fallbackId = "fallback-model";
const parentId = "parent-model";
const backupId = "backup-model";
const settleWithinMs = 10_000;
const cliTimeoutMs = 60_000;
const capGuidance =
	/Provider rate limit reached \(HTTP 429\)\. The 3h 20m wait exceeds the configured 1 minute retry limit\./;

function reply(response: ServerResponse, model: string): void {
	const frames = [
		{
			type: "message_start",
			message: {
				id: "msg_fixture",
				type: "message",
				role: "assistant",
				content: [],
				model,
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `Reply from ${model}.` } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
		{ type: "message_stop" },
	];
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end(frames.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
}

const rateLimited = {
	status: 429,
	retryAfter: "11981",
	error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit." },
};

async function sharedAccount(failure: { status: number; retryAfter: string; error: object } = rateLimited) {
	const requests: string[] = [];
	const provider = `shared-${crypto.randomUUID().slice(0, 8)}`;
	const backup = `backup-${crypto.randomUUID().slice(0, 8)}`;
	const server = createServer((request, response) => {
		const body: Buffer[] = [];
		request.on("data", (chunk: Buffer) => body.push(chunk));
		request.on("end", () => {
			const account = request.url?.split("/")[1] ?? "";
			const { model } = JSON.parse(Buffer.concat(body).toString()) as { model: string };
			requests.push(`${account}/${model}`);
			if (model !== pinnedId) return reply(response, model);
			response.writeHead(failure.status, { "content-type": "application/json", "retry-after": failure.retryAfter });
			response.end(JSON.stringify({ type: "error", error: failure.error }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => {
		server.closeAllConnections();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const base = getFixtureModel("anthropic", "claude-sonnet-4-5")!;
	const config = (account: string, ids: string[]) => {
		const baseUrl = `http://127.0.0.1:${address.port}/${account}`;
		const models: Model<typeof base.api>[] = ids.map((id) => ({ ...base, baseUrl, provider: account, id, name: id }));
		return { api: base.api, baseUrl, apiKey: `${account}-key`, models };
	};
	const providers = {
		[provider]: config(provider, [pinnedId, fallbackId, parentId]),
		[backup]: config(backup, [backupId]),
	};
	return { requests, provider, backup, providers };
}

type Account = Awaited<ReturnType<typeof sharedAccount>>;

async function runtimeFor(account: Account) {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	for (const [id, config] of Object.entries(account.providers)) {
		runtime.registerProvider(id, config);
		cleanups.push(() => runtime.unregisterProvider(id));
	}
	return runtime;
}

async function session(account: Account, runtime: ModelRuntime, model: string, fallbackModels: string[] = []) {
	const settingsManager = SettingsManager.inMemory({
		cacheWarming: "off",
		defaultProvider: account.provider,
		defaultModel: model,
		fallbackModels,
		retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 1 } },
	});
	const sessionManager = SessionManager.inMemory();
	const { session } = await createAgentSession({
		cwd: process.cwd(),
		modelRuntime: runtime,
		settingsManager,
		sessionManager,
		resourceLoader: createTestResourceLoader(),
		builtins: { subagents: false, intercom: false, mcp: false, "web-access": false },
		tools: ["read"],
	});
	cleanups.push(() => session.dispose());
	const events: AgentSessionEvent[] = [];
	session.subscribe((event) => events.push(event));
	const prompt = async () => {
		const startedAt = performance.now();
		const watchdog = setTimeout(() => void session.abort(), settleWithinMs);
		try {
			await session.prompt("Hello.");
		} finally {
			clearTimeout(watchdog);
		}
		return performance.now() - startedAt;
	};
	const lastAssistant = () => {
		const message = session.messages.findLast((entry) => entry.role === "assistant");
		assert.ok(message?.role === "assistant");
		return message;
	};
	return { session, events, sessionManager, prompt, lastAssistant };
}

test("a subagent whose pinned model asks for 11981s falls back on the same account, and the parent's model is not held (#6997)", async () => {
	const account = await sharedAccount();
	const runtime = await runtimeFor(account);
	const pinned = `${account.provider}/${pinnedId}`;
	const fallback = `${account.provider}/${fallbackId}`;
	const subagent = await session(account, runtime, pinnedId, [fallback]);
	const parent = await session(account, runtime, parentId);

	const subagentMs = await subagent.prompt();
	assert.ok(subagentMs < settleWithinMs, `the subagent took ${subagentMs}ms`);
	assert.deepEqual(account.requests, [pinned, fallback]);
	assert.equal(subagent.session.model?.id, fallbackId);
	assert.equal(subagent.lastAssistant().stopReason, "stop");
	assert.ok(subagent.events.some((event) => event.type === "model_fallback_end" && event.success));
	const change = subagent.sessionManager
		.getEntries()
		.find((entry) => entry.type === "model_change" && entry.modelId === fallbackId);
	assert.ok(change?.type === "model_change");
	assert.deepEqual(change.fallback?.skipped ?? [], []);

	const parentMs = await parent.prompt();
	assert.ok(parentMs < settleWithinMs, `the parent's request took ${parentMs}ms`);
	assert.deepEqual(account.requests, [pinned, fallback, `${account.provider}/${parentId}`]);
	assert.equal(parent.lastAssistant().stopReason, "stop");
});

test("a relaunch on the rate-limited model fails at once with the retry-limit guidance and sends nothing (#6997)", async () => {
	const account = await sharedAccount();
	const runtime = await runtimeFor(account);
	const pinned = `${account.provider}/${pinnedId}`;
	const first = await session(account, runtime, pinnedId);
	await first.prompt();
	assert.match(first.lastAssistant().errorMessage ?? "", capGuidance);

	const relaunch = await session(account, runtime, pinnedId);
	const relaunchMs = await relaunch.prompt();
	assert.ok(relaunchMs < settleWithinMs, `the relaunch took ${relaunchMs}ms`);
	const failure = relaunch.lastAssistant();
	assert.equal(failure.stopReason, "error");
	assert.match(failure.errorMessage ?? "", capGuidance);
	assert.equal(
		relaunch.events.some((event) => event.type === "auto_retry_start"),
		false,
	);
	assert.deepEqual(account.requests, [pinned]);
});

test("a chain with an independent backup still skips the rate-limited account's other models (#6997)", async () => {
	const account = await sharedAccount();
	const runtime = await runtimeFor(account);
	const pinned = `${account.provider}/${pinnedId}`;
	const fallback = `${account.provider}/${fallbackId}`;
	const backup = `${account.backup}/${backupId}`;
	const subagent = await session(account, runtime, pinnedId, [fallback, backup]);
	await subagent.prompt();
	assert.deepEqual(account.requests, [pinned, backup]);
	assert.equal(subagent.session.model?.id, backupId);
	const change = subagent.sessionManager
		.getEntries()
		.find((entry) => entry.type === "model_change" && entry.modelId === backupId);
	assert.ok(change?.type === "model_change");
	assert.deepEqual(change.fallback?.skipped, [
		{ model: fallback, provider: account.provider, reason: "rate-limited" },
	]);
});

function learnFromAnotherProcess(account: Account, origin?: string): void {
	const config = account.providers[account.provider]!;
	const applied = applyProviderRateLimitObservation({
		provider: account.provider,
		account: providerAccount(config.models[0]!, { apiKey: config.apiKey }),
		...(origin === undefined ? {} : { origin }),
		kind: "cooldown",
		untilEpochMs: Date.now() + 11_981_000,
	});
	assert.equal(applied, true);
}

test("a process told that another process's pinned model asks for 11981s falls back on the same account, and its other models are sent (#6997)", async () => {
	const account = await sharedAccount();
	const runtime = await runtimeFor(account);
	const fallback = `${account.provider}/${fallbackId}`;
	learnFromAnotherProcess(account, pinnedId);
	const subagent = await session(account, runtime, pinnedId, [fallback]);
	const parent = await session(account, runtime, parentId);

	const subagentMs = await subagent.prompt();
	assert.ok(subagentMs < settleWithinMs, `the subagent took ${subagentMs}ms`);
	assert.equal(subagent.session.model?.id, fallbackId);
	assert.equal(subagent.lastAssistant().stopReason, "stop");
	await parent.prompt();
	assert.equal(parent.lastAssistant().stopReason, "stop");
	assert.deepEqual(account.requests, [fallback, `${account.provider}/${parentId}`]);
});

test("a process told about another process's 11981s account limit with no origin refuses every model on the account at once (#6997)", async () => {
	const account = await sharedAccount();
	const runtime = await runtimeFor(account);
	learnFromAnotherProcess(account);
	const subagent = await session(account, runtime, pinnedId, [`${account.provider}/${fallbackId}`]);
	const parent = await session(account, runtime, parentId);
	for (const run of [subagent, parent]) {
		const runMs = await run.prompt();
		assert.ok(runMs < settleWithinMs, `the run took ${runMs}ms`);
		assert.equal(run.lastAssistant().stopReason, "error");
		assert.match(run.lastAssistant().errorMessage ?? "", capGuidance);
	}
	assert.deepEqual(account.requests, []);
});

test("after a server error asks for 360s, other models on the account fail at once as the provider being unavailable, and a backup on another account answers (#6997)", async () => {
	const account = await sharedAccount({
		status: 503,
		retryAfter: "360",
		error: { type: "api_error", message: "Service temporarily unavailable." },
	});
	const runtime = await runtimeFor(account);
	const pinned = `${account.provider}/${pinnedId}`;
	const backup = `${account.backup}/${backupId}`;
	await (await session(account, runtime, pinnedId)).prompt();

	const parent = await session(account, runtime, parentId);
	const parentMs = await parent.prompt();
	assert.ok(parentMs < settleWithinMs, `the parent's request took ${parentMs}ms`);
	const failure = parent.lastAssistant();
	assert.equal(failure.stopReason, "error");
	assert.ok(failure.retryAfterMs !== undefined && failure.retryAfterMs > 300_000 && failure.retryAfterMs <= 360_000);
	assert.match(
		failure.errorMessage ?? "",
		/^503 Service Unavailable: .*\basked to wait (?:5m \d{1,2}s|6 minutes) more, longer than the configured 1 minute retry limit\b/,
	);
	assert.doesNotMatch(failure.errorMessage ?? "", /rate.?limit/i);
	assert.equal(normalizeModelFailureSignal(failure).kind, "provider_unavailable");
	assert.equal(
		parent.events.some((event) => event.type === "auto_retry_start"),
		false,
	);

	const withBackup = await session(account, runtime, parentId, [backup]);
	await withBackup.prompt();
	assert.equal(withBackup.session.model?.id, backupId);
	assert.equal(withBackup.lastAssistant().stopReason, "stop");
	assert.deepEqual(account.requests, [pinned, backup]);
});

async function cli(account: Account) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-rate-limit-shared-account-")));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	cleanups.push(() => removeTempRootReleasingBroker(root, agentDir));
	linkSharedTranspileCache(agentDir);
	const write = (file: string, data: object) => writeFileSync(join(agentDir, file), JSON.stringify(data));
	write("trust.json", { [cwd]: true });
	write("settings.json", {
		lastChangelogVersion: "0.0.0",
		onboardedVersion: "0.0.0",
		cacheWarming: "off",
		sessionSummary: { enabled: false },
		defaultProvider: account.provider,
		defaultModel: parentId,
		retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
	});
	write("models.json", { providers: account.providers });
	const args = [
		"--offline",
		"--no-extensions",
		"--no-builtin-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
	];
	const env = { ATOMIC_CODING_AGENT_DIR: agentDir, HOME: root, USERPROFILE: root, TERM: "xterm-256color", CI: "0" };
	return (extra: string[]) =>
		runCliProcess([...args, ...extra], { cwd, env: { ...process.env, ...env }, timeoutMs: cliTimeoutMs });
}

test(
	"print mode settles and exits when a later prompt meets the pinned model's 11981s limit (#6997)",
	async () => {
		const account = await sharedAccount();
		const run = await cli(account);
		const pinned = `${account.provider}/${pinnedId}`;
		const result = await run(["--model", pinned, "-p", "First.", "Second."]);
		assert.equal(result.timedOut, false, "print mode did not exit");
		assert.equal(result.code, 1, result.stderr);
		assert.match(result.stderr, capGuidance);
		assert.deepEqual(account.requests, [pinned]);
	},
	cliTimeoutMs + 5_000,
);

test(
	"print mode answers from a same-account fallback when the pinned model's 11981s limit names no model (#6997)",
	async () => {
		const account = await sharedAccount();
		const run = await cli(account);
		const pinned = `${account.provider}/${pinnedId}`;
		const fallback = `${account.provider}/${fallbackId}`;
		const result = await run(["--model", pinned, "--fallback-models", fallback, "-p", "Hello."]);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(result.stdout.trim(), `Reply from ${fallbackId}.`);
		assert.deepEqual(account.requests, [pinned, fallback]);
	},
	cliTimeoutMs + 5_000,
);
