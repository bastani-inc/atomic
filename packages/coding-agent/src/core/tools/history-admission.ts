import { setLongTimeout } from "@bastani/atomic-timers";
import { historyCallBound } from "./history-session.js";

/**
 * How many history searches one Atomic process runs at once when it starts (#7111). Every running search shares the
 * process's turn gate (`history-pacer.ts`), its pattern workers and its store connections. With a hundred subagents
 * searching at once each search got a sliver of them: they all ran long together, the time limit of each ran out, and
 * searches arrived faster than any finished. With 100 subagents searching for 20 minutes, 8 at once left too few
 * running for the searches arriving; 16 and 32 both kept 87-98% of the searches finishing, and 16 did best on Windows.
 * From there the number follows how long searches take ({@link HistorySearchLimit}).
 */
export const HISTORY_SEARCHES_AT_ONCE = 16;
/** The fewest history searches a process lets run at once, however long they take. */
export const HISTORY_SEARCHES_AT_LEAST = 4;
/** The most history searches a process lets run at once, however quickly they end. */
export const HISTORY_SEARCHES_AT_MOST = 64;
/** How much each search's time moves the recent time searches take: about the last four searches count. */
const RECENT_WEIGHT = 0.25;
/** How much each search's time moves the usual time searches take: about the last 600 searches count. */
const USUAL_WEIGHT = 1 / 600;
/** Searches may take up to this many times their usual time before the limit stops growing. */
const TOLERANCE = 1.5;
/** How far the limit moves toward its new value with each search. */
const SMOOTHING = 0.2;

/**
 * How many history searches a process lets run at once, following how long they take, as a gradient concurrency limit
 * does. It compares the time recent searches took with the time searches usually take. While they take no longer than
 * one and a half times the usual and more than half its places are taken, it grows by a fifth of the square root of
 * itself per search, up to {@link HISTORY_SEARCHES_AT_MOST}. As they take longer it grows more slowly, and past about
 * twice the usual time it shrinks, toward {@link HISTORY_SEARCHES_AT_LEAST} at three times the usual or more. So it
 * settles where more searches at once would only make each one slower. The usual time follows the recent one over
 * about 600 searches, and sooner when searches get quicker than half the usual.
 */
export class HistorySearchLimit {
	private value = HISTORY_SEARCHES_AT_ONCE;
	private recentMs: number | undefined;
	private usualMs: number | undefined;

	/** The searches it lets run at once now. */
	get places(): number {
		return Math.floor(this.value);
	}

	/**
	 * Takes in a search that held its place for `ms` and ended with its result, or ran past its time limit, as it gave the
	 * place back with `running` searches running.
	 */
	record(ms: number, running: number): void {
		const sample = Math.max(1, ms);
		this.recentMs = this.recentMs === undefined ? sample : this.recentMs + RECENT_WEIGHT * (sample - this.recentMs);
		this.usualMs = this.usualMs === undefined ? sample : this.usualMs + USUAL_WEIGHT * (sample - this.usualMs);
		if (this.usualMs > 2 * this.recentMs) this.usualMs *= 0.95;
		const gradient = Math.min(1, Math.max(0.5, (TOLERANCE * this.usualMs) / this.recentMs));
		let next = this.value * gradient + Math.sqrt(this.value);
		// With at most half its places taken, the limit isn't what searches wait for: it doesn't grow.
		if (running <= this.value / 2) next = Math.min(next, this.value);
		this.value = Math.min(
			HISTORY_SEARCHES_AT_MOST,
			Math.max(HISTORY_SEARCHES_AT_LEAST, this.value + SMOOTHING * (next - this.value)),
		);
	}
}

const limit = new HistorySearchLimit();

/** How many history searches this process lets run at once now. */
export function historySearchPlaces(): number {
	return limit.places;
}

interface Waiter {
	readonly admit: (release: (() => void) | undefined) => void;
	readonly signal: AbortSignal;
	readonly onAbort: () => void;
	readonly clearTimer: () => void;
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
	while (running < limit.places && waiting.length > 0) {
		const next = waiting.shift()!;
		next.signal.removeEventListener("abort", next.onAbort);
		next.clearTimer();
		running++;
		next.admit(releaseOnce());
	}
}

/**
 * Resolves, with the function that gives the place back, once fewer searches of this process run than it lets run at
 * once ({@link historySearchPlaces}) and every search that asked before this one has started or stopped. Resolves with
 * `undefined`, holding no place, if `waitMs` pass first. Rejects with `signal`'s reason as soon as it aborts while
 * waiting, holding no place. The caller gives the place back when its search ends, however it ends.
 */
