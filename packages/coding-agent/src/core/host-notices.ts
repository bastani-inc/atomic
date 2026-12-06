import type { AgentSessionEvent } from "./agent-session-types.js";

export const HOST_NOTICE_TYPE = "atomic.turn-outcome.v1";

/** Events whose line the transcript already holds as its last line where the conversation is: shown, not stored. */
const shownWithoutStoring = new WeakSet<object>();

/** Marks `event` as one whose line is shown but not stored again: the transcript already ends with it here. */
export function showNoticeWithoutStoring(event: object): void {
	shownWithoutStoring.add(event);
}

/** Whether `event`'s line is only shown (see {@link showNoticeWithoutStoring}). */
export function isNoticeShownWithoutStoring(event: object): boolean {
	return shownWithoutStoring.has(event);
}

/** The terminal's turn-ending line, with its original prefix (automatic compaction errors have none). */
export function hostNoticeForEvent(
	event: AgentSessionEvent,
	compactionReason: string | undefined,
): { level: "error" | "warning" | "dim"; text: string; childUnprefixed?: true } | undefined {
	switch (event.type) {
		case "auto_retry_end":
			return event.success
				? undefined
				: {
						level: "error",
						text: `Error: Retry failed after ${event.attempt} attempts: ${event.finalError || "Unknown error"}`,
					};
		case "agent_continue_error":
			return { level: "error", text: `Error: ${event.errorMessage}`, childUnprefixed: true };
		case "compaction_end": {
			const manual = event.reason === "manual";
			if (!manual && (event.manualTakeoverPending || compactionReason === "manual")) return undefined;
			if (event.aborted)
				return manual
					? { level: "error", text: "Error: Compaction cancelled" }
					: { level: "dim", text: "Auto-compaction cancelled" };
			return event.errorMessage
				? {
						level: "error",
						text: manual ? `Error: ${event.errorMessage}` : event.errorMessage,
						...(manual ? { childUnprefixed: true as const } : {}),
					}
				: undefined;
		}
		case "snapshot_saved":
		case "snapshot_restored":
		case "snapshot_save_failed":
			return event.notice === undefined ? undefined : { level: "warning", text: `Warning: ${event.notice}` };
		default:
			return undefined;
	}
}
