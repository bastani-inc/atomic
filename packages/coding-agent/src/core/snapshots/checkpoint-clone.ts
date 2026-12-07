/**
 * The checkpoint clones a worktree keeps, so a save stores only what changed since the last one.
 *
 * A save on a reflink host (Linux XFS `reflink=1`, btrfs) diffs a reflink copy of the worktree image. Once the save's
 * head is published, that copy is kept in the worktree's state folder, bound to the head it equals. The next save diffs
 * its own copy against it by extent maps alone (`FIEMAP`), which gives one `.bdiff` of just the blocks written since: a
 * layer on the head's stack, as in Cognition's blockdiff ("Blockdiff: How we built our own file format for VM disk
 * snapshots", https://cognition.com/blog/blockdiff). Anything that makes the kept copy not that head's image (a
 * rollback, a fork, a restore, another machine's save, a clone missing or replaced) makes the binding mismatch, and the
 * save writes a full `.bdiff` against the base instead.
 *
 * A binding names up to two clones of one head:
 * - the parent, which holds exactly the head's image and is the only image a new layer is diffed against;
 * - the idle reference, which the live image is compared with to tell whether anything was written since. After a
 *   save both are the save's own copy. After a wake the parent is a copy from before the mount, and the idle reference
 *   one from after it, which also holds what mounting wrote (log and superblock), so it is never a parent.
 *
 * A save's own copy becomes the kept one only after its head is published, so a save that fails, or a process killed
 * partway, leaves the previous binding, which then names a head that isn't live and makes the next save full.
 */

