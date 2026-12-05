import { randomUUID } from "node:crypto";
import type { SqliteDatabase, SqliteExecutor, SqliteRow } from "../storage/database.js";
import { dialectOf, type StorageDialect } from "../storage/dialect.js";
import { renderStorageIdentifiers, validateStoragePrefix } from "../storage/prefix.js";
import { sessionForkTables } from "../storage/session/fork-schema.js";
import {
	isLegacySnapshotEntry,
	LEGACY_SNAPSHOT_ENTRY_TYPE,
	type LegacyBlobRefScanResult,
	type LegacyEntryRow,
	type LegacySweepCursor,
	type LegacySweepSqlAdapter,
	type LegacySweepSqlTx,
} from "./legacy-cleanup.js";

const LEGACY_SESSION_TABLES = Object.freeze({
	sessions: "sessions",
	entries: "entries",
	entryChunks: "entry_chunks",
	captureHeadings: "capture_headings",
});

const SNAPSHOT_EPOCH_TRIGGER = "atomic_snapshot_epoch_1";
const SNAPSHOT_PROTOCOL_SETTING = "atomic.snapshot_record_transaction";

async function tableExists(tx: SqliteExecutor, dialect: StorageDialect, name: string): Promise<boolean> {
	const probe = dialect.tableExists(name);
	const row = await tx.get<SqliteRow>(probe.sql, ...probe.params);
	return row !== undefined;
}

async function columnExists(
	tx: SqliteExecutor,
	dialect: StorageDialect,
	table: string,
	column: string,
): Promise<boolean> {
	const probe = dialect.columnExists(table, column);
	const row = await tx.get<SqliteRow>(probe.sql, ...probe.params);
	return row !== undefined;
}

function legacyTypeSqlFilter(dialect: StorageDialect, column: string): { sql: string; params: readonly string[] } {
	const quotedType = JSON.stringify(LEGACY_SNAPSHOT_ENTRY_TYPE);
	const valid = dialect.jsonValid(column);
	const typeExpr = dialect.jsonText(column, "type");
	return {
		sql: `${dialect.contains(column, "?")} AND ${valid} AND ${typeExpr} = ?`,
		params: [quotedType, LEGACY_SNAPSHOT_ENTRY_TYPE],
	};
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

async function reassembleChunkedEntryJson(
	tx: SqliteExecutor,
	tEntryChunks: string,
	sessionId: string,
	seq: number,
): Promise<string | undefined> {
	const parts = await tx.all<SqliteRow & { data: Uint8Array }>(
		`SELECT data FROM ${tEntryChunks} WHERE session_id = ? AND seq = ? ORDER BY idx ASC`,
		sessionId,
		seq,
	);
	if (parts.length === 0) return undefined;
	return Buffer.concat(parts.map((part) => Buffer.from(part.data))).toString("utf8");
}

function stripCachedResumeFromSummaryState(rawSummaryState: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawSummaryState);
	} catch {
		return rawSummaryState;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return rawSummaryState;
	}
	const copy: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
	delete copy.resume;
	delete copy.windowResume;
	return JSON.stringify(copy);
}

async function authorizePostgresSnapshotEpoch(tx: SqliteExecutor, blobsTable: string): Promise<void> {
	const epochKey = `hashtextextended(current_schema() || ':snapshot-record-epoch:' || ?, 0)`;
	await tx.get(`SELECT pg_advisory_xact_lock_shared(${epochKey})`, blobsTable);
	const row = await tx.get<SqliteRow & { active: number }>(
		`SELECT (EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = to_regclass(?) AND tgname = '${SNAPSHOT_EPOCH_TRIGGER}'))::int AS active`,
		blobsTable,
	);
	if (Number(row?.active) === 1) {
		await tx.get(
			`SELECT set_config('${SNAPSHOT_PROTOCOL_SETTING}', ? || ':' || pg_current_xact_id()::text, true)`,
			blobsTable,
		);
	}
}

