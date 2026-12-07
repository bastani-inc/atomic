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
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sleepFor } from "@bastani/atomic-timers";
import type { BackingFileStatStamp } from "./image-platform.js";
import { assertPrivateStateFolder, ensurePrivateStateFolder } from "./private-state.js";
import { type BlockdiffActiveEngine, isSnapshotError, SnapshotError, type WorktreeImageFormat } from "./types.js";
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
export const RESTORE_FILES_MARKER_FILENAME = "restore-files.json";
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
	 * The content digest the host's mount controller or mount helper gave for the image right after a save left it
	 * detached (see SnapshotMountController.imageDigest). Only for an image a host owns.
	 */
	readonly imageDigest?: string;
	/**
	 * Digest of the listing of exactly this generation's content (see worktree-changes.ts: with Atomic's own mount on
	 * macOS and Windows read from the image attached read-only, otherwise from the mounted worktree right after the
	 * content was fixed), with the moment that content was fixed in `worktreeListingFixedAt`. Absent when Atomic could
	 * not be sure of that, for a mount helper's slot.
	 */
	readonly worktreeListingDigest?: string;
	readonly worktreeListingFixedAt?: ClockReading;
	/**
	 * The generation the image file itself holds: set when Atomic wrote it (init and restore) or diffed it in place (a
	 * save without a mount helper). A save through a mount helper reads the helper's copy, which may live elsewhere,
	 * so it keeps the earlier value. Absent when unknown.
	 */
	readonly imageGeneration?: number;
	/**
	 * Whether the worktree was left mounted when this marker's stamp was recorded (`true` on init, restore, and
	 * mounted saves; `false` on a release save that detached first or an explicit unmounted image save). When `true`
	 * and the worktree is later unmounted with a moved image stamp, `snapshotHead` reports that it can't tell whether
	 * files changed instead of claiming the image was edited.
	 */
	readonly savedWhileMounted?: boolean;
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
	/** For an image a host owns: the content digest its host gave for that image right before it was moved aside. */
	readonly originalDigest?: string;
	/** `true` when this restore was invoked with `force: true` (explicitly authorizing discarding `backupImagePath`). */
	readonly forced?: true;
	/** The restored image right after it was put in place, marked clean before anything mounted it. */
	readonly installedStamp?: BackingFileStatStamp;
	/** For an image a host owns: the content digest its host gave for the restored image before anything mounted it. */
	readonly installedDigest?: string;
	/**
	 * `true` when this restore attaches the image as a virtual machine's disk (`attach-disk`): a mount helper may hold
	 * the disk it placed, so no later restore at this path detaches or deletes it on its own.
	 */
	readonly attachedDisk?: true;
	/**
	 * The mount helper the restore went through, as it resolved it: its socket and its images folder. Only that helper can
	 * say whether it holds the image the restore placed, so a later restore's advice names it, never its own helper.
	 */
	readonly mountHelper?: { readonly socket: string; readonly imageDir?: string };
	/**
	 * Where a rollback whose publish failed moves the restored image it couldn't show untouched, recorded before the
	 * move: a later restore names that file instead of going on without it.
	 */
	readonly keptImagePath?: string;
	/**
	 * Private `.atomic-restore-hold-` holding path recorded before moving `backupImagePath` there for disposal:
	 * if a stop or failure leaves the file at this holding path, retry identifies it for inspection without
	 * moving or deleting it automatically.
	 */
	readonly holdBackupPath?: string;
	readonly startedAt: string;
}

interface MountsIndexFile {
	readonly version: 1;
	readonly byMountPoint: Record<string, string>;
}

/** Transient Windows file-sharing errnos reported while another program (e.g. an AV/EDR scan or indexer) holds a file. */
const WINDOWS_SHARING_ERROR_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
/** Backoff delays (~2 s total across 8 attempts) for retrying transient Windows sharing refusals on marker/copy files. */
const WINDOWS_SHARING_RETRY_DELAYS_MS: readonly number[] = [15, 30, 60, 120, 250, 500, 1000];

