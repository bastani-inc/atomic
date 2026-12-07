import { randomUUID } from "node:crypto";
import { chmod, lstat, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, sep } from "node:path";

/** How often a rename Windows refuses while another program holds the file is tried in all, 20 ms apart. */
const RENAME_ATTEMPTS = 100;
const RENAME_RETRY_MS = 20;
const REFUSED_RENAME_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EBUSY"]);
/** A rename that cannot replace the file at all: it is a mount point (EBUSY), or on another device (EXDEV). */
const UNREPLACEABLE_FILE_CODES: ReadonlySet<string> = new Set(["EBUSY", "EXDEV"]);
/** How many symbolic links a path may pass through, as the Linux kernel allows. */
const MAX_SYMLINK_HOPS = 40;

/**
 * Writes `content` to `path` whole: under a name of its own beside the file, with the file's mode, then renamed over
 * it, so another process reading it at that moment finds the old content or the new, never an empty or half-written
 * file. A symbolic link stays a link: the file it names is replaced, or created when it does not exist yet. A write
 * that cannot be staged fails and leaves the file as it was. The file is written in place instead, as before, only when
 * the rename cannot replace it (a single file mounted into a container) or Windows keeps refusing the rename because
 * another program holds the file.
 */
export async function writeFileWhole(path: string, content: string): Promise<void> {
	const target = await fileTarget(path);
	const mode = await modeIfPresent(target);
	const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { encoding: "utf-8", ...(mode === undefined ? {} : { mode }) });
		if (mode !== undefined) await chmod(temporary, mode);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
	try {
		await renameRetrying(temporary, target);
		return;
	} catch (error) {
		await rm(temporary, { force: true });
		const code = (error as NodeJS.ErrnoException).code ?? "";
		if (!UNREPLACEABLE_FILE_CODES.has(code) && !(process.platform === "win32" && REFUSED_RENAME_CODES.has(code))) {
			throw error;
		}
	}
	await writeFile(target, content, "utf-8");
}

async function renameRetrying(from: string, to: string): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await rename(from, to);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (process.platform !== "win32" || !REFUSED_RENAME_CODES.has(code) || attempt === RENAME_ATTEMPTS)
				throw error;
			await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS));
		}
	}
}

/**
 * The file `path` names: its real path, or, when the file does not exist yet, the end of its symbolic link chain, each
 * link resolved against its own directory.
 */
async function fileTarget(path: string): Promise<string> {
	try {
		return await realpath(path);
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
