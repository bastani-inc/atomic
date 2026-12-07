import type { SessionEntry } from "@bastani/atomic";

const SESSION_LIFECYCLE_ENTRY_TYPE = "atomic.session-lifecycle";
const CRASH_LOOP_STATE_KEY = Symbol.for("@bastani/atomic/session-crash-loop@1");

interface CachedCrashLoopState {
	tripped: boolean;
}

export interface CrashLoopSessionReader {
	getSessionId(): string;
	getEntries(): readonly SessionEntry[];
}

function isCrashLoopTrippedInEntries(entries: readonly SessionEntry[], ownSessionId: string): boolean {
	let latestEvent: string | undefined;
	let latestAttemptKind: string | undefined;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== SESSION_LIFECYCLE_ENTRY_TYPE) continue;
		const data = entry.data as
			| { sessionId?: unknown; token?: unknown; event?: unknown; attemptKind?: unknown }
			| undefined;
		if (data === null || typeof data !== "object") continue;
		if (data.sessionId !== ownSessionId) continue;
		if (typeof data.token !== "string" || data.token.length === 0) continue;
		if (data.event === "healthy" || data.event === "clean-close") {
			latestEvent = data.event;
			latestAttemptKind = undefined;
		} else if (data.event === "start" && (data.attemptKind === "initial" || data.attemptKind === "recovery")) {
			latestEvent = data.event;
			latestAttemptKind = data.attemptKind;
		}
	}
	return latestEvent === "start" && latestAttemptKind === "recovery";
}

/**
 * Reads the crash-loop guard verdict bound for `sessionManager` (shared with `coding-agent`'s lifecycle manager).
 * Falls back to evaluating durable `atomic.session-lifecycle` entries directly when called standalone before
 * `startPendingRecovery` (e.g. during `session_start` or in isolated unit tests).
 */
export function isSessionCrashLoopTripped(sessionManager: CrashLoopSessionReader): boolean {
	const scope = globalThis as { [CRASH_LOOP_STATE_KEY]?: WeakMap<object, CachedCrashLoopState> };
	const cached = scope[CRASH_LOOP_STATE_KEY]?.get(sessionManager);
	if (cached !== undefined) return cached.tripped;
	return isCrashLoopTrippedInEntries(sessionManager.getEntries(), sessionManager.getSessionId());
}
