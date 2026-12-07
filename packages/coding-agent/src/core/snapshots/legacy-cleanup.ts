import { sleepFor } from "@bastani/atomic-timers";

/** The custom entry type that replaces a removed pre-0.11 snapshot entry in a session's history. */
export const LEGACY_SNAPSHOT_TOMBSTONE_TYPE = "atomic.snapshot.removed";

/**
 * The single entry type tag classified as legacy 0.10.31 snapshot data.
 * Only `isLegacySnapshotEntry` and the lazy SQL sweeper reference this constant.
 */
export const LEGACY_SNAPSHOT_ENTRY_TYPE = "worktree_snapshot";

/**
 * Mixed-version quiet window: the background sweep replaces a session's old entries only once a look at least this long
 * after the session's mark finds it unchanged: on PostgreSQL on the server's clock; on SQLite and in JSONL stores on the
 * machine's clock, with two looks of one process at least {@link LEGACY_SWEEP_LOOK_INTERVAL_MS} apart on its monotonic
 * clock also finding it unchanged.
 */
export const LEGACY_SWEEP_QUIET_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The background pass interval: on SQLite, where the quiet window is measured on the machine's clock, two looks that find
 * a session unchanged must also lie at least this long apart on one process's monotonic clock, so a step of the clock
 * can't clear a session used minutes ago.
 */
export const LEGACY_SWEEP_LOOK_INTERVAL_MS = 15 * 60 * 1000;

/** Default grace period (seconds) before Phase 2 deletes an unreferenced legacy blob row. */
export const LEGACY_BLOB_GRACE_SECONDS = 3600;

export interface LegacyTombstoneEntry {
	readonly type: "custom";
	readonly id: string;
	readonly parentId: string | null;
	readonly timestamp: string;
	readonly customType: typeof LEGACY_SNAPSHOT_TOMBSTONE_TYPE;
}

export function isLegacySnapshotEntry(entry: unknown): boolean {
	return (
		typeof entry === "object" &&
		entry !== null &&
		(entry as { readonly type?: unknown }).type === LEGACY_SNAPSHOT_ENTRY_TYPE
	);
}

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

export interface LegacyEntryRow {
	readonly sessionId: string;
	readonly seq: number;
	readonly id: string;
	readonly parentId: string | null;
	readonly timestamp: string;
	/**
	 * The row as it was read: its entry id, stored JSON and chunk count, and for a chunked entry the full JSON its chunks
	 * held (null when they were gone). The entry is replaced only while the row and its chunks still hold exactly these,
	 * so an entry written in its place since is left as it is.
	 */
	readonly stored?: {
		readonly entryId: string;
		readonly json: string;
		readonly chunks: number;
		readonly chunkedJson?: string | null;
	};
}

export interface LegacySessionEntriesPage {
	readonly entries: readonly LegacyEntryRow[];
	readonly nextAfterSeq: number | null;
}

/** Where the background sweep stands, as the database records it. */
export interface LegacySweepState {
	/** False when the database has no old progress table, so the sweep keeps its place in this process only. */
	readonly persisted: boolean;
	/** The walk of the entries table in progress: when it began on the database clock, where it is, what it left. */
	readonly cycle?: { readonly startedAt: number; readonly cursor: number; readonly skipped: number };
	/** The last walk that reached the end without leaving any old entry in place. */
	readonly clean?: { readonly startedAt: number; readonly completedAt: number };
	/** Whether any old blob, chunk, index, run or carried row is still stored. */
	readonly leftovers: boolean;
}

export interface LegacyCyclePage {
	readonly scannedRows: number;
	readonly tombstonedEntries: number;
	readonly skippedEntries: number;
	/** Sessions whose own old entries this page replaced; `touchedSessionIds` adds the forks whose revision moved. */
	readonly tombstonedSessionIds: readonly string[];
	readonly touchedSessionIds: readonly string[];
	readonly cycleEnded: boolean;
	readonly clean: boolean;
}

export interface LegacySweepSqlAdapter {
	readonly dialect: "sqlite" | "postgres";
	transaction<T>(fn: (tx: LegacySweepSqlTx) => Promise<T>): Promise<T>;
	readState(): Promise<LegacySweepState>;
	scanCyclePage(options: {
		readonly pageSize: number;
		/**
		 * How long, in whole seconds, a look finding a session unchanged must come after the session's mark before its old
		 * entries are replaced: on the server's clock on PostgreSQL, on `nowMs` on SQLite.
		 */
		readonly quietWindowSeconds: number;
		/** This machine's time, which SQLite measures the window with (PostgreSQL uses the server's). */
		readonly nowMs: number;
		/** SQLite: how long two looks finding a session unchanged must lie apart on this process's monotonic clock. */
		readonly lookIntervalMs: number;
		/** At most this many old entries replaced in one transaction; the page ends after the last of them. */
		readonly maxEntries?: number;
	}): Promise<LegacyCyclePage>;
	deleteUnreferencedBlobs(options: { readonly cutoffSeconds: number; readonly limit: number }): Promise<number>;
	clearLeftoversWhenNoOldEntries(): Promise<boolean>;
	tryAcquireCollectionLease?(ownerId: string, ttlSeconds: number): Promise<boolean>;
	releaseCollectionLease?(ownerId: string): Promise<void>;
}

