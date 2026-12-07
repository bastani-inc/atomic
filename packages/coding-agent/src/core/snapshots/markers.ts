/**
 * Worktree-image local markers and mountpoint registry stored outside the mounted worktree under
 * `<imageDir>`:
 * - `<imageDir>/mounts.json`: maps normalized `mountPoint` paths to `<worktreeId>` directories.
 * - `<imageDir>/<worktreeId>/chain.json`: records chain id, fencing generation, snapshotId,
 *   manifestSha256, base identity, image path, stat stamp, and format for this worktree.
 * - `<imageDir>/<worktreeId>/restore.json`: written before wake replaces the worktree image and
 *   removed only after mount succeeds so interrupted restores are detected before any save.
 */

import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BackingFileStatStamp } from "./image-platform.js";
import { assertPrivateStateFolder, ensurePrivateStateFolder } from "./private-state.js";
import { type BlockdiffActiveEngine, SnapshotError, type WorktreeImageFormat } from "./types.js";
import { type ClockReading, isClockReading, type RecordedListing } from "./worktree-changes.js";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const WORKTREE_ID_PATTERN = /^wt-[0-9a-f]{24}$/u;

/** Verifies that `candidatePath` stays strictly inside `rootDir` (and is not a symlink escape). */
export function isPathConfinedUnder(rootDir: string, candidatePath: string): boolean {
	const root = resolve(rootDir);
	const target = resolve(candidatePath);
	const rel = relative(root, target);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Verifies `candidatePath` is confined under `rootDir` and rejects symlinks along the path. */
export async function assertConfinedImagePath(rootDir: string, candidatePath: string): Promise<string> {
	const resolvedRoot = resolve(rootDir);
	const resolvedCandidate = resolve(candidatePath);
	if (!isPathConfinedUnder(resolvedRoot, resolvedCandidate)) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Stored worktree image path "${candidatePath}" escapes snapshot image directory "${resolvedRoot}".`,
			retryable: false,
		});
	}
	try {
		const rootReal = await realpath(resolvedRoot);
		const parentReal = await realpath(dirname(resolvedCandidate)).catch(() => undefined);
		if (parentReal !== undefined && parentReal !== rootReal && !isPathConfinedUnder(rootReal, parentReal)) {
			throw new SnapshotError({
				code: "corrupt",
				message: `Stored worktree image directory "${dirname(resolvedCandidate)}" resolves outside "${resolvedRoot}".`,
				retryable: false,
			});
		}
		const st = await lstat(resolvedCandidate).catch(() => undefined);
		if (st?.isSymbolicLink()) {
			throw new SnapshotError({
				code: "corrupt",
				message: `Stored worktree image path "${resolvedCandidate}" must not be a symbolic link.`,
				retryable: false,
			});
		}
	} catch (error) {
		if (error instanceof SnapshotError) throw error;
	}
	return resolvedCandidate;
}

export const CHAIN_MARKER_FILENAME = "chain.json";
export const PENDING_SAVE_MARKER_FILENAME = "pending-save.json";
export const RESTORE_MARKER_FILENAME = "restore.json";
export const MOUNTS_INDEX_FILENAME = "mounts.json";

export interface WorktreeChainMarker {
	readonly version: 2;
	readonly worktreeId: string;
	readonly chain: string;
	readonly storageUrl?: string;
	readonly generation: number;
	readonly snapshotId: string;
	readonly manifestSha256: string;
	readonly baseId: string;
	readonly baseRawSha256: string;
	readonly imagePath: string;
	readonly mountPoint: string;
	readonly imageFormat: WorktreeImageFormat;
	readonly imageBytes: number;
	readonly engine?: BlockdiffActiveEngine;
	readonly lastRawBdiffSha256?: string;
	readonly imageStamp?: BackingFileStatStamp;
	/**
	 * Digest of the mounted worktree's listing while it held exactly this generation's content (see
	 * worktree-changes.ts), with the moment that content was fixed in `worktreeListingFixedAt`. Absent when Atomic
	 * could not be sure of that.
	 */
	readonly worktreeListingDigest?: string;
	readonly worktreeListingFixedAt?: ClockReading;
	/**
	 * Set instead of the two fields above when the listing of the generation `snapshotId` names is still read in the
	 * background, from a private copy nothing writes (one a restore or init made right before its mount, or the copy a
	 * save paused the worktree for): the listing lands in the worktree's `background-listing-READ_ID.json` (see
	 * {@link recordedListingOf}).
	 */
	readonly backgroundListing?: { readonly snapshotId: string; readonly readId: string };
	/**
	 * The generation the image file itself holds: set when Atomic wrote it (init and restore) or diffed it in place (a
	 * save without a mount helper). A save through a mount helper reads the helper's copy, which may live elsewhere,
	 * so it keeps the earlier value. Absent when unknown.
	 */
	readonly imageGeneration?: number;
	readonly updatedAt: string;
}

export interface WorktreeRestoreMarker {
	readonly version: 2;
	readonly chain: string;
	readonly snapshotId: string;
	readonly generation: number;
	/** The image path this restore replaces. A marker without it, or for another path, permits nothing. */
	readonly targetImagePath?: string;
	readonly backupImagePath?: string;
	/**
	 * `"staged"`: written before unmount/dirty checks; nothing at the target has moved.
	 * `"swapping"`: written immediately before renaming the live target image to backup / installing staged.
	 * `"installed"`: the restored image sits at the target, the image it replaced (if any) at `backupImagePath`.
	 * No phase authorizes bypassing dirty guards.
	 */
	readonly phase?: "staged" | "swapping" | "installed";
	/** The image moved aside to `backupImagePath`, as it was right before the move. */
	readonly originalStamp?: BackingFileStatStamp;
	/** Whether that image matched the worktree's last clean save when it was moved aside. */
	readonly originalClean?: boolean;
	/** The restored image right after it was put in place, marked clean before anything mounted it. */
	readonly installedStamp?: BackingFileStatStamp;
	readonly startedAt: string;
}

interface MountsIndexFile {
	readonly version: 1;
	readonly byMountPoint: Record<string, string>;
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
	await ensurePrivateStateFolder(dirname(filePath));
	const tmp = join(dirname(filePath), `.atomic-marker-${await tempOwnerName()}-${randomUUID()}.tmp`);
	const bytes = new TextEncoder().encode(`${JSON.stringify(payload, null, 2)}\n`);
	const handle = await open(tmp, "wx", 0o600);
	try {
		await handle.writeFile(bytes);
		await handle.sync();
	} catch (error) {
		await handle.close().catch(() => {});
		await unlink(tmp).catch(() => {});
		throw error;
	}
	await handle.close();
	await rename(tmp, filePath);
}

function withoutWindowsDevicePrefix(path: string): string {
	if (path.startsWith("\\\\?\\UNC\\")) return `\\\\${path.slice(8)}`;
	return path.startsWith("\\\\?\\") ? path.slice(4) : path;
}

/**
 * The spelling of a worktree folder its identity comes from: links and aliases resolved through the real path of
 * the folder (on Windows, of its parent: a folder with a volume mounted on it resolves to the volume), Windows'
 * `\\?\` prefix removed. For a folder that doesn't exist yet, the nearest existing parent is resolved.
 */
export async function canonicalWorktreePath(folder: string): Promise<string> {
	const absolute = resolve(withoutWindowsDevicePrefix(folder));
	const missing: string[] = process.platform === "win32" ? [basename(absolute)] : [];
	let existing = process.platform === "win32" ? dirname(absolute) : absolute;
	for (;;) {
		try {
			return join(withoutWindowsDevicePrefix(await realpath(existing)), ...missing);
		} catch {
			const parent = dirname(existing);
			if (parent === existing) return absolute;
			missing.unshift(basename(existing));
			existing = parent;
		}
	}
}

/**
 * Stable directory identifier for a worktree folder, from its canonical path (`canonicalWorktreePath`). Letter
 * case is folded on Windows and macOS, and Unicode normalization on macOS, as their filesystems do by default.
 */
export function worktreeIdForMountPoint(mountPoint: string): string {
	let key = resolve(withoutWindowsDevicePrefix(mountPoint));
	if (process.platform === "win32") key = key.toUpperCase();
	if (process.platform === "darwin") key = key.normalize("NFD").toUpperCase();
	return `wt-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

export function worktreeStateDir(imageDir: string, worktreeId: string): string {
	if (!WORKTREE_ID_PATTERN.test(worktreeId)) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Invalid worktree state identifier "${worktreeId}".`,
			retryable: false,
		});
	}
	return join(resolve(imageDir), worktreeId);
}

export function chainMarkerPath(stateDir: string): string {
	return join(stateDir, CHAIN_MARKER_FILENAME);
}

export function pendingSaveMarkerPath(stateDir: string): string {
	return join(stateDir, PENDING_SAVE_MARKER_FILENAME);
}

export function restoreMarkerPath(stateDir: string): string {
	return join(stateDir, RESTORE_MARKER_FILENAME);
}

/**
 * Checks the image folder and a worktree's state folder before a marker in them is trusted. False when either is
 * missing: a reader then reads nothing, since a folder created after this check (by anyone who can write a folder
 * above it, even a sticky one such as /tmp) would not have been checked.
 */
async function assertPrivateMarkerFolders(stateDir: string): Promise<boolean> {
	return (await assertPrivateStateFolder(dirname(resolve(stateDir)))) && (await assertPrivateStateFolder(stateDir));
}

/** Creates the image folder and a worktree's state folder private when missing, and checks both before a marker is written. */
async function ensurePrivateMarkerFolders(stateDir: string): Promise<void> {
	await ensurePrivateStateFolder(stateDir);
	await assertPrivateMarkerFolders(stateDir);
}

export async function readMountsIndex(imageDir: string): Promise<Record<string, string>> {
	if (!(await assertPrivateStateFolder(imageDir))) return {};
	try {
		const raw = await readFile(join(imageDir, MOUNTS_INDEX_FILENAME), "utf8");
		const parsed = JSON.parse(raw) as Partial<MountsIndexFile>;
		if (parsed.version === 1 && parsed.byMountPoint && typeof parsed.byMountPoint === "object") {
			const safe: Record<string, string> = {};
			for (const [mountKey, wtId] of Object.entries(parsed.byMountPoint)) {
				if (typeof wtId === "string" && WORKTREE_ID_PATTERN.test(wtId)) {
					safe[mountKey] = wtId;
				}
			}
			return safe;
		}
	} catch {
		// Index absent or corrupt.
	}
	return {};
}

/** What a mount helper accepts as an image ID, a slot or a chain: lowercase letters, digits and dashes, not starting with a dash. */
export const MOUNT_HELPER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/u;

/** The mount helper settings that decide how a worktree folder is identified. */
export interface WorktreeIdentitySettings {
	readonly mountHelper?: string;
	readonly mountHelperSlotDir?: string;
}

/**
 * The slot `<slot>` a folder `<slotDir>/<slot>.root` names, by its spelling alone; `undefined` for any other folder.
 * The folder itself is never read, created or resolved: the mount helper owns it.
 */
export function mountHelperSlotIn(slotDir: string | undefined, mountPoint: string): string | undefined {
	if (slotDir === undefined) return undefined;
	const folder = resolve(mountPoint);
	if (dirname(folder) !== resolve(slotDir)) return undefined;
	const name = basename(folder);
	const slot = name.endsWith(".root") ? name.slice(0, -".root".length) : "";
	return MOUNT_HELPER_ID.test(slot) ? slot : undefined;
}

/** The slot a worktree folder is in under a mount helper (see `mountHelperSlotIn`); `undefined` without one. */
export function mountHelperSlotOf(
	mountPoint: string,
	settings: WorktreeIdentitySettings | undefined,
): string | undefined {
	return settings?.mountHelper ? mountHelperSlotIn(settings.mountHelperSlotDir, mountPoint) : undefined;
}

/** Stable directory identifier for the worktree a mount helper keeps in `slot`. */
export function worktreeIdForHelperSlot(slot: string): string {
	return `wt-${createHash("sha256").update(`mount-helper-slot\0${slot}`).digest("hex").slice(0, 24)}`;
}

export async function registerMountBinding(
	imageDir: string,
	mountPoint: string,
	worktreeId: string,
	settings?: WorktreeIdentitySettings,
): Promise<void> {
	if (!WORKTREE_ID_PATTERN.test(worktreeId)) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Invalid worktree state identifier "${worktreeId}".`,
			retryable: false,
		});
	}
	const index = await readMountsIndex(imageDir);
	const key =
		mountHelperSlotOf(mountPoint, settings) !== undefined
			? resolve(mountPoint)
			: await canonicalWorktreePath(mountPoint);
	if (index[key] === worktreeId) return;
	index[key] = worktreeId;
	await writeJsonAtomic(join(imageDir, MOUNTS_INDEX_FILENAME), { version: 1, byMountPoint: index });
}

