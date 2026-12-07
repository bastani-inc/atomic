import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	AuthStorage,
	createAgentSession,
	ModelRuntime,
	prepareSessionResume,
	SessionManager,
	SqlSessionStore,
} from "@bastani/atomic";
import { fauxAssistantMessage, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import {
	createLegacySqlSweepAdapter,
	isLegacySnapshotEntry,
	LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
	LEGACY_SWEEP_QUIET_WINDOW_MS,
	SNAPSHOT_POINTER_CUSTOM_TYPE,
	sweepLegacySessionInJsonl,
	sweepLegacySessionInSql,
	sweepLegacySnapshotsBackgroundInSql,
	tombstoneLegacyEntry,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { setLegacyBackgroundSweepTimingForTesting } from "../../packages/coding-agent/src/core/snapshots/legacy-sweep-scheduler.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { validateSessionEntryStructure } from "../../packages/coding-agent/src/core/storage/session/entry-structure.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";
import { bunExecutable, sleep } from "../helpers/runtime.js";

/** End-to-end cases start sessions or child processes, which take far longer than the default test timeout. */
const SPAWNING_TEST_TIMEOUT_MS = 60_000;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("lazy removal of snapshot data from 0.10.31", () => {
	test("isLegacySnapshotEntry matches ONLY worktree_snapshot across all 14 entry types of 0.10.31, tombstones, and v2 pointers", () => {
		const nonLegacyTypes = [
			"message",
			"thinking_level_change",
			"model_change",
			"usage",
			"compaction",
			"context_compaction",
			"branch_summary",
			"custom",
			"custom_message",
			"context_edit",
			"label",
			"session_info",
			"session_summary",
		] as const;

		assert.equal(nonLegacyTypes.length, 13, "13 non-legacy + 1 worktree_snapshot = all 14 entry types");

		for (const type of nonLegacyTypes) {
			assert.equal(
				isLegacySnapshotEntry({ type, id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00Z" }),
				false,
			);
		}
		assert.equal(
			isLegacySnapshotEntry({
				type: "custom",
				id: "p1",
				parentId: "e1",
				timestamp: "2026-12-05T00:00:00Z",
				customType: SNAPSHOT_POINTER_CUSTOM_TYPE,
				data: { version: 2 },
			}),
			false,
		);
		assert.equal(
			isLegacySnapshotEntry(tombstoneLegacyEntry({ id: "s1", parentId: "e1", timestamp: "2026-12-05T00:00:00Z" })),
			false,
		);

		// Accepts every legacy worktree_snapshot variant with arbitrary payload.
		for (const legacy of [
			{ type: "worktree_snapshot", id: "l1", parentId: null, timestamp: "2026-11-01T00:00:00Z" },
			{
				type: "worktree_snapshot",
				id: "l2",
				parentId: "l1",
				timestamp: "2026-11-01T00:00:00Z",
				root: "/repo",
				snapshotId: "s-1",
				snapshot: { id: "s-1", tree: "abc", chain: [] },
				blobs: { ["a".repeat(64)]: "base64" },
			},
			{
				type: "worktree_snapshot",
				id: "l3",
				parentId: "l2",
				timestamp: "2026-11-01T00:00:00Z",
				unrestored: { unknownField: 42 },
			},
		]) {
			assert.equal(isLegacySnapshotEntry(legacy), true);
			// Opaque validator in entry-structure.ts accepts any legacy worktree_snapshot entry before sweep.
			assert.doesNotThrow(() => validateSessionEntryStructure([legacy as unknown as SessionEntry], "test.jsonl"));
		}
	});

	test("tombstone preserves id, parentId, timestamp, is idempotent, and passes the 0.10.31 custom entry validator", () => {
		const original = {
			type: "worktree_snapshot",
			id: "a1b2c3d4",
			parentId: "9f8e7d6c",
			timestamp: "2026-11-02T10:00:00Z",
			root: "/repo",
			snapshotId: "s-41",
		};
		const tomb = tombstoneLegacyEntry(original);
		assert.deepEqual(tomb, {
			type: "custom",
			id: "a1b2c3d4",
			parentId: "9f8e7d6c",
			timestamp: "2026-11-02T10:00:00Z",
			customType: LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
		});
		assert.equal(isLegacySnapshotEntry(tomb), false);
		assert.doesNotThrow(() => validateSessionEntryStructure([tomb as unknown as SessionEntry], "test.jsonl"));
	});

	test("SQLite: the session sweep, the 24h quiet window, chunked old entries, fork revision bumps, and blob removal after a clean walk", async () => {
		const dir = makeTempDir("atomic-legacy-sql-");
		const dbPath = join(dir, "sessions.sqlite");
		const db = await openNodeSqliteDatabase(dbPath);
		try {
			const nowMs = Date.now();
			const oldModifiedIso = new Date(nowMs - LEGACY_SWEEP_QUIET_WINDOW_MS - 3600_000).toISOString();
			const recentModifiedIso = new Date(nowMs - 60_000).toISOString();
			const chunkedTimestamp = "2026-11-05T14:22:33.000Z";
			const oldBlobCreatedSec = Math.floor((nowMs - 7200_000) / 1000);
			const freshBlobCreatedSec = Math.floor((nowMs - 30_000) / 1000);

			const sharedHash = "a".repeat(64);
			const orphanOldHash = "b".repeat(64);
			const orphanFreshHash = "c".repeat(64);
			const chunkedOnlyHash = "d".repeat(64);

			await db.transaction(async (tx) => {
				await tx.exec(`
					CREATE TABLE session_sessions (
						id TEXT PRIMARY KEY,
						cwd TEXT NOT NULL,
						created_at TEXT NOT NULL,
						header_json TEXT NOT NULL CHECK(json_valid(header_json)),
						internal INTEGER NOT NULL,
						last_seq INTEGER NOT NULL,
						modified_at TEXT NOT NULL,
						message_count INTEGER NOT NULL,
						first_message TEXT NOT NULL CHECK(json_valid(first_message)),
						name TEXT,
						has_name INTEGER NOT NULL,
						summary TEXT,
						summarized_through_id TEXT,
						summary_state TEXT NOT NULL CHECK(json_valid(summary_state)),
						revision TEXT NOT NULL DEFAULT ''
					) STRICT;
					CREATE TABLE session_entries (
						session_id TEXT NOT NULL,
						seq INTEGER NOT NULL,
						entry_id TEXT NOT NULL,
						entry_json TEXT NOT NULL CHECK(json_valid(entry_json)),
						chunks INTEGER NOT NULL DEFAULT 0,
						PRIMARY KEY (session_id, seq)
					) STRICT;
					CREATE TABLE session_entry_chunks (
						session_id TEXT NOT NULL,
						seq INTEGER NOT NULL,
						idx INTEGER NOT NULL,
						data BLOB NOT NULL,
						PRIMARY KEY (session_id, seq, idx)
					) STRICT;
					CREATE TABLE session_capture_headings (
						session_id TEXT NOT NULL,
						seq INTEGER NOT NULL,
						chunks INTEGER NOT NULL,
						heading TEXT,
						PRIMARY KEY (session_id, seq)
					) STRICT;
					CREATE TABLE session_fork_segments (
						session_id TEXT NOT NULL,
						idx INTEGER NOT NULL,
						source_id TEXT NOT NULL,
						from_seq INTEGER NOT NULL,
						to_seq INTEGER NOT NULL,
						base_seq INTEGER NOT NULL,
						PRIMARY KEY (session_id, idx)
					) STRICT;
					CREATE TABLE session_fork_lineage (
						session_id TEXT NOT NULL PRIMARY KEY,
						parent_id TEXT,
						cut_seq INTEGER,
						generation TEXT NOT NULL
					) STRICT;
					CREATE TABLE snapshot_session_records (session_id TEXT NOT NULL, seq INTEGER NOT NULL, snapshot_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (session_id, seq, hash)) STRICT;
					CREATE TABLE snapshot_session_refs (session_id TEXT NOT NULL, seq INTEGER NOT NULL, root TEXT NOT NULL, snapshot_id TEXT NOT NULL, prev_seq INTEGER, PRIMARY KEY (session_id, seq)) STRICT;
					CREATE TABLE snapshot_session_links (session_id TEXT NOT NULL, seq INTEGER NOT NULL, entry_id TEXT NOT NULL, anchor_seq INTEGER, PRIMARY KEY (session_id, seq)) STRICT;
					CREATE TABLE snapshot_blobs (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL) STRICT;
					CREATE TABLE snapshot_blob_chunks (hash TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (hash, idx)) STRICT;
					CREATE TABLE snapshot_run_refs (run_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (run_id, hash)) STRICT;
					CREATE TABLE snapshot_run_state (run_id TEXT PRIMARY KEY, retained INTEGER NOT NULL, seq INTEGER NOT NULL) STRICT;
					CREATE TABLE snapshot_carried_refs (owner TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (owner, hash)) STRICT;
					CREATE TABLE snapshot_collection (id INTEGER PRIMARY KEY, claimed_at INTEGER, holder TEXT, finished_at INTEGER) STRICT;
					CREATE TABLE snapshot_index_sources (source TEXT PRIMARY KEY, watermark INTEGER NOT NULL, backfilled_through INTEGER NOT NULL) STRICT;
					INSERT INTO snapshot_collection (id) VALUES (1);
					INSERT INTO snapshot_index_sources VALUES ('session-entries', 10, 10);
					INSERT INTO snapshot_index_sources VALUES ('journal-events', 5, 5);
				`);

				const insertSession = async (
					id: string,
					modifiedAt: string,
					lastSeq: number,
					rev: string,
					epoch: string,
				) => {
					const header = JSON.stringify({ version: 4, id, createdAt: modifiedAt, cwd: "/repo" });
					const summaryState = JSON.stringify({
						version: 1,
						messageCount: 1,
						firstMessage: "hello",
						epoch,
						resume: { version: 6, seq: lastSeq, epoch },
						windowResume: { version: 6, seq: lastSeq, epoch },
						// Where the row's `resume_index` column holds the index (#7111).
						resumeAt: lastSeq,
						resumeBytes: 100,
					});
					await tx.run(
						`INSERT INTO session_sessions VALUES (?, '/repo', ?, ?, 0, ?, ?, 1, '"hello"', NULL, 0, NULL, NULL, ?, ?)`,
						id,
						modifiedAt,
						header,
						lastSeq,
						modifiedAt,
						summaryState,
						rev,
					);
				};

				await insertSession("s-old", oldModifiedIso, 4, "rev-old-1", "epoch-old");
				await insertSession("s-child", oldModifiedIso, 5, "rev-child-1", "epoch-child");
				await insertSession("s-recent", recentModifiedIso, 1, "rev-recent-1", "epoch-recent");
				await tx.run("INSERT INTO session_fork_segments VALUES ('s-child', 0, 's-old', 1, 4, 0)");
				await tx.run("INSERT INTO session_fork_lineage VALUES ('s-child', 's-old', 4, 'gen-1')");

				await tx.run(
					"INSERT INTO session_entries VALUES (?, ?, ?, ?, 0)",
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
					"INSERT INTO session_entries VALUES (?, ?, ?, ?, 0)",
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
				// Chunked legacy entry at seq 3: stub omits timestamp; full JSON is split across session_entry_chunks!
				const fullChunked = Buffer.from(
					JSON.stringify({
						type: "worktree_snapshot",
						id: "snap-chunked",
						parentId: "snap1",
						timestamp: chunkedTimestamp,
						root: "/repo",
						snapshotId: "legacy-chunked",
					}),
					"utf8",
				);
				const mid = Math.floor(fullChunked.byteLength / 2);
				await tx.run(
					"INSERT INTO session_entries VALUES (?, ?, ?, ?, 2)",
					"s-old",
					3,
					"snap-chunked",
					JSON.stringify({ type: "worktree_snapshot", id: "snap-chunked", parentId: "snap1" }),
				);
				await tx.run("INSERT INTO session_entry_chunks VALUES ('s-old', 3, 0, ?)", fullChunked.subarray(0, mid));
				await tx.run("INSERT INTO session_entry_chunks VALUES ('s-old', 3, 1, ?)", fullChunked.subarray(mid));
				await tx.run(
					"INSERT INTO session_entries VALUES (?, ?, ?, ?, 0)",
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
				await tx.run("INSERT INTO session_capture_headings VALUES ('s-old', 2, 0, '{}')");
				await tx.run("INSERT INTO snapshot_session_records VALUES ('s-old', 2, 'legacy-1', ?)", sharedHash);
				await tx.run("INSERT INTO snapshot_session_records VALUES ('s-old', 2, 'legacy-1', ?)", orphanOldHash);
				await tx.run("INSERT INTO snapshot_session_refs VALUES ('s-old', 2, '/repo', 'legacy-1', NULL)");
				await tx.run("INSERT INTO snapshot_session_refs VALUES ('s-old', 3, '/repo', 'legacy-chunked', 2)");
				await tx.run("INSERT INTO snapshot_session_links VALUES ('s-old', 4, 'ptr2', 3)");

				// Session 2 (recent, < 24h): CHUNKED legacy entry referencing `sharedHash` and `chunkedOnlyHash`
				// without any snapshot_session_records row for `chunkedOnlyHash`!
				const recentChunked = Buffer.from(
					JSON.stringify({
						type: "worktree_snapshot",
						id: "snap-r1",
						parentId: null,
						timestamp: recentModifiedIso,
						root: "/repo",
						snapshotId: "legacy-r1",
						blobs: { [sharedHash]: "x", [chunkedOnlyHash]: "z" },
					}),
					"utf8",
				);
				const rMid = Math.floor(recentChunked.byteLength / 2);
				await tx.run(
					"INSERT INTO session_entries VALUES (?, ?, ?, ?, 2)",
					"s-recent",
					1,
					"snap-r1",
					JSON.stringify({ type: "worktree_snapshot", id: "snap-r1", parentId: null }),
				);
				await tx.run(
					"INSERT INTO session_entry_chunks VALUES ('s-recent', 1, 0, ?)",
					recentChunked.subarray(0, rMid),
				);
				await tx.run("INSERT INTO session_entry_chunks VALUES ('s-recent', 1, 1, ?)", recentChunked.subarray(rMid));
				await tx.run("INSERT INTO snapshot_session_records VALUES ('s-recent', 1, 'legacy-r1', ?)", sharedHash);

				await tx.run(
					"INSERT INTO snapshot_blobs VALUES (?, 10, ?, ?)",
					sharedHash,
					new Uint8Array(10),
					oldBlobCreatedSec,
				);
				await tx.run(
					"INSERT INTO snapshot_blobs VALUES (?, 10, ?, ?)",
					chunkedOnlyHash,
					new Uint8Array(10),
					oldBlobCreatedSec,
				);
				await tx.run(
					"INSERT INTO snapshot_blobs VALUES (?, 10, ?, ?)",
					orphanOldHash,
					new Uint8Array(10),
					oldBlobCreatedSec,
				);
				await tx.run(
					"INSERT INTO snapshot_blobs VALUES (?, 10, ?, ?)",
					orphanFreshHash,
					new Uint8Array(10),
					freshBlobCreatedSec,
				);
				await tx.run("INSERT INTO snapshot_blob_chunks VALUES (?, 0, ?)", orphanOldHash, new Uint8Array(10));
				await tx.run("INSERT INTO snapshot_run_state VALUES ('r1', 0, 1)");
			});

			const adapter = createLegacySqlSweepAdapter(db);

			// 1. Per-session open sweep on s-old tombstones both entries (preserving chunked timestamp!), clears derived rows,
			// strips cached resume from summary_state on s-old AND fork child s-child without violating NOT NULL, and bumps TEXT revision.
			const openRes = await sweepLegacySessionInSql(adapter, "s-old");
			assert.equal(openRes.tombstonedEntries, 2);
			assert.equal(openRes.deletedBlobs, 0);
			assert.ok(openRes.touchedSessionIds?.includes("s-old"));
			assert.ok(openRes.touchedSessionIds?.includes("s-child"));

			// Re-running changes nothing.
			const openRes2 = await sweepLegacySessionInSql(adapter, "s-old");
			assert.equal(openRes2.tombstonedEntries, 0);

			const rows = await db.all<{ seq: number; entry_json: string; chunks: number }>(
				"SELECT seq, entry_json, chunks FROM session_entries WHERE session_id = 's-old' ORDER BY seq ASC",
			);
			assert.equal(rows.length, 4);
			assert.equal(JSON.parse(rows[0]!.entry_json).type, "message");
			assert.deepEqual(JSON.parse(rows[1]!.entry_json), {
				type: "custom",
				id: "snap1",
				parentId: "m1",
				timestamp: oldModifiedIso,
				customType: LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
			});
			assert.deepEqual(JSON.parse(rows[2]!.entry_json), {
				type: "custom",
				id: "snap-chunked",
				parentId: "snap1",
				timestamp: chunkedTimestamp,
				customType: LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
			});
			assert.equal(rows[2]!.chunks, 0);
			assert.equal(JSON.parse(rows[3]!.entry_json).customType, SNAPSHOT_POINTER_CUSTOM_TYPE);

			assert.equal((await db.all("SELECT 1 FROM session_entry_chunks WHERE session_id = 's-old'")).length, 0);
			assert.equal((await db.all("SELECT 1 FROM session_capture_headings WHERE session_id = 's-old'")).length, 0);
			const linkRow = await db.get<{ anchor_seq: number | null }>(
				"SELECT anchor_seq FROM snapshot_session_links WHERE session_id = 's-old' AND seq = 4",
			);
			assert.equal(linkRow?.anchor_seq, null);

			for (const [id, oldRev, expectedEpoch] of [
				["s-old", "rev-old-1", "epoch-old"],
				["s-child", "rev-child-1", "epoch-child"],
			] as const) {
				const sessionRow = await db.get<{ summary_state: string; revision: string }>(
					"SELECT summary_state, revision FROM session_sessions WHERE id = ?",
					id,
				);
				assert.ok(sessionRow);
				assert.notEqual(sessionRow.revision, oldRev);
				const state = JSON.parse(sessionRow.summary_state) as Record<string, unknown>;
				assert.equal(state.resume, undefined);
				assert.equal(state.windowResume, undefined);
				assert.equal(state.resumeAt, undefined, "the index in the resume_index column is dropped too");
				assert.equal(state.epoch, expectedEpoch);
			}

			// 2. The background pass's first look leaves s-recent alone: it is cleared only once a look at least the quiet
			// window later finds it unchanged. A walk that left an old entry in place deletes no blob, so every blob
			// stays, the unreferenced old one included.
			const bg1 = await sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs });
			assert.equal(bg1.tombstonedEntries, 0, "s-recent must be kept on the first look");
			assert.equal(bg1.deletedBlobs, 0, "no blob goes while an old entry is left in place");
			assert.equal(bg1.done, false);
			const blobsAfterBg1 = (
				await db.all<{ hash: string }>("SELECT hash FROM snapshot_blobs ORDER BY hash ASC")
			).map((r) => r.hash);
			assert.deepEqual(blobsAfterBg1, [sharedHash, orphanOldHash, orphanFreshHash, chunkedOnlyHash]);

			// 3. A later look that finds s-recent unchanged (here with no quiet window) tombstones its chunked entry and
			// ends clean: the blobs stored more than the grace before it began go, whatever referenced them before; the
			// fresh orphan stays.
			const futureMs = nowMs + LEGACY_SWEEP_QUIET_WINDOW_MS + 7200_000;
			const bg2 = await sweepLegacySnapshotsBackgroundInSql(adapter, {
				nowMs: futureMs,
				quietWindowMs: 0,
				lookIntervalMs: 0,
			});
			assert.equal(bg2.tombstonedEntries, 1);
			assert.equal(bg2.deletedBlobs, 3);
			assert.equal(bg2.done, false, "the fresh blob is still stored");
			assert.deepEqual(
				(await db.all<{ hash: string }>("SELECT hash FROM snapshot_blobs")).map((r) => r.hash),
				[orphanFreshHash],
			);
			assert.deepEqual(await db.all("SELECT 1 FROM snapshot_blob_chunks"), []);
			assert.deepEqual(await db.all("SELECT 1 FROM snapshot_run_state"), []);

			// 4. With no grace left, the fresh orphan goes too and the store is done.
			const bg3 = await sweepLegacySnapshotsBackgroundInSql(adapter, {
				nowMs: futureMs,
				quietWindowMs: 0,
				lookIntervalMs: 0,
				graceSeconds: 0,
			});
			assert.equal(bg3.deletedBlobs, 1);
			assert.equal(bg3.done, true);
			assert.deepEqual(await db.all<{ hash: string }>("SELECT hash FROM snapshot_blobs"), []);
			const remainingSources = (
				await db.all<{ source: string }>(
					"SELECT source FROM snapshot_index_sources WHERE source NOT LIKE 'atomic-legacy-sweep:%'",
				)
			).map((r) => r.source);
			assert.deepEqual(remainingSources, ["session-entries"]);
		} finally {
			await db.close();
		}
	});

	test("JSONL sweep rewrites legacy lines only under exclusive advisory lock, removes .idx, and preserves conversation", async () => {
		const dir = makeTempDir("atomic-legacy-jsonl-");
		const file = join(dir, "session.jsonl");
		const idxFile = `${file}.idx`;
		const header = { type: "session", version: 4, id: "j1", createdAt: "2026-11-01T00:00:00Z", cwd: "/repo" };
		const msg = {
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-11-01T00:00:01Z",
			message: { role: "user", content: "hi", timestamp: 1 },
		};
		const legacy = {
			type: "worktree_snapshot",
			id: "w1",
			parentId: "m1",
			timestamp: "2026-11-01T00:00:02Z",
			root: "/repo",
			snapshotId: "s-1",
		};
		const reply = {
			type: "message",
			id: "m2",
			parentId: "w1",
			timestamp: "2026-11-01T00:00:03Z",
			message: { role: "assistant", content: [], timestamp: 2 },
		};
		const raw = `${[header, msg, legacy, reply].map((r) => JSON.stringify(r)).join("\n")}\n`;
		writeFileSync(file, raw);
		writeFileSync(idxFile, "stale-index");

		// When advisory lock cannot be acquired, file is left completely untouched.
		const skipped = await sweepLegacySessionInJsonl(file, {
			withExclusiveAdvisoryLock: async () => ({ acquired: false }),
			indexFilePath: idxFile,
		});
		assert.equal(skipped.rewritten, false);
		assert.equal(skipped.skippedReason, "lock-unavailable");
		assert.equal(readFileSync(file, "utf8"), raw);
		assert.equal(existsSync(idxFile), true);

		// When exclusive advisory lock IS held, legacy line is rewritten in place and `.idx` is unlinked.
		const swept = await sweepLegacySessionInJsonl(file, {
			withExclusiveAdvisoryLock: async (fn) => ({ acquired: true, value: await fn() }),
			indexFilePath: idxFile,
		});
		assert.equal(swept.rewritten, true);
		assert.equal(swept.tombstonedEntries, 1);
		assert.equal(existsSync(idxFile), false);

		const lines = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		assert.equal(lines.length, 4);
		assert.equal(lines[0]!.type, "session");
		assert.equal(lines[1]!.id, "m1");
		assert.deepEqual(lines[2], {
			type: "custom",
			id: "w1",
			parentId: "m1",
			timestamp: "2026-11-01T00:00:02Z",
			customType: LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
		});
		assert.equal(lines[3]!.parentId, "w1", "parent link chain stays intact");
	});

	test("opening a session with legacy worktree_snapshot entries performs zero store writes before the first prompt", async () => {
		const dir = makeTempDir("atomic-legacy-no-startup-write-");
		const repoDir = join(dir, "repo");
		const agentDir = join(dir, "agent");
		const sessionFile = join(dir, "legacy-session.jsonl");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const header = {
			type: "session",
			version: 4,
			id: "lazy-check-1",
			createdAt: "2026-11-01T00:00:00Z",
			cwd: repoDir,
		};
		const legacy = {
			type: "worktree_snapshot",
			id: "w1",
			parentId: null,
			timestamp: "2026-11-01T00:00:02Z",
			root: repoDir,
			snapshotId: "legacy-s1",
		};
		const originalContent = `${[header, legacy].map((r) => JSON.stringify(r)).join("\n")}\n`;
		writeFileSync(sessionFile, originalContent);

		const sm = await SessionManager.open(sessionFile);
		// SessionManager.open performs zero writes on disk.
		assert.equal(readFileSync(sessionFile, "utf8"), originalContent);

		const created = await createAgentSession({
			cwd: repoDir,
			agentDir,
			sessionManager: sm,
			noTools: "all",
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			snapshots: { on: false },
		});
		try {
			// Neither open nor createAgentSession deletes/tombstones legacy entries on the startup path!
			const linesAfterOpen = readFileSync(sessionFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			assert.equal(
				linesAfterOpen.some((entry) => isLegacySnapshotEntry(entry)),
				true,
			);
			assert.equal(
				linesAfterOpen.some((entry) => entry.customType === LEGACY_SNAPSHOT_TOMBSTONE_TYPE),
				false,
			);
		} finally {
			await created.session.dispose();
		}
	});

	test(
		"end-to-end lazy deletion: resuming a 0.10.31 session with snapshots on never git-restores, writes nothing before first prompt, sweeps after first prompt, and respects the 24h quiet window in background",
		async () => {
			const dir = makeTempDir("atomic-legacy-e2e-");
			const repoDir = join(dir, "repo");
			const agentDir = join(dir, "agent");
			const storageDir = join(dir, "snapshot-store");
			const dbPath = join(dir, "sessions.sqlite");
			mkdirSync(repoDir, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(storageDir, { recursive: true });

			// Real git repo with committed file + local uncommitted edit that differs from the legacy snapshot.
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: repoDir,
					env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: dir },
					encoding: "utf8",
				}).trim();
			git("init", "-q");
			git("config", "user.name", "Test");
			git("config", "user.email", "test@example.com");
			git("config", "commit.gpgsign", "false");
			writeFileSync(join(repoDir, "app.txt"), "committed-v1\n");
			git("add", "-A");
			git("commit", "-q", "-m", "init");
			const head = git("rev-parse", "HEAD");
			// Local dirty edit that a legacy git-restore would have moved away from or overwritten.
			writeFileSync(join(repoDir, "app.txt"), "local-dirty-edit\n");

			const db = await openNodeSqliteDatabase(dbPath);
			const faux = registerFauxProvider();
			setLegacyBackgroundSweepTimingForTesting({ delayMs: 25, minIntervalMs: 60_000 });
			try {
				const store = await SqlSessionStore.open(db);
				let backgroundPasses = 0;
				const sweepBackground = store.sweepLegacyBackground.bind(store);
				store.sweepLegacyBackground = async (options) => {
					try {
						return await sweepBackground(options);
					} finally {
						backgroundPasses += 1;
					}
				};
				const nowMs = Date.now();
				const oldIso = new Date(nowMs - LEGACY_SWEEP_QUIET_WINDOW_MS - 3_600_000).toISOString();
				const recentIso = new Date(nowMs - 60_000).toISOString();
				const oldBlobHash = "e".repeat(64);
				const recentBlobHash = "f".repeat(64);
				const oldBlobSec = Math.floor((nowMs - 7_200_000) / 1000);

				// Seed legacy 0.10.31 snapshot tables alongside the real SqlSessionStore tables.
				await db.exec(`
				CREATE TABLE IF NOT EXISTS snapshot_blobs (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL) STRICT;
				CREATE TABLE IF NOT EXISTS snapshot_blob_chunks (hash TEXT PRIMARY KEY, idx INTEGER NOT NULL, data BLOB NOT NULL) STRICT;
				CREATE TABLE IF NOT EXISTS snapshot_session_records (session_id TEXT NOT NULL, seq INTEGER NOT NULL, snapshot_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (session_id, seq, hash)) STRICT;
				CREATE TABLE IF NOT EXISTS snapshot_session_refs (session_id TEXT NOT NULL, seq INTEGER NOT NULL, root TEXT NOT NULL, snapshot_id TEXT NOT NULL, prev_seq INTEGER, PRIMARY KEY (session_id, seq)) STRICT;
				CREATE TABLE IF NOT EXISTS snapshot_collection (id INTEGER PRIMARY KEY, claimed_at INTEGER, holder TEXT, finished_at INTEGER) STRICT;
				INSERT OR IGNORE INTO snapshot_collection (id) VALUES (1);
			`);

				const activeId = "legacy-active-1";
				const oldUnopenedId = "legacy-old-unopened";
				const recentUnopenedId = "legacy-recent-unopened";

				const seedLegacySession = async (id: string, modifiedAt: string, blobHash: string) => {
					const entries = [
						{
							type: "message",
							id: `${id}-m1`,
							parentId: null,
							timestamp: modifiedAt,
							message: { role: "user", content: "earlier 0.10.31 message", timestamp: Date.parse(modifiedAt) },
						},
						{
							type: "worktree_snapshot",
							id: `${id}-w1`,
							parentId: `${id}-m1`,
							timestamp: modifiedAt,
							root: repoDir,
							snapshotId: `snap-${id}`,
							snapshot: {
								version: 1,
								id: `snap-${id}`,
								root: repoDir,
								remotes: [],
								branch: "main",
								head,
								snapshot: head,
								tree: head,
								envHash: "env",
								delta: { base: "head", patch: blobHash, bytes: 10 },
								chain: [{ tree: head, patch: blobHash, bytes: 10 }],
								bundle: null,
								omitted: [],
								filters: null,
								capturedAt: modifiedAt,
							},
						},
					] as unknown as SessionEntry[];
					await store.create({ id, version: 4, createdAt: modifiedAt, cwd: repoDir }, entries);
					await db.run("UPDATE session_sessions SET modified_at = ? WHERE id = ?", modifiedAt, id);
					await db.run(
						"INSERT OR IGNORE INTO snapshot_blobs VALUES (?, 10, ?, ?)",
						blobHash,
						new Uint8Array(10),
						oldBlobSec,
					);
					await db.run("INSERT INTO snapshot_session_records VALUES (?, 2, ?, ?)", id, `snap-${id}`, blobHash);
					await db.run("INSERT INTO snapshot_session_refs VALUES (?, 2, ?, ?, NULL)", id, repoDir, `snap-${id}`);
				};

				await seedLegacySession(activeId, recentIso, oldBlobHash);
				await seedLegacySession(oldUnopenedId, oldIso, oldBlobHash);
				await seedLegacySession(recentUnopenedId, recentIso, recentBlobHash);

				const authStorage = AuthStorage.inMemory();
				await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
				const modelRuntime = await ModelRuntime.create({
					credentials: authStorage,
					modelsPath: join(agentDir, "models.json"),
				});
				const model = faux.getModel();
				modelRuntime.registerProvider(model.provider, {
					baseUrl: model.baseUrl,
					api: model.api,
					models: [{ ...model }],
				});

				const sm = await SessionManager.open(store, activeId);
				// prepareSessionResume with snapshots enabled never git-restores the old 0.10.31 snapshot.
				const prepared = await prepareSessionResume(sm, {
					entryPoint: "cli",
					launchCwd: repoDir,
					blueprint: { agentDir, trusted: () => false },
					blueprints: "skip",
				});
				assert.equal(prepared.status, "ready");
				assert.equal(prepared.sessionManager.getCwd(), repoDir);
				assert.equal(readFileSync(join(repoDir, "app.txt"), "utf8"), "local-dirty-edit\n");
				assert.equal(existsSync(join(agentDir, "worktree-snapshots", "worktrees")), false);

				const storageUrl = pathToFileURL(storageDir).href;
				const created = await createAgentSession({
					cwd: repoDir,
					agentDir,
					sessionManager: prepared.sessionManager,
					modelRuntime,
					model,
					noTools: "all",
					builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
					snapshots: { on: true, storage: storageUrl },
				});
				try {
					// Before the first prompt: ZERO writes to SQLite (legacy entry is still unswept) and honest older-format wording!
					const beforePromptRow = await db.get<{ entry_json: string }>(
						"SELECT entry_json FROM session_entries WHERE session_id = ? AND seq = 2",
						activeId,
					);
					assert.equal(JSON.parse(beforePromptRow!.entry_json).type, "worktree_snapshot");
					const restore = created.snapshotRestore;
					assert.ok(restore?.status === "conversation-only", JSON.stringify(restore));
					assert.equal(restore.why, "older-format");
					assert.match(restore.message, /will be cleared after your first prompt/i);
					assert.doesNotMatch(restore.message, /were removed/i);

					// The first prompt starts the active session's sweep in the background and schedules a store pass.
					faux.setResponses([fauxAssistantMessage("acknowledged")]);
					await created.session.prompt("hello after upgrade");

					const entryAt = async (sessionId: string) => {
						const row = await db.get<{ entry_json: string }>(
							"SELECT entry_json FROM session_entries WHERE session_id = ? AND seq = 2",
							sessionId,
						);
						return JSON.parse(row!.entry_json) as Record<string, unknown>;
					};
					const waitForTombstone = async (sessionId: string) => {
						for (let attempt = 0; attempt < 200; attempt += 1) {
							if ((await entryAt(sessionId)).customType === LEGACY_SNAPSHOT_TOMBSTONE_TYPE) return;
							await sleep(25);
						}
					};

					// The active session's old entry is tombstoned in place, keeping its id, parent and timestamp.
					await waitForTombstone(activeId);
					assert.deepEqual(await entryAt(activeId), {
						type: "custom",
						id: `${activeId}-w1`,
						parentId: `${activeId}-m1`,
						timestamp: recentIso,
						customType: LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
					});
					assert.equal(
						(await db.all("SELECT 1 FROM snapshot_session_records WHERE session_id = ?", activeId)).length,
						0,
					);

					// The background pass that follows takes its first look at the sessions nobody opened: it replaces none of
					// their entries, however old their times, and so deletes no blob.
					for (let attempt = 0; attempt < 200 && backgroundPasses === 0; attempt += 1) await sleep(25);
					assert.equal(backgroundPasses, 1);
					assert.equal((await entryAt(oldUnopenedId)).type, "worktree_snapshot");
					assert.equal((await entryAt(recentUnopenedId)).type, "worktree_snapshot");
					const blobsLeft = async () =>
						(await db.all<{ hash: string }>("SELECT hash FROM snapshot_blobs ORDER BY hash ASC")).map(
							(r) => r.hash,
						);
					assert.deepEqual(await blobsLeft(), [oldBlobHash, recentBlobHash]);

					// An older client keeps using the recent session, stamping it with its clock a day behind. A later look (here
					// with no quiet window) finds the other session unchanged and clears it, and keeps the recent one.
					await db.run("UPDATE session_sessions SET modified_at = ? WHERE id = ?", oldIso, recentUnopenedId);
					const next = await store.sweepLegacyBackground({ quietWindowMs: 0, lookIntervalMs: 0 });
					assert.equal(next.tombstonedEntries, 1);
					assert.equal((await entryAt(oldUnopenedId)).customType, LEGACY_SNAPSHOT_TOMBSTONE_TYPE);
					assert.equal((await entryAt(recentUnopenedId)).type, "worktree_snapshot");
					assert.deepEqual(await blobsLeft(), [oldBlobHash, recentBlobHash]);

					// The look after that finds the recent session unchanged too: its entry goes, then every old blob.
					const later = await store.sweepLegacyBackground({ quietWindowMs: 0, lookIntervalMs: 0 });
					assert.equal(later.tombstonedEntries, 1);
					assert.equal((await entryAt(recentUnopenedId)).customType, LEGACY_SNAPSHOT_TOMBSTONE_TYPE);
					assert.deepEqual(await db.all("SELECT hash FROM snapshot_blobs"), []);
				} finally {
					await created.session.dispose();
				}

				// Re-open the already-swept session: restore report now truthfully says "were removed"!
				const reopenedSm = await SessionManager.open(store, activeId);
				const reopened = await createAgentSession({
					cwd: repoDir,
					agentDir,
					sessionManager: reopenedSm,
					modelRuntime,
					model,
					noTools: "all",
					builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
					snapshots: { on: true, storage: storageUrl },
				});
				try {
					const reopenedRestore = reopened.snapshotRestore;
					assert.ok(reopenedRestore?.status === "conversation-only", JSON.stringify(reopenedRestore));
					assert.equal(reopenedRestore.why, "older-format");
					assert.match(reopenedRestore.message, /were removed/i);
				} finally {
					await reopened.session.dispose();
				}
				await store.close();
			} finally {
				setLegacyBackgroundSweepTimingForTesting({});
				faux.unregister();
				await db.close();
			}
		},
		SPAWNING_TEST_TIMEOUT_MS,
	);

	test(
		"JSONL rewrite racing a concurrent appender across processes holds the session lock and loses no append",
		async () => {
			const dir = makeTempDir("atomic-legacy-jsonl-race-");
			const sessionsDir = join(dir, "sessions");
			mkdirSync(sessionsDir, { recursive: true });
			const store = await JsonlSessionStore.open(sessionsDir, { exactDirectory: true });
			const sessionId = "race-jsonl-1";
			const nowIso = "2026-11-01T00:00:00.000Z";
			const initialEntries = [
				{
					type: "message",
					id: "m0",
					parentId: null,
					timestamp: nowIso,
					message: { role: "user", content: "root", timestamp: 1 },
				},
				...Array.from({ length: 12 }, (_, idx) => ({
					type: "worktree_snapshot",
					id: `w-${idx}`,
					parentId: idx === 0 ? "m0" : `w-${idx - 1}`,
					timestamp: nowIso,
					root: "/repo",
					snapshotId: `snap-${idx}`,
					snapshot: { id: `snap-${idx}`, chain: [], payload: "x".repeat(4096) },
				})),
			] as unknown as SessionEntry[];

			await store.create({ id: sessionId, version: 4, createdAt: nowIso, cwd: "/repo" }, initialEntries);

			const appendCount = 20;
			const workerScript = join(dir, "appender.ts");
			const storeModuleUrl = pathToFileURL(
				join(process.cwd(), "packages/coding-agent/src/core/storage/session/jsonl-session-store.ts"),
			).href;
			writeFileSync(
				workerScript,
				`import { JsonlSessionStore } from ${JSON.stringify(storeModuleUrl)};
const store = await JsonlSessionStore.open(${JSON.stringify(sessionsDir)}, { exactDirectory: true });
let prevId = "w-11";
for (let i = 0; i < ${appendCount}; i++) {
	const id = "appended-" + i;
	for (;;) {
		const loaded = await store.load(${JSON.stringify(sessionId)});
		try {
			await store.append(
				${JSON.stringify(sessionId)},
				[{
					type: "message",
					id,
					parentId: prevId,
					timestamp: new Date(Date.parse(${JSON.stringify(nowIso)}) + (i + 1) * 1000).toISOString(),
					message: { role: "user", content: "concurrent-" + i, timestamp: i + 10 },
				}],
				{ expectSeq: loaded.lastSeq },
			);
			prevId = id;
			if (i === 0) process.stdout.write("APPEND_STARTED\\n");
			break;
		} catch (err) {
			if (err && typeof err === "object" && err.name === "SessionConflictError") continue;
			throw err;
		}
	}
}
await store.close();
`,
			);

			const child = spawn(bunExecutable(), ["--no-install", workerScript], {
				cwd: dir,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stderr = "";
			let startedResolve!: () => void;
			const started = new Promise<void>((resolve) => {
				startedResolve = resolve;
			});
			child.stdout?.on("data", (chunk) => {
				if (chunk.toString().includes("APPEND_STARTED")) startedResolve();
			});
			child.stderr?.on("data", (chunk) => {
				stderr += chunk.toString();
			});
			const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
				child.once("close", (code, signal) => resolve({ code, signal }));
			});

			try {
				// Wait until the concurrent appender process is actively appending, then sweep concurrently!
				await started;
				const sweepRes = await store.sweepLegacySession(sessionId);
				assert.equal(sweepRes.tombstonedEntries, 12);

				const exit = await childExit;
				assert.equal(exit.code, 0, `appender process failed: ${stderr}`);

				const final = await store.load(sessionId);
				assert.equal(
					final.entries.length,
					1 + 12 + appendCount,
					"zero appends lost during concurrent JSONL rewrite",
				);
				const ids = new Set(final.entries.map((entry) => entry.id));
				for (let i = 0; i < appendCount; i += 1) {
					assert.equal(ids.has(`appended-${i}`), true, `missing concurrent append appended-${i}`);
				}
				assert.equal(
					final.entries.filter((entry) => isLegacySnapshotEntry(entry)).length,
					0,
					"all legacy entries tombstoned",
				);
				assert.equal(
					final.entries.filter(
						(entry) => entry.type === "custom" && entry.customType === LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
					).length,
					12,
				);
				for (let i = 1; i < final.entries.length; i += 1) {
					assert.equal(final.entries[i]!.parentId, final.entries[i - 1]!.id, `broken parent link at index ${i}`);
				}
			} finally {
				if (child.exitCode === null) child.kill("SIGKILL");
				await store.close();
			}
		},
		SPAWNING_TEST_TIMEOUT_MS,
	);

	test("a JSONL rewrite waits for a reader that holds the session file open without the session lock", async () => {
		const dir = makeTempDir("atomic-legacy-jsonl-reader-");
		const sessionsDir = join(dir, "sessions");
		mkdirSync(sessionsDir, { recursive: true });
		const store = await JsonlSessionStore.open(sessionsDir, { exactDirectory: true });
		const sessionId = "reader-jsonl-1";
		const nowIso = "2026-11-01T00:00:00.000Z";
		const entries = [
			{
				type: "message",
				id: "m0",
				parentId: null,
				timestamp: nowIso,
				message: { role: "user", content: "root", timestamp: 1 },
			},
			{
				type: "worktree_snapshot",
				id: "w-0",
				parentId: "m0",
				timestamp: nowIso,
				root: "/repo",
				snapshotId: "snap-0",
				snapshot: { id: "snap-0", chain: [], payload: "x" },
			},
		] as unknown as SessionEntry[];
		await store.create({ id: sessionId, version: 4, createdAt: nowIso, cwd: "/repo" }, entries);
		const sessionFile = join(sessionsDir, readdirSync(sessionsDir).find((name) => name.endsWith(".jsonl"))!);
		// As a load in another process does: it reads the file without taking the session lock.
		const reader = await open(sessionFile, "r");
		try {
			const sweep = store.sweepLegacySession(sessionId);
			await sleep(200);
			await reader.close();
			assert.equal((await sweep).tombstonedEntries, 1);
			const final = await store.load(sessionId);
			assert.deepEqual(
				final.entries.map((entry) => (entry.type === "custom" ? entry.customType : entry.type)),
				["message", LEGACY_SNAPSHOT_TOMBSTONE_TYPE],
			);
			assert.deepEqual(
				readdirSync(sessionsDir).filter((name) => name.endsWith(".tmp")),
				[],
			);
		} finally {
			await reader.close().catch(() => {});
			await store.close();
		}
	});
});
