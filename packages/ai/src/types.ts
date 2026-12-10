import type { TelemetryContext } from "@bastani/atomic-telemetry";
import type { AnthropicOptions, AnthropicThinkingDisplay } from "./api/anthropic-messages.ts";
import type { AzureOpenAIResponsesOptions } from "./api/azure-openai-responses.ts";
import type { BedrockOptions } from "./api/bedrock-converse-stream.ts";
import type { GoogleOptions } from "./api/google-generative-ai.ts";
import type { GoogleInteractionsOptions } from "./api/google-interactions.ts";
import type { GoogleVertexOptions } from "./api/google-vertex.ts";
import type { MistralOptions } from "./api/mistral-conversations.ts";
import type { OpenAICodexResponsesOptions } from "./api/openai-codex-responses.ts";
import type { OpenAICompletionsOptions } from "./api/openai-completions.ts";
import type { OpenAIImagesOptions } from "./api/openai-images-options.ts";
import type { OpenAIResponsesOptions } from "./api/openai-responses.ts";
import type { PiMessagesOptions } from "./api/pi-messages.ts";
import type { ImageGenerationErrorData } from "./image-generation-error.ts";
import type {
	AnthropicMessagesCompat,
	BedrockCompat,
	MistralConversationsCompat,
	OpenAICompletionsCompat,
	OpenAIResponsesCompat,
	SystemOneCompat,
} from "./providers/compat-schema.ts";
import type {
	CacheRetention,
	ModelCost,
	ModelInputLimits,
	ModelInputModality,
	ModelPromptCache,
	ModelThinkingLevel,
	ThinkingLevel,
	ThinkingLevelMap,
} from "./providers/model-schema.ts";
import type { AssistantMessageDiagnostic } from "./utils/diagnostics.ts";
import type { AssistantMessageEventStream } from "./utils/event-stream.ts";
import type { ClientIdentity } from "./utils/identity.ts";

export type {
	AnthropicAllowedFallbackModel,
	AnthropicMessagesCompat,
	BedrockCompat,
	ChatTemplateKwargValue,
	MistralConversationsCompat,
	OpenAICompletionsCompat,
	OpenAIResponsesCompat,
	OpenRouterRouting,
	SessionAffinityFormat,
	SystemOneCompat,
	ThinkingTokenBudgetField,
	VercelGatewayRouting,
} from "./providers/compat-schema.ts";
export type {
	CacheRetention,
	ModelCost,
	ModelCostRates,
	ModelCostTier,
	ModelImageInputLimits,
	ModelImageResizeOptions,
	ModelInputLimits,
	ModelInputModality,
	ModelPromptCache,
	ModelThinkingLevel,
	ThinkingLevel,
	ThinkingLevelMap,
} from "./providers/model-schema.ts";
export type { AssistantMessageEventStream } from "./utils/event-stream.ts";

export type KnownApi =
	| "openai-completions"
	| "mistral-conversations"
	| "openai-responses"
	| "azure-openai-responses"
	| "openai-codex-responses"
	| "anthropic-messages"
	| "bedrock-converse-stream"
	| "google-generative-ai"
	| "google-vertex"
	| "google-interactions"
	| "pi-messages";

export type Api = KnownApi | (string & {});

export type KnownImageApi = "openrouter-images" | "openai-images";

export type ImageApi = KnownImageApi | (string & {});

export type KnownClassifierApi =
	| "typesafe-system-one"
	| "cloudflare-workers-ai-system-one"
	| "llama-cpp-classify"
	| "openai-decisions"
	| "google-decisions";

export type ClassifierApi = KnownClassifierApi | (string & {});

export type CompactorApi = string;

export type KnownProvider =
	| "amazon-bedrock"
	| "ant-ling"
	| "anthropic"
	| "anthropic-api"
	| "google"
	| "google-ai-ultra"
	| "google-decisions"
	| "google-vertex"
	| "openai"
	| "openai-api"
	| "azure"
	| "azure-openai-responses"
	| "openai-codex"
	| "openai-decisions"
	| "openai-images"
	| "typesafe"
	| "morph"
	| "nvidia"
	| "deepseek"
	| "github-copilot"
	| "xai"
	| "groq"
	| "cerebras"
	| "openrouter"
	| "vercel-ai-gateway"
	| "zai"
	| "zai-coding-cn"
	| "mistral"
	| "minimax"
	| "minimax-cn"
	| "moonshotai"
	| "moonshotai-cn"
	| "huggingface"
	| "fireworks"
	| "together"
	| "baseten"
	| "opencode"
	| "opencode-go"
	| "kimi-coding"
	| "meta"
	| "cloudflare-workers-ai"
	| "cloudflare-ai-gateway"
	| "qwen-token-plan"
	| "qwen-token-plan-cn"
	| "qwen-token-plan-individual"
	| "qwen-token-plan-individual-cn"
	| "xiaomi"
	| "xiaomi-token-plan-cn"
	| "xiaomi-token-plan-ams"
	| "xiaomi-token-plan-sgp";
export type ProviderId = KnownProvider | string;

export type ToolChoice = "auto" | "none";
export type SamplingParams = Record<string, unknown>;
export type SamplingParamsByThinkingLevel = Partial<Record<ModelThinkingLevel, SamplingParams>>;
/** Token budgets for each thinking level (token-based providers only) */
export interface ThinkingBudgets {
	minimal?: number;
	low?: number;
	medium?: number;
	high?: number;
}

