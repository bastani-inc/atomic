import type { AgentMessage } from "@bastani/atomic-agent-core";
import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import { PROTECTED_RECONCILIATION_CUSTOM_TYPE } from "./agent-session-persistent-custom-messages.ts";
import type { AgentQueueAccess } from "./agent-session-types.js";
import { waitReturnedSettlement } from "./tasks/agent-adapter.js";
import { TASK_COMPLETION_MESSAGE_TYPE } from "./tasks/completion.js";
import type { YieldReason } from "./tasks/contracts.js";

/**
 * A message for `session` arrived: every wait the model has under way moves to the background, never its work. The
 * notice of one task, `noticeTaskId`, does not move a script that awaits that task.
 */
export function moveWaitsForMessage(session: AgentSession, reason: YieldReason, noticeTaskId?: string): void {
	// The notice of a task whose result a wait already returned brings nothing new.
	const host = session._agentTaskHost;
	if (noticeTaskId !== undefined && host !== undefined && waitReturnedSettlement(host, noticeTaskId)) return;
	host?.yieldTaskWaits(reason);
	session._childTaskWaits.yieldAll(reason);
	session._foregroundCalls.release(reason, noticeTaskId);
}

/**
 * The task a single task completion notice reports, also when it reaches the run as the reconciliation of its saved
 * card; undefined for any other message, or a batch of notices.
 */
export function noticeTaskId(session: AgentSession, message: AgentMessage): string | undefined {
	if (message.role !== "custom") return undefined;
	const notice =
		message.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE
			? savedNotice(
					session,
					(message.details as { readonly protectedReconciliationOf?: unknown } | undefined)
						?.protectedReconciliationOf,
				)
			: message;
	if (notice?.customType !== TASK_COMPLETION_MESSAGE_TYPE) return undefined;
	const details = notice.details as { readonly taskId?: unknown; readonly batchCount?: unknown } | undefined;
	if (typeof details?.batchCount === "number" && details.batchCount > 1) return undefined;
	return typeof details?.taskId === "string" ? details.taskId : undefined;
}

function savedNotice(
	session: AgentSession,
	entryId: unknown,
): { readonly customType: string; readonly details?: unknown } | undefined {
	if (typeof entryId !== "string") return undefined;
	const entry = session.sessionManager.getEntry(entryId);
	return entry?.type === "custom_message" ? entry : undefined;
}

/**
 * Why a foreground wait that starts now goes to the background at once: a message the run takes at its next turn
 * boundary waits, steering or a message joining the context there, and the wait would put that boundary off. A
 * follow-up waits for the run's end and a held message for a resume, so neither moves a wait that starts later.
 */
export function waitingMessageYieldReason(session: AgentSession): YieldReason | undefined {
	const waiting = [
		...((session.agent as unknown as AgentQueueAccess).steeringQueue?.peek() ?? []),
		...session._pendingCustomMessages,
	].filter((message) => !bringsNothingNew(session, message));
	if (waiting.length === 0) return undefined;
	return waiting.some((message) => message.role === "user") ? "input-needed" : "intercom-coordination";
}

/** Whether `message` is the notice of a task whose result a wait already returned. */
function bringsNothingNew(session: AgentSession, message: AgentMessage): boolean {
	const taskId = noticeTaskId(session, message);
	const host = session._agentTaskHost;
	return taskId !== undefined && host !== undefined && waitReturnedSettlement(host, taskId);
}
