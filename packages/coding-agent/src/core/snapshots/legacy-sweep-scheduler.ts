import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import type { AgentSessionInternalSurface } from "../agent-session-methods.ts";
import { reportDebugAsync } from "../debug.ts";
import type { SessionStore } from "../storage/session/types.js";
import { LEGACY_SWEEP_QUIET_WINDOW_MS } from "./legacy-cleanup.js";

const DEFAULT_BACKGROUND_SWEEP_DELAY_MS = 5_000;
const DEFAULT_BACKGROUND_SWEEP_MIN_INTERVAL_MS = 15 * 60 * 1000;

let backgroundSweepDelayMs = DEFAULT_BACKGROUND_SWEEP_DELAY_MS;
let backgroundSweepMinIntervalMs = DEFAULT_BACKGROUND_SWEEP_MIN_INTERVAL_MS;

const triggeredSessions = new WeakSet<object>();
const inFlightSessionSweeps = new WeakMap<object, Promise<void>>();

interface StoreSweepState {
	lastRunAt: number;
	timer?: LongTimeout;
	inFlight?: Promise<void>;
	closed: boolean;
}

const storeStates = new WeakMap<SessionStore, StoreSweepState>();

function stateOfStore(store: SessionStore): StoreSweepState {
	let state = storeStates.get(store);
	if (!state) {
		state = { lastRunAt: 0, closed: false };
		storeStates.set(store, state);
	}
	return state;
}

export function setLegacyBackgroundSweepTimingForTesting(options: {
	readonly delayMs?: number;
	readonly minIntervalMs?: number;
}): void {
	backgroundSweepDelayMs = options.delayMs ?? DEFAULT_BACKGROUND_SWEEP_DELAY_MS;
	backgroundSweepMinIntervalMs = options.minIntervalMs ?? DEFAULT_BACKGROUND_SWEEP_MIN_INTERVAL_MS;
}

export function cancelStoreBackgroundLegacySweep(store: SessionStore): void {
	const state = storeStates.get(store);
	if (!state) return;
	state.closed = true;
	if (state.timer !== undefined) {
		state.timer.clear();
		state.timer = undefined;
	}
}

export async function cancelPendingLegacySweep(session: AgentSessionInternalSurface): Promise<void> {
	const store = session.sessionManager.getSessionStore();
	const state = storeStates.get(store);
	if (state?.timer !== undefined) {
		state.timer.clear();
		state.timer = undefined;
	}
	const pending = inFlightSessionSweeps.get(session);
	if (pending) {
		await pending.catch(() => {});
	}
	if (state?.inFlight) {
		await state.inFlight.catch(() => {});
	}
}

function scheduleStoreBackgroundSweep(store: SessionStore, delayMs = backgroundSweepDelayMs): void {
	if (typeof store.sweepLegacyBackground !== "function") return;
	const state = stateOfStore(store);
	if (state.closed || state.timer !== undefined || state.inFlight !== undefined) return;
	const now = Date.now();
	const sinceLastRun = now - state.lastRunAt;
	const wait =
		state.lastRunAt > 0 && sinceLastRun < backgroundSweepMinIntervalMs
			? Math.max(delayMs, backgroundSweepMinIntervalMs - sinceLastRun)
			: delayMs;

	const timer = setLongTimeout(
		() => {
			state.timer = undefined;
			if (state.closed || typeof store.sweepLegacyBackground !== "function") return;
			state.lastRunAt = Date.now();
			let more = false;
			const run = store
				.sweepLegacyBackground({ quietWindowMs: LEGACY_SWEEP_QUIET_WINDOW_MS })
				.then(
					(res) => {
						more = res.done === false;
						if (res.tombstonedEntries > 0 || res.deletedBlobs > 0) {
							void reportDebugAsync("storage", "legacy-snapshot-background-sweep", {
								tombstonedEntries: res.tombstonedEntries,
								sessionsTouched: res.sessionsTouched,
								deletedBlobs: res.deletedBlobs,
							});
						}
					},
					(error) => {
						void reportDebugAsync("storage", "legacy-snapshot-background-sweep-failed", {
							message: error instanceof Error ? error.message : String(error),
						});
					},
				)
				.finally(() => {
					if (state.inFlight === run) state.inFlight = undefined;
					if (more) scheduleStoreBackgroundSweep(store, backgroundSweepMinIntervalMs);
				});
			state.inFlight = run;
		},
		wait,
		{ ref: false },
	);
	state.timer = timer;
}

/**
 * Starts the lazy deletion of the session's legacy 0.10.31 snapshot entries once its first prompt has settled (never on
 * startup or open) as tracked background work the run does not wait for, then schedules an unref'd background pass over
 * the store that repeats until no old snapshot data is left. `cancelPendingLegacySweep` waits for it on dispose.
 */
export function runLegacySweepAfterFirstPrompt(session: AgentSessionInternalSurface): void {
	if (session._disposed || triggeredSessions.has(session)) return;
	if (!session.sessionManager.isPersisted()) return;
	triggeredSessions.add(session);

	const work = (async () => {
		try {
			const result = await session.sessionManager.sweepLegacySnapshots();
			if (result && result.tombstonedEntries > 0) {
				void reportDebugAsync("storage", "legacy-snapshot-session-sweep", {
					sessionId: session.sessionManager.getSessionId(),
					tombstonedEntries: result.tombstonedEntries,
				});
			}
		} catch (error) {
			void reportDebugAsync("storage", "legacy-snapshot-session-sweep-failed", {
				sessionId: session.sessionManager.getSessionId(),
				message: error instanceof Error ? error.message : String(error),
			});
		}
		if (!session._disposed) {
			scheduleStoreBackgroundSweep(session.sessionManager.getSessionStore());
		}
	})().finally(() => {
		if (inFlightSessionSweeps.get(session) === work) inFlightSessionSweeps.delete(session);
	});

	inFlightSessionSweeps.set(session, work);
}
