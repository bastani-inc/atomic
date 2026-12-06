import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "vitest";
import type * as C from "../../packages/coding-agent/src/core/tasks/contracts.js";
import {
	type FakeExecution,
	type FakeRunnerContext,
	TaskSupervisor,
} from "../../packages/coding-agent/src/core/tasks/supervisor.js";

// What a task list shows of each task follows the task's events: its action, model, metrics, attention, settlement
// and its owner's closing. Each case reads the list a watcher keeps, after the events it drains (#7114).

function value<T, E>(result: C.Result<T, E>): T {
	assert.equal(result.ok, true, result.ok ? undefined : JSON.stringify(result.error));
	if (!result.ok) throw new Error("refused");
	return result.value;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const intent: C.AgentIntent = { kind: "agent", agent: "worker", task: "look around", description: "" };

/** An owner whose tasks run until the test settles them; their cleanup waits for the test too. */
function harness() {
	const supervisor = new TaskSupervisor();
	const scope: C.OwnerScope = { kind: "session", sessionId: randomUUID() };
	const contexts: FakeRunnerContext[] = [];
	const results: ReturnType<typeof deferred<C.TaskResult>>[] = [];
	const cleanups: ReturnType<typeof deferred<C.Cleanup>>[] = [];
	const host = supervisor.bindHostSession({
		scope,
		authorizeLaunch() {},
		createRunner(context): FakeExecution {
			contexts.push(context);
			const result = deferred<C.TaskResult>();
			const cleanup = deferred<C.Cleanup>();
			results.push(result);
			cleanups.push(cleanup);
			return { result: result.promise, cleanup: cleanup.promise };
		},
	});
	const owner = value(supervisor.openTaskOwner(host, scope));
	const watches: { dispose(): void }[] = [];
	return { supervisor, owner, contexts, results, cleanups, watches };
}

type Harness = ReturnType<typeof harness>;

async function started(h: Harness) {
	const task = value(await h.supervisor.startAgentTask(h.owner, intent, randomUUID() as C.OperationId));
	const watch = value(h.supervisor.watchOwnerTasks(h.owner));
	h.watches.push(watch);
	const context = h.contexts.at(-1)!;
	let reports = 0;
	const report = (change: C.ActivityReport["change"]) => {
		value(context.reportActivity({ reportId: `r${++reports}`, change }));
		watch.drain();
		return watch.snapshot.tasks.at(-1)!;
	};
	return { task, watch, report };
}

/** Releases every task and watch, whatever an assertion found, so a failing case leaves no owner open behind it. */
async function closeAll(h: Harness): Promise<void> {
	for (const watch of h.watches) watch.dispose();
	for (const result of h.results) result.resolve({ kind: "cancelled", cause: "owner-close" });
	for (const cleanup of h.cleanups) cleanup.resolve({ kind: "reaped" });
	await h.supervisor.closeTaskOwner(h.owner, "session-close");
}

const inputNeeded = (requestId: string): Exclude<C.Attention, { kind: "none" }> => ({
	kind: "input-needed",
	requestId,
	prompt: "Proceed?",
	route: { sessionId: "s", promptId: requestId },
});

test("a task's record shows its latest action, model and metrics", async () => {
	const h = harness();
	try {
		const { watch, report } = await started(h);
		assert.deepEqual(report({ kind: "action", tool: "read", text: "a.ts" }).currentAction, {
			tool: "read",
			text: "a.ts",
		});
		const model = report({ kind: "model", model: "fast-model", thinking: "high" });
		assert.equal(model.model, "fast-model");
		assert.equal(model.thinking, "high");
		report({ kind: "metrics", elapsedMs: 5, toolCount: 2, tokenCount: 10 });
		// A report names only what changed: the counts it leaves out stay as they were.
		assert.deepEqual(report({ kind: "metrics", elapsedMs: 9 }).metrics, {
			elapsedMs: 9,
			toolCount: 2,
			tokenCount: 10,
		});
		assert.deepEqual(report({ kind: "metrics", tokenCount: 12 }).metrics, {
			elapsedMs: 9,
			toolCount: 2,
			tokenCount: 12,
		});
		watch.dispose();
	} finally {
		await closeAll(h);
	}
});

test("an action ends a task's quiet spell, and answering its question clears it, but not another question's answer", async () => {
	const h = harness();
	try {
		const { watch, report } = await started(h);
		assert.equal(
			report({ kind: "attention-set", attention: { kind: "no-recent-activity" } }).attention.kind,
			"no-recent-activity",
		);
		assert.deepEqual(report({ kind: "action", tool: "bash", text: "ls" }).attention, { kind: "none" });
		assert.equal(report({ kind: "attention-set", attention: inputNeeded("q1") }).attention.kind, "input-needed");
		// An action doesn't answer a question.
		assert.equal(report({ kind: "action", tool: "bash", text: "pwd" }).attention.kind, "input-needed");
		assert.equal(report({ kind: "attention-clear", requestId: "q0" }).attention.kind, "input-needed");
		assert.deepEqual(report({ kind: "attention-clear", requestId: "q1" }).attention, { kind: "none" });
		watch.dispose();
	} finally {
		await closeAll(h);
	}
});

test("a settled task needs no attention and shows its result's output, or the output it had", async () => {
	const h = harness();
	try {
		const first = await started(h);
		const asking = first.report({ kind: "attention-set", attention: inputNeeded("q1") });
		const output: C.OutputRef = { ...asking.output, byteCount: "42" };
		h.results[0]!.resolve({ kind: "completed", output });
		h.cleanups[0]!.resolve({ kind: "reaped" });
		await h.supervisor.waitForTask(first.task);
		first.watch.drain();
		const settled = first.watch.snapshot.tasks[0]!;
		assert.equal(settled.execution.kind, "settled");
		assert.deepEqual(settled.attention, { kind: "none" });
		assert.equal(settled.output.byteCount, "42");
		first.watch.dispose();

		const second = await started(h);
		const before = second.watch.snapshot.tasks.at(-1)!;
		h.results[1]!.resolve({ kind: "failed", code: "boom", message: "no output" });
		h.cleanups[1]!.resolve({ kind: "reaped" });
		await h.supervisor.waitForTask(second.task);
		second.watch.drain();
		const failed = second.watch.snapshot.tasks.at(-1)!;
		assert.equal(failed.execution.kind, "settled");
		assert.deepEqual(failed.output, before.output);
		second.watch.dispose();
	} finally {
		await closeAll(h);
	}
});

test("an owner that is closing shows so, and its unsettled tasks need no attention", async () => {
	const h = harness();
	const { watch, report } = await started(h);
	let closing: ReturnType<typeof h.supervisor.closeTaskOwner> | undefined;
	try {
		report({ kind: "attention-set", attention: inputNeeded("q1") });
		closing = h.supervisor.closeTaskOwner(h.owner, "session-close");
		watch.drain();
		assert.equal(watch.snapshot.state, "closing");
		assert.deepEqual(watch.snapshot.tasks[0]!.attention, { kind: "none" });
		h.results[0]!.resolve({ kind: "cancelled", cause: "owner-close" });
		h.cleanups[0]!.resolve({ kind: "reaped" });
		value(await closing);
		watch.drain();
		assert.equal(watch.snapshot.state, "closed");
	} finally {
		await closeAll(h);
		await closing;
	}
});
