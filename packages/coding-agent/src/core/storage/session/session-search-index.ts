import { storageSchemaCurrent, transactionFinisher } from "../added-exports.js";
import type {
	SqliteDatabase,
	SqliteExecutor,
	SqliteRow,
	SqliteStatement,
	SqliteTransactionOptions,
	SqliteValue,
} from "../database.js";
import { dialectOf, type StorageDialect, type StorageTrigger } from "../dialect.js";
import {
	StorageOutcomeUnknownError,
	StoragePayloadTooLargeError,
	StorageRollbackError,
	StorageTransactionClosedError,
	StorageUnavailableError,
	StorageWriterQueueUnusableError,
	StoreClosedError,
} from "../errors.js";
import * as migrations from "../migrations.js";
import { applyStorageMigrations, ensureStorageSchema, withShortSchemaLockWaits } from "../migrations.js";
import { renderStorageIdentifiers, storageMigrationTable } from "../prefix.js";
import { schemaCatalogOf } from "../schema-catalog.js";
import { queueSqliteSchemaSetup } from "../sqlite-open-batch.js";
import { type RunSequence, sequenceRunner } from "../statement-sequence.js";
import type {
	SessionIndexingRequest,
	SessionSearchBacklogItem,
	SessionSearchBacklogPage,
	SessionSearchBacklogQuery,
	SessionSearchCoverage,
	SessionSearchExtendOptions,
	SessionSearchIndex,
	SessionSearchIndexSummary,
	SessionSearchText,
	SessionSearchWriteWatcher,
} from "./types.js";
import { yieldTurn } from "./yield-turn.js";

/**
 * `ensureStorageSchemaOnce` of `migrations.ts`, which the copies earlier releases loaded lack: taken from the module
 * namespace, so this module links against them too. Without it the tuning runs in a transaction of its own, as before.
 */
const setupOnce: Partial<Pick<typeof migrations, "ensureStorageSchemaOnce">> = migrations;

export { yieldTurn };

export const SESSION_SEARCH_DOMAIN = "session-search";
/** The lease table names a request to index a session next with this prefix and the session's id. */
const INDEXING_REQUEST_PREFIX = "next:";
const indexingRequestName = (sessionId: string): string => `${INDEXING_REQUEST_PREFIX}${sessionId}`;
export const SESSION_SEARCH_TABLES = Object.freeze({
	state: "search_state",
	fts: "search_fts",
	entries: "search_entries",
	trigrams: "search_trgm",
	entriesForget: "entries_search_forget",
	lease: "search_lease",
});

/**
 * The ledger step, `schema:session-search-tuning`, that gives an existing PostgreSQL trigram index the pending-list
 * limit below and its entries table the autovacuum settings below.
 */
export const SESSION_SEARCH_TUNING_DOMAIN = "session-search-tuning";
const SESSION_SEARCH_TUNING_REVISION = 2;
/**
 * The PostgreSQL trigram index's `gin_pending_list_limit`, in kB: 64 MB rather than the server's default 4 MB. An insert
 * that finds the pending list over this limit merges the whole list into the index itself, inside its transaction and
 * the session's lock; the background merge (`SEARCH_PENDING_MERGE_CHARS`) and autovacuum keep the list far below it.
 */
export const SEARCH_PENDING_LIST_LIMIT_KB = 65_536;
/**
 * The characters of search text one search index writes on PostgreSQL between background merges of the trigram
 * index's pending list (`gin_clean_pending_list`): about 1 MB of pending list for text with many distinct trigrams.
 * A merge empties the list of every writer's text, so with many processes writing, the list holds about this much
 * text between merges whatever their number.
 */
export const SEARCH_PENDING_MERGE_CHARS = 131_072;
/**
 * Autovacuum of the search entries table after this many inserted rows, whatever the table's size: a vacuum merges the
 * pending list too, for a role that does not own the index and so cannot merge it itself. A row holds up to
 * `SEARCH_PART_CHARS + SEARCH_PART_OVERLAP` characters.
 */
const SEARCH_AUTOVACUUM_INSERT_ROWS = 1_000;
const SEARCH_ENTRIES_AUTOVACUUM = `autovacuum_vacuum_insert_threshold = ${SEARCH_AUTOVACUUM_INSERT_ROWS}, autovacuum_vacuum_insert_scale_factor = 0`;

export const SEARCH_PART_CHARS = 4_096;
export const SEARCH_PART_OVERLAP = 512;
export const MAX_INDEXED_ENTRY_CHARS = 8 * 1024 * 1024;
/**
 * An entry whose text is longer than this many characters (UTF-16 code units) is indexed in parts of
 * {@link LARGE_PART_CHARS}, not of {@link SEARCH_PART_CHARS}: a long tool output repeats most of its three-character
 * sequences, which each small part would hold again, so the index holds them once per large part instead.
 */
export const LARGE_ENTRY_CHARS = 64 * 1024;
/** The characters (UTF-16 code units) of one part of an entry longer than {@link LARGE_ENTRY_CHARS}. */
export const LARGE_PART_CHARS = 256 * 1024;
/** The most sessions one page of {@link SqlSessionSearchIndex.backlog} reads. */
export const SEARCH_BACKLOG_PAGE = 2_048;

type SearchTables = Readonly<Record<keyof typeof SESSION_SEARCH_TABLES, string>>;
interface SessionTables {
	readonly sessions: string;
	readonly entries: string;
}

const PART_BITS = 14;
const PART_SPACE = 1 << PART_BITS;
const PART_MASK = PART_SPACE - 1;
const MAX_PARTS = PART_SPACE - 4;
const SEQ_SPACE = 67_108_864;
const SEQ_MASK = SEQ_SPACE - 1;
const MAX_SID = 8_388_607;
const MAX_LITERALS_PER_SET = 8;
const MAX_TERMS_PER_SET = 24;
const MAX_QUERY_SHAPE_CAUSE_DEPTH = 8;
const SQLITE_ERROR_CODE = 1;
const SQLITE_QUERY_SHAPE_MESSAGE =
	/\b(?:VIEWs and\/or subqueries nested too deep|Expression tree is too large|too many terms in (?:compound SELECT|ORDER BY|GROUP BY)|too many SQL variables|too many columns|parser stack overflow)\b|\bfts5:/i;
const POSTGRES_QUERY_SHAPE_CODES = new Set(["54000", "54001", "54011", "54023"]);

/**
 * Whether `error`, or a cause of it, is a deterministic SQL query-shape or complexity rejection from a search
 * prefilter (such as SQLite nesting/expression/FTS5 limits or PostgreSQL program-limit codes), rather than a
 * storage outage, rollback failure, closed store, lock, corruption, or cancellation.
 */
export function isSearchQueryShapeError(error: unknown): boolean {
	let current: unknown = error;
	for (
		let depth = 0;
		depth < MAX_QUERY_SHAPE_CAUSE_DEPTH && typeof current === "object" && current !== null;
		depth++
	) {
		// Terminal transaction/store failures must always propagate even if the underlying statement failed on query shape.
		if (
			current instanceof StorageRollbackError ||
			current instanceof StoreClosedError ||
			current instanceof StorageTransactionClosedError ||
			current instanceof StorageWriterQueueUnusableError ||
			current instanceof StorageOutcomeUnknownError
		)
			return false;
		if (current instanceof StoragePayloadTooLargeError) return true;
		const { code, errcode, message, cause } = current as {
			readonly code?: unknown;
			readonly errcode?: unknown;
			readonly message?: unknown;
			readonly cause?: unknown;
		};
		if (typeof code === "string" && POSTGRES_QUERY_SHAPE_CODES.has(code)) return true;
		if (current instanceof StorageUnavailableError) {
			// Match only the driver detail after `Storage unavailable: <adapter> at <location>: `, never the location path.
			const prefix = `Storage unavailable: ${current.adapter} at ${current.location}: `;
			if (typeof message === "string" && message.startsWith(prefix)) {
				const detail = message.slice(prefix.length);
				if (SQLITE_QUERY_SHAPE_MESSAGE.test(detail) && /\(SQLite code 1\)$/.test(detail)) return true;
			}
		} else if (typeof message === "string" && SQLITE_QUERY_SHAPE_MESSAGE.test(message)) {
			if (typeof errcode === "number" && (errcode & 0xff) === SQLITE_ERROR_CODE) return true;
			if (code === "SQLITE_ERROR" && typeof errcode !== "number") return true;
		}
		current = cause;
	}
	return false;
}
const INSERT_ROWS_PER_STATEMENT = 32;
const MAX_LITERAL_CHARS = 200;
/**
 * The characters of search text one index write transaction aims to add: a transaction takes documents while they fit
 * in this, and always at least one, so a single part of a long entry, with its 512-character overlap, can bring it to
 * 262,656. Searches no longer write the index, so the writers are the indexing of written sessions and the catch-up,
 * which make fewer and larger writes.
 */
const BATCH_CHARS = 262_144;
const CANDIDATE_ROWS = 256;
const SEQ_WINDOW = 4_096;
const MERGE_PAGES = 8;
const MERGE_STEPS_PER_WRITE = 8;
/** The characters of search text a write adds for each {@link MERGE_STEPS_PER_WRITE} merge steps it owes. */
const MERGE_CHARS = 12_288;
/**
 * The most merge steps one transaction runs: a write that owes more runs the rest in transactions of their own after
 * it commits, which bounds the merge work any one transaction does.
 */
const MERGE_STEPS_PER_TRANSACTION = 16;

/** The merge steps a write of `chars` characters owes: as many for each {@link MERGE_CHARS} as before. */
function mergeStepsFor(chars: number): number {
	return MERGE_STEPS_PER_WRITE * Math.max(1, Math.ceil(chars / MERGE_CHARS));
}
const MAX_MERGE_BACKLOG_WRITES = 16;

interface SearchDoc {
	readonly seq: number;
	readonly part: number;
	readonly text: string;
}

/**
 * Whether a write may start session's index, which has none, under `options`: with the session's revision, which every
 * write of the session changes, only while it is still that revision. A generation without a revision isn't taken: the
 * generation may be one a rewrite of the session already forgot, which another indexer read before the rewrite, and
 * the text written under it would then be the text from before the rewrite. Without either, the write starts the
 * index under a generation of its own.
 */
function startsIndex(
	sessionRevision: string | null | undefined,
	options: SessionSearchExtendOptions | undefined,
): boolean {
	if (options?.revision !== undefined) return sessionRevision === options.revision;
	return options?.generation === undefined;
}

