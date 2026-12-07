import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname } from "node:path";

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

function posixQuote(path: string): string {
	return `'${path.replaceAll("'", "'\\''")}'`;
}

/** A command that lets the account running Atomic write in `entry`, for the platform it runs on. */
function grantCommand(entry: string, stats: Stats | undefined): string {
	const folder = stats?.isDirectory() ?? true;
	if (process.platform === "win32") {
		return `icacls "${entry}" /grant "${userInfo().username}:${folder ? "(OI)(CI)M" : "M"}"`;
	}
	if (stats?.uid === process.getuid?.()) return `chmod u+rw${folder ? "x" : ""} ${posixQuote(entry)}`;
	// Owned by another account, often root after running Atomic with sudo: take the folder and what is in it back.
	return `sudo chown -R "$(id -un)" ${posixQuote(entry)}`;
}

/**
 * What a startup prints when the operating system refused a file or folder Atomic keeps its state in (such as an
 * unwritable `~/.atomic`), or undefined for any other failure: what Atomic couldn't do, why, and the command that
 * fixes it.
 */
export async function stateFolderRefusalMessage(error: unknown): Promise<string | undefined> {
	const refusal = refusalOf(error);
	if (!refusal) return undefined;
	const action = refusal.syscall === "mkdir" ? "create" : "write to";
	const entry = await refusingEntry(refusal.path);
	const where = entry.path === refusal.path ? "" : `, because your account can't write in ${entry.path}`;
	const fix =
		refusal.code === "EROFS"
			? `To fix it, run Atomic with ${process.platform === "win32" ? "USERPROFILE" : "HOME"} set to a folder on a writable file system.`
			: `To fix it, run: ${grantCommand(entry.path, entry.stats)}`;
	return `Error: Atomic can't ${action} ${refusal.path}: ${REFUSALS[refusal.code]}${where}.\n${fix}`;
}
