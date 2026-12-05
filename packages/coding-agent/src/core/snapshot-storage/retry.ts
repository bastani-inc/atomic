/**
 * Jittered exponential backoff retry loop for idempotent snapshot object-storage calls.
 *
 * Modeled on kopia's and restic's storage retry policies: retries only idempotent operations
 * on HTTP 429, 5xx, Retry-After, and transient transport errors, and never retries 4xx client,
 * auth, permission, precondition, or checksum failures.
 */

import { setLongTimeout } from "@bastani/atomic-timers";
import { SnapshotStoreError } from "./errors.js";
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
					controller.abort(new Error(`Snapshot storage request timed out after ${timeoutMs} ms`));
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

function isSocketResetError(error: SnapshotStoreError): boolean {
	if (error.code !== "unreachable") return false;
	const cause = (error as { cause?: { code?: string; cause?: { code?: string }; message?: string } }).cause;
	const codes = [cause?.code, cause?.cause?.code].filter((c): c is string => typeof c === "string");
	if (codes.some((c) => c === "ECONNRESET" || c === "EPIPE" || c === "UND_ERR_SOCKET")) return true;
	const msg = `${error.summary} ${cause?.message ?? ""}`.toLowerCase();
	return (
		msg.includes("econnreset") ||
		msg.includes("epipe") ||
		msg.includes("socket hang up") ||
		msg.includes("other side closed") ||
		msg.includes("premature close")
	);
}

/**
 * Runs an idempotent storage operation with jittered exponential backoff on `throttled`
 * and `unreachable` failures (and immediate fast retry on mid-stream socket resets, P1).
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
			const shouldRetry =
				(error.code === "throttled" || error.code === "unreachable") && error.retryable && attempt < maxRetries;
			if (!shouldRetry) throw error;
			const retryAfter = getRetryAfterMs(error);
			let delayMs: number;
			if (attempt === 0 && retryAfter === undefined && isSocketResetError(error)) {
				// P1: Retry mid-stream socket resets immediately with minimal jitter instead of waiting.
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
