import type OpenAI from "openai";
import type {
	Tool as OpenAITool,
	ResponseConfigurationUpdateItemParam,
	ResponseCreateParamsStreaming,
	ResponseInput,
	ResponseInputContent,
	ResponseInputImage,
	ResponseInputItem,
	ResponseInputText,
	ResponseOutputItem,
	ResponseOutputMessage,
	ResponseReasoningItem,
	ResponseStreamEvent,
	ResponseToolSearchOutputItemParam,
} from "openai/resources/responses/responses.js";
import {
	appendSystemUpdatesRange,
	CONVERSION_CHUNK_MIN_MESSAGES,
	type ConversionChunk,
	type ConversionChunkCache,
	collectSystemMessagesRange,
	isSafeCheckpointAnchor,
	lookupConversionPrefix,
	materializeChunkOutputs,
	recordConversionChunk,
	serializeStringMap,
	shouldUseConversionCache,
	splitLeadingSystemRun,
} from "../internal/conversion-cache.ts";
import { type TransformSegmentState, transformMessageSegment } from "../internal/transform-messages-core.ts";
import { calculateCost, getServiceTierCost } from "../models.ts";
import { normalizeProviderId } from "../provider-id.ts";
import type {
	Api,
	AssistantMessage,
	ImageContent,
	Message,
	Model,
	ModelServiceTierId,
	StopReason,
	StreamOptions,
	SystemMessage,
	TextContent,
	TextSignatureV1,
	ThinkingContent,
	Tool,
	ToolCall,
	TranscriptContext,
	Usage,
} from "../types.ts";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { normalizeProviderError } from "../utils/error-body.ts";
import type { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { shortHash } from "../utils/hash.ts";
import { getProviderRetryAfterMs } from "../utils/retry-hints.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";
import { getSystemMessageText, renderSystemMessageUpdate } from "../utils/text.ts";
import {
	getCurrentSystemMessage,
	getCurrentTools,
	resolveRequestTranscript,
	resolveTranscriptTools,
	type TranscriptToolSupport,
} from "../utils/transcript.ts";
import {
	appendGrammarToolInputJsonDelta,
	closeGrammarToolInputJson,
	type GrammarToolInputJsonBuffer,
	getGrammarToolInput,
	getJsonSchemaToolParameters,
	resolveGrammarConstrainedSampling,
	resolveJsonSchemaStrictSampling,
} from "./constrained-sampling.ts";
import { transformMessages } from "./transform-messages.ts";

// =============================================================================
// Utilities
// =============================================================================

function encodeTextSignatureV1(id: string, phase?: TextSignatureV1["phase"]): string {
	const payload: TextSignatureV1 = { v: 1, id };
	if (phase) payload.phase = phase;
	return JSON.stringify(payload);
}

function parseTextSignature(
	signature: string | undefined,
): { id: string; phase?: TextSignatureV1["phase"] } | undefined {
	if (!signature) return undefined;
	if (signature.startsWith("{")) {
		try {
			const parsed = JSON.parse(signature) as Partial<TextSignatureV1>;
			if (parsed.v === 1 && typeof parsed.id === "string") {
				if (parsed.phase === "commentary" || parsed.phase === "final_answer") {
					return { id: parsed.id, phase: parsed.phase };
				}
				return { id: parsed.id };
			}
		} catch {
			// Fall through to legacy plain-string handling.
		}
	}
	return { id: signature };
}

type ToolResultOutputContent = Array<ResponseInputText | ResponseInputImage>;

function convertToolResultOutput<TApi extends Api>(
	model: Model<TApi>,
	content: readonly (TextContent | ImageContent)[],
): string | ToolResultOutputContent {
	const textResult = content
		.filter((c): c is TextContent => c.type === "text")
		.map((c) => c.text)
		.join("\n");
	const images = content.filter((c): c is ImageContent => c.type === "image");
	const hasText = textResult.trim().length > 0;

	if (images.length === 0 || !model.input.includes("image")) {
		return sanitizeSurrogates(hasText ? textResult : images.length > 0 ? "(see attached image)" : "(no tool output)");
	}

	const output: ToolResultOutputContent = [];
	if (hasText) {
		output.push({ type: "input_text", text: sanitizeSurrogates(textResult) });
	}
	for (const image of images) {
		output.push({
			type: "input_image",
			detail: "auto",
			image_url: `data:${image.mimeType};base64,${image.data}`,
		});
	}
	return output;
}

/**
 * The service tier this request should carry.
 *
 * The **presence** of `fastRoute` is the discriminator, and its declared tier is the value. Fast
 * versus normal is model identity, so a caller who wants a different tier selects the normal sibling
 * rather than downgrading the fast one; letting a per-request option win would let a model selected,
 * recorded, persisted, and billed as `-fast` route as an ordinary request — and, because the Codex
 * routing identity keys on the final payload's tier, silently drop `originator: codex_cli_rs` too.
 *
 * A route that declares **no** tier means *no tier*, not "fall through to the caller". A GitHub
 * Copilot fast variant is exactly that case: it sends its own advertised `-fast` model ID and must
 * carry no OpenAI service-tier field at all, whatever the caller asks for.
 *
 * A normal model has no route, so an explicit `serviceTier` still applies there exactly as it did
 * before fast variants existed.
 */
/** Codex accepts an additional tier not yet represented by the OpenAI API SDK. */
export type ResponsesServiceTier = ResponseCreateParamsStreaming["service_tier"] | "ultrafast";

export function resolveRequestedServiceTier(
	model: Pick<Model<Api>, "fastRoute">,
	optionsServiceTier: ResponsesServiceTier | undefined,
): ResponsesServiceTier | undefined {
	return model.fastRoute ? model.fastRoute.serviceTier : optionsServiceTier;
}

function advertisedServiceTierId(serviceTier: ResponsesServiceTier | undefined): ModelServiceTierId | undefined {
	if (serviceTier === "priority" || serviceTier === "fast") return "priority";
	return serviceTier === "ultrafast" ? "ultrafast" : undefined;
}

/**
 * Whether the model offers a Fast or Ultrafast tier. A model without tier metadata keeps offering Fast
 * but never Ultrafast. Other tiers (`flex`, `default`, `auto`, `scale`) need no advertisement.
 */
export function supportsServiceTier(
	model: Pick<Model<Api>, "serviceTiers">,
	serviceTier: ResponsesServiceTier,
): boolean {
	const advertisedId = advertisedServiceTierId(serviceTier);
	if (advertisedId === undefined) return true;
	if (model.serviceTiers === undefined) return advertisedId !== "ultrafast";
	return getServiceTierCost(model, advertisedId) !== undefined;
}

/** OpenAI API: drop a Fast or Ultrafast tier the model does not advertise and send any other tier as asked. */
export function openAIServiceTierForRequest(
	model: Pick<Model<Api>, "serviceTiers">,
	serviceTier: ResponsesServiceTier | undefined,
): ResponsesServiceTier | undefined {
	return serviceTier !== undefined && supportsServiceTier(model, serviceTier) ? serviceTier : undefined;
}

/**
 * Codex's `service_tier_for_request`: send `flex` or an advertised tier, and omit `default` and every
 * tier the model does not advertise.
 */
export function codexServiceTierForRequest(
	model: Pick<Model<Api>, "serviceTiers">,
	serviceTier: ResponsesServiceTier | undefined,
): ResponsesServiceTier | undefined {
	if (serviceTier === "flex") return serviceTier;
	return advertisedServiceTierId(serviceTier) !== undefined && supportsServiceTier(model, serviceTier)
		? serviceTier
		: undefined;
}

/**
 * Reprice usage at the tier that actually served the request, using the advertised tier's published
 * rates. A model without tier metadata keeps the documented Fast multiplier.
 */
export function applyServiceTierPricing(
	usage: Usage,
	serviceTier: ResponsesServiceTier | undefined,
	model: Model<Api>,
): void {
	if (serviceTier === "flex") {
		scaleUsageCost(usage, 0.5);
		return;
	}
	const advertisedId = advertisedServiceTierId(serviceTier);
	if (advertisedId === undefined) return;
	const tierCost = getServiceTierCost(model, advertisedId);
	if (tierCost) {
		calculateCost({ ...model, cost: tierCost }, usage);
		return;
	}
	if (advertisedId === "priority") {
		scaleUsageCost(usage, (model.fastRoute?.baseModelId ?? model.id) === "gpt-5.5" ? 2.5 : 2);
	}
}

function scaleUsageCost(usage: Usage, multiplier: number): void {
	usage.cost.input *= multiplier;
	usage.cost.output *= multiplier;
	usage.cost.cacheRead *= multiplier;
	usage.cost.cacheWrite *= multiplier;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
	usage.cost.totalFromProvider = false;
}

type ServiceTier = NonNullable<ResponsesServiceTier>;

export function normalizeResponseServiceTier(serviceTier: string | null | undefined): ServiceTier | undefined {
	if (serviceTier === null || serviceTier === undefined) return undefined;
	return serviceTier === "fast" ? "priority" : (serviceTier as ServiceTier);
}

const CHATGPT_AUTH_CLAIM = "https://api.openai.com/auth";

/**
 * Whether a bearer token is a ChatGPT sign-in token (a JWT carrying OpenAI's auth claim) rather than an API key. Requests made with it are served by
 * the ChatGPT backend, which reports `default` as the tier of every response, whatever tier it applied.
 */
export function isChatGPTSubscriptionToken(token: string | undefined): boolean {
	const payload = token?.split(".")[1];
	if (!payload || token?.split(".").length !== 3) return false;
	try {
		const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
		return typeof claims?.[CHATGPT_AUTH_CLAIM] === "object" && claims[CHATGPT_AUTH_CLAIM] !== null;
	} catch {
		return false;
	}
}

/**
 * The tier a ChatGPT-backend response ran at. That backend reports `default` for every Flex, Fast or Ultrafast
 * request, so `default` there means the requested tier rather than a downgrade.
 */
export function resolveChatGPTBackendServiceTier(
	responseServiceTier: ResponsesServiceTier | undefined,
	requestServiceTier: ResponsesServiceTier | undefined,
): ResponsesServiceTier | undefined {
	if (
		responseServiceTier === "default" &&
		(requestServiceTier === "flex" || requestServiceTier === "priority" || requestServiceTier === "ultrafast")
	) {
		return requestServiceTier;
	}
	return responseServiceTier ?? requestServiceTier;
}

/** Diagnostic type recorded when a requested Fast or Ultrafast tier did not apply to a response. */
export const SERVICE_TIER_UNAVAILABLE_DIAGNOSTIC = "service_tier_unavailable";

const SERVICE_TIER_SPEED_RANK: Readonly<Record<string, number>> = { priority: 1, ultrafast: 2 };

function serviceTierSpeedRank(serviceTier: string): number {
	return SERVICE_TIER_SPEED_RANK[serviceTier] ?? 0;
}

function serviceTierLabel(serviceTier: string): string {
	return serviceTier === "priority" ? "fast" : serviceTier;
}

/**
 * Whether the server refused the request because of its `service_tier`: `400 Invalid service_tier argument`
 * on a plain request, or a status-less `error` event with `param: "service_tier"` on a streamed one.
 */
export function isServiceTierRejection(error: unknown): boolean {
	const { status, body, message } = normalizeProviderError(error);
	return (status === 400 || status === undefined) && /service_tier/i.test(`${message} ${body ?? ""}`);
}

function appendServiceTierWarning(
	output: AssistantMessage,
	model: Pick<Model<Api>, "fastRoute" | "id">,
	requestedServiceTier: string,
	ranAt: string,
	reason: "rejected" | "downgraded",
): void {
	const baseModelId = model.fastRoute?.baseModelId ?? model.id;
	appendAssistantMessageDiagnostic(output, {
		type: SERVICE_TIER_UNAVAILABLE_DIAGNOSTIC,
		timestamp: Date.now(),
		details: {
			severity: "warning",
			message: `${serviceTierLabel(requestedServiceTier)} isn't available for ${baseModelId} on this account; ran at ${serviceTierLabel(ranAt)}`,
			reason,
			requestedServiceTier,
			ranAtServiceTier: ranAt,
		},
	});
}

/** The server rejected the requested tier and the request was retried once without it. */
export function appendServiceTierRejectedWarning(
	output: AssistantMessage,
	model: Pick<Model<Api>, "fastRoute" | "id">,
	requestedServiceTier: string,
): void {
	appendServiceTierWarning(output, model, requestedServiceTier, "default", "rejected");
}

/**
 * Warn when the server reports a slower tier than the Fast or Ultrafast tier requested. A response
 * that reports no tier says nothing, so it never warns.
 */
export function appendServiceTierDowngradeWarning(
	output: AssistantMessage,
	model: Pick<Model<Api>, "fastRoute" | "id">,
	requestedServiceTier: ResponsesServiceTier | undefined,
	reportedServiceTier: ResponsesServiceTier | undefined,
): void {
	const requested = normalizeResponseServiceTier(requestedServiceTier);
	if (requested === undefined || reportedServiceTier == null) return;
	const requestedRank = serviceTierSpeedRank(requested);
	if (requestedRank === 0 || serviceTierSpeedRank(reportedServiceTier) >= requestedRank) return;
	appendServiceTierWarning(output, model, requested, reportedServiceTier, "downgraded");
}

/**
 * Reject a payload hook that rewrote a field the model's route owns.
 *
 * A fast variant is a distinct selected, recorded, persisted, and billed identity, and the objective
 * requires it to send its route's upstream model ID and tier. A hook that changes either would send a
 * different model — or an ordinary-tier request — under the `-fast` identity Atomic recorded, and the
 * Codex routing identity would faithfully advertise whatever the hook left behind.
 *
 * Following the repository's precedent for discarded caller instructions, this rejects loudly rather
 * than silently restoring the route's values, so a misconfigured hook surfaces instead of hiding. A
 * hook may still rewrite every other field, and a model without a route keeps unrestricted freedom.
 */
export function assertPayloadPreservesFastRoute(
	model: Pick<Model<Api>, "fastRoute" | "id" | "provider" | "serviceTiers">,
	payload: unknown,
): void {
	const fastRoute = model.fastRoute;
	if (!fastRoute) return;
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
		throw new Error(
			`A request hook changed payload for fast model "${model.provider}/${model.id}" to a value that cannot carry ` +
				`the route's upstream model and service tier. A fast model variant must send its route's upstream model and ` +
				`service tier, because it is recorded, persisted, and billed under its own identity. Select the normal model ` +
				`"${model.provider}/${fastRoute.baseModelId}" if the request needs different routing, or return an object that ` +
				`preserves those fields.`,
		);
	}
	const record = payload as Record<string, unknown>;
	const conflicts: string[] = [];
	if (record.model !== fastRoute.upstreamModelId) {
		conflicts.push(`model (expected "${fastRoute.upstreamModelId}", got ${JSON.stringify(record.model)})`);
	}
	const expectedServiceTier =
		fastRoute.serviceTier !== undefined && supportsServiceTier(model, fastRoute.serviceTier)
			? fastRoute.serviceTier
			: undefined;
	if (record.service_tier !== expectedServiceTier) {
		conflicts.push(
			`service_tier (expected ${JSON.stringify(expectedServiceTier)}, got ${JSON.stringify(record.service_tier)})`,
		);
	}
	if (conflicts.length === 0) return;
	throw new Error(
		`A request hook changed ${conflicts.join(" and ")} for fast model "${model.provider}/${model.id}". ` +
			`A fast model variant must send its route's upstream model and service tier, because it is ` +
			`recorded, persisted, and billed under its own identity. Select the normal model "${model.provider}/${fastRoute.baseModelId}" ` +
			`if the request needs different routing, or stop rewriting those fields.`,
	);
}

