/**
 * Makes the files of a mounted worktree match another tree (an earlier version attached read-only), in place, without
 * detaching the worktree: a session's own process and the person's shell keep their current folder inside it.
 *
 * Every folder is opened as a handle that refuses links (`O_DIRECTORY | O_NOFOLLOW`), and every look, create, rename,
 * removal, permission and time change happens relative to the handle of the folder it belongs to (through
 * `/proc/self/fd`). A folder swapped for a link while this runs makes the next open fail instead of leading the
 * writes elsewhere. New files are created under a fresh name with `O_EXCL | O_NOFOLLOW`, given their permissions and
 * times through their own handle, and renamed over the old entry inside the same folder handle. This needs Linux.
 *
 * A path that changed after the caller's last save (a program still running in the worktree wrote it) is never
 * replaced or removed: `keep` says so right before each change, and the path is reported instead.
 */

import { randomUUID } from "node:crypto";
import { type BigIntStats, constants, type Stats } from "node:fs";
import {
	copyFile,
	type FileHandle,
	link,
	lstat,
	mkdir,
	open,
	readdir,
	readlink,
	rename,
	rmdir,
	symlink,
	unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { SnapshotError } from "./types.js";

/** What making a worktree match another tree did. */
export interface TreeSyncReport {
	/** Files, links and folders written or created. */
	readonly written: number;
	/** Entries removed because the other tree doesn't have them. */
	readonly removed: number;
	/** Paths (relative, with `/`) left as they were because they changed after the last save. */
	readonly kept: readonly string[];
	/**
	 * Files found to hold the source's bytes already, each with its stamp taken before the bytes were compared. A file
	 * whose stamp still matches later holds them still.
	 */
	readonly confirmed: TreeStamps;
}

/** Options shared by the tree walks. */
export interface TreeWalkOptions {
	readonly signal?: AbortSignal;
	/** Called with the number of entries handled so far. */
	readonly onProgress?: (entriesDone: number) => void;
}

/** One entry's identity and last change, as `readTreeStamps` records it. */
export type TreeStamps = ReadonlyMap<string, string>;

/**
 * Whether a path must be left as it is. `entryPath` reaches the entry through its folder's handle; it is lstat-ed,
 * never followed.
 */
export type KeepCheck = (relPath: string, entryPath: string) => Promise<boolean>;

const TEMP_PREFIX = ".atomic-restore-files-";
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/** Whether this platform can make every change relative to an open folder handle. */
export function inPlaceFilesSupported(platform: NodeJS.Platform = process.platform): boolean {
	return platform === "linux";
}

function assertHandleRelativeFilesSupported(): void {
	if (!inPlaceFilesSupported()) {
		throw new SnapshotError({
			code: "os-mismatch",
			message: `Changing a worktree's files in place isn't available on ${process.platform} yet.`,
			retryable: false,
		});
	}
}

function handlePath(handle: FileHandle): string {
	return `/proc/self/fd/${handle.fd}`;
}

function inside(handle: FileHandle, name: string): string {
	return join(handlePath(handle), name);
}

function childRel(rel: string, name: string): string {
	return rel === "" ? name : `${rel}/${name}`;
}

function permissionBits(st: Stats | BigIntStats): number {
	return Number(st.mode) & 0o7777;
}

function sameFile(a: Stats, b: Stats): boolean {
	return a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 1 && permissionBits(a) === permissionBits(b);
}

const COMPARE_CHUNK_BYTES = 1024 * 1024;

/** Whether two regular files (reached without following a link at the end) hold the same bytes. */
async function sameContent(pathA: string, pathB: string): Promise<boolean> {
	const flags = constants.O_RDONLY | constants.O_NOFOLLOW;
	const a = await open(pathA, flags);
	const b = await open(pathB, flags).catch(async (error: unknown) => {
		await a.close().catch(() => {});
		throw error;
	});
	try {
		const bufA = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
		const bufB = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
		for (let position = 0; ; position += COMPARE_CHUNK_BYTES) {
			const [readA, readB] = await Promise.all([
				a.read(bufA, 0, COMPARE_CHUNK_BYTES, position),
				b.read(bufB, 0, COMPARE_CHUNK_BYTES, position),
			]);
			if (readA.bytesRead !== readB.bytesRead) return false;
			if (readA.bytesRead === 0) return true;
			if (!bufA.subarray(0, readA.bytesRead).equals(bufB.subarray(0, readB.bytesRead))) return false;
		}
	} finally {
		await Promise.all([a.close().catch(() => {}), b.close().catch(() => {})]);
	}
}

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
	try {
		return await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw error;
	}
}

