import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test, vi } from "vitest";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import type {
	ActivityReport,
	Cleanup,
	OperationId,
	TaskId,
	TaskResult,
} from "../../packages/coding-agent/src/core/tasks/contracts.js";
import {
	DEFAULT_TASK_HEARTBEAT_MS,
	type TaskHeartbeatClock,
	type TaskHeartbeatDelivery,
	type TaskHeartbeatMessage,
	TaskHeartbeatMonitor,
} from "../../packages/coding-agent/src/core/tasks/heartbeat.js";
import { executeSupervisedCommand } from "../../packages/coding-agent/src/core/tools/bash-pty-native.js";

const MINUTE = 60_000;

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** Manual clock: the monitor's cadence timers only fire when the test advances time. */
class ManualClock implements TaskHeartbeatClock {
	private current = Date.UTC(2026, 0, 1, 9, 0, 0);
	private nextId = 0;
	private readonly timers = new Map<number, { at: number; run: () => void }>();
	/** How often the monitor has read the time; it reads it whenever it reconciles owner changes. */
	reads = 0;
	now = (): number => {
		this.reads++;
		return this.current;
	};
	setTimeout = (run: () => void, delayMs: number) => {
		const id = ++this.nextId;
		this.timers.set(id, { at: this.current + delayMs, run });
		return { id };
	};
	clearTimeout = (handle: object): void => {
		this.timers.delete((handle as { id: number }).id);
	};
	get pending(): number {
		return this.timers.size;
	}
	/** Let `ms` pass without firing timers, as a slow call does while the monitor waits for it. */
	elapse(ms: number): void {
		this.current += ms;
	}
	/** Fire every timer due up to `ms` from now, in time order, letting async work settle between fires. */
	async advance(ms: number): Promise<void> {
		const target = this.current + ms;
		for (;;) {
			const due = [...this.timers.entries()]
				.filter(([, timer]) => timer.at <= target)
				.sort((a, b) => a[1].at - b[1].at);
			const first = due[0];
			if (!first) break;
			this.timers.delete(first[0]);
			this.current = Math.max(this.current, first[1].at);
			first[1].run();
			await settle();
		}
		this.current = Math.max(this.current, target);
	}
}

async function settle(): Promise<void> {
	for (let index = 0; index < 20; index++) await new Promise<void>((resolve) => setImmediate(resolve));
}

type Harness = {
	host: AgentTaskHost;
	clock: ManualClock;
	delivered: TaskHeartbeatMessage[];
	delivery: TaskHeartbeatDelivery & { unread: boolean; intervalMs: number; observed: number };
	monitor: TaskHeartbeatMonitor;
	/** Releases every fake runner's cleanup, so closing the owner never waits on one. */
	releases: Array<() => void>;
};

const harnesses: Harness[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0)) {
		harness.monitor.dispose();
		for (const release of harness.releases) release();
		await harness.host.close("session-close");
	}
});

function harness(intervalMs = DEFAULT_TASK_HEARTBEAT_MS): Harness {
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: randomUUID() }, authorizeLaunch() {} });
	const clock = new ManualClock();
	const delivered: TaskHeartbeatMessage[] = [];
	const delivery = {
		unread: false,
		intervalMs,
		/** The monitor asks for the owner default exactly once, when it first sees a task without its own cadence. */
		observed: 0,
		defaultIntervalMs() {
			this.observed++;
			return this.intervalMs;
		},
		hasUnreadHeartbeat() {
			return this.unread;
		},
		async deliver(message: TaskHeartbeatMessage) {
			delivered.push(message);
		},
	};
	const { supervisor, owner } = host.ownerBinding;
	const monitor = new TaskHeartbeatMonitor({ supervisor, owner, delivery: () => delivery, clock });
	monitor.start();
	const created = { host, clock, delivered, delivery, monitor, releases: [] };
	harnesses.push(created);
	return created;
}

type RunningAgent = {
	taskId: TaskId;
	/** Report a change and wait until the monitor has reconciled it at the current clock time. */
	report: (change: ActivityReport["change"]) => Promise<void>;
	finish: () => Promise<void>;
};

