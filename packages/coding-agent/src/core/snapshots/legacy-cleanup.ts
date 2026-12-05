/**
 * Lazy deletion of all legacy 0.10.31 git-format worktree snapshots:
 * - `isLegacySnapshotEntry` is the ONLY code in Atomic that names `"worktree_snapshot"` (`NoLegacyPath`).
 * - Legacy entries are rewritten IN PLACE at the same `(session_id, seq)` into a `custom` entry
 *   with `customType: "atomic.snapshot.removed"`, preserving `id`, `parentId`, `timestamp`
 *   (`ConversationPreserved` + `MixedVersionSafe` with 0.10.31).
 * - Never blocks session open or startup (`LazyNotBlocking`).
 * - Per-session open sweep tombstones entries and clears per-session index rows in transactions
 *   and NEVER deletes shared `snapshot_blobs` rows directly.
 * - Background sweep skips sessions modified within the last 24 hours (mixed-version safety with
 *   0.10.31), tombstones older sessions' entries in budgeted batches, and runs Phase 2 blob sweep
 *   ONLY for blobs past the grace period under the collection lease that NO remaining non-tombstoned
 *   legacy entry anywhere references (`OldBlobDeletedOnlyWhenUnreferenced`).
 * - JSONL session files are rewritten ONLY while holding the existing OS advisory `.session.lock`
 *   and skipped safely where advisory locks are unavailable.
 */

import { randomUUID } from "node:crypto";
import { open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LEGACY_SNAPSHOT_TOMBSTONE_TYPE } from "./types.js";

/** Mixed-version quiet window: background sweep skips sessions modified within the last 24 hours. */
export const LEGACY_SWEEP_QUIET_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Default grace period (seconds) before Phase 2 deletes an unreferenced legacy blob row. */
export const LEGACY_BLOB_GRACE_SECONDS = 3600;

export interface LegacyTombstoneEntry {
	readonly type: "custom";
	readonly id: string;
	readonly parentId: string | null;
	readonly timestamp: string;
	readonly customType: typeof LEGACY_SNAPSHOT_TOMBSTONE_TYPE;
}

/**
 * Exact classifier for legacy 0.10.31 worktree snapshot entries.
 * Returns `true` if and only if `entry` is an object with `type === "worktree_snapshot"`.
 * Never inspects any payload field of the entry (`NoLegacyPath`).
 */
export function isLegacySnapshotEntry(entry: unknown): boolean {
	return (
		typeof entry === "object" && entry !== null && (entry as { readonly type?: unknown }).type === "worktree_snapshot"
	);
}

/**
 * Rewrites a legacy `worktree_snapshot` entry in place into the `custom/atomic.snapshot.removed`
 * tombstone while keeping `id`, `parentId`, and `timestamp` verbatim so conversation trees,
 * fork segments, and Atomic 0.10.31 readers stay intact.
 */
export function tombstoneLegacyEntry(entry: {
	readonly id: string;
	readonly parentId: string | null;
	readonly timestamp: string;
}): LegacyTombstoneEntry {
	return {
		type: "custom",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		customType: LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
	};
}

/** Minimal SQL adapter used by the SQLite and Postgres legacy sweepers. */
export interface LegacySweepSqlAdapter {
	readonly dialect: "sqlite" | "postgres";
	/** Runs `fn` inside one atomic database transaction. */
	transaction<T>(fn: (tx: LegacySweepSqlTx) => Promise<T>): Promise<T>;
	/** Lists sessions with legacy entries whose `updated_at` is older than `modifiedBeforeIso`. */
	listSessionsWithLegacyEntries(options: {
		readonly modifiedBeforeIso?: string;
		readonly limit: number;
	}): Promise<readonly string[]>;
	/** Attempts to claim the existing `snapshot_collection` lease for Phase 2 blob deletion. */
	tryAcquireCollectionLease?(ownerId: string, ttlSeconds: number): Promise<boolean>;
	/** Releases the `snapshot_collection` lease after Phase 2 finishes. */
	releaseCollectionLease?(ownerId: string): Promise<void>;
}