export interface LegacySweepSqlTx {
	selectLegacyEntriesAfter(sessionId: string, afterSeq: number, scanLimit: number): Promise<LegacySessionEntriesPage>;
	/** How many of `rows` were replaced, and the sessions whose cached state was reset. */
	tombstoneEntries(
		sessionId: string,
		rows: readonly LegacyEntryRow[],
	): Promise<{ readonly replaced: number; readonly touchedIds: readonly string[] }>;
}

export interface LegacySqlSweepResult {
	readonly tombstonedEntries: number;
	readonly sessionsTouched: number;
	readonly deletedBlobs: number;
	readonly touchedSessionIds?: readonly string[];
	/** Rows of the entries table the background pass read. */
	readonly scannedRows?: number;
	/** True once a pass finds no old snapshot data left and no longer reads the entries table. */
	readonly done?: boolean;
	/** SQLite stores: free space inside the file that `atomic storage cleanup` would return to the disk. */
	readonly reclaimableBytes?: number;
	/** SQLite stores: where the file is, for the notice about that space. */
	readonly storeLocation?: string;
	readonly epoch?: string;
	readonly skippedReason?: "lock-unavailable" | "within-quiet-window" | "no-legacy-entries";
}

export interface LegacyBackgroundSweepOptions {
	/**
	 * This machine's wall clock, which SQLite and JSONL stores measure the quiet window with between a session's mark and
	 * a later look (default `Date.now()`). PostgreSQL measures it on the server's clock and doesn't read it.
	 */
	readonly nowMs?: number;
	readonly quietWindowMs?: number;
	/**
	 * SQLite and JSONL stores: two looks finding a session unchanged must also lie at least this long apart on this
	 * process's monotonic clock (default {@link LEGACY_SWEEP_LOOK_INTERVAL_MS}).
	 */
	readonly lookIntervalMs?: number;
	readonly graceSeconds?: number;
	/** JSONL stores: how many session files one pass may rewrite. */
	readonly maxSessions?: number;
	readonly maxBlobsPerPass?: number;
	readonly scanPageSize?: number;
	readonly maxScanPages?: number;
	/** SQL stores: at most this many old entries replaced in one transaction (default 8 on SQLite, 32 on PostgreSQL). */
	readonly maxEntriesPerTransaction?: number;
	/**
	 * SQL stores: after each of its transactions the pass waits this many times as long as the transaction took (default
	 * 1), so a session's own writes get the database at least half the time while the cleanup runs. 0 does not wait.
	 */
	readonly pauseFactor?: number;
	/** Cooperative stop signal aborted when the owning store closes so pauses wake promptly and no more work starts. */
	readonly signal?: AbortSignal;
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0 || signal?.aborted) return Promise.resolve();
	return sleepFor(ms, signal ? { signal } : undefined).catch((error) => {
		if (signal?.aborted) return;
		throw error;
	});
}

/**
 * Whole seconds a blob's `created_at` must lie before a clean walk's start for the blob to be at least `graceSeconds`
 * older than it: `created_at` holds the start of the second the blob was stored in, so one second more covers it.
 */
function collectableAge(graceSeconds: number): number {
	return graceSeconds <= 0 ? 0 : graceSeconds + 1;
}

const DEFAULT_SESSION_SCAN_LIMIT = 512;
const BLOB_DELETE_BATCH = 128;
const COLLECTION_LEASE_SECONDS = 300;

export async function sweepLegacySessionInSql(
	sql: LegacySweepSqlAdapter,
	sessionId: string,
	options: { readonly scanLimit?: number } = {},
): Promise<LegacySqlSweepResult> {
	const scanLimit = Math.max(1, options.scanLimit ?? DEFAULT_SESSION_SCAN_LIMIT);
	let tombstonedEntries = 0;
	let afterSeq = -1;
	const touched = new Set<string>();

	for (;;) {
		const outcome = await sql.transaction(async (tx) => {
			const page = await tx.selectLegacyEntriesAfter(sessionId, afterSeq, scanLimit);
			const { replaced, touchedIds } = await tx.tombstoneEntries(sessionId, page.entries);
			return { updated: replaced, nextAfterSeq: page.nextAfterSeq, touchedIds };
		});
		tombstonedEntries += outcome.updated;
		for (const id of outcome.touchedIds) touched.add(id);
		if (outcome.nextAfterSeq === null) break;
		afterSeq = outcome.nextAfterSeq;
	}

	return {
		tombstonedEntries,
		sessionsTouched: tombstonedEntries > 0 ? 1 : 0,
		deletedBlobs: 0,
		touchedSessionIds: [...touched],
	};
}

