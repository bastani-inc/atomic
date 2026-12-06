/**
 * #7111: since #7217, an owner's reconciliation looks only at the tasks a drain's events name, with a full look at every
 * record once a second. Whatever a drain looks at, the host's view after it must be the one a full look gives. The walk
 * runs one seeded sequence of task starts, finishes, cancellations, activity and steps whose host cannot take a
 * settlement yet twice: once with the clock held still, so every drain after the first looks only at the tasks it
 * changed, and once with the clock jumping a second at every reading, so every drain looks at every task. The host's
 * state after each step's drain must be the same in both. Shell commands, whose slots and process permits the same
 * reconciliation gives back, run with the clock held still.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test, vi } from "vitest";
import type * as C from "../../packages/coding-agent/src/core/tasks/contracts.js";
import {
	type FakeRunnerContext,
	type OwnerLease,
	type TaskLease,
	TaskSupervisor,
	taskHostStateSizesForTesting,
} from "../../packages/coding-agent/src/core/tasks/supervisor.js";

/** Steps of the walk: enough finished tasks that the owner evicts some (it keeps 256). */
const STEPS = 1_200;
const SEED = 7111;

afterEach(() => {
	vi.restoreAllMocks();
});

function value<T, E>(result: C.Result<T, E>): T {
	assert.equal(result.ok, true, result.ok ? undefined : JSON.stringify(result.error));
	if (!result.ok) throw new Error("refused");
	return result.value;
}

/**
 * Closes the owner, which disposes its watchers and takes it off the open owners whose settings set the command slots,
 * so nothing of one run reaches the next or a later test. Answers why it could not, or undefined.
 */
async function closeOwner(supervisor: TaskSupervisor, owner: OwnerLease): Promise<unknown> {
	try {
		const closed = await supervisor.closeTaskOwner(owner, "session-close");
		return closed.ok ? undefined : closed.error;
	} catch (error) {
		return error;
	}
}

function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const turns = async (count: number) => {
	for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve));
};

type Clock = "still" | "jumping";

/** The host's view after each step, with tasks named by the order they started in. */
async function walk(clock: Clock): Promise<string[]> {
	let now = 1_000_000;
	vi.spyOn(performance, "now").mockImplementation(() => {
		if (clock === "jumping") now += 2_000;
		return now;
	});
	const random = seeded(SEED);
	const scope: C.OwnerScope = { kind: "session", sessionId: randomUUID() };
	const supervisor = new TaskSupervisor();
	const index = new Map<string, number>();
	const contexts: FakeRunnerContext[] = [];
	const finishers: (() => void)[] = [];
	const leases: TaskLease[] = [];
	const noticed: number[] = [];
	const binding: Parameters<TaskSupervisor["bindHostSession"]>[0] = {
		scope,
		authorizeLaunch() {},
		createRunner(context) {
			index.set(context.ref.taskId, contexts.length);
			contexts.push(context);
			const result = Promise.withResolvers<C.TaskResult>();
			finishers.push(() => result.resolve({ kind: "failed", code: "Done", message: "done" }));
			context.signal.addEventListener(
				"abort",
				() => result.resolve({ kind: "failed", code: "Stopped", message: "stopped" }),
				{
					once: true,
				},
			);
			return { result: result.promise, cleanup: result.promise.then((): C.Cleanup => ({ kind: "reaped" })) };
		},
	};
	const onTaskSettled: NonNullable<typeof binding.onTaskSettled> = (ref) => {
		noticed.push(index.get(ref.taskId) ?? -1);
	};
	binding.onTaskSettled = onTaskSettled;
	const host = supervisor.bindHostSession(binding);
	const owner = value(supervisor.openTaskOwner(host, scope));
	const running = new Set<number>();
	const views: string[] = [];
	let closeFailure: unknown;
	try {
		for (let step = 0; step < STEPS; step++) {
			const roll = random();
			// A step whose host cannot take settlements yet: those are told at the owner's next drain.
			binding.onTaskSettled = random() < 0.08 ? undefined : onTaskSettled;
			const live = [...running];
			const pick = () => live[Math.floor(random() * live.length)]!;
			if (roll < 0.45 || live.length === 0) {
				leases.push(
					value(
						await supervisor.startAgentTask(
							owner,
							{ kind: "agent", agent: "worker", task: `step ${step}` },
							randomUUID() as C.OperationId,
						),
					),
				);
				await turns(2);
				running.add(contexts.length - 1);
			} else if (roll < 0.75) {
				const task = pick();
				running.delete(task);
				finishers[task]!();
			} else if (roll < 0.85) {
				const task = pick();
				running.delete(task);
				await supervisor.cancelTask(leases[task]!, "user").catch(() => undefined);
			} else
				value(
					contexts[pick()]!.reportActivity({
						reportId: `activity-${step}`,
						change: { kind: "action", tool: "bash", text: `step ${step}` },
					}),
				);
			await turns(4);
			supervisor.reportSettledTasks(owner);
			const { tasks, settledTasks, permits, unconfirmedCleanups, quarantinedTasks } =
				taskHostStateSizesForTesting(owner);
			const aborted = contexts.flatMap((context, task) => (context.signal.aborted ? [task] : []));
			const kinds = supervisor
				.taskRecords(owner)
				.map((record) => `${index.get(record.ref.taskId)}:${record.execution.kind}`)
				.sort();
			views.push(
				JSON.stringify({
					noticed: [...noticed].sort((a, b) => a - b),
					aborted,
					sizes: { tasks, settledTasks, permits, unconfirmedCleanups, quarantinedTasks },
					kinds,
				}),
			);
		}
	} finally {
		for (const finish of finishers) finish();
		await turns(4);
		// Before the clock is restored: the next run starts with no owner of this one left open.
		closeFailure = await closeOwner(supervisor, owner);
		vi.restoreAllMocks();
	}
	assert.equal(closeFailure, undefined, "the owner closed");
	return views;
}

