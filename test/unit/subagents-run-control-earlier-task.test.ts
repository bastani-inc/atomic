import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import type { TaskId } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import {
	SUBAGENT_CHILD_RECORD_TYPE,
	type SubagentChildRecord,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import { subagentChildOfTask } from "../../packages/subagents/src/runs/foreground/subagent-run-control.js";
import { takeStoppedQueuedSubagentChild } from "../../packages/subagents/src/runs/foreground/task-execution.js";
import { createExecutionScheduler } from "../../packages/subagents/src/runs/shared/parallel-utils.js";
import {
	extractRunningTaskId,
	type Harness,
	harness,
	LAUNCH_QUIT_RESUME_TIMEOUT_MS,
	resumedTaskId,
	runCleanups,
	settled,
	taskExecutionKind,
	text,
} from "./subagents-run-control-helpers.js";

afterEach(runCleanups);

/** A child paused as its first task and resumed as a second one, which is still running. */
async function resumedOnce(h: Harness, runId: string) {
	const { record, taskId: firstTask } = await h.launch(runId);
	await h.call({ action: "pause", id: record.childId });
	await settled(h, firstTask);
	await h.waitForLatest(record.childId, (latest) => latest.terminalStatus === "paused");
	h.resumedRunsWait = true;
	const secondTask = resumedTaskId(await h.call({ action: "resume", id: record.childId }));
	await h.waitForLatest(record.childId, (latest) => latest.taskId === secondTask);
	return { childId: record.childId, firstTask, secondTask };
}

test(
	"resume by a child's earlier task ID refuses a duplicate and names the task it runs as now (#7374)",
	async () => {
		const h = harness();
		const { record, taskId: firstTask } = await h.launch("earlier-resume");
		const paused = await h.call({ action: "pause", id: firstTask });
		assert.notEqual(paused.isError, true, text(paused));
		await h.waitForLatest(record.childId, (latest) => latest.terminalStatus === "paused");
		h.resumedRunsWait = true;
		const secondTask = resumedTaskId(
			await h.call({ action: "resume", id: firstTask, message: "Continue waiting on the sleep command." }),
		);
		assert.notEqual(secondTask, firstTask);
		await h.waitForLatest(record.childId, (latest) => latest.taskId === secondTask);

		const again = await h.call({ action: "resume", id: firstTask, message: "This should not start a duplicate." });
		assert.equal(again.isError, true, text(again));
		assert.equal(extractRunningTaskId(text(again)), secondTask, text(again));
		assert.match(text(again), new RegExp(`already running as task ${secondTask}; pause or quit it first`));
		assert.equal(
			h.runs.filter((run) => run.task.includes("This should not start a duplicate.")).length,
			0,
			"no run took the refused resume's message",
		);
	},
	LAUNCH_QUIT_RESUME_TIMEOUT_MS,
);

for (const action of ["pause", "quit"] as const)
	test(
		`${action} by a child's earlier task ID stops the task it runs as now (#7374)`,
		async () => {
			const h = harness();
			const { childId, firstTask, secondTask } = await resumedOnce(h, `earlier-${action}`);

			const stopped = await h.call({ action, id: firstTask });
			assert.notEqual(stopped.isError, true, text(stopped));
			assert.deepEqual(
				stopped.details.runControl?.children.map((child) => [child.childId, child.taskId, child.state]),
				[[childId, secondTask, action === "pause" ? "paused" : "quit"]],
			);
			const observed = await h.host.waitForTask(secondTask as TaskId);
			assert.ok(observed.ok && observed.value.kind === "settled", "the current task stopped");
			assert.equal("cause" in observed.value.result ? observed.value.result.cause : "", action);
			const latest = await h.waitForLatest(
				childId,
				(candidate) => candidate.taskId === secondTask && candidate.state === "terminal",
			);
			assert.equal(latest.terminalStatus, action === "pause" ? "paused" : "quit");
		},
		LAUNCH_QUIT_RESUME_TIMEOUT_MS,
	);

test(
	"wait by a child's earlier task ID still reports that task's own result, not the task the child runs as now (#7374)",
	async () => {
		const h = harness();
		const { firstTask, secondTask } = await resumedOnce(h, "earlier-wait");

		const waited = await h.call({ action: "wait", id: firstTask, budgetMs: 0 });
		assert.notEqual(waited.isError, true, text(waited));
		const response = waited.details.taskResponse;
		const observation = response?.kind === "admitted" ? response.observation : undefined;
		assert.equal(observation?.taskId, firstTask);
		assert.equal(observation?.kind, "settled");
		assert.ok(observation?.kind === "settled" && "cause" in observation.result);
		assert.equal(observation.result.cause, "pause");
		// The newer task is named only by the line that points to it, never as this wait's result (#7375).
		assert.deepEqual(
			text(waited)
				.split("\n")
				.filter((line) => line.includes(secondTask)),
			[`Child earlier-wait:0 now runs as ${secondTask} (running); this result is from ${firstTask} only.`],
		);
		assert.notEqual(taskExecutionKind(h, secondTask), "settled", "the current task is untouched");
	},
	LAUNCH_QUIT_RESUME_TIMEOUT_MS,
);

/** A child's records from an earlier Atomic process, which ran it as `taskIds` in turn and saw each end as `status`. */
async function childOfEarlierProcess(
	h: Harness,
	childId: string,
	taskIds: string[],
	status: string,
	ownerSessionId = h.sessionManager.getSessionId(),
) {
	for (const taskId of taskIds) {
		const record: SubagentChildRecord = {
			version: 1,
			childId,
			runId: childId.split(":")[0]!,
			index: 0,
			agent: "worker",
			state: "terminal",
			terminalStatus: status,
			cwd: h.cwd,
			owner: { kind: "session", sessionId: ownerSessionId },
			taskId,
		};
		await h.sessionManager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record);
	}
}

