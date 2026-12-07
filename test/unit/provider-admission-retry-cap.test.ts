import "../helpers/provider-rate-limit-isolation.js";
import assert from "node:assert/strict";
import type { Api, AssistantMessage, Model, Provider } from "@bastani/atomic-ai";
import { createAssistantMessageEventStream } from "@bastani/atomic-ai/compat";
import { afterEach, beforeEach, test, vi } from "vitest";
import { AuthStorage } from "../../packages/coding-agent/src/core/auth-storage.js";
import { normalizeModelFailureSignal } from "../../packages/coding-agent/src/core/model-fallback-failures.js";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.js";
import { providerAccount } from "../../packages/coding-agent/src/core/provider-account.js";
import {
	applyProviderRateLimitObservation,
	observeProviderRateLimits,
	type ProviderRateLimitObservation,
	providerCooldownMs,
	providerKnownCooldownMs,
	providerRateLimitObservations,
	providerRateLimitSnapshot,
	providerServerCooldownMs,
	recordProviderRateLimit,
	recordProviderServerRetryHint,
} from "../../packages/coding-agent/src/core/provider-rate-limits.js";
import { admitProviderStream } from "../../packages/coding-agent/src/core/provider-request-admission.js";
import { overCapServerRetryDelay } from "../../packages/coding-agent/src/core/retry-policy.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function limitState() {
	return Reflect.get(globalThis, Symbol.for("atomic-coding-agent/provider-rate-limits@1")) as {
		providers: Map<string, { cooldownUntil: number }>;
		accounts?: Map<string, object>;
		providerAccounts?: Map<string, Set<string>>;
	};
}

function startAnotherProcess(): void {
	const state = limitState();
	state.providers.clear();
	state.accounts?.clear();
	state.providerAccounts?.clear();
}

const provider = "shared-account";
const apiKey = "fixture-key";

function model(id: string, api: Api = "anthropic-messages"): Model<Api> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://api.shared-account.test",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

function answering(response: () => Response) {
	const sent: string[] = [];
	const fetch: typeof globalThis.fetch = Object.assign(async (input: Parameters<typeof globalThis.fetch>[0]) => {
		sent.push(String(input));
		return response();
	}, globalThis.fetch);
	return { sent, fetch };
}

const unnamedRateLimit = (retryAfter: string) => () =>
	Response.json(
		{ type: "error", error: { type: "rate_limit_error", message: "This request would exceed your rate limit." } },
		{ status: 429, headers: { "retry-after": retryAfter } },
	);

type Source =
	| "an unnamed 429 from model-b"
	| "a 429 naming model-b"
	| "a 503 retry hint"
	| "another process's limit on the provider"
	| "another process's limit on model-b"
	| "another process's unnamed 429 from model-b"
	| "another process's 503 retry hint";

async function record(source: Source, retryAfter: string): Promise<void> {
	if (source.startsWith("another process's")) {
		const applied = applyProviderRateLimitObservation({
			provider,
			...(source === "another process's limit on model-b" ? { model: "model-b" } : {}),
			...(source === "another process's unnamed 429 from model-b" ? { origin: "model-b" } : {}),
			...(source === "another process's 503 retry hint" ? { cause: "server-error" as const } : {}),
			kind: "cooldown",
			untilEpochMs: Date.now() + Number(retryAfter) * 1000,
		});
		assert.equal(applied, true);
		return;
	}
	const failure =
		source === "an unnamed 429 from model-b"
			? unnamedRateLimit(retryAfter)
			: source === "a 429 naming model-b"
				? () =>
						Response.json(
							{ type: "error", error: { type: "rate_limit_error", message: "Rate limit reached for model-b." } },
							{ status: 429, headers: { "retry-after": retryAfter } },
						)
				: () =>
						Response.json(
							{ error: { message: "Backend down." } },
							{ status: 503, headers: { "retry-after": retryAfter } },
						);
	const server = answering(failure);
	const failing = model("model-b");
	const admission = await admitProviderStream(failing, { apiKey, fetch: server.fetch }, false);
	await admission.run(() => admission.options.fetch!(failing.baseUrl));
	assert.equal(server.sent.length, 1);
}

