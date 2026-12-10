import { getGitHubCopilotError } from "../providers/github-copilot-errors.ts";
import type { AssistantMessage, RetryDeadline } from "../types.ts";
import { DEFAULT_MAX_RETRY_DELAY_MS } from "./provider-retry.ts";
import {
	isProviderQuotaCode,
	isProviderQuotaExhaustionText,
	responsesDiagnosticCode,
} from "./responses-errors/codes.ts";
import { retryDeadlineReached, sleepForRetry } from "./retry-sleep.ts";
import { isStreamDeadlineFailure } from "./stream-deadline-failure/diagnostic.ts";
import { getTlsCertificateRefusal } from "./tls-certificate.ts";

function buildProviderErrorPattern(patterns: readonly string[]): RegExp {
	return new RegExp(patterns.join("|"), "i");
}

const NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN = buildProviderErrorPattern([
	// Google AI Ultra plan: the monthly allowance shared by all plan models, and a model the plan does not
	// include (a 429 with a limit of zero). The first is Google's own allowance text; the others are hints
	// api/google-interactions-errors.ts adds to Google's text, which may read "429 ... rate limit exceeded".
	"reached (?:your monthly|today's) .*?(?:allowance|limit)",
	"Monthly Google AI Ultra allowance reached",
	"is not available on the Google AI Ultra plan",
]);

const RETRYABLE_PROVIDER_ERROR_PATTERN = buildProviderErrorPattern([
	// Generic provider load, HTTP status, and server-side transient failures.
	"overloaded",
	"server_busy",
	"servers are currently busy",
	"currently experiencing high demand",
	"model is at capacity",
	"rate.?limit",
	"too many requests",
	// Status codes must not be part of a longer word or number, e.g. a request id or byte count (#11057).
	// 521-523 are Cloudflare origin errors (#3623); 529 is an overload response.
	"(?<![a-z0-9])(?:429|500|502|503|504|52[0-4]|529)(?![a-z0-9])",
	// Also matches "The service is temporarily unavailable" (#10965).
	"service.?(?:is.?)?(?:temporarily.?)?unavailable",
	"server.?error",
	"internal.?error",

	// Wrapper/provider text for transient upstream failures, including OpenRouter
	// "Provider returned error" responses (#2264).
	"provider.?returned.?(?:an.?)?error",
	"exceeded request buffer limit while retrying upstream",
	"unable to forward upstream",
	"upstream.?request.?failed",
	"upstream_stream_read_error",
	"stream was interrupted",
	"http/?2 stream failed",

	// Network, proxy, and fetch transport failures. This includes OpenAI Codex
	// raw-fetch failures such as "upstream connect", "connection refused", and
	// "reset before headers" (#733), plus OpenRouter connection drops (#3317).
	"network.?error",
	"connection.?error",
	"connection.?refused",
	"connection.?lost",
	"connection.?closed",
	"(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|UND_ERR_BODY_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_CONNECT_TIMEOUT)(?![a-z0-9_])",
	"connection reset by peer",
	"connection.?reset",
	"other side closed",
	"fetch failed",
	"request to \\S+ failed, reason:",
	"getaddrinfo",
	"ENOTFOUND",
	"EAI_AGAIN",
	"upstream.?connect",
	"reset before headers",
	"socket hang up",
	"socket connection was closed",
	"timed? out",
	"timeout",
	"terminated",

	// WebSocket transports can report close/error text instead of HTTP/fetch text.
	"websocket.?closed",
	"websocket.?error",

	// Response-body decompression failures. Node/Bun zlib rejects a body whose
	// Content-Encoding lied or whose compressed bytes were corrupted, and the
	// fetch/WebSocket layer wraps it with a "Library error:" prefix. GitHub
	// Copilot on the default `transport: "auto"` reports this as
	// "Library error: zlib error: incorrect header check" (#2553). The transfer
	// is already unusable, and a fresh attempt normally succeeds, so treat every
	// variant as a transient transport failure rather than a deterministic error.
	"zlib",
	"incorrect header check",
	"decompress",
	"library error",

	// Idle-stream deadline enforced below the HTTP layer by `withStreamDeadline`
	// so a stream that never settles cannot hang an attempt forever (#2553).
	"stream deadline exceeded",

	// Premature stream endings from SDKs and transports. Anthropic can throw
	// "stream ended without ..." and "Anthropic stream ended before message_stop"
	// (#4433); Bedrock/Smithy can throw an HTTP/2 no-response error (#3594).
	"ended without",
	"stream ended before message_stop",
	"stream ended before a terminal response event",
	"http2 request did not get a response",
	// Codex CLI mid-stream disconnect, relayed by proxies that wrap the Codex CLI,
	// e.g. "stream disconnected before completion: stream closed before response.completed" (#11057).
	"stream disconnected before completion",
	// Magpie gateway relaying a dropped upstream Anthropic stream, e.g.
	// "Claude Code's stream from Anthropic was cut short after the reply had begun" (#11879).
	"cut short after the reply had begun",
	"pending stream has been canceled",

	// Provider-requested retry delay cap failures should flow through the outer
	// retry policy so callers can surface/abort the backoff (#1123).
	"retry delay",

	// Explicit retry guidance emitted mid-stream by OpenAI Responses and Bedrock
	// stream exceptions (#6019).
	"you can retry your request",
	"try your request again",
	"please retry your request",

	// gRPC based providers (e.g. NVIDIA NIM)
	"ResourceExhausted",
	"subscription_sharing_usage_unavailable",
	"subscription_sharing_user_unavailable",
]);

