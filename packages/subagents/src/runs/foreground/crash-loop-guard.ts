import { randomUUID } from "node:crypto";
import type { ExtensionAPI, SessionEntry } from "@bastani/atomic";
import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import { SUBAGENT_CHILD_RECORD_TYPE, SUBAGENT_CHILD_RELEASED_STATUS } from "./subagent-child-records.js";

const SESSION_LIFECYCLE_ENTRY_TYPE = "atomic.session-lifecycle";
const CRASH_LOOP_WINDOW_MS = 120_000;
const CRASH_LOOP_STATE_KEY = Symbol.for("@bastani/atomic/session-crash-loop@1");

interface SharedCrashLoopState {
	tripped: boolean;
	readonly token: string;
	startRecorded: boolean;
	startPromise?: Promise<{ readonly tripped: boolean }>;
	startupGate?: Promise<{ readonly tripped: boolean }>;
	cleanClosed: boolean;
	healthyTimer?: LongTimeout;
}

export interface CrashLoopSessionReader {
	getSessionId(): string;
	getEntries(): readonly SessionEntry[];
	appendCustomEntry?(customType: string, data?: unknown): Promise<string>;
}

function stateMap(): WeakMap<object, SharedCrashLoopState> {
	const scope = globalThis as { [CRASH_LOOP_STATE_KEY]?: WeakMap<object, SharedCrashLoopState> };
	scope[CRASH_LOOP_STATE_KEY] ??= new WeakMap();
	return scope[CRASH_LOOP_STATE_KEY];
}

function isCrashLoopTrippedInEntries(
	entries: readonly SessionEntry[],
	ownSessionId: string,
	ownToken?: string,
): boolean {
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
		if (ownToken !== undefined && data.token === ownToken) continue;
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

function ensureState(sessionManager: CrashLoopSessionReader): SharedCrashLoopState {
	const map = stateMap();
	let state = map.get(sessionManager);
	if (state === undefined) {
		const token = `${process.pid}-${randomUUID()}`;
		state = {
			tripped: isCrashLoopTrippedInEntries(sessionManager.getEntries(), sessionManager.getSessionId(), token),
			token,
			startRecorded: false,
			cleanClosed: false,
		};
		map.set(sessionManager, state);
	}
	return state;
}

/**
 * Reads the crash-loop guard verdict bound for `sessionManager` (shared with `coding-agent`'s lifecycle manager).
 */
export function isSessionCrashLoopTripped(sessionManager: CrashLoopSessionReader): boolean {
	return ensureState(sessionManager).tripped;
}

/**
 * Whether `entries` hold any own-session subagent work that automatic startup/recovery may wake or restore.
 */
export function hasSubagentRecoveryWork(
	entries: readonly SessionEntry[],
	ownerSessionId: string,
	options: { readonly includeAwaitingResume: boolean; readonly currentOwnerGeneration: string },
): boolean {
	const latest = new Map<
		string,
		{
			readonly state?: unknown;
			readonly terminalStatus?: unknown;
			readonly ownerGeneration?: unknown;
			readonly stillRunning?: readonly { readonly ownerGeneration?: unknown }[];
		}
	>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== SUBAGENT_CHILD_RECORD_TYPE) continue;
		const data = entry.data as
			| {
					childId?: unknown;
					owner?: { sessionId?: unknown };
					state?: unknown;
					terminalStatus?: unknown;
					ownerGeneration?: unknown;
					stillRunning?: unknown;
			  }
			| undefined;
		if (typeof data?.childId !== "string" || data.owner?.sessionId !== ownerSessionId) continue;
		latest.set(data.childId, {
			state: data.state,
			terminalStatus: data.terminalStatus,
			ownerGeneration: data.ownerGeneration,
			...(Array.isArray(data.stillRunning)
				? { stillRunning: data.stillRunning as readonly { readonly ownerGeneration?: unknown }[] }
				: {}),
		});
	}
	for (const record of latest.values()) {
		if (record.state === "running") return true;
		if (
			record.terminalStatus === SUBAGENT_CHILD_RELEASED_STATUS &&
			record.ownerGeneration !== options.currentOwnerGeneration
		)
			return true;
		if (record.stillRunning?.some((call) => call.ownerGeneration !== options.currentOwnerGeneration)) return true;
		if (options.includeAwaitingResume && (record.terminalStatus === "paused" || record.terminalStatus === "quit"))
			return true;
	}
	return false;
}

