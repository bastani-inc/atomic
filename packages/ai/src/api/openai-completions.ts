import type OpenAI from "openai";
import type {
	ChatCompletionAssistantMessageParam,
	ChatCompletionChunk,
	ChatCompletionContentPart,
	ChatCompletionContentPartImage,
	ChatCompletionContentPartText,
	ChatCompletionDeveloperMessageParam,
	ChatCompletionMessageParam,
	ChatCompletionMessageToolCall,
	ChatCompletionSystemMessageParam,
	ChatCompletionToolMessageParam,
} from "openai/resources/chat/completions.js";
import {
	appendSystemUpdatesRange,
	CONVERSION_CHUNK_MIN_MESSAGES,
	type ConversionChunk,
	type ConversionChunkCache,
	collectSystemMessagesRange,
	isReadonlyPayloadHook,
	isSafeCheckpointAnchor,
	lookupConversionPrefix,
	materializeChunkOutputs,
	recordConversionChunk,
	serializeStringMap,
	splitLeadingSystemRun,
} from "../internal/conversion-cache.ts";
import { type TransformSegmentState, transformMessageSegment } from "../internal/transform-messages-core.ts";
import { calculateCost, clampThinkingLevel } from "../models.ts";
import { normalizeProviderId } from "../provider-id.ts";
import { githubCopilotEmptyResponse, recordGitHubCopilotFailure } from "../providers/github-copilot-errors.ts";
import {
	inferGitHubCopilotStopReason,
	recordGitHubCopilotInferredStopReason,
} from "../providers/github-copilot-stop-reason.ts";
import { GitHubCopilotStreamAttempt } from "../providers/github-copilot-stream-attempt.ts";
import type {
	AssistantMessage,
	CacheRetention,
	ChatTemplateKwargValue,
	ImageContent,
	JsonValue,
	Message,
	Model,
	OpenAICompletionsCompat,
	ProviderEnv,
	ProviderHeaders,
	SimpleStreamOptions,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingBudgets,
	ThinkingContent,
	ThinkingLevel,
	ThinkingTokenBudgetField,
	Tool,
	ToolCall,
	ToolResultMessage,
} from "../types.ts";
import {
	appendProviderResponseFailureDiagnostic,
	formatProviderError,
	normalizeProviderError,
} from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { shortHash } from "../utils/hash.ts";
import { headersToRecord } from "../utils/headers.ts";
import { type ClientIdentity, getIdentityHeaders } from "../utils/identity.ts";
import {
	applyOpenRouterReportedCost,
	isOpenRouterModel,
	type OpenRouterUsageAccounting,
} from "../utils/openrouter-cost.ts";
import { getAtomicEnvValue } from "../utils/provider-env.ts";
import { ProviderRetryTransport, retryProviderRequest } from "../utils/provider-retry.ts";
import { withBoundedProviderHooks } from "../utils/provider-stream-hooks.ts";
import { admitOpenAIRequests, getFetchAdmission, wrapFetchPreservingAdmission } from "../utils/request-admission.js";
import { skipOpenAIProviderRetry } from "../utils/responses-errors/codes.ts";
import { getProviderRetryAfterMs } from "../utils/retry-hints.ts";
import { RetryDeadlineError } from "../utils/retry-sleep.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { sdkTimerBackstop } from "../utils/sdk-timeout.js";
import { DoneEventWatch } from "../utils/sse.ts";
import { createStreamDeadline } from "../utils/stream-deadline.ts";
import { recordStreamDeadlineFailure } from "../utils/stream-deadline-failure/diagnostic.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";
import { getSystemMessageText, renderSystemMessageUpdate } from "../utils/text.ts";
import { recordLowestThinkingOffFallback, recordThinkingOffFallback } from "../utils/thinking-off.ts";
import { recordTlsCertificateRefusal } from "../utils/tls-certificate.ts";
import { TOOL_RESULTS_BRIDGE_TEXT } from "../utils/tool-results-bridge.ts";
import {
	getCurrentSystemMessage,
	getCurrentTools,
	getDeclaredTools,
	resolveRequestTranscript,
	resolveTranscriptTools,
	type TranscriptContext,
	type TranscriptTools,
} from "../utils/transcript.ts";
import {
	appendGrammarToolInputJsonDelta,
	closeGrammarToolInputJson,
	createGrammarToolInputProperties,
	type GrammarToolInputJsonBuffer,
	getGrammarToolInput,
	getJsonSchemaToolParameters,
	resolveGrammarConstrainedSampling,
	resolveJsonSchemaStrictSampling,
} from "./constrained-sampling.ts";
import {
	buildCopilotDynamicHeaders,
	hasCopilotVisionInput,
	preserveCopilotIntegrationHeader,
} from "./github-copilot-headers.ts";
import { clampOpenAIPromptCacheKey } from "./openai-prompt-cache.ts";
import { isOpenAITracingEndpoint, openAIRequestFetch, sendsIdempotencyKey } from "./openai-request-headers.js";
import { openAIIdempotencyConflict, RetryHintOpenAI } from "./openai-retry-hint-client.ts";
import {
	buildBaseOptions,
	clampThinkingBudgetToAnswerRoom,
	resolveSamplingParams,
	thinkingBudgetForLevel,
} from "./simple-options.ts";
import { transformMessages } from "./transform-messages.ts";

/**
 * Check if conversation messages contain tool calls or tool results.
 * This is needed because Anthropic (via proxy) requires the tools param
 * to be present when messages include tool_calls or tool role messages.
 */
function hasHeader(headers: ProviderHeaders | undefined, name: string): boolean {
	if (!headers) return false;
	const expected = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === expected && value !== null && value.trim().length > 0) return true;
	}
	return false;
}

function getClientApiKey(provider: string, apiKey: string | undefined, headers: ProviderHeaders | undefined): string {
	if (apiKey) return apiKey;
	if (hasHeader(headers, "authorization") || hasHeader(headers, "cf-aig-authorization")) return "unused";
	throw new Error(`No API key for provider: ${provider}`);
}

function hasToolHistory(messages: Message[]): boolean {
	for (const msg of messages) {
		if (msg.role === "toolResult") {
			return true;
		}
		if (msg.role === "assistant") {
			if (msg.content.some((block) => block.type === "toolCall")) {
				return true;
			}
		}
	}
	return false;
}

function isImageContentBlock(block: { type: string }): block is ImageContent {
	return block.type === "image";
}

function isReasoningDetailObject(detail: unknown): detail is Record<string, unknown> {
	return typeof detail === "object" && detail !== null && !Array.isArray(detail);
}

function hasValidCommonReasoningDetailFields(candidate: Record<string, unknown>): boolean {
	return (
		(candidate.id === undefined || candidate.id === null || typeof candidate.id === "string") &&
		(candidate.format === undefined || typeof candidate.format === "string") &&
		(candidate.index === undefined || typeof candidate.index === "number")
	);
}

function isOpenAIReasoningDetail(detail: unknown): detail is OpenAIReasoningDetail {
	if (!isReasoningDetailObject(detail) || !hasValidCommonReasoningDetailFields(detail)) {
		return false;
	}
	switch (detail.type) {
		case "reasoning.summary":
			return typeof detail.summary === "string";
		case "reasoning.encrypted":
			return typeof detail.data === "string";
		case "reasoning.text":
			return (
				typeof detail.text === "string" &&
				(detail.signature === undefined || detail.signature === null || typeof detail.signature === "string")
			);
		default:
			return false;
	}
}

export interface OpenAICompletionsOptions extends StreamOptions {
	toolChoice?: OpenAI.Chat.Completions.ChatCompletionToolChoiceOption;
	reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	/** Token budgets per thinking level. Used when `compat.thinkingTokenBudgetField` or `compat.supportsThinkingTokenBudget` is set, or by `{ "$var": "thinking.budget" }`. */
	thinkingBudgets?: ThinkingBudgets;
}

export interface ConvertCompletionsMessagesOptions {
	grammarToolInputProperties?: ReadonlyMap<string, string>;
}

interface OpenAICompatCacheControl {
	type: "ephemeral";
	ttl?: string;
}

type ResolvedOpenAICompletionsCompat = Omit<
	Required<OpenAICompletionsCompat>,
	| "cacheControlFormat"
	| "supportsThinkingTokenBudget"
	| "promptCacheKeyMode"
	| "thinkingTokenBudgetField"
	| "supportsMidConvoSystemMessages"
	| "supportsMidConvoToolAdditions"
	| "vllmPriority"
	| "supportsTemperature"
	| "supportsForcedToolChoice"
	| "sendIdempotencyKey"
> & {
	cacheControlFormat?: OpenAICompletionsCompat["cacheControlFormat"];
	promptCacheKeyMode?: OpenAICompletionsCompat["promptCacheKeyMode"];
	supportsThinkingTokenBudget?: OpenAICompletionsCompat["supportsThinkingTokenBudget"];
	thinkingTokenBudgetField?: OpenAICompletionsCompat["thinkingTokenBudgetField"];
	supportsMidConvoSystemMessages?: OpenAICompletionsCompat["supportsMidConvoSystemMessages"];
	supportsMidConvoToolAdditions?: OpenAICompletionsCompat["supportsMidConvoToolAdditions"];
	vllmPriority?: OpenAICompletionsCompat["vllmPriority"];
	/** Optional so callers that build a resolved compat literal need not restate the defaults. */
	supportsTemperature?: OpenAICompletionsCompat["supportsTemperature"];
	supportsForcedToolChoice?: OpenAICompletionsCompat["supportsForcedToolChoice"];
};

type ResolvedChatTemplateKwargValue = string | number | boolean | null;

type ChatCompletionInstructionMessageParam = ChatCompletionDeveloperMessageParam | ChatCompletionSystemMessageParam;

type KimiToolSystemMessageParam = {
	role: "system";
	tools: OpenAI.Chat.Completions.ChatCompletionTool[];
};

type OpenAIReasoningDetailBase = Record<string, JsonValue> & {
	id?: string | null;
	format?: string;
	index?: number;
};

type OpenAIReasoningSummaryDetail = OpenAIReasoningDetailBase & {
	type: "reasoning.summary";
	summary: string;
};

type OpenAIEncryptedReasoningDetail = OpenAIReasoningDetailBase & {
	type: "reasoning.encrypted";
	data: string;
};

type OpenAIReasoningTextDetail = OpenAIReasoningDetailBase & {
	type: "reasoning.text";
	text: string;
	signature?: string | null;
};

type OpenAIReasoningDetail = OpenAIReasoningSummaryDetail | OpenAIEncryptedReasoningDetail | OpenAIReasoningTextDetail;