/**
 * Retry policy: bounded attempts with exponential backoff (`baseDelayMs * 2^(attempt-1)`).
 * Each delay is capped by `maxAgentDelayMs` (60 seconds by default).
 * Matches `settings.retry` (`enabled`, `maxRetries`, `baseDelayMs`) in coding-agent; kept
 * here so the classifier and the policy-driven retry loop live together and stay reusable
 * by the SDK and other callers.
 */
export interface RetryPolicy {
	enabled: boolean;
	/** Max retry attempts (0 = no retries). The initial call never counts as a retry. */
	maxRetries: number;
	/** Base delay in ms. Per-attempt delay is `baseDelayMs * 2^(attempt-1)` before jitter. */
	baseDelayMs: number;
	/** Cap for locally calculated backoff in ms; server-requested waits are not shortened. Defaults to 60 seconds. */
	maxAgentDelayMs?: number;
	/**
	 * Server retry hints above this limit end the retry loop instead of shortening the wait.
	 * Defaults to 60 seconds; 0 honors the full server wait regardless of its length.
	 */
	maxRetryDelayMs?: number;
}

export const DEFAULT_MAX_AGENT_RETRY_DELAY_MS = 60_000;

export function retryDelayMs(policy: Pick<RetryPolicy, "baseDelayMs" | "maxAgentDelayMs">, attempt: number): number {
	const delay = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
	const safeDelay = Number.isFinite(delay) ? delay : Number.MAX_SAFE_INTEGER;
	return Math.min(safeDelay, policy.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS);
}

type RetryFailure = Pick<AssistantMessage, "stopReason" | "errorMessage" | "retryAfterMs" | "diagnostics">;

/**
 * Wait before retry `attempt` (1-indexed): the server retry hint when the failure
 * carries one, otherwise Atomic's capped exponential backoff. The caller checks retry eligibility first.
 */
export function failureRetryDelayMs(
	policy: Pick<RetryPolicy, "baseDelayMs" | "maxAgentDelayMs" | "maxRetryDelayMs">,
	attempt: number,
	failure: Pick<AssistantMessage, "retryAfterMs">,
): number {
	const hintMs = failure.retryAfterMs;
	if (hintMs === undefined || !Number.isFinite(hintMs) || hintMs <= 0) return retryDelayMs(policy, attempt);
	return Math.ceil(hintMs);
}

/**
 * Delay before retry `attempt` (1-indexed) of a failed assistant call, or `undefined`
 * when it is not retryable or `maxRetries` is spent.
 */
export function assistantRetryDelayMs(policy: RetryPolicy, attempt: number, message: RetryFailure): number | undefined {
	if (!policy.enabled || attempt > policy.maxRetries || !isRetryableAssistantError(message)) return undefined;
	const hintMs = message.retryAfterMs;
	const capMs = policy.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
	if (capMs > 0 && hintMs !== undefined && Number.isFinite(hintMs) && hintMs > capMs) return undefined;
	return failureRetryDelayMs(policy, attempt, message);
}

/** Optional callbacks emitted by {@link retryAssistantCall} around each retry. */
export interface RetryCallbacks {
	/** Emitted before the backoff sleep of each retry attempt (1-indexed). */
	onRetryScheduled?: (
		attempt: number,
		maxAttempts: number,
		delayMs: number,
		errorMessage: string,
	) => void | Promise<void>;
	/** Emitted after the backoff sleep, immediately before the retried call starts. */
	onRetryAttemptStart?: () => void | Promise<void>;
	/** Emitted once when the loop ends: success if a later call completed normally. */
	onRetryFinished?: (success: boolean, attempt: number, finalError?: string) => void | Promise<void>;
}

export interface RetryCallOptions extends RetryCallbacks {
	/** Do not start a retry at or after this performance.now() timestamp. Does not cancel a running call. */
	retryDeadline?: RetryDeadline;
}

class RetrySleepAbortError extends Error {
	constructor() {
		super("Aborted");
	}
}

