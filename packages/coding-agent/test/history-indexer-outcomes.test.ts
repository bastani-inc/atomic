/**
 * How indexing one session, and every session a store's index does not cover, ends: what it asks of the store and its
 * index, what it reports after each write, and the outcome it returns for each way a session can end.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SessionNotFoundError } from "../src/core/storage/session/errors.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionEntriesQuery,
	type SessionSearchBacklogItem,
	type SessionSearchBacklogQuery,
	type SessionSearchExtendOptions,
	type SessionSearchIndex,
	type SessionStore,
} from "../src/core/storage/session/types.js";
import {
	historyIndexBacklog,
	indexSessionHistory,
	indexStoreHistory,
	type SessionIndexResult,
} from "../src/core/tools/history-indexer.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";

const PROJECT = resolve("/projects/history-indexer-outcomes");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");

function user(id: string, content: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(BASE).toISOString(),
		message: { role: "user", content, timestamp: BASE },
	};
}

function users(count: number): SessionEntry[] {
	return Array.from({ length: count }, (_, index) => user(`e${index + 1}`, `entry ${index + 1}`));
}

type ReadEntryRange = NonNullable<SessionStore["readEntryRange"]>;
type Extend = SessionSearchIndex["extend"];

interface Recording {
	readonly store: SessionStore;
	/** Each page the indexer asked the store for. */
	readonly reads: SessionEntriesQuery[];
	/** The options of each write of text the indexer made. A write without text is not recorded. */
	readonly writes: SessionSearchExtendOptions[];
}

/**
 * `store`, recording what the indexer asks of it, with its `readEntryRange` and its index's `extend` replaced where
 * given. A replacement gets the store's own method as its first argument.
 */
