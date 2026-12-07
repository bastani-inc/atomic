import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION } from "../src/core/storage/session/types.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";
import { BASE, entries, PROJECT, texts } from "./history-search-index-write-stores.js";

const LEASE_MS = 60_000;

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
});
