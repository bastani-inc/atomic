import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import type { SessionSearchIndex, SessionStore } from "../src/core/storage/session/types.js";
import { indexSessionHistory, startHistoryIndexing } from "../src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import {
	BASE,
	coverageOf,
	header,
	PROJECT,
	random,
	randomSession,
	search,
	WIDE_BUDGET,
} from "./history-indexer-stores.js";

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
});
