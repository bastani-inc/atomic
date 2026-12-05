/**
 * The local slot a restore writes: one target image path at a time.
 *
 * - {@link lockRestoreSlot}: one restore per target image, held with an operating-system advisory lock (`flock` on
 *   Unix, `LockFileEx` on Windows) on a lock file that is never removed, so the kernel releases it when its holder dies.
 * - {@link moveNoReplace}: moves a file into place only while nothing is there (`renameat2(RENAME_NOREPLACE)`,
 *   `renamex_np(RENAME_EXCL)`, `MoveFileEx` without `MOVEFILE_REPLACE_EXISTING`), and refuses where the file system
 *   has no such operation instead of replacing what is there.
 */

import { basename, dirname, join } from "node:path";
import { createModuleRequire } from "../../utils/module-require.js";
import type { BackingFileStatStamp } from "./image-platform.js";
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

/** Takes the restore slot of `targetImagePath`, or refuses with `busy` while another restore holds it. */
export async function lockRestoreSlot(targetImagePath: string): Promise<RestoreSlotLock> {
	const lockPath = restoreSlotLockPath(targetImagePath);
	await ensurePrivateStateFolder(dirname(lockPath));
	let lock: RestoreSlotLock | null;
	try {
		lock = await nativeRestoreSlot().tryAdvisoryLockAsync(lockPath, 0);
	} catch (error) {
		throw new SnapshotError({
			code: "io",
			message: `Can't lock "${lockPath}" to restore into "${targetImagePath}": ${error instanceof Error ? error.message : String(error)}`,
			retryable: false,
			cause: error,
		});
	}
	if (lock === null) {
		throw new SnapshotError({
			code: "busy",
			message: `Another restore into "${targetImagePath}" is running. Wait for it to finish, then retry.`,
			retryable: true,
		});
	}
	return lock;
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
 * Whether two stamps name the same, unwritten file: same device, inode, size, mode and modification time. The change
 * time is left out because moving a file (rename) updates it while its bytes stay the same.
 */
export function sameFileContentStamp(a: BackingFileStatStamp, b: BackingFileStatStamp): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.mode === b.mode;
}
