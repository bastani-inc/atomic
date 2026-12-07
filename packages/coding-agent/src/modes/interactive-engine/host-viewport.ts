import type { SelectionRowChange, SelectionRows } from "@bastani/atomic-tui";
import {
	nextSelectionVersion,
	type SelectionRowSegment,
	segmentRowChanges,
} from "@bastani/atomic-tui/dist/selection-rows/index.js";
import { paintScrollbar, SCROLLBAR_HIDE_DELAY_MS } from "../interactive/components/scrollbar.ts";
import { type FrameHunk, frameChange } from "./frame-change.ts";

/**
 * Viewports the host owns for engine components (#7111). A component that answers `hostViewport()` sends every row it
 * has (frames go as changes, so a long document costs what changed), and the host shows the rows that fit, answers the
 * scroll and cursor keys the component names with no round trip to the engine, and tells the engine where it is
 * afterwards. Only the engine draws: the host picks which of its rows show.
 *
 * A document is `head` rows drawn above the scrolled rows (a title), the scrolled rows (the body), and `foot` rows
 * below them (notes, hints, a form). Body rows name what they draw with their row key: a run of rows with one key is an
 * item. A component with a cursor also draws each item the cursor can stand on as it looks selected, right after the
 * item, in rows keyed {@link SELECTED_ROW_PREFIX} + the item's key: those rows show only while the cursor is on it.
 *
 * A chat's transcript adds what its own viewport draws over the rows it scrolls: `away` rows (the jump to the latest
 * row) below the body, shown only while the reader is above the end, and pinned rows (a prompt the reader scrolled
 * past, kept above the top), keyed with {@link pinnedRowKey}.
 */

/** Starts the key of a row that draws an item as it looks under the cursor. */
export const SELECTED_ROW_PREFIX = "\u0001";

/**
 * The keys of a head row and a foot row the host shows only while body items are hidden above, and below, the scrolled
 * rows shown, such as `↑ 3 more`. They take no scrolled rows. A document that fills its height never shows them.
 */
export const OVERFLOW_ABOVE_ROW = "\u0002above";
export const OVERFLOW_BELOW_ROW = "\u0002below";
/** Stands once in an overflow row's text, outside any escape sequence, for the count of items hidden there. */
export const OVERFLOW_COUNT = "\u0002";

/** Starts the key of a row that draws an item pinned above the scrolled rows. */
export const PINNED_ROW_PREFIX = "\u0003";

/**
 * The key of a row that draws item `itemKey` pinned above the scrolled rows. It shows while the reader is above the end,
 * the item is the last one with a pinned row that starts at or above the top row, and the top row is more than `offset`
 * rows past the item's first row. A transcript pins a prompt this way once its text row has scrolled out of view.
 */
export function pinnedRowKey(itemKey: string, offset: number): string {
	return `${PINNED_ROW_PREFIX}${offset}:${itemKey}`;
}

/** A pinned row's item and offset, when `key` is exactly a {@link pinnedRowKey}. */
function parsePinnedRowKey(key: string): { readonly item: string; readonly offset: number } | undefined {
	const match = /^\u0003(0|[1-9]\d*):(.+)$/su.exec(key);
	const offset = match === null ? Number.NaN : Number(match[1]);
	return match === null || !Number.isSafeInteger(offset) ? undefined : { item: match[2]!, offset };
}

/** Starts the key of a row that marks where an item starts a section the reader can jump between (a message). */
export const MARK_ROW_PREFIX = "\u0004";

/** The key of a row that marks item `itemKey` as a place the previous and next mark moves stop at. Its text is unused. */
export function markRowKey(itemKey: string): string {
	return `${MARK_ROW_PREFIX}${itemKey}`;
}

/** How the component's rows split into the rows the host scrolls and the rows it keeps in place. */
export interface HostViewportShape {
	/** Rows at the top of the frame drawn above the scrolled rows. */
	readonly head: number;
	/** Rows at the bottom of the frame drawn below the scrolled rows. */
	readonly foot: number;
	/**
	 * Rows just above the foot drawn only while the reader is above the end, over the last scrolled rows shown (a
	 * transcript's jump to its latest row). They never change where the reader is.
	 */
	readonly away?: number;
}

/** An item of the body: a run of rows with one key. */
export interface ViewItem {
	readonly key: string;
	/** Its first row, counted in the body's shown rows. */
	readonly first: number;
	readonly count: number;
	/** The frame rows that draw it under the cursor, when the cursor can stand on it. */
	readonly selected?: readonly number[];
}

/** An item's pinned row: the item's first body row, how far past it the top must be, and the frame row drawing it. */
export interface ViewPin {
	readonly first: number;
	readonly offset: number;
	readonly row: number;
}

/** A frame's rows as the host shows them: what is fixed, what scrolls, and the items the scrolled rows draw. */
export interface ViewDocument {
	readonly lines: readonly string[];
	readonly rowKeys: readonly string[] | undefined;
	/** Frame rows of the head and the foot, without the rows that draw a head item selected and the overflow rows. */
	readonly head: readonly number[];
	readonly foot: readonly number[];
	/**
	 * The items of the head (a run of head rows with one key), which never scroll: `first` counts in `head`. The cursor
	 * stands on those drawn selected too, before any body item.
	 */
	readonly headItems: readonly ViewItem[];
	/** The frame rows keyed {@link OVERFLOW_ABOVE_ROW} in the head and {@link OVERFLOW_BELOW_ROW} in the foot. */
	readonly above?: number;
	readonly below?: number;
	/** Frame rows shown above the foot while the reader is above the end. */
	readonly away: readonly number[];
	/** Pinned rows, by their item's first body row. */
	readonly pins: readonly ViewPin[];
	/** First body rows of the marked items, in order. */
	readonly marks: readonly number[];
	/** Frame rows of the body, in order, without the rows that draw an item selected. */
	readonly body: readonly number[];
	readonly items: readonly ViewItem[];
	/** Each item's place in `items`, by key. */
	readonly itemAt: ReadonlyMap<string, number>;
}

