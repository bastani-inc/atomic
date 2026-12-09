import { close, existsSync, type FSWatcher, open, readdirSync, statSync, unlinkSync, watch, write } from "node:fs";
import {
	lstat,
	mkdir,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	statfs,
	unlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { platform } from "node:os";
import { basename, dirname, join, resolve, win32 } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { isSharedArrayBuffer, isUint8Array } from "node:util/types";
import type * as native from "@bastani/atomic-natives";
import { memoizeAsync } from "../../utils/memoize-async.js";
import type {
	SqliteDatabase,
	SqliteExecutor,
	SqliteRow,
	SqliteStatement,
	SqliteTransactionOptions,
	SqliteValue,
	StorageDescriptor,
} from "./database.js";
import { databaseRealPath, databaseRealPathSync } from "./database-real-path.js";
import { sqliteDialect } from "./dialect.js";
import {
	payloadTooLargeKind,
	SQLITE_PAYLOAD_LIMITS,
	StorageAdapterLoadError,
	StorageConfigError,
	type StorageFailureCause,
	StorageInvalidTextError,
	StoragePayloadTooLargeError,
	StorageRollbackError,
	StorageTransactionClosedError,
	StorageUnavailableError,
	StorageUnsupportedOperationError,
	StorageWriteLockTimeoutError,
	StorageWriterQueueDegradedError,
	type StorageWriterQueueDegradedReason,
	StorageWriterQueueUnusableError,
	StoreClosedError,
} from "./errors.js";
import { fileIdentity, fileIdentityAsync } from "./file-identity.js";
import {
	connectionWaits,
	currentHoldScope,
	type FileHold,
	type FileLock,
	forgetPlans,
	type HoldScope,
	heldElsewhere,
	holdFile,
	inBacklog,
	modeOf,
	releaseHold,
	runDeferred,
	runInHold,
	runTryingFirst,
	runWhenFree,
	sqliteBusyError,
	useFileLock,
	useWrappedFile,
} from "./node-sqlite-file-gate.js";
import {
	type BeginContendedAnswer,
	type ConnectionAnswer,
	type ConnectionRequest,
	type HeldDirectoryIdentity,
	type HeldOpenHolderAnswer,
	type LeadAnswer,
	type LeadRequest,
	type ReadTransactionRequest,
	type SequenceAnswer,
	type SequenceRequest,
	STATEMENT_CACHE_SIZE,
	ThreadConnection,
} from "./node-sqlite-thread.js";
import { holdOpenDatabaseFile } from "./open-database-files.js";
import {
	MAX_SEQUENCE_REQUEST_STATEMENTS,
	offerFinish,
	offerSequences,
	type SequencedStatement,
	type SqliteSequence,
} from "./statement-sequence.js";
import { configureConnection, isSqliteBusy, switchToWriteAheadLogSync } from "./write-ahead-log.js";

/** Loaded at the first degradation only, so opening a database does not load debug output. */
const loadDebugOutput = memoizeAsync(() => import("../debug.ts"));

function reportDegradationInDebugMode(degradation: StorageWriterQueueDegradedError): void {
	const errno = (degradation.cause as { readonly code?: unknown } | undefined)?.code;
	void loadDebugOutput().then(
		({ reportDebugAsync: reportDebug }) =>
			reportDebug("storage", "writer-queue-degraded", {
				code: degradation.code,
				reason: degradation.reason,
				adapter: degradation.adapter,
				location: degradation.location,
				errno: typeof errno === "string" ? errno : undefined,
			}),
		(error: unknown) => process.emitWarning(error instanceof Error ? error : String(error)),
	);
}

/**
 * A ticket its owner has not refreshed for this long belongs to a process that died or stopped waiting. A ticket
 * refreshed this far in the future is stale too: the system clock stepped back since, or its owner stamped it from a
 * clock of its own.
 */
const TICKET_STALE_MS = 2_000;
/** Stale tickets older than this are removed by whichever writer notices them. */
const TICKET_REMOVE_AFTER_MS = 10 * TICKET_STALE_MS;
/** How often a waiting writer refreshes its ticket: well within `TICKET_STALE_MS`, even for a writer short of CPU. */
const TICKET_REFRESH_MS = TICKET_STALE_MS / 4;
const TICKET_TIME = /^(\d{15})-/;
/** Now on the database's clock, in milliseconds: the clock tickets are stamped and aged on (see `SqliteWriteQueue`). */
const DATABASE_NOW = `SELECT ${sqliteDialect.nowMs} AS now`;

/** An in-memory connection of the process's own, which the database clock is read through. */
let clockConnection: DatabaseSync | undefined;
/** node:sqlite's connection class, once an open loaded it. */
let loadedDatabaseSync: typeof DatabaseSync | undefined;

/**
 * Now on the clock SQLite reads for `unixepoch()`: the system clock, which every process shares, whatever this
 * process's own says. SQLite reads it from the operating system, not from a database file, so a connection of the
 * process's own reads the same time as every handle's, and a handle can read it after it is closed. A connection on a
 * thread of its own reads it there; this reads it on the calling thread, for a connection there and for the
 * synchronous `getWriterQueueStats`.
 */
function databaseNow(): number {
	clockConnection ??= new loadedDatabaseSync!(":memory:");
	return Number(clockConnection.prepare(DATABASE_NOW).get()!.now);
}

let ticketSequence = 0;

/**
 * A ticket named after every live one: its time is the later of now and just after the latest live ticket's, so
 * order follows arrival even when processes' clocks disagree or the clock steps back.
 */
function ticketName(live: readonly string[]): string {
	ticketSequence += 1;
	let time = Date.now();
	for (const name of live) time = Math.max(time, Number(TICKET_TIME.exec(name)?.[1] ?? 0) + 1);
	return `${String(time).padStart(15, "0")}-${process.pid}-${ticketSequence}`;
}

function isMissingFile(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * A ticket that is gone or going: Windows reports a deleted file that another process still has open (to stat or
 * touch it) as EPERM until that handle closes.
 */
function isVanishedTicket(error: unknown): boolean {
	return isMissingFile(error) || ((error as NodeJS.ErrnoException).code === "EPERM" && platform() === "win32");
}

type HeldDirectoryGuard = HeldDirectoryIdentity & { readonly held?: () => boolean };

function checkHeld(guard?: HeldDirectoryGuard): boolean {
	if (guard === undefined) return true;
	return guard.held === undefined ? true : guard.held();
}

function heldDirIdentity(guard?: HeldDirectoryGuard): HeldDirectoryIdentity | undefined {
	if (guard === undefined) return undefined;
	return { path: guard.path, identity: guard.identity };
}

/**
 * Creates a sibling side-artifact directory (`-holders`, `-writers`, `-wakes`). When `directoryHeld` is provided,
 * runs the directory-identity check and non-recursive `mkdir` together on the connection thread so a removed parent
 * directory is never recreated and no event-loop I/O is added.
 */
async function ensureSiblingDirectory(
	directory: string,
	directoryHeld?: HeldDirectoryGuard,
	heldThread?: ThreadConnection,
): Promise<void> {
	if (directoryHeld === undefined) {
		await mkdir(directory, { recursive: true });
		return;
	}
	if (!checkHeld(directoryHeld) || heldThread === undefined) throw new Error(`${dirname(directory)} was removed`);
	await heldThread.request({ kind: "heldFs", op: "mkdir", dir: heldDirIdentity(directoryHeld)!, target: directory });
	if (!checkHeld(directoryHeld)) throw new Error(`${dirname(directory)} was removed`);
}

/**
 * Writes an empty queue entry, making its directory only when it is missing, as it is the first time the database
 * is contended: a writer joining the queue makes no more round trips off the event loop than it must. When
 * `directoryHeld` is provided, checks directory identity on the connection thread immediately before mutating and
 * never unlinks `path` after hold loss, preserving any replacement directory's files.
 */
async function writeEntry(
	path: string,
	flag: "wx" | "w",
	directoryHeld?: HeldDirectoryGuard,
	heldThread?: ThreadConnection,
): Promise<void> {
	if (directoryHeld === undefined) {
		try {
			await writeFile(path, "", { flag });
		} catch (error) {
			if (!isMissingFile(error)) throw error;
			await ensureSiblingDirectory(dirname(path));
			await writeFile(path, "", { flag });
		}
		return;
	}
	if (!checkHeld(directoryHeld) || heldThread === undefined) throw new Error(`${dirname(dirname(path))} was removed`);
	await heldThread.request({
		kind: "heldFs",
		op: "writeEntry",
		dir: heldDirIdentity(directoryHeld)!,
		target: path,
		flag,
	});
	if (!checkHeld(directoryHeld)) throw new Error(`${dirname(dirname(path))} was removed`);
}

/** A queue entry and when its owner last marked it live, on the database clock. */
interface QueueEntry {
	readonly name: string;
	readonly mtimeMs: number;
}

/** A queue entry judged live: `fresh` when its owner marked it live within `TICKET_STALE_MS` on the database clock. */
interface LiveEntry {
	readonly name: string;
	readonly fresh: boolean;
}

/** When this writer first saw a ticket at its current modification time, on its own running clock. */
interface Sighting {
	readonly mtimeMs: number;
	readonly sinceRunningMs: number;
}

const TICKET_PID = /^\d{15}-(\d+)-/;

/** The queue entries of this process's writers that are waiting for the lock, by path: they are live, whatever their age. */
const waitingHere = new Set<string>();

/**
 * First come, first served for SQLite's write lock across processes. SQLite has no queue for `BEGIN IMMEDIATE`: a
 * writer that polls after `SQLITE_BUSY` loses to one that begins the moment the lock is free, and a busy process
 * can take the lock again and again while another waits for its whole deadline (#3978). A writer that has been
 * refused takes a ticket, a file named after every live ticket, in a directory next to the database; it then
 * attempts the lock only once no live older ticket is ahead of it, and a writer that arrives while tickets wait
 * queues behind them instead of overtaking. Uncontended writers only list an absent or empty directory.
 *
 * Handing the lock on does not wait for anyone to poll (#4316): each queued writer watches a release notice of its
 * own, a file named like its ticket in a directory beside the queue's (`<file>-wakes`), and the writer that lets go
 * of the lock touches the oldest live ticket's notice, so its writer attempts the lock at once. The two never
 * share a file: only a ticket's owner moves the ticket's modification time, which is what keeps it live, so a
 * notice neither keeps a dead or stopped waiter's ticket alive nor, sent late, rolls a live one back to an older
 * time. A writer also rechecks on a timer, for the releases nobody announces: a holder killed with the lock, a
 * ticket ahead whose owner died, a raw SQLite client, an older Atomic.
 *
 * Tickets are stamped and aged on the database's clock, the system clock SQLite reads for `unixepoch()`, which also
 * stamps the files: every process shares it. A process's own clock can differ from it by seconds. On Windows, V8
 * extrapolates `Date.now()` from a reading of the system clock it renews once a minute, so after the system clock is
 * set (a virtual machine's time synchronization, say) a running process stays off by the step until then, and
 * processes aging tickets on their own clocks took live tickets for stale and overtook their writers (#4387).
 */
class SqliteWriteQueue {
	readonly directory: string;
	private readonly noticeDirectory: string;
	private readonly degraded: (reason: StorageWriterQueueDegradedReason, cause: unknown) => void;
	private readonly directoryHeld?: HeldDirectoryGuard;
	private readonly heldThread?: ThreadConnection;
	/** Now on the database's clock, in milliseconds, read where the connection runs. */
	readonly now: () => number | Promise<number>;
	private observedAt: number | undefined;
	/** Time this writer was seen to run while it looked at the queue; see `advance`. */
	private runningMs = 0;
	/** Each listed ticket's modification time when this writer first saw it, and its running clock then. */
	private readonly sightings = new Map<string, Sighting>();

	/** `degraded` records what the queue had to give up on without failing the transaction that met it. */
	constructor(
		databasePath: string,
		degraded: (reason: StorageWriterQueueDegradedReason, cause: unknown) => void,
		now: () => number | Promise<number>,
		directoryHeld?: HeldDirectoryGuard,
		heldThread?: ThreadConnection,
	) {
		this.directory = `${databasePath}-writers`;
		this.noticeDirectory = `${databasePath}-wakes`;
		this.degraded = degraded;
		this.now = now;
		this.directoryHeld = directoryHeld;
		this.heldThread = heldThread;
	}

	/** Marks this process as running now: time from here until its next look at the queue is time it was seen to run. */
	observe(): void {
		this.observedAt = performance.now();
	}

	/**
	 * Advances this writer's running clock to this look and returns it. Time since its last look counts up to a waiting
	 * writer's refresh, `TICKET_REFRESH_MS`; time beyond that is time this process was not seen to run, which a stall of
	 * the whole host takes from every owner alike, so it is not held against their tickets.
	 */
	private advance(): number {
		const lookedAt = performance.now();
		if (this.observedAt !== undefined) this.runningMs += Math.min(lookedAt - this.observedAt, TICKET_REFRESH_MS);
		this.observedAt = lookedAt;
		return this.runningMs;
	}

	/**
	 * Judges a queue's entries, sorted by name, on the database clock: the live ones, oldest first, and the ones
	 * abandoned long enough to remove. A ticket refreshed within `TICKET_STALE_MS` is live. A ticket of a writer in
	 * this process is live while that writer waits, and only then. A stale ticket of a process that is gone is passed
	 * over. A stale ticket of a process that still exists is passed over only once this writer has itself run for
	 * `TICKET_STALE_MS` since the ticket's last refresh, counting from when it first saw the ticket if it was stale then:
	 * a stall of the whole host is never held against a ticket until its owner had the time to refresh it after the
	 * stall, however soon this writer looks again, and a writer that starts after a stall, which saw none of it, waits
	 * as long for the tickets it finds before passing over them.
	 */
	private judge(entries: readonly QueueEntry[], now: number): { live: LiveEntry[]; abandoned: string[] } {
		const running = this.advance();
		const listed = new Set<string>();
		const live: LiveEntry[] = [];
		const abandoned: string[] = [];
		for (const entry of entries) {
			listed.add(entry.name);
			const age = Math.abs(now - entry.mtimeMs);
			const fresh = age < TICKET_STALE_MS;
			const pid = Number(TICKET_PID.exec(entry.name)?.[1]);
			if (pid === process.pid) {
				if (waitingHere.has(join(this.directory, entry.name))) live.push({ name: entry.name, fresh: true });
				else if (fresh) live.push({ name: entry.name, fresh });
				else if (age > TICKET_REMOVE_AFTER_MS) abandoned.push(entry.name);
				continue;
			}
			let sighting = this.sightings.get(entry.name);
			if (sighting?.mtimeMs !== entry.mtimeMs) {
				sighting = { mtimeMs: entry.mtimeMs, sinceRunningMs: running - (fresh ? age : 0) };
				this.sightings.set(entry.name, sighting);
			}
			if (fresh) live.push({ name: entry.name, fresh });
			else if (running - sighting.sinceRunningMs < TICKET_STALE_MS && Number.isSafeInteger(pid) && processAlive(pid))
				live.push({ name: entry.name, fresh });
			else if (age > TICKET_REMOVE_AFTER_MS) abandoned.push(entry.name);
		}
		for (const name of this.sightings.keys()) if (!listed.has(name)) this.sightings.delete(name);
		return { live, abandoned };
	}

	/** Whether the queue directory exists: an uncontended writer finds none and reads nothing more. */
	contended(): boolean {
		return existsSync(this.directory);
	}

	contendedOffLoop(): Promise<boolean> {
		return pathExists(this.directory);
	}

	/** Takes a ticket behind `live`, writing it and its notice off the event loop. */
	async join(live: readonly string[]): Promise<SqliteWriteTicket> {
		this.observe();
		const name = ticketName(live);
		const ticket = new SqliteWriteTicket(this, name, join(this.directory, name), join(this.noticeDirectory, name));
		await this.create(ticket, "wx");
		return ticket;
	}

	/**
	 * Writes the ticket's release notice, then the ticket, so a writer that finds the ticket can always touch its
	 * notice. A ticket that cannot be written takes its notice with it only while the held directory still belongs to
	 * this caller; `wx` never takes over another writer's files.
	 */
	async create(ticket: SqliteWriteTicket, flag: "wx" | "w"): Promise<void> {
		await writeEntry(ticket.noticePath, flag, this.directoryHeld, this.heldThread);
		try {
			await writeEntry(ticket.path, flag, this.directoryHeld, this.heldThread);
			waitingHere.add(ticket.path);
		} catch (error) {
			try {
				await this.unlinkEntryPath(ticket.noticePath);
			} catch (cleanup) {
				this.removalFailed(cleanup);
			}
			throw error;
		}
	}

	/** Unlinks one writer-queue path, skipping cleanup once a held directory is lost. */
	private async unlinkEntryPath(path: string): Promise<void> {
		if (this.directoryHeld === undefined) {
			await unlink(path);
			return;
		}
		if (!checkHeld(this.directoryHeld) || this.heldThread === undefined) return;
		await this.heldThread.request({
			kind: "heldFs",
			op: "unlink",
			dir: heldDirIdentity(this.directoryHeld)!,
			target: path,
		});
	}

	/** Touches a ticket file to keep it live, checking a held directory on the connection thread immediately before `utimes`. */
	async touchTicket(path: string, timeMs: number): Promise<void> {
		if (this.directoryHeld === undefined) {
			const now = new Date(timeMs);
			await utimes(path, now, now);
			return;
		}
		if (!checkHeld(this.directoryHeld) || this.heldThread === undefined)
			throw new Error(`${dirname(dirname(path))} was removed`);
		await this.heldThread.request({
			kind: "heldFs",
			op: "utimes",
			dir: heldDirIdentity(this.directoryHeld)!,
			target: path,
			timeMs,
		});
	}

	/** A ticket's notice, then the ticket: removed in that order, so no notice outlives its ticket. */
	private entryPaths(name: string): string[] {
		return [join(this.noticeDirectory, name), join(this.directory, name)];
	}

	/** Whether removing an entry has to stop at `error`; one that is not a vanished entry is recorded as degraded. */
	private removalFailed(error: unknown): boolean {
		if (isVanishedTicket(error)) return false;
		this.degraded("stale-ticket-kept", error);
		return true;
	}

	/** Removes an abandoned entry found while reading the queue. */
	removeEntry(name: string): void {
		for (const path of this.entryPaths(name)) {
			if (this.directoryHeld !== undefined && !checkHeld(this.directoryHeld)) return;
			try {
				unlinkSync(path);
			} catch (error) {
				if (this.removalFailed(error)) return;
			}
		}
	}

	/** Removes an entry off the event loop: a leaving writer's own, or an abandoned one a waiting writer found. */
	async removeEntryOffLoop(name: string): Promise<void> {
		for (const path of this.entryPaths(name)) {
			if (this.directoryHeld !== undefined && !checkHeld(this.directoryHeld)) return;
			try {
				await this.unlinkEntryPath(path);
			} catch (error) {
				if (this.removalFailed(error)) return;
			}
		}
	}

	/**
	 * Hands the turn on once this connection has let go of the write lock: touches the release notice of the oldest
	 * live ticket, which its writer watches, so that writer attempts the lock at once. A ticket that is live only
	 * because its owner has not yet had the time to refresh it (see `judge`) may belong to a writer that stopped, so the
	 * notices of the tickets behind it are touched too, up to the first one refreshed on time. The ticket itself is not
	 * touched: its modification time marks it live and only its owner moves it, so a release can neither keep a dead
	 * writer's ticket alive nor undo the owner's refresh that came after the queue was read. A ticket that left
	 * meanwhile passes the turn to the next one. `except` is the releasing writer's own ticket, still on its way out.
	 */
	async wakeNext(except?: string): Promise<void> {
		if (this.directoryHeld !== undefined && (!checkHeld(this.directoryHeld) || this.heldThread === undefined)) return;
		if (!(await this.contendedOffLoop())) return;
		const heldDir = heldDirIdentity(this.directoryHeld);
		for (const ticket of await this.liveEntriesOffLoop(except)) {
			if (this.directoryHeld !== undefined && !checkHeld(this.directoryHeld)) return;
			const target = join(this.noticeDirectory, ticket.name);
			try {
				if (heldDir !== undefined) {
					await this.heldThread!.request({
						kind: "heldFs",
						op: "utimes",
						dir: heldDir,
						target,
						timeMs: Date.now(),
					});
				} else {
					const now = new Date();
					await utimes(target, now, now);
				}
				if (ticket.fresh) return;
			} catch (error) {
				if (this.directoryHeld !== undefined && error instanceof Error && error.message.endsWith("was removed"))
					return;
				if (!isVanishedTicket(error)) throw error;
			}
		}
	}

	/** Live tickets, oldest first; see `liveTicketEntries`. */
	liveTickets(except?: string): string[] {
		return this.liveTicketEntries(except).map((ticket) => ticket.name);
	}

	/**
	 * Live tickets, oldest first; stale ones long abandoned are removed on the way. A ticket is judged on the time this
	 * writer was seen to run since it first saw it (see `judge`), so a stall of the whole host neither passes over nor
	 * removes the tickets of writers it stopped too. A queue directory or a ticket that
	 * vanishes while it is read counts as absent; any other failure to read the queue is thrown, so no caller takes a
	 * queue it cannot read for an empty one. Removing an abandoned ticket is housekeeping: it is ignored whether or not
	 * it goes, so a failure other than the ticket having vanished (another user's ticket in a shared directory, say)
	 * is recorded as degraded, once, and never fails a transaction.
	 */
	private liveTicketEntries(except?: string): LiveEntry[] {
		let names: string[];
		// Uncontended writers find no directory; checking costs a third of a failed listing, twice per transaction.
		if (!this.contended()) return [];
		try {
			names = readdirSync(this.directory);
		} catch (error) {
			if (!isMissingFile(error)) throw error;
			return [];
		}
		// An empty queue, as contention leaves it, is read without the clock.
		if (names.length === 0) return [];
		const now = databaseNow();
		const entries: QueueEntry[] = [];
		for (const name of names.sort()) {
			if (name === except) continue;
			try {
				entries.push({ name, mtimeMs: statSync(join(this.directory, name)).mtimeMs });
			} catch (error) {
				if (!isVanishedTicket(error)) throw error;
			}
		}
		const { live, abandoned } = this.judge(entries, now);
		for (const name of abandoned) this.removeEntry(name);
		return live;
	}

	/** Live tickets other than `except`, oldest first, read off the event loop; see `liveEntriesOffLoop`. */
	async liveTicketsOffLoop(except?: string): Promise<string[]> {
		return (await this.liveEntriesOffLoop(except)).map((entry) => entry.name);
	}

	/**
	 * Live tickets other than `except`, oldest first: read off the event loop and judged like `liveTicketEntries`.
	 * Entries are read together; the first failure in listing order that is not a vanished entry is thrown.
	 */
	private async liveEntriesOffLoop(except?: string): Promise<LiveEntry[]> {
		if (this.directoryHeld !== undefined && !checkHeld(this.directoryHeld)) return [];
		let names: string[];
		try {
			names = await readdir(this.directory);
		} catch (error) {
			if (!isMissingFile(error)) throw error;
			return [];
		}
		if (names.length === 0) return [];
		const listed = names.sort().filter((name) => name !== except);
		const read = await Promise.all(
			listed.map((name) =>
				stat(join(this.directory, name)).then(
					(found): QueueEntry => ({ name, mtimeMs: found.mtimeMs }),
					(error: unknown) => ({ name, error }),
				),
			),
		);
		const entries: QueueEntry[] = [];
		for (const entry of read) {
			if (!("error" in entry)) entries.push(entry);
			else if (!isVanishedTicket(entry.error)) throw entry.error;
		}
		const { live, abandoned } = this.judge(entries, await this.now());
		for (const name of abandoned) await this.removeEntryOffLoop(name);
		return live;
	}
}

class SqliteWriteTicket {
	private left = false;
	private readonly queue: SqliteWriteQueue;
	readonly name: string;
	readonly path: string;
	readonly noticePath: string;
	/** When this writer last marked the ticket live, on the monotonic clock. */
	private refreshed = performance.now();

	constructor(queue: SqliteWriteQueue, name: string, path: string, noticePath: string) {
		this.queue = queue;
		this.name = name;
		this.path = path;
		this.noticePath = noticePath;
	}

	/**
	 * Keeps this ticket live: refreshes it once `TICKET_REFRESH_MS` have passed since it was created or last
	 * refreshed, recreating it and its release notice in the place it had if it was removed as stale while this
	 * writer stalled. Returns whether the notice was recreated, which ends a watch on the removed one. The file work
	 * runs off the event loop.
	 */
	async keepLive(): Promise<boolean> {
		if (performance.now() - this.refreshed < TICKET_REFRESH_MS) return false;
		this.refreshed = performance.now();
		const timeMs = await this.queue.now();
		try {
			await this.queue.touchTicket(this.path, timeMs);
			return false;
		} catch (error) {
			if (!isVanishedTicket(error)) throw error;
			await this.queue.create(this, "w");
			return true;
		}
	}

	/** Whether an older live ticket is still ahead of this one, read off the event loop. */
	async behindOthers(): Promise<boolean> {
		return (await this.queue.liveTicketsOffLoop(this.name)).some((other) => other < this.name);
	}

	/** Watches this writer's release notice: anything that touches the file, as a releasing writer does. */
	watch(onUnavailable: (cause: Error) => void): ReleaseNotices {
		return new ReleaseNotices(this.noticePath, onUnavailable);
	}

	async leave(): Promise<void> {
		if (this.left) return;
		this.left = true;
		try {
			await this.queue.removeEntryOffLoop(this.name);
		} finally {
			waitingHere.delete(this.path);
		}
	}
}

/**
 * The release notices a queued writer receives while it waits: a change to its notice file, which is how the writer
 * that lets go of the lock hands it the turn. The watch starts before the writer first checks the lock. A notice that
 * arrives while the writer reads the queue or attempts the lock is kept until its next wait, which then ends at once,
 * so one sent while it checks is never lost; `clear` forgets the notices a fresh look at the queue and the lock covers.
 */
class ReleaseNotices {
	private watcher?: FSWatcher;
	private arrived = false;
	private wake?: () => void;

	constructor(path: string, onUnavailable: (cause: Error) => void) {
		try {
			const watcher = watch(path, () => {
				this.arrived = true;
				this.wake?.();
			});
			watcher.on("error", (cause: Error) => {
				this.close();
				onUnavailable(cause);
			});
			this.watcher = watcher;
		} catch (cause) {
			onUnavailable(cause as Error);
		}
	}

	get watching(): boolean {
		return this.watcher !== undefined;
	}

	/** Forgets the notices received so far: the writer is about to look at the queue and the lock afresh. */
	clear(): void {
		this.arrived = false;
	}

	/** Resolves once a notice arrives, at once if one arrived since `clear`, or after `ms`. */
	wait(ms: number): Promise<void> {
		if (this.arrived) return Promise.resolve();
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				this.wake = undefined;
				resolve();
			};
			const timer = setTimeout(done, ms);
			this.wake = done;
		});
	}

	close(): void {
		this.watcher?.close();
		this.watcher = undefined;
	}
}

