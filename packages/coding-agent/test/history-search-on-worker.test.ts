import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionEntriesQuery,
	type SessionSearchIndex,
	type SessionStore,
} from "../src/core/storage/session/types.js";
import { indexStoreHistory } from "../src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { matchLinesInWorker } from "../src/core/tools/history-regex-worker.js";
import type { HistoryBudget } from "../src/core/tools/history-session.js";
import type { InternalSearchRequest } from "../src/core/tools/resource-selectors.js";
import { cpuMs } from "./helpers/event-loop-turns.js";

// A page that waits for a busy pattern worker needs the one shared worker that a machine with three cores runs.
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	const availableParallelism = () => 3;
	return { ...actual, availableParallelism, default: { ...actual, availableParallelism } };
});

const PROJECT = resolve("/projects/history-search-on-worker");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const WIDE: HistoryBudget = { bytes: 8_000_000, rows: 50_000_000, timeMs: 120_000 };
/** Budgets that stop searches part way: on bytes shown, on entries read, and on characters matched. */
const BUDGETS: readonly HistoryBudget[] = [
	WIDE,
	{ bytes: 1_500, rows: 50_000_000, timeMs: 120_000 },
	{ bytes: 8_000_000, rows: 150, timeMs: 120_000 },
	{ bytes: 8_000_000, rows: 50_000_000, timeMs: 120_000, scanChars: 40_000 },
];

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
	"straße",
	"σοφίας",
	"日本語テキスト",
	"emoji🙂ok",
	"x_y-z",
	"path/to/file.ts",
	"needle",
	"hay",
	"٣٤٥",
	"camelCaseName",
	"tab\there",
	"lone\ud800half",
];

function words(next: () => number, count: number): string {
	const out: string[] = [];
	for (let i = 0; i < count; i++) out.push(WORDS[Math.floor(next() * WORDS.length)]!);
	return out.join(next() < 0.15 ? "\n" : " ");
}

/** A random entry of every kind a history search renders, and kinds it skips. Some render lines over 4,000 characters. */
function randomEntry(next: () => number, seq: number): SessionEntry {
	const at = BASE + seq * 1000;
	const base = { id: `e${seq}`, parentId: null, timestamp: new Date(at).toISOString() };
	const kind = next();
	const text = (): string =>
		next() < 0.05 ? `${words(next, 900)} ${"long".repeat(1_100)} needle` : words(next, 2 + Math.floor(next() * 40));
	if (kind < 0.25) return { ...base, type: "message", message: { role: "user", content: text(), timestamp: at } };
	if (kind < 0.4)
		return {
			...base,
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: text() },
					{ type: "toolCall", id: `c${seq}`, name: "bash", arguments: { command: words(next, 3) } },
					...(next() < 0.2 ? [{ type: "image", data: "", mimeType: "image/png" }] : []),
				],
				timestamp: at,
			},
		} as SessionEntry;
	if (kind < 0.6) {
		let output = text();
		if (next() < 0.3) output = `\u001b[31m${output}\u001b[0m\rprogress 50%\rdone ${words(next, 2)}`;
		if (next() < 0.1) output += " before\u0000after";
		return {
			...base,
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: `c${seq}`,
				toolName: "bash",
				content: [{ type: "text", text: output }],
				isError: false,
				timestamp: at,
			},
		} as SessionEntry;
	}
	if (kind < 0.68)
		return {
			...base,
			type: "message",
			message: { role: "bashExecution", command: words(next, 3), output: text(), exitCode: 0, timestamp: at },
		} as SessionEntry;
	if (kind < 0.76) return { ...base, type: "custom", customType: "filler", data: { note: text() } } as SessionEntry;
	if (kind < 0.82)
		return { ...base, type: "custom_message", customType: "note", content: text(), display: true } as SessionEntry;
	if (kind < 0.88)
		return {
			...base,
			type: "compaction",
			summary: text(),
			firstKeptEntryId: base.id,
			tokensBefore: 1,
		} as SessionEntry;
	if (kind < 0.94)
		return { ...base, type: "session_info", ...(next() < 0.5 ? { name: words(next, 2) } : {}) } as SessionEntry;
	return { ...base, type: "model_change", provider: "p", modelId: words(next, 1) } as SessionEntry;
}

