/**
 * Reads the file listing (see worktree-changes.ts) a save, restore or init records for a worktree image, always from an
 * image nothing can write while it is read: the detached image attached read-only, or a private quick copy of it. The
 * volume is attached at the `mnt` folder of a private listing staging folder beside the image (see
 * LISTING_STAGING_PREFIX in markers.ts), so no other account reaches its files whatever the volume's own permissions
 * say. A staging folder is removed only once nothing is attached in it any more.
 */

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	attachImageReadOnly,
	attachPrivateLinuxCopy,
	imageAttachedAfterDetach,
	isStillAttachedError,
	type SavedContentListing,
	stageLinuxImageCopy,
	stillAttachedError,
} from "./image-platform.js";
import {
	LISTING_STAGING_PREFIX,
	listingStagingCopy,
	listingStagingImageRecord,
	listingStagingMountFolder,
	removeListingStaging,
	tempOwnerName,
} from "./markers.js";
import type { WorktreeImageFormat } from "./types.js";
import {
	type RecordedListing,
	readClock,
	readWorktreeListing,
	recordableListing,
	type WorktreeListing,
} from "./worktree-changes.js";

/** The operating system whose volume folders an image of `format` holds at its top. */
function osOfImageFormat(format: WorktreeImageFormat): NodeJS.Platform {
	return format === "apfs-sparseimage" ? "darwin" : format === "vhdx-ntfs" ? "win32" : "linux";
}

/**
 * Attaches `imagePath` at the `mnt` folder of the staging folder `staging` (read-only, or, for the folder's own private
 * copy, read-write so its log is replayed), reads its listing and detaches it, then removes the staging folder (with any
 * copy in it). `undefined` when the image can't be attached or read. Throws
 * the caller's abort reason when it stops, and a still-attached error (see stillAttachedError) when the detach isn't
 * confirmed; the staging folder then stays, so a later sweep can't remove a copy that is still attached.
 */
async function readListingInStaging(
	staging: string,
	imagePath: string,
	format: WorktreeImageFormat,
	signal?: AbortSignal,
): Promise<WorktreeListing | undefined> {
	const folder = listingStagingMountFolder(staging);
	let listing: WorktreeListing | undefined;
	let failure: unknown;
	try {
		await mkdir(folder, { mode: 0o700 });
		// Names the one image a later sweep may detach here, should this process be killed while it is attached.
		await writeFile(listingStagingImageRecord(staging), resolve(imagePath), { mode: 0o600, flag: "wx" });
		const detach =
			imagePath === listingStagingCopy(staging)
				? await attachPrivateLinuxCopy(imagePath, folder, signal)
				: await attachImageReadOnly(imagePath, format, folder, signal);
		listing = await readWorktreeListing(folder, { os: osOfImageFormat(format), signal }).catch((error: unknown) => {
			failure = error;
			return undefined;
		});
		try {
			await detach();
		} catch (error) {
			throw stillAttachedError(imagePath, format, folder, error);
		}
	} catch (error) {
		if (isStillAttachedError(error)) throw error;
		failure = error;
	}
	// An attach that failed part way can leave the image attached with no folder showing it (Windows attaches the disk
	// before it adds the folder path, Linux can keep a loop device): after a failure, only an image known to be detached
	// lets the caller go on, and the staging folder (with any copy and the record of what it attached) stays until then.
	if (failure !== undefined && (await imageAttachedAfterDetach(imagePath, format)) !== false) {
		throw stillAttachedError(imagePath, format, folder, failure);
	}
	if (!(await removeListingStaging(staging))) throw stillAttachedError(imagePath, format, folder, failure);
	if (signal?.aborted) throw signal.reason;
	return failure === undefined ? listing : undefined;
}

/**
 * The listing of the detached image at `imagePath`, attached read-only in a private staging folder beside it.
 * `undefined` when it can't be attached or read. Throws only when the caller stops, or when the image may still be
 * attached (see stillAttachedError): then nothing may attach or mount it.
 */
export async function readDetachedImageListing(
	imagePath: string,
	format: WorktreeImageFormat,
	signal?: AbortSignal,
): Promise<WorktreeListing | undefined> {
	const staging = await mkdtemp(join(dirname(imagePath), `${LISTING_STAGING_PREFIX}${await tempOwnerName()}-`));
	return await readListingInStaging(staging, imagePath, format, signal);
}

/**
 * The listing of the private copy in the staging folder `staging` (see stageLinuxImageCopy), then removes the folder.
 * Never rejects: `undefined` when the copy can't be read, and a copy that may still be attached stays for a later sweep.
 */
export async function readStagedImageCopyListing(
	staging: string,
	format: WorktreeImageFormat,
	signal?: AbortSignal,
): Promise<WorktreeListing | undefined> {
	return await readListingInStaging(staging, listingStagingCopy(staging), format, signal).catch(() => undefined);
}

/** How a save of an image of `format` reads the listing of the content it saved (see withQuiescedImage). */
export function savedContentListing(format: WorktreeImageFormat, signal?: AbortSignal): SavedContentListing {
	return {
		detached: (imagePath) => readDetachedImageListing(imagePath, format, signal),
		stagedCopy: (staging, stop) =>
			readStagedImageCopyListing(staging, format, stop).then((read) => (stop.aborted ? undefined : read)),
	};
}

/** A listing read started before a mount (see {@link startListingBeforeMount}). */
export interface ListingBeforeMount {
	/** Never rejects; `undefined` means there is nothing to record. */
	readonly listing: Promise<RecordedListing | undefined>;
	/** Whether the read goes on in the background after the call returns. */
	readonly inBackground: boolean;
	/** Stops a background read, whose listing then resolves `undefined`. */
	readonly cancel: () => void;
}

/**
 * Starts reading the listing a restore or init records for the image at `imagePath`, which it is about to mount with
 * Atomic's own mount, as the image is now. On Linux it reads a private quick copy made right away, in the background,
 * so the mount doesn't wait; elsewhere, or where the image's folder can't make a quick copy, it reads the image itself
 * attached read-only before the mount. Throws when the caller stops, or when the image may still be attached read-only,
 * which must stop the mount.
 */
export async function startListingBeforeMount(
	imagePath: string,
	format: WorktreeImageFormat,
	signal?: AbortSignal,
): Promise<ListingBeforeMount> {
	const fixedAt = await readClock();
	const record = async (read: WorktreeListing | undefined): Promise<RecordedListing | undefined> =>
		read === undefined ? undefined : await recordableListing(read, fixedAt).catch(() => undefined);
	const staging = format === "xfs-raw" ? await stageLinuxImageCopy(imagePath) : undefined;
	if (staging !== undefined) {
		// Not tied to the caller's signal: the read outlives the restore or init that starts it. A save that starts
		// before it ends stops it (see recordedListingOf).
		const stop = new AbortController();
		const listing = readStagedImageCopyListing(staging, format, stop.signal).then((read) =>
			stop.signal.aborted ? undefined : record(read),
		);
		return { listing, inBackground: true, cancel: () => stop.abort() };
	}
	const read = await readDetachedImageListing(imagePath, format, signal);
	return { listing: Promise.resolve(await record(read)), inBackground: false, cancel: () => {} };
}
