import { setImmediate } from "node:timers";

/**
 * The process-wide turn gate of history:// work. A history call whose slice of work has run its time waits here, and
 * the gate lets one waiting call go on per event-loop turn, in the order they came. However many history calls run at
 * once, in however many sessions, history work then adds at most one slice to a turn, and timers, I/O and other
 * sessions' work run between any two slices.
 */
interface Waiter {
	readonly resolve: () => void;
	readonly signal: AbortSignal | undefined;
	readonly onAbort: () => void;
}

const waiting: Waiter[] = [];
let scheduled = false;

function releaseNext(): void {
	scheduled = false;
	const next = waiting.shift();
	if (waiting.length > 0) schedule();
	if (next === undefined) return;
	next.signal?.removeEventListener("abort", next.onAbort);
	next.resolve();
}

function schedule(): void {
	if (scheduled) return;
	scheduled = true;
	setImmediate(releaseNext);
}

/**
 * Resolves on a later event-loop turn, once every call that waited here before this one has gone on, one per turn.
 * Rejects with `signal`'s reason as soon as it aborts, and the call leaves the line.
 */
export function nextHistoryTurn(signal: AbortSignal | undefined): Promise<void> {
	if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Operation aborted"));
	return new Promise<void>((resolve, reject) => {
		const waiter: Waiter = {
			resolve,
			signal,
			onAbort: () => {
				const index = waiting.indexOf(waiter);
				if (index >= 0) waiting.splice(index, 1);
				reject(signal?.reason ?? new Error("Operation aborted"));
			},
		};
		signal?.addEventListener("abort", waiter.onAbort, { once: true });
		waiting.push(waiter);
		schedule();
	});
}
