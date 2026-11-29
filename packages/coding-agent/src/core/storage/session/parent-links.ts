import { hash } from "fast-sha256";
import type { SessionEntry } from "../../session-manager-types.ts";
import type { SessionForkRow } from "./types.js";

type EntryLink = {
	readonly id: string;
	readonly parentId?: string | null;
	readonly type?: string;
	readonly customType?: string;
	readonly data?: unknown;
};

/** An explicit root and a genuinely omitted receipt parent are not damage. */
export function parentLinkDisposition(
	entry: EntryLink,
	parentWasEarlier: boolean,
	parentIsKnown: boolean,
): "root" | "earlier" | "detached" | "broken" {
	// A historical row saved without a parent field, just like an explicit null, starts a root.
	if (entry.parentId == null) return "root";
	if (entry.parentId === entry.id) return "broken";
	if (parentWasEarlier) return "earlier";
	return !parentIsKnown && isDetachedReceipt(entry) ? "detached" : "broken";
}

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
export function isDetachedReceipt(entry: EntryLink): boolean {
	if (entry.type !== "custom" || entry.customType !== "atomic.tool-output") return false;
	const hash = (entry.data as { hash?: string } | null | undefined)?.hash;
	return typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash);
}

export function invalidSessionParent(
	entry: SessionEntry,
	position: number,
	parentPosition: number | undefined,
): SessionInvalidParentError | undefined {
	const { id, parentId } = entry;
	if (
		parentId === null ||
		parentLinkDisposition(entry, isEarlierSessionEntry(parentPosition, position), parentPosition !== undefined) !==
			"broken"
	)
		return undefined;
	if (parentId === id) return new SessionInvalidParentError(id, parentId, "self");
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

export type SessionParentRepair = (
	| {
			readonly kind: "parent";
			readonly sessionId: string;
			readonly entryId: string;
			readonly parentId: string;
			readonly newParentId: string | null;
	  }
	| { readonly kind: "entry_id"; readonly sessionId: string; readonly entryId: string; readonly newEntryId: string }
) & { readonly source?: "file" | "storage" };

export interface SessionImportResult {
	readonly cancelled: boolean;
	readonly repaired?: readonly SessionParentRepair[];
}

export function describeSessionParentRepairs(repaired: readonly SessionParentRepair[]): string | undefined {
	if (repaired.length === 0) return undefined;
	const changes = repaired.map((repair) => {
		const entry = `${repair.source === "file" ? "imported " : repair.source === "storage" ? "saved " : ""}${JSON.stringify(repair.sessionId)} entry ${JSON.stringify(repair.entryId)}`;
		if (repair.kind === "entry_id") return `${entry} (changed ID to ${JSON.stringify(repair.newEntryId)})`;
		return repair.newParentId === null
			? `${entry} (removed broken parent ${JSON.stringify(repair.parentId)} from the first entry)`
			: `${entry} (reattached to ${JSON.stringify(repair.newParentId)} instead of ${JSON.stringify(repair.parentId)})`;
	});
	return `Repaired ${changes.length} history ${changes.length === 1 ? "problem" : "problems"}: ${changes.join(", ")}.`;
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

function assertWriteParent(parentId: string | null): void {
	if (parentId !== null && typeof parentId !== "string")
		throw new TypeError("Session entry parentId must be a string or null.");
}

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
		assertWriteParent(parentId);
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
		if (parentId != null && !this.positions.has(parentId) && !previous?.has(parentId))
			this.detached.set(parentId, id);
	}
}

export interface RepairedSessionEntries {
	readonly entries: readonly SessionEntry[];
	readonly repaired: readonly SessionParentRepair[];
}

/** Resolve raw IDs in recorded order, before replacing them with their unique stored addresses. */
export class SessionParentRepairer {
	readonly repaired: SessionParentRepair[] = [];
	private readonly latest = new Map<string, string>();
	private readonly taken = new Set<string>();
	private readonly detached = new Set<string>();
	private readonly sessionId: string;
	private readonly seenBefore: (id: string) => number | undefined;
	private readonly previouslyDetached: Pick<ReadonlyMap<string, string>, "get">;
	private readonly incoming: ReadonlySet<string> | undefined;
	private readonly reserved: ReadonlySet<string> | undefined;
	private previousId: string | null;