function windowsSharingErrorCode(error: unknown): string | undefined {
	if (process.platform !== "win32") return undefined;
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" && WINDOWS_SHARING_ERROR_CODES.has(code) ? code : undefined;
}

/**
 * Retries `operation` briefly on Windows when another program temporarily holds `filePath` open (`EPERM`, `EBUSY`, or
 * `EACCES`). On exhaustion, throws a retryable `SnapshotError` (`code: "io"`) instead of letting callers misreport the
 * refusal as a missing file or binding. Elsewhere, and on any other error, `operation` runs once and rethrows verbatim.
 */
export async function retryWindowsSharingError<T>(
	operation: () => Promise<T>,
	filePath: string,
	action: string,
	signal?: AbortSignal,
): Promise<T> {
	for (let attempt = 0; ; attempt += 1) {
		signal?.throwIfAborted();
		try {
			return await operation();
		} catch (error) {
			const code = windowsSharingErrorCode(error);
			if (code === undefined) throw error;
			const delay = WINDOWS_SHARING_RETRY_DELAYS_MS[attempt];
			if (delay === undefined) {
				throw new SnapshotError({
					code: "io",
					message:
						`Windows didn't let Atomic ${action} "${filePath}" (${code}): another program kept it open ` +
						`for more than 2 seconds. Run the command again.`,
					retryable: true,
					cause: error,
				});
			}
			await sleepFor(delay, signal ? { signal } : undefined);
		}
	}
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
	try {
		await retryWindowsSharingError(() => rename(tmp, filePath), filePath, "replace");
	} catch (error) {
		// What didn't take its place goes: it may hold a secret, such as a disk's attachment token.
		await unlink(tmp).catch(() => {});
		throw error;
	}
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

/** The file in a worktree's state folder that binds its kept checkpoint clones to the head they belong to. */
export const CHECKPOINT_BINDING_FILENAME = "checkpoint.json";

/** Exact backing-file stamp of a bound kept copy, stored as decimal strings to preserve 64-bit values across JSON. */
export interface CheckpointCloneFileStamp {
	readonly dev: string;
	readonly ino: string;
	readonly size: string;
	readonly mtimeNs: string;
	readonly ctimeNs: string;
}

/**
 * The checkpoint clones a worktree keeps, and the head of the chain they belong to, copied from one worktree image file.
 * A save uses them only while all of it still holds. After a save, one clone (the save's own copy) is both.
 */
export interface CheckpointCloneBinding {
	readonly version: 1;
	readonly chain: string;
	readonly generation: number;
	readonly snapshotId: string;
	readonly manifestSha256: string;
	/** The worktree image file the clones were copied from, by device and file id: a restore that replaced it ends this. */
	readonly image: { readonly dev: string; readonly ino: string };
	/**
	 * The clone that holds exactly the head's image, byte for byte (a save's own copy, or a wake's copy from before it
	 * mounted the image): the only image a new layer may be diffed against.
	 */
	readonly parent?: string;
	/** Recorded backing identity of `parent` at binding time; stacking requires the opened parent file to match it. */
	readonly parentStamp?: CheckpointCloneFileStamp;
	/** The clone to compare the live image with for "nothing written since": the save's own copy. */
	readonly idle?: string;
	/**
	 * When every chunk of the head's layers was last known to be in storage: a wake that restored them, a save that
	 * stored one diff against the base, or a save's check of the layers under its own (see capture.ts). It only
	 * schedules that check.
	 */
	readonly lowerLayersCheckedAt?: string;
}

const CHECKPOINT_CLONE_FILE_PATTERN = /^checkpoint-[A-Za-z0-9._-]+\.img$/u;
const DECIMAL_BIGINT_PATTERN = /^-?\d+$/u;

function isValidCloneFileStamp(stamp: unknown): stamp is CheckpointCloneFileStamp {
	if (typeof stamp !== "object" || stamp === null) return false;
	const s = stamp as Record<string, unknown>;
	return (
		typeof s.dev === "string" &&
		DECIMAL_BIGINT_PATTERN.test(s.dev) &&
		typeof s.ino === "string" &&
		DECIMAL_BIGINT_PATTERN.test(s.ino) &&
		typeof s.size === "string" &&
		DECIMAL_BIGINT_PATTERN.test(s.size) &&
		typeof s.mtimeNs === "string" &&
		DECIMAL_BIGINT_PATTERN.test(s.mtimeNs) &&
		typeof s.ctimeNs === "string" &&
		DECIMAL_BIGINT_PATTERN.test(s.ctimeNs)
	);
}

export async function readCheckpointBinding(stateDir: string): Promise<CheckpointCloneBinding | undefined> {
	if (!(await assertPrivateMarkerFolders(stateDir))) return undefined;
	const bindingPath = join(stateDir, CHECKPOINT_BINDING_FILENAME);
	try {
		const raw = await retryWindowsSharingError(() => readFile(bindingPath, "utf8"), bindingPath, "read");
		const parsed = JSON.parse(raw) as Partial<CheckpointCloneBinding>;
		const image = parsed.image as Partial<CheckpointCloneBinding["image"]> | undefined;
		const cloneName = (name: unknown) =>
			name === undefined || (typeof name === "string" && CHECKPOINT_CLONE_FILE_PATTERN.test(name));
		if (
			parsed.version === 1 &&
			typeof parsed.chain === "string" &&
			typeof parsed.generation === "number" &&
			Number.isSafeInteger(parsed.generation) &&
			parsed.generation >= 1 &&
			typeof parsed.snapshotId === "string" &&
			typeof parsed.manifestSha256 === "string" &&
			typeof image?.dev === "string" &&
			typeof image.ino === "string" &&
			cloneName(parsed.parent) &&
			(parsed.parentStamp === undefined || isValidCloneFileStamp(parsed.parentStamp)) &&
			cloneName(parsed.idle) &&
			(parsed.lowerLayersCheckedAt === undefined ||
				(typeof parsed.lowerLayersCheckedAt === "string" && !Number.isNaN(Date.parse(parsed.lowerLayersCheckedAt))))
		) {
			return parsed as CheckpointCloneBinding;
		}
		return undefined;
	} catch (error) {
		if (isSnapshotError(error)) throw error;
		return undefined;
	}
}

export async function writeCheckpointBinding(stateDir: string, binding: CheckpointCloneBinding): Promise<void> {
	await ensurePrivateMarkerFolders(stateDir);
	await writeJsonAtomic(join(stateDir, CHECKPOINT_BINDING_FILENAME), binding);
}

export async function removeCheckpointBinding(stateDir: string): Promise<void> {
	await unlink(join(stateDir, CHECKPOINT_BINDING_FILENAME)).catch(() => {});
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
		return chainMarkerFrom(JSON.parse(await readFile(chainMarkerPath(stateDir), "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw error;
	}
}

/** The chain marker fields that record `recorded`, the listing of the generation the marker names. */
export function listingMarkerFields(
	recorded: RecordedListing | undefined,
): Pick<WorktreeChainMarker, "worktreeListingDigest" | "worktreeListingFixedAt"> {
	return recorded === undefined
		? {}
		: { worktreeListingDigest: recorded.digest, worktreeListingFixedAt: recorded.fixedAt };
}

/**
 * The listing recorded for the generation `marker` names, which a check compares the mounted worktree with.
 * `undefined` when there is none or its fields aren't well formed, so the check keeps its stricter rule.
 */
export function recordedListingOf(marker: WorktreeChainMarker | undefined): RecordedListing | undefined {
	const digest: unknown = marker?.worktreeListingDigest;
	const fixedAt: unknown = marker?.worktreeListingFixedAt;
	return typeof digest === "string" && SHA256_HEX_PATTERN.test(digest) && isClockReading(fixedAt)
		? { digest, fixedAt }
		: undefined;
}

/** The largest chain record {@link readChainMarkerNoFollow} reads. */
const CHAIN_MARKER_MAX_BYTES = 64 * 1024;

/**
 * The chain record in `stateDir`, as {@link readChainMarker} reads it, for a check that reads it beside an image it
 * hasn't verified: the record itself is opened without following a link, and only a regular file up to 64 KiB is
 * read. Undefined when the folders aren't private or the record isn't there, isn't such a file, or isn't a record.
 */
export async function readChainMarkerNoFollow(stateDir: string): Promise<WorktreeChainMarker | undefined> {
	if (!(await assertPrivateMarkerFolders(stateDir))) return undefined;
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(
			chainMarkerPath(stateDir),
			fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
		);
	} catch {
		return undefined;
	}
	try {
		const st = await handle.stat();
		if (!st.isFile() || st.size > CHAIN_MARKER_MAX_BYTES) return undefined;
		const buffer = Buffer.alloc(CHAIN_MARKER_MAX_BYTES + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		if (bytesRead > CHAIN_MARKER_MAX_BYTES) return undefined;
		return chainMarkerFrom(JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")));
	} catch {
		return undefined;
	} finally {
		await handle.close().catch(() => {});
	}
}

/** `parsed` as a chain record, when it is one. */
function chainMarkerFrom(parsed: Partial<WorktreeChainMarker>): WorktreeChainMarker | undefined {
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
		typeof parsed.imagePath === "string" &&
		(parsed.savedWhileMounted === undefined || typeof parsed.savedWhileMounted === "boolean")
	) {
		return parsed as WorktreeChainMarker;
	}
	return undefined;
}

export async function writeChainMarker(stateDir: string, marker: WorktreeChainMarker): Promise<void> {
	await ensurePrivateMarkerFolders(stateDir);
	await writeJsonAtomic(chainMarkerPath(stateDir), marker);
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
			typeof parsed.imagePath === "string" &&
			(parsed.savedWhileMounted === undefined || typeof parsed.savedWhileMounted === "boolean")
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

export function isProcessAlive(pid: number): boolean {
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
	 * Detaches the copy a killed save left mounted in the log-replay folder `staging` (see MOUNT_STAGING_PREFIX), before
	 * the sweep removes the folder piece by piece.
	 */
	readonly reclaimStaleMount?: (staging: string) => Promise<void>;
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
		const path = join(dir, name);
		if (options.keep !== undefined && (await options.keep(path))) continue;
		if (matched === MOUNT_STAGING_PREFIX) {
			const staging = join(dir, name);
			// Only a real folder of this account that no other account can change is entered: a link, or a folder someone
			// else could put a link in, would point the steps below at another folder.
			if (!(await isOwnPrivateFolder(staging))) continue;
			// A folder a copy was mounted in is only ever removed folder by folder: removing one that still holds a
			// mount fails instead of reaching into the copy. The copy a killed save left mounted there is detached first.
			await options.reclaimStaleMount?.(staging).catch(() => {});
			try {
				await rmdir(join(staging, "mnt"));
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") continue;
			}
			await unlink(logReplayImageRecord(staging)).catch(() => {});
			await rmdir(staging).catch(() => {});
			continue;
		}
		if (matched === COPY_FOLDER_PREFIX) {
			// A copy folder, or a single temporary image file of the same prefix: never removed recursively. A file is
			// unlinked, which fails on a folder put at its name since; a folder goes only as a copy folder is made.
			if ((await lstat(path).catch(() => undefined))?.isDirectory()) {
				await removeStaleCopyFolder(path, name).catch(() => {});
			} else {
				await unlink(path).catch(() => {});
			}
			continue;
		}
		// Read right before removing: without the list of mounts nothing shows that the entry holds no mounted copy.
		const mountPoints = process.platform === "linux" ? await readLinuxMountPoints().catch(() => undefined) : [];
		if (mountPoints === undefined) continue;
		const entry = join(realDir, name);
		if (mountPoints.some((mountPoint) => mountPoint === entry || mountPoint.startsWith(`${entry}${sep}`))) continue;
		await rm(path, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * The folder a copy of an image is made in before it is published (`createPrivateCopyFolder`):
 * `.atomic-clone-<pid>-<owner tag>-<random UUID>`. The same prefix also names single temporary image files.
 */
export const COPY_FOLDER_PREFIX = ".atomic-clone-";

/** The one file a copy folder holds: `copy` and the extension of the image it copies. */
export function copyFolderFileName(extension: string): string {
	return `copy${extension}`;
}

const COPY_FOLDER_NAME =
	/^\.atomic-clone-\d+-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const COPY_FOLDER_FILE = /^copy(?:\.[A-Za-z0-9]+)?$/u;

/**
 * Removes the copy folder at `path` that a killed process left, only as a copy folder is made: a folder named as
 * `createPrivateCopyFolder` names one, that passes the check it passed when it was made (`assertPrivateStateFolder`:
 * a real folder, not a link, that this account owns and only it can change, on every platform), holding nothing but
 * its one copy, a regular file. A folder that holds anything else, or more than one file, is left as it is. Nothing is
 * followed through a link.
 */
async function removeStaleCopyFolder(path: string, name: string): Promise<void> {
	if (!COPY_FOLDER_NAME.test(name)) return;
	if (!(await assertPrivateStateFolder(path).catch(() => false))) return;
	const entries = await readdir(path);
	if (entries.length > 1) return;
	for (const entry of entries) {
		if (!COPY_FOLDER_FILE.test(entry) || !(await lstat(join(path, entry))).isFile()) return;
		await unlink(join(path, entry));
	}
	await rmdir(path);
}

/** The prefix of the private folders a save mounts a copy of a worktree image in to replay its log. */
export const MOUNT_STAGING_PREFIX = ".atomic-logclean-";

/**
 * The file in a log-replay folder (see MOUNT_STAGING_PREFIX) that names the copy mounted at its `mnt`, written before
 * the mount: the only image a later sweep may detach there.
 */
export function logReplayImageRecord(staging: string): string {
	return join(staging, "image");
}

/** Whether `path` is a real folder (not a link) of this account that no other account can write. */
async function isOwnPrivateFolder(path: string): Promise<boolean> {
	const st = await lstat(path).catch(() => undefined);
	if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) return false;
	if (process.platform === "win32") return true;
	return st.uid === process.getuid?.() && (st.mode & 0o022) === 0;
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
		.map(decodeMountInfoField);
	if (mountPoints.length === 0) throw new Error("/proc/self/mountinfo lists no mounts");
	return mountPoints;
}

/**
 * A path field of `/proc/self/mountinfo` as the path it names: the kernel writes a space, tab, newline or backslash in
 * it as a backslash and three octal digits.
 */
export function decodeMountInfoField(field: string): string {
	return field.replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

const IMAGE_TEMP_PREFIXES = [
	".atomic-clone-",
	".atomic-checkpoint-",
	".atomic-mkfs-",
	".atomic-clean-",
	".atomic-copy-probe-",
	MOUNT_STAGING_PREFIX,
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

/** The file in a virtual machine disk's state folder that holds the mount helper's token for the attach that holds it. */
export const DISK_ATTACHMENT_FILENAME = "disk-attachment.json";

/**
 * Atomic's record of a virtual machine's disk a mount helper attached for it (`attach-disk`): the token the helper gave,
 * which a detach of that disk must send, and the helper that gave it. It is kept private and never printed.
 */
export interface DiskAttachmentRecord {
	readonly version: 1;
	readonly imageId: string;
	readonly attachment: string;
	/** The helper that attached the disk, its socket as the restore reached it, and its images folder. */
	readonly mountHelper: { readonly socket: string; readonly imageDir?: string };
}

/**
 * The state folder of the virtual machine's disk `imageId`: the one of the helper slot of the same name, as a disk
 * restore (`--attach-disk`) and `host save --worktree <slotDir>/<imageId>.root` use.
 */
export function diskStateDir(imageDir: string, imageId: string): string {
	return worktreeStateDir(imageDir, worktreeIdForHelperSlot(imageId));
}

export function diskAttachmentPath(stateDir: string): string {
	return join(stateDir, DISK_ATTACHMENT_FILENAME);
}

/**
 * Atomic's record of the attach of the disk whose state folder is `stateDir`, `undefined` when there is none. One that
 * can't be read is refused, so that nothing goes on as if Atomic held no token.
 */
export async function readDiskAttachment(stateDir: string): Promise<DiskAttachmentRecord | undefined> {
	if (!(await assertPrivateMarkerFolders(stateDir))) return undefined;
	let raw: string;
	try {
		raw = await readFile(diskAttachmentPath(stateDir), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw error;
	}
	let parsed: Partial<DiskAttachmentRecord> | undefined;
	try {
		parsed = JSON.parse(raw) as Partial<DiskAttachmentRecord>;
	} catch {
		parsed = undefined;
	}
	const helper = parsed?.mountHelper as { readonly socket?: unknown; readonly imageDir?: unknown } | undefined;
	if (
		parsed?.version === 1 &&
		typeof parsed.imageId === "string" &&
		typeof parsed.attachment === "string" &&
		/^[0-9a-f]{32}$/u.test(parsed.attachment) &&
		typeof helper?.socket === "string" &&
		helper.socket !== "" &&
		(helper.imageDir === undefined || typeof helper.imageDir === "string")
	) {
		return parsed as DiskAttachmentRecord;
	}
	throw new SnapshotError({
		code: "corrupt",
		message: `Atomic's record of the disk the mount helper attached, "${diskAttachmentPath(stateDir)}", can't be read, so Atomic doesn't know the token that detaches it.`,
		retryable: false,
	});
}

export async function writeDiskAttachment(stateDir: string, record: DiskAttachmentRecord): Promise<void> {
	await ensurePrivateMarkerFolders(stateDir);
	await writeJsonAtomic(diskAttachmentPath(stateDir), record);
}

export async function removeDiskAttachment(stateDir: string): Promise<void> {
	try {
		await unlink(diskAttachmentPath(stateDir));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
}

/**
 * A mount helper's socket as a request from this process reaches it: an absolute path as it is, and a relative one with
 * the process's working folder in front, as written. Normalizing `..` away could name another socket past a symbolic
 * link.
 */
export function mountHelperSocketAsReached(socket: string): string {
	return isAbsolute(socket) ? socket : `${process.cwd()}${sep}${socket}`;
}

/**
 * Written before a live worktree's files are made to match an earlier version in place, and removed after the
 * version made of the result is saved. Its presence at the next start means the change of files stopped part way.
 */
export interface WorktreeRestoreFilesMarker {
	readonly version: 1;
	readonly chain: string;
	/** The version whose files the worktree is being made to hold. */
	readonly targetGeneration: number;
	/** The version saved from the files the worktree held before. */
	readonly previousGeneration: number;
	readonly startedAt: string;
}

export function restoreFilesMarkerPath(stateDir: string): string {
	return join(stateDir, RESTORE_FILES_MARKER_FILENAME);
}

export async function readRestoreFilesMarker(stateDir: string): Promise<WorktreeRestoreFilesMarker | undefined> {
	await assertPrivateMarkerFolders(stateDir);
	let raw: string;
	try {
		raw = await readFile(restoreFilesMarkerPath(stateDir), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw error;
	}
	const parsed = JSON.parse(raw) as Partial<WorktreeRestoreFilesMarker>;
	if (
		parsed.version !== 1 ||
		typeof parsed.chain !== "string" ||
		!Number.isSafeInteger(parsed.targetGeneration) ||
		!Number.isSafeInteger(parsed.previousGeneration) ||
		typeof parsed.startedAt !== "string"
	) {
		throw new Error(`"${restoreFilesMarkerPath(stateDir)}" isn't a valid restore record.`);
	}
	return parsed as WorktreeRestoreFilesMarker;
}

export async function writeRestoreFilesMarker(stateDir: string, marker: WorktreeRestoreFilesMarker): Promise<void> {
	await ensurePrivateMarkerFolders(stateDir);
	await writeJsonAtomic(restoreFilesMarkerPath(stateDir), marker);
}

export async function clearRestoreFilesMarker(stateDir: string): Promise<void> {
	try {
		await unlink(restoreFilesMarkerPath(stateDir));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
}