/** Where the reader is: the first body row shown, and whether they follow the end. */
export interface ViewportPosition {
	readonly top: number;
	readonly end: boolean;
	/** The key of the item the cursor stands on. */
	readonly cursor?: string;
}

/**
 * The head's rows: those painted when no head item is selected, its items (runs of rows with one key) with the rows
 * that draw them selected, and its overflow row.
 */
function headOf(
	rowKeys: readonly string[] | undefined,
	rows: number,
): { head: number[]; headItems: ViewItem[]; above?: number } {
	const head: number[] = [];
	const items: ViewItem[] = [];
	const selected = new Map<string, number[]>();
	let above: number | undefined;
	let run: { key: string; first: number; count: number } | undefined;
	const close = () => {
		if (run && run.key !== "") items.push({ ...run });
		run = undefined;
	};
	for (let row = 0; row < rows; row++) {
		const key = rowKeys?.[row] ?? "";
		if (key === OVERFLOW_ABOVE_ROW && above === undefined) {
			above = row;
			close();
			continue;
		}
		if (key.startsWith(SELECTED_ROW_PREFIX)) {
			const item = key.slice(SELECTED_ROW_PREFIX.length);
			selected.set(item, [...(selected.get(item) ?? []), row]);
			continue;
		}
		if (run?.key !== key) {
			close();
			run = { key, first: head.length, count: 0 };
		}
		run.count++;
		head.push(row);
	}
	close();
	const headItems = items.map((item) => {
		const rows = selected.get(item.key);
		return rows ? { ...item, selected: rows } : item;
	});
	return { head, headItems, ...(above === undefined ? {} : { above }) };
}

export function viewDocument(
	lines: readonly string[],
	rowKeys: readonly string[] | undefined,
	shape: HostViewportShape,
): ViewDocument {
	const head = Math.max(0, Math.min(shape.head, lines.length));
	const foot = Math.max(0, Math.min(shape.foot, lines.length - head));
	const away = Math.max(0, Math.min(shape.away ?? 0, lines.length - head - foot));
	const bodyEnd = lines.length - foot - away;
	const body: number[] = [];
	const items: ViewItem[] = [];
	const selected = new Map<string, number[]>();
	const pinned: { readonly item: string; readonly offset: number; readonly row: number }[] = [];
	const marked: string[] = [];
	let run: { key: string; first: number; count: number } | undefined;
	const close = () => {
		if (run && run.key !== "") items.push({ ...run });
		run = undefined;
	};
	for (let row = head; row < bodyEnd; row++) {
		const key = rowKeys?.[row] ?? "";
		const pin = key.startsWith(PINNED_ROW_PREFIX) ? parsePinnedRowKey(key) : undefined;
		if (pin !== undefined) {
			pinned.push({ ...pin, row });
			continue;
		}
		if (key.startsWith(MARK_ROW_PREFIX) && key.length > MARK_ROW_PREFIX.length) {
			marked.push(key.slice(MARK_ROW_PREFIX.length));
			continue;
		}
		if (key.startsWith(SELECTED_ROW_PREFIX)) {
			const item = key.slice(SELECTED_ROW_PREFIX.length);
			const rows = selected.get(item) ?? [];
			rows.push(row);
			selected.set(item, rows);
			continue;
		}
		if (run?.key !== key) {
			close();
			run = { key, first: body.length, count: 0 };
		}
		run.count++;
		body.push(row);
	}
	close();
	const withSelected = items.map((item) => {
		const rows = selected.get(item.key);
		return rows ? { ...item, selected: rows } : item;
	});
	const itemAt = new Map(withSelected.map((item, index) => [item.key, index]));
	const pins: ViewPin[] = [];
	for (const pin of pinned) {
		const index = itemAt.get(pin.item);
		if (index !== undefined) pins.push({ first: withSelected[index]!.first, offset: pin.offset, row: pin.row });
	}
	pins.sort((left, right) => left.first - right.first);
	const marks = [
		...new Set(
			marked.flatMap((item) => {
				const index = itemAt.get(item);
				return index === undefined ? [] : [withSelected[index]!.first];
			}),
		),
	].sort((left, right) => left - right);
	const top = headOf(rowKeys, head);
	const footRows: number[] = [];
	let below: number | undefined;
	for (let row = lines.length - foot; row < lines.length; row++) {
		if (rowKeys?.[row] === OVERFLOW_BELOW_ROW && below === undefined) below = row;
		else footRows.push(row);
	}
	return {
		lines,
		rowKeys,
		head: top.head,
		foot: footRows,
		headItems: top.headItems,
		...(top.above === undefined ? {} : { above: top.above }),
		...(below === undefined ? {} : { below }),
		away: Array.from({ length: away }, (_, row) => bodyEnd + row),
		pins,
		marks,
		body,
		items: withSelected,
		itemAt,
	};
}

/** What the host paints: the rows it shows, and the frame row each one is. */
export interface PaintedViewport {
	readonly lines: string[];
	readonly rows: number[];
	/** Painted rows from the head on that show scrolled rows (a pinned row among them); the away rows and foot follow. */
	readonly scrolled?: number;
}

/** The body rows the viewport shows in `height` rows once the head and foot have theirs. */
export function bodyHeight(document: ViewDocument, height: number): number {
	return Math.max(0, height - document.head.length - document.foot.length);
}

/** The pinned row shown above `top`: the last item pinned at or above it, once `top` is past its offset. */
function pinAt(document: ViewDocument, top: number): ViewPin | undefined {
	let low = 0;
	let high = document.pins.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (document.pins[middle]!.first <= top) low = middle + 1;
		else high = middle;
	}
	const pin = document.pins[low - 1];
	return pin !== undefined && top - pin.first > pin.offset ? pin : undefined;
}