// Base options all providers share
export type Transport = "sse" | "websocket" | "websocket-cached" | "auto";

/** Provider-scoped environment overrides. Values take precedence over process.env. */
export type ProviderEnv = Record<string, string>;
export type ProviderHeaders = Record<string, string | null>;
export type FetchFunction = typeof globalThis.fetch;

export interface ProviderResponse {
	status: number;
	headers: Record<string, string>;
}

/** Absolute local `performance.now()` timestamp. A timer owner can deliver its own timeout when a retry is refused. */
export type RetryDeadline = number | { readonly at: number; readonly onExpired: () => void };

/** Authentication, HTTP transport, and lifecycle callbacks shared by provider requests. */
export interface ProviderRequestOptions<TModel = Model<Api>> {
	signal?: AbortSignal;
	/** Explicit parent context for telemetry produced by this logical request. */
	telemetryContext?: TelemetryContext;
	apiKey?: string;
	/**
	 * Optional fetch implementation for provider HTTP requests.
	 * Defaults to `globalThis.fetch`. Provider adapters that cannot inject a custom implementation may reject it.
	 * This does not affect WebSocket transports.
	 */
	fetch?: FetchFunction;
	/**
	 * Provider-scoped environment values. These take precedence over process.env for
	 * provider configuration such as regional settings, endpoint placeholders, and
	 * proxy variables.
	 */
	env?: ProviderEnv;
	/**
	 * Optional callback for inspecting or replacing provider payloads before sending.
	 * Return undefined to keep the payload unchanged.
	 */
	onPayload?: (payload: unknown, model: TModel) => unknown | undefined | Promise<unknown | undefined>;
	/**
	 * Optional callback invoked after an HTTP response is received.
	 */
	onResponse?: (response: ProviderResponse, model: TModel) => void | Promise<void>;
	/**
	 * Optional custom HTTP headers to include in API requests.
	 * Merged with provider defaults; caller values override default headers.
	 * On AWS Bedrock these are injected via a Smithy `build`-step middleware so
	 * they are covered by SigV4 signing; reserved headers (`x-amz-*`,
	 * `authorization`, `host`) are silently ignored to preserve SigV4 / bearer auth.
	 * A null value suppresses a provider/API default header with the same name.
	 */
	headers?: ProviderHeaders;
	/**
	 * How the request identifies the calling app: `User-Agent` and provider attribution headers.
	 * Absent fields use pi-ai's defaults: a detailed `User-Agent` and no attribution.
	 */
	identity?: ClientIdentity;
	/**
	 * HTTP request timeout in milliseconds for providers/SDKs that support it.
	 * For example, OpenAI and Anthropic SDK clients default to 10 minutes.
	 */
	timeoutMs?: number;
	/**
	 * Maximum retry attempts for providers/SDKs that support client-side retries.
	 * For example, OpenAI and Anthropic SDK clients default to 2.
	 */
	maxRetries?: number;
	/**
	 * Maximum delay in milliseconds to wait for a retry when the server requests a long wait.
	 * If the server's requested delay exceeds this value, the request fails immediately
	 * with an error containing the requested delay, allowing higher-level retry logic
	 * to handle it with user visibility.
	 * Default: 60000 (60 seconds). Set to 0 to disable the cap.
	 */
	maxRetryDelayMs?: number;
	/**
	 * Do not dispatch a provider retry at or after this absolute `performance.now()` timestamp.
	 * Also ends an admission wait on a retry. Local to the calling process; does not limit the initial
	 * attempt or cancel a request already in flight. Pass `signal` to interrupt active work.
	 */
	retryDeadline?: RetryDeadline;
}

export interface StreamOptions extends ProviderRequestOptions<Model<Api>> {
	/**
	 * Optional callback invoked after an HTTP response is received and before
	 * its body stream is consumed.
	 */
	onResponse?: (response: ProviderResponse, model: Model<Api>) => void | Promise<void>;
	/**
	 * Optional observer for each parsed provider stream event before Pi normalization.
	 * Event data is adapter-owned and must be treated as read-only.
	 * Adapter support is explicit; unsupported adapters do not invoke it.
	 */
	onProviderStreamEvent?: (data: unknown, model: Model<Api>) => void | Promise<void>;
	temperature?: number;
	/**
	 * Arbitrary sampling parameters merged into the request body as-is, after the named request
	 * fields, so keys here override them. Lets custom OpenAI-compatible servers (llama.cpp, vLLM,
	 * SGLang, ...) receive parameters pi does not model, e.g. `top_p`, `top_k`, `min_p`,
	 * `repetition_penalty`. Merged over `Model.samplingParams` per key. Only applied by
	 * OpenAI-compatible adapters (completions, responses, Azure responses); other APIs ignore it.
	 */
	samplingParams?: SamplingParams;
	maxTokens?: number;
	/**
	 * Preferred transport for providers that support multiple transports.
	 * Providers that do not support this option ignore it.
	 */
	transport?: Transport;
	/**
	 * Prompt cache retention preference. Providers map this to their supported values.
	 * Default: "short".
	 */
	cacheRetention?: CacheRetention;
	/**
	 * Optional session identifier for providers that support session-based caching.
	 * Providers can use this to enable prompt caching, request routing, or other
	 * session-aware features. Ignored by providers that don't support it.
	 */
	sessionId?: string;
	/** Stable across retries of one logical request. Used only by adapters with idempotency enabled. */
	logicalRequestId?: string;
	/**
	 * Do not use or record server-side continuation state for this request (for example
	 * Anthropic message threads). Set this for replays such as cache warming, which must not
	 * replace the state of the real conversation. Providers that do not keep continuation
	 * state ignore it.
	 */
	disableContinuation?: boolean;
	/**
	 * WebSocket connect timeout in milliseconds for providers that support
	 * WebSocket transports. This covers the connection/open handshake only;
	 * HTTP/SDK idleness uses `timeoutMs`, while gaps between decoded provider
	 * stream events use `streamDeadlineMs`.
	 */
	websocketConnectTimeoutMs?: number;
	/**
	 * Maximum gap in milliseconds without assistant content progress after a provider stream opens.
	 * Non-empty text, thinking and tool-call deltas, completed blocks and terminal events count as
	 * progress; keepalives, empty deltas and metadata do not. A stalled stream settles as a
	 * retryable transport error, without capping the total duration of a progressing stream.
	 *
	 * Defaults to 300000 ms. `0` (or any non-positive value) disables it.
	 */
	streamDeadlineMs?: number;
	/**
	 * Optional metadata to include in API requests.
	 * Providers extract the fields they understand and ignore the rest.
	 * For example, Anthropic uses `user_id` for abuse tracking and rate limiting.
	 */
	metadata?: Record<string, unknown>;
}