function newGeneration(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return `g:${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function withCoverageMeta(
	base: { readonly indexedSeq: number; readonly lastSeq: number },
	generation: string,
	revision: string,
): SessionSearchCoverage {
	const target: SessionSearchCoverage = { indexedSeq: base.indexedSeq, lastSeq: base.lastSeq };
	Object.defineProperties(target, {
		generation: { value: generation, enumerable: false },
		revision: { value: revision, enumerable: false },
	});
	return target;
}

function parseWholeSeqs(raw: string | null | undefined): number[] {
	if (!raw) return [];
	return raw
		.split(",")
		.map((part) => Number.parseInt(part, 10))
		.filter((seq) => Number.isInteger(seq) && seq >= 1);
}

function mergeWholeSeqs(existing: string | null | undefined, added: readonly number[]): string {
	if (added.length === 0) return existing ?? "";
	const merged = new Set<number>(parseWholeSeqs(existing));
	for (const seq of added) if (seq >= 1) merged.add(seq);
	return [...merged].sort((a, b) => a - b).join(",");
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

export function splitSearchTextParts(text: string): string[] {
	if (text.length <= SEARCH_PART_CHARS + SEARCH_PART_OVERLAP) return [text];
	const step = SEARCH_PART_CHARS;
	const parts: string[] = [];
	for (let start = 0; ; ) {
		let end = Math.min(text.length, start + step + SEARCH_PART_OVERLAP);
		if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end--;
		parts.push(text.slice(start, end));
		if (end >= text.length) return parts;
		start += step;
		if (isHighSurrogate(text.charCodeAt(start - 1))) start--;
	}
}

function prepareDocs(texts: readonly SessionSearchText[]): {
	readonly docs: SearchDoc[];
	readonly oversizedSeqs: number[];
} {
	const docs: SearchDoc[] = [];
	const oversizedSeqs: number[] = [];
	for (const { seq, text, parts, oversized, wholeParts } of texts) {
		if (oversized === true || (text !== undefined && text.length > MAX_INDEXED_ENTRY_CHARS)) {
			oversizedSeqs.push(seq);
			continue;
		}
		const slices =
			parts !== undefined
				? wholeParts === true
					? parts.filter((part) => part.length > 0)
					: parts.flatMap(splitSearchTextParts)
				: text === undefined || text.length === 0
					? []
					: splitSearchTextParts(text);
		if (slices.length > MAX_PARTS) {
			oversizedSeqs.push(seq);
			continue;
		}
		for (const [index, slice] of slices.entries()) {
			docs.push({ seq, part: index, text: slice });
		}
	}
	return { docs, oversizedSeqs };
}

type CoverageRow = SqliteRow & {
	last_seq: number | bigint;
	session_revision: string;
	sid: number | bigint | null;
	format: number | bigint | null;
	indexed_seq: number | bigint | null;
	generation: string | null;
	whole_seqs: string | null;
};

interface TrigramEngine {
	create(
		tx: SqliteExecutor,
		dialect: StorageDialect,
		tables: SearchTables,
		sessionTables: SessionTables,
	): Promise<void>;
	forgetInTrigger(tables: SearchTables): string;
	ready(database: SqliteDatabase, dialect: StorageDialect, tables: SearchTables): Promise<boolean>;
	prepareWrites(
		tx: SqliteExecutor,
		dialect: StorageDialect,
		tables: SearchTables,
		sessionTables: SessionTables,
	): Promise<void>;
	merge(tx: SqliteExecutor, tables: SearchTables, steps: number, signal?: AbortSignal): Promise<boolean>;
	insert(
		tx: SqliteExecutor,
		tables: SearchTables,
		sid: number,
		docs: readonly SearchDoc[],
		signal?: AbortSignal,
	): Promise<void>;
	/**
	 * `merge` of `steps` steps then `insert`, as one sequence, for a transaction that runs sequences (#6082): whether
	 * every merge step found work. Absent where the engine has no merge steps.
	 */
	writeSequence?(
		runSequence: RunSequence,
		tables: SearchTables,
		sid: number,
		docs: readonly SearchDoc[],
		steps: number,
		signal?: AbortSignal,
	): Promise<boolean>;
	/**
	 * The statement that removes session `sessionId`'s indexed text, run while its state row still names its `sid`: one
	 * statement, so a pipelined transaction sends it with the state row's delete.
	 */
	forgetStatement(tables: SearchTables, sessionId: string): SqliteStatement;
	/**
	 * Sets the index's tuning on a database this role owns the index of, once, recorded in `ledger`. Absent where
	 * there is none.
	 */
	tune?(database: SqliteDatabase, dialect: StorageDialect, tables: SearchTables, ledger: string): Promise<void>;
	/**
	 * Merges what the index holds aside into the index itself, outside any session's lock: false when this role may not.
	 * Absent where the engine keeps nothing aside.
	 */
	mergePending?(database: SqliteDatabase, dialect: StorageDialect, tables: SearchTables): Promise<boolean>;
	firstCandidatesWindow(
		tables: SearchTables,
		sessionId: string,
		sets: readonly (readonly string[])[],
		fromSeq: number,
		cappedTo: number,
		limit: number,
	): SqliteStatement;
	/**
	 * The `sid` of each indexed row, of any session, whose text may hold `literal`, for a statement that appends its own
	 * `LIMIT`; undefined where the index cannot find such rows without reading every row.
	 */
	sessionHits(tables: SearchTables, literal: string): SqliteStatement | undefined;
	/** True when session `st.sid` has an indexed row whose text may hold `literal`; the alias `st` is the state row. */
	sessionProbe(tables: SearchTables, literal: string): SqliteStatement;
	candidatesFromFirstWindow(
		database: SqliteDatabase,
		tables: SearchTables,
		sid: number,
		sets: readonly (readonly string[])[],
		fromSeq: number,
		through: number,
		limit: number,
		firstRows: readonly SeqRow[],
		signal?: AbortSignal,
	): Promise<readonly number[]>;
}

type SearchStateRow = SqliteRow & {
	sid: number | bigint;
	indexed_seq: number | bigint;
	generation: string;
	whole_seqs: string;
};

type SeqRow = SqliteRow & { seq: number | bigint };

function trigramsOf(literal: string): string[] {
	const chars = Array.from(literal);
	const starts = new Set<number>();
	for (let start = 0; start + 3 <= chars.length; start += 3) starts.add(start);
	starts.add(chars.length - 3);
	return [...starts].map((start) => chars.slice(start, start + 3).join(""));
}

function ftsLiteral(literal: string): string {
	const terms = [...new Set(trigramsOf(literal))].slice(0, MAX_TERMS_PER_SET);
	return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" AND ");
}

function normalizeSets(anyOf: readonly (readonly string[])[]): string[][] {
	const sets = anyOf
		.map((all) =>
			[
				...new Set(
					all
						.map((literal) => Array.from(literal).slice(0, MAX_LITERAL_CHARS).join(""))
						.filter((literal) => Array.from(literal).length >= 3),
				),
			].slice(0, MAX_LITERALS_PER_SET),
		)
		.filter((all) => all.length > 0);
	let total = sets.reduce((sum, all) => sum + all.length, 0);
	while (total > MAX_TERMS_PER_SET) {
		const multi = sets.find((all) => all.length > 1);
		if (!multi) break;
		multi.pop();
		total--;
	}
	return sets;
}

function withoutNul(text: string): string {
	return text.replaceAll("\u0000", "\ufffd");
}

function foldForLike(text: string): string {
	return withoutNul(text).toLowerCase().replaceAll("\u03c2", "\u03c3").replaceAll("\u017f", "s");
}

function likePattern(literal: string): string {
	return `%${foldForLike(literal).replace(/[\\%_]/g, "\\$&")}%`;
}

function likeColumn(literal: string): string {
	return /[A-Za-z0-9]{3}/.test(foldForLike(literal)) ? "body" : "(body || '')";
}

function forgetTrigger(tables: SearchTables, sessionTables: SessionTables, engine: TrigramEngine): StorageTrigger {
	return {
		name: tables.entriesForget,
		table: sessionTables.entries,
		timing: "AFTER",
		event: "DELETE",
		when: `EXISTS (SELECT 1 FROM ${tables.state} WHERE session_id = OLD.session_id)`,
		statements: [engine.forgetInTrigger(tables), `DELETE FROM ${tables.state} WHERE session_id = OLD.session_id`],
	};
}

/** One step of FTS5's incremental merge; it did work when `total_changes()` grew by 2 or more (see `merge`). */
function ftsMergeStep(tables: SearchTables, steps: number) {
	return {
		statement: { sql: `INSERT INTO ${tables.fts} (${tables.fts}, rank) VALUES ('merge', ?)`, params: [MERGE_PAGES] },
		times: steps,
		minChanges: 2,
	};
}

function ftsInsert(tables: SearchTables, sid: number, { seq, part, text }: SearchDoc): SqliteStatement {
	return {
		sql: `INSERT OR REPLACE INTO ${tables.fts} (rowid, body) VALUES ((? << 40) + (? << ${PART_BITS}) + ?, ?)`,
		params: [sid, seq, part, withoutNul(text)],
	};
}

function* ftsInserts(tables: SearchTables, sid: number, docs: readonly SearchDoc[]): Generator<SqliteStatement> {
	for (const doc of docs) yield ftsInsert(tables, sid, doc);
}

const sqliteFts: TrigramEngine = {
	async create(tx, _dialect, tables) {
		await tx.exec(
			`CREATE VIRTUAL TABLE IF NOT EXISTS ${tables.fts} USING fts5(body, content='', contentless_delete=1, tokenize='trigram', detail='none')`,
		);
	},
	forgetInTrigger(tables) {
		return `DELETE FROM ${tables.fts} WHERE rowid BETWEEN (SELECT sid << 40 FROM ${tables.state} WHERE session_id = OLD.session_id) AND (SELECT (sid << 40) + 1099511627775 FROM ${tables.state} WHERE session_id = OLD.session_id)`;
	},
	async ready() {
		return true;
	},
	async prepareWrites(tx, dialect, tables, sessionTables) {
		await tx.exec(dialect.renderTrigger(forgetTrigger(tables, sessionTables, sqliteFts)));
		await tx.run(`INSERT INTO ${tables.fts} (${tables.fts}, rank) VALUES ('automerge', 0)`);
	},
	async merge(tx, tables, steps, signal) {
		const step = ftsMergeStep(tables, steps);
		const runSequence = sequenceRunner(tx);
		if (runSequence !== undefined) return (await runSequence({ repeat: step, statements: [], signal })) === steps;
		for (let done = 0; done < steps; done++) {
			signal?.throwIfAborted();
			const before = await tx.get<SqliteRow & { changes: number | bigint }>("SELECT total_changes() AS changes");
			await tx.run(step.statement.sql, ...step.statement.params);
			const after = await tx.get<SqliteRow & { changes: number | bigint }>("SELECT total_changes() AS changes");
			if (Number(after?.changes) - Number(before?.changes) < step.minChanges) return false;
			await yieldTurn();
		}
		return true;
	},
	async insert(tx, tables, sid, docs, signal) {
		for (const [index, doc] of docs.entries()) {
			signal?.throwIfAborted();
			const { sql, params } = ftsInsert(tables, sid, doc);
			await tx.run(sql, ...params);
			if (index + 1 < docs.length) await yieldTurn();
		}
		signal?.throwIfAborted();
	},
	// The same statements in the same order, checking the signal at the same places, as `merge` and `insert` one
	// statement at a time.
	async writeSequence(runSequence, tables, sid, docs, steps, signal) {
		const repeated = await runSequence({
			repeat: ftsMergeStep(tables, steps),
			statements: ftsInserts(tables, sid, docs),
			signal,
		});
		signal?.throwIfAborted();
		return repeated === steps;
	},
	forgetStatement(tables, sessionId) {
		return {
			sql: `DELETE FROM ${tables.fts} WHERE rowid BETWEEN (SELECT sid << 40 FROM ${tables.state} WHERE session_id = ?) AND (SELECT (sid << 40) + 1099511627775 FROM ${tables.state} WHERE session_id = ?)`,
			params: [sessionId, sessionId],
		};
	},
	sessionHits(tables, literal) {
		return {
			sql: `SELECT rowid >> 40 AS sid FROM ${tables.fts} WHERE ${tables.fts} MATCH ?`,
			params: [ftsLiteral(literal)],
		};
	},
	sessionProbe(tables, literal) {
		return {
			sql: `EXISTS (SELECT 1 FROM ${tables.fts} WHERE ${tables.fts} MATCH ? AND rowid BETWEEN st.sid << 40 AND (st.sid << 40) + 1099511627775)`,
			params: [ftsLiteral(literal)],
		};
	},
	firstCandidatesWindow(tables, sessionId, sets, fromSeq, cappedTo, limit) {
		if (sets.every((all) => all.length === 1)) {
			const query = sets.map((all) => `(${ftsLiteral(all[0]!)})`).join(" OR ");
			return {
				sql: `SELECT (rowid >> ${PART_BITS}) & ${SEQ_MASK} AS seq FROM ${tables.fts} WHERE ${tables.fts} MATCH ? AND rowid BETWEEN (SELECT (sid << 40) + (? << ${PART_BITS}) FROM ${tables.state} WHERE session_id = ?) AND (SELECT (sid << 40) + (min(?, indexed_seq) << ${PART_BITS}) + ${PART_MASK} FROM ${tables.state} WHERE session_id = ?) ORDER BY rowid LIMIT ?`,
				params: [query, fromSeq, sessionId, cappedTo, sessionId, CANDIDATE_ROWS],
			};
		}
		const firstWinCap = Math.min(cappedTo, fromSeq + SEQ_WINDOW - 1);
		const arms: string[] = [];
		const params: SqliteValue[] = [];
		for (const [setIndex, all] of sets.entries()) {
			for (const [litIndex, literal] of all.entries()) {
				arms.push(
					`SELECT (rowid >> ${PART_BITS}) & ${SEQ_MASK} AS seq, ${setIndex} AS set_id, ${litIndex} AS lit_id, ${all.length} AS need FROM ${tables.fts} WHERE ${tables.fts} MATCH ? AND rowid BETWEEN (SELECT (sid << 40) + (? << ${PART_BITS}) FROM ${tables.state} WHERE session_id = ?) AND (SELECT (sid << 40) + (min(?, indexed_seq) << ${PART_BITS}) + ${PART_MASK} FROM ${tables.state} WHERE session_id = ?)`,
				);
				params.push(ftsLiteral(literal), fromSeq, sessionId, firstWinCap, sessionId);
			}
		}
		return {
			sql: `SELECT DISTINCT seq FROM (
				SELECT seq, set_id FROM (${arms.join(" UNION ALL ")})
				GROUP BY seq, set_id HAVING count(DISTINCT lit_id) = max(need)
			) ORDER BY seq LIMIT ?`,
			params: [...params, limit],
		};
	},
	async candidatesFromFirstWindow(database, tables, sid, sets, fromSeq, through, limit, firstRows, signal) {
		signal?.throwIfAborted();
		const seqs: number[] = [];
		for (const row of firstRows) {
			const seq = Number(row.seq);
			if (seqs.at(-1) !== seq && seqs.length < limit) seqs.push(seq);
		}
		if (sets.every((all) => all.length === 1)) {
			if (firstRows.length < CANDIDATE_ROWS || seqs.length >= limit) return seqs;
			const query = sets.map((all) => `(${ftsLiteral(all[0]!)})`).join(" OR ");
			for (let from = Number(firstRows.at(-1)!.seq) + 1; from <= through && seqs.length < limit; ) {
				await yieldTurn();
				signal?.throwIfAborted();
				const rows = await database.all<SeqRow>(
					`SELECT (rowid >> ${PART_BITS}) & ${SEQ_MASK} AS seq FROM ${tables.fts} WHERE ${tables.fts} MATCH ? AND rowid BETWEEN (? << 40) + (? << ${PART_BITS}) AND (? << 40) + (? << ${PART_BITS}) + ${PART_MASK} ORDER BY rowid LIMIT ?`,
					query,
					sid,
					from,
					sid,
					through,
					CANDIDATE_ROWS,
				);
				for (const row of rows) {
					const seq = Number(row.seq);
					if (seqs.at(-1) !== seq && seqs.length < limit) seqs.push(seq);
				}
				if (rows.length < CANDIDATE_ROWS) break;
				from = Number(rows.at(-1)!.seq) + 1;
			}
			return seqs;
		}
		for (let from = fromSeq + SEQ_WINDOW; from <= through && seqs.length < limit; from += SEQ_WINDOW) {
			await yieldTurn();
			signal?.throwIfAborted();
			const winTo = Math.min(through, from + SEQ_WINDOW - 1);
			const arms: string[] = [];
			const params: SqliteValue[] = [];
			for (const [setIndex, all] of sets.entries()) {
				for (const [litIndex, literal] of all.entries()) {
					arms.push(
						`SELECT (rowid >> ${PART_BITS}) & ${SEQ_MASK} AS seq, ${setIndex} AS set_id, ${litIndex} AS lit_id, ${all.length} AS need FROM ${tables.fts} WHERE ${tables.fts} MATCH ? AND rowid BETWEEN (? << 40) + (? << ${PART_BITS}) AND (? << 40) + (? << ${PART_BITS}) + ${PART_MASK}`,
					);
					params.push(ftsLiteral(literal), sid, from, sid, winTo);
				}
			}
			const rows = await database.all<SeqRow>(
				`SELECT DISTINCT seq FROM (
					SELECT seq, set_id FROM (${arms.join(" UNION ALL ")})
					GROUP BY seq, set_id HAVING count(DISTINCT lit_id) = max(need)
				) ORDER BY seq LIMIT ?`,
				...params,
				limit - seqs.length,
			);
			for (const row of rows) {
				const seq = Number(row.seq);
				if (seqs.at(-1) !== seq && seqs.length < limit) seqs.push(seq);
			}
		}
		return seqs;
	},
};

/**
 * The search indexes this process found it does not own, by database (`databaseIdentity`, which names the role and
 * schema too), ledger and index: their tuning is left to `atomic storage migrate`, so later opens do not read the
 * catalog for it again.
 */
const unownedSearchIndexes = new Set<string>();

async function createTrigramIndex(tx: SqliteExecutor, dialect: StorageDialect, tables: SearchTables): Promise<void> {
	await tx.exec("SAVEPOINT atomic_session_search_trgm");
	try {
		await tx.exec("CREATE EXTENSION IF NOT EXISTS pg_trgm");
		const found = await tx.get<SqliteRow & { schema: string }>(
			"SELECT n.nspname AS schema FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'",
		);
		await tx.exec(
			`CREATE INDEX IF NOT EXISTS ${tables.trigrams} ON ${tables.entries} USING gin (body ${dialect.identifier(String(found?.schema))}.gin_trgm_ops) WITH (gin_pending_list_limit = ${SEARCH_PENDING_LIST_LIMIT_KB})`,
		);
		await tx.exec("RELEASE SAVEPOINT atomic_session_search_trgm");
	} catch {
		await tx.exec("ROLLBACK TO SAVEPOINT atomic_session_search_trgm");
	}
}

async function trigramIndexExists(
	database: SqliteDatabase,
	dialect: StorageDialect,
	tables: SearchTables,
): Promise<boolean> {
	// An open that read the schema's catalog found the index there, if it existed then (#6560).
	if ((await schemaCatalogOf(database))?.hasObject(tables.trigrams)) return true;
	const found = await database.get(
		"SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = current_schema() AND indexname = ?",
		dialect.identifier(tables.trigrams),
	);
	return found !== undefined;
}

const postgresTrigrams: TrigramEngine = {
	async create(tx, dialect, tables, sessionTables) {
		const { int, text } = dialect.types;
		await tx.exec(
			`CREATE TABLE IF NOT EXISTS ${tables.entries} (sid ${int} NOT NULL, seq ${int} NOT NULL, part ${int} NOT NULL, body ${text} NOT NULL, PRIMARY KEY (sid, seq, part)) WITH (${SEARCH_ENTRIES_AUTOVACUUM})`,
		);
		await tx.exec(dialect.renderTrigger(forgetTrigger(tables, sessionTables, postgresTrigrams)));
		await createTrigramIndex(tx, dialect, tables);
	},
	forgetInTrigger(tables) {
		return `DELETE FROM ${tables.entries} WHERE sid IN (SELECT sid FROM ${tables.state} WHERE session_id = OLD.session_id)`;
	},
	async ready(database, dialect, tables) {
		if (await trigramIndexExists(database, dialect, tables)) return true;
		const creatable = await database.get<SqliteRow & { creatable: boolean | number }>(
			`SELECT ((EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pg_trgm')
				OR (EXISTS (SELECT 1 FROM pg_catalog.pg_available_extensions WHERE name = 'pg_trgm')
					AND (has_database_privilege(current_user, current_database(), 'CREATE')
						OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper))))
				AND pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE')) AS creatable
			FROM pg_catalog.pg_class c
			WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ?`,
			dialect.identifier(tables.entries),
		);
		if (creatable?.creatable !== true && Number(creatable?.creatable) !== 1) return false;
		await database.transaction(
			(tx) => withShortSchemaLockWaits(tx, dialect, () => createTrigramIndex(tx, dialect, tables)),
			{ retryTransientFailures: true },
		);
		return trigramIndexExists(database, dialect, tables);
	},
	async prepareWrites() {},
	async merge() {
		return false;
	},
	async tune(database, dialect, tables, ledger) {
		if (database.readOnly === true) return;
		const schema = { ledger, domain: SESSION_SEARCH_TUNING_DOMAIN, revision: SESSION_SEARCH_TUNING_REVISION };
		if (await storageSchemaCurrent(database, schema)) return;
		// A role that does not own the index finds that once per process, not at every open (as the fillfactor check).
		const identity = database.databaseIdentity?.();
		const key = identity === undefined ? undefined : JSON.stringify([identity, ledger, tables.trigrams]);
		if (key !== undefined && unownedSearchIndexes.has(key)) return;
		const found = await database.get<SqliteRow & { owned: boolean | number }>(
			`SELECT pg_catalog.pg_has_role(current_user, i.relowner, 'USAGE')
				AND pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AS owned
			FROM pg_catalog.pg_class i
			JOIN pg_catalog.pg_index x ON x.indexrelid = i.oid
			JOIN pg_catalog.pg_class t ON t.oid = x.indrelid
			WHERE i.relnamespace = current_schema()::regnamespace AND i.relname = ?`,
			dialect.identifier(tables.trigrams),
		);
		if (found === undefined) return;
		if (found.owned !== true && Number(found.owned) !== 1) {
			if (key !== undefined) unownedSearchIndexes.add(key);
			return;
		}
		const setup = async (tx: SqliteExecutor) => {
			await tx.exec(`ALTER INDEX ${tables.trigrams} SET (gin_pending_list_limit = ${SEARCH_PENDING_LIST_LIMIT_KB})`);
			await tx.exec(`ALTER TABLE ${tables.entries} SET (${SEARCH_ENTRIES_AUTOVACUUM})`);
			// Revision 2: the lease of the background catch-up, which a runtime role may not create itself.
			await tx.exec(leaseTableSql(dialect, tables));
		};
		// Hosts that open a new database at once tune it once: the others wait for it without its lock (#6560).
		const once = setupOnce.ensureStorageSchemaOnce;
		if (once !== undefined) await once(database, schema, setup);
		else
			await database.transaction((tx) => ensureStorageSchema(tx, dialect, schema, () => setup(tx)), {
				retryTransientFailures: true,
				concurrency: { kind: "serial", domain: ledger },
			});
	},
	async mergePending(database, dialect, tables) {
		// By itself, so it holds no session's lock, and in a domain of its own, so it runs beside this process's other
		// calls. `gin_clean_pending_list` needs the index's owner, as VACUUM does. A merge another process runs already
		// empties the list, so this one then does nothing rather than wait for it.
		const rows =
			(await database.autocommit?.(
				{
					sql: `SELECT CASE WHEN pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE')
							AND pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(current_schema() || '.' || c.relname || ':pending', 0))
						THEN pg_catalog.gin_clean_pending_list(c.oid) END AS pages,
						pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE') AS owned
					FROM pg_catalog.pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ?`,
					params: [dialect.identifier(tables.trigrams)],
				},
				{ kind: "serial", domain: `${tables.trigrams}:pending` },
			)) ?? [];
		const owned: unknown = rows[0]?.owned;
		return owned === true || Number(owned) === 1;
	},
	async insert(tx, tables, sid, docs, signal) {
		for (let start = 0; start < docs.length; start += INSERT_ROWS_PER_STATEMENT) {
			signal?.throwIfAborted();
			const batch = docs.slice(start, start + INSERT_ROWS_PER_STATEMENT);
			await tx.run(
				`INSERT INTO ${tables.entries} (sid, seq, part, body) VALUES ${batch.map(() => "(?, ?, ?, ?)").join(", ")} ON CONFLICT (sid, seq, part) DO UPDATE SET body = excluded.body`,
				...batch.flatMap(({ seq, part, text }) => [sid, seq, part, foldForLike(text)]),
			);
			if (start + INSERT_ROWS_PER_STATEMENT < docs.length) await yieldTurn();
		}
	},
	forgetStatement(tables, sessionId) {
		// The state row holds one sid at most (its session_id is unique), so this is a lookup of that sid's rows by key.
		return {
			sql: `DELETE FROM ${tables.entries} WHERE sid IN (SELECT sid FROM ${tables.state} WHERE session_id = ?)`,
			params: [sessionId],
		};
	},
	sessionHits(tables, literal) {
		// Text without three letters or digits in a row gives the trigram index nothing to look up: such a read would
		// scan the whole table.
		if (likeColumn(literal) !== "body") return undefined;
		return {
			sql: `SELECT sid FROM ${tables.entries} WHERE body LIKE ? ESCAPE '\\'`,
			params: [likePattern(literal)],
		};
	},
	sessionProbe(tables, literal) {
		return {
			sql: `EXISTS (SELECT 1 FROM ${tables.entries} AS hit WHERE hit.sid = st.sid AND ${likeColumn(literal).replace("body", "hit.body")} LIKE ? ESCAPE '\\')`,
			params: [likePattern(literal)],
		};
	},
	firstCandidatesWindow(tables, sessionId, sets, fromSeq, cappedTo, limit) {
		const firstWinCap = Math.min(cappedTo, fromSeq + SEQ_WINDOW - 1);
		if (sets.every((all) => all.length === 1)) {
			const params: SqliteValue[] = [];
			const where = sets
				.map((all) => {
					const literal = all[0]!;
					params.push(likePattern(literal));
					return `${likeColumn(literal)} LIKE ? ESCAPE '\\'`;
				})
				.join(" OR ");
			return {
				sql: `SELECT DISTINCT seq FROM ${tables.entries} WHERE sid = (SELECT sid FROM ${tables.state} WHERE session_id = ?) AND seq >= ? AND seq <= (SELECT LEAST(?, indexed_seq) FROM ${tables.state} WHERE session_id = ?) AND (${where}) ORDER BY seq LIMIT ?`,
				params: [sessionId, fromSeq, firstWinCap, sessionId, ...params, limit],
			};
		}
		const arms: string[] = [];
		const params: SqliteValue[] = [];
		for (const [setIndex, all] of sets.entries()) {
			for (const [litIndex, literal] of all.entries()) {
				arms.push(
					`SELECT seq, ${setIndex} AS set_id, ${litIndex} AS lit_id, ${all.length} AS need FROM ${tables.entries} WHERE sid = (SELECT sid FROM ${tables.state} WHERE session_id = ?) AND seq >= ? AND seq <= (SELECT LEAST(?, indexed_seq) FROM ${tables.state} WHERE session_id = ?) AND ${likeColumn(literal)} LIKE ? ESCAPE '\\'`,
				);
				params.push(sessionId, fromSeq, firstWinCap, sessionId, likePattern(literal));
			}
		}
		return {
			sql: `SELECT DISTINCT seq FROM (
				SELECT seq, set_id FROM (${arms.join(" UNION ALL ")}) AS hits
				GROUP BY seq, set_id HAVING count(DISTINCT lit_id) = max(need)
			) AS matched ORDER BY seq LIMIT ?`,
			params: [...params, limit],
		};
	},
	async candidatesFromFirstWindow(database, tables, sid, sets, fromSeq, through, limit, firstRows, signal) {
		signal?.throwIfAborted();
		const seqs: number[] = [];
		for (const row of firstRows) {
			const seq = Number(row.seq);
			if (seqs.at(-1) !== seq && seqs.length < limit) seqs.push(seq);
		}
		if (sets.every((all) => all.length === 1)) {
			if (fromSeq + SEQ_WINDOW > through || seqs.length >= limit) return seqs;
			const params: SqliteValue[] = [];
			const where = sets
				.map((all) => {
					const literal = all[0]!;
					params.push(likePattern(literal));
					return `${likeColumn(literal)} LIKE ? ESCAPE '\\'`;
				})
				.join(" OR ");
			for (let from = fromSeq + SEQ_WINDOW; from <= through && seqs.length < limit; from += SEQ_WINDOW) {
				await yieldTurn();
				signal?.throwIfAborted();
				const winTo = Math.min(through, from + SEQ_WINDOW - 1);
				const rows = await database.all<SeqRow>(
					`SELECT DISTINCT seq FROM ${tables.entries} WHERE sid = ? AND seq >= ? AND seq <= ? AND (${where}) ORDER BY seq LIMIT ?`,
					sid,
					from,
					winTo,
					...params,
					limit - seqs.length,
				);
				for (const row of rows) seqs.push(Number(row.seq));
			}
			return seqs;
		}
		for (let from = fromSeq + SEQ_WINDOW; from <= through && seqs.length < limit; from += SEQ_WINDOW) {
			await yieldTurn();
			signal?.throwIfAborted();
			const winTo = Math.min(through, from + SEQ_WINDOW - 1);
			const arms: string[] = [];
			const params: SqliteValue[] = [];
			for (const [setIndex, all] of sets.entries()) {
				for (const [litIndex, literal] of all.entries()) {
					arms.push(
						`SELECT seq, ${setIndex} AS set_id, ${litIndex} AS lit_id, ${all.length} AS need FROM ${tables.entries} WHERE sid = ? AND seq >= ? AND seq <= ? AND ${likeColumn(literal)} LIKE ? ESCAPE '\\'`,
					);
					params.push(sid, from, winTo, likePattern(literal));
				}
			}
			const rows = await database.all<SeqRow>(
				`SELECT DISTINCT seq FROM (
					SELECT seq, set_id FROM (${arms.join(" UNION ALL ")}) AS hits
					GROUP BY seq, set_id HAVING count(DISTINCT lit_id) = max(need)
				) AS matched ORDER BY seq LIMIT ?`,
				...params,
				limit - seqs.length,
			);
			for (const row of rows) {
				const seq = Number(row.seq);
				if (seqs.at(-1) !== seq && seqs.length < limit) seqs.push(seq);
			}
		}
		return seqs;
	},
};

/** The table of the lease that lets one process at a time catch up a store's index. */
function leaseTableSql(dialect: StorageDialect, tables: SearchTables): string {
	const { int, text } = dialect.types;
	return `CREATE TABLE IF NOT EXISTS ${tables.lease} (name ${text} PRIMARY KEY, holder ${text} NOT NULL, expires_at ${int} NOT NULL)${dialect.tableOptions}`;
}

function engineFor(dialect: StorageDialect): TrigramEngine {
	return dialect.name === "postgres" ? postgresTrigrams : sqliteFts;
}

function mergeCandidateSeqs(
	engineSeqs: readonly number[],
	wholeSeqs: readonly number[],
	limit: number,
): readonly number[] {
	if (wholeSeqs.length === 0) return engineSeqs;
	return [...new Set([...engineSeqs, ...wholeSeqs])].sort((a, b) => a - b).slice(0, limit);
}

/** The most indexed rows a page of sessions reads per literal before it reads each session's rows instead. */
export const SESSION_FILTER_HITS = 4_096;

/**
 * The SQL with which one statement keeps, of the sessions it walks, those that may hold a match (see
 * `SessionPageQuery.match`). The expressions read `st`, the session's search state row LEFT JOINed on
 * `st.session_id`, and `w.last_seq`, the session's last entry.
 */
export interface SessionFilterSql {
	/** The common table expressions the expressions read, each `name AS MATERIALIZED (...)`. */
	readonly ctes: readonly SqliteStatement[];
	/** True for a session the index covers through its last entry. */
	readonly covered: SqliteStatement;
	/** True for a session that may hold a match: one the index does not cover, or whose indexed text may. */
	readonly keep: SqliteStatement;
	/** True when every literal's indexed rows were read whole, so no session's rows are read on their own. */
	readonly listed: SqliteStatement;
	/** The state table, to join as `st`. */
	readonly state: string;
}

/** What {@link SqlSessionSearchIndex.extend} also takes, beyond what every store's index takes. */
export interface SqlSearchExtendOptions extends SessionSearchExtendOptions {
	/**
	 * After the merges the write owes for the text it adds, go on merging the index's older segments while there are
	 * any to merge, in transactions of their own (true when absent). Indexing what a session just saved passes false:
	 * on a large index those merges write megabytes after every save.
	 */
	readonly mergeBacklog?: boolean;
}

export class SqlSessionSearchIndex implements SessionSearchIndex {
	private readonly database: SqliteDatabase;
	private readonly dialect: StorageDialect;
	private readonly sessionTables: SessionTables;
	private readonly tables: SearchTables;
	private readonly engine: TrigramEngine;
	private writesPrepared = false;
	/** Characters of search text written since the last background merge of the pending list began. */
	private pendingChars = 0;
	/** The background merge of the pending list in flight, if any. */
	private merging: Promise<void> | undefined;
	/** False once a merge found that this role may not merge the pending list, which autovacuum then merges. */
	private mayMerge = true;
	/** The connection the index's queries of a session read on; see `readOn`. */
	/**
	 * The connection reads of session `sessionId` go to, once the writes of the session that the store started before
	 * the read have finished; without `waitForAppends`, every one of them but the appends.
	 */
	private reads: (sessionId: string, waitForAppends: boolean) => Promise<SqliteDatabase> | SqliteDatabase = () =>
		this.database;
	private readonly watchers = new Set<SessionSearchWriteWatcher>();
	/** Set once the store's close began: no watcher is added after it. */
	private closing = false;

	private constructor(database: SqliteDatabase, sessionTables: SessionTables, tables: SearchTables) {
		this.database = database;
		this.dialect = dialectOf(database);
		this.sessionTables = sessionTables;
		this.tables = tables;
		this.engine = engineFor(this.dialect);
	}

	static async open(
		database: SqliteDatabase,
		sessionTables: SessionTables,
		prefix: string | undefined,
		onUnavailable?: () => void,
	): Promise<SqlSessionSearchIndex | undefined> {
		const tables = renderStorageIdentifiers("sessions", SESSION_SEARCH_TABLES, prefix);
		const dialect = dialectOf(database);
		const engine = engineFor(dialect);
		const ledger = storageMigrationTable(prefix);
		let created = false;
		try {
			if (await SqlSessionSearchIndex.tablesExist(database, tables))
				return new SqlSessionSearchIndex(database, sessionTables, tables);
			if (!dialect.versionedMigrations) {
				const { int, text, rowKey } = dialect.types;
				const stateSql = `CREATE TABLE IF NOT EXISTS ${tables.state} (sid ${rowKey}, session_id ${text} NOT NULL UNIQUE, format ${int} NOT NULL, indexed_seq ${int} NOT NULL, revision ${text} NOT NULL, entry_id ${text} NOT NULL)${dialect.tableOptions}`;
				const ftsSql = `CREATE VIRTUAL TABLE IF NOT EXISTS ${tables.fts} USING fts5(body, content='', contentless_delete=1, tokenize='trigram', detail='none')`;
				if (
					queueSqliteSchemaSetup(database, ledger, {
						optional: true,
						verify: (catalog) => catalog.hasTable(tables.state) && catalog.hasTable(tables.fts),
						onFailure: onUnavailable,
						run(ctx) {
							if (!ctx.tableExisted(tables.state)) {
								ctx.enqueue(stateSql);
								ctx.noteTableCreated(tables.state);
							}
							if (!ctx.tableExisted(tables.fts)) {
								ctx.enqueue(ftsSql);
								ctx.noteTableCreated(tables.fts);
							}
						},
					})
				)
					return new SqlSessionSearchIndex(database, sessionTables, tables);
			}
			await applyStorageMigrations(
				database,
				SESSION_SEARCH_DOMAIN,
				[
					{
						version: 1,
						up: async (tx, dialect) => {
							const { int, text, rowKey } = dialect.types;
							// Tables and indexes created here carry their tuning already: recorded with the first table, in
							// the same request, so no open tunes them and creating them costs no round trip more.
							const tuned =
								engine.tune === undefined
									? ""
									: `; INSERT INTO ${ledger} (domain, version, applied_at) VALUES ('schema:${SESSION_SEARCH_TUNING_DOMAIN}', ${SESSION_SEARCH_TUNING_REVISION}, ${dialect.nowMs}) ON CONFLICT DO NOTHING`;
							await tx.exec(
								`CREATE TABLE IF NOT EXISTS ${tables.state} (sid ${rowKey}, session_id ${text} NOT NULL UNIQUE, format ${int} NOT NULL, indexed_seq ${int} NOT NULL, revision ${text} NOT NULL, entry_id ${text} NOT NULL)${dialect.tableOptions}; ${leaseTableSql(dialect, tables)}${tuned}`,
							);
							await engine.create(tx, dialect, tables, sessionTables);
							created = true;
						},
					},
				],
				{ table: ledger, acceptNewer: true },
			);
			if (!(await engine.ready(database, dialect, tables))) return undefined;
			// Tuning is for speed only: a failure leaves the index as it was, and searches go on using it.
			if (!created) await engine.tune?.(database, dialect, tables, ledger).catch(() => undefined);
		} catch {
			return undefined;
		}
		return new SqlSessionSearchIndex(database, sessionTables, tables);
	}

	private static async tablesExist(database: SqliteDatabase, tables: SearchTables): Promise<boolean> {
		const dialect = dialectOf(database);
		if (dialect.versionedMigrations) return false;
		// The catalog an open read answers both, without a read of their own (#6560, #6709).
		const catalog = await schemaCatalogOf(database);
		if (catalog !== undefined) return catalog.hasTable(tables.state) && catalog.hasTable(tables.fts);
		const probes = [tables.state, tables.fts].map((table) => dialect.tableExists(table));
		const found = await Promise.all(probes.map((probe) => database.get(probe.sql, ...probe.params)));
		return found.every((row) => row !== undefined);
	}

	/** The statements that forget session `sessionId`, in order: its indexed text, then its state row. */
	private forgetStatements(sessionId: string): readonly SqliteStatement[] {
		return [
			this.engine.forgetStatement(this.tables, sessionId),
			{ sql: `DELETE FROM ${this.tables.state} WHERE session_id = ?`, params: [sessionId] },
		];
	}

	async forget(tx: SqliteExecutor, sessionId: string): Promise<void> {
		for (const { sql, params } of this.forgetStatements(sessionId)) await tx.run(sql, ...params);
	}

	/**
	 * Forgets session `sessionId` inside transaction `tx` under a savepoint, so an index that cannot be forgotten leaves
	 * the transaction going. Where `tx` is pipelined on PostgreSQL, the savepoint, the forget and the release go out in
	 * one round trip: a statement that fails aborts the transaction, so nothing after it runs, and the release with it;
	 * the transaction then goes back to the savepoint, which still stands, and drops it.
	 */
	async forgetWithin(tx: SqliteExecutor, sessionId: string): Promise<void> {
		if (transactionFinisher(tx) === undefined || this.dialect.name !== "postgres") {
			await tx.exec("SAVEPOINT atomic_session_search_forget");
			try {
				await this.forget(tx, sessionId);
			} catch {
				await tx.exec("ROLLBACK TO SAVEPOINT atomic_session_search_forget");
			}
			await tx.exec("RELEASE SAVEPOINT atomic_session_search_forget");
			return;
		}
		const [savepoint, ...rest] = await Promise.allSettled([
			tx.exec("SAVEPOINT atomic_session_search_forget"),
			...this.forgetStatements(sessionId).map(({ sql, params }) => tx.run(sql, ...params)),
			tx.exec("RELEASE SAVEPOINT atomic_session_search_forget"),
		]);
		// Without the savepoint the transaction was over already: its failure is the forget's.
		if (savepoint!.status === "rejected") throw savepoint!.reason;
		const forgets = rest.slice(0, -1);
		const release = rest.at(-1)!;
		if (forgets.every((forgot) => forgot.status === "fulfilled")) {
			if (release.status === "rejected") throw release.reason;
			return;
		}
		await tx.exec("ROLLBACK TO SAVEPOINT atomic_session_search_forget");
		await tx.exec("RELEASE SAVEPOINT atomic_session_search_forget");
	}

	/**
	 * Runs the index's read queries of a session (`coverage`, `candidates`) on the connection `reader` gives for it, such
	 * as a store's reader connection beside its writes once the session's own writes have settled; writes stay on the
	 * database the index opened on.
	 */
	readOn(reader: (sessionId: string, waitForAppends: boolean) => Promise<SqliteDatabase> | SqliteDatabase): void {
		this.reads = reader;
	}

	watchWrites(watcher: SessionSearchWriteWatcher): () => void {
		if (this.closing) return () => {};
		this.watchers.add(watcher);
		return () => {
			this.watchers.delete(watcher);
		};
	}

	/** Tells the watchers that a write of session `sessionId`, which now ends at entry `lastSeq`, committed. */
	noteWritten(sessionId: string, lastSeq: number): void {
		for (const watcher of this.watchers) {
			try {
				watcher.written(sessionId, lastSeq);
			} catch {
				// A watcher's failure is its own: the write committed.
			}
		}
	}

	/**
	 * Tells the watchers that the store is closing, and waits until they have finished their own index writes. A
	 * watcher's failure stops neither the others nor the close, and no watcher is added after the close began.
	 */
	async noteClosing(): Promise<void> {
		this.closing = true;
		const watchers = [...this.watchers];
		this.watchers.clear();
		await Promise.allSettled(
			watchers.map(async (watcher) => {
				await watcher.closing?.();
			}),
		);
	}

	/**
	 * Takes, or renews, the lease that lets one holder at a time catch up this store's index, for `ttlMs` by the
	 * database's clock: true when `holder` has it now. Every process that shares the database sees the same lease. False
	 * where the lease cannot be taken, as on a PostgreSQL database whose role may not create its table.
	 */
	async claimBackfill(holder: string, ttlMs: number): Promise<boolean> {
		if (this.database.readOnly === true) return false;
		const now = this.dialect.nowMs;
		const claim = async () =>
			(
				await this.database.run(
					`INSERT INTO ${this.tables.lease} (name, holder, expires_at) VALUES ('backfill', ?, ${now} + ?)
					ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
					WHERE ${this.tables.lease}.holder = excluded.holder OR ${this.tables.lease}.expires_at < ${now}`,
					holder,
					ttlMs,
				)
			).changes === 1;
		try {
			return await claim();
		} catch {
			// A store set up before the lease existed: create its table, where this role may.
			try {
				await this.database.exec(leaseTableSql(this.dialect, this.tables));
				return await claim();
			} catch {
				return false;
			}
		}
	}

	/**
	 * Extends the backfill lease `holder` still has by `ttlMs`, by the database's clock: true when it did. It never
	 * takes a lease another holder has, one that ran out, or one that was given up, so a renewal that arrives late
	 * cannot bring a released lease back.
	 */
	async renewBackfill(holder: string, ttlMs: number): Promise<boolean> {
		try {
			const now = this.dialect.nowMs;
			const renewed = await this.database.run(
				`UPDATE ${this.tables.lease} SET expires_at = ${now} + ? WHERE name = 'backfill' AND holder = ? AND expires_at > ${now}`,
				ttlMs,
				holder,
			);
			return renewed.changes === 1;
		} catch {
			return false;
		}
	}

	/**
	 * Whether `holder` has the backfill lease, read inside the write transaction `tx` and, on PostgreSQL, locked until it
	 * ends, so a write that holder makes commits only while the lease is still its own. True without a holder.
	 */
	private async holdsLease(tx: SqliteExecutor, holder: string | undefined): Promise<boolean> {
		if (holder === undefined) return true;
		try {
			const row = await tx.get(
				`SELECT holder FROM ${this.tables.lease} WHERE name = 'backfill' AND holder = ? AND expires_at > ${this.dialect.nowMs}${this.dialect.lockClause("update")}`,
				holder,
			);
			return row !== undefined;
		} catch {
			return false;
		}
	}

	/** Gives up the backfill lease, if `holder` has it. */
	async releaseBackfill(holder: string): Promise<void> {
		await this.database
			.run(`DELETE FROM ${this.tables.lease} WHERE name = 'backfill' AND holder = ?`, holder)
			.catch(() => undefined);
	}

	/**
	 * Records, for `ttlMs` by the database's clock, that the catch-up of `holder` is paused while its session saves
	 * entries (a row of the lease table, `backfill:paused`), or with `paused` false removes the record. Only the holder
	 * of the live lease records a pause, and a holder removes only its own record.
	 */
	async markBackfillPaused(holder: string, paused: boolean, ttlMs: number): Promise<void> {
		if (!paused) {
			await this.database.run(
				`DELETE FROM ${this.tables.lease} WHERE name = 'backfill:paused' AND holder = ?`,
				holder,
			);
			return;
		}
		// Only while `holder` has the live lease. The check locks the lease row until the record is written, so a
		// handoff of the lease waits for the write, and a write that waited for a handoff finds the new holder and
		// writes nothing: an old holder's late write never replaces the record of the holder that has the lease now.
		await this.database.transaction(
			async (tx) => {
				if (!(await this.holdsLease(tx, holder))) return;
				await tx.run(
					`INSERT INTO ${this.tables.lease} (name, holder, expires_at) VALUES ('backfill:paused', ?, ${this.dialect.nowMs} + ?)
					ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at`,
					holder,
					ttlMs,
				);
			},
			{ retryTransientFailures: true, concurrency: { kind: "serial", domain: this.tables.lease } },
		);
	}

	/** Whether the holder of the live backfill lease recorded that its catch-up is paused. */
	async backfillPaused(): Promise<boolean> {
		try {
			const now = this.dialect.nowMs;
			const row = await this.database.get(
				`SELECT p.holder FROM ${this.tables.lease} p JOIN ${this.tables.lease} l
				ON l.name = 'backfill' AND l.holder = p.holder AND l.expires_at > ${now}
				WHERE p.name = 'backfill:paused' AND p.expires_at > ${now}`,
			);
			return row !== undefined;
		} catch {
			return false;
		}
	}

	/**
	 * Records a request to index session `sessionId` next, for `ttlMs` by the database's clock, as a row of the lease
	 * table that every process sharing the store sees. A pending request for the session stays as it is, so it keeps
	 * its place; one that ran out starts again.
	 */
	async requestIndexing(sessionId: string, ttlMs: number): Promise<void> {
		if (this.database.readOnly === true) return;
		const now = this.dialect.nowMs;
		const request = () =>
			this.database.run(
				`INSERT INTO ${this.tables.lease} (name, holder, expires_at) VALUES (?, '', ${now} + ?)
				ON CONFLICT (name) DO UPDATE SET expires_at = excluded.expires_at WHERE ${this.tables.lease}.expires_at <= ${now}`,
				indexingRequestName(sessionId),
				ttlMs,
			);
		try {
			await request();
		} catch {
			// A store set up before the lease existed: create its table, where this role may.
			await this.database.exec(leaseTableSql(this.dialect, this.tables));
			await request();
		}
	}

	/**
	 * The pending requests to index a session next, the earliest first; it removes the ones that ran out. A request's
	 * version is when it runs out, which a later request for the same session sets anew.
	 */
	async indexingRequests(limit: number): Promise<SessionIndexingRequest[]> {
		const now = this.dialect.nowMs;
		await this.database.run(
			`DELETE FROM ${this.tables.lease} WHERE name LIKE '${INDEXING_REQUEST_PREFIX}%' AND expires_at <= ${now}`,
		);
		const rows = await this.database.all<SqliteRow & { name: string; expires_at: number | bigint }>(
			`SELECT name, expires_at FROM ${this.tables.lease} WHERE name LIKE '${INDEXING_REQUEST_PREFIX}%' AND expires_at > ${now}
			ORDER BY expires_at, name LIMIT ?`,
			limit,
		);
		return rows.map((row) => ({
			sessionId: row.name.slice(INDEXING_REQUEST_PREFIX.length),
			version: Number(row.expires_at),
		}));
	}

	async dropIndexingRequest(sessionId: string, version?: number): Promise<void> {
		if (version === undefined)
			await this.database.run(`DELETE FROM ${this.tables.lease} WHERE name = ?`, indexingRequestName(sessionId));
		else
			await this.database.run(
				`DELETE FROM ${this.tables.lease} WHERE name = ? AND expires_at = ?`,
				indexingRequestName(sessionId),
				version,
			);
	}

	/** Tells the watchers that session `sessionId` was opened from the store to resume, continue or fork it. */
	noteOpened(sessionId: string): void {
		for (const watcher of this.watchers) {
			try {
				watcher.opened?.(sessionId);
			} catch {
				// A watcher's failure is its own: the session opened.
			}
		}
	}

	/** Whether a holder has the backfill lease now: false, too, where no process has taken it yet. */
	async backfillLeased(): Promise<boolean> {
		try {
			const row = await this.database.get(
				`SELECT holder FROM ${this.tables.lease} WHERE name = 'backfill' AND expires_at > ${this.dialect.nowMs}`,
			);
			return row !== undefined;
		} catch {
			// No lease table: no process has taken the lease on this store.
			return false;
		}
	}

	async backlog(format: number, page: SessionSearchBacklogQuery = {}): Promise<SessionSearchBacklogPage> {
		const limit = Math.max(1, Math.min(page.limit ?? SEARCH_BACKLOG_PAGE, SEARCH_BACKLOG_PAGE));
		// A page of sessions by id, so each statement reads a bounded part of the sessions table however many it holds.
		const rows = await this.database.all<
			SqliteRow & {
				session_id: string;
				last_seq: number | bigint;
				modified_at: string;
				indexed_seq: number | bigint | null;
			}
		>(
			`SELECT s.id AS session_id, s.last_seq, s.modified_at,
				CASE WHEN st.format = ? AND st.revision LIKE 'g:%' THEN st.indexed_seq ELSE 0 END AS indexed_seq
			FROM (SELECT id, last_seq, modified_at FROM ${this.sessionTables.sessions} WHERE id > ? ORDER BY id LIMIT ?) s
			LEFT JOIN ${this.tables.state} st ON st.session_id = s.id
			ORDER BY s.id`,
			format,
			page.after ?? "",
			limit,
		);
		const items: SessionSearchBacklogItem[] = [];
		for (const row of rows) {
			const lastSeq = Number(row.last_seq);
			const indexedSeq = Number(row.indexed_seq ?? 0);
			if (lastSeq > 0 && indexedSeq !== lastSeq)
				items.push({
					sessionId: row.session_id,
					indexedSeq: Math.min(indexedSeq, lastSeq),
					lastSeq,
					modifiedAt: row.modified_at,
				});
		}
		return rows.length < limit ? { items } : { items, next: rows.at(-1)!.session_id };
	}

	async summary(format: number): Promise<SessionSearchIndexSummary> {
		const row = await this.database.get<
			SqliteRow & {
				sessions: number | bigint | string;
				entries: number | bigint | string;
				complete_sessions: number | bigint | string;
				indexed_entries: number | bigint | string;
			}
		>(
			`SELECT count(*) AS sessions, coalesce(sum(s.last_seq), 0) AS entries,
				coalesce(sum(CASE WHEN st.format = ? AND st.indexed_seq >= s.last_seq THEN 1 ELSE 0 END), 0) AS complete_sessions,
				coalesce(sum(CASE WHEN st.format = ? THEN CASE WHEN st.indexed_seq < s.last_seq THEN st.indexed_seq ELSE s.last_seq END ELSE 0 END), 0) AS indexed_entries
			FROM ${this.sessionTables.sessions} s LEFT JOIN ${this.tables.state} st ON st.session_id = s.id
			WHERE s.last_seq > 0`,
			format,
			format,
		);
		return {
			sessions: Number(row?.sessions ?? 0),
			entries: Number(row?.entries ?? 0),
			completeSessions: Number(row?.complete_sessions ?? 0),
			indexedEntries: Number(row?.indexed_entries ?? 0),
		};
	}

	async coverage(sessionId: string, format: number): Promise<SessionSearchCoverage | undefined> {
		const row = await (await this.reads(sessionId, true)).get<CoverageRow>(
			`SELECT s.last_seq, s.revision AS session_revision, st.sid, st.format, st.indexed_seq, st.revision AS generation
			FROM ${this.sessionTables.sessions} s
			LEFT JOIN ${this.tables.state} st ON st.session_id = s.id
			WHERE s.id = ?`,
			sessionId,
		);
		if (!row) return undefined;
		const lastSeq = Number(row.last_seq);
		if (row.sid === null) {
			return withCoverageMeta({ indexedSeq: 0, lastSeq }, newGeneration(), row.session_revision);
		}
		const indexedSeq = Number(row.indexed_seq);
		const generation = row.generation ?? "";
		if (Number(row.format) === format && indexedSeq <= lastSeq && generation.startsWith("g:")) {
			return withCoverageMeta({ indexedSeq, lastSeq }, generation, row.session_revision);
		}
		await this.database.transaction((tx) => this.forget(tx, sessionId), this.searchWrite(sessionId));
		return withCoverageMeta({ indexedSeq: 0, lastSeq }, newGeneration(), row.session_revision);
	}

	async extend(
		sessionId: string,
		format: number,
		afterSeq: number,
		throughSeq: number,
		texts: readonly SessionSearchText[],
		options?: SqlSearchExtendOptions,
	): Promise<boolean> {
		if (throughSeq >= SEQ_SPACE || throughSeq < afterSeq) return false;
		options?.signal?.throwIfAborted();
		const txOptions = this.searchWrite(sessionId);
		const { docs, oversizedSeqs } = prepareDocs(texts);
		const totalChars = docs.reduce((sum, doc) => sum + doc.text.length, 0);
		if (totalChars <= BATCH_CHARS) {
			const owed = mergeStepsFor(totalChars);
			let backlog = false;
			const extended = await this.writeTransaction(sessionId, async (tx) => {
				options?.signal?.throwIfAborted();
				if (!(await this.holdsLease(tx, options?.lease))) return false;
				const row = await tx.get<CoverageRow>(
					`SELECT s.last_seq, s.revision AS session_revision, st.sid, st.format, st.indexed_seq, st.revision AS generation, st.entry_id AS whole_seqs
					FROM ${this.sessionTables.sessions} s LEFT JOIN ${this.tables.state} st ON st.session_id = s.id
					WHERE s.id = ?`,
					sessionId,
				);
				if (!row || Number(row.last_seq) < throughSeq) return false;
				let sid: number;
				let activeGen: string;
				if (row.sid !== null) {
					if (Number(row.format) !== format || Number(row.indexed_seq) !== afterSeq) return false;
					if (options?.generation !== undefined && row.generation !== options.generation) return false;
					sid = Number(row.sid);
					activeGen = row.generation!;
				} else {
					if (afterSeq !== 0) return false;
					if (!startsIndex(row.session_revision, options)) return false;
					activeGen = options?.generation ?? newGeneration();
					const created = await tx.get<SqliteRow & { sid: number | bigint }>(
						`INSERT INTO ${this.tables.state} (session_id, format, indexed_seq, revision, entry_id) VALUES (?, ?, 0, ?, '') RETURNING sid`,
						sessionId,
						format,
						activeGen,
					);
					sid = Number(created!.sid);
				}
				if (sid > MAX_SID) return false;
				if (docs.length > 0) {
					const steps = Math.min(owed, MERGE_STEPS_PER_TRANSACTION);
					const runSequence = sequenceRunner(tx);
					if (runSequence !== undefined && this.engine.writeSequence !== undefined) {
						backlog = await this.engine.writeSequence(
							runSequence,
							this.tables,
							sid,
							docs,
							steps,
							options?.signal,
						);
					} else {
						backlog = await this.engine.merge(tx, this.tables, steps, options?.signal);
						await this.engine.insert(tx, this.tables, sid, docs, options?.signal);
					}
				}
				const nextWhole = mergeWholeSeqs(row.whole_seqs, oversizedSeqs);
				const updated = await tx.run(
					`UPDATE ${this.tables.state} SET indexed_seq = ?, entry_id = ? WHERE sid = ? AND session_id = ? AND format = ? AND indexed_seq = ? AND revision = ?`,
					throughSeq,
					nextWhole,
					sid,
					sessionId,
					format,
					afterSeq,
					activeGen,
				);
				return updated.changes === 1;
			});
			this.notePendingChars(totalChars);
			if (extended && backlog) await this.mergeBacklog(options, owed - MERGE_STEPS_PER_TRANSACTION);
			return extended;
		}
		const started = await this.writeTransaction(sessionId, async (tx) => {
			options?.signal?.throwIfAborted();
			if (!(await this.holdsLease(tx, options?.lease))) return undefined;
			const row = await tx.get<CoverageRow>(
				`SELECT s.last_seq, s.revision AS session_revision, st.sid, st.format, st.indexed_seq, st.revision AS generation, st.entry_id AS whole_seqs
				FROM ${this.sessionTables.sessions} s LEFT JOIN ${this.tables.state} st ON st.session_id = s.id
				WHERE s.id = ?`,
				sessionId,
			);
			if (!row || Number(row.last_seq) < throughSeq) return undefined;
			if (row.sid !== null) {
				if (Number(row.format) !== format || Number(row.indexed_seq) !== afterSeq) return undefined;
				if (options?.generation !== undefined && row.generation !== options.generation) return undefined;
				return { sid: Number(row.sid), generation: row.generation!, wholeSeqs: row.whole_seqs ?? "" };
			}
			if (afterSeq !== 0) return undefined;
			if (!startsIndex(row.session_revision, options)) return undefined;
			const generation = options?.generation ?? newGeneration();
			const created = await tx.get<SqliteRow & { sid: number | bigint }>(
				`INSERT INTO ${this.tables.state} (session_id, format, indexed_seq, revision, entry_id) VALUES (?, ?, 0, ?, '') RETURNING sid`,
				sessionId,
				format,
				generation,
			);
			return { sid: Number(created!.sid), generation, wholeSeqs: "" };
		});
		if (started === undefined || started.sid > MAX_SID) return false;
		const { sid, generation: activeGen, wholeSeqs } = started;
		await yieldTurn();
		const lockAndCheck = async (tx: SqliteExecutor): Promise<boolean> => {
			options?.signal?.throwIfAborted();
			if (!(await this.holdsLease(tx, options?.lease))) return false;
			const locked = await tx.run(
				`UPDATE ${this.tables.state} SET indexed_seq = indexed_seq WHERE sid = ? AND session_id = ? AND format = ? AND indexed_seq = ? AND revision = ?`,
				sid,
				sessionId,
				format,
				afterSeq,
				activeGen,
			);
			return locked.changes === 1;
		};
		for (let start = 0; start < docs.length; ) {
			options?.signal?.throwIfAborted();
			let end = start + 1;
			for (
				let chars = docs[start]!.text.length;
				end < docs.length && chars + docs[end]!.text.length <= BATCH_CHARS;
				end++
			)
				chars += docs[end]!.text.length;
			const batch = docs.slice(start, end);
			const batchChars = batch.reduce((sum, doc) => sum + doc.text.length, 0);
			const owed = mergeStepsFor(batchChars);
			const steps = Math.min(owed, MERGE_STEPS_PER_TRANSACTION);
			let backlog = false;
			const written = await this.database.transaction(async (tx) => {
				if (!(await lockAndCheck(tx))) return false;
				const runSequence = sequenceRunner(tx);
				if (runSequence !== undefined && this.engine.writeSequence !== undefined) {
					backlog = await this.engine.writeSequence(runSequence, this.tables, sid, batch, steps, options?.signal);
				} else {
					backlog = await this.engine.merge(tx, this.tables, steps, options?.signal);
					await this.engine.insert(tx, this.tables, sid, batch, options?.signal);
				}
				return true;
			}, txOptions);
			if (!written) return false;
			this.notePendingChars(batchChars);
			if (backlog) await this.mergeBacklog(options, owed - steps);
			start = end;
			await yieldTurn();
		}
		options?.signal?.throwIfAborted();
		const nextWhole = mergeWholeSeqs(wholeSeqs, oversizedSeqs);
		return this.database.transaction(async (tx) => {
			options?.signal?.throwIfAborted();
			const session = await tx.get<SqliteRow & { last_seq: number | bigint }>(
				`SELECT last_seq FROM ${this.sessionTables.sessions} WHERE id = ?`,
				sessionId,
			);
			if (!session || Number(session.last_seq) < throughSeq) return false;
			if (!(await this.holdsLease(tx, options?.lease))) return false;
			const published = await tx.run(
				`UPDATE ${this.tables.state} SET indexed_seq = ?, entry_id = ? WHERE sid = ? AND session_id = ? AND format = ? AND indexed_seq = ? AND revision = ?`,
				throughSeq,
				nextWhole,
				sid,
				sessionId,
				format,
				afterSeq,
				activeGen,
			);
			return published.changes === 1;
		}, txOptions);
	}

	/**
	 * Counts `chars` of search text a committed write added, and once `SEARCH_PENDING_MERGE_CHARS` of them have, starts a
	 * background merge of the pending list, which this write and the writes after it do not wait for. So no write merges
	 * the list inside its transaction, which holds the session's lock (PostgreSQL only).
	 */
	private notePendingChars(chars: number): void {
		if (this.engine.mergePending === undefined || !this.mayMerge || this.database.readOnly === true) return;
		this.pendingChars += chars;
		if (this.pendingChars < SEARCH_PENDING_MERGE_CHARS || this.merging !== undefined) return;
		this.pendingChars = 0;
		this.merging = this.engine
			.mergePending(this.database, this.dialect, this.tables)
			.then(
				(merged) => {
					if (!merged) this.mayMerge = false;
				},
				// A merge that failed, or that the database closing ended, leaves the list for the next merge or autovacuum.
				() => undefined,
			)
			.finally(() => {
				this.merging = undefined;
			});
	}

	/**
	 * Runs the merge steps a write still owes, `owed`, then, unless `options.mergeBacklog` is false, up to
	 * {@link MAX_MERGE_BACKLOG_WRITES} rounds more while every step finds work, each in a short transaction of its own;
	 * it stops as soon as a step finds nothing to merge.
	 */
	private async mergeBacklog(options: SqlSearchExtendOptions | undefined, owed: number): Promise<void> {
		const signal = options?.signal;
		let rounds =
			Math.ceil(Math.max(0, owed) / MERGE_STEPS_PER_TRANSACTION) +
			(options?.mergeBacklog === false ? 0 : MAX_MERGE_BACKLOG_WRITES);
		for (let left = Math.max(0, owed); rounds > 0; rounds--) {
			await yieldTurn();
			const steps = left > 0 ? Math.min(left, MERGE_STEPS_PER_TRANSACTION) : MERGE_STEPS_PER_WRITE;
			left -= steps;
			const more = await this.database.transaction((tx) => this.engine.merge(tx, this.tables, steps, signal), {
				retryTransientFailures: true,
			});
			if (!more) return;
		}
	}

	/**
	 * A write of the session `sessionId`'s index rows, in the domain of that session's index rather than the session's
	 * own: saves to the session, which take the session's domain, run beside it. A rewrite of the session, which forgets
	 * its index, takes this domain too ({@link writeLock}), so an index write commits wholly before the rewrite reads
	 * the index or starts after it commits, and its checks then see the rewrite. `delete` holds the whole database.
	 */
	private searchWrite(sessionId: string): SqliteTransactionOptions {
		return { retryTransientFailures: true, concurrency: { kind: "serial", domain: this.searchDomain(sessionId) } };
	}

	private searchDomain(sessionId: string): string {
		return `${this.tables.state}:${sessionId}`;
	}

	/**
	 * On PostgreSQL, the statement that takes, inside a transaction of the session's own domain, the advisory lock index
	 * writes of the session `sessionId` hold ({@link searchWrite}), keyed as the driver keys a domain's lock. A rewrite
	 * runs it before it touches the index. Undefined where transactions do not run beside each other.
	 */
	writeLock(sessionId: string): SqliteStatement | undefined {
		if (this.dialect.name !== "postgres") return undefined;
		return {
			sql: "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(CASE WHEN current_schema() = 'public' THEN '' ELSE current_schema() || ':' END || ?, 0)) IS NULL AS locked",
			params: [this.searchDomain(sessionId)],
		};
	}

	private async writeTransaction<T>(sessionId: string, body: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
		let prepared = this.writesPrepared;
		const result = await this.database.transaction(async (tx) => {
			if (!this.writesPrepared) {
				await this.engine.prepareWrites(tx, this.dialect, this.tables, this.sessionTables);
				prepared = true;
			}
			return body(tx);
		}, this.searchWrite(sessionId));
		if (prepared) this.writesPrepared = true;
		return result;
	}

	/**
	 * The SQL with which a page of sessions keeps those that may hold text with every literal of some set of `anyOf`, by
	 * the index for text format `format`. Each literal's test is the one `candidates` makes of an entry, so a session
	 * that `candidates` would give an entry of is kept. A literal's indexed rows are read once for the statement, up to
	 * {@link SESSION_FILTER_HITS} of them; a literal with more is tested in each session's own rows.
	 */
	sessionFilter(anyOf: readonly (readonly string[])[], format: number): SessionFilterSql {
		const covered: SqliteStatement = {
			sql: "(st.sid IS NOT NULL AND st.format = ? AND st.revision LIKE 'g:%' AND st.indexed_seq = w.last_seq)",
			params: [format],
		};
		const sets = normalizeSets(anyOf);
		const literals = [...new Set(sets.flat())];
		const hits = literals.map((literal) => this.engine.sessionHits(this.tables, literal));
		// A set left without a literal the index can look up, or more disjunction sets than the statement cap, gives
		// no session the index can rule out.
		if (
			sets.length === 0 ||
			sets.length !== anyOf.length ||
			sets.length > MAX_TERMS_PER_SET ||
			hits.some((hit) => hit === undefined)
		)
			return {
				ctes: [],
				covered,
				keep: { sql: "w.last_seq > 0", params: [] },
				listed: { sql: "1 = 1", params: [] },
				state: this.tables.state,
			};
		const ctes = hits.map((hit, index) => ({
			sql: `search_hits_${index} AS MATERIALIZED (${hit!.sql} LIMIT ?)`,
			params: [...hit!.params, SESSION_FILTER_HITS],
		}));
		const complete = (index: number) => `(SELECT count(*) FROM search_hits_${index}) < ?`;
		const params: SqliteValue[] = [...covered.params];
		const tests = sets.map((all) =>
			all
				.map((literal) => {
					const index = literals.indexOf(literal);
					const probe = this.engine.sessionProbe(this.tables, literal);
					params.push(SESSION_FILTER_HITS, ...probe.params);
					return `(CASE WHEN ${complete(index)} THEN st.sid IN (SELECT sid FROM search_hits_${index}) ELSE ${probe.sql} END)`;
				})
				.join(" AND "),
		);
		return {
			ctes,
			covered,
			keep: {
				sql: `(w.last_seq > 0 AND (NOT ${covered.sql} OR st.entry_id <> '' OR ${tests.map((test) => `(${test})`).join(" OR ")}))`,
				params,
			},
			listed: {
				sql: `(${literals.map((_, index) => complete(index)).join(" AND ")})`,
				params: literals.map(() => SESSION_FILTER_HITS),
			},
			state: this.tables.state,
		};
	}

	async candidates(
		sessionId: string,
		anyOf: readonly (readonly string[])[],
		fromSeq: number,
		toSeq: number,
		limit: number,
		generation?: string,
		signal?: AbortSignal,
	): Promise<readonly number[] | undefined> {
		signal?.throwIfAborted();
		if (anyOf.length === 0 || fromSeq > toSeq) return [];
		const stateStatement: SqliteStatement = {
			sql: `SELECT sid, indexed_seq, revision AS generation, entry_id AS whole_seqs FROM ${this.tables.state} WHERE session_id = ?`,
			params: [sessionId],
		};
		const sets = normalizeSets(anyOf);
		// More disjunction sets than the statement cap, or an unindexable branch beside indexable ones, cannot drop a
		// set without risking missed matches: fall back to a scan.
		if (sets.length > MAX_TERMS_PER_SET || (sets.length > 0 && sets.length !== anyOf.length)) return undefined;
		const cappedTo = Math.min(toSeq, SEQ_SPACE - 1);
		const sqlFrom = Math.max(0, fromSeq);
		// The index's rows, which appends to the session don't change: no wait for those in flight, which on a session
		// saved to many times a second would hold every window of a search. Any other write of the session in flight, such
		// as a replace that moves its text, is waited for, so the rows read match the entries the search then reads.
		const database = await this.reads(sessionId, false);
		if (sets.length === 0 || limit <= 0 || sqlFrom > cappedTo) {
			const state = await database.get<SearchStateRow>(stateStatement.sql, ...stateStatement.params);
			signal?.throwIfAborted();
			if (!state) return generation !== undefined ? undefined : [];
			const indexedSeq = Number(state.indexed_seq);
			if (generation !== undefined && (state.generation !== generation || indexedSeq < toSeq)) {
				return undefined;
			}
			const through = Math.min(cappedTo, indexedSeq);
			if (fromSeq > through) return [];
			const wholeSeqs = parseWholeSeqs(state.whole_seqs).filter((seq) => seq >= fromSeq && seq <= through);
			return mergeCandidateSeqs([], wholeSeqs, limit);
		}
		const firstWindow = this.engine.firstCandidatesWindow(this.tables, sessionId, sets, sqlFrom, cappedTo, limit);
		try {
			const initial = await database.transaction<{
				readonly state: SearchStateRow | undefined;
				readonly rows: readonly SeqRow[];
			}>(
				async (tx) => {
					const state = await tx.get<SearchStateRow>(stateStatement.sql, ...stateStatement.params);
					if (!state) return { state, rows: [] };
					const indexedSeq = Number(state.indexed_seq);
					if (generation !== undefined && (state.generation !== generation || indexedSeq < toSeq)) {
						return { state, rows: [] };
					}
					if (fromSeq > Math.min(cappedTo, indexedSeq)) return { state, rows: [] };
					const rows = await tx.all<SeqRow>(firstWindow.sql, ...firstWindow.params);
					return { state, rows };
				},
				{ readOnly: true, retryTransientFailures: true, leading: [stateStatement, firstWindow], leadingOnly: true },
			);
			signal?.throwIfAborted();
			const { state } = initial;
			if (!state) return generation !== undefined ? undefined : [];
			const indexedSeq = Number(state.indexed_seq);
			if (generation !== undefined && (state.generation !== generation || indexedSeq < toSeq)) {
				return undefined;
			}
			const through = Math.min(cappedTo, indexedSeq);
			if (fromSeq > through) return [];
			const engineSeqs = await this.engine.candidatesFromFirstWindow(
				database,
				this.tables,
				Number(state.sid),
				sets,
				sqlFrom,
				through,
				limit,
				initial.rows,
				signal,
			);
			signal?.throwIfAborted();
			const wholeSeqs = parseWholeSeqs(state.whole_seqs).filter((seq) => seq >= fromSeq && seq <= through);
			return mergeCandidateSeqs(engineSeqs, wholeSeqs, limit);
		} catch (error) {
			if (!signal?.aborted && isSearchQueryShapeError(error)) return undefined;
			throw error;
		}
	}
}

/** How much of a store's history the search index covers, and whether a process is catching up the rest now. */
export interface SearchIndexCoverage extends SessionSearchIndexSummary {
	readonly backgroundIndexing: "running" | "paused" | "idle";
}

/**
 * How much of the history in `database`, with table prefix `prefix`, the search index for text format `format` covers,
 * read without changing anything, as `atomic storage status` shows it. Undefined where no session was saved there yet.
 */
export async function readSearchIndexCoverage(
	database: SqliteDatabase,
	prefix: string | undefined,
	format: number,
): Promise<SearchIndexCoverage | undefined> {
	const dialect = dialectOf(database);
	const tables = renderStorageIdentifiers("sessions", SESSION_SEARCH_TABLES, prefix);
	const { sessions } = renderStorageIdentifiers("sessions", { sessions: "sessions" }, prefix);
	const exists = async (table: string) => {
		const probe = dialect.tableExists(table);
		return (await database.get(probe.sql, ...probe.params)) !== undefined;
	};
	if (!(await exists(sessions))) return undefined;
	const indexed = await exists(tables.state);
	const row = await database.get<
		SqliteRow & {
			sessions: number | bigint | string;
			entries: number | bigint | string;
			complete_sessions: number | bigint | string;
			indexed_entries: number | bigint | string;
		}
	>(
		indexed
			? `SELECT count(*) AS sessions, coalesce(sum(s.last_seq), 0) AS entries,
				coalesce(sum(CASE WHEN st.format = ? AND st.indexed_seq >= s.last_seq THEN 1 ELSE 0 END), 0) AS complete_sessions,
				coalesce(sum(CASE WHEN st.format = ? THEN CASE WHEN st.indexed_seq < s.last_seq THEN st.indexed_seq ELSE s.last_seq END ELSE 0 END), 0) AS indexed_entries
				FROM ${sessions} s LEFT JOIN ${tables.state} st ON st.session_id = s.id WHERE s.last_seq > 0`
			: `SELECT count(*) AS sessions, coalesce(sum(last_seq), 0) AS entries, 0 AS complete_sessions, 0 AS indexed_entries
				FROM ${sessions} WHERE last_seq > 0`,
		...(indexed ? [format, format] : []),
	);
	const lease = (await exists(tables.lease))
		? await database.get<SqliteRow & { holder: string }>(
				`SELECT holder FROM ${tables.lease} WHERE name = 'backfill' AND expires_at > ${dialect.nowMs}`,
			)
		: undefined;
	const paused =
		lease !== undefined &&
		(await database.get(
			`SELECT holder FROM ${tables.lease} WHERE name = 'backfill:paused' AND holder = ? AND expires_at > ${dialect.nowMs}`,
			lease.holder,
		)) !== undefined;
	return {
		sessions: Number(row?.sessions ?? 0),
		entries: Number(row?.entries ?? 0),
		completeSessions: Number(row?.complete_sessions ?? 0),
		indexedEntries: Number(row?.indexed_entries ?? 0),
		backgroundIndexing: lease === undefined ? "idle" : paused ? "paused" : "running",
	};
}
