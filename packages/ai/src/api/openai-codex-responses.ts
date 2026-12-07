import type * as NodeZlib from "node:zlib";
import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import type { Tool as OpenAITool, ResponseInput, ResponseStreamEvent } from "openai/resources/responses/responses.js";

import { isReadonlyPayloadHook, markUseConversionCache, splitLeadingSystemRun } from "../internal/conversion-cache.ts";
import { clampThinkingLevel } from "../models.ts";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import type {
	Api,
	AssistantMessage,
	Model,
	ProviderEnv,
	ProviderHeaders,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
	TranscriptContext,
} from "../types.ts";
import {
	appendAssistantMessageDiagnostic,
	createAssistantMessageDiagnostic,
	formatThrownValue,
} from "../utils/diagnostics.ts";
import { formatDurationText } from "../utils/durations/text.ts";
import {
	appendProviderResponseFailureDiagnostic,
	formatProviderError,
	normalizeProviderError,
} from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { headersToRecord } from "../utils/headers.ts";
import { getIdentityHeaders } from "../utils/identity.ts";
import { resolveHttpProxyUrlForTarget, resolveHttpsFallbackProxyUrl } from "../utils/node-http-proxy.ts";
import { withBoundedProviderHooks } from "../utils/provider-stream-hooks.ts";
import {
	boundProviderErrorResponse,
	remainingRequestTimeoutMs,
	withResponseTimeout,
} from "../utils/provider-waits/timeout.ts";
import { admitFetch } from "../utils/request-admission.ts";
import {
	isProviderQuotaExhaustionText,
	responsesErrorKind,
	responsesErrorRetryability,
} from "../utils/responses-errors/codes.ts";
import { getProviderRetryAfterMs, getRetryAfterMs } from "../utils/retry-hints.ts";
import { RetryDeadlineError, retryDeadlineReached, sleepForRetry } from "../utils/retry-sleep.ts";
import { ServerSentEventDecoder } from "../utils/sse.ts";
import { createStreamDeadline, StreamDeadlineError, type StreamDeadlineHandle } from "../utils/stream-deadline.ts";
import { recordStreamDeadlineFailure } from "../utils/stream-deadline-failure/diagnostic.ts";
import { getSystemMessageText } from "../utils/text.ts";
import { recordThinkingOffFallback } from "../utils/thinking-off.ts";
import {
	findTlsCertificateRefusal,
	isTlsVerificationError,
	recordTlsCertificateRefusal,
	transportFailure,
	transportFetch,
} from "../utils/tls-certificate.ts";
import {
	getCurrentSystemMessage,
	getCurrentTools,
	getDeclaredTools,
	getInitialSystemMessage,
	normalizeContext,
	resolveRequestTranscript,
	resolveTranscriptTools,
} from "../utils/transcript.ts";
import { uuidv7 } from "../utils/uuid.ts";
import { observeWebSocketTransport } from "../utils/websocket-transport.ts";
import { createGrammarToolInputProperties } from "./constrained-sampling.ts";
import { clampOpenAIPromptCacheKey } from "./openai-prompt-cache.ts";
import {
	appendServiceTierRejectedWarning,
	applyServiceTierPricing,
	assertPayloadPreservesFastRoute,
	codexServiceTierForRequest,
	convertResponsesMessages,
	convertResponsesTools,
	getResponsesToolSupport,
	isServiceTierRejection,
	processResponsesStream,
	type ResponsesServiceTier,
	resolveChatGPTBackendServiceTier,
	resolveRequestedServiceTier,
} from "./openai-responses-shared.ts";
import { buildBaseOptions } from "./simple-options.ts";

// ============================================================================
// Configuration
// ============================================================================

const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const JWT_CLAIM_PATH = "https://api.openai.com/auth" as const;
const DEFAULT_MAX_RETRIES = 0;
const BASE_DELAY_MS = 1000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
const DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS = 15_000;
// The Codex backend accepts zstd-compressed request bodies on the SSE responses
// endpoint (the same endpoint the official Codex client compresses against).
const REQUEST_COMPRESSION_ZSTD_LEVEL = 3;
const CODEX_TOOL_CALL_PROVIDERS = new Set(["openai", "openai-api", "openai-codex", "opencode"]);
const WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE = 1009;
const WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE = "websocket_connection_limit_reached";
const PREVIOUS_RESPONSE_NOT_FOUND_CODE = "previous_response_not_found";

const CODEX_RESPONSE_STATUSES = new Set<CodexResponseStatus>([
	"completed",
	"incomplete",
	"failed",
	"cancelled",
	"queued",
	"in_progress",
]);

// ============================================================================
// Types
// ============================================================================

export interface OpenAICodexResponsesOptions extends StreamOptions {
	reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	reasoningSummary?: "auto" | "concise" | "detailed" | "off" | "on" | null;
	serviceTier?: ResponsesServiceTier;
	textVerbosity?: "low" | "medium" | "high";
	toolChoice?: "auto" | "none" | "required";
}

type CodexResponseStatus = "completed" | "incomplete" | "failed" | "cancelled" | "queued" | "in_progress";

interface RequestBody {
	model: string;
	store?: boolean;
	stream?: boolean;
	instructions?: string;
	previous_response_id?: string;
	input?: ResponseInput;
	tools?: OpenAITool[];
	tool_choice?: OpenAICodexResponsesOptions["toolChoice"];
	parallel_tool_calls?: boolean;
	temperature?: number;
	reasoning?: { effort?: string; summary?: string };
	service_tier?: ResponsesServiceTier;
	text?: { verbosity?: string };
	include?: string[];
	prompt_cache_key?: string;
	[key: string]: unknown;
}

type SuccessfulAssistantMessage = AssistantMessage & { stopReason: "stop" | "length" | "toolUse" };

function assertSuccessfulOutput(output: AssistantMessage): asserts output is SuccessfulAssistantMessage {
	if (output.stopReason === "pending") {
		throw new Error("Codex stream ended without a stop reason");
	}
	if (output.stopReason === "error" || output.stopReason === "aborted") {
		throw new Error(output.errorMessage || "An unknown error occurred");
	}
}

// ============================================================================
// Retry Helpers
// ============================================================================

function isRetryableError(status: number, errorText: string, code: string | undefined): boolean {
	if (status === 402 || isProviderQuotaExhaustionText(errorText)) return false;
	const typed = responsesErrorRetryability(code);
	if (typed !== undefined) return typed;
	if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
		return true;
	}
	return /rate.?limit|overloaded|service.?unavailable|upstream.?connect|connection.?refused/i.test(errorText);
}

class RetryDelayExceededError extends Error {}

function validateRetryDelayMs(delayMs: number, response: Response, options?: StreamOptions): number {
	const maxRetryDelayMs = options?.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
	if (maxRetryDelayMs > 0 && delayMs > maxRetryDelayMs) {
		throw Object.assign(
			new RetryDelayExceededError(
				`Server requested a retry delay of ${formatDurationText(delayMs, "up")} (max: ${formatDurationText(maxRetryDelayMs, "down")})`,
			),
			{ status: response.status, retryAfterMs: delayMs },
		);
	}
	return Math.ceil(delayMs);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return sleepForRetry(ms, signal, () => new Error("Request was aborted"));
}

function normalizeTimeoutMs(value: number | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (value !== Infinity && (!Number.isFinite(value) || value < 0)) {
		throw new Error(`Invalid timeoutMs: ${String(value)}`);
	}
	return Math.floor(value);
}

// ============================================================================
// Request Compression
// ============================================================================

type ProcessWithBuiltinModule = typeof process & {
	getBuiltinModule?: (id: "node:zlib") => typeof NodeZlib;
};

function loadNodeZlib(): typeof NodeZlib | null {
	if (typeof process === "undefined" || !(process.versions?.node || process.versions?.bun)) {
		return null;
	}
	return (process as ProcessWithBuiltinModule).getBuiltinModule?.("node:zlib") ?? null;
}

