import assert from "node:assert/strict";
import { test } from "vitest";
import { renameNoReplaceWithoutBlocking } from "../../packages/coding-agent/src/core/storage/file-identity.js";

test("a claim renames with the addon's non-blocking rename and reports whether the target existed (#6975)", async () => {
	const renamed: Array<readonly [string, string]> = [];
	const renamer = {
		renameNoReplace: () => assert.fail("the blocking rename must not run"),
		renameNoReplaceAsync: async (from: string, to: string) => {
			renamed.push([from, to]);
			return to !== "taken";
		},
	};
	assert.equal(await renameNoReplaceWithoutBlocking(renamer, "staged", "free"), true);
	assert.equal(await renameNoReplaceWithoutBlocking(renamer, "staged", "taken"), false);
	assert.deepEqual(renamed, [
		["staged", "free"],
		["staged", "taken"],
	]);
});

test("without the addon's non-blocking rename, a claim never falls back to the blocking one (#6975)", async () => {
	let blockingCalls = 0;
	const blockingOnly = {
		renameNoReplace: () => {
			blockingCalls++;
			return true;
		},
	};
	assert.equal(await renameNoReplaceWithoutBlocking(blockingOnly, "staged", "free"), undefined);
	assert.equal(await renameNoReplaceWithoutBlocking(null, "staged", "free"), undefined);
	assert.equal(blockingCalls, 0);
});
