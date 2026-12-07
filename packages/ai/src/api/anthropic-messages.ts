import Anthropic, { type ClientOptions, type Middleware } from "@anthropic-ai/sdk";
import type {
	BetaRequestToolAdditionBlock,
	BetaRequestToolRemovalBlock,
	BetaTextBlockParam,
	BetaTool,
	BetaCacheControlEphemeral as CacheControlEphemeral,
	BetaContentBlockParam as ContentBlockParam,
	MessageCreateParamsStreaming,
	BetaMessageParam as MessageParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { RawMessageStreamEvent, RefusalStopDetails } from "@anthropic-ai/sdk/resources/messages.js";
import type { ErrorType } from "@anthropic-ai/sdk/resources/shared.js";
import {
	ANTHROPIC_FEDERATION_RULE_ID_ENV,
	ANTHROPIC_IDENTITY_TOKEN_FILE_ENV,
	ANTHROPIC_ORGANIZATION_ID_ENV,
	ANTHROPIC_SERVICE_ACCOUNT_ID_ENV,
	ANTHROPIC_WORKSPACE_ID_ENV,
} from "../env-api-keys.ts";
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
	splitLeadingSystemRun,
} from "../internal/conversion-cache.ts";
import { type TransformSegmentState, transformMessageSegment } from "../internal/transform-messages-core.ts";
import { calculateCost } from "../models.ts";
import { normalizeProviderId } from "../provider-id.ts";
import { recordGitHubCopilotFailure } from "../providers/github-copilot-errors.ts";
import { GitHubCopilotStreamAttempt } from "../providers/github-copilot-stream-attempt.ts";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import type {
	Api,
	AssistantMessage,
	CacheRetention,
	ImageContent,
	Message,
	Model,
	ProviderEnv,
	ProviderHeaders,
	SimpleStreamOptions,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingLevel,
	Tool,
	ToolResultMessage,
	Usage,
} from "../types.ts";
import { raceWithAbortSignal } from "../utils/abort.js";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { assertSupportedDocumentMimeType } from "../utils/document-input.ts";
import { appendProviderResponseFailureDiagnostic, withCauseDetail } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { shortHash } from "../utils/hash.ts";
import { headersToRecord } from "../utils/headers.ts";
import { type ClientIdentity, getIdentityHeaders } from "../utils/identity.ts";
import { inlineImageMimeType, unsupportedImagePlaceholder } from "../utils/inline-images.ts";
import { parseJsonWithRepair } from "../utils/json-parse.ts";
import {
	applyOpenRouterReportedCost,
	isOpenRouterModel,
	type OpenRouterUsageAccounting,
} from "../utils/openrouter-cost.ts";
import { getAtomicEnvValue, getProviderEnvValue } from "../utils/provider-env.ts";
import { ProviderRetryTransport, retryProviderRequest } from "../utils/provider-retry.ts";
import { withBoundedProviderHooks } from "../utils/provider-stream-hooks.ts";
import { getFetchAdmission } from "../utils/request-admission.js";
import { getProviderRetryAfterMs } from "../utils/retry-hints.ts";
import { RetryDeadlineError } from "../utils/retry-sleep.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { sdkTimerBackstop } from "../utils/sdk-timeout.js";
import { type ServerSentEvent, ServerSentEventDecoder } from "../utils/sse.ts";
import { createStreamDeadline } from "../utils/stream-deadline.ts";
import { recordStreamDeadlineFailure } from "../utils/stream-deadline-failure/diagnostic.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";
import { getSystemMessageText, renderSystemMessageUpdate } from "../utils/text.ts";
import { appendThinkingOffFallbackDiagnostic, getThinkingOffFallbackLevel } from "../utils/thinking-off.ts";
import { recordTlsCertificateRefusal, transportFetch } from "../utils/tls-certificate.ts";
import {
	followsToolResults,
	getCurrentSystemMessage,
	getCurrentTools,
	getInitialSystemMessage,
	resolveRequestTranscript,
	type TranscriptContext,
} from "../utils/transcript.ts";
import { convertAnthropicAssistantContent } from "./anthropic-assistant-content.ts";
import { takeAnthropicSerializedBody } from "./anthropic-serialized-body.ts";
import {
	ANTHROPIC_STRICT_JSON_SCHEMA_PROFILE,
	getJsonSchemaToolParameters,
	prefersJsonSchemaStrictSampling,
	resolveJsonSchemaStrictSampling,
} from "./constrained-sampling.ts";
import {
	buildCopilotDynamicHeaders,
	hasCopilotVisionInput,
	preserveCopilotIntegrationHeader,
} from "./github-copilot-headers.ts";
import { adjustMaxTokensForThinking, buildBaseOptions, fitThinkingBudget } from "./simple-options.ts";
import {
	isStrictToolLimitErrorMessage,
	markStrictToolLimitsExceeded,
	strictToolLimitsExceeded,
} from "./strict-tool-limits.ts";
import { splitErrorToolResultImages, transformMessages } from "./transform-messages.ts";

/**
 * Resolve cache retention preference.
 * Defaults to "short" and uses PI_CACHE_RETENTION for backward compatibility.
 */
function resolveCacheRetention(cacheRetention?: CacheRetention, env?: ProviderEnv): CacheRetention {
	if (cacheRetention) {
		return cacheRetention;
	}
	if (getAtomicEnvValue("CACHE_RETENTION", env) === "long") {
		return "long";
	}
	return "short";
}

function getCacheControl(
	model: Model<"anthropic-messages">,
	cacheRetention?: CacheRetention,
	env?: ProviderEnv,
): { retention: CacheRetention; cacheControl?: CacheControlEphemeral } {
	const retention = resolveCacheRetention(cacheRetention, env);
	if (retention === "none") {
		return { retention };
	}
	const ttl = retention === "long" && getAnthropicCompat(model).supportsLongCacheRetention ? "1h" : undefined;
	return {
		retention,
		cacheControl: { type: "ephemeral", ...(ttl && { ttl }) },
	};
}

// Stealth mode: Mimic Claude Code's tool naming exactly
//
// Anthropic gates newer models on the `claude-cli/<version>` user agent alone and rejects an
// older one with `claude_code_version_too_old`. `claude-fable-5-1` requires >= 2.1.251 (bisected
// against the live API: 2.1.250 -> 400, 2.1.251 -> 200), Claude Opus 5.5 requires >= 2.1.280 and
// `claude-fable-5-2` requires >= 2.1.290, the floors the API names in its rejections. This tracks
// the latest published Claude Code release (`npm view @anthropic-ai/claude-code version`), which
// stays above every shipped model's floor and matches what an up-to-date Claude Code sends. A
// caller can override it for one client through the `headers` option, whose lowercase
// `user-agent` key is merged last.
const claudeCodeVersion = "2.1.322";

// Claude Code 2.x tool names (canonical casing)
// Source: https://cchistory.mariozechner.at/data/prompts-2.1.11.md
// To update: https://github.com/badlogic/cchistory
const claudeCodeTools = [
	"Read",
	"Write",
	"Edit",
	"Bash",
	"Grep",
	"Glob",
	"AskUserQuestion",
	"EnterPlanMode",
	"ExitPlanMode",
	"KillShell",
	"NotebookEdit",
	"Skill",
	"Task",
	"TaskOutput",
	"TodoWrite",
	"WebFetch",
	"WebSearch",
];

const ccToolLookup = new Map(claudeCodeTools.map((t) => [t.toLowerCase(), t]));

// Convert tool name to CC canonical casing if it matches (case-insensitive)
const toClaudeCodeName = (name: string) => ccToolLookup.get(name.toLowerCase()) ?? name;
const fromClaudeCodeName = (name: string, tools?: Tool[]) => {
	if (tools && tools.length > 0) {
		const lowerName = name.toLowerCase();
		const matchedTool = tools.find((tool) => tool.name.toLowerCase() === lowerName);
		if (matchedTool) return matchedTool.name;
	}
	return name;
};

/** An image block, or the placeholder text when Anthropic does not accept the image's media type. */
function convertImageBlock(image: ImageContent) {
	const media_type = inlineImageMimeType(image.mimeType);
	if (!media_type) return { type: "text" as const, text: unsupportedImagePlaceholder(image.mimeType) };
	return {
		type: "image" as const,
		source: { type: "base64" as const, media_type, data: image.data },
	};
}

/**
 * Convert tool-result content blocks to Anthropic API format.
 *
 * Tool results carry text and images only. `DocumentContent` appears exclusively in user
 * messages, which `convertMessages` serializes on its own path.
 */
function convertContentBlocks(content: (TextContent | ImageContent)[]):
	| string
	| Array<
			| { type: "text"; text: string }
			| {
					type: "image";
					source: {
						type: "base64";
						media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
						data: string;
					};
			  }
	  > {
	// If only text blocks, return as concatenated string for simplicity
	const hasImages = content.some((c) => c.type === "image");
	if (!hasImages) {
		return sanitizeSurrogates(content.map((c) => (c as TextContent).text).join("\n"));
	}

	// If we have images, convert to content block array
	const blocks = content.map((block) => {
		if (block.type === "text") {
			return {
				type: "text" as const,
				text: sanitizeSurrogates(block.text),
			};
		}
		return convertImageBlock(block);
	});

	// If only images (no text), add placeholder text block
	const hasText = blocks.some((b) => b.type === "text");
	if (!hasText) {
		blocks.unshift({
			type: "text" as const,
			text: "(see attached image)",
		});
	}

	return blocks;
}

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type AnthropicThinkingDisplay = "summarized" | "omitted" | "updates";

const THINKING_DISPLAY_UPDATES_BETA = "thinking-display-updates-2026-08-18";

const FINE_GRAINED_TOOL_STREAMING_BETA = "fine-grained-tool-streaming-2025-05-14";
const INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";
const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";
const THINKING_BINDING_CONTROLS_BETA = "thinking-binding-controls-2026-08-01";
const MID_CONVERSATION_OUTPUT_CONFIG_BETA = "mid-conversation-output-config-2026-07-01";
const INLINE_TOOLS_BETA = "inline-tools-2026-09-15";
const MESSAGE_THREADS_BETA = "message-threads-2026-08-12";
const FAST_MODE_BETA = "fast-mode-2026-02-01";

/**
 * Fast mode bills every token category at twice the standard rate for each supported model, across
 * the full context window, and prompt-caching multipliers stack on top.
 * https://platform.claude.com/docs/en/build-with-claude/fast-mode#pricing
 */
const FAST_MODE_PRICE_MULTIPLIER = 2;

type AnthropicSpeed = "standard" | "fast";

function requestedSpeed(model: Pick<Model<"anthropic-messages">, "fastRoute">): AnthropicSpeed | undefined {
	return model.fastRoute?.speed;
}

function upstreamModelId(model: Pick<Model<"anthropic-messages">, "fastRoute" | "id">): string {
	return model.fastRoute?.upstreamModelId ?? model.id;
}

function reportedSpeed(usage: unknown): AnthropicSpeed | undefined {
	const speed = (usage as { speed?: unknown } | null | undefined)?.speed;
	return speed === "fast" || speed === "standard" ? speed : undefined;
}

function applyFastModePricing(usage: Usage): void {
	usage.cost.input *= FAST_MODE_PRICE_MULTIPLIER;
	usage.cost.output *= FAST_MODE_PRICE_MULTIPLIER;
	usage.cost.cacheRead *= FAST_MODE_PRICE_MULTIPLIER;
	usage.cost.cacheWrite *= FAST_MODE_PRICE_MULTIPLIER;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
	usage.cost.totalFromProvider = false;
}

/**
 * Reject a payload hook that rewrote a field the model's fast route owns.
 *
 * A fast variant is recorded, persisted, and billed under its own `-fast` identity, so a hook that
 * changes the upstream model or drops `speed: "fast"` would send a different request under that
 * identity. Refusing loudly surfaces the misconfigured hook instead of silently restoring the route.
 */
function assertPayloadPreservesFastRoute(model: Model<"anthropic-messages">, payload: unknown): void {
	const fastRoute = model.fastRoute;
	if (fastRoute?.speed === undefined) return;
	const remedy =
		`A fast model variant must send its route's upstream model and speed, because it is recorded, persisted, ` +
		`and billed under its own identity. Select the normal model "${model.provider}/${fastRoute.baseModelId}" ` +
		`if the request needs different routing`;
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
		throw new Error(
			`A request hook changed payload for fast model "${model.provider}/${model.id}" to a value that cannot carry ` +
				`the route's upstream model and speed. ${remedy}, or return an object that preserves those fields.`,
		);
	}
	const record = payload as Record<string, unknown>;
	const conflicts: string[] = [];
	if (record.model !== fastRoute.upstreamModelId) {
		conflicts.push(`model (expected "${fastRoute.upstreamModelId}", got ${JSON.stringify(record.model)})`);
	}
	if (record.speed !== fastRoute.speed) {
		conflicts.push(`speed (expected ${JSON.stringify(fastRoute.speed)}, got ${JSON.stringify(record.speed)})`);
	}
	if (conflicts.length === 0) return;
	throw new Error(
		`A request hook changed ${conflicts.join(" and ")} for fast model "${model.provider}/${model.id}". ` +
			`${remedy}, or stop rewriting those fields.`,
	);
}

/**
 * Stable deferred tool declared whenever native tool changes are in use. Anthropic adds
 * hidden prompt scaffolding for mid-conversation tool changes; declaring this placeholder
 * from the first request keeps that scaffolding in the cached prefix. It is never activated
 * and the model cannot see it.
 */
const DEFERRED_TOOL_PLACEHOLDER: BetaTool = {
	name: "__pi_deferred_placeholder__",
	description: "Reserved placeholder. Never available. Never call this.",
	input_schema: { type: "object", properties: {}, required: [] },
	defer_loading: true,
};

function shouldUseServerSideFallbackBeta(model: Model<"anthropic-messages">): boolean {
	return (model.compat?.allowedFallbackModels?.length ?? 0) > 0;
}

/**
 * Claude Fable 5.1 binds each thinking block to the conversation prefix that produced it and,
 * for Anthropic accounts created on or after 2026-08-31, rejects a replay behind a changed
 * `system` prompt, `tools` array, or earlier message with a 400 `invalid_request_error`.
 * Atomic rebuilds those inputs between turns (dynamic system prompt, tool availability changes,
 * model switches), so it opts into `prefix_mismatch_behavior: "drop_block"`: the API discards
 * the affected thinking blocks and answers the turn instead of failing the session.
 *
 * This covers live prefix mismatches *between* compaction boundaries. It is not what handles
 * compaction itself: Atomic's client-side compaction replaces the context with a single boundary
 * message, so no signed thinking block survives a
 * boundary to be replayed behind it. That is Anthropic's documented keep-tail remedy applied
 * structurally rather than a case `drop_block` has to catch.
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking
 */