const PATTERNS: readonly Pick<InternalSearchRequest, "pattern" | "ignoreCase" | "literal">[] = [
	{ pattern: "needle", ignoreCase: false, literal: true },
	{ pattern: "STRASSE", ignoreCase: true, literal: true },
	{ pattern: "a.b", ignoreCase: false, literal: true },
	{ pattern: "gamma\\d+", ignoreCase: false, literal: false },
	{ pattern: "\\w+ \\d", ignoreCase: false, literal: false },
	{ pattern: "[٣٤]\\d", ignoreCase: false, literal: false },
	{ pattern: "(?i)σοφια|straße", ignoreCase: false, literal: false },
	{ pattern: "^## 2026-11-01T00:0\\d", ignoreCase: false, literal: false },
	{ pattern: "before\u0000after", ignoreCase: false, literal: false },
	{ pattern: "(?-u)\\d{2}", ignoreCase: false, literal: false },
	{ pattern: "\\bhay$", ignoreCase: true, literal: false },
	{ pattern: "tool result bash", ignoreCase: false, literal: false },
	{ pattern: "longlong", ignoreCase: false, literal: false },
	{ pattern: "absent-xyz", ignoreCase: false, literal: false },
];

/** The store with every raw read made a plain one: each entry then reaches the search parsed, on the engine thread. */
function parsedReads(store: SessionStore, index = true): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex" && !index) return undefined;
			if (key === "readEntryRange")
				return (sessionId: string, { raw: _raw, ...query }: SessionEntriesQuery) =>
					target.readEntryRange!(sessionId, query);
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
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

function continuation(text: string): string | undefined {
	return /continue with (history:\/\/\S+?)\]?$/m.exec(text)?.[1];
}

/** Each output of a search and of every continuation it names, up to `limit` calls. */
async function searchChain(
	store: SessionStore,
	budget: HistoryBudget,
	url: string,
	request: InternalSearchRequest,
	limit = 40,
): Promise<string[]> {
	const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store, budget });
	const outputs: string[] = [];
	for (let next: string | undefined = url; next !== undefined && outputs.length < limit; ) {
		const output = (await router.search!(next, request)) ?? "";
		outputs.push(output);
		next = continuation(output);
	}
	return outputs;
}

/** Counts the batches of entries sent to a pattern worker while `run` runs. */
async function countingWorkerPages(run: () => Promise<void>): Promise<number> {
	const send = Worker.prototype.postMessage;
	let pages = 0;
	const spy = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
		this: Worker,
		message: unknown,
		transfer?: readonly Transferable[],
	) {
		if ((message as { op?: string } | undefined)?.op === "match-entries") pages++;
		return send.call(this, message, transfer as never);
	});
	try {
		await run();
	} finally {
		spy.mockRestore();
	}
	return pages;
}

