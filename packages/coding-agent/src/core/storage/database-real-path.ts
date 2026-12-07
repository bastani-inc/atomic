import { lstatSync, readdirSync, readlinkSync, realpathSync, type Stats } from "node:fs";
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, sep } from "node:path";

/** Symbolic links followed before the resolution fails with ELOOP, as Linux limits one path lookup. */
const MAX_LINKS = 40;

/**
 * The real path of a SQLite database file, found without opening the file or anything on the way to it.
 *
 * SQLite locks a database file with POSIX advisory locks, and closing any descriptor of a file ends every such lock
 * the process holds on it. Bun's `realpath` opens the path it resolves and closes it again; on macOS that close ends
 * the locks of every connection this process has to the file, while SQLite still counts them as held. Another process
 * can then write in the middle of this one's transaction, delete its journal (a new store's first open then fails with
 * `disk I/O error`), or take the store for itself while this process still uses it.
 *
 * So the path is followed as the system follows it, with `lstat` and `readlink` only: one name at a time from the
 * root, a symbolic link's target from the folder the link is in, `..` from the real folder reached so far (so
 * `link/..` is the folder above the link's target), and a name that is not a folder ends the path or fails it with
 * ENOTDIR. On macOS each name is spelled as its folder lists it, as `realpath` gives it, so two spellings of one file on
 * a volume that ignores case resolve to one path. A missing name fails with ENOENT, more than 40 links with ELOOP.
 * Windows locks belong to the handle that took them, so there the system's own resolution (`realpath` from
 * `node:fs/promises`, or `realpathSync.native`) resolves the file, for synchronous and asynchronous callers alike: it
 * needs no permission on the folders above the file, which `fs.realpathSync`'s walk reads the attributes of.
 */
export async function databaseRealPath(path: string): Promise<string> {
	if (process.platform === "win32") return realpath(path);
	const steps = resolveSteps(path);
	let next = steps.next();
	while (!next.done) {
		const step = next.value;
		let answer: Answer;
		try {
			answer =
				step.kind === "lstat"
					? await lstat(step.path)
					: step.kind === "readlink"
						? await readlink(step.path)
						: await readdir(step.path);
		} catch (error) {
			next = steps.throw(error);
			continue;
		}
		next = steps.next(answer);
	}
	return next.value;
}

/** `databaseRealPath` for a synchronous caller. */
export function databaseRealPathSync(path: string): string {
	if (process.platform === "win32") return realpathSync.native(path);
	const steps = resolveSteps(path);
	let next = steps.next();
	while (!next.done) {
		const step = next.value;
		let answer: Answer;
		try {
			answer =
				step.kind === "lstat"
					? lstatSync(step.path)
					: step.kind === "readlink"
						? readlinkSync(step.path)
						: readdirSync(step.path);
		} catch (error) {
			next = steps.throw(error);
			continue;
		}
		next = steps.next(answer);
	}
	return next.value;
}

/** One file system call the resolution needs, none of which opens what it names except `readdir`, a folder. */
type Step = { readonly kind: "lstat" | "readlink" | "readdir"; readonly path: string };
type Answer = Stats | string | string[];

function* resolveSteps(path: string): Generator<Step, string, Answer> {
	const names = (isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`).split(sep);
	let folder: string = sep;
	let links = 0;
	while (names.length > 0) {
		const name = names.shift() as string;
		if (name === "" || name === ".") continue;
		if (name === "..") {
			folder = dirname(folder);
			continue;
		}
		const entry = join(folder, name);
		const stats = (yield { kind: "lstat", path: entry }) as Stats;
		if (stats.isSymbolicLink()) {
			if (++links > MAX_LINKS) throw fileSystemError("ELOOP", "too many symbolic links encountered", path);
			const target = (yield { kind: "readlink", path: entry }) as string;
			if (isAbsolute(target)) folder = sep;
			names.unshift(...target.split(sep));
			continue;
		}
		const listed = yield* listedName(folder, name, stats);
		if (stats.isDirectory()) {
			folder = join(folder, listed);
			continue;
		}
		// A file ends the path: anything after it, even `/`, `.` or `..`, asks for a folder that isn't one.
		if (names.length > 0) throw fileSystemError("ENOTDIR", "not a directory", path);
		return join(folder, listed);
	}
	return folder;
}

/**
 * The name `folder` lists for the entry `name` names in it. A macOS volume ignores case and Unicode normalization by
 * default, so `name` may spell the entry differently from the listing; the listed spelling of the same entry is used
 * then. Elsewhere, and when the listing cannot be read or holds no other spelling of the entry, `name` is kept.
 */
function* listedName(folder: string, name: string, stats: Stats): Generator<Step, string, Answer> {
	if (process.platform !== "darwin") return name;
	let entries: string[];
	try {
		entries = (yield { kind: "readdir", path: folder }) as string[];
	} catch {
		return name;
	}
	if (entries.includes(name)) return name;
	const folded = fold(name);
	const matches = entries.filter((entry) => fold(entry) === folded);
	if (matches.length !== 1) return name;
	const spelled = matches[0] as string;
	let listed: Stats;
	try {
		listed = (yield { kind: "lstat", path: join(folder, spelled) }) as Stats;
	} catch {
		return name;
	}
	return listed.dev === stats.dev && listed.ino === stats.ino ? spelled : name;
}

function fold(name: string): string {
	return name.normalize("NFD").toLowerCase();
}

function fileSystemError(code: "ELOOP" | "ENOTDIR", message: string, path: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: ${message}, realpath '${path}'`), { code, syscall: "realpath", path });
}
