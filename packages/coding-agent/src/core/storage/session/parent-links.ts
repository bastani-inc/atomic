import type { SessionEntry } from "../../session-manager-types.js";
import { TOOL_OUTPUT_ENTRY_TYPE } from "../../session-tool-output.js";

type EntryLink = { readonly id: string; readonly parentId: string | null };

export class SessionInvalidParentError extends Error {
	readonly entryId: string;
	readonly parentId: string;
	readonly reason: "self" | "later" | "absent";

	constructor(entryId: string, parentId: string, reason: SessionInvalidParentError["reason"]) {
		const explanation =
			reason === "self"
				? "an entry cannot be its own parent"
				: reason === "later"
					? "the parent was recorded later"
					: "no entry with this ID exists in the session";
		super(
			`Damaged history link on entry ${JSON.stringify(entryId)}: parent ${JSON.stringify(parentId)}; ${explanation}.`,
		);
		this.name = "SessionInvalidParentError";
		this.entryId = entryId;
		this.parentId = parentId;
		this.reason = reason;
	}
}

/** A trimmed fork may copy a tool-output receipt but leave its original parent behind. */
export function isDetachedReceipt(entry: SessionEntry): boolean {
	if (entry.type !== "custom" || entry.customType !== TOOL_OUTPUT_ENTRY_TYPE) return false;
	const hash = (entry.data as { hash?: string } | null | undefined)?.hash;
	return typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash);
}

export function invalidSessionParent(
	entry: SessionEntry,
	position: number,
	parentPosition: number | undefined,
): SessionInvalidParentError | undefined {
	const { id, parentId } = entry;
	if (parentId === null) return undefined;
	if (parentId === id) return new SessionInvalidParentError(id, parentId, "self");
	if (isEarlierSessionEntry(parentPosition, position)) return undefined;
	if (parentPosition === undefined && isDetachedReceipt(entry)) return undefined;
	return new SessionInvalidParentError(id, parentId, parentPosition === undefined ? "absent" : "later");
}

export class SessionDuplicateEntryError extends Error {
	readonly entryId: string;

	constructor(entryId: string) {
		super(`Duplicate history entry ID ${JSON.stringify(entryId)} in the same session.`);
		this.name = "SessionDuplicateEntryError";
		this.entryId = entryId;
	}
}

export interface SessionParentRepair {
	readonly sessionId: string;
	readonly entryId: string;
	readonly parentId: string;
}

export interface SessionImportResult {
	readonly cancelled: boolean;
	readonly repaired?: readonly SessionParentRepair[];
}

export function describeSessionParentRepairs(repaired: readonly SessionParentRepair[]): string | undefined {
	if (repaired.length === 0) return undefined;
	const links = repaired.map(
		({ sessionId, entryId, parentId }) =>
			`${JSON.stringify(sessionId)} entry ${JSON.stringify(entryId)} (removed parent ${JSON.stringify(parentId)})`,
	);
	return `Repaired ${links.length} broken history ${links.length === 1 ? "link" : "links"}, starting separate branches: ${links.join(", ")}.`;
}

export function newSessionEntryPositions(entries: readonly SessionEntry[], after = 0): Map<string, number> {
	const positions = new Map<string, number>();
	for (const { id } of entries) {
		if (positions.has(id)) throw new SessionDuplicateEntryError(id);
		positions.set(id, ++after);
	}
	return positions;
}

const noEntry = (_id: string): number | undefined => undefined;
const noDetachedParents: ReadonlyMap<string, string> = new Map();

/** Check a batch against its session's recorded cut, returning only the newly reserved IDs. */
export function validateSessionParentWrites(
	entries: readonly SessionEntry[],
	after = 0,
	seqOf: (id: string) => number | undefined = noEntry,
	detachedParents: Pick<ReadonlyMap<string, string>, "get"> = noDetachedParents,
): Map<string, string> | undefined {
	const positions = newSessionEntryPositions(entries, after);
	for (const id of positions.keys()) {
		if (seqOf(id) !== undefined) throw new SessionDuplicateEntryError(id);
		const detached = detachedParents.get(id);
		if (detached !== undefined) throw new SessionInvalidParentError(detached, id, "later");
	}
	let reserved: Map<string, string> | undefined;
	for (const [index, entry] of entries.entries()) {
		const { id, parentId } = entry;
		if (parentId === null) continue;
		const parent = positions.get(parentId) ?? seqOf(parentId);
		const error = invalidSessionParent(entry, after + index + 1, parent);
		if (error !== undefined) throw error;
		if (parent === undefined) {
			reserved ??= new Map();
			reserved.set(parentId, id);
		}
	}
	return reserved;
}

/** The facts a file-backed writer needs from the recorded rows, including ones an older client wrote. */
export class SessionParentIndex {
	readonly positions = new Map<string, number>();
	readonly detached = new Map<string, string>();

