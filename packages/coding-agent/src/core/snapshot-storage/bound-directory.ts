/**
 * Pins a directory by its device and file IDs, so a later check can tell it apart from another directory created at
 * the same path.
 *
 * On Linux and macOS the directory also stays open for as long as the binding lives. A removed directory that is
 * still open keeps its inode, so the file system can't give its inode number to a directory created later (ext4
 * reuses a freed inode number at once, which made a removed and recreated folder look unchanged). Windows can't open a
 * directory this way; there the file ID changes instead, because NTFS file IDs include a sequence number that grows
 * each time an ID is reused. IDs are compared as 64-bit integers, since a JavaScript number loses those high bits.
 */

import { type BigIntStats, close, constants, fstat, open } from "node:fs";
import { lstat } from "node:fs/promises";
import { promisify } from "node:util";

const openDirectory = promisify(open);
const closeDirectory = promisify(close);
const statOpenDirectory = promisify(fstat) as (fd: number, options: { bigint: true }) => Promise<BigIntStats>;

export interface BoundDirectory {
	/** The real path the directory had when it was bound. */
	readonly path: string;
	readonly dev: bigint;
	readonly ino: bigint;
	/** Closes the held directory on Linux and macOS; resolves once it is closed. Every call shares the one close. */
	release(): Promise<void>;
}

/**
 * Binds the directory at `path`, which must already be a real path (no links). Returns undefined when `path` is not a
 * directory, or when it changed while it was being bound.
 */
export async function bindDirectory(path: string): Promise<BoundDirectory | undefined> {
	if (process.platform === "win32") {
		const info = await lstat(path, { bigint: true });
		return info.isDirectory() ? { path, dev: info.dev, ino: info.ino, release: () => Promise.resolve() } : undefined;
	}
	const fd = await openDirectory(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		const held = await statOpenDirectory(fd, { bigint: true });
		const there = await lstat(path, { bigint: true });
		if (!isSameDirectory({ dev: held.dev, ino: held.ino }, there)) {
			await closeDirectory(fd);
			return undefined;
		}
		let closing: Promise<void> | undefined;
		return {
			path,
			dev: held.dev,
			ino: held.ino,
			release() {
				// A failed close leaves nothing the caller could act on.
				closing ??= closeDirectory(fd).catch(() => {});
				return closing;
			},
		};
	} catch (error) {
		await closeDirectory(fd).catch(() => {});
		throw error;
	}
}

/** True when `info`, from a no-follow `lstat` with `bigint: true`, is a real directory with the bound IDs. */
export function isSameDirectory(bound: { readonly dev: bigint; readonly ino: bigint }, info: BigIntStats): boolean {
	return info.isDirectory() && !info.isSymbolicLink() && info.dev === bound.dev && info.ino === bound.ino;
}
