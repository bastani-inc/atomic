import assert from "node:assert/strict";
import { resolve } from "node:path";
import { type ToolCall, validateToolArguments } from "@bastani/atomic-ai";
import { makeStrictJsonSchema } from "@bastani/atomic-ai/api/constrained-sampling";
import { describe, it, vi } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { SESSION_FORMAT_VERSION, type SessionStore } from "../src/core/storage/session/types.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { DEFAULT_HISTORY_BUDGET } from "../src/core/tools/history-session.js";
import {
	BACKGROUND_HISTORY_TIME_MS,
	type HistoryTaskCompletionMessage,
	HistoryTaskRegistry,
} from "../src/core/tools/history-tasks.js";
import { createKillToolDefinition } from "../src/core/tools/kill.js";
import { createReadToolDefinition } from "../src/core/tools/read.js";
import type { InternalResourceContext } from "../src/core/tools/resource-selectors.js";
import { createSearchToolDefinition } from "../src/core/tools/search.js";
import { createHarness } from "./suite/harness.js";

const PROJECT = resolve("/projects/background-history");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
/** The router's own time budget: a slow store runs it out long before the observation budget. */
const ROUTER_TIME_BUDGET_MS = 40;
/** The observation budget the tests give a call that names no wait. */
const OBSERVATION_BUDGET_MS = 150;
/** How long a waiting observation may take before the test calls it hung. */
const SETTLE_WAIT_MS = 5_000;
/** Entries in a session that takes several store reads to scan. */
const LONG_SESSION_ENTRIES = 1_000;
/** How long a background search is given to reach its backtracking pattern before a foreground search starts. */
const BACKTRACKING_HEAD_START_MS = 300;
/** The refusal past the history tasks a session runs at once, worded as the shell commands' limit is. */
const LIMIT_MESSAGE =
	"4 history searches and reads are already running in this session, the most it runs at once. Stop one you no longer need with kill, or wait for one to finish, then run this one again.";

function entry(seq: number, text: string): SessionEntry {
	const at = BASE + seq * 1_000;
	return {
		type: "message",
		id: `e${seq}`,
		parentId: seq === 1 ? null : `e${seq - 1}`,
		timestamp: new Date(at).toISOString(),
		message: { role: "user", content: text, timestamp: at },
	};
}

/**
 * A store whose entry reads wait for `open()` while the gate is closed, as a remote store that answers slowly. The
 * first `answered` reads pass the gate.
 */
