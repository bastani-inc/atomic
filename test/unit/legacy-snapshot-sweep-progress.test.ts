import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage, createAgentSession, ModelRuntime, SessionManager, SqlSessionStore } from "@bastani/atomic";
import { fauxAssistantMessage, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import {
	LEGACY_SWEEP_QUIET_WINDOW_MS,
	type LegacyBackgroundSweepOptions,
	type LegacyEntryRow,
	type LegacySqlSweepResult,
	type LegacySweepSqlAdapter,
	type LegacySweepSqlTx,
	sweepLegacySessionInSql,
	sweepLegacySnapshotsBackgroundInSql,
} from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import { sweepLegacySessionInJsonl } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup-jsonl.js";
import {
	createLegacySqlSweepAdapter,
	LEGACY_SWEEP_STATE_SOURCES,
} from "../../packages/coding-agent/src/core/snapshots/legacy-sql-adapter.js";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";
import {
	blobHash,
	countLegacyEntries,
	countRows,
	insertLegacyBlob,
	insertLegacySession,
	insertLegacySnapshotEntry,
	insertMessageEntry,
	LEGACY_SNAPSHOT_SQLITE_SCHEMA,
} from "../helpers/legacy-snapshot-store.js";
import { sleep } from "../helpers/runtime.js";

const HOUR_MS = 3_600_000;
/** Cases that start an agent session take longer than the default test timeout. */
const SESSION_TEST_TIMEOUT_MS = 60_000;
/** A little over the two seconds a JSONL pass allows for file systems with coarse timestamps. */
const COARSE_TIMESTAMP_MS = 2_100;
/** How long a first prompt answered by a stub model may take before it counts as waiting. */
const FIRST_PROMPT_BOUND_MS = 15_000;
const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function openLegacyStore(): Promise<SqliteDatabase> {
	const dir = mkdtempSync(join(tmpdir(), "atomic-legacy-sweep-"));
	tempDirs.push(dir);
	const db = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
	await db.exec(LEGACY_SNAPSHOT_SQLITE_SCHEMA);
	return db;
}

/** A background pass; with no quiet window given, a session is quiet once a later look finds it unchanged. */
function sweep(db: SqliteDatabase, options: LegacyBackgroundSweepOptions = {}): Promise<LegacySqlSweepResult> {
	return sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), {
		quietWindowMs: 0,
		lookIntervalMs: 0,
		...options,
	});
}

/**
 * A pass that records its first look at each session with old entries, a day's window before any is replaced, at
 * `nowMs` on the machine's clock: the passes after it measure from there.
 */
async function look(db: SqliteDatabase, nowMs?: number): Promise<void> {
	const looked = await sweepLegacySnapshotsBackgroundInSql(
		createLegacySqlSweepAdapter(db),
		nowMs === undefined ? {} : { nowMs },
	);
	assert.equal(looked.tombstonedEntries, 0, "a first look replaces no entry");
}

/** Sessions of `entriesPerSession` rows each, one old snapshot entry per session naming two blobs of its own. */
async function seedManySessions(
	db: SqliteDatabase,
	options: {
		readonly sessions: number;
		readonly entriesPerSession: number;
		readonly modifiedAt: string;
		readonly blobCreatedSec: number;
		readonly indexed?: boolean;
	},
): Promise<void> {
	for (let s = 0; s < options.sessions; s += 1) {
		const id = `s-${String(s).padStart(4, "0")}`;
		await insertLegacySession(db, id, options.modifiedAt, { lastSeq: options.entriesPerSession });
		for (let seq = 1; seq < options.entriesPerSession; seq += 1) await insertMessageEntry(db, id, seq);
		const hashes = [blobHash(s * 2 + 1), blobHash(s * 2 + 2)];
		await insertLegacySnapshotEntry(db, id, options.entriesPerSession, hashes, { indexed: options.indexed });
		for (const hash of hashes) await insertLegacyBlob(db, hash, options.blobCreatedSec);
	}
}