export function createLegacySqlSweepAdapter(
	database: SqliteDatabase,
	options: { readonly prefix?: string } = {},
): LegacySweepSqlAdapter {
	const prefix = validateStoragePrefix(options.prefix ?? "");
	const dialect = dialectOf(database);
	const sessionTables = renderStorageIdentifiers("sessions", LEGACY_SESSION_TABLES, prefix);
	const forkTables = sessionForkTables(prefix);
	const tSessions = sessionTables.sessions;
	const tEntries = sessionTables.entries;
	const tEntryChunks = sessionTables.entryChunks;
	const tCaptureHeadings = sessionTables.captureHeadings;
	const tForkSegments = forkTables.forkSegments;
	const tForkLineage = forkTables.forkLineage;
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

	const makeTx = (tx: SqliteExecutor): LegacySweepSqlTx => {
		let entriesHasChunksPromise: Promise<boolean> | undefined;
		const entriesHasChunks = () => {
			entriesHasChunksPromise ??= columnExists(tx, dialect, tEntries, "chunks");
			return entriesHasChunksPromise;
		};

		return {
			async selectLegacyEntriesNewestFirst(sessionId, limit, opts = {}) {
				const scanLimit = Math.max(limit, opts.scanLimit ?? 512);
				const beforeSeq = opts.beforeSeq;
				if (!(await tableExists(tx, dialect, tEntries))) {
					return { entries: [], nextBeforeSeq: null };
				}

				const windowRow =
					beforeSeq !== undefined
						? await tx.get<SqliteRow & { min_seq: number | string | null; scanned: number | string }>(
								`SELECT MIN(seq) AS min_seq, COUNT(*) AS scanned FROM (
									SELECT seq FROM ${tEntries} WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?
								) AS w`,
								sessionId,
								beforeSeq,
								scanLimit,
							)
						: await tx.get<SqliteRow & { min_seq: number | string | null; scanned: number | string }>(
								`SELECT MIN(seq) AS min_seq, COUNT(*) AS scanned FROM (
									SELECT seq FROM ${tEntries} WHERE session_id = ? ORDER BY seq DESC LIMIT ?
								) AS w`,
								sessionId,
								scanLimit,
							);

				const scanned = Number(windowRow?.scanned ?? 0);
				if (scanned === 0 || windowRow?.min_seq === null || windowRow?.min_seq === undefined) {
					return { entries: [], nextBeforeSeq: null };
				}
				const minSeq = Number(windowRow.min_seq);
				const hasChunks = await entriesHasChunks();
				const hasEntryChunksTable = hasChunks ? await tableExists(tx, dialect, tEntryChunks) : false;
				const filter = legacyTypeSqlFilter(dialect, "entry_json");

				const rows =
					beforeSeq !== undefined
						? await tx.all<
								SqliteRow & {
									seq: number | string;
									entry_id: string;
									entry_json: string;
									chunks?: number | string;
								}
							>(
								`SELECT seq, entry_id, entry_json${hasChunks ? ", chunks" : ""} FROM ${tEntries}
								 WHERE session_id = ? AND seq >= ? AND seq < ? AND ${filter.sql}
								 ORDER BY seq DESC LIMIT ?`,
								sessionId,
								minSeq,
								beforeSeq,
								...filter.params,
								limit,
							)
						: await tx.all<
								SqliteRow & {
									seq: number | string;
									entry_id: string;
									entry_json: string;
									chunks?: number | string;
								}
							>(
								`SELECT seq, entry_id, entry_json${hasChunks ? ", chunks" : ""} FROM ${tEntries}
								 WHERE session_id = ? AND seq >= ? AND ${filter.sql}
								 ORDER BY seq DESC LIMIT ?`,
								sessionId,
								minSeq,
								...filter.params,
								limit,
							);

				const matched: LegacyEntryRow[] = [];
				for (const row of rows) {
					const seq = Number(row.seq);
					const chunks = hasChunks ? Number(row.chunks ?? 0) : 0;
					let rawJson = row.entry_json;
					if (chunks > 0 && hasEntryChunksTable) {
						const reassembled = await reassembleChunkedEntryJson(tx, tEntryChunks, sessionId, seq);
						if (reassembled !== undefined) rawJson = reassembled;
					}
					let parsed: unknown;
					try {
						parsed = JSON.parse(rawJson);
					} catch {
						continue;
					}
					if (!isLegacySnapshotEntry(parsed)) continue;
					const obj = parsed as { id?: unknown; parentId?: unknown; timestamp?: unknown };
					matched.push({
						seq,
						id: typeof obj.id === "string" ? obj.id : row.entry_id,
						parentId: typeof obj.parentId === "string" ? obj.parentId : null,
						timestamp: typeof obj.timestamp === "string" ? obj.timestamp : new Date(0).toISOString(),
					});
				}

				let nextBeforeSeq: number | null;
				if (rows.length >= limit && matched.length > 0) {
					nextBeforeSeq = matched[matched.length - 1]!.seq;
				} else if (scanned >= scanLimit) {
					nextBeforeSeq = minSeq;
				} else {
					nextBeforeSeq = null;
				}
				return { entries: matched, nextBeforeSeq };
			},

			async rewriteEntryToTombstone(sessionId, seq, tombstoneJson) {
				const hasChunks = await entriesHasChunks();
				if (hasChunks) {
					await tx.run(
						`UPDATE ${tEntries} SET entry_json = ?, chunks = 0 WHERE session_id = ? AND seq = ?`,
						tombstoneJson,
						sessionId,
						seq,
					);
				} else {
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
				const hasPrevSeq = hasSessionRefs ? await columnExists(tx, dialect, tSessionRefs, "prev_seq") : false;

				for (const seq of seqs) {
					if (hasEntryChunks) {
						await tx.run(`DELETE FROM ${tEntryChunks} WHERE session_id = ? AND seq = ?`, sessionId, seq);
					}
					if (hasCaptureHeadings) {
						await tx.run(`DELETE FROM ${tCaptureHeadings} WHERE session_id = ? AND seq = ?`, sessionId, seq);
					}
					if (hasSessionRecords) {
						await tx.run(`DELETE FROM ${tSessionRecords} WHERE session_id = ? AND seq = ?`, sessionId, seq);
					}
					if (hasSessionRefs) {
						await tx.run(`DELETE FROM ${tSessionRefs} WHERE session_id = ? AND seq = ?`, sessionId, seq);
						if (hasPrevSeq) {
							await tx.run(
								`UPDATE ${tSessionRefs} SET prev_seq = NULL WHERE session_id = ? AND prev_seq = ?`,
								sessionId,
								seq,
							);
						}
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
				if (!(await tableExists(tx, dialect, tSessions))) return [];
				const targetIds = new Set<string>([sessionId]);
				if (await tableExists(tx, dialect, tForkSegments)) {
					const segChildren = await tx.all<SqliteRow & { session_id: string }>(
						`SELECT DISTINCT session_id FROM ${tForkSegments} WHERE source_id = ?`,
						sessionId,
					);
					for (const child of segChildren) targetIds.add(child.session_id);
				}
				if (await tableExists(tx, dialect, tForkLineage)) {
					const lineageChildren = await tx.all<SqliteRow & { session_id: string }>(
						`WITH RECURSIVE descendants(session_id) AS (
							SELECT session_id FROM ${tForkLineage} WHERE parent_id = ?
							UNION
							SELECT l.session_id FROM ${tForkLineage} l JOIN descendants d ON l.parent_id = d.session_id
						)
						SELECT session_id FROM descendants`,
						sessionId,
					);
					for (const child of lineageChildren) targetIds.add(child.session_id);
				}

				const hasSummaryState = await columnExists(tx, dialect, tSessions, "summary_state");
				const hasRevision = await columnExists(tx, dialect, tSessions, "revision");
				const touched: string[] = [];

				for (const id of targetIds) {
					const row = await tx.get<SqliteRow & { summary_state?: string | null }>(
						`SELECT ${hasSummaryState ? "summary_state" : "NULL AS summary_state"} FROM ${tSessions} WHERE id = ?`,
						id,
					);
					if (!row) continue;
					const nextRevision = randomUUID();
					if (hasSummaryState && hasRevision) {
						const cleaned =
							typeof row.summary_state === "string"
								? stripCachedResumeFromSummaryState(row.summary_state)
								: "{}";
						await tx.run(
							`UPDATE ${tSessions} SET summary_state = ?, revision = ? WHERE id = ?`,
							cleaned,
							nextRevision,
							id,
						);
					} else if (hasRevision) {
						await tx.run(`UPDATE ${tSessions} SET revision = ? WHERE id = ?`, nextRevision, id);
					} else if (hasSummaryState && typeof row.summary_state === "string") {
						await tx.run(
							`UPDATE ${tSessions} SET summary_state = ? WHERE id = ?`,
							stripCachedResumeFromSummaryState(row.summary_state),
							id,
						);
					}
					touched.push(id);
				}
				return touched;
			},

			async collectRecentReferencedHashes(sinceIso) {
				const hashes = new Set<string>();
				let legacyCount = 0;
				if (!(await tableExists(tx, dialect, tSessions)) || !(await tableExists(tx, dialect, tEntries))) {
					return { hashes, legacyCount };
				}
				const hasChunks = await entriesHasChunks();
				const hasEntryChunksTable = hasChunks ? await tableExists(tx, dialect, tEntryChunks) : false;
				const filter = legacyTypeSqlFilter(dialect, "entry_json");
				const recentSessions = await tx.all<SqliteRow & { id: string }>(
					`SELECT id FROM ${tSessions} WHERE modified_at >= ? ORDER BY id ASC LIMIT 256`,
					sinceIso,
				);
				for (const session of recentSessions) {
					let afterSeq = 0;
					for (;;) {
						const windowRow = await tx.get<
							SqliteRow & { max_seq: number | string | null; scanned: number | string }
						>(
							`SELECT MAX(seq) AS max_seq, COUNT(*) AS scanned FROM (
								SELECT seq FROM ${tEntries} WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT 512
							) AS w`,
							session.id,
							afterSeq,
						);
						const scanned = Number(windowRow?.scanned ?? 0);
						if (scanned === 0 || windowRow?.max_seq === null || windowRow?.max_seq === undefined) break;
						const maxSeq = Number(windowRow.max_seq);
						const rows = await tx.all<
							SqliteRow & { seq: number | string; entry_json: string; chunks?: number | string }
						>(
							`SELECT seq, entry_json${hasChunks ? ", chunks" : ""} FROM ${tEntries}
							 WHERE session_id = ? AND seq > ? AND seq <= ? AND ${filter.sql}
							 ORDER BY seq ASC LIMIT 512`,
							session.id,
							afterSeq,
							maxSeq,
							...filter.params,
						);
						for (const row of rows) {
							let rawJson = row.entry_json;
							if (hasChunks && Number(row.chunks ?? 0) > 0 && hasEntryChunksTable) {
								const reassembled = await reassembleChunkedEntryJson(
									tx,
									tEntryChunks,
									session.id,
									Number(row.seq),
								);
								if (reassembled !== undefined) rawJson = reassembled;
							}
							try {
								if (isLegacySnapshotEntry(JSON.parse(rawJson))) {
									legacyCount += 1;
									extractLegacyBlobHashesFromJson(rawJson, hashes);
								}
							} catch {
								// Ignore non-JSON rows.
							}
						}
						afterSeq = maxSeq;
						if (scanned < 512) break;
					}
				}
				return { hashes, legacyCount };
			},

			async selectUnreferencedOldBlobs(olderThanIso, limit, excludedHashes) {
				if (limit <= 0 || !(await tableExists(tx, dialect, tBlobs))) return [];
				const cutoffSeconds = Math.floor(Date.parse(olderThanIso) / 1000);

				const guards: string[] = [];
				for (const refTable of [tSessionRecords, tRunRefs, tCarriedRefs]) {
					if (await tableExists(tx, dialect, refTable)) {
						guards.push(`NOT EXISTS (SELECT 1 FROM ${refTable} r WHERE r.hash = b.hash)`);
					}
				}
				const guardSql = guards.length > 0 ? ` AND ${guards.join(" AND ")}` : "";

				const result: string[] = [];
				let afterCreatedAt: number | undefined;
				let afterHash: string | undefined;
				const fetchSize = Math.max(limit, 128);

				while (result.length < limit) {
					const candidates =
						afterCreatedAt !== undefined && afterHash !== undefined
							? await tx.all<SqliteRow & { hash: string; created_at: number | string }>(
									`SELECT b.hash, b.created_at FROM ${tBlobs} AS b
									 WHERE b.created_at <= ? AND (b.created_at, b.hash) > (?, ?)${guardSql}
									 ORDER BY b.created_at ASC, b.hash ASC LIMIT ?`,
									cutoffSeconds,
									afterCreatedAt,
									afterHash,
									fetchSize,
								)
							: await tx.all<SqliteRow & { hash: string; created_at: number | string }>(
									`SELECT b.hash, b.created_at FROM ${tBlobs} AS b
									 WHERE b.created_at <= ?${guardSql}
									 ORDER BY b.created_at ASC, b.hash ASC LIMIT ?`,
									cutoffSeconds,
									fetchSize,
								);
					if (candidates.length === 0) break;
					for (const c of candidates) {
						if (!excludedHashes.has(c.hash)) {
							result.push(c.hash);
							if (result.length >= limit) break;
						}
					}
					if (candidates.length < fetchSize) break;
					const last = candidates[candidates.length - 1]!;
					afterCreatedAt = Number(last.created_at);
					afterHash = last.hash;
				}
				return result;
			},

			async deleteBlobsByHash(hashes) {
				if (hashes.length === 0) return 0;
				if (!(await tableExists(tx, dialect, tBlobs))) return 0;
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
				for (const table of [tRunRefs, tRunState, tCarriedRefs]) {
					if (await tableExists(tx, dialect, table)) {
						await tx.run(`DELETE FROM ${table}`);
					}
				}
				if (await tableExists(tx, dialect, tSources)) {
					const hasLinks =
						(await tableExists(tx, dialect, tSessionLinks)) &&
						(await tx.get(`SELECT 1 AS present FROM ${tSessionLinks} LIMIT 1`)) !== undefined;
					if (hasLinks) {
						await tx.run(`DELETE FROM ${tSources} WHERE source <> 'session-entries'`);
					} else {
						await tx.run(`DELETE FROM ${tSources}`);
					}
				}
			},
		};
	};

	const runWriteTransaction = <T>(fn: (tx: LegacySweepSqlTx) => Promise<T>): Promise<T> =>
		database.transaction(async (tx) => {
			if (dialect.name === "postgres") {
				await authorizePostgresSnapshotEpoch(tx, tBlobs);
			}
			return fn(makeTx(tx));
		});

	return {
		dialect: dialect.name,
		transaction: runWriteTransaction,

		async hasLegacyBlobOrRunTables() {
			return database.transaction(async (tx) => {
				for (const table of [tBlobs, tRunRefs, tRunState, tCarriedRefs]) {
					if (await tableExists(tx, dialect, table)) return true;
				}
				return false;
			});
		},

		async listSessionsWithLegacyEntries({ modifiedBeforeIso, limit, scanPageSize = 512, maxScanPages = 64 }) {
			if (limit <= 0) return [];
			const found: string[] = [];
			const seen = new Set<string>();

			await database.transaction(async (tx) => {
				if (!(await tableExists(tx, dialect, tSessions)) || !(await tableExists(tx, dialect, tEntries))) {
					return;
				}
				// Fast indexed pass: sessions that appear in legacy snapshot index tables.
				for (const indexTable of [tSessionRefs, tSessionRecords, tCaptureHeadings]) {
					if (found.length >= limit) break;
					if (!(await tableExists(tx, dialect, indexTable))) continue;
					const rows = modifiedBeforeIso
						? await tx.all<SqliteRow & { id: string }>(
								`SELECT s.id FROM ${tSessions} s
								 WHERE s.modified_at < ?
								   AND EXISTS (SELECT 1 FROM ${indexTable} idx WHERE idx.session_id = s.id)
								 ORDER BY s.modified_at ASC LIMIT ?`,
								modifiedBeforeIso,
								limit - found.length,
							)
						: await tx.all<SqliteRow & { id: string }>(
								`SELECT s.id FROM ${tSessions} s
								 WHERE EXISTS (SELECT 1 FROM ${indexTable} idx WHERE idx.session_id = s.id)
								 ORDER BY s.modified_at ASC LIMIT ?`,
								limit - found.length,
							);
					for (const row of rows) {
						if (!seen.has(row.id)) {
							seen.add(row.id);
							found.push(row.id);
						}
					}
				}
			});

			if (found.length >= limit) return found;

			// Budgeted PK-cursor fallback over session_entries for unindexed legacy entries.
			const filter = legacyTypeSqlFilter(dialect, "p.entry_json");
			let cursor: LegacySweepCursor | undefined;
			const eligibleCache = new Map<string, boolean>();
			for (let page = 0; page < maxScanPages && found.length < limit; page += 1) {
				const batch = await database.transaction(async (tx) => {
					if (!(await tableExists(tx, dialect, tSessions)) || !(await tableExists(tx, dialect, tEntries))) {
						return {
							done: true,
							matches: [] as string[],
							nextCursor: undefined as LegacySweepCursor | undefined,
						};
					}
					const boundaryRows = cursor
						? await tx.all<SqliteRow & { session_id: string; seq: number | string }>(
								`SELECT session_id, seq FROM ${tEntries}
								 WHERE (session_id, seq) > (?, ?)
								 ORDER BY session_id ASC, seq ASC LIMIT ?`,
								cursor.sessionId,
								cursor.seq,
								scanPageSize,
							)
						: await tx.all<SqliteRow & { session_id: string; seq: number | string }>(
								`SELECT session_id, seq FROM ${tEntries}
								 ORDER BY session_id ASC, seq ASC LIMIT ?`,
								scanPageSize,
							);
					if (boundaryRows.length === 0) {
						return { done: true, matches: [] as string[], nextCursor: undefined };
					}
					const last = boundaryRows[boundaryRows.length - 1]!;
					const nextCursor: LegacySweepCursor = { sessionId: last.session_id, seq: Number(last.seq) };
					const matchedRows = cursor
						? await tx.all<SqliteRow & { session_id: string }>(
								`SELECT DISTINCT p.session_id FROM (
									SELECT session_id, seq, entry_json FROM ${tEntries}
									WHERE (session_id, seq) > (?, ?)
									ORDER BY session_id ASC, seq ASC LIMIT ?
								) AS p
								WHERE ${filter.sql}`,
								cursor.sessionId,
								cursor.seq,
								scanPageSize,
								...filter.params,
							)
						: await tx.all<SqliteRow & { session_id: string }>(
								`SELECT DISTINCT p.session_id FROM (
									SELECT session_id, seq, entry_json FROM ${tEntries}
									ORDER BY session_id ASC, seq ASC LIMIT ?
								) AS p
								WHERE ${filter.sql}`,
								scanPageSize,
								...filter.params,
							);
					const matches: string[] = [];
					for (const row of matchedRows) {
						if (seen.has(row.session_id)) continue;
						let eligible = eligibleCache.get(row.session_id);
						if (eligible === undefined) {
							const sess = modifiedBeforeIso
								? await tx.get<SqliteRow>(
										`SELECT 1 AS ok FROM ${tSessions} WHERE id = ? AND modified_at < ?`,
										row.session_id,
										modifiedBeforeIso,
									)
								: await tx.get<SqliteRow>(`SELECT 1 AS ok FROM ${tSessions} WHERE id = ?`, row.session_id);
							eligible = sess !== undefined;
							eligibleCache.set(row.session_id, eligible);
						}
						if (eligible) matches.push(row.session_id);
					}
					return { done: boundaryRows.length < scanPageSize, matches, nextCursor };
				});

				for (const id of batch.matches) {
					if (!seen.has(id)) {
						seen.add(id);
						found.push(id);
						if (found.length >= limit) break;
					}
				}
				if (batch.done || !batch.nextCursor) break;
				cursor = batch.nextCursor;
			}

			return found;
		},

		async scanRemainingLegacyBlobRefs({
			cursor: initialCursor,
			pageSize,
			maxPages,
		}): Promise<LegacyBlobRefScanResult> {
			const hashes = new Set<string>();
			let legacyCount = 0;
			let cursor = initialCursor;
			const filter = legacyTypeSqlFilter(dialect, "p.entry_json");

			for (let page = 0; page < maxPages; page += 1) {
				const step = await database.transaction(async (tx) => {
					if (!(await tableExists(tx, dialect, tEntries))) {
						return { done: true, nextCursor: undefined as LegacySweepCursor | undefined };
					}
					const hasChunks = await columnExists(tx, dialect, tEntries, "chunks");
					const hasEntryChunksTable = hasChunks ? await tableExists(tx, dialect, tEntryChunks) : false;

					const boundaryRows = cursor
						? await tx.all<SqliteRow & { session_id: string; seq: number | string }>(
								`SELECT session_id, seq FROM ${tEntries}
								 WHERE (session_id, seq) > (?, ?)
								 ORDER BY session_id ASC, seq ASC LIMIT ?`,
								cursor.sessionId,
								cursor.seq,
								pageSize,
							)
						: await tx.all<SqliteRow & { session_id: string; seq: number | string }>(
								`SELECT session_id, seq FROM ${tEntries}
								 ORDER BY session_id ASC, seq ASC LIMIT ?`,
								pageSize,
							);
					if (boundaryRows.length === 0) {
						return { done: true, nextCursor: undefined };
					}
					const last = boundaryRows[boundaryRows.length - 1]!;
					const nextCursor: LegacySweepCursor = { sessionId: last.session_id, seq: Number(last.seq) };

					const matched = cursor
						? await tx.all<
								SqliteRow & {
									session_id: string;
									seq: number | string;
									entry_json: string;
									chunks?: number | string;
								}
							>(
								`SELECT p.session_id, p.seq, p.entry_json${hasChunks ? ", p.chunks" : ""} FROM (
									SELECT session_id, seq, entry_json${hasChunks ? ", chunks" : ""} FROM ${tEntries}
									WHERE (session_id, seq) > (?, ?)
									ORDER BY session_id ASC, seq ASC LIMIT ?
								) AS p
								WHERE ${filter.sql}`,
								cursor.sessionId,
								cursor.seq,
								pageSize,
								...filter.params,
							)
						: await tx.all<
								SqliteRow & {
									session_id: string;
									seq: number | string;
									entry_json: string;
									chunks?: number | string;
								}
							>(
								`SELECT p.session_id, p.seq, p.entry_json${hasChunks ? ", p.chunks" : ""} FROM (
									SELECT session_id, seq, entry_json${hasChunks ? ", chunks" : ""} FROM ${tEntries}
									ORDER BY session_id ASC, seq ASC LIMIT ?
								) AS p
								WHERE ${filter.sql}`,
								pageSize,
								...filter.params,
							);

					for (const row of matched) {
						let rawJson = row.entry_json;
						if (hasChunks && Number(row.chunks ?? 0) > 0 && hasEntryChunksTable) {
							const reassembled = await reassembleChunkedEntryJson(
								tx,
								tEntryChunks,
								row.session_id,
								Number(row.seq),
							);
							if (reassembled !== undefined) rawJson = reassembled;
						}
						try {
							if (isLegacySnapshotEntry(JSON.parse(rawJson))) {
								legacyCount += 1;
								extractLegacyBlobHashesFromJson(rawJson, hashes);
							}
						} catch {
							// Ignore non-JSON rows.
						}
					}

					return { done: boundaryRows.length < pageSize, nextCursor };
				});

				if (step.done) {
					return { hashes, legacyCount, complete: true };
				}
				cursor = step.nextCursor;
			}

			return { hashes, legacyCount, complete: false, nextCursor: cursor };
		},

		async tryAcquireCollectionLease(ownerId, ttlSeconds) {
			return database.transaction(async (tx) => {
				if (!(await tableExists(tx, dialect, tCollection))) return true;
				if (dialect.name === "postgres") {
					await authorizePostgresSnapshotEpoch(tx, tBlobs);
				}
				await tx.run(`INSERT INTO ${tCollection} (id) VALUES (1) ON CONFLICT DO NOTHING`);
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
				if (dialect.name === "postgres") {
					await authorizePostgresSnapshotEpoch(tx, tBlobs);
				}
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
