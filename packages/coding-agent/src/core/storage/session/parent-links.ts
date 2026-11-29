type EntryLink = { readonly id: string; readonly parentId: string | null };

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

export function warnDamagedHistoryLinks(sessionId: string): void {
	process.emitWarning(`Session ${sessionId} has damaged history links. Some entries are shown as separate branches.`, {
		code: "ATOMIC_SESSION_HISTORY_LINKS",
	});
}