/** `rows[at]`, or the row drawing it selected when `cursor` is the item there. */
function rowUnder(rows: readonly number[], at: number, cursor: ViewItem | undefined): number {
	const within = cursor === undefined ? -1 : at - cursor.first;
	const selected = cursor?.selected;
	return selected !== undefined && within >= 0 && within < cursor!.count ? (selected[within] ?? rows[at]!) : rows[at]!;
}

/** How many body items are hidden entirely above, and below, the `shown` body rows from `top`. */
function hiddenItems(document: ViewDocument, top: number, shown: number): { above: number; below: number } {
	const end = top + shown;
	let above = 0;
	let below = 0;
	for (const item of document.items) {
		if (item.first + item.count <= top) above++;
		else if (item.first >= end) below++;
	}
	return { above, below };
}

/** An overflow row's text with its count in. */
function overflowLine(line: string, count: number): string {
	return line.replace(OVERFLOW_COUNT, String(count));
}

/**
 * The head (a head item under the cursor drawn selected), the `↑` overflow row while items are hidden above, the
 * scrolled rows (with the pinned row and away rows of a transcript), the `+` overflow row while items are hidden below,
 * and the foot. `overflow` false leaves the overflow rows out (a document that fills its height).
 */
export function paintHostViewport(
	document: ViewDocument,
	position: ViewportPosition,
	height: number,
	overflow = true,
): PaintedViewport {
	const headCursor = headItemOf(document, position.cursor);
	const rows: number[] = document.head.map((_, at) => rowUnder(document.head, at, headCursor));
	const shown = bodyHeight(document, height);
	const last = Math.max(0, document.body.length - shown);
	const top = Math.max(0, Math.min(position.top, last));
	// Above the end, the away rows take the last rows shown, and a pinned row the first (as the chat's viewport does).
	const away = top < last && shown > 1 ? document.away.slice(0, shown - 1) : [];
	const pin = top < last && top > 0 && shown - away.length > 2 ? pinAt(document, top) : undefined;
	const content = shown - away.length - (pin === undefined ? 0 : 1);
	const hidden = overflow ? hiddenItems(document, top, Math.min(content, document.body.length - top)) : undefined;
	const counted = new Map<number, string>();
	if (document.above !== undefined && hidden !== undefined && hidden.above > 0) {
		rows.push(document.above);
		counted.set(document.above, overflowLine(document.lines[document.above] ?? "", hidden.above));
	}
	if (pin !== undefined) rows.push(pin.row);
	const cursor = cursorItem(document, position.cursor);
	for (let row = top; row < Math.min(document.body.length, top + content); row++)
		rows.push(rowUnder(document.body, row, cursor));
	const scrolled = rows.length - document.head.length;
	if (document.below !== undefined && hidden !== undefined && hidden.below > 0) {
		rows.push(document.below);
		counted.set(document.below, overflowLine(document.lines[document.below] ?? "", hidden.below));
	}
	rows.push(...away, ...document.foot);
	const lines = rows.map((row) => counted.get(row) ?? document.lines[row] ?? "");
	return withoutCutImages({ lines, rows, scrolled }, document);
}

/** The body item the cursor stands on, when the document has it. */
function cursorItem(document: ViewDocument, key: string | undefined): ViewItem | undefined {
	const index = key === undefined ? undefined : document.itemAt.get(key);
	return index === undefined ? undefined : document.items[index];
}

/** The head item the cursor stands on, when the document has it. */
function headItemOf(document: ViewDocument, key: string | undefined): ViewItem | undefined {
	return key === undefined ? undefined : document.headItems.find((item) => item.key === key);
}

/** Moves the host makes itself, when the component names a key for them. */
export type HostViewportMove =
	| "lineUp"
	| "lineDown"
	| "halfPageUp"
	| "halfPageDown"
	| "pageUp"
	| "pageDown"
	| "top"
	| "bottom"
	| "previousMark"
	| "nextMark"
	| "cursorUp"
	| "cursorDown"
	| "cursorPageUp"
	| "cursorPageDown"
	| "cursorFirst"
	| "cursorLast";

/** How a document's viewport behaves at its ends. */
export interface HostViewportEnds {
	/** A reader who reaches the end follows it as rows are added there. */
	readonly follow?: boolean;
	/** The component has rows before (above) or after (below) the ones it sent: a move to them goes to the engine. */
	readonly before?: boolean;
	readonly after?: boolean;
}

/** How far a cursor page moves. */
export interface HostViewportCursorPage {
	/** The items a cursor page moves past, such as `/tasks`' ten; one screen of rows without it. */
	readonly cursorPage?: number;
}

/** A page: the rows shown less two, at least four (as the transcript's viewport pages). */
function pageRows(shown: number): number {
	return Math.max(4, shown - 2);
}

function halfPageRows(shown: number): number {
	return Math.max(1, Math.floor(shown / 2));
}

/**
 * Where `move` takes the reader, or undefined when it needs rows the host does not hold: the engine makes that move.
 * A move that stops at an end with nothing beyond it stays there.
 */
export function moveHostViewport(
	document: ViewDocument,
	position: ViewportPosition,
	height: number,
	move: HostViewportMove,
	ends: HostViewportEnds & HostViewportCursorPage = {},
): ViewportPosition | undefined {
	const shown = bodyHeight(document, height);
	const last = Math.max(0, document.body.length - shown);
	const top = Math.max(0, Math.min(position.top, last));
	const scrollBy = (rows: number) => scrollHostViewport(document, position, height, rows, ends);
	switch (move) {
		case "lineUp":
			return scrollBy(-1);
		case "lineDown":
			return scrollBy(1);
		case "halfPageUp":
			return scrollBy(-halfPageRows(shown));
		case "halfPageDown":
			return scrollBy(halfPageRows(shown));
		case "pageUp":
			return scrollBy(-pageRows(shown));
		case "pageDown":
			return scrollBy(pageRows(shown));
		case "top":
			return ends.before ? undefined : scrollBy(-top);
		case "bottom":
			return ends.after ? undefined : scrollBy(last - top);
		case "previousMark":
		case "nextMark": {
			// The nearest mark above or below the top row. With none there, the move goes to the engine when it has rows
			// on that side it did not send (an earlier message may be among them), and nowhere otherwise.
			const up = move === "previousMark";
			const target = up ? document.marks.findLast((row) => row < top) : document.marks.find((row) => row > top);
			if (target !== undefined) return scrollBy(target - top);
			return (up ? ends.before : ends.after) ? undefined : { ...position, top };
		}
		default:
			return moveCursor(document, { ...position, top }, shown, move, ends);
	}
}