function parseOpenAIReasoningDetails(signature: string | undefined): OpenAIReasoningDetail[] | undefined {
	if (!signature) return undefined;
	try {
		const parsed = JSON.parse(signature) as unknown;
		return Array.isArray(parsed) && parsed.length > 0 && parsed.every(isOpenAIReasoningDetail) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function parseLegacyEncryptedReasoningDetail(
	signature: string | undefined,
): OpenAIEncryptedReasoningDetail | undefined {
	if (!signature) return undefined;
	try {
		const parsed = JSON.parse(signature) as unknown;
		return isOpenAIReasoningDetail(parsed) &&
			parsed.type === "reasoning.encrypted" &&
			typeof parsed.id === "string" &&
			parsed.id.length > 0 &&
			parsed.data.length > 0
			? parsed
			: undefined;
	} catch {
		return undefined;
	}
}
function fillMissingCommonReasoningDetailFields(
	target: OpenAIReasoningDetailBase,
	source: OpenAIReasoningDetail,
): void {
	target.id ??= source.id;
	target.format ||= source.format;
	target.index ??= source.index;
}

function canMergeOpenAIReasoningDetails(last: OpenAIReasoningDetailBase, next: OpenAIReasoningDetailBase): boolean {
	if (last.id !== undefined && next.id !== undefined && last.id !== next.id) return false;
	if (last.index !== undefined && next.index !== undefined && last.index !== next.index) return false;
	return true;
}

function appendOpenAIReasoningDetail(details: OpenAIReasoningDetail[], detail: OpenAIReasoningDetail): void {
	const lastDetail = details[details.length - 1];
	if (
		detail.type === "reasoning.text" &&
		lastDetail?.type === "reasoning.text" &&
		canMergeOpenAIReasoningDetails(lastDetail, detail)
	) {
		lastDetail.text += detail.text;
		lastDetail.signature ||= detail.signature;
		fillMissingCommonReasoningDetailFields(lastDetail, detail);
		return;
	}
	if (
		detail.type === "reasoning.summary" &&
		lastDetail?.type === "reasoning.summary" &&
		canMergeOpenAIReasoningDetails(lastDetail, detail)
	) {
		lastDetail.summary += detail.summary;
		fillMissingCommonReasoningDetailFields(lastDetail, detail);
		return;
	}
	details.push({ ...detail });
}

const OPENAI_COMPLETIONS_REASONING_FIELDS = ["reasoning", "reasoning_content", "reasoning_text"] as const;

type OpenAICompletionsReasoningField = (typeof OPENAI_COMPLETIONS_REASONING_FIELDS)[number];

function isOpenAICompletionsReasoningField(field: string): field is OpenAICompletionsReasoningField {
	return OPENAI_COMPLETIONS_REASONING_FIELDS.includes(field as OpenAICompletionsReasoningField);
}

/**
 * GitHub Copilot's Gemini models stream their reasoning as an opaque `reasoning_opaque` value that must be sent back
 * unchanged on the same assistant message. Atomic keeps it as the signature of a redacted thinking block.
 */
const OPAQUE_REASONING_SIGNATURE_PREFIX = "reasoning_opaque:";

function encodeOpaqueReasoning(data: string): string {
	return `${OPAQUE_REASONING_SIGNATURE_PREFIX}${data}`;
}

function decodeOpaqueReasoning(block: ThinkingContent): string | undefined {
	const signature = block.thinkingSignature;
	return signature?.startsWith(OPAQUE_REASONING_SIGNATURE_PREFIX)
		? signature.slice(OPAQUE_REASONING_SIGNATURE_PREFIX.length)
		: undefined;
}

type ChatCompletionAssistantMessageParamWithReasoning = ChatCompletionAssistantMessageParam &
	Partial<Record<OpenAICompletionsReasoningField, string>> & {
		reasoning_details?: JsonValue[];
		reasoning_opaque?: string;
	};

type ChatCompletionTextPartWithCacheControl = ChatCompletionContentPartText & {
	cache_control?: OpenAICompatCacheControl;
};

type ChatCompletionToolWithCacheControl = OpenAI.Chat.Completions.ChatCompletionTool & {
	cache_control?: OpenAICompatCacheControl;
};

function resolveCacheRetention(cacheRetention?: CacheRetention, env?: ProviderEnv): CacheRetention {
	if (cacheRetention) {
		return cacheRetention;
	}
	if (getAtomicEnvValue("CACHE_RETENTION", env) === "long") {
		return "long";
	}
	return "short";
}

const EMPTY_GRAMMAR_TOOL_PROPERTIES: ReadonlyMap<string, string> = new Map();

export const stream: StreamFunction<"openai-completions", OpenAICompletionsOptions> = (
	model: Model<"openai-completions">,
	context: TranscriptContext,
	options?: OpenAICompletionsOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	const compat = getCompat(model);
	const copilotContext =
		model.provider === "github-copilot"
			? resolveRequestTranscript(context, compat.supportsMidConvoSystemMessages)
			: context;

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "pending",
			timestamp: Date.now(),
		};

		// `reasoning_details` are replay metadata, not user-visible stream deltas.
		// Keep them in memory during streaming and serialize once when the block is finalized.
		// An opaque reasoning block keeps its own signature.
		let streamedReasoningDetails: OpenAIReasoningDetail[] | undefined;
		const applyStreamedReasoningDetails = (block: ThinkingContent): void => {
			if (streamedReasoningDetails !== undefined && block.redacted !== true) {
				block.thinkingSignature = JSON.stringify(streamedReasoningDetails);
			}
		};

		const streamDeadline = createStreamDeadline(options?.streamDeadlineMs, options?.signal, stream);
		options = withBoundedProviderHooks(options, streamDeadline);
		const streamAttempt = new GitHubCopilotStreamAttempt();
		// GitHub Copilot sometimes ends a response stream normally without a finish reason (seen with Gemini models);
		// whether the stream delivered its final `[DONE]` tells such a response from a stream that was cut off.
		const doneEvent = model.provider === "github-copilot" ? new DoneEventWatch() : undefined;

		try {
			const apiKey = getClientApiKey(model.provider, options?.apiKey, options?.headers);
			const grammarToolInputProperties = compat.supportsOpenAIGrammarTools
				? createGrammarToolInputProperties(
						compat.supportsMidConvoSystemMessages
							? getDeclaredTools(context.messages)
							: getCurrentTools(context.messages),
						true,
					)
				: EMPTY_GRAMMAR_TOOL_PROPERTIES;
			const cacheRetention = resolveCacheRetention(options?.cacheRetention, options?.env);
			const cacheSessionId = cacheRetention === "none" ? undefined : options?.sessionId;
			const retryTransport = ProviderRetryTransport.for(options);
			const transportFetch = retryTransport?.fetch ?? options?.fetch;
			const client = createClient(
				model,
				copilotContext,
				apiKey,
				options?.headers,
				options?.identity,
				doneEvent
					? wrapFetchPreservingAdmission(transportFetch ?? globalThis.fetch, (send) => doneEvent.watch(send))
					: transportFetch,
				cacheSessionId,
				compat,
				options?.apiKey,
				options?.logicalRequestId,
			);
			const thinkingOffFallback = options?.reasoningEffort
				? undefined
				: recordCompletionsThinkingOffFallback(model, compat, output);
			const reasoningOptions = thinkingOffFallback ? { ...options, reasoningEffort: thinkingOffFallback } : options;
			let params = buildParams(model, context, reasoningOptions, compat, cacheRetention, grammarToolInputProperties);
			const nextParams = await options?.onPayload?.(params, model);
			if (nextParams !== undefined) {
				params = nextParams as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming;
			}
			const requestOptions = {
				...sdkTimerBackstop(options?.timeoutMs),
				signal: streamDeadline.signal,
				maxRetries: 0,
			};
			const { data: openaiStream, response } = await retryProviderRequest(
				() => {
					streamAttempt.begin();
					return client.chat.completions.create(params, requestOptions).withResponse();
				},
				{
					maxRetries: options?.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs,
					signal: streamDeadline.signal,
					noRetry: (error) =>
						skipOpenAIProviderRetry(error) ||
						openAIIdempotencyConflict(error, sendsIdempotencyKey(model)) !== undefined,
				},
				retryTransport,
			);
			await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
			stream.push({ type: "start", partial: output });
			streamAttempt.respond(response.headers);

			// Stream state of a tool call, kept off the content block so it never reaches partials: JSON arguments, or
			// the input of a grammar (custom) tool.
			type ToolCallInput =
				| { readonly kind: "json"; readonly arguments: ToolCallArgumentsStream }
				| { readonly kind: "custom"; readonly property: string; readonly buffer: GrammarToolInputJsonBuffer };
			type ToolCallState = { streamIndex: number | undefined; input: ToolCallInput };
			type StreamingBlock = TextContent | ThinkingContent | ToolCall;
			type StreamingToolCallDelta = {
				index?: number;
				id?: string;
				type?: string;
				function?: { name?: string; arguments?: string };
				custom?: { name?: string; input?: string };
			};

			let textBlock: TextContent | null = null;
			let thinkingBlock: ThinkingContent | null = null;
			let opaqueReasoning: { block: ThinkingContent; data: string } | null = null;
			let hasFinishReason = false;
			// Set when a finished tool call is not provably complete, which only a finish reason can then vouch for.
			let incompleteToolCall = false;
			const toolCallBlocksByIndex = new Map<number, ToolCall>();
			const toolCallBlocksById = new Map<string, ToolCall>();
			const toolCallStates = new Map<ToolCall, ToolCallState>();
			const blocks = output.content as StreamingBlock[];
			const getContentIndex = (block: StreamingBlock) => blocks.indexOf(block);
			const customInput = (property: string): ToolCallInput => ({
				kind: "custom",
				property,
				buffer: { input: "", started: false, closed: false },
			});
			const finishBlock = (block: StreamingBlock) => {
				const contentIndex = getContentIndex(block);
				if (contentIndex === -1) {
					return;
				}
				if (block.type === "text") {
					stream.push({
						type: "text_end",
						contentIndex,
						content: block.text,
						partial: output,
					});
				} else if (block.type === "thinking") {
					applyStreamedReasoningDetails(block);
					stream.push({
						type: "thinking_end",
						contentIndex,
						content: block.thinking,
						partial: output,
					});
				} else if (block.type === "toolCall") {
					const input = toolCallStates.get(block)!.input;
					toolCallStates.delete(block);
					if (input.kind === "custom") {
						// A custom tool's input has no end of its own on this API.
						incompleteToolCall = true;
						const delta = closeGrammarToolInputJson(input.buffer, input.property, undefined);
						if (delta !== undefined) {
							stream.push({
								type: "toolcall_delta",
								contentIndex,
								delta,
								partial: output,
							});
						}
					} else {
						Object.assign(block, input.arguments.finish());
						// Arguments cut off mid-object do not parse; a call with no arguments has `{}`.
						if (!block.name || input.arguments.text.trim() === "" || block.argumentsError !== undefined) {
							incompleteToolCall = true;
						}
					}
					stream.push({
						type: "toolcall_end",
						contentIndex,
						toolCall: block,
						partial: output,
					});
				}
			};
			const ensureTextBlock = () => {
				if (!textBlock) {
					textBlock = { type: "text", text: "" };
					blocks.push(textBlock);
					stream.push({ type: "text_start", contentIndex: getContentIndex(textBlock), partial: output });
				}
				return textBlock;
			};
			const ensureThinkingBlock = (thinkingSignature: string) => {
				if (!thinkingBlock) {
					thinkingBlock = {
						type: "thinking",
						thinking: "",
						thinkingSignature,
					};
					blocks.push(thinkingBlock);
					stream.push({ type: "thinking_start", contentIndex: getContentIndex(thinkingBlock), partial: output });
				}
				return thinkingBlock;
			};
			const appendOpaqueReasoning = (delta: string) => {
				if (!opaqueReasoning) {
					opaqueReasoning = { block: { type: "thinking", thinking: "", redacted: true }, data: "" };
					blocks.push(opaqueReasoning.block);
					stream.push({
						type: "thinking_start",
						contentIndex: getContentIndex(opaqueReasoning.block),
						partial: output,
					});
				}
				opaqueReasoning.data += delta;
				opaqueReasoning.block.thinkingSignature = encodeOpaqueReasoning(opaqueReasoning.data);
			};
			const ensureToolCallBlock = (toolCall: StreamingToolCallDelta) => {
				const streamIndex = typeof toolCall.index === "number" ? toolCall.index : undefined;
				const name = toolCall.function?.name ?? toolCall.custom?.name ?? "";
				// Key by id when the delta carries one. Some OpenAI-compatible servers send index 0 for every
				// parallel call, so a named delta with a new id at an occupied index starts a new call. Other
				// servers change the id mid-call without a name; those deltas, and deltas without an id,
				// append to the latest call at their index.
				let block = toolCall.id ? toolCallBlocksById.get(toolCall.id) : undefined;
				if (!block && streamIndex !== undefined) {
					const indexedBlock = toolCallBlocksByIndex.get(streamIndex);
					if (!toolCall.id || !name || !indexedBlock?.id) {
						block = indexedBlock;
					}
				}
				if (!block) {
					// Note: the "input" fallback here should/must not be taken.  in case the LLM makes up
					// a tool we don't knwo about, we at least have a place to stash our stuff.
					const customInputProperty =
						toolCall.custom && !toolCall.function ? (grammarToolInputProperties.get(name) ?? "input") : undefined;
					block = {
						type: "toolCall",
						id: toolCall.id || "",
						name,
						arguments: customInputProperty !== undefined ? { [customInputProperty]: "" } : {},
					};
					toolCallStates.set(block, {
						streamIndex,
						input:
							customInputProperty !== undefined
								? customInput(customInputProperty)
								: { kind: "json", arguments: new ToolCallArgumentsStream() },
					});
					if (streamIndex !== undefined) {
						toolCallBlocksByIndex.set(streamIndex, block);
					}
					if (toolCall.id) {
						toolCallBlocksById.set(toolCall.id, block);
					}
					blocks.push(block);
					stream.push({
						type: "toolcall_start",
						contentIndex: getContentIndex(block),
						partial: output,
					});
				}
				const state = toolCallStates.get(block)!;
				if (streamIndex !== undefined && state.streamIndex === undefined) {
					state.streamIndex = streamIndex;
					toolCallBlocksByIndex.set(streamIndex, block);
				}
				if (toolCall.id) {
					toolCallBlocksById.set(toolCall.id, block);
				}
				if (!block.name && name) {
					block.name = name;
				}
				if (toolCall.custom && !toolCall.function && state.input.kind !== "custom") {
					const customInputProperty = grammarToolInputProperties.get(block.name) ?? "input";
					block.arguments = { [customInputProperty]: "" };
					state.input = customInput(customInputProperty);
				}
				return { block, state };
			};

			for await (const chunk of streamAttempt.observe(streamDeadline.wrap(openaiStream))) {
				await options?.onProviderStreamEvent?.(chunk, model);
				if (!chunk || typeof chunk !== "object") continue;

				// OpenAI documents ChatCompletionChunk.id as the unique chat completion identifier,
				// and each chunk in a streamed completion carries the same id.
				output.responseId ||= chunk.id;
				if (typeof chunk.model === "string" && chunk.model.length > 0 && chunk.model !== model.id) {
					output.responseModel ||= chunk.model;
				}
				if (chunk.usage) {
					output.usage = parseChunkUsage(chunk.usage, model);
				}

				const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
				if (!choice) continue;

				// Fallback: some providers (e.g., Moonshot) return usage
				// in choice.usage instead of the standard chunk.usage
				if (!chunk.usage && (choice as any).usage) {
					output.usage = parseChunkUsage((choice as any).usage, model);
				}

				if (choice.finish_reason) {
					output.rawStopReason = choice.finish_reason;
					const finishReasonResult = mapStopReason(choice.finish_reason);
					output.stopReason = finishReasonResult.stopReason;
					if (finishReasonResult.errorMessage) {
						output.errorMessage = finishReasonResult.errorMessage;
					}
					hasFinishReason = true;
				}

				if (choice.delta) {
					// Some endpoints return reasoning in reasoning_content (llama.cpp),
					// or reasoning (other openai compatible endpoints)
					// Use the first non-empty reasoning field to avoid duplication
					// (e.g., chutes.ai returns both reasoning_content and reasoning with same content)
					const reasoningFields = ["reasoning_content", "reasoning", "reasoning_text"];
					const deltaFields = choice.delta as Record<string, unknown>;
					let foundReasoningField: string | null = null;
					for (const field of reasoningFields) {
						const value = deltaFields[field];
						if (typeof value === "string" && value.length > 0) {
							foundReasoningField = field;
							break;
						}
					}

					if (foundReasoningField) {
						const delta = deltaFields[foundReasoningField];
						if (typeof delta === "string" && delta.length > 0) {
							const thinkingSignature =
								model.provider === "opencode-go" && foundReasoningField === "reasoning"
									? "reasoning_content"
									: foundReasoningField;
							const block = ensureThinkingBlock(thinkingSignature);
							block.thinking += delta;
							stream.push({
								type: "thinking_delta",
								contentIndex: getContentIndex(block),
								delta,
								partial: output,
							});
						}
					}

					const opaqueReasoningDelta = deltaFields.reasoning_opaque;
					if (typeof opaqueReasoningDelta === "string" && opaqueReasoningDelta.length > 0) {
						appendOpaqueReasoning(opaqueReasoningDelta);
					}

					const reasoningDetails = (choice.delta as { reasoning_details?: unknown }).reasoning_details;
					if (Array.isArray(reasoningDetails)) {
						for (const detail of reasoningDetails) {
							if (!isOpenAIReasoningDetail(detail)) continue;
							ensureThinkingBlock("");
							streamedReasoningDetails ??= [];
							// Keep provider replay data in the existing signature slot. OpenRouter streams
							// reasoning_details as deltas: consecutive text/summary deltas are merged into
							// logical entries, while encrypted entries remain opaque and discrete.
							appendOpenAIReasoningDetail(streamedReasoningDetails, detail);
						}
					}

					if (
						choice.delta.content !== null &&
						choice.delta.content !== undefined &&
						choice.delta.content.length > 0
					) {
						const block = ensureTextBlock();
						block.text += choice.delta.content;
						stream.push({
							type: "text_delta",
							contentIndex: getContentIndex(block),
							delta: choice.delta.content,
							partial: output,
						});
					}

					if (choice?.delta?.tool_calls) {
						for (const toolCall of choice.delta.tool_calls as StreamingToolCallDelta[]) {
							const { block, state } = ensureToolCallBlock(toolCall);
							if (!block.id && toolCall.id) {
								block.id = toolCall.id;
								toolCallBlocksById.set(toolCall.id, block);
							}
							const name = toolCall.function?.name ?? toolCall.custom?.name;
							if (!block.name && name) {
								block.name = name;
							}

							let delta = "";
							const input = state.input;
							if (toolCall.function?.arguments && input.kind === "json") {
								delta = toolCall.function.arguments;
								block.arguments = input.arguments.append(delta);
							} else if (toolCall.custom?.input && input.kind === "custom") {
								delta =
									appendGrammarToolInputJsonDelta(input.buffer, input.property, toolCall.custom.input) ?? "";
								block.arguments = { [input.property]: input.buffer.input };
							}
							stream.push({
								type: "toolcall_delta",
								contentIndex: getContentIndex(block),
								delta,
								partial: output,
							});
						}
					}
				}
			}

			for (const block of blocks) {
				finishBlock(block);
			}
			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "aborted") {
				throw new Error("Request was aborted");
			}
			const inferredStopReason =
				doneEvent?.received && compat.supportsFinishReason && !hasFinishReason
					? inferGitHubCopilotStopReason(output, !incompleteToolCall)
					: undefined;
			if (inferredStopReason) {
				output.stopReason = inferredStopReason;
			}
			if (!hasFinishReason && !compat.supportsFinishReason) {
				output.stopReason = output.content.some((block) => block.type === "toolCall") ? "toolUse" : "stop";
			}
			if (output.stopReason === "error") {
				throw new Error(output.errorMessage || "Provider returned an error stop reason");
			}
			if (
				(compat.supportsFinishReason && !hasFinishReason && !inferredStopReason) ||
				output.stopReason === "pending"
			) {
				throw new Error("Stream ended without finish_reason");
			}

			const emptyResponse = githubCopilotEmptyResponse(output);
			if (emptyResponse) throw emptyResponse;
			if (inferredStopReason) {
				recordGitHubCopilotInferredStopReason(output);
			}
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			for (const block of output.content) {
				if (block.type === "thinking") {
					applyStreamedReasoningDetails(block);
				}
			}
			output.stopReason = options?.signal?.aborted || error instanceof RetryDeadlineError ? "aborted" : "error";
			output.errorMessage = formatProviderError(normalizeProviderError(error));
			const conflict = openAIIdempotencyConflict(error, sendsIdempotencyKey(model));
			appendProviderResponseFailureDiagnostic(output, error, conflict?.code, conflict?.inferred);
			recordTlsCertificateRefusal(output, error);
			recordStreamDeadlineFailure(output, streamDeadline, error);
			output.retryAfterMs = error instanceof Error ? getProviderRetryAfterMs(error) : undefined;
			// Some providers via OpenRouter give additional information in this field.
			// normalizeProviderError already stringifies the parsed body (error.error)
			// into errorMessage, so only append the raw metadata when it is not already
			// present to avoid double-printing it.
			const rawMetadata = (error as any)?.error?.metadata?.raw;
			if (rawMetadata && !output.errorMessage.includes(String(rawMetadata))) {
				output.errorMessage += `\n${rawMetadata}`;
			}
			if (model.provider === "github-copilot") recordGitHubCopilotFailure(output, error, streamAttempt.snapshot());
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		} finally {
			streamDeadline.cleanup();
		}
	})();

	return stream;
};