async function request(
	target: string,
	options: { maxRetryDelayMs?: number; signal?: AbortSignal } = {},
	response: () => Response = () => new Response(null, { status: 200 }),
) {
	const server = answering(response);
	const requested = model(target);
	const admission = await admitProviderStream(requested, { apiKey, fetch: server.fetch, ...options }, false);
	const outcome: { response?: Response; error?: unknown } = {};
	const done = admission
		.run(() => admission.options.fetch!(requested.baseUrl))
		.then(
			(answer) => {
				outcome.response = answer;
			},
			(error: unknown) => {
				outcome.error = error;
			},
		);
	await vi.advanceTimersByTimeAsync(0);
	return { sent: server.sent, outcome, done };
}

const longWait = "11981";
type Outcome = "sent" | "refused as a rate limit" | "refused as a server error";
const corpus: readonly (readonly [Source, string, Outcome])[] = [
	["an unnamed 429 from model-b", "model-b", "refused as a rate limit"],
	["an unnamed 429 from model-b", "model-a", "sent"],
	["a 429 naming model-b", "model-b", "refused as a rate limit"],
	["a 429 naming model-b", "model-a", "sent"],
	["a 503 retry hint", "model-b", "refused as a server error"],
	["a 503 retry hint", "model-a", "refused as a server error"],
	["another process's limit on the provider", "model-b", "refused as a rate limit"],
	["another process's limit on the provider", "model-a", "refused as a rate limit"],
	["another process's limit on model-b", "model-b", "refused as a rate limit"],
	["another process's limit on model-b", "model-a", "sent"],
	["another process's unnamed 429 from model-b", "model-b", "refused as a rate limit"],
	["another process's unnamed 429 from model-b", "model-a", "sent"],
	["another process's 503 retry hint", "model-b", "refused as a server error"],
	["another process's 503 retry hint", "model-a", "refused as a server error"],
];

test.each(corpus)(
	"after %s asks for 11981s, a request to %s is %s at once under the default 60s retry cap (#6997)",
	async (source, target, expected) => {
		await record(source, longWait);
		vi.advanceTimersByTime(1000);
		const count = providerRateLimitSnapshot(provider)?.rateLimitCount;
		const { sent, outcome } = await request(target);
		assert.ok(outcome.response, `the request is still held: ${String(outcome.error)}`);
		if (expected === "sent") {
			assert.equal(sent.length, 1);
			assert.equal(outcome.response.status, 200);
			return;
		}
		assert.equal(sent.length, 0);
		assert.equal(outcome.response.status, expected === "refused as a server error" ? 503 : 429);
		assert.equal(outcome.response.headers.get("retry-after-ms"), "11980000");
		assert.equal(providerRateLimitSnapshot(provider)?.rateLimitCount, count);
		const again = await request(target);
		assert.equal(again.outcome.response?.headers.get("retry-after-ms"), "11980000");
	},
);

test.each(corpus.filter(([, , expected]) => expected !== "sent"))(
	"with the retry cap disabled, %s still holds a request to %s instead of failing it (#6997)",
	async (source, target) => {
		await record(source, longWait);
		const controller = new AbortController();
		const { sent, outcome, done } = await request(target, { maxRetryDelayMs: 0, signal: controller.signal });
		await vi.advanceTimersByTimeAsync(60_001);
		assert.equal(sent.length, 0);
		assert.deepEqual(outcome, {});
		controller.abort(new Error("Esc"));
		await done;
		assert.equal(sent.length, 0);
	},
);

