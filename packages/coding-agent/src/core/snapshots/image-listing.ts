/**
 * Reads the file listing (see worktree-changes.ts) a save, restore or init records for a macOS or Windows image that
 * Atomic mounts itself, from the image attached read-only while nothing can write it (see detached-image.ts). Linux
 * worktrees, and a worktree a host's controller mounts, record the listing walked from the mounted worktree instead.
 */

import { readDetachedImageListing } from "./detached-image.js";
import type { SavedContentListing, WindowsReadOnlyCheckSession } from "./image-platform.js";
import type { WorktreeImageFormat } from "./types.js";
import { type RecordedListing, readClock, recordableListing } from "./worktree-changes.js";

/** Whether Atomic records a listing for a worktree image of `format` that it mounts itself. */
export function recordsListing(format: WorktreeImageFormat): boolean {
	return format === "apfs-sparseimage" || format === "vhdx-ntfs";
}

/**
 * The listing a restore or init records for the image at `imagePath`, which it is about to mount with Atomic's own
 * mount: the image as it is now, attached read-only before the mount. `undefined` for a Linux image, and when the image
 * can't be attached read-only or its listing can't be recorded. Throws when the caller stops, or when the image may
 * still be attached read-only, which must stop the mount. On Windows, `windowsSession` is a read-only check session the
 * caller started early, so PowerShell has loaded by the time the image is there to read; it ends with this read.
 */
export async function readListingBeforeMount(
	imagePath: string,
	format: WorktreeImageFormat,
	signal?: AbortSignal,
	windowsSession?: WindowsReadOnlyCheckSession,
): Promise<RecordedListing | undefined> {
	if (!recordsListing(format)) {
		windowsSession?.close();
		return undefined;
	}
	try {
		const fixedAt = await readClock();
		const read = await readDetachedImageListing(imagePath, format, signal, undefined, windowsSession);
		return read === undefined ? undefined : await recordableListing(read, fixedAt).catch(() => undefined);
	} finally {
		windowsSession?.close();
	}
}

/** How a save of an image of `format` reads the listing of the content it saved (see withQuiescedImage). */
export function savedContentListing(format: WorktreeImageFormat, signal?: AbortSignal): SavedContentListing {
	return { detached: (imagePath, diffed) => readDetachedImageListing(imagePath, format, signal, diffed) };
}