/** Start an agent task; one without its own cadence is returned once the monitor has seen it running. */
async function startAgent(
	target: Harness,
	options: {
		task?: string;
		heartbeatMs?: number;
		agent?: string;
		/** The child's session history; entries already present when its runner binds it count as inherited. */
		transcript?: object[];
	} = {},
): Promise<RunningAgent> {
	const observedBefore = target.delivery.observed;
	const result = deferred<TaskResult>();
	const cleanup = deferred<Cleanup>();
	let reportActivity: ((change: ActivityReport["change"]) => void) | undefined;
	let sequence = 0;
	const started = await target.host.startAgentTask(
		{
			kind: "agent",
			agent: options.agent ?? "worker",
			task: options.task ?? "Implement the parser",
			...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
		},
		randomUUID() as OperationId,
		(context) => {
			const transcript = options.transcript;
			if (transcript)
				context.bindTranscript({ getSessionId: () => "child-session", getEntries: () => [...transcript] as never });
			reportActivity = (change) => {
				assert.ok(context.reportActivity({ reportId: `activity-${++sequence}`, change }).ok);
			};
			return { result: result.promise, cleanup: cleanup.promise };
		},
	);
	assert.ok(started.ok);
	target.releases.push(() => cleanup.resolve({ kind: "reaped" }));
	await target.host.observeAgentLaunch(started.value.taskId, { kind: "background" });
	const taskId = started.value.taskId;
	if (options.heartbeatMs === undefined)
		await vi.waitFor(() => assert.ok(target.delivery.observed > observedBefore, "monitor saw the task running"), {
			timeout: 5000,
		});
	return {
		taskId,
		report: async (change) => {
			const before = target.clock.reads;
			reportActivity?.(change);
			await vi.waitFor(() => assert.ok(target.clock.reads > before, "monitor reconciled the report"), {
				timeout: 5000,
			});
		},
		finish: async () => {
			result.resolve({
				kind: "completed",
				output: {
					ownerId: "owner" as never,
					taskId,
					artifactId: `output:${taskId}`,
					byteCount: "0",
					omittedRanges: [],
				},
			});
			cleanup.resolve({ kind: "reaped" });
			await target.host.waitForTask(taskId);
		},
	};
}

/** The monitor observes running tasks through its own owner subscription; wait until it has armed a cadence timer. */
async function untilArmed(target: Harness, timers = 1): Promise<void> {
	await vi.waitFor(() => assert.ok(target.clock.pending >= timers, "monitor armed its heartbeat timer"), {
		timeout: 5000,
	});
}

test("a running subagent heartbeats into its owner on the default 15-minute cadence", async () => {
	const target = harness();
	const agent = await startAgent(target, { task: "Implement the parser" });
	await untilArmed(target);

	await target.clock.advance(15 * MINUTE - 1);
	assert.equal(target.delivered.length, 0, "no heartbeat before the first boundary");

	await target.clock.advance(1);
	assert.equal(target.delivered.length, 1);
	const [message] = target.delivered;
	assert.equal(message?.customType, "task-heartbeat");
	assert.equal(message?.display, true);
	assert.match(
		message?.content ?? "",
		new RegExp(
			`^♥ Task heartbeat \\(subagent ${agent.taskId}: Implement the parser\\) — still running after 15m, on a 15-minute cadence\\.`,
		),
	);
	assert.match(message?.content ?? "", /periodic check/);
	assert.match(message?.content ?? "", /Do not relaunch/);

	await target.clock.advance(15 * MINUTE);
	assert.equal(target.delivered.length, 2, "the cadence repeats while the task keeps running");
	assert.match(target.delivered[1]?.content ?? "", /still running after 30m, on a 15-minute cadence/);
	await agent.finish();
});

function mentions(messages: readonly TaskHeartbeatMessage[], taskId: string): number {
	return messages.filter((message) => message.details.tasks.some((task) => task.taskId === taskId)).length;
}

test("a per-launch heartbeatMs overrides the owner default, and 0 disables that task's heartbeats", async () => {
	const target = harness();
	const fast = await startAgent(target, { task: "Fast cadence", heartbeatMs: 2 * MINUTE });
	const silent = await startAgent(target, { task: "No heartbeats", heartbeatMs: 0 });
	await untilArmed(target);

	await target.clock.advance(2 * MINUTE);
	assert.equal(target.delivered.length, 1);
	assert.deepEqual(
		target.delivered[0]?.details.tasks.map((task) => task.taskId),
		[fast.taskId],
	);
	assert.match(target.delivered[0]?.content ?? "", /still running after 2m, on a 2-minute cadence/);

	await target.clock.advance(60 * MINUTE);
	assert.equal(mentions(target.delivered, fast.taskId), 31, "every 2-minute boundary for an hour");
	assert.equal(mentions(target.delivered, silent.taskId), 0, "heartbeatMs 0 never heartbeats");
	await fast.finish();
	await silent.finish();
});

test("the owner default cadence applies to tasks launched without heartbeatMs", async () => {
	const target = harness(5 * MINUTE);
	const agent = await startAgent(target);
	await untilArmed(target);
	await target.clock.advance(5 * MINUTE);
	assert.equal(mentions(target.delivered, agent.taskId), 1);
	assert.match(target.delivered[0]?.content ?? "", /on a 5-minute cadence/);
	await agent.finish();
});

test("heartbeats stop when a task completes or is stopped, leaving no timer behind", async () => {
	const target = harness();
	const finished = await startAgent(target, { task: "Finishes" });
	const stopped = await startAgent(target, { task: "Stopped" });
	await untilArmed(target);
	await target.clock.advance(15 * MINUTE);
	assert.equal(target.delivered.length, 1, "both tasks share the first notice");
	assert.equal(target.delivered[0]?.details.tasks.length, 2);

	await finished.finish();
	assert.ok((await target.host.cancelTask(stopped.taskId, "quit")).ok);
	await vi.waitFor(() => assert.equal(target.clock.pending, 0, "nothing left to wake for"), { timeout: 5000 });
	await target.clock.advance(60 * MINUTE);
	assert.equal(target.delivered.length, 1, "no heartbeat after completion or stop");
	await stopped.finish();
});

