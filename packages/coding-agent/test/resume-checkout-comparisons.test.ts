import assert from "node:assert/strict";
import { test } from "vitest";
import { CheckoutComparisons } from "../src/core/resume/checkout-comparisons.js";
import type { WorktreeSnapshot } from "../src/core/worktree-snapshot/types.js";

const snapshot = { id: "snapshot" } as WorktreeSnapshot;

test("a comparison asked for as another ends waits for the one already waiting, never past the limit (#4660)", async () => {
	let running = 0;
	let most = 0;
	const ends = new Map<string, () => void>();
	const ended = new Map<string, Promise<boolean>>();
	const comparisons = new CheckoutComparisons(1, (_snapshot, root) => {
		running++;
		most = Math.max(most, running);
		const comparison = new Promise<boolean>((resolve) => ends.set(root, () => resolve(false))).finally(() => {
			running--;
		});
		ended.set(root, comparison);
		return comparison;
	});

	const first = comparisons.needsRestore(snapshot, "/first");
	const second = comparisons.needsRestore(snapshot, "/second");
	await Promise.resolve();
	// Asked for when the first comparison's result arrives, before the one waiting for its slot resumes.
	const third = ended.get("/first")!.then(() => comparisons.needsRestore(snapshot, "/third"));
	ends.get("/first")!();
	await first;
	for (const root of ["/second", "/third"]) {
		while (!ends.has(root)) await new Promise((resolve) => setImmediate(resolve));
		ends.get(root)!();
	}

	assert.deepEqual(await Promise.all([first, second, third]), [false, false, false]);
	assert.equal(most, 1);
});

test("a checkout read after its comparisons were stopped is compared as it is then (#4660)", async () => {
	let compared = 0;
	const comparisons = new CheckoutComparisons(4, (_snapshot, root, signal) => {
		compared++;
		// The first comparison of "/running" runs until it is stopped.
		if (root === "/running" && compared === 1)
			return new Promise<boolean>((_resolve, reject) =>
				signal.addEventListener("abort", () => reject(signal.reason)),
			);
		return Promise.resolve(true);
	});

	const running = comparisons.needsRestore(snapshot, "/running");
	assert.equal(await comparisons.needsRestore(snapshot, "/kept"), true);
	await comparisons.forgetAllBut(snapshot, "/kept");
	await assert.rejects(running);
	assert.equal(await comparisons.needsRestore(snapshot, "/running"), true);
	assert.equal(await comparisons.needsRestore(snapshot, "/kept"), true);
	assert.equal(compared, 3);
	await comparisons.settle();
	assert.equal(await comparisons.needsRestore(snapshot, "/kept"), true);
	assert.equal(compared, 4);
});