function shouldUseThinkingBindingControlsBeta(model: Model<"anthropic-messages">): boolean {
	return model.compat?.enforcesPreservedThinkingBinding === true;
}

/**
 * Per-turn effort and preserved-thinking binding are independent capabilities.
 * `supportsMidConvoEffort` adds provider effort markers and requires binding controls;
 * Atomic's older `enforcesPreservedThinkingBinding` remains the broader opt-in for
 * transports that need drop recovery without supporting effort-only system messages.
 */
function supportsMidConvoEffort(model: Model<"anthropic-messages">): boolean {
	return model.compat?.supportsMidConvoEffort === true;
}

/** One entry of the `input_transformations` array the block-binding controls beta adds. */
interface AnthropicInputTransformation {
	type?: string;
	path?: string;
	reason?: string;
}

function getInputTransformations(message: unknown): AnthropicInputTransformation[] | undefined {
	const transformations = (message as { input_transformations?: AnthropicInputTransformation[] })
		?.input_transformations;
	return Array.isArray(transformations) ? transformations : undefined;
}

/** Record thinking blocks the API dropped from this request without exposing block contents. */
function recordInputTransformations(output: AssistantMessage, transformations: AnthropicInputTransformation[]): void {
	if (transformations.length === 0) return;
	appendAssistantMessageDiagnostic(output, {
		type: "anthropic_input_transformations",
		timestamp: Date.now(),
		details: {
			droppedBlockCount: transformations.length,
			reasons: [...new Set(transformations.map((entry) => entry.reason).filter((r): r is string => !!r))],
			paths: transformations.map((entry) => entry.path).filter((p): p is string => !!p),
		},
	});
}

/** One entry of the per-attempt `usage.iterations` array a server-side fallback response carries. */
interface AnthropicUsageIteration {
	type?: string;
	model?: string;
	input_tokens?: number;
	output_tokens?: number;
	cache_read_input_tokens?: number;
	/** The aggregate cache-write count. `cache_creation` splits the same tokens by TTL. */
	cache_creation_input_tokens?: number;
	/** "Breakdown of cached tokens by TTL", per `BetaMessageIterationUsage`. */
	cache_creation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number } | null;
}

/**
 * Bill the attempts that ran *before* the one which produced the returned message.
 *
 * "Every attempt that produced output, including one that declined partway through its response,
 * is billed separately at the rates of the model that ran it. The `usage.iterations` array is the
 * per-attempt record of what you're billed. The top-level `usage` counts describe only the attempt
 * that produced the returned message. Tokens from different models are never summed into one
 * field." https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback
 *
 * Two rules follow, and both matter for not double-counting:
 *
 * - Only `type: "message"` entries are added. The `fallback_message` entry *is* the serving
 *   attempt, and its tokens are already in the top-level usage that `calculateCost` just priced.
 * - Only entries with output are added: "An attempt that declined before producing any output is
 *   not billed: its tokens are reported on its `usage.iterations` entry but not charged."
 *
 * Token counts are deliberately left alone — the docs forbid summing across models and `Usage` has
 * no per-attempt shape — so this contributes to `usage.cost` only.
 */
function addEarlierAttemptCosts(
	output: AssistantMessage,
	model: Model<"anthropic-messages">,
	servingModel: Model<"anthropic-messages">,
	event: unknown,
): void {
	const iterations = (event as { usage?: { iterations?: AnthropicUsageIteration[] } })?.usage?.iterations;
	if (!Array.isArray(iterations) || iterations.length === 0) return;

	for (const iteration of iterations) {
		if (iteration.type !== "message") continue;
		if (!iteration.output_tokens) continue;

		// Price at the rates of the model that ran the attempt, which is not the serving model.
		const attemptCost =
			iteration.model === upstreamModelId(model)
				? model.cost
				: iteration.model === servingModel.id
					? servingModel.cost
					: model.compat?.allowedFallbackModels?.find(
							(fallback) => fallback.provider === model.provider && fallback.model === iteration.model,
						)?.cost;
		if (!attemptCost) continue;

		const attemptUsage: Usage = {
			input: iteration.input_tokens ?? 0,
			output: iteration.output_tokens,
			cacheRead: iteration.cache_read_input_tokens ?? 0,
			// `cacheWrite` stays the aggregate: `calculateCost` derives the 5-minute share by
			// subtracting `cacheWrite1h` from it, so setting this to the 5-minute count instead
			// would under-charge and adding the two together would double-charge. Without the 1h
			// split, an hour-long write bills at the 5-minute rate rather than 2x base input.
			cacheWrite: iteration.cache_creation_input_tokens ?? 0,
			cacheWrite1h: iteration.cache_creation?.ephemeral_1h_input_tokens ?? 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		calculateCost({ ...model, id: iteration.model ?? model.id, cost: attemptCost }, attemptUsage);

		output.usage.cost.input += attemptUsage.cost.input;
		output.usage.cost.output += attemptUsage.cost.output;
		output.usage.cost.cacheRead += attemptUsage.cost.cacheRead;
		output.usage.cost.cacheWrite += attemptUsage.cost.cacheWrite;
		output.usage.cost.total += attemptUsage.cost.total;
		output.usage.cost.totalFromProvider = false;
	}
}

function getAnthropicCompat(model: Model<"anthropic-messages">) {
	const isOpenRouter = model.provider === "openrouter" || model.baseUrl.includes("openrouter.ai");
	return {
		supportsEagerToolInputStreaming: model.compat?.supportsEagerToolInputStreaming ?? true,
		supportsLongCacheRetention: model.compat?.supportsLongCacheRetention ?? true,
		sendSessionAffinityHeaders: model.compat?.sendSessionAffinityHeaders ?? isOpenRouter,
		sessionAffinityFormat: model.compat?.sessionAffinityFormat ?? (isOpenRouter ? "openrouter" : undefined),
		supportsCacheControlOnTools: model.compat?.supportsCacheControlOnTools ?? true,
		supportsTemperature: model.compat?.supportsTemperature ?? true,
		allowEmptySignature: model.compat?.allowEmptySignature ?? false,
		supportsStrictTools: model.compat?.supportsStrictTools ?? false,
		supportsMidConvoSystemMessages: model.compat?.supportsMidConvoSystemMessages ?? false,
		supportsMidConvoToolChanges: model.compat?.supportsMidConvoToolChanges ?? false,
		// Gateways that drop unknown request fields would silently turn a `continue` into a request
		// without the earlier conversation, so the default is limited to Anthropic's own host.
		// Copilot's endpoint does not accept the threads beta.
		supportsMessageThreads: model.compat?.supportsMessageThreads ?? isAnthropicApiHost(model.baseUrl),
	};
}

/** Claude models that return user-facing progress in thinking blocks. */
function supportsThinkingDisplayUpdates(model: Model<"anthropic-messages">): boolean {
	return (
		isAnthropicApiHost(model.baseUrl) &&
		/^claude-(?:(?:opus|sonnet)-5[.-]5|fable-5(?:[.-][12])?|mythos-5[.-][12])(?:-\d{8})?$/.test(
			upstreamModelId(model),
		)
	);
}

/** Whether `baseUrl` is Anthropic's own API host, compared by parsed hostname (not a substring). */
function isAnthropicApiHost(baseUrl: string): boolean {
	try {
		return new URL(baseUrl).hostname === "api.anthropic.com";
	} catch {
		return false;
	}
}

/**
 * Message threads (`message-threads-2026-08-12` beta): the server keeps the conversation of a
 * thread, so a request can continue from the previous reply and send only the new messages.
 * Atomic still builds the full request; `prepareThreadRequest()` compares it with the previous
 * request of the session and sends only the new part when nothing earlier changed.
 */
type AnthropicRequestParams = MessageCreateParamsStreaming & { temperature?: number };
type ThreadedParams = AnthropicRequestParams;

interface ThreadEntry {
	/** Number of messages in the last full request as sent plus the converted reply. */
	prefixCount: number;
	/** `hashThreadPrefix()` of the request's settings and those messages. */
	prefixHash: string;
	/** Id of the reply to continue from. */
	replyId: string;
}

/** Per session: where the next request can continue, or "off" after the endpoint rejected threads. */
const threadState = new Map<string, ThreadEntry | "off">();
const MAX_THREAD_STATE_ENTRIES = 10_000;

/** Rejections of a `continue` that a new thread fixes: expired, raced, or a fixed setting changed. */
const NEW_THREAD_ERRORS: ReadonlySet<string> = new Set([
	"thread_not_found",
	"thread_already_continued",
	"thread_continue_in_flight",
	"thread_fingerprint_mismatch",
]);

/**
 * Sets a session's thread state, keeping at most `MAX_THREAD_STATE_ENTRIES` sessions.
 *
 * State is normally freed by `cleanupSessionResources(sessionId)` when a session ends. The cap
 * bounds memory for library users that never call it, for example a server passing a new
 * `sessionId` per conversation. Dropping the least recently updated session is cheap: its thread
 * has most likely expired on the server already, and otherwise its next request starts a new thread.
 */
function setThreadState(sessionId: string, value: ThreadEntry | "off"): void {
	// Re-insert so Map order stays oldest-first for the cap.
	threadState.delete(sessionId);
	threadState.set(sessionId, value);
	if (threadState.size > MAX_THREAD_STATE_ENTRIES) {
		const oldest = threadState.keys().next().value;
		if (oldest !== undefined) threadState.delete(oldest);
	}
}

registerSessionResourceCleanup((sessionId) => {
	if (sessionId) threadState.delete(sessionId);
	else threadState.clear();
});

/**
 * Hash of everything a `continue` builds on: the settings that must stay the same within a thread
 * and the messages the server already holds.
 *
 * - Settings, as sent: the endpoint (a thread exists on one endpoint only) and the fixed request
 *   fields. A `continue` omits `system` and `tools` and the server keeps the thread's own, so only
 *   this check can notice a change to them, including their cache markers. The server rejects
 *   changes to the other fields with `thread_fingerprint_mismatch`; checking them here saves that
 *   rejected request. Atomic also checks the fast-mode `speed`.
 * - Messages, normalized so messages that mean the same to the API hash the same.
 */
function hashThreadPrefix(
	model: Model<"anthropic-messages">,
	params: MessageCreateParamsStreaming,
	messages: readonly unknown[],
): string {
	const { system, tools, thinking, output_config, tool_choice, betas, fallbacks } = params;
	const settings = JSON.stringify([
		model.provider,
		model.baseUrl,
		params.model,
		normalizeThreadSystem(system),
		tools,
		thinking,
		output_config,
		tool_choice,
		betas,
		fallbacks,
		params.speed,
	]);
	const conversation = JSON.stringify(messages.map(normalizeThreadMessage));
	return shortHash(settings + conversation);
}

/** The identity blocks OAuth requests send before the system prompt. */
const oauthIdentityBlocks = new WeakSet<object>();

/**
 * OAuth requests send the identity block before the system prompt. Its breakpoint gives way when a request needs one
 * more breakpoint in its messages (see `fitCheckpointInBreakpointLimit()`); while the system prompt after it keeps the
 * same breakpoint, both prompts mean the same, so the thread continues either way.
 */
function normalizeThreadSystem(system: MessageCreateParamsStreaming["system"]): MessageCreateParamsStreaming["system"] {
	if (!Array.isArray(system) || system.length < 2) return system;
	const [identity, prompt] = system;
	if (!identity || !oauthIdentityBlocks.has(identity) || !prompt?.cache_control) return system;
	if (identity.cache_control && JSON.stringify(identity.cache_control) !== JSON.stringify(prompt.cache_control))
		return system;
	const { cache_control: _cacheControl, ...rest } = identity;
	return [rest, ...system.slice(1)];
}

/**
 * Normalizes one message so messages that mean the same to the API compare equal. Only message and
 * content-block fields are touched; tool inputs and every other value compare exactly as sent.
 *
 * - Cache markers don't change what a message means, but they move: Atomic puts one on the newest
 *   message, so the message that had it in the last request has none in this one.
 * - To attach that marker, the newest user message's string content is sent as one text block; the
 *   next request sends the same message as a string: "hi" vs [{ type: "text", text: "hi" }]. The
 *   same holds for a tool result's content.
 */
function normalizeThreadMessage(message: unknown): unknown {
	if (message === null || typeof message !== "object") return message;
	const { content, ...rest } = message as { content?: unknown };
	return { ...rest, content: normalizeThreadContent(content) };
}

function normalizeThreadContent(content: unknown): unknown {
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (!Array.isArray(content)) return content;
	return content.map((block: unknown) => {
		if (block === null || typeof block !== "object") return block;
		const { cache_control: _cacheControl, ...rest } = block as { cache_control?: unknown; type?: unknown };
		if (rest.type !== "tool_result") return rest;
		const toolResult = rest as { content?: unknown };
		return { ...toolResult, content: normalizeThreadContent(toolResult.content) };
	});
}

interface PreparedThreadRequest {
	sessionId: string;
	body: ThreadedParams;
}

function createThreadRequest(sessionId: string, params: MessageCreateParamsStreaming): PreparedThreadRequest {
	return { sessionId, body: { ...params, thread: { type: "create" } } };
}

function prepareThreadRequest(
	model: Model<"anthropic-messages">,
	sessionId: string,
	params: MessageCreateParamsStreaming,
): PreparedThreadRequest | undefined {
	const state = threadState.get(sessionId);
	if (state === "off") return undefined;
	if (
		state !== undefined &&
		params.messages.length > state.prefixCount &&
		hashThreadPrefix(model, params, params.messages.slice(0, state.prefixCount)) === state.prefixHash
	) {
		// Each reply can be continued once; deleting also keeps a concurrent request from trying.
		threadState.delete(sessionId);
		const { system: _system, tools: _tools, ...rest } = params;
		return {
			body: {
				...rest,
				messages: params.messages.slice(state.prefixCount),
				thread: { type: "continue", previous_message_id: state.replyId },
			},
			sessionId,
		};
	}
	return createThreadRequest(sessionId, params);
}

/** The `error_code` Anthropic puts in `error.details` of thread rejections. */
function getThreadErrorCode(error: InstanceType<typeof Anthropic.APIError>): string | undefined {
	const body = error.error as { error?: { details?: { error_code?: unknown } } } | undefined;
	const code = body?.error?.details?.error_code;
	return typeof code === "string" ? code : undefined;
}

/**
 * Sends a thread request. A rejection about the thread (never a started stream) is resent once in
 * full: as a new thread when the old one can't be continued, or without `thread` when the endpoint
 * can't use threads, which also turns threads off for the session. Other errors are passed on.
 * Returns the response and the thread request that produced it, if any.
 */
async function sendThreadRequest(
	thread: PreparedThreadRequest,
	params: MessageCreateParamsStreaming,
	send: (body: ThreadedParams) => Promise<Response>,
	output: AssistantMessage,
	signal: AbortSignal | undefined,
): Promise<{ response: Response; thread: PreparedThreadRequest | undefined }> {
	try {
		return { response: await send(thread.body), thread };
	} catch (error) {
		if (signal?.aborted || !(error instanceof Anthropic.APIError)) throw error;
		const errorCode = getThreadErrorCode(error);
		const startNewThread = errorCode !== undefined && NEW_THREAD_ERRORS.has(errorCode);
		// The endpoint can't use threads: it can't thread this request, or it doesn't know the
		// `thread` field and rejects it without a code ("thread: Extra inputs are not permitted"),
		// e.g. with an `anthropic-beta` header that lacks the threads beta.
		const threadsUnsupported =
			errorCode === "thread_unsupported_request" ||
			(errorCode === undefined && error.status === 400 && error.message.includes("thread"));
		// Any other error (prompt too long, unknown model, strict tool limits, ...) is not about the
		// thread, and resending would only fail again.
		if (!startNewThread && !threadsUnsupported) throw error;
		// Recorded before the resend, so a failed resend keeps it.
		appendAssistantMessageDiagnostic(output, {
			type: "anthropic_thread_fallback",
			timestamp: Date.now(),
			error: { message: error.message },
			details: { reason: errorCode ?? String(error.status) },
		});
		if (startNewThread) {
			const created = createThreadRequest(thread.sessionId, params);
			return { response: await send(created.body), thread: created };
		}
		// With the threads beta, a request without `thread` is a normal request.
		const response = await send(params);
		setThreadState(thread.sessionId, "off");
		return { response, thread: undefined };
	}
}

/**
 * Records where the session's next request can continue: after `output`, the clean reply to the
 * thread request `thread`, whose full request was `params`.
 */
function recordThreadReply(
	model: Model<"anthropic-messages">,
	thread: PreparedThreadRequest,
	params: MessageCreateParamsStreaming,
	output: AssistantMessage,
	isOAuth: boolean,
	allowEmptySignature: boolean,
): void {
	// `responseModel` is set only when another model answered (server-side fallback); the server
	// does not store those replies, so they cannot be continued.
	if (output.responseId === undefined || output.responseModel !== undefined) return;
	// Convert the reply like the next request will, keeping only the assistant message
	// (transformMessages adds placeholder results for trailing tool calls).
	const reply = convertMessages(
		transformMessages([output], model, normalizeToolCallId),
		isOAuth,
		undefined,
		allowEmptySignature,
	).messages.filter((message) => message.role === "assistant");
	const prefix = [...params.messages, ...reply];
	setThreadState(thread.sessionId, {
		prefixCount: prefix.length,
		prefixHash: hashThreadPrefix(model, params, prefix),
		replyId: output.responseId,
	});
}

export interface AnthropicOptions extends StreamOptions {
	/**
	 * Enable extended thinking.
	 * For adaptive thinking models: the model decides when/how much to think.
	 * For older models: uses budget-based thinking with thinkingBudgetTokens.
	 * Default: undefined (thinking is omitted unless `streamSimple()` maps
	 * a simple reasoning level to this option, or callers set it explicitly).
	 */
	thinkingEnabled?: boolean;
	/**
	 * Token budget for extended thinking (older models only).
	 * Ignored for adaptive thinking models.
	 * Default: 1024 when `thinkingEnabled` is true and no budget is provided.
	 */
	thinkingBudgetTokens?: number;
	/**
	 * Effort level for adaptive thinking models.
	 * Controls how much thinking Claude allocates:
	 * - "max": Always thinks with no constraints (Opus 4.6 only)
	 * - "xhigh": Highest reasoning level (Opus 4.7+, Fable 5)
	 * - "high": Always thinks, deep reasoning
	 * - "medium": Moderate thinking, may skip for simple queries
	 * - "low": Minimal thinking, skips for simple tasks
	 * Ignored for older models.
	 * Default: omitted unless `streamSimple()` maps a simple reasoning
	 * level to this option.
	 */
	effort?: AnthropicEffort;
	/**
	 * Controls how thinking content is returned in API responses.
	 * - "summarized": Thinking blocks contain summarized thinking text.
	 * - "updates": Visible progress updates are returned as text; private reasoning is empty
	 *   but keeps its signature. Supported by newer Claude models on Anthropic's own API.
	 * - "omitted": Thinking blocks return an empty thinking field; the encrypted
	 *   signature still travels back for multi-turn continuity. Use for faster
	 *   time-to-first-text-token when your UI does not surface thinking.
	 *
	 * Default: "updates" on supported models through Atomic's Anthropic client;
	 * otherwise "summarized" when thinking is enabled.
	 */
	thinkingDisplay?: AnthropicThinkingDisplay;
	/**
	 * Whether to request the interleaved thinking beta header for non-adaptive
	 * thinking models. Adaptive thinking models have interleaved thinking built in,
	 * so the header is skipped for them regardless of this setting.
	 * Default: true.
	 */
	interleavedThinking?: boolean;
	/**
	 * Anthropic tool choice behavior. String values map to Anthropic's built-in
	 * choices; `{ type: "tool", name }` forces a specific tool.
	 * Default: omitted (Anthropic default behavior, currently equivalent to auto).
	 */
	toolChoice?: "auto" | "any" | "none" | { type: "tool"; name: string };
	/**
	 * Pre-built Anthropic client instance. When provided, skips internal client
	 * construction entirely. Use this to inject alternative SDK clients such as
	 * `AnthropicVertex` that shares the same messaging API.
	 */
	client?: Anthropic;
}

function mergeHeaders(...headerSources: (ProviderHeaders | undefined)[]): ProviderHeaders {
	const merged: ProviderHeaders = {};
	for (const headers of headerSources) {
		if (headers) {
			Object.assign(merged, headers);
		}
	}
	return merged;
}

function hasHeader(headers: ProviderHeaders | undefined, name: string): boolean {
	if (!headers) return false;
	const expected = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === expected && value !== null && value.trim().length > 0) return true;
	}
	return false;
}