describe("background removal of snapshot data from older versions", () => {
	test("a store with more rows than one pass reads ends with no old entries, blobs or index rows after enough passes", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			await seedManySessions(db, {
				sessions: 40,
				entriesPerSession: 5,
				modifiedAt: new Date(nowMs - LEGACY_SWEEP_QUIET_WINDOW_MS - HOUR_MS).toISOString(),
				blobCreatedSec: Math.floor((nowMs - 2 * HOUR_MS) / 1000),
				indexed: false,
			});
			assert.equal(await countRows(db, "session_entries"), 200);
			assert.equal(await countRows(db, "snapshot_blobs"), 80);

			await look(db, nowMs);
			// 30 rows per pass: no single pass reads the whole table, as on a store far larger than the default budget.
			const budget = { nowMs, scanPageSize: 10, maxScanPages: 3 };
			let passes = 0;
			let done = false;
			let deletedBeforeAllTombstoned = 0;
			while (!done && passes < 50) {
				// A fresh adapter per pass, as after a process restart: the walk resumes where the last pass stopped.
				const result = await sweep(db, budget);
				passes += 1;
				if ((await countLegacyEntries(db)) > 0) deletedBeforeAllTombstoned += result.deletedBlobs;
				assert.ok((result.scannedRows ?? 0) <= 30, "one pass reads at most its budget");
				done = result.done === true;
			}

			assert.equal(done, true, `not finished after ${passes} passes`);
			assert.equal(deletedBeforeAllTombstoned, 0, "no blob goes while an old entry naming it is still stored");
			assert.equal(await countLegacyEntries(db), 0);
			assert.equal(await countRows(db, "snapshot_blobs"), 0);
			assert.equal(await countRows(db, "snapshot_session_records"), 0);
			assert.equal(await countRows(db, "session_entries"), 200, "conversation rows are all kept");
			// 200 rows at 30 a pass: 7 passes tombstone everything and end the walk, then the blobs go.
			assert.ok(passes <= 10, `took ${passes} passes`);

			const after = await sweep(db, budget);
			assert.equal(after.scannedRows, 0, "once nothing old is left a pass reads no entries");
			assert.equal(after.done, true);
		} finally {
			await db.close();
		}
	});

	test("one transaction replaces a bounded number of old entries, and the walk resumes right after the last one", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			await insertLegacySession(db, "many", new Date(nowMs - 2 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString(), {
				lastSeq: 40,
			});
			for (let seq = 1; seq <= 40; seq += 1) await insertLegacySnapshotEntry(db, "many", seq, [blobHash(seq)]);
			await look(db, nowMs);
			// One page of 512 rows covers the whole table, but each transaction replaces at most 7 old entries.
			const first = await sweep(db, {
				nowMs,
				maxScanPages: 1,
				maxEntriesPerTransaction: 7,
			});
			assert.equal(first.tombstonedEntries, 7);
			assert.equal(first.scannedRows, 7);
			assert.equal(first.done, false, "the walk is not over");
			assert.equal(first.deletedBlobs, 0);
			assert.equal(await countLegacyEntries(db), 33);
			let passes = 1;
			let done = false;
			let tombstoned = first.tombstonedEntries;
			while (!done && passes < 20) {
				const result = await sweep(db, {
					nowMs,
					maxScanPages: 1,
					maxEntriesPerTransaction: 7,
				});
				assert.ok(result.tombstonedEntries <= 7);
				tombstoned += result.tombstonedEntries;
				done = result.done === true;
				passes += 1;
			}
			assert.equal(tombstoned, 40, "every old entry replaced exactly once");
			assert.equal(await countLegacyEntries(db), 0);
			assert.equal(await countRows(db, "snapshot_blobs"), 0);
		} finally {
			await db.close();
		}
	});

	test("a transaction whose old entries exactly fill its share still reads the rest of its page", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			await insertLegacySession(db, "full", new Date(nowMs - 2 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString(), {
				lastSeq: 10,
			});
			for (let seq = 1; seq <= 7; seq += 1) await insertLegacySnapshotEntry(db, "full", seq, [blobHash(seq)]);
			for (let seq = 8; seq <= 10; seq += 1) await insertMessageEntry(db, "full", seq);
			await look(db, nowMs);
			const result = await sweep(db, { nowMs, maxScanPages: 1, maxEntriesPerTransaction: 7 });
			assert.equal(result.tombstonedEntries, 7);
			assert.equal(result.scannedRows, 10, "the three entries after the old ones are read in the same page");
			assert.equal(await countLegacyEntries(db), 0);
		} finally {
			await db.close();
		}
	});

	test("a walk that read only new rows never allows blob removal, and is followed by a whole walk while old data remains", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			await insertLegacySession(db, "s", new Date(nowMs - 2 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString());
			for (let seq = 1; seq <= 5; seq += 1) await insertMessageEntry(db, "s", seq);
			const cleanStart = async () =>
				Number(
					(
						await db.get<{ watermark: number }>(
							"SELECT watermark FROM snapshot_index_sources WHERE source = ?",
							LEGACY_SWEEP_STATE_SOURCES.clean,
						)
					)?.watermark,
				);
			const first = await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), { nowMs });
			assert.equal(first.scannedRows, 5);
			assert.equal(first.done, true);
			const firstClean = await cleanStart();

			// Something old appears, with one more row: the next walk reads only that row and records no clean walk.
			await insertLegacyBlob(db, blobHash(1), Math.floor(Date.now() / 1000));
			await insertMessageEntry(db, "s", 6);
			await sleep(1_100);
			const incremental = await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), { nowMs });
			assert.equal(incremental.scannedRows, 1);
			assert.equal(await cleanStart(), firstClean);

			// While old data remains, the next walk reads the whole table and records a newer clean walk.
			const whole = await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), { nowMs });
			assert.equal(whole.scannedRows, 6);
			assert.ok((await cleanStart()) > firstClean);
		} finally {
			await db.close();
		}
	});

	test("an old entry left in a recently used session keeps every blob until a later walk removes it", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			const oldIso = new Date(nowMs - LEGACY_SWEEP_QUIET_WINDOW_MS - HOUR_MS).toISOString();
			const recentIso = new Date(nowMs - 60_000).toISOString();
			const oldSec = Math.floor((nowMs - 2 * HOUR_MS) / 1000);
			await insertLegacySession(db, "quiet", oldIso);
			await insertLegacySnapshotEntry(db, "quiet", 1, [blobHash(1)]);
			await insertLegacySession(db, "recent", recentIso);
			await insertLegacySnapshotEntry(db, "recent", 1, [blobHash(2)]);
			await insertLegacyBlob(db, blobHash(1), oldSec);
			await insertLegacyBlob(db, blobHash(2), oldSec);
			await insertLegacyBlob(db, blobHash(3), oldSec);
			await look(db, nowMs);
			// The recent session is used after that look.
			await insertMessageEntry(db, "recent", 2);

			const first = await sweep(db, { nowMs });
			assert.equal(first.tombstonedEntries, 1);
			assert.equal(first.deletedBlobs, 0, "a walk that left an old entry in place deletes no blob");
			assert.equal(await countRows(db, "snapshot_blobs"), 3);

			// The recent session stays as it was until the next walk, which removes its entry and ends clean.
			const later = await sweep(db, { nowMs });
			assert.equal(later.tombstonedEntries, 1);
			assert.equal(later.deletedBlobs, 3);
			assert.equal(later.done, true);
		} finally {
			await db.close();
		}
	});

	test("a session that shares history with a recently used fork keeps its old entries", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			await insertLegacySession(db, "parent", new Date(nowMs - 3 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString());
			await insertLegacySnapshotEntry(db, "parent", 1, [blobHash(1)]);
			await insertLegacySession(db, "child", new Date(nowMs - 60_000).toISOString());
			await db.run("INSERT INTO session_fork_segments VALUES ('child', 0, 'parent', 1, 1, 0)");
			await look(db, nowMs);
			// The fork is used after that look.
			await insertMessageEntry(db, "child", 1);

			const result = await sweep(db, { nowMs });
			assert.equal(result.tombstonedEntries, 0);
			assert.equal(await countLegacyEntries(db), 1);
		} finally {
			await db.close();
		}
	});

	test("a blob an older version refreshes or references is kept, and only blobs older than the grace before the walk began go", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			const oldSec = Math.floor((nowMs - 2 * HOUR_MS) / 1000);
			await insertLegacySession(db, "s", new Date(nowMs - 2 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString());
			await insertMessageEntry(db, "s", 1);
			for (let n = 1; n <= 6; n += 1) await insertLegacyBlob(db, blobHash(n), oldSec);
			await insertLegacyBlob(db, blobHash(7), Math.floor((nowMs - 10 * 60_000) / 1000));
			await db.run("INSERT INTO snapshot_run_refs VALUES ('run-1', ?)", blobHash(2));
			await db.run("INSERT INTO snapshot_carried_refs VALUES ('work:1', ?)", blobHash(3));
			await db.run("INSERT INTO snapshot_blobs VALUES (?, 10, ?, 0)", blobHash(8), new Uint8Array(10));

			// The first pass's walk ends clean. Before the second pass deletes, an older version starts a capture that
			// refreshes blob 5, and records a snapshot naming blob 4 in a session it is using.
			const adapter = createLegacySqlSweepAdapter(db);
			const first = await sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs, maxBlobsPerPass: 0 });
			assert.equal(first.deletedBlobs, 0);
			await db.run(`UPDATE snapshot_blobs SET created_at = unixepoch() WHERE hash = ?`, blobHash(5));
			await insertLegacySession(db, "late", new Date(nowMs - 60_000).toISOString());
			await insertLegacySnapshotEntry(db, "late", 1, [blobHash(4)]);

			const second = await sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs });
			const left = (await db.all<{ hash: string }>("SELECT hash FROM snapshot_blobs ORDER BY hash")).map(
				(row) => row.hash,
			);
			// A record keeps 4; run and carried references keep 2 and 3 while an old entry is indexed.
			assert.equal(left.includes(blobHash(1)), false);
			assert.equal(left.includes(blobHash(6)), false);
			assert.equal(left.includes(blobHash(2)), true, "a blob a workflow run references is kept");
			assert.equal(left.includes(blobHash(3)), true, "a blob a carried reference names is kept");
			assert.equal(left.includes(blobHash(4)), true, "a blob a record names is kept");
			assert.equal(left.includes(blobHash(5)), true, "a blob refreshed after the walk began is kept");
			assert.equal(left.includes(blobHash(7)), true, "a blob younger than the grace is kept");
			assert.equal(left.includes(blobHash(8)), true, "a blob of unknown age is kept");
			assert.equal(second.deletedBlobs, 2);
			const unknownAge = await db.get<{ created_at: number }>(
				"SELECT created_at FROM snapshot_blobs WHERE hash = ?",
				blobHash(8),
			);
			assert.ok(Number(unknownAge?.created_at) > 0, "a blob of unknown age gets an age, so it can go later");
		} finally {
			await db.close();
		}
	});

	test("run and carried references keep their blobs while any old entry is still indexed", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			const oldSec = Math.floor((nowMs - 2 * HOUR_MS) / 1000);
			await insertLegacySession(db, "s", new Date(nowMs - 2 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString());
			await insertMessageEntry(db, "s", 1);
			await insertLegacyBlob(db, blobHash(2), oldSec);
			await insertLegacyBlob(db, blobHash(3), oldSec);
			await db.run("INSERT INTO snapshot_run_refs VALUES ('run-1', ?)", blobHash(2));
			await db.run("INSERT INTO snapshot_carried_refs VALUES ('work:1', ?)", blobHash(3));
			const budget = { nowMs, maxBlobsPerPass: 0 };
			await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), budget);
			// An older version still uses a session with an old snapshot entry.
			await insertLegacySession(db, "in-use", new Date(nowMs - 60_000).toISOString());
			await insertLegacySnapshotEntry(db, "in-use", 1, [blobHash(9)]);

			const pinned = await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), { nowMs });
			assert.equal(pinned.deletedBlobs, 0);
			assert.equal(await countRows(db, "snapshot_run_refs"), 1);
			assert.equal(await countRows(db, "snapshot_carried_refs"), 1);

			// A day later that session is quiet: its entry goes, then the run and carried references, then their blobs.
			// The next look finds that session unchanged: its entry goes, then the run and carried references, then their blobs.
			let final = await sweep(db, { nowMs });
			assert.equal(final.tombstonedEntries, 1);
			assert.equal(await countRows(db, "snapshot_run_refs"), 0);
			assert.equal(await countRows(db, "snapshot_carried_refs"), 0);
			final = await sweep(db, { nowMs });
			assert.equal(await countRows(db, "snapshot_blobs"), 0);
			assert.equal(final.done, true);
		} finally {
			await db.close();
		}
	});

	test("index rows that name no old entry are removed after a clean walk, so they pin nothing", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			await insertLegacySession(db, "s", new Date(nowMs - 2 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString());
			await insertMessageEntry(db, "s", 1);
			await insertLegacyBlob(db, blobHash(1), Math.floor((nowMs - 2 * HOUR_MS) / 1000));
			// Index rows left behind by entries that are gone, or that are not old snapshot entries.
			await db.run("INSERT INTO snapshot_session_records VALUES ('gone', 3, 'snap', ?)", blobHash(1));
			await db.run("INSERT INTO snapshot_session_refs VALUES ('s', 1, '/repo', 'snap', NULL)");
			await db.run("INSERT INTO session_capture_headings VALUES ('gone', 3, 0, '{}')");

			let result = await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), { nowMs });
			assert.equal(result.deletedBlobs, 0, "the record still named the blob when the pass deleted");
			assert.equal(await countRows(db, "snapshot_session_records"), 0);
			assert.equal(await countRows(db, "snapshot_session_refs"), 0);
			assert.equal(await countRows(db, "session_capture_headings"), 0);
			result = await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), { nowMs });
			assert.equal(result.deletedBlobs, 1);
			assert.equal(result.done, true);
		} finally {
			await db.close();
		}
	});

	test("two passes at once over the same store end in the same state as one", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			await seedManySessions(db, {
				sessions: 20,
				entriesPerSession: 4,
				modifiedAt: new Date(nowMs - 2 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString(),
				blobCreatedSec: Math.floor((nowMs - 2 * HOUR_MS) / 1000),
			});
			await look(db, nowMs);
			const budget = { nowMs, scanPageSize: 7, maxScanPages: 2 };
			for (let round = 0; round < 20; round += 1) {
				await Promise.all([sweep(db, budget), sweep(db, budget)]);
			}
			assert.equal(await countLegacyEntries(db), 0);
			assert.equal(await countRows(db, "snapshot_blobs"), 0);
			assert.equal(await countRows(db, "session_entries"), 80);
			const tombstones = await db.get<{ n: number }>(
				"SELECT COUNT(*) AS n FROM session_entries WHERE json_extract(entry_json, '$.customType') = 'atomic.snapshot.removed'",
			);
			assert.equal(Number(tombstones?.n), 20);
		} finally {
			await db.close();
		}
	});

	test("the walk keeps its place in the database, and a lost place only starts the walk over", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			await seedManySessions(db, {
				sessions: 10,
				entriesPerSession: 3,
				modifiedAt: new Date(nowMs - 2 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString(),
				blobCreatedSec: Math.floor((nowMs - 2 * HOUR_MS) / 1000),
			});
			await look(db, nowMs);
			const budget = { nowMs, scanPageSize: 5, maxScanPages: 2 };
			const first = await sweep(db, budget);
			assert.equal(first.scannedRows, 10);
			const cycle = await db.get<{ backfilled_through: number }>(
				"SELECT backfilled_through FROM snapshot_index_sources WHERE source = ?",
				LEGACY_SWEEP_STATE_SOURCES.cycle,
			);
			assert.equal(Number(cycle?.backfilled_through), 10, "the place is the row order the pass reached");

			// An older build resetting its index can drop the rows the walk keeps: the walk starts over, and no blob goes
			// before a whole walk has ended clean.
			await db.run("DELETE FROM snapshot_index_sources WHERE source LIKE 'atomic-legacy-sweep:%'");
			const restarted = await sweep(db, budget);
			assert.equal(restarted.deletedBlobs, 0);
			let done = false;
			for (let pass = 0; pass < 10 && !done; pass += 1) {
				done = (await sweep(db, budget)).done === true;
			}
			assert.equal(done, true);
			assert.equal(await countRows(db, "snapshot_blobs"), 0);
		} finally {
			await db.close();
		}
	});

	test("losing the count of entries a walk left in place starts the walk over instead of ending it clean", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			const oldSec = Math.floor((nowMs - 2 * HOUR_MS) / 1000);
			await insertLegacySession(db, "recent", new Date(nowMs - 60_000).toISOString());
			await insertLegacySnapshotEntry(db, "recent", 1, [blobHash(1)]);
			await insertLegacyBlob(db, blobHash(1), oldSec);
			await insertLegacySession(db, "quiet", new Date(nowMs - 2 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString());
			for (let seq = 1; seq <= 12; seq += 1) await insertMessageEntry(db, "quiet", seq);
			await insertLegacyBlob(db, blobHash(2), oldSec);

			const budget = { nowMs, scanPageSize: 4, maxScanPages: 1 };
			const first = await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), budget);
			assert.equal(first.tombstonedEntries, 0, "the recent session's entry is left in place");
			for (let pass = 0; pass < 8; pass += 1) {
				await db.run("DELETE FROM snapshot_index_sources WHERE source = ?", LEGACY_SWEEP_STATE_SOURCES.skipped);
				const result = await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), budget);
				assert.equal(result.deletedBlobs, 0);
			}
			assert.equal(await countRows(db, "snapshot_blobs"), 2);
			const clean = await db.get(
				"SELECT 1 AS present FROM snapshot_index_sources WHERE source = ?",
				LEGACY_SWEEP_STATE_SOURCES.clean,
			);
			assert.equal(clean, undefined, "no walk ended clean");
		} finally {
			await db.close();
		}
	});

	test("a blob stored while a whole walk ran is removed only after a later whole walk, never after one that read only new rows", async () => {
		const db = await openLegacyStore();
		try {
			const quietIso = new Date(Date.now() - 2 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString();
			for (const id of ["a", "b"]) {
				await insertLegacySession(db, id, quietIso);
				await insertMessageEntry(db, id, 1);
				await insertMessageEntry(db, id, 2);
			}
			const pass = (maxScanPages: number) =>
				sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), {
					graceSeconds: 1,
					scanPageSize: 2,
					maxScanPages,
				});

			// A whole walk over three passes: the blob is stored after its first page, and the later two passes run more
			// than three seconds after that.
			assert.equal((await pass(1)).scannedRows, 2);
			await insertLegacyBlob(db, blobHash(1), Math.floor(Date.now() / 1000));
			await sleep(3_100);
			assert.equal((await pass(1)).scannedRows, 2);
			assert.equal((await pass(1)).deletedBlobs, 0);
			// The next walk reads only rows added since: it ends clean at once, but proves nothing about older rows.
			const incremental = await pass(1);
			assert.equal(incremental.scannedRows, 0);
			assert.equal(incremental.deletedBlobs, 0);
			assert.equal(await countRows(db, "snapshot_blobs"), 1);
			// A whole walk that began after the blob was stored removes it.
			const whole = await pass(3);
			assert.equal(whole.scannedRows, 4);
			assert.equal(whole.deletedBlobs, 1);
			assert.equal(await countRows(db, "snapshot_blobs"), 0);
		} finally {
			await db.close();
		}
	});

	test("without a progress table, the last clean walk is kept in memory, so blob removal goes on over later passes", async () => {
		const db = await openLegacyStore();
		try {
			await db.exec("DROP TABLE snapshot_index_sources");
			const quietIso = new Date(Date.now() - 2 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString();
			for (const id of ["a", "b"]) {
				await insertLegacySession(db, id, quietIso);
				await insertMessageEntry(db, id, 1);
				await insertMessageEntry(db, id, 2);
			}
			const anHourAgo = Math.floor(Date.now() / 1000) - 3_600;
			for (let blob = 1; blob <= 3; blob += 1) await insertLegacyBlob(db, blobHash(blob), anHourAgo);
			const pass = (maxScanPages: number) =>
				sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), {
					graceSeconds: 1,
					scanPageSize: 2,
					maxScanPages,
					maxBlobsPerPass: 1,
				});

			const whole = await pass(3);
			assert.equal(whole.scannedRows, 4, "a whole walk, ended clean");
			assert.equal(whole.deletedBlobs, 1);
			// A walk that reads only new rows, then the first page of the whole walk after it.
			assert.deepEqual([(await pass(1)).deletedBlobs, await countRows(db, "snapshot_blobs")], [1, 1]);
			const firstPage = await pass(1);
			assert.equal(firstPage.scannedRows, 2);
			assert.deepEqual([firstPage.deletedBlobs, await countRows(db, "snapshot_blobs")], [1, 0]);
		} finally {
			await db.close();
		}
	});

	test("an old entry written into the row order of deleted rows keeps its blob, on SQLite where row orders are reused", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			const quietIso = new Date(nowMs - 2 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString();
			await insertLegacySession(db, "a", quietIso);
			await insertMessageEntry(db, "a", 1);
			await insertMessageEntry(db, "a", 2);
			await insertLegacySession(db, "b", quietIso);
			await insertMessageEntry(db, "b", 1);
			await insertMessageEntry(db, "b", 2);
			const budget = { nowMs, graceSeconds: 1 };
			const first = await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), budget);
			assert.equal(first.done, true);

			// The newest session is deleted, then an older version records a snapshot in a session it is using: SQLite
			// gives the new row the order of a deleted one, behind where the first walk ended.
			await db.run("DELETE FROM session_entries WHERE session_id = 'b'");
			await db.run("DELETE FROM session_sessions WHERE id = 'b'");
			await insertLegacySession(db, "in-use", new Date(nowMs - 60_000).toISOString());
			await insertLegacyBlob(db, blobHash(1), Math.floor(Date.now() / 1000));
			// Not indexed, as when the older version's reference index is not complete: no record names the blob.
			await insertLegacySnapshotEntry(db, "in-use", 1, [blobHash(1)], { indexed: false });
			const reused = await db.get<{ rowid: number }>(
				"SELECT rowid FROM session_entries WHERE session_id = 'in-use'",
			);
			assert.equal(Number(reused?.rowid), 3);

			// Well past the grace period, later passes still keep the blob that the old entry names.
			await sleep(COARSE_TIMESTAMP_MS + 1_000);
			for (let pass = 0; pass < 3; pass += 1) {
				await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), budget);
			}
			assert.equal(await countRows(db, "snapshot_blobs"), 1);
			assert.equal(await countLegacyEntries(db), 1);
		} finally {
			await db.close();
		}
	});

	test("old entries in a store without the older snapshot tables, as after importing sessions, are removed too", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-legacy-sweep-imported-"));
		tempDirs.push(dir);
		const db = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		try {
			const nowMs = Date.now();
			await db.exec(LEGACY_SNAPSHOT_SQLITE_SCHEMA);
			for (const table of [
				"snapshot_blobs",
				"snapshot_blob_chunks",
				"snapshot_session_records",
				"snapshot_session_refs",
				"snapshot_run_refs",
				"snapshot_run_state",
				"snapshot_carried_refs",
				"snapshot_collection",
				"session_capture_headings",
			]) {
				await db.exec(`DROP TABLE ${table}`);
			}
			await insertLegacySession(db, "imported", new Date(nowMs - 3 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString());
			await insertMessageEntry(db, "imported", 1);
			await insertLegacySnapshotEntry(db, "imported", 2, [], { indexed: false });
			await look(db, nowMs);

			const first = await sweep(db, { nowMs });
			assert.equal(first.tombstonedEntries, 1);
			assert.equal(first.done, true);
			assert.equal(await countLegacyEntries(db), 0);
			const tables = await db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE name LIKE 'snapshot_%'");
			assert.deepEqual(
				tables.map((row) => row.name),
				["snapshot_session_links", "snapshot_index_sources"],
				"the cleanup creates no table",
			);

			// After a clean walk a pass reads only rows added since, and finds an old entry imported later.
			const idle = await sweep(db, { nowMs });
			assert.equal(idle.scannedRows, 0);
			await insertLegacySession(
				db,
				"imported-later",
				new Date(nowMs - 3 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString(),
			);
			await insertMessageEntry(db, "imported-later", 1);
			await insertLegacySnapshotEntry(db, "imported-later", 2, [], { indexed: false });
			const later = await sweep(db, { nowMs });
			assert.equal(later.scannedRows, 2, "only the rows added since the last walk are read");
			assert.equal(later.tombstonedEntries, 0, "a first look at the imported session replaces nothing");
			const again = await sweep(db, { nowMs });
			assert.equal(again.tombstonedEntries, 1);
			assert.equal(await countLegacyEntries(db), 0);
		} finally {
			await db.close();
		}
	});

	test("a database without a session entries table has nothing to clean and its old blobs still go", async () => {
		const db = await openLegacyStore();
		try {
			await db.exec("DROP TABLE session_entries");
			await insertLegacyBlob(db, blobHash(1), Math.floor((Date.now() - 2 * HOUR_MS) / 1000));
			const result = await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), {});
			assert.equal(result.scannedRows, 0);
			assert.equal(result.deletedBlobs, 1);
			assert.equal(result.done, true);
		} finally {
			await db.close();
		}
		const dir = mkdtempSync(join(tmpdir(), "atomic-legacy-sweep-empty-"));
		tempDirs.push(dir);
		const empty = await openNodeSqliteDatabase(join(dir, "empty.sqlite"));
		try {
			const result = await sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(empty), {});
			assert.equal(result.done, true);
			assert.equal(result.scannedRows, 0);
		} finally {
			await empty.close();
		}
	});

	test("two processes share a session's mark: a look by one never moves the time another marked it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-legacy-sweep-two-"));
		tempDirs.push(dir);
		const file = join(dir, "sessions.sqlite");
		const a = await openNodeSqliteDatabase(file);
		await a.exec(LEGACY_SNAPSHOT_SQLITE_SCHEMA);
		const b = await openNodeSqliteDatabase(file);
		try {
			const t0 = Date.now();
			await insertLegacySession(a, "s", new Date(t0 - 3 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString());
			await insertLegacySnapshotEntry(a, "s", 1, [blobHash(1)]);
			const pass = (db: SqliteDatabase, nowMs: number) =>
				sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), { nowMs, lookIntervalMs: 0 });

			// Process A marks the session; process B looks two hours later and finds it unchanged.
			assert.equal((await pass(a, t0)).tombstonedEntries, 0);
			assert.equal((await pass(b, t0 + 2 * HOUR_MS)).tombstonedEntries, 0);
			// A day and an hour after A's mark, but less than a day after B's look, the session is cleared.
			assert.equal((await pass(a, t0 + LEGACY_SWEEP_QUIET_WINDOW_MS + HOUR_MS)).tombstonedEntries, 1);
		} finally {
			await b.close();
			await a.close();
		}
	});

	test("on SQLite a step of the machine's clock clears no session that two looks of one process haven't seen unchanged for the look interval", async () => {
		const db = await openLegacyStore();
		try {
			const t0 = Date.now();
			await insertLegacySession(db, "s", new Date(t0 - 3 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString());
			await insertLegacySnapshotEntry(db, "s", 1, [blobHash(1)]);
			const pass = (nowMs: number, lookIntervalMs?: number) =>
				sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db), {
					nowMs,
					...(lookIntervalMs === undefined ? {} : { lookIntervalMs }),
				});

			assert.equal((await pass(t0)).tombstonedEntries, 0);
			// The clock steps a day and an hour forward moments later: the quiet window looks passed, the look interval
			// (a quarter of an hour on this process's monotonic clock) has not.
			assert.equal((await pass(t0 + LEGACY_SWEEP_QUIET_WINDOW_MS + HOUR_MS)).tombstonedEntries, 0);
			// Once two looks of this process are the look interval apart, the session is cleared.
			await sleep(60);
			assert.equal((await pass(t0 + LEGACY_SWEEP_QUIET_WINDOW_MS + HOUR_MS, 50)).tombstonedEntries, 1);
		} finally {
			await db.close();
		}
	});

	test("a pass counts the sessions whose own entries it removed, apart from the forks whose cached state it reset", async () => {
		const db = await openLegacyStore();
		try {
			const nowMs = Date.now();
			const oldIso = new Date(nowMs - 3 * LEGACY_SWEEP_QUIET_WINDOW_MS).toISOString();
			await insertLegacySession(db, "parent", oldIso);
			await insertLegacySnapshotEntry(db, "parent", 1, [blobHash(1)]);
			await insertLegacySession(db, "child", oldIso);
			await db.run("INSERT INTO session_fork_lineage VALUES ('child', 'parent', 1, 'gen-1')");
			await look(db, nowMs);

			const result = await sweep(db, { nowMs });
			assert.equal(result.sessionsTouched, 1);
			assert.deepEqual([...(result.touchedSessionIds ?? [])].sort(), ["child", "parent"]);
		} finally {
			await db.close();
		}
	});
});