function recording(
	store: SessionStore,
	replace: {
		readonly readEntryRange?: (
			own: ReadEntryRange,
			...args: Parameters<ReadEntryRange>
		) => ReturnType<ReadEntryRange>;
		readonly extend?: (own: Extend, ...args: Parameters<Extend>) => ReturnType<Extend>;
	} = {},
): Recording {
	const reads: SessionEntriesQuery[] = [];
	const writes: SessionSearchExtendOptions[] = [];
	const index = store.searchIndex!;
	const ownExtend: Extend = index.extend.bind(index);
	const ownRead: ReadEntryRange = store.readEntryRange!.bind(store);
	const recordedIndex = new Proxy(index, {
		get(target, key) {
			if (key === "extend")
				return (...args: Parameters<Extend>) => {
					if (args[4].length > 0) writes.push(args[5] ?? {});
					return replace.extend ? replace.extend(ownExtend, ...args) : ownExtend(...args);
				};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const recorded = new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return recordedIndex;
			if (key === "readEntryRange")
				return (...args: Parameters<ReadEntryRange>) => {
					reads.push(args[1]);
					return replace.readEntryRange ? replace.readEntryRange(ownRead, ...args) : ownRead(...args);
				};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { store: recorded, reads, writes };
}

/** `store` as a store without the member `key`. */
function without(store: SessionStore, key: "searchIndex" | "readEntryRange"): SessionStore {
	return new Proxy(store, {
		get(target, name) {
			if (name === key) return undefined;
			const value = Reflect.get(target, name, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe("indexing a session's history", () => {
	let dir: string;
	let database: SqliteDatabase;
	let store: SqlSessionStore;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-indexer-outcomes-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		store = await SqlSessionStore.open(database);
	});
	afterEach(async () => {
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	async function create(sessionId: string, entries: SessionEntry[]): Promise<void> {
		await store.create(
			{ id: sessionId, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			entries,
		);
	}

	async function indexedSeq(sessionId: string): Promise<number | undefined> {
		return (await store.searchIndex!.coverage(sessionId, HISTORY_TEXT_FORMAT))?.indexedSeq;
	}

	it("skips a store without a search index, and one that cannot read a range of entries", async () => {
		await create("s", users(2));
		const skipped = { sessionId: "s", outcome: "skipped", indexedSeq: 0, lastSeq: 0, addedEntries: 0 };
		assert.deepEqual(await indexSessionHistory(without(store, "searchIndex"), "s"), skipped);
		assert.deepEqual(await indexSessionHistory(without(store, "readEntryRange"), "s"), skipped);
		assert.equal(await indexedSeq("s"), 0);
	});

	it("finds a session that does not exist gone", async () => {
		assert.deepEqual(await indexSessionHistory(store, "missing"), {
			sessionId: "missing",
			outcome: "gone",
			indexedSeq: 0,
			lastSeq: 0,
			addedEntries: 0,
		});
	});

	it("skips a session of one entry that fits in one part, or that has no search text", async () => {
		await create("small", [user("e1", "hello")]);
		await create("custom", [
			{
				type: "custom",
				customType: "note",
				data: {},
				id: "c1",
				parentId: null,
				timestamp: new Date(BASE).toISOString(),
			},
		]);
		for (const sessionId of ["small", "custom"]) {
			assert.deepEqual(await indexSessionHistory(store, sessionId), {
				sessionId,
				outcome: "skipped",
				indexedSeq: 0,
				lastSeq: 1,
				addedEntries: 0,
			});
			assert.equal(await indexedSeq(sessionId), 0);
		}
	});

	it("indexes a session of one entry whose text takes more than one part, or is too large to index", async () => {
		// A part holds 4,608 characters, so the first takes two. More than 8 MiB of text is too large to index.
		await create("parts", [user("e1", "x".repeat(4_608))]);
		await create("oversized", [user("e1", `${"y".repeat(1_000)}\n`.repeat(8_400))]);
		for (const sessionId of ["parts", "oversized"]) {
			assert.deepEqual(await indexSessionHistory(store, sessionId), {
				sessionId,
				outcome: "complete",
				indexedSeq: 1,
				lastSeq: 1,
				addedEntries: 1,
			});
			assert.equal(await indexedSeq(sessionId), 1);
		}
	});

	it("tells afterWrite how many entries each write added and the characters of their search text in all its parts", async () => {
		const lines = Array.from({ length: 5 }, () => "a".repeat(1_000)).join("\n");
		await create("chars", [
			user("e1", `${"y".repeat(1_000)}\n`.repeat(8_400)),
			user("e2", "hello"),
			user("e3", lines),
		]);
		const written: { entries: number; chars: number }[] = [];
		const ended = await indexSessionHistory(store, "chars", {
			afterWrite: (entries, _elapsedMs, chars) => {
				written.push({ entries, chars });
			},
		});
		assert.equal(ended.outcome, "complete");
		// A user message's search text starts with "## 2026-11-01T00:00:00.000Z user" and a line break, 33 characters.
		// e1 is too large to index, so it has none. e2 is 33 + "hello", 38 characters. e3 is 33 + five lines of 1,000
		// characters, 5,037 characters in two parts: 4,608 from the start, and the 941 from 4,096 on.
		assert.deepEqual(
			written.reduce((sum, write) => ({ entries: sum.entries + write.entries, chars: sum.chars + write.chars })),
			{ entries: 3, chars: 38 + 4_608 + 941 },
		);
	});

	it("reports how long each write took, never more than the whole call took", async () => {
		await create("timed", users(3));
		const elapsed: number[] = [];
		const started = performance.now();
		await indexSessionHistory(store, "timed", {
			afterWrite: (_entries, elapsedMs) => {
				elapsed.push(elapsedMs);
			},
		});
		const took = performance.now() - started;
		assert.equal(elapsed.length, 1);
		assert.ok(elapsed[0]! >= 0 && elapsed[0]! <= took, `${elapsed[0]} ms of ${took} ms`);
	});

	it("asks the store for at most 1,024 entries at a time, as stored JSON, with its signal when it has one", async () => {
		await create("pages", users(1_100));
		const signal = new AbortController().signal;
		const withSignal = recording(store);
		await indexSessionHistory(withSignal.store, "pages", { signal });
		assert.deepEqual(withSignal.reads[0], {
			fromSeq: 1,
			toSeq: 1_024,
			maxChars: 262_144,
			largeEntryBytes: 262_144,
			skipTypes: ["custom", "worktree_snapshot"],
			raw: true,
			signal,
		});
		await create("unsignalled", users(1_100));
		const unsignalled = recording(store);
		await indexSessionHistory(unsignalled.store, "unsignalled");
		assert.deepEqual(unsignalled.reads[0], {
			fromSeq: 1,
			toSeq: 1_024,
			maxChars: 262_144,
			largeEntryBytes: 262_144,
			skipTypes: ["custom", "worktree_snapshot"],
			raw: true,
		});
		assert.equal(await indexedSeq("unsignalled"), 1_100);
	});

	it("passes its signal and its lease to every write, and neither when it has none", async () => {
		// Two pages each: 1,024 entries, then 76.
		await create("leased", users(1_100));
		await create("plain", users(1_100));
		assert.equal(await store.searchIndex!.claimBackfill!("holder", 60_000), true);
		const signal = new AbortController().signal;
		const leased = recording(store);
		assert.equal(
			(await indexSessionHistory(leased.store, "leased", { signal, lease: "holder" })).outcome,
			"complete",
		);
		assert.equal(leased.writes.length, 2);
		for (const options of leased.writes) {
			assert.equal(options.signal, signal);
			assert.equal(options.lease, "holder");
		}
		const plain = recording(store);
		assert.equal((await indexSessionHistory(plain.store, "plain")).outcome, "complete");
		assert.equal(plain.writes.length, 2);
		for (const options of plain.writes) {
			assert.equal("signal" in options, false);
			assert.equal("lease" in options, false);
		}
	});

	it("gives up on a session after its fourth write in a row is refused", async () => {
		await create("contended", users(2));
		const refusing = recording(store, { extend: async () => false });
		assert.deepEqual(await indexSessionHistory(refusing.store, "contended"), {
			sessionId: "contended",
			outcome: "contended",
			indexedSeq: 0,
			lastSeq: 2,
			addedEntries: 0,
		});
		assert.equal(refusing.writes.length, 4);
	});

	it("finds a session deleted while its write was refused gone", async () => {
		await create("deleted", users(2));
		const deleting = recording(store, {
			extend: async (own, sessionId, format, afterSeq, throughSeq, texts, options) => {
				if (texts.length === 0) return own(sessionId, format, afterSeq, throughSeq, texts, options);
				await store.delete(sessionId);
				return false;
			},
		});
		assert.deepEqual(await indexSessionHistory(deleting.store, "deleted"), {
			sessionId: "deleted",
			outcome: "gone",
			indexedSeq: 0,
			lastSeq: 2,
			addedEntries: 0,
		});
	});

	it("stops without reading when its signal has already aborted", async () => {
		await create("aborted", users(2));
		const controller = new AbortController();
		controller.abort(new Error("stop"));
		const recorded = recording(store);
		const ended = await indexSessionHistory(recorded.store, "aborted", { signal: controller.signal });
		assert.deepEqual(ended, { sessionId: "aborted", outcome: "stopped", indexedSeq: 0, lastSeq: 2, addedEntries: 0 });
		assert.equal(recorded.reads.length, 0);
	});

	it("stops, keeping what it wrote, when its signal aborts while a page is read", async () => {
		await create("interrupted", users(1_100));
		const controller = new AbortController();
		const interrupting = recording(store, {
			readEntryRange: (own, sessionId, query) => {
				if (query.fromSeq === 1) return own(sessionId, query);
				controller.abort(new Error("stop"));
				return Promise.reject(new Error("the read was interrupted"));
			},
		});
		assert.deepEqual(await indexSessionHistory(interrupting.store, "interrupted", { signal: controller.signal }), {
			sessionId: "interrupted",
			outcome: "stopped",
			indexedSeq: 1_024,
			lastSeq: 1_100,
			addedEntries: 1_024,
		});
		assert.equal(await indexedSeq("interrupted"), 1_024);
	});

	it("stops between pages, keeping what it wrote, when its signal aborts after a write", async () => {
		await create("paused", users(1_100));
		const controller = new AbortController();
		const recorded = recording(store);
		const ended = await indexSessionHistory(recorded.store, "paused", {
			signal: controller.signal,
			afterWrite: () => controller.abort(new Error("stop")),
		});
		assert.deepEqual(ended, {
			sessionId: "paused",
			outcome: "stopped",
			indexedSeq: 1_024,
			lastSeq: 1_100,
			addedEntries: 1_024,
		});
		assert.equal(recorded.reads.length, 1, "no page is read once the signal aborted");
		assert.equal(await indexedSeq("paused"), 1_024);
	});

	it("finds a session gone when it is deleted before its entries are read", async () => {
		await create("vanishing", users(2));
		const deleting = recording(store, {
			readEntryRange: async (_own, sessionId) => {
				await store.delete(sessionId);
				throw new SessionNotFoundError(sessionId);
			},
		});
		assert.deepEqual(await indexSessionHistory(deleting.store, "vanishing"), {
			sessionId: "vanishing",
			outcome: "gone",
			indexedSeq: 0,
			lastSeq: 2,
			addedEntries: 0,
		});
	});

	it("indexes the entries of a store that returns them parsed instead of as stored JSON", async () => {
		await create("parsed", [user("e1", "first"), user("e2", "the parsed needle")]);
		const parsing = recording(store, {
			readEntryRange: (own, sessionId, query) => own(sessionId, { ...query, raw: false }),
		});
		assert.equal((await indexSessionHistory(parsing.store, "parsed")).outcome, "complete");
		assert.deepEqual(await store.searchIndex!.candidates("parsed", [["parsed needle"]], 1, 2, 10), [2]);
	});

	it("renders the stored JSON of an older format version as that version reads", async () => {
		// Before format version 3, a custom message had the role `hookMessage`.
		await create("older", [
			user("e1", "first"),
			{
				type: "message",
				id: "e2",
				parentId: null,
				timestamp: new Date(BASE).toISOString(),
				message: { role: "hookMessage", customType: "note", content: "the hook's needle", timestamp: BASE },
			} as unknown as SessionEntry,
		]);
		const older = recording(store, {
			readEntryRange: async (own, sessionId, query) => {
				const page = await own(sessionId, query);
				return { ...page, entries: page.entries.map((item) => ({ ...item, rawFormatVersion: 2 })) };
			},
		});
		assert.equal((await indexSessionHistory(older.store, "older")).outcome, "complete");
		assert.deepEqual(await store.searchIndex!.candidates("older", [["hook's needle"]], 1, 2, 10), [2]);
	});
});

describe("the sessions an index does not cover yet", () => {
	const item = (sessionId: string, modifiedAt: string): SessionSearchBacklogItem => ({
		sessionId,
		indexedSeq: 0,
		lastSeq: 2,
		modifiedAt,
	});

	/** An index whose backlog is `pages`, recording the query of each page read. */
	function paged(pages: readonly (readonly SessionSearchBacklogItem[])[]) {
		const queries: SessionSearchBacklogQuery[] = [];
		const index = {
			backlog: async (_format: number, query: SessionSearchBacklogQuery = {}) => {
				queries.push(query);
				const at = queries.length - 1;
				return { items: pages[at]!, ...(at + 1 < pages.length ? { next: `page ${at + 2}` } : {}) };
			},
		} as unknown as SessionSearchIndex;
		return { index, queries };
	}

	it("are none for an index that cannot list them", async () => {
		assert.deepEqual(await historyIndexBacklog({} as SessionSearchIndex), []);
	});

	it("are read a page at a time, each after the last, and listed newest first, then by session id", async () => {
		const { index, queries } = paged([
			[item("c", "2026-11-01T00:00:01.000Z"), item("b", "2026-11-01T00:00:02.000Z")],
			[item("e", "2026-11-01T00:00:01.000Z"), item("a", "2026-11-01T00:00:02.000Z")],
			[item("d", "2026-11-01T00:00:03.000Z"), item("f", "2026-11-01T00:00:01.000Z")],
		]);
		const listed = await historyIndexBacklog(index);
		assert.deepEqual(
			listed.map((entry) => entry.sessionId),
			["d", "a", "b", "c", "e", "f"],
		);
		assert.deepEqual(queries, [{}, { after: "page 2" }, { after: "page 3" }]);
	});

	it("wait between pages for what the caller waits on", async () => {
		const { index } = paged([[item("a", "2026-11-01T00:00:02.000Z")], [item("b", "2026-11-01T00:00:01.000Z")]]);
		let waits = 0;
		const listed = await historyIndexBacklog(index, undefined, async () => {
			waits++;
		});
		assert.equal(listed.length, 2);
		assert.equal(waits, 1);
	});
});

describe("indexing every session a store's index does not cover", () => {
	let dir: string;
	let database: SqliteDatabase;
	let store: SqlSessionStore;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-indexer-store-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		store = await SqlSessionStore.open(database);
	});
	afterEach(async () => {
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	async function createSessions(count: number): Promise<void> {
		for (let index = 1; index <= count; index++)
			await store.create(
				{
					id: `s${index}`,
					version: SESSION_FORMAT_VERSION,
					createdAt: new Date(BASE).toISOString(),
					cwd: PROJECT,
				},
				users(2),
			);
	}

	it("indexes nothing in a store without a search index", async () => {
		await createSessions(1);
		assert.deepEqual(await indexStoreHistory(without(store, "searchIndex")), {
			sessions: 0,
			addedEntries: 0,
			stopped: false,
		});
	});

	it("stops before listing the sessions when its signal has already aborted", async () => {
		await createSessions(1);
		const controller = new AbortController();
		controller.abort(new Error("stop"));
		assert.deepEqual(await indexStoreHistory(store, { signal: controller.signal }), {
			sessions: 0,
			addedEntries: 0,
			stopped: true,
		});
	});

	it("fails with the index's own error when it cannot list the sessions", async () => {
		const failing = new Proxy(store, {
			get(target, key) {
				if (key === "searchIndex")
					return {
						...target.searchIndex!,
						backlog: () => Promise.reject(new Error("the backlog could not be read")),
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		await assert.rejects(indexStoreHistory(failing), /^Error: the backlog could not be read$/);
	});

	it("stops before the next session once its signal aborts, counting the sessions it ended", async () => {
		await createSessions(2);
		const controller = new AbortController();
		const ended: SessionIndexResult[] = [];
		const result = await indexStoreHistory(store, {
			signal: controller.signal,
			onSession: (session) => {
				ended.push(session);
				controller.abort(new Error("stop"));
			},
		});
		assert.deepEqual(result, { sessions: 1, addedEntries: 2, stopped: true });
		assert.equal(ended.length, 1);
		assert.equal(ended[0]!.outcome, "complete");
	});

	it("reports a session that fails and goes on, until five sessions in a row have failed", async () => {
		await createSessions(6);
		const failing = recording(store, {
			readEntryRange: (_own, sessionId) => Promise.reject(new Error(`${sessionId} could not be read`)),
		});
		const ended: SessionIndexResult[] = [];
		await assert.rejects(
			indexStoreHistory(failing.store, { onSession: (session) => ended.push(session) }),
			/^Error: s\d could not be read$/,
		);
		assert.equal(failing.reads.length, 5, "the sixth session was not read");
		assert.equal(ended.length, 4);
		for (const session of ended)
			assert.deepEqual(session, {
				sessionId: session.sessionId,
				outcome: "failed",
				indexedSeq: 0,
				lastSeq: 2,
				addedEntries: 0,
				error: new Error(`${session.sessionId} could not be read`),
			});
		assert.equal(new Set(ended.map((session) => session.sessionId)).size, 4);
	});

	it("never reports a session failed once its signal has aborted, however close the abort comes to the failure", async () => {
		await createSessions(1);
		// The read fails, and the signal aborts a number of microtasks later: at some number, after the session's own
		// check of the signal and before the failure is handled.
		for (let hops = 0; hops <= 40; hops++) {
			const controller = new AbortController();
			const failing = recording(store, {
				readEntryRange: () => {
					let left = hops;
					const hop = () => {
						if (left-- > 0) queueMicrotask(hop);
						else controller.abort(new Error("stop"));
					};
					hop();
					return Promise.reject(new Error("the read failed"));
				},
			});
			const ended: SessionIndexResult[] = [];
			const failedWhileStopping: string[] = [];
			const result = await indexStoreHistory(failing.store, {
				signal: controller.signal,
				onSession: (session) => {
					ended.push(session);
					if (session.outcome === "failed" && controller.signal.aborted)
						failedWhileStopping.push(session.sessionId);
				},
			});
			const when = `the abort ${hops} microtasks after the read`;
			assert.deepEqual(failedWhileStopping, [], when);
			// Stopped, unless the session ended, as failed, before the abort.
			assert.deepEqual(
				result,
				{
					sessions: ended.length,
					addedEntries: 0,
					stopped: ended.length === 0 || ended.at(-1)!.outcome === "stopped",
				},
				when,
			);
		}
	});

	it("counts the failures in a row again from a session that did not fail", async () => {
		await createSessions(9);
		// The fifth session it reads is the only one that can be read.
		const order: string[] = [];
		const failing = recording(store, {
			readEntryRange: (own, sessionId, query) => {
				if (!order.includes(sessionId)) order.push(sessionId);
				return order.indexOf(sessionId) === 4
					? own(sessionId, query)
					: Promise.reject(new Error(`${sessionId} could not be read`));
			},
		});
		const outcomes: string[] = [];
		const result = await indexStoreHistory(failing.store, { onSession: (session) => outcomes.push(session.outcome) });
		assert.deepEqual(result, { sessions: 9, addedEntries: 2, stopped: false });
		assert.deepEqual(outcomes, [
			"failed",
			"failed",
			"failed",
			"failed",
			"complete",
			"failed",
			"failed",
			"failed",
			"failed",
		]);
	});
});