export type ProviderStreamOptions = StreamOptions & Record<string, unknown>;

export interface DeferredFetchOptions extends ProviderRequestOptions<Model<Api>> {
	/**
	 * Maximum provider long-poll duration in milliseconds.
	 * Defaults to 0, which performs one status check.
	 */
	wait?: number;
}

/** Request options for best-effort deferred-response cancellation. */
export type DeferredCancelOptions = ProviderRequestOptions<Model<Api>>;

/**
 * Maps known APIs to their full provider-specific stream option types.
 * Type-only imports from API implementation modules are erased at emit, so
 * this is tree-shake safe.
 */
export interface ApiOptionsMap {
	"anthropic-messages": AnthropicOptions;
	"openai-completions": OpenAICompletionsOptions;
	"openai-responses": OpenAIResponsesOptions;
	"openai-codex-responses": OpenAICodexResponsesOptions;
	"azure-openai-responses": AzureOpenAIResponsesOptions;
	"google-generative-ai": GoogleOptions;
	"google-vertex": GoogleVertexOptions;
	"google-interactions": GoogleInteractionsOptions;
	"mistral-conversations": MistralOptions;
	"bedrock-converse-stream": BedrockOptions;
	"pi-messages": PiMessagesOptions;
}

/**
 * Full stream options for an API. Known APIs resolve to their concrete option
 * type; custom API strings fall back to the generic shape.
 */
export type ApiStreamOptions<TApi extends Api> = TApi extends keyof ApiOptionsMap
	? ApiOptionsMap[TApi]
	: StreamOptions & Record<string, unknown>;

/**
 * The uniform stream contract of an API implementation module: every module
 * under `src/api/` exports `stream` and `streamSimple`; capable modules may also
 * export deferred-response methods. Lazy wrappers (`lazyApi()`) and provider
 * factories pass these around as values. This is the untyped dispatch shape;
 * per-API option typing lives on the implementation modules themselves and on
 * `Provider.stream()` via `ApiStreamOptions`.
 */
