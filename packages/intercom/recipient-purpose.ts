import type { SessionInfo } from "./types.js";

export const NON_AGENT_RECIPIENT_REFUSAL = "Target is an internal non-agent connection and cannot receive Intercom messages";

/**
 * The refusal of an ask to a subagent whose run ended in a session that cannot wake it for an ask, such as the
 * subagent of a print-mode run: what happened, where its result goes, and the call its launching session can make to
 * continue it, which takes the subagent's Intercom name as its id: never its session id, which the call refuses. A
 * subagent whose name is not known gets a placeholder for it. `finishedAt` is when it stopped taking asks, when this broker saw it.
 */
export function terminalChildAskRefusal(target: string | undefined, finishedAt?: number): string {
	const id = JSON.stringify(target ?? "<its Intercom name>");
	const when = finishedAt === undefined ? "" : ` at ${new Date(finishedAt).toISOString()}`;
	return (
		`Subagent${target === undefined ? "" : ` ${id}`} finished${when} and can't reply in this mode. Its result reaches the session that launched it as ` +
		`its completion notice; to ask it more, call subagent({ action: "resume", id: ${id}, message: "<your message>" }) ` +
		`from that session.`
	);
}

/** Older host registrations omit purpose and continue to represent agents. */
export function isAgentRecipient(session: Pick<SessionInfo, "recipientPurpose">): boolean {
	return session.recipientPurpose === undefined || session.recipientPurpose === "agent";
}
