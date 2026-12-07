import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { WorkspaceSnapshotError } from "../../packages/coding-agent/src/core/workspace/errors.ts";

describe("worktree snapshot error texts", () => {
	test("a snapshot whose blob a collection deleted says nothing was recorded and how to avoid it", () => {
		const error = new WorkspaceSnapshotError("blobs-collected", "3f2a9c");
		assert.equal(
			error.message,
			"Worktree snapshot not recorded: snapshot collection deleted its blob 3f2a9c before the snapshot was recorded " +
				"(blobs-collected). A collection with a short grace window ran while the snapshot was being recorded, so " +
				"nothing was recorded rather than a snapshot that cannot be restored. Pass a longer `--grace` window to " +
				"`atomic snapshots cleanup` if this repeats.",
		);
	});
});
