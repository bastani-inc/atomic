import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { stream as streamAnthropicMessages } from "../src/api/anthropic-messages.ts";
import { stream as streamMistral } from "../src/api/mistral-conversations.ts";
import { stream as streamOpenAICodexResponses } from "../src/api/openai-codex-responses.ts";
import { stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { stream as streamPiMessages } from "../src/api/pi-messages.ts";
import type { Model } from "../src/types.ts";
import { createFetchWithAdmission } from "../src/utils/request-admission.ts";
import { assistantRetryDelayMs, retryAssistantCall } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const cloudflare520Body = JSON.stringify({
	type: "https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-520/",
	title: "Error 520: Web server returned an unknown error",
	status: 520,
	detail: "The origin web server returned an empty, unknown, or unexpected response to Cloudflare.",
	error_code: 520,
	error_name: "web_server_unknown_error",
	retryable: true,
	retry_after: 45,
	ray_id: "8f4c3a2b1e0d9c8b",
});

const context = normalizeContext({
	systemPrompt: "",
	messages: [{ role: "user", content: "hi", timestamp: 0 }],
});

const modelBase = {
	name: "Test Model",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
} satisfies Pick<Model<"openai-responses">, "name" | "reasoning" | "input" | "cost" | "contextWindow" | "maxTokens">;

const responsesModel: Model<"openai-responses"> = {
	...modelBase,
	id: "test-model",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.test/v1",
};

const completionsModel: Model<"openai-completions"> = {
	...modelBase,
	id: "test-model",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.test/v1",
};

const codexModel: Model<"openai-codex-responses"> = {
	...modelBase,
	id: "gpt-5.6-sol",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
};

const anthropicModel: Model<"anthropic-messages"> = {
	...modelBase,
	id: "test-claude",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.test",
};

function anthropicError(status: number, headers: Record<string, string>, type: string): typeof globalThis.fetch {
	return vi.fn(
		async () =>
			new Response(JSON.stringify({ type: "error", error: { type, message: "try again later" } }), {
				status,
				headers: { "content-type": "application/json", ...headers },
			}),
	);
}

const mistralModel: Model<"mistral-conversations"> = {
	...modelBase,
	id: "test-mistral",
	api: "mistral-conversations",
	provider: "mistral",
	baseUrl: "https://api.mistral.test",
};

const piMessagesModel: Model<"pi-messages"> = {
	...modelBase,
	id: "test-pi",
	api: "pi-messages",
	provider: "pi-test",
	baseUrl: "https://api.pi.test/v1",
};

function codexToken(): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
		"utf8",
	).toString("base64");
	return `aaa.${payload}.bbb`;
}

function cloudflare520(headers: Record<string, string> = {}): typeof globalThis.fetch {
	return vi.fn(
		async () =>
			new Response(cloudflare520Body, { status: 520, headers: { "content-type": "application/json", ...headers } }),
	);
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test.each([
	[
		"openai-responses",
		() => streamOpenAIResponses(responsesModel, context, { apiKey: "k", maxRetries: 0, fetch: cloudflare520() }),
	],
	[
		"openai-completions",
		() => streamOpenAICompletions(completionsModel, context, { apiKey: "k", maxRetries: 0, fetch: cloudflare520() }),
	],
	[
		"openai-codex-responses",
		() =>
			streamOpenAICodexResponses(codexModel, context, {
				apiKey: codexToken(),
				transport: "sse",
				maxRetries: 0,
				fetch: cloudflare520(),
			}),
	],
] as const)("%s reports the Cloudflare 520 body retry_after as retryAfterMs (#3623)", async (_api, run) => {
	const result = await run().result();
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage ?? "", /520/);
	assert.equal(result.retryAfterMs, 45_000);
});

test.each(["openai", "cloudflare-ai-gateway"] as const)(
	"%s Chat does not retry an exhausted quota",
	async (provider) => {
		const fetch = vi.fn(async () =>
			Response.json(
				{ error: { code: "insufficient_quota", type: "insufficient_quota", message: "Cannot serve." } },
				{ status: 429, headers: { "retry-after": "0.001" } },
			),
		);
		const result = await streamOpenAICompletions({ ...completionsModel, provider }, context, {
			apiKey: "k",
			maxRetries: 1,
			fetch,
		}).result();
		assert.equal(result.stopReason, "error");
		assert.equal(fetch.mock.calls.length, 1);
	},
);

