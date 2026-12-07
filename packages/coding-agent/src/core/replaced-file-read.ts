import { lstatSync, type Stats } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { sleepFor } from "@bastani/atomic-timers";
import { readTextFileSync } from "../utils/read-text-file.ts";
import { RENAME_RETRY_BUDGET_MS } from "./rename-retry.ts";

/**
 * How long a read without a file's save lock waits for a save in progress that left the file missing or refused: as
 * long as the save's rename keeps trying. On Windows, a rename over a file another process has open deletes the file
 * the name held and fails, so the name is missing until a later attempt succeeds (#4952).
 */
export const REPLACED_FILE_READ_WAIT_MS = RENAME_RETRY_BUDGET_MS;
const REPLACED_FILE_READ_POLL_MS = 10;
const readSleeper = new Int32Array(new SharedArrayBuffer(4));

/** When a wait for saves in progress that starts now ends, by the monotonic clock: one wait may cover several reads. */
export function replacedFileReadDeadline(): number {
	return performance.now() + REPLACED_FILE_READ_WAIT_MS;
}

/** The lock a file's saves hold while they replace it whole with a rename. */
export interface SaveLock {
	/** The lock folder, or how to find it when a read needs it. */
	readonly lockPath: string | (() => string);
	/** How old the lock must be before it is judged left by a killed process. */
	readonly lockStaleMs: number;
}

/** {@link SaveLock} for an asynchronous wait: finding the lock may wait. */
export interface SaveLockAsync {
	readonly lockPath: string | (() => string | Promise<string>);
	readonly lockStaleMs: number;
}

/** Which file to read, and the lock its saves hold. */
export interface ReplacedFile extends SaveLock {
	readonly path: string;
	/** Whether a read that failed with `error` means the file is not there; ENOENT by default. */
	readonly isMissing?: (error: NodeJS.ErrnoException) => boolean;
}

/** {@link ReplacedFile} for an asynchronous read: finding the lock and judging a failure may wait. */
export interface ReplacedFileAsync extends SaveLockAsync {
	readonly path: string;
	readonly isMissing?: (error: NodeJS.ErrnoException) => boolean | Promise<boolean>;
}

/**
 * Whether reading a file failed as it can while another process saves it on Windows: missing (the rename deleted the
 * file the name held and has not put the new one there yet), or refused (that file is still being deleted).
 */
export function isSaveGap(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"));
}

/**
 * Whether a save holds the lock now: its lock folder (not a file or a link of that name) exists and is not stale. Its age
 * is by the wall clock, as the folder's time is.
 */
function saveInProgress(lock: SaveLock): boolean {
	try {
		return isFreshLock(
			lstatSync(typeof lock.lockPath === "string" ? lock.lockPath : lock.lockPath()),
			lock.lockStaleMs,
		);
	} catch {
		return false;
	}
}

async function saveInProgressAsync(lock: SaveLockAsync): Promise<boolean> {
	try {
		const lockPath = typeof lock.lockPath === "string" ? lock.lockPath : await lock.lockPath();
		return isFreshLock(await lstat(lockPath), lock.lockStaleMs);
	} catch {
		return false;
	}
}

function isFreshLock(lock: Stats, staleMs: number): boolean {
	return lock.isDirectory() && Date.now() - lock.mtimeMs < staleMs;
}

/** How long to wait before trying again: a poll, or what is left of the wait if that is less. */
function pollMs(deadline: number): number {
	return Math.max(0, Math.min(REPLACED_FILE_READ_POLL_MS, deadline - performance.now()));
}

/**
 * Runs `attempt`, and while it fails as `isGap` says a save in progress can make it fail, and a save holds `lock`, waits
 * for that save until `deadline` and runs it again. When it stops waiting (no save in progress, or the time is up) it
 * runs `attempt` once more, as a save may have just ended, and a failure then is thrown.
 */
export function whileSaving<T>(
	attempt: () => T,
	isGap: (error: unknown) => boolean,
	lock: SaveLock,
	deadline: number,
): T {
	for (let lastTry = false; ; ) {
		try {
			return attempt();
		} catch (error) {
			if (lastTry || !isGap(error)) throw error;
			// Once the time is up, the lock is not looked for again.
			if (performance.now() < deadline && saveInProgress(lock)) Atomics.wait(readSleeper, 0, 0, pollMs(deadline));
			else lastTry = true;
		}
	}
}

export async function whileSavingAsync<T>(
	attempt: () => Promise<T>,
	isGap: (error: unknown) => boolean,
	lock: SaveLockAsync,
	deadline: number,
): Promise<T> {
	for (let lastTry = false; ; ) {
		try {
			return await attempt();
		} catch (error) {
			if (lastTry || !isGap(error)) throw error;
			if (performance.now() < deadline && (await saveInProgressAsync(lock))) await sleepFor(pollMs(deadline));
			else lastTry = true;
		}
	}
}

/**
 * Reads a file that saves replace whole with a rename, without its save lock, waiting for a save in progress that left it
 * missing or refused (see {@link whileSaving}). Returns `undefined` for a file that is not there then.
 */
export function readReplacedFileSync(file: ReplacedFile, deadline = replacedFileReadDeadline()): string | undefined {
	try {
		return whileSaving(() => readTextFileSync(file.path), isSaveGap, file, deadline);
	} catch (error) {
		const failure = error as NodeJS.ErrnoException;
		if (file.isMissing ? file.isMissing(failure) : failure.code === "ENOENT") return undefined;
		throw error;
	}
}

export async function readReplacedFile(
	file: ReplacedFileAsync,
	deadline = replacedFileReadDeadline(),
): Promise<string | undefined> {
	try {
		return await whileSavingAsync(() => readFile(file.path, "utf-8"), isSaveGap, file, deadline);
	} catch (error) {
		const failure = error as NodeJS.ErrnoException;
		if (file.isMissing ? await file.isMissing(failure) : failure.code === "ENOENT") return undefined;
		throw error;
	}
}