/**
 * The state folder of the worktree at `mountPoint`. Under a mount helper, a folder in the helper's slots folder is
 * identified by its slot name alone, without reading or resolving the folder; any other folder by its canonical path.
 */
export async function resolveWorktreeStateDir(
	imageDir: string,
	mountPoint: string,
	settings?: WorktreeIdentitySettings,
): Promise<{
	readonly worktreeId: string;
	readonly stateDir: string;
}> {
	// Always derive the slot deterministically from `mountPoint` so a tampered `mounts.json`
	// can never redirect one worktree into another worktree's state directory.
	const slot = mountHelperSlotOf(mountPoint, settings);
	const worktreeId =
		slot !== undefined
			? worktreeIdForHelperSlot(slot)
			: worktreeIdForMountPoint(await canonicalWorktreePath(mountPoint));
	return { worktreeId, stateDir: worktreeStateDir(imageDir, worktreeId) };
}

export async function readChainMarker(stateDir: string): Promise<WorktreeChainMarker | undefined> {
	if (!(await assertPrivateMarkerFolders(stateDir))) return undefined;
	try {
		const raw = await readFile(chainMarkerPath(stateDir), "utf8");
		const parsed = JSON.parse(raw) as Partial<WorktreeChainMarker>;
		if (
			parsed.version === 2 &&
			typeof parsed.chain === "string" &&
			typeof parsed.generation === "number" &&
			Number.isSafeInteger(parsed.generation) &&
			parsed.generation >= 0 &&
			typeof parsed.snapshotId === "string" &&
			typeof parsed.baseId === "string" &&
			typeof parsed.baseRawSha256 === "string" &&
			SHA256_HEX_PATTERN.test(parsed.baseRawSha256) &&
			(parsed.manifestSha256 === "" ||
				(typeof parsed.manifestSha256 === "string" && SHA256_HEX_PATTERN.test(parsed.manifestSha256))) &&
			typeof parsed.imagePath === "string"
		) {
			return parsed as WorktreeChainMarker;
		}
		return undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw error;
	}
}

