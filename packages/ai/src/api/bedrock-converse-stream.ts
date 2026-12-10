import type { ClientRequest } from "node:http";
import type { Agent as HttpsAgent } from "node:https";
import { connect as connectNet, isIP, isIPv6, Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import {
	BedrockRuntimeClient,
	type BedrockRuntimeClientConfig,
	BedrockRuntimeServiceException,
	StopReason as BedrockStopReason,
	type Tool as BedrockTool,
	CachePointType,
	CacheTTL,
	type ContentBlock,
	type ContentBlockDeltaEvent,
	type ContentBlockStartEvent,
	type ContentBlockStopEvent,
	ConversationRole,
	ConverseStreamCommand,
	type ConverseStreamCommandOutput,
	type ConverseStreamMetadataEvent,
	DocumentFormat,
	type ImageBlock,
	ImageFormat,
	type Message,
	type SystemContentBlock,
	type ToolChoice,
	type ToolConfiguration,
	type ToolResultContentBlock,
	ToolResultStatus,
} from "@aws-sdk/client-bedrock-runtime";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import type { BuildMiddleware, DeserializeMiddleware, DocumentType, HttpResponse, MetadataBearer } from "@smithy/types";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { calculateCost } from "../models.ts";
import type {
	Api,
	AssistantMessage,
	CacheRetention,
	DocumentContent,
	ImageContent,
	JsonObject,
	JsonValue,
	Model,
	ProviderEnv,
	ProviderResponse,
	SimpleStreamOptions,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingBudgets,
	ThinkingLevel,
	Tool,
	ToolResultMessage,
} from "../types.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { assertSupportedDocumentMimeType } from "../utils/document-input.ts";
import { normalizeProviderError } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { providerHeadersToRecord } from "../utils/headers.ts";
import { type ClientIdentity, getClientVersion } from "../utils/identity.ts";
import { type InlineImageMimeType, inlineImageMimeType, unsupportedImagePlaceholder } from "../utils/inline-images.ts";
import { resolveHttpProxyUrlForTarget } from "../utils/node-http-proxy.ts";
import { getAtomicEnvValue, getProviderEnvValue } from "../utils/provider-env.ts";
import { DEFAULT_MAX_RETRY_DELAY_MS } from "../utils/provider-retry.ts";
import { withBoundedProviderHooks } from "../utils/provider-stream-hooks.ts";
import { withResponseTimeout } from "../utils/provider-waits/timeout.ts";
import { getProviderRetryAfterMs } from "../utils/retry-hints.ts";
import { sleepForRetry } from "../utils/retry-sleep.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { createStreamDeadline } from "../utils/stream-deadline.ts";
import { recordStreamDeadlineFailure } from "../utils/stream-deadline-failure/diagnostic.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";
import { getSystemMessageText } from "../utils/text.ts";
import { appendThinkingOffFallbackDiagnostic, getThinkingOffFallbackLevel } from "../utils/thinking-off.ts";
import {
	recordProxyConnectionFailure,
	recordTlsCertificateRefusal,
	transportFailure,
} from "../utils/tls-certificate.ts";
import {
	appendSystemMessageUpdates,
	getCurrentTools,
	getInitialSystemMessage,
	type TranscriptContext,
	withoutInitialSystemMessage,
} from "../utils/transcript.ts";
import { hasRootCombinator, toAnthropicInputSchema } from "./anthropic-tool-schema.ts";
import {
	ANTHROPIC_STRICT_JSON_SCHEMA_PROFILE,
	getJsonSchemaToolParameters,
	prefersJsonSchemaStrictSampling,
	resolveJsonSchemaStrictSampling,
} from "./constrained-sampling.ts";
import { adjustMaxTokensForThinking, buildBaseOptions, clampReasoning, fitThinkingBudget } from "./simple-options.ts";
import {
	isStrictToolLimitErrorMessage,
	markStrictToolLimitsExceeded,
	strictToolLimitsExceeded,
} from "./strict-tool-limits.ts";
import { splitErrorToolResultImages, transformMessages } from "./transform-messages.ts";

export type BedrockThinkingDisplay = "summarized" | "omitted";

export interface BedrockOptions extends StreamOptions {
	region?: string;
	profile?: string;
	toolChoice?: "auto" | "any" | "none" | { type: "tool"; name: string };
	/* See https://docs.aws.amazon.com/bedrock/latest/userguide/inference-reasoning.html for supported models. */
	reasoning?: ThinkingLevel;
	/* Custom token budgets per thinking level. Overrides default budgets. */
	thinkingBudgets?: ThinkingBudgets;
	/* Only supported by Claude 4.x models, see https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-extended-thinking.html#claude-messages-extended-thinking-tool-use-interleaved */
	interleavedThinking?: boolean;
	/**
	 * Controls how Claude's thinking content is returned in responses.
	 * - "summarized": Thinking blocks contain summarized thinking text (default here).
	 * - "omitted": Thinking content is redacted but the signature still travels back
	 *   for multi-turn continuity, reducing time-to-first-text-token.
	 *
	 * Note: Anthropic's API default for Claude Opus 4.8 and Mythos Preview is
	 * "omitted". We default to "summarized" here to keep behavior consistent with
	 * older Claude 4 models. Only applies to Claude models on Bedrock.
	 */
	thinkingDisplay?: BedrockThinkingDisplay;
	/** Key-value pairs attached to the inference request for cost allocation tagging.
	 * Keys: max 64 chars, no `aws:` prefix. Values: max 256 chars. Max 50 pairs.
	 * Tags appear in AWS Cost Explorer split cost allocation data.
	 * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html */
	requestMetadata?: Record<string, string>;
	/** Bearer token for Bedrock API key authentication.
	 * When set, bypasses SigV4 signing and sends Authorization: Bearer <token> instead.
	 * Requires `bedrock:CallWithBearerToken` IAM permission on the token's identity.
	 * Set via AWS_BEARER_TOKEN_BEDROCK env var or pass directly.
	 * @see https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonbedrock.html */
	bearerToken?: string;
}

/**
 * Stream state of one open Bedrock content block, keyed by `contentBlockIndex` and kept off the content block so it
 * never reaches partial messages.
 */
type OpenBlock = {
	readonly contentIndex: number;
	readonly arguments?: ToolCallArgumentsStream;
	/** Encrypted reasoning deltas, joined into `thinkingSignature` when the block ends. */
	redactedChunks?: Uint8Array[];
};

type OpenBlocks = Map<number, OpenBlock>;

const EMPTY_TEXT_PLACEHOLDER = "<empty>";

const THINKING_BINDING_CONTROLS_BETA = "thinking-binding-controls-2026-08-01";

/** Matches the placeholder the Anthropic API path uses for redacted thinking. */
const REDACTED_THINKING_PLACEHOLDER = "[Reasoning redacted]";

export const stream: StreamFunction<"bedrock-converse-stream", BedrockOptions> = (
	model: Model<"bedrock-converse-stream">,
	context: TranscriptContext,
	options: BedrockOptions = {},
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	// Bedrock has no mid-conversation system messages; later ones are sent as user input.
	const normalizedContext = appendSystemMessageUpdates(context);

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "bedrock-converse-stream" as Api,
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

		const openBlocks: OpenBlocks = new Map();
		// What this request's last attempt failed with at its own HTTP handler, if it did: see `ConnectionFailure`.
		const connection: ConnectionFailure = {};

		// A profile explicitly configured through pi's auth flow (the `profile`
		// option or scoped `AWS_PROFILE` on the stored credential's env) must win
		// over ambient AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY. The SDK default
		// chain already prefers a configured profile over env keys, but only when
		// `credentials` is not set on the client config. See #6957.
		const optionsProfile = options.profile || options.env?.AWS_PROFILE;
		const config: BedrockRuntimeClientConfig = {
			profile: optionsProfile || getProviderEnvValue("AWS_PROFILE", options.env),
			customUserAgent: bedrockUserAgent(options.identity),
			// AWS counts the initial request as an attempt; preserve SDK defaults when omitted.
			...(options.maxRetries !== undefined ? { maxAttempts: options.maxRetries + 1 } : {}),
		};
		const configuredRegion = getConfiguredBedrockRegion(options);
		const hasAmbientConfiguredProfile = Boolean(getProviderEnvValue("AWS_PROFILE"));
		const endpointRegion = getStandardBedrockEndpointRegion(model.baseUrl);
		const useExplicitEndpoint = shouldUseExplicitBedrockEndpoint(
			model.baseUrl,
			configuredRegion,
			hasAmbientConfiguredProfile,
		);

		// Only pin standard AWS Bedrock runtime endpoints when no region or ambient AWS_PROFILE is configured.
		// This preserves custom endpoints (VPC/proxy) from #3402 without forcing built-in
		// catalog defaults such as us-east-1 to override AWS_REGION/AWS_PROFILE.
		if (useExplicitEndpoint) {
			config.endpoint = model.baseUrl;
		}

		// Resolve bearer token for Bedrock API key auth.
		const skipAuth = getProviderEnvValue("AWS_BEDROCK_SKIP_AUTH", options.env) === "1";
		const bearerToken =
			options.bearerToken ||
			options.apiKey ||
			getProviderEnvValue("AWS_BEARER_TOKEN_BEDROCK", options.env) ||
			undefined;
		const useBearerToken = bearerToken !== undefined && !skipAuth;

		// in Node.js/Bun environment only
		if (typeof process !== "undefined" && (process.versions?.node || process.versions?.bun)) {
			// Region resolution: ARN-embedded > explicit option > env vars > SDK default chain.
			// When the model ID is an inference profile ARN, extract the region from it.
			// This avoids conflicts with AWS_REGION set for other services.
			const arnRegionMatch = model.id.match(/^arn:aws(?:-[a-z0-9-]+)?:bedrock:([a-z0-9-]+):/);
			if (arnRegionMatch) {
				config.region = arnRegionMatch[1];
			} else if (configuredRegion) {
				config.region = configuredRegion;
			} else if (endpointRegion && useExplicitEndpoint) {
				config.region = endpointRegion;
			} else if (!hasAmbientConfiguredProfile) {
				config.region = "us-east-1";
			}

			// Support proxies that don't need authentication
			if (skipAuth) {
				config.credentials = {
					accessKeyId: "dummy-access-key",
					secretAccessKey: "dummy-secret-key",
				};
			}

			const credentials = getConfiguredBedrockCredentials(options.env);
			if (!skipAuth && credentials && !optionsProfile) {
				config.credentials = credentials;
			}

			const proxyUrl = resolveHttpProxyUrlForTarget(model.baseUrl, options.env);
			if (proxyUrl) {
				// Bedrock runtime uses NodeHttp2Handler by default since v3.798.0, which is based
				// on `http2` module and has no support for http agent.
				// Use NodeHttpHandler to support HTTP(S) proxy agents.
				config.requestHandler = new NodeHttpHandler({
					httpAgent: new ProxyHopHttpAgent(proxyUrl),
					httpsAgent: new ProxyHopHttpsAgent(proxyUrl) as unknown as HttpsAgent,
				});
			} else if (getProviderEnvValue("AWS_BEDROCK_FORCE_HTTP1", options.env) === "1") {
				// Some custom endpoints require HTTP/1.1 instead of HTTP/2
				config.requestHandler = new NodeHttpHandler();
			}
		} else {
			// Non-Node environment (browser): fall back to us-east-1 since
			// there's no config file resolution available.
			config.region =
				configuredRegion || (endpointRegion && useExplicitEndpoint ? endpointRegion : undefined) || "us-east-1";
		}

		if (useBearerToken) {
			config.token = { token: bearerToken };
			config.authSchemePreference = ["httpBearerAuth"];
		}

		// Kept outside the try so the catch can still correlate a mid-stream failure:
		// exceptions delivered as stream events carry no HTTP metadata of their own.
		let responseRequestId: string | undefined;
		const streamDeadline = createStreamDeadline(options.streamDeadlineMs, options.signal, stream);
		options = withBoundedProviderHooks(options, streamDeadline);

		try {
			const supportsStrictMode = model.compat?.supportsStrictMode ?? false;
			// Use the SDK's resolved handler (HTTP/2, HTTP/1.1 proxy, or browser); bound each wire attempt, not backoff.
			config.extensions = [
				{
					configure({ httpHandler }) {
						const handler = httpHandler();
						const handle = handler.handle.bind(handler);
						handler.handle = (request, requestOptions) =>
							withResponseTimeout(options.timeoutMs, streamDeadline.signal, (signal) =>
								handle(request, { ...requestOptions, abortSignal: signal }),
							);
					},
				},
			];
			const client = new BedrockRuntimeClient(config);
			if (options.maxRetries !== 0 && (options.maxRetries !== undefined || options.maxRetryDelayMs !== undefined)) {
				const capMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
				applyBedrockRetryHints(client, capMs, streamDeadline.signal);
			}
			addTransportFailureMiddleware(client, connection, streamDeadline.signal);
			let observedRawResponse = false;
			if (options.onResponse) {
				addResponseHeadersMiddleware(client, options.onResponse, model, () => {
					observedRawResponse = true;
				});
			}
			const customHeaders = providerHeadersToRecord({ ...model.headers, ...options.headers });
			if (customHeaders) {
				addCustomHeadersMiddleware(client, customHeaders);
			}
			const cacheRetention = resolveCacheRetention(options.cacheRetention, options.env);
			const inferenceMaxTokens = options.maxTokens ?? (isAnthropicClaudeModel(model) ? model.maxTokens : undefined);
			const initialSystemMessage = getInitialSystemMessage(normalizedContext.messages);
			const initialSystemPrompt = initialSystemMessage ? getSystemMessageText(initialSystemMessage) : undefined;
			let disablePreferredStrictTools = strictToolLimitsExceeded(options.sessionId, context.messages);
			const reasoningOptions = resolveThinkingOffOptions(model, options, output);
			let response: ConverseStreamCommandOutput;
			for (;;) {
				const tools = convertToolConfig(
					getCurrentTools(normalizedContext.messages),
					options.toolChoice,
					supportsStrictMode,
					model,
					disablePreferredStrictTools,
				);
				const additionalModelRequestFields = buildAdditionalModelRequestFields(model, reasoningOptions);
				const budget = thinkingBudgetOf(additionalModelRequestFields);
				let commandInput = {
					modelId: model.id,
					messages: convertMessages(normalizedContext, model, cacheRetention, options.env, budget),
					system: buildSystemPrompt(initialSystemPrompt, model, cacheRetention, options.env),
					inferenceConfig: {
						...(inferenceMaxTokens !== undefined && { maxTokens: inferenceMaxTokens }),
						// Claude Fable 5.1 rejects non-default `temperature`, `top_p`, and `top_k` on every
						// request. Generated metadata marks such models `supportsTemperature: false`; every
						// other model keeps sending the field exactly as before.
						// https://platform.claude.com/docs/en/build-with-claude/thinking
						...(options.temperature !== undefined &&
							model.compat?.supportsTemperature !== false && { temperature: options.temperature }),
					},
					toolConfig: tools.toolConfig,
					additionalModelRequestFields,
					...(options.requestMetadata !== undefined && { requestMetadata: options.requestMetadata }),
				};
				if (budget !== undefined) output.thinkingBudgetTokens = budget;
				const nextCommandInput = await options?.onPayload?.(commandInput, model);
				if (nextCommandInput !== undefined) {
					commandInput = nextCommandInput as typeof commandInput;
				}
				try {
					response = await client.send(new ConverseStreamCommand(commandInput), {
						abortSignal: streamDeadline.signal,
					});
					break;
				} catch (error) {
					// Bedrock checks the tool schemas before it starts the stream, so a retry never repeats streamed output.
					if (
						options.signal?.aborted ||
						disablePreferredStrictTools ||
						!tools.hasPreferredStrictTools ||
						!(error instanceof BedrockRuntimeServiceException) ||
						error.name !== "ValidationException" ||
						!isStrictToolLimitErrorMessage(error.message)
					) {
						throw error;
					}
					disablePreferredStrictTools = true;
					markStrictToolLimitsExceeded(options.sessionId);
					appendAssistantMessageDiagnostic(output, {
						type: "bedrock_strict_tools_fallback",
						timestamp: Date.now(),
						error: { message: error.message },
						details: { reason: "strict_tool_limits_exceeded" },
					});
				}
			}
			if (disablePreferredStrictTools) output.strictToolsDisabled = true;
			responseRequestId = normalizeDiagnosticValue(response.$metadata.requestId);
			if (!observedRawResponse && response.$metadata.httpStatusCode !== undefined) {
				const responseHeaders: Record<string, string> = {};
				if (response.$metadata.requestId) {
					responseHeaders["x-amzn-requestid"] = response.$metadata.requestId;
				}
				await options?.onResponse?.({ status: response.$metadata.httpStatusCode, headers: responseHeaders }, model);
			}

			for await (const item of streamDeadline.wrap(response.stream!)) {
				await options.onProviderStreamEvent?.(item, model);
				if (item.messageStart) {
					if (item.messageStart.role !== ConversationRole.ASSISTANT) {
						throw new Error("Unexpected assistant message start but got user message start instead");
					}
					stream.push({ type: "start", partial: output });
				} else if (item.contentBlockStart) {
					handleContentBlockStart(item.contentBlockStart, openBlocks, output, stream);
				} else if (item.contentBlockDelta) {
					handleContentBlockDelta(item.contentBlockDelta, openBlocks, output, stream);
				} else if (item.contentBlockStop) {
					handleContentBlockStop(item.contentBlockStop, openBlocks, output, stream);
				} else if (item.messageStop) {
					output.rawStopReason = item.messageStop.stopReason;
					const { stopReason, errorMessage } = mapStopReason(item.messageStop.stopReason);
					output.stopReason = stopReason;
					if (errorMessage) {
						output.errorMessage = errorMessage;
					}
				} else if (item.metadata) {
					handleMetadata(item.metadata, model, output);
				} else if (item.internalServerException) {
					throw item.internalServerException;
				} else if (item.modelStreamErrorException) {
					throw item.modelStreamErrorException;
				} else if (item.validationException) {
					throw item.validationException;
				} else if (item.throttlingException) {
					throw item.throttlingException;
				} else if (item.serviceUnavailableException) {
					throw item.serviceUnavailableException;
				}
			}

			if (options.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "pending") {
				throw new Error("Bedrock stream ended without a stop reason");
			}
			if (output.stopReason === "error" || output.stopReason === "aborted") {
				throw new Error(output.errorMessage || "An unknown error occurred");
			}

			// A stream can settle without stopping every block, so finalize here too.
			flushOpenBlocks(openBlocks, output);
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			flushOpenBlocks(openBlocks, output);
			output.stopReason = options.signal?.aborted ? "aborted" : "error";
			output.errorMessage = formatBedrockError(error, connection);
			output.retryAfterMs = typeof error === "object" && error !== null ? getProviderRetryAfterMs(error) : undefined;
			if (output.stopReason === "error") {
				appendBedrockFailureDiagnostic(output, error, responseRequestId);
				recordTlsCertificateRefusal(output, error);
				recordStreamDeadlineFailure(output, streamDeadline, error);
			}
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		} finally {
			streamDeadline.cleanup();
		}
	})();

	return stream;
};

