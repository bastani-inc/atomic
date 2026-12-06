import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { validateImageManifest } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";

describe("strict manifest schema", () => {
	test("rejects unexpected top-level fields on stored manifests", () => {
		assert.throws(
			() =>
				validateImageManifest(
					{
						version: 4,
						snapshotId: "snap-strict-1",
						padding: "x",
					} as never,
					"snap-strict-1",
				),
			(err: unknown) => err instanceof SnapshotError && err.code === "corrupt" && /padding/.test(err.message),
		);
	});
});
