/**
 * The most history searches one Atomic process runs at once (#7111). Every running search shares the process's turn
 * gate (`history-pacer.ts`), its pattern workers and its store connections. With a hundred subagents searching at once
 * each search got a sliver of them: they all ran long together, the time limit of each ran out, and searches arrived
 * faster than any finished. With at most this many at once, each finishes in a fraction of that time and the ones
 * waiting start as they end. With 100 subagents searching for 20 minutes, 8 at once left too few running for the
 * searches arriving, and the wait grew all run long; 16 and 32 both kept 87-98% of the searches finishing, and 16 did
 * best on Windows.
 */
export const HISTORY_SEARCHES_AT_ONCE = 16;

interface Waiter {
	readonly admit: (release: () => void) => void;
	readonly signal: AbortSignal;
	readonly onAbort: () => void;
}

/** The searches waiting for a place, in the order they asked. */
const waiting: Waiter[] = [];
let running = 0;

/** A release of one place: the first call gives it back, later calls do nothing. */
function releaseOnce(): () => void {
	let released = false;
	return () => {
		if (released) return;
		released = true;
		running--;
		admitWaiting();
	};
}

function admitWaiting(): void {
	while (running < HISTORY_SEARCHES_AT_ONCE && waiting.length > 0) {
		const next = waiting.shift()!;
		next.signal.removeEventListener("abort", next.onAbort);
		running++;
		next.admit(releaseOnce());
	}
}

/**
 * Resolves, with the function that gives the place back, once fewer than {@link HISTORY_SEARCHES_AT_ONCE} searches of
 * this process run and every search that asked before this one has started or stopped. Rejects with `signal`'s reason
 * as soon as it aborts while waiting, holding no place. The caller gives the place back when its search ends, however
 * it ends.
 */
export function admitHistorySearch(signal: AbortSignal): Promise<() => void> {
	if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Operation aborted"));
	if (running < HISTORY_SEARCHES_AT_ONCE && waiting.length === 0) {
		running++;
		return Promise.resolve(releaseOnce());
	}
	return new Promise<() => void>((resolve, reject) => {
		const waiter: Waiter = {
			admit: resolve,
			signal,
			onAbort: () => {
				const index = waiting.indexOf(waiter);
				if (index >= 0) waiting.splice(index, 1);
				reject(signal.reason ?? new Error("Operation aborted"));
			},
		};
		signal.addEventListener("abort", waiter.onAbort, { once: true });
		waiting.push(waiter);
	});
}

/**
 * The most searches that gave their place back before they ended, because they were stopped or ran far past their
 * time limit, as one waiting on a store that stopped answering does. While this many are still ending, a search stopped
 * or overdue keeps its place until it ends, so at most {@link HISTORY_SEARCHES_AT_ONCE} plus this many searches of the
 * process are ever unfinished.
 */
export const HISTORY_SEARCHES_ENDING_AT_MOST = HISTORY_SEARCHES_AT_ONCE;
let ending = 0;

/**
 * Runs `run` as a history search: once {@link admitHistorySearch} admits it, giving its place back when it ends,
 * however it ends. It also gives its place back as soon as `signal` aborts or `holdMs` after it started, whether or not
 * it has ended then, while fewer than {@link HISTORY_SEARCHES_ENDING_AT_MOST} such searches are still ending: a search
 * stuck waiting on a store that stopped answering then holds up no search behind it. A search stopped as its place
 * came, before it could start, doesn't start.
 */
export async function runAsHistorySearch<T>(
	signal: AbortSignal | undefined,
	holdMs: number,
	run: () => Promise<T>,
): Promise<T> {
	const stop = signal ?? new AbortController().signal;
	const release = await admitHistorySearch(stop);
	let endingEarly = false;
	const giveBackEarly = () => {
		if (endingEarly || ending >= HISTORY_SEARCHES_ENDING_AT_MOST) return;
		endingEarly = true;
		ending++;
		release();
	};
	stop.addEventListener("abort", giveBackEarly, { once: true });
	const overdue = setTimeout(giveBackEarly, holdMs);
	overdue.unref?.();
	try {
		stop.throwIfAborted();
		return await run();
	} finally {
		clearTimeout(overdue);
		stop.removeEventListener("abort", giveBackEarly);
		if (endingEarly) ending--;
		release();
	}
}