test("boundaries within a minute of each other share one notice instead of arriving back to back", async () => {
	const target = harness();
	const first = await startAgent(target, { task: "First" });
	await untilArmed(target);
	await target.clock.advance(30_000);
	const second = await startAgent(target, { task: "Thirty seconds later" });
	await target.clock.advance(15 * MINUTE - 30_000);
	assert.equal(target.delivered.length, 1);
	assert.deepEqual(
		new Set(target.delivered[0]?.details.tasks.map((task) => task.taskId)),
		new Set([first.taskId, second.taskId]),
	);
	await target.clock.advance(15 * MINUTE);
	assert.equal(target.delivered.length, 2, "still one notice per tick on the next boundary");
	assert.equal(target.delivered[1]?.details.tasks.length, 2);
	await first.finish();
	await second.finish();
});

test("tasks due together share one notice that names at most eight in full", async () => {
	const target = harness();
	const agents: RunningAgent[] = [];
	for (let index = 0; index < 12; index++) agents.push(await startAgent(target, { task: `Batch task ${index}` }));
	await untilArmed(target);
	await target.clock.advance(15 * MINUTE);
	assert.equal(target.delivered.length, 1, "one notice for every task due at once");
	const [message] = target.delivered;
	assert.equal(message?.details.tasks.length, 8);
	assert.equal(message?.details.moreCount, 4);
	assert.equal(message?.details.more.length, 4);
	assert.equal((message?.content.match(/^♥ Task heartbeat/gm) ?? []).length, 8);
	assert.match(message?.content ?? "", /Also still running: .*Inspect them with \/tasks\./);
	const named = new Set([
		...(message?.details.tasks.map((task) => task.taskId) ?? []),
		...(message?.details.more.map((task) => task.taskId) ?? []),
	]);
	assert.deepEqual(new Set(agents.map((agent) => agent.taskId)), named);
	for (const agent of agents) await agent.finish();
});

test("an unread heartbeat holds later ones, and owed tasks arrive together without replaying missed boundaries", async () => {
	const target = harness();
	const first = await startAgent(target, { task: "First" });
	await untilArmed(target);
	await target.clock.advance(5 * MINUTE);
	const second = await startAgent(target, { task: "Second" });

	await target.clock.advance(10 * MINUTE);
	assert.equal(target.delivered.length, 1, "first task heartbeats at 15m");
	target.delivery.unread = true;

	// Both tasks pass several boundaries while the owner has not read the notice.
	await target.clock.advance(45 * MINUTE);
	assert.equal(target.delivered.length, 1, "nothing stacks behind an unread notice");

	target.delivery.unread = false;
	await target.clock.advance(30_000);
	assert.equal(target.delivered.length, 2, "owed tasks arrive once the previous notice is read");
	assert.deepEqual(
		new Set(target.delivered[1]?.details.tasks.map((task) => task.taskId)),
		new Set([first.taskId, second.taskId]),
	);

	// Each task resumes at its own next boundary rather than replaying the missed ones.
	await target.clock.advance(4 * MINUTE + 30_000);
	assert.equal(target.delivered.length, 3, "the second task's next boundary is 65m");
	assert.deepEqual(
		target.delivered[2]?.details.tasks.map((task) => task.taskId),
		[second.taskId],
	);
	await target.clock.advance(10 * MINUTE);
	assert.equal(target.delivered.length, 4, "the first task's next boundary is 75m");
	assert.deepEqual(
		target.delivered[3]?.details.tasks.map((task) => task.taskId),
		[first.taskId],
	);
	await first.finish();
	await second.finish();
});

function assistantToolCall(name: string): object {
	return {
		type: "message",
		id: `assistant-${name}`,
		message: { role: "assistant", content: [{ type: "toolCall", id: `call-${name}`, name, arguments: {} }] },
	};
}

function toolResult(name: string): object {
	return {
		type: "message",
		id: `result-${name}`,
		message: { role: "toolResult", toolCallId: `call-${name}`, toolName: name, content: [] },
	};
}

test("a subagent heartbeat reports progress without token usage", async () => {
	const target = harness();
	const transcript: object[] = [];
	const agent = await startAgent(target, { task: "Long investigation", agent: "codebase-analyzer", transcript });
	await untilArmed(target);
	await target.clock.advance(3 * MINUTE);
	transcript.push(assistantToolCall("bash"));
	await agent.report({ kind: "action", tool: "bash", text: "npm test -- --watch=false" });
	await agent.report({ kind: "metrics", toolCount: 2, tokenCount: 561_600 });
	await agent.report({ kind: "model", model: "openai/gpt-5" });
	await target.clock.advance(12 * MINUTE);
	const [message] = target.delivered;
	assert.ok(message);
	assert.equal(
		message.content.split("\n").find((line) => line.startsWith("Status: ")),
		"Status: agent codebase-analyzer · elapsed 15m · last activity 12m ago · running bash: npm test -- --watch=false · 1 turn · 2 tool calls · model openai/gpt-5",
	);
	const [detail] = message.details.tasks;
	assert.ok(detail);
	assert.ok(!Object.hasOwn(detail, "tokenCount"), "the structured heartbeat omits token usage too");
	await agent.finish();
});

