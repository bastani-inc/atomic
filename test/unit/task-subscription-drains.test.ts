/**
 * #7111: an owner's task subscriptions under a steady stream of events. A swarm's subagents keep starting and finishing
 * shell commands; every drain of the owner's journal used to search or copy and index every task record, and a drain
 * ran for every wake, so the engine thread spent time in proportion to tasks times events.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as native from "@bastani/atomic-natives";
import { test, vi } from "vitest";
import { MAX_LIVE_COMMANDS } from "../../packages/coding-agent/src/core/tasks/command-capacity.js";
import type * as C from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { FINISHED_TASK_RETENTION } from "../../packages/coding-agent/src/core/tasks/eviction-error.js";
import {
	type FakeRunnerContext,
	TaskSupervisor,
	taskHostStateSizesForTesting,
} from "../../packages/coding-agent/src/core/tasks/supervisor.js";
import { sleep } from "../helpers/runtime.js";

/** Commands run in all: more than the finished tasks an owner keeps, so drains evict records too. */
const COMMANDS = FINISHED_TASK_RETENTION + 120;
/** Commands started together in each round. */
const ROUND = 24;
/** How long a drained subscription may take to catch up with a fresh watch of the owner. */
const AGREE_WITHIN_MS = 5_000;
/** A second of steady events, and the most drains one subscription may make in it. */
const STEADY_MS = 1_000;
const DRAINS_PER_SECOND = 40;

function value<T, E>(result: C.Result<T, E>): T {
	assert.equal(result.ok, true, result.ok ? undefined : JSON.stringify(result.error));
	if (!result.ok) throw new Error("refused");
	return result.value;
}

function harness() {
	const scope: C.OwnerScope = { kind: "session", sessionId: randomUUID() };
	const supervisor = new TaskSupervisor();
	const settled: string[] = [];
	const host = supervisor.bindHostSession({
		scope,
		authorizeLaunch() {},
		onTaskSettled(ref) {
			settled.push(ref.taskId);
		},
		createRunner() {
			throw new Error("commands only");
		},
	});
	const owner = value(supervisor.openTaskOwner(host, scope));
	const start = (command: string) =>
		supervisor.startCommandTask(
			owner,
			{ kind: "command", command, terminal: { kind: "pipe" } },
			randomUUID() as C.OperationId,
		);
	return { supervisor, owner, settled, start };
}

/** What a projection says about each task, in its order: the parts the journal's events change. */
function shape(snapshot: C.OwnerSnapshot) {
	return snapshot.tasks.map((task) => `${task.ref.taskId} ${task.execution.kind} ${task.cleanup.kind}`);
}

async function until(check: () => boolean, ms = 20_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check() && Date.now() < deadline) await sleep(10);
	assert.ok(check(), "timed out");
}

test.runIf(process.platform !== "win32")(
	"a subscription drained through admissions, settlements and evictions holds what a fresh watch of the owner shows",
	async () => {
		const { supervisor, owner, settled, start } = harness();
		const watched = value(supervisor.watchOwnerTasks(owner));
		/**
		 * Commands go on changing while a fresh watch is made, so the two agree once the drain catches up: a record a drain
		 * changed in the wrong place would never agree again.
		 */
		const agrees = async (when: string) => {
			let last: [string[], string[]] = [[], []];
			const deadline = Date.now() + AGREE_WITHIN_MS;
			do {
				watched.drain();
				const fresh = value(supervisor.watchOwnerTasks(owner));
				last = [shape(watched.snapshot), shape(fresh.snapshot)];
				fresh.dispose();
				if (JSON.stringify(last[0]) === JSON.stringify(last[1])) return;
				await sleep(20);
			} while (Date.now() < deadline);
			assert.deepEqual(last[0], last[1], when);
		};
		try {
			let started = 0;
			while (started < COMMANDS) {
				// A session runs at most MAX_LIVE_COMMANDS commands at once: on a busy machine, earlier rounds may still run.
				await until(() => started - settled.length <= MAX_LIVE_COMMANDS - ROUND);
				const round = await Promise.all(
					Array.from({ length: Math.min(ROUND, COMMANDS - started) }, (_, index) =>
						start(index % 3 === 0 ? "sleep 0.02" : "true"),
					),
				);
				started += round.length;
				for (const [index, launched] of round.entries())
					if (index % 5 === 0) void supervisor.cancelTask(value(launched), "user").catch(() => undefined);
				await agrees(`after ${started} commands`);
			}
			await until(() => settled.length === COMMANDS);
			await agrees("once every command settled");
			assert.equal(new Set(settled).size, COMMANDS, "each settlement was reported once");
			assert.ok(watched.snapshot.tasks.length <= FINISHED_TASK_RETENTION, "the owner evicted the oldest records");
			assert.ok(
				taskHostStateSizesForTesting(owner).tasks <= FINISHED_TASK_RETENTION,
				"the host forgot the evicted tasks",
			);
		} finally {
			watched.dispose();
		}
	},
	120_000,
);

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

test("a subscription drains a steady stream of events in batches, not once per wake", async () => {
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
	const drain = vi.spyOn(native.TaskSupervisor.prototype, "drainOwnerTasks");
	try {
		const ends = Date.now() + STEADY_MS;
		let reports = 0;
		while (Date.now() < ends) {
			value(
				context.reportActivity({
					reportId: `report-${reports++}`,
					change: { kind: "action", tool: "bash", text: `step ${reports}` },
				}),
			);
			await sleep(2);
		}
		// Every subscription of the owner drains: the supervisor's own and this one.
		const drains = drain.mock.calls.length;
		assert.ok(
			drains <= 2 * DRAINS_PER_SECOND * (STEADY_MS / 1_000),
			`${drains} drains for a second of ${reports} activity reports`,
		);
		watched.drain();
		assert.equal(watched.snapshot.tasks[0]?.currentAction?.text, `step ${reports}`, "the last report arrived");
	} finally {
		drain.mockRestore();
		watched.dispose();
		finish.resolve();
	}
}, 60_000);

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
