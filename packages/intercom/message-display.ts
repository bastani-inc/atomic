import type { Message } from "./types.js";

function splitsUtf16SurrogatePair(text: string, index: number): boolean {
	if (index <= 0 || index >= text.length) return false;
	const prev = text.charCodeAt(index - 1);
	const curr = text.charCodeAt(index);
	return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

export function extractProjectedDisplayText(content: Message["content"]): string {
	const text = content.text;
	const ranges = content.displayRanges;
	if (!Array.isArray(ranges) || ranges.length === 0) return text;
	const parts: string[] = [];
	let lastEnd = 0;
	let totalProjectedLength = 0;
	for (const range of ranges) {
		if (
			typeof range !== "object" ||
			range === null ||
			Array.isArray(range) ||
			typeof range.start !== "number" ||
			typeof range.end !== "number" ||
			!Number.isSafeInteger(range.start) ||
			!Number.isSafeInteger(range.end) ||
			range.start < lastEnd ||
			range.end <= range.start ||
			range.end > text.length ||
			splitsUtf16SurrogatePair(text, range.start) ||
			splitsUtf16SurrogatePair(text, range.end)
		) {
			return text;
		}
		const sliceLength = range.end - range.start;
		totalProjectedLength += sliceLength;
		if (totalProjectedLength > text.length) return text;
		parts.push(text.slice(range.start, range.end));
		lastEnd = range.end;
	}
	const projected = parts.join("");
	return projected.trim().length > 0 ? projected : text;
}
