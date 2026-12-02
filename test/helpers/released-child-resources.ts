import assert from "node:assert/strict";
import {
	describeAsyncResourcesSince,
	describeLiveAsyncResources,
	liveAsyncResources,
	markAsyncResources,
} from "../../scripts/perf/idle-agents/async-resources.js";

/** The timers, sockets and processes live after the first released child, counted, and what they are. */
export interface ReleasedChildResourceBaseline {
	readonly counts: Readonly<Record<string, number>>;
	readonly mark: number;
	readonly live: string;
}

/** Take the baseline once the first child is released and settled; `trackAsyncResources` must be counting. */
export function releasedChildResourceBaseline(): ReleasedChildResourceBaseline {
	const counts = liveAsyncResources();
	return { counts, mark: markAsyncResources(), live: describeLiveAsyncResources() };
}

/**
 * Taken right after the first child, a baseline can still hold shared work that ends later: the released children may
 * leave fewer resources than it, never more. A failure names what was live at the baseline and what is live now that
 * was created since.
 */
export function assertReleasedChildrenAddNoResources(baseline: ReleasedChildResourceBaseline): void {
	const now = liveAsyncResources();
	assert.deepEqual(
		Object.fromEntries(Object.entries(now).filter(([type, count]) => count > (baseline.counts[type] ?? 0))),
		{},
		`no timer, socket or process grows with released children, but ${JSON.stringify(now)} is more than the ${JSON.stringify(baseline.counts)} after the first one. Live at the baseline:\n${baseline.live}\n\nLive and created since the baseline:\n${describeAsyncResourcesSince(baseline.mark)}`,
	);
}