/** The items the cursor can stand on: those the component drew selected too. */
function selectableItems(document: ViewDocument): ViewItem[] {
	return [...document.headItems, ...document.items].filter((item) => item.selected !== undefined);
}

/** Where `item` is for a page move: its first body row, or just above the body for a head item. */
function pageRow(document: ViewDocument, item: ViewItem): number {
	return document.headItems.includes(item) ? -1 : item.first;
}

function moveCursor(
	document: ViewDocument,
	position: ViewportPosition,
	shown: number,
	move: Exclude<
		HostViewportMove,
		| "lineUp"
		| "lineDown"
		| "halfPageUp"
		| "halfPageDown"
		| "pageUp"
		| "pageDown"
		| "top"
		| "bottom"
		| "previousMark"
		| "nextMark"
	>,
	ends: HostViewportEnds & HostViewportCursorPage,
): ViewportPosition | undefined {
	const items = selectableItems(document);
	if (items.length === 0) return undefined;
	const at = position.cursor === undefined ? -1 : items.findIndex((item) => item.key === position.cursor);
	let next: ViewItem | undefined;
	// The first or last item, or a page past the rows held, is among the rows the component did not send: its move.
	if (move === "cursorFirst") next = ends.before && !document.headItems.includes(items[0]!) ? undefined : items[0];
	else if (move === "cursorLast") next = ends.after ? undefined : items.at(-1);
	else if (at < 0) next = undefined;
	else if (move === "cursorDown") next = items[at + 1];
	else if (move === "cursorUp") next = items[at - 1];
	else if (ends.cursorPage !== undefined) {
		// A page of items: it stops at the first or last item, unless the component has more beyond it.
		const target = at + (move === "cursorPageDown" ? ends.cursorPage : -ends.cursorPage);
		const past = target < 0 ? ends.before : target >= items.length ? ends.after : false;
		next = past ? undefined : items[Math.max(0, Math.min(items.length - 1, target))];
	} else if (move === "cursorPageDown") {
		const target = pageRow(document, items[at]!) + shown;
		const later = items.slice(at + 1);
		next =
			ends.after && target >= document.body.length
				? undefined
				: (later.filter((item) => pageRow(document, item) <= target).at(-1) ?? later[0]);
	} else {
		const target = pageRow(document, items[at]!) - shown;
		const earlier = items.slice(0, at);
		next =
			ends.before && target < 0
				? undefined
				: (earlier.find((item) => pageRow(document, item) >= target) ?? earlier.at(-1));
	}
	// Off either end: the component decides what that does (close the list, read more).
	if (next === undefined) return undefined;
	return showItem(document, { ...position, cursor: next.key }, next, shown, ends);
}

/** `position` scrolled the least that shows `item`, or its first rows when it is taller than the rows shown. */
function showItem(
	document: ViewDocument,
	position: ViewportPosition,
	item: ViewItem,
	shown: number,
	ends: HostViewportEnds,
): ViewportPosition {
	// A head item is always shown: the body stays where it is.
	if (document.headItems.includes(item)) return position;
	const last = Math.max(0, document.body.length - shown);
	let top = position.top;
	if (item.first < top || item.count > shown) top = item.first;
	else if (item.first + item.count > top + shown) top = item.first + item.count - shown;
	top = Math.max(0, Math.min(top, last));
	return { ...position, top, end: ends.follow === true && top >= last };
}

/** Which rows of a frame replaced which rows of the frame before it: `remove` rows from `at` gave way to `insert`. */
export interface RowsChange {
	readonly at: number;
	readonly remove: number;
	readonly insert: number;
}

/** The rows `hunks` replaced, as one run from the first hunk's rows to the last's: the rows between count as replaced. */
export function rowsChangeOf(hunks: readonly FrameHunk[]): RowsChange {
	const first = hunks[0];
	const last = hunks.at(-1);
	if (first === undefined || last === undefined) return { at: 0, remove: 0, insert: 0 };
	const remove = last.at + last.remove - first.at;
	let insert = remove;
	for (const hunk of hunks) insert += hunk.count - hunk.remove;
	return { at: first.at, remove, insert };
}

/** Where frame row `row` of the frame before `change` is in the frame after it: a replaced row's place is `at`. */
function rowAfter(row: number, change: RowsChange): number {
	if (row < change.at) return row;
	if (row >= change.at + change.remove) return row - change.remove + change.insert;
	return change.at;
}

/** The change between two frames, as far as the rows they begin and end with say; all rows when nothing is kept. */
function changeBetween(previous: ViewDocument, next: ViewDocument): RowsChange {
	// Keys renamed throughout (a transcript names its rows anew when a block expands) say nothing kept: the rows'
	// text still says which rows changed.
	const change =
		frameChange({ lines: previous.lines, rowKeys: previous.rowKeys }, { lines: next.lines, rowKeys: next.rowKeys }) ??
		frameChange({ lines: previous.lines, rowKeys: undefined }, { lines: next.lines, rowKeys: undefined });
	return change ? rowsChangeOf(change.hunks) : { at: 0, remove: previous.lines.length, insert: next.lines.length };
}

/** The first body row at or after frame row `row`, or the body's length when none is. */
function bodyRowAtOrAfter(document: ViewDocument, row: number): number {
	let low = 0;
	let high = document.body.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (document.body[middle]! < row) low = middle + 1;
		else high = middle;
	}
	return low;
}

