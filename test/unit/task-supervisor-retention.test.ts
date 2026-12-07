import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import * as native from "@bastani/atomic-natives";
import { test, vi } from "vitest";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import type * as C from "../../packages/coding-agent/src/core/tasks/contracts.js";
import {
	FINISHED_TASK_RETENTION,
	isTaskEvictedError,
	TaskEvictedError,
} from "../../packages/coding-agent/src/core/tasks/eviction-error.js";
import {
	OwnerTaskStore,
	TASK_ACTIVITY_BYTES,
	TASK_ACTIVITY_LIMIT,
} from "../../packages/coding-agent/src/core/tasks/owner-store.js";
import {
	type FakeRunnerContext,
	type TaskLease,
	TaskSupervisor,
} from "../../packages/coding-agent/src/core/tasks/supervisor.js";
import { ownerTaskViewSource } from "../../packages/coding-agent/src/core/tasks/task-view-source.js";
import { lookupOwnedTask } from "../../packages/coding-agent/src/core/tools/bash-pty-native.js";
import { TaskToolError } from "../../packages/coding-agent/src/core/tools/shell-task-status.js";
import { shellGate } from "../../packages/coding-agent/test/helpers/shell-gate.js";
import { sleep } from "../helpers/runtime.js";

/** Thousands of finished tasks, many times the retention, so a missing bound cannot pass. */
const FINISHED_TASKS = 5_000;
const CHECKPOINT_EVERY = 250;
const CONVERGE_TIMEOUT_MS = 10_000;
/** Longer than the supervisor's 25 ms reconcile poll, so its own watcher drains at least once meanwhile. */
const OWNER_POLL_PASS_MS = 50;
const agentIntent = { kind: "agent" as const, agent: "worker", task: "work" };
const failed = { kind: "failed" as const, code: "Done", message: "done" };
/** An agent task whose runner the test reports for and releases. */
const HELD = "held";
/** Finished tasks an owner keeps however many of them its host holds for completion notices never delivered. */
const FINISHED_TASK_HOLD_LIMIT = 1_024;
/** Finished shell commands of a session that closes, each with an output file while its record is kept. */
const CLOSED_SESSION_COMMANDS = 24;

type NativeResult<T> = { ok: true; value: T } | { ok: false; error: native.TaskFailure };
function ok<T>(result: NativeResult<T>): T {
	assert.equal(result.ok, true, result.ok ? undefined : JSON.stringify(result.error));
	if (!result.ok) throw new Error("refused");
	return result.value;
}
function value<T, E>(result: C.Result<T, E>): T {
	assert.equal(result.ok, true, result.ok ? undefined : JSON.stringify(result.error));
	if (!result.ok) throw new Error("refused");
	return result.value;
}
function refusal<T, E>(result: C.Result<T, E>): E {
	assert.equal(result.ok, false, "expected a refusal");
	if (result.ok) throw new Error("accepted");
	return result.error;
}

function nativeOwner() {
	const actor = new native.TaskSupervisor();
	const scope: native.OwnerScope = { kind: "session", sessionId: randomUUID() };
	const owner = ok(actor.openTaskOwner(actor.bindHostSession(scope), scope));
	return { actor, owner };
}
function finishNative(actor: native.TaskSupervisor, owner: native.OwnerLease, operation: string): string {
	const task = ok(actor.startAgentTask(owner, agentIntent, operation));
	const runner = ok(actor.claimTaskRunner(task));
	ok(actor.reportRunnerOutcome(runner, failed));
	ok(actor.acknowledgeTaskCleanup(runner, { kind: "reaped" }));
	return ok(actor.taskReference(task)).taskId;
}
function snapshotOf(actor: native.TaskSupervisor, owner: native.OwnerLease): native.OwnerSnapshot {
	const watch = ok(actor.watchOwnerTasks(owner, () => {}));
	actor.disposeSubscription(watch.lease);
	return watch.snapshot;
}
function lookupCode(actor: native.TaskSupervisor, owner: native.OwnerLease, taskId: string): string | undefined {
	const found = actor.lookupTask(owner, taskId);
	return found.ok ? undefined : found.error.code;
}

