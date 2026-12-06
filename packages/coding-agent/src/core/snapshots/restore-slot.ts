/**
 * The local slot a restore writes: one worktree (its state folder of markers) and one target image path at a time.
 *
 * - {@link lockRestoreSlot}: one restore per worktree and per target image, held with operating-system advisory locks
 *   (`flock` on Unix, `LockFileEx` on Windows) on lock files that are never removed, so the kernel releases them when
 *   their holder dies.
 * - {@link moveNoReplace}: moves a file into place only while nothing is there (`renameat2(RENAME_NOREPLACE)`,
 *   `renamex_np(RENAME_EXCL)`, `MoveFileEx` without `MOVEFILE_REPLACE_EXISTING`), and refuses where the file system
 *   has no such operation instead of replacing what is there.
 */

import { basename, dirname, join } from "node:path";
import { createModuleRequire } from "../../utils/module-require.js";
import { type BackingFileStatStamp, retryWhileWindowsHoldsNewFile } from "./image-platform.js";
import { ensurePrivateStateFolder } from "./private-state.js";
import { SnapshotError } from "./types.js";

export interface RestoreSlotLock {
	release(): void;
}

interface NativeRestoreSlot {
	renameNoReplaceAsync(from: string, to: string): Promise<boolean>;
	tryAdvisoryLockAsync(path: string, waitMs: number): Promise<RestoreSlotLock | null>;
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

async function lockFile(lockPath: string, target: string, busyMessage: string): Promise<RestoreSlotLock> {
	await ensurePrivateStateFolder(dirname(lockPath));
	let lock: RestoreSlotLock | null;
	try {
		lock = await nativeRestoreSlot().tryAdvisoryLockAsync(lockPath, 0);
	} catch (error) {
		throw new SnapshotError({
			code: "io",
			message: `Can't lock "${lockPath}" to restore into "${target}": ${error instanceof Error ? error.message : String(error)}`,
			retryable: false,
			cause: error,
		});
	}
	if (lock === null) throw new SnapshotError({ code: "busy", message: busyMessage, retryable: true });
	return lock;
}

/**
 * Takes the restore slot of the worktree at `mountPoint` (its markers in `stateDir`) and of `targetImagePath`, or
 * refuses with `busy` while another restore holds either: two restores into one worktree folder never run at once,
 * even into different image paths, and neither do two restores into one image.
 */
export async function lockRestoreSlot(
	mountPoint: string,
	stateDir: string,
	targetImagePath: string,
): Promise<RestoreSlotLock> {
	const worktreeLock = await lockFile(
		restoreWorktreeLockPath(stateDir),
		mountPoint,
		`Another restore into "${mountPoint}" is running. Wait for it to finish, then retry.`,
	);
	try {
		const imageLock = await lockFile(
			restoreSlotLockPath(targetImagePath),
			targetImagePath,
			`Another restore into "${targetImagePath}" is running. Wait for it to finish, then retry.`,
		);
		return {
			release() {
				imageLock.release();
				worktreeLock.release();
			},
		};
	} catch (error) {
		worktreeLock.release();
		throw error;
	}
}

/**
 * Moves `from` to `to` only while nothing is at `to`: `false`, with nothing moved, when something is there. Throws
 * `io` when the file system can't move without replacing, so a caller never falls back to a replacing rename.
 */
export async function moveNoReplace(from: string, to: string): Promise<boolean> {
	try {
		return await nativeRestoreSlot().renameNoReplaceAsync(from, to);
	} catch (error) {
		throw new SnapshotError({
			code: "io",
			message:
				`Can't move "${from}" to "${to}" without risking replacing a file there: ${error instanceof Error ? error.message : String(error)}. ` +
				"Keep snapshots.imageDir on a local file system (ext4, XFS, APFS or NTFS), or pass --force (force: true) to replace what is at the target.",
			retryable: false,
			cause: error,
		});
	}
}

/**
 * Moves a file Atomic just wrote to `to` without replacing anything there: `false`, with nothing moved, when something
 * is there. Retried on Windows while another program holds the new file open.
 */
export async function publishNewFile(from: string, to: string, signal?: AbortSignal): Promise<boolean> {
	return await retryWhileWindowsHoldsNewFile(from, to, () => moveNoReplace(from, to), signal);
}

/**
 * Whether two stamps name the same, unwritten file: same device, inode, size, mode and modification time. The change
 * time is left out because moving a file (rename) updates it while its bytes stay the same.
 */
export function sameFileContentStamp(a: BackingFileStatStamp, b: BackingFileStatStamp): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.mode === b.mode;
}
