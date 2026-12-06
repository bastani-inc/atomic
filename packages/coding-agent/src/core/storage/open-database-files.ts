import { stat } from "node:fs/promises";
import { isPathInside } from "../../utils/path-inside.js";
import { resolvePhysicalPathAsync } from "../../utils/physical-path.js";

/** The database files this process's SQLite connections hold open, as they opened them, with how many hold each. */
interface Registry {
	readonly databases: Map<string, number>;
}

const REGISTRY = Symbol.for("atomic-storage/open-database-files@1");
const registryBag = globalThis as typeof globalThis & Record<symbol, Registry | undefined>;
const registry: Registry = registryBag[REGISTRY] ?? { databases: new Map() };
registryBag[REGISTRY] = registry;

/**
 * Records that a connection of this process holds the database file at `path` open, until `release`. SQLite locks a
 * database with POSIX record locks, on the file and on its `-shm`, and closing any descriptor of either in this process
 * ends every such lock the process holds on it while SQLite still counts them as held, so code that reads or writes
 * files in this process leaves these two to SQLite. The registry is shared across module copies, as the file gate's
 * is. On Windows, locks belong to the handle that took them, so nothing is recorded.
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

/** A file's device and inode, or its physical path where the file system reports no inode; undefined when missing. */
async function identityOf(path: string): Promise<string | undefined> {
	try {
		const { dev, ino } = await stat(path, { bigint: true });
		return ino !== 0n ? `${dev}:${ino}` : `path:${await resolvePhysicalPathAsync(path)}`;
	} catch {
		return undefined;
	}
}

/**
 * The open database whose locks `path` carries, when it names that database's file or its `-shm`, whatever the
 * spelling or link; undefined for any other file.
 */
export async function openDatabaseOfFile(path: string): Promise<string | undefined> {
	if (registry.databases.size === 0) return undefined;
	const identity = await identityOf(path);
	if (identity === undefined) return undefined;
	for (const database of registry.databases.keys()) {
		for (const file of [database, `${database}-shm`]) if ((await identityOf(file)) === identity) return database;
	}
	return undefined;
}

/** Whether walking `folder`, without following links, reaches an open database's file or its `-shm`. */
export async function folderHoldsOpenDatabase(folder: string): Promise<boolean> {
	if (registry.databases.size === 0) return false;
	const physical = await resolvePhysicalPathAsync(folder);
	for (const database of registry.databases.keys()) {
		if (isPathInside(physical, await resolvePhysicalPathAsync(database))) return true;
	}
	return false;
}
