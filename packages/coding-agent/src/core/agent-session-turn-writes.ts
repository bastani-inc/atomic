import type { ImageContent, SystemMessage, TextContent } from "@bastani/atomic-ai/compat";
import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import type {
	StagedTurnAppendResult,
	TurnNotificationCallbacks,
	TurnWriteCallbacks,
	TurnWriteHold,
} from "./session-manager-core.ts";
import type { SessionJsonValue } from "./storage/session/errors.js";

interface FlushingTurnHold {
	readonly done: Promise<void>;
}

const activeTurnHolds = new WeakMap<AgentSession, TurnWriteHold>();
const flushingTurnHolds = new WeakMap<AgentSession, FlushingTurnHold>();
const queuedPreRequestMessages = new WeakMap<AgentSession, number>();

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
	activeTurnHolds.set(session, manager.holdTurnWrites());
}

export function ensureTurnWriteHoldForBurst(session: AgentSession, hasMoreQueued: boolean): void {
	if (hasMoreQueued) openTurnWriteHold(session);
}

export function deferTurnPublicNotification(session: AgentSession, callbacks: TurnNotificationCallbacks): boolean {
	return activeTurnHolds.get(session)?.deferNotification(callbacks) ?? false;
}

export async function flushTurnWriteHold(session: AgentSession): Promise<void> {
	const hold = activeTurnHolds.get(session);
	if (hold === undefined) {
		const pending = flushingTurnHolds.get(session);
		if (pending !== undefined) await pending.done;
		return;
	}
	activeTurnHolds.delete(session);
	const prior = flushingTurnHolds.get(session);
	let finish!: () => void;
	const done = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const entry: FlushingTurnHold = { done };
	flushingTurnHolds.set(session, entry);
	try {
		if (prior !== undefined) await prior.done;
		try {
			await hold.flush();
		} catch {
			// Staged entries rolled back and reported their failure through their rollback callbacks (#4226).
		}
	} finally {
		if (flushingTurnHolds.get(session) === entry) flushingTurnHolds.delete(session);
		finish();
	}
}

export async function stageTurnSystemMessage(
	session: AgentSession,
	message: SystemMessage,
	options: { readonly queuedMessageId?: string } | undefined,
	callbacks: TurnWriteCallbacks,
): Promise<StagedTurnAppendResult> {
	const hold = activeTurnHolds.get(session);
	if (hold !== undefined) return hold.stageSystemMessage(message, options, callbacks);
	return { entryId: await session.sessionManager.appendMessage(message, options), staged: false };
}

export async function stageTurnCustomEntry<T = SessionJsonValue>(
	session: AgentSession,
	customType: string,
	data: T | undefined,
	callbacks: TurnWriteCallbacks,
): Promise<StagedTurnAppendResult> {
	const hold = activeTurnHolds.get(session);
	if (hold !== undefined) return hold.stageCustomEntry(customType, data, callbacks);
	return { entryId: await session.sessionManager.appendCustomEntry(customType, data), staged: false };
}

export async function stageTurnCustomMessageEntry<T = SessionJsonValue>(
	session: AgentSession,
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: T | undefined,
	excludeFromContext: boolean | undefined,
	stageAdmissionKey: string | undefined,
	callbacks: TurnWriteCallbacks,
): Promise<StagedTurnAppendResult> {
	const hold = activeTurnHolds.get(session);
	if (hold !== undefined) {
		return hold.stageCustomMessageEntry(
			customType,
			content,
			display,
			details,
			excludeFromContext,
			stageAdmissionKey,
			callbacks,
		);
	}
	return {
		entryId: await session.sessionManager.appendCustomMessageEntry(
			customType,
			content,
			display,
			details,
			excludeFromContext,
			undefined,
			stageAdmissionKey,
		),
		staged: false,
	};
}
