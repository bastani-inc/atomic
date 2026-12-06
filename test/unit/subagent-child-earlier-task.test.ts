/**
 * A resumed subagent runs as a new task, and its child record keeps only the latest task id; the chat of the earlier
 * task still continues the child. These ask which child an earlier task belongs to (#7120 indexes the answers per
 * read of the session's child records).
 */

import assert from "node:assert/strict";
import { SessionManager } from "@bastani/atomic";
import { test, vi } from "vitest";
import {
	SUBAGENT_CHILD_RECORD_TYPE,
	type SubagentChildRecord,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.ts";
import { subagentChildOfTask } from "../../packages/subagents/src/runs/foreground/subagent-run-control.ts";

async function resumedChild() {
	const manager = SessionManager.inMemory("/project");
	const record = (taskId: string): SubagentChildRecord => ({
		version: 1,
		childId: "run-1:0",
		runId: "run-1",
		index: 0,
		agent: "worker",
		state: "running",
		cwd: "/project",
		owner: { kind: "session", sessionId: manager.getSessionId() },
		taskId,
	});
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record("task-1"));
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record("task-2"));
	const ctx = { sessionManager: manager } as unknown as Parameters<typeof subagentChildOfTask>[0];
	return { ctx, reads: vi.spyOn(manager, "getEntries") };
}

test("the earlier task of a resumed child still finds the child, as its latest task does", async () => {
	const { ctx } = await resumedChild();
	assert.deepEqual(subagentChildOfTask(ctx, "task-2"), { childId: "run-1:0" });
	assert.deepEqual(subagentChildOfTask(ctx, "task-1"), { childId: "run-1:0" });
	assert.equal(subagentChildOfTask(ctx, "task-3"), undefined, "a task no record names is no child's");
});

test("asking again about an earlier task, or one no record names, reads the session's entries no more", async () => {
	const { ctx, reads } = await resumedChild();
	assert.deepEqual(subagentChildOfTask(ctx, "task-1"), { childId: "run-1:0" });
	assert.equal(subagentChildOfTask(ctx, "task-3"), undefined);
	const read = reads.mock.calls.length;
	for (let frame = 0; frame < 50; frame++) {
		assert.deepEqual(subagentChildOfTask(ctx, "task-1"), { childId: "run-1:0" });
		assert.equal(subagentChildOfTask(ctx, "task-3"), undefined);
	}
	assert.equal(reads.mock.calls.length, read);
});
