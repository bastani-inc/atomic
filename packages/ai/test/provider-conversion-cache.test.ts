import { describe, expect, it } from "vitest";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import {
	convertMessages as convertCompletionsMessages,
	stream as streamCompletions,
} from "../src/api/openai-completions.ts";
import { stream as streamResponses } from "../src/api/openai-responses.ts";
import { convertResponsesMessages } from "../src/api/openai-responses-shared.ts";
import { MAX_CONVERSION_CHUNK_NEW_BYTES, READONLY_PAYLOAD_HOOK } from "../src/internal/conversion-cache.ts";
import type {
	Api,
	AssistantMessage,
	Message,
	Model,
	SystemMessage,
	Tool,
	ToolResultMessage,
	TranscriptContext,
	UserMessage,
} from "../src/types.ts";
import { sanitizeSurrogates } from "../src/utils/sanitize-unicode.ts";

class PayloadCaptured extends Error {
	readonly payload: unknown;
	constructor(payload: unknown) {
		super("payload captured");
		this.payload = payload;
	}
}

function createRng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

type Rng = () => number;
const pick = <T>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;

const USAGE = {
	input: 10,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 20,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const READ_TOOL: Tool = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as Tool["parameters"],
};

const EXTRA_TOOL: Tool = {
	name: "extra_tool",
	description: "Extra tool",
	parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } as Tool["parameters"],
};

const STRICT_PREFER_TOOL: Tool = {
	name: "prefer_strict",
	description: "Prefer strict schema tool",
	parameters: {
		type: "object",
		properties: { value: { type: "string" } },
		required: ["value"],
		additionalProperties: false,
	} as Tool["parameters"],
	constrainedSampling: { type: "json_schema", strict: "prefer" },
};

const SMALL_PNG_B64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function makeCompletionsModel(overrides: Partial<Model<"openai-completions">> = {}): Model<"openai-completions"> {
	return {
		id: "test-comp-model",
		name: "test-comp-model",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
		...overrides,
	};
}

function makeAnthropicModel(overrides: Partial<Model<"anthropic-messages">> = {}): Model<"anthropic-messages"> {
	return {
		id: "claude-sonnet-4-5",
		name: "claude-sonnet-4-5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text", "image", "pdf"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4096,
		...overrides,
	};
}

function makeResponsesModel(overrides: Partial<Model<"openai-responses">> = {}): Model<"openai-responses"> {
	return {
		id: "gpt-5.2",
		name: "gpt-5.2",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4096,
		...overrides,
	};
}

async function captureCompletions(
	model: Model<"openai-completions">,
	messages: Message[],
	cached: boolean,
	extraOptions: Record<string, unknown> = {},
): Promise<unknown> {
	let captured: unknown;
	const hook = (payload: unknown): never => {
		captured = payload;
		throw new PayloadCaptured(payload);
	};
	if (cached) {
		(hook as unknown as Record<symbol, () => boolean>)[READONLY_PAYLOAD_HOOK] = () => true;
	}
	await streamCompletions(model, { messages } as TranscriptContext, {
		apiKey: "test-key",
		...extraOptions,
		onPayload: hook,
	}).result();
	return captured;
}

async function captureAnthropic(
	model: Model<"anthropic-messages">,
	messages: Message[],
	cached: boolean,
	extraOptions: Record<string, unknown> = {},
): Promise<unknown> {
	let captured: unknown;
	const hook = (payload: unknown): never => {
		captured = payload;
		throw new PayloadCaptured(payload);
	};
	if (cached) {
		(hook as unknown as Record<symbol, () => boolean>)[READONLY_PAYLOAD_HOOK] = () => true;
	}
	await streamAnthropic(model, { messages } as TranscriptContext, {
		apiKey: "test-key",
		...extraOptions,
		onPayload: hook,
	}).result();
	return captured;
}

async function captureResponses(
	model: Model<"openai-responses">,
	messages: Message[],
	cached: boolean,
	extraOptions: Record<string, unknown> = {},
): Promise<unknown> {
	let captured: unknown;
	const hook = (payload: unknown): never => {
		captured = payload;
		throw new PayloadCaptured(payload);
	};
	if (cached) {
		(hook as unknown as Record<symbol, () => boolean>)[READONLY_PAYLOAD_HOOK] = () => true;
	}
	await streamResponses(model, { messages } as TranscriptContext, {
		apiKey: "test-key",
		...extraOptions,
		onPayload: hook,
	}).result();
	return captured;
}