/**
 * Human-readable prefixes for Bedrock SDK exception names.
 * The downstream retry logic in agent-session matches patterns like
 * `server.?error` and `service.?unavailable`, so we preserve the legacy
 * prefix format rather than using the raw SDK exception name.
 */
const BEDROCK_ERROR_PREFIXES: Record<string, string> = {
	InternalServerException: "Internal server error",
	ModelStreamErrorException: "Model stream error",
	ValidationException: "Validation error",
	ThrottlingException: "Throttling error",
	ServiceUnavailableException: "Service unavailable",
};

/**
 * Some models reject the account/profile's configured Bedrock data retention mode
 * (e.g. "data retention mode 'default' is not available for this model"). Point
 * users at the AWS docs explaining how to configure a supported mode.
 */
const BEDROCK_DATA_RETENTION_DOCS_URL = "https://docs.aws.amazon.com/bedrock/latest/userguide/data-retention.html";

/**
 * Format a Bedrock error with a human-readable prefix.
 * AWS SDK exceptions (both from `client.send()` and from stream event items)
 * extend BedrockRuntimeServiceException. We map the `.name` to a stable
 * human-readable prefix so downstream consumers (retry logic, context-overflow
 * detection) can distinguish error categories via simple string matching.
 */
function formatBedrockError(error: unknown, connection: ConnectionFailure): string {
	const normalizedError =
		error === connection.failure && connection.sourceFailure !== undefined ? connection.sourceFailure : error;
	const norm = normalizeProviderError(normalizedError);
	// Surface the raw HTTP body (with status) when the SDK did not fold it into
	// the message; otherwise fall back to the message. This is what stops a
	// gateway 403 from collapsing to `Unknown: UnknownError`.
	const reported =
		!norm.messageCarriesBody && norm.status !== undefined && norm.body !== undefined
			? `${norm.status}: ${norm.body}`
			: norm.message;
	// An answer the SDK has no Bedrock exception for, such as a gateway's 503, names its status, as the other adapters'
	// errors do, so the retry rules read it; a modeled exception's prefix already says what it is. Only the SDK's error
	// for the answer this request's latest attempt got, which carries that answer: never a hook's or another value's.
	// The status is the answer's own, never a `status` or `statusCode` its body or a wrapper gives.
	const answered = (error as { $response?: unknown } | null)?.$response;
	const status =
		answered !== undefined && answered === connection.response
			? (answered as { statusCode?: unknown }).statusCode
			: undefined;
	const core =
		typeof status === "number" && !isModeledBedrockException(error) && !new RegExp(`^${status}(?::|$)`).test(reported)
			? `${status}: ${reported}`
			: reported;
	const dataRetentionHint = /data retention mode/i.test(core)
		? ` See ${BEDROCK_DATA_RETENTION_DOCS_URL} for supported data retention modes.`
		: "";
	if (error instanceof BedrockRuntimeServiceException) {
		const prefix = BEDROCK_ERROR_PREFIXES[error.name] ?? error.name;
		return `${prefix}: ${core}${dataRetentionHint}`;
	}
	return `${withConnectionCode(core, error, norm.status, connection)}${dataRetentionHint}`;
}