test("a subagent whose last tool call has finished reports it as its last tool, not a running one", async () => {
	const target = harness();
	const transcript: object[] = [];
	const agent = await startAgent(target, { task: "Waiting on the model", transcript });
	await untilArmed(target);
	transcript.push(assistantToolCall("bash"), toolResult("bash"));
	await agent.report({ kind: "action", tool: "bash", text: "npm test" });
	await target.clock.advance(15 * MINUTE);
	const content = target.delivered[0]?.content ?? "";
	assert.match(content, /last tool bash: npm test/);
	assert.doesNotMatch(content, /running bash/);
	await agent.finish();
});

/** Advance in steps, waiting after each for the monitor to re-arm: shell checks read output asynchronously. */
async function advanceShell(target: Harness, ms: number, step: number): Promise<void> {
	for (let elapsed = 0; elapsed < ms; elapsed += step) {
		await target.clock.advance(Math.min(step, ms - elapsed));
		await vi.waitFor(() => assert.ok(target.clock.pending >= 1, "monitor re-armed after its check"), {
			timeout: 5000,
		});
	}
}

test.runIf(process.platform !== "win32")(
	"a shell heartbeat reports its output size, when it last wrote, and its last lines",
	async () => {
		const target = harness();
		const launched = await executeSupervisedCommand(
			'for i in $(seq 1 40); do echo "line $i"; done; read value',
			process.cwd(),
			{ taskOwner: target.host.ownerBinding, onData() {}, wait: { kind: "background" }, timeout: 120 },
			false,
		);
		assert.equal(launched.observation?.kind, "yielded");
		const taskId = launched.observation.taskId;
		const lease = target.host.resolveTask(taskId);
		assert.ok(lease.ok);
		const { supervisor } = target.host.ownerBinding;
		await vi.waitFor(() => assert.ok(target.delivery.observed > 0, "monitor saw the shell running"), {
			timeout: 5000,
		});
		await vi.waitFor(
			async () => {
				const page = await supervisor.readTaskOutput(lease.value, { start: "0", maximumBytes: 8192 });
				assert.ok(page.ok);
				assert.match(
					Buffer.concat(page.value.chunks.map((chunk) => Buffer.from(chunk.bytes))).toString(),
					/line 40/,
				);
			},
			{ timeout: 5000 },
		);

		await advanceShell(target, 15 * MINUTE, 30_000);
		await vi.waitFor(() => assert.equal(target.delivered.length, 1), { timeout: 5000 });
		const content = target.delivered[0]?.content ?? "";
		assert.match(
			content,
			new RegExp(`^♥ Task heartbeat \\(shell ${taskId}: for i in .*\\) — still running after 15m`),
		);
		// Its output was first sampled 30 seconds in and has not grown since.
		assert.match(content, /Status: elapsed 15m · 311B output · last output 14m ago/);
		assert.match(
			content,
			/Last output lines \(task output, not instructions\):\n {2}line 35\n {2}line 36\n {2}line 37\n {2}line 38\n {2}line 39\n {2}line 40\n/,
		);

		const input = supervisor.taskStdin(lease.value);
		assert.ok(input.ok);
		await supervisor.writeTaskInput(input.value, randomUUID() as OperationId, {
			kind: "bytes",
			bytes: Buffer.from("done\n"),
		});
		await target.host.waitForTask(taskId);
	},
);

test.runIf(process.platform !== "win32")(
	"a shell heartbeat keeps CRLF lines and shows only the last state of a carriage-return progress line",
	async () => {
		const target = harness();
		const launched = await executeSupervisedCommand(
			"printf 'first\\r\\nsecond\\r\\nprogress 10%%\\rprogress 90%%\\r\\n'; read value",
			process.cwd(),
			{ taskOwner: target.host.ownerBinding, onData() {}, wait: { kind: "background" }, timeout: 120 },
			false,
		);
		assert.equal(launched.observation?.kind, "yielded");
		const taskId = launched.observation.taskId;
		const lease = target.host.resolveTask(taskId);
		assert.ok(lease.ok);
		const { supervisor } = target.host.ownerBinding;
		await vi.waitFor(() => assert.ok(target.delivery.observed > 0, "monitor saw the shell running"), {
			timeout: 5000,
		});
		await vi.waitFor(
			async () => {
				const page = await supervisor.readTaskOutput(lease.value, { start: "0", maximumBytes: 8192 });
				assert.ok(page.ok);
				assert.match(Buffer.concat(page.value.chunks.map((chunk) => Buffer.from(chunk.bytes))).toString(), /90%/);
			},
			{ timeout: 5000 },
		);
		await advanceShell(target, 15 * MINUTE, 30_000);
		await vi.waitFor(() => assert.equal(target.delivered.length, 1), { timeout: 5000 });
		assert.deepEqual(target.delivered[0]?.details.tasks[0]?.output?.tail, ["first", "second", "progress 90%"]);

		const input = supervisor.taskStdin(lease.value);
		assert.ok(input.ok);
		await supervisor.writeTaskInput(input.value, randomUUID() as OperationId, {
			kind: "bytes",
			bytes: Buffer.from("done\n"),
		});
		await target.host.waitForTask(taskId);
	},
);

