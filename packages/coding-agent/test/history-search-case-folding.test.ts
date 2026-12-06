/**
 * Ignore-case history searches fold case one way, as ripgrep does: by Unicode's simple case folding, whether the
 * pattern is a literal or a regular expression, and whether the search index narrows it or every entry is scanned.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionEntriesQuery,
	type SessionStore,
} from "../src/core/storage/session/types.js";
import { indexStoreHistory } from "../src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { type InternalSearchRequest, searchTextLines } from "../src/core/tools/resource-selectors.js";

const PROJECT = resolve("/projects/history-search-case-folding");
const BASE = Date.parse("2026-12-01T00:00:00.000Z");
const WIDE_BUDGET = { bytes: 8_000_000, rows: 50_000_000, timeMs: 120_000 };

/** One user message per text, as entries 1, 2, 3 and so on. */
function userMessages(texts: readonly string[]): SessionEntry[] {
	return texts.map((content, index) => ({
		type: "message",
		id: `e${index + 1}`,
		parentId: null,
		timestamp: new Date(BASE + index * 1000).toISOString(),
		message: { role: "user", content, timestamp: BASE + index * 1000 },
	}));
}

/** The same store without its search index: every search scans every entry. */
function withoutIndex(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return undefined;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** The store with its history pages read parsed, so a search turns them into lines and matches them on this thread. */
function parsedReads(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return undefined;
			if (key === "readEntryRange")
				return (sessionId: string, { raw: _raw, ...query }: SessionEntriesQuery) =>
					target.readEntryRange!(sessionId, query);
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** Texts whose ignore-case matches differ between folding case and lowering it. */
const TEXTS = [
	"gamma Haystack alpha",
	"naive I\u0130 x",
	"\u03c3\u03c3 abc",
	"title \u01c5 case",
	"other words",
	"Haystack again",
];

/**
 * Each pattern and the entries of {@link TEXTS} it matches ignoring case. By simple case folding the Kelvin sign is k,
 * the long s is s, the final sigma is sigma, the three forms of DŽ are one letter, and the dotted capital I is not i.
 * Lowering case instead finds "ii" in "Iİ" and misses the long s, the final sigma and the Kelvin sign.
 */
const CASES: readonly [pattern: string, entries: readonly number[]][] = [
	["Haystack", [1, 6]],
	["Haystac\u212a", [1, 6]],
	["hay\u017ftack", [1, 6]],
	[" Ii", []],
	["\u03c2\u03c2 ABC", [3]],
	["\u01c6", [4]],
	["\u01c4 case", [4]],
];

describe("ignore-case history searches fold case as ripgrep does", () => {
	let dir: string;
	let database: SqliteDatabase;
	let store: SqlSessionStore;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-case-folding-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		store = await SqlSessionStore.open(database);
	});
	afterEach(async () => {
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** Searches session `id` for each case, as a literal and as a regular expression, with and without the index. */
	async function assertCases(id: string, cases: readonly (readonly [string, readonly number[]])[]): Promise<void> {
		assert.equal((await indexStoreHistory(store)).stopped, false);
		const withIndex = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store, budget: WIDE_BUDGET });
		const scanning = createHistoryRouter({
			cwd: PROJECT,
			sessionStore: () => withoutIndex(store),
			budget: WIDE_BUDGET,
		});
		const url = `history://sessions/${id}`;
		const entriesIn = (output: string) => [
			...new Set(
				[...output.matchAll(new RegExp(`^history://sessions/${id}:(\\d+):`, "gm"))]
					.map((match) => Number(match[1]))
					.filter((seq) => seq > 0),
			),
		];
		for (const [pattern, entries] of cases)
			for (const literal of [false, true]) {
				const request: InternalSearchRequest = {
					pattern,
					ignoreCase: true,
					literal,
					contextBefore: 0,
					contextAfter: 0,
				};
				const label = `${literal ? "literal" : "regex"} ${JSON.stringify(pattern)}`;
				const scanned = (await scanning.search?.(url, request)) ?? "";
				assert.deepEqual(entriesIn(scanned), entries, `${label} scanning every entry`);
				// A pattern shorter than 3 characters gets the note that the index can't narrow it, which a scan doesn't.
				const indexed = ((await withIndex.search?.(url, request)) ?? "")
					.split("\n")
					.filter((line) => !line.startsWith(`history://sessions/${id}:0: [the search index can't narrow`))
					.join("\n");
				assert.equal(indexed, scanned, `${label} with the index`);
			}
	}

	it("finds the same entries for a literal and a regular expression, with and without the index", async () => {
		await store.create(
			{ id: "fold", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			userMessages(TEXTS),
		);
		await assertCases("fold", CASES);
	});

	it("finds the same entries when an entry beside the match, or the matching line itself, holds a NUL", async () => {
		// Entry 2, between entries that match, holds a NUL, and so does entry 6's matching line.
		await store.create(
			{ id: "nul", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			userMessages(
				TEXTS.map((text, index) => (index === 1 ? `ab\u0000cd ${text}` : index === 5 ? `${text} \u0000` : text)),
			),
		);
		await assertCases("nul", CASES);
		// A search that turns entries into lines on this thread matches its batches the same way.
		const onThread = createHistoryRouter({
			cwd: PROJECT,
			sessionStore: () => parsedReads(store),
			budget: WIDE_BUDGET,
		});
		const scanning = createHistoryRouter({
			cwd: PROJECT,
			sessionStore: () => withoutIndex(store),
			budget: WIDE_BUDGET,
		});
		for (const [pattern] of CASES)
			for (const literal of [false, true]) {
				const request: InternalSearchRequest = {
					pattern,
					ignoreCase: true,
					literal,
					contextBefore: 0,
					contextAfter: 0,
				};
				assert.equal(
					(await onThread.search?.("history://sessions/nul", request)) ?? "",
					(await scanning.search?.("history://sessions/nul", request)) ?? "",
					`${literal ? "literal" : "regex"} ${JSON.stringify(pattern)} matched on this thread`,
				);
			}
	});

	it("folds case alike for a literal and a regular expression in other searchable text", () => {
		const text = TEXTS.join("\n");
		for (const [pattern, entries] of CASES)
			for (const literal of [false, true]) {
				const found = searchTextLines(text, pattern, true, literal, 0, 0).map((line) => line.lineNumber);
				assert.deepEqual(found, entries, `${literal ? "literal" : "regex"} ${JSON.stringify(pattern)}`);
			}
	});

	it("searches other searchable text past a NUL, as text and not as a binary file", () => {
		// Tool output can hold a NUL. Entries 2 and 6 now hold one, before and after the matching text.
		const text = TEXTS.map((line, index) =>
			index === 1 ? `ab\u0000cd ${line}` : index === 5 ? `${line} \u0000` : line,
		).join("\n");
		for (const [pattern, entries] of CASES)
			for (const literal of [false, true]) {
				const found = searchTextLines(text, pattern, true, literal, 0, 0).map((line) => line.lineNumber);
				assert.deepEqual(found, entries, `${literal ? "literal" : "regex"} ${JSON.stringify(pattern)}`);
			}
	});
});
