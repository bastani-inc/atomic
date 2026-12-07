import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "vitest";
import type * as C from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { type FakeRunnerContext, TaskSupervisor } from "../../packages/coding-agent/src/core/tasks/supervisor.js";
import { sleep } from "../helpers/runtime.js";
import { until, value } from "./task-subscription-hosts.js";

test("a reader of a subscription's events gets every event of one drain, however many it carries (#7111)", async () => {
	const scope: C.OwnerScope = { kind: "session", sessionId: randomUUID() };
	const supervisor = new TaskSupervisor();
	const running = Promise.withResolvers<FakeRunnerContext>();
	const finish = Promise.withResolvers<void>();
	const host = supervisor.bindHostSession({
		scope,
		authorizeLaunch() {},
		createRunner(context) {
			running.resolve(context);
			return {
				result: finish.promise.then(() => ({ kind: "failed" as const, code: "Done", message: "done" })),
				cleanup: finish.promise.then(() => ({ kind: "reaped" as const })),
			};
		},
	});
	const owner = value(supervisor.openTaskOwner(host, scope));
	value(
		await supervisor.startAgentTask(
			owner,
			{ kind: "agent", agent: "worker", task: "work" },
			randomUUID() as C.OperationId,
		),
	);
	const context = await running.promise;
	const watched = value(supervisor.watchOwnerTasks(owner));
	const read: string[] = [];
	let ended = false;
	const reading = (async () => {
		for await (const event of watched.events)
			if (event.payload.kind === "task-activity") read.push(event.payload.activity.reportId);
		ended = true;
	})();
	try {
		// More reports than a subscription keeps for a reader that does not read, all taken by one drain: an owner
		// that evicts many finished tasks at once makes such a drain.
		const reports = 400;
		for (let index = 0; index < reports; index++)
			value(
				context.reportActivity({
					reportId: `report-${index}`,
					change: { kind: "action", tool: "bash", text: `step ${index}` },
				}),
			);
		watched.drain();
		for (let waited = 0; waited < 2_000 && read.length < reports && !ended; waited += 10) await sleep(10);
		assert.equal(ended, false, "the reader's events did not end at a reset");
		assert.equal(read.length, reports);
	} finally {
		watched.dispose();
		finish.resolve();
		await reading;
	}
});

test("a reader that stops reading keeps at most two drains' events: it is reset when a drain's events stay unread past the next (#7111)", async () => {
	const scope: C.OwnerScope = { kind: "session", sessionId: randomUUID() };
	const supervisor = new TaskSupervisor();
	const running = Promise.withResolvers<FakeRunnerContext>();
	const finish = Promise.withResolvers<void>();
	const host = supervisor.bindHostSession({
		scope,
		authorizeLaunch() {},
		createRunner(context) {
			running.resolve(context);
			return {
				result: finish.promise.then(() => ({ kind: "failed" as const, code: "Done", message: "done" })),
				cleanup: finish.promise.then(() => ({ kind: "reaped" as const })),
			};
		},
	});
	const owner = value(supervisor.openTaskOwner(host, scope));
	value(
		await supervisor.startAgentTask(
			owner,
			{ kind: "agent", agent: "worker", task: "work" },
			randomUUID() as C.OperationId,
		),
	);
	const context = await running.promise;
	const watched = value(supervisor.watchOwnerTasks(owner));
	let report = 0;
	/** A drain that takes three new activity reports. */
	const drainThree = () => {
		for (let index = 0; index < 3; index++)
			value(
				context.reportActivity({
					reportId: `r-${report++}`,
					change: { kind: "action", tool: "bash", text: "step" },
				}),
			);
		watched.drain();
	};
	try {
		watched.drain();
		const reader = watched.events[Symbol.asyncIterator]();
		drainThree();
		drainThree();
		// The first drain's events are still there after the second: the reader takes one of them.
		const first = await reader.next();
		assert.equal(first.done, false);
		assert.equal(
			first.done === false && first.value.payload.kind === "task-activity" && first.value.payload.activity.reportId,
			"r-0",
		);
		// A third drain finds two of the first drain's events still unread: the reader is reset rather than keep them.
		drainThree();
		assert.deepEqual(await reader.next(), { done: true, value: undefined });
	} finally {
		watched.dispose();
		finish.resolve();
	}
});

test("a settlement the host could not be told about yet is told at the owner's next drain, not a second later", async () => {
	const scope: C.OwnerScope = { kind: "session", sessionId: randomUUID() };
	const supervisor = new TaskSupervisor();
	const settled: string[] = [];
	const running: FakeRunnerContext[] = [];
	const finishes: Array<() => void> = [];
	const binding: Parameters<TaskSupervisor["bindHostSession"]>[0] = {
		scope,
		authorizeLaunch() {},
		createRunner(context) {
			running.push(context);
			const result = Promise.withResolvers<C.TaskResult>();
			finishes.push(() => result.resolve({ kind: "failed", code: "Done", message: "done" }));
			return { result: result.promise, cleanup: result.promise.then((): C.Cleanup => ({ kind: "reaped" })) };
		},
	};
	const host = supervisor.bindHostSession(binding);
	const owner = value(supervisor.openTaskOwner(host, scope));
	const start = async (task: string) =>
		value(
			await supervisor.startAgentTask(
				owner,
				{ kind: "agent", agent: "worker", task },
				randomUUID() as C.OperationId,
			),
		);
	const first = await start("first");
	await start("second");
	await until(() => running.length === 2);
	// The first task settles while the host has no settlement callback yet.
	finishes[0]!();
	await until(() => value(supervisor.lookupTask(owner, supervisor.taskReference(first).taskId)) !== undefined);
	await until(() => {
		supervisor.reportSettledTasks(owner);
		return supervisor.taskRecords(owner).some((task) => task.execution.kind === "settled");
	});
	binding.onTaskSettled = (ref) => settled.push(ref.taskId);
	// An event of the other task drains the owner well within a second of the last full look.
	value(running[1]!.reportActivity({ reportId: "other", change: { kind: "action", tool: "bash", text: "other" } }));
	supervisor.reportSettledTasks(owner);
	assert.deepEqual(settled, [supervisor.taskReference(first).taskId]);
	finishes[1]!();
});
