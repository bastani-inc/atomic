/**
 * Concrete SQLite / PostgreSQL adapter for lazy deletion of legacy 0.10.31 snapshot entries
 * and reachability-only Phase 2 blob cleanup.
 */

import type { SqliteDatabase, SqliteExecutor } from "../storage/database.js";
import { isLegacySnapshotEntry, type LegacySweepSqlAdapter, type LegacySweepSqlTx } from "./legacy-cleanup.js";

function tableName(prefix: string | undefined, base: string): string {
	return prefix ? `${prefix}${base}` : base;
}

async function tableExists(tx: SqliteExecutor, dialect: "sqlite" | "postgres", name: string): Promise<boolean> {
	if (dialect === "sqlite") {
		const row = await tx.get<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
			name,
		);
		return row !== undefined;
	}
	const row = await tx.get<{ exists: string | null }>("SELECT to_regclass(?) AS exists", name);
	return row?.exists !== null && row?.exists !== undefined;
}

function extractLegacyBlobHashesFromJson(rawJson: string, into: Set<string>): void {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch {
		return;
	}
	const hex64 = /^[0-9a-f]{64}$/u;
	const walk = (node: unknown): void => {
		if (typeof node === "string") {
			if (hex64.test(node)) into.add(node);
			return;
		}
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (typeof node === "object" && node !== null) {
			for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
				if (hex64.test(k)) into.add(k);
				walk(v);
			}
		}
	};
	walk(parsed);
}

/**
 * Wraps a SQLite or PostgreSQL `StorageDatabase` into a `LegacySweepSqlAdapter` that rewrites
 * legacy snapshot entries in place and deletes unreferenced legacy blobs only after grace.
 */
