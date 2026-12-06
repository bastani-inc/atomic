import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION, type SessionStore } from "../src/core/storage/session/types.js";
import { indexStoreHistory } from "../src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";
import type { InternalSearchRequest } from "../src/core/tools/resource-selectors.js";

const PROJECT = resolve("/projects/history-search-context-once");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");

function entry(seq: number, role: "user" | "assistant", text: string): SessionEntry {
	const timestamp = BASE + seq * 1000;
	return {
		type: "message",
		id: `e${seq}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message:
			role === "user" ? { role, content: text, timestamp } : { role, content: [{ type: "text", text }], timestamp },
	} as SessionEntry;
}

const ENTRIES = [
	entry(1, "user", "needle one\nafter one"),
	entry(2, "assistant", "plain two"),
	entry(3, "user", "needle three\nafter three"),
	entry(4, "assistant", "plain four"),
	entry(5, "user", "x\nneedle a\ny\nneedle b"),
];

function request(contextBefore: number, contextAfter: number): InternalSearchRequest {
	return { pattern: "needle", ignoreCase: false, literal: false, contextBefore, contextAfter };
}

/** Each line once, matches marked `:N:`, as grep -A6 prints these entries' transcript. */
const AFTER_SIX = [
	"history://sessions/c:1: needle one",
	"history://sessions/c-1- after one",
	"history://sessions/c-2- ## 2026-11-01T00:00:02.000Z assistant",
	"history://sessions/c-2- plain two",
	"history://sessions/c-3- ## 2026-11-01T00:00:03.000Z user",
	"history://sessions/c:3: needle three",
	"history://sessions/c-3- after three",
	"history://sessions/c-4- ## 2026-11-01T00:00:04.000Z assistant",
	"history://sessions/c-4- plain four",
	"history://sessions/c-5- ## 2026-11-01T00:00:05.000Z user",
	"history://sessions/c-5- x",
	"history://sessions/c:5: needle a",
	"history://sessions/c-5- y",
	"history://sessions/c:5: needle b",
];

function withoutIndex(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return undefined;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe("history:// search context shows each line once", () => {
	let dir: string;
	let database: SqliteDatabase;
	let sql: SqlSessionStore;
	let memory: MemorySessionStore;
	const header = { id: "c", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT };
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-context-once-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		sql = await SqlSessionStore.open(database);
		await sql.create(header, ENTRIES);
		assert.equal((await indexStoreHistory(sql)).stopped, false);
		assert.equal((await sql.searchIndex!.coverage("c", HISTORY_TEXT_FORMAT))?.indexedSeq, ENTRIES.length);
		memory = new MemorySessionStore();
		await memory.create(header, ENTRIES);
	});
	afterEach(async () => {
		await sql.close();
		await database.close();
		await memory.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const stores = (): [string, SessionStore][] => [
		["memory store", memory],
		["SQLite store, scanned", withoutIndex(sql)],
		["SQLite store, indexed", sql],
	];

	async function search(store: SessionStore, url: string, contextBefore: number, contextAfter: number) {
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
		return ((await router.search!(url, request(contextBefore, contextAfter))) ?? "").split("\n");
	}

	it("ends a match's context lines before the next match, which shows once, as a match", async () => {
		for (const [name, store] of stores()) {
			assert.deepEqual(await search(store, "history://sessions/c", 0, 6), AFTER_SIX, name);
			assert.deepEqual(
				await search(store, "history://sessions/c", 2, 6),
				["history://sessions/c-1- ## 2026-11-01T00:00:01.000Z user", ...AFTER_SIX],
				name,
			);
		}
	});

	it("shows each line once past the tenth match of one session, which fills its page with matches", async () => {
		const many = Array.from({ length: 15 }, (_, index) =>
			entry(index + 1, "user", `needle ${index + 1}\nafter ${index + 1}`),
		);
		await memory.create({ ...header, id: "many" }, many);
		const lines = await search(memory, "history://sessions/many", 0, 6);
		assert.equal(lines.filter((line) => /^history:\/\/sessions\/many:\d+: needle /.test(line)).length, 15);
		assert.deepEqual(
			lines.filter((line) => /^history:\/\/sessions\/many-\d+- needle /.test(line)),
			[],
			"no matching line is shown as context",
		);
		assert.equal(new Set(lines).size, lines.length, "no line is shown twice");
	});

	it("shows a matching line past the searched entries as context, since no match shows it", async () => {
		for (const [name, store] of stores())
			assert.deepEqual(
				await search(store, "history://sessions/c:1-1", 0, 6),
				[
					"history://sessions/c:1: needle one",
					"history://sessions/c-1- after one",
					"history://sessions/c-2- ## 2026-11-01T00:00:02.000Z assistant",
					"history://sessions/c-2- plain two",
					"history://sessions/c-3- ## 2026-11-01T00:00:03.000Z user",
					"history://sessions/c-3- needle three",
					"history://sessions/c-3- after three",
				],
				name,
			);
	});
});