let holderSequence = 0;
const HOLDER_RECORD = /^(held|want) (\d{15})\n/;

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Which process holds the write lock, for the error of a writer that gives up waiting for it. Each connection
 * records in a file of its own next to the database, named by its process, when it starts trying for the lock (before
 * its first attempt, which waits for the record to be written), when it took the lock, and that it is free once it
 * lets go or gives up; only its connection writes a record, so records never race. Nothing reads them until a writer
 * gives up: the live record taken most recently names the holder. A holder whose record does not yet say it took the
 * lock, stopped or starved right after taking it, still says it was trying for it; it is then one of the candidates the
 * writer that gives up lists, not named. A connection removes the records
 * of exited processes when it creates its own, so the killed ones do not pile up. Recording is a diagnostic: a
 * record that cannot be created, written or cleaned up never fails a transaction. The failure is recorded as a
 * degradation instead, and a writer that gives up waiting may then name no holder.
 */
class SqliteHolderRecord {
	private descriptor?: number;
	private writes: Promise<void> = Promise.resolve();
	private readonly directory: string;
	private readonly path: string;
	private readonly unavailable: (cause: unknown) => void;
	private readonly directoryHeld?: HeldDirectoryGuard;
	private readonly heldThread?: ThreadConnection;
	private workerOwned = false;

	/** `unavailable` records a failure to keep the record, or to remove an exited process's. */
	constructor(
		databasePath: string,
		unavailable: (cause: unknown) => void,
		directoryHeld?: HeldDirectoryGuard,
		heldThread?: ThreadConnection,
	) {
		this.directory = holderDirectory(databasePath);
		holderSequence += 1;
		this.path = join(this.directory, `${process.pid}-${holderSequence}`);
		this.unavailable = unavailable;
		this.directoryHeld = directoryHeld;
		this.heldThread = heldThread;
	}

	/**
	 * Creates the record off the event loop as a writable connection opens, removing exited processes' records on the
	 * way, so that taking the lock only writes to it in place. `prepared`, the directory prepared for this record's
	 * database while the connection opened (`prepareHolderDirectory`), stands for those first steps.
	 */
	async open(prepared?: Promise<HolderDirectory>): Promise<void> {
		try {
			if (this.directoryHeld !== undefined) {
				if (!checkHeld(this.directoryHeld) || this.heldThread === undefined)
					throw new Error(`${dirname(this.directory)} was removed`);
				const opened = (await this.heldThread.request({
					kind: "heldFs",
					op: "openHolder",
					dir: heldDirIdentity(this.directoryHeld)!,
					holderDir: this.directory,
					target: this.path,
				})) as HeldOpenHolderAnswer;
				this.workerOwned = true;
				for (const cause of opened.removalFailures) this.unavailable(cause);
				if (!checkHeld(this.directoryHeld)) {
					await this.closeWorkerHolder();
					throw new Error(`${dirname(this.directory)} was removed`);
				}
				return;
			}
			const directory = await (prepared ?? prepareHolderDirectory(this.directory));
			for (const cause of directory.removalFailures) this.unavailable(cause);
			if (directory.failure !== undefined) throw directory.failure;
			this.descriptor = await openFile(this.path, "w");
		} catch (cause) {
			this.unavailable(cause);
		}
	}

	/** Open descriptor for writing on the connection thread; undefined for worker-owned, closed, or degraded records. */
	fd(): number | undefined {
		return this.descriptor;
	}

	/** Records a write failure observed on the connection thread, retiring the descriptor immediately. */
	failed(cause: unknown): void {
		const descriptor = this.descriptor;
		const workerOwned = this.workerOwned;
		this.descriptor = undefined;
		this.unavailable(cause);
		if (descriptor === undefined && !workerOwned) return;
		this.writes = this.writes.then(async () => {
			if (workerOwned) await this.closeWorkerHolder();
			else if (descriptor !== undefined) await this.closeAndUnlinkDescriptor(descriptor);
		});
	}

	/**
	 * Closes a worker-opened holder descriptor exclusively on the worker thread. The parent thread never touches
	 * a worker-opened numeric descriptor (neither writes nor closes), preventing use or double-close of a reused fd.
	 */
	private async closeWorkerHolder(): Promise<void> {
		if (!this.workerOwned) return;
		this.workerOwned = false;
		if (this.heldThread === undefined) return;
		try {
			await this.heldThread.request({ kind: "heldFs", op: "closeAndUnlinkHolder" });
		} catch {
			// Worker thread already closed (its `close` handler closes any open workerHolderFile).
		}
	}

	private async closeAndUnlinkDescriptor(descriptor: number): Promise<void> {
		try {
			await closeFile(descriptor);
			await unlink(this.path);
		} catch {
			// Already gone; a leftover record of an exited process is ignored and removed by whoever reads it.
		}
	}

	/** Waits for any queued write or failure cleanup on this record to finish. */
	drain(): Promise<void> {
		return this.writes;
	}

	/** Records that this connection is about to try for the lock; written before its first attempt. */
	trying(): Promise<void> {
		return this.write(`want ${String(Date.now()).padStart(15, "0")}\n`);
	}

	held(): Promise<void> {
		return this.write(`held ${String(Date.now()).padStart(15, "0")}\n`);
	}

	free(): Promise<void> {
		return this.write(`free ${"0".repeat(15)}\n`);
	}

	/** The process, this one or another, whose record says it took the write lock most recently; see `writeLockHolder`. */
	latestHolder(): Promise<WriteLockHolder | undefined> {
		return writeLockHolder(this.directory, basename(this.path), this.directoryHeld, this.heldThread);
	}

	async close(): Promise<void> {
		await this.writes;
		await this.remove();
	}

	private async remove(): Promise<void> {
		const descriptor = this.descriptor;
		const workerOwned = this.workerOwned;
		if (descriptor === undefined && !workerOwned) return;
		this.descriptor = undefined;
		if (workerOwned) {
			await this.closeWorkerHolder();
			return;
		}
		if (descriptor !== undefined) await this.closeAndUnlinkDescriptor(descriptor);
	}

	/**
	 * Every record has the same length and is written in place, so a reader never sees a shorter, stale tail. A
	 * connection without a record, read-only or unable to create one, writes nothing. Worker-owned records route
	 * writes through the worker thread so a lost worker can never write to a reused parent descriptor.
	 */
	private write(record: string): Promise<void> {
		this.writes = this.writes.then(async () => {
			if (this.workerOwned) {
				if (this.heldThread === undefined) return;
				try {
					await this.heldThread.request({ kind: "heldFs", op: "writeHolder", record });
				} catch (cause) {
					await this.closeWorkerHolder();
					this.unavailable(cause);
				}
				return;
			}
			const descriptor = this.descriptor;
			if (descriptor === undefined) return;
			try {
				await writeFileAt(descriptor, record, 0);
			} catch (cause) {
				await this.remove();
				this.unavailable(cause);
			}
		});
		return this.writes;
	}
}

function holderDirectory(databasePath: string): string {
	return `${databasePath}-holders`;
}

export function sqliteOpenLockPath(databasePath: string): string {
	return `${databasePath}-open.lock`;
}

type NativeOpenLocks = Pick<typeof native, "tryAdvisoryLock" | "trySharedAdvisoryLock"> &
	Partial<Pick<typeof native, "tryAdvisoryLockAsync" | "trySharedAdvisoryLockAsync">>;

interface HeldOpenLock {
	readonly lock?: { release(): void };
	readonly workerThread?: ThreadConnection;
	readonly path: string;
	readonly target: string;
}

let nativeOpenLocks: NativeOpenLocks | null | undefined;
let nativeOpenLocksPath: string | null | undefined;

function openLocksModulePath(): string | null {
	if (nativeOpenLocksPath === undefined) {
		try {
			try {
				nativeOpenLocksPath = createRequire(import.meta.url).resolve("@bastani/atomic-natives");
			} catch {
				nativeOpenLocksPath = createRequire(pathToFileURL(process.execPath).href).resolve(
					"@bastani/atomic-natives",
				);
			}
		} catch {
			nativeOpenLocksPath = null;
		}
	}
	return nativeOpenLocksPath;
}

function openLocks(): NativeOpenLocks | null {
	if (nativeOpenLocks === undefined) {
		try {
			let binding: Partial<NativeOpenLocks>;
			try {
				binding = createRequire(import.meta.url)("@bastani/atomic-natives") as Partial<NativeOpenLocks>;
			} catch {
				binding = createRequire(pathToFileURL(process.execPath).href)(
					"@bastani/atomic-natives",
				) as Partial<NativeOpenLocks>;
			}
			nativeOpenLocks =
				typeof binding.tryAdvisoryLock === "function" && typeof binding.trySharedAdvisoryLock === "function"
					? (binding as NativeOpenLocks)
					: null;
		} catch {
			nativeOpenLocks = null;
		}
	}
	return nativeOpenLocks;
}

function sqliteTargetFilePath(spec: string): string | undefined {
	if (spec === "" || spec === ":memory:") return undefined;
	if (!spec.startsWith("file:")) return spec;
	const hashIndex = spec.indexOf("#");
	const withoutHash = hashIndex === -1 ? spec : spec.slice(0, hashIndex);
	const queryIndex = withoutHash.indexOf("?");
	const uriPart = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
	const queryPart = queryIndex === -1 ? "" : withoutHash.slice(queryIndex + 1);
	if (new URLSearchParams(queryPart).get("mode") === "memory") return undefined;
	const body = uriPart.slice("file:".length);
	if (body === "" || body === ":memory:") return undefined;
	if (uriPart.startsWith("file://")) {
		try {
			return fileURLToPath(uriPart);
		} catch {
			return undefined;
		}
	}
	try {
		const decoded = decodeURIComponent(body);
		if (process.platform === "win32" && /^\/[a-zA-Z]:/.test(decoded)) return decoded.slice(1);
		return resolve(decoded);
	} catch {
		return undefined;
	}
}

