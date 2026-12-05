import { randomUUID } from "node:crypto";
import { open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LEGACY_SNAPSHOT_TOMBSTONE_TYPE } from "./types.js";

/**
 * The single entry type tag classified as legacy 0.10.31 snapshot data.
 * Only `isLegacySnapshotEntry` and the lazy SQL sweeper reference this constant.
 */
export const LEGACY_SNAPSHOT_ENTRY_TYPE = "worktree_snapshot";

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
		readonly quietBeforeIso: string;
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
	tombstoneEntries(sessionId: string, rows: readonly LegacyEntryRow[]): Promise<readonly string[]>;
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
	readonly epoch?: string;
	readonly skippedReason?: "lock-unavailable" | "within-quiet-window" | "no-legacy-entries";
}

export interface LegacyBackgroundSweepOptions {
	readonly nowMs?: number;
	readonly quietWindowMs?: number;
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
}

function pause(ms: number): Promise<void> {
	return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));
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
			const touchedIds = await tx.tombstoneEntries(sessionId, page.entries);
			return { updated: page.entries.length, nextAfterSeq: page.nextAfterSeq, touchedIds };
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
 * stopped, a page per transaction, tombstoning old snapshot entries of sessions nobody used in the quiet window and
 * counting the ones it leaves. A walk that reaches the end without leaving any is clean: every old entry that existed
 * when it began is gone, and an older build that writes one later refreshes the blobs it names first, so blobs stored
 * at least the grace period before that walk began, and named by no record, run or carried reference, are deleted in
 * batches, each blob re-checked by its own delete. After a clean walk the next one reads only rows added since, so once
 * nothing old is stored a pass reads only new rows.
 */
