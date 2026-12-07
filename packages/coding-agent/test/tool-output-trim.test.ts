import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import {
	TRIM_MIN_CHARS,
	TRIMMED_HEAD_CHARS,
	TRIMMED_TAIL_CHARS,
	trimToolOutputText,
	trimToolResultEntry,
} from "../src/core/storage/session/tool-output-trim.js";

function toolResult(blocks: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[]) {
	return {
		type: "message",
		id: "r1",
		parentId: "a1",
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: blocks,
			details: { wallTimeMs: 12 },
			isError: true,
			timestamp: 1,
		},
	} as SessionEntry;
}

describe("trimming a tool output", () => {
	it("keeps its first and last part, with a note of how many characters it dropped between them", () => {
		const text = `${"h".repeat(5_000)}${"m".repeat(30_000)}${"t".repeat(5_000)}`;
		const trimmed = trimToolOutputText(text)!;
		assert.equal(trimmed.removedChars, 40_000 - TRIMMED_HEAD_CHARS - TRIMMED_TAIL_CHARS);
		assert.equal(
			trimmed.text,
			`${"h".repeat(4_096)}\n\n[… 31,808 characters of this tool output were removed by "atomic storage cleanup --trim-tool-output" …]\n\n${"t".repeat(4_096)}`,
		);
	});

	it("cuts at a line break near each end of what it keeps", () => {
		const line = `${"x".repeat(99)}\n`;
		const text = line.repeat(400);
		const trimmed = trimToolOutputText(text)!;
		const [head, tail] = trimmed.text.split(
			/\n\n\[… [\d,]+ characters of this tool output were removed by [^\]]+\]\n\n/,
		);
		assert.equal(head, line.repeat(40), "the head ends after the last whole line within its part");
		assert.equal(tail, line.repeat(40), "the tail starts at the first whole line within its part");
		assert.equal(trimmed.removedChars, 32_000);
	});

	it("never splits a surrogate pair", () => {
		const text = `${"a".repeat(4_095)}${"🙂".repeat(10_000)}${"b".repeat(4_095)}`;
		const trimmed = trimToolOutputText(text)!;
		assert.ok(trimmed.text.isWellFormed(), "the trimmed text holds no lone surrogate");
		assert.ok(trimmed.text.startsWith(`${"a".repeat(4_095)}\n\n`));
		assert.ok(trimmed.text.endsWith(`\n\n${"b".repeat(4_095)}`));
	});

	it("leaves a text no longer than twice what it keeps unchanged", () => {
		assert.equal(trimToolOutputText("y".repeat(TRIM_MIN_CHARS)), undefined);
		assert.notEqual(trimToolOutputText("y".repeat(TRIM_MIN_CHARS + 1)), undefined);
	});

	it("is done once: a trimmed text is short enough not to be trimmed again", () => {
		const once = trimToolOutputText("z".repeat(1_000_000))!;
		assert.equal(trimToolOutputText(once.text), undefined);
	});
});

describe("trimming a tool result entry", () => {
	it("trims its long text blocks and keeps its ids, links, flags, images and details", () => {
		const image = { type: "image" as const, data: "i".repeat(50_000), mimeType: "image/png" };
		const entry = toolResult([
			{ type: "text", text: "s".repeat(100) },
			image,
			{ type: "text", text: "L".repeat(60_000) },
		]);
		const trimmed = trimToolResultEntry(entry)!;
		assert.deepEqual(
			{ ...trimmed, message: { ...(trimmed as { message: object }).message, content: undefined } },
			{ ...entry, message: { ...(entry as { message: object }).message, content: undefined } },
		);
		const content = (trimmed as { message: { content: unknown[] } }).message.content;
		assert.deepEqual(content[0], { type: "text", text: "s".repeat(100) });
		assert.deepEqual(content[1], image);
		assert.equal((content[2] as { text: string }).text.length < 9_000, true);
	});

	it("returns nothing for an entry that isn't a tool result, or has nothing long enough to trim", () => {
		assert.equal(trimToolResultEntry(toolResult([{ type: "text", text: "short" }])), undefined);
		const user = {
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { role: "user", content: "u".repeat(100_000), timestamp: 1 },
		} as SessionEntry;
		assert.equal(trimToolResultEntry(user), undefined);
	});
});