/**
 * Whether SQLite opens `spec` as an in-memory database: `:memory:`, `file::memory:`, or a `file:` URI whose last `mode`
 * parameter, the one SQLite applies, is `memory`. Anything else, a URI this cannot read included, may be a file.
 */
function isInMemoryDatabase(spec: string): boolean {
	if (spec === ":memory:") return true;
	if (!spec.startsWith("file:")) return false;
	const hashIndex = spec.indexOf("#");
	const withoutHash = hashIndex === -1 ? spec : spec.slice(0, hashIndex);
	const queryIndex = withoutHash.indexOf("?");
	const uriPart = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
	if (uriPart === "file::memory:") return true;
	const query = new URLSearchParams(queryIndex === -1 ? "" : withoutHash.slice(queryIndex + 1));
	return query.getAll("mode").at(-1) === "memory";
}

function isMissingOpenLockDir(error: unknown): boolean {
	if (isMissingFile(error)) return true;
	const message = error instanceof Error ? error.message : String(error);
	return /No such file or directory|cannot find the path|os error [23]\b/i.test(message);
}

function pathExists(path: string): Promise<boolean> {
	return stat(path).then(
		() => true,
		() => false,
	);
}

async function resolveOpenLockTarget(
	filePath: string,
	readOnly: boolean,
	createParent = true,
): Promise<string | undefined> {
	try {
		return await databaseRealPath(filePath);
	} catch {
		if (readOnly) return undefined;
		if (createParent) await mkdir(dirname(filePath), { recursive: true });
		try {
			return join(await realpath(dirname(filePath)), basename(filePath));
		} catch (error) {
			if (!createParent && isMissingFile(error)) return undefined;
			throw error;
		}
	}
}

async function acquireOpenLock(
	filePath: string | undefined,
	readOnly: boolean,
	busyTimeoutMs: number,
	directoryHeld?: HeldDirectoryGuard,
	heldThread?: ThreadConnection,
): Promise<HeldOpenLock | undefined> {
	const locks = openLocks();
	if (locks === null || filePath === undefined) return undefined;
	const heldDir = heldDirIdentity(directoryHeld);
	const workerNativePath = heldDir !== undefined && heldThread !== undefined ? openLocksModulePath() : null;
	const started = performance.now();
	let delay = 5;
	for (;;) {
		if (directoryHeld !== undefined && !checkHeld(directoryHeld)) throw new Error(`${dirname(filePath)} was removed`);
		const target = await resolveOpenLockTarget(filePath, readOnly, directoryHeld === undefined);
		if (target === undefined) {
			if (directoryHeld !== undefined) throw new Error(`${dirname(filePath)} was removed`);
			return undefined;
		}
		const lockPath = sqliteOpenLockPath(target);
		if (
			readOnly &&
			!(await pathExists(holderDirectory(target))) &&
			!(await pathExists(lockPath)) &&
			!(await pathExists(`${target}.lock`))
		)
			return undefined;
		if (directoryHeld !== undefined && !checkHeld(directoryHeld)) throw new Error(`${dirname(filePath)} was removed`);
		let lock: { release(): void } | null = null;
		let workerAcquired = false;
		let refusal: unknown;
		try {
			if (heldDir !== undefined) {
				if (heldThread === undefined || workerNativePath === null) {
					throw new Error(`${dirname(filePath)} was removed`);
				}
				const outcome = await heldThread.request({
					kind: "heldAcquireOpenLock",
					dir: heldDir,
					lockPath: sqliteFilePath(lockPath),
					nativePath: workerNativePath,
				});
				workerAcquired = outcome === "acquired";
			} else {
				lock =
					locks.trySharedAdvisoryLockAsync === undefined
						? legacySharedOpenLock(locks, sqliteFilePath(lockPath))
						: await locks.trySharedAdvisoryLockAsync(sqliteFilePath(lockPath), 0);
			}
		} catch (error) {
			if (readOnly) return undefined;
			if (directoryHeld !== undefined && (isMissingOpenLockDir(error) || !checkHeld(directoryHeld))) {
				throw new Error(`${dirname(filePath)} was removed`, { cause: error });
			}
			if (error instanceof Error && error.message.endsWith("was removed")) throw error;
			if (await isPassingOpenLockRefusal(error, lockPath)) refusal = error;
			else if (!isMissingOpenLockDir(error)) throw error;
		}
		if (workerAcquired) {
			const held: HeldOpenLock = { workerThread: heldThread, path: sqliteFilePath(lockPath), target };
			if (directoryHeld !== undefined && !checkHeld(directoryHeld)) {
				await heldThread!.request({ kind: "heldReleaseOpenLock" }).catch(() => {});
				throw new Error(`${dirname(filePath)} was removed`);
			}
			if (readOnly && !(await pathExists(target))) {
				await releaseOpenLock(held, directoryHeld);
				return undefined;
			}
			return held;
		}
		if (lock !== null) {
			const held: HeldOpenLock = { lock, path: sqliteFilePath(lockPath), target };
			if (directoryHeld !== undefined && !checkHeld(directoryHeld)) {
				lock.release();
				throw new Error(`${dirname(filePath)} was removed`);
			}
			if (readOnly && !(await pathExists(target))) {
				await releaseOpenLock(held, directoryHeld);
				return undefined;
			}
			return held;
		}
		const remaining = started + busyTimeoutMs - performance.now();
		if (remaining <= 0 && refusal !== undefined) throw refusal;
		if (remaining <= 0)
			throw Object.assign(new Error("database is locked"), {
				code: "ERR_SQLITE_ERROR",
				errcode: 5,
				errstr: "database is locked",
			});
		await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
		delay = Math.min(delay * 2, 50);
	}
}

/**
 * The shared open lock, tried once on the calling thread, for a native binding older than the one this package ships,
 * which has no form of it that runs elsewhere: an open still respects another process's exclusive lock.
 */
function legacySharedOpenLock(locks: NativeOpenLocks, lockPath: string): { release(): void } | null {
	return locks.trySharedAdvisoryLock(lockPath, 0);
}

/**
 * Windows refuses to create a file for a few milliseconds after another process removes one of the same name, with
 * `Access is denied` while nothing is at the path; an open waits that out like a held lock, within its busy timeout.
 * A refusal while a file is at the path is a real permission error.
 */
async function isPassingOpenLockRefusal(error: unknown, lockPath: string): Promise<boolean> {
	if (process.platform !== "win32") return false;
	const message = error instanceof Error ? error.message : String(error);
	if (!/\(os error 5\)/.test(message)) return false;
	return lstat(lockPath).then(
		() => false,
		(cause: unknown) => isMissingFile(cause),
	);
}

function isOpenLockPermissionError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	if (code === "EACCES" || code === "EPERM" || code === "EROFS") return true;
	const message = error instanceof Error ? error.message : String(error);
	return process.platform === "win32"
		? /\(os error (?:5|19|65)\)/.test(message)
		: /\(os error (?:1|13|30)\)/.test(message);
}

function acquireOpenLockSync(location: string): HeldOpenLock | undefined {
	const locks = openLocks();
	const filePath = sqliteTargetFilePath(location);
	if (locks === null || filePath === undefined) return undefined;
	const target = databaseRealPathSync(filePath);
	const lockPath = sqliteFilePath(sqliteOpenLockPath(target));
	let lock: { release(): void } | null;
	try {
		lock = locks.trySharedAdvisoryLock(lockPath, 50);
	} catch (error) {
		if (isOpenLockPermissionError(error)) return undefined;
		throw error;
	}
	if (lock === null)
		throw Object.assign(new Error("database is locked"), {
			code: "ERR_SQLITE_ERROR",
			errcode: 5,
			errstr: "database is locked",
		});
	return { lock, path: lockPath, target };
}

/** The open lock of a SQLite file, held exclusively: no Atomic connection opens the file until it is released. */
export interface ExclusiveSqliteOpenLock {
	/** The file the lock is for, with links resolved. */
	readonly target: string;
	/** That file's identity when the lock was taken (`fileIdentity`): an open under the lock must reach this file. */
	readonly file: string | undefined;
	/** Removes the lock file, as the last connection to close does, and lets go of the lock. */
	release(): Promise<void>;
}

/**
 * Takes the open lock of the SQLite file at `path` exclusively. Every Atomic connection holds that lock shared while it
 * is open, in this process or another, so only a file no Atomic connection has open grants it; while it is held, an
 * Atomic open of the file waits, and fails once its busy timeout passes. Resolves null when a connection has the file
 * open, and undefined when this system has no such locks or `path` names no existing file: then whether the file is in
 * use cannot be told. Open `target` with `openLockHeld` set to it while holding it.
 */
export async function takeExclusiveSqliteOpenLock(path: string): Promise<ExclusiveSqliteOpenLock | null | undefined> {
	const locks = openLocks();
	const filePath = sqliteTargetFilePath(path);
	if (locks === null || filePath === undefined) return undefined;
	let target: string;
	try {
		// The same resolution as every shared open lock's (`acquireOpenLock`), so both name one lock file.
		target = databaseRealPathSync(filePath);
	} catch (error) {
		if (isMissingFile(error)) return undefined;
		throw error;
	}
	const lockPath = sqliteFilePath(sqliteOpenLockPath(target));
	const lock = locks.tryAdvisoryLockAsync
		? await locks.tryAdvisoryLockAsync(lockPath, 0)
		: locks.tryAdvisoryLock(lockPath, 0);
	if (lock === null) return null;
	let released = false;
	let file: string | undefined;
	try {
		file = await fileIdentityAsync(target);
	} catch (error) {
		lock.release();
		throw error;
	}
	return {
		target,
		file,
		async release() {
			if (released) return;
			released = true;
			try {
				await rm(lockPath, { force: true });
			} finally {
				lock.release();
			}
		},
	};
}

/**
 * The other running processes with a connection that can write to the SQLite file at `path`, from the records each
 * such connection keeps beside the file (`SqliteHolderRecord`), sorted. A record is a diagnostic that a connection may
 * fail to create, and a read-only connection keeps none, so an empty list does not prove that no process has the file
 * open.
 */
export async function sqliteWriterProcesses(path: string): Promise<number[]> {
	const filePath = sqliteTargetFilePath(path);
	if (filePath === undefined) return [];
	let target: string;
	try {
		target = await databaseRealPath(filePath);
	} catch {
		return [];
	}
	let names: string[];
	try {
		names = await readdir(holderDirectory(target));
	} catch {
		return [];
	}
	// Records are only read here, so a dry run that asks changes nothing: an exited process's record is skipped, not removed.
	const pids = new Set<number>();
	for (const name of names) {
		const pid = holderPid(name);
		if (pid !== undefined && pid !== process.pid && processAlive(pid)) pids.add(pid);
	}
	return [...pids].sort((left, right) => left - right);
}

async function releaseOpenLock(openLock: HeldOpenLock | undefined, directoryHeld?: HeldDirectoryGuard): Promise<void> {
	if (openLock === undefined) return;
	if (openLock.workerThread !== undefined) {
		try {
			await openLock.workerThread.request({ kind: "heldReleaseOpenLock" });
		} catch {
			// Worker already closed and released its open lock inside `close`.
		}
		return;
	}
	openLock.lock?.release();
	if (directoryHeld !== undefined && !checkHeld(directoryHeld)) return;
	try {
		const exclusive = (await openLocks()?.tryAdvisoryLockAsync?.(openLock.path, 0)) ?? null;
		if (exclusive !== null) {
			try {
				if (directoryHeld === undefined || checkHeld(directoryHeld)) await rm(openLock.path, { force: true });
			} finally {
				exclusive.release();
			}
		}
	} catch {}
}

const openFile = promisify(open);
const closeFile = promisify(close);
const writeFileAt = promisify(write) as (descriptor: number, data: string, position: number) => Promise<unknown>;

/** The process a holder record belongs to, from its name: `<pid>-<sequence>`. */
function holderPid(name: string): number | undefined {
	const pid = Number(/^(\d+)-/.exec(name)?.[1] ?? Number.NaN);
	return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** A holder records' directory as `prepareHolderDirectory` left it: why it could not be used, if it could not. */
interface HolderDirectory {
	readonly failure?: unknown;
	/** The exited processes' records it could not remove, each failure as it came. */
	readonly removalFailures: readonly unknown[];
}

/**
 * The first steps of opening a holder record in `directory`, which need no record yet: the directory made, and the
 * records of exited processes removed. Never rejects.
 */
async function prepareHolderDirectory(
	directory: string,
	directoryHeld?: HeldDirectoryGuard,
	heldThread?: ThreadConnection,
): Promise<HolderDirectory> {
	const removalFailures: unknown[] = [];
	try {
		await ensureSiblingDirectory(directory, directoryHeld, heldThread);
		await removeExitedHolderRecords(directory, (cause) => removalFailures.push(cause), directoryHeld, heldThread);
		return { removalFailures };
	} catch (failure) {
		return { failure, removalFailures };
	}
}

/**
 * Removes the records of exited processes, off the event loop. One another connection removed first is gone; any
 * other failure to remove one goes to `failed`, and the rest are still removed.
 */
async function removeExitedHolderRecords(
	directory: string,
	failed: (cause: unknown) => void,
	directoryHeld?: HeldDirectoryGuard,
	heldThread?: ThreadConnection,
): Promise<void> {
	const heldDir = heldDirIdentity(directoryHeld);
	for (const name of await readdir(directory)) {
		const pid = holderPid(name);
		if (pid === undefined || processAlive(pid)) continue;
		if (directoryHeld !== undefined && (!checkHeld(directoryHeld) || heldThread === undefined)) return;
		const target = join(directory, name);
		try {
			if (heldDir !== undefined) {
				await heldThread!.request({ kind: "heldFs", op: "unlink", dir: heldDir, target });
			} else {
				await unlink(target);
			}
		} catch (error) {
			if (!isVanishedTicket(error)) failed(error);
		}
	}
}

/** A live process's record: when it took the lock, or started trying for it; neither when it is free. */
interface LiveHolderRecord {
	readonly name: string;
	readonly pid: number;
	readonly heldSince?: number;
	readonly tryingSince?: number;
}

/** The records of live processes; the records of exited ones are removed. */
async function liveHolderRecords(
	directory: string,
	directoryHeld?: HeldDirectoryGuard,
	heldThread?: ThreadConnection,
): Promise<LiveHolderRecord[]> {
	if (directoryHeld !== undefined && !checkHeld(directoryHeld)) return [];
	let names: string[];
	try {
		names = await readdir(directory);
	} catch {
		return [];
	}
	const heldDir = heldDirIdentity(directoryHeld);
	const live: LiveHolderRecord[] = [];
	for (const name of names) {
		const pid = holderPid(name);
		if (pid === undefined) continue;
		if (!processAlive(pid)) {
			if (directoryHeld !== undefined && (!checkHeld(directoryHeld) || heldThread === undefined)) return live;
			const target = join(directory, name);
			try {
				if (heldDir !== undefined) {
					await heldThread!.request({ kind: "heldFs", op: "unlink", dir: heldDir, target });
				} else {
					await unlink(target);
				}
			} catch {
				// Another connection removed it first.
			}
			continue;
		}
		let record: string;
		try {
			record = await readFile(join(directory, name), "utf8");
		} catch {
			continue;
		}
		const [, state, since] = HOLDER_RECORD.exec(record) ?? [];
		live.push({
			name,
			pid,
			...(state === "held" ? { heldSince: Number(since) } : {}),
			...(state === "want" ? { tryingSince: Number(since) } : {}),
		});
	}
	return live;
}

/** Who holds the write lock, as far as the records prove it. */
type WriteLockHolder = { readonly pid: number; readonly heldMs: number } | { readonly candidates: readonly number[] };

/**
 * The live process whose record says it took the write lock most recently, and for how long it has held it. A record
 * that says a connection is only trying for the lock proves nothing: a waiter stopped in the queue keeps saying so while
 * a later writer takes the lock past it. So when no record says it took the lock, as for a holder stopped before its
 * record could say so, no process is named; the processes of the other connections trying for the lock, not `own`, are
 * the candidates, one of which may hold it.
 */
async function writeLockHolder(
	directory: string,
	own: string,
	directoryHeld?: HeldDirectoryGuard,
	heldThread?: ThreadConnection,
): Promise<WriteLockHolder | undefined> {
	let held: { pid: number; since: number } | undefined;
	const candidates = new Set<number>();
	for (const record of await liveHolderRecords(directory, directoryHeld, heldThread)) {
		const { pid, heldSince, tryingSince } = record;
		if (heldSince !== undefined && (held === undefined || heldSince > held.since)) held = { pid, since: heldSince };
		if (record.name !== own && tryingSince !== undefined) candidates.add(pid);
	}
	if (held !== undefined) return { pid: held.pid, heldMs: Math.max(0, Date.now() - held.since) };
	return candidates.size === 0 ? undefined : { candidates: [...candidates].sort((a, b) => a - b) };
}

interface TransactionGates {
	readonly files: Map<string, Promise<void>>;
	readonly connections: WeakMap<object, Promise<void>>;
}

// Share gates across module reloads as well as adapter instances. Only live queues retain file identities.
const TRANSACTION_GATES = Symbol.for("atomic-storage/node-sqlite-transaction-gates@1");
const gateBag = globalThis as typeof globalThis & Record<symbol, TransactionGates | undefined>;
const gates: TransactionGates = gateBag[TRANSACTION_GATES] ?? { files: new Map(), connections: new WeakMap() };
gateBag[TRANSACTION_GATES] = gates;

function gateTransaction<T>(identity: string | object, operation: () => Promise<T>): Promise<T> {
	const prior = typeof identity === "string" ? gates.files.get(identity) : gates.connections.get(identity);
	const result = (prior ?? Promise.resolve()).then(operation);
	const settled = result.then(
		() => {},
		() => {},
	);
	if (typeof identity === "string") gates.files.set(identity, settled);
	else gates.connections.set(identity, settled);
	void settled.then(() => {
		if (typeof identity === "string") {
			if (gates.files.get(identity) === settled) gates.files.delete(identity);
		} else if (gates.connections.get(identity) === settled) gates.connections.delete(identity);
	});
	return result;
}

/** Copies binary parameters so queued work binds the bytes the caller passed, not later buffer contents. */
function snapshotParams(params: readonly SqliteValue[]): SqliteValue[] {
	return params.map((value) => (value instanceof Uint8Array ? new Uint8Array(value) : value));
}

/**
 * Bun's `DatabaseSync.close()` defers closing the file until garbage collection finalizes every statement the
 * connection prepared, so the database, WAL and shared-memory files stay open (and locked on Windows). The adapter
 * keeps no statement references, so a synchronous collection finalizes them and releases the files. Node finalizes
 * statements inside `close()` and has no `Bun` global.
 */
function finalizeReleasedStatements(): void {
	(globalThis as { Bun?: { gc(force: boolean): void } }).Bun?.gc(true);
}

/**
 * Default for how long a transaction keeps retrying `BEGIN IMMEDIATE` while the write lock is held and nobody makes
 * progress through it: every commit by another connection restarts the wait, so only a lock held without commits
 * for this long fails the transaction.
 */
const DEFAULT_NODE_SQLITE_LOCK_WAIT_MS = 30_000;
/**
 * How often a queued writer that watches its ticket rechecks without being told to: it refreshes its ticket (well
 * within `TICKET_STALE_MS`, even for a writer starved of CPU) and notices releases nobody announces. Handing the lock
 * on between Atomic writers does not wait for it.
 */
const LOCK_WAIT_RECHECK_MS = 250;
/**
 * How often a writer that cannot watch its ticket (or has no queue: an in-memory or wrapped connection) retries the
 * lock within the connection's lock wait. Past it, for a transaction that waits longer, it retries every
 * `LOCK_WAIT_RECHECK_MS`, so writers polling a stalled lock leave the stalled holder the CPU it needs.
 */
const UNWATCHED_LOCK_RETRY_MS = 20;
/**
 * How long a refused writer keeps trying the lock on every event-loop turn once another connection has committed
 * since its last look (see `attemptThroughRelease`): one Windows timer tick (15.6 ms), so the attempts cover the time
 * between two ticks, when a writer that does not queue and runs on its own timers lets go of the lock.
 */
const LOCK_RELEASE_RETRY_MS = 16;
/** Most attempts in one `LOCK_RELEASE_RETRY_MS` span, so it ends even on a clock that does not move. */
const LOCK_RELEASE_RETRY_ATTEMPTS = 1_000;
/** Most transactions one group commit carries, so a batch cannot keep the write lock from other processes for long. */
const MAX_GROUP_COMMIT_TRANSACTIONS = 128;
/**
 * Default for how long a group commit runs its members before it commits them and takes the lock again for the
 * rest: a batch of cheap transactions in a process starved of CPU still lets other processes' writers in between.
 * The bound is checked between members, so one member's own work, however long, is never split.
 */
export const DEFAULT_GROUP_COMMIT_HOLD_MS = 100;
/** The span `getWriterQueueStats` reports on. */
const WRITER_QUEUE_STATS_WINDOW_MS = 10_000;

interface QueuedTransaction {
	readonly callback: (transaction: SqliteExecutor) => Promise<unknown>;
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: unknown) => void;
	readonly lockWaitMs?: number;
	/** The transaction callbacks it was requested in; its own callback runs inside them (see `runInHold`). */
	readonly scope: HoldScope | undefined;
	/** Its leading statements, sent with `BEGIN IMMEDIATE` on a connection thread; see `writeLead`. */
	readonly lead?: WriteLead;
}

