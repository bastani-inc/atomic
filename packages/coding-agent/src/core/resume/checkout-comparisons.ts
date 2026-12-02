import { resolve } from "node:path";
import type { WorktreeSnapshot } from "../worktree-snapshot/types.ts";

/** Compares the checkout at `root` with `snapshot`: whether a restore is what brings it back. */
export type CompareCheckout = (snapshot: WorktreeSnapshot, root: string, signal: AbortSignal) => Promise<boolean>;

/**
 * The comparisons of a resume's checkouts with their snapshots. A resume starts them all at once and reads each where it
 * decides something. Each pair of snapshot and checkout is compared once, at most `limit` at a time. `settle` stops the
 * comparisons nothing will read and waits until every one has ended, its Git processes included, so none of them runs
 * while a checkout is restored or after the resume returns.
 */
export class CheckoutComparisons {
	private readonly verdicts = new Map<string, Promise<boolean>>();
	private readonly waiting: Array<() => void> = [];
	private stopping = new AbortController();
	private running = 0;
	private readonly limit: number;
	private readonly compare: CompareCheckout;
	private readonly signal: AbortSignal | undefined;

	constructor(limit: number, compare: CompareCheckout, signal?: AbortSignal) {
		this.limit = limit;
		this.compare = compare;
		this.signal = signal;
	}

	/** Whether the checkout at `root` needs restoring to match `snapshot`, compared once. */
	needsRestore(snapshot: WorktreeSnapshot, root: string): Promise<boolean> {
		const key = comparisonKey(snapshot, root);
		let verdict = this.verdicts.get(key);
		if (verdict === undefined) {
			const signal =
				this.signal === undefined ? this.stopping.signal : AbortSignal.any([this.signal, this.stopping.signal]);
			verdict = this.bounded(() => {
				signal.throwIfAborted();
				return this.compare(snapshot, root, signal);
			});
			// A comparison fails where it is read; one nothing reads ends quietly in `settle`.
			verdict.catch(() => {});
			this.verdicts.set(key, verdict);
		}
		return verdict;
	}

	/** Starts comparing each checkout, in order, without waiting for any of them. */
	start(checkouts: Iterable<readonly [root: string, snapshot: WorktreeSnapshot]>): void {
		for (const [root, snapshot] of checkouts) void this.needsRestore(snapshot, root);
	}

	/**
	 * Stops the comparisons still running, waits until every one has ended and forgets them all: a checkout read later
	 * is compared as it is then.
	 */
	async settle(): Promise<void> {
		this.stopping.abort();
		await Promise.allSettled(this.verdicts.values());
		this.verdicts.clear();
		this.stopping = new AbortController();
	}

	/** Settles every comparison but the one of `root` with `snapshot`, which was read before and is kept. */
	async forgetAllBut(snapshot: WorktreeSnapshot, root: string): Promise<void> {
		const key = comparisonKey(snapshot, root);
		const kept = this.verdicts.get(key);
		await this.settle();
		if (kept !== undefined) this.verdicts.set(key, kept);
	}

	private async bounded<T>(task: () => Promise<T>): Promise<T> {
		// A comparison that ends hands its slot to the next one waiting, so one started meanwhile cannot take it too.
		if (this.running >= this.limit) await new Promise<void>((resume) => this.waiting.push(resume));
		else this.running++;
		try {
			return await task();
		} finally {
			const next = this.waiting.shift();
			if (next) next();
			else this.running--;
		}
	}
}

function comparisonKey(snapshot: WorktreeSnapshot, root: string): string {
	return `${snapshot.id}\0${resolve(root)}`;
}
