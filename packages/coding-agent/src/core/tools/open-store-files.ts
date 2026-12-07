import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { openDatabasePaths, processOpenFiles } from "../storage/open-database-files.js";

/**
 * Files Atomic opened only to write its own tool output, as `device:inode`, read from its own descriptor of each while
 * it writes it: they carry no locks, so they're read and searched as usual while open. Shared across module copies.
 */
const OUTPUTS = Symbol.for("atomic-tools/own-output-files@1");
const outputsBag = globalThis as typeof globalThis & Record<symbol, Set<string> | undefined>;
const ownOutputs: Set<string> = outputsBag[OUTPUTS] ?? new Set();
outputsBag[OUTPUTS] = ownOutputs;

/** Records the output file Atomic is writing through the descriptor `stats` was read from, until `release`. */
export function holdOwnOutputFile(stats: { readonly dev: number | bigint; readonly ino: number | bigint }): () => void {
	const identity = `${stats.dev}:${stats.ino}`;
	ownOutputs.add(identity);
	return () => ownOutputs.delete(identity);
}

/** The identity of the file at `path`, or undefined when nothing is there. */
async function identityOf(path: string): Promise<string | undefined> {
	try {
		const { dev, ino } = await stat(path, { bigint: true });
		return `${dev}:${ino}`;
	} catch {
		return undefined;
	}
}

/**
 * Why a file may not be opened in this process while it has SQLite databases open: it's a file the process holds
 * open, and closing a descriptor of it here could end the locks SQLite holds on it. When it's the file at the path an
 * open database was opened as, or at that path's `-shm`, while that path still reaches a file the process holds, it's
 * the `database` file or its `sidecar`, named by that path: SQLite finds a database's `-wal` and `-shm` by the name it
 * opens, so only that name is offered for SQLite. Otherwise it's `held`. `unknown` means the process can't tell (its
 * descriptors can't be listed, or the file has no inode).
 */
type OpenFileConflict =
	| { readonly kind: "database" | "sidecar"; readonly database: string }
	| { readonly kind: "held" }
	| { readonly kind: "unknown" };

async function openFileConflict(path: string): Promise<OpenFileConflict | undefined> {
	const databases = openDatabasePaths();
	if (databases.length === 0) return undefined;
	let file: Awaited<ReturnType<typeof stat>>;
	try {
		file = await stat(path, { bigint: true });
	} catch {
		return undefined;
	}
	if (!file.isFile()) return undefined;
	if (file.ino === 0n) return { kind: "unknown" };
	const identity = `${file.dev}:${file.ino}`;
	const open = await processOpenFiles();
	if (open === undefined) return { kind: "unknown" };
	if (!open.has(identity) || ownOutputs.has(identity)) return undefined;
	// The names below only word the refusal: the file is refused because the process holds it open.
	for (const database of databases) {
		const databaseFile = await identityOf(database);
		if (databaseFile === undefined || !open.has(databaseFile)) continue;
		if (databaseFile === identity) return { kind: "database", database };
		if ((await identityOf(`${database}-shm`)) === identity) return { kind: "sidecar", database };
	}
	return { kind: "held" };
}

/** `path` quoted for a POSIX shell. */
const shellQuoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;

function refusal(path: string, conflict: OpenFileConflict, use: "read" | "write"): Error {
	const name = basename(path);
	const doing = use === "read" ? "reading" : "writing";
	const damage =
		use === "read"
			? "could end the locks this process holds on it"
			: "could end the locks this process holds on it or corrupt a database's shared memory";
	switch (conflict.kind) {
		case "unknown":
			return new Error(
				`Atomic can't tell whether ${name} is a file of a SQLite database this process has open, and ${doing} it here ${damage}.${use === "read" ? " Read it from another process instead, for example with the bash tool." : ""}`,
			);
		case "held":
			return new Error(
				`${name} is open in this Atomic process while it has SQLite databases open, and ${doing} it here ${damage}.${use === "read" ? " Read it from another process instead, for example with the bash tool." : ""}`,
			);
		default: {
			const command = `sqlite3 ${use === "read" ? "-readonly " : ""}${shellQuoted(conflict.database)}`;
			return new Error(
				`${name} is ${conflict.kind === "database" ? "the file" : "the -shm file"} of the SQLite database ${conflict.database} that this Atomic process has open, and ${doing} it here would end the process's locks on that database. ${use === "read" ? "Query" : "Change"} the database from another process instead, for example with \`${command}\` in bash.`,
			);
		}
	}
}

/**
 * Refuses to open a file in this process, to read or write it or through a selector, while the process has SQLite
 * databases open and holds that file open: the database files and their `-shm`, under any name, are among the files it
 * holds. Closing this process's own descriptor of one ends every lock the process holds on it while SQLite still
 * counts them as held, so another process could write in the middle of this one's transaction or reset the shared
 * memory its connections use, and a write to the `-shm` corrupts what they map. Atomic's own output files are exempt.
 */
export async function refuseOpenDatabaseFile(path: string, use: "read" | "write"): Promise<void> {
	const conflict = await openFileConflict(path);
	if (conflict !== undefined) throw refusal(path, conflict, use);
}
