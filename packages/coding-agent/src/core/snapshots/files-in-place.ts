/**
 * Makes the files of a mounted worktree match another tree (an earlier version attached read-only), in place, without
 * detaching the worktree: a session's own process and the person's shell keep their current folder inside it.
 *
 * Writes never go through a symlink or junction: every folder is checked with `lstat` before anything is written in
 * it, links are created and replaced as links, and a new file is written under a fresh name in its own folder and
 * renamed over the old one. The operating system's own folders at the top of a volume are left alone on both sides.
 *
 * A path that changed after the caller's last save (a program still running in the worktree wrote it) is never
 * replaced or removed: `keep` says so right before each replacement, and the path is reported instead.
 */

import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
	chmod,
	copyFile,
	link,
	lstat,
	mkdir,
	readdir,
	readlink,
	rename,
	rmdir,
	stat,
	symlink,
	unlink,
	utimes,
} from "node:fs/promises";
import { join } from "node:path";
import { volumeRootGitExcludes } from "./repo-checkout.js";

/** What making a worktree match another tree did. */
export interface TreeSyncReport {
	/** Files, links and folders written or created. */
	readonly written: number;
	/** Entries removed because the other tree doesn't have them. */
	readonly removed: number;
	/** Paths (relative, with `/`) left as they were because they changed after the last save. */
	readonly kept: readonly string[];
}

/** Options shared by the tree walks. */
export interface TreeWalkOptions {
	readonly os?: NodeJS.Platform;
	readonly signal?: AbortSignal;
	/** Called with the number of entries handled so far. */
	readonly onProgress?: (entriesDone: number) => void;
}

/** One entry's identity and last change, as `readTreeStamps` records it. */
export type TreeStamps = ReadonlyMap<string, string>;

const TEMP_PREFIX = ".atomic-restore-files-";

function bookkeepingNames(os: NodeJS.Platform): ReadonlySet<string> {
	return new Set(volumeRootGitExcludes(os).map((pattern) => pattern.replaceAll("/", "")));
}

function permissionBits(st: Stats): number {
	return st.mode & 0o7777;
}

function sameTimes(a: Stats, b: Stats): boolean {
	return Math.abs(a.mtimeMs - b.mtimeMs) < 1;
}

function sameModes(a: Stats, b: Stats, os: NodeJS.Platform): boolean {
	return os === "win32" || permissionBits(a) === permissionBits(b);
}

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
	try {
		return await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw error;
	}
}

async function listNames(dir: string, skip: ReadonlySet<string>): Promise<string[]> {
	const names = await readdir(dir);
	return names.filter((name) => !skip.has(name)).sort();
}

function tempName(dir: string): string {
	return join(dir, `${TEMP_PREFIX}${randomUUID()}`);
}

function childRel(rel: string, name: string): string {
	return rel === "" ? name : `${rel}/${name}`;
}

/** The link type Windows needs: what the link resolves to inside the source tree, a file when it resolves nowhere. */
async function windowsLinkType(sourcePath: string): Promise<"file" | "dir"> {
	try {
		return (await stat(sourcePath)).isDirectory() ? "dir" : "file";
	} catch {
		return "file";
	}
}

function entryKind(st: { isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean }): string {
	if (st.isDirectory()) return "d";
	if (st.isSymbolicLink()) return "l";
	return st.isFile() ? "f" : "o";
}

/**
 * Records every entry under `root` (never following links) with its type, inode, change time and size. Any write,
 * create, rename, chmod or link change moves the change time, so two recordings differ wherever something changed.
 */
