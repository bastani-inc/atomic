import { basename } from "node:path";
import { folderHoldsOpenDatabase, openDatabaseOfFile } from "../storage/open-database-files.js";

/**
 * Refuses to read or write a file that carries the locks of a SQLite database this process has open: the database
 * file or its `-shm`. Closing this process's own descriptor of either ends every lock the process holds on the
 * database while SQLite still counts them as held, so another process could write in the middle of this one's
 * transaction or reset the shared memory its connections use, and a write to the `-shm` corrupts what they map.
 */
export async function refuseOpenDatabaseFile(path: string, use: "read" | "write"): Promise<void> {
	const database = await openDatabaseOfFile(path);
	if (database === undefined) return;
	const instead =
		use === "read"
			? `Read the database through SQLite instead, for example \`${basename(database)}:<table>\``
			: `Change the database through SQLite instead, for example with \`${basename(database)}:<table>\``;
	throw new Error(
		`${basename(path)} belongs to the SQLite database ${database} that this Atomic process has open, and ${use === "read" ? "reading" : "writing"} it here would end the process's locks on that database. ${instead}.`,
	);
}

/**
 * Whether searching `path` in this process would open a file that carries the locks of a SQLite database this process
 * has open (see `refuseOpenDatabaseFile`): that file itself, or a folder that holds one.
 */
export async function searchReachesOpenDatabase(path: string, isDirectory: boolean): Promise<boolean> {
	return isDirectory ? folderHoldsOpenDatabase(path) : (await openDatabaseOfFile(path)) !== undefined;
}
