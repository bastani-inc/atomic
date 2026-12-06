import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "fs";
import { access, mkdir } from "fs/promises";
import { join, posix, win32 } from "path";
import { getAgentDir as getDefaultAgentDir } from "../config.js";
import { getPathComparisonKey, pathsEqual, resolvePath } from "../utils/paths.ts";

/** The most UTF-8 bytes of a cwd's readable form a folder name keeps: with its hash, a name is at most 176 bytes. */
const READABLE_CWD_BYTES = 160;
/** How many hex characters of the SHA-256 of the cwd end a folder name. */
const CWD_HASH_CHARS = 12;

/** The cwd without its leading separator and with `/`, `\` and `:` as `-`. Distinct cwds can share it. */
function readableCwd(resolvedCwd: string): string {
	return resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
}

/** At most `bytes` UTF-8 bytes from the start of `text`, never splitting a character. */
function cutToBytes(text: string, bytes: number): string {
	let used = 0;
	let end = 0;
	for (const character of text) {
		used += Buffer.byteLength(character);
		if (used > bytes) break;
		end += character.length;
	}
	return text.slice(0, end);
}

/**
 * The name of a resolved cwd's session folder: `--<readable cwd>--<hash>`. The readable part keeps at most 160 bytes of
 * the cwd with `/`, `\` and `:` as `-`; the hash is the first 12 hex characters of the SHA-256 of the cwd's comparison
 * key (the path, lowercased on Windows). The hash gives `/work/a-b`, `/work/a/b` and `/work/a:b` folders of their own,
 * which the readable part alone does not (#7101). A symlink and its target are different paths, so different folders.
 * A name ends in a hex character, so it never equals a name {@link getLegacySessionDirPath} gives.
 */
export function sessionFolderName(resolvedCwd: string): string {
	const hash = createHash("sha256").update(getPathComparisonKey(resolvedCwd)).digest("hex").slice(0, CWD_HASH_CHARS);
	// The readable part comes from the path the key is made from, so spellings of one path differ in case at most.
	const path = (process.platform === "win32" ? win32 : posix).resolve(resolvedCwd);
	return `--${cutToBytes(readableCwd(path), READABLE_CWD_BYTES)}--${hash}`;
}

/**
 * Compute the default session directory for a cwd: `<agentDir>/sessions/<name>`, with the name
 * {@link sessionFolderName} gives the resolved cwd.
 */
export function getDefaultSessionDirPath(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	return join(resolvePath(agentDir), "sessions", sessionFolderName(resolvePath(cwd)));
}

/**
 * The session folder versions before #7101 gave a cwd: `<agentDir>/sessions/--<readable cwd>--`, which distinct cwds
 * can share. Reading a cwd's default folder reads this one too, keeping only the sessions recorded for that cwd.
 */
export function getLegacySessionDirPath(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	return join(resolvePath(agentDir), "sessions", `--${readableCwd(resolvePath(cwd))}--`);
}

/**
 * The folder earlier versions gave `cwd` when `dir` is `cwd`'s default session folder, which a reader of `dir` reads
 * too; otherwise `undefined`.
 */
export function getLegacySessionDirFor(dir: string, cwd: string): string | undefined {
	return pathsEqual(dir, getDefaultSessionDirPath(cwd)) ? getLegacySessionDirPath(cwd) : undefined;
}

export function getDefaultSessionDir(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const sessionDir = getDefaultSessionDirPath(cwd, agentDir);
	if (!existsSync(sessionDir)) {
		mkdirSync(sessionDir, { recursive: true });
	}
	return sessionDir;
}

export async function getDefaultSessionDirAsync(cwd: string, agentDir: string = getDefaultAgentDir()): Promise<string> {
	const sessionDir = getDefaultSessionDirPath(cwd, agentDir);
	try {
		await access(sessionDir);
	} catch {
		await mkdir(sessionDir, { recursive: true });
	}
	return sessionDir;
}