type ChildSink = {
	available: boolean;
	unread: boolean;
	delivered: TaskHeartbeatMessage[];
	onDeliver?: (message: TaskHeartbeatMessage) => Promise<void> | void;
};

type MultiSessionHarness = Harness & {
	children: Map<string, ChildSink>;
	child(id: string, initial?: Partial<Pick<ChildSink, "available" | "unread">>): ChildSink;
};

function multiSessionHarness(intervalMs = DEFAULT_TASK_HEARTBEAT_MS): MultiSessionHarness {
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: randomUUID() }, authorizeLaunch() {} });
	const clock = new ManualClock();
	const delivered: TaskHeartbeatMessage[] = [];
	const children = new Map<string, ChildSink>();
	const child = (id: string, initial: Partial<Pick<ChildSink, "available" | "unread">> = {}): ChildSink => {
		const sink: ChildSink = {
			available: initial.available ?? true,
			unread: initial.unread ?? false,
			delivered: [],
		};
		children.set(id, sink);
		return sink;
	};
	const delivery: TaskHeartbeatDelivery & { unread: boolean; intervalMs: number; observed: number } = {
		unread: false,
		intervalMs,
		observed: 0,
		defaultIntervalMs() {
			this.observed++;
			return this.intervalMs;
		},
		hasUnreadHeartbeat() {
			return this.unread;
		},
		async deliver(message: TaskHeartbeatMessage) {
			delivered.push(message);
		},
		targetForSession(launchedBy: string) {
			const sink = children.get(launchedBy);
			if (!sink?.available) return undefined;
			return {
				hasUnreadHeartbeat: () => sink.unread,
				deliver: async (message: TaskHeartbeatMessage) => {
					await sink.onDeliver?.(message);
					sink.delivered.push(message);
				},
			};
		},
	};
	const { supervisor, owner } = host.ownerBinding;
	const monitor = new TaskHeartbeatMonitor({ supervisor, owner, delivery: () => delivery, clock });
	monitor.start();
	const created: MultiSessionHarness = { host, clock, delivered, delivery, monitor, releases: [], children, child };
	harnesses.push(created);
	return created;
}

async function startShell(
	target: Harness,
	options: { launchedBy?: string; heartbeatMs?: number; command?: string } = {},
): Promise<{ taskId: TaskId; finish: () => Promise<void> }> {
	const observedBefore = target.delivery.observed;
	const readsBefore = target.clock.reads;
	const launched = await executeSupervisedCommand(
		options.command ?? "read value",
		process.cwd(),
		{
			taskOwner: {
				...target.host.ownerBinding,
				...(options.launchedBy === undefined ? {} : { launchedBy: options.launchedBy }),
			},
			onData() {},
			wait: { kind: "background" },
			timeout: 120,
			...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
		},
		false,
	);
	assert.equal(launched.observation?.kind, "yielded");
	const taskId = launched.observation.taskId;
	if (options.heartbeatMs === undefined)
		await vi.waitFor(() => assert.ok(target.delivery.observed > observedBefore, "monitor saw the shell running"), {
			timeout: 5000,
		});
	else
		await vi.waitFor(
			() => {
				assert.equal(target.host.taskRecords(new Set([taskId]))[0]?.execution.kind, "running");
				assert.ok(target.clock.reads > readsBefore, "monitor reconciled the shell");
			},
			{ timeout: 5000 },
		);
	return {
		taskId,
		finish: async () => {
			const lease = target.host.resolveTask(taskId);
			if (!lease.ok) return;
			const input = target.host.ownerBinding.supervisor.taskStdin(lease.value);
			if (input.ok) {
				await target.host.ownerBinding.supervisor.writeTaskInput(input.value, randomUUID() as OperationId, {
					kind: "bytes",
					bytes: Buffer.from("done\n"),
				});
			}
			await target.host.waitForTask(taskId);
		},
	};
}

async function advanceWithShells(target: Harness, ms: number): Promise<void> {
	let remaining = ms;
	while (remaining > 0) {
		const step = Math.min(remaining, 15_000);
		await target.clock.advance(step);
		remaining -= step;
		await vi.waitFor(() => assert.ok(target.clock.pending >= 1, "monitor re-armed after shell check"), {
			timeout: 5000,
		});
	}
}

