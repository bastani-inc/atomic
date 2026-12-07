import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { ENV_SESSION_DIR, getAgentDir, getEnvValue, getUserConfigDirs } from "../config.js";

/** The operating system errors that mean Atomic may not write where it keeps its state. */
const REFUSALS: Readonly<Record<string, string>> = {
	EACCES: "permission denied",
	EPERM: "operation not permitted",
	EROFS: "read-only file system",
};

/** Cause chains are short; the bound only guards against a cycle. */
const MAX_CAUSE_DEPTH = 8;

interface Refusal {
	readonly code: string;
	readonly path: string;
	readonly syscall: string | undefined;
}

/** The first error in `error`'s cause chain that the operating system raised for refusing a file or folder. */
function refusalOf(error: unknown): Refusal | undefined {
	let current = error;
	for (let depth = 0; current instanceof Error && depth < MAX_CAUSE_DEPTH; depth++) {
		const { code, path, syscall } = current as NodeJS.ErrnoException;
		if (typeof code === "string" && Object.hasOwn(REFUSALS, code) && typeof path === "string") {
			return { code, path, syscall: typeof syscall === "string" ? syscall : undefined };
		}
		current = current.cause;
	}
	return undefined;
}

/** The folders Atomic keeps its state in: `~/.atomic` (and the legacy one), the agent folder and the session folder. */
function stateRoots(): string[] {
	const sessionDir = getEnvValue(ENV_SESSION_DIR);
	return [...getUserConfigDirs(), getAgentDir(), ...(sessionDir ? [sessionDir] : [])].map((root) => resolve(root));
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

function posixQuote(text: string): string {
	return `'${text.replaceAll("'", "'\\''")}'`;
}

/** PowerShell's literal quoting: nothing in single quotes is expanded, and a quote is written twice. */
function powerShellQuote(text: string): string {
	return `'${text.replaceAll("'", "''")}'`;
}

/**
 * A command that lets the account running Atomic write in `entry`. Its contents too (`recursive`) when `entry` is in
 * Atomic's own state folder, never for the folder above it, which holds files that aren't Atomic's.
 */
function grantCommand(entry: string, stats: Stats | undefined, recursive: boolean): string {
	const folder = stats?.isDirectory() ?? true;
	if (process.platform === "win32") {
		const access = folder ? `(OI)(CI)M` : "M";
		return `run in PowerShell: icacls ${powerShellQuote(entry)} /grant ${powerShellQuote(`${userInfo().username}:${access}`)}${recursive ? " /T" : ""}`;
	}
	if (stats?.uid === process.getuid?.()) return `run: chmod u+rw${folder ? "x" : ""} ${posixQuote(entry)}`;
	// Owned by another account, often root after running Atomic as root with your HOME kept: take it back.
	return `run: sudo chown${recursive ? " -R" : ""} "$(id -un)" ${posixQuote(entry)}`;
}

/**
 * What a startup prints when the operating system refused a file or folder inside Atomic's state folders (such as an
 * unwritable `~/.atomic`), or undefined for any other failure, including a refusal elsewhere: what Atomic couldn't do,
 * why, and the command that fixes it.
 */
export async function stateFolderRefusalMessage(error: unknown): Promise<string | undefined> {
	const refusal = refusalOf(error);
	if (!refusal) return undefined;
	const path = resolve(refusal.path);
	const root = stateRoots().find((candidate) => within(candidate, path));
	if (root === undefined) return undefined;
	const action = refusal.syscall === "mkdir" ? "create" : "write to";
	const entry = await refusingEntry(path);
	const where = entry.path === path ? "" : `, because your account can't write in ${entry.path}`;
	let fix: string;
	if (refusal.code === "EROFS") {
		fix = `To fix it, run Atomic with ${process.platform === "win32" ? "USERPROFILE" : "HOME"} set to a folder on a writable file system.`;
	} else if (within(root, entry.path)) {
		fix = `To fix it, ${grantCommand(entry.path, entry.stats, true)}`;
	} else if (entry.path === dirname(root)) {
		// The state folder doesn't exist yet and its parent refuses it: only that one folder needs changing.
		fix = `To fix it, ${grantCommand(entry.path, entry.stats, false)}`;
	} else {
		fix = `To fix it, ask whoever manages ${entry.path} to let your account write there.`;
	}
	return `Error: Atomic can't ${action} ${refusal.path}: ${REFUSALS[refusal.code]}${where}.\n${fix}`;
}
