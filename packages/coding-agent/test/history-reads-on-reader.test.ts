import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase, SqliteRow, SqliteValue } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { StoreClosedError } from "../src/core/storage/session/errors.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION, type SessionStore } from "../src/core/storage/session/types.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";
import type { InternalSearchRequest } from "../src/core/tools/resource-selectors.js";

const PROJECT = resolve("/projects/history-reads");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
/** How long each history page read keeps the connection it runs on busy. */
const SLOW_READ_MS = 30;
const SEARCHES = 10;
const APPENDS = 20;
/**
 * The longest an append may take while the searches run: one queue of their slow reads, which an append waiting for
 * them would take at least. Appends alone have taken up to 145 ms on a Windows host, so a tighter limit measures that
 * host, not the reads; that no read runs where the appends run is checked directly.
 */
const APPEND_LIMIT_MS = SEARCHES * SLOW_READ_MS;

function header(id: string) {
	return { id, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT };
}

function message(seq: number, text: string): SessionEntry {
	return {
		type: "message",
		id: `e${seq}`,
		parentId: seq === 1 ? null : `e${seq - 1}`,
		timestamp: new Date(BASE + seq * 1000).toISOString(),
		message: { role: "user", content: text, timestamp: BASE + seq * 1000 },
	} as SessionEntry;
}

function request(pattern: string): InternalSearchRequest {
	return { pattern, ignoreCase: false, literal: false, contextBefore: 0, contextAfter: 0 };
}

/** A statement that keeps SQLite counting up to `rows`, busy on its connection's thread without touching the disk. */
function countingRows(rows: number): string {
	return `SELECT count(*) AS n FROM (WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < ${rows}) SELECT x FROM n)`;
}

async function countingRowsFor(database: SqliteDatabase, ms: number): Promise<number> {
	const sample = 200_000;
	let fastest = Number.POSITIVE_INFINITY;
	for (let attempt = 0; attempt < 3; attempt++) {
		const started = performance.now();
		await database.get(countingRows(sample));
		fastest = Math.min(fastest, performance.now() - started);
	}
	return Math.ceil((sample * ms) / Math.max(fastest, 0.1));
}

/** History page reads seen: on the store's own connection, on its readers, and how many are under way now. */
interface PageReads {
	writer: number;
	readers: number;
	underWay: number;
}

/**
 * `database`, whose history page reads first keep its connection busy for `rows` counted rows; its readers too.
 * `reads` counts the page reads on `database` itself (`writer`) and on its readers (`readers`).
 */