test.each(["model-a", "model-b"])(
	"an unnamed 429 asking for 30s, within the retry cap, still holds a request to %s for that long (#6997)",
	async (target) => {
		await record("an unnamed 429 from model-b", "30");
		const { sent, done } = await request(target);
		await vi.advanceTimersByTimeAsync(29_999);
		assert.equal(sent.length, 0);
		await vi.advanceTimersByTimeAsync(2);
		await done;
		assert.equal(sent.length, 1);
	},
);

test("a model sent past another model's limit that is then limited itself is answered locally afterwards (#6997)", async () => {
	await record("an unnamed 429 from model-b", longWait);
	const probe = await request("model-a", {}, unnamedRateLimit(longWait));
	assert.equal(probe.sent.length, 1);
	assert.equal(probe.outcome.response?.status, 429);
	const account = providerAccount(model("model-a"), { apiKey });
	assert.equal(providerCooldownMs(provider, "model-a", Date.now(), account), 11_981_000);
	const next = await request("model-a");
	assert.equal(next.sent.length, 0);
	assert.equal(next.outcome.response?.headers.get("retry-after-ms"), "11981000");
	const other = await request("model-c");
	assert.equal(other.sent.length, 1);
});

test("one model's unnamed 429 reaches another process with its origin, where only that model is refused (#6997)", async () => {
	const heard: ProviderRateLimitObservation[] = [];
	const stop = observeProviderRateLimits((observation) => heard.push(observation));
	try {
		await record("an unnamed 429 from model-b", longWait);
	} finally {
		stop();
	}
	const published: ProviderRateLimitObservation = {
		provider,
		account: providerAccount(model("model-b"), { apiKey })!,
		origin: "model-b",
		kind: "cooldown",
		untilEpochMs: Date.now() + 11_981_000,
	};
	assert.deepEqual(heard, [published]);
	assert.deepEqual(providerRateLimitObservations(), [published]);
	startAnotherProcess();
	assert.equal(applyProviderRateLimitObservation(published), true);
	const other = await request("model-a");
	assert.equal(other.sent.length, 1);
	const limited = await request("model-b");
	assert.equal(limited.sent.length, 0);
	assert.equal(limited.outcome.response?.headers.get("retry-after-ms"), "11981000");
});

test.each([
	{ name: "is empty", origin: "" },
	{ name: "is not a string", origin: 42 },
])("an observation whose origin $name covers every model on the account (#6997)", async ({ origin }) => {
	const observation = JSON.parse(
		JSON.stringify({ provider, kind: "cooldown", untilEpochMs: Date.now() + 11_981_000, origin }),
	) as ProviderRateLimitObservation;
	assert.equal(applyProviderRateLimitObservation(observation), true);
	for (const target of ["model-a", "model-b"]) assert.equal((await request(target)).sent.length, 0, target);
});

async function nativeRuntime(dispatched: string[]) {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const models = ["model-a", "model-b"].map((id) => model(id, "google-generative-ai"));
	const stream: Provider["stream"] = (requested) => {
		dispatched.push(requested.id);
		const failed = requested.id === "model-b";
		const message: AssistantMessage = {
			role: "assistant",
			api: requested.api,
			provider,
			model: requested.id,
			content: failed ? [] : [{ type: "text", text: "ok" }],
			stopReason: failed ? "error" : "stop",
			...(failed ? { errorMessage: "429 Too Many Requests: rate limit exceeded", retryAfterMs: 11_981_000 } : {}),
			timestamp: Date.now(),
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const output = createAssistantMessageEventStream();
		output.push(
			failed ? { type: "error", reason: "error", error: message } : { type: "done", reason: "stop", message },
		);
		return output;
	};
	runtime.registerNativeProvider({
		id: provider,
		name: provider,
		getModels: () => models,
		auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey }, source: "stored" }) } },
		stream,
		streamSimple: stream,
	});
	return { runtime, models };
}

