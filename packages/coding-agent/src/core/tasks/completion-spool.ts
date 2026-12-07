import { constants } from "node:fs";
import { open, readdir, readlink, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const SPOOL_SUFFIX_PATTERN = /^\d+-[0-9a-f]{32}$/u;

/** Attempt-bound provenance of a live command output spool file on POSIX. */
export interface LiveSpoolProvenance {
	readonly spoolFile: string;
	readonly spoolDev: number;
	readonly spoolIno: number;
}

/**
 * Finds the exact private spool file created by this live process for `taskId`, binding its filename (including its
 * 128-bit random nonce) and `(dev, ino)`. On Linux, verifies through `/proc/self/fd` that this process holds an open
 * descriptor to that exact file so stale files left by an earlier dead process with the same PID can never be bound.
 */
export async function findLiveSpoolProvenance(pid: number, taskId: string): Promise<LiveSpoolProvenance | undefined> {
	const owner = process.geteuid?.() ?? process.getuid?.();
	const noFollow = constants.O_NOFOLLOW;
	const nonBlock = constants.O_NONBLOCK;
	if (owner === undefined || typeof noFollow !== "number" || typeof nonBlock !== "number") return undefined;
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	if (taskId.includes("/") || taskId.includes("\\") || taskId.includes("\0")) return undefined;
	const directory = tmpdir();
	const prefix = `atomic-command-${pid}-${taskId}.`;

	// On Linux, inspect `/proc/self/fd` so only a spool currently open by THIS process can be bound.
	if (process.platform === "linux") {
		try {
			const dirResolved = resolve(directory);
			const fds = await readdir("/proc/self/fd");
			for (const fd of fds) {
				let target: string;
				try {
					target = await readlink(`/proc/self/fd/${fd}`);
				} catch {
					continue;
				}
				const base = target.slice(target.lastIndexOf("/") + 1);
				if (!base.startsWith(prefix) || !SPOOL_SUFFIX_PATTERN.test(base.slice(prefix.length))) continue;
				if (resolve(target) !== resolve(dirResolved, base)) continue;
				try {
					const opened = await stat(target);
					if (opened.isFile() && opened.uid === owner && (opened.mode & 0o077) === 0) {
						return { spoolFile: base, spoolDev: opened.dev, spoolIno: opened.ino };
					}
				} catch {}
			}
			return undefined;
		} catch {
			// Fall through if /proc is unavailable.
		}
	}

	try {
		const candidates = (await readdir(directory)).filter(
			(candidate) => candidate.startsWith(prefix) && SPOOL_SUFFIX_PATTERN.test(candidate.slice(prefix.length)),
		);
		const valid: LiveSpoolProvenance[] = [];
		for (const name of candidates) {
			let file: Awaited<ReturnType<typeof open>> | undefined;
			try {
				file = await open(join(directory, name), constants.O_RDONLY | noFollow | nonBlock, 0o600);
				const opened = await file.stat();
				if (opened.isFile() && opened.uid === owner && (opened.mode & 0o077) === 0) {
					valid.push({ spoolFile: name, spoolDev: opened.dev, spoolIno: opened.ino });
				}
			} catch {
			} finally {
				await file?.close().catch(() => {});
			}
		}
		// Require a unique private candidate when /proc/self/fd is unavailable (fail closed on ambiguity).
		return valid.length === 1 ? valid[0] : undefined;
	} catch {
		return undefined;
	}
}
