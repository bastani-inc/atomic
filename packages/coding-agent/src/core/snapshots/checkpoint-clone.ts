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
import { type FileHandle, link, lstat, open, readdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { applyBdiffInPlace, type InPlaceBdiffExpectedIdentity, readBdiffHeader } from "./bdiff-chunks.js";
import {
	type BackingFileStatStamp,
	cloneImageReflinkOrCopy,
	fdatasyncFile,
	measureImageHostSpace,
	syncLinuxWorktree,
} from "./image-platform.js";
import {
	CHECKPOINT_BINDING_FILENAME,
	type CheckpointCloneBinding,
	type CheckpointCloneFileStamp,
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
	let handle: FileHandle | undefined;
	try {
		handle = await open(filePath, openReadOnlyRegularFlags());
		const [opened, named] = await Promise.all([handle.stat({ bigint: true }), lstat(filePath, { bigint: true })]);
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
	} catch {
		return undefined;
	} finally {
		await handle?.close();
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
	let handle: FileHandle | undefined;
	try {
		handle = await open(stagedPath, openReadOnlyRegularFlags());
		const [opened, named] = await Promise.all([handle.stat({ bigint: true }), lstat(stagedPath, { bigint: true })]);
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
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => {});
	}
}

/**
 * Seals a staged checkpoint immediately after the temporary diff copy has been unlinked (before remote upload begins):
 * verifies `nlink === 1` and `(dev, ino, size, mtimeNs, mode)` match the staging witness, and locks `ctimeNs` so even
 * a permission-change + write + `utimes` tamper during remote upload is detected before promotion. On mismatch, deletes
 * the staged file and returns undefined.
 */
export async function sealStagedCheckpoint(staged: StagedCheckpoint): Promise<StagedCheckpoint | undefined> {
	let handle: FileHandle | undefined;
	try {
		handle = await open(staged.path, openReadOnlyRegularFlags());
		const [opened, named] = await Promise.all([handle.stat({ bigint: true }), lstat(staged.path, { bigint: true })]);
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
			await discardCheckpointClone(staged.path);
			return undefined;
		}
		return {
			path: staged.path,
			witness: { ...staged.witness, ctimeNs: opened.ctimeNs },
		};
	} catch {
		await discardCheckpointClone(staged.path);
		return undefined;
	} finally {
		await handle?.close().catch(() => {});
	}
}

/** An opened kept parent clone whose file descriptor was verified against the head's recorded `parentStamp`. */
export interface VerifiedKeptStackParent {
	readonly path: string;
	readonly handle: FileHandle;
	readonly identity: KeptCopyIdentity;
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
		return { path, handle, identity: expected };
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

async function openVerifiedKeptIdleReference(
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
	lowerLayersCheckedAt: string,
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
	const image = await imageIdentity(imagePath);
	if (image === undefined) {
		await discardCheckpointClone(staged.path);
		await forgetCheckpointClones(stateDir);
		return;
	}
	let handle: FileHandle | undefined;
	let parentId: KeptCopyIdentity | undefined;
	try {
		handle = await open(staged.path, openReadOnlyRegularFlags());
		const [opened, named] = await Promise.all([handle.stat({ bigint: true }), lstat(staged.path, { bigint: true })]);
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
			parentId = {
				dev: opened.dev,
				ino: opened.ino,
				size: opened.size,
				mtimeNs: opened.mtimeNs,
				ctimeNs: opened.ctimeNs,
			};
		}
	} catch {
		parentId = undefined;
	} finally {
		await handle?.close().catch(() => {});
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
	/** Identity of `parent` captured when diffing against it, checked on the opened handle before in-place write. */
	readonly parentIdentity?: InPlaceBdiffExpectedIdentity;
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
			// then make it writable so a later save can bring it up to date in place.
			const copy = await open(copyPath, openReadOnlyRegularFlags());
			try {
				const [opened, named] = await Promise.all([copy.stat({ bigint: true }), lstat(copyPath, { bigint: true })]);
				if (
					!opened.isFile() ||
					!named.isFile() ||
					opened.dev !== named.dev ||
					opened.ino !== named.ino ||
					opened.nlink !== 1n
				) {
					throw new Error("the copy isn't a private single-link regular file");
				}
				await copy.chmod(0o600);
				// Re-stat after chmod so ctimeNs reflects the final file metadata recorded in parentStamp.
				const afterChmod = await copy.stat({ bigint: true });
				if (
					!afterChmod.isFile() ||
					afterChmod.dev !== opened.dev ||
					afterChmod.ino !== opened.ino ||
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
				await copy.close();
			}
		}
		options.signal?.throwIfAborted();
		const boundTarget = await lstat(join(stateDir, file), { bigint: true });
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
		const destPath = join(options.stateDir, file);
		await cloneImageReflinkOrCopy(options.imagePath, destPath, {
			requireReflink: true,
			mode: 0o400,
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
	const verified = await openVerifiedKeptIdleReference(options.stateDir, options.marker, options.imagePath);
	if (verified === undefined) return undefined;
	try {
		// Omit baseFile so an older native binary that doesn't recognize baseFd fails argument validation instead
		// of silently reopening the pathname, and require explicit usedBaseFd confirmation on the result.
		const measured = await loadNativeBlockdiff()
			.blockdiffMeasure({ targetFile: options.imagePath, baseFd: verified.handle.fd })
			.catch(() => undefined);
		if (measured === undefined || measured.usedBaseFd !== true) return undefined;
		if (!(await verifiedKeptCopyHandleUnchanged(verified.handle, verified.path, verified.identity))) {
			return undefined;
		}
		return measured.rangeCount === 0 && measured.targetSize === measured.baseSize;
	} finally {
		await verified.handle.close().catch(() => {});
	}
}
