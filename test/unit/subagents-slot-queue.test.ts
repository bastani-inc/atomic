import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@bastani/atomic";
import { afterEach, describe, test, vi } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import type { TaskId } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agents.js";
import { renderSubagentToolCall } from "../../packages/subagents/src/extension/tool-rendering.js";
import { listSubagentIntercomChildren } from "../../packages/subagents/src/runs/foreground/intercom-children.js";
import { bindSubagentChildOwner } from "../../packages/subagents/src/runs/foreground/subagent-child-owner.js";
import { subagentChildId } from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import {
	restoreSubagentChild,
	restoreSubagentChildren,
} from "../../packages/subagents/src/runs/foreground/subagent-child-restore.js";
import { createSubagentExecutor } from "../../packages/subagents/src/runs/foreground/subagent-executor.js";
import {
	MAX_EAGER_WORKTREE_TASKS,
	MAX_EXPANDED_TASKS_PER_CALL,
	normalizeRepeatedParallelCounts,
} from "../../packages/subagents/src/runs/foreground/subagent-executor-input.js";
import { prepareNamedWorktrees } from "../../packages/subagents/src/runs/foreground/subagent-executor-worktree.js";
import {
	runAgentTask,
	stopQueuedSubagentChild,
	subagentRunSchedule,
	takeStoppedQueuedSubagentChild,
} from "../../packages/subagents/src/runs/foreground/task-execution.js";
import * as namedWorktree from "../../packages/subagents/src/runs/shared/named-worktree.js";
import {
	composeExecutionSchedulers,
	createExecutionScheduler,
} from "../../packages/subagents/src/runs/shared/parallel-utils.js";
import {
	machineSubagentLimit,
	ProcessSubagentSlotPool,
	resetSharedSubagentSlotPoolForTests,
	SubagentSlotQueue,
	setSharedSubagentSlotPoolForTests,
	sharedSubagentSlotPool,
	subagentStartBatchSize,
} from "../../packages/subagents/src/runs/shared/subagent-slots.js";
import {
	resolveTopLevelParallelMaxTasks,
	type SingleResult,
	type SubagentState,
} from "../../packages/subagents/src/shared/types.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	resetSharedSubagentSlotPoolForTests();
	while (cleanups.length > 0) {
		await cleanups.pop()!();
	}
});

function makeAgent(name: string, defaultContext?: "fresh" | "fork"): AgentConfig {
	return {
		name,
		description: "test worker",
		systemPrompt: "work",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		source: "builtin",
		filePath: `/tmp/${name}.md`,
		...(defaultContext ? { defaultContext } : {}),
	};
}

function makeOkResult(agent: string, task: string): SingleResult {
	return {
		agent,
		task,
		status: "ok",
		messages: [{ role: "assistant", content: [{ type: "text", text: `done:${task}` }] } as never],
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
	};
}

function makeHostContext(cwd: string, sessionId = "owner-scale-test") {
	const host = new AgentTaskHost({
		scope: { kind: "session", sessionId },
		authorizeLaunch: () => {},
	});
	cleanups.push(async () => {
		await host.close("session-close").catch(() => {});
	});
	const entries: unknown[] = [];
	const sessionManager = {
		getSessionId: () => sessionId,
		getSessionFile: () => undefined,
		getCwd: () => cwd,
		getLeafId: () => "leaf-1",
		getEntry: () => undefined,
		getBranch: () => [],
		getEntries: () => entries,
		getSessionStore: () => undefined,
		captureFork: () => async () => {
			throw new Error("should not call default captureFork");
		},
	} as unknown as SessionManager;
	const ctx = {
		cwd,
		sessionManager,
		model: { provider: "openai", id: "gpt-5" },
		thinkingLevel: "medium",
		modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5" }] },
		getAgentTaskHost: () => host,
	} as unknown as ExtensionContext;
	return { host, ctx };
}

/** A context with no task host, as an embedded SDK session has. */
function makeOwnerlessContext(cwd: string, sessionId: string): ExtensionContext {
	const { getAgentTaskHost: _host, ...ctx } = makeHostContext(cwd, sessionId).ctx as ExtensionContext & {
		getAgentTaskHost?: unknown;
	};
	return ctx as ExtensionContext;
}

/** How long a test waits for queued launches to start before it fails. */
const START_WAIT_MS = 5_000;

function makeExecutor(input: {
	cwd: string;
	agents?: AgentConfig[];
	parallel?: { maxTasks?: number; concurrency?: number; runningCapacity?: number };
	runSync: (
		cwd: string,
		agents: AgentConfig[],
		agent: string,
		task: string,
		options?: import("../../packages/subagents/src/shared/types.js").RunSyncOptions,
	) => Promise<SingleResult>;
}) {
	const state: SubagentState = {
		baseCwd: input.cwd,
		currentSessionId: null,
		lastUiContext: null,
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		subagentInProgress: false,
	};
	const pi = {
		events: {
			on: () => () => {},
			emit: () => {},
		},
		getSessionName: () => "parent-session",
		getSettings: () => ({}),
		appendEntry: () => {},
		sendMessage: () => {},
	} as unknown as ExtensionAPI;
	const agents = input.agents ?? [makeAgent("worker")];
	return createSubagentExecutor({
		pi,
		state,
		config: {
			intercomBridge: { mode: "off" },
			...(input.parallel ? { parallel: input.parallel } : {}),
		},
		discoverAgents: () => ({ agents }),
		tempArtifactsDir: join(input.cwd, "artifacts"),
		getSubagentSessionRoot: () => join(input.cwd, "sessions"),
		runtime: { runSync: input.runSync },
	});
}

/** Time that moves only when a test advances it, so start durations are exact and nothing sleeps for real. */
class FakeClock {
	now = 0;
	readonly #timers: Array<{ readonly at: number; readonly wake: () => void }> = [];

	sleep(ms: number): Promise<void> {
		const woken = Promise.withResolvers<void>();
		this.#timers.push({ at: this.now + ms, wake: woken.resolve });
		return woken.promise;
	}

