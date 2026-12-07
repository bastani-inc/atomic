import { lstatSync, realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * The real path of `path`, every symbolic link and Windows junction in it followed as the operating system follows them
 * when it opens the path (`fs.realpathSync.native`), with the last name kept as given unless it is itself a link.
 *
 * `fs.realpathSync` walks the path instead and reads the attributes of each folder on the way. On Windows that needs
 * the "Read attributes" permission on every folder above `path`, which an account running Atomic in a folder of
 * another account's profile may lack: the walk then fails with EPERM although the account can use the folder itself.
 * Resolving the folder that holds the last name, and checking only that name, needs only what using the file needs.
 *
 * Keeping the last name's spelling keeps the names Atomic derives from it, such as the `<file>.lock` folder other
 * processes contend on, the same as an Atomic that resolved with the walk: the operating system would instead spell it
 * as the folder lists it, such as the long form of a Windows short name (`AUTH~1.JSO`), which names another lock. A
 * last name that is a link resolves entirely as the operating system resolves it.
 */
export function realPathSync(path: string): string {
	const file = join(realpathSync.native(dirname(path)), basename(path));
	return lstatSync(file).isSymbolicLink() ? realpathSync.native(file) : file;
}

/** The asynchronous {@link realPathSync}: `realpath` from `node:fs/promises` resolves as `fs.realpathSync.native` does. */
export async function realPathAsync(path: string): Promise<string> {
	const file = join(await realpath(dirname(path)), basename(path));
	return (await lstat(file)).isSymbolicLink() ? realpath(file) : file;
}