/**
 * OpenRouter translates a gateway effort for the routed model, to its nearest supported effort or to a share
 * of the output budget, so thinking `off` there runs at the lowest supported level even when the thinking map
 * lists no effort for it: the same request as selecting that level. Other formats send the map's value to an
 * endpoint that can reject an effort the model does not support, so they need it listed.
 */
function recordCompletionsThinkingOffFallback(
	model: Model<"openai-completions">,
	compat: ResolvedOpenAICompletionsCompat,
	output: AssistantMessage,
): ThinkingLevel | undefined {
	return compat.thinkingFormat === "openrouter"
		? recordLowestThinkingOffFallback(model, output)
		: recordThinkingOffFallback(model, output);
}

export const streamSimple: StreamFunction<"openai-completions", SimpleStreamOptions> = (
	model: Model<"openai-completions">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	getClientApiKey(model.provider, options?.apiKey, options?.headers);

	const base = {
		...buildBaseOptions(model, context, options, options?.apiKey),
		toolChoice: options?.toolChoice,
	} satisfies OpenAICompletionsOptions;
	const clampedReasoning = options?.reasoning ? clampThinkingLevel(model, options.reasoning) : undefined;
	const reasoningEffort = clampedReasoning === "off" ? undefined : clampedReasoning;

	return stream(model, context, {
		...base,
		reasoningEffort,
		thinkingBudgets: options?.thinkingBudgets,
	} satisfies OpenAICompletionsOptions);
};

function createClient(
	model: Model<"openai-completions">,
	context: TranscriptContext,
	apiKey: string,
	optionsHeaders?: ProviderHeaders,
	identity?: ClientIdentity,
	fetch?: typeof globalThis.fetch,
	sessionId?: string,
	compat: ResolvedOpenAICompletionsCompat = getCompat(model),
	copilotApiKey?: string,
	logicalRequestId?: string,
) {
	const headers: ProviderHeaders = { ...getIdentityHeaders(model, identity), ...model.headers };
	if (model.provider === "github-copilot") {
		const hasImages = hasCopilotVisionInput(context.messages);
		const copilotHeaders = preserveCopilotIntegrationHeader(
			model.headers,
			buildCopilotDynamicHeaders({
				messages: context.messages,
				hasImages,
				apiKey: copilotApiKey,
			}),
		);
		Object.assign(headers, copilotHeaders);
	}

	const tracesRequests = isOpenAITracingEndpoint(model.baseUrl);
	const sessionAffinityHeaders: ProviderHeaders = {};
	if (sessionId && compat.sendSessionAffinityHeaders) {
		if (compat.sessionAffinityFormat === "openrouter") {
			sessionAffinityHeaders["x-session-id"] = sessionId;
		} else {
			if (compat.sessionAffinityFormat === "openai") {
				sessionAffinityHeaders.session_id = sessionId;
			}
			if (!tracesRequests) sessionAffinityHeaders["x-client-request-id"] = sessionId;
			sessionAffinityHeaders["x-session-affinity"] = sessionId;
		}
	}

	// Merge options headers last so they can override defaults
	if (optionsHeaders) {
		Object.assign(headers, optionsHeaders);
	}

	return admitOpenAIRequests(
		new RetryHintOpenAI({
			apiKey,
			baseURL: model.baseUrl,
			dangerouslyAllowBrowser: true,
			fetch: openAIRequestFetch(model, getFetchAdmission(fetch)?.fetch ?? fetch, headers, logicalRequestId),
			// Affinity defaults yield to explicit model and request headers, including null suppression.
			defaultHeaders: { ...sessionAffinityHeaders, ...headers },
		}),
		fetch,
	);
}

