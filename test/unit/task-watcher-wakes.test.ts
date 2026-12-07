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

/**
 * Makes the next drain that has events, of `lease` when given, carry events this host cannot read, as a native module
 * with a newer event schema would.
 */
function unreadableNextDrain(lease?: native.SubscriptionLease): void {
	const drain = native.TaskSupervisor.prototype.drainOwnerTasks;
	let pending = true;
	vi.spyOn(native.TaskSupervisor.prototype, "drainOwnerTasks").mockImplementation(function (
		this: native.TaskSupervisor,
		drained: native.SubscriptionLease,
	) {
		const result = drain.call(this, drained);
		if (!pending || !result.ok || result.value.events.length === 0 || (lease !== undefined && drained !== lease))
			return result;
		pending = false;
		const events = result.value.events.map((event) => ({ ...event, schemaVersion: 2 }));
		return { ok: true, value: { ...result.value, events } };
	});
}

const finishes = () => ({
	result: Promise.resolve({ kind: "failed" as const, code: "Done", message: "done" }),
	cleanup: Promise.resolve({ kind: "reaped" as const }),
});

test("a task subscription whose news check meets a drain it cannot apply keeps checking and catches up (#7133)", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: randomUUID() }, authorizeLaunch() {} });
	const opened = vi.spyOn(native.TaskSupervisor.prototype, "watchOwnerTaskChanges");
	const watched = host.watchOwnerTasks();
	assert.ok(watched.ok);
	const subscription = watched.value;
	const lease = ok(opened.mock.results.at(-1)?.value as NativeResult<native.NativeTaskSubscription>).lease;
	try {
		// The task's admission reaches the journal now; no wake can run before this test yields.
		const started = host.startAgentTask(agentIntent, "work" as never, finishes);
		unreadableNextDrain(lease);
		// The news check finds the admission, and its drain cannot apply it.
		vi.advanceTimersByTime(1_000);
		assert.match(subscription.failure?.message ?? "", /Unsupported native task event schema/);
		assert.equal(subscription.snapshot.tasks.length, 0);
		// The next check resets the subscription to the owner's tasks.
		vi.advanceTimersByTime(1_000);
		assert.equal(subscription.snapshot.tasks.length, 1, "the subscription has the task its failed drain carried");
		vi.useRealTimers();
		assert.ok((await started).ok, "the task starts");
	} finally {
		vi.useRealTimers();
		subscription.dispose();
		await host.close("session-close");
	}
});

test("task records that met a drain they could not apply read the owner's tasks again (#7133)", async () => {
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: randomUUID() }, authorizeLaunch() {} });
	try {
		assert.deepEqual(host.taskRecords(), []);
		const started = host.startAgentTask(agentIntent, "work" as never, finishes);
		unreadableNextDrain();
		assert.throws(() => host.taskRecords(), /Unsupported native task event schema/);
		assert.equal(host.taskRecords().length, 1, "the next read has the task the failed one carried");
		assert.ok((await started).ok, "the task starts");
	} finally {
		await host.close("session-close");
	}
});

/** Hides `method` from native task supervisors, as a native module loaded before an in-place update lacks it. */
function withoutNativeMethod(method: "markSubscriptionFailed" | "watchOwnerTaskChanges"): () => void {
	const prototype = native.TaskSupervisor.prototype as unknown as Record<string, unknown>;
	const kept = Object.getOwnPropertyDescriptor(prototype, method);
	Object.defineProperty(prototype, method, { value: undefined, configurable: true, writable: true });
	return () => {
		if (kept) Object.defineProperty(prototype, method, kept);
	};
}

test("a task subscription's news check drains only when its owner has news (#7133)", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: randomUUID() }, authorizeLaunch() {} });
	const opened = vi.spyOn(native.TaskSupervisor.prototype, "watchOwnerTaskChanges");
	const watched = host.watchOwnerTasks();
	assert.ok(watched.ok);
	const subscription = watched.value;
	const lease = ok(opened.mock.results.at(-1)?.value as NativeResult<native.NativeTaskSubscription>).lease;
	const drains = vi.spyOn(native.TaskSupervisor.prototype, "drainOwnerTasks");
	const drainsOfLease = () => drains.mock.calls.filter(([drained]) => drained === lease).length;
	try {
		// Three news checks with nothing new: no drain.
		vi.advanceTimersByTime(3_000);
		assert.equal(drainsOfLease(), 0, "a check without news does not drain");
		// The task's admission reaches the journal now; no wake can run before this test yields.
		const started = host.startAgentTask(agentIntent, "work" as never, finishes);
		vi.advanceTimersByTime(1_000);
		assert.equal(drainsOfLease(), 1, "the next check drains the news");
		assert.equal(subscription.snapshot.tasks.length, 1);
		vi.advanceTimersByTime(2_000);
		assert.equal(drainsOfLease(), 1, "and then nothing more until there is news again");
		vi.useRealTimers();
		assert.ok((await started).ok, "the task starts");
	} finally {
		vi.useRealTimers();
		subscription.dispose();
		await host.close("session-close");
	}
});

test("with a native module that cannot report news, a task subscription drains on its reconciliation poll (#7133)", async () => {
	const restore = withoutNativeMethod("watchOwnerTaskChanges");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: randomUUID() }, authorizeLaunch() {} });
	const opened = vi.spyOn(native.TaskSupervisor.prototype, "watchOwnerTasks");
	const watched = host.watchOwnerTasks();
	assert.ok(watched.ok);
	const subscription = watched.value;
	const lease = ok(opened.mock.results.at(-1)?.value as NativeResult<native.NativeTaskSubscription>).lease;
	const drains = vi.spyOn(native.TaskSupervisor.prototype, "drainOwnerTasks");
	const checks = vi.spyOn(native.TaskSupervisor.prototype, "ownerTasksChanged");
	try {
		// Its wakes miss events the bounded journal dropped, so it drains every 25 ms without asking first.
		vi.advanceTimersByTime(100);
		assert.equal(drains.mock.calls.filter(([drained]) => drained === lease).length, 4, "one drain per poll");
		assert.equal(checks.mock.calls.filter(([checked]) => checked === lease).length, 0, "no news check");
	} finally {
		vi.useRealTimers();
		subscription.dispose();
		await host.close("session-close");
		restore();
	}
});

