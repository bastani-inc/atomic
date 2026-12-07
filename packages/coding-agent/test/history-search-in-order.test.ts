import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION, type SessionStore } from "../src/core/storage/session/types.js";
import { indexStoreHistory } from "../src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { readsInOrder } from "../src/core/tools/history-session.js";
import type { InternalSearchRequest } from "../src/core/tools/resource-selectors.js";

const PROJECT = resolve("/projects/history-search-in-order");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const WIDE_BUDGET = { bytes: 8_000_000, rows: 50_000_000, timeMs: 120_000 };

function request(pattern: string): InternalSearchRequest {
	return { pattern, ignoreCase: false, literal: false, contextBefore: 0, contextAfter: 0 };
}

function withoutIndex(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return undefined;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** `store`, counting the index's candidate lookups and the reads of named entries and of ranges in order. */
function counting(store: SessionStore) {
	const counts = { lookups: 0, picks: 0, ranges: 0 };
	const index = store.searchIndex!;
	const counted = new Proxy(index, {
		get(target, key) {
			if (key === "candidates")
				return (...args: Parameters<typeof index.candidates>) => {
					counts.lookups++;
					return target.candidates(...args);
				};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const wrapped = new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return counted;
			if (key === "readEntryRange")
				return (...args: Parameters<NonNullable<SessionStore["readEntryRange"]>>) => {
					if (args[1].seqs === undefined) counts.ranges++;
					else counts.picks++;
					return target.readEntryRange!(...args);
				};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { store: wrapped, counts };
}

describe("a search reads entries in order where the index's candidates are dense", () => {
	it("reads a stretch in order only when the candidates cover more than a tenth of it", () => {
		assert.equal(readsInOrder(64, 640), false);
		assert.equal(readsInOrder(64, 639), true);
		assert.equal(readsInOrder(1, 10), false);
		assert.equal(readsInOrder(2, 10), true);
		assert.equal(readsInOrder(0, 1), false);
	});

	let dir: string;
	let database: SqliteDatabase;
	let store: SqlSessionStore;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-in-order-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		store = await SqlSessionStore.open(database);
		// 600 entries: "common" in every other one, "seldom" in every 40th.
		const entries: SessionEntry[] = Array.from({ length: 600 }, (_, index) => {
			const seq = index + 1;
			const words = [`entry ${seq}`, seq % 2 === 0 ? "common 7" : "", seq % 40 === 0 ? "seldom 9" : ""];
			return {
				type: "message",
				id: `e${seq}`,
				parentId: null,
				timestamp: new Date(BASE + seq * 1000).toISOString(),
				message: { role: "user", content: words.filter(Boolean).join(" "), timestamp: BASE + seq * 1000 },
			} as SessionEntry;
		});
		await store.create(
			{ id: "mixed", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			entries,
		);
		assert.equal((await indexStoreHistory(store)).stopped, false);
	});
	afterEach(async () => {
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("stops at its row budget where sparse candidates give way to dense ones, before reading the dense stretch", async () => {
		// "turn" is in every 11th entry through 704, then in every entry: the first page of 64 candidates ends at 704.
		const entries: SessionEntry[] = Array.from({ length: 900 }, (_, index) => {
			const seq = index + 1;
			const content = seq <= 704 ? (seq % 11 === 0 ? `turn ${seq}` : `quiet ${seq}`) : `turn ${seq}`;
			return {
				type: "message",
				id: `t${seq}`,
				parentId: null,
				timestamp: new Date(BASE + seq * 1000).toISOString(),
				message: { role: "user", content, timestamp: BASE + seq * 1000 },
			} as SessionEntry;
		});
		await store.create(
			{ id: "turns", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			entries,
		);
		assert.equal((await indexStoreHistory(store)).stopped, false);
		// One row for the lookup, one for each of the 64 candidates, and one for the next lookup spend 66 rows.
		const router = createHistoryRouter({
			cwd: PROJECT,
			sessionStore: () => store,
			budget: { ...WIDE_BUDGET, rows: 66 },
		});
		const output = (await router.search!("history://sessions/turns", request("turn \\d+"))) ?? "";
		const shown = [...output.matchAll(/^history:\/\/sessions\/turns:([1-9]\d*): /gm)].map((match) =>
			Number(match[1]),
		);
		assert.equal(shown.length, 64, output);
		assert.equal(shown.at(-1), 704, output);
		assert.match(output, /continue with history:\/\/sessions\/turns\?cursor=705\]/);
	});

	it("reads the entries in order for a pattern in half of them, and by candidates for one in a fortieth", async () => {
		const scan = createHistoryRouter({ cwd: PROJECT, sessionStore: () => withoutIndex(store), budget: WIDE_BUDGET });

		const dense = counting(store);
		const denseRouter = createHistoryRouter({ cwd: PROJECT, sessionStore: () => dense.store, budget: WIDE_BUDGET });
		const denseFound = (await denseRouter.search!("history://sessions/mixed", request("common \\d"))) ?? "";
		assert.equal(denseFound, (await scan.search!("history://sessions/mixed", request("common \\d"))) ?? "");
		assert.equal(denseFound.split("\n").length, 300);
		assert.equal(dense.counts.lookups, 1, "one look at the index decides it");
		assert.equal(dense.counts.picks, 0, "no entry is read by name");
		assert.ok(dense.counts.ranges > 0);

		const sparse = counting(store);
		const sparseRouter = createHistoryRouter({ cwd: PROJECT, sessionStore: () => sparse.store, budget: WIDE_BUDGET });
		const sparseFound = (await sparseRouter.search!("history://sessions/mixed", request("seldom \\d"))) ?? "";
		assert.equal(sparseFound, (await scan.search!("history://sessions/mixed", request("seldom \\d"))) ?? "");
		assert.equal(sparseFound.split("\n").length, 15);
		assert.ok(sparse.counts.picks > 0, "the candidates are read by name");
		assert.equal(sparse.counts.ranges, 0, "no stretch is read in order");
	});
});