/**
 * A write transaction's leading statements (`SqliteTransactionOptions.leading`), parameters snapshotted, up to the first
 * holding text SQLite refuses: the `begin` request that takes the lock runs them, so the callback's first calls are
 * answered without a wait for the thread of their own (#6560). With `only` (`leadingOnly`, every one of them sent), a
 * transaction that commits on its own sends its COMMIT in that request too.
 */
interface WriteLead {
	readonly statements: readonly SqliteStatement[];
	readonly only: boolean;
}

/** The `WriteLead` of `options`, or undefined where it names no statement this adapter can send ahead. */
function writeLead(options: SqliteTransactionOptions | undefined): WriteLead | undefined {
	const statements: SqliteStatement[] = [];
	for (const { sql, params } of options?.leading ?? []) {
		if (invalidTextParam(params) !== -1) break;
		statements.push({ sql, params: snapshotParams(params) });
	}
	if (statements.length === 0) return undefined;
	return { statements, only: options?.leadingOnly === true && statements.length === options.leading?.length };
}

/**
 * The COMMIT a transaction's `begin` or last request sends behind its statements: a prepared statement, as every
 * connection thread since sequences runs one, including one an older build started before an in-place update.
 */
const COMMIT: SequencedStatement = { sql: "COMMIT", params: [] };

/**
 * What a write transaction's callback is answered from while it makes its leading statements: each statement that
 * succeeded with its answer, in order, taken by the call that makes the same statement next. A call that makes any other
 * ends the lead and is sent on its own, as is the call of a statement that failed: SQLite undid only that statement, so
 * running it again where the callback makes it is running it unbatched (a `get` may then succeed where all its rows did
 * not). `aborted` is a failure that ended the whole transaction instead (a full disk, an I/O error): every call after
 * the answers, and the transaction's end, fail with it, since a statement sent then would run outside any transaction.
 * `ended` is set when the `begin` request also ran the COMMIT: the transaction then takes no more calls, and
 * `commitFailure` is that COMMIT's failure, if it failed.
 */
interface TransactionLead {
	readonly answered: {
		readonly sql: string;
		readonly params: readonly SqliteValue[];
		readonly rows: SqliteRow[];
		readonly changes: number;
	}[];
	readonly ended: boolean;
	readonly commitFailure?: Error;
	/** Whether SQLite left the transaction open when a bundled `COMMIT` failed (e.g. deferred foreign key). */
	readonly commitOpen?: boolean;
	readonly aborted?: Error;
}

/** Sentinel returned by `attemptBegin` when a `checkQueue` probe saw entries in the writers'-queue directory. */
const BEGIN_CONTENDED = Symbol("begin-contended");

/**
 * Where a transaction's callback hands its last statements (`transactionFinisher`): kept until the callback returns,
 * then sent in one request with `end`, its COMMIT or its savepoint's RELEASE. A callback that throws instead sends none.
 */
interface TransactionFinish {
	readonly end: SequencedStatement;
	statements?: SequencedStatement[];
}

/**
 * Transactions committed together. `position` is the connection operation that commits them; a batch directly behind
 * it (`position + 1`, so no statement between) is absorbed when this one first takes the lock. A waiting batch takes
 * new transactions until a statement is queued after it.
 */
interface PendingBatch {
	readonly members: QueuedTransaction[];
	position: number;
	open: boolean;
}

type TransactionOutcome =
	| { readonly ok: true; readonly value: unknown }
	| { readonly ok: false; readonly error: unknown };

/** One connection's use of the write lock over the last `WRITER_QUEUE_STATS_WINDOW_MS`, on the monotonic clock. */
export interface WriterQueueStats {
	/** Share of the window, 0 to 1, this connection held the write lock: from `BEGIN IMMEDIATE` to commit or rollback. */
	readonly lockHeldRatio: number;
	/** Writers waiting in the cross-process queue right now, in any process; 0 without a queue (in-memory, wrapped). */
	readonly waiters: number;
	/** Median time this connection's acquisitions in the window waited for the lock, in ms; 0 with none. */
	readonly p50WaitMs: number;
	/** 95th-percentile (nearest-rank) wait for the lock in the window, in ms; 0 with none. */
	readonly p95WaitMs: number;
	/** Commits by this connection per second over the window. */
	readonly commitsPerSecond: number;
}

/** Samples in time order; those older than the window are dropped as new ones arrive. */
class WindowSamples<T extends { readonly at: number }> {
	private items: T[] = [];
	private first = 0;

	push(item: T): void {
		this.items.push(item);
		this.drop(item.at - WRITER_QUEUE_STATS_WINDOW_MS);
	}

	since(from: number): T[] {
		this.drop(from);
		return this.items.slice(this.first);
	}

	private drop(before: number): void {
		while (this.first < this.items.length && this.items[this.first]!.at < before) this.first += 1;
		if (this.first * 2 > this.items.length) {
			this.items = this.items.slice(this.first);
			this.first = 0;
		}
	}
}

function nearestRank(sorted: readonly number[], percentile: number): number {
	if (sorted.length === 0) return 0;
	return sorted[Math.ceil((percentile / 100) * sorted.length) - 1]!;
}

/** Records when a connection waits for, holds, and commits through the write lock. */
class WriteLockUse {
	private readonly opened = performance.now();
	private heldSince?: number;
	/** Completed holds, by when they ended. */
	private readonly holds = new WindowSamples<{ readonly at: number; readonly start: number }>();
	private readonly commits = new WindowSamples<{ readonly at: number }>();
	private readonly waits = new WindowSamples<{ readonly at: number; readonly waitMs: number }>();

	acquired(waitStarted: number): void {
		const now = performance.now();
		this.heldSince = now;
		this.waits.push({ at: now, waitMs: now - waitStarted });
	}

	released(committed: boolean): void {
		const now = performance.now();
		this.holds.push({ at: now, start: this.heldSince ?? now });
		this.heldSince = undefined;
		if (committed) this.commits.push({ at: now });
	}

	stats(waiters: number): WriterQueueStats {
		const now = performance.now();
		const windowMs = Math.min(WRITER_QUEUE_STATS_WINDOW_MS, now - this.opened);
		if (windowMs <= 0) return { lockHeldRatio: 0, waiters, p50WaitMs: 0, p95WaitMs: 0, commitsPerSecond: 0 };
		const from = now - windowMs;
		let heldMs = this.heldSince === undefined ? 0 : now - Math.max(this.heldSince, from);
		for (const hold of this.holds.since(from)) heldMs += hold.at - Math.max(hold.start, from);
		const waits = this.waits
			.since(from)
			.map((wait) => wait.waitMs)
			.sort((a, b) => a - b);
		return {
			lockHeldRatio: Math.min(1, heldMs / windowMs),
			waiters,
			p50WaitMs: nearestRank(waits, 50),
			p95WaitMs: nearestRank(waits, 95),
			commitsPerSecond: this.commits.since(from).length / (windowMs / 1000),
		};
	}
}

/** The driver's own reason, kept in the error message so it survives relays that forward only `message`. */
function sqliteFailureDetail(cause: unknown): string | undefined {
	if (!(cause instanceof Error) || cause.message === "") return undefined;
	const code = (cause as { errcode?: unknown }).errcode;
	return typeof code === "number" ? `${cause.message} (SQLite code ${code})` : cause.message;
}

function unavailable(descriptor: StorageDescriptor, cause: unknown, detail = sqliteFailureDetail(cause)) {
	// A value over SQLite's length limit fails the same way every time: permanent, never an outage (#4954).
	if (payloadTooLargeKind(cause as StorageFailureCause) !== undefined) {
		return new StoragePayloadTooLargeError(SQLITE_PAYLOAD_LIMITS.value ?? 0, 0, {
			descriptor,
			cause: cause as StorageFailureCause,
		});
	}
	return new StorageUnavailableError(descriptor, cause as StorageFailureCause, detail);
}

function normalizeRow(row: Record<string, SqliteValue>): SqliteRow {
	return Object.fromEntries(
		Object.entries(row).map(([key, value]) => [
			key,
			typeof value === "bigint" &&
			value >= -BigInt(Number.MAX_SAFE_INTEGER) &&
			value <= BigInt(Number.MAX_SAFE_INTEGER)
				? Number(value)
				: value instanceof Uint8Array
					? new Uint8Array(value)
					: value,
		]),
	);
}

/**
 * A connection whose statements run on the calling thread: an in-memory database, which never waits for the disk or
 * for a lock another connection holds, and a connection its caller opened and passed to `wrapNodeSqliteDatabase` (a
 * `DatabaseSync` cannot move to another thread). It answers each request as a connection's own thread does.
 */
class CallerThreadConnection {
	readonly connection: DatabaseSync;
	private readonly ownsConnection: boolean;

	/** Statements kept for reuse; only on a connection of its own, so a caller's connection holds none of them. */
	private readonly prepared?: Map<string, StatementSync>;

	constructor(connection: DatabaseSync, ownsConnection: boolean) {
		this.connection = connection;
		this.ownsConnection = ownsConnection;
		if (ownsConnection) this.prepared = new Map();
	}

	request(request: SingleRequest): ConnectionAnswer {
		switch (request.kind) {
			case "open":
				return this.connection.location();
			case "exec":
				this.connection.exec(request.sql);
				return undefined;
			case "run":
				return { changes: Number(this.statement(request.sql).run(...request.params).changes) };
			case "get": {
				const row = this.statement(request.sql).get(...request.params);
				return row === undefined ? undefined : normalizeRow(row);
			}
			case "all":
				return this.statement(request.sql)
					.all(...request.params)
					.map((row) => normalizeRow(row));
			case "begin":
				this.begin();
				return undefined;
			case "dataVersion":
				return Number(this.connection.prepare("PRAGMA data_version").get()?.data_version ?? 0);
			case "now":
				return databaseNow();
			case "jsonbExtract":
				try {
					this.statement("SELECT jsonb_extract('[]', '$')");
					return true;
				} catch (error) {
					if (error instanceof Error && error.message === "no such function: jsonb_extract") return false;
					throw error;
				}
			case "close":
				this.prepared?.clear();
				if (this.ownsConnection) this.connection.close();
				finalizeReleasedStatements();
				return undefined;
		}
	}

	private statement(sql: string): StatementSync {
		const cached = this.prepared?.get(sql);
		if (cached !== undefined) {
			this.prepared!.delete(sql);
			this.prepared!.set(sql, cached);
			return cached;
		}
		const prepared = this.connection.prepare(sql);
		prepared.setReadBigInts(true);
		if (this.prepared !== undefined) {
			this.prepared.set(sql, prepared);
			if (this.prepared.size > STATEMENT_CACHE_SIZE) this.prepared.delete(this.prepared.keys().next().value!);
		}
		return prepared;
	}

	/** One `BEGIN IMMEDIATE` that does not wait for a busy lock; see `NodeSqliteDatabase.tryBegin`. */
	private begin(): void {
		const configured = Number(this.connection.prepare("PRAGMA busy_timeout").get()?.timeout ?? 0);
		this.connection.exec("PRAGMA busy_timeout=0");
		let began = false;
		try {
			this.connection.exec("BEGIN IMMEDIATE");
			began = true;
		} finally {
			try {
				this.connection.exec(`PRAGMA busy_timeout=${configured}`);
			} catch (restoreFailure) {
				// Never hand back a transaction on a connection whose lock wait is no longer the configured one.
				if (began) this.connection.exec("ROLLBACK");
				// biome-ignore lint/correctness/noUnsafeFinally: a failed restore must replace the attempt's outcome.
				throw restoreFailure;
			}
		}
	}
}

/**
 * Gives back the file's word and closes `current`'s hold when the connection's thread exits: a thread that is gone
 * holds no lock, whatever the transaction's callback still does. Outside the database's methods, so the listener keeps
 * only the cell and the word, not the database.
 */
function releaseOnExit(connection: ThreadConnection, current: { hold?: FileHold }, lock: FileLock): void {
	connection.onExit(() => {
		lock.clear();
		const hold = current.hold;
		current.hold = undefined;
		releaseHold(hold);
		// A thread that is gone no longer uses the word, whether or not its database is ever closed.
		lock.release();
	});
}

/** Where a connection's statements run: a thread of its own, or the calling thread. */
type SqliteConnection = ThreadConnection | CallerThreadConnection;

/**
 * A request either connection answers. Only a connection on a thread of its own runs sequences, mid-transaction leads,
 * and read transactions started with their leading reads.
 */
type SingleRequest = Exclude<ConnectionRequest, SequenceRequest | ReadTransactionRequest | LeadRequest>;

/**
 * Sends one request to `connection`: a promise of its answer from a connection on a thread of its own, and the answer
 * itself from one on the calling thread, which runs it before returning, as node:sqlite does.
 */
function send(connection: SqliteConnection, request: SingleRequest): ConnectionAnswer | Promise<ConnectionAnswer> {
	if (!(connection instanceof ThreadConnection) || !("params" in request)) return connection.request(request);
	return connection.request({ ...request, params: request.params.map(sendable) });
}

/**
 * A binary value as a connection's thread is sent it: the bytes it holds now, as a statement on the calling thread
 * binds them when it runs. A message shares a `SharedArrayBuffer` with the thread, so a change the caller makes before
 * the thread runs the statement would reach it, and it copies the whole buffer behind a view, so a view of part of a
 * buffer, or of a shared one, is sent as a copy of its own bytes. Any other value is sent as it is.
 */
function sendable(value: SqliteValue): SqliteValue {
	if (!isUint8Array(value)) return value;
	if (!isSharedArrayBuffer(value.buffer) && value.byteOffset === 0 && value.byteLength === value.buffer.byteLength)
		return value;
	return new Uint8Array(value);
}

function sendableStatement({ sql, params, script }: SequencedStatement): SequencedStatement {
	return { sql, params: params.map(sendable), ...(script === true ? { script } : {}) };
}

/** Whether two statements' parameters bind the same values, bytes compared by content. */
function sameParams(left: readonly SqliteValue[], right: readonly SqliteValue[]): boolean {
	if (left.length !== right.length) return false;
	return left.every((value, index) => {
		const other = right[index];
		if (!isUint8Array(value) || !isUint8Array(other)) return value === other;
		return value.byteLength === other.byteLength && value.every((byte, at) => byte === other[at]);
	});
}

/** The index of the first text parameter holding NUL, which no statement may bind, or -1. */
function invalidTextParam(params: readonly SqliteValue[]): number {
	return params.findIndex((value) => typeof value === "string" && value.includes("\0"));
}

/**
 * How connection threads read a caller's signal while they run a sequence made with it: a flag shared with them, which
 * a signal derived from the caller's raises. Only an actual abort of the caller's signal reaches the derived one: no
 * other listener can keep the event from it, and an abort event dispatched on the caller's signal without aborting it
 * does not reach it.
 *
 * Every sequence made with the same signal shares one watch (#6106): a derived signal made for each call would stay
 * referenced from the caller's signal until that signal is released, which grows with every page an index build
 * writes (about 260 bytes a call on Node.js 24.20.0). The listener is attached only while such a sequence runs, so a watch keeps nothing alive after its
 * last sequence returned, and the watch itself goes with the caller's signal. Once the signal has aborted the flag
 * stays raised; no request is sent with a signal that has aborted.
 */
interface SignalWatch {
	readonly derived: AbortSignal;
	readonly flag: SharedArrayBuffer;
	readonly raise: () => void;
	/** Sequences running with the signal. */
	running: number;
}

const signalWatches = new WeakMap<AbortSignal, SignalWatch>();

