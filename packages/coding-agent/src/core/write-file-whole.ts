import { randomBytes } from "node:crypto";
import { constants, rmSync } from "node:fs";
import { access, chmod, lstat, open, readlink, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, sep } from "node:path";
import { realPathAsync } from "../utils/real-path.ts";
import { renameReplacingAsync } from "./rename-retry.ts";

/** A rename Windows refuses while another program holds the file; {@link renameReplacingAsync} tries it again. */
const REFUSED_RENAME_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EBUSY"]);
/** A rename that cannot replace the file at all: it is a mount point (EBUSY), or on another device (EXDEV). */
const UNREPLACEABLE_FILE_CODES: ReadonlySet<string> = new Set(["EBUSY", "EXDEV"]);
/** How many symbolic links a path may pass through, as the Linux kernel allows. */
const MAX_SYMLINK_HOPS = 40;

/** The staged file of each write not yet renamed into place or removed, mapped to the path it was asked to write. */
const staged = new Map<string, string>();

const removeAllStagedAtExit = (): void => {
	for (const temporary of [...staged.keys()]) removeStagedFile(temporary);
};

function stage(temporary: string, path: string): void {
	if (staged.size === 0) process.on("exit", removeAllStagedAtExit);
	staged.set(temporary, path);
}

function unstage(temporary: string): void {
	if (staged.delete(temporary) && staged.size === 0) process.off("exit", removeAllStagedAtExit);
}

function removeStagedFile(temporary: string): void {
	try {
		rmSync(temporary, { force: true });
	} catch {
		// Windows may refuse while a handle is closing; nothing can report it as the process ends.
	}
	unstage(temporary);
}

/** Removes, at once, the staged files of this process's writes of `path` still in flight. */
export function removeStagedWritesSync(path: string): void {
	for (const [temporary, written] of [...staged]) {
		if (written === path) removeStagedFile(temporary);
	}
}

export interface WriteFileWholeOptions {
	/** The mode of a file that does not exist yet; one that exists keeps its own. */
	readonly mode?: number;
	/** Whether the content is on the disk before the file is replaced, so a power cut leaves the old file or the new. */
	readonly durable?: boolean;
}

/**
 * Writes `content` to `path` whole: under a name of its own beside the file (`<file>.<pid>.<random>.tmp`), then renamed
 * over it, so another process reading it at that moment finds the old content or the new, never an empty or
 * half-written file. Once exclusive creation (`"wx"`) succeeds, the temporary file is registered so a clean
 * `process.exit()` before rename removes it (an abrupt exit while the async `open` itself is still pending in the
 * runtime's I/O pool cannot be awaited from a synchronous `exit` listener). A symbolic link stays a link: the file it
 * names is replaced, or created when it does not exist yet. A file this process may not write is refused, as writing it
 * in place was, and a write that cannot be staged fails without touching any pre-existing file at the temporary path;
 * both leave the file as it was. The file is written in place instead, as before, only when the rename cannot replace
 * it (a single file mounted into a container) or Windows keeps refusing the rename because another program holds the
 * file.
 */
export async function writeFileWhole(
	path: string,
	content: string,
	options: WriteFileWholeOptions = {},
): Promise<void> {
	const target = await fileTarget(path);
	const existingMode = await modeIfPresent(target);
	if (existingMode !== undefined) await access(target, constants.W_OK);
	const mode = existingMode ?? options.mode;
	const temporary = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	const handle = await open(temporary, "wx", mode);
	stage(temporary, path);
	try {
		try {
			try {
				await handle.writeFile(content, "utf8");
				if (options.durable) await handle.datasync();
			} finally {
				await handle.close();
			}
			if (mode !== undefined) await chmod(temporary, mode);
		} catch (error) {
			await rm(temporary, { force: true }).catch(() => {});
			throw error;
		}
		try {
			await renameReplacingAsync(temporary, target);
			return;
		} catch (error) {
			await rm(temporary, { force: true }).catch(() => {});
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (!UNREPLACEABLE_FILE_CODES.has(code) && !(process.platform === "win32" && REFUSED_RENAME_CODES.has(code))) {
				throw error;
			}
		}
	} finally {
		unstage(temporary);
	}
	await writeFile(target, content, { encoding: "utf8", ...(mode === undefined ? {} : { mode }) });
}

/**
 * The file `path` names: its real path, or, when the file does not exist yet, the end of its symbolic link chain, each
 * link resolved against its own directory.
 */
async function fileTarget(path: string): Promise<string> {
	try {
		return await realPathAsync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	let current = path;
	for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop += 1) {
		const stats = await lstat(current).catch(() => undefined);
		if (!stats?.isSymbolicLink()) return current;
		const link = await readlink(current);
		current = isAbsolute(link) ? link : `${dirname(current)}${sep}${link}`;
	}
	throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, write '${path}'`), {
		code: "ELOOP",
		path,
	});
}

async function modeIfPresent(path: string): Promise<number | undefined> {
	try {
		return (await stat(path)).mode & 0o7777;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