function buildParams(
	model: Model<"openai-completions">,
	context: TranscriptContext,
	options?: OpenAICompletionsOptions,
	compat: ResolvedOpenAICompletionsCompat = getCompat(model),
	cacheRetention: CacheRetention = resolveCacheRetention(options?.cacheRetention, options?.env),
	grammarToolInputProperties: ReadonlyMap<string, string> = compat.supportsOpenAIGrammarTools
		? createGrammarToolInputProperties(getDeclaredTools(context.messages), true)
		: EMPTY_GRAMMAR_TOOL_PROPERTIES,
) {
	const toolSupport =
		compat.supportsMidConvoSystemMessages === true && compat.supportsMidConvoToolAdditions === true
			? "additions"
			: "none";
	const transcriptTools = resolveTranscriptTools(context.messages, toolSupport);
	const messages = convertMessagesInternal(model, context, compat, {
		grammarToolInputProperties,
		useCache: isReadonlyPayloadHook(options?.onPayload),
		transcriptTools,
	});
	const cacheControl = getCompatCacheControl(compat, cacheRetention);
	const promptCacheKeyMode = compat.promptCacheKeyMode ?? "auto";
	const supportsPromptCacheKey =
		promptCacheKeyMode === "enabled" ||
		(promptCacheKeyMode === "auto" &&
			(model.baseUrl.includes("api.openai.com") ||
				(cacheRetention === "long" && compat.supportsLongCacheRetention)));

	const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
		model: model.id,
		messages,
		stream: true,
		prompt_cache_key:
			cacheRetention !== "none" && supportsPromptCacheKey
				? clampOpenAIPromptCacheKey(options?.sessionId)
				: undefined,
		prompt_cache_retention: cacheRetention === "long" && compat.supportsLongCacheRetention ? "24h" : undefined,
	};

	if (compat.supportsUsageInStreaming !== false) {
		params.stream_options = { include_usage: true };
	}

	if (compat.supportsStore) {
		params.store = false;
	}

	if (options?.maxTokens) {
		if (compat.maxTokensField === "max_tokens") {
			// Deprecated by OpenAI, but some OpenAI-compatible providers only accept max_tokens.
			(params as { max_tokens?: number }).max_tokens = options.maxTokens;
		} else {
			params.max_completion_tokens = options.maxTokens;
		}
	}

	// Claude Fable 5.1 rejects non-default `temperature`, `top_p`, and `top_k` on every request,
	// and OpenRouter's own `supported_parameters` for that model omits `temperature`. Generated
	// metadata marks such models `supportsTemperature: false`; every other model is unchanged.
	// https://platform.claude.com/docs/en/build-with-claude/thinking
	if (options?.temperature !== undefined && compat.supportsTemperature !== false) {
		params.temperature = options.temperature;
	}

	if (transcriptTools.requestTools.length > 0) {
		params.tools = convertTools(transcriptTools.requestTools, compat);
		if (compat.zaiToolStream) {
			(params as any).tool_stream = true;
		}
	} else if (compat.requiresToolsWithToolHistory && hasToolHistory(context.messages)) {
		params.tools = [];
	}

	if (cacheControl) {
		applyAnthropicCacheControl(messages, params.tools, cacheControl);
	}

	if (options?.toolChoice) {
		// Claude Fable 5.1 rejects forced tool use on every request, whichever platform serves it.
		// Reject rather than sending it: on a gateway that drops unsupported parameters the forced
		// choice would vanish silently and the caller would get a plausible answer that ignored an
		// explicit instruction. Mirrors the guards in `anthropic-messages.ts` and
		// `bedrock-converse-stream.ts`. https://platform.claude.com/docs/en/build-with-claude/thinking
		//
		// OpenAI's `ChatCompletionToolChoiceOption` is strictly wider than Anthropic's four-member
		// union, so all four of its forcing shapes must be tested here: `"required"`, a named
		// `function`, a named `custom` tool, and `allowed_tools` — but the last one *only* with
		// `mode: "required"`. The SDK documents `mode: "auto"` as allowing the model "to pick from
		// among the allowed tools and generate a message", which constrains the candidate set
		// rather than forcing a call, so that shape must pass through untouched. Re-audit this
		// predicate whenever the `openai` package widens that union.
		if (compat.supportsForcedToolChoice === false) {
			const choice = options.toolChoice;
			let forcedLabel: string | undefined;
			if (choice === "required") {
				forcedLabel = "required";
			} else if (typeof choice === "object") {
				if (choice.type === "function") {
					forcedLabel = `tool "${choice.function.name}"`;
				} else if (choice.type === "custom") {
					forcedLabel = `custom tool "${choice.custom.name}"`;
				} else if (choice.type === "allowed_tools" && choice.allowed_tools?.mode === "required") {
					forcedLabel = `allowed_tools (mode "required")`;
				}
			}
			if (forcedLabel !== undefined) {
				throw new Error(
					`Model ${model.id} does not support forced tool choice (requested: ${forcedLabel}). ` +
						`Use toolChoice "auto" with strict tool use or structured outputs instead.`,
				);
			}
		}
		params.tool_choice = options.toolChoice;
	}

	if (compat.vllmPriority !== undefined) {
		const vllmParams = params as typeof params & { priority?: number };
		vllmParams.priority = compat.vllmPriority;
	}

	const thinkingTokenBudgetField = resolveThinkingTokenBudgetField(compat);
	const thinkingBudget = resolveClampedThinkingBudget(model, options, params);

	if (compat.thinkingFormat === "zai" && model.reasoning) {
		const zaiParams = params as Omit<typeof params, "reasoning_effort"> & {
			thinking?: { type: "enabled" | "disabled"; clear_thinking?: boolean };
			reasoning_effort?: string;
		};
		const thinkingEnabled = resolveThinkingToggle(model, options);
		if (thinkingEnabled !== undefined) {
			zaiParams.thinking = thinkingEnabled ? { type: "enabled", clear_thinking: false } : { type: "disabled" };
		}
		if (options?.reasoningEffort && compat.supportsReasoningEffort) {
			const mappedEffort = model.thinkingLevelMap?.[options.reasoningEffort];
			const effort = mappedEffort === undefined ? options.reasoningEffort : mappedEffort;
			if (typeof effort === "string") {
				zaiParams.reasoning_effort = effort;
			}
		}
	} else if (compat.thinkingFormat === "qwen" && model.reasoning) {
		const thinkingEnabled = resolveThinkingToggle(model, options);
		if (thinkingEnabled !== undefined) {
			(params as any).enable_thinking = thinkingEnabled;
		}
		if (options?.reasoningEffort && compat.supportsReasoningEffort) {
			const effort = model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort;
			if (typeof effort === "string") {
				(params as any).reasoning_effort = effort;
			}
		}
	} else if (compat.thinkingFormat === "qwen-chat-template" && model.reasoning) {
		const thinkingEnabled = resolveThinkingToggle(model, options);
		(params as any).chat_template_kwargs = {
			...(thinkingEnabled === undefined ? {} : { enable_thinking: thinkingEnabled }),
			preserve_thinking: true,
		};
	} else if (compat.thinkingFormat === "chat-template" && model.reasoning) {
		const chatTemplateKwargs = buildChatTemplateValues(model, options, compat.chatTemplateKwargs, thinkingBudget);
		if (chatTemplateKwargs) {
			(params as any).chat_template_kwargs = chatTemplateKwargs;
		}
	} else if (compat.thinkingFormat === "baseten" && model.reasoning) {
		const basetenParams = params as Omit<typeof params, "reasoning_effort"> & {
			chat_template_args?: Record<string, ResolvedChatTemplateKwargValue>;
			reasoning_effort?: string;
		};
		const chatTemplateArgs = buildChatTemplateValues(model, options, compat.chatTemplateArgs, thinkingBudget);
		if (chatTemplateArgs) {
			basetenParams.chat_template_args = chatTemplateArgs;
		}
		if (compat.supportsReasoningEffort) {
			const requestedEffort = options?.reasoningEffort;
			const mappedEffort = requestedEffort ? model.thinkingLevelMap?.[requestedEffort] : model.thinkingLevelMap?.off;
			const effort = mappedEffort === undefined ? requestedEffort : mappedEffort;
			if (typeof effort === "string") {
				basetenParams.reasoning_effort = effort;
			}
		}
	} else if (compat.thinkingFormat === "deepseek" && model.reasoning) {
		if (options?.reasoningEffort) {
			(params as any).thinking = { type: "enabled" };
		} else if (model.thinkingLevelMap?.off !== null) {
			(params as any).thinking = { type: "disabled" };
		}
		if (options?.reasoningEffort && compat.supportsReasoningEffort) {
			(params as any).reasoning_effort =
				model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort;
		}
	} else if (compat.thinkingFormat === "openrouter" && model.reasoning) {
		// OpenRouter normalizes reasoning across providers via a nested reasoning object.
		const openRouterParams = params as typeof params & { reasoning?: { effort?: string } };
		if (options?.reasoningEffort) {
			openRouterParams.reasoning = {
				effort: model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort,
			};
		} else if (model.thinkingLevelMap?.off !== null) {
			openRouterParams.reasoning = { effort: model.thinkingLevelMap?.off ?? "none" };
		}
	} else if (compat.thinkingFormat === "ant-ling" && model.reasoning && options?.reasoningEffort) {
		const effort = model.thinkingLevelMap?.[options.reasoningEffort];
		if (typeof effort === "string") {
			(params as typeof params & { reasoning?: { effort: string } }).reasoning = { effort };
		}
	} else if (compat.thinkingFormat === "together" && model.reasoning) {
		const togetherParams = params as Omit<typeof params, "reasoning_effort"> & {
			reasoning?: { enabled: boolean };
			reasoning_effort?: string;
		};
		const thinkingEnabled = resolveThinkingToggle(model, options);
		if (thinkingEnabled !== undefined) {
			togetherParams.reasoning = { enabled: thinkingEnabled };
		}
		if (options?.reasoningEffort && compat.supportsReasoningEffort) {
			togetherParams.reasoning_effort = model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort;
		}
	} else if (compat.thinkingFormat === "string-thinking" && model.reasoning) {
		const stringThinkingParams = params as typeof params & { thinking?: string };
		if (options?.reasoningEffort) {
			stringThinkingParams.thinking = model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort;
		} else if (model.thinkingLevelMap?.off !== null) {
			stringThinkingParams.thinking = model.thinkingLevelMap?.off ?? "none";
		}
	} else if (options?.reasoningEffort && model.reasoning && compat.supportsReasoningEffort) {
		// OpenAI-style reasoning_effort
		(params as any).reasoning_effort = model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort;
	} else if (!options?.reasoningEffort && model.reasoning && compat.supportsReasoningEffort) {
		const offValue = model.thinkingLevelMap?.off;
		if (typeof offValue === "string") {
			(params as any).reasoning_effort = offValue;
		}
	}

	// Cap reasoning with a top-level budget field. Independent of thinkingFormat: the
	// same server can serve zai, qwen or chat-template models. Reasoning and the answer
	// share max_tokens here, so an uncapped reasoning phase can consume the whole
	// response and leave no answer and no tool call.
	if (thinkingTokenBudgetField && thinkingBudget !== undefined) {
		Object.assign(params, { [thinkingTokenBudgetField]: thinkingBudget });
	}

	// OpenRouter provider routing preferences
	if (model.compat?.openRouterRouting) {
		(params as any).provider = model.compat.openRouterRouting;
	}

	// Vercel AI Gateway provider routing preferences
	if (model.compat?.vercelGatewayRouting) {
		const routing = model.compat.vercelGatewayRouting;
		if (routing.only || routing.order) {
			const gatewayOptions: Record<string, string[]> = {};
			if (routing.only) gatewayOptions.only = routing.only;
			if (routing.order) gatewayOptions.order = routing.order;
			(params as any).providerOptions = { gateway: gatewayOptions };
		}
	}

	// Last so model and request sampling parameters override named request fields.
	const samplingParams = resolveSamplingParams(model, options?.reasoningEffort ?? "off", options?.samplingParams);
	if (samplingParams) {
		Object.assign(params, samplingParams);
	}

	// ...except the sampling parameters a model rejects outright. `samplingParams` is documented
	// as last-wins, so the strip runs *after* the merge rather than the merge running earlier:
	// reordering would invert that documented precedence for every model on this adapter, and a
	// pre-merge guard would also miss `Model.samplingParams`, which is merged by the same call.
	// Claude Fable 5.1 returns a 400 for non-default `temperature`, `top_p`, or
	// `top_k`; omitting a field yields its default, which is always accepted, so all three are
	// dropped rather than compared against per-model defaults Atomic does not know. Note that
	// `top_p` and `top_k` are never set as named fields here, so `samplingParams` is their only
	// route to the wire. https://platform.claude.com/docs/en/build-with-claude/thinking
	if (compat.supportsTemperature === false) {
		for (const key of ["temperature", "top_p", "top_k"] as const) {
			delete (params as unknown as Record<string, unknown>)[key];
		}
	}

	return params;
}