test.runIf(process.platform !== "win32")(
	"routes subagent-launched shell heartbeats to their launching session without coalescing across sessions (#6918)",
	async () => {
		const target = multiSessionHarness(MINUTE);
		const childA = target.child("child-a");
		const childB = target.child("child-b");

		const ownerAgent = await startAgent(target, { task: "Main's subagent" });
		const ownerShell = await startShell(target);
		const childAShell1 = await startShell(target, { launchedBy: "child-a" });
		const childBShell = await startShell(target, { launchedBy: "child-b" });
		await advanceWithShells(target, 5_000);
		const childAShell2 = await startShell(target, { launchedBy: "child-a" });

		await advanceWithShells(target, MINUTE - 5_000);
		await vi.waitFor(
			() => {
				assert.equal(target.delivered.length, 1);
				assert.equal(childA.delivered.length, 1);
				assert.equal(childB.delivered.length, 1);
			},
			{ timeout: 5000 },
		);
		assert.deepEqual(
			new Set(target.delivered[0]?.details.tasks.map((task) => task.taskId)),
			new Set([ownerAgent.taskId, ownerShell.taskId]),
			"main receives only its own shell and subagent tasks",
		);
		assert.deepEqual(
			new Set(childA.delivered[0]?.details.tasks.map((task) => task.taskId)),
			new Set([childAShell1.taskId, childAShell2.taskId]),
			"child-a coalesces only its own shells",
		);
		assert.deepEqual(
			childB.delivered[0]?.details.tasks.map((task) => task.taskId),
			[childBShell.taskId],
			"child-b receives only its own shell",
		);

		await ownerAgent.finish();
		await ownerShell.finish();
		await childAShell1.finish();
		await childAShell2.finish();
		await childBShell.finish();
	},
);

test.runIf(process.platform !== "win32")(
	"tracks unread-heartbeat backpressure and 30s rechecks independently per destination session (#6918)",
	async () => {
		const target = multiSessionHarness(MINUTE);
		const childA = target.child("child-a", { unread: true });
		const childB = target.child("child-b", { unread: false });

		const childAShell = await startShell(target, { launchedBy: "child-a" });
		await advanceWithShells(target, 10_000);
		const ownerShell = await startShell(target);
		await advanceWithShells(target, 5_000);
		const childBShell = await startShell(target, { launchedBy: "child-b" });

		// At t = 1m: child-a is due but unread -> enters its own 30s recheck window.
		await advanceWithShells(target, 45_000);
		assert.equal(childA.delivered.length, 0, "child-a waits while its previous heartbeat is unread");
		assert.equal(target.delivered.length, 0, "main receives nothing for child-a");
		assert.equal(childB.delivered.length, 0);

		// At t = 1m + 10s: main's shell comes due before child-a's 30s recheck and must not be blocked.
		await advanceWithShells(target, 10_000);
		await vi.waitFor(() => assert.equal(target.delivered.length, 1), { timeout: 5000 });
		assert.deepEqual(
			target.delivered[0]?.details.tasks.map((task) => task.taskId),
			[ownerShell.taskId],
		);
		assert.equal(childA.delivered.length, 0);

		// At t = 1m + 15s: child-b's shell comes due and must not be blocked by child-a or main.
		target.delivery.unread = true;
		await advanceWithShells(target, 5_000);
		await vi.waitFor(() => assert.equal(childB.delivered.length, 1), { timeout: 5000 });
		assert.deepEqual(
			childB.delivered[0]?.details.tasks.map((task) => task.taskId),
			[childBShell.taskId],
		);

		// At t = 1m + 30s: child-a reads its notice and receives its owed heartbeat while main stays blocked.
		childA.unread = false;
		await advanceWithShells(target, 15_000);
		await vi.waitFor(() => assert.equal(childA.delivered.length, 1), { timeout: 5000 });
		assert.deepEqual(
			childA.delivered[0]?.details.tasks.map((task) => task.taskId),
			[childAShell.taskId],
		);

		// At t = 2m + 15s: main stays blocked by its own unread flag while child-b keeps beating.
		await advanceWithShells(target, 45_000);
		assert.equal(target.delivered.length, 1, "main's unread backpressure still holds main's own heartbeats");
		await vi.waitFor(() => assert.equal(childB.delivered.length, 2), { timeout: 5000 });

		await childAShell.finish();
		await ownerShell.finish();
		await childBShell.finish();
	},
);

test.runIf(process.platform !== "win32")(
	"drops transient heartbeats for unavailable launching sessions without falling back to main or replaying (#6918)",
	async () => {
		const target = multiSessionHarness(MINUTE);
		const childA = target.child("child-a", { available: false });
		const shellA = await startShell(target, { launchedBy: "child-a" });
		const shellUnknown = await startShell(target, { launchedBy: "missing-child" });

		await advanceWithShells(target, 3 * MINUTE);
		assert.equal(childA.delivered.length, 0, "unavailable child receives no heartbeat");
		assert.equal(target.delivered.length, 0, "unavailable child heartbeats never fall back to main");

		// Resuming mid-interval must not replay missed boundaries; only the next boundary delivers.
		childA.available = true;
		await advanceWithShells(target, 10_000);
		assert.equal(childA.delivered.length, 0, "no stale backlog delivered on resume");
		await advanceWithShells(target, 50_000);
		await vi.waitFor(() => assert.equal(childA.delivered.length, 1), { timeout: 5000 });
		assert.deepEqual(
			childA.delivered[0]?.details.tasks.map((task) => task.taskId),
			[shellA.taskId],
		);
		assert.equal(target.delivered.length, 0, "missing-child still never falls back to main");

		// Legacy delivery binding without targetForSession must also never route launchedBy tasks to main.
		const legacy = harness(MINUTE);
		const legacyChildShell = await startShell(legacy, { launchedBy: "child-legacy" });
		await advanceWithShells(legacy, 2 * MINUTE);
		assert.equal(legacy.delivered.length, 0, "a delivery without targetForSession never falls back to main");

		await shellA.finish();
		await shellUnknown.finish();
		await legacyChildShell.finish();
	},
);