test("a provider admitted before its stream opens answers a known over-cap limit as a rate limit without sending (#6997)", async () => {
	const dispatched: string[] = [];
	const { runtime, models } = await nativeRuntime(dispatched);
	const [modelA, modelB] = models as [Model<Api>, Model<Api>];
	const first = await runtime.completeSimple(modelB, { messages: [] }, { maxRetryDelayMs: 60_000 });
	assert.equal(first.retryAfterMs, 11_981_000);
	const relaunch = runtime.completeSimple(modelB, { messages: [] }, { maxRetryDelayMs: 60_000 });
	const other = runtime.completeSimple(modelA, { messages: [] }, { maxRetryDelayMs: 60_000 });
	await vi.advanceTimersByTimeAsync(0);
	const refused = await relaunch;
	assert.equal(refused.stopReason, "error");
	assert.match(refused.errorMessage ?? "", /^429 /);
	assert.equal(refused.retryAfterMs, 11_981_000);
	assert.equal((await other).stopReason, "stop");
	assert.deepEqual(dispatched, ["model-b", "model-a"]);
});

test.each([
	{ source: "a server error's retry advice", observation: undefined, status: 503 },
	{ source: "another process's server-error limit", observation: { cause: "server-error" as const }, status: 503 },
	{ source: "another process's limit with no cause", observation: {}, status: 429 },
])(
	"a request refused for $source asking for 360s fails at once with HTTP $status, naming the wait (#6997)",
	async ({ observation, status }) => {
		const dispatched: string[] = [];
		const { runtime, models } = await nativeRuntime(dispatched);
		if (observation === undefined) recordProviderServerRetryHint(provider, { status: 503, retryAfterMs: 360_000 });
		else
			applyProviderRateLimitObservation({
				provider,
				...observation,
				kind: "cooldown",
				untilEpochMs: Date.now() + 360_000,
			});
		const refused = await runtime.completeSimple(models[0]!, { messages: [] }, { maxRetryDelayMs: 60_000 });
		assert.equal(refused.stopReason, "error");
		assert.equal(refused.retryAfterMs, 360_000);
		assert.equal(overCapServerRetryDelay(refused, 60_000), 360_000);
		assert.deepEqual(dispatched, []);
		const message = refused.errorMessage ?? "";
		if (status === 429) {
			assert.match(message, /^429 Too Many Requests: .*\b6 minutes more\b/);
			assert.equal(normalizeModelFailureSignal(refused).kind, "rate_limit");
			return;
		}
		assert.match(message, /^503 Service Unavailable: .*\b6 minutes more\b.*\b1 minute retry limit\b/);
		assert.doesNotMatch(message, /rate.?limit/i);
		assert.equal(normalizeModelFailureSignal(refused).kind, "provider_unavailable");
	},
);

interface LimitEvent {
	readonly name: string;
	readonly hintMs: number;
	readonly from?: string;
	readonly names?: string;
	readonly remote?: boolean;
	readonly server?: boolean;
	readonly record: (account: string) => void;
}

const limitEvents: readonly LimitEvent[] = [
	{
		name: "an unnamed 429 from model-a",
		hintMs: 100_000,
		from: "model-a",
		record: (account) => recordProviderRateLimit(account, { status: 429, retryAfterMs: 100_000 }, "model-a"),
	},
	{
		name: "an unnamed 429 from model-b",
		hintMs: 11_981_000,
		from: "model-b",
		record: (account) => recordProviderRateLimit(account, { status: 429, retryAfterMs: 11_981_000 }, "model-b"),
	},
	{
		name: "a 429 naming model-b",
		hintMs: 200_000,
		names: "model-b",
		record: (account) =>
			recordProviderRateLimit(
				account,
				{ status: 429, retryAfterMs: 200_000, message: "Rate limit reached for model-b." },
				"model-b",
			),
	},
	{
		name: "a 503 retry hint",
		hintMs: 300_000,
		server: true,
		record: (account) => recordProviderServerRetryHint(account, { status: 503, retryAfterMs: 300_000 }),
	},
	{
		name: "another process's limit",
		hintMs: 400_000,
		remote: true,
		record: (account) =>
			applyProviderRateLimitObservation({ provider: account, kind: "cooldown", untilEpochMs: Date.now() + 400_000 }),
	},
	{
		name: "another process's unnamed 429 from model-a",
		hintMs: 500_000,
		from: "model-a",
		remote: true,
		record: (account) =>
			applyProviderRateLimitObservation({
				provider: account,
				origin: "model-a",
				kind: "cooldown",
				untilEpochMs: Date.now() + 500_000,
			}),
	},
	{
		name: "another process's 503 retry hint",
		hintMs: 600_000,
		remote: true,
		server: true,
		record: (account) =>
			applyProviderRateLimitObservation({
				provider: account,
				cause: "server-error",
				kind: "cooldown",
				untilEpochMs: Date.now() + 600_000,
			}),
	},
];