/**
 * Whether `error` is one of Bedrock's modeled exceptions, such as `ValidationException`, whose names all end in
 * `Exception` (see `extractBedrockErrorCode`). An answer the SDK has no exception for comes as `Unknown`, under the code
 * the answer gives, or as the error that parsing it failed with.
 */
function isModeledBedrockException(error: unknown): boolean {
	return error instanceof Error && error.name.endsWith("Exception");
}

/**
 * What one request's latest attempt got from Bedrock's HTTP handler, below every response: the request's own connection
 * failure, or the answer it received. Cleared as each attempt starts, so an error a hook, a credential source or a later
 * response throws is never taken for either, even when it is the same object.
 */
interface ConnectionFailure {
	failure?: object;
	/** Original transport error before normalizing a closed socket for SDK retries, so formatting reads its own cause chain. */
	sourceFailure?: object;
	response?: object;
}

/** A connection error's code, such as `ECONNRESET`, as Node.js and Bun name them. */
const CONNECTION_ERROR_CODE = /^(?:E[A-Z]+|ERR_SOCKET_[A-Z_]+)$/;

/**
 * `message` with the code of the connection error it reports, when it does not name it, for a failure of the request's
 * own connection only (`connection`): the HTTP handler's errors carry their reason in the code, such as `ECONNRESET`
 * for a connection reset during a TLS handshake or before a proxy answered, which is what the retry rules read. Bun
 * reports a connection closed under the request as its socket being closed (`ERR_SOCKET_CLOSED`), which is named as the
 * reset it is.
 */
function withConnectionCode(
	message: string,
	error: unknown,
	status: number | undefined,
	connection: ConnectionFailure,
): string {
	if (status !== undefined || typeof error !== "object" || error === null || connection.failure !== error)
		return message;
	const code = (error as { code?: unknown }).code;
	if (typeof code !== "string" || !CONNECTION_ERROR_CODE.test(code)) return message;
	const reported = code === "ERR_SOCKET_CLOSED" ? "ECONNRESET" : code;
	if (message === "") return reported;
	return message.includes(reported) ? message : `${message} (${reported})`;
}

type SdkErrorMetadata = { $metadata?: { httpStatusCode?: unknown; requestId?: unknown } };

/** Over-long header values are dropped rather than truncated: a truncated request id is not a request id. */
const MAX_BEDROCK_DIAGNOSTIC_VALUE_CHARS = 200;

function normalizeDiagnosticValue(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_BEDROCK_DIAGNOSTIC_VALUE_CHARS) return undefined;
	return trimmed;
}

/**
 * The SDK puts the modeled code on `error.name` for service exceptions and unmodeled stream errors alike, so
 * do not narrow to `BedrockRuntimeServiceException`. Modeled Bedrock errors all end in `Exception`, unlike
 * transport names such as `TimeoutError`.
 */
function extractBedrockErrorCode(error: unknown): string | undefined {
	if (!(error instanceof Error) || !error.name.endsWith("Exception")) return undefined;
	return normalizeDiagnosticValue(error.name);
}

/**
 * Structured metadata alongside `errorMessage`, which stays byte-identical because `isRetryableAssistantError`
 * matches against it. Unknown fields are omitted, never guessed: a modeled mid-stream exception reaches us as
 * a bare object literal, leaving only `fallbackRequestId`. `details` only, as the throw is not always `Error`.
 */
function appendBedrockFailureDiagnostic(
	output: AssistantMessage,
	error: unknown,
	fallbackRequestId: string | undefined,
): void {
	const metadata = (error as SdkErrorMetadata)?.$metadata;
	const details: JsonObject = {};

	if (typeof metadata?.httpStatusCode === "number") details.status = metadata.httpStatusCode;

	const errorCode = extractBedrockErrorCode(error);
	if (errorCode !== undefined) details.errorCode = errorCode;

	const requestId = normalizeDiagnosticValue(metadata?.requestId) ?? fallbackRequestId;
	if (requestId !== undefined) details.requestId = requestId;

	if (Object.keys(details).length === 0) return;

	appendAssistantMessageDiagnostic(output, { type: "bedrock_response_failure", timestamp: Date.now(), details });
}

/**
 * Header keys that must never be overwritten by caller-supplied headers.
 * `host` and `x-amz-*` participate in the SigV4 canonical request; `authorization`
 * is owned by SigV4 or the bearer-token path (config.token + authSchemePreference).
 * Compared case-insensitively (caller key is lower-cased before lookup).
 */
const RESERVED_HEADER_EXACT = new Set(["authorization", "host"]);

function isReservedHeader(key: string): boolean {
	const lower = key.toLowerCase();
	return lower.startsWith("x-amz-") || RESERVED_HEADER_EXACT.has(lower);
}

/**
 * The client identity as AWS SDK user agent pairs. The SDK appends them to its own `User-Agent` and escapes characters
 * that are not valid in a user agent token, so the detailed form is reduced to name and version.
 */
function bedrockUserAgent(identity: ClientIdentity | undefined): string | [string, string?][] {
	const mode = identity?.userAgent ?? "detailed";
	if (typeof mode === "object") return mode.custom;
	return mode === "short" ? [["atomic"]] : [["atomic", getClientVersion(identity)]];
}

/** What a proxy answered a tunnel request with, as https-proxy-agent reports it, and every byte read from it so far. */
interface TunnelAnswer {
	readonly connect: {
		readonly statusCode: number;
		readonly statusText: string;
		readonly headers: Record<string, string | string[]>;
	};
	readonly buffered: Buffer;
}

/** A connection to the proxy that ended before it answered, as a reset connection is reported, so it is retried. */
function proxyConnectionEnded(): Error {
	return Object.assign(new Error("Proxy connection ended before receiving CONNECT response"), { code: "ECONNRESET" });
}

/**
 * Reads the proxy's answer to `CONNECT` on `socket`, as https-proxy-agent does, but keeps listening for errors on it after
 * a failure: Node.js's TLS layer reports a connection to an https proxy that ended before its handshake with an error
 * after the end, which would otherwise go unhandled and end the process.
 */
function readTunnelAnswer(socket: Socket): Promise<TunnelAnswer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let settled = false;
		const stopReading = () => {
			settled = true;
			socket.removeListener("readable", read);
			socket.removeListener("end", onEnd);
		};
		const fail = (error: Error) => {
			if (settled) return;
			stopReading();
			socket.destroy();
			reject(error);
		};
		const onEnd = () => fail(proxyConnectionEnded());
		// Bun reports the same end as its socket being closed.
		const onError = (error: Error & { code?: unknown }) =>
			fail(error.code === "ERR_SOCKET_CLOSED" ? proxyConnectionEnded() : error);
		function read(): void {
			for (let chunk: Buffer | null = socket.read(); chunk !== null; chunk = socket.read()) {
				chunks.push(chunk);
				const buffered = Buffer.concat(chunks);
				const end = buffered.indexOf("\r\n\r\n");
				if (end === -1) continue;
				const [statusLine = "", ...headerLines] = buffered.subarray(0, end).toString("ascii").split("\r\n");
				if (statusLine === "") {
					fail(new Error("No header received from proxy CONNECT response"));
					return;
				}
				const headers: Record<string, string | string[]> = {};
				for (const line of headerLines) {
					if (line === "") continue;
					const colon = line.indexOf(":");
					if (colon === -1) {
						fail(new Error(`Invalid header from proxy CONNECT response: "${line}"`));
						return;
					}
					const name = line.slice(0, colon).toLowerCase();
					const value = line.slice(colon + 1).trimStart();
					const current = headers[name];
					headers[name] = current === undefined ? value : [current, value].flat();
				}
				stopReading();
				socket.removeListener("error", onError);
				const [, status = "", ...text] = statusLine.split(" ");
				resolve({ connect: { statusCode: Number(status), statusText: text.join(" "), headers }, buffered });
				return;
			}
		}
		socket.on("readable", read);
		socket.on("end", onEnd);
		socket.on("error", onError);
	});
}

/** `options` with the server name TLS checks, for a host that is not an IP address, as https-proxy-agent sets it. */
function withServerName<T extends { host?: string | null; servername?: string }>(options: T): T {
	return options.servername === undefined && options.host && isIP(options.host) === 0
		? { ...options, servername: options.host }
		: options;
}

/** A connection closed before the request was sent, as Node.js reports it, so it reads as a reset connection. */
function connectionHungUp(): Error {
	return Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
}

/**
 * Destroys `socket` when `request` is destroyed, until the returned function is called. Node.js destroys only the socket
 * a request already has, and these agents set up a connection before they hand it over, so an aborted or timed-out
 * request must close that connection itself.
 */
function destroyWithRequest(request: ClientRequest, socket: Socket): () => void {
	const destroy = request.destroy;
	request.destroy = function (this: ClientRequest, error?: Error) {
		socket.destroy(error ?? connectionHungUp());
		return destroy.call(this, error);
	};
	if (request.destroyed) socket.destroy(connectionHungUp());
	return () => {
		request.destroy = destroy;
	};
}

/**
 * `socket` once its TLS handshake is done. Node.js 24.24.0 and 26.15.0 fail a request with "socket hang up" when the
 * socket it gets already holds unread bytes, and on a busy event loop the server's handshake reply is such bytes until
 * the handshake reads it. A handshake that fails rejects with its error, and the socket is destroyed, as it is when
 * `request` is destroyed first.
 */