export interface LegacySweepSqlTx {
	/** Returns up to `limit` legacy entries for `sessionId`, ordered newest-first (`seq DESC`). */
	selectLegacyEntriesNewestFirst(
		sessionId: string,
		limit: number,
	): Promise<
		readonly {
			readonly seq: number;
			readonly id: string;
			readonly parentId: string | null;
			readonly timestamp: string;
		}[]
	>;
	/** Rewrites `(sessionId, seq)` in `entries` to the tombstone JSON with `chunks = 0`. */
	rewriteEntryToTombstone(sessionId: string, seq: number, tombstoneJson: string): Promise<void>;
	/** Clears `entry_chunks`, `capture_headings`, `snapshot_session_records`, `snapshot_session_refs`, `snapshot_session_links` for `seqs`. */
	clearEntryDerivedRows(sessionId: string, seqs: readonly number[]): Promise<void>;
	/** Clears `sessions.summary_state` and increments `sessions.revision` for `sessionId` and its fork children. */
	bumpSessionAndChildrenRevision(sessionId: string): Promise<void>;
	/** Counts remaining non-tombstoned legacy `worktree_snapshot` rows across ALL sessions. */
	countRemainingLegacyEntries(): Promise<number>;
	/**
	 * Returns up to `limit` blob hashes from `snapshot_blobs` older than `olderThanIso` that are
	 * referenced by ZERO remaining non-tombstoned legacy entries anywhere (`OldBlobDeletedOnlyWhenUnreferenced`).
	 */
	selectUnreferencedOldBlobs(olderThanIso: string, limit: number): Promise<readonly string[]>;
	/** Deletes those exact unreferenced blob hashes from `snapshot_blob_chunks` and `snapshot_blobs`. */
	deleteBlobsByHash(hashes: readonly string[]): Promise<number>;
	/** Empties `snapshot_run_refs`, `snapshot_run_state`, `snapshot_carried_refs`, `snapshot_index_sources` once zero legacy entries remain. */
	clearLegacyRunTablesIfEmpty(): Promise<void>;
}

export interface LegacySqlSweepResult {
	readonly tombstonedEntries: number;
	readonly sessionsTouched: number;
	readonly deletedBlobs: number;
	readonly remainingLegacyEntries?: number;
}

/**
 * Per-session lazy sweep triggered after opening/resuming a session (never on startup).
 * Tombstones legacy entries newest-first in transactional batches and clears per-session index rows.
 * NEVER deletes shared `snapshot_blobs` rows directly (those go only via Phase 2 reachability sweep).
 */
export async function sweepLegacySessionInSql(
	sql: LegacySweepSqlAdapter,
	sessionId: string,
	options: { readonly batchSize?: number; readonly maxBatches?: number } = {},
): Promise<LegacySqlSweepResult> {
	const batchSize = options.batchSize ?? 64;
	const maxBatches = options.maxBatches ?? 32;
	let tombstonedEntries = 0;

	for (let batch = 0; batch < maxBatches; batch += 1) {
		const updated = await sql.transaction(async (tx) => {
			const rows = await tx.selectLegacyEntriesNewestFirst(sessionId, batchSize);
			if (rows.length === 0) return 0;
			const seqs: number[] = [];
			for (const row of rows) {
				const tombstone = tombstoneLegacyEntry({
					id: row.id,
					parentId: row.parentId,
					timestamp: row.timestamp,
				});
				await tx.rewriteEntryToTombstone(sessionId, row.seq, JSON.stringify(tombstone));
				seqs.push(row.seq);
			}
			await tx.clearEntryDerivedRows(sessionId, seqs);
			await tx.bumpSessionAndChildrenRevision(sessionId);
			return rows.length;
		});
		tombstonedEntries += updated;
		if (updated < batchSize) break;
	}

	return {
		tombstonedEntries,
		sessionsTouched: tombstonedEntries > 0 ? 1 : 0,
		deletedBlobs: 0,
	};
}

/**
 * Background lazy sweep across unopened sessions + Phase 2 reachability-only blob cleanup.
 * - Skips any session modified within `quietWindowMs` (default 24h) for mixed-version safety.
 * - Phase 2 runs under the collection lease and deletes a legacy blob ONLY when it is older than
 *   `graceSeconds` AND no remaining non-tombstoned legacy entry anywhere references it.
 */
export async function sweepLegacySnapshotsBackgroundInSql(
	sql: LegacySweepSqlAdapter,
	options: {
		readonly nowMs?: number;
		readonly quietWindowMs?: number;
		readonly graceSeconds?: number;
		readonly maxSessions?: number;
		readonly batchSize?: number;
		readonly maxBlobsPerPass?: number;
	} = {},
): Promise<LegacySqlSweepResult> {
	const nowMs = options.nowMs ?? Date.now();
	const quietWindowMs = options.quietWindowMs ?? LEGACY_SWEEP_QUIET_WINDOW_MS;
	const graceSeconds = options.graceSeconds ?? LEGACY_BLOB_GRACE_SECONDS;
	const maxSessions = options.maxSessions ?? 16;
	const batchSize = options.batchSize ?? 64;
	const maxBlobsPerPass = options.maxBlobsPerPass ?? 256;

	const modifiedBeforeIso = new Date(nowMs - quietWindowMs).toISOString();
	const sessions = await sql.listSessionsWithLegacyEntries({
		modifiedBeforeIso,
		limit: maxSessions,
	});

	let tombstonedEntries = 0;
	let sessionsTouched = 0;
	for (const sessionId of sessions) {
		const res = await sweepLegacySessionInSql(sql, sessionId, { batchSize, maxBatches: 8 });
		tombstonedEntries += res.tombstonedEntries;
		if (res.tombstonedEntries > 0) sessionsTouched += 1;
	}

	// Phase 2: reachability-only blob deletion under grace + collection lease.
	const ownerId = `legacy-sweep-${process.pid}-${randomUUID()}`;
	let leaseHeld = false;
	if (sql.tryAcquireCollectionLease) {
		leaseHeld = await sql.tryAcquireCollectionLease(ownerId, 300);
		if (!leaseHeld) {
			return { tombstonedEntries, sessionsTouched, deletedBlobs: 0 };
		}
	}

	let deletedBlobs = 0;
	let remainingLegacyEntries: number | undefined;
	try {
		const olderThanIso = new Date(nowMs - graceSeconds * 1000).toISOString();
		const phase2 = await sql.transaction(async (tx) => {
			const unreferenced = await tx.selectUnreferencedOldBlobs(olderThanIso, maxBlobsPerPass);
			const deleted = unreferenced.length > 0 ? await tx.deleteBlobsByHash(unreferenced) : 0;
			const remaining = await tx.countRemainingLegacyEntries();
			if (remaining === 0) {
				await tx.clearLegacyRunTablesIfEmpty();
			}
			return { deleted, remaining };
		});
		deletedBlobs = phase2.deleted;
		remainingLegacyEntries = phase2.remaining;
	} finally {
		if (leaseHeld && sql.releaseCollectionLease) {
			await sql.releaseCollectionLease(ownerId).catch(() => {});
		}
	}

	return {
		tombstonedEntries,
		sessionsTouched,
		deletedBlobs,
		remainingLegacyEntries,
	};
}

