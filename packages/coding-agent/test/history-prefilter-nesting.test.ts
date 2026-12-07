import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { sqliteDialect } from "../src/core/storage/dialect.js";
import {
	StoragePayloadTooLargeError,
	StorageRollbackError,
	StorageUnavailableError,
	StoreClosedError,
} from "../src/core/storage/errors.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import {
	SESSION_PAGE_INDEXES,
	sessionMatchPageStatement,
	sessionPageIndexSql,
} from "../src/core/storage/session/session-pages.js";
import { isSearchQueryShapeError } from "../src/core/storage/session/session-search-index.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionPage,
	type SessionRecordHeader,
	type SessionStore,
} from "../src/core/storage/session/types.js";
import { indexStoreHistory } from "../src/core/tools/history-indexer.js";
import { indexLiterals } from "../src/core/tools/history-literals.js";
import { createHistoryRouter, KEYS_MODE_SESSIONS } from "../src/core/tools/history-protocol.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";
import type { InternalSearchRequest } from "../src/core/tools/resource-selectors.js";

const PROJECT = resolve("/projects/prefilter-nesting");
const BASE = Date.parse("2026-12-01T00:00:00.000Z");

function header(id: string, at: number): SessionRecordHeader {
	return { id, version: SESSION_FORMAT_VERSION, createdAt: new Date(at).toISOString(), cwd: PROJECT };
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

function listedAndScanned(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "listPage" || key === "matchSessions" || key === "searchIndex") return undefined;
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function continuation(text: string): string | undefined {
	for (const line of text.split("\n")) {
		if (!line.startsWith("history://sessions") || line.startsWith("history://sessions/")) continue;
		const found = /; continue with (history:\/\/sessions(?:[?:][^\s\]]*)?)\]$/.exec(line);
		if (found) return found[1];
	}
	return undefined;
}

async function followAll(store: SessionStore, url: string, req: InternalSearchRequest): Promise<string[]> {
	const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
	const matches: string[] = [];
	let next: string | undefined = url;
	for (let step = 0; next !== undefined; step++) {
		assert.ok(step < 200, "continuation loop did not terminate");
		const out = (await router.search!(next, req)) ?? "";
		for (const line of out.split("\n")) {
			if (line.startsWith("history://sessions/")) matches.push(line);
		}
		next = continuation(out);
	}
	return matches;
}

function sqliteNestingError(descriptor: SqliteDatabase["descriptor"]): StorageUnavailableError {
	const cause = Object.assign(new Error("VIEWs and/or subqueries nested too deep"), {
		errcode: 1,
		errstr: "SQL logic error",
		code: "ERR_SQLITE_ERROR",
	});
	return new StorageUnavailableError(descriptor, cause, "VIEWs and/or subqueries nested too deep (SQLite code 1)");
}

function sqliteIoError(descriptor: SqliteDatabase["descriptor"]): StorageUnavailableError {
	const cause = Object.assign(new Error("disk I/O error"), {
		errcode: 10,
		errstr: "disk I/O error",
		code: "ERR_SQLITE_ERROR",
	});
	return new StorageUnavailableError(descriptor, cause, "disk I/O error (SQLite code 10)");
}