// Returns the zstd-compressed body bytes, or null when compression is
// unavailable (browser/Vite builds). Callers fall back to sending the
// uncompressed JSON when this returns null.
function compressRequestBodyZstd(bodyJson: string): Uint8Array<ArrayBuffer> | null {
	const zlib = loadNodeZlib();
	if (!zlib || typeof zlib.zstdCompressSync !== "function") {
		return null;
	}
	try {
		const compressed = zlib.zstdCompressSync(bodyJson, {
			params: { [zlib.constants.ZSTD_c_compressionLevel]: REQUEST_COMPRESSION_ZSTD_LEVEL },
		});
		// A copy owns a plain ArrayBuffer, which fetch accepts as a body under every lib.
		return new Uint8Array(compressed);
	} catch {
		return null;
	}
}

// ============================================================================
// Main Stream Function
// ============================================================================

export const stream: StreamFunction<"openai-codex-responses", OpenAICodexResponsesOptions> = (
	model: Model<"openai-codex-responses">,
	context: TranscriptContext,
	options?: OpenAICodexResponsesOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "openai-codex-responses" as Api,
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

		try {
			const thinkingOffFallback =
				options?.reasoningEffort === undefined || options.reasoningEffort === "none"
					? recordThinkingOffFallback(model, output)
					: undefined;
			const reasoningOptions = thinkingOffFallback ? { ...options, reasoningEffort: thinkingOffFallback } : options;
			const apiKey = options?.apiKey;
			if (!apiKey) {
				throw new Error(`No API key for provider: ${model.provider}`);
			}

			const accountId = extractAccountId(apiKey);
			const grammarToolInputProperties =
				model.compat?.supportsOpenAIGrammarTools === true
					? createGrammarToolInputProperties(
							model.compat?.supportsMidConvoSystemMessages
								? getDeclaredTools(context.messages)
								: getCurrentTools(context.messages),
							true,
						)
					: new Map<string, string>();
			const cacheSessionId = options?.cacheRetention === "none" ? undefined : options?.sessionId;
			const codexSessionId = clampOpenAIPromptCacheKey(cacheSessionId);
			let body = buildRequestBody(model, context, reasoningOptions, codexSessionId, grammarToolInputProperties);
			const nextBody = await options?.onPayload?.(body, model);
			if (nextBody !== undefined) {
				body = nextBody as RequestBody;
			}
			assertPayloadPreservesFastRoute(model, body);
			const websocketRequestId = codexSessionId || uuidv7();
			// Codex expects an originator on every request; it is not attribution.
			const identityHeaders = { originator: "atomic", ...getIdentityHeaders(model, options?.identity) };
			const sseHeaders = buildSSEHeaders(
				identityHeaders,
				model.headers,
				options?.headers,
				accountId,
				apiKey,
				codexSessionId,
			);
			const websocketHeaders = buildWebSocketHeaders(
				identityHeaders,
				model.headers,
				options?.headers,
				accountId,
				apiKey,
				websocketRequestId,
			);
			const httpTimeoutMs = normalizeTimeoutMs(options?.timeoutMs);
			const websocketConnectTimeoutMs = normalizeTimeoutMs(options?.websocketConnectTimeoutMs);
			const transport = options?.transport || "auto";
			let startEmitted = false;
			const emitStart = () => {
				if (!startEmitted) {
					startEmitted = true;
					stream.push({ type: "start", partial: output });
				}
			};

			// One request over WebSocket (falling back to SSE), processed through to a successful stop reason.
			const runRequest = async (
				requestBody: RequestBody,
				requestSseHeaders: Headers,
				requestWebsocketHeaders: Headers,
				requestServiceTier: ResponsesServiceTier | undefined,
			): Promise<void> => {
				// Encoded only when the request goes over SSE or a transport failure report needs its size: a WebSocket
				// request sends its own frame.
				let encodedBody: string | undefined;
				const bodyJson = () => (encodedBody ??= JSON.stringify(requestBody));
				const websocketDisabledForSession = transport !== "sse" && isWebSocketSseFallbackActive(cacheSessionId);
				if (websocketDisabledForSession) {
					recordWebSocketSseFallback(cacheSessionId);
				}

				if (transport !== "sse" && !websocketDisabledForSession) {
					let websocketStarted = false;
					let retriedWebSocketConnectionLimit = false;
					let retriedMissingWebSocketContinuation = false;
					while (true) {
						websocketStarted = false;
						try {
							await processWebSocketStream(
								resolveCodexWebSocketUrl(model.baseUrl),
								requestBody,
								requestWebsocketHeaders,
								output,
								stream,
								model,
								() => {
									websocketStarted = true;
									emitStart();
								},
								streamDeadline.deadlineMs,
								websocketConnectTimeoutMs,
								cacheSessionId,
								accountId,
								grammarToolInputProperties,
								requestServiceTier,
								options,
							);

							if (options?.signal?.aborted) {
								throw new Error("Request was aborted");
							}
							assertSuccessfulOutput(output);
							return;
						} catch (error) {
							const aborted = options?.signal?.aborted;
							const connectionLimitBeforeStart =
								!websocketStarted && isWebSocketConnectionLimitReachedError(error);
							const previousResponseNotFound = isPreviousResponseNotFoundError(error);
							if (!aborted && previousResponseNotFound && !retriedMissingWebSocketContinuation) {
								retriedMissingWebSocketContinuation = true;
								continue;
							}
							if (!aborted && connectionLimitBeforeStart && !retriedWebSocketConnectionLimit) {
								retriedWebSocketConnectionLimit = true;
								continue;
							}
							if (aborted || (isCodexNonTransportError(error) && !connectionLimitBeforeStart)) {
								throw error;
							}
							// The SSE endpoint shows the same certificate: neither falls back nor remembers a fallback (#6114).
							if (findTlsCertificateRefusal(error) !== undefined) throw error;
							appendAssistantMessageDiagnostic(
								output,
								createAssistantMessageDiagnostic("provider_transport_failure", error, {
									configuredTransport: transport,
									...(websocketStarted ? {} : { fallbackTransport: "sse" }),
									eventsEmitted: websocketStarted,
									phase: websocketStarted ? "after_message_stream_start" : "before_message_stream_start",
									requestBytes: new TextEncoder().encode(bodyJson()).byteLength,
								}),
							);
							recordWebSocketFailure(cacheSessionId, error);
							if (websocketStarted) {
								throw error;
							}
							recordWebSocketSseFallback(cacheSessionId);
							break;
						}
					}
				}

				// Compress the request body once for the SSE path. The Codex backend
				// decodes Content-Encoding: zstd; the WebSocket transport above sends the
				// uncompressed JSON frame, matching the official Codex client.
				const compressedBody = compressRequestBodyZstd(bodyJson());
				if (compressedBody) {
					requestSseHeaders.set("content-encoding", "zstd");
				}
				const sseBody: Uint8Array<ArrayBuffer> | string = compressedBody ?? bodyJson();

				// Fetch with retry logic for rate limits and transient errors
				let response: Response | undefined;
				let lastError: Error | undefined;
				const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;

				for (let attempt = 0; attempt <= maxRetries; attempt++) {
					if (options?.signal?.aborted) {
						throw new Error("Request was aborted");
					}

					if (attempt > 0 && retryDeadlineReached(options?.retryDeadline))
						throw new RetryDeadlineError("Request was aborted");
					try {
						const retryDeadline = attempt > 0 ? options?.retryDeadline : undefined;
						const fetch = transportFetch(await admitFetch(options?.fetch, streamDeadline.signal, retryDeadline));
						if (retryDeadlineReached(retryDeadline)) throw new RetryDeadlineError("Request was aborted");
						const startedAt = performance.now();
						response = await withResponseTimeout(
							httpTimeoutMs,
							streamDeadline.signal,
							(signal) =>
								fetch(resolveCodexUrl(model.baseUrl), {
									method: "POST",
									headers: requestSseHeaders,
									body: sseBody,
									signal,
								}),
							"Codex SSE",
						);
						await options?.onResponse?.(
							{ status: response.status, headers: headersToRecord(response.headers) },
							model,
						);

						if (response.ok) {
							break;
						}

						response = await boundProviderErrorResponse(
							response,
							streamDeadline.signal,
							remainingRequestTimeoutMs(startedAt, httpTimeoutMs),
						);
						streamDeadline.signal?.throwIfAborted();
						const errorText = await response.text();
						const info = parseErrorResponse(errorText, response);
						const retryAfterMs = getRetryAfterMs(response.headers, errorText);
						if (attempt < maxRetries && isRetryableError(response.status, errorText, info.code)) {
							const delayMs =
								retryAfterMs === undefined
									? BASE_DELAY_MS * 2 ** attempt
									: validateRetryDelayMs(retryAfterMs, response, options);

							await sleep(delayMs, options?.signal);
							continue;
						}

						// Keep the HTTP status in the text, as the other providers' `<status>: <body>` does, so a 402
						// (exhausted quota) or 5xx is still recognizable once only the message survives.
						throw Object.assign(new Error(info.friendlyMessage || `${response.status}: ${info.message}`), {
							status: response.status,
							code: info.code,
							retryAfterMs,
						});
					} catch (error) {
						if (error instanceof RetryDeadlineError) throw error;
						if (error instanceof Error) {
							if (error.name === "AbortError" || error.message === "Request was aborted") {
								throw new Error("Request was aborted");
							}
						}
						lastError = error instanceof Error ? error : new Error(String(error));
						// HTTP failures already went through the retry policy above. A refused certificate is refused again (#6114).
						if (
							attempt < maxRetries &&
							!("status" in lastError) &&
							!lastError.message.includes("usage limit") &&
							findTlsCertificateRefusal(lastError) === undefined
						) {
							const delayMs = BASE_DELAY_MS * 2 ** attempt;
							await sleep(delayMs, options?.signal);
							continue;
						}
						throw lastError;
					}
				}

				if (!response?.ok) {
					throw lastError ?? new Error("Failed after retries");
				}

				if (!response.body) {
					throw new Error("No response body");
				}

				emitStart();
				await processStream(
					response,
					output,
					stream,
					model,
					grammarToolInputProperties,
					requestServiceTier,
					options,
					streamDeadline,
				);

				if (options?.signal?.aborted) {
					throw new Error("Request was aborted");
				}

				assertSuccessfulOutput(output);
			};

			try {
				await runRequest(
					body,
					sseHeaders,
					websocketHeaders,
					resolveCodexRequestServiceTier(model, options?.serviceTier),
				);
			} catch (error) {
				const rejectedServiceTier = body.service_tier;
				if (
					rejectedServiceTier == null ||
					options?.signal?.aborted ||
					output.content.length > 0 ||
					!isCodexServiceTierRejection(error)
				) {
					throw error;
				}
				// The backend refused the tier before producing output: retry once at the default tier, with no
				// service_tier and no tier routing hint.
				const { service_tier: _rejectedServiceTier, ...defaultTierBody } = body;
				let ranAtDefault = false;
				try {
					await runRequest(
						defaultTierBody,
						withoutCodexRoutingHint(sseHeaders),
						withoutCodexRoutingHint(websocketHeaders),
						undefined,
					);
					ranAtDefault = true;
				} finally {
					if (ranAtDefault || output.content.length > 0) {
						appendServiceTierRejectedWarning(output, model, rejectedServiceTier);
					}
				}
			}

			assertSuccessfulOutput(output);
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			output.stopReason = options?.signal?.aborted || error instanceof RetryDeadlineError ? "aborted" : "error";
			output.errorMessage =
				options?.signal?.aborted && error instanceof Error && error.name === "AbortError"
					? "Request was aborted"
					: formatProviderError(normalizeProviderError(error));
			const errorCode =
				error instanceof Error &&
				(error instanceof CodexApiError || "status" in error) &&
				"code" in error &&
				typeof error.code === "string"
					? error.code
					: undefined;
			appendProviderResponseFailureDiagnostic(output, error, errorCode);
			// Codex's own error events, protocol errors and stream event callbacks are not the connection's TLS (#6114).
			if (!isCodexNonTransportError(error)) recordTlsCertificateRefusal(output, error);
			recordStreamDeadlineFailure(output, streamDeadline, error);
			output.retryAfterMs = error instanceof Error ? getProviderRetryAfterMs(error) : undefined;
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		} finally {
			streamDeadline.cleanup();
		}
	})();

	return stream;
};

