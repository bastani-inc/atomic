import type { SessionEntry } from "../../session-manager-types.ts";
import { sessionOpenMarkerRuns } from "../../session-open-markers.js";
import type { SqliteDatabase, SqliteExecutor, SqliteRow } from "../database.js";
import { dialectOf, type StorageDialect } from "../dialect.js";
import { renderStorageIdentifiers } from "../prefix.js";
import type { StorageCleanupContext, StorageCleanupStep, StorageCleanupStepResult } from "../storage-cleanup.js";
import { sessionForkTables } from "./fork-schema.js";
import { SESSION_SEARCH_TABLES, SqlSessionSearchIndex } from "./session-search-index.js";
import { SESSION_PRESENCE_TABLES, SESSION_TABLES, storedEntry } from "./sql-session-store.js";
import { TRIM_MIN_CHARS, trimToolResultEntry } from "./tool-output-trim.js";

const DAY_MS = 24 * 60 * 60_000;
/** The most entries one transaction trims: a session with more is trimmed in several, each checked anew. */
const TRIM_BATCH_ENTRIES = 32;
/** The most bytes of stored entries one transaction reads, so it holds the store's write lock briefly. */
const TRIM_BATCH_BYTES = 16 * 1024 * 1024;

type Tables = ReturnType<typeof tablesOf>;
/**
 * The entries a dry run counted, by session: each session's seqs, and the session's revision when they were counted,
 * which every write of the session changes.
 */
export type TrimSelection = Map<string, { revision: string; readonly seqs: Set<number> }>;
type StoredEntry = ReturnType<typeof storedEntry>;

/**
 * Where the step works: the store's tables, its SQL dialect, whether it has fork and open-marker tables, and its history
 * search index, if it has one.
 */
interface TrimPlace {
	readonly tables: Tables;
	readonly dialect: StorageDialect;
	/**
	 * The revision each session should hold for a confirmed trim to go on in it: the preview's, then each one this trim
	 * wrote, also when it trimmed a session whose entries the session's fork reads. Empty without a preview.
	 */
	readonly expected: Map<string, string>;
	/** The table of the history search index's coverage: the index exists once it does. */
	readonly searchState: string;
	readonly prefix: string;
	/** The index, opened once its tables exist: see `searchIndexOf`. */
	searchIndex: SqlSessionSearchIndex | undefined;
}

