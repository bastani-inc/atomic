import { hash } from "fast-sha256";
import type { SqliteDatabase, SqliteExecutor, SqliteRow } from "../storage/database.js";
import { dialectOf, type StorageDialect } from "../storage/dialect.js";
import { renderStorageIdentifiers, validateStoragePrefix } from "../storage/prefix.js";
import { sessionForkTables } from "../storage/session/fork-schema.js";
import {
	isLegacySnapshotEntry,
	LEGACY_SNAPSHOT_ENTRY_TYPE,
	type LegacyCyclePage,
	type LegacyEntryRow,
	type LegacySessionEntriesPage,
	type LegacySweepSqlAdapter,
	type LegacySweepSqlTx,
	type LegacySweepState,
	tombstoneLegacyEntry,
} from "./legacy-cleanup.js";

const LEGACY_SESSION_TABLES = Object.freeze({
	sessions: "sessions",
	entries: "entries",
	entryChunks: "entry_chunks",
	captureHeadings: "capture_headings",
});

const SNAPSHOT_EPOCH_TRIGGER = "atomic_snapshot_epoch_1";
const SNAPSHOT_PROTOCOL_SETTING = "atomic.snapshot_record_transaction";

/**
 * Rows the background sweep keeps in the old snapshot index's progress table, which builds before 0.11 read only by
 * their own source names. `cycle` holds the database clock when the current walk of the entries table began
 * (`watermark`) and the row order it has reached (`backfilled_through`); `skipped` holds how many old entries that walk
 * left in place; `start` holds the row order that walk began after (0 for a walk of the whole table); `clean` holds the
 * start and end of the last walk of the whole table that left none.
 */
export const LEGACY_SWEEP_STATE_SOURCES = Object.freeze({
	cycle: "atomic-legacy-sweep:cycle",
	skipped: "atomic-legacy-sweep:skipped",
	start: "atomic-legacy-sweep:start",
	clean: "atomic-legacy-sweep:clean",
});

const LEGACY_SWEEP_STATE_PREFIX = "atomic-legacy-sweep:";
/**
 * The row of the sweep state that holds the background pass's first look at a session with old entries, as it is now:
 * `watermark` is the database time of that look and `backfilled_through` the session's mark then (see `sessionMark`).
 */
const LEGACY_SWEEP_QUIET_PREFIX = `${LEGACY_SWEEP_STATE_PREFIX}quiet:`;

/** How many old entries one page transaction replaces at most, which bounds how long it holds the write lock. */
const LEGACY_ENTRIES_PER_TRANSACTION = 32;

/** How many index rows that name no old entry one pass removes from each index table. */
const ORPHAN_INDEX_ROWS_PER_PASS = 4096;

interface MemorySweepState {
	cycle?: { startedAt: number; cursor: number };
	/** Undefined when the count of the walk in progress is not recorded: that walk is started over. */
	skipped?: number;
	/** Where the walk in progress began; undefined when not recorded, which also starts it over. */
	start?: number;
	clean?: { startedAt: number; completedAt: number };
	/** First looks at sessions with old entries, by session: the database time and the session's mark then. */
	quiet?: Map<string, QuietLook>;
	/**
	 * SQLite: this process's first look at each session as it is now (its mark), on its monotonic clock. A session is
	 * cleared only once a look at least the look interval later on that clock finds it unchanged too.
	 */
	seen?: Map<string, { readonly mark: number; readonly monoMs: number }>;
	/** Pages of this process run one after another, as the progress row's lock orders them across processes. */
	queue?: Promise<unknown>;
}

/** A background pass's first look at a session as it is now: the database time and the session's mark then. */
interface QuietLook {
	readonly at: number;
	readonly mark: number;
}

/** A mark of `parts`: 52 bits of their SHA-256, which a database integer column and a JavaScript number both hold. */
function markOf(parts: readonly unknown[]): number {
	const digest = hash(new TextEncoder().encode(JSON.stringify(parts)));
	let hex = "";
	for (const byte of digest.subarray(0, 7)) hex += byte.toString(16).padStart(2, "0");
	return Number.parseInt(hex.slice(0, 13), 16);
}

/** Where a database without the old progress table keeps the sweep's place: for the life of this process only. */
const memoryStates = new WeakMap<SqliteDatabase, Map<string, MemorySweepState>>();

function memoryStateOf(database: SqliteDatabase, prefix: string): MemorySweepState {
	let byPrefix = memoryStates.get(database);
	if (!byPrefix) {
		byPrefix = new Map();
		memoryStates.set(database, byPrefix);
	}
	let state = byPrefix.get(prefix);
	if (!state) {
		state = {};
		byPrefix.set(prefix, state);
	}
	return state;
}