export async function sweepLegacySnapshotsBackgroundInSql(
	sql: LegacySweepSqlAdapter,
	options: LegacyBackgroundSweepOptions = {},
): Promise<LegacySqlSweepResult> {
	const nowMs = options.nowMs ?? Date.now();
	const quietWindowMs = options.quietWindowMs ?? LEGACY_SWEEP_QUIET_WINDOW_MS;
	const graceSeconds = options.graceSeconds ?? LEGACY_BLOB_GRACE_SECONDS;
	const maxBlobsPerPass = options.maxBlobsPerPass ?? 1024;
	const scanPageSize = Math.max(1, options.scanPageSize ?? 512);
	const maxScanPages = options.maxScanPages ?? 64;
	const maxEntries = options.maxEntriesPerTransaction ?? (sql.dialect === "sqlite" ? 8 : 32);
	const pauseFactor = Math.max(0, options.pauseFactor ?? 1);
	const timed = async <T>(work: () => Promise<T>): Promise<T> => {
		const started = performance.now();
		const value = await work();
		await pause((performance.now() - started) * pauseFactor);
		return value;
	};

	let tombstonedEntries = 0;
	let scannedRows = 0;
	let endedClean = false;
	const touched = new Set<string>();
	const sessionsWithTombstones = new Set<string>();
	const quietBeforeIso = new Date(nowMs - quietWindowMs).toISOString();
	for (let page = 0; page < maxScanPages; page += 1) {
		const step = await timed(() => sql.scanCyclePage({ pageSize: scanPageSize, quietBeforeIso, maxEntries }));
		scannedRows += step.scannedRows;
		tombstonedEntries += step.tombstonedEntries;
		for (const id of step.touchedSessionIds) touched.add(id);
		for (const id of step.tombstonedSessionIds) sessionsWithTombstones.add(id);
		if (step.cycleEnded) {
			endedClean = step.clean;
			break;
		}
	}

	let deletedBlobs = 0;
	const state = await sql.readState();
	if (state.clean !== undefined && state.leftovers && maxBlobsPerPass > 0) {
		const ownerId = `legacy-sweep-${process.pid}-${randomUUID()}`;
		const leaseHeld = sql.tryAcquireCollectionLease
			? await sql.tryAcquireCollectionLease(ownerId, COLLECTION_LEASE_SECONDS)
			: true;
		if (leaseHeld) {
			try {
				const cutoffSeconds = state.clean.startedAt - collectableAge(graceSeconds);
				while (deletedBlobs < maxBlobsPerPass) {
					const limit = Math.min(BLOB_DELETE_BATCH, maxBlobsPerPass - deletedBlobs);
					const deleted = await timed(() => sql.deleteUnreferencedBlobs({ cutoffSeconds, limit }));
					deletedBlobs += deleted;
					if (deleted < limit) break;
				}
				await sql.clearLeftoversWhenNoOldEntries();
			} finally {
				if (sql.releaseCollectionLease) {
					await sql.releaseCollectionLease(ownerId).catch(() => {});
				}
			}
		}
	}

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

export interface LegacyJsonlSweepResult {
	readonly rewritten: boolean;
	readonly tombstonedEntries: number;
	readonly skippedReason?: "lock-unavailable" | "within-quiet-window" | "no-legacy-entries";
}

export async function sweepLegacySessionInJsonl(
	sessionFilePath: string,
	options: {
		readonly withExclusiveAdvisoryLock: <T>(
			fn: () => Promise<T>,
		) => Promise<{ readonly acquired: boolean; readonly value?: T }>;
		readonly quietWindowMs?: number;
		readonly nowMs?: number;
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

		// Lines are kept as the bytes they are: only old entries are replaced, so bytes that are not valid UTF-8, such
		// as a torn last line, stay as written.
		const content = await readFile(sessionFilePath);
		const marker = Buffer.from(`"${LEGACY_SNAPSHOT_ENTRY_TYPE}"`, "utf8");
		if (content.indexOf(marker) === -1) {
			return { rewritten: false, tombstonedEntries: 0, skippedReason: "no-legacy-entries" };
		}
		let tombstonedEntries = 0;
		const rewrittenParts: Buffer[] = [];
		for (let start = 0; start <= content.length; ) {
			const newline = content.indexOf(0x0a, start);
			const end = newline === -1 ? content.length : newline;
			const line = content.subarray(start, end);
			let replacement: Buffer | undefined;
			if (line.indexOf(marker) !== -1) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(line.toString("utf8"));
				} catch {
					parsed = undefined;
				}
				if (
					isLegacySnapshotEntry(parsed) &&
					typeof (parsed as { id?: unknown }).id === "string" &&
					((parsed as { parentId?: unknown }).parentId === null ||
						typeof (parsed as { parentId?: unknown }).parentId === "string") &&
					typeof (parsed as { timestamp?: unknown }).timestamp === "string"
				) {
					const raw = parsed as { id: string; parentId: string | null; timestamp: string };
					replacement = Buffer.from(JSON.stringify(tombstoneLegacyEntry(raw)), "utf8");
					tombstonedEntries += 1;
				}
			}
			rewrittenParts.push(replacement ?? line);
			if (newline === -1) break;
			rewrittenParts.push(content.subarray(newline, newline + 1));
			start = newline + 1;
		}

		if (tombstonedEntries === 0) {
			return { rewritten: false, tombstonedEntries: 0, skippedReason: "no-legacy-entries" };
		}

		const dir = dirname(sessionFilePath);
		const tmp = join(dir, `.legacy-sweep-${process.pid}-${randomUUID()}.tmp`);
		const handle = await open(tmp, "wx", 0o600);
		try {
			await handle.writeFile(Buffer.concat(rewrittenParts));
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

/**
 * The file in a JSONL session directory where the background cleanup records that every session file whose status last
 * changed (`ctime`) before `cleanBeforeMs` holds no old snapshot entry, so later passes read only files changed since.
 * A file's status time moves on every write, rename and timestamp change, so a file copied in with an old modification
 * time is still read.
 */
export const LEGACY_JSONL_SWEEP_MARKER = ".legacy-snapshot-sweep.json";

export async function readLegacyJsonlSweepMarker(directory: string): Promise<number> {
	try {
		const parsed = JSON.parse(await readFile(join(directory, LEGACY_JSONL_SWEEP_MARKER), "utf8")) as {
			cleanBeforeMs?: unknown;
		};
		return typeof parsed.cleanBeforeMs === "number" && Number.isFinite(parsed.cleanBeforeMs)
			? parsed.cleanBeforeMs
			: 0;
	} catch {
		return 0;
	}
}

export async function writeLegacyJsonlSweepMarker(directory: string, cleanBeforeMs: number): Promise<void> {
	const tmp = join(directory, `${LEGACY_JSONL_SWEEP_MARKER}.${process.pid}-${randomUUID()}.tmp`);
	try {
		await writeFile(tmp, JSON.stringify({ cleanBeforeMs }), { mode: 0o600 });
		await rename(tmp, join(directory, LEGACY_JSONL_SWEEP_MARKER));
	} catch {
		await unlink(tmp).catch(() => {});
	}
}