function handshakeDone(request: ClientRequest, socket: TLSSocket): Promise<TLSSocket> {
	const stopDestroying = destroyWithRequest(request, socket);
	return new Promise((resolve, reject) => {
		const onSecure = () => {
			stopDestroying();
			socket.removeListener("error", onError);
			socket.removeListener("close", onClose);
			resolve(socket);
		};
		// Stays after a failure: Node.js can report an error after the close.
		const onError = (error: Error) => {
			stopDestroying();
			socket.removeListener("secureConnect", onSecure);
			socket.destroy();
			reject(error);
		};
		const onClose = () => onError(connectionHungUp());
		socket.once("secureConnect", onSecure);
		socket.on("error", onError);
		socket.once("close", onClose);
	});
}

/**
 * The agent for an HTTPS endpoint through the proxy. It opens the tunnel as https-proxy-agent does, except that a failed
 * connection to the proxy rejects the request and never goes unhandled, and its end before the proxy answered is
 * reported as a reset connection. What that connection fails with before the tunnel opens is recorded as the proxy's: a
 * certificate the proxy shows is then named as the proxy's, not the endpoint's. The endpoint's own TLS handshake then
 * runs over the tunnel before `connect` returns, and its failures are never recorded.
 */
class ProxyHopHttpsAgent extends HttpsProxyAgent<string> {
	override async connect(...[request, options]: Parameters<HttpsProxyAgent<string>["connect"]>): Promise<Socket> {
		const proxy = this.proxy;
		if (!options.host) throw new TypeError('No "host" provided');
		const socket =
			proxy.protocol === "https:" ? connectTls(withServerName(this.connectOpts)) : connectNet(this.connectOpts);
		const headers = typeof this.proxyHeaders === "function" ? this.proxyHeaders() : { ...this.proxyHeaders };
		const host = isIPv6(options.host) ? `[${options.host}]` : options.host;
		if (proxy.username || proxy.password) {
			const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
			headers["Proxy-Authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
		}
		headers.Host = `${host}:${options.port}`;
		if (!headers["Proxy-Connection"]) headers["Proxy-Connection"] = this.keepAlive ? "Keep-Alive" : "close";
		const answer = readTunnelAnswer(socket);
		const stopDestroying = destroyWithRequest(request, socket);
		const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
		socket.write(`CONNECT ${host}:${options.port} HTTP/1.1\r\n${lines.join("")}\r\n`);
		let response: TunnelAnswer;
		try {
			response = await answer;
		} catch (error) {
			recordProxyConnectionFailure(error, proxy);
			throw error;
		} finally {
			stopDestroying();
		}
		request.emit("proxyConnect", response.connect);
		this.emit("proxyConnect", response.connect, request);
		request.emit("proxy", { proxy: proxy.href, socket });
		if (response.connect.statusCode === 200) {
			// Resumed once every 'socket' listener, the HTTP client's included, is attached.
			request.once("socket", (tunnel: Socket) => setImmediate(() => tunnel.resume()));
			if (!options.secureEndpoint) return socket;
			const { host: _host, path: _path, port: _port, ...endpoint } = withServerName(options);
			return handshakeDone(request, connectTls({ ...endpoint, socket }));
		}
		// The proxy's own answer is handed to the HTTP client as the response, on a socket that sends the request nowhere.
		socket.destroy();
		const answered = new Socket({ writable: false });
		answered.readable = true;
		request.once("socket", (replay: Socket) => {
			replay.push(response.buffered);
			replay.push(null);
		});
		return answered;
	}
}

/**
 * The agent for a plain HTTP endpoint through the proxy, which carries the request on its connection to the proxy: every
 * failure of that connection is the proxy's, including an https proxy's certificate. An https proxy's TLS handshake is
 * done before `connect` returns. Sets `servername` for a non-IP https proxy host so SNI-routed proxies select the right
 * certificate on Node.js too.
 */
class ProxyHopHttpAgent extends HttpProxyAgent<string> {
	constructor(...args: ConstructorParameters<typeof HttpProxyAgent<string>>) {
		super(...args);
		if (this.proxy.protocol === "https:") this.connectOpts = withServerName(this.connectOpts);
	}

