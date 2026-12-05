import { randomUUID } from "node:crypto";
import { open, readFile, rename, stat, unlink } from "node:fs/promises";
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

export interface LegacySweepCursor {
	readonly sessionId: string;
	readonly seq: number;
}

export interface LegacyEntryRow {
	readonly seq: number;
	readonly id: string;
	readonly parentId: string | null;
	readonly timestamp: string;
}

export interface LegacySessionEntriesPage {
	readonly entries: readonly LegacyEntryRow[];
	readonly nextBeforeSeq: number | null;
}

export interface LegacyBlobRefScanResult {
	readonly hashes: ReadonlySet<string>;
	readonly legacyCount: number;
	readonly complete: boolean;
	readonly nextCursor?: LegacySweepCursor;
}

export interface LegacySweepSqlAdapter {
	readonly dialect: "sqlite" | "postgres";
	transaction<T>(fn: (tx: LegacySweepSqlTx) => Promise<T>): Promise<T>;
	listSessionsWithLegacyEntries(options: {
		readonly modifiedBeforeIso?: string;
		readonly limit: number;
		readonly scanPageSize?: number;
		readonly maxScanPages?: number;
	}): Promise<readonly string[]>;
	hasLegacyBlobOrRunTables?(): Promise<boolean>;
	scanRemainingLegacyBlobRefs(options: {
		readonly cursor?: LegacySweepCursor;
		readonly pageSize: number;
		readonly maxPages: number;
	}): Promise<LegacyBlobRefScanResult>;
	tryAcquireCollectionLease?(ownerId: string, ttlSeconds: number): Promise<boolean>;
	releaseCollectionLease?(ownerId: string): Promise<void>;
}

export interface LegacySweepSqlTx {
	selectLegacyEntriesNewestFirst(
		sessionId: string,
		limit: number,
		options?: { readonly beforeSeq?: number; readonly scanLimit?: number },
	): Promise<LegacySessionEntriesPage>;
	rewriteEntryToTombstone(sessionId: string, seq: number, tombstoneJson: string): Promise<void>;
	clearEntryDerivedRows(sessionId: string, seqs: readonly number[]): Promise<void>;
	bumpSessionAndChildrenRevision(sessionId: string): Promise<readonly string[]>;
	collectRecentReferencedHashes?(sinceIso: string): Promise<{
		readonly hashes: ReadonlySet<string>;
		readonly legacyCount: number;
	}>;
	selectUnreferencedOldBlobs(
		olderThanIso: string,
		limit: number,
		excludedHashes: ReadonlySet<string>,
	): Promise<readonly string[]>;
	deleteBlobsByHash(hashes: readonly string[]): Promise<number>;
	clearLegacyRunTablesIfEmpty(): Promise<void>;
}

export interface LegacySqlSweepResult {
	readonly tombstonedEntries: number;
	readonly sessionsTouched: number;
	readonly deletedBlobs: number;
	readonly remainingLegacyEntries?: number;
	readonly touchedSessionIds?: readonly string[];
	readonly scanIncomplete?: boolean;
	readonly epoch?: string;
	readonly skippedReason?: "lock-unavailable" | "within-quiet-window" | "no-legacy-entries";
}

export interface LegacyBackgroundSweepOptions {
	readonly nowMs?: number;
	readonly quietWindowMs?: number;
	readonly graceSeconds?: number;
	readonly maxSessions?: number;
	readonly batchSize?: number;
	readonly maxBlobsPerPass?: number;
	readonly scanPageSize?: number;
	readonly maxScanPages?: number;
}

export async function sweepLegacySessionInSql(
	sql: LegacySweepSqlAdapter,
	sessionId: string,
	options: { readonly batchSize?: number; readonly maxBatches?: number; readonly scanLimit?: number } = {},
): Promise<LegacySqlSweepResult> {
	const batchSize = options.batchSize ?? 64;
	const maxBatches = options.maxBatches ?? 64;
	const scanLimit = options.scanLimit ?? 512;
	let tombstonedEntries = 0;
	let beforeSeq: number | undefined;
	const touched = new Set<string>();

	for (let batch = 0; batch < maxBatches; batch += 1) {
		const outcome = await sql.transaction(async (tx) => {
			const page = await tx.selectLegacyEntriesNewestFirst(sessionId, batchSize, { beforeSeq, scanLimit });
			if (page.entries.length === 0) {
				return { updated: 0, nextBeforeSeq: page.nextBeforeSeq, touchedIds: [] as readonly string[] };
			}
			const seqs: number[] = [];
			for (const row of page.entries) {
				const tombstone = tombstoneLegacyEntry({
					id: row.id,
					parentId: row.parentId,
					timestamp: row.timestamp,
				});
				await tx.rewriteEntryToTombstone(sessionId, row.seq, JSON.stringify(tombstone));
				seqs.push(row.seq);
			}
			await tx.clearEntryDerivedRows(sessionId, seqs);
			const touchedIds = await tx.bumpSessionAndChildrenRevision(sessionId);
			return { updated: page.entries.length, nextBeforeSeq: page.nextBeforeSeq, touchedIds };
		});
		tombstonedEntries += outcome.updated;
		for (const id of outcome.touchedIds) touched.add(id);
		if (outcome.nextBeforeSeq === null) break;
		beforeSeq = outcome.nextBeforeSeq;
	}

	return {
		tombstonedEntries,
		sessionsTouched: tombstonedEntries > 0 ? 1 : 0,
		deletedBlobs: 0,
		touchedSessionIds: [...touched],
	};
}