/** A paused child's records from an earlier Atomic process, which ran it as `taskIds` in turn. */
function pausedChildOfEarlierProcess(h: Harness, childId: string, taskIds: string[], ownerSessionId?: string) {
	return childOfEarlierProcess(h, childId, taskIds, "paused", ownerSessionId);
}

test("run control refuses an earlier task ID that two children ran as, and names both (#7374)", async () => {
	const h = harness();
	// Task numbers restart in each process: two children of one session ran as task-1-0-5 in different processes.
	await pausedChildOfEarlierProcess(h, "first:0", ["task-1-0-5", "task-1-0-7"]);
	await pausedChildOfEarlierProcess(h, "second:0", ["task-1-0-5", "task-1-0-8"]);

	for (const action of ["resume", "pause", "quit"] as const) {
		const result = await h.call({ action, id: "task-1-0-5" });
		assert.equal(result.isError, true, `${action}: ${text(result)}`);
		assert.equal(
			text(result),
			"2 children ran as task task-1-0-5; target one by its child id: first:0, second:0.",
			action,
		);
	}
	assert.equal(h.runs.length, 0, "no child ran");
	assert.equal(h.latest("first:0")?.terminalStatus, "paused");
	assert.equal(h.latest("second:0")?.terminalStatus, "paused");
	// The earlier task's chat continues the first child the refusal lists.
	assert.equal(subagentChildOfTask(h.ctx, "task-1-0-5")?.childId, "first:0");

	const quit = await h.call({ action: "quit", id: "task-1-0-7" });
	assert.notEqual(quit.isError, true, text(quit));
	assert.deepEqual(
		quit.details.runControl?.children.map((child) => [child.childId, child.taskId, child.state]),
		[["first:0", "task-1-0-7", "quit"]],
	);
});

test("run control refuses a task ID that two children's saved records name as their latest task, and names both (#7374)", async () => {
	const h = harness();
	// Task numbers restart in each process: each child was paused as task-1-0-5 in a different process.
	await pausedChildOfEarlierProcess(h, "first:0", ["task-1-0-2", "task-1-0-5"]);
	await pausedChildOfEarlierProcess(h, "second:0", ["task-1-0-5"]);

	for (const action of ["resume", "pause", "quit"] as const) {
		const result = await h.call({ action, id: "task-1-0-5" });
		assert.equal(result.isError, true, `${action}: ${text(result)}`);
		assert.equal(
			text(result),
			"2 children ran as task task-1-0-5; target one by its child id: first:0, second:0.",
			action,
		);
	}
	assert.equal(h.runs.length, 0, "no child ran");
	assert.equal(h.latest("first:0")?.terminalStatus, "paused");
	assert.equal(h.latest("second:0")?.terminalStatus, "paused");
});

test(
	"pause refuses a task ID two saved records name while a resumed child's new record is still unsaved, as status does (#7374)",
	async () => {
		const h = harness();
		const { record, taskId: firstTask } = await h.launch("unsaved-resume");
		await h.call({ action: "pause", id: record.childId });
		await settled(h, firstTask);
		await h.waitForLatest(record.childId, (latest) => latest.terminalStatus === "paused");
		// Before a restart, another child last ran as the number this child had before its resume.
		await childOfEarlierProcess(h, "before:0", ["task-9-9-1", firstTask], "ok");
		// This child's records of its next task wait, as a save queued behind others does.
		const saves = Promise.withResolvers<void>();
		const append = h.sessionManager.appendCustomEntry.bind(h.sessionManager);
		h.sessionManager.appendCustomEntry = (async (type: string, data?: unknown) => {
			const child = data as SubagentChildRecord | undefined;
			if (type === SUBAGENT_CHILD_RECORD_TYPE && child?.childId === record.childId && child.taskId !== firstTask)
				await saves.promise;
			return append(type, data);
		}) as typeof h.sessionManager.appendCustomEntry;
		try {
			h.resumedRunsWait = true;
			const secondTask = resumedTaskId(await h.call({ action: "resume", id: record.childId }));
			assert.equal(h.latest(record.childId)?.taskId, firstTask, "its new record is not saved yet");

			const paused = await h.call({ action: "pause", id: firstTask });
			assert.equal(paused.isError, true, text(paused));
			assert.equal(
				text(paused),
				`2 children ran as task ${firstTask}; target one by its child id: ${record.childId}, before:0.`,
			);
			assert.notEqual(taskExecutionKind(h, secondTask), "settled", "its running task keeps running");
			assert.equal(h.latest("before:0")?.terminalStatus, "ok");
		} finally {
			saves.resolve();
		}
	},
	LAUNCH_QUIT_RESUME_TIMEOUT_MS,
);