function hasExplicitHeader(sources: readonly unknown[], name: string): boolean {
	const expected = name.toLowerCase();
	let explicit: string | null | undefined;
	for (const source of sources) {
		if (!source) continue;
		if (source instanceof Headers) {
			const value = source.get(expected);
			if (value !== null) explicit = value;
			continue;
		}
		if (Array.isArray(source)) {
			for (const entry of source) {
				if (Array.isArray(entry) && typeof entry[0] === "string" && entry[0].toLowerCase() === expected) {
					const val = entry[1];
					if (val === null || typeof val === "string") explicit = val;
				}
			}
			continue;
		}
		if (typeof source === "object") {
			const nullable = source as { values?: unknown; nulls?: unknown };
			if (nullable.values instanceof Headers && nullable.nulls instanceof Set) {
				if (nullable.nulls.has(expected)) {
					explicit = null;
				} else {
					const value = nullable.values.get(expected);
					if (value !== null) explicit = value;
				}
				continue;
			}
			for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
				if (key.toLowerCase() !== expected) continue;
				if (value === null || typeof value === "string") explicit = value;
				else if (Array.isArray(value)) {
					const last = value.findLast((item) => item === null || typeof item === "string");
					if (last === null || typeof last === "string") explicit = last;
				}
			}
		}
	}
	return explicit === null || (typeof explicit === "string" && explicit.trim().length > 0);
}

function hasRequestAuth(apiKey: string | undefined, headers: ProviderHeaders | undefined): boolean {
	return (
		!!apiKey ||
		hasHeader(headers, "authorization") ||
		hasHeader(headers, "x-api-key") ||
		hasHeader(headers, "cf-aig-authorization")
	);
}

function assertRequestAuth(provider: string, apiKey: string | undefined, headers: ProviderHeaders | undefined): void {
	if (!hasRequestAuth(apiKey, headers)) throw new Error(`No API key for provider: ${provider}`);
}

/**
 * Anthropic SDK client that never runs the SDK's own credential chain
 * (ANTHROPIC_PROFILE config files, federation env vars). Without this, every
 * client built with `apiKey: null, authToken: null` for header-owned auth would
 * also resolve and exchange SDK credentials behind Atomic's auth resolver.
 */
class AtomicAnthropic extends Anthropic {
	private readonly admission: ReturnType<typeof getFetchAdmission>;

	constructor(options: ClientOptions) {
		const admission = getFetchAdmission(options.fetch);
		const tokenAdmission: Middleware = async (request, next, context) => {
			if (!context.options) await admission?.beforeRequest(request.signal ?? undefined);
			return next(request);
		};
		super({
			// Keep SDK tracing, trace-header propagation, and ambient OTEL env reading off unless explicitly enabled.
			openTelemetry: { propagation: false, traces: false },
			...options,
			// Only this client's own requests can be refused a certificate (#6114).
			fetch: transportFetch(admission?.fetch ?? options.fetch, true),
			middleware: admission ? [tokenAdmission, ...(options.middleware ?? [])] : options.middleware,
		});
		this.admission = admission;
	}

	protected override async apiKeyAuth(
		opts: Parameters<Anthropic["apiKeyAuth"]>[0],
	): ReturnType<Anthropic["apiKeyAuth"]> {
		if (this.apiKey == null) return undefined;
		const headers = await super.apiKeyAuth(opts);
		if (!headers) return headers;
		// Preserve x-api-key for plain API keys so Anthropic-compatible gateways that require x-api-key keep working.
		headers.values.delete("authorization");
		headers.values.set("x-api-key", this.apiKey);
		return headers;
	}

	protected override authHeaders(...args: Parameters<Anthropic["authHeaders"]>): ReturnType<Anthropic["authHeaders"]> {
		const result = super.authHeaders(...args);
		const signal = args[0].signal;
		return signal ? raceWithAbortSignal(result, signal) : result;
	}

	protected override async prepareRequest(...args: Parameters<Anthropic["prepareRequest"]>): Promise<void> {
		await super.prepareRequest(...args);
		await this.admission?.beforeRequest(args[0].signal ?? undefined);
	}
	protected override _shouldResolveDefaultCredentials(): boolean {
		return false;
	}
}

type AnthropicFederationConfig = NonNullable<ClientOptions["config"]>;

/**
 * Workload identity federation config from the ANTHROPIC_* variables the
 * Anthropic SDK documents; the SDK performs the token exchange and refresh.
 * Only for the anthropic provider, since the exchange is an Anthropic API
 * endpoint, and only when no key or auth header was resolved.
 */
function getAnthropicFederation(
	model: Model<"anthropic-messages">,
	apiKey: string | undefined,
	headers: ProviderHeaders | undefined,
	env: ProviderEnv | undefined,
): AnthropicFederationConfig | undefined {
	if (model.provider !== "anthropic" || hasRequestAuth(apiKey, headers)) return undefined;
	const federationRuleId = getProviderEnvValue(ANTHROPIC_FEDERATION_RULE_ID_ENV, env);
	const organizationId = getProviderEnvValue(ANTHROPIC_ORGANIZATION_ID_ENV, env);
	const identityTokenFile = getProviderEnvValue(ANTHROPIC_IDENTITY_TOKEN_FILE_ENV, env);
	if (!federationRuleId || !organizationId || !identityTokenFile) return undefined;
	return {
		organization_id: organizationId,
		workspace_id: getProviderEnvValue(ANTHROPIC_WORKSPACE_ID_ENV, env),
		authentication: {
			type: "oidc_federation",
			federation_rule_id: federationRuleId,
			service_account_id: getProviderEnvValue(ANTHROPIC_SERVICE_ACCOUNT_ID_ENV, env),
			identity_token: { source: "file", path: identityTokenFile },
		},
	};
}

/**
 * The SDK caches the federated access token per client, but a client is created
 * per request. Keep one client for the current federation config and fetch, and
 * clone it per request with `withOptions()`, which shares the token cache.
 */
let federationClient: { key: string; fetch: typeof globalThis.fetch | undefined; client: Anthropic } | undefined;

const ANTHROPIC_MESSAGE_EVENTS: ReadonlySet<string> = new Set([
	"message_start",
	"message_delta",
	"message_stop",
	"content_block_start",
	"content_block_delta",
	"content_block_stop",
]);

/** The `ping` events Anthropic's streaming API sends to keep a quiet connection alive: activity, not message events. */
interface AnthropicPing {
	readonly type: "ping";
}

const ANTHROPIC_PING: AnthropicPing = { type: "ping" };

function isAnthropicPing(event: RawMessageStreamEvent | AnthropicPing): event is AnthropicPing {
	return event.type === "ping";
}

async function* iterateSseMessages(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
): AsyncGenerator<ServerSentEvent> {
	const reader = body.getReader();
	const decoder = new ServerSentEventDecoder();
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		while (true) {
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}

			const { value, done } = await reader.read();
			if (done) {
				break;
			}

			yield* decoder.decode(value);
		}

		yield* decoder.end();
	} finally {
		signal?.removeEventListener("abort", onAbort);
		try {
			await reader.cancel();
		} catch {}
		reader.releaseLock();
	}
}

function parseStreamedErrorBody(data: string): NonNullable<unknown> {
	try {
		return JSON.parse(data) ?? data;
	} catch {
		return data;
	}
}

function streamedErrorType(body: NonNullable<unknown>): ErrorType | undefined {
	const error = (body as { error?: unknown }).error;
	const type = typeof error === "object" && error !== null ? (error as { type?: unknown }).type : undefined;
	return typeof type === "string" ? (type as ErrorType) : undefined;
}

async function* iterateAnthropicEvents(
	response: Response,
	signal?: AbortSignal,
): AsyncGenerator<RawMessageStreamEvent | AnthropicPing> {
	if (!response.body) {
		throw new Error("Attempted to iterate over an Anthropic response with no body");
	}

	let sawMessageStart = false;
	let sawMessageEnd = false;

	for await (const sse of iterateSseMessages(response.body, signal)) {
		if (sse.event === "error") {
			const body = parseStreamedErrorBody(sse.data);
			const error = new Anthropic.APIError(undefined, body, sse.data, response.headers, streamedErrorType(body));
			error.message = sse.data;
			throw error;
		}

		if (sse.event === "ping") {
			yield ANTHROPIC_PING;
			continue;
		}

		if (!ANTHROPIC_MESSAGE_EVENTS.has(sse.event ?? "")) {
			continue;
		}

		try {
			const event = parseJsonWithRepair<RawMessageStreamEvent>(sse.data);
			if (event.type === "message_start") {
				sawMessageStart = true;
			} else if (event.type === "message_stop") {
				sawMessageEnd = true;
			}
			yield event;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(
				`Could not parse Anthropic SSE event ${sse.event}: ${message}; data=${sse.data}; raw=${sse.raw.join("\\n")}`,
			);
		}
	}

	if (sawMessageStart && !sawMessageEnd) {
		throw new Error("Anthropic stream ended before message_stop");
	}
}

