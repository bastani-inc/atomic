import { Guard } from "@bastani/atomic-ai/utils/typebox/guard";
import { MAX_HEADER_LENGTH, type QuestionParams } from "./types.js";

const ELLIPSIS = "…";
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Within the limit as the schema counts it, so a header the schema accepts is never changed. */
function fitsHeaderLimit(header: string): boolean {
	return Guard.IsMaxLength(header, MAX_HEADER_LENGTH);
}

/** Whole grapheme clusters plus an ellipsis, at most `MAX_HEADER_LENGTH` UTF-16 code units in all. */
function shortenHeader(header: string): string {
	const budget = MAX_HEADER_LENGTH - ELLIPSIS.length;
	let end = 0;
	for (const { index, segment } of graphemes.segment(header)) {
		if (index + segment.length > budget) break;
		end = index + segment.length;
	}
	return `${header.slice(0, end).trimEnd()}${ELLIPSIS}`;
}

/**
 * A header is only the chip shown beside its question, so one over the limit is shortened rather than rejected,
 * which would cost the model another call. Returns the same arguments when every header fits, and never modifies them.
 */
export function prepareQuestionParams(args: unknown): QuestionParams {
	if (!isRecord(args) || !Array.isArray(args.questions)) return args as QuestionParams;
	const original: readonly unknown[] = args.questions;
	const questions = original.map((question) =>
		isRecord(question) && typeof question.header === "string" && !fitsHeaderLimit(question.header)
			? { ...question, header: shortenHeader(question.header) }
			: question,
	);
	const changed = questions.some((question, index) => question !== original[index]);
	return (changed ? { ...args, questions } : args) as QuestionParams;
}
