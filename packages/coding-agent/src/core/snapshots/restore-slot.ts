/**
 * The local slot a save or restore writes: one worktree (its state folder of markers) and one target image path at a
 * time.
 *
 * - {@link lockWorktree}: one init, save, restore, rollback or fork of a worktree at a time, from before it reads the
 *   chain head or checks the folder to its end. {@link lockRestoreSlot}: a restore's target image as well. Both are operating-system advisory locks
 *   (`flock` on Unix, `LockFileEx` on Windows) on lock files that are never removed, so the kernel releases them when
 *   their holder dies; a file beside the worktree's lock names the process holding it.
 * - {@link moveNoReplace}: moves a file into place only while nothing is there (`renameat2(RENAME_NOREPLACE)`,
 *   `renamex_np(RENAME_EXCL)`, `MoveFileEx` without `MOVEFILE_REPLACE_EXISTING`), and refuses where the file system
 *   has no such operation instead of replacing what is there.
 */

import { lstat, readFile, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { createModuleRequire } from "../../utils/module-require.js";
import { type ProcessRecord, processMayRunAsync } from "../lock-takeover.js";
import { processStartTokenAsync } from "../process-start-token.js";
import { writeFileWhole } from "../write-file-whole.ts";
import { type BackingFileStatStamp, retryWhileWindowsHoldsNewFile } from "./image-platform.js";
import { ensurePrivateStateFolder } from "./private-state.js";
import { SnapshotError } from "./types.js";

export interface RestoreSlotLock {
	/** Releases the lock once what it keeps about its holder is gone. */
	release(): Promise<void>;
}

/** An operating-system advisory lock, released at once. */
interface NativeLock {
	release(): void;
}

interface NativeRestoreSlot {
	renameNoReplaceAsync(from: string, to: string): Promise<boolean>;
	tryAdvisoryLockAsync(path: string, waitMs: number): Promise<NativeLock | null>;
}

let cachedNative: NativeRestoreSlot | undefined;

function nativeRestoreSlot(): NativeRestoreSlot {
	if (cachedNative !== undefined) return cachedNative;
	const binding = createModuleRequire(import.meta.url)("@bastani/atomic-natives") as Partial<NativeRestoreSlot>;
	if (typeof binding.renameNoReplaceAsync !== "function" || typeof binding.tryAdvisoryLockAsync !== "function") {
		throw new SnapshotError({
			code: "io",
			message:
				"Atomic's native module has no file lock or no-replace rename, which restore needs. Rebuild or reinstall Atomic.",
			retryable: false,
		});
	}
	cachedNative = binding as NativeRestoreSlot;
	return cachedNative;
}

export function restoreSlotLockPath(targetImagePath: string): string {
	return join(dirname(targetImagePath), `.atomic-restore-lock-${basename(targetImagePath)}`);
}

/** The lock file for restores into the worktree whose markers live in `stateDir`. */
export function restoreWorktreeLockPath(stateDir: string): string {
	return join(stateDir, ".restore.lock");
}

/** What holds a worktree's lock. */
export type WorktreeOperation = "init" | "save" | "restore" | "detach";

/** The file beside the lock of the worktree whose markers live in `stateDir` that names the process holding it. */
export function worktreeLockHolderPath(stateDir: string): string {
	return `${restoreWorktreeLockPath(stateDir)}.holder`;
}

interface WorktreeLockHolder extends ProcessRecord {
	readonly operation: WorktreeOperation;
}

async function tryLockFile(lockPath: string, target: string): Promise<NativeLock | null> {
	await ensurePrivateStateFolder(dirname(lockPath));
	try {
		return await nativeRestoreSlot().tryAdvisoryLockAsync(lockPath, 0);
	} catch (error) {
		throw new SnapshotError({
			code: "io",
			message: `Can't lock "${lockPath}" to change "${target}": ${error instanceof Error ? error.message : String(error)}`,
			retryable: false,
			cause: error,
		});
	}
}

async function lockFile(lockPath: string, target: string, busyMessage: string): Promise<RestoreSlotLock> {
	const lock = await tryLockFile(lockPath, target);
	if (lock === null) throw new SnapshotError({ code: "busy", message: busyMessage, retryable: true });
	return { release: async () => lock.release() };
}

/** The process the holder file of `stateDir` names, while it may still run. */
async function runningHolder(stateDir: string): Promise<WorktreeLockHolder | undefined> {
	try {
		const holder = JSON.parse(
			await readFile(worktreeLockHolderPath(stateDir), "utf8"),
		) as Partial<WorktreeLockHolder>;
		if (
			typeof holder.host !== "string" ||
			!Number.isSafeInteger(holder.pid) ||
			(holder.started !== undefined && typeof holder.started !== "string") ||
			(holder.operation !== "init" &&
				holder.operation !== "save" &&
				holder.operation !== "restore" &&
				holder.operation !== "detach")
		) {
			return undefined;
		}
		return (await processMayRunAsync(holder as WorktreeLockHolder)) ? (holder as WorktreeLockHolder) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Takes the lock of the worktree at `mountPoint`, whose markers live in `stateDir`, for one init, save or restore (a
 * rollback or fork into it is a restore), or refuses with `busy`, naming the process that holds it: one operation
 * changes a worktree at a time, from before it reads the chain head or checks the folder to its end.
 */
export async function lockWorktree(
	mountPoint: string,
	stateDir: string,
	operation: WorktreeOperation,
): Promise<RestoreSlotLock> {
	// Read before the lock is taken, so the holder file names this process a moment after it takes the lock.
	const started = await processStartTokenAsync(process.pid).catch(() => undefined);
	const lock = await tryLockFile(restoreWorktreeLockPath(stateDir), mountPoint);
	if (lock === null) {
		const holder = await runningHolder(stateDir);
		throw new SnapshotError({
			code: "busy",
			message:
				holder === undefined
					? `Another save or restore of the worktree at ${mountPoint} is running. Wait for it to finish, then run the command again.`
					: `Another ${holder.operation} of the worktree at ${mountPoint} is running (atomic, pid ${holder.pid}). Wait for it to finish, then run the command again.`,
			retryable: true,
		});
	}
	const holder: WorktreeLockHolder = {
		host: hostname(),
		pid: process.pid,
		...(started === undefined ? {} : { started }),
		operation,
	};
	const holderPath = worktreeLockHolderPath(stateDir);
	// Only a refusal reads it, to say who holds the worktree, and names the process only while it may still run.
	await writeFileWhole(holderPath, JSON.stringify(holder), { mode: 0o600 }).catch(() => {});
	return {
		async release() {
			// Removed before the lock is released, so it never names a process that holds the worktree no longer, and the
			// next holder's file, written once it holds the lock, is never the one removed. Between the two, a refusal names
			// no process; a process killed there releases the lock with it.
			await unlink(holderPath).catch(() => {});
			lock.release();
		},
	};
}

/**
 * {@link lockWorktree} for a worktree Atomic has set up here, whose state folder exists; `undefined` for a folder that
 * has none yet, which no save or restore has changed: taking its lock would create the folder.
 */
export async function lockWorktreeIfSetUp(
	mountPoint: string,
	stateDir: string,
	operation: WorktreeOperation,
): Promise<RestoreSlotLock | undefined> {
	const folder = await lstat(stateDir).catch(() => undefined);
	return folder?.isDirectory() === true ? await lockWorktree(mountPoint, stateDir, operation) : undefined;
}

/**
 * Takes the restore slot of the worktree at `mountPoint` (its markers in `stateDir`) and of `targetImagePath`, or
 * refuses with `busy` while another save or restore holds the worktree or another restore the image: two restores into
 * one worktree folder never run at once, even into different image paths, and neither do two restores into one image.
 * `heldWorktree` is the worktree's lock when the restore took it already; releasing the slot leaves that one held.
 */
export async function lockRestoreSlot(
	mountPoint: string,
	stateDir: string,
	targetImagePath: string,
	heldWorktree?: RestoreSlotLock,
): Promise<RestoreSlotLock> {
	const worktreeLock = heldWorktree === undefined ? await lockWorktree(mountPoint, stateDir, "restore") : undefined;
	try {
		const imageLock = await lockFile(
			restoreSlotLockPath(targetImagePath),
			targetImagePath,
			`Another restore into "${targetImagePath}" is running. Wait for it to finish, then retry.`,
		);
		return {
			async release() {
				await imageLock.release();
				await worktreeLock?.release();
			},
		};
	} catch (error) {
		await worktreeLock?.release();
		throw error;
	}
}

/**
 * Moves `from` to `to` only while nothing is at `to`: `false`, with nothing moved, when something is there. Throws
 * `io` when the file system can't move without replacing, so a caller never falls back to a replacing rename.
 */
export async function moveNoReplace(from: string, to: string, force?: string): Promise<boolean> {
	try {
		return await nativeRestoreSlot().renameNoReplaceAsync(from, to);
	} catch (error) {
		throw new SnapshotError({
			code: "io",
			message:
				`Can't move "${from}" to "${to}" without risking replacing a file there: ${error instanceof Error ? error.message : String(error)}. ` +
				`Keep snapshots.imageDir on a local file system (ext4, XFS, APFS or NTFS)${force !== undefined ? `, or pass ${force} to replace what is at the target` : ""}.`,
			retryable: false,
			cause: error,
		});
	}
}

/**
 * Moves a file Atomic just wrote to `to` without replacing anything there: `false`, with nothing moved, when something
 * is there. Retried on Windows while another program holds the new file open.
 */
export async function publishNewFile(from: string, to: string, signal?: AbortSignal, force?: string): Promise<boolean> {
	return await retryWhileWindowsHoldsNewFile(from, to, () => moveNoReplace(from, to, force), signal);
}

/**
 * Whether two stamps name the same, unwritten file: same device, inode, size, mode and modification time. The change
 * time is left out because moving a file (rename) updates it while its bytes stay the same.
 */
export function sameFileContentStamp(a: BackingFileStatStamp, b: BackingFileStatStamp): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.mode === b.mode;
}