/** What a listing read in the background found, for the read it belongs to. */
interface BackgroundListingFile {
	readonly version: 1;
	readonly snapshotId: string;
	readonly readId: string;
	readonly digest: string;
	readonly fixedAt: ClockReading;
}

const BACKGROUND_LISTING_PREFIX = "background-listing-";
const READ_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The file that keeps what the background read `readId` found: one per read, so a late read never replaces another's. */
function backgroundListingPath(stateDir: string, readId: string): string {
	return join(stateDir, `${BACKGROUND_LISTING_PREFIX}${readId}.json`);
}

/** Listing reads in the background that this process started and that haven't settled yet, by state folder and read. */
const listingReadsInFlight = new Map<
	string,
	{ readonly settled: Promise<RecordedListing | undefined>; readonly cancel: () => void }
>();

function listingReadKey(stateDir: string, readId: string): string {
	return `${resolve(stateDir)}\0${readId}`;
}

/** Background reads in this process whose marker a newer chain marker replaced: what they find is never kept. */
const retiredListingReads = new Set<string>();

/**
 * Keeps what `read` resolves to (the listing of generation `snapshotId`, read in the background as read `readId`) as
 * that generation's recorded listing: in this process while it runs, then in the worktree's
 * `background-listing-READ_ID.json`, which writing the chain marker that replaces this read's marker removes.
 * A read that finds nothing to record, or that a save stopped, records nothing. Call it before writing the chain marker
 * that names the read.
 */
