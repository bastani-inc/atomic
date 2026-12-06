import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as native from "@bastani/atomic-natives";
import { afterEach, test, vi } from "vitest";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import { sleep } from "../helpers/runtime.js";

type NativeResult<T> = { ok: true; value: T } | { ok: false; error: native.TaskFailure };
function ok<T>(result: NativeResult<T>): T {
	assert.equal(result.ok, true, result.ok ? undefined : JSON.stringify(result.error));
	if (!result.ok) throw new Error("refused");
	return result.value;
}
const agentIntent = { kind: "agent" as const, agent: "worker", task: "work" };
/** How long a test waits, in steps of 10 ms, for something the native wake loop's 10 ms ticks bring about. */
const WAKE_WAIT_MS = 2_000;

function openOwner(actor: native.TaskSupervisor): native.OwnerLease {
	const scope: native.OwnerScope = { kind: "session", sessionId: randomUUID() };
	return ok(actor.openTaskOwner(actor.bindHostSession(scope), scope));
}

afterEach(() => {
	vi.restoreAllMocks();
});

test("a watcher of task changes is woken for its event after the journal dropped it, with no hint, and its drain resets (#7133)", async () => {
	const actor = new native.TaskSupervisor();
	const watched = openOwner(actor);
	const busy = openOwner(actor);
	const hints: (native.NativeEvent | null)[] = [];
	const watch = ok(actor.watchOwnerTaskChanges(watched, (hint) => void hints.push(hint)));
	// A `watchOwnerTasks` callback gets an event every time, as before: its host polls for what the journal dropped.
	const events: unknown[] = [];
	const polled = ok(actor.watchOwnerTasks(watched, (event: native.NativeEvent) => void events.push(event)));
	try {
		ok(actor.startAgentTask(watched, agentIntent, "mine"));
		// Many events of another owner, more than the bounded journal keeps, before the watchers drain.
		for (let index = 0; index < 2_000; index++) ok(actor.startAgentTask(busy, agentIntent, `busy-${index}`));
		for (let waited = 0; waited < WAKE_WAIT_MS && !hints.includes(null); waited += 10) await sleep(10);
		assert.ok(hints.includes(null), "a wake without a hint arrives for the dropped event");
		await sleep(50);
		assert.ok(!events.includes(null), "a watchOwnerTasks callback never gets null");
		assert.equal(ok(actor.ownerTasksChanged(watch.lease)), true);
		assert.equal(ok(actor.drainOwnerTasks(watch.lease)).reset, true, "the drain resets");
		assert.equal(ok(actor.ownerTasksChanged(watch.lease)), false);
		assert.equal(ok(actor.drainOwnerTasks(polled.lease)).reset, true, "a poll's drain resets too");
	} finally {
		actor.disposeSubscription(watch.lease);
		actor.disposeSubscription(polled.lease);
	}
});

test("an idle task subscription does not drain on a timer, and its owner's events still reach it (#7133)", async () => {
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: randomUUID() }, authorizeLaunch() {} });
	const drains = vi.spyOn(native.TaskSupervisor.prototype, "drainOwnerTasks");
	const watched = host.watchOwnerTasks();
	assert.ok(watched.ok);
	const subscription = watched.value;
	const reconciled: string[] = [];
	subscription.onReconcile = (_snapshot, events) => {
		for (const event of events) reconciled.push(event.payload.kind);
	};
	try {
		drains.mockClear();
		// Twenty of the 25 ms polls a subscription used to make, with nothing new for its owner.
		await sleep(500);
		assert.equal(drains.mock.calls.length, 0, "an idle subscription does not drain");
		const started = await host.startAgentTask(agentIntent, "work" as never, () => ({
			result: Promise.resolve({ kind: "failed" as const, code: "Done", message: "done" }),
			cleanup: Promise.resolve({ kind: "reaped" as const }),
		}));
		assert.ok(started.ok, "the task starts");
		for (let waited = 0; waited < WAKE_WAIT_MS && !reconciled.includes("task-admitted"); waited += 10)
			await sleep(10);
		assert.ok(reconciled.includes("task-admitted"), "the wake drains the owner's new event");
	} finally {
		subscription.dispose();
		await host.close("session-close");
	}
});
