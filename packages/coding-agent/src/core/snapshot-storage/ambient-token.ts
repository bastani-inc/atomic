/**
 * Shared token cache for the ambient cloud identity chains (Azure `DefaultAzureCredential`, the AWS
 * node provider chain, and Google Application Default Credentials).
 *
 * - Concurrent callers share one in-flight token request, as in Go's `singleflight` and the AWS SDK's
 *   memoized provider chain, so a burst of first requests reaches the identity endpoint once.
 * - A token is reused until `refreshMarginMs` before it expires. Inside that window the still-valid
 *   token keeps serving while one background refresh runs, as in the Azure SDK's token cycler.
 * - A failed request is dropped, so the next caller starts a new one; a rejected request is never reused.
 * - A request that fails because the identity endpoint is busy (throttled, timed out, server error), or
 *   because the chain cannot tell a busy endpoint from a missing identity, is retried once inside the
 *   shared request. If the retry also fails on a busy endpoint, callers get a retryable `throttled` or
 *   `unreachable` error instead of `credentials-missing`.
 */

import { formatDurationText } from "@bastani/atomic-ai/utils/durations/text";
import { SNAPSHOT_CLOUD_STORAGE_DOCS_URL, SnapshotStoreError } from "./errors.js";
import { createRequestAbortScope, isTransientNetworkError, sleepAbortable } from "./retry.js";

/** How a failed token request is handled. */
export type AmbientTokenFailure =
	/** The identity endpoint throttled the request: retry once, then report retryable `throttled`. */
	| "throttled"
	/** The identity endpoint timed out or failed on its side: retry once, then report retryable `unreachable`. */
	| "unreachable"
	/** The chain cannot tell a busy endpoint from a missing identity: retry once, then report the error unchanged. */
	| "unavailable"
	/** Anything else: report the error unchanged without a retry. */
	| "final";

export interface AmbientToken<T> {
	readonly value: T;
	/** Epoch milliseconds when the token stops working. `undefined` means unknown, so the token is not reused. */
	readonly expiresAtMs?: number;
}

export interface AmbientTokenSourceOptions<T> {
	readonly storageUrl: string;
	/** Cloud name used in error messages, such as "Azure". */
	readonly cloud: string;
	readonly fetchToken: (signal: AbortSignal) => Promise<AmbientToken<T>>;
	readonly classifyFailure: (error: unknown) => AmbientTokenFailure;
	readonly refreshMarginMs: number;
	/** Upper bound for one shared request, including its retry. */
	readonly timeoutMs: number;
	/** Base delay before the one retry; the actual delay is jittered between half and all of it. */
	readonly retryDelayMs: number;
	/** Extra guidance appended to the hint of `unreachable` errors. */
	readonly reachHint?: string;
}

/**
 * Classifies a token failure from HTTP status codes and messages along the error's `cause` chain:
 * 429 or a throttling message is `throttled`; 5xx, a timeout, or a transient network error is `unreachable`.
 */
export function transientTokenFailure(error: unknown): "throttled" | "unreachable" | undefined {
	const statuses: number[] = [];
	const messages: string[] = [];
	let current: unknown = error;
	for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
		const candidate = current as {
			readonly statusCode?: unknown;
			readonly status?: unknown;
			readonly response?: { readonly status?: unknown };
			readonly $metadata?: { readonly httpStatusCode?: unknown };
			readonly message?: unknown;
			readonly cause?: unknown;
		};
		for (const status of [
			candidate.statusCode,
			candidate.status,
			candidate.response?.status,
			candidate.$metadata?.httpStatusCode,
		]) {
			if (typeof status === "number") statuses.push(status);
		}
		if (typeof candidate.message === "string") messages.push(candidate.message);
		current = candidate.cause;
	}
	const text = messages.join("\n");
	if (statuses.includes(429) || /too many requests|throttl/iu.test(text)) return "throttled";
	if (statuses.some((status) => status >= 500 && status <= 599) || /timed out/iu.test(text)) return "unreachable";
	return isTransientNetworkError(error) ? "unreachable" : undefined;
}