/** Starts watching `signal` for a sequence; `unwatchSignal` ends that sequence's watch. */
function watchSignal(signal: AbortSignal): SignalWatch {
	let watch = signalWatches.get(signal);
	if (watch === undefined) {
		const flag = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
		const raised = new Int32Array(flag);
		watch = { derived: AbortSignal.any([signal]), flag, raise: () => Atomics.store(raised, 0, 1), running: 0 };
		signalWatches.set(signal, watch);
	}
	if (watch.running++ === 0) watch.derived.addEventListener("abort", watch.raise);
	return watch;
}

function unwatchSignal(watch: SignalWatch): void {
	if (--watch.running === 0) watch.derived.removeEventListener("abort", watch.raise);
}

class NodeSqliteDatabase implements SqliteDatabase {
	readonly descriptor: StorageDescriptor;
	private readonly connection: SqliteConnection;
	private jsonbExtract?: Promise<boolean>;
	private tail: Promise<void> = Promise.resolve();
	/** Operations queued on this connection so far; a batch's `position` is the one that commits it. */
	private enqueued = 0;
	/**
	 * The latest single statement queued on a connection thread: its `position`, and `sent`, which settles once its
	 * request is on its way to the thread. A statement queued directly behind it is sent then (see `enqueueStatement`).
	 */
	private lastStatement?: { readonly position: number; readonly sent: Promise<void> };
	/** Batches whose commit has not started, in order; the last one takes new transactions while it is open. */
	private readonly waitingBatches: PendingBatch[] = [];
	private closing = false;
	private closePromise?: Promise<void>;
	private readonly executor: ReturnType<NodeSqliteDatabase["createExecutor"]>;
	openReader?: () => Promise<SqliteDatabase>;
	/** Readers this database opened and that are not closed; closing closes them. */
	private readonly readers = new Set<NodeSqliteDatabase>();
	/** Called once this database closed. */
	private closed?: () => void;

	private readonly transactionIdentity: string | object;
	private readonly lockWaitMs: number;
	private readonly groupCommitHoldMs: number;
	/** Cross-process first-come-first-served order for the write lock; absent for in-memory databases. */
	private readonly writeQueue?: SqliteWriteQueue;
	/** This connection's record of when it holds the write lock, named in the error of a writer that gives up. */
	private readonly holderRecord?: SqliteHolderRecord;
	private readonly openLock?: HeldOpenLock;
	private readonly directoryHeld?: HeldDirectoryGuard;
	private readonly lockUse = new WriteLockUse();
	/**
	 * This connection's file, as `fileIdentity` names it, and its part in sharing the file with the process's other
	 * connections to it: one on a thread of its own `holds` the file while it takes or holds its write lock, and one on
	 * the calling thread `waits` for those holds before a statement that could wait for the lock on this thread.
	 */
	private readonly fileGate?: { readonly file: string; readonly role: "holds" | "waits" };
	/**
	 * The hold of the transaction this connection takes or holds the write lock for (see `FileHold`), in a cell of its
	 * own that the thread's exit listener keeps, so the listener does not keep this database.
	 */
	private readonly current: { hold?: FileHold } = {};
	/** This connection's share of its file's lock word, which its thread moves as it takes and lets go of the lock. */
	private readonly fileLock?: FileLock;
	/** That this wrapped connection to its file is open, which scopes the holds of threaded ones (see `FileHold`). */
	private readonly wrappedUse?: { release(): void };
	/** That this connection holds its database file open, for code reading files in this process. */
	private readonly openFile?: { release(): void };
	/** What the `begin` request that took the lock answered for its leading statements, until `takeLed`. */
	private led?: LeadAnswer;
	/** The ticket of the writer holding the lock, on its way out of the queue while the transaction runs. */
	private leaving?: { readonly ticket: string; readonly left: Promise<void> };
	/** What the writers' queue gave up on, once per reason, in the order it first happened. */
	private readonly degradations = new Map<StorageWriterQueueDegradedReason, StorageWriterQueueDegradedError>();

	constructor(
		connection: SqliteConnection,
		descriptor: StorageDescriptor,
		transactionIdentity: string | object = connection,
		lockWaitMs = DEFAULT_NODE_SQLITE_LOCK_WAIT_MS,
		groupCommitHoldMs = DEFAULT_GROUP_COMMIT_HOLD_MS,
		openLock?: HeldOpenLock,
		fileGate?: { readonly file: string; readonly role: "holds" | "waits" },
		directoryHeld?: HeldDirectoryGuard,
	) {
		this.fileGate = fileGate;
		const openFile =
			typeof transactionIdentity === "string"
				? transactionIdentity
				: fileGate?.role === "waits"
					? descriptor.location
					: undefined;
		this.openFile = openFile === undefined ? undefined : holdOpenDatabaseFile(openFile);
		if (fileGate?.role === "holds" && connection instanceof ThreadConnection) {
			this.fileLock = useFileLock(fileGate.file);
			releaseOnExit(connection, this.current, this.fileLock);
		}
		if (fileGate?.role === "waits") this.wrappedUse = useWrappedFile(fileGate.file, this);
		this.lockWaitMs = lockWaitMs;
		this.groupCommitHoldMs = groupCommitHoldMs;
		this.transactionIdentity = transactionIdentity;
		this.connection = connection;
		this.descriptor = descriptor;
		this.openLock = openLock;
		this.directoryHeld = directoryHeld;
		this.executor = this.createExecutor(() => true);
		const heldThread = connection instanceof ThreadConnection ? connection : undefined;
		if (typeof transactionIdentity === "string") {
			this.writeQueue = new SqliteWriteQueue(
				transactionIdentity,
				(reason, cause) => this.degraded(reason, cause),
				() => send(connection, { kind: "now" }) as number | Promise<number>,
				directoryHeld,
				heldThread,
			);
			this.holderRecord = new SqliteHolderRecord(
				transactionIdentity,
				(cause) => this.degraded("holder-record-unavailable", cause),
				directoryHeld,
				heldThread,
			);
		}
	}

	/** The database file's canonical path; undefined for a database in memory or a caller's wrapped connection. */
	databaseIdentity(): string | undefined {
		return typeof this.transactionIdentity === "string"
			? JSON.stringify(["sqlite", this.transactionIdentity])
			: undefined;
	}

	supportsJsonbExtract(): Promise<boolean> {
		// Bun on macOS loads the system SQLite. Its functions need not match the build-time version.
		this.jsonbExtract ??= this.enqueueStatement(() => this.executor.checkJsonbExtract(), true).catch(() => {
			// A schema lock can also prevent preparation. Don't remember it as a missing function.
			this.jsonbExtract = undefined;
			return false;
		});
		return this.jsonbExtract;
	}

	/**
	 * The bytes this process may still write on the file system that holds the database file (where a link to it points,
	 * and where its write-ahead log goes), or undefined for a database in memory or when the file system does not say.
	 */
	async freeBytes(): Promise<number | undefined> {
		const path = this.descriptor.location;
		if (path === "" || path === ":memory:") return undefined;
		try {
			// The file itself, not its directory: a link to a database on another file system measures that file system.
			const { bavail, bsize } = await statfs(path);
			return Number(bavail) * Number(bsize);
		} catch {
			return undefined;
		}
	}

	/**
	 * Creates this connection's write-lock record; see `SqliteHolderRecord`. `prepared` is its directory, made ready
	 * while the connection opened.
	 */
	async openHolderRecord(prepared?: Promise<HolderDirectory>): Promise<void> {
		await this.holderRecord?.open(prepared);
	}

	writerQueueStats(): WriterQueueStats {
		return this.lockUse.stats(this.queueOp(() => this.writeQueue?.liveTickets().length ?? 0));
	}

	/**
	 * Sends one request to the connection. A driver failure is a `StorageUnavailableError`, thrown at once by a
	 * connection on the calling thread and rejected by one on a thread of its own.
	 */
	private call(request: SingleRequest): ConnectionAnswer | Promise<ConnectionAnswer> {
		let answer: ConnectionAnswer | Promise<ConnectionAnswer>;
		try {
			answer = send(this.connection, request);
		} catch (cause) {
			throw unavailable(this.descriptor, cause);
		}
		if (!(answer instanceof Promise)) return answer;
		return answer.catch((cause: unknown) => {
			throw unavailable(this.descriptor, cause);
		});
	}

	/**
	 * One non-blocking `BEGIN IMMEDIATE`. node:sqlite runs `busy_timeout` synchronously, so a lock held by another
	 * process would hold the connection's thread for the whole timeout. The attempt runs with `busy_timeout=0` and the
	 * connection's own value is restored before answering, so single statements outside a transaction keep it.
	 * Callers reach this only through `enqueue` and the transaction gate, so nothing else runs on the connection in
	 * between.
	 */
	/** Applies any holder-record write failure the connection thread reported, retiring and unlinking its file. */
	private async flushThreadHolderError(): Promise<void> {
		if (!(this.connection instanceof ThreadConnection)) return;
		const error = this.connection.takeHolderError();
		if (error === undefined || this.holderRecord === undefined) return;
		this.holderRecord.failed(error);
		await this.holderRecord.drain();
	}

	/** Whether the connection's worker thread handles holder-record writes and writers'-queue directory checks. */
	private threadManagesLock(): boolean {
		return this.connection instanceof ThreadConnection && this.connection.inTransaction !== undefined;
	}

	private tryBegin(
		statements: readonly SequencedStatement[] | undefined,
		checkQueue = false,
	): undefined | LeadAnswer | BeginContendedAnswer | Promise<undefined | LeadAnswer | BeginContendedAnswer> {
		const lock = this.fileLock;
		const threadLock = this.threadManagesLock();
		return this.call({
			kind: "begin",
			...(lock === undefined ? {} : { lockState: lock.buffer, lockTag: lock.tag }),
			...(statements === undefined ? {} : { statements }),
			...(threadLock
				? {
						holderFd: this.holderRecord?.fd(),
						...(this.writeQueue === undefined ? {} : { writersDir: this.writeQueue.directory }),
						...(checkQueue ? { checkQueue: true } : {}),
					}
				: {}),
		}) as undefined | LeadAnswer | BeginContendedAnswer | Promise<undefined | LeadAnswer | BeginContendedAnswer>;
	}

	/** Changes whenever another connection commits to the database: the lock is being used, not held idle. */
	private async dataVersion(): Promise<number> {
		return (await this.call({ kind: "dataVersion" })) as number;
	}

	/**
	 * Takes the write lock without blocking the event loop. Nothing has run yet when `BEGIN IMMEDIATE` reports
	 * SQLITE_BUSY, so the attempt is retried. A refused writer queues with writers in other processes and attempts the
	 * lock only when no earlier writer is still waiting, so none starves (#3978). It attempts again the moment the
	 * writer releasing the lock touches its ticket (#4316), and otherwise when its recheck timer fires. The wait ends
	 * only when no other connection has committed for `lockWaitMs`, whether this writer is still queued or already
	 * trying the lock: a queued writer counts only real commits as progress, not older tickets ahead of it. The
	 * `StorageWriteLockTimeoutError` of a writer that gives up names the process holding the lock. Every other failure,
	 * including a writers' queue that cannot be used, rejects at once with its cause.
	 */
	private async begin(
		lockWaitMs = this.lockWaitMs,
		statements?: readonly SequencedStatement[],
	): Promise<LeadAnswer | undefined> {
		const waitStarted = performance.now();
		let ticket: SqliteWriteTicket | undefined;
		let notices: ReleaseNotices | undefined;
		let holding = false;
		const threadManaged = this.threadManagesLock();
		try {
			const queue = this.writeQueue;
			queue?.observe();
			let lastCause: unknown;
			if (threadManaged) {
				// Uncontended fast path: the connection thread checks the writers'-queue directory, writes the holder
				// record, and attempts BEGIN IMMEDIATE (+ leading statements) in one request with zero thread-pool waits.
				const fast = await this.attemptBegin(statements, true);
				if (fast === undefined) {
					holding = true;
					this.lockUse.acquired(waitStarted);
					return this.takeLed();
				}
				if (fast === BEGIN_CONTENDED && queue !== undefined) {
					const waiting = await this.queueFileOp(() => queue.liveTicketsOffLoop());
					if (waiting.length > 0) ticket = await this.queueFileOp(() => queue.join(waiting));
				} else if (fast !== BEGIN_CONTENDED) {
					lastCause = fast;
					if (queue !== undefined)
						ticket = await this.queueFileOp(async () => queue.join(await queue.liveTicketsOffLoop()));
				}
			} else {
				// Before its first attempt, so a holder stopped or starved the moment it takes the lock is still named. The writers'
				// queue is looked at meanwhile, so the two file system calls cost one wait for its threads instead of two.
				const [, contended] = await Promise.all([this.holderRecord?.trying(), queue?.contendedOffLoop()]);
				// Writers already waiting in other processes go first.
				if (queue !== undefined && contended === true) {
					const waiting = await this.queueFileOp(() => queue.liveTicketsOffLoop());
					if (waiting.length > 0) ticket = await this.queueFileOp(() => queue.join(waiting));
				}
			}
			// Read only once this writer waits, so an uncontended transaction pays nothing for it.
			let version = ticket === undefined && lastCause === undefined ? undefined : await this.dataVersion();
			let stalledSince = performance.now();
			for (;;) {
				notices?.clear();
				if (ticket !== undefined) notices = await this.watchTicket(ticket, notices);
				const behind = ticket !== undefined && (await this.queueFileOp(() => ticket!.behindOthers()));
				if (!behind) {
					const attempt = this.attemptBegin(statements);
					const refused = attempt instanceof Promise ? await attempt : attempt;
					if (refused === undefined) {
						holding = true;
						if (threadManaged) this.lockUse.acquired(waitStarted);
						else this.acquired(waitStarted);
						return this.takeLed();
					}
					lastCause = refused;
					if (ticket === undefined && queue !== undefined) {
						// A release before this ticket existed told nobody: watch it, then try once more before waiting.
						ticket = await this.queueFileOp(async () => queue.join(await queue.liveTicketsOffLoop()));
						continue;
					}
				}
				// Only another connection's commit is progress; a queued writer measures its stall the same way.
				const current = await this.dataVersion();
				const committed = version !== undefined && current !== version;
				if (version === undefined) version = current;
				else if (committed) {
					version = current;
					stalledSince = performance.now();
				}
				const stalledMs = performance.now() - stalledSince;
				if (stalledMs >= lockWaitMs) throw await this.lockWaitTimeout(lockWaitMs, stalledMs, behind, lastCause);
				if (!behind && committed && (await this.attemptThroughRelease(statements))) {
					holding = true;
					if (threadManaged) this.lockUse.acquired(waitStarted);
					else this.acquired(waitStarted);
					return this.takeLed();
				}
				const recheckMs =
					notices?.watching === true || stalledMs >= this.lockWaitMs
						? LOCK_WAIT_RECHECK_MS
						: UNWATCHED_LOCK_RETRY_MS;
				const delay = Math.min(recheckMs, lockWaitMs - stalledMs);
				await (notices?.wait(delay) ?? new Promise<void>((resolve) => setTimeout(resolve, delay)));
			}
		} finally {
			notices?.close();
			// A writer holding the lock never waits for the queue's files: another connection of this process that writes
			// meanwhile waits for the lock in SQLite's busy handler, which blocks this thread until the lock is free, so
			// the holder could not go on. Its ticket leaves while the transaction runs; the release waits for it to be gone.
			if (holding && ticket !== undefined) this.leaving = { ticket: ticket.name, left: ticket.leave() };
			else await ticket?.leave();
			if (!holding) {
				await this.flushThreadHolderError();
				await this.holderRecord?.free();
			}
		}
	}

	/**
	 * One attempt at the lock: `undefined` once it is taken, `BEGIN_CONTENDED` when `checkQueue` found entries in the
	 * writers'-queue directory, or the SQLITE_BUSY that refused it. Anything else fails. Answered at once on the
	 * calling thread, and as a promise by a connection on a thread of its own.
	 */
	private attemptBegin(statements?: readonly SequencedStatement[], checkQueue = false): unknown {
		const refusal = (error: unknown): unknown => {
			const cause = error instanceof StorageUnavailableError ? error.cause : undefined;
			if (!isSqliteBusy(cause)) throw error;
			return cause;
		};
		const isContended = (value: undefined | LeadAnswer | BeginContendedAnswer): value is BeginContendedAnswer =>
			typeof value === "object" && value !== null && "contended" in value;
		// Open from the moment BEGIN is sent: the connection's thread may take the lock while this thread runs on.
		const hold = this.fileGate?.role === "holds" ? holdFile(this.fileGate.file) : undefined;
		let attempt:
			| undefined
			| LeadAnswer
			| BeginContendedAnswer
			| Promise<undefined | LeadAnswer | BeginContendedAnswer>;
		try {
			attempt = this.tryBegin(statements, checkQueue);
		} catch (error) {
			releaseHold(hold);
			return refusal(error);
		}
		if (!(attempt instanceof Promise)) {
			if (isContended(attempt)) {
				releaseHold(hold);
				return BEGIN_CONTENDED;
			}
			this.current.hold = hold;
			this.led = attempt;
			return undefined;
		}
		return attempt.then(
			(led) => {
				if (isContended(led)) {
					releaseHold(hold);
					return BEGIN_CONTENDED;
				}
				this.current.hold = hold;
				this.led = led;
				return undefined;
			},
			(error: unknown) => {
				releaseHold(hold);
				return refusal(error);
			},
		);
	}

