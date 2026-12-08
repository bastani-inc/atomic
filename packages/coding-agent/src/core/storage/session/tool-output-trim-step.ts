import type { SessionEntry } from "../../session-manager-types.ts";
import { sessionOpenMarkerRuns } from "../../session-open-markers.js";
import type { SqliteDatabase, SqliteExecutor, SqliteRow, SqliteTransactionOptions } from "../database.js";
import { dialectOf, type StorageDialect } from "../dialect.js";
import { renderStorageIdentifiers } from "../prefix.js";
import type { StorageCleanupContext, StorageCleanupStep, StorageCleanupStepResult } from "../storage-cleanup.js";
import { sessionForkTables } from "./fork-schema.js";
import { inJsonList } from "./json-list.js";
import {
	hasActiveSessionOpenTrimFence,
	postgresRoleMayAlter,
	postgresSessionOpenExclusiveLock,
	renderSessionOpenTrimFenceTrigger,
} from "./session-open-fence.js";
import { SESSION_SEARCH_TABLES, SqlSessionSearchIndex } from "./session-search-index.js";
import { sessionWriteTransaction } from "./session-transactions.js";
import { SESSION_PRESENCE_TABLES, SESSION_TABLES, storedEntry } from "./sql-session-store.js";
import { TRIM_MIN_CHARS, trimToolResultEntry } from "./tool-output-trim.js";

const DAY_MS = 24 * 60 * 60_000;
/** The most entries one transaction trims: a session with more is trimmed in several, each checked anew. */
const TRIM_BATCH_ENTRIES = 32;
/** The most bytes of stored entries one transaction reads, so it holds the store's write lock briefly. */
const TRIM_BATCH_BYTES = 16 * 1024 * 1024;
/** How long one PostgreSQL trim batch waits for a session's locks, instead of inheriting VACUUM's multi-hour timeout. */
const TRIM_LOCK_WAIT_MS = 30_000;
/** How many times a batch retries when new sharing forks appear before its row lock settles. */
const MAX_READER_RETRIES = 16;
/**
 * Minimum sessions schema version required before trimming tool output on PostgreSQL. Schema version 3 predates 0.11.0
 * (0.10.11+ also reads it), so upgrading every machine to 0.11.0 is an operator prerequisite backed by this check and
 * live pre-0.11.0 open-marker detection.
 */
const MIN_POSTGRES_TRIM_SCHEMA_VERSION = 3;

/** Committed trim totals before a mid-cleanup safety stop. */
export interface ToolOutputTrimPartial {
	readonly sessions: number;
	readonly results: number;
	readonly bytesFreed: number;
	readonly sessionsInUse: number;
}

/** Refusal or mid-run safety stop raised when a PostgreSQL store is not safe to trim. */
export class ToolOutputTrimRefusedError extends Error {
	readonly reason: "older-schema" | "older-build" | "missing-fence";
	/** Present when earlier batches already committed before the safety stop fired. */
	readonly partial?: ToolOutputTrimPartial;

	constructor(
		reason: "older-schema" | "older-build" | "missing-fence",
		message: string,
		options?: ErrorOptions & { readonly partial?: ToolOutputTrimPartial },
	) {
		super(message, options);
		this.name = "ToolOutputTrimRefusedError";
		this.reason = reason;
		if (options?.partial !== undefined) this.partial = options.partial;
	}
}

/**
 * Whether an open-session marker comes from a build older than 0.11.0 (including `0.11.0-alpha.1/2`, pre-change `0.0.0`
 * development builds without `+trim-fence`, and rows with no recorded version or `schema_version < 3`).
 */
export function isBuildOlderThanPostgresTrim(
	build: string | null | undefined,
	schemaVersion: number | bigint | null | undefined,
): boolean {
	if (
		schemaVersion === null ||
		schemaVersion === undefined ||
		Number(schemaVersion) < MIN_POSTGRES_TRIM_SCHEMA_VERSION
	)
		return true;
	if (build === null || build === undefined || build.trim() === "") return true;
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(build.trim());
	if (match === null) return true;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	const prerelease = match[4];
	const buildMeta = match[5];
	// Development checkouts (0.0.0) are admitted only when they carry explicit reader-fencing build metadata.
	if (major === 0 && minor === 0 && patch === 0 && prerelease === undefined)
		return !buildMeta?.split(".").includes("trim-fence");
	if (major !== 0) return major < 0;
	if (minor !== 11) return minor < 11;
	if (patch === 0 && prerelease !== undefined) return true;
	return false;
}