export function recordBackgroundListing(
	stateDir: string,
	snapshotId: string,
	readId: string,
	read: Promise<RecordedListing | undefined>,
	cancel: () => void = () => {},
): void {
	const key = listingReadKey(stateDir, readId);
	let cancelled = false;
	const settled: Promise<RecordedListing | undefined> = read
		.then(async (recorded) => {
			// A read stopped by a save records nothing: the save records the listing of its own copy instead. Nor does one
			// whose marker was replaced meanwhile: its file would only be left behind.
			if (recorded === undefined || cancelled || retiredListingReads.has(key)) return undefined;
			const file: BackgroundListingFile = { version: 1, snapshotId, readId, ...recorded };
			await ensurePrivateMarkerFolders(stateDir);
			await writeJsonAtomic(backgroundListingPath(stateDir, readId), file);
			if (retiredListingReads.has(key)) {
				await unlink(backgroundListingPath(stateDir, readId)).catch(() => {});
				return undefined;
			}
			return recorded;
		})
		.catch(() => undefined)
		.finally(() => {
			if (listingReadsInFlight.get(key)?.settled === settled) listingReadsInFlight.delete(key);
			retiredListingReads.delete(key);
		});
	listingReadsInFlight.set(key, {
		settled,
		cancel: () => {
			cancelled = true;
			cancel();
		},
	});
}

/**
 * Waits until every listing read this process runs in the background has settled and kept what it found. A process
 * that ends while one still runs loses that listing, and the next save of the worktree then runs in full.
 */
export async function settleListingReads(): Promise<void> {
	while (listingReadsInFlight.size > 0) {
		await Promise.all([...listingReadsInFlight.values()].map((read) => read.settled));
	}
}

/** The chain marker fields that record a generation's listing. */
export type ListingMarkerFields = Pick<
	WorktreeChainMarker,
	"worktreeListingDigest" | "worktreeListingFixedAt" | "backgroundListing"
>;

/**
 * The chain marker fields that record `listing` for the generation `snapshotId` names: the listing itself once read, or,
 * while it is still read in the background (`inBackground`), the read it belongs to (see {@link recordBackgroundListing}).
 */