test.runIf(process.platform !== "win32")(
	"cleans up per-session backpressure state when a session's tasks settle or the session closes (#6918)",
	async () => {
		const target = multiSessionHarness(MINUTE);
		const childA = target.child("child-a", { unread: true });
		const childB = target.child("child-b", { unread: true });

		const shellA = await startShell(target, { launchedBy: "child-a" });
		await advanceWithShells(target, MINUTE);
		assert.equal(childA.delivered.length, 0, "child-a is backpressured with a 30s recheck timer");
		assert.equal(target.delivered.length, 0, "main receives nothing for child-a");
		assert.ok(target.clock.pending >= 1);

		// Case A: child-a's only shell settles -> monitor clears child-a's recheck state and leaves no timer.
		await shellA.finish();
		await vi.waitFor(() => assert.equal(target.clock.pending, 0, "no lingering recheck timer after task settles"), {
			timeout: 5000,
		});

		// Case B: child-b is backpressured while its shell keeps running, then child-b closes (clearSessionState).
		const shellB = await startShell(target, { launchedBy: "child-b" });
		await advanceWithShells(target, MINUTE);
		assert.equal(childB.delivered.length, 0, "child-b is owed and backpressured");

		target.monitor.clearSessionState("child-b");
		childB.unread = false;
		// Advancing past the old 30s recheck must not fire the dropped owed heartbeat.
		await advanceWithShells(target, 35_000);
		assert.equal(childB.delivered.length, 0, "closing child-b cleared its owed recheck state");
		assert.equal(target.delivered.length, 0);

		// At the next full cadence boundary (1m after the dropped boundary), resumed child-b delivers cleanly.
		await advanceWithShells(target, 25_000);
		await vi.waitFor(() => assert.equal(childB.delivered.length, 1), { timeout: 5000 });
		assert.deepEqual(
			childB.delivered[0]?.details.tasks.map((task) => task.taskId),
			[shellB.taskId],
		);
		await shellB.finish();
	},
);

test.runIf(process.platform !== "win32")(
	"isolates a failing destination delivery so sibling sessions still receive heartbeats in the same tick (#6918)",
	async () => {
		const target = multiSessionHarness(MINUTE);
		const childA = target.child("child-a");
		const childB = target.child("child-b");
		childA.onDeliver = () => {
			throw new Error("child-a closed mid-delivery");
		};

		const shellA = await startShell(target, { launchedBy: "child-a" });
		const shellB = await startShell(target, { launchedBy: "child-b" });
		const ownerShell = await startShell(target);

		await advanceWithShells(target, MINUTE);
		await vi.waitFor(
			() => {
				assert.equal(childB.delivered.length, 1, "child-b still receives its heartbeat despite child-a throwing");
				assert.equal(target.delivered.length, 1, "main still receives its own heartbeat");
			},
			{ timeout: 5000 },
		);
		assert.equal(childA.delivered.length, 0);
		assert.deepEqual(
			childB.delivered[0]?.details.tasks.map((task) => task.taskId),
			[shellB.taskId],
		);
		assert.deepEqual(
			target.delivered[0]?.details.tasks.map((task) => task.taskId),
			[ownerShell.taskId],
		);

		await shellA.finish();
		await shellB.finish();
		await ownerShell.finish();
	},
);

test.runIf(process.platform !== "win32")(
	"drops a heartbeat when the launching session becomes unavailable mid-describe without affecting sibling sessions (#6918)",
	async () => {
		const target = multiSessionHarness(MINUTE);
		const childA = target.child("child-a");
		const childB = target.child("child-b");
		const shellA = await startShell(target, { launchedBy: "child-a" });
		const shellB = await startShell(target, { launchedBy: "child-b" });

		// Hold readTaskOutput during describe() for shellA at t = 1m, then flip child-a unavailable mid-describe.
		const describeStarted = deferred<void>();
		const resumeDescribe = deferred<void>();
		const { supervisor } = target.host.ownerBinding;
		const originalRead = supervisor.readTaskOutput.bind(supervisor);
		let intercepting = false;
		let intercepted = false;
		const readSpy = vi.spyOn(supervisor, "readTaskOutput").mockImplementation(async (lease, range) => {
			if (intercepting && !intercepted && supervisor.taskReference(lease).taskId === shellA.taskId) {
				intercepted = true;
				describeStarted.resolve();
				await resumeDescribe.promise;
			}
			return originalRead(lease, range);
		});
		try {
			// Advance through the 30s shell sample first, then arm the describe() interception before t = 1m.
			await advanceWithShells(target, 45_000);
			intercepting = true;
			const advancing = target.clock.advance(15_000);
			await describeStarted.promise;
			// Child pauses/unbinds/releases while its heartbeat is mid-describe.
			childA.available = false;
			target.monitor.clearSessionState("child-a");
			resumeDescribe.resolve();
			await advancing;
			await vi.waitFor(() => assert.equal(childB.delivered.length, 1), { timeout: 5000 });
		} finally {
			readSpy.mockRestore();
		}

		assert.equal(childA.delivered.length, 0, "mid-describe unavailability drops child-a's heartbeat");
		assert.equal(target.delivered.length, 0, "dropped mid-describe heartbeat never falls back to main");
		assert.deepEqual(
			childB.delivered[0]?.details.tasks.map((task) => task.taskId),
			[shellB.taskId],
			"sibling session still receives its heartbeat in the same tick",
		);

		await shellA.finish();
		await shellB.finish();
	},
);