/** The item body row `row` draws part of, if any. */
function itemAtBodyRow(document: ViewDocument, row: number): ViewItem | undefined {
	let low = 0;
	let high = document.items.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		const item = document.items[middle]!;
		if (item.first + item.count <= row) low = middle + 1;
		else high = middle;
	}
	const item = document.items[low];
	return item !== undefined && item.first <= row ? item : undefined;
}

/**
 * Where the reader is in `next`, the frame after `previous`: a reader following the end stays at it; anyone else keeps
 * the row at their top (its item's key and their row within it), or gets the row the change put in its place. The
 * cursor keeps its item, or takes the first item it can stand on at or after the place its item had, or the last.
 * `change` says which rows replaced which; without it, the rows both frames begin and end with say.
 */
export function rebaseHostViewport(
	previous: ViewDocument,
	next: ViewDocument,
	position: ViewportPosition,
	height: number,
	ends: HostViewportEnds = {},
	change?: RowsChange,
): ViewportPosition {
	const shown = bodyHeight(next, height);
	const last = Math.max(0, next.body.length - shown);
	let rows: RowsChange | undefined = change;
	const changed = () => {
		rows ??= changeBetween(previous, next);
		return rows;
	};
	let top: number;
	if (position.end && ends.follow === true) top = last;
	else {
		const at = Math.max(0, Math.min(position.top, previous.body.length - 1));
		const item = previous.body.length === 0 ? undefined : itemAtBodyRow(previous, at);
		const kept = item === undefined ? undefined : next.itemAt.get(item.key);
		if (item !== undefined && kept !== undefined) {
			const same = next.items[kept]!;
			top = same.first + Math.min(at - item.first, same.count - 1);
		} else if (previous.body.length === 0) top = 0;
		else top = bodyRowAtOrAfter(next, rowAfter(previous.body[at]!, changed()));
	}
	top = Math.max(0, Math.min(top, last));
	const result: ViewportPosition = { top, end: ends.follow === true && top >= last };
	const cursor = rebaseCursor(previous, next, position.cursor, changed);
	return cursor === undefined ? result : { ...result, cursor };
}

function rebaseCursor(
	previous: ViewDocument,
	next: ViewDocument,
	cursor: string | undefined,
	changed: () => RowsChange,
): string | undefined {
	const selectable = selectableItems(next);
	if (selectable.length === 0) return undefined;
	if (cursor !== undefined && selectable.some((item) => item.key === cursor)) return cursor;
	const was = cursor === undefined ? undefined : previous.itemAt.get(cursor);
	if (was === undefined) return selectable[0]!.key;
	// A body item's place is in the body: the cursor goes to a body item there, into the head only when none is left.
	const row = bodyRowAtOrAfter(next, rowAfter(previous.body[previous.items[was]!.first]!, changed()));
	const body = selectable.filter((item) => !next.headItems.includes(item));
	return (body.find((item) => item.first >= row) ?? body.at(-1) ?? selectable.at(-1)!).key;
}

/** A position the component asks the host for: a row at the top, an item under the cursor, or the end. */
export interface HostViewportRequest {
	/** Increase for each new request; the host takes each version once. */
	readonly version: number;
	/** The key of the item to put at the top. */
	readonly top?: string;
	/** The key of the item to put the cursor on, scrolled into view. */
	readonly cursor?: string;
	/** Go to the end (and follow it, where the document follows its end). */
	readonly end?: true;
}

/** What a component that lets the host own its viewport answers from `hostViewport()`. */
export interface HostViewportSpec extends HostViewportShape, HostViewportEnds, HostViewportCursorPage {
	/** The rows the component shows at most; the rows the host gives it by default. */
	readonly height?: number;
	/** Blank rows fill the scrolled rows to the height, so the foot keeps the bottom rows (a chat's form). */
	readonly fill?: true;
	/** The keys of each move the host makes itself: keybinding ids (`tui.select.up`) or key names (`pageUp`). */
	readonly keys: Readonly<Partial<Record<HostViewportMove, readonly string[]>>>;
	/**
	 * Rows a wheel step scrolls, `"auto"` to follow the wheel's speed, or `"cursor"` to move the cursor one item a step,
	 * as a list's own wheel does; the host leaves the wheel alone without it.
	 */
	readonly wheel?: number | "auto" | "cursor";
	readonly request?: HostViewportRequest;
	/**
	 * A scrollbar in the last column of the scrolled rows: always, or for a moment after the reader's position changes
	 * (`auto`, as the chat's setting says). `thumb` and `track` are the styled cells.
	 */
	readonly scrollbar?: HostViewportScrollbar;
}

export interface HostViewportScrollbar {
	readonly mode: "always" | "auto";
	readonly thumb: string;
	readonly track: string;
}

/** The spec as a frame carries it: its request names the host's move it was made after (see {@link HostViewportState}). */
export interface HostViewportFrame extends Omit<HostViewportSpec, "request"> {
	readonly request?: HostViewportRequest & { readonly seen: number };
}

/**
 * Where the host's viewport is, as it tells the engine after it moves and with each key or click it forwards. `seq`
 * counts the host's own moves: a request made before the engine saw the latest one is dropped.
 */
export interface HostViewportState {
	readonly seq: number;
	readonly scrollTop: number;
	readonly viewportHeight: number;
	readonly contentHeight: number;
	/** The key of the item at the top, and of the item under the cursor. */
	readonly topKey?: string;
	readonly cursorKey?: string;
}

/** An engine component whose viewport the host owns while it answers a spec. */
export interface HostViewportComponent {
	hostViewport(): HostViewportSpec | undefined;
	/** Where the host's viewport is: after the host moved, and before a key or click it forwards is handled. */
	onHostViewport?(state: HostViewportState): void;
}

export function hostViewportOf(component: object): HostViewportSpec | undefined {
	return (component as Partial<HostViewportComponent>).hostViewport?.();
}

/** The engine TUIs of components the host shows, each with whether its host owns viewports. */
const hostViewportTuis = new WeakMap<object, () => boolean>();

