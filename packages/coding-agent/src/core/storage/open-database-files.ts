import { stat } from "node:fs/promises";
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

/** A file that carries an open database's locks: the database file itself, or its `-shm` (a `sidecar`). */
export interface LockedFile {
	readonly database: string;
	readonly sidecar: boolean;
}

/** A file's device and inode, as `stat` reports them, or undefined when it's missing or has no inode. */
async function deviceAndInode(path: string): Promise<{ readonly dev: bigint; readonly ino: bigint } | undefined> {
	try {
		const { dev, ino } = await stat(path, { bigint: true });
		return ino === 0n ? undefined : { dev, ino };
	} catch {
		return undefined;
	}
}

/** A file's identity: its device and inode, or its physical path where the file system reports no inode. */
async function identityOf(path: string): Promise<string | undefined> {
	const file = await deviceAndInode(path);
	if (file !== undefined) return `${file.dev}:${file.ino}`;
	try {
		await stat(path);
		return `path:${await resolvePhysicalPathAsync(path)}`;
	} catch {
		return undefined;
	}
}

/** The files that carry the open databases' locks now, each with the database it belongs to. */
function lockCarriers(): { readonly path: string; readonly locked: LockedFile }[] {
	return [...registry.databases.keys()].flatMap((database) => [
		{ path: database, locked: { database, sidecar: false } },
		{ path: `${database}-shm`, locked: { database, sidecar: true } },
	]);
}

/**
 * What `path` is to the databases this process has open, compared by identity, so any spelling, link or hard link
 * counts: the file of one of them, its `-shm`, or undefined for any other file. Nothing is opened.
 */
export async function lockedFileOf(path: string): Promise<LockedFile | undefined> {
	if (registry.databases.size === 0) return undefined;
	const identity = await identityOf(path);
	if (identity === undefined) return undefined;
	for (const carrier of lockCarriers()) if ((await identityOf(carrier.path)) === identity) return carrier.locked;
	return undefined;
}

/**
 * The files that carry the open databases' locks, as `device:inode` in decimal, for code that walks folders in this
 * process and leaves them unopened whatever names them; undefined when one exists on a file system that reports no
 * inode, which only keeping such a walk out of this process can protect.
 */
export async function lockedFileIdentities(): Promise<string[] | undefined> {
	const identities: string[] = [];
	for (const carrier of lockCarriers()) {
		const file = await deviceAndInode(carrier.path);
		if (file !== undefined) identities.push(`${file.dev}:${file.ino}`);
		else if ((await identityOf(carrier.path)) !== undefined) return undefined;
	}
	return identities;
}
