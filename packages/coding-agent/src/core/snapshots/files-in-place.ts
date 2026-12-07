/**
 * Makes the files of a mounted worktree match another tree (an earlier version attached read-only), in place, without
 * detaching the worktree: a session's own process and the shell it runs in keep their current folder inside it.
 *
 * Every folder is opened as a handle that refuses links (`O_DIRECTORY | O_NOFOLLOW`), and every look, create, link,
 * rename, removal, permission and time change happens relative to the handle of the folder it belongs to (through
 * `/proc/self/fd`). A folder swapped for a link while this runs makes the next open fail instead of leading the
 * writes elsewhere. This needs Linux.
 *
 * Another program may still write while this runs. No write of its is lost without being reported:
 *
 * - A path that changed after the caller's last save is never replaced or removed (`keep`).
 * - A file or link is never replaced or removed in one step. It is first moved into a private folder at the top of
 *   the worktree, then compared with what the check saw; a write that landed in between puts it back and reports the
 *   path. New entries arrive by a link that refuses to replace anything, so an entry a program made in the meantime
 *   stays.
 * - The moved entries stay in that folder until the caller's `check` ran (the caller compares the result and looks
 *   for programs that started using the worktree). Then each is compared again: one a program wrote through a handle
 *   it still had open is put back and reported. Only the unchanged ones are removed.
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
	/**
	 * Paths (relative, with `/`; `.` for the worktree folder itself) left as they were because they changed after the
	 * last save, or while this ran.
	 */
	readonly kept: readonly string[];
	/**
	 * The private folder at the top of the worktree, when it stayed: it holds, under `kept/` and their own paths, files
	 * this replaced or removed that it couldn't delete safely. That is every one when `check` found another program
	 * using the worktree (or failed), and one a program wrote to while it was out of the way whose path is taken again.
	 */
	readonly keptIn?: string;
}

/** Options shared by the tree walks. */
export interface TreeWalkOptions {
	readonly signal?: AbortSignal;
	/** Called with the number of entries handled so far. */
	readonly onProgress?: (entriesDone: number) => void;
	/** A name at the top of the tree to leave out (the private folder `makeTreeMatch` works in). */
	readonly skipTop?: string;
}

/** One entry's identity and last change, as `readTreeStamps` records it. */
export type TreeStamps = ReadonlyMap<string, string>;

/**
 * Whether a path must be left as it is, given what `lstat` shows there now (`undefined` when nothing is there). The
 * worktree folder itself is asked about as `.`.
 */
export type KeepCheck = (relPath: string, now: BigIntStats | undefined) => boolean;

const TEMP_PREFIX = ".atomic-restore-files-";
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const ROOT = ".";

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

function parentRel(rel: string): string {
	const slash = rel.lastIndexOf("/");
	return slash === -1 ? "" : rel.slice(0, slash);
}

function baseName(rel: string): string {
	return rel.slice(rel.lastIndexOf("/") + 1);
}

function permissionBits(st: Stats | BigIntStats): number {
	return Number(st.mode) & 0o7777;
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

function sameFile(a: Stats | BigIntStats, b: Stats): boolean {
	const mtimeMs = typeof a.mtimeMs === "bigint" ? Number((a as BigIntStats).mtimeNs) / 1e6 : a.mtimeMs;
	return Number(a.size) === b.size && Math.abs(mtimeMs - b.mtimeMs) < 1 && permissionBits(a) === permissionBits(b);
}

/**
 * Whether an entry is still the one seen before: the same inode, type, size, permissions and modification time. A
 * rename changes none of these; a write, truncate or permission change changes at least one.
 */
function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
	return (
		a.ino === b.ino &&
		(a.mode & 0o170000n) === (b.mode & 0o170000n) &&
		a.size === b.size &&
		a.mtimeNs === b.mtimeNs &&
		permissionBits(a) === permissionBits(b)
	);
}

const COMPARE_CHUNK_BYTES = 1024 * 1024;