/** Mark `tui` as the engine TUI of a component the host shows; `owns` says whether that host owns viewports now. */
export function registerHostViewportTui(tui: object, owns: () => boolean): void {
	hostViewportTuis.set(tui, owns);
}

/**
 * Whether the host can own the viewport of the component `tui` draws for: only for an engine component whose host says
 * so when it asks for frames. A component that answers `hostViewport()` draws its whole document only then, and the
 * rows that fit otherwise: in the TUI of the process it runs in, and for a host that does not say so.
 */
export function hostOwnsViewport(tui: object): boolean {
	return hostViewportTuis.get(tui)?.() === true;
}

const MOVES: readonly HostViewportMove[] = [
	"lineUp",
	"lineDown",
	"halfPageUp",
	"halfPageDown",
	"pageUp",
	"pageDown",
	"top",
	"bottom",
	"previousMark",
	"nextMark",
	"cursorUp",
	"cursorDown",
	"cursorPageUp",
	"cursorPageDown",
	"cursorFirst",
	"cursorLast",
];

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The spec a frame carries, when it is whole; anything else is no spec, and the component owns its viewport. */
export function parseHostViewportFrame(value: unknown): HostViewportFrame | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const head = count(record.head);
	const foot = count(record.foot);
	if (head === undefined || foot === undefined) return undefined;
	if (typeof record.keys !== "object" || record.keys === null || Array.isArray(record.keys)) return undefined;
	const keys: Partial<Record<HostViewportMove, string[]>> = {};
	for (const move of MOVES) {
		const ids = (record.keys as Record<string, unknown>)[move];
		if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) keys[move] = ids as string[];
	}
	const height = count(record.height);
	const away = count(record.away);
	const cursorPage = count(record.cursorPage);
	const wheel = record.wheel === "auto" || record.wheel === "cursor" ? record.wheel : count(record.wheel);
	const request = record.request as Record<string, unknown> | undefined;
	const version = count(request?.version);
	const seen = count(request?.seen);
	const scrollbar = record.scrollbar as Record<string, unknown> | undefined;
	return {
		head,
		foot,
		keys,
		...(away === undefined || away === 0 ? {} : { away }),
		...((scrollbar?.mode === "always" || scrollbar?.mode === "auto") &&
		typeof scrollbar.thumb === "string" &&
		typeof scrollbar.track === "string"
			? { scrollbar: { mode: scrollbar.mode, thumb: scrollbar.thumb, track: scrollbar.track } }
			: {}),
		...(height === undefined ? {} : { height }),
		...(cursorPage === undefined || cursorPage === 0 ? {} : { cursorPage }),
		...(record.fill === true ? { fill: true as const } : {}),
		...(record.follow === true ? { follow: true } : {}),
		...(record.before === true ? { before: true } : {}),
		...(record.after === true ? { after: true } : {}),
		...(wheel === undefined ? {} : { wheel }),
		...(version === undefined || seen === undefined
			? {}
			: {
					request: {
						version,
						seen,
						...(typeof request?.top === "string" ? { top: request.top } : {}),
						...(typeof request?.cursor === "string" ? { cursor: request.cursor } : {}),
						...(request?.end === true ? { end: true as const } : {}),
					},
				}),
	};
}

export function parseHostViewportState(value: unknown): HostViewportState | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const seq = count(record.seq);
	const scrollTop = count(record.scrollTop);
	const viewportHeight = count(record.viewportHeight);
	const contentHeight = count(record.contentHeight);
	if (seq === undefined || scrollTop === undefined || viewportHeight === undefined || contentHeight === undefined)
		return undefined;
	return {
		seq,
		scrollTop,
		viewportHeight,
		contentHeight,
		...(typeof record.topKey === "string" ? { topKey: record.topKey } : {}),
		...(typeof record.cursorKey === "string" ? { cursorKey: record.cursorKey } : {}),
	};
}

const NO_DOCUMENT = viewDocument([], [], { head: 0, foot: 0 });

/** The position `request` asks for in `document`. */
function requestedPosition(
	document: ViewDocument,
	position: ViewportPosition,
	request: HostViewportRequest,
	height: number,
	ends: HostViewportEnds,
): ViewportPosition {
	const shown = bodyHeight(document, height);
	const last = Math.max(0, document.body.length - shown);
	let next = position;
	if (request.end === true) next = { ...next, top: last, end: ends.follow === true };
	const topIndex = request.top === undefined ? undefined : document.itemAt.get(request.top);
	if (topIndex !== undefined) {
		const top = Math.min(document.items[topIndex]!.first, last);
		next = { ...next, top, end: ends.follow === true && top >= last };
	}
	const cursor = cursorItem(document, request.cursor) ?? headItemOf(document, request.cursor);
	if (cursor?.selected !== undefined) next = showItem(document, { ...next, cursor: cursor.key }, cursor, shown, ends);
	return next;
}

/**
 * The body rows of `document` as runs of one key, for following them from one frame to the next: a row's key names
 * what it draws (a transcript names each row of each entry), and a run without a key is named by the keyed row above it.
 */
function bodySegments(document: ViewDocument): SelectionRowSegment[] {
	const segments: { id: string; rows: number }[] = [];
	let above = "";
	for (const row of document.body) {
		const key = document.rowKeys?.[row] ?? "";
		const id = key === "" ? `\u0000${above}` : key;
		if (key !== "") above = key;
		const last = segments.at(-1);
		if (last !== undefined && last.id === id) last.rows++;
		else segments.push({ id, rows: 1 });
	}
	return segments;
}

/** Versions to keep of the documents a held viewport took; a selection maps its rows at least once a paint. */
const KEPT_DOCUMENTS = 16;

/**
 * The versions of the body rows a held viewport's frames bring: each frame is a version, and how its body rows came
 * from the previous frame's is worked out when a text selection asks, from the rows' keys.
 */
class HeldRowVersions {
	private current = nextSelectionVersion();
	/** The version the first kept step started from. */
	private base = this.current;
	private steps: {
		readonly version: number;
		readonly previous: ViewDocument;
		readonly next: ViewDocument;
		changes?: SelectionRowChange[] | null;
	}[] = [];

