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
 * A binding names the clones of one head:
 * - the parent, which holds exactly the head's image and is the only image a new layer is diffed against;
 * - the idle reference, which the live image is compared with to tell whether anything was written since.
 * After a save both are the save's own copy. After a wake there is only a parent, copied before the mount: the mount
 * writes into the image (its log and superblock), and a copy taken after it could also hold a write another program
 * made meanwhile, which would then never count as unsaved. Until the first save after a wake, whether anything changed
 * is decided as without a copy.
 *
 * A save's own copy becomes the kept one only after its head is published, so a save that fails, or a process killed
 * partway, leaves the previous binding, which then names a head that isn't live and makes the next save full.
 */

import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { applyBdiffInPlace, readBdiffHeader } from "./bdiff-chunks.js";
import { cloneImageReflinkOrCopy, fdatasyncFile, measureImageHostSpace, syncLinuxWorktree } from "./image-platform.js";
import {
	CHECKPOINT_BINDING_FILENAME,
	type CheckpointCloneBinding,
	readCheckpointBinding,
	removeCheckpointBinding,
	writeCheckpointBinding,
} from "./markers.js";
import { loadNativeBlockdiff } from "./native-blockdiff.js";
import type { SnapshotImageDiskSpace, WorktreeImageFormat } from "./types.js";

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

/** When every chunk of `head`'s layers was last known to be in storage, for the binding of this head and image. */
export async function keptLowerLayersCheckedAt(
	stateDir: string,
	head: CheckpointHead,
	imagePath: string,
): Promise<Date | undefined> {
	const checkedAt = (await bindingFor(stateDir, head, imagePath))?.lowerLayersCheckedAt;
	return checkedAt === undefined ? undefined : new Date(checkedAt);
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
	lowerLayersCheckedAt: string,
): Promise<void> {
	const image = await imageIdentity(imagePath);
	if (image === undefined) {
		await discardCheckpointClone(stagedPath);
		await forgetCheckpointClones(stateDir);
		return;
	}
	const file = `${CLONE_PREFIX}${randomUUID()}.img`;
	await rename(stagedPath, join(stateDir, file));
	await writeCheckpointBinding(stateDir, {
		version: 1,
		...headFields(head),
		image,
		parent: file,
		idle: file,
		lowerLayersCheckedAt,
	});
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

/** What {@link advanceKeptCopy} did. */
export type KeptCopyAdvance =
	| { readonly kept: true }
	| { readonly kept: false; readonly noRoom?: SnapshotImageDiskSpace & { readonly copyBytes: number } };

/**
 * Where the state folder can't clone files (a Linux file system without reflink, a Mac volume that isn't APFS), makes
 * the copy this worktree keeps hold the image of `head`, the generation the save just published, by applying the save's
 * own `.bdiff` (`bdiffPath`) instead of copying the image: onto the kept copy itself when the save stacked on it
 * (`parent`), writing only the ranges that changed, or else onto the base (`basePath`) into a new copy, which needs room
 * for the whole image. Call it only after the head is published.
 *
 * The binding is removed before anything is written, and written again for `head` only once the copy holds its image and
 * is flushed, so a stop or failure partway leaves no binding and the next save is full. The copy is never written while
 * a binding names it: when the binding can't be removed, nothing is changed. It leaves no copy, and says why, when the disk under the state folder doesn't have room for what it
 * would write on top of what the live image may still take (see {@link measureImageHostSpace}). Never throws.
 */
export async function advanceKeptCopy(options: {
	readonly stateDir: string;
	readonly imagePath: string;
	readonly head: CheckpointHead;
	readonly bdiffPath: string;
	readonly parent?: string;
	readonly basePath: string;
	/** The base image's SHA-256, which a new copy checks the base against as it reads it. */
	readonly baseRawSha256: string;
	/** When every chunk of `head`'s layers was last known to be in storage (see `keptLowerLayersCheckedAt`). */
	readonly lowerLayersCheckedAt: string;
	readonly signal?: AbortSignal;
}): Promise<KeptCopyAdvance> {
	const { stateDir } = options;
	// The binding must be gone before the copy is touched: one that can't be removed still names the copy as it is, so
	// it is left as it is, and the next save, finding the binding names an older head, is full.
	try {
		await unlink(join(stateDir, CHECKPOINT_BINDING_FILENAME));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { kept: false };
	}
	try {
		const image = await stat(options.imagePath, { bigint: true });
		if (!image.isFile()) throw new Error("the image isn't a regular file");
		const header = await readBdiffHeader(options.bdiffPath);
		const copyBytes = options.parent !== undefined ? header.totalDiffBytes : header.targetSize;
		const space = await measureImageHostSpace(stateDir, Number(image.size), Number(image.blocks) * 512);
		if (space.freeBytes < space.neededBytes + copyBytes) {
			await removeClonesExcept(stateDir, []);
			return { kept: false, noRoom: { ...space, copyBytes } };
		}
		let file: string;
		if (options.parent !== undefined) {
			// Only a copy this function made is writable (0600); a read-only clone fails here and is dropped instead.
			file = basename(options.parent);
			await applyBdiffInPlace(options.parent, options.bdiffPath, options.signal ? { signal: options.signal } : {});
		} else {
			file = `${CLONE_PREFIX}${randomUUID()}.img`;
			await loadNativeBlockdiff().blockdiffApply({
				bdiffInput: options.bdiffPath,
				targetFile: join(stateDir, file),
				baseFile: options.basePath,
				expectedBaseSha256: options.baseRawSha256,
			});
			// Made writable through the file just written (never a link), so a later save can bring it up to date in place.
			const copy = await open(join(stateDir, file), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
			try {
				if (!(await copy.stat()).isFile()) throw new Error("the copy isn't a regular file");
				await copy.chmod(0o600);
			} finally {
				await copy.close();
			}
		}
		options.signal?.throwIfAborted();
		await writeCheckpointBinding(stateDir, {
			version: 1,
			...headFields(options.head),
			image: { dev: String(image.dev), ino: String(image.ino) },
			parent: file,
			idle: file,
			lowerLayersCheckedAt: options.lowerLayersCheckedAt,
		});
		await removeClonesExcept(stateDir, [file]);
		return { kept: true };
	} catch {
		await forgetCheckpointClones(stateDir);
		return { kept: false };
	}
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
		// The restore just downloaded every layer of the head and checked each against its digest.
		await writeCheckpointBinding(options.stateDir, {
			version: 1,
			...headFields(options.head),
			image,
			parent: file,
			lowerLayersCheckedAt: new Date().toISOString(),
		});
		await removeClonesExcept(options.stateDir, [file]);
	} catch {
		await forgetCheckpointClones(options.stateDir);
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
 * `undefined` when there is no idle reference for that head (none after a wake, until the first save) or the file system
 * can't tell (no reflink, another device).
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