export const streamSimple: StreamFunction<"openai-codex-responses", SimpleStreamOptions> = (
	model: Model<"openai-codex-responses">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const apiKey = options?.apiKey;
	if (!apiKey) {
		throw new Error(`No API key for provider: ${model.provider}`);
	}

	const base = {
		...buildBaseOptions(model, context, options, apiKey),
		toolChoice: options?.toolChoice,
	} satisfies OpenAICodexResponsesOptions;
	const clampedReasoning = options?.reasoning ? clampThinkingLevel(model, options.reasoning) : undefined;
	const reasoningEffort = clampedReasoning === "off" ? undefined : clampedReasoning;

	return stream(model, context, {
		...base,
		reasoningEffort,
	} satisfies OpenAICodexResponsesOptions);
};

// ============================================================================
// Request Building
// ============================================================================

function buildRequestBody(
	model: Model<"openai-codex-responses">,
	context: TranscriptContext,
	options: OpenAICodexResponsesOptions | undefined,
	cacheSessionId: string | undefined,
	grammarToolInputProperties: ReadonlyMap<string, string> = createGrammarToolInputProperties(
		getDeclaredTools(context.messages),
		model.compat?.supportsOpenAIGrammarTools ?? false,
	),
): RequestBody {
	const supportsStrictMode = model.compat?.supportsStrictMode ?? true;
	const supportsOpenAIGrammarTools = model.compat?.supportsOpenAIGrammarTools ?? false;
	const supportsAdditionalTools = model.compat?.supportsAdditionalTools ?? false;
	const supportsToolSearch = model.compat?.supportsToolSearch ?? false;
	const transcriptTools = resolveTranscriptTools(
		context.messages,
		getResponsesToolSupport({
			supportsMidConvoSystemMessages: model.compat?.supportsMidConvoSystemMessages ?? false,
			supportsAdditionalTools,
			supportsToolSearch,
		}),
	);
	const supportsMidConvo = model.compat?.supportsMidConvoSystemMessages ?? false;
	const convertOptions = {
		includeSystemPrompt: false,
		grammarToolInputProperties,
		supportsMidConvoSystemMessages: supportsMidConvo,
		supportsAdditionalTools,
		supportsToolSearch,
		toolOptions: { supportsStrictMode, supportsOpenAIGrammarTools },
	};
	const messages = convertResponsesMessages(
		model,
		context,
		CODEX_TOOL_CALL_PROVIDERS,
		isReadonlyPayloadHook(options?.onPayload) ? markUseConversionCache(convertOptions) : convertOptions,
	);

	const split = splitLeadingSystemRun(context.messages, supportsMidConvo);
	const initialSystemMessage = split
		? supportsMidConvo
			? getInitialSystemMessage(context.messages)
			: split.cut > 0
				? getCurrentSystemMessage(context.messages.slice(0, split.cut))
				: undefined
		: getInitialSystemMessage(resolveRequestTranscript(context, supportsMidConvo).messages);
	const instructions = initialSystemMessage ? getSystemMessageText(initialSystemMessage) : "";
	const body: RequestBody = {
		// A fast variant keeps its canonical `-fast` id on the model object — that is the identity the
		// caller selected and records — while routing to the base upstream model plus a service tier.
		model: model.fastRoute?.upstreamModelId ?? model.id,
		store: false,
		stream: true,
		instructions: instructions || "You are a helpful assistant.",
		input: messages,
		text: { verbosity: options?.textVerbosity || "low" },
		include: ["reasoning.encrypted_content"],
		prompt_cache_key: cacheSessionId,
		tool_choice: options?.toolChoice ?? "auto",
		parallel_tool_calls: true,
	};

	if (options?.temperature !== undefined) {
		body.temperature = options.temperature;
	}

	const requestedServiceTier = resolveCodexRequestServiceTier(model, options?.serviceTier);
	if (requestedServiceTier !== undefined) {
		body.service_tier = requestedServiceTier;
	}

	if (transcriptTools.requestTools.length > 0) {
		body.tools = convertResponsesTools(transcriptTools.requestTools, {
			supportsStrictMode,
			supportsOpenAIGrammarTools,
		});
	}

	if (options?.reasoningEffort !== undefined) {
		const effort =
			options.reasoningEffort === "none"
				? model.thinkingLevelMap?.off === undefined
					? "none"
					: model.thinkingLevelMap.off
				: (model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort);
		if (effort !== null) {
			body.reasoning = {
				effort,
				summary: options.reasoningSummary ?? "auto",
			};
		}
	} else if (model.reasoning && model.thinkingLevelMap?.off !== null) {
		body.reasoning = { effort: model.thinkingLevelMap?.off ?? "none" };
	}

	return body;
}