test("an owner keeps at most 256 finished task records however many of its tasks finish (#4385)", () => {
	const { actor, owner } = nativeOwner();
	const live = ok(actor.startAgentTask(owner, agentIntent, "live"));
	ok(actor.claimTaskRunner(live));
	const liveId = ok(actor.taskReference(live)).taskId;
	const finished: string[] = [];
	for (let index = 0; index < FINISHED_TASKS; index++) {
		finished.push(finishNative(actor, owner, `finished-${index}`));
		if ((index + 1) % CHECKPOINT_EVERY === 0)
			assert.equal(snapshotOf(actor, owner).tasks.length, Math.min(index + 1, FINISHED_TASK_RETENTION) + 1);
	}
	const tasks = snapshotOf(actor, owner).tasks;
	assert.deepEqual(
		tasks.map((task) => task.ref.taskId),
		[liveId, ...finished.slice(-FINISHED_TASK_RETENTION)],
	);
	assert.equal(tasks[0]?.execution.kind, "running", "the running task is untouched");
	const oldestKept = finished.length - FINISHED_TASK_RETENTION;
	assert.equal(lookupCode(actor, owner, finished[0] as string), "TaskEvicted");
	assert.equal(lookupCode(actor, owner, finished[oldestKept - 1] as string), "TaskEvicted");
	assert.equal(lookupCode(actor, owner, finished[oldestKept] as string), undefined);
	const [prefix] = liveId.split(/-\d+$/u);
	assert.equal(lookupCode(actor, owner, `${prefix}-${FINISHED_TASKS + 1}`), "UnknownTask");
});

test("a watcher draining after every finish receives each eviction once, without a reset (#4385)", () => {
	const { actor, owner } = nativeOwner();
	const watch = ok(actor.watchOwnerTasks(owner, () => {}));
	const total = FINISHED_TASK_RETENTION * 4;
	const finished: string[] = [];
	const evicted: string[] = [];
	for (let index = 0; index < total; index++) {
		finished.push(finishNative(actor, owner, `finished-${index}`));
		const drained = ok(actor.drainOwnerTasks(watch.lease));
		assert.equal(drained.reset, false);
		for (const event of drained.events)
			if (event.payload.kind === "task-evicted") evicted.push(event.payload.ref.taskId);
		if ((index + 1) % CHECKPOINT_EVERY === 0)
			assert.equal(snapshotOf(actor, owner).tasks.length, Math.min(index + 1, FINISHED_TASK_RETENTION));
	}
	for (const event of ok(actor.drainOwnerTasks(watch.lease)).events)
		if (event.payload.kind === "task-evicted") evicted.push(event.payload.ref.taskId);
	assert.deepEqual(evicted, finished.slice(0, total - FINISHED_TASK_RETENTION));
	actor.disposeSubscription(watch.lease);
});

type Harness = Awaited<ReturnType<typeof harness>>;
async function harness(options: { dispatch: boolean }) {
	const supervisor = new TaskSupervisor();
	const scope: C.OwnerScope = { kind: "session", sessionId: randomUUID() };
	const notices: string[] = [];
	const held: Array<{ context: FakeRunnerContext; release: () => void }> = [];
	const host = supervisor.bindHostSession({
		scope,
		authorizeLaunch() {},
		onTaskSettled(ref) {
			notices.push(ref.taskId);
		},
		createRunner: (context, intent) => {
			if (intent.task !== HELD)
				return { result: Promise.resolve(failed), cleanup: Promise.resolve({ kind: "reaped" }) };
			const result = Promise.withResolvers<C.TaskResult>();
			const cleanup = Promise.withResolvers<C.Cleanup>();
			const release = () => {
				result.resolve(failed);
				cleanup.resolve({ kind: "reaped" });
			};
			context.signal.addEventListener("abort", release, { once: true });
			held.push({ context, release });
			return { result: result.promise, cleanup: cleanup.promise };
		},
	});
	const owner = value(supervisor.openTaskOwner(host, scope));
	const store = new OwnerTaskStore(supervisor, owner);
	value(store.connect());
	const queue = options.dispatch ? undefined : () => {};
	const start = async (operation: string, heartbeatMs?: number, task = agentIntent.task) =>
		value(
			await supervisor.startAgentTask(
				owner,
				{ ...agentIntent, task, ...(heartbeatMs === undefined ? {} : { heartbeatMs }) },
				operation as C.OperationId,
				queue,
			),
		);
	const finish = async (operation: string, heartbeatMs?: number) => {
		const task = await start(operation, heartbeatMs);
		const outcome = value(await supervisor.waitForTask(task, CONVERGE_TIMEOUT_MS));
		assert.equal(outcome.kind, "settled");
		await new Promise<void>((resolve) => setImmediate(resolve));
		return task;
	};
	/** Every watcher of the owner drains on its own poll; the bound holds once each has caught up. */
	const converge = async (expected: () => boolean) => {
		const deadline = Date.now() + CONVERGE_TIMEOUT_MS;
		while (!expected()) {
			assert.ok(Date.now() < deadline, `not converged: ${store.tasks.length} tasks, ${notices.length} notices`);
			await sleep(5);
			store.drain();
		}
	};
	const close = async () => {
		store.dispose();
		await supervisor.closeTaskOwner(owner, "session-close");
	};
	return { supervisor, owner, store, notices, held, start, finish, converge, close };
}
const idOf = (h: Harness, task: TaskLease) => h.supervisor.taskReference(task).taskId;