export interface ProviderStreams {
	stream(model: Model<Api>, context: TranscriptContext, options?: StreamOptions): AssistantMessageEventStream;
	streamSimple(
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream;
	fetchDeferred?(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: DeferredFetchOptions,
	): AssistantMessageEventStream;
	cancelDeferred?(model: Model<Api>, handle: DeferredHandle, options?: DeferredCancelOptions): Promise<void>;
}

/**
 * The uniform contract of an image-generation API implementation module:
 * every image API module under `src/api/` exports exactly `generateImages`,
 * so the module itself satisfies this interface. Lazy wrappers and
 * `createProvider({ images })` pass these around as values.
 */
export interface ProviderImages {
	generateImages(
		model: ImageModel<ImageApi>,
		context: ImagesContext,
		options?: ImagesOptions,
	): Promise<AssistantImages>;
}

/** The uniform contract implemented by classifier API modules. */
export interface ProviderClassifier {
	classify(
		model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
		options?: ClassifierOptions,
	): Promise<ClassifierResult>;
}

export interface ClassifierOptions extends ProviderRequestOptions<ClassifierModel<ClassifierApi>> {
	/**
	 * Divides the answer logits by this value before they are normalized into probabilities.
	 * Values above 1 soften the distribution; values below 1 sharpen it. Must be positive.
	 * APIs that cannot apply it ignore it.
	 */
	temperature?: number;
}

export interface ImagesOptions extends ProviderRequestOptions<ImageModel<ImageApi>> {
	/**
	 * Optional metadata to include in API requests.
	 * Providers extract the fields they understand and ignore the rest.
	 */
	metadata?: Record<string, unknown>;
}

export type ProviderImagesOptions = ImagesOptions & Record<string, unknown>;

/**
 * Maps known image APIs to their request option types, like `ApiOptionsMap`
 * does for chat APIs.
 */
export interface ImageApiOptionsMap {
	"openrouter-images": ImagesOptions;
	"openai-images": OpenAIImagesOptions;
}

/**
 * Request options for an image API. Known APIs resolve to their concrete option
 * type; custom API strings fall back to the generic shape.
 */
export type ImageApiOptions<TApi extends ImageApi> = TApi extends keyof ImageApiOptionsMap
	? ImageApiOptionsMap[TApi]
	: ProviderImagesOptions;

// Unified options with reasoning passed to streamSimple() and completeSimple()
export interface SimpleStreamOptions extends StreamOptions {
	/** Provider-neutral tool selection for simple requests. When omitted, adapters use provider-specific behavior. */
	toolChoice?: ToolChoice;
	reasoning?: ThinkingLevel;
	/** Override progress vs. reasoning display on supported Anthropic models. */
	anthropicThinkingDisplay?: AnthropicThinkingDisplay;
	/** Ask a capable provider to return a durable handle and continue the request asynchronously. */
	deferred?: boolean | { window?: "15m" | "1h" | "24h" };
	/** Custom token budgets for thinking levels (token-based providers only) */
	thinkingBudgets?: ThinkingBudgets;
}

// Generic StreamFunction with typed options.
//
// Contract:
// - Receives a normalized transcript: the system prompt and tools live in the
//   leading system message, never on the context itself.
// - Must return an AssistantMessageEventStream.
// - Direct streamSimple() calls may throw synchronously when request auth is
//   missing. Once a stream is returned, request/model/runtime failures should
//   be encoded in the stream, not thrown.
// - Error termination must produce an AssistantMessage with stopReason
//   "error" or "aborted" and errorMessage, emitted via the stream protocol.
export type StreamFunction<TApi extends Api = Api, TOptions extends StreamOptions = StreamOptions> = (
	model: Model<TApi>,
	context: TranscriptContext,
	options?: TOptions,
) => AssistantMessageEventStream;

export type ImagesFunction<TOptions extends ImagesOptions = ImagesOptions> = (
	model: ImageModel<ImageApi>,
	context: ImagesContext,
	options?: TOptions,
) => Promise<AssistantImages>;

export type ClassifierFunction<TOptions extends ClassifierOptions = ClassifierOptions> = (
	model: ClassifierModel<ClassifierApi>,
	context: ClassifierContext,
	options?: TOptions,
) => Promise<ClassifierResult>;

export interface TextSignatureV1 {
	v: 1;
	id: string;
	phase?: "commentary" | "final_answer";
}

export interface TextContent {
	type: "text";
	text: string;
	textSignature?: string; // e.g., for OpenAI responses, message metadata (legacy id string or TextSignatureV1 JSON)
	/** Visible Anthropic progress update, replayed as a thinking block with this signature. */
	anthropicProgressSignature?: string;
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	thinkingSignature?: string; // Provider-specific opaque or serialized reasoning replay data
	/** When true, the thinking content was redacted by safety filters. The opaque
	 *  encrypted payload is stored in `thinkingSignature` so it can be passed back
	 *  to the API for multi-turn continuity. */
	redacted?: boolean;
}

/**
 * Boundary marker emitted by Anthropic server-side fallback, where one model's output gives way
 * to the next after a classifier refusal.
 *
 * This is public content rather than a stream-only event because it must survive the round trip:
 * "Keep it exactly where it appeared. The API uses its position to validate the thinking blocks
 * around it, so a request that echoes thinking blocks from both sides of the boundary is rejected
 * if the block is omitted or moved."
 * https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback
 */
export interface FallbackContent {
	type: "fallback";
	/** The model that declined. Echoes the model string sent when the declining hop is the request's own model. */
	fromModel: string;
	/** Resolved id of the model that continues. Always present. */
	toModel: string;
}

export interface ImageContent {
	type: "image";
	data: string; // base64 encoded image data
	mimeType: string; // e.g., "image/jpeg", "image/png"
}

/**
 * A document sent as model input, currently PDF only.
 *
 * Anthropic documents PDF as a platform capability — "All active models support PDF processing" —
 * routed through the same vision path as images, so it is not a per-model modality. A model
 * advertises it through `Model.input` containing `"pdf"`, which generated metadata sets only for
 * the runtimes that can actually serialize a document block. Providers that cannot are sent a
 * visible placeholder instead, exactly as they are for images they cannot accept.
 * https://platform.claude.com/docs/en/build-with-claude/pdf-support
 */
export interface DocumentContent {
	type: "document";
	/** Base64-encoded document bytes. Amazon Bedrock takes raw bytes and decodes this itself. */
	data: string;
	/**
	 * The only media type either serializer implements. It is a literal rather than `string`
	 * because both paths hardcode PDF — the Anthropic block emits `BetaBase64PDFSource`, whose
	 * `media_type` is itself a fixed literal, and Bedrock emits `DocumentFormat.PDF` — so a wider
	 * type would let a caller label arbitrary bytes as a PDF. Widening this union later is
	 * non-breaking; narrowing it after release would not be. Note that adding a format is not a
	 * media-type swap on the Anthropic side: plain text needs a structurally different source
	 * variant (`BetaPlainTextSource`, `type: "text"`), and Bedrock's `doc`/`docx`/`xls`/`xlsx`/
	 * `csv`/`html`/`md` formats have no Anthropic source variant at all.
	 */
	mimeType: "application/pdf";
	/**
	 * Optional caller-supplied label. Amazon Bedrock requires a name and warns that it "is
	 * vulnerable to prompt injections", so the Bedrock path sanitizes this to the characters AWS
	 * permits and falls back to a neutral generated name.
	 */
	name?: string;
}

export interface ToolCall {
	type: "toolCall";
	id: string;
	name: string;
	arguments: JsonObject;
	thoughtSignature?: string; // Google-specific: opaque signature for reusing thought context
	/** OpenAI Responses namespace for calls to dynamically loaded or namespaced tools. */
	namespace?: string;
	argumentsError?: string;
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** Subset of `cacheWrite` written with 1h retention. Anthropic and Bedrock report this split. */
	cacheWrite1h?: number;
	/**
	 * Reasoning/thinking tokens, when the provider reports them. This is a subset of
	 * `output`: `output` already includes these tokens. Set to a number (possibly 0) by
	 * providers that expose a reasoning breakdown; left undefined by providers that don't.
	 */
	reasoning?: number;
	totalTokens: number;
	cost: {
		/** Catalog-derived input cost. */
		input: number;
		/** Catalog-derived output cost. */
		output: number;
		/** Catalog-derived cache-read cost. */
		cacheRead: number;
		/** Catalog-derived cache-write cost. */
		cacheWrite: number;
		/** Best available total: provider-reported billed cost when supported, otherwise the catalog estimate. */
		total: number;
		/** True when `total` is the billed cost reported by the provider. False when it is a catalog estimate; absent also means false. */
		totalFromProvider?: boolean;
	};
}

export type StopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

type IsAny<T> = 0 extends 1 & T ? true : false;
type IsExactlyJsonValue<T> = [T] extends [JsonValue] ? ([JsonValue] extends [T] ? true : false) : false;
type IsJsonProperty<T> =
	IsAny<T> extends true
		? false
		: unknown extends T
			? false
			: [Exclude<T, undefined>] extends [never]
				? true
				: IsJsonCompatible<Exclude<T, undefined>>;
type InvalidJsonKeys<T extends object> = {
	[TKey in keyof T]-?: TKey extends string | number ? (IsJsonProperty<T[TKey]> extends true ? never : TKey) : TKey;
}[keyof T];
type IsJsonCompatible<T> =
	IsAny<T> extends true
		? false
		: unknown extends T
			? false
			: IsExactlyJsonValue<T> extends true
				? true
				: T extends null | boolean | number | string
					? true
					: T extends undefined
						? false
						: T extends readonly (infer TItem)[]
							? IsJsonCompatible<TItem>
							: T extends (...args: never[]) => unknown
								? false
								: T extends object
									? [InvalidJsonKeys<T>] extends [never]
										? true
										: false
									: false;

/** The JSON representation of a typed in-memory value. Optional object properties remain optional. */
export type JsonRepresentation<T> =
	IsAny<T> extends true
		? JsonValue
		: unknown extends T
			? JsonValue
			: [T] extends [JsonValue]
				? T
				: T extends readonly unknown[]
					? { [TKey in keyof T]: JsonRepresentation<Exclude<T[TKey], undefined>> }
					: T extends object
						? { [TKey in keyof T]: JsonRepresentation<Exclude<T[TKey], undefined>> }
						: never;

export interface DeferredHandle {
	provider: string;
	modelId: string;
	api: string;
	/** Provider token, such as a response id or batch id plus row id. */
	id: string;
	expiresAt?: number;
	pollAfterMs?: number;
	/** Provider conversion data required to reconstruct the final assistant message. */
	data?: JsonValue;
}

/**
 * System instructions and tool declarations at one point in the transcript.
 *
 * The leading system message is the system prompt. Later system messages change it:
 * `content` adds instructions from that point on, `sections` replace or remove named
 * prompt sections, and `toolsAdded`/`toolsRemoved` change the tool set. Replaying
 * every system message in order yields the current prompt and tools. Providers that
 * accept system messages mid-conversation send each one in place; other providers
 * rebuild the leading system message from the replayed state.
 */
export interface SystemMessage {
	role: "system";
	/** Instruction text. On the leading message this is the base prompt; later, additional instructions. */
	content: string | TextContent[];
	/**
	 * Named, ordered prompt sections rendered verbatim after `content`. The leading message
	 * declares them; later messages replace sections by name, and `null` removes one. Keep
	 * each section self-delimiting (a tag, a heading) so the model can relate an update to
	 * the original. Avoid integer-like names; JSON objects reorder those.
	 */
	sections?: Record<string, string | null>;
	/** Complete definitions of tools that become available at this point. */
	toolsAdded?: Tool[];
	/** Tools that stop being available at this point. */
	toolsRemoved?: ToolReference[];
	/**
	 * Earlier requests of the conversation sent `strict: "prefer"` tools without strict schemas because the provider
	 * rejected them for its strict-tool limits; see {@link AssistantMessage.strictToolsDisabled}. A compaction sets it on
	 * the system message it replays, so the choice outlives the replies that recorded it.
	 */
	strictToolsDisabled?: boolean;
	timestamp: number; // Unix timestamp in milliseconds
}

export interface UserMessage {
	role: "user";
	content: string | (TextContent | ImageContent | DocumentContent)[];
	/**
	 * Request-time hint, never stored: the request gets a prompt-cache breakpoint at the end of the input sent up to and
	 * including this message. Callers set it on a copy for one request, such as the first request of a resumed
	 * session, so a cached prefix is found however much new input follows it. Providers with explicit breakpoints
	 * honor it; others ignore it.
	 */
	cacheBreakpoint?: boolean;
	timestamp: number; // Unix timestamp in milliseconds
}

export interface AssistantMessage {
	role: "assistant";
	content: (TextContent | ThinkingContent | ToolCall | FallbackContent)[];
	api: Api;
	provider: ProviderId;
	model: string;
	responseModel?: string; // Concrete model reported by the provider, when reported. May equal the requested `model`
	responseId?: string; // Provider-specific response/message identifier when the upstream API exposes one
	/** Exact provider-native effort level used for this response. Absent for legacy or unmanaged responses. */
	providerThinkingLevel?: string;
	/**
	 * Thinking budget in tokens that the request's thinking level resolved to, before it was fitted under the context
	 * window. Recorded by agents so a resumed session asks for the same budget as the session it continues.
	 */
	requestedThinkingBudget?: number;
	/** Thinking budget in tokens the request sent, when the model thinks within a fixed budget. */
	thinkingBudgetTokens?: number;
	/**
	 * The request sent `strict: "prefer"` tools without strict schemas because an earlier request of the session
	 * exceeded the provider's strict-tool limits. A resumed session keeps that choice, as the session it continues did.
	 */
	strictToolsDisabled?: boolean;
	diagnostics?: AssistantMessageDiagnostic[]; // Redacted provider/runtime diagnostics for failures and recoveries.
	usage: Usage;
	stopReason: StopReason;
	deferred?: DeferredHandle;
	errorMessage?: string;
	/** Server-requested retry delay in ms (`Retry-After` or a body `retry_after`), when the provider sent one. */
	retryAfterMs?: number;
	rawStopReason?: string;
	/**
	 * Provider indication of whether the model explicitly ended its turn.
	 * Preserved for debugging and does not currently affect agent control flow.
	 */
	endTurn?: boolean;
	timestamp: number; // Unix timestamp in milliseconds
	durationMs?: number;
	/** See {@link UserMessage.cacheBreakpoint}. */
	cacheBreakpoint?: boolean;
}

/** A tool call made by another tool, such as a codemode script. */
export interface NestedToolCallRecord {
	id: string;
	name: string;
	/** Omitted when over the size limits. */
	arguments?: JsonObject;
	/** UTF-8 JSON size when arguments are omitted. */
	argumentsBytes?: number;
	status: "ok" | "error" | "unfinished";
	durationMs?: number;
	error?: string;
}

/** Bounded nested-call record. Results are not recorded. */
export interface NestedToolCalls {
	calls: NestedToolCallRecord[];
	complete: boolean;
}

export type ToolResultMessage<TDetails = JsonValue> =
	IsJsonCompatible<TDetails> extends true
		? {
				role: "toolResult";
				toolCallId: string;
				toolName: string;
				content: (TextContent | ImageContent)[]; // Supports text and images
				details?: JsonRepresentation<TDetails>;
				/** Usage from the tool execution itself, if available. Not part of main LLM context accounting. */
				usage?: Usage;
				/** Nested calls retained in the session, not sent to the model. */
				nestedCalls?: NestedToolCalls;
				isError: boolean;
				timestamp: number; // Unix timestamp in milliseconds
				durationMs?: number;
				/** See {@link UserMessage.cacheBreakpoint}. */
				cacheBreakpoint?: boolean;
			}
		: never;

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;

/** Role of an input image of an image request. Images without a role are the base image and references. */
export type ImagesInputImageRole = "markup" | "mask";

/**
 * An image of an image request. Without a `role`, the first image is the base image to edit and the
 * rest are references. A `markup` image is a transparent annotation layer and a `mask` image an
 * alpha-channel mask; both apply to the first image. `openai-images` honors roles.
 */
export interface ImagesInputImage extends ImageContent {
	role?: ImagesInputImageRole;
}

export type ImagesInputContent = TextContent | ImagesInputImage;
export type ImagesOutputContent = TextContent | ImageContent;

export interface ImagesContext {
	input: ImagesInputContent[];
}

export type ImagesStopReason = "stop" | "error" | "aborted";

export interface AssistantImages {
	api: ImageApi;
	provider: ProviderId;
	model: string;
	output: ImagesOutputContent[];
	responseId?: string;
	usage?: Usage;
	/** The model that authored an SVG result: the one the API reports, else the `svg.model` the request sent. */
	svgModel?: string;
	stopReason: ImagesStopReason;
	errorMessage?: string;
	/** Typed form of `errorMessage` when the failure is classified. Rebuild it with `imageGenerationErrorFromData()`. */
	error?: ImageGenerationErrorData;
	timestamp: number; // Unix timestamp in milliseconds
}

export interface ClassifierChoiceQuestion {
	type: "choice";
	instructions: string;
	criteria: Record<string, string>;
}

export interface ClassifierScoreQuestion {
	type: "score";
	instructions: string;
	criteria: string[];
}

export interface ClassifierBoolQuestion {
	type: "bool";
	instructions: string;
	criteria: { true: string; false: string };
}

export type ClassifierQuestion = ClassifierChoiceQuestion | ClassifierScoreQuestion | ClassifierBoolQuestion;

export interface ClassifierContext {
	state: JsonObject;
	/**
	 * Images judged together with `state`. Only models whose `input` includes `"image"` accept them;
	 * other models return an error result.
	 */
	images?: ImageContent[];
	questions: Record<string, ClassifierQuestion>;
}

export interface ClassifierChoiceAnswer {
	type: "choice";
	choice: string;
	probabilities: Record<string, number>;
	confidence: number;
}

export interface ClassifierScoreAnswer {
	type: "score";
	score: number;
	confidence: number;
}

export interface ClassifierBoolAnswer {
	type: "bool";
	probability: number;
}

export type ClassifierAnswer = ClassifierChoiceAnswer | ClassifierScoreAnswer | ClassifierBoolAnswer;
export type ClassifierStopReason = "stop" | "error" | "aborted";

export interface ClassifierResult {
	api: ClassifierApi;
	provider: ProviderId;
	model: string;
	answers: Record<string, ClassifierAnswer>;
	/** Token usage and cost at the model's catalog price, when reported. */
	usage?: Usage;
	stopReason: ClassifierStopReason;
	errorMessage?: string;
	/** HTTP status and error code when reported by the classifier transport. */
	status?: number;
	code?: string;
	/** Server-requested retry delay in milliseconds. */
	retryAfterMs?: number;
	timestamp: number; // Unix timestamp in milliseconds
}

import type { TSchema } from "typebox";

/** OpenAI grammar variants for constrained sampling. */
export type GrammarFormat = "openai_lark" | "openai_regex";

export type GrammarVariants = Partial<Record<GrammarFormat, string>>;

/**
 * Optional provider-side constrained sampling configs for a tool.
 *
 * The `json_schema` value roughly maps to the concept of `strict` in APIs which is
 * implemented as json-schema constrained sampling by APIs. Grammar variants let
 * callers provide provider-specific encodings of the same intended language.
 */
export type ConstrainedSamplingConfig =
	| {
			type: "json_schema";
			strict: "prefer" | "require";
	  }
	| {
			type: "grammar";
			variants: GrammarVariants;
	  };

/**
 * A tool the model may call. `parameters` is the JSON Schema of its arguments: a TypeBox schema (the default type, which
 * also types the arguments through TypeBox's `Static`), a schema from `@bastani/atomic-schema`'s builders, or any
 * plain JSON Schema object such as an MCP server's.
 */
export interface Tool<TParameters extends object = TSchema> {
	name: string;
	description: string;
	parameters: TParameters;
	constrainedSampling?: false | ConstrainedSamplingConfig;
}

export interface ToolReference {
	name: string;
}

/**
 * Request input accepted by the public stream entry points (`Models.stream()`,
 * `streamSimple()`, ...). `systemPrompt` and `tools` are shorthand for a leading
 * system message; `normalizeContext()` folds them into one before the request
 * reaches a provider.
 */
export interface Context {
	systemPrompt?: string;
	messages: Message[];
	tools?: Tool[];
}

declare const transcriptContextBrand: unique symbol;

/**
 * Normalized request context passed to providers and API implementations. The
 * prompt and tool declarations are carried by the transcript's system messages.
 * Only `normalizeContext()` produces this type, so a raw `Context` cannot reach
 * provider code by accident.
 */
export type TranscriptContext = {
	messages: Message[];
	readonly [transcriptContextBrand]: true;
};

/**
 * Event protocol for AssistantMessageEventStream.
 *
 * Successful streams emit `start` before partial updates and terminate with
 * `done`. A stream may terminate directly with `error` when request setup fails
 * before generation starts; after `start`, failures also terminate with `error`.
 * Direct `streamSimple()` calls throw synchronously when request auth is missing.
 * Updates and `done` must never appear before `start`.
 *
 * Tool-call arguments at `toolcall_start` are provider-specific;
 * `toolcall_delta` carries subsequent JSON updates.
 */
export type AssistantMessageEvent =
	| { type: "start"; partial: AssistantMessage }
	| { type: "text_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "thinking_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "toolcall_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
	| {
			type: "done";
			reason: Extract<StopReason, "stop" | "length" | "toolUse" | "deferred">;
			message: AssistantMessage;
	  }
	| { type: "error"; reason: Extract<StopReason, "aborted" | "error">; error: AssistantMessage };

/** Service tiers a model can advertise beyond standard processing. */
export type ModelServiceTierId = "priority" | "ultrafast";

/**
 * A service tier a model advertises, following Codex's `ModelInfo.service_tiers`, with the provider's
 * published per-million-token rates for that tier.
 *
 * Adapters send a tier only when the model advertises it. `flex` is an API request option and needs
 * no advertisement.
 */
export interface ModelServiceTier {
	id: ModelServiceTierId;
	cost: ModelCost;
}

/**
 * Explicit routing metadata that marks a model as the fast-inference variant of another model.
 *
 * Presence of this field — never a `-fast` name suffix — is what gives a model fast semantics.
 * A provider, `models.json` custom model, or extension may own an exact `<base>-fast` ID without
 * this metadata, in which case it is an ordinary model and routes exactly as it is declared.
 */
export interface ModelFastRoute {
	/** Canonical ID of the normal-speed model this variant pairs with, in the same provider. */
	baseModelId: string;
	/** Model ID to send upstream. OpenAI-style routing keeps the base ID; a provider with real fast siblings sends its own ID. */
	upstreamModelId: string;
	/** Service tier to send with the request. Set only for providers that route fast traffic through an OpenAI-style tier. */
	serviceTier?: ModelServiceTierId;
	/** Anthropic inference speed to send with the request. Set only for Claude models that support fast mode. */
	speed?: "fast";
}

/** Fields shared by every catalog entry, regardless of what you can do with it. */
export interface BaseModel<TApi extends string> {
	id: string;
	name: string;
	api: TApi;
	provider: ProviderId;
	baseUrl: string;
	input: ModelInputModality[];
	/** Provider input limits and cache-safe preprocessing metadata. */
	inputLimits?: ModelInputLimits;
	cost: ModelCost;
	headers?: Record<string, string>;
}

/** Chat model: usable with `stream()` and friends. */
export interface Model<TApi extends Api> extends BaseModel<TApi> {
	/**
	 * Optional: chat is the default model type, so models without `type` are chat
	 * models. Narrow mixed model lists with `isModelType()` instead of comparing
	 * `type` directly.
	 */
	type?: "chat";
	reasoning: boolean;
	/**
	 * Maps pi thinking levels to provider/model-specific values.
	 * Missing keys use provider defaults. null marks a level as unsupported.
	 */
	thinkingLevelMap?: ThinkingLevelMap;
	/** Prompt cache lifetimes per retention tier. Unset when the provider's cache behavior is unknown. */
	promptCache?: ModelPromptCache;
	contextWindow: number;
	maxTokens: number;
	/** Default sampling parameters for this model. See {@link StreamOptions.samplingParams}; per-request keys override these. */
	samplingParams?: SamplingParams;
	/** Sampling parameter overrides selected by the effective pi thinking level. */
	samplingParamsByThinkingLevel?: SamplingParamsByThinkingLevel;
	/**
	 * Marks this model as the fast-inference variant of {@link ModelFastRoute.baseModelId} and carries the
	 * upstream routing it needs. Absent on every normal model.
	 */
	fastRoute?: ModelFastRoute;
	/**
	 * Set on a model the provider found in the account's own model list rather than in its built-in
	 * catalog. Its metadata comes from that list, so `modelOverrides` can correct it.
	 */
	discovered?: boolean;
	/**
	 * Service tiers this model advertises. When set, the Codex adapter sends only advertised tiers.
	 * When unset, the model carries no tier metadata and only Ultrafast is withheld.
	 */
	serviceTiers?: ModelServiceTier[];
	/** Compatibility overrides for OpenAI-compatible APIs. If not set, auto-detected from baseUrl. */
	compat?: TApi extends "openai-completions"
		? OpenAICompletionsCompat
		: TApi extends "openai-responses" | "azure-openai-responses" | "openai-codex-responses"
			? OpenAIResponsesCompat
			: TApi extends "anthropic-messages"
				? AnthropicMessagesCompat
				: TApi extends "bedrock-converse-stream"
					? BedrockCompat
					: TApi extends "mistral-conversations"
						? MistralConversationsCompat
						: never;
}

/** Optional request features of an image model beyond plain generation and editing. */
export interface ImageModelCapabilities {
	/** The `complexity` option. */
	complexity?: boolean;
	/** An input image with `role: "markup"`. */
	markup?: boolean;
	/** `outputFormat: "svg"`. */
	svg?: boolean;
	/** `outputFormat: "gif"` with `frameCount` and `frameDurationMs`. */
	gif?: boolean;
}

/** Image-generation model: usable with `generateImages()` only. */
export interface ImageModel<TApi extends ImageApi> extends BaseModel<TApi> {
	type: "image";
	/** Optional request features the model supports. A feature that is absent is unsupported and fails validation. */
	capabilities?: ImageModelCapabilities;
	/** Output modalities. Always includes `"image"`; `"text"` means the model can also return text blocks. */
	output: ("text" | "image")[];
}

/** Structured classifier model: usable with `classify()` only. */
export interface ClassifierModel<TApi extends ClassifierApi> extends BaseModel<TApi> {
	type: "classifier";
	contextWindow: number;
	/** Compatibility overrides for System One APIs. If not set, auto-detected from provider, baseUrl, and id. */
	compat?: TApi extends "typesafe-system-one" | "cloudflare-workers-ai-system-one" ? SystemOneCompat : never;
}

/** Dedicated compaction model, excluded from chat model selection. */
export interface CompactorModel<TApi extends CompactorApi = CompactorApi> extends BaseModel<TApi> {
	type: "compactor";
	/** Optional endpoint path appended to `baseUrl` (default: `"/compact"`). Set to `""` to POST directly to `baseUrl`. */
	endpointPath?: string;
	/** API-specific request-body parameters merged into `{ messages, query, model }` for compactor requests. Omit to use the remote API's own defaults. */
	compactionParams?: Record<string, unknown>;
	/** Optional wall-clock timeout in milliseconds for one compactor request (default: 120000). */
	timeoutMs?: number;
	/** Optional upper bound on compacted output in estimated tokens; longer output clears the context instead. No default: omitted means no size limit. */
	maxTokens?: number;
}

/** Model shape for each model type. */
export interface ModelTypeMap {
	chat: Model<Api>;
	image: ImageModel<ImageApi>;
	classifier: ClassifierModel<ClassifierApi>;
	compactor: CompactorModel;
}

/** What a catalog entry is for. Decides which `Models` operation accepts it. */
export type ModelType = keyof ModelTypeMap;

/** Anything a provider can list. Narrow with `isModelType()`. */
export type AnyModel = ModelTypeMap[ModelType];
