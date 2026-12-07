import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, it } from "vitest";
import { runStorageCommand } from "../src/cli/storage-command.js";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { completeSessionForkStream } from "../src/core/storage/session/branch-fork-source.js";
import { StoreClosedError } from "../src/core/storage/session/errors.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionRecordHeader,
	type SessionSearchIndex,
	type SessionSearchWriteWatcher,
	type SessionStore,
} from "../src/core/storage/session/types.js";
import {
	historyBackfillState,
	indexSessionHistory,
	indexStoreHistory,
	startHistoryIndexing,
} from "../src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";
import type { InternalSearchRequest } from "../src/core/tools/resource-selectors.js";

const PROJECT = resolve("/projects/history-indexer");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
/** A search budget no test search reaches, so each search answers in one call. */
/** How long a session of 6,000 entries far behind may take to be indexed in turns, on a slow runner. */
const FAR_BEHIND_WAIT_MS = 90_000;
const FAR_BEHIND_TEST_MS = 120_000;
const WIDE_BUDGET = { bytes: 8_000_000, rows: 50_000_000, timeMs: 120_000 };

function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const WORDS = [
	"alpha",
	"Beta",
	"gamma42",
	"délta",
	"STRASSE",
	"straße",
	"ΣΟΦΙΑ",
	"σοφίας",
	"naïve",
	"日本語テキスト",
	"emoji🙂ok",
	"x_y-z",
	"path/to/file.ts",
	"error:",
	"TODO",
	"needle",
	"hay",
	"0x1F",
	"camelCaseName",
	"tab\there",
];

function words(next: () => number, count: number): string {
	const out: string[] = [];
	for (let i = 0; i < count; i++) out.push(WORDS[Math.floor(next() * WORDS.length)]!);
	return out.join(next() < 0.1 ? "\n" : " ");
}

function header(id: string, createdAt: number): SessionRecordHeader {
	return { id, version: SESSION_FORMAT_VERSION, createdAt: new Date(createdAt).toISOString(), cwd: PROJECT };
}

/** A random entry of the kinds a history search renders, and some it skips. */
function randomEntry(next: () => number, id: string, at: number): SessionEntry {
	const timestamp = new Date(at).toISOString();
	const base = { id, parentId: null, timestamp };
	const kind = next();
	if (kind < 0.25)
		return {
			...base,
			type: "message",
			message: { role: "user", content: words(next, 3 + Math.floor(next() * 30)), timestamp: at },
		};
	if (kind < 0.45)
		return {
			...base,
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: words(next, 5 + Math.floor(next() * 60)) },
					{ type: "toolCall", id: `${id}-call`, name: "bash", arguments: { command: words(next, 4) } },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: at,
			},
		} as SessionEntry;
	if (kind < 0.7) {
		// Tool output: escape sequences, carriage returns, a NUL, lines longer than a rendered line, several index parts.
		// Some outputs are longer than an entry the index keeps in small parts, a few far longer.
		const pick = next();
		const size =
			pick < 0.01
				? 12_000 + Math.floor(next() * 30_000)
				: pick < 0.15
					? 3_000 + Math.floor(next() * 4_000)
					: 5 + Math.floor(next() * 80);
		let text = words(next, size);
		if (next() < 0.3) text = `\u001b[31m${text}\u001b[0m\rprogress 50%\rdone ${words(next, 2)}`;
		if (next() < 0.05) text += " before\u0000after";
		return {
			...base,
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: `${id}-call`,
				toolName: "bash",
				content: [{ type: "text", text }],
				isError: false,
				timestamp: at,
			},
		} as SessionEntry;
	}
	if (kind < 0.8)
		return {
			...base,
			type: "message",
			message: {
				role: "bashExecution",
				command: words(next, 3),
				output: words(next, 10 + Math.floor(next() * 40)),
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: at,
			},
		} as SessionEntry;
	if (kind < 0.9)
		return { ...base, type: "custom", customType: "filler", data: { note: words(next, 6) } } as SessionEntry;
	return {
		...base,
		type: "compaction",
		summary: words(next, 20),
		firstKeptEntryId: id,
		tokensBefore: 10,
	} as SessionEntry;
}

function randomSession(next: () => number, id: string, count: number, start: number): SessionEntry[] {
	return Array.from({ length: count }, (_, index) => randomEntry(next, `${id}-e${index + 1}`, start + index * 1000));
}

function search(pattern: string, ignoreCase = false, contextBefore = 0, contextAfter = 0): InternalSearchRequest {
	return { pattern, ignoreCase, literal: false, contextBefore, contextAfter };
}

/**
 * A search's output without the lines about the search index, which only storage with an index adds: why it can't
 * narrow a pattern, or how many entries it scanned that the index doesn't cover yet.
 */
