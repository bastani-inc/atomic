import type { SessionEntry } from "../../session-manager-types.ts";
import {
	type LegacyBackgroundSweepOptions,
	type LegacySqlSweepResult,
	sweepLegacySessionInSql,
	sweepLegacySnapshotsBackgroundInSql,
} from "../../snapshots/legacy-cleanup.js";
import { createLegacySqlSweepAdapter } from "../../snapshots/legacy-sql-adapter.js";
import {
	cancelStoreBackgroundLegacySweep,
	storeBackgroundLegacySweepSignal,
} from "../../snapshots/legacy-sweep-stores.js";
import { ensureTableFillfactor, storageSchemaCurrent, transactionFinisher } from "../added-exports.js";
import {
	MAX_SEQUENCE_REQUEST_STATEMENTS,
	noteStorageSchemaTables,
	refreshStorageSchemaCatalog,
} from "../added-exports-0-10-11.js";
import type {
	SqliteDatabase,
	SqliteExecutor,
	SqliteRow,
	SqliteStatement,
	SqliteTransactionOptions,
	SqliteValue,
} from "../database.js";
import { dialectOf, postgresJsonb, type StorageDialect } from "../dialect.js";
import { SessionBlobError, StorageError, StorageInvalidTextError, StorageSchemaVersionError } from "../errors.js";
import { fencedPath } from "../fenced-paths.js";
import * as migrations from "../migrations.js";
import { ensureStorageSchema, withShortSchemaLockWaits } from "../migrations.js";
import { renderStorageIdentifiers, storageMigrationTable, validateStoragePrefix } from "../prefix.js";
import { assertStorageSchemaVersion, assertStoredSchemaVersion } from "../schema.js";
import { type StorageSchemaCatalog, schemaCatalogOf, withStorageSchemaCatalog } from "../schema-catalog.js";
import { flushStorageSchemaSetups, queueSqliteSchemaSetup } from "../sqlite-open-batch.js";
import { applyStorageMigrationsTogether, statementBatch } from "../statement-batches.js";
import { sequenceRunner } from "../statement-sequence.js";
import { sha256Hex } from "./blob-hash.js";
import { bindChatEpoch } from "./chat-records.js";
import {
	ensureSessionEntryLinksSchema,
	FORK_LINK_CHAIN_ROWS,
	type ForkLinkRow,
	type ForkLinkWrites,
	forkLinkWrites,
	legacyForkLinksTriggerName,
	type SessionEntryLinks,
	sessionEntryLinks,
	sessionLinkTables,
} from "./entry-links.js";
import {
	SessionConflictError,
	SessionExistsError,
	SessionIdMismatchError,
	SessionNotFoundError,
	StorageUnavailableError,
	StoreClosedError,
} from "./errors.js";
import {
	detachForkChildren,
	type ForkDetachOptions,
	type ForkDetachReport,
	noteForkCopyRefusal,
	resumeForkDetaches,
} from "./fork-detach.js";
import { forkDetachHost } from "./fork-detach-host.js";
import { type ForkLineageTables, ForkSegmentRuns, forkLineageWrite, forkSegmentInserts } from "./fork-lineage.js";
import {
	createOverTombstoneWithin,
	deleteForkedSessionWithin,
	ForkReadersMoved,
	forkPinReads,
	readForkPins,
	replaceForkedSessionWithin,
} from "./fork-pins.js";
import {
	type CountedStatement,
	type ForkBlobCopy,
	ForkRowRuns,
	forkBlobCopy,
	incompleteEntryRead,
} from "./fork-row-copy.js";
import {
	createSharedHistoryTables,
	type SessionForkTables,
	sessionForkTables,
	sharedHistoryTablesScript,
} from "./fork-schema.js";
import { assertForkSegments, type ForkSegment, prefixForkSegments } from "./fork-segments.js";
import { tryCleanupForkStaging } from "./fork-staging-maintenance.js";
import { forkStoreRelation, nativeForkReader, registerForkScope } from "./fork-store-scope.js";
import {
	FORK_VIEW_END,
	type ForkView,
	type ForkViewTables,
	forkView,
	forkViewOf,
	forkViewParams,
	withForkViews,
} from "./fork-view.js";
import type { OmittedForkRecord } from "./fork-window.js";
import { announceHistoryLoad, hasHistoryLoadObserver } from "./history-load-observer.ts";
import { registerHistorySnapshot } from "./history-snapshot.js";
import { inJsonList } from "./json-list.js";
import {
	LaterSessionParents,
	pairedForkEntry,
	type RepairedSessionEntries,
	repairAppendedSessionParents,
	repairedWriteResult,
	repairSessionParentWrites,
	SessionDuplicateEntryError,
	SessionInvalidParentError,
	SessionParentIndex,
	SessionParentRepairer,
	validateSessionParentWrites,
} from "./parent-links.js";
import {
	POSTGRES_SCOPED_LOCK_KEY_SQL,
	postgresRoleMayAlter,
	registerSqlSessionStoreOpenInfo,
	renderSessionOpenTrimFenceTrigger,
	sessionOpenLockDomain,
} from "./session-open-fence.js";
import {
	SESSION_PAGE_INDEXES,
	SESSION_PAGES_DOMAIN,
	SESSION_PAGES_REVISION,
	type SessionMatchRow,
	type SessionPageRow,
	sessionMatchPageStatement,
	sessionMatchStatement,
	sessionPageCwdsStatement,
	sessionPageIndexSql,
	sessionPageStatement,
} from "./session-pages.js";
import {
	branchRanges,
	childCatalogCut,
	completionRecordOf,
	FORK_UNCOPIED_RECORD_TYPES,
	foldSessionResume,
	foreignResumeIds,
	isSessionResumeIndex,
	isUpgradableSessionResumeIndex,
	latestCompactionOf,
	RESUME_UPGRADE_SOURCES,
	type ReadCompletionRecords,
	readEarlierCompletionIntents,
	resumeIndexAt,
	type SessionCompletionRecord,
	type SessionResumeIndex,
	selectedPagePlan,
	sessionResumeFrom,
	sessionResumePlan,
	sessionResumeUpgrade,
	sessionTailFrom,
	stateSeqsBefore,
	transcriptBranchSpan,
} from "./session-resume.js";
import { isSearchQueryShapeError, SqlSessionSearchIndex, yieldTurn } from "./session-search-index.js";
import {
	applySessionSummaryEntries,
	isBetterMostRecentCandidate,
	markPreferResumableSupported,
	materializeSessionSummaryMetadata,
	type SessionSummaryState,
	type SessionSummaryText,
} from "./session-summary.js";
import { sessionWriteTransaction } from "./session-transactions.js";
import { sharedHistorySwitchHost } from "./shared-history-switch.js";
import { snapshotEpochFunctionPrelude, snapshotReferenceTransaction } from "./snapshot-epoch.js";
import { noteSnapshotGeneration, registerArchiveLoad } from "./snapshot-generation.ts";
import { type SqlSessionChatRecords, sqlChatRecords } from "./sql-chat-records.js";
import { dropStoredNotes, storedEntryNotes, storedRows } from "./stored-entries.js";
import type {
	ChildDisplayLaunch,
	ForkArchiveSource,
	OversizedSessionEntry,
	SessionBlob,
	SessionBranchPageCut,
	SessionCompactionPoint,
	SessionCwdMatcher,
	SessionEntriesPage,
	SessionEntriesQuery,
	SessionEntryAt,
	SessionEntryRange,
	SessionEntrySizes,
	SessionForkSeed,
	SessionForkStream,
	SessionHistoryItem,
	SessionListQuery,
	SessionMatchVerdict,
	SessionOpenMarker,
	SessionOpenMarkerAge,
	SessionOpenMarkerStore,
	SessionPage,
	SessionPageItem,
	SessionPageMatch,
	SessionPagePosition,
	SessionPageQuery,
	SessionRecordHeader,
	SessionResume,
	SessionScanOptions,
	SessionScanPage,
	SessionSelectedPage,
	SessionSnapshot,
	SessionStore,
	SessionStoredEntry,
	SessionSummary,
	SessionTail,
	SessionTaskReferenceDuplicatePage,
	SessionTaskReferenceDuplicateQuery,
	SessionToolUseSelection,
	SessionTreeOutlineEntry,
	SessionWriteOptions,
	SessionWriteResult,
	StorageDescriptor,
} from "./types.js";
import {
	entrySizeLimit,
	SESSION_HISTORY_CHUNK_BYTES,
	SESSION_HISTORY_PAGE_BYTES,
	SESSION_TASK_REFERENCE_CANDIDATES,
	SESSION_TASK_REFERENCE_DUPLICATES_PAGE,
	SESSION_TREE_OUTLINE_PAGE_ENTRIES,
} from "./types.js";
import { setUsageObservationStore, UsageObservationStore, usageObservationStore } from "./usage-observations.js";
import { validateSessionEntries, validateSessionHeader, validateSessionText } from "./validation.js";

/**
/**
 * `ensureStorageSchemaOnce` of `migrations.ts`, which the copy a process of an earlier release loaded may lack. Such a process
 * keeps that copy after an in-place update, and can load this module from the update: a named import would fail to link there.
 */
const setupOnce: Partial<Pick<typeof migrations, "ensureStorageSchemaOnce">> = migrations;

/** How long after a failed setup of the indexes `listPage` reads a page tries it again. */
const PAGE_INDEXES_RETRY_MS = 10 * 60_000;

/**
 * The newest sessions schema this build reads and writes. Version 2 stores long entries in chunks (#4954), which a build
 * that knows only version 1 would read as stubs. A database stays at version 1, which older builds still open, until
 * this build writes its first chunked entry: that transaction moves the sessions meta to 2, and older builds refuse it
 * when next opened with `StorageSchemaVersionError`. Builds before 2 check only the meta row, on SQLite and Postgres alike.
 * Version 3 turns on forks that share their parent's history ({@link SESSION_SCHEMA_VERSION_SHARED_HISTORY}).
 */
export const SESSION_SCHEMA_VERSION = 3;
/** The sessions schema of a database without chunked entries, which older builds read too. */
const SESSION_SCHEMA_VERSION_UNCHUNKED = 1;
/** The sessions schema the first chunked entry raises a version 1 database to, which builds since #4954 read. */
export const SESSION_SCHEMA_VERSION_CHUNKED = 2;
/**
 * The sessions schema in which a fork shares its parent's history instead of copying it (#6560). A new database's
 * sessions schema starts at it; a store's open, or `atomic storage migrate`, raises an older one to it by itself once
 * no session of an older build runs there (`SqlSessionStore.enableSharedHistoryForks`); a fork or any other write never
 * does. Builds that know only versions 1
 * and 2 refuse it, at their open and in every transaction, rather than read a fork's own rows as its whole history.
 * `SqlSessionStore.sharedHistoryForks(tx)` tells a transaction whether its database is there.
 */
export const SESSION_SCHEMA_VERSION_SHARED_HISTORY = 3;
/** The schema domain of the session tables in the prefix's migration ledger. */
export const SESSION_DOMAIN = "sessions";
/** The ledger step, `schema:session-fillfactor`, that sets the sessions table's fillfactor on PostgreSQL (#6560). */
export const SESSION_FILLFACTOR_DOMAIN = "session-fillfactor";
/** The fillfactor of the sessions table on PostgreSQL: a fifth of each page stays free for head row updates. */
const SESSION_ROW_FILLFACTOR = 80;
/**
 * The ledger step, `schema:session-append-function`, that creates the session append function on PostgreSQL (#6599).
 * Raise its revision whenever the function's body changes: `atomic storage migrate` of an older build then leaves the
 * newer body in place.
 */
export const SESSION_APPEND_FUNCTION_DOMAIN = "session-append-function";
const SESSION_APPEND_FUNCTION_REVISION = 3;
/**
 * The session append function's name under the store's prefix. The version in the name is the function's contract:
 * its arguments and what it answers. A build that needs another contract creates a function of a new name beside
 * this one, which builds that call this one keep using.
 */
const SESSION_APPEND_FUNCTION = "append_v2";
/**
 * The most bytes of a chunked session blob one row holds. New blobs use a header row and rows of at most this size,
 * so their bound and returned values stay within it: libSQL servers cap a row and a bound value (sqld's default is
 * 5 MB) and a statement's response (10 MB), and the HTTP protocol carries a blob as base64 in JSON, about 1.4 MB for
 * this size. A different size needs different table names, because a blob's rows are addressed by their index.
 */
export const SESSION_BLOB_CHUNK_BYTES = 1024 * 1024;
/**
 * The most bytes of an entry's JSON one row of the entries table holds. A longer entry is stored as a stub in its
 * entries row, which keeps its `type`, `id` and `parentId` for the snapshot reference index, and its UTF-8 JSON in
 * rows of at most this many bytes in the entry chunks table, written in the entry's transaction (#4954). Like
 * {@link SESSION_BLOB_CHUNK_BYTES} it stays well under the smallest backend limit, sqld's 5,000,000 bytes per value
 * and per row. Snapshot entries are never split: the reference index reads their whole JSON.
 */
export const SESSION_ENTRY_CHUNK_BYTES = 1024 * 1024;
/**
 * The bytes of a chunked message's JSON an unindexed fork reads to learn its role. The role follows the entry's type,
 * IDs and timestamp, a few hundred bytes in.
 */
const FORK_ROLE_PREFIX_BYTES = 4096;
/**
 * The most characters one read of entries or listing rows returns, by the stored text's `length()`. A character is at
 * most four bytes of UTF-8 and a JSON escape at most doubles a character on a server's wire, so a page stays under
 * sqld's 10 MB response limit; a single row longer than this is a page of its own (#4954).
 */
export const SESSION_READ_PAGE_CHARS = 1024 * 1024;
/** Maximum entries folded per resume metadata query. */
export const SESSION_RESUME_REBUILD = { pageEntries: 512 } as const;
/** Bound each write transaction while reusing the bytes already supplied to putBlob. */
const LEGACY_BLOB_BATCH_CHUNKS = 16;
export const SESSION_TABLES = Object.freeze({
	meta: "meta",
	sessions: "sessions",
	entries: "entries",
	searchTexts: "search_texts",
	blobs: "blobs",
	blobChunks: "blob_chunks",
	entryChunks: "entry_chunks",
});

/**
 * The staging table of full-session clones from a handle this store cannot prove to be its own connection (#5594):
 * `<prefix>session_fork_staging`, created by the first such clone, never by an open, and not part of the sessions schema.
 */
const SESSION_FORK_STAGING_TABLES = Object.freeze({ forkStaging: "fork_staging" });

/** The schema domain, in the prefix's migration ledger, of the table of open sessions (#4971). */
export const SESSION_PRESENCE_DOMAIN = "session-presence";
/** The session presence version that installs the open-marker trim fence trigger, on PostgreSQL only (#7841). */
const SESSION_PRESENCE_TRIM_FENCE_VERSION = 4;
export const SESSION_PRESENCE_TABLES = Object.freeze({ open: "open" });

type Tables = Readonly<Record<keyof typeof SESSION_TABLES, string>>;

/** The reads that begin a fork with shared history: see `SqlSessionStore.sharedForkReads`. */
interface SharedForkReads {
	readonly exists: SqliteStatement;
	readonly lock: SqliteStatement;
	readonly tombstones: SqliteStatement;
	readonly segments: SqliteStatement;
	/**
	 * Whether the reads locked the child's tombstone together with the donor's source tombstones (in ascending id order,
	 * for update) and the forks reading the child together with the donor's rows (in ascending id order, for update).
	 */
	readonly ordered: boolean;
}

/** What the read of a new session's ID found: its sessions row, and the tombstone a deleted session left where asked. */
type NewSessionRow = SqliteRow & { id: string | null; tombstone?: string | null };

/** A fork's donor, locked, with the segments that say where its view's rows are stored (#6560). */
interface SharedForkDonor {
	readonly lastSeq: number;
	readonly epoch: string;
	readonly segments: readonly ForkSegment[];
	readonly state?: StoredSummaryState;
	/** With `state`, the donor's `resume_index` column, which can hold an earlier fold of its resume index (#7111). */
	readonly resumeIndex?: string | null;
	/** With `state`, the revision of the donor's row. */
	readonly revision?: string;
	/** What the fork's read of the child's ID found. */
	readonly child: NewSessionRow | undefined;
	/** Whether the reads locked the child's tombstone and the forks reading it, in order with the donor's rows. */
	readonly ordered: boolean;
}

/** The donor's segments name a session the fork did not lock: the fork runs again, locking it too (#6560). */
class ForkSourcesMoved extends Error {
	constructor() {
		super("The fork's source moved its history while the fork read it");
	}
}

/**
 * A fork into the ID of a deleted session forks still read, whose reads did not lock that session's tombstone and the
 * forks reading it before the donor's row: the fork runs again with reads that do (#6560).
 */
class ForkChildTombstoned extends Error {
	constructor() {
		super("The fork's child has the ID of a deleted session forks still read");
	}
}
/** The leading statements of a fork's transaction: its reads of {@link SharedForkReads}, in the order it makes them. */
function sharedForkLeading(reads: SharedForkReads): SqliteStatement[] {
	return [reads.exists, reads.tombstones, reads.lock, reads.segments];
}

/** An entry a write stores, at seq `seq`, as `json`: see `SqlSessionStore.noteWritten`. */
interface WrittenEntry {
	readonly entry: SessionEntry;
	readonly seq: number;
	readonly json: string;
}

/** The columns of a session's row that an append plans from, as a write of this store left them. */
type WrittenRow = {
	readonly header_json: string;
	readonly summary_state: string;
	readonly revision: string;
	readonly last_seq: number;
	readonly lastEntryId: string | undefined;
	readonly parents?: SessionParentIndex;
};
/** What the session append function answers: what it did, and the value its outcome names. */
type AppendOutcomeRow = SqliteRow & { outcome: string; detail: string | null };
/** A session's row as `forWrite` reads it: `forked` where the read asked whether the session has fork segments. */
type HeaderRow = SqliteRow & {
	header_json: string;
	last_seq: number;
	forked?: number | null;
	/** Where the read was told the state a write of this store left (see `headRead`). */
	revision?: string;
	state_bytes?: number | string;
};
/** A session's summary state as a write of this store left it, and the row values that identify it there. */
type WrittenState = {
	readonly revision: string;
	readonly lastSeq: number;
	/** The UTF-8 bytes of the state as stored: an in-place rewrite of the state that keeps the revision changes these. */
	readonly bytes: number;
	/**
	 * The end of the state's text, `,"epoch":"<generation>"}`: its generation is the object's last member. A stored text
	 * that ends with the same characters holds the same generation: a JSON string cannot contain an unescaped quote, so
	 * these characters are the top-level object's last member, which `JSON.parse` keeps over an earlier one of that name.
	 */
	readonly tail: string;
	readonly state: StoredSummaryState;
	/** The session's resume index as of the write, which the `resume_index` column can hold an earlier fold of. */
	readonly index: SessionResumeIndex | undefined;
	/** About how many bytes the state and the index take, as text: what the store's bound counts. */
	readonly cost: number;
};

/** Whether `row`, as `headRead` read it, holds the state `written` describes. */
function isWrittenState(row: HeaderRow, written: WrittenState): boolean {
	return (
		row.revision === written.revision &&
		Number(row.last_seq) === written.lastSeq &&
		Number(row.state_bytes) === written.bytes
	);
}
type SummaryStateRow = HeaderRow & { summary_state: string; parent_facts?: string; resume_index?: string | null };
type ResumeRow = SummaryStateRow & { revision: string };

type StoredSummaryState = SessionSummaryState & {
	readonly resume?: SessionResumeIndex | { readonly version: number; readonly seq: number; readonly epoch?: string };
	readonly windowResume?: SessionResumeIndex;
	readonly parentLinksCheckedThrough?: number;
	readonly epoch?: string;
	/** Where the row's `resume_index` column holds the session's resume index: the seq it was folded through (#7111). */
	readonly resumeAt?: number;
	/** The bytes of that index's text, which set how many appends it may fall behind. */
	readonly resumeBytes?: number;
};

/**
 * The fewest appends a session's resume index in the `resume_index` column falls behind before an append writes it again
 * (#7111). A larger index is written less often: about {@link RESUME_INDEX_BYTES_PER_APPEND} of its text per append, so a
 * long main session's 2.4 MB index is written once every 150 appends. A reader that doesn't hold the index folds the
 * entries after it in, which since the fold copies only what they change costs little per entry.
 */
const RESUME_INDEX_MIN_LAG = 16;
const RESUME_INDEX_BYTES_PER_APPEND = 16 * 1024;
/** The most entries a read folds into a stored index to bring it up to the session's last entry; past that it rebuilds. */
const RESUME_FOLD_FORWARD_MAX = 4096;

/** How many appends past the index in the `resume_index` column an append may leave it, for an index of `bytes`. */
function resumeIndexLag(bytes: number | undefined): number {
	return Math.max(RESUME_INDEX_MIN_LAG, Math.floor((bytes ?? 0) / RESUME_INDEX_BYTES_PER_APPEND));
}

/**
 * The newest resume index stored for a session whose last entry is `lastSeq`: one current in its summary state, as an
 * older build keeps it, else the one in its `resume_index` column, folded through an earlier seq, when that index is the
 * one the state names (`resumeAt`), of the session's generation `epoch`. Undefined when neither is.
 */
function storedResumeIndex(
	state: StoredSummaryState,
	column: string | null | undefined,
	lastSeq: number,
): SessionResumeIndex | undefined {
	const current = windowIndex(state, lastSeq);
	if (current !== undefined || typeof column !== "string") return current;
	let parsed: unknown;
	try {
		parsed = JSON.parse(column);
	} catch {
		return undefined;
	}
	const seq = (parsed as { readonly seq?: unknown } | null)?.seq;
	if (typeof seq !== "number" || seq !== state.resumeAt || seq > lastSeq || !isSessionResumeIndex(parsed, seq))
		return undefined;
	return state.epoch === undefined || parsed.epoch === state.epoch ? parsed : undefined;
}

/** The saved index of a session whose last entry is `seq`, in this version's format (see `resumeIndexAt`). */
function windowIndex(state: StoredSummaryState, seq: number): SessionResumeIndex | undefined {
	return resumeIndexAt(state.windowResume, seq) ?? resumeIndexAt(state.resume, seq);
}

/** An older client rebuilds summary_state.resume in its own format. Do not evict that valid projection
 * on a read: once either side sees a version-5 index, keep this version in its own field. */
function windowFields(
	previous: StoredSummaryState | undefined,
	index: SessionResumeIndex | undefined,
	seq: number,
	epoch: string,
): Pick<StoredSummaryState, "resume" | "windowResume"> {
	if (previous?.resume?.version === 5 || previous?.windowResume) {
		const older = previous.resume;
		return {
			...(older?.version === 5 && older.seq === seq && older.epoch === epoch ? { resume: older } : {}),
			...(index ? { windowResume: index } : {}),
		};
	}
	return index ? { resume: index } : {};
}

interface ResumeSource {
	readonly header: SessionRecordHeader;
	readonly index: SessionResumeIndex;
}

const SEQ_BATCH = 500;

type ListingRow = HeaderRow & {
	id: string;
	cwd: string;
	internal: number;
	modified_at: string;
	message_count: number;
	first_message: string;
	name: string | null;
	has_name: number;
	summary: string | null;
	summarized_through_id: string | null;
	revision: string;
};
type SummaryRow = ListingRow & { search_texts_json: string };
type ListingWindowRow = ListingRow & {
	upto: number | bigint | null;
	ord: number | bigint | null;
	key_row: number | bigint | null;
	fetched: number | bigint | null;
	batch_chars: number | bigint | null;
	page_chars: number | bigint | null;
};
/** A row's key and how many characters its stored text holds, for reading rows in pages. */
type SizedRow = SqliteRow & { size: number | bigint | null };
/** Cumulative text (0 when the whole batch fits), batch text, and batch row count including lookahead. */
type FetchRow = {
	fetched: number | bigint;
	batch_chars: number | bigint | null;
	page_chars: number | bigint;
};
type PageRow = FetchRow & { ord: number | bigint };

/**
 * The rows one statement of a paged read fetches, by key after the previous page, before it keeps those that fit in
 * {@link SESSION_READ_PAGE_CHARS}: each statement reads a bounded batch rather than every remaining row, so a long
 * session or listing is read in linear time. A full batch quadruples the next fetch. A clipped batch keeps its fetch
 * size when its unreturned text is at most four pages; otherwise the next fetch is twice the returned rows.
 */
export const SESSION_READ_FETCH = { first: 1024, min: 1, max: 8192 } as const;
/**
 * The seqs of a shared history one page of a selective scan reads at most (#6560): the page then accounts for the range
 * through them, and the next page reads the next ones.
 */
const SCAN_SELECT_WINDOW = 4096;
const SESSION_READ_INLINE_BYTES = 4096;
/** How the stored JSON of a custom entry starts, up to its `customType`'s value. */
const CUSTOM_ENTRY_PREFIX = '{"type":"custom","customType":"';

function nextFetch(limit: number, rows: readonly FetchRow[]): { readonly more: boolean; readonly limit: number } {
	const kept = rows.length;
	const fetched = Number(rows[0]?.fetched ?? 0);
	const more = kept > 0 && kept < fetched;
	const batchChars = Number(rows[0]?.batch_chars ?? 0);
	const pageChars = Number(rows.at(-1)?.page_chars ?? 0);
	const next =
		kept === Math.min(limit, fetched)
			? limit * 4
			: batchChars - pageChars <= SESSION_READ_PAGE_CHARS * 4
				? limit
				: Math.max(SESSION_READ_FETCH.min, kept * 2);
	return { more, limit: Math.min(SESSION_READ_FETCH.max, next) };
}

/** `rows` split into runs, in order, of at most {@link SESSION_READ_PAGE_CHARS}; a longer row is a run of its own. */
function pagesOf<Row extends { readonly size: number | bigint | null }>(rows: readonly Row[]): Row[][] {
	const pages: Row[][] = [];
	let page: Row[] = [];
	let chars = 0;
	for (const row of rows) {
		const size = Number(row.size ?? 0);
		if (page.length > 0 && chars + size > SESSION_READ_PAGE_CHARS) {
			pages.push(page);
			page = [];
			chars = 0;
		}
		page.push(row);
		chars += size;
	}
	if (page.length > 0) pages.push(page);
	return pages;
}

/** An entry's JSON as its entries row stores it, and the UTF-8 chunks of a long one. */
export function storedEntry(
	entry: SessionEntry,
	json: string,
): { readonly json: string; readonly chunks: Uint8Array[] } {
	// Every UTF-16 code unit is at most three bytes of UTF-8, so a short entry needs no encoding to be measured.
	if (json.length * 3 <= SESSION_ENTRY_CHUNK_BYTES) return { json, chunks: [] };
	const bytes = Buffer.from(json, "utf8");
	if (bytes.byteLength <= SESSION_ENTRY_CHUNK_BYTES) return { json, chunks: [] };
	const chunks: Uint8Array[] = [];
	for (let offset = 0; offset < bytes.byteLength; offset += SESSION_ENTRY_CHUNK_BYTES) {
		chunks.push(bytes.subarray(offset, offset + SESSION_ENTRY_CHUNK_BYTES));
	}
	const stub = { type: entry.type, id: entry.id, parentId: entry.parentId ?? null };
	return { json: JSON.stringify(stub), chunks };
}

/** Each committed batch is its own durable checkpoint; the legacy bytes stay readable until publication. */
async function migrateLegacyBlobBatch(
	tx: SqliteExecutor,
	tables: Tables,
	sessionId: string,
	hash: string,
	data: Uint8Array,
): Promise<boolean> {
	const params = [sessionId, hash];
	const row = await tx.get<SqliteRow & { bytes: number }>(
		`SELECT bytes FROM ${tables.blobs} WHERE session_id = ? AND hash = ? AND chunks = -1`,
		...params,
	);
	if (!row) return false;
	const progress = await tx.get<SqliteRow & { next: number }>(
		`SELECT COALESCE(max(idx) + 1, 0) AS next FROM ${tables.blobChunks} WHERE session_id = ? AND hash = ?`,
		...params,
	);
	const next = Number(progress!.next);
	const chunks = Math.ceil(Number(row.bytes) / SESSION_BLOB_CHUNK_BYTES);
	const end = Math.min(next + LEGACY_BLOB_BATCH_CHUNKS, chunks);
	for (let index = next; index < end; index++) {
		await tx.run(
			`INSERT INTO ${tables.blobChunks} (session_id, hash, idx, data) VALUES (?, ?, ?, ?)`,
			...params,
			index,
			data.subarray(index * SESSION_BLOB_CHUNK_BYTES, (index + 1) * SESSION_BLOB_CHUNK_BYTES),
		);
	}
	if (end === chunks) {
		// Publish only complete chunks and release the old bytes atomically, including for empty blobs.
		await tx.run(
			`UPDATE ${tables.blobs} SET chunks = ?, data = X'' WHERE session_id = ? AND hash = ?`,
			chunks,
			...params,
		);
	}
	return true;
}
/** Every listing column except search text, so an unchanged row keeps its cached summary. */
const LISTING_COLUMNS =
	"id, cwd, internal, header_json, last_seq, modified_at, message_count, first_message, name, has_name, summary, summarized_through_id, revision";
const LISTING_SELECT_COLUMNS = LISTING_COLUMNS.split(", ")
	.map((column) => `s.${column}`)
	.join(", ");
/** The characters a listing row holds, its search text aside, for reading listings in pages (#4954). */
const LISTING_SIZE =
	"length(id) + length(cwd) + length(header_json) + length(modified_at) + length(first_message) + COALESCE(length(name), 0) + COALESCE(length(summary), 0) + COALESCE(length(summarized_through_id), 0) + length(revision) + 256";
/** Rows whose search text is read per query; well under SQLite's bound-parameter limit. */
export const LISTING_FETCH_BATCH = 500;
/** Sessions one statement of a paced listing's project scan reads over a database server. */
const LISTING_CWD_PAGE = 2_000;
/**
 * Sessions one statement of a paced listing scans over this process's own SQLite connection, with a turn of the event
 * loop after each (#5480). Such a statement runs on the event loop and reads every row it scans; on a large store whose
 * pages are not cached a row can cost a disk read, so a few thousand rows per statement held the event loop for
 * seconds. A database server's statements do not hold the event loop, so listings over one keep larger statements.
 */
const LISTING_SCAN_ROWS = 256;
/** Stored project spellings a paced listing resolves at once; each is a chain of file system calls. */
const LISTING_CWD_MATCHES = 64;
/** Encodes the stored JSON of entries a `raw` read returns as bytes. */
const rawEntryEncoder = new TextEncoder();

const STUB_ENTRY: SessionEntry = {
	type: "custom",
	id: "",
	parentId: null,
	timestamp: "1970-01-01T00:00:00.000Z",
	customType: "",
};

/** Listing scopes (visibility and project) kept at once; the picker uses two. */
const LISTING_SCOPES = 8;
/**
 * Session reads and writes use nothing but their transaction, so one that a transient failure of a database server
 * ended before it committed runs again (#4383); `append` and `replace` check `expectSeq` again on each run.
 */
const SESSION_TRANSACTION: SqliteTransactionOptions = { retryTransientFailures: true };
/**
 * A session read: one snapshot that takes no write lock, so it neither waits for writers nor makes them wait. Its
 * statements all run in that snapshot: split into separate ones, a read could join rows of two generations.
 */
const SESSION_READ: SqliteTransactionOptions = { retryTransientFailures: true, readOnly: true };
/**
 * A read-only gate transaction whose only statement is the leading schema version check, committed with the start on a
 * pipelined connection without acquiring any write lock.
 */
const SESSION_READ_GATE: SqliteTransactionOptions = { ...SESSION_READ, leadingOnly: true };

/** The largest content index or suffix length a task-reference query binds, an SQL `INTEGER` on every backend. */
const TASK_REFERENCE_INTEGER = 2 ** 31 - 1;

/**
 * A task-reference duplicate query's bounds, checked, and its candidates as `[seq, block or -1, suffix or 0]` rows:
 * integers only, so no entry ID is ever bound.
 */
function taskReferenceDuplicateQuery(query: SessionTaskReferenceDuplicateQuery): {
	readonly candidates: readonly (readonly [number, number, number])[];
	readonly afterSeq: number;
	readonly limit: number;
} {
	const within = (value: unknown, min: number, max: number) =>
		Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
	const { throughSeq, afterSeq = 0, limit = SESSION_TASK_REFERENCE_DUPLICATES_PAGE } = query;
	const invalid = (what: string) => new RangeError(`Invalid task-reference duplicate query: ${what}`);
	if (!within(throughSeq, 0, Number.MAX_SAFE_INTEGER)) throw invalid("throughSeq");
	if (!within(afterSeq, 0, Number.MAX_SAFE_INTEGER)) throw invalid("afterSeq");
	if (!within(limit, 1, SESSION_TASK_REFERENCE_DUPLICATES_PAGE)) throw invalid("limit");
	if (query.candidates.length > SESSION_TASK_REFERENCE_CANDIDATES) throw invalid("too many candidates");
	const candidates = query.candidates.map(({ seq, contentIndex, suffixChars }) => {
		if (!within(seq, 1, throughSeq)) throw invalid("candidate seq");
		if (contentIndex !== undefined && !within(contentIndex, 0, TASK_REFERENCE_INTEGER))
			throw invalid("candidate contentIndex");
		if (suffixChars !== undefined && !within(suffixChars, 0, TASK_REFERENCE_INTEGER))
			throw invalid("candidate suffixChars");
		return [seq, contentIndex ?? -1, contentIndex === undefined ? (suffixChars ?? 0) : 0] as const;
	});
	return { candidates, afterSeq, limit };
}

/** A write revision: 32 random hex digits, the form SQLite's `lower(hex(randomblob(16)))` gave earlier builds. */
function newRevision(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function summaryFromRow(row: SummaryRow): SessionSummary {
	const header = JSON.parse(row.header_json) as SessionRecordHeader;
	return {
		id: header.id,
		cwd: header.cwd,
		...(header.parentSessionId !== undefined ? { parentSessionId: header.parentSessionId } : {}),
		internal: header.internal === true,
		...(header.workflow !== undefined ? { workflow: header.workflow } : {}),
		...(row.name !== null ? { name: JSON.parse(row.name) as string } : {}),
		hasName: row.has_name === 1,
		createdAt: header.createdAt,
		modifiedAt: row.modified_at,
		messageCount: row.message_count,
		firstMessage: JSON.parse(row.first_message) as string,
		...(row.summary !== null ? { summary: JSON.parse(row.summary) as string } : {}),
		...(row.summarized_through_id !== null ? { summarizedThroughId: row.summarized_through_id } : {}),
		searchText: (JSON.parse(row.search_texts_json) as string[]).join(" "),
	};
}

/** Changes on every write: `revision` catches a rewrite that leaves every other listed column as it was. */
function listingVersion(row: ListingRow): string {
	return `${row.revision}\u0000${row.last_seq}\u0000${row.modified_at}\u0000${row.message_count}\u0000${row.has_name}\u0000${row.name}\u0000${row.summarized_through_id}\u0000${row.summary}\u0000${row.first_message}\u0000${row.header_json}`;
}

async function entryByteLengthOf(database: SqliteDatabase): Promise<(expression: string) => string> {
	const dialect = dialectOf(database);
	if (dialect.name !== "sqlite") return dialect.textByteLength;
	try {
		await database.get("SELECT octet_length('') AS bytes");
		return (expression) => `octet_length(${expression})`;
	} catch {
		return dialect.textByteLength;
	}
}

/**
 * The most bytes of statements a session write sends as one batch: an ordinary message's are far fewer. A larger
 * write, an import or a fork's whole window, sends its statements a request's worth at a time as they are made.
 */
const STATEMENT_BATCH_BYTES = 1024 * 1024;

/** The most sessions whose last written row a store remembers for appends through the append function. */
const WRITTEN_ROWS = 64;
/**
 * The most bytes of summary state text a store keeps from its writes for later appends (#7111). The parsed states take
 * several times their text's bytes in memory.
 */
const WRITTEN_STATE_BYTES = 8 * 1024 * 1024;
/** A kept state and index of fewer bytes than this, as text, takes little to read back: such states are forgotten first. */
const WRITTEN_STATE_SHORT_BYTES = 64 * 1024;
/** Larger sessions use the existing database indexes rather than retaining their IDs in the writer. */
const WRITTEN_PARENT_POSITIONS = 16_384;

/** About how many bytes `statement` carries: its text and its parameters. */
function statementBytes(statement: SqliteStatement): number {
	let bytes = statement.sql.length;
	for (const value of statement.params) {
		if (typeof value === "string") bytes += value.length;
		else if (value instanceof Uint8Array) bytes += value.byteLength;
		else bytes += 8;
	}
	return bytes;
}

const ENTRY_COLUMNS = ["session_id", "seq", "entry_id", "entry_json", "chunks"] as const;
const TEXT_COLUMNS = ["session_id", "seq", "text_json"] as const;
/** The most rows one insert of {@link RowInserts} names: 320 parameters for an entry's five, below SQLite's old 999. */
const ROWS_PER_INSERT = 64;
/** The most bytes of values one insert of {@link RowInserts} takes, unless one row's alone are more. */
const ROW_INSERT_BYTES = 256 * 1024;

/**
 * Rows of `table` inserted several to a statement (#6560): one statement's SQL prepared, and its triggers compiled, for
 * up to {@link ROWS_PER_INSERT} rows, not for each, so an append of a burst prepares once on a server that keeps no
 * prepared statements. The rows go in in the order they are added, each as its own insert would, the triggers firing
 * for each in turn: the triggers read only what the triggers of the rows before wrote, not the rows themselves.
 */
class RowInserts {
	private readonly table: string;
	private readonly columns: readonly string[];
	private readonly sqls: string[] = [];
	private rows: SqliteValue[][] = [];
	private bytes = 0;

	constructor(table: string, columns: readonly string[]) {
		this.table = table;
		this.columns = columns;
	}

	/** The insert of `count` rows. */
	sql(count: number): string {
		let sql = this.sqls[count];
		if (sql === undefined) {
			const row = `(${this.columns.map(() => "?").join(", ")})`;
			sql = `INSERT INTO ${this.table} (${this.columns.join(", ")}) VALUES ${Array(count).fill(row).join(", ")}`;
			this.sqls[count] = sql;
		}
		return sql;
	}

	/** Adds `row`, and yields the inserts of the rows before it once they are as many, or as large, as one takes. */
	*add(row: SqliteValue[]): Generator<SqliteStatement> {
		const bytes = statementBytes({ sql: "", params: row });
		if (this.rows.length === ROWS_PER_INSERT || (this.rows.length > 0 && this.bytes + bytes > ROW_INSERT_BYTES))
			yield* this.drain();
		this.rows.push(row);
		this.bytes += bytes;
	}

	/** The inserts of the rows added and not yet yielded. */
	*drain(): Generator<SqliteStatement> {
		const rows = this.rows;
		if (rows.length === 0) return;
		this.rows = [];
		this.bytes = 0;
		yield { sql: this.sql(rows.length), params: rows.flat() };
	}
}

/** What `first` yields, then `last`. */
function* thenAll<T>(first: Iterable<T>, last: readonly T[]): Generator<T> {
	yield* first;
	yield* last;
}

/** `first`, then what is left of `rest`. */
function* withRest<T>(first: readonly T[], rest: Iterator<T>): Generator<T> {
	yield* first;
	for (let next = rest.next(); next.done !== true; next = rest.next()) yield next.value;
}

/**
 * Writes of one transaction sent without waiting for each answer: the connection runs them in the order they were
 * sent, behind the transaction's earlier calls and ahead of its later ones, so a read made after `send` sees them. On a
 * pipelined connection they share round trips instead of taking one each. At most `STATEMENT_BATCH_BYTES` of them are
 * unanswered at a time. `settle` waits for every one sent and throws the first that failed.
 */
class SentWrites {
	private readonly tx: SqliteExecutor;
	private readonly sent: Promise<void>[] = [];
	private unansweredBytes = 0;
	private failure: { readonly error: unknown } | undefined;

	constructor(tx: SqliteExecutor) {
		this.tx = tx;
	}

	/** Sends `statements`; a counted one fails when its answer reports another number of changed rows. */
	async send(statements: Iterable<CountedStatement>): Promise<void> {
		for (const statement of statements) {
			const { changes, mismatch } = statement;
			this.sent.push(
				this.tx.run(statement.sql, ...statement.params).then(
					(result) => {
						if (changes !== undefined && result.changes !== changes)
							this.failure ??= {
								error:
									mismatch?.() ??
									new StorageError(`A write changed ${result.changes} rows where ${changes} were expected`),
							};
					},
					(error: unknown) => {
						this.failure ??= { error };
					},
				),
			);
			this.unansweredBytes += statementBytes(statement);
			if (this.unansweredBytes > STATEMENT_BATCH_BYTES) await this.settle();
		}
	}

	async settle(): Promise<void> {
		await Promise.all(this.sent.splice(0));
		this.unansweredBytes = 0;
		if (this.failure !== undefined) throw this.failure.error;
	}

	/** Settles after `body`, and reports the first write that failed before what `body` met, as its cause. */
	async around<T>(body: () => Promise<T>): Promise<T> {
		let value: T;
		try {
			value = await body();
		} catch (error) {
			await this.settle();
			throw error;
		}
		await this.settle();
		return value;
	}
}

/** What {@link SqlSessionStore.readEntryRange} also takes, beyond what every store's `readEntryRange` takes. */
export interface SqlEntriesQuery extends SessionEntriesQuery {
	/**
	 * The reader already waited, at an earlier read of the session, for the writes of it that this store had started:
	 * read without waiting for the appends started since, which only add entries after the ones it read. Any other write
	 * in flight, which can change entries it read, such as a replace, is still waited for. A history call that reads a
	 * session page after page passes it after its first read, so a session saved to many times a second doesn't hold
	 * every page of the call for its newest save.
	 */
	readonly writesAwaited?: boolean;
}

export class SqlSessionStore implements SessionStore {
	private readonly database: SqliteDatabase;
	private readonly dialect: StorageDialect;
	private readonly tables: Tables;
	private readonly prefix: string;
	private readonly legacyBlobData: boolean;
	private closed = false;
	private readonly cwdMatcher?: SessionCwdMatcher;
	private readonly snapshotEpochTable: string;
	/** Set by `open`, once the store exists (#4971). */
	openMarkers!: SqlSessionOpenMarkers;
	readonly searchIndex?: SqlSessionSearchIndex;
	private chatStore?: SqlSessionChatRecords;
	/** The database's reader handle, once a read opened it: see `readerDatabase`. */
	private reader?: Promise<SqliteDatabase>;
	/** Whether the database keeps its text as UTF-8, once a raw read asked: see `entryJsonBytes`. */
	private textUtf8?: Promise<boolean>;
	/** Each session's writes this store started and has not finished, each settled as its write is: see `writing`. */
	private readonly unfinishedWrites = new Map<string, Set<Promise<void>>>();
	/** The writes of `unfinishedWrites` that only append entries: see `readerFor`. */
	private readonly unfinishedAppends = new WeakSet<Promise<void>>();
	/** The sessions schema version each transaction read first, by its handle: see `sharedHistoryForks`. */
	private readonly schemaVersions = new WeakMap<SqliteExecutor, Promise<number>>();
	/** The fork tables under this store's prefix, which exist once its sessions schema is version 3 (#6560). */
	private readonly forkTables: SessionForkTables;
	/** See {@link forkLinks}. */
	private forkLinkStatements?: ForkLinkWrites;
	/** See {@link entryLinks}. */
	private entryLinkStatements?: SessionEntryLinks;
	/**
	 * Whether a read of this store found its sessions schema at {@link SESSION_SCHEMA_VERSION_SHARED_HISTORY}: one way,
	 * as the switch is. A read outside a transaction reads sessions through their views once it is set, and before that
	 * reads the tables themselves on the condition, checked in the read's own snapshot, that the schema is older.
	 */
	private sharedHistorySeen = false;
	/** For each transaction, whether each session whose row it read has fork segments, as that read found (#6560). */
	private readonly forkedIn = new WeakMap<SqliteExecutor, Map<string, boolean>>();
	/** Whether each recently read session had fork segments: only a first guess, which a read checks (#6560). */
	private readonly forkedSessions = new Map<string, boolean>();
	/** The sessions each recently forked session's segments named when this store last read them (#6560). */
	private readonly forkSources = new Map<string, readonly string[]>();
	get chatRecords(): SqlSessionChatRecords | undefined {
		if (!this.chatStore) {
			const names = renderStorageIdentifiers(
				"sessions",
				{ rows: "chat_v1", byAnchor: "chat_v1_anchor" },
				this.prefix,
			);
			this.chatStore = sqlChatRecords(
				this.database,
				this.tables.sessions,
				names.rows,
				names.byAnchor,
				storageMigrationTable(this.prefix),
			);
		}
		return this.chatStore;
	}
	private readonly entryByteLength: (expression: string) => string;
	private chunkRowids?: boolean;
	/** Session ids of each recently listed scope, valid while the store's change token is unchanged. */
	private readonly scopes = new Map<string, { readonly token: string | undefined; readonly ids: readonly string[] }>();
	/** Listed summaries of sessions that still exist at the cached version; never more than the store holds. */
	private readonly summaries = new Map<string, { readonly version: string; readonly summary: SessionSummary }>();
	/**
	 * Settles when the latest listing has read and updated the caches. Listings take turns, so one listing's
	 * pruning never drops summaries that another has fetched but not yet recorded under its scope.
	 */
	private listing: Promise<void> = Promise.resolve();
	/** Settles true once the sessions table has the indexes `listPage` reads: see `sessionPageIndexes`. */
	private pageIndexes?: Promise<boolean>;
	/** When setting those indexes up last failed. */
	private pageIndexesFailedAt?: number;

	private readonly resumeIndexes = new Map<
		string,
		{ readonly revision: string; readonly index: SessionResumeIndex }
	>();
	/** A just-opened session's exact prefix may be forked even if the source appended before the fork took its locks. */
	private lastForkCut?: { readonly sessionId: string; readonly state: string; readonly index: SessionResumeIndex };
	private readonly forkStagingTable: string;
	/** The generation each recently read session's row held at a revision: see `generation`. */
	private readonly generations = new Map<
		string,
		{ readonly revision: string; readonly lastSeq: number; readonly epoch: string }
	>();
	/**
	 * The session append function of this store's tables, when the open found it and this role may run it (#6599):
	 * `atomic storage migrate` creates it. Absent elsewhere, where appends take their two round trips as before.
	 */
	private readonly appendFunction?: string;
	/**
	 * Whether the sessions table has the `resume_index` column (#7111): each session's resume index is kept there, written
	 * every few appends, and folded forward by a read, rather than in its summary state on every append.
	 */
	private readonly resumeIndexColumn: boolean;
	/** The row each recent write of this store left for its session, which an append through the function plans from. */
	private readonly writtenRows = new Map<string, WrittenRow>();
	/**
	 * The summary state each recent write of this store left for its session, and what identifies that state in the row
	 * (#7111): the next append to the session reads it from here rather than from the database, unless the row's
	 * revision, last seq or state length shows another writer changed it since. A long session's state is megabytes.
	 */
	private readonly writtenStates = new Map<string, WrittenState>();
	/** The bytes of the states {@link writtenStates} holds, at most {@link WRITTEN_STATE_BYTES}. */
	private writtenStateBytes = 0;

	private constructor(
		database: SqliteDatabase,
		tables: Tables,
		prefix: string | undefined,
		cwdMatcher: SessionCwdMatcher | undefined,
		legacyBlobData: boolean,
		searchIndex: SqlSessionSearchIndex | undefined,
		entryByteLength: (expression: string) => string,
		appendFunction?: string,
		resumeIndexColumn = false,
	) {
		this.database = database;
		if (appendFunction !== undefined) this.appendFunction = appendFunction;
		this.resumeIndexColumn = resumeIndexColumn;
		this.dialect = dialectOf(database);
		this.entryByteLength = entryByteLength;
		this.tables = tables;
		this.prefix = prefix ?? "";
		this.snapshotEpochTable = `${this.prefix}snapshot_blobs`;
		setUsageObservationStore(this, new UsageObservationStore(database, prefix));
		registerForkScope(this, () => {
			const identity = this.database.databaseIdentity?.();
			return {
				kind: "sql",
				backing: this.database,
				prefix: this.prefix,
				...(identity === undefined ? {} : { identity }),
			};
		});
		this.cwdMatcher = cwdMatcher;
		this.legacyBlobData = legacyBlobData;
		if (searchIndex !== undefined) {
			this.searchIndex = searchIndex;
			searchIndex.readOn((sessionId, waitForAppends) => this.readerFor(sessionId, waitForAppends));
		}
		registerHistorySnapshot(this, (sessionId, project) => {
			this.assertOpen();
			validateSessionText("sessionId", sessionId);
			return this.readTransaction(sessionId, async (tx) => {
				const head = await this.historyHead(tx, sessionId, true);
				return project(head.epoch, head.lastSeq, (from, through, backward) =>
					this.historyPacket(tx, sessionId, head.epoch, from, through, backward),
				);
			});
		});
		this.forkStagingTable = renderStorageIdentifiers("sessions", SESSION_FORK_STAGING_TABLES, prefix).forkStaging;
		this.forkTables = sessionForkTables(prefix);
		markPreferResumableSupported(this);
	}

	/** Bind an existing transcript for the storage search command. No schema setup, markers or search index. */
	static async openTranscriptReader(database: SqliteDatabase & { readonly readOnly: true }): Promise<SessionStore> {
		const tables = renderStorageIdentifiers("sessions", SESSION_TABLES);
		const reader = new SqlSessionStore(
			database,
			tables,
			undefined,
			undefined,
			false,
			undefined,
			await entryByteLengthOf(database),
			undefined,
			await SqlSessionStore.resumeIndexColumn(database, tables, undefined, storageMigrationTable(undefined)),
		);
		await reader.assertReadableSchema(database);
		return reader;
	}

	/**
	 * Whether the sessions table has the `resume_index` column, which holds each session's resume index apart from its
	 * summary state (#7111), adding it where it is missing and the connection may: a column an older build never reads,
	 * so no schema version changes. Where it can't be added (a read-only connection, a role that may not alter the table),
	 * the store keeps the index in the summary state as before.
	 */
	private static async resumeIndexColumn(
		database: SqliteDatabase,
		tables: Tables,
		catalog: StorageSchemaCatalog | undefined,
		ledger: string,
	): Promise<boolean> {
		const dialect = dialectOf(database);
		const probe = dialect.columnExists(tables.sessions, "resume_index");
		const found = async () => (await database.get(probe.sql, ...probe.params).catch(() => undefined)) !== undefined;
		// The open's catalog may predate the table: a new database's is created with the column.
		if (catalog?.hasColumn(tables.sessions, "resume_index") === true || (await found())) return true;
		if (database.readOnly === true) return false;
		// Only the table's owner may add it: a runtime role leaves it to `atomic storage migrate` (#8016).
		if (dialect.name === "postgres" && !(await postgresRoleMayAlter(database, dialect, tables.sessions)))
			return false;
		const exists = dialect.name === "postgres" ? "IF NOT EXISTS " : "";
		try {
			// One process at a time adds it; on PostgreSQL its table lock waits only briefly, so writers never queue long
			// behind it.
			await database.transaction(
				(tx) =>
					withShortSchemaLockWaits(tx, dialect, () =>
						tx.exec(`ALTER TABLE ${tables.sessions} ADD COLUMN ${exists}resume_index ${dialect.types.text}`),
					),
				{ retryTransientFailures: true, concurrency: { kind: "serial", domain: ledger } },
			);
		} catch {
			// Another process added it first, this role may not alter the table, or its lock stayed taken: the probe below
			// tells which, and a later open tries again.
		}
		refreshStorageSchemaCatalog(database);
		return found();
	}

	static async open(
		database: SqliteDatabase,
		options: { readonly prefix?: string; readonly cwdMatcher?: SessionCwdMatcher } = {},
	): Promise<SqlSessionStore> {
		validateStoragePrefix(options.prefix, dialectOf(database).name);
		return withStorageSchemaCatalog(database, storageMigrationTable(options.prefix), () =>
			SqlSessionStore.openWithCatalog(database, options),
		);
	}

	private static async openWithCatalog(
		database: SqliteDatabase,
		options: { readonly prefix?: string; readonly cwdMatcher?: SessionCwdMatcher },
	): Promise<SqlSessionStore> {
		const tables = renderStorageIdentifiers("sessions", SESSION_TABLES, options.prefix);
		let legacyBlobData = false;
		const forkTables = sessionForkTables(options.prefix);
		// Whether this open created the sessions schema, at the version of shared-history forks.
		let createdShared = false;
		// Whether this open found the sessions table's `resume_index` column as it set the schema up (#7111).
		let resumeIndexFound = false;
		const createTables = async (tx: SqliteExecutor, dialect: StorageDialect) => {
			const { int, text, blob } = dialect.types;
			const strict = dialect.tableOptions;
			const json = (column: string) => dialect.jsonValid(column);
			const columnExists = (table: string, column: string) => {
				const probe = dialect.columnExists(table, column);
				return async () => (await tx.get(probe.sql, ...probe.params)) !== undefined;
			};
			const [versions] = await statementBatch(
				tx,
				[`CREATE TABLE IF NOT EXISTS ${tables.meta} (schema_version ${int} NOT NULL)${strict}`],
				[() => tx.all(`SELECT schema_version FROM ${tables.meta}`)],
			);
			for (const version of versions) {
				assertStorageSchemaVersion(
					"sessions",
					version.schema_version!,
					SESSION_SCHEMA_VERSION,
					SESSION_SCHEMA_VERSION_UNCHUNKED,
				);
			}
			// The sessions table is ordered by insertion to notice changes, and entries for the snapshot reference index.
			const tablesScript = `
				CREATE TABLE IF NOT EXISTS ${tables.sessions} (
					id ${text} PRIMARY KEY, cwd ${text} NOT NULL, created_at ${text} NOT NULL,
					header_json ${text} NOT NULL CHECK(${json("header_json")}), internal ${int} NOT NULL,
					last_seq ${int} NOT NULL, modified_at ${text} NOT NULL, message_count ${int} NOT NULL,
					first_message ${text} NOT NULL CHECK(${json("first_message")}),
					name ${text} CHECK(name IS NULL OR ${json("name")}), has_name ${int} NOT NULL,
					summary ${text} CHECK(summary IS NULL OR ${json("summary")}), summarized_through_id ${text},
					summary_state ${text} NOT NULL CHECK(${json("summary_state")}), revision ${text} NOT NULL DEFAULT '',
					resume_index ${text}${dialect.rowOrderColumn}
				)${strict};
				CREATE TABLE IF NOT EXISTS ${tables.entries} (
					session_id ${text} NOT NULL, seq ${int} NOT NULL, entry_id ${text} NOT NULL,
					entry_json ${text} NOT NULL CHECK(${json("entry_json")}), PRIMARY KEY(session_id, seq)${dialect.rowOrderColumn}
				)${strict};
				CREATE TABLE IF NOT EXISTS ${tables.searchTexts} (
					session_id ${text} NOT NULL, seq ${int} NOT NULL,
					text_json ${text} NOT NULL CHECK(${json("text_json")}), PRIMARY KEY(session_id, seq)
				)${strict};
				CREATE TABLE IF NOT EXISTS ${tables.blobs} (
					session_id ${text} NOT NULL, hash ${text} NOT NULL, bytes ${int} NOT NULL, chunks ${int} NOT NULL,
					PRIMARY KEY(session_id, hash)
				)${strict};
				CREATE TABLE IF NOT EXISTS ${tables.blobChunks} (
					session_id ${text} NOT NULL, hash ${text} NOT NULL, idx ${int} NOT NULL, data ${blob} NOT NULL,
					PRIMARY KEY(session_id, hash, idx)
				)${strict};
			`;
			// A new database has no older build to wait for (#6560): its sessions schema starts at the version of
			// shared-history forks, with their tables, in this transaction, so its open costs no switch of its own. An
			// older build that set the schema up first wrote its version here, and the switch waits for its sessions.
			const created = versions.length === 0;
			const [revision, data, resumeIndex] = await statementBatch(
				tx,
				[
					created && {
						sql: `INSERT INTO ${tables.meta} VALUES (?)`,
						params: [SESSION_SCHEMA_VERSION_SHARED_HISTORY],
					},
					// One script with the fork tables, so a driver that sends each statement of a batch apart sends no more.
					created ? `${tablesScript}\n${sharedHistoryTablesScript(dialect, forkTables)}` : tablesScript,
					created &&
						dialect.versionedMigrations && {
							sql: `INSERT INTO ${storageMigrationTable(options.prefix)} (domain, version, applied_at) VALUES (?, ?, ${dialect.nowMs}) ON CONFLICT DO NOTHING`,
							params: [SESSION_DOMAIN, SESSION_SCHEMA_VERSION_SHARED_HISTORY],
						},
				],
				[
					columnExists(tables.sessions, "revision"),
					columnExists(tables.blobs, "data"),
					columnExists(tables.sessions, "resume_index"),
				],
			);
			createdShared = created;
			legacyBlobData = data;
			resumeIndexFound = resumeIndex;
			const [chunks] = legacyBlobData
				? await statementBatch(tx, [], [columnExists(tables.blobs, "chunks")])
				: [true];
			await statementBatch(
				tx,
				[
					// Sessions tables created before the write revision gain it; their rows pick one up on the next write.
					!revision && `ALTER TABLE ${tables.sessions} ADD COLUMN revision ${text} NOT NULL DEFAULT ''`,
					!chunks && `ALTER TABLE ${tables.blobs} ADD COLUMN chunks ${int} NOT NULL DEFAULT -1`,
				],
				[],
			);
		};
		const orphanedEntryKeys = `SELECT k.session_id, k.seq
			FROM (SELECT DISTINCT session_id, seq FROM ${tables.entryChunks}) AS k
			WHERE NOT EXISTS (
				SELECT 1 FROM ${tables.entries} AS e
				WHERE e.session_id = k.session_id AND e.seq = k.seq AND e.chunks > 0
			)`;
		const removeOrphanedEntryChunks = {
			sql: `DELETE FROM ${tables.entryChunks} WHERE (session_id, seq) IN (${orphanedEntryKeys})`,
			params: [],
		};
		/**
		 * Long entries in chunks (#4954): the entry chunks table and the entries table's `chunks` column, 0 for an entry
		 * stored whole, as every entry written before it was. Older builds read and write these tables unchanged, so the
		 * sessions meta stays where it is until the first chunked entry (`insertEntries`). Setup is idempotent and runs
		 * when the open finds the schema not current (`currentSchema`).
		 */
		const addEntryChunks = async (tx: SqliteExecutor, dialect: StorageDialect) => {
			const { int, text, blob } = dialect.types;
			const probe = dialect.columnExists(tables.entries, "chunks");
			const [chunks] = await statementBatch(
				tx,
				[
					`
				CREATE TABLE IF NOT EXISTS ${tables.entryChunks} (
					session_id ${text} NOT NULL, seq ${int} NOT NULL, idx ${int} NOT NULL, data ${blob} NOT NULL,
					PRIMARY KEY(session_id, seq, idx)
				)${dialect.tableOptions};
			`,
				],
				[() => tx.get(probe.sql, ...probe.params)],
			);
			await statementBatch(
				tx,
				[
					chunks === undefined && `ALTER TABLE ${tables.entries} ADD COLUMN chunks ${int} NOT NULL DEFAULT 0`,
					database.readOnly !== true && removeOrphanedEntryChunks,
				],
				[],
			);
		};
		const presence = renderStorageIdentifiers("sessions", SESSION_PRESENCE_TABLES, options.prefix);
		const ledger = storageMigrationTable(options.prefix);
		// Start the SQLite octet_length capability probe beside the schema read so cold opens do not wait for it alone.
		const entryByteLengthPromise = entryByteLengthOf(database);
		// A SQLite schema records no ledger, so its idempotent setup would run, under the write lock, at every open. A
		// schema that is current skips it: on a server many processes share, each open otherwise held the write lock for a
		// dozen round trips while every other writer waited (#4768). Such an open writes only when it finds entry chunks
		// an older process left behind, which it removes in one transaction that checks the schema version first (#5065).
		// The removal is housekeeping, since no read reaches those rows and a chunked write first deletes its key's rows,
		// so a connection that refuses writes still opens; a newer schema is still refused.
		const current = await SqlSessionStore.currentSchema(
			database,
			tables,
			presence.open,
			database.readOnly === true ? undefined : orphanedEntryKeys,
		);
		const dialect = dialectOf(database);
		let sharedHistory: boolean | undefined;
		let batchedSqliteSetup = false;
		if (current !== undefined) {
			legacyBlobData = current.legacyBlobData;
			sharedHistory = current.sharedHistory;
			if (current.orphaned)
				await database
					.transaction(async (tx) => {
						await assertStoredSchemaVersion(
							tx,
							{ sql: `SELECT schema_version FROM ${tables.meta}` },
							"sessions",
							SESSION_SCHEMA_VERSION,
							"schema_version",
							SESSION_SCHEMA_VERSION_UNCHUNKED,
						);
						await tx.run(removeOrphanedEntryChunks.sql);
					})
					.catch((error: Error) => {
						if (error instanceof StorageSchemaVersionError) throw error;
					});
		} else if (!dialect.versionedMigrations) {
			const requiredTables = [...Object.values(tables), presence.open];
			const requiredColumns = [
				[tables.sessions, "revision"],
				[tables.entries, "chunks"],
				[tables.blobs, "chunks"],
				[presence.open, "schema_version"],
				[presence.open, "build"],
			] as const;
			batchedSqliteSetup = queueSqliteSchemaSetup(database, ledger, {
				reset() {
					createdShared = false;
					legacyBlobData = false;
					resumeIndexFound = false;
				},
				done: async (freshCatalog) => {
					const present =
						requiredTables.every((table) => freshCatalog.hasTable(table)) &&
						requiredColumns.every(([table, column]) => freshCatalog.hasColumn(table, column));
					if (!present) return false;
					const versions = await database.all(`SELECT schema_version FROM ${tables.meta}`);
					if (versions.length === 0) return false;
					for (const version of versions)
						assertStorageSchemaVersion(
							"sessions",
							version.schema_version!,
							SESSION_SCHEMA_VERSION,
							SESSION_SCHEMA_VERSION_UNCHUNKED,
						);
					legacyBlobData = freshCatalog.hasColumn(tables.blobs, "data");
					createdShared = versions.every(
						(row) => Number(row.schema_version) >= SESSION_SCHEMA_VERSION_SHARED_HISTORY,
					);
					return true;
				},
				run: async (ctx) => {
					if (ctx.catalog !== undefined && !requiredTables.some((table) => ctx.tableExisted(table))) {
						const { int, text, blob } = dialect.types;
						const strict = dialect.tableOptions;
						const json = (column: string) => dialect.jsonValid(column);
						const tablesScript = `
				CREATE TABLE IF NOT EXISTS ${tables.sessions} (
					id ${text} PRIMARY KEY, cwd ${text} NOT NULL, created_at ${text} NOT NULL,
					header_json ${text} NOT NULL CHECK(${json("header_json")}), internal ${int} NOT NULL,
					last_seq ${int} NOT NULL, modified_at ${text} NOT NULL, message_count ${int} NOT NULL,
					first_message ${text} NOT NULL CHECK(${json("first_message")}),
					name ${text} CHECK(name IS NULL OR ${json("name")}), has_name ${int} NOT NULL,
					summary ${text} CHECK(summary IS NULL OR ${json("summary")}), summarized_through_id ${text},
					summary_state ${text} NOT NULL CHECK(${json("summary_state")}), revision ${text} NOT NULL DEFAULT '',
					resume_index ${text}${dialect.rowOrderColumn}
				)${strict};
				CREATE TABLE IF NOT EXISTS ${tables.entries} (
					session_id ${text} NOT NULL, seq ${int} NOT NULL, entry_id ${text} NOT NULL,
					entry_json ${text} NOT NULL CHECK(${json("entry_json")}), PRIMARY KEY(session_id, seq)${dialect.rowOrderColumn}
				)${strict};
				CREATE TABLE IF NOT EXISTS ${tables.searchTexts} (
					session_id ${text} NOT NULL, seq ${int} NOT NULL,
					text_json ${text} NOT NULL CHECK(${json("text_json")}), PRIMARY KEY(session_id, seq)
				)${strict};
				CREATE TABLE IF NOT EXISTS ${tables.blobs} (
					session_id ${text} NOT NULL, hash ${text} NOT NULL, bytes ${int} NOT NULL, chunks ${int} NOT NULL,
					PRIMARY KEY(session_id, hash)
				)${strict};
				CREATE TABLE IF NOT EXISTS ${tables.blobChunks} (
					session_id ${text} NOT NULL, hash ${text} NOT NULL, idx ${int} NOT NULL, data ${blob} NOT NULL,
					PRIMARY KEY(session_id, hash, idx)
				)${strict};
			`;
						ctx.enqueue(`CREATE TABLE IF NOT EXISTS ${tables.meta} (schema_version ${int} NOT NULL)${strict}`);
						ctx.enqueue({
							sql: `INSERT INTO ${tables.meta} VALUES (?)`,
							params: [SESSION_SCHEMA_VERSION_SHARED_HISTORY],
						});
						ctx.enqueue(`${tablesScript}\n${sharedHistoryTablesScript(dialect, forkTables)}`);
						ctx.enqueue(`
				CREATE TABLE IF NOT EXISTS ${tables.entryChunks} (
					session_id ${text} NOT NULL, seq ${int} NOT NULL, idx ${int} NOT NULL, data ${blob} NOT NULL,
					PRIMARY KEY(session_id, seq, idx)
				)${strict};
			`);
						ctx.enqueue(`ALTER TABLE ${tables.entries} ADD COLUMN chunks ${int} NOT NULL DEFAULT 0`);
						ctx.enqueue(`
			CREATE TABLE IF NOT EXISTS ${presence.open} (
				session_id ${text} NOT NULL, token ${text} NOT NULL, pid ${int} NOT NULL, host ${text} NOT NULL,
				heartbeat_at ${int} NOT NULL, schema_version ${int}, build ${text}, PRIMARY KEY(session_id, token)
			)${strict};
		`);
						for (const table of [...requiredTables, ...Object.values(forkTables)]) ctx.noteTableCreated(table);
						createdShared = true;
						legacyBlobData = false;
						resumeIndexFound = true;
						return;
					}
					await ctx.flushWrites();
					await createTables(ctx.tx, dialect);
					await addEntryChunks(ctx.tx, dialect);
					await SqlSessionOpenMarkers.createTable(ctx.tx, dialect, presence.open);
					await SqlSessionOpenMarkers.addSchemaVersion(ctx.tx, dialect, presence.open);
					await SqlSessionOpenMarkers.addBuild(ctx.tx, dialect, presence.open);
					for (const table of requiredTables) ctx.noteTableCreated(table);
					if (createdShared) for (const table of Object.values(forkTables)) ctx.noteTableCreated(table);
				},
			});
		}
		if (current === undefined && !batchedSqliteSetup) {
			const installsTrimFence =
				dialect.name === "postgres" && (await SqlSessionStore.installsTrimFence(database, ledger, presence.open));
			const [sessionsSchema] = await applyStorageMigrationsTogether(database, [
				{
					domain: SESSION_DOMAIN,
					steps: [
						{ version: 1, up: createTables },
						{ version: 2, up: addEntryChunks },
					],
					// Version 3 is recorded by the switch to shared-history forks (`enableSharedHistoryForks`), or by step 1
					// when it creates a new database's schema at it; builds without it refuse it here, before their snapshot or
					// search index opens (#6560). This build accepts it and refuses a newer one below, not through an option of
					// the migrations: a process of an earlier release that an in-place update caught keeps that release's
					// copy of them, which knows only `acceptNewer`, and would refuse version 3 as newer than step 2.
					options: { table: ledger, acceptNewer: true },
				},
				// A domain of its own, so Atomic versions that do not know it keep opening the sessions tables (#4971). Its
				// later steps must stay additive: a build that knows fewer of them accepts a newer version and keeps marking
				// (#5065).
				{
					domain: SESSION_PRESENCE_DOMAIN,
					steps: [
						{ version: 1, up: (tx, dialect) => SqlSessionOpenMarkers.createTable(tx, dialect, presence.open) },
						{
							version: 2,
							up: (tx, dialect) => SqlSessionOpenMarkers.addSchemaVersion(tx, dialect, presence.open),
						},
						{ version: 3, up: (tx, dialect) => SqlSessionOpenMarkers.addBuild(tx, dialect, presence.open) },
						...(installsTrimFence
							? [
									{
										version: SESSION_PRESENCE_TRIM_FENCE_VERSION,
										up: (tx: SqliteExecutor, d: StorageDialect) =>
											SqlSessionOpenMarkers.installTrimFence(tx, d, presence.open),
									},
								]
							: []),
					],
					options: { table: ledger, acceptNewer: true },
				},
			]);
			if ((sessionsSchema?.version ?? 0) > SESSION_SCHEMA_VERSION)
				throw new StorageSchemaVersionError(SESSION_DOMAIN, sessionsSchema!.version, SESSION_SCHEMA_VERSION);
			// Where versions are recorded, the ledger tells whether the switch below ran already; elsewhere it reads. A
			// schema this open created is at that version already, and the catalog it read learns of the fork tables.
			if (createdShared) {
				sharedHistory = true;
				noteStorageSchemaTables(database, Object.values(forkTables));
			} else if (dialect.versionedMigrations)
				sharedHistory = (sessionsSchema?.version ?? 0) >= SESSION_SCHEMA_VERSION_SHARED_HISTORY;
		}
		// Room on each page for the session row's next version, which every append writes, so it stays a HOT update
		// (#6560). PostgreSQL only; a runtime role leaves it to `atomic storage migrate`.
		await ensureTableFillfactor(database, {
			ledger,
			domain: SESSION_FILLFACTOR_DOMAIN,
			revision: 1,
			table: tables.sessions,
			fillfactor: SESSION_ROW_FILLFACTOR,
		});
		const markers = new SqlSessionOpenMarkers(database, presence.open, () => store.assertOpen());
		// Whether a staged clone ever ran here (#5594), asked beside the rest of the open rather than after it.
		const staging = renderStorageIdentifiers("sessions", SESSION_FORK_STAGING_TABLES, options.prefix).forkStaging;
		const stagingProbe = dialect.tableExists(staging);
		let shared = sharedHistory === true;
		let searchIndex: SqlSessionSearchIndex | undefined;
		let catalog: Awaited<ReturnType<typeof schemaCatalogOf>>;
		let staged: Promise<boolean>;
		if (batchedSqliteSetup) {
			catalog = await schemaCatalogOf(database);
			staged =
				database.readOnly === true || !database.tryMaintenance
					? Promise.resolve(false)
					: catalog !== undefined
						? Promise.resolve(catalog.hasTable(staging))
						: database.get(stagingProbe.sql, ...stagingProbe.params).then(
								(row) => row !== undefined,
								() => false,
							);
			let searchUnavailable = false;
			await ensureSessionEntryLinksSchema(database, options.prefix, tables.entries);
			const openedSearch = await SqlSessionSearchIndex.open(database, tables, options.prefix, () => {
				searchUnavailable = true;
			});
			await Promise.allSettled([entryByteLengthPromise]);
			await flushStorageSchemaSetups(database, ledger, "intercom-");
			searchIndex = searchUnavailable ? undefined : openedSearch;
			shared = createdShared;
			if (!shared && database.readOnly !== true) {
				const switched = await SqlSessionStore.switchAtOpen(database, options.prefix ?? "", tables, markers, false);
				if (switched) {
					refreshStorageSchemaCatalog(database);
					shared = true;
				}
			}
		} else {
			if (sharedHistory !== true && database.readOnly !== true) {
				const switched = await SqlSessionStore.switchAtOpen(
					database,
					options.prefix ?? "",
					tables,
					markers,
					sharedHistory === false,
				);
				if (switched) refreshStorageSchemaCatalog(database);
				shared = switched;
			}
			catalog = await schemaCatalogOf(database);
			staged =
				database.readOnly === true || !database.tryMaintenance
					? Promise.resolve(false)
					: catalog !== undefined
						? Promise.resolve(catalog.hasTable(staging))
						: database.get(stagingProbe.sql, ...stagingProbe.params).then(
								(row) => row !== undefined,
								() => false,
							);
			const opening =
				current === undefined
					? await ensureSessionEntryLinksSchema(database, options.prefix, tables.entries)
					: undefined;
			let searchUnavailable = false;
			const [, openedSearch] = await Promise.all([
				current === undefined
					? Promise.resolve(opening)
					: ensureSessionEntryLinksSchema(database, options.prefix, tables.entries),
				SqlSessionSearchIndex.open(database, tables, options.prefix, () => {
					searchUnavailable = true;
				}),
			]);
			await Promise.allSettled([entryByteLengthPromise]);
			await flushStorageSchemaSetups(database, ledger, "intercom-");
			searchIndex = searchUnavailable ? undefined : openedSearch;
		}
		const entryByteLength = await entryByteLengthPromise;
		const appendFunction = renderStorageIdentifiers(
			"sessions",
			{ append: SESSION_APPEND_FUNCTION },
			options.prefix,
		).append;
		const appendsThroughFunction =
			catalog?.hasFunction?.(appendFunction) === true && database.autocommit !== undefined;
		const resumeIndexColumn =
			resumeIndexFound || (await SqlSessionStore.resumeIndexColumn(database, tables, catalog, ledger));
		const store = new SqlSessionStore(
			database,
			tables,
			options.prefix,
			options.cwdMatcher,
			legacyBlobData,
			searchIndex,
			entryByteLength,
			appendsThroughFunction ? appendFunction : undefined,
			resumeIndexColumn,
		);
		store.openMarkers = markers;
		registerSqlSessionStoreOpenInfo(store, {
			isReadOnly: database.readOnly === true,
			readRevision: async (sessionId: string) => {
				const row = await database.get<SqliteRow & { revision: string }>(
					`SELECT revision FROM ${tables.sessions} WHERE id = ?`,
					sessionId,
				);
				return row === undefined ? undefined : String(row.revision);
			},
			readAdmission: async (sessionId: string, token: string) => {
				type AdmissionRow = SqliteRow & { revision: string; mark_age_ms: number | null };
				const read: SqliteStatement = {
					sql: `SELECT s.revision AS revision,
						(SELECT ${dialect.nowMs} - o.heartbeat_at FROM ${presence.open} o WHERE o.session_id = s.id AND o.token = ?)
							AS mark_age_ms
					FROM ${tables.sessions} s WHERE s.id = ?`,
					params: [token, sessionId],
				};
				let row: AdmissionRow | undefined;
				if (dialect.name === "postgres") {
					// The session's open lock first, shared, as a put takes it: a trim batch holds it exclusively until it
					// commits. The read is a later statement, and the transaction is READ COMMITTED whatever the database's
					// default, so its snapshot comes after the lock and sees that batch's trim. All of it goes with the
					// transaction's begin and commit in one request.
					const domain = sessionOpenLockDomain(presence.open, sessionId);
					const isolation: SqliteStatement = { sql: "SET TRANSACTION ISOLATION LEVEL READ COMMITTED", params: [] };
					const lock: SqliteStatement = {
						sql: `SELECT pg_catalog.pg_advisory_xact_lock_shared(${POSTGRES_SCOPED_LOCK_KEY_SQL}) IS NULL AS locked`,
						params: [domain],
					};
					row = await database.transaction(
						async (tx) => {
							await tx.run(isolation.sql);
							await tx.get(lock.sql, ...lock.params);
							return tx.get<AdmissionRow>(read.sql, ...read.params);
						},
						{
							retryTransientFailures: true,
							concurrency: {
								kind: "fenced",
								audit: fencedPath("session-open-marker"),
								queueDomain: `${domain}:${token}`,
							},
							leading: [isolation, lock, read],
							leadingOnly: true,
						},
					);
				} else row = await database.get<AdmissionRow>(read.sql, ...read.params);
				return {
					revision: row === undefined ? undefined : String(row.revision),
					markAgeMs:
						row?.mark_age_ms === null || row?.mark_age_ms === undefined ? undefined : Number(row.mark_age_ms),
				};
			},
		});
		if (shared) store.noteSchemaVersion(SESSION_SCHEMA_VERSION_SHARED_HISTORY);
		if (await staged) await store.cleanupForkStaging();
		return store;
	}

	/**
	 * Removes, in a bounded number of short transactions, the staged rows of clones that stopped mid-copy and whose lease
	 * lapsed (#5594). Housekeeping: nothing reads those rows, so a failure leaves them to a later open or clone.
	 */
	private async cleanupForkStaging(): Promise<void> {
		try {
			await tryCleanupForkStaging(this.database, this.dialect, this.forkStagingTable);
		} catch {}
	}

	/**
	 * Whether this open installs PostgreSQL's open-marker trim fence, session presence version 4: DDL, so only where this
	 * role owns the open-marker table or creates it now. A runtime role with DML privileges only leaves it to `atomic
	 * storage migrate` and opens with the domain at version 3: the fence guards in-place tool-output trims against
	 * clients older than 0.11.0, and a trim refuses to run without it, while this build's own markers take the session's
	 * open lock themselves (#8016). Reads the table's owner only while the ledger records no version 4.
	 */
	private static async installsTrimFence(database: SqliteDatabase, ledger: string, open: string): Promise<boolean> {
		if (database.readOnly === true) return false;
		const catalog = await schemaCatalogOf(database, ledger);
		if (
			catalog !== undefined &&
			catalog.recordedVersion(SESSION_PRESENCE_DOMAIN) >= SESSION_PRESENCE_TRIM_FENCE_VERSION
		)
			return true;
		return postgresRoleMayAlter(database, dialectOf(database), open);
	}

	/**
	 * What the open's setup would find, read without the write lock, when its schema steps would change nothing: every
	 * table and column of both domains exists and the sessions meta holds only versions this build supports. Undefined
	 * otherwise, and always on a database with versioned migrations, whose ledger the setup checks. Leftover entry
	 * chunks are not part of the schema: `orphaned` tells whether the query `orphans` finds any, for the open to remove
	 * them separately, and is false when it is not asked. The probes are read together, then the versions with that
	 * query, so a current schema waits for two answers.
	 */
	private static async currentSchema(
		database: SqliteDatabase,
		tables: Tables,
		open: string,
		orphans: string | undefined,
	): Promise<
		{ readonly legacyBlobData: boolean; readonly orphaned: boolean; readonly sharedHistory: boolean } | undefined
	> {
		const dialect = dialectOf(database);
		if (dialect.versionedMigrations) return undefined;
		const required = [...Object.values(tables), open];
		const columns = [
			[tables.sessions, "revision"],
			[tables.entries, "chunks"],
			[tables.blobs, "chunks"],
			[open, "schema_version"],
			[open, "build"],
		] as const;
		// One read of the catalog answers every probe: on a server, one request instead of a request each (#6560).
		const reading = schemaCatalogOf(database);
		// The versions, and the leftover chunks, are asked beside the schema, so a current one waits for one answer: they
		// count only where every table and column is found, and fail unheard on a database that lacks them.
		const orphaned =
			orphans === undefined ? undefined : database.get(`SELECT 1 FROM (${orphans}) AS orphaned LIMIT 1`);
		orphaned?.catch(() => {});
		const versionsRead = database.all(`SELECT schema_version FROM ${tables.meta}`);
		versionsRead.catch(() => {});
		let legacyBlobs: boolean;
		const catalog = await reading;
		if (catalog !== undefined) {
			const present =
				required.every((table) => catalog.hasTable(table)) &&
				columns.every(([table, column]) => catalog.hasColumn(table, column));
			if (!present) {
				await Promise.allSettled([orphaned, versionsRead]);
				return undefined;
			}
			legacyBlobs = catalog.hasColumn(tables.blobs, "data");
		} else {
			const probes = [
				...required.map((table) => dialect.tableExists(table)),
				...columns.map(([table, column]) => dialect.columnExists(table, column)),
			];
			const legacy = dialect.columnExists(tables.blobs, "data");
			const [legacyFound, ...found] = await Promise.all(
				[legacy, ...probes].map((probe) => database.get(probe.sql, ...probe.params)),
			);
			if (!found.every((row) => row !== undefined)) {
				await Promise.allSettled([orphaned, versionsRead]);
				return undefined;
			}
			legacyBlobs = legacyFound !== undefined;
		}
		const versions = await versionsRead;
		if (
			versions.length === 0 ||
			versions.some(
				(row) =>
					typeof row.schema_version !== "number" ||
					!Number.isInteger(row.schema_version) ||
					row.schema_version < SESSION_SCHEMA_VERSION_UNCHUNKED ||
					row.schema_version > SESSION_SCHEMA_VERSION,
			)
		) {
			await Promise.allSettled([orphaned]);
			return undefined;
		}
		return {
			legacyBlobData: legacyBlobs,
			orphaned: (await orphaned) !== undefined,
			sharedHistory: versions.every((row) => Number(row.schema_version) >= SESSION_SCHEMA_VERSION_SHARED_HISTORY),
		};
	}

	/**
	 * A transaction that first checks the sessions schema version again: a newer build may have upgraded the database
	 * since this store opened it, and what it writes then is not this build's to read or write (#5065).
	 */
	private transaction<T>(body: (tx: SqliteExecutor) => Promise<T>, options: SqliteTransactionOptions): Promise<T> {
		return snapshotReferenceTransaction(
			this.database,
			this.snapshotEpochTable,
			async (tx) => {
				await this.assertReadableSchema(tx);
				return body(tx);
			},
			this.checkedFirst(options),
		);
	}

	/**
	 * `options` with the schema check its transaction makes first, before the reads `options.leading` names, sent with
	 * the transaction's start where the connection is pipelined.
	 */
	private checkedFirst(options: SqliteTransactionOptions): SqliteTransactionOptions {
		return { ...options, leading: [this.schemaCheck(), ...(options.leading ?? [])] };
	}

	/**
	 * `transaction` for a write to the rows of the session `sessionId` only, beside writers of other sessions. `leading`
	 * names the reads the body makes first, after the schema check.
	 */
	private sessionWrite(sessionId: string, ...leading: readonly SqliteStatement[]): SqliteTransactionOptions {
		const options = sessionWriteTransaction(this.tables.sessions, sessionId);
		return leading.length === 0 ? options : { ...options, leading };
	}

	/**
	 * `transaction` for a body that only reads session `sessionId`, in one read-only snapshot, on the database's reader
	 * handle when it offers one: its reads then wait for neither the writes queued on this store's connection nor their
	 * locks. It first waits for the writes of that session this store started and has not finished (`writing`), so a
	 * caller that starts a write and then reads, without awaiting the write, reads it as the store's own connection would
	 * have; with none unfinished it waits for nothing.
	 */
	private async readTransaction<T>(
		sessionId: string,
		body: (tx: SqliteExecutor) => Promise<T>,
		leading: readonly SqliteStatement[] | (() => readonly SqliteStatement[]) = [],
	): Promise<T> {
		const unfinished = this.unfinishedWrites.get(sessionId);
		if (unfinished !== undefined) await Promise.all(unfinished);
		const database = await this.readerDatabase();
		const statements = typeof leading === "function" ? leading() : leading;
		return database.transaction(
			async (tx) => {
				await this.assertReadableSchema(tx);
				return body(tx);
			},
			this.checkedFirst(statements.length === 0 ? SESSION_READ : { ...SESSION_READ, leading: statements }),
		);
	}

	/**
	 * Runs `firstRead` behind the sessions schema check in one read-only transaction: on a pipelined connection the
	 * begin, schema check, read and commit go out in one round trip on one pool checkout, and an unsupported schema
	 * version is always thrown before `firstRead`'s result or failure is observed.
	 */
	private readChecked<T>(firstRead: SqliteStatement, run: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
		return this.database.transaction(
			async (tx) => {
				await this.assertReadableSchema(tx);
				return run(tx);
			},
			{ ...SESSION_READ, leading: [this.schemaCheck(), firstRead], leadingOnly: true },
		);
	}

	/**
	 * `write`, a write of session `sessionId` this store has just started, kept in `unfinishedWrites` until it settles,
	 * for the reads of the session that start meanwhile to wait for (`readTransaction`). No write waits for a read, and
	 * no write of this store reads through `readTransaction`, so the wait never comes back to the write.
	 */
	private writing<T>(sessionId: string, write: Promise<T>, appends = false): Promise<T> {
		const writes = this.unfinishedWrites.get(sessionId) ?? new Set<Promise<void>>();
		this.unfinishedWrites.set(sessionId, writes);
		const settled = write.then(
			(written) => {
				// The session's new entries can be indexed for history searches now.
				const lastSeq = (written as { readonly lastSeq?: unknown } | undefined)?.lastSeq;
				if (typeof lastSeq === "number") this.searchIndex?.noteWritten(sessionId, lastSeq);
			},
			() => {},
		);
		writes.add(settled);
		if (appends) this.unfinishedAppends.add(settled);
		void settled.then(() => {
			writes.delete(settled);
			if (writes.size === 0 && this.unfinishedWrites.get(sessionId) === writes)
				this.unfinishedWrites.delete(sessionId);
		});
		return write;
	}

	/**
	 * The database's reader handle, opened at the first read and closed with the store; the database without one. A
	 * reader that cannot open, such as when its file can no longer be opened anew, leaves the read on the store's own
	 * connection, as every read ran before readers, and the next read tries to open one again.
	 */
	private readerDatabase(): Promise<SqliteDatabase> | SqliteDatabase {
		// A closed store opens no reader: none of its shutdown would close it.
		this.assertOpen();
		if (this.database.openReader === undefined) return this.database;
		this.reader ??= this.database.openReader().catch((error: Error) => {
			this.reader = undefined;
			throw error;
		});
		return this.reader.catch(() => this.database);
	}

	/**
	 * The connection a read of session `sessionId` outside a transaction runs on: the reader, beside the store's writes,
	 * once every write of the session this store started has settled, so the read sees them as a read on the writer
	 * would have.
	 */
	private async readerFor(sessionId: string, waitForAppends = true): Promise<SqliteDatabase> {
		const unfinished = this.unfinishedWrites.get(sessionId);
		if (unfinished !== undefined)
			await Promise.all(
				waitForAppends ? unfinished : [...unfinished].filter((write) => !this.unfinishedAppends.has(write)),
			);
		return this.readerDatabase();
	}

	/**
	 * `transaction` for a body that only reads and writes the database. The version check is sent first, as there, but on
	 * a connection thread the body's first reads go behind it without waiting for its answer: one wait for the thread
	 * fewer. The body awaits `checked` before its first write, so nothing is written unless the version is one this build
	 * reads (its answer came before the reads', so that costs no wait); a version this build does not support is the
	 * failure reported, whatever the body met.
	 */
	private transactionCheckedAlongside<T>(
		body: (tx: SqliteExecutor, checked: Promise<void>) => Promise<T>,
		options: SqliteTransactionOptions,
	): Promise<T> {
		return snapshotReferenceTransaction(
			this.database,
			this.snapshotEpochTable,
			async (tx) => {
				if (sequenceRunner(tx) === undefined) {
					await this.assertReadableSchema(tx);
					return body(tx, Promise.resolve());
				}
				const checked = this.assertReadableSchema(tx);
				checked.catch(() => {});
				const outcome = await body(tx, checked).then(
					(value) => ({ value }),
					(failure: unknown) => ({ failure }),
				);
				await checked;
				if ("failure" in outcome) throw outcome.failure;
				return outcome.value;
			},
			this.checkedFirst(options),
		);
	}

	/** The read that checks the sessions schema version, which every transaction of this store makes first. */
	private schemaCheck(): SqliteStatement {
		return { sql: `SELECT schema_version FROM ${this.tables.meta}`, params: [] };
	}

	/**
	 * Reads the sessions schema version through `executor` and refuses one this build does not read. The answer is kept
	 * for `executor`, a transaction's own handle, so {@link sharedHistoryForks} costs that transaction no read.
	 */
	private assertReadableSchema(executor: SqliteExecutor): Promise<void> {
		const check = this.schemaCheck();
		const version = executor.get(check.sql, ...check.params).then((row) => {
			const found = row?.schema_version ?? null;
			assertStorageSchemaVersion("sessions", found, SESSION_SCHEMA_VERSION, SESSION_SCHEMA_VERSION_UNCHUNKED);
			this.noteSchemaVersion(found as number);
			return found as number;
		});
		this.schemaVersions.set(executor, version);
		return version.then(() => {});
	}

	/**
	 * Whether the database `tx` runs in has forks that share their parent's history turned on: its sessions schema, as
	 * `tx` read it, is {@link SESSION_SCHEMA_VERSION_SHARED_HISTORY} (#6560). Every transaction of this store reads the
	 * version first, so this costs no further read there; `tx` of any other transaction reads it once. Asked again in each
	 * transaction, never kept on the store: another process may turn the forks on at any time, and the switch is one way,
	 * so an answer read before it only means a fork is copied.
	 */
	async sharedHistoryForks(tx: SqliteExecutor): Promise<boolean> {
		if (!this.schemaVersions.has(tx)) await this.assertReadableSchema(tx);
		return (await this.schemaVersions.get(tx)!) >= SESSION_SCHEMA_VERSION_SHARED_HISTORY;
	}

	/** Notes a sessions schema version a read of this store found: see {@link sharedHistorySeen}. */
	private noteSchemaVersion(version: number | null | undefined): void {
		if (typeof version === "number" && version >= SESSION_SCHEMA_VERSION_SHARED_HISTORY)
			this.sharedHistorySeen = true;
	}

	/** How transaction `tx` reads a session's rows: through its view where its database has shared history (#6560). */
	private async viewTables(tx: SqliteExecutor, sessionId?: string): Promise<ForkViewTables> {
		// A session that the transaction's own read of its row found without segments reads its tables directly, as a
		// database without shared history does: the same statements and plans, in the same snapshot (#6560).
		const plain = sessionId !== undefined && this.forkedIn.get(tx)?.get(sessionId) === false;
		return {
			segments: !plain && (await this.sharedHistoryForks(tx)) ? this.forkTables.forkSegments : undefined,
			dialect: this.dialect,
		};
	}

	/**
	 * A column, `forked`, of a read of a sessions row whose id is `id`: 1 when the session has fork segments (#6560),
	 * found by the segments' key. Only where `segments`, the fork segments table, exists.
	 */
	private forkedColumn(segments: string | undefined, id = "id"): string {
		return segments === undefined
			? ""
			: `, CASE WHEN EXISTS (SELECT 1 FROM ${segments} WHERE session_id = ${id}) THEN 1 ELSE 0 END AS forked`;
	}

	/**
	 * Notes what a read of session `sessionId`'s row in transaction `tx` found, `forked` from {@link forkedColumn}: the
	 * transaction's later reads of a session without segments read its tables directly. The store remembers it too, as a
	 * first guess for a read that sends its statements before that row's answer, and checks it against that answer.
	 */
	private noteForked(tx: SqliteExecutor | undefined, sessionId: string, forked: SqliteValue | undefined): void {
		if (forked === undefined || forked === null) return;
		const value = Number(forked) === 1;
		if (tx !== undefined) {
			const known = this.forkedIn.get(tx) ?? new Map<string, boolean>();
			this.forkedIn.set(tx, known);
			known.set(sessionId, value);
		}
		this.forkedSessions.delete(sessionId);
		this.forkedSessions.set(sessionId, value);
		while (this.forkedSessions.size > 256) this.forkedSessions.delete(this.forkedSessions.keys().next().value!);
	}

	/**
	 * How a read outside a transaction reads a session's rows: through its view once this store has seen shared history,
	 * and otherwise from the tables themselves, but only while the schema, read in the same statement, is older. Such a
	 * read that finds nothing asks `outsideTransaction` to try again.
	 */
	private outsideViewTables(): ForkViewTables {
		const version = `(SELECT max(schema_version) FROM ${this.tables.meta})`;
		return this.sharedHistorySeen
			? {
					segments: this.forkTables.forkSegments,
					dialect: this.dialect,
					guard: `${version} <= ${SESSION_SCHEMA_VERSION}`,
				}
			: {
					segments: undefined,
					dialect: this.dialect,
					guard: `${version} < ${SESSION_SCHEMA_VERSION_SHARED_HISTORY}`,
				};
	}

	/**
	 * `read`, a read outside a transaction of a session's rows through `outsideViewTables`, once more through the views
	 * when it found nothing (`found` says) before this store had seen shared history, and the schema, read after it, is
	 * now at version 3: the read's own check then held its rows back. The switch is one way, so a schema older than 3
	 * read after the read was older at the read too, and its answer stands.
	 */
	private async outsideTransaction<T>(read: (tables: ForkViewTables) => Promise<T>, found: (value: T) => boolean) {
		const seen = this.sharedHistorySeen;
		const value = await read(this.outsideViewTables());
		if (found(value)) return value;
		return (await this.schemaNowShared(seen)) ? read(this.outsideViewTables()) : value;
	}

	/**
	 * `read`, a read outside a transaction of session `sessionId`'s rows that also reads, as `forked`, whether the
	 * session has fork segments, through `outsideTransaction` (#6560): from the tables themselves when this store last
	 * found the session without segments, and through its view again when the read's own answer says it now has them.
	 */
	private outsideSessionRead<T>(
		sessionId: string,
		read: (tables: ForkViewTables) => Promise<T>,
		found: (value: T) => boolean,
		forkedOf: (value: T) => SqliteValue | undefined,
	): Promise<T> {
		return this.outsideTransaction(async (tables) => {
			const plain = tables.segments !== undefined && this.forkedSessions.get(sessionId) === false;
			const value = await read(plain ? { ...tables, segments: undefined } : tables);
			const forked = forkedOf(value);
			this.noteForked(undefined, sessionId, forked);
			return plain && Number(forked) === 1 ? read(tables) : value;
		}, found);
	}

	/** The `forked` column of a read outside a transaction of the sessions row `id` names: see `outsideSessionRead`. */
	private outsideForkedColumn(id: string): string {
		return this.forkedColumn(this.sharedHistorySeen ? this.forkTables.forkSegments : undefined, id);
	}

	/**
	 * After a read outside a transaction found nothing: reads the sessions schema, refuses one this build does not read,
	 * and tells whether shared history is on now where the read, made with `seen` as it was, read the tables themselves.
	 */
	private async schemaNowShared(seen: boolean): Promise<boolean> {
		const row = await this.database.get<SqliteRow & { version: number | null }>(
			`SELECT max(schema_version) AS version FROM ${this.tables.meta}`,
		);
		const version = row?.version == null ? null : Number(row.version);
		assertStorageSchemaVersion("sessions", version, SESSION_SCHEMA_VERSION, SESSION_SCHEMA_VERSION_UNCHUNKED);
		this.noteSchemaVersion(version);
		return this.sharedHistorySeen && !seen;
	}

	/**
	 * Turns on forks that share their parent's history (#6560), as a store's open does by itself: see
	 * {@link SqlSessionStore.switchSharedHistory}. `live` judges whether the process of an older build's open-session
	 * marker still runs; the application's judge by default.
	 */
	enableSharedHistoryForks(
		options: { readonly live?: (marker: SessionOpenMarkerBuild) => Promise<boolean> } = {},
	): Promise<SharedHistoryForksOutcome> {
		this.assertOpen();
		return SqlSessionStore.switchSharedHistory(
			this.database,
			this.prefix,
			this.tables,
			this.openMarkers,
			options.live ?? sharedHistorySwitchHost().live,
		);
	}

	/**
	 * The switch to shared-history forks (#6560), in one transaction: creates the fork tables, records version 3 in the
	 * migration ledger where there is one, and raises the sessions schema to it, so that builds which do not read it
	 * refuse the database at their next open or transaction. One way: nothing lowers it again.
	 *
	 * It never leaves an older process reading what it cannot read: while `live` judges any open-session marker of an
	 * older build to be a running process, it changes nothing and is `deferred`, and the next open tries again. The
	 * transaction is the only writer of the whole database while it runs, so every session write either finished before
	 * it, or starts after it and reads the new version first. Two hosts switching at once run one after the other, and
	 * the second finds it `already` done.
	 */
	private static switchSharedHistory(
		database: SqliteDatabase,
		prefix: string,
		tables: Tables,
		markers: SqlSessionOpenMarkers,
		live: (marker: SessionOpenMarkerBuild) => Promise<boolean>,
	): Promise<SharedHistoryForksOutcome> {
		const dialect = dialectOf(database);
		return database.transaction(
			async (tx): Promise<SharedHistoryForksOutcome> => {
				const [row, older] = await statementBatch(
					tx,
					[],
					[
						() => tx.get(`SELECT max(schema_version) AS schema_version FROM ${tables.meta}`),
						() => markers.olderThan(tx, SESSION_SCHEMA_VERSION_SHARED_HISTORY),
					],
				);
				const version = row?.schema_version ?? null;
				assertStorageSchemaVersion("sessions", version, SESSION_SCHEMA_VERSION, SESSION_SCHEMA_VERSION_UNCHUNKED);
				if (Number(version) >= SESSION_SCHEMA_VERSION_SHARED_HISTORY) return { status: "already" };
				const holders = await liveMarkers(older, live);
				if (holders.length > 0) return { status: "deferred", holders };
				await createSharedHistoryTables(tx, dialect, sessionForkTables(prefix));
				await statementBatch(
					tx,
					[
						// The store links the entries of forks that share history itself; earlier builds of #6560 installed a
						// trigger for it, which every entry ran. Gone with the switch, as a store's open drops it too.
						dialect.dropTrigger(legacyForkLinksTriggerName(tables.entries), tables.entries, true),
						dialect.versionedMigrations && {
							sql: `INSERT INTO ${storageMigrationTable(prefix)} (domain, version, applied_at) VALUES (?, ?, ${dialect.nowMs}) ON CONFLICT DO NOTHING`,
							params: [SESSION_DOMAIN, SESSION_SCHEMA_VERSION_SHARED_HISTORY],
						},
						{
							sql: `UPDATE ${tables.meta} SET schema_version = ? WHERE schema_version < ?`,
							params: [SESSION_SCHEMA_VERSION_SHARED_HISTORY, SESSION_SCHEMA_VERSION_SHARED_HISTORY],
						},
					],
					[],
				);
				return { status: "enabled" };
			},
			{ retryTransientFailures: true, concurrency: { kind: "serial" } },
		);
	}

	/**
	 * An open's switch to shared-history forks, true when it switched the database. With `precheck`, for an open that
	 * read the schema without a lock, it first reads, still without one, the version and the markers of older builds
	 * together, so an open that must leave the switch for later, while an older build runs a session, takes no lock and
	 * writes nothing; an open that set the schema up under the write lock goes straight to the switch. A switch that cannot run, such as for a role without the
	 * privilege to create tables, is left for a later open or `atomic storage migrate`; forks copy meanwhile. Either way
	 * the open goes on, and only the debug log notes it.
	 */
	private static async switchAtOpen(
		database: SqliteDatabase,
		prefix: string,
		tables: Tables,
		markers: SqlSessionOpenMarkers,
		precheck: boolean,
	): Promise<boolean> {
		const host = sharedHistorySwitchHost();
		const deferred = (holders: readonly SessionOpenMarkerBuild[]) =>
			host.skipped({
				reason: "older-sessions-running",
				prefix,
				sessions: holders.length,
				holders: holders.map((holder) => `${holder.host}:${holder.pid}`).join(", "),
			});
		try {
			if (precheck) {
				const [found, older] = await statementBatch(
					database,
					[],
					[
						() => database.get(`SELECT max(schema_version) AS schema_version FROM ${tables.meta}`),
						() => markers.olderThan(database, SESSION_SCHEMA_VERSION_SHARED_HISTORY),
					],
				);
				if (Number(found?.schema_version) >= SESSION_SCHEMA_VERSION_SHARED_HISTORY) return false;
				const holders = await liveMarkers(older, host.live);
				if (holders.length > 0) {
					deferred(holders);
					return false;
				}
			}
			const outcome = await SqlSessionStore.switchSharedHistory(database, prefix, tables, markers, host.live);
			if (outcome.status === "deferred") deferred(outcome.holders);
			return outcome.status === "enabled";
		} catch (error) {
			host.skipped({ reason: "switch-failed", prefix, error: (error as Error).message });
			return false;
		}
	}

	get descriptor(): StorageDescriptor {
		return { ...this.database.descriptor, ...(this.prefix === "" ? {} : { prefix: this.prefix }) };
	}

	async create(header: SessionRecordHeader, entries: readonly SessionEntry[]) {
		return this.writing(header.id, this.writeCreate(header, entries));
	}

	private async writeCreate(header: SessionRecordHeader, input: readonly SessionEntry[]): Promise<SessionWriteResult> {
		this.assertOpen();
		validateSessionHeader(header);
		validateSessionEntries(input);
		const prepared = repairSessionParentWrites(header.id, input);
		const entries = prepared.entries;
		const existing = this.newSessionRead(header.id);
		let written: WrittenEntry[] = [];
		let writtenRow: WrittenRow | undefined;
		let writtenState: StoredSummaryState | undefined;
		let writtenIndex: SessionResumeIndex | undefined;
		const created = await this.transactionCheckedAlongside(
			async (tx, checked) => {
				writtenRow = undefined;
				const found = await tx.get<NewSessionRow>(existing.sql, ...existing.params);
				await this.startNewSession(tx, header.id, found, "create");
				const summary = this.summaryWrite(header.id, { header, entries, lastSeq: entries.length });
				await checked;
				written = [];
				writtenRow = summary.row;
				// The next append plans from the state and the index this one leaves, as after an append (#7111).
				writtenState = summary.state;
				writtenIndex = summary.index;
				await this.writeEntries(
					tx,
					summary.statement,
					this.entryWrites(header.id, entries, 0, summary.texts, true, written),
				);
				return { lastSeq: entries.length, epoch: summary.epoch };
			},
			this.sessionWrite(header.id, existing),
		);
		this.noteWritten(header.id, created.epoch, written);
		if (this.appendFunction !== undefined && writtenRow !== undefined && entries.length <= WRITTEN_PARENT_POSITIONS)
			writtenRow = { ...writtenRow, parents: new SessionParentIndex(entries) };
		this.rememberWritten(header.id, writtenRow, writtenState, writtenIndex);
		return { ...created, ...repairedWriteResult(prepared) };
	}

	/**
	 * The read that begins a transaction writing a new session `id`, by `create` or by a fork: whether it exists and, where
	 * this store has seen shared history, whether a deleted session with this ID left rows forks still read, in the same
	 * statement.
	 */
	private newSessionRead(id: string): SqliteStatement {
		return this.sharedHistorySeen
			? {
					sql: `SELECT (SELECT id FROM ${this.tables.sessions} WHERE id = ?) AS id, (SELECT session_id FROM ${this.forkTables.forkTombstones} WHERE session_id = ?) AS tombstone`,
					params: [id, id],
				}
			: { sql: `SELECT id FROM ${this.tables.sessions} WHERE id = ?`, params: [id] };
	}

	/**
	 * In the transaction that writes a new session `id`, before its writes, given what {@link newSessionRead} found:
	 * refuses a session that exists. Where a deleted session with this ID left rows forks still read, those forks get
	 * their own copies first and the rows go, so the new session starts empty and their sweep never takes its rows. A
	 * fork whose copy a missing source chunk refuses keeps the old rows, and the new session is refused with it.
	 */
	private async startNewSession(
		tx: SqliteExecutor,
		id: string,
		found: NewSessionRow | undefined,
		operation: "create" | "fork",
	): Promise<boolean> {
		if (found?.id != null) throw new SessionExistsError(id);
		if (!(await this.sharedHistoryForks(tx))) return false;
		// The read found the tombstone too where it asked for it.
		if (!(found?.tombstone === undefined ? await this.hasForkTombstone(tx, id) : found.tombstone !== null))
			return false;
		return createOverTombstoneWithin(this.forkHost(), tx, id).catch((error: unknown) => {
			noteForkCopyRefusal(error, operation);
			throw error;
		});
	}

	/**
	 * {@link startNewSession} for a fork with shared history, once it has read its donor: resolves with the donor. A donor
	 * that read the rows a deleted session with the child's ID left holds its own copy of them now, in segments of its
	 * own, and is read again (#6560).
	 */
	private async startSharedFork(
		tx: SqliteExecutor,
		child: string,
		donor: SharedForkDonor,
		source: ForkArchiveSource,
		withState: boolean,
	): Promise<SharedForkDonor> {
		const found = donor.child;
		const tombstoned =
			found?.tombstone === undefined ? await this.hasForkTombstone(tx, child) : found.tombstone !== null;
		// Locked now, the tombstone and its readers would come after the donor's row, out of the order every writer takes
		// them in: where writers run together, the fork runs again with reads that lock them first.
		if (tombstoned && !donor.ordered && this.dialect.lockClause("update") !== "") throw new ForkChildTombstoned();
		if (!(await this.startNewSession(tx, child, { id: null, tombstone: tombstoned ? child : null }, "fork")))
			return donor;
		if (!donor.segments.some((segment) => segment.sourceId === child)) return donor;
		return this.sharedForkDonor(tx, child, source, this.sharedForkReads(child, source.sessionId, withState));
	}

	async createFork(header: SessionRecordHeader, entries: SessionForkSeed, source: ForkArchiveSource) {
		return this.writing(header.id, this.writeCreateFork(header, entries, source));
	}

	private async writeCreateFork(
		header: SessionRecordHeader,
		entries: SessionForkSeed,
		source: ForkArchiveSource,
	): Promise<(SessionWriteResult & { remainingBlobs?: readonly string[] }) | undefined> {
		// Use the original connection's snapshot. A different handle may share its queue; never wait
		// for a separately scheduled read from inside a write transaction on that queue.
		if (this.create !== SqlSessionStore.prototype.create) return undefined;
		if (!("read" in entries)) {
			validateSessionEntries(entries);
			const prepared = repairSessionParentWrites(header.id, entries);
			if (prepared.repaired.length > 0) {
				const repaired: SessionForkStream = {
					async *read() {
						for (const [index, entry] of entries.entries())
							yield pairedForkEntry(
								{ entry, reference: source.receipts.get(entry.id) },
								prepared.entries[index]!,
							);
					},
				};
				const result = this.sharesTablesWith(source.store)
					? await this.createStreamedFork(header, repaired, source)
					: await this.createStagedFork(header, repaired, source);
				return { ...result, ...repairedWriteResult(prepared) };
			}
		}
		if (!this.sharesTablesWith(source.store)) {
			if ("read" in entries)
				return entries.kind === "complete-session" ? this.createStagedFork(header, entries, source) : undefined;
			if (source.receipts.size < 2) return undefined;
			// One receipt fits the compatibility copy. Never retain a list of decoded historical
			// bodies waiting for create(): send the already selected rows through the same staging transport.
			const selected: SessionForkStream = {
				async *read() {
					for (const entry of entries) yield { entry, reference: source.receipts.get(entry.id) };
				},
			};
			return this.createStagedFork(header, selected, source);
		}
		if ("read" in entries) return this.createStreamedFork(header, entries, source);
		this.assertOpen();
		validateSessionHeader(header);
		// Entries that need nothing of the source share nothing without shared history, which a read of the source in this
		// store has noted, or without the generation they were read in: `create` stores them in one transaction.
		if (
			source.receipts.size === 0 &&
			source.hashes.length === 0 &&
			(!this.sharedHistorySeen || source.epoch === undefined)
		)
			return undefined;
		for (let attempt = 0, ordered = false; ; attempt++) {
			// As a streamed fork's: once this store has seen shared history, the reads that lock the source go out first.
			const reads = this.sharedHistorySeen
				? this.sharedForkReads(header.id, source.sessionId, false, ordered)
				: undefined;
			try {
				// The schema check goes out with the fork's first reads, as a `create`'s does: its writes wait for it.
				return await this.transactionCheckedAlongside(
					(tx, checked) => this.writeEntriesFork(tx, checked, header, entries, source, reads),
					this.sessionWrite(header.id, ...(reads === undefined ? [] : sharedForkLeading(reads))),
				);
			} catch (error) {
				if (error instanceof ForkChildTombstoned && !ordered) ordered = true;
				else if (!(error instanceof ForkSourcesMoved) || attempt >= 3) throw error;
			}
		}
	}

	/**
	 * A fork from the entries a caller holds. Where the database has shared history (#6560) and the source is still in
	 * the generation the fork read it in, every entry the store read from the source and the caller kept unchanged, and
	 * every receipt, is named by the child's segments, not stored again: the child stores only the entries it changed or
	 * added, and their blobs. Otherwise the entries are stored as `create` stores them, receipts as the source stores
	 * them. Undefined, with nothing written, for entries with neither receipts nor blobs that share nothing: `create`
	 * then stores them, needing nothing of the source, so a source that changed or went away meanwhile does not fail it.
	 */
	private async writeEntriesFork(
		tx: SqliteExecutor,
		checked: Promise<void>,
		header: SessionRecordHeader,
		entries: readonly SessionEntry[],
		source: ForkArchiveSource,
		reads: SharedForkReads | undefined,
	): Promise<(SessionWriteResult & { remainingBlobs: readonly string[] }) | undefined> {
		const needsSource = source.receipts.size > 0 || source.hashes.length > 0;
		let shared: SharedForkDonor | undefined;
		// Locked in whatever generation it is: the generation the entries were read in is compared below.
		const unchecked = { ...source, epoch: undefined };
		const sharedRead = this.leadingForkDonor(tx, header.id, unchecked, reads);
		if (await this.sharedHistoryForks(tx)) {
			try {
				shared = await (sharedRead ??
					this.sharedForkDonor(
						tx,
						header.id,
						unchecked,
						this.sharedForkReads(header.id, source.sessionId, false),
					));
			} catch (error) {
				if (needsSource || !(error instanceof SessionNotFoundError)) throw error;
				return undefined;
			}
		}
		const sharing = shared !== undefined && source.epoch !== undefined && shared.epoch === source.epoch;
		if (!sharing && !needsSource) return undefined;
		if (shared !== undefined && source.epoch !== undefined && shared.epoch !== source.epoch)
			throw new SessionConflictError(source.sessionId, 0, shared.lastSeq);
		const donor = shared ?? (await this.forkDonor(tx, header.id, source));
		for (const entry of entries) {
			const ref = source.receipts.get(entry.id);
			if (ref && (source.sessionId !== ref.sessionId || donor.epoch !== ref.epoch || donor.lastSeq < ref.seq))
				throw new SessionConflictError(ref.sessionId, ref.seq, donor.lastSeq);
		}
		const summary = this.summaryWrite(header.id, { header, entries, lastSeq: entries.length });
		await checked;
		// As `create`: the rows a deleted session with the child's ID left for forks go first. Without shared history, no
		// session left any.
		if (shared !== undefined) shared = await this.startSharedFork(tx, header.id, shared, unchecked, false);
		const tables = await this.viewTables(tx);
		const writes = new SentWrites(tx);
		if (!sharing) {
			const blobs = this.forkBlobCopy(source.sessionId, header.id, source.hashes);
			const remainingBlobs = await writes.around(async () => {
				await writes.send([summary.statement]);
				await writes.send(this.receiptForkWrites(tables, header.id, entries, source, donor.lastSeq));
				await writes.send(this.entryWrites(header.id, [], 0, summary.texts, false));
				return this.finishForkCopy(tx, writes, header.id, blobs, source.hashes);
			});
			await this.finishFork(tx, header.id);
			return { lastSeq: entries.length, epoch: summary.epoch, remainingBlobs };
		}
		// Where each entry is: at the source's seq for one it stores unchanged, or undefined for one the child stores. A
		// segment names the source's rows in increasing order, each once: an entry out of that order is stored.
		const places: (number | undefined)[] = [];
		const stored = storedRows(source.sessionId, source.epoch);
		let sharedThrough = 0;
		for (const entry of entries) {
			const seq = source.receipts.get(entry.id)?.seq ?? stored?.seqOf(entry, sharedThrough);
			const shares = seq !== undefined && seq > sharedThrough && seq <= donor.lastSeq;
			if (shares) sharedThrough = seq;
			places.push(shares ? seq : undefined);
		}
		// A shared row's blob is read where its source stores it; only the child's own rows copy theirs.
		const hashes = new Set<string>();
		let copiesReceipts = false;
		for (const [index, entry] of entries.entries()) {
			if (places[index] !== undefined) continue;
			copiesReceipts ||= source.receipts.has(entry.id);
			if (entry.type !== "custom" || entry.customType !== "atomic.tool-output") continue;
			const hash = (entry.data as { hash?: string } | undefined)?.hash;
			if (typeof hash === "string" && source.hashes.includes(hash)) hashes.add(hash);
		}
		const statements = this.sharedEntriesForkWrites(tables, header, entries, places, source, shared!, summary.texts);
		if (!copiesReceipts && hashes.size === 0) {
			// Every row the child stores is written whole from what it holds: nothing to check after them, so they are the
			// transaction's last writes, and go out with its commit where the connection is pipelined.
			await this.writeEntries(tx, summary.statement, [...statements, this.forkVersionStep(header.id)]);
			return { lastSeq: entries.length, epoch: summary.epoch, remainingBlobs: [] };
		}
		const remainingBlobs = await writes.around(async () => {
			await writes.send([summary.statement]);
			await writes.send(statements);
			return this.finishForkCopy(
				tx,
				writes,
				header.id,
				this.forkBlobCopy(source.sessionId, header.id, hashes),
				hashes,
			);
		});
		await this.finishFork(tx, header.id);
		return { lastSeq: entries.length, epoch: summary.epoch, remainingBlobs };
	}

	/**
	 * The statements of a fork from `entries` with shared history (#6560), in seq order, after its session row: the
	 * segments that name the rows `places` puts in the source, each entry it does not as {@link entryForkWrites} stores it,
	 * the search texts of those, and the lineage row. Throws, before the last of them, unless the segments are well formed.
	 */
	private *sharedEntriesForkWrites(
		tables: ForkViewTables,
		header: SessionRecordHeader,
		entries: readonly SessionEntry[],
		places: readonly (number | undefined)[],
		source: ForkArchiveSource,
		donor: SharedForkDonor,
		texts: readonly SessionSummaryText[],
	): Generator<CountedStatement> {
		const lineage = this.lineageTables();
		const runs = new ForkSegmentRuns(lineage, header.id, {
			id: source.sessionId,
			segments: donor.segments,
			length: donor.lastSeq,
		});
		yield* this.receiptForkWrites(tables, header.id, entries, source, donor.lastSeq, places, runs);
		yield* runs.drain();
		// The search texts of shared rows are the source's, read through the child's view.
		yield* this.entryWrites(
			header.id,
			[],
			0,
			texts.filter((text) => places[text.index] === undefined),
			false,
		);
		assertForkSegments(header.id, runs.segments, entries.length);
		yield forkLineageWrite(lineage, header.id, { parentId: source.sessionId, cutSeq: donor.lastSeq });
		// The links of the entries the child stores, behind every one of them, in seq order (see `forkLinks`).
		if (runs.segments.length > 0) yield* this.storedForkLinks(header.id, entries, places);
	}

	/**
	 * The links of the entries a fork stores, in seq order: the first of each run of stored rows as `entry` writes it,
	 * and the rows after it that each name the row before as their parent, and whose IDs no earlier row holds, chained
	 * to it a statement at a time. Any other row is linked on its own.
	 */
	private *storedForkLinks(
		child: string,
		entries: readonly SessionEntry[],
		places: readonly (number | undefined)[],
	): Generator<SqliteStatement> {
		const links = this.forkLinks();
		const seen = new Set<string>();
		let head = 0;
		let chained: ForkLinkRow[] = [];
		const flush = function* (): Generator<SqliteStatement> {
			if (chained.length > 0) yield links.chain(child, head, chained);
			chained = [];
		};
		for (const [index, entry] of entries.entries()) {
			const repeated = seen.has(entry.id);
			seen.add(entry.id);
			const seq = index + 1;
			if (places[index] !== undefined) {
				yield* flush();
				head = 0;
				continue;
			}
			const parent = entries[index - 1];
			if (head > 0 && !repeated && parent !== undefined && entry.parentId === parent.id) {
				chained.push({ seq, entryId: entry.id, parentId: entry.parentId });
				if (chained.length === FORK_LINK_CHAIN_ROWS) yield* flush();
				continue;
			}
			yield* flush();
			yield links.entry(child, seq);
			head = repeated ? 0 : seq;
		}
		yield* flush();
	}

	/**
	 * The source session's head, its row locked for share, once the child is known to be new: both reads go out together,
	 * one round trip (#6560). Fails as the source changed when it is no longer the generation the fork read.
	 */
	private async forkDonor(
		tx: SqliteExecutor,
		child: string,
		source: ForkArchiveSource,
	): Promise<{ lastSeq: number; epoch: string }> {
		const existing = tx.get(`SELECT id FROM ${this.tables.sessions} WHERE id = ?`, child);
		const head = this.historyHead(tx, source.sessionId).then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);
		if (await existing) throw new SessionExistsError(child);
		const read = await head;
		if ("error" in read) throw read.error;
		const donor = read.value;
		if (source.epoch !== undefined && donor.epoch !== source.epoch)
			throw new SessionConflictError(source.sessionId, 0, donor.lastSeq);
		return donor;
	}

	/**
	 * The statements that store a fork's `entries`, in seq order: an entry with a receipt as the source stores it, its row
	 * and chunks copied in two statements whatever their size, and a run of others as `create` stores them, several rows
	 * a statement. A receipt's row that names another entry fails the fork: the source changed under it. With `places`
	 * and `runs`, an entry `places` puts in the source is named by `runs`' segments instead, and the segments before an
	 * entry the child stores go first, for the snapshot index's triggers.
	 */
	private *receiptForkWrites(
		tables: ForkViewTables,
		child: string,
		entries: readonly SessionEntry[],
		source: ForkArchiveSource,
		donorLastSeq: number,
		places: readonly (number | undefined)[] = [],
		runs?: ForkSegmentRuns,
	): Generator<CountedStatement> {
		// The run of entries stored as `create` stores them, from `from`, not yet written.
		let from = 0,
			own = 0;
		for (const [index, entry] of entries.entries()) {
			const seq = places[index];
			if (seq === undefined && !source.receipts.has(entry.id)) {
				if (own === 0) {
					if (runs !== undefined) yield* runs.drain();
					from = index;
				}
				own++;
				continue;
			}
			if (own > 0) yield* this.entryWrites(child, entries.slice(from, from + own), from, [], false);
			own = 0;
			if (seq !== undefined) {
				runs!.add(seq, index + 1, entry.id);
				if (runs!.full) yield* runs!.drain();
				continue;
			}
			if (runs !== undefined) yield* runs.drain();
			yield* this.entryForkWrites(tables, child, index, entry, source, donorLastSeq);
		}
		if (own > 0) yield* this.entryWrites(child, entries.slice(from, from + own), from, [], false);
	}

	/** The statements of {@link receiptForkWrites} that store `entry`, at index `index` of the fork's entries. */
	private *entryForkWrites(
		tables: ForkViewTables,
		child: string,
		index: number,
		entry: SessionEntry,
		source: ForkArchiveSource,
		donorLastSeq: number,
	): Generator<CountedStatement> {
		const ref = source.receipts.get(entry.id);
		if (ref === undefined) {
			yield* this.entryWrites(child, [entry], index, [], false);
			return;
		}
		// The source's row and chunks where its view stores them (#6560).
		const view = this.entriesView(tables, ref.sessionId, ref.seq - 1, ref.seq);
		yield {
			sql: withForkViews(
				[view],
				`INSERT INTO ${this.tables.entries} (session_id, seq, entry_id, entry_json, chunks) SELECT ?, ?, entry_id, entry_json, chunks FROM ${view.name} WHERE entry_id = ?`,
			),
			params: [...view.params, child, index + 1, entry.id],
			changes: 1,
			mismatch: () => new SessionConflictError(ref.sessionId, ref.seq, donorLastSeq),
		};
		yield {
			sql: withForkViews(
				[view],
				`INSERT INTO ${this.tables.entryChunks} (session_id, seq, idx, data) SELECT ?, ?, c.idx, c.data FROM ${view.name} v JOIN ${this.tables.entryChunks} c ON c.session_id = v.src_id AND c.seq = v.src_seq WHERE c.idx >= 0 AND c.idx < v.chunks ORDER BY c.idx`,
			),
			params: [...view.params, child, index + 1],
		};
	}

	/**
	 * The blob copy of a fork from session `source` of this store's tables (#6560), or undefined when a subclass stores
	 * blobs its own way: `createForkArchive` then copies every one through it.
	 */
	private forkBlobCopy(source: string, child: string, hashes: Iterable<string>): ForkBlobCopy | undefined {
		if (this.getBlob !== SqlSessionStore.prototype.getBlob || this.putBlob !== SqlSessionStore.prototype.putBlob)
			return undefined;
		return forkBlobCopy(
			this.dialect,
			this.tables,
			{ legacyBlobData: this.legacyBlobData, chunkBytes: SESSION_BLOB_CHUNK_BYTES },
			source,
			child,
			[...new Set(hashes)],
		);
	}

	/**
	 * Sends a fork's blob copy behind its entries, then checks, in one round trip with them, that every stored entry of
	 * the child has all its chunks and which blobs were copied whole. Resolves with the hashes left for
	 * `copySessionBlobs`: those the source does not hold, or all of them where this store does not copy blobs itself.
	 */
	private async finishForkCopy(
		tx: SqliteExecutor,
		writes: SentWrites,
		child: string,
		blobs: ForkBlobCopy | undefined,
		hashes: Iterable<string>,
	): Promise<string[]> {
		if (blobs) await writes.send(blobs.statements);
		const incomplete = incompleteEntryRead(this.tables, child);
		const [missing, ...answers] = await Promise.all([
			tx.get<SqliteRow & { seq: number }>(incomplete.sql, ...incomplete.params),
			...(blobs?.checks ?? []).map((check) => tx.all(check.sql, ...check.params)),
		]);
		if (missing !== undefined)
			throw new StorageUnavailableError(this.descriptor, new Error(`Missing chunk of session entry ${missing.seq}`));
		return blobs ? blobs.remaining(answers) : [...new Set(hashes)];
	}

	/**
	 * Whether `store` keeps its sessions in this store's very tables, so that this store's transaction reads its rows: this
	 * store, or another session store opened on the same database with the same prefix, such as through another handle
	 * (#6560). A wrapper that serves sessions of its own does not.
	 */
	private sharesTablesWith(store: SessionStore): boolean {
		return store === this || (store instanceof SqlSessionStore && forkStoreRelation(store, this) === "same");
	}

	/**
	 * Clone a complete session, as `create` with every source entry and blob would, from a store on a handle this one
	 * cannot prove to be its own connection (#5594). The source is read a page at a time into the staging table, never
	 * while a transaction of this store is open, and the child is published in one transaction: see `fork-staging.ts`.
	 * `remainingBlobs` names the blobs left to copy with `copySessionBlobs`: those the source no longer holds.
	 */
	async createStagedFork(header: SessionRecordHeader, stream: SessionForkStream, source: ForkArchiveSource) {
		return this.writing(header.id, this.writeCreateStagedFork(header, stream, source));
	}

	private async writeCreateStagedFork(
		header: SessionRecordHeader,
		stream: SessionForkStream,
		source: ForkArchiveSource,
	): Promise<SessionWriteResult & { readonly remainingBlobs: readonly string[] }> {
		this.assertOpen();
		validateSessionHeader(header);
		const { createStagedFork } = await import("./fork-staging.js");
		return createStagedFork(this.forkStagingTarget(), header, stream, source);
	}

	/**
	 * Creates the fork staging table unless it exists, as `atomic storage migrate` does as the owner role (#5594): a
	 * runtime role without DDL privileges then stages bounded clones too. Opens never create it.
	 */
	async prepareForkStaging(): Promise<void> {
		this.assertOpen();
		const { cleanupForkStaging, ensureForkStagingTable } = await import("./fork-staging.js");
		await ensureForkStagingTable(this.database, this.dialect, this.forkStagingTable);
		await cleanupForkStaging(this.database, this.dialect, this.forkStagingTable, Number.POSITIVE_INFINITY);
	}

	/**
	 * Creates the chat records' table and index unless the ledger records them, as `atomic storage migrate` does as the
	 * owner role: a runtime role without DDL privileges then saves chat records too. Opens never create them; the first
	 * chat record does where `migrate` has not run.
	 */
	async prepareChatRecords(): Promise<void> {
		this.assertOpen();
		await this.chatRecords?.initialize();
	}

	/** Whether a deleted session with ID `sessionId` left rows forks still read. */
	private async hasForkTombstone(tx: SqliteExecutor, sessionId: string): Promise<boolean> {
		return (
			(await tx.get(`SELECT session_id FROM ${this.forkTables.forkTombstones} WHERE session_id = ?`, sessionId)) !==
			undefined
		);
	}

	/** This store's side of detaching and pinning shared fork history: see fork-detach-host.ts. */
	private forkHost() {
		return forkDetachHost({
			dialect: this.dialect,
			tables: this.tables,
			forkTables: this.forkTables,
			blobs: { legacyBlobData: this.legacyBlobData, chunkBytes: SESSION_BLOB_CHUNK_BYTES },
			entryLinks: this.entryLinks(),
			transaction: (body) => this.transaction(body, SESSION_TRANSACTION),
			readTransaction: (body, leading, leadingOnly) =>
				this.transaction(body, {
					...SESSION_READ,
					...(leading === undefined ? {} : { leading }),
					...(leadingOnly === true ? { leadingOnly: true } : {}),
				}),
			sessionTransaction: (sessionId, body, leading) =>
				this.transaction(body, this.sessionWrite(sessionId, ...(leading ?? []))),
		});
	}

	private forkLinks(): ForkLinkWrites {
		const index = sessionLinkTables(this.prefix);
		this.forkLinkStatements ??= forkLinkWrites(
			{
				entries: this.tables.entries,
				sessionLinks: index.sessionLinks,
				sources: index.sources,
				forkSegments: this.forkTables.forkSegments,
			},
			this.dialect,
		);
		return this.forkLinkStatements;
	}

	private entryLinks(): SessionEntryLinks {
		this.entryLinkStatements ??= sessionEntryLinks(this.prefix, this.dialect, this.forkTables.forkSegments);
		return this.entryLinkStatements;
	}

	/**
	 * @internal Opens the reader ahead of a read that comes soon, and has it run one statement, so its connection opens
	 * while the steps before that read run: on a network database, its handshake no longer comes before the read. Never
	 * fails: a reader that cannot open is opened again by the read, as {@link readerDatabase} does. True when it started
	 * opening one; false for a database without readers, a reader already opened, or a closed store.
	 */
	openReaderEarly(): boolean {
		if (this.database.openReader === undefined || this.reader !== undefined) return false;
		try {
			void Promise.resolve(this.readerDatabase())
				.then((reader) => (reader === this.database ? undefined : reader.get("SELECT 1")))
				.catch(() => undefined);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * @internal Gives every fork that shares history with `sessionId` its own copy of what it reads, so the session's
	 * rows no longer stay for them; see fork-detach.ts. Detaches a crash stopped are finished first. Nothing to do where
	 * shared-history forks are off.
	 */
	async detachForks(sessionId: string, options: ForkDetachOptions = {}): Promise<ForkDetachReport> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		if (!(await this.transaction((tx) => this.sharedHistoryForks(tx), SESSION_READ_GATE)))
			return { detached: [], reparented: [] };
		const report = await detachForkChildren(this.forkHost(), sessionId, options).catch((error: unknown) => {
			noteForkCopyRefusal(error, "detach");
			throw error;
		});
		await this.sweepReleasedForkRows([sessionId]);
		return report;
	}

	/** @internal Finishes every detach a crash stopped. Nothing to do where shared-history forks are off. */
	async resumeForkDetaches(): Promise<ForkDetachReport> {
		this.assertOpen();
		if (!(await this.transaction((tx) => this.sharedHistoryForks(tx), SESSION_READ_GATE)))
			return { detached: [], reparented: [] };
		return resumeForkDetaches(this.forkHost());
	}

	/**
	 * @internal Removes the rows of deleted sessions that no fork reads any more, a batch per transaction: `sessionIds`,
	 * and a few any earlier sweep left. Resolves with the sessions whose rows went.
	 */
	async sweepForkTombstones(sessionIds: readonly string[] = [], batchEntries?: number): Promise<string[]> {
		this.assertOpen();
		if (!(await this.transaction((tx) => this.sharedHistoryForks(tx), SESSION_READ_GATE))) return [];
		const { sweepForkTombstones } = await import("./fork-sweep.js");
		return sweepForkTombstones(this.forkHost(), sessionIds, batchEntries === undefined ? {} : { batchEntries });
	}

	private forkStagingTarget(): import("./fork-staging.js").ForkStagingTarget {
		return {
			database: this.database,
			dialect: this.dialect,
			table: this.forkStagingTable,
			tables: this.tables,
			legacyBlobData: this.legacyBlobData,
			entryChunkBytes: SESSION_ENTRY_CHUNK_BYTES,
			blobChunkBytes: SESSION_BLOB_CHUNK_BYTES,
			unchunkedSchemaVersion: SESSION_SCHEMA_VERSION_UNCHUNKED,
			chunkedSchemaVersion: SESSION_SCHEMA_VERSION_CHUNKED,
			ownsBlobs:
				this.getBlob === SqlSessionStore.prototype.getBlob && this.putBlob === SqlSessionStore.prototype.putBlob,
			transaction: (sessionId, body, leading) => this.transaction(body, this.sessionWrite(sessionId, ...leading)),
			summaryWrite: (header, lastSeq, summary, index) =>
				this.summaryWrite(header.id, { header, entries: [], lastSeq }, summary, index, lastSeq),
			create: (header, entries) => this.create(header, entries),
			newSessionRead: (id) => this.newSessionRead(id),
			startNewSession: async (tx, id, found) => {
				await this.startNewSession(tx, id, found as NewSessionRow | undefined, "fork");
			},
			sourceStoredEntryChunks: (source) => {
				const store = nativeForkReader(source, "entry");
				return store instanceof SqlSessionStore && store.readEntryChunk === SqlSessionStore.prototype.readEntryChunk
					? (reference, index) => store.readStoredEntryChunk(reference, index)
					: undefined;
			},
			rebuildResume: async (sessionId) => {
				await this.prepareResume(sessionId);
			},
			storedEntry,
			encode: (value) => this.encode(value),
			sourceEntryChunks: (source) => {
				const store = nativeForkReader(source, "entry");
				return store instanceof SqlSessionStore && store.readEntryChunk === SqlSessionStore.prototype.readEntryChunk
					? (reference) => store.readStoredChunks(reference)
					: undefined;
			},
			sourceBlobParts: (source) => {
				const store = nativeForkReader(source, "blob");
				return store instanceof SqlSessionStore && store.getBlob === SqlSessionStore.prototype.getBlob
					? (sessionId, hash, offset, legacyBytes) => store.readBlobPart(sessionId, hash, offset, legacyBytes)
					: undefined;
			},
			sourceBlobFirstParts: (source) => {
				const store = nativeForkReader(source, "blob");
				return store instanceof SqlSessionStore && store.getBlob === SqlSessionStore.prototype.getBlob
					? (sessionId, hashes, maxBytes) => store.readBlobFirstParts(sessionId, hashes, maxBytes)
					: undefined;
			},
		};
	}

	/**
	 * The stored chunk row `index` of the entry `reference` names, whole, in its generation; undefined when the entry is
	 * stored whole. One read where `readEntryChunk` would take one per 64 KiB of it (#5594).
	 */
	private async readStoredEntryChunk(
		reference: OversizedSessionEntry,
		index: number,
	): Promise<Uint8Array | undefined> {
		this.assertOpen();
		return this.readTransaction(reference.sessionId, async (tx) => {
			const { sessionId, epoch, seq } = reference;
			const head = await this.historyHead(tx, sessionId, true);
			if (head.epoch !== epoch) throw new SessionConflictError(sessionId, seq, head.lastSeq);
			const view = this.entriesView(await this.viewTables(tx, sessionId), sessionId, seq - 1, seq);
			const row = await tx.get<SqliteRow & { chunks: number; data: Uint8Array | null }>(
				withForkViews(
					[view],
					`SELECT e.chunks, c.data FROM ${view.name} e LEFT JOIN ${this.tables.entryChunks} c
					ON c.session_id = e.src_id AND c.seq = e.src_seq AND c.idx = ?`,
				),
				...view.params,
				index,
			);
			if (!row) throw new StorageUnavailableError(this.descriptor, new Error(`Missing session entry ${seq}`));
			if (Number(row.chunks) === 0) return undefined;
			if (row.data == null)
				throw new StorageUnavailableError(this.descriptor, new Error(`Missing chunk of session entry ${seq}`));
			return row.data;
		});
	}

	/** How many chunks the entry `reference` names is stored in, 0 when it is stored whole, in its generation. */
	private async readStoredChunks(reference: OversizedSessionEntry): Promise<number> {
		this.assertOpen();
		return this.readTransaction(reference.sessionId, async (tx) => {
			const { sessionId, epoch, seq } = reference;
			const head = await this.historyHead(tx, sessionId, true);
			if (head.epoch !== epoch) throw new SessionConflictError(sessionId, seq, head.lastSeq);
			const view = this.entriesView(await this.viewTables(tx, sessionId), sessionId, seq - 1, seq);
			const row = await tx.get<SqliteRow & { chunks: number }>(
				withForkViews([view], `SELECT chunks FROM ${view.name}`),
				...view.params,
			);
			if (!row) throw new StorageUnavailableError(this.descriptor, new Error(`Missing session entry ${seq}`));
			return Number(row.chunks);
		});
	}

	/**
	 * The headers of the blobs `hashes` of session `sessionId` in one read (#6560), each with its first chunk row when it
	 * is stored in chunks of at most `maxBytes` in all, as `readBlobPart` reads them at offset 0. A blob the session does
	 * not hold is left out; one in the legacy one-row layout comes without its value.
	 */
	private async readBlobFirstParts(
		sessionId: string,
		hashes: readonly string[],
		maxBytes: number,
	): Promise<Map<string, { readonly bytes: number; readonly chunks: number; readonly data?: Uint8Array }>> {
		this.assertOpen();
		const parts = new Map<string, { readonly bytes: number; readonly chunks: number; readonly data?: Uint8Array }>();
		if (hashes.length === 0) return parts;
		// Those a fork that shares its parent's history inherits are where its sources store them, its own first (#6560).
		const rows = await this.outsideTransaction(
			(tables) =>
				this.database.all<
					SqliteRow & { hash: string; bytes: number; chunks: number; data: Uint8Array | null; own: number }
				>(
					`SELECT b.hash, b.bytes, b.chunks, CASE WHEN b.chunks >= 0 AND b.bytes <= ? THEN c.data END AS data,
						CASE WHEN w.place = 0 THEN 1 ELSE 0 END AS own
				FROM ${this.blobPlaces(tables)} w JOIN ${this.tables.blobs} b
				ON b.session_id = w.owner AND ${inJsonList(this.dialect, "b.hash")}
				LEFT JOIN ${this.tables.blobChunks} c ON c.session_id = b.session_id AND c.hash = b.hash AND c.idx = 0
				${tables.guard === undefined ? "" : `WHERE ${tables.guard}`}
				ORDER BY own DESC, b.session_id`,
					maxBytes,
					...this.blobPlaceParams(tables, sessionId),
					JSON.stringify(hashes),
				),
			(found) => found.length > 0,
		);
		for (const row of rows)
			if (!parts.has(String(row.hash)))
				parts.set(String(row.hash), {
					bytes: Number(row.bytes),
					chunks: Number(row.chunks),
					...(row.data == null ? {} : { data: row.data }),
				});
		return parts;
	}

	/**
	 * The bytes of a blob from `offset`, a multiple of {@link SESSION_BLOB_CHUNK_BYTES}, so a staged clone never holds
	 * the whole of a large one (#5594): the stored chunk row there, or for a blob in the legacy one-row layout (`chunks`
	 * -1), at most `legacyBytes` cut from its data column by the database, which loads that one value itself for each
	 * cut; with `legacyBytes` 0, only its header. Nothing is converted or written.
	 */
	private async readBlobPart(
		sessionId: string,
		hash: string,
		offset: number,
		legacyBytes: number,
	): Promise<{ readonly bytes: number; readonly chunks: number; readonly data?: Uint8Array } | undefined> {
		this.assertOpen();
		// The data column exists only in SQLite tables written before chunked blobs.
		const cut = this.legacyBlobData && legacyBytes > 0;
		const legacy = cut ? "CASE WHEN b.chunks = -1 THEN substr(b.data, ?, ?) ELSE c.data END" : "c.data";
		// Where the session's view stores the blob (#6560), the part in the same statement.
		const row = await this.outsideTransaction(
			(tables) =>
				this.database.get<SqliteRow & { bytes: number; chunks: number; data: Uint8Array | null }>(
					`SELECT b.bytes, b.chunks, ${legacy} AS data
				FROM ${this.blobPlaces(tables)} w JOIN ${this.tables.blobs} b ON b.session_id = w.owner AND b.hash = ?
				LEFT JOIN ${this.tables.blobChunks} c ON c.session_id = b.session_id AND c.hash = b.hash AND c.idx = ?
				${tables.guard === undefined ? "" : `WHERE ${tables.guard}`}
				ORDER BY w.place, b.session_id LIMIT 1`,
					...(cut ? [offset + 1, legacyBytes] : []),
					...this.blobPlaceParams(tables, sessionId),
					hash,
					Math.floor(offset / SESSION_BLOB_CHUNK_BYTES),
				),
			(found) => found !== undefined,
		);
		if (row === undefined) return undefined;
		return { bytes: Number(row.bytes), chunks: Number(row.chunks), ...(row.data == null ? {} : { data: row.data }) };
	}

	/**
	 * A fork from a stream of the source's rows. Where the database has shared history (#6560), the child stores no copy
	 * of the rows the source stores unchanged: its segments name them, and it stores only the rows the stream changed or
	 * added. A stream of the source's whole history, as it stands, reads no row at all.
	 */
	private async createStreamedFork(header: SessionRecordHeader, stream: SessionForkStream, source: ForkArchiveSource) {
		this.assertOpen();
		validateSessionHeader(header);
		for (let attempt = 0, ordered = false; ; attempt++) {
			// Once this store has seen shared history, the reads that lock the source go out with the transaction's start.
			const reads = this.sharedHistorySeen
				? this.sharedForkReads(header.id, source.sessionId, stream.prefix !== undefined, ordered)
				: undefined;
			try {
				// The schema check goes out with the fork's first reads, as a `create`'s does: its writes wait for it.
				return await this.transactionCheckedAlongside(
					(tx, checked) => this.writeStreamedFork(tx, checked, header, stream, source, reads),
					this.sessionWrite(header.id, ...(reads === undefined ? [] : sharedForkLeading(reads))),
				);
			} catch (error) {
				if (error instanceof ForkChildTombstoned && !ordered) ordered = true;
				else if (!(error instanceof ForkSourcesMoved) || attempt >= 3) throw error;
			}
		}
	}

	private async writeStreamedFork(
		tx: SqliteExecutor,
		checked: Promise<void>,
		header: SessionRecordHeader,
		stream: SessionForkStream,
		source: ForkArchiveSource,
		reads: SharedForkReads | undefined,
	) {
		const sharedRead = this.leadingForkDonor(tx, header.id, source, reads);
		const withState = stream.prefix !== undefined;
		let shared = (await this.sharedHistoryForks(tx))
			? await (sharedRead ??
					this.sharedForkDonor(
						tx,
						header.id,
						source,
						this.sharedForkReads(header.id, source.sessionId, withState),
					))
			: undefined;
		const read = shared ?? (await this.forkDonor(tx, header.id, source));
		await checked;
		// As `create`: the rows a deleted session with the child's ID left for forks go first. Without shared history, no
		// session left any.
		if (shared !== undefined) shared = await this.startSharedFork(tx, header.id, shared, source, withState);
		const head = shared ?? read;
		const prefix = stream.prefix;
		if (
			shared !== undefined &&
			prefix !== undefined &&
			prefix.sessionId === source.sessionId &&
			prefix.through <= shared.lastSeq &&
			(prefix.epoch === undefined || prefix.epoch === shared.epoch)
		) {
			const cached = this.lastForkCut;
			const atHead = prefix.through === shared.lastSeq;
			const captured =
				!atHead &&
				cached?.sessionId === source.sessionId &&
				cached.index.seq === prefix.through &&
				cached.index.epoch === shared.epoch
					? cached
					: undefined;
			const state = atHead
				? shared.state
				: captured === undefined
					? undefined
					: (JSON.parse(captured.state) as StoredSummaryState);
			// At the head, the index this store's last write of the donor left, where the donor's row is that write's; else
			// the donor's index, which can be a few appends behind in its `resume_index` column, folded forward (#7111).
			const kept = this.writtenStates.get(source.sessionId);
			const stored =
				captured?.index ??
				(atHead &&
				kept !== undefined &&
				kept.revision === shared.revision &&
				kept.lastSeq === shared.lastSeq &&
				kept.state.epoch === shared.epoch &&
				kept.index?.seq === prefix.through
					? kept.index
					: undefined) ??
				(state === undefined
					? undefined
					: storedResumeIndex(
							state,
							atHead && this.resumeIndexColumn && state.resumeAt !== undefined ? shared.resumeIndex : undefined,
							prefix.through,
						));
			const index =
				stored === undefined || stored.seq === prefix.through
					? stored
					: await this.foldForward(tx, source.sessionId, stored, prefix.through);
			if (state !== undefined && index !== undefined && (state.parentLinksCheckedThrough ?? -1) >= prefix.through)
				return this.writeSharedPrefixFork(tx, header, source.sessionId, shared, state, index);
		}
		const { encodedForkRow } = await import("./fork-row-bytes.js");
		const { foldForkRow } = await import("./fork-row-index.js");
		const reader = new SqlSessionStore(
			{
				descriptor: this.database.descriptor,
				dialect: this.dialect,
				readOnly: true,
				exec: tx.exec.bind(tx),
				get: tx.get.bind(tx),
				run: tx.run.bind(tx),
				all: tx.all.bind(tx),
				transaction: async (cb) => cb(tx),
				close: async () => {},
			},
			this.tables,
			this.prefix,
			this.cwdMatcher,
			this.legacyBlobData,
			undefined,
			this.entryByteLength,
			undefined,
			this.resumeIndexColumn,
		);
		// The reader's reads outside a transaction run in this one, which has read the schema already.
		reader.sharedHistorySeen = await this.sharedHistoryForks(tx);
		// The source's resume index, read only for a stream that asks for a branch's span.
		let donorIndex: Promise<SessionResumeIndex> | undefined;
		reader.readBranchSpan = async (id, cut) => {
			donorIndex ??= reader.prepareResume(source.sessionId).then((prepared) => prepared.index);
			return transcriptBranchSpan(id, await donorIndex, cut);
		};
		reader.readEntryChunk = this.forkChunkReader(tx, await this.viewTables(tx), reader, source.sessionId, head.epoch);
		// The source's rows the child keeps unchanged, copied a run at a time rather than written a row at a time (#6560),
		// or, with shared history, named by the child's segments.
		const copies = new ForkRowRuns(this.tables, header.id, source.sessionId);
		const lineage = this.lineageTables();
		const runs =
			shared === undefined
				? undefined
				: new ForkSegmentRuns(lineage, header.id, {
						id: source.sessionId,
						segments: shared.segments,
						length: shared.lastSeq,
					});
		const viewTables = await this.viewTables(tx);
		const lookup = async (id: string) =>
			(runs ?? copies).heldSeq(id) ?? this.seqOfEntry(tx, viewTables, header.id, id);
		let summary = applySessionSummaryEntries(undefined, []).state;
		let index = foldSessionResume(undefined, []),
			seq = 0;
		const repairer = new SessionParentRepairer(header.id);
		const hashes = new Set<string>();
		const writes = new SentWrites(tx);
		const blobs: { copy?: ForkBlobCopy | undefined } = {};
		let copiedRows = false;
		const ownSeqs: number[] = [];
		const remainingBlobs = await writes.around(async () => {
			for await (const original of stream.read(reader, async (id) => (await lookup(id)) !== undefined)) {
				const entry = repairer.repair(original.entry, seq + 1, original.parentRecordedLater);
				const row = pairedForkEntry(original, entry);
				index = await foldForkRow(index, row, lookup);
				const listed = applySessionSummaryEntries(summary, [entry]);
				summary = listed.state;
				const unchanged = row.stored?.sessionId === source.sessionId && row.edits === undefined;
				if (entry.type === "custom" && entry.customType === "atomic.tool-output" && !(unchanged && runs)) {
					const hash = (entry.data as { hash?: string })?.hash;
					if (typeof hash === "string") hashes.add(hash);
				}
				if (unchanged && runs !== undefined) {
					runs.add(row.stored!.seq, seq + 1, entry.id);
					if (runs.full) await writes.send(runs.drain());
					seq++;
					continue;
				}
				if (row.stored?.sessionId === source.sessionId && row.edits === undefined) {
					copiedRows = true;
					copies.add(row.stored.seq, seq + 1, entry.id);
					await writes.send(this.entryWrites(header.id, [], seq, listed.texts, false));
					if (copies.full) await writes.send(copies.drain());
					seq++;
					continue;
				}
				await writes.send(runs?.drain() ?? copies.drain());
				if (runs !== undefined) ownSeqs.push(seq + 1);
				if (!row.reference) {
					await writes.send(this.entryWrites(header.id, [entry], seq, listed.texts, false));
				} else {
					copiedRows = true;
					const encoded = await encodedForkRow(reader, row);
					const chunks = Math.ceil(encoded.size / SESSION_ENTRY_CHUNK_BYTES);
					await tx.run(
						`INSERT INTO ${this.tables.entries} (session_id,seq,entry_id,entry_json,chunks) VALUES (?,?,?,?,?)`,
						header.id,
						seq + 1,
						entry.id,
						JSON.stringify({ type: entry.type, id: entry.id, parentId: entry.parentId ?? null }),
						chunks,
					);
					let n = 0,
						used = 0,
						buffer = new Uint8Array(SESSION_ENTRY_CHUNK_BYTES);
					const write = async () => {
						await tx.run(
							`INSERT INTO ${this.tables.entryChunks} (session_id,seq,idx,data) VALUES (?,?,?,?)`,
							header.id,
							seq + 1,
							n++,
							buffer.subarray(0, used),
						);
						used = 0;
					};
					for await (const part of encoded.chunks())
						for (let start = 0; start < part.length; ) {
							const count = Math.min(part.length - start, buffer.length - used);
							buffer.set(part.subarray(start, start + count), used);
							start += count;
							used += count;
							if (used === buffer.length) await write();
						}
					if (used) await write();
					if (n !== chunks) throw new StorageError("Incomplete historical entry in fork");
					await writes.send(this.entryWrites(header.id, [], seq, listed.texts, false));
				}
				seq++;
			}
			const last: CountedStatement[] = [...(runs?.drain() ?? copies.drain())];
			if (runs !== undefined) {
				assertForkSegments(header.id, runs.segments, seq);
				last.push(forkLineageWrite(lineage, header.id, { parentId: source.sessionId, cutSeq: head.lastSeq }));
				// The links of the rows the child stores, behind every one of them, in seq order (see `forkLinks`).
				if (runs.segments.length > 0) for (const own of ownSeqs) last.push(this.forkLinks().entry(header.id, own));
			}
			const statement = this.summaryWrite(header.id, { header, entries: [], lastSeq: seq }, summary, index, seq);
			last.push(statement.statement);
			if (!copiedRows && hashes.size === 0) {
				// Every row the child stores was written whole from what the stream gave, and it has no blob to copy: nothing
				// to check after them, so the last writes go out with the commit where the connection is pipelined.
				last.push(this.forkVersionStep(header.id));
				if (transactionFinisher(tx)?.(last) !== true) await writes.send(last);
				return { remaining: [], epoch: statement.epoch, finished: true };
			}
			await writes.send(last);
			blobs.copy = this.forkBlobCopy(source.sessionId, header.id, hashes);
			const remaining = await this.finishForkCopy(tx, writes, header.id, blobs.copy, hashes);
			return { remaining, epoch: statement.epoch, finished: false };
		});
		if (!remainingBlobs.finished) await this.finishFork(tx, header.id);
		return {
			lastSeq: seq,
			epoch: remainingBlobs.epoch,
			remainingBlobs: remainingBlobs.remaining,
			...(repairer.repaired.length > 0 ? { repaired: repairer.repaired } : {}),
		};
	}

	/**
	 * The donor `reads` read, when the fork made them, asked for at once: its reads then go out beside the schema check,
	 * in one wait for the connection, as a `create`'s first read does. The fork uses it only once the schema it checks in
	 * this transaction has shared history: a store that saw shared history may meet a database whose schema says
	 * otherwise, and a fork there never names its source's rows. Unused, its failure is nobody's.
	 */
	private leadingForkDonor(
		tx: SqliteExecutor,
		child: string,
		source: ForkArchiveSource,
		reads: SharedForkReads | undefined,
	): Promise<SharedForkDonor> | undefined {
		if (reads === undefined) return undefined;
		const read = this.sharedForkDonor(tx, child, source, reads);
		read.catch(() => {});
		return read;
	}

	/** Notes the sessions session `id`'s segments name, which a fork of it locks. */
	private noteForkSources(id: string, sources: readonly string[]): void {
		this.forkSources.delete(id);
		this.forkSources.set(id, sources);
		while (this.forkSources.size > 16) this.forkSources.delete(this.forkSources.keys().next().value!);
	}

	/** The fork tables of this store's database, which exist once it has shared history (#6560). */
	private lineageTables(): ForkLineageTables {
		return {
			sessions: this.tables.sessions,
			forkSegments: this.forkTables.forkSegments,
			forkLineage: this.forkTables.forkLineage,
		};
	}

	/**
	 * The reads that begin a fork of session `donor` into `child` with shared history (#6560), in order: whether the child
	 * exists; the tombstones of the deleted sessions among the donor's sources, locked `key-share`; the rows of the donor
	 * and of the sessions its segments name, as the statement starts or as this store last saw them, each locked
	 * `key-share` in id order, unless the child exists, with the donor's watermark and generation, and with `withState`
	 * its summary state; then the donor's segments, read once those locks are held.
	 */
	private sharedForkReads(child: string, donor: string, withState: boolean, ordered = false): SharedForkReads {
		const ids = [...new Set([donor, ...(this.forkSources.get(donor) ?? [])])].sort();
		const tombstoneIds = ordered ? [...new Set([...ids, child])].sort() : ids;
		const epoch = `COALESCE(${this.dialect.jsonText("summary_state", "epoch")}, ${this.dialect.jsonText("summary_state", "resume", "epoch")}, revision)`;
		const readers = ordered
			? ` OR id IN (SELECT session_id FROM ${this.forkTables.forkSegments} WHERE source_id = ?)`
			: "";
		return {
			exists: this.newSessionRead(child),
			ordered,
			lock: {
				sql: `SELECT id, last_seq, CASE WHEN id = ? THEN ${epoch} END AS epoch${withState ? ", CASE WHEN id = ? THEN summary_state END AS summary_state" : ""}${withState && this.resumeIndexColumn ? ", CASE WHEN id = ? THEN resume_index END AS resume_index, CASE WHEN id = ? THEN revision END AS revision" : ""}
					FROM ${this.tables.sessions} WHERE (${inJsonList(this.dialect, "id")}
						OR id IN (SELECT source_id FROM ${this.forkTables.forkSegments} WHERE session_id = ?)${readers})
					AND NOT EXISTS (SELECT 1 FROM ${this.tables.sessions} c WHERE c.id = ?) ORDER BY id${this.dialect.lockClause(ordered ? "update" : "key-share")}`,
				params: [
					donor,
					...(withState ? [donor] : []),
					...(withState && this.resumeIndexColumn ? [donor, donor] : []),
					JSON.stringify(ids),
					donor,
					...(ordered ? [child] : []),
					child,
				],
			},
			// A source deleted while forks still read it keeps only a tombstone, which the sweep that removes its rows and a
			// session created under its ID lock: the fork locks it too, before the sessions rows, in ascending id order
			// (see fork-pins.ts). When `ordered` is set, the child's own tombstone is locked in the same sorted statement.
			tombstones: {
				sql: `SELECT session_id FROM ${this.forkTables.forkTombstones} WHERE ${inJsonList(this.dialect, "session_id")}
					OR session_id IN (SELECT source_id FROM ${this.forkTables.forkSegments} WHERE session_id = ?)
					ORDER BY session_id${this.dialect.lockClause(ordered ? "update" : "key-share")}`,
				params: [JSON.stringify(tombstoneIds), donor],
			},
			segments: {
				sql: `SELECT source_id, from_seq, to_seq, base_seq FROM ${this.forkTables.forkSegments} WHERE session_id = ? ORDER BY idx`,
				params: [donor],
			},
		};
	}

	/**
	 * The donor of a fork with shared history (#6560), from `reads`: its watermark, as the locking read found it, is the
	 * fork's cut-off. Throws `ForkSourcesMoved`, for the fork to run again, when the donor's segments name a session the
	 * reads did not lock: the donor's segments changed since this store last forked it.
	 */
	private async sharedForkDonor(
		tx: SqliteExecutor,
		child: string,
		source: ForkArchiveSource,
		reads: SharedForkReads,
	): Promise<SharedForkDonor> {
		type Locked = SqliteRow & {
			id: string;
			last_seq: number;
			epoch: string | null;
			summary_state?: string | null;
			resume_index?: string | null;
			revision?: string | null;
		};
		type Segment = SqliteRow & { source_id: string; from_seq: number; to_seq: number; base_seq: number };
		const settle = <T>(read: Promise<T>) =>
			read.then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			);
		const existing = settle(tx.get<NewSessionRow>(reads.exists.sql, ...reads.exists.params));
		const tombstones = settle(
			tx.all<SqliteRow & { session_id: string }>(reads.tombstones.sql, ...reads.tombstones.params),
		);
		const locked = settle(tx.all<Locked>(reads.lock.sql, ...reads.lock.params));
		const segmentRows = settle(tx.all<Segment>(reads.segments.sql, ...reads.segments.params));
		for (const read of [existing, tombstones, locked, segmentRows]) {
			const answer = await read;
			if ("error" in answer) throw answer.error;
		}
		const answer = <T>(read: { value: T } | { error: unknown }) => (read as { value: T }).value;
		const found = answer(await existing);
		if (found?.id != null) throw new SessionExistsError(child);
		const row = answer(await locked).find((candidate) => String(candidate.id) === source.sessionId);
		if (row === undefined) throw new SessionNotFoundError(source.sessionId);
		const segments = answer(await segmentRows).map((segment) => ({
			sourceId: String(segment.source_id),
			fromSeq: Number(segment.from_seq),
			toSeq: Number(segment.to_seq),
			baseSeq: Number(segment.base_seq),
		}));
		const sources = [...new Set(segments.map((segment) => segment.sourceId))].sort();
		this.noteForkSources(source.sessionId, sources);
		// The locking reads found the donor's sources as each statement began. One that moved the donor's history while the
		// reads waited for their locks may have named others since, or deleted one between the two reads: the fork then runs
		// again, locking those.
		const lockedIds = new Set([
			...answer(await locked).map((candidate) => String(candidate.id)),
			...answer(await tombstones).map((candidate) => String(candidate.session_id)),
		]);
		if (sources.some((id) => !lockedIds.has(id))) throw new ForkSourcesMoved();
		const lastSeq = Number(row.last_seq);
		const epoch = String(row.epoch);
		if (source.epoch !== undefined && epoch !== source.epoch)
			throw new SessionConflictError(source.sessionId, 0, lastSeq);
		return {
			lastSeq,
			epoch,
			segments,
			child: found,
			ordered: reads.ordered,
			...(typeof row.summary_state === "string"
				? {
						state: JSON.parse(row.summary_state) as StoredSummaryState,
						resumeIndex: row.resume_index,
						...(typeof row.revision === "string" ? { revision: row.revision } : {}),
					}
				: {}),
		};
	}

	/**
	 * A fork with shared history of an exact complete-session cut (#6560): its segments, its lineage and its session
	 * row, whose summary is the donor's at the chosen cut in a generation of its own, and no row of any entry.
	 */
	private async writeSharedPrefixFork(
		tx: SqliteExecutor,
		header: SessionRecordHeader,
		donorId: string,
		donor: SharedForkDonor,
		state: StoredSummaryState,
		index: SessionResumeIndex,
	): Promise<SessionWriteResult & { readonly remainingBlobs: readonly string[] }> {
		const through = index.seq;
		const epoch = newRevision();
		const segments = prefixForkSegments(donorId, donor.segments, donor.lastSeq, through);
		const { resume: _resume, windowResume: _window, epoch: _epoch, ...listed } = state;
		const summary = this.summaryWrite(
			header.id,
			{ header, entries: [], lastSeq: through },
			{ ...listed, epoch } as StoredSummaryState,
			{ ...index, epoch },
			through,
		);
		const lineage = this.lineageTables();
		assertForkSegments(header.id, segments, through);
		const statements = [
			...forkSegmentInserts(lineage, header.id, 0, segments),
			forkLineageWrite(lineage, header.id, { parentId: donorId, cutSeq: through }),
			summary.statement,
		];
		// The transaction's last writes: where its connection is pipelined, they go out with its commit.
		if (transactionFinisher(tx)?.(statements) !== true)
			for (const { sql, params } of statements) await tx.run(sql, ...params);
		return { lastSeq: through, epoch: summary.epoch, remainingBlobs: [] };
	}

	/**
	 * `readEntryChunk` for a fork's reader bound to transaction `tx`, reading session `source` in generation `epoch`: a
	 * read of an entry fetches a whole stored chunk row, or a part as large of an entry stored whole, and answers the next
	 * reads of it from that, so an entry costs a round trip a chunk, not one every 64 KiB (#6560). The fork holds the
	 * source's row, so its generation cannot change meanwhile. Other reads go to `reader` as before.
	 */
	private forkChunkReader(
		tx: SqliteExecutor,
		tables: ForkViewTables,
		reader: SqlSessionStore,
		source: string,
		epoch: string,
	): NonNullable<SessionStore["readEntryChunk"]> {
		const json = this.dialect.name === "sqlite" ? "CAST(e.entry_json AS BLOB)" : "convert_to(e.entry_json, 'UTF8')";
		let held: { readonly seq: number; readonly start: number; readonly data: Uint8Array } | undefined;
		return async (reference, offset, bytes = SESSION_HISTORY_CHUNK_BYTES) => {
			if (reference.sessionId !== source || reference.epoch !== epoch)
				return SqlSessionStore.prototype.readEntryChunk.call(reader, reference, offset, bytes);
			const part = Math.floor(offset / SESSION_ENTRY_CHUNK_BYTES);
			const start = part * SESSION_ENTRY_CHUNK_BYTES;
			if (held?.seq !== reference.seq || held.start !== start) {
				const view = this.entriesView(tables, source, reference.seq - 1, reference.seq);
				const row = await tx.get<SqliteRow & { data: Uint8Array | null }>(
					withForkViews(
						[view],
						`SELECT CASE WHEN e.chunks > 0
						THEN (SELECT c.data FROM ${this.tables.entryChunks} c WHERE c.session_id = e.src_id AND c.seq = e.src_seq AND c.idx = ?)
						ELSE substr(${json}, CAST(? AS INTEGER), CAST(? AS INTEGER)) END AS data
					FROM ${view.name} e`,
					),
					...view.params,
					part,
					start + 1,
					SESSION_ENTRY_CHUNK_BYTES,
				);
				if (row?.data == null || row.data.byteLength <= offset - start)
					return SqlSessionStore.prototype.readEntryChunk.call(reader, reference, offset, bytes);
				held = { seq: reference.seq, start, data: row.data };
			}
			const from = offset - start;
			return held.data.subarray(
				from,
				from + Math.min(Math.max(1, Math.trunc(bytes) || 1), SESSION_HISTORY_PAGE_BYTES),
			);
		};
	}

	async append(sessionId: string, entries: readonly SessionEntry[], options: SessionWriteOptions) {
		return this.writing(sessionId, this.writeAppend(sessionId, entries, options), true);
	}

	private async writeAppend(
		sessionId: string,
		input: readonly SessionEntry[],
		options: SessionWriteOptions,
	): Promise<SessionWriteResult> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		const fast = await this.appendThroughFunction(sessionId, input, options);
		if (fast !== undefined) return fast;
		validateSessionEntries(input);
		const wanted = new Set<string>();
		for (const { id, parentId } of input) {
			wanted.add(id);
			if (parentId !== null) wanted.add(parentId);
		}
		const candidates = [...wanted];
		const stateWritten = this.writtenStates.get(sessionId);
		const leading = this.headRead(
			sessionId,
			options,
			true,
			true,
			this.parentFacts(sessionId, candidates),
			stateWritten,
		);
		let written: WrittenEntry[] = [];
		let writtenRow: WrittenRow | undefined;
		let writtenState: StoredSummaryState | undefined;
		let writtenIndex: SessionResumeIndex | undefined;
		let throughFunction = false;
		const appended = await this.transactionCheckedAlongside(
			async (tx, checked) => {
				writtenRow = undefined;
				writtenState = undefined;
				writtenIndex = undefined;
				const {
					row: previous,
					state: summaryState,
					index: storedIndex,
				} = await this.forWrite(tx, sessionId, options, true, true, leading, stateWritten);
				// A logical fork can see earlier rows stored by a donor; its own rows are not the whole session.
				const forked =
					previous.forked !== undefined
						? Number(previous.forked) === 1
						: (await this.sharedHistoryForks(tx)) && (await this.hasForkSegments(tx, sessionId));
				let facts = previous.parent_facts;
				if (forked && candidates.length > 0) {
					const statement = this.parentFacts(sessionId, candidates, await this.viewTables(tx, sessionId))!;
					facts = (await tx.get<SqliteRow & { parent_facts: string }>(statement.sql, ...statement.params))
						?.parent_facts;
				}
				const prepared = await this.repairAppendParents(tx, sessionId, input, previous.last_seq, facts);
				const entries = prepared.entries;
				const lastSeq = previous.last_seq + entries.length;
				const summary = this.summaryWrite(
					sessionId,
					{ header: JSON.parse(previous.header_json) as SessionRecordHeader, entries, lastSeq },
					summaryState,
					await this.appendedResume(
						tx,
						sessionId,
						storedIndex === undefined
							? undefined
							: await this.foldForward(tx, sessionId, storedIndex, previous.last_seq),
						previous.last_seq,
						entries,
					),
				);
				written = [];
				const statements = this.entryWrites(sessionId, entries, previous.last_seq, summary.texts, true, written);
				await checked;
				// A session with fork segments links its entries itself, behind them in the same batch (see `forkLinks`).
				// Its appends go through a transaction, never the append function, which writes no link; they still read
				// the state and the index this one leaves rather than the database (#7111).
				writtenRow = summary.row;
				writtenState = summary.state;
				writtenIndex = summary.index;
				throughFunction = !forked;
				const links = forked
					? entries.map((_, index) => this.forkLinks().entry(sessionId, previous.last_seq + index + 1))
					: [];
				await this.writeEntries(
					tx,
					summary.statement,
					links.length === 0 ? statements : thenAll(statements, links),
				);
				// The generation the session is in once this commits: the one a fork of it later finds, while only appends
				// follow.
				return { lastSeq, epoch: summary.epoch, ...repairedWriteResult(prepared) };
			},
			this.sessionWrite(sessionId, leading),
		).catch((error: unknown) => {
			// Nothing is known of the row a failed write left: the next append reads it.
			this.forgetWritten(sessionId);
			throw error;
		});
		this.noteWritten(sessionId, appended.epoch, written);
		this.rememberWritten(sessionId, writtenRow, writtenState, writtenIndex, throughFunction);
		const { epoch: _epoch, ...result } = appended;
		return result;
	}

	/**
	 * Remembers `row`, the session's row a committed write of this store left, for the next append to plan from, where
	 * appends go through the append function (unless `throughFunction` is false), and `state`, the summary state it
	 * stores, with `index`, the resume index as of the write, for the next append to read rather than the database
	 * (#7111); forgets them when `row` is undefined. At most {@link WRITTEN_ROWS} sessions are remembered, the latest
	 * written, and states and indexes of at most {@link WRITTEN_STATE_BYTES} bytes together.
	 */
	private rememberWritten(
		sessionId: string,
		row: WrittenRow | undefined,
		state?: StoredSummaryState,
		index?: SessionResumeIndex,
		throughFunction = true,
	): void {
		this.forgetWritten(sessionId);
		if (row === undefined) return;
		if (state !== undefined) {
			const bytes = Buffer.byteLength(row.summary_state, "utf8");
			// The index's text was last measured where it was written; it grows by little in between.
			const cost = bytes + (this.resumeIndexColumn ? (state.resumeBytes ?? 0) : 0);
			const tail = typeof state.epoch === "string" ? `,"epoch":${JSON.stringify(state.epoch)}}` : undefined;
			// Only a state whose generation ends its text can be told apart from a rewrite that starts another one.
			if (cost <= WRITTEN_STATE_BYTES && tail !== undefined && row.summary_state.endsWith(tail)) {
				this.writtenStates.set(sessionId, {
					revision: row.revision,
					lastSeq: row.last_seq,
					bytes,
					tail,
					state,
					index,
					cost,
				});
				this.writtenStateBytes += cost;
				// Past the count, the oldest short session's state goes first: one that takes little to read back. A long
				// session's, which takes a reread of megabytes, stays while a hundred subagents' sessions are written.
				while (this.writtenStates.size > WRITTEN_ROWS) this.forgetWrittenState(this.oldestWrittenState(true));
				while (this.writtenStateBytes > WRITTEN_STATE_BYTES)
					this.forgetWrittenState(this.oldestWrittenState(false));
			}
		}
		if (this.appendFunction === undefined || !throughFunction) return;
		this.writtenRows.set(sessionId, row);
		while (this.writtenRows.size > WRITTEN_ROWS) this.writtenRows.delete(this.writtenRows.keys().next().value!);
	}

	/**
	 * The session whose kept state was written longest ago, of those whose state and index take less than
	 * {@link WRITTEN_STATE_SHORT_BYTES} where `short` is set and there is one.
	 */
	private oldestWrittenState(short: boolean): string {
		if (short)
			for (const [sessionId, { cost }] of this.writtenStates) if (cost < WRITTEN_STATE_SHORT_BYTES) return sessionId;
		return this.writtenStates.keys().next().value!;
	}

	/** Forgets the row and the summary state this store's last write of `sessionId` left. */
	private forgetWritten(sessionId: string): void {
		this.writtenRows.delete(sessionId);
		this.forgetWrittenState(sessionId);
	}

	private forgetWrittenState(sessionId: string): void {
		const state = this.writtenStates.get(sessionId);
		if (state === undefined) return;
		this.writtenStates.delete(sessionId);
		this.writtenStateBytes -= state.cost;
	}

	/**
	 * Appends `entries` in one round trip through the session append function, planned from the row this store's last
	 * write of the session left (#6599). The function takes the session's locks as a session write transaction does,
	 * checks the schema version, the session and its expected seq as `forWrite` does, writes nothing unless the stored
	 * row is still the one planned from, checks the snapshot blobs as `assertStored` does, and writes the row, the
	 * entries and their search texts in the order an append's transaction does. Undefined, having written nothing, when
	 * the append is not one it plans (no function, no remembered row, a row other than the stored one, invalid entries,
	 * a chunked entry or more than one batch of writes, an entry that refers back past the resume window): the caller
	 * then appends in a transaction as before, which reads the row itself and reports what fails.
	 */
	private async appendThroughFunction(
		sessionId: string,
		entries: readonly SessionEntry[],
		options: SessionWriteOptions,
	): Promise<{ readonly lastSeq: number } | undefined> {
		const fn = this.appendFunction;
		const autocommit = this.database.autocommit?.bind(this.database);
		const previous = this.writtenRows.get(sessionId);
		if (fn === undefined || autocommit === undefined || previous === undefined) return undefined;
		if (previous.last_seq !== options.expectSeq) return undefined;
		const remembered = this.writtenStates.get(sessionId);
		// The function checks the stored row against `previous` before it writes, so the state it was written from will do.
		const kept = remembered?.revision === previous.revision && remembered.lastSeq === previous.last_seq;
		const state = kept ? remembered.state : (JSON.parse(previous.summary_state) as StoredSummaryState);
		if (options.epoch !== undefined && state.epoch !== options.epoch) return undefined;
		const window = kept ? remembered.index : windowIndex(state, previous.last_seq);
		// The function writes no `resume_index` column: an append that would plan without the index, or write it, goes
		// through a transaction (#7111).
		if (this.resumeIndexColumn && state.resumeAt !== undefined && window === undefined) return undefined;
		// An entry whose resume fold looks up an earlier entry's seq reads in the append's transaction.
		if (isSessionResumeIndex(window, previous.last_seq) && foreignResumeIds(window, entries).length > 0)
			return undefined;
		const parents = previous.parents;
		try {
			validateSessionEntries(entries);
			validateSessionParentWrites(
				entries,
				previous.last_seq,
				(id) => parents?.positions.get(id) ?? (id === previous.lastEntryId ? previous.last_seq : undefined),
				parents?.detached,
			);
		} catch {
			return undefined;
		}
		const lastSeq = previous.last_seq + entries.length;
		const summary = this.summaryWrite(
			sessionId,
			{ header: JSON.parse(previous.header_json) as SessionRecordHeader, entries, lastSeq },
			state,
			await this.appendedResume(this.database, sessionId, window, previous.last_seq, entries),
		);
		if (summary.indexWritten) return undefined;
		const rows: [string, string][] = [];
		const written: WrittenEntry[] = [];
		let bytes = statementBytes(summary.statement);
		for (const [index, entry] of entries.entries()) {
			const json = this.encode(entry);
			const stored = storedEntry(entry, json);
			bytes += entry.id.length + stored.json.length;
			if (stored.chunks.length > 0 || bytes > STATEMENT_BATCH_BYTES) return undefined;
			rows.push([entry.id, stored.json]);
			written.push({ entry, seq: previous.last_seq + index + 1, json });
		}
		const texts = summary.texts.map(({ index, text }): [number, string] => [
			previous.last_seq + index + 1,
			this.encode(text),
		]);
		const { concurrency = { kind: "serial" } } = sessionWriteTransaction(this.tables.sessions, sessionId);
		const facts =
			parents === undefined
				? this.parentFacts(
						sessionId,
						entries.map(({ id }) => id),
					)
				: undefined;
		const rest = Array.from({ length: 20 }, () => "?").join(", ");
		const [answer] = (await autocommit(
			{
				sql:
					facts === undefined
						? `SELECT outcome, detail FROM ${fn}(?, ?, ?, ?, ${rest})`
						: `WITH ready AS MATERIALIZED (SELECT CAST(? AS text) AS session_id WHERE (${facts.sql}) = '[]')
						SELECT outcome, detail FROM ready CROSS JOIN LATERAL ${fn}(?, ?, ?, ready.session_id, ${rest})`,
				params: [
					...(facts === undefined ? [] : [sessionId, ...facts.params]),
					concurrency.kind === "serial" ? (concurrency.domain ?? "") : "",
					SESSION_SCHEMA_VERSION_UNCHUNKED,
					SESSION_SCHEMA_VERSION,
					...(facts === undefined ? [sessionId] : []),
					previous.last_seq,
					previous.revision,
					await sha256Hex(new TextEncoder().encode(`${previous.header_json}\n${previous.summary_state}`)),
					null,
					// The function takes the row's columns but `resume_index`, which an append it plans never writes.
					...summary.statement.params.slice(1, this.resumeIndexColumn ? -1 : undefined),
					JSON.stringify(rows),
					JSON.stringify(texts),
				],
			},
			concurrency,
		)) as AppendOutcomeRow[];
		switch (answer?.outcome) {
			case "appended":
				this.noteWritten(sessionId, summary.epoch, written);
				if (parents !== undefined && lastSeq <= WRITTEN_PARENT_POSITIONS) {
					for (const { entry, seq } of written) parents.note(entry, seq);
					this.rememberWritten(sessionId, { ...summary.row, parents }, summary.state, summary.index);
				} else this.rememberWritten(sessionId, summary.row, summary.state, summary.index);
				return { lastSeq };
			case "version":
				assertStorageSchemaVersion(
					"sessions",
					answer.detail === null ? null : Number(answer.detail),
					SESSION_SCHEMA_VERSION,
					SESSION_SCHEMA_VERSION_UNCHUNKED,
				);
				break;
			case "missing":
				throw new SessionNotFoundError(sessionId);
			case "conflict":
				throw new SessionConflictError(sessionId, options.expectSeq, Number(answer.detail));
		}
		// The stored row is not the one planned from: another writer, or a refresh of its resume index, wrote it since.
		this.forgetWritten(sessionId);
		return undefined;
	}

	/**
	 * The session append function of the store's tables, `<prefix>session_append_v2`: one statement, and so one round
	 * trip, for what an append's transaction does with its two (#6599). Created by `atomic storage migrate` through
	 * {@link prepareAppendFunction}. It runs with the caller's rights, so it lets a role do nothing its table
	 * privileges do not, and in the caller's `search_path`, the schema a transaction of the store sets. It writes no
	 * chunked entry: an append that has one goes through a transaction. Its answer is one row: `appended`, or why it
	 * wrote nothing, with the stored version (`version`), the stored last seq (`conflict`), the first blob that is not
	 * stored (`blob`), no session (`missing`), or a stored row other than the one the caller planned from (`stale`).
	 */
	private appendFunctionSql(fn: string): string {
		const t = this.tables;
		return `CREATE OR REPLACE FUNCTION ${fn}(
	p_domain text, p_oldest bigint, p_newest bigint, p_session_id text, p_expect_seq bigint, p_revision text,
	p_digest text, p_blobs text, p_cwd text, p_created_at text, p_header_json text, p_internal bigint, p_last_seq bigint,
	p_modified_at text, p_message_count bigint, p_first_message text, p_name text, p_has_name bigint, p_summary text,
	p_summarized_through_id text, p_summary_state text, p_new_revision text, p_entries text, p_texts text
) RETURNS TABLE (outcome text, detail text) LANGUAGE plpgsql AS $append$
#variable_conflict use_column
DECLARE
	stored_version bigint;
	head record;
BEGIN
	PERFORM set_config('lock_timeout', current_setting('statement_timeout'), true);
	${snapshotEpochFunctionPrelude(this.snapshotEpochTable, "p_domain")}
	SELECT schema_version INTO stored_version FROM ${t.meta};
	IF stored_version IS NULL OR stored_version < p_oldest OR stored_version > p_newest THEN
		RETURN QUERY SELECT 'version'::text, stored_version::text;
		RETURN;
	END IF;
	SELECT s.last_seq, s.revision,
		encode(sha256(convert_to(s.header_json || E'\n' || s.summary_state, 'UTF8')), 'hex') AS digest
		INTO head FROM ${t.sessions} AS s WHERE s.id = p_session_id;
	IF NOT FOUND THEN
		RETURN QUERY SELECT 'missing'::text, NULL::text;
		RETURN;
	END IF;
	IF head.last_seq <> p_expect_seq THEN
		RETURN QUERY SELECT 'conflict'::text, head.last_seq::text;
		RETURN;
	END IF;
	IF head.revision <> p_revision OR head.digest <> p_digest THEN
		RETURN QUERY SELECT 'stale'::text, NULL::text;
		RETURN;
	END IF;
	INSERT INTO ${t.sessions}
		(id, cwd, created_at, header_json, internal, last_seq, modified_at, message_count,
		 first_message, name, has_name, summary, summarized_through_id, summary_state, revision)
		VALUES (p_session_id, p_cwd, p_created_at, p_header_json, p_internal, p_last_seq, p_modified_at, p_message_count,
		 p_first_message, p_name, p_has_name, p_summary, p_summarized_through_id, p_summary_state, p_new_revision)
		ON CONFLICT(id) DO UPDATE SET
		cwd = excluded.cwd, created_at = excluded.created_at, header_json = excluded.header_json,
		internal = excluded.internal, last_seq = excluded.last_seq, modified_at = excluded.modified_at,
		message_count = excluded.message_count, first_message = excluded.first_message, name = excluded.name,
		has_name = excluded.has_name, summary = excluded.summary,
		summarized_through_id = excluded.summarized_through_id,
		summary_state = excluded.summary_state, revision = excluded.revision;
	INSERT INTO ${t.entries} (session_id, seq, entry_id, entry_json, chunks)
		SELECT p_session_id, p_expect_seq + e.ord, e.value->>0, e.value->>1, 0
		FROM json_array_elements(p_entries::json) WITH ORDINALITY AS e(value, ord) ORDER BY e.ord;
	INSERT INTO ${t.searchTexts} (session_id, seq, text_json)
		SELECT p_session_id, (x.value->>0)::bigint, x.value->>1
		FROM json_array_elements(p_texts::json) WITH ORDINALITY AS x(value, ord) ORDER BY x.ord;
	RETURN QUERY SELECT 'appended'::text, NULL::text;
END
$append$`;
	}

	/**
	 * Creates the session append function (#6599), once per revision, as the ledger records it, and lets every role that
	 * may insert into the sessions table execute it: `atomic storage migrate` runs this as the owner role, and a
	 * runtime role appends through the function from its next open on. PostgreSQL only; does nothing elsewhere.
	 */
	async prepareAppendFunction(): Promise<void> {
		this.assertOpen();
		if (this.dialect.name !== "postgres") return;
		const fn = renderStorageIdentifiers("sessions", { append: SESSION_APPEND_FUNCTION }, this.prefix).append;
		const ledger = storageMigrationTable(this.prefix);
		const physical = (name: string) => this.dialect.identifier(name).replaceAll("'", "''");
		await this.database.transaction(
			async (tx) => {
				await ensureStorageSchema(
					tx,
					this.dialect,
					{ ledger, domain: SESSION_APPEND_FUNCTION_DOMAIN, revision: SESSION_APPEND_FUNCTION_REVISION },
					() => tx.exec(this.appendFunctionSql(fn)),
				);
				// Every role granted INSERT on the sessions table, the runtime role among them, may run the function, and
				// gains no other right by it: it runs with the caller's.
				await tx.exec(`DO $grant$
DECLARE grantee text;
BEGIN
	FOR grantee IN SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_catalog.pg_get_userbyid(a.grantee)) END
		FROM pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) AS a
		WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = '${physical(this.tables.sessions)}'
			AND a.privilege_type = 'INSERT' AND a.grantee <> c.relowner
	LOOP
		EXECUTE format('GRANT EXECUTE ON FUNCTION %I TO %s', '${physical(fn)}', grantee);
	END LOOP;
END
$grant$`);
			},
			{ retryTransientFailures: true, concurrency: { kind: "serial", domain: ledger } },
		);
	}

	async replace(
		sessionId: string,
		header: SessionRecordHeader,
		entries: readonly SessionEntry[],
		options: SessionWriteOptions,
	) {
		return this.writing(sessionId, this.writeReplace(sessionId, header, entries, options));
	}

	private async writeReplace(
		sessionId: string,
		header: SessionRecordHeader,
		entries: readonly SessionEntry[],
		options: SessionWriteOptions,
	): Promise<SessionWriteResult> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		this.forgetWritten(sessionId);
		let released: readonly string[] = [];
		let entriesWritten: WrittenEntry[] = [];
		const pinReads = this.sharedHistorySeen
			? forkPinReads(this.forkHost(), this.tables.sessions, sessionId, true)
			: undefined;
		// The lock index writes of this session hold, which they take instead of the session's (#6638): taken first, with
		// the transaction's start, so the rewrite forgets an index write that committed and one that starts later sees it.
		const searchLock = this.searchIndex?.writeLock(sessionId);
		const run = (lockLate: boolean) =>
			this.transactionCheckedAlongside(
				async (tx, checked) => {
					released = [];
					entriesWritten = [];
					// The session's row and its fork history are read beside the schema check, in one wait for the connection.
					const [, , pins] = await Promise.all([
						searchLock === undefined ? undefined : tx.get(searchLock.sql, ...searchLock.params),
						this.forWrite(tx, sessionId, options),
						this.readForkPinsWithin(tx, sessionId, pinReads, true),
					]);
					await checked;
					validateSessionHeader(header);
					validateSessionEntries(entries);
					const prepared = repairSessionParentWrites(sessionId, entries);
					if (header.id !== sessionId) throw new SessionIdMismatchError(sessionId, header.id);
					// Forks reading the rows about to go get their own copies; the session holds all of its new rows itself. A fork
					// whose copy a missing chunk of these rows refuses keeps reading them, so the replace is refused instead.
					if (pins !== undefined)
						released = await replaceForkedSessionWithin(this.forkHost(), tx, sessionId, pins, lockLate).catch(
							(error: unknown) => {
								noteForkCopyRefusal(error, "replace");
								throw error;
							},
						);
					await this.searchIndex?.forgetWithin(tx, sessionId);
					// The session's row, then its old rows' deletes and its new rows, in one batch: where the connection is
					// pipelined and the batch is small, it goes out with the commit.
					const summary = this.summaryWrite(sessionId, {
						header,
						entries: prepared.entries,
						lastSeq: entries.length,
					});
					await this.writeEntries(
						tx,
						summary.statement,
						withRest(
							this.sessionRowDeletes(sessionId),
							this.entryWrites(sessionId, prepared.entries, 0, summary.texts, true, entriesWritten),
						),
					);
					return { lastSeq: entries.length, epoch: summary.epoch, ...repairedWriteResult(prepared) };
				},
				this.sessionWrite(
					sessionId,
					...(searchLock === undefined ? [] : [searchLock]),
					...(pinReads === undefined ? [] : [this.headRead(sessionId, options, false), ...pinReads]),
				),
			);
		// A fork made while the first read waited for its locks is locked in order when the replace runs again (#6560).
		let written: Awaited<ReturnType<typeof run>>;
		for (let attempt = 0; ; attempt++)
			try {
				written = await run(attempt >= 3);
				break;
			} catch (error) {
				if (!(error instanceof ForkReadersMoved)) throw error;
			}
		this.noteWritten(sessionId, written.epoch, entriesWritten);
		await this.sweepReleasedForkRows(released);
		return written;
	}

	async updateHeader(header: SessionRecordHeader, options: SessionWriteOptions) {
		return this.writing(header.id, this.writeUpdateHeader(header, options));
	}

	private async writeUpdateHeader(
		header: SessionRecordHeader,
		options: SessionWriteOptions,
	): Promise<SessionWriteResult> {
		this.assertOpen();
		validateSessionHeader(header);
		this.forgetWritten(header.id);
		return this.transaction(
			async (tx) => {
				const { row, state, index } = await this.forWrite(tx, header.id, options, true);
				const epoch = newRevision();
				const resume = index === undefined ? undefined : await this.foldForward(tx, header.id, index, row.last_seq);
				const { statement } = this.summaryWrite(
					header.id,
					{ header, entries: [], lastSeq: row.last_seq },
					{ ...state, epoch } as StoredSummaryState,
					resume && { ...resume, epoch },
				);
				// The transaction's last write: where its connection is pipelined, it goes out with the commit.
				if (transactionFinisher(tx)?.([statement]) !== true) await tx.run(statement.sql, ...statement.params);
				return { lastSeq: row.last_seq, epoch };
			},
			this.sessionWrite(header.id, this.headRead(header.id, options, true)),
		);
	}

	async load(sessionId: string): Promise<SessionSnapshot> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		let generation = this.generation(sessionId);
		let guessedPlain = false;
		return this.readTransaction(
			sessionId,
			(tx) => this.read(tx, sessionId, generation, guessedPlain),
			() => {
				generation = this.generation(sessionId);
				const segments = this.sharedHistorySeen ? this.forkTables.forkSegments : undefined;
				guessedPlain = segments !== undefined && this.forkedSessions.get(sessionId) === false;
				const pageTables: ForkViewTables = {
					segments: guessedPlain ? undefined : segments,
					dialect: this.dialect,
				};
				return [
					this.loadHeadStatement(sessionId, generation, segments),
					this.readRowsPageStatement(pageTables, sessionId, 0, FORK_VIEW_END, SESSION_READ_FETCH.first),
				];
			},
		);
	}

	async readEntryRange(sessionId: string, query: SqlEntriesQuery): Promise<SessionEntriesPage> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		query.signal?.throwIfAborted();
		const fromSeq = Math.max(1, query.fromSeq);
		const skippedSet = query.skipTypes === undefined ? undefined : new Set(query.skipTypes);
		const skippedPrefixes = (query.skipTypes ?? []).map((type) => `{"type":${JSON.stringify(type)},`);
		const largeBytes = query.largeEntryBytes ?? 0x7fffffff;
		// The sequences asked for, as one JSON parameter, so the statement's text is the same however many there are. Read
		// ahead of need, they end the page before an entry past `maxChars`, the first excepted: a large entry the reader
		// may never reach is not read for it.
		const selected =
			query.seqs === undefined
				? ""
				: ` AND seq IN (SELECT CAST(value AS ${this.dialect.types.int}) FROM ${this.dialect.jsonValues("?")})`;
		const fitted = query.seqs === undefined ? "" : " AND (p.before_chars = 0 OR p.before_chars + p.bytes <= ?)";
		const maxChars =
			query.maxChars !== undefined && query.maxChars <= 0 ? 0 : (query.maxChars ?? Number.MAX_SAFE_INTEGER);
		// The page is read on the store's reader connection, beside its writes: a burst of history searches would otherwise
		// queue ahead of every append on the one connection that writes (#7111). It still sees every write of the session
		// this store started before it, or, with `writesAwaited`, every one but the appends started since the reader's
		// earlier read that waited for them.
		const database = await this.readerFor(sessionId, query.writesAwaited !== true);
		// A raw read of a UTF-8 SQLite database takes each entry's JSON as the bytes SQLite stores, so this thread neither
		// decodes nor encodes it: the bytes go to the reader that parses them, such as a pattern worker.
		const entryJson = query.raw === true ? await this.entryJsonBytes(database, "e.entry_json") : "e.entry_json";
		// The session's watermark and the page up to it, in one statement and so one snapshot: a read each, in turn, cost
		// a search a second round trip for every page it reads (#6560). The session's row, joined to a page that may be
		// empty, is a row with no entry; no row at all is a session that does not exist. The page reads the session's
		// view; a page that should hold an entry and holds none was held back by the read's own check of the schema.
		const read = await this.outsideSessionRead(
			sessionId,
			(tables) => {
				const view = this.entriesView(tables, sessionId, fromSeq - 1, Math.min(query.toSeq, FORK_VIEW_END));
				return database.all<
					SqliteRow & {
						forked?: number;
						last_seq: number | bigint;
						seq: number | bigint | null;
						entry_json: string | Uint8Array | null;
						entry_head: string;
						chunks: number | bigint;
						remaining: number | bigint;
						entry_type: string | null;
					}
				>(
					withForkViews(
						[view],
						`WITH sized AS (
				SELECT seq, chunks, src_id, src_seq, ${this.entryByteLength("entry_json")} AS raw_bytes,
					${this.entryByteLength("entry_json")} + chunks * ? AS bytes
				FROM ${view.name}
				WHERE seq <= (SELECT last_seq FROM ${this.tables.sessions} WHERE id = ?)${selected}
			),
			paged AS (
				SELECT seq, chunks, src_id, src_seq, raw_bytes, bytes, count(*) OVER () AS remaining,
					sum(bytes) OVER (ORDER BY seq) - bytes AS before_chars
				FROM sized
			),
			page AS (
				SELECT p.seq, CASE WHEN p.chunks = 0 AND p.raw_bytes <= ? THEN ${entryJson} END AS entry_json,
					substr(e.entry_json, 1, 64) AS entry_head, p.chunks, p.remaining,
					CASE WHEN p.chunks = 0 AND p.raw_bytes > ? AND substr(e.entry_json, 1, 8) <> '{"type":'
						THEN ${this.dialect.jsonText("e.entry_json", "type")} END AS entry_type
				FROM paged p
				JOIN ${this.tables.entries} e ON e.session_id = p.src_id AND e.seq = p.src_seq
				WHERE p.before_chars < ?${fitted}
			)
			SELECT s.last_seq, page.seq, page.entry_json, page.entry_head, page.chunks, page.remaining, page.entry_type${this.outsideForkedColumn("s.id")}
			FROM ${this.tables.sessions} s LEFT JOIN page ON 1 = 1
			WHERE s.id = ?
			ORDER BY page.seq`,
					),
					...view.params,
					SESSION_ENTRY_CHUNK_BYTES,
					sessionId,
					...(query.seqs === undefined ? [] : [JSON.stringify(query.seqs)]),
					largeBytes,
					largeBytes,
					maxChars,
					...(query.seqs === undefined ? [] : [maxChars]),
					sessionId,
				);
			},
			(found) => {
				const session = found[0];
				if (session === undefined || maxChars <= 0) return true;
				if (fromSeq > Math.min(query.toSeq, Number(session.last_seq))) return true;
				return found.some((row) => row.seq !== null && row.seq !== undefined);
			},
			(found) => found[0]?.forked,
		);
		const session = read[0];
		if (!session) throw new SessionNotFoundError(sessionId);
		const lastSeq = Number(session.last_seq);
		const toSeq = Math.min(query.toSeq, lastSeq);
		if (fromSeq > toSeq) return { lastSeq, entries: [], throughSeq: Math.max(toSeq, fromSeq - 1) };
		if (query.maxChars !== undefined && query.maxChars <= 0) return { lastSeq, entries: [], throughSeq: fromSeq - 1 };
		const rows = read.filter(
			(row): row is typeof row & { seq: number | bigint } => row.seq !== null && row.seq !== undefined,
		);
		const entries: SessionEntryAt[] = [];
		for (const row of rows) {
			query.signal?.throwIfAborted();
			if (skippedPrefixes.some((prefix) => row.entry_head.startsWith(prefix))) {
				continue;
			}
			const seq = Number(row.seq);
			const chunks = Number(row.chunks);
			if (chunks > 0) {
				const rawChunks = await this.readRawEntryChunks(database, undefined, sessionId, seq, chunks, query.signal);
				const bytes = rawChunks.reduce((total, chunk) => total + chunk.byteLength, 0);
				if (bytes > largeBytes || query.raw === true) entries.push({ seq, entry: STUB_ENTRY, rawChunks });
				else {
					const parsed = JSON.parse(Buffer.concat(rawChunks).toString("utf8")) as SessionEntry;
					if (!skippedSet?.has(parsed.type)) entries.push({ seq, entry: parsed });
				}
			} else if (row.entry_json === null) {
				if (row.entry_type !== null && skippedSet?.has(row.entry_type)) continue;
				const rawChunks = await this.readInlineEntryBytes(database, sessionId, seq);
				entries.push({ seq, entry: STUB_ENTRY, rawChunks });
			} else if (query.raw === true) {
				const bytes = typeof row.entry_json === "string" ? rawEntryEncoder.encode(row.entry_json) : row.entry_json;
				entries.push({ seq, entry: STUB_ENTRY, rawChunks: [bytes] });
			} else {
				const parsed = JSON.parse(
					typeof row.entry_json === "string" ? row.entry_json : Buffer.from(row.entry_json).toString("utf8"),
				) as SessionEntry;
				if (!skippedSet?.has(parsed.type)) entries.push({ seq, entry: parsed });
			}
		}
		const last = rows.at(-1);
		const throughSeq = last !== undefined && rows.length < Number(last.remaining) ? Number(last.seq) : toSeq;
		return { lastSeq, entries, throughSeq };
	}

	async readHeader(sessionId: string): Promise<SessionRecordHeader | undefined> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		const row = await this.database.get<HeaderRow>(
			`SELECT header_json FROM ${this.tables.sessions} WHERE id = ?`,
			sessionId,
		);
		return row ? (JSON.parse(row.header_json) as SessionRecordHeader) : undefined;
	}

	async delete(sessionId: string) {
		return this.writing(sessionId, this.writeDelete(sessionId));
	}

	private async writeDelete(sessionId: string): Promise<void> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		this.forgetWritten(sessionId);
		let released: readonly string[] = [];
		// Where this store has seen shared history, the session's fork history is read with the transaction's start.
		// Otherwise lock the session's row for update on concurrent backends so a concurrent fork of it waits until
		// the delete commits, as forkPinReads does when shared history is on.
		const pinReads = this.sharedHistorySeen
			? forkPinReads(this.forkHost(), this.tables.sessions, sessionId)
			: undefined;
		const updateLock = this.dialect.lockClause("update");
		const sessionLock =
			pinReads === undefined && updateLock !== ""
				? { sql: `SELECT id FROM ${this.tables.sessions} WHERE id = ?${updateLock}`, params: [sessionId] }
				: undefined;
		// The lock search-index writes of this session hold (#6654): taken first, with the transaction's start, so any
		// concurrent index write commits before forgetWithin runs or sees the session gone afterward.
		const searchLock = this.searchIndex?.writeLock(sessionId);
		await this.transactionCheckedAlongside(
			async (tx, checked) => {
				released = [];
				// Acquire the search-index lock, row lock, and fork history beside the schema check.
				const [, , leadingPins] = await Promise.all([
					searchLock === undefined ? undefined : tx.get(searchLock.sql, ...searchLock.params),
					sessionLock === undefined ? undefined : tx.get(sessionLock.sql, ...sessionLock.params),
					pinReads === undefined ? undefined : this.readForkPinsWithin(tx, sessionId, pinReads),
				]);
				const pins = pinReads === undefined ? await this.readForkPinsWithin(tx, sessionId, undefined) : leadingPins;
				await checked;
				await this.searchIndex?.forgetWithin(tx, sessionId);
				if (pins !== undefined) {
					const pinned = await deleteForkedSessionWithin(
						this.forkHost(),
						tx,
						sessionId,
						new Date().toISOString(),
						pins,
					);
					released = pinned.released;
					// Rows forks still read stay under a tombstone until the last of them no longer needs them.
					if (pinned.keepRows) {
						await this.finishWrites(tx, [this.sessionRowDelete(sessionId)]);
						return;
					}
				}
				// The transaction's last writes: where its connection is pipelined, they go out with the commit, which commits
				// them all or, when one fails, none.
				await this.finishWrites(tx, [
					...this.sessionRowDeletes(sessionId, [this.tables.blobChunks, this.tables.blobs]),
					this.sessionRowDelete(sessionId),
				]);
			},
			this.sessionWrite(
				sessionId,
				...(searchLock === undefined ? [] : [searchLock]),
				...(sessionLock === undefined ? [] : [sessionLock]),
				...(pinReads ?? []),
			),
		);
		await this.sweepReleasedForkRows(released);
	}

	/**
	 * The fork history of `sessionId` where the transaction `tx` runs on shared history: through `reads`, the transaction's
	 * leading reads, or, for a store that had not seen shared history when the transaction began, read now.
	 */
	private async readForkPinsWithin(
		tx: SqliteExecutor,
		sessionId: string,
		reads: ReturnType<typeof forkPinReads> | undefined,
		readers = false,
	) {
		if (reads !== undefined) return readForkPins(tx, reads);
		if (!(await this.sharedHistoryForks(tx))) return undefined;
		return readForkPins(tx, forkPinReads(this.forkHost(), this.tables.sessions, sessionId, readers));
	}

	/**
	 * Removes the rows of deleted sessions no fork reads any more, among `released` and any an earlier sweep left, in
	 * transactions of their own after the write that released them committed. A sweep that fails leaves tombstones the
	 * next one finishes: the write it follows stands either way.
	 */
	private async sweepReleasedForkRows(released: readonly string[]): Promise<void> {
		if (released.length === 0) return;
		const { sweepForkTombstones } = await import("./fork-sweep.js");
		try {
			await sweepForkTombstones(this.forkHost(), released);
		} catch {
			/* Its tombstones stay for the next sweep. */
		}
	}

	/**
	 * Stores the blob as rows of at most {@link SESSION_BLOB_CHUNK_BYTES}, then publishes its header. Every statement
	 * commits by itself and writes only while the session exists, so no transaction stays open across round trips and
	 * `delete`, which removes a session's rows in one transaction, leaves none behind. A blob is readable only once its
	 * header is there, so a writer that stops part way leaves rows of its own session that `delete` removes, and storing
	 * the same bytes again completes or skips them. Bytes a session already holds are not sent again.
	 */
	async putBlob(sessionId: string, data: Uint8Array): Promise<SessionBlob> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		const stored = Uint8Array.from(data);
		const blob = { hash: await sha256Hex(stored), bytes: stored.byteLength };
		// Read with the sessions schema version, so a store a later build upgraded is refused before anything is written.
		const found = await this.database.get<
			SqliteRow & { schema_version: number | null; bytes: number | null; chunks: number | null }
		>(
			`SELECT (SELECT max(schema_version) FROM ${this.tables.meta}) AS schema_version, b.bytes, b.chunks
			FROM (SELECT 1 AS one) AS probe LEFT JOIN ${this.tables.blobs} b ON b.session_id = ? AND b.hash = ?`,
			sessionId,
			blob.hash,
		);
		assertStorageSchemaVersion(
			"sessions",
			found?.schema_version ?? null,
			SESSION_SCHEMA_VERSION,
			SESSION_SCHEMA_VERSION_UNCHUNKED,
		);
		const previous =
			found?.bytes === null || found?.bytes === undefined
				? undefined
				: { bytes: Number(found.bytes), chunks: Number(found.chunks) };
		if (previous) {
			// Legacy bytes are converted only when written again, never on an opener's or reader's critical path.
			// Each batch releases the writer queue; a crash loses at most one batch and readers keep the old bytes.
			if (previous.chunks === -1) {
				while (
					await this.database.transaction(
						(tx) => migrateLegacyBlobBatch(tx, this.tables, sessionId, blob.hash, stored),
						this.sessionWrite(sessionId),
					)
				) {
					await new Promise<void>((resolve) => setTimeout(resolve, 0));
				}
			}
			return blob;
		}
		const chunks = Math.ceil(blob.bytes / SESSION_BLOB_CHUNK_BYTES);
		const { sessions, blobs, blobChunks } = this.tables;
		const sessionExists = `EXISTS (SELECT 1 FROM ${sessions} WHERE id = ?)`;
		// The data column exists only in SQLite tables written before chunked blobs; X'' is SQLite's empty BLOB.
		for (let index = 0; index < chunks; index++) {
			await this.database.run(
				`INSERT INTO ${blobChunks} (session_id, hash, idx, data) SELECT ?, ?, ?, ? WHERE ${sessionExists}
					ON CONFLICT DO NOTHING`,
				sessionId,
				blob.hash,
				index,
				stored.subarray(index * SESSION_BLOB_CHUNK_BYTES, (index + 1) * SESSION_BLOB_CHUNK_BYTES),
				sessionId,
			);
		}
		const { changes } = await this.database.run(
			`INSERT INTO ${blobs} (session_id, hash, bytes, chunks${this.legacyBlobData ? ", data" : ""})
				SELECT ?, ?, ?, ?${this.legacyBlobData ? ", X''" : ""}
				WHERE ${sessionExists} AND (SELECT count(*) FROM ${blobChunks} WHERE session_id = ? AND hash = ?) = ?
				ON CONFLICT DO NOTHING`,
			sessionId,
			blob.hash,
			blob.bytes,
			chunks,
			sessionId,
			sessionId,
			blob.hash,
			chunks,
		);
		// No header written: another writer published the same bytes, or the session was deleted while this wrote.
		if (changes === 0 && !(await this.blobHeader(sessionId, blob.hash))) throw new SessionNotFoundError(sessionId);
		return blob;
	}

	/**
	 * Reads chunked blobs a row at a time, each returning at most {@link SESSION_BLOB_CHUNK_BYTES}. Legacy blobs
	 * are read in one query: slicing their data column repeatedly would reread the entire BLOB for every chunk.
	 * Rows never change once written. A session deleted meanwhile holds nothing; missing bytes are `blob-incomplete`.
	 */
	async getBlob(sessionId: string, hash: string): Promise<Uint8Array | undefined> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		// A fork that shares its parent's history reads the blobs it inherits where its sources store them (#6560). A blob
		// is the same bytes wherever it is stored, so one found elsewhere when the first place lost it is read again there.
		for (let attempt = 0; ; attempt++) {
			const header = await this.blobOwner(sessionId, hash);
			if (header === undefined) return undefined;
			const { owner } = header;
			if (header.chunks === -1) {
				const row = await this.database.get<SqliteRow & { data: Uint8Array }>(
					`SELECT data FROM ${this.tables.blobs} WHERE session_id = ? AND hash = ? AND chunks = -1`,
					owner,
					hash,
				);
				if (row) {
					if (row.data.byteLength === header.bytes) return row.data;
					throw new SessionBlobError("blob-incomplete", { sessionId, hash, bytes: header.bytes });
				}
				// A writer may have published the chunked layout between the header and data reads.
				if (attempt < 2) continue;
				return undefined;
			}
			const data = new Uint8Array(header.bytes);
			let offset = 0;
			for (let index = 0; index < header.chunks; index++) {
				const row = await this.database.get<SqliteRow & { data: Uint8Array | null }>(
					`SELECT data FROM ${this.tables.blobChunks} WHERE idx = ? AND session_id = ? AND hash = ?`,
					index,
					owner,
					hash,
				);
				if (row?.data == null || offset + row.data.byteLength > data.byteLength) break;
				data.set(row.data, offset);
				offset += row.data.byteLength;
			}
			if (offset === data.byteLength) return data;
			const again = await this.blobOwner(sessionId, hash);
			if (again === undefined) return undefined;
			if (again.owner !== owner && attempt < 2) continue;
			throw new SessionBlobError("blob-incomplete", { sessionId, hash, bytes: header.bytes });
		}
	}

	/**
	 * Where session `sessionId`'s blob `hash` is stored, with its header: its own, or the first of its fork sources' by
	 * id, through the segments of a fork that shares its parent's history (#6560). Read outside a transaction.
	 */
	private async blobOwner(
		sessionId: string,
		hash: string,
	): Promise<{ readonly owner: string; readonly bytes: number; readonly chunks: number } | undefined> {
		const row = await this.outsideTransaction(
			(tables) =>
				this.database.get<SqliteRow & { owner: string; bytes: number; chunks: number }>(
					tables.segments === undefined
						? `SELECT session_id AS owner, bytes, chunks FROM ${this.tables.blobs} WHERE session_id = ? AND hash = ?${tables.guard === undefined ? "" : ` AND ${tables.guard}`}`
						: `SELECT b.session_id AS owner, b.bytes, b.chunks
							FROM ${this.blobPlaces(tables)} w JOIN ${this.tables.blobs} b ON b.session_id = w.owner AND b.hash = ?
							${tables.guard === undefined ? "" : `WHERE ${tables.guard}`}
							ORDER BY w.place, b.session_id LIMIT 1`,
					...(tables.segments === undefined
						? [sessionId, hash]
						: [...this.blobPlaceParams(tables, sessionId), hash]),
				),
			(found) => found !== undefined,
		);
		return row === undefined
			? undefined
			: { owner: String(row.owner), bytes: Number(row.bytes), chunks: Number(row.chunks) };
	}

	/**
	 * The sessions whose blobs a session reads (#6560), as a derived table of `owner` and `place`: the session itself,
	 * place 0, and, with shared history, the sources its segments name, place 1. A blob is then looked up by its key in
	 * each, never by a scan of the blobs of every session. Its parameters are {@link blobPlaceParams}.
	 */
	private blobPlaces(tables: ForkViewTables): string {
		const own = `SELECT CAST(? AS ${this.dialect.types.text}) AS owner, 0 AS place`;
		return tables.segments === undefined
			? `(${own})`
			: `(${own} UNION ALL SELECT source_id, 1 FROM ${tables.segments} WHERE session_id = ?)`;
	}

	private blobPlaceParams(tables: ForkViewTables, sessionId: string): SqliteValue[] {
		return tables.segments === undefined ? [sessionId] : [sessionId, sessionId];
	}

	private async blobHeader(
		sessionId: string,
		hash: string,
	): Promise<{ readonly bytes: number; readonly chunks: number } | undefined> {
		const row = await this.database.get<SqliteRow & { bytes: number; chunks: number }>(
			`SELECT bytes, chunks FROM ${this.tables.blobs} WHERE session_id = ? AND hash = ?`,
			sessionId,
			hash,
		);
		return row === undefined ? undefined : { bytes: Number(row.bytes), chunks: Number(row.chunks) };
	}

	/**
	 * Lists from a per-scope cache revalidated on every call. A cheap change token, which moves on any commit
	 * from this or another connection, decides whether the scope is re-read. A scope listed for the first time
	 * is read exactly as an uncached listing; afterwards only its light columns are re-read and search text is
	 * read only for sessions whose stored listing columns changed. Listings of the same store take turns
	 * reading and updating the caches; the yielding below runs outside that turn.
	 */
	async *list(query: SessionListQuery): AsyncIterable<SessionSummary> {
		this.assertListing(query);
		// Validate the original query before binding only matching stored spellings below.
		if (query.cwd?.includes("\0")) throw new StorageInvalidTextError(0);
		if (query.withoutSearchText) {
			for await (const summary of this.listWithoutSearchText(query)) {
				this.assertListing(query);
				yield summary;
			}
			this.assertListing(query);
			return;
		}
		const listed = this.listing.then(() => this.listScope(query));
		this.listing = listed.then(
			() => {},
			() => {},
		);
		// Resolve before yielding so a concurrent listing cannot change what this one returns.
		const summaries = await listed;
		for (const summary of summaries) {
			this.assertListing(query);
			yield summary;
		}
		this.assertListing(query);
	}

	/** Revalidates one scope's cache and resolves its summaries; called for one listing at a time. */
	private async listScope(query: SessionListQuery): Promise<readonly SessionSummary[]> {
		// The store may have closed, or the caller given up, while an earlier listing held the turn.
		this.assertListing(query);
		let token: string | undefined;
		let checkSchema = true;
		if (this.database.descriptor.adapter === "node-sqlite") {
			// A newer build may have upgraded the schema since this store opened it (#5065).
			await this.assertReadableSchema(this.database);
			checkSchema = false;
			// Read the token first: a commit racing the reads below moves it again before the next call.
			token = await this.changeToken();
		}
		const key = JSON.stringify([
			query.includeInternal === true,
			query.cwd ?? null,
			query.idPrefix?.toLowerCase() ?? null,
		]);
		const cached = this.scopes.get(key);
		// A cached id without a summary is never expected; re-reading the scope repairs it instead of dropping it.
		const scope =
			token !== undefined && cached?.token === token && cached.ids.every((id) => this.summaries.has(id))
				? cached
				: { token, ids: await this.readScope(query, cached !== undefined, checkSchema) };
		// Map order is recency order: re-inserting marks the scope as used, and the oldest scope is evicted first.
		this.scopes.delete(key);
		this.scopes.set(key, scope);
		for (const oldest of this.scopes.keys()) {
			if (this.scopes.size <= LISTING_SCOPES) break;
			this.scopes.delete(oldest);
		}
		if (scope !== cached) this.pruneSummaries();
		return scope.ids.flatMap((id) => this.summaries.get(id)?.summary ?? []);
	}

	async findMostRecent(query: {
		readonly cwd: string;
		readonly includeInternal?: boolean;
		readonly preferResumable?: boolean;
	}): Promise<SessionSummary | undefined> {
		this.assertOpen();
		if (query.cwd.includes("\0")) throw new StorageInvalidTextError(0);
		const scope = await this.scopeOf(query, false, true);
		if (scope === undefined) return undefined;
		const preferResumable = query.preferResumable === true;
		const resumableOrder = preferResumable
			? "CASE WHEN message_count > 0 OR has_name = 1 OR summary IS NOT NULL THEN 0 ELSE 1 END ASC, "
			: "";
		const order = this.dialect.rowOrder();
		const pg = this.dialect.name === "postgres";
		const iso = "####-##-##T##:##:##.###Z".replaceAll("#", "[0-9]");
		const shape = pg ? `modified_at ~ '^${iso.replace(".", "[.]")}$'` : `modified_at GLOB '${iso}'`;
		const month = "substr(modified_at,6,2)";
		const canonical = `${shape} AND ${month} BETWEEN '01' AND '12'
			AND substr(modified_at,9,2) BETWEEN '01' AND CASE WHEN ${month}='02' THEN '28'
				WHEN ${month} IN ('04','06','09','11') THEN '30' ELSE '31' END
			AND substr(modified_at,12,2) <= '23' AND substr(modified_at,15,2) <= '59' AND substr(modified_at,18,2) <= '59'`;
		for (;;) {
			const seen = this.sharedHistorySeen;
			const texts = (session: string) =>
				forkViewOf(
					{ segments: seen ? this.forkTables.forkSegments : undefined, dialect: this.dialect },
					{ table: this.tables.searchTexts, columns: ["text_json"] },
					session,
				);
			const row = await this.database.get<
				SummaryRow & {
					canonical_all: number;
					search_texts_json: string | null;
					schema_version: number | null;
				}
			>(
				`WITH matched AS MATERIALIZED (
					SELECT ${LISTING_COLUMNS}, ${order} AS ord,
						CASE WHEN ${canonical} THEN 1 ELSE 0 END AS is_canonical
					FROM ${this.tables.sessions} AS s WHERE (${scope.where})
				), ranked AS (
					SELECT ${LISTING_COLUMNS}, ord,
						min(is_canonical) OVER () AS canonical_all,
						row_number() OVER (ORDER BY ${resumableOrder}modified_at${this.dialect.byteOrderCollation} DESC, ord ASC) AS rank
					FROM matched
				), winner AS MATERIALIZED (
					SELECT ${LISTING_COLUMNS}, canonical_all FROM ranked WHERE rank = 1
				), sized AS MATERIALIZED (
					SELECT ${LISTING_COLUMNS}, canonical_all,
						CASE WHEN canonical_all = 1 THEN (SELECT COALESCE(sum(length(text_json) + 1) + 1, 2) FROM ${texts("winner.id")} AS t) ELSE 0 END AS search_size
					FROM winner
				) SELECT ${LISTING_COLUMNS}, canonical_all,
					CASE WHEN canonical_all = 1 AND search_size <= ? THEN (
						SELECT COALESCE('[' || ${this.dialect.orderedConcat("text_json", "','", "seq")} || ']', '[]')
						FROM (SELECT text_json, seq FROM ${texts("sized.id")} AS t ORDER BY seq) AS ordered
					) END AS search_texts_json,
					(SELECT max(schema_version) FROM ${this.tables.meta}) AS schema_version
				FROM sized`,
				...scope.params,
				SESSION_READ_PAGE_CHARS,
			);
			if (row === undefined) return undefined;
			assertStorageSchemaVersion(
				"sessions",
				row.schema_version,
				SESSION_SCHEMA_VERSION,
				SESSION_SCHEMA_VERSION_UNCHUNKED,
			);
			this.noteSchemaVersion(row.schema_version);
			if (this.sharedHistorySeen !== seen) continue;
			if (Number(row.canonical_all) === 1) {
				const summaryRow =
					row.search_texts_json === null ? { ...row, search_texts_json: await this.readSearchTexts(row.id) } : row;
				return summaryFromRow(summaryRow);
			}
			break;
		}
		let latest: SessionSummary | undefined;
		for await (const summary of this.list({
			cwd: query.cwd,
			includeInternal: query.includeInternal,
			withoutSearchText: true,
		})) {
			if (isBetterMostRecentCandidate(summary, latest, preferResumable)) latest = summary;
		}
		if (latest === undefined) return undefined;
		const [hydrated] = await this.readSummaries("id = ?", [latest.id]);
		return hydrated === undefined ? latest : summaryFromRow(hydrated);
	}

	/**
	 * One page of the non-internal sessions in scope, latest activity first, read from an index of the sessions table
	 * without listing the rest: see `SessionStore.listPage`. With `match`, the store's search index rules out the
	 * sessions it covers through their last entry whose indexed text holds no set of the literals; the walk, the counts
	 * and the index reads are one statement, so no write lands between them. Resolves `undefined` when a session in
	 * scope has a time not in the form these orders hold for; `list` then lists the scope.
	 */
	async listPage(query: SessionPageQuery): Promise<SessionPage | undefined> {
		this.assertListing(query);
		if (query.cwd?.includes("\0")) throw new StorageInvalidTextError(0);
		const indexed = await this.sessionPageIndexes();
		const database = await this.readerDatabase();
		const cwds = await this.pageCwds(database, query, indexed);
		if (cwds !== undefined && cwds.length === 0) return { total: 0, start: 0, items: [], end: 0 };
		const filter =
			query.match === undefined ? undefined : this.searchIndex?.sessionFilter(query.match.anyOf, query.match.format);
		const limit = Math.max(0, Math.floor(query.limit));
		const offset = Math.max(0, Math.floor(query.offset ?? 0));
		const base = {
			scope: {
				...(cwds === undefined ? {} : { cwds }),
				...(query.exclude === undefined ? {} : { exclude: query.exclude }),
			},
			...(indexed
				? { otherTimesIndex: renderStorageIdentifiers("sessions", SESSION_PAGE_INDEXES, this.prefix).otherTimes }
				: {}),
		};
		const read = async (statement: SqliteStatement): Promise<readonly SessionPageRow[] | undefined> => {
			this.assertListing(query);
			const rows = await database.all<SessionPageRow>(statement.sql, ...statement.params);
			this.assertListing(query);
			return rows[0] === undefined || Number(rows[0].other) > 0 ? undefined : rows;
		};
		let matched = filter !== undefined;
		let rows: readonly SessionPageRow[] | undefined;
		if (matched) {
			try {
				let after = query.after;
				if (after === undefined && offset > 0) {
					// A page that may pass over sessions starts after a position: the session before the place asked for.
					const before = await read(
						sessionPageStatement(this.dialect, this.tables, { ...base, offset: offset - 1, limit: 1 }),
					);
					if (before === undefined) return undefined;
					const row = before[0]!;
					if (row.kept_id === null) return { total: Number(row.total), start: offset, items: [], end: offset };
					after = { modifiedAt: row.kept_modified!, createdAt: row.kept_created!, id: row.kept_id };
				}
				rows = await read(
					sessionMatchPageStatement(this.dialect, this.tables, {
						...base,
						...(after === undefined ? {} : { after }),
						limit,
						filter: filter!,
						...(query.summaries === true ? { columns: LISTING_SELECT_COLUMNS } : {}),
					}),
				);
			} catch (error) {
				if (query.signal?.aborted || !isSearchQueryShapeError(error)) throw error;
				matched = false;
			}
		}
		if (!matched) {
			rows = await read(
				sessionPageStatement(this.dialect, this.tables, {
					...base,
					...(query.after === undefined ? { offset } : { after: query.after }),
					limit,
					...(query.summaries === true ? { columns: LISTING_SELECT_COLUMNS } : {}),
				}),
			);
		}
		if (rows === undefined) return undefined;
		const head = rows[0]!;
		const start = Number(head.start);
		const items: SessionPageItem[] = [];
		for (const row of rows) {
			if (row.n === null || row.kept_id === null || items.length === limit) continue;
			items.push({
				position: { modifiedAt: row.kept_modified!, createdAt: row.kept_created!, id: row.kept_id },
				place: start + Number(row.n) - 1,
				...(query.match === undefined ? {} : { indexed: matched && Number(row.covered) === 1 }),
				...(query.summaries === true
					? { summary: summaryFromRow({ ...(row as unknown as ListingRow), search_texts_json: "[]" }) }
					: {}),
			});
		}
		// The first kept session the page did not return starts the next page: every session before it was returned
		// or ruled out.
		const following = !matched ? undefined : rows.filter((row) => row.n !== null)[limit];
		const end = following === undefined ? start + Number(head.walked) : start + Number(following.n) - 1;
		const last: SessionPagePosition | undefined =
			following !== undefined
				? following.before_id === null
					? undefined
					: {
							modifiedAt: following.before_modified!,
							createdAt: following.before_created!,
							id: following.before_id,
						}
				: head.last_id === null
					? undefined
					: { modifiedAt: head.last_modified!, createdAt: head.last_created!, id: head.last_id };
		return { total: Number(head.total), start, items, end, ...(last === undefined ? {} : { last }) };
	}

	/** What the search index tells of each of `sessionIds`: see `SessionStore.matchSessions`. */
	async matchSessions(
		sessionIds: readonly string[],
		match: SessionPageMatch,
		signal?: AbortSignal,
	): Promise<ReadonlyMap<string, SessionMatchVerdict> | undefined> {
		this.assertOpen();
		signal?.throwIfAborted();
		const index = this.searchIndex;
		if (index === undefined) return undefined;
		if (sessionIds.length === 0) return new Map();
		const database = await this.readerDatabase();
		const statement = sessionMatchStatement(
			this.dialect,
			this.tables,
			sessionIds,
			index.sessionFilter(match.anyOf, match.format),
		);
		let rows: readonly SessionMatchRow[];
		try {
			rows = await database.all<SessionMatchRow>(statement.sql, ...statement.params);
		} catch (error) {
			if (!signal?.aborted && isSearchQueryShapeError(error)) return undefined;
			throw error;
		}
		signal?.throwIfAborted();
		return new Map(
			rows.map((row) => [row.id, { mayMatch: Number(row.kept) === 1, indexed: Number(row.covered) === 1 }]),
		);
	}

	/**
	 * Gives the sessions table the indexes `listPage` reads, as `atomic storage migrate` does for a role that may not
	 * create them itself: true when the table has them.
	 */
	async prepareSessionPages(): Promise<boolean> {
		this.assertOpen();
		return this.sessionPageIndexes();
	}

	/**
	 * Gives the sessions table the indexes `listPage` reads, once per database: true when it has them. A connection
	 * that may not create them (read-only, or a PostgreSQL role that does not own the table) pages without them, by
	 * reading the sessions table itself.
	 */
	private sessionPageIndexes(): Promise<boolean> {
		// A setup that failed, such as when its lock wait ran out on a busy server, is tried again a while later.
		if (this.pageIndexesFailedAt !== undefined && Date.now() - this.pageIndexesFailedAt >= PAGE_INDEXES_RETRY_MS) {
			this.pageIndexes = undefined;
			this.pageIndexesFailedAt = undefined;
		}
		this.pageIndexes ??= (async () => {
			const ledger = storageMigrationTable(this.prefix);
			const schema = { ledger, domain: SESSION_PAGES_DOMAIN, revision: SESSION_PAGES_REVISION };
			if (await storageSchemaCurrent(this.database, schema)) return true;
			if (this.database.readOnly === true) return false;
			if (this.dialect.name === "postgres") {
				const owner = await this.database.get<SqliteRow & { owned: boolean | number }>(
					`SELECT pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE') AS owned
					FROM pg_catalog.pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ?`,
					this.dialect.identifier(this.tables.sessions),
				);
				if (owner === undefined || (owner.owned !== true && Number(owner.owned) !== 1)) return false;
			}
			const names = renderStorageIdentifiers("sessions", SESSION_PAGE_INDEXES, this.prefix);
			const sql = sessionPageIndexSql(this.dialect, this.tables, names);
			const setup = (tx: SqliteExecutor) => withShortSchemaLockWaits(tx, this.dialect, () => tx.exec(sql));
			const once = setupOnce.ensureStorageSchemaOnce;
			if (once !== undefined) await once(this.database, schema, setup);
			else
				await this.database.transaction((tx) => ensureStorageSchema(tx, this.dialect, schema, () => setup(tx)), {
					retryTransientFailures: true,
					concurrency: { kind: "serial", domain: ledger },
				});
			return true;
		})().catch(() => {
			this.pageIndexesFailedAt = Date.now();
			return false;
		});
		return this.pageIndexes;
	}

	/** The stored spellings of the project `query.cwd` names among non-internal sessions; undefined for every project. */
	private async pageCwds(
		database: SqliteDatabase,
		query: SessionPageQuery,
		indexed: boolean,
	): Promise<readonly string[] | undefined> {
		if (query.cwd === undefined) return undefined;
		// A fresh matcher each time, as `list` makes: a project's spellings resolve as the file system has them now.
		const cwd = query.cwd;
		const matches = this.cwdMatcher?.(cwd) ?? ((candidate: string | undefined) => candidate === cwd);
		const statement = sessionPageCwdsStatement(this.tables, indexed);
		const spellings = (await database.all<SqliteRow & { cwd: string }>(statement.sql, ...statement.params)).map(
			(row) => row.cwd,
		);
		const matched: string[] = [];
		for (let start = 0; start < spellings.length; start += LISTING_CWD_MATCHES) {
			this.assertListing(query);
			const slice = spellings.slice(start, start + LISTING_CWD_MATCHES);
			const answers = await Promise.all(slice.map((spelling) => matches(spelling)));
			for (const [index, cwd] of slice.entries()) if (answers[index]) matched.push(cwd);
		}
		return matched;
	}

	async close(): Promise<void> {
		this.assertOpen();
		this.closed = true;
		await cancelStoreBackgroundLegacySweep(this);
		// What indexes this store's writes finishes its index writes in progress before the store goes; it reads no more.
		await this.searchIndex?.noteClosing();
		this.scopes.clear();
		this.summaries.clear();
		// Notes whose fingerprint is still to take go with the store: their entries are copied by a fork (#6560).
		dropStoredNotes(this);
		await usageObservationStore(this)?.drain();
		const reader = this.reader;
		this.reader = undefined;
		if (reader !== undefined) await (await reader.catch(() => undefined))?.close();
	}

	/**
	 * `data_version` moves when another connection commits and `total_changes()` when this one writes, so
	 * together they cover writers in every process, but only on one connection: Atomic's own SQLite adapter serves
	 * every statement from one. Over an adapter that may not, such as a libSQL server whose every HTTP request is a
	 * new stream, neither moves, and no column of the sessions table changes on every write by every version, so
	 * there is no token and each listing revalidates its scope (#4805).
	 */
	private async changeToken(): Promise<string | undefined> {
		if (this.database.descriptor.adapter !== "node-sqlite") return undefined;
		const { changeMarkers, rowOrder } = this.dialect;
		const row = await this.database.get<SqliteRow>(
			`SELECT ${changeMarkers.columns},
				(SELECT count(*) FROM ${this.tables.sessions}) AS sessions,
				(SELECT max(${rowOrder()}) FROM ${this.tables.sessions}) AS last_row
			${changeMarkers.from}`,
		);
		return JSON.stringify(Object.values(row ?? {}).map(String));
	}

	private async *listWithoutSearchText(query: SessionListQuery): AsyncIterable<SessionSummary> {
		const checkInBound = query.cwd === undefined;
		const scope = await this.scopeOf(query, true, !checkInBound);
		if (scope === undefined) return;
		const order = this.dialect.rowOrder();
		const boundStatement: SqliteStatement = {
			sql: `SELECT max(${order}) AS upper FROM ${this.tables.sessions}`,
			params: [],
		};
		const bound = checkInBound
			? await this.readChecked(boundStatement, (tx) =>
					tx.get<SqliteRow & { upper: number | bigint | null }>(boundStatement.sql, ...boundStatement.params),
				)
			: await this.database.get<SqliteRow & { upper: number | bigint | null }>(
					boundStatement.sql,
					...boundStatement.params,
				);
		const upper = Number(bound?.upper ?? 0);
		const seen = new Set<string>();
		const scanRows = this.listingScanRows(SESSION_READ_FETCH.max);
		for (let after = 0, limit: number = Math.min(scanRows, SESSION_READ_FETCH.first); after < upper; ) {
			this.assertListing(query);
			const rows = await this.database.all<ListingWindowRow>(
				// The scan sizes each session in scope and nothing else. Numbering its rows in the same SELECT would make
				// SQLite copy every column the size reads, of every scanned session, before the scope is checked (#5480).
				`WITH scanned AS MATERIALIZED (
					SELECT ${order} AS ord, CASE WHEN ${scope.where} THEN ${LISTING_SIZE} END AS size
					FROM ${this.tables.sessions} WHERE ${order} > ? AND ${order} <= ?
					ORDER BY ${order} LIMIT ?
				), keyed AS MATERIALIZED (
					SELECT ord, row_number() OVER (ORDER BY ord) AS key_row, size FROM scanned
				), bound AS (SELECT max(ord) AS upto FROM keyed),
				page AS (
					SELECT ord, key_row, count(*) OVER () AS fetched,
						row_number() OVER (ORDER BY ord) AS page_row,
						sum(size) OVER () AS batch_chars,
						sum(size) OVER (ORDER BY ord) AS page_chars
					FROM keyed WHERE size IS NOT NULL
				), kept AS MATERIALIZED (
					SELECT ord, key_row, fetched, batch_chars, page_chars FROM page
					WHERE page_chars <= ? OR page_row = 1
				)
				SELECT bound.upto, kept.ord, kept.key_row, kept.fetched, kept.batch_chars, kept.page_chars,
					${LISTING_SELECT_COLUMNS}
				FROM bound
				LEFT JOIN kept ON 1 = 1
				LEFT JOIN ${this.tables.sessions} AS s ON ${this.dialect.rowOrder("s")} = kept.ord
				ORDER BY kept.ord`,
				...scope.params,
				after,
				upper,
				limit,
				SESSION_READ_PAGE_CHARS,
			);
			const upto = rows[0]?.upto;
			if (upto === null || upto === undefined) break;
			const listed = rows.filter((row) => row.ord !== null);
			for (const row of listed) {
				if (!seen.has(row.id) && (await scope.inScope(row))) {
					seen.add(row.id);
					yield summaryFromRow({ ...row, search_texts_json: "[]" });
				}
			}
			const last = listed.at(-1);
			const clipped = last !== undefined && listed.length < Number(last.fetched);
			after = clipped ? Number(last.ord) : Number(upto);
			const batchChars = Number(listed[0]?.batch_chars ?? 0);
			const pageChars = Number(last?.page_chars ?? 0);
			const next = !clipped
				? limit * 4
				: batchChars - pageChars <= SESSION_READ_PAGE_CHARS * 4
					? limit
					: Math.max(SESSION_READ_FETCH.min, Number(last.key_row) * 2);
			limit = Math.min(scanRows, next);
			await yieldTurn();
		}
		this.assertListing(query);
	}

	private async distinctCwds(paced: boolean, query: SessionListQuery, checkSchema: boolean): Promise<string[]> {
		if (!paced) {
			const statement: SqliteStatement = {
				sql: `SELECT DISTINCT cwd FROM ${this.tables.sessions}`,
				params: [],
			};
			const rows = checkSchema
				? await this.readChecked(statement, (tx) =>
						tx.all<SqliteRow & { cwd: string }>(statement.sql, ...statement.params),
					)
				: await this.database.all<SqliteRow & { cwd: string }>(statement.sql, ...statement.params);
			return rows.map((project) => project.cwd);
		}
		const order = this.dialect.rowOrder();
		const page = this.listingScanRows(LISTING_CWD_PAGE);
		const cwds = new Set<string>();
		for (let after = 0, first = true; ; first = false) {
			this.assertListing(query);
			const statement: SqliteStatement = {
				sql: `SELECT ${order} AS ord, cwd FROM ${this.tables.sessions} WHERE ${order} > ? ORDER BY ${order} LIMIT ?`,
				params: [after, page],
			};
			const rows =
				first && checkSchema
					? await this.readChecked(statement, (tx) =>
							tx.all<SqliteRow & { ord: number | bigint; cwd: string }>(statement.sql, ...statement.params),
						)
					: await this.database.all<SqliteRow & { ord: number | bigint; cwd: string }>(
							statement.sql,
							...statement.params,
						);
			for (const row of rows) cwds.add(row.cwd);
			await yieldTurn();
			if (rows.length < page) return [...cwds];
			after = Number(rows.at(-1)!.ord);
		}
	}

	/** The most sessions one statement of a paced listing scans: fewer when the statement holds the event loop. */
	private listingScanRows(overServer: number): number {
		return this.database.descriptor.adapter === "node-sqlite" ? LISTING_SCAN_ROWS : overServer;
	}

	private async scopeOf(
		query: SessionListQuery,
		paced: boolean,
		checkSchema = false,
	): Promise<
		| {
				readonly where: string;
				readonly params: SqliteValue[];
				readonly inScope: (row: ListingRow) => Promise<boolean> | boolean;
		  }
		| undefined
	> {
		const matchesCwd =
			query.cwd === undefined
				? undefined
				: (this.cwdMatcher?.(query.cwd) ?? ((candidate: string | undefined) => candidate === query.cwd));
		let projectCwds: string[] | undefined;
		if (matchesCwd) {
			const distinct = await this.distinctCwds(paced, query, checkSchema);
			// A paced listing resolves a few spellings at a time, with a turn of the event loop between them: resolving
			// each of a store's thousands of projects at once filled turns with their file system callbacks (#5480).
			const slice = paced ? LISTING_CWD_MATCHES : Math.max(1, distinct.length);
			projectCwds = [];
			for (let start = 0; start < distinct.length; start += slice) {
				const matched = await Promise.all(
					distinct.slice(start, start + slice).map(async (cwd) => ((await matchesCwd(cwd)) ? cwd : undefined)),
				);
				for (const cwd of matched) if (cwd !== undefined) projectCwds.push(cwd);
				if (paced && start + slice < distinct.length) {
					this.assertListing(query);
					await yieldTurn();
				}
			}
			this.assertListing(query);
			if (projectCwds.length === 0) return undefined;
		}
		const idPrefix = query.idPrefix?.toLowerCase();
		return {
			where: `(? = 1 OR internal = 0)${projectCwds ? ` AND ${inJsonList(this.dialect, "cwd")}` : ""}${idPrefix === undefined ? "" : " AND substr(lower(id), 1, ?) = ?"}`,
			params: [
				query.includeInternal ? 1 : 0,
				...(projectCwds ? [JSON.stringify(projectCwds)] : []),
				...(idPrefix === undefined ? [] : [idPrefix.length, idPrefix]),
			],
			inScope: (row: ListingRow) => !matchesCwd || matchesCwd(row.cwd),
		};
	}

	/** The scope's session ids in store order, with a current summary cached for each. */
	private async readScope(
		query: SessionListQuery,
		listedBefore: boolean,
		checkSchema = false,
	): Promise<readonly string[]> {
		const resolved = await this.scopeOf(query, false, checkSchema);
		if (resolved === undefined) return [];
		const checkOnPage = checkSchema && query.cwd === undefined;
		const { where: scope, params, inScope } = resolved;
		const filterInScope = async (rows: readonly ListingRow[]): Promise<ListingRow[]> => {
			const kept = await Promise.all(rows.map(async (row) => ((await inScope(row)) ? row : undefined)));
			return kept.filter((row): row is ListingRow => row !== undefined);
		};
		if (listedBefore) {
			const rows = await filterInScope(await this.readListingRows(scope, params, checkOnPage));
			this.assertListing(query);
			const stale = rows.filter((row) => this.summaries.get(row.id)?.version !== listingVersion(row));
			// A few changed sessions are read by id; when most changed, one scan of the scope is cheaper.
			if (stale.length <= rows.length / 4) {
				for (let start = 0; start < stale.length; start += LISTING_FETCH_BATCH) {
					const ids = stale.slice(start, start + LISTING_FETCH_BATCH).map((row) => row.id);
					const fetched = new Set(
						(await this.readSummaries(inJsonList(this.dialect, "id"), [JSON.stringify(ids)])).map(
							(row) => row.id,
						),
					);
					// A session deleted after the light read must not be listed from an older cached copy.
					for (const id of ids) if (!fetched.has(id)) this.summaries.delete(id);
					this.assertListing(query);
				}
				return rows.flatMap((row) => (this.summaries.has(row.id) ? [row.id] : []));
			}
		}
		const rows = await filterInScope(await this.readSummaries(scope, params, checkOnPage && !listedBefore));
		this.assertListing(query);
		return rows.map((row) => row.id);
	}

	/**
	 * The listing rows `where` selects, without search text, in store order, a page per statement: each fetches the next
	 * {@link SESSION_READ_FETCH} rows by key and returns those whose cumulative text fits in
	 * {@link SESSION_READ_PAGE_CHARS}, the first always, so that no response passes a libSQL server's limit however many
	 * sessions there are (#4954) and no statement reads more than its batch.
	 */
	private async readListingRows(
		where: string,
		params: readonly SqliteValue[],
		checkSchema = false,
	): Promise<ListingRow[]> {
		const order = this.dialect.rowOrder();
		const rows: ListingRow[] = [];
		for (let after = 0, limit: number = SESSION_READ_FETCH.first, check = checkSchema; ; check = false) {
			const statement: SqliteStatement = {
				sql: `WITH sized AS MATERIALIZED (
					SELECT ${LISTING_COLUMNS}, ${order} AS ord, ${LISTING_SIZE} AS size
					FROM ${this.tables.sessions} WHERE (${where}) AND ${order} > ? ORDER BY ord LIMIT ?
				) SELECT ${LISTING_COLUMNS}, ord, fetched, batch_chars, page_chars FROM (
					SELECT ${LISTING_COLUMNS}, ord, count(*) OVER () AS fetched,
						row_number() OVER (ORDER BY ord) AS page_row,
						sum(size) OVER () AS batch_chars,
						sum(size) OVER (ORDER BY ord) AS page_chars
					FROM sized
				) AS page WHERE (page_chars <= ? OR page_row = 1) AND page_row <= ? ORDER BY ord`,
				params: [...params, after, limit + 1, SESSION_READ_PAGE_CHARS, limit],
			};
			const page = check
				? await this.readChecked(statement, (tx) =>
						tx.all<ListingRow & PageRow>(statement.sql, ...statement.params),
					)
				: await this.database.all<ListingRow & PageRow>(statement.sql, ...statement.params);
			rows.push(...page);
			const next = nextFetch(limit, page);
			if (!next.more) return rows;
			after = Number(page.at(-1)!.ord);
			limit = next.limit;
		}
	}

	/**
	 * Reads full listing rows, search text included, and caches their summaries, a page per statement as
	 * {@link readListingRows} reads, search text counted. A session whose search text alone is longer than a page has
	 * it read in pages of its own and joined here rather than by the database, whose string limit it may pass (#4954).
	 */
	private async readSummaries(
		where: string,
		params: readonly SqliteValue[],
		checkSchema = false,
	): Promise<readonly SummaryRow[]> {
		const order = this.dialect.rowOrder();
		const rows: SummaryRow[] = [];
		for (let after = 0, limit: number = SESSION_READ_FETCH.first, check = checkSchema; ; ) {
			// A fork that shares its parent's history reads the search texts it inherits through its view (#6560). Each page
			// reads the schema too: one that finds shared history newly turned on is read again through the views.
			const seen = this.sharedHistorySeen;
			// Each session's texts are looked up by its key, in both halves of its view, never by a scan of every session's.
			const texts = (session: string) =>
				forkViewOf(
					{ segments: seen ? this.forkTables.forkSegments : undefined, dialect: this.dialect },
					{ table: this.tables.searchTexts, columns: ["text_json"] },
					session,
				);
			// Combine encoded strings only at read time, preserving NUL and lone surrogates verbatim.
			const statement: SqliteStatement = {
				sql: `WITH keyed AS MATERIALIZED (
					SELECT ${LISTING_COLUMNS}, ${order} AS ord, ${LISTING_SIZE} AS size
					FROM ${this.tables.sessions} AS s WHERE (${where}) AND ${order} > ? ORDER BY ord LIMIT ?
				), sized AS MATERIALIZED (
					SELECT ${LISTING_COLUMNS}, ord, size,
						(SELECT COALESCE(sum(length(text_json) + 1) + 1, 2) FROM ${texts("keyed.id")} AS t) AS search_size
					FROM keyed
				) SELECT ${LISTING_COLUMNS}, ord, fetched, batch_chars, page_chars, CASE WHEN search_size <= ? THEN (
					SELECT COALESCE('[' || ${this.dialect.orderedConcat("text_json", "','", "seq")} || ']', '[]')
					FROM (SELECT text_json, seq FROM ${texts("page.id")} AS t ORDER BY seq) AS ordered
				) END AS search_texts_json, (SELECT max(schema_version) FROM ${this.tables.meta}) AS schema_version
				FROM (
					SELECT ${LISTING_COLUMNS}, ord, search_size, count(*) OVER () AS fetched,
						row_number() OVER (ORDER BY ord) AS page_row,
						sum(size + search_size) OVER () AS batch_chars,
						sum(size + search_size) OVER (ORDER BY ord) AS page_chars
					FROM sized
				) AS page WHERE (page_chars <= ? OR page_row = 1) AND page_row <= ? ORDER BY ord`,
				params: [...params, after, limit + 1, SESSION_READ_PAGE_CHARS, SESSION_READ_PAGE_CHARS, limit],
			};
			const page = check
				? await this.readChecked(statement, (tx) =>
						tx.all<SummaryRow & PageRow & { search_texts_json: string | null; schema_version: number | null }>(
							statement.sql,
							...statement.params,
						),
					)
				: await this.database.all<
						SummaryRow & PageRow & { search_texts_json: string | null; schema_version: number | null }
					>(statement.sql, ...statement.params);
			check = false;
			for (const row of page) {
				assertStorageSchemaVersion(
					"sessions",
					row.schema_version,
					SESSION_SCHEMA_VERSION,
					SESSION_SCHEMA_VERSION_UNCHUNKED,
				);
				this.noteSchemaVersion(row.schema_version);
			}
			if (this.sharedHistorySeen !== seen) continue;
			for (const row of page) {
				const summaryRow =
					row.search_texts_json === null ? { ...row, search_texts_json: await this.readSearchTexts(row.id) } : row;
				this.summaries.set(row.id, { version: listingVersion(summaryRow), summary: summaryFromRow(summaryRow) });
				rows.push(summaryRow);
			}
			const next = nextFetch(limit, page);
			if (!next.more) return rows;
			after = Number(page.at(-1)!.ord);
			limit = next.limit;
		}
	}

	/**
	 * A session's search texts as one JSON array, read in pages of at most {@link SESSION_READ_PAGE_CHARS}, through its
	 * view (#6560). Only a session with some text is read this way, so a read that finds none was held back.
	 */
	private async readSearchTexts(sessionId: string): Promise<string> {
		const textsView = (tables: ForkViewTables, after: number, through: number) => {
			const view = forkView(tables, {
				name: "texts_view",
				table: this.tables.searchTexts,
				columns: ["text_json"],
				sessionId,
				after,
				through,
			});
			return view;
		};
		const sizes = await this.outsideTransaction(
			(tables) => {
				const view = textsView(tables, 0, FORK_VIEW_END);
				return this.database.all<SizedRow & { seq: number }>(
					withForkViews([view], "SELECT seq, length(text_json) AS size FROM texts_view ORDER BY seq"),
					...view.params,
				);
			},
			(found) => found.length > 0,
		);
		const texts: string[] = [];
		for (const page of pagesOf(sizes)) {
			const rows = await this.outsideTransaction(
				(tables) => {
					const view = textsView(tables, Number(page[0]!.seq) - 1, Number(page.at(-1)!.seq));
					return this.database.all<SqliteRow & { text_json: string }>(
						withForkViews([view], "SELECT text_json FROM texts_view ORDER BY seq"),
						...view.params,
					);
				},
				(found) => found.length > 0,
			);
			for (const row of rows) texts.push(row.text_json);
		}
		return `[${texts.join(",")}]`;
	}

	/**
	 * Keeps only summaries some cached scope still lists, so memory follows the live sessions. Runs in a
	 * listing's turn after it records its scope, when no other listing holds summaries it has not recorded.
	 */
	private pruneSummaries(): void {
		const listed = new Set([...this.scopes.values()].flatMap((scope) => scope.ids));
		for (const id of this.summaries.keys()) if (!listed.has(id)) this.summaries.delete(id);
	}

	private assertOpen(): void {
		if (this.closed) throw new StoreClosedError(this.descriptor);
	}

	private assertListing(query: SessionListQuery): void {
		this.assertOpen();
		query.signal?.throwIfAborted();
	}

	/** The session-row read that `read` makes first, shared with `load`'s leading statements. */
	private loadHeadStatement(
		sessionId: string,
		generation: { readonly sql: string; readonly params: readonly SqliteValue[] },
		segments: string | undefined,
	): SqliteStatement {
		return {
			sql: `SELECT header_json, last_seq,CASE WHEN ${this.dialect.jsonValid("summary_state")} THEN ${this.dialect.jsonText("summary_state", "epoch")} END AS chat_epoch,revision,${generation.sql} AS epoch${this.forkedColumn(segments)} FROM ${this.tables.sessions} WHERE id = ?`,
			params: [...generation.params, sessionId],
		};
	}

	/** One page read of `readRows`, shared with `load`'s leading statements. */
	private readRowsPageStatement(
		tables: ForkViewTables,
		sessionId: string,
		after: number,
		through: number,
		limit: number,
		seqs?: readonly number[],
		omit?: readonly string[],
	): SqliteStatement {
		const filter = seqs === undefined ? "" : ` AND ${inJsonList(this.dialect, "seq", true)}`;
		// A record of a type in `omit` is answered by its seq and ID alone: its body is never read or sent.
		const omitted = omit?.length
			? `CASE WHEN chunks = 0 AND substr(entry_json, 1, ${CUSTOM_ENTRY_PREFIX.length}) = '${CUSTOM_ENTRY_PREFIX}' AND ${inJsonList(this.dialect, this.dialect.jsonText("entry_json", "customType"))} THEN 1 ELSE 0 END`
			: "0";
		// A view's seqs are dense, so the next batch of a shared history is its next `limit + 1` seqs: each source's
		// index then reads only those rows, rather than every row after the batch's first.
		const view = this.entriesView(
			tables,
			sessionId,
			after,
			tables.segments === undefined || seqs !== undefined ? through : Math.min(through, after + limit + 1),
		);
		return {
			sql: withForkViews(
				[view],
				`WITH sized AS MATERIALIZED (
					SELECT seq, chunks, src_id, src_seq, entry_id, omitted,
						CASE WHEN omitted = 1 THEN 0 ELSE length(entry_json) END AS size,
						CASE WHEN omitted = 0 AND ${this.dialect.textByteLength("entry_json")} <= ? THEN entry_json END AS inline_json
					FROM (
						SELECT seq, chunks, src_id, src_seq, entry_id, entry_json, ${omitted} AS omitted
						FROM ${view.name} WHERE seq > ?${filter} ORDER BY seq LIMIT ?
					) AS marked
				), batch AS MATERIALIZED (
					SELECT count(*) AS fetched, COALESCE(sum(size), 0) AS chars FROM sized
				), page AS (
					SELECT seq, chunks, src_id, src_seq, entry_id, omitted, inline_json, fetched, chars AS batch_chars, 0 AS page_chars
					FROM (SELECT seq, chunks, src_id, src_seq, entry_id, omitted, inline_json FROM sized ORDER BY seq LIMIT ?) AS fitting CROSS JOIN batch
					WHERE batch.chars <= ?
					UNION ALL
					SELECT seq, chunks, src_id, src_seq, entry_id, omitted, inline_json, fetched, batch_chars, page_chars FROM (
						SELECT seq, chunks, src_id, src_seq, entry_id, omitted, inline_json, batch.fetched, batch.chars AS batch_chars,
							row_number() OVER (ORDER BY seq) AS page_row,
							sum(size) OVER (ORDER BY seq) AS page_chars
						FROM sized CROSS JOIN batch WHERE batch.chars > ?
					) AS windowed WHERE (page_chars <= ? OR page_row = 1) AND page_row <= ?
				) SELECT seq, CASE WHEN omitted = 1 THEN NULL ELSE COALESCE(inline_json, (
					SELECT e.entry_json FROM ${this.tables.entries} AS e WHERE e.session_id = page.src_id AND e.seq = page.src_seq
				)) END AS entry_json, entry_id, omitted, chunks, fetched, batch_chars, page_chars FROM page ORDER BY seq`,
			),
			params: [
				...forkViewParams([view]),
				SESSION_READ_INLINE_BYTES,
				...(omit?.length ? [JSON.stringify(omit)] : []),
				after,
				...(seqs === undefined ? [] : [JSON.stringify(seqs)]),
				limit + 1,
				limit,
				SESSION_READ_PAGE_CHARS,
				SESSION_READ_PAGE_CHARS,
				SESSION_READ_PAGE_CHARS,
				limit,
			],
		};
	}

	private async read(
		tx: SqliteExecutor,
		sessionId: string,
		generation = this.generation(sessionId),
		guessedPlain = this.forkedSessions.get(sessionId) === false,
	): Promise<SessionSnapshot> {
		// The entries' first page is asked for beside the session's row: a pipelined connection sends both at once, and
		// `load` sends both ahead with the transaction's start.
		const shared = await this.viewTables(tx);
		const headStatement = this.loadHeadStatement(sessionId, generation, shared.segments);
		const head = tx.get<HeaderRow & { chat_epoch: string | null; epoch: string; forked?: number }>(
			headStatement.sql,
			...headStatement.params,
		);
		// The rows go out before the row's answer, read directly when this store last found the session without
		// segments; the row then says whether that still holds in this snapshot, and a guess it disproves reads again.
		const guess: ForkViewTables =
			shared.segments !== undefined && guessedPlain ? { ...shared, segments: undefined } : shared;
		// Each entry is noted in the generation the same snapshot reads, for a fork to share its row (#6560).
		const epoch = head.then((found) => {
			// Report the count from the header this load already needs, without an observer-only storage round trip.
			if (found && hasHistoryLoadObserver()) announceHistoryLoad(Number(found.last_seq));
			return guess.segments === undefined && shared.segments !== undefined && Number(found?.forked) === 1
				? undefined
				: found?.epoch;
		});
		let [row, rows] = await Promise.all([head, this.readRows(tx, sessionId, undefined, undefined, epoch, guess)]);
		if (!row) throw new SessionNotFoundError(sessionId);
		this.noteForked(tx, sessionId, row.forked);
		if (guess.segments === undefined && shared.segments !== undefined && Number(row.forked) === 1)
			rows = await this.readRows(tx, sessionId, undefined, undefined, row.epoch, shared);
		const snapshot = {
			header: JSON.parse(row.header_json) as SessionRecordHeader,
			entries: rows.map(({ entry }) => entry),
			lastSeq: row.last_seq,
		};
		if (typeof row.chat_epoch === "string") bindChatEpoch(snapshot.header, row.chat_epoch);
		// The revision comes from the same transaction. An intervening write conservatively starts a new view.
		return noteSnapshotGeneration(this, snapshot, nativeLoad, row, "revision");
	}

	/**
	 * The entries of session `sessionId` from `from` through `through`, in pages, through its view (#6560): only those
	 * whose seq `seqs` lists, when it is given, which then lies in that range. With `epoch`, the session's generation in
	 * the snapshot of `tx`, each entry is noted as stored at its seq in it, for a fork of the session to share its row.
	 */
	private async readRows(
		tx: SqliteExecutor,
		sessionId: string,
		range: { readonly from?: number; readonly through?: number } = {},
		seqs?: readonly number[],
		epoch?: string | PromiseLike<string | undefined>,
		viewTables?: ForkViewTables,
		omit?: { readonly types: readonly string[]; readonly omitted: OmittedForkRecord[] },
	): Promise<SessionStoredEntry[]> {
		const tables = viewTables ?? (await this.viewTables(tx, sessionId));
		const through = range.through ?? FORK_VIEW_END;
		const entries: SessionStoredEntry[] = [];
		for (let after = Math.max(0, (range.from ?? 1) - 1), limit: number = SESSION_READ_FETCH.first; ; ) {
			const pageStatement = this.readRowsPageStatement(tables, sessionId, after, through, limit, seqs, omit?.types);
			const rows = await tx.all<
				SqliteRow &
					FetchRow & { seq: number; entry_json: string | null; entry_id: string; omitted: number; chunks: number }
			>(pageStatement.sql, ...pageStatement.params);
			const generation = await epoch;
			// Each entry is noted where it is stored, for a fork to share its row (#6560), only where that can happen.
			const note =
				generation === undefined || !this.sharedHistorySeen
					? undefined
					: storedEntryNotes(this, sessionId, generation);
			for (const entry of rows) {
				const chunks = Number(entry.chunks);
				const seq = Number(entry.seq);
				if (Number(entry.omitted) === 1) {
					omit!.omitted.push({ seq, id: entry.entry_id });
					continue;
				}
				const json =
					chunks === 0 ? entry.entry_json! : await this.readEntryChunks(tx, tables, sessionId, seq, chunks);
				const parsed = JSON.parse(json) as SessionEntry;
				note?.(parsed, seq, json);
				entries.push({ seq, entry: parsed });
			}
			const next = nextFetch(limit, rows);
			if (!next.more) return entries;
			after = Number(rows.at(-1)!.seq);
			limit = next.limit;
		}
	}

	private async readSeqs(
		tx: SqliteExecutor,
		sessionId: string,
		seqs: readonly number[],
		epoch?: string,
	): Promise<SessionStoredEntry[]> {
		const entries: SessionStoredEntry[] = [];
		for (let start = 0; start < seqs.length; start += SEQ_BATCH) {
			const batch = seqs.slice(start, start + SEQ_BATCH);
			const range = { from: Math.min(...batch), through: Math.max(...batch) };
			entries.push(...(await this.readRows(tx, sessionId, range, batch, epoch)));
		}
		return entries;
	}

	/**
	 * The read of the session's row that `resumeSource` makes first: a read transaction that starts with it names it as
	 * a leading read, so a pipelined connection sends it with the transaction's start (#6560).
	 */
	private resumeRow(sessionId: string): SqliteStatement {
		// Whether the session has fork segments, where this store has seen shared history (#6560): a leading read goes
		// out before the transaction's schema check answers.
		const forked = this.forkedColumn(this.sharedHistorySeen ? this.forkTables.forkSegments : undefined);
		// The `resume_index` column, unless this store knows the index of the row's revision already (#7111).
		const known = this.knownIndexRevision(sessionId);
		const column = !this.resumeIndexColumn
			? ""
			: known === undefined
				? ",resume_index"
				: ",CASE WHEN revision = ? THEN NULL ELSE resume_index END AS resume_index";
		return {
			sql: `SELECT header_json,last_seq,summary_state,revision${column}${forked} FROM ${this.tables.sessions} WHERE id = ?`,
			params: [...(this.resumeIndexColumn && known !== undefined ? [known] : []), sessionId],
		};
	}

	/** The revision of `sessionId`'s row whose current resume index this store holds, if any. */
	private knownIndexRevision(sessionId: string): string | undefined {
		const written = this.writtenStates.get(sessionId);
		if (written?.index !== undefined) return written.revision;
		return this.resumeIndexes.get(sessionId)?.revision;
	}

	/**
	 * The resume index of `row`, `sessionId`'s row as read in transaction `tx`, as of its last entry: the one this store
	 * holds for the row's revision, else the stored one, folded forward over the entries after it where the
	 * `resume_index` column holds an earlier fold (#7111). Undefined when only a rebuild gives it. With `outsideSnapshot`,
	 * where `tx` reads each statement in a snapshot of its own, a folded index counts only once the row is found as it was
	 * after the entries were read: a session replaced meanwhile could have had them read from its next generation.
	 */
	private async currentResumeIndex(
		tx: SqliteExecutor,
		sessionId: string,
		row: ResumeRow,
		state: StoredSummaryState,
		outsideSnapshot = false,
	): Promise<SessionResumeIndex | undefined> {
		const lastSeq = Number(row.last_seq);
		// The row is the one this store's last write left, unless another writer rewrote its state in place since.
		const written = this.writtenStates.get(sessionId);
		if (
			written?.revision === row.revision &&
			written.lastSeq === lastSeq &&
			written.index?.seq === lastSeq &&
			Buffer.byteLength(row.summary_state, "utf8") === written.bytes &&
			row.summary_state.endsWith(written.tail)
		)
			return written.index;
		const remembered = this.resumeIndexes.get(sessionId);
		if (
			remembered?.revision === row.revision &&
			isSessionResumeIndex(remembered.index, lastSeq) &&
			(state.epoch === undefined || remembered.index.epoch === state.epoch)
		)
			return remembered.index;
		const stored = storedResumeIndex(
			state,
			this.resumeIndexColumn && state.resumeAt !== undefined ? row.resume_index : undefined,
			lastSeq,
		);
		if (stored === undefined || stored.seq === lastSeq) return stored;
		const folded = await this.foldForward(tx, sessionId, stored, lastSeq);
		if (folded === undefined) return undefined;
		if (outsideSnapshot) {
			const now = await tx.get<SqliteRow & { revision: string; last_seq: number }>(
				`SELECT revision,last_seq FROM ${this.tables.sessions} WHERE id = ?`,
				sessionId,
			);
			if (now?.revision !== row.revision || Number(now.last_seq) !== lastSeq) return undefined;
		}
		this.cacheResumeIndex(sessionId, row.revision, folded);
		return folded;
	}

	/**
	 * The view (#6560), as `name`, of session `sessionId`'s entries after seq `after` and through seq `through`, with
	 * `entry_id`, `entry_json` and `chunks`, and where each is stored.
	 */
	private entriesView(
		tables: ForkViewTables,
		sessionId: string,
		after = 0,
		through: number = FORK_VIEW_END,
		name = "entries_view",
	): ForkView & { readonly name: string } {
		return {
			...forkView(tables, {
				name,
				table: this.tables.entries,
				columns: ["entry_id", "entry_json", "chunks"],
				sessionId,
				after,
				through,
			}),
			name,
		};
	}

	private cacheResumeIndex(sessionId: string, revision: string, index: SessionResumeIndex): void {
		this.resumeIndexes.set(sessionId, { revision, index });
		while (this.resumeIndexes.size > 16) this.resumeIndexes.delete(this.resumeIndexes.keys().next().value!);
	}

	/**
	 * Persists a freshly rebuilt current-leaf resume index through one conditional `UPDATE ... RETURNING` guarded by
	 * `(id, revision, last_seq)`, so a concurrent write can never have a stale index marked current. Returns whether the
	 * row still stood at `(row.revision, row.last_seq)`. On a read-only connection where the update cannot run, verifies
	 * `(revision, last_seq)` when `verifyOnReadOnly` is set and caches the index in memory only.
	 */
	private async persistRebuiltResumeIndex(
		sessionId: string,
		row: ResumeRow,
		state: StoredSummaryState,
		index: SessionResumeIndex,
		verifyOnReadOnly: boolean,
	): Promise<boolean> {
		const checkReadOnly = async (): Promise<boolean> => {
			if (verifyOnReadOnly) {
				const current = await this.database.get<ResumeRow>(
					`SELECT revision,last_seq FROM ${this.tables.sessions} WHERE id = ?`,
					sessionId,
				);
				if (current?.revision !== row.revision || Number(current.last_seq) !== Number(row.last_seq)) return false;
			}
			this.cacheResumeIndex(sessionId, row.revision, index);
			return true;
		};
		if (this.database.readOnly === true) return checkReadOnly();
		const indexText = this.resumeIndexColumn ? JSON.stringify(index) : undefined;
		const {
			resume: _resume,
			windowResume: _window,
			resumeAt: _at,
			resumeBytes: _bytes,
			epoch: _epoch,
			...listed
		} = state;
		const updatedState = JSON.stringify(
			indexText === undefined
				? { ...state, ...windowFields(state, index, index.seq, index.epoch), epoch: index.epoch }
				: // The index goes to its own column, and the state names the seq it holds (#7111). An older client's own
					// index of this row stays, as it would without the column.
					{
						...listed,
						...windowFields(state, undefined, index.seq, index.epoch),
						resumeAt: index.seq,
						resumeBytes: Buffer.byteLength(indexText, "utf8"),
						epoch: index.epoch,
					},
		);
		let updated: (SqliteRow & { revision: string }) | undefined;
		try {
			updated = await this.database.get<SqliteRow & { revision: string }>(
				`UPDATE ${this.tables.sessions} SET summary_state = ?${indexText === undefined ? "" : ", resume_index = ?"} WHERE id = ? AND revision = ? AND last_seq = ? RETURNING revision`,
				updatedState,
				...(indexText === undefined ? [] : [indexText]),
				sessionId,
				row.revision,
				row.last_seq,
			);
		} catch {
			return checkReadOnly();
		}
		if (updated === undefined) return false;
		this.cacheResumeIndex(sessionId, row.revision, index);
		// The summary state changed without a new revision: its generation and planned append row are read again.
		this.generations.delete(sessionId);
		this.forgetWritten(sessionId);
		return true;
	}

	/**
	 * Runs `read` inside a read-only snapshot transaction with a current resume index. For the session's current leaf
	 * (`cut` absent), reads the session row with the transaction's start so a current index costs no read before it
	 * (#6560). When the index is missing or stale (or a historical cut is requested), passes the already-read row into
	 * `prepareResume` to rebuild without re-reading it, then runs `read` in a transaction whose leading read verifies
	 * `(revision, last_seq)` still matches.
	 */
	private async withResumeIndex<T>(
		sessionId: string,
		read: (tx: SqliteExecutor, source: ResumeSource & { readonly row: ResumeRow }) => Promise<T>,
		cut?: { readonly leafId?: string; readonly throughSeq?: number },
	): Promise<T> {
		const leafId = cut?.leafId;
		const throughSeq = cut?.throughSeq;
		let initialRow: (ResumeRow & { forked?: number }) | undefined;
		if (leafId === undefined && throughSeq === undefined) {
			const fast = await this.readTransaction<
				| { readonly kind: "stale"; readonly row: ResumeRow & { forked?: number } }
				| { readonly kind: "value"; readonly value: T }
			>(
				sessionId,
				async (tx) => {
					const rowRead = this.resumeRow(sessionId);
					const row = await tx.get<ResumeRow & { forked?: number }>(rowRead.sql, ...rowRead.params);
					if (!row) throw new SessionNotFoundError(sessionId);
					this.noteForked(tx, sessionId, row.forked);
					const index = await this.currentResumeIndex(
						tx,
						sessionId,
						row,
						JSON.parse(row.summary_state) as StoredSummaryState,
					);
					if (!index || !isSessionResumeIndex(index, Number(row.last_seq))) return { kind: "stale", row };
					return {
						kind: "value",
						value: await read(tx, {
							header: JSON.parse(row.header_json) as SessionRecordHeader,
							index,
							row,
						}),
					};
				},
				[this.resumeRow(sessionId)],
			);
			if (fast.kind === "value") return fast.value;
			initialRow = fast.row;
		}
		for (let attempt = 0; attempt < 3; attempt++) {
			const prepared = await this.prepareResume(sessionId, leafId, throughSeq, {
				initialRow: attempt === 0 ? initialRow : undefined,
				deferRequestedCheck: true,
			});
			const result = await this.readTransaction(
				sessionId,
				async (tx) => {
					const rowRead = this.resumeRow(sessionId);
					const row = await tx.get<ResumeRow & { forked?: number }>(rowRead.sql, ...rowRead.params);
					if (!row) throw new SessionNotFoundError(sessionId);
					this.noteForked(tx, sessionId, row.forked);
					if (prepared.revision !== row.revision || prepared.lastSeq !== Number(row.last_seq)) return undefined;
					return {
						value: await read(tx, {
							header: JSON.parse(row.header_json) as SessionRecordHeader,
							index: prepared.index,
							row,
						}),
					};
				},
				[this.resumeRow(sessionId)],
			);
			if (result !== undefined) return result.value;
		}
		throw new SessionConflictError(sessionId, 0, 0);
	}

	private async prepareResume(
		sessionId: string,
		leafId?: string,
		throughSeq?: number,
		options?: {
			readonly initialRow?: ResumeRow & { forked?: number };
			readonly deferRequestedCheck?: boolean;
		},
	): Promise<{ index: SessionResumeIndex; revision: string; lastSeq: number }> {
		for (let attempt = 0; attempt < 3; attempt++) {
			const row =
				attempt === 0 && options?.initialRow !== undefined
					? options.initialRow
					: await this.database.get<ResumeRow & { forked?: number }>(
							`SELECT header_json,last_seq,summary_state,revision${this.resumeIndexColumn ? ",resume_index" : ""}${this.outsideForkedColumn("id")} FROM ${this.tables.sessions} WHERE id = ?`,
							sessionId,
						);
			if (!row) throw new SessionNotFoundError(sessionId);
			this.noteForked(undefined, sessionId, row.forked);
			const lastSeq = Number(row.last_seq);
			const state = JSON.parse(row.summary_state) as StoredSummaryState;
			const currentIndex = await this.currentResumeIndex(this.database, sessionId, row, state, true);
			const limit = throughSeq ?? lastSeq;
			if (limit > lastSeq) throw new SessionConflictError(sessionId, limit, lastSeq);
			const selected =
				leafId === undefined
					? undefined
					: ((await this.seqOfEntry(this.database, undefined, sessionId, leafId)) ?? 0);
			const requested = selected !== undefined && selected > limit ? 0 : selected;
			if (
				currentIndex &&
				limit === currentIndex.seq &&
				(requested === undefined || requested === currentIndex.leafSeq)
			)
				return { index: currentIndex, revision: row.revision, lastSeq };
			const index = await this.foldResumeIndex(sessionId, row, state, currentIndex, limit, requested);
			if (index === undefined) continue;
			// A historical read never replaces the index or checkpoint of the session's current leaf.
			if (requested !== undefined) {
				if (options?.deferRequestedCheck !== true) {
					const current = await this.database.get<ResumeRow>(
						`SELECT revision,last_seq FROM ${this.tables.sessions} WHERE id = ?`,
						sessionId,
					);
					if (current?.revision !== row.revision || Number(current.last_seq) !== lastSeq) continue;
				}
				return { index: { ...index, leafSeq: requested }, revision: row.revision, lastSeq };
			}
			if (!(await this.persistRebuiltResumeIndex(sessionId, row, state, index, true))) continue;
			return { index, revision: row.revision, lastSeq };
		}
		throw new SessionConflictError(sessionId, 0, 0);
	}

	/**
	 * Folds the entries of `sessionId` through `limit` into a resume index on `this.database`. Returns `undefined` when a
	 * concurrent schema switch or session replacement requires restarting the rebuild attempt.
	 */
	private async foldResumeIndex(
		sessionId: string,
		row: ResumeRow & { forked?: number },
		state: StoredSummaryState,
		currentIndex: SessionResumeIndex | undefined,
		limit: number,
		requested: number | undefined,
	): Promise<SessionResumeIndex | undefined> {
		let index: SessionResumeIndex | undefined;
		const sqlite = this.dialect.name === "sqlite";
		// Parse once per entry on Postgres, not once for every selected path. All paths are fixed store keys.
		const j = (...path: string[]) =>
			sqlite
				? this.dialect.jsonText("entry_json", ...path)
				: this.dialect.jsonAt({ column: "entry_json", element: "parsed" }, ...path);
		const jsonType = (...path: string[]) =>
			sqlite ? this.dialect.jsonType("entry_json", ...path) : `jsonb_typeof(parsed.value #> '{${path.join(",")}}')`;
		const projected = [
			"type",
			"parentId",
			"timestamp",
			"customType",
			"firstKeptEntryId",
			"coveredThroughEntryId",
			"provider",
			"modelId",
			"thinkingLevel",
			"targetId",
			"label",
			"stageAdmissionKey",
			"root",
			"snapshotId",
			"degradedFrom",
			"captureMs",
		].map((key) => [key, j(key)] as const);
		const messageKeys = ["role", "provider", "model", "usage", "toolCallId"];
		const dataKeys = [
			"childId",
			"version",
			"index",
			"agent",
			"cwd",
			"state",
			"intercomSessionId",
			"homeGroup",
			"kind",
			"worktree",
			"type",
			"timestamp",
			"completionId",
			"sessionId",
			"askId",
			"messageId",
			"attemptId",
			"runId",
			"requestId",
			"id",
			"protectedReconciliationOf",
			"historyOnly",
			"toolCallId",
			"ownerId",
			"taskId",
			"terminalStatus",
			"token",
			"event",
			"attemptKind",
			"recipientSessionId",
		];
		const toolOutputHash = `CASE WHEN ${j("customType")} = 'atomic.tool-output' AND ${jsonType("data", "hash")} = '${sqlite ? "text" : "string"}' THEN ${j("data", "hash")} END`;
		const op = `CASE WHEN ${jsonType("data", "op")} = '${sqlite ? "text" : "string"}' THEN ${j("data", "op")} END`;
		const deliveryOp = `chunks > 0 AND ${j("type")} = 'custom' AND ${j("customType")} = 'atomic-pooled-delivery-op'`;
		const dataExpr = this.dialect.jsonObject([
			...dataKeys.map(
				(key) =>
					[
						key,
						["version", "index", "timestamp"].includes(key)
							? `CASE WHEN ${jsonType("data", key)} IN ('integer','real','number') THEN CAST(${j("data", key)} AS ${this.dialect.types.real}) END`
							: key === "runId"
								? `CASE WHEN ${j("customType")} NOT IN ('workflow.run.start','workflow.run.end') OR ${jsonType("data", key)} = '${sqlite ? "text" : "string"}' THEN ${j("data", key)} END`
								: j("data", key),
					] as const,
			),
			["hash", toolOutputHash],
			// Run recovery needs the types of name and timestamp, not their values or the start's inputs.
			["name", `CASE WHEN ${jsonType("data", "name")} = '${sqlite ? "text" : "string"}' THEN '' END`],
			["ts", `CASE WHEN ${jsonType("data", "ts")} IN ('integer','real','number') THEN 0 END`],
			[
				"message",
				this.dialect.jsonObject(
					["id", "replyTo", "expectsReply"].map((key) => [key, j("data", "message", key)] as const),
				),
			],
			["op", op],
			// Atomic's own owner object and lists, read only as the JSON types Atomic writes them in: any other value
			// under these names, an extension's text that looks like JSON included, reads as an empty string and is
			// never parsed, as a JSONL store keeps it, a value the fold takes for none of them.
			...(
				[
					["owner", "object"],
					["tasks", "array"],
					["groups", "array"],
				] as const
			).map(
				([key, type]) =>
					[
						key,
						`CASE WHEN ${jsonType("data", key)} = '${type}' THEN ${j("data", key)} WHEN ${jsonType("data", key)} IS NULL OR ${jsonType("data", key)} = 'null' THEN NULL ELSE '' END`,
					] as const,
			),
			// Intercom's records of several asks at once: closed asks, and answered asks. They are parsed back from
			// JSON text, which an extension's own text under the same name can look like: read them only as lists.
			...["messageIds", "askIds", "completionIds"].map(
				(key) => [key, `CASE WHEN ${jsonType("data", key)} = 'array' THEN ${j("data", key)} END`] as const,
			),
			...["queries", "urls"].map(
				(key) => [key, `CASE WHEN ${jsonType("data", key)} = 'array' THEN '[]' ELSE NULL END`] as const,
			),
		]);
		const detailsExpr = this.dialect.jsonObject([
			...dataKeys.map((key) => [key, j("details", key)] as const),
			[
				"omittedThroughSeq",
				`CASE WHEN ${jsonType("details", "omittedThroughSeq")} IN ('integer','real','number') THEN CAST(${j("details", "omittedThroughSeq")} AS ${this.dialect.types.real}) END`,
			],
			...["completionIds", "omittedIds", "omittedExcludedIds"].map(
				(key) => [key, `CASE WHEN ${jsonType("details", key)} = 'array' THEN ${j("details", key)} END`] as const,
			),
			[
				"message",
				this.dialect.jsonObject(
					["id", "replyTo", "expectsReply"].map((key) => [key, j("details", "message", key)] as const),
				),
			],
		]);
		const dataFieldNames =
			this.dialect.name === "sqlite"
				? `(SELECT COALESCE(json_group_array(key),'[]') FROM json_each(entry_json,'$.data'))`
				: `(SELECT COALESCE(json_agg(key)::text,'[]') FROM jsonb_object_keys(CASE WHEN jsonb_typeof(parsed.value->'data')='object' THEN parsed.value->'data' ELSE '{}'::jsonb END) AS key)`;
		// Walk only the content array. SQLite 3.45+ can pass it without rendering large blocks back to text.
		const binaryContent =
			sqlite &&
			Number(row.last_seq) > 0 &&
			this.database.supportsJsonbExtract &&
			(await this.database.supportsJsonbExtract());
		const toolBlocks = sqlite
			? this.dialect.jsonValues(
					binaryContent ? "jsonb_extract(entry_json, '$.message.content')" : j("message", "content"),
				)
			: "jsonb_array_elements_text(parsed.value #> '{message,content}') AS blocks(value)";
		// A chunked legacy message may contain plain text where newer assistants store a block. Without
		// an opening brace it cannot encode a tool-call object. Keep inline input on the original SQL path
		// (including its JSON errors), and let each engine parse any potential object in its native syntax.
		const blockType = this.dialect.jsonText("value", "type");
		const toolType = `CASE WHEN chunks > 0 AND ${sqlite ? "type = 'text' AND instr(value, '{')" : "strpos(value, '{')"} = 0 THEN NULL ELSE ${blockType} END`;
		const columns = [
			[
				"dataFields",
				`CASE WHEN ${deliveryOp} THEN '["op"]' WHEN ${j("type")} = 'custom' THEN ${dataFieldNames} ELSE '[]' END`,
			],
			...projected,
			[
				"message",
				this.dialect.jsonObject([
					...messageKeys.map((key) => [key, j("message", key)] as const),
					...["toolsAdded", "toolsRemoved"].map(
						(key) => [key, `CASE WHEN ${jsonType("message", key)}='array' THEN 1 END`] as const,
					),
				]),
			],
			// The chunked delivery protocol uses only its operation ID. Other extension values are opaque,
			// not encoded membership lists, task records, or owners to send and parse on the client.
			["data", `CASE WHEN ${deliveryOp} THEN ${this.dialect.jsonObject([["op", op]])} ELSE ${dataExpr} END`],
			["details", detailsExpr],
			["usage", j("usage")],
			["protectedReconciliation", j("protectedReconciliation")],
			["snapshot", `CASE WHEN ${jsonType("snapshot")} = 'object' THEN '{}' ELSE NULL END`],
			["restore", `CASE WHEN ${jsonType("restore")} = 'object' THEN 1 END`],
			["unrestored", `CASE WHEN ${jsonType("unrestored")} = 'object' THEN 1 END`],
			["compactionDetails", j("details", "strategy")],
			[
				"toolCalls",
				`CASE WHEN ${j("message", "role")} = 'assistant' AND ${jsonType("message", "content")} = 'array' THEN
						(SELECT count(*) FROM ${toolBlocks}
						WHERE ${toolType} = 'toolCall') ELSE 0 END`,
			],
		];
		const select = columns
			.map(([key, expr]) => `${expr} AS ${this.dialect.identifier(`resume_${key.toLowerCase()}`)}`)
			.join(", ");
		// The first resume after an upgrade converts the 0.9 releases' index from the entries outside the
		// conversation and the extension state (and every chunked row, whose stored row names no custom type)
		// instead of folding them all.
		const upgrade =
			requested === undefined &&
			limit === Number(row.last_seq) &&
			isUpgradableSessionResumeIndex(state.resume, limit)
				? sessionResumeUpgrade(state.resume)
				: undefined;
		const list = (values: readonly string[]) => values.map((value) => `'${value.replaceAll("'", "''")}'`).join(",");
		const source = `chunks > 0 OR ${j("type")} IN (${list(RESUME_UPGRADE_SOURCES.types)})
				OR (${j("type")} = 'message' AND ${j("message", "role")} = 'system')
				OR (${j("type")} = 'custom' AND (${j("customType")} IN (${list(RESUME_UPGRADE_SOURCES.customTypes)})
					OR ${j("customType")} NOT IN (${list(RESUME_UPGRADE_SOURCES.atomicCustomTypes)})))`;
		const sources = !upgrade
			? ""
			: sqlite
				? ` AND (${source})`
				: ` AND EXISTS (SELECT 1 FROM (SELECT ${postgresJsonb("entry_json")} AS value OFFSET 0) AS parsed WHERE ${source})`;
		const where = `WHERE session_id = ? AND seq > ? AND seq <= ?${sources}`;
		// Bind a wide SQLite owner once without copying it into every page row. Some positional adapters
		// treat numbered SQLite parameters as named bindings rather than positional ones.
		const owner = "(SELECT id FROM bounds)";
		const lo = "(SELECT lo FROM bounds)";
		const hi = "(SELECT hi FROM bounds)";
		const pageWhere = sqlite ? `WHERE session_id = ${owner} AND seq > ${lo} AND seq <= ${hi}${sources}` : where;
		// Each page reads the session's view (#6560). A row it inherits is stored under another session, so its chunks
		// are found where the view says the row is, `src_id` and `src_seq`, rather than under the bound owner.
		// A session the row found without segments reads its tables directly (#6560). One that has them since, as a
		// session deleted and made again as a fork does, has a new revision, which the rebuild checks at its end.
		const viewed = this.outsideViewTables();
		const tables = Number(row.forked) === 0 ? { ...viewed, segments: undefined } : viewed;
		const shared = tables.segments !== undefined;
		const page = `WITH ${sqlite ? "bounds(id,lo,hi) AS NOT MATERIALIZED (VALUES (?,?,?)), " : ""}page AS (
				SELECT ${sqlite && !shared ? "" : "CASE WHEN chunks > 0 THEN src_id END AS src_id,"}seq,src_seq,entry_id,chunks,entry_json FROM entries_view
				${pageWhere} ORDER BY seq LIMIT ${SESSION_RESUME_REBUILD.pageEntries}
			)`;
		const parts = (
			source: string,
		) => `FROM ${this.tables.entryChunks} WHERE session_id = ${sqlite && !shared ? owner : `${source}.src_id`}
				AND seq = ${source}.src_seq AND idx >= 0 AND idx < ${source}.chunks`;
		const projection = sqlite
			? `SELECT seq,entry_id,chunks,${select} FROM payloads ORDER BY seq`
			: `SELECT seq,entry_id,chunks,${select} FROM payloads
					CROSS JOIN LATERAL (SELECT ${postgresJsonb("entry_json")} AS value OFFSET 0) AS parsed ORDER BY seq`;
		// SQLite checks zeroblob against this connection's actual value limit without allocating the bytes.
		// PostgreSQL fields must be smaller than 1 GiB. Ask for byte lengths, not a trial concatenation.
		const fits = sqlite ? "length(zeroblob(sum(length(data)))) IS NOT NULL" : "sum(octet_length(data)) < 1073741824";
		const joined = sqlite
			? `(SELECT group_concat(text, '') FROM (SELECT CAST(data AS TEXT) AS text ${parts("sized")} ORDER BY idx))`
			: `(SELECT convert_from(string_agg(data, ''::bytea ORDER BY idx), 'UTF8') ${parts("sized")})`;
		// On SQLite, check each entry just before joining its chunks, not a whole page ahead of the reads.
		// OFFSET 0 prevents SQLite from flattening the size check and evaluating it twice for the same entry.
		// Materialize the joined payloads once so all projected fields share them. Only metadata leaves SQL.
		const directPage = `${page}, sized AS ${sqlite ? "NOT MATERIALIZED" : "MATERIALIZED"} (
				SELECT page.*, CASE WHEN chunks = 0 OR EXISTS (SELECT 1 ${parts("page")} GROUP BY seq
					HAVING count(*) = page.chunks AND ${fits}) THEN 0 ELSE chunks END AS remaining FROM page${sqlite ? " LIMIT -1 OFFSET 0" : ""}
			), payloads AS MATERIALIZED (
				SELECT seq,entry_id,CASE WHEN remaining = 0 THEN chunks ELSE -chunks END AS chunks,
					CASE WHEN chunks > 0 AND remaining = 0 THEN ${joined} ELSE entry_json END AS entry_json
				FROM sized
			) ${projection}`;
		// A wide owner key can occupy overflow pages of SQLite's composite chunk index. Walk that index
		// once for the page, then check lengths and join by integer rowid in the same statement. Only
		// locations are staged; the bounds below permit at most 512 x 64 distinct (seq,idx) pairs.
		// A positive first_rid means the checked rowids advance exactly with idx. Zero identifies
		// scattered chunks; a negative value falls back to the direct join outside the bounded window.
		const keysPerEntry = 64;
		const through = `${lo} + ${SESSION_RESUME_REBUILD.pageEntries}`;
		const wide = sqlite && !shared && Number(row.last_seq) > 0 && Buffer.byteLength(sessionId) >= 512;
		// For an unknown wide-key layout, return the actual inline page or a single marker at seq 0
		// (entry seqs start at 1). Even preparing a schema pragma can require access to that pragma.
		let inlinePage =
			wide && this.chunkRowids === undefined
				? `${page}, chunked AS MATERIALIZED (SELECT 1 FROM page WHERE chunks > 0 LIMIT 1),
				payloads AS MATERIALIZED (SELECT seq,entry_id,chunks,entry_json FROM page WHERE NOT EXISTS (SELECT 1 FROM chunked)
					UNION ALL SELECT 0,'',0,'{}' FROM chunked) ${projection}`
				: undefined;
		const rowidPage =
			wide && this.chunkRowids !== false
				? `${page},
				keys AS MATERIALIZED (SELECT seq,idx,rowid AS rid FROM ${this.tables.entryChunks}
					WHERE session_id = ${owner} AND seq > ${lo} AND seq <= ${hi} AND seq <= ${through} AND idx >= 0 AND idx < ${keysPerEntry}
					ORDER BY seq,idx),
				sized AS NOT MATERIALIZED (SELECT page.*, CASE WHEN chunks = 0 THEN NULL
					WHEN seq <= ${through} AND chunks <= ${keysPerEntry} THEN (
						SELECT CASE WHEN count(*) = page.chunks AND length(zeroblob(sum(length(c.data)))) IS NOT NULL
							THEN CASE WHEN min(k.rid) > 0 AND min(k.rid - k.idx) = max(k.rid - k.idx) THEN min(k.rid) ELSE 0 END END
						FROM keys k CROSS JOIN ${this.tables.entryChunks} c WHERE k.seq = page.seq AND k.idx < page.chunks AND c.rowid = k.rid)
					WHEN EXISTS (SELECT 1 ${parts("page")} GROUP BY seq HAVING count(*) = page.chunks AND ${fits}) THEN -1 END AS first_rid
					FROM page LIMIT -1 OFFSET 0),
				payloads AS MATERIALIZED (SELECT seq,entry_id,CASE WHEN chunks > 0 AND first_rid IS NULL THEN -chunks ELSE chunks END AS chunks,
					CASE WHEN first_rid IS NULL THEN entry_json WHEN first_rid < 0 THEN ${joined}
					WHEN first_rid > 0 THEN (SELECT group_concat(text, '') FROM (SELECT CAST(data AS TEXT) AS text FROM ${this.tables.entryChunks}
						WHERE rowid BETWEEN sized.first_rid AND sized.first_rid + (sized.chunks - 1) ORDER BY rowid))
					ELSE (SELECT group_concat(CAST((SELECT data FROM ${this.tables.entryChunks} WHERE rowid = ids.rid) AS TEXT), '')
						FROM (SELECT rid FROM keys k WHERE k.seq = sized.seq AND k.idx < sized.chunks ORDER BY k.idx LIMIT -1 OFFSET 0) ids)
					END AS entry_json FROM sized)
				${projection}`
				: directPage;
		const stubPage = `${page}, payloads AS (SELECT seq,entry_id,-chunks AS chunks,entry_json FROM page) ${projection}`;
		// Reuse topology, never branch-local recovery state, for a historical cut.
		let topology = currentIndex && requested !== undefined ? branchRanges(currentIndex, requested) : undefined;
		for (let pass = topology === undefined ? 0 : 1; pass < 2; pass++) {
			const unresolvedParents = new LaterSessionParents();
			for (let after = 0; after < limit; ) {
				type ProjectedRow = SqliteRow & { seq: number; entry_id: string; chunks: number };
				// A view's seqs are dense, so a page of the view is its next seqs: each source reads only those.
				const view = this.entriesView(
					tables,
					sessionId,
					after,
					Math.min(limit, after + SESSION_RESUME_REBUILD.pageEntries),
				);
				const args = [...view.params, sessionId, after, limit] as const;
				let rows: ProjectedRow[];
				try {
					rows = await this.database.all<ProjectedRow>(
						withForkViews([view], inlinePage ?? (this.chunkRowids ? rowidPage : directPage)),
						...args,
					);
					if (inlinePage && Number(rows[0]?.seq) === 0) {
						inlinePage = undefined;
						// index_xinfo(table) detects WITHOUT ROWID; a declared rowid isn't a physical location either.
						try {
							this.chunkRowids =
								(await this.database.get(
									`SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM pragma_index_xinfo(?))
									AND NOT EXISTS (SELECT 1 FROM pragma_table_xinfo(?) WHERE name = 'rowid' COLLATE NOCASE)`,
									this.tables.entryChunks,
									this.tables.entryChunks,
								)) !== undefined;
						} catch {
							// Use the direct plan for this rebuild without caching an unreadable layout.
						}
						continue;
					}
				} catch (error) {
					if (!(error instanceof Error && "code" in error && error.code === "payload-too-large")) throw error;
					// Only a size refusal, before any rows were delivered, can benefit from retrying with stubs.
					// Probe the page's keys without reading chunk bodies. An entirely inline page is already final.
					const chunked = await this.database
						.get(
							withForkViews(
								[view],
								`SELECT 1 FROM (SELECT src_id, src_seq FROM ${view.name} ${where}
							ORDER BY seq LIMIT ${SESSION_RESUME_REBUILD.pageEntries}) AS p
							JOIN ${this.tables.entryChunks} c ON c.session_id = p.src_id AND c.seq = p.src_seq LIMIT 1`,
							),
							...view.params,
							sessionId,
							after,
							limit,
						)
						.catch(() => undefined);
					if (!chunked) throw error;
					rows = await this.database.all<ProjectedRow>(withForkViews([view], stubPage), ...args);
				}
				if (rows.length === 0) {
					// A page in the range always has rows: none means the read's own check held them back.
					if (await this.schemaNowShared(viewed.segments !== undefined)) return undefined;
					break;
				}
				const batch: SessionEntry[] = [];
				let toolCalls = 0;
				for (const entry of rows) {
					// Zero is inline, positive is a native join, negative still needs the bounded reader.
					const chunks = Number(entry.chunks);
					let projected: SqliteRow = entry;
					if (chunks < 0) {
						try {
							const { chunkedResumeProjection } = await import("./chunked-resume-projection.js");
							projected = await chunkedResumeProjection(entry, this.dialect.name === "postgres", () =>
								this.entryChunks(sessionId, Number(entry.seq), -chunks, row.revision),
							);
						} catch (error) {
							// A replacement between chunk reads can remove a chunk or change its JSON mid-token.
							const current = await this.database.get(
								`SELECT revision FROM ${this.tables.sessions} WHERE id = ?`,
								sessionId,
							);
							if (current?.revision !== row.revision) return undefined;
							throw error;
						}
					}
					const parsed: Record<string, unknown> = { id: entry.entry_id };
					const decode = (value: SqliteValue | undefined) =>
						typeof value === "string" && (value.startsWith("{") || value.startsWith("["))
							? JSON.parse(value)
							: value;
					for (const [key] of columns) {
						const value = projected[`resume_${key.toLowerCase()}`];
						parsed[key] = [
							"dataFields",
							"message",
							"data",
							"details",
							"usage",
							"snapshot",
							"protectedReconciliation",
						].includes(key)
							? decode(value)
							: value;
					}
					const message = parsed.message as Record<string, unknown>;
					if (message && typeof message === "object") {
						message.usage = decode(message.usage as SqliteValue);
						if (parsed.type === "message" && message.role === "assistant")
							toolCalls += Number(parsed.toolCalls ?? 0);
					}
					if (parsed.snapshot === null) delete parsed.snapshot;
					if (parsed.type === "compaction") parsed.details = { strategy: parsed.compactionDetails };
					if (parsed.type === "custom") {
						const data = parsed.data as Record<string, unknown>;
						const keys = (parsed.dataFields as string[]) ?? [];
						for (const key of Object.keys(data)) if (!keys.includes(key)) delete data[key];
						for (const key of keys) if (!(key in data)) data[key] = null;
					}
					for (const key of ["data", "details"]) {
						const data = parsed[key] as Record<string, unknown>;
						if (data && typeof data === "object") {
							data.message = decode(data.message as SqliteValue);
							data.owner = decode(data.owner as SqliteValue);
							data.tasks = decode(data.tasks as SqliteValue);
							for (const field of [
								"groups",
								"queries",
								"urls",
								"messageIds",
								"askIds",
								"completionIds",
								"omittedIds",
								"omittedExcludedIds",
							])
								if (field in data) data[field] = decode(data[field] as SqliteValue);
							if (data.timestamp !== null && data.timestamp !== undefined && typeof data.timestamp === "string")
								data.timestamp = Number(data.timestamp);
							if (
								data.omittedThroughSeq !== null &&
								data.omittedThroughSeq !== undefined &&
								typeof data.omittedThroughSeq === "string"
							)
								data.omittedThroughSeq = Number(data.omittedThroughSeq);
							if (parsed.type === "custom" && parsed.customType === "subagent-child") {
								if (data.version !== null && data.version !== undefined) data.version = Number(data.version);
								if (data.index !== null && data.index !== undefined) data.index = Number(data.index);
							}
							const message = data.message as Record<string, unknown>;
							if (message?.expectsReply === 1 || message?.expectsReply === "true") message.expectsReply = true;
							if (data.historyOnly === 1 || data.historyOnly === "true") data.historyOnly = true;
						}
					}
					if (upgrade) upgrade.add(parsed as unknown as SessionEntry, Number(entry.seq));
					else batch.push(parsed as unknown as SessionEntry);
				}
				if (upgrade) {
					after = Number(rows.at(-1)!.seq);
					if (after < limit) await yieldTurn();
					continue;
				}
				const old = index ?? foldSessionResume(undefined, []);
				const seqs = new Map<string, number>();
				for (const id of foreignResumeIds(old, batch)) {
					const seq = await this.seqOfEntry(this.database, undefined, sessionId, id, old.seq);
					if (seq !== undefined) seqs.set(id, seq);
				}
				index = foldSessionResume(
					index,
					batch,
					(id) => seqs.get(id),
					(seq) => topology === undefined || topology.some(([a, b]) => seq >= a && seq <= b),
					unresolvedParents,
				);
				if (toolCalls > 0)
					index = { ...index, totals: { ...index.totals, toolCalls: index.totals.toolCalls + toolCalls } };
				after = Number(rows.at(-1)!.seq);
				if (after < Number(row.last_seq)) await yieldTurn();
			}
			if (
				pass !== 0 ||
				!index ||
				(index.jumps.length === 0 && (requested === undefined || requested === index.leafSeq))
			)
				break;
			topology = branchRanges(index, requested ?? index.leafSeq);
			index = undefined;
		}
		if (upgrade) index = upgrade.finish();
		return { ...(index ?? foldSessionResume(undefined, [])), epoch: state.epoch ?? row.revision };
	}

	async readTail(sessionId: string, fromSeq: number): Promise<SessionTail> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		const start = Math.max(1, fromSeq);
		return this.withResumeIndex(sessionId, async (tx, source) => {
			const stateSeqs = stateSeqsBefore(source.index, start);
			if (hasHistoryLoadObserver())
				announceHistoryLoad(stateSeqs.length + Math.max(0, source.index.seq - start + 1));
			// Neither depends on the other: a pipelined connection sends both at once (#6560).
			const [state, rows] = await Promise.all([
				this.readSeqs(tx, sessionId, stateSeqs),
				this.readRows(tx, sessionId, { from: start }),
			]);
			const entries = rows.map(({ entry }) => entry);
			return sessionTailFrom(source.index, source.header, start, state, entries);
		});
	}

	async readRange(
		sessionId: string,
		startSeq: number,
		endSeq: number,
		expectedEpoch?: string,
	): Promise<SessionEntryRange> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		const start = Math.max(1, startSeq);
		return this.readTransaction(sessionId, async (tx) => {
			const head = await this.historyHead(tx, sessionId, true);
			if (expectedEpoch !== undefined && expectedEpoch !== head.epoch)
				throw new SessionConflictError(sessionId, endSeq, head.lastSeq);
			const entries =
				endSeq < start
					? []
					: await this.readRows(tx, sessionId, { from: start, through: endSeq }, undefined, head.epoch);
			return {
				startSeq: start,
				entries: entries.map(({ entry }) => entry),
				seqs: entries.map(({ seq }) => seq),
				lastSeq: head.lastSeq,
				epoch: head.epoch,
			};
		});
	}

	/** The statement of {@link historyHead}, shared with leading reads. */
	private historyHeadStatement(
		sessionId: string,
		readOnly: boolean,
		generation: { readonly sql: string; readonly params: readonly SqliteValue[] },
		segments: string | undefined,
	): SqliteStatement {
		return {
			sql: `SELECT last_seq, revision, ${generation.sql} AS epoch${this.forkedColumn(segments)} FROM ${this.tables.sessions} WHERE id = ?${readOnly ? "" : this.dialect.lockClause("share")}`,
			params: [...generation.params, sessionId],
		};
	}

	/**
	 * The session's watermark and generation; with `segments`, the fork segments table of a database with shared
	 * history, also whether the session has segments (#6560), in the same statement: a read that leaves a session without
	 * them to its tables' own keyed lookups costs no read of its own to learn it.
	 */
	private async historyHead(
		tx: SqliteExecutor,
		sessionId: string,
		readOnly = false,
		generation = this.generation(sessionId),
	): Promise<{ lastSeq: number; epoch: string; forked: boolean }> {
		const { segments } = await this.viewTables(tx);
		const statement = this.historyHeadStatement(sessionId, readOnly, generation, segments);
		const row = await tx.get<SqliteRow & { last_seq: number; revision: string; epoch: string; forked?: number }>(
			statement.sql,
			...statement.params,
		);
		if (!row) throw new SessionNotFoundError(sessionId);
		this.noteGeneration(sessionId, row.revision, Number(row.last_seq), row.epoch);
		this.noteForked(tx, sessionId, row.forked);
		return { lastSeq: Number(row.last_seq), epoch: row.epoch, forked: Number(row.forked) === 1 };
	}

	/** Size at most one page and return only fitting bodies, in the same snapshot as the header. The first
	 * oversized row is a chunk reference; its full inline value never crosses the driver boundary. */
	private async historyPacket(
		tx: SqliteExecutor,
		sessionId: string,
		epoch: string,
		from: number,
		through: number,
		backward: boolean,
	): Promise<SessionHistoryItem[]> {
		const edge = backward ? through : from;
		const tables = await this.viewTables(tx, sessionId);
		const view = this.entriesView(tables, sessionId, from - 1, through);
		const rows = await tx.all<SqliteRow & { seq: number; bytes: number | null; chunks: number; body: string | null }>(
			withForkViews(
				[view],
				`WITH sizes AS MATERIALIZED (
				SELECT e.seq, e.chunks, e.src_id, e.src_seq, CASE WHEN e.chunks = 0 THEN ${this.entryByteLength("e.entry_json")} ELSE (e.chunks - 1) * ? +
					(SELECT length(c.data) FROM ${this.tables.entryChunks} c WHERE c.session_id = e.src_id AND c.seq = e.src_seq AND c.idx = e.chunks - 1) END AS bytes
				FROM ${view.name} e
			), sized_page AS (
				SELECT seq, chunks, src_id, src_seq, bytes, sum(bytes) OVER (ORDER BY seq ${backward ? "DESC" : "ASC"}) AS cumulative FROM sizes
			) SELECT p.seq, p.chunks, p.bytes, CASE WHEN p.chunks = 0 AND p.bytes <= ? THEN e.entry_json END AS body
			FROM sized_page p JOIN ${this.tables.entries} e ON e.session_id = p.src_id AND e.seq = p.src_seq
			WHERE p.bytes IS NULL OR p.cumulative <= ? OR p.seq = ? ORDER BY p.seq`,
			),
			...view.params,
			SESSION_ENTRY_CHUNK_BYTES,
			SESSION_HISTORY_PAGE_BYTES,
			SESSION_HISTORY_PAGE_BYTES,
			edge,
		);
		const items: SessionHistoryItem[] = [];
		for (const row of rows) {
			const seq = Number(row.seq),
				bytes = Number(row.bytes);
			if (row.bytes === null)
				throw new StorageUnavailableError(
					this.descriptor,
					new Error(`Missing final chunk of session entry ${seq}`),
				);
			if (bytes > SESSION_HISTORY_PAGE_BYTES) items.push({ kind: "oversized", sessionId, epoch, seq, bytes });
			else
				items.push({
					seq,
					entry: JSON.parse(
						row.body ?? (await this.readEntryChunks(tx, tables, sessionId, seq, Number(row.chunks))),
					) as SessionEntry,
				});
		}
		return items;
	}

	async readChildDisplayCut(sessionId: string, launch: ChildDisplayLaunch) {
		const { childDisplayCut } = await import("./card-view.js");
		const { index } = await this.prepareResume(sessionId);
		if (typeof launch.launchLeafId !== "string") return childDisplayCut(index, launch);
		return this.readTransaction(sessionId, async (tx) => {
			const head = await this.historyHead(tx, sessionId, true);
			if (head.epoch !== index.epoch || head.lastSeq < index.seq)
				throw new SessionConflictError(sessionId, index.seq, head.lastSeq);
			const view = forkView(await this.viewTables(tx, sessionId), {
				name: "launched",
				table: this.tables.entries,
				columns: ["entry_id"],
				sessionId,
				after: 0,
				through: index.seq,
				match: { column: "entry_id", value: launch.launchLeafId! },
			});
			const row = await tx.get<SqliteRow & { seq: number }>(
				withForkViews([view], "SELECT seq FROM launched ORDER BY seq DESC LIMIT 1"),
				...view.params,
			);
			return childDisplayCut(index, launch, row === undefined ? undefined : Number(row.seq));
		});
	}

	/**
	 * A column expression of a sessions row's generation, `COALESCE(epoch, resume.epoch, revision)` of its summary state,
	 * that parses that state only when the row's revision or watermark is not the one this store last saw it at: every
	 * write gives the row a new revision, so the generation it held then still stands. A long session's summary state is
	 * hundreds of kilobytes, which a server would otherwise parse for every page and chunk an export reads (#5571).
	 */
	private generation(sessionId: string): { readonly sql: string; readonly params: readonly SqliteValue[] } {
		const known = this.generations.get(sessionId);
		return {
			sql: `CASE WHEN revision = ? AND last_seq = ? THEN ? ELSE COALESCE(${this.dialect.jsonText("summary_state", "epoch")}, ${this.dialect.jsonText("summary_state", "resume", "epoch")}, revision) END`,
			params: [known?.revision ?? null, known?.lastSeq ?? null, known?.epoch ?? null],
		};
	}

	private noteGeneration(sessionId: string, revision: string, lastSeq: number, epoch: string): void {
		this.generations.delete(sessionId);
		this.generations.set(sessionId, { revision, lastSeq, epoch });
		while (this.generations.size > 16) this.generations.delete(this.generations.keys().next().value!);
	}

	async readBranchSpan(sessionId: string, cut: SessionBranchPageCut) {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		const { index } = await this.prepareResume(sessionId);
		return transcriptBranchSpan(sessionId, index, cut);
	}

	/** Send only tree headings over the database connection. A chunk stub has no message role or
	 * timestamp; its caller streams those fields instead of joining or decoding the stored body. */
	async readTreeOutline(
		sessionId: string,
		fromSeq: number,
		toSeq: number,
		epoch?: string,
	): Promise<readonly (SessionTreeOutlineEntry | { seq: number; streamed: true })[]> {
		this.assertOpen();
		return this.readTransaction(sessionId, async (tx) => {
			const head = await this.historyHead(tx, sessionId, true);
			if ((epoch !== undefined && head.epoch !== epoch) || head.lastSeq < toSeq)
				throw new SessionConflictError(sessionId, toSeq, head.lastSeq);
			const sqlite = this.dialect.name === "sqlite";
			const j = (...path: string[]) => this.dialect.jsonText("entry_json", ...path);
			const role = j("message", "role"),
				content = j("message", "content"),
				ctype = this.dialect.jsonType("entry_json", "message", "content");
			// String.prototype.trim's WhiteSpace + LineTerminator set (SQLite trim's default is ASCII space only).
			const whites =
				"\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
			const trim = sqlite ? "trim" : "btrim";
			const hasText = sqlite
				? `EXISTS(SELECT 1 FROM json_each(entry_json,'$.message.content') b WHERE CASE WHEN b.type='object' AND json_extract(b.value,'$.type')='text' THEN length(trim(json_extract(b.value,'$.text'),?))>0 END)`
				: `EXISTS(SELECT 1 FROM jsonb_array_elements((${content})::jsonb) b WHERE b->>'type'='text' AND length(btrim(b->>'text',?))>0)`;
			const callIds = sqlite
				? `(SELECT json_group_array(json_extract(b.value,'$.id')) FROM json_each(entry_json,'$.message.content') b WHERE CASE WHEN b.type='object' THEN json_extract(b.value,'$.type')='toolCall' AND json_type(b.value,'$.id')='text' END)`
				: `(SELECT json_agg(b->>'id')::text FROM jsonb_array_elements((${content})::jsonb) b WHERE b->>'type'='toolCall' AND jsonb_typeof(b->'id')='string')`;
			const view = this.entriesView(await this.viewTables(tx, sessionId), sessionId, fromSeq - 1, toSeq);
			const rows = await tx.all(
				withForkViews(
					[view],
					`SELECT CASE WHEN ${role}='assistant' AND ${ctype}='array' THEN ${callIds} END calls,seq,entry_id,chunks,${j("type")} kind,${j("parentId")} parent,${j("timestamp")} stamp,${role} role,
				CASE WHEN ${role}='assistant' AND COALESCE(${j("message", "stopReason")},'') IN ('','toolUse','stop') AND CASE WHEN ${ctype}='array' THEN NOT ${hasText} WHEN ${ctype}='${sqlite ? "text" : "string"}' THEN length(${trim}(${content},?))=0 ELSE TRUE END THEN 1 ELSE 0 END hidden,
				CASE WHEN ${j("type")}='custom' AND ${j("customType")}='atomic.leaf' THEN 1 ELSE 0 END leaf_move,
				CASE WHEN ${j("type")}='custom' AND ${j("customType")}='subagent-child' THEN 1 ELSE 0 END child_record,
				CASE WHEN ${j("type")}='custom' AND ${j("customType")}='atomic.tool-output' AND ${this.dialect.jsonHasType("text", "entry_json", "data", "hash")} THEN ${j("data", "hash")} END tool_output_hash,
				CASE WHEN ${j("type")}='label' THEN ${j("targetId")} END target,CASE WHEN ${j("type")}='label' THEN substr(${j("label")},1,128) END label
				FROM ${view.name} WHERE session_id=? AND seq BETWEEN ? AND ? ORDER BY seq LIMIT ?`,
				),
				...view.params,
				whites,
				whites,
				sessionId,
				fromSeq,
				toSeq,
				SESSION_TREE_OUTLINE_PAGE_ENTRIES,
			);
			return rows.map((row) =>
				Number(row.chunks) > 0
					? ({ seq: Number(row.seq), streamed: true } as const)
					: {
							seq: Number(row.seq),
							id: String(row.entry_id),
							parentId: row.parent === null ? null : String(row.parent),
							timestamp: String(row.stamp),
							type: row.kind as SessionEntry["type"],
							...(typeof row.role === "string" ? { role: row.role } : {}),
							...(Number(row.hidden) === 1 ? { hideAssistant: true } : {}),
							...(typeof row.calls === "string" && row.calls !== "[]"
								? { callIds: JSON.parse(row.calls) as string[] }
								: {}),
							...(Number(row.leaf_move) === 1 ? { leafMove: true } : {}),
							...(Number(row.child_record) === 1 ? { childRecord: true } : {}),
							...(typeof row.tool_output_hash === "string" && /^[0-9a-f]{64}$/.test(row.tool_output_hash)
								? { toolOutputHash: row.tool_output_hash }
								: {}),
							...(typeof row.target === "string"
								? { labelTarget: row.target, label: typeof row.label === "string" ? row.label : undefined }
								: {}),
						},
			);
		});
	}

	/** Sparse, byte-bounded archive page: one statement reads its fence, sizes, and only the bodies that fit. */
	async readSelectedPage(
		sessionId: string,
		seqs: readonly number[],
		epoch: string,
		options: { readonly limit?: number; readonly backward?: boolean } = {},
	): Promise<SessionSelectedPage> {
		this.assertOpen();
		const limit = entrySizeLimit(options.limit);
		const wanted = options.backward ? seqs.slice(-limit) : seqs.slice(0, limit);
		if (!wanted.length) return { items: [] };
		const unfinished = this.unfinishedWrites.get(sessionId);
		if (unfinished !== undefined) await Promise.all(unfinished);
		const database = await this.readerDatabase();
		const generation = this.generation(sessionId);
		const shared = this.sharedHistorySeen;
		const plain = shared && this.forkedSessions.get(sessionId) === false;
		const valid = wanted.filter((seq) => Number.isSafeInteger(seq) && seq > 0);
		const view = this.entriesView(
			{ segments: shared && !plain ? this.forkTables.forkSegments : undefined, dialect: this.dialect },
			sessionId,
			valid.length ? Math.min(...valid) - 1 : 0,
			valid.length ? Math.max(...valid) : 0,
		);
		const forked = this.outsideForkedColumn("id");
		const tail = `(SELECT length(data) FROM ${this.tables.entryChunks} c WHERE c.session_id=e.src_id AND c.seq=e.src_seq AND c.idx=e.chunks-1)`;
		const rows = await database.all<{
			seq: number;
			bytes: number | null;
			body: string | null;
			last_seq: number | null;
			revision: string | null;
			epoch: string | null;
			schema_version: number | null;
			forked?: number | null;
		}>(
			withForkViews(
				[view],
				`WITH sized AS MATERIALIZED (
					SELECT e.seq,e.chunks,e.src_id,e.src_seq,CASE WHEN e.chunks=0 THEN ${this.entryByteLength("e.entry_json")}
						ELSE (e.chunks-1)*?+${tail} END AS bytes
					FROM ${view.name} e WHERE ${inJsonList(this.dialect, "e.seq", true)}
				), packet AS (
					SELECT *,sum(bytes) OVER (ORDER BY seq ${options.backward ? "DESC" : "ASC"}) AS total FROM sized
				)
				SELECT 0 AS seq,NULL AS bytes,NULL AS body,last_seq,revision,${generation.sql} AS epoch,
					(SELECT schema_version FROM ${this.tables.meta} LIMIT 1) AS schema_version${forked}
				FROM ${this.tables.sessions} WHERE id = ?
				UNION ALL
				SELECT p.seq,p.bytes,CASE WHEN p.chunks=0 AND p.total<=? THEN
					(SELECT e.entry_json FROM ${this.tables.entries} e WHERE e.session_id=p.src_id AND e.seq=p.src_seq) END,
					NULL,NULL,NULL,NULL${forked === "" ? "" : ",NULL"}
				FROM packet p ORDER BY seq`,
			),
			...view.params,
			SESSION_ENTRY_CHUNK_BYTES,
			JSON.stringify(valid),
			...generation.params,
			sessionId,
			SESSION_HISTORY_PAGE_BYTES,
		);
		const head = rows[0];
		if (!head || Number(head.seq) !== 0) throw new SessionNotFoundError(sessionId);
		assertStorageSchemaVersion(
			"sessions",
			head.schema_version,
			SESSION_SCHEMA_VERSION,
			SESSION_SCHEMA_VERSION_UNCHUNKED,
		);
		this.noteSchemaVersion(head.schema_version);
		this.noteForked(undefined, sessionId, head.forked);
		if (this.sharedHistorySeen !== shared || (plain && Number(head.forked) === 1))
			return this.readSelectedPage(sessionId, seqs, epoch, options);
		const lastSeq = Number(head.last_seq);
		this.noteGeneration(sessionId, head.revision!, lastSeq, head.epoch!);
		if (head.epoch !== epoch) throw new SessionConflictError(sessionId, wanted.at(-1)!, lastSeq);
		const bySeq = new Map(rows.slice(1).map((row) => [Number(row.seq), row]));
		const plan = selectedPagePlan(
			sessionId,
			wanted,
			lastSeq,
			(seq) => {
				const bytes = bySeq.get(seq)?.bytes;
				if (bytes == null) throw new SessionConflictError(sessionId, wanted.at(-1)!, lastSeq);
				return Number(bytes);
			},
			options.backward,
		);
		if ("oversized" in plan) return { lastSeq, items: [{ kind: "oversized", sessionId, epoch, ...plan.oversized }] };
		// Only entries larger than a page are normally chunked. If a legacy row has small chunks, read in a new
		// fenced snapshot; a matching generation still holds the same entries even if the session has appended.
		if (plan.seqs.some((seq) => bySeq.get(seq)?.body == null))
			return this.readTransaction(sessionId, async (tx) => {
				const head = await this.historyHead(tx, sessionId, true);
				if (head.epoch !== epoch || head.lastSeq < lastSeq)
					throw new SessionConflictError(sessionId, lastSeq, head.lastSeq);
				return { lastSeq: head.lastSeq, items: await this.readSeqs(tx, sessionId, plan.seqs) };
			});
		return {
			lastSeq,
			items: plan.seqs.map((seq) => ({ seq, entry: JSON.parse(bySeq.get(seq)!.body!) as SessionEntry })),
		};
	}

	private invalidateSweptSessionCaches(sessionIds: readonly string[]): void {
		for (const id of sessionIds) {
			this.forgetWritten(id);
			this.generations.delete(id);
			this.resumeIndexes.delete(id);
			if (this.lastForkCut?.sessionId === id) this.lastForkCut = undefined;
		}
	}

	async sweepLegacySession(sessionId: string): Promise<LegacySqlSweepResult> {
		if (this.closed || this.database.readOnly === true) {
			return { tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 0 };
		}
		validateSessionText("sessionId", sessionId);
		return this.writing(
			sessionId,
			(async () => {
				const adapter = createLegacySqlSweepAdapter(this.database, { prefix: this.prefix });
				const result = await sweepLegacySessionInSql(adapter, sessionId);
				if (result.touchedSessionIds && result.touchedSessionIds.length > 0) {
					this.invalidateSweptSessionCaches(result.touchedSessionIds);
				}
				return result;
			})(),
		);
	}

	async sweepLegacyBackground(options: LegacyBackgroundSweepOptions = {}): Promise<LegacySqlSweepResult> {
		const signal = storeBackgroundLegacySweepSignal(this);
		if (this.closed || signal?.aborted || this.database.readOnly === true) {
			return { tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 0 };
		}
		const adapter = createLegacySqlSweepAdapter(this.database, { prefix: this.prefix });
		const result = await sweepLegacySnapshotsBackgroundInSql(adapter, options, signal);
		if (result.touchedSessionIds && result.touchedSessionIds.length > 0) {
			this.invalidateSweptSessionCaches(result.touchedSessionIds);
		}
		// What `atomic storage cleanup` would return to the disk, once the sweep removed something or finished.
		if (
			!this.closed &&
			!signal?.aborted &&
			this.dialect.name === "sqlite" &&
			(result.deletedBlobs > 0 || result.done === true)
		) {
			const { reclaimableSqliteBytes } = await import("../storage-cleanup.js");
			if (this.closed || signal?.aborted) return result;
			return {
				...result,
				reclaimableBytes: await reclaimableSqliteBytes(this.database),
				storeLocation: this.database.descriptor.location,
			};
		}
		return result;
	}

	async readEntrySizes(
		sessionId: string,
		startSeq: number,
		endSeq: number,
		limit?: number,
	): Promise<SessionEntrySizes> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		let generation = this.generation(sessionId);
		return this.readTransaction(
			sessionId,
			async (tx) => {
				const head = await this.historyHead(tx, sessionId, true, generation);
				const lastChunk = `(SELECT length(data) FROM ${this.tables.entryChunks} c WHERE c.session_id = e.src_id AND c.seq = e.src_seq AND c.idx = e.chunks - 1)`;
				const tables = await this.viewTables(tx, sessionId);
				// A view's seqs are dense: a shared history reads only the seqs the limit lets through.
				const after = Math.max(1, startSeq) - 1;
				const view = this.entriesView(
					tables,
					sessionId,
					after,
					tables.segments === undefined ? endSeq : Math.min(endSeq, after + entrySizeLimit(limit)),
				);
				const rows = await tx.all<SqliteRow & { seq: number; bytes: number | null }>(
					withForkViews(
						[view],
						`SELECT seq, CASE WHEN chunks = 0 THEN ${this.entryByteLength("entry_json")} ELSE (chunks - 1) * ? + ${lastChunk} END AS bytes FROM ${view.name} e WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq LIMIT ?`,
					),
					...view.params,
					SESSION_ENTRY_CHUNK_BYTES,
					sessionId,
					startSeq,
					endSeq,
					entrySizeLimit(limit),
				);
				return {
					lastSeq: head.lastSeq,
					epoch: head.epoch,
					sizes: rows.map((row) => {
						if (row.bytes === null)
							throw new StorageUnavailableError(
								this.descriptor,
								new Error(`Missing final chunk of session entry ${row.seq}`),
							);
						return { seq: Number(row.seq), bytes: Number(row.bytes) };
					}),
				};
			},
			() => {
				generation = this.generation(sessionId);
				return [
					this.historyHeadStatement(
						sessionId,
						true,
						generation,
						this.sharedHistorySeen ? this.forkTables.forkSegments : undefined,
					),
				];
			},
		);
	}

	/**
	 * One statement, so one snapshot without a transaction: the session row (its generation, watermark and schema version)
	 * sorts first as sequence 0, then the page's entries with their sizes. The page ends at the last of up to `limit`
	 * entries whose running size fits a page, or is the first entry alone, whose JSON is left out when it is larger. Each
	 * page of a scan is then one round trip to a database server (#5571). With `select`, only the entries `selected` keeps
	 * are sized and read; the session row then also says how many were sized and the last of them, so the page knows how
	 * far it accounts for the range.
	 */
	async readScanPage(
		sessionId: string,
		startSeq: number,
		endSeq: number,
		epoch: string | undefined,
		limit: number,
		options: SessionScanOptions = {},
	): Promise<SessionScanPage> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		const { select, trailingReference, referencePrefix } = options;
		const generation = this.generation(sessionId);
		const count = entrySizeLimit(limit);
		// The page reads the session's view (#6560), the schema in the same statement: a page read without shared history
		// that finds it turned on is read again. A shared history is read a window at a time, so each source's index reads
		// only the seqs the page may hold: the next `count` of a view's dense seqs, or a wider window for a selection,
		// which then accounts for the range only through the window's end.
		// A session this store last found without segments is read from its tables, which the head row confirms.
		const shared = this.sharedHistorySeen;
		const plain = shared && this.forkedSessions.get(sessionId) === false;
		const tables: ForkViewTables = {
			segments: shared && !plain ? this.forkTables.forkSegments : undefined,
			dialect: this.dialect,
		};
		const scanEnd =
			tables.segments === undefined
				? endSeq
				: Math.min(endSeq, Math.max(1, startSeq) - 1 + (select === undefined ? count : SCAN_SELECT_WINDOW));
		const view = this.entriesView(tables, sessionId, startSeq - 1, scanEnd, "scan_view");
		const bytes = (row: string) =>
			`CASE WHEN ${row}.chunks = 0 THEN ${this.entryByteLength(`${row}.entry_json`)} ELSE (${row}.chunks - 1) * ? + (SELECT length(data) FROM ${this.tables.entryChunks} c WHERE c.session_id = ${row}.src_id AND c.seq = ${row}.src_seq AND c.idx = ${row}.chunks - 1) END`;
		const forked = this.outsideForkedColumn("id");
		const forkedNull = forked === "" ? "" : ", NULL";
		const head = `SELECT 0 AS seq, NULL AS bytes, NULL AS chunks, header_json AS entry_json, last_seq, revision,
				${generation.sql} AS epoch, (SELECT schema_version FROM ${this.tables.meta} LIMIT 1) AS schema_version${forked}`;
		type Row = SqliteRow & {
			seq: number;
			bytes: number | null;
			chunks: number | null;
			entry_json: string | null;
			last_seq: number | null;
			revision: string | null;
			epoch: string | null;
			schema_version: number | null;
			forked?: number | null;
			sized?: number | null;
			sized_last?: number | null;
			prefix?: Uint8Array | null;
		};
		const filter = (row: string) => (select ? ` AND ${this.selected(row, select)}` : "");
		const selectParams = select === undefined ? [] : this.selectedParams(select);
		const json = this.dialect.name === "sqlite" ? "CAST(entry_json AS BLOB)" : "convert_to(entry_json, 'UTF8')";
		const prefixLength = Math.max(1, Math.trunc(referencePrefix ?? 1) || 1);
		const rows =
			!select && !trailingReference && referencePrefix === undefined
				? await this.database.all<Row>(
						withForkViews(
							[view],
							`${head} FROM ${this.tables.sessions} WHERE id = ?
					UNION ALL
					SELECT seq, bytes, chunks, CASE WHEN bytes <= ? AND chunks = 0 THEN entry_json END, NULL, NULL, NULL, NULL${forkedNull} FROM (
						SELECT e.seq, e.chunks, e.entry_json, ${bytes("e")} AS bytes FROM ${view.name} e
						-- The cut bounds the range itself, so the read stops there, however far the range goes.
						WHERE e.session_id = ? AND e.seq BETWEEN ? AND (
							SELECT COALESCE(max(CASE WHEN total <= ? THEN seq END), min(seq)) FROM (
								SELECT seq, sum(bytes) OVER (ORDER BY seq) AS total FROM (
									SELECT s.seq, ${bytes("s")} AS bytes FROM ${view.name} s
									WHERE s.session_id = ? AND s.seq BETWEEN ? AND ? ORDER BY s.seq LIMIT ?
								) AS sized
							) AS run
						)
					) AS page
					ORDER BY seq`,
						),
						...view.params,
						...generation.params,
						sessionId,
						SESSION_HISTORY_PAGE_BYTES,
						SESSION_ENTRY_CHUNK_BYTES,
						sessionId,
						startSeq,
						SESSION_HISTORY_PAGE_BYTES,
						SESSION_ENTRY_CHUNK_BYTES,
						sessionId,
						startSeq,
						scanEnd,
						count,
					)
				: // The entries the page may hold are sized once: the cut, the coverage and the reference after the run use them.
					await this.database.all<Row>(
						withForkViews(
							[view],
							`WITH sized AS MATERIALIZED (
						SELECT s.seq, ${bytes("s")} AS bytes FROM ${view.name} s
						WHERE s.session_id = ? AND s.seq BETWEEN ? AND ?${filter("s")} ORDER BY s.seq LIMIT ?
					), cut AS (
						SELECT COALESCE(
							(SELECT max(seq) FROM (SELECT seq, sum(bytes) OVER (ORDER BY seq) AS total FROM sized) AS run WHERE total <= ?),
							(SELECT min(seq) FROM sized)
						) AS seq
					), tail AS (
						SELECT seq FROM sized
						WHERE ${trailingReference ? "" : "1 = 0 AND "}seq = (SELECT min(seq) FROM sized WHERE seq > (SELECT seq FROM cut))
							AND bytes > ? AND (SELECT bytes FROM sized WHERE seq = (SELECT seq FROM cut)) <= ?
					)
					${head}, (SELECT count(*) FROM sized) AS sized, (SELECT max(seq) FROM sized) AS sized_last, NULL AS prefix
					FROM ${this.tables.sessions} WHERE id = ?
					UNION ALL
					SELECT seq, bytes, chunks, CASE WHEN bytes <= ? AND chunks = 0 THEN entry_json END, NULL, NULL, NULL, NULL${forkedNull}, NULL, NULL,
						${
							referencePrefix === undefined
								? "NULL"
								: `CASE WHEN bytes > ? THEN CASE WHEN chunks > 0
									THEN (SELECT substr(c.data, 1, CAST(? AS INTEGER)) FROM ${this.tables.entryChunks} c WHERE c.session_id = page.src_id AND c.seq = page.src_seq AND c.idx = 0)
									ELSE substr(${json}, 1, CAST(? AS INTEGER)) END END`
						}
					FROM (
						SELECT e.seq, e.chunks, e.entry_json, e.src_id, e.src_seq, ${bytes("e")} AS bytes FROM ${view.name} e
						WHERE e.session_id = ? AND e.seq BETWEEN ? AND (SELECT seq FROM cut)${filter("e")}
						UNION ALL
						SELECT e.seq, e.chunks, e.entry_json, e.src_id, e.src_seq, ${bytes("e")} AS bytes FROM ${view.name} e
						WHERE e.session_id = ? AND e.seq = (SELECT seq FROM tail)
					) AS page
					ORDER BY seq`,
						),
						...view.params,
						SESSION_ENTRY_CHUNK_BYTES,
						sessionId,
						startSeq,
						scanEnd,
						...selectParams,
						count,
						SESSION_HISTORY_PAGE_BYTES,
						SESSION_HISTORY_PAGE_BYTES,
						SESSION_HISTORY_PAGE_BYTES,
						...generation.params,
						sessionId,
						SESSION_HISTORY_PAGE_BYTES,
						...(referencePrefix === undefined ? [] : [SESSION_HISTORY_PAGE_BYTES, prefixLength, prefixLength]),
						SESSION_ENTRY_CHUNK_BYTES,
						sessionId,
						startSeq,
						...selectParams,
						SESSION_ENTRY_CHUNK_BYTES,
						sessionId,
					);
		const first = rows[0];
		if (first === undefined || Number(first.seq) !== 0) throw new SessionNotFoundError(sessionId);
		assertStorageSchemaVersion(
			"sessions",
			first.schema_version,
			SESSION_SCHEMA_VERSION,
			SESSION_SCHEMA_VERSION_UNCHUNKED,
		);
		this.noteSchemaVersion(first.schema_version);
		this.noteForked(undefined, sessionId, first.forked);
		if (this.sharedHistorySeen !== shared || (plain && Number(first.forked) === 1))
			return SqlSessionStore.prototype.readScanPage.call(this, sessionId, startSeq, endSeq, epoch, limit, options);
		const lastSeq = Number(first.last_seq);
		this.noteGeneration(sessionId, first.revision!, lastSeq, first.epoch!);
		if (epoch !== undefined && first.epoch !== epoch) throw new SessionConflictError(sessionId, endSeq, lastSeq);
		const read = {
			header: JSON.parse(first.entry_json!) as SessionRecordHeader,
			epoch: first.epoch!,
			lastSeq,
		};
		const page = rows.slice(1);
		for (const row of page)
			if (row.bytes === null)
				throw new StorageUnavailableError(
					this.descriptor,
					new Error(`Missing final chunk of session entry ${row.seq}`),
				);
		const top = page.at(-1);
		if (top === undefined) return { ...read, throughSeq: scanEnd, items: [] };
		// The page accounts for the range through its last entry, or through the end when every entry it sized fit.
		const throughSeq =
			first.sized !== undefined && Number(first.sized) < count && Number(first.sized_last) <= Number(top.seq)
				? scanEnd
				: Number(top.seq);
		const prefixes = new Map<number, Uint8Array>();
		const reference = (row: Row): SessionHistoryItem => {
			if (row.prefix) prefixes.set(Number(row.seq), row.prefix);
			return { kind: "oversized", sessionId, epoch: read.epoch, seq: Number(row.seq), bytes: Number(row.bytes) };
		};
		const oversized = (row: Row) => Number(row.bytes) > SESSION_HISTORY_PAGE_BYTES;
		const run = page.filter((row) => !oversized(row));
		const references = page.filter(oversized).map(reference);
		const withPrefixes = { ...read, throughSeq, ...(prefixes.size ? { prefixes } : {}) };
		if (!run.length) return { ...withPrefixes, items: references };
		// Only an entry larger than a stored chunk is chunked, and so larger than a page; one that is not is read with its
		// chunks in a snapshot of its own all the same.
		if (run.some((row) => Number(row.chunks) > 0)) {
			const range = await this.readRange(sessionId, Number(run[0]!.seq), Number(run.at(-1)!.seq), read.epoch);
			const seqs = new Set(run.map((row) => Number(row.seq)));
			return {
				...withPrefixes,
				lastSeq: range.lastSeq,
				items: [
					...range.entries
						.map((entry, i) => ({ seq: range.seqs![i]!, entry }))
						.filter((item) => seqs.has(item.seq)),
					...references,
				],
			};
		}
		return {
			...withPrefixes,
			items: [
				...run.map((row) => ({ seq: Number(row.seq), entry: JSON.parse(row.entry_json!) as SessionEntry })),
				...references,
			],
		};
	}

	/**
	 * A condition on an entries row that holds for every entry `select` selects (and more): an entry larger than a page;
	 * on SQLite, a message whose stored type and role say it is a tool result, or an assistant message with a
	 * tool call named other than `exceptCalls`, and any row that is not valid JSON; on Postgres, which would parse each
	 * row's JSON to read those, any row whose JSON holds a tool call block's `"toolCall"` or a result's `"toolResult"`,
	 * which `JSON.stringify`, the only writer of a row, always writes as such (it never escapes a letter).
	 */
	private selected(row: string, select: SessionToolUseSelection): string {
		const json = `${row}.entry_json`;
		if (this.dialect.name !== "sqlite")
			return `(${row}.chunks > 0 OR ${this.dialect.contains(json, `'"toolCall"'`)} OR ${this.dialect.contains(json, `'"toolResult"'`)})`;
		const named = select.exceptCalls.length
			? `json_type(b.value, '$.name') IS NOT 'text' OR json_extract(b.value, '$.name') NOT IN (${select.exceptCalls.map(() => "?").join(", ")})`
			: "1";
		return `(${row}.chunks > 0 OR NOT json_valid(${json}) OR json_extract(${json}, '$.type') = 'message' AND (
			json_extract(${json}, '$.message.role') = 'toolResult'
			OR json_extract(${json}, '$.message.role') = 'assistant' AND EXISTS (
				SELECT 1 FROM json_each(${json}, '$.message.content') b
				WHERE b.type = 'object' AND json_extract(b.value, '$.type') = 'toolCall' AND (${named})
			)
		))`;
	}

	private selectedParams(select: SessionToolUseSelection): readonly SqliteValue[] {
		return this.dialect.name === "sqlite" ? select.exceptCalls : [];
	}

	/**
	 * One statement, so one snapshot without a transaction: the session row's generation, watermark and schema version
	 * with the bytes, from the entry's own JSON or from the one stored chunk that holds `offset`.
	 */
	async readEntryChunk(
		reference: OversizedSessionEntry,
		offset: number,
		bytes = SESSION_HISTORY_CHUNK_BYTES,
	): Promise<Uint8Array> {
		this.assertOpen();
		const { sessionId, epoch, seq } = reference;
		const length = Math.min(Math.max(1, Math.trunc(bytes) || 1), SESSION_HISTORY_PAGE_BYTES);
		const generation = this.generation(sessionId);
		const json = this.dialect.name === "sqlite" ? "CAST(e.entry_json AS BLOB)" : "convert_to(e.entry_json, 'UTF8')";
		// The entry through the session's view (#6560), with the schema in the same statement: one read without shared
		// history that finds it turned on is read again.
		// A session this store last found without segments is read from its tables, which the same row confirms (#6560).
		const shared = this.sharedHistorySeen;
		const plain = shared && this.forkedSessions.get(sessionId) === false;
		const view = this.entriesView(
			{ segments: shared && !plain ? this.forkTables.forkSegments : undefined, dialect: this.dialect },
			sessionId,
			seq - 1,
			seq,
		);
		const row = await this.database.get<
			SqliteRow & {
				forked?: number;
				last_seq: number;
				revision: string;
				epoch: string;
				schema_version: number | null;
				chunks: number | null;
				data: Uint8Array | null;
			}
		>(
			withForkViews(
				[view],
				`SELECT s.last_seq, s.revision, ${generation.sql} AS epoch,
				(SELECT schema_version FROM ${this.tables.meta} LIMIT 1) AS schema_version, e.chunks,
				CASE WHEN e.chunks > 0
					THEN (SELECT substr(c.data, CAST(? AS INTEGER), CAST(? AS INTEGER)) FROM ${this.tables.entryChunks} c WHERE c.session_id = e.src_id AND c.seq = e.src_seq AND c.idx = ?)
					ELSE substr(${json}, CAST(? AS INTEGER), CAST(? AS INTEGER)) END AS data${this.outsideForkedColumn("s.id")}
			FROM ${this.tables.sessions} s LEFT JOIN ${view.name} e ON e.session_id = s.id
			WHERE s.id = ?`,
			),
			...view.params,
			...generation.params,
			(offset % SESSION_ENTRY_CHUNK_BYTES) + 1,
			length,
			Math.floor(offset / SESSION_ENTRY_CHUNK_BYTES),
			offset + 1,
			length,
			sessionId,
		);
		if (!row) throw new SessionNotFoundError(sessionId);
		assertStorageSchemaVersion(
			"sessions",
			row.schema_version,
			SESSION_SCHEMA_VERSION,
			SESSION_SCHEMA_VERSION_UNCHUNKED,
		);
		this.noteSchemaVersion(row.schema_version);
		this.noteForked(undefined, sessionId, row.forked);
		if (this.sharedHistorySeen !== shared || (plain && Number(row.forked) === 1))
			return SqlSessionStore.prototype.readEntryChunk.call(this, reference, offset, bytes);
		this.noteGeneration(sessionId, row.revision, Number(row.last_seq), row.epoch);
		if (row.epoch !== epoch) throw new SessionConflictError(sessionId, seq, Number(row.last_seq));
		if (row.chunks === null)
			throw new StorageUnavailableError(this.descriptor, new Error(`Missing session entry ${seq}`));
		if (row.data === null)
			throw new StorageUnavailableError(this.descriptor, new Error(`Missing chunk of session entry ${seq}`));
		return row.data;
	}

	async findEntrySeq(sessionId: string, entryId: string): Promise<number | undefined> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		validateSessionText("entry.id", entryId);
		for (let attempt = 0; attempt < 2; attempt++) {
			const guessedShared = this.sharedHistorySeen;
			const guessedPlain = attempt === 0 && guessedShared && this.forkedSessions.get(sessionId) === false;
			const viewTables: ForkViewTables = {
				segments: guessedShared && !guessedPlain ? this.forkTables.forkSegments : undefined,
				dialect: this.dialect,
			};
			const forked = this.forkedColumn(guessedShared ? this.forkTables.forkSegments : undefined, "s.id");
			const lookup = this.entrySeqStatement(viewTables, sessionId, entryId, { requireSession: true, forked });
			const { actualShared, row } = await this.readChecked(lookup, async (tx) => {
				const shared = await this.sharedHistoryForks(tx);
				const found = await tx.get<SqliteRow & { present: number; seq: number | null; forked?: number }>(
					lookup.sql,
					...lookup.params,
				);
				return { actualShared: shared, row: found };
			});
			if (!row) throw new SessionNotFoundError(sessionId);
			this.noteForked(undefined, sessionId, row.forked);
			if (actualShared !== guessedShared) continue;
			if (guessedPlain && Number(row.forked) === 1) continue;
			return row.seq == null ? undefined : Number(row.seq);
		}
		throw new SessionNotFoundError(sessionId);
	}

	/**
	 * Earlier entries that may save the same task reference as each candidate (#5593), in one statement on the session
	 * links' entry-ID index: the statement reads each candidate's ID at its sequence itself, so no entry ID is bound or
	 * returned, and no entry body is read. `undefined` while that index is still being built.
	 */
	async findTaskReferenceDuplicateCandidates(
		sessionId: string,
		query: SessionTaskReferenceDuplicateQuery,
	): Promise<SessionTaskReferenceDuplicatePage | undefined> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		const { candidates, afterSeq, limit } = taskReferenceDuplicateQuery(query);
		return this.readTransaction(sessionId, async (tx) => {
			// A fork that shares its parent's history finds the links it inherits through its view (#6560); any other
			// session, which the head read tells apart, reads its own links by key.
			const tables = await this.viewTables(tx, sessionId);
			const head = await this.historyHead(tx, sessionId, true);
			if (head.epoch !== query.epoch || head.lastSeq < query.throughSeq)
				throw new SessionConflictError(sessionId, query.throughSeq, head.lastSeq);
			if (candidates.length === 0) return { seqs: [] };
			const t = sessionLinkTables(this.prefix);
			const view = !head.forked
				? undefined
				: forkView(tables, {
						name: "links_view",
						table: t.sessionLinks,
						columns: ["entry_id"],
						sessionId,
						after: 0,
						through: query.throughSeq,
					});
			const links = view === undefined ? t.sessionLinks : "links_view";
			/**
			 * For each candidate `c`, the links row `s` at its sequence and then, with `earlier`, the rows `e` before it
			 * under an ID, each found through an index, never by walking the session. Postgres plans a lateral subquery
			 * behind `OFFSET 0` once per row before it; SQLite keeps a `CROSS JOIN`'s order. `+e.seq` keeps either from
			 * reading the session's rows by sequence instead of by ID.
			 */
			const rowsOf = (earlier?: string) => {
				const keys: [alias: string, column: string, key: string][] = [
					["s", "entry_id", "s.session_id = ? AND s.seq = c.seq"],
				];
				if (earlier !== undefined)
					keys.push([
						"e",
						"seq",
						`e.session_id = ? AND e.entry_id = ${earlier} AND +e.seq < c.seq AND +e.seq > ?`,
					]);
				if (this.dialect.name !== "postgres")
					return `c ${keys.map(([alias]) => `CROSS JOIN ${links} ${alias}`).join(" ")} WHERE ${keys.map(([, , key]) => key).join(" AND ")}`;
				return `c ${keys.map(([alias, column, key]) => `CROSS JOIN LATERAL (SELECT ${alias}.${column} FROM ${links} ${alias} WHERE ${key} OFFSET 0) ${alias}`).join(" ")}`;
			};
			// The other ID that names the same reference: `<id>:<block>` for a block, the rest of a `<root>:<digits>` ID.
			const other = `CASE WHEN c.idx >= 0 THEN s.entry_id || ':' || CAST(c.idx AS TEXT)
				WHEN c.suffix > 0 AND c.suffix <= length(s.entry_id) AND substr(s.entry_id, length(s.entry_id) - c.suffix + 1, 1) = ':'
				THEN substr(s.entry_id, 1, length(s.entry_id) - c.suffix) END`;
			const values = candidates.map(
				() => `(CAST(? AS ${this.dialect.types.int}), CAST(? AS INTEGER), CAST(? AS INTEGER))`,
			);
			const rows = await tx.all<SqliteRow & { kind: number; seq: number | null }>(
				withForkViews(
					view === undefined ? [] : [view],
					`WITH c(seq, idx, suffix) AS (VALUES ${values.join(", ")}),
				hits AS (SELECT e.seq AS seq FROM ${rowsOf("s.entry_id")} UNION SELECT e.seq FROM ${rowsOf(other)})
				SELECT 0 AS kind, (SELECT CASE WHEN backfilled_through >= watermark THEN 1 ELSE 0 END FROM ${t.sources} WHERE source = 'session-entries') AS seq
				UNION ALL SELECT 1, count(*) FROM ${rowsOf()}
				UNION ALL SELECT 2, page.seq FROM (SELECT seq FROM hits ORDER BY seq LIMIT ?) page`,
				),
				...(view?.params ?? []),
				...candidates.flat(),
				...[sessionId, sessionId, afterSeq, sessionId, sessionId, afterSeq, sessionId, limit + 1],
			);
			let indexed = false;
			let found = 0;
			const seqs: number[] = [];
			for (const row of rows) {
				if (Number(row.kind) === 0) indexed = Number(row.seq) === 1;
				else if (Number(row.kind) === 1) found = Number(row.seq);
				else seqs.push(Number(row.seq));
			}
			if (!indexed) return undefined;
			// Every candidate's row is in the epoch the caller read; one that is not is no longer the history it read.
			if (found !== candidates.length) throw new SessionConflictError(sessionId, query.throughSeq, head.lastSeq);
			seqs.sort((a, b) => a - b);
			return seqs.length > limit ? { seqs: seqs.slice(0, limit), nextAfterSeq: seqs[limit - 1]! } : { seqs };
		});
	}
	async readForkWindow(
		sessionId: string,
		entryId: string,
		options?: { readonly archivedReceipts: true; readonly omitUncopiedRecords?: true },
	) {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		const { indexedForkWindow, forkMetadata, byteMetadata, locateFork } = await import("./fork-window.js");
		const snapshots = sessionLinkTables(this.prefix);
		const headStatement = (sharedSegments: string | undefined, leafTables: ForkViewTables): SqliteStatement => {
			const leafViews = [snapshots.sessionLinks, this.tables.entries].map((table, index) =>
				forkView(leafTables, {
					name: `leaf_${index}`,
					table,
					columns: ["entry_id"],
					sessionId,
					after: 0,
					through: FORK_VIEW_END,
					match: { column: "entry_id", value: entryId },
				}),
			);
			return {
				sql: withForkViews(
					leafViews,
					`SELECT header_json,last_seq,summary_state,revision${this.resumeIndexColumn ? ",resume_index" : ""},CASE WHEN EXISTS (SELECT 1 FROM ${snapshots.sources} WHERE source='session-entries' AND backfilled_through>=watermark) THEN (SELECT max(seq) FROM leaf_0) ELSE (SELECT max(seq) FROM leaf_1) END AS leaf_seq${this.forkedColumn(sharedSegments, "s.id")} FROM ${this.tables.sessions} s WHERE s.id=?`,
				),
				params: [...forkViewParams(leafViews), sessionId],
			};
		};
		let guessedSharedSegments: string | undefined;
		let guessedPlain = false;
		return this.readTransaction(
			sessionId,
			async (tx) => {
				// Check the index in the same snapshot as the entries. A peer can legitimately invalidate or
				// remove it when appending to a side branch; that must not make a committed fork point disappear.
				// The fork point through the session's view (#6560), from the links or the entries; read directly when this
				// store last found the session without segments, which the same row then confirms, or read again.
				const shared = await this.viewTables(tx);
				const headRead = (leafTables: ForkViewTables) => {
					const statement = headStatement(shared.segments, leafTables);
					return tx.get<ResumeRow & { leaf_seq: number | null; forked?: number }>(
						statement.sql,
						...statement.params,
					);
				};
				const guessPlain =
					shared.segments !== undefined &&
					(shared.segments === guessedSharedSegments
						? guessedPlain
						: this.forkedSessions.get(sessionId) === false);
				let row = await headRead(guessPlain ? { ...shared, segments: undefined } : shared);
				if (row && guessPlain && Number(row.forked) === 1) row = await headRead(shared);
				if (row) this.noteForked(tx, sessionId, row.forked);
				const tables = await this.viewTables(tx, sessionId);
				if (!row) throw new SessionNotFoundError(sessionId);
				const header = JSON.parse(row.header_json) as SessionRecordHeader;
				const state = JSON.parse(row.summary_state) as StoredSummaryState;
				// The session's generation in this snapshot, in which the entries read are noted for a fork to share (#6560).
				const generation = state.epoch ?? row.revision;
				const count = Number(row.last_seq);
				const ready = await this.currentResumeIndex(tx, sessionId, row, state);
				const leaf = Number(row.leaf_seq);
				if (!leaf) return undefined;
				const metadata = async (seqs: readonly number[]) => {
					const result: import("./fork-window.js").ForkMetadata[] = [];
					if (!seqs.length) return result;
					const raw =
						this.dialect.name === "sqlite" ? "CAST(entry_json AS BLOB)" : "convert_to(entry_json,'UTF8')";
					const size = this.dialect.textByteLength("entry_json");
					const view = this.entriesView(tables, sessionId, Math.min(...seqs) - 1, Math.max(...seqs));
					const rows = await tx.all<
						SqliteRow & { seq: number; chunks: number; bytes: number; body: string | null }
					>(
						withForkViews(
							[view],
							`SELECT seq,chunks,${size} AS bytes,CASE WHEN chunks=0 AND ${size}<=512 THEN entry_json END AS body FROM ${view.name} WHERE session_id=? AND ${inJsonList(this.dialect, "seq", true)} ORDER BY seq`,
						),
						...view.params,
						sessionId,
						JSON.stringify(seqs),
					);
					for (const row of rows) {
						const seq = Number(row.seq);
						if (row.body !== null) result.push(forkMetadata(seq, JSON.parse(row.body) as SessionEntry));
						else if (Number(row.chunks) > 0) {
							const { projectForkMetadata } = await import("./chunked-resume-projection.js");
							result.push(
								await projectForkMetadata(
									seq,
									this.forkEntryChunks(tx, tables, sessionId, seq, Number(row.chunks)),
								),
							);
						} else
							result.push(
								await byteMetadata(seq, Number(row.bytes), async (offset, n) => {
									const one = this.entriesView(tables, sessionId, seq - 1, seq);
									const piece = await tx.get<SqliteRow & { part: Uint8Array }>(
										withForkViews([one], `SELECT substr(${raw},?,?) AS part FROM ${one.name}`),
										...one.params,
										offset + 1,
										n,
									);
									if (!piece)
										throw new StorageError(`Session ${sessionId} entry ${seq} disappeared during its fork`);
									return piece.part;
								}),
							);
					}
					return result;
				};
				const j = (field: string) => this.dialect.jsonText("entry_json", field);
				const dialect = this.dialect;
				// A shared history is scanned a window of seqs at a time, so each source's index reads only those (#6560).
				const scanWindow = (from: number, through: number) => {
					const end = tables.segments === undefined ? through : Math.min(through, from - 1 + SCAN_SELECT_WINDOW);
					return { end, view: this.entriesView(tables, sessionId, from - 1, end) };
				};
				const selected = ready
					? { index: ready, leaf, extras: undefined }
					: await locateFork(
							{
								...foldSessionResume(undefined, []),
								seq: count,
								epoch: generation,
								needsBranchRebuild: true,
							},
							entryId,
							async (seqs) => {
								// Chunked rows store their ID, parent and type inline. A chunked compaction or custom record needs the
								// bounded projection; a chunked message needs only its role, to tell a system message apart; other
								// rows need only their links for this walk.
								const pg = this.dialect.name === "postgres";
								const key = (...path: string[]) =>
									pg
										? this.dialect.jsonAt({ column: "entry_json", element: "parsed" }, ...path)
										: this.dialect.jsonText("entry_json", ...path);
								// Parse once per row on PostgreSQL, and transfer short tuples rather than repeating field names.
								const projection = this.dialect.jsonArray([
									"entry_id",
									key("parentId"),
									key("type"),
									key("customType"),
									key("firstKeptEntryId"),
									key("coveredThroughEntryId"),
									key("details", "strategy"),
									`CASE WHEN ${key("customType")} IN ('task-completion-intent','task-completion-ack') AND ${this.dialect.jsonAtIsText(pg ? { column: "entry_json", element: "parsed" } : { column: "entry_json" }, "data", "completionId")} THEN ${key("data", "completionId")} END`,
									key("message", "role"),
									`CASE WHEN ${key("customType")} = 'atomic.tool-output' AND ${this.dialect.jsonAtIsText(pg ? { column: "entry_json", element: "parsed" } : { column: "entry_json" }, "data", "hash")} THEN ${key("data", "hash")} END`,
								]);
								const view = this.entriesView(tables, sessionId, seqs[0]! - 1, seqs.at(-1)!);
								const links = await tx.all<SqliteRow & { seq: number; chunks: number; link: string | null }>(
									withForkViews(
										[view],
										`WITH projected AS MATERIALIZED (SELECT seq,chunks,CAST(${projection} AS TEXT) AS link FROM ${view.name} ${pg ? `CROSS JOIN LATERAL (SELECT ${postgresJsonb("entry_json")} AS value OFFSET 0) AS parsed` : ""} WHERE session_id=? AND seq BETWEEN ? AND ?) SELECT seq,chunks,CASE WHEN ${this.dialect.textByteLength("link")}<=512 THEN link END AS link FROM projected ORDER BY seq`,
									),
									...view.params,
									sessionId,
									seqs[0]!,
									seqs.at(-1)!,
								);
								const parsed = links.map((r) => ({
									seq: Number(r.seq),
									chunked: Number(r.chunks) > 0,
									link:
										r.link === null
											? undefined
											: (JSON.parse(r.link) as [
													string,
													string | null,
													string,
													string | null,
													string | null,
													string | null,
													string | null,
													string | null,
													string | null,
													string | null,
												]),
								}));
								// Read a chunked message's role from the start of its first chunk, not from its whole payload. When
								// that prefix ends before the role, the bounded projection reads the message instead.
								const roles = new Map<number, string | undefined>();
								const chunkedMessages = parsed
									.filter((r) => r.chunked && r.link?.[2] === "message")
									.map((r) => r.seq);
								if (chunkedMessages.length) {
									const { messageRoleIn } = await import("./chunked-resume-projection.js");
									for (let i = 0; i < chunkedMessages.length; i += SEQ_BATCH) {
										const batch = chunkedMessages.slice(i, i + SEQ_BATCH);
										const view = this.entriesView(
											tables,
											sessionId,
											Math.min(...batch) - 1,
											Math.max(...batch),
										);
										const prefixes = await tx.all<SqliteRow & { seq: number; prefix: Uint8Array }>(
											withForkViews(
												[view],
												`SELECT v.seq,substr(c.data,1,${FORK_ROLE_PREFIX_BYTES}) AS prefix FROM ${view.name} v JOIN ${this.tables.entryChunks} c ON c.session_id=v.src_id AND c.seq=v.src_seq AND c.idx=0 WHERE ${inJsonList(this.dialect, "v.seq", true)}`,
											),
											...view.params,
											JSON.stringify(batch),
										);
										for (const row of prefixes) roles.set(Number(row.seq), messageRoleIn(row.prefix));
									}
								}
								const page: import("./fork-window.js").ForkMetadata[] = [];
								for (const { seq, chunked, link } of parsed) {
									const role = chunked ? roles.get(seq) : link?.[8];
									if (
										!link ||
										(chunked &&
											(link[2] === "custom" ||
												link[2] === "compaction" ||
												(link[2] === "message" && role === undefined)))
									)
										page.push(...(await metadata([seq])));
									else {
										const [id, parentId, type, customType, first, covered, strategy, completionId, , hash] =
											link;
										page.push({
											seq,
											id,
											parentId,
											type,
											customType: customType ?? undefined,
											hash: hash ?? undefined,
											completionId: completionId ?? undefined,
											...(type === "message" && role === "system" ? { system: true } : {}),
											...(type === "compaction" && strategy === "verbatim-lines"
												? { boundary: { first, covered: covered ?? undefined } }
												: {}),
										});
									}
								}
								return page;
							},
							(id, through) => this.seqOfEntry(tx, tables, sessionId, id, through),
							true,
							SESSION_READ_FETCH.max,
						);
				const labelBody = `CASE WHEN chunks=0 AND ${this.dialect.textByteLength("entry_json")}<=512 THEN entry_json END`;
				return indexedForkWindow(
					header,
					selected.index,
					selected.leaf,
					(lo, hi, omitted) =>
						this.readRows(
							tx,
							sessionId,
							{ from: lo, through: hi },
							undefined,
							generation,
							undefined,
							omitted && options?.omitUncopiedRecords
								? { types: FORK_UNCOPIED_RECORD_TYPES, omitted }
								: undefined,
						),
					(seqs) => this.readSeqs(tx, sessionId, seqs, generation),
					metadata,
					async function* (ranges, kinds, types = []) {
						const filters: string[] = [];
						if (types.length) filters.push(inJsonList(dialect, j("type")));
						if (kinds.length)
							filters.push(`(${j("type")}='custom' AND (chunks>0 OR ${inJsonList(dialect, j("customType"))}))`);
						for (const [lo, hi] of ranges)
							for (let seq = lo; seq <= hi; ) {
								const labels = types.length === 1 && types[0] === "label";
								const limit = labels ? SESSION_READ_FETCH.first : SESSION_READ_FETCH.max;
								const { end, view } = scanWindow(seq, hi);
								const rows = await tx.all<SqliteRow & { seq: number; kind: string; body?: string | null }>(
									withForkViews(
										[view],
										`SELECT seq,${j("type")} AS kind${labels ? `,${labelBody} AS body` : ""} FROM ${view.name} WHERE session_id=? AND seq BETWEEN ? AND ? AND (${filters.join(" OR ")}) ORDER BY seq LIMIT ${limit}`,
									),
									...view.params,
									sessionId,
									seq,
									end,
									...(types.length ? [JSON.stringify(types)] : []),
									...(kinds.length ? [JSON.stringify(kinds)] : []),
								);
								const deferred = rows
									.filter((r) => r.kind === "custom" || (r.kind === "label" && !r.body))
									.map((r) => Number(r.seq));
								const projected = new Map<number, import("./fork-window.js").ForkMetadata>();
								for (let i = 0; i < deferred.length; i += SEQ_BATCH)
									for (const m of await metadata(deferred.slice(i, i + SEQ_BATCH))) projected.set(m.seq, m);
								for (const row of rows)
									yield projected.get(Number(row.seq)) ??
										(row.body
											? forkMetadata(Number(row.seq), JSON.parse(row.body) as SessionEntry)
											: { type: row.kind, seq: Number(row.seq) });
								if (rows.length < limit) {
									if (end >= hi) break;
									seq = end + 1;
								} else seq = Number(rows.at(-1)!.seq) + 1;
							}
					},
					{ ...selected.extras, ...options },
				);
			},
			() => {
				guessedSharedSegments = this.sharedHistorySeen ? this.forkTables.forkSegments : undefined;
				guessedPlain = guessedSharedSegments !== undefined && this.forkedSessions.get(sessionId) === false;
				const guessedLeafTables: ForkViewTables = {
					segments: guessedPlain ? undefined : guessedSharedSegments,
					dialect: this.dialect,
				};
				return [headStatement(guessedSharedSegments, guessedLeafTables)];
			},
		);
	}

	private async *forkEntryChunks(tx: SqliteExecutor, tables: ForkViewTables, id: string, seq: number, count: number) {
		for (let i = 0; i < count; i++) {
			const read = this.entryChunkRead(tables, id, seq, i);
			const row = await tx.get<SqliteRow & { data: Uint8Array }>(read.sql, ...read.params);
			if (!row) throw new StorageError(`Session ${id} entry ${seq} is missing chunk ${i} of ${count}`);
			yield row.data;
		}
	}

	async readChildCatalogCut(sessionId: string) {
		this.assertOpen();
		return childCatalogCut((await this.prepareResume(sessionId)).index);
	}
	readResumeAt(
		sessionId: string,
		leafId: string,
		throughSeq: number,
		options?: { deferChildRecords: true },
	): Promise<SessionResume> {
		return this.resumeWindow(sessionId, leafId, throughSeq, options);
	}
	readResume(sessionId: string, leafId?: string, options?: { deferChildRecords: true }): Promise<SessionResume> {
		// Opening a session to resume, continue or fork it: what keeps the search index current indexes it soon.
		this.searchIndex?.noteOpened(sessionId);
		return this.resumeWindow(sessionId, leafId, undefined, options);
	}
	private async resumeWindow(
		sessionId: string,
		leafId?: string,
		throughSeq?: number,
		options?: { deferChildRecords: true },
	): Promise<SessionResume> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		if (leafId !== undefined) validateSessionText("entry.id", leafId);
		const current = leafId === undefined && throughSeq === undefined;
		return this.withResumeIndex(
			sessionId,
			async (tx, { header, index, row }) => {
				const resume = await this.resumeIn(tx, sessionId, header, index, options);
				if (current && this.sharedHistorySeen) this.lastForkCut = { sessionId, state: row.summary_state, index };
				return resume;
			},
			current ? undefined : { leafId, throughSeq },
		);
	}

	/** The resume of `index`, the session's index as of the snapshot of `tx`, with `header`. */
	private async resumeIn(
		tx: SqliteExecutor,
		sessionId: string,
		header: SessionRecordHeader,
		index: SessionResumeIndex,
		options?: { deferChildRecords: true },
	): Promise<SessionResume> {
		const { leafSeq } = index;
		const plan = sessionResumePlan(index, index.leafSeq, options?.deferChildRecords);
		if (hasHistoryLoadObserver())
			announceHistoryLoad(plan.state.length + plan.branch.reduce((sum, [a, b]) => sum + b - a + 1, 0));
		// The branch's ranges, the state and the leaf depend on the index alone: a pipelined connection sends them at once,
		// one round trip for all, and each range keeps its place in the branch (#6560).
		const [ranges, state, leaf] = await Promise.all([
			Promise.all(
				plan.branch.map(([start, end]) =>
					this.readRows(tx, sessionId, { from: start, through: end }, undefined, index.epoch),
				),
			),
			this.readSeqs(tx, sessionId, plan.state, index.epoch),
			leafSeq <= 0 ? undefined : this.entryIdAt(tx, sessionId, leafSeq),
		]);
		const branch: SessionStoredEntry[] = ranges.flat();
		const resume = sessionResumeFrom(index, header, branch, state, leaf?.entry_id ?? null, plan.children);
		if (resume.compaction)
			await readEarlierCompletionIntents(
				index,
				resume,
				(seqs) => this.readSeqs(tx, sessionId, seqs),
				this.completionRecords(tx, sessionId),
			);
		return resume;
	}

	/**
	 * The task completion records of session `sessionId` in transaction `tx`, through its view (#6560), found by their
	 * custom type without reading other entries' payloads; a chunked custom entry is read whole (#7133).
	 */
	private completionRecords(tx: SqliteExecutor, sessionId: string): ReadCompletionRecords {
		const store = this;
		const { dialect } = this;
		const customType = dialect.jsonText("entry_json", "customType");
		const completionId = `CASE WHEN ${dialect.jsonAtIsText({ column: "entry_json" }, "data", "completionId")} THEN ${dialect.jsonText("entry_json", "data", "completionId")} END`;
		const kinds = JSON.stringify(["task-completion-intent", "task-completion-ack"]);
		return async function* (before: number): AsyncGenerator<SessionCompletionRecord> {
			const tables = await store.viewTables(tx, sessionId);
			for (let after = 0; after < before - 1; ) {
				const through =
					tables.segments === undefined ? before - 1 : Math.min(before - 1, after + SCAN_SELECT_WINDOW);
				const view = store.entriesView(tables, sessionId, after, through);
				const rows = await tx.all<
					SqliteRow & { seq: number; chunks: number; kind: string | null; completion_id: string | null }
				>(
					withForkViews(
						[view],
						`SELECT seq,chunks,${customType} AS kind,${completionId} AS completion_id FROM ${view.name}
						WHERE session_id=? AND seq > ? AND seq <= ? AND ${dialect.jsonText("entry_json", "type")}='custom'
						AND (chunks>0 OR ${inJsonList(dialect, customType)}) ORDER BY seq LIMIT ${SESSION_READ_FETCH.max}`,
					),
					...view.params,
					sessionId,
					after,
					through,
					kinds,
				);
				const chunked = rows.filter((row) => Number(row.chunks) > 0).map((row) => Number(row.seq));
				const whole = new Map(
					(chunked.length ? await store.readSeqs(tx, sessionId, chunked) : []).map((row) => [row.seq, row.entry]),
				);
				for (const row of rows) {
					const seq = Number(row.seq);
					const entry = whole.get(seq);
					const record: SessionCompletionRecord | undefined = entry
						? completionRecordOf(entry, seq)
						: row.completion_id !== null &&
								(row.kind === "task-completion-intent" || row.kind === "task-completion-ack")
							? {
									seq,
									kind: row.kind === "task-completion-intent" ? "intent" : "ack",
									completionId: row.completion_id,
								}
							: undefined;
					if (record) yield record;
				}
				after = rows.length < SESSION_READ_FETCH.max ? through : Number(rows.at(-1)!.seq);
			}
		};
	}

	async findLatestCompaction(sessionId: string, leafId?: string): Promise<SessionCompactionPoint | undefined> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		if (leafId !== undefined) validateSessionText("entry.id", leafId);
		return this.withResumeIndex(sessionId, async (tx, source) => {
			const { index } = source;
			const leafSeq =
				leafId === undefined
					? index.leafSeq
					: ((await this.seqOfEntry(tx, await this.viewTables(tx, sessionId), sessionId, leafId)) ?? -1);
			const found = latestCompactionOf(index, leafSeq);
			if (found === undefined) return undefined;
			// Neither depends on the other: a pipelined connection sends both at once (#6560).
			const [[boundary], leaf] = await Promise.all([
				this.readSeqs(tx, sessionId, [found.seq]),
				this.entryIdAt(tx, sessionId, leafSeq),
			]);
			if (boundary === undefined || leaf === undefined) return undefined;
			return {
				...found,
				entry: boundary.entry as SessionCompactionPoint["entry"],
				leafId: leaf.entry_id,
				lastSeq: index.seq,
			};
		});
	}

	/** The ID of the entry at view seq `seq` of session `sessionId`, read in transaction `tx` (#6560). */
	private async entryIdAt(
		tx: SqliteExecutor,
		sessionId: string,
		seq: number,
	): Promise<{ readonly entry_id: string } | undefined> {
		const view = this.entriesView(await this.viewTables(tx, sessionId), sessionId, seq - 1, seq);
		return tx.get<SqliteRow & { entry_id: string }>(
			withForkViews([view], `SELECT entry_id FROM ${view.name}`),
			...view.params,
		);
	}

	/** The JSON of a long entry, from its chunks, one statement each. */
	private async readEntryChunks(
		tx: SqliteExecutor,
		tables: ForkViewTables,
		sessionId: string,
		seq: number,
		count: number,
	): Promise<string> {
		return Buffer.concat(await this.readRawEntryChunks(tx, tables, sessionId, seq, count)).toString("utf8");
	}

	/**
	 * The read of chunk `index` of the entry at view seq `seq` of session `sessionId` (#6560), found through the view in
	 * the statement itself, on the condition `condition` with `params` when given.
	 */
	private entryChunkRead(
		tables: ForkViewTables,
		sessionId: string,
		seq: number,
		index: number,
		condition?: { readonly sql: string; readonly params: readonly SqliteValue[] },
	): SqliteStatement {
		const view = this.entriesView(tables, sessionId, seq - 1, seq);
		return {
			sql: withForkViews(
				[view],
				`SELECT c.data FROM ${view.name} v JOIN ${this.tables.entryChunks} c
					ON c.session_id = v.src_id AND c.seq = v.src_seq AND c.idx = ?${condition === undefined ? "" : ` WHERE ${condition.sql}`}`,
			),
			params: [...view.params, index, ...(condition?.params ?? [])],
		};
	}

	/**
	 * The chunks of the entry at view seq `seq`: in transaction `tx` with `tables`, or, with `tables` undefined, each
	 * read outside a transaction through `outsideTransaction`.
	 */
	private async readRawEntryChunks(
		tx: SqliteExecutor,
		tables: ForkViewTables | undefined,
		sessionId: string,
		seq: number,
		count: number,
		signal?: AbortSignal,
	): Promise<Uint8Array[]> {
		const chunks: Uint8Array[] = [];
		for (let index = 0; index < count; index++) {
			signal?.throwIfAborted();
			const read = (viewTables: ForkViewTables) => {
				const statement = this.entryChunkRead(viewTables, sessionId, seq, index);
				return tx.get<SqliteRow & { data: Uint8Array }>(statement.sql, ...statement.params);
			};
			const chunk =
				tables === undefined ? await this.outsideTransaction(read, (row) => row !== undefined) : await read(tables);
			if (chunk === undefined) {
				throw new StorageError(`Session ${sessionId} entry ${seq} is missing chunk ${index} of ${count}`);
			}
			chunks.push(chunk.data);
			if (signal !== undefined && index + 1 < count) await yieldTurn();
		}
		return chunks;
	}

	private async *entryChunks(
		sessionId: string,
		seq: number,
		count: number,
		revision: string,
	): AsyncGenerator<Uint8Array> {
		for (let index = 0; index < count; index++) {
			const chunk = await this.outsideTransaction(
				(tables) => {
					const statement = this.entryChunkRead(tables, sessionId, seq, index, {
						sql: `EXISTS (SELECT 1 FROM ${this.tables.sessions} WHERE id = ? AND revision = ?)`,
						params: [sessionId, revision],
					});
					return this.database.get<SqliteRow & { data: Uint8Array }>(statement.sql, ...statement.params);
				},
				(row) => row !== undefined,
			);
			if (chunk === undefined) {
				throw new StorageError(`Session ${sessionId} entry ${seq} is missing chunk ${index} of ${count}`);
			}
			yield chunk.data;
			if (index + 1 < count) await yieldTurn();
		}
	}

	/**
	 * The column `column` of entry JSON, selected as its UTF-8 bytes where the database stores them so: a SQLite database
	 * whose text encoding is UTF-8, as it is unless whoever made it chose another. A cast to a BLOB gives the text in the
	 * database's own encoding, so any other database, and PostgreSQL, gives the text, which the read then encodes.
	 */
	private async entryJsonBytes(database: SqliteDatabase, column: string): Promise<string> {
		if (this.dialect.name !== "sqlite") return column;
		this.textUtf8 ??= database.get<SqliteRow & { encoding: string }>("PRAGMA encoding").then(
			(row) => row?.encoding === "UTF-8",
			(error: unknown) => {
				this.textUtf8 = undefined;
				throw error;
			},
		);
		return (await this.textUtf8) ? `CAST(${column} AS BLOB)` : column;
	}

	/** The JSON bytes of the entry stored whole at view seq `seq`, read outside a transaction on `database`. */
	private async readInlineEntryBytes(database: SqliteDatabase, sessionId: string, seq: number): Promise<Uint8Array[]> {
		const data = await this.entryJsonBytes(database, "entry_json");
		const row = await this.outsideTransaction(
			(tables) => {
				const view = this.entriesView(tables, sessionId, seq - 1, seq);
				return database.get<SqliteRow & { data: Uint8Array | string }>(
					withForkViews([view], `SELECT ${data} AS data FROM ${view.name}`),
					...view.params,
				);
			},
			(found) => found !== undefined,
		);
		if (row === undefined) return [];
		return [typeof row.data === "string" ? new TextEncoder().encode(row.data) : row.data];
	}

	private forWrite(
		tx: SqliteExecutor,
		sessionId: string,
		options: SessionWriteOptions,
		includeSummaryState: true,
		forked?: boolean,
		leading?: SqliteStatement,
		written?: WrittenState,
	): Promise<{
		readonly row: SummaryStateRow;
		readonly state: StoredSummaryState;
		readonly index: SessionResumeIndex | undefined;
	}>;
	private forWrite(
		tx: SqliteExecutor,
		sessionId: string,
		options: SessionWriteOptions,
		includeSummaryState?: false,
	): Promise<{ readonly row: HeaderRow; readonly state?: StoredSummaryState }>;
	private async forWrite(
		tx: SqliteExecutor,
		sessionId: string,
		options: SessionWriteOptions,
		includeSummaryState = false,
		forked = false,
		leading?: SqliteStatement,
		written?: WrittenState,
	): Promise<{
		readonly row: HeaderRow;
		readonly state?: StoredSummaryState;
		readonly index?: SessionResumeIndex | undefined;
	}> {
		const read = leading ?? this.headRead(sessionId, options, includeSummaryState, forked);
		const row = await tx.get<
			HeaderRow & { resume_index?: string | null; fold_rows?: string | null; fold_count?: number | string }
		>(read.sql, ...read.params);
		if (!row) throw new SessionNotFoundError(sessionId);
		let stored: unknown = row.summary_state;
		const kept = stored === null && written !== undefined && isWrittenState(row, written);
		// The read left the state out: it is the one `written` holds, unless the row says otherwise after all.
		if (stored === null && !kept) {
			const reread = await tx.get<SqliteRow & { summary_state: string; resume_index?: string | null }>(
				`SELECT summary_state${this.resumeIndexColumn ? ", resume_index" : ""} FROM ${this.tables.sessions} WHERE id = ?`,
				sessionId,
			);
			stored = reread?.summary_state;
			if (reread !== undefined && this.resumeIndexColumn) row.resume_index = reread.resume_index ?? null;
		}
		const state =
			stored === undefined
				? undefined
				: stored === null
					? written!.state
					: (JSON.parse(String(stored)) as StoredSummaryState);
		if (row.last_seq !== options.expectSeq || (options.epoch !== undefined && state?.epoch !== options.epoch)) {
			throw new SessionConflictError(sessionId, options.expectSeq, row.last_seq);
		}
		if (!includeSummaryState || state === undefined) return { row, state };
		if (kept) return { row, state, index: written!.index };
		const lastSeq = Number(row.last_seq);
		// The index this store folded last for the row as it stands, such as a resume's.
		const cached = this.resumeIndexes.get(sessionId);
		if (
			row.revision !== undefined &&
			cached?.revision === row.revision &&
			isSessionResumeIndex(cached.index, lastSeq) &&
			(state.epoch === undefined || cached.index.epoch === state.epoch)
		)
			return { row, state, index: cached.index };
		// Else the stored one, which can be a few appends behind, with the entries after it where the read brought them
		// (#7111).
		const column =
			!this.resumeIndexColumn || state.resumeAt === undefined
				? undefined
				: row.resume_index !== undefined
					? row.resume_index
					: (
							await tx.get<SqliteRow & { resume_index: string | null }>(
								`SELECT resume_index FROM ${this.tables.sessions} WHERE id = ?`,
								sessionId,
							)
						)?.resume_index;
		const index = storedResumeIndex(state, column, lastSeq);
		if (index === undefined || index.seq === lastSeq || typeof row.fold_rows !== "string")
			return { row, state, index };
		const behind = JSON.parse(row.fold_rows) as SessionEntry[];
		if (behind.length !== lastSeq - index.seq || Number(row.fold_count) !== behind.length)
			return { row, state, index };
		const folded = await this.appendedResume(tx, sessionId, index, index.seq, behind);
		return { row, state, index: isSessionResumeIndex(folded, lastSeq) ? folded : index };
	}

	/**
	 * The read of the session's row that `forWrite` checks a write against; with `forked`, once this store has seen
	 * shared history, it also reads whether the session has fork segments (#6560). With `written`, the state a write of
	 * this store left, it reads the summary state only where the row's revision, last seq or state length differ from
	 * that write's (#7111): a long session's state is megabytes, which every append would otherwise read and parse.
	 */
	private headRead(
		sessionId: string,
		options: SessionWriteOptions,
		includeSummaryState: boolean,
		forked = false,
		facts?: SqliteStatement,
		written?: WrittenState,
	): SqliteStatement {
		const withState = includeSummaryState || options.epoch !== undefined;
		const bytes = this.entryByteLength("summary_state");
		// The stored state ends as the written one did, with its generation as the object's last member (see
		// `WrittenState.tail`): an in-place rewrite that starts a new generation can keep the revision, the seq and the length.
		const tail =
			written === undefined
				? ""
				: this.dialect.name === "sqlite"
					? ` AND substr(CAST(summary_state AS BLOB), -${written.tail.length}) = CAST(? AS BLOB)`
					: ` AND right(summary_state, ${written.tail.length}) = ?`;
		const column = this.resumeIndexColumn;
		// Where the row is that write's, each of these reads NULL.
		const unlessWritten = (expression: string) =>
			`CASE WHEN revision = ? AND last_seq = ? AND ${bytes} = ?${tail} THEN NULL ELSE ${expression} END`;
		const state = !withState
			? ""
			: written === undefined
				? `, summary_state${column ? `, resume_index, revision${this.foldRowsColumns((expression) => expression)}` : ""}`
				: `, revision, ${bytes} AS state_bytes, ${unlessWritten("summary_state")} AS summary_state${column ? `, ${unlessWritten("resume_index")} AS resume_index${this.foldRowsColumns(unlessWritten)}` : ""}`;
		const writtenParams =
			written === undefined ? [] : [written.revision, written.lastSeq, written.bytes, written.tail];
		return {
			sql: `SELECT header_json, last_seq${state}${forked ? this.outsideForkedColumn("id") : ""}${facts === undefined ? "" : `, (${facts.sql}) AS parent_facts`}
			 FROM ${this.tables.sessions} WHERE id = ?`,
			params: [
				...(withState ? Array.from({ length: column ? 4 : 1 }, () => writtenParams).flat() : []),
				...(facts?.params ?? []),
				sessionId,
			],
		};
	}

	/**
	 * Columns for `headRead` that read, beside the row, the entries a stored resume index of the row is behind by, from
	 * the session's own rows, so an append that folds them in takes no round trip of its own for them (#7111): `fold_rows`,
	 * a JSON array of those stored whole, in seq order, and `fold_count`, how many rows there are. A session whose rows
	 * after the index are not all its own and whole (a fork, a long entry in chunks) has them read apart.
	 */
	private foldRowsColumns(guard: (expression: string) => string): string {
		const sessions = this.tables.sessions;
		const at = `CAST(${this.dialect.jsonText(`${sessions}.summary_state`, "resumeAt")} AS BIGINT)`;
		const tail = `e.session_id = ${sessions}.id AND e.seq > ${at} AND e.seq <= ${at} + ${RESUME_FOLD_FORWARD_MAX}`;
		const rows = this.dialect.orderedConcat("entry_json", "','", "seq");
		return `, ${guard(`(SELECT '[' || ${rows} || ']' FROM (SELECT seq, entry_json FROM ${this.tables.entries} e WHERE ${tail} AND e.chunks = 0 ORDER BY seq) AS tail)`)} AS fold_rows, ${guard(`(SELECT count(*) FROM ${this.tables.entries} e WHERE ${tail})`)} AS fold_count`;
	}

	/** Indexed ID lookups and links that might become forward links if a new ID is published. */
	private parentFacts(
		sessionId: string,
		candidates: readonly string[],
		logical?: ForkViewTables,
	): SqliteStatement | undefined {
		if (candidates.length === 0) return undefined;
		const index = sessionLinkTables(this.prefix);
		const { dialect } = this;
		const json = `CAST(${dialect.jsonGroupArray(dialect.jsonArray(["entry_id", "seq", "parent_id"]))} AS ${dialect.types.text})`;
		const parentId = `CASE WHEN ${dialect.jsonHasType("text", "entry_json", "parentId")} THEN ${dialect.jsonText("entry_json", "parentId")} END`;
		const keys = "(SELECT value FROM candidates)";
		const wanted = `WITH candidates AS MATERIALIZED (SELECT value FROM ${dialect.jsonValues("?")})`;
		if (logical) {
			const view = this.entriesView(logical, sessionId, 0, FORK_VIEW_END);
			return {
				sql: withForkViews(
					[view],
					`${wanted} SELECT ${json} AS parent_facts FROM (
					SELECT entry_id, seq, ${parentId} AS parent_id FROM ${view.name}
				) AS links WHERE entry_id IN ${keys} OR parent_id IN ${keys}`,
				),
				params: [...view.params, JSON.stringify(candidates)],
			};
		}
		// The fallback reads the session's entries with the one readiness row as its outer loop, so while the index is ready
		// SQLite reads none of them. With the readiness test inside the scan it read every entry of the session, and each
		// append paid for the whole session: 4 ms at 80,000 entries (#7133).
		return {
			sql: `${wanted}, indexed AS MATERIALIZED (
				SELECT EXISTS (SELECT 1 FROM ${index.sources} WHERE source = 'session-entries' AND backfilled_through >= watermark) AS ready
			) SELECT ${json} AS parent_facts FROM (
				SELECT entry_id, seq, NULL AS parent_id FROM ${index.sessionLinks}
				WHERE (SELECT ready FROM indexed) AND session_id = ? AND entry_id IN ${keys}
				UNION ALL
				SELECT entry_id, NULL AS seq, parent_id FROM ${index.sessionLinks}
				WHERE (SELECT ready FROM indexed) AND session_id = ? AND broken = 1 AND parent_id IN ${keys}
				UNION ALL
				SELECT entry_id, seq, parent_id FROM (
					SELECT entry_id, seq, ${parentId} AS parent_id FROM indexed CROSS JOIN ${this.tables.entries}
					WHERE NOT indexed.ready AND session_id = ?
				) AS raw WHERE entry_id IN ${keys} OR parent_id IN ${keys}
			) AS facts`,
			params: [JSON.stringify(candidates), sessionId, sessionId, sessionId],
		};
	}

	private async repairAppendParents(
		tx: SqliteExecutor,
		sessionId: string,
		entries: readonly SessionEntry[],
		after: number,
		facts?: string,
	): Promise<RepairedSessionEntries> {
		const positions = new Map<string, number>();
		const detached = new Map<string, string>();
		for (const [id, seq, parent] of JSON.parse(facts ?? "[]") as readonly (readonly [
			string,
			number | null,
			string | null,
		])[]) {
			if (seq !== null) positions.set(id, Math.max(positions.get(id) ?? 0, seq));
			if (parent !== null) detached.set(parent, id);
		}
		try {
			validateSessionParentWrites(entries, after, (id) => positions.get(id), detached);
			return { entries, repaired: [] };
		} catch (error) {
			if (!(error instanceof SessionInvalidParentError || error instanceof SessionDuplicateEntryError)) throw error;
		}
		// A fresh replacement ID must not collide with any recorded ID or a detached receipt. Read only link metadata.
		const view = this.entriesView(await this.viewTables(tx, sessionId), sessionId, 0, after);
		const parent = this.dialect.jsonText("entry_json", "parentId");
		const rows = await tx.all<SqliteRow & { seq: number; entry_id: string; parent_id: string | null }>(
			withForkViews([view], `SELECT seq, entry_id, ${parent} AS parent_id FROM ${view.name} ORDER BY seq`),
			...view.params,
		);
		const recorded = new SessionParentIndex();
		for (const row of rows) recorded.note({ id: row.entry_id, parentId: row.parent_id }, Number(row.seq));
		return repairAppendedSessionParents(sessionId, entries, {
			lastSeq: after,
			lastEntryId: rows.at(-1)?.entry_id ?? null,
			seqOf: (id) => recorded.positions.get(id),
			detachedParents: recorded.detached,
		});
	}

	/** Whether session `sessionId` has fork segments, read in `tx`, whose database has shared history (#6560). */
	private async hasForkSegments(tx: SqliteExecutor, sessionId: string): Promise<boolean> {
		return (
			(await tx.get(
				`SELECT 1 AS found FROM ${this.forkTables.forkSegments} WHERE session_id = ? LIMIT 1`,
				sessionId,
			)) !== undefined
		);
	}

	private async appendedResume(
		tx: SqliteExecutor,
		sessionId: string,
		previous: SessionResumeIndex | undefined,
		lastSeq: number,
		entries: readonly SessionEntry[],
	): Promise<SessionResumeIndex | undefined> {
		if (!isSessionResumeIndex(previous, lastSeq)) return undefined;
		const seqs = new Map<string, number>();
		for (const id of foreignResumeIds(previous, entries)) {
			const seq = await this.seqOfEntry(tx, await this.viewTables(tx), sessionId, id);
			if (seq !== undefined) seqs.set(id, seq);
		}
		return foldSessionResume(previous, entries, (id) => seqs.get(id));
	}

	/**
	 * `index`, a stored resume index of `sessionId` folded through an earlier seq, brought up to `lastSeq` by folding the
	 * entries after it in, as an append does (#7111). Undefined when the index is too far behind to fold forward, or the
	 * entries it folds need the whole history rebuilt (a branch the fold can't follow).
	 */
	private async foldForward(
		tx: SqliteExecutor,
		sessionId: string,
		index: SessionResumeIndex,
		lastSeq: number,
	): Promise<SessionResumeIndex | undefined> {
		if (index.seq === lastSeq) return index;
		if (index.seq > lastSeq || lastSeq - index.seq > RESUME_FOLD_FORWARD_MAX) return undefined;
		const rows = await this.readRows(tx, sessionId, { from: index.seq + 1, through: lastSeq });
		if (rows.length !== lastSeq - index.seq) return undefined;
		const folded = await this.appendedResume(
			tx,
			sessionId,
			index,
			index.seq,
			rows.map(({ entry }) => entry),
		);
		return isSessionResumeIndex(folded, lastSeq) ? folded : undefined;
	}

	/**
	 * Single-statement lookup of the latest seq of `entryId` in session `sessionId` through `viewTables`: checks
	 * whether `snapshot_index_sources` has a complete `'session-entries'` backfill in the same snapshot and reads
	 * `sessionLinks` when complete or `entries` otherwise. With `requireSession`, anchors the row on `sessions` so a
	 * missing session returns no row.
	 */
	private entrySeqStatement(
		viewTables: ForkViewTables,
		sessionId: string,
		entryId: string,
		options: { readonly requireSession?: boolean; readonly forked?: string; readonly through?: number } = {},
	): SqliteStatement {
		const index = sessionLinkTables(this.prefix);
		const linked = forkView(viewTables, {
			name: "linked",
			table: index.sessionLinks,
			columns: ["entry_id"],
			sessionId,
			after: 0,
			through: options.through ?? FORK_VIEW_END,
			match: { column: "entry_id", value: entryId },
		});
		const entries = forkView(viewTables, {
			name: "entries",
			table: this.tables.entries,
			columns: ["entry_id"],
			sessionId,
			after: 0,
			through: options.through ?? FORK_VIEW_END,
			match: { column: "entry_id", value: entryId },
		});
		const seqExpr = `CASE WHEN EXISTS (SELECT 1 FROM ${index.sources} WHERE source = 'session-entries' AND backfilled_through >= watermark) THEN (SELECT seq FROM linked ORDER BY seq DESC LIMIT 1) ELSE (SELECT seq FROM entries ORDER BY seq DESC LIMIT 1) END`;
		const forked = options.forked ?? "";
		if (options.requireSession === true) {
			return {
				sql: withForkViews(
					[linked, entries],
					`SELECT 1 AS present, ${seqExpr} AS seq${forked} FROM ${this.tables.sessions} s WHERE s.id = ?`,
				),
				params: [...forkViewParams([linked, entries]), sessionId],
			};
		}
		return {
			sql: withForkViews([linked, entries], `SELECT ${seqExpr} AS seq${forked}`),
			params: [...forkViewParams([linked, entries]), ...(forked === "" ? [] : [sessionId])],
		};
	}

	/**
	 * The latest seq of session `sessionId` that holds entry `entryId`, through its view (#6560): in transaction
	 * `executor` with `tables`, or, with `tables` undefined, outside a transaction through `outsideTransaction`. A fork's
	 * inherited entries are linked under the sessions that store them, at their seqs there, which the view renumbers.
	 */
	private async seqOfEntry(
		executor: SqliteExecutor,
		tables: ForkViewTables | undefined,
		sessionId: string,
		entryId: string,
		through = FORK_VIEW_END,
	): Promise<number | undefined> {
		if (through === 0) return undefined;
		const read = (viewTables: ForkViewTables, forked = "") => {
			const statement = this.entrySeqStatement(viewTables, sessionId, entryId, { forked, through });
			return executor.get<SqliteRow & { seq: number | null; forked?: number }>(statement.sql, ...statement.params);
		};
		// Outside a transaction, the same statement says whether the session has segments (#6560).
		const row =
			tables === undefined
				? await this.outsideSessionRead(
						sessionId,
						(viewTables) => read(viewTables, this.outsideForkedColumn("?")),
						(found) => found?.seq != null,
						(found) => found?.forked,
					)
				: await read(tables);
		return row?.seq == null ? undefined : Number(row.seq);
	}

	/** The statement that saves the session's row, with the search texts of `snapshot`'s entries and its generation. */
	private summaryWrite(
		sessionId: string,
		snapshot: SessionSnapshot,
		previous?: StoredSummaryState,
		appendedResume?: SessionResumeIndex,
		parentLinksCheckedThrough?: number,
	): {
		readonly statement: SqliteStatement;
		readonly texts: readonly SessionSummaryText[];
		readonly epoch: string;
		readonly row: WrittenRow;
		/** The summary state `row` stores, as an object. */
		readonly state: StoredSummaryState;
		/** The session's resume index as of `snapshot`'s last entry, wherever it is stored. */
		readonly index: SessionResumeIndex | undefined;
		/** Whether the statement writes `index` to the `resume_index` column. */
		readonly indexWritten: boolean;
	} {
		const { header, lastSeq } = snapshot;
		const { state: listed, texts } = applySessionSummaryEntries(previous, snapshot.entries);
		const resume = previous === undefined ? foldSessionResume(undefined, snapshot.entries) : appendedResume;
		const epoch = resume?.epoch ?? (previous as StoredSummaryState | undefined)?.epoch ?? newRevision();
		const checked =
			parentLinksCheckedThrough ??
			(previous === undefined || previous.parentLinksCheckedThrough === lastSeq - snapshot.entries.length
				? lastSeq
				: undefined);
		// With the `resume_index` column, an append writes the index there only every few appends, which its size sets, or
		// when the session's generation changes; any other write of the row writes the index it has. The summary state names
		// the seq the column's index was folded through, and a read folds the entries after it in (#7111).
		const column = this.resumeIndexColumn;
		const appending = previous !== undefined && snapshot.entries.length > 0;
		const indexWritten =
			column &&
			resume !== undefined &&
			(!appending ||
				previous.resumeAt === undefined ||
				previous.epoch !== epoch ||
				resume.seq < previous.resumeAt ||
				resume.seq - previous.resumeAt >= resumeIndexLag(previous.resumeBytes));
		const indexText = indexWritten ? this.encode(resume) : undefined;
		// An append that has no index, such as one past a move of the leaf the fold can't follow, leaves none either: the
		// stored one no longer folds forward, and the next resume rebuilds it.
		const keeps = appending && resume !== undefined;
		const resumeAt = indexWritten ? resume!.seq : keeps ? previous.resumeAt : undefined;
		const resumeBytes =
			indexText !== undefined ? Buffer.byteLength(indexText, "utf8") : keeps ? previous.resumeBytes : undefined;
		const state: StoredSummaryState = column
			? {
					...listed,
					// An older client's own index of this very row stays, as it would without the column.
					...windowFields(previous, undefined, lastSeq, epoch),
					...(checked === undefined ? {} : { parentLinksCheckedThrough: checked }),
					...(resumeAt === undefined ? {} : { resumeAt, resumeBytes }),
					epoch,
				}
			: {
					...listed,
					...windowFields(previous, resume, lastSeq, epoch),
					...(checked === undefined ? {} : { parentLinksCheckedThrough: checked }),
					epoch,
				};
		const summary = materializeSessionSummaryMetadata(header, state);
		const row: WrittenRow = {
			header_json: this.encode(header),
			summary_state: this.encode(state),
			revision: newRevision(),
			last_seq: lastSeq,
			lastEntryId: snapshot.entries.at(-1)?.id ?? resume?.lastId ?? undefined,
		};
		const sql = `INSERT INTO ${this.tables.sessions}
				(id, cwd, created_at, header_json, internal, last_seq, modified_at, message_count,
				 first_message, name, has_name, summary, summarized_through_id, summary_state, revision${column ? ", resume_index" : ""})
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${column ? ", ?" : ""})
				ON CONFLICT(id) DO UPDATE SET
				cwd = excluded.cwd, created_at = excluded.created_at, header_json = excluded.header_json,
				internal = excluded.internal, last_seq = excluded.last_seq, modified_at = excluded.modified_at,
				message_count = excluded.message_count, first_message = excluded.first_message, name = excluded.name,
				has_name = excluded.has_name, summary = excluded.summary,
				summarized_through_id = excluded.summarized_through_id,
				summary_state = excluded.summary_state, revision = excluded.revision${column ? `, resume_index = COALESCE(excluded.resume_index, ${this.tables.sessions}.resume_index)` : ""}`;
		const params = [
			sessionId,
			header.cwd,
			header.createdAt,
			row.header_json,
			header.internal ? 1 : 0,
			lastSeq,
			summary.modifiedAt,
			summary.messageCount,
			this.encode(summary.firstMessage),
			summary.name === undefined ? null : this.encode(summary.name),
			summary.hasName ? 1 : 0,
			summary.summary === undefined ? null : this.encode(summary.summary),
			summary.summarizedThroughId ?? null,
			row.summary_state,
			row.revision,
			// Last, so the session append function, which takes the others, can leave it out.
			...(column ? [indexText ?? null] : []),
		];
		return { statement: { sql, params }, texts, epoch, row, state, index: resume, indexWritten };
	}

	/**
	 * Notes `written`, the entries a committed write of session `sessionId` stored in generation `epoch`, as stored there
	 * (#6560): a manager keeps the very objects it appended, so a fork of it shares their rows without reading them back.
	 * Only where this store has seen shared history, for which alone the notes count.
	 */
	private noteWritten(sessionId: string, epoch: string, written: readonly WrittenEntry[]): void {
		if (!this.sharedHistorySeen) return;
		const note = storedEntryNotes(this, sessionId, epoch);
		for (const { entry, seq, json } of written) note(entry, seq, json);
	}

	/**
	 * A fork's version step, once every entry of the child is in, as the transaction's last write: the same row order as
	 * an append, which takes the snapshot index's progress rows with its entries inserts and the schema row after them,
	 * so the two never deadlock (#6560). The body makes no call after it.
	 */
	private async finishFork(tx: SqliteExecutor, child: string): Promise<void> {
		const step = this.forkVersionStep(child);
		// The transaction's last write: where its connection is pipelined, it goes out with the commit.
		if (transactionFinisher(tx)?.([step]) !== true) await tx.run(step.sql, ...step.params);
	}

	/** The statement of {@link finishFork}. */
	private forkVersionStep(child: string): SqliteStatement {
		return {
			sql: `UPDATE ${this.tables.meta} SET schema_version = ? WHERE schema_version = ? AND EXISTS (SELECT 1 FROM ${this.tables.entries} WHERE session_id = ? AND chunks > 0)`,
			params: [SESSION_SCHEMA_VERSION_CHUNKED, SESSION_SCHEMA_VERSION_UNCHUNKED, child],
		};
	}

	/**
	 * The statements that store `entries` after `lastSeq`, in order, each entry encoded only when its statements are
	 * taken: the entries' rows, several to a statement (see {@link rowInserts}), each chunked entry's own row and its
	 * chunks in their place among them, the version step a first chunked entry takes unless `versionStep` is false (a
	 * fork takes it once its last entry is in), then the entries' search texts. With `written`, each entry is added to it
	 * with its seq and its JSON as it is encoded, for {@link noteWritten} once the write commits.
	 */
	private *entryWrites(
		sessionId: string,
		entries: readonly SessionEntry[],
		lastSeq: number,
		texts: readonly SessionSummaryText[],
		versionStep = true,
		written?: WrittenEntry[],
	): Generator<SqliteStatement> {
		let chunked = false;
		const rows = new RowInserts(this.tables.entries, ENTRY_COLUMNS);
		for (const [index, entry] of entries.entries()) {
			const seq = lastSeq + index + 1;
			const json = this.encode(entry);
			written?.push({ entry, seq, json });
			const stored = storedEntry(entry, json);
			if (stored.chunks.length === 0) {
				yield* rows.add([sessionId, seq, entry.id, stored.json, 0]);
				continue;
			}
			chunked = true;
			yield* rows.drain();
			yield {
				sql: rows.sql(1),
				params: [sessionId, seq, entry.id, stored.json, stored.chunks.length],
			};
			yield {
				sql: `DELETE FROM ${this.tables.entryChunks} WHERE session_id = ? AND seq = ?`,
				params: [sessionId, seq],
			};
			for (const [chunk, data] of stored.chunks.entries()) {
				yield {
					sql: `INSERT INTO ${this.tables.entryChunks} (session_id, seq, idx, data) VALUES (?, ?, ?, ?)`,
					params: [sessionId, seq, chunk, data],
				};
			}
		}
		yield* rows.drain();
		// One way, in the transaction that writes the first chunked entry: a build that knows only version 1 refuses the
		// database when next opened instead of reading the entry as a stub.
		if (chunked && versionStep) {
			yield {
				sql: `UPDATE ${this.tables.meta} SET schema_version = ? WHERE schema_version = ?`,
				params: [SESSION_SCHEMA_VERSION_CHUNKED, SESSION_SCHEMA_VERSION_UNCHUNKED],
			};
		}
		const searchTexts = new RowInserts(this.tables.searchTexts, TEXT_COLUMNS);
		for (const { index, text } of texts) yield* searchTexts.add([sessionId, lastSeq + index + 1, this.encode(text)]);
		yield* searchTexts.drain();
	}

	/**
	 * Runs the session row's statement, then `entries`' statements, in order, as the transaction's last calls: the body
	 * makes none after them. A write of up to {@link STATEMENT_BATCH_BYTES}, as an ordinary message is, goes with the
	 * commit where the connection is pipelined, or to a connection thread as one batch that waits for it once, or a
	 * request's worth at a time when it has more statements than one takes. A larger one is sent as it is made, without
	 * waiting for each statement's answer, so it never holds more than about that much of them, or sends it, at once.
	 */
	private async writeEntries(
		tx: SqliteExecutor,
		summary: SqliteStatement,
		entries: Iterable<SqliteStatement>,
	): Promise<void> {
		const batch: SqliteStatement[] = [summary];
		let bytes = statementBytes(summary);
		const pending = entries[Symbol.iterator]();
		let whole = true;
		for (let next = pending.next(); next.done !== true; next = pending.next()) {
			batch.push(next.value);
			bytes += statementBytes(next.value);
			if (bytes > STATEMENT_BATCH_BYTES) {
				whole = false;
				break;
			}
		}
		if (whole) {
			// The transaction's last writes: where its connection is pipelined, they go out with its commit.
			if (transactionFinisher(tx)?.(batch) === true) return;
			if (batch.length <= MAX_SEQUENCE_REQUEST_STATEMENTS) {
				await statementBatch(tx, batch, []);
				return;
			}
		}
		// Many small statements go to a connection thread a request's worth at a time; larger ones one at a time as they
		// are made, at most about a batch's worth of them unanswered.
		const runSequence = whole ? sequenceRunner(tx) : undefined;
		if (runSequence !== undefined) {
			await runSequence({ statements: batch });
			return;
		}
		const writes = new SentWrites(tx);
		await writes.around(() => writes.send(whole ? batch : withRest(batch, pending)));
	}

	/**
	 * The deletes of session `sessionId`'s rows in `before` (the tables of rows only `delete` removes), then in its search
	 * texts, entry chunks and entries, in that order: what a delete or a replace removes ahead of the session's row.
	 */
	private sessionRowDeletes(sessionId: string, before: readonly string[] = []): SqliteStatement[] {
		return [...before, this.tables.searchTexts, this.tables.entryChunks, this.tables.entries].map((table) => ({
			sql: `DELETE FROM ${table} WHERE session_id = ?`,
			params: [sessionId],
		}));
	}

	/** The delete of session `sessionId`'s row. */
	private sessionRowDelete(sessionId: string): SqliteStatement {
		return { sql: `DELETE FROM ${this.tables.sessions} WHERE id = ?`, params: [sessionId] };
	}

	/**
	 * Runs `statements` as the last calls of transaction `tx`: where its connection is pipelined, they go out with the
	 * commit, in one round trip, and commit together or, when one fails, not at all; on a connection thread, as one
	 * request; otherwise one after another. The first that fails ends them with its failure.
	 */
	private async finishWrites(tx: SqliteExecutor, statements: readonly SqliteStatement[]): Promise<void> {
		if (transactionFinisher(tx)?.(statements) === true) return;
		await statementBatch(tx, statements, []);
	}

	private encode(
		value: SessionRecordHeader | SessionEntry | StoredSummaryState | SessionResumeIndex | string,
	): string {
		try {
			return JSON.stringify(value);
		} catch (cause) {
			throw new StorageUnavailableError(this.descriptor, cause as Error);
		}
	}
}

const nativeLoad = registerArchiveLoad(SqlSessionStore.prototype.load);

type OpenMarkerRow = SqliteRow & { token: string; pid: number; host: string; age_ms: number };

/** A marker of a running session, with the sessions schema and the Atomic version its process recorded. */
export interface SessionOpenMarkerBuild extends SessionOpenMarkerAge {
	readonly sessionId: string;
	/** The newest sessions schema its process reads; undefined for builds before #5065, which record none. */
	readonly schemaVersion?: number;
	/** Its process's Atomic version; undefined for builds before #6560, which record none. */
	readonly build?: string;
}

/**
 * What the switch to shared-history forks did: `enabled`, it raised the sessions schema; `already`, the schema was
 * there; `deferred`, `holders`, running processes of older builds, still have sessions open, and nothing changed.
 */
export type SharedHistoryForksOutcome =
	| { readonly status: "enabled" }
	| { readonly status: "already" }
	| { readonly status: "deferred"; readonly holders: readonly SessionOpenMarkerBuild[] };

/** The markers among `markers` whose processes `live` judges to be running. */
async function liveMarkers(
	markers: readonly SessionOpenMarkerBuild[],
	live: (marker: SessionOpenMarkerBuild) => Promise<boolean>,
): Promise<SessionOpenMarkerBuild[]> {
	const running: SessionOpenMarkerBuild[] = [];
	for (const marker of markers) if (await live(marker)) running.push(marker);
	return running;
}

/** The running sessions that have a SQL store's sessions open, in a table every host sharing the store reads (#4971). */
class SqlSessionOpenMarkers implements SessionOpenMarkerStore {
	/** A new table already has the columns the later steps add, so on a new database they find them and alter nothing. */
	static async createTable(tx: SqliteExecutor, dialect: StorageDialect, table: string): Promise<void> {
		const { int, text } = dialect.types;
		await tx.exec(`
			CREATE TABLE IF NOT EXISTS ${table} (
				session_id ${text} NOT NULL, token ${text} NOT NULL, pid ${int} NOT NULL, host ${text} NOT NULL,
				heartbeat_at ${int} NOT NULL, schema_version ${int}, build ${text}, PRIMARY KEY(session_id, token)
			)${dialect.tableOptions};
		`);
	}

	/**
	 * Each marker records the sessions schema version its process reads, so a build that upgrades the schema can tell
	 * that a process which would misread the upgraded schema still has a session open (#5065). Null for markers of
	 * builds before it. Additive, as every step of this domain must be.
	 */
	static async addSchemaVersion(tx: SqliteExecutor, dialect: StorageDialect, table: string): Promise<void> {
		const probe = dialect.columnExists(table, "schema_version");
		if ((await tx.get(probe.sql, ...probe.params)) === undefined)
			await tx.exec(`ALTER TABLE ${table} ADD COLUMN schema_version ${dialect.types.int}`);
	}

	/**
	 * Each marker records the Atomic version of its process, so a command refused while older processes run names the
	 * version each must be upgraded from (#6560). Null for markers of builds before it. Additive.
	 */
	static async addBuild(tx: SqliteExecutor, dialect: StorageDialect, table: string): Promise<void> {
		const probe = dialect.columnExists(table, "build");
		if ((await tx.get(probe.sql, ...probe.params)) === undefined)
			await tx.exec(`ALTER TABLE ${table} ADD COLUMN build ${dialect.types.text}`);
	}

	/**
	 * Installs the PostgreSQL trigger that acquires the session's shared open advisory lock on every insert/update into
	 * the open-marker table, fencing compatible older clients against concurrent in-place tool-output trims. Additive.
	 */
	static async installTrimFence(tx: SqliteExecutor, dialect: StorageDialect, table: string): Promise<void> {
		if (dialect.name !== "postgres") return;
		await tx.exec(renderSessionOpenTrimFenceTrigger(dialect, table));
	}

	private readonly database: SqliteDatabase;
	private readonly table: string;
	private readonly assertOpen: () => void;

	constructor(database: SqliteDatabase, table: string, assertOpen: () => void) {
		this.database = database;
		this.table = table;
		this.assertOpen = assertOpen;
	}

	async put(sessionId: string, marker: SessionOpenMarker): Promise<void> {
		this.assertOpen();
		// The database's clock, not this host's: hosts whose clocks differ read the same heartbeat age.
		const dialect = dialectOf(this.database);
		const now = dialect.nowMs;
		if (dialect.name === "postgres") {
			// Take the session's open advisory lock shared in one pipelined transaction: concurrent opens never block
			// one another locally or on the server, while an in-place tool-output trim taking it exclusively either sees
			// this marker or commits first.
			const domain = sessionOpenLockDomain(this.table, sessionId);
			const statement: SqliteStatement = {
				sql: `WITH gate AS MATERIALIZED (
					SELECT pg_catalog.pg_advisory_xact_lock_shared(${POSTGRES_SCOPED_LOCK_KEY_SQL}) IS NULL AS locked
				)
				INSERT INTO ${this.table} (session_id, token, pid, host, heartbeat_at, schema_version, build)
				SELECT CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS BIGINT), CAST(? AS TEXT), ${now}, CAST(? AS BIGINT), CAST(? AS TEXT) FROM gate
				ON CONFLICT(session_id, token) DO UPDATE SET pid = excluded.pid, host = excluded.host,
				heartbeat_at = excluded.heartbeat_at, schema_version = excluded.schema_version, build = excluded.build`,
				params: [
					domain,
					sessionId,
					marker.token,
					marker.pid,
					marker.host,
					SESSION_SCHEMA_VERSION,
					marker.build ?? null,
				],
			};
			await this.database.transaction(
				async (tx) => {
					await tx.run(statement.sql, ...statement.params);
				},
				{
					retryTransientFailures: true,
					concurrency: {
						kind: "fenced",
						audit: fencedPath("session-open-marker"),
						queueDomain: `${domain}:${marker.token}`,
					},
					leading: [statement],
					leadingOnly: true,
				},
			);
			return;
		}
		await this.database.run(
			`INSERT INTO ${this.table} (session_id, token, pid, host, heartbeat_at, schema_version, build) VALUES (?, ?, ?, ?, ${now}, ?, ?)
			 ON CONFLICT(session_id, token) DO UPDATE SET pid = excluded.pid, host = excluded.host,
			 heartbeat_at = excluded.heartbeat_at, schema_version = excluded.schema_version, build = excluded.build`,
			sessionId,
			marker.token,
			marker.pid,
			marker.host,
			SESSION_SCHEMA_VERSION,
			marker.build ?? null,
		);
	}

	/**
	 * The markers, through `tx`, of processes that do not read sessions schema `version`: those that record an older
	 * one, and those of builds that record none.
	 */
	async olderThan(tx: SqliteExecutor, version: number): Promise<readonly SessionOpenMarkerBuild[]> {
		const now = dialectOf(this.database).nowMs;
		const rows = await tx.all<
			OpenMarkerRow & { session_id: string; schema_version: number | null; build: string | null }
		>(
			`SELECT session_id, token, pid, host, ${now} - heartbeat_at AS age_ms, schema_version, build FROM ${this.table}
			 WHERE schema_version IS NULL OR schema_version < ? ORDER BY host, pid, session_id`,
			version,
		);
		return rows.map((row) => ({
			sessionId: row.session_id,
			token: row.token,
			pid: Number(row.pid),
			host: row.host,
			ageMs: Number(row.age_ms),
			schemaVersion: row.schema_version === null ? undefined : Number(row.schema_version),
			build: row.build ?? undefined,
		}));
	}

	async remove(sessionId: string, token: string): Promise<void> {
		this.assertOpen();
		if (dialectOf(this.database).name === "postgres") {
			const domain = sessionOpenLockDomain(this.table, sessionId);
			const statement: SqliteStatement = {
				sql: `DELETE FROM ${this.table} WHERE session_id = ? AND token = ?`,
				params: [sessionId, token],
			};
			await this.database.transaction(
				async (tx) => {
					await tx.run(statement.sql, ...statement.params);
				},
				{
					retryTransientFailures: true,
					concurrency: {
						kind: "fenced",
						audit: fencedPath("session-open-marker"),
						queueDomain: `${domain}:${token}`,
					},
					leading: [statement],
					leadingOnly: true,
				},
			);
			return;
		}
		await this.database.run(`DELETE FROM ${this.table} WHERE session_id = ? AND token = ?`, sessionId, token);
	}

	async list(sessionId: string): Promise<readonly SessionOpenMarkerAge[]> {
		this.assertOpen();
		const now = dialectOf(this.database).nowMs;
		const rows = await this.database.all<OpenMarkerRow>(
			`SELECT token, pid, host, ${now} - heartbeat_at AS age_ms FROM ${this.table} WHERE session_id = ?`,
			sessionId,
		);
		return rows.map((row) => ({ token: row.token, pid: Number(row.pid), host: row.host, ageMs: Number(row.age_ms) }));
	}
}
