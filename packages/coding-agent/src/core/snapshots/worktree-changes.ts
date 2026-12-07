/**
 * Decides whether a mounted worktree changed since a saved or restored generation, from the files
 * themselves rather than from the disk image file. A generation records a digest of its worktree's
 * listing: every path, with its type, mode, owner, size, link count, inode, modification and change
 * times and symlink target. Any write, create, delete, rename, chmod, chown, link or extended-attribute
 * change sets the change time (ctime) of the entry or of its folder to whatever the clock says, so the
 * listing differs afterwards, also after the clock stepped back. Writes the file system makes on its own
 * (its superblock, journal or log, a VHDX header, access times) don't appear in a listing, so pausing,
 * detaching or mounting the image again doesn't count as a change.
 */

import { createHash } from "node:crypto";
import { lstat, opendir, readFile, readlink } from "node:fs/promises";
import { uptime } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sleepFor } from "@bastani/atomic-timers";
import { createModuleRequire } from "../../utils/module-require.js";
import { volumeRootGitExcludes } from "./repo-checkout.js";

/**
 * How much older than the moment a generation's content was fixed every recorded change time must be.
 * It is wider than the coarsest file time tick Atomic runs on (Linux at HZ=100 updates file times every
 * 10 ms, Windows about every 15.6 ms), so a write made after that moment can't share a recorded time.
 */
export const CHANGE_TIME_MARGIN_MS = 100;

/** Top-level folders the operating system creates and rewrites on a mounted volume by itself. */
function volumeBookkeepingNames(os: NodeJS.Platform): ReadonlySet<string> {
	return new Set(volumeRootGitExcludes(os).map((pattern) => pattern.replaceAll("/", "")));
}

/** Directories whose entries are read at once while walking. */
const WALK_CONCURRENCY = 16;

/** A digest of the worktree's listing and the newest change time in it. */
export interface WorktreeListing {
	readonly digest: string;
	readonly newestCtimeNs: bigint;
}

type NativeListingWalker = (
	mountPoint: string,
	skipAtTop: string[],
) => Promise<{ readonly digest: string; readonly newestCtimeNs: string }>;

let nativeListingWalker: NativeListingWalker | null | undefined;

/** Atomic's native listing walk, which reads the same entries on many threads; Linux and macOS only. */
function loadNativeListingWalker(): NativeListingWalker | undefined {
	if (nativeListingWalker === undefined) {
		nativeListingWalker = null;
		if (process.platform === "linux" || process.platform === "darwin") {
			try {
				const binding = createModuleRequire(import.meta.url)("@bastani/atomic-natives") as {
					worktreeListing?: NativeListingWalker;
				};
				if (typeof binding.worktreeListing === "function") nativeListingWalker = binding.worktreeListing;
			} catch {
				nativeListingWalker = null;
			}
		}
	}
	return nativeListingWalker ?? undefined;
}

/**
 * Walks the worktree mounted at `mountPoint` with `lstat` (never following symlinks or junctions),
 * skipping the operating system's volume folders at the top, and returns a digest of every entry,
 * including the top folder itself. On Linux and macOS the native walk reads the entries on many
 * threads; it lists exactly what {@link readWorktreeListingInProcess} lists.
 */
export async function readWorktreeListing(
	mountPoint: string,
	options: { readonly os?: NodeJS.Platform; readonly signal?: AbortSignal } = {},
): Promise<WorktreeListing> {
	const nativeWalker =
		resolve(mountPoint) === mountPoint && dirname(mountPoint) !== mountPoint ? loadNativeListingWalker() : undefined;
	if (nativeWalker === undefined) return await readWorktreeListingInProcess(mountPoint, options);
	options.signal?.throwIfAborted();
	const listing = await nativeWalker(mountPoint, [...volumeBookkeepingNames(options.os ?? process.platform)]);
	options.signal?.throwIfAborted();
	return { digest: listing.digest, newestCtimeNs: BigInt(listing.newestCtimeNs) };
}

