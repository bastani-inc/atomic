import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

interface PostedMessage {
	readonly message: { readonly id: number; readonly op: string; readonly lines?: readonly string[] };
}

interface FakeWorker extends EventEmitter {
	readonly posted: PostedMessage[];
	terminated: boolean;
}

const workers = vi.hoisted((): FakeWorker[] => []);

vi.mock("node:worker_threads", async () => {
	const { EventEmitter } = await import("node:events");
	class Worker extends EventEmitter {
		readonly posted: PostedMessage[] = [];
		terminated = false;
		constructor() {
			super();
			workers.push(this);
		}
		postMessage(message: PostedMessage["message"]): void {
			this.posted.push({ message });
		}
		terminate(): Promise<number> {
			this.terminated = true;
			return Promise.resolve(1);
		}
		unref(): void {}
	}
	return { Worker, default: { Worker } };
});

// A machine with four cores runs two shared pattern workers.
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	const availableParallelism = () => 4;
	return { ...actual, availableParallelism, default: { ...actual, availableParallelism } };
});

/** How long a native batch whose caller stopped waiting may keep its worker (NATIVE_BATCH_GRACE_MS). */
const GRACE_MS = 10_000;
const NATIVE_OPTIONS = { pattern: "a", ignoreCase: false, multiline: false, contextBefore: 0, contextAfter: 0 };

beforeEach(() => {
	vi.resetModules();
	workers.length = 0;
});

afterEach(() => {
	vi.useRealTimers();
});

function answer(worker: FakeWorker, id: number): void {
	worker.emit("message", { id, matchedIndices: [0] });
}

describe("history pattern workers shared by several tasks", () => {
	it("start waiting tasks in the order they came, whichever shared worker frees first", async () => {
		const { matchLinesInWorker } = await import("../src/core/tools/history-regex-worker.js");
		const tasks = ["first", "second", "third", "fourth"].map((line) =>
			matchLinesInWorker([line], "x", "", false, false, 10_000),
		);
		assert.equal(workers.length, 2, "two shared workers run the first two tasks");
		const [one, two] = workers as [FakeWorker, FakeWorker];
		assert.deepEqual(
			[one.posted.map(({ message }) => message.lines), two.posted.map(({ message }) => message.lines)],
			[[["first"]], [["second"]]],
		);
		// The second worker frees first: the third task, which waited longest, goes to it.
		answer(two, two.posted[0]!.message.id);
		await tasks[1];
		assert.deepEqual(two.posted.at(-1)!.message.lines, ["third"]);
		answer(one, one.posted[0]!.message.id);
		await tasks[0];
		assert.deepEqual(one.posted.at(-1)!.message.lines, ["fourth"]);
		answer(two, two.posted.at(-1)!.message.id);
		answer(one, one.posted.at(-1)!.message.id);
		assert.deepEqual(
			(await Promise.all(tasks)).map(({ matchedIndices }) => matchedIndices),
			[[0], [0], [0], [0]],
		);
		assert.equal(workers.length, 2, "no worker started past the two shared ones");
	});

	it("settle a task on a replaced worker only from its own worker, never from a late answer of the worker it replaced", async () => {
		vi.useFakeTimers();
		const { matchLinesNativeInWorker, matchLinesInWorker } = await import(
			"../src/core/tools/history-regex-worker.js"
		);
		// A native batch whose caller stops waiting keeps its shared worker for the grace period, then the worker ends.
		const stale = matchLinesNativeInWorker("a", NATIVE_OPTIONS, "/natives", 50);
		const replaced = workers[0]!;
		const staleId = replaced.posted[0]!.message.id;
		await vi.advanceTimersByTimeAsync(60);
		assert.deepEqual(await stale, { timedOut: true });
		await vi.advanceTimersByTimeAsync(GRACE_MS);
		assert.equal(replaced.terminated, true, "the worker that kept running the batch ended");

		const task = matchLinesInWorker(["b"], "b", "", false, false, 10_000);
		const replacement = workers.at(-1)!;
		assert.notEqual(replacement, replaced, "the slot started a new worker for the next task");
		const taskId = replacement.posted.at(-1)!.message.id;
		let settled = false;
		void task.then(() => {
			settled = true;
		});
		// The ended worker answers late, for its own batch and with the new task's id: neither settles the new task.
		replaced.emit("message", { id: staleId, lineNumbers: [1] });
		replaced.emit("message", { id: taskId, matchedIndices: [7] });
		replaced.emit("error", new Error("the ended worker fails late"));
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(settled, false);
		assert.equal(replacement.terminated, false);
		answer(replacement, taskId);
		assert.deepEqual((await task).matchedIndices, [0]);
	});
});