	override async connect(...args: Parameters<HttpProxyAgent<string>["connect"]>): Promise<Socket> {
		let socket: Socket;
		try {
			socket = await super.connect(...args);
			if (this.proxy.protocol === "https:") await handshakeDone(args[0], socket as TLSSocket);
		} catch (error) {
			recordProxyConnectionFailure(error, this.proxy);
			throw error;
		}
		if (this.proxy.protocol === "https:")
			socket.prependListener("error", (error) => recordProxyConnectionFailure(error, this.proxy));
		return socket;
	}
}

const MAX_RESPONSE_METADATA_DEPTH = 5;

/**
 * Whether `error` (or a `.cause` link in it) carries HTTP response metadata, meaning response headers arrived before
 * the failure. Such errors are never normalized as pre-response socket closes.
 */
function hasResponseMetadata(error: unknown): boolean {
	let current = error;
	for (
		let depth = 0;
		depth < MAX_RESPONSE_METADATA_DEPTH && typeof current === "object" && current !== null;
		depth++
	) {
		const fields = current as {
			status?: unknown;
			statusCode?: unknown;
			headers?: unknown;
			$metadata?: { httpStatusCode?: unknown };
			$response?: unknown;
			diagnosticDetails?: { status?: unknown };
			cause?: unknown;
		};
		if (
			typeof fields.status === "number" ||
			typeof fields.statusCode === "number" ||
			(typeof fields.headers === "object" && fields.headers !== null) ||
			typeof fields.$metadata?.httpStatusCode === "number" ||
			(typeof fields.$response === "object" && fields.$response !== null) ||
			typeof fields.diagnosticDetails?.status === "number"
		) {
			return true;
		}
		current = fields.cause;
	}
	return false;
}

/**
 * Normalizes a pre-response transport `ERR_SOCKET_CLOSED` (which Bun emits when a peer or proxy closes a TLS socket
 * before its handshake finishes) into a fresh `ECONNRESET` wrapper carrying the original error as `cause`, without
 * mutating the original object, so the AWS SDK's retry middleware treats it as a transient connection reset.
 */
function normalizeClosedSocketFailure(error: unknown, signal: AbortSignal | undefined): unknown {
	if (signal?.aborted || !(error instanceof Error) || error.name === "AbortError") return error;
	if ((error as { code?: unknown }).code !== "ERR_SOCKET_CLOSED" || hasResponseMetadata(error)) return error;
	return Object.assign(new Error(error.message, { cause: error }), { code: "ECONNRESET" });
}

/** Keep AWS's configured strategy and require the full server wait before any retry it grants. */
function applyBedrockRetryHints(client: BedrockRuntimeClient, capMs: number, signal?: AbortSignal): void {
	const getStrategy = client.config.retryStrategy;
	client.config.retryStrategy = async () => {
		const strategy = await getStrategy();
		if (!("refreshRetryTokenForRetry" in strategy)) return strategy;
		return {
			acquireInitialRetryToken: (scope) => strategy.acquireInitialRetryToken(scope),
			recordSuccess: (token) => strategy.recordSuccess(token),
			async refreshRetryTokenForRetry(token, info) {
				const hintMs = info.error && getProviderRetryAfterMs(info.error);
				// Smithy propagates the original exception when the strategy declines to renew a retry token.
				if (capMs > 0 && hintMs !== undefined && hintMs > capMs) throw info.error;
				signal?.throwIfAborted();
				const started = performance.now();
				const renewal = strategy.refreshRetryTokenForRetry(token, info);
				const next = await (signal ? raceWithAbortSignal(renewal, signal) : renewal);
				if (hintMs !== undefined) {
					// The SDK may ignore or shorten a retry hint. Add only the part its strategy did not wait for.
					const remaining = hintMs - (performance.now() - started) - next.getRetryDelay();
					if (remaining > 0) await sleepForRetry(Math.ceil(remaining), signal, () => new Error("Request aborted"));
				}
				return next;
			},
		};
	};
}

/** Reports pre-response transport failures and normalizes closed sockets below the SDK's retry middleware. */
function addTransportFailureMiddleware(
	client: BedrockRuntimeClient,
	connection: ConnectionFailure,
	signal: AbortSignal | undefined,
): void {
	const middleware: DeserializeMiddleware<object, MetadataBearer> = (next) => async (args) => {
		connection.failure = undefined;
		connection.sourceFailure = undefined;
		connection.response = undefined;
		try {
			const result = await next(args);
			const response: unknown = result.response;
			if (typeof response === "object" && response !== null) connection.response = response;
			return result;
		} catch (error) {
			const request = args.request as Partial<{ protocol: string; hostname: string; port: number }> | undefined;
			const transport = request?.hostname
				? transportFailure(
						error,
						`${request.protocol ?? "https:"}//${request.hostname}${request.port ? `:${request.port}` : ""}`,
					)
				: error;
			const failure = normalizeClosedSocketFailure(transport, signal);
			if (typeof failure === "object" && failure !== null && !hasResponseMetadata(failure)) {
				connection.failure = failure;
				if (failure !== transport && typeof transport === "object" && transport !== null) {
					connection.sourceFailure = transport;
				}
			}
			throw failure;
		}
	};
	client.middlewareStack.add(middleware, { step: "deserialize", name: "atomic-transport-failure", priority: "low" });
}

/**
 * Attach caller-supplied headers to the outgoing Bedrock request via a Smithy
 * `build`-step middleware. The `build` step runs after request serialisation but
 * before SigV4 signing, so injected headers are covered by the signature. Reserved
 * SigV4 / auth headers (`x-amz-*`, `authorization`, `host`) are silently skipped;
 * all other caller headers override any existing same-named header on the request.
 */
function addCustomHeadersMiddleware(client: BedrockRuntimeClient, headers: Record<string, string>): void {
	const middleware: BuildMiddleware<object, MetadataBearer> = (next) => async (args) => {
		const request = args.request;
		if (request && typeof request === "object" && "headers" in request) {
			const requestHeaders = (request as { headers: Record<string, string> }).headers;
			for (const [key, value] of Object.entries(headers)) {
				if (!isReservedHeader(key)) {
					requestHeaders[key] = value;
				}
			}
		}
		return next(args);
	};
	client.middlewareStack.add(middleware, { step: "build", name: "pi-ai-custom-headers", priority: "low" });
}

function isSmithyHttpResponse(response: unknown): response is HttpResponse {
	if (!response || typeof response !== "object") return false;
	const candidate = response as Partial<HttpResponse>;
	return typeof candidate.statusCode === "number" && !!candidate.headers && typeof candidate.headers === "object";
}

function toProviderResponse(response: unknown): ProviderResponse | undefined {
	if (!isSmithyHttpResponse(response)) return undefined;
	return { status: response.statusCode, headers: { ...response.headers } };
}

/**
 * Bedrock's modeled `$metadata` only preserves selected HTTP metadata (for example
 * requestId), so custom gateway headers are otherwise lost before callers see
 * `onResponse`. Capture the raw Smithy HTTP response at the deserialize step,
 * after the SDK receives the response but before the event stream is consumed.
 */
function addResponseHeadersMiddleware(
	client: BedrockRuntimeClient,
	onResponse: NonNullable<BedrockOptions["onResponse"]>,
	model: Model<"bedrock-converse-stream">,
	onObserved: () => void,
): void {
	const middleware: DeserializeMiddleware<object, MetadataBearer> = (next) => async (args) => {
		const result = await next(args);
		const providerResponse = toProviderResponse(result.response);
		if (providerResponse) {
			onObserved();
			await onResponse(providerResponse, model);
		}
		return result;
	};
	client.middlewareStack.add(middleware, { step: "deserialize", name: "pi-ai-response-headers" });
}

export const streamSimple: StreamFunction<"bedrock-converse-stream", SimpleStreamOptions> = (
	model: Model<"bedrock-converse-stream">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const base = {
		...buildBaseOptions(model, context, options, undefined),
		toolChoice: options?.toolChoice,
	} satisfies BedrockOptions;
	if (!options?.reasoning) {
		return stream(model, context, { ...base, reasoning: undefined } satisfies BedrockOptions);
	}

	if (isAnthropicClaudeModel(model)) {
		if (supportsAdaptiveThinking(model.id, model.name)) {
			return stream(model, context, {
				...base,
				reasoning: options.reasoning,
				thinkingBudgets: options.thinkingBudgets,
			} satisfies BedrockOptions);
		}

		// Undefined means the caller did not request an output cap; let the helper use the model cap.
		// Do not coerce to 0 here, or the thinking budget would become the entire maxTokens value.
		const adjusted = adjustMaxTokensForThinking(
			base.maxTokens,
			model.maxTokens,
			options.reasoning,
			options.thinkingBudgets,
		);

		const fitted = fitThinkingBudget(model, context, adjusted.maxTokens, adjusted.thinkingBudget);
		// Too close to the context window for the smallest budget: Claude rejects a budget at or above maxTokens.
		if (!fitted) return stream(model, context, { ...base, reasoning: undefined } satisfies BedrockOptions);

		return stream(model, context, {
			...base,
			maxTokens: fitted.maxTokens,
			reasoning: options.reasoning,
			thinkingBudgets: {
				...(options.thinkingBudgets || {}),
				[clampReasoning(options.reasoning)!]: fitted.thinkingBudget,
			},
		} satisfies BedrockOptions);
	}

	return stream(model, context, {
		...base,
		reasoning: options.reasoning,
		thinkingBudgets: options.thinkingBudgets,
	} satisfies BedrockOptions);
};

function handleContentBlockStart(
	event: ContentBlockStartEvent,
	openBlocks: OpenBlocks,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
): void {
	const start = event.start;

	if (start?.toolUse) {
		output.content.push({
			type: "toolCall",
			id: start.toolUse.toolUseId || "",
			name: start.toolUse.name || "",
			arguments: {},
		});
		const contentIndex = output.content.length - 1;
		openBlocks.set(event.contentBlockIndex!, { contentIndex, arguments: new ToolCallArgumentsStream() });
		stream.push({ type: "toolcall_start", contentIndex, partial: output });
	}
}

function handleContentBlockDelta(
	event: ContentBlockDeltaEvent,
	openBlocks: OpenBlocks,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
): void {
	const contentBlockIndex = event.contentBlockIndex!;
	const delta = event.delta;
	let open = openBlocks.get(contentBlockIndex);
	let block = open === undefined ? undefined : output.content[open.contentIndex];

	if (delta?.text !== undefined) {
		// If no text block exists yet, create one, as `handleContentBlockStart` is not sent for text blocks
		if (!open) {
			output.content.push({ type: "text", text: "" });
			open = { contentIndex: output.content.length - 1 };
			openBlocks.set(contentBlockIndex, open);
			block = output.content[open.contentIndex];
			stream.push({ type: "text_start", contentIndex: open.contentIndex, partial: output });
		}
		if (block?.type === "text") {
			block.text += delta.text;
			stream.push({ type: "text_delta", contentIndex: open.contentIndex, delta: delta.text, partial: output });
		}
	} else if (delta?.toolUse && block?.type === "toolCall" && open?.arguments !== undefined) {
		block.arguments = open.arguments.append(delta.toolUse.input || "");
		stream.push({
			type: "toolcall_delta",
			contentIndex: open.contentIndex,
			delta: delta.toolUse.input || "",
			partial: output,
		});
	} else if (delta?.reasoningContent) {
		if (!open) {
			output.content.push({ type: "thinking", thinking: "", thinkingSignature: "" });
			open = { contentIndex: output.content.length - 1 };
			openBlocks.set(contentBlockIndex, open);
			block = output.content[open.contentIndex];
			stream.push({ type: "thinking_start", contentIndex: open.contentIndex, partial: output });
		}

		if (block?.type === "thinking") {
			const thinkingIndex = open.contentIndex;
			if (delta.reasoningContent.text) {
				block.thinking += delta.reasoningContent.text;
				stream.push({
					type: "thinking_delta",
					contentIndex: thinkingIndex,
					delta: delta.reasoningContent.text,
					partial: output,
				});
			}
			// `thinkingSignature` holds either an Anthropic signature or an opaque redacted
			// payload, never both: mixing them would corrupt whichever arrived first.
			if (delta.reasoningContent.signature && !block.redacted) {
				block.thinkingSignature = (block.thinkingSignature || "") + delta.reasoningContent.signature;
			}
			if (delta.reasoningContent.redactedContent?.length) {
				// Encrypted reasoning from non-Anthropic models on Bedrock (e.g. OpenAI GPT-5.6).
				// The payload is opaque, so keep it verbatim in `thinkingSignature` the way the
				// Anthropic path stores redacted thinking, and replay it on the next turn.
				if (!block.redacted) {
					block.redacted = true;
					block.thinkingSignature = "";
					block.thinking += REDACTED_THINKING_PLACEHOLDER;
					stream.push({
						type: "thinking_delta",
						contentIndex: thinkingIndex,
						delta: REDACTED_THINKING_PLACEHOLDER,
						partial: output,
					});
				}
				open.redactedChunks ??= [];
				open.redactedChunks.push(delta.reasoningContent.redactedContent);
			}
		}
	}
}

/**
 * Encodes buffered encrypted reasoning into `thinkingSignature`. The chunks stay in the stream state, never on the
 * block: `Uint8Array` is not JSON and serializes to an index-keyed object roughly ten times the size of the base64
 * payload.
 */
function flushRedactedContent(open: OpenBlock, output: AssistantMessage): void {
	const block = output.content[open.contentIndex];
	if (block?.type !== "thinking" || !open.redactedChunks) return;
	block.thinkingSignature = bytesToBase64(open.redactedChunks);
	open.redactedChunks = undefined;
}

/** Ends the stream state of blocks a stream settled without stopping. */
function flushOpenBlocks(openBlocks: OpenBlocks, output: AssistantMessage): void {
	for (const open of openBlocks.values()) flushRedactedContent(open, output);
	openBlocks.clear();
}

function handleMetadata(
	event: ConverseStreamMetadataEvent,
	model: Model<"bedrock-converse-stream">,
	output: AssistantMessage,
): void {
	if (event.usage) {
		output.usage.input = event.usage.inputTokens || 0;
		output.usage.output = event.usage.outputTokens || 0;
		output.usage.cacheRead = event.usage.cacheReadInputTokens || 0;
		output.usage.cacheWrite = event.usage.cacheWriteInputTokens || 0;
		output.usage.cacheWrite1h = event.usage.cacheDetails?.reduce(
			(total, detail) => total + (detail.ttl === CacheTTL.ONE_HOUR ? (detail.inputTokens ?? 0) : 0),
			0,
		);
		output.usage.totalTokens = event.usage.totalTokens || output.usage.input + output.usage.output;
		calculateCost(model, output.usage);
	}
}

function handleContentBlockStop(
	event: ContentBlockStopEvent,
	openBlocks: OpenBlocks,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
): void {
	const open = openBlocks.get(event.contentBlockIndex!);
	if (!open) return;
	openBlocks.delete(event.contentBlockIndex!);
	const index = open.contentIndex;
	const block = output.content[index]!;

	switch (block.type) {
		case "text":
			stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: output });
			break;
		case "thinking":
			flushRedactedContent(open, output);
			stream.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: output });
			break;
		case "toolCall":
			if (open.arguments !== undefined) Object.assign(block, open.arguments.finish());
			stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: output });
			break;
	}
}

/**
 * Check if the model supports adaptive thinking (Opus 4.6+, Sonnet 4.6).
 * Checks both model ID and model name to support application inference profiles
 * whose ARNs don't contain the model name.
 */
function getModelMatchCandidates(modelId: string, modelName?: string): string[] {
	const values = modelName ? [modelId, modelName] : [modelId];
	return values.flatMap((value) => {
		const lower = value.toLowerCase();
		return [lower, lower.replace(/[\s_.:]+/g, "-")];
	});
}

function supportsAdaptiveThinking(modelId: string, modelName?: string): boolean {
	const candidates = getModelMatchCandidates(modelId, modelName);
	return candidates.some(
		(s) =>
			s.includes("opus-4-6") ||
			s.includes("opus-4-7") ||
			s.includes("opus-4-8") ||
			s.includes("opus-5") ||
			s.includes("sonnet-4-6") ||
			s.includes("sonnet-5") ||
			s.includes("haiku-5") ||
			s.includes("fable-5"),
	);
}

function supportsNativeXhighEffort(model: Model<"bedrock-converse-stream">): boolean {
	const candidates = getModelMatchCandidates(model.id, model.name);
	return candidates.some(
		(s) =>
			s.includes("opus-4-7") ||
			s.includes("opus-4-8") ||
			s.includes("opus-5") ||
			s.includes("sonnet-5") ||
			s.includes("haiku-5") ||
			s.includes("fable-5"),
	);
}

/**
 * Check if the model accepts `thinking.block_binding`. Opus 4.6 and Sonnet 4.6 reject it with
 * "thinking.adaptive.block_binding: Extra inputs are not permitted".
 */
