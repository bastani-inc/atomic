import assert from "node:assert/strict";
import {
	createLegacySqlSweepAdapter,
	LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
	LEGACY_SWEEP_QUIET_WINDOW_MS,
	SNAPSHOT_POINTER_CUSTOM_TYPE,
	SqlSessionStore,
	sweepLegacySessionInSql,
	sweepLegacySnapshotsBackgroundInSql,
} from "@bastani/atomic";
import { describe, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import type {
	SqliteDatabase,
	SqliteExecutor,
	SqliteRow,
} from "../../packages/coding-agent/src/core/storage/database.js";
import { SNAPSHOT_EPOCH_TRIGGER } from "../../packages/coding-agent/src/core/storage/session/snapshot-epoch.js";
import { postgresSkipReason, withPostgresDatabase } from "../helpers/postgres-database.js";

const POSTGRES_SWEEP_TIMEOUT_MS = 90_000;

async function seedLegacySchemaAndData(
	db: SqliteDatabase,
	prefix: string,
	nowMs: number,
): Promise<{
	readonly sharedHash: string;
	readonly orphanOldHash: string;
	readonly orphanFreshHash: string;
	readonly chunkedOnlyHash: string;
	readonly chunkedTimestamp: string;
	readonly oldModifiedIso: string;
	readonly recentModifiedIso: string;
}> {
	const tSessions = `${prefix}session_sessions`;
	const tEntries = `${prefix}session_entries`;
	const tEntryChunks = `${prefix}session_entry_chunks`;
	const tCaptureHeadings = `${prefix}session_capture_headings`;
	const tForkSegments = `${prefix}session_fork_segments`;
	const tForkLineage = `${prefix}session_fork_lineage`;
	const tSessionRecords = `${prefix}snapshot_session_records`;
	const tSessionRefs = `${prefix}snapshot_session_refs`;
	const tSessionLinks = `${prefix}snapshot_session_links`;
	const tBlobs = `${prefix}snapshot_blobs`;
	const tBlobChunks = `${prefix}snapshot_blob_chunks`;
	const tRunRefs = `${prefix}snapshot_run_refs`;
	const tRunState = `${prefix}snapshot_run_state`;
	const tCarriedRefs = `${prefix}snapshot_carried_refs`;
	const tCollection = `${prefix}snapshot_collection`;
	const tSources = `${prefix}snapshot_index_sources`;

	const oldModifiedIso = new Date(nowMs - LEGACY_SWEEP_QUIET_WINDOW_MS - 3_600_000).toISOString();
	const recentModifiedIso = new Date(nowMs - 60_000).toISOString();
	const chunkedTimestamp = "2026-11-05T14:22:33.000Z";
	const oldBlobCreatedSec = Math.floor((nowMs - 7_200_000) / 1000);
	const freshBlobCreatedSec = Math.floor((nowMs - 30_000) / 1000);

	const sharedHash = "a".repeat(64);
	const orphanOldHash = "b".repeat(64);
	const orphanFreshHash = "c".repeat(64);
	const chunkedOnlyHash = "d".repeat(64);

	await db.transaction(async (tx) => {
		await tx.exec(`
			CREATE TABLE ${tSessions} (
				id TEXT PRIMARY KEY,
				cwd TEXT NOT NULL,
				created_at TEXT NOT NULL,
				header_json TEXT NOT NULL,
				internal BIGINT NOT NULL,
				last_seq BIGINT NOT NULL,
				modified_at TEXT NOT NULL,
				message_count BIGINT NOT NULL,
				first_message TEXT NOT NULL,
				name TEXT,
				has_name BIGINT NOT NULL,
				summary TEXT,
				summarized_through_id TEXT,
				summary_state TEXT NOT NULL CHECK(summary_state::jsonb IS NOT NULL),
				revision TEXT NOT NULL DEFAULT ''
			);
			CREATE TABLE ${tEntries} (
				session_id TEXT NOT NULL,
				seq BIGINT NOT NULL,
				entry_id TEXT NOT NULL,
				entry_json TEXT NOT NULL,
				chunks BIGINT NOT NULL DEFAULT 0,
				PRIMARY KEY (session_id, seq)
			);
			CREATE TABLE ${tEntryChunks} (
				session_id TEXT NOT NULL,
				seq BIGINT NOT NULL,
				idx BIGINT NOT NULL,
				data BYTEA NOT NULL,
				PRIMARY KEY (session_id, seq, idx)
			);
			CREATE TABLE ${tCaptureHeadings} (
				session_id TEXT NOT NULL,
				seq BIGINT NOT NULL,
				chunks BIGINT NOT NULL,
				heading TEXT,
				PRIMARY KEY (session_id, seq)
			);
			CREATE TABLE ${tForkSegments} (
				session_id TEXT NOT NULL,
				idx BIGINT NOT NULL,
				source_id TEXT NOT NULL,
				from_seq BIGINT NOT NULL,
				to_seq BIGINT NOT NULL,
				base_seq BIGINT NOT NULL,
				PRIMARY KEY (session_id, idx)
			);
			CREATE TABLE ${tForkLineage} (
				session_id TEXT NOT NULL PRIMARY KEY,
				parent_id TEXT,
				cut_seq BIGINT,
				generation TEXT NOT NULL
			);
			CREATE TABLE ${tSessionRecords} (
				session_id TEXT NOT NULL,
				seq BIGINT NOT NULL,
				snapshot_id TEXT NOT NULL,
				hash TEXT NOT NULL,
				PRIMARY KEY (session_id, seq, hash)
			);
			CREATE TABLE ${tSessionRefs} (
				session_id TEXT NOT NULL,
				seq BIGINT NOT NULL,
				root TEXT NOT NULL,
				snapshot_id TEXT NOT NULL,
				prev_seq BIGINT,
				PRIMARY KEY (session_id, seq)
			);
			CREATE TABLE ${tSessionLinks} (
				session_id TEXT NOT NULL,
				seq BIGINT NOT NULL,
				entry_id TEXT NOT NULL,
				parent_id TEXT,
				anchor_seq BIGINT,
				children BIGINT NOT NULL DEFAULT 0,
				broken BIGINT NOT NULL DEFAULT 0,
				PRIMARY KEY (session_id, seq)
			);
			CREATE TABLE ${tBlobs} (
				hash TEXT PRIMARY KEY,
				bytes BIGINT NOT NULL,
				data BYTEA NOT NULL,
				created_at BIGINT NOT NULL
			);
			CREATE TABLE ${tBlobChunks} (
				hash TEXT NOT NULL,
				idx BIGINT NOT NULL,
				data BYTEA NOT NULL,
				PRIMARY KEY (hash, idx)
			);
			CREATE TABLE ${tRunRefs} (
				run_id TEXT NOT NULL,
				hash TEXT NOT NULL,
				PRIMARY KEY (run_id, hash)
			);
			CREATE TABLE ${tRunState} (
				run_id TEXT PRIMARY KEY,
				retained BIGINT NOT NULL,
				seq BIGINT NOT NULL
			);
			CREATE TABLE ${tCarriedRefs} (
				owner TEXT NOT NULL,
				hash TEXT NOT NULL,
				PRIMARY KEY (owner, hash)
			);
			CREATE TABLE ${tCollection} (
				id BIGINT PRIMARY KEY,
				claimed_at BIGINT,
				holder TEXT,
				finished_at BIGINT
			);
			CREATE TABLE ${tSources} (
				source TEXT PRIMARY KEY,
				watermark BIGINT NOT NULL,
				backfilled_through BIGINT NOT NULL
			);
			INSERT INTO ${tCollection} (id) VALUES (1);
			INSERT INTO ${tSources} (source, watermark, backfilled_through) VALUES ('session-entries', 10, 10);
			INSERT INTO ${tSources} (source, watermark, backfilled_through) VALUES ('journal-events', 5, 5);
		`);

		const insertSession = async (id: string, modifiedAt: string, lastSeq: number, rev: string, epoch: string) => {
			const header = JSON.stringify({ version: 4, id, createdAt: modifiedAt, cwd: "/repo" });
			const summaryState = JSON.stringify({
				version: 1,
				messageCount: 1,
				firstMessage: "hello",
				epoch,
				resume: { version: 6, seq: lastSeq, epoch, snapshotHeads: { "/repo": { latest: [2, "legacy-1"] } } },
				windowResume: { version: 6, seq: lastSeq, epoch },
			});
			await tx.run(
				`INSERT INTO ${tSessions} (id, cwd, created_at, header_json, internal, last_seq, modified_at, message_count, first_message, name, has_name, summary, summarized_through_id, summary_state, revision)
				 VALUES (?, ?, ?, ?, 0, ?, ?, 1, ?, NULL, 0, NULL, NULL, ?, ?)`,
				id,
				"/repo",
				modifiedAt,
				header,
				lastSeq,
				modifiedAt,
				JSON.stringify("hello"),
				summaryState,
				rev,
			);
		};

		await insertSession("s-old", oldModifiedIso, 4, "rev-old-1", "epoch-old");
		await insertSession("s-fork-child", oldModifiedIso, 5, "rev-child-1", "epoch-child");
		await insertSession("s-recent", recentModifiedIso, 2, "rev-recent-1", "epoch-recent");

		await tx.run(`INSERT INTO ${tForkSegments} VALUES ('s-fork-child', 0, 's-old', 1, 4, 0)`);
		await tx.run(`INSERT INTO ${tForkLineage} VALUES ('s-fork-child', 's-old', 4, 'gen-1')`);

		// s-old: seq 1 message, seq 2 plain legacy snapshot, seq 3 chunked legacy snapshot, seq 4 v2 custom pointer
		await tx.run(
			`INSERT INTO ${tEntries} VALUES (?, ?, ?, ?, 0)`,
			"s-old",
			1,
			"m1",
			JSON.stringify({
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: oldModifiedIso,
				message: { role: "user", content: "hello", timestamp: 1 },
			}),
		);
		await tx.run(
			`INSERT INTO ${tEntries} VALUES (?, ?, ?, ?, 0)`,
			"s-old",
			2,
			"snap1",
			JSON.stringify({
				type: "worktree_snapshot",
				id: "snap1",
				parentId: "m1",
				timestamp: oldModifiedIso,
				root: "/repo",
				snapshotId: "legacy-1",
				blobs: { [sharedHash]: "x", [orphanOldHash]: "y" },
			}),
		);
		// Chunked legacy entry at seq 3: stub has NO timestamp and NO blobs; full JSON lives in entry_chunks!
		const fullChunkedEntry = JSON.stringify({
			type: "worktree_snapshot",
			id: "snap-chunked",
			parentId: "snap1",
			timestamp: chunkedTimestamp,
			root: "/repo",
			snapshotId: "legacy-chunked",
			snapshot: { id: "legacy-chunked", chain: [{ patch: orphanOldHash }] },
		});
		const chunkBytes = Buffer.from(fullChunkedEntry, "utf8");
		const mid = Math.floor(chunkBytes.byteLength / 2);
		await tx.run(
			`INSERT INTO ${tEntries} VALUES (?, ?, ?, ?, 2)`,
			"s-old",
			3,
			"snap-chunked",
			JSON.stringify({ type: "worktree_snapshot", id: "snap-chunked", parentId: "snap1" }),
		);
		await tx.run(`INSERT INTO ${tEntryChunks} VALUES (?, ?, 0, ?)`, "s-old", 3, chunkBytes.subarray(0, mid));
		await tx.run(`INSERT INTO ${tEntryChunks} VALUES (?, ?, 1, ?)`, "s-old", 3, chunkBytes.subarray(mid));
		await tx.run(
			`INSERT INTO ${tEntries} VALUES (?, ?, ?, ?, 0)`,
			"s-old",
			4,
			"ptr2",
			JSON.stringify({
				type: "custom",
				id: "ptr2",
				parentId: "snap-chunked",
				timestamp: oldModifiedIso,
				customType: SNAPSHOT_POINTER_CUSTOM_TYPE,
				data: { version: 2, snapshotId: "snap-new" },
			}),
		);

		await tx.run(`INSERT INTO ${tCaptureHeadings} VALUES ('s-old', 2, 0, '{}')`);
		await tx.run(`INSERT INTO ${tCaptureHeadings} VALUES ('s-old', 3, 2, '{}')`);
		await tx.run(`INSERT INTO ${tSessionRecords} VALUES ('s-old', 2, 'legacy-1', ?)`, sharedHash);
		await tx.run(`INSERT INTO ${tSessionRecords} VALUES ('s-old', 2, 'legacy-1', ?)`, orphanOldHash);
		await tx.run(`INSERT INTO ${tSessionRefs} VALUES ('s-old', 2, '/repo', 'legacy-1', NULL)`);
		await tx.run(`INSERT INTO ${tSessionRefs} VALUES ('s-old', 3, '/repo', 'legacy-chunked', 2)`);
		await tx.run(`INSERT INTO ${tSessionLinks} VALUES ('s-old', 4, 'ptr2', 'snap-chunked', 3, 0, 0)`);

		// s-recent (< 24h): has a CHUNKED legacy entry referencing `chunkedOnlyHash` AND `sharedHash`
		// with NO snapshot_session_records entry for `chunkedOnlyHash` (simulating incomplete 0.10.31 index!).
		const recentFullChunked = JSON.stringify({
			type: "worktree_snapshot",
			id: "snap-r-chunked",
			parentId: null,
			timestamp: recentModifiedIso,
			root: "/repo",
			snapshotId: "legacy-r1",
			snapshot: { id: "legacy-r1", chain: [{ patch: sharedHash }, { patch: chunkedOnlyHash }] },
		});
		const recentBytes = Buffer.from(recentFullChunked, "utf8");
		const recentMid = Math.floor(recentBytes.byteLength / 2);
		await tx.run(
			`INSERT INTO ${tEntries} VALUES (?, ?, ?, ?, 2)`,
			"s-recent",
			1,
			"snap-r-chunked",
			JSON.stringify({ type: "worktree_snapshot", id: "snap-r-chunked", parentId: null }),
		);
		await tx.run(
			`INSERT INTO ${tEntryChunks} VALUES (?, ?, 0, ?)`,
			"s-recent",
			1,
			recentBytes.subarray(0, recentMid),
		);
		await tx.run(`INSERT INTO ${tEntryChunks} VALUES (?, ?, 1, ?)`, "s-recent", 1, recentBytes.subarray(recentMid));

		// Blobs: sharedHash, chunkedOnlyHash, orphanOldHash (past grace), orphanFreshHash (within grace)
		for (const [hash, createdAt] of [
			[sharedHash, oldBlobCreatedSec],
			[chunkedOnlyHash, oldBlobCreatedSec],
			[orphanOldHash, oldBlobCreatedSec],
			[orphanFreshHash, freshBlobCreatedSec],
		] as const) {
			await tx.run(`INSERT INTO ${tBlobs} VALUES (?, 10, ?, ?)`, hash, new Uint8Array(10), createdAt);
		}
		await tx.run(`INSERT INTO ${tBlobChunks} VALUES (?, 0, ?)`, orphanOldHash, new Uint8Array(10));
		await tx.run(`INSERT INTO ${tRunRefs} VALUES ('run-1', ?)`, orphanOldHash);
		await tx.run(`INSERT INTO ${tRunState} VALUES ('run-1', 0, 1)`);
		await tx.run(`INSERT INTO ${tCarriedRefs} VALUES ('owner-1', ?)`, orphanOldHash);
	});

	return {
		sharedHash,
		orphanOldHash,
		orphanFreshHash,
		chunkedOnlyHash,
		chunkedTimestamp,
		oldModifiedIso,
		recentModifiedIso,
	};
}

describe.skipIf(postgresSkipReason !== undefined)(
	"PostgreSQL legacy 0.10.31 snapshot lazy deletion (SQ-1, SQ-2, SQ-3)",
	() => {
		test(
			"commits tombstones with NOT NULL summary_state, bumps TEXT revision on session and fork children, preserves chunked timestamps and chunked blob refs, and uses budgeted PK cursors",
			async () => {
				await withPostgresDatabase(async (scope) => {
					const db = await scope.open();
					const prefix = "team_";
					const nowMs = Date.parse("2026-12-05T12:00:00Z");
					const seeded = await seedLegacySchemaAndData(db, prefix, nowMs);

					// Wrap db to assert no query executes an unbounded full-table scan of session_entries.
					const entryQueries: string[] = [];
					const wrapExecutor = (exec: SqliteExecutor): SqliteExecutor => ({
						exec: (sql) => exec.exec(sql),
						run: (sql, ...params) => exec.run(sql, ...params),
						get: <T extends SqliteRow>(sql: string, ...params: Parameters<SqliteExecutor["get"]>[1][]) => {
							if (sql.includes(`${prefix}session_entries`)) entryQueries.push(sql);
							return exec.get<T>(sql, ...params);
						},
						all: <T extends SqliteRow>(sql: string, ...params: Parameters<SqliteExecutor["all"]>[1][]) => {
							if (sql.includes(`${prefix}session_entries`)) entryQueries.push(sql);
							return exec.all<T>(sql, ...params);
						},
					});
					const tracedDb: SqliteDatabase = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
						all: <T extends SqliteRow>(sql: string, ...params: Parameters<SqliteExecutor["all"]>[1][]) => {
							if (sql.includes(`${prefix}session_entries`)) entryQueries.push(sql);
							return db.all<T>(sql, ...params);
						},
						get: <T extends SqliteRow>(sql: string, ...params: Parameters<SqliteExecutor["get"]>[1][]) => {
							if (sql.includes(`${prefix}session_entries`)) entryQueries.push(sql);
							return db.get<T>(sql, ...params);
						},
						transaction: <T>(
							fn: (tx: SqliteExecutor) => Promise<T>,
							options?: Parameters<SqliteDatabase["transaction"]>[1],
						) => db.transaction((tx) => fn(wrapExecutor(tx)), options),
					});

					const adapter = createLegacySqlSweepAdapter(tracedDb, { prefix });

					// 1. Per-session sweep on s-old (SQ-1 + SQ-2).
					const openRes = await sweepLegacySessionInSql(adapter, "s-old");
					assert.equal(openRes.tombstonedEntries, 2);
					assert.equal(openRes.deletedBlobs, 0);

					// Verify tombstones COMMITTED on Postgres (SQ-1) and chunked entry kept its real timestamp (SQ-2)!
					const rows = await db.all<{ seq: number; entry_json: string; chunks: number }>(
						`SELECT seq, entry_json, chunks FROM ${prefix}session_entries WHERE session_id = 's-old' ORDER BY seq ASC`,
					);
					assert.equal(rows.length, 4);
					assert.equal(JSON.parse(rows[0]!.entry_json).type, "message");
					assert.deepEqual(JSON.parse(rows[1]!.entry_json), {
						type: "custom",
						id: "snap1",
						parentId: "m1",
						timestamp: seeded.oldModifiedIso,
						customType: LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
					});
					assert.deepEqual(JSON.parse(rows[2]!.entry_json), {
						type: "custom",
						id: "snap-chunked",
						parentId: "snap1",
						timestamp: seeded.chunkedTimestamp,
						customType: LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
					});
					assert.equal(Number(rows[2]!.chunks), 0);
					assert.equal(JSON.parse(rows[3]!.entry_json).customType, SNAPSHOT_POINTER_CUSTOM_TYPE);

					// Verify entry_chunks, capture_headings, snapshot_session_records, snapshot_session_refs, anchor_seq cleared.
					assert.equal(
						(await db.all(`SELECT 1 FROM ${prefix}session_entry_chunks WHERE session_id = 's-old'`)).length,
						0,
					);
					assert.equal(
						(await db.all(`SELECT 1 FROM ${prefix}session_capture_headings WHERE session_id = 's-old'`)).length,
						0,
					);
					assert.equal(
						(await db.all(`SELECT 1 FROM ${prefix}snapshot_session_records WHERE session_id = 's-old'`)).length,
						0,
					);
					assert.equal(
						(await db.all(`SELECT 1 FROM ${prefix}snapshot_session_refs WHERE session_id = 's-old'`)).length,
						0,
					);
					const linkRow = await db.get<{ anchor_seq: number | null }>(
						`SELECT anchor_seq FROM ${prefix}snapshot_session_links WHERE session_id = 's-old' AND seq = 4`,
					);
					assert.equal(linkRow?.anchor_seq, null);

					// Verify SQ-1: BOTH s-old AND fork child s-fork-child had cached resume stripped, epoch preserved, and TEXT revision bumped!
					for (const [id, oldRev, expectedEpoch] of [
						["s-old", "rev-old-1", "epoch-old"],
						["s-fork-child", "rev-child-1", "epoch-child"],
					] as const) {
						const sess = await db.get<{ summary_state: string; revision: string }>(
							`SELECT summary_state, revision FROM ${prefix}session_sessions WHERE id = ?`,
							id,
						);
						assert.ok(sess, `session ${id} should exist`);
						assert.notEqual(sess.revision, oldRev, `${id} revision must be bumped`);
						assert.ok(sess.revision.length > 0);
						const parsed = JSON.parse(sess.summary_state) as Record<string, unknown>;
						assert.equal(parsed.resume, undefined, `${id} cached resume must be cleared`);
						assert.equal(parsed.windowResume, undefined, `${id} cached windowResume must be cleared`);
						assert.equal(parsed.epoch, expectedEpoch, `${id} epoch must stay intact`);
					}

					// Remove run_refs/carried_refs for orphanOldHash so orphanOldHash is truly unreferenced while chunkedOnlyHash is ONLY referenced inside s-recent's chunked entry!
					await db.run(`DELETE FROM ${prefix}snapshot_run_refs`);
					await db.run(`DELETE FROM ${prefix}snapshot_carried_refs`);

					// 2. Background sweep at nowMs: s-recent is within 24h quiet window, so s-recent stays untouched,
					// and BOTH sharedHash AND chunkedOnlyHash MUST BE PROTECTED (SQ-2)! Only orphanOldHash is deleted!
					const bg1 = await sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs });
					assert.equal(bg1.tombstonedEntries, 0);
					assert.equal(bg1.deletedBlobs, 1);
					assert.equal(bg1.remainingLegacyEntries, 1);

					const blobsAfterBg1 = (
						await db.all<{ hash: string }>(`SELECT hash FROM ${prefix}snapshot_blobs ORDER BY hash ASC`)
					).map((r) => r.hash);
					assert.deepEqual(blobsAfterBg1, [seeded.sharedHash, seeded.orphanFreshHash, seeded.chunkedOnlyHash]);

					// 3. Budget exhaustion test (SQ-3): with maxScanPages=1 and scanPageSize=1, scan cannot finish -> deletes 0 blobs!
					const futureMs = nowMs + LEGACY_SWEEP_QUIET_WINDOW_MS + 7_200_000;
					const bgBudget = await sweepLegacySnapshotsBackgroundInSql(adapter, {
						nowMs: futureMs,
						maxSessions: 0,
						scanPageSize: 1,
						maxScanPages: 1,
					});
					assert.equal(bgBudget.deletedBlobs, 0);
					assert.equal(bgBudget.scanIncomplete, true);

					// 4. Full background sweep after 24h quiet window: tombstones s-recent's chunked entry preserving timestamp and deletes all remaining blobs!
					const bg2 = await sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs: futureMs });
					assert.equal(bg2.tombstonedEntries, 1);
					assert.equal(bg2.deletedBlobs, 3);
					assert.equal(bg2.remainingLegacyEntries, 0);
					assert.equal((await db.all(`SELECT hash FROM ${prefix}snapshot_blobs`)).length, 0);
					assert.equal((await db.all(`SELECT 1 FROM ${prefix}snapshot_run_state`)).length, 0);

					const recentRow = await db.get<{ entry_json: string; chunks: number }>(
						`SELECT entry_json, chunks FROM ${prefix}session_entries WHERE session_id = 's-recent' AND seq = 1`,
					);
					assert.deepEqual(JSON.parse(recentRow!.entry_json), {
						type: "custom",
						id: "snap-r-chunked",
						parentId: null,
						timestamp: seeded.recentModifiedIso,
						customType: LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
					});
					assert.equal(Number(recentRow!.chunks), 0);

					// Verify SQ-3: EVERY query touching session_entries was bounded (contained LIMIT)!
					assert.ok(entryQueries.length > 0, "expected session_entries queries to be traced");
					for (const sql of entryQueries) {
						assert.match(sql, /\bLIMIT\b/i, `unbounded session_entries scan detected: ${sql}`);
					}
				});
			},
			POSTGRES_SWEEP_TIMEOUT_MS,
		);

		test(
			"works cleanly on a PostgreSQL database where an earlier Atomic enabled --snapshot-cleanup (atomic_snapshot_epoch_1 trigger active)",
			async () => {
				await withPostgresDatabase(async (scope) => {
					const db = await scope.open();
					const prefix = "epoch_";
					const nowMs = Date.parse("2026-12-05T12:00:00Z");

					// Open a normal SqlSessionStore first so all standard session tables/views/triggers exist,
					// then attach legacy snapshot tables + the exact 0.10.31 `atomic_snapshot_epoch_1` fence trigger!
					const store = await SqlSessionStore.open(db, { prefix });
					try {
						const tBlobs = `${prefix}snapshot_blobs`;
						const tBlobChunks = `${prefix}snapshot_blob_chunks`;
						const tSessionRecords = `${prefix}snapshot_session_records`;
						const tSessionRefs = `${prefix}snapshot_session_refs`;
						const tSessionLinks = `${prefix}snapshot_session_links`;
						const tCollection = `${prefix}snapshot_collection`;
						const tEntries = `${prefix}session_entries`;
						const oldIso = new Date(nowMs - LEGACY_SWEEP_QUIET_WINDOW_MS - 3_600_000).toISOString();
						const oldBlobSec = Math.floor((nowMs - 7_200_000) / 1000);
						const hash = "9".repeat(64);

						await db.exec(`
							CREATE TABLE ${tBlobs} (hash TEXT PRIMARY KEY, bytes BIGINT NOT NULL, data BYTEA NOT NULL, created_at BIGINT NOT NULL);
							CREATE TABLE ${tBlobChunks} (hash TEXT NOT NULL, idx BIGINT NOT NULL, data BYTEA NOT NULL, PRIMARY KEY (hash, idx));
							CREATE TABLE ${tSessionRecords} (session_id TEXT NOT NULL, seq BIGINT NOT NULL, snapshot_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (session_id, seq, hash));
							CREATE TABLE ${tSessionRefs} (session_id TEXT NOT NULL, seq BIGINT NOT NULL, root TEXT NOT NULL, snapshot_id TEXT NOT NULL, prev_seq BIGINT, PRIMARY KEY (session_id, seq));
							CREATE TABLE ${tCollection} (id BIGINT PRIMARY KEY, claimed_at BIGINT, holder TEXT, finished_at BIGINT);
							INSERT INTO ${tCollection} (id) VALUES (1);
						`);

						await store.create({ id: "s-epoch", version: 4, createdAt: oldIso, cwd: "/repo" }, [
							{
								type: "message",
								id: "m1",
								parentId: null,
								timestamp: oldIso,
								message: { role: "user", content: "hello", timestamp: 1 },
							},
							{
								type: "worktree_snapshot",
								id: "w1",
								parentId: "m1",
								timestamp: oldIso,
								root: "/repo",
								snapshotId: "snap-epoch",
								blobs: { [hash]: "x" },
							} as unknown as SessionEntry,
						]);
						await db.run(`UPDATE ${prefix}session_sessions SET modified_at = ? WHERE id = 's-epoch'`, oldIso);
						await db.run(
							`INSERT INTO ${tBlobs} VALUES (?, 4, ?, ?)`,
							hash,
							new Uint8Array([1, 2, 3, 4]),
							oldBlobSec,
						);
						await db.run(`INSERT INTO ${tSessionRecords} VALUES ('s-epoch', 2, 'snap-epoch', ?)`, hash);
						await db.run(`INSERT INTO ${tSessionRefs} VALUES ('s-epoch', 2, '/repo', 'snap-epoch', NULL)`);

						// Install the exact 0.10.31 snapshot-epoch fence trigger on all guarded tables!
						const fenceFn = `${tBlobs}_epoch_fence_fn`;
						const fencedTables = [
							tBlobs,
							tBlobChunks,
							tSessionRecords,
							tSessionRefs,
							tSessionLinks,
							tCollection,
							tEntries,
						];
						await db.exec(`
							CREATE FUNCTION ${fenceFn}() RETURNS trigger LANGUAGE plpgsql AS $atomic$
							BEGIN
								IF (
									current_setting('atomic.snapshot_record_transaction', true) = '${tBlobs}:' || pg_current_xact_id_if_assigned()::text
									AND current_setting('transaction_isolation') = 'read committed'
								) IS NOT TRUE THEN
									RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'snapshot epoch protocol required';
								END IF;
								RETURN NULL;
							END $atomic$;
							${fencedTables
								.map(
									(table) =>
										`CREATE TRIGGER ${SNAPSHOT_EPOCH_TRIGGER} BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION ${fenceFn}();`,
								)
								.join("\n")}
						`);

						// Prove the fence trigger is genuinely enforcing (a bare unauthorized write fails with 55000).
						await assert.rejects(db.run(`DELETE FROM ${tBlobs} WHERE hash = ?`, hash), (error: unknown) => {
							const cause =
								error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : String(error);
							assert.match(cause, /snapshot epoch protocol required|55000/);
							return true;
						});

						// 1. Normal SqlSessionStore writes still succeed with the old trigger present!
						await store.append(
							"s-epoch",
							[
								{
									type: "message",
									id: "m2",
									parentId: "w1",
									timestamp: new Date(nowMs).toISOString(),
									message: { role: "user", content: "normal write", timestamp: 2 },
								},
							],
							{ expectSeq: 2 },
						);

						// 2. Per-session lazy sweep commits tombstones and clears derived rows cleanly under the fence trigger!
						const openRes = await store.sweepLegacySession("s-epoch");
						assert.equal(openRes.tombstonedEntries, 1);
						const sweptRow = await db.get<{ entry_json: string }>(
							`SELECT entry_json FROM ${tEntries} WHERE session_id = 's-epoch' AND seq = 2`,
						);
						assert.equal(JSON.parse(sweptRow!.entry_json).customType, LEGACY_SNAPSHOT_TOMBSTONE_TYPE);

						// 3. Background sweep acquires/releases the collection lease and deletes the unreferenced blob cleanly!
						const bgRes = await store.sweepLegacyBackground({ nowMs });
						assert.equal(bgRes.deletedBlobs, 1);
						assert.equal((await db.all(`SELECT hash FROM ${tBlobs}`)).length, 0);
					} finally {
						await store.close();
					}
				});
			},
			POSTGRES_SWEEP_TIMEOUT_MS,
		);
	},
);