function resolveCodexRequestServiceTier(
	model: Pick<Model<"openai-codex-responses">, "fastRoute" | "serviceTiers">,
	optionsServiceTier: ResponsesServiceTier | undefined,
): ResponsesServiceTier | undefined {
	return codexServiceTierForRequest(model, resolveRequestedServiceTier(model, optionsServiceTier));
}

function resolveCodexUrl(baseUrl?: string): string {
	const raw = baseUrl && baseUrl.trim().length > 0 ? baseUrl : DEFAULT_CODEX_BASE_URL;
	const normalized = raw.replace(/\/+$/, "");
	if (normalized.endsWith("/codex/responses")) return normalized;
	if (normalized.endsWith("/codex")) return `${normalized}/responses`;
	return `${normalized}/codex/responses`;
}

function resolveCodexWebSocketUrl(baseUrl?: string): string {
	const url = new URL(resolveCodexUrl(baseUrl));
	if (url.protocol === "https:") url.protocol = "wss:";
	if (url.protocol === "http:") url.protocol = "ws:";
	return url.toString();
}

// ============================================================================
// Response Processing
// ============================================================================

async function processStream(
	response: Response,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<"openai-codex-responses">,
	grammarToolInputProperties: ReadonlyMap<string, string>,
	requestServiceTier: ResponsesServiceTier | undefined,
	options: OpenAICodexResponsesOptions | undefined,
	streamDeadline: StreamDeadlineHandle,
): Promise<void> {
	const events = mapCodexEvents(
		parseSSE(response, streamDeadline.signal),
		output,
		model,
		options?.onProviderStreamEvent,
	);
	await processResponsesStream(streamDeadline.wrap(events), output, stream, model, {
		serviceTier: requestServiceTier,
		grammarToolInputProperties,
		resolveServiceTier: resolveChatGPTBackendServiceTier,
		applyServiceTierPricing: (usage, serviceTier) => applyServiceTierPricing(usage, serviceTier, model),
	});
}

class CodexApiError extends Error {
	readonly code?: string;
	readonly payload?: Record<string, unknown>;
	readonly retryAfterMs?: number;

	constructor(
		message: string,
		options?: { code?: string; payload?: Record<string, unknown>; cause?: unknown; retryAfterMs?: number },
	) {
		super(message);
		this.name = "CodexApiError";
		this.code = options?.code;
		this.payload = options?.payload;
		this.cause = options?.cause;
		this.retryAfterMs = options?.retryAfterMs;
	}
}

class CodexProtocolError extends Error {
	readonly payload?: unknown;

	constructor(message: string, options?: { payload?: unknown; cause?: unknown }) {
		super(message);
		this.name = "CodexProtocolError";
		this.payload = options?.payload;
		this.cause = options?.cause;
	}
}

class ProviderStreamEventCallbackError extends Error {
	constructor(cause: unknown) {
		super(formatThrownValue(cause));
		this.name = "ProviderStreamEventCallbackError";
		this.cause = cause;
	}
}

function isCodexNonTransportError(error: unknown): boolean {
	return (
		error instanceof CodexApiError ||
		error instanceof CodexProtocolError ||
		error instanceof ProviderStreamEventCallbackError
	);
}

function isWebSocketConnectionLimitReachedError(error: unknown): boolean {
	return error instanceof CodexApiError && error.code === WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE;
}

function isPreviousResponseNotFoundError(error: unknown): boolean {
	return error instanceof CodexApiError && error.code === PREVIOUS_RESPONSE_NOT_FOUND_CODE;
}

/**
 * Whether the Codex backend refused the request's `service_tier`: an HTTP 400 or a stream `error` event whose
 * message names the tier, or an error event with `param: "service_tier"`.
 */
function isCodexServiceTierRejection(error: unknown): boolean {
	if (isServiceTierRejection(error)) return true;
	if (!(error instanceof CodexApiError) || error.payload === undefined) return false;
	const nested = error.payload.error;
	const nestedParam =
		typeof nested === "object" && nested !== null ? (nested as { param?: unknown }).param : undefined;
	return error.payload.param === "service_tier" || nestedParam === "service_tier";
}

/** Atomic's Codex fast routing names the requested tier in this header; a default-tier retry must not carry it. */
const CODEX_ROUTING_HINT_HEADER = "x-codex-routing-hint";

function withoutCodexRoutingHint(headers: Headers): Headers {
	const defaultTierHeaders = new Headers(headers);
	defaultTierHeaders.delete(CODEX_ROUTING_HINT_HEADER);
	return defaultTierHeaders;
}

function extractCodexEventError(event: Record<string, unknown>): { code?: string; message?: string } {
	const nested = event.error && typeof event.error === "object" ? (event.error as Record<string, unknown>) : undefined;
	return {
		code: typeof event.code === "string" ? event.code : typeof nested?.code === "string" ? nested.code : undefined,
		message:
			typeof event.message === "string"
				? event.message
				: typeof nested?.message === "string"
					? nested.message
					: undefined,
	};
}

async function* mapCodexEvents(
	events: AsyncIterable<Record<string, unknown>>,
	output: AssistantMessage,
	model: Model<"openai-codex-responses">,
	onProviderStreamEvent: StreamOptions["onProviderStreamEvent"] | undefined,
): AsyncGenerator<ResponseStreamEvent> {
	for await (const event of events) {
		try {
			await onProviderStreamEvent?.(event, model);
		} catch (error) {
			// Keep callback failures out of Codex's WebSocket retry and SSE fallback path.
			throw new ProviderStreamEventCallbackError(error);
		}
		const type = typeof event.type === "string" ? event.type : undefined;
		if (!type) continue;

		if (type === "error") {
			const { code, message } = extractCodexEventError(event);
			throw new CodexApiError(`Codex error: ${message || code || JSON.stringify(event)}`, {
				code,
				payload: event,
			});
		}

		if (type === "response.failed") {
			const response = (event as { response?: { error?: { code?: string; message?: string } } }).response;
			const failure = response?.error;
			throw new CodexApiError(failure?.message || "Codex response failed", {
				code: failure?.code,
				payload: event,
				retryAfterMs: failure && typeof failure === "object" ? getProviderRetryAfterMs(failure) : undefined,
			});
		}

		if (type === "response.done" || type === "response.completed" || type === "response.incomplete") {
			const response = (event as { response?: { status?: unknown; end_turn?: unknown } }).response;
			if (typeof response?.end_turn === "boolean") {
				output.endTurn = response.end_turn;
			}
			const normalizedResponse = response
				? { ...response, status: normalizeCodexStatus(response.status) }
				: response;
			yield { ...event, type: "response.completed", response: normalizedResponse } as ResponseStreamEvent;
			return;
		}

		yield event as unknown as ResponseStreamEvent;
	}
}