test("a retry that was on time before waiting for a provider slot is not sent after its deadline (#5627)", async () => {
	vi.useFakeTimers();
	const fetch = vi.fn(async () => new Response("busy", { status: 503, headers: { "retry-after-ms": "1" } }));
	const gate = Promise.withResolvers<void>();
	let admissions = 0;
	const admitted = createFetchWithAdmission(fetch, async () => {
		if (++admissions === 2) await gate.promise;
	});
	const result = streamOpenAICompletions(completionsModel, context, {
		apiKey: "k",
		maxRetries: 1,
		retryDeadline: performance.now() + 60,
		fetch: admitted,
	}).result();
	await vi.advanceTimersByTimeAsync(10);
	assert.equal(admissions, 2);
	await vi.advanceTimersByTimeAsync(60);
	gate.resolve();
	assert.equal((await result).stopReason, "aborted");
	assert.equal(fetch.mock.calls.length, 1);
});

test("an over-cap Responses Retry-After ends assistant retries before scheduling another call (#6783)", async () => {
	const fetch = vi.fn(async () =>
		Response.json(
			{ error: { code: "rate_limit_exceeded", message: "Try again later" } },
			{ status: 429, headers: { "Retry-After": "360" } },
		),
	);
	const onRetryScheduled = vi.fn();
	const result = await retryAssistantCall(
		() => streamOpenAIResponses(responsesModel, context, { apiKey: "k", maxRetries: 0, fetch }).result(),
		{ enabled: true, maxRetries: 1, baseDelayMs: 1, maxRetryDelayMs: 1 },
		undefined,
		{ onRetryScheduled },
	);
	assert.equal(result.stopReason, "error");
	assert.equal(result.retryAfterMs, 360_000);
	assert.equal(fetch.mock.calls.length, 1);
	assert.equal(onRetryScheduled.mock.calls.length, 0);
});

