import type { SessionEntry } from "../../session-manager-types.ts";

/** The characters (UTF-16 code units) of a trimmed tool output kept from its start. */
export const TRIMMED_HEAD_CHARS = 4_096;
/** The characters of a trimmed tool output kept from its end. */
export const TRIMMED_TAIL_CHARS = 4_096;
/**
 * A text block of a tool result is trimmed only when it is longer than this: what trimming keeps, plus enough that
 * trimming frees at least as much again as the note it leaves.
 */
export const TRIM_MIN_CHARS = 2 * (TRIMMED_HEAD_CHARS + TRIMMED_TAIL_CHARS);

/** `count` with a comma between each group of three digits, as `1,234,567`. */
function grouped(count: number): string {
	return String(count).replace(/\B(?=(\d{3})+$)/g, ",");
}

/** The note a trimmed text block holds where its middle was. */
export function trimmedNote(removedChars: number): string {
	return `\n\n[… ${grouped(removedChars)} characters of this tool output were removed by "atomic storage cleanup --trim-tool-output" …]\n\n`;
}

/** Whether the code unit at `index` of `text` is the second half of a surrogate pair. */
function lowSurrogateAt(text: string, index: number): boolean {
	const code = text.charCodeAt(index);
	const before = text.charCodeAt(index - 1);
	return code >= 0xdc00 && code <= 0xdfff && before >= 0xd800 && before <= 0xdbff;
}

/**
 * `text` with its middle replaced by {@link trimmedNote}: its first {@link TRIMMED_HEAD_CHARS} and last
 * {@link TRIMMED_TAIL_CHARS} characters, each cut at a line break where one falls in the last quarter of its part,
 * and never between the two halves of a surrogate pair. `undefined` for a text no longer than {@link TRIM_MIN_CHARS}.
 */
export function trimToolOutputText(text: string): { readonly text: string; readonly removedChars: number } | undefined {
	if (text.length <= TRIM_MIN_CHARS) return undefined;
	let headEnd = TRIMMED_HEAD_CHARS;
	const headBreak = text.lastIndexOf("\n", headEnd - 1);
	if (headBreak >= (TRIMMED_HEAD_CHARS * 3) / 4) headEnd = headBreak + 1;
	else if (lowSurrogateAt(text, headEnd)) headEnd--;
	let tailStart = text.length - TRIMMED_TAIL_CHARS;
	const tailBreak = text.indexOf("\n", tailStart);
	if (tailBreak !== -1 && tailBreak < tailStart + TRIMMED_TAIL_CHARS / 4) tailStart = tailBreak + 1;
	else if (lowSurrogateAt(text, tailStart)) tailStart++;
	const removedChars = tailStart - headEnd;
	return { text: `${text.slice(0, headEnd)}${trimmedNote(removedChars)}${text.slice(tailStart)}`, removedChars };
}

/**
 * `entry` with each long text block of its tool result trimmed (see {@link trimToolOutputText}), keeping every other
 * field, image blocks and the details as they are; `undefined` when `entry` is not a tool result or has no text block
 * long enough to trim.
 */
export function trimToolResultEntry(entry: SessionEntry): SessionEntry | undefined {
	if (entry.type !== "message" || entry.message.role !== "toolResult") return undefined;
	const message = entry.message;
	let trimmed = false;
	const content = message.content.map((block) => {
		if (block.type !== "text") return block;
		const shorter = trimToolOutputText(block.text);
		if (shorter === undefined) return block;
		trimmed = true;
		return { ...block, text: shorter.text };
	});
	return trimmed ? { ...entry, message: { ...message, content } } : undefined;
}