function supportsThinkingBlockBinding(model: Model<"bedrock-converse-stream">): boolean {
	const candidates = getModelMatchCandidates(model.id, model.name);
	return candidates.some(
		(s) =>
			s.includes("opus-4-7") ||
			s.includes("opus-4-8") ||
			s.includes("opus-5") ||
			s.includes("sonnet-5") ||
			s.includes("haiku-5") ||
			s.includes("fable-5"),
	);
}

function mapThinkingLevelToEffort(
	model: Model<"bedrock-converse-stream">,
	level: SimpleStreamOptions["reasoning"],
): "low" | "medium" | "high" | "xhigh" | "max" {
	if (level === "xhigh" && supportsNativeXhighEffort(model)) return "xhigh";

	const mapped = level ? model.thinkingLevelMap?.[level] : undefined;
	if (typeof mapped === "string") return mapped as "low" | "medium" | "high" | "xhigh" | "max";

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

/**
 * Check if the model is an Anthropic Claude model on Bedrock.
 * Checks both model ID and model name to support application inference profiles
 * whose ARNs don't contain the model name.
 */
function isAnthropicClaudeModel(model: Model<"bedrock-converse-stream">): boolean {
	const id = model.id.toLowerCase();
	const name = model.name?.toLowerCase() ?? "";
	return (
		id.includes("anthropic.claude") ||
		id.includes("anthropic/claude") ||
		name.includes("anthropic.claude") ||
		name.includes("anthropic/claude") ||
		name.includes("claude")
	);
}

/**
 * Check if the model supports prompt caching.
 * Supported: Claude 3.5 Haiku, Claude 3.7 Sonnet, Claude 4.x models, Claude 5 models
 *
 * For base models and system-defined inference profiles the model ID / ARN
 * contains the model name, so we can decide locally.
 *
 * For application inference profiles (whose ARNs don't contain the model name),
 * also checks model.name which is user-controlled via models.json or registerProvider.
 * As a last resort, set AWS_BEDROCK_FORCE_CACHE=1 to enable cache points.
 * Amazon Nova models have automatic caching and don't need explicit cache points.
 */
function supportsPromptCaching(model: Model<"bedrock-converse-stream">, env?: ProviderEnv): boolean {
	const candidates = getModelMatchCandidates(model.id, model.name);

	const hasClaudeRef = candidates.some((s) => s.includes("claude"));
	if (!hasClaudeRef) {
		// Application inference profiles don't contain the model name in the ARN.
		// Allow users to force cache points via environment variable.
		if (getProviderEnvValue("AWS_BEDROCK_FORCE_CACHE", env) === "1") return true;
		return false;
	}
	// Claude 5 models (fable-5, opus-5, sonnet-5, haiku-5)
	if (
		candidates.some(
			(s) => s.includes("fable-5") || s.includes("opus-5") || s.includes("sonnet-5") || s.includes("haiku-5"),
		)
	)
		return true;
	// Claude 4.x models (opus-4, sonnet-4, haiku-4)
	if (candidates.some((s) => s.includes("-4-"))) return true;
	// Claude 3.7 Sonnet
	if (candidates.some((s) => s.includes("claude-3-7-sonnet"))) return true;
	// Claude 3.5 Haiku
	if (candidates.some((s) => s.includes("claude-3-5-haiku"))) return true;
	return false;
}

/**
 * Check if the model supports thinking signatures in reasoningContent.
 * Only Anthropic Claude models support the signature field.
 * Other models (OpenAI, Qwen, Minimax, Moonshot, etc.) reject it with:
 * "This model doesn't support the reasoningContent.reasoningText.signature field"
 *
 * Checks both model ID and model name to support application inference profiles.
 */
function supportsThinkingSignature(model: Model<"bedrock-converse-stream">): boolean {
	return isAnthropicClaudeModel(model);
}

function buildSystemPrompt(
	systemPrompt: string | undefined,
	model: Model<"bedrock-converse-stream">,
	cacheRetention: CacheRetention,
	env?: ProviderEnv,
): SystemContentBlock[] | undefined {
	if (!systemPrompt) return undefined;

	const blocks: SystemContentBlock[] = [{ text: sanitizeSurrogates(systemPrompt) }];

	// Add cache point for supported Claude models when caching is enabled
	if (cacheRetention !== "none" && supportsPromptCaching(model, env)) {
		blocks.push({
			cachePoint: { type: CachePointType.DEFAULT, ...(cacheRetention === "long" ? { ttl: CacheTTL.ONE_HOUR } : {}) },
		});
	}

	return blocks;
}

function normalizeToolCallId(id: string): string {
	const sanitized = id.replace(/[^a-zA-Z0-9_-]/g, "_");
	return sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
}

function createNonBlankTextBlock(text: string): ContentBlock.TextMember | undefined {
	const sanitized = sanitizeSurrogates(text);
	return sanitized.trim().length === 0 ? undefined : { text: sanitized };
}

function createRequiredTextBlock(text: string): ContentBlock.TextMember {
	return createNonBlankTextBlock(text) ?? { text: EMPTY_TEXT_PLACEHOLDER };
}

function sanitizeBedrockDocument(value: JsonValue): DocumentType {
	if (Array.isArray(value)) {
		return value.map(sanitizeBedrockDocument);
	}
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value)
				.filter(([key]) => key.length > 0)
				.map(([key, nestedValue]) => [key, sanitizeBedrockDocument(nestedValue)]),
		);
	}
	return value;
}

function convertToolResultContent(content: (TextContent | ImageContent)[]): ToolResultContentBlock[] {
	const result: ToolResultContentBlock[] = [];
	for (const c of content) {
		if (c.type === "image") {
			result.push(createImageBlock(c.mimeType, c.data));
		} else {
			const textBlock = createNonBlankTextBlock(c.text);
			if (textBlock) result.push(textBlock);
		}
	}
	if (result.length === 0) result.push({ text: EMPTY_TEXT_PLACEHOLDER });
	return result;
}

function convertMessages(
	context: TranscriptContext,
	model: Model<"bedrock-converse-stream">,
	cacheRetention: CacheRetention,
	env?: ProviderEnv,
	thinkingBudget?: number,
): Message[] {
	const result: Message[] = [];
	const transformedMessages = transformMessages(
		withoutInitialSystemMessage(context.messages),
		model,
		normalizeToolCallId,
	);

	// The input sent up to a message with a `cacheBreakpoint` hint ends with the last user message converted so far
	// once that message is converted.
	let checkpoint: CacheCut | undefined;
	// Where the request the last sent reply answered ended: its newest input got that request's last cache point.
	let replyCut: CacheCut | undefined;
	// Whether that reply came from this request's model and thinking budget, so its prefix is cached where this request
	// can read it.
	let replyFromModel = false;
	const inputCut = (): CacheCut | undefined => {
		const index = result.length - 1;
		const last = result[index];
		return last?.role === ConversationRole.USER && last.content
			? { message: last, index, blocks: last.content.length }
			: undefined;
	};
	const markCheckpoint = (): void => {
		checkpoint = inputCut() ?? checkpoint;
	};
	// Converse rejects two user messages in a row, as after input steered in after tool results, so their content
	// is joined into one message.
	const pushUser = (content: ContentBlock[]): void => {
		const last = result.at(-1);
		if (last?.role === ConversationRole.USER && last.content) last.content.push(...content);
		else result.push({ role: ConversationRole.USER, content });
	};

	for (let i = 0; i < transformedMessages.length; i++) {
		const m = transformedMessages[i];
		if (m.role === "assistant" && m.cacheBreakpoint) markCheckpoint();

		switch (m.role) {
			case "user": {
				const content: ContentBlock[] = [];
				if (typeof m.content === "string") {
					content.push(createRequiredTextBlock(m.content));
				} else {
					for (const c of m.content) {
						switch (c.type) {
							case "text": {
								const textBlock = createNonBlankTextBlock(c.text);
								if (textBlock) content.push(textBlock);
								break;
							}
							case "image":
								content.push(createImageBlock(c.mimeType, c.data));
								break;
							case "document":
								content.push({ document: createDocumentBlock(c, content.length) });
								break;
							default:
								continue;
						}
					}
					if (content.length === 0) content.push({ text: EMPTY_TEXT_PLACEHOLDER });
				}
				pushUser(content);
				if (m.cacheBreakpoint) markCheckpoint();
				break;
			}
			case "assistant": {
				const contentBlocks: ContentBlock[] = [];
				for (const c of m.content) {
					switch (c.type) {
						case "text": {
							// Skip empty text blocks
							const textBlock = createNonBlankTextBlock(c.text);
							if (!textBlock) continue;
							contentBlocks.push(textBlock);
							break;
						}
						case "toolCall":
							contentBlocks.push({
								toolUse: { toolUseId: c.id, name: c.name, input: sanitizeBedrockDocument(c.arguments) },
							});
							break;
						case "thinking": {
							// Encrypted reasoning is opaque: replay the stored payload as the
							// `redactedContent` member instead of lowering it to reasoning text.
							if (c.redacted) {
								const redactedContent = decodeRedactedContent(c.thinkingSignature);
								if (redactedContent?.length) {
									contentBlocks.push({ reasoningContent: { redactedContent } });
								}
								continue;
							}
							// Skip empty thinking blocks
							const thinking = sanitizeSurrogates(c.thinking);
							if (thinking.trim().length === 0) continue;
							// Only Anthropic models support the signature field in reasoningText.
							// For other models, we omit the signature to avoid errors like:
							// "This model doesn't support the reasoningContent.reasoningText.signature field"
							if (supportsThinkingSignature(model)) {
								// Signatures arrive after thinking deltas. If a partial or externally
								// persisted message lacks a signature, Bedrock rejects the replayed
								// reasoning block. Fall back to plain text, matching Anthropic.
								if (!c.thinkingSignature || c.thinkingSignature.trim().length === 0) {
									contentBlocks.push({ text: thinking });
								} else {
									contentBlocks.push({
										reasoningContent: {
											reasoningText: {
												text: thinking,
												signature: c.thinkingSignature,
											},
										},
									});
								}
							} else {
								contentBlocks.push({
									reasoningContent: {
										reasoningText: { text: thinking },
									},
								});
							}
							break;
						}
						default:
							continue;
					}
				}
				// Skip a reply with no content blocks left: Bedrock rejects messages with empty content arrays. Such a reply
				// still answered the request before it.
				// The reply came from this model with the same fixed thinking budget, which is part of the cached prefix.
				const answeredByModel =
					m.api === model.api &&
					m.provider === model.provider &&
					m.model === model.id &&
					m.thinkingBudgetTokens === thinkingBudget;
				if (contentBlocks.length === 0) {
					if (inputCut()) {
						replyCut = inputCut();
						replyFromModel = answeredByModel;
					}
					continue;
				}
				replyCut = inputCut();
				replyFromModel = answeredByModel;
				result.push({
					role: ConversationRole.ASSISTANT,
					content: contentBlocks,
				});
				break;
			}
			case "toolResult": {
				// Collect all consecutive toolResult messages into a single user message
				// Bedrock requires all tool results to be in one message
				const toolResults: ContentBlock[] = [];
				// Claude rejects error tool results that contain anything but text, so for Claude their
				// images follow all tool results of the turn (#10794). Other models keep them in place.
				const errorImages: ContentBlock[] = [];
				let j = i;
				let breakpoint = false;
				while (j < transformedMessages.length && transformedMessages[j].role === "toolResult") {
					const toolMsg = transformedMessages[j] as ToolResultMessage;
					if (toolMsg.cacheBreakpoint) breakpoint = true;
					const split = isAnthropicClaudeModel(model) ? splitErrorToolResultImages(toolMsg) : undefined;
					toolResults.push({
						toolResult: {
							toolUseId: toolMsg.toolCallId,
							content: convertToolResultContent(split?.content ?? toolMsg.content),
							status: toolMsg.isError ? ToolResultStatus.ERROR : ToolResultStatus.SUCCESS,
						},
					});
					if (split) {
						errorImages.push(
							{ text: split.caption },
							...split.images.map((image) => createImageBlock(image.mimeType, image.data)),
						);
					}
					j++;
				}

				// Skip the messages we've already processed
				i = j - 1;

				pushUser([...toolResults, ...errorImages]);
				if (breakpoint) markCheckpoint();
				break;
			}
			default:
				continue;
		}
	}

	// Add cache point to the last user message for supported Claude models when caching is enabled
	if (cacheRetention !== "none" && supportsPromptCaching(model, env) && result.length > 0) {
		const lastMessage = result[result.length - 1];
		const cachePoint = (): ContentBlock => ({
			cachePoint: { type: CachePointType.DEFAULT, ...(cacheRetention === "long" ? { ttl: CacheTTL.ONE_HOUR } : {}) },
		});
		const hasTail = lastMessage.role === ConversationRole.USER && lastMessage.content !== undefined;
		const tail: CacheCut = {
			message: lastMessage,
			index: result.length - 1,
			blocks: lastMessage.content?.length ?? 0,
		};
		const cuts: CacheCut[] = [];
		if (checkpoint) {
			cuts.push(checkpoint);
			// The checkpoint ends a request no reply answered, so its prefix may never have been cached; the last answered
			// request's is, when this model answered it. When the checkpoint is too far past that request's end to find its
			// prefix, that end gets a cache point too.
			const far = replyCut && blocksBetween(result, replyCut, checkpoint) >= CACHE_LOOKBACK_POSITIONS;
			if (replyCut && replyFromModel && far && precedes(replyCut, checkpoint)) cuts.push(replyCut);
		} else if (hasTail && replyCut && blocksBetween(result, replyCut, tail) >= CACHE_LOOKBACK_POSITIONS) {
			// One turn can add so many blocks that the last cache point no longer reaches back to the previous request's.
			cuts.push(replyCut);
		}
		// The system prompt, these cuts and the last message take at most Claude's four cache points. The later cut goes
		// in first, so an earlier one in the same message keeps its place.
		for (const cut of cuts) {
			if (cut.message.content && !(cut.message === lastMessage && cut.blocks === cut.message.content.length))
				cut.message.content.splice(cut.blocks, 0, cachePoint());
		}
		if (hasTail) lastMessage.content?.push(cachePoint());
	}

	return result;
}

