/**
 * `atomic storage index` and `atomic storage index status`: how their arguments are read, which store they index, what
 * they print and with which exit code, how Ctrl+C stops them, and that they leave nothing behind.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { runStorageCommand } from "../src/cli/storage-command.js";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionSearchIndex,
	type SessionStore,
} from "../src/core/storage/session/types.js";
import { indexSessionHistory } from "../src/core/tools/history-indexer.js";

const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const USAGE = "Usage: atomic storage index [status] [--json] [--storage <json> | --storage-file <path>]";
type Extend = SessionSearchIndex["extend"];
type ReadEntryRange = NonNullable<SessionStore["readEntryRange"]>;
const FIRST_LINE =
	"Indexing the sessions modified most recently first. Ctrl+C stops it; the next run goes on from there.";

function users(count: number): SessionEntry[] {
	return Array.from({ length: count }, (_, index) => ({
		type: "message",
		id: `e${index + 1}`,
		parentId: null,
		timestamp: new Date(BASE + index * 1_000).toISOString(),
		message: { role: "user", content: `entry ${index + 1}`, timestamp: BASE + index * 1_000 },
	}));
}

/** Store keys for the test adapter: each names a function that opens the store the adapter hands the command. */
const opened = new Map<string, (context: unknown) => Promise<SessionStore>>();
let nextStore = 0;