	async advance(ms: number): Promise<void> {
		this.now += ms;
		const due = this.#timers.filter((timer) => timer.at <= this.now);
		for (const timer of due) this.#timers.splice(this.#timers.indexOf(timer), 1);
		for (const timer of due) timer.wake();
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		// Let I/O a launch waits on (session records, worktree checks) finish, however slow the machine is.
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
}

describe("machineSubagentLimit and SubagentSlotQueue", () => {
	test("derives machine sizing and start batch sizes across small, medium, and large hosts", () => {
		const GiB = 1024 * 1024 * 1024;
		// Tiny 1-core / 512 MiB container bounded by RAM
		assert.equal(
			machineSubagentLimit({ cpus: 1, totalMemoryBytes: 512 * 1024 * 1024, heapLimitBytes: 512 * 1024 * 1024 }),
			4,
		);
		// 4-core / 8 GiB laptop
		assert.equal(machineSubagentLimit({ cpus: 4, totalMemoryBytes: 8 * GiB, heapLimitBytes: 4 * GiB }), 8);
		// 8-core / 16 GiB workstation
		assert.equal(machineSubagentLimit({ cpus: 8, totalMemoryBytes: 16 * GiB, heapLimitBytes: 4 * GiB }), 16);
		// 32-core / 128 GiB server capped to protect single JS event loop
		assert.equal(machineSubagentLimit({ cpus: 32, totalMemoryBytes: 128 * GiB, heapLimitBytes: 4 * GiB }), 48);
		// Low open-file limit clamps further
		assert.equal(
			machineSubagentLimit({ cpus: 32, totalMemoryBytes: 128 * GiB, heapLimitBytes: 4 * GiB, openFiles: 128 }),
			8,
		);
		// A start batch holds up to 8 launches and never none
		assert.equal(subagentStartBatchSize(4), 4);
		assert.equal(subagentStartBatchSize(8), 8);
		assert.equal(subagentStartBatchSize(16), 8);
		assert.equal(subagentStartBatchSize(48), 8);
		assert.equal(subagentStartBatchSize(0), 8);
	});

	test("starts a waiting launch once one ahead finished starting, never waiting for running launches to end", () => {
		const q = new SubagentSlotQueue<string>({ batchSize: 2 });
		// Fewer than a batch are starting, so a1 and a2 start at once.
		assert.deepEqual(q.enqueue("A", "a1"), ["a1"]);
		assert.deepEqual(q.enqueue("A", "a2"), ["a2"]);
		// A batch of 2 is starting: everything else waits.
		assert.deepEqual(q.enqueue("A", "a3"), []);
		assert.deepEqual(q.enqueue("B", "b1"), []);
		assert.deepEqual(q.enqueue("B", "b2"), []);
		assert.deepEqual(q.enqueue("A", "a4"), []);
		assert.equal(q.starting, 2);
		assert.equal(q.waiting, 4);

		// a1 began its first turn and keeps running: A's oldest waiting launch starts, and B is next in turn.
		assert.deepEqual(q.finishStart("a1"), ["a3"]);
		// a2 keeps running too: B's oldest starts.
		assert.deepEqual(q.finishStart("a2"), ["b1"]);
		// A waiting launch can be cancelled before it starts, and only once.
		assert.equal(q.cancel("b2"), true);
		assert.equal(q.cancel("b2"), false);
		assert.equal(q.waiting, 1);
		// a1, a2 and a3 all still run, and a4 starts anyway.
		assert.deepEqual(q.finishStart("a3"), ["a4"]);
		assert.equal(q.waiting, 0);
		// Finishing a launch that is not starting changes nothing.
		assert.deepEqual(q.finishStart("a1"), []);
		assert.deepEqual(q.finishStart("b1"), []);
		assert.deepEqual(q.finishStart("a4"), []);
		assert.equal(q.starting, 0);
	});

	test("under pressure a batch holds one launch, never none, so the queue always drains", () => {
		let pressure = true;
		const q = new SubagentSlotQueue<string>({ batchSize: 4, underPressure: () => pressure });
		assert.deepEqual(q.enqueue("s1", "t1"), ["t1"]);
		assert.deepEqual(q.enqueue("s1", "t2"), []);
		assert.deepEqual(q.enqueue("s1", "t3"), []);
		assert.deepEqual(q.enqueue("s1", "t4"), []);
		// Pressure never clears, and t1 keeps running: t2 still starts, one at a time.
		assert.deepEqual(q.finishStart("t1"), ["t2"]);
		assert.deepEqual(q.finishStart("t2"), ["t3"]);
		// Pressure clears: the rest starts beside t3, up to a batch of 4.
		pressure = false;
		assert.deepEqual(q.enqueue("s1", "t5"), ["t4", "t5"]);
		assert.equal(q.starting, 3);
		assert.equal(q.waiting, 0);
	});

	test("200 queued launches whose children never finish all start, at most a batch at a time, first in first out", () => {
		const batch = 8;
		const q = new SubagentSlotQueue<number>({ batchSize: batch });
		const started: number[] = [];
		for (let i = 0; i < 200; i++) started.push(...q.enqueue("s1", i));
		assert.deepEqual(
			started,
			Array.from({ length: batch }, (_, i) => i),
		);
		assert.equal(q.waiting, 200 - batch);
		let next = 0;
		while (next < started.length) {
			assert.ok(q.starting <= batch, `${q.starting} launches start at once`);
			// The oldest starting child begins its first turn and then runs forever; no child ever ends.
			started.push(...q.finishStart(started[next++]!));
		}
		assert.deepEqual(
			started,
			Array.from({ length: 200 }, (_, i) => i),
		);
		assert.equal(q.waiting, 0);
		assert.equal(q.starting, 0);
	});

	test("a ticket whose child begins its first turn as soon as it is dispatched still frees its start slot", async () => {
		const pool = new ProcessSubagentSlotPool({ batchSize: 2, disableRuntimeBackpressure: true });
		const composed = composeExecutionSchedulers(createExecutionScheduler(100), pool.forSession("s"));
		const forever = Promise.withResolvers<void>();
		let started = 0;
		for (let i = 0; i < 5; i++) {
			const ticket = composed.reserve!();
			ticket(async () => {
				started++;
				ticket.finishStart?.();
				await forever.promise;
			});
			ticket.onObserved();
		}
		for (let turn = 0; turn < 20 && started < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
		assert.equal(started, 5);
		assert.equal(pool.starting, 0);
		forever.resolve();
		pool.dispose();
	});

	test("handles > 2,000 queued items in O(N) time without caps", () => {
		const q = new SubagentSlotQueue<number>({ batchSize: 2 });
		const t0 = performance.now();
		for (let i = 0; i < 2500; i++) q.enqueue("s1", i);
		assert.equal(q.starting, 2);
		assert.equal(q.waiting, 2498);
		// Reserve 2,000 tickets on createExecutionScheduler in O(N)
		const sched = createExecutionScheduler(4);
		const tickets = Array.from({ length: 2000 }, () => sched.reserve!());
		for (const ticket of tickets) ticket.release();
		assert.ok(performance.now() - t0 < 2000, "2,000+ reservations stay fast (O(N))");
	});
});

describe("automatic subagent admission without fixed default cap", () => {
	test("default parallel.maxTasks has no fixed 1000-task cap while explicit maxTasks still enforces its cap", () => {
		assert.equal(resolveTopLevelParallelMaxTasks(undefined), Number.POSITIVE_INFINITY);
		assert.equal(resolveTopLevelParallelMaxTasks(100), 100);
	});

	test("launches 1,050 tasks in one call with no default cap, starts them a batch at a time in FIFO order, and completes all", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-engine-scale-1050-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		setSharedSubagentSlotPoolForTests({ batchSize: 3 });

		const { host, ctx } = makeHostContext(cwd, "owner-1050");
		let active = 0;
		let peak = 0;
		let completed = 0;
		const order: number[] = [];
		const allDone = Promise.withResolvers<void>();
		const total = 1050;

		const executor = makeExecutor({
			cwd,
			runSync: async (_cwd, _agents, agent, task) => {
				const idx = Number(task.split("-")[1]);
				order.push(idx);
				active++;
				peak = Math.max(peak, active);
				await Promise.resolve();
				active--;
				completed++;
				if (completed === total) allDone.resolve();
				return makeOkResult(agent, task);
			},
		});

		const tasks = Array.from({ length: total }, (_, i) => ({ agent: "worker", task: `job-${i}` }));
		const result = await executor.execute("launch-1050", { tasks }, new AbortController().signal, undefined, ctx);
		assert.notEqual(result.isError, true, "1,050 tasks are admitted without a fixed default cap");
		const response = result.details?.taskResponse;
		assert.equal(response?.kind, "parallel");
		assert.equal(response.slots.length, total);

		// Wait for all 1,050 tasks to drain. These children report no first turn, so each starts until it ends.
		await allDone.promise;
		assert.ok(peak <= 3, `peak starting ${peak} never exceeds the batch of 3`);
		assert.equal(completed, total);
		// FIFO order preserved
		assert.deepEqual(
			order.slice(0, 20),
			Array.from({ length: 20 }, (_, i) => i),
		);
		void host;
	});

	test("200 launches whose children run forever all start, at most a batch at a time, in FIFO order", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-batch-start-forever-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const batch = 4;
		const total = 200;
		const START_MS = 50;
		setSharedSubagentSlotPoolForTests({ batchSize: batch });
		const { ctx } = makeHostContext(cwd, "owner-forever");
		const clock = new FakeClock();
		const forever = Promise.withResolvers<void>();
		cleanups.push(() => forever.resolve());
		const started: number[] = [];
		let starting = 0;
		let peakStarting = 0;

		const executor = makeExecutor({
			cwd,
			runSync: async (_cwd, _agents, agent, task, options) => {
				started.push(Number(task.split("-")[1]));
				starting++;
				peakStarting = Math.max(peakStarting, starting);
				await clock.sleep(START_MS);
				starting--;
				// The first turn began; from here the child runs until the test ends, and no child ever finishes.
				options?.taskExecution?.reportStart?.(undefined);
				await forever.promise;
				return makeOkResult(agent, task);
			},
		});

		const tasks = Array.from({ length: total }, (_, i) => ({ agent: "worker", task: `forever-${i}` }));
		const result = await executor.execute("launch-forever", { tasks }, new AbortController().signal, undefined, ctx);
		assert.notEqual(result.isError, true);
		for (let step = 0; step < 4 * total && (started.length < total || starting > 0); step++) {
			await clock.advance(START_MS);
		}

		assert.deepEqual(
			started,
			Array.from({ length: total }, (_, i) => i),
		);
		assert.ok(peakStarting <= batch, `${peakStarting} children started at once; the batch is ${batch}`);
		assert.equal(sharedSubagentSlotPool().waiting, 0);
		assert.equal(sharedSubagentSlotPool().starting, 0);
	});

	test("50 concurrent task-hosted subagent calls all succeed without duplicate rejection and share the start batches", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-engine-scale-50calls-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		setSharedSubagentSlotPoolForTests({ batchSize: 2 });

		const { ctx } = makeHostContext(cwd, "owner-50");
		const gate = Promise.withResolvers<void>();
		let active = 0;
		let peak = 0;
		let done = 0;
		const allDone = Promise.withResolvers<void>();

		const executor = makeExecutor({
			cwd,
			runSync: async (_cwd, _agents, agent, task) => {
				active++;
				peak = Math.max(peak, active);
				await gate.promise;
				active--;
				done++;
				if (done === 50) allDone.resolve();
				return makeOkResult(agent, task);
			},
		});

		// Launch 25 calls immediately + 25 calls in a follow-on tick while admission may still be running
		const wave1 = Array.from({ length: 25 }, (_, i) =>
			executor.execute(
				`w1-${i}`,
				{ agent: "worker", task: `call-${i}` },
				new AbortController().signal,
				undefined,
				ctx,
			),
		);
		await new Promise((r) => setImmediate(r));
		const wave2 = Array.from({ length: 25 }, (_, i) =>
			executor.execute(
				`w2-${i}`,
				{ agent: "worker", task: `call-${25 + i}` },
				new AbortController().signal,
				undefined,
				ctx,
			),
		);

		const results = await Promise.all([...wave1, ...wave2]);
		for (const r of results) {
			assert.notEqual(r.isError, true, `call failed: ${r.content[0]?.type === "text" ? r.content[0].text : ""}`);
		}
		// Children blocked on the gate never report a first turn, so they keep the batch of 2 and the rest show as queued
		await new Promise((r) => setTimeout(r, 30));
		assert.ok(peak <= 2, `peak starting ${peak} <= 2 across all 50 calls`);
		const watched = ctx.getAgentTaskHost!().watchOwnerTasks();
		assert.ok(watched.ok);
		const queuedCount = watched.value.snapshot.tasks.filter((t) => t.execution.kind === "queued").length;
		watched.value.dispose();
		assert.ok(queuedCount >= 40, `expected >= 40 queued tasks, got ${queuedCount}`);

		gate.resolve();
		await allDone.promise;
		assert.equal(done, 50);
	});

