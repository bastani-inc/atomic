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
import { SESSION_FORMAT_VERSION } from "../src/core/storage/session/types.js";
import { indexStoreHistory } from "../src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { type EntryMatchRequest, matchEntriesInWorker } from "../src/core/tools/history-regex-worker.js";
import { nativeSearchBindingPath } from "../src/core/tools/search-native.js";

const PROJECT = resolve("/projects/history-search-pattern-once");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const SESSIONS = 25;
const CALLS = 20;

function message(seq: number, text: string): SessionEntry {
	return {
		type: "message",
		id: `e${seq}`,
		parentId: null,
		timestamp: new Date(BASE + seq * 1000).toISOString(),
		message: { role: "user", content: text, timestamp: BASE + seq * 1000 },
	} as SessionEntry;
}

/** The match requests sent to pattern workers while `run` runs. */
async function workerRequests(run: () => Promise<void>): Promise<EntryMatchRequest[]> {
	const send = Worker.prototype.postMessage;
	const requests: EntryMatchRequest[] = [];
	const spy = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
		this: Worker,
		sent: unknown,
		transfer?: readonly Transferable[],
	) {
		const request = sent as { op?: string; request?: EntryMatchRequest } | undefined;
		if (request?.op === "match-entries" && request.request !== undefined) requests.push(request.request);
		return send.call(this, sent, transfer as never);
	});
	try {
		await run();
	} finally {
		spy.mockRestore();
	}
	return requests;
}

describe("a history:// search builds its pattern once for every session it searches", () => {
	let dir: string;
	let database: SqliteDatabase;
	let store: SqlSessionStore;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-pattern-once-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		store = await SqlSessionStore.open(database);
	});
	afterEach(async () => {
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("asks every session's pattern worker for the same pattern, so the native engine's cache builds it once", async () => {
		for (let session = 0; session < SESSIONS; session++)
			await store.create(
				{
					id: `s${session}`,
					version: SESSION_FORMAT_VERSION,
					createdAt: new Date(BASE + session).toISOString(),
					cwd: PROJECT,
				},
				Array.from({ length: 40 }, (_, index) =>
					message(index + 1, `line ${index} ${index === 7 ? `zephyr-meadow${session}` : "lorem ipsum"}`),
				),
			);
		assert.equal((await indexStoreHistory(store)).stopped, false);
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
		let output = "";
		const requests = await workerRequests(async () => {
			output =
				(await router.search!("history://sessions", {
					pattern: "zephyr-me\\w+",
					ignoreCase: false,
					literal: false,
					contextBefore: 0,
					contextAfter: 0,
				})) ?? "";
		});
		const found = new Set([...output.matchAll(/^history:\/\/sessions\/(s\d+):8: /gm)].map((match) => match[1]));
		assert.equal(found.size, SESSIONS, output);
		assert.ok(requests.length >= SESSIONS, `${requests.length} worker requests for ${SESSIONS} sessions`);
		// The native engine keeps built patterns by pattern, case and mode: one key for the whole call.
		const keys = new Set(
			requests.map(({ nativeOptions }) =>
				JSON.stringify([nativeOptions.pattern, nativeOptions.ignoreCase, nativeOptions.multiline]),
			),
		);
		assert.deepEqual([...keys], [JSON.stringify(["zephyr-me\\w+", false, false])]);
	});

	it("matches one pattern on a pattern worker request after request for a fraction of building it each time", async () => {
		const nativePath = nativeSearchBindingPath();
		assert.ok(nativePath, "the native search engine is installed");
		const chunks = [new TextEncoder().encode(JSON.stringify(message(1, "lorem ipsum dolor 12345 sit amet")))];
		const timed = async (pattern: (call: number) => string) => {
			const started = performance.now();
			for (let call = 0; call < CALLS; call++) {
				const request: EntryMatchRequest = {
					pattern: pattern(call),
					flags: "",
					ignoreCase: false,
					literal: false,
					engine: "both",
					nativePath,
					nativeOptions: {
						pattern: pattern(call),
						ignoreCase: false,
						multiline: false,
						contextBefore: 0,
						contextAfter: 0,
					},
				};
				const outcome = await matchEntriesInWorker(
					[{ seq: 1, chunks }],
					[],
					request,
					64 * 1024,
					{ before: 0, after: 0, span: 64, nextSeq: 2 },
					false,
					10_000,
				);
				assert.ok("matched" in outcome, JSON.stringify(outcome));
			}
			return performance.now() - started;
		};
		// The worker is started and loads the native engine before either run is timed.
		await timed(() => "warm\\w{2}");
		// Patterns with Unicode classes, as `\w` is, take longest to build.
		const fresh = await timed((call) => `amet${call}\\w{3}\\d{2}`);
		const repeated = await timed(() => "amet\\w{3}\\d{2}");
		assert.ok(
			repeated * 2 < fresh,
			`${CALLS} worker requests took ${repeated.toFixed(1)} ms with one pattern, ${fresh.toFixed(1)} ms with a new one each`,
		);
	});
});