test("a burst of finishes beyond the retention still delivers every completion before eviction (#4385)", async () => {
	const h = await harness({ dispatch: false });
	try {
		const total = FINISHED_TASK_RETENTION * 3;
		const tasks: TaskLease[] = [];
		for (let index = 0; index < total; index++) tasks.push(await h.start(`queued-${index}`));
		for (const task of tasks) value(await h.supervisor.cancelTask(task, "user"));
		await h.converge(() => h.notices.length === total && h.store.tasks.length === FINISHED_TASK_RETENTION);
		assert.deepEqual(new Set(h.notices), new Set(tasks.map((task) => idOf(h, task))), "one notice per task");
		assert.equal(h.notices.length, total);
		const kept = tasks.slice(-FINISHED_TASK_RETENTION).map((task) => idOf(h, task));
		assert.deepEqual(
			h.store.tasks.map((task) => task.ref.taskId),
			kept,
		);
		assert.equal(h.store.settlementOrder.size, FINISHED_TASK_RETENTION);
		assert.equal(h.store.anchors.size, FINISHED_TASK_RETENTION);
		const evicted = idOf(h, tasks[0] as TaskLease);
		const expected = new TaskEvictedError({ taskId: evicted }).message;
		assert.deepEqual(refusal(h.supervisor.lookupTask(h.owner, evicted as C.TaskId)), {
			code: "TaskEvicted",
			message: expected,
		});
		assert.deepEqual(refusal(await h.supervisor.cancelTask(tasks[0] as TaskLease, "user")), {
			code: "TaskEvicted",
			message: expected,
		});
		assert.equal(refusal(await h.supervisor.waitForTask(tasks[1] as TaskLease, 0)).code, "TaskEvicted");
		assert.equal(refusal(h.supervisor.taskStdin(tasks[3] as TaskLease)).code, "TaskEvicted");
		assert.equal(refusal(await h.supervisor.waitForTaskId(h.owner, evicted as C.TaskId, 0)).code, "TaskEvicted");
		assert.equal(
			value(h.supervisor.lookupTask(h.owner, kept[0] as C.TaskId)),
			tasks[total - FINISHED_TASK_RETENTION],
		);
		assert.deepEqual(value(await h.supervisor.waitForTaskId(h.owner, kept[0] as C.TaskId, 0)), {
			kind: "settled",
			taskId: kept[0],
			result: { kind: "cancelled", cause: "user" },
		});
		assert.deepEqual(refusal(h.supervisor.lookupTask(h.owner, `${evicted}0` as C.TaskId)), {
			code: "UnknownTask",
			message: "UnknownTask",
		});
		const view = ownerTaskViewSource(h.store);
		assert.deepEqual(refusal(await view.readTaskOutput(evicted as C.TaskId, { start: "0", maximumBytes: 16 })), {
			message: expected,
		});
		assert.throws(
			() => lookupOwnedTask({ supervisor: h.supervisor, owner: h.owner }, evicted),
			(error: unknown) =>
				error instanceof TaskToolError &&
				error.code === "TaskEvicted" &&
				isTaskEvictedError(error.cause) &&
				error.cause.taskId === evicted,
		);
	} finally {
		await h.close();
	}
});