export const stream: StreamFunction<"anthropic-messages", AnthropicOptions> = (
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options?: AnthropicOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	const compat = getAnthropicCompat(model);
	const copilotContext =
		model.provider === "github-copilot"
			? resolveRequestTranscript(context, compat.supportsMidConvoSystemMessages)
			: context;
	const currentTools = getCurrentTools(context.messages);

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api as Api,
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

		const streamDeadline = createStreamDeadline(options?.streamDeadlineMs, options?.signal, stream);
		options = withBoundedProviderHooks(options, streamDeadline);
		const streamAttempt = new GitHubCopilotStreamAttempt();

		let inputTransformations: AnthropicInputTransformation[] | undefined;

		try {
			const thinkingOffFallback = getAnthropicThinkingOffFallback(model, options);
			if (thinkingOffFallback) {
				appendThinkingOffFallbackDiagnostic(output, thinkingOffFallback.level, thinkingOffFallback.effort);
			}
			const retryTransport = options?.client ? undefined : ProviderRetryTransport.for(options);
			let client: Anthropic;
			let isOAuth: boolean;
			let usageModel = model;
			let servedSpeed = requestedSpeed(model);
			const cacheRetention = resolveCacheRetention(options?.cacheRetention, options?.env);
			const cacheSessionId = cacheRetention === "none" ? undefined : options?.sessionId;
			// Session whose requests may use message threads; undefined when threads don't apply. A
			// caller-supplied client carries its own `anthropic-beta` header, which Atomic cannot extend
			// with the threads beta, so it never uses threads. Sessions where the endpoint rejected threads
			// ("off") still send the threads beta, which the resend that turned them off was accepted
			// with; `prepareThreadRequest()` just sends no `thread`.
			const threadSessionId = compat.supportsMessageThreads && !options?.client ? cacheSessionId : undefined;

			if (options?.client) {
				client = options.client;
				isOAuth = false;
			} else {
				const apiKey = options?.apiKey;
				const federation = getAnthropicFederation(model, apiKey, options?.headers, options?.env);
				if (!federation) assertRequestAuth(model.provider, apiKey, options?.headers);

				let copilotDynamicHeaders: Record<string, string> | undefined;
				if (model.provider === "github-copilot") {
					const hasImages = hasCopilotVisionInput(copilotContext.messages);
					copilotDynamicHeaders = preserveCopilotIntegrationHeader(
						model.headers,
						buildCopilotDynamicHeaders({
							messages: copilotContext.messages,
							hasImages,
							apiKey,
						}),
					);
				}

				const created = createClient(
					model,
					apiKey,
					model.reasoning && options?.thinkingEnabled === true && (options.interleavedThinking ?? true),
					shouldUseFineGrainedToolStreamingBeta(model, context),
					shouldUseServerSideFallbackBeta(model),
					options?.headers,
					options?.fetch,
					copilotDynamicHeaders,
					cacheSessionId,
					compat.supportsMidConvoToolChanges &&
						compat.supportsMidConvoSystemMessages &&
						(getInitialSystemMessage(context.messages)?.toolsAdded?.length ?? 0) > 0,
					federation,
					options?.identity,
					threadSessionId !== undefined,
					retryTransport,
				);
				client = created.client;
				isOAuth = created.isOAuthToken;
			}
			const clientDefaultHeaders = (client as { _options?: { defaultHeaders?: unknown } })._options?.defaultHeaders;
			const hasExplicitAnthropicVersion = hasExplicitHeader(
				options?.client ? [clientDefaultHeaders] : [clientDefaultHeaders, model.headers, options?.headers],
				"anthropic-version",
			);
			const requestOptions = {
				...sdkTimerBackstop(options?.timeoutMs),
				signal: streamDeadline.signal,
				maxRetries: 0,
			};
			let serializedBody: Middleware | undefined;
			const send = (body: ThreadedParams) =>
				retryProviderRequest(
					() => {
						streamAttempt.begin();
						// API version 2026-10-21 rejects sampling parameters (temperature/top_p/top_k) with 400.
						// Requests that send one keep 2023-06-01 unless the caller pinned anthropic-version.
						const sampling = body as { temperature?: unknown; top_p?: unknown; top_k?: unknown };
						const hasSamplingParam =
							sampling.temperature !== undefined || sampling.top_p !== undefined || sampling.top_k !== undefined;
						const versionHeaders =
							hasSamplingParam && !hasExplicitAnthropicVersion
								? { "anthropic-version": "2023-06-01" }
								: undefined;
						const transport = {
							...requestOptions,
							...(versionHeaders ? { headers: versionHeaders } : {}),
							...(serializedBody ? { middleware: [serializedBody] } : {}),
						};
						serializedBody = undefined;
						return client.beta.messages.create({ ...body, stream: true }, transport).asResponse();
					},
					{
						maxRetries: options?.maxRetries,
						maxRetryDelayMs: options?.maxRetryDelayMs,
						retryDeadline: options?.retryDeadline,
						signal: streamDeadline.signal,
					},
					retryTransport,
				);
			let disablePreferredStrictTools = strictToolLimitsExceeded(options?.sessionId, context.messages);
			let response: Response;
			let params: AnthropicRequestParams;
			// The thread request that produced the response; undefined when no `thread` was sent.
			let thread: PreparedThreadRequest | undefined;
			for (;;) {
				streamDeadline.signal?.throwIfAborted();
				const built = buildParams(model, context, isOAuth, options, {
					disablePreferredStrictTools,
					messageThreads: threadSessionId !== undefined,
				});
				if (built.providerThinkingLevel) output.providerThinkingLevel = built.providerThinkingLevel;
				params = built.params;
				if (params.thinking?.type === "enabled") output.thinkingBudgetTokens = params.thinking.budget_tokens;
				const nextParams = await options?.onPayload?.(params, model);
				serializedBody = takeAnthropicSerializedBody(params);
				if (nextParams !== undefined) params = nextParams as AnthropicRequestParams;
				assertPayloadPreservesFastRoute(model, params);
				const prepared =
					threadSessionId !== undefined && options?.disableContinuation !== true
						? prepareThreadRequest(model, threadSessionId, params)
						: undefined;
				try {
					const sent = prepared
						? await sendThreadRequest(prepared, params, send, output, streamDeadline.signal)
						: { response: await send(params), thread: undefined };
					response = sent.response;
					thread = sent.thread;
					break;
				} catch (error) {
					if (
						streamDeadline.signal?.aborted ||
						disablePreferredStrictTools ||
						!built.hasPreferredStrictTools ||
						!(error instanceof Anthropic.APIError) ||
						error.status !== 400 ||
						error.type !== "invalid_request_error" ||
						!isStrictToolLimitErrorMessage(error.message)
					)
						throw error;
					disablePreferredStrictTools = true;
					markStrictToolLimitsExceeded(options?.sessionId);
					appendAssistantMessageDiagnostic(output, {
						type: "anthropic_strict_tools_fallback",
						timestamp: Date.now(),
						error: { message: error.message },
						details: { reason: "strict_tool_limits_exceeded" },
					});
				}
			}
			if (disablePreferredStrictTools) output.strictToolsDisabled = true;
			await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
			stream.push({ type: "start", partial: output });
			streamAttempt.respond(response.headers);

			// Classify only when the request actually asked for progress without reasoning summaries.
			const displayUpdates =
				(params.thinking as { display?: AnthropicThinkingDisplay } | undefined)?.display === "updates";
			// Stream state per Anthropic block index, kept off the content blocks so it never reaches partials.
			const openBlocks = new Map<number, { contentIndex: number; arguments?: ToolCallArgumentsStream }>();
			const openBlock = (anthropicIndex: number) => {
				const open = openBlocks.get(anthropicIndex);
				return open === undefined ? undefined : { ...open, block: output.content[open.contentIndex]! };
			};

			for await (const event of streamAttempt.observe(
				streamDeadline.wrap(iterateAnthropicEvents(response, streamDeadline.signal), isAnthropicPing),
			)) {
				await options?.onProviderStreamEvent?.(event, model);
				if (event.type === "message_start") {
					output.responseId = event.message.id;
					const responseModel = event.message.model;
					if (responseModel !== upstreamModelId(model)) output.responseModel = responseModel;
					const fallbackCost =
						responseModel === upstreamModelId(model)
							? undefined
							: model.compat?.allowedFallbackModels?.find(
									(fallback) => fallback.provider === model.provider && fallback.model === responseModel,
								)?.cost;
					usageModel = fallbackCost ? { ...model, id: responseModel, cost: fallbackCost } : model;
					// Capture initial token usage from message_start event
					// This ensures we have input token counts even if the stream is aborted early
					output.usage.input = event.message.usage.input_tokens || 0;
					output.usage.output = event.message.usage.output_tokens || 0;
					output.usage.cacheRead = event.message.usage.cache_read_input_tokens || 0;
					output.usage.cacheWrite = event.message.usage.cache_creation_input_tokens || 0;
					output.usage.cacheWrite1h = event.message.usage.cache_creation?.ephemeral_1h_input_tokens || 0;
					// Anthropic doesn't provide total_tokens, compute from components
					output.usage.totalTokens =
						output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
					calculateCost(usageModel, output.usage);
					servedSpeed = reportedSpeed(event.message.usage) ?? servedSpeed;
					if (servedSpeed === "fast") applyFastModePricing(output.usage);
					inputTransformations = getInputTransformations(event.message) ?? inputTransformations;
				} else if (event.type === "content_block_start") {
					if (event.content_block.type === "text") {
						output.content.push({ type: "text", text: event.content_block.text ?? "" });
						openBlocks.set(event.index, { contentIndex: output.content.length - 1 });
						stream.push({ type: "text_start", contentIndex: output.content.length - 1, partial: output });
					} else if (event.content_block.type === "thinking") {
						const thinking = event.content_block.thinking ?? "";
						const signature = event.content_block.signature ?? "";
						const index = output.content.length;
						openBlocks.set(event.index, { contentIndex: index });
						if (displayUpdates && thinking) {
							output.content.push({ type: "text", text: thinking, anthropicProgressSignature: signature });
							stream.push({ type: "text_start", contentIndex: index, partial: output });
						} else {
							output.content.push({ type: "thinking", thinking, thinkingSignature: signature });
							// An empty start under `updates` may later receive progress text. Wait before
							// publishing its type, while reserving its position and collecting its signature.
							if (!displayUpdates) stream.push({ type: "thinking_start", contentIndex: index, partial: output });
						}
					} else if (event.content_block.type === "redacted_thinking") {
						output.content.push({
							type: "thinking",
							thinking: "[Reasoning redacted]",
							thinkingSignature: event.content_block.data,
							redacted: true,
						});
						openBlocks.set(event.index, { contentIndex: output.content.length - 1 });
						stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
					} else if (event.content_block.type === "tool_use") {
						output.content.push({
							type: "toolCall",
							id: event.content_block.id,
							name: isOAuth
								? fromClaudeCodeName(event.content_block.name, currentTools)
								: event.content_block.name,
							arguments: (event.content_block.input as Record<string, any>) ?? {},
						});
						openBlocks.set(event.index, {
							contentIndex: output.content.length - 1,
							arguments: new ToolCallArgumentsStream(),
						});
						stream.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
					} else if ((event.content_block as { type?: string }).type === "fallback") {
						// Server-side fallback boundary: "the `fallback` block (an ordinary
						// `content_block_start` and `content_block_stop` pair with no deltas) marks the
						// boundary", and clients must "Keep it exactly where it appeared. The API uses
						// its position to validate the thinking blocks around it".
						// https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback
						//
						// The SDK types lag this block, so read it through a narrow cast.
						const fallbackBlock = event.content_block as unknown as {
							from?: { model?: string };
							to?: { model?: string };
						};
						const toModel = fallbackBlock.to?.model;
						output.content.push({
							type: "fallback",
							fromModel: fallbackBlock.from?.model ?? output.model,
							toModel: toModel ?? output.model,
						});
						// `message_start` named the requested model, so on a mid-output fallback the
						// serving model is only knowable here. Re-derive pricing the same way the
						// `message_start` branch does, so the returned message is costed at the rates
						// of the model that actually produced it.
						if (toModel && toModel !== output.model) {
							output.model = toModel;
							const fallbackCost = model.compat?.allowedFallbackModels?.find(
								(fallback) => fallback.provider === model.provider && fallback.model === toModel,
							)?.cost;
							usageModel = fallbackCost ? { ...model, id: toModel, cost: fallbackCost } : model;
						}
					}
				} else if (event.type === "content_block_delta") {
					const open = openBlock(event.index);
					if (event.delta.type === "text_delta") {
						if (open?.block.type === "text" && open.block.anthropicProgressSignature === undefined) {
							open.block.text += event.delta.text;
							stream.push({
								type: "text_delta",
								contentIndex: open.contentIndex,
								delta: event.delta.text,
								partial: output,
							});
						}
					} else if (event.delta.type === "thinking_delta" && open) {
						const { block, contentIndex } = open;
						const delta = event.delta.thinking;
						if (block.type === "thinking" && !block.redacted) {
							if (!displayUpdates) {
								block.thinking += delta;
								stream.push({ type: "thinking_delta", contentIndex, delta, partial: output });
							} else if (delta) {
								const progress: TextContent = {
									type: "text",
									text: "",
									anthropicProgressSignature: block.thinkingSignature ?? "",
								};
								output.content[contentIndex] = progress;
								stream.push({ type: "text_start", contentIndex, partial: output });
								progress.text = delta;
								stream.push({ type: "text_delta", contentIndex, delta, partial: output });
							}
						} else if (block.type === "text" && block.anthropicProgressSignature !== undefined) {
							block.text += delta;
							stream.push({ type: "text_delta", contentIndex, delta, partial: output });
						}
					} else if (event.delta.type === "input_json_delta") {
						if (open?.block.type === "toolCall" && open.arguments !== undefined) {
							open.block.arguments = open.arguments.append(event.delta.partial_json);
							stream.push({
								type: "toolcall_delta",
								contentIndex: open.contentIndex,
								delta: event.delta.partial_json,
								partial: output,
							});
						}
					} else if (event.delta.type === "signature_delta") {
						if (open?.block.type === "thinking" && !open.block.redacted) {
							open.block.thinkingSignature = (open.block.thinkingSignature ?? "") + event.delta.signature;
						} else if (open?.block.type === "text" && open.block.anthropicProgressSignature !== undefined) {
							open.block.anthropicProgressSignature += event.delta.signature;
						}
					}
				} else if (event.type === "content_block_stop") {
					const open = openBlock(event.index);
					openBlocks.delete(event.index);
					if (open) {
						const { block, contentIndex: index } = open;
						if (block.type === "text") {
							stream.push({
								type: "text_end",
								contentIndex: index,
								content: block.text,
								partial: output,
							});
						} else if (block.type === "thinking") {
							if (displayUpdates && !block.redacted) {
								stream.push({ type: "thinking_start", contentIndex: index, partial: output });
							}
							stream.push({
								type: "thinking_end",
								contentIndex: index,
								content: block.thinking,
								partial: output,
							});
						} else if (block.type === "toolCall" && open.arguments !== undefined) {
							// Input sent complete in content_block_start has no deltas; keep it.
							if (open.arguments.text !== "") {
								Object.assign(block, open.arguments.finish());
							}
							stream.push({
								type: "toolcall_end",
								contentIndex: index,
								toolCall: block,
								partial: output,
							});
						}
					}
				} else if (event.type === "message_delta") {
					if (event.delta.stop_reason) {
						output.rawStopReason = event.delta.stop_reason;
						const stopReasonResult = mapStopReason(event.delta.stop_reason, event.delta.stop_details);
						output.stopReason = stopReasonResult.stopReason;
						if (stopReasonResult.errorMessage) {
							output.errorMessage = stopReasonResult.errorMessage;
						}
					}
					// Only update usage fields if present (not null).
					// Preserves input_tokens from message_start when proxies omit it in message_delta.
					if (event.usage) {
						if (event.usage.input_tokens != null) {
							output.usage.input = event.usage.input_tokens;
						}
						if (event.usage.output_tokens != null) {
							output.usage.output = event.usage.output_tokens;
						}
						if (event.usage.cache_read_input_tokens != null) {
							output.usage.cacheRead = event.usage.cache_read_input_tokens;
						}
						if (event.usage.cache_creation_input_tokens != null) {
							output.usage.cacheWrite = event.usage.cache_creation_input_tokens;
						}
						// Anthropic reports reasoning tokens in `output_tokens_details.thinking_tokens` on the
						// final message_delta usage (a subset of output_tokens). SDK 0.91.1 omits the field from
						// its Usage type, so read it through a narrow cast. Verified against the live API.
						const thinkingTokens = (event.usage as { output_tokens_details?: { thinking_tokens?: number } })
							.output_tokens_details?.thinking_tokens;
						// Vercel AI Gateway includes the TTL breakdown in deltas, though the SDK only types it on message_start.
						const cacheCreation = (
							event.usage as typeof event.usage & { cache_creation?: { ephemeral_1h_input_tokens?: number } }
						).cache_creation;
						if (cacheCreation?.ephemeral_1h_input_tokens != null) {
							output.usage.cacheWrite1h = cacheCreation.ephemeral_1h_input_tokens;
						}
						if (thinkingTokens != null) {
							output.usage.reasoning = thinkingTokens;
						}
					}
					// Anthropic doesn't provide total_tokens, compute from components
					output.usage.totalTokens =
						output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
					calculateCost(usageModel, output.usage);
					servedSpeed = reportedSpeed(event.usage) ?? servedSpeed;
					if (servedSpeed === "fast") applyFastModePricing(output.usage);
					// A non-empty final fallback report supersedes the request-start report with
					// the serving model's transformations. An empty report must not erase drops
					// already reported at message_start.
					const servingTransformations = getInputTransformations(event);
					if (servingTransformations && servingTransformations.length > 0) {
						inputTransformations = servingTransformations;
					}
					addEarlierAttemptCosts(output, model, usageModel, event);
					if (isOpenRouterModel(model) && event.usage) {
						// OpenRouter adds billing fields to streamed message_delta usage at runtime,
						// although its OpenAPI schema and the Anthropic SDK do not type those fields.
						applyOpenRouterReportedCost(
							output.usage,
							event.usage as typeof event.usage & OpenRouterUsageAccounting,
						);
					}
				}
			}

			if (inputTransformations) recordInputTransformations(output, inputTransformations);
			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "pending") {
				throw new Error("Anthropic stream ended without a stop reason");
			}
			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw new Error(output.errorMessage || "An unknown error occurred");
			}
			if (thread) recordThreadReply(model, thread, params, output, isOAuth, compat.allowEmptySignature);

			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			if (
				inputTransformations &&
				!output.diagnostics?.some((diagnostic) => diagnostic.type === "anthropic_input_transformations")
			) {
				recordInputTransformations(output, inputTransformations);
			}
			output.stopReason = options?.signal?.aborted || error instanceof RetryDeadlineError ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? withCauseDetail(error) : JSON.stringify(error);
			appendProviderResponseFailureDiagnostic(output, error);
			recordTlsCertificateRefusal(output, error);
			recordStreamDeadlineFailure(output, streamDeadline, error);
			output.retryAfterMs = error instanceof Error ? getProviderRetryAfterMs(error) : undefined;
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
 * Map ThinkingLevel to Anthropic effort levels for adaptive thinking.
 * Note: effort "max" is available on all adaptive-thinking Claude models, while native
 * "xhigh" is available on Opus 4.7, Opus 4.8, Opus 5, Sonnet 5, Fable 5, and Fable 5.1 —
 * the models the generator merges an `xhigh` mapping onto.
 */
