import { getLatestSessionName } from "./session-manager-entries.ts";
import { getBranchPath } from "./session-manager-history.ts";
import type { FileEntry, SessionEntry, SessionNameState } from "./session-manager-types.ts";
import { isEarlierSessionEntry, recordedSessionBranch } from "./storage/session/parent-links.js";

const TASK_COMPLETION_INTENT_TYPE = "task-completion-intent";
const TASK_COMPLETION_MESSAGE_TYPE = "task-completion";

interface BranchView {
	readonly byId: ReadonlyMap<string, SessionEntry>;
	readonly links: ReadonlyMap<string, string> | undefined;
	leafId: string | null;
	readonly path: SessionEntry[];
}

interface EntryScan {
	readonly entries: readonly FileEntry[];
	scanned: number;
	name: SessionNameState;
	/** The `completionId` of each task-completion intent, as saved. */
	readonly completionIntents: Set<unknown>;
	/** What each saved custom message is recognized by: its admission key, and a task notice's own completion. */
	readonly completionNotices: Set<unknown>;
}

/**
 * What a session manager reads again and again from its history, kept current as entries are appended, so a large
 * session is walked once rather than on every read (#4660): the active branch, and, over all entries, the session
 * name and the task completions whose intents and notices are saved (#7111). A read after any other change (another
 * leaf, or a rebuilt index) recomputes what it needs.
 */
export class SessionHistoryIndex {
	private view: BranchView | undefined;
	private scan: EntryScan | undefined;
	private readonly positions: () => ReadonlyMap<string, number>;
	private readonly repeatedEntries: () => readonly SessionEntry[] | undefined;

	constructor(
		positions: () => ReadonlyMap<string, number>,
		repeatedEntries: () => readonly SessionEntry[] | undefined,
	) {
		this.positions = positions;
		this.repeatedEntries = repeatedEntries;
	}

	restoreBranch(
		leafId: string | null,
		byId: ReadonlyMap<string, SessionEntry>,
		links: ReadonlyMap<string, string>,
		path: SessionEntry[],
	): void {
		this.view = { byId, links, leafId, path };
	}

	branch(
		leafId: string | null,
		byId: ReadonlyMap<string, SessionEntry>,
		links?: ReadonlyMap<string, string>,
	): readonly SessionEntry[] {
		return this.viewOf(leafId, byId, links).path;
	}

	appended(entry: SessionEntry, byId: ReadonlyMap<string, SessionEntry>): void {
		const view = this.view;
		if (
			view === undefined ||
			view.byId !== byId ||
			view.leafId !== entry.parentId ||
			(entry.parentId !== null &&
				!isEarlierSessionEntry(this.positions().get(entry.parentId), this.positions().get(entry.id)!))
		) {
			this.view = undefined;
			return;
		}
		view.path.push(entry);
		view.leafId = entry.id;
	}

	sessionName(entries: readonly FileEntry[]): SessionNameState {
		return this.scanOf(entries).name;
	}

	/** Whether a task-completion intent in `entries` names `completionId`. */
	hasCompletionIntent(entries: readonly FileEntry[], completionId: string): boolean {
		return this.scanOf(entries).completionIntents.has(completionId);
	}

	/**
	 * Whether a custom message in `entries` was admitted under `completionId`, or is the task notice of that completion.
	 * A notice admitted with others carries the batch's key, and names its own completion.
	 */
	hasCompletionNotice(entries: readonly FileEntry[], completionId: string): boolean {
		return this.scanOf(entries).completionNotices.has(completionId);
	}

	private viewOf(
		leafId: string | null,
		byId: ReadonlyMap<string, SessionEntry>,
		links: ReadonlyMap<string, string> | undefined,
	): BranchView {
		if (this.view?.byId !== byId || this.view.leafId !== leafId || this.view.links !== links) {
			const repeated = leafId === null ? undefined : this.repeatedEntries();
			this.view = {
				byId,
				links,
				leafId,
				path:
					repeated === undefined
						? getBranchPath(leafId, byId, links, this.positions())
						: recordedSessionBranch(repeated, leafId!),
			};
		}
		return this.view;
	}

	private scanOf(entries: readonly FileEntry[]): EntryScan {
		if (this.scan?.entries !== entries || this.scan.scanned > entries.length) {
			this.scan = {
				entries,
				scanned: 0,
				name: { hasName: false },
				completionIntents: new Set(),
				completionNotices: new Set(),
			};
		}
		const scan = this.scan;
		if (scan.scanned < entries.length) {
			const added = entries.slice(scan.scanned);
			for (const entry of added) {
				if (entry.type === "custom" && entry.customType === TASK_COMPLETION_INTENT_TYPE)
					scan.completionIntents.add((entry.data as { completionId?: unknown } | undefined)?.completionId);
				else if (entry.type === "custom_message") {
					scan.completionNotices.add(entry.stageAdmissionKey);
					if (entry.customType === TASK_COMPLETION_MESSAGE_TYPE) {
						const details = entry.details as
							| { completionId?: unknown; completionIds?: unknown; omittedIds?: unknown }
							| undefined;
						scan.completionNotices.add(details?.completionId);
						if (Array.isArray(details?.completionIds)) {
							for (const id of details.completionIds) {
								if (typeof id === "string") scan.completionNotices.add(id);
							}
						}
						if (Array.isArray(details?.omittedIds)) {
							for (const id of details.omittedIds) {
								if (typeof id === "string") scan.completionNotices.add(id);
							}
						}
					}
				}
			}
			const name = getLatestSessionName(added);
			if (name.hasName) scan.name = name;
			scan.scanned = entries.length;
		}
		return scan;
	}
}