test("closing an owner tells its host of every task the close settled before trimming to the retention (#4385)", async () => {
	const h = await harness({ dispatch: false });
	const total = FINISHED_TASK_RETENTION * 2;
	const tasks: TaskLease[] = [];
	for (let index = 0; index < total; index++) tasks.push(await h.start(`closing-${index}`));
	const ids = tasks.map((task) => idOf(h, task));
	try {
		value(await h.supervisor.closeTaskOwner(h.owner, "session-close"));
		assert.equal(h.notices.length, total, "one notice per task the close cancelled");
		assert.deepEqual(new Set(h.notices), new Set(ids));
		assert.equal(h.store.snapshot?.state, "closed");
		assert.deepEqual(
			h.store.tasks.map((task) => task.ref.taskId),
			ids.slice(-FINISHED_TASK_RETENTION),
			"/tasks keeps the newest finished tasks of the closed owner",
		);
		assert.equal(refusal(h.supervisor.lookupTask(h.owner, ids[0] as C.TaskId)).code, "TaskEvicted");
	} finally {
		await h.close();
	}
});

test("/tasks drops an evicted row as its eviction arrives and keeps the newest finished tasks (#4385)", async () => {
	const h = await harness({ dispatch: true });
	try {
		for (let index = 0; index < FINISHED_TASK_RETENTION; index++) await h.finish(`fill-${index}`);
		await h.converge(() => h.store.tasks.length === FINISHED_TASK_RETENTION);
		h.store.drain();
		const oldest = h.store.tasks[0]?.ref.taskId;
		const newest = idOf(h, await h.finish("one-more"));
		await h.converge(() => !h.store.tasks.some((task) => task.ref.taskId === oldest));
		assert.equal(h.store.tasks.length, FINISHED_TASK_RETENTION);
		assert.equal(h.store.tasks.at(-1)?.ref.taskId, newest);
		assert.ok(!h.store.tasks.some((task) => task.ref.taskId === oldest), "the evicted row is gone");
		assert.ok(!h.store.settlementOrder.has(oldest as C.TaskId));
		assert.ok(!h.store.anchors.has(oldest as C.TaskId));
	} finally {
		await h.close();
	}
});

test("an operation replayed after its task was evicted starts a fresh task with its own launch settings (#4385)", async () => {
	const h = await harness({ dispatch: true });
	try {
		const first = await h.finish("replayed", 60_000);
		assert.equal(await h.start("replayed", 120_000), first, "a retained task answers its replay");
		for (let index = 0; index < FINISHED_TASK_RETENTION; index++) await h.finish(`fill-${index}`);
		await h.converge(() => !h.store.tasks.some((task) => task.ref.taskId === idOf(h, first)));
		assert.equal(refusal(h.supervisor.lookupTask(h.owner, idOf(h, first) as C.TaskId)).code, "TaskEvicted");
		await sleep(OWNER_POLL_PASS_MS);
		const replay = await h.start("replayed", 120_000);
		assert.notEqual(idOf(h, replay), idOf(h, first));
		await h.converge(() => h.store.tasks.some((task) => task.ref.taskId === idOf(h, replay)));
		assert.equal(h.store.tasks.find((task) => task.ref.taskId === idOf(h, replay))?.heartbeatMs, 120_000);
	} finally {
		await h.close();
	}
});

