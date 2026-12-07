import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { HISTORY_SEARCHES_AT_ONCE } from "../src/core/tools/history-admission.js";
import { historyTaskDeadline } from "../src/core/tools/history-session.js";
import {
	BACKGROUND_HISTORY_TIME_MS,
	type HistoryTaskKind,
	HistoryTaskRegistry,
	MAX_ACTIVE_HISTORY_TASKS,
} from "../src/core/tools/history-tasks.js";

interface Started {
	readonly name: string;
	/** The time left before the call's time limit, as it started. */
	readonly limitLeftMs: number;
	readonly finish: (failure?: Error) => void;
}

/**
 * Calls run through history task registries, each of a session that runs up to {@link MAX_ACTIVE_HISTORY_TASKS} at
 * once, as the subagents of one process do. Each call runs until the test finishes it.
 */
function harness() {
	const started: Started[] = [];
	let running = 0;
	let mostRunning = 0;
	const registries: HistoryTaskRegistry[] = [];
	const registryFor = (index: number) => {
		const at = Math.floor(index / MAX_ACTIVE_HISTORY_TASKS);
		registries[at] ??= new HistoryTaskRegistry({ notify: () => {}, automaticBudgetMs: () => 0 });
		return registries[at]!;
	};
	let calls = 0;
	/** Starts a call in the background; `stop` stops it as kill does. */
	const call = async (name: string, kind: HistoryTaskKind = "search") => {
		const registry = registryFor(calls++);
		const result = await registry.run({
			kind,
			subject: name,
			wait: { kind: "background" },
			signal: undefined,
			run: () =>
				new Promise((resolve, reject) => {
					running++;
					mostRunning = Math.max(mostRunning, running);
					const deadline = historyTaskDeadline.getStore() ?? Number.POSITIVE_INFINITY;
					started.push({
						name,
						limitLeftMs: deadline - performance.now(),
						finish: (failure) => {
							running--;
							if (failure) reject(failure);
							else resolve({ content: [{ type: "text", text: name }], details: undefined });
						},
					});
				}),
		});
		const taskId = (result.details as { historyTask: { taskId: string } }).historyTask.taskId;
		return { stop: () => registry.cancel(taskId) };
	};
	return { started, call, mostRunning: () => mostRunning };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("history searches the process runs at once", () => {
	it("starts at most the process's limit, then the rest in the order they came as earlier ones end", async () => {
		const { started, call, mostRunning } = harness();
		const names = Array.from({ length: HISTORY_SEARCHES_AT_ONCE + 4 }, (_, index) => `s${index}`);
		for (const name of names) await call(name);
		await settle();
		assert.deepEqual(
			started.map((each) => each.name),
			names.slice(0, HISTORY_SEARCHES_AT_ONCE),
		);
		for (let ended = 0; ended < 4; ended++) {
			started[ended]!.finish();
			await settle();
		}
		assert.deepEqual(
			started.map((each) => each.name),
			names,
		);
		assert.equal(mostRunning(), HISTORY_SEARCHES_AT_ONCE);
		for (const each of started.slice(4)) each.finish();
		await settle();
	});

	it("gives a failed search's place back, and holds none for a search stopped while it waits", async () => {
		const { started, call, mostRunning } = harness();
		for (let index = 0; index < HISTORY_SEARCHES_AT_ONCE; index++) await call(`s${index}`);
		const stopped = await call("stopped");
		await call("next");
		await settle();
		assert.match(await stopped.stop(), /was stopped/);
		started[0]!.finish(new Error("the store failed"));
		await settle();
		assert.deepEqual(
			started.map((each) => each.name).slice(HISTORY_SEARCHES_AT_ONCE),
			["next"],
			"the stopped search never started, and the next one took the failed one's place",
		);
		for (let index = 1; index < started.length; index++) started[index]!.finish();
		await settle();
		// Every place is free again: as many searches as the limit start at once.
		const again = started.length;
		for (let index = 0; index < HISTORY_SEARCHES_AT_ONCE; index++) await call(`again${index}`);
		await settle();
		assert.equal(started.length - again, HISTORY_SEARCHES_AT_ONCE);
		assert.equal(mostRunning(), HISTORY_SEARCHES_AT_ONCE);
		for (const each of started.slice(again)) each.finish();
		await settle();
	});

	it("starts a search's time limit when it starts, not while it waits for a place", async () => {
		const { started, call } = harness();
		for (let index = 0; index < HISTORY_SEARCHES_AT_ONCE; index++) await call(`s${index}`);
		await call("waited");
		await new Promise((resolve) => setTimeout(resolve, 300));
		started[0]!.finish();
		await settle();
		const waited = started.find((each) => each.name === "waited")!;
		assert.ok(
			waited.limitLeftMs > BACKGROUND_HISTORY_TIME_MS - 100,
			`${waited.limitLeftMs} ms of the limit were left as it started`,
		);
		for (const each of started.slice(1)) each.finish();
		await settle();
	});

	it("lets reads start while every search place is taken", async () => {
		const { started, call } = harness();
		for (let index = 0; index < HISTORY_SEARCHES_AT_ONCE; index++) await call(`s${index}`);
		await call("read", "read");
		await settle();
		assert.ok(started.some((each) => each.name === "read"));
		for (const each of started) each.finish();
		await settle();
	});
});
