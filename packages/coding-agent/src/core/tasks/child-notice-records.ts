import { reportDebugAsync } from "../debug.ts";
import { acquireLiveSessionClaim } from "../session-claims.js";
import {
	holdsSession,
	type InProcessSession,
	SessionMovedError,
	writeInProcess,
} from "../session-in-process-writers.ts";
import { SessionManager } from "../session-manager.ts";
import { SessionDeletedError } from "../session-manager-errors.js";
import { SessionNotFoundError } from "../storage/session/errors.js";
import { MemorySessionStore } from "../storage/session/memory-session-store.js";
import type { SessionStore } from "../storage/session/types.js";
import type { NoticeRecords } from "./completion.js";

/**
 * The notice records of the shells the subagent session `childId` of `store` launched in another session's task owner
 * (#7111): they are saved in the subagent's session, never in the owner's, while it runs and after its run ended, when a
 * later run takes them in.
 *
 * While the subagent's session runs, `live`, its manager, saves them and tells what the session holds, as long as it
 * holds that session when its write runs: one that moved to another session meanwhile leaves the record to be written
 * as to a stopped session. Once it stopped,
 * a record goes through the manager this process last opened on the session, when one is held and still holds that
 * session rather than one it moved to since, and otherwise through
 * one opened for that write alone, under the session's claim, so no other process writes the session meanwhile: one
 * that runs it makes the write fail, and it is tried again later. Either way, a manager opened meanwhile reads the
 * session after the record. A session that no longer exists takes nothing: the notice has no session to go to, which is
 * logged, and its task stays listed as it is.
 */
export function childSessionNoticeRecords(
	store: SessionStore,
	childId: string,
	options: { readonly agentDir: string; readonly live?: NoticeRecords & InProcessSession },
): NoticeRecords {
	const { live } = options;
	/** Runs `write` under the session's claim, which no other process holds while it runs the session. */
	const claimed = async (write: () => Promise<void>): Promise<void> => {
		const release =
			store instanceof MemorySessionStore
				? undefined
				: await acquireLiveSessionClaim(childId, { agentDir: options.agentDir });
		try {
			await write();
		} finally {
			await release?.();
		}
	};
	return {
		// Nothing is read from a closed session: an intent saved again is the same notice, which the session takes once.
		hasTaskCompletionIntent: (completionId) => live?.hasTaskCompletionIntent(completionId) === true,
		hasTaskCompletionNotice: (completionId) => live?.hasTaskCompletionNotice(completionId) === true,
		getAdmissionKeys: () => live?.getAdmissionKeys?.() ?? { has: () => false },
		appendCustomEntries: async (entries) => {
			try {
				const append = async (manager: NoticeRecords) => {
					await manager.appendCustomEntries(entries);
				};
				/** Whether `manager`, the running session's, took them: not when it moved to another session first. */
				const appendLive = async (manager: NoticeRecords & InProcessSession): Promise<boolean> => {
					try {
						await manager.appendCustomEntries(entries, () => holdsSession(manager, store, childId));
						return true;
					} catch (error) {
						if (error instanceof SessionMovedError) return false;
						throw error;
					}
				};
				// A running session takes them through its own manager; no other process runs it meanwhile.
				if (
					live === undefined ||
					!(await writeInProcess(
						store,
						childId,
						() => appendLive(live),
						() => appendLive(live),
					))
				)
					await writeInProcess<SessionManager, void>(
						store,
						childId,
						// Only while that manager still holds the session: one that moved to another writes nothing there.
						(manager, holds) =>
							claimed(async () => {
								await manager.appendCustomEntries(entries, holds);
							}),
						(openForWrite) =>
							claimed(async () =>
								append(
									await openForWrite(() =>
										SessionManager.open(store, childId, undefined, { history: "tail" }),
									),
								),
							),
					);
			} catch (error) {
				if (!(error instanceof SessionNotFoundError || error instanceof SessionDeletedError)) throw error;
				const tasks = entries.flatMap((entry) => {
					const taskId = (entry.data as { taskId?: unknown } | undefined)?.taskId;
					return typeof taskId === "string" ? [taskId] : [];
				});
				await reportDebugAsync("storage", "task-notice-without-session", { sessionId: childId, tasks }).catch(
					() => {},
				);
			}
		},
	};
}
