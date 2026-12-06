/**
 * The catch-up lease of a store's history search index, the pause record of its holder, the list of sessions the index
 * does not cover yet, the coverage summary, and the watchers told of each committed write, on SQLite.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase, SqliteRow } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import type { SqlSessionSearchIndex } from "../src/core/storage/session/session-search-index.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION, type SessionSearchIndex } from "../src/core/storage/session/types.js";
import { indexSessionHistory } from "../src/core/tools/history-indexer.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";

const PROJECT = resolve("/projects/history-search-index-lease");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const LEASE_MS = 60_000;

function users(count: number): SessionEntry[] {
	return Array.from({ length: count }, (_, index) => ({
		type: "message",
		id: `e${index + 1}`,
		parentId: null,
		timestamp: new Date(BASE + index * 1_000).toISOString(),
		message: { role: "user", content: `entry ${index + 1}`, timestamp: BASE + index * 1_000 },
	}));
}

describe("the history search index of a SQLite store", () => {
	let dir: string;
	let raw: SqliteDatabase;
	let store: SqlSessionStore;
	let index: SessionSearchIndex;
	/** Called before each transaction the store begins while it is set. */
	let beforeTransaction: (() => Promise<void>) | undefined;
	let storeClosed: boolean;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-search-lease-"));
		raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		beforeTransaction = undefined;
		storeClosed = false;
		const database = new Proxy(raw, {
			get(target, key) {
				if (key === "transaction")
					return async (...args: Parameters<SqliteDatabase["transaction"]>) => {
						await beforeTransaction?.();
						return target.transaction(...args);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		store = await SqlSessionStore.open(database);
		index = store.searchIndex!;
	});
	afterEach(async () => {
		if (!storeClosed) await store.close();
		await raw.close();
		rmSync(dir, { recursive: true, force: true });
	});

	async function create(sessionId: string, count: number): Promise<void> {
		await store.create(
			{ id: sessionId, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			users(count),
		);
	}

	/** The rows of the index's tables: its text, and the state of each session it indexes. */
	async function indexRows(): Promise<{ text: number; sessions: number }> {
		const count = async (table: string) =>
			Number((await raw.get<SqliteRow & { rows: number | bigint }>(`SELECT count(*) AS rows FROM ${table}`))?.rows);
		return { text: await count("session_search_fts"), sessions: await count("session_search_state") };
	}

	describe("its catch-up lease", () => {
		it("goes to one holder at a time, who renews it and gives it up", async () => {
			assert.equal(await index.backfillLeased!(), false);
			assert.equal(await index.claimBackfill!("a", LEASE_MS), true);
			assert.equal(await index.claimBackfill!("b", LEASE_MS), false, "a has it");
			assert.equal(await index.claimBackfill!("a", LEASE_MS), true, "a takes it again");
			assert.equal(await index.renewBackfill!("a", LEASE_MS), true);
			assert.equal(await index.renewBackfill!("b", LEASE_MS), false, "b cannot renew a's lease");
			await index.releaseBackfill!("b");
			assert.equal(await index.backfillLeased!(), true, "b cannot give up a's lease");
			await index.releaseBackfill!("a");
			assert.equal(await index.backfillLeased!(), false);
			assert.equal(await index.renewBackfill!("a", LEASE_MS), false, "a renewal never brings a lease back");
			assert.equal(await index.claimBackfill!("b", LEASE_MS), true);
		});

		it("can be taken by another holder once it runs out, and is not renewed then", async () => {
			assert.equal(await index.claimBackfill!("a", 1), true);
			await sleep(20);
			assert.equal(await index.backfillLeased!(), false);
			assert.equal(await index.renewBackfill!("a", LEASE_MS), false);
			assert.equal(await index.claimBackfill!("b", LEASE_MS), true);
		});

		it("is created for a store that has no table for it yet, and refused where it cannot be", async () => {
			await raw.exec("DROP TABLE IF EXISTS session_search_lease");
			assert.equal(await index.backfillLeased!(), false);
			assert.equal(await index.backfillPaused!(), false);
			assert.equal(await index.renewBackfill!("a", LEASE_MS), false);
			assert.equal(await index.claimBackfill!("a", LEASE_MS), true);
			assert.equal(await index.backfillLeased!(), true);
			await raw.exec("DROP TABLE session_search_lease");
			await raw.exec(
				"CREATE VIEW session_search_lease AS SELECT 'backfill' AS name, 'x' AS holder, 0 AS expires_at",
			);
			assert.equal(await index.claimBackfill!("a", LEASE_MS), false);
		});

		it("is never taken through a read-only connection", async () => {
			const readOnly = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"), { readOnly: true });
			const reader = await SqlSessionStore.open(readOnly);
			try {
				assert.equal(await reader.searchIndex!.claimBackfill!("a", LEASE_MS), false);
				assert.equal(await index.claimBackfill!("b", LEASE_MS), true, "the lease was free");
			} finally {
				await reader.close();
				await readOnly.close();
			}
		});
	});

	describe("the pause record of its holder", () => {
		it("is recorded only by the holder of the live lease, and removed only by the holder that recorded it", async () => {
			assert.equal(await index.claimBackfill!("a", LEASE_MS), true);
			await index.markBackfillPaused!("b", true, LEASE_MS);
			assert.equal(await index.backfillPaused!(), false, "b does not hold the lease");
			await index.markBackfillPaused!("a", true, LEASE_MS);
			assert.equal(await index.backfillPaused!(), true);
			await index.markBackfillPaused!("b", true, LEASE_MS);
			assert.equal(await index.backfillPaused!(), true, "b's record never replaces a's");
			await index.markBackfillPaused!("b", false, LEASE_MS);
			assert.equal(await index.backfillPaused!(), true, "b cannot remove a's record");
			await index.markBackfillPaused!("a", false, LEASE_MS);
			assert.equal(await index.backfillPaused!(), false);
		});

		it("no longer counts once its holder's lease runs out", async () => {
			assert.equal(await index.claimBackfill!("a", 50), true);
			await index.markBackfillPaused!("a", true, LEASE_MS);
			assert.equal(await index.backfillPaused!(), true);
			await sleep(80);
			assert.equal(await index.backfillPaused!(), false);
		});
	});

	describe("a write made under the lease", () => {
		/** Text past 262,144 characters, so it is written in parts: a write of its own beginning, each part, and the end. */
		const large = [{ seq: 1, parts: ["lazy dog ".repeat(20_000), "lazy cat ".repeat(20_000)], wholeParts: true }];

		it("is refused, and leaves the index as it was, once its holder loses the lease, at whichever step", async () => {
			// How many transactions the write takes when it keeps the lease.
			await create("kept", 2);
			assert.equal(await index.claimBackfill!("writer", LEASE_MS), true);
			let transactions = 0;
			beforeTransaction = async () => {
				transactions++;
			};
			assert.equal(await index.extend("kept", HISTORY_TEXT_FORMAT, 0, 1, large, { lease: "writer" }), true);
			beforeTransaction = undefined;
			assert.ok(transactions >= 3, `${transactions} transactions`);
			// Lost before the write begins (0), or before any one of its transactions.
			for (let lostAt = 0; lostAt <= transactions; lostAt++) {
				const sessionId = `lost-${lostAt}`;
				await create(sessionId, 2);
				assert.equal(await index.claimBackfill!("writer", LEASE_MS), true);
				const before = await index.coverage(sessionId, HISTORY_TEXT_FORMAT);
				let begun = 0;
				let rowsWhenLost: { text: number; sessions: number } | undefined;
				const lose = async () => {
					rowsWhenLost = await indexRows();
					await index.releaseBackfill!("writer");
				};
				if (lostAt === 0) await lose();
				else
					beforeTransaction = async () => {
						if (++begun === lostAt) await lose();
					};
				const written = await index.extend(sessionId, HISTORY_TEXT_FORMAT, 0, 1, large, { lease: "writer" });
				beforeTransaction = undefined;
				assert.equal(written, false, `lost before transaction ${lostAt}`);
				assert.deepEqual(await index.coverage(sessionId, HISTORY_TEXT_FORMAT), before, `lost at ${lostAt}`);
				assert.deepEqual(
					await indexRows(),
					rowsWhenLost,
					`nothing was written once the lease was lost at ${lostAt}`,
				);
			}
		});

		it("is refused where the lease has no table", async () => {
			await create("s", 2);
			await raw.exec("DROP TABLE IF EXISTS session_search_lease");
			const texts = [{ seq: 1, parts: ["one"], wholeParts: true }];
			assert.equal(await index.extend("s", HISTORY_TEXT_FORMAT, 0, 1, texts, { lease: "writer" }), false);
			assert.equal((await index.coverage("s", HISTORY_TEXT_FORMAT))?.indexedSeq, 0);
		});
	});

	describe("the sessions it does not cover yet", () => {
		beforeEach(async () => {
			// "0001" sorts before every letter. "a" has one entry; "c" is indexed; "b" is indexed through entry 256.
			for (const [sessionId, count] of [
				["0001", 3],
				["a", 1],
				["b", 300],
				["c", 2],
				["d", 2],
				["e", 2],
				["f", 2],
			] as const)
				await create(sessionId, count);
			assert.equal((await indexSessionHistory(store, "c")).outcome, "complete");
			const texts = Array.from({ length: 256 }, (_, at) => ({ seq: at + 1, parts: [`entry ${at + 1}`] }));
			assert.equal(await index.extend("b", HISTORY_TEXT_FORMAT, 0, 256, texts), true);
		});

		it("are listed a page at a time by session id, without sessions of one entry or complete ones", async () => {
			const pages: { sessions: string[]; next?: string }[] = [];
			for (let after: string | undefined, read = 0; read < 10; read++) {
				const page = await index.backlog!(HISTORY_TEXT_FORMAT, {
					limit: 3,
					...(after === undefined ? {} : { after }),
				});
				pages.push({
					sessions: page.items.map((item) => `${item.sessionId} ${item.indexedSeq}/${item.lastSeq}`),
					...(page.next === undefined ? {} : { next: page.next }),
				});
				if (page.next === undefined) break;
				after = page.next;
			}
			assert.deepEqual(pages, [
				{ sessions: ["0001 0/3", "b 256/300"], next: "b" },
				{ sessions: ["d 0/2", "e 0/2"], next: "e" },
				{ sessions: ["f 0/2"] },
			]);
			const whole = await index.backlog!(HISTORY_TEXT_FORMAT);
			assert.equal(whole.next, undefined, "2,048 sessions to a page by default");
			assert.equal(whole.items.length, 5);
			const one = await index.backlog!(HISTORY_TEXT_FORMAT, { limit: 0 });
			assert.deepEqual(
				{ sessions: one.items.map((item) => item.sessionId), next: one.next },
				{ sessions: ["0001"], next: "0001" },
			);
		});

		it("are counted in the summary of what it covers", async () => {
			// Sessions of more than one entry: 0001, b, c, d, e and f; c is complete, and b is indexed through 256.
			assert.deepEqual(await index.summary!(HISTORY_TEXT_FORMAT), {
				sessions: 6,
				entries: 3 + 300 + 2 + 2 + 2 + 2,
				completeSessions: 1,
				indexedEntries: 256 + 2,
			});
		});
	});

	describe("its write watchers", () => {
		it("are told of each committed write until they stop watching, whatever another watcher does", async () => {
			const heard: string[] = [];
			const failing = index.watchWrites!({
				written: () => {
					throw new Error("this watcher fails");
				},
			});
			const unwatch = index.watchWrites!({ written: (sessionId, lastSeq) => heard.push(`${sessionId} ${lastSeq}`) });
			await create("s", 2);
			await store.append("s", users(3).slice(2), { expectSeq: 2 });
			unwatch();
			failing();
			await store.append("s", [{ ...users(4)[3]! }], { expectSeq: 3 });
			assert.deepEqual(heard, ["s 2", "s 3"]);
		});

		it("are told when the store closes, which waits for them, and none is added once it closes", async () => {
			const closing: string[] = [];
			let finish!: () => void;
			index.watchWrites!({
				written: () => {},
				closing: () =>
					new Promise<void>((resolveClose) => {
						closing.push("first");
						finish = resolveClose;
					}),
			});
			index.watchWrites!({ written: () => {} });
			let closed = false;
			storeClosed = true;
			const closingStore = store.close().then(() => {
				closed = true;
			});
			await sleep(20);
			assert.deepEqual(closing, ["first"]);
			assert.equal(closed, false, "the close waits for the watcher");
			const late: string[] = [];
			index.watchWrites!({ written: (sessionId) => late.push(sessionId) });
			(index as SqlSessionSearchIndex).noteWritten("s", 1);
			assert.deepEqual(late, []);
			finish();
			await closingStore;
			assert.equal(closed, true);
		});
	});
});