const MAX_REFUSAL_FIELD_CHARS = 80;
const MAX_REFUSAL_HOLDERS = 10;

/**
 * Renders database-supplied diagnostic text as bounded single-line text without terminal control sequences, Unicode
 * line/paragraph separators, or bidirectional formatting controls.
 */
function safeDiagnosticText(value: string, maxChars = MAX_REFUSAL_FIELD_CHARS): string {
	const withoutAnsi = value.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
	const withoutBidi = withoutAnsi.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
	const cleaned = withoutBidi.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").trim();
	if (cleaned.length === 0) return "<empty>";
	return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
}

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
 * entry change. On PostgreSQL, each batch locks the session and its sharing forks in strict order (search index,
 * sessions rows `FOR UPDATE`, exclusive open-marker advisory locks matching `SqlSessionOpenMarkers.put`'s shared lock).
 * A transaction trims a bounded batch of one session's entries: a cleanup stopped at any point leaves every entry whole
 * or trimmed. The transaction that trims a session's entries also drops the session's history search index, which the
 * catch-up builds again from what the session now holds.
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
		const dialect = dialectOf(database);
		const tables = tablesOf(context.prefix);
		if (!(await tableExists(database, dialect, tables.sessions)))
			return { count: 0, bytes: 0, sessions: 0, inUse: 0 };
		const searchTables = renderStorageIdentifiers("sessions", SESSION_SEARCH_TABLES, context.prefix);
		const place: TrimPlace = {
			tables,
			dialect,
			expected: new Map(
				[...(options.only ?? new Map<string, { revision: string }>())].map(([id, { revision }]) => [id, revision]),
			),
			searchState: searchTables.state,
			prefix: context.prefix,
			searchIndex: undefined,
		};
		if (dialect.name === "postgres") {
			await assertPostgresTrimCompatible(database, place);
			if (write) await ensurePostgresOpenTrimFence(database, place);
		}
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
			let trim: SessionTrim;
			try {
				trim = await trimSession(database, place, id, cutoffMs, write, only, counted);
			} catch (error) {
				if (error instanceof ToolOutputTrimRefusedError) {
					const partial = error.partial;
					const totalResults = results + (partial?.results ?? 0);
					const totalBytes = bytesFreed + (partial?.bytesFreed ?? 0);
					const totalSessions = trimmedSessions + (partial !== undefined && partial.results > 0 ? 1 : 0);
					const totalInUse = inUse + (partial?.sessionsInUse ?? 0);
					if (totalResults > 0) {
						const detail = error.message.replace(/\s*Nothing changed\.$/, "");
						throw new ToolOutputTrimRefusedError(
							error.reason,
							`Stopped trimming tool output on PostgreSQL after trimming ${totalResults.toLocaleString("en-US")} tool ${totalResults === 1 ? "result" : "results"} in ${totalSessions.toLocaleString("en-US")} ${totalSessions === 1 ? "session" : "sessions"}; no further sessions were trimmed. ${detail}`,
							{
								cause: error,
								partial: {
									sessions: totalSessions,
									results: totalResults,
									bytesFreed: totalBytes,
									sessionsInUse: totalInUse,
								},
							},
						);
					}
				}
				throw error;
			}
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
async function tableExists(executor: SqliteExecutor, dialect: StorageDialect, table: string): Promise<boolean> {
	const probe = dialect.tableExists(table);
	return (await executor.get(probe.sql, ...probe.params)) !== undefined;
}

/** Forks whose segments read entries stored by `sessionId`, sorted by session id. */
async function readForkReaders(tx: SqliteExecutor, place: TrimPlace, sessionId: string): Promise<string[]> {
	if (!(await tableExists(tx, place.dialect, place.tables.forkSegments))) return [];
	const rows = await tx.all<SqliteRow & { session_id: string }>(
		`SELECT DISTINCT session_id FROM ${place.tables.forkSegments} WHERE source_id = ? AND session_id <> ? ORDER BY session_id`,
		sessionId,
		sessionId,
	);
	return rows.map((row) => String(row.session_id));
}

/**
 * Whether any session in `sessionIds` (the session itself and every fork reading its entries) is open in a process that
 * runs. A store without the table of open sessions can't tell, so every session in it counts as in use.
 */
async function readInUse(tx: SqliteExecutor, place: TrimPlace, sessionIds: readonly string[]): Promise<boolean> {
	const { tables, dialect } = place;
	// Read in the transaction: a store's open can add these tables, and a fork, at any time.
	if (!(await tableExists(tx, dialect, tables.open))) return true;
	const now = dialect.nowMs;
	const markers = await tx.all<SqliteRow & { token: string; pid: number; host: string; age_ms: number }>(
		`SELECT token, pid, host, ${now} - heartbeat_at AS age_ms FROM ${tables.open} WHERE ${inJsonList(dialect, "session_id")}`,
		JSON.stringify(sessionIds),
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

type RevisionUpdate = readonly [id: string, before: string, next: string];

type BatchOutcome =
	| { readonly kind: "in-use" }
	| { readonly kind: "index" }
	| { readonly kind: "retry-readers"; readonly readers: readonly string[] }
	| {
			readonly kind: "done";
			readonly results: number;
			readonly bytesFreed: number;
			readonly throughSeq?: number;
			readonly revisionUpdates: readonly RevisionUpdate[];
	  };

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
	const isPostgres = place.dialect.name === "postgres";
	if (!write) {
		// A preview reads the session in one snapshot (REPEATABLE READ on PostgreSQL), so what it counts belongs to one
		// revision of it.
		const done = await database.transaction(
			async (tx) => {
				const readers = await readForkReaders(tx, place, sessionId);
				const affected = [...new Set([sessionId, ...readers])].sort();
				if (await readInUse(tx, place, affected)) return undefined;
				const localCounted = counted === undefined ? undefined : { revision: "", seqs: new Set<number>() };
				let afterSeq = 0;
				let results = 0;
				let bytesFreed = 0;
				for (;;) {
					const batch = await trimBatch(
						tx,
						place,
						sessionId,
						afterSeq,
						cutoffMs,
						false,
						undefined,
						localCounted,
						affected,
					);
					results += batch.results;
					bytesFreed += batch.bytesFreed;
					if (batch.throughSeq === undefined) return { results, bytesFreed, counted: localCounted };
					afterSeq = batch.throughSeq;
				}
			},
			{ readOnly: true, retryTransientFailures: true },
		);
		if (done === undefined) return { results: 0, bytesFreed: 0, inUse: true };
		if (counted !== undefined && done.counted !== undefined) {
			counted.revision = done.counted.revision;
			for (const seq of done.counted.seqs) counted.seqs.add(seq);
		}
		return { results: done.results, bytesFreed: done.bytesFreed, inUse: false };
	}
	let knownReaders: readonly string[] = isPostgres ? await readForkReaders(database, place, sessionId) : [];
	let readerRetries = 0;
	let afterSeq = 0;
	let results = 0;
	let bytesFreed = 0;
	const writeOptions: SqliteTransactionOptions = isPostgres
		? { ...sessionWriteTransaction(place.tables.sessions, sessionId), lockWaitMs: TRIM_LOCK_WAIT_MS }
		: {};
	for (;;) {
		await openSearchIndexIfMade(database, place);
		let done: BatchOutcome;
		try {
			done = await database.transaction<BatchOutcome>(async (tx) => {
				if (!isPostgres) {
					const readers = await readForkReaders(tx, place, sessionId);
					const affected = [...new Set([sessionId, ...readers])].sort();
					if (await readInUse(tx, place, affected)) return { kind: "in-use" };
					// An index made since the check above needs opening first: this batch waits for it.
					if (place.searchIndex === undefined && (await tableExists(tx, place.dialect, place.searchState)))
						return { kind: "index" };
					const batch = await trimBatch(tx, place, sessionId, afterSeq, cutoffMs, true, only, undefined, affected);
					return { kind: "done", ...batch };
				}
				// PostgreSQL strict lock hierarchy (no cycles with openMarkers.put, replace, delete, createFork, extend):
				// 1. sessionWriteTransaction (domain sessions:sessionId) taken by begin
				// 2. searchIndex.writeLock(id) in ascending id order
				// 3. sessions rows FOR UPDATE in ascending id order (blocks concurrent createFork)
				// 4. exclusive open-marker advisory locks in ascending id order (serializes with openMarkers.put)
				const targets = [...new Set([sessionId, ...knownReaders])].sort();
				const targetSet = new Set(targets);
				if (place.searchIndex !== undefined) {
					for (const id of targets) {
						const lock = place.searchIndex.writeLock(id);
						if (lock !== undefined) await tx.get(lock.sql, ...lock.params);
					}
				}
				const lockedRows = await tx.all<SqliteRow & { id: string }>(
					`SELECT id FROM ${place.tables.sessions} WHERE ${inJsonList(place.dialect, "id")} ORDER BY id${place.dialect.lockClause("update")}`,
					JSON.stringify(targets),
				);
				if (!lockedRows.some((row) => String(row.id) === sessionId))
					return { kind: "done", results: 0, bytesFreed: 0, revisionUpdates: [] };
				// With sessionId locked FOR UPDATE, no new fork of sessionId can commit before this transaction ends.
				const readers = await readForkReaders(tx, place, sessionId);
				if (readers.some((reader) => !targetSet.has(reader))) return { kind: "retry-readers", readers };
				if (!(await tableExists(tx, place.dialect, place.tables.open))) return { kind: "in-use" };
				// Hold ROW EXCLUSIVE on session_open while verifying the trigger is enabled: ROW EXCLUSIVE allows ordinary
				// concurrent SELECT/INSERT/UPDATE/DELETE marker operations while conflicting with SHARE ROW EXCLUSIVE
				// (ALTER TABLE ... DISABLE TRIGGER / DROP TRIGGER), so maintenance cannot disable the fence mid-batch.
				await tx.exec(`LOCK TABLE ${place.tables.open} IN ROW EXCLUSIVE MODE`);
				if (!(await hasActiveSessionOpenTrimFence(tx, place.dialect, place.tables.open)))
					throw new ToolOutputTrimRefusedError("missing-fence", openTrimFenceMissingMessage(place.tables.open));
				const affected = [...new Set([sessionId, ...readers])].sort();
				for (const id of affected) {
					const lock = postgresSessionOpenExclusiveLock(place.tables.open, id);
					await tx.get(lock.sql, ...lock.params);
				}
				await assertPostgresTrimCompatible(tx, place);
				if (await readInUse(tx, place, affected)) return { kind: "in-use" };
				if (place.searchIndex === undefined && (await tableExists(tx, place.dialect, place.searchState)))
					return { kind: "index" };
				const batch = await trimBatch(tx, place, sessionId, afterSeq, cutoffMs, true, only, undefined, affected);
				return { kind: "done", ...batch };
			}, writeOptions);
		} catch (error) {
			if (error instanceof ToolOutputTrimRefusedError && results > 0) {
				throw new ToolOutputTrimRefusedError(error.reason, error.message, {
					cause: error,
					partial: { sessions: 1, results, bytesFreed, sessionsInUse: 0 },
				});
			}
			throw error;
		}
		if (done.kind === "in-use") return { results, bytesFreed, inUse: true };
		if (done.kind === "index") continue;
		if (done.kind === "retry-readers") {
			knownReaders = done.readers;
			if (++readerRetries > MAX_READER_RETRIES) return { results, bytesFreed, inUse: true };
			continue;
		}
		for (const [id, before, next] of done.revisionUpdates) {
			if (place.expected.get(id) === before) place.expected.set(id, next);
		}
		results += done.results;
		bytesFreed += done.bytesFreed;
		if (done.throughSeq === undefined) return { results, bytesFreed, inUse: false };
		afterSeq = done.throughSeq;
	}
}

/** Error raised when PostgreSQL lacks the open-marker trim fence trigger that protects mixed-version stores. */
function openTrimFenceMissingMessage(openTable: string): string {
	return `This PostgreSQL store is missing the open-session trim fence trigger on ${openTable} and this role can't install it; run "atomic storage migrate" as the schema owner before trimming tool output. Nothing changed.`;
}

/**
 * Checks PostgreSQL trim prerequisites: requires sessions `schema_version >= 3` and refuses while any live
 * `session_open` row reports a build older than `0.11.0` (including `0.11.0-alpha.1/2` or missing build metadata).
 * Because schema version 3 predates 0.11.0 (0.10.11+ also reads it), upgrading every machine to 0.11.0 remains an
 * operator prerequisite; live marker detection catches active pre-0.11.0 readers.
 */
async function assertPostgresTrimCompatible(executor: SqliteExecutor, place: TrimPlace): Promise<void> {
	const { tables, dialect } = place;
	const versionRow = (await tableExists(executor, dialect, tables.meta))
		? await executor.get<SqliteRow & { version: number | bigint | null }>(
				`SELECT max(schema_version) AS version FROM ${tables.meta}`,
			)
		: undefined;
	const schemaVersion = versionRow?.version == null ? undefined : Number(versionRow.version);
	if (schemaVersion === undefined || schemaVersion < MIN_POSTGRES_TRIM_SCHEMA_VERSION) {
		throw new ToolOutputTrimRefusedError(
			"older-schema",
			`Cannot trim tool output on PostgreSQL while sessions schema version is ${schemaVersion ?? "unknown"} (requires ${MIN_POSTGRES_TRIM_SCHEMA_VERSION} or newer). Upgrade every machine that opens this store to 0.11.0 and run "atomic storage migrate" before trimming tool output on PostgreSQL. Nothing changed.`,
		);
	}
	if (!(await tableExists(executor, dialect, tables.open))) return;
	const rows = await executor.all<
		SqliteRow & {
			session_id: string;
			token: string;
			pid: number | bigint;
			host: string;
			age_ms: number | bigint;
			schema_version: number | bigint | null;
			build: string | null;
		}
	>(
		`SELECT session_id, token, pid, host, ${dialect.nowMs} - heartbeat_at AS age_ms, schema_version, build
		 FROM ${tables.open}
		 ORDER BY session_id, host, pid`,
	);
	const older: string[] = [];
	for (const row of rows) {
		if (!isBuildOlderThanPostgresTrim(row.build, row.schema_version)) continue;
		const live = await sessionOpenMarkerRuns({
			token: row.token,
			pid: Number(row.pid),
			host: row.host,
			ageMs: Number(row.age_ms),
		});
		if (!live) continue;
		const session = safeDiagnosticText(String(row.session_id));
		const host = safeDiagnosticText(String(row.host));
		const label =
			row.build !== null && row.build.trim() !== "" ? safeDiagnosticText(row.build) : "earlier than 0.11.0";
		older.push(`${session} (build ${label}, pid ${Number(row.pid)} on ${host})`);
	}
	if (older.length > 0) {
		const listed =
			older.length <= MAX_REFUSAL_HOLDERS
				? older.join(", ")
				: `${older.slice(0, MAX_REFUSAL_HOLDERS).join(", ")}, and ${older.length - MAX_REFUSAL_HOLDERS} more`;
		throw new ToolOutputTrimRefusedError(
			"older-build",
			`Cannot trim tool output on PostgreSQL while an older Atomic build has a session open: ${listed}. Upgrade every machine that opens this store to 0.11.0 before trimming tool output on PostgreSQL. Nothing changed.`,
		);
	}
}

/**
 * Ensures PostgreSQL's open-marker trim fence trigger is installed and enabled before trimming, so compatible older
 * clients inserting directly into `session_open` also take the shared session advisory lock. Fails closed when the
 * trigger is absent and this role cannot install it.
 */
async function ensurePostgresOpenTrimFence(database: SqliteDatabase, place: TrimPlace): Promise<void> {
	if (!(await tableExists(database, place.dialect, place.tables.open))) return;
	if (await hasActiveSessionOpenTrimFence(database, place.dialect, place.tables.open)) return;
	// Only the table's owner may install it: a runtime role is refused before any DDL (#8016).
	if (!(await postgresRoleMayAlter(database, place.dialect, place.tables.open)))
		throw new ToolOutputTrimRefusedError("missing-fence", openTrimFenceMissingMessage(place.tables.open));
	try {
		await database.transaction(
			async (tx) => {
				if (await hasActiveSessionOpenTrimFence(tx, place.dialect, place.tables.open)) return;
				await tx.exec(renderSessionOpenTrimFenceTrigger(place.dialect, place.tables.open));
			},
			{ retryTransientFailures: true, lockWaitMs: TRIM_LOCK_WAIT_MS },
		);
	} catch (cause) {
		throw new ToolOutputTrimRefusedError("missing-fence", openTrimFenceMissingMessage(place.tables.open), { cause });
	}
	if (!(await hasActiveSessionOpenTrimFence(database, place.dialect, place.tables.open)))
		throw new ToolOutputTrimRefusedError("missing-fence", openTrimFenceMissingMessage(place.tables.open));
}

/**
 * Opens the store's history search index, if it has one now and the step hasn't opened it yet. An index that exists but
 * can't be opened stops the trim: trimming without dropping it would leave it wrong.
 */
async function openSearchIndexIfMade(database: SqliteDatabase, place: TrimPlace): Promise<void> {
	if (place.searchIndex !== undefined || !(await tableExists(database, place.dialect, place.searchState))) return;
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
	affectedIds: readonly string[],
): Promise<{
	readonly results: number;
	readonly bytesFreed: number;
	readonly throughSeq?: number;
	readonly revisionUpdates: readonly RevisionUpdate[];
}> {
	const { tables, dialect } = place;
	// A trim someone agreed to after a preview reaches only a session that hasn't changed since but by this trim: a
	// rewrite may have put other entries at the seqs the preview counted.
	const revision = (
		await tx.get<SqliteRow & { revision: string }>(`SELECT revision FROM ${tables.sessions} WHERE id = ?`, sessionId)
	)?.revision;
	if (revision === undefined || (only !== undefined && revision !== place.expected.get(sessionId)))
		return { results: 0, bytesFreed: 0, revisionUpdates: [] };
	if (counted !== undefined) {
		if (counted.revision !== "" && counted.revision !== revision)
			throw new Error(`Session ${sessionId} changed while previewing tool output to trim.`);
		counted.revision = revision;
	}
	const entryBytes = dialect.textByteLength("entry_json");
	// An inline entry that can't hold a text long enough to trim, or isn't a tool result, is never read: its UTF-8 bytes
	// are at least its UTF-16 code units. A message stored in chunks is read whole, since only its JSON says its role.
	const rows = await tx.all<CandidateRow>(
		`SELECT seq, chunks, CASE WHEN chunks = 0 THEN ${entryBytes} ELSE
				(SELECT sum(length(data)) FROM ${tables.entryChunks} c WHERE c.session_id = e.session_id AND c.seq = e.seq) END AS bytes
			FROM ${tables.entries} e
			WHERE session_id = ? AND seq > ? AND ${dialect.jsonText("entry_json", "type")} = 'message' AND (
				(chunks = 0 AND ${entryBytes} > ? AND ${dialect.jsonText("entry_json", "message", "role")} = 'toolResult')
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
		return { results, bytesFreed, revisionUpdates: [], ...(full && throughSeq !== undefined ? { throughSeq } : {}) };
	// The trimmed text is new text. The session, and every fork that reads its entries, gets a new revision, as any
	// write gives it: an indexer that read their entries before this trim names the old revision when it writes, and is
	// refused. Their history search index goes too, in the same transaction, so searches read them until the catch-up
	// indexes them again, and find what they now hold.
	const revisionUpdates: RevisionUpdate[] = [];
	for (const id of affectedIds) {
		await place.searchIndex?.forget(tx, id);
		const next = newRevision();
		const before = (
			await tx.get<SqliteRow & { revision: string }>(`SELECT revision FROM ${tables.sessions} WHERE id = ?`, id)
		)?.revision;
		await tx.run(`UPDATE ${tables.sessions} SET revision = ? WHERE id = ?`, next, id);
		// Record revision changes to apply only after commit (retries never observe uncommitted updates).
		if (before !== undefined) revisionUpdates.push([id, before, next]);
	}
	return {
		results,
		bytesFreed,
		revisionUpdates,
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
