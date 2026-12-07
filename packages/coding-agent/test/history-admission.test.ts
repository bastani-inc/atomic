import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import type { HistoryTaskKind } from "../src/core/tools/history-tasks.js";
import type { InternalResourceContext } from "../src/core/tools/resource-selectors.js";
import { BASE, header, PROJECT, random, randomSession } from "./history-indexer-stores.js";

let historySearchPlaces!: typeof import("../src/core/tools/history-admission.js").historySearchPlaces;
let runAsHistorySearch!: typeof import("../src/core/tools/history-admission.js").runAsHistorySearch;
let createHistoryRouter!: typeof import("../src/core/tools/history-protocol.js").createHistoryRouter;
let historyCallBound!: typeof import("../src/core/tools/history-session.js").historyCallBound;
let historyTaskDeadline!: typeof import("../src/core/tools/history-session.js").historyTaskDeadline;
let BACKGROUND_HISTORY_TIME_MS!: number;
let HistoryTaskRegistry!: typeof import("../src/core/tools/history-tasks.js").HistoryTaskRegistry;
let MAX_ACTIVE_HISTORY_TASKS!: number;
const cleanups: (() => void)[] = [];

interface Started {
	readonly name: string;
	/** The time left before the call's time limit, as it started. */
	readonly limitLeftMs: number;
	readonly finish: (failure?: Error) => void;
	/** Calls `listener` when the call is stopped, after the call gives its place back. */
	readonly onAbort: (listener: () => void) => void;
	/** Stops the call as kill does. */
	readonly stopSelf: () => Promise<string>;
}

/**
 * Calls run through history task registries, each of a session that runs up to {@link MAX_ACTIVE_HISTORY_TASKS} at
 * once, as the subagents of one process do. Each call runs until the test finishes it.
 */