import { randomUUID } from "node:crypto";
import { link, lstat, readdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { cloneImageReflinkOrCopy, fdatasyncFile, syncLinuxWorktree } from "./image-platform.js";
import {
	type CheckpointCloneBinding,
	readCheckpointBinding,
	removeCheckpointBinding,
	writeCheckpointBinding,
} from "./markers.js";
import { loadNativeBlockdiff } from "./native-blockdiff.js";
import type { SnapshotMountController, WorktreeImageFormat } from "./types.js";

/** The head a binding names. */
export interface CheckpointHead {
	readonly chain: string;
	readonly generation: number;
	readonly snapshotId: string;
	readonly manifestSha256: string;
}

const CLONE_PREFIX = "checkpoint-";

/** The binding fields of `head`, and nothing else a caller's object carries. */
function headFields(head: CheckpointHead): CheckpointHead {
	return {
		chain: head.chain,
		generation: head.generation,
		snapshotId: head.snapshotId,
		manifestSha256: head.manifestSha256,
	};
}

/** The device and file id of the worktree image file, or undefined when it can't be read. */
async function imageIdentity(imagePath: string): Promise<CheckpointCloneBinding["image"] | undefined> {
	const st = await stat(imagePath, { bigint: true }).catch(() => undefined);
	return st?.isFile() ? { dev: String(st.dev), ino: String(st.ino) } : undefined;
}

/** The binding, when it names exactly `head` and was made from the image file at `imagePath` as it is now. */
async function bindingFor(
	stateDir: string,
	head: CheckpointHead,
	imagePath: string,
): Promise<CheckpointCloneBinding | undefined> {
	const binding = await readCheckpointBinding(stateDir);
	if (
		binding === undefined ||
		binding.chain !== head.chain ||
		binding.generation !== head.generation ||
		binding.snapshotId !== head.snapshotId ||
		binding.manifestSha256 !== head.manifestSha256
	) {
		return undefined;
	}
	const image = await imageIdentity(imagePath);
	return image !== undefined && image.dev === binding.image.dev && image.ino === binding.image.ino
		? binding
		: undefined;
}

async function existingClone(stateDir: string, file: string | undefined): Promise<string | undefined> {
	if (file === undefined) return undefined;
	const path = join(stateDir, file);
	const st = await lstat(path).catch(() => undefined);
	return st?.isFile() ? path : undefined;
}

/**
 * The clone that holds exactly `head`'s image, for the image file at `imagePath` as it is now: the image a new layer
 * is diffed against. Undefined when there is none, so the save writes a full `.bdiff`.
 */
export async function keptStackParent(
	stateDir: string,
	head: CheckpointHead,
	imagePath: string,
): Promise<string | undefined> {
	return await existingClone(stateDir, (await bindingFor(stateDir, head, imagePath))?.parent);
}

/** The clone the live image is compared with to tell whether anything was written since `head`. */
export async function keptIdleReference(
	stateDir: string,
	head: CheckpointHead,
	imagePath: string,
): Promise<string | undefined> {
	return await existingClone(stateDir, (await bindingFor(stateDir, head, imagePath))?.idle);
}

/**
 * Gives the copy a save diffed (`copyPath`, which the save deletes when it ends) a second name in the state folder, so
 * it outlives the save if the save publishes. Undefined when it can't: the state folder is on another file system, or
 * the copy is gone; the save then keeps nothing.
 */
export async function stageCheckpointClone(stateDir: string, copyPath: string): Promise<string | undefined> {
	const staged = join(stateDir, `${CLONE_PREFIX}staged-${randomUUID()}.img`);
	try {
		await link(copyPath, staged);
		return staged;
	} catch {
		return undefined;
	}
}

/**
 * Makes the staged copy of a save both the parent and the idle reference this worktree keeps, bound to the head the save
 * published, and removes every other clone. Call it only after the head is published: until the binding is written,
 * the previous binding stays, naming a head that is no longer live.
 */
export async function keepCheckpointClone(
	stateDir: string,
	stagedPath: string,
	head: CheckpointHead,
	imagePath: string,
): Promise<void> {
	const image = await imageIdentity(imagePath);
	if (image === undefined) {
		await discardCheckpointClone(stagedPath);
		await forgetCheckpointClones(stateDir);
		return;
	}
	const file = `${CLONE_PREFIX}${randomUUID()}.img`;
	await rename(stagedPath, join(stateDir, file));
	await writeCheckpointBinding(stateDir, { version: 1, ...headFields(head), image, parent: file, idle: file });
	await removeClonesExcept(stateDir, [file]);
}

/** Deletes a staged copy a save didn't keep. */
export async function discardCheckpointClone(stagedPath: string): Promise<void> {
	await unlink(stagedPath).catch(() => {});
}

/** Removes this worktree's clones and their binding, so its next save is full. */
export async function forgetCheckpointClones(stateDir: string): Promise<void> {
	await removeCheckpointBinding(stateDir);
	await removeClonesExcept(stateDir, []);
}

async function removeClonesExcept(stateDir: string, keep: readonly string[]): Promise<void> {
	const names = await readdir(stateDir).catch(() => [] as string[]);
	await Promise.all(
		names
			.filter((name) => name.startsWith(CLONE_PREFIX) && name.endsWith(".img") && !keep.includes(name))
			.map((name) => unlink(join(stateDir, name)).catch(() => {})),
	);
}

/**
 * At a wake, before the restored image is mounted: keeps a reflink copy of it as the parent of `head`, since it holds
 * exactly the head's image. Best effort: it never throws, and where it can't (no reflink, an error, a stop) it leaves no
 * binding, so the next save is full.
 */
export async function bindStackParentBeforeMount(options: {
	readonly stateDir: string;
	readonly imagePath: string;
	readonly head: CheckpointHead;
	readonly signal?: AbortSignal;
}): Promise<void> {
	const file = `${CLONE_PREFIX}${randomUUID()}.img`;
	try {
		options.signal?.throwIfAborted();
		const image = await imageIdentity(options.imagePath);
		if (image === undefined) throw new Error("the image can't be read");
		await cloneImageReflinkOrCopy(options.imagePath, join(options.stateDir, file), {
			requireReflink: true,
			mode: 0o400,
		});
		await writeCheckpointBinding(options.stateDir, { version: 1, ...headFields(options.head), image, parent: file });
		await removeClonesExcept(options.stateDir, [file]);
	} catch {
		await forgetCheckpointClones(options.stateDir);
	}
}

/**
 * At a wake, once the image is mounted and its marker written: keeps a reflink copy of the mounted image as the idle
 * reference of `head`, taken while the worktree is paused, keeping the parent a copy from before the mount left. The
 * copy also holds what mounting wrote, so it only tells whether anything was written since; it is never a parent.
 * Best effort: where it can't (no reflink, no pause, an error, a stop) it leaves no binding, so the next save is full.
 * It throws only when the worktree couldn't be resumed after the pause, which the wake must report.
 */
export async function bindIdleReferenceAfterWake(options: {
	readonly stateDir: string;
	readonly imagePath: string;
	readonly mountPoint: string;
	readonly format: WorktreeImageFormat;
	readonly head: CheckpointHead;
	readonly controller: SnapshotMountController;
	readonly signal?: AbortSignal;
}): Promise<void> {
	const { controller } = options;
	const file = `${CLONE_PREFIX}${randomUUID()}.img`;
	const context = {
		imagePath: options.imagePath,
		mountPoint: options.mountPoint,
		format: options.format,
		chain: options.head.chain,
		generation: options.head.generation,
		baseId: "",
		...(options.signal ? { signal: options.signal } : {}),
	};
	let stillPaused: unknown;
	try {
		if (typeof controller.freeze !== "function" || typeof controller.thaw !== "function") {
			throw new Error("the mount can't be paused");
		}
		const image = await imageIdentity(options.imagePath);
		if (image === undefined) throw new Error("the image can't be read");
		const parent = (await bindingFor(options.stateDir, options.head, options.imagePath))?.parent;
		if (!(await syncLinuxWorktree(context))) throw new Error("the worktree can't be flushed");
		await fdatasyncFile(options.imagePath);
		options.signal?.throwIfAborted();
		await controller.freeze({ ...context, signal: undefined });
		let copyError: unknown;
		try {
			await fdatasyncFile(options.imagePath);
			await cloneImageReflinkOrCopy(options.imagePath, join(options.stateDir, file), {
				requireReflink: true,
				mode: 0o400,
			});
		} catch (error) {
			copyError = error ?? new Error("the copy failed");
		}
		try {
			await controller.thaw({ ...context, signal: undefined });
		} catch (thawError) {
			stillPaused = thawError ?? new Error("resuming the worktree failed");
			throw stillPaused;
		}
		if (copyError !== undefined) throw copyError;
		await writeCheckpointBinding(options.stateDir, {
			version: 1,
			...headFields(options.head),
			image,
			...(parent !== undefined ? { parent } : {}),
			idle: file,
		});
		await removeClonesExcept(options.stateDir, parent !== undefined ? [parent, file] : [file]);
	} catch {
		await forgetCheckpointClones(options.stateDir);
		// A worktree left paused is the wake's to report: the bind itself is best effort, a pause is not.
		if (stillPaused !== undefined) throw stillPaused;
	}
}

/**
 * Whether nothing was written into the worktree since the idle reference of `head` was copied: the worktree's completed
 * writes are pushed into its image first (`sync -f`), then the image is compared with the reference by extent maps
 * alone (see {@link checkpointCloneShowsImageUnchanged}), so no clock can make a write look old. Linux only; undefined
 * when there is no reference or the file system can't tell.
 */
export async function mountedImageUnchangedSinceCheckpoint(options: {
	readonly stateDir: string;
	readonly imagePath: string;
	readonly mountPoint: string;
	readonly format: WorktreeImageFormat;
	readonly head: CheckpointHead;
	readonly signal?: AbortSignal;
}): Promise<boolean | undefined> {
	if (process.platform !== "linux") return undefined;
	if ((await keptIdleReference(options.stateDir, options.head, options.imagePath)) === undefined) return undefined;
	const synced = await syncLinuxWorktree({
		imagePath: options.imagePath,
		mountPoint: options.mountPoint,
		format: options.format,
		...(options.signal ? { signal: options.signal } : {}),
	});
	if (!synced) return undefined;
	await fdatasyncFile(options.imagePath);
	return await checkpointCloneShowsImageUnchanged({
		stateDir: options.stateDir,
		imagePath: options.imagePath,
		marker: options.head,
		...(options.signal ? { signal: options.signal } : {}),
	});
}

/**
 * Whether the worktree image at `imagePath` holds what the idle reference of `head` holds, found from the two files'
 * extent maps alone: `true` when not one block differs (sizes and holes included), `false` when some do, and
 * `undefined` when there is no idle reference for that head or the file system can't tell (no reflink, another device).
 * After a wake, the idle reference was copied once the image was mounted, so what mounting wrote counts as unchanged.
 */
export async function checkpointCloneShowsImageUnchanged(options: {
	readonly stateDir: string;
	readonly imagePath: string;
	readonly marker: CheckpointHead;
	readonly signal?: AbortSignal;
}): Promise<boolean | undefined> {
	options.signal?.throwIfAborted();
	const reference = await keptIdleReference(options.stateDir, options.marker, options.imagePath);
	if (reference === undefined) return undefined;
	const measured = await loadNativeBlockdiff()
		.blockdiffMeasure({ targetFile: options.imagePath, baseFile: reference })
		.catch(() => undefined);
	if (measured === undefined) return undefined;
	return measured.rangeCount === 0 && measured.targetSize === measured.baseSize;
}
