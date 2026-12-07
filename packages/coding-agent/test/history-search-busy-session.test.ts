import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase, SqliteExecutor } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionEntriesQuery,
	type SessionStore,
} from "../src/core/storage/session/types.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";

const PROJECT = resolve("/projects/history-busy-session");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
/** How long each save of the busy session holds its transaction open, as a writer busy with other work answers it. */
const SAVE_MS = 250;
const WIDE_BUDGET = { bytes: 8_000_000, rows: 50_000_000, timeMs: 120_000 };

function entry(id: string, at: number, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(at).toISOString(),
		message: { role: "user", content: text, timestamp: at },
	};
}

describe("a history search of a session that keeps saving", () => {
	let dir: string;
	let database: SqliteDatabase;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-busy-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
	});
	afterEach(async () => {
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("waits for the session's saves in flight once, not before every page it reads", async () => {
		// Saves that hold their transaction open for SAVE_MS once `slow` is set.
		let slow = false;
		const slowed = new Proxy(database, {
			get(target, key) {
				if (key === "transaction")
					return <T>(
						body: (tx: SqliteExecutor) => Promise<T>,
						options?: Parameters<SqliteDatabase["transaction"]>[1],
					) =>
						target.transaction(async (tx) => {
							const result = await body(tx);
							if (slow) await sleep(SAVE_MS);
							return result;
						}, options);
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const store = await SqlSessionStore.open(slowed);
		try {
			// 1,500 entries of about 1 KB: a search for a word none of them holds reads the session page after page.
			const filler = "lorem ipsum dolor ".repeat(56);
			await store.create(
				{ id: "busy", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
				Array.from({ length: 1_500 }, (_, index) => entry(`busy-${index + 1}`, BASE + index, `${filler}${index}`)),
			);
			let pages = 0;
			const counted: SessionStore = new Proxy(store, {
				get(target, key) {
					if (key === "readEntryRange")
						return (sessionId: string, query: SessionEntriesQuery) => {
							pages++;
							return target.readEntryRange!(sessionId, query);
						};
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => counted, budget: WIDE_BUDGET });
			const request = { pattern: "zephyr", ignoreCase: false, literal: false, contextBefore: 0, contextAfter: 0 };

			let started = performance.now();
			await router.search!("history://sessions/busy", request);
			const quietMs = performance.now() - started;
			const quietPages = pages;
			assert.ok(quietPages >= 20, `the search read the session in ${quietPages} pages`);

			// The same search while the session saves back to back, each save holding its transaction for SAVE_MS.
			slow = true;
			let saved = 1_500;
			let saving = true;
			const saves = (async () => {
				while (saving) {
					await store.append("busy", [entry(`busy-${saved + 1}`, BASE + saved, "a new save")], {
						expectSeq: saved,
					});
					saved++;
				}
			})();
			await sleep(50);
			pages = 0;
			started = performance.now();
			try {
				await router.search!("history://sessions/busy", request);
			} finally {
				saving = false;
				await saves;
			}
			const busyMs = performance.now() - started;
			assert.ok(pages >= quietPages, `the search read ${pages} pages`);
			// A few waits for the save in flight, as the call reads the session's row, its index coverage and its first page,
			// not one before every page, which would come to about a save for each of 20 and more pages.
			assert.ok(
				busyMs < quietMs + 6 * SAVE_MS,
				`the search took ${Math.round(busyMs)} ms over ${pages} pages, against ${Math.round(quietMs)} ms with no save in flight`,
			);
		} finally {
			slow = false;
			await store.close();
		}
	}, 120_000);
});
