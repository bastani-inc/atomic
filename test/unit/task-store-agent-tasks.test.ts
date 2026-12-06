import assert from "node:assert/strict";
import { test } from "vitest";
import type {
	Generation,
	OperationId,
	OwnerId,
	OwnerSnapshot,
	Sequence,
	TaskRecord,
} from "../../packages/coding-agent/src/core/tasks/contracts.ts";
import { OwnerTaskStore } from "../../packages/coding-agent/src/core/tasks/owner-store.ts";
import type { TaskSubscription } from "../../packages/coding-agent/src/core/tasks/supervisor.ts";
import { taskRecord } from "../helpers/task-record.ts";

function random(seed: number) {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
	return { next, int: (limit: number) => Math.floor(next() * limit) };
}

/** A task owner whose snapshots the test publishes one after another. */
function ownerWithSnapshots() {
	let sequence = 0;
	const snapshot = (tasks: TaskRecord[]): OwnerSnapshot => ({
		ownerId: "owner" as OwnerId,
		scope: { kind: "session", sessionId: "session" },
		generation: "generation" as Generation,
		state: "open",
		tasks,
		cursor: { generation: "generation" as Generation, sequence: String(sequence++) as Sequence },
	});
	const subscription = {
		snapshot: snapshot([]),
		events: { async *[Symbol.asyncIterator]() {} },
		onReconcile: undefined,
		drain() {},
		dispose() {},
	} as unknown as TaskSubscription;
	const supervisor = {
		watchOwnerTasks: () => ({ ok: true, value: subscription }),
		lookupTask: () => ({ ok: false, error: { kind: "not-found" } }),
		isRunnerFinishing: () => false,
	};
	const store = new OwnerTaskStore(supervisor as never, {} as never);
	assert.equal(store.connect().ok, true);
	return {
		store,
		publish(tasks: TaskRecord[]) {
			subscription.onReconcile?.(snapshot(tasks), []);
		},
	};
}

/** A task launched by this session or by one of its subagents' sessions, as an agent or a shell. */
function task(id: string, kind: "agent" | "command", launchedBy: string | undefined, settled: boolean): TaskRecord {
	const record = taskRecord(id, kind);
	return {
		...record,
		launchOperationId: `${id}-launch` as OperationId,
		...(launchedBy === undefined ? {} : { launchedBy }),
		...(settled
			? { execution: { kind: "settled", result: { kind: "completed", output: record.output } } }
			: { execution: { kind: "running" } }),
	} as TaskRecord;
}

test("the session's subagents are the agent tasks of its task list, in its order, through any changes", () => {
	for (let seed = 1; seed <= 200; seed++) {
		const rng = random(seed);
		const owner = ownerWithSnapshots();
		/** Each task's kind and launcher never change; its record object does. */
		const known = new Map<string, { kind: "agent" | "command"; launchedBy: string | undefined }>();
		let tasks: TaskRecord[] = [];
		let next = 0;
		for (let step = 0; step < 40; step++) {
			const action = rng.int(6);
			if (action <= 1) {
				for (let count = rng.int(4); count >= 0; count--) {
					const id = `t${next++}`;
					const shape = {
						kind: rng.next() < 0.4 ? ("agent" as const) : ("command" as const),
						launchedBy: rng.next() < 0.6 ? undefined : `child-${rng.int(3)}`,
					};
					known.set(id, shape);
					tasks.push(task(id, shape.kind, shape.launchedBy, false));
				}
			} else if (action === 2) {
				// The owner stops keeping some finished tasks (eviction).
				tasks = tasks.filter(() => rng.next() < 0.7);
			} else if (action === 3) {
				// New record objects for the same tasks, some now settled.
				tasks = tasks.map((record) => {
					const shape = known.get(record.ref.taskId)!;
					return task(record.ref.taskId, shape.kind, shape.launchedBy, rng.next() < 0.3);
				});
			} else if (action === 4 && tasks.length > 0) {
				owner.store.setTurnInterrupted(tasks[rng.int(tasks.length)]!.ref.taskId, rng.next() < 0.5);
				continue;
			} else if (tasks.length > 1) {
				// A task the owner stopped keeping comes back, as after a restore.
				const back = [...known.keys()].find((id) => !tasks.some((record) => record.ref.taskId === id));
				if (back !== undefined) {
					const shape = known.get(back)!;
					tasks.push(task(back, shape.kind, shape.launchedBy, false));
				}
			}
			owner.publish([...tasks]);
			const expected = owner.store.tasks.filter((record) => record.kind === "agent");
			const actual = owner.store.agentTasks;
			assert.equal(actual.length, expected.length, `seed ${seed} step ${step}`);
			for (const [index, record] of actual.entries())
				assert.equal(record, expected[index], `seed ${seed} step ${step} #${index}`);
		}
		owner.store.dispose();
	}
});

test("sessionTask finds a task of the session, and none of a subagent's session or one the owner no longer keeps", () => {
	const owner = ownerWithSnapshots();
	const own = task("own", "agent", undefined, false);
	const childShell = task("child-shell", "command", "child-1", false);
	owner.publish([own, childShell]);
	assert.equal(owner.store.sessionTask(own.ref.taskId), owner.store.taskRecord(own.ref.taskId));
	assert.ok(owner.store.taskRecord(childShell.ref.taskId), "the owner keeps the subagent's shell");
	assert.equal(owner.store.sessionTask(childShell.ref.taskId), undefined, "but it is not the session's task");
	owner.publish([childShell]);
	assert.equal(owner.store.sessionTask(own.ref.taskId), undefined, "a task the owner stopped keeping");
	owner.store.dispose();
});