/** {@link readWorktreeListing} walked on this thread, for platforms without the native walk. */
export async function readWorktreeListingInProcess(
	mountPoint: string,
	options: { readonly os?: NodeJS.Platform; readonly signal?: AbortSignal } = {},
): Promise<WorktreeListing> {
	const skipAtTop = volumeBookkeepingNames(options.os ?? process.platform);
	const top = await lstat(mountPoint, { bigint: true });
	const lines: string[] = [[" top", top.mode, top.uid, top.gid, top.mtimeNs, top.ctimeNs].join("\0")];
	let newestCtimeNs = top.ctimeNs;
	const queue: string[] = [mountPoint];
	let inFlight = 0;
	let failure: unknown;

	const visit = async (dirPath: string): Promise<void> => {
		options.signal?.throwIfAborted();
		const dir = await opendir(dirPath);
		const names = new Set<string>();
		for await (const entry of dir) {
			// A name that isn't UTF-8 reads as one with U+FFFD in it, which can name another, valid entry. Two entries
			// can't share a name, so a repeat means one of them isn't UTF-8; a lone one fails below as a missing entry.
			if (names.has(entry.name)) throw new Error(`"${dirPath}" has a file name that isn't UTF-8`);
			names.add(entry.name);
			if (dirPath === mountPoint && skipAtTop.has(entry.name)) continue;
			const entryPath = join(dirPath, entry.name);
			const st = await lstat(entryPath, { bigint: true });
			const target = st.isSymbolicLink() ? await readlink(entryPath) : "";
			lines.push(
				[
					entryPath.slice(mountPoint.length),
					st.mode,
					st.uid,
					st.gid,
					st.size,
					st.nlink,
					st.ino,
					st.mtimeNs,
					st.ctimeNs,
					target,
				].join("\0"),
			);
			if (st.ctimeNs > newestCtimeNs) newestCtimeNs = st.ctimeNs;
			if (st.isDirectory()) queue.push(entryPath);
		}
	};

	await new Promise<void>((resolveWalk) => {
		const pump = (): void => {
			if (failure !== undefined || (queue.length === 0 && inFlight === 0)) {
				if (inFlight === 0) resolveWalk();
				return;
			}
			while (failure === undefined && inFlight < WALK_CONCURRENCY && queue.length > 0) {
				const dirPath = queue.pop() as string;
				inFlight += 1;
				visit(dirPath).then(
					() => {
						inFlight -= 1;
						pump();
					},
					(error: unknown) => {
						failure ??= error;
						inFlight -= 1;
						pump();
					},
				);
			}
		};
		pump();
	});
	if (failure !== undefined) throw failure;
	lines.sort();
	const hash = createHash("sha256");
	for (const line of lines) hash.update(line).update("\n");
	return { digest: hash.digest("hex"), newestCtimeNs };
}

/**
 * The wall clock against the clock that only moves forward. Change times come from the wall clock,
 * which can step back (time sync after a boot, a resume or a host pause, or `date -s`), so a listing is
 * only recorded when the wall clock did not move back while the save or restore that records it ran.
 */
export interface ClockReading {
	readonly wallMs: number;
	readonly monotonicMs: number;
	readonly bootId: string;
}

/** Backwards difference allowed between the two clocks over the few seconds a save or restore takes. */
const CLOCK_TOLERANCE_MS = 20;

async function currentBootId(): Promise<string> {
	if (process.platform === "linux") {
		const id = (await readFile("/proc/sys/kernel/random/boot_id", "utf8").catch(() => "")).trim();
		if (id !== "") return id;
	}
	return `boot-${Math.round((Date.now() - uptime() * 1000) / 60_000)}`;
}

/** Reads the wall clock together with what a later check needs to see whether it stepped back. */
export async function readClock(): Promise<ClockReading> {
	const bootId = await currentBootId();
	const monotonicMs = Number(process.hrtime.bigint() / 1_000_000n);
	return { wallMs: Date.now(), monotonicMs, bootId };
}

