import { truncateToWidth, visibleWidth } from "@bastani/atomic-tui";

/** How long an `"auto"` scrollbar stays visible after the last scroll. */
export const SCROLLBAR_HIDE_DELAY_MS = 1000;
export const SCROLLBAR_THUMB = "┃";
export const SCROLLBAR_TRACK = "│";
const SCROLLBAR_CELL_RESET = "\x1b[0m\x1b]8;;\x07";

/** Where a scrolled view is: the rows it has, the first one shown, and the last row that can be first. */
export interface ScrollbarPosition {
	readonly lineCount: number;
	readonly start: number;
	readonly maxScroll: number;
}

/**
 * `rows` with a scrollbar in their last column, as the main transcript draws it: the thumb is proportional and at
 * least two rows tall. `thumb` and `track` are the styled cells.
 */
export function paintScrollbar(
	rows: readonly string[],
	width: number,
	position: ScrollbarPosition,
	cells: { readonly thumb: string; readonly track: string },
): string[] {
	const track = rows.length;
	const thumbHeight = Math.max(
		Math.min(2, track),
		Math.min(track, Math.round((track * track) / Math.max(1, position.lineCount))),
	);
	const thumbTop =
		position.maxScroll === 0 ? 0 : Math.round((position.start / position.maxScroll) * (track - thumbHeight));
	const cellWidth = width - 1;
	return rows.map((row, index) => {
		const cell = truncateToWidth(row, cellWidth, "");
		const padding = " ".repeat(Math.max(0, cellWidth - visibleWidth(cell)));
		const thumb = index >= thumbTop && index < thumbTop + thumbHeight;
		return `${cell}${padding}${SCROLLBAR_CELL_RESET}${thumb ? cells.thumb : cells.track}`;
	});
}
