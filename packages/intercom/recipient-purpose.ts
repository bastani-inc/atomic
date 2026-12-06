import type { SessionInfo } from "./types.js";

export const NON_AGENT_RECIPIENT_REFUSAL = "Target is an internal non-agent connection and cannot receive Intercom messages";

/**
 * The `<runId>:<index>` id `subagent({ action: "status" | "resume" })` takes for the subagent its launching session named
 * `target`, as `subagent-<agent>-<runId>-<index + 1>`; undefined for any other name.
 */
export function subagentChildIdOfTarget(target: string): string | undefined {
	const match = /^subagent-.+-([0-9a-f]{8})-([1-9][0-9]*)$/.exec(target);
	return match === null ? undefined : `${match[1]}:${Number(match[2]) - 1}`;
}

/**
 * The refusal of an ask to a subagent whose run ended in a session that cannot wake it for an ask, such as the
 * subagent of a print-mode run: what happened and the calls its launching session can still make. `finishedAt` is
 * when it stopped taking asks, when known.
 */
export function terminalChildAskRefusal(target: string, finishedAt?: number): string {
	const id = JSON.stringify(subagentChildIdOfTarget(target) ?? "<child-id>");
	const when = finishedAt === undefined ? "" : ` at ${new Date(finishedAt).toISOString()}`;
	return (
		`Subagent ${JSON.stringify(target)} finished${when} and can't reply in this mode. From the session that launched ` +
		`it, read its result with subagent({ action: "status", id: ${id} }) or resume it with ` +
		`subagent({ action: "resume", id: ${id}, message: "<your message>" }).`
	);
}

/** Older host registrations omit purpose and continue to represent agents. */
export function isAgentRecipient(session: Pick<SessionInfo, "recipientPurpose">): boolean {
	return session.recipientPurpose === undefined || session.recipientPurpose === "agent";
}