test("/tasks keeps a kept task's activity across updates and forgets an evicted task's (#4385)", async () => {
	const h = await harness({ dispatch: true });
	try {
		const id = idOf(h, await h.start("busy", undefined, HELD));
		await h.converge(() => h.held.length === 1);
		const runner = h.held[0] as (typeof h.held)[number];
		const reportsPerDrain = 10;
		for (let drain = 0; drain * reportsPerDrain <= TASK_ACTIVITY_LIMIT; drain++) {
			for (let index = 0; index < reportsPerDrain; index++)
				value(
					runner.context.reportActivity({
						reportId: `${drain}-${index}`,
						change: { kind: "action", tool: "bash", text: `step ${drain}.${index}` },
					}),
				);
			h.store.drain();
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		const kept = h.store.recentActivity(id as C.TaskId);
		assert.ok(kept.length > 0);
		assert.equal(h.store.activityOmitted(id as C.TaskId), true, "more reports than the preview keeps");
		runner.release();
		await h.finish("later");
		await h.converge(() => h.store.tasks.some((task) => task.ref.taskId === id && task.cleanup.kind === "reaped"));
		assert.deepEqual(h.store.recentActivity(id as C.TaskId), kept, "a kept task keeps its activity");
		for (let index = 0; index < FINISHED_TASK_RETENTION; index++) await h.finish(`fill-${index}`);
		await h.converge(() => !h.store.tasks.some((task) => task.ref.taskId === id));
		assert.deepEqual(h.store.recentActivity(id as C.TaskId), []);
		assert.equal(h.store.activityOmitted(id as C.TaskId), false);
	} finally {
		await h.close();
	}
});

test("a task's kept activity is what the size limits keep, with each report serialized once (#7133)", async () => {
	const h = await harness({ dispatch: true });
	try {
		const id = idOf(h, await h.start("busy", undefined, HELD)) as C.TaskId;
		await h.converge(() => h.held.length === 1);
		const runner = h.held[0] as (typeof h.held)[number];
		// Reports of seeded sizes, from a few bytes to over a kilobyte, so both the count and the byte limit bind.
		let seed = 7133;
		const texts = Array.from({ length: 200 }, (_, index) => {
			seed = (seed * 1103515245 + 12345) % 2 ** 31;
			return `step ${index} ${"x".repeat(seed % 1500)}`;
		});
		const stringify = vi.spyOn(JSON, "stringify");
		let serialized = 0;
		const reportsPerDrain = 10;
		try {
			for (let start = 0; start < texts.length; start += reportsPerDrain) {
				for (const [offset, text] of texts.slice(start, start + reportsPerDrain).entries())
					value(
						runner.context.reportActivity({
							reportId: `report-${start + offset}`,
							change: { kind: "action", tool: "bash", text },
						}),
					);
				stringify.mockClear();
				h.store.drain();
				await new Promise<void>((resolve) => setImmediate(resolve));
				serialized += stringify.mock.results.reduce(
					(sum, result) => sum + (typeof result.value === "string" ? result.value.length : 0),
					0,
				);
			}
		} finally {
			stringify.mockRestore();
		}
		const kept = h.store.recentActivity(id);
		// The list the limits keep: the newest reports, at most TASK_ACTIVITY_LIMIT of them and TASK_ACTIVITY_BYTES as JSON.
		const expected: typeof kept = [];
		const all = [...kept];
		assert.ok(all.length > 0);
		for (const entry of kept) expected.push(entry);
		while (expected.length > TASK_ACTIVITY_LIMIT || Buffer.byteLength(JSON.stringify(expected)) > TASK_ACTIVITY_BYTES)
			expected.shift();
		assert.deepEqual(kept, expected, "the kept list is within both limits");
		const keptTexts = kept.map((entry) => (entry.report.change as { text: string }).text);
		assert.deepEqual(keptTexts, texts.slice(-keptTexts.length), "it keeps the newest reports, in order");
		const next = texts[texts.length - keptTexts.length - 1];
		assert.ok(next !== undefined, "older reports were dropped");
		const withNext = [
			{ ...kept[0]!, report: { ...kept[0]!.report, change: { kind: "action", tool: "bash", text: next } } },
			...kept,
		];
		assert.ok(
			withNext.length > TASK_ACTIVITY_LIMIT || Buffer.byteLength(JSON.stringify(withNext)) > TASK_ACTIVITY_BYTES,
			"and keeps as many as fit",
		);
		assert.equal(h.store.activityOmitted(id), true);
		// A caller may change the entries it gets back; the store still keeps what was reported, within the limits.
		const changed = "x".repeat(4_000);
		(kept[0] as { report: unknown }).report = { reportId: "changed", change: { kind: "action", text: changed } };
		(kept[1]!.report.change as { text: string }).text = changed;
		value(
			runner.context.reportActivity({ reportId: "after", change: { kind: "action", tool: "bash", text: "after" } }),
		);
		h.store.drain();
		await new Promise<void>((resolve) => setImmediate(resolve));
		const after = h.store.recentActivity(id);
		assert.ok(Buffer.byteLength(JSON.stringify(after)) <= TASK_ACTIVITY_BYTES, "the limit still holds");
		const afterTexts = after.map((entry) => (entry.report.change as { text: string }).text);
		assert.deepEqual(afterTexts, [...texts, "after"].slice(-afterTexts.length), "it keeps what was reported");
		const reported = texts.reduce((sum, text) => sum + text.length, 0);
		assert.ok(
			serialized < 3 * reported,
			`reports of ${reported} characters were serialized as ${serialized} characters while kept`,
		);
		runner.release();
	} finally {
		await h.close();
	}
});

test.runIf(process.platform !== "win32")(
	"a shell task's output opens from /tasks while it is kept, and its eviction is reported instead (#4385)",
	async () => {
		const h = await harness({ dispatch: true });
		try {
			const gate = shellGate("bash", "printf kept");
			const intent: C.CommandIntent = {
				kind: "command",
				command: gate.command,
				terminal: { kind: "pty", columns: 80, rows: 24 },
			};
			const command = value(await h.supervisor.startCommandTask(h.owner, intent, "shell" as C.OperationId));
			const stdin = value(h.supervisor.taskStdin(command));
			const write = (operation: string, data: C.InputData) =>
				h.supervisor.writeTaskInput(stdin, operation as C.OperationId, data);
			gate.open();
			assert.equal(value(await h.supervisor.waitForTask(command, CONVERGE_TIMEOUT_MS)).kind, "settled");
			const id = idOf(h, command) as C.TaskId;
			const view = ownerTaskViewSource(h.store);
			await h.converge(() => h.store.tasks.some((task) => task.ref.taskId === id && task.cleanup.kind === "reaped"));
			assert.equal(value(await view.readTaskOutput(id, { start: "0", maximumBytes: 16 })).text, "kept");
			for (let index = 0; index < FINISHED_TASK_RETENTION; index++) await h.finish(`fill-${index}`);
			await h.converge(() => !h.store.tasks.some((task) => task.ref.taskId === id));
			const expected = new TaskEvictedError({ taskId: id }).message;
			assert.deepEqual(refusal(await view.readTaskOutput(id, { start: "0", maximumBytes: 16 })), {
				message: expected,
			});
			assert.deepEqual(refusal(await h.supervisor.readTaskOutput(command, { start: "0", maximumBytes: 16 })), {
				code: "TaskEvicted",
				message: expected,
			});
			assert.deepEqual(refusal(await write("late", { kind: "bytes", bytes: Buffer.from("x") })), {
				code: "TaskEvicted",
				message: expected,
			});
			await sleep(OWNER_POLL_PASS_MS);
			const replay = value(await h.supervisor.startCommandTask(h.owner, intent, "shell" as C.OperationId));
			assert.notEqual(idOf(h, replay), id, "the evicted command's operation starts a fresh command");
		} finally {
			await h.close();
		}
	},
);

test("a host keeps a finished task it retains past the retention until it releases it (#4385)", async () => {
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: randomUUID() }, authorizeLaunch() {} });
	const finish = async (operation: string) => {
		const started = value(
			await host.startAgentTask(agentIntent, operation as C.OperationId, () => ({
				result: Promise.resolve(failed),
				cleanup: Promise.resolve({ kind: "reaped" }),
			})),
		);
		assert.equal(value(await host.waitForTask(started.taskId)).kind, "settled");
		await new Promise<void>((resolve) => setImmediate(resolve));
		return started.taskId;
	};
	const converged = async (expected: () => boolean) => {
		const deadline = Date.now() + CONVERGE_TIMEOUT_MS;
		while (!expected()) {
			assert.ok(Date.now() < deadline, "not converged");
			await sleep(5);
		}
	};
	try {
		host.retainTaskRecord("task-0-0-0" as C.TaskId);
		host.releaseTaskRecord("task-0-0-0" as C.TaskId);
		const held = await finish("held");
		host.retainTaskRecord(held);
		const first = await finish("first");
		for (let index = 0; index < FINISHED_TASK_RETENTION; index++) await finish(`fill-${index}`);
		await converged(() => !host.resolveTask(first).ok);
		assert.equal(refusal(host.resolveTask(first)).code, "TaskEvicted", "the oldest unheld task went instead");
		assert.ok(host.resolveTask(held).ok, "the held task is kept");
		host.releaseTaskRecord(held);
		await finish("after-release");
		await converged(() => !host.resolveTask(held).ok);
		assert.equal(refusal(host.resolveTask(held)).code, "TaskEvicted");
		host.releaseTaskRecord(held);
	} finally {
		await host.close("session-close");
	}
});