	/**
	 * After a refused attempt, while other connections are committing through the lock, keeps attempting it on every
	 * event-loop turn for `LOCK_RELEASE_RETRY_MS`; returns whether it took the lock. A timer only ever wakes this writer
	 * on the system's timer tick, and on Windows that tick is 15.6 ms, shared by every process: a writer that does
	 * not queue (a raw SQLite client, an older Atomic) and takes the lock again from its own timer does so on the same
	 * tick, so the lock is free only between ticks and a writer that tried only when its timer fired never found it
	 * free while that writer kept committing. Trying on every turn for a tick finds the lock the moment such a
	 * writer's commit lets go of it.
	 */
	private async attemptThroughRelease(statements: readonly SequencedStatement[] | undefined): Promise<boolean> {
		const until = performance.now() + LOCK_RELEASE_RETRY_MS;
		for (let attempt = 0; attempt < LOCK_RELEASE_RETRY_ATTEMPTS && performance.now() < until; attempt++) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			if ((await this.attemptBegin(statements)) === undefined) return true;
		}
		return false;
	}

	/** The answer of the `begin` request that took the lock, for the transaction that took it, once. */
	private takeLed(): LeadAnswer | undefined {
		const led = this.led;
		this.led = undefined;
		return led;
	}

	/**
	 * Keeps the ticket live and watched: one watch for the whole wait, started again only when the ticket had to be
	 * recreated, since a watch ends with the file it watched.
	 */
	private async watchTicket(ticket: SqliteWriteTicket, notices: ReleaseNotices | undefined): Promise<ReleaseNotices> {
		const recreated = await this.queueFileOp(() => ticket.keepLive());
		if (notices !== undefined && !recreated) return notices;
		notices?.close();
		return ticket.watch((cause) => this.degraded("watch-unavailable", cause));
	}

	private async lockWaitTimeout(
		lockWaitMs: number,
		stalledMs: number,
		behind: boolean,
		lastCause: unknown,
	): Promise<StorageWriteLockTimeoutError> {
		const holder = await this.holderRecord?.latestHolder();
		return new StorageWriteLockTimeoutError(
			this.descriptor,
			{
				timeoutMs: lockWaitMs,
				elapsedMs: Math.round(stalledMs),
				phase: behind ? "queued" : "acquiring",
				...(holder !== undefined && "pid" in holder ? { holderPid: holder.pid, holderHeldMs: holder.heldMs } : {}),
				...(holder !== undefined && "candidates" in holder
					? { holderCandidates: holder.candidates.join(", ") }
					: {}),
			},
			lastCause as StorageFailureCause,
		);
	}

	private acquired(waitStarted: number): void {
		this.holderRecord?.held();
		this.lockUse.acquired(waitStarted);
	}

	/**
	 * Runs the moment COMMIT or ROLLBACK lets go of the write lock, before any caller settles, so no caller's work can
	 * delay the next writer: it hands the turn to the oldest writer waiting in another process. A turn that cannot be
	 * handed on is still noticed by that writer's recheck timer, so it never fails the transaction.
	 */
	private async released(committed: boolean): Promise<void> {
		const hold = this.current.hold;
		this.current.hold = undefined;
		releaseHold(hold);
		this.lockUse.released(committed);
		const release = this.connection instanceof ThreadConnection ? this.connection.takeReleaseState() : undefined;
		await this.flushThreadHolderError();
		const recorded = release?.freed === true ? undefined : this.holderRecord?.free();
		const leaving = this.leaving;
		this.leaving = undefined;
		// Gone before the turn is handed on, so the writer it wakes finds no ticket of this one ahead of it.
		await leaving?.left;
		if (leaving !== undefined || release?.hasWaiters !== false) {
			try {
				await this.writeQueue?.wakeNext(leaving?.ticket);
			} catch (cause) {
				this.degraded("wake-failed", cause);
			}
		}
		await recorded;
	}

	/**
	 * Records a degradation of the writers' queue once per reason, then emits it as a process warning for hosts that
	 * listen for one. The record is what stays readable where warnings are suppressed, as in Atomic's own processes;
	 * nothing fails.
	 */
	private degraded(reason: StorageWriterQueueDegradedReason, cause: unknown): void {
		if (this.degradations.has(reason)) return;
		const degradation = new StorageWriterQueueDegradedError(this.descriptor, reason, cause as StorageFailureCause);
		this.degradations.set(reason, degradation);
		process.emitWarning(degradation);
		reportDegradationInDebugMode(degradation);
	}

	writerQueueDegradation(): readonly StorageWriterQueueDegradedError[] {
		return [...this.degradations.values()];
	}

	/** Runs a writers'-queue file operation; a failure (an unwritable queue directory, say) is a typed storage failure. */
	private queueOp<T>(operation: () => T): T {
		try {
			return operation();
		} catch (cause) {
			throw new StorageWriterQueueUnusableError(this.descriptor, cause as StorageFailureCause);
		}
	}

	/** `queueOp` for the file work a waiting writer does off the event loop. */
	private async queueFileOp<T>(operation: () => Promise<T>): Promise<T> {
		try {
			return await operation();
		} catch (cause) {
			throw new StorageWriterQueueUnusableError(this.descriptor, cause as StorageFailureCause);
		}
	}

	/**
	 * Statements on the connection, each sent the moment it is called, so calls a transaction makes without awaiting
	 * the ones before run in the order it made them, as on a connection that runs each one as it is called.
	 */
	private createExecutor(
		active: () => boolean,
		lead?: TransactionLead,
		finish?: TransactionFinish,
		writeTx = false,
	): SqliteExecutor & { checkJsonbExtract(): Promise<boolean> } {
		/** Whether the transaction takes no more calls: its COMMIT went with its start, or its callback finished it. */
		const ended = () => lead?.ended === true || finish?.statements !== undefined;
		/** The next leading statement's answer when `sql` and `params` make it; otherwise the lead ends. */
		const ledBy = (sql: string, params: readonly SqliteValue[]) => {
			if (lead === undefined) return undefined;
			const next = lead.answered[0];
			if (next !== undefined && next.sql === sql && sameParams(next.params, params)) {
				lead.answered.shift();
				return next;
			}
			lead.answered.length = 0;
			return undefined;
		};
		const closedTransactionError = () =>
			unavailable(this.descriptor, new Error("SQLite transaction is no longer active"));
		const execute = async <T>(
			request: SingleRequest,
			params: readonly SqliteValue[] = [],
			answer?: (rows: SqliteRow[], changes: number) => T,
		): Promise<T> => {
			if (!active()) throw new StorageTransactionClosedError();
			const led = "sql" in request && answer !== undefined ? ledBy(request.sql, params) : ledBy("", []);
			if (led !== undefined) return answer!(led.rows, led.changes);
			if (lead?.aborted !== undefined) throw unavailable(this.descriptor, lead.aborted);
			if (ended()) throw new StorageTransactionClosedError();
			if (writeTx && this.connection instanceof ThreadConnection && this.connection.inTransaction === false)
				throw closedTransactionError();
			const invalidIndex = invalidTextParam(params);
			if (invalidIndex !== -1) throw new StorageInvalidTextError(invalidIndex);
			return this.call(request) as T | Promise<T>;
		};
		const executor = {
			checkJsonbExtract: () => execute<boolean>({ kind: "jsonbExtract" }),
			exec: (sql: string) => execute<void>({ kind: "exec", sql }),
			run: (sql: string, ...params: readonly SqliteValue[]) =>
				execute<{ changes: number }>({ kind: "run", sql, params }, params, (_rows, changes) => ({ changes })),
			get: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) =>
				execute<T | undefined>({ kind: "get", sql, params }, params, (rows) => rows[0] as T | undefined),
			all: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) =>
				execute<T[]>({ kind: "all", sql, params }, params, (rows) => rows as T[]),
		};
		// On the calling thread a sequence would hold the event loop for all of its statements.
		const connection = this.connection;
		if (connection instanceof ThreadConnection) {
			offerSequences(executor, (sequence) => {
				ledBy("", []);
				if (active() && lead?.aborted !== undefined)
					return Promise.reject(unavailable(this.descriptor, lead.aborted));
				if (active() && ended()) return Promise.reject(new StorageTransactionClosedError());
				if (active() && writeTx && connection.inTransaction === false)
					return Promise.reject(closedTransactionError());
				return this.sendSequence(connection, sequence, active);
			});
			if (finish !== undefined)
				offerFinish(executor, (statements) => {
					// One request carries them with the end: the end is the last of its statements.
					if (!active() || ended() || lead?.aborted !== undefined) return false;
					if (writeTx && connection.inTransaction === false) return false;
					if (statements.some(({ params }) => invalidTextParam(params) !== -1)) return false;
					// Strip any matching prefix already executed by `begin` or `lead` so those statements never run twice.
					let skip = 0;
					if (lead !== undefined) {
						while (skip < statements.length && skip < lead.answered.length) {
							const next = lead.answered[skip]!;
							const statement = statements[skip]!;
							if (
								statement.script === true ||
								next.sql !== statement.sql ||
								!sameParams(next.params, statement.params)
							)
								break;
							skip += 1;
						}
					}
					const remaining = skip === 0 ? statements : statements.slice(skip);
					if (remaining.length >= MAX_SEQUENCE_REQUEST_STATEMENTS) return false;
					ledBy("", []);
					finish.statements = remaining.map(({ sql, params, script }) =>
						sendableStatement({ sql, params: snapshotParams(params), ...(script === true ? { script } : {}) }),
					);
					return true;
				});
		}
		return executor;
	}

	/**
	 * The lead a transaction's callback is answered from, out of `led`, the answer of the `begin` or `lead` request that
	 * sent `statements`; undefined when that request sent none. `offset` skips prefix statements such as a `SAVEPOINT`
	 * prepended ahead of `statements`. `withCommit` says the request sent the COMMIT behind them, which ran unless a
	 * statement before it failed.
	 */
	private transactionLead(
		statements: readonly SqliteStatement[] | undefined,
		led: LeadAnswer | undefined,
		withCommit: boolean,
		offset = 0,
	): TransactionLead | undefined {
		if (led === undefined || statements === undefined) return undefined;
		const answered: TransactionLead["answered"] = led.answers
			.slice(offset, offset + statements.length)
			.map((answer, index) => ({ ...statements[index]!, ...answer }));
		const failedAt = led.failure === undefined ? undefined : led.answers.length - offset;
		const reachedCommit = withCommit && (failedAt === undefined || failedAt === statements.length);
		return {
			answered,
			ended: reachedCommit,
			...(reachedCommit && failedAt !== undefined
				? { commitFailure: led.failure, commitOpen: led.open === true }
				: {}),
			...(!reachedCommit && failedAt !== undefined && led.open !== true ? { aborted: led.failure } : {}),
		};
	}

	/**
	 * Ends the transaction its callback returned from: sends `end` (COMMIT or a savepoint's RELEASE), behind the statements
	 * the callback finished it with, in one request, or where its `begin` request sent the COMMIT already, reports that
	 * COMMIT's failure. A statement that fails there fails the transaction, as the COMMIT does.
	 */
	private async endTransaction(
		end: SequencedStatement,
		lead: TransactionLead | undefined,
		finish: TransactionFinish | undefined,
	): Promise<void> {
		if (lead?.aborted !== undefined) throw unavailable(this.descriptor, lead.aborted);
		if (lead?.ended === true) {
			if (lead.commitFailure !== undefined) throw unavailable(this.descriptor, lead.commitFailure);
			return;
		}
		const statements = finish?.statements;
		if (statements === undefined || statements.length === 0 || !(this.connection instanceof ThreadConnection)) {
			await this.executor.exec(end.sql);
			return;
		}
		await this.sendSequence(this.connection, { statements: [...statements, end] }, () => true);
	}

	/**
	 * Sends `sequence` to the connection's thread: `repeat` with the first statements as one request, and the rest in
	 * requests of at most `MAX_SEQUENCE_REQUEST_STATEMENTS`, each taken from `statements` and sent once the one before it
	 * has run. The thread reads the signal, through a flag shared with it, where a caller running the statements one at a
	 * time would check it. A statement whose text holds NUL fails as `run` fails it, after the statements before it ran.
	 */
	private async sendSequence(
		connection: ThreadConnection,
		{ repeat, statements, signal }: SqliteSequence,
		active: () => boolean,
	): Promise<number> {
		const repeats = repeat !== undefined && repeat.times > 0 ? repeat : undefined;
		const repeatInvalid = repeats === undefined ? -1 : invalidTextParam(repeats.statement.params);
		if (repeatInvalid !== -1) {
			signal?.throwIfAborted();
			throw new StorageInvalidTextError(repeatInvalid);
		}
		const watch = signal === undefined ? undefined : watchSignal(signal);
		try {
			const pending = statements[Symbol.iterator]();
			let invalid = -1;
			let taken = false;
			let repeated = 0;
			for (let first = true; !taken || first; first = false) {
				const batch: SequencedStatement[] = [];
				while (!taken && batch.length < MAX_SEQUENCE_REQUEST_STATEMENTS) {
					const next = pending.next();
					if (next.done === true) {
						taken = true;
						break;
					}
					invalid = invalidTextParam(next.value.params);
					if (invalid !== -1) {
						taken = true;
						break;
					}
					batch.push(sendableStatement(next.value));
				}
				if (batch.length === 0 && !(first && repeats !== undefined)) continue;
				if (!active()) throw new StorageTransactionClosedError();
				signal?.throwIfAborted();
				const request: SequenceRequest = {
					kind: "sequence",
					...(first && repeats !== undefined
						? { repeat: { ...repeats, statement: sendableStatement(repeats.statement) } }
						: {}),
					statements: batch,
					...(watch === undefined ? {} : { abort: watch.flag }),
				};
				const answer = (await connection.request(request).catch((cause: unknown) => {
					throw unavailable(this.descriptor, cause);
				})) as SequenceAnswer;
				if ("aborted" in answer) throw signal?.reason;
				if (first) repeated = answer.repeated;
			}
			if (invalid !== -1) {
				signal?.throwIfAborted();
				throw new StorageInvalidTextError(invalid);
			}
			return repeated;
		} finally {
			if (watch !== undefined) unwatchSignal(watch);
		}
	}

	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		if (this.closing) return Promise.reject(new StoreClosedError(this.descriptor));
		this.enqueued += 1;
		const result = this.tail.then(operation);
		this.tail = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	/**
	 * A statement queued after open transactions runs after them, so later transactions start a new batch. A `single`
	 * statement, one request to a connection thread, queued directly behind another is sent as soon as that one has
	 * been sent rather than once it is answered: the thread runs requests in the order they arrive, so it runs the two
	 * in the same order, but statements read together cost one wait for the thread instead of one each, which on a
	 * loaded machine is most of what they cost. Anything else still waits until everything queued before it settled.
	 */
	private enqueueStatement<T>(operation: () => Promise<T>, single = false): Promise<T> {
		const last = this.waitingBatches.at(-1);
		if (last !== undefined) last.open = false;
		if (!single || !(this.connection instanceof ThreadConnection) || this.closing) return this.enqueue(operation);
		const previous = this.lastStatement;
		const start = previous !== undefined && previous.position === this.enqueued ? previous.sent : this.tail;
		this.enqueued += 1;
		let markSent!: () => void;
		const sent = new Promise<void>((resolve) => {
			markSent = resolve;
		});
		const result = start.then(() => {
			try {
				return operation();
			} finally {
				markSent();
			}
		});
		this.lastStatement = { position: this.enqueued, sent };
		// Answered after every statement sent before it: the thread answers in the order it was sent.
		this.tail = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	exec(sql: string): Promise<void> {
		const made = this.holdScope();
		return this.enqueueStatement(
			() => this.besideHolds(made, { kind: "exec", sql }, false, () => this.executor.exec(sql)),
			true,
		);
	}

	run(sql: string, ...params: readonly SqliteValue[]) {
		const bound = snapshotParams(params);
		const made = this.holdScope();
		return this.enqueueStatement(
			() =>
				this.besideHolds(made, { kind: "run", sql, params: bound }, true, () => this.executor.run(sql, ...bound)),
			true,
		);
	}

	get<T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]): Promise<T | undefined> {
		const bound = snapshotParams(params);
		const made = this.holdScope();
		return this.enqueueStatement(
			() =>
				this.besideHolds(made, { kind: "get", sql, params: bound }, true, () =>
					this.executor.get<T>(sql, ...bound),
				),
			true,
		);
	}

	all<T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]): Promise<T[]> {
		const bound = snapshotParams(params);
		const made = this.holdScope();
		return this.enqueueStatement(
			() =>
				this.besideHolds(made, { kind: "all", sql, params: bound }, true, () =>
					this.executor.all<T>(sql, ...bound),
				),
			true,
		);
	}

	/**
	 * Where a call to a connection on the calling thread is made, read when it is made: the transaction callbacks it is
	 * made in, and whether it comes in behind a transaction (see `inBacklog`); see `besideHolds`.
	 */
	private holdScope(): { readonly scope: HoldScope | undefined; readonly backlog: boolean } | undefined {
		if (this.fileGate?.role !== "waits") return undefined;
		return { scope: currentHoldScope(), backlog: inBacklog(this.fileGate.file) };
	}

	/**
	 * Runs `call`, one call of a connection on the calling thread to a file, without holding this thread while another
	 * connection of this process, on a thread of its own, takes or holds the file's write lock: SQLite's busy handler
	 * would wait for that lock on this thread, which that connection's transaction needs to go on. While no such
	 * transaction is starting or open, and for every other connection, the call runs at once, as it always has; so does
	 * a call made inside that transaction's callback (`scope`), which the transaction waits for. Otherwise a single
	 * statement (`request`, run synchronously) whose plan proves a refusal has done nothing is tried at once with a busy
	 * timeout of 0 and, refused the lock, waits off this thread and is tried again (see `runTryingFirst`); any other runs
	 * as it always has; a script of several statements waits until no transaction of this thread holds the lock (see
	 * `modeOf`). A call made while an earlier call of the same connection waits is decided and run in its turn behind it
	 * (see `runDeferred`). Parameters `call` refuses (text with a NUL) are refused before anything else, as `call` would
	 * at once.
	 */
	private besideHolds<T>(
		made: { readonly scope: HoldScope | undefined; readonly backlog: boolean } | undefined,
		request: Extract<ConnectionRequest, { readonly kind: "exec" | "run" | "get" | "all" }>,
		single: boolean,
		call: () => Promise<T>,
	): Promise<T> {
		if (made === undefined || this.fileGate?.role !== "waits" || !(this.connection instanceof CallerThreadConnection))
			return call();
		const { file } = this.fileGate;
		const gate = heldElsewhere(file, made.scope, made.backlog);
		if (gate === undefined) return call();
		const params = "params" in request ? request.params : [];
		if (params.some((value) => typeof value === "string" && value.includes("\0"))) return call();
		const owner = this.connection;
		const database = owner.connection;
		const attempt = () => this.call(request) as T;
		const busy = () => unavailable(this.descriptor, sqliteBusyError());
		if (connectionWaits(gate, database))
			return runDeferred(file, gate, owner, database, { sql: request.sql, params, single }, attempt, call, busy);
		const mode = modeOf(gate, owner, database, request.sql, params, single);
		if (mode === "as before") return call();
		if (mode === "script") return runWhenFree(file, gate, owner, database, call, busy);
		return runTryingFirst(file, gate, owner, database, attempt, call, busy);
	}

	/** Idle-only housekeeping: do not join a batch, wait behind an operation on this handle or another handle's
	 * transaction, or get in front of writers already waiting on another process. */
	async tryMaintenance(callback: (tx: SqliteExecutor) => Promise<void>): Promise<boolean> {
		const scope = currentHoldScope();
		const position = this.enqueued;
		let idle = false;
		void this.tail.then(() => {
			idle = true;
		});
		await Promise.resolve();
		if (!idle || this.enqueued !== position || this.closing) return false;
		return this.enqueueStatement(async () => {
			const key = this.transactionIdentity;
			if (typeof key === "string" ? gates.files.has(key) : gates.connections.has(key)) return false;
			return gateTransaction(key, async () => {
				// The queue's directory outlives its writers: only a live ticket means a writer is waiting. One that cannot be
				// read counts as a writer waiting.
				const queue = this.writeQueue;
				const start = performance.now();
				const threadManaged = this.threadManagesLock();
				if (threadManaged) {
					try {
						let attempt = await this.attemptBegin(undefined, true);
						if (attempt === BEGIN_CONTENDED && queue !== undefined) {
							const waiting = await queue.liveTicketsOffLoop().catch(() => undefined);
							if (waiting === undefined || waiting.length > 0) return false;
							attempt = await this.attemptBegin();
						}
						if (attempt !== undefined) {
							await this.holderRecord?.free();
							return false;
						}
					} catch (error) {
						await this.holderRecord?.free();
						throw error;
					}
					this.lockUse.acquired(start);
				} else {
					if (queue !== undefined && (await queue.contendedOffLoop())) {
						const waiting = await queue.liveTicketsOffLoop().catch(() => undefined);
						if (waiting === undefined || waiting.length > 0) return false;
					}
					await this.holderRecord?.trying();
					try {
						const attempt = this.attemptBegin();
						if ((attempt instanceof Promise ? await attempt : attempt) !== undefined) {
							await this.holderRecord?.free();
							return false;
						}
					} catch (error) {
						await this.holderRecord?.free();
						throw error;
					}
					this.acquired(start);
				}
				return new Promise<boolean>((resolve, reject) => {
					void this.commitAlone({ callback, resolve: () => resolve(true), reject, scope }).catch(reject);
				});
			});
		});
	}

	/**
	 * Group commit: transactions queued while earlier work holds the connection join one `BEGIN IMMEDIATE … COMMIT`,
	 * each inside its own savepoint and in the order they were requested. A transaction that throws rolls back only
	 * its savepoint and rejects only its caller; every caller settles after the shared commit, so durability is the
	 * same as a transaction of its own. Under load one lock acquisition and one sync serve the whole batch, including
	 * the transactions requested while it waited for the lock. A batch waits for the lock as long as the most patient
	 * of its transactions.
	 */
	transaction<T>(
		callback: (transaction: SqliteExecutor) => Promise<T>,
		options?: SqliteTransactionOptions,
	): Promise<T> {
		if (options?.readOnly === true) {
			const connection = this.connection;
			if (connection instanceof ThreadConnection)
				return this.enqueueStatement(() => this.readOnThread(connection, callback, options.leading ?? []));
			return this.enqueueStatement(async () => {
				await this.executor.exec("BEGIN");
				let active = true;
				try {
					const value = await callback(this.createExecutor(() => active));
					active = false;
					await this.executor.exec("COMMIT");
					return value;
				} catch (cause) {
					active = false;
					try {
						await this.executor.exec("ROLLBACK");
					} catch (rollbackCause) {
						throw new StorageRollbackError(cause as StorageFailureCause, rollbackCause as StorageFailureCause);
					}
					throw cause;
				}
			});
		}
		if (this.closing) return Promise.reject(new StoreClosedError(this.descriptor));
		// Only a connection thread takes statements with its BEGIN; one on the calling thread runs each call as it is made.
		const lead = this.connection instanceof ThreadConnection ? writeLead(options) : undefined;
		return new Promise<T>((resolve, reject) => {
			const queued: QueuedTransaction = {
				callback,
				resolve: resolve as (value: unknown) => void,
				reject,
				lockWaitMs: options?.lockWaitMs,
				scope: currentHoldScope(),
				...(lead === undefined ? {} : { lead }),
			};
			const last = this.waitingBatches.at(-1);
			if (last?.open === true && last.members.length < MAX_GROUP_COMMIT_TRANSACTIONS) {
				last.members.push(queued);
				return;
			}
			this.startBatch([queued]);
		});
	}

	/**
	 * A read-only transaction on a connection thread, which it waits for once less at each end (#6560): `BEGIN` goes in
	 * one request with `leading`, the reads the callback makes first, whose answers the callback's calls get in order
	 * until one differs; that call, and every later one, is sent as before, in the same snapshot. A leading read that
	 * fails ends the answers there, so the call that makes it is sent and fails as it always would. The `COMMIT` is sent
	 * without waiting for its answer: it changes nothing a read-only transaction read, the thread runs it before anything
	 * sent after it, and rolls the transaction back where it fails. A callback that fails rolls it back and waits, as
	 * before.
	 */
	private async readOnThread<T>(
		connection: ThreadConnection,
		callback: (transaction: SqliteExecutor) => Promise<T>,
		leading: readonly SqliteStatement[],
	): Promise<T> {
		const lead: SqliteStatement[] = [];
		for (const { sql, params } of leading) {
			if (invalidTextParam(params) !== -1) break;
			lead.push({ sql, params: snapshotParams(params) });
		}
		const request = { kind: "read", statements: lead.map((each) => sendableStatement(each)) } as const;
		const answers = (await connection.request(request).catch((cause: unknown) => {
			throw unavailable(this.descriptor, cause);
		})) as SqliteRow[][];
		const answered = lead
			.slice(0, answers.length)
			.map((statement, index) => ({ ...statement, rows: answers[index]! }));
		let active = true;
		const executor = this.createExecutor(() => active);
		/** The rows of the next leading read when `sql` and `params` make it; otherwise the lead ends. */
		const ledBy = (sql: string, params: readonly SqliteValue[]): SqliteRow[] | undefined => {
			const next = answered[0];
			if (active && next !== undefined && next.sql === sql && sameParams(next.params, params)) {
				answered.shift();
				return next.rows;
			}
			answered.length = 0;
			return undefined;
		};
		const transaction: SqliteExecutor = {
			exec: (sql) => {
				answered.length = 0;
				return executor.exec(sql);
			},
			run: (sql, ...params) => {
				answered.length = 0;
				return executor.run(sql, ...params);
			},
			get: <R extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => {
				const rows = ledBy(sql, params);
				return rows === undefined ? executor.get<R>(sql, ...params) : Promise.resolve(rows[0] as R | undefined);
			},
			all: <R extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => {
				const rows = ledBy(sql, params);
				return rows === undefined ? executor.all<R>(sql, ...params) : Promise.resolve(rows as R[]);
			},
		};
		try {
			const value = await callback(transaction);
			active = false;
			connection.request({ kind: "endRead" }).catch(() => {});
			return value;
		} catch (cause) {
			active = false;
			try {
				await this.executor.exec("ROLLBACK");
			} catch (rollbackCause) {
				throw new StorageRollbackError(cause as StorageFailureCause, rollbackCause as StorageFailureCause);
			}
			throw cause;
		}
	}

	private startBatch(members: QueuedTransaction[]): void {
		const batch: PendingBatch = { members, position: 0, open: true };
		this.waitingBatches.push(batch);
		void this.enqueue(() => this.commitBatch(batch));
		batch.position = this.enqueued;
	}

	private commitBatch(batch: PendingBatch): Promise<void> {
		// The batch ahead of it took its transactions along when it got the lock.
		if (this.waitingBatches[0] !== batch) return Promise.resolve();
		this.waitingBatches.shift();
		return gateTransaction(this.transactionIdentity, () => this.runBatch(batch, true));
	}

	/**
	 * Takes the write lock for the batch, then commits it on its own or as a group. On its first acquisition the
	 * transactions requested directly behind it while it waited join it: otherwise they would queue for the lock all
	 * over again once it lets go. Members left after the hold budget take the lock again with nothing new, so other
	 * connections to the file wait for at most one batch of this one's.
	 *
	 * The first member's leading statements go in the request that takes the lock, and so does its COMMIT where it names
	 * only those (`leadingOnly`) and nothing is queued to join it: that transaction is then one request (#6560).
	 */
	private async runBatch(batch: PendingBatch, firstAcquisition: boolean): Promise<void> {
		const first = batch.members[0]!;
		const willGroup =
			batch.members.length > 1 || (firstAcquisition && this.waitingBatches[0]?.position === batch.position + 1);
		const withCommit = first.lead?.only === true && !willGroup;
		const withSavepoint =
			first.lead !== undefined &&
			willGroup &&
			this.connection instanceof ThreadConnection &&
			this.connection.inTransaction !== undefined;
		const statements =
			first.lead === undefined
				? undefined
				: withCommit
					? [...first.lead.statements, COMMIT]
					: withSavepoint
						? [{ sql: "SAVEPOINT atomic_group_0", params: [] }, ...first.lead.statements]
						: first.lead.statements;
		let led: LeadAnswer | undefined;
		try {
			led = await this.begin(this.lockWait(batch.members), statements);
		} catch (cause) {
			for (const queued of batch.members.splice(0)) queued.reject(cause);
			return;
		}
		const savepointRan = withSavepoint && led !== undefined && led.answers.length >= 1;
		const lead =
			withSavepoint && led !== undefined && led.answers.length === 0 && led.failure !== undefined
				? { answered: [], ended: false, ...(led.open === true ? {} : { aborted: led.failure }) }
				: this.transactionLead(first.lead?.statements, led, withCommit, savepointRan ? 1 : 0);
		// A transaction its start committed takes nobody along: they wait for the lock once more.
		if (firstAcquisition && lead?.ended !== true) this.absorbNext(batch);
		await (batch.members.length === 1
			? this.commitAlone(batch.members.pop()!, lead)
			: this.commitMembers(batch, lead, savepointRan));
	}

	/**
	 * Moves the transactions of the batches queued directly behind this one (no statement between them) into this one,
	 * up to the batch size limit. They run after this batch's own, in the order they were requested.
	 */
	private absorbNext(batch: PendingBatch): void {
		for (let next = this.waitingBatches[0]; next?.position === batch.position + 1; next = this.waitingBatches[0]) {
			batch.members.push(...next.members.splice(0, MAX_GROUP_COMMIT_TRANSACTIONS - batch.members.length));
			if (next.members.length > 0) return;
			this.waitingBatches.shift();
			batch.position = next.position;
		}
	}

	private lockWait(batch: readonly QueuedTransaction[]): number {
		return Math.max(...batch.map((queued) => queued.lockWaitMs ?? this.lockWaitMs));
	}

	/**
	 * A transaction with nobody queued with it commits on its own, without savepoints. `lead` answers its first calls; a
	 * COMMIT its start sent already let go of the lock, which is handed on before the callback reads the answers.
	 */
	private async commitAlone(queued: QueuedTransaction, lead?: TransactionLead): Promise<void> {
		let active = true;
		const finish: TransactionFinish = { end: COMMIT };
		const executor = () => this.createExecutor(() => active, lead, finish, true);
		if (lead?.ended === true && lead.commitFailure === undefined) {
			await this.released(true);
			try {
				queued.resolve(await runInHold(undefined, queued.scope, () => queued.callback(executor())));
			} catch (cause) {
				queued.reject(cause);
			} finally {
				active = false;
			}
			return;
		}
		try {
			const value = await runInHold(this.current.hold, queued.scope, () => queued.callback(executor()));
			active = false;
			await this.endTransaction(COMMIT, lead, finish);
			await this.released(true);
			queued.resolve(value);
		} catch (cause) {
			active = false;
			try {
				// A failure of its leading statements, or of a bundled COMMIT that SQLite rolled back itself, left nothing to roll back.
				if (lead?.aborted === undefined && !(lead?.ended === true && lead.commitOpen !== true))
					await this.executor.exec("ROLLBACK");
			} catch (rollbackCause) {
				await this.released(false);
				queued.reject(new StorageRollbackError(cause as StorageFailureCause, rollbackCause as StorageFailureCause));
				return;
			}
			await this.released(false);
			queued.reject(cause);
		}
	}

	/**
	 * Runs the batch's members in one transaction, for at most `groupCommitHoldMs`: members left when it runs out
	 * wait for the lock again, still ahead of anything queued after them. `lead` answers the first member's first calls:
	 * when `firstHasSavepoint` is false, its leading statements ran before any savepoint (later members arrived while
	 * `begin` ran), so its failure rolls back the transaction, in which nothing else has run, and the others take the
	 * lock again. Each member with a savepoint bundles its `SAVEPOINT` with its leading statements in one request when
	 * supported by the connection thread.
	 */
	private async commitMembers(batch: PendingBatch, lead?: TransactionLead, firstHasSavepoint = false): Promise<void> {
		const began = performance.now();
		const outcomes: TransactionOutcome[] = [];
		if (lead !== undefined && !firstHasSavepoint) {
			const first = batch.members[0]!;
			let active = true;
			try {
				const value = await runInHold(this.current.hold, first.scope, () =>
					first.callback(this.createExecutor(() => active, lead, undefined, true)),
				);
				active = false;
				// A transaction that already ended runs nobody else, whatever the callback made of the failure.
				if (lead.aborted !== undefined) throw unavailable(this.descriptor, lead.aborted);
				if (this.connection instanceof ThreadConnection && this.connection.inTransaction === false)
					throw unavailable(this.descriptor, new Error("SQLite transaction is no longer active"));
				outcomes.push({ ok: true, value });
			} catch (cause) {
				active = false;
				let failure = cause;
				try {
					if (lead.aborted === undefined) await this.executor.exec("ROLLBACK");
				} catch (rollbackCause) {
					failure = new StorageRollbackError(cause as StorageFailureCause, rollbackCause as StorageFailureCause);
				}
				await this.released(false);
				batch.members.shift()!.reject(failure);
				if (batch.members.length > 0) await this.runBatch(batch, false);
				return;
			}
		}
		for (const queued of batch.members.slice(outcomes.length)) {
			if (outcomes.length > 0 && performance.now() - began >= this.groupCommitHoldMs) break;
			const savepoint = `atomic_group_${outcomes.length}`;
			const release: SequencedStatement = { sql: `RELEASE ${savepoint}`, params: [] };
			const finish: TransactionFinish = { end: release };
			let active = true;
			let memberLead: TransactionLead | undefined;
			try {
				if (outcomes.length === 0 && firstHasSavepoint) {
					memberLead = lead;
				} else if (
					queued.lead !== undefined &&
					this.connection instanceof ThreadConnection &&
					this.connection.inTransaction !== undefined
				) {
					const led = (await this.connection
						.request({
							kind: "lead",
							statements: [{ sql: `SAVEPOINT ${savepoint}`, params: [] }, ...queued.lead.statements],
						})
						.catch((cause: unknown) => {
							throw unavailable(this.descriptor, cause);
						})) as LeadAnswer | undefined;
					if (led === undefined) {
						await this.executor.exec(`SAVEPOINT ${savepoint}`);
					} else {
						if (led.answers.length === 0 && led.failure !== undefined)
							throw unavailable(this.descriptor, led.failure);
						memberLead = this.transactionLead(queued.lead.statements, led, false, 1);
					}
				} else {
					await this.executor.exec(`SAVEPOINT ${savepoint}`);
				}
				const value = await runInHold(this.current.hold, queued.scope, () =>
					queued.callback(this.createExecutor(() => active, memberLead, finish, true)),
				);
				active = false;
				await this.endTransaction(release, memberLead, finish);
				outcomes.push({ ok: true, value });
			} catch (cause) {
				active = false;
				try {
					await this.executor.exec(`ROLLBACK TO ${savepoint}`);
					await this.executor.exec(`RELEASE ${savepoint}`);
				} catch (rollbackCause) {
					await this.abandonMembers(batch, outcomes, cause, rollbackCause);
					return;
				}
				outcomes.push({ ok: false, error: cause });
			}
		}
		const ran = batch.members.splice(0, outcomes.length);
		let commitCause: unknown;
		let committed = true;
		try {
			await this.executor.exec("COMMIT");
		} catch (cause) {
			committed = false;
			commitCause = cause;
			await this.rollbackQuietly();
		}
		await this.released(committed);
		ran.forEach((queued, index) => {
			const outcome = outcomes[index]!;
			if (!committed) queued.reject(outcome.ok ? commitCause : outcome.error);
			else if (outcome.ok) queued.resolve(outcome.value);
			else queued.reject(outcome.error);
		});
		if (batch.members.length > 0) await this.runBatch(batch, false);
	}

	/**
	 * A savepoint that cannot be rolled back leaves the whole transaction unusable: earlier members lose their
	 * uncommitted writes and fail, the failing member reports both causes, and members that have not run yet get a
	 * fresh transaction right away, still ahead of anything queued after them, because nothing of theirs has happened.
	 */
	private async abandonMembers(
		batch: PendingBatch,
		outcomes: TransactionOutcome[],
		cause: unknown,
		rollbackCause: unknown,
	): Promise<void> {
		await this.rollbackQuietly();
		await this.released(false);
		const failed = outcomes.length;
		const ran = batch.members.splice(0, failed + 1);
		ran.slice(0, failed).forEach((queued, index) => {
			const outcome = outcomes[index]!;
			queued.reject(outcome.ok ? unavailable(this.descriptor, rollbackCause) : outcome.error);
		});
		ran[failed]!.reject(new StorageRollbackError(cause as StorageFailureCause, rollbackCause as StorageFailureCause));
		if (batch.members.length > 0) await this.runBatch(batch, false);
	}

	private async rollbackQuietly(): Promise<void> {
		try {
			await this.executor.exec("ROLLBACK");
		} catch {
			// SQLite already rolled the transaction back; there is nothing left to undo.
		}
	}

	/**
	 * Offers `openReader`: each reader is a connection of its own to the database's file, which `open` opens, with a
	 * call queue of its own; in WAL mode it reads the last commit without waiting for this connection's writes.
	 */
	offerReaders(open: () => Promise<SqliteDatabase>): void {
		this.openReader = async () => {
			if (this.closing) throw new StoreClosedError(this.descriptor);
			const reader = (await open()) as NodeSqliteDatabase;
			if (this.closing) {
				await reader.close();
				throw new StoreClosedError(this.descriptor);
			}
			this.readers.add(reader);
			reader.closed = () => this.readers.delete(reader);
			return reader;
		};
	}

	close(): Promise<void> {
		if (!this.closePromise) {
			this.closing = true;
			const readers = Promise.allSettled([...this.readers].map((reader) => reader.close()));
			this.closePromise = Promise.all([this.tail, readers]).then(async () => {
				try {
					if (this.fileGate?.role === "waits") forgetPlans(this.fileGate.file, this.connection);
					await this.holderRecord?.close();
					await this.call({ kind: "close" });
				} finally {
					this.wrappedUse?.release();
					this.fileLock?.release();
					this.openFile?.release();
					await releaseOpenLock(this.openLock, this.directoryHeld);
					this.closed?.();
				}
			});
		}
		return this.closePromise;
	}
}

