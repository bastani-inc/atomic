import { readdir, stat } from "node:fs/promises";
import { resolvePhysicalPathAsync } from "../../utils/physical-path.ts";

/**
 * One connection's hold on its database file, with the identities of the two files that carry its locks: the database
 * file, which SQLite opens with the connection, and its `-shm`, which SQLite opens at the connection's first read in
 * WAL mode. Each is looked up by its path, and kept only once this process holds the file found there open, so a file
 * put at the path in its place is never taken for it. Once kept, it stays for the hold's lifetime, so a later rename
 * or replacement of the path changes nothing.
 */
interface Hold {
	readonly path: string;
	database?: string;
	sidecar?: string;
	/** The lookup of the identities still unknown, while one runs. */
	binding?: Promise<void>;
}

/** The holds of this process's SQLite connections on their database files. */
interface Registry {
	readonly holds: Set<Hold>;
}

const REGISTRY = Symbol.for("atomic-storage/open-database-files@3");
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

/**
 * The identities of the files this process holds open, from its descriptors, each read with `stat`, which opens
 * nothing; undefined where the process's descriptors can't be listed.
 */
async function heldFiles(): Promise<ReadonlySet<string> | undefined> {
	const directory = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
	let descriptors: string[];
	try {
		descriptors = await readdir(directory);
	} catch {
		return undefined;
	}
	const files = await Promise.all(descriptors.map((descriptor) => deviceAndInode(`${directory}/${descriptor}`)));
	return new Set(files.flatMap((file) => (file === undefined ? [] : [`${file.dev}:${file.ino}`])));
}

/**
 * The identity of the file at `path` when this process holds it open, so it can be a file a connection holds; a file
 * with no inode, or any file where the descriptors can't be listed, is taken as found.
 */
async function heldIdentityOf(path: string, held: ReadonlySet<string> | undefined): Promise<string | undefined> {
	const identity = await identityOf(path);
	if (identity === undefined || held === undefined || identity.startsWith("path:")) return identity;
	return held.has(identity) ? identity : undefined;
}

/** Looks up the identities of a hold's files that are still unknown. */
function bind(hold: Hold): Promise<void> {
	if (hold.database !== undefined && hold.sidecar !== undefined) return Promise.resolve();
	hold.binding ??= (async () => {
		const held = await heldFiles();
		hold.database ??= await heldIdentityOf(hold.path, held);
		hold.sidecar ??= await heldIdentityOf(`${hold.path}-shm`, held);
	})().finally(() => {
		hold.binding = undefined;
	});
	return hold.binding;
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
	const hold: Hold = { path };
	registry.holds.add(hold);
	void bind(hold);
	return { release: () => registry.holds.delete(hold) };
}

/**
 * What a file is to the databases this process has open: the `database` file of one of them or its `-shm`
 * (`sidecar`), under any name, with the path the database was opened as and, in `at`, that path again when it still
 * reaches that database's file; or an `unidentified` file this process holds open while it can't tell the files of
 * the database opened as `opened`, which may be one of them.
 */
export type LockedFile =
	| { readonly kind: "database" | "sidecar"; readonly opened: string; readonly at: string | undefined }
	| { readonly kind: "unidentified"; readonly opened: string };

/** The open databases' holds, each once the identities of its files have been looked up again where unknown. */
async function boundHolds(): Promise<Hold[]> {
	const holds = [...registry.holds];
	await Promise.all(holds.map(bind));
	return holds;
}

/** The identities of a hold's two files, or undefined while one of them is unknown. */
const identitiesOf = (hold: Hold): [string, string] | undefined =>
	hold.database === undefined || hold.sidecar === undefined ? undefined : [hold.database, hold.sidecar];

/**
 * What `path` is to the databases this process has open, compared by identity, so any spelling, link or hard link
 * counts; undefined for a file that can't be one of their files. Nothing is opened.
 */
export async function lockedFileOf(path: string): Promise<LockedFile | undefined> {
	if (registry.holds.size === 0) return undefined;
	const identity = await identityOf(path);
	if (identity === undefined) return undefined;
	const holds = await boundHolds();
	for (const hold of holds) {
		const kind = hold.database === identity ? "database" : hold.sidecar === identity ? "sidecar" : undefined;
		if (kind === undefined) continue;
		const at = (await identityOf(hold.path)) === hold.database ? hold.path : undefined;
		return { kind, opened: hold.path, at };
	}
	const unknown = holds.find((hold) => identitiesOf(hold) === undefined);
	if (unknown === undefined) return undefined;
	const held = await heldFiles();
	return held === undefined || held.has(identity) ? { kind: "unidentified", opened: unknown.path } : undefined;
}

/**
 * The files that carry the open databases' locks, as `device:inode` in decimal, for code that walks folders in this
 * process and leaves them unopened whatever names them; undefined while one of them is unknown, or is on a file system
 * that reports no inode, which only keeping such a walk out of this process can protect.
 */
export async function lockedFileIdentities(): Promise<string[] | undefined> {
	const identities: string[] = [];
	for (const hold of await boundHolds()) {
		const files = identitiesOf(hold);
		if (files === undefined || files.some((identity) => identity.startsWith("path:"))) return undefined;
		identities.push(...files);
	}
	return identities;
}
