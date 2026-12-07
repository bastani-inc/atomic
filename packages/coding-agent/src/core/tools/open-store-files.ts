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

/**
 * Why a file may not be opened in this process while it has SQLite databases open: the process holds it open (`held`),
 * and closing a descriptor of it here could end the locks SQLite holds on it, or the process can't tell whether it does
 * (`unknown`: its descriptors can't all be read, or the file has no inode). Nothing says which database's file it is,
 * and the refusal names none: names can be moved, so only the descriptors decide.
 */
type OpenFileConflict = "held" | "unknown";

async function openFileConflict(path: string): Promise<OpenFileConflict | undefined> {
	if (openDatabasePaths().length === 0) return undefined;
	let file: Awaited<ReturnType<typeof stat>>;
	try {
		file = await stat(path, { bigint: true });
	} catch {
		return undefined;
	}
	if (!file.isFile()) return undefined;
	if (file.ino === 0n) return "unknown";
	const identity = `${file.dev}:${file.ino}`;
	const open = await processOpenFiles();
	if (open === undefined) return "unknown";
	return open.has(identity) && !ownOutputs.has(identity) ? "held" : undefined;
}

function refusal(path: string, conflict: OpenFileConflict, use: "read" | "write"): Error {
	const name = basename(path);
	const why =
		conflict === "held"
			? `${name} is open in this Atomic process while it has a SQLite database open`
			: `Atomic can't tell whether ${name} is open in this process while it has a SQLite database open`;
	return new Error(
		use === "read"
			? `${why}, and reading it here could end the locks the process holds on it. Read it from another process instead, for example with \`sqlite3 -readonly\` on the database (\`atomic storage status\` shows where Atomic's session store is) or \`cat\` through the bash tool, or read Atomic's own sessions through \`history://sessions\`.`
			: `${why}, and writing it here could end the locks the process holds on it or corrupt a database's shared memory.`,
	);
}

/**
 * Refuses to open a file in this process, to read or write it or through a selector, while the process has SQLite
 * databases open and holds that file open: the database files and their `-shm`, under any name, are among the files it
 * holds. Closing this process's own descriptor of one ends every lock the process holds on it while SQLite still
 * counts them as held, so another process could write in the middle of this one's transaction or reset the shared
 * memory its connections use, and a write to the `-shm` corrupts what they map. Atomic's own output files are exempt.
 * This checks a snapshot of the process's descriptors and the file `path` resolves to at the time of the check; nothing
 * holds them fixed until the caller opens the path, so a change to the path, a link or folder on its way, or the
 * process's open files in between isn't covered.
 */
export async function refuseOpenDatabaseFile(path: string, use: "read" | "write"): Promise<void> {
	const conflict = await openFileConflict(path);
	if (conflict !== undefined) throw refusal(path, conflict, use);
}