	get version(): number {
		return this.current;
	}

	next(previous: ViewDocument, next: ViewDocument): void {
		this.current = nextSelectionVersion();
		this.steps.push({ version: this.current, previous, next });
		if (this.steps.length > KEPT_DOCUMENTS) this.base = this.steps.shift()?.version ?? this.current;
	}

	reset(): void {
		this.current = nextSelectionVersion();
		this.base = this.current;
		this.steps = [];
	}

	changes(version: number): SelectionRowChange[][] | undefined {
		if (version === this.current) return [];
		const from = version === this.base ? 0 : this.steps.findIndex((step) => step.version === version) + 1;
		if (from === 0 && version !== this.base) return undefined;
		const steps: SelectionRowChange[][] = [];
		for (const step of this.steps.slice(from)) {
			if (step.changes === undefined)
				step.changes = segmentRowChanges(bodySegments(step.previous), bodySegments(step.next)) ?? null;
			if (step.changes === null) return undefined;
			steps.push(step.changes);
		}
		return steps;
	}
}

/**
 * The host's side of a viewport it owns: the document of the frame it holds, where the reader is in it, its moves,
 * and what it last told the engine.
 */
export class HeldViewport {
	private readonly now: () => number;
	private spec: HostViewportFrame | undefined;
	private document: ViewDocument = NO_DOCUMENT;
	private position: ViewportPosition = { top: 0, end: false };
	/** The host's own moves so far; a request made before the engine saw the latest one is dropped. */
	private seq = 0;
	/** The newest request version taken, applied or dropped. */
	private requestVersion = -1;
	/** The state last told to the engine. */
	private told: string | undefined;
	/** When the reader's position last moved, for an `auto` scrollbar. */
	private scrolledAt = Number.NEGATIVE_INFINITY;
	/** How the body rows changed from frame to frame, for a text selection holding them. */
	private readonly rowVersions = new HeldRowVersions();
	/** The last paint drew the scrollbar in the last column. */
	private barShown = false;

	constructor(now: () => number = () => performance.now()) {
		this.now = now;
	}

	/** Whether the frame held lets the host own the viewport. */
	get active(): boolean {
		return this.spec !== undefined;
	}

	get keys(): HostViewportFrame["keys"] | undefined {
		return this.spec?.keys;
	}

	get wheel(): HostViewportFrame["wheel"] {
		return this.spec?.wheel;
	}

	/** The rows the viewport shows, out of the `rows` the host gives the component. */
	height(rows: number): number {
		return Math.max(0, Math.min(rows, this.spec?.height ?? rows));
	}

	/**
	 * Take the frame the component now holds. `change` names the rows it replaced when the engine sent it as a change.
	 * A frame without a spec ends the host's viewport: the component owns it again.
	 */
	frame(
		lines: readonly string[],
		rowKeys: readonly string[] | undefined,
		spec: HostViewportFrame | undefined,
		rows: number,
		change?: RowsChange,
	): void {
		if (spec === undefined) {
			this.spec = undefined;
			this.document = NO_DOCUMENT;
			this.position = { top: 0, end: false };
			this.rowVersions.reset();
			return;
		}
		// The frame's own height: the one held may be another frame's, or none.
		const height = Math.max(0, Math.min(rows, spec.height ?? rows));
		const next = viewDocument(lines, rowKeys, spec);
		const previous = this.spec === undefined ? NO_DOCUMENT : this.document;
		this.position = rebaseHostViewport(
			previous,
			next,
			this.position,
			height,
			spec,
			previous === NO_DOCUMENT ? undefined : change,
		);
		const request = spec.request;
		if (request !== undefined && request.version > this.requestVersion) {
			this.requestVersion = request.version;
			// Made before the engine saw the reader's latest move, it would undo that move.
			if (request.seen === this.seq) {
				this.position = requestedPosition(next, this.position, request, height, spec);
				this.scrolledAt = this.now();
			}
		}
		if (previous === NO_DOCUMENT) this.rowVersions.reset();
		else this.rowVersions.next(previous, next);
		this.spec = spec;
		this.document = next;
	}

	/** The frame's rows were laid out anew (another width): none of them is the row of the same key before. */
	resetSelectionRows(): void {
		this.rowVersions.reset();
	}

	/**
	 * The body rows (the document a text selection holds) that the rows of a paint showed: `painted` names the frame
	 * row each painted row shows, as `paint` returned it. The text is `width` columns from the first.
	 */
	selectionRows(painted: readonly number[], width: number): SelectionRows | undefined {
		if (this.spec === undefined) return undefined;
		const document = this.document;
		const versions = this.rowVersions;
		const rows = painted.map((row) => {
			if (row < 0) return undefined;
			const at = bodyRowAtOrAfter(document, row);
			return document.body[at] === row ? at : undefined;
		});
		return {
			version: versions.version,
			rows,
			x: 0,
			// Text under the scrollbar is hidden while it shows: it is neither highlighted nor copied from the screen.
			width: this.barShown ? Math.max(1, width - 1) : width,
			changes: (version) => versions.changes(version),
			read: (from, to) => document.body.slice(from, to + 1).map((row) => document.lines[row] ?? ""),
		};
	}

	/**
	 * The rows to paint in `rows`: the head, the reader's scrolled rows (filled to the height when asked), the away rows
	 * and the foot, with the scrollbar in the last of `width` columns when it shows. Frame rows of what it paints; -1 for
	 * a blank row that fills the height.
	 */
	paint(rows: number, width = 0): PaintedViewport {
		const height = this.height(rows);
		// A document that fills its height never paints more than it: it shows no overflow rows.
		let painted = paintHostViewport(this.document, this.position, height, this.spec?.fill !== true);
		const missing = this.spec?.fill === true ? height - painted.lines.length : 0;
		if (missing > 0) {
			const at = this.document.head.length + (painted.scrolled ?? 0);
			painted = {
				lines: [
					...painted.lines.slice(0, at),
					...Array.from({ length: missing }, () => ""),
					...painted.lines.slice(at),
				],
				rows: [
					...painted.rows.slice(0, at),
					...Array.from({ length: missing }, () => -1),
					...painted.rows.slice(at),
				],
				scrolled: (painted.scrolled ?? 0) + missing,
			};
		}
		return this.withScrollbar(painted, height, width);
	}

