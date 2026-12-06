import { readlinkSync, realpathSync } from "node:fs";
import { readlink, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/** Symbolic links followed before the resolution fails with ELOOP, as Linux limits one path lookup. */
const MAX_LINKS = 40;

/**
 * The real path of a SQLite database file, found without opening the file.
 *
 * SQLite locks a database file with POSIX advisory locks, and closing any descriptor of a file ends every such lock
 * the process holds on it. Bun's `realpath` opens the path it resolves and closes it again; on macOS that close ends
 * the locks of every connection this process has to the file, while SQLite still counts them as held. Another process
 * can then write in the middle of this one's transaction, delete its journal (a new store's first open then fails with
 * `disk I/O error`), or, closing what it takes for the store's last connection, delete the write-ahead log this
 * process is still writing to. So only the directory is resolved with `realpath`, and a symbolic link at the file's own
 * name is followed by reading the link. A missing file fails with ENOENT, as `realpath` fails. Windows locks belong to
 * the handle that took them, so there `realpath` resolves the file as before.
 */
export async function databaseRealPath(path: string): Promise<string> {
	if (process.platform === "win32") return realpath(path);
	let current = resolve(path);
	for (let links = 0; ; links++) {
		const file = join(await realpath(dirname(current)), basename(current));
		let target: string;
		try {
			target = await readlink(file);
		} catch (error) {
			if (isNotLink(error)) return file;
			throw error;
		}
		if (links === MAX_LINKS) throw tooManyLinks(path);
		current = resolve(dirname(file), target);
	}
}

/** `databaseRealPath` for a synchronous caller. */
export function databaseRealPathSync(path: string): string {
	if (process.platform === "win32") return realpathSync(path);
	let current = resolve(path);
	for (let links = 0; ; links++) {
		const file = join(realpathSync(dirname(current)), basename(current));
		let target: string;
		try {
			target = readlinkSync(file);
		} catch (error) {
			if (isNotLink(error)) return file;
			throw error;
		}
		if (links === MAX_LINKS) throw tooManyLinks(path);
		current = resolve(dirname(file), target);
	}
}

/** `readlink` of an existing file that is not a symbolic link fails with EINVAL. */
function isNotLink(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "EINVAL";
}

function tooManyLinks(path: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`ELOOP: too many symbolic links encountered, realpath '${path}'`), {
		code: "ELOOP",
		errno: -40,
		syscall: "realpath",
		path,
	});
}
