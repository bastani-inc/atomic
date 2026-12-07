import assert from "node:assert/strict";
import { isSnapshotError, rollbackSnapshot } from "@bastani/atomic";
import { test } from "vitest";

test("a rollback names exactly one of generation or snapshotId, and refuses both or neither before anything else", async () => {
	for (const target of [{}, { generation: 1, snapshotId: "snap-1" }]) {
		await assert.rejects(
			rollbackSnapshot({ cwd: "/nonexistent/atomic-rollback-target", ...target }),
			(error: unknown) =>
				isSnapshotError(error) &&
				error.code === "invalid-setting" &&
				/exactly one of `generation` or `snapshotId`/.test(error.message),
			JSON.stringify(target),
		);
	}
});