function mapThinkingLevelToEffort(
	model: Model<"anthropic-messages">,
	level: SimpleStreamOptions["reasoning"],
): AnthropicEffort {
	const mapped = level ? model.thinkingLevelMap?.[level] : undefined;
	if (typeof mapped === "string") return mapped as AnthropicEffort;

	switch (level) {
		case "minimal":
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "high":
			return "high";
		default:
			return "high";
	}
}

interface AnthropicThinkingOffFallback {
	level: ThinkingLevel;
	effort: AnthropicEffort;
}

/**
 * Thinking `off` on an adaptive model that cannot disable thinking runs at the model's lowest effort.
 * Sending no effort would leave the API's default, which is `high`.
 */
function getAnthropicThinkingOffFallback(
	model: Model<"anthropic-messages">,
	options: AnthropicOptions | undefined,
): AnthropicThinkingOffFallback | undefined {
	if (options?.thinkingEnabled !== false) return undefined;
	if (model.compat?.forceAdaptiveThinking !== true && !supportsMidConvoEffort(model)) return undefined;
	const level = getThinkingOffFallbackLevel(model);
	return level === undefined ? undefined : { level, effort: mapThinkingLevelToEffort(model, level) };
}

export const streamSimple: StreamFunction<"anthropic-messages", SimpleStreamOptions> = (
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	if (!getAnthropicFederation(model, options?.apiKey, options?.headers, options?.env)) {
		assertRequestAuth(model.provider, options?.apiKey, options?.headers);
	}

	const base = {
		...buildBaseOptions(model, context, options, options?.apiKey),
		toolChoice: options?.toolChoice,
		thinkingDisplay: supportsThinkingDisplayUpdates(model) ? options?.anthropicThinkingDisplay : undefined,
	} satisfies AnthropicOptions;
	if (!options?.reasoning) {
		return stream(model, context, {
			...base,
			thinkingEnabled: false,
		} satisfies AnthropicOptions);
	}

	// For models with adaptive thinking: use an effort level.
	// For older models: use budget-based thinking.
	if (model.compat?.forceAdaptiveThinking === true) {
		const effort = mapThinkingLevelToEffort(model, options.reasoning);
		return stream(model, context, {
			...base,
			thinkingEnabled: true,
			effort,
		} satisfies AnthropicOptions);
	}

	// Undefined means the caller did not request an output cap; let the helper use the model cap.
	// Do not coerce to 0 here, or the thinking budget would become the entire max_tokens value.
	const adjusted = adjustMaxTokensForThinking(
		base.maxTokens,
		model.maxTokens,
		options.reasoning,
		options.thinkingBudgets,
	);

	const fitted = fitThinkingBudget(model, context, adjusted.maxTokens, adjusted.thinkingBudget);
	// Too close to the context window for the smallest budget: Anthropic rejects a budget at or above max_tokens.
	if (!fitted) return stream(model, context, { ...base, thinkingEnabled: false } satisfies AnthropicOptions);

	return stream(model, context, {
		...base,
		maxTokens: fitted.maxTokens,
		thinkingEnabled: true,
		thinkingBudgetTokens: fitted.thinkingBudget,
	} satisfies AnthropicOptions);
};

function isOAuthToken(apiKey: string): boolean {
	return apiKey.includes("sk-ant-oat");
}

function createClient(
	model: Model<"anthropic-messages">,
	apiKey: string | undefined,
	interleavedThinking: boolean,
	useFineGrainedToolStreamingBeta: boolean,
	useServerSideFallbackBeta: boolean,
	optionsHeaders?: ProviderHeaders,
	fetch?: typeof globalThis.fetch,
	dynamicHeaders?: Record<string, string>,
	sessionId?: string,
	useNativeToolChanges = false,
	federation?: AnthropicFederationConfig,
	identity?: ClientIdentity,
	useMessageThreads = false,
	retryTransport?: ProviderRetryTransport,
): { client: Anthropic; isOAuthToken: boolean } {
	// Adaptive thinking models have interleaved thinking built in, so skip the beta header.
	const needsInterleavedBeta = interleavedThinking && model.compat?.forceAdaptiveThinking !== true;
	const betaFeatures: string[] = [];
	if (useFineGrainedToolStreamingBeta) {
		betaFeatures.push(FINE_GRAINED_TOOL_STREAMING_BETA);
	}
	if (needsInterleavedBeta) {
		betaFeatures.push(INTERLEAVED_THINKING_BETA);
	}
	if (useServerSideFallbackBeta) {
		betaFeatures.push(SERVER_SIDE_FALLBACK_BETA);
	}
	if (shouldUseThinkingBindingControlsBeta(model)) {
		betaFeatures.push(THINKING_BINDING_CONTROLS_BETA);
	}
	if (supportsMidConvoEffort(model)) {
		betaFeatures.push(MID_CONVERSATION_OUTPUT_CONFIG_BETA, THINKING_BINDING_CONTROLS_BETA);
	}
	if (useNativeToolChanges) betaFeatures.push(INLINE_TOOLS_BETA);
	if (requestedSpeed(model) === "fast") betaFeatures.push(FAST_MODE_BETA);
	if (useMessageThreads) betaFeatures.push(MESSAGE_THREADS_BETA);
	const uniqueBetaFeatures = [...new Set(betaFeatures)];

	// Copilot: Bearer auth, selective betas.
	if (model.provider === "github-copilot") {
		const client = new AtomicAnthropic({
			apiKey: null,
			authToken: apiKey ?? null,
			baseURL: model.baseUrl,
			dangerouslyAllowBrowser: true,
			fetch: retryTransport?.fetch ?? fetch,
			defaultHeaders: mergeHeaders(
				getIdentityHeaders(model, identity),
				{
					accept: "application/json",
					"anthropic-dangerous-direct-browser-access": "true",
					...(uniqueBetaFeatures.length > 0 ? { "anthropic-beta": uniqueBetaFeatures.join(",") } : {}),
				},
				model.headers,
				dynamicHeaders,
				optionsHeaders,
			),
		});

		return { client, isOAuthToken: false };
	}

	// OAuth: Bearer auth, Claude Code identity headers instead of the client identity.
	if (apiKey && isOAuthToken(apiKey)) {
		const client = new AtomicAnthropic({
			apiKey: null,
			authToken: apiKey,
			baseURL: model.baseUrl,
			dangerouslyAllowBrowser: true,
			fetch: retryTransport?.fetch ?? fetch,
			defaultHeaders: mergeHeaders(
				{
					accept: "application/json",
					"anthropic-dangerous-direct-browser-access": "true",
					"anthropic-beta": ["claude-code-20250219", "oauth-2025-04-20", ...uniqueBetaFeatures].join(","),
					"user-agent": `claude-cli/${claudeCodeVersion}`,
					"x-app": "cli",
				},
				model.headers,
				optionsHeaders,
			),
		});

		return { client, isOAuthToken: true };
	}

	// API key, header-owned auth, or workload identity federation.
	const compat = getAnthropicCompat(model);
	const sessionAffinityHeaders: ProviderHeaders = {};
	if (sessionId && compat.sendSessionAffinityHeaders) {
		const header = compat.sessionAffinityFormat === "openrouter" ? "x-session-id" : "x-session-affinity";
		sessionAffinityHeaders[header] = sessionId;
	}
	const defaultHeaders = mergeHeaders(
		getIdentityHeaders(model, identity),
		{
			accept: "application/json",
			"anthropic-dangerous-direct-browser-access": "true",
			...(uniqueBetaFeatures.length > 0 ? { "anthropic-beta": uniqueBetaFeatures.join(",") } : {}),
		},
		sessionAffinityHeaders,
		model.headers,
		optionsHeaders,
	);
	if (federation) {
		const key = JSON.stringify([model.baseUrl, federation]);
		if (federationClient?.key !== key || federationClient.fetch !== fetch) {
			const client = new AtomicAnthropic({
				apiKey: null,
				authToken: null,
				config: federation,
				baseURL: model.baseUrl,
				dangerouslyAllowBrowser: true,
				fetch,
			});
			federationClient = { key, fetch, client };
		}
		return {
			client: federationClient.client.withOptions({ defaultHeaders, fetch: retryTransport?.fetch ?? fetch }),
			isOAuthToken: false,
		};
	}

	const client = new AtomicAnthropic({
		apiKey: apiKey ?? null,
		authToken: null,
		baseURL: model.baseUrl,
		dangerouslyAllowBrowser: true,
		fetch: retryTransport?.fetch ?? fetch,
		defaultHeaders,
	});

	return { client, isOAuthToken: false };
}

function getRequestBetas(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	isOAuth: boolean,
	options: AnthropicOptions | undefined,
	messageThreads: boolean,
	nativeToolChanges: boolean,
	displayUpdates: boolean,
): NonNullable<MessageCreateParamsStreaming["betas"]> {
	let configured: string | null | undefined;
	for (const headers of [model.headers, options?.headers]) {
		for (const [name, value] of Object.entries(headers ?? {})) {
			if (name.toLowerCase() === "anthropic-beta") configured = value;
		}
	}
	const features = displayUpdates ? [THINKING_DISPLAY_UPDATES_BETA] : [];
	if (configured !== undefined) {
		const explicit = (configured ?? "")
			.split(",")
			.map((feature) => feature.trim())
			.filter(Boolean);
		return [...new Set([...explicit, ...features])];
	}
	if (nativeToolChanges) features.push(INLINE_TOOLS_BETA);
	if (isOAuth) features.push("claude-code-20250219", "oauth-2025-04-20");
	if (shouldUseFineGrainedToolStreamingBeta(model, context)) features.push(FINE_GRAINED_TOOL_STREAMING_BETA);
	if (
		model.reasoning &&
		options?.thinkingEnabled &&
		(options.interleavedThinking ?? true) &&
		model.compat?.forceAdaptiveThinking !== true
	) {
		features.push(INTERLEAVED_THINKING_BETA);
	}
	if (shouldUseServerSideFallbackBeta(model)) features.push(SERVER_SIDE_FALLBACK_BETA);
	if (shouldUseThinkingBindingControlsBeta(model)) features.push(THINKING_BINDING_CONTROLS_BETA);
	if (supportsMidConvoEffort(model))
		features.push(MID_CONVERSATION_OUTPUT_CONFIG_BETA, THINKING_BINDING_CONTROLS_BETA);
	if (requestedSpeed(model) === "fast") features.push(FAST_MODE_BETA);
	if (messageThreads) features.push(MESSAGE_THREADS_BETA);
	return [...new Set(features)];
}