export async function readTreeStamps(root: string, options: TreeWalkOptions = {}): Promise<Map<string, string>> {
	const skipAtTop = bookkeepingNames(options.os ?? process.platform);
	const stamps = new Map<string, string>();
	const visit = async (rel: string, top: boolean): Promise<void> => {
		options.signal?.throwIfAborted();
		const names = await listNames(join(root, rel), top ? skipAtTop : new Set<string>());
		for (const name of names) {
			const path = childRel(rel, name);
			const st = await lstat(join(root, path), { bigint: true });
			stamps.set(path, `${entryKind(st)}:${st.ino}:${st.ctimeNs}:${st.size}`);
			if (st.isDirectory()) await visit(path, false);
		}
	};
	await visit("", true);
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
 * the files were last saved (folders are judged by their entries, so a folder only counts as changed when it is new).
 */
export function keepChangedSince(root: string, saved: TreeStamps): (relPath: string) => Promise<boolean> {
	return async (relPath) => {
		const st = await lstat(join(root, relPath), { bigint: true }).catch(() => undefined);
		const recorded = saved.get(relPath);
		if (st === undefined) return recorded !== undefined;
		if (recorded === undefined) return true;
		if (st.isDirectory()) return !recorded.startsWith("d:");
		return recorded !== `${entryKind(st)}:${st.ino}:${st.ctimeNs}:${st.size}`;
	};
}

/**
 * Makes `dest` hold exactly the entries of `source` (paths, types, contents, permissions, modification times and link
 * targets), removing what `source` lacks. Regular files with the same size, modification time and permissions are
 * taken as unchanged and left alone. Right before replacing or removing a path, `keep` is asked; a path it keeps is
 * left as it is and reported in `kept`. Throws on the first failure; what it wrote until then stays written.
 */
export async function makeTreeMatch(
	source: string,
	dest: string,
	options: TreeWalkOptions & { readonly keep?: (relPath: string) => Promise<boolean> } = {},
): Promise<TreeSyncReport> {
	const os = options.os ?? process.platform;
	const skipAtTop = bookkeepingNames(os);
	const keep = options.keep ?? (async () => false);
	const restoredByInode = new Map<string, string>();
	const kept: string[] = [];
	let written = 0;
	let removed = 0;
	let done = 0;

	const tick = (): void => {
		done += 1;
		if (options.onProgress && done % 256 === 0) options.onProgress(done);
	};

	/** Removes `destPath` unless `keep` keeps it or, for a folder, any entry inside it; returns whether it was removed. */
	const removeUnlessKept = async (destPath: string, rel: string): Promise<boolean> => {
		options.signal?.throwIfAborted();
		const st = await lstatOrUndefined(destPath);
		if (st === undefined) return true;
		if (!st.isDirectory()) {
			if (await keep(rel)) {
				kept.push(rel);
				return false;
			}
			await unlink(destPath);
			removed += 1;
			return true;
		}
		let all = true;
		for (const name of await listNames(destPath, new Set<string>())) {
			if (!(await removeUnlessKept(join(destPath, name), childRel(rel, name)))) all = false;
		}
		if (!all) return false;
		await rmdir(destPath);
		removed += 1;
		return true;
	};

	/** Moves `tmp` onto `destPath` unless `keep` keeps what is there now; returns whether it did. */
	const replaceWith = async (tmp: string, destPath: string, rel: string): Promise<boolean> => {
		const existing = await lstatOrUndefined(destPath);
		const clear = (await keep(rel)) ? false : existing?.isDirectory() ? await removeUnlessKept(destPath, rel) : true;
		if (!clear) {
			await unlink(tmp).catch(() => {});
			if (!kept.includes(rel)) kept.push(rel);
			return false;
		}
		try {
			await rename(tmp, destPath);
		} catch (error) {
			// Windows refuses to replace a read-only file; clear the flag on the file being replaced and try once more.
			if (os !== "win32" || existing === undefined || (error as NodeJS.ErrnoException)?.code !== "EPERM")
				throw error;
			await chmod(destPath, 0o666);
			await rename(tmp, destPath);
		}
		return true;
	};

	const syncEntry = async (sourcePath: string, destPath: string, destDir: string, rel: string): Promise<void> => {
		options.signal?.throwIfAborted();
		const src = await lstat(sourcePath);
		const existing = await lstatOrUndefined(destPath);
		if (src.isDirectory()) {
			if (existing === undefined || !existing.isDirectory()) {
				if (existing !== undefined && !(await removeUnlessKept(destPath, rel))) return tick();
				await mkdir(destPath, { mode: 0o700 });
				written += 1;
			}
			await syncDir(sourcePath, destPath, rel);
			const now = await lstat(destPath);
			if (!now.isDirectory()) throw new Error(`"${destPath}" stopped being a folder while its files were restored.`);
			if (!sameModes(now, src, os)) await chmod(destPath, permissionBits(src));
			await utimes(destPath, src.atime, src.mtime);
		} else if (src.isSymbolicLink()) {
			const target = await readlink(sourcePath);
			if (existing?.isSymbolicLink() && (await readlink(destPath)) === target) return tick();
			const tmp = tempName(destDir);
			await symlink(target, tmp, os === "win32" ? await windowsLinkType(sourcePath) : undefined);
			if (await replaceWith(tmp, destPath, rel)) written += 1;
		} else if (src.isFile()) {
			const inode = src.nlink > 1 ? `${src.dev}:${src.ino}` : undefined;
			if (
				existing?.isFile() &&
				existing.size === src.size &&
				sameTimes(existing, src) &&
				sameModes(existing, src, os)
			) {
				if (inode !== undefined && !restoredByInode.has(inode)) restoredByInode.set(inode, destPath);
				return tick();
			}
			const tmp = tempName(destDir);
			const linkedFrom = inode === undefined ? undefined : restoredByInode.get(inode);
			if (linkedFrom !== undefined) {
				await link(linkedFrom, tmp);
			} else {
				await copyFile(sourcePath, tmp, constants.COPYFILE_EXCL);
				await chmod(tmp, permissionBits(src));
				await utimes(tmp, src.atime, src.mtime);
			}
			if (await replaceWith(tmp, destPath, rel)) {
				if (inode !== undefined && linkedFrom === undefined) restoredByInode.set(inode, destPath);
				written += 1;
			}
		} else {
			throw new Error(`"${sourcePath}" is not a file, folder or link, so it can't be restored.`);
		}
		tick();
	};

	const syncDir = async (sourceDir: string, destDir: string, rel: string): Promise<void> => {
		const skip = rel === "" ? skipAtTop : new Set<string>();
		const [sourceNames, destNames] = await Promise.all([listNames(sourceDir, skip), listNames(destDir, skip)]);
		const wanted = new Set(sourceNames);
		for (const name of destNames) {
			if (wanted.has(name) || name.startsWith(TEMP_PREFIX)) continue;
			await removeUnlessKept(join(destDir, name), childRel(rel, name));
		}
		for (const name of sourceNames) {
			await syncEntry(join(sourceDir, name), join(destDir, name), destDir, childRel(rel, name));
		}
	};

	const destTop = await lstat(dest);
	if (!destTop.isDirectory()) throw new Error(`"${dest}" is not a folder.`);
	await syncDir(source, dest, "");
	const sourceTop = await lstat(source);
	if (!sameModes(destTop, sourceTop, os)) await chmod(dest, permissionBits(sourceTop));
	options.onProgress?.(done);
	return { written, removed, kept: kept.sort() };
}

/**
 * The paths (relative, with `/`) where `dest` differs from `source`: missing, extra, another type, another size,
 * modification time or permissions for a file, another link target, or other permissions for a folder.
 */
export async function treeDifferences(source: string, dest: string, options: TreeWalkOptions = {}): Promise<string[]> {
	const os = options.os ?? process.platform;
	const skipAtTop = bookkeepingNames(os);
	const differences: string[] = [];

	const compareDir = async (rel: string): Promise<void> => {
		options.signal?.throwIfAborted();
		const skip = rel === "" ? skipAtTop : new Set<string>();
		const [sourceNames, destNames] = await Promise.all([
			listNames(join(source, rel), skip),
			listNames(join(dest, rel), skip).catch(() => [] as string[]),
		]);
		const sourceSet = new Set(sourceNames);
		for (const name of destNames) if (!sourceSet.has(name)) differences.push(childRel(rel, name));
		for (const name of sourceNames) {
			const path = childRel(rel, name);
			const src = await lstat(join(source, path));
			const dst = await lstatOrUndefined(join(dest, path));
			if (dst === undefined) {
				differences.push(path);
			} else if (src.isDirectory()) {
				if (!dst.isDirectory() || !sameModes(dst, src, os)) differences.push(path);
				if (dst.isDirectory()) await compareDir(path);
			} else if (src.isSymbolicLink()) {
				if (!dst.isSymbolicLink() || (await readlink(join(source, path))) !== (await readlink(join(dest, path)))) {
					differences.push(path);
				}
			} else if (!dst.isFile() || dst.size !== src.size || !sameTimes(dst, src) || !sameModes(dst, src, os)) {
				differences.push(path);
			}
		}
	};

	await compareDir("");
	return differences.sort();
}