function generateRandomTurn(
	rng: Rng,
	turn: number,
	model: Model<Api>,
	options: { allowSystem?: boolean; allowFallback?: boolean; allowForeign?: boolean } = {},
): Message[] {
	const out: Message[] = [];
	const foreign = options.allowForeign && rng() < 0.2;
	const provider = foreign ? "other-provider" : model.provider;
	const api: Api = foreign
		? model.api === "anthropic-messages"
			? "openai-responses"
			: "anthropic-messages"
		: model.api;
	const modelId = foreign ? "other-model" : model.id;

	const kind = rng();
	if (kind < 0.12 && options.allowSystem) {
		const sys: SystemMessage = {
			role: "system",
			content: rng() < 0.5 ? `Mid-convo update ${turn}` : "",
			...(rng() < 0.4 ? { sections: { status: `step-${turn}` } } : {}),
			...(rng() < 0.25 ? { toolsAdded: [EXTRA_TOOL] } : {}),
			...(rng() < 0.15 ? { toolsRemoved: [EXTRA_TOOL] } : {}),
			timestamp: turn * 10,
		};
		out.push(sys);
	}

	// User turn (sometimes string, sometimes array with text/image, sometimes empty or breakpoint)
	const userRoll = rng();
	const user: UserMessage =
		userRoll < 0.45
			? {
					role: "user",
					content: userRoll < 0.05 ? "" : `User prompt ${turn}${rng() < 0.1 ? " \uD83D" : ""}`,
					...(rng() < 0.15 ? { cacheBreakpoint: true } : {}),
					timestamp: turn * 10 + 1,
				}
			: {
					role: "user",
					content: [
						{ type: "text", text: `User block ${turn}` },
						...(rng() < 0.2 ? [{ type: "image" as const, data: SMALL_PNG_B64, mimeType: "image/png" }] : []),
					],
					...(rng() < 0.15 ? { cacheBreakpoint: true } : {}),
					timestamp: turn * 10 + 1,
				};
	out.push(user);

	// Optional aborted/error assistant message
	if (rng() < 0.12) {
		out.push({
			role: "assistant",
			content: [{ type: "text", text: `aborted ${turn}` }],
			api,
			provider,
			model: modelId,
			usage: USAGE,
			stopReason: rng() < 0.5 ? "aborted" : "error",
			timestamp: turn * 10 + 2,
		});
	}

	// Assistant turn (possibly with tool calls, thinking, fallback, or empty)
	const asstRoll = rng();
	if (asstRoll < 0.08) {
		// Empty assistant
		out.push({
			role: "assistant",
			content: [],
			api,
			provider,
			model: modelId,
			usage: USAGE,
			stopReason: "stop",
			...(rng() < 0.2 ? { cacheBreakpoint: true } : {}),
			timestamp: turn * 10 + 3,
		});
		return out;
	}

	const callCount = asstRoll < 0.65 ? (rng() < 0.3 ? 2 : 1) : 0;
	const content: AssistantMessage["content"] = [];
	if (options.allowFallback && rng() < 0.06) {
		const droppedId = `fb_call_${turn}`;
		content.push(
			{ type: "thinking", thinking: "pre-fallback thought", thinkingSignature: "sig_pre" },
			{ type: "toolCall", id: droppedId, name: "read", arguments: { path: `dropped-${turn}.ts` } },
			{ type: "fallback", fromModel: "old-m", toModel: model.id },
		);
		// Also emit a matching toolResult later to exercise fallback filtering
		content.push({ type: "text", text: `after fallback ${turn}` });
		out.push({
			role: "assistant",
			content,
			api,
			provider,
			model: modelId,
			usage: USAGE,
			stopReason: "stop",
			timestamp: turn * 10 + 3,
		});
		out.push({
			role: "toolResult",
			toolCallId: droppedId,
			toolName: "read",
			content: [{ type: "text", text: "should be filtered" }],
			isError: false,
			timestamp: turn * 10 + 4,
		});
		return out;
	}

	if (rng() < 0.3) {
		content.push({
			type: "thinking",
			thinking: `thought ${turn}`,
			...(model.api === "anthropic-messages"
				? { thinkingSignature: rng() < 0.8 ? `sig_${turn}` : "" }
				: model.api === "openai-responses"
					? {
							thinkingSignature: JSON.stringify({
								type: "reasoning",
								id: `rs_${turn}`,
								summary: [{ type: "summary_text", text: `s${turn}` }],
							}),
						}
					: { thinkingSignature: "reasoning_content" }),
		});
	}
	if (rng() < 0.8) {
		content.push({ type: "text", text: `Assistant text ${turn}` });
	}
	const callIds: string[] = [];
	for (let c = 0; c < callCount; c++) {
		const id = foreign ? `call_${turn}_${c}|item_${turn}_${c}_${"x".repeat(45)}` : `call_${turn}_${c}`;
		callIds.push(id);
		content.push({
			type: "toolCall",
			id,
			name: "read",
			arguments: { path: `src/f${turn}_${c}.ts`, n: turn },
		});
	}

	const asst: AssistantMessage = {
		role: "assistant",
		content,
		api,
		provider,
		model: modelId,
		usage: USAGE,
		stopReason: callCount > 0 ? "toolUse" : "stop",
		...(rng() < 0.25 && model.api === "anthropic-messages"
			? { providerThinkingLevel: pick(rng, ["low", "medium", "high"]) }
			: {}),
		...(rng() < 0.25 && model.api === "openai-responses"
			? { providerThinkingLevel: pick(rng, ["low", "high"]) }
			: {}),
		...(rng() < 0.1 ? { cacheBreakpoint: true } : {}),
		timestamp: turn * 10 + 3,
	};
	out.push(asst);

	// Tool results (occasionally drop one to exercise orphan synthesis, occasionally add image or error)
	for (let c = 0; c < callIds.length; c++) {
		if (rng() < 0.08) continue;
		const isError = rng() < 0.15;
		const withImg = rng() < 0.15;
		const tr: ToolResultMessage = {
			role: "toolResult",
			toolCallId: callIds[c]!,
			toolName: "read",
			content: [
				{ type: "text", text: `Result ${turn}_${c}` },
				...(withImg ? [{ type: "image" as const, data: SMALL_PNG_B64, mimeType: "image/png" }] : []),
			],
			isError,
			...(rng() < 0.15 ? { cacheBreakpoint: true } : {}),
			timestamp: turn * 10 + 4 + c,
		};
		out.push(tr);
	}

	// Optional mid-convo system update right after tool results
	if (callIds.length > 0 && options.allowSystem && rng() < 0.2) {
		out.push({
			role: "system",
			content: `Post-tool update ${turn}`,
			timestamp: turn * 10 + 8,
		});
	}

	return out;
}