interface BuildParamsFlags {
	/** Send `strict: "prefer"` tools without strict schemas, after Anthropic rejected them in this request or session. */
	disablePreferredStrictTools: boolean;
	/** The session uses message threads, so the threads beta is sent. */
	messageThreads: boolean;
}

function buildParams(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	isOAuthToken: boolean,
	options: AnthropicOptions | undefined,
	{ disablePreferredStrictTools, messageThreads }: BuildParamsFlags,
): {
	params: AnthropicRequestParams;
	hasPreferredStrictTools: boolean;
	/** Effort of the final effort marker, recorded on the reply so later requests can replay it. */
	providerThinkingLevel: AnthropicEffort | undefined;
} {
	const { cacheControl } = getCacheControl(model, options?.cacheRetention, options?.env);
	const compat = getAnthropicCompat(model);
	const useCache = isReadonlyPayloadHook(options?.onPayload);
	const split = useCache ? splitLeadingSystemRun(context.messages, compat.supportsMidConvoSystemMessages) : undefined;
	const normalizedContext = split
		? undefined
		: resolveRequestTranscript(context, compat.supportsMidConvoSystemMessages);
	const initialSystemMessage = split
		? compat.supportsMidConvoSystemMessages
			? split.cut === 1 && context.messages[0]?.role === "system"
				? context.messages[0]
				: undefined
			: split.cut > 0
				? getCurrentSystemMessage(context.messages.slice(0, split.cut))
				: undefined
		: getInitialSystemMessage(normalizedContext!.messages);
	const initialSystemText = initialSystemMessage ? getSystemMessageText(initialSystemMessage) : "";
	let hasPreferredStrictTools = false;
	const convertToolDefinitions = (tools: Tool[], toolCacheControl?: CacheControlEphemeral): BetaTool[] => {
		if (isOAuthToken) tools = [...new Map(tools.map((tool) => [toClaudeCodeName(tool.name), tool])).values()];
		const definitions = convertTools(
			tools,
			isOAuthToken,
			compat.supportsEagerToolInputStreaming,
			compat.supportsStrictTools,
			toolCacheControl,
			disablePreferredStrictTools,
		);
		if (
			definitions.some(
				(definition, index) => definition.strict === true && prefersJsonSchemaStrictSampling(tools[index]),
			)
		)
			hasPreferredStrictTools = true;
		return definitions;
	};
	const initialTools =
		compat.supportsMidConvoSystemMessages && initialSystemMessage?.role === "system"
			? (initialSystemMessage.toolsAdded ?? [])
			: [];
	const nativeToolChanges =
		compat.supportsMidConvoSystemMessages && compat.supportsMidConvoToolChanges && initialTools.length > 0;
	const thinkingOffFallback = getAnthropicThinkingOffFallback(model, options);
	const thinkingDisabled =
		model.reasoning && options?.thinkingEnabled === false && model.thinkingLevelMap?.off !== null;
	// Effort cannot change between messages while thinking is disabled, so "off" sends no effort markers.
	const effortMessages = supportsMidConvoEffort(model) && !thinkingDisabled;
	// The fixed thinking budget the request sends below, when it thinks with one.
	const thinkingBudget =
		!effortMessages &&
		model.reasoning &&
		(options?.thinkingEnabled || thinkingOffFallback) &&
		model.compat?.forceAdaptiveThinking !== true
			? options?.thinkingBudgetTokens || 1024
			: undefined;
	const converted = split
		? convertMessagesCached(
				context,
				split.cut,
				compat,
				isOAuthToken,
				cacheControl,
				effortMessages ? model.provider : undefined,
				nativeToolChanges ? convertToolDefinitions : undefined,
				disablePreferredStrictTools,
				model,
				thinkingBudget,
				() => {
					hasPreferredStrictTools = true;
				},
			)
		: convertMessages(
				initialSystemMessage
					? transformMessages(normalizedContext!.messages, model, normalizeToolCallId).slice(1)
					: transformMessages(normalizedContext!.messages, model, normalizeToolCallId),
				isOAuthToken,
				cacheControl,
				compat.allowEmptySignature,
				effortMessages ? model.provider : undefined,
				nativeToolChanges ? convertToolDefinitions : undefined,
				model,
				thinkingBudget,
			);
	const activeEffort = options?.effort ?? thinkingOffFallback?.effort ?? "high";
	const params: AnthropicRequestParams = {
		model: upstreamModelId(model),
		messages: (effortMessages
			? insertThinkingLevelMessages(converted, activeEffort)
			: converted.messages) as MessageParam[],
		max_tokens: options?.maxTokens ?? model.maxTokens,
		stream: true,
	};
	const speed = requestedSpeed(model);
	if (speed !== undefined) params.speed = speed;

	// For OAuth tokens, we MUST include Claude Code identity
	if (isOAuthToken) {
		params.system = [
			{
				type: "text",
				text: "You are Claude Code, Anthropic's official CLI for Claude.",
				...(cacheControl ? { cache_control: cacheControl } : {}),
			},
		];
		oauthIdentityBlocks.add(params.system[0]!);
		if (initialSystemText) {
			params.system.push({
				type: "text",
				text: sanitizeSurrogates(initialSystemText),
				...(cacheControl ? { cache_control: cacheControl } : {}),
			});
		}
	} else if (initialSystemText) {
		// Add cache control to system prompt for non-OAuth tokens
		params.system = [
			{
				type: "text",
				text: sanitizeSurrogates(initialSystemText),
				...(cacheControl ? { cache_control: cacheControl } : {}),
			},
		];
	}

	// Temperature is incompatible with extended thinking and unsupported on Claude Opus 4.7+.
	if (
		options?.temperature !== undefined &&
		!options?.thinkingEnabled &&
		!thinkingOffFallback &&
		!supportsMidConvoEffort(model) &&
		compat.supportsTemperature
	) {
		params.temperature = options.temperature;
	}

	const toolCacheControl = compat.supportsCacheControlOnTools ? cacheControl : undefined;
	if (nativeToolChanges) {
		params.tools = [...convertToolDefinitions(initialTools, toolCacheControl), DEFERRED_TOOL_PLACEHOLDER];
	} else {
		const tools = getCurrentTools(context.messages);
		if (tools.length > 0) {
			params.tools = convertToolDefinitions(tools, toolCacheControl);
		}
	}

	const display =
		options?.thinkingDisplay ??
		model.compat?.thinkingDisplay ??
		(!options?.client && supportsThinkingDisplayUpdates(model) ? "updates" : "summarized");
	// The SDK types do not yet include `display: "updates"`.
	const sdkDisplay = display as "summarized" | "omitted";
	// Managed effort models always use adaptive thinking. Their per-turn markers
	// carry the actual effort for every reply.
	if (effortMessages) {
		params.thinking = {
			type: "adaptive",
			display: sdkDisplay,
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		} as unknown as NonNullable<MessageCreateParamsStreaming["thinking"]>;
		// The top-level effort is part of the cached prompt, so it stays fixed. It is "low" because
		// organizations can cap effort and reject requests containing any level above the cap.
		params.output_config = { effort: "low" };
	} else if (model.reasoning) {
		if (options?.thinkingEnabled || thinkingOffFallback) {
			const effort = options?.effort ?? thinkingOffFallback?.effort;
			if (model.compat?.forceAdaptiveThinking === true) {
				// Adaptive thinking: Claude decides when and how much to think.
				params.thinking = { type: "adaptive", display: sdkDisplay };
				if (effort) {
					// The Anthropic SDK types can lag newly supported effort values such as "xhigh".
					params.output_config =
						effort === "xhigh"
							? ({ effort } as unknown as NonNullable<MessageCreateParamsStreaming["output_config"]>)
							: { effort };
				}
			} else {
				// Budget-based thinking for older models
				params.thinking = {
					type: "enabled",
					budget_tokens: thinkingBudget ?? 1024,
					display: sdkDisplay,
				};
			}
		} else if (options?.thinkingEnabled === false && model.thinkingLevelMap?.off !== null) {
			params.thinking = { type: "disabled" };
		}

		// `block_binding` must accompany the beta header on *every* request for a model that
		// enforces the conversation check, not only on reasoning turns. The header alone leaves
		// `prefix_mismatch_behavior` at its `"error"` default, which is the 400 this opts out of.
		// `streamSimple` sets `thinkingEnabled: false` whenever no reasoning level is requested,
		// and Claude Fable 5.1 denies thinking-off (`thinkingLevelMap.off === null`), so without
		// this the no-reasoning path would send the header with no field at all.
		if (shouldUseThinkingBindingControlsBeta(model)) {
			const blockBinding = { block_binding: { prefix_mismatch_behavior: "drop_block" } };
			// The Anthropic SDK types lag the `thinking-binding-controls-2026-08-01` beta.
			if (params.thinking?.type === "adaptive" || params.thinking?.type === "enabled") {
				// Accepted alongside both thinking types. It only changes what happens to a block
				// replayed behind a changed prefix; the model check always drops regardless.
				params.thinking = { ...params.thinking, ...blockBinding } as unknown as NonNullable<
					MessageCreateParamsStreaming["thinking"]
				>;
			} else if (!params.thinking && model.compat?.forceAdaptiveThinking === true) {
				// Adaptive thinking is always on for these models, so omitting `thinking` and
				// sending `{type: "adaptive"}` are equivalent. `display` stays absent to keep the
				// API's `"omitted"` default, which is exactly what omitting `thinking` produced.
				params.thinking = { type: "adaptive", ...blockBinding } as unknown as NonNullable<
					MessageCreateParamsStreaming["thinking"]
				>;
			}
		}
	}

	const displayUpdates =
		(params.thinking?.type === "adaptive" || params.thinking?.type === "enabled") && display === "updates";
	if (nativeToolChanges || displayUpdates) {
		params.betas = getRequestBetas(
			model,
			context,
			isOAuthToken,
			options,
			messageThreads,
			nativeToolChanges,
			displayUpdates,
		);
	}

	if (options?.metadata) {
		const userId = options.metadata.user_id;
		if (typeof userId === "string") {
			params.metadata = { user_id: userId };
		}
	}

	if (options?.toolChoice) {
		const requested = options.toolChoice;
		const isForced = requested === "any" || (typeof requested !== "string" && requested.type === "tool");
		if (isForced && model.compat?.supportsForcedToolChoice === false) {
			// "The exceptions are Claude Fable 5.1 and Claude Mythos 5.1, which reject forced tool
			// use on every request with a 400 error. On those models, use
			// `tool_choice: {"type": "auto"}` with strict tool use or structured outputs instead."
			// https://platform.claude.com/docs/en/build-with-claude/thinking
			//
			// Reject the request rather than rewriting it. Silently substituting `auto` would
			// discard an explicit caller instruction and make `AnthropicOptions.toolChoice`'s
			// declared shape a lie; the caller asked the model to call a tool, and quietly asking
			// it to decide instead is a different request. Failing here matches how this package
			// handles other explicitly requested capabilities a model cannot honor, and surfaces
			// the remedy before a round trip that would 400 anyway. Callers that want the
			// substitution can make it themselves, and can branch on
			// `model.compat.supportsForcedToolChoice` to decide.
			const requestedLabel = typeof requested === "string" ? requested : `tool "${requested.name}"`;
			throw new Error(
				`Model ${model.id} does not support forced tool choice (requested: ${requestedLabel}). ` +
					`Use toolChoice "auto" with strict tool use or structured outputs instead.`,
			);
		}
		if (typeof requested === "string") {
			params.tool_choice = { type: requested };
		} else {
			params.tool_choice = requested;
		}
	}

	const allowedFallbackModels = model.compat?.allowedFallbackModels;
	if (allowedFallbackModels && allowedFallbackModels.length > 0) {
		params.fallbacks = allowedFallbackModels.map((fallback) => ({ model: fallback.model }));
	}

	if (converted.checkpointBlock || converted.replyBlock) {
		fitCheckpointInBreakpointLimit(params, converted.checkpointBlock, converted.replyBlock);
	}

	return { params, hasPreferredStrictTools, providerThinkingLevel: effortMessages ? activeEffort : undefined };
}