test("a limit an older copy of the module raised still covers every model after a model's own longer limit (#6997)", () => {
	const account = "older-copy";
	const state = Reflect.get(globalThis, Symbol.for("atomic-coding-agent/provider-rate-limits@1")) as {
		providers: Map<string, { cooldownUntil: number }>;
	};
	limitEvents[0]!.record(account);
	state.providers.get(account)!.cooldownUntil = Date.now() + 400_000;
	assert.equal(providerKnownCooldownMs(account, "model-c"), 400_000);
	limitEvents[1]!.record(account);
	for (const target of ["model-a", "model-c"]) assert.equal(providerKnownCooldownMs(account, target), 400_000, target);
	assert.equal(providerKnownCooldownMs(account, "model-b"), 11_981_000);
});

function sequences(length: number): LimitEvent[][] {
	if (length === 0) return [[]];
	return sequences(length - 1).flatMap((prefix) => limitEvents.map((event) => [...prefix, event]));
}

test("every sequence of up to three limits holds each model for its own limits and the account's, never less later, and keeps each wait's cause, in this process and in others (#6997)", () => {
	const all = [1, 2, 3].flatMap(sequences);
	assert.equal(all.length, 399);
	const heard: ProviderRateLimitObservation[] = [];
	const stop = observeProviderRateLimits((observation) => heard.push(observation));
	try {
		for (const [index, sequence] of all.entries()) {
			const account = `sequence-${index}`;
			const peer = `${account}-peer`;
			const late = `${account}-late`;
			for (const [step, event] of sequence.entries()) {
				heard.length = 0;
				event.record(account);
				if (event.remote) event.record(peer);
				for (const observation of heard) applyProviderRateLimitObservation({ ...observation, provider: peer });
				for (const observation of providerRateLimitObservations())
					if (observation.provider === account)
						applyProviderRateLimitObservation({ ...observation, provider: late });
				const seen = sequence.slice(0, step + 1);
				const label = seen.map((entry) => entry.name).join(", then ");
				const hint = (matches: (entry: LimitEvent) => boolean) =>
					Math.max(0, ...seen.filter(matches).map((entry) => entry.hintMs));
				for (const process of [account, peer, late])
					assert.equal(
						providerServerCooldownMs(process),
						hint((entry) => entry.server === true),
						`${process} after ${label}`,
					);
				for (const target of ["model-a", "model-b", "model-c"]) {
					const shared = hint((entry) => entry.from === undefined && entry.names === undefined);
					const own = hint((entry) => entry.from === target || entry.names === target);
					const anyUnnamed = hint((entry) => entry.from !== undefined);
					for (const process of [account, peer, late]) {
						const where = `${target} in ${process.slice(account.length) || "this process"} after ${label}`;
						assert.equal(providerKnownCooldownMs(process, target), Math.max(shared, own), where);
						assert.equal(providerCooldownMs(process, target), Math.max(shared, own, anyUnnamed), where);
					}
				}
			}
		}
	} finally {
		stop();
	}
});