describe("history search prefilter flattening and query-shape fallback", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "history-prefilter-nesting-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("classifies SQLite/PostgreSQL query-shape errors without masking real storage outages", () => {
		const descriptor = { adapter: "node-sqlite" as const, location: ":memory:" };
		assert.equal(isSearchQueryShapeError(sqliteNestingError(descriptor)), true);
		assert.equal(
			isSearchQueryShapeError(
				new StorageUnavailableError(
					descriptor,
					Object.assign(new Error("too many SQL variables"), { errcode: 1, code: "ERR_SQLITE_ERROR" }),
				),
			),
			true,
		);
		assert.equal(
			isSearchQueryShapeError(
				new StorageUnavailableError(
					descriptor,
					Object.assign(new Error('fts5: syntax error near "foo"'), { errcode: 1, code: "ERR_SQLITE_ERROR" }),
				),
			),
			true,
		);
		assert.equal(
			isSearchQueryShapeError(
				new StorageUnavailableError(
					descriptor,
					undefined,
					"VIEWs and/or subqueries nested too deep (SQLite code 1)",
				),
			),
			true,
		);
		assert.equal(isSearchQueryShapeError(Object.assign(new Error("statement too complex"), { code: "54001" })), true);
		assert.equal(isSearchQueryShapeError(new StoragePayloadTooLargeError(100, 200, { descriptor })), true);

		// Real storage failures and unrelated SQLite errors must never be treated as query-shape rejections.
		assert.equal(isSearchQueryShapeError(sqliteIoError(descriptor)), false);
		assert.equal(
			isSearchQueryShapeError(
				new StorageUnavailableError(
					descriptor,
					Object.assign(new Error("database disk image is malformed"), { errcode: 11, code: "ERR_SQLITE_ERROR" }),
				),
			),
			false,
		);
		assert.equal(
			isSearchQueryShapeError(
				new StorageUnavailableError(
					descriptor,
					Object.assign(new Error("database is locked"), { errcode: 5, code: "ERR_SQLITE_ERROR" }),
				),
			),
			false,
		);
		assert.equal(
			isSearchQueryShapeError(
				new StorageUnavailableError(
					descriptor,
					Object.assign(new Error("no such table: session_sessions"), { errcode: 1, code: "ERR_SQLITE_ERROR" }),
				),
			),
			false,
		);
		// Terminal rollback/closed failures and descriptor locations containing query-shape words must never trigger fallback.
		assert.equal(
			isSearchQueryShapeError(new StorageRollbackError(sqliteNestingError(descriptor), sqliteIoError(descriptor))),
			false,
		);
		assert.equal(isSearchQueryShapeError(new StoreClosedError(descriptor)), false);
		assert.equal(
			isSearchQueryShapeError(
				new StorageUnavailableError(
					{
						adapter: "node-sqlite",
						location: "/tmp/VIEWs and/or subqueries nested too deep (SQLite code 1)/db.sqlite",
					},
					sqliteIoError(descriptor),
					"disk I/O error (SQLite code 10)",
				),
			),
			false,
		);
		assert.equal(
			isSearchQueryShapeError(
				new StorageUnavailableError(
					{ adapter: "node-sqlite", location: "/tmp/fts5: syntax error (SQLite code 1)/db.sqlite" },
					undefined,
				),
			),
			false,
		);
		assert.equal(isSearchQueryShapeError(new Error("random failure")), false);
	});

	it("stops evaluating session predicates and walking once limit + 1 sessions match, including on timestamp ties", () => {
		for (const tiedTimestamps of [false, true]) {
			const raw = new DatabaseSync(":memory:");
			try {
				const tables = { sessions: "sessions" };
				raw.exec(
					"CREATE TABLE sessions (id TEXT PRIMARY KEY, modified_at TEXT, created_at TEXT, cwd TEXT, last_seq INTEGER, internal INTEGER); CREATE TABLE search_state (session_id TEXT PRIMARY KEY);",
				);
				raw.exec(sessionPageIndexSql(sqliteDialect, tables, SESSION_PAGE_INDEXES));
				raw.exec(
					tiedTimestamps
						? "WITH RECURSIVE cnt(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM cnt WHERE n < 300) INSERT INTO sessions SELECT 's-' || printf('%04d', n), '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '/p', 2, 0 FROM cnt;"
						: "WITH RECURSIVE cnt(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM cnt WHERE n < 300) INSERT INTO sessions SELECT 's-' || printf('%04d', n), strftime('%Y-%m-%dT%H:%M:%fZ', '2026-12-01', '+' || n || ' seconds'), strftime('%Y-%m-%dT%H:%M:%fZ', '2026-12-01', '+' || n || ' seconds'), '/p', 2, 0 FROM cnt;",
				);
				let probes = 0;
				raw.function("count_probe", (id: unknown) => {
					probes++;
					return id !== null ? 1 : 0;
				});
				for (const listed of [false, true]) {
					for (const limit of [1, 5]) {
						const stmt = sessionMatchPageStatement(sqliteDialect, tables, {
							scope: { cwds: ["/p"] },
							limit,
							otherTimesIndex: SESSION_PAGE_INDEXES.otherTimes,
							filter: {
								ctes: [],
								covered: { sql: "1", params: [] },
								keep: { sql: "count_probe(w.id) = 1", params: [] },
								listed: { sql: listed ? "1 = 1" : "1 = 0", params: [] },
								state: "search_state",
							},
						});
						const plan = raw
							.prepare(`EXPLAIN QUERY PLAN ${stmt.sql}`)
							.all(...(stmt.params as never[]))
							.map((row) => String((row as { detail?: unknown }).detail ?? ""));
						const rangeScans = plan.filter((line) => /SEARCH w USING COVERING INDEX .*modified_at>\?/.test(line));
						assert.equal(
							rangeScans.length,
							2,
							`tied=${tiedTimestamps} listed=${listed} limit=${limit}: both found and walk must use modified_at>? covering-index bounds:\n${plan.join("\n")}`,
						);
						probes = 0;
						const rows = raw.prepare(stmt.sql).all(...(stmt.params as never[])) as { walked: number }[];
						assert.equal(rows.length, limit + 1);
						assert.equal(
							probes,
							limit + 1,
							`tied=${tiedTimestamps} listed=${listed} limit=${limit}: expected ${limit + 1} predicate evaluations, got ${probes}`,
						);
						assert.equal(
							Number(rows[0]!.walked),
							limit + 1,
							`tied=${tiedTimestamps} listed=${listed} limit=${limit}: expected ${limit + 1} walked rows, got ${rows[0]!.walked}`,
						);
					}
				}
			} finally {
				raw.close();
			}
		}
	});

	it("searches multi-alternation patterns with >= 7 literals on an indexed SQLite store without nesting errors", async () => {
		const database = await openNodeSqliteDatabase(join(dir, "journal.sqlite"));
		const store = await SqlSessionStore.open(database);
		try {
			const pattern = "(azure devops|without (the )?chopin|local (plan|intent|artifact) (storage|fallback))";
			const lits = indexLiterals(pattern, true, false);
			assert.ok(lits !== undefined && lits.length === 8);

			const sessions: readonly [string, string][] = [
				["hit-azdo", "migrating pipelines from Azure DevOps today"],
				["miss-01", "ordinary discussion about bananas and coffee"],
				["hit-chopin", "running builds without the chopin daemon"],
				["miss-02", "another session with unrelated notes"],
				["hit-intent", "switched to local intent fallback when offline"],
				["miss-03", "nothing relevant here at all"],
				["hit-artifact", "stored in local artifact storage under tmp"],
				["miss-04", "final unrelated conversation"],
			];
			for (const [index, [id, text]] of sessions.entries()) {
				const at = BASE + index * 60_000;
				await store.create(header(id, at), [
					message(`${id}-1`, text, at + 1_000),
					message(`${id}-2`, "follow-up line", at + 2_000),
				]);
			}
			await indexStoreHistory(store);
			await store.prepareSessionPages();

			// Direct listPage with match (previously failed with SQLite code 1: VIEWs and/or subqueries nested too deep).
			const page = await store.listPage({ limit: 2, match: { anyOf: lits, format: HISTORY_TEXT_FORMAT } });
			assert.ok(page !== undefined);
			assert.equal(page.total, sessions.length);
			assert.deepEqual(
				page.items.map((item) => item.position.id),
				["hit-artifact", "hit-intent"],
			);
			assert.ok(page.items.every((item) => item.indexed === true));

			// Continuation through listPage returns the remaining hits with zero duplicates or skips.
			const page2 = await store.listPage({
				limit: 2,
				after: page.last,
				match: { anyOf: lits, format: HISTORY_TEXT_FORMAT },
			});
			assert.ok(page2 !== undefined);
			assert.deepEqual(
				page2.items.map((item) => item.position.id),
				["hit-chopin", "hit-azdo"],
			);

			// Offset > 0 with match works too.
			const offsetPage = await store.listPage({
				offset: 2,
				limit: 10,
				match: { anyOf: lits, format: HISTORY_TEXT_FORMAT },
			});
			assert.ok(offsetPage !== undefined);
			assert.deepEqual(
				offsetPage.items.map((item) => item.position.id),
				["hit-intent", "hit-chopin", "hit-azdo"],
			);

			// End-to-end history:// search matches an unindexed scan row-for-row across single and paged chains.
			const req: InternalSearchRequest = {
				pattern,
				ignoreCase: true,
				literal: false,
				contextBefore: 0,
				contextAfter: 0,
			};
			const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
			const indexedOut = (await router.search!("history://", req)) ?? "";
			assert.match(indexedOut, /history:\/\/sessions\/hit-artifact:1: stored in local artifact storage under tmp/);
			assert.match(indexedOut, /history:\/\/sessions\/hit-intent:1: switched to local intent fallback when offline/);
			assert.match(indexedOut, /history:\/\/sessions\/hit-chopin:1: running builds without the chopin daemon/);
			assert.match(indexedOut, /history:\/\/sessions\/hit-azdo:1: migrating pipelines from Azure DevOps today/);
			const pagedOut = (await router.search!("history://sessions?limit=1", req)) ?? "";
			assert.match(pagedOut, /ruled out by the search index/);
			assert.deepEqual(
				await followAll(store, "history://sessions?limit=1", req),
				await followAll(listedAndScanned(store), "history://sessions?limit=1", req),
			);
		} finally {
			await store.close();
			await database.close();
		}
	});

	it("handles 16-branch regexes via the index and safely falls back to no-narrowing past the 24-set cap", async () => {
		const database = await openNodeSqliteDatabase(":memory:");
		const store = await SqlSessionStore.open(database);
		try {
			const branches16 = Array.from({ length: 16 }, (_, index) => `tok${String(index).padStart(2, "0")}x`);
			const pattern16 = `(${branches16.join("|")})`;
			for (let index = 0; index < 20; index++) {
				const at = BASE + index * 10_000;
				const text = index === 15 ? `found ${branches16[15]} here` : `plain session ${index}`;
				await store.create(header(`s-${index}`, at), [
					message(`m-${index}-1`, text, at + 1_000),
					message(`m-${index}-2`, "second entry", at + 2_000),
				]);
			}
			await indexStoreHistory(store);
			await store.prepareSessionPages();

			const req16: InternalSearchRequest = {
				pattern: pattern16,
				ignoreCase: true,
				literal: false,
				contextBefore: 0,
				contextAfter: 0,
			};
			const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
			const out16 = (await router.search!("history://", req16)) ?? "";
			assert.match(out16, /history:\/\/sessions\/s-15:1: found tok15x here/);
			const page16 = await store.listPage({
				limit: 5,
				match: { anyOf: indexLiterals(pattern16, true, false)!, format: HISTORY_TEXT_FORMAT },
			});
			assert.ok(page16 !== undefined);
			assert.deepEqual(
				page16.items.map((item) => item.position.id),
				["s-15"],
				"the search index ruled out all 19 non-matching sessions",
			);

			// Direct callers passing > 24 disjunction sets never drop an OR branch (no false negatives).
			const sets30 = Array.from({ length: 30 }, (_, index) => [`br${String(index).padStart(2, "0")}z`]);
			sets30[29] = [branches16[15]!];
			const page30 = await store.listPage({ limit: 50, match: { anyOf: sets30, format: HISTORY_TEXT_FORMAT } });
			assert.ok(page30 !== undefined);
			assert.equal(page30.items.length, 20, "no-narrowing keeps every non-empty session");
			assert.ok(
				page30.items.some((item) => item.position.id === "s-15"),
				"branch 30 is never dropped",
			);
			const verdicts30 = await store.matchSessions(["s-0", "s-15"], { anyOf: sets30, format: HISTORY_TEXT_FORMAT });
			assert.equal(verdicts30?.get("s-15")?.mayMatch, true);
			assert.equal(
				await store.searchIndex!.candidates("s-15", sets30, 1, 2, 10),
				undefined,
				"candidates returns undefined past the disjunction cap so callers scan",
			);
			assert.equal(
				await store.searchIndex!.candidates("s-15", [["ab"], [branches16[15]!]], 1, 2, 10),
				undefined,
				"candidates returns undefined when an OR branch lacks an indexable 3-char literal",
			);
		} finally {
			await store.close();
			await database.close();
		}
	});

	it("falls back to an unfiltered scan on query-shape SQL errors in store and router, while propagating real outages", async () => {
		const database = await openNodeSqliteDatabase(":memory:");
		const store = await SqlSessionStore.open(database);
		try {
			await store.create(header("s1", BASE), [
				message("e1", "local intent fallback needle", BASE + 1_000),
				message("e2", "second entry", BASE + 2_000),
			]);
			await store.create(header("s2", BASE + 60_000), [
				message("e3", "unrelated text", BASE + 61_000),
				message("e4", "second entry", BASE + 62_000),
			]);
			await indexStoreHistory(store);
			await store.prepareSessionPages();

			// 1. Store-level fallback when filtered SQL raises a SQLite nesting error (never StorageUnavailableError).
			let mode: "none" | "shape" | "ioerr" | "rollback" = "shape";
			const rawDb = (store as unknown as { database: SqliteDatabase }).database;
			const origAll = rawDb.all.bind(rawDb);
			const origTx = rawDb.transaction.bind(rawDb);
			rawDb.all = (async (sql: string, ...params: unknown[]) => {
				if (mode !== "none" && sql.includes("search_hits_")) {
					if (mode === "shape") throw sqliteNestingError(rawDb.descriptor);
					if (mode === "rollback")
						throw new StorageRollbackError(sqliteNestingError(rawDb.descriptor), sqliteIoError(rawDb.descriptor));
					throw sqliteIoError(rawDb.descriptor);
				}
				return origAll(sql, ...(params as never[]));
			}) as typeof rawDb.all;
			rawDb.transaction = (async (
				fn: Parameters<typeof rawDb.transaction>[0],
				options?: Parameters<typeof rawDb.transaction>[1],
			) => {
				if (mode !== "none" && options?.leading?.some((stmt) => stmt.sql.includes("session_search_fts"))) {
					if (mode === "shape") throw sqliteNestingError(rawDb.descriptor);
					if (mode === "rollback")
						throw new StorageRollbackError(sqliteNestingError(rawDb.descriptor), sqliteIoError(rawDb.descriptor));
					throw sqliteIoError(rawDb.descriptor);
				}
				return origTx(fn, options);
			}) as typeof rawDb.transaction;

			try {
				const lits = [["local ", "intent", "fallback"]];
				const fallbackPage = await store.listPage({
					limit: 10,
					match: { anyOf: lits, format: HISTORY_TEXT_FORMAT },
				});
				assert.ok(fallbackPage !== undefined);
				assert.deepEqual(
					fallbackPage.items.map((item) => item.position.id),
					["s2", "s1"],
				);
				assert.ok(fallbackPage.items.every((item) => item.indexed === false));

				assert.equal(
					await store.matchSessions(["s1", "s2"], { anyOf: lits, format: HISTORY_TEXT_FORMAT }),
					undefined,
				);
				assert.equal(await store.searchIndex!.candidates("s1", lits, 1, 2, 10), undefined);

				// Real storage I/O outage must STILL propagate as StorageUnavailableError.
				mode = "ioerr";
				await assert.rejects(
					() => store.listPage({ limit: 10, match: { anyOf: lits, format: HISTORY_TEXT_FORMAT } }),
					StorageUnavailableError,
				);
				await assert.rejects(
					() => store.matchSessions(["s1"], { anyOf: lits, format: HISTORY_TEXT_FORMAT }),
					StorageUnavailableError,
				);
				await assert.rejects(() => store.searchIndex!.candidates("s1", lits, 1, 2, 10), StorageUnavailableError);

				// Failed rollback wrapping a query-shape error must STILL propagate as StorageRollbackError.
				mode = "rollback";
				await assert.rejects(() => store.searchIndex!.candidates("s1", lits, 1, 2, 10), StorageRollbackError);
			} finally {
				mode = "none";
				rawDb.all = origAll;
				rawDb.transaction = origTx;
			}

			// 2. Router-level fallback when a store's filtered listPage or matchSessions throws a query-shape error.
			const req: InternalSearchRequest = {
				pattern: "local intent fallback",
				ignoreCase: true,
				literal: false,
				contextBefore: 0,
				contextAfter: 0,
			};
			const failingListPageStore = new Proxy(store, {
				get(target, key) {
					if (key === "listPage")
						return async (query: Parameters<NonNullable<SessionStore["listPage"]>>[0]) => {
							if (query.match !== undefined) throw sqliteNestingError(database.descriptor);
							return target.listPage(query);
						};
					const value = Reflect.get(target, key);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const routerFromListPage = createHistoryRouter({
				cwd: PROJECT,
				sessionStore: () => failingListPageStore,
			});
			const out1 = (await routerFromListPage.search!("history://", req)) ?? "";
			assert.match(out1, /history:\/\/sessions\/s1:1: local intent fallback needle/);

			// Router-level fallback on page 2 of a large (> KEYS_MODE_SESSIONS) paged walk.
			let largeCalls = 0;
			const failingSecondPageStore = new Proxy(store, {
				get(target, key) {
					if (key === "listPage")
						return async (
							query: Parameters<NonNullable<SessionStore["listPage"]>>[0],
						): Promise<SessionPage | undefined> => {
							const page = await target.listPage({ ...query, match: undefined });
							if (page === undefined) return undefined;
							if (query.match !== undefined && ++largeCalls >= 2) throw sqliteNestingError(database.descriptor);
							if (largeCalls === 1 && query.match !== undefined) {
								// Return 0 items on page 1 with total > KEYS_MODE_SESSIONS so chooseWindow fetches page 2.
								return {
									total: KEYS_MODE_SESSIONS + 5,
									start: 0,
									items: [],
									end: 1,
									last: page.items[0]!.position,
								};
							}
							return { ...page, total: KEYS_MODE_SESSIONS + 5 };
						};
					const value = Reflect.get(target, key);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const routerPage2 = createHistoryRouter({
				cwd: PROJECT,
				sessionStore: () => failingSecondPageStore,
			});
			const out2 = (await routerPage2.search!("history://", req)) ?? "";
			assert.match(out2, /history:\/\/sessions\/s1:1: local intent fallback needle/);

			// Router-level fallback when matchSessions throws a query-shape error in walkKeys.
			const failingMatchSessionsStore = new Proxy(store, {
				get(target, key) {
					if (key === "matchSessions")
						return async () => {
							throw sqliteNestingError(database.descriptor);
						};
					const value = Reflect.get(target, key);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const routerMatchSessions = createHistoryRouter({
				cwd: PROJECT,
				sessionStore: () => failingMatchSessionsStore,
			});
			const out3 = (await routerMatchSessions.search!("history://", req)) ?? "";
			assert.match(out3, /history:\/\/sessions\/s1:1: local intent fallback needle/);

			// Real storage I/O error from listPage still propagates out of router.search.
			const ioErrStore = new Proxy(store, {
				get(target, key) {
					if (key === "listPage")
						return async () => {
							throw sqliteIoError(database.descriptor);
						};
					const value = Reflect.get(target, key);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const routerIoErr = createHistoryRouter({ cwd: PROJECT, sessionStore: () => ioErrStore });
			await assert.rejects(() => routerIoErr.search!("history://", req), StorageUnavailableError);
		} finally {
			await store.close();
			await database.close();
		}
	});
});
