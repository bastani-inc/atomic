import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
	HISTORY_SEARCHES_AT_LEAST,
	HISTORY_SEARCHES_AT_MOST,
	HISTORY_SEARCHES_AT_ONCE,
	HistorySearchLimit,
} from "../src/core/tools/history-admission.js";

describe("how many history searches a process runs at once", () => {
	it("starts at 16 and grows, up to 64, while searches keep their usual time and fill its places", () => {
		const limit = new HistorySearchLimit();
		assert.equal(limit.places, HISTORY_SEARCHES_AT_ONCE);
		const seen: number[] = [];
		for (let search = 0; search < 300; search++) {
			limit.record(1_000, limit.places);
			seen.push(limit.places);
		}
		assert.equal(limit.places, HISTORY_SEARCHES_AT_MOST);
		assert.equal(Math.max(...seen), HISTORY_SEARCHES_AT_MOST);
		assert.ok(
			seen.every((places, at) => at === 0 || places >= seen[at - 1]!),
			"it never shrank while searches kept their usual time",
		);
	});

	it("doesn't grow while at most half its places are taken, at the usual time or a little slower", () => {
		const usual = new HistorySearchLimit();
		for (let search = 0; search < 300; search++) usual.record(1_000, HISTORY_SEARCHES_AT_ONCE / 2);
		assert.equal(usual.places, HISTORY_SEARCHES_AT_ONCE);
		const slower = new HistorySearchLimit();
		for (let search = 0; search < 50; search++) slower.record(1_000, 1);
		for (let search = 0; search < 50; search++) slower.record(1_800, 1);
		assert.equal(slower.places, HISTORY_SEARCHES_AT_ONCE, "one search running, each 1.8 times its usual time");
	});

	it("shrinks, down to 4 and no further, while searches take ten times as long as they usually do", () => {
		const limit = new HistorySearchLimit();
		for (let search = 0; search < 100; search++) limit.record(1_000, limit.places);
		const grown = limit.places;
		const seen: number[] = [];
		for (let search = 0; search < 100; search++) {
			limit.record(10_000, limit.places);
			seen.push(limit.places);
		}
		assert.ok(grown > HISTORY_SEARCHES_AT_ONCE, `it grew to ${grown} first`);
		assert.equal(limit.places, HISTORY_SEARCHES_AT_LEAST);
		assert.ok(Math.min(...seen) >= HISTORY_SEARCHES_AT_LEAST, "never below the floor");
	});
});