export async function listingFieldsForMarker(
	stateDir: string,
	snapshotId: string,
	listing: Promise<RecordedListing | undefined>,
	options: { readonly inBackground: boolean; readonly cancel?: () => void },
): Promise<ListingMarkerFields> {
	if (options.inBackground) {
		const readId = randomUUID();
		recordBackgroundListing(stateDir, snapshotId, readId, listing, options.cancel);
		return { backgroundListing: { snapshotId, readId } };
	}
	const recorded = await listing;
	return recorded === undefined
		? {}
		: { worktreeListingDigest: recorded.digest, worktreeListingFixedAt: recorded.fixedAt };
}

/**
 * The listing a check compares the mounted worktree with for the generation `marker` records: the one its save, init
 * or restore recorded, including one a restore or init read in the background. While this process still reads that one,
 * the check waits for it, or with `whileRead: "stop"` (a save, which records the listing of its own copy instead) stops
 * the read and gets `undefined`. `undefined` when there is none or the marker's fields aren't well formed, so the check
 * keeps its stricter rule.
 */
export async function recordedListingOf(
	stateDir: string,
	marker: WorktreeChainMarker | undefined,
	options: { readonly whileRead?: "wait" | "stop" } = {},
): Promise<RecordedListing | undefined> {
	if (marker === undefined) return undefined;
	const digest: unknown = marker.worktreeListingDigest;
	const fixedAt: unknown = marker.worktreeListingFixedAt;
	if (digest !== undefined && digest !== null) {
		return typeof digest === "string" && SHA256_HEX_PATTERN.test(digest) && isClockReading(fixedAt)
			? { digest, fixedAt }
			: undefined;
	}
	const atMount: unknown = marker.backgroundListing;
	if (atMount === null || typeof atMount !== "object") return undefined;
	const { snapshotId, readId } = atMount as Partial<Record<"snapshotId" | "readId", unknown>>;
	if (snapshotId !== marker.snapshotId || typeof readId !== "string" || !READ_ID_PATTERN.test(readId))
		return undefined;
	const inFlight = listingReadsInFlight.get(listingReadKey(stateDir, readId));
	if (inFlight !== undefined) {
		if (options.whileRead !== "stop") return await inFlight.settled;
		inFlight.cancel();
		return undefined;
	}
	if (!(await assertPrivateStateFolder(dirname(resolve(stateDir)))) || !(await assertPrivateStateFolder(stateDir))) {
		return undefined;
	}
	let file: Partial<Record<keyof BackgroundListingFile, unknown>> | null;
	try {
		file = JSON.parse(await readFile(backgroundListingPath(stateDir, readId), "utf8")) as typeof file;
	} catch {
		return undefined;
	}
	if (
		file === null ||
		typeof file !== "object" ||
		file.version !== 1 ||
		file.snapshotId !== snapshotId ||
		file.readId !== readId ||
		typeof file.digest !== "string" ||
		!SHA256_HEX_PATTERN.test(file.digest) ||
		!isClockReading(file.fixedAt)
	) {
		return undefined;
	}
	return { digest: file.digest, fixedAt: file.fixedAt };
}

/**
 * How old a background listing file that no chain marker names must be before writing a marker removes it: far longer
 * than any read takes, so a file a read just wrote for a marker about to be written is never taken for a leftover.
 */
const ORPHAN_LISTING_AGE_MS = 60 * 60 * 1000;

export async function writeChainMarker(stateDir: string, marker: WorktreeChainMarker): Promise<void> {
	await ensurePrivateMarkerFolders(stateDir);
	const previous = await readChainMarker(stateDir).catch(() => undefined);
	await writeJsonAtomic(chainMarkerPath(stateDir), marker);
	const current: unknown = marker.backgroundListing?.readId;
	// Nothing is removed while a marker that may name a listing can't be read: it could name the one removed.
	const named = await listingReadsNamed(stateDir);
	if (named === undefined) return;
	// The listing the replaced marker named is retired once the new marker is in place (until then, say when a save
	// fails before it writes its marker, it stays current), and a read of this process still running for it keeps nothing.
	// A save stopped between writing the chain marker and clearing its pending marker leaves both naming one listing:
	// that listing stays while the pending marker names it, and a later write's sweep removes it once nothing does.
	const previousRead: unknown = previous?.backgroundListing?.readId;
	if (
		typeof previousRead === "string" &&
		READ_ID_PATTERN.test(previousRead) &&
		previousRead !== current &&
		!named.has(previousRead)
	) {
		if (listingReadsInFlight.has(listingReadKey(stateDir, previousRead))) {
			retiredListingReads.add(listingReadKey(stateDir, previousRead));
		}
		await unlink(backgroundListingPath(stateDir, previousRead)).catch(() => {});
	}
	// A read in another process that ended after its marker was replaced leaves a file nothing reads: one that old, which
	// neither marker names, is removed. Only a save, restore or init that holds the worktree's lock writes either marker,
	// so they can't change while this runs.
	const names = await readdir(stateDir).catch(() => [] as string[]);
	for (const name of names) {
		if (!name.startsWith(BACKGROUND_LISTING_PREFIX) || !name.endsWith(".json")) continue;
		const readId = name.slice(BACKGROUND_LISTING_PREFIX.length, -".json".length);
		if (!READ_ID_PATTERN.test(readId) || readId === current || named.has(readId)) continue;
		const st = await lstat(join(stateDir, name)).catch(() => undefined);
		if (st === undefined || !st.isFile() || Date.now() - st.mtimeMs < ORPHAN_LISTING_AGE_MS) continue;
		await unlink(join(stateDir, name)).catch(() => {});
	}
}