	/** Whether the scrollbar shows over `track` scrolled rows now. */
	private scrollbarShows(track: number): boolean {
		const scrollbar = this.spec?.scrollbar;
		if (scrollbar === undefined) return false;
		if (scrollbar.mode === "always") return track > 0;
		return this.document.body.length > track && this.now() - this.scrolledAt < SCROLLBAR_HIDE_DELAY_MS;
	}

	private withScrollbar(painted: PaintedViewport, height: number, width: number): PaintedViewport {
		const scrollbar = this.spec?.scrollbar;
		const track = painted.scrolled ?? 0;
		this.barShown = false;
		if (scrollbar === undefined || width < 2 || !this.scrollbarShows(track)) return painted;
		this.barShown = true;
		const at = this.document.head.length;
		const shown = bodyHeight(this.document, height);
		const last = Math.max(0, this.document.body.length - shown);
		const bar = paintScrollbar(
			painted.lines.slice(at, at + track),
			width,
			{
				lineCount: this.document.body.length,
				start: Math.max(0, Math.min(this.position.top, last)),
				maxScroll: last,
			},
			scrollbar,
		);
		return { ...painted, lines: [...painted.lines.slice(0, at), ...bar, ...painted.lines.slice(at + track)] };
	}

	/** When an `auto` scrollbar shown now hides, so the host paints again then; undefined when none shows. */
	scrollbarHidesAt(): number | undefined {
		if (this.spec?.scrollbar?.mode !== "auto") return undefined;
		const hidesAt = this.scrolledAt + SCROLLBAR_HIDE_DELAY_MS;
		return hidesAt > this.now() ? hidesAt : undefined;
	}

	/**
	 * Make `move` here: true when the host made it (whether or not anything moved), false when it needs rows the host
	 * does not hold, and the engine must make it.
	 */
	move(move: HostViewportMove | { readonly rows: number }, rows: number): boolean {
		if (this.spec === undefined) return false;
		const height = this.height(rows);
		const next =
			typeof move === "string"
				? moveHostViewport(this.document, this.position, height, move, this.spec)
				: scrollHostViewport(this.document, this.position, height, move.rows, this.spec);
		if (next === undefined) return false;
		if (next.top !== this.position.top || next.end !== this.position.end || next.cursor !== this.position.cursor) {
			if (next.top !== this.position.top) this.scrolledAt = this.now();
			this.position = next;
			this.seq++;
		}
		return true;
	}

	/** Where the viewport is now, as the engine is told. */
	state(rows: number): HostViewportState {
		const height = this.height(rows);
		const shown = bodyHeight(this.document, height);
		const top = Math.max(0, Math.min(this.position.top, this.document.body.length - shown));
		const topKey = itemAtBodyRow(this.document, top)?.key;
		return {
			seq: this.seq,
			scrollTop: top,
			viewportHeight: shown,
			contentHeight: this.document.body.length,
			...(topKey === undefined ? {} : { topKey }),
			...(this.position.cursor === undefined ? {} : { cursorKey: this.position.cursor }),
		};
	}

	/** The state to tell the engine, when it differs from what it was told last. */
	takeReport(rows: number): HostViewportState | undefined {
		if (this.spec === undefined) return undefined;
		const state = this.state(rows);
		const key = JSON.stringify(state);
		if (key === this.told) return undefined;
		this.told = key;
		return state;
	}

	/** The engine was told `state` with a key or click it is handed. */
	noteTold(state: HostViewportState): void {
		this.told = JSON.stringify(state);
	}
}

/** `position` scrolled by `rows` (up when negative), within the rows held; undefined when it needs more rows. */
export function scrollHostViewport(
	document: ViewDocument,
	position: ViewportPosition,
	height: number,
	rows: number,
	ends: HostViewportEnds = {},
): ViewportPosition | undefined {
	const shown = bodyHeight(document, height);
	const last = Math.max(0, document.body.length - shown);
	const top = Math.max(0, Math.min(position.top, last));
	const target = top + rows;
	// Rows past the ones held are the engine's to show.
	if (target < 0 && ends.before) return undefined;
	if (target > last && ends.after) return undefined;
	const next = Math.max(0, Math.min(target, last));
	return { ...position, top: next, end: ends.follow === true && next >= last };
}

/** A Kitty image placed on a row, with the rows it covers below it (`r=`). */
const KITTY_PLACEMENT = /\x1b_G([^;\x1b]*);/;

function kittyImageRows(line: string): number | undefined {
	const controls = KITTY_PLACEMENT.exec(line)?.[1];
	const rows = controls === undefined ? undefined : /(?:^|,)r=(\d+)(?:,|$)/.exec(controls)?.[1];
	return rows === undefined ? undefined : Number.parseInt(rows, 10);
}

/**
 * A Kitty image drawn on a scrolled row covers the rows below it. One whose rows reach past the last scrolled row shown
 * would draw over the foot, so its row is shown blank, as the image is not shown at all, until it fits.
 */
function withoutCutImages(painted: PaintedViewport, document: ViewDocument): PaintedViewport {
	const bodyEnd = document.head.length + (painted.scrolled ?? painted.rows.length - document.head.length);
	let lines: string[] | undefined;
	for (let row = document.head.length; row < bodyEnd; row++) {
		const line = painted.lines[row]!;
		if (!line.includes("\x1b_G")) continue;
		const covers = kittyImageRows(line);
		if (covers === undefined || row + covers <= bodyEnd) continue;
		lines ??= [...painted.lines];
		lines[row] = "";
	}
	return lines === undefined ? painted : { ...painted, lines };
}