/**
 * One budgeted background pass over a SQL store. The pass walks the entries table in row order from where the last pass
 * stopped, a page per transaction, tombstoning old snapshot entries of sessions that stayed unchanged for the quiet window
 * and counting the ones it leaves. A session is quiet when two looks, at least the quiet window apart on the database
 * clock, found its latest entry, its recorded modification time, and those of the forks that read it unchanged: times
 * the sessions record come from the clocks of the machines that wrote them, so they only ever tell that something may
 * have changed. A walk that reaches the end without leaving any is clean: every old entry that existed
 * when it began is gone, and an older build that writes one later refreshes the blobs it names first, so blobs stored
 * at least the grace period before that walk began, and named by no record, run or carried reference, are deleted in
 * batches, each blob re-checked by its own delete. After a clean walk the next one reads only rows added since, so once
 * nothing old is stored a pass reads only new rows.
 */
export async function sweepLegacySnapshotsBackgroundInSql(
	sql: LegacySweepSqlAdapter,
	options: LegacyBackgroundSweepOptions = {},
): Promise<LegacySqlSweepResult> {
	const quietWindowMs = options.quietWindowMs ?? LEGACY_SWEEP_QUIET_WINDOW_MS;
	const graceSeconds = options.graceSeconds ?? LEGACY_BLOB_GRACE_SECONDS;
	const maxBlobsPerPass = options.maxBlobsPerPass ?? 1024;
	const scanPageSize = Math.max(1, options.scanPageSize ?? 512);
	const maxScanPages = options.maxScanPages ?? 64;
	const maxEntries = options.maxEntriesPerTransaction ?? (sql.dialect === "sqlite" ? 8 : 32);
	const pauseFactor = Math.max(0, options.pauseFactor ?? 1);
	const signal = options.signal;
	const timed = async <T>(work: () => Promise<T>): Promise<T> => {
		const started = performance.now();
		const value = await work();
		await pause((performance.now() - started) * pauseFactor, signal);
		return value;
	};

	let tombstonedEntries = 0;
	let scannedRows = 0;
	let endedClean = false;
	const touched = new Set<string>();
	const sessionsWithTombstones = new Set<string>();
	const quietWindowSeconds = Math.max(0, Math.ceil(quietWindowMs / 1000));
	const nowMs = options.nowMs ?? Date.now();
	const lookIntervalMs = Math.max(0, options.lookIntervalMs ?? LEGACY_SWEEP_LOOK_INTERVAL_MS);
	const abortedResult = (deletedBlobs: number): LegacySqlSweepResult => ({
		tombstonedEntries,
		sessionsTouched: sessionsWithTombstones.size,
		deletedBlobs,
		touchedSessionIds: [...touched],
		scannedRows,
		done: false,
	});
	for (let page = 0; page < maxScanPages; page += 1) {
		if (signal?.aborted) return abortedResult(0);
		const step = await timed(() =>
			sql.scanCyclePage({ pageSize: scanPageSize, quietWindowSeconds, nowMs, lookIntervalMs, maxEntries }),
		);
		scannedRows += step.scannedRows;
		tombstonedEntries += step.tombstonedEntries;
		for (const id of step.touchedSessionIds) touched.add(id);
		for (const id of step.tombstonedSessionIds) sessionsWithTombstones.add(id);
		if (signal?.aborted) return abortedResult(0);
		if (step.cycleEnded) {
			endedClean = step.clean;
			break;
		}
	}

	let deletedBlobs = 0;
	if (signal?.aborted) return abortedResult(0);
	const state = await sql.readState();
	if (signal?.aborted) return abortedResult(0);
	if (state.clean !== undefined && state.leftovers && maxBlobsPerPass > 0) {
		const ownerId = `legacy-sweep-${process.pid}-${crypto.randomUUID()}`;
		const leaseHeld = sql.tryAcquireCollectionLease
			? await sql.tryAcquireCollectionLease(ownerId, COLLECTION_LEASE_SECONDS)
			: true;
		if (leaseHeld) {
			try {
				const cutoffSeconds = state.clean.startedAt - collectableAge(graceSeconds);
				while (deletedBlobs < maxBlobsPerPass && !signal?.aborted) {
					const limit = Math.min(BLOB_DELETE_BATCH, maxBlobsPerPass - deletedBlobs);
					const deleted = await timed(() => sql.deleteUnreferencedBlobs({ cutoffSeconds, limit }));
					deletedBlobs += deleted;
					if (deleted < limit) break;
				}
				if (!signal?.aborted) await sql.clearLeftoversWhenNoOldEntries();
			} finally {
				if (sql.releaseCollectionLease) {
					await sql.releaseCollectionLease(ownerId).catch(() => {});
				}
			}
		}
	}

	if (signal?.aborted) return abortedResult(deletedBlobs);
	const after = await sql.readState();
	return {
		tombstonedEntries,
		sessionsTouched: sessionsWithTombstones.size,
		deletedBlobs,
		touchedSessionIds: [...touched],
		scannedRows,
		done: endedClean && !after.leftovers,
	};
}
