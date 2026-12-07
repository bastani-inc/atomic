import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processOpenFiles } from "../storage/open-database-files.js";

export const SPOOL_SUFFIX_PATTERN = /^\d+-[0-9a-f]{32}$/u;

/** Attempt-bound provenance of a live command output spool file on POSIX. */
export interface LiveSpoolProvenance {
	readonly spoolFile: string;
	readonly spoolDev: string;
	readonly spoolIno: string;
}

/**
 * Finds the exact private spool file currently held open by this live process for `taskId`, binding its filename
 * (including its 128-bit random nonce) and kernel `(dev, ino)`.
 *
 * Uses `processOpenFiles()` (`fstat` over `/proc/self/fd` on Linux or `/dev/fd` on macOS) captured BEFORE opening
 * candidates, then opens each candidate with `O_NOFOLLOW | O_NONBLOCK` and checks `fstat()` on the opened handle
 * against that live fd set. Fails closed (`undefined`) whenever open descriptors cannot be read or no unique
 * live-held private spool matches — never guesses by PID+taskId alone.
 */
export async function findLiveSpoolProvenance(pid: number, taskId: string): Promise<LiveSpoolProvenance | undefined> {
	const owner = process.geteuid?.() ?? process.getuid?.();
	const noFollow = constants.O_NOFOLLOW;
	const nonBlock = constants.O_NONBLOCK;
	if (owner === undefined || typeof noFollow !== "number" || typeof nonBlock !== "number") return undefined;
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	if (taskId.includes("/") || taskId.includes("\\") || taskId.includes("\0")) return undefined;

	// Capture the kernel `(dev, ino)` set of file descriptors this process ALREADY holds open before inspecting tmpdir.
	const openFds = await processOpenFiles();
	if (openFds === undefined || openFds.size === 0) return undefined;

	const directory = tmpdir();
	const prefix = `atomic-command-${pid}-${taskId}.`;
	let candidates: string[];
	try {
		candidates = (await readdir(directory)).filter(
			(candidate) => candidate.startsWith(prefix) && SPOOL_SUFFIX_PATTERN.test(candidate.slice(prefix.length)),
		);
	} catch {
		return undefined;
	}

	const ownerBigInt = BigInt(owner);
	const matches: LiveSpoolProvenance[] = [];
	for (const name of candidates) {
		let file: Awaited<ReturnType<typeof open>> | undefined;
		try {
			file = await open(join(directory, name), constants.O_RDONLY | noFollow | nonBlock, 0o600);
			const opened = await file.stat({ bigint: true });
			if (!opened.isFile() || opened.uid !== ownerBigInt || (opened.mode & 0o077n) !== 0n) continue;
			if (opened.ino === 0n) continue;
			const key = `${opened.dev}:${opened.ino}`;
			if (!openFds.has(key)) continue;
			matches.push({
				spoolFile: name,
				spoolDev: String(opened.dev),
				spoolIno: String(opened.ino),
			});
		} catch {
		} finally {
			await file?.close().catch(() => {});
		}
	}
	return matches.length === 1 ? matches[0] : undefined;
}