// Normalize tool call IDs to match Anthropic's required pattern and length
function normalizeToolCallId(id: string): string {
	return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

function convertToolResult(msg: ToolResultMessage, content = msg.content): ContentBlockParam {
	return {
		type: "tool_result",
		tool_use_id: msg.toolCallId,
		content: convertContentBlocks(content),
		is_error: msg.isError,
	};
}

interface AnthropicPrefixState {
	readonly transform: TransformSegmentState;
	readonly pendingSystemMessages: readonly MessageParam[];
	readonly lastInputCut: CacheCut | undefined;
	readonly checkpoint: CacheCut | undefined;
	readonly replyCut: CacheCut | undefined;
	readonly replyFromModel: boolean;
	readonly hasPreferredStrictTools: boolean;
	readonly chunkAssistantLevels: readonly (readonly [number, AnthropicEffort])[];
}

const anthropicChunkCache: ConversionChunkCache<MessageParam, AnthropicPrefixState> = new WeakMap();

type ResolvedAnthropicCompat = ReturnType<typeof getAnthropicCompat>;

function anthropicSettingsKey(
	model: Model<"anthropic-messages">,
	compat: ResolvedAnthropicCompat,
	isOAuthToken: boolean,
	managedProvider: string | undefined,
	nativeToolChanges: boolean,
	disablePreferredStrictTools: boolean,
	thinkingBudget: number | undefined,
): string {
	return JSON.stringify([
		model.provider,
		normalizeProviderId(model.provider),
		model.api,
		model.id,
		model.input.includes("image"),
		model.input.includes("pdf"),
		model.compat?.delegatesThinkingModelBinding === true,
		compat.supportsMidConvoSystemMessages,
		isOAuthToken,
		compat.allowEmptySignature,
		managedProvider ?? "",
		nativeToolChanges,
		nativeToolChanges ? compat.supportsEagerToolInputStreaming : false,
		nativeToolChanges ? compat.supportsStrictTools : false,
		nativeToolChanges ? disablePreferredStrictTools : false,
		thinkingBudget ?? null,
	]);
}

interface AnthropicLoopState {
	readonly pendingSystemMessages: readonly MessageParam[];
	readonly lastInputCut: CacheCut | undefined;
	readonly checkpoint: CacheCut | undefined;
	readonly replyCut: CacheCut | undefined;
	readonly replyFromModel: boolean;
	readonly hasPreferredStrictTools: boolean;
}

function convertAnthropicSegment(
	transformedMessages: readonly Message[],
	isOAuthToken: boolean,
	allowEmptySignature: boolean,
	managedProvider: string | undefined,
	convertToolDefinitions: ((tools: Tool[]) => BetaTool[]) | undefined,
	model: Model<"anthropic-messages"> | undefined,
	thinkingBudget: number | undefined,
	initialState: AnthropicLoopState,
	baseOutputOffset: number,
	out: MessageParam[],
	segmentLevels: Array<readonly [number, AnthropicEffort]>,
): { readonly state: AnthropicLoopState; readonly newBytes: number } {
	const pendingSystemMessages: MessageParam[] = initialState.pendingSystemMessages.slice();
	let lastInputCut: CacheCut | undefined = initialState.lastInputCut;
	let checkpoint: CacheCut | undefined = initialState.checkpoint;
	let replyCut: CacheCut | undefined = initialState.replyCut;
	let replyFromModel = initialState.replyFromModel;
	let hasPreferredStrictTools = initialState.hasPreferredStrictTools;
	let newBytes = 0;

	const answeredBy = (reply: AssistantMessage): boolean =>
		model !== undefined &&
		reply.api === model.api &&
		reply.provider === model.provider &&
		reply.model === model.id &&
		reply.thinkingBudgetTokens === thinkingBudget;

	const pushOut = (message: MessageParam): void => {
		const index = baseOutputOffset + out.length;
		out.push(message);
		lastInputCut =
			message.role === "user" || message.role === "system" ? { index, blocks: blockCount(message) } : undefined;
	};

	const flushPendingSystemMessages = (): void => {
		for (let p = 0; p < pendingSystemMessages.length; p++) {
			pushOut(pendingSystemMessages[p]!);
		}
		pendingSystemMessages.length = 0;
	};

	const markCheckpoint = (): void => {
		checkpoint = lastInputCut ?? checkpoint;
	};

	const wrappedConvertTools = convertToolDefinitions
		? (tools: Tool[]): BetaTool[] => {
				const defs = convertToolDefinitions(tools);
				if (
					defs.some(
						(definition, index) => definition.strict === true && prefersJsonSchemaStrictSampling(tools[index]),
					)
				) {
					hasPreferredStrictTools = true;
				}
				return defs;
			}
		: undefined;

	for (let i = 0; i < transformedMessages.length; i++) {
		const msg = transformedMessages[i]!;

		if (msg.role === "system") {
			// Later system messages only reach this point when the model accepts them natively;
			// otherwise the transcript was collapsed into the leading message before conversion.
			const text = renderSystemMessageUpdate(msg);
			const blocks: Array<BetaTextBlockParam | BetaRequestToolAdditionBlock | BetaRequestToolRemovalBlock> = [];
			if (text.length > 0) {
				const sanitized = sanitizeSurrogates(text);
				if (sanitized !== text) newBytes += sanitized.length * 2;
				blocks.push({ type: "text", text: sanitized });
			}
			if (wrappedConvertTools) {
				const added = msg.toolsAdded ?? [];
				const redefined = new Set(added.map((tool) => tool.name));
				for (const tool of msg.toolsRemoved ?? []) {
					if (redefined.has(tool.name)) continue;
					blocks.push({
						type: "tool_removal",
						tool: { type: "tool_reference", name: isOAuthToken ? toClaudeCodeName(tool.name) : tool.name },
					});
				}
				for (const definition of wrappedConvertTools(added)) {
					blocks.push({ type: "tool_addition", tool: { type: "tool_definition", definition } });
				}
			}
			if (blocks.length > 0) pendingSystemMessages.push({ role: "system", content: blocks });
		} else if (msg.role === "user") {
			if (typeof msg.content === "string") {
				if (msg.content.trim().length > 0) {
					const sanitized = sanitizeSurrogates(msg.content);
					if (sanitized !== msg.content) newBytes += sanitized.length * 2;
					pushOut({
						role: "user",
						content: sanitized,
					});
				}
			} else {
				const filteredBlocks: ContentBlockParam[] = [];
				for (let b = 0; b < msg.content.length; b++) {
					const item = msg.content[b]!;
					if (item.type === "text") {
						const sanitized = sanitizeSurrogates(item.text);
						if (sanitized.trim().length > 0) {
							if (sanitized !== item.text) newBytes += sanitized.length * 2;
							filteredBlocks.push({
								type: "text",
								text: sanitized,
							});
						}
					} else if (item.type === "document") {
						// `BetaBase64PDFSource`. PDFs ride Claude's vision path, so no beta header.
						// The media type is a fixed literal in that SDK type, so it is hardcoded here
						// and the block's own field is verified rather than read.
						// https://platform.claude.com/docs/en/build-with-claude/pdf-support
						assertSupportedDocumentMimeType(item);
						filteredBlocks.push({
							type: "document",
							source: {
								type: "base64",
								media_type: "application/pdf",
								data: item.data,
							},
							...(item.name ? { title: item.name } : {}),
						});
					} else {
						filteredBlocks.push(convertImageBlock(item));
					}
				}
				const last = out.at(-1);
				if (
					filteredBlocks.length > 0 &&
					followsToolResults(msg) &&
					last?.role === "user" &&
					Array.isArray(last.content) &&
					last.content.some((block) => block.type === "tool_result")
				) {
					// A prompt update after tool results: its own text blocks after the tool results, in the same message (COW).
					const merged: MessageParam = { ...last, content: [...last.content, ...filteredBlocks] };
					out[out.length - 1] = merged;
					lastInputCut = { index: baseOutputOffset + out.length - 1, blocks: blockCount(merged) };
				} else if (filteredBlocks.length > 0) {
					pushOut({
						role: "user",
						content: filteredBlocks,
					});
				}
			}
			if (msg.cacheBreakpoint) markCheckpoint();
		} else if (msg.role === "assistant") {
			const blocks = convertAnthropicAssistantContent(msg, {
				allowEmptySignature,
				toolName: isOAuthToken ? toClaudeCodeName : undefined,
			});
			if (blocks.length === 0) {
				if (msg.cacheBreakpoint) markCheckpoint();
				// A reply that sends nothing still answered its request. Held system messages ended that request, and
				// they now follow later input instead, so then the request's end is not in this one.
				if (pendingSystemMessages.length === 0 && lastInputCut) {
					replyCut = lastInputCut;
					replyFromModel = answeredBy(msg);
				}
				continue;
			}
			flushPendingSystemMessages();
			if (msg.cacheBreakpoint) markCheckpoint();
			replyCut = lastInputCut;
			replyFromModel = answeredBy(msg);
			const messageIndex = baseOutputOffset + out.length;
			pushOut({
				role: "assistant",
				content: blocks,
			});
			if (
				managedProvider !== undefined &&
				msg.api === "anthropic-messages" &&
				msg.provider === managedProvider &&
				isAnthropicEffort(msg.providerThinkingLevel)
			) {
				segmentLevels.push([messageIndex, msg.providerThinkingLevel]);
			}
		} else if (msg.role === "toolResult") {
			// Collect all consecutive toolResult messages, needed for z.ai Anthropic endpoint.
			const toolResults: ContentBlockParam[] = [];
			// Anthropic rejects error tool results that contain anything but text, so their images follow
			// all tool results of the turn, which must come first in the user message (#10794).
			const errorImages: ContentBlockParam[] = [];
			let j = i;
			let breakpoint = false;
			while (j < transformedMessages.length && transformedMessages[j]!.role === "toolResult") {
				const toolMsg = transformedMessages[j] as ToolResultMessage;
				const split = splitErrorToolResultImages(toolMsg);
				toolResults.push(convertToolResult(toolMsg, split?.content));
				if (split) {
					errorImages.push({ type: "text", text: split.caption }, ...split.images.map(convertImageBlock));
				}
				if (toolMsg.cacheBreakpoint) breakpoint = true;
				j++;
			}

			// Skip the messages we've already processed.
			i = j - 1;

			pushOut({
				role: "user",
				content: [...toolResults, ...errorImages],
			});
			if (breakpoint) markCheckpoint();
		}
	}

	return {
		state: {
			pendingSystemMessages,
			lastInputCut,
			checkpoint,
			replyCut,
			replyFromModel,
			hasPreferredStrictTools,
		},
		newBytes,
	};
}

function finalizeAnthropicMessages(
	params: MessageParam[],
	pendingSystemMessages: readonly MessageParam[],
	assistantLevels: Map<number, AnthropicEffort>,
	checkpoint: CacheCut | undefined,
	replyCut: CacheCut | undefined,
	replyFromModel: boolean,
	cacheControl: CacheControlEphemeral | undefined,
	model: Model<"anthropic-messages"> | undefined,
): ConvertedAnthropicMessages {
	const countsToolRuns = model !== undefined && isAnthropicApiHost(model.baseUrl);
	for (let p = 0; p < pendingSystemMessages.length; p++) {
		params.push(pendingSystemMessages[p]!);
	}

	// Add cache_control to the last user or system message to cache conversation history (copy-on-write).
	const lastIndex = params.length - 1;
	const lastMessage = lastIndex >= 0 ? params[lastIndex] : undefined;
	const tailBlock = cacheControl && lastIndex >= 0 ? addCacheControlAt(params, lastIndex, cacheControl) : undefined;
	const outOfReach = (from: CacheCut, to: CacheCut): boolean =>
		positionsBetween(params, from, to, assistantLevels, countsToolRuns) >= CACHE_LOOKBACK_POSITIONS;
	const checkpointBlock =
		cacheControl && checkpoint ? addCacheControlAtCut(params, checkpoint, cacheControl) : undefined;
	// The newest breakpoint before which the last answered request's prefix has to be found: the checkpoint's, or the
	// last message's. A checkpoint ends a request no reply answered, so its prefix may never have been cached; the last
	// answered request's is, when this model answered it.
	const newest: CacheCut | undefined =
		checkpoint && checkpointBlock
			? replyFromModel
				? checkpoint
				: undefined
			: lastMessage && tailBlock
				? { index: lastIndex, blocks: blockCount(params[lastIndex]!) }
				: undefined;
	// One turn can add so many blocks that the newest breakpoint no longer reaches back to the last answered request's.
	const replyBlock =
		cacheControl && newest && replyCut && precedes(replyCut, newest) && outOfReach(replyCut, newest)
			? addCacheControlAtCut(params, replyCut, cacheControl)
			: undefined;

	return {
		messages: params,
		assistantLevels,
		...(checkpointBlock ? { checkpointBlock } : {}),
		...(replyBlock ? { replyBlock } : {}),
	};
}

function convertMessagesCached(
	context: TranscriptContext,
	cut: number,
	compat: ResolvedAnthropicCompat,
	isOAuthToken: boolean,
	cacheControl: CacheControlEphemeral | undefined,
	managedProvider: string | undefined,
	convertToolDefinitions: ((tools: Tool[]) => BetaTool[]) | undefined,
	disablePreferredStrictTools: boolean,
	model: Model<"anthropic-messages">,
	thinkingBudget: number | undefined,
	onPreferredStrictTools: () => void,
): ConvertedAnthropicMessages {
	const rawMessages = context.messages;
	const supportsMidConvo = compat.supportsMidConvoSystemMessages;
	const settingsKey = anthropicSettingsKey(
		model,
		compat,
		isOAuthToken,
		managedProvider,
		convertToolDefinitions !== undefined,
		disablePreferredStrictTools,
		thinkingBudget,
	);
	const hit = lookupConversionPrefix(anthropicChunkCache, rawMessages, cut, settingsKey);

	const params: MessageParam[] = [];
	const assistantLevels = new Map<number, AnthropicEffort>();
	let currentChunk: ConversionChunk<MessageParam, AnthropicPrefixState> | undefined = hit;
	let outputOffset = 0;
	let segStart = cut;
	let transformState: TransformSegmentState = { toolCallIdMap: undefined, droppedToolCallIds: undefined };
	let loopState: AnthropicLoopState = {
		pendingSystemMessages: [],
		lastInputCut: undefined,
		checkpoint: undefined,
		replyCut: undefined,
		replyFromModel: false,
		hasPreferredStrictTools: false,
	};

	if (hit) {
		materializeChunkOutputs(hit, params, 0);
		if (managedProvider !== undefined) {
			let cur: ConversionChunk<MessageParam, AnthropicPrefixState> | undefined = hit;
			while (cur !== undefined) {
				const levels = cur.state.chunkAssistantLevels;
				for (let l = 0; l < levels.length; l++) {
					const [idx, eff] = levels[l]!;
					assistantLevels.set(idx, eff);
				}
				cur = cur.prev;
			}
		}
		outputOffset = hit.outputOffset + hit.outputs.length;
		segStart = hit.endIndex;
		transformState = hit.state.transform;
		loopState = {
			pendingSystemMessages: hit.state.pendingSystemMessages,
			lastInputCut: hit.state.lastInputCut,
			checkpoint: hit.state.checkpoint,
			replyCut: hit.state.replyCut,
			replyFromModel: hit.state.replyFromModel,
			hasPreferredStrictTools: hit.state.hasPreferredStrictTools,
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
			// Suffix fallback introduced a new dropped tool call id: fail closed to full conversion.
			const normalized = resolveRequestTranscript(context, supportsMidConvo);
			const initial = getInitialSystemMessage(normalized.messages);
			const fullTransformed = transformMessages(normalized.messages, model, normalizeToolCallId);
			return convertMessages(
				initial ? fullTransformed.slice(1) : fullTransformed,
				isOAuthToken,
				cacheControl,
				compat.allowEmptySignature,
				managedProvider,
				convertToolDefinitions,
				model,
				thinkingBudget,
			);
		}
		const segOut: MessageParam[] = [];
		const segLevels: Array<readonly [number, AnthropicEffort]> = [];
		const converted = convertAnthropicSegment(
			tx.messages,
			isOAuthToken,
			compat.allowEmptySignature,
			managedProvider,
			convertToolDefinitions,
			model,
			thinkingBudget,
			loopState,
			outputOffset,
			segOut,
			segLevels,
		);
		transformState = tx.state;
		loopState = converted.state;

		if (hasAssistantAfter && canRecordChunks) {
			const nextState: AnthropicPrefixState = {
				transform: transformState,
				...loopState,
				chunkAssistantLevels: segLevels,
			};
			const newChunk: ConversionChunk<MessageParam, AnthropicPrefixState> = {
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
			if (recordConversionChunk(anthropicChunkCache, rawMessages[segEnd]!, newChunk)) {
				currentChunk = newChunk;
			} else {
				canRecordChunks = false;
			}
		}

		for (let i = 0; i < segOut.length; i++) params.push(segOut[i]!);
		for (let l = 0; l < segLevels.length; l++) {
			const [idx, eff] = segLevels[l]!;
			assistantLevels.set(idx, eff);
		}
		outputOffset += segOut.length;
		segStart = segEnd;
	}

	if (loopState.hasPreferredStrictTools) onPreferredStrictTools();

	return finalizeAnthropicMessages(
		params,
		loopState.pendingSystemMessages,
		assistantLevels,
		loopState.checkpoint,
		loopState.replyCut,
		loopState.replyFromModel,
		cacheControl,
		model,
	);
}

function convertMessages(
	transformedMessages: Message[],
	isOAuthToken: boolean,
	cacheControl?: CacheControlEphemeral,
	allowEmptySignature = false,
	managedProvider?: string,
	convertToolDefinitions?: (tools: Tool[]) => BetaTool[],
	/** The model the request goes to; without it, no breakpoint is put where an earlier request ended. */
	model?: Model<"anthropic-messages">,
	/** The fixed thinking budget the request sends, when it thinks with one. */
	thinkingBudget?: number,
): ConvertedAnthropicMessages {
	const params: MessageParam[] = [];
	const segLevels: Array<readonly [number, AnthropicEffort]> = [];
	const { state } = convertAnthropicSegment(
		transformedMessages,
		isOAuthToken,
		allowEmptySignature,
		managedProvider,
		convertToolDefinitions,
		model,
		thinkingBudget,
		{
			pendingSystemMessages: [],
			lastInputCut: undefined,
			checkpoint: undefined,
			replyCut: undefined,
			replyFromModel: false,
			hasPreferredStrictTools: false,
		},
		0,
		params,
		segLevels,
	);
	const assistantLevels = new Map<number, AnthropicEffort>(segLevels);
	return finalizeAnthropicMessages(
		params,
		state.pendingSystemMessages,
		assistantLevels,
		state.checkpoint,
		state.replyCut,
		state.replyFromModel,
		cacheControl,
		model,
	);
}

/** The end of the input a request sent: a message's index in `params`, and how many of its blocks were sent then. */
interface CacheCut {
	readonly index: number;
	readonly blocks: number;
}

function blockCount(message: MessageParam): number {
	return message.content === undefined ? 0 : typeof message.content === "string" ? 1 : message.content.length;
}

/** Whether `cut` ends before `other` does. */
function precedes(cut: CacheCut, other: CacheCut): boolean {
	return cut.index < other.index || (cut.index === other.index && cut.blocks < other.blocks);
}

/**
 * Claude finds an earlier request's cached prefix from a breakpoint only within this many positions, the breakpoint
 * included.
 */
const CACHE_LOOKBACK_POSITIONS = 20;

/**
 * Positions after the last block of `from` through the last block of `to`, counted until they reach the lookback:
 * blocks, and the effort marker the request sends before each assistant message with a recorded level. The Claude API
 * counts a run of `tool_use` blocks as one position, and so a run of `tool_result` blocks; with `countsToolRuns` a run
 * within one message counts once here too, and otherwise every block counts, as on Bedrock. A run is never joined with
 * the last block of `from`, so this never counts fewer positions than Claude does.
 */
function positionsBetween(
	messages: MessageParam[],
	from: CacheCut,
	to: CacheCut,
	assistantLevels: Map<number, AnthropicEffort>,
	countsToolRuns: boolean,
): number {
	// Positions of blocks `start` to `end` of `message`, counted until `counted` and they reach the lookback.
	const positionsOf = (message: MessageParam, start: number, end: number, counted: number): number => {
		if (!countsToolRuns || message.content === undefined || typeof message.content === "string") return end - start;
		let positions = 0;
		for (let index = start; index < end && counted + positions < CACHE_LOOKBACK_POSITIONS; index++) {
			const type = message.content[index]!.type;
			const continuesRun =
				index > start &&
				(type === "tool_use" || type === "tool_result") &&
				message.content[index - 1]!.type === type;
			if (!continuesRun) positions++;
		}
		return positions;
	};
	const fromMessage = messages[from.index]!;
	const toMessage = messages[to.index]!;
	if (from.index === to.index) return positionsOf(fromMessage, from.blocks, to.blocks, 0);
	let positions = positionsOf(fromMessage, from.blocks, blockCount(fromMessage), 0);
	for (let index = from.index + 1; index < to.index && positions < CACHE_LOOKBACK_POSITIONS; index++) {
		const message = messages[index]!;
		positions += assistantLevels.has(index) ? 1 : 0;
		positions += positionsOf(message, 0, blockCount(message), positions);
	}
	if (positions >= CACHE_LOOKBACK_POSITIONS) return positions;
	return positions + positionsOf(toMessage, 0, to.blocks, positions);
}

/**
 * Puts `cacheControl` on the last block `cut` sent (copy-on-write), where that request's last breakpoint was, unless
 * it is the last block of the last message, which has one already. Returns the block, or undefined if it can't take one.
 */
function addCacheControlAtCut(
	params: MessageParam[],
	cut: CacheCut,
	cacheControl: CacheControlEphemeral,
): { cache_control?: CacheControlEphemeral | null } | undefined {
	const { index, blocks } = cut;
	const message = params[index];
	if (!message || message.content === undefined) return undefined;
	if (index === params.length - 1 && blocks === blockCount(message)) return undefined;
	if (typeof message.content === "string" || blocks === message.content.length) {
		return addCacheControlAt(params, index, cacheControl);
	}
	const block = message.content[blocks - 1];
	if (!block || !acceptsCacheControl(block)) return undefined;
	const clonedBlock = { ...block, cache_control: cacheControl } as ContentBlockParam & {
		cache_control?: CacheControlEphemeral | null;
	};
	const nextContent = message.content.slice();
	nextContent[blocks - 1] = clonedBlock;
	params[index] = { ...message, content: nextContent } as MessageParam;
	return clonedBlock;
}

/** Anthropic rejects a request with more cache breakpoints than this. */
const MAX_CACHE_BREAKPOINTS = 4;

function hasCacheControl(block: unknown): block is { cache_control: CacheControlEphemeral } {
	return typeof block === "object" && block !== null && "cache_control" in block && block.cache_control != null;
}

/**
 * Keeps a request with a checkpoint breakpoint within Anthropic's breakpoint limit. OAuth requests mark the short
 * identity block before the system prompt; the breakpoint after the system prompt caches everything it would, so it
 * gives way first. Otherwise the checkpoint does, and when the last answered request's end took one too, that end
 * keeps it: its prefix is known to be cached, and the checkpoint's may never have been.
 */
function fitCheckpointInBreakpointLimit(
	params: MessageCreateParamsStreaming,
	checkpointBlock: { cache_control?: CacheControlEphemeral | null } | undefined,
	replyBlock: { cache_control?: CacheControlEphemeral | null } | undefined,
): void {
	const system = Array.isArray(params.system) ? params.system : [];
	const blocks = [
		...system,
		...(params.tools ?? []),
		...params.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])),
	];
	let count = blocks.filter(hasCacheControl).length;
	if (count <= MAX_CACHE_BREAKPOINTS) return;
	const identity = system.length > 1 ? system[0] : undefined;
	if (identity && hasCacheControl(identity)) {
		delete (identity as { cache_control?: CacheControlEphemeral | null }).cache_control;
		count--;
	}
	for (const block of [checkpointBlock, replyBlock]) {
		if (count <= MAX_CACHE_BREAKPOINTS) return;
		if (block?.cache_control != null) {
			delete block.cache_control;
			count--;
		}
	}
}