/** A new session revision: 32 random hex digits, the form every write of a session gives it. */
function newRevision(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function tablesOf(prefix: string) {
	return {
		...renderStorageIdentifiers("sessions", SESSION_TABLES, prefix),
		...renderStorageIdentifiers("sessions", SESSION_PRESENCE_TABLES, prefix),
		...sessionForkTables(prefix),
	};
}

/** A stored entry that may be a tool result to trim: inline (`chunks` 0) or in chunks. */
type CandidateRow = SqliteRow & { seq: number | bigint; chunks: number | bigint; bytes: number | bigint };

/** What trimming does, or would do, to one session. */
interface SessionTrim {
	readonly results: number;
	readonly bytesFreed: number;
	readonly inUse: boolean;
}

/**
 * The `atomic storage cleanup --trim-tool-output <days>` step: shortens the text of each tool result older than
 * `olderThanDays` days to its first and last part (`trimToolResultEntry`), in place, in every session of the store's
 * that no running session can read. A session counts as in use while it, or any fork that reads its entries, has an
 * open marker whose process runs; each transaction checks that, then trims, so no session that opens meanwhile sees an
 * entry change. A transaction trims a bounded batch of one session's entries: a cleanup stopped at any point leaves
 * every entry whole or trimmed. The transaction that trims a session's entries also drops the session's history search
 * index, which the catch-up builds again from what the session now holds. SQLite stores only.
 *
 * With `only`, it trims no entry outside it: the entries a dry run counted, by session, so that a trim someone agreed
 * to after a preview never reaches further than that preview. A dry run adds the entries it counts to `counted`.
 */
export function toolOutputTrimStep(
	olderThanDays: number,
	options: { readonly now?: number; readonly only?: TrimSelection; readonly counted?: TrimSelection } = {},
): StorageCleanupStep {
	const cutoffMs = (options.now ?? Date.now()) - olderThanDays * DAY_MS;
	const cutoff = new Date(cutoffMs).toISOString();
	const totals = async (context: StorageCleanupContext, write: boolean): Promise<StorageCleanupStepResult> => {
		const { database } = context;
		const tables = tablesOf(context.prefix);
		const searchTables = renderStorageIdentifiers("sessions", SESSION_SEARCH_TABLES, context.prefix);
		const place: TrimPlace = {
			tables,
			dialect: dialectOf(database),
			expected: new Map(
				[...(options.only ?? new Map<string, { revision: string }>())].map(([id, { revision }]) => [id, revision]),
			),
			searchState: searchTables.state,
			prefix: context.prefix,
			searchIndex: undefined,
		};
		// A session made after the cutoff holds no entry older than it.
		const sessions = await database.all<SqliteRow & { id: string }>(
			`SELECT id FROM ${tables.sessions} WHERE created_at < ? ORDER BY id`,
			cutoff,
		);
		let results = 0;
		let bytesFreed = 0;
		let trimmedSessions = 0;
		let inUse = 0;
		for (const { id } of sessions) {
			const only = options.only?.get(id);
			if (options.only !== undefined && only === undefined) continue;
			let counted: { revision: string; readonly seqs: Set<number> } | undefined;
			if (!write && options.counted !== undefined) {
				counted = { revision: "", seqs: new Set() };
				options.counted.set(id, counted);
			}
			const trim = await trimSession(database, place, id, cutoffMs, write, only, counted);
			if (counted?.seqs.size === 0) options.counted?.delete(id);
			if (trim.inUse) inUse++;
			if (trim.results === 0) continue;
			results += trim.results;
			bytesFreed += trim.bytesFreed;
			trimmedSessions++;
		}
		return { count: results, bytes: bytesFreed, sessions: trimmedSessions, inUse };
	};
	return {
		label: `tool results older than ${olderThanDays} ${olderThanDays === 1 ? "day" : "days"}`,
		key: "trimmedToolOutput",
		plan: (context) => totals(context, false),
		run: (context) => totals(context, true),
	};
}

/** Whether `table` exists, read on `executor`, a database or one of its transactions. */
async function tableExists(executor: SqliteExecutor, table: string): Promise<boolean> {
	const probe = dialectOf(executor as SqliteDatabase).tableExists(table);
	return (await executor.get(probe.sql, ...probe.params)) !== undefined;
}

/**
 * Whether session `sessionId`, or a fork that reads its entries, is open in a process that runs. A store without the
 * table of open sessions can't tell, so every session in it counts as in use.
 */
async function readInUse(tx: SqliteExecutor, place: TrimPlace, sessionId: string): Promise<boolean> {
	const { tables } = place;
	// Read in the transaction: a store's open can add these tables, and a fork, at any time.
	if (!(await tableExists(tx, tables.open))) return true;
	const forks = await tableExists(tx, tables.forkSegments);
	const readers = forks
		? `SELECT ? AS id UNION SELECT session_id FROM ${tables.forkSegments} WHERE source_id = ?`
		: "SELECT ? AS id";
	const now = place.dialect.nowMs;
	const markers = await tx.all<SqliteRow & { token: string; pid: number; host: string; age_ms: number }>(
		`SELECT token, pid, host, ${now} - heartbeat_at AS age_ms FROM ${tables.open} WHERE session_id IN (${readers})`,
		...(forks ? [sessionId, sessionId] : [sessionId]),
	);
	for (const marker of markers) {
		if (
			await sessionOpenMarkerRuns({
				token: marker.token,
				pid: Number(marker.pid),
				host: marker.host,
				ageMs: Number(marker.age_ms),
			})
		)
			return true;
	}
	return false;
}

/**
 * Trims, or with `write` unset only counts, the tool results of session `sessionId` older than `cutoffMs`, a batch per
 * transaction. A batch whose check finds the session in use trims nothing more of it.
 */
async function trimSession(
	database: SqliteDatabase,
	place: TrimPlace,
	sessionId: string,
	cutoffMs: number,
	write: boolean,
	only: { readonly revision: string; readonly seqs: ReadonlySet<number> } | undefined,
	counted: { revision: string; readonly seqs: Set<number> } | undefined,
): Promise<SessionTrim> {
	if (!write) {
		// A preview reads the session in one snapshot, so what it counts belongs to one revision of it.
		const done = await database.transaction(
			async (tx) => {
				if (await readInUse(tx, place, sessionId)) return undefined;
				let afterSeq = 0;
				let results = 0;
				let bytesFreed = 0;
				for (;;) {
					const batch = await trimBatch(tx, place, sessionId, afterSeq, cutoffMs, false, undefined, counted);
					results += batch.results;
					bytesFreed += batch.bytesFreed;
					if (batch.throughSeq === undefined) return { results, bytesFreed };
					afterSeq = batch.throughSeq;
				}
			},
			{ readOnly: true },
		);
		return done === undefined ? { results: 0, bytesFreed: 0, inUse: true } : { ...done, inUse: false };
	}
	let afterSeq = 0;
	let results = 0;
	let bytesFreed = 0;
	for (;;) {
		await openSearchIndexIfMade(database, place);
		const done = await database.transaction(async (tx) => {
			if (await readInUse(tx, place, sessionId)) return "in use" as const;
			// An index made since the check above needs opening first: this batch waits for it.
			if (place.searchIndex === undefined && (await tableExists(tx, place.searchState))) return "index" as const;
			return await trimBatch(tx, place, sessionId, afterSeq, cutoffMs, true, only, undefined);
		});
		if (done === "in use") return { results, bytesFreed, inUse: true };
		if (done === "index") continue;
		results += done.results;
		bytesFreed += done.bytesFreed;
		if (done.throughSeq === undefined) return { results, bytesFreed, inUse: false };
		afterSeq = done.throughSeq;
	}
}

/**
 * Opens the store's history search index, if it has one now and the step hasn't opened it yet. An index that exists but
 * can't be opened stops the trim: trimming without dropping it would leave it wrong.
 */
async function openSearchIndexIfMade(database: SqliteDatabase, place: TrimPlace): Promise<void> {
	if (place.searchIndex !== undefined || !(await tableExists(database, place.searchState))) return;
	place.searchIndex = await SqlSessionSearchIndex.open(database, place.tables, place.prefix);
	if (place.searchIndex === undefined)
		throw new Error("This store's history search index can't be opened, so nothing more was trimmed.");
}

/** The bytes `stored` takes in the entries and entry chunks tables. */
function storedBytes(stored: StoredEntry): number {
	if (stored.chunks.length === 0) return Buffer.byteLength(stored.json, "utf8");
	return stored.chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
}

/**
 * One batch of session `sessionId`'s entries after `afterSeq`: each tool result older than `cutoffMs` trimmed, or with
 * `write` unset counted. `throughSeq` is the last entry the batch looked at, undefined once no entry is left.
 */
async function trimBatch(
	tx: SqliteExecutor,
	place: TrimPlace,
	sessionId: string,
	afterSeq: number,
	cutoffMs: number,
	write: boolean,
	only: { readonly revision: string; readonly seqs: ReadonlySet<number> } | undefined,
	counted: { revision: string; readonly seqs: Set<number> } | undefined,
): Promise<{
	readonly results: number;
	readonly bytesFreed: number;
	readonly throughSeq?: number;
	readonly revision?: string;
}> {
	const { tables, dialect } = place;
	// A trim someone agreed to after a preview reaches only a session that hasn't changed since but by this trim: a
	// rewrite may have put other entries at the seqs the preview counted.
	const revision = (
		await tx.get<SqliteRow & { revision: string }>(`SELECT revision FROM ${tables.sessions} WHERE id = ?`, sessionId)
	)?.revision;
	if (revision === undefined || (only !== undefined && revision !== place.expected.get(sessionId)))
		return { results: 0, bytesFreed: 0 };
	if (counted !== undefined) counted.revision = revision;
	// An inline entry that can't hold a text long enough to trim, or isn't a tool result, is never read: its UTF-8 bytes
	// are at least its UTF-16 code units. A message stored in chunks is read whole, since only its JSON says its role.
	const rows = await tx.all<CandidateRow>(
		`SELECT seq, chunks, CASE WHEN chunks = 0 THEN length(CAST(entry_json AS BLOB)) ELSE
				(SELECT sum(length(data)) FROM ${tables.entryChunks} c WHERE c.session_id = e.session_id AND c.seq = e.seq) END AS bytes
			FROM ${tables.entries} e
			WHERE session_id = ? AND seq > ? AND ${dialect.jsonText("entry_json", "type")} = 'message' AND (
				(chunks = 0 AND length(CAST(entry_json AS BLOB)) > ? AND ${dialect.jsonText("entry_json", "message", "role")} = 'toolResult')
				OR chunks > 0)
			ORDER BY seq LIMIT ?`,
		sessionId,
		afterSeq,
		TRIM_MIN_CHARS,
		TRIM_BATCH_ENTRIES,
	);
	let results = 0;
	let bytesFreed = 0;
	let read = 0;
	let throughSeq: number | undefined;
	let full = rows.length === TRIM_BATCH_ENTRIES;
	for (const row of rows) {
		const bytes = Number(row.bytes);
		if (read > 0 && read + bytes > TRIM_BATCH_BYTES) {
			full = true;
			break;
		}
		read += bytes;
		const seq = Number(row.seq);
		throughSeq = seq;
		if (only !== undefined && !only.seqs.has(seq)) continue;
		const entry = await readEntry(tx, tables, sessionId, seq, Number(row.chunks));
		if (!(Date.parse(entry.timestamp) < cutoffMs)) continue;
		const trimmed = trimToolResultEntry(entry);
		if (trimmed === undefined) continue;
		const stored = storedEntry(trimmed, JSON.stringify(trimmed));
		results++;
		bytesFreed += bytes - storedBytes(stored);
		counted?.seqs.add(seq);
		if (write) await writeEntry(tx, tables, sessionId, seq, stored);
	}
	if (!write || results === 0)
		return { results, bytesFreed, ...(full && throughSeq !== undefined ? { throughSeq } : {}) };
	// The trimmed text is new text. The session, and every fork that reads its entries, gets a new revision, as any
	// write gives it: an indexer that read their entries before this trim names the old revision when it writes, and is
	// refused. Their history search index goes too, in the same transaction, so searches read them until the catch-up
	// indexes them again, and find what they now hold.
	const readers = (await tableExists(tx, tables.forkSegments))
		? await tx.all<SqliteRow & { session_id: string }>(
				`SELECT DISTINCT session_id FROM ${tables.forkSegments} WHERE source_id = ? AND session_id <> ?`,
				sessionId,
				sessionId,
			)
		: [];
	const written = newRevision();
	for (const id of [sessionId, ...readers.map((row) => row.session_id)]) {
		await place.searchIndex?.forget(tx, id);
		const next = id === sessionId ? written : newRevision();
		const before = (
			await tx.get<SqliteRow & { revision: string }>(`SELECT revision FROM ${tables.sessions} WHERE id = ?`, id)
		)?.revision;
		await tx.run(`UPDATE ${tables.sessions} SET revision = ? WHERE id = ?`, next, id);
		// A session this trim expected to find as it was: it still is, but for this write.
		if (before !== undefined && place.expected.get(id) === before) place.expected.set(id, next);
	}
	return {
		results,
		bytesFreed,
		revision: written,
		...(full && throughSeq !== undefined ? { throughSeq } : {}),
	};
}

/** Session `sessionId`'s entry `seq`, from its row or, with `chunks`, from its chunks. */
async function readEntry(
	tx: SqliteExecutor,
	tables: Tables,
	sessionId: string,
	seq: number,
	chunks: number,
): Promise<SessionEntry> {
	if (chunks === 0) {
		const row = await tx.get<SqliteRow & { entry_json: string }>(
			`SELECT entry_json FROM ${tables.entries} WHERE session_id = ? AND seq = ?`,
			sessionId,
			seq,
		);
		return JSON.parse(row!.entry_json) as SessionEntry;
	}
	const parts = await tx.all<SqliteRow & { data: Uint8Array }>(
		`SELECT data FROM ${tables.entryChunks} WHERE session_id = ? AND seq = ? ORDER BY idx`,
		sessionId,
		seq,
	);
	return JSON.parse(Buffer.concat(parts.map((part) => part.data)).toString("utf8")) as SessionEntry;
}

/** Replaces session `sessionId`'s entry `seq` with `stored`: its row's JSON, and its chunks if it has any. */
async function writeEntry(
	tx: SqliteExecutor,
	tables: Tables,
	sessionId: string,
	seq: number,
	stored: StoredEntry,
): Promise<void> {
	await tx.run(
		`UPDATE ${tables.entries} SET entry_json = ?, chunks = ? WHERE session_id = ? AND seq = ?`,
		stored.json,
		stored.chunks.length,
		sessionId,
		seq,
	);
	await tx.run(`DELETE FROM ${tables.entryChunks} WHERE session_id = ? AND seq = ?`, sessionId, seq);
	for (const [index, data] of stored.chunks.entries()) {
		await tx.run(
			`INSERT INTO ${tables.entryChunks} (session_id, seq, idx, data) VALUES (?, ?, ?, ?)`,
			sessionId,
			seq,
			index,
			data,
		);
	}
}