export interface LegacyJsonlSweepResult {
	readonly rewritten: boolean;
	readonly tombstonedEntries: number;
	readonly skippedReason?: "lock-unavailable" | "within-quiet-window" | "no-legacy-entries";
}

/**
 * Rewrites legacy `worktree_snapshot` lines in a JSONL session file in place into
 * `custom/atomic.snapshot.removed` tombstones while holding the caller-acquired OS advisory
 * `.session.lock` (`ConversationPreserved`). Deletes any sibling `.idx` file under
 * the same lock so stale offsets never survive the rewrite.
 */
export async function sweepLegacySessionInJsonl(
	sessionFilePath: string,
	options: {
		/** Acquires the session's exclusive OS advisory `.session.lock`, running `fn` inside it. */
		readonly withExclusiveAdvisoryLock: <T>(
			fn: () => Promise<T>,
		) => Promise<{ readonly acquired: boolean; readonly value?: T }>;
		/** Optional quiet-window guard for background sweeps (omit for immediate per-session open sweep). */
		readonly quietWindowMs?: number;
		readonly nowMs?: number;
		/** Optional `.idx` file path to unlink under the lock after rewrite. */
		readonly indexFilePath?: string;
	},
): Promise<LegacyJsonlSweepResult> {
	const locked = await options.withExclusiveAdvisoryLock(async (): Promise<LegacyJsonlSweepResult> => {
		if (options.quietWindowMs !== undefined && options.quietWindowMs > 0) {
			const st = await stat(sessionFilePath);
			const nowMs = options.nowMs ?? Date.now();
			if (nowMs - st.mtimeMs < options.quietWindowMs) {
				return { rewritten: false, tombstonedEntries: 0, skippedReason: "within-quiet-window" };
			}
		}

		const content = await readFile(sessionFilePath, "utf8");
		const lines = content.split("\n");
		let tombstonedEntries = 0;
		const rewrittenLines: string[] = [];

		for (let i = 0; i < lines.length; i += 1) {
			const line = lines[i]!;
			if (line.trim() === "") {
				rewrittenLines.push(line);
				continue;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				rewrittenLines.push(line);
				continue;
			}
			if (
				isLegacySnapshotEntry(parsed) &&
				typeof (parsed as { id?: unknown }).id === "string" &&
				((parsed as { parentId?: unknown }).parentId === null ||
					typeof (parsed as { parentId?: unknown }).parentId === "string") &&
				typeof (parsed as { timestamp?: unknown }).timestamp === "string"
			) {
				const raw = parsed as { id: string; parentId: string | null; timestamp: string };
				rewrittenLines.push(JSON.stringify(tombstoneLegacyEntry(raw)));
				tombstonedEntries += 1;
			} else {
				rewrittenLines.push(line);
			}
		}

		if (tombstonedEntries === 0) {
			return { rewritten: false, tombstonedEntries: 0, skippedReason: "no-legacy-entries" };
		}

		const dir = dirname(sessionFilePath);
		const tmp = join(dir, `.legacy-sweep-${process.pid}-${randomUUID()}.tmp`);
		const handle = await open(tmp, "wx", 0o600);
		try {
			await handle.writeFile(rewrittenLines.join("\n"), "utf8");
			await handle.sync();
		} catch (error) {
			await handle.close().catch(() => {});
			await unlink(tmp).catch(() => {});
			throw error;
		}
		await handle.close();
		await rename(tmp, sessionFilePath);

		const idxPath = options.indexFilePath ?? `${sessionFilePath}.idx`;
		await unlink(idxPath).catch(() => {});

		return { rewritten: true, tombstonedEntries };
	});

	if (!locked.acquired) {
		return { rewritten: false, tombstonedEntries: 0, skippedReason: "lock-unavailable" };
	}
	return locked.value!;
}
