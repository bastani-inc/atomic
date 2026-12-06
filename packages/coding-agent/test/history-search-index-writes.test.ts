/**
 * What a write to a session's search index must refuse: a writer whose catch-up lease is gone, and a writer that starts
 * behind what the index already holds. A refused write leaves the index as it was.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION, type SessionSearchText } from "../src/core/storage/session/types.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";

const PROJECT = resolve("/projects/history-search-index-writes");
const BASE = Date.parse("2026-12-01T00:00:00.000Z");
const LEASE_MS = 60_000;

function entries(count: number): SessionEntry[] {
	return Array.from({ length: count }, (_, index) => ({
		type: "message",
		id: `e${index + 1}`,
		parentId: null,
		timestamp: new Date(BASE + index * 1000).toISOString(),
		message: { role: "user", content: `entry ${index + 1} needle-${index + 1}`, timestamp: BASE + index * 1000 },
	}));
}

/** Search texts for entries `from` to `through`. */
function texts(from: number, through: number): SessionSearchText[] {
	return Array.from({ length: through - from + 1 }, (_, index) => ({
		seq: from + index,
		text: `entry ${from + index} needle-${from + index}`,
	}));
}

describe("writes to a session's search index", () => {
	let dir: string;
	let database: SqliteDatabase;
	let store: SqlSessionStore;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-index-writes-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		store = await SqlSessionStore.open(database);
		await store.create(
			{ id: "s", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			entries(20),
		);
	});
	afterEach(async () => {
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	async function indexedSeq(): Promise<number | undefined> {
		return (await store.searchIndex!.coverage("s", HISTORY_TEXT_FORMAT))?.indexedSeq;
	}

	it("refuses a write from a holder whose catch-up lease ran out or passed to another", async () => {
		const index = store.searchIndex!;
		assert.equal(await index.claimBackfill!("a", LEASE_MS), true);
		await database.run("UPDATE session_search_lease SET expires_at = 0 WHERE name = 'backfill'");
		assert.equal(
			await index.extend("s", HISTORY_TEXT_FORMAT, 0, 10, texts(1, 10), { lease: "a" }),
			false,
			"a lease that ran out",
		);
		assert.equal(await indexedSeq(), 0);
		assert.equal(await index.claimBackfill!("b", LEASE_MS), true);
		assert.equal(
			await index.extend("s", HISTORY_TEXT_FORMAT, 0, 10, texts(1, 10), { lease: "a" }),
			false,
			"a lease another holder took",
		);
		assert.equal(await indexedSeq(), 0);
		assert.equal(await index.extend("s", HISTORY_TEXT_FORMAT, 0, 10, texts(1, 10), { lease: "b" }), true);
		assert.equal(await indexedSeq(), 10);
	});

	it("refuses a write that starts behind or ahead of what the index holds, and keeps it", async () => {
		const index = store.searchIndex!;
		assert.equal(await index.extend("s", HISTORY_TEXT_FORMAT, 0, 15, texts(1, 15)), true);
		assert.equal(await indexedSeq(), 15);
		// A late writer that read the index at entry 10, with text the index doesn't hold for those entries.
		const late: SessionSearchText[] = [
			{ seq: 11, text: "stale-copy of entry 11" },
			{ seq: 12, text: "stale-copy of entry 12" },
		];
		assert.equal(await index.extend("s", HISTORY_TEXT_FORMAT, 10, 12, late), false, "behind");
		assert.equal(await indexedSeq(), 15, "the index doesn't move back");
		assert.deepEqual(await index.candidates("s", [["stale-copy"]], 1, 20, 64), [], "the late text isn't indexed");
		// A writer that skips entries.
		assert.equal(await index.extend("s", HISTORY_TEXT_FORMAT, 17, 20, texts(18, 20)), false, "ahead");
		assert.equal(await indexedSeq(), 15);
		assert.equal(await index.extend("s", HISTORY_TEXT_FORMAT, 15, 20, texts(16, 20)), true);
		assert.equal(await indexedSeq(), 20);
		assert.deepEqual(await index.candidates("s", [["needle-12"]], 1, 20, 64), [12], "entry 12 keeps its text");
	});

	it("of two writes from the same position, keeps exactly one", async () => {
		const index = store.searchIndex!;
		const results = await Promise.all([
			index.extend("s", HISTORY_TEXT_FORMAT, 0, 10, texts(1, 10)),
			index.extend("s", HISTORY_TEXT_FORMAT, 0, 12, texts(1, 12)),
		]);
		assert.equal(results.filter(Boolean).length, 1, `one write wins: ${JSON.stringify(results)}`);
		assert.equal(await indexedSeq(), results[0] ? 10 : 12);
	});
});
