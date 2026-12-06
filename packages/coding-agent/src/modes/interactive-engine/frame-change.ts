/**
 * Frames sent as changes. A component the host scrolls itself, such as a long transcript, sends every row it has, and
 * most frames change a few rows: the engine sends the rows that changed, and the host puts them in the frame it holds.
 */

/** A frame's rows and the keys the component gave them, when it names its rows. */
export interface FrameRows {
	readonly lines: readonly string[];
	readonly rowKeys: readonly string[] | undefined;
}

/** In the frame a change is made to, `remove` rows from row `at` give way to `count` of the change's rows. */
export interface FrameHunk {
	readonly at: number;
	readonly remove: number;
	readonly count: number;
}

/**
 * A frame as a change to another. `hunks` are in row order, each after the rows the one before it replaces; `lines`
 * (and `rowKeys`) hold the rows of every hunk, in hunk order.
 */
export interface FrameChange {
	readonly hunks: readonly FrameHunk[];
	readonly lines: string[];
	readonly rowKeys: string[] | undefined;
}

/**
 * `next` as a change to `sent`, when that keeps some of `sent`'s rows: the rows both begin and end with stay. With
 * `hunks`, when the rows between keep their number (rows changed in place, as a clock ticking on many rows does),
 * each run of changed rows is its own hunk; otherwise the rows between are replaced as one. Undefined when nothing is
 * kept, or one names its rows and the other does not.
 */
export function frameChange(
	sent: FrameRows | undefined,
	next: FrameRows,
	options: { readonly hunks?: boolean } = {},
): FrameChange | undefined {
	if (!sent || (sent.rowKeys === undefined) !== (next.rowKeys === undefined)) return undefined;
	const same = (before: number, after: number) =>
		sent.lines[before] === next.lines[after] &&
		(next.rowKeys === undefined || sent.rowKeys?.[before] === next.rowKeys[after]);
	const shorter = Math.min(sent.lines.length, next.lines.length);
	let head = 0;
	while (head < shorter && same(head, head)) head++;
	let tail = 0;
	while (tail < shorter - head && same(sent.lines.length - 1 - tail, next.lines.length - 1 - tail)) tail++;
	const end = next.lines.length - tail;
	const removeEnd = sent.lines.length - tail;
	if (options.hunks === true && removeEnd === end) {
		const hunks: FrameHunk[] = [];
		const lines: string[] = [];
		const rowKeys: string[] | undefined = next.rowKeys ? [] : undefined;
		let kept = head + tail;
		for (let row = head; row < end; ) {
			if (same(row, row)) {
				kept++;
				row++;
				continue;
			}
			let stop = row + 1;
			while (stop < end && !same(stop, stop)) stop++;
			hunks.push({ at: row, remove: stop - row, count: stop - row });
			appendRange(lines, next.lines, row, stop);
			if (rowKeys && next.rowKeys) appendRange(rowKeys, next.rowKeys, row, stop);
			row = stop;
		}
		// Changed rows the frame neither begins nor ends with can still be few: only a frame that keeps none goes whole.
		return kept === 0 ? undefined : { hunks, lines, rowKeys };
	}
	if (head + tail === 0) return undefined;
	return {
		hunks: [{ at: head, remove: removeEnd - head, count: end - head }],
		lines: next.lines.slice(head, end),
		rowKeys: next.rowKeys?.slice(head, end),
	};
}

/**
 * The frame `change` makes of `held`, or undefined when it does not fit: a hunk reaches past the rows held or into the
 * rows the hunk before it replaces, the hunks do not account for exactly the change's rows, or one of them names its
 * rows and the other does not.
 */
export function applyFrameChange(
	held: FrameRows,
	change: FrameChange,
): { lines: string[]; rowKeys: string[] | undefined } | undefined {
	if ((held.rowKeys === undefined) !== (change.rowKeys === undefined)) return undefined;
	if (change.rowKeys !== undefined && change.rowKeys.length !== change.lines.length) return undefined;
	const lines: string[] = [];
	const rowKeys: string[] | undefined = held.rowKeys ? [] : undefined;
	let kept = 0;
	let taken = 0;
	for (const { at, remove, count } of change.hunks) {
		if (at < kept || at + remove > held.lines.length || taken + count > change.lines.length) return undefined;
		appendRange(lines, held.lines, kept, at);
		appendRange(lines, change.lines, taken, taken + count);
		if (rowKeys && held.rowKeys && change.rowKeys) {
			appendRange(rowKeys, held.rowKeys, kept, at);
			appendRange(rowKeys, change.rowKeys, taken, taken + count);
		}
		kept = at + remove;
		taken += count;
	}
	if (taken !== change.lines.length) return undefined;
	appendRange(lines, held.lines, kept, held.lines.length);
	if (rowKeys && held.rowKeys) appendRange(rowKeys, held.rowKeys, kept, held.rowKeys.length);
	return { lines, rowKeys };
}

/** Adds `from[start, end)` to `to` one row at a time: a frame can hold more rows than a call takes arguments. */
function appendRange(to: string[], from: readonly string[], start: number, end: number): void {
	for (let index = start; index < end; index++) to.push(from[index]!);
}