function normalizeCodexStatus(status: unknown): CodexResponseStatus | undefined {
	if (typeof status !== "string") return undefined;
	return CODEX_RESPONSE_STATUSES.has(status as CodexResponseStatus) ? (status as CodexResponseStatus) : undefined;
}

// ============================================================================
// SSE Parsing
// ============================================================================

async function* parseSSE(response: Response, signal?: AbortSignal): AsyncGenerator<Record<string, unknown>> {
	if (!response.body) return;

	const reader = response.body.getReader();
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
			const { done, value } = await reader.read();
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			// EOF terminates the residual SSE frame.
			for (const sse of done ? decoder.end() : decoder.decode(value)) {
				const data = sse.data.trim();
				if (data && data !== "[DONE]") {
					try {
						yield JSON.parse(data) as Record<string, unknown>;
					} catch (cause) {
						throw new CodexProtocolError(`Invalid Codex SSE JSON: ${formatThrownValue(cause)}`, {
							cause,
							payload: data,
						});
					}
				}
			}

			if (done) break;
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		try {
			await reader.cancel();
		} catch {}
		try {
			reader.releaseLock();
		} catch {}
	}
}

// ============================================================================
// WebSocket Parsing
// ============================================================================

const OPENAI_BETA_RESPONSES_WEBSOCKETS = "responses_websockets=2026-02-06";
const SESSION_WEBSOCKET_CACHE_TTL_MS = 5 * 60 * 1000;
const SESSION_WEBSOCKET_MAX_AGE_MS = 55 * 60 * 1000;

type WebSocketEventType = "open" | "message" | "error" | "close";
type WebSocketListener = (event: unknown) => void;

interface WebSocketLike {
	close(code?: number, reason?: string): void;
	send(data: string): void;
	addEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
	removeEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
}

interface CachedWebSocketContinuationState {
	lastRequestBody: RequestBody;
	lastResponseId: string;
	lastResponseItems: ResponseInput;
}

interface CachedWebSocketConnection {
	socket: WebSocketLike;
	busy: boolean;
	createdAt: number;
	idleTimer?: ReturnType<typeof setTimeout>;
	continuation?: CachedWebSocketContinuationState;
}

export interface OpenAICodexWebSocketDebugStats {
	requests: number;
	connectionsCreated: number;
	connectionsReused: number;
	cachedContextRequests: number;
	storeTrueRequests: number;
	fullContextRequests: number;
	deltaRequests: number;
	lastInputItems: number;
	lastDeltaInputItems?: number;
	lastPreviousResponseId?: string;
	websocketFailures: number;
	sseFallbacks: number;
	websocketFallbackActive?: boolean;
	lastWebSocketError?: string;
}

const websocketSessionCache = new Map<string, Map<string, CachedWebSocketConnection>>();
const websocketDebugStats = new Map<string, OpenAICodexWebSocketDebugStats>();
const websocketSseFallbackSessions = new Set<string>();

function getOrCreateWebSocketDebugStats(sessionId: string): OpenAICodexWebSocketDebugStats {
	let stats = websocketDebugStats.get(sessionId);
	if (!stats) {
		stats = {
			requests: 0,
			connectionsCreated: 0,
			connectionsReused: 0,
			cachedContextRequests: 0,
			storeTrueRequests: 0,
			fullContextRequests: 0,
			deltaRequests: 0,
			lastInputItems: 0,
			websocketFailures: 0,
			sseFallbacks: 0,
		};
		websocketDebugStats.set(sessionId, stats);
	}
	return stats;
}

export function getOpenAICodexWebSocketDebugStats(sessionId: string): OpenAICodexWebSocketDebugStats | undefined {
	const stats = websocketDebugStats.get(sessionId);
	return stats ? { ...stats } : undefined;
}

export function resetOpenAICodexWebSocketDebugStats(sessionId?: string): void {
	if (sessionId) {
		websocketDebugStats.delete(sessionId);
		websocketSseFallbackSessions.delete(sessionId);
		return;
	}
	websocketDebugStats.clear();
	websocketSseFallbackSessions.clear();
}

/** Close one session's cached sockets; omit sessionId to close all. An empty key is a no-op. */
export function closeOpenAICodexWebSocketSessions(sessionId?: string): void {
	const closeEntry = (entry: CachedWebSocketConnection) => {
		if (entry.idleTimer) clearTimeout(entry.idleTimer);
		closeWebSocketSilently(entry.socket, 1000, "debug_close");
	};
	if (sessionId !== undefined) {
		for (const entry of websocketSessionCache.get(sessionId)?.values() ?? []) closeEntry(entry);
		websocketSessionCache.delete(sessionId);
		return;
	}
	for (const accountEntries of websocketSessionCache.values()) {
		for (const entry of accountEntries.values()) closeEntry(entry);
	}
	websocketSessionCache.clear();
}

registerSessionResourceCleanup(closeOpenAICodexWebSocketSessions);

function isWebSocketSseFallbackActive(sessionId: string | undefined): boolean {
	return sessionId ? websocketSseFallbackSessions.has(sessionId) : false;
}

function recordWebSocketSseFallback(sessionId: string | undefined): void {
	if (!sessionId) return;
	const stats = getOrCreateWebSocketDebugStats(sessionId);
	stats.sseFallbacks++;
	stats.websocketFallbackActive = isWebSocketSseFallbackActive(sessionId);
}

function recordWebSocketFailure(sessionId: string | undefined, error: unknown): void {
	if (!sessionId) return;
	websocketSseFallbackSessions.add(sessionId);

	const stats = getOrCreateWebSocketDebugStats(sessionId);
	stats.websocketFailures++;
	stats.lastWebSocketError = formatThrownValue(error);
	stats.websocketFallbackActive = true;
}

type WebSocketConstructor = new (
	url: string,
	protocols?: string | string[] | { headers?: Record<string, string>; dispatcher?: object },
) => WebSocketLike;

let _cachedWebsocket: WebSocketConstructor | null = null;
async function getWebSocketConstructor(env?: ProviderEnv): Promise<WebSocketConstructor | null> {
	if (!env && _cachedWebsocket) return _cachedWebsocket;

	// bun doesn't respect http proxy envs, ref: https://github.com/oven-sh/bun/issues/15489
	// TODO: remove this when bun supports proxy envs in websocket.
	if (typeof process !== "undefined" && process.versions?.bun) {
		const WebSocketWithProxy = class extends WebSocket {
			constructor(url: string | URL, options?: string | string[] | Record<string, unknown>) {
				let _opts: Record<string, unknown> = {};
				if (Array.isArray(options) || typeof options === "string") {
					_opts = { protocols: options };
				} else {
					_opts = { ...options };
				}

				const target = url.toString().replace(/^wss:/, "https:").replace(/^ws:/, "http:");
				// The proxy fetch takes in this process for the same endpoint, including the http proxy an https request
				// takes when no https proxy is set, as on Node.js.
				const proxyUrl = resolveHttpProxyUrlForTarget(target, env) ?? resolveHttpsFallbackProxyUrl(target, env);
				super(url, { ..._opts, ...(proxyUrl ? { proxy: proxyUrl.toString() } : {}) } as any);
			}
		};
		if (!env) {
			_cachedWebsocket = WebSocketWithProxy;
		}
		return WebSocketWithProxy;
	}

	const ctor = (globalThis as { WebSocket?: unknown }).WebSocket;
	if (typeof ctor !== "function") return null;
	return ctor as unknown as WebSocketConstructor;
}

