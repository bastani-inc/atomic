import { createHash } from "node:crypto";
import { type Dirent, readdirSync, rmSync, statSync } from "node:fs";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { APP_NAME } from "../../config.js";
import { readTextFileSync } from "../../utils/read-text-file.ts";
import { claimFileAtomically } from "./file-identity.js";

/** Free space inside a SQLite store below this is not worth a notice. */
export const CLEANUP_NOTICE_MIN_BYTES = 32 * 1024 * 1024;

const NOTICES_DIRECTORY = "storage-notices";
const PENDING_SUFFIX = ".cleanup.json";
const SHOWN_SUFFIX = ".cleanup.shown";

interface PendingNotice {
	readonly location: string;
	readonly bytes: number;
}

function noticeName(location: string): string {
	return createHash("sha256").update(location).digest("hex").slice(0, 24);
}

/**
 * Records that the SQLite store at `location` holds `bytes` of free pages after the cleanup of snapshot data from older
 * versions, for the next start to tell the person once. Nothing is recorded below {@link CLEANUP_NOTICE_MIN_BYTES}, or
 * once the notice for that store was shown. Resolves whether a notice is now pending.
 */
export async function recordStorageCleanupNotice(agentDir: string, location: string, bytes: number): Promise<boolean> {
	if (bytes < CLEANUP_NOTICE_MIN_BYTES) return false;
	const directory = join(agentDir, NOTICES_DIRECTORY);
	const name = noticeName(location);
	const shown = await stat(join(directory, `${name}${SHOWN_SUFFIX}`)).then(
		() => true,
		() => false,
	);
	if (shown) return false;
	await mkdir(directory, { recursive: true });
	const pending = join(directory, `${name}${PENDING_SUFFIX}`);
	const temporary = `${pending}.${process.pid}.tmp`;
	await writeFile(temporary, JSON.stringify({ location, bytes } satisfies PendingNotice), { mode: 0o600 });
	await rename(temporary, pending);
	return true;
}

/** `value` as one word of a POSIX shell command line. */
function shellWord(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The notice for `notice`. Elsewhere it names the exact command that cleans up that store, wherever it is run from,
 * the store quoted for a POSIX shell. On Windows it names the store and the command without it: no quoting keeps a
 * path in a JSON argument literal in both PowerShell and Command Prompt, so it prints no command with the path in it.
 */
function noticeText(notice: PendingNotice, platform: NodeJS.Platform): string {
	const megabytes = Math.round(notice.bytes / (1024 * 1024)).toLocaleString("en-US");
	const freed = `${APP_NAME} removed snapshot data written by older versions, which left about ${megabytes} MB of free space inside ${notice.location}.`;
	if (platform === "win32")
		return `${freed} To see what returning it to the disk takes, run ${APP_NAME} storage cleanup --dry-run with that store selected, or name it with --storage-file. Then run the same command without --dry-run.`;
	const store = shellWord(JSON.stringify({ path: notice.location }));
	return `${freed} To see what returning it to the disk takes, run: ${APP_NAME} storage cleanup --dry-run --storage ${store}. Then run the same command without --dry-run.`;
}

function readPending(path: string): PendingNotice | undefined {
	try {
		const parsed = JSON.parse(readTextFileSync(path)) as Partial<PendingNotice>;
		return typeof parsed.location === "string" && typeof parsed.bytes === "number"
			? { location: parsed.location, bytes: parsed.bytes }
			: undefined;
	} catch {
		return undefined;
	}
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function removeQuietly(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch {
		// A pending notice that cannot be removed is shown at most once anyway: its claim says it was.
	}
}

/**
 * The pending cleanup notices of `agentDir`, each returned once: the first start to claim a notice shows it, and no
 * later start, in this process or another, shows it again. Never throws: a notice it cannot read or claim waits for a
 * later start, and nothing about notices keeps Atomic from starting.
 */
export function takeStorageCleanupNotices(agentDir: string, platform: NodeJS.Platform = process.platform): string[] {
	const directory = join(agentDir, NOTICES_DIRECTORY);
	let entries: Dirent[];
	try {
		entries = readdirSync(directory, { withFileTypes: true });
	} catch {
		return [];
	}
	const notices: string[] = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(PENDING_SUFFIX)) continue;
		const name = entry.name.slice(0, -PENDING_SUFFIX.length);
		const pending = join(directory, entry.name);
		const notice = readPending(pending);
		if (notice === undefined) continue;
		const shown = join(directory, `${name}${SHOWN_SUFFIX}`);
		let claimed: boolean;
		try {
			claimed = claimFileAtomically(shown, "");
		} catch {
			continue;
		}
		// A claim refused for any reason but another start having claimed it first leaves the notice for a later start.
		if (!claimed && !isFile(shown)) continue;
		removeQuietly(pending);
		if (claimed) notices.push(noticeText(notice, platform));
	}
	return notices;
}
