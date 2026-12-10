import assert from "node:assert/strict";
import { test } from "vitest";
import {
	resolveExplicitTopLevelParallelRunningCapacity,
	resolveTopLevelParallelConcurrency,
} from "../../packages/subagents/src/shared/types-runtime.js";

test("subagent parallel concurrency defaults to unbounded per-run (automatic pool) and explicit overrides win", () => {
	assert.equal(resolveTopLevelParallelConcurrency(undefined, undefined), Number.POSITIVE_INFINITY);
	assert.equal(resolveTopLevelParallelConcurrency(undefined, 6), 6);
	assert.equal(resolveTopLevelParallelConcurrency(8, 6), 8);
	assert.equal(resolveTopLevelParallelConcurrency(1, 6), 1);
	assert.equal(resolveTopLevelParallelConcurrency(undefined, 100), 100);
	assert.equal(resolveTopLevelParallelConcurrency(100, 6), 100);
	for (const invalid of [0, -1, 1.5, NaN, "abc", null]) {
		assert.equal(resolveTopLevelParallelConcurrency(invalid, invalid), Number.POSITIVE_INFINITY);
		assert.equal(resolveTopLevelParallelConcurrency(invalid, 100), 100);
	}
});

test("subagent running capacity is unset by default and honors positive integer configuration", () => {
	assert.equal(resolveExplicitTopLevelParallelRunningCapacity(undefined), undefined);
	assert.equal(resolveExplicitTopLevelParallelRunningCapacity(100), 100);
	assert.equal(resolveExplicitTopLevelParallelRunningCapacity("100"), 100);
	for (const invalid of [0, -1, 1.5, NaN, "abc", null]) {
		assert.equal(resolveExplicitTopLevelParallelRunningCapacity(invalid), undefined);
	}
});
