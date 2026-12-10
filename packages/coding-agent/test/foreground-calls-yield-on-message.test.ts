import assert from "node:assert/strict";
import { test } from "vitest";
import { heldToolCallLifetime, holdToolCallLifetime } from "../src/core/extensions/tool-call-lifetime.js";
import {
	ForegroundCalls,
	holdMovableScript,
	insideScriptAwaitedCall,
	noteScriptAwaitedTask,
	runNestedCall,
	scriptAwaitsTask,
} from "../src/core/tasks/foreground-calls.js";
import { type HistoryTaskCompletionMessage, HistoryTaskRegistry } from "../src/core/tools/history-tasks.js";

const LONG_BUDGET_MS = 120_000;
const PROMPT_RETURN_MS = 2_000;

async function within<T>(call: Promise<T>, ms: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			call,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`the call did not return within ${ms} ms`)), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function slowHistoryCall() {
	const done = Promise.withResolvers<{ content: { type: "text"; text: string }[]; details: undefined }>();
	return {
		finish: () => done.resolve({ content: [{ type: "text", text: "found the NEEDLE" }], details: undefined }),
		call: {
			kind: "read" as const,
			subject: "history://sessions/slow",
			wait: undefined,
			signal: undefined,
			run: () => done.promise,
		},
	};
}

test("a history:// read the model watches goes to the background when a message arrives, and its result arrives once", async () => {
	const calls = new ForegroundCalls(() => undefined);
	const notices: HistoryTaskCompletionMessage[] = [];
	const registry = new HistoryTaskRegistry({
		notify: (message) => {
			notices.push(message);
		},
		automaticBudgetMs: () => LONG_BUDGET_MS,
		foregroundCalls: () => calls,
	});
	try {
		const slow = slowHistoryCall();
		const running = registry.run(slow.call);
		await new Promise((resolve) => setTimeout(resolve, 50));
		calls.release("intercom-coordination");
		const returned = await within(running, PROMPT_RETURN_MS);
		assert.ok(returned.details && "historyTask" in returned.details);
		const taskId = returned.details.historyTask.taskId;

		const waiting = registry.wait(taskId, LONG_BUDGET_MS, undefined, "read");
		await new Promise((resolve) => setTimeout(resolve, 50));
		calls.release("input-needed");
		const waited = await within(waiting, PROMPT_RETURN_MS);
		assert.match(waited.content[0]?.type === "text" ? waited.content[0].text : "", /still running/);

		slow.finish();
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(notices.length, 1);
		assert.match(notices[0]!.content, /found the NEEDLE/);
	} finally {
		await registry.close();
	}
});

test("a history:// read that starts while a message waits for the next turn goes to the background at once", async () => {
	const calls = new ForegroundCalls(() => "intercom-coordination");
	const registry = new HistoryTaskRegistry({
		notify: () => {},
		automaticBudgetMs: () => LONG_BUDGET_MS,
		foregroundCalls: () => calls,
	});
	try {
		const slow = slowHistoryCall();
		const returned = await within(registry.run(slow.call), PROMPT_RETURN_MS);
		assert.ok(returned.details && "historyTask" in returned.details);
		slow.finish();
	} finally {
		await registry.close();
	}
});

test("a history:// task that settles while a wait stops watching still reports its result once", async () => {
	const calls = new ForegroundCalls(() => undefined);
	const notices: HistoryTaskCompletionMessage[] = [];
	const registry = new HistoryTaskRegistry({
		notify: (message) => {
			notices.push(message);
		},
		automaticBudgetMs: () => LONG_BUDGET_MS,
		foregroundCalls: () => calls,
	});
	try {
		const slow = slowHistoryCall();
		const started = await within(registry.run({ ...slow.call, wait: { kind: "background" } }), PROMPT_RETURN_MS);
		assert.ok(started.details && "historyTask" in started.details);
		const waiting = registry.wait(started.details.historyTask.taskId, LONG_BUDGET_MS, undefined, "read");
		await new Promise((resolve) => setTimeout(resolve, 50));
		// The wait stops watching and the task settles in the same moment.
		calls.release("intercom-coordination");
		slow.finish();
		const waited = await within(waiting, PROMPT_RETURN_MS);
		await new Promise((resolve) => setTimeout(resolve, 50));
		const returnedResult = (waited.content[0]?.type === "text" ? waited.content[0].text : "").includes("NEEDLE");
		assert.equal(returnedResult ? 0 : 1, notices.length, "the result arrives once: from the wait, or as a notice");
	} finally {
		await registry.close();
	}
});

test("a script's hold on its call's lifetime belongs to that call alone", () => {
	const script = new AbortController();
	const other = new AbortController();
	const release = holdToolCallLifetime(script.signal);
	assert.ok(heldToolCallLifetime(script.signal));
	assert.equal(heldToolCallLifetime(other.signal), undefined, "another call ends when it returns");
	release();
	assert.equal(heldToolCallLifetime(script.signal), undefined);
});

test("two runs of a script with the same call id each keep their own awaited calls and tasks", () => {
	const first = new AbortController().signal;
	const second = new AbortController().signal;
	const releaseFirst = holdMovableScript(first);
	const releaseSecond = holdMovableScript(second);
	try {
		runNestedCall(first, () => noteScriptAwaitedTask("task-of-first"));
		runNestedCall(second, () => noteScriptAwaitedTask("task-of-second"));
		assert.equal(scriptAwaitsTask(first, "task-of-first"), true);
		assert.equal(scriptAwaitsTask(first, "task-of-second"), false, "a task the other run awaits is not this run's");
		releaseFirst();
		assert.equal(runNestedCall(first, insideScriptAwaitedCall), false, "the hold ends with its own run");
		assert.equal(runNestedCall(second, insideScriptAwaitedCall), true, "the other run still awaits its calls");
		assert.equal(scriptAwaitsTask(second, "task-of-second"), true);
		assert.equal(runNestedCall(new AbortController().signal, insideScriptAwaitedCall), false);
		assert.equal(insideScriptAwaitedCall(), false);
	} finally {
		releaseFirst();
		releaseSecond();
	}
	assert.equal(runNestedCall(second, insideScriptAwaitedCall), false);
});
