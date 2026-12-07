import type { Stats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ENV_AGENT_DIR, ENV_SESSION_DIR, getAgentDir, getEnvValue, getUserConfigDirs } from "../config.js";

/** The operating system errors that mean Atomic may not write where it keeps its state. */
const REFUSALS: Readonly<Record<string, string>> = {
	EACCES: "permission denied",
	EPERM: "operation not permitted",
	EROFS: "read-only file system",
};

/**
 * The same refusals as a native module reports them: an `(os error N)` message with no errno code or path. The numbers
 * are the ones the SQLite store's own open lock treats as permission errors.
 */
const NATIVE_REFUSALS: Readonly<Record<string, string>> =
	process.platform === "win32"
		? { 5: "EACCES", 19: "EROFS", 65: "EACCES" }
		: { 1: "EPERM", 13: "EACCES", 30: "EROFS" };

/** The calls that change a file or folder that already exists; any other refused call opens or reads one. */
const WRITES = new Set([
	"write",
	"rename",
	"unlink",
	"rmdir",
	"copyfile",
	"link",
	"symlink",
	"chmod",
	"chown",
	"utime",
]);

/** Cause chains are short; the bound only guards against a cycle. */
const MAX_CAUSE_DEPTH = 8;

interface Refusal {
	readonly code: string;
	readonly path: string;
	readonly syscall: string | undefined;
}

/**
 * The first refusal of a file or folder in `error`'s cause chain: an OS error that names its path, or a native
 * module's OS error under a storage error that names its file (the `location` the session store reports). The native
 * error is read only from a cause below that storage error, whose own message spells out the file name.
 */
function refusalOf(error: unknown): Refusal | undefined {
	let location: string | undefined;
	let current = error;
	for (let depth = 0; current instanceof Error && depth < MAX_CAUSE_DEPTH; depth++) {
		const { code, path, syscall } = current as NodeJS.ErrnoException;
		if (typeof code === "string" && Object.hasOwn(REFUSALS, code) && typeof path === "string") {
			return { code, path, syscall: typeof syscall === "string" ? syscall : undefined };
		}
		if (location !== undefined) {
			// The OS error ends the native message; a file name that happens to contain one isn't it.
			const number = /\(os error (\d+)\)$/.exec(current.message.replaceAll(location, "").trimEnd())?.[1];
			if (number !== undefined && Object.hasOwn(NATIVE_REFUSALS, number)) {
				return { code: NATIVE_REFUSALS[number], path: location, syscall: undefined };
			}
		}
		const where = (current as { location?: unknown }).location;
		if (location === undefined && typeof where === "string" && isAbsolute(where)) location = where;
		current = current.cause;
	}
	return undefined;
}

const HOME_VARIABLE = process.platform === "win32" ? "USERPROFILE" : "HOME";

/** One folder Atomic keeps its state in, and the variable that chose it. */
interface StateRoot {
	readonly path: string;
	readonly chosenBy: string;
}

/** Atomic's state folders: the session and agent folders when variables set them, and `~/.atomic` (and `~/.pi`). */
function stateRoots(): StateRoot[] {
	const sessionDir = getEnvValue(ENV_SESSION_DIR);
	return [
		...(sessionDir ? [{ path: sessionDir, chosenBy: ENV_SESSION_DIR }] : []),
		...(getEnvValue(ENV_AGENT_DIR) ? [{ path: getAgentDir(), chosenBy: ENV_AGENT_DIR }] : []),
		...getUserConfigDirs().map((path) => ({ path, chosenBy: HOME_VARIABLE })),
	].map((root) => ({ ...root, path: resolve(root.path) }));
}