export interface OpenAIResponsesStreamOptions {
	onProviderStreamEvent?: StreamOptions["onProviderStreamEvent"];
	serviceTier?: ResponsesServiceTier;
	grammarToolInputProperties?: ReadonlyMap<string, string>;
	resolveServiceTier?: (
		responseServiceTier: ResponsesServiceTier | undefined,
		requestServiceTier: ResponsesServiceTier | undefined,
	) => ResponsesServiceTier | undefined;
	applyServiceTierPricing?: (usage: Usage, serviceTier: ResponsesServiceTier | undefined) => void;
	/** Attach a warning when the response reports a slower tier than requested. Off where the reported tier is ambiguous. */
	warnOnServiceTierDowngrade?: boolean;
}

export interface ConvertResponsesMessagesOptions {
	includeSystemPrompt?: boolean;
	grammarToolInputProperties?: ReadonlyMap<string, string>;
	/** Whether later system messages are sent in place; otherwise they are folded into the leading prompt. */
	supportsMidConvoSystemMessages?: boolean;
	supportsAdditionalTools?: boolean;
	supportsToolSearch?: boolean;
	toolOptions?: ConvertResponsesToolsOptions;
	/**
	 * Effort for the reply being generated. When set, the thinking level is sent as
	 * configuration_update items instead of a changing reasoning.effort, which would invalidate the
	 * prompt cache. Each item sets the effort from that point on: one goes before every earlier
	 * reply with the level recorded on it (`providerThinkingLevel`), and one with this effort goes
	 * at the end. Earlier input therefore never changes. OpenAI documents the item before user
	 * messages only. After tool results it was verified on gpt-6-luna (October 2026) to be accepted
	 * and to apply to the next reply.
	 */
	configurationUpdateEffort?: string;
}