/** Rejects a group-commit budget that is not a finite number of milliseconds, 0 or more, before anything opens. */
function groupCommitHold(value: number | undefined): number {
	if (value === undefined) return DEFAULT_GROUP_COMMIT_HOLD_MS;
	if (!Number.isFinite(value) || value < 0)
		throw new StorageConfigError(
			"sdk",
			"groupCommitHoldMs",
			"non-negative-finite-number-required",
			`Pass a finite number of milliseconds, 0 or more, or omit it for the default of ${DEFAULT_GROUP_COMMIT_HOLD_MS} ms`,
		);
	return value;
}

/**
 * Longest Windows database path SQLite opens as written. SQLite's Windows file calls fail a path, or the `-journal`,
 * `-wal` or `-shm` file beside it, over 260 characters (`MAX_PATH`) with code 14 (#5139); this leaves room for those.
 */
const WINDOWS_SQLITE_PLAIN_PATH_LIMIT = 240;

/**
 * The path SQLite opens `path` by. On Windows a file path longer than SQLite can open as written takes the `\\?\`
 * long-path form, which SQLite accepts at any length (#5139). Every other path, `:memory:`, `file:` URIs and every
 * path on other platforms are passed unchanged, so the database's location reads as before wherever it fits.
 */
export function sqliteFilePath(path: string, platform: NodeJS.Platform = process.platform): string {
	if (platform !== "win32" || path === ":memory:" || path.startsWith("file:")) return path;
	return win32.resolve(path).length > WINDOWS_SQLITE_PLAIN_PATH_LIMIT ? win32.toNamespacedPath(path) : path;
}

