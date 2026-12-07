import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { manifestTooLargeMessage } from "../../packages/coding-agent/src/core/snapshots/capture.js";

/** `count` history records of about 200 bytes each, as a chain's manifest lists its earlier generations. */
function history(count: number): unknown[] {
	return Array.from({ length: count }, (_, i) => ({
		generation: i + 1,
		snapshotId: `snap-${"0".repeat(32)}`,
		note: "x".repeat(150),
	}));
}

describe("what a save, rollback or fork too big to record says", () => {
	test("a save whose record is mostly the chain's earlier generations points at keeping fewer, or a new chain", () => {
		const message = manifestTooLargeMessage({
			manifest: { history: history(3) },
			bytes: 900,
			changedPlaces: 4,
			what: "This save",
			outcome: "nothing was saved",
		});
		assert.match(
			message,
			/^This save would record .*, of which the list of the chain's 3 earlier generations takes .*, so nothing was saved\./u,
		);
		assert.match(
			message,
			/Keep fewer generations with snapshots\.keepGenerations, or save the worktree as a new chain \(`atomic snapshots save --new-chain`\), then try again\.$/u,
		);
	});

	test("a save whose own changes fill the record points at the files changed in many places", () => {
		const message = manifestTooLargeMessage({
			manifest: { history: history(1) },
			bytes: 20 * 1024 * 1024,
			changedPlaces: 445492,
			what: "This save",
			outcome: "nothing was saved",
		});
		assert.match(
			message,
			/^This save changed the worktree image in 445492 separate places, more than one save can record, so nothing was saved\./u,
		);
		assert.match(message, /Use the application's own compact or rewrite operation, or remove disposable files/u);
		assert.doesNotMatch(message, /keepGenerations/u);
	});

	test("a rollback, which writes no diff of its own, points only at keeping fewer generations", () => {
		const message = manifestTooLargeMessage({
			manifest: { history: history(2) },
			bytes: 20 * 1024 * 1024,
			what: "Rolling back to generation 1",
			outcome: "the chain and the worktree are unchanged",
		});
		assert.match(message, /^Rolling back to generation 1 would record .*earlier generations takes/u);
		assert.match(message, /Keep fewer generations with snapshots\.keepGenerations, then try again\.$/u);
		assert.doesNotMatch(message, /new-chain/u);
	});

	test("a fork, whose record lists no earlier generations, says only what didn't happen", () => {
		const message = manifestTooLargeMessage({
			manifest: { history: [] },
			bytes: 20 * 1024 * 1024,
			what: 'Forking generation 4 of chain "a"',
			outcome: "nothing was forked",
		});
		assert.match(
			message,
			/^Forking generation 4 of chain "a" would record .*, over the .* Atomic can write for one generation, so nothing was forked\.$/u,
		);
	});
});