export async function sweepLegacySnapshotsBackgroundInSql(
	sql: LegacySweepSqlAdapter,
	options: LegacyBackgroundSweepOptions = {},
): Promise<LegacySqlSweepResult> {
	const nowMs = options.nowMs ?? Date.now();
	const quietWindowMs = options.quietWindowMs ?? LEGACY_SWEEP_QUIET_WINDOW_MS;
	const graceSeconds = options.graceSeconds ?? LEGACY_BLOB_GRACE_SECONDS;
	const maxSessions = options.maxSessions ?? 16;
	const batchSize = options.batchSize ?? 64;
	const maxBlobsPerPass = options.maxBlobsPerPass ?? 256;
	const scanPageSize = options.scanPageSize ?? 512;
	const maxScanPages = options.maxScanPages ?? 64;

	let tombstonedEntries = 0;
	let sessionsTouched = 0;
	const touched = new Set<string>();

	if (maxSessions > 0) {
		const modifiedBeforeIso = new Date(nowMs - quietWindowMs).toISOString();
		const sessions = await sql.listSessionsWithLegacyEntries({
			modifiedBeforeIso,
			limit: maxSessions,
			scanPageSize,
			maxScanPages,
		});

		for (const sessionId of sessions) {
			const res = await sweepLegacySessionInSql(sql, sessionId, {
				batchSize,
				maxBatches: 16,
				scanLimit: scanPageSize,
			});
			tombstonedEntries += res.tombstonedEntries;
			if (res.tombstonedEntries > 0) sessionsTouched += 1;
			for (const id of res.touchedSessionIds ?? []) touched.add(id);
		}
	}

	if (sql.hasLegacyBlobOrRunTables && !(await sql.hasLegacyBlobOrRunTables())) {
		return {
			tombstonedEntries,
			sessionsTouched,
			deletedBlobs: 0,
			touchedSessionIds: [...touched],
		};
	}

	const ownerId = `legacy-sweep-${process.pid}-${randomUUID()}`;
	let leaseHeld = false;
	if (sql.tryAcquireCollectionLease) {
		leaseHeld = await sql.tryAcquireCollectionLease(ownerId, 300);
		if (!leaseHeld) {
			return {
				tombstonedEntries,
				sessionsTouched,
				deletedBlobs: 0,
				touchedSessionIds: [...touched],
			};
		}
	}

	let deletedBlobs = 0;
	let remainingLegacyEntries: number | undefined;
	let scanIncomplete = false;
	try {
		const scanStartedIso = new Date(Math.min(Date.now(), nowMs) - 5_000).toISOString();
		const scan = await sql.scanRemainingLegacyBlobRefs({
			pageSize: scanPageSize,
			maxPages: maxScanPages,
		});
		if (!scan.complete) {
			scanIncomplete = true;
		} else {
			const olderThanIso = new Date(nowMs - graceSeconds * 1000).toISOString();
			const phase2 = await sql.transaction(async (tx) => {
				const referenced = new Set(scan.hashes);
				let remaining = scan.legacyCount;
				if (tx.collectRecentReferencedHashes) {
					const recent = await tx.collectRecentReferencedHashes(scanStartedIso);
					for (const hash of recent.hashes) referenced.add(hash);
					if (recent.legacyCount > remaining) remaining = recent.legacyCount;
				}
				const unreferenced = await tx.selectUnreferencedOldBlobs(olderThanIso, maxBlobsPerPass, referenced);
				const deleted = unreferenced.length > 0 ? await tx.deleteBlobsByHash(unreferenced) : 0;
				if (remaining === 0) {
					await tx.clearLegacyRunTablesIfEmpty();
				}
				return { deleted, remaining };
			});
			deletedBlobs = phase2.deleted;
			remainingLegacyEntries = phase2.remaining;
		}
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
		touchedSessionIds: [...touched],
		...(scanIncomplete ? { scanIncomplete: true } : {}),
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