test("an owner's drains that look only at the tasks they changed leave the host as drains that look at every task do (#7111)", async () => {
	const incremental = await walk("still");
	const full = await walk("jumping");
	assert.equal(incremental.length, STEPS);
	for (let step = 0; step < STEPS; step++)
		assert.equal(incremental[step], full[step], `the host's view after step ${step} differs`);
	const last = JSON.parse(full.at(-1)!) as { noticed: number[]; sizes: { tasks: number } };
	assert.ok(last.noticed.length > 300, `${last.noticed.length} settlements: enough that the owner evicts some`);
	assert.ok(last.sizes.tasks < last.noticed.length, "the owner evicted finished tasks");
}, 120_000);

test.runIf(process.platform !== "win32")(
	"shell commands reconciled only by the tasks a drain names each give back their slot and process permit (#7111)",
	async () => {
		// The clock held still: every drain after the owner's first looks only at the tasks its events name.
		vi.spyOn(performance, "now").mockReturnValue(1_000_000);
		const COMMANDS = 40;
		const permits = { held: 0 };
		const scope: C.OwnerScope = { kind: "session", sessionId: randomUUID() };
		const supervisor = new TaskSupervisor();
		const settled: string[] = [];
		const host = supervisor.bindHostSession({
			scope,
			authorizeLaunch() {},
			commandSlots: () => ({ maxShellCommandsPerSession: 2 }),
			resourceAdmission: {
				async acquire() {
					permits.held++;
					return async () => {
						permits.held--;
					};
				},
			},
			onTaskSettled(ref) {
				settled.push(ref.taskId);
			},
			createRunner() {
				throw new Error("commands only");
			},
		});
		const owner = value(supervisor.openTaskOwner(host, scope));
		let closeFailure: unknown;
		try {
			const launched = await Promise.all(
				Array.from({ length: COMMANDS }, (_, index) =>
					supervisor.startCommandTask(
						owner,
						{ kind: "command", command: index % 3 === 0 ? "sleep 0.02" : "true", terminal: { kind: "pipe" } },
						randomUUID() as C.OperationId,
					),
				),
			);
			for (const [index, started] of launched.entries())
				if (index % 5 === 0) void supervisor.cancelTask(value(started), "user").catch(() => undefined);
			const deadline = Date.now() + 30_000;
			while ((settled.length < COMMANDS || permits.held > 0) && Date.now() < deadline) {
				supervisor.reportSettledTasks(owner);
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert.equal(settled.length, COMMANDS, "every command got a slot, ran and settled");
			assert.equal(new Set(settled).size, COMMANDS, "each settlement was reported once");
			assert.equal(permits.held, 0, "every process permit was given back");
			assert.equal(taskHostStateSizesForTesting(owner).permits, 0);
		} finally {
			// Stops any command still running, and takes the owner's two-slot limit off the process's command slots.
			closeFailure = await closeOwner(supervisor, owner);
			vi.restoreAllMocks();
		}
		assert.equal(closeFailure, undefined, "the owner closed");
	},
	60_000,
);