class WebSocketCloseError extends Error {
	readonly code?: number;
	readonly reason?: string;
	readonly wasClean?: boolean;

	constructor(message: string, options?: { code?: number; reason?: string; wasClean?: boolean }) {
		super(message);
		this.name = "WebSocketCloseError";
		this.code = options?.code;
		this.reason = options?.reason;
		this.wasClean = options?.wasClean;
	}
}

function getWebSocketReadyState(socket: WebSocketLike): number | undefined {
	const readyState = (socket as { readyState?: unknown }).readyState;
	return typeof readyState === "number" ? readyState : undefined;
}

function isWebSocketReusable(socket: WebSocketLike): boolean {
	const readyState = getWebSocketReadyState(socket);
	// If readyState is unavailable, assume the runtime keeps it open/reusable.
	return readyState === undefined || readyState === 1;
}

function isWebSocketSessionExpired(entry: CachedWebSocketConnection): boolean {
	return Date.now() - entry.createdAt >= SESSION_WEBSOCKET_MAX_AGE_MS;
}

function closeWebSocketSilently(socket: WebSocketLike, code = 1000, reason = "done"): void {
	try {
		socket.close(code, reason);
	} catch {}
}

function scheduleSessionWebSocketExpiry(sessionId: string, accountId: string, entry: CachedWebSocketConnection): void {
	if (entry.idleTimer) {
		clearTimeout(entry.idleTimer);
	}
	entry.idleTimer = setTimeout(() => {
		if (entry.busy) return;
		closeWebSocketSilently(entry.socket, 1000, "idle_timeout");
		const accountEntries = websocketSessionCache.get(sessionId);
		if (accountEntries?.get(accountId) === entry) accountEntries.delete(accountId);
		if (accountEntries?.size === 0) websocketSessionCache.delete(sessionId);
	}, SESSION_WEBSOCKET_CACHE_TTL_MS);
}

async function connectWebSocket(
	url: string,
	headers: Headers,
	signal?: AbortSignal,
	connectTimeoutMs = DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
	env?: ProviderEnv,
): Promise<WebSocketLike> {
	const WebSocketCtor = await getWebSocketConstructor(env);
	if (!WebSocketCtor) {
		throw new Error("WebSocket transport is not available in this runtime");
	}

	const wsHeaders = headersToRecord(headers);
	delete wsHeaders["OpenAI-Beta"];

	return new Promise<WebSocketLike>((resolve, reject) => {
		let settled = false;
		let timeout: LongTimeout | undefined;
		let socket: WebSocketLike;

		// Bun's WebSocket names a refused certificate on its error event; Node.js's does not, so its connection is observed.
		const transport =
			typeof process !== "undefined" && process.versions?.bun ? undefined : observeWebSocketTransport();
		try {
			socket = new WebSocketCtor(url, {
				headers: wsHeaders,
				...(transport === undefined ? {} : { dispatcher: transport.dispatcher }),
			});
		} catch (error) {
			reject(error instanceof Error ? error : new Error(String(error)));
			return;
		}

		const cleanup = () => {
			if (timeout) {
				timeout.clear();
				timeout = undefined;
			}
			socket.removeEventListener("open", onOpen);
			socket.removeEventListener("error", onError);
			socket.removeEventListener("close", onClose);
			signal?.removeEventListener("abort", onAbort);
		};
		const fail = (error: Error, closeReason?: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (closeReason) {
				closeWebSocketSilently(socket, 1000, closeReason);
			}
			reject(error);
		};
		const onOpen: WebSocketListener = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(socket);
		};
		const onError: WebSocketListener = (event) => {
			// The connection to this URL failed before it opened: its own transport failure (#6114). On Node.js, a refused
			// certificate is what the connection itself failed with; the event names none.
			const failed = transport?.failure();
			const refusal = failed === undefined ? undefined : transportFailure(failed, url);
			fail(
				(refusal !== undefined && findTlsCertificateRefusal(refusal) !== undefined
					? refusal
					: transportFailure(extractWebSocketError(event), url)) as Error,
			);
		};
		const onClose: WebSocketListener = (event) => {
			fail(extractWebSocketCloseError(event));
		};
		const onAbort = () => {
			fail(new Error("Request was aborted"), "aborted");
		};

		socket.addEventListener("open", onOpen);
		socket.addEventListener("error", onError);
		socket.addEventListener("close", onClose);
		signal?.addEventListener("abort", onAbort);

		if (connectTimeoutMs > 0) {
			timeout = setLongTimeout(() => {
				fail(
					new Error(`WebSocket connect timeout after ${formatDurationText(connectTimeoutMs)}`),
					"connect_timeout",
				);
			}, connectTimeoutMs);
		}
		if (signal?.aborted) {
			onAbort();
		}
	});
}

async function acquireWebSocket(
	url: string,
	headers: Headers,
	sessionId: string | undefined,
	accountId: string,
	signal?: AbortSignal,
	connectTimeoutMs?: number,
	env?: ProviderEnv,
): Promise<{
	socket: WebSocketLike;
	entry?: CachedWebSocketConnection;
	reused: boolean;
	release: (options?: { keep?: boolean }) => void;
}> {
	if (!sessionId) {
		const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs, env);
		return {
			socket,
			reused: false,
			release: () => closeWebSocketSilently(socket),
		};
	}

	let accountEntries = websocketSessionCache.get(sessionId);
	const cached = accountEntries?.get(accountId);
	if (cached) {
		if (cached.idleTimer) {
			clearTimeout(cached.idleTimer);
			cached.idleTimer = undefined;
		}
		if (!cached.busy && isWebSocketSessionExpired(cached)) {
			closeWebSocketSilently(cached.socket, 1000, "connection_age_limit");
			accountEntries?.delete(accountId);
			if (accountEntries?.size === 0) websocketSessionCache.delete(sessionId);
		} else if (!cached.busy && isWebSocketReusable(cached.socket)) {
			cached.busy = true;
			return {
				socket: cached.socket,
				entry: cached,
				reused: true,
				release: ({ keep } = {}) => {
					if (!keep || !isWebSocketReusable(cached.socket)) {
						closeWebSocketSilently(cached.socket);
						const currentEntries = websocketSessionCache.get(sessionId);
						if (currentEntries?.get(accountId) === cached) currentEntries.delete(accountId);
						if (currentEntries?.size === 0) websocketSessionCache.delete(sessionId);
						return;
					}
					cached.busy = false;
					scheduleSessionWebSocketExpiry(sessionId, accountId, cached);
				},
			};
		}
		if (cached.busy) {
			const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs, env);
			return {
				socket,
				reused: false,
				release: () => {
					closeWebSocketSilently(socket);
				},
			};
		}
		if (!isWebSocketReusable(cached.socket)) {
			closeWebSocketSilently(cached.socket);
			accountEntries?.delete(accountId);
			if (accountEntries?.size === 0) websocketSessionCache.delete(sessionId);
		}
	}

	const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs, env);
	const entry: CachedWebSocketConnection = { socket, busy: true, createdAt: Date.now() };
	accountEntries = websocketSessionCache.get(sessionId);
	if (!accountEntries) {
		accountEntries = new Map();
		websocketSessionCache.set(sessionId, accountEntries);
	}
	accountEntries.set(accountId, entry);
	return {
		socket,
		entry,
		reused: false,
		release: ({ keep } = {}) => {
			if (!keep || !isWebSocketReusable(entry.socket)) {
				closeWebSocketSilently(entry.socket);
				if (entry.idleTimer) clearTimeout(entry.idleTimer);
				const currentEntries = websocketSessionCache.get(sessionId);
				if (currentEntries?.get(accountId) === entry) currentEntries.delete(accountId);
				if (currentEntries?.size === 0) websocketSessionCache.delete(sessionId);
				return;
			}
			entry.busy = false;
			scheduleSessionWebSocketExpiry(sessionId, accountId, entry);
		},
	};
}

