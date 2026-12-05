import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { isPathConfinedUnder } from "../../packages/coding-agent/src/core/snapshots/markers.js";

test("treats a child whose name merely starts with two dots as inside the image directory", () => {
	const root = join(tmpdir(), "images-root");
	assert.equal(isPathConfinedUnder(root, join(root, "..images", "worktree.img")), true);
	assert.equal(isPathConfinedUnder(root, join(root, "...", "worktree.img")), true);
	assert.equal(isPathConfinedUnder(root, join(root, "..", "worktree.img")), false);
	assert.equal(isPathConfinedUnder(root, join(root, "..", "..", "worktree.img")), false);
});