function withoutIndexNotes(output: string): string {
	return output
		.split("\n")
		.filter(
			(line) => !/^history:\/\/sessions\/[^:\s]+:0: \[(?:the search index can't|this search scanned)/.test(line),
		)
		.join("\n");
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

/**
 * The store with its index's candidate lookups counted, so a test knows the index answered, and its reads of entries
 * by name, which a search makes of the index's candidates and not where it reads a stretch in order.
 */
function countingCandidates(store: SessionStore): { store: SessionStore; lookups: () => number; picks: () => number } {
	let lookups = 0;
	let picks = 0;
	const index = store.searchIndex!;
	const counted: SessionSearchIndex = new Proxy(index, {
		get(target, key) {
			if (key === "candidates")
				return (...args: Parameters<SessionSearchIndex["candidates"]>) => {
					lookups++;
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
					if (args[1].seqs !== undefined) picks++;
					return target.readEntryRange!(...args);
				};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { store: wrapped, lookups: () => lookups, picks: () => picks };
}

async function coverageOf(store: SessionStore, id: string) {
	return store.searchIndex!.coverage(id, HISTORY_TEXT_FORMAT);
}

/** Literal and regular-expression searches drawn from the texts the sessions hold, and some that match nothing. */
function patterns(next: () => number): { readonly pattern: string; readonly ignoreCase: boolean }[] {
	const out: { pattern: string; ignoreCase: boolean }[] = [];
	for (const word of WORDS) {
		const chars = Array.from(word);
		const start = Math.floor(next() * Math.max(1, chars.length - 3));
		const piece = chars.slice(start, start + 3 + Math.floor(next() * 5)).join("");
		out.push({ pattern: piece.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"), ignoreCase: next() < 0.4 });
	}
	out.push(
		{ pattern: "needle\\s+hay", ignoreCase: false },
		{ pattern: "gamma\\d+", ignoreCase: false },
		{ pattern: "(?i)σοφια|straße", ignoreCase: false },
		{ pattern: "STRASSE", ignoreCase: true },
		{ pattern: "ΣΟΦΊΑΣ", ignoreCase: true },
		{ pattern: "tool result bash", ignoreCase: false },
		{ pattern: "\\[tool call\\] bash", ignoreCase: false },
		{ pattern: "progress 50%", ignoreCase: false },
		{ pattern: "done alpha", ignoreCase: false },
		{ pattern: "before\u0000after", ignoreCase: false },
		{ pattern: "^## 2026-11-01T00:0\\d", ignoreCase: false },
		{ pattern: "filler", ignoreCase: false },
		{ pattern: "absent-literal-xyz", ignoreCase: false },
		{ pattern: "camelCase(Name|Thing)", ignoreCase: true },
	);
	return out;
}

describe("the history search indexer", () => {
	let dir: string;
	let database: SqliteDatabase;
	let store: SqlSessionStore;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-indexer-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		store = await SqlSessionStore.open(database);
	});
	afterEach(async () => {
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("builds an index whose searches return exactly what a scan of every entry returns", async () => {
		const next = random(0x5eed1d);
		const ids: string[] = [];
		for (let session = 0; session < 5; session++) {
			const id = `differential-${session}`;
			ids.push(id);
			await store.create(
				header(id, BASE + session),
				randomSession(next, id, 40 + Math.floor(next() * 260), BASE + session * 1_000_000),
			);
		}
		const indexed = await indexStoreHistory(store);
		assert.equal(indexed.stopped, false);
		for (const id of ids) {
			const coverage = await coverageOf(store, id);
			assert.equal(coverage?.indexedSeq, coverage?.lastSeq, `${id} is indexed through its last entry`);
		}
		const { store: counted, lookups, picks } = countingCandidates(store);
		const withIndex = createHistoryRouter({ cwd: PROJECT, sessionStore: () => counted, budget: WIDE_BUDGET });
		const scanning = createHistoryRouter({
			cwd: PROJECT,
			sessionStore: () => withoutIndex(store),
			budget: WIDE_BUDGET,
		});
		let compared = 0;
		let found = 0;
		let byName = 0;
		let inOrder = 0;
		for (const { pattern, ignoreCase } of patterns(next)) {
			for (const id of ids) {
				const context = next() < 0.3 ? 1 : 0;
				const request = search(pattern, ignoreCase, context, context);
				const url = `history://sessions/${id}`;
				const expected = (await scanning.search?.(url, request)) ?? "";
				const [lookupsBefore, picksBefore] = [lookups(), picks()];
				const actual = (await withIndex.search?.(url, request)) ?? "";
				assert.doesNotMatch(actual, /doesn't cover yet/, `${id} is indexed, so a search of it scans nothing`);
				assert.equal(
					withoutIndexNotes(actual),
					expected,
					`search ${JSON.stringify(pattern)} (ignoreCase ${ignoreCase}) in ${id}`,
				);
				// A search that found something through the index read its candidates by name, or read them in order.
				if (lookups() > lookupsBefore && /:\d+: /.test(expected)) {
					if (picks() > picksBefore) byName++;
					else inOrder++;
				}
				compared++;
				if (/:\d+: /.test(expected)) found++;
			}
		}
		assert.ok(found > compared / 3, `${found} of ${compared} searches found something`);
		assert.ok(lookups() > compared / 2, `the index answered ${lookups()} of ${compared} searches`);
		// Both ways of reading what the index covers answered: candidates by name, and dense stretches in order.
		assert.ok(byName > 0 && inOrder > 0, `${byName} searches read candidates by name, ${inOrder} in order`);
		for (const id of ids) {
			const coverage = await coverageOf(store, id);
			assert.equal(coverage?.indexedSeq, coverage?.lastSeq, `searching left ${id}'s index whole`);
		}
	});

	/** Searches every session in `ids` for each of `searches` with and without the index; both must answer alike. */
	async function assertSearchesMatchScans(ids: readonly string[], searches: readonly string[]): Promise<void> {
		const withIndex = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store, budget: WIDE_BUDGET });
		const scanning = createHistoryRouter({
			cwd: PROJECT,
			sessionStore: () => withoutIndex(store),
			budget: WIDE_BUDGET,
		});
		for (const pattern of searches)
			for (const id of ids) {
				const url = `history://sessions/${id}`;
				const expected = (await scanning.search?.(url, search(pattern))) ?? "";
				const actual = (await withIndex.search?.(url, search(pattern))) ?? "";
				assert.equal(withoutIndexNotes(actual), expected, `${pattern} in ${id}`);
			}
	}

	it("keeps a long repetitive tool output's share of the index small, and still finds every line of it", async () => {
		const lines = Array.from(
			{ length: 6_000 },
			(_, index) => `[build] compiling module ${index % 40} of 40: ok (${index % 7} warnings)`,
		);
		lines[4_321] = "[build] error: the one-off failure that a search looks for";
		const log = lines.join("\n");
		assert.ok(log.length > 300_000);
		await store.create(header("build", BASE), [
			{
				type: "message",
				id: "build-1",
				parentId: null,
				timestamp: new Date(BASE).toISOString(),
				message: { role: "user", content: "run the build", timestamp: BASE },
			},
			{
				type: "message",
				id: "build-2",
				parentId: null,
				timestamp: new Date(BASE + 1000).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "c",
					toolName: "bash",
					content: [{ type: "text", text: log }],
					isError: false,
					timestamp: BASE + 1000,
				},
			} as SessionEntry,
		]);
		await indexStoreHistory(store);
		const indexBytes = await database.get<{ bytes: number }>(
			"SELECT sum(length(block)) AS bytes FROM session_search_fts_data",
		);
		assert.ok(
			Number(indexBytes?.bytes) < log.length / 10,
			`the index holds ${indexBytes?.bytes} bytes for a ${log.length}-character output`,
		);
		await assertSearchesMatchScans(
			["build"],
			["one-off failure", "module 39 of 40", "\\(6 warnings\\)", "run the build"],
		);
	});

	/** How many documents the index holds for each entry of session `id`, by entry. */
	async function partsPerEntry(id: string): Promise<Record<number, number>> {
		const rows = await database.all<{ seq: number | bigint; parts: number | bigint }>(
			`SELECT (d.id >> 14) & 67108863 AS seq, count(*) AS parts FROM session_search_fts_docsize d
			JOIN session_search_state s ON d.id >> 40 = s.sid WHERE s.session_id = ? GROUP BY seq ORDER BY seq`,
			id,
		);
		return Object.fromEntries(rows.map((row) => [Number(row.seq), Number(row.parts)]));
	}

	it("indexes an entry longer than 65,536 characters in large parts, and a shorter one in small parts", async () => {
		// Lines short enough that rendering keeps them whole, so each entry's text is about as long as its content.
		const text = (chars: number) =>
			"lorem ipsum dolor sit amet consectetur\n".repeat(Math.ceil(chars / 39)).slice(0, chars);
		const user = (seq: number, content: string): SessionEntry => ({
			type: "message",
			id: `sizes-${seq}`,
			parentId: null,
			timestamp: new Date(BASE + seq * 1000).toISOString(),
			message: { role: "user", content, timestamp: BASE + seq * 1000 },
		});
		await store.create(header("sizes", BASE), [
			user(1, text(60_000)),
			user(2, text(70_000)),
			user(3, text(600_000)),
			user(4, "a short question"),
		]);
		assert.equal((await indexSessionHistory(store, "sizes")).outcome, "complete");
		// 60,000 characters in parts of 4,096 with 512 more of overlap: parts start every 4,096 characters until one
		// reaches the end, at the 15th. Longer entries are in parts of 262,144 characters with the same overlap: 70,000
		// characters fit in one, and 600,000 take three, starting at 0, 262,144 and 524,288.
		assert.deepEqual(await partsPerEntry("sizes"), { 1: 15, 2: 1, 3: 3, 4: 1 });
		await assertSearchesMatchScans(["sizes"], ["dolor sit", "short question"]);
	});

	it("stores a part whole only when its caller marks the parts whole, and never an empty part", async () => {
		await store.create(
			header("whole", BASE),
			[1, 2, 3].map((seq) => ({
				type: "message",
				id: `whole-${seq}`,
				parentId: null,
				timestamp: new Date(BASE + seq * 1000).toISOString(),
				message: { role: "user", content: `entry ${seq}`, timestamp: BASE + seq * 1000 },
			})),
		);
		const long = "abc def ghi ".repeat(700);
		assert.equal(long.length, 8_400);
		const index = store.searchIndex!;
		assert.equal(
			await index.extend("whole", HISTORY_TEXT_FORMAT, 0, 3, [
				// Without the mark, a part is split again into parts of 4,096 characters with 512 of overlap: parts of
				// 8,400 characters start at 0 and at 4,096, and the second reaches the end.
				{ seq: 1, parts: [long] },
				{ seq: 2, parts: [long, "", "a short tail"], wholeParts: true },
				{ seq: 3, parts: ["", long], wholeParts: true },
			]),
			true,
		);
		assert.deepEqual(await partsPerEntry("whole"), { 1: 2, 2: 2, 3: 1 });
	});

	it("reads up to 262,144 characters of stored entries for each index write", async () => {
		const user = (id: string, seq: number): SessionEntry => ({
			type: "message",
			id: `${id}-${seq}`,
			parentId: null,
			timestamp: new Date(BASE + seq * 1000).toISOString(),
			message: { role: "user", content: `entry ${seq} ${"lorem ipsum ".repeat(166)}`, timestamp: BASE + seq * 1000 },
		});
		const writes = async (id: string, entries: number) => {
			await store.create(
				header(id, BASE),
				Array.from({ length: entries }, (_, index) => user(id, index + 1)),
			);
			const seen: number[] = [];
			const indexed = await indexSessionHistory(store, id, {
				afterWrite: (written) => {
					seen.push(written);
				},
			});
			assert.equal(indexed.outcome, "complete");
			return seen;
		};
		// Entries of about 2,100 stored characters: 100 of them, about 210,000 characters, are read and written at once,
		// and 200, about 420,000, take two pages.
		assert.deepEqual(await writes("one-page", 100), [100]);
		const two = await writes("two-pages", 200);
		assert.equal(two.length, 2, `200 entries took ${two.length} writes: ${two.join(", ")}`);
		assert.equal(two[0]! + two[1]!, 200);
	});

	it("resumes where a stopped run left off, and its watermark only moves forward", async () => {
		const next = random(7);
		await store.create(header("long", BASE), randomSession(next, "long", 1_200, BASE));
		const seen: number[] = [];
		const controller = new AbortController();
		const first = await indexStoreHistory(store, {
			signal: controller.signal,
			afterWrite: async () => {
				seen.push((await coverageOf(store, "long"))!.indexedSeq);
				if (seen.length === 2) controller.abort(new Error("stop"));
			},
		});
		assert.equal(first.stopped, true);
		const stoppedAt = (await coverageOf(store, "long"))!.indexedSeq;
		assert.ok(stoppedAt > 0 && stoppedAt < 1_200, `the first run stopped part way, at ${stoppedAt}`);
		assert.equal(stoppedAt, first.addedEntries, "what the first run reported is what the index holds");
		const second = await indexStoreHistory(store, {
			afterWrite: async () => {
				seen.push((await coverageOf(store, "long"))!.indexedSeq);
			},
		});
		assert.equal(second.addedEntries, 1_200 - stoppedAt, "the second run indexed only the entries the first did not");
		assert.deepEqual(
			seen,
			[...seen].sort((a, b) => a - b),
			"each write moved the watermark forward",
		);
		assert.equal((await coverageOf(store, "long"))!.indexedSeq, 1_200);
		assert.equal((await indexStoreHistory(store)).sessions, 0, "a third run finds nothing to do");
		await assertSearchesMatchScans(["long"], ["needle", "gamma\\d+", "σοφίας"]);
	});

	it("indexes the sessions modified most recently first", async () => {
		const next = random(11);
		const modified = [3, 1, 4, 2];
		for (const [index, minute] of modified.entries()) {
			const at = BASE + minute * 60_000;
			await store.create(header(`s${index}`, BASE), [
				...randomSession(next, `s${index}`, 5, BASE),
				{
					type: "message",
					id: `s${index}-last`,
					parentId: null,
					timestamp: new Date(at).toISOString(),
					message: { role: "user", content: "latest", timestamp: at },
				},
			]);
		}
		const order: string[] = [];
		await indexStoreHistory(store, { onSession: (result) => order.push(result.sessionId) });
		assert.deepEqual(order, ["s2", "s0", "s3", "s1"]);
	});

	it("indexes the entries a session held when the pass started, and leaves entries appended meanwhile to the next pass", async () => {
		const next = random(13);
		await store.create(header("live", BASE), randomSession(next, "live", 600, BASE));
		let appended = 600;
		const result = await indexSessionHistory(store, "live", {
			afterWrite: async () => {
				if (appended >= 900) return;
				await store.append("live", randomSession(next, `live-${appended}`, 100, BASE + appended * 1000), {
					expectSeq: appended,
				});
				appended += 100;
			},
		});
		assert.equal(result.outcome, "complete");
		assert.equal(result.indexedSeq, 600);
		assert.equal((await coverageOf(store, "live"))!.indexedSeq, 600);
		assert.equal((await coverageOf(store, "live"))!.lastSeq, 900);
		const again = await indexSessionHistory(store, "live");
		assert.equal(again.outcome, "complete");
		assert.equal(again.indexedSeq, 900);
		await assertSearchesMatchScans(["live"], ["needle", "emoji🙂ok", "tool result bash"]);
	});

	it("starts again when the session is rewritten while it indexes, and keeps no text of the old version", async () => {
		const next = random(17);
		await store.create(header("rewritten", BASE), randomSession(next, "rewritten", 700, BASE));
		const replacement = Array.from({ length: 400 }, (_, index) => ({
			type: "message" as const,
			id: `new-${index}`,
			parentId: null,
			timestamp: new Date(BASE + index).toISOString(),
			message: {
				role: "user" as const,
				content: `replacement ${index} ${index % 7 === 0 ? "needle" : ""}`,
				timestamp: BASE,
			},
		}));
		let rewritten = false;
		const result = await indexSessionHistory(store, "rewritten", {
			afterWrite: async () => {
				if (rewritten) return;
				rewritten = true;
				await store.replace("rewritten", header("rewritten", BASE), replacement, { expectSeq: 700 });
			},
		});
		assert.equal(result.outcome, "complete");
		assert.equal((await coverageOf(store, "rewritten"))!.indexedSeq, 400);
		// "gamma" and "alpha" occur only in the old version: an index that kept its text would offer stale candidates,
		// which a search filters out, but must still answer exactly as a scan does.
		await assertSearchesMatchScans(["rewritten"], ["needle", "replacement 39\\b", "gamma", "alpha"]);
	});

	it("leaves no index behind for a session deleted while it indexes", async () => {
		const next = random(19);
		await store.create(header("doomed", BASE), randomSession(next, "doomed", 700, BASE));
		const result = await indexSessionHistory(store, "doomed", {
			afterWrite: async () => {
				await store.delete("doomed");
			},
		});
		assert.equal(result.outcome, "gone");
		assert.equal(await coverageOf(store, "doomed"), undefined);
		assert.deepEqual((await store.searchIndex!.backlog!(HISTORY_TEXT_FORMAT)).items, []);
	});

	it("keeps a fork's index right when the session it was forked from changes", async () => {
		const next = random(23);
		await store.create(header("parent", BASE), randomSession(next, "parent", 300, BASE));
		const head = await store.readEntrySizes!("parent", 1, 0);
		await store.createFork!(header("fork", BASE + 1), completeSessionForkStream("parent", head.epoch, 200), {
			store,
			sessionId: "parent",
			epoch: head.epoch,
			hashes: [],
			receipts: new Map(),
		});
		await store.append("fork", randomSession(next, "fork", 50, BASE + 10_000_000), { expectSeq: 200 });
		await indexStoreHistory(store);
		assert.equal((await coverageOf(store, "fork"))!.indexedSeq, 250);
		await store.replace("parent", header("parent", BASE), randomSession(next, "parent-v2", 20, BASE), {
			expectSeq: 300,
		});
		assert.equal((await coverageOf(store, "fork"))!.indexedSeq, 250, "the fork's own index stands");
		await assertSearchesMatchScans(["fork", "parent"], ["needle", "gamma\\d+", "STRASSE"]);
		await store.delete("parent");
		await assertSearchesMatchScans(["fork"], ["needle", "日本語", "x_y-z"]);
	});

	it("`atomic storage index` indexes a store another connection has open and reports its coverage", async () => {
		const next = random(29);
		await store.create(header("cli-a", BASE), randomSession(next, "cli-a", 300, BASE));
		await store.create(header("cli-b", BASE), randomSession(next, "cli-b", 20, BASE));
		await store.create(header("cli-one", BASE), randomSession(next, "cli-one", 1, BASE));
		const run = async (...args: string[]) => {
			const out: string[] = [];
			const errors: string[] = [];
			const code = await runStorageCommand(["index", ...args], {
				cwd: dir,
				agentDir: join(dir, "agent"),
				log: (line) => out.push(line),
				error: (line) => errors.push(line),
			});
			return { code, out, errors };
		};
		const storage = JSON.stringify({ path: join(dir, "sessions.sqlite") });
		const status = await run("status", "--storage", storage);
		assert.deepEqual(status.out, [
			"Search index: 0 of 3 sessions complete, 0 of 321 entries indexed (0%).",
			"Background indexing: not running. Run `atomic storage index` to index the rest now.",
		]);
		const first = await run("--storage", storage);
		assert.equal(first.code, 0);
		assert.deepEqual(first.errors, [
			"Indexing the sessions modified most recently first. Ctrl+C stops it; the next run goes on from there.",
		]);
		assert.deepEqual(first.out, [
			"Indexed 321 entries in 3 sessions.",
			"Search index: 3 of 3 sessions complete, 321 of 321 entries indexed (100%).",
		]);
		assert.equal((await coverageOf(store, "cli-a"))!.indexedSeq, 300);
		assert.equal((await coverageOf(store, "cli-one"))!.indexedSeq, 1, "a session of one entry is indexed too");
		const again = await run("--json", "--storage", storage);
		assert.deepEqual(JSON.parse(again.out.join("\n")), {
			index: true,
			indexedSessions: 0,
			indexedEntries: 0,
			stopped: false,
			failedSessions: [],
			coverage: { sessions: 3, completeSessions: 3, entries: 321, indexedEntries: 321, percent: 100 },
		});
		const statusJson = await run("status", "--json", "--storage", storage);
		assert.deepEqual(JSON.parse(statusJson.out.join("\n")), {
			index: true,
			sessions: 3,
			completeSessions: 3,
			entries: 321,
			indexedEntries: 321,
			percent: 100,
			backgroundIndexing: "idle",
		});
		const missing = await run("--storage", JSON.stringify({ path: join(dir, "none.sqlite") }));
		assert.equal(missing.code, 0);
		assert.deepEqual(missing.out, [`${join(dir, "none.sqlite")} does not exist yet, so there is nothing to index.`]);
		assert.equal((await run("extra")).code, 2, "a usage mistake");
	});

	it("indexes what this process writes, without a search or the catch-up", async () => {
		const next = random(31);
		const indexing = startHistoryIndexing(store)!;
		try {
			await store.create(header("written", BASE), randomSession(next, "written", 50, BASE));
			for (let appended = 50; appended < 250; appended += 50) {
				await store.append("written", randomSession(next, `written-${appended}`, 50, BASE + appended * 1000), {
					expectSeq: appended,
				});
			}
			// Only indexing what this process writes runs here: no search asks for the session, and no catch-up runs. A
			// bound this loose holds on a loaded runner too; how soon an entry is indexed is not what this checks.
			const started = performance.now();
			while ((await coverageOf(store, "written"))!.indexedSeq < 250) {
				assert.ok(performance.now() - started < 20_000, "the writes were indexed");
				await sleep(20);
			}
			await assertSearchesMatchScans(["written"], ["needle", "gamma\\d+", "STRASSE"]);
		} finally {
			await indexing.stop();
		}
	});

	it("gives every session it wrote a turn while one session grows as fast as it is indexed", async () => {
		const next = random(43);
		await store.create(header("busy", BASE), randomSession(next, "busy", 10, BASE));
		await store.create(header("child", BASE), randomSession(next, "child", 10, BASE));
		assert.equal((await indexSessionHistory(store, "busy")).outcome, "complete");
		// Each read of the busy session's entries finds one more saved meanwhile, as a parent session that many
		// subagents report to grows while it is indexed.
		let busySeq = 10;
		let growing = true;
		const busy: SessionStore = new Proxy(store, {
			get(target, key) {
				if (key === "readEntryRange")
					return async (...args: Parameters<SqlSessionStore["readEntryRange"]>) => {
						if (args[0] === "busy" && growing) {
							await target.append("busy", randomSession(next, `busy-${busySeq}`, 1, BASE + busySeq * 1000), {
								expectSeq: busySeq,
							});
							busySeq++;
						}
						return target.readEntryRange(...args);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(busy)!;
		try {
			await store.append("busy", randomSession(next, `busy-${busySeq}`, 1, BASE + busySeq * 1000), {
				expectSeq: busySeq,
			});
			busySeq++;
			await sleep(50);
			await store.append("child", randomSession(next, "child-11", 1, BASE + 11_000), { expectSeq: 10 });
			const started = performance.now();
			while ((await coverageOf(store, "child"))!.indexedSeq < 11) {
				assert.ok(performance.now() - started < 10_000, "the child session was indexed while the busy one grew");
				await sleep(20);
			}
			assert.ok((await coverageOf(store, "busy"))!.indexedSeq >= 11, "the busy session is indexed too");
		} finally {
			growing = false;
			await indexing.stop();
		}
	});

	it("gives the turns in the order the sessions were saved, so a session saved during each of its own turns never holds back one saved before it", async () => {
		const next = random(47);
		let busySeq = 10;
		let otherSeq = 10;
		let otherSaved = false;
		let growing = false;
		// During each turn of the busy session, the other session is saved once and then the busy session again, so when
		// that turn ends the other session was saved first and the busy one last.
		const busy: SessionStore = new Proxy(store, {
			get(target, key) {
				if (key === "readEntryRange")
					return async (...args: Parameters<SqlSessionStore["readEntryRange"]>) => {
						if (args[0] === "busy" && growing) {
							if (!otherSaved) {
								otherSaved = true;
								await target.append(
									"other",
									randomSession(next, `other-${otherSeq}`, 1, BASE + otherSeq * 1000),
									{
										expectSeq: otherSeq,
									},
								);
								otherSeq++;
							}
							await target.append("busy", randomSession(next, `busy-${busySeq}`, 1, BASE + busySeq * 1000), {
								expectSeq: busySeq,
							});
							busySeq++;
						}
						return target.readEntryRange(...args);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(busy)!;
		try {
			// Both sessions have their first turn before the busy one starts growing, so each later save waits its turn
			// among the sessions written since their last one.
			await store.create(header("busy", BASE), randomSession(next, "busy", 10, BASE));
			await store.create(header("other", BASE), randomSession(next, "other", 10, BASE));
			const started = performance.now();
			while (
				(await coverageOf(store, "busy"))!.indexedSeq < 10 ||
				(await coverageOf(store, "other"))!.indexedSeq < 10
			) {
				assert.ok(performance.now() - started < 10_000, "both sessions had their first turn");
				await sleep(20);
			}
			growing = true;
			await store.append("busy", randomSession(next, `busy-${busySeq}`, 1, BASE + busySeq * 1000), {
				expectSeq: busySeq,
			});
			busySeq++;
			const grew = performance.now();
			while (!otherSaved || (await coverageOf(store, "other"))!.indexedSeq < otherSeq) {
				assert.ok(
					performance.now() - grew < 10_000,
					"the other session, saved before the busy one each time, had its turn while the busy one kept growing",
				);
				await sleep(20);
			}
		} finally {
			growing = false;
			await indexing.stop();
		}
	});

	it("indexes a session for the first time while it is saved to every few milliseconds", async () => {
		const next = random(47);
		await store.create(header("chatty", BASE), randomSession(next, "chatty", 5, BASE));
		let saved = 5;
		let saving = true;
		// Saves a few milliseconds apart, as a busy session's are, each landing while the indexer reads and renders.
		const saves = (async () => {
			while (saving) {
				await store.append("chatty", randomSession(next, `chatty-${saved}`, 1, BASE + saved * 1000), {
					expectSeq: saved,
				});
				saved++;
				await sleep(3);
			}
		})();
		const slowReads: SessionStore = new Proxy(store, {
			get(target, key) {
				if (key === "readEntryRange")
					return async (...args: Parameters<SqlSessionStore["readEntryRange"]>) => {
						const page = await target.readEntryRange(...args);
						await sleep(20);
						return page;
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(slowReads)!;
		try {
			const started = performance.now();
			while (((await coverageOf(store, "chatty"))?.indexedSeq ?? 0) < 5) {
				assert.ok(
					performance.now() - started < 10_000,
					"the session got its first index write while it was saved to",
				);
				await sleep(20);
			}
		} finally {
			saving = false;
			await saves;
			await indexing.stop();
		}
	});

	it("indexes every session up to its end as of the listing, and leaves entries saved meanwhile for later", async () => {
		const next = random(53);
		await store.create(header("growing", BASE), randomSession(next, "growing", 100, BASE));
		// Modified later, so it is indexed first: the session that grows gets entries after the listing and before its
		// turn.
		await store.create(header("still", BASE), randomSession(next, "still", 50, BASE + 10_000_000));
		let saved = 100;
		const appending: SessionStore = new Proxy(store, {
			get(target, key) {
				if (key === "readEntryRange")
					return async (...args: Parameters<SqlSessionStore["readEntryRange"]>) => {
						if (args[0] === "still" && saved < 400) {
							await target.append("growing", randomSession(next, `growing-${saved}`, 100, BASE + saved * 1000), {
								expectSeq: saved,
							});
							saved += 100;
						}
						return target.readEntryRange(...args);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const result = await indexStoreHistory(appending);
		assert.equal(result.stopped, false);
		assert.equal(result.sessions, 2);
		assert.equal((await coverageOf(store, "growing"))!.indexedSeq, 100, "indexed to its end as of the listing");
		assert.ok((await coverageOf(store, "growing"))!.lastSeq > 100, "entries were saved meanwhile");
		assert.equal((await coverageOf(store, "still"))!.indexedSeq, 50);
	});

	it(
		"indexes a session far behind in turns while other sessions save, without the catch-up",
		async () => {
			// Short entries, so the test measures turns rather than how fast a slow runner renders long output.
			const short = (id: string, count: number, from: number): SessionEntry[] =>
				Array.from({ length: count }, (_, index) => ({
					type: "message",
					id: `${id}-${from + index}`,
					parentId: null,
					timestamp: new Date(BASE + (from + index) * 1000).toISOString(),
					message: {
						role: "user",
						content: `${id} entry ${from + index}`,
						timestamp: BASE + (from + index) * 1000,
					},
				}));
			await store.create(header("far", BASE), short("far", 6_000, 1));
			await store.create(header("near", BASE), short("near", 10, 1));
			// The order in which the indexing writes to sessions, one element per run of writes to one session: a turn.
			const turns: string[] = [];
			const index = store.searchIndex!;
			const recording: SessionStore = new Proxy(store, {
				get(target, key) {
					if (key === "searchIndex")
						return new Proxy(index, {
							get(inner, name) {
								if (name === "extend")
									return (...args: Parameters<SessionSearchIndex["extend"]>) => {
										if (args[4].length > 0 && turns.at(-1) !== args[0]) turns.push(args[0]);
										return inner.extend(...args);
									};
								const value = Reflect.get(inner, name, inner);
								return typeof value === "function" ? value.bind(inner) : value;
							},
						});
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			// Only what this process saves: no catch-up of older sessions runs.
			const indexing = startHistoryIndexing(recording)!;
			try {
				await store.append("far", short("far", 1, 6_001), { expectSeq: 6_000 });
				let near = 10;
				const started = performance.now();
				while ((await coverageOf(store, "far"))!.indexedSeq < 6_001) {
					assert.ok(performance.now() - started < FAR_BEHIND_WAIT_MS, "the session far behind was indexed");
					await store.append("near", short("near", 1, near + 1), { expectSeq: near });
					near++;
					await sleep(50);
				}
			} finally {
				await indexing.stop();
			}
			// 6,001 entries take two turns of 4,096; the session that saved meanwhile has its turn between them.
			assert.deepEqual(turns.slice(0, 3), ["far", "near", "far"], turns.join(" "));
		},
		FAR_BEHIND_TEST_MS,
	);

	it("finds the entries of a session that has no index yet, by reading them", async () => {
		await store.create(header("unindexed", BASE), [
			{
				type: "message",
				id: "unindexed-1",
				parentId: null,
				timestamp: new Date(BASE).toISOString(),
				message: { role: "user", content: "a first question about zephyr", timestamp: BASE },
			},
			{
				type: "message",
				id: "unindexed-2",
				parentId: null,
				timestamp: new Date(BASE + 1000).toISOString(),
				message: { role: "user", content: "a second question", timestamp: BASE + 1000 },
			},
		]);
		assert.equal((await coverageOf(store, "unindexed"))!.indexedSeq, 0, "nothing indexed it yet");
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store, budget: WIDE_BUDGET });
		const output = (await router.search?.("history://sessions/unindexed", search("zephyr"))) ?? "";
		assert.match(output, /history:\/\/sessions\/unindexed:1: .*a first question about zephyr/);
	});

	it("gives each new session its first turn ahead of a session far behind, and the far one every other turn", async () => {
		const short = (id: string, count: number, from: number): SessionEntry[] =>
			Array.from({ length: count }, (_, index) => ({
				type: "message",
				id: `${id}-${from + index}`,
				parentId: null,
				timestamp: new Date(BASE + (from + index) * 1000).toISOString(),
				message: { role: "user", content: `${id} entry ${from + index}`, timestamp: BASE + (from + index) * 1000 },
			}));
		await store.create(header("far", BASE), short("far", 10_000, 1));
		// The order in which the indexing writes to sessions, one element per run of writes to one session: a turn.
		const turns: string[] = [];
		const index = store.searchIndex!;
		const recording: SessionStore = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex")
					return new Proxy(index, {
						get(inner, name) {
							if (name === "extend")
								return (...args: Parameters<SessionSearchIndex["extend"]>) => {
									if (turns.at(-1) !== args[0]) turns.push(args[0]);
									return inner.extend(...args);
								};
							const value = Reflect.get(inner, name, inner);
							return typeof value === "function" ? value.bind(inner) : value;
						},
					});
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(recording)!;
		const fresh = Array.from({ length: 6 }, (_, number) => `new${number + 1}`);
		try {
			// The session far behind saves once, then a burst of new sessions starts, before the indexing's first turn.
			await store.append("far", short("far", 1, 10_001), { expectSeq: 10_000 });
			for (const id of fresh) await store.create(header(id, BASE), short(id, 3, 1));
			const started = performance.now();
			while (
				(await coverageOf(store, "far"))!.indexedSeq < 10_001 ||
				(await Promise.all(fresh.map((id) => coverageOf(store, id)))).some((coverage) => coverage!.indexedSeq < 3)
			) {
				assert.ok(performance.now() - started < 60_000, "every session was indexed");
				await sleep(20);
			}
		} finally {
			await indexing.stop();
		}
		// Ten thousand and one entries take three turns of 4,096 (turns of one session in a row show as one). A new
		// session goes first, at most every other turn: the session far behind advances every second turn while it
		// waits, and every new session has its first turn within twice as many turns as there are new ones.
		const farTurns = turns.flatMap((id, at) => (id === "far" ? [at] : []));
		for (let at = 1; at < farTurns.length; at++)
			assert.ok(farTurns[at]! - farTurns[at - 1]! <= 2, `the far session waited too long: ${turns.join(" ")}`);
		for (const id of fresh)
			assert.ok(turns.indexOf(id) <= 2 * fresh.length, `${id} waited too long: ${turns.join(" ")}`);
	});

	it("forgets the earliest of more than 1,024 sessions that had turns, so its next turn comes ahead as a new session's", async () => {
		// A store in memory, whose writes don't wait for the disk: 1,025 sessions each take a turn here, and each turn's
		// write, with the rest after it in proportion, stays short on a runner whose disk flushes slowly.
		const memory = await openNodeSqliteDatabase(":memory:");
		const store = await SqlSessionStore.open(memory);
		const entries = (id: string, from: number, count: number): SessionEntry[] =>
			Array.from({ length: count }, (_, index) => ({
				type: "message",
				id: `${id}-${from + index}`,
				parentId: null,
				timestamp: new Date(BASE + (from + index) * 1000).toISOString(),
				message: { role: "user", content: `${id} entry ${from + index}`, timestamp: BASE + (from + index) * 1000 },
			}));
		const turns: string[] = [];
		const index = store.searchIndex!;
		// Set, the next turn of its session waits in `extend` until `release` runs.
		let holding:
			| { readonly session: string; readonly reached: () => void; readonly released: Promise<void> }
			| undefined;
		const recording: SessionStore = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex")
					return new Proxy(index, {
						get(inner, name) {
							if (name === "extend")
								return async (...args: Parameters<SessionSearchIndex["extend"]>) => {
									if (turns.at(-1) !== args[0]) turns.push(args[0]);
									const held = holding;
									if (held?.session === args[0]) {
										holding = undefined;
										held.reached();
										await held.released;
									}
									return inner.extend(...args);
								};
							const value = Reflect.get(inner, name, inner);
							return typeof value === "function" ? value.bind(inner) : value;
						},
					});
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexedTo = async (id: string, seq: number) => {
			const started = performance.now();
			while ((await coverageOf(store, id))?.indexedSeq !== seq) {
				assert.ok(performance.now() - started < 90_000, `${id} was indexed to entry ${seq}`);
				await sleep(10);
			}
		};
		const indexing = startHistoryIndexing(recording)!;
		let release: (() => void) | undefined;
		try {
			// "earliest" has its turn, then 1,024 more sessions have theirs, so it is the one forgotten.
			await store.create(header("earliest", BASE), entries("earliest", 1, 2));
			await indexedTo("earliest", 2);
			const later = Array.from({ length: 1_024 }, (_, number) => `later${number}`);
			for (const id of later) await store.create(header(id, BASE), entries(id, 1, 2));
			await indexedTo(later.at(-1)!, 2);
			// A turn of a session it remembers, so the next turn may go to a session's first.
			await store.append(later.at(-1)!, entries(later.at(-1)!, 3, 1), { expectSeq: 2 });
			await indexedTo(later.at(-1)!, 3);
			turns.length = 0;
			// Another turn of it, held while a remembered session saves and then the forgotten one, so both wait for the
			// same turns however slowly a loaded runner saves.
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			const reached = new Promise<void>((resolve) => {
				holding = { session: later.at(-1)!, reached: resolve, released };
			});
			await store.append(later.at(-1)!, entries(later.at(-1)!, 4, 1), { expectSeq: 3 });
			await reached;
			await store.append(later[0]!, entries(later[0]!, 3, 1), { expectSeq: 2 });
			await store.append("earliest", entries("earliest", 3, 1), { expectSeq: 2 });
			release!();
			await indexedTo(later.at(-1)!, 4);
			await indexedTo(later[0]!, 3);
			await indexedTo("earliest", 3);
		} finally {
			release?.();
			await indexing.stop();
			await store.close();
			await memory.close();
		}
		assert.deepEqual(turns, ["later1023", "earliest", "later0"]);
	}, 150_000);

	it("indexes sessions of one entry, as it saves them and in the catch-up, so a search answers from the index", async () => {
		const solo = (id: string, content: string): SessionEntry[] => [
			{
				type: "message",
				id: `${id}-e1`,
				parentId: null,
				timestamp: new Date(BASE).toISOString(),
				message: { role: "user", content, timestamp: BASE },
			},
		];
		await store.create(header("solo-older", BASE), solo("solo-older", "an older question about zephyr"));
		const indexing = startHistoryIndexing(store, { backfill: true, backOffWhenBusy: false })!;
		try {
			await store.create(header("solo-saved", BASE), solo("solo-saved", "a new question about zephyr"));
			const started = performance.now();
			for (const id of ["solo-saved", "solo-older"])
				while ((await coverageOf(store, id))!.indexedSeq < 1) {
					assert.ok(performance.now() - started < 30_000, `${id} was indexed`);
					await sleep(50);
				}
		} finally {
			await indexing.stop();
		}
		// A search for text neither session holds reads no entry of either: the index rules them out.
		let reads = 0;
		const counted = new Proxy(store, {
			get(target, key) {
				if (key === "readEntryRange")
					return (...args: Parameters<SqlSessionStore["readEntryRange"]>) => {
						reads++;
						return target.readEntryRange(...args);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => counted, budget: WIDE_BUDGET });
		for (const id of ["solo-saved", "solo-older"]) {
			const output = (await router.search?.(`history://sessions/${id}`, search("absent-literal-xyz"))) ?? "";
			assert.doesNotMatch(output, /:1: /, `${id} has no match`);
		}
		assert.equal(reads, 0, "no entry was read");
		const output = (await router.search?.("history://sessions/solo-older", search("zephyr"))) ?? "";
		assert.match(output, /history:\/\/sessions\/solo-older:1: .*an older question about zephyr/);
	});

	it("catches up older sessions in the background in one process at a time, newest first", async () => {
		const next = random(37);
		for (const [index, minute] of [20, 50, 10].entries()) {
			const at = BASE + minute * 60_000;
			await store.create(header(`old${index}`, BASE), [
				...randomSession(next, `old${index}`, 300, BASE),
				{
					type: "message",
					id: `old${index}-last`,
					parentId: null,
					timestamp: new Date(at).toISOString(),
					message: { role: "user", content: "latest", timestamp: at },
				},
			]);
		}
		// Two processes' connections to one store: the lease in the database lets only one catch it up.
		const otherDatabase = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const other = await SqlSessionStore.open(otherDatabase);
		const order = new Map<SessionStore, string[]>();
		const recording = (target: SessionStore): SessionStore => {
			const index = target.searchIndex!;
			const seen: string[] = [];
			const wrapped = new Proxy(target, {
				get(base, key) {
					if (key === "searchIndex")
						return new Proxy(index, {
							get(inner, name) {
								if (name === "extend")
									return (sessionId: string, ...rest: unknown[]) => {
										if (seen.at(-1) !== sessionId) seen.push(sessionId);
										return (inner.extend as (...args: unknown[]) => Promise<boolean>)(sessionId, ...rest);
									};
								const value = Reflect.get(inner, name, inner);
								return typeof value === "function" ? value.bind(inner) : value;
							},
						});
					const value = Reflect.get(base, key, base);
					return typeof value === "function" ? value.bind(base) : value;
				},
			});
			order.set(wrapped, seen);
			return wrapped;
		};
		const first = startHistoryIndexing(recording(store), { backfill: true, backOffWhenBusy: false })!;
		const second = startHistoryIndexing(recording(other), { backfill: true, backOffWhenBusy: false })!;
		try {
			const started = performance.now();
			let sawRunning = false;
			while ((await store.searchIndex!.backlog!(HISTORY_TEXT_FORMAT)).items.length > 0) {
				assert.ok(performance.now() - started < 30_000, "the catch-up finished");
				sawRunning ||= (await historyBackfillState(store)) === "running";
				await sleep(50);
			}
			const runs = [...order.values()].filter((seen) => seen.length > 0);
			assert.deepEqual(runs, [["old1", "old0", "old2"]], "one process indexed the sessions, newest first");
			assert.ok(sawRunning, "the status showed the catch-up while it ran");
			while ((await historyBackfillState(store)) !== "idle") {
				assert.ok(performance.now() - started < 30_000, "the finished catch-up gave up its lease");
				await sleep(20);
			}
			await assertSearchesMatchScans(["old0", "old1", "old2"], ["needle", "latest"]);
		} finally {
			await Promise.all([first.stop(), second.stop()]);
			await other.close();
			await otherDatabase.close();
		}
	});

	it("shows the catch-up as paused while its session keeps saving, and not once the saves stop", async () => {
		const next = random(103);
		await store.create(header("older", BASE), randomSession(next, "older", 2_000, BASE));
		await store.create(header("active", BASE), randomSession(next, "active", 2, BASE));
		const indexing = startHistoryIndexing(store, { backfill: true, backOffWhenBusy: false })!;
		try {
			let written = 2;
			const started = performance.now();
			// A save every 50 ms: the catch-up, which takes the lease after 5 s, waits for a second without saves. Saves
			// this close together leave no second without one even when a loaded runner makes a save slow.
			while ((await historyBackfillState(store)) !== "paused") {
				assert.ok(performance.now() - started < 30_000, "the status showed the catch-up paused");
				await store.append("active", randomSession(next, `active-${written}`, 1, BASE + written * 1000), {
					expectSeq: written,
				});
				written++;
				await sleep(50);
			}
			assert.equal((await coverageOf(store, "older"))!.indexedSeq, 0, "nothing of the older session while saving");
			const quiet = performance.now();
			while ((await historyBackfillState(store)) === "paused") {
				assert.ok(performance.now() - quiet < 10_000, "the catch-up went on once the saves stopped");
				await sleep(100);
			}
		} finally {
			await indexing.stop();
		}
	});

	it("keeps the new holder's pause record when an old holder's late write arrives", async () => {
		const index = store.searchIndex!;
		assert.equal(await index.claimBackfill!("old", 60_000), true);
		// The old holder's lease runs out, and another process takes it.
		await database.run("UPDATE session_search_lease SET expires_at = 0 WHERE name = 'backfill'");
		assert.equal(await index.claimBackfill!("new", 60_000), true);
		await index.markBackfillPaused!("new", true, 60_000);
		assert.equal(await index.backfillPaused!(), true);
		// The old holder's writes, delayed until now.
		await index.markBackfillPaused!("old", true, 60_000);
		assert.equal(await index.backfillPaused!(), true, "the new holder's pause stands");
		await index.markBackfillPaused!("old", false, 60_000);
		assert.equal(await index.backfillPaused!(), true, "the old holder can't clear it either");
		await index.markBackfillPaused!("new", false, 60_000);
		assert.equal(await index.backfillPaused!(), false);
	});

	it("stops indexing and gives up the catch-up lease when its store closes", async () => {
		const next = random(43);
		await store.create(header("closing", BASE), randomSession(next, "closing", 3_000, BASE));
		const otherDatabase = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const other = await SqlSessionStore.open(otherDatabase);
		try {
			startHistoryIndexing(other, { backfill: true, backOffWhenBusy: false });
			const started = performance.now();
			while ((await historyBackfillState(store)) !== "running") {
				assert.ok(performance.now() - started < 30_000, "the catch-up started");
				await sleep(20);
			}
			await other.close();
			assert.equal(await historyBackfillState(store), "idle", "closing the store gave up the lease");
			const stoppedAt = (await coverageOf(store, "closing"))!.indexedSeq;
			assert.ok(stoppedAt < 3_000, `the catch-up was stopped part way, at ${stoppedAt}`);
			await sleep(1_500);
			assert.equal(
				(await coverageOf(store, "closing"))!.indexedSeq,
				stoppedAt,
				"nothing was indexed after the close",
			);
		} finally {
			await otherDatabase.close();
		}
	});

	it("writes nothing more once another process has taken the catch-up lease", async () => {
		const next = random(47);
		await store.create(header("taken", BASE), randomSession(next, "taken", 1_000, BASE));
		const otherDatabase = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const other = await SqlSessionStore.open(otherDatabase);
		let reached!: () => void;
		let release!: () => void;
		const atRead = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let held = false;
		// The catch-up's first page read waits, as a slow disk or a paused process would make it.
		const slow = new Proxy(other, {
			get(target, key) {
				if (key === "readEntryRange")
					return async (...args: Parameters<NonNullable<SessionStore["readEntryRange"]>>) => {
						if (!held) {
							held = true;
							reached();
							await gate;
						}
						return target.readEntryRange(...args);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(slow, { backfill: true, backOffWhenBusy: false })!;
		try {
			await atRead;
			assert.equal(await historyBackfillState(store), "running");
			// Another process takes the lease, as it may once the holder has not renewed it in time.
			await database.run("UPDATE session_search_lease SET holder = 'another', expires_at = expires_at + 600000");
			release();
			const started = performance.now();
			// The holder's writes are refused in their own transactions, and it stops looking for more work.
			await sleep(1_500);
			assert.equal(
				(await coverageOf(store, "taken"))!.indexedSeq,
				0,
				"nothing was written after the lease was taken",
			);
			assert.equal(
				(await database.get<{ holder: string }>("SELECT holder FROM session_search_lease"))?.holder,
				"another",
				"the old holder did not take the lease back",
			);
			assert.ok(performance.now() - started < 5_000);
		} finally {
			release();
			await indexing.stop();
			await other.close();
			await otherDatabase.close();
		}
	});

	it("renews only a live lease of its own, so a late renewal never brings a released lease back", async () => {
		const index = store.searchIndex!;
		assert.equal(await index.renewBackfill!("a", 60_000), false, "no lease to renew");
		assert.equal(await index.claimBackfill!("a", 60_000), true);
		assert.equal(await index.renewBackfill!("b", 60_000), false, "another holder's lease");
		assert.equal(await index.renewBackfill!("a", 60_000), true);
		await index.releaseBackfill!("a");
		assert.equal(await index.renewBackfill!("a", 60_000), false, "a released lease");
		assert.equal(await index.backfillLeased!(), false);
		assert.equal(await index.claimBackfill!("b", 1), true);
		await sleep(20);
		assert.equal(await index.renewBackfill!("b", 60_000), false, "a lease that ran out");
		assert.equal(await index.claimBackfill!("a", 60_000), true, "a lease that ran out can be taken");
	});

	it("waits for a renewal in flight before it gives the lease up as its store closes", async () => {
		const next = random(53);
		await store.create(header("renewing", BASE), randomSession(next, "renewing", 600, BASE));
		const otherDatabase = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const other = await SqlSessionStore.open(otherDatabase);
		let reached!: () => void;
		let release!: () => void;
		const atRenewal = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const index = other.searchIndex!;
		// Every write is refused, so the catch-up checks its lease at once; that renewal is slow to answer.
		const slowRenewal = new Proxy(other, {
			get(target, key) {
				if (key === "searchIndex")
					return new Proxy(index, {
						get(inner, name) {
							if (name === "extend") return async () => false;
							if (name === "renewBackfill")
								return async (holder: string, ttlMs: number) => {
									reached();
									await gate;
									return inner.renewBackfill(holder, ttlMs);
								};
							const value = Reflect.get(inner, name, inner);
							return typeof value === "function" ? value.bind(inner) : value;
						},
					});
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		startHistoryIndexing(slowRenewal, { backfill: true, backOffWhenBusy: false });
		try {
			await atRenewal;
			let closed = false;
			const closing = other.close().then(() => {
				closed = true;
			});
			await sleep(200);
			assert.equal(closed, false, "the close waits for the renewal in flight");
			release();
			await closing;
			assert.equal(await historyBackfillState(store), "idle", "the close gave the lease up after the renewal");
			await sleep(500);
			assert.equal(await historyBackfillState(store), "idle", "no late renewal brought it back");
		} finally {
			release();
			await otherDatabase.close();
		}
	});

	it("closes the store even when a write watcher fails, and tells every other watcher", async () => {
		const index = store.searchIndex!;
		const told: string[] = [];
		index.watchWrites!({
			written: () => {},
			closing: () => {
				told.push("first");
				throw new Error("a watcher that fails");
			},
		});
		index.watchWrites!({
			written: () => {},
			closing: async () => {
				told.push("second");
			},
		});
		await store.close();
		assert.deepEqual(told, ["first", "second"]);
		await assert.rejects(store.readHeader("anything"), /closed/i);
		assert.equal(
			index.watchWrites!({ written: () => assert.fail("no watcher is added after the close") }) instanceof Function,
			true,
		);
		store = await SqlSessionStore.open(database);
	});

	it("reports a failing store once, leaves nothing unhandled, and still closes, whichever call fails", async () => {
		type Call =
			| "watchWrites"
			| "claimBackfill"
			| "renewBackfill"
			| "releaseBackfill"
			| "backlog"
			| "coverage"
			| "extend"
			| "readEntryRange";
		const calls: readonly Call[] = [
			"watchWrites",
			"claimBackfill",
			"renewBackfill",
			"releaseBackfill",
			"backlog",
			"coverage",
			"extend",
			"readEntryRange",
		];
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const cases = calls.flatMap((call) => (["throws", "rejects"] as const).map((how) => ({ call, how })));
			const results = await Promise.all(
				cases.map(async ({ call, how }) => {
					const file = join(dir, `fault-${call}-${how}.sqlite`);
					const setupDatabase = await openNodeSqliteDatabase(file);
					const setup = await SqlSessionStore.open(setupDatabase);
					const next = random(call.length * 7 + how.length);
					for (const id of ["f1", "f2"]) await setup.create(header(id, BASE), randomSession(next, id, 60, BASE));
					const faultDatabase = await openNodeSqliteDatabase(file);
					const faulty = await SqlSessionStore.open(faultDatabase);
					const fail = (): never => {
						throw new Error(`the store failed its ${call}`);
					};
					const failing = (original: (...args: never[]) => unknown) =>
						how === "throws"
							? () => fail()
							: call === "watchWrites"
								? // A watch that the store accepted but whose end fails.
									(...args: never[]) => {
										original(...args);
										return () => fail();
									}
								: async () => fail();
					const index = faulty.searchIndex!;
					const faultyIndex = new Proxy(index, {
						get(inner, name) {
							const value = Reflect.get(inner, name, inner);
							const bound = typeof value === "function" ? value.bind(inner) : value;
							if (name === call) return failing(bound);
							// Writes refused, so the catch-up checks its lease at once and the renewal runs.
							if (call === "renewBackfill" && name === "extend") return async () => false;
							return bound;
						},
					});
					const store = new Proxy(faulty, {
						get(target, key) {
							if (key === "searchIndex") return faultyIndex;
							const value = Reflect.get(target, key, target);
							const bound = typeof value === "function" ? value.bind(target) : value;
							return key === call ? failing(bound) : bound;
						},
					});
					const errors: string[] = [];
					startHistoryIndexing(store, {
						backfill: true,
						backOffWhenBusy: false,
						onError: (error) => errors.push(error.message),
					});
					// A write, so the indexing of written sessions runs too.
					await faulty.append("f1", randomSession(next, "f1-more", 3, BASE + 100_000), { expectSeq: 60 });
					// Until the failing call has run and failed, however slow the machine. Ending the watch fails only as the store
					// closes, and a release may too: those are given the catch-up's start and first pass.
					const atClose = call === "releaseBackfill" || (call === "watchWrites" && how === "rejects");
					const waiting = performance.now();
					while (!atClose && errors.length === 0 && performance.now() - waiting < 30_000) await sleep(100);
					if (atClose) await sleep(7_000);
					const closedIn = performance.now();
					await faulty.close();
					const closeMs = performance.now() - closedIn;
					const lease = await setupDatabase
						.get<{ left: number }>(
							"SELECT expires_at - CAST(round((julianday('now') - 2440587.5) * 86400000) AS INTEGER) AS left FROM session_search_lease WHERE name = 'backfill'",
						)
						.catch(() => undefined);
					await faultDatabase.close();
					await setup.close();
					await setupDatabase.close();
					return { call, how, errors, closeMs, leaseLeftMs: lease?.left };
				}),
			);
			await sleep(100);
			assert.deepEqual(unhandled, [], "no failure was left unhandled");
			for (const { call, how, errors, closeMs, leaseLeftMs } of results) {
				const label = `${call} ${how}`;
				assert.ok(closeMs < 5_000, `${label}: the store closed in ${closeMs} ms`);
				assert.ok(
					leaseLeftMs === undefined || leaseLeftMs <= 60_000,
					`${label}: the lease is gone or runs out within a minute (${leaseLeftMs} ms left)`,
				);
				assert.ok(errors.length >= 1, `${label}: the failure was reported`);
				assert.equal(
					new Set(errors).size,
					errors.length,
					`${label}: each failure was reported once: ${errors.join(" | ")}`,
				);
				for (const message of errors)
					assert.match(message, /^History search indexing could not [a-z' -]+: the store failed its \w+$/, label);
			}
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	}, 120_000);

	it("stops once, even when ending its watch reports that the store already closed", async () => {
		const index = store.searchIndex!;
		let unwatched = 0;
		const watching = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex")
					return new Proxy(index, {
						get(inner, name) {
							if (name === "watchWrites")
								return (watcher: SessionSearchWriteWatcher) => {
									const stopWatching = inner.watchWrites(watcher);
									return () => {
										unwatched++;
										stopWatching();
										throw new StoreClosedError(target.descriptor);
									};
								};
							const value = Reflect.get(inner, name, inner);
							return typeof value === "function" ? value.bind(inner) : value;
						},
					});
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(watching, { backfill: true, backOffWhenBusy: false })!;
		const first = indexing.stop();
		assert.equal(indexing.stop(), first, "a second stop returns the first one's promise");
		await first;
		assert.equal(unwatched, 1, "the watch ended once");
	});

	it("stops when giving up the lease finds the store closed", async () => {
		const next = random(61);
		await store.create(header("released", BASE), randomSession(next, "released", 40, BASE));
		const index = store.searchIndex!;
		let releases = 0;
		const closedOnRelease = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex")
					return new Proxy(index, {
						get(inner, name) {
							if (name === "releaseBackfill")
								return async () => {
									releases++;
									throw new StoreClosedError(target.descriptor);
								};
							const value = Reflect.get(inner, name, inner);
							return typeof value === "function" ? value.bind(inner) : value;
						},
					});
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(closedOnRelease, { backfill: true, backOffWhenBusy: false })!;
		try {
			const started = performance.now();
			while (releases === 0) {
				assert.ok(performance.now() - started < 30_000, "the pass ended and gave up its lease");
				await sleep(50);
			}
			await sleep(200);
			// A stopped indexing no longer follows writes.
			await store.create(header("after", BASE), randomSession(next, "after", 40, BASE));
			await sleep(1_000);
			assert.equal((await coverageOf(store, "after"))!.indexedSeq, 0, "the indexing stopped");
		} finally {
			await indexing.stop();
		}
	});

	it("waits while its own session saves entries, and catches up once it is quiet", async () => {
		const next = random(59);
		await store.create(header("older", BASE), randomSession(next, "older", 2_000, BASE));
		await store.create(header("active", BASE), randomSession(next, "active", 2, BASE));
		const indexing = startHistoryIndexing(store, { backfill: true, backOffWhenBusy: false })!;
		try {
			let written = 2;
			const started = performance.now();
			// A save every 50 ms for 8 s: the catch-up, which starts after 5 s, waits for a second without saves. Saves
			// this close together leave no second without one even when a loaded runner makes a save slow.
			while (performance.now() - started < 8_000) {
				await store.append("active", randomSession(next, `active-${written}`, 1, BASE + written * 1000), {
					expectSeq: written,
				});
				written++;
				await sleep(50);
			}
			assert.equal((await coverageOf(store, "older"))!.indexedSeq, 0, "nothing of the older session while saving");
			// What the saving session wrote is indexed meanwhile, its last save within a moment.
			const saved = performance.now();
			while ((await coverageOf(store, "active"))!.indexedSeq < written) {
				assert.ok(performance.now() - saved < 20_000, "the saving session stays indexed");
				await sleep(20);
			}
			const quiet = performance.now();
			while ((await coverageOf(store, "older"))!.indexedSeq < 2_000) {
				assert.ok(performance.now() - quiet < 60_000, "the catch-up went on once the saves stopped");
				await sleep(100);
			}
		} finally {
			await indexing.stop();
		}
	}, 120_000);

	it("keeps each index write short: a bounded share of text and of merge steps per transaction", async () => {
		const next = random(67);
		const log = Array.from({ length: 30_000 }, (_, i) => `[build] module ${i % 50}: compiled in ${i % 97} ms`).join(
			"\n",
		);
		assert.ok(log.length > 1_000_000);
		await store.create(header("long-log", BASE), [
			...randomSession(next, "long-log", 200, BASE),
			{
				type: "message",
				id: "long-log-big",
				parentId: null,
				timestamp: new Date(BASE).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "c",
					toolName: "bash",
					content: [{ type: "text", text: log }],
					isError: false,
					timestamp: BASE,
				},
			} as SessionEntry,
		]);
		// Each statement of a transaction through `run`, so its merge steps and inserted text can be counted.
		const transactions: { merges: number; chars: number }[] = [];
		const counted = new Proxy(database, {
			get(target, key) {
				if (key === "transaction")
					return <T>(
						body: (tx: SqliteExecutor) => Promise<T>,
						options?: Parameters<SqliteDatabase["transaction"]>[1],
					) =>
						target.transaction((tx) => {
							const seen = { merges: 0, chars: 0 };
							transactions.push(seen);
							const run = (sql: string, ...params: readonly SqliteValue[]) => {
								if (sql.includes("'merge'")) seen.merges++;
								else if (sql.includes("session_search_fts (rowid, body)"))
									seen.chars += String(params[params.length - 1]).length;
								return tx.run(sql, ...params);
							};
							return body(
								new Proxy(tx, { get: (inner, name) => (name === "run" ? run : Reflect.get(inner, name)) }),
							);
						}, options);
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const countedStore = await SqlSessionStore.open(counted);
		try {
			assert.equal((await indexSessionHistory(countedStore, "long-log")).outcome, "complete");
		} finally {
			await countedStore.close();
		}
		const writes = transactions.filter((seen) => seen.chars > 0);
		assert.ok(writes.length > 0);
		assert.ok(Math.max(...transactions.map((seen) => seen.merges)) <= 16, "at most 16 merge steps per transaction");
		assert.ok(
			Math.max(...writes.map((seen) => seen.chars)) <= 262_144 + 512,
			`at most 262,144 characters per transaction, and a part of a long entry no longer: ${Math.max(...writes.map((seen) => seen.chars))}`,
		);
		await assertSearchesMatchScans(["long-log"], ["module 49: compiled in 96 ms", "needle"]);
	});

	/** A user message `text` at `at`, the last entry of a session, which sets when the session was last modified. */
	function lastEntry(id: string, text: string, at: number): SessionEntry {
		return {
			type: "message",
			id,
			parentId: null,
			timestamp: new Date(at).toISOString(),
			message: { role: "user", content: text, timestamp: at },
		};
	}

	it("indexes first a session a search scanned many unindexed entries of, and the search says so", async () => {
		const next = random(61);
		await store.create(header("older", BASE), [
			...randomSession(next, "older", 600, BASE),
			lastEntry("older-last", "latest", BASE + 50 * 60_000),
		]);
		await store.create(header("asked", BASE), [
			...randomSession(next, "asked", 600, BASE),
			lastEntry("asked-last", "the asked needle", BASE + 10 * 60_000),
		]);
		// The sessions the index writes, in the order it writes them.
		const writes: string[] = [];
		const index = store.searchIndex!;
		const recording: SessionSearchIndex = new Proxy(index, {
			get(target, key) {
				if (key === "extend")
					return (sessionId: string, ...rest: unknown[]) => {
						writes.push(sessionId);
						return (target.extend as (...args: unknown[]) => Promise<boolean>)(sessionId, ...rest);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const recorded = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex") return recording;
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(recorded, { backfill: true, backOffWhenBusy: false })!;
		try {
			const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => recorded, budget: WIDE_BUDGET });
			const output = (await router.search?.("history://sessions/asked", search("asked needle"))) ?? "";
			assert.match(output, /history:\/\/sessions\/asked:601: the asked needle/);
			assert.match(
				output,
				/:0: \[this search scanned 601 entries that the search index doesn't cover yet; this session is being indexed now, so the same search will be faster in a minute or two\]/,
			);
			const started = performance.now();
			while ((await coverageOf(store, "asked"))!.indexedSeq < 601 || !writes.includes("older")) {
				assert.ok(performance.now() - started < 30_000, "the catch-up indexed both sessions");
				await sleep(20);
			}
			const firstOlder = writes.indexOf("older");
			assert.ok(firstOlder > 0, "the asked-for session was written first");
			assert.ok(
				writes.slice(0, firstOlder).every((sessionId) => sessionId === "asked") &&
					!writes.slice(firstOlder).includes("asked"),
				`every write of the asked-for session came before the more recent session's: ${writes.join(", ")}`,
			);
			const again = (await router.search?.("history://sessions/asked", search("asked needle"))) ?? "";
			assert.doesNotMatch(again, /search index/, "an indexed session's search has nothing to say about it");
		} finally {
			await indexing.stop();
		}
	});

	it("asks once for a session that is opened while its index lags, and not for an indexed one", async () => {
		const next = random(67);
		await store.create(header("opened", BASE), randomSession(next, "opened", 300, BASE));
		await store.create(header("indexed", BASE), randomSession(next, "indexed", 300, BASE));
		await indexSessionHistory(store, "indexed");
		const index = store.searchIndex!;
		let requests = 0;
		const counted: SessionSearchIndex = new Proxy(index, {
			get(target, key) {
				if (key === "requestIndexing")
					return (...args: Parameters<NonNullable<SessionSearchIndex["requestIndexing"]>>) => {
						requests++;
						return target.requestIndexing!(...args);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const watched = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex") return counted;
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		// Without a catch-up of its own, the request stays in the store for whichever process catches up.
		const indexing = startHistoryIndexing(watched)!;
		try {
			for (let open = 0; open < 3; open++) {
				await store.readResume("opened");
				await store.readResume("indexed");
			}
			const started = performance.now();
			while ((await index.indexingRequests!(10)).length === 0) {
				assert.ok(performance.now() - started < 5_000, "opening the session asked for it");
				await sleep(20);
			}
			await sleep(200);
			assert.deepEqual(
				(await index.indexingRequests!(10)).map((request) => request.sessionId),
				["opened"],
			);
			assert.equal(requests, 1, "three opens asked once");
		} finally {
			await indexing.stop();
		}
		const catchingUp = startHistoryIndexing(store, { backfill: true, backOffWhenBusy: false })!;
		try {
			const started = performance.now();
			while ((await coverageOf(store, "opened"))!.indexedSeq < 300) {
				assert.ok(performance.now() - started < 20_000, "the catch-up indexed the session asked for");
				await sleep(50);
			}
			// The catch-up withdraws the request once its indexing of the session has ended, after the last index write
			// commits: the coverage can show the session indexed before the request is gone.
			const indexed = performance.now();
			while ((await index.indexingRequests!(10)).length > 0) {
				assert.ok(performance.now() - indexed < 5_000, "the request is withdrawn once the session is indexed");
				await sleep(20);
			}
		} finally {
			await catchingUp.stop();
		}
	});

	it("gives way, between its writes to an older session, to a session another process asks for", async () => {
		const next = random(71);
		await store.create(header("big", BASE), [
			...randomSession(next, "big", 10_000, BASE),
			lastEntry("big-last", "latest", BASE + 50 * 60_000),
		]);
		await store.create(header("asked", BASE), randomSession(next, "asked", 300, BASE));
		const otherDatabase = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const other = await SqlSessionStore.open(otherDatabase);
		const catchingUp = startHistoryIndexing(store, { backfill: true, backOffWhenBusy: false })!;
		const asking = startHistoryIndexing(other)!;
		try {
			const started = performance.now();
			while ((await coverageOf(store, "big"))!.indexedSeq === 0) {
				assert.ok(performance.now() - started < 30_000, "the catch-up started on the big session");
				await sleep(50);
			}
			assert.equal(asking.prioritize("asked"), false, "the asking process catches up nothing itself");
			const asked = performance.now();
			while ((await coverageOf(store, "asked"))!.indexedSeq < 300) {
				assert.ok(performance.now() - asked < 20_000, "the catch-up took the asked-for session");
				await sleep(50);
			}
			const reached = (await coverageOf(store, "big"))!.indexedSeq;
			assert.ok(reached < 10_001, `it gave way before finishing the big session (at ${reached})`);
			const resumed = performance.now();
			while ((await coverageOf(store, "big"))!.indexedSeq <= reached) {
				assert.ok(performance.now() - resumed < 20_000, "it went on with the big session afterwards");
				await sleep(50);
			}
		} finally {
			await Promise.all([catchingUp.stop(), asking.stop()]);
			await other.close();
			await otherDatabase.close();
		}
	});

	it("`atomic storage status` shows how much of the history the index covers", async () => {
		const next = random(79);
		await store.create(header("covered", BASE), randomSession(next, "covered", 300, BASE));
		await store.create(header("left", BASE), randomSession(next, "left", 200, BASE));
		await indexSessionHistory(store, "covered");
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ sessions: { storage: { path: join(dir, "sessions.sqlite") } } }),
		);
		const saved = ["ATOMIC_STORAGE", "ATOMIC_SESSIONS_STORAGE", "ATOMIC_CODING_AGENT_SESSION_DIR"].map(
			(name) => [name, process.env[name]] as const,
		);
		for (const [name] of saved) delete process.env[name];
		try {
			const run = async (...args: string[]) => {
				const out: string[] = [];
				await runStorageCommand(["status", ...args], { cwd: dir, agentDir, log: (line) => out.push(line) });
				return out;
			};
			const text = await run();
			assert.ok(
				text.includes(
					"  search index: 1 of 2 sessions complete, 300 of 500 entries indexed (60%); background indexing idle",
				),
				text.join("\n"),
			);
			const sessions = JSON.parse((await run("--json")).join("\n")).domains.find(
				(domain: { domain: string }) => domain.domain === "sessions",
			);
			assert.deepEqual(sessions.searchIndex, {
				sessions: 2,
				completeSessions: 1,
				entries: 500,
				indexedEntries: 300,
				percent: 60,
				backgroundIndexing: "idle",
			});
		} finally {
			for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
		}
	});

	it("keeps a request to index a session next when the lease goes to another process before the session is indexed", async () => {
		const next = random(83);
		await store.create(header("asked", BASE), randomSession(next, "asked", 1_000, BASE));
		await store.searchIndex!.requestIndexing!("asked", 60 * 60_000);
		const otherDatabase = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const other = await SqlSessionStore.open(otherDatabase);
		let reached!: () => void;
		let release!: () => void;
		const atRead = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let held = false;
		// The holder's first page read of the asked-for session waits, as a slow disk or a paused process would make it.
		const slow = new Proxy(other, {
			get(target, key) {
				if (key === "readEntryRange")
					return async (...args: Parameters<NonNullable<SessionStore["readEntryRange"]>>) => {
						if (!held) {
							held = true;
							reached();
							await gate;
						}
						return target.readEntryRange(...args);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(slow, { backfill: true, backOffWhenBusy: false })!;
		try {
			await atRead;
			// Another process takes the lease before the holder's first write.
			await database.run(
				"UPDATE session_search_lease SET holder = 'another', expires_at = expires_at + 600000 WHERE name = 'backfill'",
			);
			release();
			await sleep(1_500);
			assert.equal((await coverageOf(store, "asked"))!.indexedSeq, 0, "the old holder wrote nothing");
			assert.deepEqual(
				(await store.searchIndex!.indexingRequests!(10)).map((request) => request.sessionId),
				["asked"],
				"the request stays for the process that holds the lease now",
			);
		} finally {
			release();
			await indexing.stop();
			await other.close();
			await otherDatabase.close();
		}
	});

	it("withdraws only the request it served, not a later one for the same session", async () => {
		const index = store.searchIndex!;
		await store.create(header("again", BASE), randomSession(random(89), "again", 10, BASE));
		await index.requestIndexing!("again", 30 * 60_000);
		const [served] = await index.indexingRequests!(10);
		// The request runs out and the session is asked for again: a request of its own.
		await database.run("UPDATE session_search_lease SET expires_at = 0 WHERE name = 'next:again'");
		await index.requestIndexing!("again", 60 * 60_000);
		await index.dropIndexingRequest!("again", served!.version);
		assert.deepEqual(
			(await index.indexingRequests!(10)).map((request) => request.sessionId),
			["again"],
			"the later request stays",
		);
		const [later] = await index.indexingRequests!(10);
		await index.dropIndexingRequest!("again", later!.version);
		assert.deepEqual(await index.indexingRequests!(10), []);
	});

	it("leaves a request another process makes while it indexes the session it asked for itself", async () => {
		const next = random(97);
		await store.create(header("mine", BASE), randomSession(next, "mine", 1_000, BASE));
		const index = store.searchIndex!;
		let reached!: () => void;
		let release!: () => void;
		const atRead = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let held = false;
		// This process's own request doesn't reach the store, so its catch-up never reads one for the session.
		const localOnly: SessionSearchIndex = new Proxy(index, {
			get(target, key) {
				if (key === "requestIndexing") return async () => {};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const slow = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex") return localOnly;
				if (key === "readEntryRange")
					return async (...args: Parameters<NonNullable<SessionStore["readEntryRange"]>>) => {
						if (!held) {
							held = true;
							reached();
							await gate;
						}
						return target.readEntryRange(...args);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(slow, { backfill: true, backOffWhenBusy: false })!;
		try {
			assert.equal(indexing.prioritize("mine"), true);
			await atRead;
			// Another process asks for the session while this one reads its first page.
			await index.requestIndexing!("mine", 60 * 60_000);
			release();
			const started = performance.now();
			while ((await coverageOf(store, "mine"))!.indexedSeq < 1_000) {
				assert.ok(performance.now() - started < 20_000, "the session was indexed");
				await sleep(20);
			}
			await sleep(200);
			assert.deepEqual(
				(await index.indexingRequests!(10)).map((request) => request.sessionId),
				["mine"],
				"the other process's request stays for the turn that reads it",
			);
		} finally {
			release();
			await indexing.stop();
		}
	});

	it("doesn't try again in the same pass a session asked for next whose indexing failed, even from the backlog", async () => {
		const next = random(101);
		await store.create(header("broken", BASE), randomSession(next, "broken", 300, BASE));
		await store.create(header("fine", BASE), randomSession(next, "fine", 300, BASE));
		await store.searchIndex!.requestIndexing!("broken", 60 * 60_000);
		let attempts = 0;
		const failing = new Proxy(store, {
			get(target, key) {
				if (key === "readEntryRange")
					return async (...args: Parameters<NonNullable<SessionStore["readEntryRange"]>>) => {
						if (args[0] === "broken") {
							attempts++;
							throw new Error("the disk failed");
						}
						return target.readEntryRange(...args);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const errors: string[] = [];
		const indexing = startHistoryIndexing(failing, {
			backfill: true,
			backOffWhenBusy: false,
			onError: (error) => errors.push(error.message),
		})!;
		try {
			const started = performance.now();
			while ((await coverageOf(store, "fine"))!.indexedSeq < 300) {
				assert.ok(performance.now() - started < 20_000, "the catch-up went on with the other session");
				await sleep(20);
			}
			await sleep(300);
			assert.equal(attempts, 1, "one try in this pass");
			assert.deepEqual(
				(await store.searchIndex!.indexingRequests!(10)).map((request) => request.sessionId),
				["broken"],
				"the request stays for a later pass",
			);
			assert.ok(
				errors.some((message) => message.includes("the disk failed")),
				errors.join("\n"),
			);
		} finally {
			await indexing.stop();
		}
	});

	it("indexes a session asked for next even while its own session keeps saving", async () => {
		const next = random(107);
		await store.create(header("asked", BASE), randomSession(next, "asked", 600, BASE));
		await store.create(header("older", BASE), randomSession(next, "older", 600, BASE));
		await store.create(header("busy", BASE), randomSession(next, "busy", 2, BASE));
		const indexing = startHistoryIndexing(store, { backfill: true, backOffWhenBusy: false })!;
		try {
			let written = 2;
			const save = async () => {
				await store.append("busy", randomSession(next, `busy-${written}`, 1, BASE + written * 1000), {
					expectSeq: written,
				});
				written++;
			};
			await save();
			assert.equal(indexing.prioritize("asked"), true);
			const started = performance.now();
			// A save every 200 ms, as a session running many subagents saves: the catch-up of older sessions waits.
			while ((await coverageOf(store, "asked"))!.indexedSeq < 600) {
				assert.ok(performance.now() - started < 30_000, "the asked-for session was indexed while saves went on");
				await save();
				await sleep(200);
			}
			assert.equal((await coverageOf(store, "older"))!.indexedSeq, 0, "the older session still waits for a pause");
		} finally {
			await indexing.stop();
		}
	});

	for (const from of ["this process", "another process"] as const)
		it(`indexes a session asked for next by ${from} after the catch-up has paused for a busy session`, async () => {
			const next = random(109);
			await store.create(header("older", BASE), randomSession(next, "older", 2_000, BASE));
			await store.create(header("asked", BASE), randomSession(next, "asked", 600, BASE));
			await store.create(header("busy", BASE), randomSession(next, "busy", 2, BASE));
			const indexing = startHistoryIndexing(store, { backfill: true, backOffWhenBusy: false })!;
			const otherDatabase = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
			const other = await SqlSessionStore.open(otherDatabase);
			try {
				let written = 2;
				const save = async () => {
					await store.append("busy", randomSession(next, `busy-${written}`, 1, BASE + written * 1000), {
						expectSeq: written,
					});
					written++;
				};
				const started = performance.now();
				// A save every 200 ms, as a session running many subagents saves, until the catch-up says it is paused.
				while ((await historyBackfillState(store)) !== "paused") {
					assert.ok(performance.now() - started < 30_000, "the catch-up paused");
					await save();
					await sleep(200);
				}
				if (from === "this process") assert.equal(indexing.prioritize("asked"), true);
				else await other.searchIndex!.requestIndexing!("asked", 60 * 60_000);
				const asked = performance.now();
				while ((await coverageOf(store, "asked"))!.indexedSeq < 600) {
					assert.ok(performance.now() - asked < 20_000, "the asked-for session was indexed while saves went on");
					await save();
					await sleep(200);
				}
				assert.equal(
					(await coverageOf(store, "older"))!.indexedSeq,
					0,
					"the older session still waits for a pause",
				);
			} finally {
				await indexing.stop();
				await other.close();
				await otherDatabase.close();
			}
		});

	it("searches without waiting for a request to index a session next", async () => {
		const next = random(73);
		await store.create(header("slow", BASE), [
			...randomSession(next, "slow", 400, BASE),
			lastEntry("slow-last", "the slow needle", BASE + 10 * 60_000),
		]);
		const index = store.searchIndex!;
		const hanging: SessionSearchIndex = new Proxy(index, {
			get(target, key) {
				if (key === "requestIndexing") return () => new Promise<void>(() => {});
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const hangingStore = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex") return hanging;
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => hangingStore, budget: WIDE_BUDGET });
		const output = (await router.search?.("history://sessions/slow", search("slow needle"))) ?? "";
		assert.match(output, /history:\/\/sessions\/slow:401: the slow needle/);
		assert.match(output, /Tip: run `atomic storage index` to index the rest of your history now/);
	});

	it("indexes what a session saves without merging the rest of the index's segments meanwhile", async () => {
		const next = random(71);
		await store.create(header("saving", BASE), randomSession(next, "saving", 20, BASE));
		assert.equal((await indexSessionHistory(store, "saving")).outcome, "complete");
		// Large index rows written one per transaction, as the index of a long history holds them: each row is a segment
		// of its own, and merging them takes many more steps than one save owes. Rows of a session the store doesn't hold,
		// which no search reads; fewer than the 16 segments at which SQLite would merge them itself.
		const fill = random(73);
		for (let row = 0; row < 12; row++)
			await database.run(
				"INSERT INTO session_search_fts (rowid, body) VALUES (?, ?)",
				(8_000_000n << 40n) + (BigInt(row) << 14n),
				Array.from({ length: 64_000 }, () => String.fromCharCode(97 + Math.floor(fill() * 26))).join(""),
			);
		// Each transaction's merge steps and inserted text, through `run`.
		const transactions: { merges: number; chars: number }[] = [];
		const counted = new Proxy(database, {
			get(target, key) {
				if (key === "transaction")
					return <T>(
						body: (tx: SqliteExecutor) => Promise<T>,
						options?: Parameters<SqliteDatabase["transaction"]>[1],
					) =>
						target.transaction((tx) => {
							const seen = { merges: 0, chars: 0 };
							transactions.push(seen);
							const run = (sql: string, ...params: readonly SqliteValue[]) => {
								if (sql.includes("'merge'")) seen.merges++;
								else if (sql.includes("session_search_fts (rowid, body)"))
									seen.chars += String(params[params.length - 1]).length;
								return tx.run(sql, ...params);
							};
							return body(
								new Proxy(tx, { get: (inner, name) => (name === "run" ? run : Reflect.get(inner, name)) }),
							);
						}, options);
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const countedStore = await SqlSessionStore.open(counted);
		const indexing = startHistoryIndexing(countedStore)!;
		try {
			await countedStore.append(
				"saving",
				[
					{
						type: "message",
						id: "saving-21",
						parentId: null,
						timestamp: new Date(BASE + 20_000).toISOString(),
						message: { role: "user", content: "one more needle in the saved session", timestamp: BASE + 20_000 },
					},
				],
				{ expectSeq: 20 },
			);
			const started = performance.now();
			while ((await coverageOf(store, "saving"))!.indexedSeq < 21) {
				assert.ok(performance.now() - started < 20_000, "the save was indexed");
				await sleep(20);
			}
			// Any merges left to run after it would have started by now.
			await sleep(500);
		} finally {
			await indexing.stop();
			await countedStore.close();
		}
		const write = transactions.filter((seen) => seen.chars > 0);
		assert.equal(write.length, 1, "one write of the saved entry's text");
		assert.ok(write[0]!.merges > 0, "the write merges as much as the text it adds");
		assert.deepEqual(
			transactions.filter((seen) => seen.chars === 0 && seen.merges > 0),
			[],
			"no transaction of merges alone after the write",
		);
		await assertSearchesMatchScans(["saving"], ["needle", "gamma\\d+"]);
	});

	it("gives a store's own search index only the options every index takes", async () => {
		const next = random(79);
		await store.create(header("own-index", BASE), randomSession(next, "own-index", 20, BASE));
		const index = store.searchIndex!;
		// An index of another implementation, which delegates to this one: it records the options each write passes.
		const passed: string[][] = [];
		const own = Object.fromEntries(
			Object.getOwnPropertyNames(Object.getPrototypeOf(index))
				.filter((name) => name !== "constructor" && typeof Reflect.get(index, name) === "function")
				.map((name) => [name, (...args: unknown[]) => Reflect.apply(Reflect.get(index, name), index, args)]),
		) as unknown as SessionSearchIndex;
		const extend = own.extend.bind(own);
		own.extend = (...args: Parameters<SessionSearchIndex["extend"]>) => {
			passed.push(Object.keys(args[5] ?? {}));
			return extend(...args);
		};
		const ownStore: SessionStore = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex") return own;
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(ownStore)!;
		try {
			await store.append("own-index", randomSession(next, "own-index-more", 2, BASE + 20_000), { expectSeq: 20 });
			const started = performance.now();
			while ((await coverageOf(store, "own-index"))!.indexedSeq < 22) {
				assert.ok(performance.now() - started < 20_000, "the saves were indexed");
				await sleep(20);
			}
		} finally {
			await indexing.stop();
		}
		assert.ok(passed.length > 0, "the indexing wrote through the store's own index");
		for (const keys of passed)
			for (const key of keys)
				assert.ok(["generation", "revision", "signal", "lease"].includes(key), `passed ${key}`);
	});

	it("rests after each write of what this process saved, seven times as long as the write took", async () => {
		const next = random(83);
		await store.create(header("rest-a", BASE), randomSession(next, "rest-a", 5, BASE));
		await store.create(header("rest-b", BASE), randomSession(next, "rest-b", 5, BASE));
		assert.equal((await indexSessionHistory(store, "rest-a")).outcome, "complete");
		assert.equal((await indexSessionHistory(store, "rest-b")).outcome, "complete");
		const index = store.searchIndex!;
		// Each write of text takes at least WRITE_MS, as on a store busy with other writes.
		const WRITE_MS = 200;
		const writes: { start: number; end: number }[] = [];
		const slowed: SessionStore = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex")
					return new Proxy(index, {
						get(inner, name) {
							if (name === "extend")
								return async (...args: Parameters<SessionSearchIndex["extend"]>) => {
									const start = performance.now();
									await sleep(WRITE_MS);
									const written = await inner.extend(...args);
									if (args[4].length > 0) writes.push({ start, end: performance.now() });
									return written;
								};
							const value = Reflect.get(inner, name, inner);
							return typeof value === "function" ? value.bind(inner) : value;
						},
					});
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const indexing = startHistoryIndexing(slowed)!;
		try {
			await store.append("rest-a", randomSession(next, "rest-a-more", 2, BASE + 10_000), { expectSeq: 5 });
			await store.append("rest-b", randomSession(next, "rest-b-more", 2, BASE + 10_000), { expectSeq: 5 });
			const started = performance.now();
			while (
				(await coverageOf(store, "rest-a"))!.indexedSeq < 7 ||
				(await coverageOf(store, "rest-b"))!.indexedSeq < 7
			) {
				assert.ok(performance.now() - started < 20_000, "both saves were indexed");
				await sleep(20);
			}
		} finally {
			await indexing.stop();
		}
		assert.ok(writes.length >= 2, `${writes.length} writes of text`);
		// The rest after a write of at least WRITE_MS is at least seven times that; allow for timer slack.
		for (let write = 1; write < writes.length; write++) {
			const gap = writes[write]!.start - writes[write - 1]!.end;
			assert.ok(
				gap >= 5 * WRITE_MS,
				`the indexing rested ${Math.round(gap)} ms after a write of ${WRITE_MS} ms or more`,
			);
		}
	});

	it("indexes again from the start after the text format changes", async () => {
		const next = random(41);
		await store.create(header("format", BASE), randomSession(next, "format", 400, BASE));
		await indexStoreHistory(store);
		assert.equal((await coverageOf(store, "format"))!.indexedSeq, 400);
		// An index built for another text format is forgotten the first time the current one reads it.
		assert.equal((await store.searchIndex!.coverage("format", HISTORY_TEXT_FORMAT + 1))!.indexedSeq, 0);
		assert.deepEqual(
			(await store.searchIndex!.backlog!(HISTORY_TEXT_FORMAT)).items.map((item) => [
				item.sessionId,
				item.indexedSeq,
			]),
			[["format", 0]],
		);
		assert.equal((await indexStoreHistory(store)).addedEntries, 400);
		await assertSearchesMatchScans(["format"], ["needle", "\\[tool call\\] bash", "progress 50%"]);
	});
});
