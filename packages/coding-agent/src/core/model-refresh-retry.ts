import type { ModelsRefreshOptions, ModelsRefreshResult } from "@bastani/atomic-ai";
import { sleepFor } from "@bastani/atomic-timers";
import type { ModelRuntime } from "./model-runtime.js";

/** How many times a refresh runs while newer refreshes keep replacing its reads before it reports the last result. */
export const SUPERSEDED_REFRESH_ATTEMPTS = 3;

/** The pause before running a replaced read again, multiplied by the attempt that follows. */
export const SUPERSEDED_REFRESH_RETRY_DELAY_MS = 100;

/** The longest a retry waits for provider registrations to settle, since registrations can keep starting. */
export const SUPERSEDED_REFRESH_SETTLE_WAIT_MS = 1_000;

type RefreshingRuntime = Pick<ModelRuntime, "refresh"> &
	Partial<Pick<ModelRuntime, "whenRegistrationRefreshesSettled">>;

function isSuperseded(error: Error): boolean {
	return "code" in error && error.code === "superseded";
}

/** Waits for registrations to settle, at most {@link SUPERSEDED_REFRESH_SETTLE_WAIT_MS}; rejects when `signal` aborts. */
async function waitForRegistrations(runtime: RefreshingRuntime, signal: AbortSignal | undefined): Promise<void> {
	const settled = runtime.whenRegistrationRefreshesSettled?.();
	if (!settled) return;
	const stop = new AbortController();
	try {
		await Promise.race([
			settled,
			sleepFor(SUPERSEDED_REFRESH_SETTLE_WAIT_MS, {
				signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
			}),
		]);
	} finally {
		stop.abort();
	}
	signal?.throwIfAborted();
}

/**
 * Refreshes the catalog for a person or a credential change, who can't act on a read that another refresh of the
 * runtime replaced (code `superseded`, such as the cache-only pass a provider registration starts). Each replaced
 * provider is read again once registrations settle (or after {@link SUPERSEDED_REFRESH_SETTLE_WAIT_MS}), up to
 * {@link SUPERSEDED_REFRESH_ATTEMPTS} runs in all; a read still replaced after that keeps its `superseded` error. The
 * caller's signal ends the waits without cancelling any registration. Library callers use `ModelRuntime.refresh` and
 * get the code.
 */
export async function refreshRetryingSuperseded(
	runtime: RefreshingRuntime,
	options: ModelsRefreshOptions = {},
): Promise<ModelsRefreshResult> {
	let result = await runtime.refresh(options);
	const errors = new Map(result.errors);
	for (let attempt = 2; attempt <= SUPERSEDED_REFRESH_ATTEMPTS && !result.aborted; attempt++) {
		const superseded = [...errors].filter(([, error]) => isSuperseded(error)).map(([providerId]) => providerId);
		if (superseded.length === 0) break;
		try {
			await waitForRegistrations(runtime, options.signal);
			await sleepFor(SUPERSEDED_REFRESH_RETRY_DELAY_MS * (attempt - 1), { signal: options.signal });
		} catch {
			return { aborted: true, errors };
		}
		result = await runtime.refresh({ ...options, providers: superseded });
		for (const providerId of superseded) {
			const error = result.errors.get(providerId);
			if (error) errors.set(providerId, error);
			else errors.delete(providerId);
		}
	}
	return { aborted: result.aborted, errors };
}