describe("removing a session's snapshot data from older versions when it is used", () => {
	test("every old entry of a session spanning several pages is removed in one sweep", async () => {
		const db = await openLegacyStore();
		try {
			// One transaction for the whole session, as a store writes it.
			await db.transaction(async (tx) => {
				await insertLegacySession(tx, "long", new Date().toISOString(), { lastSeq: 12 });
				for (let seq = 1; seq <= 12; seq += 1) {
					if (seq % 3 === 0) await insertLegacySnapshotEntry(tx, "long", seq, [blobHash(seq)]);
					else await insertMessageEntry(tx, "long", seq);
				}
			});
			// Two rows a page: six pages, and old entries on both sides of every page boundary.
			const result = await sweepLegacySessionInSql(createLegacySqlSweepAdapter(db), "long", { scanLimit: 2 });
			assert.equal(result.tombstonedEntries, 4);
			assert.equal(await countLegacyEntries(db), 0);
			assert.equal(await countRows(db, "snapshot_session_records"), 0);
			assert.equal(await countRows(db, "snapshot_session_refs"), 0);
			assert.equal(await countRows(db, "session_capture_headings"), 0);
			const kept = await db.all<{ seq: number; entry_json: string }>(
				"SELECT seq, entry_json FROM session_entries WHERE session_id = 'long' AND seq % 3 <> 0 ORDER BY seq",
			);
			assert.equal(kept.length, 8);
			assert.ok(kept.every((row) => JSON.parse(row.entry_json).type === "message"));
		} finally {
			await db.close();
		}
	});

	test("one sweep of a session reads page after page to its end, with no cap on how many", async () => {
		// The store answers from memory, so 300 one-row pages cost no disk work: well past the 64 an earlier sweep stopped at.
		const seqs = Array.from({ length: 300 }, (_, index) => index + 1);
		const old = new Set(seqs.filter((seq) => seq % 3 === 0));
		const tx: LegacySweepSqlTx = {
			async selectLegacyEntriesAfter(sessionId, afterSeq, scanLimit) {
				const window = seqs.filter((seq) => seq > afterSeq).slice(0, scanLimit);
				const entries: LegacyEntryRow[] = window
					.filter((seq) => old.has(seq))
					.map((seq) => ({
						sessionId,
						seq,
						id: `e${seq}`,
						parentId: null,
						timestamp: "2026-11-01T00:00:00.000Z",
					}));
				return { entries, nextAfterSeq: window.length < scanLimit ? null : window[window.length - 1]! };
			},
			async tombstoneEntries(sessionId, rows) {
				for (const row of rows) old.delete(row.seq);
				return { replaced: rows.length, touchedIds: rows.length > 0 ? [sessionId] : [] };
			},
		};
		const store = { dialect: "sqlite", transaction: (fn) => fn(tx) } as Pick<
			LegacySweepSqlAdapter,
			"dialect" | "transaction"
		> as LegacySweepSqlAdapter;

		const result = await sweepLegacySessionInSql(store, "long", { scanLimit: 1 });

		assert.equal(result.tombstonedEntries, 100);
		assert.equal(old.size, 0);
	});
});

