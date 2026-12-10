import type { YieldReason } from "./contracts.ts";

/**
 * The model's foreground calls of one session that wait, such as a codemode script or a `history://` read. A message
 * for the session moves each to the background once: the call returns at once, and its work goes on.
 */
export class ForegroundCalls {
	private readonly releases = new Set<(reason: YieldReason) => void>();
	/** Why a call that starts now moves to the background at once: a message waits for the session's next turn. */
	readonly waiting: () => YieldReason | undefined;

	constructor(waiting: () => YieldReason | undefined) {
		this.waiting = waiting;
	}

	/**
	 * Runs `release` once, when a message for the session arrives, or at once while one waits for the next turn.
	 * Returns what stops watching, for a call that ended first.
	 */
	watch(release: (reason: YieldReason) => void): () => void {
		const waiting = this.waiting();
		if (waiting !== undefined) {
			release(waiting);
			return () => {};
		}
		const once = (reason: YieldReason) => {
			this.releases.delete(once);
			release(reason);
		};
		this.releases.add(once);
		return () => {
			this.releases.delete(once);
		};
	}

	/** A message arrived: every watched call moves to the background. */
	release(reason: YieldReason): void {
		for (const release of [...this.releases]) release(reason);
	}
}

/** Resolves with the reason once `calls` moves the call to the background; `stop` ends the watch. */
export function foregroundRelease(calls: ForegroundCalls | undefined): {
	readonly released: Promise<YieldReason>;
	readonly stop: () => void;
} {
	if (calls === undefined) return { released: new Promise<YieldReason>(() => {}), stop: () => {} };
	const { promise, resolve } = Promise.withResolvers<YieldReason>();
	const stop = calls.watch(resolve);
	return { released: promise, stop };
}
