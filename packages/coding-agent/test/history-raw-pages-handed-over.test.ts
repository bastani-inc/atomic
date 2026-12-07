import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { matchEntriesInWorker } from "../src/core/tools/history-regex-worker.js";

function entryJson(id: string, text: string): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-11-01T00:00:00.000Z",
		message: { role: "user", content: text, timestamp: 0 },
	});
}

describe("history pages handed to a pattern worker", () => {
	it("give the worker the bytes of entries that fill their own buffers, and copy those that share a buffer", async () => {
		const own = new TextEncoder().encode(entryJson("e1", "first\nthe needle here"));
		const sharedJson = new TextEncoder().encode(entryJson("e2", "second needle"));
		const shared = new Uint8Array(sharedJson.byteLength + 16);
		shared.set(sharedJson);
		const part = shared.subarray(0, sharedJson.byteLength);
		const outcome = await matchEntriesInWorker(
			[
				{ seq: 1, chunks: [own] },
				{ seq: 2, chunks: [part] },
			],
			[],
			{
				pattern: "needle",
				flags: "",
				ignoreCase: false,
				literal: true,
				engine: "literal",
				nativeOptions: {
					pattern: "needle",
					ignoreCase: false,
					multiline: false,
					contextBefore: 0,
					contextAfter: 0,
				},
			},
			64 * 1024,
			"all",
			false,
			20_000,
		);
		assert.ok("matched" in outcome, `the worker answered ${JSON.stringify(outcome)}`);
		assert.deepEqual(
			outcome.matched.found.map(({ index, matched, lines }) => [index, matched.map((line) => lines?.[line])]),
			[
				[0, ["the needle here"]],
				[1, ["second needle"]],
			],
		);
		assert.equal(own.byteLength, 0, "the worker took the entry's own buffer, without a copy");
		assert.equal(part.byteLength, sharedJson.byteLength, "an entry sharing its buffer was copied");
		assert.equal(shared.byteLength, sharedJson.byteLength + 16);
	});
});