test("run control by an earlier task ID never reaches a child another session launched (#7374)", async () => {
	const h = harness();
	// A fork copies its original session's child records; those children stay the original's.
	await pausedChildOfEarlierProcess(h, "original:0", ["task-1-0-3", "task-1-0-4"], "original-session");

	for (const action of ["resume", "pause", "quit"] as const) {
		const result = await h.call({ action, id: "task-1-0-3" });
		assert.equal(result.isError, true, `${action}: ${text(result)}`);
		assert.match(text(result), /^Unknown subagent 'task-1-0-3': this session launched no such child\.$/, action);
	}
	assert.equal(h.runs.length, 0, "no child ran");
});

test("a task ID that is one child's current task reaches that child, though another child ran as it before a restart (#7374)", async () => {
	const h = harness();
	await pausedChildOfEarlierProcess(h, "before:0", ["task-1-0-2", "task-1-0-3"]);
	await pausedChildOfEarlierProcess(h, "after:0", ["task-1-0-2"]);

	const quit = await h.call({ action: "quit", id: "task-1-0-2" });
	assert.notEqual(quit.isError, true, text(quit));
	assert.deepEqual(
		quit.details.runControl?.children.map((child) => [child.childId, child.taskId, child.state]),
		[["after:0", "task-1-0-2", "quit"]],
	);
	assert.equal(h.latest("before:0")?.terminalStatus, "paused");
});

for (const action of ["pause", "quit"] as const)
	test(
		`${action} leaves alone a live task that only shares its number with a child's task from before a restart (#7374)`,
		async () => {
			const h = harness();
			const { record: live, taskId: liveTask } = await h.launch(`reused-${action}`);
			// Before a restart, another child ran as task-9-9-1 and then as the number the live child has now.
			await childOfEarlierProcess(h, "before:0", ["task-9-9-1", liveTask], "ok");

			for (const id of ["task-9-9-1", "before:0"]) {
				const result = await h.call({ action, id });
				assert.equal(result.isError, true, `${id}: ${text(result)}`);
				assert.match(text(result), /\(before:0\) is not running \(ok\); there is nothing to /, id);
				assert.notEqual(taskExecutionKind(h, liveTask), "settled", `${action} ${id} left the live task running`);
			}
			const all = await h.call({ action, all: true });
			assert.notEqual(all.isError, true, text(all));
			assert.deepEqual(
				all.details.runControl?.children.map((child) => [child.childId, child.taskId]),
				[[live.childId, liveTask]],
			);
		},
		LAUNCH_QUIT_RESUME_TIMEOUT_MS,
	);

test(
	"pause by a task ID a live child runs as reaches it before an older record that carries the same number (#7374)",
	async () => {
		const h = harness();
		// A child of an earlier process, saved before the live child launched, last ran as the number it has now.
		await childOfEarlierProcess(h, "before:0", ["task-9-9-1"], "ok");
		const { record: live, taskId: liveTask } = await h.launch("reused-live");
		await childOfEarlierProcess(h, "before:0", [liveTask], "ok");

		const paused = await h.call({ action: "pause", id: liveTask });
		assert.notEqual(paused.isError, true, text(paused));
		assert.deepEqual(
			paused.details.runControl?.children.map((child) => [child.childId, child.taskId, child.state]),
			[[live.childId, liveTask, "paused"]],
		);
		assert.equal(h.latest("before:0")?.terminalStatus, "ok");
	},
	LAUNCH_QUIT_RESUME_TIMEOUT_MS,
);

test(
	"resume never starts another child's paused queued launch that has the number a child's earlier record carries (#7374)",
	async () => {
		const h = harness();
		const schedule = createExecutionScheduler(1);
		await h.admit("slot-holder", schedule);
		const queuedTask = await h.admit("queued", schedule);
		await h.waitForLatest("slot-holder:0", (candidate) => candidate.launchLeafId !== undefined);
		const paused = await h.call({ action: "pause", id: "queued:0" });
		assert.notEqual(paused.isError, true, text(paused));
		// A child of an earlier process last ran as the number the paused queued launch has now.
		await childOfEarlierProcess(h, "before:0", ["task-9-9-1", queuedTask], "ok");

		await h.call({ action: "resume", id: "task-9-9-1", message: "go on" });
		assert.deepEqual(
			h.runs.filter((run) => run.options.runId === "queued"),
			[],
			"the paused queued launch did not start",
		);
		assert.ok(takeStoppedQueuedSubagentChild(queuedTask, "queued:0"), "it still starts when its own child resumes");
	},
	LAUNCH_QUIT_RESUME_TIMEOUT_MS,
);