/**
 * Claude finds an earlier request's cached prefix from a cache point only within this many blocks, the block before
 * the cache point included.
 */
const CACHE_LOOKBACK_POSITIONS = 20;

/** The end of the input a request sent: a message, its index, and how many of its blocks were sent then. */
interface CacheCut {
	message: Message;
	index: number;
	blocks: number;
}

/** Whether `cut` ends before `other` does. */
function precedes(cut: CacheCut, other: CacheCut): boolean {
	return cut.index < other.index || (cut.index === other.index && cut.blocks < other.blocks);
}

/** Blocks after the last block `from` sent, through the last block `to` sent, counted until they reach the lookback. */
function blocksBetween(messages: Message[], from: CacheCut, to: CacheCut): number {
	if (from.index === to.index) return to.blocks - from.blocks;
	let blocks = (from.message.content?.length ?? 0) - from.blocks;
	for (let index = from.index + 1; index < to.index && blocks < CACHE_LOOKBACK_POSITIONS; index++) {
		blocks += messages[index]!.content?.length ?? 0;
	}
	return blocks + to.blocks;
}

function convertToolConfig(
	tools: Tool[] | undefined,
	toolChoice: BedrockOptions["toolChoice"],
	supportsStrictMode: boolean,
	model: Model<"bedrock-converse-stream">,
	disablePreferredStrictTools: boolean,
): { toolConfig: ToolConfiguration | undefined; hasPreferredStrictTools: boolean } {
	// Validate the requested choice before any early return. A forced choice on a model that
	// rejects it is an error regardless of whether tools were supplied: returning `undefined` for
	// an empty or absent tool list would discard the caller's instruction silently, which is the
	// behavior this guard exists to prevent.
	//
	// Claude Fable 5.1 rejects forced tool use on every request with a 400, whichever platform
	// serves it. Reject rather than rewriting to `auto`, which would discard an explicit caller
	// instruction. Mirrors the guards in `anthropic-messages.ts` and `openai-completions.ts`.
	// https://platform.claude.com/docs/en/build-with-claude/thinking
	if (model.compat?.supportsForcedToolChoice === false) {
		const isForced = toolChoice === "any" || (typeof toolChoice === "object" && toolChoice.type === "tool");
		if (isForced) {
			const requestedLabel = typeof toolChoice === "string" ? toolChoice : `tool "${toolChoice.name}"`;
			throw new Error(
				`Model ${model.id} does not support forced tool choice (requested: ${requestedLabel}). ` +
					`Use toolChoice "auto" with strict tool use or structured outputs instead.`,
			);
		}
	}

	// `none` is never a forced choice, so this return can never skip a rejection above.
	if (!tools?.length || toolChoice === "none") return { toolConfig: undefined, hasPreferredStrictTools: false };

	const isClaude = isAnthropicClaudeModel(model);
	const strictProfile = isClaude ? ANTHROPIC_STRICT_JSON_SCHEMA_PROFILE : undefined;
	let hasPreferredStrictTools = false;
	const bedrockTools: BedrockTool[] = tools.map((tool) => {
		const preferred = prefersJsonSchemaStrictSampling(tool);
		const strict =
			disablePreferredStrictTools && preferred
				? undefined
				: resolveJsonSchemaStrictSampling(tool, supportsStrictMode, strictProfile);
		if (strict === true && preferred) hasPreferredStrictTools = true;
		const parameters = getJsonSchemaToolParameters(tool, strict, strictProfile);
		// Claude on Bedrock rejects a root anyOf, oneOf or allOf as the Anthropic API does, so send what that API gets.
		const inputSchema =
			isClaude && hasRootCombinator(parameters) ? toAnthropicInputSchema(parameters, strict === true) : parameters;
		return {
			toolSpec: {
				name: tool.name,
				description: tool.description,
				inputSchema: { json: inputSchema as unknown as DocumentType },
				...(strict === true ? { strict: true } : {}),
			},
		};
	});

	let bedrockToolChoice: ToolChoice | undefined;
	switch (toolChoice) {
		case "auto":
			bedrockToolChoice = { auto: {} };
			break;
		case "any":
			bedrockToolChoice = { any: {} };
			break;
		default:
			if (toolChoice?.type === "tool") {
				bedrockToolChoice = { tool: { name: toolChoice.name } };
			}
	}

	return { toolConfig: { tools: bedrockTools, toolChoice: bedrockToolChoice }, hasPreferredStrictTools };
}

function mapStopReason(reason: string | undefined): { stopReason: StopReason; errorMessage?: string } {
	switch (reason) {
		case BedrockStopReason.END_TURN:
		case BedrockStopReason.STOP_SEQUENCE:
			return { stopReason: "stop" };
		case BedrockStopReason.MAX_TOKENS:
		case BedrockStopReason.MODEL_CONTEXT_WINDOW_EXCEEDED:
			return { stopReason: "length" };
		case BedrockStopReason.TOOL_USE:
			return { stopReason: "toolUse" };
		default:
			return reason
				? { stopReason: "error", errorMessage: `Provider stopped with: ${reason}` }
				: { stopReason: "error" };
	}
}

function getConfiguredBedrockRegion(options: BedrockOptions): string | undefined {
	return (
		options.region ||
		getProviderEnvValue("AWS_REGION", options.env) ||
		getProviderEnvValue("AWS_DEFAULT_REGION", options.env) ||
		undefined
	);
}

function getConfiguredBedrockCredentials(env?: ProviderEnv): BedrockRuntimeClientConfig["credentials"] | undefined {
	const accessKeyId = getProviderEnvValue("AWS_ACCESS_KEY_ID", env);
	const secretAccessKey = getProviderEnvValue("AWS_SECRET_ACCESS_KEY", env);
	if (!accessKeyId || !secretAccessKey) {
		return undefined;
	}
	const sessionToken = getProviderEnvValue("AWS_SESSION_TOKEN", env);
	return {
		accessKeyId,
		secretAccessKey,
		...(sessionToken ? { sessionToken } : {}),
	};
}

function getStandardBedrockEndpointRegion(baseUrl: string | undefined): string | undefined {
	if (!baseUrl) {
		return undefined;
	}

	try {
		const { hostname } = new URL(baseUrl);
		const match = hostname.toLowerCase().match(/^bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$/);
		return match?.[1];
	} catch {
		return undefined;
	}
}

function shouldUseExplicitBedrockEndpoint(
	baseUrl: string,
	configuredRegion: string | undefined,
	hasAmbientConfiguredProfile: boolean,
): boolean {
	const endpointRegion = getStandardBedrockEndpointRegion(baseUrl);
	if (!endpointRegion) {
		return true;
	}

	return !configuredRegion && !hasAmbientConfiguredProfile;
}

