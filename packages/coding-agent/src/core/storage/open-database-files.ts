import { stat } from "node:fs/promises";
import { resolvePhysicalPathAsync } from "../../utils/physical-path.js";

/**
 * One connection's hold on its database file, with the identities of the files that carry its locks, read while it
 * holds them: a rename or replacement of their paths changes neither the files SQLite holds open nor what is recorded.
 */
interface Hold {
	readonly path: string;
	/** The database file's identity, read as the connection opened it. */
	readonly database: Promise<string | undefined>;
	/**
	 * The identity of its `-shm`, which SQLite names after the database's opened path. Read once that file exists while
	 * the hold lasts, then kept.
	 */
	sidecar: string | undefined;
}

/** The holds of this process's SQLite connections on their database files. */
interface Registry {
	readonly holds: Set<Hold>;
}

const REGISTRY = Symbol.for("atomic-storage/open-database-files@2");
const registryBag = globalThis as typeof globalThis & Record<symbol, Registry | undefined>;
const registry: Registry = registryBag[REGISTRY] ?? { holds: new Set() };
registryBag[REGISTRY] = registry;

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

/** The identity of a hold's `-shm`, read the first time the file exists and kept for the hold's lifetime. */
async function sidecarOf(hold: Hold): Promise<string | undefined> {
	hold.sidecar ??= await identityOf(`${hold.path}-shm`);
	return hold.sidecar;
}

/**
 * Records that a connection of this process holds the database file at `path` open, until `release`. SQLite locks a
 * database with POSIX record locks, on the file and on its `-shm`, and closing any descriptor of either in this process
 * ends every such lock the process holds on it while SQLite still counts them as held, so code that reads or writes
 * files in this process leaves these two to SQLite. The registry is shared across module copies, as the file gate's
 * is. On Windows, locks belong to the handle that took them, so nothing is recorded.
 */
export function holdOpenDatabaseFile(path: string): { release(): void } {
	if (process.platform === "win32") return { release: () => {} };
	const hold: Hold = { path, database: identityOf(path), sidecar: undefined };
	registry.holds.add(hold);
	void sidecarOf(hold);
	return { release: () => registry.holds.delete(hold) };
}

/** A file that carries an open database's locks: the database file itself, or its `-shm` (a `sidecar`). */
export interface LockedFile {
	readonly database: string;
	readonly sidecar: boolean;
}

/** The identities of the files that carry the open databases' locks, each with the database it belongs to. */
async function lockCarriers(): Promise<{ readonly identity: string; readonly locked: LockedFile }[]> {
	const carriers: { readonly identity: string; readonly locked: LockedFile }[] = [];
	for (const hold of registry.holds) {
		const database = await hold.database;
		if (database !== undefined)
			carriers.push({ identity: database, locked: { database: hold.path, sidecar: false } });
		const sidecar = await sidecarOf(hold);
		if (sidecar !== undefined) carriers.push({ identity: sidecar, locked: { database: hold.path, sidecar: true } });
	}
	return carriers;
}

/**
 * What `path` is to the databases this process has open, compared by identity, so any spelling, link or hard link
 * counts: the file of one of them, its `-shm`, or undefined for any other file. Nothing is opened.
 */
export async function lockedFileOf(path: string): Promise<LockedFile | undefined> {
	if (registry.holds.size === 0) return undefined;
	const identity = await identityOf(path);
	if (identity === undefined) return undefined;
	return (await lockCarriers()).find((carrier) => carrier.identity === identity)?.locked;
}

/**
 * The files that carry the open databases' locks, as `device:inode` in decimal, for code that walks folders in this
 * process and leaves them unopened whatever names them; undefined when one is on a file system that reports no inode,
 * which only keeping such a walk out of this process can protect.
 */
export async function lockedFileIdentities(): Promise<string[] | undefined> {
	const identities = (await lockCarriers()).map((carrier) => carrier.identity);
	return identities.some((identity) => identity.startsWith("path:")) ? undefined : identities;
}
