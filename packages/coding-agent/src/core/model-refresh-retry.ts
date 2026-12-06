import type { ModelsRefreshOptions, ModelsRefreshResult } from "@bastani/atomic-ai";
import { sleepFor } from "@bastani/atomic-timers";
import type { ModelRuntime } from "./model-runtime.ts";

/** How many times a refresh runs while newer refreshes keep replacing its reads before it reports the last result. */
export const SUPERSEDED_REFRESH_ATTEMPTS = 3;

/** The pause before running a replaced read again, multiplied by the attempt that follows. */
export const SUPERSEDED_REFRESH_RETRY_DELAY_MS = 100;

type RefreshingRuntime = Pick<ModelRuntime, "refresh"> &
	Partial<Pick<ModelRuntime, "whenRegistrationRefreshesSettled">>;

function isSuperseded(error: Error): boolean {
	return "code" in error && error.code === "superseded";
}

/**
 * Refreshes the catalog for a person or a credential change, who can't act on a read that another refresh of the
 * runtime replaced (code `superseded`, such as the cache-only pass a provider registration starts). Each replaced
 * provider is read again once registrations settle, up to {@link SUPERSEDED_REFRESH_ATTEMPTS} runs in all; a read
 * still replaced after that keeps its `superseded` error. Library callers use `ModelRuntime.refresh` and get the code.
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
			await runtime.whenRegistrationRefreshesSettled?.();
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
