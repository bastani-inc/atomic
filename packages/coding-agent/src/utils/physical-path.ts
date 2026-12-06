import { lstatSync, readlinkSync, realpathSync, type Stats } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { constants } from "node:os";
import { basename, dirname, join, parse, resolve, sep } from "node:path";

/** Matches the Linux limit on symbolic links followed while resolving one path. */
const MAX_SYMLINK_HOPS = 40;

function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/** Path components; empty, `.` and `..` ones are kept, since `join` applies them to an already resolved directory. */
function components(path: string): string[] {
	return path.split(sep === "\\" ? /[\\/]/ : "/");
}

/** `path`'s own entry, or undefined when it or one of its parents is missing. */
function lstatEntry(path: string): Stats | undefined {
	try {
		return lstatSync(path);
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

async function lstatEntryAsync(path: string): Promise<Stats | undefined> {
	try {
		return await lstat(path);
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

/** Whether `path` is a symbolic link, or undefined when it or one of its parents is missing. */
function lstatIsLink(path: string): boolean | undefined {
	return lstatEntry(path)?.isSymbolicLink();
}

async function lstatIsLinkAsync(path: string): Promise<boolean | undefined> {
	return (await lstatEntryAsync(path))?.isSymbolicLink();
}

/**
 * Whether `realpath` is kept off an existing entry, which then keeps its own name under its folder's real path. Bun's
 * `realpath` opens what it resolves, and closing that descriptor ends every POSIX lock the process holds on the file,
 * such as SQLite's on a store this process has open. A folder holds no such locks, and Windows locks belong to the
 * handle that took them, so both are resolved as `realpath` spells them.
 */
function keepsOwnName(entry: Stats): boolean {
	return process.platform !== "win32" && !entry.isDirectory();
}

/**
 * `path` with every symbolic link on it resolved the way the kernel would, dangling ones included: where a read or
 * write through `path` would land. The walk goes one component at a time with `lstat`, follows each link it meets by
 * walking that link's target the same way, and applies `..` only to the directory already resolved before it, so a
 * target such as `dir-link/../file` climbs out of the link's real directory. Components that do not exist keep their
 * spelling; the existing part, which then holds no links, is spelled as `realpath` spells it, except that a file at its
 * end keeps its own name (see `keepsOwnName`). More than `MAX_SYMLINK_HOPS` links fail with `ELOOP`; any error other
 * than a missing component is rethrown.
 */
export function resolvePhysicalPath(path: string): string {
	const absolute = resolve(path);
	let resolved = parse(absolute).root;
	const pending = components(absolute.slice(resolved.length));
	let hops = 0;
	while (pending.length > 0) {
		const next = join(resolved, pending.shift() as string);
		if (lstatIsLink(next) !== true) {
			resolved = next;
			continue;
		}
		if (++hops > MAX_SYMLINK_HOPS)
			throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, lstat '${absolute}'`), {
				code: "ELOOP",
				errno: -constants.errno.ELOOP,
				syscall: "lstat",
				path: absolute,
			});
		const target = readlinkSync(next);
		const targetRoot = parse(target).root;
		if (targetRoot !== "") resolved = resolve(targetRoot);
		pending.unshift(...components(target.slice(targetRoot.length)));
	}
	return normalizeExisting(resolved);
}

/** `path`, whose existing part holds no links, with that part spelled as `realpath` spells it (see `keepsOwnName`). */
function normalizeExisting(path: string): string {
	const missing: string[] = [];
	let existing = path;
	let entry = lstatEntry(existing);
	while (entry === undefined) {
		missing.unshift(basename(existing));
		existing = dirname(existing);
		entry = lstatEntry(existing);
	}
	const real = keepsOwnName(entry)
		? join(realpathSync.native(dirname(existing)), basename(existing))
		: realpathSync.native(existing);
	return join(real, ...missing);
}

export async function resolvePhysicalPathAsync(path: string): Promise<string> {
	const absolute = resolve(path);
	let resolved = parse(absolute).root;
	const pending = components(absolute.slice(resolved.length));
	let hops = 0;
	while (pending.length > 0) {
		const next = join(resolved, pending.shift() as string);
		if ((await lstatIsLinkAsync(next)) !== true) {
			resolved = next;
			continue;
		}
		if (++hops > MAX_SYMLINK_HOPS)
			throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, lstat '${absolute}'`), {
				code: "ELOOP",
				errno: -constants.errno.ELOOP,
				syscall: "lstat",
				path: absolute,
			});
		const target = await readlink(next);
		const targetRoot = parse(target).root;
		if (targetRoot !== "") resolved = resolve(targetRoot);
		pending.unshift(...components(target.slice(targetRoot.length)));
	}
	return normalizeExistingAsync(resolved);
}

async function normalizeExistingAsync(path: string): Promise<string> {
	const missing: string[] = [];
	let existing = path;
	let entry = await lstatEntryAsync(existing);
	while (entry === undefined) {
		missing.unshift(basename(existing));
		existing = dirname(existing);
		entry = await lstatEntryAsync(existing);
	}
	const real = keepsOwnName(entry)
		? join(await realpath(dirname(existing)), basename(existing))
		: await realpath(existing);
	return join(real, ...missing);
}