/** Whether the wall clock moved back since `since` (or the machine restarted). */
async function wallClockMovedBack(since: ClockReading): Promise<boolean> {
	const now = await readClock();
	if (now.bootId !== since.bootId || now.monotonicMs < since.monotonicMs) return true;
	return now.wallMs - now.monotonicMs < since.wallMs - since.monotonicMs - CLOCK_TOLERANCE_MS;
}

/**
 * The listing digest to record for a generation whose content was fixed at `fixedAt` (the save's pause or
 * detach, or the mount of an init or restore), read after that moment. `undefined` when an entry changed
 * within `CHANGE_TIME_MARGIN_MS` before `fixedAt` or after it, or when the wall clock moved back in
 * between: then the listing might hold a write the generation doesn't, and the next save runs in full.
 */
export async function readListingToRecord(
	mountPoint: string,
	fixedAt: ClockReading,
	options: { readonly os?: NodeJS.Platform; readonly signal?: AbortSignal } = {},
): Promise<string | undefined> {
	return (await readListingAt(mountPoint, fixedAt, options)).toRecord;
}

/**
 * One walk of the worktree mounted at `mountPoint`, read after `fixedAt`: its listing digest, to compare with a
 * recorded one, and the digest to record (`readListingToRecord`), `undefined` when that can't be recorded.
 */
export async function readListingAt(
	mountPoint: string,
	fixedAt: ClockReading,
	options: { readonly os?: NodeJS.Platform; readonly signal?: AbortSignal } = {},
): Promise<{ readonly digest: string; readonly toRecord: string | undefined }> {
	const listing = await readWorktreeListing(mountPoint, options);
	const threshold = BigInt(Math.floor(fixedAt.wallMs - CHANGE_TIME_MARGIN_MS)) * 1_000_000n;
	const changedSince = listing.newestCtimeNs >= threshold || (await wallClockMovedBack(fixedAt));
	return { digest: listing.digest, toRecord: changedSince ? undefined : listing.digest };
}

/**
 * Whether the worktree mounted at `mountPoint` still has exactly the listing recorded for its generation.
 * Compares for equality only, so it holds whatever the wall clock did since.
 */
export async function worktreeMatchesRecordedListing(
	mountPoint: string,
	recordedDigest: string | undefined,
	options: {
		readonly isMounted?: (mountPoint: string) => Promise<boolean>;
		readonly os?: NodeJS.Platform;
		readonly signal?: AbortSignal;
	} = {},
): Promise<boolean> {
	if (typeof recordedDigest !== "string" || !/^[0-9a-f]{64}$/u.test(recordedDigest)) return false;
	if (options.isMounted !== undefined && !(await options.isMounted(mountPoint).catch(() => false))) return false;
	const listing = await readWorktreeListing(mountPoint, options).catch(() => undefined);
	return listing?.digest === recordedDigest;
}

/**
 * Waits until `CHANGE_TIME_MARGIN_MS` have passed since `startedAt`, the `performance.now()` reading taken when the
 * save started, so every write a caller made before starting a save is older than the content the save fixes by more
 * than the margin. Measured on the clock that never steps: a wall clock that steps back or forward while it waits never
 * lengthens or shortens the wait, and a step back makes such a write look newer, so the listing isn't recorded.
 */
export async function waitOutChangeTimeMargin(startedAt: number): Promise<void> {
	const margin = CHANGE_TIME_MARGIN_MS + FILE_TIME_LEAD_MS;
	const remaining = Math.min(margin, startedAt + margin - performance.now());
	if (remaining > 0) await sleepFor(remaining);
}

/**
 * How much later than `Date.now()` read right after a write that write's change time can be: `Date.now()` drops the
 * fraction of its millisecond, and on Windows the file system's clock ran up to 2.9 ms ahead of it (NTFS, ReFS and
 * Dev Drive, Windows Server 2025). A save waits this long beyond the margin, so a write made before it starts is
 * always older than the margin.
 */
const FILE_TIME_LEAD_MS = 20;
