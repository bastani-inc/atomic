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
import type { InternalResourceContext, InternalSearchRequest } from "../src/core/tools/resource-selectors.js";
import { createSearchToolDefinition } from "../src/core/tools/search.js";

const PROJECT = resolve("/projects/history-search-fills-page");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");

function userEntry(seq: number, text: string): SessionEntry {
	return {
		type: "message",
		id: `e${seq}`,
		parentId: null,
		timestamp: new Date(BASE + seq * 1000).toISOString(),
		message: { role: "user", content: text, timestamp: BASE + seq * 1000 },
	} as SessionEntry;
}

/** Entry 3 holds 400 lines with `needle`; entries 1, 2, 4 and 5 hold one each. */
function sessionEntries(): SessionEntry[] {
	const many = Array.from(
		{ length: 400 },
		(_, line) =>
			`step ${line + 1}: needle found in packages/app/src/module-${line}.ts while the release build checked its output`,
	).join("\n");
	return [
		userEntry(1, "first needle"),
		userEntry(2, "second needle"),
		userEntry(3, many),
		userEntry(4, "fourth needle"),
		userEntry(5, "fifth needle"),
	];
}

function request(context = 0): InternalSearchRequest {
	return { pattern: "needle", ignoreCase: false, literal: false, contextBefore: context, contextAfter: 0 };
}

function continuation(text: string): string | undefined {
	return /continue with (history:\/\/\S+?)\]?$/m.exec(text)?.[1];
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