/** Waits for `promise`, or rejects with the signal's reason as soon as `signal` aborts. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (signal === undefined) return promise;
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

export class AmbientTokenSource<T> {
	private readonly options: AmbientTokenSourceOptions<T>;
	private cached?: { readonly value: T; readonly expiresAtMs: number };
	private inFlight?: Promise<AmbientToken<T>>;
	private rejected?: T;

	constructor(options: AmbientTokenSourceOptions<T>) {
		this.options = options;
	}

	/** Returns a usable token. Aborting `signal` stops this caller's wait, never the shared request. */
	async get(signal?: AbortSignal): Promise<T> {
		signal?.throwIfAborted();
		const cached = this.cached;
		const now = Date.now();
		if (cached !== undefined && now < cached.expiresAtMs) {
			if (now + this.options.refreshMarginMs >= cached.expiresAtMs) {
				this.flight().catch(() => undefined);
			}
			return cached.value;
		}
		const token = await raceAbort(this.flight(), signal);
		if (token.expiresAtMs !== undefined && Date.now() >= token.expiresAtMs) {
			throw this.expiredError(token.expiresAtMs);
		}
		if (this.rejected !== undefined && token.value === this.rejected) throw this.rejectedError();
		return token.value;
	}

	/**
	 * Forgets `token` after the service rejected it with HTTP 401. Until another token is rejected, a
	 * request that gets this token back from the identity SDK fails instead of sending or caching it.
	 * A late rejection of an older token leaves a newer cached token in place.
	 */
	invalidate(token: T): void {
		this.rejected = token;
		if (this.cached?.value === token) this.cached = undefined;
	}

	private flight(): Promise<AmbientToken<T>> {
		this.inFlight ??= this.fetchWithOneRetry().then(
			(token) => {
				this.inFlight = undefined;
				this.cached =
					token.expiresAtMs === undefined || token.value === this.rejected
						? undefined
						: { value: token.value, expiresAtMs: token.expiresAtMs };
				return token;
			},
			(error: unknown) => {
				this.inFlight = undefined;
				throw error;
			},
		);
		return this.inFlight;
	}

	private async fetchWithOneRetry(): Promise<AmbientToken<T>> {
		const scope = createRequestAbortScope(this.options.timeoutMs);
		try {
			for (let attempt = 1; ; attempt++) {
				try {
					const token = await raceAbort(this.options.fetchToken(scope.signal), scope.signal);
					if (token.expiresAtMs !== undefined && Date.now() >= token.expiresAtMs) {
						throw this.expiredError(token.expiresAtMs);
					}
					if (this.rejected !== undefined && token.value === this.rejected) throw this.rejectedError();
					return token;
				} catch (error) {
					if (scope.timedOut()) throw this.timeoutError(error);
					if (error instanceof SnapshotStoreError) throw error;
					const failure = this.options.classifyFailure(error);
					if (failure === "final" || attempt >= 2) throw this.reportedError(failure, error);
				}
				const delayMs = Math.round(this.options.retryDelayMs * (0.5 + 0.5 * Math.random()));
				await sleepAbortable(delayMs, scope.signal).catch((error: unknown) => {
					throw this.timeoutError(error);
				});
			}
		} finally {
			scope.dispose();
		}
	}

	private reportedError(failure: AmbientTokenFailure, error: unknown): unknown {
		const { cloud, storageUrl } = this.options;
		if (failure === "throttled") {
			return new SnapshotStoreError({
				code: "throttled",
				storageUrl,
				summary: `The ${cloud} token request for ${storageUrl} was throttled`,
				hint: "Atomic retries throttled requests automatically with jittered backoff.",
				retryable: true,
				cause: error,
			});
		}
		if (failure === "unreachable") {
			return new SnapshotStoreError({
				code: "unreachable",
				storageUrl,
				summary: `The ${cloud} token request for ${storageUrl} failed with a temporary error`,
				hint: `Atomic retries automatically. If this keeps happening, check that this machine can reach its identity endpoint${this.options.reachHint ?? ""}.`,
				retryable: true,
				cause: error,
			});
		}
		return error;
	}

	private rejectedError(): SnapshotStoreError {
		const { cloud, storageUrl } = this.options;
		return new SnapshotStoreError({
			code: "credentials-missing",
			storageUrl,
			summary: `The ${cloud} identity returned the token that ${storageUrl} just rejected`,
			hint: `Check that this machine's identity is allowed to use this storage, or sign in again. Atomic asks for a new token on the next attempt. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
			retryable: false,
		});
	}

	private expiredError(expiresAtMs: number): SnapshotStoreError {
		const { cloud, storageUrl } = this.options;
		return new SnapshotStoreError({
			code: "credentials-expired",
			storageUrl,
			summary: `The ${cloud} token for ${storageUrl} expired at ${new Date(expiresAtMs).toISOString()}, before it could be used`,
			hint: "Check that this machine's clock is correct. Atomic requests a new token on the next attempt.",
			retryable: true,
		});
	}

	private timeoutError(error: unknown): SnapshotStoreError {
		const { cloud, storageUrl, timeoutMs } = this.options;
		return new SnapshotStoreError({
			code: "unreachable",
			storageUrl,
			summary: `The ${cloud} token request for ${storageUrl} timed out after ${formatDurationText(timeoutMs)}`,
			hint: `Atomic retries automatically. If this keeps happening, check that this machine can reach its identity endpoint${this.options.reachHint ?? ""}, or raise snapshots.tuning.requestTimeoutMs.`,
			retryable: true,
			cause: error,
		});
	}
}
