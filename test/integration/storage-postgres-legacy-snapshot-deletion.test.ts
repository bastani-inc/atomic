import assert from "node:assert/strict";
import { SqlSessionStore } from "@bastani/atomic";
import pg from "pg";
import { describe, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import {
	createLegacySqlSweepAdapter,
	LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
	LEGACY_SWEEP_QUIET_WINDOW_MS,
	SNAPSHOT_POINTER_CUSTOM_TYPE,
	sweepLegacySessionInSql,
	sweepLegacySnapshotsBackgroundInSql,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import type {
	SqliteDatabase,
	SqliteExecutor,
	SqliteRow,
} from "../../packages/coding-agent/src/core/storage/database.js";
import { SNAPSHOT_EPOCH_TRIGGER } from "../../packages/coding-agent/src/core/storage/session/snapshot-epoch.js";
import { hash, iso, LegacyStoreFixture, legacySnapshot } from "../helpers/legacy-snapshot-fixture.js";
import { postgresSkipReason, postgresTestPassword, withPostgresDatabase } from "../helpers/postgres-database.js";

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
				PRIMARY KEY (session_id, seq),
				row_order BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE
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

describe.skipIf(postgresSkipReason !== undefined)("PostgreSQL legacy 0.10.31 snapshot lazy deletion", () => {
	test(
		"commits tombstones with NOT NULL summary_state, bumps TEXT revision on session and fork children, preserves chunked timestamps, bounds every read of the entries table, and removes blobs only after a clean walk",
		async () => {
			await withPostgresDatabase(async (scope) => {
				const db = await scope.open();
				const prefix = "team_";
				const nowMs = Date.now();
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

				// 1. Per-session sweep on s-old.
				const openRes = await sweepLegacySessionInSql(adapter, "s-old");
				assert.equal(openRes.tombstonedEntries, 2);
				assert.equal(openRes.deletedBlobs, 0);

				// Verify tombstones committed on Postgres and chunked entry kept its real timestamp.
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

				// Verify both s-old and fork child s-fork-child had cached resume stripped, epoch preserved, and TEXT revision bumped.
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

				// 2. Background pass at nowMs: its first look at s-recent keeps its entry, and a walk that left an old entry in
				// place deletes no blob.
				const bg1 = await sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs });
				assert.equal(bg1.tombstonedEntries, 0);
				assert.equal(bg1.deletedBlobs, 0);
				assert.equal(bg1.done, false);
				const blobsAfterBg1 = (
					await db.all<{ hash: string }>(`SELECT hash FROM ${prefix}snapshot_blobs ORDER BY hash ASC`)
				).map((r) => r.hash);
				assert.deepEqual(blobsAfterBg1, [
					seeded.sharedHash,
					seeded.orphanOldHash,
					seeded.orphanFreshHash,
					seeded.chunkedOnlyHash,
				]);

				// 3. One row per pass: each pass reads only its budget and the walk keeps its place between passes.
				const futureMs = nowMs + LEGACY_SWEEP_QUIET_WINDOW_MS + 7_200_000;
				const small = await sweepLegacySnapshotsBackgroundInSql(adapter, {
					nowMs: futureMs,
					quietWindowMs: 0,
					scanPageSize: 1,
					maxScanPages: 1,
				});
				assert.equal(small.scannedRows, 1);
				assert.equal(small.deletedBlobs, 0);

				// 4. The rest of the walk, which finds s-recent unchanged since the first look (here with no quiet window): it
				// tombstones s-recent's chunked entry keeping its timestamp, ends clean, and deletes every blob stored more
				// than the grace before it began.
				const bg2 = await sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs: futureMs, quietWindowMs: 0 });
				assert.equal(bg2.tombstonedEntries, 1);
				assert.equal(bg2.deletedBlobs, 3);
				assert.deepEqual(
					(await db.all<{ hash: string }>(`SELECT hash FROM ${prefix}snapshot_blobs`)).map((r) => r.hash),
					[seeded.orphanFreshHash],
				);
				assert.equal((await db.all(`SELECT 1 FROM ${prefix}snapshot_blob_chunks`)).length, 0);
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

				// Verify every query touching session_entries was bounded (contained LIMIT).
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
				const nowMs = Date.now();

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
});

describe.skipIf(postgresSkipReason !== undefined)("PostgreSQL legacy snapshot sweep beside a 0.10.31 client", () => {
	for (const writer of ["0.10.31", "lock-free"] as const) {
		test(
			writer === "0.10.31"
				? "a 0.10.31 save started between the sweep's reads and its writes waits for them, and keeps its entry and blob"
				: "a save that takes no lock, landing between the sweep's reads and its writes, keeps its entry and blob",
			async () => {
				await withPostgresDatabase(async (scope) => {
					const sweepDb = await scope.open();
					const store = await LegacyStoreFixture.create(sweepDb, { prefix: "race_" });
					const [blobs, entries, records, refs, sessions] = (
						["blobs", "entries", "sessionRecords", "sessionRefs", "sessions"] as const
					).map((table) => store.table(table));
					const now = Date.now();
					const hourMs = 3_600_000;
					const threeHoursAgo = Math.floor((now - 3 * hourMs) / 1000);
					const [pinned, fresh, reused] = [hash("a"), hash("b"), hash("c")];

					// A session nobody used for three days, with one old snapshot entry whose blob a record pins.
					await store.session("s", iso(now - 72 * hourMs));
					await store.entry(
						"s",
						1,
						legacySnapshot("o1", null, iso(now - 72 * hourMs), { blobs: { [pinned]: "x" } }),
					);
					await store.insert("sessionRecords", { session_id: "s", seq: 1, hash: pinned });
					await store.insert("sessionRefs", { session_id: "s", seq: 1, snapshot_id: "snap-o1", prev_seq: null });
					await store.blob(pinned, threeHoursAgo);

					// What a 0.10.31 client writes to save a snapshot of the session: the blob, stamped now (which refreshes a
					// stored copy and stores it again if it is gone), then the entry, its record and ref, and the session's
					// modification time. 0.10.31 writes the blob in a transaction of the blob table's domain and the rest in
					// one of the session's; each holds the database's advisory lock shared. The lock-free writer sends the
					// same statements one by one on a plain connection.
					const blobWrite = (blobHash: string): [string, unknown[]] => [
						`INSERT INTO ${blobs} (hash, data, created_at) VALUES ($1, $2, $3) ON CONFLICT (hash) DO UPDATE SET created_at = excluded.created_at`,
						[blobHash, new Uint8Array(4), Math.floor(Date.now() / 1000)],
					];
					const sessionWrites = (seq: number, blobHash: string): [string, unknown[]][] => [
						[
							`INSERT INTO ${entries} (session_id, seq, entry_id, entry_json, chunks) VALUES ($1, $2, $3, $4, 0)`,
							[
								"s",
								seq,
								`w${seq}`,
								JSON.stringify(
									legacySnapshot(`w${seq}`, null, iso(Date.now()), { blobs: { [blobHash]: "x" } }),
								),
							],
						],
						[`INSERT INTO ${records} (session_id, seq, hash) VALUES ($1, $2, $3)`, ["s", seq, blobHash]],
						[
							`INSERT INTO ${refs} (session_id, seq, snapshot_id, prev_seq) VALUES ($1, $2, $3, $4)`,
							["s", seq, `snap-w${seq}`, seq - 1],
						],
						[`UPDATE ${sessions} SET modified_at = $1 WHERE id = $2`, [iso(Date.now()), "s"]],
					];
					const olderClient = writer === "0.10.31" ? await scope.open() : undefined;
					// The URL the scope gives has no password, and `pg` takes the connection string's over its own option.
					const rawUrl = new URL(scope.url);
					if (postgresTestPassword !== undefined) rawUrl.password = postgresTestPassword;
					const raw = writer === "lock-free" ? new pg.Client({ connectionString: rawUrl.href }) : undefined;
					const inTransaction = (domain: string, writes: [string, unknown[]][]) =>
						olderClient!.transaction(
							async (tx) => {
								for (const [sql, params] of writes) {
									await tx.run(sql.replace(/\$\d+/gu, "?"), ...(params as never[]));
								}
							},
							{ retryTransientFailures: true, concurrency: { kind: "serial", domain } },
						);
					const olderClientSaves = async (seq: number, blobHash: string): Promise<void> => {
						if (raw !== undefined) {
							for (const [sql, params] of [blobWrite(blobHash), ...sessionWrites(seq, blobHash)]) {
								await raw.query(sql, params);
							}
							return;
						}
						await inTransaction(blobs, [blobWrite(blobHash)]);
						await inTransaction(`${sessions}:s`, sessionWrites(seq, blobHash));
					};

					// The save starts just before the sweep's first write that its reads decided: the rewrite of an old entry
					// it selected, and the delete of an old blob it listed. Whether the save finished before the sweep went on
					// is recorded.
					const saves: Promise<void>[] = [];
					const landedInside: boolean[] = [];
					const pending: { beforeTombstone?: () => Promise<void>; beforeBlobDelete?: () => Promise<void> } = {};
					const startSave = async (seq: number, blobHash: string): Promise<void> => {
						const save = olderClientSaves(seq, blobHash);
						saves.push(save);
						let timer: ReturnType<typeof setTimeout> | undefined;
						landedInside.push(
							await Promise.race([
								save.then(() => true),
								new Promise<boolean>((resolve) => {
									timer = setTimeout(() => resolve(false), 1_500);
								}),
							]),
						);
						clearTimeout(timer);
					};
					const hooked = (tx: SqliteExecutor): SqliteExecutor => ({
						exec: (sql) => tx.exec(sql),
						run: async (sql, ...params) => {
							const hook = sql.startsWith(`UPDATE ${entries} SET entry_json`)
								? "beforeTombstone"
								: sql.startsWith(`DELETE FROM ${blobs} WHERE hash = ?`)
									? "beforeBlobDelete"
									: undefined;
							const save = hook === undefined ? undefined : pending[hook];
							if (hook !== undefined && save !== undefined) {
								delete pending[hook];
								await save();
							}
							return tx.run(sql, ...params);
						},
						get: <T extends SqliteRow>(sql: string, ...params: Parameters<SqliteExecutor["get"]>[1][]) =>
							tx.get<T>(sql, ...params),
						all: <T extends SqliteRow>(sql: string, ...params: Parameters<SqliteExecutor["all"]>[1][]) =>
							tx.all<T>(sql, ...params),
					});
					const hookedDb: SqliteDatabase = Object.assign(Object.create(Object.getPrototypeOf(sweepDb)), sweepDb, {
						transaction: <T>(
							fn: (tx: SqliteExecutor) => Promise<T>,
							options?: Parameters<SqliteDatabase["transaction"]>[1],
						) => sweepDb.transaction((tx) => fn(hooked(tx)), options),
					});
					const adapter = createLegacySqlSweepAdapter(hookedDb, { prefix: store.prefix });
					const settle = async () => {
						await Promise.all(saves.splice(0));
					};

					try {
						await raw?.connect();
						await raw?.query("SET search_path TO atomic");

						// A first look at the session; a later look that finds it unchanged clears its old entries (here with no
						// quiet window).
						const look = await sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs: now });
						assert.equal(look.tombstonedEntries, 0);
						const pass = () => sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs: now, quietWindowMs: 0 });

						// 1. The pass rewrites only the entry it selected, and deletes the blob only that entry named. The
						// snapshot saved meanwhile keeps its entry, record, ref and blob.
						pending.beforeTombstone = () => startSave(2, fresh);
						const first = await pass();
						await settle();
						assert.equal(pending.beforeTombstone, undefined, "the save started inside the pass");
						assert.equal(first.tombstonedEntries, 1);
						assert.equal(first.deletedBlobs, 1);
						assert.equal((await store.entryAt("s", 1)).customType, LEGACY_SNAPSHOT_TOMBSTONE_TYPE);
						assert.equal((await store.entryAt("s", 2)).type, "worktree_snapshot");
						assert.equal(await store.count("sessionRecords", "seq = 2"), 1);
						assert.equal(await store.count("sessionRefs", "seq = 2"), 1);
						assert.deepEqual(await store.blobHashes(), [fresh]);

						// 2. The next pass finds the session changed by that save and only looks again, and then deletes an old
						// blob nothing names, which the older client re-uses in a save it starts just before the delete. A
						// 0.10.31 save waits, so the blob goes and the save stores it again; a save that lands first refreshes
						// and pins it, and the delete keeps it.
						await store.blob(reused, threeHoursAgo);
						pending.beforeBlobDelete = () => startSave(3, reused);
						const second = await pass();
						await settle();
						assert.equal(pending.beforeBlobDelete, undefined, "the save started inside the blob deletion");
						assert.equal(second.tombstonedEntries, 0);
						assert.equal(second.deletedBlobs, writer === "0.10.31" ? 1 : 0);
						assert.equal((await store.entryAt("s", 2)).type, "worktree_snapshot");
						assert.equal((await store.entryAt("s", 3)).type, "worktree_snapshot");
						assert.equal(await store.count("sessionRecords", "seq = 3"), 1);
						assert.deepEqual(await store.blobHashes(), [fresh, reused].sort());

						// 3. The session changed again since that look, so the next pass looks again; the one after finds it
						// unchanged and clears both new entries, keeping the blobs the saves stored until their grace has passed.
						assert.equal((await pass()).tombstonedEntries, 0);
						const fourth = await pass();
						assert.equal(fourth.tombstonedEntries, 2);
						assert.equal(fourth.deletedBlobs, 0);
						assert.equal((await store.entryAt("s", 2)).customType, LEGACY_SNAPSHOT_TOMBSTONE_TYPE);
						assert.equal((await store.entryAt("s", 3)).customType, LEGACY_SNAPSHOT_TOMBSTONE_TYPE);
						assert.deepEqual(await store.blobHashes(), [fresh, reused].sort());

						// A 0.10.31 transaction holds the database's advisory lock shared, so it waits for the sweep's
						// transaction, which holds it alone; a writer outside Atomic lands between the sweep's statements.
						assert.deepEqual(landedInside, writer === "0.10.31" ? [false, false] : [true, true]);
					} finally {
						await settle().catch(() => {});
						await raw?.end();
					}
				});
			},
			POSTGRES_SWEEP_TIMEOUT_MS,
		);
	}
});

