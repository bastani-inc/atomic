import assert from "node:assert/strict";
import { test } from "vitest";
import type {
	Cursor,
	Generation,
	NativeEvent,
	OwnerId,
	OwnerSnapshot,
	Sequence,
	TaskRecord,
} from "../../packages/coding-agent/src/core/tasks/contracts.ts";
import { OwnerTaskStore } from "../../packages/coding-agent/src/core/tasks/owner-store.ts";
import { taskFixture, taskValue } from "../helpers/task-projection.ts";
import { taskRecord } from "../helpers/task-record.ts";

/** A task owner whose journal events the test pushes, one by one or in bursts. */
function ownerWithJournal(tasks: TaskRecord[]) {
	const pending: NativeEvent[] = [];
	let wake: (() => void) | undefined;
	let closed = false;
	let sequence = 0;
	const cursor = (): Cursor => ({ generation: "generation" as Generation, sequence: String(sequence) as Sequence });
	const snapshot: OwnerSnapshot = {
		ownerId: "owner" as OwnerId,
		scope: { kind: "session", sessionId: "session" },
		generation: "generation" as Generation,
		state: "open",
		tasks,
		cursor: cursor(),
	};
	const events: AsyncIterable<NativeEvent> = {
		async *[Symbol.asyncIterator]() {
			while (!closed) {
				const event = pending.shift();
				if (event) {
					yield event;
					continue;
				}
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		},
	};
	const subscription = {
		snapshot,
		events,
		onReconcile: undefined,
		drain() {},
		dispose() {
			closed = true;
			wake?.();
		},
	};
	const supervisor = {
		watchOwnerTasks: () => ({ ok: true, value: subscription }),
		lookupTask: () => ({ ok: false, error: { kind: "not-found" } }),
		isRunnerFinishing: () => false,
	};
	const store = new OwnerTaskStore(supervisor as never, {} as never);
	assert.equal(store.connect().ok, true);
	return {
		store,
		report(task: TaskRecord, text: string) {
			sequence++;
			pending.push({
				cursor: cursor(),
				payload: {
					kind: "task-activity",
					ref: task.ref,
					activity: { reportId: `report-${sequence}`, change: { kind: "action", tool: "bash", text } },
				},
			} as NativeEvent);
			const resume = wake;
			wake = undefined;
			resume?.();
		},
	};
}

/** Lets the store's journal reader take every pushed event, without ending the current turn of the event loop. */
async function readJournal(): Promise<void> {
	for (let step = 0; step < 1000; step++) await Promise.resolve();
}

function nextTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

test("a burst of activity reports reaches a store listener in one call, with every report visible", async () => {
	const task = taskRecord("t1");
	const owner = ownerWithJournal([task]);
	const seen: number[] = [];
	owner.store.subscribe(() => seen.push(owner.store.recentActivity(task.ref.taskId).length));
	for (let index = 0; index < 40; index++) owner.report(task, `step ${index}`);
	await readJournal();
	assert.equal(owner.store.recentActivity(task.ref.taskId).length, 40, "the store keeps each report at once");
	assert.deepEqual(seen, [], "listeners wait for the end of the turn");
	await nextTurn();
	assert.deepEqual(seen, [40]);
	await nextTurn();
	assert.deepEqual(seen, [40], "one call per burst");
	owner.store.dispose();
});

test("each turn with new activity calls listeners once", async () => {
	const task = taskRecord("t1");
	const owner = ownerWithJournal([task]);
	const seen: number[] = [];
	owner.store.subscribe(() => seen.push(owner.store.recentActivity(task.ref.taskId).length));
	for (let turn = 1; turn <= 3; turn++) {
		owner.report(task, `a ${turn}`);
		owner.report(task, `b ${turn}`);
		await readJournal();
		await nextTurn();
	}
	assert.deepEqual(seen, [2, 4, 6]);
	owner.store.dispose();
});

test("a record change calls listeners at once and covers the activity reports before it", async () => {
	const task = taskRecord("t1");
	const owner = ownerWithJournal([task]);
	let calls = 0;
	owner.store.subscribe(() => calls++);
	owner.report(task, "step");
	await readJournal();
	owner.store.setTurnInterrupted(task.ref.taskId, true);
	assert.equal(calls, 1, "the record change calls the listener synchronously");
	await nextTurn();
	await nextTurn();
	assert.equal(calls, 1, "no second call for activity the first call already showed");
	owner.store.dispose();
});

test("a store disposed before its activity call calls no listener afterwards", async () => {
	const task = taskRecord("t1");
	const owner = ownerWithJournal([task]);
	let calls = 0;
	owner.store.subscribe(() => calls++);
	owner.report(task, "step");
	await readJournal();
	owner.store.dispose();
	await nextTurn();
	await nextTurn();
	assert.equal(calls, 0);
});

test("reports through a real task owner all reach the store once each, in order, with fewer listener calls", async () => {
	const fixture = taskFixture();
	try {
		await fixture.start();
		const id = fixture.store.tasks[0]!.ref.taskId;
		await nextTurn();
		let calls = 0;
		const unsubscribe = fixture.store.subscribe(() => calls++);
		for (let index = 0; index < 40; index++)
			taskValue(
				fixture.runners[0]!.context.reportActivity({
					reportId: `report-${index}`,
					change: { kind: "action", tool: "bash", text: `step ${index}` },
				}),
			);
		fixture.store.drain();
		for (let turn = 0; turn < 5; turn++) await nextTurn();
		const texts = fixture.store
			.recentActivity(id)
			.map(({ report }) => (report.change.kind === "action" ? report.change.text : report.change.kind));
		assert.deepEqual(
			texts,
			Array.from({ length: 40 }, (_, index) => `step ${index}`),
		);
		assert.ok(calls >= 1, "listeners hear about the reports");
		assert.ok(calls < 10, `one call per burst, not one per report (got ${calls})`);
		unsubscribe();
	} finally {
		await fixture.dispose();
	}
});