/**
 * The background listing reads the pending save marker and the chain marker name, read from their files as they are
 * (a marker that is otherwise malformed may still name one); `undefined` when either file exists but can't be read or
 * parsed, or the state folder isn't private, so a cleanup can't tell which listings are still named.
 */
async function listingReadsNamed(stateDir: string): Promise<Set<string> | undefined> {
	if (!(await assertPrivateMarkerFolders(stateDir))) return undefined;
	const named = new Set<string>();
	for (const path of [pendingSaveMarkerPath(stateDir), chainMarkerPath(stateDir)]) {
		let raw: string;
		try {
			raw = await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
			return undefined;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return undefined;
		}
		if (parsed === null || typeof parsed !== "object") return undefined;
		const listing: unknown = (parsed as { backgroundListing?: unknown }).backgroundListing;
		if (listing === undefined || listing === null) continue;
		if (typeof listing !== "object") return undefined;
		const readId: unknown = (listing as { readId?: unknown }).readId;
		if (typeof readId !== "string") return undefined;
		named.add(readId);
	}
	return named;
}

export async function readPendingSaveMarker(stateDir: string): Promise<WorktreeChainMarker | undefined> {
	if (!(await assertPrivateMarkerFolders(stateDir))) return undefined;
	try {
		const raw = await readFile(pendingSaveMarkerPath(stateDir), "utf8");
		const parsed = JSON.parse(raw) as Partial<WorktreeChainMarker>;
		if (
			parsed.version === 2 &&
			typeof parsed.chain === "string" &&
			typeof parsed.generation === "number" &&
			Number.isSafeInteger(parsed.generation) &&
			parsed.generation >= 1 &&
			typeof parsed.snapshotId === "string" &&
			parsed.snapshotId.length > 0 &&
			typeof parsed.manifestSha256 === "string" &&
			SHA256_HEX_PATTERN.test(parsed.manifestSha256) &&
			typeof parsed.baseId === "string" &&
			typeof parsed.baseRawSha256 === "string" &&
			SHA256_HEX_PATTERN.test(parsed.baseRawSha256) &&
			typeof parsed.imagePath === "string"
		) {
			return parsed as WorktreeChainMarker;
		}
		return undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		return undefined;
	}
}

export async function writePendingSaveMarker(stateDir: string, marker: WorktreeChainMarker): Promise<void> {
	await ensurePrivateMarkerFolders(stateDir);
	await writeJsonAtomic(pendingSaveMarkerPath(stateDir), marker);
}

export async function clearPendingSaveMarker(stateDir: string): Promise<void> {
	try {
		await unlink(pendingSaveMarkerPath(stateDir));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		// EPERM means the process exists but belongs to another user; ESRCH means dead.
		return code === "EPERM";
	}
}

let ownerTag: Promise<string> | undefined;

/**
 * Eight hex characters for this machine and its process ID space: on Linux its machine ID, host name and PID
 * namespace, elsewhere its host name. Temporary names carry it after the process ID that made them, so a sweep judges
 * a process ID only where that ID names the same process: never for a file another machine sharing a network folder,
 * or another container sharing a volume, is still writing.
 */
export function tempOwnerTag(): Promise<string> {
	ownerTag ??= (async () => {
		const parts = [hostname()];
		if (process.platform === "linux") {
			parts.push(
				await readFile("/etc/machine-id", "utf8").then(
					(id) => id.trim(),
					() => "",
				),
			);
			parts.push(await readlink("/proc/self/ns/pid").catch(() => ""));
		}
		return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 8);
	})();
	return ownerTag;
}

/** What follows a temporary name's prefix for the files this process makes: `<process ID>-<owner tag>`. */
export async function tempOwnerName(): Promise<string> {
	return `${process.pid}-${await tempOwnerTag()}`;
}

/**
 * Reclaims temporary files and folders (`<prefix><pid>-<owner tag>-...`) that a killed save, restore or download left,
 * when the process that made them ran on this machine in this process ID space and is no longer running. Entries made
 * elsewhere, or named without an owner tag, are never removed: their process can't be judged from here.
 */