/** `location` without the `\\?\` or `\\?\UNC\` prefix of the Windows long-path form: the path it names. */
export function ordinarySqlitePath<T extends string | null>(location: T): T {
	if (location === null) return location;
	if (location.startsWith("\\\\?\\UNC\\")) return `\\\\${location.slice(8)}` as T;
	if (location.startsWith("\\\\?\\")) return location.slice(4) as T;
	return location;
}

/**
 * Opens an in-memory database (see `isInMemoryDatabase`) on the calling thread: it has no file, so neither opening it
 * nor its statements wait for the disk, and SQLite's busy handler never waits for it, since no connection of any
 * process holds a lock on it.
 */
function openOnCallerThread(
	Database: typeof DatabaseSync,
	path: string,
	readOnly: boolean,
): { readonly connection: CallerThreadConnection; readonly location: string | null } {
	const connection = new Database(path, { readOnly });
	return { connection: new CallerThreadConnection(connection, true), location: connection.location() };
}

/**
 * Opens `path` with SQLite on a thread of its own, through the long-path form when it needs it, and reports its
 * location as the ordinary path, so every reader of it (identity, error messages, callers comparing paths) sees the
 * path it was given whatever its length (#5139).
 */
async function openOnOwnThread(
	path: string,
	readOnly: boolean,
	busyTimeoutMs: number,
	reservedThread?: ThreadConnection,
	heldDir?: HeldDirectoryIdentity,
): Promise<{ readonly connection: ThreadConnection; readonly location: string | null }> {
	const options = {
		readOnly,
		openAs: sqliteFilePath(path),
		busyTimeoutMs,
		...(heldDir === undefined ? {} : { heldDir }),
	};
	const { connection, location } =
		reservedThread !== undefined
			? await ThreadConnection.openExisting(reservedThread, path, options)
			: await ThreadConnection.open(path, options);
	return { connection, location: ordinarySqlitePath(location) };
}

/**
 * Ensures `targetFile` exists inside a caller-held directory without creating missing parent directories, returning
 * its file identity so SQLite can open it with `mode=rw` without creating a file on its worker thread (or bound by
 * `expectedFile` on Windows paths over `WINDOWS_SQLITE_PLAIN_PATH_LIMIT`, where SQLite requires the `\\?\` form).
 *
 * When the file already exists (`EEXIST`), reads its identity with `stat` only: opening and closing a raw descriptor
 * on an existing SQLite file would drop this process's POSIX advisory (`fcntl`) locks on other open connections.
 * Never unlinks `targetFile` by pathname if `directoryHeld` is lost, preserving any live file a replacement broker
 * initialized.
 */
async function ensureHeldDatabaseFile(
	targetFile: string,
	directoryHeld: HeldDirectoryGuard,
	heldThread: ThreadConnection,
): Promise<{ readonly identity: string | undefined }> {
	if (!checkHeld(directoryHeld)) throw new Error(`${dirname(targetFile)} was removed`);
	const rawIdentity = await heldThread.request({
		kind: "heldEnsureDatabaseFile",
		dir: heldDirIdentity(directoryHeld)!,
		targetFile,
	});
	if (!checkHeld(directoryHeld)) throw new Error(`${dirname(targetFile)} was removed`);
	return { identity: typeof rawIdentity === "string" ? rawIdentity : undefined };
}

export async function openNodeSqliteDatabase(
	path: string,
	// Not destructured here: the published declaration would name the @internal options in its parameter pattern.
	options: {
		busyTimeoutMs?: number;
		lockWaitMs?: number;
		readOnly?: boolean;
		/**
		 * @internal The file's open lock, which the caller holds exclusively (`takeExclusiveSqliteOpenLock`): this open
		 * takes none of its own, fails unless the file it opens is the one that lock is for, and leaves the lock alone.
		 */
		openLockHeld?: ExclusiveSqliteOpenLock;
		/**
		 * @internal The file this open must reach: its path with links resolved (`target`) and its identity when the
		 * caller chose it (`file`, as `fileIdentity` gives it). The open configures nothing until it has confirmed that
		 * file, and fails otherwise, as when another file was put at the path meanwhile.
		 */
		expectedFile?: { readonly target: string; readonly file: string | undefined };
		/**
		 * @internal Directory hold proving the caller's parent directory is still the directory it created (`holdDirectory`).
		 * When set with `{ path, identity }`, all open-lock, database-file, holder, and writer-queue mutations check the
		 * directory identity immediately before mutating on the connection's worker thread. Neither the open nor any
		 * side-artifact creates the parent directory recursively or unlinks paths after hold loss.
		 */
		directoryHeld?: HeldDirectoryGuard;
		/**
		 * How long one group commit runs queued transactions before it commits them and lets other processes' writers
		 * take the lock (`DEFAULT_GROUP_COMMIT_HOLD_MS` when omitted). Checked between transactions, so one
		 * transaction is never split. 0 commits each transaction on its own.
		 */
		groupCommitHoldMs?: number;
	} = {},
): Promise<SqliteDatabase> {
	const {
		busyTimeoutMs = 5000,
		lockWaitMs = DEFAULT_NODE_SQLITE_LOCK_WAIT_MS,
		readOnly = false,
		groupCommitHoldMs,
		openLockHeld,
		expectedFile,
		directoryHeld,
	} = options;
	const holdMs = groupCommitHold(groupCommitHoldMs);
	const descriptor = { adapter: "node-sqlite", location: path };
	// Load node:sqlite on first open: importing it prints Node's experimental warning, which every importer of the
	// package entry point would otherwise see.
	let Database: typeof DatabaseSync;
	try {
		({ DatabaseSync: Database } = await import("node:sqlite"));
	} catch (cause) {
		throw new StorageAdapterLoadError("node:sqlite", cause as StorageFailureCause);
	}
	loadedDatabaseSync ??= Database;
	const targetFile = sqliteTargetFilePath(path);
	const heldDir = heldDirIdentity(directoryHeld);
	let reservedThread: ThreadConnection | undefined;
	let heldOpenLock: HeldOpenLock | undefined;
	let connection: SqliteConnection | undefined;
	let opening: NodeSqliteDatabase | undefined;
	try {
		// A store's missing folders are made private whatever the umask (one that is there keeps its mode): `atomic storage
		// cleanup` refuses a store in a folder another account, or another member of its group, could change.
		if (!readOnly && targetFile !== undefined) {
			if (directoryHeld !== undefined) {
				if (!checkHeld(directoryHeld)) throw new Error(`${dirname(targetFile)} was removed`);
			} else {
				await mkdir(dirname(targetFile), { recursive: true, mode: 0o700 });
			}
		} else if (directoryHeld !== undefined && !checkHeld(directoryHeld)) {
			throw new Error(`${dirname(targetFile ?? path)} was removed`);
		}
		if (heldDir !== undefined && !isInMemoryDatabase(path)) {
			reservedThread = ThreadConnection.acquire();
		}
		// A file that is not there yet, or still empty, is created with incremental auto-vacuum, so `atomic storage cleanup`
		// can return its free space to the disk while sessions keep it open. SQLite fixes the mode once the first page is
		// written, so it is set only on such a file: on any other, setting it would take the write lock on every open.
		const newFile =
			!readOnly &&
			targetFile !== undefined &&
			!isInMemoryDatabase(path) &&
			(await stat(targetFile).then(
				(stats) => stats.size === 0,
				(error: unknown) => isMissingFile(error),
			));
		heldOpenLock =
			openLockHeld !== undefined
				? undefined
				: await acquireOpenLock(targetFile, readOnly, busyTimeoutMs, directoryHeld, reservedThread);
		let openPath = path;
		let effectiveExpected = expectedFile;
		if (directoryHeld !== undefined && !readOnly && targetFile !== undefined && !isInMemoryDatabase(path)) {
			const preparedFile = await ensureHeldDatabaseFile(targetFile, directoryHeld, reservedThread!);
			// Windows paths over 240 chars need the `\\?\` plain-path form (`sqliteFilePath`), which SQLite cannot open
			// via `file:...?mode=rw` without `LongPathsEnabled`; keeping `path` there preserves durable wake queues on
			// deep Windows directories while still refusing parent directory recreation and failing closed on hold loss.
			if (process.platform !== "win32" || win32.resolve(targetFile).length <= WINDOWS_SQLITE_PLAIN_PATH_LIMIT) {
				openPath = `${pathToFileURL(targetFile).href}?mode=rw`;
			}
			if (effectiveExpected === undefined && preparedFile.identity !== undefined) {
				effectiveExpected = {
					target: heldOpenLock?.target ?? (await databaseRealPath(targetFile)),
					file: preparedFile.identity,
				};
			}
		}
		// The directory of this connection's write-lock record, made ready while the connection opens. It is named after
		// the file the open lock names, which is the database's own unless a link takes the open elsewhere.
		const likely =
			readOnly || isInMemoryDatabase(path) || directoryHeld !== undefined ? undefined : heldOpenLock?.target;
		const holders =
			likely === undefined ? undefined : { target: likely, ready: prepareHolderDirectory(holderDirectory(likely)) };
		if (directoryHeld !== undefined && !checkHeld(directoryHeld))
			throw new Error(`${dirname(targetFile ?? path)} was removed`);
		// A file-backed connection runs on a thread of its own, so opening it, waiting for its locks and its synced
		// commits never hold this thread (#5376).
		const opened = isInMemoryDatabase(path)
			? openOnCallerThread(Database, path, readOnly)
			: await openOnOwnThread(openPath, readOnly, busyTimeoutMs, reservedThread, heldDir);
		const configured = opened.connection;
		connection = configured;
		reservedThread = undefined;
		const exec = (sql: string) => send(configured, { kind: "exec", sql });
		const configure = () => {
			const started = Promise.resolve(
				readOnly
					? exec(`PRAGMA busy_timeout=${busyTimeoutMs}`)
					: configureConnection(
							exec,
							busyTimeoutMs,
							"PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
							newFile ? "PRAGMA auto_vacuum=INCREMENTAL" : undefined,
						),
			);
			started.catch(() => {});
			return started;
		};
		// The connection's settings, in one request where nothing refuses them, go to its thread while the rest of the
		// open waits for the file system's threads: they need nothing of each other. An open bound to a file, under a lock
		// the caller holds or to the file it expects, configures nothing until it has found that very file: switching
		// another file to the write-ahead log would change it.
		const bound = openLockHeld ?? effectiveExpected ?? directoryHeld;
		let settings = bound === undefined ? configure() : undefined;
		const location = opened.location;
		const identity =
			location === null
				? connection
				: heldOpenLock?.target !== undefined && location === targetFile
					? heldOpenLock.target
					: await databaseRealPath(location);
		if (
			openLockHeld === undefined &&
			typeof identity === "string" &&
			heldOpenLock !== undefined &&
			heldOpenLock.target !== identity
		) {
			const lockThread = connection instanceof ThreadConnection ? connection : undefined;
			await releaseOpenLock(heldOpenLock, directoryHeld);
			heldOpenLock = await acquireOpenLock(identity, readOnly, busyTimeoutMs, directoryHeld, lockThread);
		}
		// An open under a lock the caller holds reaches the very file that lock is for, or fails.
		if (
			openLockHeld !== undefined &&
			(identity !== openLockHeld.target || (await fileIdentityAsync(openLockHeld.target)) !== openLockHeld.file)
		)
			throw new Error(`${path} is no longer the file whose open lock is held`);
		// An open bound to the file the caller expects reaches that very file, or fails.
		if (
			effectiveExpected !== undefined &&
			(identity !== effectiveExpected.target ||
				(await fileIdentityAsync(effectiveExpected.target)) !== effectiveExpected.file)
		)
			throw new Error(`${path} is no longer the file this open expects`);
		if (directoryHeld !== undefined && !checkHeld(directoryHeld))
			throw new Error(`${dirname(targetFile ?? path)} was removed`);
		// These checks are of the path, before and after the open. A process that swaps another file in and back around
		// the open would pass them, but only a process that can rename files in the store's folder can: one that runs as
		// this account, which could already rewrite the store directly, or as root. `atomic storage cleanup` refuses a
		// store in a folder any other account could change (`storeFolderRefusal`), so that race is no privilege boundary,
		// and no check here claims to defend it.
		settings ??= configure();
		// A file this process may also reach through a connection on the calling thread; see `FileHold`.
		const gateFile =
			typeof identity === "string" && connection instanceof ThreadConnection
				? await fileIdentityAsync(identity)
				: undefined;
		const database = new NodeSqliteDatabase(
			connection,
			descriptor,
			identity,
			lockWaitMs,
			holdMs,
			heldOpenLock,
			gateFile === undefined ? undefined : { file: gateFile, role: "holds" },
			directoryHeld,
		);
		Object.defineProperty(database, "readOnly", { value: readOnly });
		if (!isInMemoryDatabase(path))
			database.offerReaders(() =>
				openNodeSqliteDatabase(path, {
					busyTimeoutMs,
					readOnly: true,
					...(directoryHeld === undefined ? {} : { directoryHeld }),
				}),
			);
		opening = database;
		const [configuredSettings] = await Promise.allSettled([
			settings,
			readOnly ? undefined : database.openHolderRecord(holders?.target === identity ? holders.ready : undefined),
		]);
		if (configuredSettings.status === "rejected") throw configuredSettings.reason;
		if (directoryHeld !== undefined && !checkHeld(directoryHeld))
			throw new Error(`${dirname(targetFile ?? path)} was removed`);
		return database;
	} catch (cause) {
		try {
			// A database already made closes its connection, its write-lock record and its locks, as `close` does.
			if (opening !== undefined) await opening.close();
			else if (connection !== undefined) await send(connection, { kind: "close" });
			else if (reservedThread !== undefined) await reservedThread.request({ kind: "close" });
		} catch {
			// Preserve the opening failure if cleanup also fails.
		} finally {
			if (opening === undefined) await releaseOpenLock(heldOpenLock, directoryHeld);
		}
		throw unavailable(descriptor, cause);
	}
}

/** The busy timeout `wrapNodeSqliteDatabase` sets on a caller's connection. */
const WRAPPED_BUSY_TIMEOUT_MS = 5000;

export function wrapNodeSqliteDatabase(connection: DatabaseSync): SqliteDatabase {
	const descriptor = { adapter: "node-sqlite", location: ":memory:" };
	let heldOpenLock: HeldOpenLock | undefined;
	try {
		descriptor.location = ordinarySqlitePath(connection.location()) || ":memory:";
		heldOpenLock = acquireOpenLockSync(descriptor.location);
		connection.exec(`PRAGMA busy_timeout=${WRAPPED_BUSY_TIMEOUT_MS}`);
		// SQLite does not wait for another process's lock while it changes the mode; the switch waits itself.
		switchToWriteAheadLogSync((sql) => connection.exec(sql), WRAPPED_BUSY_TIMEOUT_MS);
		connection.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
		const gateFile = descriptor.location === ":memory:" ? undefined : fileIdentity(descriptor.location);
		return new NodeSqliteDatabase(
			new CallerThreadConnection(connection, false),
			descriptor,
			connection,
			undefined,
			undefined,
			heldOpenLock,
			gateFile === undefined ? undefined : { file: gateFile, role: "waits" },
		);
	} catch (cause) {
		void releaseOpenLock(heldOpenLock);
		throw unavailable(descriptor, cause);
	}
}

/**
 * How one database handle has used the write lock over the last 10 seconds, and how many writers wait for it now in
 * any process. Throws `StorageUnsupportedOperationError` for a handle that `openNodeSqliteDatabase` or
 * `wrapNodeSqliteDatabase` did not return, and `StorageUnavailableError` when the writers' queue cannot be read.
 */
export function getWriterQueueStats(database: SqliteDatabase): WriterQueueStats {
	if (!(database instanceof NodeSqliteDatabase))
		throw new StorageUnsupportedOperationError(database.descriptor, "getWriterQueueStats");
	return database.writerQueueStats();
}

/**
 * What the writers' queue of a database handle has given up on, once per reason in the order it first happened, as
 * `StorageWriterQueueDegradedError`s: a waiting writer that cannot watch its ticket, a writer that could not notify
 * the next one, an abandoned ticket that could not be removed. Empty while the queue is healthy, and for a handle
 * without a cross-process queue (in-memory or wrapped). Transactions keep working through each of them; the same
 * errors are also emitted as process warnings, which Atomic's own processes suppress. Throws
 * `StorageUnsupportedOperationError` for a handle that `openNodeSqliteDatabase` or `wrapNodeSqliteDatabase` did not
 * return.
 */
export function getWriterQueueDegradation(database: SqliteDatabase): readonly StorageWriterQueueDegradedError[] {
	if (!(database instanceof NodeSqliteDatabase))
		throw new StorageUnsupportedOperationError(database.descriptor, "getWriterQueueDegradation");
	return database.writerQueueDegradation();
}
