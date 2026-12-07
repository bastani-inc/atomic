import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { stopAllBackgroundWork } from "../../packages/coding-agent/src/core/tasks/stop-all.js";

describe("stopping every background task of a session", () => {
	test("a session that never started a task owner stops nothing and reports no failure", async () => {
		assert.deepEqual(await stopAllBackgroundWork({}), { agents: 0, shells: 0, failures: [] });
	});
});
