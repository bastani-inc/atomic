import assert from "node:assert/strict";
import { test } from "vitest";
import { taskRecord } from "../helpers/task-record.ts";
import { nextTurn, ownerWithJournal, readJournal } from "./task-store-activity-stores.js";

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
