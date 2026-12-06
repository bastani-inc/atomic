import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "vitest";
import type * as C from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { OwnerTaskStore } from "../../packages/coding-agent/src/core/tasks/owner-store.js";
import { type FakeRunnerContext, TaskSupervisor } from "../../packages/coding-agent/src/core/tasks/supervisor.js";
import { sleep } from "../helpers/runtime.js";

function value<T, E>(result: C.Result<T, E>): T {
	assert.equal(result.ok, true, result.ok ? undefined : JSON.stringify(result.error));
	if (!result.ok) throw new Error("refused");
	return result.value;
}

/** More than the native task journal holds: the journal drops it, and every earlier event of its owner. */
const PAST_THE_JOURNAL = 2 * 1024 * 1024;

test("a task store that reads its owner's tasks again from a snapshot marks the activity it may have missed (#7111)", async () => {
	const scope: C.OwnerScope = { kind: "session", sessionId: randomUUID() };
	const supervisor = new TaskSupervisor();
	const contexts: FakeRunnerContext[] = [];
	const finishers: (() => void)[] = [];
	const host = supervisor.bindHostSession({
		scope,
		authorizeLaunch() {},
		createRunner(context) {
			contexts.push(context);
			const finish = Promise.withResolvers<void>();
			finishers.push(finish.resolve);
			return {
				result: finish.promise.then(() => ({ kind: "failed" as const, code: "Done", message: "done" })),
				cleanup: finish.promise.then(() => ({ kind: "reaped" as const })),
			};
		},
	});
	const owner = value(supervisor.openTaskOwner(host, scope));
	const store = new OwnerTaskStore(supervisor, owner);
	value(store.connect());
	const start = async () =>
		value(
			await supervisor.startAgentTask(
				owner,
				{ kind: "agent", agent: "worker", task: "work" },
				randomUUID() as C.OperationId,
			),
		);
	try {
		await start();
		await start();
		for (let waited = 0; contexts.length < 2 && waited < 2_000; waited += 10) await sleep(10);
		const running = contexts[0]!.ref.taskId as C.TaskId;
		const settled = contexts[1]!.ref.taskId as C.TaskId;
		const report = (reportId: string, text: string) =>
			value(contexts[0]!.reportActivity({ reportId, change: { kind: "action", tool: "bash", text } }));
		report("first", "first step");
		finishers[1]?.();
		for (let waited = 0; waited < 2_000; waited += 10) {
			store.drain();
			if (store.getTask(settled)?.execution.kind === "settled") break;
			await sleep(10);
		}
		assert.equal(store.getTask(settled)?.execution.kind, "settled");
		assert.equal(store.recentActivity(running).length, 1, "the store holds the first report");
		assert.equal(store.activityOmitted(running), false);
		// Reports the journal cannot hold: the store's next drain reads the owner's tasks from a snapshot, which holds
		// no activity reports.
		report("big", "x".repeat(PAST_THE_JOURNAL));
		report("lost", "lost step");
		store.drain();
		assert.equal(store.activityOmitted(running), true, "the running task's panel says activity is missing");
		assert.equal(store.activityOmitted(settled), false, "a task settled before the gap lost nothing");
	} finally {
		store.dispose();
		for (const finish of finishers) finish();
	}
});