test("finished tasks whose completion notices are never delivered stop pinning records past the hold limit (#7111)", async () => {
	const h = await harness({ dispatch: false });
	try {
		// Read once and never again, the owner's record index must not keep finished tasks either.
		assert.deepEqual(h.supervisor.taskRecords(h.owner), []);
		const total = FINISHED_TASK_HOLD_LIMIT + 32;
		const tasks: TaskLease[] = [];
		for (let index = 0; index < total; index++) {
			const task = await h.start(`held-${index}`);
			value(h.supervisor.retainTaskRecord(task));
			tasks.push(task);
		}
		for (const task of tasks) value(await h.supervisor.cancelTask(task, "user"));
		await h.converge(() => h.notices.length === total && h.store.tasks.length === FINISHED_TASK_HOLD_LIMIT);
		assert.deepEqual(
			h.store.tasks.map((task) => task.ref.taskId),
			tasks.slice(-FINISHED_TASK_HOLD_LIMIT).map((task) => idOf(h, task)),
			"no hold was ever released, and only the oldest held tasks went",
		);
		for (const task of tasks.slice(0, 32))
			assert.equal(refusal(h.supervisor.lookupTask(h.owner, idOf(h, task) as C.TaskId)).code, "TaskEvicted");
		for (const task of tasks) h.supervisor.releaseTaskRecord(task);
		await h.converge(() => h.store.tasks.length === FINISHED_TASK_RETENTION);
	} finally {
		await h.close();
	}
});

