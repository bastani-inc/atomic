import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	type LegacyEntryRow,
	sweepLegacySessionInSql,
} from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import { createLegacySqlSweepAdapter } from "../../packages/coding-agent/src/core/snapshots/legacy-sql-adapter.js";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { insertLegacySession, LEGACY_SNAPSHOT_SQLITE_SCHEMA } from "../helpers/legacy-snapshot-store.js";

const at = "2026-11-01T00:00:00.000Z";
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function legacyDatabase(): Promise<SqliteDatabase> {
	const directory = mkdtempSync(join(tmpdir(), "atomic-legacy-rewrite-guard-"));
	const db = await openNodeSqliteDatabase(join(directory, "sessions.sqlite"));
	cleanups.push(async () => {
		await db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	await db.exec(LEGACY_SNAPSHOT_SQLITE_SCHEMA);
	await insertLegacySession(db, "s", at, { lastSeq: 1 });
	return db;
}

const fullEntry = JSON.stringify({
	type: "worktree_snapshot",
	id: "w1",
	parentId: null,
	timestamp: at,
	root: "/repo",
	snapshotId: "legacy-1",
});

/** A 0.10.31 snapshot entry too large for one row: a stub in the row, and the whole entry in two chunks. */
async function insertChunkedEntry(db: SqliteDatabase): Promise<void> {
	const bytes = Buffer.from(fullEntry, "utf8");
	const mid = Math.floor(bytes.byteLength / 2);
	await db.run(
		"INSERT INTO session_entries VALUES ('s', 1, 'w1', ?, 2)",
		JSON.stringify({ type: "worktree_snapshot", id: "w1", parentId: null }),
	);
	await db.run("INSERT INTO session_entry_chunks VALUES ('s', 1, 0, ?)", bytes.subarray(0, mid));
	await db.run("INSERT INTO session_entry_chunks VALUES ('s', 1, 1, ?)", bytes.subarray(mid));
}

async function readOldEntries(db: SqliteDatabase): Promise<readonly LegacyEntryRow[]> {
	const page = await createLegacySqlSweepAdapter(db).transaction((tx) => tx.selectLegacyEntriesAfter("s", -1, 10));
	return page.entries;
}

async function replace(db: SqliteDatabase, rows: readonly LegacyEntryRow[]): Promise<number> {
	return (await createLegacySqlSweepAdapter(db).transaction((tx) => tx.tombstoneEntries("s", rows))).replaced;
}

async function entryType(db: SqliteDatabase): Promise<string | undefined> {
	const row = await db.get<{ entry_json: string }>("SELECT entry_json FROM session_entries WHERE seq = 1");
	if (row === undefined) return undefined;
	const entry = JSON.parse(row.entry_json) as { type: string; customType?: string };
	return entry.customType ?? entry.type;
}

describe("replacing a 0.10.31 snapshot entry that is stored in chunks", () => {
	test("replaces it while its row and chunks hold what was read", async () => {
		const db = await legacyDatabase();
		await insertChunkedEntry(db);
		const rows = await readOldEntries(db);
		assert.deepEqual(
			rows.map((row) => [row.id, row.timestamp]),
			[["w1", at]],
			"the entry is read from its chunks",
		);
		assert.equal(await replace(db, rows), 1);
		assert.equal(await entryType(db), "atomic.snapshot.removed");
		assert.equal((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM session_entry_chunks"))?.n, 0);
	});

	test("leaves an entry whose chunks another writer replaced since it was read", async () => {
		const db = await legacyDatabase();
		await insertChunkedEntry(db);
		const rows = await readOldEntries(db);
		// A writer puts another entry with the same id and stub in its place: only the chunks differ.
		const other = Buffer.from(fullEntry.replace("legacy-1", "legacy-2"), "utf8");
		await db.run("DELETE FROM session_entry_chunks WHERE session_id = 's' AND seq = 1");
		await db.run("INSERT INTO session_entry_chunks VALUES ('s', 1, 0, ?)", other.subarray(0, 10));
		await db.run("INSERT INTO session_entry_chunks VALUES ('s', 1, 1, ?)", other.subarray(10));
		assert.equal(await replace(db, rows), 0);
		assert.equal(await entryType(db), "worktree_snapshot");
	});

	test("leaves an entry whose row is gone since it was read", async () => {
		const db = await legacyDatabase();
		await insertChunkedEntry(db);
		const rows = await readOldEntries(db);
		await db.run("DELETE FROM session_entries WHERE session_id = 's' AND seq = 1");
		assert.equal(await replace(db, rows), 0);
		assert.equal(await entryType(db), undefined);
	});
});

describe("where the background clearing stands, as an earlier Atomic's progress table records it", () => {
	async function stateAfter(rows: readonly (readonly [string, number, number])[]) {
		const db = await legacyDatabase();
		for (const [source, watermark, through] of rows) {
			await db.run("INSERT INTO snapshot_index_sources VALUES (?, ?, ?)", source, watermark, through);
		}
		return createLegacySqlSweepAdapter(db).readState();
	}

	test("no walk is in progress until one is recorded", async () => {
		const state = await stateAfter([]);
		assert.equal(state.persisted, true);
		assert.equal(state.cycle, undefined);
		assert.equal(state.clean, undefined);
	});

	test("a walk in progress counts the entries it left only when that count is from the same walk", async () => {
		assert.deepEqual(
			(
				await stateAfter([
					["atomic-legacy-sweep:cycle", 100, 40],
					["atomic-legacy-sweep:skipped", 100, 3],
				])
			).cycle,
			{ startedAt: 100, cursor: 40, skipped: 3 },
		);
		assert.deepEqual(
			(
				await stateAfter([
					["atomic-legacy-sweep:cycle", 100, 40],
					["atomic-legacy-sweep:skipped", 99, 3],
				])
			).cycle,
			{ startedAt: 100, cursor: 40, skipped: 0 },
			"a count left by an earlier walk",
		);
	});

	test("the last clean walk is reported with its start and end", async () => {
		assert.deepEqual((await stateAfter([["atomic-legacy-sweep:clean", 50, 60]])).clean, {
			startedAt: 50,
			completedAt: 60,
		});
	});
});

describe("clearing a session that holds no old snapshot entry", () => {
	test("replaces nothing and touches no session", async () => {
		const db = await legacyDatabase();
		await db.run(
			"INSERT INTO session_entries VALUES ('s', 1, 'm1', ?, 0)",
			JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: at }),
		);
		assert.deepEqual(await sweepLegacySessionInSql(createLegacySqlSweepAdapter(db), "s"), {
			tombstonedEntries: 0,
			sessionsTouched: 0,
			deletedBlobs: 0,
			touchedSessionIds: [],
		});
	});
});

describe("clearing what an earlier Atomic's snapshots left once no old entry is left", () => {
	const count = async (db: SqliteDatabase, table: string) =>
		Number((await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))?.n);

	async function withLeftovers(options: { readonly oldEntry: boolean; readonly links?: boolean }) {
		const db = await legacyDatabase();
		if (options.oldEntry) await db.run("INSERT INTO session_entries VALUES ('s', 1, 'w1', ?, 0)", fullEntry);
		await db.run("INSERT INTO snapshot_session_records VALUES ('s', 1, 'legacy-1', 'h1')");
		await db.run("INSERT INTO snapshot_run_refs VALUES ('run-1', 'h1')");
		await db.run("INSERT INTO snapshot_blob_chunks VALUES ('h2', 0, X'00')");
		await db.run("INSERT INTO snapshot_index_sources VALUES ('atomic-legacy-sweep:cycle', 5, 6)");
		if (options.links === true) await db.run("INSERT INTO snapshot_session_links VALUES ('s', 2, 'p2', NULL)");
		return db;
	}

	test("keeps everything while an index row still names an old entry", async () => {
		const db = await withLeftovers({ oldEntry: true });
		assert.equal(await createLegacySqlSweepAdapter(db).clearLeftoversWhenNoOldEntries(), false);
		assert.deepEqual([await count(db, "snapshot_session_records"), await count(db, "snapshot_run_refs")], [1, 1]);
	});

	test("with no old entry left, removes index rows, run references, chunks of no blob, and old progress rows", async () => {
		const db = await withLeftovers({ oldEntry: false });
		assert.equal(await createLegacySqlSweepAdapter(db).clearLeftoversWhenNoOldEntries(), true);
		assert.deepEqual(
			[
				await count(db, "snapshot_session_records"),
				await count(db, "snapshot_run_refs"),
				await count(db, "snapshot_blob_chunks"),
			],
			[0, 0, 0],
		);
		assert.deepEqual(
			(await db.all<{ source: string }>("SELECT source FROM snapshot_index_sources ORDER BY source")).map(
				(row) => row.source,
			),
			["atomic-legacy-sweep:cycle"],
		);
	});

	test("keeps the entries' progress row while session links remain", async () => {
		const db = await withLeftovers({ oldEntry: false, links: true });
		await createLegacySqlSweepAdapter(db).clearLeftoversWhenNoOldEntries();
		assert.deepEqual(
			(await db.all<{ source: string }>("SELECT source FROM snapshot_index_sources ORDER BY source")).map(
				(row) => row.source,
			),
			["atomic-legacy-sweep:cycle", "session-entries"],
		);
	});

	test("a store without the old collection table takes and gives back the collection lease freely", async () => {
		const db = await legacyDatabase();
		await db.run("DROP TABLE snapshot_collection");
		const adapter = createLegacySqlSweepAdapter(db);
		assert.equal(await adapter.tryAcquireCollectionLease?.("owner", 300), true);
		await adapter.releaseCollectionLease?.("owner");
	});
});

describe("replacing an old snapshot entry a caller names without what it read", () => {
	test("replaces the entry at its sequence number", async () => {
		const db = await legacyDatabase();
		await db.run("INSERT INTO session_entries VALUES ('s', 1, 'w1', ?, 0)", fullEntry);
		assert.equal(await replace(db, [{ sessionId: "s", seq: 1, id: "w1", parentId: null, timestamp: at }]), 1);
		assert.equal(await entryType(db), "atomic.snapshot.removed");
	});
});

describe("reading an old snapshot entry stored in its row", () => {
	test("reads the row itself, whatever chunk rows were left for its sequence number", async () => {
		const db = await legacyDatabase();
		await db.run("INSERT INTO session_entries VALUES ('s', 1, 'w1', ?, 0)", fullEntry);
		await db.run(
			"INSERT INTO session_entry_chunks VALUES ('s', 1, 0, ?)",
			Buffer.from(JSON.stringify({ type: "message", id: "left-behind" }), "utf8"),
		);
		const rows = await readOldEntries(db);
		assert.deepEqual(
			rows.map((row) => row.id),
			["w1"],
		);
		assert.equal(await replace(db, rows), 1);
	});
});