export function admitHistorySearch(signal: AbortSignal, waitMs: number): Promise<(() => void) | undefined> {
	if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Operation aborted"));
	if (running < limit.places && waiting.length === 0) {
		running++;
		return Promise.resolve(releaseOnce());
	}
	return new Promise<(() => void) | undefined>((resolve, reject) => {
		const leave = () => {
			const index = waiting.indexOf(waiter);
			if (index >= 0) waiting.splice(index, 1);
		};
		const timer = setLongTimeout(
			() => {
				leave();
				signal.removeEventListener("abort", waiter.onAbort);
				resolve(undefined);
			},
			Math.max(0, waitMs),
			{ ref: false },
		);
		const waiter: Waiter = {
			admit: resolve,
			signal,
			onAbort: () => {
				leave();
				timer.clear();
				reject(signal.reason ?? new Error("Operation aborted"));
			},
			clearTimer: () => timer.clear(),
		};
		signal.addEventListener("abort", waiter.onAbort, { once: true });
		waiting.push(waiter);
	});
}

/** How long past its time limit a search that hasn't ended keeps its place. */
const HOLD_PAST_LIMIT_MS = 10_000;
let ending = 0;

/** How a search that gave its place back while still running far past its time limit ends, for its caller. */
export class HistorySearchOverdueError extends Error {
	constructor(holdMs: number) {
		super(
			`History search stopped: it was still running ${Math.round(holdMs / 1_000)} seconds after it started, past its time limit. Search again, or a narrower range.`,
		);
		this.name = "HistorySearchOverdueError";
	}
}

/**
 * Runs `run` as a history search whose time limit, `limitMs`, runs from now: it waits for a place among the searches
 * the process runs at once ({@link admitHistorySearch}), and that wait counts toward its limit. Once it has its place,
 * `run` runs with what is left of the limit as the most its history calls may take (`historyCallBound`). A search that
 * gets no place before its limit runs out, or gets one only after, runs without a place and with no time left: each
 * history URL it names reads nothing, not even which store holds it, and answers that its time ran out, with its
 * `continue with` URL. A search that gets its place gives it back when it ends, however it ends. It also gives it back as soon as
 * `signal` aborts, or {@link HOLD_PAST_LIMIT_MS} past its limit, whether or not it has ended then, while fewer such
 * searches are still ending than the process lets run at once: a search stuck waiting on a store that stopped
 * answering then holds up no search behind it. Such a search ends for its caller then, with `signal`'s reason or a
 * {@link HistorySearchOverdueError}, and what it finds later is dropped; it counts among the searches still ending
 * until it really ends. A search stopped as its place came, before it could start, doesn't start. How long each search
 * that ended with its result, or ran past its limit, held its place sets how many run at once
 * ({@link HistorySearchLimit}).
 */
export async function runAsHistorySearch<T>(
	signal: AbortSignal | undefined,
	limitMs: number,
	run: () => Promise<T>,
): Promise<T> {
	const stop = signal ?? new AbortController().signal;
	const asked = performance.now();
	const release = await admitHistorySearch(stop, limitMs);
	// A place can come after the limit ran out, from a search that ended just before the wait's own timer fired: it
	// goes back at once, as if the timer had fired first.
	if (release !== undefined && performance.now() >= asked + limitMs) release();
	if (release === undefined || performance.now() >= asked + limitMs)
		return await historyCallBound.run(asked + limitMs, run);
	const admitted = performance.now();
	const holdMs = limitMs + HOLD_PAST_LIMIT_MS;
	return await new Promise<T>((resolve, reject) => {
		let endingEarly = false;
		const giveBackEarly = (reason: unknown, overdue: boolean) => {
			if (endingEarly || ending >= limit.places) return;
			endingEarly = true;
			ending++;
			if (overdue) limit.record(performance.now() - admitted, running);
			release();
			reject(reason);
		};
		const onAbort = () => giveBackEarly(stop.reason ?? new Error("Operation aborted"), false);
		stop.addEventListener("abort", onAbort, { once: true });
		const overdue = setLongTimeout(
			() => giveBackEarly(new HistorySearchOverdueError(holdMs), true),
			Math.max(0, asked + holdMs - performance.now()),
			{ ref: false },
		);
		const ran = (async () => {
			stop.throwIfAborted();
			return await historyCallBound.run(asked + limitMs, run);
		})();
		// A search that already ended for its caller drops what it finds; otherwise its result or failure is the caller's.
		ran.then((value) => {
			if (!endingEarly && !stop.aborted) limit.record(performance.now() - admitted, running);
			resolve(value);
		}, reject).finally(() => {
			overdue.clear();
			stop.removeEventListener("abort", onAbort);
			if (endingEarly) ending--;
			release();
		});
	});
}