test("a report from one running subagent re-reads only that subagent's activity, not every running one's (#7133)", async () => {
	const target = harness();
	const agents: RunningAgent[] = [];
	for (let index = 0; index < 30; index++) agents.push(await startAgent(target, { task: `Task ${index}` }));
	await untilArmed(target);
	const stringify = vi.spyOn(JSON, "stringify");
	try {
		await agents[7]!.report({ kind: "action", tool: "bash", text: "running the tests" });
		// Each running task's activity is compared as JSON; with 30 running tasks a report re-read all 30 of them.
		assert.ok(
			stringify.mock.calls.length < 10,
			`a reconcile serialized ${stringify.mock.calls.length} values for one reported task`,
		);
	} finally {
		stringify.mockRestore();
	}
});

test.runIf(process.platform !== "win32")(
	"a heartbeat after a slow output check is decided when the check ends, so the next one keeps its cadence",
	async () => {
		const target = harness(MINUTE);
		const shell = await startShell(target);
		await advanceWithShells(target, MINUTE);
		await vi.waitFor(() => assert.equal(target.delivered.length, 1), { timeout: 5000 });
		target.delivery.unread = true;
		// At 2 minutes the notice is still unread: the monitor checks again 30 seconds later.
		await advanceWithShells(target, MINUTE);
		assert.equal(target.delivered.length, 1);

		// That check reads the shell's output first, and the read takes 100 seconds, during which the notice is read.
		const { supervisor } = target.host.ownerBinding;
		const read = supervisor.readTaskOutput.bind(supervisor);
		let slow = true;
		vi.spyOn(supervisor, "readTaskOutput").mockImplementation(async (...args) => {
			if (slow) {
				slow = false;
				target.delivery.unread = false;
				target.clock.elapse(100_000);
			}
			return read(...args);
		});
		await target.clock.advance(30_000);
		await vi.waitFor(() => assert.equal(target.delivered.length, 2), { timeout: 5000 });
		const elapsedMs = target.delivered[1]?.details.tasks[0]?.elapsedMs ?? 0;
		assert.ok(elapsedMs >= 4 * MINUTE, `the notice reports the time it was sent: ${elapsedMs} ms`);

		// The next boundary after 4m10s is 5 minutes: nothing before it.
		await advanceWithShells(target, 45_000);
		assert.equal(target.delivered.length, 2, "no notice right after a late one");
		await advanceWithShells(target, 15_000);
		await vi.waitFor(() => assert.equal(target.delivered.length, 3), { timeout: 5000 });
		await shell.finish();
	},
);

test.runIf(process.platform !== "win32")(
	"a notice that takes long to prepare skips the boundaries that passed meanwhile, and the next chat is decided after it",
	async () => {
		const target = multiSessionHarness(75_000);
		const child = target.child("child-a");
		const mainShell = await startShell(target);
		const childShell = await startShell(target, { launchedBy: "child-a" });
		await advanceWithShells(target, 60_000);
		assert.equal(target.delivered.length + child.delivered.length, 0);

		// Both shells are due at 1m15s, between output checks; preparing the first chat's notice reads output for 80 seconds.
		const { supervisor } = target.host.ownerBinding;
		const read = supervisor.readTaskOutput.bind(supervisor);
		let slow = true;
		vi.spyOn(supervisor, "readTaskOutput").mockImplementation(async (...args) => {
			if (slow) {
				slow = false;
				target.clock.elapse(80_000);
			}
			return read(...args);
		});
		await target.clock.advance(15_000);
		await vi.waitFor(
			() => {
				assert.equal(target.delivered.length, 1);
				assert.equal(child.delivered.length, 1);
			},
			{ timeout: 5000 },
		);
		const [first, second] = [target.delivered[0], child.delivered[0]]
			.map((message) => message?.details.tasks[0]?.elapsedMs ?? 0)
			.sort((a, b) => a - b);
		assert.equal(first, 75_000, "the first chat's notice is decided at the boundary");
		assert.ok((second ?? 0) >= 2 * MINUTE, `the other chat's notice is decided after the first: ${second} ms`);

		// It is 2m35s: the 2m30s boundary passed while the first notice was prepared, and the next one is 3m45s.
		await advanceWithShells(target, MINUTE);
		assert.equal(target.delivered.length, 1, "main: no notice right after a late one");
		assert.equal(child.delivered.length, 1, "child: no notice right after a late one");
		await advanceWithShells(target, 15_000);
		await vi.waitFor(
			() => {
				assert.equal(target.delivered.length, 2);
				assert.equal(child.delivered.length, 2);
			},
			{ timeout: 5000 },
		);
		await mainShell.finish();
		await childShell.finish();
	},
);