/** Whether `path` is `root` or inside it (`path.relative` compares without letter case on Windows). */
function within(root: string, path: string): boolean {
	const rest = relative(root, path);
	return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

/**
 * `path` itself when it exists, else the nearest folder above it that does, with what `stat` says of it. A link whose
 * target can't be reached is where the refusal is, with nothing known of what it leads to.
 */
async function refusingEntry(path: string): Promise<{ readonly path: string; readonly stats: Stats | undefined }> {
	let current = path;
	for (;;) {
		try {
			return { path: current, stats: await stat(current) };
		} catch {
			if ((await isLink(current)) === true) return { path: current, stats: undefined };
			const parent = dirname(current);
			if (parent === current) return { path: current, stats: undefined };
			current = parent;
		}
	}
}

/** Where `path` really is, with every link on the way followed, or undefined when that can't be found. */
async function realLocation(path: string): Promise<string | undefined> {
	try {
		return await realpath(path);
	} catch {
		return undefined;
	}
}

/** Whether `path` is itself a link, or undefined when there's nothing there. */
async function isLink(path: string): Promise<boolean | undefined> {
	try {
		return (await lstat(path)).isSymbolicLink();
	} catch {
		return undefined;
	}
}

/**
 * Where a state folder really is, when commands may change what is in it: it exists and isn't itself a link, so its
 * real location is a folder of that name in the real location of the folder above it.
 */
async function realStateFolder(root: StateRoot): Promise<string | undefined> {
	if ((await isLink(root.path)) !== false) return undefined;
	const real = await realLocation(root.path);
	const parent = await realLocation(dirname(root.path));
	// `path.relative` compares without letter case on Windows.
	return real !== undefined && parent !== undefined && relative(join(parent, basename(root.path)), real) === ""
		? real
		: undefined;
}

/** The variables that may have chosen a path in all of `roots`, once each. */
function choosers(roots: readonly StateRoot[]): string[] {
	return [...new Set(roots.map((root) => root.chosenBy))];
}

/**
 * "set A to …" when one variable chose the folders that hold the path. When folders several variables choose hold it,
 * the path alone doesn't say which chose it, so none is named as the one to change.
 */
function moveAdvice(roots: readonly StateRoot[], where: string): string {
	const names = choosers(roots);
	return names.length === 1
		? `set ${names[0]} to ${where}`
		: `set ${names.join(" or ")}, whichever chose this path, to ${where}; it is inside a folder each of them chooses`;
}

function posixQuote(text: string): string {
	return `'${text.replaceAll("'", "'\\''")}'`;
}

/** PowerShell's literal quoting: nothing in single quotes is expanded, and a quote is written twice. */
function powerShellQuote(text: string): string {
	return `'${text.replaceAll("'", "''")}'`;
}

/** A command that lets the account running Atomic write in `entry` itself, a file or folder it may already change. */
function grantCommand(entry: string, stats: Stats | undefined): string {
	const folder = stats?.isDirectory() ?? true;
	if (process.platform === "win32") {
		const grant = `${userInfo().username}:${folder ? "(OI)(CI)M" : "M"}`;
		return `run in PowerShell: icacls ${powerShellQuote(entry)} /grant ${powerShellQuote(grant)}`;
	}
	return `run: chmod u+rw${folder ? "x" : ""} ${posixQuote(entry)}`;
}

/**
 * What a startup prints when the operating system refused a file or folder inside Atomic's state folders (such as an
 * unwritable `~/.atomic`), or undefined for any other failure, including a refusal elsewhere: what Atomic couldn't do,
 * why, and how to fix it.
 *
 * A command is offered only for where the refusal really is, every link followed, and only through a state folder that
 * isn't itself a link: an entry the account owns inside it, or the account's own folder a missing state folder would
 * be made in. Taking back what another account owns, often root after Atomic ran as root with your HOME kept, is
 * offered only for `~/.atomic` itself, in a home folder the account owns. A path no command may change gets who to ask.
 */
export async function stateFolderRefusalMessage(error: unknown): Promise<string | undefined> {
	const refusal = refusalOf(error);
	if (!refusal) return undefined;
	const path = resolve(refusal.path);
	const roots = stateRoots().filter((candidate) => within(candidate.path, path));
	if (roots.length === 0) return undefined;
	const action =
		refusal.syscall === "mkdir" ? "create" : refusal.syscall && WRITES.has(refusal.syscall) ? "write to" : "open";
	const first = `Error: Atomic can't ${action} ${refusal.path}: ${REFUSALS[refusal.code]}`;
	if (refusal.code === "EROFS") {
		return `${first}.\nTo fix it, ${moveAdvice(roots, "a folder on a writable file system")}.`;
	}
	const entry = await refusingEntry(path);
	const real = await realLocation(entry.path);
	const where = entry.path === path ? "" : `, because your account can't write in ${real ?? entry.path}`;
	const yours = process.platform === "win32" || entry.stats?.uid === process.getuid?.();
	return `${first}${where}.\nTo fix it, ${await fixFor(roots, entry, real, yours)}`;
}

async function fixFor(
	roots: readonly StateRoot[],
	entry: { readonly path: string; readonly stats: Stats | undefined },
	real: string | undefined,
	yours: boolean,
): Promise<string> {
	for (const root of roots) {
		const folder = await realStateFolder(root);
		if (real === undefined || folder === undefined || !within(folder, real)) continue;
		if (yours) return grantCommand(real, entry.stats);
		const home = dirname(root.path);
		if (root.chosenBy === HOME_VARIABLE && (await stat(home).catch(() => undefined))?.uid === process.getuid?.()) {
			return `run: sudo chown -R "$(id -un)" ${posixQuote(folder)}`;
		}
	}
	for (const root of roots) {
		// The state folder doesn't exist yet and the account's own folder above it refuses it: change only that folder.
		const missing = (await isLink(root.path)) === undefined;
		const parent = await realLocation(dirname(root.path));
		const own = process.platform !== "win32" && yours && missing;
		if (own && parent !== undefined && real === parent && entry.path === dirname(root.path)) {
			return grantCommand(parent, entry.stats);
		}
	}
	const named = choosers(roots).filter((name) => name !== HOME_VARIABLE);
	const instead =
		named.length === 1 && choosers(roots).length === 1
			? `, or set ${named[0]} to a folder your account can write`
			: "";
	return `ask whoever manages ${real ?? entry.path} to let your account write there${instead}.`;
}
