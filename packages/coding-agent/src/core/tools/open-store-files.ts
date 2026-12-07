import { basename } from "node:path";
import { type LockedFile, lockedFileIdentities, lockedFileOf } from "../storage/open-database-files.js";

function refusal(path: string, locked: LockedFile, use: "read" | "write"): Error {
	const instead =
		use === "read"
			? `Read the database through SQLite instead, for example \`${basename(locked.database)}:<table>\``
			: `Change the database through SQLite instead, for example with \`${basename(locked.database)}:<table>\``;
	return new Error(
		`${basename(path)} belongs to the SQLite database ${locked.database} that this Atomic process has open, and ${use === "read" ? "reading" : "writing"} it here would end the process's locks on that database. ${instead}.`,
	);
}

/**
 * Refuses to read or write a file that carries the locks of a SQLite database this process has open: the database
 * file or its `-shm`, under any name. Closing this process's own descriptor of either ends every lock the process holds
 * on the database while SQLite still counts them as held, so another process could write in the middle of this one's
 * transaction or reset the shared memory its connections use, and a write to the `-shm` corrupts what they map.
 */
export async function refuseOpenDatabaseFile(path: string, use: "read" | "write"): Promise<void> {
	const locked = await lockedFileOf(path);
	if (locked !== undefined) throw refusal(path, locked, use);
}

/**
 * Refuses a SQLite selector on the `-shm` of a database this process has open, under any name: SQLite would open it as
 * a database of its own, outside the connections that hold its locks, and closing it would end them. The database file
 * itself is left to the selector, whose SQLite connection shares the file's locks with the process's other connections.
 */
export async function refuseOpenDatabaseSidecar(path: string, use: "read" | "write"): Promise<void> {
	const locked = await lockedFileOf(path);
	if (locked?.sidecar === true) throw refusal(path, locked, use);
}

/**
 * How a search of `path` in this process leaves the files that carry open databases' locks unopened: `isolate` when
 * it must run in another process (the target is such a file, or some carrier can't be named by its inode), otherwise
 * the `exclude` list of `device:inode` identities for the in-process walker to skip.
 */
export async function searchExclusions(
	path: string,
	isDirectory: boolean,
): Promise<{ readonly isolate: true } | { readonly isolate: false; readonly exclude: string[] }> {
	if (!isDirectory && (await lockedFileOf(path)) !== undefined) return { isolate: true };
	const exclude = await lockedFileIdentities();
	return exclude === undefined ? { isolate: true } : { isolate: false, exclude };
}
