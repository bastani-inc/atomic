import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	createLegacySqlSweepAdapter,
	isLegacySnapshotEntry,
	LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
	LEGACY_SWEEP_QUIET_WINDOW_MS,
	SessionManager,
	SNAPSHOT_POINTER_CUSTOM_TYPE,
	sweepLegacySessionInJsonl,
	sweepLegacySessionInSql,
	sweepLegacySnapshotsBackgroundInSql,
	tombstoneLegacyEntry,
} from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { validateSessionEntryStructure } from "../../packages/coding-agent/src/core/storage/session/entry-structure.js";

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

describe("legacy 0.10.31 snapshot lazy deletion invariants", () => {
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

	test("tombstone preserves id, parentId, timestamp, is idempotent, and passes 0.10.31 strict custom validator (MixedVersionSafe)", () => {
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

	test("SQLite per-session sweep + 24h quiet window + reachability-only Phase 2 blob deletion (OldBlobDeletedOnlyWhenUnreferenced)", async () => {
		const dir = makeTempDir("atomic-legacy-sql-");
		const dbPath = join(dir, "sessions.sqlite");
		const db = await openNodeSqliteDatabase(dbPath);
		try {
			const nowMs = Date.parse("2026-12-05T12:00:00Z");
			const oldModifiedIso = new Date(nowMs - LEGACY_SWEEP_QUIET_WINDOW_MS - 3600_000).toISOString();
			const recentModifiedIso = new Date(nowMs - 60_000).toISOString();
			const oldBlobCreatedSec = Math.floor((nowMs - 7200_000) / 1000);
			const freshBlobCreatedSec = Math.floor((nowMs - 30_000) / 1000);

			const sharedHash = "a".repeat(64);
			const orphanOldHash = "b".repeat(64);
			const orphanFreshHash = "c".repeat(64);

			await db.transaction(async (tx) => {
				await tx.exec(`
					CREATE TABLE sessions (id TEXT PRIMARY KEY, modified_at TEXT NOT NULL, summary_state TEXT, revision INTEGER NOT NULL DEFAULT 0);
					CREATE TABLE entries (session_id TEXT NOT NULL, seq INTEGER NOT NULL, entry_id TEXT NOT NULL, entry_json TEXT NOT NULL, chunks INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (session_id, seq));
					CREATE TABLE entry_chunks (session_id TEXT NOT NULL, seq INTEGER NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (session_id, seq, idx));
					CREATE TABLE snapshot_session_records (session_id TEXT NOT NULL, seq INTEGER NOT NULL, snapshot_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (session_id, seq, hash));
					CREATE TABLE snapshot_session_refs (session_id TEXT NOT NULL, seq INTEGER NOT NULL, root TEXT NOT NULL, snapshot_id TEXT NOT NULL, prev_seq INTEGER, PRIMARY KEY (session_id, seq));
					CREATE TABLE snapshot_session_links (session_id TEXT NOT NULL, seq INTEGER NOT NULL, entry_id TEXT NOT NULL, anchor_seq INTEGER, PRIMARY KEY (session_id, seq));
					CREATE TABLE snapshot_blobs (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL);
					CREATE TABLE snapshot_blob_chunks (hash TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (hash, idx));
					CREATE TABLE snapshot_run_refs (run_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (run_id, hash));
					CREATE TABLE snapshot_run_state (run_id TEXT PRIMARY KEY, retained INTEGER NOT NULL, seq INTEGER NOT NULL);
					CREATE TABLE snapshot_carried_refs (owner TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (owner, hash));
					CREATE TABLE snapshot_collection (id INTEGER PRIMARY KEY, claimed_at INTEGER, holder TEXT, finished_at INTEGER);
					CREATE TABLE snapshot_index_sources (source TEXT PRIMARY KEY, watermark INTEGER NOT NULL, backfilled_through INTEGER NOT NULL);
					INSERT INTO snapshot_collection (id) VALUES (1);
				`);

				// Session 1 (old, > 24h): has a user message, a legacy snapshot sharing `sharedHash`, a v2 custom pointer, and an exclusive blob `orphanOldHash`.
				await tx.run("INSERT INTO sessions VALUES (?, ?, ?, ?)", "s-old", oldModifiedIso, "cached", 1);
				await tx.run(
					"INSERT INTO entries VALUES (?, ?, ?, ?, ?)",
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
					0,
				);
				await tx.run(
					"INSERT INTO entries VALUES (?, ?, ?, ?, ?)",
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
					1,
				);
				await tx.run(
					"INSERT INTO entries VALUES (?, ?, ?, ?, ?)",
					"s-old",
					3,
					"ptr2",
					JSON.stringify({
						type: "custom",
						id: "ptr2",
						parentId: "snap1",
						timestamp: oldModifiedIso,
						customType: SNAPSHOT_POINTER_CUSTOM_TYPE,
						data: { version: 2, snapshotId: "snap-new" },
					}),
					0,
				);
				await tx.run("INSERT INTO entry_chunks VALUES (?, ?, ?, ?)", "s-old", 2, 0, new Uint8Array([1, 2, 3]));
				await tx.run(
					"INSERT INTO snapshot_session_records VALUES (?, ?, ?, ?)",
					"s-old",
					2,
					"legacy-1",
					sharedHash,
				);
				await tx.run(
					"INSERT INTO snapshot_session_records VALUES (?, ?, ?, ?)",
					"s-old",
					2,
					"legacy-1",
					orphanOldHash,
				);
				await tx.run(
					"INSERT INTO snapshot_session_refs VALUES (?, ?, ?, ?, ?)",
					"s-old",
					2,
					"/repo",
					"legacy-1",
					null,
				);
				await tx.run("INSERT INTO snapshot_session_links VALUES (?, ?, ?, ?)", "s-old", 3, "ptr2", 2);

				// Session 2 (recent, < 24h — simulated 0.10.31 active session): ALSO references `sharedHash`!
				await tx.run("INSERT INTO sessions VALUES (?, ?, ?, ?)", "s-recent", recentModifiedIso, null, 1);
				await tx.run(
					"INSERT INTO entries VALUES (?, ?, ?, ?, ?)",
					"s-recent",
					1,
					"snap-r1",
					JSON.stringify({
						type: "worktree_snapshot",
						id: "snap-r1",
						parentId: null,
						timestamp: recentModifiedIso,
						root: "/repo",
						snapshotId: "legacy-r1",
						blobs: { [sharedHash]: "x" },
					}),
					0,
				);
				await tx.run(
					"INSERT INTO snapshot_session_records VALUES (?, ?, ?, ?)",
					"s-recent",
					1,
					"legacy-r1",
					sharedHash,
				);

				// Three legacy blobs: shared (still needed by s-recent!), orphanOld (past grace -> deletable!), orphanFresh (within grace -> kept!).
				await tx.run(
					"INSERT INTO snapshot_blobs VALUES (?, ?, ?, ?)",
					sharedHash,
					10,
					new Uint8Array(10),
					oldBlobCreatedSec,
				);
				await tx.run(
					"INSERT INTO snapshot_blobs VALUES (?, ?, ?, ?)",
					orphanOldHash,
					10,
					new Uint8Array(10),
					oldBlobCreatedSec,
				);
				await tx.run(
					"INSERT INTO snapshot_blobs VALUES (?, ?, ?, ?)",
					orphanFreshHash,
					10,
					new Uint8Array(10),
					freshBlobCreatedSec,
				);
				await tx.run("INSERT INTO snapshot_blob_chunks VALUES (?, ?, ?)", orphanOldHash, 0, new Uint8Array(10));
			});

			const adapter = createLegacySqlSweepAdapter(db);

			// 1. Per-session open sweep on s-old tombstones its legacy entry, clears derived rows, preserves conversation & v2 pointer,
			// and NEVER deletes shared `snapshot_blobs` rows directly.
			const openRes = await sweepLegacySessionInSql(adapter, "s-old");
			assert.equal(openRes.tombstonedEntries, 1);
			assert.equal(openRes.deletedBlobs, 0);

			// Re-running is idempotent (`sweep_idem`).
			const openRes2 = await sweepLegacySessionInSql(adapter, "s-old");
			assert.equal(openRes2.tombstonedEntries, 0);

			// Verify entry 2 became the exact tombstone with chunks=0, entry 1 (message) & entry 3 (v2 pointer) untouched,
			// anchor_seq cleared, and revision bumped.
			const rows = await db.all<{ seq: number; entry_json: string; chunks: number }>(
				"SELECT seq, entry_json, chunks FROM entries WHERE session_id = 's-old' ORDER BY seq ASC",
			);
			assert.equal(rows.length, 3);
			assert.equal(JSON.parse(rows[0]!.entry_json).type, "message");
			assert.deepEqual(JSON.parse(rows[1]!.entry_json), {
				type: "custom",
				id: "snap1",
				parentId: "m1",
				timestamp: oldModifiedIso,
				customType: LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
			});
			assert.equal(rows[1]!.chunks, 0);
			assert.equal(JSON.parse(rows[2]!.entry_json).customType, SNAPSHOT_POINTER_CUSTOM_TYPE);

			const linkRow = await db.get<{ anchor_seq: number | null }>(
				"SELECT anchor_seq FROM snapshot_session_links WHERE session_id = 's-old' AND seq = 3",
			);
			assert.equal(linkRow?.anchor_seq, null);
			const sessionRow = await db.get<{ summary_state: string | null; revision: number }>(
				"SELECT summary_state, revision FROM sessions WHERE id = 's-old'",
			);
			assert.equal(sessionRow?.summary_state, null);
			assert.equal(sessionRow?.revision, 2);

			// 2. Background sweep respects 24h quiet window (skips s-recent!), deletes ONLY `orphanOldHash` (past grace & unreferenced),
			// and KEEPS BOTH `sharedHash` (still referenced by s-recent!) AND `orphanFreshHash` (within grace)!
			const bg1 = await sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs });
			assert.equal(bg1.tombstonedEntries, 0, "s-recent must be skipped within 24h quiet window");
			assert.equal(bg1.deletedBlobs, 1, "only orphanOldHash should be deleted");
			assert.equal(bg1.remainingLegacyEntries, 1);

			const blobsAfterBg1 = (
				await db.all<{ hash: string }>("SELECT hash FROM snapshot_blobs ORDER BY hash ASC")
			).map((r) => r.hash);
			assert.deepEqual(blobsAfterBg1, [sharedHash, orphanFreshHash]);

			// 3. Once 25 hours pass, background sweep tombstones s-recent and deletes BOTH remaining blobs!
			const futureMs = nowMs + LEGACY_SWEEP_QUIET_WINDOW_MS + 7200_000;
			const bg2 = await sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs: futureMs });
			assert.equal(bg2.tombstonedEntries, 1);
			assert.equal(bg2.deletedBlobs, 2);
			assert.equal(bg2.remainingLegacyEntries, 0);

			const blobsAfterBg2 = await db.all<{ hash: string }>("SELECT hash FROM snapshot_blobs");
			assert.deepEqual(blobsAfterBg2, []);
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

	test("opening a session with legacy worktree_snapshot entries performs zero store writes before the first prompt (LazyNotBlocking)", async () => {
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
			snapshots: { enabled: false },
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
});
