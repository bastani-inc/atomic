/**
 * Jittered exponential backoff retry loop for idempotent snapshot object-storage calls.
 *
 * Modeled on kopia's and restic's storage retry policies: retries only idempotent operations
 * on HTTP 429, 5xx, Retry-After, and transient transport errors, and never retries 4xx client,
 * auth, permission, precondition, or checksum failures.
 */

import { formatDurationText } from "@bastani/atomic-ai/utils/durations/text";
import { setLongTimeout } from "@bastani/atomic-timers";
import { SnapshotStoreError } from "./errors.js";
import { SNAPSHOT_IDLE_TIMEOUT_CODE } from "./optional-sdk.js";
import type { SnapshotStorageTuning } from "./types.js";

export interface SnapshotRetryOptions {
	readonly tuning: Pick<SnapshotStorageTuning, "maxRetries" | "retryBaseDelayMs" | "retryMaxDelayMs">;
	readonly storageUrl: string;
	readonly operation: string;
	readonly key?: string;
	readonly signal?: AbortSignal;
	readonly onRetry?: (info: {
		readonly attempt: number;
		readonly delayMs: number;
		readonly error: SnapshotStoreError;
	}) => void;
	readonly random?: () => number;
}

/** Optional Retry-After milliseconds attached to a SnapshotStoreError by a backend adapter. */
const RETRY_AFTER_MS = Symbol.for("@bastani/atomic/snapshot-storage/retry-after-ms");

export function attachRetryAfterMs(error: SnapshotStoreError, delayMs: number | undefined): SnapshotStoreError {
	if (delayMs !== undefined && Number.isFinite(delayMs) && delayMs >= 0) {
		Object.defineProperty(error, RETRY_AFTER_MS, { value: delayMs, configurable: true });
	}
	return error;
}

export function getRetryAfterMs(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const value = Reflect.get(error, RETRY_AFTER_MS);
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(headerValue: string | undefined, nowMs = Date.now()): number | undefined {
	if (headerValue === undefined) return undefined;
	const trimmed = headerValue.trim();
	if (trimmed === "") return undefined;
	if (/^\d+$/u.test(trimmed)) {
		return Number(trimmed) * 1000;
	}
	const parsedDate = Date.parse(trimmed);
	if (!Number.isNaN(parsedDate)) {
		return Math.max(0, parsedDate - nowMs);
	}
	return undefined;
}

/** Abortable delay that never leaks timers when aborted. */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(
			new SnapshotStoreError({
				code: "aborted",
				storageUrl: "",
				summary: "Snapshot storage operation aborted",
				hint: "The operation was canceled before completion.",
				retryable: false,
				cause: signal.reason,
			}),
		);
	}
	if (ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const timer = setLongTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			timer.clear();
			reject(
				new SnapshotStoreError({
					code: "aborted",
					storageUrl: "",
					summary: "Snapshot storage operation aborted",
					hint: "The operation was canceled before completion.",
					retryable: false,
					cause: signal?.reason,
				}),
			);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Combines an optional caller AbortSignal with a per-request timeout, returning a disposable
 * handle so timers are always cleaned up on completion.
 */
export function createRequestAbortScope(
	timeoutMs: number,
	parentSignal?: AbortSignal,
): { readonly signal: AbortSignal; readonly timedOut: () => boolean; readonly dispose: () => void } {
	const controller = new AbortController();
	let didTimeout = false;
	const onParentAbort = () => {
		controller.abort(parentSignal?.reason ?? new Error("Operation aborted"));
	};
	if (parentSignal?.aborted) {
		onParentAbort();
	} else {
		parentSignal?.addEventListener("abort", onParentAbort, { once: true });
	}
	const timer =
		timeoutMs > 0 && !controller.signal.aborted
			? setLongTimeout(() => {
					didTimeout = true;
					controller.abort(new Error(`Snapshot storage request timed out after ${formatDurationText(timeoutMs)}`));
				}, timeoutMs)
			: undefined;
	return {
		signal: controller.signal,
		timedOut: () => didTimeout,
		dispose: () => {
			timer?.clear();
			parentSignal?.removeEventListener("abort", onParentAbort);
		},
	};
}

const TRANSIENT_NETWORK_CODES = new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"ETIMEDOUT",
	"EPIPE",
	"ENOTFOUND",
	"EAI_AGAIN",
	"UND_ERR_SOCKET",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_CLOSED",
	"UND_ERR_DESTROYED",
	"ERR_STREAM_PREMATURE_CLOSE",
]);

const SOCKET_RESET_CODES = new Set([
	"ECONNRESET",
	"EPIPE",
	"UND_ERR_SOCKET",
	"UND_ERR_CLOSED",
	"UND_ERR_DESTROYED",
	"ERR_STREAM_PREMATURE_CLOSE",
]);

function collectErrorChain(error: unknown): { readonly codes: string[]; readonly messages: string[] } {
	const codes: string[] = [];
	const messages: string[] = [];
	let cur: unknown = error;
	for (let depth = 0; depth < 5 && cur !== undefined && cur !== null; depth++) {
		const obj = cur as { code?: unknown; message?: unknown; cause?: unknown };
		if (typeof obj.code === "string" && obj.code.length > 0) codes.push(obj.code);
		if (typeof obj.message === "string" && obj.message.length > 0) messages.push(obj.message.toLowerCase());
		cur = obj.cause;
	}
	return { codes, messages };
}