/** Puts `cacheControl` on the last block of a user or system message (copy-on-write); returns that block, or undefined if it can't take one. */
function addCacheControlAt(
	params: MessageParam[],
	index: number,
	cacheControl: CacheControlEphemeral,
): { cache_control?: CacheControlEphemeral | null } | undefined {
	const message = params[index];
	if (!message || (message.role !== "user" && message.role !== "system")) return undefined;
	if (message.content === undefined) return undefined;
	if (typeof message.content === "string") {
		const block = { type: "text" as const, text: message.content, cache_control: cacheControl };
		params[index] = { ...message, content: [block] };
		return block;
	}
	const lastIdx = message.content.length - 1;
	const lastBlock = message.content[lastIdx];
	if (lastBlock && acceptsCacheControl(lastBlock)) {
		const clonedBlock = { ...lastBlock, cache_control: cacheControl } as ContentBlockParam & {
			cache_control?: CacheControlEphemeral | null;
		};
		const nextContent = message.content.slice();
		nextContent[lastIdx] = clonedBlock;
		params[index] = { ...message, content: nextContent } as MessageParam;
		return clonedBlock;
	}
	return undefined;
}

function acceptsCacheControl(block: ContentBlockParam): boolean {
	return (
		block.type === "text" ||
		block.type === "image" ||
		block.type === "tool_result" ||
		block.type === "tool_addition" ||
		block.type === "tool_removal"
	);
}

interface ConvertedAnthropicMessages {
	messages: MessageParam[];
	assistantLevels: Map<number, AnthropicEffort>;
	/** The block that took the breakpoint a `cacheBreakpoint` hint asked for, when it is not the last message. */
	checkpointBlock?: { cache_control?: CacheControlEphemeral | null };
	/** The block at the end of the last answered request's input, when it took a breakpoint the newest one can't reach. */
	replyBlock?: { cache_control?: CacheControlEphemeral | null };
}

function isAnthropicEffort(value: string | undefined): value is AnthropicEffort {
	return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";
}

interface EffortMessage {
	role: "system";
	content: [];
	output_config: { effort: AnthropicEffort };
}

function insertThinkingLevelMessages(
	converted: ConvertedAnthropicMessages,
	activeEffort: AnthropicEffort,
): Array<MessageParam | EffortMessage> {
	const messages: Array<MessageParam | EffortMessage> = [];
	for (let index = 0; index < converted.messages.length; index++) {
		const historicalEffort = converted.assistantLevels.get(index);
		if (historicalEffort !== undefined) {
			messages.push({ role: "system", content: [], output_config: { effort: historicalEffort } });
		}
		messages.push(converted.messages[index]);
	}
	messages.push({ role: "system", content: [], output_config: { effort: activeEffort } });
	return messages;
}

function shouldUseFineGrainedToolStreamingBeta(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
): boolean {
	return getCurrentTools(context.messages).length > 0 && !getAnthropicCompat(model).supportsEagerToolInputStreaming;
}

type ToolSchemaObject = {
	type?: string | string[];
	properties?: Record<string, unknown>;
	required?: string[];
	additionalProperties?: unknown;
	anyOf?: ToolSchemaObject[];
	$defs?: unknown;
	definitions?: unknown;
};

function projectObjectUnionForAnthropic(
	schema: ToolSchemaObject,
): { properties: Record<string, unknown>; required: string[] } | undefined {
	if (schema.properties !== undefined || !Array.isArray(schema.anyOf) || schema.anyOf.length === 0) return undefined;
	const branches = schema.anyOf;
	if (
		!branches.every(
			(branch) =>
				(branch.type === undefined ||
					branch.type === "object" ||
					(Array.isArray(branch.type) &&
						branch.type.length > 0 &&
						branch.type.every((type) => type === "object"))) &&
				branch.properties !== undefined,
		)
	)
		return undefined;

	const variantsByKey = new Map<string, unknown[]>();
	for (const branch of branches) {
		for (const [key, propertySchema] of Object.entries(branch.properties ?? {})) {
			const variants = variantsByKey.get(key);
			if (variants === undefined) {
				variantsByKey.set(key, [propertySchema]);
				continue;
			}
			const serialized = JSON.stringify(propertySchema);
			if (!variants.some((variant) => variant === propertySchema || JSON.stringify(variant) === serialized)) {
				variants.push(propertySchema);
			}
		}
	}

	const properties: Record<string, unknown> = Object.fromEntries(
		[...variantsByKey].flatMap(([key, variants]) => {
			const first = variants[0];
			return first === undefined ? [] : [[key, variants.length === 1 ? first : { anyOf: variants }]];
		}),
	);

	return {
		properties,
		required: (branches[0]?.required ?? []).filter((key) =>
			branches.every((branch) => (branch.required ?? []).includes(key)),
		),
	};
}

function convertTools(
	tools: Tool[],
	isOAuthToken: boolean,
	supportsEagerToolInputStreaming: boolean,
	supportsStrictTools: boolean,
	cacheControl?: CacheControlEphemeral,
	disablePreferredStrictTools = false,
): BetaTool[] {
	if (!tools) return [];

	return tools.map((tool, index) => {
		const strict =
			disablePreferredStrictTools && prefersJsonSchemaStrictSampling(tool)
				? undefined
				: resolveJsonSchemaStrictSampling(tool, supportsStrictTools, ANTHROPIC_STRICT_JSON_SCHEMA_PROFILE);
		const parameters = getJsonSchemaToolParameters(tool, strict, ANTHROPIC_STRICT_JSON_SCHEMA_PROFILE);
		const schema = parameters as ToolSchemaObject;
		// Anthropic rejects top-level combinators, so project object-union fields for advertising only.
		// Local runtime validation still enforces the complete authored union without mutating it.
		const projectedUnion = projectObjectUnionForAnthropic(schema);
		const legacyInputSchema = {
			type: "object" as const,
			properties: projectedUnion?.properties ?? schema.properties ?? {},
			required: projectedUnion?.required ?? schema.required ?? [],
			// Keep shared definitions so property $refs still resolve, and additionalProperties so the
			// model knows whether extra arguments are allowed. Other root keywords stay out:
			// Anthropic rejects root anyOf/oneOf/allOf with a 400.
			...(schema.additionalProperties === undefined ? {} : { additionalProperties: schema.additionalProperties }),
			...(schema.$defs === undefined ? {} : { $defs: schema.$defs }),
			...(schema.definitions === undefined ? {} : { definitions: schema.definitions }),
		};
		const inputSchema =
			strict === true && projectedUnion === undefined
				? {
						...(parameters as Record<string, unknown>),
						...legacyInputSchema,
					}
				: legacyInputSchema;

		return {
			name: isOAuthToken ? toClaudeCodeName(tool.name) : tool.name,
			description: tool.description,
			...(supportsEagerToolInputStreaming ? { eager_input_streaming: true } : {}),
			...(strict === true ? { strict: true } : {}),
			input_schema: inputSchema,
			...(cacheControl && index === tools.length - 1 ? { cache_control: cacheControl } : {}),
		};
	});
}

function mapStopReason(
	reason: Anthropic.Messages.StopReason | string,
	stopDetails?: RefusalStopDetails | null,
): { stopReason: StopReason; errorMessage?: string } {
	switch (reason) {
		case "end_turn":
			return { stopReason: "stop" };
		case "max_tokens":
			return { stopReason: "length" };
		case "tool_use":
			return { stopReason: "toolUse" };
		case "refusal":
			return {
				stopReason: "error",
				errorMessage: stopDetails?.explanation || `The model refused to complete the request`,
			};
		case "pause_turn": // Stop is good enough -> resubmit
			return { stopReason: "stop" };
		case "stop_sequence":
			return { stopReason: "stop" }; // We don't supply stop sequences, so this should never happen
		case "sensitive": // Content flagged by safety filters (not yet in SDK types)
			return { stopReason: "error", errorMessage: "Provider stopped with: sensitive" };
		default:
			// Handle unknown stop reasons gracefully (API may add new values)
			throw new Error(`Unhandled stop reason: ${reason}`);
	}
}