function resolveThinkingTokenBudgetField(
	compat: Pick<OpenAICompletionsCompat, "thinkingTokenBudgetField" | "supportsThinkingTokenBudget">,
): ThinkingTokenBudgetField | undefined {
	if (compat.thinkingTokenBudgetField) return compat.thinkingTokenBudgetField;
	if (compat.supportsThinkingTokenBudget) return "thinking_token_budget";
	return undefined;
}

function resolveClampedThinkingBudget(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions | undefined,
	params: { max_tokens?: number | null; max_completion_tokens?: number | null },
): number | undefined {
	if (!options?.reasoningEffort || !model.reasoning) return undefined;
	const ceiling = params.max_tokens ?? params.max_completion_tokens ?? model.maxTokens;
	const budget = clampThinkingBudgetToAnswerRoom(
		thinkingBudgetForLevel(options.reasoningEffort, options.thinkingBudgets),
		ceiling,
	);
	return budget > 0 ? budget : undefined;
}

function buildChatTemplateValues(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions | undefined,
	values: Record<string, ChatTemplateKwargValue>,
	thinkingBudget?: number,
): Record<string, ResolvedChatTemplateKwargValue> | undefined {
	const resolvedValues: Record<string, ResolvedChatTemplateKwargValue> = {};

	for (const [key, value] of Object.entries(values)) {
		const resolved = resolveChatTemplateKwargValue(model, options, value, thinkingBudget);
		if (resolved !== undefined) {
			resolvedValues[key] = resolved;
		}
	}

	return Object.keys(resolvedValues).length > 0 ? resolvedValues : undefined;
}

function resolveChatTemplateKwargValue(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions | undefined,
	value: ChatTemplateKwargValue,
	thinkingBudget?: number,
): ResolvedChatTemplateKwargValue | undefined {
	if (typeof value !== "object" || value === null) {
		return value;
	}

	const reasoningEffort = options?.reasoningEffort;
	if (!reasoningEffort && value.omitWhenOff) {
		return undefined;
	}
	if (value.$var === "thinking.enabled") {
		return resolveThinkingToggle(model, options);
	}
	if (value.$var === "thinking.budget") {
		return thinkingBudget;
	}

	const mappedValue = reasoningEffort ? model.thinkingLevelMap?.[reasoningEffort] : model.thinkingLevelMap?.off;
	return mappedValue === undefined ? reasoningEffort : typeof mappedValue === "string" ? mappedValue : undefined;
}

/**
 * The value of a thinking on/off toggle. A model whose thinking map denies `off` is never sent a disabled
 * toggle it does not support, so the toggle is left out and the provider keeps its default.
 */
function resolveThinkingToggle(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions | undefined,
): boolean | undefined {
	if (options?.reasoningEffort) return true;
	return model.thinkingLevelMap?.off === null ? undefined : false;
}

function getCompatCacheControl(
	compat: ResolvedOpenAICompletionsCompat,
	cacheRetention: CacheRetention,
): OpenAICompatCacheControl | undefined {
	if (compat.cacheControlFormat !== "anthropic" || cacheRetention === "none") {
		return undefined;
	}

	const ttl = cacheRetention === "long" && compat.supportsLongCacheRetention ? "1h" : undefined;
	return { type: "ephemeral", ...(ttl ? { ttl } : {}) };
}

function applyAnthropicCacheControl(
	messages: ChatCompletionMessageParam[],
	tools: OpenAI.Chat.Completions.ChatCompletionTool[] | undefined,
	cacheControl: OpenAICompatCacheControl,
): void {
	const system = addCacheControlToSystemPrompt(messages, cacheControl);
	const tool = addCacheControlToLastTool(tools, cacheControl);
	// Where the request the last reply answered put its newest breakpoint, by the same rule.
	const reply = replyPositions.get(messages);
	const previous = reply === undefined ? undefined : lastCacheablePart(messages, reply.at);
	const newest = lastCacheablePart(messages, messages.length);
	if (newest) addCacheControlToMessageAt(messages, newest.index, cacheControl);
	// Claude allows four breakpoints; these are what the system prompt, the tools and the newest input leave.
	let spare = 4 - (system ? 1 : 0) - (tool ? 1 : 0) - (newest ? 1 : 0);
	const mark = (part: CacheablePart): void => {
		if (spare > 0 && part.index !== newest?.index && addCacheControlToMessageAt(messages, part.index, cacheControl))
			spare--;
	};
	const checkpointIndex = cacheCheckpointIndices.get(messages);
	// The request that ended at the hinted message put its newest breakpoint where this rule puts it.
	const checkpoint = checkpointIndex === undefined ? undefined : lastCacheablePart(messages, checkpointIndex + 1);
	if (checkpoint) {
		// That request got no reply, so its prefix may never have been cached; the last answered request's is, when this
		// model answered it. When the hinted one is too far past that request's breakpoint to find its prefix, that
		// breakpoint is kept too, and first when only one fits.
		if (
			previous &&
			reply?.fromModel === true &&
			previous.index < checkpoint.index &&
			positionsBetween(messages, previous, checkpoint) >= CACHE_LOOKBACK_POSITIONS
		)
			mark(previous);
		mark(checkpoint);
	} else if (previous && newest && positionsBetween(messages, previous, newest) >= CACHE_LOOKBACK_POSITIONS) {
		// One turn added so many blocks that the newest breakpoint no longer reaches back to the previous request's.
		mark(previous);
	}
}

/**
 * Claude finds an earlier request's cached prefix from a breakpoint only within this many positions, the breakpoint
 * included. Every content part, tool call and reasoning field counts as one position here, which is never fewer than
 * Claude counts for the blocks they become.
 */
const CACHE_LOOKBACK_POSITIONS = 20;

/** A message that can take a breakpoint, and the position of the part that takes it within the message. */
interface CacheablePart {
	index: number;
	offset: number;
}

/**
 * The last user, assistant or tool message before index `end` that can take a breakpoint, as the newest breakpoint is
 * placed: on its last text, or on the whole of a non-empty string.
 */
function lastCacheablePart(messages: ChatCompletionMessageParam[], end: number): CacheablePart | undefined {
	for (let index = end - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "user" && message.role !== "assistant" && message.role !== "tool") continue;
		const content = message.content;
		const part =
			typeof content === "string"
				? content.length > 0
					? 0
					: -1
				: Array.isArray(content)
					? content.findLastIndex((item) => item?.type === "text")
					: -1;
		if (part === -1) continue;
		// An assistant message's reasoning goes before its text.
		return { index, offset: part + (message.role === "assistant" && hasReasoning(message) ? 1 : 0) };
	}
	return undefined;
}

/** Positions after the part `from` marks through the part `to` marks, counted until they reach the lookback. */
function positionsBetween(messages: ChatCompletionMessageParam[], from: CacheablePart, to: CacheablePart): number {
	if (from.index === to.index) return to.offset - from.offset;
	let positions = messagePositions(messages[from.index]!) - from.offset;
	for (let index = from.index + 1; index < to.index && positions < CACHE_LOOKBACK_POSITIONS; index++) {
		positions += messagePositions(messages[index]!);
	}
	return positions + to.offset;
}

function messagePositions(message: ChatCompletionMessageParam): number {
	const content = message.content;
	const parts = typeof content === "string" ? 1 : Array.isArray(content) ? content.length : 0;
	if (message.role !== "assistant") return Math.max(1, parts);
	return Math.max(1, parts + (message.tool_calls?.length ?? 0) + (hasReasoning(message) ? 1 : 0));
}

function hasReasoning(message: ChatCompletionAssistantMessageParamWithReasoning): boolean {
	return (
		message.reasoning_details !== undefined ||
		message.reasoning_opaque !== undefined ||
		OPENAI_COMPLETIONS_REASONING_FIELDS.some((field) => message[field] !== undefined)
	);
}

/** Puts `cacheControl` on the first instruction message (copy-on-write); returns whether it took one. */
function addCacheControlToSystemPrompt(
	messages: ChatCompletionMessageParam[],
	cacheControl: OpenAICompatCacheControl,
): boolean {
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role === "system" || message.role === "developer") {
			const updated = withCacheControlOnTextContent(message, cacheControl);
			if (!updated) return false;
			messages[index] = updated;
			return true;
		}
	}
	return false;
}

/** Puts `cacheControl` on the last tool; returns whether there was one. */
function addCacheControlToLastTool(
	tools: OpenAI.Chat.Completions.ChatCompletionTool[] | undefined,
	cacheControl: OpenAICompatCacheControl,
): boolean {
	if (!tools || tools.length === 0) {
		return false;
	}

	const lastTool = tools[tools.length - 1] as ChatCompletionToolWithCacheControl;
	lastTool.cache_control = cacheControl;
	return true;
}

function addCacheControlToMessageAt(
	messages: ChatCompletionMessageParam[],
	index: number,
	cacheControl: OpenAICompatCacheControl,
): boolean {
	const message = messages[index]!;
	if (message.role === "user" || message.role === "assistant" || message.role === "tool") {
		const updated = withCacheControlOnTextContent(message, cacheControl);
		if (!updated) return false;
		messages[index] = updated;
		return true;
	}
	return false;
}

function withCacheControlOnTextContent<
	TMessage extends
		| ChatCompletionInstructionMessageParam
		| ChatCompletionAssistantMessageParam
		| ChatCompletionToolMessageParam
		| Extract<ChatCompletionMessageParam, { role: "user" }>,
>(message: TMessage, cacheControl: OpenAICompatCacheControl): TMessage | undefined {
	const content = message.content;
	if (typeof content === "string") {
		if (content.length === 0) {
			return undefined;
		}
		return {
			...message,
			content: [
				{
					type: "text",
					text: content,
					cache_control: cacheControl,
				},
			] as ChatCompletionTextPartWithCacheControl[],
		};
	}

	if (!Array.isArray(content)) {
		return undefined;
	}

	for (let i = content.length - 1; i >= 0; i--) {
		const part = content[i];
		if (part?.type === "text") {
			const nextContent = content.slice();
			nextContent[i] = {
				...(part as ChatCompletionTextPartWithCacheControl),
				cache_control: cacheControl,
			} as ChatCompletionTextPartWithCacheControl;
			return { ...message, content: nextContent };
		}
	}

	return undefined;
}

interface CompletionsPrefixState {
	readonly transform: TransformSegmentState;
	readonly lastRole: string | null;
	readonly lastBodyOutputRole: string | undefined;
	readonly systemIndex: number;
	readonly hasTransformedBefore: boolean;
	readonly checkpointOffset: number;
	readonly reply: ReplyPosition | undefined;
}

interface ConvertCompletionsMessagesInternalOptions extends ConvertCompletionsMessagesOptions {
	readonly useCache?: boolean;
	readonly transcriptTools?: TranscriptTools;
}

const completionsChunkCache: ConversionChunkCache<ChatCompletionMessageParam, CompletionsPrefixState> = new WeakMap();

function completionsSettingsKey(
	model: Model<"openai-completions">,
	compat: ResolvedOpenAICompletionsCompat,
	foldedSystemMessages: number,
	grammarToolInputProperties: ReadonlyMap<string, string> | undefined,
): string {
	return JSON.stringify([
		model.provider,
		normalizeProviderId(model.provider),
		model.api,
		model.id,
		model.input.includes("image"),
		model.input.includes("pdf"),
		model.reasoning,
		compat.supportsMidConvoSystemMessages === true,
		compat.supportsMidConvoToolAdditions === true,
		compat.supportsDeveloperRole === true,
		compat.requiresAssistantAfterToolResult === true,
		compat.requiresNonNullAssistantContent === true,
		compat.requiresThinkingAsText === true,
		compat.requiresReasoningContentOnAssistantMessages === true,
		compat.requiresToolResultName === true,
		compat.supportsOpenAIGrammarTools === true,
		compat.supportsStrictMode !== false,
		foldedSystemMessages,
		serializeStringMap(grammarToolInputProperties),
	]);
}