/** What a transaction has already read of the schema, which does not change while it runs. */
const schemaProbes = new WeakMap<SqliteExecutor, Map<string, Promise<boolean>>>();

function probeOnce(tx: SqliteExecutor, key: string, probe: () => Promise<boolean>): Promise<boolean> {
	let known = schemaProbes.get(tx);
	if (!known) {
		known = new Map();
		schemaProbes.set(tx, known);
	}
	let answer = known.get(key);
	if (!answer) {
		answer = probe();
		known.set(key, answer);
	}
	return answer;
}

function tableExists(tx: SqliteExecutor, dialect: StorageDialect, name: string): Promise<boolean> {
	return probeOnce(tx, `table:${name}`, async () => {
		const probe = dialect.tableExists(name);
		return (await tx.get<SqliteRow>(probe.sql, ...probe.params)) !== undefined;
	});
}

function columnExists(tx: SqliteExecutor, dialect: StorageDialect, table: string, column: string): Promise<boolean> {
	return probeOnce(tx, `column:${table}.${column}`, async () => {
		const probe = dialect.columnExists(table, column);
		return (await tx.get<SqliteRow>(probe.sql, ...probe.params)) !== undefined;
	});
}

async function hasAnyRow(tx: SqliteExecutor, dialect: StorageDialect, table: string): Promise<boolean> {
	if (!(await tableExists(tx, dialect, table))) return false;
	return (await tx.get(`SELECT 1 AS present FROM ${table} LIMIT 1`)) !== undefined;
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
	// The seq of the index in the row's `resume_index` column (#7111): without it, a read ignores that index too.
	delete copy.resumeAt;
	delete copy.resumeBytes;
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

type RawEntryRow = SqliteRow & {
	session_id: string;
	seq: number | string;
	entry_id: string;
	entry_json: string;
	chunks?: number | string;
};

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
	const leftoverTables = [
		tBlobs,
		tBlobChunks,
		tSessionRecords,
		tSessionRefs,
		tCaptureHeadings,
		tRunRefs,
		tRunState,
		tCarriedRefs,
	];
	const indexTables = [tSessionRecords, tSessionRefs, tCaptureHeadings];
	const pinTables = [tSessionRecords, tRunRefs, tCarriedRefs];
	const rowOrder = dialect.rowOrder();

	const makeTx = (
		tx: SqliteExecutor,
	): LegacySweepSqlTx & {
		legacyRowsOf(rows: readonly RawEntryRow[]): Promise<LegacyEntryRow[]>;
		/** The revision this transaction wrote to each session it reset. */
		readonly writtenRevisions: ReadonlyMap<string, string>;
	} => {
		const writtenRevisions = new Map<string, string>();
		let entriesHasChunksPromise: Promise<boolean> | undefined;
		const entriesHasChunks = () => {
			entriesHasChunksPromise ??= columnExists(tx, dialect, tEntries, "chunks");
			return entriesHasChunksPromise;
		};

		const legacyRowsOf = async (rows: readonly RawEntryRow[]): Promise<LegacyEntryRow[]> => {
			const hasChunks = await entriesHasChunks();
			const hasEntryChunksTable = hasChunks ? await tableExists(tx, dialect, tEntryChunks) : false;
			const matched: LegacyEntryRow[] = [];
			for (const row of rows) {
				const seq = Number(row.seq);
				let rawJson = row.entry_json;
				let chunkedJson: string | null | undefined;
				if (hasEntryChunksTable && Number(row.chunks ?? 0) > 0) {
					chunkedJson = (await reassembleChunkedEntryJson(tx, tEntryChunks, row.session_id, seq)) ?? null;
					if (chunkedJson !== null) rawJson = chunkedJson;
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
					sessionId: row.session_id,
					seq,
					id: typeof obj.id === "string" ? obj.id : row.entry_id,
					parentId: typeof obj.parentId === "string" ? obj.parentId : null,
					timestamp: typeof obj.timestamp === "string" ? obj.timestamp : new Date(0).toISOString(),
					stored: {
						entryId: row.entry_id,
						json: row.entry_json,
						chunks: Number(row.chunks ?? 0),
						...(chunkedJson === undefined ? {} : { chunkedJson }),
					},
				});
			}
			return matched;
		};

		/** Replaces the entry `row` names while its row still holds what was read; false when something else is there now. */
		const rewriteEntryToTombstone = async (row: LegacyEntryRow, tombstoneJson: string): Promise<boolean> => {
			const hasChunks = await entriesHasChunks();
			const stored = row.stored;
			// A chunked entry's row holds only a stub of its id and type, which an entry written in its place with the same
			// id keeps: its chunks are compared too, with the row locked on PostgreSQL, so a writer replacing the entry
			// either finished before they are read, and they differ, or waits until this transaction commits.
			if (stored?.chunkedJson !== undefined) {
				const current = await tx.get<SqliteRow & { entry_id: string; entry_json: string; chunks: number | string }>(
					`SELECT entry_id, entry_json, chunks FROM ${tEntries} WHERE session_id = ? AND seq = ? LIMIT 1${dialect.lockClause("update")}`,
					row.sessionId,
					row.seq,
				);
				if (
					current === undefined ||
					current.entry_id !== stored.entryId ||
					current.entry_json !== stored.json ||
					Number(current.chunks) !== stored.chunks ||
					((await reassembleChunkedEntryJson(tx, tEntryChunks, row.sessionId, row.seq)) ?? null) !==
						stored.chunkedJson
				) {
					return false;
				}
			}
			const result = await tx.run(
				`UPDATE ${tEntries} SET entry_json = ?${hasChunks ? ", chunks = 0" : ""} WHERE session_id = ? AND seq = ?${
					stored === undefined ? "" : ` AND entry_id = ? AND entry_json = ?${hasChunks ? " AND chunks = ?" : ""}`
				}`,
				tombstoneJson,
				row.sessionId,
				row.seq,
				...(stored === undefined ? [] : [stored.entryId, stored.json, ...(hasChunks ? [stored.chunks] : [])]),
			);
			return Number(result.changes ?? 0) === 1;
		};

		const clearEntryDerivedRows = async (sessionId: string, seqs: readonly number[]) => {
			if (seqs.length === 0) return;
			const hasEntryChunks = await tableExists(tx, dialect, tEntryChunks);
			const hasCaptureHeadings = await tableExists(tx, dialect, tCaptureHeadings);
			const hasSessionRecords = await tableExists(tx, dialect, tSessionRecords);
			const hasSessionRefs = await tableExists(tx, dialect, tSessionRefs);
			const hasSessionLinks = await tableExists(tx, dialect, tSessionLinks);
			const hasPrevSeq = hasSessionRefs ? await columnExists(tx, dialect, tSessionRefs, "prev_seq") : false;

			// One statement per table for the page's entries of this session: a page holds at most a few hundred.
			const list = seqs.map(() => "?").join(", ");
			if (hasEntryChunks) {
				await tx.run(`DELETE FROM ${tEntryChunks} WHERE session_id = ? AND seq IN (${list})`, sessionId, ...seqs);
			}
			if (hasCaptureHeadings) {
				await tx.run(
					`DELETE FROM ${tCaptureHeadings} WHERE session_id = ? AND seq IN (${list})`,
					sessionId,
					...seqs,
				);
			}
			if (hasSessionRecords) {
				await tx.run(
					`DELETE FROM ${tSessionRecords} WHERE session_id = ? AND seq IN (${list})`,
					sessionId,
					...seqs,
				);
			}
			if (hasSessionRefs) {
				await tx.run(`DELETE FROM ${tSessionRefs} WHERE session_id = ? AND seq IN (${list})`, sessionId, ...seqs);
				if (hasPrevSeq) {
					await tx.run(
						`UPDATE ${tSessionRefs} SET prev_seq = NULL WHERE session_id = ? AND prev_seq IN (${list})`,
						sessionId,
						...seqs,
					);
				}
			}
			if (hasSessionLinks) {
				await tx.run(
					`UPDATE ${tSessionLinks} SET anchor_seq = NULL WHERE session_id = ? AND anchor_seq IN (${list})`,
					sessionId,
					...seqs,
				);
			}
		};

		const bumpSessionAndChildrenRevision = async (sessionId: string): Promise<string[]> => {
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
				const nextRevision = crypto.randomUUID();
				if (hasRevision) writtenRevisions.set(id, nextRevision);
				if (hasSummaryState && hasRevision) {
					const cleaned =
						typeof row.summary_state === "string" ? stripCachedResumeFromSummaryState(row.summary_state) : "{}";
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
		};

		return {
			legacyRowsOf,
			async selectLegacyEntriesAfter(sessionId, afterSeq, scanLimit): Promise<LegacySessionEntriesPage> {
				if (!(await tableExists(tx, dialect, tEntries))) {
					return { entries: [], nextAfterSeq: null };
				}
				const windowRow = await tx.get<SqliteRow & { max_seq: number | string | null; scanned: number | string }>(
					`SELECT MAX(seq) AS max_seq, COUNT(*) AS scanned FROM (
						SELECT seq FROM ${tEntries} WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?
					) AS w`,
					sessionId,
					afterSeq,
					scanLimit,
				);
				const scanned = Number(windowRow?.scanned ?? 0);
				if (scanned === 0 || windowRow?.max_seq === null || windowRow?.max_seq === undefined) {
					return { entries: [], nextAfterSeq: null };
				}
				const maxSeq = Number(windowRow.max_seq);
				const hasChunks = await entriesHasChunks();
				const filter = legacyTypeSqlFilter(dialect, "entry_json");
				const rows = await tx.all<RawEntryRow>(
					`SELECT session_id, seq, entry_id, entry_json${hasChunks ? ", chunks" : ""} FROM ${tEntries}
					 WHERE session_id = ? AND seq > ? AND seq <= ? AND ${filter.sql}
					 ORDER BY seq ASC LIMIT ?`,
					sessionId,
					afterSeq,
					maxSeq,
					...filter.params,
					scanLimit,
				);
				return {
					entries: await legacyRowsOf(rows),
					nextAfterSeq: scanned < scanLimit ? null : maxSeq,
				};
			},

			async tombstoneEntries(sessionId, rows) {
				const seqs: number[] = [];
				for (const row of rows) {
					const tombstone = tombstoneLegacyEntry({ id: row.id, parentId: row.parentId, timestamp: row.timestamp });
					if (await rewriteEntryToTombstone(row, JSON.stringify(tombstone))) seqs.push(row.seq);
				}
				if (seqs.length === 0) return { replaced: 0, touchedIds: [] };
				await clearEntryDerivedRows(sessionId, seqs);
				return { replaced: seqs.length, touchedIds: await bumpSessionAndChildrenRevision(sessionId) };
			},
			writtenRevisions,
		};
	};

	const runWriteTransaction = <T>(fn: (tx: SqliteExecutor) => Promise<T>): Promise<T> =>
		database.transaction(async (tx) => {
			if (dialect.name === "postgres") {
				await authorizePostgresSnapshotEpoch(tx, tBlobs);
			}
			return fn(tx);
		});

	const readPersistedState = async (tx: SqliteExecutor): Promise<MemorySweepState> => {
		const rows = await tx.all<
			SqliteRow & { source: string; watermark: number | string; backfilled_through: number | string }
		>(
			`SELECT source, watermark, backfilled_through FROM ${tSources} WHERE source IN (?, ?, ?, ?)`,
			LEGACY_SWEEP_STATE_SOURCES.cycle,
			LEGACY_SWEEP_STATE_SOURCES.skipped,
			LEGACY_SWEEP_STATE_SOURCES.start,
			LEGACY_SWEEP_STATE_SOURCES.clean,
		);
		const bySource = new Map(rows.map((row) => [row.source, row]));
		const cycle = bySource.get(LEGACY_SWEEP_STATE_SOURCES.cycle);
		const skipped = bySource.get(LEGACY_SWEEP_STATE_SOURCES.skipped);
		const start = bySource.get(LEGACY_SWEEP_STATE_SOURCES.start);
		const clean = bySource.get(LEGACY_SWEEP_STATE_SOURCES.clean);
		const startedAt = cycle === undefined ? undefined : Number(cycle.watermark);
		return {
			...(cycle === undefined ? {} : { cycle: { startedAt: startedAt!, cursor: Number(cycle.backfilled_through) } }),
			...(skipped !== undefined && startedAt !== undefined && Number(skipped.watermark) === startedAt
				? { skipped: Number(skipped.backfilled_through) }
				: {}),
			...(start !== undefined && startedAt !== undefined && Number(start.watermark) === startedAt
				? { start: Number(start.backfilled_through) }
				: {}),
			...(clean === undefined
				? {}
				: { clean: { startedAt: Number(clean.watermark), completedAt: Number(clean.backfilled_through) } }),
		};
	};

	/** The recorded first looks at `sessionIds`, by session. */
	const readFirstLooks = async (
		tx: SqliteExecutor,
		sessionIds: readonly string[],
	): Promise<Map<string, QuietLook>> => {
		if (sessionIds.length === 0) return new Map();
		const rows = await tx.all<
			SqliteRow & { source: string; watermark: number | string; backfilled_through: number | string }
		>(
			`SELECT source, watermark, backfilled_through FROM ${tSources} WHERE source IN (${sessionIds.map(() => "?").join(", ")})`,
			...sessionIds.map((id) => `${LEGACY_SWEEP_QUIET_PREFIX}${id}`),
		);
		return new Map(
			rows.map((row) => [
				row.source.slice(LEGACY_SWEEP_QUIET_PREFIX.length),
				{ at: Number(row.watermark), mark: Number(row.backfilled_through) },
			]),
		);
	};

	const upsertSource = async (tx: SqliteExecutor, source: string, watermark: number, through: number) => {
		await tx.run(
			`INSERT INTO ${tSources} (source, watermark, backfilled_through) VALUES (?, ?, ?)
			 ON CONFLICT (source) DO UPDATE SET watermark = excluded.watermark, backfilled_through = excluded.backfilled_through`,
			source,
			watermark,
			through,
		);
	};

	const dbNowSeconds = async (tx: SqliteExecutor): Promise<number> => {
		const row = await tx.get<SqliteRow & { now: number | string }>(`SELECT ${dialect.nowSeconds} AS now`);
		return Number(row?.now);
	};

	const scanPage = async (
		memory: MemorySweepState,
		pageSize: number,
		quietWindowSeconds: number,
		nowMs: number,
		lookIntervalMs: number,
		maxEntries: number,
	): Promise<LegacyCyclePage> => {
		let nextMemory: MemorySweepState | undefined;
		/** First looks this page records, kept in memory once it commits when the database has no progress table. */
		const looked = new Map<string, QuietLook>();
		let forgetLooks = false;
		const page = await runWriteTransaction(async (tx): Promise<LegacyCyclePage> => {
			const persisted = await tableExists(tx, dialect, tSources);
			let state: MemorySweepState;
			if (persisted) {
				await tx.run(
					`INSERT INTO ${tSources} (source, watermark, backfilled_through) VALUES (?, ${dialect.nowSeconds}, 0)
						 ON CONFLICT (source) DO NOTHING`,
					LEGACY_SWEEP_STATE_SOURCES.cycle,
				);
				await tx.run(
					`UPDATE ${tSources} SET watermark = watermark WHERE source = ?`,
					LEGACY_SWEEP_STATE_SOURCES.cycle,
				);
				state = await readPersistedState(tx);
			} else {
				state = {
					...(memory.cycle ? { cycle: memory.cycle } : {}),
					...(memory.skipped === undefined ? {} : { skipped: memory.skipped }),
					...(memory.start === undefined ? {} : { start: memory.start }),
					...(memory.clean ? { clean: memory.clean } : {}),
				};
			}
			// A walk whose count of entries left in place is not recorded starts over, so losing that count can never
			// make a walk look as if it left none.
			const restart = state.cycle === undefined || state.skipped === undefined || state.start === undefined;
			const cycle = restart ? { startedAt: await dbNowSeconds(tx), cursor: 0 } : state.cycle!;
			const skippedBefore = restart ? 0 : state.skipped!;
			const walkStart = restart ? 0 : state.start!;

			const window = (await tableExists(tx, dialect, tEntries))
				? await tx.all<SqliteRow & { ro: number | string }>(
						`SELECT ${rowOrder} AS ro FROM ${tEntries} WHERE ${rowOrder} > ? ORDER BY ${rowOrder} ASC LIMIT ?`,
						cycle.cursor,
						pageSize,
					)
				: [];
			const windowEnd = window.length > 0 ? Number(window[window.length - 1]!.ro) : cycle.cursor;
			// The page ends early, after the old entry that fills this transaction's share, so that one transaction
			// replaces at most `maxEntries` old entries and holds the write lock briefly.
			let lastRowOrder = windowEnd;

			const sweepTx = makeTx(tx);
			let tombstonedEntries = 0;
			let skipped = 0;
			const touched = new Set<string>();
			const tombstonedSessions: string[] = [];
			if (window.length > 0) {
				const hasChunks = await columnExists(tx, dialect, tEntries, "chunks");
				const filter = legacyTypeSqlFilter(dialect, "entry_json");
				const rows = await tx.all<RawEntryRow & { ro: number | string }>(
					`SELECT ${rowOrder} AS ro, session_id, seq, entry_id, entry_json${hasChunks ? ", chunks" : ""} FROM ${tEntries}
						 WHERE ${rowOrder} > ? AND ${rowOrder} <= ? AND ${filter.sql}
						 ORDER BY ${rowOrder} ASC LIMIT ?`,
					cycle.cursor,
					windowEnd,
					...filter.params,
					maxEntries + 1,
				);
				if (rows.length > maxEntries) {
					rows.length = maxEntries;
					lastRowOrder = Number(rows[maxEntries - 1]!.ro);
				}
				const bySession = new Map<string, RawEntryRow[]>();
				for (const row of rows) {
					const list = bySession.get(row.session_id) ?? [];
					list.push(row);
					bySession.set(row.session_id, list);
				}
				const hasSessions = await tableExists(tx, dialect, tSessions);
				const hasSegments = await tableExists(tx, dialect, tForkSegments);
				const hasLineage = await tableExists(tx, dialect, tForkLineage);
				const hasRevision = hasSessions && (await columnExists(tx, dialect, tSessions, "revision"));
				/**
				 * What any write to the session, or to a fork that reads its entries, changes: the fork rows that tie them,
				 * and for each one its latest entry, its revision, and the modification time it records. A recorded time only
				 * tells that something may have changed; it never tells how long ago, since the machine that wrote it may keep
				 * another time than this one.
				 */
				const sessionState = async (sessionId: string) => {
					const segments = hasSegments
						? await tx.all<SqliteRow & { session_id: string }>(
								`SELECT * FROM ${tForkSegments} WHERE source_id = ? ORDER BY session_id, idx`,
								sessionId,
							)
						: [];
					const children = hasLineage
						? await tx.all<SqliteRow & { session_id: string }>(
								`SELECT * FROM ${tForkLineage} WHERE parent_id = ? ORDER BY session_id`,
								sessionId,
							)
						: [];
					const ids = [...new Set([sessionId, ...[...segments, ...children].map((row) => row.session_id)])];
					const sessions = new Map<
						string,
						{ seq: number | null; modifiedAt: string | null; revision: string | null }
					>();
					for (const id of ids) {
						const last = await tx.get<SqliteRow & { seq: number | string }>(
							`SELECT seq FROM ${tEntries} WHERE session_id = ? ORDER BY seq DESC LIMIT 1`,
							id,
						);
						const own = hasSessions
							? await tx.get<SqliteRow & { modified_at: string | null; revision?: string | null }>(
									`SELECT modified_at${hasRevision ? ", revision" : ""} FROM ${tSessions} WHERE id = ?`,
									id,
								)
							: undefined;
						sessions.set(id, {
							seq: last === undefined ? null : Number(last.seq),
							modifiedAt: own?.modified_at ?? null,
							revision: own?.revision ?? null,
						});
					}
					return { segments: JSON.stringify(segments), children: JSON.stringify(children), sessions };
				};
				type SessionState = Awaited<ReturnType<typeof sessionState>>;
				const markOfState = (state: SessionState): number =>
					markOf([
						state.segments,
						state.children,
						...[...state.sessions].map(([id, own]) => [id, own.seq, own.modifiedAt, own.revision]),
					]);
				const firstLooks = persisted
					? await readFirstLooks(tx, [...bySession.keys()])
					: (memory.quiet ?? new Map());
				memory.seen ??= new Map();
				let serverNow: number | undefined;
				for (const [sessionId, sessionRows] of bySession) {
					const legacy = await sweepTx.legacyRowsOf(sessionRows);
					if (legacy.length === 0) continue;
					// A session is quiet once a look at least the quiet window after its mark finds it unchanged. The mark is
					// replaced only when the session changes, never by a look of this or another process, and its time is the
					// server's clock on PostgreSQL, compared with that clock again, and this machine's on SQLite. On SQLite two
					// looks of this process, at least the look interval apart on its monotonic clock, must also find it
					// unchanged, so a step of the machine's clock can't clear a session used minutes ago.
					if (dialect.name === "postgres") serverNow ??= await dbNowSeconds(tx);
					const at = serverNow ?? Math.floor(nowMs / 1000);
					const state = await sessionState(sessionId);
					const mark = markOfState(state);
					const monoNow = performance.now();
					const seen = memory.seen.get(sessionId);
					if (seen === undefined || seen.mark !== mark) memory.seen.set(sessionId, { mark, monoMs: monoNow });
					const first = firstLooks.get(sessionId);
					let quiet = false;
					if (first === undefined || first.mark !== mark) {
						if (persisted) await upsertSource(tx, `${LEGACY_SWEEP_QUIET_PREFIX}${sessionId}`, at, mark);
						else looked.set(sessionId, { at, mark });
					} else {
						quiet =
							at - first.at >= quietWindowSeconds &&
							(dialect.name === "postgres" ||
								(seen !== undefined && seen.mark === mark && monoNow - seen.monoMs >= lookIntervalMs));
					}
					if (!quiet) {
						skipped += legacy.length;
						continue;
					}
					const { replaced, touchedIds } = await sweepTx.tombstoneEntries(sessionId, legacy);
					for (const id of touchedIds) touched.add(id);
					tombstonedEntries += replaced;
					if (replaced > 0) tombstonedSessions.push(sessionId);
					// An entry written in place of one read since is left for a later look.
					if (replaced < legacy.length) skipped += legacy.length - replaced;
					// The revisions this sweep wrote are no change by anyone else: the mark and this process's look follow them.
					for (const [id, revision] of sweepTx.writtenRevisions) {
						const own = state.sessions.get(id);
						if (own !== undefined) state.sessions.set(id, { ...own, revision });
					}
					const followed = markOfState(state);
					if (followed !== mark) {
						if (persisted)
							await upsertSource(tx, `${LEGACY_SWEEP_QUIET_PREFIX}${sessionId}`, first!.at, followed);
						else looked.set(sessionId, { at: first!.at, mark: followed });
						const look = memory.seen.get(sessionId);
						if (look !== undefined) memory.seen.set(sessionId, { mark: followed, monoMs: look.monoMs });
					}
				}
			}

			const skippedInCycle = skippedBefore + skipped;
			const scannedRows = window.filter((row) => Number(row.ro) <= lastRowOrder).length;
			const ended = lastRowOrder === windowEnd && window.length < pageSize;
			let clean = false;
			let next: MemorySweepState;
			let recordClean = false;
			if (ended) {
				clean = skippedInCycle === 0;
				// A walk that left nothing in place has no session it waits to see quiet.
				if (clean) {
					if (persisted)
						await tx.run(`DELETE FROM ${tSources} WHERE source LIKE ?`, `${LEGACY_SWEEP_QUIET_PREFIX}%`);
					else forgetLooks = true;
				}
				// Only a walk of the whole table proves no old entry was left when it began: on SQLite a new row can
				// take the order of a deleted newest row, behind where an earlier walk ended.
				recordClean = clean && walkStart === 0;
				const now = await dbNowSeconds(tx);
				// After a clean walk the next one reads only rows added since, which is cheap and finds sessions imported
				// later. While anything old is stored, a walk that read only new rows is followed by a whole one, so a
				// clean whole walk, and with it blob removal, keeps coming.
				let leftovers = false;
				if (clean && walkStart !== 0) {
					for (const table of leftoverTables) {
						if (await hasAnyRow(tx, dialect, table)) {
							leftovers = true;
							break;
						}
					}
				}
				const nextStart = clean && !leftovers ? lastRowOrder : 0;
				next = {
					cycle: { startedAt: now, cursor: nextStart },
					skipped: 0,
					start: nextStart,
					...(recordClean
						? { clean: { startedAt: cycle.startedAt, completedAt: now } }
						: state.clean
							? { clean: state.clean }
							: {}),
				};
			} else {
				next = {
					cycle: { startedAt: cycle.startedAt, cursor: lastRowOrder },
					skipped: skippedInCycle,
					start: walkStart,
					...(state.clean ? { clean: state.clean } : {}),
				};
			}
			if (persisted) {
				await upsertSource(tx, LEGACY_SWEEP_STATE_SOURCES.cycle, next.cycle!.startedAt, next.cycle!.cursor);
				await upsertSource(tx, LEGACY_SWEEP_STATE_SOURCES.skipped, next.cycle!.startedAt, next.skipped!);
				await upsertSource(tx, LEGACY_SWEEP_STATE_SOURCES.start, next.cycle!.startedAt, next.start!);
				if (recordClean) {
					await upsertSource(tx, LEGACY_SWEEP_STATE_SOURCES.clean, next.clean!.startedAt, next.clean!.completedAt);
				}
			} else {
				nextMemory = next;
			}
			return {
				scannedRows,
				tombstonedEntries,
				skippedEntries: skipped,
				tombstonedSessionIds: tombstonedSessions,
				touchedSessionIds: [...touched],
				cycleEnded: ended,
				clean,
			};
		});
		if (nextMemory) {
			memory.cycle = nextMemory.cycle;
			memory.skipped = nextMemory.skipped;
			memory.start = nextMemory.start;
			if (nextMemory.clean) memory.clean = nextMemory.clean;
			memory.quiet ??= new Map();
			for (const [sessionId, look] of looked) memory.quiet.set(sessionId, look);
			if (forgetLooks) memory.quiet.clear();
		}
		return page;
	};

	return {
		dialect: dialect.name,
		transaction: (fn) => runWriteTransaction((tx) => fn(makeTx(tx))),

		async readState(): Promise<LegacySweepState> {
			return database.transaction(async (tx) => {
				const persisted = await tableExists(tx, dialect, tSources);
				const state = persisted ? await readPersistedState(tx) : { ...memoryStateOf(database, prefix) };
				let leftovers = false;
				for (const table of leftoverTables) {
					if (await hasAnyRow(tx, dialect, table)) {
						leftovers = true;
						break;
					}
				}
				return {
					persisted,
					...(state.cycle ? { cycle: { ...state.cycle, skipped: state.skipped ?? 0 } } : {}),
					...(state.clean ? { clean: { ...state.clean } } : {}),
					leftovers,
				};
			});
		},

		async scanCyclePage({
			pageSize,
			quietWindowSeconds,
			nowMs,
			lookIntervalMs,
			maxEntries,
		}): Promise<LegacyCyclePage> {
			const memory = memoryStateOf(database, prefix);
			const turn = (memory.queue ?? Promise.resolve()).then(() =>
				scanPage(
					memory,
					pageSize,
					quietWindowSeconds,
					nowMs,
					lookIntervalMs,
					Math.max(1, maxEntries ?? LEGACY_ENTRIES_PER_TRANSACTION),
				),
			);
			memory.queue = turn.catch(() => {});
			return turn;
		},

		async deleteUnreferencedBlobs({ cutoffSeconds, limit }) {
			return runWriteTransaction(async (tx) => {
				if (limit <= 0 || !(await tableExists(tx, dialect, tBlobs))) return 0;
				const guards: string[] = [];
				for (const pinTable of pinTables) {
					if (await tableExists(tx, dialect, pinTable)) {
						guards.push(`NOT EXISTS (SELECT 1 FROM ${pinTable} r WHERE r.hash = ${tBlobs}.hash)`);
					}
				}
				const guardSql = guards.map((guard) => ` AND ${guard}`).join("");
				await tx.run(
					`UPDATE ${tBlobs} SET created_at = ${dialect.nowSeconds} WHERE hash IN (
						SELECT hash FROM ${tBlobs} WHERE created_at <= 0 LIMIT ?
					)`,
					limit,
				);
				const candidates = await tx.all<SqliteRow & { hash: string }>(
					`SELECT hash FROM ${tBlobs}
					 WHERE created_at > 0 AND created_at <= ?${guardSql}
					 ORDER BY created_at ASC, hash ASC LIMIT ?`,
					cutoffSeconds,
					limit,
				);
				if (candidates.length === 0) return 0;
				const hasChunks = await tableExists(tx, dialect, tBlobChunks);
				let deleted = 0;
				for (const { hash } of candidates) {
					const res = await tx.run(
						`DELETE FROM ${tBlobs} WHERE hash = ? AND created_at > 0 AND created_at <= ?${guardSql}`,
						hash,
						cutoffSeconds,
					);
					if (Number(res.changes ?? 0) === 0) continue;
					deleted += 1;
					if (hasChunks) {
						await tx.run(`DELETE FROM ${tBlobChunks} WHERE hash = ?`, hash);
					}
				}
				return deleted;
			});
		},

		async clearLeftoversWhenNoOldEntries() {
			return runWriteTransaction(async (tx) => {
				// Index rows whose entry is gone or is no longer an old snapshot entry name nothing; a clean walk has run,
				// so they are leftovers, and keeping them would pin blobs forever.
				const hasEntries = await tableExists(tx, dialect, tEntries);
				const filter = legacyTypeSqlFilter(dialect, "e.entry_json");
				for (const table of indexTables) {
					if (!(await tableExists(tx, dialect, table))) continue;
					await tx.run(
						`DELETE FROM ${table} WHERE (session_id, seq) IN (
							SELECT r.session_id, r.seq FROM ${table} r
							WHERE ${
								hasEntries
									? `NOT EXISTS (SELECT 1 FROM ${tEntries} e WHERE e.session_id = r.session_id AND e.seq = r.seq AND ${filter.sql})`
									: "true"
							}
							LIMIT ?
						)`,
						...(hasEntries ? filter.params : []),
						ORPHAN_INDEX_ROWS_PER_PASS,
					);
				}
				for (const table of indexTables) {
					if (await hasAnyRow(tx, dialect, table)) return false;
				}
				for (const table of [tRunRefs, tRunState, tCarriedRefs]) {
					if (await tableExists(tx, dialect, table)) {
						await tx.run(`DELETE FROM ${table}`);
					}
				}
				if ((await tableExists(tx, dialect, tBlobChunks)) && !(await hasAnyRow(tx, dialect, tBlobs))) {
					await tx.run(`DELETE FROM ${tBlobChunks}`);
				}
				if (await tableExists(tx, dialect, tSources)) {
					const keepEntriesSource = await hasAnyRow(tx, dialect, tSessionLinks);
					await tx.run(
						`DELETE FROM ${tSources} WHERE source NOT LIKE ?${keepEntriesSource ? " AND source <> 'session-entries'" : ""}`,
						`${LEGACY_SWEEP_STATE_PREFIX}%`,
					);
				}
				return true;
			});
		},

		async tryAcquireCollectionLease(ownerId, ttlSeconds) {
			return runWriteTransaction(async (tx) => {
				if (!(await tableExists(tx, dialect, tCollection))) return true;
				await tx.run(`INSERT INTO ${tCollection} (id) VALUES (1) ON CONFLICT DO NOTHING`);
				const res = await tx.run(
					`UPDATE ${tCollection} SET claimed_at = ${dialect.nowSeconds}, holder = ?, finished_at = NULL
					 WHERE id = 1 AND (claimed_at IS NULL OR finished_at IS NOT NULL OR claimed_at < ${dialect.nowSeconds} - ?)`,
					ownerId,
					ttlSeconds,
				);
				return Number(res.changes ?? 0) > 0;
			});
		},

		async releaseCollectionLease(ownerId) {
			await runWriteTransaction(async (tx) => {
				if (!(await tableExists(tx, dialect, tCollection))) return;
				await tx.run(
					`UPDATE ${tCollection} SET claimed_at = NULL, holder = NULL, finished_at = ${dialect.nowSeconds} WHERE id = 1 AND holder = ?`,
					ownerId,
				);
			});
		},
	};
}
