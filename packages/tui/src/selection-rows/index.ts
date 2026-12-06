/**
 * The rows of a document a component scrolls itself, for fullscreen text selection.
 *
 * This module has a directory of its own so that code importing it by path (`dist/selection-rows/index.js`) finds it
 * after an in-place update: a process that loaded an earlier version of this package keeps that version's index, which
 * lacks these names, and Bun finds a new file only in a directory that is new too.
 *
 * A `ScrollView` lets the renderer see which content row each screen row shows. A component that keeps its own
 * scroll position and draws only the rows in view (a subagent transcript, a shell's output) hides that, so a
 * selection made over it would hold screen rows, and the highlight would stay where it was drawn while other text
 * scrolls beneath it. Such a component reports {@link SelectionRows} instead: the document row each row of its last
 * render drew, and how its rows were renumbered since an earlier render. A selection then holds document rows and
 * maps them through each change, as an editor maps a cursor through edits.
 */

/** How one version of a document became the next: rows `at` through `at + remove - 1` gave way to `insert` rows. */
export interface SelectionRowChange {
	readonly at: number;
	readonly remove: number;
	readonly insert: number;
}

/** What a component reports about the document rows its last render drew. */
export interface SelectionRows {
	/** The document's version in the last render. Rows of one version keep their numbers. */
	readonly version: number;
	/**
	 * The document row each row of the last render drew, undefined for a row that drew none, such as a pinned
	 * prompt, a jump-to-latest row, a note or a blank row.
	 */
	readonly rows: readonly (number | undefined)[];
	/** The columns of a rendered row that draw document text: `width` columns from column `x`. */
	readonly x: number;
	readonly width: number;
	/**
	 * How the document changed from `version` to this render's version, one list of changes per version in order, or
	 * undefined when the component cannot say: the version is older than it remembers, or the rows were renumbered in
	 * a way it did not record (a new document, another width).
	 */
	changes(version: number): readonly (readonly SelectionRowChange[])[] | undefined;
	/**
	 * Document rows `from` through `to` (this render's version) as the text columns draw them, for copying rows not
	 * drawn now. Undefined, or a promise of undefined, when the component cannot draw them.
	 */
	read(from: number, to: number): readonly string[] | Promise<readonly string[] | undefined> | undefined;
}

/**
 * Where `row` is after `changes`, or undefined when a change removed it or it would leave the whole numbers a row can
 * be. Changes are in row order and do not overlap.
 */
export function mapSelectionRowOnce(row: number, changes: readonly SelectionRowChange[]): number | undefined {
	let shift = 0;
	for (const change of changes) {
		if (row < change.at) break;
		if (row < change.at + change.remove) return undefined;
		shift += change.insert - change.remove;
	}
	const mapped = row + shift;
	return Number.isSafeInteger(mapped) && mapped >= 0 ? mapped : undefined;
}

/** Where `row` is after each list of `steps` in turn, or undefined when one of them removed it. */
export function mapSelectionRow(row: number, steps: readonly (readonly SelectionRowChange[])[]): number | undefined {
	let mapped: number | undefined = row;
	for (const changes of steps) {
		if (mapped === undefined) return undefined;
		mapped = mapSelectionRowOnce(mapped, changes);
	}
	return mapped;
}

/**
 * Where rows `from` through `to` are after each list of `steps` in turn, when every one of them is still there and no
 * row came between them: undefined when a change removed a row of the range or put rows inside it.
 */
export function mapSelectionRange(
	from: number,
	to: number,
	steps: readonly (readonly SelectionRowChange[])[],
): { readonly from: number; readonly to: number } | undefined {
	let first = from;
	let last = to;
	for (const changes of steps) {
		for (const change of changes) {
			const removesInside = change.remove > 0 && change.at <= last && change.at + change.remove > first;
			const insertsInside = change.insert > 0 && change.at > first && change.at <= last;
			if (removesInside || insertsInside) return undefined;
		}
		const nextFirst = mapSelectionRowOnce(first, changes);
		const nextLast = mapSelectionRowOnce(last, changes);
		if (nextFirst === undefined || nextLast === undefined) return undefined;
		first = nextFirst;
		last = nextLast;
	}
	return { from: first, to: last };
}