/**
 * How Bun's WebSocket reports a handshake its TLS refused: the runtime's reason after its own prefix, with the
 * certificate's code on the event's error (#6114).
 */
// The URL may hold any character, an apostrophe included: the reason follows the last such phrase.
const WEBSOCKET_TLS_HANDSHAKE_FAILURE = /^WebSocket connection to '.*' failed: TLS handshake failed: (.+)$/s;

/** The certificate a WebSocket's own error event says its TLS refused, as an error with the runtime's reason. */
function webSocketCertificateRefusal(error: Error): Error | undefined {
	if (isTlsVerificationError(error)) return error;
	const reason = WEBSOCKET_TLS_HANDSHAKE_FAILURE.exec(error.message)?.[1];
	const code = (error as { code?: unknown }).code;
	if (reason === undefined || typeof code !== "string") return undefined;
	const refusal = Object.assign(new Error(reason, { cause: error }), { code });
	return isTlsVerificationError(refusal) ? refusal : undefined;
}

function extractWebSocketError(event: unknown): Error {
	if (event && typeof event === "object") {
		const nestedError = "error" in event ? (event as { error?: unknown }).error : undefined;
		// Bun's event carries the refused certificate's code on its error only (#6114).
		const refusal = nestedError instanceof Error ? webSocketCertificateRefusal(nestedError) : undefined;
		if (refusal !== undefined) return refusal;

		const message = "message" in event ? (event as { message?: unknown }).message : undefined;
		if (typeof message === "string" && message.length > 0) {
			return new Error(message);
		}

		if (nestedError instanceof Error && nestedError.message.length > 0) {
			return nestedError;
		}
		if (nestedError && typeof nestedError === "object" && "message" in nestedError) {
			const nestedMessage = (nestedError as { message?: unknown }).message;
			if (typeof nestedMessage === "string" && nestedMessage.length > 0) {
				return new Error(nestedMessage);
			}
		}
	}
	return new Error("WebSocket error");
}

function extractWebSocketCloseError(event: unknown): Error {
	if (event && typeof event === "object") {
		const code = "code" in event ? (event as { code?: unknown }).code : undefined;
		const reason = "reason" in event ? (event as { reason?: unknown }).reason : undefined;
		const wasClean = "wasClean" in event ? (event as { wasClean?: unknown }).wasClean : undefined;
		const codeText = typeof code === "number" ? ` ${code}` : "";
		let reasonText = typeof reason === "string" && reason.length > 0 ? ` ${reason}` : "";
		if (!reasonText && code === WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE) {
			reasonText = " message too big";
		}
		return new WebSocketCloseError(`WebSocket closed${codeText}${reasonText}`.trim(), {
			code: typeof code === "number" ? code : undefined,
			reason: typeof reason === "string" && reason.length > 0 ? reason : undefined,
			wasClean: typeof wasClean === "boolean" ? wasClean : undefined,
		});
	}
	return new Error("WebSocket closed");
}

async function decodeWebSocketData(data: unknown): Promise<string | null> {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) {
		return new TextDecoder().decode(new Uint8Array(data));
	}
	if (ArrayBuffer.isView(data)) {
		const view = data as ArrayBufferView;
		return new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
	}
	if (data && typeof data === "object" && "arrayBuffer" in data) {
		const blobLike = data as { arrayBuffer: () => Promise<ArrayBuffer> };
		const arrayBuffer = await blobLike.arrayBuffer();
		return new TextDecoder().decode(new Uint8Array(arrayBuffer));
	}
	return null;
}

async function* parseWebSocket(socket: WebSocketLike, signal?: AbortSignal): AsyncGenerator<Record<string, unknown>> {
	const queue: Record<string, unknown>[] = [];
	let pending: (() => void) | null = null;
	let done = false;
	let failed: Error | null = null;
	let sawCompletion = false;

	const wake = () => {
		if (!pending) return;
		const resolve = pending;
		pending = null;
		resolve();
	};

	const onMessage: WebSocketListener = (event) => {
		void (async () => {
			let text: string | null = null;
			try {
				if (!event || typeof event !== "object" || !("data" in event)) return;
				text = await decodeWebSocketData((event as { data?: unknown }).data);
				if (!text) return;
				const parsed = JSON.parse(text) as Record<string, unknown>;
				const type = typeof parsed.type === "string" ? parsed.type : "";
				if (type === "response.completed" || type === "response.done" || type === "response.incomplete") {
					sawCompletion = true;
					done = true;
				}
				queue.push(parsed);
				wake();
			} catch (cause) {
				failed = new CodexProtocolError(`Invalid Codex WebSocket JSON: ${formatThrownValue(cause)}`, {
					cause,
					payload: text,
				});
				done = true;
				wake();
			}
		})();
	};

	const onError: WebSocketListener = (event) => {
		failed = extractWebSocketError(event);
		done = true;
		wake();
	};

	const onClose: WebSocketListener = (event) => {
		if (sawCompletion) {
			done = true;
			wake();
			return;
		}
		if (!failed) {
			failed = extractWebSocketCloseError(event);
		}
		done = true;
		wake();
	};

	const onAbort = () => {
		failed = new Error("Request was aborted");
		done = true;
		wake();
	};

	socket.addEventListener("message", onMessage);
	socket.addEventListener("error", onError);
	socket.addEventListener("close", onClose);
	signal?.addEventListener("abort", onAbort);

	try {
		while (true) {
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			if (queue.length > 0) {
				yield queue.shift()!;
				continue;
			}
			if (done) break;
			await new Promise<void>((resolve) => {
				pending = resolve;
			});
		}

		if (failed) {
			throw failed;
		}
		if (!sawCompletion) {
			throw new Error("WebSocket stream closed before response.completed");
		}
	} finally {
		socket.removeEventListener("message", onMessage);
		socket.removeEventListener("error", onError);
		socket.removeEventListener("close", onClose);
		signal?.removeEventListener("abort", onAbort);
	}
}

function requestBodyWithoutInput(body: RequestBody): RequestBody {
	const { input: _input, previous_response_id: _previousResponseId, ...rest } = body;
	return rest;
}