async function openRegularFile(path: string): Promise<FileHandle | undefined> {
	// Non-blocking, so a FIFO swapped in after the check can't make the open wait forever.
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	if ((await handle.stat()).isFile()) return handle;
	await handle.close().catch(() => {});
	return undefined;
}

/** Whether two regular files (reached without following a link at the end) hold the same bytes. */
async function sameContent(pathA: string, pathB: string): Promise<boolean> {
	const a = await openRegularFile(pathA);
	if (a === undefined) return false;
	try {
		const b = await openRegularFile(pathB);
		if (b === undefined) return false;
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
			await b.close().catch(() => {});
		}
	} finally {
		await a.close().catch(() => {});
	}
}

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
	try {
		return await lstat(path);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

async function lstatBig(path: string): Promise<BigIntStats | undefined> {
	try {
		return await lstat(path, { bigint: true });
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

async function openFolder(path: string): Promise<FileHandle> {
	try {
		return await open(path, DIRECTORY_FLAGS);
	} catch (error) {
		const code = errorCode(error);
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

/** Opens the folder `relFolder` below `root` one step at a time, each step through a handle that refuses links. */
async function withFolderAt<T>(
	root: FileHandle,
	relFolder: string,
	use: (handle: FileHandle) => Promise<T>,
): Promise<T> {
	if (relFolder === "") return await use(root);
	const slash = relFolder.indexOf("/");
	const first = slash === -1 ? relFolder : relFolder.slice(0, slash);
	const rest = slash === -1 ? "" : relFolder.slice(slash + 1);
	return await withFolder(inside(root, first), (child) => withFolderAt(child, rest, use));
}

async function listNames(handle: FileHandle, skip?: string): Promise<string[]> {
	const names = await readdir(handlePath(handle));
	return (skip === undefined ? names : names.filter((name) => name !== skip)).sort();
}

function entryKind(st: { isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean }): string {
	if (st.isDirectory()) return "d";
	if (st.isSymbolicLink()) return "l";
	return st.isFile() ? "f" : "o";
}

/**
 * A folder's stamp is its identity and permissions: its change time moves whenever an entry inside it changes, and
 * the entries are stamped on their own.
 */
function stampOf(st: BigIntStats): string {
	return st.isDirectory()
		? `d:${st.ino}:${permissionBits(st)}`
		: `${entryKind(st)}:${st.ino}:${st.ctimeNs}:${st.size}`;
}

/**
 * Records every entry under `root` with its type and inode, and for files and links their change time and size, for
 * folders their permissions; the worktree folder itself is recorded as `.`. Any write, create, rename, permission or
 * link change of a file moves its change time; a folder replaced by another gets another inode. Two recordings
 * differ wherever something changed.
 */
export async function readTreeStamps(root: string, options: TreeWalkOptions = {}): Promise<Map<string, string>> {
	assertHandleRelativeFilesSupported();
	const stamps = new Map<string, string>();
	const visit = async (handle: FileHandle, rel: string): Promise<void> => {
		options.signal?.throwIfAborted();
		for (const name of await listNames(handle, rel === "" ? options.skipTop : undefined)) {
			const path = childRel(rel, name);
			const st = await lstat(inside(handle, name), { bigint: true });
			stamps.set(path, stampOf(st));
			if (st.isDirectory()) await withFolder(inside(handle, name), (child) => visit(child, path));
		}
	};
	await withFolder(root, async (handle) => {
		stamps.set(ROOT, stampOf(await handle.stat({ bigint: true })));
		await visit(handle, "");
	});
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
	return (relPath, now) => {
		const recorded = saved.get(relPath);
		return now === undefined ? recorded !== undefined : recorded !== stampOf(now);
	};
}

/** A file or link moved out of the way, kept until the caller's check ran. */
interface MovedAside {
	readonly rel: string;
	/** Its name in the private folder. */
	readonly name: string;
	/** What `lstat` showed right after the move. */
	readonly seen: BigIntStats;
}

/**
 * Makes `dest` hold exactly the entries of `source` (paths, types, contents, permissions, modification times and link
 * targets), removing what `source` lacks. A regular file with the same size, modification time, permissions and bytes
 * is left alone. An entry `keep` keeps, or one this pass sees change while it works on it, is left as it is and
 * reported in `kept` (a folder with everything inside it). A change made after this pass handled a path isn't in
 * `kept`: the caller finds it by comparing the result (see `treeDifferences`). `check` runs once the files match, before the entries moved out of the way
 * are compared again and removed; it receives the name of the private folder at the top of `dest`, which a tree walk
 * it makes should skip. Throws on the first failure; what it changed until then stays changed, and the entries moved
 * out of the way are put back or removed as after `check`.
 */
export async function makeTreeMatch(
	source: string,
	dest: string,
	options: TreeWalkOptions & {
		readonly keep?: KeepCheck;
		/**
		 * The files as last saved (that version attached read-only). An entry is replaced or removed only while it still
		 * holds the bytes or link target saved there.
		 */
		readonly saved?: string;
		/** Returns whether no other program uses the worktree now; see `TreeSyncReport.keptIn`. */
		readonly check?: (privateFolder: string) => Promise<boolean>;
	} = {},
): Promise<TreeSyncReport> {
	assertHandleRelativeFilesSupported();
	const keep: KeepCheck = options.keep ?? (() => false);
	const kept = new Set<string>();
	const privateName = `${TEMP_PREFIX}${randomUUID()}`;
	const movedAside: MovedAside[] = [];
	/** For a file the source holds under several names: the copy written for the first, kept in the private folder. */
	const copiesByInode = new Map<string, string>();
	let tempCount = 0;
	let written = 0;
	let removed = 0;
	let done = 0;

	const tick = (): void => {
		done += 1;
		if (options.onProgress && done % 256 === 0) options.onProgress(done);
	};
	const keptHere = (rel: string, now: BigIntStats | undefined): boolean => {
		if (!keep(rel, now)) return false;
		kept.add(rel);
		return true;
	};

	return await withFolder(source, (sourceRoot) =>
		withFolder(dest, async (destRoot) => {
			const savedRoot = options.saved === undefined ? undefined : await openFolder(options.saved);
			await mkdir(inside(destRoot, privateName), { mode: 0o700 });
			const privateFolder = await openFolder(inside(destRoot, privateName));
			let keptPrivateFolder = false;
			let alone = false;
			const tempName = (): string => String(tempCount++);

			/**
			 * Moves the file or link at `name` into the private folder if it is still what `seen` shows; returns
			 * whether it did. One that changed meanwhile is put back (unless the path is taken again) and reported.
			 */
			/**
			 * Whether the entry at `path` in the private folder is still as `seen` showed it and, given the files as last
			 * saved, holds the bytes or link target saved at `rel`. A time stamp only ever says "look again": an equal
			 * one can hide a write made in the same clock tick, or after the clock stepped back.
			 */
			const unchanged = async (path: string, rel: string, seen: BigIntStats): Promise<boolean> => {
				const now = await lstatBig(path);
				if (now === undefined || !sameEntry(now, seen)) return false;
				if (savedRoot === undefined) return true;
				return await withFolderAt(savedRoot, parentRel(rel), async (folder) => {
					const savedPath = inside(folder, baseName(rel));
					const saved = await lstatOrUndefined(savedPath);
					if (now.isSymbolicLink()) {
						return saved?.isSymbolicLink() === true && (await readlink(savedPath)) === (await readlink(path));
					}
					return now.isFile() && saved?.isFile() === true && (await sameContent(savedPath, path));
				}).catch(() => false);
			};

			/**
			 * Keeps an entry moved out of the way in the private folder, under `kept/` and its own path, instead of
			 * removing it; the folder then stays and is reported.
			 */
			const keepInPrivateFolder = async (asideName: string, rel: string): Promise<void> => {
				let folder = privateFolder;
				const opened: FileHandle[] = [];
				try {
					for (const segment of [
						"kept",
						...parentRel(rel)
							.split("/")
							.filter((part) => part !== ""),
					]) {
						await mkdir(inside(folder, segment), { mode: 0o700 }).catch((error: unknown) => {
							if (errorCode(error) !== "EEXIST") throw error;
						});
						folder = await openFolder(inside(folder, segment));
						opened.push(folder);
					}
					for (let attempt = 0; ; attempt += 1) {
						const name = attempt === 0 ? baseName(rel) : `${baseName(rel)}.${attempt}`;
						try {
							await link(inside(privateFolder, asideName), inside(folder, name));
							break;
						} catch (error) {
							if (errorCode(error) !== "EEXIST") throw error;
						}
					}
					await unlink(inside(privateFolder, asideName));
				} finally {
					for (const handle of opened) await handle.close().catch(() => {});
				}
				keptPrivateFolder = true;
			};

			/**
			 * Puts an entry moved out of the way back at `rel` where the path is free. Where anything is there by now,
			 * both stay: that, and this entry in the private folder (see `keepInPrivateFolder`).
			 */
			const putBack = async (asideName: string, rel: string): Promise<void> => {
				kept.add(rel);
				const asidePath = inside(privateFolder, asideName);
				const back = await withFolderAt(destRoot, parentRel(rel), async (folder) => {
					try {
						await link(asidePath, inside(folder, baseName(rel)));
					} catch (error) {
						if (errorCode(error) === "EEXIST") return false;
						throw error;
					}
					await unlink(asidePath);
					return true;
				}).catch((error: unknown) => {
					// Its folder is gone or was swapped for something else: keep it here rather than follow.
					if (errorCode(error) === "ENOENT" || (error instanceof SnapshotError && error.code === "busy"))
						return false;
					throw error;
				});
				if (!back) await keepInPrivateFolder(asideName, rel);
			};

			/**
			 * Moves the file or link at `name` into the private folder if it is still what `seen` showed; returns
			 * whether it did. One that changed meanwhile goes back (see `putBack`) and is reported.
			 */
			const moveAside = async (
				folder: FileHandle,
				name: string,
				rel: string,
				seen: BigIntStats,
			): Promise<boolean> => {
				const asideName = tempName();
				try {
					await rename(inside(folder, name), inside(privateFolder, asideName));
				} catch (error) {
					if (errorCode(error) !== "ENOENT") throw error;
					kept.add(rel);
					return false;
				}
				const asidePath = inside(privateFolder, asideName);
				if (await unchanged(asidePath, rel, seen)) {
					movedAside.push({ rel, name: asideName, seen: await lstat(asidePath, { bigint: true }) });
					return true;
				}
				await putBack(asideName, rel);
				return false;
			};

			/** Links the private entry `temp` in as `name`, unless something is there by now; returns whether it did. */
			const linkIn = async (temp: string, folder: FileHandle, name: string, rel: string): Promise<boolean> => {
				try {
					await link(inside(privateFolder, temp), inside(folder, name));
					return true;
				} catch (error) {
					if (errorCode(error) !== "EEXIST") throw error;
					kept.add(rel);
					return false;
				}
			};

			/** Removes the entry unless it, or for a folder anything inside it, is kept; returns whether it is gone. */
			const removeUnlessKept = async (folder: FileHandle, name: string, rel: string): Promise<boolean> => {
				options.signal?.throwIfAborted();
				const now = await lstatBig(inside(folder, name));
				if (now === undefined) return true;
				if (keptHere(rel, now)) return false;
				if (!now.isDirectory()) {
					if (!(await moveAside(folder, name, rel, now))) return false;
					removed += 1;
					return true;
				}
				const emptied = await withFolder(inside(folder, name), async (child) => {
					if ((await child.stat({ bigint: true })).ino !== now.ino) {
						kept.add(rel);
						return false;
					}
					let all = true;
					for (const childName of await listNames(child)) {
						if (!(await removeUnlessKept(child, childName, childRel(rel, childName)))) all = false;
					}
					return all;
				});
				if (!emptied) return false;
				try {
					await rmdir(inside(folder, name));
				} catch (error) {
					const code = errorCode(error);
					if (code === "ENOENT") return true;
					if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
					kept.add(rel);
					return false;
				}
				removed += 1;
				return true;
			};

			/** Writes a copy of the source file into the private folder. */
			const copyIntoPrivate = async (sourcePath: string, src: Stats): Promise<string> => {
				const temp = tempName();
				const handle = await open(
					inside(privateFolder, temp),
					constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
					0o600,
				);
				try {
					await copyFile(sourcePath, handlePath(handle));
					await handle.chmod(permissionBits(src));
					await handle.utimes(src.atime, src.mtime);
				} finally {
					await handle.close();
				}
				return temp;
			};

			/** Sets a folder's permissions and times to the source's, unless they changed since `seen`. */
			const settleFolder = async (folder: FileHandle, src: Stats, rel: string, seen: BigIntStats | undefined) => {
				const now = await folder.stat({ bigint: true });
				if (seen !== undefined && permissionBits(now) !== permissionBits(seen)) {
					kept.add(rel);
					return;
				}
				if (permissionBits(now) !== permissionBits(src)) await folder.chmod(permissionBits(src));
				await folder.utimes(src.atime, src.mtime);
			};

			const syncEntry = async (
				sourceFolder: FileHandle,
				folder: FileHandle,
				name: string,
				rel: string,
			): Promise<void> => {
				options.signal?.throwIfAborted();
				const sourcePath = inside(sourceFolder, name);
				const src = await lstat(sourcePath);
				const existing = await lstatBig(inside(folder, name));
				if (src.isDirectory()) {
					let seen: BigIntStats | undefined = existing;
					if (existing?.isDirectory()) {
						if (keptHere(rel, existing)) return tick();
					} else {
						if (keptHere(rel, existing)) return tick();
						if (existing !== undefined && !(await removeUnlessKept(folder, name, rel))) return tick();
						try {
							await mkdir(inside(folder, name), { mode: 0o700 });
						} catch (error) {
							if (errorCode(error) !== "EEXIST") throw error;
							kept.add(rel);
							return tick();
						}
						seen = await lstat(inside(folder, name), { bigint: true });
						written += 1;
					}
					await withFolder(sourcePath, (sourceChild) =>
						withFolder(inside(folder, name), async (child) => {
							if ((await child.stat({ bigint: true })).ino !== seen?.ino) {
								kept.add(rel);
								return;
							}
							await syncFolder(sourceChild, child, rel);
							await settleFolder(child, src, rel, existing?.isDirectory() ? existing : undefined);
						}),
					);
					return tick();
				}
				if (src.isSymbolicLink()) {
					const target = await readlink(sourcePath);
					if (existing?.isSymbolicLink() && (await readlink(inside(folder, name))) === target) return tick();
				} else if (src.isFile()) {
					if (
						existing?.isFile() &&
						sameFile(existing, src) &&
						(await sameContent(sourcePath, inside(folder, name)))
					) {
						return tick();
					}
				} else {
					throw new Error(`"${rel}" is not a file, folder or link, so it can't be restored.`);
				}
				if (keptHere(rel, existing)) return tick();
				if (existing?.isDirectory()) {
					if (!(await removeUnlessKept(folder, name, rel))) return tick();
				} else if (existing !== undefined && !(await moveAside(folder, name, rel, existing))) {
					return tick();
				}
				let temp: string;
				let shared = false;
				if (src.isSymbolicLink()) {
					temp = tempName();
					await symlink(await readlink(sourcePath), inside(privateFolder, temp));
				} else {
					const inode = src.nlink > 1 ? `${src.dev}:${src.ino}` : undefined;
					const first = inode === undefined ? undefined : copiesByInode.get(inode);
					if (first !== undefined) {
						temp = first;
						shared = true;
					} else {
						temp = await copyIntoPrivate(sourcePath, src);
						if (inode !== undefined) {
							copiesByInode.set(inode, temp);
							shared = true;
						}
					}
				}
				if (await linkIn(temp, folder, name, rel)) written += 1;
				if (!shared) await unlink(inside(privateFolder, temp));
				tick();
			};

			const syncFolder = async (sourceFolder: FileHandle, folder: FileHandle, rel: string): Promise<void> => {
				const top = rel === "";
				const [sourceNames, destNames] = await Promise.all([
					listNames(sourceFolder),
					listNames(folder, top ? privateName : undefined),
				]);
				const wanted = new Set(sourceNames);
				for (const name of destNames) {
					if (!wanted.has(name)) await removeUnlessKept(folder, name, childRel(rel, name));
				}
				for (const name of sourceNames) await syncEntry(sourceFolder, folder, name, childRel(rel, name));
			};

			/**
			 * Compares each entry moved out of the way with what was seen when it moved: one a program wrote through a
			 * handle it still had open goes back to its path and is reported. The rest, and the private folder, go.
			 */
			/**
			 * Compares each entry moved out of the way again: a changed one goes back (see `putBack`). Unchanged ones go,
			 * unless another program may still hold one open (`keepAll`): then they stay in the private folder too.
			 */
			const settleMovedAside = async (keepAll: boolean): Promise<void> => {
				for (const entry of movedAside) {
					const asidePath = inside(privateFolder, entry.name);
					if ((await lstatBig(asidePath)) === undefined) continue;
					if (!(await unchanged(asidePath, entry.rel, entry.seen))) await putBack(entry.name, entry.rel);
					else if (keepAll) await keepInPrivateFolder(entry.name, entry.rel);
					else await unlink(asidePath);
				}
				for (const temp of new Set(copiesByInode.values())) {
					await unlink(inside(privateFolder, temp)).catch(() => {});
				}
				await privateFolder.close().catch(() => {});
				await savedRoot?.close().catch(() => {});
				if (!keptPrivateFolder) await rmdir(inside(destRoot, privateName));
			};

			try {
				await syncFolder(sourceRoot, destRoot, "");
				const [sourceTop, destTop] = await Promise.all([sourceRoot.stat(), destRoot.stat({ bigint: true })]);
				if (!keptHere(ROOT, destTop) && permissionBits(destTop) !== permissionBits(sourceTop)) {
					await destRoot.chmod(permissionBits(sourceTop));
				}
				options.onProgress?.(done);
				alone = (await options.check?.(privateName)) ?? true;
			} catch (error) {
				await settleMovedAside(true).catch(() => {});
				throw error;
			}
			await settleMovedAside(!alone);
			return {
				written,
				removed,
				kept: [...kept].sort(),
				...(keptPrivateFolder ? { keptIn: privateName } : {}),
			};
		}),
	);
}

/**
 * The paths (relative, with `/`; `.` for `dest` itself) where `dest` differs from `source`: missing, extra, another
 * type, other bytes (always read and compared), size, modification time or permissions for a file, another link
 * target, or other permissions for a folder.
 */
export async function treeDifferences(source: string, dest: string, options: TreeWalkOptions = {}): Promise<string[]> {
	assertHandleRelativeFilesSupported();
	const differences: string[] = [];
	const compare = async (sourceFolder: FileHandle, folder: FileHandle, rel: string): Promise<void> => {
		options.signal?.throwIfAborted();
		const [sourceNames, destNames] = await Promise.all([
			listNames(sourceFolder),
			listNames(folder, rel === "" ? options.skipTop : undefined),
		]);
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
			} else if (
				!dst.isFile() ||
				!sameFile(dst, src) ||
				!(await sameContent(inside(sourceFolder, name), inside(folder, name)))
			) {
				differences.push(path);
			}
		}
	};
	await withFolder(source, (sourceRoot) =>
		withFolder(dest, async (destRoot) => {
			const [sourceTop, destTop] = await Promise.all([sourceRoot.stat(), destRoot.stat()]);
			if (permissionBits(sourceTop) !== permissionBits(destTop)) differences.push(ROOT);
			await compare(sourceRoot, destRoot, "");
		}),
	);
	return differences.sort();
}
