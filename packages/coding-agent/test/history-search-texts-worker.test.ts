/**
 * How entries reach the worker thread that renders them for the search index: the bytes of an entry that are a whole
 * buffer of their own are moved there, and bytes that share a buffer with other data are copied, so the caller's other
 * data stays readable.
 */
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { searchTextsInWorker } from "../src/core/tools/history-regex-worker.js";
import { SKIPPED_TYPES } from "../src/core/tools/history-session.js";

const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const encoder = new TextEncoder();

/** The stored JSON of a user message saying `content`. */
function entry(id: string, content: string): Uint8Array {
	return encoder.encode(
		JSON.stringify({
			type: "message",
			id,
			parentId: null,
			timestamp: new Date(BASE).toISOString(),
			message: { role: "user", content, timestamp: BASE },
		}),
	);
}

describe("rendering entries for the search index on a worker thread", () => {
	it("moves bytes that are a whole buffer, and copies bytes that share one", async () => {
		const whole = entry("e1", "whole needle");
		// Bytes at the start of a larger buffer, and bytes that end it but start after its start.
		const first = entry("e2", "first needle");
		const startBuffer = new Uint8Array(first.length + 16);
		startBuffer.set(first, 0);
		const atStart = startBuffer.subarray(0, first.length);
		const last = entry("e3", "last needle");
		const endBuffer = new Uint8Array(last.length + 16);
		endBuffer.set(last, 16);
		const atEnd = endBuffer.subarray(16);
		// Bytes in memory shared with other threads, which cannot be moved.
		const sharedBytes = entry("e4", "shared needle");
		const shared = new Uint8Array(new SharedArrayBuffer(sharedBytes.length));
		shared.set(sharedBytes);

		const texts = await searchTextsInWorker(
			[
				{ seq: 1, chunks: [whole] },
				{ seq: 2, chunks: [atStart] },
				{ seq: 3, chunks: [atEnd] },
				{ seq: 4, chunks: [shared] },
			],
			SKIPPED_TYPES,
		);
		assert.deepEqual(texts, [
			{ seq: 1, parts: ["## 2026-11-01T00:00:00.000Z user\nwhole needle"] },
			{ seq: 2, parts: ["## 2026-11-01T00:00:00.000Z user\nfirst needle"] },
			{ seq: 3, parts: ["## 2026-11-01T00:00:00.000Z user\nlast needle"] },
			{ seq: 4, parts: ["## 2026-11-01T00:00:00.000Z user\nshared needle"] },
		]);
		assert.equal(whole.byteLength, 0, "moved to the worker");
		assert.equal(startBuffer.byteLength, first.length + 16, "copied");
		assert.equal(endBuffer.byteLength, last.length + 16, "copied");
		assert.equal(shared.byteLength, sharedBytes.length, "copied");
	});
});
