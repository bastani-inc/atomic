import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase, SqliteExecutor, SqliteRow, SqliteValue } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION, type SessionRecordHeader } from "../src/core/storage/session/types.js";
import { indexSessionHistory } from "../src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";
import type { InternalSearchRequest } from "../src/core/tools/resource-selectors.js";

const PROJECT = resolve("/projects/search-index");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const NUL_SESSION_ENTRIES = 2_000;
const NUL_SEQ = 10;
const NEEDLE_SEQ = 1_500;

function header(id: string): SessionRecordHeader {
	return { id, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT };
}

function message(id: string, text: string, at: number): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(at).toISOString(),
		message: { role: "user", content: text, timestamp: at },
	};
}

function countingDatabase(database: SqliteDatabase): { database: SqliteDatabase; entryRows: () => number } {
	let entryRows = 0;
	const observe = (rows: readonly SqliteRow[]) => {
		for (const row of rows) if (typeof row.entry_json === "string") entryRows++;
	};
	const wrap = (executor: SqliteExecutor): SqliteExecutor => ({
		exec: (sql) => executor.exec(sql),
		run: (sql, ...params) => executor.run(sql, ...params),
		get: async <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => {
			const row = await executor.get<T>(sql, ...params);
			observe(row ? [row] : []);
			return row;
		},
		all: async <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => {
			const rows = await executor.all<T>(sql, ...params);
			observe(rows);
			return rows;
		},
	});
	// History reads run on the store's reader connection, so its readers count their rows too.
	const count = (inner: SqliteDatabase): SqliteDatabase =>
		new Proxy(inner, {
			get(target, key) {
				if (key === "get" || key === "all") return wrap(target)[key];
				if (key === "transaction")
					return <T>(
						body: (tx: SqliteExecutor) => Promise<T>,
						options?: Parameters<SqliteDatabase["transaction"]>[1],
					) => target.transaction((tx) => body(wrap(tx)), options);
				if (key === "openReader" && target.openReader !== undefined)
					return async () => count(await target.openReader!());
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	return { database: count(database), entryRows: () => entryRows };
}

function request(pattern: string): InternalSearchRequest {
	return { pattern, ignoreCase: false, literal: false, contextBefore: 0, contextAfter: 0 };
}

describe("history:// search index (#5250)", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-search-index-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("stops issuing candidate windows when its signal aborts (#5250)", async () => {
		const raw = await openNodeSqliteDatabase(join(dir, "cancel-candidates.sqlite"));
		let windows = 0;
		let started!: () => void;
		let release!: () => void;
		const firstWindow = new Promise<void>((resolve) => {
			started = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		// Candidate windows run on the store's reader connection, so its readers count them too.
		const counting = (inner: SqliteDatabase): SqliteDatabase =>
			new Proxy(inner, {
				get(target, key) {
					if (key === "all")
						return async (sql: string, ...params: readonly SqliteValue[]) => {
							if (sql.includes("GROUP BY seq, set_id")) {
								windows++;
								if (windows === 1) {
									started();
									await gate;
								}
							}
							return target.all(sql, ...params);
						};
					if (key === "openReader" && target.openReader !== undefined)
						return async () => counting(await target.openReader!());
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		const store = await SqlSessionStore.open(counting(raw));
		try {
			const count = 8193;
			await store.create(
				header("cancel-candidates"),
				Array.from({ length: count }, (_, index) => ({
					type: "custom" as const,
					customType: "filler",
					id: `e${index + 1}`,
					parentId: null,
					timestamp: new Date(BASE).toISOString(),
				})),
			);
			assert.ok(await store.searchIndex?.extend("cancel-candidates", HISTORY_TEXT_FORMAT, 0, count, []));
			const controller = new AbortController();
			const candidates = store.searchIndex!.candidates(
				"cancel-candidates",
				[["alpha", "omega"]],
				1,
				count,
				64,
				undefined,
				controller.signal,
			);
			await firstWindow;
			controller.abort(new Error("stop candidates"));
			release();
			await assert.rejects(candidates, /stop candidates/);
			assert.equal(windows, 1, "cancellation stops before querying the next sequence window");
		} finally {
			release();
			await store.close();
			await raw.close();
		}
	});

	it("keeps Unicode matches of inline case-insensitive patterns after indexing (#5250)", async () => {
		const database = await openNodeSqliteDatabase(join(dir, "inline-case.sqlite"));
		const store = await SqlSessionStore.open(database);
		try {
			await store.create(header("inline-case"), [
				message("e1", "aɤb", BASE),
				message("e2", "another entry", BASE + 1000),
			]);
			const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
			const pattern = "(?i:aꟋb)";
			const first = (await router.search?.("history://sessions/inline-case", request(pattern))) ?? "";
			assert.match(first, /^history:\/\/sessions\/inline-case:1: aɤb$/m);
			await indexSessionHistory(store, "inline-case");
			assert.equal((await store.searchIndex?.coverage("inline-case", HISTORY_TEXT_FORMAT))?.indexedSeq, 2);
			assert.equal(await router.search?.("history://sessions/inline-case", request(pattern)), first);
		} finally {
			await store.close();
			await database.close();
		}
	});

	it("indexes a session with a NUL character in an entry, so later searches read only candidates (#5250, #7116)", async () => {
		const raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const { database, entryRows } = countingDatabase(raw);
		const store = await SqlSessionStore.open(database);
		try {
			await store.create(
				header("nul"),
				Array.from({ length: NUL_SESSION_ENTRIES }, (_, index) => {
					const seq = index + 1;
					const text =
						seq === NUL_SEQ ? "before\u0000after" : seq === NEEDLE_SEQ ? "the nul-needle entry" : `filler ${seq}`;
					return message(`e${seq}`, text, BASE + index * 1000);
				}),
			);
			const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
			const scanned = (await router.search?.("history://sessions/nul", request("nul-needle"))) ?? "";
			const scanNote = `history://sessions/nul:0: [this search scanned ${NUL_SESSION_ENTRIES} entries that the search index doesn't cover yet. Tip: run \`atomic storage index\` to index the rest of your history now, so later searches are faster; \`atomic storage index status\` shows coverage]\n`;
			assert.ok(scanned.startsWith(scanNote), scanned);
			const first = scanned.slice(scanNote.length);
			assert.match(first, new RegExp(`^history://sessions/nul:${NEEDLE_SEQ}: the nul-needle entry$`, "m"));
			await indexSessionHistory(store, "nul");
			assert.equal(
				(await store.searchIndex?.coverage("nul", HISTORY_TEXT_FORMAT))?.indexedSeq,
				NUL_SESSION_ENTRIES,
				"the indexer indexed the whole session",
			);
			const before = entryRows();
			const second = (await router.search?.("history://sessions/nul", request("nul-needle"))) ?? "";
			assert.equal(second, first);
			assert.ok(entryRows() - before <= 6, `the second search read ${entryRows() - before} stored entries`);
			const nul = (await router.search?.("history://sessions/nul", request("after"))) ?? "";
			assert.match(nul, new RegExp(`^history://sessions/nul:${NUL_SEQ}: before\u0000after$`, "m"));
		} finally {
			await store.close();
			await raw.close();
		}
	});
});

/**
 * `database`, with the merge statements of each of its transactions counted in `merges`, in the order the transactions
 * ran. Its full-text merge finds work for the first `work` steps, then for none: a step that finds work changes two rows,
 * as SQLite's `merge` command changes rows when it merges segments, and one that finds none changes nothing.
 */
async function scriptedMerges(
	database: SqliteDatabase,
	work: number,
): Promise<{ database: SqliteDatabase; merges: number[] }> {
	await database.exec("CREATE TABLE merge_work (n INTEGER NOT NULL); INSERT INTO merge_work (n) VALUES (0), (0)");
	const merges: number[] = [];
	let left = work;
	const scripted = new Proxy(database, {
		get(target, key) {
			if (key === "transaction")
				return <T>(
					body: (tx: SqliteExecutor) => Promise<T>,
					options?: Parameters<SqliteDatabase["transaction"]>[1],
				) =>
					target.transaction((tx) => {
						const index = merges.push(0) - 1;
						const run = (sql: string, ...params: readonly SqliteValue[]) => {
							if (!sql.includes("'merge'")) return tx.run(sql, ...params);
							merges[index]!++;
							if (left <= 0) return tx.run("UPDATE merge_work SET n = n WHERE 0");
							left--;
							return tx.run("UPDATE merge_work SET n = n + 1");
						};
						return body(
							new Proxy(tx, { get: (inner, name) => (name === "run" ? run : Reflect.get(inner, name)) }),
						);
					}, options);
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { database: scripted, merges };
}

/** Search text of exactly `chars` characters. */
function textOf(chars: number): string {
	return "the quick brown fox jumps over the lazy dog ".repeat(Math.ceil(chars / 44)).slice(0, chars);
}

describe("history:// search index writes and their merge steps", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-search-merges-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	let stores = 0;
	/**
	 * Writes one entry of `parts` (each one index document) through a fresh store whose merge finds work for `work` steps,
	 * and returns the merge steps of each transaction the write ran.
	 */
	async function mergesOfWrite(parts: readonly string[], work: number): Promise<number[]> {
		const raw = await openNodeSqliteDatabase(join(dir, `merges-${++stores}.sqlite`));
		const { database, merges } = await scriptedMerges(raw, work);
		const store = await SqlSessionStore.open(database);
		try {
			await store.create(header("merges"), [message("e1", "one entry", BASE)]);
			merges.length = 0;
			// No options: a write without them must not need any.
			assert.equal(
				await store.searchIndex!.extend("merges", HISTORY_TEXT_FORMAT, 0, 1, [{ seq: 1, parts, wholeParts: true }]),
				true,
			);
			return [...merges];
		} finally {
			await store.close();
			await raw.close();
		}
	}

	it("runs 16 of the 72 merge steps a 100,000-character write owes with it, the other 56 after it, 16 at a time, then 8 at a time while they find work", async () => {
		// The merge never runs out of work here, so 16 rounds of 8 steps after the 56 owed end the merging.
		assert.deepEqual(await mergesOfWrite([textOf(100_000)], 10_000), [16, 16, 16, 16, 8, ...Array(16).fill(8)]);
	});

	it("owes 8 merge steps for each 12,288 characters a write adds, or part of them", async () => {
		assert.deepEqual(await mergesOfWrite([textOf(12_288)], 10_000), [8, ...Array(16).fill(8)]);
		assert.deepEqual(await mergesOfWrite([textOf(12_289)], 10_000), [16, ...Array(16).fill(8)]);
	});

	it("merges nothing more once a step of the write found nothing to merge", async () => {
		assert.deepEqual(await mergesOfWrite([textOf(100_000)], 0), [1]);
		assert.deepEqual(await mergesOfWrite([textOf(100_000)], 3), [4]);
	});

	it("runs each part of a write past 262,144 characters in a transaction of its own, with at most 16 of the merge steps it owes", async () => {
		// 262,144 characters owe 176 steps: 16 with them, 160 after them in 10 transactions, then 16 rounds of 8. 100,000
		// characters owe 72. The write starts and publishes in transactions that merge nothing.
		assert.deepEqual(await mergesOfWrite([textOf(262_144), textOf(100_000)], 10_000), [
			0,
			16,
			...Array(10).fill(16),
			...Array(16).fill(8),
			16,
			16,
			16,
			16,
			8,
			...Array(16).fill(8),
			0,
		]);
	});

	it("stops a write past 262,144 characters that its signal aborts while a part is being written, and leaves that part out of the index", async () => {
		const raw = await openNodeSqliteDatabase(join(dir, `merges-${++stores}.sqlite`));
		const controller = new AbortController();
		let transactions = 0;
		let abortIn = 0;
		// The transactions run on the store's own connection, so a part is written as one sequence of statements. The
		// signal aborts once the second transaction of the write, its first part's, has started.
		const database = new Proxy(raw, {
			get(target, key) {
				if (key === "transaction")
					return <T>(
						body: (tx: SqliteExecutor) => Promise<T>,
						options?: Parameters<SqliteDatabase["transaction"]>[1],
					) =>
						target.transaction((tx) => {
							const running = body(tx);
							if (++transactions === abortIn) controller.abort(new Error("stop the write"));
							return running;
						}, options);
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const store = await SqlSessionStore.open(database);
		try {
			await store.create(header("aborted"), [message("e1", "one entry", BASE)]);
			transactions = 0;
			abortIn = 2;
			await assert.rejects(
				store.searchIndex!.extend(
					"aborted",
					HISTORY_TEXT_FORMAT,
					0,
					1,
					[{ seq: 1, parts: [textOf(262_144), textOf(100_000)], wholeParts: true }],
					{ signal: controller.signal },
				),
				/stop the write/,
			);
			const rows = await raw.get<SqliteRow & { rows: number | bigint }>(
				"SELECT count(*) AS rows FROM session_search_fts",
			);
			assert.equal(Number(rows?.rows), 0, "the aborted part wrote nothing");
			assert.equal((await store.searchIndex!.coverage("aborted", HISTORY_TEXT_FORMAT))?.indexedSeq, 0);
		} finally {
			await store.close();
			await raw.close();
		}
	});

	it("writes a part past 262,144 characters as one sequence of statements, with no options", async () => {
		const raw = await openNodeSqliteDatabase(join(dir, `merges-${++stores}.sqlite`));
		const store = await SqlSessionStore.open(raw);
		try {
			await store.create(header("sequenced"), [message("e1", "one entry", BASE)]);
			assert.equal(
				await store.searchIndex!.extend("sequenced", HISTORY_TEXT_FORMAT, 0, 1, [
					{ seq: 1, parts: [textOf(262_144), textOf(100_000)], wholeParts: true },
				]),
				true,
			);
			assert.deepEqual(await store.searchIndex!.candidates("sequenced", [["lazy dog"]], 1, 1, 10), [1]);
		} finally {
			await store.close();
			await raw.close();
		}
	});

	it("merges nothing after a part of a large write whose merge step found nothing", async () => {
		assert.deepEqual(await mergesOfWrite([textOf(262_144), textOf(100_000)], 0), [0, 1, 1, 0]);
	});
});