/**
 * Persists and awaits the shared durable recovery-start lifecycle entry BEFORE any automatic subagent wake,
 * startup auto-resume, or child restoration runs. Shares the exact in-flight promise with `coding-agent`'s
 * `beginSessionRecoveryLifecycle` and fails closed (`tripped = true`) if the write fails.
 */
export async function beginSubagentRecoveryLifecycle(
	sessionManager: CrashLoopSessionReader,
	writer: Pick<ExtensionAPI, "appendEntry">,
	options: { readonly hasRecoveryWork: boolean },
): Promise<{ readonly tripped: boolean }> {
	const state = ensureState(sessionManager);
	if (state.startPromise !== undefined) return state.startPromise;
	if (state.cleanClosed) return { tripped: state.tripped };
	if (!options.hasRecoveryWork && !state.tripped) return { tripped: false };
	const sessionId = sessionManager.getSessionId();
	const append = (data: unknown): Promise<unknown> =>
		typeof sessionManager.appendCustomEntry === "function"
			? sessionManager.appendCustomEntry(SESSION_LIFECYCLE_ENTRY_TYPE, data)
			: Promise.resolve(writer.appendEntry(SESSION_LIFECYCLE_ENTRY_TYPE, data));
	const promise = (async (): Promise<{ readonly tripped: boolean }> => {
		try {
			await append({
				event: "start",
				sessionId,
				token: state.token,
				attemptKind: "recovery",
			});
			state.startRecorded = true;
		} catch {
			// Fail closed: without a durable recovery-start marker, suppress automatic wakes and relaunches.
			state.tripped = true;
			return { tripped: true };
		}
		if (!state.cleanClosed) {
			state.healthyTimer = setLongTimeout(
				() => {
					state.healthyTimer = undefined;
					if (state.cleanClosed) return;
					void append({
						event: "healthy",
						sessionId,
						token: state.token,
					}).catch(() => {});
				},
				CRASH_LOOP_WINDOW_MS,
				{ ref: false },
			);
		}
		return { tripped: state.tripped };
	})();
	state.startPromise = promise;
	return promise;
}

/**
 * Installs a synchronous startup barrier on `sessionManager` BEFORE `session_start` commit binds live wake routes,
 * so any incoming wake callback that fires before the durable recovery-start write completes must wait for the
 * barrier's decision (and fails closed if startup exits or throws early).
 */
export function armSubagentStartupRecoveryGate(
	sessionManager: CrashLoopSessionReader,
): (decision: { readonly tripped: boolean }) => void {
	const state = ensureState(sessionManager);
	const gate = Promise.withResolvers<{ readonly tripped: boolean }>();
	state.startupGate = gate.promise;
	let released = false;
	return (decision) => {
		if (released) return;
		released = true;
		if (decision.tripped) state.tripped = true;
		if (state.startupGate === gate.promise) state.startupGate = undefined;
		gate.resolve({ tripped: decision.tripped || state.tripped });
	};
}

/**
 * Common gate for automatic subagent dispatch (restart restore, released-child wake, broker-driven ended-child wake,
 * startup auto-resume). Always awaits any active startup barrier and any in-flight lifecycle start write so live
 * callbacks can never overtake the guard decision, preserves any tripped verdict across reloads, and records a durable
 * start entry before restart-triggered work.
 */
export async function awaitAutomaticRecoveryGuard(
	sessionManager: CrashLoopSessionReader,
	writer: Pick<ExtensionAPI, "appendEntry">,
	isRestartRecovery: boolean,
): Promise<{ readonly tripped: boolean }> {
	const state = ensureState(sessionManager);
	if (state.startupGate !== undefined) {
		const gated = await state.startupGate;
		if (gated.tripped || state.tripped) return { tripped: true };
	}
	if (state.startPromise !== undefined) {
		const started = await state.startPromise;
		if (started.tripped || state.tripped) return { tripped: true };
	}
	if (state.tripped) return { tripped: true };
	if (isRestartRecovery) {
		return beginSubagentRecoveryLifecycle(sessionManager, writer, { hasRecoveryWork: true });
	}
	return { tripped: false };
}
