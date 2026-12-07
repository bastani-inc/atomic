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
import { type BigIntStats, constants as fsConstants } from "node:fs";
import { type FileHandle, link, lstat, open, readdir, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { applyBdiffInPlace, type InPlaceBdiffExpectedIdentity, readBdiffHeader } from "./bdiff-chunks.js";
import { findPrivilegedProgram } from "./host-tools.js";
import {
	type BackingFileStatStamp,
	cloneImageReflinkOrCopy,
	cloneLinuxFdReflink,
	createPrivateCopyFolder,
	fdatasyncFile,
	freezeLinuxMount,
	imageMayBeAttached,
	measureImageHostSpace,
	openWorktreeImageRoot,
	readBackingFileStamp,
	runCommandAsync,
	syncLinuxWorktree,
	thawLinuxMount,
} from "./image-platform.js";
import {
	CHECKPOINT_BINDING_FILENAME,
	type CheckpointCloneBinding,
	type CheckpointCloneFileStamp,
	copyFolderFileName,
	readCheckpointBinding,
	removeCheckpointBinding,
	retryWindowsSharingError,
	tempOwnerName,
	writeCheckpointBinding,
} from "./markers.js";
import { loadNativeBlockdiff } from "./native-blockdiff.js";
import { isSnapshotError, type SnapshotImageDiskSpace, type WorktreeImageFormat } from "./types.js";

/** The head a binding names. */
export interface CheckpointHead {
	readonly chain: string;
	readonly generation: number;
	readonly snapshotId: string;
	readonly manifestSha256: string;
}

/** Backing identity of a private kept copy (`nlink === 1`) captured when diffing against it. */
export interface KeptCopyIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
}