describe("history:// searches parse, render and match entries on a pattern worker (#7111)", () => {
	let dir: string;
	let database: SqliteDatabase;
	let store: SqlSessionStore;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-on-worker-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		store = await SqlSessionStore.open(database);
	});
	afterEach(async () => {
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	async function createSessions(seed: number, count: number): Promise<string[]> {
		const next = random(seed);
		const ids: string[] = [];
		for (let session = 0; session < count; session++) {
			const id = `s${session}`;
			ids.push(id);
			const entries = Array.from({ length: 120 + Math.floor(next() * 400) }, (_, index) =>
				randomEntry(next, index + 1),
			);
			// One entry too large to send with its page: that page is rendered entry by entry, as before.
			if (session === 0) entries[60] = randomEntry(() => 0.5, 61);
			if (session === 0)
				(entries[60] as { message: { content: { text: string }[] } }).message.content[0]!.text =
					`${"big needle gamma7 ".repeat(18_000)}`;
			await store.create(
				{ id, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE + session).toISOString(), cwd: PROJECT },
				entries,
			);
		}
		return ids;
	}

	async function assertSameAsEngineThread(ids: readonly string[], index: boolean, seed: number): Promise<void> {
		const next = random(seed);
		const onWorker = index ? store : withoutIndex(store);
		const onThread = parsedReads(store, index);
		let compared = 0;
		let found = 0;
		const pages = await countingWorkerPages(async () => {
			for (const pattern of PATTERNS)
				for (const id of ids) {
					const context = [0, 0, 1, 3, 70][Math.floor(next() * 5)]!;
					const request: InternalSearchRequest = {
						...pattern,
						contextBefore: context,
						contextAfter: next() < 0.5 ? context : 0,
					};
					for (const budget of BUDGETS) {
						const url = `history://sessions/${id}`;
						const expected = await searchChain(onThread, budget, url, request);
						const actual = await searchChain(onWorker, budget, url, request);
						assert.deepEqual(
							actual,
							expected,
							`${JSON.stringify(pattern)} in ${id}, context ${request.contextBefore}/${request.contextAfter}, budget ${JSON.stringify(budget)}`,
						);
						compared++;
						if (/:\d+: /.test(expected[0]!)) found++;
					}
				}
		});
		assert.ok(found > compared / 3, `${found} of ${compared} searches found something`);
		assert.ok(pages > compared, `${pages} pages went to a pattern worker in ${compared} searches`);
	}

	it("finds, shows and stops exactly where the engine thread does, on every budget", async () => {
		const ids = await createSessions(0x7111c, 3);
		await assertSameAsEngineThread(ids, false, 1);
	}, 240_000);

	it("matches an index page's candidates on a worker and answers exactly as the engine thread does", async () => {
		const ids = await createSessions(0x7111d, 3);
		assert.equal((await indexStoreHistory(store)).stopped, false);
		let lookups = 0;
		const index = store.searchIndex!;
		const counted = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex")
					return new Proxy(index, {
						get(indexTarget, indexKey) {
							if (indexKey === "candidates")
								return (...args: Parameters<SessionSearchIndex["candidates"]>) => {
									lookups++;
									return indexTarget.candidates(...args);
								};
							const value = Reflect.get(indexTarget, indexKey, indexTarget);
							return typeof value === "function" ? value.bind(indexTarget) : value;
						},
					});
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		store = counted as SqlSessionStore;
		await assertSameAsEngineThread(ids, true, 2);
		assert.ok(lookups > 100, `the index answered ${lookups} times`);
	}, 240_000);

	it("keeps the engine thread's work on a long search well under what parsing and matching there costs", async () => {
		const entries = Array.from(
			{ length: 30_000 },
			(_, index) =>
				({
					type: "message",
					id: `e${index}`,
					parentId: null,
					timestamp: new Date(BASE + index * 1000).toISOString(),
					message:
						index % 2 === 0
							? {
									role: "user",
									content: `line ${index} lorem ipsum ${index * 7}\nword${index}`,
									timestamp: BASE,
								}
							: {
									role: "toolResult",
									toolCallId: "c",
									toolName: "bash",
									content: [
										{ type: "text", text: `\u001b[31mout ${index}\u001b[0m\rdone\n${"x ".repeat(80)}` },
									],
									isError: false,
									timestamp: BASE,
								},
				}) as SessionEntry,
		);
		await store.create(
			{ id: "long", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			entries,
		);
		const request: InternalSearchRequest = {
			pattern: "word\\d{7}q",
			ignoreCase: false,
			literal: false,
			contextBefore: 0,
			contextAfter: 0,
		};
		const engineMs = async (sessionStore: SessionStore): Promise<number> => {
			const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => sessionStore, budget: WIDE });
			const started = cpuMs();
			assert.equal((await router.search!("history://sessions/long", request)) ?? "", "");
			return cpuMs() - started;
		};
		// Each round runs both paths back to back, so both meet the same load. The worker path's share is its engine-thread
		// work over all rounds against the engine-thread path's: a thread's CPU clock can read low as well as high (Windows
		// charges a thread whole 15.6 ms ticks, by whether it runs as each tick lands), and whole totals even that out where
		// one round's ratio does not. A first round of both, not counted, warms both paths up. The engine thread still reads
		// the entries and hands them over, which costs more of the whole on some machines than on others: the share
		// measured 0.3 to 0.45 on Windows, about 0.45 on Linux and 0.6 on GitHub's Linux runners, and 0.9 to 1.15 when the
		// worker path matches on the engine thread too.
		await engineMs(parsedReads(store, false));
		await engineMs(withoutIndex(store));
		const onThread: number[] = [];
		const onWorker: number[] = [];
		for (let round = 0; round < 7; round++) {
			onThread.push(await engineMs(parsedReads(store, false)));
			onWorker.push(await engineMs(withoutIndex(store)));
		}
		const total = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0);
		const share = total(onWorker) / total(onThread);
		assert.ok(
			share < 0.8,
			`the engine thread worked ${share.toFixed(2)} of its work without a worker (rounds ${onWorker.map(Math.round).join(", ")} with a worker and ${onThread.map(Math.round).join(", ")} without)`,
		);
	}, 120_000);

	it("stops without calling an entry too slow when the time runs out while its page waits for a worker", async () => {
		await store.create(
			{ id: "queued", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			Array.from({ length: 20 }, (_, index) => randomEntry(random(index), index + 1)),
		);
		// Keeps the pattern worker busy for longer than the search may take.
		const busy = matchLinesInWorker([`${"a".repeat(40)}!`], "(a+)+b", "", false, false, 2_500);
		await new Promise((settle) => setTimeout(settle, 50));
		const router = createHistoryRouter({
			cwd: PROJECT,
			sessionStore: () => withoutIndex(store),
			budget: { bytes: 40_000, rows: 50_000, timeMs: 400 },
		});
		const output =
			(await router.search!("history://sessions/queued", {
				pattern: "needle",
				ignoreCase: false,
				literal: true,
				contextBefore: 0,
				contextAfter: 0,
			})) ?? "";
		assert.equal((await busy).timedOut, true);
		assert.doesNotMatch(output, /not searched/);
		assert.equal(continuation(output), "history://sessions/queued?cursor=1");
	}, 30_000);

	function userEntries(texts: readonly string[]): SessionEntry[] {
		return texts.map((content, index) => ({
			type: "message",
			id: `e${index + 1}`,
			parentId: null,
			timestamp: new Date(BASE + (index + 1) * 1000).toISOString(),
			message: { role: "user", content, timestamp: BASE + (index + 1) * 1000 },
		})) as SessionEntry[];
	}

	function search(pattern: string, literal = false): InternalSearchRequest {
		return { pattern, ignoreCase: false, literal, contextBefore: 0, contextAfter: 0 };
	}

	it("keeps its place when the worker's answer comes after the time runs out without naming a slow entry", async () => {
		await store.create(
			{ id: "late", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			userEntries(["first needle", "second needle"]),
		);
		const send = Worker.prototype.postMessage;
		// The worker gets the page only after the search's time has run out.
		const late = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
			this: Worker,
			message: unknown,
			transfer?: readonly Transferable[],
		) {
			if ((message as { op?: string } | undefined)?.op !== "match-entries")
				return send.call(this, message, transfer as never);
			setTimeout(() => {
				try {
					send.call(this, message, transfer as never);
				} catch {}
			}, 1_500);
		});
		let output: string;
		try {
			const router = createHistoryRouter({
				cwd: PROJECT,
				sessionStore: () => withoutIndex(store),
				budget: { bytes: 40_000, rows: 50_000, timeMs: 400 },
			});
			output = (await router.search!("history://sessions/late", search("needle", true))) ?? "";
		} finally {
			late.mockRestore();
		}
		assert.doesNotMatch(output, /not searched/);
		assert.equal(continuation(output), "history://sessions/late?cursor=1");
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => withoutIndex(store), budget: WIDE });
		assert.equal(
			(await router.search!(continuation(output)!, search("needle", true))) ?? "",
			["history://sessions/late:1: first needle", "history://sessions/late:2: second needle"].join("\n"),
		);
	}, 30_000);

	it("keeps its place when the worker has matched every batch but its answer comes after the time runs out", async () => {
		await store.create(
			{ id: "held", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			userEntries(["first needle", "second needle"]),
		);
		const emit = Worker.prototype.emit;
		let held = 0;
		// The worker says where it is as it goes, but its answer arrives only after the search's time has run out.
		const hold = vi.spyOn(Worker.prototype, "emit").mockImplementation(function (
			this: Worker,
			event: string | symbol,
			...args: unknown[]
		) {
			if (event === "message" && (args[0] as { entries?: unknown } | undefined)?.entries !== undefined) {
				held++;
				setTimeout(() => emit.call(this, event, ...args), 1_500);
				return true;
			}
			return emit.call(this, event, ...args);
		});
		let output: string;
		try {
			const router = createHistoryRouter({
				cwd: PROJECT,
				sessionStore: () => withoutIndex(store),
				budget: { bytes: 40_000, rows: 50_000, timeMs: 400 },
			});
			output = (await router.search!("history://sessions/held", search("needle", true))) ?? "";
		} finally {
			hold.mockRestore();
		}
		assert.equal(held, 1, "the worker answered after matching");
		assert.doesNotMatch(output, /not searched/);
		assert.equal(continuation(output), "history://sessions/held?cursor=1");
	}, 30_000);

	it("says which entry the pattern ran past the time on, from the batch the worker was matching", async () => {
		const runaway = `${"a".repeat(35)}!`;
		await store.create(
			{ id: "runaway", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			userEntries([runaway, "safe-tail"]),
		);
		const router = createHistoryRouter({
			cwd: PROJECT,
			sessionStore: () => withoutIndex(store),
			budget: { bytes: 40_000, rows: 50_000, timeMs: 1_000 },
		});
		// A lookahead keeps the pattern off the native engine; JavaScript backtracks on the run of a's for minutes.
		const request = search("(?=a)(a+)+b|safe-tail");
		const first = (await router.search!("history://sessions/runaway", request)) ?? "";
		assert.match(first, /entry 1 not searched: the pattern ran past the time budget on it/);
		assert.equal(continuation(first), "history://sessions/runaway?cursor=2");
		const second = (await router.search!(continuation(first)!, request)) ?? "";
		assert.equal(second, "history://sessions/runaway:2: safe-tail");
	}, 30_000);

	it("shows what the worker matched before the batch that ran past the time, and goes on from that batch", async () => {
		// Entry 1 fills one 64 KB batch of lines, so entry 2 starts the next batch.
		const filler = Array.from(
			{ length: 655 },
			(_, line) => `${line === 300 ? "needle" : "xxxxxx"} ${String(line).padStart(3, "0")} ${"y".repeat(88)}`,
		).join("\n");
		await store.create(
			{ id: "batches", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			userEntries([filler, `${"a".repeat(35)}!`, "needle again"]),
		);
		// Pages as long as the session, so one page holds both batches.
		const longPages = new Proxy(withoutIndex(store), {
			get(target, key) {
				if (key === "readEntryRange")
					return (sessionId: string, query: SessionEntriesQuery) =>
						target.readEntryRange!(sessionId, { ...query, maxChars: 10_000_000 });
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const router = createHistoryRouter({
			cwd: PROJECT,
			sessionStore: () => longPages,
			budget: { bytes: 40_000, rows: 50_000, timeMs: 1_000 },
		});
		const request = search("(?=a)(a+)+b|needle");
		const first = (await router.search!("history://sessions/batches", request)) ?? "";
		assert.match(first, /^history:\/\/sessions\/batches:1: needle 300 y+$/m);
		assert.doesNotMatch(first, /not searched/);
		assert.equal(continuation(first), "history://sessions/batches?cursor=2");
		const second = (await router.search!(continuation(first)!, request)) ?? "";
		assert.match(second, /entry 2 not searched: the pattern ran past the time budget on it/);
		const third = (await router.search!(continuation(second)!, request)) ?? "";
		assert.equal(third, "history://sessions/batches:3: needle again");
	}, 30_000);
});
