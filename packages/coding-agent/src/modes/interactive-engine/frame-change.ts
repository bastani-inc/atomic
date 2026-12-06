/**
 * Frames sent as changes. A component the host scrolls itself, such as a long transcript, sends every row it has, and
 * most frames change a few rows at the end: the engine sends the rows that changed, and the host splices them into the
 * frame it holds.
 */
import type { FrameSplice } from "./protocol.ts";

/** A frame's rows and the keys the component gave them, when it names its rows. */
export interface FrameRows {
	readonly lines: readonly string[];
	readonly rowKeys: readonly string[] | undefined;
}

/** A frame as a change to another: `lines` and `rowKeys` take the place of `splice.remove` rows from `splice.at`. */
export interface FrameChange {
	readonly splice: FrameSplice;
	readonly lines: string[];
	readonly rowKeys: string[] | undefined;
}

/**
 * `next` as a change to `sent`, when that sends fewer rows than `next` whole: the rows both begin and end with stay, and
 * the rows between are replaced. Undefined when nothing is kept, or one names its rows and the other does not.
 */
export function frameChange(sent: FrameRows | undefined, next: FrameRows): FrameChange | undefined {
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
	if (head + tail === 0) return undefined;
	return {
		splice: { at: head, remove: sent.lines.length - head - tail },
		lines: next.lines.slice(head, end),
		rowKeys: next.rowKeys?.slice(head, end),
	};
}

/**
 * The frame `change` makes of `held`, or undefined when it does not fit: its splice reaches past the rows held, or it
 * names rows the held frame does not name, or the other way round.
 */
export function applyFrameChange(
	held: FrameRows,
	change: FrameChange,
): { lines: string[]; rowKeys: string[] | undefined } | undefined {
	const { at, remove } = change.splice;
	if (at + remove > held.lines.length) return undefined;
	if ((held.rowKeys === undefined) !== (change.rowKeys === undefined)) return undefined;
	if (change.rowKeys !== undefined && change.rowKeys.length !== change.lines.length) return undefined;
	const lines = [...held.lines.slice(0, at), ...change.lines, ...held.lines.slice(at + remove)];
	const rowKeys =
		held.rowKeys && change.rowKeys
			? [...held.rowKeys.slice(0, at), ...change.rowKeys, ...held.rowKeys.slice(at + remove)]
			: undefined;
	return { lines, rowKeys };
}