function createCompletionsToolCallIdNormalizer(model: Model<"openai-completions">): (id: string) => string {
	return (id: string): string => {
		// Handle pipe-separated IDs from OpenAI Responses API
		// Format: {call_id}|{id} where {id} can be 400+ chars with special chars (+, /, =)
		// These come from providers like github-copilot, openai-codex, opencode
		// Extract just the call_id part and normalize it
		// Multiple tool calls in the same turn can share call_id but differ by item_id.
		// Preserve item-level uniqueness when replaying into Chat Completions, which
		// requires distinct tool call ids.
		if (id.includes("|")) {
			// Sanitize to allowed chars and truncate to 40 chars (OpenAI limit)
			const separatorIndex = id.indexOf("|");
			const callId = id.slice(0, separatorIndex).replace(/[^a-zA-Z0-9_-]/g, "_");
			const itemId = id.slice(separatorIndex + 1).replace(/[^a-zA-Z0-9_-]/g, "_");
			const combinedId = itemId.length > 0 ? `${callId}_${itemId}` : callId;
			if (combinedId.length <= 40) {
				return combinedId;
			}
			const hash = shortHash(id).slice(0, 8);
			const prefix = callId.slice(0, Math.max(1, 40 - hash.length - 1));
			return `${prefix}_${hash}`;
		}

		if (model.provider === "openai" || model.provider === "openai-api") return id.length > 40 ? id.slice(0, 40) : id;
		return id;
	};
}

function convertCompletionsSegment(
	transformedMessages: readonly Message[],
	model: Model<"openai-completions">,
	compat: ResolvedOpenAICompletionsCompat,
	instructionRole: "developer" | "system",
	foldedSystemMessages: number,
	grammarToolInputProperties: ReadonlyMap<string, string> | undefined,
	initialState: Omit<CompletionsPrefixState, "transform">,
	baseOutputOffset: number,
	out: ChatCompletionMessageParam[],
): { readonly state: Omit<CompletionsPrefixState, "transform">; readonly newBytes: number } {
	const modelSupportsImages = model.input.includes("image");
	let lastRole = initialState.lastRole;
	let lastBodyOutputRole = initialState.lastBodyOutputRole;
	let systemIndex = initialState.systemIndex;
	let hasTransformedBefore = initialState.hasTransformedBefore;
	let checkpointOffset = initialState.checkpointOffset;
	let reply = initialState.reply;
	let newBytes = 0;

	const pushOut = (message: ChatCompletionMessageParam): void => {
		out.push(message);
		lastBodyOutputRole = message.role;
	};
	const markCheckpoint = (): void => {
		if (lastBodyOutputRole === "user" || lastBodyOutputRole === "tool") {
			checkpointOffset = baseOutputOffset + out.length - 1;
		}
	};

	for (let i = 0; i < transformedMessages.length; i++) {
		const msg = transformedMessages[i]!;
		const isFirstTransformed = !hasTransformedBefore;
		hasTransformedBefore = true;
		if (msg.role === "assistant" && msg.cacheBreakpoint) markCheckpoint();
		// Some providers don't allow user messages directly after tool results
		// Insert a synthetic assistant message to bridge the gap
		if (compat.requiresAssistantAfterToolResult && lastRole === "toolResult" && msg.role === "user") {
			pushOut({
				role: "assistant",
				content: TOOL_RESULTS_BRIDGE_TEXT,
			});
		}

		if (msg.role === "system") {
			// transformMessages keeps system messages in order, so their position matches the transcript.
			const addedTools = systemIndex++ >= foldedSystemMessages ? (msg.toolsAdded ?? []) : [];
			if (addedTools.length > 0) {
				const kimiToolMessage: KimiToolSystemMessageParam = {
					role: "system",
					tools: convertTools(addedTools, compat),
				};
				pushOut(kimiToolMessage as unknown as ChatCompletionMessageParam);
			}
			const text = isFirstTransformed ? getSystemMessageText(msg) : renderSystemMessageUpdate(msg);
			if (text.length > 0) {
				const sanitized = sanitizeSurrogates(text);
				if (sanitized !== text) newBytes += sanitized.length * 2;
				pushOut({ role: instructionRole, content: sanitized });
			}
		} else if (msg.role === "user") {
			let pushedUser = false;
			if (typeof msg.content === "string") {
				const sanitized = sanitizeSurrogates(msg.content);
				if (sanitized !== msg.content) newBytes += sanitized.length * 2;
				pushOut({
					role: "user",
					content: sanitized,
				});
				pushedUser = true;
			} else {
				const content: ChatCompletionContentPart[] = [];
				for (let b = 0; b < msg.content.length; b++) {
					const item = msg.content[b]!;
					if (item.type === "text") {
						if (item.text.length === 0) continue;
						const sanitized = sanitizeSurrogates(item.text);
						if (sanitized !== item.text) newBytes += sanitized.length * 2;
						content.push({
							type: "text",
							text: sanitized,
						} satisfies ChatCompletionContentPartText);
					} else if (item.type === "image") {
						const url = `data:${item.mimeType};base64,${item.data}`;
						newBytes += url.length * 2;
						content.push({
							type: "image_url",
							image_url: { url },
						} satisfies ChatCompletionContentPartImage);
					}
				}
				if (content.length > 0) {
					pushOut({
						role: "user",
						content,
					});
					pushedUser = true;
				}
			}
			if (msg.cacheBreakpoint) markCheckpoint();
			if (!pushedUser && lastBodyOutputRole !== "user") continue;
		} else if (msg.role === "assistant") {
			// Some providers don't accept null content, use empty string instead
			const assistantMsg: ChatCompletionAssistantMessageParamWithReasoning = {
				role: "assistant",
				content: compat.requiresAssistantAfterToolResult || compat.requiresNonNullAssistantContent ? "" : null,
			};

			const assistantTextParts: ChatCompletionContentPartText[] = [];
			const thinkingBlocks: ThinkingContent[] = [];
			const toolCalls: ToolCall[] = [];
			for (let b = 0; b < msg.content.length; b++) {
				const block = msg.content[b]!;
				if (block.type === "text") {
					if (block.text.trim().length > 0) {
						const sanitized = sanitizeSurrogates(block.text);
						if (sanitized !== block.text) newBytes += sanitized.length * 2;
						assistantTextParts.push({ type: "text", text: sanitized });
					}
				} else if (block.type === "thinking") {
					thinkingBlocks.push(block);
				} else if (block.type === "toolCall") {
					toolCalls.push(block);
				}
			}
			const assistantText =
				assistantTextParts.length === 0
					? ""
					: assistantTextParts.length === 1
						? assistantTextParts[0]!.text
						: assistantTextParts.map((part) => part.text).join("");
			if (assistantTextParts.length > 1) newBytes += assistantText.length * 2;

			let signedReasoningDetails: OpenAIReasoningDetail[] | undefined;
			for (let b = 0; b < thinkingBlocks.length; b++) {
				const parsed = parseOpenAIReasoningDetails(thinkingBlocks[b]!.thinkingSignature);
				if (parsed !== undefined) {
					signedReasoningDetails = parsed;
					break;
				}
			}
			let legacyReasoningDetails: OpenAIEncryptedReasoningDetail[] | undefined;
			if (!signedReasoningDetails) {
				for (let b = 0; b < toolCalls.length; b++) {
					const detail = parseLegacyEncryptedReasoningDetail(toolCalls[b]!.thoughtSignature);
					if (detail !== undefined) {
						legacyReasoningDetails ??= [];
						legacyReasoningDetails.push(detail);
					}
				}
			}
			const preservedReasoningDetails =
				signedReasoningDetails ??
				(legacyReasoningDetails && legacyReasoningDetails.length > 0 ? legacyReasoningDetails : undefined);

			const nonEmptyThinkingBlocks =
				thinkingBlocks.length > 0 ? thinkingBlocks.filter((block) => block.thinking.trim().length > 0) : [];
			if (nonEmptyThinkingBlocks.length > 0) {
				if (compat.requiresThinkingAsText) {
					// Convert thinking blocks to plain text (no tags to avoid model mimicking them)
					const thinkingText = nonEmptyThinkingBlocks
						.map((block) => sanitizeSurrogates(block.thinking))
						.join("\n\n");
					if (nonEmptyThinkingBlocks.length > 1 || thinkingText !== nonEmptyThinkingBlocks[0]!.thinking) {
						newBytes += thinkingText.length * 2;
					}
					assistantMsg.content = [{ type: "text", text: thinkingText }, ...assistantTextParts];
				} else {
					if (assistantText.length > 0) {
						assistantMsg.content = assistantText;
					}

					// reasoning_details is the structured alternative to a raw reasoning field.
					if (!preservedReasoningDetails) {
						// Use the signature from the first thinking block if available (for llama.cpp server + gpt-oss)
						let signature = nonEmptyThinkingBlocks[0]!.thinkingSignature;
						if (model.provider === "opencode-go" && signature === "reasoning") {
							signature = "reasoning_content";
						}
						if (signature && isOpenAICompletionsReasoningField(signature)) {
							const joinedThinking =
								nonEmptyThinkingBlocks.length === 1
									? nonEmptyThinkingBlocks[0]!.thinking
									: nonEmptyThinkingBlocks.map((block) => block.thinking).join("\n");
							if (nonEmptyThinkingBlocks.length > 1) newBytes += joinedThinking.length * 2;
							assistantMsg[signature] = joinedThinking;
						}
					}
				}
			} else if (assistantText.length > 0) {
				assistantMsg.content = assistantText;
			}

			if (toolCalls.length > 0) {
				assistantMsg.tool_calls = toolCalls.map((tc): ChatCompletionMessageToolCall => {
					const customInputProperty = grammarToolInputProperties?.get(tc.name);
					if (customInputProperty !== undefined) {
						const rawInput = getGrammarToolInput(tc.name, tc.arguments, customInputProperty);
						const input = sanitizeSurrogates(rawInput);
						if (input !== rawInput) newBytes += input.length * 2;
						return {
							id: tc.id,
							type: "custom",
							custom: {
								name: tc.name,
								input,
							},
						};
					}
					const serializedArgs = JSON.stringify(tc.arguments);
					newBytes += serializedArgs.length * 2;
					return {
						id: tc.id,
						type: "function",
						function: {
							name: tc.name,
							arguments: serializedArgs,
						},
					};
				});
			}
			if (preservedReasoningDetails) {
				assistantMsg.reasoning_details = preservedReasoningDetails;
			}
			if (thinkingBlocks.length > 0) {
				for (let b = 0; b < thinkingBlocks.length; b++) {
					const opaqueReasoning = decodeOpaqueReasoning(thinkingBlocks[b]!);
					if (opaqueReasoning !== undefined) {
						assistantMsg.reasoning_opaque = opaqueReasoning;
						break;
					}
				}
			}
			if (
				compat.requiresReasoningContentOnAssistantMessages &&
				model.reasoning &&
				assistantMsg.reasoning_content === undefined
			) {
				assistantMsg.reasoning_content = "";
			}
			// Skip assistant messages that have no content and no tool calls.
			// Some providers require "either content or tool_calls, but not none".
			// Other providers also don't accept empty assistant messages.
			// This handles aborted assistant responses that got no content.
			const content = assistantMsg.content;
			const hasContent =
				content !== null &&
				content !== undefined &&
				(typeof content === "string" ? content.length > 0 : content.length > 0);
			// A reply that sends nothing still answered the request before it.
			reply = {
				at: baseOutputOffset + out.length,
				fromModel: msg.api === model.api && msg.provider === model.provider && msg.model === model.id,
			};
			if (!hasContent && !assistantMsg.tool_calls) {
				continue;
			}
			pushOut(assistantMsg);
		} else if (msg.role === "toolResult") {
			const imageBlocks: Array<{ type: "image_url"; image_url: { url: string } }> = [];
			let j = i;
			let hasBreakpoint = false;

			for (; j < transformedMessages.length && transformedMessages[j]!.role === "toolResult"; j++) {
				const toolMsg = transformedMessages[j] as ToolResultMessage;
				if (toolMsg.cacheBreakpoint) hasBreakpoint = true;

				let firstText: string | undefined;
				let textParts: string[] | undefined;
				let hasImages = false;
				for (let b = 0; b < toolMsg.content.length; b++) {
					const block = toolMsg.content[b]!;
					if (block.type === "text") {
						if (firstText === undefined) {
							firstText = block.text;
						} else {
							textParts ??= [firstText];
							textParts.push(block.text);
						}
					} else if (block.type === "image") {
						hasImages = true;
					}
				}
				const textResult = textParts ? textParts.join("\n") : (firstText ?? "");
				if (textParts) newBytes += textResult.length * 2;

				// Always send tool result with text (or placeholder if only images)
				const hasText = textResult.trim().length > 0;
				const toolResultText = hasText ? textResult : hasImages ? "(see attached image)" : "(no tool output)";
				const sanitizedToolText = sanitizeSurrogates(toolResultText);
				if (sanitizedToolText !== toolResultText) newBytes += sanitizedToolText.length * 2;
				// Some providers require the 'name' field in tool results
				const toolResultMsg: ChatCompletionToolMessageParam = {
					role: "tool",
					content: sanitizedToolText,
					tool_call_id: toolMsg.toolCallId,
				};
				if (compat.requiresToolResultName && toolMsg.toolName) {
					(toolResultMsg as any).name = toolMsg.toolName;
				}
				pushOut(toolResultMsg);

				if (hasImages && modelSupportsImages) {
					for (let b = 0; b < toolMsg.content.length; b++) {
						const block = toolMsg.content[b]!;
						if (isImageContentBlock(block)) {
							const url = `data:${block.mimeType};base64,${block.data}`;
							newBytes += url.length * 2;
							imageBlocks.push({
								type: "image_url",
								image_url: { url },
							});
						}
					}
				}
			}

			if (hasBreakpoint) markCheckpoint();
			i = j - 1;

			if (imageBlocks.length > 0) {
				if (compat.requiresAssistantAfterToolResult) {
					pushOut({
						role: "assistant",
						content: TOOL_RESULTS_BRIDGE_TEXT,
					});
				}

				pushOut({
					role: "user",
					content: [
						{
							type: "text",
							text: "Attached image(s) from tool result:",
						},
						...imageBlocks,
					],
				});
				lastRole = "user";
			} else {
				lastRole = "toolResult";
			}

			continue;
		}

		lastRole = msg.role;
	}

	return {
		state: {
			lastRole,
			lastBodyOutputRole,
			systemIndex,
			hasTransformedBefore,
			checkpointOffset,
			reply,
		},
		newBytes,
	};
}

