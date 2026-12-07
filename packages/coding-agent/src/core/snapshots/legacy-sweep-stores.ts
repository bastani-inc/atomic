import type { LongTimeout } from "@bastani/atomic-timers";
import type { SessionStore } from "../storage/session/types.js";

/** The background cleanup pass of one store: when it last ran, its pending timer and run, and whether the store closed. */
export interface StoreSweepState {
	lastRunAt: number;
	/** Whether a pass of this process deleted old blobs, so that finishing is worth a notice about the freed space. */
	deletedBlobs: boolean;
	timer?: LongTimeout;
	inFlight?: Promise<void>;
	controller?: AbortController;
	closed: boolean;
}

const storeStates = new WeakMap<SessionStore, StoreSweepState>();

/** The cleanup state of `store`, made on first use. */
export function storeSweepState(store: SessionStore): StoreSweepState {
	let state = storeStates.get(store);
	if (!state) {
		state = { lastRunAt: 0, deletedBlobs: false, closed: false };
		storeStates.set(store, state);
	}
	return state;
}

/** The cleanup state of `store`, if a pass was ever scheduled for it. */
export function existingStoreSweepState(store: SessionStore): StoreSweepState | undefined {
	return storeStates.get(store);
}

/**
 * Marks `store` closed, drops any pending pass, aborts a running pass, and waits for it to finish so a closing store
 * never leaves background cleanup touching its underlying database or files after `close()` resolves.
 */
export function cancelStoreBackgroundLegacySweep(store: SessionStore): Promise<void> {
	const state = storeSweepState(store);
	state.closed = true;
	if (state.timer !== undefined) {
		state.timer.clear();
		state.timer = undefined;
	}
	state.controller?.abort();
	return state.inFlight ? state.inFlight.catch(() => {}) : Promise.resolve();
}