export interface ConvertResponsesToolsOptions {
	/**
	 * Send every JSON-schema tool strict when `supportsStrictMode` allows it; `false`, `null` or leaving it out sends
	 * strict only a tool whose constrained sampling resolves to strict.
	 */
	strict?: boolean | null;
	supportsStrictMode?: boolean;
	supportsOpenAIGrammarTools?: boolean;
	toolSearchResult?: boolean;
}

// =============================================================================
// Message conversion
// =============================================================================

/**
 * How a Responses transport expresses tool changes.
 *
 * `additional_tools` items accumulate: a later item adds tools and replaces same-name
 * definitions from earlier items, but it cannot replace a top-level tool and cannot remove any
 * tool (verified with strict schemas on the OpenAI, Codex, and Copilot backends, October 2026).
 * Like Codex, every tool is therefore declared in `additional_tools` items, starting with one
 * at the head of the input, and removals are announced as text. Synthetic tool search can
 * only add tools. Without mid-conversation system messages there is nothing to anchor.
 */
export function getResponsesToolSupport(options: {
	supportsMidConvoSystemMessages?: boolean;
	supportsAdditionalTools?: boolean;
	supportsToolSearch?: boolean;
}): TranscriptToolSupport {
	if (options.supportsMidConvoSystemMessages && options.supportsAdditionalTools) return "changes";
	return options.supportsToolSearch ? "additions" : "none";
}

/**
 * Precedes every additional_tools item after the first. Without it, models read the latest item as
 * the complete tool set once a removal was announced; Codex precedes its incremental tool batches
 * with the same guidance. Restating the tools that are still unavailable keeps smaller models
 * (gpt-5.6-luna, gpt-6-luna) from calling them again after later loads (verified October 2026).
 */
function renderIncrementalToolsNotice(unavailable: ReadonlySet<string>): string {
	const notice =
		"This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one.";
	return unavailable.size > 0 ? `${notice}\nStill unavailable: ${[...unavailable].join(", ")}.` : notice;
}

function renderToolRemovalNotice(names: readonly string[]): string {
	return `The following tools are no longer available. Do not call them:\n${names.map((name) => `- ${name}`).join("\n")}`;
}

interface ResponsesPrefixState {
	readonly transform: TransformSegmentState;
	readonly declaredAdditionalTools: boolean;
	readonly unavailableTools: ReadonlySet<string> | undefined;
	readonly msgIndex: number;
	readonly sourceIndex: number;
	readonly systemIndex: number;
}

const responsesChunkCache: ConversionChunkCache<ResponseInputItem, ResponsesPrefixState> = new WeakMap();

function responsesSettingsKey<TApi extends Api>(
	model: Model<TApi>,
	isAllowedToolCallProvider: boolean,
	supportsMidConvo: boolean,
	toolSupport: TranscriptToolSupport,
	includeInitialSystemMessage: boolean,
	foldedSystemMessages: number,
	headDeclaredAdditionalTools: boolean,
	headUnavailableTools: ReadonlySet<string> | undefined,
	options: ConvertResponsesMessagesOptions | undefined,
): string {
	const compat = model.compat as { supportsDeveloperRole?: boolean } | undefined;
	const toolOpts = options?.toolOptions;
	return JSON.stringify([
		model.provider,
		normalizeProviderId(model.provider),
		model.api,
		model.id,
		model.input.includes("image"),
		model.input.includes("pdf"),
		model.reasoning,
		compat?.supportsDeveloperRole !== false,
		isAllowedToolCallProvider,
		supportsMidConvo,
		toolSupport,
		includeInitialSystemMessage,
		foldedSystemMessages,
		headDeclaredAdditionalTools,
		headUnavailableTools && headUnavailableTools.size > 0 ? [...headUnavailableTools].sort() : "",
		serializeStringMap(options?.grammarToolInputProperties),
		toolOpts?.strict ?? null,
		toolOpts?.supportsStrictMode ?? true,
		toolOpts?.supportsOpenAIGrammarTools ?? false,
		toolOpts?.toolSearchResult ?? false,
		options?.configurationUpdateEffort !== undefined,
	]);
}

function createResponsesToolCallIdNormalizer<TApi extends Api>(
	model: Model<TApi>,
	isAllowedToolCallProvider: boolean,
): (id: string, targetModel: Model<TApi>, source: AssistantMessage) => string {
	const normalizeIdPart = (part: string): string => {
		const sanitized = part.replace(/[^a-zA-Z0-9_-]/g, "_");
		const normalized = sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
		return normalized.replace(/_+$/, "");
	};

	const buildForeignResponsesItemId = (itemId: string): string => {
		const normalized = `fc_${shortHash(itemId)}`;
		return normalized.length > 64 ? normalized.slice(0, 64) : normalized;
	};

	return (id: string, _targetModel: Model<TApi>, source: AssistantMessage): string => {
		if (!isAllowedToolCallProvider) return normalizeIdPart(id);
		if (!id.includes("|")) return normalizeIdPart(id);
		const [callId, itemId] = id.split("|");
		const normalizedCallId = normalizeIdPart(callId!);
		const isForeignToolCall =
			normalizeProviderId(source.provider) !== normalizeProviderId(model.provider) || source.api !== model.api;
		let normalizedItemId = isForeignToolCall ? buildForeignResponsesItemId(itemId!) : normalizeIdPart(itemId!);
		// OpenAI Responses API requires item id to start with "fc"
		if (!normalizedItemId.startsWith("fc_")) {
			normalizedItemId = normalizeIdPart(`fc_${normalizedItemId}`);
		}
		return `${normalizedCallId}|${normalizedItemId}`;
	};
}

