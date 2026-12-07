import { constants as fileAccess } from "node:fs";
import { access, stat, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { SqliteDatabase, SqliteExecutor, SqliteRow } from "./database.js";
import { databaseRealPath } from "./database-real-path.js";
import { postgresDialect } from "./dialect.js";
import { fileIdentityAsync } from "./file-identity.js";
import * as nodeSqlite from "./node-sqlite.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { POSTGRES_STORAGE_IDENTIFIER_SUFFIXES } from "./prefix.js";
import { type StoreFolderRefusal, storeFolderRefusal } from "./store-folder.js";

/**
 * The store-lock helpers of `node-sqlite.ts` this module adds to it, which the copies earlier releases loaded lack: a
 * process an in-place update caught holds those copies, where a named import would fail to link. Without them a
 * rewrite is refused as on a system without file locks, and no other process is named.
 */
const storeLocks: Partial<Pick<typeof nodeSqlite, "sqliteWriterProcesses" | "takeExclusiveSqliteOpenLock">> =
	nodeSqlite;
const writerProcesses = (path: string): Promise<number[]> =>
	storeLocks.sqliteWriterProcesses?.(path) ?? Promise.resolve([]);

/** What a removal step of `atomic storage cleanup` works on: the session store's database and its tables' prefix. */
export interface StorageCleanupContext {
	readonly database: SqliteDatabase;
	readonly prefix: string;
}

/**
 * Data `atomic storage cleanup` removes before it returns free space to the disk. `plan` only reads: it says what `run`
 * would remove, for `--dry-run`. `run` removes it in bounded transactions, so a cleanup stopped at any point leaves a
 * valid store, and never removes anything a running session or a snapshot can still read. Steps run while sessions
 * keep the store open.
 */
export interface StorageCleanupStep {
	/** What the step removes, as the report names it. */
	readonly label: string;
	/** The name of a step the report describes in its own words, and its JSON names: see `atomic storage cleanup`. */
	readonly key?: "trimmedToolOutput";
	plan(context: StorageCleanupContext): Promise<StorageCleanupStepResult>;
	run(context: StorageCleanupContext): Promise<StorageCleanupStepResult>;
}

/** What a step removed, or would remove. */
export interface StorageCleanupStepResult {
	/** How many items. */
	readonly count: number;
	/** About how many bytes they took. */
	readonly bytes?: number;
	/** In how many sessions. */
	readonly sessions?: number;
	/** How many sessions the step left as they were because a running session reads them. */
	readonly inUse?: number;
}

/** The steps `atomic storage cleanup` runs, in order. */
export const STORAGE_CLEANUP_STEPS: readonly StorageCleanupStep[] = [];

/** What one step removed, or would remove in a dry run. */
export interface StorageCleanupStepReport extends StorageCleanupStepResult {
	readonly label: string;
	readonly key?: StorageCleanupStep["key"];
}

/** Runs `steps` in order, or only plans them in a dry run. */
export async function runStorageCleanupSteps(
	steps: readonly StorageCleanupStep[],
	context: StorageCleanupContext,
	dryRun: boolean,
): Promise<StorageCleanupStepReport[]> {
	const reports: StorageCleanupStepReport[] = [];
	for (const step of steps) {
		const result = dryRun ? await step.plan(context) : await step.run(context);
		reports.push({ label: step.label, ...(step.key === undefined ? {} : { key: step.key }), ...result });
	}
	return reports;
}

/** SQLite's `auto_vacuum` modes, as `PRAGMA auto_vacuum` reads them. */
const AUTO_VACUUM_FULL = 1;
const AUTO_VACUUM_INCREMENTAL = 2;

/** How a SQLite file uses its pages. */
export interface SqliteSpace {
	readonly pageSize: number;
	readonly pageCount: number;
	/** Pages the file keeps for reuse that hold no data. */
	readonly freePages: number;
	/** 0 none, 1 full, 2 incremental. */
	readonly autoVacuum: number;
}

export async function readSqliteSpace(database: SqliteExecutor): Promise<SqliteSpace> {
	const number = async (pragma: string) => {
		const row = await database.get<SqliteRow>(`PRAGMA ${pragma}`);
		return Number(row?.[pragma] ?? 0);
	};
	return {
		pageSize: await number("page_size"),
		pageCount: await number("page_count"),
		freePages: await number("freelist_count"),
		autoVacuum: await number("auto_vacuum"),
	};
}

/** How much of a SQLite file is free pages, which only a cleanup returns to the file system. */
export async function reclaimableSqliteBytes(database: SqliteDatabase): Promise<number> {
	const { freePages, pageSize } = await readSqliteSpace(database);
	return freePages * pageSize;
}

/** Free pages one online step returns at most: 8 MB at SQLite's default 4 KB pages. */
export const ONLINE_STEP_PAGES = 2048;
/**
 * How long one online step aims to hold the write lock, which a session's write may wait for: steps start small and
 * double or halve their pages to stay near it, since how long moving a page takes depends on the disk and on where the
 * page is. With 2048 pages a step, steps came about 210 ms apart on a cloud SSD that sustains 150 MB/s.
 */
const ONLINE_STEP_TARGET_MS = 20;
const ONLINE_FIRST_STEP_PAGES = 64;
/** The pause after each online step, which lets other writers take the write lock before the next step. */
const ONLINE_STEP_PAUSE_MS = 5;
/** How long online steps wait for a moment no other writer wants the lock, before they stop and leave the rest. */
const ONLINE_BUSY_LIMIT_MS = 10_000;
const ONLINE_BUSY_PAUSE_MS = 20;

/** Options of {@link reclaimFreePagesIncrementally}. */
export interface IncrementalReclaimOptions {
	/** Free pages to return at most; all of them when omitted. */
	readonly maxPages?: number;
	/** Free pages one step returns at most; {@link ONLINE_STEP_PAGES} when omitted. Steps are sized to hold the lock for about 20 ms. */
	readonly stepPages?: number;
	/** Stops before the next step once aborted; each finished step stays done. */
	readonly signal?: AbortSignal;
	/** How long steps wait for a moment no other writer wants the lock before they stop; 10 seconds when omitted. */
	readonly busyLimitMs?: number;
	/** Called after each step with the pages returned so far and the free pages there were at the start. */
	readonly onProgress?: (progress: { readonly freedPages: number; readonly totalPages: number }) => void;
}

/**
 * Returns the free pages of a SQLite file in incremental auto-vacuum mode to the file system while other connections
 * keep it open: each step is one write transaction of `PRAGMA incremental_vacuum` of at most `stepPages` pages, sized to
 * hold the write lock for about `ONLINE_STEP_TARGET_MS`, then a checkpoint that never waits, which copies the step into
 * the file here rather than in a session's next write, and a short pause. A step runs only when no writer of this process or another waits for
 * the lock (`tryMaintenance`, where the database has it), so sessions never wait behind it. The file shrinks when a
 * checkpoint has copied every step into it. Does nothing for a file in another mode. Stops after `maxPages`, when no
 * free page is left, when `signal` aborts, or when other writers keep the lock busy for `busyLimitMs`, and says which.
 *
 * @example
 * const { freedPages, pageSize } = await reclaimFreePagesIncrementally(database, { maxPages: 4096 });
 */
export async function reclaimFreePagesIncrementally(
	database: SqliteDatabase,
	{
		maxPages = Number.POSITIVE_INFINITY,
		stepPages = ONLINE_STEP_PAGES,
		signal,
		onProgress,
		busyLimitMs = ONLINE_BUSY_LIMIT_MS,
	}: IncrementalReclaimOptions = {},
): Promise<IncrementalReclaim> {
	const { autoVacuum, pageSize, freePages: totalPages } = await readSqliteSpace(database);
	if (autoVacuum !== AUTO_VACUUM_INCREMENTAL) return { freedPages: 0, pageSize };
	let freedPages = 0;
	let busySince: number | undefined;
	let size = Math.max(1, Math.min(ONLINE_FIRST_STEP_PAGES, stepPages));
	while (freedPages < maxPages && signal?.aborted !== true) {
		const pages = Math.max(1, Math.min(size, maxPages - freedPages));
		let freed = 0;
		let stepMs = 0;
		const step = async (tx: SqliteExecutor) => {
			const started = performance.now();
			const before = (await readSqliteSpace(tx)).freePages;
			if (before === 0) return;
			await tx.exec(`PRAGMA incremental_vacuum(${pages})`);
			freed = before - (await readSqliteSpace(tx)).freePages;
			stepMs = performance.now() - started;
		};
		if (database.tryMaintenance === undefined) await database.transaction(step);
		else if (!(await database.tryMaintenance(step))) {
			busySince ??= performance.now();
			if (performance.now() - busySince > busyLimitMs) return { freedPages, pageSize, stopped: "busy" };
			await new Promise((resolve) => setTimeout(resolve, ONLINE_BUSY_PAUSE_MS));
			continue;
		}
		busySince = undefined;
		if (freed <= 0) break;
		freedPages += freed;
		if (stepMs > ONLINE_STEP_TARGET_MS * 1.5) size = Math.max(1, Math.floor(size / 2));
		else if (stepMs < ONLINE_STEP_TARGET_MS / 2) size = Math.min(stepPages, size * 2);
		onProgress?.({ freedPages, totalPages });
		await database.all("PRAGMA wal_checkpoint(PASSIVE)");
		await new Promise((resolve) => setTimeout(resolve, ONLINE_STEP_PAUSE_MS));
	}
	return signal?.aborted === true ? { freedPages, pageSize, stopped: "aborted" } : { freedPages, pageSize };
}

/** What {@link reclaimFreePagesIncrementally} returned to the file system, and why it stopped early, if it did. */
export interface IncrementalReclaim {
	readonly freedPages: number;
	readonly pageSize: number;
	/** `busy`: other writers kept the lock for `busyLimitMs`; `aborted`: `signal` aborted. Absent when it finished. */
	readonly stopped?: "busy" | "aborted";
}

/** One directory a rewrite writes into, the space it needs there, and the space free there. */
export interface DiskNeed {
	/** What the rewrite writes there: the store's write-ahead log, SQLite's temporary file, or both. */
	readonly role: "store" | "temporary" | "both";
	readonly directory: string;
	readonly needBytes: number;
	readonly freeBytes: number;
}

/** A directory with its file system's free space and its device, which tells whether two directories share it. */
export interface DiskPlace {
	readonly directory: string;
	readonly device: number;
	readonly freeBytes: number;
}

const MEBIBYTE = 1024 * 1024;
/** What a rewrite needs per copy of a store's data beyond the data itself: a tenth of it, and 64 MB. */
const COPY_MARGIN_FRACTION = 0.1;
const COPY_MARGIN_BYTES = 64 * MEBIBYTE;

/**
 * The free space a one-time rewrite of a store with `liveBytes` of data needs: one copy in SQLite's temporary
 * directory, where VACUUM builds the new file, and one beside the store, where it writes that file into the
 * write-ahead log, each the data plus `COPY_MARGIN_FRACTION` and `COPY_MARGIN_BYTES`. Both copies on one file system
 * need twice that there.
 */
export function rewriteDiskNeeds(liveBytes: number, store: DiskPlace, temporary: DiskPlace): DiskNeed[] {
	const copy = Math.ceil(liveBytes * (1 + COPY_MARGIN_FRACTION)) + COPY_MARGIN_BYTES;
	if (store.device === temporary.device)
		return [{ role: "both", directory: store.directory, needBytes: 2 * copy, freeBytes: store.freeBytes }];
	return [
		{ role: "store", directory: store.directory, needBytes: copy, freeBytes: store.freeBytes },
		{ role: "temporary", directory: temporary.directory, needBytes: copy, freeBytes: temporary.freeBytes },
	];
}

async function isWritableDirectory(directory: string): Promise<boolean> {
	try {
		if (!(await stat(directory)).isDirectory()) return false;
		await access(directory, fileAccess.W_OK | fileAccess.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * The directory SQLite creates a VACUUM's temporary file in, by its own rule: on Windows the system's temporary
 * directory; elsewhere the first writable directory of `SQLITE_TMPDIR`, `TMPDIR`, `/var/tmp`, `/usr/tmp`, `/tmp` and the
 * working directory.
 */
export async function sqliteTemporaryDirectory(): Promise<string> {
	if (process.platform === "win32") return tmpdir();
	const candidates = [process.env.SQLITE_TMPDIR, process.env.TMPDIR, "/var/tmp", "/usr/tmp", "/tmp", "."];
	for (const candidate of candidates)
		if (candidate !== undefined && candidate !== "" && (await isWritableDirectory(candidate)))
			return resolve(candidate);
	return resolve(".");
}

async function diskPlace(directory: string): Promise<DiskPlace> {
	const [{ dev }, space] = await Promise.all([stat(directory), statfs(directory)]);
	return { directory, device: dev, freeBytes: space.bavail * space.bsize };
}

/** The rewrite's needs for the store at `file`, with what is free in each place. */
async function rewriteNeeds(file: string, liveBytes: number): Promise<DiskNeed[]> {
	const [store, temporary] = await Promise.all([diskPlace(dirname(file)), sqliteTemporaryDirectory().then(diskPlace)]);
	return rewriteDiskNeeds(liveBytes, store, temporary);
}

/**
 * How fast a rewrite copies a store's data, for the estimate shown before it starts. VACUUM rebuilds every table and
 * index on one thread, so a fast disk does not make it much faster: it copied a 27.7 GB session store at about
 * 42 MB/s on a local NVMe drive and at about 22 MB/s on a cloud SSD that sustains 150 MB/s.
 */
const REWRITE_FAST_BYTES_PER_SECOND = 40 * MEBIBYTE;
const REWRITE_SLOW_BYTES_PER_SECOND = 20 * MEBIBYTE;

/** How long a rewrite of a store with `liveBytes` of data may take, in seconds: on a fast disk and on a slow one. */
export interface RewriteDuration {
	readonly fastestSeconds: number;
	readonly slowestSeconds: number;
}

export function rewriteDuration(liveBytes: number): RewriteDuration {
	return {
		fastestSeconds: Math.ceil(liveBytes / REWRITE_FAST_BYTES_PER_SECOND),
		slowestSeconds: Math.ceil(liveBytes / REWRITE_SLOW_BYTES_PER_SECOND),
	};
}

/** What a one-time rewrite is about to do, said before it starts. */
export interface PlannedRewrite {
	readonly liveBytes: number;
	readonly freeBytes: number;
	readonly duration: RewriteDuration;
}

/** How a cleanup returns the space: online steps, a one-time rewrite, or nothing to return. */
export type SqliteCleanupMethod = "online" | "rewrite" | "none";

/** How a cleanup of a SQLite session store ended, besides what its removal steps did. */
export type SqliteCleanupOutcome =
	/** Nothing to clean: the file does not exist or is empty. */
	| { readonly kind: "missing" }
	/** A dry run: what a cleanup would do now. Nothing was written. */
	| {
			readonly kind: "planned";
			readonly method: SqliteCleanupMethod;
			readonly freeBytes: number;
			readonly liveBytes: number;
			/** A rewrite: its estimated duration, the other processes that have the store open now, and too little disk. */
			readonly duration?: RewriteDuration;
			readonly processes: readonly number[];
			readonly shortfall: readonly DiskNeed[];
			/** A folder on the way to the store that another account could change: a cleanup would be refused now. */
			readonly unsafeFolder?: StoreFolderRefusal;
	  }
	/** Done: the bytes the store took on disk, its file and write-ahead log, before and after. */
	| {
			readonly kind: "cleaned";
			readonly method: SqliteCleanupMethod;
			readonly beforeBytes: number;
			readonly afterBytes: number;
			/** Bytes freed inside the file that return to the disk only once a reader lets go of the old pages. */
			readonly pendingBytes: number;
			/** Free space still inside the file when online steps stopped early: busy writers or an abort. */
			readonly remainingBytes: number;
			readonly stopped?: "busy" | "aborted";
			/** SQLite gave rows new row orders: the progress Atomic keeps by row order was started over. */
			readonly rowOrderReset: boolean;
	  }
	/** Refused before the rewrite, nothing changed: other Atomic processes have the file open. */
	| { readonly kind: "in-use"; readonly processes: readonly number[] }
	/** Refused before the rewrite, nothing changed: this system cannot tell whether the file is in use. */
	| { readonly kind: "unknown-use" }
	/** Refused before the rewrite, nothing changed: too little free disk. */
	| { readonly kind: "disk-short"; readonly shortfall: readonly DiskNeed[] }
	/** The rewrite ran out of disk and SQLite rolled it back: nothing changed. */
	| { readonly kind: "disk-full" }
	/** Refused, nothing changed: another process holds the write lock. */
	| { readonly kind: "busy" }
	/** Refused, nothing changed: the path reached another file once the lock was taken, as when a link was changed. */
	| { readonly kind: "changed" }
	/** Refused, nothing changed: another account could change the store's folder or one above it. */
	| { readonly kind: "unsafe-folder"; readonly refusal: StoreFolderRefusal };

/** How a cleanup of a SQLite session store ended, with what its removal steps did. */
export type SqliteCleanup = { readonly steps: readonly StorageCleanupStepReport[] } & SqliteCleanupOutcome;

/** How long the checkpoint after a rewrite waits for readers outside Atomic to let go of the old pages. */
const CHECKPOINT_ATTEMPTS = 10;
const CHECKPOINT_PAUSE_MS = 100;

async function sizeOf(path: string): Promise<number> {
	try {
		return (await stat(path)).size;
	} catch {
		return 0;
	}
}

/** The bytes a SQLite store takes on disk: its file and its write-ahead log. */
async function storeBytes(path: string): Promise<number> {
	return (await sizeOf(path)) + (await sizeOf(`${path}-wal`));
}

/** The messages of `error` and of the errors that caused it. */
function errorChain(error: unknown): string {
	const messages: string[] = [];
	for (let current = error; current instanceof Error && messages.length < 8; current = current.cause)
		messages.push(current.message);
	return messages.join(" | ");
}

/** The primary SQLite result code of `error` or of an error that caused it. */
function sqliteCode(error: unknown): number | undefined {
	for (let current = error, depth = 0; current !== undefined && depth < 8; depth += 1) {
		const code = (current as { errcode?: unknown } | null)?.errcode;
		if (typeof code === "number") return code & 0xff;
		current = (current as { cause?: unknown } | null)?.cause;
	}
	return undefined;
}

function isBusy(error: unknown): boolean {
	// SQLITE_BUSY and SQLITE_LOCKED, with their extended codes, which keep the primary code in the low byte.
	const primary = sqliteCode(error);
	if (primary === 5 || primary === 6) return true;
	return /database is locked|database table is locked|SQLITE_BUSY/i.test(errorChain(error));
}

/** SQLITE_FULL: the disk filled up, and SQLite rolled the statement back. */
function isDiskFull(error: unknown): boolean {
	return sqliteCode(error) === 13 || /database or disk is full|SQLITE_FULL/i.test(errorChain(error));
}

/**
 * Row count, sum and largest row order of every entries table. Atomic keeps the progress of the cleanup of snapshot
 * data from older versions, and of the entry-links backfill, by the row order of that table. VACUUM keeps the row orders
 * of a table with an index, as that one has, and renumbers those of a table with none; a rewrite compares this before
 * and after all the same.
 */
async function rowOrderFingerprint(database: SqliteDatabase): Promise<string> {
	const tables = await database.all<SqliteRow & { name: string }>(
		"SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND wr = 0 AND name LIKE '%session\\_entries' ESCAPE '\\' ORDER BY name",
	);
	const parts: string[] = [];
	for (const { name } of tables) {
		const quoted = `"${name.replaceAll('"', '""')}"`;
		const row = await database.get<SqliteRow & { n: number; total: number; top: number }>(
			`SELECT count(*) AS n, total(rowid) AS total, coalesce(max(rowid), 0) AS top FROM ${quoted}`,
		);
		parts.push(`${name}:${row?.n}:${row?.total}:${row?.top}`);
	}
	return parts.join("|");
}

/**
 * Starts over the progress Atomic keeps by row order, after SQLite gave rows new ones: the place of the cleanup of
 * snapshot data from older versions, and an entry-links backfill that has not finished. Both read again from the
 * first row, which changes nothing that is already right.
 */
async function resetRowOrderProgress(database: SqliteDatabase): Promise<void> {
	const tables = await database.all<SqliteRow & { name: string }>(
		"SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name LIKE '%snapshot_index_sources'",
	);
	for (const { name } of tables) {
		const quoted = `"${name.replaceAll('"', '""')}"`;
		await database.transaction(async (tx) => {
			await tx.run(`DELETE FROM ${quoted} WHERE source LIKE 'atomic-legacy-sweep:%'`);
			await tx.run(
				`UPDATE ${quoted} SET backfilled_through = 0 WHERE source = 'session-entries' AND backfilled_through < watermark`,
			);
		});
	}
}

/**
 * Empties the write-ahead log into the file and truncates it, once and without waiting: a checkpoint that truncates
 * holds back other writers while it waits for readers, so with sessions open it gives up at once instead. The log a
 * session still reads stays for the store's next checkpoint.
 */
async function truncateLogWithoutWaiting(database: SqliteDatabase): Promise<void> {
	const timeout = Number((await database.get<SqliteRow>("PRAGMA busy_timeout"))?.timeout ?? 0);
	await database.exec("PRAGMA busy_timeout=0");
	try {
		await database.all("PRAGMA wal_checkpoint(TRUNCATE)");
	} finally {
		await database.exec(`PRAGMA busy_timeout=${timeout}`);
	}
}

/** Empties the write-ahead log into the file and truncates it; false while a reader still uses the old pages. */
async function truncateLog(database: SqliteDatabase): Promise<boolean> {
	for (let attempt = 0; attempt < CHECKPOINT_ATTEMPTS; attempt += 1) {
		const [row] = await database.all<SqliteRow & { busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)");
		if (Number(row?.busy ?? 0) === 0) return true;
		await new Promise((resolve) => setTimeout(resolve, CHECKPOINT_PAUSE_MS));
	}
	return false;
}

/** Options of {@link cleanUpSqliteStore}. */
export interface SqliteCleanupOptions {
	/** Only report what a cleanup would do: nothing is written. */
	readonly dryRun?: boolean;
	/** The prefix of the session store's tables, for the removal steps. */
	readonly prefix?: string;
	/** The removal steps; {@link STORAGE_CLEANUP_STEPS} when omitted. */
	readonly steps?: readonly StorageCleanupStep[];
	/** Called once a one-time rewrite has passed its checks, before it starts. */
	readonly onRewrite?: (rewrite: PlannedRewrite) => void;
	/** Called after each online step; see {@link IncrementalReclaimOptions.onProgress}. */
	readonly onProgress?: IncrementalReclaimOptions["onProgress"];
	/** Stops the online steps before the next one once aborted. A rewrite that started runs to its end. */
	readonly signal?: AbortSignal;
	/** See {@link IncrementalReclaimOptions.busyLimitMs}. */
	readonly busyLimitMs?: number;
}

/** The file `path` leads to, links resolved: SQLite keeps the write-ahead log beside it. */
async function storeFile(path: string): Promise<string> {
	try {
		return await databaseRealPath(path);
	} catch {
		return resolve(path);
	}
}

/** The size and change time of the file and of its write-ahead log: what a write to the store changes. */
async function storeFileStates(file: string): Promise<string> {
	const state = async (path: string) => {
		try {
			const { size, mtimeNs, ctimeNs } = await stat(path, { bigint: true });
			return `${size}:${mtimeNs}:${ctimeNs}`;
		} catch {
			return "none";
		}
	};
	return `${await state(file)}|${await state(`${file}-wal`)}`;
}

/**
 * Runs `read` on a read-only connection to the SQLite file `file` (links resolved) that leaves no file behind. With an
 * empty or missing write-ahead log it reads the file immutably, which creates no `-wal` or `-shm`. Since an immutable
 * read assumes the file does not change, it reads again on an ordinary read-only connection when the file or its log
 * changed while it read, or the read failed: a writer started meanwhile, so the log and its index are there.
 */
async function readStore<T>(file: string, read: (database: SqliteDatabase) => Promise<T>): Promise<T> {
	const before = await storeFileStates(file);
	if ((await sizeOf(`${file}-wal`)) === 0) {
		let database: SqliteDatabase | undefined;
		try {
			database = await openNodeSqliteDatabase(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
			const result = await read(database);
			await database.close();
			database = undefined;
			if ((await storeFileStates(file)) === before) return result;
		} catch {
			// Read again below, as a reader of a store that a writer uses.
		} finally {
			await database?.close();
		}
	}
	const database = await openNodeSqliteDatabase(file, { readOnly: true });
	try {
		return await read(database);
	} finally {
		await database.close();
	}
}

/**
 * A connection that can write to `file` (links resolved), confirmed to be the file whose identity the cleanup recorded
 * before it planned: undefined, with nothing configured or written, when another file has taken its place.
 */
async function openPlannedFile(file: string, identity: string | undefined): Promise<SqliteDatabase | undefined> {
	if (identity === undefined || (await fileIdentityAsync(file)) !== identity) return undefined;
	try {
		return await openNodeSqliteDatabase(existingFileUri(file), { expectedFile: { target: file, file: identity } });
	} catch (error) {
		if (/no longer the file this open expects/.test(errorChain(error))) return undefined;
		// Removed meanwhile: an open that only opens an existing file can't open it, and creates none.
		if (sqliteCode(error) === 14 || (await fileIdentityAsync(file)) !== identity) return undefined;
		throw error;
	}
}

/** `file` as a SQLite URI that opens it for reading and writing only if it exists: SQLite creates no file for it. */
function existingFileUri(file: string): string {
	return `${pathToFileURL(file).href}?mode=rw`;
}

function shortOf(needs: readonly DiskNeed[]): DiskNeed[] {
	return needs.filter((need) => need.freeBytes < need.needBytes);
}

/**
 * Cleans up the SQLite session store at `path`: runs the removal steps, then returns the file's free pages to the file
 * system. A file in incremental auto-vacuum mode returns them in online steps while sessions keep it open (see
 * {@link reclaimFreePagesIncrementally}); when other writers keep it busy, the steps stop and the result says how much
 * is left. A file in the default mode is rewritten once with VACUUM, which also switches it to incremental mode, so
 * every later cleanup runs online. The rewrite is checked for free disk first, then holds the store's open lock
 * exclusively from before the file is opened until after it is closed, so no Atomic connection has the file open
 * meanwhile. It is refused, with nothing written, while another Atomic connection has the file open, when this system
 * cannot tell, when the disk has too little free space for it, and when the path leads to another file once the lock is
 * held. VACUUM is one transaction: stopped or out of disk, it leaves the file as it was. A dry run, and a cleanup with no
 * removal steps up to its decision, only read, with a connection that leaves no file behind. A connection outside Atomic
 * that only reads holds no open lock; a read it has in progress keeps the old pages in the write-ahead log, which the
 * result reports as `pendingBytes`.
 */
export async function cleanUpSqliteStore(path: string, options: SqliteCleanupOptions = {}): Promise<SqliteCleanup> {
	const dryRun = options.dryRun === true;
	const prefix = options.prefix ?? "";
	const removals = options.steps ?? STORAGE_CLEANUP_STEPS;
	// The file a link leads to: SQLite keeps the write-ahead log beside it, and the disk it needs is that file's.
	const file = await storeFile(path);
	const fileBefore = await sizeOf(file);
	if (fileBefore === 0) return { kind: "missing", steps: [] };
	// Who could put another database at the store's path while the cleanup writes: a process that can rename files in the
	// store's folder. Such a process either runs as this account, and could already rewrite the store directly, or is
	// root, once no other account can change that folder or one on the way to it; a store where another account can is
	// refused before anything is written. So a swap of the path and back around the cleanup's open, which the checks of
	// the path before and after the open can't see, is no privilege boundary, and the cleanup doesn't claim to defend it.
	const unsafeFolder = await storeFolderRefusal(path, file);
	if (unsafeFolder !== undefined && !dryRun) {
		return unsafeFolder === "elsewhere"
			? { kind: "changed", steps: [] }
			: { kind: "unsafe-folder", refusal: unsafeFolder, steps: [] };
	}
	const beforeBytes = await storeBytes(file);
	// The file this cleanup plans for: a rewrite runs on it, and is refused if another file has taken its place.
	const identity = await fileIdentityAsync(file);
	// Removal steps that run need a connection that writes; planning them, and deciding, only read.
	let writer: SqliteDatabase | undefined;
	let steps: StorageCleanupStepReport[];
	let space: SqliteSpace;
	let method: SqliteCleanupMethod;
	let reclaim: IncrementalReclaim | undefined;
	try {
		if (!dryRun && removals.length > 0) {
			writer = await openPlannedFile(file, identity);
			if (writer === undefined) return { kind: "changed", steps: [] };
			steps = await runStorageCleanupSteps(removals, { database: writer, prefix }, false);
			space = await readSqliteSpace(writer);
		} else {
			({ steps, space } = await readStore(file, async (database) => ({
				steps: await runStorageCleanupSteps(removals, { database, prefix }, dryRun),
				space: await readSqliteSpace(database),
			})));
		}
		method =
			space.freePages === 0 || space.autoVacuum === AUTO_VACUUM_FULL
				? "none"
				: space.autoVacuum === AUTO_VACUUM_INCREMENTAL
					? "online"
					: "rewrite";
		const liveBytes = (space.pageCount - space.freePages) * space.pageSize;
		if (dryRun) {
			const rewrite = method === "rewrite";
			return {
				kind: "planned",
				steps,
				method,
				freeBytes: space.freePages * space.pageSize,
				liveBytes,
				...(rewrite ? { duration: rewriteDuration(liveBytes) } : {}),
				processes: rewrite ? await writerProcesses(file) : [],
				shortfall: rewrite ? shortOf(await rewriteNeeds(file, liveBytes)) : [],
				...(unsafeFolder === undefined || unsafeFolder === "elsewhere" ? {} : { unsafeFolder }),
			};
		}
		if (method === "rewrite") {
			const shortfall = shortOf(await rewriteNeeds(file, liveBytes));
			if (shortfall.length > 0) return { kind: "disk-short", steps, shortfall };
		}
		if (method === "online") {
			writer ??= await openPlannedFile(file, identity);
			if (writer === undefined) return { kind: "changed", steps };
			reclaim = await reclaimFreePagesIncrementally(writer, {
				...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
				...(options.signal === undefined ? {} : { signal: options.signal }),
				...(options.busyLimitMs === undefined ? {} : { busyLimitMs: options.busyLimitMs }),
			});
			await truncateLogWithoutWaiting(writer);
			space = await readSqliteSpace(writer);
		}
	} finally {
		await writer?.close();
	}
	if (method === "rewrite")
		return { steps, ...(await rewriteSqliteStore(file, identity, beforeBytes, options.onRewrite)) };
	// The file shrinks once a checkpoint has copied every step into it; a session still reading older pages delays that.
	const shrunk = Math.max(0, fileBefore - (await sizeOf(file)));
	const freedPages = reclaim?.freedPages ?? 0;
	return {
		kind: "cleaned",
		steps,
		method,
		beforeBytes,
		afterBytes: await storeBytes(file),
		pendingBytes: Math.max(0, freedPages * space.pageSize - shrunk),
		remainingBytes: reclaim?.stopped === undefined ? 0 : space.freePages * space.pageSize,
		...(reclaim?.stopped === undefined ? {} : { stopped: reclaim.stopped }),
		rowOrderReset: false,
	};
}

type RewriteOutcome = Exclude<SqliteCleanupOutcome, { kind: "missing" | "planned" }>;

/**
 * The one-time rewrite of {@link cleanUpSqliteStore}, of `planned`, the file the cleanup checked (links resolved), under
 * its open lock held exclusively. Refused as `changed` when another file has taken that file's place (`identity`, its
 * file identity when the cleanup started), whatever a link that led to it leads to now.
 */
async function rewriteSqliteStore(
	planned: string,
	identity: string | undefined,
	beforeBytes: number,
	onRewrite: ((rewrite: PlannedRewrite) => void) | undefined,
): Promise<RewriteOutcome> {
	const lock = await storeLocks.takeExclusiveSqliteOpenLock?.(planned);
	if (lock === undefined) return { kind: "unknown-use" };
	if (lock === null) return { kind: "in-use", processes: await writerProcesses(planned) };
	try {
		// The file the lock is for, links resolved: the open below fails unless it reaches that very file.
		const file = lock.target;
		if (file !== planned || lock.file !== identity) return { kind: "changed" };
		let database: SqliteDatabase;
		try {
			database = await openNodeSqliteDatabase(existingFileUri(file), { busyTimeoutMs: 2_000, openLockHeld: lock });
		} catch (error) {
			if (isBusy(error)) return { kind: "busy" };
			if (/no longer the file whose open lock is held/.test(errorChain(error))) return { kind: "changed" };
			// Removed since the lock was taken: an open that only opens an existing file can't open it, and creates none.
			if (sqliteCode(error) === 14) return { kind: "changed" };
			throw error;
		}
		let rowOrderReset = false;
		let truncated: boolean;
		try {
			const space = await readSqliteSpace(database);
			const liveBytes = (space.pageCount - space.freePages) * space.pageSize;
			onRewrite?.({ liveBytes, freeBytes: space.freePages * space.pageSize, duration: rewriteDuration(liveBytes) });
			const before = await rowOrderFingerprint(database);
			try {
				// The mode takes effect in the rewrite: SQLite changes it from none only in a VACUUM.
				await database.exec("PRAGMA auto_vacuum=INCREMENTAL");
				await database.exec("VACUUM");
			} catch (error) {
				if (isBusy(error)) return { kind: "busy" };
				if (isDiskFull(error)) return { kind: "disk-full" };
				throw error;
			}
			if ((await rowOrderFingerprint(database)) !== before) {
				await resetRowOrderProgress(database);
				rowOrderReset = true;
			}
			truncated = await truncateLog(database);
		} finally {
			await database.close();
		}
		const afterBytes = await storeBytes(file);
		// While a reader keeps the old pages, the log holds the whole rewritten file: what returns once it is gone.
		const pendingBytes = truncated ? 0 : await sizeOf(`${file}-wal`);
		return {
			kind: "cleaned",
			method: "rewrite",
			beforeBytes,
			afterBytes,
			pendingBytes,
			remainingBytes: 0,
			rowOrderReset,
		};
	} finally {
		await lock.release();
	}
}

/** One of Atomic's tables in a PostgreSQL schema, as a cleanup reads it. */
export interface PostgresTableSpace {
	readonly name: string;
	/** The table with its indexes and TOAST data, in bytes. */
	readonly bytes: number;
	/** Rows deleted or replaced whose space VACUUM has not made reusable yet, as the server's statistics count them. */
	readonly deadRows: number;
	readonly liveRows: number;
	/** Whether this role may VACUUM it: as its owner, the database's owner, a superuser or, from PostgreSQL 17, with MAINTAIN. */
	readonly mayVacuum: boolean;
}

/**
 * Every table of the schema the database's statements run in, with its size, its dead and live rows, and whether this
 * role may VACUUM it.
 */
const POSTGRES_TABLES_SQL = `SELECT c.relname::text AS name, pg_catalog.pg_total_relation_size(c.oid)::bigint AS bytes,
	coalesce(s.n_dead_tup, 0)::bigint AS dead, coalesce(s.n_live_tup, 0)::bigint AS live,
	(pg_catalog.pg_has_role(c.relowner, 'USAGE') OR pg_catalog.pg_has_role(d.datdba, 'USAGE')
		OR CASE WHEN pg_catalog.current_setting('server_version_num')::int >= 170000
			THEN pg_catalog.has_table_privilege(c.oid, 'MAINTAIN') ELSE false END) AS may
	FROM pg_catalog.pg_class c
	JOIN pg_catalog.pg_database d ON d.datname = pg_catalog.current_database()
	LEFT JOIN pg_catalog.pg_stat_all_tables s ON s.relid = c.oid
	WHERE c.relnamespace = pg_catalog.current_schema()::regnamespace AND c.relkind IN ('r', 'm')
	ORDER BY c.relname`;

/** Atomic's tables under `prefix`, as PostgreSQL names them. */
function atomicTableNames(prefix: string): Set<string> {
	return new Set(
		POSTGRES_STORAGE_IDENTIFIER_SUFFIXES.map((suffix) => postgresDialect.identifier(`${prefix}${suffix}`)),
	);
}

/** Atomic's tables under `prefix` in the schema `database` runs its statements in. */
export async function readPostgresTables(database: SqliteDatabase, prefix: string): Promise<PostgresTableSpace[]> {
	const names = atomicTableNames(prefix);
	const rows = await database.all<
		SqliteRow & { name: string; bytes: number; dead: number; live: number; may: unknown }
	>(POSTGRES_TABLES_SQL);
	return rows
		.filter((row) => names.has(row.name))
		.map((row) => ({
			name: row.name,
			bytes: Number(row.bytes),
			deadRows: Number(row.dead),
			liveRows: Number(row.live),
			mayVacuum: row.may === true || row.may === 1 || row.may === "t",
		}));
}

/** How a cleanup of a PostgreSQL session store went. */
export interface PostgresCleanup {
	readonly steps: readonly StorageCleanupStepReport[];
	/** Atomic's tables before the cleanup. */
	readonly tables: readonly PostgresTableSpace[];
	/** Their bytes before and after; equal in a dry run. */
	readonly beforeBytes: number;
	readonly afterBytes: number;
}

/**
 * Cleans up a PostgreSQL session store: runs the removal steps, then a plain `VACUUM (ANALYZE, SKIP_LOCKED)` of each of
 * Atomic's tables under `prefix` this role may vacuum. Plain VACUUM makes the space of deleted rows reusable and
 * returns empty pages at the end of a table to the disk; it takes a lock that lets other sessions read and write
 * meanwhile, and skips a table another VACUUM or a schema change holds. It never runs VACUUM FULL, which locks each
 * table while it rewrites it. A dry run only reads.
 */
export async function cleanUpPostgresStore(
	database: SqliteDatabase,
	{
		dryRun = false,
		prefix = "",
		steps = STORAGE_CLEANUP_STEPS,
	}: { readonly dryRun?: boolean; readonly prefix?: string; readonly steps?: readonly StorageCleanupStep[] } = {},
): Promise<PostgresCleanup> {
	const reports = await runStorageCleanupSteps(steps, { database, prefix }, dryRun);
	const tables = await readPostgresTables(database, prefix);
	const beforeBytes = tables.reduce((total, table) => total + table.bytes, 0);
	if (dryRun) return { steps: reports, tables, beforeBytes, afterBytes: beforeBytes };
	for (const table of tables) {
		if (!table.mayVacuum) continue;
		await database.exec(`VACUUM (ANALYZE, SKIP_LOCKED) "${table.name.replaceAll('"', '""')}"`);
	}
	const afterBytes = (await readPostgresTables(database, prefix)).reduce((total, table) => total + table.bytes, 0);
	return { steps: reports, tables, beforeBytes, afterBytes };
}