test("a Responses stream reporting a spend limit is not retried by the assistant (#6783)", async () => {
	const event = {
		type: "response.failed",
		sequence_number: 0,
		response: { status: "failed", error: { code: "project_spend_limit_exceeded", message: "429 Request rejected" } },
	};
	const fetch = vi.fn(
		async () =>
			new Response(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`, {
				headers: { "content-type": "text/event-stream" },
			}),
	);
	const result = await retryAssistantCall(
		() => streamOpenAIResponses(responsesModel, context, { apiKey: "k", maxRetries: 0, fetch }).result(),
		{ enabled: true, maxRetries: 1, baseDelayMs: 1 },
		undefined,
	);
	assert.equal(result.stopReason, "error");
	assert.equal(fetch.mock.calls.length, 1);
});

function failedResponsesStream(
	error: Record<string, unknown>,
	headers: Record<string, string> = {},
): ReturnType<typeof vi.fn<typeof globalThis.fetch>> {
	const events = [
		{ type: "response.created", sequence_number: 0, response: { id: "resp_1", status: "in_progress", output: [] } },
		{
			type: "response.failed",
			sequence_number: 1,
			response: { id: "resp_1", status: "failed", output: [], error: { code: "rate_limit_exceeded", ...error } },
		},
	];
	return vi.fn<typeof globalThis.fetch>(
		async () =>
			new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
				status: 200,
				headers: { "content-type": "text/event-stream", ...headers },
			}),
	);
}

const responsesAdviceCases: {
	name: string;
	error: Record<string, number>;
	headers: Record<string, string>;
	hint: number | undefined;
}[] = [
	{ name: "Retry-After header on the HTTP 200 response", error: {}, headers: { "Retry-After": "1" }, hint: 1_000 },
	{ name: "response.error.retry_after in the event", error: { retry_after: 1 }, headers: {}, hint: 1_000 },
	{ name: "no advice", error: {}, headers: {}, hint: undefined },
	{ name: "response.error.retryAfterMs in the event", error: { retryAfterMs: 1_000 }, headers: {}, hint: 1_000 },
];

test.each(responsesAdviceCases)(
	"a failed Responses stream reports its provider advice from the $name (#7012)",
	async ({ error, headers, hint }) => {
		const fetch = failedResponsesStream({ message: "Rate limit reached.", ...error }, headers);
		const initialFailures: (number | undefined)[] = [];
		const onRetryScheduled = vi.fn();
		const result = await retryAssistantCall(
			async () => {
				const failure = await streamOpenAIResponses(responsesModel, context, {
					apiKey: "k",
					maxRetries: 0,
					maxRetryDelayMs: 100,
					fetch,
				}).result();
				initialFailures.push(failure.retryAfterMs);
				return failure;
			},
			{ enabled: true, maxRetries: 1, baseDelayMs: 10, maxRetryDelayMs: 100 },
			undefined,
			{ onRetryScheduled },
		);
		assert.equal(result.stopReason, "error");
		assert.equal(initialFailures[0], hint);
		if (hint === undefined) {
			assert.equal(onRetryScheduled.mock.calls.length, 1);
			return;
		}
		assert.deepEqual(initialFailures, [hint]);
		assert.equal(fetch.mock.calls.length, 1);
		assert.equal(onRetryScheduled.mock.calls.length, 0);
	},
);

test("a failed Codex stream reports response.error.retry_after (#7012)", async () => {
	const fetch = failedResponsesStream({ message: "Rate limit reached.", retry_after: 1 });
	const result = await streamOpenAICodexResponses(codexModel, context, {
		apiKey: codexToken(),
		transport: "sse",
		maxRetries: 0,
		fetch,
	}).result();
	assert.equal(result.stopReason, "error");
	assert.equal(result.retryAfterMs, 1_000);
});

test("openai-responses takes the larger of Retry-After and the body retry_after (#3623)", async () => {
	const fetch = cloudflare520({ "retry-after": "90" });
	const result = await streamOpenAIResponses(responsesModel, context, { apiKey: "k", maxRetries: 0, fetch }).result();
	assert.equal(result.retryAfterMs, 90_000);
});

test("openai-responses keeps a top-level retry_after next to a body error object (#3623)", async () => {
	const fetch = vi.fn(
		async () =>
			new Response(JSON.stringify({ error: { message: "upstream unavailable" }, retry_after: 30 }), {
				status: 503,
				headers: { "content-type": "application/json" },
			}),
	);
	const result = await streamOpenAIResponses(responsesModel, context, { apiKey: "k", maxRetries: 0, fetch }).result();
	assert.equal(result.retryAfterMs, 30_000);
});

test.each([
	{ seconds: 360, headers: new Headers(), expectedRequests: 1 },
	{ seconds: 360, headers: new Headers({ "retry-after": "0.001" }), expectedRequests: 1 },
	{ seconds: undefined, headers: new Headers({ "retry-after": "360" }), expectedRequests: 1 },
	{ seconds: 0.05, headers: new Headers(), expectedRequests: 2 },
])(
	"Cloudflare Chat uses the 503 retry hint ($seconds, $expectedRequests requests)",
	async ({ seconds, headers, expectedRequests }) => {
		vi.useFakeTimers();
		const fetch = vi.fn(async () =>
			Response.json({ retry_after: seconds, error: { message: "Backend down." } }, { status: 503, headers }),
		);
		const pending = streamOpenAICompletions({ ...completionsModel, provider: "cloudflare-ai-gateway" }, context, {
			apiKey: "k",
			maxRetries: 1,
			maxRetryDelayMs: 60_000,
			fetch,
		}).result();
		await vi.advanceTimersByTimeAsync(49);
		assert.equal(fetch.mock.calls.length, 1);
		await vi.advanceTimersByTimeAsync(1);
		assert.equal(fetch.mock.calls.length, expectedRequests);
		await vi.advanceTimersByTimeAsync(500);
		const result = await pending;
		assert.equal(fetch.mock.calls.length, expectedRequests);
		assert.equal(result.retryAfterMs, expectedRequests === 1 ? 360_000 : 50);
	},
);

test("openai-completions reads Retry-After-Ms and Retry-After headers from a 503 without a body hint (#3623)", async () => {
	const respond = (headers: Record<string, string>) =>
		vi.fn(async () => new Response("upstream unavailable", { status: 503, headers }));
	const fromMs = await streamOpenAICompletions(completionsModel, context, {
		apiKey: "k",
		maxRetries: 0,
		fetch: respond({ "retry-after-ms": "2500" }),
	}).result();
	assert.equal(fromMs.retryAfterMs, 2500);
	const fromSeconds = await streamOpenAICompletions(completionsModel, context, {
		apiKey: "k",
		maxRetries: 0,
		fetch: respond({ "retry-after": "12" }),
	}).result();
	assert.equal(fromSeconds.retryAfterMs, 12_000);
});

test("openai-codex-responses ignores a non-JSON 520 page without a hint (#3623)", async () => {
	const fetch = vi.fn(
		async () =>
			new Response("<html><title>520: Web server is returning an unknown error</title></html>", { status: 520 }),
	);
	const result = await streamOpenAICodexResponses(codexModel, context, {
		apiKey: codexToken(),
		transport: "sse",
		maxRetries: 0,
		fetch,
	}).result();
	assert.equal(result.stopReason, "error");
	assert.equal(result.retryAfterMs, undefined);
});

test("anthropic-messages reports a 429 Retry-After in seconds as retryAfterMs (#3984)", async () => {
	const result = await streamAnthropicMessages(anthropicModel, context, {
		apiKey: "k",
		maxRetries: 0,
		fetch: anthropicError(429, { "retry-after": "7" }, "rate_limit_error"),
	}).result();
	assert.equal(result.stopReason, "error");
	assert.equal(result.retryAfterMs, 7000);
});

test("anthropic-messages reports a 402 HTTP-date reset as retryAfterMs (#3984)", async () => {
	const reset = new Date(Date.now() + 3 * 60 * 60 * 1000).toUTCString();
	const result = await streamAnthropicMessages(anthropicModel, context, {
		apiKey: "k",
		maxRetries: 2,
		fetch: anthropicError(402, { "retry-after": reset }, "quota_error"),
	}).result();
	assert.equal(result.stopReason, "error");
	assert.ok(result.retryAfterMs !== undefined && result.retryAfterMs > 2.9 * 60 * 60 * 1000);
});

test("an anthropic-messages 529 retry waits for its Retry-After like a 503 (#3984)", async () => {
	const result = await streamAnthropicMessages(anthropicModel, context, {
		apiKey: "k",
		maxRetries: 0,
		fetch: anthropicError(529, { "retry-after": "4" }, "unknown_error"),
	}).result();
	assert.equal(result.retryAfterMs, 4000);
	assert.equal(assistantRetryDelayMs({ enabled: true, maxRetries: 3, baseDelayMs: 2000 }, 1, result), 4000);
});

test("a provider retry hint beyond maxRetryDelayMs stays on the failure that rejects it (#3984)", async () => {
	const result = await streamAnthropicMessages(anthropicModel, context, {
		apiKey: "k",
		maxRetries: 2,
		maxRetryDelayMs: 60_000,
		fetch: anthropicError(429, { "retry-after": "7200" }, "rate_limit_error"),
	}).result();
	assert.equal(result.stopReason, "error");
	assert.equal(result.retryAfterMs, 7_200_000);
});

test.each([
	[
		"mistral-conversations",
		(fetch: typeof globalThis.fetch) => streamMistral(mistralModel, context, { apiKey: "k", maxRetries: 0, fetch }),
	],
	[
		"pi-messages",
		(fetch: typeof globalThis.fetch) =>
			streamPiMessages(piMessagesModel, context, { apiKey: "k", maxRetries: 0, fetch }),
	],
] as const)("%s reports a 429 Retry-After as retryAfterMs (#3984)", async (_api, run) => {
	const fetch = vi.fn(
		async () =>
			new Response(JSON.stringify({ error: { message: "slow down" } }), {
				status: 429,
				headers: { "content-type": "application/json", "retry-after": "7" },
			}),
	);
	const result = await run(fetch).result();
	assert.equal(result.stopReason, "error");
	assert.equal(result.retryAfterMs, 7000);
});