function responseInputsEqual(a: ResponseInput | undefined, b: ResponseInput | undefined): boolean {
	return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

function requestBodiesMatchExceptInput(a: RequestBody, b: RequestBody): boolean {
	return JSON.stringify(requestBodyWithoutInput(a)) === JSON.stringify(requestBodyWithoutInput(b));
}

function getCachedWebSocketInputDelta(
	body: RequestBody,
	continuation: CachedWebSocketContinuationState,
): ResponseInput | undefined {
	if (!requestBodiesMatchExceptInput(body, continuation.lastRequestBody)) {
		return undefined;
	}

	const currentInput = body.input ?? [];
	const baseline = [...(continuation.lastRequestBody.input ?? []), ...continuation.lastResponseItems];
	if (currentInput.length < baseline.length) {
		return undefined;
	}

	const prefix = currentInput.slice(0, baseline.length);
	if (!responseInputsEqual(prefix, baseline)) {
		return undefined;
	}

	return currentInput.slice(baseline.length);
}

function buildCachedWebSocketRequestBody(entry: CachedWebSocketConnection, body: RequestBody): RequestBody {
	const continuation = entry.continuation;
	if (!continuation) {
		return body;
	}

	const delta = getCachedWebSocketInputDelta(body, continuation);
	if (!delta || !continuation.lastResponseId) {
		entry.continuation = undefined;
		return body;
	}

	return {
		...body,
		previous_response_id: continuation.lastResponseId,
		input: delta,
	};
}

async function* startWebSocketOutputOnFirstEvent(
	events: AsyncIterable<ResponseStreamEvent>,
	onStart: () => void,
): AsyncGenerator<ResponseStreamEvent> {
	let started = false;
	for await (const event of events) {
		if (!started) {
			started = true;
			onStart();
		}
		yield event;
	}
}

async function processWebSocketStream(
	url: string,
	body: RequestBody,
	headers: Headers,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<"openai-codex-responses">,
	onStart: () => void,
	idleTimeoutMs: number | undefined,
	websocketConnectTimeoutMs: number | undefined,
	cacheSessionId: string | undefined,
	accountId: string,
	grammarToolInputProperties: ReadonlyMap<string, string>,
	requestServiceTier: ResponsesServiceTier | undefined,
	options?: OpenAICodexResponsesOptions,
): Promise<void> {
	const { socket, entry, reused, release } = await acquireWebSocket(
		url,
		headers,
		cacheSessionId,
		accountId,
		options?.signal,
		websocketConnectTimeoutMs,
		options?.env,
	);
	let keepConnection = true;
	const useCachedContext = options?.transport === "websocket-cached" || options?.transport === "auto";
	// ChatGPT Codex Responses rejects `store: true` ("Store must be set to false").
	// WebSocket continuation still works via connection-scoped previous_response_id state.
	const fullBody = body;
	const requestBody = useCachedContext && entry ? buildCachedWebSocketRequestBody(entry, fullBody) : fullBody;
	const stats = cacheSessionId ? getOrCreateWebSocketDebugStats(cacheSessionId) : undefined;
	if (stats) {
		stats.requests++;
		if (reused) stats.connectionsReused++;
		else stats.connectionsCreated++;
		if (useCachedContext) stats.cachedContextRequests++;
		if (requestBody.store === true) stats.storeTrueRequests++;
		stats.lastInputItems = requestBody.input?.length ?? 0;
		if (requestBody.previous_response_id) {
			stats.deltaRequests++;
			stats.lastDeltaInputItems = requestBody.input?.length ?? 0;
			stats.lastPreviousResponseId = requestBody.previous_response_id;
		} else {
			stats.fullContextRequests++;
			stats.lastDeltaInputItems = undefined;
			stats.lastPreviousResponseId = undefined;
		}
	}
	// This deadline belongs to the WebSocket attempt only: a stall before output can still switch to SSE.
	const websocketDeadline = createStreamDeadline(idleTimeoutMs ?? 0, options?.signal, stream);
	try {
		socket.send(JSON.stringify({ type: "response.create", ...requestBody }));
		const events = mapCodexEvents(
			parseWebSocket(socket, websocketDeadline.signal),
			output,
			model,
			options?.onProviderStreamEvent,
		);
		await processResponsesStream(
			websocketDeadline.wrap(startWebSocketOutputOnFirstEvent(events, onStart)),
			output,
			stream,
			model,
			{
				serviceTier: requestServiceTier,
				grammarToolInputProperties,
				resolveServiceTier: resolveChatGPTBackendServiceTier,
				applyServiceTierPricing: (usage, serviceTier) => applyServiceTierPricing(usage, serviceTier, model),
			},
		);
		if (options?.signal?.aborted) {
			keepConnection = false;
		} else if (useCachedContext && entry && output.responseId) {
			const responseItems = convertResponsesMessages(
				model,
				normalizeContext({ messages: [output] }),
				CODEX_TOOL_CALL_PROVIDERS,
				{
					includeSystemPrompt: false,
					grammarToolInputProperties,
				},
			).filter((item) => item.type !== "function_call_output" && item.type !== "custom_tool_call_output");
			entry.continuation = {
				lastRequestBody: fullBody,
				lastResponseId: output.responseId,
				lastResponseItems: responseItems,
			};
		}
	} catch (error) {
		if (entry) {
			entry.continuation = undefined;
		}
		keepConnection = false;
		if (error instanceof StreamDeadlineError) {
			closeWebSocketSilently(socket, 1000, "idle_timeout");
			throw new Error(`WebSocket idle timeout after ${formatDurationText(error.deadlineMs)}`);
		}
		throw error;
	} finally {
		websocketDeadline.cleanup();
		release({ keep: keepConnection });
	}
}

// ============================================================================
// Error Handling
// ============================================================================

function parseErrorResponse(
	raw: string,
	response: Response,
): { message: string; friendlyMessage?: string; code?: string } {
	let message = raw || response.statusText || "Request failed";
	let friendlyMessage: string | undefined;
	let code: string | undefined;

	try {
		const parsed = JSON.parse(raw) as {
			error?: { code?: string; type?: string; message?: string; plan_type?: string; resets_at?: number };
		};
		const err = parsed?.error;
		if (err) {
			code = err.code || err.type;
			const kind = responsesErrorKind(code);
			if (kind === "quota_exhausted" || (kind === undefined && response.status === 429)) {
				const plan = err.plan_type ? ` (${err.plan_type.toLowerCase()} plan)` : "";
				const resetInMs = err.resets_at ? err.resets_at * 1000 - Date.now() : undefined;
				const when =
					resetInMs === undefined
						? ""
						: resetInMs > 0
							? ` Try again in ${formatDurationText(resetInMs, "up")}.`
							: " Try again now.";
				friendlyMessage = `You have hit your ChatGPT usage limit${plan}.${when}`.trim();
			}
			message = err.message || friendlyMessage || message;
		}
	} catch {}

	return { message, friendlyMessage, code };
}

// ============================================================================
// Auth & Headers
// ============================================================================

function extractAccountId(token: string): string {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) throw new Error("Invalid token");
		const payload = JSON.parse(atob(parts[1]));
		const accountId = payload?.[JWT_CLAIM_PATH]?.chatgpt_account_id;
		if (!accountId) throw new Error("No account ID in token");
		return accountId;
	} catch {
		throw new Error("Failed to extract accountId from token");
	}
}

function buildBaseCodexHeaders(
	defaultHeaders: Record<string, string>,
	initHeaders: Record<string, string> | undefined,
	additionalHeaders: ProviderHeaders | undefined,
	accountId: string,
	token: string,
): Headers {
	// Defaults first so model and caller headers can override them, matching the other providers.
	const headers = new Headers(defaultHeaders);
	for (const [key, value] of Object.entries(initHeaders || {})) {
		headers.set(key, value);
	}
	for (const [key, value] of Object.entries(additionalHeaders || {})) {
		if (value === null) {
			headers.delete(key);
		} else {
			headers.set(key, value);
		}
	}
	headers.set("Authorization", `Bearer ${token}`);
	headers.set("chatgpt-account-id", accountId);
	return headers;
}

function buildSSEHeaders(
	defaultHeaders: Record<string, string>,
	initHeaders: Record<string, string> | undefined,
	additionalHeaders: ProviderHeaders | undefined,
	accountId: string,
	token: string,
	sessionId?: string,
): Headers {
	const headers = buildBaseCodexHeaders(defaultHeaders, initHeaders, additionalHeaders, accountId, token);
	headers.set("OpenAI-Beta", "responses=experimental");
	headers.set("accept", "text/event-stream");
	headers.set("content-type", "application/json");

	if (sessionId) {
		headers.set("session-id", sessionId);
		headers.set("x-client-request-id", sessionId);
	}

	return headers;
}

function buildWebSocketHeaders(
	defaultHeaders: Record<string, string>,
	initHeaders: Record<string, string> | undefined,
	additionalHeaders: ProviderHeaders | undefined,
	accountId: string,
	token: string,
	requestId: string,
): Headers {
	const headers = buildBaseCodexHeaders(defaultHeaders, initHeaders, additionalHeaders, accountId, token);
	headers.delete("accept");
	headers.delete("content-type");
	headers.delete("OpenAI-Beta");
	headers.delete("openai-beta");
	headers.set("OpenAI-Beta", OPENAI_BETA_RESPONSES_WEBSOCKETS);
	headers.set("x-client-request-id", requestId);
	headers.set("session-id", requestId);
	return headers;
}