/** Reads the identity of a regular single-link kept copy, or undefined when missing, linked, or not a regular file. */
export async function readKeptCopyIdentity(filePath: string): Promise<KeptCopyIdentity | undefined> {
	const st = await lstat(filePath, { bigint: true }).catch(() => undefined);
	if (!st?.isFile() || st.nlink !== 1n) return undefined;
	return { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
}

export function sameKeptCopyIdentity(a: KeptCopyIdentity | undefined, b: KeptCopyIdentity | undefined): boolean {
	return (
		a !== undefined &&
		b !== undefined &&
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mtimeNs === b.mtimeNs &&
		a.ctimeNs === b.ctimeNs
	);
}

function serializeKeptCopyIdentity(id: KeptCopyIdentity): CheckpointCloneFileStamp {
	return {
		dev: String(id.dev),
		ino: String(id.ino),
		size: String(id.size),
		mtimeNs: String(id.mtimeNs),
		ctimeNs: String(id.ctimeNs),
	};
}

function parseKeptCopyIdentity(stamp: CheckpointCloneFileStamp | undefined): KeptCopyIdentity | undefined {
	if (stamp === undefined) return undefined;
	try {
		return {
			dev: BigInt(stamp.dev),
			ino: BigInt(stamp.ino),
			size: BigInt(stamp.size),
			mtimeNs: BigInt(stamp.mtimeNs),
			ctimeNs: BigInt(stamp.ctimeNs),
		};
	} catch {
		return undefined;
	}
}

function openReadOnlyRegularFlags(): number {
	const noFollow = process.platform !== "win32" ? (fsConstants.O_NOFOLLOW ?? 0) : 0;
	const nonBlock = process.platform !== "win32" ? (fsConstants.O_NONBLOCK ?? 0) : 0;
	return fsConstants.O_RDONLY | noFollow | nonBlock;
}

async function readRegularFileIdentityOnHandle(
	filePath: string,
	options: { readonly requireSingleLink?: boolean } = {},
): Promise<KeptCopyIdentity | undefined> {
	try {
		return await retryWindowsSharingError(
			async () => {
				let handle: FileHandle | undefined;
				try {
					handle = await open(filePath, openReadOnlyRegularFlags());
					const [opened, named] = await Promise.all([
						handle.stat({ bigint: true }),
						lstat(filePath, { bigint: true }),
					]);
					if (!opened.isFile() || !named.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) {
						return undefined;
					}
					if (options.requireSingleLink && opened.nlink !== 1n) return undefined;
					return {
						dev: opened.dev,
						ino: opened.ino,
						size: opened.size,
						mtimeNs: opened.mtimeNs,
						ctimeNs: opened.ctimeNs,
					};
				} finally {
					await handle?.close().catch(() => {});
				}
			},
			filePath,
			"verify",
		);
	} catch (error) {
		if (isSnapshotError(error)) throw error;
		return undefined;
	}
}

/**
 * Identity witness captured when a staged checkpoint copy is created, verified when promoting it after remote publish.
 * Allows only the expected own link-count/ctime transition (from unlinking the temporary copy or promoting via rename);
 * never adopts a replaced inode, modified size/mtime, or altered permissions.
 */
export interface StagedCheckpointWitness {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly mode: number;
	/** Sealed once the temporary copy link is gone (`nlink === 1`), before remote upload begins. */
	readonly ctimeNs?: bigint;
}

/** A staged checkpoint copy together with the staging-time identity witness required to promote it. */
export interface StagedCheckpoint {
	readonly path: string;
	readonly witness: StagedCheckpointWitness;
}

/**
 * Captures the staging-time identity witness of a staged checkpoint file using non-blocking, link-refusing open + fstat.
 * Returns undefined if the path is not a regular file (or not single-linked when `requireSingleLink` is true).
 */
export async function captureStagedCheckpointWitness(
	stagedPath: string,
	options: { readonly requireSingleLink?: boolean } = {},
): Promise<StagedCheckpoint | undefined> {
	try {
		return await retryWindowsSharingError(
			async () => {
				let handle: FileHandle | undefined;
				try {
					handle = await open(stagedPath, openReadOnlyRegularFlags());
					const [opened, named] = await Promise.all([
						handle.stat({ bigint: true }),
						lstat(stagedPath, { bigint: true }),
					]);
					if (!opened.isFile() || !named.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) {
						return undefined;
					}
					if (options.requireSingleLink && opened.nlink !== 1n) return undefined;
					return {
						path: stagedPath,
						witness: {
							dev: opened.dev,
							ino: opened.ino,
							size: opened.size,
							mtimeNs: opened.mtimeNs,
							mode: Number(opened.mode & 0o7777n),
							...(options.requireSingleLink ? { ctimeNs: opened.ctimeNs } : {}),
						},
					};
				} finally {
					await handle?.close().catch(() => {});
				}
			},
			stagedPath,
			"verify",
		);
	} catch {
		return undefined;
	}
}

/**
 * Seals a staged checkpoint immediately after the temporary diff copy has been unlinked (before remote upload begins):
 * verifies `nlink === 1` and `(dev, ino, size, mtimeNs, mode)` match the staging witness, and locks `ctimeNs` so even
 * a permission-change + write + `utimes` tamper during remote upload is detected before promotion. On mismatch, deletes
 * the staged file and returns undefined.
 */
export async function sealStagedCheckpoint(staged: StagedCheckpoint): Promise<StagedCheckpoint | undefined> {
	try {
		const sealed = await retryWindowsSharingError(
			async () => {
				let handle: FileHandle | undefined;
				try {
					handle = await open(staged.path, openReadOnlyRegularFlags());
					const [opened, named] = await Promise.all([
						handle.stat({ bigint: true }),
						lstat(staged.path, { bigint: true }),
					]);
					if (
						!opened.isFile() ||
						!named.isFile() ||
						opened.dev !== named.dev ||
						opened.ino !== named.ino ||
						opened.nlink !== 1n ||
						opened.dev !== staged.witness.dev ||
						opened.ino !== staged.witness.ino ||
						opened.size !== staged.witness.size ||
						opened.mtimeNs !== staged.witness.mtimeNs ||
						Number(opened.mode & 0o7777n) !== staged.witness.mode ||
						(staged.witness.ctimeNs !== undefined && opened.ctimeNs !== staged.witness.ctimeNs)
					) {
						return undefined;
					}
					return {
						path: staged.path,
						witness: { ...staged.witness, ctimeNs: opened.ctimeNs },
					};
				} finally {
					await handle?.close().catch(() => {});
				}
			},
			staged.path,
			"seal",
		);
		if (sealed === undefined) {
			await discardCheckpointClone(staged.path);
			return undefined;
		}
		return sealed;
	} catch {
		await discardCheckpointClone(staged.path);
		return undefined;
	}
}

/** An opened kept parent clone whose file descriptor was verified against the head's recorded `parentStamp`. */
export interface VerifiedKeptStackParent {
	readonly path: string;
	readonly handle: FileHandle;
	readonly identity: KeptCopyIdentity;
	readonly image: CheckpointCloneBinding["image"];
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
	try {
		const st = await retryWindowsSharingError(() => stat(imagePath, { bigint: true }), imagePath, "inspect");
		return st.isFile() ? { dev: String(st.dev), ino: String(st.ino) } : undefined;
	} catch (error) {
		if (isSnapshotError(error)) throw error;
		return undefined;
	}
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

/**
 * The clone that holds exactly `head`'s image, for the image file at `imagePath` as it is now: the image a new layer
 * is diffed against. Undefined when there is none, or when the file at that name does not match the identity recorded
 * in the binding when `head` was bound, so the save writes a full `.bdiff`.
 */
export async function keptStackParent(
	stateDir: string,
	head: CheckpointHead,
	imagePath: string,
): Promise<string | undefined> {
	const binding = await bindingFor(stateDir, head, imagePath);
	if (binding === undefined || binding.parent === undefined) return undefined;
	const expected = parseKeptCopyIdentity(binding.parentStamp);
	if (expected === undefined) return undefined;
	const path = join(stateDir, binding.parent);
	const actual = await readRegularFileIdentityOnHandle(path, { requireSingleLink: true });
	return sameKeptCopyIdentity(expected, actual) ? path : undefined;
}

/**
 * Opens the bound kept parent for `head` without following links, verifies on the opened descriptor that it is a
 * private single-link regular file whose `(dev, ino, size, mtimeNs, ctimeNs)` exactly matches the binding's recorded
 * `parentStamp`, and returns the open descriptor for native diffing. Undefined if any check fails (caller falls back
 * to a full `.bdiff` against the base). Caller must close `handle`.
 */
export async function openVerifiedKeptStackParent(
	stateDir: string,
	head: CheckpointHead,
	imagePath: string,
): Promise<VerifiedKeptStackParent | undefined> {
	// Node's FileHandle.fd on Windows is a CRT descriptor, not a Win32 HANDLE expected by native dup_target_fd;
	// Windows does not use kept-copy stacking anyway, so refuse explicitly here.
	if (process.platform === "win32") return undefined;
	const binding = await bindingFor(stateDir, head, imagePath);
	if (binding === undefined || binding.parent === undefined) return undefined;
	const expected = parseKeptCopyIdentity(binding.parentStamp);
	if (expected === undefined) return undefined;
	const path = join(stateDir, binding.parent);
	let handle: FileHandle | undefined;
	try {
		handle = await open(path, openReadOnlyRegularFlags());
		const [opened, named] = await Promise.all([handle.stat({ bigint: true }), lstat(path, { bigint: true })]);
		const openedId: KeptCopyIdentity = {
			dev: opened.dev,
			ino: opened.ino,
			size: opened.size,
			mtimeNs: opened.mtimeNs,
			ctimeNs: opened.ctimeNs,
		};
		if (
			!opened.isFile() ||
			!named.isFile() ||
			opened.nlink !== 1n ||
			opened.dev !== named.dev ||
			opened.ino !== named.ino ||
			!sameKeptCopyIdentity(expected, openedId)
		) {
			await handle.close();
			return undefined;
		}
		return { path, handle, identity: expected, image: binding.image };
	} catch {
		await handle?.close().catch(() => {});
		return undefined;
	}
}

/**
 * Re-verifies after native diffing that the opened parent descriptor and its pathname still match `expected` with a
 * single hard link (`nlink === 1`), detecting any concurrent modification, replacement, or hard-linking mid-diff.
 */
export async function verifiedKeptCopyHandleUnchanged(
	handle: FileHandle,
	filePath: string,
	expected: KeptCopyIdentity,
): Promise<boolean> {
	try {
		const [opened, named] = await Promise.all([handle.stat({ bigint: true }), lstat(filePath, { bigint: true })]);
		const openedId: KeptCopyIdentity = {
			dev: opened.dev,
			ino: opened.ino,
			size: opened.size,
			mtimeNs: opened.mtimeNs,
			ctimeNs: opened.ctimeNs,
		};
		return (
			opened.isFile() &&
			named.isFile() &&
			opened.nlink === 1n &&
			opened.dev === named.dev &&
			opened.ino === named.ino &&
			sameKeptCopyIdentity(expected, openedId)
		);
	} catch {
		return false;
	}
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
	const binding = await bindingFor(stateDir, head, imagePath);
	if (binding === undefined || binding.idle === undefined || binding.idle !== binding.parent) return undefined;
	const expected = parseKeptCopyIdentity(binding.parentStamp);
	if (expected === undefined) return undefined;
	const path = join(stateDir, binding.idle);
	const actual = await readRegularFileIdentityOnHandle(path, { requireSingleLink: true });
	return sameKeptCopyIdentity(expected, actual) ? path : undefined;
}

export async function openVerifiedKeptIdleReference(
	stateDir: string,
	head: CheckpointHead,
	imagePath: string,
): Promise<VerifiedKeptStackParent | undefined> {
	const binding = await bindingFor(stateDir, head, imagePath);
	if (binding === undefined || binding.idle === undefined || binding.idle !== binding.parent) return undefined;
	return await openVerifiedKeptStackParent(stateDir, head, imagePath);
}

/**
 * Gives the copy a save diffed (`copyPath`, which the save deletes when it ends) a second name in the state folder, so
 * it outlives the save if the save publishes. Undefined when it can't: the state folder is on another file system, the
 * copy is gone, or (when `expectedCopy` is supplied) the linked inode does not match the verified post-diff stamp; the
 * save then keeps nothing.
 */
export async function stageCheckpointClone(
	stateDir: string,
	copyPath: string,
	expectedCopy?: BackingFileStatStamp,
): Promise<StagedCheckpoint | undefined> {
	const stagedPath = join(stateDir, `${CLONE_PREFIX}staged-${randomUUID()}.img`);
	try {
		await link(copyPath, stagedPath);
		const staged = await captureStagedCheckpointWitness(stagedPath);
		if (staged === undefined) {
			await discardCheckpointClone(stagedPath);
			return undefined;
		}
		if (
			expectedCopy !== undefined &&
			(String(staged.witness.dev) !== expectedCopy.dev ||
				String(staged.witness.ino) !== expectedCopy.ino ||
				String(staged.witness.size) !== expectedCopy.size ||
				String(staged.witness.mtimeNs) !== expectedCopy.mtimeNs ||
				staged.witness.mode !== (expectedCopy.mode & 0o7777))
		) {
			await discardCheckpointClone(stagedPath);
			return undefined;
		}
		return staged;
	} catch {
		await discardCheckpointClone(stagedPath);
		return undefined;
	}
}

/**
 * Makes the staged copy of a save both the parent and the idle reference this worktree keeps, bound to the head the save
 * published, and removes every other clone. Call it only after the head is published: until the binding is written,
 * the previous binding stays, naming a head that is no longer live.
 *
 * Binds the unique staged pathname directly (no second rename or ctime reset) only after verifying `staged.path` lies
 * inside `stateDir` and matches `staged.witness` (`nlink === 1`, exact `(dev, ino, size, mtimeNs, mode)`, and exact
 * sealed `ctimeNs` when present). Any mismatch declines the optimization, removes the staged file, and clears bindings.
 */
export async function keepCheckpointClone(
	stateDir: string,
	staged: StagedCheckpoint,
	head: CheckpointHead,
	imagePath: string,
	lowerLayersCheckedAt?: string,
): Promise<void> {
	const file = basename(staged.path);
	if (
		resolve(dirname(staged.path)) !== resolve(stateDir) ||
		!file.startsWith(CLONE_PREFIX) ||
		!file.endsWith(".img")
	) {
		await discardCheckpointClone(staged.path);
		await forgetCheckpointClones(stateDir);
		return;
	}
	let image: CheckpointCloneBinding["image"] | undefined;
	try {
		image = await imageIdentity(imagePath);
	} catch (error) {
		await discardCheckpointClone(staged.path);
		await forgetCheckpointClones(stateDir);
		throw error;
	}
	if (image === undefined) {
		await discardCheckpointClone(staged.path);
		await forgetCheckpointClones(stateDir);
		return;
	}
	let parentId: KeptCopyIdentity | undefined;
	try {
		parentId = await retryWindowsSharingError(
			async () => {
				let handle: FileHandle | undefined;
				try {
					handle = await open(staged.path, openReadOnlyRegularFlags());
					const [opened, named] = await Promise.all([
						handle.stat({ bigint: true }),
						lstat(staged.path, { bigint: true }),
					]);
					if (
						opened.isFile() &&
						named.isFile() &&
						opened.dev === named.dev &&
						opened.ino === named.ino &&
						opened.nlink === 1n &&
						opened.dev === staged.witness.dev &&
						opened.ino === staged.witness.ino &&
						opened.size === staged.witness.size &&
						opened.mtimeNs === staged.witness.mtimeNs &&
						Number(opened.mode & 0o7777n) === staged.witness.mode &&
						(staged.witness.ctimeNs === undefined || opened.ctimeNs === staged.witness.ctimeNs)
					) {
						return {
							dev: opened.dev,
							ino: opened.ino,
							size: opened.size,
							mtimeNs: opened.mtimeNs,
							ctimeNs: opened.ctimeNs,
						};
					}
					return undefined;
				} finally {
					await handle?.close().catch(() => {});
				}
			},
			staged.path,
			"verify",
		);
	} catch (error) {
		if (isSnapshotError(error)) {
			await discardCheckpointClone(staged.path);
			await forgetCheckpointClones(stateDir);
			throw error;
		}
		parentId = undefined;
	}
	if (parentId === undefined) {
		await discardCheckpointClone(staged.path);
		await forgetCheckpointClones(stateDir);
		return;
	}
	await writeCheckpointBinding(stateDir, {
		version: 1,
		...headFields(head),
		image,
		parent: file,
		parentStamp: serializeKeptCopyIdentity(parentId),
		idle: file,
		...(lowerLayersCheckedAt !== undefined ? { lowerLayersCheckedAt } : {}),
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
	/** Identity of `parent` captured when diffing against it, checked on the opened handle before in-place write. */
	readonly parentIdentity?: InPlaceBdiffExpectedIdentity;
	readonly basePath: string;
	/** The base image's SHA-256, which a new copy checks the base against as it reads it. */
	readonly baseRawSha256: string;
	/** When every chunk of `head`'s layers was last known to be in storage (see `keptLowerLayersCheckedAt`). */
	readonly lowerLayersCheckedAt?: string;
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
		const image = await retryWindowsSharingError(
			() => stat(options.imagePath, { bigint: true }),
			options.imagePath,
			"inspect",
			options.signal,
		);
		if (!image.isFile()) throw new Error("the image isn't a regular file");
		const header = await readBdiffHeader(options.bdiffPath);
		const copyBytes = options.parent !== undefined ? header.totalDiffBytes : header.targetSize;
		const space = await measureImageHostSpace(stateDir, Number(image.size), Number(image.blocks) * 512);
		if (space.freeBytes < space.neededBytes + copyBytes) {
			await removeClonesExcept(stateDir, []);
			return { kept: false, noRoom: { ...space, copyBytes } };
		}
		let file: string;
		let writtenIdentity: KeptCopyIdentity;
		if (options.parent !== undefined) {
			file = basename(options.parent);
			if (
				resolve(dirname(options.parent)) !== resolve(stateDir) ||
				!file.startsWith(CLONE_PREFIX) ||
				!file.endsWith(".img")
			) {
				throw new Error("parent copy is outside the worktree state folder");
			}
			// Only a copy this function made is writable (0600); a read-only clone fails here and is dropped instead.
			// applyBdiffInPlace also verifies on the opened handle that it is a private single-link file matching parentIdentity.
			const applied = await applyBdiffInPlace(options.parent, options.bdiffPath, {
				...(options.signal ? { signal: options.signal } : {}),
				...(options.parentIdentity ? { expectFile: options.parentIdentity } : {}),
			});
			writtenIdentity = applied.identity;
		} else {
			file = `${CLONE_PREFIX}${randomUUID()}.img`;
			const copyPath = join(stateDir, file);
			await loadNativeBlockdiff().blockdiffApply({
				bdiffInput: options.bdiffPath,
				targetFile: copyPath,
				baseFile: options.basePath,
				expectedBaseSha256: options.baseRawSha256,
			});
			// Verify on the opened handle that the file just written is a private single-link regular file (never a link),
			// then keep that exact handle through chmod and the post-chmod stat so a retry never reopens copyPath by name.
			const verifiedCopy = await retryWindowsSharingError(
				async () => {
					const copy = await open(copyPath, openReadOnlyRegularFlags());
					try {
						const [opened, named] = await Promise.all([
							copy.stat({ bigint: true }),
							lstat(copyPath, { bigint: true }),
						]);
						if (
							!opened.isFile() ||
							!named.isFile() ||
							opened.dev !== named.dev ||
							opened.ino !== named.ino ||
							opened.nlink !== 1n
						) {
							throw new Error("the copy isn't a private single-link regular file");
						}
						return { copy, opened };
					} catch (error) {
						await copy.close().catch(() => {});
						throw error;
					}
				},
				copyPath,
				"verify",
				options.signal,
			);
			try {
				await retryWindowsSharingError(
					() => verifiedCopy.copy.chmod(0o600),
					copyPath,
					"set permissions on",
					options.signal,
				);
				// Re-stat on the same handle after chmod so ctimeNs reflects the final file metadata recorded in parentStamp.
				const afterChmod = await retryWindowsSharingError(
					() => verifiedCopy.copy.stat({ bigint: true }),
					copyPath,
					"verify",
					options.signal,
				);
				if (
					!afterChmod.isFile() ||
					afterChmod.dev !== verifiedCopy.opened.dev ||
					afterChmod.ino !== verifiedCopy.opened.ino ||
					afterChmod.nlink !== 1n
				) {
					throw new Error("the copy changed while setting permissions");
				}
				writtenIdentity = {
					dev: afterChmod.dev,
					ino: afterChmod.ino,
					size: afterChmod.size,
					mtimeNs: afterChmod.mtimeNs,
					ctimeNs: afterChmod.ctimeNs,
				};
			} finally {
				await verifiedCopy.copy.close().catch(() => {});
			}
		}
		options.signal?.throwIfAborted();
		const boundPath = join(stateDir, file);
		const boundTarget = await retryWindowsSharingError(
			() => lstat(boundPath, { bigint: true }),
			boundPath,
			"verify",
			options.signal,
		);
		if (
			!boundTarget.isFile() ||
			boundTarget.dev !== writtenIdentity.dev ||
			boundTarget.ino !== writtenIdentity.ino ||
			boundTarget.size !== writtenIdentity.size ||
			boundTarget.mtimeNs !== writtenIdentity.mtimeNs ||
			boundTarget.ctimeNs !== writtenIdentity.ctimeNs ||
			boundTarget.nlink !== 1n
		) {
			throw new Error("the kept copy was replaced or hard-linked before binding");
		}
		await writeCheckpointBinding(stateDir, {
			version: 1,
			...headFields(options.head),
			image: { dev: String(image.dev), ino: String(image.ino) },
			parent: file,
			parentStamp: serializeKeptCopyIdentity(writtenIdentity),
			idle: file,
			...(options.lowerLayersCheckedAt !== undefined ? { lowerLayersCheckedAt: options.lowerLayersCheckedAt } : {}),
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
 * Opens the verified idle reference for `head` if one exists, or else the verified pre-mount stack parent clone
 * (captured before `mount` on a Linux wake). Caller must close `handle`.
 */
export async function openVerifiedKeptIdleOrParentReference(
	stateDir: string,
	head: CheckpointHead,
	imagePath: string,
): Promise<VerifiedKeptStackParent | undefined> {
	return (
		(await openVerifiedKeptIdleReference(stateDir, head, imagePath)) ??
		(await openVerifiedKeptStackParent(stateDir, head, imagePath))
	);
}

/**
 * At a wake, before the restored image is mounted: keeps a reflink copy of it as the parent of `head`, since it holds
 * exactly the head's image. On Linux, opens the installed image once (`O_RDONLY | O_NOFOLLOW`), verifies it against
 * `expectedSource` when provided, clones strictly from `/proc/<pid>/fd/<fd>` into a private `0400` single-link copy,
 * and re-verifies both source and destination descriptors before writing the binding. Returns `true` only once the
 * verified single-link clone and binding are written; `false` otherwise (no reflink, source mismatch/swap, error, or
 * stop), leaving no binding so callers keep the listing walk and next save is full.
 */
export async function bindStackParentBeforeMount(options: {
	readonly stateDir: string;
	readonly imagePath: string;
	readonly head: CheckpointHead;
	readonly expectedSource?: BackingFileStatStamp;
	readonly signal?: AbortSignal;
}): Promise<boolean> {
	const file = `${CLONE_PREFIX}${randomUUID()}.img`;
	const destPath = join(options.stateDir, file);
	try {
		options.signal?.throwIfAborted();
		if (process.platform === "linux") {
			let sourceHandle: FileHandle | undefined;
			let destHandle: FileHandle | undefined;
			try {
				sourceHandle = await open(options.imagePath, openReadOnlyRegularFlags());
				const [srcBefore, pathBefore] = await Promise.all([
					sourceHandle.stat({ bigint: true }),
					lstat(options.imagePath, { bigint: true }),
				]);
				if (
					!srcBefore.isFile() ||
					!pathBefore.isFile() ||
					srcBefore.dev !== pathBefore.dev ||
					srcBefore.ino !== pathBefore.ino
				) {
					throw new Error("the image isn't a regular file at imagePath");
				}
				if (
					options.expectedSource !== undefined &&
					!sameFullStamp(options.expectedSource, statToBackingStamp(srcBefore))
				) {
					throw new Error("the image at imagePath does not match the installed image");
				}
				const cloned = await cloneLinuxFdReflink({
					sourceHandle,
					destPath,
					expectedSize: srcBefore.size,
					mode: 0o400,
					publish: true,
					...(options.signal ? { signal: options.signal } : {}),
				});
				destHandle = cloned.handle;
				const parentId: KeptCopyIdentity = {
					dev: cloned.stat.dev,
					ino: cloned.stat.ino,
					size: cloned.stat.size,
					mtimeNs: cloned.stat.mtimeNs,
					ctimeNs: cloned.stat.ctimeNs,
				};
				const [srcAfter, pathAfter, destIntact] = await Promise.all([
					sourceHandle.stat({ bigint: true }),
					lstat(options.imagePath, { bigint: true }),
					verifiedKeptCopyHandleUnchanged(destHandle, destPath, parentId),
				]);
				if (
					!destIntact ||
					!srcAfter.isFile() ||
					!pathAfter.isFile() ||
					srcAfter.dev !== srcBefore.dev ||
					srcAfter.ino !== srcBefore.ino ||
					srcAfter.size !== srcBefore.size ||
					srcAfter.mtimeNs !== srcBefore.mtimeNs ||
					srcAfter.ctimeNs !== srcBefore.ctimeNs ||
					pathAfter.dev !== srcBefore.dev ||
					pathAfter.ino !== srcBefore.ino
				) {
					throw new Error("the installed image or its pre-mount clone changed during cloning");
				}
				await writeCheckpointBinding(options.stateDir, {
					version: 1,
					...headFields(options.head),
					image: { dev: String(srcBefore.dev), ino: String(srcBefore.ino) },
					parent: file,
					parentStamp: serializeKeptCopyIdentity(parentId),
					lowerLayersCheckedAt: new Date().toISOString(),
				});
				await removeClonesExcept(options.stateDir, [file]);
				return true;
			} finally {
				await destHandle?.close().catch(() => {});
				await sourceHandle?.close().catch(() => {});
			}
		}
		const liveStat = await lstat(options.imagePath, { bigint: true }).catch(() => undefined);
		if (!liveStat?.isFile()) throw new Error("the image can't be read");
		const liveStamp = statToBackingStamp(liveStat);
		if (options.expectedSource !== undefined && !sameFullStamp(options.expectedSource, liveStamp)) {
			throw new Error("the image at imagePath does not match the installed image");
		}
		const image = { dev: liveStamp.dev, ino: liveStamp.ino };
		await cloneImageReflinkOrCopy(options.imagePath, destPath, {
			requireReflink: true,
			mode: 0o400,
			expectSource: { dev: liveStat.dev, ino: liveStat.ino },
		});
		// The restore just downloaded every layer of the head and checked each against its digest.
		const parentId = await readRegularFileIdentityOnHandle(destPath, { requireSingleLink: true });
		if (parentId === undefined) throw new Error("the pre-mount clone isn't a private single-link regular file");
		await writeCheckpointBinding(options.stateDir, {
			version: 1,
			...headFields(options.head),
			image,
			parent: file,
			parentStamp: serializeKeptCopyIdentity(parentId),
			lowerLayersCheckedAt: new Date().toISOString(),
		});
		await removeClonesExcept(options.stateDir, [file]);
		return true;
	} catch {
		await forgetCheckpointClones(options.stateDir);
		return false;
	}
}

const PARENT_PROOF_FREEZE_TIMEOUT_MS = 10_000;

/**
 * Checks whether a mounted Linux XFS worktree has accepted zero user writes since its pre-mount `parent` clone was
 * captured before `mount` (`bindStackParentBeforeMount`):
 * 1. Opens and verifies the pre-mount `parent` clone, holds an `O_RDONLY | O_NOFOLLOW` descriptor to the bound image
 *    file (`imageHandle`), and verifies via `openWorktreeImageRoot` + `losetup` that the loop device mounted at
 *    `mountPoint` backs that exact `(dev, ino)`.
 * 2. Prepares the private staging folder BEFORE freezing, syncs bulk dirty pages through `/proc/<pid>/fd/<rootFd>`,
 *    pauses the verified mount with a bounded `freezeLinuxMount` (re-verifying the backing inode), immediately enters
 *    `try/finally` to run `imageHandle.datasync()` and clone strictly from `/proc/<pid>/fd/<imageHandle.fd>` into a
 *    sealed `0400` single-link copy, and unconditionally resumes via `thawLinuxMount` (ignoring caller abort and never
 *    swallowing a thaw failure).
 * 3. Compares the frozen copy against the pre-mount `parent` strictly via open descriptors (`targetFd` + `baseFd`):
 *    only `sb_fdblocks` (144–151), `sb_crc` (224–227), and `sb_lsn` (240–247) in `sb0` and the XFS internal log may
 *    differ. Any other `sb0` byte or any block outside `sb0` + internal log (AGF/AGI/AG headers, inodes, btrees, dirs,
 *    or file data — including log recovery or open-unlinked cleanup on mount) returns `false` ("changed").
 * 4. Re-verifies BOTH `parent` and `frozen` descriptor identities after comparison before accepting the verdict.
 * Returns `undefined` when no verified pre-mount `parent` exists or the pause/check cannot run (fail-safe).
 */
async function mountedImageUnchangedSinceParent(options: {
	readonly stateDir: string;
	readonly imagePath: string;
	readonly mountPoint: string;
	readonly format: WorktreeImageFormat;
	readonly head: CheckpointHead;
	readonly signal?: AbortSignal;
}): Promise<boolean | undefined> {
	if (process.platform !== "linux" || options.format !== "xfs-raw") return undefined;
	options.signal?.throwIfAborted();
	const parent = await openVerifiedKeptStackParent(options.stateDir, options.head, options.imagePath);
	if (parent === undefined) return undefined;
	let imageHandle: FileHandle | undefined;
	let frozenDir: string | undefined;
	let frozenCopyPath: string | undefined;
	let frozenHandle: FileHandle | undefined;
	let frozenIdentity: KeptCopyIdentity | undefined;
	try {
		imageHandle = await open(options.imagePath, openReadOnlyRegularFlags()).catch(() => undefined);
		if (imageHandle === undefined) return undefined;
		const [imgStat, pathStat, parentStat] = await Promise.all([
			imageHandle.stat({ bigint: true }),
			lstat(options.imagePath, { bigint: true }).catch(() => undefined),
			parent.handle.stat({ bigint: true }),
		]);
		if (
			!imgStat.isFile() ||
			!pathStat?.isFile() ||
			!parentStat.isFile() ||
			imgStat.dev !== pathStat.dev ||
			imgStat.ino !== pathStat.ino ||
			String(imgStat.dev) !== parent.image.dev ||
			String(imgStat.ino) !== parent.image.ino ||
			imgStat.size !== parentStat.size ||
			imgStat.size === 0n
		) {
			return undefined;
		}
		const expectedBacking = { dev: imgStat.dev, ino: imgStat.ino };
		const root = await openWorktreeImageRoot(options.mountPoint, options.imagePath, {
			expectBacking: expectedBacking,
			...(options.signal ? { signal: options.signal } : {}),
		}).catch((error) => {
			if (options.signal?.aborted) throw error;
			return undefined;
		});
		if (root === undefined) return undefined;
		try {
			const synced = await syncLinuxWorktree(
				{
					imagePath: options.imagePath,
					mountPoint: options.mountPoint,
					format: options.format,
					...(options.signal ? { signal: options.signal } : {}),
				},
				`/proc/${process.pid}/fd/${root.fd}`,
			);
			if (!synced) return undefined;
		} finally {
			await root.close().catch(() => {});
		}
		options.signal?.throwIfAborted();
		// Prepare the private staging directory BEFORE freezing so no fallible work sits between freeze and try/finally.
		frozenDir = await createPrivateCopyFolder(options.stateDir);
		frozenCopyPath = join(frozenDir, copyFolderFileName(".img"));
		const freezeSignal = options.signal
			? AbortSignal.any([options.signal, AbortSignal.timeout(PARENT_PROOF_FREEZE_TIMEOUT_MS)])
			: AbortSignal.timeout(PARENT_PROOF_FREEZE_TIMEOUT_MS);
		try {
			await freezeLinuxMount(options.mountPoint, options.imagePath, freezeSignal, expectedBacking);
		} catch (error) {
			if (options.signal?.aborted) throw error;
			return undefined;
		}
		// Immediately enter try/finally after freezeLinuxMount succeeds; never swallow a thaw failure or pass caller abort.
		try {
			await imageHandle.datasync();
			const cloned = await cloneLinuxFdReflink({
				sourceHandle: imageHandle,
				destPath: frozenCopyPath,
				expectedSize: imgStat.size,
				mode: 0o400,
				publish: false,
			});
			frozenHandle = cloned.handle;
			frozenIdentity = {
				dev: cloned.stat.dev,
				ino: cloned.stat.ino,
				size: cloned.stat.size,
				mtimeNs: cloned.stat.mtimeNs,
				ctimeNs: cloned.stat.ctimeNs,
			};
		} catch {
			await frozenHandle?.close().catch(() => {});
			frozenHandle = undefined;
			frozenIdentity = undefined;
		} finally {
			await thawLinuxMount(options.mountPoint);
		}
		if (frozenHandle === undefined || frozenIdentity === undefined) return undefined;

		const sbHeader = await readExactAt(parent.handle, 512, 0);
		if (sbHeader === undefined) return undefined;
		const geometry = parseXfsGeometry(sbHeader, frozenIdentity.size);
		if (geometry === undefined) return undefined;

		const onlyBookkeeping = await descriptorDiffOnlyXfsBookkeeping({
			stateDir: options.stateDir,
			targetHandle: frozenHandle,
			baseHandle: parent.handle,
			expectedSize: frozenIdentity.size,
			geometry,
			requireFdblocksNonDecreasing: false,
		});
		if (onlyBookkeeping === undefined) return undefined;
		const [parentIntact, frozenIntact] = await Promise.all([
			verifiedKeptCopyHandleUnchanged(parent.handle, parent.path, parent.identity),
			verifiedKeptCopyHandleUnchanged(frozenHandle, frozenCopyPath, frozenIdentity),
		]);
		if (!parentIntact || !frozenIntact) return undefined;
		return onlyBookkeeping;
	} finally {
		await frozenHandle?.close().catch(() => {});
		await imageHandle?.close().catch(() => {});
		if (frozenCopyPath !== undefined) await unlink(frozenCopyPath).catch(() => {});
		if (frozenDir !== undefined) await rmdir(frozenDir).catch(() => {});
		await parent.handle.close().catch(() => {});
	}
}

/**
 * Whether nothing was written into the worktree since `head` was saved or woken:
 * - When an idle reference exists (after a save), opens and verifies the worktree root descriptor so `sync -f` (and
 *   its `xfs_io shutdown` fallback) acts strictly through that verified mount, then compares extent maps with `idle`.
 * - Otherwise, when a verified pre-mount `parent` clone exists (after a Linux wake), runs a bounded verified-root
 *   freeze and checks that only `sb_fdblocks`/`sb_crc`/`sb_lsn` in `sb0` and the XFS internal log differ from `parent`.
 * Linux only; `undefined` when no reference exists, the folder doesn't show this image, or the check can't run.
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
	if ((await keptIdleReference(options.stateDir, options.head, options.imagePath)) === undefined) {
		return await mountedImageUnchangedSinceParent(options);
	}
	const root = await openWorktreeImageRoot(options.mountPoint, options.imagePath).catch(() => undefined);
	if (root === undefined) return undefined;
	try {
		const synced = await syncLinuxWorktree(
			{
				imagePath: options.imagePath,
				mountPoint: options.mountPoint,
				format: options.format,
				...(options.signal ? { signal: options.signal } : {}),
			},
			`/proc/${process.pid}/fd/${root.fd}`,
		);
		if (!synced) return undefined;
	} finally {
		await root.close().catch(() => {});
	}
	await fdatasyncFile(options.imagePath);
	return await checkpointCloneShowsImageUnchanged({
		stateDir: options.stateDir,
		imagePath: options.imagePath,
		marker: options.head,
		...(options.signal ? { signal: options.signal } : {}),
	});
}

interface ParsedXfsGeometry {
	readonly blocksize: number;
	readonly dblocks: bigint;
	readonly logStartByte: bigint;
	readonly logEndByte: bigint;
}

const XFS_SB_MAGIC = 0x58465342; // "XFSB"
const XFS_SB_FDBLOCKS_OFFSET = 0x90;
const XFS_SB_CRC_OFFSET = 0xe0;
const XFS_SB_LSN_OFFSET = 0xf0;

function isPowerOfTwo(n: number): boolean {
	return n > 0 && (n & (n - 1)) === 0;
}

function parseXfsGeometry(sbHeader: Buffer, fileSize: bigint): ParsedXfsGeometry | undefined {
	if (sbHeader.length < 512) return undefined;
	if (sbHeader.readUInt32BE(0x00) !== XFS_SB_MAGIC) return undefined;
	const blocksize = sbHeader.readUInt32BE(0x04);
	if (!isPowerOfTwo(blocksize) || blocksize < 512 || blocksize > 65536) return undefined;
	const dblocks = sbHeader.readBigUInt64BE(0x08);
	const logstart = sbHeader.readBigUInt64BE(0x30);
	const agblocks = sbHeader.readUInt32BE(0x54);
	const agcount = sbHeader.readUInt32BE(0x58);
	const logblocks = sbHeader.readUInt32BE(0x60);
	const sectsize = sbHeader.readUInt16BE(0x66);
	const agblklog = sbHeader.readUInt8(0x7c);
	if (dblocks === 0n || dblocks * BigInt(blocksize) > fileSize) return undefined;
	// Internal log only (logstart === 0 indicates an external log device).
	if (logstart === 0n || agblocks === 0 || agcount === 0 || logblocks === 0) return undefined;
	if (!isPowerOfTwo(sectsize) || sectsize < 512 || sectsize > blocksize) return undefined;
	if (agblklog < 1 || agblklog > 32) return undefined;
	const agMax = 1n << BigInt(agblklog);
	const agMin = 1n << BigInt(agblklog - 1);
	if (BigInt(agblocks) > agMax || BigInt(agblocks) <= agMin) return undefined;
	const ag = logstart >> BigInt(agblklog);
	const agbno = logstart & (agMax - 1n);
	if (ag >= BigInt(agcount) || agbno + BigInt(logblocks) > BigInt(agblocks)) return undefined;
	const logStartByte = (ag * BigInt(agblocks) + agbno) * BigInt(blocksize);
	const logEndByte = logStartByte + BigInt(logblocks) * BigInt(blocksize);
	if (logStartByte < BigInt(blocksize) || logEndByte > fileSize) return undefined;
	return { blocksize, dblocks, logStartByte, logEndByte };
}

/**
 * Verifies field-by-field by exact `xfs_dsb` struct offset that only `sb_fdblocks` (bytes 144–151), `sb_crc`
 * (bytes 224–227), and `sb_lsn` (bytes 240–247) may differ between `sbBase` and `sbTarget` across the entire
 * first filesystem block (`0..geometry.blocksize`). Any other byte difference returns `false`.
 */
function xfsSuperblockOnlyAllowedBookkeepingDiff(
	sbBase: Buffer,
	sbTarget: Buffer,
	geometry: ParsedXfsGeometry,
	requireFdblocksNonDecreasing: boolean,
): boolean {
	if (sbBase.length !== geometry.blocksize || sbTarget.length !== geometry.blocksize) return false;
	for (let i = 0; i < geometry.blocksize; i += 1) {
		if (sbBase[i] === sbTarget[i]) continue;
		const inFdblocks = i >= XFS_SB_FDBLOCKS_OFFSET && i < XFS_SB_FDBLOCKS_OFFSET + 8;
		const inCrc = i >= XFS_SB_CRC_OFFSET && i < XFS_SB_CRC_OFFSET + 4;
		const inLsn = i >= XFS_SB_LSN_OFFSET && i < XFS_SB_LSN_OFFSET + 8;
		if (!inFdblocks && !inCrc && !inLsn) return false;
	}
	const baseFdblocks = sbBase.readBigUInt64BE(XFS_SB_FDBLOCKS_OFFSET);
	const targetFdblocks = sbTarget.readBigUInt64BE(XFS_SB_FDBLOCKS_OFFSET);
	if (targetFdblocks > geometry.dblocks) return false;
	if (requireFdblocksNonDecreasing && targetFdblocks < baseFdblocks) return false;
	return true;
}

/**
 * Descriptor-only block-level verification between `baseHandle` and `targetHandle`:
 * returns `true` only when `sb0` differs solely in `sb_fdblocks` (144–151), `sb_crc` (224–227), and `sb_lsn`
 * (240–247) AND every changed range lies strictly inside `[0, blocksize)` or `[logStartByte, logEndByte)`;
 * returns `false` when any disallowed `sb0` byte or any block outside `sb0` + internal log differs;
 * returns `undefined` when the measurement/diff could not run.
 */
async function descriptorDiffOnlyXfsBookkeeping(options: {
	readonly stateDir: string;
	readonly targetHandle: FileHandle;
	readonly baseHandle: FileHandle;
	readonly expectedSize: bigint;
	readonly geometry: ParsedXfsGeometry;
	readonly requireFdblocksNonDecreasing: boolean;
}): Promise<boolean | undefined> {
	const { stateDir, targetHandle, baseHandle, expectedSize, geometry, requireFdblocksNonDecreasing } = options;
	const [sbBase, sbTarget] = await Promise.all([
		readExactAt(baseHandle, geometry.blocksize, 0),
		readExactAt(targetHandle, geometry.blocksize, 0),
	]);
	if (sbBase === undefined || sbTarget === undefined) return undefined;
	if (!xfsSuperblockOnlyAllowedBookkeepingDiff(sbBase, sbTarget, geometry, requireFdblocksNonDecreasing)) {
		return false;
	}

	const native = loadNativeBlockdiff();
	// Pass strictly targetFd + baseFd with a nonexistent label inside stateDir so the native worker probes stateDir
	// without ever reopening either targetFile or baseFile (and older binaries ignoring baseFd fail ENOENT).
	const probeLabel = join(stateDir, `.atomic-cow-probe-label-${randomUUID()}`);
	const measured = await native
		.blockdiffMeasure({
			targetFd: targetHandle.fd,
			baseFd: baseHandle.fd,
			baseFile: probeLabel,
		})
		.catch(() => undefined);
	if (
		measured === undefined ||
		measured.usedBaseFd !== true ||
		BigInt(measured.targetSize) !== expectedSize ||
		BigInt(measured.baseSize) !== expectedSize
	) {
		return undefined;
	}
	if (measured.rangeCount === 0) return true;

	const maxAllowedBytes = BigInt(geometry.blocksize) + (geometry.logEndByte - geometry.logStartByte);
	if (BigInt(measured.diffDataBytes) > maxAllowedBytes) return false;

	const tmpBdiffPath = join(stateDir, `.atomic-restore-stage-${await tempOwnerName()}-${randomUUID()}.bdiff`);
	try {
		const created = await native
			.blockdiffCreate({
				targetFd: targetHandle.fd,
				baseFd: baseHandle.fd,
				bdiffOutput: tmpBdiffPath,
				engine: "auto",
			})
			.catch(() => undefined);
		if (
			created === undefined ||
			created.usedBaseFd !== true ||
			BigInt(created.targetSize) !== expectedSize ||
			BigInt(created.baseSize) !== expectedSize
		) {
			return undefined;
		}
		const header = await readBdiffHeader(tmpBdiffPath).catch(() => undefined);
		if (header === undefined) return undefined;
		const blockSizeBig = BigInt(geometry.blocksize);
		for (const range of header.ranges) {
			const start = BigInt(range.offset);
			const end = start + BigInt(range.length);
			const inSuperblock = start >= 0n && end <= blockSizeBig;
			const inLog = start >= geometry.logStartByte && end <= geometry.logEndByte;
			if (!inSuperblock && !inLog) return false;
		}
		return true;
	} finally {
		await unlink(tmpBdiffPath).catch(() => {});
	}
}

async function readExactAt(handle: FileHandle, length: number, position: number): Promise<Buffer | undefined> {
	const buf = Buffer.alloc(length);
	let filled = 0;
	while (filled < length) {
		const { bytesRead } = await handle.read(buf, filled, length - filled, position + filled);
		if (bytesRead === 0) return undefined;
		filled += bytesRead;
	}
	return buf;
}

function statToBackingStamp(st: BigIntStats): BackingFileStatStamp {
	return {
		dev: String(st.dev),
		ino: String(st.ino),
		size: String(st.size),
		mtimeNs: String(st.mtimeNs),
		ctimeNs: String(st.ctimeNs),
		mode: Number(st.mode),
	};
}

function sameFullStamp(a: BackingFileStatStamp, b: BackingFileStatStamp): boolean {
	return (
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mtimeNs === b.mtimeNs &&
		a.ctimeNs === b.ctimeNs &&
		a.mode === b.mode
	);
}

async function verifiedIdleHandleStillIntact(
	verified: VerifiedKeptStackParent,
	allowUnlinkedPath: boolean,
): Promise<boolean> {
	if (!allowUnlinkedPath) {
		return await verifiedKeptCopyHandleUnchanged(verified.handle, verified.path, verified.identity);
	}
	try {
		const opened = await verified.handle.stat({ bigint: true });
		return (
			opened.isFile() &&
			opened.nlink <= 1n &&
			opened.dev === verified.identity.dev &&
			opened.ino === verified.identity.ino &&
			opened.size === verified.identity.size &&
			opened.mtimeNs === verified.identity.mtimeNs
		);
	} catch {
		return false;
	}
}

/**
 * Post-detach content verification for a built-in Linux XFS worktree image just unmounted by restore:
 * proves through open descriptors (`O_RDONLY | O_NOFOLLOW`) that every write accepted up through detachment matches
 * the verified idle checkpoint reference `verifiedIdle` (or opens it for `marker`).
 *
 * A clean XFS unmount flushes all dirty data and metadata from the journal into their permanent AG blocks before
 * writing a clean unmount log record (head == tail, `<CLEAN>`) and updating superblock `sb_fdblocks`/`sb_crc`/`sb_lsn`.
 * Both `blockdiffMeasure` and `blockdiffCreate` read strictly from the verified open descriptors (`targetFd` and
 * `baseFd`, with a nonexistent probe-directory label in `stateDir` and no `targetFile` pathname).
 *
 * Returns the detached image's verified stamp on proof, or `undefined` otherwise (fail-closed).
 */
export async function detachedLinuxImageUnchangedAfterUnmountWithHandle(options: {
	readonly stateDir: string;
	readonly imagePath: string;
	readonly verifiedIdle: VerifiedKeptStackParent;
	readonly expectedStamp: Pick<BackingFileStatStamp, "dev" | "ino" | "size" | "mode">;
	/** True when re-verifying a held backup after `bindStackParentBeforeMount` unlinked the old clone pathname. */
	readonly allowUnlinkedIdlePath?: boolean;
	readonly signal?: AbortSignal;
}): Promise<BackingFileStatStamp | undefined> {
	if (process.platform !== "linux") return undefined;
	options.signal?.throwIfAborted();
	if (await imageMayBeAttached(options.imagePath).catch(() => true)) return undefined;
	const xfsLogprint = await findPrivilegedProgram("xfs_logprint");
	if (xfsLogprint === undefined) return undefined;
	const verified = options.verifiedIdle;
	let targetHandle: FileHandle | undefined;
	try {
		targetHandle = await open(options.imagePath, openReadOnlyRegularFlags()).catch(() => undefined);
		if (targetHandle === undefined) return undefined;
		const [targetStat, pathStat, idleStat] = await Promise.all([
			targetHandle.stat({ bigint: true }),
			lstat(options.imagePath, { bigint: true }).catch(() => undefined),
			verified.handle.stat({ bigint: true }),
		]);
		if (
			!targetStat.isFile() ||
			!pathStat?.isFile() ||
			!idleStat.isFile() ||
			targetStat.dev !== pathStat.dev ||
			targetStat.ino !== pathStat.ino ||
			String(targetStat.dev) !== options.expectedStamp.dev ||
			String(targetStat.ino) !== options.expectedStamp.ino ||
			String(targetStat.size) !== options.expectedStamp.size ||
			Number(targetStat.mode) !== options.expectedStamp.mode ||
			targetStat.size !== idleStat.size ||
			targetStat.size === 0n
		) {
			return undefined;
		}
		const stampBefore = statToBackingStamp(targetStat);

		const sbHeader = await readExactAt(verified.handle, 512, 0);
		if (sbHeader === undefined) return undefined;
		const geometry = parseXfsGeometry(sbHeader, targetStat.size);
		if (geometry === undefined) return undefined;

		const logPrint = await runCommandAsync(xfsLogprint, ["-t", `/proc/${process.pid}/fd/${targetHandle.fd}`], {
			signal: options.signal,
			cwd: "/",
		}).catch((error) => {
			if (options.signal?.aborted) throw error;
			return undefined;
		});
		if (logPrint === undefined || logPrint.exitCode !== 0) return undefined;
		if (!/\blog tail:\s+(\d+)\s+head:\s+\1\s+state:\s+<CLEAN>(?:\s|$)/u.test(logPrint.stdout)) return undefined;

		const onlyBookkeeping = await descriptorDiffOnlyXfsBookkeeping({
			stateDir: options.stateDir,
			targetHandle,
			baseHandle: verified.handle,
			expectedSize: targetStat.size,
			geometry,
			requireFdblocksNonDecreasing: true,
		});
		if (onlyBookkeeping !== true) return undefined;

		if (!(await verifiedIdleHandleStillIntact(verified, options.allowUnlinkedIdlePath === true))) {
			return undefined;
		}
		const [targetAfter, pathAfter] = await Promise.all([
			targetHandle.stat({ bigint: true }).catch(() => undefined),
			readBackingFileStamp(options.imagePath).catch(() => undefined),
		]);
		if (
			targetAfter === undefined ||
			pathAfter === undefined ||
			!sameFullStamp(stampBefore, statToBackingStamp(targetAfter)) ||
			!sameFullStamp(stampBefore, pathAfter)
		) {
			return undefined;
		}
		if (await imageMayBeAttached(options.imagePath).catch(() => true)) return undefined;
		return stampBefore;
	} finally {
		await targetHandle?.close().catch(() => {});
	}
}

export async function detachedLinuxImageUnchangedAfterUnmount(options: {
	readonly stateDir: string;
	readonly imagePath: string;
	readonly marker: CheckpointHead;
	readonly expectedStamp: Pick<BackingFileStatStamp, "dev" | "ino" | "size" | "mode">;
	readonly signal?: AbortSignal;
}): Promise<BackingFileStatStamp | undefined> {
	const verified = await openVerifiedKeptIdleOrParentReference(options.stateDir, options.marker, options.imagePath);
	if (verified === undefined) return undefined;
	try {
		return await detachedLinuxImageUnchangedAfterUnmountWithHandle({
			stateDir: options.stateDir,
			imagePath: options.imagePath,
			verifiedIdle: verified,
			expectedStamp: options.expectedStamp,
			...(options.signal ? { signal: options.signal } : {}),
		});
	} finally {
		await verified.handle.close().catch(() => {});
	}
}

/**
 * Descriptor-bound zero-diff check against an already-opened verified idle reference: opens `imagePath` with
 * `O_RDONLY | O_NOFOLLOW`, verifies identity (and `expectedStamp` if provided), measures strictly via
 * `targetFd` + `baseFd` (no target pathname reopened), and re-verifies full stamp + idle handle stability.
 * Returns the verified `BackingFileStatStamp` when `rangeCount === 0`, `false` when blocks differ, or `undefined`
 * when the check couldn't run.
 */
export async function checkpointCloneProvesImageWithHandle(options: {
	readonly stateDir: string;
	readonly imagePath: string;
	readonly verifiedIdle: VerifiedKeptStackParent;
	readonly expectedStamp?: Pick<BackingFileStatStamp, "dev" | "ino" | "size" | "mode">;
	readonly allowUnlinkedIdlePath?: boolean;
	/** Require confirmed detached readback (`imageMayBeAttached === false`) both before and after measuring. */
	readonly requireDetached?: boolean;
	readonly signal?: AbortSignal;
}): Promise<BackingFileStatStamp | false | undefined> {
	options.signal?.throwIfAborted();
	if (options.requireDetached === true && (await imageMayBeAttached(options.imagePath).catch(() => true))) {
		return false;
	}
	const verified = options.verifiedIdle;
	let targetHandle: FileHandle | undefined;
	try {
		targetHandle = await open(options.imagePath, openReadOnlyRegularFlags()).catch(() => undefined);
		if (targetHandle === undefined) return undefined;
		const [targetStat, pathStat, idleStat] = await Promise.all([
			targetHandle.stat({ bigint: true }),
			lstat(options.imagePath, { bigint: true }).catch(() => undefined),
			verified.handle.stat({ bigint: true }),
		]);
		if (
			!targetStat.isFile() ||
			!pathStat?.isFile() ||
			!idleStat.isFile() ||
			targetStat.dev !== pathStat.dev ||
			targetStat.ino !== pathStat.ino
		) {
			return undefined;
		}
		if (
			options.expectedStamp !== undefined &&
			(String(targetStat.dev) !== options.expectedStamp.dev ||
				String(targetStat.ino) !== options.expectedStamp.ino ||
				String(targetStat.size) !== options.expectedStamp.size ||
				Number(targetStat.mode) !== options.expectedStamp.mode)
		) {
			return false;
		}
		const stampBefore = statToBackingStamp(targetStat);
		const probeLabel = join(options.stateDir, `.atomic-cow-probe-label-${randomUUID()}`);
		const measured = await loadNativeBlockdiff()
			.blockdiffMeasure({
				targetFd: targetHandle.fd,
				baseFd: verified.handle.fd,
				baseFile: probeLabel,
			})
			.catch(() => undefined);
		if (measured === undefined || measured.usedBaseFd !== true) return undefined;
		if (!(await verifiedIdleHandleStillIntact(verified, options.allowUnlinkedIdlePath === true))) {
			return undefined;
		}
		const [targetAfter, pathAfter] = await Promise.all([
			targetHandle.stat({ bigint: true }).catch(() => undefined),
			readBackingFileStamp(options.imagePath).catch(() => undefined),
		]);
		if (
			targetAfter === undefined ||
			pathAfter === undefined ||
			!sameFullStamp(stampBefore, statToBackingStamp(targetAfter)) ||
			!sameFullStamp(stampBefore, pathAfter)
		) {
			return undefined;
		}
		if (options.requireDetached === true && (await imageMayBeAttached(options.imagePath).catch(() => true))) {
			return false;
		}
		if (measured.rangeCount === 0 && measured.targetSize === measured.baseSize) {
			return stampBefore;
		}
		return false;
	} finally {
		await targetHandle?.close().catch(() => {});
	}
}

/**
 * Whether the worktree image at `imagePath` holds what the idle reference of `head` holds, found from the two open
 * descriptors' extent maps alone: `true` when not one block differs (sizes and holes included), `false` when some do,
 * and `undefined` when there is no idle reference for that head (none after a wake, until the first save) or the file
 * system can't tell (no reflink, another device).
 */
export async function checkpointCloneShowsImageUnchanged(options: {
	readonly stateDir: string;
	readonly imagePath: string;
	readonly marker: CheckpointHead;
	readonly expectedStamp?: Pick<BackingFileStatStamp, "dev" | "ino" | "size" | "mode">;
	readonly requireDetached?: boolean;
	readonly signal?: AbortSignal;
}): Promise<boolean | undefined> {
	options.signal?.throwIfAborted();
	const verified = await openVerifiedKeptIdleReference(options.stateDir, options.marker, options.imagePath);
	if (verified === undefined) return undefined;
	try {
		const res = await checkpointCloneProvesImageWithHandle({
			stateDir: options.stateDir,
			imagePath: options.imagePath,
			verifiedIdle: verified,
			...(options.expectedStamp ? { expectedStamp: options.expectedStamp } : {}),
			...(options.requireDetached === true ? { requireDetached: true } : {}),
			...(options.signal ? { signal: options.signal } : {}),
		});
		return res === undefined ? undefined : res !== false;
	} finally {
		await verified.handle.close().catch(() => {});
	}
}
