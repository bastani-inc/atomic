import { randomUUID } from "node:crypto";
import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import type { SessionEntry } from "./session-manager-types.ts";
import { sessionOpenProcessMarker } from "./session-open-markers.js";

/** Custom session entry recording recovery lifecycle boundaries for the crash-loop guard. */
export const SESSION_LIFECYCLE_ENTRY_TYPE = "atomic.session-lifecycle";

/**
 * Monotonic duration a recovered process must stay alive before marking itself healthy.
 * An unclean exit before this window elapses (without a clean close) trips the crash-loop guard on the next resume.
 */
export const CRASH_LOOP_WINDOW_MS = 120_000;

export type SessionLifecycleAttemptKind = "initial" | "recovery";

export type SessionLifecycleEntryData =
	| {
			readonly event: "start";
			readonly sessionId: string;
			readonly token: string;
			readonly attemptKind: SessionLifecycleAttemptKind;
	  }
	| {
			readonly event: "healthy";
			readonly sessionId: string;
			readonly token: string;
	  }
	| {
			readonly event: "clean-close";
			readonly sessionId: string;
			readonly token: string;
	  };

export interface SessionLifecycleManager {
	getSessionId(): string;
	getEntries(): readonly SessionEntry[];
	appendCustomEntry?(customType: string, data?: unknown): Promise<string>;
}

export interface SessionCrashLoopState {
	tripped: boolean;
	readonly token: string;
	startRecorded: boolean;
	startPromise?: Promise<{ readonly tripped: boolean }>;
	startupGate?: Promise<{ readonly tripped: boolean }>;
	cleanClosed: boolean;
	healthyTimer?: LongTimeout;
}

const CRASH_LOOP_STATE_KEY = Symbol.for("@bastani/atomic/session-crash-loop@1");

function stateMap(): WeakMap<object, SessionCrashLoopState> {
	const scope = globalThis as { [CRASH_LOOP_STATE_KEY]?: WeakMap<object, SessionCrashLoopState> };
	scope[CRASH_LOOP_STATE_KEY] ??= new WeakMap();
	return scope[CRASH_LOOP_STATE_KEY];
}

function isLifecycleData(data: unknown): data is SessionLifecycleEntryData {
	if (data === null || typeof data !== "object") return false;
	const record = data as Record<string, unknown>;
	if (typeof record.sessionId !== "string" || record.sessionId.length === 0) return false;
	if (typeof record.token !== "string" || record.token.length === 0) return false;
	if (record.event === "healthy" || record.event === "clean-close") return true;
	return record.event === "start" && (record.attemptKind === "initial" || record.attemptKind === "recovery");
}

/**
 * Pure evaluation of whether `entries` indicate that the previous recovery attempt for `ownSessionId`
 * ended uncleanly before becoming healthy or closing cleanly.
 * Uses entry sequence order only — never compares wall-clock timestamps across processes.
 */
export function isCrashLoopFromEntries(
	entries: readonly SessionEntry[],
	ownSessionId: string,
	ownToken?: string,
): boolean {
	let latest: SessionLifecycleEntryData | undefined;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== SESSION_LIFECYCLE_ENTRY_TYPE) continue;
		if (!isLifecycleData(entry.data)) continue;
		if (entry.data.sessionId !== ownSessionId) continue;
		if (ownToken !== undefined && entry.data.token === ownToken) continue;
		latest = entry.data;
	}
	return latest !== undefined && latest.event === "start" && latest.attemptKind === "recovery";
}

function ensureState(manager: SessionLifecycleManager): SessionCrashLoopState {
	const map = stateMap();
	let state = map.get(manager);
	if (state === undefined) {
		const token = `${sessionOpenProcessMarker().token}:${randomUUID()}`;
		const tripped = isCrashLoopFromEntries(manager.getEntries(), manager.getSessionId(), token);
		state = {
			tripped,
			token,
			startRecorded: false,
			cleanClosed: false,
		};
		map.set(manager, state);
	}
	return state;
}

/**
 * Returns whether the crash-loop guard tripped for this opened session.
 * Evaluated once per `sessionManager` instance (ignoring this open's own lifecycle entries) and cached so
 * `session_start`, `startPendingRecoveryRestore`, and `startPendingRecovery` always agree.
 */
export function isSessionCrashLoopTripped(manager: SessionLifecycleManager): boolean {
	return ensureState(manager).tripped;
}

/**
 * Evaluates and arms the session recovery lifecycle BEFORE any restore or wake hook runs.
 * Shares one in-flight promise across overlapping callers so no recovery path can proceed before the durable
 * `start` (`recovery`) entry commits. Fails closed (`tripped = true`) if recording the entry fails.
 */
export async function beginSessionRecoveryLifecycle(
	manager: SessionLifecycleManager,
	options: { readonly hasRecoveryWork: boolean; readonly windowMs?: number },
): Promise<{ readonly tripped: boolean }> {
	const state = ensureState(manager);
	if (state.startPromise !== undefined) return state.startPromise;
	if (state.cleanClosed) return { tripped: state.tripped };
	if (!options.hasRecoveryWork && !state.tripped) return { tripped: false };
	const sessionId = manager.getSessionId();
	const promise = (async (): Promise<{ readonly tripped: boolean }> => {
		if (typeof manager.appendCustomEntry === "function") {
			try {
				await manager.appendCustomEntry(SESSION_LIFECYCLE_ENTRY_TYPE, {
					event: "start",
					sessionId,
					token: state.token,
					attemptKind: "recovery",
				} satisfies SessionLifecycleEntryData);
				state.startRecorded = true;
			} catch {
				// Fail closed: without a durable recovery-start marker, do not auto-restart or auto-wake children.
				state.tripped = true;
				return { tripped: true };
			}
			const windowMs = options.windowMs ?? CRASH_LOOP_WINDOW_MS;
			if (!state.cleanClosed) {
				state.healthyTimer = setLongTimeout(
					() => {
						state.healthyTimer = undefined;
						if (state.cleanClosed) return;
						void manager
							.appendCustomEntry?.(SESSION_LIFECYCLE_ENTRY_TYPE, {
								event: "healthy",
								sessionId,
								token: state.token,
							} satisfies SessionLifecycleEntryData)
							.catch(() => {});
					},
					windowMs,
					{ ref: false },
				);
			}
		} else {
			state.startRecorded = true;
		}
		return { tripped: state.tripped };
	})();
	state.startPromise = promise;
	return promise;
}

/** Records a clean session shutdown so the next resume knows this process did not crash. */
export async function finishSessionLifecycleCleanClose(manager: SessionLifecycleManager): Promise<void> {
	const state = stateMap().get(manager);
	if (state === undefined || state.cleanClosed) return;
	state.cleanClosed = true;
	state.healthyTimer?.clear();
	state.healthyTimer = undefined;
	if (state.startPromise !== undefined) await state.startPromise.catch(() => undefined);
	if (!state.startRecorded || typeof manager.appendCustomEntry !== "function") return;
	try {
		await manager.appendCustomEntry(SESSION_LIFECYCLE_ENTRY_TYPE, {
			event: "clean-close",
			sessionId: manager.getSessionId(),
			token: state.token,
		} satisfies SessionLifecycleEntryData);
	} catch {
		// Best-effort at shutdown; never block session close.
	}
}
