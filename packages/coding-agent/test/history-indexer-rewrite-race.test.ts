import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { LARGE_PART_CHARS } from "../src/core/storage/session/session-search-index.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionSearchIndex,
	type SessionStore,
} from "../src/core/storage/session/types.js";
import { indexSessionHistory } from "../src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";

const PROJECT = "/projects/rewrite-race";
const BASE = Date.parse("2026-11-01T00:00:00.000Z");

function session(word: string): SessionEntry[] {
	return Array.from({ length: 6 }, (_, index) => ({
		type: "message",
		id: `${word}-${index + 1}`,
		parentId: index === 0 ? null : `${word}-${index}`,
		timestamp: new Date(BASE + index * 1_000).toISOString(),
		message: { role: "user", content: `entry ${index + 1} says ${word}`, timestamp: BASE + index * 1_000 },
	}));
}

function largeSession(word: string): SessionEntry[] {
	const filler = `${"x".repeat(100)}\n`.repeat(Math.ceil((LARGE_PART_CHARS + 32_768) / 101));
	return [
		{
			type: "message",
			id: `${word}-1`,
			parentId: null,
			timestamp: new Date(BASE).toISOString(),
			message: { role: "user", content: `entry 1 says ${word}\n${filler}tail says ${word}_TAIL`, timestamp: BASE },
		},
		{
			type: "message",
			id: `${word}-2`,
			parentId: `${word}-1`,
			timestamp: new Date(BASE + 1_000).toISOString(),
			message: { role: "user", content: `entry 2 says ${word}`, timestamp: BASE + 1_000 },
		},
	];
}

/** A point an indexer stops at until the test lets it go on. */
function gate() {
	let reached!: () => void;
	let release!: () => void;
	const atGate = new Promise<void>((resolve) => {
		reached = resolve;
	});
	const open = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { reached, atGate, release, open };
}

/**
 * `store` as one indexer sees it: `beforeStart` holds its write that starts the session's index, `afterStart` holds it
 * right after that write, and `afterRead` holds it after its first read of the session's entries.
 */
