import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

/** How many symbolic links the last name of a path may pass through, as the Linux kernel allows. */
const MAX_SYMLINK_HOPS = 40;

function tooManySymlinks(path: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`ELOOP: too many symbolic links encountered, realpath '${path}'`), {
		code: "ELOOP",
		syscall: "realpath",
		path,
	});
}

/**
 * The folder a link's target names, as text the operating system resolves: kept as written, so a linked folder in it
 * is followed before a `..` after it, as opening the link would follow it.
 */
function targetFolder(folder: string, target: string): string {
	return isAbsolute(target) ? dirname(target) : `${folder}${sep}${dirname(target)}`;
}

/**
 * The real path of `path`, every symbolic link and Windows junction in it followed. Each folder is resolved as the
 * operating system resolves it when it opens the folder (`fs.realpathSync.native`); the last name keeps the spelling
 * it is given, and when it is a link, the spelling the link gives its target's last name, as `fs.realpathSync` keeps
 * them.
 *
 * `fs.realpathSync` walks the whole path instead and reads the attributes of each folder on the way. On Windows that
 * needs the "Read attributes" permission on every folder above `path`, which an account running Atomic in a folder of
 * another account's profile may lack: the walk then fails with EPERM although the account can use the folder itself.
 * Opening a folder needs only what opening any file in it needs.
 *
 * Keeping the last name's spelling keeps the names Atomic derives from it, such as the `<file>.lock` folder other
 * processes contend on, the same as an Atomic that resolved with the walk: the operating system would instead spell it
 * as the folder lists it, such as the long form of a Windows short name (`AUTH~1.JSO`), which names another lock.
 */
export function realPathSync(path: string): string {
	let folder = realpathSync.native(dirname(path));
	let name = basename(path);
	for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop += 1) {
		const file = join(folder, name);
		if (!lstatSync(file).isSymbolicLink()) return file;
		const target = readlinkSync(file);
		folder = realpathSync.native(targetFolder(folder, target));
		name = basename(target);
	}
	throw tooManySymlinks(path);
}

/** The asynchronous {@link realPathSync}: `realpath` from `node:fs/promises` resolves as `fs.realpathSync.native` does. */
export async function realPathAsync(path: string): Promise<string> {
	let folder = await realpath(dirname(path));
	let name = basename(path);
	for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop += 1) {
		const file = join(folder, name);
		if (!(await lstat(file)).isSymbolicLink()) return file;
		const target = await readlink(file);
		folder = await realpath(targetFolder(folder, target));
		name = basename(target);
	}
	throw tooManySymlinks(path);
}