describe("atomic storage index", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;
	let path: string;
	let adapter: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "atomic-storage-index-command-"));
		cwd = join(root, "project");
		agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);
		path = join(root, "sessions.sqlite");
		adapter = join(root, "adapter.mjs");
		writeFileSync(
			adapter,
			[
				"export const atomicStorageAdapter = 1;",
				"export function openSessionStore(options, context) {",
				"	return globalThis.historyIndexCommandStores.get(options.store)(context);",
				"}",
			].join("\n"),
		);
		(globalThis as { historyIndexCommandStores?: typeof opened }).historyIndexCommandStores = opened;
	});
	afterEach(() => {
		vi.restoreAllMocks();
		opened.clear();
		rmSync(root, { recursive: true, force: true });
	});

	async function run(...args: string[]) {
		const out: string[] = [];
		const errors: string[] = [];
		const code = await runStorageCommand(["index", ...args], {
			cwd,
			agentDir,
			log: (line) => out.push(line),
			error: (line) => errors.push(line),
		});
		return { code, out, errors };
	}

	/** Runs `body` on the store at `path`, creating it with `sessions` (session id to entry count) first. */
	async function withStore<T>(sessions: Record<string, number>, body?: (store: SqlSessionStore) => Promise<T>) {
		const database = await openNodeSqliteDatabase(path);
		const store = await SqlSessionStore.open(database);
		try {
			for (const [sessionId, count] of Object.entries(sessions))
				await store.create(
					{ id: sessionId, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd },
					users(count),
				);
			return await body?.(store);
		} finally {
			await store.close();
			await database.close();
		}
	}

	/** `--storage` naming the store at `path`. */
	const named = () => ["--storage", JSON.stringify({ path })];

	/** The test adapter's name for the store `open` returns. */
	function storeKey(open: (context: unknown) => Promise<SessionStore>): string {
		const key = `store-${++nextStore}`;
		opened.set(key, open);
		return key;
	}

	/** `--storage` naming the test adapter, which hands the command the store `open` returns. */
	function throughAdapter(open: (context: unknown) => Promise<SessionStore>): string[] {
		return ["--storage", JSON.stringify({ adapter, options: { store: storeKey(open) } })];
	}

	/** A store that keeps no search index. */
	const withoutIndex = async () =>
		({
			descriptor: { adapter: "test", location: "the test store" },
			close: async () => {},
		}) as unknown as SessionStore;

	/** The store at `path` as the command opens it, with its `readEntryRange` and its index's `extend` wrapped. */
	async function sqliteStore(
		wrap: {
			readonly extend?: (own: Extend) => Extend;
			readonly readEntryRange?: (own: ReadEntryRange) => ReadEntryRange;
		} = {},
	): Promise<SessionStore> {
		const database = await openNodeSqliteDatabase(path);
		const store = await SqlSessionStore.open(database);
		const index = store.searchIndex!;
		const ownExtend = index.extend.bind(index);
		const ownRead = store.readEntryRange!.bind(store);
		const ownClose = store.close.bind(store);
		const wrappedIndex = new Proxy(index, {
			get(target, key) {
				if (key === "extend" && wrap.extend) return wrap.extend(ownExtend);
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		return new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex") return wrappedIndex;
				if (key === "readEntryRange" && wrap.readEntryRange) return wrap.readEntryRange(ownRead);
				if (key === "close")
					return async () => {
						await ownClose();
						await database.close();
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	}

	describe("reading its arguments", () => {
		it("takes `status`, `--json` and a storage selection, and nothing else", async () => {
			await withStore({ a: 2 });
			for (const args of [["extra"], ["status", "extra"], ["build", "extra"]]) {
				const result = await run(...args, ...named());
				assert.deepEqual(result, { code: 2, out: [], errors: [USAGE] }, args.join(" "));
			}
		});

		it("takes `--json` for `index` and `status` only", async () => {
			const result = await runStorageCommand(["import", join(root, "exported"), "--json"], {
				cwd,
				agentDir,
				log: () => {},
				error: () => {},
			});
			assert.equal(result, 2);
		});

		it("leaves the other storage commands theirs", async () => {
			const password = join(root, "password");
			writeFileSync(password, "secret\n", { mode: 0o600 });
			const out: string[] = [];
			const errors: string[] = [];
			const code = await runStorageCommand(
				["join", "postgres://atomic@127.0.0.1:9/atomic", "--password-file", password],
				{ cwd, agentDir, log: (line) => out.push(line), error: (line) => errors.push(line) },
			);
			assert.deepEqual({ code, out }, { code: 1, out: [] });
			assert.match(errors.join("\n"), /storage adapter is not installed: @bastani\/atomic-storage-postgres/);
		});

		it("fails as other errors do, with exit 1, for a storage setting that is not valid", async () => {
			const errors: string[] = [];
			const code = await runStorageCommand(["join", "postgres://atomic:secret@127.0.0.1:9/atomic"], {
				cwd,
				agentDir,
				log: () => {},
				error: (line) => errors.push(line),
			});
			assert.equal(code, 1);
			assert.equal(errors.length, 1);
			assert.doesNotMatch(errors[0]!, /^Usage/);
		});
	});

	describe("choosing the store", () => {
		it("finds nothing to index in a named store that keeps no sessions or does not exist yet", async () => {
			assert.deepEqual(await run("--storage", '{"memory":true}'), {
				code: 0,
				out: ["memory keeps no sessions, so there is nothing to index."],
				errors: [],
			});
			assert.deepEqual(await run(...named()), {
				code: 0,
				out: [`${path} does not exist yet, so there is nothing to index.`],
				errors: [],
			});
			assert.deepEqual(await run("--json", ...named()), {
				code: 0,
				out: [
					JSON.stringify({ index: false, reason: `${path} does not exist yet, so there is nothing to index.` }),
				],
				errors: [],
			});
			assert.deepEqual(await run("status", "--json", ...named()), {
				code: 0,
				out: [
					JSON.stringify({ index: false, reason: `${path} does not exist yet, so there is nothing to index.` }),
				],
				errors: [],
			});
		});

		it("finds nothing to index where the settings keep sessions without a search index, or keep none yet", async () => {
			const settings = (value: unknown) =>
				writeFileSync(join(agentDir, "settings.json"), JSON.stringify(value), "utf8");
			assert.deepEqual((await run()).out, ["No sessions are stored here yet, so there is nothing to index."]);
			settings({ sessions: { storage: { dir: join(root, "jsonl") } } });
			assert.deepEqual((await run()).out, [
				`Sessions here use JSONL directory ${join(root, "jsonl")}, which keeps no search index: history searches read every entry.`,
			]);
			settings({ storage: { memory: true } });
			assert.deepEqual((await run()).out, [
				"Sessions here use memory, which keeps no search index: history searches read every entry.",
			]);
			settings({ storage: { adapter, options: { store: storeKey(withoutIndex) } } });
			assert.deepEqual((await run()).out, [
				"the test store keeps no search index: history searches read every entry.",
			]);
			await withStore({ a: 2 });
			settings({ storage: { path } });
			const indexed = await run();
			assert.equal(indexed.code, 0);
			assert.deepEqual(indexed.out, [
				"Indexed 2 entries in 1 session.",
				"Search index: 1 of 1 sessions complete, 2 of 2 entries indexed (100%).",
			]);
		});

		it("ignores the storage that the settings of a project it does not trust name", async () => {
			mkdirSync(join(cwd, ".atomic"));
			writeFileSync(
				join(cwd, ".atomic", "settings.json"),
				JSON.stringify({ sessions: { storage: { dir: join(root, "project-jsonl") } } }),
			);
			assert.deepEqual((await run()).out, ["No sessions are stored here yet, so there is nothing to index."]);
		});

		it("opens a named adapter's store for sessions, and says when that store keeps no search index", async () => {
			const contexts: unknown[] = [];
			const recordingContext = async (context: unknown) => {
				contexts.push(context);
				return withoutIndex();
			};
			assert.deepEqual(await run(...throughAdapter(recordingContext)), {
				code: 0,
				out: ["the test store keeps no search index: history searches read every entry."],
				errors: [],
			});
			assert.deepEqual(await run("--json", ...throughAdapter(recordingContext)), {
				code: 0,
				out: [
					JSON.stringify({
						index: false,
						reason: "the test store keeps no search index: history searches read every entry.",
					}),
				],
				errors: [],
			});
			let closed = false;
			const unsummed = async () =>
				({
					descriptor: { adapter: "test", location: "the unsummed store" },
					searchIndex: { backlog: async () => ({ items: [] }) },
					close: async () => {
						closed = true;
					},
				}) as unknown as SessionStore;
			assert.deepEqual((await run(...throughAdapter(unsummed))).out, [
				"the unsummed store keeps no search index: history searches read every entry.",
			]);
			assert.equal(closed, true, "the command closes the store it opened");
			assert.deepEqual(
				contexts.map((context) => ({
					agentDir: (context as { agentDir: string }).agentDir,
					domain: (context as { domain: string }).domain,
				})),
				[
					{ agentDir, domain: "sessions" },
					{ agentDir, domain: "sessions" },
				],
			);
		});
	});

	describe("status", () => {
		it("shows how much the index covers, to a tenth of a percent, and whether a session indexes the rest", async () => {
			await withStore({ done: 2, behind: 4, one: 1 }, async (store) => {
				await indexSessionHistory(store, "done");
			});
			assert.deepEqual(await run("status", ...named()), {
				code: 0,
				out: [
					"Search index: 1 of 2 sessions complete, 2 of 6 entries indexed (33.3%). Sessions of one entry are not counted.",
					"Background indexing: not running. Run `atomic storage index` to index the rest now.",
				],
				errors: [],
			});
			assert.deepEqual(JSON.parse((await run("status", "--json", ...named())).out.join("\n")), {
				index: true,
				sessions: 2,
				completeSessions: 1,
				entries: 6,
				indexedEntries: 2,
				percent: 33.3,
				backgroundIndexing: "idle",
			});
			await withStore({}, async (store) => {
				assert.equal(await store.searchIndex!.claimBackfill!("another process", 60_000), true);
			});
			assert.deepEqual((await run("status", ...named())).out.slice(1), [
				"Background indexing: an Atomic session is indexing the rest now.",
			]);
			await withStore({}, async (store) => {
				await store.searchIndex!.markBackfillPaused!("another process", true, 60_000);
			});
			assert.deepEqual((await run("status", ...named())).out.slice(1), [
				"Background indexing: paused while the Atomic session that does it is busy saving entries; it goes on when that session has a second without saves.",
			]);
			assert.equal(
				JSON.parse((await run("status", "--json", ...named())).out.join("\n")).backgroundIndexing,
				"paused",
			);
		});

		it("says nothing of background indexing once every session is complete", async () => {
			await withStore({ done: 2 }, async (store) => {
				await indexSessionHistory(store, "done");
			});
			assert.deepEqual((await run("status", ...named())).out, [
				"Search index: 1 of 1 sessions complete, 2 of 2 entries indexed (100%). Sessions of one entry are not counted.",
			]);
		});

		it("counts an empty store as complete", async () => {
			await withStore({});
			assert.deepEqual((await run("status", ...named())).out, [
				"Search index: 0 of 0 sessions complete, 0 of 0 entries indexed (100%). Sessions of one entry are not counted.",
			]);
		});
	});

	describe("indexing", () => {
		it("indexes every session, saying what it indexed and how much the index covers", async () => {
			await withStore({ a: 2, b: 4 });
			assert.deepEqual(await run(...named()), {
				code: 0,
				out: [
					"Indexed 6 entries in 2 sessions.",
					"Search index: 2 of 2 sessions complete, 6 of 6 entries indexed (100%).",
				],
				errors: [FIRST_LINE],
			});
			assert.deepEqual(JSON.parse((await run("--json", ...named())).out.join("\n")), {
				index: true,
				indexedSessions: 0,
				indexedEntries: 0,
				stopped: false,
				failedSessions: [],
				coverage: { sessions: 2, completeSessions: 2, entries: 6, indexedEntries: 6, percent: 100 },
			});
		});

		it("reports a session it cannot index, goes on with the others, and exits 1", async () => {
			await withStore({ a: 2, b: 4 });
			const store = await sqliteStore({
				readEntryRange: (own) => (sessionId, query) =>
					sessionId === "b" ? Promise.reject(new Error("the disk could not be read")) : own(sessionId, query),
			});
			const result = await run("--json", ...throughAdapter(async () => store));
			assert.equal(result.code, 1);
			assert.deepEqual(result.errors, [FIRST_LINE, "Session b could not be indexed: the disk could not be read"]);
			assert.deepEqual(JSON.parse(result.out.join("\n")), {
				index: true,
				indexedSessions: 2,
				indexedEntries: 2,
				stopped: false,
				failedSessions: ["b"],
				coverage: { sessions: 2, completeSessions: 1, entries: 6, indexedEntries: 2, percent: 33.3 },
			});
		});

		it("reports its progress at most every 10 s", async () => {
			await withStore({ a: 2, b: 2, c: 2, d: 2 });
			let now = 0;
			vi.spyOn(performance, "now").mockImplementation(() => now);
			// Each write takes 5 s by this clock.
			const store = await sqliteStore({
				extend: (own) => async (sessionId, format, afterSeq, throughSeq, texts, options) => {
					const written = await own(sessionId, format, afterSeq, throughSeq, texts, options);
					if (texts.length > 0) now += 5_000;
					return written;
				},
			});
			const result = await run(...throughAdapter(async () => store));
			assert.equal(result.code, 0);
			assert.deepEqual(result.errors, [
				FIRST_LINE,
				"Indexed 4 entries in 1 session so far.",
				"Indexed 8 entries in 3 sessions so far.",
			]);
		});

		it("reports its progress as a session ends too, not only after a write", async () => {
			await withStore({ a: 2, b: 2 });
			let now = 0;
			vi.spyOn(performance, "now").mockImplementation(() => now);
			// Each read takes 5 s by this clock, and the second session's read fails.
			const read: string[] = [];
			const store = await sqliteStore({
				readEntryRange: (own) => async (sessionId, query) => {
					now += 5_000;
					if (!read.includes(sessionId)) read.push(sessionId);
					if (read.indexOf(sessionId) === 1) throw new Error("the disk could not be read");
					return own(sessionId, query);
				},
			});
			const result = await run(...throughAdapter(async () => store));
			assert.equal(result.code, 1);
			assert.deepEqual(result.errors, [
				FIRST_LINE,
				`Session ${read[1]} could not be indexed: the disk could not be read`,
				"Indexed 2 entries in 2 sessions so far.",
			]);
		});

		for (const signal of ["SIGINT", "SIGTERM"] as const)
			it(`stops after the write in progress on ${signal}, keeping what it indexed, and exits 130`, async () => {
				await withStore({ a: 2, b: 2 });
				const before = process.listeners(signal);
				const store = await sqliteStore({
					extend: (own) => async (sessionId, format, afterSeq, throughSeq, texts, options) => {
						const written = await own(sessionId, format, afterSeq, throughSeq, texts, options);
						if (texts.length > 0)
							for (const listener of process.listeners(signal)) if (!before.includes(listener)) listener(signal);
						return written;
					},
				});
				const result = await run(...throughAdapter(async () => store));
				assert.equal(result.code, 130);
				assert.deepEqual(result.out, [
					"Stopped after indexing 2 entries in 1 session. Run it again to go on.",
					"Search index: 1 of 2 sessions complete, 2 of 4 entries indexed (50%).",
				]);
				assert.deepEqual(process.listeners(signal), before, "it stops listening once it ends");
			});

		it("leaves no timer behind that keeps the process alive", async () => {
			await withStore({ a: 2 });
			const timers = () => process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
			const settled = async (most: number) => {
				for (let waited = 0; timers() > most && waited < 2_000; waited += 50)
					await new Promise((resolve) => setTimeout(resolve, 50).unref());
				return timers();
			};
			// Timers the test runner itself has running end within a moment.
			const before = await settled(0);
			assert.equal((await run(...named())).code, 0);
			assert.equal(await settled(before), before);
		});
	});
});
