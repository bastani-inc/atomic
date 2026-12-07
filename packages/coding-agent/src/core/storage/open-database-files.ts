import { type BigIntStats, fstat } from "node:fs";
import { readdir } from "node:fs/promises";

/** The database files this process's SQLite connections hold open, as they opened them, with how many hold each. */
interface Registry {
	readonly databases: Map<string, number>;
}

const REGISTRY = Symbol.for("atomic-storage/open-database-files@4");
const registryBag = globalThis as typeof globalThis & Record<symbol, Registry | undefined>;
const registry: Registry = registryBag[REGISTRY] ?? { databases: new Map() };
registryBag[REGISTRY] = registry;

/**
 * Records that a connection of this process holds the database file at `path` open, until `release`. SQLite locks a
 * database with POSIX record locks, on the file and on its `-shm`, and closing any descriptor of either in this process
 * ends every such lock the process holds on it while SQLite still counts them as held, so code that reads or writes
 * files in this process leaves the files the process holds open to SQLite while one is recorded. The registry is shared
 * across module copies, as the file gate's is. On Windows, locks belong to the handle that took them, so nothing is
 * recorded.
 */
export function holdOpenDatabaseFile(path: string): { release(): void } {
	if (process.platform === "win32") return { release: () => {} };
	registry.databases.set(path, (registry.databases.get(path) ?? 0) + 1);
	let released = false;
	return {
		release: () => {
			if (released) return;
			released = true;
			const count = (registry.databases.get(path) ?? 1) - 1;
			if (count > 0) registry.databases.set(path, count);
			else registry.databases.delete(path);
		},
	};
}

/** The paths this process's SQLite connections opened the database files they hold open as. */
export function openDatabasePaths(): readonly string[] {
	return [...registry.databases.keys()];
}

/** `fstat` of descriptor `fd`, which reads its open file and opens nothing. */
function fstatOf(fd: number): Promise<BigIntStats> {
	return new Promise((resolve, reject) => {
		fstat(fd, { bigint: true }, (error, stats) => (error === null ? resolve(stats) : reject(error)));
	});
}

/**
 * The files this process holds open, as `device:inode` in decimal, each read with `fstat` on one of the descriptors
 * `/proc/self/fd` (Linux) or `/dev/fd` (elsewhere) lists, which opens nothing. The files SQLite holds are among them
 * under whatever name, since SQLite keeps its descriptors of them open while the connection is. Undefined when the
 * descriptors can't be listed, one of them can't be read for a reason other than its closing, or one is a file with no
 * inode, which no identity can name.
 */
export async function processOpenFiles(): Promise<ReadonlySet<string> | undefined> {
	const directory = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
	let descriptors: string[];
	try {
		descriptors = await readdir(directory);
	} catch {
		return undefined;
	}
	const files = await Promise.all(
		descriptors
			.filter((descriptor) => /^\d+$/.test(descriptor))
			.map((descriptor) =>
				// `fstat` on the descriptor's number reads its open file on every platform; a `stat` of `/dev/fd/N` did not
				// report the store's files on macOS. A descriptor closed since the listing holds no file; any other failure
				// leaves the list incomplete.
				fstatOf(Number(descriptor)).catch((error: NodeJS.ErrnoException) =>
					error.code === "EBADF" ? null : undefined,
				),
			),
	);
	const open = new Set<string>();
	for (const file of files) {
		if (file === null) continue;
		if (file === undefined) return undefined;
		if (file.ino === 0n) {
			if (file.isFile()) return undefined;
			continue;
		}
		open.add(`${file.dev}:${file.ino}`);
	}
	return open;
}