function convertMessagesUncached(
	model: Model<"openai-completions">,
	context: TranscriptContext,
	compat: ResolvedOpenAICompletionsCompat,
	options?: ConvertCompletionsMessagesInternalOptions,
): ChatCompletionMessageParam[] {
	const normalizedContext = resolveRequestTranscript(context, compat.supportsMidConvoSystemMessages);
	const normalizeToolCallId = createCompletionsToolCallIdNormalizer(model);
	const transformedMessages = transformMessages(normalizedContext.messages, model, (id) => normalizeToolCallId(id));
	const transcriptTools =
		options?.transcriptTools ??
		resolveTranscriptTools(
			normalizedContext.messages,
			compat.supportsMidConvoSystemMessages === true && compat.supportsMidConvoToolAdditions === true
				? "additions"
				: "none",
		);
	const instructionRole = model.reasoning && compat.supportsDeveloperRole ? "developer" : "system";
	const params: ChatCompletionMessageParam[] = [];
	const { state } = convertCompletionsSegment(
		transformedMessages,
		model,
		compat,
		instructionRole,
		transcriptTools.foldedSystemMessages,
		options?.grammarToolInputProperties,
		{
			lastRole: null,
			lastBodyOutputRole: undefined,
			systemIndex: 0,
			hasTransformedBefore: false,
			checkpointOffset: -1,
			reply: undefined,
		},
		0,
		params,
	);
	if (state.checkpointOffset >= 0) cacheCheckpointIndices.set(params, state.checkpointOffset);
	if (state.reply !== undefined) replyPositions.set(params, state.reply);
	return params;
}

function convertMessagesInternal(
	model: Model<"openai-completions">,
	context: TranscriptContext,
	compat: ResolvedOpenAICompletionsCompat,
	options?: ConvertCompletionsMessagesInternalOptions,
): ChatCompletionMessageParam[] {
	if (!options?.useCache) {
		return convertMessagesUncached(model, context, compat, options);
	}
	const rawMessages = context.messages;
	const supportsMidConvo = compat.supportsMidConvoSystemMessages === true;
	const split = splitLeadingSystemRun(rawMessages, supportsMidConvo);
	if (!split) {
		return convertMessagesUncached(model, context, compat, options);
	}
	const { cut } = split;
	const instructionRole = model.reasoning && compat.supportsDeveloperRole ? "developer" : "system";
	const normalizeToolCallId = createCompletionsToolCallIdNormalizer(model);

	// Resolve leading folded system message and foldedSystemMessages count.
	let headSystem: Message | undefined;
	let foldedSystemMessages: number;
	if (supportsMidConvo) {
		headSystem = cut === 1 ? rawMessages[0] : undefined;
		const transcriptTools =
			options.transcriptTools ??
			resolveTranscriptTools(rawMessages, compat.supportsMidConvoToolAdditions === true ? "additions" : "none");
		foldedSystemMessages = transcriptTools.foldedSystemMessages;
	} else {
		const foldedHead = cut > 0 ? getCurrentSystemMessage(rawMessages.slice(0, cut)) : undefined;
		const requestTools = options.transcriptTools?.requestTools ?? getCurrentTools(rawMessages);
		const hasTools = requestTools.length > 0;
		if (foldedHead || hasTools) {
			const { toolsAdded: _toolsAdded, ...prompt } = foldedHead ?? {
				role: "system" as const,
				content: "",
				timestamp: 0,
			};
			headSystem = { ...prompt, ...(hasTools ? { toolsAdded: requestTools } : {}) } as Message;
		}
		foldedSystemMessages = headSystem ? 1 : 0;
	}

	const headParams: ChatCompletionMessageParam[] = [];
	let headHasTransformed = false;
	let headSystemIndex = 0;
	let headLastRole: string | null = null;
	if (headSystem) {
		const headResult = convertCompletionsSegment(
			[headSystem],
			model,
			compat,
			instructionRole,
			foldedSystemMessages,
			options.grammarToolInputProperties,
			{
				lastRole: null,
				lastBodyOutputRole: undefined,
				systemIndex: 0,
				hasTransformedBefore: false,
				checkpointOffset: -1,
				reply: undefined,
			},
			0,
			headParams,
		);
		headHasTransformed = headResult.state.hasTransformedBefore;
		headSystemIndex = headResult.state.systemIndex;
		headLastRole = headResult.state.lastRole;
	}

	const settingsKey = completionsSettingsKey(model, compat, foldedSystemMessages, options.grammarToolInputProperties);
	const hit = lookupConversionPrefix(completionsChunkCache, rawMessages, cut, settingsKey);

	const params: ChatCompletionMessageParam[] = headParams.slice();
	let currentChunk: ConversionChunk<ChatCompletionMessageParam, CompletionsPrefixState> | undefined = hit;
	let outputOffset = 0;
	let segStart = cut;
	let transformState: TransformSegmentState = { toolCallIdMap: undefined, droppedToolCallIds: undefined };
	let loopState: Omit<CompletionsPrefixState, "transform"> = {
		lastRole: headLastRole,
		lastBodyOutputRole: undefined,
		systemIndex: headSystemIndex,
		hasTransformedBefore: headHasTransformed,
		checkpointOffset: -1,
		reply: undefined,
	};

	if (hit) {
		materializeChunkOutputs(hit, params, headParams.length);
		outputOffset = hit.outputOffset + hit.outputs.length;
		segStart = hit.endIndex;
		transformState = hit.state.transform;
		loopState = {
			lastRole: hit.state.lastRole,
			lastBodyOutputRole: hit.state.lastBodyOutputRole,
			systemIndex: hit.state.systemIndex,
			hasTransformedBefore: hit.state.hasTransformedBefore,
			checkpointOffset: hit.state.checkpointOffset,
			reply: hit.state.reply,
		};
	}

	let canRecordChunks = true;
	while (segStart < rawMessages.length) {
		let segEnd = rawMessages.length;
		if (canRecordChunks) {
			for (let idx = segStart + CONVERSION_CHUNK_MIN_MESSAGES; idx < rawMessages.length; idx++) {
				if (isSafeCheckpointAnchor(rawMessages[idx])) {
					segEnd = idx;
					break;
				}
			}
		}
		const hasAssistantAfter = segEnd < rawMessages.length;
		const prepared = supportsMidConvo
			? rawMessages.slice(segStart, segEnd)
			: appendSystemUpdatesRange(rawMessages, segStart, segEnd, hasAssistantAfter);
		const tx = transformMessageSegment(
			prepared,
			model,
			(id) => normalizeToolCallId(id),
			transformState,
			segStart > cut,
		);
		if (!tx) {
			return convertMessagesUncached(model, context, compat, options);
		}
		const segOut: ChatCompletionMessageParam[] = [];
		const converted = convertCompletionsSegment(
			tx.messages,
			model,
			compat,
			instructionRole,
			foldedSystemMessages,
			options.grammarToolInputProperties,
			loopState,
			outputOffset,
			segOut,
		);
		transformState = tx.state;
		loopState = converted.state;

		if (hasAssistantAfter && canRecordChunks) {
			const nextState: CompletionsPrefixState = {
				transform: transformState,
				...loopState,
			};
			const newChunk: ConversionChunk<ChatCompletionMessageParam, CompletionsPrefixState> = {
				settingsKey,
				cut,
				prev: currentChunk,
				startIndex: segStart,
				endIndex: segEnd,
				inputs: rawMessages.slice(segStart, segEnd),
				outputs: segOut,
				outputOffset,
				state: nextState,
				systemMessages: collectSystemMessagesRange(rawMessages, segStart, segEnd),
				newBytes: converted.newBytes,
			};
			if (recordConversionChunk(completionsChunkCache, rawMessages[segEnd]!, newChunk)) {
				currentChunk = newChunk;
			} else {
				canRecordChunks = false;
			}
		}

		for (let i = 0; i < segOut.length; i++) params.push(segOut[i]!);
		outputOffset += segOut.length;
		segStart = segEnd;
	}

	if (loopState.checkpointOffset >= 0) {
		cacheCheckpointIndices.set(params, headParams.length + loopState.checkpointOffset);
	}
	if (loopState.reply !== undefined) {
		replyPositions.set(params, {
			at: headParams.length + loopState.reply.at,
			fromModel: loopState.reply.fromModel,
		});
	}
	return params;
}

export function convertMessages(
	model: Model<"openai-completions">,
	context: TranscriptContext,
	compat: ResolvedOpenAICompletionsCompat,
	options?: ConvertCompletionsMessagesOptions,
): ChatCompletionMessageParam[] {
	return convertMessagesInternal(model, context, compat, options);
}

/** The index of the message a `cacheBreakpoint` hint asked a breakpoint for, by the message list `convertMessages` returned. */
const cacheCheckpointIndices = new WeakMap<ChatCompletionMessageParam[], number>();
/**
 * The last reply in a message list `convertMessages` returned: its index (the request it answered sent the messages
 * before it), and whether the request's model answered it.
 */
interface ReplyPosition {
	at: number;
	fromModel: boolean;
}

/** The last reply of each message list `convertMessages` returned. */
const replyPositions = new WeakMap<ChatCompletionMessageParam[], ReplyPosition>();

function convertTools(
	tools: Tool[],
	compat: ResolvedOpenAICompletionsCompat,
): OpenAI.Chat.Completions.ChatCompletionTool[] {
	return tools.map((tool) => {
		const grammar = resolveGrammarConstrainedSampling(tool, compat.supportsOpenAIGrammarTools);
		if (grammar) {
			return {
				type: "custom",
				custom: {
					name: tool.name,
					description: tool.description,
					format: {
						type: "grammar",
						grammar: {
							syntax: grammar.format,
							definition: grammar.definition,
						},
					},
				},
			};
		}

		const strict = resolveJsonSchemaStrictSampling(tool, compat.supportsStrictMode !== false);
		return {
			type: "function",
			function: {
				name: tool.name,
				description: tool.description,
				parameters: getJsonSchemaToolParameters(tool, strict) as Record<string, unknown>,
				// Only include strict if provider supports it. Some reject unknown fields.
				...(compat.supportsStrictMode !== false && { strict: strict ?? false }),
			},
		};
	});
}