/** What a sweep of temporary entries may do beyond removing them. */
export interface StaleSweepOptions {
	/** Leaves a stale entry in place when it answers true, for example while a volume is still mounted in it. */
	readonly keep?: (path: string) => Promise<boolean>;
	/**
	 * Detaches what a killed process left attached in the listing staging folder `staging` (see
	 * LISTING_STAGING_PREFIX), before the sweep removes the folder piece by piece.
	 */
	readonly reclaimStaleAttach?: (staging: string) => Promise<void>;
}

export async function sweepStalePidTempEntries(
	dir: string,
	prefix: string | readonly string[],
	options: StaleSweepOptions = {},
): Promise<void> {
	const prefixes = typeof prefix === "string" ? [prefix] : prefix;
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return;
	}
	const tag = await tempOwnerTag();
	const realDir = await realpath(dir).catch(() => resolve(dir));
	for (const name of names) {
		const matched = prefixes.find((candidate) => name.startsWith(candidate));
		if (matched === undefined) continue;
		const match = name.slice(matched.length).match(/^(\d+)-([0-9a-f]{8})-/u);
		if (!match || match[2] !== tag) continue;
		const pid = Number(match[1]);
		if (isProcessAlive(pid)) continue;
		if (options.keep !== undefined && (await options.keep(join(dir, name)))) continue;
		if (matched === MOUNT_STAGING_PREFIX || matched === LISTING_STAGING_PREFIX) {
			// Only a real folder of this account that no other account can change is entered: a link, or a folder someone
			// else could put a link in, would point the removals below at another folder.
			if (!(await isOwnPrivateFolder(join(dir, name)))) continue;
		}
		if (matched === MOUNT_STAGING_PREFIX) {
			// A folder a copy was mounted in is only ever removed folder by folder: removing one that still holds a
			// mount fails instead of reaching into the copy. The copy a killed process (or a failed unmount) left mounted
			// there is detached first.
			await options.reclaimStaleAttach?.(join(dir, name)).catch(() => {});
			try {
				await rmdir(join(dir, name, "mnt"));
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") continue;
			}
			await unlink(listingStagingImageRecord(join(dir, name))).catch(() => {});
			await rmdir(join(dir, name)).catch(() => {});
			continue;
		}
		if (matched === LISTING_STAGING_PREFIX) {
			await options.reclaimStaleAttach?.(join(dir, name)).catch(() => {});
			await removeListingStaging(join(dir, name));
			continue;
		}
		// Read right before removing: without the list of mounts nothing shows that the entry holds no mounted copy.
		const mountPoints = process.platform === "linux" ? await readLinuxMountPoints().catch(() => undefined) : [];
		if (mountPoints === undefined) continue;
		const entry = join(realDir, name);
		if (mountPoints.some((mountPoint) => mountPoint === entry || mountPoint.startsWith(`${entry}${sep}`))) continue;
		await rm(join(dir, name), { recursive: true, force: true }).catch(() => {});
	}
}

/** The prefix of the private folders a save mounts a copy of a worktree image in to replay its log. */
const MOUNT_STAGING_PREFIX = ".atomic-logclean-";

/** Whether `path` is a real folder (not a link) of this account that no other account can write. */
async function isOwnPrivateFolder(path: string): Promise<boolean> {
	const st = await lstat(path).catch(() => undefined);
	if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) return false;
	if (process.platform === "win32") return true;
	return st.uid === process.getuid?.() && (st.mode & 0o022) === 0;
}

/**
 * The prefix of the private folders beside a worktree image where Atomic attaches an image read-only to read its file
 * listing: the volume at `mnt`, below the private folder so no other account reaches its files whatever the volume's own
 * permissions say, the private copy it attaches, if any, at `copy.img`, and the path of the image it attaches in `image`.
 */
export const LISTING_STAGING_PREFIX = ".atomic-listing-";

/** Where a listing staging folder (see {@link LISTING_STAGING_PREFIX}) attaches its volume. */
export function listingStagingMountFolder(staging: string): string {
	return join(staging, "mnt");
}

/** Where a listing staging folder (see {@link LISTING_STAGING_PREFIX}) keeps its private copy of an image. */
export function listingStagingCopy(staging: string): string {
	return join(staging, "copy.img");
}

/**
 * The file in a listing staging folder (see {@link LISTING_STAGING_PREFIX}) that names the image file attached at its
 * `mnt`, written before the attach: the only image a later sweep may detach there.
 */
export function listingStagingImageRecord(staging: string): string {
	return join(staging, "image");
}

/**
 * Removes a listing staging folder piece by piece, and only once its `mnt` folder can be removed: a folder that still
 * holds an attached volume can't, so the copy attached there and the folder stay for a later attempt. `true` when
 * nothing is attached there any more.
 */