const IDLE_TIMEOUT_CODES = new Set([SNAPSHOT_IDLE_TIMEOUT_CODE, "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

/**
 * Recognizes an idle timeout: no response headers or body bytes arrived, or the server stopped reading the request
 * body, for `idleTimeoutMs` (from `snapshotHttpFetch` or from undici's own timers).
 */
export function isIdleTimeoutError(error: unknown): boolean {
	return collectErrorChain(error).codes.some((code) => IDLE_TIMEOUT_CODES.has(code));
}

/** The most of an error response's body that is read for its error code. */
const MAX_ERROR_BODY_BYTES = 64 * 1024;

/**
 * Reads an error response's body for its error code. When the body is cut off by an idle timeout or an abort, the
 * failure is rethrown so the attempt is classified by it, not by a status code whose body never arrived.
 */
export async function readErrorResponseText(res: Response, signal?: AbortSignal): Promise<string> {
	if (res.body === null) return "";
	const reader = res.body.getReader();
	const parts: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			const kept = value.subarray(0, MAX_ERROR_BODY_BYTES - total);
			parts.push(kept);
			total += kept.byteLength;
			// An error's code is in its first few hundred bytes: the rest of a longer body is never downloaded.
			if (total >= MAX_ERROR_BODY_BYTES) {
				await reader.cancel().catch(() => {});
				break;
			}
		}
	} catch (error) {
		if (isIdleTimeoutError(error) || signal?.aborted) throw error;
		return "";
	} finally {
		reader.releaseLock();
	}
	return new TextDecoder().decode(Buffer.concat(parts));
}

/**
 * Recognizes transient transport/socket failures across nested `cause` chains (including
 * undici mid-body `TypeError: terminated` / `SocketError: other side closed`).
 */
export function isTransientNetworkError(error: unknown): boolean {
	const { codes, messages } = collectErrorChain(error);
	if (codes.some((code) => TRANSIENT_NETWORK_CODES.has(code))) return true;
	const combined = messages.join(" ");
	return (
		combined.includes("socket") ||
		combined.includes("econnreset") ||
		combined.includes("epipe") ||
		combined.includes("other side closed") ||
		combined.includes("premature close") ||
		combined.includes("terminated") ||
		combined.includes("timeout") ||
		combined.includes("network") ||
		combined.includes("fetch failed") ||
		combined.includes("connection reset")
	);
}

function isSocketResetError(error: SnapshotStoreError): boolean {
	if (error.code !== "unreachable") return false;
	const { codes, messages } = collectErrorChain(error);
	if (codes.some((code) => SOCKET_RESET_CODES.has(code))) return true;
	const combined = `${error.summary.toLowerCase()} ${messages.join(" ")}`;
	return (
		combined.includes("econnreset") ||
		combined.includes("epipe") ||
		combined.includes("socket hang up") ||
		combined.includes("other side closed") ||
		combined.includes("premature close") ||
		combined.includes("terminated")
	);
}

/**
 * Runs an idempotent storage operation with jittered exponential backoff on `throttled`
 * and `unreachable` failures (and immediate fast retry on mid-stream socket resets).
 */
export async function withSnapshotRetry<T>(
	fn: (attempt: number) => Promise<T>,
	options: SnapshotRetryOptions,
): Promise<T> {
	const maxRetries = Math.max(0, options.tuning.maxRetries);
	const baseDelayMs = Math.max(1, options.tuning.retryBaseDelayMs);
	const maxDelayMs = Math.max(baseDelayMs, options.tuning.retryMaxDelayMs);
	const random = options.random ?? Math.random;

	for (let attempt = 0; ; attempt++) {
		if (options.signal?.aborted) {
			throw new SnapshotStoreError({
				code: "aborted",
				storageUrl: options.storageUrl,
				key: options.key,
				operation: options.operation,
				summary: `Snapshot storage ${options.operation} was aborted`,
				hint: "Retry the operation when ready.",
				retryable: false,
				cause: options.signal.reason,
			});
		}
		try {
			return await fn(attempt);
		} catch (error) {
			if (!(error instanceof SnapshotStoreError)) throw error;
			const retryable = (error.code === "throttled" || error.code === "unreachable") && error.retryable;
			if (!retryable) throw error;
			if (attempt >= maxRetries) throw attempt === 0 ? error : retriesRanOut(error, attempt + 1);
			const retryAfter = getRetryAfterMs(error);
			let delayMs: number;
			if (attempt === 0 && retryAfter === undefined && isSocketResetError(error)) {
				// Retry mid-stream socket resets immediately with minimal jitter instead of waiting.
				delayMs = Math.min(25, baseDelayMs);
			} else {
				const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
				const jittered = Math.round(expDelay * (0.5 + 0.5 * random()));
				delayMs = retryAfter !== undefined ? Math.min(maxDelayMs, Math.max(jittered, retryAfter)) : jittered;
			}
			options.onRetry?.({ attempt: attempt + 1, delayMs, error });
			await sleepAbortable(delayMs, options.signal);
		}
	}
}

/**
 * The failure an operation stops on after `tries` tries: the last try's error, saying the retries ran out instead of
 * what the storage said. It keeps the last try's code, `retryable` and cause, so running the command again stays the
 * advice.
 */
function retriesRanOut(error: SnapshotStoreError, tries: number): SnapshotStoreError {
	return attachRetryAfterMs(
		new SnapshotStoreError({
			code: error.code,
			storageUrl: error.storageUrl,
			summary: error.summary,
			hint: `${error.hint} Atomic gave up after ${tries} tries, waiting between them; the last one ${error.code === "throttled" ? "was throttled" : "failed"} too.`,
			retryable: error.retryable,
			statusCode: error.statusCode,
			key: error.key,
			operation: error.operation,
			cause: error.cause,
		}),
		getRetryAfterMs(error),
	);
}