test.runIf(process.platform !== "win32")(
	"a closed session's finished shell commands leave no output files once a later session closes (#7111)",
	async () => {
		const supervisor = new TaskSupervisor();
		const open = () => {
			const scope: C.OwnerScope = { kind: "session", sessionId: randomUUID() };
			const host = supervisor.bindHostSession({
				scope,
				authorizeLaunch() {},
				createRunner() {
					throw new Error("command must not launch an agent runner");
				},
			});
			return value(supervisor.openTaskOwner(host, scope));
		};
		const ids: string[] = [];
		const outputFiles = () =>
			readdirSync(tmpdir()).filter((name) =>
				ids.some((id) => name.startsWith(`atomic-command-${process.pid}-${id}.`)),
			).length;
		const first = open();
		try {
			for (let index = 0; index < CLOSED_SESSION_COMMANDS; index++) {
				const task = value(
					await supervisor.startCommandTask(
						first,
						{ kind: "command", command: "printf kept", terminal: { kind: "pipe" } },
						`command-${index}` as C.OperationId,
					),
				);
				ids.push(supervisor.taskReference(task).taskId);
				assert.equal(value(await supervisor.waitForTask(task, CONVERGE_TIMEOUT_MS)).kind, "settled");
			}
		} finally {
			value(await supervisor.closeTaskOwner(first, "session-close"));
		}
		assert.equal(outputFiles(), CLOSED_SESSION_COMMANDS, "the session closed last keeps its commands' output");
		value(await supervisor.closeTaskOwner(open(), "session-close"));
		assert.equal(outputFiles(), 0, "a session closed before the last one kept its commands' output files");
	},
);

test("a busy session's task events do not make an idle session's watcher read every record again (#7111)", () => {
	const actor = new native.TaskSupervisor();
	const open = () => {
		const scope: native.OwnerScope = { kind: "session", sessionId: randomUUID() };
		return ok(actor.openTaskOwner(actor.bindHostSession(scope), scope));
	};
	const idle = open();
	const busy = open();
	finishNative(actor, idle, "idle-task");
	const watch = ok(actor.watchOwnerTasks(idle, () => {}));
	assert.equal(ok(actor.drainOwnerTasks(watch.lease)).reset, false);
	for (let index = 0; index < FINISHED_TASK_RETENTION; index++) finishNative(actor, busy, `busy-${index}`);
	const drained = ok(actor.drainOwnerTasks(watch.lease));
	assert.equal(drained.reset, false, "the idle session lost no event, so its watcher needs no snapshot");
	assert.equal(drained.snapshot, undefined);
	assert.deepEqual(drained.events, []);
	const idleId = finishNative(actor, idle, "idle-again");
	const next = ok(actor.drainOwnerTasks(watch.lease));
	assert.equal(next.reset, false);
	assert.ok(next.events.some((event) => event.taskId === idleId));
	actor.disposeSubscription(watch.lease);
});