async function openFolder(path: string): Promise<FileHandle> {
	try {
		return await open(path, DIRECTORY_FLAGS);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ELOOP" || code === "ENOTDIR") {
			throw new SnapshotError({
				code: "busy",
				message: `A folder in the worktree was replaced while its files were restored ("${path}"), so Atomic stopped instead of following it. Stop the programs writing in the worktree, then restore again.`,
				retryable: true,
				cause: error,
			});
		}
		throw error;
	}
}

async function withFolder<T>(path: string, use: (handle: FileHandle) => Promise<T>): Promise<T> {
	const handle = await openFolder(path);
	try {
		return await use(handle);
	} finally {
		await handle.close().catch(() => {});
	}
}

async function listNames(handle: FileHandle): Promise<string[]> {
	return (await readdir(handlePath(handle))).sort();
}

function entryKind(st: { isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean }): string {
	if (st.isDirectory()) return "d";
	if (st.isSymbolicLink()) return "l";
	return st.isFile() ? "f" : "o";
}

/** A folder's stamp is its identity only: its change time moves whenever an entry inside it changes. */
function stampOf(st: BigIntStats): string {
	return st.isDirectory() ? `d:${st.ino}` : `${entryKind(st)}:${st.ino}:${st.ctimeNs}:${st.size}`;
}

/**
 * Records every entry under `root` with its type and inode, and for files and links their change time and size. Any
 * write, create, rename, chmod or link change of a file moves its change time; a folder replaced by another gets
 * another inode. Two recordings differ wherever something changed.
 */
export async function readTreeStamps(root: string, options: TreeWalkOptions = {}): Promise<Map<string, string>> {
	assertHandleRelativeFilesSupported();
	const stamps = new Map<string, string>();
	const visit = async (handle: FileHandle, rel: string): Promise<void> => {
		options.signal?.throwIfAborted();
		for (const name of await listNames(handle)) {
			const path = childRel(rel, name);
			const st = await lstat(inside(handle, name), { bigint: true });
			stamps.set(path, stampOf(st));
			if (st.isDirectory()) await withFolder(inside(handle, name), (child) => visit(child, path));
		}
	};
	await withFolder(root, (handle) => visit(handle, ""));
	return stamps;
}

/** The paths whose stamps differ between two recordings, including paths only one of them has. */
export function changedBetween(before: TreeStamps, after: TreeStamps): string[] {
	const changed: string[] = [];
	for (const [path, stamp] of before) if (after.get(path) !== stamp) changed.push(path);
	for (const path of after.keys()) if (!before.has(path)) changed.push(path);
	return changed.sort();
}

/**
 * A `keep` check for `makeTreeMatch`: keeps every path whose entry now differs from `saved`, the recording taken when
 * the files were last saved, and every path that exists now but not then, or then but not now.
 */
export function keepChangedSince(saved: TreeStamps): KeepCheck {
	return async (relPath, entryPath) => {
		const st = await lstat(entryPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
			if (error?.code === "ENOENT") return undefined;
			throw error;
		});
		const recorded = saved.get(relPath);
		if (st === undefined) return recorded !== undefined;
		return recorded !== stampOf(st);
	};
}

/**
 * Makes `dest` hold exactly the entries of `source` (paths, types, contents, permissions, modification times and link
 * targets), removing what `source` lacks. A regular file with the same size, modification time, permissions and bytes
 * is left alone. Right before each change, `keep` is asked about the entry; an entry it keeps is
 * left as it is and reported in `kept` (for a folder, with everything inside it). Throws on the first failure; what it
 * changed until then stays changed.
 */