async function gatedStore(
	entries: SessionEntry[] = [entry(1, "first line"), entry(2, "the NEEDLE is here"), entry(3, "last line")],
	answered = 0,
): Promise<{ store: SessionStore; open: () => void; reads: () => number }> {
	const base = new MemorySessionStore();
	await base.create(
		{ id: "slow", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
		entries,
	);
	let gate: (() => void) | undefined;
	let opened = false;
	let reads = 0;
	const waiting = new Promise<void>((resolve) => {
		gate = resolve;
	});
	const store = new Proxy(base, {
		get(target, key) {
			if (key === "searchIndex") return undefined;
			if (key === "readEntryRange")
				return async (...args: Parameters<MemorySessionStore["readEntryRange"]>) => {
					if (!opened && ++reads > answered) await waiting;
					return target.readEntryRange(...args);
				};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as SessionStore;
	return {
		store,
		open: () => {
			opened = true;
			gate?.();
		},
		reads: () => reads,
	};
}

function tools(store: SessionStore, routerTimeBudgetMs = ROUTER_TIME_BUDGET_MS) {
	const notices: HistoryTaskCompletionMessage[] = [];
	let delivered: () => void = () => {};
	const noticeArrived = new Promise<void>((resolve) => {
		delivered = resolve;
	});
	const registry = new HistoryTaskRegistry({
		notify: (message) => {
			notices.push(message);
			delivered();
		},
		automaticBudgetMs: () => OBSERVATION_BUDGET_MS,
	});
	const router = createHistoryRouter({
		cwd: PROJECT,
		sessionStore: () => store,
		budget: { timeMs: routerTimeBudgetMs },
	});
	const ctx = { internalResourceRouter: router, cwd: PROJECT } as InternalResourceContext;
	const historyTasks = () => registry;
	const search = createSearchToolDefinition(PROJECT, { historyTasks });
	const read = createReadToolDefinition(PROJECT, { historyTasks });
	const kill = createKillToolDefinition({ historyTasks });
	const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
		result.content.map((block) => block.text ?? "").join("\n");
	return {
		registry,
		notices,
		noticeArrived,
		search: async (args: Record<string, unknown>) =>
			search.execute("search", args as never, undefined, undefined, ctx as never),
		read: async (args: Record<string, unknown>) =>
			read.execute("read", args as never, undefined, undefined, ctx as never),
		kill: async (id: string) => textOf(await kill.execute("kill", { id }, undefined, undefined, ctx as never)),
		textOf,
		plainSearch: async (args: Record<string, unknown>) =>
			textOf(
				await createSearchToolDefinition(PROJECT).execute(
					"search",
					args as never,
					undefined,
					undefined,
					ctx as never,
				),
			),
	};
}

/**
 * Moves a scan's clocks onto fake time: the timers a call sets, the clock its time budget reads, and the timeout
 * signals that end its store reads (Node runs those on timers of its own, which fake timers leave alone).
 */
function useFakeClock(): () => void {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
		return controller.signal;
	});
	return () => {
		timeout.mockRestore();
		vi.useRealTimers();
	};
}

function taskIdOf(result: { details?: unknown }): string {
	const id = (result.details as { historyTask?: { taskId?: string } } | undefined)?.historyTask?.taskId;
	assert.ok(id, "the call went on as a background history task");
	return id;
}

describe("background history tasks", () => {
	it("a search of a slow store returns a task ID within its observation budget, then delivers its whole result", async () => {
		const { store, open } = await gatedStore();
		const t = tools(store);
		const started = performance.now();
		const yielded = await t.search({ pattern: "NEEDLE", paths: "history://sessions/slow" });
		const elapsed = performance.now() - started;
		const id = taskIdOf(yielded);
		assert.ok(elapsed < SETTLE_WAIT_MS, `the call yielded after ${Math.round(elapsed)} ms`);
		assert.ok(elapsed >= OBSERVATION_BUDGET_MS - 5, "the call was observed for its budget first");
		assert.match(t.textOf(yielded), new RegExp(`History search is still running \\(task ${id}\\)`));
		assert.match(t.textOf(yielded), /kill\(\{ id: "history-\d+" \}\)/);

		open();
		await t.noticeArrived;
		const [notice] = t.notices;
		assert.ok(notice);
		assert.equal(notice.customType, "task-completion");
		assert.equal(notice.details.taskId, id);
		assert.equal(notice.details.notification.status, "completed");
		assert.match(notice.content, /^Background history search completed: \/NEEDLE\/ in history:\/\/sessions\/slow$/m);
		assert.match(notice.content, /^history:\/\/sessions\/slow:2: the NEEDLE is here$/m);
		assert.doesNotMatch(notice.content, /time budget/, "the background scan ran past the router's own time budget");
	});

	it("read and search treat a budget without a wait kind as a foreground budget (#6758)", async () => {
		const { store, open } = await gatedStore();
		const t = tools(store);
		try {
			const read = await t.read({ path: "history://sessions/slow:1-3", wait: { budgetMs: 0 } });
			const search = await t.search({
				pattern: "NEEDLE",
				paths: "history://sessions/slow",
				wait: { budgetMs: "0" },
			});
			assert.notEqual(taskIdOf(read), taskIdOf(search));
		} finally {
			open();
			await t.registry.close();
		}
	});

	it("foreground history calls without a budget yield at the owner default (#6758)", async () => {
		const { store, open } = await gatedStore();
		const t = tools(store);
		const restoreClock = useFakeClock();
		const calls = [
			t.read({ path: "history://sessions/slow:1-3", wait: { kind: "foreground" } }),
			t.search({
				pattern: "NEEDLE",
				paths: "history://sessions/slow",
				wait: { kind: "foreground", budgetMs: null },
			}),
		];
		const receipts: string[] = [];
		const settled = Promise.allSettled(calls.map(async (call) => receipts.push(taskIdOf(await call))));
		try {
			await vi.advanceTimersByTimeAsync(OBSERVATION_BUDGET_MS - 1);
			assert.deepEqual(receipts, []);
			await vi.advanceTimersByTimeAsync(1);
			assert.equal(receipts.length, 2, "both calls yielded without waiting for the store");
		} finally {
			open();
			await settled;
			await t.registry.close();
			restoreClock();
		}
	});

	it("a wait observes a background search and returns its result instead of a notice", async () => {
		const { store, open } = await gatedStore();
		const t = tools(store);
		const id = taskIdOf(
			await t.search({ pattern: "NEEDLE", paths: "history://sessions/slow", wait: { kind: "background" } }),
		);

		const pending = await t.search({ action: "wait", id, budgetMs: 20 });
		assert.equal(taskIdOf(pending), id);

		const settling = t.search({ action: "wait", id, budgetMs: SETTLE_WAIT_MS });
		open();
		const settled = await settling;
		assert.match(t.textOf(settled), /^history:\/\/sessions\/slow:2: the NEEDLE is here$/m);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(t.notices.length, 0, "the waited result is not delivered a second time");

		const late = await t.read({ action: "wait", id });
		assert.match(t.textOf(late), /the NEEDLE is here/, "a finished task still answers a later wait");
	});

	it("kill stops a background read and its scan, with no notice", async () => {
		const { store, open } = await gatedStore();
		const t = tools(store);
		const id = taskIdOf(await t.read({ path: "history://sessions/slow:1-3", wait: { kind: "background" } }));
		assert.match(await t.kill(id), new RegExp(`History read ${id} was stopped`));
		open();
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(t.notices.length, 0);
		const after = await t.read({ action: "wait", id });
		assert.equal(after.isError, true);
		assert.match(t.textOf(after), /was stopped before it finished/);
		assert.match(await t.kill(id), /had already finished; nothing to stop/);
	});

	it("a search of a fast store returns inline exactly as without background tasks", async () => {
		const { store, open } = await gatedStore();
		open();
		const t = tools(store);
		const args = { pattern: "NEEDLE|line", paths: "history://sessions/slow" };
		const inline = await t.search(args);
		assert.equal((inline.details as { historyTask?: unknown } | undefined)?.historyTask, undefined);
		assert.equal(t.textOf(inline), await t.plainSearch(args));
		assert.equal(t.notices.length, 0);
	});

	it("closing stops running tasks without notices, and later calls run inline with the default budget", async () => {
		const { store } = await gatedStore();
		const t = tools(store);
		const id = taskIdOf(
			await t.search({ pattern: "NEEDLE", paths: "history://sessions/slow", wait: { kind: "background" } }),
		);
		await t.registry.close();
		await assert.rejects(t.search({ action: "wait", id }), /Unknown history task/);
		const inline = t.textOf(await t.search({ pattern: "NEEDLE", paths: "history://sessions/slow" }));
		assert.match(inline, /time budget ran out/);
		assert.equal(t.notices.length, 0);
	});

	it("runs at most 4 history tasks at once and refuses the next with a message, until one is stopped", async () => {
		const { store, open } = await gatedStore();
		const t = tools(store);
		const ids: string[] = [];
		for (let index = 0; index < 4; index++)
			ids.push(
				taskIdOf(
					await t.search({ pattern: "NEEDLE", paths: "history://sessions/slow", wait: { kind: "background" } }),
				),
			);
		await assert.rejects(
			t.search({ pattern: "NEEDLE", paths: "history://sessions/slow", wait: { kind: "background" } }),
			{ message: LIMIT_MESSAGE },
		);
		await assert.rejects(t.read({ path: "history://sessions/slow:1-3" }), { message: LIMIT_MESSAGE });
		await t.kill(ids[0]!);
		taskIdOf(await t.search({ pattern: "NEEDLE", paths: "history://sessions/slow", wait: { kind: "background" } }));
		open();
		await t.registry.close();
	});

	it("a history task stops at its time limit and says where to continue (#7111)", async () => {
		// Long enough to take several reads. The first is answered, so the scan has started its time budget when the
		// next one waits.
		const { store, open, reads } = await gatedStore(
			[
				...Array.from({ length: LONG_SESSION_ENTRIES - 1 }, (_, index) => entry(index + 1, `filler ${index + 1}`)),
				entry(LONG_SESSION_ENTRIES, "the NEEDLE is here"),
			],
			1,
		);
		const t = tools(store);
		const restoreClock = useFakeClock();
		try {
			const launched = await t.search({
				pattern: "NEEDLE",
				paths: "history://sessions/slow",
				wait: { kind: "background" },
			});
			taskIdOf(launched);
			assert.match(
				t.textOf(launched),
				/It runs for at most 2 minutes in all, then stops with a "continue with" URL if it has not finished/,
			);
			while (reads() < 2) await new Promise((resolve) => setImmediate(resolve));
			await vi.advanceTimersByTimeAsync(BACKGROUND_HISTORY_TIME_MS + 1_000);
			await t.noticeArrived;
		} finally {
			restoreClock();
			open();
		}
		const [notice] = t.notices;
		assert.equal(notice?.details.notification.status, "completed");
		assert.match(
			notice?.content ?? "",
			/^history:\/\/sessions\/slow:0: \[searched no entries from entry 1 of 1000; the time budget ran out; continue with history:\/\/sessions\/slow\?cursor=1\]$/m,
		);
	});

	it("a history task stops at its time limit even when an early read used most of it (#7111)", async () => {
		const base = new MemorySessionStore();
		await base.create(
			{ id: "slow", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			[entry(1, "first line"), entry(2, "the NEEDLE is here")],
		);
		const headerMs = BACKGROUND_HISTORY_TIME_MS - 20_000;
		let headerAsked = false;
		let entriesAsked = false;
		// The session's header takes most of the time limit, and its entries never come.
		const store = new Proxy(base, {
			get(target, key) {
				if (key === "searchIndex") return undefined;
				if (key === "readHeader")
					return async (...args: Parameters<MemorySessionStore["readHeader"]>) => {
						headerAsked = true;
						await new Promise((resolve) => setTimeout(resolve, headerMs));
						return target.readHeader(...args);
					};
				if (key === "readEntryRange")
					return (...args: Parameters<MemorySessionStore["readEntryRange"]>) => {
						if (args[1].toSeq < args[1].fromSeq) return target.readEntryRange(...args);
						entriesAsked = true;
						return new Promise(() => {});
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as SessionStore;
		const t = tools(store);
		const restoreClock = useFakeClock();
		try {
			taskIdOf(
				await t.search({ pattern: "NEEDLE", paths: "history://sessions/slow", wait: { kind: "background" } }),
			);
			// The task's steps between reads wait for event-loop turns, not timers.
			// The fake clock leaves `Date` alone, so it bounds these waits in real time.
			const turnsUntil = async (done: () => boolean) => {
				const until = Date.now() + SETTLE_WAIT_MS;
				while (!done() && Date.now() < until) await new Promise((resolve) => setImmediate(resolve));
			};
			await turnsUntil(() => headerAsked);
			await vi.advanceTimersByTimeAsync(headerMs);
			await turnsUntil(() => entriesAsked);
			assert.ok(entriesAsked, "the search went on to the entries");
			await vi.advanceTimersByTimeAsync(BACKGROUND_HISTORY_TIME_MS - headerMs + 1_000);
			await turnsUntil(() => t.notices.length > 0);
			assert.equal(t.notices.length, 1, "the task ended at its time limit");
		} finally {
			restoreClock();
		}
		assert.match(
			t.notices[0]?.content ?? "",
			/^history:\/\/sessions\/slow:0: \[searched no entries from entry 1 of 2; the time budget ran out; continue with history:\/\/sessions\/slow\?cursor=1\]$/m,
		);
	});

	it("a history task that searches several sessions stops at one time limit for all of them (#7111)", async () => {
		const base = new MemorySessionStore();
		for (const id of ["slow", "slower"])
			await base.create(
				{ id, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
				[entry(1, "first line"), entry(2, "the NEEDLE is here")],
			);
		const asked = new Set<string>();
		// Both sessions' entries never come.
		const store = new Proxy(base, {
			get(target, key) {
				if (key === "searchIndex") return undefined;
				if (key === "readEntryRange")
					return (...args: Parameters<MemorySessionStore["readEntryRange"]>) => {
						if (args[1].toSeq < args[1].fromSeq) return target.readEntryRange(...args);
						asked.add(args[0]);
						return new Promise(() => {});
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as SessionStore;
		const t = tools(store);
		const restoreClock = useFakeClock();
		try {
			taskIdOf(
				await t.search({
					pattern: "NEEDLE",
					paths: ["history://sessions/slow", "history://sessions/slower"],
					wait: { kind: "background" },
				}),
			);
			// The fake clock leaves `Date` alone, so it bounds these waits in real time.
			const turnsUntil = async (done: () => boolean) => {
				const until = Date.now() + SETTLE_WAIT_MS;
				while (!done() && Date.now() < until) await new Promise((resolve) => setImmediate(resolve));
			};
			await turnsUntil(() => asked.has("slow"));
			await vi.advanceTimersByTimeAsync(BACKGROUND_HISTORY_TIME_MS + 1_000);
			// The second session starts after the time limit: it gets none of the time the first one used.
			await turnsUntil(() => t.notices.length > 0);
			assert.ok(!asked.has("slower"), "the second session is not read after the time limit");
			assert.equal(t.notices.length, 1, "the task ended at its time limit");
		} finally {
			restoreClock();
		}
		const content = t.notices[0]?.content ?? "";
		assert.match(
			content,
			/^history:\/\/sessions\/slow:0: \[searched no entries from entry 1 of 2; the time budget ran out; continue with history:\/\/sessions\/slow\?cursor=1\]$/m,
		);
		assert.match(
			content,
			/^history:\/\/sessions\/slower:0: \[the time budget ran out before this search started; continue with history:\/\/sessions\/slower\]$/m,
		);
	});

	it("a history task past its time limit reads no more sessions and still says where to continue in each (#7111)", async () => {
		const base = new MemorySessionStore();
		const ids = Array.from({ length: 10 }, (_, index) => `stalled-${index}`);
		for (const id of ids)
			await base.create(
				{ id, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
				[entry(1, "the NEEDLE is here")],
			);
		const headersAsked: string[] = [];
		// No session's header ever comes.
		const store = new Proxy(base, {
			get(target, key) {
				if (key === "searchIndex") return undefined;
				if (key === "readHeader")
					return (id: string) => {
						headersAsked.push(id);
						return new Promise(() => {});
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as SessionStore;
		const t = tools(store);
		const restoreClock = useFakeClock();
		try {
			taskIdOf(
				await t.search({
					pattern: "NEEDLE",
					paths: ids.map((id) => `history://sessions/${id}`),
					wait: { kind: "background" },
				}),
			);
			// The fake clock leaves `Date` alone, so it bounds these waits in real time.
			const turnsUntil = async (done: () => boolean) => {
				const until = Date.now() + SETTLE_WAIT_MS;
				while (!done() && Date.now() < until) await new Promise((resolve) => setImmediate(resolve));
			};
			await turnsUntil(() => headersAsked.length > 0);
			await vi.advanceTimersByTimeAsync(BACKGROUND_HISTORY_TIME_MS + 1_000);
			await turnsUntil(() => t.notices.length > 0);
			assert.equal(
				t.notices.length,
				1,
				"the task ended at its time limit, with no more time for the other sessions",
			);
		} finally {
			restoreClock();
		}
		assert.deepEqual(headersAsked, ["stalled-0"], "no session is read after the time limit");
		const content = t.notices[0]?.content ?? "";
		for (const id of ids)
			assert.match(content, new RegExp(`continue with history://sessions/${id}\\]`), `a continuation for ${id}`);
	});

	it("kill stops a history task that has run for most of its time limit", async () => {
		const { store } = await gatedStore();
		const t = tools(store);
		const restoreClock = useFakeClock();
		let id: string;
		try {
			id = taskIdOf(
				await t.search({ pattern: "NEEDLE", paths: "history://sessions/slow", wait: { kind: "background" } }),
			);
			await vi.advanceTimersByTimeAsync(BACKGROUND_HISTORY_TIME_MS - 10_000);
		} finally {
			restoreClock();
		}
		assert.equal(taskIdOf(await t.search({ action: "wait", id, budgetMs: 0 })), id, "it is still running");
		assert.match(await t.kill(id), new RegExp(`History search ${id} was stopped`));
		assert.equal(t.notices.length, 0);
	});

	it("a background search stuck on a backtracking pattern leaves a foreground search its whole budget", async () => {
		const { store, open } = await gatedStore([entry(1, `${"a".repeat(40)}!`), entry(2, "the NEEDLE is here")]);
		open();
		const t = tools(store, DEFAULT_HISTORY_BUDGET.timeMs);
		// The lookaheads keep both patterns off the native engine, so each runs on a pattern worker.
		const stuck = taskIdOf(
			await t.search({ pattern: "(?=a)(a+)+$", paths: "history://sessions/slow", wait: { kind: "background" } }),
		);
		try {
			await new Promise((resolve) => setTimeout(resolve, BACKTRACKING_HEAD_START_MS));
			assert.equal(
				taskIdOf(await t.search({ action: "wait", id: stuck, budgetMs: 0 })),
				stuck,
				"it is still running",
			);

			const args = { pattern: "(?=N)NEEDLE", paths: "history://sessions/slow" };
			// One search under the router's own time budget, and one observed for that same amount of time.
			for (const search of [
				() => t.plainSearch(args),
				async () =>
					t.textOf(
						await t.search({ ...args, wait: { kind: "foreground", budgetMs: DEFAULT_HISTORY_BUDGET.timeMs } }),
					),
			]) {
				const started = performance.now();
				const foreground = await search();
				const elapsed = performance.now() - started;
				assert.match(foreground, /^history:\/\/sessions\/slow:2: the NEEDLE is here$/m);
				assert.doesNotMatch(foreground, /budget ran out/);
				assert.ok(elapsed < DEFAULT_HISTORY_BUDGET.timeMs, `the foreground search took ${Math.round(elapsed)} ms`);
			}
		} finally {
			assert.match(await t.kill(stuck), new RegExp(`History search ${stuck} was stopped`));
		}
		assert.equal(t.notices.length, 0);
	});

	it("refuses a malformed wait like bash does", async () => {
		const { store } = await gatedStore();
		const t = tools(store);
		await assert.rejects(
			t.search({ pattern: "NEEDLE", paths: "history://sessions/slow", wait: { kind: "foreground", budgetMs: -1 } }),
			/Invalid wait/,
		);
		await assert.rejects(t.search({ action: "wait", id: "history-1", budgetMs: Number.NaN }), /Invalid search wait/);
	});

	it("a session's history tasks stop when the session closes", async () => {
		const harness = await createHarness();
		let stopped: AbortSignal | undefined;
		try {
			const registry = harness.session._getHistoryTasks();
			assert.ok(registry);
			const receipt = await registry.run({
				kind: "search",
				subject: "/x/ in history://sessions",
				wait: { kind: "background" },
				signal: undefined,
				run: (signal) => {
					stopped = signal;
					return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
				},
			});
			assert.ok(HistoryTaskRegistry.isTaskId(taskIdOf(receipt)));
		} finally {
			await harness.cleanup();
		}
		assert.equal(stopped?.aborted, true);
		assert.equal(harness.session._getHistoryTasks(), undefined);
	});

	it("accepts null values for omitted optional arguments on read and search (strict JSON schema ergonomics)", async () => {
		const { store, open } = await gatedStore();
		const t = tools(store);
		const readTool = createReadToolDefinition(PROJECT, { historyTasks: () => t.registry });
		const searchTool = createSearchToolDefinition(PROJECT, { historyTasks: () => t.registry });

		// Verify strict JSON schema conversion makes every read property required+nullable (like Gemini strict mode).
		const strictReadSchema = makeStrictJsonSchema(readTool.parameters) as {
			required?: string[];
			properties?: Record<string, { properties?: Record<string, unknown>; required?: string[]; anyOf?: unknown[] }>;
		};
		assert.deepEqual([...(strictReadSchema.required ?? [])].sort(), ["action", "budgetMs", "id", "path", "wait"]);

		const prepareAndValidate = (
			tool: typeof readTool | typeof searchTool,
			args: Record<string, unknown>,
		): Record<string, unknown> => {
			const prepared = tool.prepareArguments?.(args) ?? args;
			const toolCall: ToolCall = {
				type: "toolCall",
				id: "test",
				name: tool.name,
				arguments: prepared as Record<string, unknown>,
			};
			return validateToolArguments(tool, toolCall) as Record<string, unknown>;
		};

		// read: all omitted nullable fields -> stripped cleanly
		assert.deepEqual(
			prepareAndValidate(readTool, {
				path: "history://sessions/slow:1-3",
				action: null,
				id: null,
				budgetMs: null,
				wait: null,
			}),
			{ path: "history://sessions/slow:1-3" },
		);
		// read: wait with budgetMs: null (background and foreground)
		assert.deepEqual(
			prepareAndValidate(readTool, {
				path: "history://sessions/slow:1-3",
				action: null,
				id: null,
				budgetMs: null,
				wait: { kind: "background", budgetMs: null },
			}),
			{ path: "history://sessions/slow:1-3", wait: { kind: "background" } },
		);
		assert.deepEqual(
			prepareAndValidate(readTool, {
				path: "history://sessions/slow:1-3",
				wait: { kind: "foreground", budgetMs: null },
			}),
			{ path: "history://sessions/slow:1-3", wait: { kind: "foreground" } },
		);
		// read: action wait with nullable call fields and null budgetMs
		assert.deepEqual(
			prepareAndValidate(readTool, {
				action: "wait",
				id: "history-1",
				budgetMs: null,
				path: null,
				wait: null,
			}),
			{ action: "wait", id: "history-1" },
		);

		// search: all omitted nullable fields including skip: null
		assert.deepEqual(
			prepareAndValidate(searchTool, {
				pattern: "NEEDLE",
				paths: "history://sessions/slow",
				skip: null,
				action: null,
				id: null,
				budgetMs: null,
				wait: null,
				i: null,
				case: null,
				gitignore: null,
			}),
			{ pattern: "NEEDLE", paths: "history://sessions/slow" },
		);
		assert.deepEqual(
			prepareAndValidate(searchTool, {
				pattern: "NEEDLE",
				paths: null,
				skip: null,
				action: null,
				id: null,
				budgetMs: null,
				wait: { kind: "background", budgetMs: null },
				i: null,
				case: null,
				gitignore: null,
			}),
			{ pattern: "NEEDLE", wait: { kind: "background" } },
		);
		assert.deepEqual(
			prepareAndValidate(searchTool, {
				action: "wait",
				id: "history-2",
				budgetMs: null,
				pattern: null,
				paths: null,
				i: null,
				case: null,
				gitignore: null,
				skip: null,
				wait: null,
			}),
			{ action: "wait", id: "history-2" },
		);

		// End-to-end execution with raw null fields (also covering direct execute without prepareArguments).
		const bgRead = await t.read({
			path: "history://sessions/slow:1-3",
			action: null,
			id: null,
			budgetMs: null,
			wait: { kind: "background", budgetMs: null },
		});
		const readTaskId = taskIdOf(bgRead);
		const bgSearch = await t.search({
			pattern: "NEEDLE",
			paths: "history://sessions/slow",
			skip: null,
			action: null,
			id: null,
			budgetMs: null,
			wait: { kind: "background", budgetMs: null },
			i: null,
			case: null,
			gitignore: null,
		});
		const searchTaskId = taskIdOf(bgSearch);

		open();
		const waitedRead = await t.read({
			action: "wait",
			id: readTaskId,
			budgetMs: null,
			path: null,
			wait: null,
		});
		assert.match(t.textOf(waitedRead), /the NEEDLE is here/);
		const waitedSearch = await t.search({
			action: "wait",
			id: searchTaskId,
			budgetMs: null,
			pattern: null,
			paths: null,
			i: null,
			case: null,
			gitignore: null,
			skip: null,
			wait: null,
		});
		assert.match(t.textOf(waitedSearch), /history:\/\/sessions\/slow:2: the NEEDLE is here/);

		// Direct foreground read/search with wait: null and action: null
		const fgRead = await t.read({
			path: "history://sessions/slow:1-3",
			action: null,
			id: null,
			budgetMs: null,
			wait: null,
		});
		assert.match(t.textOf(fgRead), /the NEEDLE is here/);
		const fgSearch = await t.search({
			pattern: "NEEDLE",
			paths: "history://sessions/slow",
			action: null,
			id: null,
			budgetMs: null,
			wait: { kind: "foreground", budgetMs: null },
			skip: null,
		});
		assert.match(t.textOf(fgSearch), /history:\/\/sessions\/slow:2: the NEEDLE is here/);

		// Plain file read with strict-schema null fields (like Gemini's default read call)
		const localRead = createReadToolDefinition(process.cwd());
		const plain = await localRead.execute("plain-read", {
			path: "package.json:1-3",
			action: null,
			id: null,
			budgetMs: null,
			wait: null,
		} as never);
		assert.match(t.textOf(plain), /@bastani\/atomic/);
	});

	it("still strictly rejects genuinely invalid read and search arguments", async () => {
		const { store } = await gatedStore();
		const t = tools(store);
		const readTool = createReadToolDefinition(PROJECT, { historyTasks: () => t.registry });
		const searchTool = createSearchToolDefinition(PROJECT, { historyTasks: () => t.registry });

		const invalidReadInputs: Record<string, unknown>[] = [
			{},
			{ path: null, action: null, id: null, budgetMs: null, wait: null },
			{ action: "wait" },
			{ action: "wait", id: null },
			{ action: "wait", id: 123 },
			{ action: "wait", id: "history-1", path: "history://sessions" },
			{ action: "wait", id: "history-1", wait: { kind: "background" } },
			{ action: "wait", id: "history-1", extra: null },
			{ action: "bogus", id: "history-1" },
			{ action: "bogus", path: "history://sessions" },
			{ path: "history://sessions", id: "history-1" },
			{ path: "history://sessions", budgetMs: 0 },
			{ path: "history://sessions", wait: { kind: "background", budgetMs: 100 } },
			{ path: "history://sessions", wait: { kind: "background", budgetMs: 0 } },
			{ path: "history://sessions", wait: { kind: "foreground", budgetMs: -1 } },
			{ path: "history://sessions", wait: { kind: "foreground", budgetMs: Number.NaN } },
			{ path: "history://sessions", wait: { kind: "foreground", budgetMs: "1e2" } },
			{ path: "history://sessions", wait: { kind: "foreground", extra: null } },
			{ action: "wait", id: "history-1", budgetMs: -1 },
			{ action: "wait", id: "history-1", budgetMs: Number.NaN },
			{ action: "wait", id: "history-1", budgetMs: "1e2" },
		];
		for (const args of invalidReadInputs) {
			assert.throws(() => readTool.prepareArguments!(args), /Invalid/, `read prepare: ${JSON.stringify(args)}`);
			await assert.rejects(t.read(args), /Invalid/, `read execute: ${JSON.stringify(args)}`);
		}

		const invalidSearchInputs: Record<string, unknown>[] = [
			{},
			{ pattern: null, paths: "history://sessions", action: null, id: null, budgetMs: null, wait: null },
			{ action: "wait" },
			{ action: "wait", id: null },
			{ action: "wait", id: "history-1", pattern: "NEEDLE" },
			{ action: "wait", id: "history-1", paths: "history://sessions" },
			{ action: "wait", id: "history-1", wait: { kind: "background" } },
			{ action: "wait", id: "history-1", i: true },
			{ action: "wait", id: "history-1", extra: null },
			{ action: "bogus", id: "history-1" },
			{ pattern: "NEEDLE", id: "history-1" },
			{ pattern: "NEEDLE", budgetMs: 10 },
			{ pattern: "NEEDLE", wait: { kind: "background", budgetMs: 100 } },
			{ pattern: "NEEDLE", wait: { kind: "foreground", budgetMs: -1 } },
			{ pattern: "NEEDLE", wait: { kind: "foreground", budgetMs: "1e2" } },
			{ action: "wait", id: "history-1", budgetMs: -1 },
			{ action: "wait", id: "history-1", budgetMs: Number.NaN },
			{ action: "wait", id: "history-1", budgetMs: "1e2" },
		];
		for (const args of invalidSearchInputs) {
			assert.throws(() => searchTool.prepareArguments!(args), /Invalid/, `search prepare: ${JSON.stringify(args)}`);
			await assert.rejects(t.search(args), /Invalid/, `search execute: ${JSON.stringify(args)}`);
		}
	});
});