	constructor(
		sessionId: string,
		seqOf = noEntry,
		detached: Pick<ReadonlyMap<string, string>, "get"> = noDetachedParents,
		incoming?: ReadonlySet<string>,
		reserved?: ReadonlySet<string>,
		previousId: string | null = null,
	) {
		this.sessionId = sessionId;
		this.seenBefore = seqOf;
		this.previouslyDetached = detached;
		this.incoming = incoming;
		this.reserved = reserved;
		this.previousId = previousId;
	}

	repair<T extends SessionEntry>(entry: T, seq: number, parentRecordedLater?: true): T {
		let { id, parentId } = entry;
		assertWriteParent(parentId);
		if (this.inUse(id)) {
			for (let attempt = 0; ; attempt++) {
				// Deterministic so importing the same historical file twice still identifies the same entries.
				const digest = hash(new TextEncoder().encode(JSON.stringify([id, seq, attempt])));
				const fresh = `repair-${Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
				if (this.incoming?.has(fresh) || this.reserved?.has(fresh) || this.inUse(fresh)) continue;
				id = fresh;
				break;
			}
			this.repaired.push({ kind: "entry_id", sessionId: this.sessionId, entryId: entry.id, newEntryId: id });
		}
		if (parentId !== null) {
			const parent = this.latest.get(parentId) ?? (this.seenBefore(parentId) === undefined ? undefined : parentId);
			switch (
				parentLinkDisposition(
					entry,
					parent !== undefined,
					parent !== undefined || parentRecordedLater === true || this.incoming?.has(parentId) === true,
				)
			) {
				case "detached":
					this.detached.add(parentId);
					break;
				case "earlier":
					parentId = parent!;
					break;
				case "broken":
					parentId = this.previousId;
					break;
			}
			if (entry.parentId !== parentId)
				this.repaired.push({
					kind: "parent",
					sessionId: this.sessionId,
					entryId: id,
					parentId: entry.parentId!,
					newParentId: parentId,
				});
		}
		this.latest.set(entry.id, id);
		this.taken.add(id);
		this.previousId = id;
		return id === entry.id && parentId === entry.parentId ? entry : { ...entry, id, parentId };
	}

	private inUse(id: string): boolean {
		return (
			this.taken.has(id) ||
			this.detached.has(id) ||
			this.previouslyDetached.get(id) !== undefined ||
			this.seenBefore(id) !== undefined
		);
	}
}

interface SessionParentPrefix {
	readonly lastSeq: number;
	readonly lastEntryId: string | null;
	readonly seqOf: (id: string) => number | undefined;
	readonly detachedParents?: Pick<ReadonlyMap<string, string>, "get">;
}

export function repairSessionParentWrites(sessionId: string, entries: readonly SessionEntry[]): RepairedSessionEntries {
	return repairParentBatch(sessionId, entries);
}

/** An append must supply its recorded prefix, including the predecessor of its first row. */
export function repairAppendedSessionParents(
	sessionId: string,
	entries: readonly SessionEntry[],
	prefix: SessionParentPrefix,
): RepairedSessionEntries {
	return repairParentBatch(sessionId, entries, prefix);
}

function repairParentBatch(
	sessionId: string,
	entries: readonly SessionEntry[],
	prefix?: SessionParentPrefix,
): RepairedSessionEntries {
	const after = prefix?.lastSeq ?? 0;
	const seqOf = prefix?.seqOf ?? noEntry;
	const detachedParents = prefix?.detachedParents ?? noDetachedParents;
	try {
		validateSessionParentWrites(entries, after, seqOf, detachedParents);
		return { entries, repaired: [] };
	} catch (error) {
		if (!(error instanceof SessionInvalidParentError || error instanceof SessionDuplicateEntryError)) throw error;
	}
	const repairer = new SessionParentRepairer(
		sessionId,
		seqOf,
		detachedParents,
		new Set(entries.map(({ id }) => id)),
		new Set(entries.flatMap(({ parentId }) => (parentId === null ? [] : [parentId]))),
		prefix === undefined ? null : prefix.lastEntryId,
	);
	const actual = entries.map((entry, index) => repairer.repair(entry, after + index + 1));
	return { entries: actual, repaired: repairer.repaired };
}

export const prepareImportedSessionParents = repairSessionParentWrites;

export function repairedWriteResult(result: RepairedSessionEntries): Partial<RepairedSessionEntries> {
	return result.repaired.length === 0 ? {} : result;
}

/** A repair of copied bytes replaces their link fields, not their potentially oversized payload. */
export function pairedForkEntry(row: SessionForkRow, entry: SessionEntry): SessionForkRow {
	if (row.entry === entry) return row;
	return {
		...row,
		entry,
		stored: undefined,
		...(row.reference === undefined ? {} : { edits: { ...row.edits, id: entry.id, parentId: entry.parentId } }),
	};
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

/** Track receipts that are detached only if the rest of the recorded history never names their parent. */
export class LaterSessionParents {
	private pending: Map<string, number[]> | undefined;

	note(parentId: string, seq: number): void {
		this.pending ??= new Map();
		const rows = this.pending.get(parentId);
		if (rows === undefined) this.pending.set(parentId, [seq]);
		else rows.push(seq);
	}

	found(id: string): readonly number[] | undefined {
		const rows = this.pending?.get(id);
		if (rows !== undefined) this.pending!.delete(id);
		return rows;
	}
}

export function sessionEntryPositions(entries: Iterable<EntryLink>): Map<string, number> {
	const positions = new Map<string, number>();
	let position = 0;
	for (const { id } of entries) positions.set(id, ++position);
	return positions;
}

/** Each row records the latest matching row that has already occurred, never a duplicate later in the file. */
export function recordedSessionParents(entries: readonly EntryLink[]): {
	positions: ReadonlyMap<string, number>;
	parents: readonly number[];
	damaged: boolean;
} {
	const positions = new Map<string, number>();
	let allPositions: ReadonlyMap<string, number> | undefined;
	let damaged = false;
	const parents: number[] = [];
	for (const [index, entry] of entries.entries()) {
		const { id, parentId } = entry;
		const earlier = parentId == null ? undefined : positions.get(parentId);
		let known = earlier !== undefined;
		if (!known && parentId != null && isDetachedReceipt(entry)) {
			allPositions ??= sessionEntryPositions(entries);
			known = allPositions.has(parentId);
		}
		const link = parentLinkDisposition(entry, earlier !== undefined, known);
		parents.push(link === "earlier" ? earlier! : link === "broken" ? index : 0);
		damaged ||= link === "broken" || positions.has(id);
		positions.set(id, index + 1);
	}
	return { positions, parents, damaged };
}

export function recordedSessionBranch<T extends EntryLink>(entries: readonly T[], leafId: string): T[] {
	const { positions, parents } = recordedSessionParents(entries);
	const branch: T[] = [];
	for (let seq = positions.get(leafId) ?? 0; seq > 0; seq = parents[seq - 1]!) branch.push(entries[seq - 1]!);
	return branch.reverse();
}

export function sessionParent<T extends EntryLink>(
	entry: T,
	getEntry: (id: string) => T | undefined,
	positionOf: (id: string) => number | undefined,
	link?: string,
	entryAt?: (seq: number) => T | undefined,
): T | undefined {
	const child = positionOf(entry.id);
	if (child === undefined) return undefined;
	const parent = entry.parentId == null ? undefined : getEntry(entry.parentId);
	const disposition = parentLinkDisposition(
		entry,
		parent !== undefined && isEarlierSessionEntry(positionOf(parent.id), child),
		parent !== undefined,
	);
	if (disposition === "earlier") return parent;
	if (link !== undefined && isEarlierSessionEntry(positionOf(link), child)) return getEntry(link);
	return disposition === "broken" ? entryAt?.(child - 1) : undefined;
}

/** The position decreases strictly on each step, so each recorded entry is visited at most once. */
export function* walkSessionParents<T extends EntryLink>(
	first: T | undefined,
	getEntry: (id: string) => T | undefined,
	positionOf: (id: string) => number | undefined,
	links?: ReadonlyMap<string, string>,
	entryAt?: (seq: number) => T | undefined,
): Generator<T, void> {
	for (
		let entry = first;
		entry !== undefined;
		entry = sessionParent(entry, getEntry, positionOf, links?.get(entry.id), entryAt)
	)
		yield entry;
}

export function hasDamagedHistoryLinks(entries: readonly SessionEntry[]): boolean {
	return recordedSessionParents(entries).damaged;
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
		warningMessage: `Session ${sessionId} has damaged history links. Entries with broken links are shown after the entries recorded just before them.`,
	};
}

export function warnDamagedHistoryLinks(sessionId: string): void {
	process.emitWarning(damagedHistoryWarning(sessionId).warningMessage, { code: "ATOMIC_SESSION_HISTORY_LINKS" });
}