export function createLegacySqlSweepAdapter(
	database: SqliteDatabase,
	options: { readonly prefix?: string } = {},
): LegacySweepSqlAdapter {
	const prefix = options.prefix ?? "";
	const dialect: "sqlite" | "postgres" = database.dialect?.name === "postgres" ? "postgres" : "sqlite";
	const tSessions = tableName(prefix, "sessions");
	const tEntries = tableName(prefix, "entries");
	const tEntryChunks = tableName(prefix, "entry_chunks");
	const tCaptureHeadings = tableName(prefix, "capture_headings");
	const tSessionRecords = tableName(prefix, "snapshot_session_records");
	const tSessionRefs = tableName(prefix, "snapshot_session_refs");
	const tSessionLinks = tableName(prefix, "snapshot_session_links");
	const tBlobs = tableName(prefix, "snapshot_blobs");
	const tBlobChunks = tableName(prefix, "snapshot_blob_chunks");
	const tRunRefs = tableName(prefix, "snapshot_run_refs");
	const tRunState = tableName(prefix, "snapshot_run_state");
	const tCarriedRefs = tableName(prefix, "snapshot_carried_refs");
	const tCollection = tableName(prefix, "snapshot_collection");
	const tSources = tableName(prefix, "snapshot_index_sources");

	const makeTx = (tx: SqliteExecutor): LegacySweepSqlTx => ({
		async selectLegacyEntriesNewestFirst(sessionId, limit) {
			const rows = await tx.all<{ seq: number; entry_id: string; entry_json: string }>(
				`SELECT seq, entry_id, entry_json FROM ${tEntries} WHERE session_id = ? ORDER BY seq DESC`,
				sessionId,
			);
			const matched: { seq: number; id: string; parentId: string | null; timestamp: string }[] = [];
			for (const row of rows) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(row.entry_json);
				} catch {
					continue;
				}
				if (!isLegacySnapshotEntry(parsed)) continue;
				const obj = parsed as { id?: unknown; parentId?: unknown; timestamp?: unknown };
				matched.push({
					seq: Number(row.seq),
					id: typeof obj.id === "string" ? obj.id : row.entry_id,
					parentId: typeof obj.parentId === "string" ? obj.parentId : null,
					timestamp: typeof obj.timestamp === "string" ? obj.timestamp : new Date(0).toISOString(),
				});
				if (matched.length >= limit) break;
			}
			return matched;
		},

		async rewriteEntryToTombstone(sessionId, seq, tombstoneJson) {
			// Check whether `chunks` column exists on `entries` (present on current schema versions).
			try {
				await tx.run(
					`UPDATE ${tEntries} SET entry_json = ?, chunks = 0 WHERE session_id = ? AND seq = ?`,
					tombstoneJson,
					sessionId,
					seq,
				);
			} catch {
				await tx.run(
					`UPDATE ${tEntries} SET entry_json = ? WHERE session_id = ? AND seq = ?`,
					tombstoneJson,
					sessionId,
					seq,
				);
			}
		},

		async clearEntryDerivedRows(sessionId, seqs) {
			if (seqs.length === 0) return;
			const hasEntryChunks = await tableExists(tx, dialect, tEntryChunks);
			const hasCaptureHeadings = await tableExists(tx, dialect, tCaptureHeadings);
			const hasSessionRecords = await tableExists(tx, dialect, tSessionRecords);
			const hasSessionRefs = await tableExists(tx, dialect, tSessionRefs);
			const hasSessionLinks = await tableExists(tx, dialect, tSessionLinks);

			for (const seq of seqs) {
				if (hasEntryChunks) {
					await tx.run(`DELETE FROM ${tEntryChunks} WHERE session_id = ? AND seq = ?`, sessionId, seq);
				}
				if (hasCaptureHeadings) {
					await tx
						.run(`DELETE FROM ${tCaptureHeadings} WHERE session_id = ? AND seq = ?`, sessionId, seq)
						.catch(() => {});
				}
				if (hasSessionRecords) {
					await tx.run(`DELETE FROM ${tSessionRecords} WHERE session_id = ? AND seq = ?`, sessionId, seq);
				}
				if (hasSessionRefs) {
					await tx.run(`DELETE FROM ${tSessionRefs} WHERE session_id = ? AND seq = ?`, sessionId, seq);
					await tx.run(
						`UPDATE ${tSessionRefs} SET prev_seq = NULL WHERE session_id = ? AND prev_seq = ?`,
						sessionId,
						seq,
					);
				}
				if (hasSessionLinks) {
					await tx.run(
						`UPDATE ${tSessionLinks} SET anchor_seq = NULL WHERE session_id = ? AND anchor_seq = ?`,
						sessionId,
						seq,
					);
				}
			}
		},

		async bumpSessionAndChildrenRevision(sessionId) {
			try {
				await tx.run(
					`UPDATE ${tSessions} SET summary_state = NULL, revision = COALESCE(revision, 0) + 1 WHERE id = ?`,
					sessionId,
				);
			} catch {
				// Older/minimal test schemas may omit `summary_state` or `revision`.
			}
		},

		async countRemainingLegacyEntries() {
			const rows = await tx.all<{ entry_json: string }>(`SELECT entry_json FROM ${tEntries}`);
			let count = 0;
			for (const row of rows) {
				try {
					if (isLegacySnapshotEntry(JSON.parse(row.entry_json))) count += 1;
				} catch {
					// Ignore non-JSON rows.
				}
			}
			return count;
		},

		async selectUnreferencedOldBlobs(olderThanIso, limit) {
			if (!(await tableExists(tx, dialect, tBlobs))) return [];
			const cutoffSeconds = Math.floor(Date.parse(olderThanIso) / 1000);

			// Collect EVERY blob hash still referenced by any remaining legacy entry or ref table.
			const referenced = new Set<string>();
			const entryRows = await tx.all<{ entry_json: string }>(`SELECT entry_json FROM ${tEntries}`);
			for (const row of entryRows) {
				try {
					if (isLegacySnapshotEntry(JSON.parse(row.entry_json))) {
						extractLegacyBlobHashesFromJson(row.entry_json, referenced);
					}
				} catch {
					// Ignore.
				}
			}
			for (const refTable of [tSessionRecords, tRunRefs, tCarriedRefs]) {
				if (await tableExists(tx, dialect, refTable)) {
					const refRows = await tx.all<{ hash: string }>(`SELECT DISTINCT hash FROM ${refTable}`);
					for (const r of refRows) referenced.add(r.hash);
				}
			}

			const candidates = await tx.all<{ hash: string }>(
				`SELECT hash FROM ${tBlobs} WHERE created_at <= ? ORDER BY created_at ASC`,
				cutoffSeconds,
			);
			const result: string[] = [];
			for (const c of candidates) {
				if (!referenced.has(c.hash)) {
					result.push(c.hash);
					if (result.length >= limit) break;
				}
			}
			return result;
		},

		async deleteBlobsByHash(hashes) {
			if (hashes.length === 0) return 0;
			const hasBlobs = await tableExists(tx, dialect, tBlobs);
			if (!hasBlobs) return 0;
			const hasChunks = await tableExists(tx, dialect, tBlobChunks);
			let deleted = 0;
			for (const hash of hashes) {
				if (hasChunks) {
					await tx.run(`DELETE FROM ${tBlobChunks} WHERE hash = ?`, hash);
				}
				const res = await tx.run(`DELETE FROM ${tBlobs} WHERE hash = ?`, hash);
				deleted += Number(res.changes ?? 0);
			}
			return deleted;
		},

		async clearLegacyRunTablesIfEmpty() {
			for (const table of [tRunRefs, tRunState, tCarriedRefs, tSources]) {
				if (await tableExists(tx, dialect, table)) {
					await tx.run(`DELETE FROM ${table}`);
				}
			}
		},
	});

	return {
		dialect,
		transaction: (fn) => database.transaction((tx) => fn(makeTx(tx))),
		async listSessionsWithLegacyEntries({ modifiedBeforeIso, limit }) {
			return database.transaction(async (tx) => {
				if (!(await tableExists(tx, dialect, tSessions)) || !(await tableExists(tx, dialect, tEntries))) {
					return [];
				}
				const sessions = modifiedBeforeIso
					? await tx.all<{ id: string }>(
							`SELECT id FROM ${tSessions} WHERE modified_at < ? ORDER BY modified_at ASC`,
							modifiedBeforeIso,
						)
					: await tx.all<{ id: string }>(`SELECT id FROM ${tSessions} ORDER BY modified_at ASC`);
				const matching: string[] = [];
				for (const s of sessions) {
					const entries = await tx.all<{ entry_json: string }>(
						`SELECT entry_json FROM ${tEntries} WHERE session_id = ?`,
						s.id,
					);
					const hasLegacy = entries.some((row) => {
						try {
							return isLegacySnapshotEntry(JSON.parse(row.entry_json));
						} catch {
							return false;
						}
					});
					if (hasLegacy) {
						matching.push(s.id);
						if (matching.length >= limit) break;
					}
				}
				return matching;
			});
		},
		async tryAcquireCollectionLease(ownerId, ttlSeconds) {
			return database.transaction(async (tx) => {
				if (!(await tableExists(tx, dialect, tCollection))) return true;
				const nowSec = Math.floor(Date.now() / 1000);
				const staleBefore = nowSec - ttlSeconds;
				const res = await tx.run(
					`UPDATE ${tCollection} SET claimed_at = ?, holder = ? WHERE id = 1 AND (claimed_at IS NULL OR claimed_at < ?)`,
					nowSec,
					ownerId,
					staleBefore,
				);
				return Number(res.changes ?? 0) > 0;
			});
		},
		async releaseCollectionLease(ownerId) {
			await database.transaction(async (tx) => {
				if (!(await tableExists(tx, dialect, tCollection))) return;
				const nowSec = Math.floor(Date.now() / 1000);
				await tx.run(
					`UPDATE ${tCollection} SET claimed_at = NULL, holder = NULL, finished_at = ? WHERE id = 1 AND holder = ?`,
					nowSec,
					ownerId,
				);
			});
		},
	};
}