	test("a launch without a task host starts every child of a batch larger than the start bound, though none finishes", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-batch-start-sdk-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		setSharedSubagentSlotPoolForTests({ batchSize: 2 });
		const ctx = makeOwnerlessContext(cwd, "owner-sdk-batch");
		const forever = Promise.withResolvers<void>();
		cleanups.push(() => forever.resolve());
		const started: number[] = [];
		let starting = 0;
		let peakStarting = 0;

		const executor = makeExecutor({
			cwd,
			runSync: async (_cwd, _agents, agent, task, options) => {
				started.push(Number(task.split("-")[1]));
				starting++;
				peakStarting = Math.max(peakStarting, starting);
				await new Promise((resolve) => setImmediate(resolve));
				starting--;
				options?.onFirstTurn?.();
				await forever.promise;
				return makeOkResult(agent, task);
			},
		});

		const tasks = Array.from({ length: 6 }, (_, i) => ({ agent: "worker", task: `sdk-${i}` }));
		const launched = executor.execute("launch-sdk", { tasks }, new AbortController().signal, undefined, ctx);
		await vi.waitFor(() => assert.equal(started.length, 6), { timeout: START_WAIT_MS });
		assert.deepEqual(started, [0, 1, 2, 3, 4, 5]);
		assert.ok(peakStarting <= 2, `${peakStarting} children started at once; the batch is 2`);
		forever.resolve();
		assert.notEqual((await launched).isError, true);
	});

	test("single launches without a task host share the start bound", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-batch-start-sdk-single-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		setSharedSubagentSlotPoolForTests({ batchSize: 1 });
		const ctx = makeOwnerlessContext(cwd, "owner-sdk-single");
		const clock = new FakeClock();
		const forever = Promise.withResolvers<void>();
		cleanups.push(() => forever.resolve());
		const started: string[] = [];
		let starting = 0;
		let peakStarting = 0;

		const executor = makeExecutor({
			cwd,
			runSync: async (_cwd, _agents, agent, task, options) => {
				started.push(task);
				starting++;
				peakStarting = Math.max(peakStarting, starting);
				await clock.sleep(50);
				starting--;
				options?.onFirstTurn?.();
				await forever.promise;
				return makeOkResult(agent, task);
			},
		});

		const launches = ["one", "two", "three"].map((task, i) =>
			executor.execute(`single-${i}`, { agent: "worker", task }, new AbortController().signal, undefined, ctx),
		);
		for (let step = 0; step < 500 && (started.length < 3 || starting > 0); step++) await clock.advance(50);
		assert.deepEqual([...started].sort(), ["one", "three", "two"]);
		assert.equal(peakStarting, 1, "each single launch waited for its turn to start");
		forever.resolve();
		for (const launch of launches) assert.notEqual((await launch).isError, true);
	});

	test("launches without a task host queue by their owner session: first in, first out per owner, owners take turns", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-batch-start-sdk-owners-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		setSharedSubagentSlotPoolForTests({ batchSize: 1 });
		const ownerA = makeOwnerlessContext(cwd, "owner-a");
		const ownerB = makeOwnerlessContext(cwd, "owner-b");
		const clock = new FakeClock();
		const forever = Promise.withResolvers<void>();
		cleanups.push(() => forever.resolve());
		const started: string[] = [];
		const runSync: Parameters<typeof makeExecutor>[0]["runSync"] = async (_cwd, _agents, agent, task, options) => {
			started.push(task);
			await clock.sleep(50);
			options?.onFirstTurn?.();
			await forever.promise;
			return makeOkResult(agent, task);
		};
		const signal = new AbortController().signal;
		const pool = sharedSubagentSlotPool();

		// Each call comes from its own caller, as separate scripts or extensions of one session do.
		const batch = makeExecutor({ cwd, runSync }).execute(
			"owner-a-batch",
			{ tasks: ["a0", "a1", "a2"].map((task) => ({ agent: "worker", task })) },
			signal,
			undefined,
			ownerA,
		);
		await vi.waitFor(() => assert.equal(pool.waiting, 2), { timeout: START_WAIT_MS });
		const laterA = makeExecutor({ cwd, runSync }).execute(
			"owner-a-single",
			{ agent: "worker", task: "a3" },
			signal,
			undefined,
			ownerA,
		);
		await vi.waitFor(() => assert.equal(pool.waiting, 3), { timeout: START_WAIT_MS });
		const otherB = makeExecutor({ cwd, runSync }).execute(
			"owner-b-single",
			{ agent: "worker", task: "b0" },
			signal,
			undefined,
			ownerB,
		);
		await vi.waitFor(() => assert.equal(pool.waiting, 4), { timeout: START_WAIT_MS });
		for (let step = 0; step < 500 && (started.length < 5 || pool.starting > 0); step++) await clock.advance(50);

		// Owner a's single launch waits behind its earlier batch; owner b is served in turn, not after all of owner a.
		assert.deepEqual(started, ["a0", "a1", "b0", "a2", "a3"]);
		forever.resolve();
		for (const launch of [batch, laterA, otherB]) assert.notEqual((await launch).isError, true);
	});

	test("with parallel.runningCapacity set, launches still start at most a batch at a time", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-batch-start-capacity-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		setSharedSubagentSlotPoolForTests({ batchSize: 2 });
		const { ctx } = makeHostContext(cwd, "owner-capacity");
		const gate = Promise.withResolvers<void>();
		cleanups.push(() => gate.resolve());
		let starting = 0;
		let peakStarting = 0;
		let done = 0;
		const allDone = Promise.withResolvers<void>();

		const executor = makeExecutor({
			cwd,
			parallel: { runningCapacity: 100 },
			runSync: async (_cwd, _agents, agent, task) => {
				starting++;
				peakStarting = Math.max(peakStarting, starting);
				await gate.promise;
				starting--;
				if (++done === 6) allDone.resolve();
				return makeOkResult(agent, task);
			},
		});

		const tasks = Array.from({ length: 6 }, (_, i) => ({ agent: "worker", task: `capped-${i}` }));
		const result = await executor.execute("launch-capacity", { tasks }, new AbortController().signal, undefined, ctx);
		assert.notEqual(result.isError, true);
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(peakStarting, 2, "children that never begin a turn hold the batch of 2");
		gate.resolve();
		await allDone.promise;
	});

	test("a resumed queued child frees its start slot at its first turn, so another session's launch starts", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-batch-start-resume-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const { host } = makeHostContext(cwd, "owner-resume-slot");
		const pool = new ProcessSubagentSlotPool({ batchSize: 1, disableRuntimeBackpressure: true });
		cleanups.push(() => pool.dispose());
		const forever = Promise.withResolvers<void>();
		cleanups.push(() => forever.resolve());

		const occupied = Promise.withResolvers<void>();
		const occupying = Promise.withResolvers<void>();
		pool.forSession("other")(async () => {
			occupying.resolve();
			await occupied.promise;
		});
		await occupying.promise;

		const runId = "resume-slot-run";
		const firstTurn = Promise.withResolvers<void>();
		const first = await runAgentTask({
			host,
			cwd,
			agent: "worker",
			agents: [makeAgent("worker")],
			task: "runs on",
			options: { runId, index: 0, cwd },
			schedule: pool.forSession("owner-resume-slot").reserve!(),
			runtime: {
				runSync: async (_cwd, _agents, agent, task, opts) => {
					opts?.taskExecution?.reportStart?.(undefined);
					firstTurn.resolve();
					await forever.promise;
					return makeOkResult(agent, task);
				},
			},
		});
		assert.equal(first.kind, "admitted");
		const taskId = first.observation.taskId;
		assert.ok((await host.cancelTask(taskId, "pause")).ok);
		assert.equal(stopQueuedSubagentChild(taskId, "paused"), true);
		const restart = takeStoppedQueuedSubagentChild(taskId, subagentChildId(runId, 0));
		assert.ok(restart);
		occupied.resolve();
		const resumed = await restart.start({
			host,
			parentDepth: 0,
			maxDepth: 3,
			recordChild: { record() {} },
			onTerminal() {},
		});
		assert.equal(resumed.kind, "admitted");
		await firstTurn.promise;

		// The resumed child runs on; a launch from another session still gets the only start slot.
		let laterStarted = false;
		pool.forSession("later")(async () => {
			laterStarted = true;
		});
		await vi.waitFor(() => assert.equal(laterStarted, true), { timeout: START_WAIT_MS });
	});

	test("a burst of 100 woken children starts at most a batch at a time, and every one starts", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-batch-start-wake-burst-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const batch = 4;
		const total = 100;
		setSharedSubagentSlotPoolForTests({ batchSize: batch });
		const store = new MemorySessionStore();
		const parent = await SessionManager.create(store, cwd);
		const ownerSessionId = parent.getSessionId();
		const { host } = makeHostContext(cwd, ownerSessionId);
		const ctx = {
			cwd,
			sessionManager: parent,
			model: { provider: "openai", id: "gpt-5" },
			thinkingLevel: "medium",
			modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5" }] },
			getAgentTaskHost: () => host,
		} as unknown as ExtensionContext;
		const forever = Promise.withResolvers<void>();
		cleanups.push(() => forever.resolve());
		let started = 0;
		let peakStarting = 0;
		const pi = {
			events: { on: () => () => {}, emit: () => {} },
			getSessionName: () => "parent",
			getSettings: () => ({}),
			appendEntry: () => {},
			sendMessage: () => {},
		} as unknown as ExtensionAPI;
		const deps: Parameters<typeof restoreSubagentChild>[0] = {
			pi,
			config: { intercomBridge: { mode: "off" as const } },
			discoverAgents: () => ({ agents: [makeAgent("worker")] }),
			runtime: {
				runSync: async (_cwd, _agents, agent, task, opts) => {
					peakStarting = Math.max(peakStarting, sharedSubagentSlotPool().starting);
					await new Promise((resolve) => setImmediate(resolve));
					opts?.taskExecution?.reportStart?.(undefined);
					started++;
					await forever.promise;
					return makeOkResult(agent, task);
				},
			},
		};
		for (let i = 0; i < total; i++) {
			const childSession = await SessionManager.create(store, cwd);
			await childSession.appendMessage({ role: "user", content: `wake-${i}`, timestamp: Date.now() });
			await parent.appendCustomEntry("subagent-child", {
				version: 1 as const,
				childId: `burst-run-${i}:0`,
				runId: `burst-run-${i}`,
				index: 0,
				agent: "worker",
				state: "terminal" as const,
				terminalStatus: "released",
				cwd,
				childSessionId: childSession.getSessionId(),
				owner: { kind: "session" as const, sessionId: ownerSessionId },
				task: `wake-${i}`,
				title: `wake-${i}`,
				launch: { task: `wake-${i}` },
				inherited: {},
			});
		}

		const outcomes = await Promise.all(
			Array.from({ length: total }, (_, i) =>
				restoreSubagentChild(deps, ctx, `burst-run-${i}:0`, {
					prompt: `continue-${i}`,
					outsideWakeSlot: (wait) => wait,
				}),
			),
		);
		for (const outcome of outcomes) assert.equal(outcome.kind, "restored");
		await vi.waitFor(() => assert.equal(started, total), { timeout: START_WAIT_MS });
		assert.ok(peakStarting <= batch, `${peakStarting} woken children started at once; the batch is ${batch}`);
		assert.equal(sharedSubagentSlotPool().waiting, 0);
	});

	test("cancelling a queued child removes it from the start queue so it never starts", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-engine-scale-cancel-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		setSharedSubagentSlotPoolForTests({ batchSize: 1 });

		const { host, ctx } = makeHostContext(cwd, "owner-cancel");
		const gate = Promise.withResolvers<void>();
		const started: string[] = [];
		const finished = Promise.withResolvers<void>();

		const executor = makeExecutor({
			cwd,
			runSync: async (_cwd, _agents, agent, task) => {
				started.push(task);
				if (task === "first") await gate.promise;
				if (task === "third") finished.resolve();
				return makeOkResult(agent, task);
			},
		});

		const res = await executor.execute(
			"cancel-batch",
			{
				tasks: [
					{ agent: "worker", task: "first" },
					{ agent: "worker", task: "second" },
					{ agent: "worker", task: "third" },
				],
			},
			new AbortController().signal,
			undefined,
			ctx,
		);
		assert.equal(res.details?.taskResponse?.kind, "parallel");
		const slots = res.details!.taskResponse!.slots;
		const secondTaskId = (slots[1]!.outcome as { kind: "admitted"; observation: { taskId: TaskId } }).observation
			.taskId;
		// Cancel the queued second task before first finishes
		const cancel = await host.cancelTask(secondTaskId, "user");
		assert.ok(cancel.ok);
		gate.resolve();
		await finished.promise;
		assert.deepEqual(started, ["first", "third"]);
	});

	test("defers fork SessionManager creation until a queued child is dispatched", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-engine-scale-lazy-fork-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		setSharedSubagentSlotPoolForTests({ batchSize: 2 });

		let forkOpens = 0;
		const { ctx } = makeHostContext(cwd, "owner-fork");
		(ctx.sessionManager as unknown as { captureFork: () => () => Promise<SessionManager> }).captureFork =
			() => async () => {
				forkOpens++;
				return {
					getSessionId: () => `fork-${forkOpens}`,
					appendCustomEntry: async () => "e1",
				} as unknown as SessionManager;
			};

		const gate = Promise.withResolvers<void>();
		let done = 0;
		const allDone = Promise.withResolvers<void>();
		const executor = makeExecutor({
			cwd,
			agents: [makeAgent("worker", "fork")],
			runSync: async (_cwd, _agents, agent, task) => {
				await gate.promise;
				done++;
				if (done === 8) allDone.resolve();
				return makeOkResult(agent, task);
			},
		});

		const tasks = Array.from({ length: 8 }, (_, i) => ({ agent: "worker", task: `fork-${i}` }));
		const res = await executor.execute(
			"fork-batch",
			{ tasks, context: "fork" },
			new AbortController().signal,
			undefined,
			ctx,
		);
		assert.notEqual(res.isError, true);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(forkOpens, 2, "only the 2 starting children forked while 6 remain queued");

		gate.resolve();
		await allDone.promise;
		assert.equal(forkOpens, 8, "remaining children fork lazily when dispatched");
	});

	test("cancelling a task waiting in the inner machine pool releases its outer per-run slot immediately", async () => {
		const machine = new ProcessSubagentSlotPool({ batchSize: 1, disableRuntimeBackpressure: true });
		cleanups.push(() => machine.dispose());
		const occupied = Promise.withResolvers<void>();
		const occupying = Promise.withResolvers<void>();
		machine.forSession("other-session")(async () => {
			occupying.resolve();
			await occupied.promise;
		});
		await occupying.promise;

		const composed = composeExecutionSchedulers(createExecutionScheduler(1), machine.forSession("queued-session"));
		const first = composed.reserve!();
		let cancelledDispatches = 0;
		first(async () => {
			cancelledDispatches += 1;
		});
		first.onObserved();
		// Admission settles immediately even though outer granted a slot and inner queued the task.
		await first.admitted;
		assert.equal(machine.waiting, 1);

		const next = composed.reserve!();
		let nextStarted = false;
		next(async () => {
			nextStarted = true;
		});
		next.onObserved();

		assert.equal(first.cancel!(), true);
		assert.equal(machine.waiting, 0);
		occupied.resolve();
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(machine.starting, 0);
		assert.equal(cancelledDispatches, 0);
		assert.equal(nextStarted, true, "next task starts once outer slot is freed on inner cancel");
	});

	test("resuming a queued forked child paused before dispatch preserves its captured fork context", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-engine-scale-queued-fork-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const { host } = makeHostContext(cwd, "owner-queued-fork");
		const pool = new ProcessSubagentSlotPool({ batchSize: 1, disableRuntimeBackpressure: true });
		cleanups.push(() => pool.dispose());

		const occupied = Promise.withResolvers<void>();
		const occupying = Promise.withResolvers<void>();
		pool.forSession("other")(async () => {
			occupying.resolve();
			await occupied.promise;
		});
		await occupying.promise;

		const runId = "queued-fork-run";
		let opens = 0;
		const ran = Promise.withResolvers<SessionManager | undefined>();
		const first = await runAgentTask({
			host,
			cwd,
			agent: "worker",
			agents: [makeAgent("worker", "fork")],
			task: "carry fork context",
			options: { runId, index: 0, cwd },
			forked: true,
			schedule: pool.forSession("owner-queued-fork").reserve!(),
			openSessionManager: async () => {
				opens += 1;
				return { getSessionId: () => "captured-fork-session" } as unknown as SessionManager;
			},
			runtime: {
				runSync: async (_cwd, _agents, agent, task, opts) => {
					assert.equal(opts?.parentDepth, 1);
					assert.equal(opts.maxDepth, 2);
					ran.resolve(opts.sessionManager);
					return makeOkResult(agent, task);
				},
			},
		});
		assert.equal(first.kind, "admitted");
		assert.equal(opens, 0, "queued child does not materialize fork before dispatch");
		const taskId = first.observation.taskId;
		const cancel = await host.cancelTask(taskId, "pause");
		assert.ok(cancel.ok);
		assert.equal(stopQueuedSubagentChild(taskId, "paused"), true);
		const restart = takeStoppedQueuedSubagentChild(taskId, subagentChildId(runId, 0));
		assert.ok(restart);
		occupied.resolve();
		const resumed = await restart.start({
			host,
			parentDepth: 1,
			maxDepth: 2,
			recordChild: { record() {} },
			onTerminal() {},
		});
		assert.equal(resumed.kind, "admitted");
		const manager = await ran.promise;
		assert.equal(opens, 1);
		assert.equal(manager?.getSessionId(), "captured-fork-session");
	});

	test("restored children without a live sibling scheduler share the process-wide start batches", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-engine-scale-restore-pool-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		setSharedSubagentSlotPoolForTests({ batchSize: 2 });

		const store = new MemorySessionStore();
		const parent = await SessionManager.create(store, cwd);
		const ownerSessionId = parent.getSessionId();
		const { host } = makeHostContext(cwd, ownerSessionId);
		const ctx = {
			cwd,
			sessionManager: parent,
			model: { provider: "openai", id: "gpt-5" },
			thinkingLevel: "medium",
			modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5" }] },
			getAgentTaskHost: () => host,
		} as unknown as ExtensionContext;

		for (let i = 0; i < 4; i++) {
			const childSession = await SessionManager.create(store, cwd);
			await childSession.appendMessage({ role: "user", content: `restore-${i}`, timestamp: Date.now() });
			await parent.appendCustomEntry("subagent-child", {
				version: 1,
				childId: `restored-run-${i}:0`,
				runId: `restored-run-${i}`,
				index: 0,
				agent: "worker",
				state: "running",
				cwd,
				childSessionId: childSession.getSessionId(),
				owner: { kind: "session", sessionId: ownerSessionId },
				task: `restore-${i}`,
				title: `restore-${i}`,
				launch: { task: `restore-${i}` },
				inherited: {},
			});
		}
		let active = 0;
		let peak = 0;
		let completed = 0;
		const allDone = Promise.withResolvers<void>();
		const pi = {
			events: { on: () => () => {}, emit: () => {} },
			getSessionName: () => "parent",
			getSettings: () => ({}),
			appendEntry: () => {},
			sendMessage: () => {},
		} as unknown as ExtensionAPI;

		const outcomes = await restoreSubagentChildren(
			{
				pi,
				config: { intercomBridge: { mode: "off" } },
				discoverAgents: () => ({ agents: [makeAgent("worker")] }),
				runtime: {
					runSync: async (_cwd, _agents, agent, task) => {
						active += 1;
						peak = Math.max(peak, active);
						await new Promise((r) => setTimeout(r, 20));
						active -= 1;
						completed += 1;
						if (completed === 4) allDone.resolve();
						return makeOkResult(agent, task);
					},
				},
			},
			ctx,
		);
		assert.equal(outcomes.length, 4);
		await allDone.promise;
		assert.equal(completed, 4);
		assert.ok(peak <= 2, `restored children started at most a batch of 2 at once (peak=${peak})`);
	});

	test("woken children with outsideWakeSlot release startup wave slots on first turn and do not leak wake closures into runSchedules", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-engine-scale-wake-start-slot-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		setSharedSubagentSlotPoolForTests({ batchSize: 1 });

		const store = new MemorySessionStore();
		const parent = await SessionManager.create(store, cwd);
		const ownerSessionId = parent.getSessionId();
		const { host } = makeHostContext(cwd, ownerSessionId);
		const ctx = {
			cwd,
			sessionManager: parent,
			model: { provider: "openai", id: "gpt-5" },
			thinkingLevel: "medium",
			modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5" }] },
			getAgentTaskHost: () => host,
		} as unknown as ExtensionContext;
		const gate = Promise.withResolvers<void>();
		const started: string[] = [];
		const allStarted = Promise.withResolvers<void>();
		const pi = {
			events: { on: () => () => {}, emit: () => {} },
			getSessionName: () => "parent",
			getSettings: () => ({}),
			appendEntry: () => {},
			sendMessage: () => {},
		} as unknown as ExtensionAPI;

		const wakeDeps: Parameters<typeof restoreSubagentChild>[0] = {
			pi,
			config: { intercomBridge: { mode: "off" as const } },
			discoverAgents: () => ({ agents: [makeAgent("worker")] }),
			runtime: {
				runSync: async (_cwd, _agents, agent, task, opts) => {
					// Simulate first turn starting: releases startup wave token while child stays running on gate.
					opts?.taskExecution?.reportStart?.(undefined);
					started.push(task);
					if (started.length === 3) allStarted.resolve();
					await gate.promise;
					return makeOkResult(agent, task);
				},
			},
		};

		let wakeClosureCalls = 0;
		const outsideWakeSlot = async <T>(wait: Promise<T>): Promise<T> => {
			wakeClosureCalls += 1;
			return wait;
		};

		for (let i = 0; i < 3; i++) {
			const childSession = await SessionManager.create(store, cwd);
			await childSession.appendMessage({ role: "user", content: `wake-${i}`, timestamp: Date.now() });
			await parent.appendCustomEntry("subagent-child", {
				version: 1 as const,
				childId: `wake-run:${i}`,
				runId: "wake-run",
				index: i,
				agent: "worker",
				state: "terminal" as const,
				terminalStatus: "released",
				cwd,
				childSessionId: childSession.getSessionId(),
				owner: { kind: "session" as const, sessionId: ownerSessionId },
				task: `wake-${i}`,
				title: `wake-${i}`,
				launch: { task: `wake-${i}` },
				inherited: {},
			});
		}

		const outcomes = await Promise.all(
			[0, 1, 2].map((i) =>
				restoreSubagentChild(wakeDeps, ctx, `wake-run:${i}`, {
					prompt: `continue-${i}`,
					outsideWakeSlot,
				}),
			),
		);
		for (const o of outcomes) assert.equal(o.kind, "restored");
		// With a batch of 1, each child starts alone, and all 3 run at once once each began its first turn.
		await allStarted.promise;
		assert.equal(started.length, 3);
		// Remembered run schedule must NOT invoke the earlier wake's outsideWakeSlot closure on subsequent dispatches.
		const savedSchedule = subagentRunSchedule("wake-run");
		assert.ok(savedSchedule);
		const callsBefore = wakeClosureCalls;
		let ranLater = false;
		const laterDone = Promise.withResolvers<void>();
		savedSchedule!(async () => {
			ranLater = true;
			laterDone.resolve();
		});
		gate.resolve();
		await laterDone.promise;
		assert.equal(ranLater, true);
		assert.equal(wakeClosureCalls, callsBefore, "remembered run scheduler does not retain a wake's outsideWakeSlot");
	});

	test("rejects oversized count expansion before allocating objects and renders bounded call summaries", () => {
		const t0 = performance.now();
		// Explicit maxTasks rejects 100M count in O(1) memory before allocation
		const explicit = normalizeRepeatedParallelCounts(
			{ tasks: [{ agent: "worker", task: "x", count: 100_000_000 }] },
			100,
		);
		assert.equal(explicit.error?.isError, true);
		assert.match(
			explicit.error?.content[0]?.type === "text" ? explicit.error.content[0].text : "",
			/Too many parallel tasks \(100000000 after count expansion\)\. Maximum is 100/,
		);

		// Unbounded default still protects heap against absurd single-call count bombs
		const unbounded = normalizeRepeatedParallelCounts(
			{ tasks: [{ agent: "worker", task: "x", count: MAX_EXPANDED_TASKS_PER_CALL + 1 }] },
			Number.POSITIVE_INFINITY,
		);
		assert.equal(unbounded.error?.isError, true);
		assert.match(
			unbounded.error?.content[0]?.type === "text" ? unbounded.error.content[0].text : "",
			/Too many parallel tasks in a single call/,
		);

		// A huge explicit parallel.maxTasks quota STILL cannot disable the engine's single-call expansion guard
		const hugeConfiguredQuota = normalizeRepeatedParallelCounts(
			{ tasks: [{ agent: "worker", task: "x", count: MAX_EXPANDED_TASKS_PER_CALL + 1 }] },
			1_000_000,
		);
		assert.equal(hugeConfiguredQuota.error?.isError, true);
		assert.match(
			hugeConfiguredQuota.error?.content[0]?.type === "text" ? hugeConfiguredQuota.error.content[0].text : "",
			/Too many parallel tasks in a single call/,
		);

		// Safe integer overflow check
		const overflow = normalizeRepeatedParallelCounts(
			{
				tasks: [
					{ agent: "worker", task: "a", count: Number.MAX_SAFE_INTEGER },
					{ agent: "worker", task: "b", count: 1 },
				],
			},
			Number.POSITIVE_INFINITY,
		);
		assert.equal(overflow.error?.isError, true);

		// Eager worktree: true cap rejects > MAX_EAGER_WORKTREE_TASKS before creating any worktree
		const tooManyWorktrees = normalizeRepeatedParallelCounts(
			{
				worktree: true,
				tasks: [{ agent: "worker", task: "wt", count: MAX_EAGER_WORKTREE_TASKS + 1 }],
			},
			Number.POSITIVE_INFINITY,
		);
		assert.equal(tooManyWorktrees.error?.isError, true);
		assert.match(
			tooManyWorktrees.error?.content[0]?.type === "text" ? tooManyWorktrees.error.content[0].text : "",
			/Too many parallel tasks for worktree: true/,
		);

		// Renderer stays fast and bounded for count: 100_000_000
		const theme = {
			fg: (_c: string, text: string) => text,
			bold: (text: string) => text,
		};
		const rendered = renderSubagentToolCall(
			{ tasks: [{ agent: "worker", task: "huge", count: 100_000_000 }] },
			theme as never,
			{ toolCallId: "tc-huge", state: {}, invalidate: () => {} } as never,
		);
		const lines = rendered.render(120);
		assert.ok(lines.length < 1000, `bounded render lines (${lines.length}) for 100M count`);
		assert.ok(
			lines.some((line) => line.includes("100000000 total")),
			"summary mentions total count",
		);
		assert.ok(performance.now() - t0 < 500, "count rejection + bounded rendering stays O(1)");
	});

	test("executor rejects oversized count before named worktree setup and subagents:* omits queued children", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-engine-scale-prealloc-intercom-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		setSharedSubagentSlotPoolForTests({ batchSize: 2 });

		const store = new MemorySessionStore();
		const parent = await SessionManager.create(store, cwd);
		const ownerSessionId = parent.getSessionId();
		const { host } = makeHostContext(cwd, ownerSessionId);
		const ctx = {
			cwd,
			sessionManager: parent,
			model: { provider: "openai", id: "gpt-5" },
			thinkingLevel: "medium",
			modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5" }] },
			getAgentTaskHost: () => host,
		} as unknown as ExtensionContext;

		const gate = Promise.withResolvers<void>();
		let started = 0;
		const pi = {
			events: { on: () => () => {}, emit: () => {} },
			getSessionName: () => "parent-session",
			getSettings: () => ({}),
			appendEntry: (customType: string, data: unknown) => {
				void parent.appendCustomEntry(customType, data);
			},
			sendMessage: () => {},
		} as unknown as ExtensionAPI;
		const retireOwner = bindSubagentChildOwner(pi, ctx);
		cleanups.push(retireOwner);

		const executor = createSubagentExecutor({
			pi,
			state: {
				baseCwd: cwd,
				currentSessionId: ownerSessionId,
				lastUiContext: null,
				foregroundControls: new Map(),
				lastForegroundControlId: null,
				subagentInProgress: false,
			},
			config: { intercomBridge: { mode: "off" } },
			discoverAgents: () => ({ agents: [makeAgent("worker")] }),
			tempArtifactsDir: join(cwd, "artifacts"),
			getSubagentSessionRoot: () => join(cwd, "sessions"),
			runtime: {
				runSync: async (_c, _a, agent, task) => {
					started += 1;
					await gate.promise;
					return makeOkResult(agent, task);
				},
			},
		});

		// Oversized count with a named worktree on a non-git directory rejects by count BEFORE named worktree setup runs.
		const rejected = await executor.execute(
			"call-prealloc-wt",
			{
				worktree: { branch: "should-not-run" },
				tasks: [{ agent: "worker", task: "bomb", count: MAX_EXPANDED_TASKS_PER_CALL + 1 }],
			},
			new AbortController().signal,
			undefined,
			ctx,
		);
		assert.equal(rejected.isError, true);
		assert.match(
			rejected.content[0]?.type === "text" ? rejected.content[0].text : "",
			/Too many parallel tasks in a single call/,
		);

		// Explicit parallel.maxTasks above MAX_EXPANDED_TASKS_PER_CALL still cannot bypass the engine's single-call guard.
		const highQuotaExecutor = makeExecutor({
			cwd,
			parallel: { maxTasks: 1_000_000 },
			runSync: async (_c, _a, agent, task) => makeOkResult(agent, task),
		});
		const rejectedHighQuota = await highQuotaExecutor.execute(
			"call-prealloc-high-quota",
			{
				tasks: [{ agent: "worker", task: "bomb", count: MAX_EXPANDED_TASKS_PER_CALL + 1 }],
			},
			new AbortController().signal,
			undefined,
			ctx,
		);
		assert.equal(rejectedHighQuota.isError, true);
		assert.match(
			rejectedHighQuota.content[0]?.type === "text" ? rejectedHighQuota.content[0].text : "",
			/Too many parallel tasks in a single call/,
		);

		// Launch 5 children with a batch of 2: 2 start, 3 wait queued.
		const launched = await executor.execute(
			"call-queued-intercom",
			{
				tasks: Array.from({ length: 5 }, (_, i) => ({ agent: "worker", task: `q-${i}` })),
			},
			new AbortController().signal,
			undefined,
			ctx,
		);
		assert.notEqual(launched.isError, true);
		assert.equal(started, 2);
		// Record intercomTarget for all 5 children as if Intercom were enabled; listSubagentIntercomChildren must omit the 3 queued ones.
		const records = parent.getEntries().filter((e) => e.type === "custom" && e.customType === "subagent-child");
		for (let i = 0; i < records.length; i++) {
			const data = (records[i] as { data: Record<string, unknown> }).data;
			data.intercomTarget = `child-target-${i + 1}`;
		}
		const liveTargets = await listSubagentIntercomChildren(ownerSessionId);
		assert.equal(
			liveTargets.length,
			2,
			`only dispatched children are addressable while queued (${liveTargets.length})`,
		);
		gate.resolve();
	});

	test("named worktree cap counts distinct canonical checkouts, preserves per-child cwds, and prepares each target once", async () => {
		const repo = mkdtempSync(join(tmpdir(), "atomic-engine-scale-named-wt-"));
		cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: repo,
				encoding: "utf8",
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.com",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.com",
				},
			}).trim();
		git("init", "-q", "-b", "main");
		const count = MAX_EAGER_WORKTREE_TASKS + 1; // 65
		for (let i = 0; i < count; i++) {
			const dir = join(repo, `child-${i}`);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "README.md"), `child ${i}\n`);
		}
		git("add", ".");
		git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "init subdirs");

		const listWorktreeCount = () =>
			git("worktree", "list", "--porcelain")
				.split("\n")
				.filter((line) => line.startsWith("worktree ")).length;

		const spy = vi.spyOn(namedWorktree, "ensureNamedWorktree");

		// 1. 65 tasks in tracked subdirectories sharing one top-level named worktree -> accepted as 1 checkout with 65 distinct agentCwds.
		const sharedSubdirs = await prepareNamedWorktrees(
			{
				worktree: { branch: "shared" },
				tasks: Array.from({ length: count }, (_, i) => ({
					agent: "worker",
					task: `subdir-${i}`,
					cwd: `child-${i}`,
				})),
			},
			repo,
		);
		assert.equal(sharedSubdirs.error, undefined);
		assert.equal(spy.mock.calls.length, 1, "shared named worktree prepared exactly once across 65 subdirectories");
		assert.equal(listWorktreeCount(), 2, "exactly 1 new checkout created on disk");
		const childCwds = (sharedSubdirs.params?.tasks ?? []).map((t) => t.cwd);
		assert.equal(new Set(childCwds).size, count, "all 65 tasks retain distinct per-child agentCwds");
		for (let i = 0; i < count; i++) {
			assert.ok(childCwds[i]?.endsWith(`child-${i}`), `task ${i} cwd preserves child-${i} (${childCwds[i]})`);
		}

		// 2. Equivalent explicit target path spellings across 65 tasks -> accepted as 1 checkout, prepared once.
		spy.mockClear();
		const repoName = basename(repo);
		const altSpellings = await prepareNamedWorktrees(
			{
				tasks: Array.from({ length: count }, (_, i) => ({
					agent: "worker",
					task: `alt-${i}`,
					...(i % 3 === 0
						? { worktree: { branch: "alt-shared", path: "./alt-wt" } }
						: i % 3 === 1
							? { worktree: { branch: "alt-shared", path: `../${repoName}/alt-wt/` } }
							: { cwd: `child-${i}`, worktree: { branch: "alt-shared", path: "../alt-wt" } }),
				})),
			},
			repo,
		);
		assert.equal(altSpellings.error, undefined);
		assert.equal(spy.mock.calls.length, 1, "equivalent explicit path spellings collapse to one preparation");
		assert.equal(listWorktreeCount(), 3, "exactly 1 additional checkout created for alt-shared");

		// 3. Same target checkout with 65 distinct `base` values -> prepared once (guard and cache share the same identity).
		spy.mockClear();
		const varyingBase = await prepareNamedWorktrees(
			{
				tasks: Array.from({ length: count }, (_, i) => ({
					agent: "worker",
					task: `base-${i}`,
					worktree: { branch: "base-shared", base: i === 0 ? "HEAD" : `ignored-base-${i}` },
				})),
			},
			repo,
		);
		assert.equal(varyingBase.error, undefined);
		assert.equal(spy.mock.calls.length, 1, "differing base values for the same target prepare only once");
		assert.equal(listWorktreeCount(), 4, "exactly 1 additional checkout created for base-shared");

		// 4. 65 distinct named checkouts -> refused BEFORE calling ensureNamedWorktree even once (0 checkouts created).
		spy.mockClear();
		const beforeCount = listWorktreeCount();
		const overCap = await prepareNamedWorktrees(
			{
				tasks: Array.from({ length: count }, (_, i) => ({
					agent: "worker",
					task: `distinct-${i}`,
					worktree: { branch: `wt-distinct-${i}` },
				})),
			},
			repo,
		);
		assert.equal(overCap.error?.isError, true);
		assert.match(
			overCap.error?.content[0]?.type === "text" ? overCap.error.content[0].text : "",
			/Too many distinct named worktrees in a single call/,
		);
		assert.equal(spy.mock.calls.length, 0, "over-cap distinct checkouts fail before any preparation runs");
		assert.equal(listWorktreeCount(), beforeCount, "zero checkouts created on disk when over cap");
	});
});