function isGovCloudBedrockTarget(model: Model<"bedrock-converse-stream">, options: BedrockOptions): boolean {
	const region = getConfiguredBedrockRegion(options);
	if (region?.toLowerCase().startsWith("us-gov-")) {
		return true;
	}

	const modelId = model.id.toLowerCase();
	return modelId.startsWith("us-gov.") || modelId.startsWith("arn:aws-us-gov:");
}

function isOpenAiGpt6AstraBedrockModel(model: Model<"bedrock-converse-stream">): boolean {
	return /^(?:global\.|us\.)?openai\.gpt-6-astra$/.test(model.id);
}

/**
 * With reasoning off, send the model's mapped `off` effort (GPT-6 Sol and Luna map it to `none`) in the same
 * field its other efforts use, as the OpenAI Responses provider does. Without a mapped value, send nothing
 * so Bedrock applies the model default.
 */
function buildOpenAiReasoningOffFields(
	model: Model<"bedrock-converse-stream">,
): { reasoning_effort: string } | { reasoning: { effort: string } } | undefined {
	const off = model.thinkingLevelMap?.off;
	if (typeof off !== "string") return undefined;
	if (isOpenAiGpt6AstraBedrockModel(model)) return { reasoning_effort: off };
	const candidates = getModelMatchCandidates(model.id, model.name);
	if (candidates.some((candidate) => candidate.includes("gpt-oss"))) return { reasoning_effort: off };
	if (candidates.some((candidate) => candidate.includes("gpt-"))) return { reasoning: { effort: off } };
	return undefined;
}

interface RequestedThinkingEffort {
	output_config?: { effort?: string };
	reasoning_effort?: string;
	reasoning?: { effort?: string };
}

/**
 * The effort `additionalModelRequestFields` asks for: Claude's `output_config.effort`, or an OpenAI model's
 * `reasoning_effort` or `reasoning.effort`.
 */
function getRequestedThinkingEffort(fields: RequestedThinkingEffort | undefined): string | undefined {
	return fields?.output_config?.effort ?? fields?.reasoning_effort ?? fields?.reasoning?.effort;
}

/**
 * A request without a reasoning level is thinking `off`. A model whose thinking map denies `off` runs at its
 * lowest supported level instead, the same request as selecting that level, when that level sends an effort.
 * A budget-thinking Claude model keeps sending no thinking fields, which already means no thinking, because
 * its level request also depends on the token adjustments `streamSimple` makes. The fallback is recorded on
 * `output`.
 */
function resolveThinkingOffOptions(
	model: Model<"bedrock-converse-stream">,
	options: BedrockOptions,
	output: AssistantMessage,
): BedrockOptions {
	const level = options.reasoning ? undefined : getThinkingOffFallbackLevel(model);
	if (level === undefined) return options;
	const reasoningOptions = { ...options, reasoning: level };
	const providerThinkingLevel = getRequestedThinkingEffort(buildAdditionalModelRequestFields(model, reasoningOptions));
	if (providerThinkingLevel === undefined) return options;
	appendThinkingOffFallbackDiagnostic(output, level, providerThinkingLevel);
	return reasoningOptions;
}

/** The fixed thinking budget a request's additional fields ask for, when thinking is enabled with one. */
function thinkingBudgetOf(fields: Record<string, any> | undefined): number | undefined {
	const thinking = fields?.thinking;
	return thinking?.type === "enabled" ? thinking.budget_tokens : undefined;
}

function buildAdditionalModelRequestFields(
	model: Model<"bedrock-converse-stream">,
	options: BedrockOptions,
): Record<string, any> | undefined {
	if (!model.reasoning) {
		return undefined;
	}
	if (!options.reasoning) {
		return buildOpenAiReasoningOffFields(model);
	}

	if (isAnthropicClaudeModel(model)) {
		// GovCloud Bedrock currently rejects the Claude thinking.display field.
		// Omit it there until the GovCloud Converse schema catches up.
		const isGovCloud = isGovCloudBedrockTarget(model, options);
		const display = isGovCloud ? undefined : (options.thinkingDisplay ?? "summarized");
		// Replayed signed thinking blocks are bound to the system prompt and tools they were
		// created with. Bedrock 400s on replay after either changes unless stale blocks are
		// dropped, matching the Anthropic provider. Skipped on GovCloud like display.
		const useBlockBinding = !isGovCloud && supportsThinkingBlockBinding(model);
		const result: Record<string, any> = supportsAdaptiveThinking(model.id, model.name)
			? {
					thinking: {
						type: "adaptive",
						...(display !== undefined ? { display } : {}),
						...(useBlockBinding ? { block_binding: { prefix_mismatch_behavior: "drop_block" } } : {}),
					},
					output_config: { effort: mapThinkingLevelToEffort(model, options.reasoning) },
					...(useBlockBinding ? { anthropic_beta: [THINKING_BINDING_CONTROLS_BETA] } : {}),
				}
			: (() => {
					const defaultBudgets: Record<ThinkingLevel, number> = {
						minimal: 1024,
						low: 2048,
						medium: 8192,
						high: 16384,
						xhigh: 16384, // Budget-based Claude clamps extended levels to high
						max: 16384,
					};

					// Custom budgets only cover token-based levels through high.
					const level = options.reasoning === "xhigh" || options.reasoning === "max" ? "high" : options.reasoning;
					const budget = options.thinkingBudgets?.[level] ?? defaultBudgets[options.reasoning];

					return {
						thinking: {
							type: "enabled",
							budget_tokens: budget,
							...(display !== undefined ? { display } : {}),
						},
					};
				})();

		if (!supportsAdaptiveThinking(model.id, model.name) && (options.interleavedThinking ?? true)) {
			result.anthropic_beta = ["interleaved-thinking-2025-05-14"];
		}

		return result;
	}

	if (isOpenAiGpt6AstraBedrockModel(model)) {
		// Bedrock maps OpenAI Chat Completions fields that are not part of Converse's
		// inferenceConfig into additionalModelRequestFields. GPT-6-Astra uses the Chat
		// Completions spelling rather than the Responses API's nested reasoning object.
		// https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-openai.html
		return { reasoning_effort: mapThinkingLevelToEffort(model, options.reasoning) };
	}

	const candidates = getModelMatchCandidates(model.id, model.name);
	if (candidates.some((candidate) => candidate.includes("gpt-oss"))) {
		return { reasoning_effort: OPENAI_GPT_OSS_EFFORT[options.reasoning] };
	}
	if (candidates.some((candidate) => candidate.includes("gpt-"))) {
		const mapped = model.thinkingLevelMap?.[options.reasoning];
		return {
			reasoning: { effort: typeof mapped === "string" ? mapped : OPENAI_GPT_EFFORT[options.reasoning] },
		};
	}

	return undefined;
}

type OpenAIGptEffort = "low" | "medium" | "high" | "xhigh" | "max";
type OpenAIGptOssEffort = "low" | "medium" | "high";

const OPENAI_GPT_EFFORT: Record<ThinkingLevel, OpenAIGptEffort> = {
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

const OPENAI_GPT_OSS_EFFORT: Record<ThinkingLevel, OpenAIGptOssEffort> = {
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "high",
	max: "high",
};

/**
 * Build a Bedrock `DocumentBlock`. Three things differ from the Anthropic path:
 *
 * - `name` is **required**, and AWS restricts it to alphanumerics, single whitespace runs,
 *   hyphens, parentheses, and square brackets — then warns the field "is vulnerable to prompt
 *   injections… we recommend that you specify a neutral name." Any caller-supplied name is
 *   sanitized to that character set, and anything left empty falls back to a generated label.
 * - `source` takes **raw bytes**, not base64: "If you use an Amazon Web Services SDK, you don't
 *   need to encode the bytes in base64." So the base64 payload is decoded here, the opposite of
 *   what the Anthropic converter does.
 * - Without citations enabled, Converse degrades to plain text extraction rather than full visual
 *   PDF understanding. That limitation is documented rather than worked around here.
 *   https://platform.claude.com/docs/en/build-with-claude/pdf-support
 *
 * `DocumentFormat` also has eight non-PDF members, but `format` is hardcoded to PDF because that
 * is the only media type `DocumentContent` declares — and the seven office/markup formats have no
 * Anthropic source variant to map onto. The block's own media type is therefore verified rather
 * than read.
 */
function createDocumentBlock(block: DocumentContent, index: number) {
	assertSupportedDocumentMimeType(block);
	const sanitized = (block.name ?? "")
		.replace(/[^a-zA-Z0-9\s\-()[\]]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return {
		format: DocumentFormat.PDF,
		name: sanitized.length > 0 ? sanitized : `document ${index + 1}`,
		source: { bytes: base64ToBytes(block.data) },
	};
}

const BEDROCK_IMAGE_FORMATS: Record<InlineImageMimeType, ImageFormat> = {
	"image/jpeg": ImageFormat.JPEG,
	"image/png": ImageFormat.PNG,
	"image/gif": ImageFormat.GIF,
	"image/webp": ImageFormat.WEBP,
};

/** An image block, or the placeholder text when Bedrock does not accept the image's media type. */
function createImageBlock(mimeType: string, data: string): { image: ImageBlock } | { text: string } {
	const inlineMimeType = inlineImageMimeType(mimeType);
	if (!inlineMimeType) return { text: unsupportedImagePlaceholder(mimeType) };
	return { image: { source: { bytes: base64ToBytes(data) }, format: BEDROCK_IMAGE_FORMATS[inlineMimeType] } };
}

function base64ToBytes(data: string): Uint8Array {
	const binaryString = atob(data);
	const bytes = new Uint8Array(binaryString.length);
	for (let i = 0; i < binaryString.length; i++) {
		bytes[i] = binaryString.charCodeAt(i);
	}
	return bytes;
}

/**
 * Decodes a stored redacted payload. The AWS SDK hands the blob over as bytes, but a
 * persisted session carries it as base64. A hand-edited or externally produced session
 * can hold a signature that is not base64; drop that block instead of failing the
 * whole request.
 */
function decodeRedactedContent(signature: string | undefined): Uint8Array | undefined {
	if (!signature) return undefined;
	try {
		return base64ToBytes(signature);
	} catch {
		return undefined;
	}
}

function bytesToBase64(chunks: Uint8Array[]): string {
	// Encrypted reasoning runs to tens of KB, so build the binary string in slices
	// rather than one concatenation per byte. The window stays under the engine's
	// argument-count limit for spread calls.
	const WINDOW = 0x8000;
	let binary = "";
	for (const chunk of chunks) {
		for (let i = 0; i < chunk.length; i += WINDOW) {
			binary += String.fromCharCode(...chunk.subarray(i, i + WINDOW));
		}
	}
	return btoa(binary);
}
