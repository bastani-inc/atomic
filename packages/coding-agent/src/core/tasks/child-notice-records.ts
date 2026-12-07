import { access } from "node:fs/promises";
import { dirname } from "node:path";
import { reportDebugAsync } from "../debug.ts";
import { acquireLiveSessionClaim } from "../session-claims.js";
import {
	holdsSession,
	type InProcessSession,
	type OpenForWrite,
	SessionMovedError,
	sessionFileKey,
	storeSessionKey,
	writeInProcess,
} from "../session-in-process-writers.ts";
import { SessionManager } from "../session-manager.ts";
import { SessionDeletedError } from "../session-manager-errors.js";
import { SessionNotFoundError } from "../storage/session/errors.js";
import { bindSessionFile, JsonlSessionStore } from "../storage/session/jsonl-session-store.js";
import { MemorySessionStore } from "../storage/session/memory-session-store.js";
import type { SessionStore } from "../storage/session/types.js";
import type { NoticeRecords } from "./completion.js";

/**
 * Where a subagent's session is saved: in a store, or in a session file of its own. A session in a file of its own is
 * also opened through its file's store, which `storeKey` names (`storeSessionKey`): a write waits for an open by either.
 */
export type ChildSessionLocation =
	| { readonly store: SessionStore; readonly file?: undefined }
	| { readonly file: string; readonly storeKey?: string; readonly store?: undefined };

/** A closed session's file was deleted: like a session gone from its store, it takes nothing. */
class SessionFileMissingError extends Error {}

/** Whether `error` says a file is not there; any other failure to read it is not evidence that it was deleted. */
function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/**
 * The notice records of the shells the subagent session `childId` launched in another session's task owner
 * (#7111): they are saved in the subagent's session, never in the owner's, while it runs and after its run ended, when a
 * later run takes them in. Its session is in a store (`location.store`) or in a file of its own (`location.file`).
 *
 * While the subagent's session runs, `live`, its manager, saves them and tells what the session holds, as long as it
 * holds that session when its write runs: one that moved to another session meanwhile leaves the record to be written
 * as to a stopped session. Once it stopped,
 * a record goes through the manager this process last opened on the session, when one is held and still holds that
 * session rather than one it moved to since, and otherwise through
 * one opened for that write alone, under the session's claim, so no other process writes the session meanwhile: one
 * that runs it makes the write fail, and it is tried again later. Either way, a manager opened meanwhile reads the
 * session after the record. A session that no longer exists takes nothing, and none is created for it: the notice has
 * no session to go to, which is logged, and its task stays listed as it is.
 */
export function childSessionNoticeRecords(
	location: ChildSessionLocation,
	childId: string,
	options: { readonly agentDir: string; readonly live?: NoticeRecords & InProcessSession },
): NoticeRecords {
	const { live } = options;
	// Every name the session is opened by, so a write waits for an open by any of them.
	const keys = location.store
		? [storeSessionKey(location.store, childId)]
		: [sessionFileKey(location.file), ...(location.storeKey === undefined ? [] : [location.storeKey])];
	/** A session file that was deleted is not written again, which would create it. */
	const fileExists = async (): Promise<void> => {
		if (location.file === undefined) return;
		try {
			await access(location.file);
		} catch (error) {
			if (isMissing(error)) throw new SessionFileMissingError(location.file);
			throw error;
		}
	};
	/**
	 * Opens the closed session for one write with `SessionManager.open` by its id, which every release has and which never
	 * makes a session, also in a process an in-place update caught that still runs an earlier session manager. A file of
	 * its own is opened through a store of its folder that knows the file: an earlier release opening it by its path would
	 * make it again if it were deleted meanwhile.
	 */
	const openClosed = async (openForWrite: OpenForWrite): Promise<SessionManager> => {
		if (location.store) {
			const { store } = location;
			return openForWrite(() => SessionManager.open(store, childId, undefined, { history: "tail" }));
		}
		const store = await JsonlSessionStore.open(dirname(location.file), {
			exactDirectory: true,
			scanExisting: false,
			createDirectory: false,
		});
		store[bindSessionFile](childId, location.file);
		return openForWrite(
			() => SessionManager.open(store, childId, undefined, { history: "tail" }),
			[storeSessionKey(store, childId)],
		);
	};
	/** Runs `write` under the session's claim, which no other process holds while it runs the session. */
	const claimed = async (write: () => Promise<void>): Promise<void> => {
		const release =
			location.store instanceof MemorySessionStore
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
			const append = async (manager: NoticeRecords) => {
				await manager.appendCustomEntries(entries);
			};
			try {
				/** Whether `manager`, the running session's, took them: not when it moved to another session first. */
				const appendLive = async (manager: NoticeRecords & InProcessSession): Promise<boolean> => {
					try {
						await manager.appendCustomEntries(entries, () => holdsSession(manager, childId, keys));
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
						childId,
						keys,
						() => appendLive(live),
						() => appendLive(live),
					))
				)
					await writeInProcess<SessionManager, void>(
						childId,
						keys,
						// Only while that manager still holds the session: one that moved to another writes nothing there.
						(manager, holds) =>
							claimed(async () => {
								await fileExists();
								await manager.appendCustomEntries(entries, holds);
							}),
						(openForWrite) =>
							claimed(async () => {
								await fileExists();
								await append(await openClosed(openForWrite));
							}),
					);
			} catch (error) {
				if (
					!(
						error instanceof SessionNotFoundError ||
						error instanceof SessionDeletedError ||
						error instanceof SessionFileMissingError
					)
				)
					throw error;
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