export async function makeTreeMatch(
	source: string,
	dest: string,
	options: TreeWalkOptions & { readonly keep?: KeepCheck } = {},
): Promise<TreeSyncReport> {
	assertHandleRelativeFilesSupported();
	const keep: KeepCheck = options.keep ?? (async () => false);
	const kept = new Set<string>();
	const confirmed = new Map<string, string>();
	let written = 0;
	let removed = 0;
	let done = 0;

	const tick = (): void => {
		done += 1;
		if (options.onProgress && done % 256 === 0) options.onProgress(done);
	};
	/** For a file the source holds under several names: the first name restored, with the inode it got. */
	const restoredByInode = new Map<string, { readonly rel: string; readonly ino: bigint }>();
	let destRoot: FileHandle | undefined;

	/** Opens the folder `relFolder` below `root` one step at a time, each step through a handle that refuses links. */
	const withFolderAt = async <T>(
		root: FileHandle,
		relFolder: string,
		use: (handle: FileHandle) => Promise<T>,
	): Promise<T> => {
		if (relFolder === "") return await use(root);
		const slash = relFolder.indexOf("/");
		const first = slash === -1 ? relFolder : relFolder.slice(0, slash);
		const rest = slash === -1 ? "" : relFolder.slice(slash + 1);
		return await withFolder(inside(root, first), (child) => withFolderAt(child, rest, use));
	};

	/** Links `tmp` in `folder` to the file restored first under another name, while that file is still the one restored. */
	const linkToRestored = async (
		first: { readonly rel: string; readonly ino: bigint },
		folder: FileHandle,
		tmp: string,
	): Promise<boolean> => {
		const slash = first.rel.lastIndexOf("/");
		return await withFolderAt(destRoot!, slash === -1 ? "" : first.rel.slice(0, slash), async (handle) => {
			const firstPath = inside(handle, first.rel.slice(slash + 1));
			const st = await lstat(firstPath, { bigint: true }).catch(() => undefined);
			if (st?.isFile() !== true || st.ino !== first.ino) return false;
			await link(firstPath, inside(folder, tmp));
			return true;
		});
	};

	const keepEntry = async (folder: FileHandle, name: string, rel: string): Promise<boolean> => {
		if (!(await keep(rel, inside(folder, name)))) return false;
		kept.add(rel);
		return true;
	};

	/** Removes the entry unless it, or for a folder anything inside it, is kept; returns whether it is gone. */
	const removeUnlessKept = async (folder: FileHandle, name: string, rel: string): Promise<boolean> => {
		options.signal?.throwIfAborted();
		const st = await lstatOrUndefined(inside(folder, name));
		if (st === undefined) return true;
		if (await keepEntry(folder, name, rel)) return false;
		if (!st.isDirectory()) {
			await unlink(inside(folder, name));
			removed += 1;
			return true;
		}
		const emptied = await withFolder(inside(folder, name), async (child) => {
			let all = true;
			for (const childName of await listNames(child)) {
				if (!(await removeUnlessKept(child, childName, childRel(rel, childName)))) all = false;
			}
			return all;
		});
		if (!emptied) return false;
		await rmdir(inside(folder, name));
		removed += 1;
		return true;
	};

	/** Moves the fresh entry `tmp` onto `name` unless what is there now is kept; returns whether it did. */
	const replaceWith = async (folder: FileHandle, tmp: string, name: string, rel: string): Promise<boolean> => {
		const existing = await lstatOrUndefined(inside(folder, name));
		const clear =
			(await keepEntry(folder, name, rel)) === false &&
			(existing?.isDirectory() !== true || (await removeUnlessKept(folder, name, rel)));
		if (!clear) {
			await unlink(inside(folder, tmp)).catch(() => {});
			return false;
		}
		await rename(inside(folder, tmp), inside(folder, name));
		return true;
	};

	/** Writes a copy of the source file as `tmp` in `folder`, returning the inode it got. */
	const writeFileCopy = async (sourcePath: string, src: Stats, folder: FileHandle, tmp: string): Promise<bigint> => {
		const handle = await open(
			inside(folder, tmp),
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		try {
			await copyFile(sourcePath, handlePath(handle));
			await handle.chmod(permissionBits(src));
			await handle.utimes(src.atime, src.mtime);
			return (await handle.stat({ bigint: true })).ino;
		} finally {
			await handle.close();
		}
	};

	const syncEntry = async (sourceFolder: FileHandle, folder: FileHandle, name: string, rel: string): Promise<void> => {
		options.signal?.throwIfAborted();
		const sourcePath = inside(sourceFolder, name);
		const src = await lstat(sourcePath);
		const existing = await lstatOrUndefined(inside(folder, name));
		if (src.isDirectory()) {
			if (await keepEntry(folder, name, rel)) return tick();
			if (existing === undefined || !existing.isDirectory()) {
				if (existing !== undefined && !(await removeUnlessKept(folder, name, rel))) return tick();
				await mkdir(inside(folder, name), { mode: 0o700 });
				written += 1;
			}
			await withFolder(sourcePath, (sourceChild) =>
				withFolder(inside(folder, name), async (child) => {
					await syncFolder(sourceChild, child, rel);
					const now = await child.stat();
					if (permissionBits(now) !== permissionBits(src)) await child.chmod(permissionBits(src));
					await child.utimes(src.atime, src.mtime);
				}),
			);
		} else if (src.isSymbolicLink()) {
			const target = await readlink(sourcePath);
			if (existing?.isSymbolicLink() && (await readlink(inside(folder, name))) === target) return tick();
			const tmp = `${TEMP_PREFIX}${randomUUID()}`;
			await symlink(target, inside(folder, tmp));
			if (await replaceWith(folder, tmp, name, rel)) written += 1;
		} else if (src.isFile()) {
			const inode = src.nlink > 1 ? `${src.dev}:${src.ino}` : undefined;
			if (existing?.isFile() && sameFile(existing, src)) {
				const before = await lstat(inside(folder, name), { bigint: true });
				if (await sameContent(sourcePath, inside(folder, name))) {
					confirmed.set(rel, stampOf(before));
					if (inode !== undefined && !restoredByInode.has(inode))
						restoredByInode.set(inode, { rel, ino: before.ino });
					return tick();
				}
			}
			const tmp = `${TEMP_PREFIX}${randomUUID()}`;
			const first = inode === undefined ? undefined : restoredByInode.get(inode);
			const linked = first !== undefined && (await linkToRestored(first, folder, tmp));
			const ino = linked ? undefined : await writeFileCopy(sourcePath, src, folder, tmp);
			if (await replaceWith(folder, tmp, name, rel)) {
				if (inode !== undefined && ino !== undefined) restoredByInode.set(inode, { rel, ino });
				written += 1;
			}
		} else {
			throw new Error(`"${rel}" is not a file, folder or link, so it can't be restored.`);
		}
		tick();
	};

	const syncFolder = async (sourceFolder: FileHandle, folder: FileHandle, rel: string): Promise<void> => {
		const [sourceNames, destNames] = await Promise.all([listNames(sourceFolder), listNames(folder)]);
		const wanted = new Set(sourceNames);
		for (const name of destNames) {
			if (wanted.has(name) || name.startsWith(TEMP_PREFIX)) continue;
			await removeUnlessKept(folder, name, childRel(rel, name));
		}
		for (const name of sourceNames) await syncEntry(sourceFolder, folder, name, childRel(rel, name));
	};

	await withFolder(source, (sourceRoot) =>
		withFolder(dest, async (root) => {
			destRoot = root;
			await syncFolder(sourceRoot, root, "");
			const [sourceTop, destTop] = await Promise.all([sourceRoot.stat(), root.stat()]);
			if (permissionBits(destTop) !== permissionBits(sourceTop)) await root.chmod(permissionBits(sourceTop));
		}),
	);
	options.onProgress?.(done);
	return { written, removed, kept: [...kept].sort(), confirmed };
}

/**
 * The paths (relative, with `/`) where `dest` differs from `source`: missing, extra, another type, other bytes, size,
 * modification time or permissions for a file, another link target, or other permissions for a folder.
 */
export async function treeDifferences(
	source: string,
	dest: string,
	options: TreeWalkOptions & {
		/** Files known to hold the source's bytes while their stamp stays the same (from `makeTreeMatch`). */
		readonly confirmed?: TreeStamps;
	} = {},
): Promise<string[]> {
	assertHandleRelativeFilesSupported();
	const differences: string[] = [];
	const compare = async (sourceFolder: FileHandle, folder: FileHandle, rel: string): Promise<void> => {
		options.signal?.throwIfAborted();
		const [sourceNames, destNames] = await Promise.all([listNames(sourceFolder), listNames(folder)]);
		const sourceSet = new Set(sourceNames);
		for (const name of destNames) if (!sourceSet.has(name)) differences.push(childRel(rel, name));
		for (const name of sourceNames) {
			const path = childRel(rel, name);
			const src = await lstat(inside(sourceFolder, name));
			const dst = await lstatOrUndefined(inside(folder, name));
			if (dst === undefined) {
				differences.push(path);
			} else if (src.isDirectory()) {
				if (!dst.isDirectory() || permissionBits(dst) !== permissionBits(src)) differences.push(path);
				if (dst.isDirectory()) {
					await withFolder(inside(sourceFolder, name), (sourceChild) =>
						withFolder(inside(folder, name), (child) => compare(sourceChild, child, path)),
					);
				}
			} else if (src.isSymbolicLink()) {
				if (
					!dst.isSymbolicLink() ||
					(await readlink(inside(sourceFolder, name))) !== (await readlink(inside(folder, name)))
				) {
					differences.push(path);
				}
			} else if (!dst.isFile() || !sameFile(dst, src)) {
				differences.push(path);
			} else {
				const now = stampOf(await lstat(inside(folder, name), { bigint: true }));
				const known = options.confirmed?.get(path) === now;
				if (!known && !(await sameContent(inside(sourceFolder, name), inside(folder, name))))
					differences.push(path);
			}
		}
	};
	await withFolder(source, (sourceRoot) => withFolder(dest, (destRoot) => compare(sourceRoot, destRoot, "")));
	return differences.sort();
}
