/**
 * Whether a detached worktree image still shows the files a save recorded for it, read through a private read-only
 * attach of the image.
 */

import { mkdtemp, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	attachesReadOnly,
	attachImageReadOnly,
	type BackingFileStatStamp,
	ImageAttachedElsewhere,
	READ_ONLY_CHECK_FOLDER_PREFIX,
	ReadOnlyCheckLeftAttached,
	readBackingFileStamp,
	reclaimStaleReadOnlyChecks,
	sameBackingFile,
	type WindowsReadOnlyCheckSession,
} from "./image-platform.js";
import { tempOwnerName } from "./markers.js";
import type { WorktreeImageFormat } from "./types.js";
import { worktreeMatchesRecordedListing } from "./worktree-changes.js";

/**
 * The stamp of the detached image at `imagePath` when its files show it is untouched although its stamp moved
 * (detaching rewrites the image's own bookkeeping): attached read-only at a private folder, it shows exactly the
 * listing `expectedDigest`, it is the file `expectedFile` names (same device and inode; on Linux the attach itself is
 * bound to that file), the attach left it unchanged, and the detach is confirmed. `undefined` whenever that can't be
 * shown, so the caller keeps its stricter rule. Rejects with `ReadOnlyCheckLeftAttached` (`busy`, naming the folder
 * and the command that detaches it) when the check attached the image, or may have, and couldn't detach it again, and
 * with `ImageAttachedElsewhere` (`busy`) when another program has the image attached: the caller must not go on as if
 * nothing were attached. An aborted `signal` rejects with its reason once the check is
 * cleaned up.
 */
export async function detachedImageShowsListing(
	imagePath: string,
	format: WorktreeImageFormat,
	expectedDigest: string | undefined,
	expectedFile: Pick<BackingFileStatStamp, "dev" | "ino"> | undefined,
	signal: AbortSignal | undefined,
	windowsSession?: WindowsReadOnlyCheckSession,
): Promise<BackingFileStatStamp | undefined> {
	try {
		return await checkDetachedImage(imagePath, format, expectedDigest, expectedFile, signal, windowsSession);
	} finally {
		// A session the caller started and this check didn't get to use ends with nothing attached.
		windowsSession?.close();
	}
}

async function checkDetachedImage(
	imagePath: string,
	format: WorktreeImageFormat,
	expectedDigest: string | undefined,
	expectedFile: Pick<BackingFileStatStamp, "dev" | "ino"> | undefined,
	signal: AbortSignal | undefined,
	windowsSession: WindowsReadOnlyCheckSession | undefined,
): Promise<BackingFileStatStamp | undefined> {
	if (!attachesReadOnly(format)) return undefined;
	if (expectedDigest === undefined || expectedFile === undefined) return undefined;
	signal?.throwIfAborted();
	const before = await readBackingFileStamp(imagePath).catch(() => undefined);
	if (before === undefined || before.dev !== expectedFile.dev || before.ino !== expectedFile.ino) return undefined;
	await reclaimStaleReadOnlyChecks(imagePath, format);
	const folder = await mkdtemp(
		join(dirname(imagePath), `${READ_ONLY_CHECK_FOLDER_PREFIX}${await tempOwnerName()}-`),
	).catch(() => undefined);
	if (folder === undefined) return undefined;
	let shown = false;
	let cleanedUp = false;
	let leftAttached: ReadOnlyCheckLeftAttached | ImageAttachedElsewhere | undefined;
	try {
		const attached = await attachImageReadOnly(imagePath, format, folder, signal, expectedFile, windowsSession);
		try {
			shown = await worktreeMatchesRecordedListing(attached.root, expectedDigest, { signal });
		} finally {
			// Throws unless the detach is confirmed, and then nothing below counts the image as untouched.
			await attached.detach();
		}
		// Only an empty folder that is no longer a mount point can be removed.
		await rmdir(folder);
		cleanedUp = true;
	} catch (error) {
		if (error instanceof ReadOnlyCheckLeftAttached || error instanceof ImageAttachedElsewhere) leftAttached = error;
		shown = false;
	} finally {
		// A folder something of this check is still attached at stays; one that shows nothing goes.
		if (!cleanedUp && !(leftAttached instanceof ReadOnlyCheckLeftAttached && leftAttached.state !== "loop")) {
			await rmdir(folder).catch(() => {});
		}
	}
	if (leftAttached !== undefined) throw leftAttached;
	signal?.throwIfAborted();
	if (!shown || !cleanedUp) return undefined;
	const after = await readBackingFileStamp(imagePath).catch(() => undefined);
	if (after === undefined || !sameBackingFile(before, after) || after.mtimeNs !== before.mtimeNs) return undefined;
	return after;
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
