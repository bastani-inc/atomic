import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

/** Symbolic links followed before the resolution fails with ELOOP, as Linux limits one path lookup. */
const MAX_LINKS = 40;

/**
 * The real path of a SQLite database file, found without opening the file.
 *
 * SQLite locks a database file with POSIX advisory locks, and closing any descriptor of a file ends every such lock
 * the process holds on it. Bun's `realpath` opens the path it resolves and closes it again; on macOS that close ends
 * the locks of every connection this process has to the file, while SQLite still counts them as held. Another process
 * can then write in the middle of this one's transaction, delete its journal (a new store's first open then fails with
 * `disk I/O error`), or take the store for itself while this process still uses it. So `realpath` only ever resolves
 * folders, and a symbolic link at the file's own name is followed by reading the link.
 *
 * The path is followed as the system follows it: one name at a time, a link's target from the folder the link is in,
 * and `..` only once the names before it are resolved, so `link/..` is the folder above the link's target. On macOS
 * the file's name is the one its folder lists, as `realpath` gives it, so two spellings of one file on a volume that
 * ignores case resolve to one path. A missing file fails with ENOENT, as `realpath` fails. Windows locks belong to the
 * handle that took them, so there `realpath` resolves the file as before.
 */
export async function databaseRealPath(path: string): Promise<string> {
	if (process.platform === "win32") return realpath(path);
	let base = process.cwd();
	let names = path.split(sep);
	for (let links = 0; ; links++) {
		// An absolute path, or link target, starts at the root; a relative one where it was found.
		if (names[0] === "") base = sep;
		const name = lastName(names);
		if (name === undefined) return folderOf(base, names);
		const directory = await folderOf(base, names.slice(0, names.lastIndexOf(name)));
		let target: string;
		try {
			target = await readlink(join(directory, name));
		} catch (error) {
			if (!isNotLink(error)) throw error;
			return join(directory, await listedName(directory, name));
		}
		if (links === MAX_LINKS) throw tooManyLinks(path);
		base = directory;
		names = target.split(sep);
	}
}

/** `databaseRealPath` for a synchronous caller. */
export function databaseRealPathSync(path: string): string {
	if (process.platform === "win32") return realpathSync(path);
	let base = process.cwd();
	let names = path.split(sep);
	for (let links = 0; ; links++) {
		if (names[0] === "") base = sep;
		const name = lastName(names);
		if (name === undefined) return folderOfSync(base, names);
		const directory = folderOfSync(base, names.slice(0, names.lastIndexOf(name)));
		let target: string;
		try {
			target = readlinkSync(join(directory, name));
		} catch (error) {
			if (!isNotLink(error)) throw error;
			return join(directory, listedNameSync(directory, name));
		}
		if (links === MAX_LINKS) throw tooManyLinks(path);
		base = directory;
		names = target.split(sep);
	}
}

/**
 * The last name of a path split at `sep`, when it names a file: undefined when the path ends in `.` or `..`, which name
 * folders. Empty names, from a leading, doubled or trailing `/`, are skipped.
 */
function lastName(names: readonly string[]): string | undefined {
	for (let index = names.length - 1; index >= 0; index--) {
		const name = names[index] as string;
		if (name === "") continue;
		return name === "." || name === ".." ? undefined : name;
	}
	return undefined;
}

/**
 * The real path of the folder `names` lead to from the real folder `base`. Each run of names without `.` or `..` is
 * resolved by one `realpath` (of a folder, whose descriptor's close leaves a file's locks alone), and `..` then steps up
 * from the real folder: `realpath` itself would drop `link/..` before following `link`, as Node and Bun do.
 */
async function folderOf(base: string, names: readonly string[]): Promise<string> {
	let folder = base;
	let run: string[] = [];
	for (const name of names) {
		if (name === "" || name === ".") continue;
		if (name !== "..") {
			run.push(name);
			continue;
		}
		if (run.length > 0) folder = await realpath(join(folder, ...run));
		run = [];
		folder = dirname(folder);
	}
	return run.length > 0 ? realpath(join(folder, ...run)) : realpath(folder);
}

function folderOfSync(base: string, names: readonly string[]): string {
	let folder = base;
	let run: string[] = [];
	for (const name of names) {
		if (name === "" || name === ".") continue;
		if (name !== "..") {
			run.push(name);
			continue;
		}
		if (run.length > 0) folder = realpathSync(join(folder, ...run));
		run = [];
		folder = dirname(folder);
	}
	return run.length > 0 ? realpathSync(join(folder, ...run)) : realpathSync(folder);
}

/** `readlink` of an existing file that is not a symbolic link fails with EINVAL. */
function isNotLink(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "EINVAL";
}

/**
 * The name `directory` lists for the file `name` names in it. A macOS volume ignores case and Unicode normalization by
 * default, so `name` may spell the file differently from the listing; the listed spelling of the same file is used
 * then. Elsewhere, and when the listing cannot be read or holds no other spelling of the file, `name` is kept.
 */
async function listedName(directory: string, name: string): Promise<string> {
	if (process.platform !== "darwin") return name;
	let entries: string[];
	try {
		entries = await readdir(directory);
	} catch {
		return name;
	}
	const spelled = otherSpelling(entries, name);
	if (spelled === undefined) return name;
	const [given, listed] = await Promise.all([
		lstat(join(directory, name), { bigint: true }),
		lstat(join(directory, spelled), { bigint: true }).catch(() => undefined),
	]);
	return listed !== undefined && listed.dev === given.dev && listed.ino === given.ino ? spelled : name;
}

function listedNameSync(directory: string, name: string): string {
	if (process.platform !== "darwin") return name;
	let entries: string[];
	try {
		entries = readdirSync(directory);
	} catch {
		return name;
	}
	const spelled = otherSpelling(entries, name);
	if (spelled === undefined) return name;
	const given = lstatSync(join(directory, name), { bigint: true });
	const listed = lstatSync(join(directory, spelled), { bigint: true, throwIfNoEntry: false });
	return listed !== undefined && listed.dev === given.dev && listed.ino === given.ino ? spelled : name;
}

/** The one entry spelling `name` another way, when `name` itself is not listed. */
function otherSpelling(entries: readonly string[], name: string): string | undefined {
	if (entries.includes(name)) return undefined;
	const folded = fold(name);
	const matches = entries.filter((entry) => fold(entry) === folded);
	return matches.length === 1 ? matches[0] : undefined;
}

function fold(name: string): string {
	return name.normalize("NFD").toLowerCase();
}

function tooManyLinks(path: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`ELOOP: too many symbolic links encountered, realpath '${path}'`), {
		code: "ELOOP",
		errno: -40,
		syscall: "realpath",
		path,
	});
}
