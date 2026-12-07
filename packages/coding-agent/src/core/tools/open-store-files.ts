import { basename } from "node:path";
import { type LockedFile, lockedFileIdentities, lockedFileOf } from "../storage/open-database-files.js";

/** `path` quoted for a POSIX shell. */
const shellQuoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;

function refusal(path: string, locked: LockedFile, use: "read" | "write"): Error {
	const name = basename(path);
	const doing = use === "read" ? "reading" : "writing";
	if (locked.kind === "unidentified")
		return new Error(
			`${name} is open in this Atomic process, which can't yet tell which files carry the locks of the SQLite database it opened as ${locked.opened}, so ${doing} ${name} here could end those locks. ${use === "read" ? "Read" : "Change"} it from another process instead, for example with the bash tool.`,
		);
	// A path that reaches the held database's file now: the file named, when it is that file, or the path the database
	// was opened as, while it still reaches it. A name that reaches another file is never offered.
	const database = locked.kind === "database" ? path : locked.at;
	const file =
		locked.kind === "database"
			? "the file of a SQLite database"
			: `the -shm file of ${database === undefined ? "a SQLite database" : `the SQLite database ${database}`}`;
	const command =
		database === undefined
			? "`sqlite3`"
			: `\`sqlite3 ${use === "read" ? "-readonly " : ""}${shellQuoted(database)}\``;
	return new Error(
		`${name} is ${file} that this Atomic process has open, and ${doing} it here would end the process's locks on that database. ${use === "read" ? "Query" : "Change"} the database from another process instead, for example with ${command} in bash.`,
	);
}

/**
 * Refuses to read or write a file that carries the locks of a SQLite database this process has open: the database
 * file or its `-shm`, under any name, or a file this process holds open while it can't tell them. Closing this process's
 * own descriptor of either ends every lock the process holds on the database while SQLite still counts them as held, so
 * another process could write in the middle of this one's transaction or reset the shared memory its connections use,
 * and a write to the `-shm` corrupts what they map.
 */
export async function refuseOpenDatabaseFile(path: string, use: "read" | "write"): Promise<void> {
	const locked = await lockedFileOf(path);
	if (locked !== undefined) throw refusal(path, locked, use);
}

/**
 * Refuses a SQLite selector on the `-shm` of a database this process has open, under any name, or on a file this
 * process holds open while it can't tell that `-shm`: SQLite would open it as a database of its own, outside the
 * connections that hold its locks, and closing it would end them. The database file itself is left to the selector,
 * whose SQLite connection shares the file's locks with the process's other connections.
 */
export async function refuseOpenDatabaseSidecar(path: string, use: "read" | "write"): Promise<void> {
	const locked = await lockedFileOf(path);
	if (locked !== undefined && locked.kind !== "database") throw refusal(path, locked, use);
}

/**
 * How a search of `path` in this process leaves the files that carry open databases' locks unopened: `isolate` when
 * it must run in another process (the target is such a file, or some carrier is unknown or can't be named by its
 * inode), otherwise the `exclude` list of `device:inode` identities for the in-process walker to skip.
 */
export async function searchExclusions(
	path: string,
	isDirectory: boolean,
): Promise<{ readonly isolate: true } | { readonly isolate: false; readonly exclude: string[] }> {
	if (!isDirectory && (await lockedFileOf(path)) !== undefined) return { isolate: true };
	const exclude = await lockedFileIdentities();
	return exclude === undefined ? { isolate: true } : { isolate: false, exclude };
}
