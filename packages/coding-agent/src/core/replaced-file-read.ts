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

/** Which file to read, and the lock its saves hold while they replace it whole with a rename. */
export interface ReplacedFile {
	readonly path: string;
	/** The lock folder a save holds while it replaces the file, or how to find it when a read needs it. */
	readonly lockPath: string | (() => string);
	/** How old the lock must be before it is judged left by a killed process. */
	readonly lockStaleMs: number;
	/** Whether a read that failed with `error` means the file is not there; ENOENT by default. */
	readonly isMissing?: (error: NodeJS.ErrnoException) => boolean;
}

/** {@link ReplacedFile} for an asynchronous read: finding the lock and judging a failure may wait. */
export interface ReplacedFileAsync {
	readonly path: string;
	readonly lockPath: string | (() => string | Promise<string>);
	readonly lockStaleMs: number;
	readonly isMissing?: (error: NodeJS.ErrnoException) => boolean | Promise<boolean>;
}

/**
 * Whether reading the file failed as it can while another process saves it on Windows: missing (the rename deleted the
 * file the name held and has not put the new one there yet), or refused (that file is still being deleted).
 */
function isSaveGap(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"));
}

/**
 * Whether a save holds the file's lock now: its lock folder (not a file or a link of that name) exists and is not stale.
 * Its age is by the wall clock, as the folder's time is.
 */
function saveInProgress(file: ReplacedFile): boolean {
	try {
		return isFreshLock(lstatSync(lockPathOf(file)), file.lockStaleMs);
	} catch {
		return false;
	}
}

async function saveInProgressAsync(file: ReplacedFileAsync): Promise<boolean> {
	try {
		const lockPath = typeof file.lockPath === "string" ? file.lockPath : await file.lockPath();
		return isFreshLock(await lstat(lockPath), file.lockStaleMs);
	} catch {
		return false;
	}
}

function lockPathOf(file: ReplacedFile): string {
	return typeof file.lockPath === "string" ? file.lockPath : file.lockPath();
}

function isFreshLock(lock: Stats, staleMs: number): boolean {
	return lock.isDirectory() && Date.now() - lock.mtimeMs < staleMs;
}

/** How long a read waits before it reads again: a poll, or what is left of its wait if that is less. */
function readPollMs(deadline: number): number {
	return Math.max(0, Math.min(REPLACED_FILE_READ_POLL_MS, deadline - performance.now()));
}

/** The file's content when it stops waiting: `undefined` when it is not there, a refusal as it failed. */
function missingOrThrow(file: ReplacedFile, error: unknown): undefined {
	const failure = error as NodeJS.ErrnoException;
	if (file.isMissing ? file.isMissing(failure) : failure.code === "ENOENT") return undefined;
	throw error;
}

async function missingOrThrowAsync(file: ReplacedFileAsync, error: unknown): Promise<undefined> {
	const failure = error as NodeJS.ErrnoException;
	if (file.isMissing ? await file.isMissing(failure) : failure.code === "ENOENT") return undefined;
	throw error;
}

/**
 * Reads a file that saves replace whole with a rename, without its save lock. A read that finds it missing, or refused on
 * Windows, while a save holds the lock waits for that save, up to {@link REPLACED_FILE_READ_WAIT_MS} by the monotonic
 * clock, and reads again. When it stops waiting (no save in progress, or the time is up) it reads once more, as a save
 * may have just ended. Returns `undefined` for a file that is not there then.
 */
export function readReplacedFileSync(file: ReplacedFile): string | undefined {
	const deadline = performance.now() + REPLACED_FILE_READ_WAIT_MS;
	for (let lastRead = false; ; ) {
		try {
			return readTextFileSync(file.path);
		} catch (error) {
			if (!isSaveGap(error)) return missingOrThrow(file, error);
			if (lastRead) return missingOrThrow(file, error);
			if (saveInProgress(file) && performance.now() < deadline)
				Atomics.wait(readSleeper, 0, 0, readPollMs(deadline));
			// The save may have ended between this read and the check: read once more before taking it as missing.
			else lastRead = true;
		}
	}
}

export async function readReplacedFile(file: ReplacedFileAsync): Promise<string | undefined> {
	const deadline = performance.now() + REPLACED_FILE_READ_WAIT_MS;
	for (let lastRead = false; ; ) {
		try {
			return await readFile(file.path, "utf-8");
		} catch (error) {
			if (!isSaveGap(error)) return missingOrThrowAsync(file, error);
			if (lastRead) return missingOrThrowAsync(file, error);
			if ((await saveInProgressAsync(file)) && performance.now() < deadline) await sleepFor(readPollMs(deadline));
			else lastRead = true;
		}
	}
}