interface ResponsesLoopState {
	readonly declaredAdditionalTools: boolean;
	readonly unavailableTools: ReadonlySet<string> | undefined;
	readonly msgIndex: number;
	readonly sourceIndex: number;
	readonly systemIndex: number;
}

function convertResponsesSegment<TApi extends Api>(
	transformedMessages: readonly Message[],
	model: Model<TApi>,
	toolSupport: TranscriptToolSupport,
	foldedSystemMessages: number,
	includeInitialSystemMessage: boolean,
	instructionRole: "developer" | "system",
	hasConfigurationUpdateEffort: boolean,
	options: ConvertResponsesMessagesOptions | undefined,
	initialState: ResponsesLoopState,
	out: ResponseInput,
): { readonly state: ResponsesLoopState; readonly newBytes: number } {
	let declaredAdditionalTools = initialState.declaredAdditionalTools;
	let unavailableTools: Set<string> | undefined;
	const getUnavailableTools = (): ReadonlySet<string> =>
		unavailableTools ?? initialState.unavailableTools ?? EMPTY_STRING_SET;
	const ensureMutableUnavailable = (): Set<string> => {
		if (unavailableTools === undefined) {
			unavailableTools = initialState.unavailableTools ? new Set(initialState.unavailableTools) : new Set();
		}
		return unavailableTools;
	};

	let msgIndex = initialState.msgIndex;
	let sourceIndex = initialState.sourceIndex;
	let systemIndex = initialState.systemIndex;
	let newBytes = 0;

	const appendSystemToolAdditions = (message: SystemMessage, seed: string): void => {
		const tools = message.toolsAdded ?? [];
		if (tools.length > 0 && (unavailableTools !== undefined || (initialState.unavailableTools?.size ?? 0) > 0)) {
			const mutable = ensureMutableUnavailable();
			for (const tool of tools) mutable.delete(tool.name);
		}
		if (tools.length === 0) return;
		if (toolSupport === "changes") {
			if (declaredAdditionalTools) {
				out.push({ role: instructionRole, content: renderIncrementalToolsNotice(getUnavailableTools()) });
			}
			declaredAdditionalTools = true;
			out.push({
				type: "additional_tools",
				role: "developer",
				tools: convertResponsesTools(tools, options?.toolOptions),
			} satisfies ResponseInputItem);
			return;
		}
		if (toolSupport !== "additions") return;
		const names = tools.map((tool) => tool.name);
		const callId = `pi_tool_load_${shortHash(`${seed}:${names.join(",")}`)}`;
		out.push({
			type: "tool_search_call",
			call_id: callId,
			execution: "client",
			status: "completed",
			arguments: { query: names.join(" "), limit: names.length },
		} satisfies ResponseInputItem);
		out.push({
			type: "tool_search_output",
			call_id: callId,
			execution: "client",
			status: "completed",
			tools: convertResponsesTools(tools, { ...options?.toolOptions, toolSearchResult: true }),
		} satisfies ResponseToolSearchOutputItemParam);
	};

	const pushConfigurationUpdate = (effort: string): void => {
		out.push({
			type: "configuration_update",
			reasoning: { effort: effort as NonNullable<ResponseConfigurationUpdateItemParam.Reasoning["effort"]> },
		} satisfies ResponseConfigurationUpdateItemParam);
	};

	for (let i = 0; i < transformedMessages.length; i++) {
		const msg = transformedMessages[i]!;
		const isLeadingSystemMessage = sourceIndex++ === 0 && msg.role === "system";
		if (msg.role === "system") {
			// transformMessages keeps system messages in order, so their position matches the transcript.
			const anchorsToolChanges = systemIndex++ >= foldedSystemMessages;
			if (anchorsToolChanges) appendSystemToolAdditions(msg, `system:${msgIndex}`);
			if (!isLeadingSystemMessage || includeInitialSystemMessage) {
				const parts = [isLeadingSystemMessage ? getSystemMessageText(msg) : renderSystemMessageUpdate(msg)];
				if (anchorsToolChanges) {
					// A redefinition is a removal plus an addition of the same name; only true removals are announced.
					const added = new Set((msg.toolsAdded ?? []).map((tool) => tool.name));
					const removed = (msg.toolsRemoved ?? []).map((tool) => tool.name).filter((name) => !added.has(name));
					if (removed.length > 0) parts.push(renderToolRemovalNotice(removed));
					// Recorded after this message's additions, whose notice precedes this removal notice.
					if (removed.length > 0) {
						const mutable = ensureMutableUnavailable();
						for (const name of removed) mutable.add(name);
					}
				}
				const text = parts.filter((part) => part.length > 0).join("\n\n");
				if (text.length > 0) {
					const sanitized = sanitizeSurrogates(text);
					if (sanitized !== text) newBytes += sanitized.length * 2;
					out.push({ role: instructionRole, content: sanitized });
				}
			}
		} else if (msg.role === "user") {
			if (typeof msg.content === "string") {
				const sanitized = sanitizeSurrogates(msg.content);
				if (sanitized !== msg.content) newBytes += sanitized.length * 2;
				out.push({
					role: "user",
					content: [{ type: "input_text", text: sanitized }],
				});
			} else {
				const content: ResponseInputContent[] = msg.content.map((item): ResponseInputContent => {
					if (item.type === "text") {
						const sanitized = sanitizeSurrogates(item.text);
						if (sanitized !== item.text) newBytes += sanitized.length * 2;
						return {
							type: "input_text",
							text: sanitized,
						} satisfies ResponseInputText;
					}
					const url = `data:${item.mimeType};base64,${item.data}`;
					newBytes += url.length * 2;
					return {
						type: "input_image",
						detail: "auto",
						image_url: url,
					} satisfies ResponseInputImage;
				});
				if (content.length === 0) continue;
				out.push({
					role: "user",
					content,
				});
			}
		} else if (msg.role === "assistant") {
			const output: ResponseInput = [];
			const assistantMsg = msg as AssistantMessage;
			const isSameProviderAndApi =
				normalizeProviderId(assistantMsg.provider) === normalizeProviderId(model.provider) &&
				assistantMsg.api === model.api;
			const isSameModel = isSameProviderAndApi && assistantMsg.model === model.id;
			const isDifferentModel = isSameProviderAndApi && assistantMsg.model !== model.id;
			let textBlockIndex = 0;

			for (let b = 0; b < msg.content.length; b++) {
				const block = msg.content[b]!;
				if (block.type === "thinking") {
					if (block.thinkingSignature) {
						const reasoningItem = JSON.parse(block.thinkingSignature) as ResponseReasoningItem;
						newBytes += block.thinkingSignature.length * 2;
						output.push(reasoningItem);
					}
				} else if (block.type === "text") {
					const textBlock = block as TextContent;
					const parsedSignature = parseTextSignature(textBlock.textSignature);
					const fallbackMessageId =
						textBlockIndex === 0 ? `msg_pi_${msgIndex}` : `msg_pi_${msgIndex}_${textBlockIndex}`;
					textBlockIndex++;
					// OpenAI requires id to be max 64 characters
					let msgId = parsedSignature?.id;
					if (!msgId) {
						msgId = fallbackMessageId;
					} else if (msgId.length > 64) {
						msgId = `msg_${shortHash(msgId)}`;
					}
					const sanitized = sanitizeSurrogates(textBlock.text);
					if (sanitized !== textBlock.text) newBytes += sanitized.length * 2;
					output.push({
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: sanitized, annotations: [] }],
						status: "completed",
						id: msgId,
						phase: parsedSignature?.phase,
					} satisfies ResponseOutputMessage);
				} else if (block.type === "toolCall") {
					const toolCall = block as ToolCall;
					const [callId, itemIdRaw] = toolCall.id.split("|");
					const customInputProperty = options?.grammarToolInputProperties?.get(toolCall.name);
					let itemId: string | undefined = itemIdRaw;

					const itemIdPrefix = customInputProperty === undefined ? "fc_" : "ctc_";
					if (isDifferentModel || !itemId?.startsWith(itemIdPrefix)) {
						itemId = undefined;
					}

					if (customInputProperty !== undefined) {
						const rawInput = getGrammarToolInput(toolCall.name, toolCall.arguments, customInputProperty);
						const input = sanitizeSurrogates(rawInput);
						if (input !== rawInput) newBytes += input.length * 2;
						output.push({
							type: "custom_tool_call",
							id: itemId,
							call_id: callId!,
							name: toolCall.name,
							input,
							...(isSameModel && toolCall.namespace !== undefined ? { namespace: toolCall.namespace } : {}),
						} satisfies ResponseOutputItem);
					} else {
						const serializedArgs = JSON.stringify(toolCall.arguments);
						newBytes += serializedArgs.length * 2;
						output.push({
							type: "function_call",
							id: itemId,
							call_id: callId!,
							name: toolCall.name,
							arguments: serializedArgs,
							...(isSameModel && toolCall.namespace !== undefined ? { namespace: toolCall.namespace } : {}),
						});
					}
				}
			}
			if (output.length === 0) continue;
			if (hasConfigurationUpdateEffort && isSameModel && msg.providerThinkingLevel !== undefined) {
				pushConfigurationUpdate(msg.providerThinkingLevel);
			}
			for (let k = 0; k < output.length; k++) out.push(output[k]!);
		} else if (msg.role === "toolResult") {
			const [callId] = msg.toolCallId.split("|");
			const output = convertToolResultOutput(model, msg.content);

			if (options?.grammarToolInputProperties?.has(msg.toolName)) {
				out.push({
					type: "custom_tool_call_output",
					call_id: callId!,
					output,
				});
			} else {
				out.push({
					type: "function_call_output",
					call_id: callId!,
					output,
				});
			}
		}
		if (!isLeadingSystemMessage) msgIndex++;
	}

	const finalUnavailable = unavailableTools ?? initialState.unavailableTools;
	return {
		state: {
			declaredAdditionalTools,
			unavailableTools: finalUnavailable && finalUnavailable.size > 0 ? finalUnavailable : undefined,
			msgIndex,
			sourceIndex,
			systemIndex,
		},
		newBytes,
	};
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function convertResponsesMessagesUncached<TApi extends Api>(
	model: Model<TApi>,
	context: TranscriptContext,
	allowedToolCallProviders: ReadonlySet<string>,
	options?: ConvertResponsesMessagesOptions,
): ResponseInput {
	const normalizedContext = resolveRequestTranscript(context, options?.supportsMidConvoSystemMessages);
	const isAllowed = allowedToolCallProviders.has(model.provider);
	const normalizeToolCallId = createResponsesToolCallIdNormalizer(model, isAllowed);
	const transformedMessages = transformMessages(normalizedContext.messages, model, normalizeToolCallId);
	const toolSupport = getResponsesToolSupport(options ?? {});
	const transcriptTools = resolveTranscriptTools(normalizedContext.messages, toolSupport);
	const includeInitialSystemMessage = options?.includeSystemPrompt ?? true;
	const compat = model.compat as { supportsDeveloperRole?: boolean } | undefined;
	const instructionRole = model.reasoning && compat?.supportsDeveloperRole !== false ? "developer" : "system";
	const messages: ResponseInput = [];
	convertResponsesSegment(
		transformedMessages,
		model,
		toolSupport,
		transcriptTools.foldedSystemMessages,
		includeInitialSystemMessage,
		instructionRole,
		options?.configurationUpdateEffort !== undefined,
		options,
		{
			declaredAdditionalTools: false,
			unavailableTools: undefined,
			msgIndex: 0,
			sourceIndex: 0,
			systemIndex: 0,
		},
		messages,
	);
	if (options?.configurationUpdateEffort !== undefined) {
		messages.push({
			type: "configuration_update",
			reasoning: {
				effort: options.configurationUpdateEffort as NonNullable<
					ResponseConfigurationUpdateItemParam.Reasoning["effort"]
				>,
			},
		} satisfies ResponseConfigurationUpdateItemParam);
	}
	return messages;
}

