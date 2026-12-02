import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, test } from "vitest";
import {
	describeAsyncResourcesSince,
	describeLiveAsyncResources,
	markAsyncResources,
	trackAsyncResources,
} from "../../scripts/perf/idle-agents/async-resources.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

function armHeldTimer(): ReturnType<typeof setTimeout> {
	return setTimeout(() => {}, 60_000);
}

test("a leak check names where each resource created since its baseline was created (#4480)", async () => {
	cleanups.push(trackAsyncResources({ origins: true }));
	const before = armHeldTimer();
	cleanups.push(() => clearTimeout(before));
	const mark = markAsyncResources();
	const held = armHeldTimer();
	cleanups.push(() => clearTimeout(held));

	const described = describeAsyncResourcesSince(mark);

	assert.match(described, /Timeout/);
	assert.match(described, /armHeldTimer/);
	assert.equal(described.match(/armHeldTimer/g)?.length, 1, "the timer from before the baseline is not listed");
	assert.equal(describeLiveAsyncResources().match(/armHeldTimer/g)?.length, 2, "every live timer is listed");
	clearTimeout(held);
	await nextTurn();
	assert.equal(describeAsyncResourcesSince(mark), "");
});

test("without origins a leak check still lists what was created, without stacks", () => {
	cleanups.push(trackAsyncResources());
	const mark = markAsyncResources();
	const held = armHeldTimer();
	cleanups.push(() => clearTimeout(held));

	const described = describeAsyncResourcesSince(mark);

	assert.match(described, /Timeout/);
	assert.doesNotMatch(described, /armHeldTimer/);
});
