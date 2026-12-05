/**
 * Decides whether a mounted worktree changed after a saved or restored generation's content was fixed,
 * from the files themselves rather than from the disk image file. Every write, create, delete, rename,
 * chmod, chown, link or extended-attribute change sets the change time (ctime) of the changed entry, or
 * of the folder that holds it, to the current time, and programs can't set ctime. Writes the file system
 * makes on its own (its superblock, journal or log, a VHDX header, access times) never set any ctime, so
 * pausing, detaching or mounting the image again doesn't count as a change.
 */

import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { sleepFor } from "@bastani/atomic-timers";
import { volumeRootGitExcludes } from "./repo-checkout.js";

/**
 * How much older than the moment a generation's content was fixed every ctime must be. It is wider than
 * the coarsest file time tick Atomic runs on (Linux at HZ=100 updates file times every 10 ms, Windows
 * about every 15.6 ms), so a write made after that moment always gets a newer ctime.
 */
export const CHANGE_TIME_MARGIN_MS = 100;

/** The worktree's top folder as it was when a generation's content was fixed. */
export interface WorktreeRootRecord {
	/** Sorted names in the top folder, without the operating system's own volume folders. */
	readonly names: readonly string[];
	readonly mode: number;
	readonly uid: number;
	readonly gid: number;
}

/** Top-level folders the operating system creates and rewrites on a mounted volume by itself. */
function volumeBookkeepingNames(os: NodeJS.Platform): ReadonlySet<string> {
	return new Set(volumeRootGitExcludes(os).map((pattern) => pattern.replaceAll("/", "")));
}

/** Reads the worktree's top folder: its entry names (without volume bookkeeping), mode and owner. */
export async function readWorktreeRoot(
	mountPoint: string,
	os: NodeJS.Platform = process.platform,
): Promise<WorktreeRootRecord> {
	const skip = volumeBookkeepingNames(os);
	const st = await lstat(mountPoint);
	const names: string[] = [];
	const dir = await opendir(mountPoint);
	for await (const entry of dir) {
		if (!skip.has(entry.name)) names.push(entry.name);
	}
	names.sort();
	return { names, mode: st.mode, uid: st.uid, gid: st.gid };
}

function sameRoot(a: WorktreeRootRecord, b: WorktreeRootRecord): boolean {
	return (
		a.mode === b.mode &&
		a.uid === b.uid &&
		a.gid === b.gid &&
		a.names.length === b.names.length &&
		a.names.every((name, i) => name === b.names[i])
	);
}

/** Directories whose entries are read at once while walking. */
const WALK_CONCURRENCY = 16;

/**
 * Returns the first path under `mountPoint` that changed at or after `since.fixedAtMs` (less
 * `CHANGE_TIME_MARGIN_MS`), or `undefined` when nothing did. Symbolic links and junctions are never
 * followed, and the operating system's volume folders at the top are skipped. The top folder's own
 * change time also moves when the operating system adds or removes one of those folders, so for the top
 * folder its entry names, mode and owner are compared with `since.root` instead. Any entry that can't be
 * read counts as changed.
 */
export async function findWorktreeChangeSince(
	mountPoint: string,
	since: { readonly fixedAtMs: number; readonly root: WorktreeRootRecord },
	options: { readonly os?: NodeJS.Platform; readonly signal?: AbortSignal } = {},
): Promise<string | undefined> {
	const os = options.os ?? process.platform;
	const threshold = BigInt(Math.floor(since.fixedAtMs - CHANGE_TIME_MARGIN_MS)) * 1_000_000n;
	try {
		const top = await lstat(mountPoint, { bigint: true });
		if (top.ctimeNs >= threshold && !sameRoot(await readWorktreeRoot(mountPoint, os), since.root)) {
			return mountPoint;
		}
	} catch {
		return mountPoint;
	}

	const skipAtTop = volumeBookkeepingNames(os);
	const queue: string[] = [mountPoint];
	let changed: string | undefined;
	let inFlight = 0;

	const visit = async (dirPath: string): Promise<void> => {
		options.signal?.throwIfAborted();
		let dir: Awaited<ReturnType<typeof opendir>>;
		try {
			dir = await opendir(dirPath);
		} catch {
			changed ??= dirPath;
			return;
		}
		try {
			for await (const entry of dir) {
				if (changed !== undefined) return;
				if (dirPath === mountPoint && skipAtTop.has(entry.name)) continue;
				const entryPath = join(dirPath, entry.name);
				const st = await lstat(entryPath, { bigint: true }).catch(() => undefined);
				if (st === undefined || st.ctimeNs >= threshold) {
					changed ??= entryPath;
					return;
				}
				if (st.isDirectory()) queue.push(entryPath);
			}
		} catch {
			changed ??= dirPath;
		}
	};

	await new Promise<void>((resolveWalk, rejectWalk) => {
		const pump = (): void => {
			if (changed !== undefined || (queue.length === 0 && inFlight === 0)) {
				resolveWalk();
				return;
			}
			while (changed === undefined && inFlight < WALK_CONCURRENCY && queue.length > 0) {
				const dirPath = queue.pop() as string;
				inFlight += 1;
				visit(dirPath).then(
					() => {
						inFlight -= 1;
						pump();
					},
					(error: unknown) => rejectWalk(error),
				);
			}
		};
		pump();
	});
	return changed;
}