describe("when the lazy removal runs", () => {
	test(
		"the first prompt finishes without waiting for the session's old snapshot data to be removed",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "atomic-legacy-first-run-"));
			tempDirs.push(dir);
			const repoDir = join(dir, "repo");
			const agentDir = join(dir, "agent");
			mkdirSync(repoDir, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			const db = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
			const faux = registerFauxProvider();
			try {
				const store = await SqlSessionStore.open(db);
				const at = new Date().toISOString();
				await store.create({ id: "s1", version: 4, createdAt: at, cwd: repoDir }, [
					{
						type: "message",
						id: "m1",
						parentId: null,
						timestamp: at,
						message: { role: "user", content: "from an older version", timestamp: 1 },
					},
					{ type: "worktree_snapshot", id: "w1", parentId: "m1", timestamp: at, root: repoDir, snapshotId: "old" },
				] as unknown as SessionEntry[]);

				let release!: () => void;
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				const sweepSession = store.sweepLegacySession!.bind(store);
				let sweepFinished = false;
				store.sweepLegacySession = async (id) => {
					await gate;
					const result = await sweepSession(id);
					sweepFinished = true;
					return result;
				};

				const auth = AuthStorage.inMemory();
				await auth.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
				const modelRuntime = await ModelRuntime.create({
					credentials: auth,
					modelsPath: join(agentDir, "models.json"),
				});
				const model = faux.getModel();
				modelRuntime.registerProvider(model.provider, {
					baseUrl: model.baseUrl,
					api: model.api,
					models: [{ ...model }],
				});
				const created = await createAgentSession({
					cwd: repoDir,
					agentDir,
					sessionManager: await SessionManager.open(store, "s1"),
					modelRuntime,
					model,
					noTools: "all",
					builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
					snapshots: { on: false },
				});
				try {
					faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
					const waited = await Promise.race([
						created.session.prompt("first prompt after the upgrade").then(() => false),
						new Promise<boolean>((resolve) => setTimeout(() => resolve(true), FIRST_PROMPT_BOUND_MS)),
					]);
					assert.equal(waited, false, "the first prompt waited for the removal");
					assert.equal(sweepFinished, false, "the prompt returned while the removal still waits");
					release();
					await created.session.prompt("second prompt");
				} finally {
					release();
					await created.session.dispose();
				}
				assert.equal(sweepFinished, true, "disposing the session waits for the removal it started");
				const row = await db.get<{ entry_json: string }>(
					"SELECT entry_json FROM session_entries WHERE session_id = 's1' AND seq = 2",
				);
				assert.equal(JSON.parse(row!.entry_json).customType, "atomic.snapshot.removed");
				await store.close();
			} finally {
				faux.unregister();
				await db.close();
			}
		},
		SESSION_TEST_TIMEOUT_MS,
	);
});