describe("history:// searches of one session fill their page", () => {
	let dir: string;
	let database: SqliteDatabase;
	let store: SqlSessionStore;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-fills-page-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		store = await SqlSessionStore.open(database);
		await store.create(
			{ id: "many", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			sessionEntries(),
		);
		await store.create(
			{ id: "other", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE - 1).toISOString(), cwd: PROJECT },
			[userEntry(1, "a needle elsewhere")],
		);
	});
	afterEach(async () => {
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	async function searchAll(sessionStore: SessionStore, context = 0): Promise<string[]> {
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => sessionStore });
		const pages: string[] = [];
		for (let url: string | undefined = "history://sessions/many"; url !== undefined && pages.length < 50; ) {
			const page = (await router.search!(url, request(context))) ?? "";
			pages.push(page);
			url = continuation(page);
		}
		return pages;
	}

	it("shows an entry's 400 matching lines in at most 3 calls, each page within its byte budget", async () => {
		const pages = await searchAll(withoutIndex(store));
		assert.ok(pages.length <= 3, `${pages.length} calls`);
		for (const page of pages) assert.ok(Buffer.byteLength(page) <= 40_000, `${Buffer.byteLength(page)} bytes`);
		const shown = pages.flatMap((page) =>
			page.split("\n").filter((line) => /^history:\/\/sessions\/many:[1-9]\d*: /.test(line)),
		);
		assert.equal(shown.length, 404);
		assert.equal(new Set(shown).size, 404, "no line is shown twice");
		assert.deepEqual(
			shown.filter((line) => !line.startsWith("history://sessions/many:3: ")),
			[
				"history://sessions/many:1: first needle",
				"history://sessions/many:2: second needle",
				"history://sessions/many:4: fourth needle",
				"history://sessions/many:5: fifth needle",
			],
		);
	});

	it("shows them through the search tool in at most 3 calls, without dropping any", async () => {
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => withoutIndex(store) });
		const ctx = { internalResourceRouter: router, cwd: PROJECT } as InternalResourceContext;
		const tool = createSearchToolDefinition(PROJECT);
		const outputs: string[] = [];
		for (let paths: string | undefined = "history://sessions/many"; paths !== undefined && outputs.length < 50; ) {
			const result = await tool.execute("search", { pattern: "needle", paths }, undefined, undefined, ctx as never);
			const output = result.content.map((block) => ("text" in block ? block.text : "")).join("\n");
			outputs.push(output);
			paths = continuation(output);
		}
		assert.ok(outputs.length <= 3, `${outputs.length} calls`);
		const shown = outputs.flatMap((output) =>
			output.split("\n").filter((line) => /^history:\/\/sessions\/many:[1-9]\d*: /.test(line)),
		);
		assert.equal(new Set(shown).size, 404);
		assert.match(
			outputs[0]!,
			/^history:\/\/sessions\/many:0: \[\+\d+ more in entry 3; read history:\/\/sessions\/many\?cursor=3\.\d+:3-3 for them\]$/m,
		);
	});

	it("ends a page that stops among one entry's matching lines with how many are left and where to read them", async () => {
		const [first] = await searchAll(withoutIndex(store));
		const lines = first!.split("\n");
		const shownInEntry = lines.filter((line) => line.startsWith("history://sessions/many:3: ")).length;
		assert.ok(shownInEntry > 0 && shownInEntry < 400, `${shownInEntry} of entry 3's lines on the first page`);
		assert.equal(
			lines.at(-1),
			`history://sessions/many:0: [+${400 - shownInEntry} more in entry 3; read history://sessions/many?cursor=3.${shownInEntry + 1}:3-3 for them]`,
		);
		assert.match(lines[0]!, new RegExp(`continue with history://sessions/many\\?cursor=3\\.${shownInEntry}\\]$`));
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
		// Followed as written, through the read's own continue URLs, the note's URL reads exactly the lines not shown.
		const read: string[] = [];
		for (let url: string | undefined = /; read (\S+) for them\]$/.exec(lines.at(-1)!)![1]; url !== undefined; ) {
			const page = (await router.read!(url, {})) ?? "";
			assert.match(page, /^# session many entries 3-3 of 5\n/);
			read.push(...page.split("\n").filter((line) => line.startsWith("step ")));
			url = /continue with (history:\/\/\S+?)\]$/m.exec(page)?.[1];
		}
		assert.deepEqual(
			read,
			Array.from(
				{ length: 400 - shownInEntry },
				(_, index) =>
					`step ${shownInEntry + index + 1}: needle found in packages/app/src/module-${shownInEntry + index}.ts while the release build checked its output`,
			),
		);
	});

	it("keeps the search index's note on a page that ends among one entry's matching lines", async () => {
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
		// No 3 characters every match contains: the index can't narrow it, and the page says so.
		const page = (await router.search!("history://sessions/many", { ...request(), pattern: "ne\\w{2}le" })) ?? "";
		const lines = page.split("\n");
		assert.ok(Buffer.byteLength(page) <= 40_000, `${Buffer.byteLength(page)} bytes`);
		assert.match(lines[0]!, /continue with history:\/\/sessions\/many\?cursor=3\.\d+\]$/);
		assert.equal(
			lines[1],
			"history://sessions/many:0: [the search index can't narrow this pattern, so this search scans every entry. Tip: include text of 3 or more characters that every match contains, so the index can narrow the search]",
		);
		assert.equal(lines[2], "history://sessions/many:1: first needle");
		assert.match(lines.at(-1)!, /^history:\/\/sessions\/many:0: \[\+\d+ more in entry 3; read \S+ for them\]$/);
	});

	it("answers with the index exactly as a scan does", async () => {
		assert.equal((await indexStoreHistory(store)).stopped, false);
		// A store with a search index keeps room on each page for a note about the index, so its pages can end a few
		// lines sooner than a scan's: the lines they show, in order, are the same.
		const shown = (pages: readonly string[]) =>
			pages.flatMap((page) =>
				page.split("\n").filter((line) => /^history:\/\/sessions\/many:[1-9]\d*[:-] /.test(line)),
			);
		for (const context of [0, 2]) {
			const indexed = shown(await searchAll(store, context));
			assert.ok(indexed.length >= 404, `${indexed.length} lines`);
			assert.deepEqual(indexed, shown(await searchAll(withoutIndex(store), context)));
		}
	});

	it("still shows at most 10 matches per session when it searches many sessions, and its note's URL shows the rest", async () => {
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => withoutIndex(store) });
		const page = (await router.search!("history://sessions", request())) ?? "";
		const shown = (text: string) =>
			text.split("\n").filter((line) => /^history:\/\/sessions\/many:[1-9]\d*: /.test(line));
		assert.equal(shown(page).length, 10);
		assert.match(page, /^history:\/\/sessions\/other:1: a needle elsewhere$/m);
		const note = /\[\+394 more in this session; search (\S+) for them\]/.exec(page);
		assert.equal(note?.[1], "history://sessions/many?cursor=3.8");
		const rest: string[] = [];
		for (let url: string | undefined = note![1]; url !== undefined && rest.length < 1_000; ) {
			const next = (await router.search!(url, request())) ?? "";
			rest.push(...shown(next));
			url = continuation(next);
		}
		assert.equal(rest.length, 394);
		assert.equal(
			rest[0],
			"history://sessions/many:3: step 9: needle found in packages/app/src/module-8.ts while the release build checked its output",
		);
		assert.deepEqual(new Set([...shown(page), ...rest]).size, 404);
	});
});
