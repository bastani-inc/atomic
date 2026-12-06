import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION, type SessionRecordHeader } from "../src/core/storage/session/types.js";
import { indexSessionHistory } from "../src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import type { InternalSearchRequest } from "../src/core/tools/resource-selectors.js";

const PROJECT = resolve("/projects/search-index-notes");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");

function header(id: string, at = BASE): SessionRecordHeader {
	return { id, version: SESSION_FORMAT_VERSION, createdAt: new Date(at).toISOString(), cwd: PROJECT };
}

function entries(prefix: string, count: number, textOf: (n: number) => string): SessionEntry[] {
	return Array.from({ length: count }, (_, i) => ({
		type: "message",
		id: `${prefix}${i + 1}`,
		parentId: i === 0 ? null : `${prefix}${i}`,
		timestamp: new Date(BASE + i * 1000).toISOString(),
		message: { role: "user", content: textOf(i + 1), timestamp: BASE + i * 1000 },
	}));
}

const search = (pattern: string): InternalSearchRequest => ({
	pattern,
	ignoreCase: false,
	literal: false,
	contextBefore: 0,
	contextAfter: 0,
});

const notes = (output: string): string[] => output.split("\n").filter((line) => line.includes("search index"));

describe("history searches say when the search index can't narrow them", () => {
	let dir: string;
	let database: Awaited<ReturnType<typeof openNodeSqliteDatabase>>;
	let store: SqlSessionStore;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "history-search-index-notes-"));
		database = await openNodeSqliteDatabase(join(dir, "history.sqlite"));
		store = await SqlSessionStore.open(database);
	});
	afterEach(async () => {
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("says how many entries of a session it scanned because the index doesn't cover them yet", async () => {
		await store.create(
			header("long"),
			entries("e", 600, (n) => (n === 590 ? "the needle is here" : `ordinary entry ${n}`)),
		);
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });

		const before = (await router.search?.("history://sessions/long", search("needle"))) ?? "";
		assert.match(before, /history:\/\/sessions\/long:590: the needle is here/);
		assert.deepEqual(notes(before), [
			"history://sessions/long:0: [this search scanned 600 entries that the search index doesn't cover yet. Tip: run `atomic storage index` to index the rest of your history now, so later searches are faster; `atomic storage index status` shows coverage]",
		]);

		await indexSessionHistory(store, "long");
		const after = (await router.search?.("history://sessions/long", search("needle"))) ?? "";
		assert.match(after, /history:\/\/sessions\/long:590: the needle is here/);
		assert.deepEqual(notes(after), []);
	});

	it("adds up, across the sessions it searched, the entries it scanned that the index doesn't cover", async () => {
		await store.create(
			header("a", BASE),
			entries("a", 200, (n) => `first session ${n}`),
		);
		await store.create(
			header("b", BASE + 1),
			entries("b", 200, (n) => `second session ${n}`),
		);
		await store.create(
			header("c", BASE + 2),
			entries("c", 200, (n) => `third session ${n}`),
		);
		await indexSessionHistory(store, "c");
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });

		const output = (await router.search?.("history://sessions", search("session 7"))) ?? "";
		assert.match(output, /history:\/\/sessions\/c:7: third session 7/);
		assert.deepEqual(notes(output), [
			"history://sessions:0: [this search scanned 400 entries in 2 sessions that the search index doesn't cover yet. Tip: run `atomic storage index` to index the rest of your history now, so later searches are faster; `atomic storage index status` shows coverage]",
		]);
	});

	it("doesn't mention the index for the few newest entries it has yet to index", async () => {
		await store.create(
			header("live"),
			entries("e", 400, (n) => `entry number ${n}`),
		);
		await indexSessionHistory(store, "live");
		await store.append(
			"live",
			entries("f", 255, (n) => `entry saved later ${n}`).map((entry, i) => ({
				...entry,
				parentId: i === 0 ? "e400" : `f${i}`,
			})),
			{ expectSeq: 400 },
		);
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });

		const output = (await router.search?.("history://sessions/live", search("saved later 255"))) ?? "";
		assert.match(output, /history:\/\/sessions\/live:655: entry saved later 255/);
		assert.deepEqual(notes(output), []);
	});

	it("says the index can't narrow a pattern without 3 characters every match contains, and scans", async () => {
		await store.create(
			header("digits"),
			entries("e", 300, (n) => (n === 280 ? "code q4242 here" : `entry ${n}`)),
		);
		await indexSessionHistory(store, "digits");
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
		const unnarrowed =
			"history://sessions/digits:0: [the search index can't narrow this pattern, so this search scans every entry. Tip: include text of 3 or more characters that every match contains, so the index can narrow the search]";

		const digits = (await router.search?.("history://sessions/digits", search("q\\d{4}"))) ?? "";
		assert.match(digits, /history:\/\/sessions\/digits:280: code q4242 here/);
		assert.deepEqual(notes(digits), [unnarrowed]);

		const short = (await router.search?.("history://sessions/digits", { ...search("q4"), literal: true })) ?? "";
		assert.match(short, /history:\/\/sessions\/digits:280: code q4242 here/);
		assert.deepEqual(notes(short), [unnarrowed]);

		const literal = (await router.search?.("history://sessions/digits", search("code q\\d+"))) ?? "";
		assert.match(literal, /history:\/\/sessions\/digits:280: code q4242 here/);
		assert.deepEqual(notes(literal), []);
	});

	it("adds no line to a search that covered everything and found nothing, which the search tool reports as no matches", async () => {
		await store.create(
			header("quiet"),
			entries("e", 600, (n) => `entry ${n}`),
		);
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });

		for (const url of ["history://sessions/quiet", "history://sessions"])
			for (const pattern of ["q\\d{4}", "absent-needle"])
				assert.equal((await router.search?.(url, search(pattern))) ?? "", "", `${pattern} in ${url}`);
	});

	it("fits its note beside the matches in a small byte budget, and leaves it out of one too small for both", async () => {
		await store.create(
			header("busy"),
			entries("e", 600, (n) => (n <= 300 ? `plain entry ${n}` : `needle in entry ${n}`)),
		);
		for (const url of ["history://sessions/busy", "history://sessions"]) {
			for (const bytes of [1200, 400]) {
				const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store, budget: { bytes } });
				const output = (await router.search?.(url, search("needle"))) ?? "";
				assert.ok(Buffer.byteLength(output, "utf8") <= bytes, output);
				assert.match(output, /history:\/\/sessions\/busy:301: needle in entry 301/, `${url} in ${bytes} bytes`);
				if (bytes === 400) assert.match(output, /the byte budget ran out/, `${url} in ${bytes} bytes`);
				assert.equal(notes(output).length, bytes === 1200 ? 1 : 0, `${url} in ${bytes} bytes: ${output}`);
			}
		}
	});

	it("says nothing about an index on storage that keeps none", async () => {
		const memory = new MemorySessionStore();
		await memory.create(
			header("plain"),
			entries("e", 300, (n) => (n === 280 ? "code q4242 here" : `entry ${n}`)),
		);
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => memory });

		for (const pattern of ["q\\d{4}", "code"]) {
			const output = (await router.search?.("history://sessions/plain", search(pattern))) ?? "";
			assert.match(output, /history:\/\/sessions\/plain:280: code q4242 here/);
			assert.deepEqual(notes(output), []);
		}
	});
});