/** What a chain marker records about when its generation's content was fixed. */
export interface WorktreeChangeBaseline {
	readonly fixedAtMs: number;
	readonly root: WorktreeRootRecord;
}

/** The marker's change baseline, or `undefined` when it has none or it is malformed. */
export function changeBaselineOf(marker: {
	readonly contentFixedAtMs?: unknown;
	readonly worktreeRoot?: unknown;
}): WorktreeChangeBaseline | undefined {
	const fixedAtMs = marker.contentFixedAtMs;
	const root = marker.worktreeRoot as Partial<WorktreeRootRecord> | undefined;
	if (typeof fixedAtMs !== "number" || !Number.isFinite(fixedAtMs) || root === undefined || root === null) {
		return undefined;
	}
	if (
		!Array.isArray(root.names) ||
		!root.names.every((name) => typeof name === "string") ||
		typeof root.mode !== "number" ||
		typeof root.uid !== "number" ||
		typeof root.gid !== "number"
	) {
		return undefined;
	}
	return { fixedAtMs, root: root as WorktreeRootRecord };
}

/**
 * Whether the worktree mounted at `mountPoint` is unchanged since the marker's generation: the marker has
 * a change baseline, the worktree is mounted, and no file changed after the baseline's time.
 */
export async function worktreeUnchangedSinceMarker(
	mountPoint: string,
	marker: { readonly contentFixedAtMs?: unknown; readonly worktreeRoot?: unknown },
	options: {
		readonly isMounted?: (mountPoint: string) => Promise<boolean>;
		readonly os?: NodeJS.Platform;
		readonly signal?: AbortSignal;
	} = {},
): Promise<boolean> {
	const baseline = changeBaselineOf(marker);
	if (baseline === undefined) return false;
	if (options.isMounted !== undefined && !(await options.isMounted(mountPoint).catch(() => false))) return false;
	return (await findWorktreeChangeSince(mountPoint, baseline, options)) === undefined;
}

/**
 * Waits until `CHANGE_TIME_MARGIN_MS` have passed since `startedAtMs`, so every write a caller made before
 * starting a save is older than the content the save fixes by more than the margin.
 */
export async function waitOutChangeTimeMargin(startedAtMs: number): Promise<void> {
	const remaining = startedAtMs + CHANGE_TIME_MARGIN_MS - Date.now();
	if (remaining > 0) await sleepFor(remaining);
}

/**
 * The change baseline of a worktree Atomic has just mounted from an image whose content no program has
 * touched since `mountedAtMs` (an init or a restore): the time it started mounting and the top folder.
 * `undefined` when something already changed the top folder after the mount started, because then its
 * names may not match the image's content.
 */
export async function readMountedWorktreeBaseline(
	mountPoint: string,
	mountedAtMs: number,
	os: NodeJS.Platform = process.platform,
): Promise<{ readonly contentFixedAtMs: number; readonly worktreeRoot: WorktreeRootRecord } | undefined> {
	const worktreeRoot = await readWorktreeRoot(mountPoint, os);
	const top = await lstat(mountPoint, { bigint: true });
	const threshold = BigInt(Math.floor(mountedAtMs - CHANGE_TIME_MARGIN_MS)) * 1_000_000n;
	if (top.ctimeNs >= threshold) return undefined;
	return { contentFixedAtMs: mountedAtMs, worktreeRoot };
}
