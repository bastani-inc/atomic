import { type ExtensionContext, SessionManager } from "@bastani/atomic";
import { pathExists } from "../../shared/path-exists.js";
import type { SubagentChildRecord } from "./subagent-child-records.js";

/** Intercom's entry recording the Intercom id a session registered under (`packages/intercom/session-identity.ts`). */
const INTERCOM_SESSION_IDENTITY_ENTRY = "intercom_session_identity";

/** The Intercom id the session's own Intercom extension last recorded for it, as before a restart. */
export function readPreviousIntercomId(
	sessionManager: Pick<SessionManager, "getSessionId" | "getEntries">,
): string | undefined {
	const sessionId = sessionManager.getSessionId();
	const entries = sessionManager.getEntries();
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry?.type !== "custom" || entry.customType !== INTERCOM_SESSION_IDENTITY_ENTRY) continue;
		const data = entry.data as { sessionId?: string; intercomSessionId?: string } | undefined;
		if (data?.sessionId === sessionId && typeof data.intercomSessionId === "string" && data.intercomSessionId)
			return data.intercomSessionId;
	}
	return undefined;
}

/**
 * Reopen a child's own session from wherever it was created: its JSONL session file when one was recorded (reported
 * by path when it is gone, never looked up in the store), otherwise by session id from the owner's session store
 * (forked children live in the store of the session that launched them, which is a database by default and has no
 * session file).
 */
/** Where a child's session is reopened from: only the session store, never the session that asks. */
export interface SessionStoreSource {
	readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionStore">;
}

export async function reopenChildSession(
	ctx: SessionStoreSource,
	record: Pick<SubagentChildRecord, "childSessionId" | "childSessionFile" | "cwd">,
	options?: { readonly requireChildSessionId?: boolean },
): Promise<{ readonly sessionManager: SessionManager } | { readonly reason: string }> {
	const openOptions =
		typeof SessionManager.prototype.getEntrySeq === "function" ? ({ history: "tail" } as const) : undefined;
	try {
		if (record.childSessionFile && options?.requireChildSessionId === true && record.childSessionId === undefined)
			return { reason: "its session id was not recorded" };
		if (record.childSessionFile && !(await pathExists(record.childSessionFile)))
			return { reason: `its session file is missing: ${record.childSessionFile}` };
		if (record.childSessionFile) {
			const sessionManager = await SessionManager.open(record.childSessionFile, undefined, record.cwd, openOptions);
			return record.childSessionId !== undefined && sessionManager.getSessionId() !== record.childSessionId
				? { reason: "its session file now belongs to a different session" }
				: { sessionManager };
		}
		if (record.childSessionId === undefined) return { reason: "no session was recorded for it" };
		return {
			sessionManager: await SessionManager.open(
				ctx.sessionManager.getSessionStore(),
				record.childSessionId,
				record.cwd,
				openOptions,
			),
		};
	} catch (error) {
		if (error instanceof Error && error.name === "SessionNotFoundError")
			return { reason: "its session no longer exists in the session store" };
		throw error;
	}
}