/** Versions to keep: a selection maps its rows at least once per frame, so a few versions cover the frames between. */
const KEPT_VERSIONS = 64;
/** Changes to keep across those versions: older versions are forgotten first, and a version with more starts over. */
const KEPT_CHANGES = 4096;

let lastVersion = 0;

/**
 * A version no document of this process had: a row read at another document's version never maps into this one, even
 * where one component shows one document after another.
 */
export function nextSelectionVersion(): number {
	lastVersion++;
	return lastVersion;
}

/**
 * A document's versions and the changes between them, for a component reporting {@link SelectionRows}: record what
 * each render changed, and answer `changes` from it.
 */
export class SelectionRowVersions {
	private current = nextSelectionVersion();
	/** The version the first kept step started from. */
	private base = this.current;
	/** The kept steps, oldest first: each version and the lists of changes that made it from the one before. */
	private steps: { readonly version: number; readonly changes: readonly (readonly SelectionRowChange[])[] }[] = [];
	/** The changes the kept steps hold in all. */
	private kept = 0;

	get version(): number {
		return this.current;
	}

	/** The rows changed as `changes` say; nothing changes the version when they are empty. */
	record(changes: readonly SelectionRowChange[]): void {
		if (changes.length > 0) this.recordSteps([changes]);
	}

	/** The rows changed as each list of `steps` says in turn, as one new version. */
	recordSteps(steps: readonly (readonly SelectionRowChange[])[]): void {
		const count = changeCount(steps);
		if (count > KEPT_CHANGES) {
			this.reset();
			return;
		}
		this.current = nextSelectionVersion();
		this.steps.push({ version: this.current, changes: steps });
		this.kept += count;
		while (this.steps.length > KEPT_VERSIONS || this.kept > KEPT_CHANGES) {
			const oldest = this.steps.shift();
			if (oldest === undefined) break;
			this.kept -= changeCount(oldest.changes);
			this.base = oldest.version;
		}
	}

	/** The rows were renumbered without a record: no earlier version maps to this one. */
	reset(): void {
		this.current = nextSelectionVersion();
		this.base = this.current;
		this.steps = [];
		this.kept = 0;
	}

	changes(version: number): readonly (readonly SelectionRowChange[])[] | undefined {
		if (version === this.current) return [];
		const from = version === this.base ? 0 : this.steps.findIndex((step) => step.version === version) + 1;
		if (from === 0 && version !== this.base) return undefined;
		return this.steps.slice(from).flatMap((step) => step.changes);
	}
}

function changeCount(steps: readonly (readonly SelectionRowChange[])[]): number {
	let count = 0;
	for (const changes of steps) count += changes.length;
	return count;
}

/** A run of rows drawn for one item, such as a transcript entry: rows with one identity. */
export interface SelectionRowSegment {
	readonly id: unknown;
	readonly rows: number;
}

/**
 * How rows laid out as `previous` became rows laid out as `next`, when both list the same items in the same order with
 * items added or removed: a kept item keeps its rows up to the shorter of its two lengths, so a growing item (a message
 * still streaming) adds rows at its end. Undefined when kept items changed order: nothing maps.
 */
export function segmentRowChanges(
	previous: readonly SelectionRowSegment[],
	next: readonly SelectionRowSegment[],
): SelectionRowChange[] | undefined {
	// Most renders change items at one end (a reply streaming, a page read in above): the items both begin and end
	// with are passed over first, so only those between are looked up.
	const same = (a: SelectionRowSegment | undefined, b: SelectionRowSegment | undefined) =>
		a !== undefined && b !== undefined && a.id === b.id && a.rows === b.rows;
	let head = 0;
	let skipped = 0;
	while (head < previous.length && head < next.length && same(previous[head], next[head])) {
		skipped += previous[head]!.rows;
		head++;
	}
	let tail = 0;
	while (
		tail < previous.length - head &&
		tail < next.length - head &&
		same(previous[previous.length - 1 - tail], next[next.length - 1 - tail])
	)
		tail++;
	const middle = segmentChangesBetween(
		previous.slice(head, previous.length - tail),
		next.slice(head, next.length - tail),
	);
	return middle?.map((change) => ({ ...change, at: change.at + skipped }));
}