/**
 * Run a single assistant-producing call with bounded retry on transient errors.
 *
 * Behavior:
 * - A successful response is returned immediately. Aborts are terminal and never
 *   retried, but reported as unsuccessful if they happen after a retry was scheduled.
 *   Aborts during the backoff sleep are normalized to an aborted `AssistantMessage`
 *   too, so callers do not need to care when cancellation happened.
 * - A non-retryable error (per {@link isRetryableAssistantError}, including quota/
 *   billing exhaustion) is returned immediately so deterministic errors fail fast.
 *   A server retry hint beyond the delay cap also ends retries for this call.
 * - Otherwise retries up to `maxRetries` times, waiting for the server retry hint or
 *   the exponential backoff (see {@link assistantRetryDelayMs}), emitting
 *   `onRetryScheduled` before each sleep, `onRetryAttemptStart` after each sleep before
 *   the retried call starts, and `onRetryFinished` once at the end (whether the loop
 *   ends in success, exhausted retries, or an aborted backoff).
 *
 * When `policy` is undefined or disabled, the first response is returned unchanged
 * (equivalent to calling `produce()` directly).
 */
export async function retryAssistantCall(
	produce: () => Promise<AssistantMessage>,
	policy: RetryPolicy | undefined,
	signal: AbortSignal | undefined,
	callbacks?: RetryCallOptions,
): Promise<AssistantMessage> {
	const maxAttempts = policy?.enabled ? policy.maxRetries : 0;

	let attempt = 0;
	let lastRetry: { attempt: number; errorMessage: string } | undefined;
	for (;;) {
		const response = await produce();

		// Abort: terminal but not successful. Never retry an aborted message.
		if (response.stopReason === "aborted") {
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt);
			return response;
		}

		// Success: non-error, non-abort responses return as-is.
		if (response.stopReason !== "error") {
			if (lastRetry) await callbacks?.onRetryFinished?.(true, lastRetry.attempt);
			return response;
		}

		// Non-retryable, or budget exhausted: return the final error message.
		const delayMs = policy ? assistantRetryDelayMs(policy, attempt + 1, response) : undefined;
		if (delayMs === undefined) {
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt, response.errorMessage);
			return response;
		}

		attempt++;
		lastRetry = { attempt, errorMessage: response.errorMessage || "Unknown error" };
		await callbacks?.onRetryScheduled?.(attempt, maxAttempts, delayMs, lastRetry.errorMessage);

		// Normalize aborts during retry backoff to the same AssistantMessage shape as
		// provider stream aborts, so callers do not need to care when cancellation happened.
		try {
			await sleepForRetry(delayMs, signal, () => new RetrySleepAbortError());
		} catch (error) {
			await callbacks?.onRetryFinished?.(false, attempt, lastRetry.errorMessage);
			if (error instanceof RetrySleepAbortError) {
				return { ...response, stopReason: "aborted", errorMessage: undefined };
			}
			throw error;
		}
		if (!retryDeadlineReached(callbacks?.retryDeadline)) {
			await callbacks?.onRetryAttemptStart?.();
			// The callback can itself wait past the deadline.
			if (!retryDeadlineReached(callbacks?.retryDeadline)) continue;
		}
		await callbacks?.onRetryFinished?.(false, attempt, lastRetry.errorMessage);
		return { ...response, stopReason: "aborted", errorMessage: undefined };
	}
}

/**
 * Classifies whether a failed assistant message looks like a transient provider
 * or transport error, so callers can decide if the last assistant turn should be
 * restarted.
 *
 * A GitHub Copilot failure carries its typed error, whose `retryable` decides. A request refused for its TLS
 * certificate (a `provider_tls_certificate_refused` diagnostic) is never retried. An attempt that its stream deadline
 * ended (a `provider_stream_deadline` diagnostic) is always retryable, whatever its message says.
 *
 * This does not implement retry policy. Callers should first handle context
 * overflow separately, then apply their own retry budget, backoff, and reporting
 * before restarting the assistant turn.
 */
export function isRetryableAssistantError(message: RetryFailure): boolean {
	if (message.stopReason !== "error") return false;
	// The certificate the endpoint showed is refused again by the next attempt (#6114).
	if (getTlsCertificateRefusal(message) !== undefined) return false;
	if (message.diagnostics?.some((diagnostic) => isProviderQuotaCode(responsesDiagnosticCode(diagnostic)))) {
		return false;
	}
	const copilotError = getGitHubCopilotError(message);
	if (copilotError !== undefined) return copilotError.retryable;
	if (isStreamDeadlineFailure(message)) return true;
	const errorMessage = message.errorMessage;
	if (
		!errorMessage ||
		isProviderQuotaExhaustionText(errorMessage) ||
		NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN.test(errorMessage)
	) {
		return false;
	}
	return RETRYABLE_PROVIDER_ERROR_PATTERN.test(errorMessage);
}
