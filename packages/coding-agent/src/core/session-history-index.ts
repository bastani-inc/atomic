import { getLatestSessionName } from "./session-manager-entries.ts";
import { getBranchPath } from "./session-manager-history.ts";
import type { FileEntry, SessionEntry, SessionNameState } from "./session-manager-types.ts";
import { isEarlierSessionEntry, recordedSessionBranch } from "./storage/session/parent-links.js";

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
}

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
			this.scan = { entries, scanned: 0, name: { hasName: false } };
		}
		const scan = this.scan;
		if (scan.scanned < entries.length) {
			const added = entries.slice(scan.scanned);
			const name = getLatestSessionName(added);
			if (name.hasName) scan.name = name;
			scan.scanned = entries.length;
		}
		return scan;
	}
}
