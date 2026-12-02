/**
 * `work`, unless `signal` aborts first: then the wait ends at once with the signal's reason, its listener removed,
 * while `work` goes on for whoever else waits on it. A caller's cancellation (Esc) ends its own wait this way (#6980).
 */
export function untilSettledOrAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (signal === undefined) return work;
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		work.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}
