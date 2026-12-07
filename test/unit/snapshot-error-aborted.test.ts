/**
 * A snapshot operation stopped through its abort signal reports itself as stopped, and as something to run again.
 */
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { toSnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

describe("a snapshot operation stopped before it finished", () => {
	test("is reported as aborted, can be run again, and says so", () => {
		const stopped = new Error("This operation was aborted");
		stopped.name = "AbortError";

		const converted = toSnapshotError(stopped);
		assert.equal(converted.code, "aborted");
		assert.equal(converted.retryable, true);
		assert.equal(converted.message, "The snapshot operation was stopped before it finished.");
		assert.equal(converted.cause, stopped);
	});
});