function stoppable(
	store: SqlSessionStore,
	holds: {
		readonly beforeStart?: ReturnType<typeof gate>;
		readonly afterStart?: ReturnType<typeof gate>;
		readonly afterRead?: ReturnType<typeof gate>;
	},
): SessionStore {
	const index = store.searchIndex!;
	const hold = async (point: ReturnType<typeof gate> | undefined) => {
		if (point === undefined) return;
		point.reached();
		await point.open;
	};
	let read = false;
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex")
				return new Proxy(index, {
					get(inner, name) {
						if (name === "extend")
							return async (...args: Parameters<SessionSearchIndex["extend"]>) => {
								const starts = args[2] === 0 && args[3] === 0 && args[4].length === 0;
								if (starts) await hold(holds.beforeStart);
								const done = await inner.extend(...args);
								if (starts) await hold(holds.afterStart);
								return done;
							};
						const value = Reflect.get(inner, name, inner);
						return typeof value === "function" ? value.bind(inner) : value;
					},
				});
			if (key === "readEntryRange")
				return async (...args: Parameters<NonNullable<SessionStore["readEntryRange"]>>) => {
					const page = await target.readEntryRange(...args);
					if (!read) {
						read = true;
						await hold(holds.afterRead);
					}
					return page;
				};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe("history indexing while a session is rewritten", () => {
	it("never indexes text read before a rewrite under the rewritten session, when two indexers race the rewrite", async () => {
		const database = await openNodeSqliteDatabase(":memory:");
		const store = await SqlSessionStore.open(database);
		try {
			const header = {
				id: "s",
				version: SESSION_FORMAT_VERSION,
				createdAt: new Date(BASE).toISOString(),
				cwd: PROJECT,
			};
			await store.create(header, session("OLDWORD"));
			// The first indexer starts the index and reads the old entries, then waits.
			const firstRead = gate();
			const first = indexSessionHistory(stoppable(store, { afterRead: firstRead }), "s");
			await firstRead.atGate;
			// The second reads the coverage the first started, and waits at its own start of the index.
			const secondStart = gate();
			const secondStarted = gate();
			const second = indexSessionHistory(
				stoppable(store, { beforeStart: secondStart, afterStart: secondStarted }),
				"s",
			);
			await secondStart.atGate;
			// The session is rewritten, which forgets its index.
			await store.replace("s", header, session("NEWWORD"), { expectSeq: 6 });
			// The second starts the index again, then the first writes what it read before the rewrite.
			secondStart.release();
			await secondStarted.atGate;
			firstRead.release();
			await first;
			secondStarted.release();
			await second;
			assert.equal((await indexSessionHistory(store, "s")).outcome, "complete");

			const history = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
			const search = async (pattern: string) =>
				(await history.search?.("history://sessions/s", {
					pattern,
					ignoreCase: false,
					literal: true,
					contextBefore: 0,
					contextAfter: 0,
				})) ?? "";
			assert.match(await search("NEWWORD"), /history:\/\/sessions\/s:1: .*NEWWORD/);
			assert.doesNotMatch(await search("OLDWORD"), /history:\/\/sessions\/s:\d+:/);
		} finally {
			await store.close();
			await database.close();
		}
	}, 60_000);

	it("never indexes text read before a delete and re-create under the recreated session, when two indexers race it", async () => {
		const database = await openNodeSqliteDatabase(":memory:");
		const store = await SqlSessionStore.open(database);
		try {
			const header = {
				id: "s",
				version: SESSION_FORMAT_VERSION,
				createdAt: new Date(BASE).toISOString(),
				cwd: PROJECT,
			};
			await store.create(header, session("OLDWORD"));
			const firstRead = gate();
			const first = indexSessionHistory(stoppable(store, { afterRead: firstRead }), "s");
			await firstRead.atGate;
			const secondStart = gate();
			const secondStarted = gate();
			const second = indexSessionHistory(
				stoppable(store, { beforeStart: secondStart, afterStart: secondStarted }),
				"s",
			);
			await secondStart.atGate;
			await store.delete("s");
			await store.create(header, session("NEWWORD"));
			secondStart.release();
			await secondStarted.atGate;
			firstRead.release();
			await first;
			secondStarted.release();
			await second;
			assert.equal((await indexSessionHistory(store, "s")).outcome, "complete");

			const history = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
			const search = async (pattern: string) =>
				(await history.search?.("history://sessions/s", {
					pattern,
					ignoreCase: false,
					literal: true,
					contextBefore: 0,
					contextAfter: 0,
				})) ?? "";
			assert.match(await search("NEWWORD"), /history:\/\/sessions\/s:1: .*NEWWORD/);
			assert.doesNotMatch(await search("OLDWORD"), /history:\/\/sessions\/s:\d+:/);
		} finally {
			await store.close();
			await database.close();
		}
	}, 60_000);

	it("never indexes text read before a rewrite on the multi-transaction path, when two indexers race the rewrite", async () => {
		const database = await openNodeSqliteDatabase(":memory:");
		const store = await SqlSessionStore.open(database);
		try {
			const header = {
				id: "s",
				version: SESSION_FORMAT_VERSION,
				createdAt: new Date(BASE).toISOString(),
				cwd: PROJECT,
			};
			await store.create(header, largeSession("OLDLARGE"));
			const firstRead = gate();
			const first = indexSessionHistory(stoppable(store, { afterRead: firstRead }), "s");
			await firstRead.atGate;
			const secondStart = gate();
			const secondStarted = gate();
			const second = indexSessionHistory(
				stoppable(store, { beforeStart: secondStart, afterStart: secondStarted }),
				"s",
			);
			await secondStart.atGate;
			await store.replace("s", header, largeSession("NEWLARGE"), { expectSeq: 2 });
			secondStart.release();
			await secondStarted.atGate;
			firstRead.release();
			await first;
			secondStarted.release();
			await second;
			assert.equal((await indexSessionHistory(store, "s")).outcome, "complete");

			const history = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
			const search = async (pattern: string) =>
				(await history.search?.("history://sessions/s", {
					pattern,
					ignoreCase: false,
					literal: true,
					contextBefore: 0,
					contextAfter: 0,
				})) ?? "";
			assert.match(await search("NEWLARGE"), /history:\/\/sessions\/s:1: .*NEWLARGE/);
			assert.match(await search("NEWLARGE_TAIL"), /history:\/\/sessions\/s:1: .*NEWLARGE_TAIL/);
			assert.doesNotMatch(await search("OLDLARGE"), /history:\/\/sessions\/s:\d+:/);
			assert.doesNotMatch(await search("OLDLARGE_TAIL"), /history:\/\/sessions\/s:\d+:/);
		} finally {
			await store.close();
			await database.close();
		}
	}, 60_000);

	it("refuses to start a forgotten index with a generation and no revision, on both single- and multi-transaction writes", async () => {
		const database = await openNodeSqliteDatabase(":memory:");
		const store = await SqlSessionStore.open(database);
		try {
			const header = {
				id: "s",
				version: SESSION_FORMAT_VERSION,
				createdAt: new Date(BASE).toISOString(),
				cwd: PROJECT,
			};
			await store.create(header, session("OLDWORD"));
			const index = store.searchIndex!;
			const beforeRewrite = await index.coverage("s", HISTORY_TEXT_FORMAT);
			assert.ok(beforeRewrite?.generation);
			await store.replace("s", header, session("NEWWORD"), { expectSeq: 6 });

			const singleRefused = await index.extend("s", HISTORY_TEXT_FORMAT, 0, 1, [{ seq: 1, text: "OLDWORD" }], {
				generation: beforeRewrite.generation,
			});
			assert.equal(singleRefused, false);
			assert.equal((await index.coverage("s", HISTORY_TEXT_FORMAT))?.indexedSeq, 0);

			const largeStale = [
				{
					seq: 1,
					parts: [`OLDWORD ${"a".repeat(LARGE_PART_CHARS)}`, `OLDWORD_TAIL ${"b".repeat(LARGE_PART_CHARS)}`],
					wholeParts: true,
				},
			];
			const multiRefused = await index.extend("s", HISTORY_TEXT_FORMAT, 0, 1, largeStale, {
				generation: beforeRewrite.generation,
			});
			assert.equal(multiRefused, false);
			assert.equal((await index.coverage("s", HISTORY_TEXT_FORMAT))?.indexedSeq, 0);

			const multiStaleRev = await index.extend("s", HISTORY_TEXT_FORMAT, 0, 1, largeStale, {
				generation: beforeRewrite.generation,
				revision: beforeRewrite.revision,
			});
			assert.equal(multiStaleRev, false);
			assert.equal((await index.coverage("s", HISTORY_TEXT_FORMAT))?.indexedSeq, 0);
			assert.deepEqual(await index.candidates("s", [["OLDWORD"]], 1, 6, 64), []);

			const afterRewrite = await index.coverage("s", HISTORY_TEXT_FORMAT);
			assert.ok(afterRewrite?.generation && afterRewrite?.revision);
			const largeFresh = [
				{
					seq: 1,
					parts: [`NEWWORD ${"c".repeat(LARGE_PART_CHARS)}`, `NEWWORD_TAIL ${"d".repeat(LARGE_PART_CHARS)}`],
					wholeParts: true,
				},
			];
			const multiAccepted = await index.extend("s", HISTORY_TEXT_FORMAT, 0, 1, largeFresh, {
				generation: afterRewrite.generation,
				revision: afterRewrite.revision,
			});
			assert.equal(multiAccepted, true);
			assert.equal((await index.coverage("s", HISTORY_TEXT_FORMAT))?.indexedSeq, 1);
			assert.deepEqual(await index.candidates("s", [["NEWWORD"]], 1, 6, 64), [1]);
			assert.deepEqual(await index.candidates("s", [["NEWWORD_TAIL"]], 1, 6, 64), [1]);
			assert.deepEqual(await index.candidates("s", [["OLDWORD"]], 1, 6, 64), []);
		} finally {
			await store.close();
			await database.close();
		}
	}, 60_000);
});
