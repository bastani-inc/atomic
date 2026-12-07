import { setLongTimeout } from "@bastani/atomic-timers";
import { getAgentDir } from "../../config.js";
import type { AgentSessionInternalSurface } from "../agent-session-methods.ts";
import { reportDebugAsync } from "../debug.ts";
import type { BuiltInSessionStore } from "../storage/session/types.js";
import { recordStorageCleanupNotice } from "../storage/storage-cleanup-notice.js";
import { LEGACY_SWEEP_QUIET_WINDOW_MS } from "./legacy-cleanup.js";
import { existingStoreSweepState, runWithLegacyBackgroundSweepSignal, storeSweepState } from "./legacy-sweep-stores.js";

const DEFAULT_BACKGROUND_SWEEP_DELAY_MS = 5_000;
const DEFAULT_BACKGROUND_SWEEP_MIN_INTERVAL_MS = 15 * 60 * 1000;

let backgroundSweepDelayMs = DEFAULT_BACKGROUND_SWEEP_DELAY_MS;
let backgroundSweepMinIntervalMs = DEFAULT_BACKGROUND_SWEEP_MIN_INTERVAL_MS;

const triggeredSessions = new WeakSet<object>();
const inFlightSessionSweeps = new WeakMap<object, Promise<void>>();

export function setLegacyBackgroundSweepTimingForTesting(options: {
	readonly delayMs?: number;
	readonly minIntervalMs?: number;
}): void {
	backgroundSweepDelayMs = options.delayMs ?? DEFAULT_BACKGROUND_SWEEP_DELAY_MS;
	backgroundSweepMinIntervalMs = options.minIntervalMs ?? DEFAULT_BACKGROUND_SWEEP_MIN_INTERVAL_MS;
}

export async function cancelPendingLegacySweep(session: AgentSessionInternalSurface): Promise<void> {
	const store = session.sessionManager.getSessionStore();
	const state = existingStoreSweepState(store);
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

function scheduleStoreBackgroundSweep(
	store: BuiltInSessionStore,
	agentDir: string,
	delayMs = backgroundSweepDelayMs,
): void {
	if (typeof store.sweepLegacyBackground !== "function") return;
	const state = storeSweepState(store);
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
			const controller = new AbortController();
			state.controller = controller;
			const run = runWithLegacyBackgroundSweepSignal(controller.signal, () =>
				store.sweepLegacyBackground!({ quietWindowMs: LEGACY_SWEEP_QUIET_WINDOW_MS }),
			)
				.then(
					(res) => {
						if (state.closed || controller.signal.aborted) return;
						more = res.done === false;
						if (res.deletedBlobs > 0) state.deletedBlobs = true;
						if (
							res.done === true &&
							state.deletedBlobs &&
							res.reclaimableBytes !== undefined &&
							res.storeLocation !== undefined
						) {
							void recordStorageCleanupNotice(agentDir, res.storeLocation, res.reclaimableBytes).catch(() => {});
						}
						if (res.tombstonedEntries > 0 || res.deletedBlobs > 0) {
							void reportDebugAsync("storage", "legacy-snapshot-background-sweep", {
								tombstonedEntries: res.tombstonedEntries,
								sessionsTouched: res.sessionsTouched,
								deletedBlobs: res.deletedBlobs,
							});
						}
					},
					(error) => {
						if (state.closed || controller.signal.aborted) return;
						void reportDebugAsync("storage", "legacy-snapshot-background-sweep-failed", {
							message: error instanceof Error ? error.message : String(error),
						});
					},
				)
				.finally(() => {
					if (state.inFlight === run) {
						state.inFlight = undefined;
						state.controller = undefined;
					}
					if (more && !state.closed) scheduleStoreBackgroundSweep(store, agentDir, backgroundSweepMinIntervalMs);
				});
			state.inFlight = run;
		},
		wait,
		{ ref: false },
	);
	state.timer = timer;
}

/** The session id for a debug record, or undefined when even that lookup fails. */
function sessionIdOf(session: AgentSessionInternalSurface): string | undefined {
	try {
		return session.sessionManager.getSessionId();
	} catch {
		return undefined;
	}
}

function reportSessionSweepFailure(session: AgentSessionInternalSurface, error: unknown): void {
	void reportDebugAsync("storage", "legacy-snapshot-session-sweep-failed", {
		sessionId: sessionIdOf(session),
		message: error instanceof Error ? error.message : String(error),
	});
}

/**
 * Starts the lazy deletion of the session's legacy 0.10.31 snapshot entries once its first prompt has settled (never on
 * startup or open) as tracked background work the run does not wait for, then schedules an unref'd background pass over
 * the store that repeats until no old snapshot data is left. `cancelPendingLegacySweep` waits for it on dispose.
 *
 * The cleanup is housekeeping: it never throws into the run that settled and its tracked work never rejects, so a
 * failure here can't fail a prompt or replace the prompt's own error. Failures go to the storage debug log.
 */
export function runLegacySweepAfterFirstPrompt(session: AgentSessionInternalSurface): void {
	if (session._disposed || triggeredSessions.has(session)) return;
	try {
		if (!session.sessionManager.isPersisted()) return;
	} catch (error) {
		reportSessionSweepFailure(session, error);
		return;
	}
	triggeredSessions.add(session);

	const work = (async () => {
		try {
			const result = await session.sessionManager.sweepLegacySnapshots();
			if (result && result.tombstonedEntries > 0) {
				void reportDebugAsync("storage", "legacy-snapshot-session-sweep", {
					sessionId: sessionIdOf(session),
					tombstonedEntries: result.tombstonedEntries,
				});
			}
		} catch (error) {
			reportSessionSweepFailure(session, error);
		}
		if (session._disposed) return;
		try {
			scheduleStoreBackgroundSweep(
				session.sessionManager.getSessionStore(),
				session._storageAgentDir ?? getAgentDir(),
			);
		} catch (error) {
			void reportDebugAsync("storage", "legacy-snapshot-background-sweep-failed", {
				message: error instanceof Error ? error.message : String(error),
			});
		}
	})().finally(() => {
		if (inFlightSessionSweeps.get(session) === work) inFlightSessionSweeps.delete(session);
	});

	inFlightSessionSweeps.set(session, work);
}