describe("sanitizeSurrogates fast path", () => {
	it("matches regex surrogate stripping across BMP, valid emoji, and unpaired surrogates", () => {
		const regex = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
		const inputs = [
			"",
			"plain ascii text 123",
			"unicode café 日本語 🚀🙈",
			"lone high \uD83D end",
			"lone low \uDE48 end",
			"\uD83D",
			"\uDE48",
			"\uD83D\uDE48",
			"\uDE48\uD83D",
			"\uD83D\uD83D\uDE48",
			"\uD83D\uDE48\uDE48",
			`prefix ${"\uD83D".repeat(3)} middle 🙈 suffix \uDC00`,
		];
		for (const input of inputs) {
			expect(sanitizeSurrogates(input)).toBe(input.replace(regex, ""));
		}
	});
});

describe("provider conversion cache equivalence (openai-completions)", () => {
	it("matches uncached conversion byte-for-byte across random conversations, edits, forks, and compat flags", async () => {
		const compatVariants: Array<Partial<Model<"openai-completions">["compat"]>> = [
			{ supportsMidConvoSystemMessages: false, cacheControlFormat: "anthropic" },
			{
				supportsMidConvoSystemMessages: false,
				requiresAssistantAfterToolResult: true,
				requiresNonNullAssistantContent: true,
				requiresToolResultName: true,
				requiresThinkingAsText: true,
			},
			{
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolAdditions: true,
				supportsDeveloperRole: true,
				requiresReasoningContentOnAssistantMessages: true,
			},
		];

		for (let seed = 1; seed <= 6; seed++) {
			const rng = createRng(seed * 9973);
			const compat = compatVariants[(seed - 1) % compatVariants.length]!;
			const model = makeCompletionsModel({
				input: seed % 2 === 0 ? ["text"] : ["text", "image"],
				compat,
			});
			const messages: Message[] = [
				{ role: "system", content: `Initial system ${seed}`, toolsAdded: [READ_TOOL], timestamp: 0 },
			];

			for (let turn = 0; turn < 45; turn++) {
				// Re-project the leading system message every turn, as Atomic does
				messages[0] = {
					role: "system",
					content: `Initial system ${seed} turn ${turn}`,
					toolsAdded: [READ_TOOL],
					timestamp: 0,
				};
				messages.push(
					...generateRandomTurn(rng, turn, model, {
						allowSystem: true,
						allowFallback: true,
						allowForeign: true,
					}),
				);

				// Periodically replace a prefix message to verify invalidation
				if (turn === 25 && messages.length > 10) {
					const editIdx = 3;
					if (messages[editIdx]!.role === "user") {
						messages[editIdx] = { role: "user", content: `edited-${seed}`, timestamp: 999 };
					}
				}

				if (turn % 5 === 0 || turn >= 40) {
					const cachedPayload = await captureCompletions(model, messages, true);
					const uncachedPayload = await captureCompletions(model, messages, false);
					expect(JSON.stringify(cachedPayload)).toBe(JSON.stringify(uncachedPayload));
				}
			}

			// Verify a forked branch sharing the prefix matches uncached
			const fork = messages.slice();
			fork.push(
				{ role: "user", content: "fork branch prompt", timestamp: 50_000 },
				{
					role: "assistant",
					content: [{ type: "text", text: "fork reply" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: USAGE,
					stopReason: "stop",
					timestamp: 50_001,
				},
			);
			const forkCached = await captureCompletions(model, fork, true);
			const forkUncached = await captureCompletions(model, fork, false);
			expect(JSON.stringify(forkCached)).toBe(JSON.stringify(forkUncached));
		}
	});

	it("fails closed when a non-system message precedes the first system message", async () => {
		const model = makeCompletionsModel({ compat: { supportsMidConvoSystemMessages: false } });
		const messages: Message[] = [
			{ role: "user", content: "before system", timestamp: 1 },
			{ role: "system", content: "late initial system", toolsAdded: [READ_TOOL], timestamp: 2 },
			{ role: "user", content: "after system", timestamp: 3 },
		];
		const cached = await captureCompletions(model, messages, true);
		const uncached = await captureCompletions(model, messages, false);
		expect(JSON.stringify(cached)).toBe(JSON.stringify(uncached));
	});
});

describe("provider conversion cache equivalence (anthropic-messages)", () => {
	it("matches uncached conversion byte-for-byte across random conversations, effort markers, OAuth, and breakpoints", async () => {
		const configs = [
			{
				model: makeAnthropicModel({
					compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
				}),
				extra: { cacheRetention: "short", thinkingEnabled: true, thinkingBudgetTokens: 2048 },
			},
			{
				model: makeAnthropicModel({
					compat: { supportsMidConvoSystemMessages: false, allowEmptySignature: true },
				}),
				extra: { cacheRetention: "long", apiKey: "sk-ant-oat01-fake-token" },
			},
			{
				model: makeAnthropicModel({
					id: "claude-opus-4-6",
					compat: {
						supportsMidConvoSystemMessages: true,
						supportsMidConvoEffort: true,
						forceAdaptiveThinking: true,
						delegatesThinkingModelBinding: true,
					},
				}),
				extra: { cacheRetention: "short", effort: "high", thinkingEnabled: true },
			},
		];

		for (let seed = 1; seed <= 6; seed++) {
			const rng = createRng(seed * 7919);
			const cfg = configs[(seed - 1) % configs.length]!;
			const messages: Message[] = [
				{ role: "system", content: `Claude system ${seed}`, toolsAdded: [READ_TOOL], timestamp: 0 },
			];

			for (let turn = 0; turn < 45; turn++) {
				messages[0] = {
					role: "system",
					content: `Claude system ${seed} turn ${turn}`,
					toolsAdded: [READ_TOOL],
					timestamp: 0,
				};
				messages.push(
					...generateRandomTurn(rng, turn, cfg.model, {
						allowSystem: true,
						allowFallback: true,
						allowForeign: true,
					}),
				);

				if (turn % 5 === 0 || turn >= 40) {
					const cachedPayload = await captureAnthropic(cfg.model, messages, true, cfg.extra);
					const uncachedPayload = await captureAnthropic(cfg.model, messages, false, cfg.extra);
					expect(JSON.stringify(cachedPayload)).toBe(JSON.stringify(uncachedPayload));
				}
			}
		}
	});

	it("preserves hasPreferredStrictTools across cached chunks for mid-conversation tool additions", async () => {
		const model = makeAnthropicModel({
			compat: {
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
				supportsStrictTools: true,
			},
		});
		const messages: Message[] = [{ role: "system", content: "sys", toolsAdded: [READ_TOOL], timestamp: 0 }];
		// Add a preferred-strict tool inside the first chunk, then enough turns to freeze chunks
		messages.push({ role: "system", content: "add strict", toolsAdded: [STRICT_PREFER_TOOL], timestamp: 1 });
		for (let t = 0; t < 25; t++) {
			messages.push(
				{ role: "user", content: `u${t}`, timestamp: 10 + t * 2 },
				{
					role: "assistant",
					content: [{ type: "text", text: `a${t}` }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: USAGE,
					stopReason: "stop",
					timestamp: 11 + t * 2,
				},
			);
		}
		// Warm the chunk cache
		const warm = await captureAnthropic(model, messages, true);
		expect(JSON.stringify(warm)).toBe(JSON.stringify(await captureAnthropic(model, messages, false)));

		// Append one more turn, then trigger a 400 strict-tool rejection on the first fetch attempt:
		// if hasPreferredStrictTools were lost across the cached chunk, the retry without strict tools would not fire.
		messages.push({ role: "user", content: "final", timestamp: 999 });
		const seenPayloads: unknown[] = [];
		const fetchMock = async (_input: unknown, init?: { body?: unknown }) => {
			seenPayloads.push(JSON.parse(String(init?.body ?? "{}")));
			if (seenPayloads.length === 1) {
				return new Response(
					JSON.stringify({
						type: "error",
						error: {
							type: "invalid_request_error",
							message: "The compiled grammar is too large",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				);
			}
			const sse = `${[
				`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", model: model.id, usage: { input_tokens: 1, output_tokens: 1 } } })}`,
				`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}`,
				`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
			].join("\n\n")}\n\n`;
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		const readonlyNoop = () => undefined;
		(readonlyNoop as unknown as Record<symbol, () => boolean>)[READONLY_PAYLOAD_HOOK] = () => true;
		const result = await streamAnthropic(model, { messages } as TranscriptContext, {
			apiKey: "test-key",
			fetch: fetchMock as never,
			onPayload: readonlyNoop,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(seenPayloads.length).toBe(2);
		expect(result.strictToolsDisabled).toBe(true);
	});
});

describe("provider conversion cache equivalence (openai-responses)", () => {
	it("matches uncached conversion byte-for-byte across random conversations, tool modes, and effort switches", async () => {
		const configs = [
			{
				model: makeResponsesModel({
					compat: { supportsMidConvoSystemMessages: false, supportsToolSearch: false },
				}),
				extra: {},
			},
			{
				model: makeResponsesModel({
					compat: {
						supportsMidConvoSystemMessages: true,
						supportsAdditionalTools: true,
						supportsMidConvoEffort: true,
					},
				}),
				extra: { reasoningEffort: "high" },
			},
			{
				model: makeResponsesModel({
					compat: {
						supportsMidConvoSystemMessages: true,
						supportsToolSearch: true,
					},
				}),
				extra: {},
			},
		];

		for (let seed = 1; seed <= 6; seed++) {
			const rng = createRng(seed * 6151);
			const cfg = configs[(seed - 1) % configs.length]!;
			const messages: Message[] = [
				{ role: "system", content: `Responses system ${seed}`, toolsAdded: [READ_TOOL], timestamp: 0 },
			];

			for (let turn = 0; turn < 45; turn++) {
				messages[0] = {
					role: "system",
					content: `Responses system ${seed} turn ${turn}`,
					toolsAdded: [READ_TOOL],
					timestamp: 0,
				};
				messages.push(
					...generateRandomTurn(rng, turn, cfg.model, {
						allowSystem: true,
						allowFallback: true,
						allowForeign: true,
					}),
				);

				if (turn % 5 === 0 || turn >= 40) {
					const effortExtra =
						cfg.model.compat?.supportsMidConvoEffort && turn % 2 === 0
							? { reasoningEffort: "medium" }
							: cfg.extra;
					const cachedPayload = await captureResponses(cfg.model, messages, true, effortExtra);
					const uncachedPayload = await captureResponses(cfg.model, messages, false, effortExtra);
					expect(JSON.stringify(cachedPayload)).toBe(JSON.stringify(uncachedPayload));
				}
			}
		}
	});
});

describe("provider conversion cache work-count and fork-sharing", () => {
	function buildTrackedConversation(model: Model<Api>, turns: number) {
		let prefixContentReads = 0;
		const messages: Message[] = [{ role: "system", content: "sys", toolsAdded: [READ_TOOL], timestamp: 0 }];
		const rawMessages: Message[] = [messages[0]!];
		const wrapTracked = <T extends Message>(msg: T): T =>
			new Proxy(msg, {
				get(target, prop, receiver) {
					if (prop === "content") prefixContentReads++;
					return Reflect.get(target, prop, receiver);
				},
			});

		for (let t = 0; t < turns; t++) {
			const callId = `tc_${t}`;
			const user: UserMessage = { role: "user", content: `prompt ${t}`, timestamp: t * 4 + 1 };
			const asst: AssistantMessage = {
				role: "assistant",
				content: [
					{ type: "text", text: `calling ${t}` },
					{ type: "toolCall", id: callId, name: "read", arguments: { path: `f${t}.ts` } },
				],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: USAGE,
				stopReason: "toolUse",
				timestamp: t * 4 + 2,
			};
			const tr: ToolResultMessage = {
				role: "toolResult",
				toolCallId: callId,
				toolName: "read",
				content: [{ type: "text", text: `output ${t}` }],
				isError: false,
				timestamp: t * 4 + 3,
			};
			const done: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: `done ${t}` }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: USAGE,
				stopReason: "stop",
				timestamp: t * 4 + 4,
			};
			const track = t < turns - 10;
			for (const m of [user, asst, tr, done]) {
				rawMessages.push(m);
				messages.push(track ? wrapTracked(m) : m);
			}
		}
		return {
			messages,
			resetReads: () => {
				prefixContentReads = 0;
			},
			reads: () => prefixContentReads,
		};
	}

	it("skips converting unchanged prefix messages on subsequent turns and across forks (openai-completions)", async () => {
		const model = makeCompletionsModel();
		const conv = buildTrackedConversation(model, 80); // 320 messages, 280 tracked in prefix
		await captureCompletions(model, conv.messages, true);
		expect(conv.reads()).toBeGreaterThan(200);

		// Append one turn and re-project system prompt
		conv.resetReads();
		conv.messages[0] = { role: "system", content: "sys updated", toolsAdded: [READ_TOOL], timestamp: 0 };
		conv.messages.push({ role: "user", content: "next turn", timestamp: 99_999 });
		const turn2Cached = await captureCompletions(model, conv.messages, true);
		expect(conv.reads()).toBe(0);
		expect(JSON.stringify(turn2Cached)).toBe(JSON.stringify(await captureCompletions(model, conv.messages, false)));

		// A forked child sharing the prefix also does 0 reads of the tracked prefix on its very first request
		conv.resetReads();
		const fork = [...conv.messages.slice(0, -1), { role: "user" as const, content: "fork task", timestamp: 100_000 }];
		const forkCached = await captureCompletions(model, fork, true);
		expect(conv.reads()).toBe(0);
		expect(JSON.stringify(forkCached)).toBe(JSON.stringify(await captureCompletions(model, fork, false)));
	});

	it("skips converting unchanged prefix messages on subsequent turns (anthropic-messages)", async () => {
		const model = makeAnthropicModel();
		const conv = buildTrackedConversation(model, 80);
		await captureAnthropic(model, conv.messages, true);
		expect(conv.reads()).toBeGreaterThan(200);

		conv.resetReads();
		conv.messages[0] = { role: "system", content: "sys updated", toolsAdded: [READ_TOOL], timestamp: 0 };
		conv.messages.push({ role: "user", content: "next turn", timestamp: 99_999 });
		const turn2Cached = await captureAnthropic(model, conv.messages, true);
		expect(conv.reads()).toBe(0);
		expect(JSON.stringify(turn2Cached)).toBe(JSON.stringify(await captureAnthropic(model, conv.messages, false)));
	});

	it("skips converting unchanged prefix messages on subsequent turns (openai-responses)", async () => {
		const model = makeResponsesModel();
		const conv = buildTrackedConversation(model, 80);
		await captureResponses(model, conv.messages, true);
		expect(conv.reads()).toBeGreaterThan(200);

		conv.resetReads();
		conv.messages[0] = { role: "system", content: "sys updated", toolsAdded: [READ_TOOL], timestamp: 0 };
		conv.messages.push({ role: "user", content: "next turn", timestamp: 99_999 });
		const turn2Cached = await captureResponses(model, conv.messages, true);
		expect(conv.reads()).toBe(0);
		expect(JSON.stringify(turn2Cached)).toBe(JSON.stringify(await captureResponses(model, conv.messages, false)));
	});

	it("does not cache chunks whose newly serialized bytes exceed MAX_CONVERSION_CHUNK_NEW_BYTES", async () => {
		const model = makeCompletionsModel();
		const hugePayload = "x".repeat(MAX_CONVERSION_CHUNK_NEW_BYTES + 1024);
		let hugeArgReads = 0;
		const messages: Message[] = [{ role: "system", content: "sys", timestamp: 0 }];
		for (let t = 0; t < 25; t++) {
			const tcArgs: Record<string, string> = t === 2 ? { content: hugePayload } : { path: `f${t}.ts` };
			const asst: AssistantMessage = {
				role: "assistant",
				content: [{ type: "toolCall", id: `c_${t}`, name: "write", arguments: tcArgs }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: USAGE,
				stopReason: "toolUse",
				timestamp: t * 3 + 1,
			};
			messages.push(
				{ role: "user", content: `u${t}`, timestamp: t * 3 },
				t === 2
					? new Proxy(asst, {
							get(target, prop, receiver) {
								if (prop === "content") hugeArgReads++;
								return Reflect.get(target, prop, receiver);
							},
						})
					: asst,
				{
					role: "toolResult",
					toolCallId: `c_${t}`,
					toolName: "write",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: t * 3 + 2,
				},
			);
		}
		await captureCompletions(model, messages, true);
		const afterFirst = hugeArgReads;
		expect(afterFirst).toBeGreaterThan(0);

		messages.push({ role: "user", content: "next", timestamp: 999 });
		await captureCompletions(model, messages, true);
		// Huge chunk was not pinned, so turn 2 had to convert it again instead of retaining the large JSON string.
		expect(hugeArgReads).toBeGreaterThan(afterFirst);
	});
});

describe("provider conversion cache mutation isolation and security", () => {
	it("never mutates cached wire objects when cache_control breakpoints move across turns", async () => {
		const model = makeAnthropicModel();
		const messages: Message[] = [{ role: "system", content: "sys", timestamp: 0 }];
		for (let t = 0; t < 20; t++) {
			messages.push(
				{ role: "user", content: `user-${t}`, timestamp: t * 2 + 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: `asst-${t}` }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: USAGE,
					stopReason: "stop",
					timestamp: t * 2 + 2,
				},
			);
		}
		messages.push({ role: "user", content: "checkpoint-tail", timestamp: 500 });

		const turn1 = (await captureAnthropic(model, messages, true)) as { messages: Array<{ content: unknown }> };
		const turn1Snapshot = JSON.stringify(turn1);

		// Append another 20 turns so "checkpoint-tail" now lives inside a frozen cached chunk without cache_control
		for (let t = 20; t < 40; t++) {
			messages.push(
				{
					role: "assistant",
					content: [{ type: "text", text: `asst-${t}` }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: USAGE,
					stopReason: "stop",
					timestamp: 600 + t * 2,
				},
				{ role: "user", content: `user-${t}`, timestamp: 601 + t * 2 },
			);
		}

		const turn2Cached = await captureAnthropic(model, messages, true);
		const turn2Uncached = await captureAnthropic(model, messages, false);
		expect(JSON.stringify(turn2Cached)).toBe(JSON.stringify(turn2Uncached));
		// Turn 1's captured object was not retroactively mutated either
		expect(JSON.stringify(turn1)).toBe(turn1Snapshot);
	});

	it("invalidates a cached prefix when an earlier message is replaced while the anchor stays identical", async () => {
		const model = makeCompletionsModel();
		const messages: Message[] = [{ role: "system", content: "sys", timestamp: 0 }];
		for (let t = 0; t < 25; t++) {
			messages.push(
				{ role: "user", content: `orig-${t}`, timestamp: t * 2 + 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: `reply-${t}` }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: USAGE,
					stopReason: "stop",
					timestamp: t * 2 + 2,
				},
			);
		}
		// Warm chunk cache (anchors at messages[34], etc.)
		await captureCompletions(model, messages, true);
		// Replace an earlier message inside the cached chunk while keeping all anchor objects identical
		messages[3] = { role: "user", content: "EDITED_PREFIX_MESSAGE", timestamp: 9999 };
		const cached = await captureCompletions(model, messages, true);
		const uncached = await captureCompletions(model, messages, false);
		expect(JSON.stringify(cached)).toBe(JSON.stringify(uncached));
		expect(JSON.stringify(cached)).toContain("EDITED_PREFIX_MESSAGE");
	});

	it("never checkpoints on an aborted assistant, keeping consecutive tool results grouped across it", async () => {
		const model = makeAnthropicModel();
		const messages: Message[] = [{ role: "system", content: "sys", timestamp: 0 }];
		// 15 turns (indices 1..30) + user (31) + assistant(c1,c2) (32) + TR_1 (33) + A_aborted (34):
		// index 34 is the very first assistant at >= cut + CONVERSION_CHUNK_MIN_MESSAGES (1 + 32 = 33).
		for (let t = 0; t < 15; t++) {
			messages.push(
				{ role: "user", content: `u-${t}`, timestamp: t * 2 + 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: `a-${t}` }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: USAGE,
					stopReason: "stop",
					timestamp: t * 2 + 2,
				},
			);
		}
		messages.push(
			{ role: "user", content: "call tools", timestamp: 199 },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } },
					{ type: "toolCall", id: "c2", name: "read", arguments: { path: "b" } },
				],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: USAGE,
				stopReason: "toolUse",
				timestamp: 200,
			},
			{
				role: "toolResult",
				toolCallId: "c1",
				toolName: "read",
				content: [{ type: "text", text: "r1" }],
				isError: false,
				timestamp: 201,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "partial" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: USAGE,
				stopReason: "aborted",
				timestamp: 202,
			},
			{ role: "user", content: "keep-alive", timestamp: 203 },
		);
		// Warm cache before TR_2 replaces the tail after A_aborted (so A_aborted at index 34 has messages after it)
		await captureAnthropic(model, messages, true);
		// Replace the tail after A_aborted with TR_2: transformMessages drops A_aborted,
		// so TR_1 and TR_2 MUST merge into one Anthropic user message.
		messages[messages.length - 1] = {
			role: "toolResult",
			toolCallId: "c2",
			toolName: "read",
			content: [{ type: "text", text: "r2" }],
			isError: false,
			timestamp: 204,
		};
		const cached = await captureAnthropic(model, messages, true);
		const uncached = await captureAnthropic(model, messages, false);
		expect(JSON.stringify(cached)).toBe(JSON.stringify(uncached));
	});

	it("aborts prefix reuse when a suffix fallback drops a tool call id seen in a cached prefix", async () => {
		const model = makeAnthropicModel();
		const messages: Message[] = [
			{ role: "system", content: "sys", timestamp: 0 },
			{
				role: "toolResult",
				toolCallId: "shared_fb_id",
				toolName: "read",
				content: [{ type: "text", text: "earlier result" }],
				isError: false,
				timestamp: 1,
			},
		];
		for (let t = 0; t < 20; t++) {
			messages.push(
				{ role: "user", content: `u-${t}`, timestamp: 10 + t * 2 },
				{
					role: "assistant",
					content: [{ type: "text", text: `a-${t}` }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: USAGE,
					stopReason: "stop",
					timestamp: 11 + t * 2,
				},
			);
		}
		// Warm chunk cache containing the earlier toolResult with shared_fb_id
		await captureAnthropic(model, messages, true);
		// Append a suffix fallback dropping shared_fb_id
		messages.push({
			role: "assistant",
			content: [
				{ type: "toolCall", id: "shared_fb_id", name: "read", arguments: { path: "x" } },
				{ type: "fallback", fromModel: "old", toModel: model.id },
				{ type: "text", text: "after fallback" },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: USAGE,
			stopReason: "stop",
			timestamp: 500,
		});
		const cached = await captureAnthropic(model, messages, true);
		const uncached = await captureAnthropic(model, messages, false);
		expect(JSON.stringify(cached)).toBe(JSON.stringify(uncached));
		expect(JSON.stringify(cached)).not.toContain("earlier result");
	});

	it("does not mutate cached string messages in place when applying cache_control at a checkpoint inside a cached chunk", async () => {
		const model = makeAnthropicModel();
		const messages: Message[] = [{ role: "system", content: "sys", timestamp: 0 }];
		for (let t = 0; t < 25; t++) {
			messages.push(
				{
					role: "user",
					content: `user-${t}`,
					...(t === 10 ? { cacheBreakpoint: true } : {}),
					timestamp: t * 2 + 1,
				},
				{
					role: "assistant",
					content: [{ type: "text", text: `asst-${t}` }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: USAGE,
					stopReason: "stop",
					timestamp: t * 2 + 2,
				},
			);
		}
		// Turn 1 (cacheRetention: "none"): freezes chunk containing user-10 (string content, cacheBreakpoint: true)
		const noneBefore = JSON.stringify(await captureAnthropic(model, messages, true, { cacheRetention: "none" }));
		// Turn 2 (cacheRetention: "short"): puts cache_control on user-10 inside the cached chunk via copy-on-write
		const withCache = JSON.stringify(await captureAnthropic(model, messages, true, { cacheRetention: "short" }));
		expect(withCache).toBe(
			JSON.stringify(await captureAnthropic(model, messages, false, { cacheRetention: "short" })),
		);
		expect(withCache).toContain('"cache_control"');
		// Turn 3 (cacheRetention: "none"): cached chunk must still be clean (user-10 still a plain string, no cache_control)
		const noneAfter = JSON.stringify(await captureAnthropic(model, messages, true, { cacheRetention: "none" }));
		expect(noneAfter).toBe(noneBefore);
		expect(noneAfter).not.toContain('"cache_control"');
	});

	it("isolates cached chunks from untrusted onPayload mutations and dynamic read-only opt-out", async () => {
		const model = makeCompletionsModel();
		const messages: Message[] = [{ role: "system", content: "sys", timestamp: 0 }];
		for (let t = 0; t < 25; t++) {
			messages.push(
				{ role: "user", content: `clean-user-${t}`, timestamp: t * 2 + 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: `clean-asst-${t}` }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: USAGE,
					stopReason: "stop",
					timestamp: t * 2 + 2,
				},
			);
		}

		// Warm cache with read-only hook
		const baseline = JSON.stringify(await captureCompletions(model, messages, true));

		// Untrusted onPayload mutates payload.messages[1] in place
		await streamCompletions(model, { messages } as TranscriptContext, {
			apiKey: "test-key",
			onPayload: (payload) => {
				const p = payload as { messages: Array<{ content: string }> };
				p.messages[1]!.content = "POISONED_BY_UNTRUSTED_HOOK";
				throw new PayloadCaptured(payload);
			},
		}).result();

		// Dynamic read-only hook toggles to false (modeling an extension added via /reload) and mutates in place
		let readonlyAllowed = false;
		const dynamicHook = (payload: unknown): never => {
			const p = payload as { messages: Array<{ content: string }> };
			p.messages[1]!.content = "POISONED_BY_DYNAMIC_HOOK";
			throw new PayloadCaptured(payload);
		};
		(dynamicHook as unknown as Record<symbol, () => boolean>)[READONLY_PAYLOAD_HOOK] = () => readonlyAllowed;
		await streamCompletions(model, { messages } as TranscriptContext, {
			apiKey: "test-key",
			onPayload: dynamicHook,
		}).result();

		// Subsequent read-only request must still return the exact clean baseline
		readonlyAllowed = true;
		const after = JSON.stringify(await captureCompletions(model, messages, true));
		expect(after).toBe(baseline);
		expect(after).not.toContain("POISONED");
	});

	it("keeps public mutable Context callers uncached when no internal read-only marker is present", async () => {
		const configs = [
			{
				label: "openai-completions",
				streamFn: streamCompletions as (
					m: Model<Api>,
					c: TranscriptContext,
					o: Record<string, unknown>,
				) => { result: () => Promise<unknown> },
				model: makeCompletionsModel(),
			},
			{
				label: "anthropic-messages",
				streamFn: streamAnthropic as (
					m: Model<Api>,
					c: TranscriptContext,
					o: Record<string, unknown>,
				) => { result: () => Promise<unknown> },
				model: makeAnthropicModel(),
			},
			{
				label: "openai-responses",
				streamFn: streamResponses as (
					m: Model<Api>,
					c: TranscriptContext,
					o: Record<string, unknown>,
				) => { result: () => Promise<unknown> },
				model: makeResponsesModel(),
			},
		];

		for (const { label, streamFn, model } of configs) {
			const messages: Message[] = [{ role: "system", content: "sys", timestamp: 0 }];
			for (let t = 0; t < 25; t++) {
				messages.push(
					{ role: "user", content: `draft-${t}`, timestamp: t * 2 + 1 },
					{
						role: "assistant",
						content: [{ type: "text", text: `reply-${t}` }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: USAGE,
						stopReason: "stop",
						timestamp: t * 2 + 2,
					},
				);
			}
			const sendRaw = async (): Promise<string> => {
				let wire = "";
				await streamFn(model, { messages } as TranscriptContext, {
					apiKey: "test-key",
					fetch: async (request: Request | string, init?: RequestInit) => {
						wire = typeof init?.body === "string" ? init.body : await (request as Request).text();
						return new Response(JSON.stringify({ error: { message: "not sent" } }), {
							status: 400,
							headers: { "content-type": "application/json" },
						});
					},
				}).result();
				return wire;
			};

			const first = await sendRaw();
			expect(first, label).toContain("draft-0");
			// Mutate an earlier message in place: public callers without the internal immutable-input
			// marker must observe the edit on the next request.
			(messages[1] as { content: string }).content = "edited-visible-message";
			const second = await sendRaw();
			expect(second, label).toContain("edited-visible-message");
			expect(second, label).not.toContain("draft-0");
		}
	});

	it("keeps exported convertMessages and convertResponsesMessages isolated from caller mutations", async () => {
		const compModel = makeCompletionsModel();
		const respModel = makeResponsesModel();
		const messages: Message[] = [{ role: "system", content: "sys", timestamp: 0 }];
		for (let t = 0; t < 25; t++) {
			messages.push(
				{ role: "user", content: `msg-${t}`, timestamp: t * 2 + 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: `reply-${t}` }],
					api: compModel.api,
					provider: compModel.provider,
					model: compModel.id,
					usage: USAGE,
					stopReason: "stop",
					timestamp: t * 2 + 2,
				},
			);
		}

		const baselineComp = JSON.stringify(await captureCompletions(compModel, messages, true));
		const directComp = convertCompletionsMessages(compModel, { messages } as TranscriptContext, {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			supportsUsageInStreaming: true,
			maxTokensField: "max_completion_tokens",
			requiresToolResultName: false,
			requiresAssistantAfterToolResult: false,
			requiresNonNullAssistantContent: false,
			requiresThinkingAsText: false,
			requiresReasoningContentOnAssistantMessages: false,
			thinkingFormat: "openai",
			supportsStrictMode: false,
			supportsOpenAIGrammarTools: false,
			supportsMidConvoSystemMessages: false,
			supportsMidConvoToolAdditions: false,
			supportsLongCacheRetention: false,
			supportsTemperature: true,
			supportsForcedToolChoice: true,
			sendSessionAffinityHeaders: false,
			sessionAffinityFormat: "openai",
			requiresToolsWithToolHistory: false,
			promptCacheKeyMode: "auto",
			chatTemplateKwargs: {},
			chatTemplateArgs: {},
			cacheControlFormat: undefined,
			supportsFinishReason: true,
			openRouterRouting: {},
			vercelGatewayRouting: {},
			zaiToolStream: false,
		});
		(directComp[1] as { content: string }).content = "MUTATED_DIRECT";
		expect(JSON.stringify(await captureCompletions(compModel, messages, true))).toBe(baselineComp);

		const baselineResp = JSON.stringify(await captureResponses(respModel, messages, true));
		const directResp = convertResponsesMessages(respModel, { messages } as TranscriptContext, new Set(["openai"]));
		(directResp[1] as { content: unknown }).content = "MUTATED_DIRECT_RESP";
		expect(JSON.stringify(await captureResponses(respModel, messages, true))).toBe(baselineResp);
	});
});