function harness() {
	const started: Started[] = [];
	const open = new Set<Started>();
	let running = 0;
	const overLimit: string[] = [];
	const registries: InstanceType<typeof HistoryTaskRegistry>[] = [];
	const notices: string[] = [];
	cleanups.push(() => {
		for (const each of [...open]) each.finish();
		for (const registry of registries) void registry.close();
	});
	const registryFor = (index: number) => {
		const at = Math.floor(index / MAX_ACTIVE_HISTORY_TASKS);
		registries[at] ??= new HistoryTaskRegistry({
			notify: (message) => {
				notices.push(message.content);
			},
			automaticBudgetMs: () => 0,
		});
		return registries[at]!;
	};
	let calls = 0;
	/** Starts a call in the background; `stop` stops it as kill does. */
	const call = async (name: string, kind: HistoryTaskKind = "search") => {
		const registry = registryFor(calls++);
		let taskId = "";
		const stop = () => registry.cancel(taskId);
		const result = await registry.run({
			kind,
			subject: name,
			wait: { kind: "background" },
			signal: undefined,
			run: (signal) =>
				new Promise((resolve, reject) => {
					if (kind === "search") {
						running++;
						const cap = historySearchPlaces();
						if (running > cap) overLimit.push(`${name}: ${running} running > ${cap} places`);
					}
					const deadline = historyTaskDeadline.getStore() ?? Number.POSITIVE_INFINITY;
					let settled = false;
					const entry: Started = {
						name,
						limitLeftMs: deadline - performance.now(),
						finish: (failure) => {
							if (settled) return;
							settled = true;
							open.delete(entry);
							if (kind === "search") running--;
							if (failure) reject(failure);
							else resolve({ content: [{ type: "text", text: name }], details: undefined });
						},
						onAbort: (listener) => signal?.addEventListener("abort", listener, { once: true }),
						stopSelf: () => stop(),
					};
					open.add(entry);
					started.push(entry);
					// A call named "stuck…" doesn't end when it is stopped, as one waiting on a store that stopped answering.
					if (!name.startsWith("stuck"))
						signal?.addEventListener(
							"abort",
							() => {
								if (settled) return;
								settled = true;
								open.delete(entry);
								if (kind === "search") running--;
								reject(signal.reason);
							},
							{ once: true },
						);
				}),
		});
		taskId = (result.details as { historyTask: { taskId: string } }).historyTask.taskId;
		return { stop, wait: () => registry.wait(taskId, 0, undefined) };
	};
	return { started, call, notices, overLimit };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("history searches the process runs at once", () => {
	// Fresh admission state per test: fake-timer tests feed 2-minute durations into the process's adaptive limit,
	// which would otherwise shrink the limit mid-way through a later test.
	beforeEach(async () => {
		vi.resetModules();
		({ historySearchPlaces, runAsHistorySearch } = await import("../src/core/tools/history-admission.js"));
		({ createHistoryRouter } = await import("../src/core/tools/history-protocol.js"));
		({ historyCallBound, historyTaskDeadline } = await import("../src/core/tools/history-session.js"));
		({ BACKGROUND_HISTORY_TIME_MS, HistoryTaskRegistry, MAX_ACTIVE_HISTORY_TASKS } = await import(
			"../src/core/tools/history-tasks.js"
		));
	});

	afterEach(() => {
		while (cleanups.length > 0) cleanups.pop()!();
	});
	it("starts at most the process's limit, then the rest in the order they came as earlier ones end", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const { started, call, overLimit } = harness();
			const places = historySearchPlaces();
			const names = Array.from({ length: places + 4 }, (_, index) => `s${index}`);
			for (const name of names) await call(name);
			await vi.advanceTimersByTimeAsync(20);
			assert.deepEqual(
				started.map((each) => each.name),
				names.slice(0, places),
			);
			for (let ended = 0; ended < 4; ended++) {
				started[ended]!.finish();
				await vi.advanceTimersByTimeAsync(20);
			}
			assert.deepEqual(
				started.map((each) => each.name),
				names,
			);
			assert.deepEqual(overLimit, [], "never more searches running at once than the limit at admission");
			for (const each of started.slice(4)) each.finish();
			await vi.advanceTimersByTimeAsync(20);
		} finally {
			vi.useRealTimers();
		}
	});

	it("gives a failed search's place back, and holds none for a search stopped while it waits", async () => {
		const { started, call } = harness();
		const places = historySearchPlaces();
		for (let index = 0; index < places; index++) await call(`s${index}`);
		const stopped = await call("stopped");
		await call("next");
		await settle();
		assert.match(await stopped.stop(), /was stopped/);
		started[0]!.finish(new Error("the store failed"));
		await settle();
		assert.deepEqual(
			started.map((each) => each.name).slice(places),
			["next"],
			"the stopped search never started, and the next one took the failed one's place",
		);
		for (let index = 1; index < started.length; index++) started[index]!.finish();
		await settle();
		// Every place is free again: as many searches as the limit start at once.
		const again = started.length;
		const placesNow = historySearchPlaces();
		for (let index = 0; index < placesNow + 1; index++) await call(`again${index}`);
		await settle();
		assert.equal(started.length - again, placesNow);
		for (const each of started.slice(again)) each.finish();
		await settle();
		for (const each of started.slice(again + placesNow)) each.finish();
		await settle();
	});

	it("counts a search's wait for a place in its time limit", async () => {
		const { started, call } = harness();
		const places = historySearchPlaces();
		for (let index = 0; index < places; index++) await call(`s${index}`);
		await call("waited");
		await new Promise((resolve) => setTimeout(resolve, 300));
		for (const each of started.slice(0, places)) each.finish();
		await settle();
		const waited = started.find((each) => each.name === "waited");
		assert.ok(waited, "it started once the searches before it ended");
		waited.finish();
		await settle();
		assert.ok(
			waited.limitLeftMs <= BACKGROUND_HISTORY_TIME_MS - 250,
			`${waited.limitLeftMs} ms of the limit were left as it started, after waiting 300 ms`,
		);
	});

	it("ends a search that gets no place within its time limit as a search out of time, without a place", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const { started, call } = harness();
			const places = historySearchPlaces();
			for (let index = 0; index < places; index++) await call(`stuck${index}`);
			await call("starved");
			await vi.advanceTimersByTimeAsync(BACKGROUND_HISTORY_TIME_MS - 1_000);
			assert.ok(!started.some((each) => each.name === "starved"), "it waits while its time lasts");
			await vi.advanceTimersByTimeAsync(1_000);
			const starved = started.find((each) => each.name === "starved");
			assert.ok(starved, "it ended its wait when its time ran out");
			assert.ok(starved.limitLeftMs <= 0, `it had ${starved.limitLeftMs} ms left, so it reads nothing`);
			starved.finish();
			// It took no place: the next search still waits for one.
			await call("later");
			await vi.advanceTimersByTimeAsync(20);
			assert.ok(!started.some((each) => each.name === "later"), "every place is still taken");
			for (const each of started) each.finish();
			await vi.advanceTimersByTimeAsync(100);
			started.find((each) => each.name === "later")!.finish();
			await vi.advanceTimersByTimeAsync(100);
		} finally {
			vi.useRealTimers();
		}
	});

	it("doesn't count searches that fail toward how many run at once", async () => {
		const { started, call } = harness();
		const places = historySearchPlaces();
		for (let round = 0; round < 4; round++) {
			const from = started.length;
			for (let index = 0; index < places; index++) await call(`fail${round}-${index}`);
			await settle();
			for (const each of started.slice(from)) each.finish(new Error("the store failed"));
			await settle();
		}
		assert.equal(historySearchPlaces(), places);
	});

	it("frees the place of a search that doesn't end once it is stopped", async () => {
		const { started, call } = harness();
		const places = historySearchPlaces();
		const stuck = [];
		for (let index = 0; index < places; index++) stuck.push(await call(`stuck${index}`));
		await call("after-stop");
		await settle();
		// The first one never ends, even when stopped, as a search waiting on a store that stopped answering.
		void stuck[0]!.stop();
		await settle();
		assert.ok(
			started.some((each) => each.name === "after-stop"),
			"the next search took the stopped one's place",
		);
		for (const each of started) each.finish();
		await settle();
	});

	it("keeps the place of a stopped search that doesn't end while as many such searches as the limit are still ending", async () => {
		const { started, call } = harness();
		const places = historySearchPlaces();
		const first = [];
		for (let index = 0; index < places; index++) first.push(await call(`stuck-a${index}`));
		const second = [];
		for (let index = 0; index < places; index++) second.push(await call(`stuck-b${index}`));
		await call("waiting");
		await settle();
		// Every first search is stopped and doesn't end: each gives its place to a second one.
		for (const each of first) void each.stop();
		await settle();
		assert.equal(started.filter((each) => each.name.startsWith("stuck-b")).length, places);
		// As many as the limit are still ending, so the second ones keep their places when stopped.
		for (const each of second) void each.stop();
		await settle();
		assert.ok(
			!started.some((each) => each.name === "waiting"),
			"no place while the limit of searches is still ending",
		);
		started.find((each) => each.name === "stuck-b0")!.finish();
		await settle();
		assert.ok(
			started.some((each) => each.name === "waiting"),
			"a search that ended gave its place back",
		);
		for (const each of started) each.finish();
		await settle();
	});

	it("frees the place of a search that doesn't end once its time limit is well past", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const { started, call } = harness();
			const places = historySearchPlaces();
			for (let index = 0; index < places; index++) await call(`stuck${index}`);
			await vi.advanceTimersByTimeAsync(BACKGROUND_HISTORY_TIME_MS - 20_000);
			await call("after-limit");
			await vi.advanceTimersByTimeAsync(20_000);
			assert.ok(!started.some((each) => each.name === "after-limit"), "the limit alone frees no place");
			await vi.advanceTimersByTimeAsync(10_000);
			const after = started.find((each) => each.name === "after-limit");
			assert.ok(after, "a search ten seconds past its limit gave its place back");
			assert.ok(after.limitLeftMs > 0, "the next search got the place with time left");
			for (const each of started) each.finish();
			await vi.advanceTimersByTimeAsync(100);
		} finally {
			vi.useRealTimers();
		}
	});

	it("never starts a search still waiting for its place when its session closes, or one stopped as its place came", async () => {
		const { started, call } = harness();
		const places = historySearchPlaces();
		for (let index = 0; index < places; index++) await call(`s${index}`);
		// A search observed in the foreground, waiting for its place when its session closes.
		const registry = new HistoryTaskRegistry({ notify: () => {}, automaticBudgetMs: () => 60_000 });
		let closedStarted = false;
		const observed = registry
			.run({
				kind: "search",
				subject: "closed",
				wait: undefined,
				signal: undefined,
				run: async () => {
					closedStarted = true;
					return { content: [], details: undefined };
				},
			})
			.catch((error: unknown) => error);
		await settle();
		await registry.close();
		assert.ok((await observed) instanceof Error, "the waiting call ended with its session");
		// A search stopped just as an earlier one gives its place to it.
		const handedOver = await call("handed-over");
		started[0]!.onAbort(() => void handedOver.stop());
		await call("after-handover");
		await settle();
		await started[0]!.stopSelf();
		for (let index = 1; index < places; index++) started[index]!.finish();
		await settle();
		assert.equal(closedStarted, false, "the search of the closed session never started");
		assert.ok(
			!started.some((each) => each.name === "handed-over"),
			"the search stopped at its handover never started",
		);
		assert.ok(started.some((each) => each.name === "after-handover"));
		for (const each of started.slice(places)) each.finish();
		await settle();
	});

	it("holds a place for a history search run without the session's history tasks too", async () => {
		const { started, call } = harness();
		const places = historySearchPlaces();
		for (let index = 0; index < places; index++) await call(`s${index}`);
		let ran = false;
		let leftMs = Number.POSITIVE_INFINITY;
		const asked = performance.now();
		const direct = runAsHistorySearch(undefined, 60_000, async () => {
			ran = true;
			leftMs = (historyCallBound.getStore() ?? Number.POSITIVE_INFINITY) - asked;
		});
		await settle();
		assert.equal(ran, false);
		started[0]!.finish();
		await direct;
		assert.equal(ran, true);
		assert.ok(leftMs <= 60_050, `its limit ran from its call: ${leftMs} ms after it`);
		for (const each of started.slice(1)) each.finish();
		await settle();
	});

	it("routes a search by the paths it resolves: a quoted history URL is a history search, a local file named like one isn't", async () => {
		const dir = mkdtempSync(join(tmpdir(), "history-admission-"));
		try {
			// A folder name with a colon is a valid name everywhere but on Windows.
			const posix = process.platform !== "win32";
			if (posix) {
				mkdirSync(join(dir, "notes history:"));
				writeFileSync(join(dir, "notes history:", "entry.txt"), "needle\n");
			}
			const registry = new HistoryTaskRegistry({ notify: () => {}, automaticBudgetMs: () => 0 });
			const store = new MemorySessionStore();
			const router = createHistoryRouter({ cwd: dir, sessionStore: () => store });
			const ctx = { internalResourceRouter: router, cwd: dir } as InternalResourceContext;
			const { createSearchToolDefinition } = await import("../src/core/tools/search.js");
			const search = createSearchToolDefinition(dir, { historyTasks: () => registry });
			const run = (paths: string) =>
				search.execute(
					"search",
					{ pattern: "needle", paths, wait: { kind: "background" } } as never,
					undefined,
					undefined,
					ctx as never,
				);
			const quoted = await run('"history://sessions"');
			assert.ok(
				(quoted.details as { historyTask?: unknown } | undefined)?.historyTask,
				"a quoted history URL runs as a history task",
			);
			const joined = await run("notes.txt; history://sessions");
			assert.ok(
				(joined.details as { historyTask?: unknown } | undefined)?.historyTask,
				"so does one joined to another path",
			);
			if (posix) {
				const local = await run("notes history://entry.txt");
				assert.equal((local.details as { historyTask?: unknown } | undefined)?.historyTask, undefined);
				assert.match(local.content.map((block) => ("text" in block ? block.text : "")).join("\n"), /needle/);
			}
			await registry.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("ends a search for its caller when it gives its place back, and drops what it finds later", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const { started, call, notices } = harness();
			const overdue = await call("stuck-overdue");
			const stopped = await call("stuck-stopped");
			await vi.advanceTimersByTimeAsync(20);
			assert.match(await stopped.stop(), /was stopped/);
			await vi.advanceTimersByTimeAsync(BACKGROUND_HISTORY_TIME_MS + 10_000);
			assert.equal(notices.length, 1, notices.join("\n---\n"));
			assert.match(notices[0]!, /still running 130 seconds after it started/);
			// Both finish late, with results their callers never see.
			for (const each of started) each.finish();
			await vi.advanceTimersByTimeAsync(100);
			assert.equal(notices.length, 1, "no late notice");
			const overdueText = JSON.stringify((await overdue.wait()).content);
			assert.match(overdueText, /still running 130 seconds/);
			assert.doesNotMatch(overdueText, /"text":"stuck-overdue"/);
			assert.match(JSON.stringify((await stopped.wait()).content), /stopped/);
		} finally {
			vi.useRealTimers();
		}
	});

	it("reads nothing for a URL its call reaches after its time ran out, not even which store holds it", async () => {
		let asked = 0;
		const router = createHistoryRouter({
			cwd: tmpdir(),
			sessionStore: () => {
				asked++;
				throw new Error("the store isn't there");
			},
		});
		const out = await historyTaskDeadline.run(performance.now() - 1, () =>
			router.search!("history://sessions", {
				pattern: "needle",
				ignoreCase: false,
				literal: false,
				contextBefore: 0,
				contextAfter: 0,
			}),
		);
		assert.match(out ?? "", /the time budget ran out before this search started; continue with history:\/\/sessions/);
		assert.equal(asked, 0, "no store was asked for");
	});

	it("gives back at once a place that comes after a search's limit ran out, before its wait's own timer", async () => {
		const { started, call } = harness();
		const places = historySearchPlaces();
		for (let index = 0; index < places; index++) await call(`s${index}`);
		await settle();
		let ran = false;
		let leftMs = Number.POSITIVE_INFINITY;
		const late = runAsHistorySearch(undefined, 50, async () => {
			ran = true;
			leftMs = (historyCallBound.getStore() ?? Number.POSITIVE_INFINITY) - performance.now();
		});
		// The limit runs out while the event loop is busy, so a place frees before the wait's timer can fire.
		const busyUntil = performance.now() + 100;
		while (performance.now() < busyUntil) {}
		started[0]!.finish();
		await late;
		assert.ok(!ran || leftMs <= 0, `it ran with ${leftMs} ms left after its limit ran out`);
		// The place it got went back: the next search takes it.
		await call("next");
		await settle();
		assert.ok(
			started.some((each) => each.name === "next"),
			"the place it was given is free again",
		);
		for (const each of started) each.finish();
		await settle();
	});

	it("keeps no place for a search whose clock crosses its limit just as it is admitted", async () => {
		const { started, call } = harness();
		// The search asks at 0 and is admitted at 49 of its 50 ms; the clock reads 51 just after.
		const real = performance.now.bind(performance);
		const readings = [0, 49, 51];
		const now = vi.spyOn(performance, "now").mockImplementation(() => readings.shift() ?? real());
		let ran = false;
		try {
			await runAsHistorySearch(undefined, 50, async () => {
				ran = true;
			});
		} finally {
			now.mockRestore();
		}
		assert.ok(ran, "it was admitted in time and ran");
		// Every place is free again: as many searches as the limit start at once.
		const places = historySearchPlaces();
		for (let index = 0; index < places; index++) await call(`after${index}`);
		await settle();
		assert.equal(started.length, places, "no place was kept");
		for (const each of started) each.finish();
		await settle();
	});

	it("keeps a router's own time budget when it is shorter than a search's limit from its call", async () => {
		const store = new MemorySessionStore();
		const next = random(5);
		await store.create(header("slow", BASE), randomSession(next, "slow", 40, BASE));
		const slow = new Proxy(store, {
			get(target, key) {
				const value = Reflect.get(target, key, target);
				if (key === "readEntryRange")
					return async (...args: unknown[]) => {
						await new Promise((resolve) => setTimeout(resolve, 200));
						return (value as (...a: unknown[]) => unknown).apply(target, args);
					};
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const router = createHistoryRouter({
			cwd: PROJECT,
			sessionStore: () => slow,
			budget: { timeMs: 20, timeLimitMs: 20 },
		});
		const request = {
			pattern: "zzz-not-there",
			ignoreCase: false,
			literal: false,
			contextBefore: 0,
			contextAfter: 0,
		};
		const alone = await router.search!("history://sessions/slow", request);
		// As a search run without the session's history tasks, with a limit far longer than the router's budget.
		const bounded = await runAsHistorySearch(undefined, 60_000, async () =>
			router.search!("history://sessions/slow", request),
		);
		assert.match(alone ?? "", /continue with/, "alone, the router's 20 ms run out on the slow store");
		assert.match(bounded ?? "", /continue with/, "a later bound doesn't lengthen them");
	});

	it("lets reads start while every search place is taken", async () => {
		const { started, call } = harness();
		const places = historySearchPlaces();
		for (let index = 0; index < places; index++) await call(`s${index}`);
		await call("read", "read");
		await settle();
		assert.ok(started.some((each) => each.name === "read"));
		for (const each of started) each.finish();
		await settle();
	});
});
