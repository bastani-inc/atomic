import assert from "node:assert/strict";
import { test } from "vitest";
import { taskFixture, taskValue } from "../helpers/task-projection.ts";
import { taskRecord } from "../helpers/task-record.ts";
import { nextTurn, ownerWithJournal, readJournal } from "./task-store-activity-stores.js";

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