describe("background removal in a JSONL session directory", () => {
	const at = "2026-11-01T00:00:00.000Z";
	const entries = (withSnapshot: boolean) =>
		[
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: at,
				message: { role: "user", content: "hello", timestamp: 1 },
			},
			...(withSnapshot
				? [{ type: "worktree_snapshot", id: "w1", parentId: "m1", timestamp: at, root: "/repo", snapshotId: "s" }]
				: []),
		] as unknown as SessionEntry[];
	const sessionFile = (dir: string, id: string) =>
		join(
			dir,
			readdirSync(dir).find(
				(entry) =>
					entry.endsWith(".jsonl") &&
					readFileSync(join(dir, entry), "utf8").split("\n", 1)[0]!.includes(`"id":"${id}"`),
			)!,
		);
	const age = (dir: string, id: string, days: number) => {
		const when = new Date(Date.now() - days * LEGACY_SWEEP_QUIET_WINDOW_MS);
		utimesSync(sessionFile(dir, id), when, when);
	};
	const fileOf = (dir: string, id: string) => readFileSync(sessionFile(dir, id), "utf8");

	test("rewriting a session file changes only the old entries' lines, byte for byte", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-legacy-jsonl-bytes-"));
		tempDirs.push(dir);
		const file = join(dir, "session.jsonl");
		const message = Buffer.from(
			`${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: at, text: "caf\u00e9" })}\n`,
		);
		const old = Buffer.from(
			`${JSON.stringify({ type: "worktree_snapshot", id: "w1", parentId: "m1", timestamp: at, root: "/repo" })}\n`,
		);
		// A last line cut off in the middle of a multi-byte character, as a crash can leave it.
		const tornTail = Buffer.concat([Buffer.from('{"type":"message","id":"m2","text":"'), Buffer.from([0xe6, 0x97])]);
		writeFileSync(file, Buffer.concat([message, old, tornTail]));

		const result = await sweepLegacySessionInJsonl(file, {
			withExclusiveAdvisoryLock: async (fn) => ({ acquired: true, value: await fn() }),
		});
		assert.equal(result.tombstonedEntries, 1);
		const tombstone = Buffer.from(
			`${JSON.stringify({ type: "custom", id: "w1", parentId: "m1", timestamp: at, customType: "atomic.snapshot.removed" })}\n`,
		);
		assert.deepEqual(readFileSync(file), Buffer.concat([message, tombstone, tornTail]));
	});

	test("a pass reads only files changed since the last pass that found everything clean", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-legacy-jsonl-pass-"));
		tempDirs.push(dir);
		const store = await JsonlSessionStore.open(dir, { exactDirectory: true });
		try {
			await store.create({ id: "old-legacy", version: 4, createdAt: at, cwd: "/repo" }, entries(true));
			await store.create({ id: "old-clean", version: 4, createdAt: at, cwd: "/repo" }, entries(false));
			await store.create({ id: "recent-legacy", version: 4, createdAt: at, cwd: "/repo" }, entries(true));
			age(dir, "old-legacy", 3);
			age(dir, "old-clean", 3);
			const t0 = Date.now();
			const pass = (nowMs: number) => store.sweepLegacyBackground!({ nowMs, lookIntervalMs: 0 });

			// The first pass marks the files with old entries and rewrites none, however old their modification times.
			const first = await pass(t0);
			assert.equal(first.tombstonedEntries, 0);
			assert.equal(first.done, false, "the marked files are not checked yet");
			assert.match(fileOf(dir, "old-legacy"), /worktree_snapshot/);

			// A day later on this machine's clock both are unchanged and are cleaned; the next passes find everything clean.
			const second = await pass(t0 + LEGACY_SWEEP_QUIET_WINDOW_MS + HOUR_MS);
			assert.equal(second.tombstonedEntries, 2);
			assert.equal(second.done, false, "rewritten files count as recently changed until a pass reads them again");
			// A pass trusts only files whose status changed at least two seconds before it began (coarse timestamps).
			await sleep(COARSE_TIMESTAMP_MS);
			let last = await pass(t0 + LEGACY_SWEEP_QUIET_WINDOW_MS + HOUR_MS);
			for (let attempt = 0; attempt < 3 && last.done !== true; attempt += 1) {
				last = await pass(t0 + LEGACY_SWEEP_QUIET_WINDOW_MS + HOUR_MS);
			}
			assert.equal(last.done, true);
			assert.equal(existsSync(join(dir, ".legacy-snapshot-sweep.json")), true);

			const after = await pass(t0 + LEGACY_SWEEP_QUIET_WINDOW_MS + HOUR_MS);
			assert.equal(after.scannedRows, 0, "unchanged files are not read again");
			assert.equal(after.done, true);

			// A session copied in later with an old modification time is still checked: marked first, cleaned a day later.
			await store.create({ id: "copied-in", version: 4, createdAt: at, cwd: "/repo" }, entries(true));
			age(dir, "copied-in", 5);
			assert.equal((await pass(t0 + LEGACY_SWEEP_QUIET_WINDOW_MS + HOUR_MS)).tombstonedEntries, 0);
			const copied = await pass(t0 + 2 * LEGACY_SWEEP_QUIET_WINDOW_MS + 2 * HOUR_MS);
			assert.equal(copied.tombstonedEntries, 1);
			assert.doesNotMatch(fileOf(dir, "copied-in"), /worktree_snapshot/);
		} finally {
			await store.close();
		}
	});

	test("a file still being appended keeps its old entries, though its modification time is 26 hours old", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-legacy-jsonl-live-"));
		tempDirs.push(dir);
		const store = await JsonlSessionStore.open(dir, { exactDirectory: true });
		try {
			await store.create({ id: "live", version: 4, createdAt: at, cwd: "/repo" }, entries(true));
			const file = sessionFile(dir, "live");
			const writerTime = new Date(Date.now() - 26 * HOUR_MS);
			utimesSync(file, writerTime, writerTime);
			const t0 = Date.now();
			let tombstoned = 0;
			for (let pass = 0; pass < 5; pass += 1) {
				// This machine's clock runs ahead and moves on a day a pass; no look interval.
				const result = await store.sweepLegacyBackground!({
					nowMs: t0 + (26 + pass * 25) * HOUR_MS,
					lookIntervalMs: 0,
				});
				tombstoned += result.tombstonedEntries;
				// The older client appends between passes; its clock, a day behind, keeps the modification time old.
				appendFileSync(
					file,
					`${JSON.stringify({ type: "message", id: `m${pass + 2}`, parentId: "w1", timestamp: at, message: { role: "user", content: "still here", timestamp: 1 } })}\n`,
				);
				utimesSync(file, writerTime, writerTime);
			}
			assert.equal(tombstoned, 0);
			assert.match(readFileSync(file, "utf8"), /worktree_snapshot/);
		} finally {
			await store.close();
		}
	});

	test("a step of the machine's clock rewrites no file that two looks of one process haven't seen unchanged for the look interval", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-legacy-jsonl-step-"));
		tempDirs.push(dir);
		const store = await JsonlSessionStore.open(dir, { exactDirectory: true });
		try {
			await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, entries(true));
			const t0 = Date.now();
			assert.equal((await store.sweepLegacyBackground!({ nowMs: t0 })).tombstonedEntries, 0);
			const stepped = t0 + LEGACY_SWEEP_QUIET_WINDOW_MS + HOUR_MS;
			assert.equal((await store.sweepLegacyBackground!({ nowMs: stepped })).tombstonedEntries, 0);
			await sleep(60);
			assert.equal(
				(await store.sweepLegacyBackground!({ nowMs: stepped, lookIntervalMs: 50 })).tombstonedEntries,
				1,
			);
		} finally {
			await store.close();
		}
	});
});