export async function removeListingStaging(staging: string): Promise<boolean> {
	try {
		await rmdir(listingStagingMountFolder(staging));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return false;
	}
	await unlink(listingStagingCopy(staging)).catch(() => {});
	await unlink(listingStagingImageRecord(staging)).catch(() => {});
	await rmdir(staging).catch(() => {});
	return true;
}

/**
 * The mount points `/proc/self/mountinfo` lists. Throws when it can't be read or lists none (every Linux system has a
 * root mount), so a caller never mistakes a missing list for "nothing is mounted".
 */
export async function readLinuxMountPoints(): Promise<string[]> {
	const mountInfo = await readFile("/proc/self/mountinfo", "utf8");
	const mountPoints = mountInfo
		.split("\n")
		.map((line) => line.split(" ")[4])
		.filter((field): field is string => field !== undefined && field !== "")
		.map((field) =>
			field.replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8))),
		);
	if (mountPoints.length === 0) throw new Error("/proc/self/mountinfo lists no mounts");
	return mountPoints;
}

const IMAGE_TEMP_PREFIXES = [
	".atomic-clone-",
	".atomic-checkpoint-",
	".atomic-mkfs-",
	".atomic-clean-",
	".atomic-copy-probe-",
	MOUNT_STAGING_PREFIX,
	LISTING_STAGING_PREFIX,
	".atomic-marker-",
	".atomic-fscheck-",
] as const;

/**
 * Removes the temporary images and marker files a killed process left beside a worktree image: clone, checkpoint,
 * mkfs, clean, log-cleaning and file-system-check images, quick-copy probes and half-written markers. Only entries
 * whose process ID is no longer running.
 */
export async function sweepStaleImageTempFiles(
	dirs: readonly string[],
	options: StaleSweepOptions = {},
): Promise<void> {
	for (const dir of new Set(dirs)) {
		await sweepStalePidTempEntries(dir, IMAGE_TEMP_PREFIXES, options);
	}
}

/**
 * Removes what killed saves, restores and forks left in every worktree folder under `imageDir`, not only the one the
 * caller works on: a killed save in one worktree must not hold its checkpoint copy (a full image) until that same
 * worktree is saved again. Covers the image temp files, staged restore images, and the save, restore and fork scratch
 * folders. Only entries whose process ID is no longer running; images a restore moved aside are never touched.
 */
export async function sweepStaleWorktreeFolders(imageDir: string, options: StaleSweepOptions = {}): Promise<void> {
	const root = resolve(imageDir);
	// Only an image folder no other account can change is swept: in a shared one, a worktree-named link another
	// account put there would point the sweep at any folder of yours.
	if (!(await assertPrivateStateFolder(root))) return;
	let names: string[];
	try {
		names = await readdir(root);
	} catch {
		return;
	}
	await sweepStaleImageTempFiles([root], options);
	await sweepStalePidTempEntries(join(root, ".atomic-fork-tmp"), "fork-");
	for (const name of names) {
		if (!WORKTREE_ID_PATTERN.test(name)) continue;
		const folder = join(root, name);
		// Only a worktree folder that is itself private: a link, or a folder another account can write, is never entered.
		if (!(await assertPrivateStateFolder(folder).catch(() => false))) continue;
		await sweepStalePidTempEntries(
			folder,
			[...IMAGE_TEMP_PREFIXES, ".atomic-restore-stage-", ".atomic-restore-discard-"],
			options,
		);
		await sweepStalePidTempEntries(join(folder, ".atomic-save-tmp"), "save-");
		await sweepStalePidTempEntries(join(folder, ".atomic-restore-tmp"), "wake-");
	}
}

export async function readRestoreMarker(stateDir: string): Promise<WorktreeRestoreMarker | undefined> {
	if (!(await assertPrivateMarkerFolders(stateDir))) return undefined;
	try {
		const raw = await readFile(restoreMarkerPath(stateDir), "utf8");
		const parsed = JSON.parse(raw) as Partial<WorktreeRestoreMarker>;
		if (
			parsed.version === 2 &&
			typeof parsed.chain === "string" &&
			typeof parsed.snapshotId === "string" &&
			typeof parsed.generation === "number"
		) {
			return parsed as WorktreeRestoreMarker;
		}
		return {
			version: 2,
			chain: "",
			snapshotId: "",
			generation: 0,
			startedAt: new Date(0).toISOString(),
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw error;
	}
}

export async function writeRestoreMarker(stateDir: string, marker: WorktreeRestoreMarker): Promise<void> {
	await ensurePrivateMarkerFolders(stateDir);
	await writeJsonAtomic(restoreMarkerPath(stateDir), marker);
}

export async function clearRestoreMarker(stateDir: string): Promise<void> {
	try {
		await unlink(restoreMarkerPath(stateDir));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
}