	constructor(entries: readonly EntryLink[] = []) {
		for (const [index, entry] of entries.entries()) this.note(entry, index + 1);
	}

	note({ id, parentId }: EntryLink, seq: number, previous?: ReadonlyMap<string, number>): void {
		this.detached.delete(id);
		this.positions.set(id, seq);
		if (parentId !== null && !this.positions.has(parentId) && !previous?.has(parentId))
			this.detached.set(parentId, id);
	}
}

/** Repair an entire imported history, before writing any part of it. Duplicate IDs cannot be repaired safely. */
export function prepareImportedSessionParents(
	sessionId: string,
	entries: readonly SessionEntry[],
): { entries: readonly SessionEntry[]; repaired: readonly SessionParentRepair[] } {
	const positions = newSessionEntryPositions(entries);
	const repairs: SessionParentRepair[] = [];
	let repaired: SessionEntry[] | undefined;
	for (const [index, entry] of entries.entries()) {
		if (entry.parentId === null) continue;
		const error = invalidSessionParent(entry, index + 1, positions.get(entry.parentId));
		if (error === undefined) continue;
		repaired ??= entries.slice();
		repaired[index] = { ...entry, parentId: null };
		repairs.push({ sessionId, entryId: entry.id, parentId: entry.parentId });
	}
	return { entries: repaired ?? entries, repaired: repairs };
}

export function describeAlreadyStoredDamage(entryId: string): string {
	return `Entry ${JSON.stringify(entryId)} already has the damaged link in this store. Import into a different store to keep the repaired copy.`;
}

/** Only an entry recorded before its child can be a parent. Zero is the position before the first entry. */
export function isEarlierSessionEntry(parent: number | undefined, child: number): parent is number {
	return parent !== undefined && parent > 0 && parent < child;
}

/** Next address in a reverse scan. The scan itself can only match it on an earlier row. */
export function parentIdInEarlierRows(entry: {
	readonly id?: string;
	readonly parentId?: string | null;
}): string | null {
	return entry.parentId !== entry.id ? (entry.parentId ?? null) : null;
}

/** Detects a parent on a later row without holding the entries, including across scan batches. */
export class LaterSessionParents {
	private unresolved: Set<string> | undefined;

	note({ id, parentId }: EntryLink, earlierParent: boolean): boolean {
		if (id === parentId || this.unresolved?.has(id)) {
			this.unresolved = undefined;
			return true;
		}
		if (parentId !== null && !earlierParent) {
			this.unresolved ??= new Set();
			this.unresolved.add(parentId);
		}
		return false;
	}
}

export function sessionEntryPositions(entries: Iterable<EntryLink>): Map<string, number> {
	const positions = new Map<string, number>();
	let position = 0;
	for (const { id } of entries) positions.set(id, ++position);
	return positions;
}

export function sessionParent<T extends EntryLink>(
	entry: T,
	getEntry: (id: string) => T | undefined,
	positionOf: (id: string) => number | undefined,
	link?: string,
): T | undefined {
	const child = positionOf(entry.id);
	const parent = entry.parentId === null ? undefined : getEntry(entry.parentId);
	const id = parent?.id ?? link;
	return child !== undefined && id !== undefined && isEarlierSessionEntry(positionOf(id), child)
		? (parent ?? getEntry(id))
		: undefined;
}

/** The position decreases strictly on each step, so each recorded entry is visited at most once. */
export function* walkSessionParents<T extends EntryLink>(
	first: T | undefined,
	getEntry: (id: string) => T | undefined,
	positionOf: (id: string) => number | undefined,
	links?: ReadonlyMap<string, string>,
): Generator<T, void> {
	for (
		let entry = first;
		entry !== undefined;
		entry = sessionParent(entry, getEntry, positionOf, links?.get(entry.id))
	)
		yield entry;
}

export function hasDamagedHistoryLinks(
	entries: readonly EntryLink[],
	positions = sessionEntryPositions(entries),
): boolean {
	return entries.some(({ id, parentId }) => {
		const parent = parentId === null ? undefined : positions.get(parentId);
		// Some snapshots intentionally keep an opaque receipt whose original parent was not copied.
		return parent !== undefined && !isEarlierSessionEntry(parent, positions.get(id)!);
	});
}

export interface SessionHistoryWarning {
	readonly type: "session_history_warning";
	readonly code: "damaged_parent_links";
	readonly sessionId: string;
	readonly warningMessage: string;
}

export function damagedHistoryWarning(sessionId: string): SessionHistoryWarning {
	return {
		type: "session_history_warning",
		code: "damaged_parent_links",
		sessionId,
		warningMessage: `Session ${sessionId} has damaged history links. Some entries are shown as separate branches.`,
	};
}

export function warnDamagedHistoryLinks(sessionId: string): void {
	process.emitWarning(damagedHistoryWarning(sessionId).warningMessage, { code: "ATOMIC_SESSION_HISTORY_LINKS" });
}
