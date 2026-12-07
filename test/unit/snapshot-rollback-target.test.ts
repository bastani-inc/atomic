import assert from "node:assert/strict";
import { isSnapshotError, rollbackSnapshot } from "@bastani/atomic";
import { test } from "vitest";

/** Targets an untyped caller (RPC, JavaScript) can send: none names exactly one well-typed generation. */
const MALFORMED_TARGETS: readonly Record<string, unknown>[] = [
	{},
	{ generation: 1, snapshotId: "snap-1" },
	{ generation: null },
	{ generation: -1 },
	{ generation: 1.5 },
	{ generation: "1" },
	{ snapshotId: "" },
	{ snapshotId: 7 },
	{ snapshotId: null },
];

test("a rollback names exactly one well-typed generation or snapshotId, and refuses anything else before it runs", async () => {
	for (const target of MALFORMED_TARGETS) {
		await assert.rejects(
			rollbackSnapshot({ cwd: "/nonexistent/atomic-rollback-target", ...target } as never),
			(error: unknown) =>
				isSnapshotError(error) &&
				error.code === "invalid-setting" &&
				/exactly one of `generation` \(a whole number of 0 or more\) or `snapshotId` \(a non-empty string\)/.test(
					error.message,
				),
			JSON.stringify(target),
		);
	}
});