function segmentChangesBetween(
	previous: readonly SelectionRowSegment[],
	next: readonly SelectionRowSegment[],
): SelectionRowChange[] | undefined {
	const previousIds = new Set<unknown>();
	for (const segment of previous) previousIds.add(segment.id);
	const nextIds = new Set<unknown>();
	for (const segment of next) nextIds.add(segment.id);
	const changes: SelectionRowChange[] = [];
	const add = (at: number, remove: number, insert: number) => {
		if (remove === 0 && insert === 0) return;
		const last = changes.at(-1);
		if (last !== undefined && last.at + last.remove === at)
			changes[changes.length - 1] = { at: last.at, remove: last.remove + remove, insert: last.insert + insert };
		else changes.push({ at, remove, insert });
	};
	let before = 0;
	let after = 0;
	let row = 0;
	while (before < previous.length || after < next.length) {
		const old = previous[before];
		const now = next[after];
		if (old !== undefined && now !== undefined && old.id === now.id) {
			const kept = Math.min(old.rows, now.rows);
			add(row + kept, old.rows - kept, now.rows - kept);
			row += old.rows;
			before++;
			after++;
		} else if (old !== undefined && !nextIds.has(old.id)) {
			add(row, old.rows, 0);
			row += old.rows;
			before++;
		} else if (now !== undefined && !previousIds.has(now.id)) {
			add(row, 0, now.rows);
			after++;
		} else return undefined;
	}
	return changes;
}

/**
 * How `previous` rows became `next` rows when nothing else says: the rows both begin and end with are kept, and the
 * rows between are replaced. Rows that only changed text in place (a clock ticking) keep their numbers.
 */
export function lineRowChanges(previous: readonly string[], next: readonly string[]): SelectionRowChange[] {
	if (previous.length === next.length) return [];
	const shorter = Math.min(previous.length, next.length);
	let head = 0;
	while (head < shorter && previous[head] === next[head]) head++;
	let tail = 0;
	while (tail < shorter - head && previous[previous.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
	return [{ at: head, remove: previous.length - head - tail, insert: next.length - head - tail }];
}

/**
 * `inner`'s rows as a component that draws them among rows of its own reports them: its rendered row `row` shows
 * `inner`'s rendered row `innerRow(row)` (undefined: a row of its own), `length` rows in all, and the text columns
 * moved right by `x`.
 */
export function placeSelectionRows(
	inner: SelectionRows | undefined,
	length: number,
	innerRow: (row: number) => number | undefined,
	x = 0,
): SelectionRows | undefined {
	if (inner === undefined) return undefined;
	const rows: (number | undefined)[] = [];
	for (let row = 0; row < length; row++) {
		const at = innerRow(row);
		rows.push(at === undefined ? undefined : inner.rows[at]);
	}
	return {
		version: inner.version,
		rows,
		x: inner.x + x,
		width: inner.width,
		changes: (version) => inner.changes(version),
		read: (from, to) => inner.read(from, to),
	};
}

/** `inner`'s rows drawn from rendered row `top` of a component `length` rows tall, its text columns moved by `x`. */
export function stackSelectionRows(
	inner: SelectionRows | undefined,
	top: number,
	length: number,
	x = 0,
): SelectionRows | undefined {
	return placeSelectionRows(inner, length, (row) => (row >= top ? row - top : undefined), x);
}

/** The selection rows `component` reports for its last render, if it reports them. */
export function selectionRowsOf(component: object): SelectionRows | undefined {
	return (component as { selectionRows?(): SelectionRows | undefined }).selectionRows?.();
}