function parseChunkUsage(
	// OpenRouter adds billing fields to streamed usage at runtime,
	// although the OpenAI SDK does not type those fields.
	rawUsage: {
		prompt_tokens?: number;
		completion_tokens?: number;
		cached_tokens?: number;
		prompt_cache_hit_tokens?: number;
		prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
		completion_tokens_details?: { reasoning_tokens?: number };
		reasoning_tokens?: number;
		total_tokens?: number;
	},
	model: Model<"openai-completions">,
): AssistantMessage["usage"] {
	const promptTokens = rawUsage.prompt_tokens || 0;
	const cacheReadTokens =
		rawUsage.prompt_tokens_details?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens ?? rawUsage.cached_tokens ?? 0;
	const cacheWriteTokens = rawUsage.prompt_tokens_details?.cache_write_tokens || 0;

	// Follow documented OpenAI/OpenRouter semantics: cached_tokens is cache-read
	// tokens (hits). Providers disagree on placement: OpenAI/OpenRouter use
	// prompt_tokens_details.cached_tokens, DeepSeek uses prompt_cache_hit_tokens,
	// and Kimi documents top-level usage.cached_tokens on the final usage chunk.
	// OpenAI does not document or emit cache_write_tokens, but
	// OpenRouter-compatible providers can include it as a separate write count.
	// OpenRouter's own provider/tests affirm the separate mapping:
	// https://github.com/OpenRouterTeam/ai-sdk-provider/pull/409
	// Do not subtract writes from cached_tokens, otherwise spec-compliant
	// providers are under-reported. DS4 mirrors this contract too:
	// https://github.com/antirez/ds4/pull/29
	const input = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);
	// OpenAI completion_tokens already includes reasoning_tokens. GitHub Copilot's Gemini models report reasoning
	// only as a top-level reasoning_tokens outside completion_tokens, so their total_tokens adds all three; those
	// tokens are counted as output here, which `Usage.reasoning` documents as a subset of it.
	const completionTokens = rawUsage.completion_tokens || 0;
	const nestedReasoningTokens = rawUsage.completion_tokens_details?.reasoning_tokens;
	const topLevelReasoningTokens = rawUsage.reasoning_tokens || 0;
	const separateReasoningTokens =
		nestedReasoningTokens === undefined &&
		(rawUsage.total_tokens ?? 0) >= promptTokens + completionTokens + topLevelReasoningTokens
			? topLevelReasoningTokens
			: 0;
	const outputTokens = completionTokens + separateReasoningTokens;
	const usage: AssistantMessage["usage"] = {
		input,
		output: outputTokens,
		cacheRead: cacheReadTokens,
		cacheWrite: cacheWriteTokens,
		reasoning: nestedReasoningTokens || topLevelReasoningTokens,
		totalTokens: input + outputTokens + cacheReadTokens + cacheWriteTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	if (isOpenRouterModel(model)) {
		applyOpenRouterReportedCost(usage, rawUsage as typeof rawUsage & OpenRouterUsageAccounting);
	}
	return usage;
}

function mapStopReason(reason: ChatCompletionChunk.Choice["finish_reason"] | string): {
	stopReason: StopReason;
	errorMessage?: string;
} {
	if (reason === null) return { stopReason: "stop" };
	switch (reason) {
		case "stop":
		case "end":
			return { stopReason: "stop" };
		case "length":
			return { stopReason: "length" };
		case "function_call":
		case "tool_calls":
			return { stopReason: "toolUse" };
		case "content_filter":
			return { stopReason: "error", errorMessage: "Provider finish_reason: content_filter" };
		case "network_error":
			return { stopReason: "error", errorMessage: "Provider finish_reason: network_error" };
		default:
			return {
				stopReason: "error",
				errorMessage: `Provider finish_reason: ${reason}`,
			};
	}
}

/**
 * Auto-detect compatibility settings from provider name and baseUrl.
 * Used as the base when model.compat is not set; explicit model.compat
 * entries override these detected values.
 */
function detectCompat(model: Model<"openai-completions">): ResolvedOpenAICompletionsCompat {
	const provider = model.provider;
	const baseUrl = model.baseUrl;

	const isZai =
		provider === "zai" ||
		provider === "zai-coding-cn" ||
		baseUrl.includes("api.z.ai") ||
		baseUrl.includes("open.bigmodel.cn");
	const isTogether =
		provider === "together" || baseUrl.includes("api.together.ai") || baseUrl.includes("api.together.xyz");
	const isMoonshot = provider === "moonshotai" || provider === "moonshotai-cn" || baseUrl.includes("api.moonshot.");
	const isOpenRouter = provider === "openrouter" || baseUrl.includes("openrouter.ai");
	const isCloudflareWorkersAI = provider === "cloudflare-workers-ai" || baseUrl.includes("api.cloudflare.com");
	const isCloudflareAiGateway = provider === "cloudflare-ai-gateway" || baseUrl.includes("gateway.ai.cloudflare.com");
	const isNvidia = provider === "nvidia" || baseUrl.includes("integrate.api.nvidia.com");
	const isAntLing = provider === "ant-ling" || baseUrl.includes("api.ant-ling.com");
	const isCerebras = provider === "cerebras" || baseUrl.includes("cerebras.ai");
	const isDeepSeek = provider === "deepseek" || baseUrl.toLowerCase().includes("deepseek.com");

	const isNonStandard =
		isNvidia ||
		isCerebras ||
		provider === "xai" ||
		baseUrl.includes("api.x.ai") ||
		isTogether ||
		baseUrl.includes("chutes.ai") ||
		isDeepSeek ||
		isZai ||
		isMoonshot ||
		provider === "opencode" ||
		baseUrl.includes("opencode.ai") ||
		isCloudflareWorkersAI ||
		isCloudflareAiGateway ||
		isAntLing;

	const useMaxTokens =
		baseUrl.includes("chutes.ai") ||
		isDeepSeek ||
		isMoonshot ||
		isCloudflareAiGateway ||
		isTogether ||
		isNvidia ||
		isAntLing ||
		isZai;

	const isGrok = provider === "xai" || baseUrl.includes("api.x.ai");
	const isOpenRouterDeveloperRoleModel =
		isOpenRouter && (model.id.startsWith("anthropic/") || model.id.startsWith("openai/"));
	const cacheControlFormat = provider === "openrouter" && model.id.startsWith("anthropic/") ? "anthropic" : undefined;

	return {
		supportsStore: !isNonStandard,
		supportsDeveloperRole: isOpenRouterDeveloperRoleModel || (!isNonStandard && !isOpenRouter),
		supportsReasoningEffort:
			!isGrok && !isZai && !isMoonshot && !isTogether && !isCloudflareAiGateway && !isNvidia && !isAntLing,
		// Models are assumed to accept `temperature`; generated metadata opts specific ones out.
		supportsTemperature: true,
		supportsForcedToolChoice: true,
		supportsUsageInStreaming: true,
		supportsFinishReason: true,
		maxTokensField: useMaxTokens ? "max_tokens" : "max_completion_tokens",
		requiresToolResultName: false,
		requiresAssistantAfterToolResult: false,
		requiresNonNullAssistantContent: false,
		requiresToolsWithToolHistory: false,
		requiresThinkingAsText: false,
		requiresReasoningContentOnAssistantMessages: isDeepSeek,
		thinkingFormat: isDeepSeek
			? "deepseek"
			: isZai
				? "zai"
				: isTogether
					? "together"
					: isAntLing
						? "ant-ling"
						: isOpenRouter
							? "openrouter"
							: "openai",
		openRouterRouting: {},
		vercelGatewayRouting: {},
		chatTemplateKwargs: {},
		chatTemplateArgs: {},
		zaiToolStream: false,
		supportsThinkingTokenBudget: false,
		thinkingTokenBudgetField: undefined,
		// OpenAI compatibility alone does not imply strict JSON-schema tool support.
		supportsStrictMode: false,
		supportsOpenAIGrammarTools: false,
		supportsMidConvoSystemMessages: false,
		supportsMidConvoToolAdditions: false,
		cacheControlFormat,
		sendSessionAffinityHeaders: isOpenRouter,
		sessionAffinityFormat: isOpenRouter ? "openrouter" : "openai",
		supportsLongCacheRetention: !(
			isTogether ||
			isCloudflareWorkersAI ||
			isCloudflareAiGateway ||
			isNvidia ||
			isAntLing
		),
	};
}

/**
 * Get resolved compatibility settings for a model.
 * Auto-detects from provider/URL then overrides with explicit model.compat.
 */
function getCompat(model: Model<"openai-completions">): ResolvedOpenAICompletionsCompat {
	const detected = detectCompat(model);
	if (!model.compat) return detected;

	return {
		supportsStore: model.compat.supportsStore ?? detected.supportsStore,
		supportsDeveloperRole: model.compat.supportsDeveloperRole ?? detected.supportsDeveloperRole,
		supportsReasoningEffort: model.compat.supportsReasoningEffort ?? detected.supportsReasoningEffort,
		supportsTemperature: model.compat.supportsTemperature ?? detected.supportsTemperature,
		supportsForcedToolChoice: model.compat.supportsForcedToolChoice ?? detected.supportsForcedToolChoice,
		supportsUsageInStreaming: model.compat.supportsUsageInStreaming ?? detected.supportsUsageInStreaming,
		supportsFinishReason: model.compat.supportsFinishReason ?? detected.supportsFinishReason,
		maxTokensField: model.compat.maxTokensField ?? detected.maxTokensField,
		requiresToolResultName: model.compat.requiresToolResultName ?? detected.requiresToolResultName,
		requiresAssistantAfterToolResult:
			model.compat.requiresAssistantAfterToolResult ?? detected.requiresAssistantAfterToolResult,
		requiresNonNullAssistantContent:
			model.compat.requiresNonNullAssistantContent ?? detected.requiresNonNullAssistantContent,
		requiresToolsWithToolHistory: model.compat.requiresToolsWithToolHistory ?? detected.requiresToolsWithToolHistory,
		requiresThinkingAsText: model.compat.requiresThinkingAsText ?? detected.requiresThinkingAsText,
		requiresReasoningContentOnAssistantMessages:
			model.compat.requiresReasoningContentOnAssistantMessages ??
			detected.requiresReasoningContentOnAssistantMessages,
		thinkingFormat: model.compat.thinkingFormat ?? detected.thinkingFormat,
		openRouterRouting: model.compat.openRouterRouting ?? {},
		vercelGatewayRouting: model.compat.vercelGatewayRouting ?? detected.vercelGatewayRouting,
		chatTemplateKwargs: model.compat.chatTemplateKwargs ?? detected.chatTemplateKwargs,
		chatTemplateArgs: model.compat.chatTemplateArgs ?? detected.chatTemplateArgs,
		zaiToolStream: model.compat.zaiToolStream ?? detected.zaiToolStream,
		supportsThinkingTokenBudget: model.compat.supportsThinkingTokenBudget ?? detected.supportsThinkingTokenBudget,
		thinkingTokenBudgetField: model.compat.thinkingTokenBudgetField ?? detected.thinkingTokenBudgetField,
		supportsStrictMode: model.compat.supportsStrictMode ?? detected.supportsStrictMode,
		supportsOpenAIGrammarTools: model.compat.supportsOpenAIGrammarTools ?? detected.supportsOpenAIGrammarTools,
		supportsMidConvoSystemMessages:
			model.compat.supportsMidConvoSystemMessages ?? detected.supportsMidConvoSystemMessages,
		supportsMidConvoToolAdditions:
			model.compat.supportsMidConvoToolAdditions ?? detected.supportsMidConvoToolAdditions,
		cacheControlFormat: model.compat.cacheControlFormat ?? detected.cacheControlFormat,
		sendSessionAffinityHeaders: model.compat.sendSessionAffinityHeaders ?? detected.sendSessionAffinityHeaders,
		sessionAffinityFormat: model.compat.sessionAffinityFormat ?? detected.sessionAffinityFormat,
		supportsLongCacheRetention: model.compat.supportsLongCacheRetention ?? detected.supportsLongCacheRetention,
		promptCacheKeyMode: model.compat.promptCacheKeyMode,
		vllmPriority: model.compat.vllmPriority,
	};
}
