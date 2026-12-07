import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION, type SessionRecordHeader } from "../src/core/storage/session/types.js";
import { startHistoryIndexing } from "../src/core/tools/history-indexer.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";

/**
 * The time the catch-up sees. While `now` is set, `performance.now()` returns it, and a sleep of the catch-up moves it
 * on by the time asked for, so the test decides how long ago this process wrote. It holds whole milliseconds, so a
 * difference of two readings is exact. Long waits wait for `release`.
 */
const clock = vi.hoisted(() => ({
	now: undefined as number | undefined,
	sleeps: [] as number[],
	held: new Set<() => void>(),
}));

vi.mock("@bastani/atomic-timers", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@bastani/atomic-timers")>();
	type Timer = ReturnType<typeof actual.setLongTimeout>;
	// Timers on Node's own clock, so they still run while the test sets `performance.now()`.
	const timeout = (callback: () => void, delayMs: number, options: { ref?: boolean } = {}): Timer => {
		const timer = setTimeout(callback, Number.isNaN(delayMs) ? 0 : Math.max(0, delayMs));
		if (options.ref === false) timer.unref();
		const handle: Timer = {
			clear: () => clearTimeout(timer),
			ref: () => {
				timer.ref();
				return handle;
			},
			unref: () => {
				timer.unref();
				return handle;
			},
		};
		return handle;
	};
	const wait = (ms: number, signal?: AbortSignal) =>
		new Promise<void>((done, fail) => {
			signal?.throwIfAborted();
			const onAbort = () => {
				clearTimeout(timer);
				fail(signal?.reason);
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				done();
			}, ms);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	return {
		...actual,
		setLongTimeoutAt: (callback: () => void, deadline: number, options?: { ref?: boolean }) =>
			timeout(callback, deadline - performance.now(), options),
		// The catch-up's start delay and its recheck wait for the test.
		setLongTimeout: (callback: () => void, delayMs: number, options?: { ref?: boolean }) => {
			if (delayMs < 1_000) return timeout(callback, delayMs, options);
			const fire = () => {
				clock.held.delete(fire);
				callback();
			};
			clock.held.add(fire);
			const handle: Timer = { clear: () => clock.held.delete(fire), ref: () => handle, unref: () => handle };
			return handle;
		},
		setLongInterval: (callback: () => void, delayMs: number) => {
			const timer = setInterval(callback, delayMs);
			timer.unref();
			const handle: Timer = { clear: () => clearInterval(timer), ref: () => handle, unref: () => handle };
			return handle;
		},
		sleepFor: (ms: number, options: { ref?: boolean; signal?: AbortSignal } = {}) => {
			clock.sleeps.push(ms);
			if (clock.now === undefined) return wait(Math.min(ms, 5), options.signal);
			clock.now += ms;
			return wait(0, options.signal);
		},
		sleepUntil: (deadline: number, options: { signal?: AbortSignal } = {}) =>
			wait(Math.max(0, deadline - performance.now()), options.signal),
	};
});

const PROJECT = resolve("/projects/history-indexer-idle");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const realNow = performance.now.bind(performance);

function header(id: string): SessionRecordHeader {
	return { id, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT };
}

function entries(id: string, count: number): SessionEntry[] {
	return Array.from({ length: count }, (_, index) => ({
		type: "message",
		id: `${id}-${index + 1}`,
		parentId: null,
		timestamp: new Date(BASE + index * 1000).toISOString(),
		message: { role: "user", content: `${id} entry ${index + 1} lorem ipsum`, timestamp: BASE + index * 1000 },
	}));
}

async function until(condition: () => Promise<boolean> | boolean, what: string): Promise<void> {
	const started = realNow();
	while (!(await condition())) {
		assert.ok(realNow() - started < 30_000, what);
		await sleep(10);
	}
}

/** Lets the catch-up's long waits end now. */
function release(): void {
	for (const fire of [...clock.held]) fire();
}

describe("the history catch-up's idle time", () => {
	let dir: string;
	let database: SqliteDatabase;
	let store: SqlSessionStore;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-indexer-idle-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		store = await SqlSessionStore.open(database);
		clock.now = undefined;
		clock.sleeps.length = 0;
		clock.held.clear();
		vi.spyOn(performance, "now").mockImplementation(() => clock.now ?? realNow());
	});
	afterEach(async () => {
		clock.now = undefined;
		vi.restoreAllMocks();
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * How long the catch-up sleeps after its first write of an older session, when this process last wrote `writtenAgoMs`
	 * before, or never. The write of 250 entries costs 250 for its entries and a little for its text: one sleep's worth.
	 */
	async function firstCatchUpSleep(writtenAgoMs: number | undefined): Promise<number> {
		await store.create(header("older"), entries("older", 250));
		// Index writes this process has started and not seen the end of: a write ends for the indexing only once it has
		// measured how long the write took, after the write commits.
		let writing = 0;
		const index = store.searchIndex!;
		const watched = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex")
					return new Proxy(index, {
						get(inner, name) {
							if (name === "extend")
								return async (...args: Parameters<typeof index.extend>) => {
									writing++;
									try {
										return await inner.extend(...args);
									} finally {
										writing--;
									}
								};
							const value = Reflect.get(inner, name, inner);
							return typeof value === "function" ? value.bind(inner) : value;
						},
					});
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(watched, { backfill: true, backOffWhenBusy: false })!;
		try {
			clock.now = Math.round(realNow());
			if (writtenAgoMs !== undefined) {
				await store.create(header("written"), entries("written", 5));
				await until(
					async () =>
						(await store.searchIndex!.coverage("written", HISTORY_TEXT_FORMAT))?.indexedSeq === 5 &&
						writing === 0,
					"the session this process wrote is indexed",
				);
				// The index write that measures its own time, and rests in proportion, has done so before the clock moves:
				// moved while it was under way, the write would have taken the whole jump, and rested seven times as long.
				await new Promise((resolve) => setImmediate(resolve));
				clock.now += writtenAgoMs;
			}
			clock.sleeps.length = 0;
			release();
			await until(() => clock.sleeps.length > 0, "the catch-up slept");
			return clock.sleeps[0]!;
		} finally {
			await indexing.stop();
		}
	}

	it("sleeps 50 ms per 200 of cost while this process has never written", async () => {
		assert.equal(await firstCatchUpSleep(undefined), 50);
	});

	it("sleeps 200 ms per 200 of cost while this process wrote 29,999 ms ago", async () => {
		assert.equal(await firstCatchUpSleep(29_999), 200);
	});

	it("sleeps 50 ms per 200 of cost once this process last wrote 30,000 ms ago", async () => {
		assert.equal(await firstCatchUpSleep(30_000), 50);
	});
});