test("one drain of many events, evictions and admissions leaves the records a fresh snapshot shows (#7111)", async () => {
	const h = await harness({ dispatch: false });
	const watch = value(h.supervisor.watchOwnerTasks(h.owner));
	const delivered: C.NativeEvent[][] = [];
	watch.onReconcile = (_snapshot, events) => {
		delivered.push([...events]);
	};
	const queued: TaskLease[] = [];
	// The native admission happens before the call's first await, so it lands in the next drain.
	const start = (operation: string) =>
		h.supervisor.startAgentTask(h.owner, agentIntent, operation as C.OperationId, () => {}).then(value);
	const settleAll = () => {
		for (let pass = 0; pass < 2; pass++) {
			watch.drain();
			h.store.drain();
			h.supervisor.reportSettledTasks(h.owner);
		}
	};
	const records = (tasks: readonly C.TaskRecord[]) =>
		tasks.map((task) => [task.ref.taskId, task.execution.kind, task.cleanup.kind]);
	const fresh = () => {
		const snapshot = value(h.supervisor.watchOwnerTasks(h.owner));
		snapshot.dispose();
		return records(snapshot.snapshot.tasks);
	};
	try {
		for (let index = 0; index < FINISHED_TASK_RETENTION + 40; index++) queued.push(await start(`queued-${index}`));
		// Finish exactly the retention, draining every watcher after each batch so nothing resets.
		for (let finished = 0; finished < FINISHED_TASK_RETENTION; finished += 8) {
			for (const task of queued.splice(0, 8)) void h.supervisor.cancelTask(task, "user");
			settleAll();
		}
		assert.equal(watch.snapshot.tasks.filter((task) => task.execution.kind === "settled").length, 256);
		// Eight more finish; once every watcher processed them, the eight oldest are evicted after this watcher's drain.
		for (const task of queued.splice(0, 8)) void h.supervisor.cancelTask(task, "user");
		watch.drain();
		h.store.drain();
		h.supervisor.reportSettledTasks(h.owner);
		h.store.drain();
		h.supervisor.reportSettledTasks(h.owner);
		watch.drain();
		delivered.length = 0;
		// Then, with no await before the next drain: more finishes and two admissions.
		for (const task of queued.splice(0, 8)) void h.supervisor.cancelTask(task, "user");
		const admitted = Promise.all([start("admitted-0"), start("admitted-1")]);
		watch.drain();
		await admitted;
		const events = delivered.flat();
		const kinds = (kind: string) => events.filter((event) => event.payload.kind === kind).length;
		assert.equal(kinds("task-evicted"), 8, "the evictions arrive as events, not as a reset");
		assert.equal(kinds("task-admitted"), 2);
		assert.ok(
			events.filter((event) => event.payload.kind !== "task-admitted").length > 32,
			"enough events to find tasks through the index",
		);
		assert.deepEqual(records(watch.snapshot.tasks), fresh());
	} finally {
		watch.dispose();
		await h.close();
	}
});

test("a read-only watcher is never woken, while a normal one is (#7111)", async () => {
	const actor = new native.TaskSupervisor();
	const scope: native.OwnerScope = { kind: "session", sessionId: randomUUID() };
	const owner = ok(actor.openTaskOwner(actor.bindHostSession(scope), scope));
	let readOnlyWakes = 0;
	let normalWakes = 0;
	const reader = ok(actor.watchOwnerTasks(owner, () => readOnlyWakes++, undefined, { readOnly: true }));
	const normal = ok(actor.watchOwnerTasks(owner, () => normalWakes++));
	try {
		finishNative(actor, owner, "finished");
		// Several of the native wake loop's 10 ms polls, with nothing draining either watcher.
		for (let wait = 0; wait < 20 && normalWakes === 0; wait++) await sleep(OWNER_POLL_PASS_MS);
		await sleep(OWNER_POLL_PASS_MS);
		assert.ok(normalWakes > 0, "a normal watcher is woken to drain");
		assert.equal(readOnlyWakes, 0, "a read-only watcher, read only when asked, is never woken");
	} finally {
		actor.disposeSubscription(reader.lease);
		actor.disposeSubscription(normal.lease);
	}
});