function withSlowPageReads(
	database: SqliteDatabase,
	rows: number,
	reads: PageReads = { writer: 0, readers: 0, underWay: 0 },
	connection: "writer" | "readers" = "writer",
): SqliteDatabase {
	return new Proxy(database, {
		get(target, key) {
			if (key === "all")
				return async <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => {
					if (sql.includes("sized AS (")) {
						reads[connection]++;
						reads.underWay++;
						try {
							await target.get(countingRows(rows));
						} finally {
							reads.underWay--;
						}
					}
					return target.all<T>(sql, ...params);
				};
			if (key === "openReader" && target.openReader !== undefined)
				return async () => withSlowPageReads(await target.openReader!(), rows, reads, "readers");
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** A store whose sessions have no search index, so every search reads every page. */
function withoutSearchIndex(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return undefined;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe("history:// reads beside appends (#7111)", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-reads-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("keeps appends fast while many history searches read slow pages", async () => {
		const raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const rows = await countingRowsFor(raw, SLOW_READ_MS);
		const reads: PageReads = { writer: 0, readers: 0, underWay: 0 };
		const store = await SqlSessionStore.open(withSlowPageReads(raw, rows, reads));
		try {
			await store.create(
				header("searched"),
				Array.from({ length: 40 }, (_, index) =>
					message(index + 1, `entry ${index + 1} ${"words ".repeat(2_000)}`),
				),
			);
			await store.create(header("live"), [message(1, "first")]);
			const router = createHistoryRouter({
				cwd: PROJECT,
				sessionStore: () => withoutSearchIndex(store),
				budget: { timeMs: 60_000 },
			});
			const searches = Array.from({ length: SEARCHES }, () =>
				router.search!("history://sessions/searched", request("\\d{7}q")),
			);
			// The appends are measured only once a slow page read is under way.
			for (const deadline = performance.now() + 10_000; reads.underWay === 0; ) {
				assert.ok(performance.now() < deadline, "no history page read started");
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			const took: number[] = [];
			let besideReads = 0;
			for (let seq = 2; seq <= APPENDS + 1; seq++) {
				const started = performance.now();
				const readsAtStart = reads.underWay;
				await store.append("live", [message(seq, `appended ${seq}`)], { expectSeq: seq - 1 });
				took.push(performance.now() - started);
				if (readsAtStart > 0 && reads.underWay > 0) besideReads++;
			}
			await Promise.all(searches);
			assert.equal(besideReads, APPENDS, "every append is measured while a slow page read is under way");
			assert.equal(reads.writer, 0, "no history page read runs on the connection that appends");
			assert.ok(reads.readers > 0, "the searches read their pages on a reader");
			const slowest = Math.max(...took);
			assert.ok(
				slowest < APPEND_LIMIT_MS,
				`an append took ${Math.round(slowest)} ms while ${SEARCHES} searches read pages that take ${SLOW_READ_MS} ms each: ${took.map(Math.round).join(", ")}`,
			);
		} finally {
			await store.close();
			await raw.close();
		}
	}, 120_000);

	for (const indexed of [false, true])
		it(`finds an entry this store started appending before the search began${indexed ? ", through the search index" : ""}`, async () => {
			const raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
			const store = await SqlSessionStore.open(raw);
			try {
				await store.create(header("own"), [message(1, "first")]);
				const router = createHistoryRouter({
					cwd: PROJECT,
					sessionStore: () => (indexed ? store : withoutSearchIndex(store)),
				});
				for (let seq = 2; seq <= 21; seq++) {
					const appended = store.append("own", [message(seq, `marker-${seq}`)], { expectSeq: seq - 1 });
					// A literal the index can look up, and a pattern it cannot.
					const pattern = indexed ? `marker-${seq}` : `marker-${seq}\\b`;
					const found = (await router.search!("history://sessions/own", request(pattern))) ?? "";
					await appended;
					assert.match(found, new RegExp(`^history://sessions/own:${seq}: marker-${seq}$`, "m"));
				}
			} finally {
				await store.close();
				await raw.close();
			}
		});

	it("opens no reader for a read that comes after the store closed", async () => {
		const raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		let readersOpened = 0;
		const counted = new Proxy(raw, {
			get(target, key) {
				if (key === "openReader" && target.openReader !== undefined)
					return async () => {
						readersOpened++;
						return target.openReader!();
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const store = await SqlSessionStore.open(counted);
		try {
			await store.create(header("closing"), [message(1, "first")]);
			const index = store.searchIndex!;
			await index.coverage("closing", HISTORY_TEXT_FORMAT);
			assert.equal(readersOpened, 1);
			// A write that waits behind a long statement, so a page read of its session waits for it while the store closes.
			const busy = raw.get(countingRows(await countingRowsFor(raw, 100)));
			const appended = store.append("closing", [message(2, "second")], { expectSeq: 1 });
			const read = store.readEntryRange!("closing", { fromSeq: 1, toSeq: 2 });
			await store.close();
			await busy;
			await appended;
			await assert.rejects(read, StoreClosedError);
			await assert.rejects(index.coverage("closing", HISTORY_TEXT_FORMAT), StoreClosedError);
			assert.equal(readersOpened, 1, "no reader opened after the store closed");
		} finally {
			await raw.close();
		}
	});

	it("pages through a session that grows while it is searched, with no gap and no repeat", async () => {
		const raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const store = await SqlSessionStore.open(raw);
		try {
			const text = (seq: number) => (seq % 5 === 0 ? `mark ${seq}` : `plain ${seq}`);
			await store.create(
				header("grow"),
				Array.from({ length: 200 }, (_, index) => message(index + 1, text(index + 1))),
			);
			const router = createHistoryRouter({
				cwd: PROJECT,
				sessionStore: () => withoutSearchIndex(store),
				budget: { rows: 20 },
			});
			let seq = 200;
			let appending = true;
			const appender = (async () => {
				while (appending) {
					seq++;
					await store.append("grow", [message(seq, text(seq))], { expectSeq: seq - 1 });
				}
			})();
			const found: number[] = [];
			try {
				let url: string | undefined = "history://sessions/grow";
				for (let calls = 0; url !== undefined && calls < 500; calls++) {
					const output: string = (await router.search!(url, request("^mark \\d+$"))) ?? "";
					for (const row of output.matchAll(/^history:\/\/sessions\/grow:(\d+): mark (\d+)$/gm)) {
						assert.equal(row[1], row[2], "each match is the entry it names");
						found.push(Number(row[1]));
					}
					url = /continue with (history:\/\/\S+?)\]$/m.exec(output)?.[1];
				}
			} finally {
				appending = false;
				await appender;
			}
			const highest = Math.max(...found);
			assert.ok(highest >= 200, `the search reached entry ${highest}`);
			assert.deepEqual(
				found,
				Array.from({ length: highest / 5 }, (_, index) => 5 * (index + 1)),
				"every mark up to the last one found, once each, in order",
			);
		} finally {
			await store.close();
			await raw.close();
		}
	});
});
