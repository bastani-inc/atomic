import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import type { TurnWriteCallbacks, TurnWriteHold } from "./session-manager-core.ts";
import type { SessionEntry } from "./session-manager-types.ts";
import { TOOL_DEACTIVATION_ENTRY_TYPE } from "./tool-deactivation.ts";

const PROTECTED_RECONCILIATION_TYPE = "atomic:protected-streaming-reconciliation";

const activeTurnHolds = new WeakMap<AgentSession, TurnWriteHold>();
const flushingTurnHolds = new WeakMap<AgentSession, Promise<void>>();
const queuedPreRequestMessages = new WeakMap<AgentSession, number>();

function isPreRequestTurnEntry(entry: SessionEntry): boolean {
	return (
		(entry.type === "message" && entry.message.role === "system") ||
		(entry.type === "custom" && entry.customType === TOOL_DEACTIVATION_ENTRY_TYPE) ||
		(entry.type === "custom_message" && entry.customType === PROTECTED_RECONCILIATION_TYPE)
	);
}

export function noteQueuedPreRequestMessage(session: AgentSession): void {
	queuedPreRequestMessages.set(session, (queuedPreRequestMessages.get(session) ?? 0) + 1);
}

export function consumeQueuedPreRequestMessage(session: AgentSession): boolean {
	const current = queuedPreRequestMessages.get(session) ?? 0;
	const remaining = Math.max(0, current - 1);
	if (remaining === 0) queuedPreRequestMessages.delete(session);
	else queuedPreRequestMessages.set(session, remaining);
	return remaining > 0;
}

export function openTurnWriteHold(session: AgentSession): void {
	if (activeTurnHolds.has(session)) return;
	const manager = session.sessionManager;
	if (typeof manager?.holdTurnWrites !== "function") return;
	activeTurnHolds.set(session, manager.holdTurnWrites(isPreRequestTurnEntry));
}

export function ensureTurnWriteHoldForBurst(session: AgentSession, hasMoreQueued: boolean): void {
	if (hasMoreQueued) openTurnWriteHold(session);
}

export async function flushTurnWriteHold(session: AgentSession): Promise<void> {
	const hold = activeTurnHolds.get(session);
	if (hold === undefined) {
		await flushingTurnHolds.get(session);
		return;
	}
	activeTurnHolds.delete(session);
	const prior = flushingTurnHolds.get(session);
	const flushing = (async () => {
		await prior;
		try {
			await hold.flush();
		} catch {
			// Staged entries rolled back and reported their failure through their rollback callbacks (#4226).
		}
	})();
	flushingTurnHolds.set(session, flushing);
	try {
		await flushing;
	} finally {
		if (flushingTurnHolds.get(session) === flushing) flushingTurnHolds.delete(session);
	}
}

export function runTurnStaged<T>(
	session: AgentSession,
	append: () => Promise<T>,
	callbacks: TurnWriteCallbacks,
): Promise<T> {
	const hold = activeTurnHolds.get(session);
	if (hold !== undefined) return hold.withCallbacks(callbacks, append);
	return append().then((value) => {
		callbacks.onCommit?.();
		return value;
	});
}