describe.skipIf(postgresSkipReason !== undefined)(
	"PostgreSQL legacy snapshot sweep: the quiet window on the server's clock",
	() => {
		test(
			"a sweeping process whose clock runs and jumps ahead clears nothing before the server's clock shows the window",
			async () => {
				await withPostgresDatabase(async (scope) => {
					const db = await scope.open();
					const store = await LegacyStoreFixture.create(db, { prefix: "skew_" });
					const now = Date.now();
					await store.session("s", iso(now - 72 * 3_600_000));
					await store.entry("s", 1, legacySnapshot("s1", null, iso(now - 72 * 3_600_000)));
					let tombstoned = 0;
					for (const hoursAhead of [26, 52, 78]) {
						const result = await sweepLegacySnapshotsBackgroundInSql(
							createLegacySqlSweepAdapter(db, { prefix: "skew_" }),
							{
								nowMs: now + hoursAhead * 3_600_000,
								lookIntervalMs: 0,
							},
						);
						tombstoned += result.tombstonedEntries;
					}
					assert.equal(tombstoned, 0);
				});
			},
			POSTGRES_SWEEP_TIMEOUT_MS,
		);

		test(
			"two processes share a session's mark: a look by one never moves the time another marked it",
			async () => {
				await withPostgresDatabase(async (scope) => {
					const [a, b] = [await scope.open(), await scope.open()];
					const store = await LegacyStoreFixture.create(a, { prefix: "two_" });
					await store.session("s", iso(Date.now() - 72 * 3_600_000));
					await store.entry("s", 1, legacySnapshot("s1", null, iso(Date.now() - 72 * 3_600_000)));
					const pass = (db: SqliteDatabase) =>
						sweepLegacySnapshotsBackgroundInSql(createLegacySqlSweepAdapter(db, { prefix: "two_" }), {
							quietWindowMs: 60 * 60_000,
						});
					// The session's mark, and time passing on the server's clock: the mark moves back, as if set that long ago.
					const sessionMark = "%:quiet:s";
					const markedAt = async () => {
						const row = await a.get<SqliteRow & { watermark: number | string }>(
							"SELECT watermark FROM two_snapshot_index_sources WHERE source LIKE ?",
							sessionMark,
						);
						return Number(row?.watermark);
					};
					const minutesPass = async (minutes: number) => {
						const moved = await a.run(
							"UPDATE two_snapshot_index_sources SET watermark = watermark - ? WHERE source LIKE ?",
							minutes * 60,
							sessionMark,
						);
						assert.equal(Number(moved.changes), 1, "the session has one mark");
					};

					// A marks the session; half the 1 h window later B looks and finds it unchanged, which leaves A's mark
					// where it was; 61 minutes after A's mark, but 31 after B's look, A looks again and clears it.
					assert.equal((await pass(a)).tombstonedEntries, 0);
					await minutesPass(30);
					const marked = await markedAt();
					assert.equal((await pass(b)).tombstonedEntries, 0, "half the window after the mark");
					assert.equal(await markedAt(), marked, "B's look leaves A's mark as it was");
					await minutesPass(31);
					assert.equal((await pass(a)).tombstonedEntries, 1);
				});
			},
			POSTGRES_SWEEP_TIMEOUT_MS,
		);
	},
);