test("with a native module that cannot mark a watcher failed, a drain the host cannot apply still fails with its own error (#7133)", async () => {
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: randomUUID() }, authorizeLaunch() {} });
	const opened = vi.spyOn(native.TaskSupervisor.prototype, "watchOwnerTaskChanges");
	const watched = host.watchOwnerTasks();
	assert.ok(watched.ok);
	const subscription = watched.value;
	const lease = ok(opened.mock.results.at(-1)?.value as NativeResult<native.NativeTaskSubscription>).lease;
	const restore = withoutNativeMethod("markSubscriptionFailed");
	try {
		const started = host.startAgentTask(agentIntent, "work" as never, finishes);
		unreadableNextDrain(lease);
		assert.throws(() => subscription.drain(), /Unsupported native task event schema/);
		restore();
		assert.ok((await started).ok, "the task starts");
	} finally {
		restore();
		subscription.dispose();
		await host.close("session-close");
	}
});

test("an owner whose watcher's host stopped draining it keeps at most 1,024 finished tasks once the watcher counts as stopped (#7133)", async () => {
	const actor = new native.TaskSupervisor();
	const owner = openOwner(actor);
	const finishOne = (operation: string) => {
		const task = ok(actor.startAgentTask(owner, agentIntent, operation));
		const runner = ok(actor.claimTaskRunner(task));
		ok(actor.reportRunnerOutcome(runner, { kind: "failed", code: "Done", message: "done" }));
		ok(actor.acknowledgeTaskCleanup(runner, { kind: "reaped" }));
	};
	const finishedKept = () => {
		const read = ok(actor.watchOwnerTasks(owner, () => {}, undefined, { readOnly: true }));
		actor.disposeSubscription(read.lease);
		return read.snapshot.tasks.length;
	};
	// One watcher whose host drains it on every wake, and one whose host stopped: its callback returns without draining.
	let drainedLease: native.SubscriptionLease | undefined;
	const drained = ok(
		actor.watchOwnerTaskChanges(owner, () => {
			if (drainedLease) actor.drainOwnerTasks(drainedLease);
		}),
	);
	drainedLease = drained.lease;
	const stuck = ok(actor.watchOwnerTaskChanges(owner, () => {}));
	try {
		for (let index = 0; index < 1_524; index++) finishOne(`burst-${index}`);
		assert.equal(
			finishedKept(),
			1_524,
			"while the stopped watcher is not yet counted as stopped, nothing it has not processed goes",
		);
		// Its callback keeps returning without a drain on every wake, every 10 ms; after about a second it counts as
		// stopped, and the next finish lets the oldest go down to the limit.
		let kept = finishedKept();
		for (let waited = 0; waited < 10_000 && kept > 1_024; waited += 100) {
			await sleep(100);
			finishOne(`later-${waited}`);
			kept = finishedKept();
		}
		assert.equal(kept, 1_024);
	} finally {
		actor.disposeSubscription(drained.lease);
		actor.disposeSubscription(stuck.lease);
	}
});

test("a wake's held drain that throws leaves the subscription's periodic check armed (#7111)", () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: randomUUID() }, authorizeLaunch() {} });
	const watched = host.watchOwnerTasks();
	assert.ok(watched.ok);
	const subscription = watched.value;
	try {
		const armed = vi.getTimerCount();
		assert.ok(armed >= 1, "the periodic check");
		subscription.drain();
		// A wake right after a drain is held, in the periodic check's place.
		subscription.wake(null);
		assert.equal(vi.getTimerCount(), armed, "the held drain takes the periodic check's place");
		vi.spyOn(native.TaskSupervisor.prototype, "drainOwnerTasks").mockImplementationOnce(() => {
			throw new Error("cannot read the drain");
		});
		// Past the spacing a held drain waits for (200 ms), short of the periodic check (1 s).
		assert.throws(() => vi.advanceTimersByTime(300), /cannot read the drain/);
		assert.equal(vi.getTimerCount(), armed, "the periodic check is armed again");
	} finally {
		subscription.dispose();
		vi.useRealTimers();
	}
});

test("under a steady stream of wakes, a task subscription drains at most five times a second, and a lone wake after it at once (#7111)", () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: randomUUID() }, authorizeLaunch() {} });
	const watched = host.watchOwnerTasks();
	assert.ok(watched.ok);
	const subscription = watched.value;
	try {
		const drains = vi.spyOn(native.TaskSupervisor.prototype, "drainOwnerTasks");
		// A wake every 10 ms for a second, as a hundred busy subagents' events bring.
		for (let elapsed = 0; elapsed < 1_000; elapsed += 10) {
			subscription.wake(null);
			vi.advanceTimersByTime(10);
		}
		assert.ok(drains.mock.calls.length <= 6, `${drains.mock.calls.length} drains in a second`);
		assert.ok(drains.mock.calls.length >= 4, `${drains.mock.calls.length} drains in a second`);
		// After a quiet spell, a wake drains at once.
		vi.advanceTimersByTime(500);
		const before = drains.mock.calls.length;
		subscription.wake(null);
		assert.equal(drains.mock.calls.length, before + 1, "a lone wake drains at once");
	} finally {
		subscription.dispose();
		vi.useRealTimers();
	}
});