export function convertResponsesMessages<TApi extends Api>(
	model: Model<TApi>,
	context: TranscriptContext,
	allowedToolCallProviders: ReadonlySet<string>,
	options?: ConvertResponsesMessagesOptions,
): ResponseInput {
	if (!shouldUseConversionCache(options)) {
		return convertResponsesMessagesUncached(model, context, allowedToolCallProviders, options);
	}
	const rawMessages = context.messages;
	const supportsMidConvo = options?.supportsMidConvoSystemMessages === true;
	const split = splitLeadingSystemRun(rawMessages, supportsMidConvo);
	if (!split) {
		return convertResponsesMessagesUncached(model, context, allowedToolCallProviders, options);
	}
	const { cut } = split;
	const isAllowed = allowedToolCallProviders.has(model.provider);
	const normalizeToolCallId = createResponsesToolCallIdNormalizer(model, isAllowed);
	const toolSupport = getResponsesToolSupport(options ?? {});
	const includeInitialSystemMessage = options?.includeSystemPrompt ?? true;
	const compat = model.compat as { supportsDeveloperRole?: boolean } | undefined;
	const instructionRole = model.reasoning && compat?.supportsDeveloperRole !== false ? "developer" : "system";
	const hasConfigurationUpdateEffort = options?.configurationUpdateEffort !== undefined;

	let headSystem: Message | undefined;
	let foldedSystemMessages: number;
	if (supportsMidConvo) {
		headSystem = cut === 1 ? rawMessages[0] : undefined;
		foldedSystemMessages = resolveTranscriptTools(rawMessages, toolSupport).foldedSystemMessages;
	} else {
		const foldedHead = cut > 0 ? getCurrentSystemMessage(rawMessages.slice(0, cut)) : undefined;
		const currentTools = getCurrentTools(rawMessages);
		const hasTools = currentTools.length > 0;
		if (foldedHead || hasTools) {
			const { toolsAdded: _toolsAdded, ...prompt } = foldedHead ?? {
				role: "system" as const,
				content: "",
				timestamp: 0,
			};
			headSystem = { ...prompt, ...(hasTools ? { toolsAdded: currentTools } : {}) } as Message;
		}
		foldedSystemMessages = headSystem ? 1 : 0;
	}

	const headItems: ResponseInput = [];
	let headState: ResponsesLoopState = {
		declaredAdditionalTools: false,
		unavailableTools: undefined,
		msgIndex: 0,
		sourceIndex: 0,
		systemIndex: 0,
	};
	if (headSystem) {
		headState = convertResponsesSegment(
			[headSystem],
			model,
			toolSupport,
			foldedSystemMessages,
			includeInitialSystemMessage,
			instructionRole,
			hasConfigurationUpdateEffort,
			options,
			headState,
			headItems,
		).state;
	}

	const settingsKey = responsesSettingsKey(
		model,
		isAllowed,
		supportsMidConvo,
		toolSupport,
		includeInitialSystemMessage,
		foldedSystemMessages,
		headState.declaredAdditionalTools,
		headState.unavailableTools,
		options,
	);
	const hit = lookupConversionPrefix(responsesChunkCache, rawMessages, cut, settingsKey);

	const messages: ResponseInput = headItems.slice();
	let currentChunk: ConversionChunk<ResponseInputItem, ResponsesPrefixState> | undefined = hit;
	let outputOffset = 0;
	let segStart = cut;
	let transformState: TransformSegmentState = { toolCallIdMap: undefined, droppedToolCallIds: undefined };
	let loopState: ResponsesLoopState = headState;

	if (hit) {
		materializeChunkOutputs(hit, messages, headItems.length);
		outputOffset = hit.outputOffset + hit.outputs.length;
		segStart = hit.endIndex;
		transformState = hit.state.transform;
		loopState = {
			declaredAdditionalTools: hit.state.declaredAdditionalTools,
			unavailableTools: hit.state.unavailableTools,
			msgIndex: hit.state.msgIndex,
			sourceIndex: hit.state.sourceIndex,
			systemIndex: hit.state.systemIndex,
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
		const tx = transformMessageSegment(prepared, model, normalizeToolCallId, transformState, segStart > cut);
		if (!tx) {
			return convertResponsesMessagesUncached(model, context, allowedToolCallProviders, options);
		}
		const segOut: ResponseInput = [];
		const converted = convertResponsesSegment(
			tx.messages,
			model,
			toolSupport,
			foldedSystemMessages,
			includeInitialSystemMessage,
			instructionRole,
			hasConfigurationUpdateEffort,
			options,
			loopState,
			segOut,
		);
		transformState = tx.state;
		loopState = converted.state;

		if (hasAssistantAfter && canRecordChunks) {
			const nextState: ResponsesPrefixState = {
				transform: transformState,
				...loopState,
			};
			const newChunk: ConversionChunk<ResponseInputItem, ResponsesPrefixState> = {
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
			if (recordConversionChunk(responsesChunkCache, rawMessages[segEnd]!, newChunk)) {
				currentChunk = newChunk;
			} else {
				canRecordChunks = false;
			}
		}

		for (let i = 0; i < segOut.length; i++) messages.push(segOut[i]!);
		outputOffset += segOut.length;
		segStart = segEnd;
	}

	if (options?.configurationUpdateEffort !== undefined) {
		messages.push({
			type: "configuration_update",
			reasoning: {
				effort: options.configurationUpdateEffort as NonNullable<
					ResponseConfigurationUpdateItemParam.Reasoning["effort"]
				>,
			},
		} satisfies ResponseConfigurationUpdateItemParam);
	}
	return messages;
}

// =============================================================================
// Tool conversion
// =============================================================================

export function convertResponsesTools(tools: readonly Tool[], options?: ConvertResponsesToolsOptions): OpenAITool[] {
	const defaultStrict = options?.strict ?? false;
	const supportsStrictMode = options?.supportsStrictMode ?? true;
	const supportsOpenAIGrammarTools = options?.supportsOpenAIGrammarTools ?? false;

	return tools.map((tool) => {
		const grammar = resolveGrammarConstrainedSampling(tool, supportsOpenAIGrammarTools);
		if (grammar) {
			return {
				type: "custom",
				name: tool.name,
				description: tool.description,
				format: {
					type: "grammar",
					syntax: grammar.format,
					definition: grammar.definition,
				},
				...(options?.toolSearchResult ? { defer_loading: true } : {}),
			} satisfies OpenAITool;
		}

		const constrainedStrict = resolveJsonSchemaStrictSampling(tool, supportsStrictMode);
		// Never strict where the endpoint says strict mode is unsupported, even when `options.strict` asks for it.
		const strict = supportsStrictMode && (constrainedStrict ?? defaultStrict);
		// Always say whether the tool is strict: a Responses backend treats a function tool with no `strict` (or
		// `strict: null`) as strict and then requires every property, so a model must fill each optional one (#7188).
		return {
			type: "function",
			name: tool.name,
			description: tool.description,
			parameters: getJsonSchemaToolParameters(tool, strict) as Record<string, unknown>,
			strict,
			...(options?.toolSearchResult ? { defer_loading: true } : {}),
		} satisfies OpenAITool;
	});
}

// =============================================================================
// Stream processing
// =============================================================================

/**
 * Stream state of a tool call, kept in its output slot and never on the content block, so it never reaches partials:
 * the JSON arguments of a function call, or the input of a custom (grammar) tool call.
 */
type ToolCallInput =
	| { readonly kind: "json"; readonly arguments: ToolCallArgumentsStream }
	| {
			readonly kind: "custom";
			readonly property: string;
			readonly buffer: GrammarToolInputJsonBuffer;
			/** JSON text of the item's initial input, sent with the first delta. */
			unsent: string;
	  };

type ResponsesOutputSlot =
	| { type: "thinking"; block: ThinkingContent; contentIndex: number }
	| { type: "text"; block: TextContent; contentIndex: number }
	| { type: "toolCall"; block: ToolCall; contentIndex: number; input: ToolCallInput };

type ToolCallOutputSlot = Extract<ResponsesOutputSlot, { type: "toolCall" }>;

export async function processResponsesStream<TApi extends Api>(
	openaiStream: AsyncIterable<ResponseStreamEvent>,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<TApi>,
	options?: OpenAIResponsesStreamOptions,
): Promise<void> {
	let sawTerminalResponseEvent = false;
	const outputSlots = new Map<number, ResponsesOutputSlot>();
	// Tool calls whose output_item.done has not arrived yet.
	const unfinishedToolCalls = new Set<ToolCall>();
	const reasoningBlocksById = new Map<string, ThinkingContent>();
	const applyMessagePhaseStopReason = (item: ResponseOutputItem): void => {
		if (item.type === "message" && item.phase === "final_answer") {
			output.stopReason = "stop";
		}
	};
	const getSlot = <TType extends ResponsesOutputSlot["type"]>(
		outputIndex: number,
		type: TType,
	): Extract<ResponsesOutputSlot, { type: TType }> | undefined => {
		const slot = outputSlots.get(outputIndex);
		return slot?.type === type ? (slot as Extract<ResponsesOutputSlot, { type: TType }>) : undefined;
	};
	const pushToolCallDelta = (slot: ToolCallOutputSlot, delta: string | undefined): void => {
		if (delta === undefined) return;
		stream.push({
			type: "toolcall_delta",
			contentIndex: slot.contentIndex,
			delta,
			partial: output,
		});
	};
	const createSlot = (outputIndex: number, item: ResponseOutputItem): ResponsesOutputSlot | undefined => {
		if (item.type === "reasoning") {
			const block: ThinkingContent = { type: "thinking", thinking: "" };
			output.content.push(block);
			const slot = {
				type: "thinking",
				block,
				contentIndex: output.content.length - 1,
			} satisfies ResponsesOutputSlot;
			outputSlots.set(outputIndex, slot);
			stream.push({ type: "thinking_start", contentIndex: slot.contentIndex, partial: output });
			return slot;
		}
		if (item.type === "message") {
			applyMessagePhaseStopReason(item);
			const block: TextContent = { type: "text", text: "" };
			output.content.push(block);
			const slot = { type: "text", block, contentIndex: output.content.length - 1 } satisfies ResponsesOutputSlot;
			outputSlots.set(outputIndex, slot);
			stream.push({ type: "text_start", contentIndex: slot.contentIndex, partial: output });
			return slot;
		}
		if (item.type === "function_call") {
			const args = new ToolCallArgumentsStream();
			const block: ToolCall = {
				type: "toolCall",
				id: `${item.call_id}|${item.id}`,
				name: item.name,
				arguments: item.arguments ? args.append(item.arguments) : {},
				...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
			};
			output.content.push(block);
			unfinishedToolCalls.add(block);
			const slot = {
				type: "toolCall",
				block,
				contentIndex: output.content.length - 1,
				input: { kind: "json", arguments: args },
			} satisfies ResponsesOutputSlot;
			outputSlots.set(outputIndex, slot);
			stream.push({ type: "toolcall_start", contentIndex: slot.contentIndex, partial: output });
			return slot;
		}
		if (item.type === "custom_tool_call") {
			const inputProperty = options?.grammarToolInputProperties?.get(item.name) ?? "input";
			const input = item.input || "";
			const block: ToolCall = {
				type: "toolCall",
				id: `${item.call_id}|${item.id}`,
				name: item.name,
				arguments: { [inputProperty]: input },
				...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
			};
			output.content.push(block);
			unfinishedToolCalls.add(block);
			const slot = {
				type: "toolCall",
				block,
				contentIndex: output.content.length - 1,
				input: customInput(inputProperty, input),
			} satisfies ResponsesOutputSlot;
			outputSlots.set(outputIndex, slot);
			stream.push({ type: "toolcall_start", contentIndex: slot.contentIndex, partial: output });
			return slot;
		}
		return undefined;
	};
	const getOrCreateSlot = (outputIndex: number, item: ResponseOutputItem): ResponsesOutputSlot | undefined => {
		return outputSlots.get(outputIndex) ?? createSlot(outputIndex, item);
	};
	// Azure OpenAI can omit reasoning.encrypted_content from response.output_item.done
	// and provide it only in response.completed.response.output. Backfill the
	// persisted reasoning signature from the terminal response to keep store:false
	// multi-turn replay stateless. See https://github.com/earendil-works/pi/issues/6409.
	const backfillReasoningSignatures = (responseOutput: ResponseOutputItem[]): void => {
		for (const item of responseOutput) {
			if (item.type !== "reasoning" || !item.encrypted_content) continue;
			const block = reasoningBlocksById.get(item.id);
			if (!block?.thinkingSignature) continue;

			const storedItem = JSON.parse(block.thinkingSignature) as ResponseReasoningItem;
			if (storedItem.encrypted_content) continue;
			block.thinkingSignature = JSON.stringify({
				...storedItem,
				encrypted_content: item.encrypted_content,
			});
		}
	};
	const finalizeResponse = (
		response: Extract<ResponseStreamEvent, { type: "response.completed" | "response.incomplete" }>["response"],
	): void => {
		sawTerminalResponseEvent = true;
		backfillReasoningSignatures(response.output ?? []);
		if (response?.id) {
			output.responseId = response.id;
		}
		if (response?.usage) {
			const inputDetails = response.usage.input_tokens_details as
				| { cached_tokens?: number; cache_write_tokens?: number }
				| undefined;
			const cachedTokens = inputDetails?.cached_tokens || 0;
			const cacheWriteTokens = inputDetails?.cache_write_tokens || 0;
			output.usage = {
				// OpenAI includes cached and cache-write tokens in input_tokens, so subtract both.
				input: Math.max(0, (response.usage.input_tokens || 0) - cachedTokens - cacheWriteTokens),
				output: response.usage.output_tokens || 0,
				cacheRead: cachedTokens,
				cacheWrite: cacheWriteTokens,
				reasoning: response.usage.output_tokens_details?.reasoning_tokens || 0,
				totalTokens: response.usage.total_tokens || 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
		}
		calculateCost(model, output.usage);
		if (options?.applyServiceTierPricing) {
			const responseServiceTier = normalizeResponseServiceTier(response?.service_tier);
			const serviceTier = options.resolveServiceTier
				? options.resolveServiceTier(responseServiceTier, options.serviceTier)
				: (responseServiceTier ?? options.serviceTier);
			options.applyServiceTierPricing(output.usage, serviceTier);
			if (options.warnOnServiceTierDowngrade) {
				appendServiceTierDowngradeWarning(output, model, options.serviceTier, responseServiceTier);
			}
		}
		// Map status to stop reason. For incomplete responses, retain the provider's
		// specific reason so max-output truncation and content filtering stay distinct.
		const status = response?.status;
		const incompleteDetails = response?.incomplete_details as { reason?: unknown } | null | undefined;
		const incompleteReason = typeof incompleteDetails?.reason === "string" ? incompleteDetails.reason : undefined;
		if (output.rawStopReason !== "refusal") {
			output.rawStopReason = incompleteReason ? `${status}.${incompleteReason}` : status;
		}
		const mappedStop = mapStopReason(status, incompleteReason);
		output.stopReason = mappedStop.stopReason;
		output.errorMessage = mappedStop.errorMessage;
		if (output.content.some((b) => b.type === "toolCall") && output.stopReason === "stop") {
			output.stopReason = "toolUse";
		}
	};

	for await (const event of openaiStream) {
		await options?.onProviderStreamEvent?.(event, model);
		if (event.type === "response.created") {
			output.responseId = event.response.id;
		} else if (event.type === "response.output_item.added") {
			createSlot(event.output_index, event.item);
		} else if (event.type === "response.reasoning_summary_text.delta") {
			const slot = getSlot(event.output_index, "thinking");
			if (!slot) continue;
			slot.block.thinking += event.delta;
			stream.push({
				type: "thinking_delta",
				contentIndex: slot.contentIndex,
				delta: event.delta,
				partial: output,
			});
		} else if (event.type === "response.reasoning_summary_part.done") {
			const slot = getSlot(event.output_index, "thinking");
			if (!slot) continue;
			slot.block.thinking += "\n\n";
			stream.push({
				type: "thinking_delta",
				contentIndex: slot.contentIndex,
				delta: "\n\n",
				partial: output,
			});
		} else if (event.type === "response.reasoning_text.delta") {
			const slot = getSlot(event.output_index, "thinking");
			if (!slot) continue;
			slot.block.thinking += event.delta;
			stream.push({
				type: "thinking_delta",
				contentIndex: slot.contentIndex,
				delta: event.delta,
				partial: output,
			});
		} else if (event.type === "response.output_text.delta") {
			const slot = getSlot(event.output_index, "text");
			if (!slot) continue;
			slot.block.text += event.delta;
			stream.push({
				type: "text_delta",
				contentIndex: slot.contentIndex,
				delta: event.delta,
				partial: output,
			});
		} else if (event.type === "response.refusal.delta") {
			output.rawStopReason = "refusal";
			const slot = getSlot(event.output_index, "text");
			if (!slot) continue;
			slot.block.text += event.delta;
			stream.push({
				type: "text_delta",
				contentIndex: slot.contentIndex,
				delta: event.delta,
				partial: output,
			});
		} else if (event.type === "response.function_call_arguments.delta") {
			const slot = getSlot(event.output_index, "toolCall");
			if (slot?.input.kind !== "json") continue;
			slot.block.arguments = slot.input.arguments.append(event.delta);
			pushToolCallDelta(slot, event.delta);
		} else if (event.type === "response.function_call_arguments.done") {
			const slot = getSlot(event.output_index, "toolCall");
			if (slot?.input.kind !== "json") continue;
			const replaced = slot.input.arguments.replace(event.arguments);
			slot.block.arguments = replaced.arguments;
			if (replaced.delta) pushToolCallDelta(slot, replaced.delta);
		} else if (event.type === "response.custom_tool_call_input.delta") {
			const slot = getSlot(event.output_index, "toolCall");
			if (slot?.input.kind !== "custom") continue;
			pushToolCallDelta(slot, appendCustomInput(slot.block, slot.input, event.delta));
		} else if (event.type === "response.custom_tool_call_input.done") {
			const slot = getSlot(event.output_index, "toolCall");
			if (slot?.input.kind !== "custom") continue;
			pushToolCallDelta(slot, closeCustomInput(slot.block, slot.input, event.input));
		} else if (event.type === "response.output_item.done") {
			const item = event.item;
			applyMessagePhaseStopReason(item);
			const slot = getOrCreateSlot(event.output_index, item);

			if (item.type === "reasoning" && slot?.type === "thinking") {
				const summaryText = item.summary?.map((s) => s.text).join("\n\n") || "";
				const contentText = item.content?.map((c) => c.text).join("\n\n") || "";
				slot.block.thinking = summaryText || contentText || slot.block.thinking;
				slot.block.thinkingSignature = JSON.stringify(item);
				reasoningBlocksById.set(item.id, slot.block);
				stream.push({
					type: "thinking_end",
					contentIndex: slot.contentIndex,
					content: slot.block.thinking,
					partial: output,
				});
				outputSlots.delete(event.output_index);
			} else if (item.type === "message" && slot?.type === "text") {
				if (item.content?.some((content) => content.type === "refusal")) output.rawStopReason = "refusal";
				slot.block.text = item.content?.map((c) => (c.type === "output_text" ? c.text : c.refusal)).join("") || "";
				slot.block.textSignature = encodeTextSignatureV1(item.id, item.phase ?? undefined);
				stream.push({
					type: "text_end",
					contentIndex: slot.contentIndex,
					content: slot.block.text,
					partial: output,
				});
				outputSlots.delete(event.output_index);
			} else if (item.type === "function_call" && slot?.type === "toolCall" && slot.input.kind === "json") {
				if (item.arguments) slot.input.arguments.replace(item.arguments);
				Object.assign(slot.block, slot.input.arguments.finish());
				if (item.namespace !== undefined) slot.block.namespace = item.namespace;
				unfinishedToolCalls.delete(slot.block);
				stream.push({
					type: "toolcall_end",
					contentIndex: slot.contentIndex,
					toolCall: slot.block,
					partial: output,
				});
				outputSlots.delete(event.output_index);
			} else if (item.type === "custom_tool_call" && slot?.type === "toolCall" && slot.input.kind === "custom") {
				pushToolCallDelta(slot, closeCustomInput(slot.block, slot.input, item.input));
				if (item.namespace !== undefined) slot.block.namespace = item.namespace;
				unfinishedToolCalls.delete(slot.block);
				stream.push({
					type: "toolcall_end",
					contentIndex: slot.contentIndex,
					toolCall: slot.block,
					partial: output,
				});
				outputSlots.delete(event.output_index);
			}
		} else if (event.type === "response.completed" || event.type === "response.incomplete") {
			finalizeResponse(event.response);
		} else if (event.type === "error") {
			throw new ResponsesStreamError(`Error Code ${event.code}: ${event.message}`, event.code, event);
		} else if (event.type === "response.failed") {
			sawTerminalResponseEvent = true;
			output.rawStopReason = event.response?.status;
			const error = event.response?.error;
			const details = event.response?.incomplete_details;
			const code = responsesErrorCode(error);
			const msg = error
				? `${code || "unknown"}: ${error.message || "no message"}`
				: details?.reason
					? `incomplete: ${details.reason}`
					: "Unknown error (no error details in response)";
			throw new ResponsesStreamError(msg, code, error ?? undefined);
		}
	}
	if (!sawTerminalResponseEvent) {
		throw new Error("OpenAI Responses stream ended before a terminal response event");
	}
	// The agent runs every tool call in the final message. Refuse to hand over calls whose
	// output_item.done never arrived: their arguments may be cut off or mixed up, e.g. when a
	// non-compliant server omits output_index.
	if (output.stopReason === "toolUse") {
		for (const toolCall of unfinishedToolCalls) {
			throw new Error(
				`OpenAI Responses stream completed with an unfinished tool call: ${toolCall.name} (${toolCall.id})`,
			);
		}
	}
}

/** A failure reported by a Responses event, not by the connection, stream parser or a callback. */
class ResponsesStreamError extends Error {
	readonly code?: string;
	readonly retryAfterMs?: number;

	constructor(message: string, code: string | null | undefined, payload?: object) {
		super(message);
		this.code = typeof code === "string" ? code : undefined;
		this.retryAfterMs = payload === undefined ? undefined : getProviderRetryAfterMs(payload);
	}
}

/** Whether the failure came from a Responses event after the HTTP response was accepted. */
export function isResponsesStreamFailure(error: unknown): boolean {
	return error instanceof ResponsesStreamError;
}

export function responsesProviderErrorCode(error: unknown): string | undefined {
	if (error instanceof ResponsesStreamError) return error.code;
	// The OpenAI SDK's APIError has these fields even for an SSE `error` event without an HTTP status.
	if (!(error instanceof Error) || !("status" in error) || !("error" in error)) return undefined;
	return responsesErrorCode(error);
}

function responsesErrorCode(error: unknown): string | undefined {
	if (error === null || typeof error !== "object") return undefined;
	if ("code" in error && typeof error.code === "string" && error.code) return error.code;
	return "type" in error && typeof error.type === "string" ? error.type : undefined;
}

type CustomInput = Extract<ToolCallInput, { kind: "custom" }>;

/** Stream state of a custom tool call that starts with `initialInput`. */
function customInput(property: string, initialInput: string): CustomInput {
	const buffer = { input: "", started: false, closed: false };
	return {
		kind: "custom",
		property,
		buffer,
		unsent: appendGrammarToolInputJsonDelta(buffer, property, initialInput) ?? "",
	};
}

/** Append to a streaming custom tool input; returns the matching piece of its JSON arguments text. */
function appendCustomInput(block: ToolCall, input: CustomInput, delta: string): string | undefined {
	return sendCustomInput(block, input, appendGrammarToolInputJsonDelta(input.buffer, input.property, delta));
}

/** Close a custom tool input with the provider's complete input, if it sent one. */
function closeCustomInput(block: ToolCall, input: CustomInput, finalInput: string | undefined): string | undefined {
	return sendCustomInput(block, input, closeGrammarToolInputJson(input.buffer, input.property, finalInput));
}

function sendCustomInput(block: ToolCall, input: CustomInput, jsonDelta: string | undefined): string | undefined {
	block.arguments = { [input.property]: input.buffer.input };
	if (input.unsent === "") return jsonDelta;
	const sent = input.unsent + (jsonDelta ?? "");
	input.unsent = "";
	return sent;
}

function mapStopReason(
	status: OpenAI.Responses.ResponseStatus | undefined,
	incompleteReason?: string,
): { stopReason: StopReason; errorMessage?: string } {
	if (!status) return { stopReason: "stop" };
	switch (status) {
		case "completed":
			return { stopReason: "stop" };
		case "incomplete":
			if (incompleteReason === "max_output_tokens") {
				return { stopReason: "length" };
			}
			return {
				stopReason: "error",
				errorMessage: incompleteReason
					? `Response incomplete: ${incompleteReason}`
					: "Response incomplete without a provider reason",
			};
		case "failed":
		case "cancelled":
			return { stopReason: "error" };
		// These two are wonky ...
		case "in_progress":
		case "queued":
			return { stopReason: "stop" };
		default: {
			const _exhaustive: never = status;
			throw new Error(`Unhandled stop reason: ${_exhaustive}`);
		}
	}
}
