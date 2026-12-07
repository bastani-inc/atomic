/**
 * Whether a detached worktree image still shows the files a save recorded for it, read through a private read-only
 * attach of the image.
 */

import { mkdir, mkdtemp, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { failureDebugFields, reportDebugAsync } from "../debug.ts";
import {
	attachesReadOnly,
	attachImageReadOnly,
	type BackingFileStatStamp,
	backingFileUnchanged,
	ImageAttachedElsewhere,
	READ_ONLY_CHECK_FOLDER_PREFIX,
	ReadOnlyCheckLeftAttached,
	readBackingFileStamp,
	readOnlyCheckMountFolder,
	reclaimStaleReadOnlyChecks,
	sameBackingFile,
	type WindowsReadOnlyCheckSession,
} from "./image-platform.js";
import { tempOwnerName } from "./markers.js";
import type { WorktreeImageFormat } from "./types.js";
import {
	type RecordedListing,
	readWorktreeListing,
	type WorktreeListing,
	worktreeMatchesRecordedListing,
} from "./worktree-changes.js";

/**
 * The stamp of the detached image at `imagePath` when its files show it is untouched although its stamp moved
 * (detaching rewrites the image's own bookkeeping): attached read-only at a private folder (see
 * withDetachedImageReadOnly), it shows exactly the listing `expected`, it is the file `expectedFile` names (same
 * device and inode; on Linux the attach itself is bound to that file), the attach left it unchanged, and the detach is
 * confirmed. `undefined` whenever that can't be shown, so the caller keeps its stricter rule. Rejects with
 * `ReadOnlyCheckLeftAttached` (`busy`, naming the folder and the command that detaches it) when the check attached the
 * image, or may have, and couldn't detach it again, and with `ImageAttachedElsewhere` (`busy`) when another program has
 * the image attached: the caller must not go on as if nothing were attached. An aborted `signal` rejects with its
 * reason once the check is cleaned up.
 */
export async function detachedImageShowsListing(
	imagePath: string,
	format: WorktreeImageFormat,
	expected: RecordedListing | undefined,
	expectedFile: Pick<BackingFileStatStamp, "dev" | "ino"> | undefined,
	signal: AbortSignal | undefined,
	windowsSession?: WindowsReadOnlyCheckSession,
): Promise<BackingFileStatStamp | undefined> {
	try {
		if (expected === undefined || expectedFile === undefined) return undefined;
		const before = await readBackingFileStamp(imagePath).catch(() => undefined);
		if (before === undefined || before.dev !== expectedFile.dev || before.ino !== expectedFile.ino) return undefined;
		const shown = await withDetachedImageReadOnly(imagePath, format, expectedFile, signal, windowsSession, (root) =>
			worktreeMatchesRecordedListing(root, expected, { signal }),
		);
		if (shown !== true) return undefined;
		const after = await readBackingFileStamp(imagePath).catch(() => undefined);
		if (after === undefined || !sameBackingFile(before, after) || after.mtimeNs !== before.mtimeNs) return undefined;
		return after;
	} finally {
		// A session the caller started and this check didn't get to use ends with nothing attached.
		windowsSession?.close();
	}
}

/**
 * The listing of the detached image at `imagePath`, read through a private read-only attach (see
 * withDetachedImageReadOnly): as it is now, or, given `expected`, only while the file there is still the one `expected`
 * describes, unchanged (a save passes the image it diffed, so the listing never describes a file put there since).
 * `undefined` when that can't be shown. Rejects as withDetachedImageReadOnly does. On Windows, `windowsSession` is a
 * session the caller started early (see WindowsReadOnlyCheckSession); it ends with this read, used or not.
 */
export async function readDetachedImageListing(
	imagePath: string,
	format: WorktreeImageFormat,
	signal?: AbortSignal,
	expected?: BackingFileStatStamp,
	windowsSession?: WindowsReadOnlyCheckSession,
): Promise<WorktreeListing | undefined> {
	try {
		const file = await readBackingFileStamp(imagePath).catch(() => undefined);
		if (file === undefined || (expected !== undefined && !backingFileUnchanged(expected, file))) return undefined;
		const listing = await withDetachedImageReadOnly(imagePath, format, file, signal, windowsSession, (root) =>
			readWorktreeListing(root, { os: osOfImageFormat(format), signal }),
		);
		if (listing === undefined || expected === undefined) return listing;
		// The attach is read-only: the file must still be the same one, with the same modification time, after the read.
		const after = await readBackingFileStamp(imagePath).catch(() => undefined);
		return after !== undefined && sameBackingFile(file, after) && after.mtimeNs === file.mtimeNs
			? listing
			: undefined;
	} finally {
		// A session the caller started and this read didn't get to use ends with nothing attached.
		windowsSession?.close();
	}
}

/** The operating system whose volume folders an image of `format` holds at its top. */
function osOfImageFormat(format: WorktreeImageFormat): NodeJS.Platform {
	return format === "apfs-sparseimage" ? "darwin" : format === "vhdx-ntfs" ? "win32" : "linux";
}

/**
 * Runs `read` on the files of the detached image at `imagePath`, the file `expectedFile` names, attached read-only at a
 * private check folder beside it (`READ_ONLY_CHECK_FOLDER_PREFIX`, named for this process, so a later check reclaims
 * what a killed one left), and detaches it again. What `read` returns counts only once the detach is confirmed and the
 * folder is gone; `undefined` when the image can't be attached read-only, `read` fails, or the folder can't be removed.
 * Rejects with `ReadOnlyCheckLeftAttached` when the image may still be attached at the folder, and with
 * `ImageAttachedElsewhere` when another program has it attached; an aborted `signal` rejects with its reason once the
 * check is cleaned up. On Windows, `windowsSession` is a session the caller started early (see
 * WindowsReadOnlyCheckSession).
 */
export async function withDetachedImageReadOnly<T>(
	imagePath: string,
	format: WorktreeImageFormat,
	expectedFile: Pick<BackingFileStatStamp, "dev" | "ino">,
	signal: AbortSignal | undefined,
	windowsSession: WindowsReadOnlyCheckSession | undefined,
	read: (root: string) => Promise<T>,
): Promise<T | undefined> {
	if (!attachesReadOnly(format)) return undefined;
	signal?.throwIfAborted();
	await reclaimStaleReadOnlyChecks(imagePath, format);
	// A private folder holds the `mnt` the volume is attached at: other accounts can't reach the volume's files whatever
	// the volume's own permissions say.
	const check = await mkdtemp(
		join(dirname(imagePath), `${READ_ONLY_CHECK_FOLDER_PREFIX}${await tempOwnerName()}-`),
	).catch((error: unknown) => {
		reportCheckFailure(imagePath, format, error);
		return undefined;
	});
	if (check === undefined) return undefined;
	const folder = readOnlyCheckMountFolder(check);
	let value: T | undefined;
	let readDone = false;
	let cleanedUp = false;
	let leftAttached: ReadOnlyCheckLeftAttached | ImageAttachedElsewhere | undefined;
	try {
		await mkdir(folder, { mode: 0o700 });
		const attached = await attachImageReadOnly(imagePath, format, folder, signal, expectedFile, windowsSession);
		try {
			value = await read(attached.root);
			readDone = true;
		} finally {
			// Throws unless the detach is confirmed, and then nothing below counts what was read.
			await attached.detach();
		}
		// Only an empty folder that is no longer a mount point can be removed.
		await rmdir(folder);
		await rmdir(check);
		cleanedUp = true;
	} catch (error) {
		if (error instanceof ReadOnlyCheckLeftAttached || error instanceof ImageAttachedElsewhere) leftAttached = error;
		else reportCheckFailure(imagePath, format, error);
	} finally {
		// A folder something of this check is still attached at stays; one that shows nothing goes.
		if (!cleanedUp && !(leftAttached instanceof ReadOnlyCheckLeftAttached && leftAttached.state !== "loop")) {
			await rmdir(folder).catch(() => {});
			await rmdir(check).catch(() => {});
		}
	}
	if (leftAttached !== undefined) throw leftAttached;
	signal?.throwIfAborted();
	return readDone && cleanedUp ? value : undefined;
}

/**
 * Names in Atomic's debug log why a read-only check of the image at `imagePath` read nothing: the caller only learns
 * that it couldn't tell, and keeps its stricter rule (a save then runs in full).
 */
function reportCheckFailure(imagePath: string, format: WorktreeImageFormat, error: unknown): void {
	void reportDebugAsync("storage", "snapshot-read-only-check-failed", {
		imagePath,
		format,
		...failureDebugFields(error),
	});
}

/**
 * `error` when it is one of `detachedImageShowsListing`'s refusals for an image that may still be attached (its check
 * left it attached or can't tell, or another program has it attached), else `undefined`.
 */
export function checkStillAttached(error: unknown): ReadOnlyCheckLeftAttached | ImageAttachedElsewhere | undefined {
	return error instanceof ReadOnlyCheckLeftAttached || error instanceof ImageAttachedElsewhere ? error : undefined;
}

/**
 * The message of `error` when it is `detachedImageShowsListing`'s refusal for a read-only attach it left attached, so a
 * caller that keeps its stricter rule can still say where; rethrows anything else (a stop).
 */
export function checkLeftAttached(error: unknown): string {
	if (error instanceof ReadOnlyCheckLeftAttached || error instanceof ImageAttachedElsewhere) return error.message;
	throw error;
}
