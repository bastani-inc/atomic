import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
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
 * module's OS error under a storage error that names its file (the `location` the session store reports).
 */
function refusalOf(error: unknown): Refusal | undefined {
	let location: string | undefined;
	let current = error;
	for (let depth = 0; current instanceof Error && depth < MAX_CAUSE_DEPTH; depth++) {
		const { code, path, syscall } = current as NodeJS.ErrnoException;
		if (typeof code === "string" && Object.hasOwn(REFUSALS, code) && typeof path === "string") {
			return { code, path, syscall: typeof syscall === "string" ? syscall : undefined };
		}
		const where = (current as { location?: unknown }).location;
		if (location === undefined && typeof where === "string" && isAbsolute(where)) location = where;
		const number = /\(os error (\d+)\)/.exec(current.message)?.[1];
		if (location !== undefined && number !== undefined && Object.hasOwn(NATIVE_REFUSALS, number)) {
			return { code: NATIVE_REFUSALS[number], path: location, syscall: undefined };
		}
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

/** Atomic's state folders, the most specific first: the session and agent folders variables set, then `~/.atomic`. */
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

/** `path` itself when it exists, else the nearest folder above it that does, with what `stat` says of it. */
async function refusingEntry(path: string): Promise<{ readonly path: string; readonly stats: Stats | undefined }> {
	let current = path;
	for (;;) {
		try {
			return { path: current, stats: await stat(current) };
		} catch {
			const parent = dirname(current);
			if (parent === current) return { path: current, stats: undefined };
			current = parent;
		}
	}
}

/** Where `path` really is, with every link on the way followed, or `path` itself when that can't be found. */
async function realLocation(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch {
		return path;
	}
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
 * A command is offered only for where the refusal really is, every link followed: an entry inside the state folder, or
 * the account's own folder the state folder would be made in. Taking back what another account owns, often root after
 * Atomic ran as root with your HOME kept, is offered only for `~/.atomic`, the folder Atomic makes itself.
 */
export async function stateFolderRefusalMessage(error: unknown): Promise<string | undefined> {
	const refusal = refusalOf(error);
	if (!refusal) return undefined;
	const path = resolve(refusal.path);
	const root = stateRoots().find((candidate) => within(candidate.path, path));
	if (root === undefined) return undefined;
	const action =
		refusal.syscall === "mkdir" ? "create" : refusal.syscall && WRITES.has(refusal.syscall) ? "write to" : "open";
	const first = `Error: Atomic can't ${action} ${refusal.path}: ${REFUSALS[refusal.code]}`;
	if (refusal.code === "EROFS") {
		return `${first}.\nTo fix it, set ${root.chosenBy} to a folder on a writable file system.`;
	}
	const entry = await refusingEntry(path);
	const real = await realLocation(entry.path);
	const realRoot = await realLocation(root.path);
	const yours = process.platform === "win32" || entry.stats?.uid === process.getuid?.();
	let fix: string;
	if (within(realRoot, real) && yours) {
		fix = grantCommand(real, entry.stats);
	} else if (within(realRoot, real) && root.chosenBy === HOME_VARIABLE) {
		fix = `run: sudo chown -R "$(id -un)" ${posixQuote(realRoot)}`;
	} else if (
		process.platform !== "win32" &&
		yours &&
		entry.path === dirname(root.path) &&
		real === (await realLocation(dirname(root.path)))
	) {
		// The state folder doesn't exist yet and the account's own folder above it refuses it: change only that folder.
		fix = grantCommand(real, entry.stats);
	} else {
		const instead =
			root.chosenBy === HOME_VARIABLE ? "" : `, or set ${root.chosenBy} to a folder your account can write`;
		fix = `ask whoever manages ${real} to let your account write there${instead}.`;
	}
	const where = entry.path === path ? "" : `, because your account can't write in ${real}`;
	return `${first}${where}.\nTo fix it, ${fix}`;
}
