import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

/** How many links the last name of a path may pass through before resolving it fails with ELOOP. */
const MAX_SYMLINK_HOPS = 40;

function tooManySymlinks(path: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`ELOOP: too many symbolic links encountered, realpath '${path}'`), {
		code: "ELOOP",
		syscall: "realpath",
		path,
	});
}

/**
 * The last name of `path` when it names an entry by itself: not `.` or `..`, and with no separator after it, which
 * would make the operating system require a folder there.
 */
function plainLastName(path: string): string | undefined {
	if (path.endsWith(sep) || path.endsWith("/")) return undefined;
	const name = basename(path);
	return name === "" || name === "." || name === ".." ? undefined : name;
}

/** What a link at `file` names, as text the operating system resolves: a relative target kept as written. */
export function linkTarget(file: string, target: string): string {
	return isAbsolute(target) ? target : `${dirname(file)}${sep}${target}`;
}

/**
 * The real path of `path`, every symbolic link and Windows junction in it followed as the operating system follows
 * them when it opens the path (`fs.realpathSync.native`). On Windows, a plain last name keeps the spelling it is
 * given, and the last name a link gives its target keeps the link's spelling, as `fs.realpathSync` keeps them.
 *
 * `fs.realpathSync` walks the whole path instead and reads the attributes of each folder on the way. On Windows that
 * needs the "Read attributes" permission on every folder above `path`, which an account running Atomic in a folder of
 * another account's profile may lack: the walk then fails with EPERM although the account can use the folder itself.
 * Resolving the folders with the operating system's call needs only what opening a file in them needs. On POSIX both
 * need the same search permission, and the system's call resolves the whole path at once.
 *
 * Keeping the last name's spelling on Windows keeps the names Atomic derives from it, such as the `<file>.lock` folder
 * other processes contend on, the same as an Atomic that resolved with the walk: the operating system would instead
 * spell it as the folder lists it, such as the long form of a short name (`AUTH~1.JSO`), which names another lock.
 */
export function realPathSync(path: string): string {
	if (process.platform !== "win32") return realpathSync.native(path);
	let pending = path;
	for (let hop = 0; ; hop += 1) {
		const name = plainLastName(pending);
		if (name === undefined) return realpathSync.native(pending);
		const file = join(realpathSync.native(dirname(pending)), name);
		if (!lstatSync(file).isSymbolicLink()) return file;
		if (hop === MAX_SYMLINK_HOPS) throw tooManySymlinks(path);
		const target = readlinkSync(file);
		// A target that isn't a plain entry is left to the system, which refuses one naming a file as a folder.
		if (plainLastName(target) === undefined) return realpathSync.native(file);
		pending = linkTarget(file, target);
	}
}

/** The asynchronous {@link realPathSync}: `realpath` from `node:fs/promises` resolves as `fs.realpathSync.native` does. */
export async function realPathAsync(path: string): Promise<string> {
	if (process.platform !== "win32") return realpath(path);
	let pending = path;
	for (let hop = 0; ; hop += 1) {
		const name = plainLastName(pending);
		if (name === undefined) return realpath(pending);
		const file = join(await realpath(dirname(pending)), name);
		if (!(await lstat(file)).isSymbolicLink()) return file;
		if (hop === MAX_SYMLINK_HOPS) throw tooManySymlinks(path);
		const target = await readlink(file);
		if (plainLastName(target) === undefined) return realpath(file);
		pending = linkTarget(file, target);
	}
}
