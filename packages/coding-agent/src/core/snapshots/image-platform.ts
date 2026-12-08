/**
 * OS-specific sparse disk-image lifecycle for worktree snapshots:
 * - Linux (`xfs-raw`): sparse raw image formatted with pinned `PINNED_XFS_MKFS_ARGS` and reflink-copied
 *   into place (clearing `mkfs.xfs`'s unwritten log extents), loop-mounted with
 *   `mount -o loop,nouuid,nosuid,nodev`, fast quiesce via `fsfreeze` + `fdatasync` + `FICLONE`
 *   checkpoint returning a read-only fd (never holding a freeze across diffing or network upload),
 *   or `umount` on release.
 * - Windows (`vhdx-ntfs`): dynamic VHDX formatted NTFS using built-in `diskpart` + Storage module
 *   `Mount-DiskImage`/`Dismount-DiskImage` + `Add-PartitionAccessPath` (no Hyper-V PowerShell
 *   module required), dismounted on release/sleep.
 * - macOS (`apfs-sparseimage`): single-file APFS `.sparseimage` via `hdiutil create/attach/detach`
 *   (unprivileged), checkpointed while mounted by flushing the volume and cloning the image file (`clonefile`),
 *   detached on release/sleep.
 *
 * Hosts that run Atomic unprivileged supply either:
 * - an in-process SDK `SnapshotMountController`, OR
 * - an out-of-process privileged mount helper via `snapshots.mountHelper` / `ATOMIC_SNAPSHOTS_MOUNT_HELPER`
 *   speaking Atomic's generic JSON-line Unix-socket (`SCM_RIGHTS` with `MSG_CMSG_CLOEXEC` on Linux)
 *   or Windows named-pipe (`clonePath`) protocol.
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { type BigIntStats, constants as fsConstants, fstat as fstatCallback, type Stats } from "node:fs";
import {
	appendFile,
	chmod,
	copyFile,
	cp,
	type FileHandle,
	link,
	lstat,
	mkdir,
	mkdtemp,
	open,
	opendir,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	rmdir,
	stat,
	statfs,
	unlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, parse, posix, resolve } from "node:path";
import { promisify } from "node:util";
import { createTimeoutSignal, sleepFor } from "@bastani/atomic-timers";
import { createChildProcessEnvironment } from "../../utils/child-process.ts";
import { powershellLiteral, quoteShellWord } from "../../utils/shell-word.ts";
import { removeAtomicCredentials } from "../atomic-credential-variables.ts";
import { processStartTokenAsync } from "../process-start-token.js";
import { writeFileWhole } from "../write-file-whole.ts";
import {
	findPrivilegedProgram,
	findProgram,
	LINUX_SYSTEM_FOLDERS,
	missingToolsError,
	windowsPowerShell,
	windowsSystem32,
} from "./host-tools.js";
import {
	COPY_FOLDER_PREFIX,
	copyFolderFileName,
	decodeMountInfoField,
	isPathConfinedUnder,
	logReplayImageRecord,
	MOUNT_HELPER_ID,
	mountHelperSlotIn,
	readChainMarkerNoFollow,
	readLinuxMountPoints,
	sweepStalePidTempEntries,
	tempOwnerName,
} from "./markers.js";
import { loadNativeBlockdiff } from "./native-blockdiff.js";
import { assertPrivateStateFolder, createPrivateFolder, ensurePrivateStateFolder } from "./private-state.js";
import {
	type SnapshotCheckpointContext,
	SnapshotError,
	type SnapshotErrorCode,
	type SnapshotImageDiskSpace,
	type SnapshotMountContext,
	type SnapshotMountController,
	type SnapshotWrittenWhileDetached,
	toSnapshotError,
	type WorktreeImageFormat,
} from "./types.js";
import {
	chainVhdxIdentity,
	randomVhdxIdentity,
	readVhdxIdentity,
	readVhdxLogState,
	setVhdxIdentity,
	type VhdxIdentity,
	type VhdxLogState,
} from "./vhdx-identity.js";
import type { WorktreeListing } from "./worktree-changes.js";

export { quoteShellWord };

const fstatAsync = promisify(fstatCallback);

/**
 * Exact pinned `mkfs.xfs` options for Linux standalone worktree and base images so superblock
 * feature flags never drift across `xfsprogs` versions (e.g. 6.6 vs 6.12+ defaults) and match
 * host superblock allowlists:
 * `crc=1, finobt=1, reflink=1, rmapbt=0, bigtime=1, inobtcount=1, sparse=1, nrext64=0, bsize=4096,
 * sectsize=4096, internal log, no realtime, no quotas`.
 *
 * 4 KiB sectors let a mount helper attach the image to a loop device with 4 KiB logical blocks and direct I/O, so
 * writes don't pile up in the backing file's page cache. A file's default is 512-byte sectors, which images made
 * before keep: they still restore, since a restore never formats an image.
 */
export const PINNED_XFS_MKFS_ARGS = [
	"-f",
	"-q",
	"-b",
	"size=4096",
	"-s",
	"size=4096",
	"-m",
	"crc=1,finobt=1,reflink=1,rmapbt=0,bigtime=1,inobtcount=1",
	"-i",
	"sparse=1,nrext64=0",
	"-l",
	"internal=1",
] as const;

export interface CommandResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

export function platformImageFormat(os: NodeJS.Platform = process.platform): WorktreeImageFormat {
	if (os === "linux") return "xfs-raw";
	if (os === "win32") return "vhdx-ntfs";
	if (os === "darwin") return "apfs-sparseimage";
	throw new SnapshotError({
		code: "os-mismatch",
		message: `Disk-image worktree snapshots are not supported on platform "${os}".`,
		retryable: false,
	});
}

export function imageExtensionForFormat(format: WorktreeImageFormat): string {
	switch (format) {
		case "xfs-raw":
			return ".img";
		case "vhdx-ntfs":
			return ".vhdx";
		case "apfs-sparseimage":
			return ".sparseimage";
	}
}

/** Whether the folder that holds a worktree's disk image can make a quick (reflink) copy of it. */
export interface QuickImageCopyProbe {
	readonly supported: boolean;
	/** The folder that was tested (the nearest existing folder at or above the one asked about). */
	readonly dir: string;
	/** File system type of `dir` when known, for messages. */
	readonly fsType?: string;
	/** Why the copy failed, as the error's code (such as `ENOTSUP`), when it did; for messages. */
	readonly failure?: string;
	/** Whether `blockdiffProbe` verified `metadata-only` extent-map diffing (Linux XFS `reflink=1` or btrfs). */
	readonly metadataOnly?: boolean;
}

const quickCopyProbeCache = new Map<string, QuickImageCopyProbe>();

/** The largest cluster size a ReFS volume can have. */
const REFS_LARGEST_CLUSTER_BYTES = 64 * 1024;
const NO_REFLINK_ERROR_CODES = new Set(["EOPNOTSUPP", "ENOTSUP", "EXDEV", "EINVAL", "ENOSYS", "ENOTTY"]);

/** The error for a copy whose source is no longer the file the caller checked. */
function sourceReplacedError(source: string): SnapshotError {
	return new SnapshotError({
		code: "not-mounted",
		message: `"${source}" was replaced by another file while it was being copied; nothing was saved.`,
		retryable: true,
	});
}

/** Device and inode numbers of a file. */
export interface FileIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
}

/**
 * Creates `destination`, which must not exist, as a copy-on-write copy of `source` that shares all of its blocks, or
 * fails with the cause's `code` (`EEXIST` when `destination` exists, and then leaves it alone): a reflink copy
 * (`COPYFILE_FICLONE_FORCE`) on Linux, and an APFS clone of the regular file at `source` (never a link) on macOS, where
 * Node's `copyFile` can't clone. On macOS it returns which file was cloned.
 */
async function cloneNewFile(
	source: string,
	destination: string,
	expectSource?: FileIdentity,
): Promise<FileIdentity | undefined> {
	if (process.platform !== "darwin") {
		await copyFile(source, destination, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE_FORCE);
		return undefined;
	}
	// The source is opened once without following links, and a file other than `expectSource` is refused before
	// anything is cloned from it.
	const cloned = await loadNativeBlockdiff().cloneFile(
		source,
		destination,
		expectSource?.dev.toString(),
		expectSource?.ino.toString(),
	);
	if (cloned.code === "ESTALE") throw sourceReplacedError(source);
	if (cloned.code !== undefined || cloned.device === undefined || cloned.inode === undefined) {
		throw Object.assign(new Error(cloned.message ?? `cloning "${source}" failed`), { code: cloned.code ?? "EIO" });
	}
	return { dev: BigInt(cloned.device), ino: BigInt(cloned.inode) };
}

async function nearestExistingDir(dir: string): Promise<string> {
	let current = resolve(dir);
	for (;;) {
		const st = await lstat(current).catch(() => undefined);
		if (st?.isDirectory()) return current;
		const parent = dirname(current);
		if (parent === current) return current;
		current = parent;
	}
}

/**
 * Tries a reflink copy of a small temporary file in `dir` (the same `COPYFILE_FICLONE_FORCE` copy
 * a save makes of the disk image) and remembers the answer per folder and device.
 */
export async function probeQuickImageCopy(dir: string): Promise<QuickImageCopyProbe> {
	const probeDir = await nearestExistingDir(dir);
	const st = await lstat(probeDir, { bigint: true }).catch(() => undefined);
	const cacheKey = `${st?.dev ?? "?"}:${probeDir}`;
	const cached = quickCopyProbeCache.get(cacheKey);
	if (cached) return cached;

	let fsType: string | undefined;
	let clusterBytes = 0;
	let metadataOnly = false;
	try {
		const capabilities = await loadNativeBlockdiff().blockdiffProbe(probeDir);
		fsType = capabilities.fsType || undefined;
		clusterBytes = capabilities.clusterSize;
		metadataOnly = capabilities.recommendedEngine === "metadata-only";
	} catch {
		// The file system type is only used in messages, and the cluster size only sizes the Windows probe.
	}
	// On Windows the probe holds two whole clusters, at least the largest ReFS cluster size, and the native clone
	// answers true only when it shared a cluster: a smaller file would only have its bytes copied.
	const probeBytes = process.platform === "win32" ? 2 * Math.max(clusterBytes || 0, REFS_LARGEST_CLUSTER_BYTES) : 4096;
	const source = join(probeDir, `.atomic-copy-probe-${await tempOwnerName()}-${randomUUID()}`);
	const copy = `${source}.copy`;
	let supported = false;
	let definitive = true;
	let failure: string | undefined;
	try {
		await writeFile(source, Buffer.alloc(probeBytes, 0x61), { flag: "wx", mode: 0o600 });
		try {
			if (process.platform === "win32") {
				// Windows copies by block cloning on ReFS and Dev Drive volumes, which Node's copyFile doesn't ask for.
				supported = await loadNativeBlockdiff().blockdiffCloneFile(source, copy);
			} else {
				await cloneNewFile(source, copy);
				supported = true;
			}
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			definitive = code !== undefined && NO_REFLINK_ERROR_CODES.has(code);
			failure = code;
		}
	} catch {
		definitive = false;
	} finally {
		await unlink(copy).catch(() => {});
		await unlink(source).catch(() => {});
	}
	const result: QuickImageCopyProbe = {
		supported,
		dir: probeDir,
		...(fsType ? { fsType } : {}),
		...(failure ? { failure } : {}),
		...(supported && metadataOnly ? { metadataOnly: true } : {}),
	};
	if (definitive) quickCopyProbeCache.set(cacheKey, result);
	return result;
}

function describeImageFolder(probe: QuickImageCopyProbe | undefined): string {
	if (!probe) return "the folder that holds its disk image";
	return `the folder that holds its disk image (${probe.dir}, ${probe.fsType ?? "unknown file system"})`;
}

/** What makes the image folder able to copy the image quickly: reflink on Linux, clones on macOS. */
function quickCopyFix(os: NodeJS.Platform = process.platform): string {
	return os === "darwin"
		? "set snapshots.imageDir to a folder on an APFS volume, such as the startup disk"
		: "set snapshots.imageDir to a folder on XFS (formatted with reflink=1) or btrfs";
}

/** The guide's section on putting snapshot folders on a file system that makes quick (reflink) copies. */
export const SNAPSHOT_REFLINK_DOCS_URL = "https://docs.bastani.ai/worktree-snapshots#reflink-folders";

/** The guide's section on turn-end saves on macOS. */
export const SNAPSHOT_MACOS_DOCS_URL = "https://docs.bastani.ai/worktree-snapshots#macos-turn-end-saves";

/** What an image folder that can't make quick copies costs, and the fix, in the one line `status` prints. */
export function noQuickCopyStatusNote(probe: QuickImageCopyProbe, os: NodeJS.Platform = process.platform): string {
	if (os === "darwin") {
		return (
			`Image folder: ${probe.dir}${probe.fsType ? ` (${probe.fsType})` : ""} can't clone files${probe.failure ? ` (${probe.failure})` : ""}, ` +
			"so there are no turn-end saves: snapshots are saved when the session sleeps or closes. " +
			`Use a folder on an APFS volume, such as the startup disk, for snapshots.imageDir: see ${SNAPSHOT_MACOS_DOCS_URL}`
		);
	}
	return (
		`Image folder: ${probe.dir}${probe.fsType ? ` (${probe.fsType})` : ""} can't make quick copies, ` +
		"so there are no turn-end saves and a restore copies the whole image: about 51.5 s instead of 2.5 s for a 1 GB worktree with its base cached. " +
		`Use XFS (reflink=1) or btrfs for snapshots.imageDir: see ${SNAPSHOT_REFLINK_DOCS_URL}`
	);
}

/** Why an image folder without quick copies stops a save that keeps the worktree mounted. */
function quickCopyMissing(os: NodeJS.Platform, save: "a save would" | "saving now would"): string {
	return os === "darwin"
		? `can't clone files, so ${save} have to detach the worktree`
		: save === "a save would"
			? "can't make a quick copy, so a save would pause the worktree until the whole diff finished"
			: "can't make a quick copy, so saving now would pause every write in the worktree until the whole diff finished";
}

/** The error for a save that would keep the worktree mounted where its image folder can't make a quick copy. */
export function noQuickCopyError(
	probe: QuickImageCopyProbe | undefined,
	os: NodeJS.Platform = process.platform,
): SnapshotError {
	return new SnapshotError({
		code: "no-quick-copy",
		message:
			`Can't save while the worktree is mounted: ${describeImageFolder(probe)} ${quickCopyMissing(os, "saving now would")}. ` +
			"Snapshots of this worktree are saved when its session sleeps or closes. " +
			`To save at any time, ${quickCopyFix(os)}.`,
		retryable: false,
	});
}

/**
 * Returns whether automatic turn-end snapshots can run while the session keeps working.
 *
 * A turn-end save may pause the worktree only for a point-in-time copy of its disk image:
 * - a host `mountController` with `checkpoint`, or a mount helper, makes that copy itself;
 * - the built-in Linux and macOS controllers, or a host controller with only `freeze`/`thaw`, need the
 *   image folder to make a quick copy (reflink on Linux, a clone on macOS), so pass the folder's `quickCopy` probe;
 * - on Windows, the built-in controller copies the mounted image through a shadow copy, which `turnEndSupportForWorktree`
 *   checks for each worktree; without that check, turn-end snapshots are off.
 */
export function supportsTurnEndSnapshots(
	os: NodeJS.Platform = process.platform,
	controller?: SnapshotMountController,
	quickCopy?: QuickImageCopyProbe,
	mountHelper?: string,
): { readonly supported: boolean; readonly note?: string } {
	if (controller && typeof controller.checkpoint === "function") {
		return { supported: true };
	}
	if (!controller && mountHelper && os === "linux") {
		return { supported: true };
	}
	const copiesWhileMounted = controller
		? typeof controller.freeze === "function" && typeof controller.thaw === "function"
		: os === "linux" || (os === "darwin" && !mountHelper);
	if (copiesWhileMounted) {
		if (quickCopy?.supported) return { supported: true };
		if (!quickCopy) {
			return {
				supported: false,
				note: "Turn-end snapshots are off: Atomic couldn't check whether the folder that holds this worktree's disk image can make a quick copy. Snapshots are saved when the session sleeps or closes.",
			};
		}
		return {
			supported: false,
			note:
				`Turn-end snapshots are off for this worktree: ${describeImageFolder(quickCopy)} ${quickCopyMissing(os, "a save would")}. ` +
				"Snapshots are saved when the session sleeps or closes. " +
				`For snapshots at every turn end, ${quickCopyFix(os)}.`,
		};
	}
	if (os === "win32" && !controller) {
		return {
			supported: false,
			note: mountHelper
				? "Turn-end snapshots are off on Windows with a mount helper (snapshots.mountHelper): snapshots are saved when the session ends or when you run `atomic snapshots save`."
				: "Turn-end snapshots are off: Atomic couldn't check whether Windows can make a shadow copy of this worktree's disk image, which needs Atomic running elevated, the Volume Shadow Copy service on, and the image on a local NTFS, ReFS or Dev Drive volume with a drive letter. Snapshots are saved when the session ends or when you run `atomic snapshots save`.",
		};
	}
	if (os === "darwin" && !controller && mountHelper) {
		return {
			supported: false,
			note: "Turn-end snapshots are off on macOS with a mount helper (snapshots.mountHelper): snapshots are saved when the session ends or when you run `atomic snapshots save`.",
		};
	}
	return {
		supported: false,
		note: "Turn-end snapshots are off: the host's mount controller can't copy or pause the worktree image while it is mounted, so snapshots are saved when the session ends or when you run `atomic snapshots save`.",
	};
}

export function formatBytesHuman(bytes: number): string {
	if (bytes >= 1024 * 1024 * 1024) {
		const gib = bytes / (1024 * 1024 * 1024);
		return Number.isInteger(gib) ? `${gib} GiB` : `${gib.toFixed(1)} GiB`;
	}
	if (bytes >= 1024 * 1024) {
		const mib = bytes / (1024 * 1024);
		return Number.isInteger(mib) ? `${mib} MiB` : `${mib.toFixed(1)} MiB`;
	}
	if (bytes >= 1024) {
		return `${(bytes / 1024).toFixed(1)} KiB`;
	}
	return `${bytes} B`;
}

/** The error for `command` that couldn't start: `missing-tool` when it isn't installed, else `io`. */
async function spawnFailure(
	command: string,
	err: NodeJS.ErrnoException,
	cwd: string | undefined,
): Promise<SnapshotError> {
	// A folder to run in that doesn't exist fails with ENOENT too.
	const cwdExists =
		cwd === undefined ||
		(await stat(cwd).then(
			() => true,
			() => false,
		));
	if (err.code === "ENOENT" && cwdExists) return await missingToolsError([command], err);
	return new SnapshotError({
		code: "io",
		message: `Failed to execute "${command}": ${err.message}`,
		retryable: false,
		cause: err,
	});
}

/**
 * Runs `command` with `args` and collects its output. A command named without a folder is the program of that name in
 * an absolute folder on PATH, found before it starts (`findProgram`): never one in the folder it runs in or the one
 * Atomic runs in, and on Windows PowerShell is Windows' own. One that isn't there fails with `missing-tool`. Once
 * `signal` aborts, the command is stopped, and the call rejects as soon as the command's own process has exited: a
 * process it started, or one holding a descriptor it passed on, may keep its output open, and is not waited for.
 */
export async function runCommandAsync(
	command: string,
	args: readonly string[],
	options: {
		readonly cwd?: string;
		readonly env?: NodeJS.ProcessEnv;
		readonly signal?: AbortSignal;
		/** Stopped, it keeps the command from starting, up to the moment it starts; it never stops a started command. */
		readonly startSignal?: AbortSignal;
		/** Descriptors the command inherits as its fd 3, 4, …, for example to read a file through `/dev/fd/3`. */
		readonly inheritFds?: readonly number[];
	} = {},
): Promise<CommandResult> {
	if (options.signal?.aborted) throw options.signal.reason ?? new Error("Aborted");
	const env = options.env === undefined ? createChildProcessEnvironment() : removeAtomicCredentials(options.env);
	const program = await findProgram(command, env);
	if (program === undefined) throw await missingToolsError([command]);
	options.startSignal?.throwIfAborted();
	return new Promise((resolvePromise, rejectPromise) => {
		if (options.signal?.aborted) {
			rejectPromise(options.signal.reason ?? new Error("Aborted"));
			return;
		}
		const child = spawn(program, args, {
			cwd: options.cwd,
			env,
			stdio: ["ignore", "pipe", "pipe", ...(options.inheritFds ?? [])],
			windowsHide: true,
		});
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
		child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

		// Stopped, the command is done once the process this started has exited: a process it started in turn, or one
		// it handed its output to, may still hold that output open, and waiting for the output to close would wait for
		// that process too. Only the command's own process is waited for, never those.
		let exited = false;
		const settleStopped = (): void => {
			options.signal?.removeEventListener("abort", onAbort);
			child.stdout?.destroy();
			child.stderr?.destroy();
			rejectPromise(options.signal?.reason ?? new Error("Aborted"));
		};
		const onAbort = (): void => {
			if (exited) settleStopped();
			else child.kill("SIGTERM");
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		let failedToRun = false;
		child.once("error", (err) => {
			failedToRun = true;
			options.signal?.removeEventListener("abort", onAbort);
			void spawnFailure(command, err, options.cwd).then(rejectPromise);
		});
		child.once("exit", () => {
			exited = true;
			if (!failedToRun && options.signal?.aborted) settleStopped();
		});
		child.once("close", (code) => {
			options.signal?.removeEventListener("abort", onAbort);
			// A command that couldn't start closes too; its error, worked out after this, is the result.
			if (failedToRun) return;
			if (options.signal?.aborted) {
				rejectPromise(options.signal.reason ?? new Error("Aborted"));
				return;
			}
			resolvePromise({
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
				exitCode: code ?? 1,
			});
		});
	});
}

function flushError(filePath: string, error: unknown): SnapshotError {
	return new SnapshotError({
		code: "io",
		message: `Could not flush "${filePath}" to disk: ${error instanceof Error ? error.message : String(error)}`,
		retryable: false,
		cause: error,
	});
}

/**
 * Flushes host page-cache data for `filePath` so FIEMAP / block reads see durable extents. Windows flushes a file
 * only through a handle opened for writing; a file Windows won't open for writing (read-only) has nothing to flush.
 */
export async function fdatasyncFile(filePath: string): Promise<void> {
	let handle: FileHandle;
	try {
		handle = await open(filePath, process.platform === "win32" ? "r+" : "r");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
			await lstat(filePath).catch((statError: unknown) => {
				throw flushError(filePath, statError);
			});
			return;
		}
		throw flushError(filePath, error);
	}
	try {
		await handle.datasync().catch(() => handle.sync());
	} catch (error) {
		throw flushError(filePath, error);
	} finally {
		await handle.close();
	}
}

export interface BackingFileStatStamp {
	readonly dev: string;
	readonly ino: string;
	readonly size: string;
	readonly mtimeNs: string;
	readonly ctimeNs: string;
	readonly mode: number;
}

export async function readBackingFileStamp(filePath: string): Promise<BackingFileStatStamp> {
	const st = await lstat(filePath, { bigint: true });
	return {
		dev: st.dev.toString(),
		ino: st.ino.toString(),
		size: st.size.toString(),
		mtimeNs: st.mtimeNs.toString(),
		ctimeNs: st.ctimeNs.toString(),
		mode: Number(st.mode),
	};
}

/** Reads the exact `fstat` stamp directly on an already-open descriptor without reopening any path. */
export async function readFdStatStamp(fd: number): Promise<BackingFileStatStamp> {
	const st = await fstatAsync(fd, { bigint: true });
	return {
		dev: st.dev.toString(),
		ino: st.ino.toString(),
		size: st.size.toString(),
		mtimeNs: st.mtimeNs.toString(),
		ctimeNs: st.ctimeNs.toString(),
		mode: Number(st.mode),
	};
}

/**
 * Whether nothing wrote to an image file between `recorded` and the later stamp `live`. A write always
 * moves the change time forward, so a change time that moved back is not a write: an SMB client shows
 * its own clock as the change time right after Atomic sets the file's times, then shows the server's
 * value (Samba reports the write time) once its attribute cache refreshes.
 */
export function backingFileUnchanged(recorded: BackingFileStatStamp, live: BackingFileStatStamp): boolean {
	return (
		recorded.dev === live.dev &&
		recorded.ino === live.ino &&
		recorded.size === live.size &&
		recorded.mtimeNs === live.mtimeNs &&
		BigInt(live.ctimeNs) <= BigInt(recorded.ctimeNs) &&
		recorded.mode === live.mode
	);
}

/**
 * Whether `live` is the same file as `recorded` (same device, inode, size and mode), whatever its times say. A
 * worktree listing proves the files of the image that was mounted; this proves the path still holds that image.
 */
export function sameBackingFile(recorded: BackingFileStatStamp, live: BackingFileStatStamp): boolean {
	return (
		recorded.dev === live.dev &&
		recorded.ino === live.ino &&
		recorded.size === live.size &&
		recorded.mode === live.mode
	);
}

/** Waits before each retry of a rename Windows refused while another program still had the file open. */
const WINDOWS_HELD_FILE_RETRY_DELAYS_MS = [100, 200, 500, 1_000, 2_000, 3_000] as const;

/**
 * How long after its first refusal a Windows detach is tried again while something Windows doesn't name holds the
 * worktree, the same bound as a rename of a new file another program holds.
 */
const WINDOWS_UNNAMED_HOLDER_WAIT_MS = 7_000;

/**
 * Whether a try of a Windows detach that something Windows doesn't name holds, run as long as the last one
 * (`lastRunMs`), still ends within `WINDOWS_UNNAMED_HOLDER_WAIT_MS` of the first refusal, `elapsedMs` ago.
 */
export function windowsUnnamedHolderTryFits(elapsedMs: number, lastRunMs: number): boolean {
	return elapsedMs + lastRunMs <= WINDOWS_UNNAMED_HOLDER_WAIT_MS;
}

/**
 * How long to wait before trying again a Windows detach that something Windows doesn't name holds, or `undefined` to
 * refuse it: `retry` counts the tries again so far, `elapsedMs` is the time since the first refusal and `lastRunMs` how
 * long the last try ran. The waits are those of a held rename, shortened so that the next try still fits
 * ({@link windowsUnnamedHolderTryFits}); when even an immediate one wouldn't, the detach is refused.
 */
export function windowsUnnamedHolderRetryWait(retry: number, elapsedMs: number, lastRunMs: number): number | undefined {
	if (!windowsUnnamedHolderTryFits(elapsedMs, lastRunMs)) return undefined;
	return Math.min(
		WINDOWS_HELD_FILE_RETRY_DELAYS_MS[Math.min(retry, WINDOWS_HELD_FILE_RETRY_DELAYS_MS.length - 1)]!,
		WINDOWS_UNNAMED_HOLDER_WAIT_MS - elapsedMs - lastRunMs,
	);
}

/** The errno of `error` or its cause when it says Windows refused a file another program has open, else `undefined`. */
function windowsHeldFileCode(error: unknown): string | undefined {
	for (let e: unknown = error, depth = 0; e !== undefined && e !== null && depth < 4; depth += 1) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code === "EPERM" || code === "EBUSY" || code === "EACCES") return code;
		// A native error carries the Windows code in its text: access denied (5), sharing (32) or lock (33) violation.
		const os = /\(os error (5|32|33)\)/u.exec(String((e as Error).message ?? ""))?.[1];
		if (os !== undefined) return os === "5" ? "EPERM" : "EBUSY";
		e = (e as { cause?: unknown }).cause;
	}
	return undefined;
}

/**
 * Runs `move`, which moves a file Atomic just wrote from `from` to `to`. On Windows another program, usually an
 * antivirus scan or the search indexer, can hold a new file open for a few seconds, and the move fails with EPERM,
 * EBUSY or EACCES until it lets go: `move` is tried again for about 7 seconds, then refused with a message that names
 * the file and the fix.
 */
export async function retryWhileWindowsHoldsNewFile<T>(
	from: string,
	to: string,
	move: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	for (let attempt = 0; ; attempt += 1) {
		try {
			return await move();
		} catch (error) {
			const code = process.platform === "win32" ? windowsHeldFileCode(error) : undefined;
			if (code === undefined) throw error;
			if (attempt >= WINDOWS_HELD_FILE_RETRY_DELAYS_MS.length) {
				throw new SnapshotError({
					code: "io",
					message:
						`Windows didn't let Atomic move the new file "${from}" to "${to}" (${code}): another program, usually an ` +
						`antivirus scan, kept it open for more than 7 seconds. Run the command again. If it keeps happening, ` +
						`exclude "${dirname(to)}" from real-time scanning.`,
					retryable: true,
					cause: error,
				});
			}
			await sleepFor(WINDOWS_HELD_FILE_RETRY_DELAYS_MS[attempt]!, signal ? { signal } : undefined);
		}
	}
}

/**
 * Renames a file Atomic just wrote to a fresh or content-addressed name (a copy's own temporary name, or a cached base
 * image named by its digest), retried while Windows reports another program holds it.
 */
export async function renameNewFile(from: string, to: string, signal?: AbortSignal): Promise<void> {
	await retryWhileWindowsHoldsNewFile(from, to, () => rename(from, to), signal);
}

/**
 * Creates a new folder, inside `folder`, for a copy to be made and checked in before it is published by one move out of
 * it. This call creates it (never adopting one that exists) and checks it as a private state folder is
 * (`createPrivateFolder`): only this account can use it, no ACL entry grants anyone else access, and no folder above it
 * lets another account rename or replace it. It holds only the copy (`copyFolderFileName`); a killed process's folder
 * is removed by the stale sweep while it holds nothing else.
 */
export async function createPrivateCopyFolder(folder: string): Promise<string> {
	const staging = join(folder, `${COPY_FOLDER_PREFIX}${await tempOwnerName()}-${randomUUID()}`);
	await createPrivateFolder(staging);
	return staging;
}

/**
 * Moves the finished copy at `from` to `to` without replacing anything already at `to` (a hard link on Linux and
 * macOS, which fails when the name is taken; a move that doesn't replace on Windows). The copy's own folder is
 * removed afterwards by the caller.
 */
async function publishWithoutReplacing(from: string, to: string, signal?: AbortSignal): Promise<void> {
	const taken = () =>
		new SnapshotError({
			code: "io",
			message: `Something appeared at "${to}" while Atomic was copying an image there; it was left as it is and nothing was copied over it. Run the command again.`,
			retryable: true,
		});
	if (process.platform === "win32") {
		const moved = await retryWhileWindowsHoldsNewFile(
			from,
			to,
			() => loadNativeBlockdiff().renameNoReplaceAsync(from, to),
			signal,
		);
		if (!moved) throw taken();
		return;
	}
	try {
		await link(from, to);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw taken();
		throw error;
	}
}

/**
 * Clones `srcPath` to `destPath` atomically, preferring zero-copy CoW reflink (`COPYFILE_FICLONE`)
 * when supported by the host filesystem so XFS `reflink=1` / btrfs share 100% of extents, and an APFS
 * clone on macOS. The copy is made and checked inside a new private folder beside `destPath`
 * (`createPrivateCopyFolder`), its mode is set through a descriptor opened without following links, and it
 * leaves that folder only by being published at `destPath`, which never replaces a file already there unless
 * `replace` is set (a cache entry named by its content). A failed call removes that folder and nothing else.
 */
export async function cloneImageReflinkOrCopy(
	srcPath: string,
	destPath: string,
	options: {
		readonly requireReflink?: boolean;
		readonly mode?: number;
		/** Stops a full copy partway (the partial copy is removed); a reflink copy is too quick to need it. */
		readonly signal?: AbortSignal;
		/**
		 * The file the clone must come from. A clone that reports another file (on macOS, where the clone names its
		 * source) is refused, so a path swapped after the caller checked it is never copied.
		 */
		readonly expectSource?: FileIdentity;
		/** Replace a file already at `destPath` (only for a name that says what the file holds, such as a digest). */
		readonly replace?: boolean;
	} = {},
): Promise<{ readonly usedReflink: boolean }> {
	await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
	const staging = await createPrivateCopyFolder(dirname(destPath));
	const copyPath = join(staging, copyFolderFileName(extname(destPath)));
	try {
		let usedReflink = false;
		try {
			if (process.platform === "win32") {
				// A block clone on ReFS and Dev Drive volumes; `false` where the volume can't, so the copy below runs.
				if (!(await loadNativeBlockdiff().blockdiffCloneFile(srcPath, copyPath))) {
					throw Object.assign(new Error("this volume can't block-clone"), { code: "ENOTSUP" });
				}
				usedReflink = true;
			} else {
				const cloned = await cloneNewFile(srcPath, copyPath, options.expectSource);
				usedReflink = true;
				if (
					options.expectSource !== undefined &&
					cloned !== undefined &&
					(cloned.dev !== options.expectSource.dev || cloned.ino !== options.expectSource.ino)
				) {
					throw sourceReplacedError(srcPath);
				}
			}
		} catch (reflinkErr) {
			if (usedReflink || options.requireReflink) throw reflinkErr;
			// Preserve sparse holes on non-reflink filesystems (ext4, XFS reflink=0, tmpfs, APFS, NTFS)
			// so a 20 GiB sparse image never balloons to 20 GiB of zero blocks on disk or RAM.
			let copiedSparse = false;
			if (process.platform === "linux") {
				const cp = await runCommandAsync("cp", ["--sparse=always", "--reflink=auto", srcPath, copyPath], {
					...(options.signal ? { signal: options.signal } : {}),
				}).catch(() => undefined);
				options.signal?.throwIfAborted();
				copiedSparse = cp?.exitCode === 0;
			}
			if (!copiedSparse) {
				await rm(copyPath, { force: true });
				const dst = await open(copyPath, "wx", 0o600);
				try {
					await copyFileSparsePortable(srcPath, dst, options.signal);
				} finally {
					await dst.close();
				}
			}
		}
		if (process.platform !== "win32") {
			const handle = await open(copyPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
			try {
				if (!(await handle.stat()).isFile()) throw new Error(`"${copyPath}" is not the copy this save made`);
				await handle.chmod(options.mode ?? 0o600);
			} finally {
				await handle.close();
			}
		}
		if (options.replace) await renameNewFile(copyPath, destPath, options.signal);
		else await publishWithoutReplacing(copyPath, destPath, options.signal);
		return { usedReflink };
	} finally {
		await rm(staging, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * Reflink-clones a verified open regular-file descriptor (`sourceHandle`) on Linux directly through
 * `/proc/<pid>/fd/<fd>` (never reopening the source pathname), seals the destination on an open
 * `O_RDONLY | O_NOFOLLOW` descriptor, and returns that still-open verified descriptor of the single-link copy.
 * When `publish` is true (default), stages inside a private `0o700` folder beside `destPath`, publishes without
 * replacing, and removes the staging folder before verifying `nlink === 1`. When `publish` is false, clones directly
 * into `destPath` (caller already created a private `0o700` parent folder). Caller must close `handle`.
 */
export async function cloneLinuxFdReflink(options: {
	readonly sourceHandle: FileHandle;
	readonly destPath: string;
	readonly expectedSize: bigint;
	readonly mode?: number;
	readonly publish?: boolean;
	readonly signal?: AbortSignal;
}): Promise<{ readonly handle: FileHandle; readonly stat: BigIntStats }> {
	if (process.platform !== "linux") {
		throw new Error("cloneLinuxFdReflink is supported on Linux only");
	}
	const mode = options.mode ?? 0o400;
	const procSrc = `/proc/${process.pid}/fd/${options.sourceHandle.fd}`;
	const openFlags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
	if (options.publish === false) {
		let handle: FileHandle | undefined;
		try {
			await copyFile(procSrc, options.destPath, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE_FORCE);
			handle = await open(options.destPath, openFlags);
			await handle.chmod(mode);
			const [finalStat, pathStat] = await Promise.all([
				handle.stat({ bigint: true }),
				lstat(options.destPath, { bigint: true }),
			]);
			if (
				!finalStat.isFile() ||
				!pathStat.isFile() ||
				finalStat.nlink !== 1n ||
				finalStat.dev !== pathStat.dev ||
				finalStat.ino !== pathStat.ino ||
				finalStat.size !== options.expectedSize ||
				Number(finalStat.mode & 0o7777n) !== mode
			) {
				throw new Error(`"${options.destPath}" is not the private single-link clone Atomic created`);
			}
			return { handle, stat: finalStat };
		} catch (error) {
			await handle?.close().catch(() => {});
			await unlink(options.destPath).catch(() => {});
			throw error;
		}
	}
	await mkdir(dirname(options.destPath), { recursive: true, mode: 0o700 });
	const staging = await createPrivateCopyFolder(dirname(options.destPath));
	const stagedPath = join(staging, copyFolderFileName(extname(options.destPath)));
	let handle: FileHandle | undefined;
	let published = false;
	try {
		await copyFile(procSrc, stagedPath, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE_FORCE);
		handle = await open(stagedPath, openFlags);
		const stagedStat = await handle.stat({ bigint: true });
		if (!stagedStat.isFile() || stagedStat.nlink !== 1n || stagedStat.size !== options.expectedSize) {
			throw new Error(`"${stagedPath}" is not the private single-link clone Atomic created`);
		}
		await handle.chmod(mode);
		await publishWithoutReplacing(stagedPath, options.destPath, options.signal);
		published = true;
		await rm(staging, { recursive: true, force: true });
		const [finalStat, pathStat] = await Promise.all([
			handle.stat({ bigint: true }),
			lstat(options.destPath, { bigint: true }),
		]);
		if (
			!finalStat.isFile() ||
			!pathStat.isFile() ||
			finalStat.nlink !== 1n ||
			finalStat.dev !== pathStat.dev ||
			finalStat.ino !== pathStat.ino ||
			finalStat.size !== options.expectedSize ||
			Number(finalStat.mode & 0o7777n) !== mode
		) {
			throw new Error(`"${options.destPath}" is not the private single-link clone Atomic published`);
		}
		return { handle, stat: finalStat };
	} catch (error) {
		await handle?.close().catch(() => {});
		await rm(staging, { recursive: true, force: true }).catch(() => {});
		if (published) await unlink(options.destPath).catch(() => {});
		throw error;
	}
}

/** Copies `srcPath` into `dst`, an empty file the caller opened for writing, writing only the blocks that aren't all zeros. */
async function copyFileSparsePortable(srcPath: string, dst: FileHandle, signal?: AbortSignal): Promise<void> {
	const src = await open(srcPath, "r");
	try {
		const st = await src.stat();
		await dst.truncate(st.size);
		const buf = Buffer.allocUnsafe(1024 * 1024);
		let offset = 0;
		while (offset < st.size) {
			signal?.throwIfAborted();
			const want = Math.min(buf.length, st.size - offset);
			const { bytesRead } = await src.read(buf, 0, want, offset);
			if (bytesRead === 0) break;
			const slice = buf.subarray(0, bytesRead);
			let allZero = true;
			for (let i = 0; i < bytesRead; i += 1) {
				if (slice[i] !== 0) {
					allZero = false;
					break;
				}
			}
			if (!allZero) {
				await dst.write(slice, 0, bytesRead, offset);
			}
			offset += bytesRead;
		}
	} finally {
		await src.close();
	}
}

interface HelperWireResponse {
	readonly ok?: boolean;
	readonly code?: string;
	readonly message?: string;
	readonly handle?: unknown;
	readonly attestation?: unknown;
	readonly position?: unknown;
	readonly clonePath?: string;
	readonly mounted?: boolean;
	readonly digest?: unknown;
	/** `attach-disk`: whether the helper verified a memory snapshot for the disk it attached. */
	readonly memory?: unknown;
	/** `attach-disk`: the token a later detach of that disk must send. */
	readonly attachment?: unknown;
}

/** The form of a mount helper's refusal code that a `SnapshotError` keeps as `helperCode`. */
const HELPER_CODE_PATTERN = /^[a-z0-9-]{1,64}$/u;

/** The errors made from a mount helper's own refusal (`ok: false`): the helper answered, and did nothing. */
const mountHelperRefusals = new WeakSet<object>();

/**
 * Whether `error` is a mount helper's own refusal of a request (`ok: false`), so the helper did nothing. Any other
 * failure of a request, such as a lost or malformed answer, leaves unknown what the helper did.
 */
export function isMountHelperRefusal(error: unknown): boolean {
	return typeof error === "object" && error !== null && mountHelperRefusals.has(error);
}

function mapHelperError(op: string, code: unknown, message: string | undefined): SnapshotError {
	const known = typeof code === "string" ? code : undefined;
	const detail = message || `Mount helper "${op}" failed${known ? ` (${known})` : ""}.`;
	// The helper's own code, whichever of Atomic's codes it maps to, so a host can tell its refusals apart.
	const helperCode = known !== undefined && HELPER_CODE_PATTERN.test(known) ? { helperCode: known } : {};
	const refusal = (snapshotCode: SnapshotErrorCode, retryable: boolean): SnapshotError => {
		const error = new SnapshotError({ code: snapshotCode, message: detail, retryable, ...helperCode });
		mountHelperRefusals.add(error);
		return error;
	};
	if (known === "privileges" || known === "permission-denied" || known === "access-denied") {
		return refusal("privileges", false);
	}
	if (known === "digest-mismatch" || known === "corrupt" || known === "dirty-log") return refusal("corrupt", false);
	if (known === "not-mounted" || known === "not-found" || known === "not-attached") {
		return refusal("not-mounted", false);
	}
	if (known === "not-adopted") return refusal("wrong-base", false);
	if (known === "bad-generation") return refusal("chain-conflict", false);
	// The image holds more data than the helper digests: a helper with the same limit refuses it anywhere, unlike a full disk.
	if (known === "image-too-large") return refusal("image-over-limit", false);
	if (known === "enospc") return refusal("image-too-large", false);
	if (known === "checkpoint-timeout" || known === "busy" || known === "attached") return refusal("busy", true);
	return refusal("io", false);
}

/** The folders a mount helper names images and slots in. It is only ever sent IDs, never a path. */
export interface MountHelperFolders {
	/** The helper's images folder: an image is `<imageDir>/<imageId>.img`. */
	readonly imageDir?: string;
	/** The helper's slots folder: a worktree is mounted at `<slotDir>/<slot>.root`. */
	readonly slotDir?: string;
}

const MOUNT_HELPER_ID_RULE = "lowercase letters, digits and dashes, at most 63, not starting with a dash";

function helperFolderId(
	path: string,
	folder: string | undefined,
	kind: { readonly what: string; readonly suffix: string; readonly setting: string; readonly env: string },
): string {
	if (folder === undefined) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				`A mount helper names ${kind.what}s by ID, so Atomic needs the helper's ${kind.what}s folder. ` +
				`Set snapshots.${kind.setting} (or ${kind.env}) to it.`,
			retryable: false,
		});
	}
	const resolvedPath = resolve(path);
	const name = basename(resolvedPath);
	if (dirname(resolvedPath) !== resolve(folder)) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				`"${path}" isn't directly inside the mount helper's ${kind.what}s folder "${folder}", so the helper would ` +
				`use a different ${kind.what}. Use ${join(folder, `<id>${kind.suffix}`)}.`,
			retryable: false,
		});
	}
	const id = name.endsWith(kind.suffix) ? name.slice(0, -kind.suffix.length) : "";
	if (!MOUNT_HELPER_ID.test(id)) {
		throw new SnapshotError({
			code: "invalid-setting",
			message: `"${name}" isn't <id>${kind.suffix} with an ID of ${MOUNT_HELPER_ID_RULE}, which is all a mount helper accepts.`,
			retryable: false,
		});
	}
	return id;
}

/** The image ID a mount helper knows `imagePath` by: its file name without `.img`, inside the helper's images folder. */
export function mountHelperImageId(imagePath: string, folders: MountHelperFolders): string {
	return helperFolderId(imagePath, folders.imageDir, {
		what: "image",
		suffix: ".img",
		setting: "mountHelperImageDir",
		env: "ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR",
	});
}

/** The slot a mount helper knows `mountPoint` by: its folder name without `.root`, inside the helper's slots folder. */
export function mountHelperSlot(mountPoint: string, folders: MountHelperFolders): string {
	return helperFolderId(mountPoint, folders.slotDir, {
		what: "slot",
		suffix: ".root",
		setting: "mountHelperSlotDir",
		env: "ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR",
	});
}

/**
 * Refuses, before anything is made, a worktree the mount helper could not attach: an image outside its images
 * folder, a worktree folder outside its slots folder, or (for an attach against a record) a chain it doesn't accept.
 */
export function assertMountHelperTarget(
	folders: MountHelperFolders,
	target: { readonly imagePath: string | undefined; readonly mountPoint: string; readonly chain?: string },
): void {
	// The worktree folder first: its image is named after its slot when none is given, so a folder outside the slots
	// folder is the mistake to report, not the image path made for it.
	mountHelperSlot(target.mountPoint, folders);
	if (target.imagePath === undefined) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				"A mount helper attaches only images in its images folder, so name the image: pass --image " +
				`${join(folders.imageDir ?? "<mountHelperImageDir>", "<imageId>.img")} (imagePath).`,
			retryable: false,
		});
	}
	mountHelperImageId(target.imagePath, folders);
	if (target.chain !== undefined && !MOUNT_HELPER_ID.test(target.chain)) {
		throw new SnapshotError({
			code: "invalid-setting",
			message: `The mount helper keeps the chain with the image, and "${target.chain}" isn't a chain it accepts: use ${MOUNT_HELPER_ID_RULE}.`,
			retryable: false,
		});
	}
}

/**
 * The image a worktree in the mount helper's slot `<slotDir>/<slot>.root` uses when none is named: `<imageDir>/<slot>.img`.
 * `undefined` when the folders aren't set or the worktree isn't in a slot.
 */
export function defaultMountHelperImagePath(folders: MountHelperFolders, mountPoint: string): string | undefined {
	if (folders.imageDir === undefined) return undefined;
	const slot = mountHelperSlotIn(folders.slotDir, mountPoint);
	return slot === undefined ? undefined : join(resolve(folders.imageDir), `${slot}.img`);
}

/** How long one mount helper operation may take before Atomic gives up waiting for its answer. */
const MOUNT_HELPER_TIMEOUT_MS: Readonly<Record<string, number>> = {
	attach: 15 * 60_000,
	"attach-disk": 15 * 60_000,
	checkpoint: 15 * 60_000,
	open: 60_000,
	detach: 60_000,
	release: 5_000,
};

/** A clone a mount helper made: its read-only descriptor (or clone path on Windows), its handle and attestation. */
export interface MountHelperCheckpoint {
	readonly fd?: number;
	readonly clonePath?: string;
	readonly handle?: unknown;
	readonly attestation?: unknown;
	readonly position?: unknown;
}

/**
 * One JSON line to a mount helper and its one-line answer, with the read-only descriptors received through
 * `SCM_RIGHTS` (`MSG_CMSG_CLOEXEC`). The call takes the first `keep` descriptors (what `op` expects) and closes any
 * after them. A refusal, or an answer that isn't a JSON object, closes every descriptor that came with it. An answer
 * with more descriptors than an answer may carry arrives with none: its clone, when it names one, is given back before
 * the call refuses.
 */
async function mountHelperCall(
	socketPath: string,
	payload: Readonly<Record<string, unknown>>,
	signal?: AbortSignal,
	keep = 0,
): Promise<{ readonly data: HelperWireResponse; readonly fd?: number; readonly fds: readonly number[] }> {
	signal?.throwIfAborted();
	const op = String(payload.op);
	const native = loadNativeBlockdiff();
	let raw: {
		readonly responseJson: string;
		readonly fd?: number;
		readonly fds?: readonly number[];
		readonly descriptorsRefused?: boolean;
	};
	try {
		raw = await native.mountHelperRequest({
			socketPath,
			requestJson: JSON.stringify(payload),
			timeoutMs: MOUNT_HELPER_TIMEOUT_MS[op] ?? 60_000,
		});
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		if (/EACCES|EPERM|permission denied|access is denied/iu.test(msg)) {
			throw new SnapshotError({
				code: "privileges",
				message: `Permission denied connecting to mount helper "${socketPath}": ${msg}`,
				retryable: false,
				cause: error,
			});
		}
		throw new SnapshotError({
			code: "io",
			message: `Mount helper "${socketPath}" request failed: ${msg}`,
			retryable: false,
			cause: error,
		});
	}
	let parsed: unknown;
	let parseError: unknown;
	try {
		parsed = JSON.parse(raw.responseJson);
	} catch (error) {
		parseError = error;
	}
	if (parseError !== undefined || typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		for (const fd of descriptorsOf(raw)) native.closeNativeFd(fd);
		throw new SnapshotError({
			code: "corrupt",
			message:
				parseError !== undefined
					? `Mount helper "${socketPath}" returned invalid JSON.`
					: `Mount helper "${socketPath}" returned an answer that isn't a JSON object.`,
			retryable: false,
			...(parseError !== undefined ? { cause: parseError } : {}),
		});
	}
	const data = parsed as HelperWireResponse;
	if (raw.descriptorsRefused === true) {
		if (data.ok === true && data.handle !== undefined && op !== "release") {
			await mountHelperCall(socketPath, { op: "release", handle: data.handle }).catch(() => {});
		}
		throw new SnapshotError({
			code: "io",
			message: `Mount helper "${socketPath}" answered ${op} with more than 4 file descriptors, so all of them were closed and nothing was used.`,
			retryable: false,
		});
	}
	if (data.ok === false) {
		for (const fd of descriptorsOf(raw)) native.closeNativeFd(fd);
		throw mapHelperError(op, data.code, data.message);
	}
	// Only `ok: false` is a refusal: an answer that says neither leaves unknown what the helper did.
	if (data.ok !== true) {
		for (const fd of descriptorsOf(raw)) native.closeNativeFd(fd);
		throw new SnapshotError({
			code: "corrupt",
			message: `Mount helper "${socketPath}" answered ${op} without saying whether it was done ("ok" true or false).`,
			retryable: false,
		});
	}
	const received = descriptorsOf(raw);
	for (const extra of received.slice(keep)) native.closeNativeFd(extra);
	const fds = received.slice(0, keep);
	return { data, ...(fds[0] !== undefined ? { fd: fds[0] } : {}), fds };
}

/** Every descriptor an answer brought, in order; a build whose binding names only the first gives that one. */
function descriptorsOf(raw: { readonly fd?: number; readonly fds?: readonly number[] }): readonly number[] {
	return raw.fds ?? (raw.fd !== undefined ? [raw.fd] : []);
}

/** The files of a virtual machine's memory, in the order a sleep checkpoint sends their descriptors. */
export const MEMORY_CHECKPOINT_FILES = ["memory-ranges", "state.json", "config.json"] as const;

/**
 * A memory file a mount helper's sleep checkpoint handed over: a read-only descriptor, read with positioned reads and
 * never reopened by path, and the length the answer's attestation gives it. Close it with `closeMountHelperDescriptor`.
 */
export interface MountHelperMemoryFile {
	readonly name: (typeof MEMORY_CHECKPOINT_FILES)[number];
	readonly fd: number;
	readonly bytes: number;
}

/** How a mount helper controller attaches images and asks for checkpoints. */
export interface MountHelperControllerOptions {
	/**
	 * Attach each image as a virtual machine's disk (`attach-disk`), with no slot and nothing mounted on the host, and
	 * hand the helper's answer here.
	 */
	readonly attachDisk?: (answer: MountHelperAttachedDisk) => void;
	/**
	 * With `attachDisk`: where Atomic keeps the token the helper gives for each disk it attaches. The controller's own
	 * detach of such a disk sends it.
	 */
	readonly diskAttachments?: MountHelperDiskAttachments;
	/**
	 * Ask each checkpoint for the virtual machine's memory as it sleeps (`"sleep": true`), and hand its memory files
	 * here. Only an answer whose attestation marks the checkpoint as the last before the machine sleeps
	 * (`terminal: true`) and that carries exactly the three memory files is accepted.
	 */
	readonly sleepCheckpoint?: (files: readonly MountHelperMemoryFile[]) => void;
}

/**
 * The fields a mount helper signed into a checkpoint's attestation: the envelope's `payload`, base64url JSON. A sleep
 * checkpoint says there whether it is the machine's last before it sleeps (`terminal`) and how long its memory files
 * are (`memory`, `state` and `config`, each `{digest, bytes}`). Atomic doesn't check the signature, which is for
 * whoever the host hands the attestation to: it trusts these fields as much as the descriptors that come with them.
 */
function attestedFields(attestation: unknown): Readonly<Record<string, unknown>> | undefined {
	const payload =
		typeof attestation === "object" && attestation !== null
			? (attestation as { payload?: unknown }).payload
			: undefined;
	if (typeof payload !== "string") return undefined;
	try {
		const fields: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		return typeof fields === "object" && fields !== null && !Array.isArray(fields)
			? (fields as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function bytesOf(entry: unknown): number | undefined {
	const bytes = typeof entry === "object" && entry !== null ? (entry as { bytes?: unknown }).bytes : undefined;
	return typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
}

/**
 * The memory files of a sleep checkpoint's answer: the three descriptors after the clone's, in their fixed order, with
 * the lengths its attestation gives. Refuses an answer whose attestation can't be read, doesn't mark the checkpoint as
 * the machine's last before it sleeps or doesn't give each file's length, or that doesn't carry exactly three
 * descriptors, closing them.
 */
function sleepMemoryFiles(
	socketPath: string,
	data: HelperWireResponse,
	fds: readonly number[],
): readonly MountHelperMemoryFile[] {
	const memoryFds = fds.slice(1);
	const refuse = (why: string): never => {
		for (const fd of memoryFds) closeMountHelperDescriptor(fd);
		throw new SnapshotError({
			code: "io",
			message: `Mount helper "${socketPath}" answered the sleep checkpoint ${why}, so no memory image was saved and nothing was published.`,
			retryable: false,
		});
	};
	const attested = attestedFields(data.attestation) ?? refuse("without an attestation whose payload is a JSON object");
	if (attested.terminal !== true) {
		refuse("without marking it as the machine's last before it sleeps (terminal: true in its attestation)");
	}
	if (memoryFds.length !== MEMORY_CHECKPOINT_FILES.length) {
		refuse(`with ${memoryFds.length} memory files instead of ${MEMORY_CHECKPOINT_FILES.length}`);
	}
	const lengths = [bytesOf(attested.memory), bytesOf(attested.state), bytesOf(attested.config)];
	const unknown = MEMORY_CHECKPOINT_FILES.filter((_, i) => lengths[i] === undefined);
	if (unknown.length > 0) {
		refuse(`without the length of ${unknown.map((name) => `"${name}"`).join(", ")} in its attestation`);
	}
	return MEMORY_CHECKPOINT_FILES.map((name, i) => ({ name, fd: memoryFds[i]!, bytes: lengths[i]! }));
}

function checkpointFrom(
	socketPath: string,
	op: string,
	data: HelperWireResponse,
	fd: number | undefined,
): MountHelperCheckpoint {
	if (fd === undefined && !data.clonePath) {
		throw new SnapshotError({
			code: "io",
			message: `Mount helper "${socketPath}" ${op} returned neither a file descriptor nor a clonePath.`,
			retryable: false,
		});
	}
	return {
		...(fd !== undefined ? { fd } : {}),
		...(data.clonePath !== undefined ? { clonePath: data.clonePath } : {}),
		...(data.handle !== undefined ? { handle: data.handle } : {}),
		...(data.attestation !== undefined ? { attestation: data.attestation } : {}),
		...(data.position !== undefined ? { position: data.position } : {}),
	};
}

/** Closes a descriptor a mount helper handed this process. */
export function closeMountHelperDescriptor(fd: number | undefined): void {
	if (fd === undefined) return;
	try {
		loadNativeBlockdiff().closeNativeFd(fd);
	} catch {
		// Best-effort close.
	}
}

/**
 * A builder's checkpoint of its created image: `{op:"checkpoint", imageId}`. The helper keeps the clone until
 * `release`, and signs it with a `base` attestation.
 */
export async function checkpointMountHelperImage(
	socketPath: string,
	folders: MountHelperFolders,
	imagePath: string,
	signal?: AbortSignal,
): Promise<MountHelperCheckpoint> {
	const imageId = mountHelperImageId(imagePath, folders);
	const { data, fd } = await mountHelperCall(socketPath, { op: "checkpoint", imageId }, signal, 1);
	return checkpointFrom(socketPath, "checkpoint", data, fd);
}

/** Asks the helper again for the read-only descriptor of the clone it keeps under `handle`: `{op:"open", handle}`. */
export async function openMountHelperCheckpoint(
	socketPath: string,
	handle: unknown,
	signal?: AbortSignal,
): Promise<MountHelperCheckpoint> {
	const { data, fd } = await mountHelperCall(socketPath, { op: "open", handle }, signal, 1);
	return checkpointFrom(socketPath, "open", data, fd);
}

/**
 * Asks the helper to delete the clone it keeps under `handle`: `{op:"release", handle}`. Returns whether it was
 * still there; a handle the helper no longer knows (released, detached, or reset at boot) counts as released.
 */
export async function releaseMountHelperCheckpoint(
	socketPath: string,
	handle: unknown,
	signal?: AbortSignal,
): Promise<{ readonly alreadyReleased: boolean }> {
	try {
		await mountHelperCall(socketPath, { op: "release", handle }, signal);
		return { alreadyReleased: false };
	} catch (error) {
		if (error instanceof SnapshotError && error.code === "not-mounted") return { alreadyReleased: true };
		throw error;
	}
}

/**
 * Asks the helper to detach one image: `{op:"detach", imageId}`, and for a virtual machine's disk the token the helper
 * gave when it attached it, `attachment`. Returns whether it was already detached: an image the helper reports as not
 * attached (or doesn't know) has nothing to detach, so that counts as done, not as a failure.
 */
export async function detachMountHelperImage(
	socketPath: string,
	folders: MountHelperFolders,
	imagePath: string,
	signal?: AbortSignal,
	attachment?: string,
): Promise<{ readonly alreadyDetached: boolean }> {
	const imageId = mountHelperImageId(imagePath, folders);
	try {
		await mountHelperCall(
			socketPath,
			{ op: "detach", imageId, ...(attachment !== undefined ? { attachment } : {}) },
			signal,
		);
		return { alreadyDetached: false };
	} catch (error) {
		if (error instanceof SnapshotError && error.code === "not-mounted") return { alreadyDetached: true };
		throw attachment !== undefined ? withoutReplyText(error, imageId) : error;
	}
}

/** What a mount helper answered to `attach-disk`. */
export interface MountHelperAttachedDisk {
	/**
	 * Whether the helper also verified a memory snapshot of the disk's virtual machine, so the machine resumes its
	 * running programs from it rather than booting the disk (the helper's `"memory"` answer).
	 */
	readonly resumesFromMemory: boolean;
}

/** What a mount helper answered to `attach-disk`, with the token only the helper and Atomic's record of it hold. */
export interface MountHelperDiskAttach extends MountHelperAttachedDisk {
	/**
	 * The token the helper gave for this attach (its `"attachment"`, 32 lowercase hex characters): a later detach of the
	 * disk must send it. A helper without attachment tokens gives none. It is never printed or logged.
	 */
	readonly attachment?: string;
}

/** What a mount helper's attachment token looks like. */
const ATTACHMENT_PATTERN = /^[0-9a-f]{32}$/u;

/** The codes a mount helper refuses a detach with that Atomic knows: only these are kept from a detach's answer. */
const DETACH_HELPER_CODES: ReadonlySet<string> = new Set([
	"other-owner",
	"not-attached",
	"not-mounted",
	"not-found",
	"malformed",
	"busy",
	"attached",
	"privileges",
	"permission-denied",
	"access-denied",
]);

/**
 * The error of a detach that carried the attachment token of the disk `imageId`, without anything the helper sent back
 * in words: its message, its code, or a cause from reading its answer could echo the token. Atomic's code for it, the
 * helper's code when it is one Atomic knows, and whether it was the helper's own refusal stay as they were.
 */
function withoutReplyText(error: unknown, imageId: string): SnapshotError {
	const known = toSnapshotError(error);
	const helperCode =
		known.helperCode !== undefined && DETACH_HELPER_CODES.has(known.helperCode) ? known.helperCode : undefined;
	const safe = new SnapshotError({
		code: known.code,
		message:
			`The detach of "${imageId}" through the mount helper failed${helperCode !== undefined ? ` (${helperCode})` : ""}. ` +
			"What the helper sent back isn't shown, since the request carried the disk's attachment token.",
		retryable: known.retryable,
		...(helperCode !== undefined ? { helperCode } : {}),
	});
	if (isMountHelperRefusal(error)) mountHelperRefusals.add(safe);
	return safe;
}

/**
 * Where Atomic keeps the token a mount helper gives for each virtual machine's disk it attaches (`attach-disk`): a later
 * detach of that disk must send it, and only Atomic's own record holds it.
 */
export interface MountHelperDiskAttachments {
	/** Keeps `attachment` for the disk `imageId`. The attach counts as done only once it is kept. */
	readonly keep: (imageId: string, attachment: string) => Promise<void>;
	/** The token kept for the disk `imageId`, if any. */
	readonly find: (imageId: string) => Promise<string | undefined>;
	/** Forgets the token of the disk `imageId` once the helper has let the disk go. */
	readonly forget: (imageId: string) => Promise<void>;
}

/**
 * Asks the helper to attach `imagePath` as a virtual machine's disk, checked against the host's record of one
 * generation: `{op:"attach-disk", imageId, generation, record}`. Nothing is mounted on the host and no slot is named;
 * the answer carries no descriptor, and one sent anyway is closed.
 */
export async function attachMountHelperDisk(
	socketPath: string,
	folders: MountHelperFolders,
	target: {
		readonly imagePath: string;
		readonly expect?: unknown;
		readonly generation?: number;
		readonly signal?: AbortSignal;
	},
): Promise<MountHelperDiskAttach> {
	if (target.expect === undefined || target.generation === undefined) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				"A mount helper attaches a virtual machine's disk only against the host's record of one generation. Pass " +
				"--expect with the record and --expect-generation with the generation it names.",
			retryable: false,
		});
	}
	const imageId = mountHelperImageId(target.imagePath, folders);
	const { data, fd } = await mountHelperCall(
		socketPath,
		{ op: "attach-disk", imageId, generation: target.generation, record: target.expect },
		target.signal,
	);
	closeMountHelperDescriptor(fd);
	if (typeof data.memory !== "boolean") {
		throw new SnapshotError({
			code: "io",
			message: `Mount helper "${socketPath}" answered attach-disk without saying whether it verified a memory snapshot ("memory": true or false).`,
			retryable: false,
		});
	}
	if (
		data.attachment !== undefined &&
		(typeof data.attachment !== "string" || !ATTACHMENT_PATTERN.test(data.attachment))
	) {
		throw new SnapshotError({
			code: "io",
			message: `Mount helper "${socketPath}" answered attach-disk with an attachment token that isn't 32 lowercase hex characters, so Atomic can't detach that disk later.`,
			retryable: false,
		});
	}
	return {
		resumesFromMemory: data.memory,
		...(data.attachment !== undefined ? { attachment: data.attachment } : {}),
	};
}

/**
 * Out-of-process privileged mount helper client (`snapshots.mountHelper` /
 * `ATOMIC_SNAPSHOTS_MOUNT_HELPER`).
 *
 * Speaks one JSON-line request/response per connection over a Unix domain socket (Linux/macOS,
 * receiving read-only checkpoint fds via `SCM_RIGHTS` with `MSG_CMSG_CLOEXEC`) or Windows named
 * pipe (receiving read-only `clonePath` in a SYSTEM-owned folder). The helper is only ever sent IDs:
 * an image is `<folders.imageDir>/<imageId>.img` and a worktree is mounted at `<folders.slotDir>/<slot>.root`.
 */
export function createSocketMountController(
	socketPath: string,
	folders: MountHelperFolders = {},
	options: MountHelperControllerOptions = {},
): SnapshotMountController {
	// The tokens of the disks this controller attached, until each is detached.
	const attachments = new Map<string, string>();
	return {
		async mount({ imagePath, mountPoint, expect, generation, chain, signal }) {
			if (options.attachDisk !== undefined) {
				const answer = await attachMountHelperDisk(socketPath, folders, { imagePath, expect, generation, signal });
				if (answer.attachment !== undefined) {
					const imageId = mountHelperImageId(imagePath, folders);
					try {
						await options.diskAttachments?.keep(imageId, answer.attachment);
					} catch (error) {
						// A disk whose token Atomic can't keep, Atomic could never detach again: it lets it go now. Once the helper
						// has, the attach came to nothing, as if the helper had refused it.
						// Not under the caller's signal, which may be what stopped the restore: the helper's own time limit bounds it.
						const detached = await detachMountHelperImage(
							socketPath,
							folders,
							imagePath,
							undefined,
							answer.attachment,
						).then(
							() => true,
							() => false,
						);
						if (!detached) throw error;
						const undone = new SnapshotError({
							code: toSnapshotError(error).code,
							message: `Atomic couldn't keep the token of the disk the mount helper attached, so it detached the disk again: ${toSnapshotError(error).message}`,
							retryable: false,
							cause: error,
						});
						mountHelperRefusals.add(undone);
						throw undone;
					}
					attachments.set(imageId, answer.attachment);
				}
				options.attachDisk({ resumesFromMemory: answer.resumesFromMemory });
				return;
			}
			const imageId = mountHelperImageId(imagePath, folders);
			const slot = mountHelperSlot(mountPoint, folders);
			if (expect === undefined) {
				await mountHelperCall(socketPath, { op: "attach", imageId, slot }, signal);
				return;
			}
			if (generation === undefined) {
				throw new SnapshotError({
					code: "invalid-setting",
					message:
						"A mount helper checks an image against a record of one generation, and Atomic was not told which " +
						"generation the record names. Pass --expect-generation with --expect.",
					retryable: false,
				});
			}
			assertMountHelperTarget(folders, { imagePath, mountPoint, ...(chain !== undefined ? { chain } : {}) });
			await mountHelperCall(
				socketPath,
				{ op: "attach", imageId, slot, generation, record: expect, ...(chain !== undefined ? { chain } : {}) },
				signal,
			);
		},

		async unmount({ imagePath, signal }) {
			// A restore into a slot this machine never attached detaches first; an image that isn't attached is done.
			if (options.attachDisk === undefined) {
				await detachMountHelperImage(socketPath, folders, imagePath, signal);
				return;
			}
			// A virtual machine's disk is detached with the token of the attach that holds it, when Atomic has one.
			const imageId = mountHelperImageId(imagePath, folders);
			const attachment = attachments.get(imageId) ?? (await options.diskAttachments?.find(imageId));
			await detachMountHelperImage(socketPath, folders, imagePath, signal, attachment);
			attachments.delete(imageId);
			if (attachment !== undefined) await options.diskAttachments?.forget(imageId);
		},

		async checkpoint({ imagePath, chain, generation, baseId, turn, helperBaseId, signal }) {
			const { data, fd, fds } = await mountHelperCall(
				socketPath,
				{
					op: "checkpoint",
					imageId: mountHelperImageId(imagePath, folders),
					generation,
					baseId: helperBaseId ?? baseId,
					chain,
					...(turn !== undefined ? { turn } : {}),
					...(options.sleepCheckpoint !== undefined ? { sleep: true } : {}),
				},
				signal,
				// The clone's descriptor, and with a sleep checkpoint the three memory files' after it.
				options.sleepCheckpoint !== undefined ? 1 + MEMORY_CHECKPOINT_FILES.length : 1,
			);
			if (options.sleepCheckpoint !== undefined && fd !== undefined) {
				let files: readonly MountHelperMemoryFile[];
				try {
					files = sleepMemoryFiles(socketPath, data, fds);
				} catch (error) {
					closeMountHelperDescriptor(fd);
					if (data.handle !== undefined) {
						await mountHelperCall(socketPath, { op: "release", handle: data.handle }).catch(() => {});
					}
					throw error;
				}
				options.sleepCheckpoint(files);
			}
			if (fd === undefined && process.platform !== "win32") {
				// On Linux and macOS a checkpoint is read only through the descriptor the helper hands over: a path could
				// name other bytes between the diff and the secret scan. Give the clone back and refuse.
				if (data.handle !== undefined) {
					await mountHelperCall(socketPath, { op: "release", handle: data.handle }).catch(() => {});
				}
				throw new SnapshotError({
					code: "io",
					message: `Mount helper "${socketPath}" answered checkpoint without a file descriptor; on Linux and macOS Atomic reads a checkpoint only through the descriptor the helper sends, so nothing was saved.`,
					retryable: false,
				});
			}
			return checkpointFrom(socketPath, "checkpoint", data, fd);
		},

		async release({ fd, handle, signal }) {
			// Close our copy of the descriptor first: an open descriptor keeps the clone's blocks after the helper deletes it.
			closeMountHelperDescriptor(fd);
			if (handle !== undefined) await mountHelperCall(socketPath, { op: "release", handle }, signal);
		},

		async imageDigest({ imagePath, signal }) {
			// A helper that can't tell (the image is attached, or it doesn't know the request) answers with an error.
			const { data, fd } = await mountHelperCall(
				socketPath,
				{ op: "image-digest", imageId: mountHelperImageId(imagePath, folders) },
				signal,
			);
			closeMountHelperDescriptor(fd);
			return typeof data.digest === "string" ? data.digest : undefined;
		},
	};
}

/**
 * The content digest the host's controller gives for the image it owns at `imagePath`, now (see
 * SnapshotMountController.imageDigest): `undefined` when it gives none, can't tell, or fails.
 */
export async function hostImageDigest(
	controller: SnapshotMountController,
	context: { readonly imagePath: string; readonly mountPoint: string; readonly signal?: AbortSignal },
): Promise<string | undefined> {
	if (typeof controller.imageDigest !== "function") return undefined;
	const digest = await controller.imageDigest(context).catch(() => undefined);
	return typeof digest === "string" && digest.length > 0 && digest.length <= 1024 ? digest : undefined;
}

/** Whether a host's digest recorded earlier and one it gives now both exist and are equal. */
export function sameHostDigest(recorded: string | undefined, now: string | undefined): boolean {
	return recorded !== undefined && now !== undefined && recorded === now;
}

/** Whether the system's sudo runs root's programs without asking for a password. */
let cachedLinuxSudoAvailable: boolean | undefined;

async function linuxNeedsPrivilegePrefix(): Promise<readonly string[] | null> {
	if (typeof process.getuid === "function" && process.getuid() === 0) {
		return [];
	}
	// sudo, and the program it is asked to run, both come from the system's own folders.
	const sudo = await findPrivilegedProgram("sudo");
	if (sudo === undefined) return null;
	if (cachedLinuxSudoAvailable === undefined) {
		try {
			const yes = await findPrivilegedProgram("true");
			cachedLinuxSudoAvailable = yes !== undefined && (await runCommandAsync(sudo, ["-n", yes])).exitCode === 0;
		} catch {
			cachedLinuxSudoAvailable = false;
		}
	}
	return cachedLinuxSudoAvailable ? [sudo, "-n"] : null;
}

function linuxPrivilegesError(action: string, detail?: string): SnapshotError {
	return new SnapshotError({
		code: "privileges",
		message:
			`Linux disk-image ${action} requires root privileges (or CAP_SYS_ADMIN). ` +
			`Run with sudo, configure snapshots.mountHelper, or supply a custom mountController hook.${detail ? ` (${detail})` : ""}`,
		retryable: false,
	});
}

function windowsPrivilegesError(action: string, detail?: string): SnapshotError {
	return new SnapshotError({
		code: "privileges",
		message:
			`Windows VHDX ${action} requires Administrator privileges. ` +
			`Run in an elevated shell, configure snapshots.mountHelper, or supply a custom mountController hook.${detail ? ` (${detail})` : ""}`,
		retryable: false,
	});
}

/** The guide's list of what each system needs to mount worktree images. */
const MOUNT_PERMISSIONS_DOCS_URL = "https://docs.bastani.ai/worktree-snapshots#before-you-begin";

/**
 * PowerShell that stops a script with `NOTADMIN` and exit code 9 when it doesn't run elevated, before it makes or
 * attaches anything: Windows lets only an Administrator attach a VHDX, and a refusal part way through comes back as a
 * CIM error that doesn't say so.
 */
export const WINDOWS_ADMINISTRATOR_GUARD =
	"if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Write-Output 'NOTADMIN'; exit 9 }";

/** The refusal for a process that isn't elevated, as `WINDOWS_ADMINISTRATOR_GUARD` reports it. */
function windowsNotAdministratorError(): SnapshotError {
	return new SnapshotError({
		code: "privileges",
		message: `Mounting worktree images on Windows needs an Administrator shell or a mount helper: run Atomic as Administrator, or set snapshots.mountHelper (see ${MOUNT_PERMISSIONS_DOCS_URL}).`,
		retryable: false,
	});
}

/**
 * What a PowerShell error says, in its first line: without the error record PowerShell prints after it (`At line:`,
 * the script excerpt, `CategoryInfo`, `FullyQualifiedErrorId`).
 */
function powershellErrorText(text: string): string {
	const first = text.split(/\r?\n/u).find((line) => line.trim() !== "") ?? text;
	const record = first.search(/\sAt line:/u);
	return (record >= 0 ? first.slice(0, record) : first).trim();
}

/** The error for a PowerShell script that failed doing `action`. */
export function windowsCommandFailure(
	action: string,
	res: CommandResult,
	options: {
		/** The script checked that it runs elevated (WINDOWS_ADMINISTRATOR_GUARD): a denial then isn't about privileges. */
		readonly elevated?: boolean;
	} = {},
): SnapshotError {
	if (/^NOTADMIN\s*$/mu.test(res.stdout)) return windowsNotAdministratorError();
	const msg = powershellErrorText(res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`);
	if (
		!options.elevated &&
		/access is denied|access denied|requires elevation|administrator|unauthorized/iu.test(msg)
	) {
		return windowsPrivilegesError(action, msg);
	}
	return new SnapshotError({ code: "io", message: `Failed to ${action}: ${msg}`, retryable: false });
}

async function runLinuxPrivileged(
	command: string,
	args: readonly string[],
	action: string,
	signal?: AbortSignal,
	cwd?: string,
	direct = false,
): Promise<CommandResult> {
	const res = await runLinuxPrivilegedCommand(command, args, action, signal, cwd, direct);
	if (res.exitCode !== 0) {
		throw await linuxCommandFailure(action, res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`);
	}
	return res;
}

/** Runs `command` as root, as `runLinuxPrivileged` does, and returns what it did whatever its exit status. */
async function runLinuxPrivilegedCommand(
	command: string,
	args: readonly string[],
	action: string,
	signal?: AbortSignal,
	cwd?: string,
	direct = false,
): Promise<CommandResult> {
	const prefix = direct ? [] : await linuxNeedsPrivilegePrefix();
	if (prefix === null) {
		throw linuxPrivilegesError(action);
	}
	// The program comes from the system's own folders, and sudo is given its path, never a name to look up itself.
	const program = await findPrivilegedProgram(command);
	if (program === undefined) throw await missingToolsError([command]);
	const cmd = prefix.length > 0 ? prefix[0]! : program;
	const fullArgs = prefix.length > 0 ? [...prefix.slice(1), program, ...args] : [...args];
	return await runCommandAsync(cmd, fullArgs, { signal, ...(cwd ? { cwd } : {}) });
}

/** The error for a privileged Linux command that failed with `detail`. */
async function linuxCommandFailure(action: string, detail: string, cause?: unknown): Promise<SnapshotError> {
	// `sudo -n TOOL` reports a tool that isn't installed (or is gone from its path) this way rather than with ENOENT.
	const notFound = /^sudo: ([\w./+-]+): command not found/mu.exec(detail)?.[1];
	if (notFound !== undefined) return await missingToolsError([notFound], cause);
	const containerRefusal = await containerLoopMountRefusal(detail);
	if (containerRefusal !== undefined) return containerRefusal;
	if (/operation not permitted|permission denied|must be superuser|a password is required/iu.test(detail)) {
		return linuxPrivilegesError(action, detail);
	}
	return new SnapshotError({
		code: "io",
		message: `Failed to ${action}: ${detail}`,
		retryable: false,
		...(cause !== undefined ? { cause } : {}),
	});
}

/**
 * The command that makes `folder` the shell's current folder: `cd DIR`, or on Windows PowerShell's
 * `Set-Location -LiteralPath`, which also changes the drive and takes `[` and `]` in a name literally.
 */
export function changeFolderCommand(folder: string, platform: NodeJS.Platform = process.platform): string {
	const word = quoteShellWord(folder, platform);
	return platform === "win32" ? `Set-Location -LiteralPath ${word}` : `cd ${word}`;
}

/**
 * `command` run from `folder`, and only once the shell is there: `cd DIR && COMMAND`, or on Windows
 * `Set-Location -LiteralPath 'DIR' -ErrorAction Stop; COMMAND` (Windows PowerShell 5.1 has no `&&`; a failed
 * `Set-Location` then stops the line).
 */
export function commandInFolder(folder: string, command: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32"
		? `${changeFolderCommand(folder, platform)} -ErrorAction Stop; ${command}`
		: `${changeFolderCommand(folder, platform)} && ${command}`;
}

/**
 * The command that removes the link `link` itself and leaves what it points to as it is: `rm -- LINK`, or on Windows
 * `(Get-Item -LiteralPath 'LINK' -Force).Delete()`, which deletes a junction or symbolic link as one item. Windows
 * PowerShell 5.1's `Remove-Item` instead asks about a junction's "children", and can delete them.
 */
export function removeLinkCommand(link: string, platform: NodeJS.Platform = process.platform): string {
	const word = quoteShellWord(link, platform);
	if (platform !== "win32") return `rm -- ${word}`;
	// A bare word is only `[\w.\\/:-]`, so quoting one is literal; PowerShell would read a bare `-w` as a parameter.
	return `(Get-Item -LiteralPath ${word.startsWith("-") ? `'${word}'` : word} -Force).Delete()`;
}

/**
 * `name (pid N)` for up to `limit` processes using the file system mounted at `mountPoint`: the process IDs `fuser`
 * prints on standard output (its table and access letters go to standard error), named from `/proc`, else `lsof`.
 */
async function listLinuxMountHolders(mountPoint: string, limit = 6): Promise<string[]> {
	const signal = AbortSignal.timeout(2_000);
	const fuser = await runCommandAsync("fuser", ["-m", mountPoint], { cwd: "/", signal }).catch(() => undefined);
	const pids = [...new Set((fuser?.stdout ?? "").split(/\s+/u).filter((token) => /^\d+$/u.test(token)))];
	const named: string[] = [];
	for (const pid of pids) {
		// A process that ended since `fuser` listed it holds nothing any more.
		const name = await readFile(`/proc/${pid}/comm`, "utf8").catch(() => undefined);
		if (name === undefined) continue;
		named.push(`${holderName(name)} (pid ${pid})`);
		if (named.length >= limit) return named;
	}
	if (named.length > 0) return named;
	const lsof = await runCommandAsync("lsof", ["-F", "pc", "+f", "--", mountPoint], { cwd: "/", signal }).catch(
		() => undefined,
	);
	return lsof?.exitCode === 0 ? lsofHolders(lsof.stdout, limit) : [];
}

/** `command (pid N)` for up to `limit` processes in `lsof -F pc` output; a process ID that isn't digits is skipped. */
function lsofHolders(stdout: string, limit: number): string[] {
	const summary: string[] = [];
	let pid = "";
	for (const line of stdout.split(/\r?\n/u)) {
		if (line.startsWith("p")) pid = /^\d+$/u.test(line.slice(1)) ? line.slice(1) : "";
		else if (line.startsWith("c") && pid) {
			summary.push(`${holderName(line.slice(1))} (pid ${pid})`);
			if (summary.length >= limit) break;
		}
	}
	return summary;
}

/**
 * A program name as a busy message shows it: any program can choose its own name, so control characters and line
 * breaks become `?` and it is cut at 64 characters.
 */
export function holderName(raw: string): string {
	const name = raw
		.trim()
		.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "?")
		.slice(0, 64);
	return name.length > 0 ? name : "unknown";
}

/**
 * Replays and cleanly seals the XFS log of an already-cloned private checkpoint image while the
 * live worktree is unfrozen and running, so stored snapshots always carry a clean filesystem log.
 * The copy is mounted for an instant inside a private folder that only this account can open (the
 * mount covers its own mount point, not that folder), without running programs from it. Its folders
 * are removed one by one, never recursively, and only once the copy is no longer mounted; when that
 * can't be confirmed they stay, and the error names them.
 */
async function cleanClonedLinuxXfsLog(clonePath: string, signal?: AbortSignal): Promise<void> {
	const stagingDir = await mkdtemp(join(dirname(clonePath), `.atomic-logclean-${await tempOwnerName()}-`));
	const logCleanDir = join(stagingDir, "mnt");
	let failure: unknown;
	try {
		await mkdir(logCleanDir, { mode: 0o700 });
		// Names the copy mounted here, so a later save can detach it if this process is killed or the unmount fails.
		await writeFile(logReplayImageRecord(stagingDir), resolve(clonePath), { mode: 0o600, flag: "wx" });
		await runLinuxPrivileged(
			"mount",
			["-o", "loop,nouuid,nosuid,nodev,noexec,noatime", clonePath, logCleanDir],
			`replay XFS log on checkpoint "${clonePath}"`,
			signal,
			"/",
		);
		await runLinuxPrivileged(
			"umount",
			[logCleanDir],
			`unmount log-cleaned checkpoint "${clonePath}"`,
			undefined,
			"/",
		);
		await fdatasyncFile(clonePath);
	} catch (error) {
		failure = error ?? new Error("replaying the copy's log failed");
	}
	if (await mountMaybeAt(logCleanDir)) {
		await runLinuxPrivileged(
			"umount",
			[logCleanDir],
			`unmount log-cleaned checkpoint "${clonePath}"`,
			undefined,
			"/",
		).catch(() => {});
		if (await mountMaybeAt(logCleanDir)) {
			throw new SnapshotError({
				code: "io",
				message:
					`A private copy of the worktree image is still mounted at "${logCleanDir}", so this save was not ` +
					"published. You can save again now; a save after this process has ended detaches the copy and removes " +
					`"${stagingDir}". To detach it sooner, run \`sudo umount ${quoteShellWord(logCleanDir)}\`.`,
				retryable: false,
				...(failure !== undefined ? { cause: failure } : {}),
			});
		}
	}
	await rmdir(logCleanDir).catch(() => {});
	await unlink(logReplayImageRecord(stagingDir)).catch(() => {});
	await rmdir(stagingDir).catch(() => {});
	if (failure !== undefined) throw failure;
}

/**
 * Detaches the copy a killed save left mounted in the log-replay folder `staging` (see MOUNT_STAGING_PREFIX in
 * markers.ts), so a sweep can then remove the folder. Detaches only when the folder is a real folder of this account
 * (no link anywhere in its path), exactly one mount sits at its `mnt`, and that mount is an XFS loop mount of exactly
 * the copy the folder's `image` record names; anything else stays.
 */
const MAX_LOG_REPLAY_RECORD_BYTES = 64 * 1024;

export async function detachStaleLogReplayCopy(staging: string): Promise<void> {
	if (process.platform !== "linux") return;
	const path = resolve(staging);
	const st = await lstat(path).catch(() => undefined);
	if (st === undefined || !st.isDirectory() || st.uid !== process.getuid?.()) return;
	const recordPath = logReplayImageRecord(path);
	let expected = "";
	let handle: FileHandle | undefined;
	try {
		handle = await open(
			recordPath,
			fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
		);
		const recordStat = await handle.stat();
		if (!recordStat.isFile() || recordStat.size > MAX_LOG_REPLAY_RECORD_BYTES) return;
		const buf = Buffer.allocUnsafe(MAX_LOG_REPLAY_RECORD_BYTES + 1);
		let total = 0;
		while (total < buf.length) {
			const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
			if (bytesRead === 0) break;
			total += bytesRead;
		}
		if (total > MAX_LOG_REPLAY_RECORD_BYTES) return;
		expected = buf.subarray(0, total).toString("utf8").trim();
	} catch {
		return;
	} finally {
		await handle?.close().catch(() => {});
	}
	if (expected === "") return;
	const folder = join(path, "mnt");
	const mountInfo = await readFile("/proc/self/mountinfo", "utf8").catch(() => "");
	// mountinfo shows paths with every link resolved, so a folder path through a link matches nothing.
	const mounts = mountInfo
		.split("\n")
		.map((line) => {
			const sep = line.indexOf(" - ");
			if (sep < 0) return undefined;
			const left = line.slice(0, sep).split(" ");
			const [fsType, source] = line.slice(sep + 3).split(" ");
			return {
				mountPoint: left[4] === undefined ? undefined : decodeMountInfoField(left[4]),
				fsType,
				source: source === undefined ? "" : decodeMountInfoField(source),
			};
		})
		.filter((mount) => mount?.mountPoint === folder);
	if (mounts.length !== 1) return;
	const mount = mounts[0]!;
	if (mount.fsType !== "xfs" || !/^\/dev\/loop\d+$/u.test(mount.source)) return;
	const backing = (await readFile(`/sys/block/${basename(mount.source)}/loop/backing_file`, "utf8").catch(() => ""))
		.trim()
		.replace(/ \(deleted\)$/u, "");
	if (backing !== expected) return;
	await runLinuxPrivileged("umount", [folder], `detach the copy left mounted at "${folder}"`, undefined, "/");
}

/** Whether something may be mounted at `folder`: true when it is, or when the list of mounts can't be read. */
async function mountMaybeAt(folder: string): Promise<boolean> {
	const target = await realpath(folder).catch(() => resolve(folder));
	return await readLinuxMountPoints().then(
		(mountPoints) => mountPoints.includes(target),
		() => true,
	);
}

/** Facts about this process that decide whether it can loop-mount a disk image. */
export interface LinuxMountFacts {
	readonly isRoot: boolean;
	readonly sudoAvailable: boolean;
	readonly hasLoopControl: boolean;
	/** Effective capability mask of this process (`CapEff`), when readable. */
	readonly capEff?: bigint;
	/** Capability bounding set (`CapBnd`), which limits what `sudo` can gain, when readable. */
	readonly capBnd?: bigint;
}

const CAP_DAC_OVERRIDE = 1n << 1n;
const CAP_SYS_ADMIN = 1n << 21n;

/** How to let a container mount disk images, as Docker, Podman and dev containers take it. */
export const CONTAINER_MOUNT_FIX =
	"Run the container with --privileged, or with --cap-add SYS_ADMIN --device /dev/loop-control " +
	"--device /dev/loop0 --device /dev/loop1 --device /dev/loop2 --device /dev/loop3 --device /dev/loop4 " +
	"--device /dev/loop5 --device /dev/loop6 --device /dev/loop7 --security-opt apparmor=unconfined; " +
	"or set snapshots.mountHelper to a helper on the host that mounts the images.";

/** How to give a container a loop device when every one it was given is in use on the host. */
const MORE_LOOP_DEVICES_FIX =
	"Give the container the host's next free loop device as well: on the host, `sudo losetup -f` prints it, creating it if it doesn't exist yet; add the device it printed to the container's flags, for example --device /dev/loop8.";

/** The major and minor numbers of a device number (`st_dev` or `st_rdev`), as Linux encodes them. */
function deviceNumbers(dev: bigint): { readonly major: bigint; readonly minor: bigint } {
	return {
		major: ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn),
		minor: (dev & 0xffn) | ((dev >> 12n) & ~0xffn),
	};
}

/**
 * The loop devices this container was given, each with whether the host uses it. A `/dev/loopN` name proves nothing
 * (a container's device mappings can rename a device, and a plain file can have that name), so each must be a block
 * device, and its device number is looked up in the host's `/sys/dev/block`. There, a loop device in use has a
 * `loop/backing_file`. One not in use has no `loop` folder at all, the same as a block device that isn't a loop device,
 * so anything but a backing file leaves `busy` `undefined`: only devices all shown in use count as all in use.
 */
async function containerLoopDevices(): Promise<readonly { readonly index: number; readonly busy?: boolean }[]> {
	const names = await readdir("/dev").catch(() => [] as string[]);
	const loops: { index: number; busy?: boolean }[] = [];
	for (const name of names) {
		const index = /^loop(\d+)$/u.exec(name)?.[1];
		if (index === undefined) continue;
		const device = await stat(`/dev/${name}`, { bigint: true }).catch(() => undefined);
		if (device === undefined || !device.isBlockDevice()) continue;
		const { major, minor } = deviceNumbers(device.rdev);
		const busy = await readFile(`/sys/dev/block/${major}:${minor}/loop/backing_file`, "utf8").then(
			(backing) => (backing.trim() !== "" ? true : undefined),
			() => undefined,
		);
		loops.push({ index: Number(index), ...(busy !== undefined ? { busy } : {}) });
	}
	return loops.sort((a, b) => a.index - b.index);
}

/** `/dev/loop0 to /dev/loop7` for a run of loop devices, else the devices one by one. */
function loopDeviceRange(loops: readonly { readonly index: number }[]): string {
	const first = loops[0]!.index;
	const last = loops.at(-1)!.index;
	if (loops.length > 1 && last - first + 1 === loops.length) return `/dev/loop${first} to /dev/loop${last}`;
	return loops.map((loop) => `/dev/loop${loop.index}`).join(", ");
}

/** Whether this process runs in a container (Docker, Podman, or a runtime that sets `container`). */
export async function runsInContainer(): Promise<boolean> {
	if (process.env.container !== undefined && process.env.container !== "") return true;
	for (const marker of ["/.dockerenv", "/run/.containerenv"]) {
		if (
			await lstat(marker).then(
				() => true,
				() => false,
			)
		)
			return true;
	}
	return false;
}

/**
 * The AppArmor profile this process runs under when that profile is enforced, such as Docker's `docker-default`, or
 * `undefined` when it runs unconfined, in complain mode, or under another security module.
 */
async function enforcedAppArmorProfile(): Promise<string | undefined> {
	for (const path of ["/proc/self/attr/apparmor/current", "/proc/self/attr/current"]) {
		const label = (await readFile(path, "utf8").catch(() => "")).replace(/\0/gu, "").trim();
		if (label === "") continue;
		return /^(\S+) \((?:enforce|kill)\)$/u.exec(label)?.[1];
	}
	return undefined;
}

/**
 * The refusal for a loop mount that a container's setup blocked, from `mount`'s error `detail`, or `undefined` when
 * that isn't why it failed: the loop devices themselves weren't passed in, or an enforced AppArmor profile (Docker's
 * default one denies every mount) refused it.
 */
async function containerLoopMountRefusal(detail: string): Promise<SnapshotError | undefined> {
	if (!/^mount: /mu.test(detail) || !(await runsInContainer())) return undefined;
	const firstLine = detail.split(/\r?\n/u)[0]!.trim();
	let cause: string | undefined;
	if (/failed to setup loop device/iu.test(detail)) {
		const loops = await containerLoopDevices();
		if (loops.length > 0) {
			// The flags that pass loop devices are in place; the host just has no free one among them.
			const allBusy = loops.every((loop) => loop.busy === true);
			const inUse = allBusy
				? `Every loop device this container has (${loopDeviceRange(loops)}) is in use, so mount couldn't set one up for the worktree image (${firstLine}).`
				: `This container has loop devices (${loopDeviceRange(loops)}), but mount couldn't set one up for the worktree image (${firstLine}), as when the host already uses each of them.`;
			return new SnapshotError({
				code: "privileges",
				message: `${inUse} ${MORE_LOOP_DEVICES_FIX}`,
				retryable: false,
			});
		}
		cause = `This container has /dev/loop-control but not the loop devices themselves (/dev/loop0 and so on), so mount couldn't set one up for the worktree image (${firstLine}).`;
	} else {
		const profile = await enforcedAppArmorProfile();
		if (profile !== undefined || /cannot mount \/dev\/loop\d+ read-only/iu.test(detail)) {
			cause = `This container's AppArmor profile${profile !== undefined ? ` (${profile})` : ""} blocks mounts, so mount was refused the worktree image (${firstLine}); Docker's default profile does this even with --cap-add SYS_ADMIN.`;
		}
	}
	if (cause === undefined) return undefined;
	return new SnapshotError({ code: "privileges", message: `${cause} ${CONTAINER_MOUNT_FIX}`, retryable: false });
}

/**
 * Why this process can't loop-mount a disk image, or `undefined` when it can. A root process inside a default
 * container has neither a loop device nor CAP_SYS_ADMIN, so mount fails with a bare "No such file or directory".
 */
export function linuxMountBlocker(facts: LinuxMountFacts): SnapshotError | undefined {
	if (!facts.isRoot && !facts.sudoAvailable) return linuxPrivilegesError("mount");
	const caps = facts.isRoot ? facts.capEff : facts.capBnd;
	const missing = [
		...(facts.hasLoopControl ? [] : ["a loop device (/dev/loop-control)"]),
		...(caps !== undefined && (caps & CAP_SYS_ADMIN) === 0n ? ["the CAP_SYS_ADMIN capability"] : []),
	];
	if (missing.length === 0) return undefined;
	return new SnapshotError({
		code: "privileges",
		message:
			`Linux disk-image snapshots mount the worktree from a disk image, which needs ${missing.join(" and ")}; ` +
			`this process has no access to ${missing.length > 1 ? "them" : "it"}, as in a container started without extra privileges, so it can't mount disk images. ` +
			CONTAINER_MOUNT_FIX,
		retryable: false,
	});
}

async function readLinuxCapability(field: "CapEff" | "CapBnd"): Promise<bigint | undefined> {
	try {
		const status = await readFile("/proc/self/status", "utf8");
		const hex = new RegExp(`^${field}:\\s*([0-9a-f]+)$`, "mu").exec(status)?.[1];
		return hex === undefined ? undefined : BigInt(`0x${hex}`);
	} catch {
		return undefined;
	}
}

let linuxMountCheck: Promise<SnapshotError | undefined> | undefined;

/** Fails before any image is built or mounted when this process can't loop-mount a disk image. */
async function assertLinuxCanMount(): Promise<void> {
	linuxMountCheck ??= (async () => {
		const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
		const sudoAvailable = !isRoot && (await linuxNeedsPrivilegePrefix()) !== null;
		const [hasLoopControl, capEff, capBnd] = await Promise.all([
			lstat("/dev/loop-control").then(
				() => true,
				() => false,
			),
			readLinuxCapability("CapEff"),
			readLinuxCapability("CapBnd"),
		]);
		return linuxMountBlocker({ isRoot, sudoAvailable, hasLoopControl, capEff, capBnd });
	})();
	const blocker = await linuxMountCheck;
	if (blocker) throw blocker;
}

const LINUX_THAW_TIMEOUT_MS = 30_000;

/**
 * The process that freezes a worktree and unfreezes it again if the process that asked for the freeze stops first. It
 * runs `<command> --freeze <mount point>`, reports `frozen`, then waits for its input to close, and runs
 * `<command> --unfreeze <mount point>` unless it read `thawed` before. The freeze and the decision to undo it happen in
 * this one process, in that order: however the asking process ends (SIGKILL, the out-of-memory killer, a crash), even
 * while the freeze is still running, the system closes that input and the worktree resumes once the freeze is done. It
 * runs in its own session from `/`, so a signal to the asking process's group or a closed terminal doesn't stop it, and
 * it never keeps the worktree busy.
 */
export interface FreezeGuard {
	readonly pid: number;
	/** The paused file system, through the guard's own open handle to it: `/proc/<guard pid>/fd/3`. */
	readonly root: string;
	/** The worktree was unfrozen: the guard exits without unfreezing it. */
	disarm(): void;
	/** The guard unfreezes the worktree now, for a worktree that may still be frozen. */
	fire(): void;
	/** Settles once the guard has ended, and with it let go of the worktree folder. */
	readonly ended: Promise<void>;
}

// The guard holds the worktree folder open as its descriptor 3 and names it only through that descriptor, so the pause
// and its undo reach exactly the file system that was verified, whatever is mounted at the folder meanwhile. It stays
// alive while the undo runs, so the descriptor's path stays valid.
const FREEZE_GUARD_SCRIPT = [
	"trap '' PIPE",
	"root=/proc/$$/fd/3",
	'"$@" --freeze "$root" || exit $?',
	"echo frozen",
	"IFS= read -r line",
	'[ "$line" = thawed ] || "$@" --unfreeze "$root"',
].join("\n");

/**
 * Freezes the file system of the open folder `rootFd` through a {@link FreezeGuard} that runs `command` (for example
 * `sudo -n fsfreeze`). Resolves once it is frozen. When the freeze fails, rejects with the command's error text; an
 * aborted `signal` stops waiting, and the guard unfreezes the file system once its freeze is done.
 */
export async function freezeUnderGuard(
	rootFd: number,
	command: readonly string[],
	signal?: AbortSignal,
): Promise<FreezeGuard> {
	signal?.throwIfAborted();
	// The guard's shell would look the program up on PATH itself, an empty or relative entry included.
	const [name, ...rest] = command;
	const program =
		name === undefined || (/[\\/]/u.test(name) && !name.startsWith("/"))
			? undefined
			: await findPrivilegedProgram(name);
	if (program === undefined) throw await missingToolsError(name === undefined ? [] : [name]);
	// A stop that came while the program was looked up: nothing is started.
	signal?.throwIfAborted();
	const child = spawn("/bin/sh", ["-c", FREEZE_GUARD_SCRIPT, "atomic-freeze-guard", program, ...rest], {
		cwd: "/",
		env: removeAtomicCredentials(process.env),
		detached: true,
		stdio: ["pipe", "pipe", "pipe", rootFd],
	});
	const input = child.stdin!;
	input.on("error", () => {});
	const finish = (line: string) => {
		if (!input.writableEnded) input.end(line);
	};
	const ended = new Promise<void>((done) => {
		if (child.exitCode !== null || child.signalCode !== null) done();
		else child.once("exit", () => done());
	});
	const guard: FreezeGuard = {
		pid: child.pid ?? -1,
		root: `/proc/${child.pid ?? -1}/fd/3`,
		disarm: () => finish("thawed\n"),
		fire: () => finish(""),
		ended,
	};
	let errorText = "";
	child.stderr!.on("data", (chunk: Buffer) => {
		errorText += chunk.toString("utf8");
	});
	const errorTextRead = new Promise<void>((done) => child.stderr!.once("close", done));
	let onAbort: (() => void) | undefined;
	try {
		await new Promise<void>((frozen, failed) => {
			let output = "";
			onAbort = () => failed(signal?.reason ?? new Error("Aborted"));
			signal?.addEventListener("abort", onAbort, { once: true });
			child.stdout!.on("data", (chunk: Buffer) => {
				output += chunk.toString("utf8");
				if (output.includes("frozen\n")) frozen();
			});
			child.once("error", failed);
			child.once("exit", (code) => {
				void errorTextRead.then(() => failed(new Error(errorText.trim() || `exit ${code ?? 1}`)));
			});
		});
	} catch (error) {
		// Closing the guard's input makes it unfreeze the worktree if its freeze went through after all.
		guard.fire();
		throw error;
	} finally {
		if (onAbort) signal?.removeEventListener("abort", onAbort);
		child.stdout!.destroy();
		child.stderr!.destroy();
	}
	// The guard must never keep this process running; when this process ends, its input closes and the guard acts.
	child.unref();
	(input as unknown as { unref?: () => void }).unref?.();
	return guard;
}

/** The guards of worktrees this process froze and has not unfrozen yet, by mount point. */
const linuxFreezeGuards = new Map<string, FreezeGuard>();

/**
 * Freezes `mountPoint` through a guard that unfreezes it if this process stops before {@link thawLinuxMount}, even
 * while the freeze is still running. Refuses with `busy` when the worktree is already frozen.
 */
export async function freezeLinuxMount(
	mountPoint: string,
	imagePath: string,
	signal?: AbortSignal,
	expectBacking?: FileIdentity,
): Promise<void> {
	const prefix = await linuxNeedsPrivilegePrefix();
	const action = `freeze "${mountPoint}"`;
	if (prefix === null) throw linuxPrivilegesError(action);
	// fsfreeze comes from the system's own folders, and sudo is given its path, never a name to look up itself.
	const fsfreeze = await findPrivilegedProgram("fsfreeze");
	if (fsfreeze === undefined) throw await missingToolsError(["fsfreeze"]);
	// The pause acts through the folder opened and verified right here, so it can only reach the worktree's own image.
	const root = await openWorktreeImageRootOrRefuse(mountPoint, imagePath, {
		...(expectBacking ? { expectBacking } : {}),
		...(signal ? { signal } : {}),
	});
	let guard: FreezeGuard;
	try {
		guard = await freezeUnderGuard(root.fd, [...prefix, fsfreeze], signal);
	} catch (error) {
		if (signal?.aborted) throw error;
		const detail = error instanceof Error ? error.message : String(error);
		if (/resource busy|ebusy/iu.test(detail)) {
			throw new SnapshotError({
				code: "busy",
				message:
					`The worktree at "${mountPoint}" is already paused, so this save can't pause it: another save may be running, or one stopped while it was paused. ` +
					`If no save is running, run \`sudo fsfreeze --unfreeze ${quoteShellWord(mountPoint)}\` to resume writes, then save again.`,
				retryable: true,
				cause: error,
			});
		}
		throw await linuxCommandFailure(action, detail, error);
	} finally {
		// The guard holds its own copy of the folder for as long as the pause lasts.
		await root.close().catch(() => {});
	}
	linuxFreezeGuards.set(resolve(mountPoint), guard);
}

/**
 * Unfreezes `mountPoint`, ignoring the caller's abort signal (a frozen worktree blocks every writer)
 * but bounding each attempt. If both attempts fail the error names the exact command that resumes writes,
 * and the freeze's guard tries once more.
 */
export async function thawLinuxMount(mountPoint: string): Promise<void> {
	const guard = linuxFreezeGuards.get(resolve(mountPoint));
	linuxFreezeGuards.delete(resolve(mountPoint));
	let lastError: unknown;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			await runLinuxPrivileged(
				"fsfreeze",
				["--unfreeze", guard?.root ?? mountPoint],
				`unfreeze "${mountPoint}"`,
				AbortSignal.timeout(LINUX_THAW_TIMEOUT_MS),
			);
			guard?.disarm();
			// The guard holds the worktree folder open until it ends: an unmount right after would find it busy.
			// The guard never keeps this process running, so the wait's timer does: a process that only saves would
			// otherwise end here, before its save is stored.
			if (guard !== undefined) {
				let timer: NodeJS.Timeout | undefined;
				await Promise.race([
					guard.ended,
					new Promise<void>((done) => {
						timer = setTimeout(done, LINUX_THAW_TIMEOUT_MS);
					}),
				]);
				clearTimeout(timer);
			}
			return;
		} catch (error) {
			lastError = error;
		}
	}
	guard?.fire();
	const detail = lastError instanceof Error ? lastError.message : String(lastError);
	throw new SnapshotError({
		code: "io",
		message: `The worktree at "${mountPoint}" may still be paused: unfreezing it failed (${detail}). Run \`sudo fsfreeze --unfreeze ${mountPoint}\` to resume writes.`,
		retryable: false,
		cause: lastError,
	});
}

const UNIDENTIFIABLE_LINUX_MOUNT_SENTINEL = /^(?:loop-device:7:\d+|mounted-device:(?:\d+:\d+|unknown))$/u;

/**
 * Whether `value` is the built-in Linux controller's non-path sentinel for a mounted or unreadable target whose
 * backing image could not be positively identified. Preserves relative image paths returned by custom SDK
 * `SnapshotMountController.mountedImagePath` hooks.
 */
export function isUnidentifiableLinuxMountSentinel(value: string): boolean {
	return UNIDENTIFIABLE_LINUX_MOUNT_SENTINEL.test(value);
}

async function getLinuxMountedBackingImage(mountPoint: string): Promise<string | undefined> {
	// Open the live directory before reading `/proc/self/mountinfo` and keep it open through the
	// matched mount-ID and sysfs backing lookup so the mount ID and loop device cannot be recycled
	// while backing identity is being read.
	const liveDir = await open(
		mountPoint,
		fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
	).catch(() => undefined);
	try {
		const [{ target, resolved }, mountInfo, liveMntId] = await Promise.all([
			resolvePosixMountLookupTarget(mountPoint),
			readFile("/proc/self/mountinfo", "utf8"),
			liveDir !== undefined ? readMountIdOfFd(liveDir.fd) : Promise.resolve(undefined),
		]);
		if (!resolved) return "mounted-device:unknown";
		const rows: Array<{ readonly id: string; readonly device: string; readonly source: string }> = [];
		for (const line of mountInfo.split("\n")) {
			if (!line) continue;
			const sep = line.indexOf(" - ");
			if (sep < 0) continue;
			const left = line.slice(0, sep).split(" ");
			const mp = left[4] === undefined ? undefined : mountInfoPath(left[4]);
			if (mp !== target) continue;
			const right = line.slice(sep + 3).split(" ");
			rows.push({ id: left[0] ?? "", device: left[2] ?? "", source: right[1] ?? "" });
		}
		// Confirmed resolved target + readable mountinfo + zero matching rows confirms absent.
		if (rows.length === 0) return undefined;
		if (liveMntId === undefined) return "mounted-device:unknown";
		const matched = rows.find((row) => row.id === liveMntId);
		if (matched === undefined || matched.source === "") return "mounted-device:unknown";

		// Treat the matched row's kernel `major:minor` as authoritative for loop devices, holding `liveDir`
		// open throughout the sysfs lookup; unreadable or empty loop backing always yields the loop sentinel
		// regardless of mount-source spelling.
		if (/^7:\d+$/u.test(matched.device)) {
			let backingRaw = await readFile(`/sys/dev/block/${matched.device}/loop/backing_file`, "utf8").catch(
				() => undefined,
			);
			if (!backingRaw) {
				const devReal = await realpath(`/sys/dev/block/${matched.device}`).catch(() => undefined);
				const loopName = devReal ? basename(devReal) : undefined;
				if (loopName && /^loop\d+$/u.test(loopName)) {
					backingRaw = await readFile(`/sys/block/${loopName}/loop/backing_file`, "utf8").catch(() => undefined);
				}
			}
			if (backingRaw) {
				const backing = backingRaw.trim();
				if (backing.length > 0) {
					return await realpath(backing).catch(() => resolve(backing));
				}
			}
			return `loop-device:${matched.device}`;
		}
		if (matched.source.startsWith("/proc/")) {
			return `mounted-device:${matched.device || "unknown"}`;
		}
		return matched.source;
	} catch {
		return "mounted-device:unknown";
	} finally {
		await liveDir?.close().catch(() => {});
	}
}

async function isLinuxMountPointMounted(mountPoint: string): Promise<boolean> {
	return (await readLinuxWorktreeMountState(mountPoint)) === "mounted";
}

/** Tri-state mount status of a worktree folder for Atomic's built-in mount controllers: never conflates lookup failure with detached. */
export type BuiltInMountState = "mounted" | "detached" | "unknown";

function stripWindowsDevicePrefix(path: string): string {
	if (path.startsWith("\\\\?\\UNC\\")) return `\\\\${path.slice(8)}`;
	return path.startsWith("\\\\?\\") ? path.slice(4) : path;
}

/**
 * Resolves `mountPoint` to its canonical POSIX path for mount-table lookup.
 * Returns `resolved: true` only when `realpath(mountPoint)` succeeded or every component below a canonical existing
 * ancestor is confirmed `ENOENT` by `lstat` (never a dangling symlink or `EACCES`/`EIO`/`ELOOP` failure). When
 * `resolved` is `false`, a missing mount-table entry must be treated as `"unknown"`, never `"detached"`.
 */
async function resolvePosixMountLookupTarget(
	mountPoint: string,
): Promise<{ readonly target: string; readonly resolved: boolean; readonly reason?: string }> {
	const abs = resolve(mountPoint);
	try {
		return { target: await realpath(abs), resolved: true };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		const reason = error instanceof Error ? error.message : String(error);
		if (code !== "ENOENT") {
			// When the caller is already inside `abs` and an ancestor lost traverse permission (EACCES),
			// live `/proc/self/cwd` confirms `abs` is a live physical ancestor directory (requiring
			// non-deleted `realCwd === process.cwd()` and `isSameOrInsidePath(abs, realCwd)` with no suffix rewrite).
			if (code === "EACCES" && process.platform === "linux") {
				try {
					const realCwd = await readlink("/proc/self/cwd");
					if (!realCwd.endsWith(" (deleted)") && realCwd === process.cwd() && isSameOrInsidePath(abs, realCwd)) {
						return { target: abs, resolved: true };
					}
				} catch {
					// Fall through to unresolved.
				}
			}
			return { target: abs, resolved: false, reason };
		}
		// Confirm the leaf itself is genuinely missing (not a dangling symlink) and resolve its nearest existing ancestor.
		const missing: string[] = [];
		let cur = abs;
		for (;;) {
			let curExists = false;
			try {
				await lstat(cur);
				curExists = true;
			} catch (lstatErr) {
				const lstatCode = (lstatErr as NodeJS.ErrnoException | undefined)?.code;
				if (lstatCode !== "ENOENT") {
					return {
						target: abs,
						resolved: false,
						reason: lstatErr instanceof Error ? lstatErr.message : String(lstatErr),
					};
				}
			}
			if (curExists) {
				// `cur` exists: if it is the original leaf, it is a dangling symlink (lstat succeeded while realpath failed).
				// If it is an ancestor, `realpath(cur)` must succeed: any failure (including ENOENT on a dangling-symlink
				// ancestor or transient race) stays unresolved (`resolved: false`).
				if (missing.length === 0) return { target: abs, resolved: false, reason };
				try {
					const canonicalAncestor = await realpath(cur);
					return { target: join(canonicalAncestor, ...missing), resolved: true };
				} catch (ancestorErr) {
					return {
						target: abs,
						resolved: false,
						reason: ancestorErr instanceof Error ? ancestorErr.message : String(ancestorErr),
					};
				}
			}
			const parent = dirname(cur);
			if (parent === cur) return { target: abs, resolved: false, reason };
			missing.unshift(basename(cur));
			cur = parent;
		}
	}
}

/**
 * Resolves the parent folder of a Windows mount point through junctions/symlinks while preserving the leaf name
 * (which on Windows is the volume mount point itself). Returns `resolved: false` if the parent cannot be resolved.
 */
async function resolveWindowsMountLookupTarget(
	mountPoint: string,
): Promise<{ readonly target: string; readonly resolved: boolean }> {
	const abs = resolve(stripWindowsDevicePrefix(mountPoint).replace(/(?<=[^:\\/])[\\/]+$/u, ""));
	const parent = dirname(abs);
	if (parent === abs) return { target: abs, resolved: true };
	try {
		const canonicalParent = stripWindowsDevicePrefix(await realpath(parent));
		return { target: join(canonicalParent, basename(abs)), resolved: true };
	} catch {
		return { target: abs, resolved: false };
	}
}

async function readLinuxWorktreeMountState(mountPoint: string): Promise<BuiltInMountState> {
	const { target, resolved } = await resolvePosixMountLookupTarget(mountPoint);
	if (!resolved) return "unknown";
	try {
		const mountInfo = await readFile("/proc/self/mountinfo", "utf8");
		for (const line of mountInfo.split("\n")) {
			if (!line) continue;
			const sep = line.indexOf(" - ");
			if (sep < 0) continue;
			const left = line.slice(0, sep).split(" ");
			if (left[4] !== undefined && mountInfoPath(left[4]) === target) return "mounted";
		}
		return "detached";
	} catch {
		return "unknown";
	}
}

/** The backing file of the loop device whose device number is `dev` (an `st_dev`), or `undefined` for any other device. */
async function loopBackingFileOfDevice(dev: bigint): Promise<string | undefined> {
	const { major, minor } = deviceNumbers(dev);
	const backing = await readFile(`/sys/dev/block/${major}:${minor}/loop/backing_file`, "utf8").catch(() => "");
	return backing.trim() === "" ? undefined : backing.trim();
}

/** Parses a single `losetup --list --noheadings --raw --output BACK-MAJ:MIN,BACK-INO` row with horizontal whitespace only. */
function parseLoopBackingInode(
	stdout: string,
): { readonly major: bigint; readonly minor: bigint; readonly ino: bigint } | undefined {
	const line = stdout.endsWith("\r\n") ? stdout.slice(0, -2) : stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
	const match = /^(\d+):(\d+)[ \t]+(\d+)$/u.exec(line);
	if (match === null) return undefined;
	const major = BigInt(match[1]!);
	const minor = BigInt(match[2]!);
	const ino = BigInt(match[3]!);
	if ((major === 0n && minor === 0n) || ino === 0n) return undefined;
	return { major, minor, ino };
}

/**
 * Resolves `/dev/loopN` for block device number `device`, returning it only when `device` has Linux loop major `7` and
 * `lstat("/dev/loopN")` confirms a non-symlink block device whose `rdev` matches `device`.
 */
async function verifiedLinuxLoopDevPath(device: bigint): Promise<string | undefined> {
	const { major, minor } = deviceNumbers(device);
	if (String(major) !== LOOP_MAJOR) return undefined;
	const sysBlock = await realpath(`/sys/dev/block/${major}:${minor}`).catch(() => undefined);
	if (sysBlock === undefined) return undefined;
	const loopName = basename(sysBlock);
	if (!/^loop\d+$/u.test(loopName)) return undefined;
	const devPath = `/dev/${loopName}`;
	const devStat = await lstat(devPath, { bigint: true }).catch(() => undefined);
	if (devStat === undefined || !devStat.isBlockDevice()) return undefined;
	const devNums = deviceNumbers(devStat.rdev);
	if (devNums.major !== major || devNums.minor !== minor) return undefined;
	return devPath;
}

/**
 * Verifies in the kernel via system `losetup` that loop block device `loopDev` backs `expected` `(dev, ino)`, returning
 * the verified `/dev/loopN` path when confirmed or `undefined` otherwise.
 */
async function verifiedLoopDevBackingInode(
	loopDev: bigint,
	expected: FileIdentity,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const devPath = await verifiedLinuxLoopDevPath(loopDev);
	if (devPath === undefined) return undefined;
	const listed = await runLinuxSystemTool(
		"losetup",
		["--list", "--noheadings", "--raw", "--output", "BACK-MAJ:MIN,BACK-INO", devPath],
		`verify backing file of "${devPath}"`,
		signal,
	).catch((error) => {
		if (signal?.aborted) throw error;
		return undefined;
	});
	if (listed === undefined) return undefined;
	const parsed = parseLoopBackingInode(listed.stdout);
	if (parsed === undefined) return undefined;
	const expectedNums = deviceNumbers(expected.dev);
	return parsed.major === expectedNums.major && parsed.minor === expectedNums.minor && parsed.ino === expected.ino
		? devPath
		: undefined;
}

/** Verifies in the kernel via system `losetup` that loop block device `loopDev` backs `expected` `(dev, ino)`. */
async function loopDeviceBacksInode(loopDev: bigint, expected: FileIdentity, signal?: AbortSignal): Promise<boolean> {
	return (await verifiedLoopDevBackingInode(loopDev, expected, signal)) !== undefined;
}

/**
 * Opens the worktree folder `mountPoint` when the file system it shows is the worktree's own disk image: a loop device
 * whose backing file resolves to `imagePath` (and, when `expectBacking` is given, whose kernel loop backing `(dev, ino)`
 * matches `expectBacking`). Any other file system, or one Atomic can't identify, gives `undefined`.
 * A privileged pause or trim then acts through this open folder (`/proc/<pid>/fd/<fd>`), so it reaches that file
 * system only, whatever is mounted at the folder afterwards.
 */
export async function openWorktreeImageRoot(
	mountPoint: string,
	imagePath: string,
	options?: { readonly expectBacking?: FileIdentity; readonly signal?: AbortSignal },
): Promise<FileHandle | undefined> {
	const root = await open(mountPoint, "r").catch(() => undefined);
	if (root === undefined) return undefined;
	try {
		const shown = await root.stat({ bigint: true });
		const [backing, image] = await Promise.all([
			loopBackingFileOfDevice(shown.dev).then((file) =>
				file === undefined ? undefined : realpath(file).catch(() => undefined),
			),
			realpath(imagePath).catch(() => undefined),
		]);
		if (
			shown.isDirectory() &&
			backing !== undefined &&
			backing === image &&
			(options?.expectBacking === undefined ||
				(await loopDeviceBacksInode(shown.dev, options.expectBacking, options.signal)))
		) {
			return root;
		}
	} catch (error) {
		await root.close().catch(() => {});
		if (options?.signal?.aborted) throw error;
		return undefined;
	}
	await root.close().catch(() => {});
	return undefined;
}

/** {@link openWorktreeImageRoot}, refusing with `not-mounted` and what the folder shows when it isn't the image. */
async function openWorktreeImageRootOrRefuse(
	mountPoint: string,
	imagePath: string,
	options?: { readonly expectBacking?: FileIdentity; readonly signal?: AbortSignal },
): Promise<FileHandle> {
	const root = await openWorktreeImageRoot(mountPoint, imagePath, options);
	if (root !== undefined) return root;
	const mounted = await getLinuxMountedBackingImage(mountPoint);
	throw new SnapshotError({
		code: "not-mounted",
		message:
			mounted === undefined
				? `Refusing to pause "${mountPoint}": no disk image is mounted there.`
				: `Refusing to pause "${mountPoint}": it shows "${mounted}", not this worktree's disk image "${imagePath}".`,
		retryable: false,
	});
}

/** Refuses early, before any work, when the folder doesn't show the worktree's own image (see the pause itself). */
async function assertLinuxMountPointReadyForFreeze(mountPoint: string, imagePath: string): Promise<void> {
	await (await openWorktreeImageRootOrRefuse(mountPoint, imagePath)).close().catch(() => {});
}

interface LocalLinuxCheckpointHandle {
	readonly fileHandle: FileHandle;
	readonly clonePath: string;
}

let cachedMkfsXfsArgs: readonly string[] | undefined;

async function resolveLinuxMkfsXfsArgs(signal?: AbortSignal): Promise<readonly string[]> {
	if (cachedMkfsXfsArgs) return cachedMkfsXfsArgs;
	try {
		const ver = await runCommandAsync("mkfs.xfs", ["-V"], { signal });
		const text = `${ver.stdout} ${ver.stderr}`;
		const match = text.match(/version\s+(\d+)\.(\d+)/iu);
		if (match) {
			const major = Number(match[1]);
			const minor = Number(match[2]);
			// `-i nrext64=0` was introduced in xfsprogs 5.19; older xfsprogs (<5.19) already default to nrext64=0.
			if (major < 5 || (major === 5 && minor < 19)) {
				cachedMkfsXfsArgs = [
					"-f",
					"-q",
					"-b",
					"size=4096",
					"-s",
					"size=4096",
					"-m",
					"crc=1,finobt=1,reflink=1,rmapbt=0,bigtime=1,inobtcount=1",
					"-i",
					"sparse=1",
					"-l",
					"internal=1",
				];
				return cachedMkfsXfsArgs;
			}
		}
	} catch {
		// Fall through to pinned defaults.
	}
	cachedMkfsXfsArgs = PINNED_XFS_MKFS_ARGS;
	return cachedMkfsXfsArgs;
}

/** Free disk space kept beyond a worktree image's full size on the disk that holds it. */
export const IMAGE_HOST_SPARE_BYTES = 1024 * 1024 * 1024;

/** Needed and free space for a message, precise enough that a shortfall never reads as two equal sizes. */
function formatNeededAndFree(space: SnapshotImageDiskSpace): readonly [string, string] {
	const needed = formatBytesHuman(space.neededBytes);
	const free = formatBytesHuman(space.freeBytes);
	if (needed.replace(".0 ", " ") !== free.replace(".0 ", " ")) return [needed, free];
	const mib = 1024 * 1024;
	return [`${Math.ceil(space.neededBytes / mib)} MiB`, `${Math.floor(space.freeBytes / mib)} MiB`];
}

/** The warning for a save whose worktree image's disk is running out of room (`lowDiskSpace` on its report). */
export function lowDiskSpaceNotice(space: SnapshotImageDiskSpace): string {
	const [needed, free] = formatNeededAndFree(space);
	if (space.loopFile !== undefined) {
		return (
			`The disk holding the file "${space.loopFile}", which the worktree image's folder is stored in (${space.dir}), ` +
			`has ${free} free, less than the ${needed} the image may still take. If that disk fills up, the worktree's ` +
			"writes are lost without an error. Free up space on that disk."
		);
	}
	return (
		`The disk holding the worktree image (${space.dir}) has ${free} free, less than ` +
		`the ${needed} the image may still take. If that disk fills up, the worktree's ` +
		"writes fail and Atomic stops saving it. Free up space on that disk."
	);
}

/** The warning for a save that kept no copy of itself for lack of room (`noRoomForSaveCopy` on its report). */
export function noRoomForSaveCopyNotice(space: SnapshotImageDiskSpace & { readonly copyBytes: number }): string {
	const [needed, free] = formatNeededAndFree({ ...space, neededBytes: space.neededBytes + space.copyBytes });
	return (
		`Not enough room in ${space.dir} to keep a copy of this save (needs ${needed}, ${free} free), so the next save ` +
		"stores the whole worktree again instead of only what changed. Free up space there, or set snapshots.imageDir to " +
		"a folder on a disk with room."
	);
}

/** Decodes the octal escapes (`\040` for a space) of a path in /proc/self/mountinfo. */
function mountInfoPath(field: string): string {
	return field.replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/**
 * The file behind the loop device that holds `dir`, on Linux: the file system `dir` is on is itself a file on another
 * disk (as an XFS `reflink=1` folder kept in a file is). That disk fills too as the worktree fills, and when it is full
 * the worktree's writes are lost without an error the worktree sees. `undefined` when `dir` isn't on a loop device, on
 * other platforms, or when it can't be told.
 */
export async function loopBackingFile(dir: string): Promise<string | undefined> {
	return (await readLoopBacking(dir))?.file;
}

/**
 * What holds `dir` (see `loopBackingFile`): `{ file }` when its file system is the loop file `file`, `{}` when it isn't
 * on a loop device (or not on Linux), and undefined when that can't be told: no mount in the mount table holds it, or
 * the mount table or the loop device's backing file can't be read. A mount is on a loop device, or a partition of one,
 * when its source names one (`/dev/loopN` or `/dev/loopNpM`, which btrfs shows though its device number is its own),
 * when its device number is a loop device's (major 7), or when the device behind its number is one. A block device
 * whose entry under `/sys/dev/block` can't be read is unknown. `fsType` is the mount's file system type.
 */
async function readLoopBacking(dir: string): Promise<{ readonly file?: string; readonly fsType?: string } | undefined> {
	if (process.platform !== "linux") return {};
	try {
		const target = await realpath(dir).catch(() => resolve(dir));
		let holder:
			| { readonly mountPoint: string; readonly device: string; readonly fsType: string; readonly source: string }
			| undefined;
		for (const line of (await readFile("/proc/self/mountinfo", "utf8")).split("\n")) {
			const separator = line.indexOf(" - ");
			if (separator < 0) continue;
			const fields = line.slice(0, separator).split(" ");
			const mountPoint = mountInfoPath(fields[4] ?? "");
			if (!mountPoint.startsWith("/") || !(target === mountPoint || isPathConfinedUnder(mountPoint, target)))
				continue;
			// The deepest mount holds `dir`; of mounts at one folder, the one listed last is on top.
			if (holder !== undefined && holder.mountPoint.length > mountPoint.length) continue;
			const [fsType = "", source = ""] = line.slice(separator + 3).split(" ");
			holder = { mountPoint, device: fields[2] ?? "", fsType, source };
		}
		if (holder === undefined) return undefined;
		const named = holder.source.match(/^\/dev\/(loop\d+)(?:p\d+)?$/u);
		let backing: string | null;
		if (named) {
			backing = await readFile(`/sys/block/${named[1]}/loop/backing_file`, "utf8");
		} else {
			const device = holder.device.match(/^(\d+):\d+$/u);
			if (!device) return undefined;
			// Device number 0 is no block device (tmpfs, overlay; btrfs, whose loop device its source names).
			if (device[1] === "0") return { fsType: holder.fsType };
			const node = `/sys/dev/block/${holder.device}`;
			const missing = (error: unknown) => {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			};
			// A block device whose entry can't be seen (as in some containers) may be a loop device.
			if ((await readFile(`${node}/dev`, "utf8").catch(missing)) === null) return undefined;
			// The device's own loop entry, or for a partition its disk's.
			backing =
				(await readFile(`${node}/loop/backing_file`, "utf8").catch(missing)) ??
				(await readFile(`${node}/../loop/backing_file`, "utf8").catch(missing));
			if (backing === null) {
				if (device[1] === LOOP_MAJOR) return undefined;
				// A partition whose disk is a loop device, though no loop entry says which file holds it.
				const disk = await readFile(`${node}/../dev`, "utf8").catch(missing);
				return disk?.trim().startsWith(`${LOOP_MAJOR}:`) ? undefined : { fsType: holder.fsType };
			}
		}
		return backing.trim().length > 0 ? { file: backing.trim(), fsType: holder.fsType } : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The disk that holds the loop file behind `dir` (see `loopBackingFile`), measured against `neededBytes`;
 * `undefined` when `dir` isn't loop-backed or that disk can't be measured.
 */
async function measureLoopBackingSpace(dir: string, neededBytes: number): Promise<SnapshotImageDiskSpace | undefined> {
	const loopFile = await loopBackingFile(dir);
	if (loopFile === undefined) return undefined;
	const holder = await nearestExistingDir(dirname(loopFile));
	const st = await statfs(holder).catch(() => undefined);
	if (st === undefined) return undefined;
	return { dir: holder, freeBytes: Number(st.bavail) * Number(st.bsize), neededBytes, loopFile };
}

/**
 * Measures the disk that holds a worktree image. A worktree image is sparse: it takes disk space only as it
 * fills, so a disk with less free space than the image can still take runs out while the worktree is in use. When the
 * image folder's file system is itself a file on another disk, that disk fills too: the one with less free space is
 * returned.
 */
export async function measureImageHostSpace(
	dir: string,
	imageBytes: number,
	allocatedBytes = 0,
): Promise<SnapshotImageDiskSpace> {
	const measured = await nearestExistingDir(dir);
	const st = await statfs(measured);
	const neededBytes = Math.max(0, imageBytes - allocatedBytes) + IMAGE_HOST_SPARE_BYTES;
	const own: SnapshotImageDiskSpace = { dir: measured, freeBytes: Number(st.bavail) * Number(st.bsize), neededBytes };
	const behind = await measureLoopBackingSpace(measured, neededBytes);
	return behind !== undefined && behind.freeBytes < own.freeBytes ? behind : own;
}

/**
 * Refuses before a worktree image of `imageBytes` is created, restored or forked into `dir` when that disk can't
 * hold the image at its full size plus `IMAGE_HOST_SPARE_BYTES`. When the disk under an image fills up, the
 * worktree's writes fail and its file system can be damaged.
 */
export async function assertImageHostRoom(dir: string, imageBytes: number): Promise<void> {
	const space = await measureImageHostSpace(dir, imageBytes);
	if (space.freeBytes >= space.neededBytes) return;
	const [needed, free] = formatNeededAndFree(space);
	if (space.loopFile !== undefined) {
		throw new SnapshotError({
			code: "image-too-large",
			message:
				`Not enough free disk space for a ${formatBytesHuman(imageBytes)} worktree image in "${resolve(dir)}": that ` +
				`folder is stored in the file "${space.loopFile}", and the disk holding it ("${space.dir}") needs ${needed} ` +
				`free (the image's full size plus ${formatBytesHuman(IMAGE_HOST_SPARE_BYTES)} spare), and ${free} is free. ` +
				"When that disk fills up, the worktree's writes are lost without an error. Free up space on that disk, or " +
				"set snapshots.imageDir to a folder on a disk with room.",
			retryable: false,
		});
	}
	throw new SnapshotError({
		code: "image-too-large",
		message:
			`Not enough free disk space for a ${formatBytesHuman(imageBytes)} worktree image in "${space.dir}": ` +
			`it needs ${needed} free (the image's full size plus ` +
			`${formatBytesHuman(IMAGE_HOST_SPARE_BYTES)} spare), and ${free} is free. ` +
			"The image takes disk space as the worktree fills, and a full disk stops the worktree's writes. " +
			"Free up space on that disk, or set snapshots.imageDir to a folder on a disk with room.",
		retryable: false,
	});
}

/**
 * Refuses a save on macOS or Windows before it detaches the worktree when the disk that holds its image can't take what
 * the save writes there: the diff of the image against its base, at most as large as the image's used blocks and
 * never larger than `maxDiffBytes`, plus `IMAGE_HOST_SPARE_BYTES`. Those images grow as the worktree fills, and a
 * save that runs out of room partway fails with `no-space` after detaching the worktree. Linux checks a save its own
 * way (see `assertNoWorktreeWriteErrorSinceMount`), except where the image folder is stored in a file on another
 * disk: a full disk there loses the worktree's writes without an error, so that disk is checked the same way.
 * Returns what it measured the save may write, or undefined when it measured nothing (no image, or another platform).
 */
export async function assertSaveRoom(
	imagePath: string,
	maxDiffBytes: number,
	platform: NodeJS.Platform = process.platform,
): Promise<number | undefined> {
	const detaches = platform === "darwin" || platform === "win32";
	if (!detaches && platform !== "linux") return undefined;
	const image = await lstat(imagePath).catch(() => undefined);
	if (image === undefined) return undefined;
	const usedBytes = image.blocks > 0 ? image.blocks * 512 : image.size;
	const writes = Math.min(usedBytes, maxDiffBytes);
	const space = detaches
		? await measureImageHostSpace(dirname(imagePath), writes)
		: await measureLoopBackingSpace(dirname(imagePath), writes + IMAGE_HOST_SPARE_BYTES);
	if (space === undefined || space.freeBytes >= space.neededBytes) return writes;
	const [needed, free] = formatNeededAndFree(space);
	if (space.loopFile !== undefined) {
		throw new SnapshotError({
			code: "no-space",
			message:
				`Not enough free disk space to save the worktree image "${imagePath}": its folder is stored in the file ` +
				`"${space.loopFile}", and a save needs ${needed} free on the disk holding it ("${space.dir}") (what it may ` +
				`write, up to the image's used size and snapshots.maxDiffBytes, plus ${formatBytesHuman(IMAGE_HOST_SPARE_BYTES)} ` +
				`spare), and ${free} is free. Nothing was saved. When that disk fills up, the worktree's writes are lost ` +
				"without an error. Free up space on that disk.",
			retryable: false,
		});
	}
	throw new SnapshotError({
		code: "no-space",
		message:
			`Not enough free disk space to save the worktree image "${imagePath}": a save needs ${needed} free in ` +
			`"${space.dir}" (what it may write, up to the image's used size and snapshots.maxDiffBytes, plus ` +
			`${formatBytesHuman(IMAGE_HOST_SPARE_BYTES)} spare), and ${free} is free. Nothing was saved or detached. ` +
			"Free up space on that disk, or set snapshots.imageDir to a folder on a disk with room.",
		retryable: false,
	});
}

/**
 * How large a save's diff may grow when it merges nearby changes, writing the unchanged bytes between them into
 * `scratchDir`: no more than `measuredWrites`, what `assertSaveRoom` measured the save may write, and no more than
 * leaves `IMAGE_HOST_SPARE_BYTES` free on the disk holding `scratchDir`, and on every disk holding a loop file that
 * folder's file system is kept in, however deep. Undefined when a disk can't be measured, when it can't be told
 * whether a file system is kept in a file, when one of them is btrfs (which can span devices its mount doesn't name),
 * or when there's no such room: the diff isn't merged then.
 */
export async function mergedDiffRoom(scratchDir: string, measuredWrites: number): Promise<number | undefined> {
	let dir = await nearestExistingDir(scratchDir);
	let freeBytes = Number.POSITIVE_INFINITY;
	// The folder's own disk, then the disk holding each loop file behind it in turn, until one isn't kept in a file.
	const seen = new Set<string>();
	for (;;) {
		if (seen.has(dir) || seen.size >= MAX_LOOP_HOPS) return undefined;
		seen.add(dir);
		const [st, loop] = await Promise.all([statfs(dir).catch(() => undefined), readLoopBacking(dir)]);
		if (st === undefined || loop === undefined) return undefined;
		// The mount table names one device of a btrfs file system, which can span others it doesn't name.
		if (loop.fsType === "btrfs") return undefined;
		freeBytes = Math.min(freeBytes, Number(st.bavail) * Number(st.bsize));
		if (loop.file === undefined) break;
		// The folder that holds the loop file itself: one that's gone can't be measured, and its parent may be another disk.
		dir = dirname(loop.file);
	}
	const room = Math.min(measuredWrites, freeBytes - IMAGE_HOST_SPARE_BYTES);
	return room > 0 ? room : undefined;
}

/** The major device number of Linux loop devices. */
const LOOP_MAJOR = "7";

/** Most file systems kept in files inside each other that `mergedDiffRoom` follows before it gives up. */
const MAX_LOOP_HOPS = 8;

/**
 * Whether the worktree at `mountPoint` is mounted, from this process's mount table; a table that can't be read refuses
 * the save, which hasn't changed anything yet, rather than let a detach go on without the flush.
 */
async function linuxWorktreeMountedForDetach(mountPoint: string): Promise<boolean> {
	let mountInfo: string;
	try {
		mountInfo = await readFile("/proc/self/mountinfo", "utf8");
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new SnapshotError({
			code: "io",
			message:
				`Atomic couldn't read this machine's mount table to tell whether the worktree at "${mountPoint}" is mounted ` +
				`(${detail}). Nothing was saved and nothing was changed. Run the command again.`,
			retryable: true,
			cause: error,
		});
	}
	const target = await realpath(mountPoint).catch(() => resolve(mountPoint));
	return mountInfo.split("\n").some((line) => mountInfoPath(line.split(" ")[4] ?? "") === target);
}

/** The worktree file system a release flushed: its device, verified image `(dev, ino)`, and pre-unmount open handle pinning that inode. */
interface FlushedLinuxWorktree {
	readonly device: bigint;
	readonly image: FileIdentity;
	readonly imageHandle: FileHandle;
}

/**
 * Writes every change of the mounted worktree's file system to its image before a detach: a sync of it, then a freeze
 * and thaw (the freeze writes everything first, and fails when it can't), through the system's own programs. The thaw
 * always runs, and no stop skips it. Any failure refuses the save, which hasn't changed anything yet; so does another
 * mount namespace that holds the file system (see `linuxNamespacesHoldingDevice`), naming its programs.
 *
 * Pins an `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` handle to the image file BEFORE unmounting so the inode cannot be freed
 * and recycled across detach, diff, upload, and any recovery remount.
 */
async function flushLinuxWorktreeBeforeDetach(
	controller: SnapshotMountController,
	context: SnapshotCheckpointContext,
): Promise<FlushedLinuxWorktree> {
	const imageHandle = await open(
		context.imagePath,
		fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
	).catch(() => undefined);
	const image =
		imageHandle === undefined ? undefined : await imageHandle.stat({ bigint: true }).catch(() => undefined);
	// Only the worktree's own regular image file: open its root and verify in the kernel via `losetup` that its loop
	// device backs this exact `(dev, ino)` while both `imageHandle` and `root` pin the inode and mount.
	const root =
		imageHandle === undefined || image === undefined || !image.isFile()
			? undefined
			: await openWorktreeImageRoot(context.mountPoint, context.imagePath, {
					expectBacking: { dev: image.dev, ino: image.ino },
				}).catch(() => undefined);
	const shown = root === undefined ? undefined : await root.stat({ bigint: true }).catch(() => undefined);
	if (root === undefined || imageHandle === undefined || image === undefined || shown === undefined) {
		await root?.close().catch(() => {});
		await imageHandle?.close().catch(() => {});
		throw new SnapshotError({
			code: "io",
			message:
				`Atomic couldn't confirm that the folder "${context.mountPoint}" shows the worktree image "${context.imagePath}" ` +
				"before detaching it. Nothing was saved and nothing was changed. Run the command again.",
			retryable: true,
		});
	}
	const flushed: FlushedLinuxWorktree = {
		device: shown.dev,
		image: { dev: image.dev, ino: image.ino },
		imageHandle,
	};
	// Only advice, so a scan that fails finds nothing: the check after the unmount still decides.
	const holders = await linuxNamespacesHoldingDevice(shown.dev).catch(() => []);
	if (holders.length > 0) {
		await root.close().catch(() => {});
		await imageHandle.close().catch(() => {});
		throw mountedElsewhereError(context.mountPoint, holders, "before");
	}
	try {
		// Through the write-error record, so an error reported only to this sync still stops every later save.
		if (!(await syncLinuxWorktree(context, `/proc/${process.pid}/fd/${root.fd}`))) {
			throw new Error("the system's sync could not be run");
		}
		if (typeof controller.freeze === "function" && typeof controller.thaw === "function") {
			const unstoppable: BuiltInCheckpointContext = { ...context, signal: undefined, imageIdentity: flushed.image };
			await controller.freeze(unstoppable);
			try {
				await imageHandle.datasync();
			} finally {
				await controller.thaw(unstoppable);
			}
		}
	} catch (error) {
		await imageHandle.close().catch(() => {});
		// A write error the file system reported keeps its own message: it says what failed and how to recover.
		if (error instanceof SnapshotError && error.code === "corrupt") throw error;
		const detail = error instanceof Error ? error.message : String(error);
		throw new SnapshotError({
			code: "io",
			message:
				`Atomic couldn't write the worktree's latest changes at "${context.mountPoint}" to its image before ` +
				`detaching it (${detail}). Nothing was saved and the worktree is still mounted. Run the command again.`,
			retryable: true,
			cause: error,
		});
	} finally {
		await root.close().catch(() => {});
	}
	return flushed;
}

/** How long a release save waits, after its unmount, for the worktree's loop device to let go of the image. */
const LINUX_LOOP_LET_GO_WAIT_MS = 10_000;

/** The pause between two looks at whether the worktree's loop device let go of the image. */
const LINUX_LOOP_LET_GO_PAUSE_MS = 50;

/** Minimum pause between privileged `losetup` queries while waiting on a loop device whose sysfs path disagrees. */
const LINUX_LOOP_LET_GO_LOSETUP_INTERVAL_MS = 500;

/** Consecutive non-aborted `losetup` execution failures before clearing a previously observed held state. */
const LINUX_LOOP_LET_GO_MAX_TRANSIENT_PROBE_FAILURES = 3;

type SysfsRecordRead =
	| { readonly kind: "value"; readonly text: string }
	| { readonly kind: "missing" }
	| { readonly kind: "transient" }
	| { readonly kind: "error" };

async function readLinuxLoopSysfsRecord(record: string, name: string): Promise<SysfsRecordRead> {
	try {
		return { kind: "value", text: await readFile(`${record}/${name}`, "utf8") };
	} catch (error: unknown) {
		const code = errorCodeOf(error);
		if (code === "ENOENT") return { kind: "missing" };
		// Kernel kernfs/loop teardown and concurrent attach transiently fail reads with ENODEV or ENXIO.
		if (code === "ENODEV" || code === "ENXIO") return { kind: "transient" };
		return { kind: "error" };
	}
}

/** Whether an undescribed `/sys/block/<entry>` loop device is confirmed unbound: both `loop/backing_file` missing AND `size` missing or `"0"`. */
async function isLinuxSysfsLoopUnbound(entry: string): Promise<boolean> {
	const record = `/sys/block/${entry}`;
	const backing = await readLinuxLoopSysfsRecord(record, "loop/backing_file");
	if (backing.kind !== "missing") return false;
	const size = await readLinuxLoopSysfsRecord(record, "size");
	return size.kind === "missing" || (size.kind === "value" && size.text.trim() === "0");
}

/**
 * Whether an undescribed `/sys/block/<entry>` loop device should block confirmation.
 * When `skipMissingDevNodesForBasename` is set (normal-release original-loop absent/zero scan only, never rebound or
 * already-detached scans), a host loop whose `/dev/<entry>` node is `ENOENT` in this container namespace is skipped
 * ONLY if its sysfs `loop/backing_file` is readable and names a different basename than our image; a matching basename
 * or unreadable `backing_file` still fails closed. Any existing `/dev/<entry>` node (including masked `/dev/null`) or
 * non-`ENOENT` stat error always requires `isLinuxSysfsLoopUnbound`.
 */
async function isUndescribedLoopBlocking(entry: string, skipMissingDevNodesForBasename?: string): Promise<boolean> {
	if (skipMissingDevNodesForBasename !== undefined) {
		const node = await lstat(`/dev/${entry}`).catch((error: unknown) =>
			errorCodeOf(error) === "ENOENT" ? null : undefined,
		);
		if (node === null) {
			const backing = await readLinuxLoopSysfsRecord(`/sys/block/${entry}`, "loop/backing_file");
			if (backing.kind === "missing") return !(await isLinuxSysfsLoopUnbound(entry));
			if (backing.kind !== "value") return true;
			const rawLine = backing.text.endsWith("\n") ? backing.text.slice(0, -1) : backing.text;
			if (rawLine === "") return true;
			const withoutDeleted = rawLine.endsWith(" (deleted)") ? rawLine.slice(0, -" (deleted)".length) : rawLine;
			if (
				basename(rawLine) === skipMissingDevNodesForBasename ||
				basename(withoutDeleted) === skipMissingDevNodesForBasename
			) {
				return true;
			}
			return false;
		}
	}
	return !(await isLinuxSysfsLoopUnbound(entry));
}

type LinuxImageLoopAttachmentResult =
	| { readonly kind: "attached"; readonly matchingDevices: readonly string[] }
	| { readonly kind: "detached" }
	| { readonly kind: "unconfirmed" }
	| { readonly kind: "probe-failed" };

/**
 * Scans all accessible Linux loop devices in the kernel via `losetup` + `/sys/block` to check whether any loop device
 * still holds `image`'s `(dev, ino)` at any offset.
 * - `"attached"`: at least one loop device holds `(image.dev, image.ino)` at any offset (with matching `/dev/loopN` names).
 * - `"detached"`: no listed loop device holds `(image.dev, image.ino)` and every undescribed `/sys/block/loop*` device
 *   is confirmed unbound (or, on the normal-release fast path when `/dev/loopN` is `ENOENT`, has a readable sysfs
 *   `backing_file` naming a different basename).
 * - `"unconfirmed"`: `losetup` returned a listing without `image`, but `/sys/block` could not be read or an undescribed
 *   `/sys/block/loop*` device is in use, mid-transition, or unreadable.
 * - `"probe-failed"`: `losetup` failed to run, exited non-zero, or was aborted before producing a listing.
 */
async function linuxImageLoopAttachment(
	image: {
		readonly dev: bigint;
		readonly ino: bigint;
	},
	signal?: AbortSignal,
	options?: { readonly skipMissingDevNodesForBasename?: string },
): Promise<LinuxImageLoopAttachmentResult> {
	const listed = await runLinuxSystemTool(
		"losetup",
		["--list", "--noheadings", "--raw", "--output", "NAME,BACK-MAJ:MIN,BACK-INO"],
		"list the loop devices",
		signal,
	).catch(() => undefined);
	if (listed === undefined) return { kind: "probe-failed" };
	const imageNums = deviceNumbers(image.dev);
	const described = new Set<string>();
	const matchingDevices: string[] = [];
	for (const rawLine of listed.stdout.split(/\r?\n/u)) {
		if (rawLine === "") continue;
		const match = /^(\/dev\/loop\d+)[ \t]+(\d+):(\d+)[ \t]+(\d+)$/u.exec(rawLine);
		if (match === null) continue;
		const name = match[1]!;
		const backMajor = BigInt(match[2]!);
		const backMinor = BigInt(match[3]!);
		const backIno = BigInt(match[4]!);
		if ((backMajor === 0n && backMinor === 0n) || backIno === 0n) continue;
		if (backMajor === imageNums.major && backMinor === imageNums.minor && backIno === image.ino) {
			matchingDevices.push(name);
			continue;
		}
		described.add(basename(name));
	}
	if (matchingDevices.length > 0) return { kind: "attached", matchingDevices };
	const blockDevices = await readdir("/sys/block").catch(() => undefined);
	if (blockDevices === undefined) return { kind: "unconfirmed" };
	const skipBasename = options?.skipMissingDevNodesForBasename;
	for (const entry of blockDevices) {
		if (!/^loop\d+$/u.test(entry) || described.has(entry)) continue;
		if (await isUndescribedLoopBlocking(entry, skipBasename)) return { kind: "unconfirmed" };
	}
	return { kind: "detached" };
}

/**
 * Bounded all-loop absence check for an already-detached verified `(dev, ino)` image (up to 5 readings within
 * `LINUX_LOOP_LET_GO_WAIT_MS`), returning `true` only when no loop device holds `image` at any offset.
 */
async function linuxImageIdentityDetached(image: FileIdentity): Promise<boolean> {
	const deadline = performance.now() + LINUX_LOOP_LET_GO_WAIT_MS;
	for (let reading = 0; reading < 5; reading += 1) {
		const left = deadline - performance.now();
		if (left <= 0) return false;
		const timeout = createTimeoutSignal(Math.max(1, Math.ceil(left)));
		let status: LinuxImageLoopAttachmentResult;
		try {
			status = await linuxImageLoopAttachment(image, timeout.signal);
		} finally {
			timeout.clear();
		}
		if (status.kind === "detached") return true;
		if (status.kind === "attached") return false;
		if (reading + 1 < 5 && deadline - performance.now() > LINUX_LOOP_LET_GO_PAUSE_MS) {
			await sleepFor(LINUX_LOOP_LET_GO_PAUSE_MS);
		}
	}
	return false;
}

type LinuxLoopDeviceBindingResult =
	| { readonly kind: "same"; readonly originalDeviceMatched: boolean }
	| { readonly kind: "other" }
	| { readonly kind: "unconfirmed" }
	| { readonly kind: "probe-failed" };

/**
 * Asks the kernel (via system `losetup` after verifying that `/dev/loopN` is a non-symlink block device whose `rdev`
 * matches `device`) whether `device` or any other loop device still backs `image`'s `(dev, ino)` at any offset.
 * - Returns `"same"` when any loop device holds `image`'s `(dev, ino)` (regardless of offset), noting whether `device`
 *   itself matched.
 * - Returns `"other"` only when `device` itself holds a valid non-zero `(dev, ino)` distinct from `image`, no listed
 *   loop device holds `image`'s `(dev, ino)`, and every `/sys/block/loop*` device not described by that listing is
 *   confirmed unbound (`loop/backing_file` missing AND `size` missing or `"0"`).
 * - Returns `"unconfirmed"` when `/dev/loopN` cannot be verified, `device` has blank/zeroed/malformed output, or an
 *   undescribed `/sys/block/loop*` device is in use, mid-transition, or unreadable.
 * - Returns `"probe-failed"` when `losetup` failed to run, exited non-zero, or was aborted before producing a listing.
 */
async function linuxLoopDeviceBinding(
	device: bigint,
	image: { readonly dev: bigint; readonly ino: bigint },
	signal?: AbortSignal,
): Promise<LinuxLoopDeviceBindingResult> {
	const devPath = await verifiedLinuxLoopDevPath(device);
	if (devPath === undefined) return { kind: "unconfirmed" };
	const listed = await runLinuxSystemTool(
		"losetup",
		["--list", "--noheadings", "--raw", "--output", "NAME,BACK-MAJ:MIN,BACK-INO"],
		`read backing identity of "${devPath}"`,
		signal,
	).catch(() => undefined);
	if (listed === undefined) return { kind: "probe-failed" };
	const imageNums = deviceNumbers(image.dev);
	const described = new Set<string>();
	let deviceReboundToOther = false;
	let matchedAny = false;
	let originalDeviceMatched = false;
	for (const rawLine of listed.stdout.split(/\r?\n/u)) {
		if (rawLine === "") continue;
		const match = /^(\/dev\/loop\d+)[ \t]+(\d+):(\d+)[ \t]+(\d+)$/u.exec(rawLine);
		if (match === null) continue;
		const name = match[1]!;
		const backMajor = BigInt(match[2]!);
		const backMinor = BigInt(match[3]!);
		const backIno = BigInt(match[4]!);
		if ((backMajor === 0n && backMinor === 0n) || backIno === 0n) continue;
		if (backMajor === imageNums.major && backMinor === imageNums.minor && backIno === image.ino) {
			matchedAny = true;
			if (name === devPath) originalDeviceMatched = true;
			continue;
		}
		described.add(basename(name));
		if (name === devPath) deviceReboundToOther = true;
	}
	if (matchedAny) return { kind: "same", originalDeviceMatched };
	if (!deviceReboundToOther) return { kind: "unconfirmed" };
	const blockDevices = await readdir("/sys/block").catch(() => undefined);
	if (blockDevices === undefined) return { kind: "unconfirmed" };
	for (const entry of blockDevices) {
		if (!/^loop\d+$/u.test(entry) || described.has(entry)) continue;
		if (await isUndescribedLoopBlocking(entry)) return { kind: "unconfirmed" };
	}
	return { kind: "other" };
}

type LinuxLoopLetGoOutcome =
	| { readonly status: "detached" }
	| {
			readonly status: "held";
			readonly carriedOver: boolean;
			readonly originalDeviceMatched: boolean;
			readonly lastHeldAtIso: string;
	  }
	| { readonly status: "unconfirmed" };

async function waitForLinuxLoopDeviceLetGo(
	device: bigint,
	image: { readonly dev: bigint; readonly ino: bigint },
	imagePath?: string,
): Promise<LinuxLoopLetGoOutcome> {
	const { major, minor } = deviceNumbers(device);
	const record = `/sys/dev/block/${major}:${minor}`;
	const skipBasename = imagePath !== undefined && imagePath !== "" ? basename(imagePath) : undefined;
	const deadline = performance.now() + LINUX_LOOP_LET_GO_WAIT_MS;
	let nextLosetupAt = 0;
	let unknownBackoffMs = LINUX_LOOP_LET_GO_PAUSE_MS;
	let lastCheckedKey: string | undefined;
	let lastObservedHeld = false;
	let lastHeldAtIso: string | undefined;
	let lastHeldOnOriginalDevice = false;
	let heldCarriedOver = false;
	let consecutiveProbeFailures = 0;
	const runBounded = async <T>(
		fn: (signal: AbortSignal) => Promise<T>,
	): Promise<{ readonly value: T; readonly timedOut: boolean } | undefined> => {
		const left = deadline - performance.now();
		if (left <= 0) return undefined;
		const timeout = createTimeoutSignal(Math.max(1, Math.ceil(left)));
		try {
			const value = await fn(timeout.signal);
			return { value, timedOut: timeout.signal.aborted };
		} finally {
			timeout.clear();
		}
	};
	const clearHeld = (): void => {
		lastObservedHeld = false;
		lastHeldAtIso = undefined;
		lastHeldOnOriginalDevice = false;
		heldCarriedOver = false;
	};
	const markHeldCarriedOver = (): void => {
		if (!lastObservedHeld) return;
		heldCarriedOver = true;
		lastHeldOnOriginalDevice = false;
	};
	const recordProbeOutcome = (
		outcome:
			| { readonly kind: "held"; readonly originalDeviceMatched: boolean }
			| { readonly kind: "unconfirmed" }
			| { readonly kind: "probe-failed" },
		timedOut: boolean,
	): void => {
		if (outcome.kind === "held") {
			const observedAt = performance.now();
			lastObservedHeld = true;
			lastHeldAtIso = new Date().toISOString();
			lastHeldOnOriginalDevice = outcome.originalDeviceMatched;
			heldCarriedOver = false;
			consecutiveProbeFailures = 0;
			nextLosetupAt = observedAt + LINUX_LOOP_LET_GO_LOSETUP_INTERVAL_MS;
			unknownBackoffMs = LINUX_LOOP_LET_GO_PAUSE_MS;
			return;
		}
		if (outcome.kind === "unconfirmed") {
			clearHeld();
			consecutiveProbeFailures = 0;
		} else if (!timedOut) {
			consecutiveProbeFailures += 1;
			if (consecutiveProbeFailures >= LINUX_LOOP_LET_GO_MAX_TRANSIENT_PROBE_FAILURES) {
				clearHeld();
			} else {
				markHeldCarriedOver();
			}
		} else {
			markHeldCarriedOver();
		}
		nextLosetupAt = performance.now() + unknownBackoffMs;
		unknownBackoffMs = Math.min(LINUX_LOOP_LET_GO_LOSETUP_INTERVAL_MS, unknownBackoffMs * 2);
	};
	for (;;) {
		const backing = await readLinuxLoopSysfsRecord(record, "loop/backing_file");
		if (backing.kind === "error") return { status: "unconfirmed" };
		if (backing.kind === "transient") {
			markHeldCarriedOver();
		} else if (backing.kind === "missing") {
			const size = await readLinuxLoopSysfsRecord(record, "size");
			if (size.kind === "error") return { status: "unconfirmed" };
			if (size.kind === "missing" || (size.kind === "value" && size.text.trim() === "0")) {
				const now = performance.now();
				if (now >= nextLosetupAt || lastCheckedKey !== "<empty>") {
					if (now >= deadline) {
						markHeldCarriedOver();
					} else {
						if (lastCheckedKey !== "<empty>") unknownBackoffMs = LINUX_LOOP_LET_GO_PAUSE_MS;
						const probe = await runBounded((sig) =>
							linuxImageLoopAttachment(
								image,
								sig,
								skipBasename !== undefined ? { skipMissingDevNodesForBasename: skipBasename } : undefined,
							),
						);
						if (probe === undefined) {
							markHeldCarriedOver();
						} else {
							lastCheckedKey = "<empty>";
							if (probe.value.kind === "detached") return { status: "detached" };
							if (probe.value.kind === "attached") {
								const origDevPath = await verifiedLinuxLoopDevPath(device);
								recordProbeOutcome(
									{
										kind: "held",
										originalDeviceMatched:
											origDevPath !== undefined && probe.value.matchingDevices.includes(origDevPath),
									},
									probe.timedOut,
								);
							} else {
								recordProbeOutcome(probe.value, probe.timedOut);
							}
						}
					}
				}
			} else {
				// Transient ENODEV/ENXIO or non-zero size (concurrent reattach / loop_configure): retry until deadline.
				markHeldCarriedOver();
			}
		} else if (backing.kind === "value") {
			const backingPath = backing.text.trim();
			const named =
				backingPath === "" ? undefined : await stat(backingPath, { bigint: true }).catch(() => undefined);
			const sameByPath = named !== undefined && named.dev === image.dev && named.ino === image.ino;
			if (sameByPath) {
				const observedAt = performance.now();
				const observedIso = new Date().toISOString();
				lastObservedHeld = true;
				lastHeldAtIso = observedIso;
				lastHeldOnOriginalDevice = true;
				heldCarriedOver = false;
				consecutiveProbeFailures = 0;
				if (observedAt >= deadline) {
					return {
						status: "held",
						carriedOver: false,
						originalDeviceMatched: true,
						lastHeldAtIso: observedIso,
					};
				}
			} else {
				const now = performance.now();
				if (now >= nextLosetupAt || backingPath !== lastCheckedKey) {
					if (now >= deadline) {
						markHeldCarriedOver();
					} else {
						if (backingPath !== lastCheckedKey) unknownBackoffMs = LINUX_LOOP_LET_GO_PAUSE_MS;
						const probe = await runBounded((sig) => linuxLoopDeviceBinding(device, image, sig));
						if (probe === undefined) {
							markHeldCarriedOver();
						} else {
							lastCheckedKey = backingPath;
							if (probe.value.kind === "other") return { status: "detached" };
							if (probe.value.kind === "same") {
								recordProbeOutcome(
									{ kind: "held", originalDeviceMatched: probe.value.originalDeviceMatched },
									probe.timedOut,
								);
							} else {
								recordProbeOutcome(probe.value, probe.timedOut);
							}
						}
					}
				}
			}
		}
		if (performance.now() >= deadline) {
			return lastObservedHeld && lastHeldAtIso !== undefined
				? {
						status: "held",
						carriedOver: heldCarriedOver,
						originalDeviceMatched: lastHeldOnOriginalDevice,
						lastHeldAtIso,
					}
				: { status: "unconfirmed" };
		}
		await sleepFor(LINUX_LOOP_LET_GO_PAUSE_MS);
	}
}

/**
 * Whether the worktree image `image` has no remaining Linux loop-device attachment after the unmount of `device`.
 *
 * Every positive (`true`) return requires kernel confirmation across all loop devices (`losetup` + `/sys/block`,
 * checking both `loop/backing_file` missing and `size` missing or `"0"` on every undescribed loop) that no loop device
 * holds `image`'s `(dev, ino)` at any offset. Every `losetup` query is bounded by the remaining `LINUX_LOOP_LET_GO_WAIT_MS`
 * deadline, and repeated indeterminate results back off up to `LINUX_LOOP_LET_GO_LOSETUP_INTERVAL_MS`.
 */
export async function linuxLoopDeviceLetGo(
	device: bigint,
	image: { readonly dev: bigint; readonly ino: bigint },
	imagePath?: string,
): Promise<boolean | undefined> {
	const outcome = await waitForLinuxLoopDeviceLetGo(device, image, imagePath);
	if (outcome.status === "detached") return true;
	if (outcome.status === "held") return false;
	return undefined;
}

async function verifyDeviceStillBacksImage(device: bigint, image: FileIdentity): Promise<string | undefined> {
	const timeout = createTimeoutSignal(LINUX_LOOP_LET_GO_WAIT_MS);
	try {
		return await verifiedLoopDevBackingInode(device, image, timeout.signal).catch(() => undefined);
	} finally {
		timeout.clear();
	}
}

type LinuxLoopReleaseRefusalEvidence =
	| { readonly kind: "mounted"; readonly holders: readonly [string, ...string[]] }
	| { readonly kind: "attached"; readonly loopDevice: string }
	| { readonly kind: "last-observed"; readonly lastSeenAt: string }
	| { readonly kind: "unconfirmed" };

function linuxLoopReleaseRefusalError(mountPoint: string, evidence: LinuxLoopReleaseRefusalEvidence): SnapshotError {
	let message: string;
	switch (evidence.kind) {
		case "mounted":
			message =
				`Detaching the worktree at "${mountPoint}" didn't end its file system: it is still mounted in another ` +
				`mount namespace or folder, held by ${evidence.holders.join(", ")}, so its image can still change. ` +
				"Nothing was saved. Stop the programs that hold it (such as a container or sandbox started while the " +
				"worktree was mounted), then run the command again.";
			break;
		case "attached":
			message =
				`Detaching the worktree at "${mountPoint}" didn't release its image: the image is still attached to ` +
				`${evidence.loopDevice}, so it can still change. Nothing was saved. Stop any programs or close any open ` +
				"references using it, then run the command again.";
			break;
		case "last-observed":
			message =
				`Atomic couldn't confirm the image was released for the worktree at "${mountPoint}" ` +
				`(last seen attached at ${evidence.lastSeenAt}), so its image could still change. Nothing was saved. ` +
				"Check for programs or open references still using the image, then run the command again.";
			break;
		case "unconfirmed":
			message =
				`Atomic couldn't confirm that detaching the worktree at "${mountPoint}" ended its file system, so its ` +
				"image could still change. Nothing was saved. Run the command again.";
			break;
	}
	return new SnapshotError({ code: "busy", message, retryable: true });
}

/**
 * Waits for `image` to have no remaining Linux loop-device attachment after detaching `device`, returning `undefined`
 * once detachment is confirmed or a `busy` `SnapshotError` refusal otherwise.
 *
 * The refusal message is determined strictly from what was verified at message time:
 * 1. Verified mount holders in another mount namespace (with `device` re-verified as backing `image` both before and
 *    after the namespace scan) -> names those holders.
 * 2. Loop attachment of `image` re-verified on `device` both before and after the scan, but no mount holder found or
 *    the namespace scan failed -> states that the image is still attached to `/dev/loopN` without asserting a mount.
 * 3. Carried-over held result, non-original loop minor, or failed message-time re-verification -> states that Atomic
 *    couldn't confirm the image was released with when it was last seen attached, naming neither holders nor a loop.
 */
export async function confirmLinuxLoopDetachedOrRefusal(
	mountPoint: string,
	device: bigint,
	image: FileIdentity,
	imagePath?: string,
): Promise<SnapshotError | undefined> {
	const outcome = await waitForLinuxLoopDeviceLetGo(device, image, imagePath);
	if (outcome.status === "detached") return undefined;
	if (outcome.status === "unconfirmed") {
		return linuxLoopReleaseRefusalError(mountPoint, { kind: "unconfirmed" });
	}
	if (outcome.carriedOver || !outcome.originalDeviceMatched) {
		return linuxLoopReleaseRefusalError(mountPoint, {
			kind: "last-observed",
			lastSeenAt: outcome.lastHeldAtIso,
		});
	}
	const preDevPath = await verifyDeviceStillBacksImage(device, image);
	if (preDevPath === undefined) {
		return linuxLoopReleaseRefusalError(mountPoint, {
			kind: "last-observed",
			lastSeenAt: outcome.lastHeldAtIso,
		});
	}
	const holders = await linuxNamespacesHoldingDevice(device).catch(() => undefined);
	const postDevPath = await verifyDeviceStillBacksImage(device, image);
	if (postDevPath === undefined) {
		return linuxLoopReleaseRefusalError(mountPoint, {
			kind: "last-observed",
			lastSeenAt: outcome.lastHeldAtIso,
		});
	}
	if (holders !== undefined && holders.length > 0) {
		return linuxLoopReleaseRefusalError(mountPoint, {
			kind: "mounted",
			holders: holders as [string, ...string[]],
		});
	}
	return linuxLoopReleaseRefusalError(mountPoint, {
		kind: "attached",
		loopDevice: postDevPath,
	});
}

/** How many processes' mount tables the look for other mount namespaces reads at once. */
const LINUX_MOUNT_TABLE_READS = 16;

/**
 * One line of a `/proc/<pid>/mountinfo` table: a mount, the mount it is on, its device, where it is mounted and its
 * propagation groups.
 */
interface TableMount {
	readonly id: string;
	readonly parent: string;
	/** The block device, as `major:minor`. */
	readonly device: string;
	/** The folder of its file system it shows. */
	readonly root: string;
	/** Where it is mounted, as the table shows it. */
	readonly mountPoint: string;
	readonly shared: readonly string[];
	readonly master: readonly string[];
}

/** The mounts the mount table `table` lists. */
function parseMountTable(table: string): TableMount[] {
	return table.split("\n").flatMap((line) => {
		const separator = line.indexOf(" - ");
		if (separator < 0) return [];
		const fields = line.slice(0, separator).split(" ");
		const optional = fields.slice(6);
		const groups = (kind: string) =>
			optional.filter((field) => field.startsWith(`${kind}:`)).map((field) => field.slice(kind.length + 1));
		return [
			{
				id: fields[0] ?? "",
				parent: fields[1] ?? "",
				device: fields[2] ?? "",
				root: fields[3] ?? "",
				mountPoint: fields[4] ?? "",
				shared: groups("shared"),
				master: groups("master"),
			},
		];
	});
}

/**
 * Where `mount` sits in the file system of the mount `on` it is mounted on, as that file system's device and folder
 * (the same in every namespace that copies it); `undefined` when that can't be told.
 */
function placeInParent(mount: TableMount, on: TableMount | undefined): string | undefined {
	if (on === undefined) return undefined;
	const inside =
		on.mountPoint === "/"
			? mount.mountPoint
			: mount.mountPoint.startsWith(`${on.mountPoint}/`)
				? mount.mountPoint.slice(on.mountPoint.length)
				: undefined;
	return inside === undefined ? undefined : `${on.device} ${posix.join(on.root, inside)}`;
}

/** The ID of the first mount the mount table of process `pid` lists; `undefined` when it can't be read. */
async function firstMountIdOf(pid: string): Promise<string | undefined> {
	const table = await open(`/proc/${pid}/mountinfo`, "r").catch(() => undefined);
	if (table === undefined) return undefined;
	try {
		const start = Buffer.alloc(32);
		const { bytesRead } = await table.read(start, 0, start.length, null);
		const id = start.toString("latin1", 0, bytesRead).split(" ")[0];
		return id === "" ? undefined : id;
	} catch {
		return undefined;
	} finally {
		await table.close().catch(() => {});
	}
}

/**
 * The programs, as `name (pid N)`, that keep the file system on the block device `device` mounted in another mount
 * namespace, where unmounting it here doesn't reach. An unmount here also removes a mount of it there only when the
 * mount it is on receives this namespace's mounts and unmounts (a peer or a slave, however deep, of the mount it is on
 * here, as the copies systemd's services keep are), it sits at the same place in that mount's file system as the
 * worktree here, and nothing is mounted inside it: one mount that covers it whole (at its own mount point) Linux moves
 * onto the mount below. Any other mount of it there holds it. One program per namespace, up to `limit`. Only advice: a process whose mount table can't be read, a
 * namespace no process is in, and one made after the look aren't seen. The check after the unmount
 * (`linuxLoopDeviceLetGo`) is what proves the file system ended.
 */
async function linuxNamespacesHoldingDevice(device: bigint, limit = 6): Promise<string[]> {
	const { major, minor } = deviceNumbers(device);
	const number = `${major}:${minor}`;
	const own = parseMountTable(await readFile("/proc/self/mountinfo", "utf8"));
	const ownIds = new Set(own.map((mount) => mount.id));
	// Processes by the first mount their table lists. A mount is in one namespace only, so a process whose first mount
	// is in this table shares this namespace, and processes with the same first mount share theirs.
	const byFirstMount = new Map<string, string[]>();
	const pids = (await readdir("/proc")).filter((name) => /^\d+$/u.test(name) && name !== String(process.pid));
	let next = 0;
	await Promise.all(
		Array.from({ length: LINUX_MOUNT_TABLE_READS }, async () => {
			while (next < pids.length) {
				const pid = pids[next++]!;
				const first = await firstMountIdOf(pid);
				if (first === undefined || ownIds.has(first)) continue;
				const sharing = byFirstMount.get(first);
				if (sharing === undefined) byFirstMount.set(first, [pid]);
				else sharing.push(pid);
			}
		}),
	);
	const elsewhere: Array<{ readonly pid: string; readonly mounts: readonly TableMount[] }> = [];
	for (const sharing of byFirstMount.values()) {
		for (const pid of sharing) {
			// One that ended meanwhile, or can't be read: the next process of the same namespace.
			const table = await readFile(`/proc/${pid}/mountinfo`, "utf8").catch(() => undefined);
			if (table === undefined) continue;
			const mounts = parseMountTable(table);
			if (mounts.some((mount) => mount.device === number)) elsewhere.push({ pid, mounts });
			break;
		}
	}
	// The peer groups an unmount here reaches: those of the mounts the device is mounted on here, then every group of a
	// mount that is a slave of one. An unmount reaches a mount at the same place in their file system only.
	const ownById = new Map(own.map((mount) => [mount.id, mount]));
	const ownMounts = own.filter((mount) => mount.device === number);
	const reached = new Set(ownMounts.flatMap((mount) => ownById.get(mount.parent)?.shared ?? []));
	const places = new Set(ownMounts.map((mount) => placeInParent(mount, ownById.get(mount.parent))));
	for (let grew = true; grew; ) {
		grew = false;
		for (const mounts of [own, ...elsewhere.map((table) => table.mounts)]) {
			for (const mount of mounts) {
				if (!mount.master.some((group) => reached.has(group))) continue;
				for (const group of mount.shared) {
					if (!reached.has(group)) {
						reached.add(group);
						grew = true;
					}
				}
			}
		}
	}
	const found: string[] = [];
	for (const { pid, mounts } of elsewhere) {
		const byId = new Map(mounts.map((mount) => [mount.id, mount]));
		const holds = mounts.some((mount) => {
			if (mount.device !== number) return false;
			const inside = mounts.filter((child) => child.parent === mount.id);
			if (inside.length > 1 || (inside.length === 1 && inside[0]!.mountPoint !== mount.mountPoint)) return true;
			// A mount on one this table doesn't list (outside the process's root) can't be told: the check after decides.
			const on = byId.get(mount.parent);
			if (on === undefined) return false;
			return (
				![...on.shared, ...on.master].some((group) => reached.has(group)) || !places.has(placeInParent(mount, on))
			);
		});
		if (!holds) continue;
		const name = await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "unknown");
		found.push(`${holderName(name)} (pid ${pid})`);
		if (found.length >= limit) break;
	}
	return found;
}

/**
 * The refusal of a release save whose worktree's file system lives on in another mount namespace, found before the
 * save changed anything (`before`: the worktree is still mounted).
 */
function mountedElsewhereError(mountPoint: string, holders: readonly string[], when: "before"): SnapshotError {
	const heldBy = holders.length > 0 ? `, held by ${holders.join(", ")}` : "";
	const message =
		when === "before"
			? `The worktree at "${mountPoint}" is also mounted in another mount namespace${heldBy}, so detaching it here ` +
				"wouldn't end its file system and the save could miss what is written there. Nothing was saved and the " +
				"worktree is still mounted. Stop those programs, then run the command again."
			: "";
	return new SnapshotError({ code: "busy", message, retryable: true });
}

/** A write error the worktree's file system reported, recorded so later saves of the same mount see it too. */
export interface WorktreeWriteErrorRecord {
	readonly version: 1;
	/** Mount ID (from /proc/self/mountinfo) of the mount the error happened on; mounting again clears the record. */
	readonly mountId: string;
	readonly at: string;
	readonly detail: string;
}

/**
 * Where write-error records are kept, most reliable first: memory-backed folders that a full disk can't refuse
 * (the record only has to outlive the mount, which a reboot ends anyway), then the image's own folder.
 */
export function worktreeWriteErrorDirs(imagePath: string): readonly string[] {
	const owner = typeof process.getuid === "function" ? String(process.getuid()) : "user";
	return [
		join("/dev/shm", `atomic-${owner}`, "worktree-write-errors"),
		...(process.env.XDG_RUNTIME_DIR ? [join(process.env.XDG_RUNTIME_DIR, "atomic", "worktree-write-errors")] : []),
		join(dirname(imagePath), ".atomic-write-errors"),
	];
}

function writeErrorRecordName(imagePath: string): string {
	return `${createHash("sha256").update(resolve(imagePath)).digest("hex")}.json`;
}

/**
 * Makes `dir` (mode 0700) and checks that it and the folder holding it are real folders this user owns that nobody
 * else can open, so no other account can replace or remove a record kept there.
 */
async function privateRecordDir(dir: string): Promise<boolean> {
	await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
	for (const folder of [dirname(dir), dir]) {
		const st = await lstat(folder).catch(() => undefined);
		if (!st?.isDirectory()) return false;
		if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
		if ((st.mode & 0o077) !== 0) return false;
	}
	return true;
}

/**
 * Records a write error for the mount of `imagePath` in the first folder of `dirs` that takes it; returns whether
 * one did.
 */
export async function persistWorktreeWriteError(
	imagePath: string,
	record: WorktreeWriteErrorRecord,
	dirs: readonly string[] = worktreeWriteErrorDirs(imagePath),
): Promise<boolean> {
	for (const dir of dirs) {
		if (!(await privateRecordDir(dir))) continue;
		const target = join(dir, writeErrorRecordName(imagePath));
		const temp = `${target}.${process.pid}-${randomUUID()}.tmp`;
		try {
			await writeFile(temp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
			// Its bytes reach the disk before its name does, so a power cut never leaves an empty or zero-filled record.
			await fdatasyncFile(temp).catch(() => {});
			await rename(temp, target);
			return true;
		} catch {
			await unlink(temp).catch(() => {});
		}
	}
	return false;
}

async function readWorktreeWriteErrors(
	imagePath: string,
	dirs: readonly string[],
): Promise<readonly WorktreeWriteErrorRecord[]> {
	const records: WorktreeWriteErrorRecord[] = [];
	for (const dir of dirs) {
		const raw = await readFile(join(dir, writeErrorRecordName(imagePath)), "utf8").catch(() => undefined);
		if (raw === undefined) continue;
		try {
			const parsed = JSON.parse(raw) as Partial<WorktreeWriteErrorRecord>;
			if (parsed.version === 1 && typeof parsed.mountId === "string" && typeof parsed.detail === "string") {
				records.push({ version: 1, mountId: parsed.mountId, at: String(parsed.at ?? ""), detail: parsed.detail });
			}
		} catch {
			// An unreadable record can't name a mount; it is removed with the rest.
		}
	}
	return records;
}

/** The mount ID a write-error record carries when the mount couldn't be identified: it matches every mount. */
const UNKNOWN_MOUNT_ID = "unknown";

/** Write errors this process saw, by image path, kept even when no folder took the record. */
const writeErrorsSeenByThisProcess = new Map<string, WorktreeWriteErrorRecord>();

/** Forgets every write error recorded for `imagePath`: a fresh mount replays the log and shows what the disk holds. */
export async function clearWorktreeWriteErrors(
	imagePath: string,
	dirs: readonly string[] = worktreeWriteErrorDirs(imagePath),
): Promise<void> {
	writeErrorsSeenByThisProcess.delete(resolve(imagePath));
	for (const dir of dirs) await unlink(join(dir, writeErrorRecordName(imagePath))).catch(() => {});
}

/** The mount ID, kernel device (`major:minor`), and source of the mount at `mountPoint`, from /proc/self/mountinfo; undefined when nothing is mounted there. */
async function readLinuxMountIdentity(
	mountPoint: string,
): Promise<{ readonly id: string; readonly device: string; readonly source: string } | undefined> {
	const target = await realpath(mountPoint).catch(() => resolve(mountPoint));
	const mountInfo = await readFile("/proc/self/mountinfo", "utf8").catch(() => "");
	let found: { id: string; device: string; source: string } | undefined;
	for (const line of mountInfo.split("\n")) {
		const sep = line.indexOf(" - ");
		if (sep < 0) continue;
		const left = line.slice(0, sep).split(" ");
		if (left[4]?.replace(/\\040/gu, " ") !== target) continue;
		found = { id: left[0] ?? "", device: left[2] ?? "", source: line.slice(sep + 3).split(" ")[1] ?? "" };
	}
	return found;
}

function worktreeWriteError(mountPoint: string, record: WorktreeWriteErrorRecord, chain?: string): SnapshotError {
	const into = quoteShellWord(mountPoint);
	// Run from the parent folder, so the shell isn't left in the folder the mounted image then covers.
	const restore = `cd ${quoteShellWord(dirname(mountPoint))} && atomic snapshots restore${chain === undefined ? "" : ` --chain ${quoteShellWord(chain)}`}`;
	return new SnapshotError({
		code: "corrupt",
		message:
			`Writes to the worktree at "${mountPoint}" failed (${record.detail}, ${record.at}), usually because the disk ` +
			"holding its image was full, so files changed since then may be incomplete. Atomic doesn't save it while " +
			"this mount is in use. Free up disk space, close programs that use the worktree, and unmount it " +
			`(\`sudo umount ${into}\`). Then mount it again with \`${restore} --into ${into}\` and \`cd ${into}\` to save ` +
			`what the disk really holds, or discard the changes since the last save with \`${restore} --force --into ${into}\`.`,
		retryable: false,
	});
}

/**
 * Refuses a save of a mounted Linux worktree whose file system reported a write error since it was mounted.
 * A record from an earlier mount is removed: mounting again replays the file system's log and shows what
 * the disk holds.
 */
export async function assertNoWorktreeWriteErrorSinceMount(
	imagePath: string,
	mountPoint: string,
	dirs: readonly string[] = worktreeWriteErrorDirs(imagePath),
	/** The worktree's chain, so the refusal can give the exact command that mounts it again. */
	chain?: string,
): Promise<void> {
	if (process.platform !== "linux") return;
	const remembered = writeErrorsSeenByThisProcess.get(resolve(imagePath));
	const records = [...(remembered ? [remembered] : []), ...(await readWorktreeWriteErrors(imagePath, dirs))];
	if (records.length === 0) return;
	const mounted = await readLinuxMountIdentity(mountPoint);
	// Without the current mount's identity nothing proves the error belongs to an earlier mount, so it still counts.
	const current = mounted
		? records.find((record) => record.mountId === mounted.id || record.mountId === UNKNOWN_MOUNT_ID)
		: records[0];
	if (current) throw worktreeWriteError(mountPoint, current, chain);
	await clearWorktreeWriteErrors(imagePath, dirs);
}

/**
 * Pushes the mounted worktree's completed writes into its image (`sync -f`). A write error the file system
 * reports is recorded (see `worktreeWriteErrorDirs`) and fails this save and every later save of the same mount:
 * the kernel reports such an error to only one caller, so recording it keeps a later save from publishing
 * incomplete files. When no record can be kept, the file system is stopped instead, which fails every later flush.
 * Returns whether the flush ran.
 */
export async function syncLinuxWorktree(context: SnapshotMountContext, target = context.mountPoint): Promise<boolean> {
	if (process.platform !== "linux") return false;
	// The system's own `sync`, never one found on the caller's PATH.
	const program = await findPrivilegedProgram("sync");
	if (program === undefined) return false;
	const res = await runCommandAsync(program, ["-f", target], { signal: context.signal }).catch((error) => {
		if (context.signal?.aborted) throw error;
		return undefined;
	});
	if (!res) return false;
	if (res.exitCode === 0) return true;
	const detail = (res.stderr.trim() || res.stdout.trim() || `sync exited ${res.exitCode}`).split(/\r?\n/u)[0]!;
	// A sync through a descriptor can't name its mount by the folder, which may show another one by now.
	const mounted = target === context.mountPoint ? await readLinuxMountIdentity(context.mountPoint) : undefined;
	const record: WorktreeWriteErrorRecord = {
		version: 1,
		// An error whose mount can't be named blocks every save until the image is mounted again.
		mountId: mounted?.id ?? UNKNOWN_MOUNT_ID,
		at: new Date().toISOString(),
		detail,
	};
	writeErrorsSeenByThisProcess.set(resolve(context.imagePath), record);
	if (!(await persistWorktreeWriteError(context.imagePath, record))) {
		// Nowhere to keep the record: stop the file system instead, so every later flush fails until it is mounted again.
		const stopped = await runLinuxPrivileged(
			"xfs_io",
			["-x", "-c", "shutdown", target],
			"stop the worktree's file system",
		).then(
			() => true,
			() => false,
		);
		if (!stopped) {
			throw new SnapshotError({
				code: "corrupt",
				message:
					`${worktreeWriteError(context.mountPoint, record).message} Atomic could neither record this error nor stop the ` +
					"worktree's file system, so only this process knows about it: don't save this worktree from another " +
					"Atomic until it is mounted again.",
				retryable: false,
			});
		}
	}
	throw worktreeWriteError(context.mountPoint, record);
}

/**
 * Makes the XFS file system of a freshly mounted Linux worktree image stop at the first metadata write that
 * fails for lack of disk space, instead of retrying it indefinitely (the kernel's default). A stopped file
 * system refuses further writes and keeps its last consistent state in its log, which the next mount replays;
 * retrying while the host disk is full can leave damaged directory blocks behind. Best effort: kernels without
 * the setting keep their default.
 */
/**
 * Whether this process should run Linux loop inspection and native recovery mounts directly without `sudo`.
 * Uses direct mode when effective `CAP_SYS_ADMIN` is held by uid 0, with effective `CAP_DAC_OVERRIDE`, or when
 * `sudo -n` is unavailable (for example a non-root container granted `CAP_SYS_ADMIN`). For an ambiguous non-root
 * account holding `CAP_SYS_ADMIN` without `CAP_DAC_OVERRIDE` while `sudo -n` is available, prefers the full
 * `sudo -n` path (including the privileged pre-mount read-only guard) with no mid-mount fallback.
 */
async function hasEffectiveLinuxSysAdmin(): Promise<boolean> {
	const capEff = await readLinuxCapability("CapEff");
	if (capEff === undefined || (capEff & CAP_SYS_ADMIN) === 0n) return false;
	if ((typeof process.getuid === "function" && process.getuid() === 0) || (capEff & CAP_DAC_OVERRIDE) !== 0n) {
		return true;
	}
	return (await linuxNeedsPrivilegePrefix()) === null;
}

async function stopXfsOnFullDisk(
	mountPoint: string,
	signal?: AbortSignal,
	direct = false,
	knownLoopDevice?: string,
): Promise<void> {
	let loop = knownLoopDevice?.match(/^\/dev\/(loop\d+)$/u)?.[1];
	if (!loop) {
		const mounted = await readLinuxMountIdentity(mountPoint);
		loop = mounted?.source.match(/^\/dev\/(loop\d+)$/u)?.[1];
		if (!loop && mounted?.source.startsWith("/proc/self/fd/") && mounted.device && /^7:\d+$/u.test(mounted.device)) {
			const devReal = await realpath(`/sys/dev/block/${mounted.device}`).catch(() => undefined);
			const sysName = devReal ? basename(devReal) : undefined;
			if (sysName && /^loop\d+$/u.test(sysName)) loop = sysName;
		}
	}
	if (!loop) return;
	const setting = `/sys/fs/xfs/${loop}/error/metadata/ENOSPC/max_retries`;
	// printf is the shell's own command; PATH is set anyway, so the script looks nothing up where sudo left it.
	await runLinuxPrivileged(
		"sh",
		["-c", 'PATH=/usr/bin:/bin; printf 0 > "$1"', "sh", setting],
		`set ${setting}`,
		signal,
		undefined,
		direct,
	).catch(() => {});
}

/**
 * The loop devices that have `imagePath` as their backing file, as `/dev/loopN`. Throws when they can't all be read:
 * a loop device without a backing file is unbound, but one whose backing file can't be read may hold the image.
 */
async function linuxLoopDevicesOf(imagePath: string): Promise<readonly string[]> {
	const target = await realpath(imagePath).catch(() => resolve(imagePath));
	const devices: string[] = [];
	for (const name of await readdir("/sys/block")) {
		if (!/^loop\d+$/u.test(name)) continue;
		let rawBacking = "";
		for (let attempt = 0; attempt < 5; attempt += 1) {
			try {
				rawBacking = await readFile(`/sys/block/${name}/loop/backing_file`, "utf8");
				break;
			} catch (error: unknown) {
				const code = errorCodeOf(error);
				if (code === "ENOENT") {
					rawBacking = "";
					break;
				}
				if ((code === "ENODEV" || code === "ENXIO") && attempt + 1 < 5) {
					await sleepFor(LINUX_LOOP_LET_GO_PAUSE_MS);
					continue;
				}
				throw error;
			}
		}
		const backing = rawBacking.trim().replace(/ \(deleted\)$/u, "");
		if (backing === target || backing === resolve(imagePath)) devices.push(`/dev/${name}`);
	}
	return devices;
}

/** Expected `(dev, ino)` identity bound to a built-in Linux remount context so recovery mounts only a kernel-verified loop device. */
const verifiedLinuxMountIdentity = new WeakMap<SnapshotMountContext, FileIdentity>();

/** The mount controllers Atomic itself made for Linux, whose worktrees a detach flushes first (see `detachForDiff`). */
const builtInLinuxControllers = new WeakSet<SnapshotMountController>();

function createLinuxMountController(): SnapshotMountController {
	const controller: SnapshotMountController = {
		async createImage({ imagePath, sizeBytes, format, signal }) {
			if (format !== "xfs-raw") {
				throw new SnapshotError({
					code: "os-mismatch",
					message: `Linux cannot create image format "${format}" (expected "xfs-raw").`,
					retryable: false,
				});
			}
			await assertLinuxCanMount();
			await mkdir(dirname(imagePath), { recursive: true, mode: 0o700 });
			const mkfsTmp = join(dirname(imagePath), `.atomic-mkfs-${await tempOwnerName()}-${randomUUID()}.img`);
			const cleanTmp = join(dirname(imagePath), `.atomic-clean-${await tempOwnerName()}-${randomUUID()}.img`);
			try {
				const handle = await open(mkfsTmp, "wx", 0o600);
				try {
					await handle.truncate(sizeBytes);
				} finally {
					await handle.close();
				}
				const mkfsArgs = await resolveLinuxMkfsXfsArgs(signal);
				const mkfs = await runCommandAsync("mkfs.xfs", [...mkfsArgs, mkfsTmp], { signal });
				if (mkfs.exitCode !== 0) {
					const firstLine = (mkfs.stderr.trim() || mkfs.stdout.trim()).split(/\r?\n/u)[0] ?? "unknown error";
					throw new SnapshotError({
						code: "io",
						message: `mkfs.xfs failed for "${imagePath}": ${firstLine}`,
						retryable: false,
					});
				}
				// Reflink-copy the freshly formatted file into place so mkfs.xfs's
				// FALLOC_FL_ZERO_RANGE unwritten log extent becomes a clean sparse hole on XFS reflink=1.
				let publishSource = mkfsTmp;
				try {
					await copyFile(mkfsTmp, cleanTmp, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE_FORCE);
					await chmod(cleanTmp, 0o600);
					publishSource = cleanTmp;
				} catch {
					await unlink(cleanTmp).catch(() => {});
				}
				await rename(publishSource, imagePath);
			} catch (error) {
				await unlink(cleanTmp).catch(() => {});
				throw error;
			} finally {
				await unlink(mkfsTmp).catch(() => {});
			}
		},

		async mount(mountContext) {
			const { imagePath, mountPoint, signal } = mountContext;
			const expectedIdentity = verifiedLinuxMountIdentity.get(mountContext);
			const effectiveSysAdmin = expectedIdentity !== undefined ? await hasEffectiveLinuxSysAdmin() : false;
			if (!effectiveSysAdmin) {
				await assertLinuxCanMount();
			}
			// Linux would mount the same file system twice while a read-only check of the image is still mounted.
			// Always pass the real `imagePath` so stale check folders in `dirname(imagePath)` are scanned; when
			// `expectedIdentity` is pinned, match kernel RO loop devices directly against `(dev, ino)`.
			await assertNoReadOnlyCheckMounted(imagePath, signal, expectedIdentity, effectiveSysAdmin);
			await mkdir(mountPoint, { recursive: true });
			let mountedLoopDevice: string | undefined;
			if (expectedIdentity !== undefined) {
				mountedLoopDevice = await mountLinuxVerifiedRecovery(
					imagePath,
					mountPoint,
					expectedIdentity,
					signal,
					effectiveSysAdmin,
				);
			} else {
				// Read-write or not at all: `mount -o loop` arms autoclear and reuses an existing whole-image loop device.
				await runLinuxPrivileged(
					"mount",
					["-w", "-o", "loop,nouuid,nosuid,nodev,noatime", imagePath, mountPoint],
					`mount "${imagePath}" at "${mountPoint}"`,
					signal,
				);
			}
			await stopXfsOnFullDisk(mountPoint, signal, effectiveSysAdmin, mountedLoopDevice);
			await clearWorktreeWriteErrors(imagePath);
			if (typeof process.getuid === "function" && typeof process.getgid === "function" && process.getuid() !== 0) {
				const uid = process.getuid();
				const gid = process.getgid();
				const st = await lstat(mountPoint).catch(() => undefined);
				if (!st || st.uid !== uid || st.gid !== gid) {
					await runLinuxPrivileged(
						"chown",
						[`${uid}:${gid}`, mountPoint],
						`chown "${mountPoint}"`,
						signal,
						undefined,
						effectiveSysAdmin,
					).catch(() => {});
				}
			}
		},

		async unmount({ mountPoint, signal }) {
			const mountState = await readLinuxWorktreeMountState(mountPoint);
			if (mountState === "detached") return;
			if (mountState === "unknown") {
				const refusal = new SnapshotError({
					code: "io",
					message: `Atomic couldn't confirm whether "${mountPoint}" is mounted, so it did not unmount it.`,
					retryable: true,
				});
				detachIdentityRefusals.add(refusal);
				throw refusal;
			}
			// Escape our own process cwd before unmounting so CLI saves/restores invoked from inside
			// the mounted worktree do not pin the mount with EBUSY.
			let escapedFrom: string | undefined;
			try {
				const currentCwd = process.cwd();
				if (isSameOrInsidePath(mountPoint, currentCwd)) {
					escapedFrom = currentCwd;
					try {
						process.chdir(dirname(resolve(mountPoint)));
					} catch {
						process.chdir("/");
					}
				}
			} catch {
				// Best-effort cwd inspection.
			}
			const backoffsMs = [200, 500, 1000];
			let lastError: unknown;
			for (let attempt = 0; attempt <= backoffsMs.length; attempt += 1) {
				try {
					await runLinuxPrivileged("umount", [mountPoint], `unmount "${mountPoint}"`, signal, "/");
					return;
				} catch (error) {
					lastError = error;
					const msg = error instanceof Error ? error.message : String(error);
					if (!/target is busy|device or resource busy|ebusy/iu.test(msg)) {
						if (escapedFrom) {
							try {
								process.chdir(escapedFrom);
							} catch {}
						}
						throw error;
					}
					if (attempt < backoffsMs.length) {
						await sleepFor(backoffsMs[attempt]!, { signal });
					}
				}
			}
			// List the holders before going back into the worktree, so this process is never named as one of them.
			const holders = await listLinuxMountHolders(mountPoint);
			if (escapedFrom) {
				try {
					process.chdir(escapedFrom);
				} catch {}
			}
			const detail =
				holders.length > 0
					? ` Active processes holding the mount: ${holders.join(", ")}.`
					: " Another process (such as an open shell or running command) still has files or its working directory inside the worktree.";
			throw new SnapshotError({
				code: "busy",
				message: `Cannot unmount "${mountPoint}" because it is busy.${detail} Change directory outside the worktree, close running processes inside it, and retry.`,
				retryable: true,
				cause: lastError,
			});
		},

		async freeze(ctx) {
			await freezeLinuxMount(
				ctx.mountPoint,
				ctx.imagePath,
				ctx.signal,
				(ctx as BuiltInCheckpointContext).imageIdentity,
			);
		},

		async thaw({ mountPoint }) {
			// What this process paused is resumed through the guard's own handle to it, whatever the folder shows now
			// (unmounted, or another file system mounted over it); without a guard, only a mounted folder can be paused.
			if (!linuxFreezeGuards.has(resolve(mountPoint)) && !(await isLinuxMountPointMounted(mountPoint))) return;
			await thawLinuxMount(mountPoint);
		},

		async checkpoint({ imagePath, mountPoint, signal }) {
			// Flush while writers still run, then freeze only for fdatasync + FICLONE to a private sibling,
			// and thaw before the diff. The diff reads the clone through a read-only fd.
			await assertLinuxMountPointReadyForFreeze(mountPoint, imagePath);
			await syncLinuxWorktree({ imagePath, mountPoint, format: "xfs-raw", signal });
			await fdatasyncFile(imagePath);
			const clonePath = join(dirname(imagePath), `.atomic-checkpoint-${await tempOwnerName()}-${randomUUID()}.img`);
			signal?.throwIfAborted();
			await freezeLinuxMount(mountPoint, imagePath);
			let copyError: unknown;
			// Only a copy this call published at `clonePath` is ever removed: a refused publish leaves what is there alone.
			let published = false;
			try {
				await fdatasyncFile(imagePath);
				await cloneImageReflinkOrCopy(imagePath, clonePath, { requireReflink: true, mode: 0o600 });
				published = true;
			} catch (error) {
				copyError = error ?? new Error("point-in-time copy failed");
			}
			try {
				await thawLinuxMount(mountPoint);
			} catch (thawError) {
				if (published) await unlink(clonePath).catch(() => {});
				throw thawError;
			}
			if (copyError !== undefined) throw copyError;
			// Replay and cleanly seal the clone's XFS log now that the live worktree is unfrozen,
			// so stored snapshots never carry a dirty XFS log.
			try {
				await cleanClonedLinuxXfsLog(clonePath, signal);
			} catch (logErr) {
				await unlink(clonePath).catch(() => {});
				throw logErr;
			}
			const fileHandle = await open(clonePath, "r");
			return {
				fd: fileHandle.fd,
				handle: { fileHandle, clonePath } satisfies LocalLinuxCheckpointHandle,
			};
		},

		async release({ handle }) {
			const h = handle as LocalLinuxCheckpointHandle | undefined;
			if (h?.fileHandle) {
				await h.fileHandle.close().catch(() => {});
			}
			if (h?.clonePath) {
				await unlink(h.clonePath).catch(() => {});
			}
		},

		isMounted: isLinuxMountPointMounted,
		attachedDevices: linuxLoopDevicesOf,
		mountedImagePath: getLinuxMountedBackingImage,
	};
	builtInLinuxControllers.add(controller);
	return controller;
}

function trimTrailingChar(value: string, charCode: number): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === charCode) end -= 1;
	return end === value.length ? value : value.slice(0, end);
}

/** The diskpart commands that play back a VHDX image's pending log: attach it writable, then detach it. */
export function windowsPlayBackLogCommands(imagePath: string): readonly string[] {
	return [`select vdisk file="${imagePath}"`, "attach vdisk", "detach vdisk"];
}

/**
 * Whether diskpart's commands name `imagePath` exactly: a fully qualified path (on Windows, on a drive or a server
 * share) of printable ASCII. diskpart reads one command per line and the file name up to the next double quote, and
 * Atomic types the commands into it as ASCII, so a path with a double quote, a line break or any other character could
 * name another file.
 */
export function diskpartCanName(imagePath: string, platform: NodeJS.Platform = process.platform): boolean {
	const qualified = platform === "win32" ? /^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\)/u : /^\//u;
	return qualified.test(imagePath) && /^[\x20-\x7e]*$/u.test(imagePath) && !imagePath.includes('"');
}

/**
 * PowerShell that prints whether Windows has `imagePath` attached: `True` or `False` as `Get-DiskImage` says, or, when
 * it can't say (Windows refuses to describe an image whose log a shutdown left pending: "Access is denied"), `False`
 * only when the file opens for this process alone: an attached image's file is held open by Windows. Otherwise
 * `UNKNOWN`.
 */
export function windowsImageAttachmentScript(imagePath: string): string {
	return [
		`$img = ${powershellLiteral(imagePath)}`,
		"$attached = $null",
		"try { $attached = (Get-DiskImage -ImagePath $img -ErrorAction Stop).Attached } catch { }",
		"if ($attached -is [bool]) { if ($attached) { 'True' } else { 'False' } } " +
			"else { try { $f = [System.IO.File]::Open($img, 'Open', 'Read', 'None'); $f.Dispose(); 'False' } catch { 'UNKNOWN' } }",
	].join("; ");
}

/** diskpart from Windows' system folder, as Windows reports it (GetSystemDirectory): never one found by name. */
const WINDOWS_DISKPART = "(Join-Path ([Environment]::SystemDirectory) 'diskpart.exe')";

/**
 * PowerShell that runs diskpart, elevated, on the script file `scriptFile` holding {@link windowsPlayBackLogCommands},
 * prints what diskpart said and exits with its code. Run on a script file, diskpart stops at the first command that
 * fails, so it detaches the image only after its own `attach vdisk` succeeded: an attachment something else made
 * meanwhile is never detached.
 */
export function windowsPlayBackLogScript(scriptFile: string): string {
	return [
		WINDOWS_ADMINISTRATOR_GUARD,
		`$out = & ${WINDOWS_DISKPART} /s ${powershellLiteral(scriptFile)} 2>&1 | Out-String`,
		"$code = $LASTEXITCODE",
		"Write-Output $out.Trim()",
		"exit $code",
	].join("; ");
}

/** Whether `identity` isn't the disk identity Atomic gives the images of `chain` (`chainVhdxIdentity`). */
function foreignTo(identity: VhdxIdentity, chain: string): boolean {
	const own = chainVhdxIdentity(chain);
	return (
		identity.diskGuid !== own.diskGuid ||
		identity.virtualDiskId !== own.virtualDiskId ||
		identity.partitions.some((p) => p.uniqueGuid !== own.partitionGuid(p.index))
	);
}

/** Whether `after` shows the disk and partitions `before` showed; true when `before` couldn't be read. */
function sameDiskIdentity(before: VhdxIdentity | undefined, after: VhdxIdentity | undefined): boolean {
	if (before === undefined) return true;
	return (
		after !== undefined &&
		after.diskGuid === before.diskGuid &&
		after.partitions.length === before.partitions.length &&
		after.partitions.every(
			(p, i) => p.index === before.partitions[i]?.index && p.uniqueGuid === before.partitions[i]?.uniqueGuid,
		)
	);
}

/**
 * The refusal for a worktree image whose VHDX log a shutdown left unfinished and that Atomic didn't play back: what
 * happened; the diskpart commands that play it back by hand only for an image shown to be the worktree's own
 * (`shownOwn`: its chain's disk identity, and detached) at a path they name exactly, otherwise what to confirm first;
 * then the restore that mounts the worktree again.
 */
function pendingLogError(
	imagePath: string,
	mountPoint: string,
	chain: string | undefined,
	detail: string,
	shownOwn: boolean,
): SnapshotError {
	const restore =
		chain === undefined
			? `atomic snapshots restore --into ${quoteShellWord(mountPoint)}`
			: `atomic snapshots restore --chain ${quoteShellWord(chain)} --into ${quoteShellWord(mountPoint)}`;
	const playBack =
		shownOwn && diskpartCanName(imagePath)
			? `In an administrator shell, run \`diskpart\` and enter ${windowsPlayBackLogCommands(imagePath)
					.map((line) => `\`${line}\``)
					.join(", then ")}, then run \`${restore}\`.`
			: "First confirm that it is this worktree's own image and that nothing has it attached (`Get-DiskImage` or Disk Management, in an administrator shell). " +
				`Then attaching it read-write once and detaching it plays its log back; then run \`${restore}\`.`;
	return new SnapshotError({
		code: "io",
		message:
			`The worktree image "${imagePath}" has an unfinished log from a shutdown that didn't detach it cleanly (a power cut or a crash), and Atomic didn't play it back: ${detail}. ` +
			`Its unsaved changes are kept in the image. ${playBack}`,
		retryable: false,
	});
}

/**
 * The diskpart failure another program causes by attaching or detaching a disk while diskpart starts, which a fresh
 * run doesn't meet again: VDS_E_OBJECT_DELETED (0x8004240B, "The object has been deleted"), together with the line
 * diskpart prints for it ("DiskPart encountered an error starting the disk management services"). diskpart has done
 * nothing yet then. The line is diskpart's English one; on another display language the failure stops as before.
 */
const WINDOWS_DISKPART_DISKS_CHANGED: readonly { readonly exit: number; readonly says: readonly string[] }[] = [
	{ exit: -2147212277, says: ["error starting the disk management services"] },
];

/** How many times the image script runs diskpart before it gives up on {@link WINDOWS_DISKPART_DISKS_CHANGED}. */
const WINDOWS_DISKPART_TRIES = 3;

/**
 * PowerShell function `AtomicAttached $path` answering `$true` or `$false` only when Windows returns exactly one disk
 * image record for `$path` whose `Attached` is a boolean, and throwing otherwise: no record, several, or a record
 * without that answer never pass for "detached".
 */
const WINDOWS_ATTACHED_FUNCTION =
	"function AtomicAttached([string]$path) { $records = @(Get-DiskImage -ImagePath $path -ErrorAction Stop); if ($records.Count -ne 1 -or $records[0].Attached -isnot [bool]) { throw ('Windows did not say whether ' + $path + ' is attached') }; return $records[0].Attached }";

/** Exit code of the image script when a file is already at the new name it would make the image under. */
const WINDOWS_CREATE_STAGED_TAKEN = 8;

/**
 * The folder a Windows image is made in before it is moved into place: `<prefix><owner>-<random>` beside the image,
 * made new by each creation, so whatever is in it is that creation's own. No sweep removes these: one left behind may
 * hold an image that is still attached, and Atomic names it in the error instead.
 */
export const NEW_IMAGE_PREFIX = ".atomic-new-image-";

/**
 * Whether `folder` holds what a stopped Windows creation kept (see {@link NEW_IMAGE_PREFIX}), or may: a folder that
 * can't be read counts as holding it, so it is kept.
 */
export async function holdsKeptNewImage(folder: string): Promise<boolean> {
	try {
		return (await readdir(folder)).some((name) => name.startsWith(NEW_IMAGE_PREFIX));
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

/**
 * Removes a creation's own folder (see {@link NEW_IMAGE_PREFIX}): its new image, then the folder, which stays when
 * anything else is in it. diskpart's command file is the script's own to remove: one it found already there (and
 * refused to replace) or couldn't remove before it was stopped stays, and so does the folder.
 */
async function removeStaging(stagingDir: string, staged: string): Promise<void> {
	await rm(staged, { force: true }).catch(() => {});
	await rmdir(stagingDir).catch(() => {});
}

/** Whether something is at `path`: `unknown` when it can't be told, which counts as present. */
async function presence(path: string): Promise<"present" | "absent" | "unknown"> {
	try {
		await lstat(path);
		return "present";
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown";
	}
}

/** Seconds between two diskpart runs: Microsoft asks scripts to leave 15 s between one diskpart script and the next. */
const WINDOWS_DISKPART_GAP_SECONDS = 15;

/**
 * C# that reads a file's identity from a handle: the volume serial number and the 128-bit file ID
 * (`GetFileInformationByHandleEx` with `FileIdInfo`, which is unique on NTFS and ReFS alike). The handle is opened for
 * attributes only and shares everything, so it never stands in the way of attaching the file.
 */
const WINDOWS_FILE_IDENTITY_SOURCE =
	'using System; using System.ComponentModel; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles; public static class AtomicFileIdentity { [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template); [StructLayout(LayoutKind.Sequential)] struct FileIdInfo { public ulong VolumeSerialNumber; [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] public byte[] FileId; } [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out FileIdInfo info, uint size); public static SafeFileHandle Open(string path) { SafeFileHandle handle = CreateFileW(path, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero); if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error()); return handle; } public static string Of(SafeFileHandle handle) { FileIdInfo info; if (!GetFileInformationByHandleEx(handle, 18, out info, (uint)Marshal.SizeOf(typeof(FileIdInfo)))) throw new Win32Exception(Marshal.GetLastWin32Error()); return info.VolumeSerialNumber.ToString("X16") + ":" + BitConverter.ToString(info.FileId); } }';

/**
 * PowerShell that creates a dynamic VHDX with one NTFS partition at `stagedPath`, a new name in the image's own folder,
 * and leaves it there detached, with an image already at `imagePath` detached too: the caller renames the new image over
 * `imagePath` once the script has ended. diskpart makes the file; the Storage module sets up the disk. A file already
 * at `stagedPath` is left alone: the script exits with {@link WINDOWS_CREATE_STAGED_TAKEN} before running anything.
 *
 * diskpart only makes the file. Whatever it did to "the disk" after `attach vdisk` acted on the disk it had in focus,
 * and a disk another program attached at that moment could take the focus: diskpart then converted, partitioned and
 * formatted that disk instead. So the staged image is attached with `Mount-DiskImage`, and its disk is the one Windows
 * shows for that file. It is set up only when the file behind that disk's location is the staged file itself (same
 * volume and file ID as the handle the script holds on it) and the disk holds nothing yet; every step then acts on that
 * checked disk object, never on a disk picked by number or by focus. A disk that can't be told, or isn't the staged
 * file's own empty disk, stops the script before anything is written.
 *
 * diskpart runs from the system folder, reading its commands from a file the script creates new beside the image and
 * keeps open so nobody can change it. It runs again, after {@link WINDOWS_DISKPART_GAP_SECONDS} seconds, only when it
 * couldn't start because another program changed the machine's disks meanwhile ({@link WINDOWS_DISKPART_DISKS_CHANGED});
 * it did nothing then, so nothing is cleaned up between the runs. Any other failure stops the script with diskpart's
 * exit code and its last two lines of output, which say what went wrong after its version banner.
 *
 * The script detaches the staged image itself only after setting it up. When it stops part way, or is stopped, the
 * caller detaches what it attached ({@link windowsSettleNewImageScript}).
 */
export function windowsCreateImageScript(imagePath: string, sizeBytes: number, stagedPath: string): string {
	const maxMiB = Math.max(16, Math.ceil(sizeBytes / (1024 * 1024)));
	return [
		"$ErrorActionPreference = 'Stop'",
		WINDOWS_ADMINISTRATOR_GUARD,
		`$img = ${powershellLiteral(imagePath)}`,
		`$new = ${powershellLiteral(stagedPath)}`,
		"$diskpart = (Join-Path ([Environment]::SystemDirectory) 'diskpart.exe')",
		WINDOWS_ATTACHED_FUNCTION,
		`Add-Type -TypeDefinition ${powershellLiteral(WINDOWS_FILE_IDENTITY_SOURCE)}`,
		`if (Test-Path -LiteralPath $new) { [Console]::Error.WriteLine('A file is already at the new image path ' + $new + '; nothing was created'); exit ${WINDOWS_CREATE_STAGED_TAKEN} }`,
		"$dpFile = $new + '.diskpart'",
		"$dpStream = [System.IO.File]::Open($dpFile, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)",
		"try {",
		`  $dpBytes = [System.Text.Encoding]::ASCII.GetBytes('create vdisk file="' + $new + '" maximum=${maxMiB} type=expandable' + [char]13 + [char]10)`,
		"  $dpStream.Write($dpBytes, 0, $dpBytes.Length); $dpStream.Flush()",
		"  for ($dpTry = 1; ; $dpTry++) {",
		"    $dpOut = (& $diskpart /s $dpFile 2>&1 | Out-String); $dpExit = $LASTEXITCODE",
		"    if ($dpExit -eq 0) { break }",
		`    $dpSays = @($dpOut -split "\\r?\\n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })`,
		`    $disksChanged = ${WINDOWS_DISKPART_DISKS_CHANGED.map(({ exit, says }) => `($dpExit -eq ${exit}${says.map((line) => ` -and ($dpSays -match ${powershellLiteral(line)})`).join("")})`).join(" -or ")}`,
		`    if (-not $disksChanged -or $dpTry -ge ${WINDOWS_DISKPART_TRIES}) { throw ("diskpart failed (exit " + $dpExit + "): " + ((@($dpSays) | Select-Object -Last 2) -join ' ')) }`,
		`    Start-Sleep -Seconds ${WINDOWS_DISKPART_GAP_SECONDS}`,
		"  }",
		"} finally { $dpStream.Dispose(); Remove-Item -LiteralPath $dpFile -Force -ErrorAction SilentlyContinue }",
		"$own = [AtomicFileIdentity]::Open($new)",
		"try {",
		"  $ownId = [AtomicFileIdentity]::Of($own)",
		"  Mount-DiskImage -ImagePath $new -NoDriveLetter | Out-Null",
		"  $disks = @(Get-DiskImage -ImagePath $new | Get-Disk)",
		"  $shownId = ''",
		"  if ($disks.Count -eq 1 -and $disks[0].Location) { try { $shown = [AtomicFileIdentity]::Open([string]$disks[0].Location); try { $shownId = [AtomicFileIdentity]::Of($shown) } finally { $shown.Dispose() } } catch { $shownId = '' } }",
		"  if ($disks.Count -ne 1 -or $shownId -ne $ownId) { throw ('Windows shows ' + $(if ($disks.Count -eq 0) { 'no disk' } elseif ($disks.Count -gt 1) { [string]$disks.Count + ' disks' } else { 'the disk of ' + $(if ($disks[0].Location) { [string]$disks[0].Location } else { 'another device' }) }) + ' for the new image ' + $new + ', not its own disk; nothing was written to any disk') }",
		"  $disk = $disks[0]",
		"  if ([string]$disk.PartitionStyle -ne 'RAW') { throw ('The disk Windows shows for the new image ' + $new + ' is not empty (' + $disk.PartitionStyle + '); nothing was written to any disk') }",
		"  if ($disk.IsOffline) { $disk | Set-Disk -IsOffline $false }",
		"  $disk | Initialize-Disk -PartitionStyle GPT",
		"  $part = $disk | New-Partition -UseMaximumSize",
		"  $part | Format-Volume -FileSystem NTFS -NewFileSystemLabel AtomicWorktree -Confirm:$false | Out-Null",
		"  Dismount-DiskImage -ImagePath $new | Out-Null",
		"  if ((AtomicAttached $new) -ne $false) { throw ('The new image is still attached after Dismount-DiskImage: ' + $new) }",
		"} finally { $own.Dispose() }",
		// An image already at the path asked for is detached, so the caller can rename the new one over it: only when
		// Windows confirms it is detached, never when it can't say.
		"if (Test-Path -LiteralPath $img) { try { $oldAttached = AtomicAttached $img; if ($oldAttached -ne $false) { Dismount-DiskImage -ImagePath $img -ErrorAction Stop | Out-Null; $oldAttached = AtomicAttached $img } } catch { throw ('Windows cannot tell whether the image to replace is detached: ' + $img + ' (' + $_.Exception.Message + '); nothing was replaced') }; if ($oldAttached -ne $false) { throw ('The image to replace is still attached: ' + $img + '; nothing was replaced') } }",
	].join("; ");
}

/**
 * PowerShell that settles the staged image of a creation that stopped part way: it detaches the image at `stagedPath`
 * when Windows shows it attached, and prints the state it is left in: `GONE` (no file there), `DETACHED`, `ATTACHED`
 * (still attached after the detach), or `UNKNOWN` (Windows can't say). The staged name is new for each creation, so an
 * attach of it is that creation's own.
 */
export function windowsSettleNewImageScript(stagedPath: string): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		`$new = ${powershellLiteral(stagedPath)}`,
		"if (-not (Test-Path -LiteralPath $new)) { 'GONE'; exit 0 }",
		WINDOWS_ATTACHED_FUNCTION,
		"try { $attached = AtomicAttached $new } catch { 'UNKNOWN'; exit 0 }",
		"if ($attached) { try { Dismount-DiskImage -ImagePath $new | Out-Null } catch { }; try { $attached = AtomicAttached $new } catch { 'UNKNOWN'; exit 0 } }",
		"if ($attached) { 'ATTACHED' } else { 'DETACHED' }",
	].join("; ");
}

/** What a Windows image creation that stopped part way left attached, or may have: the staged image, kept as it is. */
export class NewImageLeftAttached extends Error {
	readonly imagePath: string;
	constructor(imagePath: string) {
		super(`The new image "${imagePath}" may still be attached`);
		this.name = "NewImageLeftAttached";
		this.imagePath = imagePath;
	}
}

/** C# for the Windows detach check: an exclusive volume lock, and the programs Restart Manager finds using files. */
export const WINDOWS_VOLUME_HELPER_SOURCE =
	'using System; using System.Collections.Generic; using System.ComponentModel; using System.IO; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles; public static class AtomicWorktreeVolume { [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template); [DllImport("kernel32.dll", SetLastError = true)] static extern bool DeviceIoControl(SafeFileHandle handle, uint code, IntPtr inBuffer, uint inSize, IntPtr outBuffer, uint outSize, out uint returned, IntPtr overlapped); public static SafeFileHandle LockOnly(string volume) { SafeFileHandle handle = CreateFileW(volume, 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero); if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error()); uint returned; if (!DeviceIoControl(handle, 0x00090018, IntPtr.Zero, 0, IntPtr.Zero, 0, out returned, IntPtr.Zero)) { handle.Dispose(); return null; } return handle; } public static void DismountLocked(SafeFileHandle handle) { uint returned; if (!DeviceIoControl(handle, 0x00090020, IntPtr.Zero, 0, IntPtr.Zero, 0, out returned, IntPtr.Zero)) { throw new Win32Exception(Marshal.GetLastWin32Error()); } } public static SafeFileHandle LockAndDismount(string volume) { SafeFileHandle handle = LockOnly(volume); if (handle == null) return null; try { DismountLocked(handle); return handle; } catch { handle.Dispose(); throw; } } [StructLayout(LayoutKind.Sequential)] struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; } [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct RM_PROCESS_INFO { public RM_UNIQUE_PROCESS Process; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName; public int ApplicationType; public uint AppStatus; public uint TSSessionId; [MarshalAs(UnmanagedType.Bool)] public bool bRestartable; } [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint session, int flags, string key); [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint session); [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint session, uint fileCount, string[] files, uint appCount, RM_UNIQUE_PROCESS[] apps, uint serviceCount, string[] services); [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint session, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons); public static string[] RecentFiles(string root, int limit) { var files = new List<FileInfo>(); var folders = new Queue<DirectoryInfo>(); folders.Enqueue(new DirectoryInfo(root)); int visited = 0; while (folders.Count > 0 && visited < 50000) { DirectoryInfo folder = folders.Dequeue(); FileSystemInfo[] entries; try { entries = folder.GetFileSystemInfos(); } catch (Exception) { continue; } foreach (FileSystemInfo entry in entries) { visited++; if ((entry.Attributes & FileAttributes.ReparsePoint) != 0) continue; DirectoryInfo sub = entry as DirectoryInfo; if (sub != null) { if (sub.Name != ".git" && sub.Name != "node_modules" && sub.Name != "System Volume Information" && sub.Name != "$RECYCLE.BIN") folders.Enqueue(sub); } else files.Add((FileInfo)entry); } } files.Sort((a, b) => b.LastWriteTimeUtc.CompareTo(a.LastWriteTimeUtc)); var names = new List<string>(); for (int i = 0; i < files.Count && i < limit; i++) names.Add(files[i].FullName); return names.ToArray(); } public static string[] Holders(string[] files) { var found = new List<string>(); uint session; if (files.Length == 0 || RmStartSession(out session, 0, Guid.NewGuid().ToString()) != 0) return found.ToArray(); try { if (RmRegisterResources(session, (uint)files.Length, files, 0, null, 0, null) != 0) return found.ToArray(); uint needed = 0, count = 0, reasons = 0; if (RmGetList(session, out needed, ref count, null, ref reasons) == 234 && needed > 0) { var info = new RM_PROCESS_INFO[needed]; count = needed; if (RmGetList(session, out needed, ref count, info, ref reasons) == 0) for (int i = 0; i < count; i++) found.Add(info[i].Process.dwProcessId + "\\t" + info[i].strAppName + "\\t" + ((((long)(uint)info[i].Process.ProcessStartTime.dwHighDateTime) << 32) | (long)(uint)info[i].Process.ProcessStartTime.dwLowDateTime)); } } finally { RmEndSession(session); } return found.ToArray(); } }';

/** Exit code of the Windows unmount script when another program opened the image file while it was being detached. */
const WINDOWS_UNMOUNT_IMAGE_IN_USE = 9;

/**
 * PowerShell that detaches a VHDX and removes its mount folder. An image that doesn't exist yet or isn't attached
 * is already detached. The volume is first locked exclusively (the check Windows' own safe removal uses); when a
 * program still uses it, the script prints `HOLDER<tab><pid><tab><name>` lines for the programs it can find and,
 * unless `force` is set, exits with code 3, detaching nothing. With `force` it detaches anyway. A dismount that
 * fails, or leaves the image attached, is an error.
 */
export function windowsUnmountImageScript(
	imagePath: string,
	mountPoint: string,
	options: { readonly force?: boolean } = {},
): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		`$img = ${powershellLiteral(imagePath)}`,
		`$mp = ${powershellLiteral(mountPoint.endsWith("\\") ? mountPoint : `${mountPoint}\\`)}`,
		// Another program opening the image file while Windows detaches it makes Get-DiskImage or Dismount-DiskImage
		// fail with a sharing violation (HRESULT 0x80070020, whatever the display language): say so, with who holds it.
		`trap { if ([string]$_.FullyQualifiedErrorId -like 'HRESULT 0x80070020,*') { 'IMAGE_IN_USE'; try { [AtomicWorktreeVolume]::Holders(@($img)) | ForEach-Object { 'HOLDER' + [char]9 + $_ } } catch { }; exit ${WINDOWS_UNMOUNT_IMAGE_IN_USE} }; break }`,
		"if (-not (Test-Path -LiteralPath $img)) { exit 0 }",
		"$di = Get-DiskImage -ImagePath $img",
		"if (-not $di.Attached) { exit 0 }",
		"$disk = $di | Get-Disk -ErrorAction SilentlyContinue",
		"$parts = @(if ($disk) { Get-Partition -DiskNumber $disk.Number -ErrorAction SilentlyContinue })",
		"$locks = @()",
		`$force = ${options.force ? "$true" : "$false"}`,
		`Add-Type -TypeDefinition ${powershellLiteral(WINDOWS_VOLUME_HELPER_SOURCE)}`,
		"foreach ($volume in @($parts | ForEach-Object { (Get-Volume -Partition $_ -ErrorAction SilentlyContinue).Path } | Where-Object { $_ })) { $lock = $null; for ($try = 0; $try -lt $(if ($force) { 1 } else { 3 }) -and -not $lock; $try++) { if ($try -gt 0) { Start-Sleep -Milliseconds 500 }; $lock = [AtomicWorktreeVolume]::LockAndDismount($volume.TrimEnd('\\')) }; if ($lock) { $locks += $lock; continue }; $found = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($mp, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { [string]$_.ProcessId + [char]9 + $_.Name }); $found += @([AtomicWorktreeVolume]::Holders([AtomicWorktreeVolume]::RecentFiles($mp.TrimEnd('\\'), 1000))); $found | Select-Object -Unique | ForEach-Object { 'HOLDER' + [char]9 + $_ }; if (-not $force) { foreach ($l in $locks) { $l.Dispose() }; exit 3 } }",
		"foreach ($pt in $parts) { if ($pt.AccessPaths -and ($pt.AccessPaths | Where-Object { $_.TrimEnd('\\') -ieq $mp.TrimEnd('\\') })) { Remove-PartitionAccessPath -InputObject $pt -AccessPath $mp -ErrorAction SilentlyContinue } }",
		"try { Dismount-DiskImage -ImagePath $img | Out-Null } finally { foreach ($l in $locks) { $l.Dispose() } }",
		"if ((Get-DiskImage -ImagePath $img).Attached) { throw ('The image is still attached after Dismount-DiskImage: ' + $img) }",
	].join("; ");
}

/** C# for Windows folder mount points: the volume a folder shows, its reparse target, and removing one. */
export const WINDOWS_MOUNT_POINT_HELPER_SOURCE =
	'using System; using System.Runtime.InteropServices; using System.Text; using Microsoft.Win32.SafeHandles; public static class AtomicMountPoint { [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool GetVolumeNameForVolumeMountPointW(string mountPoint, StringBuilder name, uint size); [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool DeleteVolumeMountPointW(string mountPoint); [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template); [DllImport("kernel32.dll", SetLastError = true)] static extern bool DeviceIoControl(SafeFileHandle handle, uint code, IntPtr inBuffer, uint inSize, byte[] outBuffer, uint outSize, out uint returned, IntPtr overlapped); public static string VolumeAt(string folder) { var name = new StringBuilder(64); return GetVolumeNameForVolumeMountPointW(folder, name, 64) ? name.ToString() : null; } public static bool Remove(string folder) { return DeleteVolumeMountPointW(folder); } public static string ReparseTarget(string folder) { using (SafeFileHandle handle = CreateFileW(folder.TrimEnd(new char[] { (char)92 }), 0x80, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) { if (handle.IsInvalid) return null; var buffer = new byte[16384]; uint returned; if (!DeviceIoControl(handle, 0x000900A8, IntPtr.Zero, 0, buffer, (uint)buffer.Length, out returned, IntPtr.Zero)) return null; uint tag = BitConverter.ToUInt32(buffer, 0); if (tag != 0xA0000003) return "tag 0x" + tag.ToString("x8"); int offset = BitConverter.ToUInt16(buffer, 8); int length = BitConverter.ToUInt16(buffer, 10); return Encoding.Unicode.GetString(buffer, 16 + offset, length); } } }';

/** Exit codes of the Windows mount scripts when the folder or another disk would show the wrong volume. */
const WINDOWS_MOUNT_CLASH = 5;
const WINDOWS_MOUNT_IDENTITY = 6;
const WINDOWS_MOUNT_FOREIGN = 7;
const WINDOWS_MOUNT_NOT_MOUNT_POINT = 8;

function windowsFolder(mountPoint: string): string {
	return mountPoint.endsWith("\\") ? mountPoint : `${mountPoint}\\`;
}

/**
 * PowerShell that makes a folder usable as a mount point: a volume mount point whose volume is gone (left by a crash
 * or power cut) is removed, and the folder is created. A link that isn't a volume mount point is refused (exit 8).
 */
export function windowsPrepareMountPointScript(mountPoint: string): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		`$mp = ${powershellLiteral(windowsFolder(mountPoint))}`,
		`Add-Type -TypeDefinition ${powershellLiteral(WINDOWS_MOUNT_POINT_HELPER_SOURCE)}`,
		"$attributes = $null",
		"try { $attributes = [System.IO.File]::GetAttributes($mp.TrimEnd('\\')) } catch { }",
		"if ($attributes -ne $null -and ($attributes -band [System.IO.FileAttributes]::ReparsePoint)) { $target = [AtomicMountPoint]::ReparseTarget($mp); if (-not ($target -like '\\??\\Volume{*')) { Write-Output ('LINK' + [char]9 + $target); exit 8 }; if (-not [AtomicMountPoint]::VolumeAt($mp)) { if (-not [AtomicMountPoint]::Remove($mp)) { throw ('Could not remove the mount point of a missing volume at ' + $mp) }; Write-Output ('REMOVED' + [char]9 + $target) } }",
		"if (-not (Test-Path -LiteralPath $mp -PathType Container)) { New-Item -ItemType Directory -Path $mp -Force | Out-Null }",
	].join("; ");
}

/** The identity read from a VHDX file before it is attached: its GPT disk GUID and each partition's unique GUID. */
export interface WindowsExpectedIdentity {
	readonly diskGuid: string;
	readonly partitionGuids: readonly string[];
}

/**
 * PowerShell that attaches a VHDX at a mount folder so that the folder shows exactly this image's volume.
 * - Refuses (exit 5) when another attached disk carries this image's disk or partition identity: Windows would
 *   show one image's volume in the other's folders.
 * - Before attaching, it gives the image file an explicit access list (SYSTEM and Administrators full control, the
 *   user running Atomic Modify): Windows gives the attached disk the image file's security, so a folder default such
 *   as Users read-only would make the worktree read-only.
 * - After attaching, refuses (exit 6) when the data partition isn't the one the file holds; when the folder shows
 *   another volume that is also mounted elsewhere, takes the folder back from it, and otherwise refuses (exit 7); and
 *   checks the folder now shows this volume (exit 7). Any other folder Windows mounted this volume at is left intact for
 *   the caller's ownership check. Any refusal or error after attaching removes the folder path it added and detaches
 *   what it attached.
 */
export function windowsMountImageScript(
	imagePath: string,
	mountPoint: string,
	expected?: WindowsExpectedIdentity,
): string {
	const guids = (expected?.partitionGuids ?? []).map((g) => powershellLiteral(`{${g}}`)).join(", ");
	const attachAndCheck = [
		"if (-not $attachedHere) { Mount-DiskImage -ImagePath $img -NoDriveLetter | Out-Null; $attachedNow = $true }",
		"$disk = Get-DiskImage -ImagePath $img | Get-Disk",
		"if ($disk.IsOffline) { Set-Disk -Number $disk.Number -IsOffline $false }",
		"$part = Get-Partition -DiskNumber $disk.Number | Where-Object { $_.Type -eq 'Basic' } | Select-Object -Last 1",
		"if (-not $part) { $part = Get-Partition -DiskNumber $disk.Number | Where-Object { $_.Type -ne 'Reserved' -and $_.Size -gt 0 } | Select-Object -First 1 }",
		"if (-not $part) { throw 'No data partition found in VHDX' }",
		"if ($wantParts.Count -gt 0 -and -not ($wantParts -icontains $part.Guid)) { Write-Output ('IDENTITY' + [char]9 + $part.Guid); exit 6 }",
		"$twin = Get-Partition | Where-Object { $_.Guid -and $_.Guid -ieq $part.Guid -and $_.DiskNumber -ne $disk.Number } | Select-Object -First 1",
		"if ($twin) { Write-Output ('CLASH' + [char]9 + (Get-Disk -Number $twin.DiskNumber).Location); exit 5 }",
		"$ourVolume = @($part.AccessPaths | Where-Object { $_ -like '\\\\?\\Volume{*' }) | Select-Object -First 1",
		"if (-not $ourVolume) { throw ('Windows gave the worktree volume no volume name: ' + $img) }",
		"$shown = [AtomicMountPoint]::VolumeAt($mp)",
		"if ($shown -and $shown -ine $ourVolume) { $other = Get-Partition | Where-Object { $_.AccessPaths -icontains $shown } | Select-Object -First 1; $elsewhere = @(if ($other) { $other.AccessPaths | Where-Object { $_ -notlike '\\\\?\\Volume{*' -and $_.TrimEnd('\\') -ine $mp.TrimEnd('\\') } }); if ($other -and $elsewhere.Count -gt 0) { Remove-PartitionAccessPath -InputObject $other -AccessPath $mp } else { $what = if ($other) { (Get-Disk -Number $other.DiskNumber).Location } else { $shown }; Write-Output ('FOREIGN' + [char]9 + $what); exit 7 } }",
		"$existing = @((Get-Partition -DiskNumber $disk.Number -PartitionNumber $part.PartitionNumber).AccessPaths | Where-Object { $_ -and $_.TrimEnd('\\') -ieq $mp.TrimEnd('\\') })",
		"if ($existing.Count -eq 0) { Add-PartitionAccessPath -InputObject $part -AccessPath $mp; $addedPath = $true }",
		"$now = [AtomicMountPoint]::VolumeAt($mp)",
		"if ($now -ine $ourVolume) { Write-Output ('FOREIGN' + [char]9 + $now); exit 7 }",
		"$ok = $true",
		"Write-Output ('MOUNTED' + [char]9 + $(if ($attachedNow) { '1' } else { '0' }) + [char]9 + $(if ($addedPath) { '1' } else { '0' }) + [char]9 + [string]$disk.Number + [char]9 + [string]$disk.Guid + [char]9 + [string]$part.Guid + [char]9 + [string]$ourVolume)",
	];
	return [
		"$ErrorActionPreference = 'Stop'",
		WINDOWS_ADMINISTRATOR_GUARD,
		`$img = ${powershellLiteral(imagePath)}`,
		`$mp = ${powershellLiteral(windowsFolder(mountPoint))}`,
		`$wantDisk = ${powershellLiteral(expected ? `{${expected.diskGuid}}` : "")}`,
		`$wantParts = @(${guids})`,
		`Add-Type -TypeDefinition ${powershellLiteral(WINDOWS_MOUNT_POINT_HELPER_SOURCE)}`,
		"$ok = $false; $attachedNow = $false; $addedPath = $false; $part = $null",
		"$preRecs = @(Get-DiskImage -ImagePath $img)",
		"if ($preRecs.Count -ne 1 -or $null -eq $preRecs[0] -or -not ($preRecs[0].Attached -is [bool])) { throw ('Could not determine boolean attach state for: ' + $img) }",
		"$attachedHere = $preRecs[0].Attached",
		"if (-not $attachedHere) { $clash = $null; if ($wantDisk) { $clash = Get-Disk | Where-Object { $_.Guid -and $_.Guid -ieq $wantDisk } | Select-Object -First 1 }; if (-not $clash -and $wantParts.Count -gt 0) { $p = Get-Partition | Where-Object { $_.Guid -and ($wantParts -icontains $_.Guid) } | Select-Object -First 1; if ($p) { $clash = Get-Disk -Number $p.DiskNumber } }; if ($clash) { Write-Output ('CLASH' + [char]9 + $clash.Location); exit 5 } }",
		"if (-not $attachedHere) { $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $acl = (& icacls.exe $img /inheritance:r /grant:r '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' ('*' + $sid + ':(M)') 2>&1 | Out-String); if ($LASTEXITCODE -ne 0) { throw ('icacls could not set the access list of ' + $img + ': ' + $acl.Trim()) } }",
		`try { ${attachAndCheck.join("; ")} } finally { if (-not $ok) { if ($addedPath -and $part) { try { Remove-PartitionAccessPath -InputObject $part -AccessPath $mp -ErrorAction SilentlyContinue } catch { } }; if ($attachedNow) { try { Dismount-DiskImage -ImagePath $img -ErrorAction SilentlyContinue | Out-Null } catch { } } } }`,
	].join("; ");
}

/**
 * PowerShell for one read-only check of the VHDX named by `ATOMIC_CHECK_IMAGE` in its environment, as one session that
 * `WindowsReadOnlyCheckSession` drives through its input and output lines. It loads the Storage module and prints
 * `ATOMIC_CHECK_READY`; reads the folder to show the image at, as Base64 of its UTF-8 bytes (an empty input, or the end
 * of its input, ends it with nothing attached); attaches the image read-only (`Mount-DiskImage -Access ReadOnly`, no
 * drive letter) and shows its data partition at that folder. It never asks Windows to change the disk: an image already
 * attached, or a disk that comes up offline (as one whose identity clashes with an attached disk does), is refused.
 * It goes on only from an attachment state Windows reports explicitly (`Attached` true or false). It prints the
 * attach's outcome: `ATOMIC_CHECK_ATTACHED`; `ATOMIC_CHECK_ATTACHED_ELSEWHERE` when the image was attached before it
 * (left as it is); after a later failure `ATOMIC_CHECK_NOT_ATTACHED` only when `Mount-DiskImage` returned (so this
 * check owns the attachment) and Windows then reports the image detached. A query that fails or reports nothing, or a
 * `Mount-DiskImage` that failed itself (it may still have attached the image, and nothing shows whose that attachment
 * is), ends it with no outcome. Once attached, it waits for the next input line, or the end of its input when Atomic
 * stopped, removes the folder's access path, detaches the image, and prints what Windows then reports:
 * `ATOMIC_CHECK_DETACHED`, `ATOMIC_CHECK_LEFT_ATTACHED`, or `ATOMIC_CHECK_DETACH_UNKNOWN` when it reports no state.
 */
export function windowsReadOnlyCheckSessionScript(): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		"$img = $env:ATOMIC_CHECK_IMAGE",
		"function Say([string]$line) { [Console]::Out.WriteLine($line); [Console]::Out.Flush() }",
		"function Get-AttachedState { try { $s = Get-DiskImage -ImagePath $img } catch { return 'unknown' }; if ($null -eq $s -or $s.Attached -isnot [bool]) { return 'unknown' }; if ($s.Attached) { return 'attached' }; return 'detached' }",
		"Import-Module Storage",
		"Say 'ATOMIC_CHECK_READY'",
		"$line = [Console]::In.ReadLine()",
		"if (-not $line) { exit 0 }",
		"$folder = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))",
		"$mp = if ($folder.EndsWith([string][char]92)) { $folder } else { $folder + [char]92 }",
		"$phase = 'query'",
		"try { $before = Get-AttachedState; if ($before -eq 'unknown') { throw ('Windows reported no attachment state for ' + $img) }; if ($before -eq 'attached') { $phase = 'elsewhere'; throw ('The image is attached already: ' + $img) }; $phase = 'mounting'; Mount-DiskImage -ImagePath $img -Access ReadOnly -NoDriveLetter | Out-Null; $phase = 'mine'; $disk = Get-DiskImage -ImagePath $img | Get-Disk; if ($disk.IsOffline) { throw ('Windows attached the image offline: ' + $img) }; $part = Get-Partition -DiskNumber $disk.Number | Where-Object { $_.Type -eq 'Basic' } | Select-Object -Last 1; if (-not $part) { $part = Get-Partition -DiskNumber $disk.Number | Where-Object { $_.Type -ne 'Reserved' -and $_.Size -gt 0 } | Select-Object -First 1 }; if (-not $part) { throw 'No data partition found in VHDX' }; Add-PartitionAccessPath -InputObject $part -AccessPath $mp } catch { [Console]::Error.WriteLine($_.Exception.Message); if ($phase -eq 'elsewhere') { Say 'ATOMIC_CHECK_ATTACHED_ELSEWHERE' } elseif ($phase -eq 'mine') { try { Dismount-DiskImage -ImagePath $img | Out-Null } catch { [Console]::Error.WriteLine($_.Exception.Message) }; if ((Get-AttachedState) -eq 'detached') { Say 'ATOMIC_CHECK_NOT_ATTACHED' } }; exit 1 }",
		"Say 'ATOMIC_CHECK_ATTACHED'",
		"$null = [Console]::In.ReadLine()",
		"try { $disk = Get-DiskImage -ImagePath $img | Get-Disk; foreach ($p in @(Get-Partition -DiskNumber $disk.Number)) { if (@($p.AccessPaths) -icontains $mp) { Remove-PartitionAccessPath -InputObject $p -AccessPath $mp } } } catch { [Console]::Error.WriteLine($_.Exception.Message) }",
		"try { Dismount-DiskImage -ImagePath $img | Out-Null } catch { [Console]::Error.WriteLine($_.Exception.Message) }",
		"$after = Get-AttachedState",
		"if ($after -eq 'detached') { Say 'ATOMIC_CHECK_DETACHED' } elseif ($after -eq 'attached') { Say 'ATOMIC_CHECK_LEFT_ATTACHED'; exit 1 } else { Say 'ATOMIC_CHECK_DETACH_UNKNOWN'; exit 1 }",
	].join("; ");
}

const WINDOWS_CHECK_SESSION_FLAGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"];

/**
 * One read-only check of a Windows worktree image, run by one PowerShell session (see
 * `windowsReadOnlyCheckSessionScript`). Starting it early lets PowerShell and its Storage module load while the release
 * still detaches the worktree; the attach, the walk and the detach then take a fraction of a second. If Atomic stops
 * while the image is attached, the session's input ends and it detaches the image by itself.
 */
export class WindowsReadOnlyCheckSession {
	private readonly lines: string[] = [];
	private readonly waiters = new Set<() => void>();
	private ended = false;
	private stderr = "";
	private stdinEnded = false;
	/** Whether the folder to attach at was sent: only then can the session have attached anything. */
	private attachSent = false;
	private readonly child: ReturnType<typeof spawn> | undefined;

	/** A session for `child`; without one, a session that has ended, with `unavailable` as its error output. */
	private constructor(child: ReturnType<typeof spawn> | undefined, unavailable = "") {
		this.child = child;
		if (child === undefined) {
			this.ended = true;
			this.stdinEnded = true;
			this.stderr = unavailable;
			return;
		}
		let pending = "";
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			pending += chunk;
			const parts = pending.split(/\r?\n/u);
			pending = parts.pop() ?? "";
			for (const line of parts) this.lines.push(line.trim());
			this.wake();
		});
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			this.stderr += chunk;
		});
		child.stdin?.on("error", () => {});
		const end = () => {
			this.ended = true;
			this.wake();
		};
		child.once("error", end);
		child.once("close", end);
	}

	/**
	 * Starts the session for the image at `imagePath`; it waits, without attaching anything, until `attach`. On Windows
	 * it runs Windows' own `cmd.exe` and PowerShell by their paths in Windows' folder (`windowsSystem32`), never a
	 * program of that name on PATH or in the current folder; where that folder isn't known, the session ends at once
	 * and the check doesn't run.
	 */
	static async start(imagePath: string): Promise<WindowsReadOnlyCheckSession> {
		const options = {
			env: { ...createChildProcessEnvironment(), ATOMIC_CHECK_IMAGE: imagePath },
			stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
			windowsHide: true,
		};
		const script = windowsReadOnlyCheckSessionScript();
		if (process.platform !== "win32") {
			// Elsewhere only a stand-in runs the session, found as any other program is (see `findProgram`).
			const program = await findProgram("powershell.exe", options.env);
			return program === undefined
				? new WindowsReadOnlyCheckSession(undefined, "powershell.exe isn't installed.")
				: new WindowsReadOnlyCheckSession(
						spawn(program, [...WINDOWS_CHECK_SESSION_FLAGS, "-Command", script], options),
					);
		}
		// The session must outlive Atomic long enough to read the end of its input and detach the image. Node and Bun
		// put each process they start in a job object that ends it when Atomic ends, but not the processes that one
		// starts: so `cmd.exe` starts the session. A session started detached instead gets no console, and
		// `powershell.exe` then exits without running its script.
		const system32 = windowsSystem32();
		const powershell = windowsPowerShell();
		if (system32 === undefined || powershell === undefined) {
			return new WindowsReadOnlyCheckSession(
				undefined,
				"Windows' own folder isn't known: SystemRoot isn't a full path on a drive.",
			);
		}
		// cmd reads the line inside quotes as it is: the script has no double quote or percent sign, and the image
		// path reaches it through the environment.
		const line = `"${powershell}" ${WINDOWS_CHECK_SESSION_FLAGS.join(" ")} -Command "${script}"`;
		return new WindowsReadOnlyCheckSession(
			spawn(join(system32, "cmd.exe"), ["/d", "/v:off", "/s", "/c", `"${line}"`], {
				...options,
				cwd: system32,
				windowsVerbatimArguments: true,
			}),
		);
	}

	/** What the session wrote to its error output. */
	get errorText(): string {
		return this.stderr.trim();
	}

	private wake(): void {
		for (const waiter of this.waiters) waiter();
		this.waiters.clear();
	}

	/** The next line among `markers`, skipping others; `undefined` when the session ended first. */
	private async next(markers: readonly string[]): Promise<string | undefined> {
		for (;;) {
			const index = this.lines.findIndex((line) => markers.includes(line));
			if (index >= 0) return this.lines.splice(0, index + 1).at(-1);
			if (this.ended) return undefined;
			await new Promise<void>((resolve) => this.waiters.add(resolve));
		}
	}

	private send(line: string): void {
		if (this.stdinEnded || this.ended) return;
		this.child?.stdin?.write(`${line}\n`);
	}

	/**
	 * Attaches the image read-only at `folder`; resolves with the session's outcome line, `undefined` if it gave none
	 * once it had the folder. A session that ends before it is ready to read the folder, or that never started (see
	 * `start`), never had a folder to attach the image at: that is `ATOMIC_CHECK_NOT_ATTACHED`.
	 */
	async attach(folder: string): Promise<string | undefined> {
		if ((await this.next(["ATOMIC_CHECK_READY"])) === undefined) return "ATOMIC_CHECK_NOT_ATTACHED";
		// As Base64 of its UTF-8 bytes: PowerShell reads its input in the console's code page, which may not be UTF-8.
		if (!this.stdinEnded && !this.ended) this.attachSent = true;
		this.send(Buffer.from(folder, "utf8").toString("base64"));
		return await this.next(["ATOMIC_CHECK_ATTACHED", "ATOMIC_CHECK_ATTACHED_ELSEWHERE", "ATOMIC_CHECK_NOT_ATTACHED"]);
	}

	/**
	 * Detaches what `attach` attached; resolves with what Windows then reported (`ATOMIC_CHECK_DETACHED`,
	 * `ATOMIC_CHECK_LEFT_ATTACHED` or `ATOMIC_CHECK_DETACH_UNKNOWN`), `undefined` if the session ended without saying.
	 */
	async detach(): Promise<string | undefined> {
		this.send("detach");
		return await this.next(["ATOMIC_CHECK_DETACHED", "ATOMIC_CHECK_LEFT_ATTACHED", "ATOMIC_CHECK_DETACH_UNKNOWN"]);
	}

	/**
	 * Ends the session's input: before `attach` it ends with nothing attached, after it, it detaches by itself. A session
	 * that was never sent a folder can't have attached anything, so Atomic stops waiting for it: it may still be loading
	 * PowerShell, and Atomic would otherwise stay alive until it has, to read output nobody needs.
	 */
	close(): void {
		if (this.stdinEnded) return;
		this.stdinEnded = true;
		this.child?.stdin?.end();
		if (!this.attachSent) {
			// Its output is still read, so it ends as it would have, but no longer holds Atomic open.
			for (const stream of [this.child?.stdout, this.child?.stderr])
				(stream as { unref?: () => void } | null)?.unref?.();
			this.child?.unref();
		}
	}
}

/**
 * PowerShell that reclaims a check folder a killed process left. It prints `BARE` when the folder shows no volume
 * (neither the volume the folder itself names nor any partition's access path, and it isn't a mount point), or once it
 * detached `imagePath` from there and confirmed both are gone; `OTHER` when the volume there isn't `imagePath`'s disk;
 * `UNKNOWN` when the folder and the partitions disagree; `LEFT` when `imagePath` is still attached after the detach.
 * Only `BARE` lets the folder be removed.
 */
export function windowsReclaimReadOnlyCheckScript(imagePath: string, folder: string): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		`$img = ${powershellLiteral(imagePath)}`,
		`$mp = ${powershellLiteral(windowsFolder(folder))}`,
		`Add-Type -TypeDefinition ${powershellLiteral(WINDOWS_MOUNT_POINT_HELPER_SOURCE)}`,
		"$shown = [AtomicMountPoint]::VolumeAt($mp)",
		"$at = @(Get-Partition | Where-Object { @($_.AccessPaths) -icontains $mp })",
		"$linked = [bool]((Get-Item -LiteralPath $mp -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)",
		"if (-not $shown -and $at.Count -eq 0 -and -not $linked) { Write-Output 'BARE'; exit 0 }",
		"if (-not $shown -or $at.Count -eq 0) { Write-Output 'UNKNOWN'; exit 0 }",
		"$part = Get-Partition | Where-Object { @($_.AccessPaths) -icontains $shown } | Select-Object -First 1",
		"$location = if ($part) { (Get-Disk -Number $part.DiskNumber).Location } else { '' }",
		"if (-not $location -or [System.IO.Path]::GetFullPath($location) -ine [System.IO.Path]::GetFullPath($img) -or @($at | Where-Object { $_.DiskNumber -ne $part.DiskNumber }).Count -gt 0) { Write-Output 'OTHER'; exit 0 }",
		"foreach ($p in $at) { Remove-PartitionAccessPath -InputObject $p -AccessPath $mp }",
		"Dismount-DiskImage -ImagePath $img | Out-Null",
		"$after = Get-DiskImage -ImagePath $img",
		"if ($null -eq $after -or $after.Attached -isnot [bool] -or $after.Attached -or [AtomicMountPoint]::VolumeAt($mp)) { Write-Output 'LEFT'; exit 0 }",
		"Write-Output 'BARE'",
	].join("; ");
}

/** Whether this machine can attach a detached worktree image of `format` read-only (see `attachImageReadOnly`). */
export function attachesReadOnly(format: WorktreeImageFormat): boolean {
	return (
		format === "apfs-sparseimage" || format === "vhdx-ntfs" || (format === "xfs-raw" && process.platform === "linux")
	);
}

/**
 * A read-only check attached `imagePath` at `folder` and couldn't detach it again: whoever asked for the check stops
 * instead of going on as if nothing were attached, and the message says how to detach it.
 */
export class ReadOnlyCheckLeftAttached extends SnapshotError {
	readonly state: "attached" | "unknown" | "other" | "loop";

	/**
	 * `attached`: the check attached the image there and couldn't detach it. `unknown`: Atomic can't tell whether the
	 * image is attached (an attach that failed part way, or a state the system didn't report), so it stops instead.
	 * `other` (Linux): something that isn't a read-only check of the image is mounted at the check's folder. `loop`
	 * (Linux): the check set up the loop device `device` for the image and couldn't free it; nothing is mounted.
	 */
	constructor(
		imagePath: string,
		format: WorktreeImageFormat,
		folder: string,
		cause: unknown,
		state: "attached" | "unknown" | "other" | "loop" = "attached",
		device?: string,
	) {
		const detail = (cause instanceof Error ? cause.message : String(cause)).trim().replace(/\.?$/u, ".");
		// On macOS a state that couldn't be read doesn't show where the image is attached: `hdiutil info` lists its device.
		const detach =
			format === "vhdx-ntfs"
				? `Dismount-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}`
				: format === "apfs-sparseimage"
					? state === "unknown"
						? "hdiutil detach DEVICE"
						: `hdiutil detach -force ${quoteShellWord(folder)}`
					: `sudo umount ${quoteShellWord(folder)}`;
		const where = format === "vhdx-ntfs" ? "" : ` at "${folder}"`;
		const look =
			format === "vhdx-ntfs"
				? `Get-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}`
				: format === "apfs-sparseimage"
					? "hdiutil info"
					: `findmnt ${quoteShellWord(folder)}`;
		super({
			code: "busy",
			message:
				state === "loop"
					? `Atomic set up the loop device ${device ?? "DEVICE"} to check the worktree image "${imagePath}" ` +
						`read-only, and couldn't free it again: ${detail} Free it with \`sudo losetup --detach ` +
						`${quoteShellWord(device ?? "DEVICE")}\`, then run the command again.`
					: state === "other"
						? `Something is mounted at "${folder}", a folder Atomic checks the worktree image "${imagePath}" in, ` +
							`and it isn't a read-only check of that image: ${detail} See what it is with \`${look}\`, unmount ` +
							`it with \`${detach}\` once nothing needs it, then run the command again.`
						: state === "attached"
							? `Atomic attached the worktree image "${imagePath}" read-only${where} to check its files, and couldn't ` +
								`detach it again: ${detail} Close any program using it, detach it with \`${detach}\`, then run the ` +
								"command again."
							: `Atomic couldn't tell whether the worktree image "${imagePath}" is attached, while checking its files ` +
								`read-only${where}: ${detail} See whether it is attached with \`${look}\`; if it is, detach it with ` +
								`\`${detach}\`${format === "apfs-sparseimage" ? ", DEVICE being the one that command lists for the image" : ""}. ` +
								"Then run the command again.",
			retryable: false,
			cause,
		});
		this.state = state;
	}
}

/**
 * The image a read-only check was asked to attach is attached already, by another program, though the caller expected
 * it detached: the caller stops instead of reading an image something else may be writing.
 */
export class ImageAttachedElsewhere extends SnapshotError {
	constructor(imagePath: string, format: WorktreeImageFormat) {
		const detach =
			format === "vhdx-ntfs"
				? `with \`Dismount-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}\``
				: "with `hdiutil detach DEVICE` (`hdiutil info` lists the device it is attached as)";
		super({
			code: "busy",
			message:
				`The worktree image "${imagePath}" is attached by another program, so Atomic can't check or read it. Close ` +
				`that program or detach the image ${detach}, then run the command again.`,
			retryable: false,
		});
	}
}

/** Detaches a macOS or Linux read-only check of `imagePath` at `folder`; throws unless the detach is confirmed. */
export async function detachReadOnlyCheck(
	imagePath: string,
	format: WorktreeImageFormat,
	folder: string,
	direct = false,
): Promise<void> {
	if (format === "apfs-sparseimage") {
		const detached = await runCommandAsync("hdiutil", ["detach", folder]);
		if (detached.exitCode === 0) return;
		const forced = await runCommandAsync("hdiutil", ["detach", "-force", folder]);
		if (forced.exitCode !== 0) {
			throw new Error(`hdiutil detach -force failed: ${forced.stderr.trim() || forced.stdout.trim()}`);
		}
		return;
	}
	await runLinuxSystemTool("umount", [folder], `detach the read-only check of "${imagePath}"`, undefined, direct);
}

/**
 * What a read-only check's folder shows on macOS and Linux: `bare` when it is a plain folder on the volume that holds
 * it, `mounted` when it shows another volume (on Linux also when anything is mounted at it, such as a bind mount of a
 * folder on the same volume), `unknown` when that can't be read. Only `bare` lets a caller go on.
 */
export async function readOnlyCheckFolderState(folder: string): Promise<"bare" | "mounted" | "unknown"> {
	try {
		const [shown, holder, mounts] = await Promise.all([
			lstat(folder, { bigint: true }),
			stat(dirname(folder), { bigint: true }),
			process.platform === "linux" ? linuxMountsAt(folder) : [],
		]);
		if (!shown.isDirectory() || mounts === undefined) return "unknown";
		return shown.dev === holder.dev && mounts.length === 0 ? "bare" : "mounted";
	} catch {
		return "unknown";
	}
}

/**
 * The mounts at `folder` in this process's Linux mount table (`/proc/self/mountinfo`), each with its options, file
 * system type and source; `undefined` when the table or the folder's path can't be read.
 */
async function linuxMountsAt(
	folder: string,
): Promise<{ readonly options: string; readonly fsType: string; readonly source: string }[] | undefined> {
	const [at, mountInfo] = await Promise.all([
		realpath(folder).catch(() => undefined),
		readFile("/proc/self/mountinfo", "utf8").catch(() => undefined),
	]);
	if (at === undefined || mountInfo === undefined) return undefined;
	return mountInfo.split("\n").flatMap((line) => {
		const separator = line.indexOf(" - ");
		if (separator < 0) return [];
		const fields = line.slice(0, separator).split(" ");
		const mountPoint = fields[4]?.replace(/\\([0-7]{3})/gu, (_, octal: string) =>
			String.fromCharCode(Number.parseInt(octal, 8)),
		);
		if (mountPoint !== at) return [];
		const [fsType = "", source = ""] = line.slice(separator + 3).split(" ");
		return [{ options: fields[5] ?? "", fsType, source }];
	});
}

/**
 * Detaches and removes a check folder a killed process left beside `imagePath`, when what it shows is that image's
 * check: on Linux only a read-only loop mount that reads the file at `imagePath` (see `linuxCheckMountReads`), on macOS
 * only when `hdiutil` lists that image file (same device and inode) mounted there, and on Windows only when the volume
 * mounted there is `imagePath`'s disk. The folder itself decides first: a folder an earlier version of Atomic left has
 * the volume at the folder itself, and then a `mnt` in it is the worktree's own folder. Only a folder that shows no
 * volume is looked into, for the volume at its `mnt`, and a `mnt` that can't be read leaves the folder as it is.
 * Removes the folders only once they are confirmed to show no volume, and only when empty; anything else is left as it
 * is. Returns whether the folder is gone.
 */
export async function reclaimReadOnlyCheck(
	imagePath: string,
	format: WorktreeImageFormat,
	folder: string,
	expectedIdentity?: FileIdentity,
	direct = false,
): Promise<boolean> {
	let target = folder;
	let state = await reclaimReadOnlyCheckAt(imagePath, format, folder, expectedIdentity, direct);
	const mnt = readOnlyCheckMountFolder(folder);
	if (state === "bare") {
		const inner = await mountFolderKind(mnt);
		if (inner === "unknown") return false;
		if (inner === "folder") {
			target = mnt;
			state = await reclaimReadOnlyCheckAt(imagePath, format, mnt, expectedIdentity, direct);
		}
	}
	if (state !== "bare") return false;
	const removed = (path: string) =>
		rmdir(path).then(
			() => true,
			() => false,
		);
	if (target !== folder && !(await removed(target))) return false;
	return await removed(folder);
}

/**
 * Detaches `imagePath`'s read-only check from `target` when that is what `target` shows (see reclaimReadOnlyCheck),
 * and says what `target` shows then: `bare` only when it is confirmed to show no volume.
 */
async function reclaimReadOnlyCheckAt(
	imagePath: string,
	format: WorktreeImageFormat,
	target: string,
	expectedIdentity?: FileIdentity,
	direct = false,
): Promise<"bare" | "mounted" | "unknown" | "other"> {
	if (format === "vhdx-ntfs") {
		const res = await runCommandAsync("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			`${windowsReclaimReadOnlyCheckScript(imagePath, target)}; exit 0`,
		]).catch(() => undefined);
		const answer = res?.exitCode === 0 ? res.stdout.trim().split(/\r?\n/u).at(-1) : undefined;
		return answer === "BARE" ? "bare" : answer === "OTHER" ? "other" : "unknown";
	}
	const state = await readOnlyCheckFolderState(target);
	if (
		state !== "mounted" ||
		(format === "apfs-sparseimage" && !(await macImageMountedAt(imagePath, target))) ||
		(format === "xfs-raw" && !(await linuxCheckMountReads(target, imagePath, expectedIdentity, direct)))
	) {
		return state;
	}
	await detachReadOnlyCheck(imagePath, format, target, direct).catch(() => undefined);
	return await readOnlyCheckFolderState(target);
}

/** Whether `path` is a folder itself, not a link to one. */
/**
 * What is at a check folder's `mnt`: `absent` only when it is confirmed not there, `folder` when it is a folder itself
 * (not a link to one), and `unknown` for anything else or when it can't be read, which keeps the check fenced.
 */
async function mountFolderKind(path: string): Promise<"absent" | "folder" | "unknown"> {
	try {
		const entry = await lstat(path);
		return entry.isDirectory() ? "folder" : "unknown";
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "absent" : "unknown";
	}
}

/**
 * The folder a read-only check attaches the image at inside the private check folder `folder`: its `mnt`, so other
 * accounts can't reach the volume's files whatever the volume's own permissions say.
 */
export function readOnlyCheckMountFolder(folder: string): string {
	return join(folder, "mnt");
}

/**
 * What a check folder shows on macOS and Linux (see readOnlyCheckFolderState), decided by the folder first: a folder an
 * earlier version of Atomic left has the volume at the folder itself. Only a folder that shows no volume is looked
 * into, for a volume at its `mnt`; `unknown` when its `mnt` can't be read or isn't a folder.
 */
async function readOnlyCheckState(
	folder: string,
): Promise<{ readonly state: "bare" | "mounted" | "unknown"; readonly at: string }> {
	const state = await readOnlyCheckFolderState(folder);
	if (state !== "bare") return { state, at: folder };
	const mnt = readOnlyCheckMountFolder(folder);
	const inner = await mountFolderKind(mnt);
	if (inner === "absent") return { state: "bare", at: folder };
	return inner === "folder" ? { state: await readOnlyCheckFolderState(mnt), at: mnt } : { state: "unknown", at: mnt };
}

/**
 * Whether `hdiutil info -plist` lists the image file at `imagePath` (same device and inode) with a volume mounted at
 * `mountPoint`. `false` whenever that can't be shown.
 */
async function macImageMountedAt(imagePath: string, mountPoint: string): Promise<boolean> {
	const target = await readBackingFileStamp(imagePath).catch(() => undefined);
	const at = await realpath(mountPoint).catch(() => undefined);
	if (target === undefined || at === undefined) return false;
	const info = await runCommandAsync("hdiutil", ["info", "-plist"]).catch(() => undefined);
	if (info === undefined || info.exitCode !== 0) return false;
	const listing = parsePlistXml(info.stdout);
	const images = isPlistDict(listing) && Object.hasOwn(listing, "images") ? listing.images : undefined;
	if (!Array.isArray(images)) return false;
	for (const image of images) {
		if (!isPlistDict(image)) continue;
		const entities = Object.hasOwn(image, "system-entities") ? image["system-entities"] : undefined;
		const mountedHere =
			Array.isArray(entities) &&
			entities.some(
				(entity) => isPlistDict(entity) && Object.hasOwn(entity, "mount-point") && entity["mount-point"] === at,
			);
		if (!mountedHere) continue;
		const path = Object.hasOwn(image, "image-path") ? image["image-path"] : undefined;
		if (typeof path !== "string" || path === "") return false;
		const listed = await stat(path, { bigint: true }).catch(() => undefined);
		return listed !== undefined && listed.dev.toString() === target.dev && listed.ino.toString() === target.ino;
	}
	return false;
}

/**
 * Whether the only mount at the Linux check folder `folder` is what a read-only check of `imagePath` attaches there: a
 * read-only XFS mount of a loop device that reads the file at `imagePath` (same device and inode), read-only. `false`
 * whenever that can't be shown.
 */
async function linuxCheckMountReads(
	folder: string,
	imagePath: string,
	expectedIdentity?: FileIdentity,
	direct = false,
): Promise<boolean> {
	const [mounts, file] = await Promise.all([
		linuxMountsAt(folder),
		expectedIdentity !== undefined
			? Promise.resolve({ dev: expectedIdentity.dev.toString(), ino: expectedIdentity.ino.toString() })
			: readBackingFileStamp(imagePath).catch(() => undefined),
	]);
	if (mounts?.length !== 1 || file === undefined) return false;
	const mount = mounts[0]!;
	if (!mount.options.split(",").includes("ro") || mount.fsType !== "xfs" || !/^\/dev\/loop\d+$/u.test(mount.source)) {
		return false;
	}
	const reads = await runLinuxSystemTool(
		"losetup",
		["--list", "--noheadings", "--raw", "--output", "BACK-MAJ:MIN,BACK-INO,RO", mount.source],
		`read which file "${mount.source}" reads`,
		undefined,
		direct,
	).catch(() => undefined);
	return reads !== undefined && loopReads(reads.stdout, file);
}

/**
 * The folders a read-only check attaches an image at, beside the image and named for the process that made them, so
 * a later check, or a mount of the image, finds what a process killed during its check left.
 */
export const READ_ONLY_CHECK_FOLDER_PREFIX = ".atomic-image-check-";

/**
 * Detaches and removes the check folders of `imagePath` that a process killed during its check left beside it. Each
 * is removed only once it is confirmed to show no volume (see `reclaimReadOnlyCheck`); anything else stays as it is.
 */
export async function reclaimStaleReadOnlyChecks(
	imagePath: string,
	format: WorktreeImageFormat,
	expectedIdentity?: FileIdentity,
	direct = false,
): Promise<void> {
	await sweepStalePidTempEntries(dirname(imagePath), READ_ONLY_CHECK_FOLDER_PREFIX, {
		// The sweep itself never removes a check folder: the reclaim removes it, or it stays.
		keep: async (folder) => {
			await reclaimReadOnlyCheck(imagePath, format, folder, expectedIdentity, direct).catch(() => false);
			return true;
		},
	});
}

/** How long a mount of a Linux worktree image waits for a read-only loop device of it to go away. */
const LINUX_READ_ONLY_LOOP_WAIT_MS = 10_000;

/** The least time one listing of the loop devices gets to answer: no listing starts with less of the wait left. */
const LINUX_LOOP_LISTING_MS = 2_000;

/** The pause between two listings of the loop devices. */
const LINUX_LOOP_LISTING_PAUSE_MS = 100;

/**
 * The read-only loop devices that read the file at `imagePath` (same device and inode, whatever name they were set up
 * with, such as another hard link), as `/dev/loopN`, from the system's `losetup`. None when there is no file there.
 */
async function linuxReadOnlyLoopDevicesOf(
	imagePath: string,
	signal?: AbortSignal,
	expectedIdentity?: FileIdentity,
	direct = false,
): Promise<readonly string[]> {
	let file: Pick<BackingFileStatStamp, "dev" | "ino">;
	if (expectedIdentity !== undefined) {
		file = { dev: expectedIdentity.dev.toString(), ino: expectedIdentity.ino.toString() };
	} else {
		try {
			file = await readBackingFileStamp(imagePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
			throw error;
		}
	}
	const listed = await runLinuxSystemTool(
		"losetup",
		["--list", "--noheadings", "--raw", "--output", "NAME,BACK-MAJ:MIN,BACK-INO,RO"],
		`list the loop devices that read "${imagePath}"`,
		signal,
		direct,
	);
	return listed.stdout.split("\n").flatMap((line) => {
		const [name = "", ...identity] = line.trim().split(/\s+/u);
		return name !== "" && loopReads(identity.join(" "), file) ? [name] : [];
	});
}

/**
 * Refuses to mount the Linux worktree image at `imagePath` while a read-only check of it may still be mounted beside
 * it (`ReadOnlyCheckLeftAttached`): Linux would mount the same file system a second time, writable. A check that a
 * killed process left is reclaimed first. It also waits, for up to `LINUX_READ_ONLY_LOOP_WAIT_MS`, while a read-only
 * loop device still reads the image file (by device and inode): Linux frees a check's loop device in the background a moment after the check ends,
 * and until then `mount -o loop` takes that device and mounts the worktree read-only. One that stays is refused with
 * `busy`. A stop of `signal` ends the wait.
 */
export async function assertNoReadOnlyCheckMounted(
	imagePath: string,
	signal?: AbortSignal,
	expectedIdentity?: FileIdentity,
	direct = false,
): Promise<void> {
	await reclaimStaleReadOnlyChecks(imagePath, "xfs-raw", expectedIdentity, direct);
	const dir = dirname(imagePath);
	// Only a folder that is confirmed gone, or confirmed to show nothing, lets the mount go on.
	const cantTell = (folder: string, error: unknown) =>
		new ReadOnlyCheckLeftAttached(
			imagePath,
			"xfs-raw",
			folder,
			new Error("Atomic can't read whether a read-only check of the image is still mounted there.", {
				cause: error,
			}),
			"unknown",
		);
	let names: string[];
	try {
		names = await readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") names = [];
		else throw cantTell(join(dir, `${READ_ONLY_CHECK_FOLDER_PREFIX}*`), error);
	}
	for (const name of names) {
		if (!name.startsWith(READ_ONLY_CHECK_FOLDER_PREFIX)) continue;
		const folder = join(dir, name);
		let entry: Stats;
		try {
			entry = await lstat(folder);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
			throw cantTell(folder, error);
		}
		if (!entry.isDirectory()) continue;
		// The folder the volume is at: the check folder's `mnt`, or the folder itself in an earlier version's layout.
		const { state, at } = await readOnlyCheckState(folder);
		if (state === "bare") continue;
		if (state === "mounted" && !(await linuxCheckMountReads(at, imagePath, expectedIdentity, direct))) {
			throw new ReadOnlyCheckLeftAttached(
				imagePath,
				"xfs-raw",
				at,
				new Error("Atomic won't mount the image while something is mounted there."),
				"other",
			);
		}
		throw new ReadOnlyCheckLeftAttached(
			imagePath,
			"xfs-raw",
			at,
			new Error("A read-only check of the image may still be mounted there, so Atomic won't mount the image again."),
			state === "mounted" ? "attached" : "unknown",
		);
	}
	const deadline = performance.now() + LINUX_READ_ONLY_LOOP_WAIT_MS;
	// The devices the last listing that went through found, and why the last one that didn't failed.
	let seen: readonly string[] | undefined;
	let unreadable: unknown;
	// Loop devices that other processes set up or free while they are listed can make one listing fail (a device gone
	// mid-read answers ENODEV): it is read again while the wait has room for another listing. A listing starts only with
	// LINUX_LOOP_LISTING_MS of the wait left, checked as it is about to start (a wake from the pause can come late), and
	// one that hangs ends with the wait.
	for (;;) {
		signal?.throwIfAborted();
		const left = deadline - performance.now();
		if (left < LINUX_LOOP_LISTING_MS) break;
		let readOnly: readonly string[] | undefined;
		const listingDeadline = createTimeoutSignal(Math.ceil(left));
		try {
			readOnly = await linuxReadOnlyLoopDevicesOf(
				imagePath,
				signal ? AbortSignal.any([signal, listingDeadline.signal]) : listingDeadline.signal,
				expectedIdentity,
				direct,
			);
		} catch (error) {
			signal?.throwIfAborted();
			unreadable = error ?? new Error("losetup gave no answer.");
		} finally {
			listingDeadline.clear();
		}
		signal?.throwIfAborted();
		if (readOnly?.length === 0) return;
		if (readOnly !== undefined) seen = readOnly;
		if (deadline - performance.now() < LINUX_LOOP_LISTING_PAUSE_MS + LINUX_LOOP_LISTING_MS) break;
		await sleepFor(LINUX_LOOP_LISTING_PAUSE_MS, signal ? { signal } : undefined);
	}
	// Loop devices that can't be listed at all may hold the image: nothing goes on, neither a mount nor what a restore
	// does before it.
	if (seen === undefined) {
		const detail = (unreadable instanceof Error ? unreadable.message : String(unreadable)).trim();
		throw new SnapshotError({
			code: "busy",
			message:
				`Atomic couldn't list the loop devices that read the worktree image "${imagePath}" (${detail}), so it ` +
				"won't mount the image: a read-only one would get it mounted read-only. Check with " +
				`\`sudo losetup -j ${quoteShellWord(imagePath)}\`, then run the command again.`,
			retryable: true,
			cause: unreadable,
		});
	}
	// What was seen, not a device to detach: by the time anyone reads this, that number may name another device.
	throw new SnapshotError({
		code: "busy",
		message:
			`A read-only loop device of the worktree image "${imagePath}" is still set up (${seen.join(", ")} when ` +
			`Atomic looked), so Atomic won't mount the image: it would be mounted read-only. See which devices read it ` +
			`now with \`sudo losetup -j ${quoteShellWord(imagePath)}\`, detach any that nothing uses with ` +
			"`sudo losetup --detach`, then run the command again.",
		retryable: true,
	});
}

/**
 * Whether macOS has the image at `imagePath` attached, from `hdiutil info -plist`: `true` when a listed image is that
 * file (same device and inode as `file`, or as the file at `imagePath` now), `false` when every listed image is
 * another file, and `undefined` when that can't be shown (the listing can't be read, or a listed image can't be).
 */
export async function macImageAttached(
	imagePath: string,
	file?: Pick<BackingFileStatStamp, "dev" | "ino">,
): Promise<boolean | undefined> {
	const target = file ?? (await readBackingFileStamp(imagePath).catch(() => undefined));
	if (target === undefined) return undefined;
	const info = await runCommandAsync("hdiutil", ["info", "-plist"]).catch(() => undefined);
	if (info === undefined || info.exitCode !== 0) return undefined;
	const listing = parsePlistXml(info.stdout);
	const images = isPlistDict(listing) && Object.hasOwn(listing, "images") ? listing.images : undefined;
	if (!Array.isArray(images)) return undefined;
	let unknown = false;
	for (const image of images) {
		const path = isPlistDict(image) && Object.hasOwn(image, "image-path") ? image["image-path"] : undefined;
		// A record that doesn't name its file could be this image.
		if (typeof path !== "string" || path === "") return undefined;
		const listedFile = await stat(path, { bigint: true }).catch(() => undefined);
		if (listedFile === undefined) {
			unknown = true;
			continue;
		}
		if (listedFile.dev.toString() === target.dev && listedFile.ino.toString() === target.ino) return true;
	}
	return unknown ? undefined : false;
}

/**
 * Whether the image file at `imagePath` may be attached, whatever a folder shows: an attach that failed part way can
 * leave it attached with nothing mounted where it was to show. Linux: `losetup` lists a loop device whose backing file
 * has its device and inode, whatever path names it now, or a loop device in use is one `losetup` doesn't describe
 * (which may read it). macOS: `hdiutil info` lists it (`macImageAttached`).
 * Windows: `Get-DiskImage` doesn't say plainly that it is detached. `true` when that can't be read.
 */
export async function imageMayBeAttached(imagePath: string): Promise<boolean> {
	if (process.platform === "darwin") return (await macImageAttached(imagePath)) !== false;
	if (process.platform === "win32") {
		const state = await runCommandAsync("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			`$ErrorActionPreference = 'Stop'; $a = (Get-DiskImage -ImagePath ${powershellLiteral(imagePath)}).Attached; if ($a -is [bool]) { if ($a) { 'ATTACHED' } else { 'DETACHED' } } else { 'UNKNOWN' }`,
		]).catch(() => undefined);
		return state?.exitCode !== 0 || state.stdout.trim().split(/\r?\n/u).at(-1) !== "DETACHED";
	}
	// The kernel's own record of each loop device's backing file, its device and inode, not the path sysfs shows: that
	// path can be another name for the file, or one that no longer resolves (a folder unmounted since).
	const image = await stat(imagePath, { bigint: true }).catch((error: NodeJS.ErrnoException) =>
		error.code === "ENOENT" ? null : undefined,
	);
	if (image === null) return false;
	if (image === undefined) return true;
	const identity = `${linuxDeviceNumber(image.dev.toString())} ${image.ino}`;
	// losetup can leave out a device it can't open (one a container wasn't given). A loop device sysfs shows in use that
	// losetup didn't describe may read this image: the path sysfs gives can't rule that out (it can name another file
	// now, or a deleted name of this one), so it counts. One set up between losetup's listing and sysfs's look is left
	// out of that reading only, and the next listing says what it reads: the devices are read again, up to five times,
	// and only a reading that leaves no device in use undescribed says the image isn't attached.
	for (let reading = 0; reading < 5; reading += 1) {
		const found = await loopDevicesNotDescribed(identity);
		if (found === "attached") return true;
		if (found !== "retry" && found.size === 0) return false;
		if (reading + 1 < 5) await sleepFor(LINUX_LOOP_LET_GO_PAUSE_MS);
	}
	return true;
}

/**
 * One reading of the loop devices: `"attached"` when losetup lists one whose backing file has `identity` (its device
 * and inode, as losetup writes them) or sysfs fails permanently; `"retry"` when `losetup --list` transiently failed as
 * a device disappeared; otherwise the loop devices sysfs shows in use (or transiently tearing down with `ENODEV`/
 * `ENXIO`) that losetup didn't describe.
 */
async function loopDevicesNotDescribed(identity: string): Promise<"attached" | "retry" | Set<string>> {
	const listed = await runLinuxSystemTool(
		"losetup",
		["--list", "--noheadings", "--raw", "--output", "NAME,BACK-MAJ:MIN,BACK-INO"],
		"list the loop devices",
	).catch(() => undefined);
	if (listed === undefined) return "retry";
	const described = new Set<string>();
	for (const line of listed.stdout.split("\n")) {
		const [name = "", ...backing] = line.trim().split(/\s+/u);
		if (name === "") continue;
		if (backing.join(" ") === identity) return "attached";
		if (backing.length === 2) described.add(basename(name));
	}
	const devices = await readdir("/sys/block").catch(() => undefined);
	if (devices === undefined) return "attached";
	const undescribed = new Set<string>();
	for (const device of devices) {
		if (!/^loop\d+$/u.test(device) || described.has(device)) continue;
		const backing = await readFile(`/sys/block/${device}/loop/backing_file`, "utf8").catch(
			(error: NodeJS.ErrnoException) =>
				error.code === "ENOENT" ? "" : error.code === "ENODEV" || error.code === "ENXIO" ? null : undefined,
		);
		if (backing === undefined) return "attached";
		if (backing === null) {
			undescribed.add(device);
			continue;
		}
		// A device not in use has no backing file.
		if (backing.trim() !== "") undescribed.add(device);
	}
	return undescribed;
}

/** Whether `value` is a dictionary `parsePlistXml` read: the only value it gives without a prototype. */
function isPlistDict(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === null;
}

/**
 * The value of an XML property list (`<plist>` with `dict`, `array`, `key`, `string`, `data`, `date`, `integer`,
 * `real`, `true` and `false`), or `undefined` when it isn't one, in whole: an unknown element, a stray text or tag, a
 * key given twice in one dictionary, a `data` that isn't base64 or a `date` that isn't one, or a document that ends
 * early. Only a `string` is a string: a `data` is its bytes, a `date` a `Date`. Dictionaries have no prototype.
 */
export function parsePlistXml(xml: string): unknown {
	const body = xml.replace(/^\s*<\?xml[^>]*\?>/u, "").replace(/<!DOCTYPE[^>]*>/u, "");
	const tokens = [...body.matchAll(/<(\/?)([A-Za-z]+)(?:\s[^>]*?)?(\/?)>|([^<]+)/gu)];
	if (tokens.map((token) => token[0]).join("") !== body) return undefined;
	let at = 0;
	const isText = (index: number) => tokens[index]?.[4] !== undefined;
	const skipSpace = () => {
		while (isText(at) && tokens[at]![4]!.trim() === "") at += 1;
	};
	const decode = (text: string) =>
		text
			.replace(/&#x([0-9a-fA-F]+);/gu, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
			.replace(/&#([0-9]+);/gu, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
			.replaceAll("&lt;", "<")
			.replaceAll("&gt;", ">")
			.replaceAll("&quot;", '"')
			.replaceAll("&apos;", "'")
			.replaceAll("&amp;", "&");
	const textUntil = (name: string): string => {
		let text = "";
		if (isText(at)) {
			text = decode(tokens[at]![4]!);
			at += 1;
		}
		const close = tokens[at];
		if (close === undefined || close[1] !== "/" || close[2] !== name) throw new Error(`no </${name}>`);
		at += 1;
		return text;
	};
	const value = (): unknown => {
		skipSpace();
		const open = tokens[at];
		if (open === undefined || isText(at) || open[1] === "/") throw new Error("expected a value");
		at += 1;
		const name = open[2]!;
		const empty = open[3] === "/";
		switch (name) {
			case "plist": {
				const inner = value();
				skipSpace();
				textUntil("plist");
				return inner;
			}
			case "dict": {
				const dict: Record<string, unknown> = Object.create(null);
				if (empty) return dict;
				for (;;) {
					skipSpace();
					const next = tokens[at];
					if (next !== undefined && next[1] === "/" && next[2] === "dict") {
						at += 1;
						return dict;
					}
					if (next === undefined || isText(at) || next[1] === "/" || next[2] !== "key" || next[3] === "/") {
						throw new Error("expected a key");
					}
					at += 1;
					const key = textUntil("key");
					// A key given twice makes the dictionary ambiguous: the whole list is unusable.
					if (Object.hasOwn(dict, key)) throw new Error(`key "${key}" given twice`);
					dict[key] = value();
				}
			}
			case "array": {
				const array: unknown[] = [];
				if (empty) return array;
				for (;;) {
					skipSpace();
					const next = tokens[at];
					if (next !== undefined && next[1] === "/" && next[2] === "array") {
						at += 1;
						return array;
					}
					array.push(value());
				}
			}
			case "string":
				return empty ? "" : textUntil(name);
			case "data": {
				const base64 = (empty ? "" : textUntil(name)).replace(/\s+/gu, "");
				if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(base64)) {
					throw new Error("bad <data>");
				}
				return new Uint8Array(Buffer.from(base64, "base64"));
			}
			case "date": {
				const date = new Date(empty ? Number.NaN : textUntil(name));
				if (Number.isNaN(date.getTime())) throw new Error("bad <date>");
				return date;
			}
			case "integer":
			case "real": {
				const number = Number(empty ? Number.NaN : textUntil(name));
				if (!Number.isFinite(number)) throw new Error(`bad <${name}>`);
				return number;
			}
			case "true":
			case "false":
				if (!empty) textUntil(name);
				return name === "true";
			default:
				throw new Error(`unknown <${name}>`);
		}
	};
	try {
		const result = value();
		skipSpace();
		return at === tokens.length ? result : undefined;
	} catch {
		return undefined;
	}
}

/** A read-only attach of a detached worktree image: where its files show, and how to detach it again. */
export interface ReadOnlyAttach {
	/** The folder its files show at. */
	readonly root: string;
	/** Detaches the image; throws `ReadOnlyCheckLeftAttached` unless the detach is confirmed. */
	readonly detach: () => Promise<void>;
}

/**
 * Attaches the detached worktree image at `imagePath` read-only at `folder` (an empty folder only this process uses),
 * with the operating system's own tools: `hdiutil attach -readonly` on macOS, `Mount-DiskImage -Access ReadOnly` on
 * Windows, and on Linux a read-only loop device mounted read-only (`losetup --read-only`, then `mount -t xfs -o ro`, as
 * root or through `sudo -n`; see `LINUX_READ_ONLY_CHECK_ATTACH`). Returns where its files show and the function that
 * detaches it again, which throws `ReadOnlyCheckLeftAttached` unless the detach is confirmed. Nothing is written to the
 * image file: on Linux the loop device itself is read-only, and an XFS image whose log still holds writes (one detached
 * by a crash) doesn't mount read-only, since replaying the log would write to it: then the check can't run, instead of
 * showing the files as they were before those writes. Throws when the image can't be attached read-only (already
 * attached on macOS or Windows, refused, the tool or the privileges are missing), so a caller that needs this to prove
 * something falls back to its stricter rule; and throws `ReadOnlyCheckLeftAttached` when an attach that failed or was
 * stopped part way may have left something attached that couldn't be detached.
 *
 * On Windows, `windowsSession` is a session the caller started early (see `WindowsReadOnlyCheckSession`); without it
 * the check starts its own. On macOS, `expectedFile` is the file the caller checked: when the attach fails, an image
 * `hdiutil` lists as attached is this image only when it is that file.
 *
 * On Linux, `expectedFile` is the file the caller checked: the image is held open while it is attached, and the loop
 * device is mounted only once it reads that open file (same device and inode), since `losetup` opens the image by its
 * name again. Linux lets the same file be mounted more than once, so there only a caller that has just detached the
 * image itself can take what this shows as the image's files.
 */
export async function attachImageReadOnly(
	imagePath: string,
	format: WorktreeImageFormat,
	folder: string,
	signal?: AbortSignal,
	expectedFile?: Pick<BackingFileStatStamp, "dev" | "ino">,
	windowsSession?: WindowsReadOnlyCheckSession,
): Promise<ReadOnlyAttach> {
	// On macOS and Linux a detach counts once the folder shows no volume (the Windows script checks the image itself).
	const confirmBare = async (cause: unknown): Promise<void> => {
		if (format === "vhdx-ntfs") return;
		const state = await readOnlyCheckFolderState(folder);
		if (state === "mounted") throw new ReadOnlyCheckLeftAttached(imagePath, format, folder, cause);
		if (state !== "bare") {
			throw new ReadOnlyCheckLeftAttached(
				imagePath,
				format,
				folder,
				new Error(`What "${folder}" shows can't be read.`, { cause }),
				"unknown",
			);
		}
	};
	const detach = async (): Promise<void> => {
		await detachReadOnlyCheck(imagePath, format, folder).catch((error: unknown) => {
			throw new ReadOnlyCheckLeftAttached(imagePath, format, folder, error);
		});
		await confirmBare(new Error("The detach left a volume there."));
	};
	// An attach that failed or was stopped part way may still have attached: detach whatever this private folder shows,
	// not tied to the caller's signal, and stop the caller unless the folder is confirmed to show no volume.
	const undoPartialAttach = async (error: unknown): Promise<never> => {
		await detachReadOnlyCheck(imagePath, format, folder).catch(() => undefined);
		await confirmBare(error);
		throw error;
	};
	if (format === "xfs-raw" && process.platform === "linux") {
		// Held open while attached, so its inode can't be freed and handed to another file before the check is done.
		const held = await open(imagePath, "r");
		let attached = false;
		try {
			const opened = await readFdStatStamp(held.fd);
			if (expectedFile !== undefined && (opened.dev !== expectedFile.dev || opened.ino !== expectedFile.ino)) {
				throw new Error(`"${imagePath}" is no longer the image that was detached.`);
			}
			// One privileged call sets up a read-only loop device for the image and mounts it only once that device reads
			// the file opened here (same device and inode): the name may lead to another file by then, and mounting that
			// would show its files at this folder. The device frees itself when the call ends without mounting it, and with
			// the unmount when it is mounted. The call ignores stop signals, so a stop is acted on once it has ended.
			const action = `attach "${imagePath}" read-only`;
			let ran: CommandResult;
			try {
				ran = await runLinuxPrivilegedCommand(
					LINUX_SYSTEM_SHELL,
					["-c", LINUX_READ_ONLY_CHECK_ATTACH, "sh", imagePath, folder, loopIdentity(opened)],
					action,
					undefined,
					"/",
				);
			} catch (error) {
				return await undoPartialAttach(error);
			}
			const reads = ran.stdout;
			if (ran.exitCode === LINUX_CHECK_LOOP_LEFT) {
				throw new ReadOnlyCheckLeftAttached(
					imagePath,
					format,
					folder,
					new Error(ran.stderr.trim() || `exit ${ran.exitCode}`),
					"loop",
					reads.trim(),
				);
			}
			if (ran.exitCode !== 0) {
				return await undoPartialAttach(
					await linuxCommandFailure(action, ran.stderr.trim() || reads.trim() || `exit ${ran.exitCode}`),
				);
			}
			attached = true;
			if (signal?.aborted) {
				attached = false;
				await detach();
				throw signal.reason ?? new Error("Aborted");
			}
			if (!loopReads(reads, opened)) {
				attached = false;
				await detach();
				throw new Error(`The read-only loop device at "${folder}" doesn't read "${imagePath}" as it was opened.`);
			}
			return {
				root: folder,
				detach: async () => {
					try {
						await detach();
					} finally {
						await held.close().catch(() => {});
					}
				},
			};
		} finally {
			if (!attached) await held.close().catch(() => {});
		}
	}
	if (format === "apfs-sparseimage") {
		let res: CommandResult;
		try {
			res = await runCommandAsync(
				"hdiutil",
				["attach", "-readonly", "-nobrowse", "-noverify", "-mountpoint", folder, imagePath],
				{ signal },
			);
		} catch (error) {
			return await undoPartialAttach(error);
		}
		if (res.exitCode !== 0) {
			const error = new Error(
				`hdiutil attach -readonly failed for "${imagePath}": ${res.stderr.trim() || res.stdout.trim()}`,
			);
			// Nothing of this check is attached any more (or it stops above): an image still attached is someone else's.
			await undoPartialAttach(error).catch(async (undone: unknown) => {
				if (undone !== error) throw undone;
				const attached = await macImageAttached(imagePath, expectedFile);
				if (attached === true) throw new ImageAttachedElsewhere(imagePath, format);
				if (attached === undefined) {
					throw new ReadOnlyCheckLeftAttached(
						imagePath,
						format,
						folder,
						new Error("hdiutil info doesn't show whether the image is attached.", { cause: error }),
						"unknown",
					);
				}
				throw error;
			});
		}
		return { root: folder, detach };
	}
	if (format === "vhdx-ntfs") {
		// The attach runs to its end even when the caller stops: killing it part way could leave an attach nobody can
		// tell apart from someone else's. An attach that succeeded after the caller stopped is detached below before
		// the abort stands.
		if (signal?.aborted) {
			windowsSession?.close();
			signal.throwIfAborted();
		}
		const session = windowsSession ?? (await WindowsReadOnlyCheckSession.start(imagePath));
		const outcome = await session.attach(folder);
		if (outcome !== "ATOMIC_CHECK_ATTACHED") {
			session.close();
			// Another program attached the image after the caller detached it: nothing here can tell what it writes.
			if (outcome === "ATOMIC_CHECK_ATTACHED_ELSEWHERE") throw new ImageAttachedElsewhere(imagePath, format);
			const error = new Error(
				`Read-only attach failed for "${imagePath}": ${powershellErrorText(session.errorText) || "PowerShell gave no outcome."}`,
			);
			// Only a failure that confirmed nothing of this check is attached lets the caller go on.
			if (outcome !== "ATOMIC_CHECK_NOT_ATTACHED") {
				throw new ReadOnlyCheckLeftAttached(imagePath, format, folder, error, "unknown");
			}
			throw error;
		}
		const detachSession = async (): Promise<void> => {
			const done = await session.detach();
			session.close();
			if (done !== "ATOMIC_CHECK_DETACHED") {
				throw new ReadOnlyCheckLeftAttached(
					imagePath,
					format,
					folder,
					new Error(powershellErrorText(session.errorText) || "PowerShell didn't confirm the detach."),
					// The session reported a detach it couldn't finish, or ended without saying.
					done === "ATOMIC_CHECK_LEFT_ATTACHED" ? "attached" : "unknown",
				);
			}
		};
		if (signal?.aborted) {
			await detachSession();
			signal.throwIfAborted();
		}
		return { root: folder, detach: detachSession };
	}
	throw new Error(`Atomic has no read-only attach for "${format}" images.`);
}

/**
 * Attaches the private copy of a Linux worktree image at `copyPath` (one only the caller opens) at `folder` as a
 * read-only copy: read-write first, so XFS replays the copy's log (a read-only attach refuses a log that needs replaying), then
 * remounted read-only, so nothing writes the copy while the caller reads it and a later sweep finds it attached
 * read-only (see detachLeftoverReadOnlyCopy). Returns the function that detaches it. When the remount fails, it
 * detaches the copy; when that fails too, the error says the copy may still be attached and how to detach it, and the
 * caller keeps its folder.
 */
export async function attachPrivateLinuxCopyReadOnly(
	copyPath: string,
	folder: string,
	signal?: AbortSignal,
): Promise<() => Promise<void>> {
	const detach = await attachLinuxLoop(copyPath, folder, "rw", signal);
	try {
		await runLinuxPrivileged(
			"mount",
			["-o", "remount,ro", folder],
			`make the copy of "${copyPath}" at "${folder}" read-only`,
			signal,
			"/",
		);
	} catch (error) {
		const detachFailure = await detach().then(
			() => undefined,
			(detachError: unknown) => detachError,
		);
		if (detachFailure === undefined) throw error;
		// It may still be attached, read-write: say so, with the command that detaches it. The caller keeps its folder.
		throw new SnapshotError({
			code: "io",
			message:
				`The copy of a saved version at "${folder}" may still be attached: making it read-only failed ` +
				`(${error instanceof Error ? error.message : String(error)}), and so did detaching it ` +
				`(${detachFailure instanceof Error ? detachFailure.message : String(detachFailure)}). Atomic left it and its ` +
				`folder as they are. Detach it with \`sudo umount ${quoteShellWord(folder, "linux")}\`, then restore again.`,
			retryable: false,
			cause: error,
		});
	}
	return detach;
}

async function attachLinuxLoop(
	imagePath: string,
	folder: string,
	access: "ro" | "rw",
	signal?: AbortSignal,
): Promise<() => Promise<void>> {
	const what = access === "ro" ? "read-only" : "private copy";
	const undoPartialAttach = () =>
		runLinuxPrivileged("umount", [folder], `unmount "${folder}"`, undefined, "/").catch(() => undefined);
	try {
		await runLinuxPrivileged(
			"mount",
			["-o", `loop,${access === "ro" ? "ro," : ""}nouuid,nosuid,nodev,noexec,noatime`, imagePath, folder],
			access === "ro" ? `attach "${imagePath}" read-only at "${folder}"` : `attach "${imagePath}" at "${folder}"`,
			signal,
			"/",
		);
	} catch (error) {
		if (await isLinuxMountPointMounted(folder).catch(() => false)) await undoPartialAttach();
		throw error;
	}
	return async () => {
		await runLinuxPrivileged("umount", [folder], `unmount the ${what} attach of "${imagePath}"`, undefined, "/");
	};
}

/** The start of the names of the files where Windows saves record the shadow copies they make for `imagePath`. */
function shadowMarkerPrefix(imagePath: string): string {
	return `.${basename(imagePath)}.shadow.`;
}

/**
 * A new file, next to the image, where one save records the shadow copy it is making of the drive holding
 * `imagePath`. Each save has its own, so no save overwrites what another recorded.
 */
function newShadowMarkerPath(imagePath: string): string {
	return join(dirname(imagePath), `${shadowMarkerPrefix(imagePath)}${process.pid}-${randomUUID()}.json`);
}

/**
 * Deletes the shadow copies earlier saves of `imagePath` recorded but couldn't delete: every save's record next to
 * the image, the one an earlier version kept for the image (`.<image>.shadow.json`) included.
 */
async function deleteLeftoverShadows(imagePath: string): Promise<void> {
	const folder = dirname(imagePath);
	const prefix = shadowMarkerPrefix(imagePath);
	let names: string[];
	try {
		names = await readdir(folder);
	} catch {
		return;
	}
	for (const name of names) {
		if (name.startsWith(prefix) && name.endsWith(".json")) await deleteLeftoverShadow(imagePath, join(folder, name));
	}
}

/**
 * Deletes the shadow copy this process recorded in `marker` for a save that failed, and the record. When the record
 * has no id yet, or the copy can't be deleted, the record stays for a later save in another process.
 */
async function deleteOwnShadow(marker: string, signal?: AbortSignal): Promise<void> {
	let shadowId: unknown;
	try {
		shadowId = (JSON.parse(await readFile(marker, "utf8")) as { readonly shadowId?: unknown }).shadowId;
	} catch {
		return;
	}
	if (shadowId === undefined) {
		await unlink(marker).catch(() => {});
		return;
	}
	if (typeof shadowId === "string") await deleteRecordedShadow(shadowId, marker, signal);
}

/**
 * Deletes the shadow copy `shadowId` names, which this process made, and then its record `marker`. A copy that can't be
 * deleted keeps its record for a later save in another process.
 */
async function deleteRecordedShadow(shadowId: string, marker: string, signal?: AbortSignal): Promise<void> {
	if (!/^\{[0-9A-Fa-f-]{36}\}$/u.test(shadowId)) return;
	const res = await runCommandAsync(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			`${windowsReleaseCheckpointScript(shadowId)}; exit 0`,
		],
		{ signal },
	).catch(() => undefined);
	if (res?.exitCode === 0) await unlink(marker).catch(() => {});
}

/**
 * Deletes the shadow copy one save of `imagePath` recorded in `marker`, and the record, once that save is proven over:
 * the record names the process that made it (its id and its start) and that process no longer runs. Anything less
 * certain keeps both for a later save: a record that can't be read, one without its maker's start, one whose maker
 * may still run (this process's own included), and a shadow copy that isn't one a save makes of the image's volume.
 * A save killed in the moment between Windows making a shadow copy and the id being written leaves one Atomic can't
 * prove is its own; it stays (`vssadmin list shadows` shows it) rather than Atomic guessing.
 */
async function deleteLeftoverShadow(imagePath: string, marker: string): Promise<void> {
	let recorded: { readonly shadowId?: unknown; readonly pid?: unknown; readonly started?: unknown };
	try {
		recorded = JSON.parse(await readFile(marker, "utf8")) as typeof recorded;
	} catch {
		return;
	}
	if (recorded === null || typeof recorded !== "object") return;
	const { pid, started } = recorded;
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return;
	if (typeof started !== "string" || started.length === 0) return;
	if (await mayStillRun(pid, started)) return;
	if (recorded.shadowId !== undefined) {
		const shadowId =
			typeof recorded.shadowId === "string" && /^\{[0-9A-Fa-f-]{36}\}$/u.test(recorded.shadowId)
				? recorded.shadowId
				: undefined;
		if (shadowId === undefined) return;
		const res = await runCommandAsync("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			`${windowsLeftoverShadowCleanupScript(imagePath, shadowId)}; exit 0`,
		]).catch(() => undefined);
		const outcome = res?.exitCode === 0 ? res.stdout.trim().split(/\r?\n/u).at(-1) : undefined;
		if (outcome !== "DELETED" && outcome !== "GONE") return;
	}
	await unlink(marker).catch(() => {});
}

/**
 * Whether process `pid`, started at `started` (its start token, see `processStartToken`), may still run: true unless
 * Windows shows no process with that id, or one that started at another time (a later process given the same id).
 */
async function mayStillRun(pid: number, started: string): Promise<boolean> {
	try {
		process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
	}
	// A process with that id runs: it is the maker only if it started when the record says (read now, never an
	// answer remembered for an earlier process with that id); a start that can't be read counts as the maker's.
	const now = await processStartTokenAsync(pid, { fresh: pid !== process.pid }).catch(() => undefined);
	return now === undefined || now === started;
}

/** The `MAJ:MIN` form of a Linux device number as `stat` reports it. */
function linuxDeviceNumber(dev: string): string {
	const number = BigInt(dev);
	const major = ((number >> 8n) & 0xfffn) | ((number >> 32n) & ~0xfffn);
	const minor = (number & 0xffn) | ((number >> 12n) & ~0xffn);
	return `${major}:${minor}`;
}

/** `losetup`'s `BACK-MAJ:MIN BACK-INO RO` line for a read-only loop device that reads exactly `file`. */
function loopIdentity(file: Pick<BackingFileStatStamp, "dev" | "ino">): string {
	return `${linuxDeviceNumber(file.dev)} ${file.ino} 1`;
}

/**
 * Whether `losetup`'s `BACK-MAJ:MIN BACK-INO RO` line for a loop device says it reads exactly `file` (same device and
 * inode), read-only.
 */
function loopReads(losetupLine: string, file: Pick<BackingFileStatStamp, "dev" | "ino">): boolean {
	return losetupLine.trim().split(/\s+/u).join(" ") === loopIdentity(file);
}

/**
 * The PATH the Linux read-only check runs its root programs with (`losetup`, `mount`, `umount`): the system's own
 * folders (`LINUX_SYSTEM_FOLDERS`), which only root can change, so a folder on the PATH Atomic or its root shell was
 * started with can't put another program in their place.
 */
const LINUX_SYSTEM_PATH = LINUX_SYSTEM_FOLDERS.join(":");

/**
 * The shell the read-only check runs as root, by its path: neither sudo nor a root Atomic looks it up on a PATH. POSIX
 * systems keep a shell there, NixOS included.
 */
const LINUX_SYSTEM_SHELL = "/bin/sh";

/**
 * Runs the program `name` as root (see `runLinuxPrivileged`), found only in `LINUX_SYSTEM_PATH`: `LINUX_SYSTEM_SHELL`
 * sets that PATH and runs it, so neither the PATH Atomic was started with nor sudo's own lookup chooses it.
 */
async function runLinuxSystemTool(
	name: string,
	args: readonly string[],
	action: string,
	signal?: AbortSignal,
	direct = false,
): Promise<CommandResult> {
	return await runLinuxPrivileged(
		LINUX_SYSTEM_SHELL,
		["-c", `PATH=${LINUX_SYSTEM_PATH}; export PATH; exec "$0" "$@"`, name, ...args],
		action,
		signal,
		"/",
		direct,
	);
}

/**
 * Inspects an open mount-point directory fd while keeping it open through `verifiedLinuxLoopDevPath` and a bounded
 * `losetup` query, returning whether the mounted loop device matches whole-image RW `(BACK-MAJ:MIN, BACK-INO, RO=0,
 * OFFSET=0, SIZELIMIT=0)` for `expectedIdentity`.
 */
async function inspectOpenLinuxMountLoopIdentity(
	root: FileHandle,
	expectedIdentity: FileIdentity,
	signal?: AbortSignal,
	direct = false,
): Promise<{ readonly verified: boolean; readonly shownDev?: bigint; readonly devPath?: string }> {
	let shownDev: bigint;
	try {
		const st = await root.stat({ bigint: true });
		if (!st.isDirectory()) return { verified: false };
		shownDev = st.dev;
	} catch {
		return { verified: false };
	}
	const devPath = await verifiedLinuxLoopDevPath(shownDev);
	if (devPath === undefined) return { verified: false, shownDev };
	const timeout = createTimeoutSignal(LINUX_LOOP_LET_GO_WAIT_MS);
	const checkSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
	let listed: CommandResult | undefined;
	try {
		listed = await runLinuxSystemTool(
			"losetup",
			["--list", "--noheadings", "--raw", "--output", "BACK-MAJ:MIN,BACK-INO,RO,OFFSET,SIZELIMIT", devPath],
			`verify mounted loop backing of "${devPath}"`,
			checkSignal,
			direct,
		).catch(() => undefined);
	} finally {
		timeout.clear();
	}
	if (listed === undefined) return { verified: false, shownDev, devPath };
	const line = listed.stdout.endsWith("\r\n")
		? listed.stdout.slice(0, -2)
		: listed.stdout.endsWith("\n")
			? listed.stdout.slice(0, -1)
			: listed.stdout;
	const match = /^(\d+):(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)$/u.exec(line);
	if (match === null) return { verified: false, shownDev, devPath };
	const backMajor = BigInt(match[1]!);
	const backMinor = BigInt(match[2]!);
	const backIno = BigInt(match[3]!);
	const ro = match[4]!;
	const offset = BigInt(match[5]!);
	const sizelimit = BigInt(match[6]!);
	if ((backMajor === 0n && backMinor === 0n) || backIno === 0n) return { verified: false, shownDev, devPath };
	const expectedNums = deviceNumbers(expectedIdentity.dev);
	const verified =
		backMajor === expectedNums.major &&
		backMinor === expectedNums.minor &&
		backIno === expectedIdentity.ino &&
		ro === "0" &&
		offset === 0n &&
		sizelimit === 0n;
	return { verified, shownDev, devPath };
}

/**
 * Verifies in the kernel right after `mount -o loop` that `mountPoint` is mounted on a whole-image RW Linux loop
 * device (`BACK-MAJ:MIN, BACK-INO, RO=0, OFFSET=0, SIZELIMIT=0`) matching `expectedIdentity`, holding the mount root
 * open (`O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK`) through the bounded kernel query.
 */
export async function verifyMountedLinuxLoopIdentity(
	mountPoint: string,
	expectedIdentity: FileIdentity,
	signal?: AbortSignal,
): Promise<boolean> {
	const root = await open(
		mountPoint,
		fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
	).catch(() => undefined);
	if (root === undefined) return false;
	try {
		return (await inspectOpenLinuxMountLoopIdentity(root, expectedIdentity, signal)).verified;
	} finally {
		await root.close().catch(() => {});
	}
}

/** Reads the kernel mount ID (`mnt_id:`) of an open file descriptor from `/proc/self/fdinfo/<fd>`. */
async function readMountIdOfFd(fd: number): Promise<string | undefined> {
	const info = await readFile(`/proc/self/fdinfo/${fd}`, "utf8").catch(() => undefined);
	if (info === undefined) return undefined;
	return /^mnt_id:[ \t]+(\d+)$/mu.exec(info)?.[1];
}

/**
 * Reopens `mountPoint` (`O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK`) while the caller still holds `root`, reads the kernel
 * `mnt_id:` of the live topmost VFS mount from `/proc/self/fdinfo/<fd>`, reads its `fstat` `st_dev`, and verifies that
 * exact `(mountId, target)` row exists in `/proc/self/mountinfo` (never relying on mountinfo row order).
 */
async function liveMountIdentityAt(
	mountPoint: string,
): Promise<{ readonly mountId: string; readonly dev: bigint } | undefined> {
	const live = await open(
		mountPoint,
		fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
	).catch(() => undefined);
	if (live === undefined) return undefined;
	try {
		const [mountId, st, mountInfo] = await Promise.all([
			readMountIdOfFd(live.fd),
			live.stat({ bigint: true }),
			readFile("/proc/self/mountinfo", "utf8").catch(() => undefined),
		]);
		if (mountId === undefined || mountInfo === undefined || !st.isDirectory()) return undefined;
		const target = await realpath(mountPoint).catch(() => resolve(mountPoint));
		const listed = mountInfo.split("\n").some((line) => {
			const fields = line.split(" ");
			return fields[0] === mountId && mountInfoPath(fields[4] ?? "") === target;
		});
		return listed ? { mountId, dev: st.dev } : undefined;
	} catch {
		return undefined;
	} finally {
		await live.close().catch(() => {});
	}
}

/**
 * Holds `mountPoint` open (`O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK`) through kernel verification and confirms the live
 * topmost mount instance via a fresh `O_DIRECTORY | O_NOFOLLOW` open's kernel `mnt_id` (`/proc/self/fdinfo/<fd>`,
 * matched by exact ID and path in `/proc/self/mountinfo`) on BOTH success and rollback.
 * On mismatch or timeout, unmounts ONLY when the live reopened mount still has that exact mount ID and `st_dev`, and
 * confirms detachment via strict `lstat` + `/proc/self/mountinfo` (never treating read errors as detached).
 */
async function verifyOrRollbackMountedLinuxLoop(
	imagePath: string,
	mountPoint: string,
	expectedIdentity: FileIdentity,
	signal?: AbortSignal,
	direct = false,
): Promise<void> {
	const root = await open(
		mountPoint,
		fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
	).catch(() => undefined);
	if (root === undefined) {
		throw unverifiedMountChangedError(imagePath, mountPoint, "could not open the mount point to verify it");
	}
	let closed = false;
	const closeRoot = async () => {
		if (closed) return;
		closed = true;
		await root.close().catch(() => {});
	};
	try {
		const [rootMountId, check] = await Promise.all([
			readMountIdOfFd(root.fd),
			inspectOpenLinuxMountLoopIdentity(root, expectedIdentity, signal, direct),
		]);
		const live = await liveMountIdentityAt(mountPoint);
		const sameMountInstance =
			rootMountId !== undefined &&
			live !== undefined &&
			live.mountId === rootMountId &&
			check.shownDev !== undefined &&
			live.dev === check.shownDev;
		if (check.verified && sameMountInstance) return;
		const { shownDev, devPath } = check;
		// Release our own open directory fd before calling `umount` so our handle cannot cause EBUSY.
		await closeRoot();
		if (!sameMountInstance || shownDev === undefined) {
			throw unverifiedMountChangedError(
				imagePath,
				mountPoint,
				"the mount point changed before rollback, so Atomic did not unmount it",
				devPath,
			);
		}
		const umountTimeout = createTimeoutSignal(LINUX_LOOP_LET_GO_WAIT_MS);
		let umountRes: CommandResult;
		try {
			umountRes = await runLinuxPrivilegedCommand(
				"umount",
				[mountPoint],
				`unmount unverified "${mountPoint}"`,
				umountTimeout.signal,
				"/",
				direct,
			);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw unverifiedMountRemainedError(imagePath, mountPoint, detail, devPath);
		} finally {
			umountTimeout.clear();
		}
		const afterMount = await lstat(mountPoint, { bigint: true }).catch(() => undefined);
		const stillMountedOrUnreadable = await linuxWorktreeMountedForDetach(mountPoint).catch(() => true);
		if (
			umountRes.exitCode === 0 &&
			afterMount !== undefined &&
			afterMount.dev !== shownDev &&
			!stillMountedOrUnreadable
		) {
			throw imageIdentityChangedError(imagePath, mountPoint);
		}
		const detail =
			umountRes.stderr.trim() ||
			umountRes.stdout.trim() ||
			(umountRes.exitCode !== 0
				? `umount exited with status ${umountRes.exitCode}`
				: "mount point could not be confirmed detached");
		throw unverifiedMountRemainedError(imagePath, mountPoint, detail, devPath);
	} finally {
		await closeRoot();
	}
}

const NATIVE_IDENTITY_FAILURE_CODES = new Set(["ESTALE", "ELOOP", "EFTYPE", "ENOENT", "EISDIR", "ENXIO", "ENOTDIR"]);

/**
 * Mounts a Linux worktree image during failed-release recovery against `expectedIdentity`.
 *
 * - When this process already holds effective `CAP_SYS_ADMIN` (`CapEff`), invokes the in-process
 *   native `mountLinuxLoopVerified` binding (fd-pinned `LOOP_CONFIGURE` with `LO_FLAGS_AUTOCLEAR`,
 *   kernel < 5.8 fallback with `LOOP_CLR_FD` on error, mounted onto `/proc/self/fd/<dir_fd>` and
 *   verified by `st_dev` + `mnt_id`). Falls back to direct `mount -o loop` + post-mount verification
 *   without `sudo` only when the native binding is unavailable or reports `fallbackEligible` (for
 *   example no `/dev/loop-control` and no usable visible `/dev/loopN` node, or `ENOSYS`).
 * - When running unprivileged (relying on `sudo -n`), never invokes native code as root and uses
 *   `sudo -n mount -o loop` followed by `verifyOrRollbackMountedLinuxLoop`.
 */
async function mountLinuxVerifiedRecovery(
	imagePath: string,
	mountPoint: string,
	expectedIdentity: FileIdentity,
	signal: AbortSignal | undefined,
	effectiveSysAdmin: boolean,
): Promise<string | undefined> {
	if (effectiveSysAdmin) {
		signal?.throwIfAborted();
		let nativeMount:
			| ((options: {
					readonly imagePath: string;
					readonly mountPoint: string;
					readonly expectedDevice: string;
					readonly expectedInode: string;
			  }) => Promise<{
					readonly mounted: boolean;
					readonly code?: string;
					readonly stage?: string;
					readonly message?: string;
					readonly loopDevice?: string;
					readonly fallbackEligible: boolean;
			  }>)
			| undefined;
		try {
			const binding = loadNativeBlockdiff();
			if (typeof binding.mountLinuxLoopVerified === "function") {
				nativeMount = binding.mountLinuxLoopVerified.bind(binding);
			}
		} catch {
			nativeMount = undefined;
		}
		if (nativeMount !== undefined) {
			const outcome = await nativeMount({
				imagePath,
				mountPoint,
				expectedDevice: expectedIdentity.dev.toString(),
				expectedInode: expectedIdentity.ino.toString(),
			});
			if (outcome.mounted) return outcome.loopDevice;
			if (!outcome.fallbackEligible) {
				const detail = outcome.message?.trim() || outcome.code || "native loop mount failed";
				if (outcome.stage === "post_mount_changed") {
					throw unverifiedMountChangedError(imagePath, mountPoint, detail, outcome.loopDevice);
				}
				if (
					(outcome.stage === "open_image" &&
						outcome.code !== undefined &&
						NATIVE_IDENTITY_FAILURE_CODES.has(outcome.code)) ||
					(outcome.stage === "verify" && outcome.code === "ESTALE")
				) {
					throw imageIdentityChangedError(imagePath, mountPoint);
				}
				if (outcome.stage === "open_mount_point" && (outcome.code === "ELOOP" || outcome.code === "ENOTDIR")) {
					throw new SnapshotError({
						code: "io",
						message: `The mount point "${mountPoint}" is not a real directory (${detail}), so Atomic left the worktree detached`,
						retryable: false,
					});
				}
				if (outcome.stage === "loop_control" && outcome.code === "EBUSY") {
					const refusal = await containerLoopMountRefusal(`mount: failed to setup loop device: ${detail}`);
					if (refusal !== undefined) throw refusal;
					throw new SnapshotError({
						code: "busy",
						message: `Failed to mount "${imagePath}" at "${mountPoint}": ${detail}`,
						retryable: false,
					});
				}
				if (outcome.stage === "mount" && (outcome.code === "EACCES" || outcome.code === "EPERM")) {
					const refusal = await containerLoopMountRefusal(`mount: ${detail}`);
					if (refusal !== undefined) throw refusal;
				}
				if (outcome.stage === "scan" || outcome.stage === "verify") {
					throw new SnapshotError({
						code: "busy",
						message: `Failed to mount "${imagePath}" at "${mountPoint}": ${detail}`,
						retryable: false,
					});
				}
				throw await linuxCommandFailure(`mount "${imagePath}" at "${mountPoint}"`, detail);
			}
		}
		// Privileged direct fallback (without sudo): no usable native loop path or ENOSYS.
		await runLinuxPrivileged(
			"mount",
			["-w", "-o", "loop,nouuid,nosuid,nodev,noatime", imagePath, mountPoint],
			`mount "${imagePath}" at "${mountPoint}"`,
			signal,
			undefined,
			true,
		);
		await verifyOrRollbackMountedLinuxLoop(imagePath, mountPoint, expectedIdentity, signal, true);
		return undefined;
	}
	await runLinuxPrivileged(
		"mount",
		["-w", "-o", "loop,nouuid,nosuid,nodev,noatime", imagePath, mountPoint],
		`mount "${imagePath}" at "${mountPoint}"`,
		signal,
	);
	await verifyOrRollbackMountedLinuxLoop(imagePath, mountPoint, expectedIdentity, signal);
	return undefined;
}

/** The exit status of the check's root shell when it set up a loop device and couldn't free it; it prints the device. */
const LINUX_CHECK_LOOP_LEFT = 5;

/**
 * The privileged shell of a Linux read-only check, given the image (`$1`), the folder (`$2`) and the loop identity the
 * image must have (`$3`, see `loopIdentity`). It sets up a read-only loop device for the image and, while it holds the
 * device open, asks Linux to free it (`losetup --detach` on a device in use only marks it to be freed once the last
 * user lets go): from then on, the device goes away when the shell ends unless it is mounted, and with the unmount
 * when it is. Only then does the shell mount it read-only as XFS (without `norecovery`), and only when it reads that
 * file. It prints the device's identity; it fails when the device reads another file, when the mount fails, or when
 * Linux won't free the device later, which it then frees at once, or prints and exits with `LINUX_CHECK_LOOP_LEFT`
 * when it can't. Stop signals are ignored throughout, here and in the tools it runs, so a stop can't leave a device set
 * up with nothing to free it: the caller undoes the mount when it was stopped. Its tools come only from
 * `LINUX_SYSTEM_PATH`.
 */
const LINUX_READ_ONLY_CHECK_ATTACH = [
	"trap '' HUP INT TERM",
	`PATH=${LINUX_SYSTEM_PATH}`,
	"export PATH",
	'dev=$(losetup --find --show --read-only -- "$1") || exit 1',
	'if ! command exec 4<"$dev" || ! losetup --detach "$dev"; then',
	"\texec 4<&-",
	'\tlosetup --detach "$dev" && { echo "Linux would not free the loop device $dev once the check ends, so it was freed at once." >&2; exit 4; }',
	'\techo "Neither request to free it went through." >&2',
	'\techo "$dev"',
	`\texit ${LINUX_CHECK_LOOP_LEFT}`,
	"fi",
	'id=$(losetup --list --noheadings --raw --output BACK-MAJ:MIN,BACK-INO,RO "$dev")',
	'if [ "$(echo $id)" != "$3" ]; then echo "The loop device reads another file: $id" >&2; exit 3; fi',
	'mount -t xfs -o ro,nouuid,nosuid,nodev,noexec "$dev" "$2" || exit',
	'echo "$id"',
].join("\n");

/** Undoes the octal escapes `/proc/self/mountinfo` writes for spaces, tabs, newlines and backslashes in paths. */
function unescapeMountInfoPath(path: string): string {
	return path.replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/** One disk image `hdiutil info -plist` lists as attached (see `attachedDiskImages`). */
export interface AttachedDiskImage {
	readonly imagePath: string;
	/** Its devices, the whole disk first. */
	readonly devices: string[];
	/** The folders its volumes are mounted at. */
	readonly mountPoints: string[];
	/** Its own `writeable`, when its entry says it. */
	readonly writeable?: boolean;
}

/**
 * The disk images `hdiutil info -plist` lists as attached, each read from its own entry in `images`: `image-path`, the
 * `dev-entry` and `mount-point` of each of its `system-entities`, and `writeable`. `undefined` when the listing isn't
 * one Atomic can read in whole: not a property list, an entry that doesn't name its file, or a value of the wrong kind.
 */
export function attachedDiskImages(plist: string): AttachedDiskImage[] | undefined {
	const listing = parsePlistXml(plist);
	const images = isPlistDict(listing) && Object.hasOwn(listing, "images") ? listing.images : undefined;
	if (!Array.isArray(images)) return undefined;
	const read: AttachedDiskImage[] = [];
	for (const image of images) {
		if (!isPlistDict(image)) return undefined;
		const imagePath = Object.hasOwn(image, "image-path") ? image["image-path"] : undefined;
		const entities = Object.hasOwn(image, "system-entities") ? image["system-entities"] : [];
		const writeable = Object.hasOwn(image, "writeable") ? image.writeable : undefined;
		if (typeof imagePath !== "string" || imagePath === "" || !Array.isArray(entities)) return undefined;
		if (writeable !== undefined && typeof writeable !== "boolean") return undefined;
		const devices: string[] = [];
		const mountPoints: string[] = [];
		for (const entity of entities) {
			if (!isPlistDict(entity)) return undefined;
			for (const [key, into] of [
				["dev-entry", devices],
				["mount-point", mountPoints],
			] as const) {
				if (!Object.hasOwn(entity, key)) continue;
				const value = entity[key];
				if (typeof value !== "string") return undefined;
				into.push(value);
			}
		}
		read.push({ imagePath, devices, mountPoints, ...(writeable !== undefined ? { writeable } : {}) });
	}
	return read;
}

/**
 * Why `detachLeftoverReadOnlyCopy` left something attached. `detachable` only when it is the restore's own read-only
 * copy, identified as such, that couldn't be detached: then detaching it by hand is the way out. Anything else (another
 * image, a writable attach, a state that can't be read) is only to be looked at.
 */
export class LeftoverCopyRefusal extends Error {
	readonly detachable: boolean;

	constructor(message: string, detachable: boolean) {
		super(message);
		this.name = "LeftoverCopyRefusal";
		this.detachable = detachable;
	}
}

/** The command a person runs to see what is attached at `folder`, or as `imagePath`, without changing anything. */
export function inspectCopyCommand(
	folder: string,
	imagePath: string,
	platform: NodeJS.Platform = process.platform,
): string {
	if (platform === "darwin") return "hdiutil info";
	if (platform === "win32") return `Get-DiskImage -ImagePath ${quoteShellWord(imagePath, platform)} | Get-Disk`;
	return `findmnt ${quoteShellWord(folder, platform)}`;
}

/** The command a person runs to detach a copy Atomic left attached at `folder` from `imagePath`. */
export function detachCopyCommand(
	folder: string,
	imagePath: string,
	platform: NodeJS.Platform = process.platform,
): string {
	if (platform === "darwin") return `hdiutil detach ${quoteShellWord(folder, platform)}`;
	if (platform === "win32") return `Dismount-DiskImage -ImagePath ${quoteShellWord(imagePath, platform)}`;
	return `sudo umount ${quoteShellWord(folder, platform)}`;
}

/**
 * PowerShell that detaches a read-only copy a restore of files attached at `folder` on Windows: checks again that the
 * image has one record, attached, on one disk Windows reports read-only (`WRITABLE`, exit 3, or `UNVERIFIED`, exit 4,
 * otherwise, and nothing changes; any other failure of that check fails before `VERIFIED` is printed), prints
 * `VERIFIED`, removes the folder's mount of that disk, detaches the image, and fails unless Windows then reports the
 * image detached. Only the copy's own disk is touched.
 */
function windowsDetachCopyScript(imagePath: string, folder: string): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		`$img = ${powershellLiteral(imagePath)}`,
		`$mp = ${powershellLiteral(windowsFolder(folder))}`,
		// Checked again here, right before anything changes: one image record, attached, on one disk Windows reports
		// read-only.
		"$imgs = @(Get-DiskImage -ImagePath $img)",
		"if ($imgs.Count -ne 1 -or $imgs[0].Attached -isnot [bool] -or -not $imgs[0].Attached) { Write-Output 'UNVERIFIED'; exit 4 }",
		"$disks = @($imgs[0] | Get-Disk)",
		"if ($disks.Count -ne 1 -or $disks[0].IsReadOnly -isnot [bool]) { Write-Output 'UNVERIFIED'; exit 4 }",
		"if (-not $disks[0].IsReadOnly) { Write-Output 'WRITABLE'; exit 3 }",
		// From here on it is the copy, attached read-only: a failure says so with `VERIFIED` before it.
		"Write-Output 'VERIFIED'",
		"foreach ($part in @(Get-Partition -DiskNumber $disks[0].Number -ErrorAction SilentlyContinue)) { if (@($part.AccessPaths) -icontains $mp) { Remove-PartitionAccessPath -InputObject $part -AccessPath $mp -ErrorAction SilentlyContinue } }",
		"Dismount-DiskImage -ImagePath $img | Out-Null",
		// Detached only when Windows says so of the image itself.
		"$after = (Get-DiskImage -ImagePath $img).Attached",
		"if ($after -isnot [bool] -or $after) { throw ('The copy is still attached, or Windows does not say it is detached: ' + $img) }",
	].join("; ");
}

/**
 * Detaches the read-only copy of `imagePath` that `attachImageReadOnly` attached at `folder` and that is still
 * attached because the process that attached it ended first. Returns whether it detached one; nothing happens when
 * nothing is attached there. Anything else attached there, or a `folder` that is a link, is refused (an error saying
 * so) rather than detached:
 *
 * - Linux: exactly one read-only file system mounted at the folder, from a loop device backed by `imagePath`.
 * - macOS: `hdiutil info` shows `imagePath` attached once, read-only (`writeable` false), and nothing else is mounted
 *   at the folder.
 * - Windows: Windows lists `imagePath` as attached, read-only; the folder's mount of it is removed, then the image
 *   detached, and Windows must then list it as detached. A state Windows doesn't report as true or false is refused.
 */
export async function detachLeftoverReadOnlyCopy(
	folder: string,
	imagePath: string,
	format: WorktreeImageFormat,
): Promise<boolean> {
	// Only a folder that isn't there is nothing to detach: one that can't be looked at may hold a copy.
	const here = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (here === undefined) return false;
	const refuse = (what: string, detachable = false): never => {
		throw new LeftoverCopyRefusal(`"${folder}" ${what}, so Atomic leaves it attached.`, detachable);
	};
	if (!here.isDirectory()) refuse("isn't a plain folder");
	const image = await lstat(imagePath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (image !== undefined && !image.isFile()) refuse(`has a link, not a copy file, at "${imagePath}" beside it`);
	const mountPoint = join(await realpath(dirname(folder)), basename(folder));
	const expectedImage = join(await realpath(dirname(imagePath)), basename(imagePath));
	if (format === "apfs-sparseimage") {
		const info = await runCommandAsync("hdiutil", ["info", "-plist"]);
		if (info.exitCode !== 0) refuse(`can't be checked (hdiutil info: ${info.stderr.trim() || info.stdout.trim()})`);
		const images =
			attachedDiskImages(info.stdout) ?? refuse("can't be checked (hdiutil info lists something Atomic can't read)");
		const matches = images.filter(
			(attached) => attached.imagePath === imagePath || attached.imagePath === expectedImage,
		);
		const other = images.find(
			(attached) =>
				!matches.includes(attached) &&
				(attached.mountPoints.includes(mountPoint) || attached.mountPoints.includes(folder)),
		);
		if (other !== undefined) refuse(`holds "${other.imagePath}", not the copy a restore attached there`);
		if (matches.length === 0) return false;
		if (matches.length > 1) refuse("can't be checked (hdiutil lists the copy attached more than once)");
		const ours = matches[0]!;
		// A copy a restore attached is read-only; one attached writable is something else, left as it is.
		if (ours.writeable === true) refuse("is attached writable, not as a read-only copy");
		if (ours.writeable !== false) refuse("can't be checked (hdiutil doesn't say whether it is attached read-only)");
		// The whole disk, so every volume of the copy goes.
		const device = ours.devices[0] ?? ours.mountPoints[0];
		if (device === undefined) refuse("shows the copy attached without a device to detach");
		const detached = await runCommandAsync("hdiutil", ["detach", device!]);
		if (detached.exitCode !== 0) {
			const forced = await runCommandAsync("hdiutil", ["detach", "-force", device!]);
			if (forced.exitCode !== 0) {
				refuse(`couldn't be detached (${forced.stderr.trim() || forced.stdout.trim()})`, true);
			}
		}
		return true;
	}
	if (format === "vhdx-ntfs") {
		const powershell = (script: string) =>
			runCommandAsync("powershell.exe", [
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-Command",
				script,
			]);
		// A lookup that fails is not "not attached": only a definite answer counts.
		const state = await powershell(
			`$ErrorActionPreference = 'Stop'; $img = ${powershellLiteral(imagePath)}; if (-not (Test-Path -LiteralPath $img)) { 'MISSING' } else { $a = (Get-DiskImage -ImagePath $img).Attached; if ($a -isnot [bool]) { 'UNKNOWN' } elseif (-not $a) { 'DETACHED' } elseif ((Get-DiskImage -ImagePath $img | Get-Disk).IsReadOnly -eq $true) { 'ATTACHED' } else { 'WRITABLE' } }`,
		);
		const answer = state.stdout.trim().split(/\r?\n/u).at(-1);
		// A copy a restore attached is read-only; one attached writable is something else, left as it is.
		if (state.exitCode === 0 && answer === "WRITABLE") refuse("is attached writable, not as a read-only copy");
		if (state.exitCode !== 0 || (answer !== "ATTACHED" && answer !== "DETACHED" && answer !== "MISSING")) {
			refuse(`can't be checked (${state.stderr.trim() || state.stdout.trim() || `exit ${state.exitCode}`})`);
		}
		if (answer !== "ATTACHED") return false;
		const detached = await powershell(windowsDetachCopyScript(imagePath, folder));
		const said = detached.stdout.trim().split(/\r?\n/u);
		if (detached.exitCode === 3 && said.at(-1) === "WRITABLE")
			refuse("is attached writable, not as a read-only copy");
		if (detached.exitCode !== 0 && !said.includes("VERIFIED")) {
			// The check before anything changed didn't finish: nothing is known to be the copy.
			refuse(
				`can't be checked (${detached.exitCode === 4 ? "Windows doesn't say plainly that it is the copy, attached read-only" : detached.stderr.trim() || detached.stdout.trim() || `exit ${detached.exitCode}`})`,
			);
		}
		if (detached.exitCode !== 0) {
			refuse(`couldn't be detached (${detached.stderr.trim() || detached.stdout.trim()})`, true);
		}
		return true;
	}
	const mounts = (await readFile("/proc/self/mountinfo", "utf8"))
		.split("\n")
		.map((line) => line.split(" "))
		.filter((fields) => fields.length > 4 && unescapeMountInfoPath(fields[4]!) === mountPoint);
	if (mounts.length === 0) return false;
	if (mounts.length > 1) refuse("has more than one file system mounted on it");
	const mount = mounts[0]!;
	if (!mount[5]!.split(",").includes("ro")) refuse("is mounted writable, not as a read-only copy");
	const source = mount[mount.indexOf("-") + 2] ?? "";
	const loop = /^\/dev\/(loop\d+)$/u.exec(source)?.[1];
	if (loop === undefined) refuse(`holds "${source}", not a restore's copy`);
	if (image === undefined) refuse(`has no copy file "${imagePath}" beside it`);
	const backing = (await readFile(`/sys/block/${loop}/loop/backing_file`, "utf8").catch(() => "")).trim();
	if (backing !== expectedImage && backing !== `${expectedImage} (deleted)`) {
		refuse(`holds "${backing || source}", not the copy "${imagePath}" a restore attached there`);
	}
	await runLinuxPrivileged("umount", [mountPoint], `detach the read-only copy left at "${folder}"`).catch(
		(error: unknown) =>
			refuse(`couldn't be detached (${error instanceof Error ? error.message : String(error)})`, true),
	);
	return true;
}

/**
 * Throws unless `folder` is missing or an ordinary folder with nothing mounted at it: not a link or other reparse
 * point, on the same volume as the folder holding it. Checked right before a folder tree is removed, so a removal never
 * reaches into a mount, whatever a lookup of attached images said.
 */
export async function assertUnmountedFolder(folder: string): Promise<void> {
	const here = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (here === undefined) return;
	if (!here.isDirectory())
		throw new Error(`"${folder}" isn't a plain folder (a link or mount point), so Atomic leaves it.`);
	const [followed, parent] = await Promise.all([stat(folder), stat(dirname(folder))]);
	if (followed.dev !== parent.dev || followed.ino !== here.ino) {
		throw new Error(`"${folder}" has something mounted at it, so Atomic leaves it.`);
	}
}

/** `name (pid N)` for each `HOLDER<tab><pid><tab><name>` line, one per process (the first name found for it). */
function windowsHolders(stdout: string): string[] {
	const byPid = new Map<string, string>();
	for (const line of stdout.split(/\r?\n/u)) {
		if (!line.startsWith("HOLDER\t")) continue;
		const [, pid = "", name = ""] = line.split("\t");
		if (/^\d+$/u.test(pid) && !byPid.has(pid)) byPid.set(pid, `${holderName(name)} (pid ${pid})`);
	}
	return [...byPid.values()];
}

/**
 * PowerShell that positively queries whether `$env:ATOMIC_CHECK_IMAGE` is currently attached (`ATTACHED` or
 * `DETACHED`) via `Get-DiskImage`: keeps the image path strictly as data (never interpolated into PowerShell syntax),
 * requires administrator elevation, requires exactly one record whose `Attached` property is a strict `[bool]`, and
 * fails closed on any CIM/Storage error (never inferring detached from file absence alone).
 */
export function windowsImageAttachmentStateScript(): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		WINDOWS_ADMINISTRATOR_GUARD,
		"$img = $env:ATOMIC_CHECK_IMAGE",
		"if (-not $img) { throw 'Missing image path' }",
		"$records = @(Get-DiskImage -ImagePath $img)",
		"if ($records.Count -ne 1) { throw ('Expected one disk image record, got ' + $records.Count + ' for: ' + $img) }",
		"$di = $records[0]",
		"if ($null -eq $di -or -not ($di.Attached -is [bool])) { throw ('Could not determine boolean attach state for: ' + $img) }",
		"if ($di.Attached) { Write-Output 'ATTACHED' } else { Write-Output 'DETACHED' }",
	].join("; ");
}

/**
 * Positively queries Windows for whether `imagePath` is currently attached: returns `"detached"` only on a confirmed
 * `DETACHED` (`Attached` strictly `[bool]` `false` on a single `Get-DiskImage` record), `"attached"` on `ATTACHED`,
 * and `"unknown"` on any elevation failure, ambiguous record count, non-boolean property, CIM error, or unexpected
 * output.
 */
export async function checkWindowsImageAttachmentState(
	imagePath: string,
	signal?: AbortSignal,
	platform: NodeJS.Platform = process.platform,
): Promise<"detached" | "attached" | "unknown"> {
	if (platform !== "win32") return "detached";
	try {
		const res = await runCommandAsync(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-Command",
				`${windowsImageAttachmentStateScript()}; exit 0`,
			],
			{
				env: { ...createChildProcessEnvironment(), ATOMIC_CHECK_IMAGE: imagePath },
				signal,
			},
		);
		if (res.exitCode !== 0) return "unknown";
		const answer = res.stdout.trim().split(/\r?\n/u).at(-1)?.trim() ?? "";
		if (answer === "DETACHED") return "detached";
		if (answer === "ATTACHED") return "attached";
		return "unknown";
	} catch {
		return "unknown";
	}
}

/**
 * Whether the built-in mount of this platform shows the image file `file` at `imagePath` attached nowhere: Windows says
 * it is detached, or no macOS disk image is that file (by device and inode). `false` when that can't be shown, and on
 * Linux, whose loop devices name their file only by a path another name of the same file wouldn't match.
 */
export async function builtInImageDetached(
	imagePath: string,
	format: WorktreeImageFormat,
	file: Pick<BackingFileStatStamp, "dev" | "ino">,
	signal?: AbortSignal,
): Promise<boolean> {
	if (format === "vhdx-ntfs")
		return (await checkWindowsImageAttachmentState(imagePath, signal, "win32")) === "detached";
	if (format === "apfs-sparseimage") return (await macImageAttached(imagePath, file).catch(() => undefined)) === false;
	return false;
}

/**
 * PowerShell that checks a folder shows the volume of the disk attached from `imagePath`, or no volume at all. When
 * it shows another disk's volume it prints `FOREIGN<tab><that disk's image or volume>` and exits with code 7.
 */
export function windowsVerifyMountScript(imagePath: string, mountPoint: string): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		`$img = ${powershellLiteral(imagePath)}`,
		`$mp = ${powershellLiteral(windowsFolder(mountPoint))}`,
		`Add-Type -TypeDefinition ${powershellLiteral(WINDOWS_MOUNT_POINT_HELPER_SOURCE)}`,
		"$shown = [AtomicMountPoint]::VolumeAt($mp)",
		"if (-not $shown) { exit 0 }",
		"$part = Get-Partition | Where-Object { $_.AccessPaths -icontains $shown } | Select-Object -First 1",
		"$location = if ($part) { (Get-Disk -Number $part.DiskNumber).Location } else { '' }",
		"if (-not $location -or [System.IO.Path]::GetFullPath($location) -ine [System.IO.Path]::GetFullPath($img)) { Write-Output ('FOREIGN' + [char]9 + $(if ($location) { $location } else { $shown })); exit 7 }",
	].join("; ");
}

/** The line each refusal of a Windows mount script writes before it exits with that refusal's code. */
const WINDOWS_MOUNT_REFUSAL_TAGS: ReadonlyMap<number, string> = new Map([
	[WINDOWS_MOUNT_CLASH, "CLASH"],
	[WINDOWS_MOUNT_IDENTITY, "IDENTITY"],
	[WINDOWS_MOUNT_FOREIGN, "FOREIGN"],
	[WINDOWS_MOUNT_NOT_MOUNT_POINT, "LINK"],
]);

/**
 * A refusal from a Windows mount script, as a typed error that says what happened and the fix. A refusal is its exit
 * code together with its tag line; an exit code alone is an ordinary failure, reported with what PowerShell printed.
 */
function windowsMountRefusal(
	exitCode: number,
	stdout: string,
	context: { readonly imagePath: string; readonly mountPoint: string },
): SnapshotError | undefined {
	const tag = WINDOWS_MOUNT_REFUSAL_TAGS.get(exitCode);
	const tagged = stdout
		.split(/\r?\n/u)
		.map((line) => line.split("\t"))
		.find(([lineTag]) => lineTag === tag);
	if (tagged === undefined) return undefined;
	const detail = tagged[1]?.trim() ?? "";
	const { imagePath, mountPoint } = context;
	let message: string | undefined;
	if (exitCode === WINDOWS_MOUNT_CLASH) {
		message =
			`Can't attach the worktree image "${imagePath}": the attached disk image "${detail}" has the same disk identity, ` +
			"so Windows would show one image's files in the other's folder. They are copies of the same snapshot chain. " +
			"Close the session that uses the other worktree (its save detaches it), then try again; to use both at once, fork one into a new chain with `atomic snapshots fork`.";
	} else if (exitCode === WINDOWS_MOUNT_IDENTITY) {
		message =
			`Can't attach the worktree image "${imagePath}": Windows reports its partition as ${detail}, not the partition the image file holds. Nothing was mounted at "${mountPoint}". ` +
			"Detach any other copy of this image (Get-DiskImage, Dismount-DiskImage in an administrator shell) and run the command again; if it happens again, restore the chain into a new folder with `atomic snapshots restore --chain CHAIN_ID --into DIR`.";
	} else if (exitCode === WINDOWS_MOUNT_FOREIGN) {
		message =
			`The folder "${mountPoint}" shows another disk's volume (${detail || "unknown"}), not this worktree's image "${imagePath}". ` +
			`Atomic didn't attach or save anything there. Check that volume for edits made in the folder, then remove the mount point in an administrator shell (mountvol "${windowsFolder(mountPoint)}" /D) and try again.`;
	} else if (exitCode === WINDOWS_MOUNT_NOT_MOUNT_POINT) {
		message = `"${mountPoint}" is a link (${detail || "not a volume mount point"}), not a folder Atomic can attach a worktree image at. Remove the link or choose another folder.`;
	}
	return message === undefined ? undefined : new SnapshotError({ code: "mount-mismatch", message, retryable: false });
}

/**
 * Gives a worktree image the disk identity of its chain before it is attached (Windows VHDX images only; other formats
 * mount by path and keep theirs): two chains never share an identity, and every image of one chain carries the same
 * one; without a chain it gets a fresh random identity. Call it only after the image's bytes were checked against
 * what they should be: it changes the identity fields. A staged copy whose VHDX log is still pending (a generation saved
 * through a shadow copy of the attached image) has its log played back first ({@link playBackStagedImageLog}).
 */
export async function assignWorktreeImageIdentity(options: {
	readonly imagePath: string;
	readonly format: WorktreeImageFormat;
	readonly chain?: string;
	/** A stop before a staged copy's log play-back starts it nothing. */
	readonly signal?: AbortSignal;
}): Promise<void> {
	if (options.format !== "vhdx-ntfs") return;
	await playBackStagedImageLog(options.imagePath, options.signal);
	await setVhdxIdentity(
		options.imagePath,
		options.chain !== undefined ? chainVhdxIdentity(options.chain) : randomVhdxIdentity(),
	);
}

/** Makes `mountPoint` ready to mount at: the controller's own preparation when it has one, otherwise the folder. */
export async function prepareMountFolder(controller: SnapshotMountController, mountPoint: string): Promise<void> {
	if (typeof controller.prepareMountPoint === "function") await controller.prepareMountPoint(mountPoint);
	else await mkdir(mountPoint, { recursive: true });
	await keepBareFolderUnwritable(controller, mountPoint);
}

/** Atomic's own mount controllers: what they mount covers the folder it is mounted at. */
const ownControllers = new WeakSet<SnapshotMountController>();

/**
 * What a person reads when a save found files written into the worktree's folder while it had the image detached
 * (`writtenWhileDetached` on its report): where they are, that saves don't include them, and how to reach them.
 */
export function writtenWhileDetachedNotice(
	written: SnapshotWrittenWhileDetached,
	platform: NodeJS.Platform = process.platform,
): string {
	const named = (entries: readonly string[]) =>
		entries.slice(0, 5).join(", ") + (entries.length > 5 ? `, and ${entries.length - 5} more` : "");
	/** How to reach what is under the worktree's mount: leave it, unmount it, ..., then mount it again. */
	const reach = (folder: string, step: string) => {
		const unmount =
			platform === "darwin"
				? `hdiutil detach ${quoteShellWord(folder, platform)}`
				: platform === "win32"
					? undefined
					: `sudo umount ${quoteShellWord(folder, platform)}`;
		const remount = commandInFolder(
			dirname(folder),
			`atomic snapshots restore --into ${quoteShellWord(folder, platform)}`,
			platform,
		);
		return `leave the worktree, unmount it${unmount ? ` (\`${unmount}\`)` : ""}, ${step}, then mount it again with \`${remount}\`.`;
	};
	const parts: string[] = [];
	if (written.keptIn !== undefined || written.leftUnderMount !== undefined) {
		parts.push(
			"Files were written into the worktree's folder while the save had the worktree detached, where mounting it again would have hidden them.",
		);
	}
	if (written.keptIn !== undefined) {
		const { folder, entries } = written.keptIn;
		const look =
			platform === "win32"
				? `Get-ChildItem -Force -LiteralPath ${quoteShellWord(folder, platform)}`
				: `ls -la ${quoteShellWord(folder, platform)}`;
		parts.push(
			`They are kept in "${folder}", not in the worktree, so saves don't include them: ${named(entries)}. Look at them with \`${look}\`, and move what you want to keep into the worktree.`,
		);
	}
	if (written.leftUnderMount !== undefined) {
		const { folder, entries } = written.leftUnderMount;
		parts.push(
			`These couldn't be taken out and are hidden under the worktree at "${folder}": ${named(entries)}. To reach them, ${reach(folder, `move them out of "${folder}"`)}`,
		);
	}
	if (written.unchecked !== undefined) {
		const { folder, reason } = written.unchecked;
		parts.push(
			`Atomic couldn't check the folder under the worktree at "${folder}" for files written just before it was mounted again (${reason}). If a program wrote into "${folder}" during the save, ${reach(folder, `look in "${folder}" and move what you find out of it`)}`,
		);
	}
	return parts.join(" ");
}

/**
 * The mode of a worktree's folder underneath its image, which `mountPoint` shows while the image is detached: its owner
 * can't add to it.
 */
export const BARE_FOLDER_MODE = 0o500;

/**
 * Keeps the folder underneath a worktree (what its folder shows while its image is detached, as for a save) from
 * taking new files: a program writing into the worktree by path while it is detached then fails with `EACCES`, instead
 * of writing where mounting the image again would hide it. Only for a folder nothing is mounted at, with Atomic's own
 * controllers (another controller's mount may not cover the folder); on macOS and Linux; best effort (a folder this
 * user doesn't own keeps its mode).
 */
async function keepBareFolderUnwritable(controller: SnapshotMountController, mountPoint: string): Promise<void> {
	if (process.platform === "win32" || !ownControllers.has(controller)) return;
	await chmod(mountPoint, BARE_FOLDER_MODE).catch(() => {});
}

/** How many times a save sets aside what it finds in the bare folder before it gives up mounting over it. */
const SET_ASIDE_PASSES = 5;

/**
 * Moves the entries `names` of `folder` (the folder under the mount, by its path or through a handle) into `aside`, on
 * the same disk. Taking entries out of a folder needs write access to it; its mode goes back right after. Returns the
 * names that couldn't be moved.
 */
async function moveEntriesAside(folder: string, names: readonly string[], aside: string): Promise<string[]> {
	const mode = (await stat(folder)).mode & 0o777;
	await chmod(folder, mode | 0o700).catch(() => {});
	const stuck: string[] = [];
	try {
		for (const name of names) {
			await rename(join(folder, name), join(aside, name)).catch(() => stuck.push(name));
		}
	} finally {
		await chmod(folder, mode).catch(() => {});
	}
	return stuck;
}

/**
 * The folder next to a worktree that keeps what a save found written into the worktree's folder while it was
 * detached: new, with a name nobody can guess, and only this user's (`top`), with one new subfolder (`1`, `2`, ...)
 * per look, so an entry found again on a later look never replaces the one found earlier.
 */
interface AsideFolders {
	readonly top: string;
	readonly passes: readonly string[];
}

/** `aside` with a new subfolder for one more look (and `aside` made first, when there is none yet). */
async function withAsidePass(
	mountPoint: string,
	aside: AsideFolders | undefined,
): Promise<{ readonly aside: AsideFolders; readonly pass: string }> {
	const top =
		aside?.top ?? (await mkdtemp(join(dirname(mountPoint), `.${basename(mountPoint)}.written-while-detached-`)));
	const pass = join(top, String((aside?.passes.length ?? 0) + 1));
	await mkdir(pass, { mode: 0o700 });
	return { aside: { top, passes: [...(aside?.passes ?? []), pass] }, pass };
}

/**
 * Takes the entries `names` out of `folder` (the folder under the mount, by its path or through a handle) into `pass`:
 * moves each one, or copies it when it can't be moved. Returns the names still in `folder`.
 */
async function takeOut(folder: string, names: readonly string[], pass: string): Promise<string[]> {
	const left: string[] = [];
	for (const name of await moveEntriesAside(folder, names, pass)) {
		await cp(join(folder, name), join(pass, name), {
			recursive: true,
			preserveTimestamps: true,
			verbatimSymlinks: true,
			errorOnExist: true,
			force: false,
		}).catch(() => {});
		left.push(name);
	}
	return left;
}

/** What a save took out of the folder under a worktree before mounting it again, and what it had to leave there. */
interface TakenOut {
	readonly aside?: AsideFolders;
	readonly left: readonly string[];
	/** Set when new entries kept showing up until the last look: the image must not be mounted over that folder. */
	readonly stillWritten?: true;
	/** Why the folder under the mount couldn't be checked after mounting, when it couldn't. */
	readonly unchecked?: string;
}

/**
 * Takes what was written into `mountPoint`'s bare folder while its image was detached out into the folder next to it
 * (see `takeOut`), looking again until no new entry shows up (a write can land while it looks). When new entries keep
 * showing up, it stops looking and says so (`stillWritten`): the image must not be mounted over that folder.
 */
async function setAsideBareEntries(mountPoint: string): Promise<TakenOut> {
	let aside: AsideFolders | undefined;
	const left = new Set<string>();
	for (let look = 0; look < SET_ASIDE_PASSES; look++) {
		const names = (
			await readdir(mountPoint).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return [];
				throw error;
			})
		)
			.filter((name) => !left.has(name))
			.sort();
		if (names.length === 0) return { ...(aside ? { aside } : {}), left: [...left] };
		const next = await withAsidePass(mountPoint, aside);
		aside = next.aside;
		for (const name of await takeOut(mountPoint, names, next.pass)) left.add(name);
	}
	return { ...(aside ? { aside } : {}), left: [...left], stillWritten: true };
}

/**
 * After the image is mounted again, takes what is under the mount (`under`: the folder under it, reached through a
 * handle opened before mounting) out into the folder next to the worktree, as one more look: a write that landed
 * between the last look and the mount.
 */
async function setAsideLateEntries(under: string, mountPoint: string, taken: TakenOut): Promise<TakenOut> {
	const known = new Set(taken.left);
	let listed: string[];
	try {
		listed = await readdir(under);
	} catch (error) {
		return { ...taken, unchecked: error instanceof Error ? error.message : String(error) };
	}
	const names = listed.filter((name) => !known.has(name)).sort();
	if (names.length === 0) return taken;
	const next = await withAsidePass(mountPoint, taken.aside);
	return { aside: next.aside, left: [...taken.left, ...(await takeOut(under, names, next.pass))] };
}

/**
 * Mounts the worktree image again after a save detached it, hiding nothing silently. When the detach showed the folder
 * under the mount (`bareFolder`, see `detachForDiff`), what was written there meanwhile is taken out into a new folder
 * next to the worktree first (see `setAsideBareEntries`, and on Linux `setAsideLateEntries` right after the mount); it
 * is reported, with what had to stay under the mount, and never put into the worktree. Otherwise (a controller whose
 * mount doesn't cover the folder, or a detach Atomic didn't watch) it only mounts.
 */
async function mountKeepingDetachedWrites(
	controller: SnapshotMountController,
	context: SnapshotCheckpointContext,
	bareFolder: boolean,
	afterMount?: (mountDelta: WindowsMountAttemptDelta | undefined) => Promise<void>,
	expectedIdentity?: FileIdentity,
): Promise<SnapshotWrittenWhileDetached | undefined> {
	const bare =
		bareFolder && typeof controller.isMounted === "function" && !(await controller.isMounted(context.mountPoint));
	let taken: TakenOut = bare ? await setAsideBareEntries(context.mountPoint) : { left: [] };
	if (taken.stillWritten) {
		const inFolder = (await readdir(context.mountPoint).catch(() => [])).sort();
		throw folderInUseError(context, await reportTakenOut(taken, context.mountPoint), inFolder, undefined, {
			stillWritten: true,
		});
	}
	// Through a handle opened before mounting, Linux still lists the folder under the mount afterwards: what was
	// written there between the last look and the mount is taken out then, instead of staying hidden.
	const under =
		bare && process.platform === "linux"
			? await open(context.mountPoint, "r").catch((error: unknown) => {
					taken = { ...taken, unchecked: error instanceof Error ? error.message : String(error) };
					return undefined;
				})
			: undefined;
	let verifiedMountHandle: FileHandle | undefined;
	try {
		const mountCtx: SnapshotMountContext = { ...context, signal: undefined };
		if (expectedIdentity !== undefined && process.platform === "linux" && builtInLinuxControllers.has(controller)) {
			verifiedMountHandle = await openVerifiedLinuxImage(
				context.imagePath,
				expectedIdentity,
				context.mountPoint,
				fsConstants.O_RDONLY,
			);
			verifiedLinuxMountIdentity.set(mountCtx, expectedIdentity);
		}
		if (afterMount !== undefined) deferWindowsMountCwdRestore(mountCtx);
		await controller.mount(mountCtx);
		await afterMount?.(getWindowsMountReceipt(mountCtx));
		if (afterMount !== undefined) completeWindowsMountCwdRestore(mountCtx);
		if (under !== undefined && (await controller.isMounted?.(context.mountPoint))) {
			taken = await setAsideLateEntries(`/proc/self/fd/${under.fd}`, context.mountPoint, taken);
		}
	} catch (error) {
		// The mount failed: what was taken out is still reported, with the failure.
		const written = await reportTakenOut(taken, context.mountPoint);
		// Windows mounts a volume only at an empty folder: say plainly what is in the way.
		if (bare && process.platform === "win32") {
			const inFolder = (await readdir(context.mountPoint).catch(() => [])).sort();
			if (inFolder.length > 0) throw folderInUseError(context, written, inFolder, error);
		}
		if (written !== undefined && error instanceof Error) writtenBeforeFailedMount.set(error, written);
		throw error;
	} finally {
		await verifiedMountHandle?.close().catch(() => {});
		await under?.close();
	}
	return reportTakenOut(taken, context.mountPoint);
}

/** What a save had taken out of the folder under the worktree when mounting the worktree again then failed. */
const writtenBeforeFailedMount = new WeakMap<Error, SnapshotWrittenWhileDetached>();

/** The first line of `error`'s message, short enough to sit in a sentence; the whole error stays the cause. */
function shortReason(error: unknown): string {
	const line = (error instanceof Error ? error.message : String(error)).split(/\r?\n/u)[0]!.trim();
	return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * What a person reads when a save detached the worktree, compared it with its last save (`after` "diff") or copied its
 * image to compare later (`after` "clone"), and couldn't mount it again (`reason` says why, briefly): nothing was
 * saved, every change is in the image, what the folder is meanwhile, and the commands that mount the worktree again,
 * keeping its unsaved changes, and save it.
 */
function notMountedAgainMessage(
	context: SnapshotCheckpointContext,
	reason: string,
	written?: SnapshotWrittenWhileDetached,
	after: "diff" | "clone" = "diff",
): string {
	const folder = context.mountPoint;
	const mountAgain = commandInFolder(
		dirname(folder),
		`atomic snapshots restore --chain ${quoteShellWord(context.chain)} --into ${quoteShellWord(folder)}`,
	);
	return (
		`Nothing was saved: Atomic ${after === "clone" ? "copied the worktree's image" : "compared the worktree with its last save"}, but its image "${context.imagePath}" didn't come back at "${folder}" (${reason}). ` +
		"Every change is still in the image. " +
		(written !== undefined ? `${writtenWhileDetachedNotice(written)} ` : "") +
		`Until it's mounted again, "${folder}" isn't your worktree: files written there aren't saved, and mounting the image hides them, so move aside anything written there since. ` +
		`Mount it again with \`${mountAgain}\`, which keeps every unsaved change, then run \`atomic snapshots save --worktree ${quoteShellWord(folder)}\`.`
	);
}

/** Refusals to mount a worktree on Windows because something wrote into its folder while a save had it detached. */
const folderInUseRefusals = new WeakSet<SnapshotError>();

/**
 * Why the worktree image wasn't mounted again at a folder that isn't empty (`inFolder` is what is there): Windows
 * refused it, or something kept writing there (`stillWritten`). In plain words: what is in the way, where the save
 * kept what it took out earlier, and how to mount it again.
 */
function folderInUseError(
	context: SnapshotCheckpointContext,
	written: SnapshotWrittenWhileDetached | undefined,
	inFolder: readonly string[],
	cause: unknown,
	options: { readonly stillWritten?: boolean } = {},
): SnapshotError {
	const folder = context.mountPoint;
	const named = inFolder.slice(0, 5).join(", ") + (inFolder.length > 5 ? `, and ${inFolder.length - 5} more` : "");
	const error = new SnapshotError({
		code: "not-mounted",
		message:
			(options.stillWritten
				? `Something kept writing into "${folder}" while the save had the worktree detached, so Atomic didn't mount the worktree over it. `
				: `Something wrote into "${folder}" while the save had the worktree detached, so Windows won't mount the worktree there. `) +
			(written?.keptIn
				? `Atomic kept what it found in "${written.keptIn.folder}"; these are still in "${folder}": ${named}. `
				: `These are in "${folder}": ${named}. `) +
			`Stop the program writing into "${folder}", move everything in it aside, then run ${mountAgainCommand(context)}. The worktree image still holds every change.`,
		retryable: false,
		cause,
	});
	folderInUseRefusals.add(error);
	return error;
}

/** `writtenWhileDetached` for what a save took out of the folder under the worktree at `mountPoint`, if anything. */
async function reportTakenOut(taken: TakenOut, mountPoint: string): Promise<SnapshotWrittenWhileDetached | undefined> {
	const { aside, left, unchecked } = taken;
	if (aside === undefined && left.length === 0 && unchecked === undefined) return undefined;
	let keptIn: SnapshotWrittenWhileDetached["keptIn"];
	if (aside !== undefined) {
		// With one look, entries are named inside its subfolder; with several, by subfolder and name, in look order.
		const single = aside.passes.length === 1;
		const entries = await Promise.all(
			aside.passes.map(async (pass, look) =>
				(await readdir(pass)).sort().map((name) => (single ? name : `${look + 1}/${name}`)),
			),
		);
		keptIn = { folder: single ? aside.passes[0]! : aside.top, entries: entries.flat() };
	}
	return {
		...(keptIn !== undefined ? { keptIn } : {}),
		...(left.length > 0 ? { leftUnderMount: { folder: mountPoint, entries: left } } : {}),
		...(unchecked !== undefined ? { unchecked: { folder: mountPoint, reason: unchecked } } : {}),
	};
}

/** Windows' refusals to detach a worktree that something uses without Windows naming any program. */
const unnamedHolderRefusals = new WeakSet<SnapshotError>();

/**
 * Whether `error` is Windows' refusal to detach a worktree that something is using without Windows naming it: a
 * program whose current folder is inside the worktree, or one that watches a folder in it.
 */
export function isUnnamedHolderRefusal(error: unknown): boolean {
	return error instanceof SnapshotError && unnamedHolderRefusals.has(error);
}

/**
 * `no-quick-copy` refusals of the macOS controller's `checkpoint` after which only a save that may detach the worktree
 * (the one that ends a session) detaches it, as after its other failed clones; a turn-end save fails instead. Other
 * `no-quick-copy` refusals (Windows without a shadow copy, a macOS folder that can't clone) detach as saves did before
 * such checkpoints. One here: a macOS worktree whose record doesn't identify its image.
 */
const refusalsKeepingTheWorktree = new WeakSet<SnapshotError>();

/**
 * PowerShell for the partitions Windows lists, read through CIM from the class `Get-Partition` returns. Loading the
 * Storage module that holds `Get-Partition`, `Get-Volume` and `Get-Disk` takes Windows about a second, while the same
 * classes read through CIM answer in about a fifth of that.
 */
const WINDOWS_PARTITIONS = "@(Get-CimInstance -Namespace root/Microsoft/Windows/Storage -ClassName MSFT_Partition)";

/**
 * PowerShell lines that find the local volume holding the file or folder in `$target`: the partition whose folder or
 * drive (an access path) is the longest one `$target` starts with, so a volume mounted in a folder of another drive
 * counts as itself, never as the drive around it. They set `$hostVolume` (that volume), `$volumeRoot` (its folder,
 * ending in `\`) and `$relative` (the path of `$target` inside it). Where that volume can't be named for certain (none,
 * a link or another mounted folder between it and `$target`, or `$target` itself a link), or isn't a fixed NTFS or
 * ReFS volume, they run `unavailable` with the reason in `$reason`.
 */
function windowsTargetVolumeLines(unavailable: string): string[] {
	return [
		"$full = [System.IO.Path]::GetFullPath($target)",
		"$best = $null",
		`foreach ($p in ${WINDOWS_PARTITIONS}) { foreach ($a in @($p.AccessPaths)) { if ($a -match '^[A-Za-z]:\\\\') { $r = if ($a.EndsWith('\\')) { $a } else { $a + '\\' }; if ($full.StartsWith($r, [System.StringComparison]::OrdinalIgnoreCase) -and (-not $best -or $r.Length -gt $best.Root.Length)) { $best = [pscustomobject]@{ Part = $p; Root = $r } } } } }`,
		`if (-not $best) { $reason = 'Windows shows no local volume that holds ' + $full; ${unavailable} }`,
		"$volumeRoot = $best.Root",
		"$d = [System.IO.Path]::GetDirectoryName($full)",
		`while ($d -and ($d + '\\').Length -gt $volumeRoot.Length) { if ([System.IO.File]::GetAttributes($d) -band [System.IO.FileAttributes]::ReparsePoint) { $reason = $d + ' is a link or another mounted folder'; ${unavailable} }; $d = [System.IO.Path]::GetDirectoryName($d) }`,
		"$hostVolume = Get-CimAssociatedInstance -InputObject $best.Part -ResultClassName MSFT_Volume",
		// Read through CIM, the drive type is its number (3 for a fixed drive); once the Storage module is loaded, its name.
		"$driveType = @{ '2' = 'Removable'; '3' = 'Fixed'; '4' = 'Remote'; '5' = 'CD-ROM'; '6' = 'RAM Disk' }[[string]$hostVolume.DriveType]",
		"if (-not $driveType) { $driveType = [string]$hostVolume.DriveType }",
		`if ($driveType -ne 'Fixed' -or @('NTFS', 'ReFS') -notcontains [string]$hostVolume.FileSystem) { $reason = 'it is on a ' + $hostVolume.FileSystem + ' ' + $driveType + ' volume'; ${unavailable} }`,
		// Nor `$target` itself, where it is there at all (a dangling link included; the probe's stand-in name isn't).
		"$leaf = Get-Item -LiteralPath $full -Force -ErrorAction SilentlyContinue",
		`if ($leaf -and ($leaf.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { $reason = $full + ' is a link'; ${unavailable} }`,
		"$relative = $full.Substring($volumeRoot.Length)",
	];
}

/**
 * PowerShell that makes a point-in-time copy of an attached worktree image without detaching it, the way Windows
 * backup tools read a volume in use: it flushes the worktree volume, then takes a shadow copy (VSS) of the local
 * NTFS or ReFS volume that holds the image file (see `windowsTargetVolumeLines`). It hands out the copy only once
 * Windows shows it as a shadow copy of that volume, with the image in it: prints
 * `SHADOW<tab><id><tab><image path in the shadow copy>`, after writing the id to `record.markerPath` (when given) the
 * moment Windows returns it. Where shadow copies aren't available (not elevated, the VSS service disabled, the image
 * not on a local NTFS or ReFS volume, or a copy that doesn't show the image), prints `UNAVAILABLE<tab><reason>` and
 * exits with code 4.
 */
export function windowsCheckpointImageScript(
	imagePath: string,
	mountPoint: string,
	record?: { readonly markerPath: string; readonly owner: { readonly pid: number; readonly started?: string } },
): string {
	const unavailable = "'UNAVAILABLE' + [char]9 + $reason; exit 4";
	return [
		"$ErrorActionPreference = 'Stop'",
		`$img = ${powershellLiteral(imagePath)}`,
		`$mp = ${powershellLiteral(mountPoint.endsWith("\\") ? mountPoint : `${mountPoint}\\`)}`,
		"$principal = New-Object System.Security.Principal.WindowsPrincipal([System.Security.Principal.WindowsIdentity]::GetCurrent())",
		"if (-not $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) { 'UNAVAILABLE' + [char]9 + 'Atomic is not running elevated'; exit 4 }",
		"$vss = Get-Service -Name VSS -ErrorAction SilentlyContinue",
		"if (-not $vss -or [string]$vss.StartType -eq 'Disabled') { 'UNAVAILABLE' + [char]9 + 'the Volume Shadow Copy service is disabled'; exit 4 }",
		"$target = $img",
		...windowsTargetVolumeLines(`$reason = 'the image can''t be copied: ' + $reason; ${unavailable}`),
		"$part = Get-Partition | Where-Object { $_.AccessPaths -and ($_.AccessPaths | Where-Object { $_.TrimEnd('\\') -ieq $mp.TrimEnd('\\') }) } | Select-Object -First 1",
		"if (-not $part) { 'UNAVAILABLE' + [char]9 + 'the worktree volume is not attached at its folder'; exit 4 }",
		"$location = (Get-Disk -Number $part.DiskNumber).Location",
		"if (-not $location -or [System.IO.Path]::GetFullPath($location) -ine $full) { 'UNAVAILABLE' + [char]9 + 'the worktree folder shows another disk than its image'; exit 4 }",
		"Get-Volume -Partition $part | Write-VolumeCache",
		"$created = Invoke-CimMethod -ClassName Win32_ShadowCopy -MethodName Create -Arguments @{ Volume = $hostVolume.Path; Context = 'ClientAccessible' }",
		"if ($created.ReturnValue -ne 0) { 'UNAVAILABLE' + [char]9 + ('Windows could not make a shadow copy of ' + $volumeRoot + ' (code ' + $created.ReturnValue + ')'); exit 4 }",
		...(record
			? [
					`[System.IO.File]::WriteAllText(${powershellLiteral(record.markerPath)}, (${powershellLiteral(`${JSON.stringify(record.owner).slice(0, -1)},"shadowId":"`)} + $created.ShadowID + '"}'))`,
				]
			: []),
		"$shadow = Get-CimInstance -ClassName Win32_ShadowCopy | Where-Object { $_.ID -eq $created.ShadowID } | Select-Object -First 1",
		"if (-not $shadow -or $shadow.VolumeName -ne $hostVolume.Path -or [string]$shadow.DeviceObject -notmatch '^\\\\\\\\\\?\\\\GLOBALROOT\\\\Device\\\\HarddiskVolumeShadowCopy\\d+$') { if ($shadow) { $shadow | Remove-CimInstance }; 'UNAVAILABLE' + [char]9 + ('Windows shows no shadow copy of ' + $volumeRoot + ' with that id'); exit 4 }",
		"$copy = $shadow.DeviceObject + '\\' + $relative",
		// Inside the copy too, every folder from its root down to the image's must be a folder, not a link: the copy is
		// of the volume as it was when Windows made it, after the checks above.
		"$walk = $shadow.DeviceObject",
		"foreach ($part in @($relative.Split('\\') | Select-Object -SkipLast 1)) { $walk = $walk + '\\' + $part; if ([System.IO.File]::GetAttributes($walk) -band [System.IO.FileAttributes]::ReparsePoint) { $shadow | Remove-CimInstance; 'UNAVAILABLE' + [char]9 + ('in the shadow copy of ' + $volumeRoot + ', ' + $part + ' is a link'); exit 4 } }",
		"if (-not [System.IO.File]::Exists($copy) -or ([System.IO.File]::GetAttributes($copy) -band [System.IO.FileAttributes]::ReparsePoint)) { $shadow | Remove-CimInstance; 'UNAVAILABLE' + [char]9 + ('the shadow copy of ' + $volumeRoot + ' does not show the image itself'); exit 4 }",
		"'SHADOW' + [char]9 + $created.ShadowID + [char]9 + $copy",
	].join("; ");
}

/** PowerShell that checks, without making one, whether a shadow copy of the volume holding `folder` is possible. */
export function windowsShadowCopyProbeScript(folder: string): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		`$folder = ${powershellLiteral(folder)}`,
		"$principal = New-Object System.Security.Principal.WindowsPrincipal([System.Security.Principal.WindowsIdentity]::GetCurrent())",
		"if (-not $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) { 'UNAVAILABLE' + [char]9 + 'Atomic is not running elevated'; exit 0 }",
		"$vss = Get-Service -Name VSS -ErrorAction SilentlyContinue",
		"if (-not $vss -or [string]$vss.StartType -eq 'Disabled') { 'UNAVAILABLE' + [char]9 + 'the Volume Shadow Copy service is disabled'; exit 0 }",
		// The image folder itself is checked too: it could be a link or a mounted folder.
		"$target = [System.IO.Path]::Combine($folder, 'image')",
		...windowsTargetVolumeLines(
			"'UNAVAILABLE' + [char]9 + ('the image folder can''t be copied: ' + $reason); exit 0",
		),
		"'AVAILABLE'",
	].join("; ");
}

const shadowCopyProbeCache = new Map<string, { readonly supported: boolean; readonly reason?: string }>();

/**
 * Whether Windows can make a shadow copy of the volume that holds `folder`, so a save of a mounted worktree whose
 * image lives there can copy the image without detaching it: Atomic runs elevated, the Volume Shadow Copy service
 * isn't disabled, and the volume is a local NTFS or ReFS volume (see `windowsTargetVolumeLines`). Remembered per
 * folder for the process.
 */
export async function probeWindowsShadowCopy(
	folder: string,
): Promise<{ readonly supported: boolean; readonly reason?: string }> {
	// Per folder, not per drive: a volume mounted in a folder of a drive is a volume of its own.
	const key = resolve(folder).toUpperCase();
	const cached = shadowCopyProbeCache.get(key);
	if (cached) return cached;
	let result: { readonly supported: boolean; readonly reason?: string };
	try {
		const res = await runCommandAsync("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			`${windowsShadowCopyProbeScript(resolve(folder))}; exit 0`,
		]);
		const out = res.stdout.trim();
		result =
			res.exitCode === 0 && out === "AVAILABLE"
				? { supported: true }
				: {
						supported: false,
						reason: out.startsWith("UNAVAILABLE\t")
							? out.slice("UNAVAILABLE\t".length).trim()
							: "Windows couldn't check for shadow copies",
					};
	} catch {
		result = { supported: false, reason: "Windows couldn't check for shadow copies" };
	}
	shadowCopyProbeCache.set(key, result);
	return result;
}

/**
 * PowerShell that deletes the shadow copy `shadowId` a save recorded but couldn't delete (its process was killed or
 * the machine lost power), only while it is still a shadow copy of the volume holding `imagePath` made the way a save
 * makes them (client-accessible, without VSS writers). Prints `DELETED`, `GONE` (no shadow copy has that id) or
 * `KEPT` (it isn't one a save makes of that volume, or that volume can't be named for certain).
 */
export function windowsLeftoverShadowCleanupScript(imagePath: string, shadowId: string): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		`$target = ${powershellLiteral(imagePath)}`,
		`$id = ${powershellLiteral(shadowId)}`,
		...windowsTargetVolumeLines("'KEPT'; exit 0"),
		"$shadow = Get-CimInstance -ClassName Win32_ShadowCopy | Where-Object { $_.ID -eq $id } | Select-Object -First 1",
		"if (-not $shadow) { 'GONE'; exit 0 }",
		"if ($shadow.VolumeName -ne $hostVolume.Path -or -not $shadow.ClientAccessible -or -not $shadow.NoWriters) { 'KEPT'; exit 0 }",
		"$shadow | Remove-CimInstance",
		"'DELETED'",
	].join("; ");
}

/** PowerShell that deletes the shadow copy a checkpoint made. */
export function windowsReleaseCheckpointScript(shadowId: string): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		`$id = ${powershellLiteral(shadowId)}`,
		"Get-CimInstance -ClassName Win32_ShadowCopy | Where-Object { $_.ID -eq $id } | Remove-CimInstance",
	].join("; ");
}

function windowsBusyError(mountPoint: string, holders: readonly string[]): SnapshotError {
	const using =
		holders.length > 0
			? `: ${holders.join(", ")}`
			: " (a shell or editor whose current folder is inside it, or a program watching it)";
	const error = new SnapshotError({
		code: "busy",
		message:
			`Windows can't detach the worktree image at "${mountPoint}" to save it, because programs are using the folder${using}. ` +
			"Stop them (or leave the folder and close them), then save again. To detach anyway, run `atomic snapshots save --force`: " +
			"those programs then lose their open files and fail their writes.",
		retryable: true,
	});
	if (holders.length === 0) unnamedHolderRefusals.add(error);
	return error;
}

/**
 * The refusal for a detach that Windows couldn't finish because another program opened the worktree's image file
 * meanwhile, such as a backup, sync or antivirus tool: nothing is saved, and the program is named when Windows says.
 */
function windowsImageInUseError(mountPoint: string, imagePath: string, holders: readonly string[]): SnapshotError {
	const who = holders.length > 0 ? ` (${holders.join(", ")})` : "";
	return new SnapshotError({
		code: "busy",
		message:
			`Nothing was saved: Windows couldn't finish detaching the worktree at "${mountPoint}", because another program${who} opened its image "${imagePath}" meanwhile. ` +
			"Close that program, such as a backup or sync tool, then save again.",
		retryable: true,
	});
}

/**
 * Whether, for certain, no volume is mounted at the folder `mountPoint`, told without PowerShell from the folder's
 * entry in the folder above it: a volume is mounted at a folder through a reparse point on that folder, and Windows
 * lists a folder that has one as a link. A plain folder, or no folder there at all, has nothing mounted at it.
 * `false` when that isn't certain: the folder is a reparse point (a volume mounted there, or a link), its entry can't
 * be found by its name (a short 8.3 name) or read, or it is a drive's own folder.
 */
async function windowsNothingMountedAt(mountPoint: string): Promise<boolean> {
	const folder = resolve(mountPoint.replace(/(?<=[^:\\/])[\\/]+$/u, ""));
	const above = dirname(folder);
	if (above === folder) return false;
	const entries = await readdir(above, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) =>
		error.code === "ENOENT" ? [] : undefined,
	);
	if (entries === undefined) return false;
	const name = basename(folder).toLowerCase();
	const matching = entries.filter((entry) => entry.name.toLowerCase() === name);
	if (matching.length === 0) {
		// Missing for certain, or listed under another name (a short 8.3 name): the entry itself tells, without following
		// a reparse point on it, whose target may be gone while the entry is there.
		return await lstat(folder).then(
			() => false,
			(error: NodeJS.ErrnoException) => error.code === "ENOENT",
		);
	}
	return matching.length === 1 && matching[0]!.isDirectory() && !matching[0]!.isSymbolicLink();
}

/** PowerShell that sets `$part` to the partition whose access paths include the folder `$target`, or to nothing. */
const WINDOWS_PARTITION_AT_TARGET = `$part = ${WINDOWS_PARTITIONS} | Where-Object { $_.AccessPaths -and ($_.AccessPaths | Where-Object { $_.TrimEnd('\\') -ieq $target }) } | Select-Object -First 1`;

/** PowerShell that prints `attached` or `detached` for the image `$img`; a missing file is detached. */
const WINDOWS_IMAGE_ATTACHED =
	"if (-not (Test-Path -LiteralPath $img)) { 'detached' } elseif ((Get-DiskImage -ImagePath $img -ErrorAction Stop).Attached) { 'attached' } else { 'detached' }";

/**
 * PowerShell that answers, in one run, whether the folder `mountPoint` shows a volume (`folder:mounted` or
 * `folder:empty`) and whether `imagePath` is attached (`image:attached` or `image:detached`). A question it can't
 * answer gets no line, so its answer is "can't tell".
 */
export function windowsAttachmentScript(imagePath: string, mountPoint: string): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		`$target = ${powershellLiteral(trimTrailingChar(mountPoint, 0x5c))}`,
		`$img = ${powershellLiteral(imagePath)}`,
		`try { ${WINDOWS_PARTITION_AT_TARGET}; if ($part) { 'folder:mounted' } else { 'folder:empty' } } catch { }`,
		`try { 'image:' + $(${WINDOWS_IMAGE_ATTACHED}) } catch { }`,
		"exit 0",
	].join("; ");
}

/**
 * Whether the folder `mountPoint` shows a volume, and the devices `imagePath` is attached as, from one PowerShell run
 * of `windowsAttachmentScript` (the built-in Windows controller's `isMounted` and `attachedDevices` take one each).
 * `undefined` for what PowerShell couldn't tell.
 */
export async function readWindowsAttachment(
	imagePath: string,
	mountPoint: string,
): Promise<{ readonly folderMounted: boolean | undefined; readonly devices: readonly string[] | undefined }> {
	const res = await runCommandAsync("powershell.exe", [
		"-NoProfile",
		"-NonInteractive",
		"-ExecutionPolicy",
		"Bypass",
		"-Command",
		windowsAttachmentScript(imagePath, mountPoint),
	]).catch(() => undefined);
	const lines = res?.exitCode === 0 ? res.stdout.split(/\r?\n/u).map((line) => line.trim()) : [];
	return {
		folderMounted: lines.includes("folder:mounted") ? true : lines.includes("folder:empty") ? false : undefined,
		devices: lines.includes("image:attached") ? [imagePath] : lines.includes("image:detached") ? [] : undefined,
	};
}

/**
 * PowerShell that makes the worktree folder `mountPoint` refuse new files and folders for everyone (see the Windows
 * controller), then reads the folder's own rules back. It works on the folder itself (`icacls /L`), also while a volume
 * is mounted at it, but only on a plain folder or, when `imagePath` is given, a folder with that image's own volume
 * mounted at it: a file, a link, or another disk mounted there, is left alone. Prints `DENIED` once the folder's own rules
 * (as icacls saves them, in SDDL, so by SID whatever the system's language) deny everyone both new files and new
 * folders on the folder itself (not only on what it holds), else `NOT_DENIED<tab>reason`: what is at the folder
 * instead, icacls's own exit status and words, or the account an Allow rule ahead of the deny still lets write there.
 */
export function windowsRefuseNewEntriesScript(mountPoint: string, imagePath?: string): string {
	// Errors don't stop it (Windows PowerShell 5.1 turns a native program's standard error into errors): what the
	// folder's own rules show afterwards decides.
	return [
		"$ErrorActionPreference = 'Continue'",
		`$mp = ${powershellLiteral(mountPoint)}`,
		`$img = ${powershellLiteral(imagePath ?? "")}`,
		// A path as Windows spells it in different places (`/` or `\`, a `\\?\` prefix, a trailing `\`, any case).
		"function Norm([string]$p) { (($p -replace '/', '\\') -replace '^\\\\\\\\\\?\\\\(?=[A-Za-z]:)', '').TrimEnd('\\') }",
		// What is at the folder. A reparse point is a mount point only when mountvol reads a volume from the folder itself
		// now; one that shows none is a link (a junction or symbolic link), whatever a partition still lists. That volume
		// is the worktree's own only when its partition lists the folder (in any spelling) and is on the worktree's own
		// image; a partition that lists the folder but holds another volume, or a volume whose partition doesn't list the
		// folder, contradicts it, and the folder is left alone.
		"function Kind { $item = Get-Item -LiteralPath $mp -Force -ErrorAction SilentlyContinue; if (-not $item) { return 'missing' }; if (-not ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { if ($item.Attributes -band [System.IO.FileAttributes]::Directory) { return 'folder' }; return 'file' }; $global:shownVolume = @(& mountvol.exe ((Norm $mp) + '\\') /L 2>$null | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ -match '^\\\\\\\\\\?\\\\Volume\\{[^}]+\\}\\\\$' })[0]; if (-not $global:shownVolume) { return 'link' }; $parts = @(Get-Partition -ErrorAction SilentlyContinue); $byVolume = @($parts | Where-Object { @($_.AccessPaths) -icontains $global:shownVolume })[0]; $byPath = @($parts | Where-Object { @($_.AccessPaths | Where-Object { $_ -and (Norm $_) -ieq (Norm $mp) }) }); if (@($byPath | Where-Object { -not $byVolume -or $_.DiskNumber -ne $byVolume.DiskNumber -or $_.PartitionNumber -ne $byVolume.PartitionNumber }).Count -gt 0) { return 'contradiction' }; if (-not $byVolume) { return 'other-volume' }; if ($byPath.Count -eq 0) { return 'contradiction' }; if (-not $img) { return 'other-volume' }; $location = (Get-Disk -Number $byVolume.DiskNumber -ErrorAction SilentlyContinue).Location; if ($location -and [System.IO.Path]::GetFullPath((Norm $location)) -ieq [System.IO.Path]::GetFullPath((Norm $img))) { return 'mounted' }; return 'other-volume' }",
		// The folder's own access rules (the DACL, `D:`, as icacls saves them for the folder itself), in their order: the
		// refusal counts when a deny for everyone set on the folder itself (not inherited, not only for what it holds)
		// comes before any rule that lets anyone at all add files or folders there (whoever it names may be the program
		// writing). `Rules` answers `DENIED`, `ALLOW<tab>SID` for the first such rule ahead of it, or `NONE`.
		"function Mask([string]$rights) { if ($rights -match '^0x') { $m = [Convert]::ToInt32($rights.Substring(2), 16); if ($m -band 0x50000000) { $m = $m -bor 6 }; return $m }; $m = 0; foreach ($r in [regex]::Matches($rights, '..')) { switch ($r.Value) { 'DC' { $m = $m -bor 2 } 'LC' { $m = $m -bor 4 } 'FA' { $m = $m -bor 6 } 'FW' { $m = $m -bor 6 } 'GA' { $m = $m -bor 6 } 'GW' { $m = $m -bor 6 } } }; return $m }",
		"function Rules { $saved = Join-Path ([System.IO.Path]::GetTempPath()) ('atomic-rules-' + [guid]::NewGuid().ToString('N') + '.txt'); & icacls.exe $mp /save $saved /L 2>&1 | Out-Null; $sddl = ''; if (Test-Path -LiteralPath $saved) { $sddl = Get-Content -LiteralPath $saved -Raw -Encoding Unicode; Remove-Item -LiteralPath $saved -Force -ErrorAction SilentlyContinue }; $dacl = [regex]::Match($sddl, 'D:[A-Z]*((?:\\([^)]*\\))*)'); if (-not $dacl.Success) { return 'NONE' }; foreach ($ace in [regex]::Matches($dacl.Groups[1].Value, '\\(([A-Z]+);([A-Z]*);([^;]*);[^;]*;[^;]*;([^;)]*)\\)')) { $type = $ace.Groups[1].Value; $flags = @([regex]::Matches($ace.Groups[2].Value, '..') | ForEach-Object { $_.Value }); $mask = Mask $ace.Groups[3].Value; $sid = $ace.Groups[4].Value; if ($type -eq 'A' -and $flags -notcontains 'IO' -and ($mask -band 6)) { return 'ALLOW' + [char]9 + $sid }; if ($type -eq 'D' -and @('WD', 'S-1-1-0') -contains $sid -and $flags -notcontains 'ID' -and $flags -notcontains 'IO' -and (($mask -band 6) -eq 6)) { return 'DENIED' } }; return 'NONE' }",
		// The account an SDDL SID (or its two-letter alias) names, by name where Windows knows it, else the SID itself.
		"function Account([string]$sid) { try { $id = (New-Object System.Security.AccessControl.RawSecurityDescriptor ('D:(A;;0x1;;;' + $sid + ')')).DiscretionaryAcl[0].SecurityIdentifier } catch { return $sid }; try { return $id.Translate([System.Security.Principal.NTAccount]).Value } catch { return $id.Value } }",
		"$before = Kind",
		"if ($before -eq 'missing') { 'NOT_DENIED' + [char]9 + 'the folder isn''t there'; exit 0 }",
		"if ($before -eq 'file') { 'NOT_DENIED' + [char]9 + 'it is a file, not a folder, so Atomic left it alone'; exit 0 }",
		"if ($before -eq 'link') { 'NOT_DENIED' + [char]9 + 'it is a link, so Atomic left it alone'; exit 0 }",
		"if ($before -eq 'other-volume') { 'NOT_DENIED' + [char]9 + 'a volume Atomic didn''t mount there is mounted at it, so Atomic left it alone'; exit 0 }",
		"if ($before -eq 'contradiction') { 'NOT_DENIED' + [char]9 + ('the volume mounted at it (' + $global:shownVolume + ') isn''t one Windows lists for that folder, so Atomic left it alone'); exit 0 }",
		// Set only when the folder doesn't refuse new entries yet, so the rule isn't added again at every mount or detach.
		"if ((Rules) -eq 'DENIED') { 'DENIED'; exit 0 }",
		// icacls's own words: an error line PowerShell wraps in an error record is taken by its message alone.
		"$out = (& icacls.exe $mp /deny '*S-1-1-0:(OI)(CI)(WD,AD)' /L 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { [string]$_ } } | Where-Object { $_ -and $_.Trim() } | ForEach-Object { $_.Trim() }) -join ' '",
		"$code = $LASTEXITCODE",
		"if ((Kind) -ne $before) { 'NOT_DENIED' + [char]9 + 'it turned into a link, or something else, while Atomic set its rules'; exit 0 }",
		// Only when this icacls run set it and the folder's own rules then show it.
		"if ($code -ne 0) { 'NOT_DENIED' + [char]9 + ('icacls exited ' + $code + ': ' + $out); exit 0 }",
		"$rules = Rules",
		"if ($rules -eq 'DENIED') { 'DENIED' } elseif ($rules -like 'ALLOW*') { 'NOT_DENIED' + [char]9 + ('an Allow rule for ' + (Account $rules.Substring(6)) + ' comes before the deny, so that account can still write there') } else { 'NOT_DENIED' + [char]9 + ('icacls exited 0, but the folder''s own rules don''t show the deny' + $(if ($out) { ' (' + $out + ')' } else { '' })) }",
	].join("; ");
}

/**
 * Why a worktree can't be mounted at `mountPoint` because something other than a folder is there: a link (on Windows a
 * junction or symbolic link), which the mount would cover while writes could still reach where it points, or a file.
 * `undefined` for a folder, or nothing, there.
 */
export async function mountFolderKindRefusal(mountPoint: string): Promise<SnapshotError | undefined> {
	const st = await lstat(mountPoint).catch(() => undefined);
	if (st === undefined || st.isDirectory()) return undefined;
	if (st.isSymbolicLink()) {
		const rawTarget = await readlink(mountPoint).catch(() => undefined);
		// A Windows volume mount point (live or dangling) points at \\?\Volume{GUID}\ or \??\Volume{GUID}\; let
		// windowsPrepareMountPointScript clear a dangling one rather than refusing it as a user link.
		if (
			process.platform === "win32" &&
			rawTarget !== undefined &&
			/^(?:\\\\\?\\|\\\?\?\\)Volume\{[^}]+\}[\\/]?$/iu.test(rawTarget)
		) {
			return undefined;
		}
		const pointsAt =
			rawTarget !== undefined
				? rawTarget.replace(/^\\\\\?\\/u, "").replace(/(?<=[^:\\/])[\\/]+$/u, "")
				: "another folder";
		const removeLink = removeLinkCommand(mountPoint);
		return new SnapshotError({
			code: "target-not-empty",
			message: `"${mountPoint}" is a link (a junction or symbolic link) to "${pointsAt}", so Atomic won't mount a worktree there. Remove the link itself (\`${removeLink}\`), which leaves "${pointsAt}" as it is, or choose another folder.`,
			retryable: false,
		});
	}
	return new SnapshotError({
		code: "target-not-empty",
		message: `"${mountPoint}" is a file, not a folder, so Atomic won't mount a worktree there. Move it aside or choose another folder.`,
		retryable: false,
	});
}

/** What a person reads when Windows wouldn't make the worktree folder refuse new files (see `unprotectedWorktreeFolder`). */
export function unprotectedFolderNotice(folder: string, reason: string): string {
	return `Windows wouldn't make "${folder}" refuse new files while the worktree is detached (${reason}), so a program can still write there while a save has it detached; the save then keeps what it finds beside the worktree and says so.`;
}

/** Worktree folders Windows wouldn't make refuse new files, with why, and the ones already reported. */
const unprotectedFolders = new Map<string, string>();
const reportedUnprotectedFolders = new Set<string>();

function noteUnprotectedFolder(mountPoint: string, reason: string): void {
	const key = resolve(mountPoint).toUpperCase();
	if (!reportedUnprotectedFolders.has(key)) unprotectedFolders.set(key, reason);
}

/**
 * Why Windows wouldn't make the worktree folder `mountPoint` refuse new files and folders while its image is detached,
 * the first time this is asked after it happened; `undefined` when it did, or once that was reported. Saves keep
 * beside the worktree what is written there meanwhile all the same.
 */
export function unprotectedWorktreeFolder(mountPoint: string): string | undefined {
	const key = resolve(mountPoint).toUpperCase();
	const reason = unprotectedFolders.get(key);
	if (reason === undefined) return undefined;
	unprotectedFolders.delete(key);
	reportedUnprotectedFolders.add(key);
	return reason;
}

/** Runs `script` in Windows PowerShell, as the built-in Windows controller runs its scripts. */
function runWindowsPowerShell(script: string, signal?: AbortSignal, startSignal?: AbortSignal): Promise<CommandResult> {
	return runCommandAsync(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `${script}; exit 0`],
		{ signal, ...(startSignal ? { startSignal } : {}) },
	);
}

/** Whether Windows has `imagePath` attached ({@link windowsImageAttachmentScript}); `unknown` when nothing says. */
async function windowsImageAttachment(
	imagePath: string,
	signal?: AbortSignal,
): Promise<"attached" | "detached" | "unknown"> {
	const res = await runWindowsPowerShell(windowsImageAttachmentScript(imagePath), signal);
	const answer = res.exitCode === 0 ? res.stdout.trim() : "";
	return answer === "True" ? "attached" : answer === "False" ? "detached" : "unknown";
}

/**
 * Runs diskpart on a script of {@link windowsPlayBackLogCommands} for `imagePath` ({@link windowsPlayBackLogScript}).
 * The script is written in a new folder only this account can change, checked before anything is written in it, and
 * the folder is removed afterwards; when it can't be written so, `refuse` gives the error.
 */
async function runDiskpartPlayBack(
	imagePath: string,
	refuse: (why: string) => Error,
	signal?: AbortSignal,
): Promise<CommandResult> {
	const res = await runDiskpartScript(windowsPlayBackLogCommands(imagePath), refuse, signal);
	if (res instanceof Error) throw res;
	return res;
}

/**
 * What diskpart said about a failure: the last two lines of its output that hold anything, after its version banner
 * (`Microsoft DiskPart version …`, copyright, computer name), which tell what went wrong.
 */
function diskpartSaid(res: CommandResult): string {
	const lines = `${res.stdout}\n${res.stderr}`
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line !== "" && !/^(Microsoft DiskPart version |Copyright \(C\)|On computer:)/u.test(line));
	return lines.slice(-2).join(" ") || `exit ${res.exitCode}`;
}

/** The name a staged copy is moved to while diskpart plays its log back, which no clean-up or sweep removes. */
export const KEPT_STAGE_PREFIX = ".atomic-kept-stage-";

/** About how long Microsoft asks to leave between two diskpart scripts. */
const DISKPART_SCRIPT_SPACING_MS = 15_000;

/**
 * Runs diskpart, elevated, on a script of `commands` ({@link windowsPlayBackLogScript}), written in a new folder only
 * this account can change, checked before anything is written in it; the folder is removed afterwards. On a script,
 * diskpart stops at the first command that fails and exits non-zero. When the script can't be written so, `refuse`
 * gives the error. A stopped `signal` starts nothing, checked right before diskpart starts; it stops a running diskpart
 * too unless `runsToTheEnd`. A failure once diskpart is being started is returned, not thrown: by then it may have
 * attached the image.
 */
async function runDiskpartScript(
	commands: readonly string[],
	refuse: (why: string) => Error,
	signal?: AbortSignal,
	runsToTheEnd = false,
): Promise<CommandResult | Error> {
	const folder = join(tmpdir(), `atomic-diskpart-${randomUUID()}`);
	const scriptFile = join(folder, "play-back-log.txt");
	try {
		try {
			await ensurePrivateStateFolder(folder);
			await writeFile(scriptFile, `${commands.join("\r\n")}\r\n`, {
				encoding: "ascii",
				flag: "wx",
				mode: 0o600,
			});
		} catch (error) {
			throw refuse(error instanceof Error ? error.message : String(error));
		}
		signal?.throwIfAborted();
		// A stop up to the moment PowerShell starts starts nothing (thrown); a failure after that is returned.
		return await runWindowsPowerShell(
			windowsPlayBackLogScript(scriptFile),
			runsToTheEnd ? undefined : signal,
			runsToTheEnd ? signal : undefined,
		).catch((error: unknown) => {
			if (signal?.aborted && error === signal.reason) throw error;
			return error instanceof Error ? error : new Error(String(error));
		});
	} finally {
		// A scanner or diskpart's own exit can still hold the new script file for a moment.
		await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
	}
}

/**
 * Plays back the VHDX log a staged copy of a saved worktree image carries. A generation saved while its worktree was
 * attached was read through a shadow copy of the attached image, whose header names the log Windows was writing; the
 * copy a restore or fork unpacks is Atomic's own new file in its private staging folder, so Atomic plays its log back
 * itself, as for a worktree image a power cut left behind: only in a folder no other account can change, only when
 * Windows says the copy isn't attached, and with one diskpart script that stops before its detach when its own attach
 * fails. Before diskpart starts, the copy is moved to a name no clean-up removes, and back once it is detached again:
 * a copy that may still be attached stays under that name, which the refusal names. A stop up to the moment diskpart
 * starts starts nothing; once started, it runs to the end. When the log is still there, diskpart plays it back once
 * more after the wait Microsoft asks between two scripts, only if Windows says again after that wait that the copy is
 * detached and its disk identity is unchanged. Afterwards the copy must be detached, its log gone and its disk identity
 * unchanged; otherwise the command is refused.
 */
async function playBackStagedImageLog(imagePath: string, signal?: AbortSignal): Promise<void> {
	const before = await readVhdxLogState(imagePath).catch(() => undefined);
	if (!before?.pending) return;
	const refuse = (detail: string, fix = "No worktree folder changed; run the command again.") =>
		new SnapshotError({
			code: "io",
			message:
				"The saved worktree image this command unpacked still holds changes in its VHDX log (the save read the worktree through a shadow copy while it was attached), " +
				`and Atomic couldn't write them into its copy: ${detail}. ${fix}`,
			retryable: false,
		});
	const aside = join(dirname(imagePath), `${KEPT_STAGE_PREFIX}${randomUUID()}${parse(imagePath).ext}`);
	if (!diskpartCanName(imagePath) || !diskpartCanName(aside)) {
		throw refuse(
			"the copy's path has characters diskpart's commands can't carry exactly",
			"No worktree folder changed. Set snapshots.imageDir to a folder whose path is plain ASCII, then run the command again.",
		);
	}
	// diskpart opens the copy by its path, elevated: only in a folder no other account can change or replace.
	const holder = await assertPrivateStateFolder(dirname(imagePath)).then(
		(exists) => (exists ? undefined : "the folder holding the copy is gone"),
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	if (holder !== undefined) {
		throw refuse(
			`Atomic plays a copy's log back only in a folder no other account can change (${holder})`,
			"No worktree folder changed. Keep worktree images in a folder only your account can change (snapshots.imageDir, or the --image path's folder), then run the command again.",
		);
	}
	// The identity is compared in full afterwards, so it must be readable before.
	if (before.identity === undefined) {
		throw refuse(
			"its partition table can't be read before the play-back, so its disk identity couldn't be compared after it",
		);
	}
	const attachedBefore = await windowsImageAttachment(imagePath, signal);
	if (attachedBefore !== "detached") {
		throw refuse(
			attachedBefore === "attached"
				? "Windows says the copy is attached already, and Atomic plays back only a copy it attaches itself"
				: "Windows didn't say whether the copy is attached, and its file couldn't be opened for Atomic alone",
		);
	}
	// Under a name no clean-up removes from here: if it ends up attached, it stays where the refusal says.
	await rename(imagePath, aside).catch((error: unknown) => {
		throw refuse(
			`it couldn't be moved aside before the play-back (${error instanceof Error ? error.message : String(error)})`,
		);
	});
	const backInPlace = (detail: string) =>
		rename(aside, imagePath).then(
			() => refuse(detail),
			() => refuse(`${detail}; it is left at "${aside}", which you can delete`),
		);
	// Back where it was, or else removed, so no copy is left under a name no clean-up removes: only a copy diskpart never
	// attached, or one Windows has said since is detached.
	const putBack = () => rename(aside, imagePath).catch(() => unlink(aside).catch(() => {}));
	// A check that can't run says as little as one that can't tell. It asks even once the command is stopped.
	const probe = () => windowsImageAttachment(aside).catch(() => "unknown" as const);
	const stillAttached = (attachment: "attached" | "unknown", ran: string) => {
		const path = powershellLiteral(aside);
		return attachment === "attached"
			? refuse(
					`the copy at "${aside}" is still attached after diskpart (${ran}); Atomic attached it to play its log back, unless another program attached it at the same moment`,
					`No worktree folder changed. If no other program uses it, detach it in this shell with \`Dismount-DiskImage -ImagePath ${path}\`, then delete it and run the command again.`,
				)
			: refuse(
					`Windows didn't say whether the copy at "${aside}" is still attached after diskpart (${ran})`,
					`No worktree folder changed. Check with \`Get-DiskImage -ImagePath ${path}\`; if it shows Attached True and no other program uses it, detach it with \`Dismount-DiskImage -ImagePath ${path}\`. Then delete it and run the command again.`,
				);
	};
	let run: CommandResult | Error | undefined;
	const said = () => (run === undefined ? "" : run instanceof Error ? run.message : diskpartSaid(run));
	// This run of diskpart didn't attach the copy; after an earlier run, it goes back only once Windows says it is detached.
	const putBackUnrun = async () => {
		if (run !== undefined) {
			const now = await probe();
			if (now !== "detached") throw stillAttached(now, said());
		}
		await putBack();
	};
	const playBack = async (): Promise<CommandResult | Error> => {
		const result = await runDiskpartScript(
			windowsPlayBackLogCommands(aside),
			(why) => refuse(`Atomic couldn't write diskpart's commands where only this account can change them (${why})`),
			signal,
			true,
		).catch(async (error: unknown) => {
			// Nothing started.
			await putBackUnrun();
			throw error;
		});
		if (!(result instanceof Error) && /^NOTADMIN\s*$/mu.test(result.stdout)) {
			await putBackUnrun();
			throw windowsNotAdministratorError();
		}
		return result;
	};
	const unchanged = (state: VhdxLogState) =>
		state.virtualDiskId === before.virtualDiskId && sameDiskIdentity(before.identity, state.identity);
	/** Whether Windows says the copy is attached now, and, when it is detached, its headers. */
	const settled = async () => {
		const attachment = await probe();
		const state = attachment === "detached" ? await readVhdxLogState(aside).catch(() => undefined) : undefined;
		return { attachment, state };
	};
	run = await playBack();
	let { attachment, state: after } = await settled();
	if (after?.pending === true && unchanged(after)) {
		// Once in a while a play-back doesn't take: one more, as far apart as Microsoft asks between diskpart scripts, only
		// when Windows says again after the wait that the copy is detached, and the copy still is what it was.
		const stopped = await sleepFor(DISKPART_SCRIPT_SPACING_MS, signal ? { signal } : undefined).then(
			() => undefined,
			(error: unknown) => ({ error }),
		);
		({ attachment, state: after } = await settled());
		if (stopped !== undefined && attachment === "detached") {
			await putBack();
			throw stopped.error;
		}
		if (stopped === undefined && after?.pending === true && unchanged(after)) {
			run = await playBack();
			({ attachment, state: after } = await settled());
		}
	}
	// A copy that may still be attached stays under its kept name, which the refusal names, stopped or not.
	if (attachment !== "detached") throw stillAttached(attachment, said());
	if (after === undefined) throw await backInPlace(`its headers couldn't be read after diskpart (${said()})`);
	if (!unchanged(after)) throw await backInPlace("its disk identity changed while diskpart attached it");
	if (after.pending) throw await backInPlace(`its log is still there after diskpart (${said()})`);
	await rename(aside, imagePath).catch((error: unknown) => {
		throw refuse(
			`its log was played back, but it couldn't be moved back from "${aside}" (${error instanceof Error ? error.message : String(error)})`,
			"No worktree folder changed; delete that file and run the command again.",
		);
	});
}

export interface WindowsMountAttemptDelta {
	readonly attachedNow: boolean;
	readonly addedPath: boolean;
	/** Observed attachment identity from this mount attempt, rechecked before rollback mutations. */
	readonly diskNumber: number;
	readonly diskGuid: string;
	readonly partitionGuid: string;
	readonly volumePath: string;
}

const windowsMountReceipts = new WeakMap<SnapshotMountContext, WindowsMountAttemptDelta>();
const deferredCwdRestoreContexts = new WeakSet<SnapshotMountContext>();
const windowsDeferredMountCwd = new WeakMap<SnapshotMountContext, string>();
const ownWindowsControllers = new WeakSet<SnapshotMountController>();
const ownLinuxControllers = new WeakSet<SnapshotMountController>();
const ownMacOsControllers = new WeakSet<SnapshotMountController>();

/** True only for a controller returned by {@link createDefaultMountController} on Windows. */
export function isBuiltInWindowsController(controller: SnapshotMountController): boolean {
	return ownWindowsControllers.has(controller);
}

export function parseWindowsMountAttemptDelta(stdout: string): WindowsMountAttemptDelta | undefined {
	for (const rawLine of stdout.split(/\r?\n/u).reverse()) {
		const line = rawLine.trim();
		if (!line.startsWith("MOUNTED\t")) continue;
		const [, attachedFlag, addedFlag, diskNumText = "", diskGuid = "", partitionGuid = "", volumePath = ""] =
			line.split("\t");
		if (
			(attachedFlag === "0" || attachedFlag === "1") &&
			(addedFlag === "0" || addedFlag === "1") &&
			/^\d+$/u.test(diskNumText) &&
			diskGuid.length > 0 &&
			partitionGuid.length > 0 &&
			volumePath.startsWith("\\\\?\\Volume{")
		) {
			const diskNumber = Number(diskNumText);
			if (Number.isSafeInteger(diskNumber)) {
				return {
					attachedNow: attachedFlag === "1",
					addedPath: addedFlag === "1",
					diskNumber,
					diskGuid,
					partitionGuid,
					volumePath,
				};
			}
		}
	}
	return undefined;
}

/** Per-call mount receipt recorded for the exact `SnapshotMountContext` object passed to the Windows controller. */
export function getWindowsMountReceipt(context: SnapshotMountContext): WindowsMountAttemptDelta | undefined {
	return windowsMountReceipts.get(context);
}

/** Keeps Atomic's process CWD off the mounted volume until post-mount access-path audit completes. */
export function deferWindowsMountCwdRestore(context: SnapshotMountContext): void {
	deferredCwdRestoreContexts.add(context);
}

/** Restores any CWD deferred by {@link deferWindowsMountCwdRestore} after post-mount verification passes. */
export function completeWindowsMountCwdRestore(context: SnapshotMountContext): void {
	const previousCwd = windowsDeferredMountCwd.get(context);
	if (previousCwd === undefined) return;
	windowsDeferredMountCwd.delete(context);
	try {
		process.chdir(previousCwd);
	} catch {
		// The process keeps its current folder.
	}
}
function createWindowsMountController(): SnapshotMountController {
	const cwdToRestoreByMount = new Map<string, string>();
	const runPsRaw = runWindowsPowerShell;
	const runPs = async (script: string, action: string, signal?: AbortSignal): Promise<CommandResult> => {
		const res = await runPsRaw(script, signal);
		if (res.exitCode !== 0) throw windowsCommandFailure(action, res);
		return res;
	};

	// The worktree's own folder (what it shows while the image is detached) refuses new files and folders for
	// everyone, from before the image is first mounted there and for good: Windows' counterpart of the read-only folder
	// on macOS and Linux. A program writing into the worktree by path while it is detached (during a save, after one
	// that ended a session, or after a crash) gets "Access is denied" instead of writing where mounting the image again
	// would hide it. The volume mounts at the folder all the same, and inside the mounted worktree its own permissions
	// apply. A program with its backup or restore privilege turned on can still make a folder there (new files stay
	// refused); a save keeps what it finds beside the worktree.
	// Whether that took is read back from the folder's own rules; when it didn't, the mount or save goes on (a save
	// still keeps beside the worktree what it finds there) and the reason is reported once (`unprotectedWorktreeFolder`).
	/** Sets the refusal on `mountPoint` (also while `imagePath`'s own volume is mounted there); why not, when it didn't. */
	const refuseNewEntries = async (mountPoint: string, imagePath?: string): Promise<string | undefined> => {
		const res = await runPsRaw(windowsRefuseNewEntriesScript(mountPoint, imagePath)).catch((error: unknown) => ({
			exitCode: 1,
			stdout: "",
			stderr: error instanceof Error ? error.message : String(error),
		}));
		const answer = res.stdout.trim().split(/\r?\n/u).at(-1) ?? "";
		if (res.exitCode === 0 && answer === "DENIED") return undefined;
		return answer.startsWith("NOT_DENIED\t")
			? answer.slice("NOT_DENIED\t".length).trim()
			: res.stderr.trim().split(/\r?\n/u)[0] || `PowerShell exited ${res.exitCode}`;
	};

	const prepareMountPoint = async (mountPoint: string): Promise<void> => {
		await prepareFolder(mountPoint);
		const unprotected = await refuseNewEntries(mountPoint);
		if (unprotected !== undefined) noteUnprotectedFolder(mountPoint, unprotected);
	};
	const prepareFolder = async (mountPoint: string): Promise<void> => {
		const kind = await mountFolderKindRefusal(mountPoint);
		if (kind !== undefined) throw kind;
		try {
			if ((await stat(mountPoint)).isDirectory()) return;
		} catch {
			// Missing, or a mount point whose volume is gone.
		}
		try {
			await mkdir(mountPoint, { recursive: true });
			return;
		} catch {
			// Node can't create or see through a mount point whose volume is gone (ENOENT): the script below removes it.
		}
		const res = await runPsRaw(windowsPrepareMountPointScript(mountPoint));
		const refusal = windowsMountRefusal(res.exitCode, res.stdout, { imagePath: "", mountPoint });
		if (refusal) throw refusal;
		if (res.exitCode !== 0) throw windowsCommandFailure(`prepare the mount folder "${mountPoint}"`, res);
	};

	/**
	 * Plays back the log of a worktree image a shutdown left attached, as Windows' own virtual disk service and qemu do
	 * on a writable open: Windows refuses to attach an image whose header names a pending log ("Access is denied"), and
	 * diskpart's attach and detach write the log into the image. Only on the way to the writable attach the caller asked
	 * for, which writes into the image anyway; a read-only check never comes here. It runs only when Windows says the
	 * image isn't attached, the image carries the disk identity of the caller's chain (when the caller names one), and
	 * diskpart's commands name its path exactly. Afterwards the header must name no log, the identity must be unchanged
	 * and Windows must say the image is detached again; otherwise the mount is refused, saying what to run by hand.
	 */
	const playBackPendingLog = async (
		imagePath: string,
		mountPoint: string,
		chain: string | undefined,
		signal?: AbortSignal,
	): Promise<void> => {
		const before = await readVhdxLogState(imagePath).catch(() => undefined);
		if (!before?.pending) return;
		const refuse = (detail: string, shownOwn = false) =>
			pendingLogError(imagePath, mountPoint, chain, detail, shownOwn);
		const attachment = await imageAttachment(imagePath, signal);
		// Attached, its log is in use rather than left over.
		if (attachment === "attached") return;
		if (attachment === "unknown") {
			throw refuse(
				"Windows didn't say whether the image is attached, and its file couldn't be opened for Atomic alone",
			);
		}
		if (chain !== undefined && (before.identity === undefined || foreignTo(before.identity, chain))) {
			throw refuse(`it doesn't carry the disk identity of chain ${chain}`);
		}
		if (!diskpartCanName(imagePath)) throw refuse("its path can't be written into diskpart's commands exactly");
		// Detached, and its chain's own when the caller named the chain.
		const shownOwn = chain !== undefined;
		const res = await runDiskpartPlayBack(
			imagePath,
			(why) =>
				refuse(
					`Atomic couldn't write diskpart's commands where only this account can change them (${why})`,
					shownOwn,
				),
			signal,
		);
		if (/^NOTADMIN\s*$/mu.test(res.stdout)) throw windowsNotAdministratorError();
		const after = await readVhdxLogState(imagePath).catch(() => undefined);
		const detached = await imageAttachment(imagePath, signal);
		const said = diskpartSaid(res);
		if (after === undefined) throw refuse(`Atomic couldn't read its headers after diskpart (${said})`);
		if (after.pending) {
			// The commands to run by hand only for an image that still shows its chain's identity and is detached.
			const stillOwn =
				shownOwn &&
				detached === "detached" &&
				after.identity !== undefined &&
				after.virtualDiskId === before.virtualDiskId &&
				sameDiskIdentity(before.identity, after.identity);
			throw refuse(`its log is still there after diskpart (${said})`, stillOwn);
		}
		if (after.virtualDiskId !== before.virtualDiskId || !sameDiskIdentity(before.identity, after.identity)) {
			throw refuse("its disk identity changed while diskpart attached it");
		}
		if (detached !== "detached") {
			throw refuse(
				detached === "attached"
					? "diskpart left it attached"
					: "Windows didn't say whether diskpart detached it again",
			);
		}
	};

	/** Whether Windows has `imagePath` attached ({@link windowsImageAttachmentScript}); `unknown` when nothing says. */
	const imageAttachment = windowsImageAttachment;

	const isImageAttached = async (imagePath: string): Promise<boolean> => {
		const res = await runPs(
			`(Get-DiskImage -ImagePath ${powershellLiteral(imagePath)} -ErrorAction SilentlyContinue).Attached`,
			`check whether "${imagePath}" is attached`,
		);
		return res.stdout.trim() === "True";
	};

	return {
		prepareMountPoint,

		async createImage({ imagePath, sizeBytes, format, signal }) {
			if (format !== "vhdx-ntfs") {
				throw new SnapshotError({
					code: "os-mismatch",
					message: `Windows cannot create image format "${format}" (expected "vhdx-ntfs").`,
					retryable: false,
				});
			}
			await mkdir(dirname(imagePath), { recursive: true, mode: 0o700 });
			// The image is made under a new name in its own folder, and diskpart's commands are written there: only this
			// account may change that folder, since the commands run elevated.
			await assertPrivateStateFolder(dirname(imagePath));
			// A folder only this creation makes and uses: whatever is in it is this creation's own, even when the script's
			// answer is lost to a stop.
			const stagingDir = await mkdtemp(join(dirname(imagePath), `${NEW_IMAGE_PREFIX}${await tempOwnerName()}-`));
			const staged = join(stagingDir, "image.vhdx");
			let failure: unknown;
			let res: CommandResult | undefined;
			try {
				res = await runPsRaw(windowsCreateImageScript(imagePath, sizeBytes, staged), signal);
			} catch (error) {
				failure = error;
			}
			if (res?.exitCode === WINDOWS_CREATE_STAGED_TAKEN) {
				// Something else put a file in this creation's own folder: the script ran nothing, and it is left alone.
				throw windowsCommandFailure(`create VHDX "${imagePath}"`, res);
			}
			if (res?.exitCode === 0 && signal?.aborted) {
				// Stopped once the new image was set up and detached, before it was put in place: nothing was replaced.
				failure = signal.reason ?? new Error("Aborted");
			} else if (res?.exitCode === 0) {
				// The new image is set up and detached. Putting it in place is one rename, made here after the script ended
				// and after the last look at the stop signal: from the rename on, the result is the rename's own.
				try {
					await rename(staged, imagePath);
				} catch (error) {
					failure = new SnapshotError({
						code: "io",
						message: `Could not move the new image "${staged}" to "${imagePath}": ${error instanceof Error ? error.message : String(error)}`,
						retryable: false,
						cause: error,
					});
				}
				if (failure === undefined) {
					await removeStaging(stagingDir, staged);
					return;
				}
			} else if (res !== undefined) {
				failure = windowsCommandFailure(`create VHDX "${imagePath}"`, res);
			}
			// The script stopped part way, or was stopped: here, where a stop can't cut it short, detach what it attached
			// and confirm it, keeping the new image when it is or may still be attached.
			let left: string;
			const made = await presence(staged);
			if (made === "absent") left = "GONE";
			else if (made === "unknown") left = "UNKNOWN";
			else {
				left = await runPsRaw(windowsSettleNewImageScript(staged)).then(
					(settled) =>
						settled.exitCode === 0 ? (settled.stdout.trim().split(/\r?\n/u).at(-1) ?? "UNKNOWN") : "UNKNOWN",
					() => "UNKNOWN",
				);
			}
			// An attach still under way when the script was stopped can land after the check: a file Windows won't let go
			// of is kept and named like one shown attached.
			if (left === "DETACHED" || left === "GONE") {
				await removeStaging(stagingDir, staged);
				if ((await presence(staged)) !== "absent") left = "UNKNOWN";
			}
			if (left === "DETACHED" || left === "GONE") throw failure;
			const reason = toSnapshotError(failure);
			throw new SnapshotError({
				code: "io",
				retryable: false,
				message:
					`${reason.message} The new image "${staged}" ${left === "ATTACHED" ? "is still attached" : "may still be attached"}, so Atomic kept it: ` +
					`detach it in an administrator PowerShell with \`Dismount-DiskImage -ImagePath ${powershellLiteral(staged)}\`, then delete its folder "${stagingDir}".`,
				cause: new NewImageLeftAttached(staged),
			});
		},

		async mount(mountContext) {
			const { imagePath, mountPoint, chain, signal } = mountContext;
			await prepareMountPoint(mountPoint);
			await playBackPendingLog(imagePath, mountPoint, chain, signal);
			// A file whose log wasn't written back can't be read before attaching; the checks after attaching still run.
			let identity = await readVhdxIdentity(imagePath).catch(() => undefined);
			if (identity && chain !== undefined) {
				if (foreignTo(identity, chain) && !(await isImageAttached(imagePath))) {
					await setVhdxIdentity(imagePath, chainVhdxIdentity(chain));
					identity = await readVhdxIdentity(imagePath);
				}
			}
			const expected = identity
				? { diskGuid: identity.diskGuid, partitionGuids: identity.partitions.map((p) => p.uniqueGuid) }
				: undefined;
			const res = await runPsRaw(windowsMountImageScript(imagePath, mountPoint, expected), signal);
			const refusal = windowsMountRefusal(res.exitCode, res.stdout, { imagePath, mountPoint });
			if (refusal) throw refusal;
			// The script stops with NOTADMIN first when it doesn't run elevated, so a refusal after that isn't about privileges.
			if (res.exitCode !== 0) {
				throw windowsCommandFailure(`mount VHDX "${imagePath}" at "${mountPoint}"`, res, { elevated: true });
			}
			const delta = parseWindowsMountAttemptDelta(res.stdout);
			if (delta === undefined) {
				throw new SnapshotError({
					code: "io",
					message: `Mounting VHDX "${imagePath}" at "${mountPoint}" succeeded without reporting its mount receipt; refusing to proceed with unknown attachment ownership.`,
					retryable: false,
				});
			}
			windowsMountReceipts.set(mountContext, delta);
			const previousCwd = cwdToRestoreByMount.get(resolve(mountPoint).toUpperCase());
			if (previousCwd !== undefined) {
				cwdToRestoreByMount.delete(resolve(mountPoint).toUpperCase());
				if (deferredCwdRestoreContexts.has(mountContext)) {
					windowsDeferredMountCwd.set(mountContext, previousCwd);
				} else {
					try {
						process.chdir(previousCwd);
					} catch {
						// The process keeps its current folder.
					}
				}
			}
		},

		async verifyMountIdentity({ imagePath, mountPoint, signal }: SnapshotMountContext): Promise<void> {
			const res = await runPsRaw(windowsVerifyMountScript(imagePath, mountPoint), signal);
			const refusal = windowsMountRefusal(res.exitCode, res.stdout, { imagePath, mountPoint });
			if (refusal) throw refusal;
			if (res.exitCode !== 0) throw windowsCommandFailure(`check which volume "${mountPoint}" shows`, res);
		},

		async unmount({ imagePath, mountPoint, force, forceWhenOnlyHeldBy, signal }) {
			// The folder refuses new files from before the image leaves it, also a worktree an earlier version mounted
			// without that: set on the folder itself while the worktree's own volume is still mounted there.
			const unprotectedBefore = await refuseNewEntries(mountPoint, imagePath);
			// This process's own current folder inside the worktree would keep the volume in use.
			const previousCwd = process.cwd();
			const movedOff = isSameOrInsidePath(mountPoint, previousCwd);
			if (movedOff) {
				try {
					process.chdir(dirname(resolve(mountPoint)));
				} catch {
					// The volume lock below reports this process if it still holds the folder.
				}
			}
			const restoreCwd = (): void => {
				if (!movedOff) return;
				try {
					process.chdir(previousCwd);
				} catch {
					// The process keeps its current folder.
				}
			};
			let res: CommandResult;
			try {
				let lastRunMs = 0;
				const detach = async (): Promise<CommandResult> => {
					const startedAt = performance.now();
					try {
						return await runPsRaw(windowsUnmountImageScript(imagePath, mountPoint, { force }), signal);
					} finally {
						lastRunMs = performance.now() - startedAt;
					}
				};
				res = await detach();
				// Something Windows can't name, usually an antivirus scan or the search indexer reading a volume that was just
				// written, can hold it for a few seconds: the detach is tried again for up to about 7 seconds after it was first
				// refused, timed on a clock that changes to the time of day don't move (see windowsUnnamedHolderRetryWait),
				// before it is refused. A program Windows names refuses it at once.
				const refusedAt = performance.now();
				for (let retry = 0; !force && res.exitCode === 3 && windowsHolders(res.stdout).length === 0; retry += 1) {
					const wait = windowsUnnamedHolderRetryWait(retry, performance.now() - refusedAt, lastRunMs);
					if (wait === undefined) break;
					await sleepFor(wait, signal ? { signal } : undefined);
					// A timer can wake late: no try starts once it no longer fits.
					if (!windowsUnnamedHolderTryFits(performance.now() - refusedAt, lastRunMs)) break;
					res = await detach();
				}
			} catch (error) {
				restoreCwd();
				throw error;
			}
			let holders = windowsHolders(res.stdout);
			// When only the processes the caller lets go hold the worktree (the shells that started Atomic, which only
			// have their current folder there), detach anyway, as `force` does.
			let onlyLetGo = false;
			try {
				onlyLetGo =
					res.exitCode === 3 &&
					!force &&
					forceWhenOnlyHeldBy !== undefined &&
					forceWhenOnlyHeldBy.length > 0 &&
					(await windowsHeldOnlyBy(res.stdout, forceWhenOnlyHeldBy, signal));
			} catch (error) {
				restoreCwd();
				throw error;
			}
			if (onlyLetGo) {
				try {
					res = await runPsRaw(windowsUnmountImageScript(imagePath, mountPoint, { force: true }), signal);
				} catch (error) {
					restoreCwd();
					throw error;
				}
				const forcedHolders = windowsHolders(res.stdout);
				if (forcedHolders.length > 0) holders = forcedHolders;
			}
			if (res.exitCode === 3) {
				restoreCwd();
				throw windowsBusyError(mountPoint, holders.slice(0, 8));
			}
			if (res.exitCode === WINDOWS_UNMOUNT_IMAGE_IN_USE) {
				restoreCwd();
				throw windowsImageInUseError(mountPoint, imagePath, holders.slice(0, 8));
			}
			if (res.exitCode !== 0) {
				restoreCwd();
				throw windowsCommandFailure(`dismount VHDX "${imagePath}"`, res);
			}
			if (movedOff) cwdToRestoreByMount.set(resolve(mountPoint).toUpperCase(), previousCwd);
			if (unprotectedBefore !== undefined) {
				// This detach ran with the folder taking new files: that is reported even when it refuses them from now on.
				noteUnprotectedFolder(mountPoint, unprotectedBefore);
				await refuseNewEntries(mountPoint);
			}
			// After that retry, whether or not it took, so a slow or stopped sweep never delays it.
			await deleteLeftoverShadows(imagePath);
			return holders.length > 0 ? { forcedWhileInUse: holders } : undefined;
		},

		async attachedDevices(imagePath: string): Promise<readonly string[]> {
			const img = powershellLiteral(imagePath);
			const res = await runPsRaw(`$img = ${img}; ${WINDOWS_IMAGE_ATTACHED}`);
			const answer = res.stdout.trim().split(/\r?\n/u).at(-1);
			if (res.exitCode !== 0 || (answer !== "attached" && answer !== "detached")) {
				throw new Error(res.stderr.trim() || `Get-DiskImage exited ${res.exitCode}`);
			}
			return answer === "attached" ? [imagePath] : [];
		},

		async checkpoint({ imagePath, mountPoint, signal }) {
			// A shadow copy outlives a killed process or a power cut, so the save records it next to the image
			// before making it and the next save (or detach) deletes what a crash left.
			await deleteLeftoverShadows(imagePath);
			const marker = newShadowMarkerPath(imagePath);
			// The record names this process by its id and its start, so a later save can tell whether it still runs.
			const started = await processStartTokenAsync(process.pid).catch(() => undefined);
			const owner = { pid: process.pid, ...(started !== undefined ? { started } : {}) };
			// On the disk before the shadow copy exists, so a save cut off by a power loss leaves the record that deletes it.
			await writeFileWhole(marker, JSON.stringify(owner), { durable: true });
			await fdatasyncFile(marker).catch(() => {});
			const res = await runPsRaw(
				windowsCheckpointImageScript(imagePath, mountPoint, { markerPath: marker, owner }),
				signal,
			);
			const lines = res.stdout.split(/\r?\n/u);
			if (res.exitCode === 4) {
				await unlink(marker).catch(() => {});
				const reason =
					lines.find((line) => line.startsWith("UNAVAILABLE\t"))?.slice("UNAVAILABLE\t".length) ?? "unknown";
				throw new SnapshotError({
					code: "no-quick-copy",
					message: `Windows can't make a shadow copy of the worktree image here: ${reason.trim()}.`,
					retryable: false,
				});
			}
			const shadow = lines.find((line) => line.startsWith("SHADOW\t"))?.split("\t");
			if (res.exitCode !== 0 || !shadow?.[1] || !shadow[2]) {
				await deleteOwnShadow(marker, signal);
				const msg = res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`;
				throw new SnapshotError({
					code: "io",
					message: `Failed to make a shadow copy of "${imagePath}": ${msg}`,
					retryable: true,
				});
			}
			const shadowId = shadow[1].trim();
			try {
				await writeFileWhole(marker, JSON.stringify({ ...owner, shadowId }), { durable: true });
			} catch (error) {
				// The caller never gets a handle to release this shadow copy with, so it goes now, by the id Windows
				// returned, even when the save was cancelled meanwhile.
				await deleteRecordedShadow(shadowId, marker);
				throw error;
			}
			await fdatasyncFile(marker).catch(() => {});
			return { clonePath: shadow[2].trim(), handle: { shadowId, marker } };
		},

		async release({ handle, signal }) {
			const { shadowId, marker } = (handle ?? {}) as { readonly shadowId?: unknown; readonly marker?: unknown };
			if (typeof shadowId !== "string") return;
			await runPs(windowsReleaseCheckpointScript(shadowId), `delete shadow copy ${shadowId}`, signal);
			if (typeof marker === "string") await unlink(marker).catch(() => {});
		},

		async isMounted(mountPoint: string): Promise<boolean> {
			return (await this.mountedImagePath!(mountPoint)) !== undefined;
		},

		async mountedImagePath(mountPoint: string): Promise<string | undefined> {
			if (await windowsNothingMountedAt(mountPoint)) return undefined;
			const mp = powershellLiteral(trimTrailingChar(mountPoint, 0x5c));
			// An error answers "can't tell" (exit 5), never "nothing is mounted there".
			const script = [
				"$ErrorActionPreference = 'Stop'",
				`$target = ${mp}`,
				"try {",
				`  ${WINDOWS_PARTITION_AT_TARGET}`,
				`  if ($part) {`,
				`    $disk = Get-CimInstance -Namespace root/Microsoft/Windows/Storage -ClassName MSFT_Disk -Filter ('Number = ' + [uint32]$part.DiskNumber)`,
				`    $img = if ($disk -and $disk.Location) { $disk.Location } else { '' }`,
				`    if (-not $img) { $img = 'MOUNTED:' + $part.DiskNumber }`,
				`    Write-Output $img`,
				`  }`,
				"} catch { Write-Output ('UNKNOWN' + [char]9 + $_.Exception.Message); exit 5 }",
				"exit 0",
			].join("; ");
			const res = await runPsRaw(script);
			if (res.exitCode !== 0) {
				const reason =
					res.stdout
						.split(/\r?\n/u)
						.find((line) => line.startsWith("UNKNOWN\t"))
						?.slice("UNKNOWN\t".length)
						.trim() ||
					res.stderr.trim() ||
					`PowerShell exited ${res.exitCode}`;
				throw new SnapshotError({
					code: "io",
					message: `Windows couldn't tell whether a worktree image is mounted at "${mountPoint}": ${reason}`,
					retryable: true,
				});
			}
			const out = res.stdout.trim();
			return out.length > 0 ? out : undefined;
		},
	};
}

function isSameOrInsidePath(parentDir: string, candidatePath: string): boolean {
	return resolve(parentDir) === resolve(candidatePath) || isPathConfinedUnder(parentDir, candidatePath);
}

async function ensureMacOsVolumeHygiene(mountPoint: string): Promise<void> {
	// Only write `.fseventsd/no_log` and `.git/info/exclude` once a Git repo exists inside the mounted
	// volume so an empty freshly mounted base volume stays empty for initial checkout.
	const gitExclude = join(mountPoint, ".git", "info", "exclude");
	let hasGitRepo = false;
	try {
		const existing = await readFile(gitExclude, "utf8");
		hasGitRepo = true;
		const wanted = ["/.fseventsd/", "/.Spotlight-V100/", "/.Trashes/", "/.TemporaryItems/"];
		const missing = wanted.filter((entry) => !existing.split(/\r?\n/u).includes(entry));
		if (missing.length > 0) {
			const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
			await appendFile(gitExclude, `${prefix}${missing.join("\n")}\n`);
		}
	} catch {
		// Not yet populated with a Git worktree.
	}
	if (!hasGitRepo) return;
	const fseventsDir = join(mountPoint, ".fseventsd");
	try {
		await mkdir(fseventsDir, { recursive: true });
		await writeFile(join(fseventsDir, "no_log"), "", { flag: "wx" }).catch(() => {});
	} catch {
		// Best-effort volume hygiene.
	}
}

/** How long a busy macOS detach keeps waiting while only git holds the worktree, and how often it tries again. */
const MACOS_GIT_WAIT_MS = 120_000;
const MACOS_GIT_POLL_MS = 2_000;

function isGitProcess(holder: string): boolean {
	return /^git(-[\w-]+)? \(pid \d+\)$/u.test(holder);
}

/** Waits before each retry of a busy macOS detach; after the last one the detach is reported busy. */
const MACOS_DETACH_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

function waitedSeconds(attempts: number): number {
	return MACOS_DETACH_RETRY_DELAYS_MS.slice(0, attempts - 1).reduce((sum, ms) => sum + ms, 0) / 1000;
}

/** `command (pid N)` for up to `limit` processes `lsof` finds using the volume mounted at `mountPoint`. */
async function macOsVolumeHolders(mountPoint: string, limit = 6): Promise<string[]> {
	const lsof = await runCommandAsync("lsof", ["-F", "pc", "+f", "--", mountPoint]).catch(() => undefined);
	if (lsof?.exitCode !== 0 || !lsof.stdout.trim()) return [];
	return lsofHolders(lsof.stdout, limit);
}

/**
 * What a macOS folder shows: the disk image `hdiutil info` lists mounted there (its real path), else the device the
 * mount table lists there, else nothing. `unknown` when neither can tell, so a missing answer is never taken for
 * "nothing is mounted". `unreadable` when hdiutil lists an image there but the folder can't be read.
 */
type MacOsFolderShows =
	| { readonly kind: "volume"; readonly volume: string }
	| ({ readonly kind: "unreadable"; readonly volume: string; readonly chain?: string } & MacOsUnreadableRoot)
	| { readonly kind: "nothing" }
	| { readonly kind: "unknown"; readonly reason: string };

/**
 * Why a mounted worktree's folder can't be read: the program serving its disk image has ended (`server-ended`), reading
 * the folder fails with an I/O error (`read-failed`), or this account may not open it or a folder above it
 * (`permission`).
 */
interface MacOsUnreadableRoot {
	readonly code: string;
	readonly message: string;
	readonly reason: "server-ended" | "read-failed" | "permission";
}

/**
 * Whether the folder `root`, where hdiutil lists a mounted image, can't be read. EIO and ENXIO are I/O errors from the
 * image. EACCES is a permission problem: the folder's or an ancestor's mode or access control list denies this
 * account, which says nothing about the image itself.
 */
async function macOsUnreadableRoot(root: string): Promise<MacOsUnreadableRoot | undefined> {
	try {
		const dir = await opendir(root);
		try {
			await dir.read();
		} finally {
			await dir.close().catch(() => {});
		}
		return undefined;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EACCES" && code !== "EIO" && code !== "ENXIO") return undefined;
		const message = error instanceof Error ? error.message : String(error);
		return { code, message, reason: code === "EACCES" ? "permission" : "read-failed" };
	}
}

/**
 * Whether the process `hdiutil info` lists as serving a mounted disk image has ended. Then the volume stopped
 * responding, though macOS may still list it as mounted and its folder may read as empty without an error (as on Intel
 * Macs after the image's hdid helper was killed). Undefined while it runs, or when no process is listed.
 */
function macOsImageServerGone(processId: number | undefined): MacOsUnreadableRoot | undefined {
	if (processId === undefined || !Number.isSafeInteger(processId) || processId <= 0) return undefined;
	try {
		process.kill(processId, 0);
		return undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") return undefined;
		return {
			code: "ESRCH",
			message: `the program serving it (process ${processId}) has stopped`,
			reason: "server-ended",
		};
	}
}

/**
 * The refusal for a mounted worktree whose folder can't be read. Nothing is detached here, and neither `--force` nor a
 * fork is offered: the image file holds every change. When the program serving the image has ended, macOS's detach
 * commands can't remove the mount and only a restart clears it; after an I/O error, a forced detach may; a permission
 * problem gets the read error and what to check.
 */
function macOsUnreadableError(
	mountPoint: string,
	shows: { readonly volume: string; readonly chain?: string } & MacOsUnreadableRoot,
): SnapshotError {
	const folder = quoteShellWord(mountPoint);
	const remount = `\`atomic snapshots restore --into ${folder}\`, which mounts the worktree again with what reached its image. `;
	const meanwhile =
		`To keep working before then, restore the last save into an empty folder: \`atomic snapshots restore --chain ${shows.chain !== undefined ? quoteShellWord(shows.chain) : "CHAIN_ID"} --into NEW_FOLDER\`` +
		`${shows.chain !== undefined ? "" : ", where CHAIN_ID is the worktree's chain"}.`;
	const message =
		shows.reason === "server-ended"
			? `The worktree's disk image stopped responding: macOS still lists "${shows.volume}" as mounted at "${mountPoint}", but ${shows.message}. ` +
				"macOS's detach commands can't remove it, and restarting the Mac clears it; Atomic left it as it is. " +
				`After the restart, run ${remount}${meanwhile}`
			: shows.reason === "read-failed"
				? `The worktree's disk image isn't responding: macOS lists "${shows.volume}" as mounted at "${mountPoint}", but reading its files fails (${shows.code}). ` +
					`Atomic left it as it is. Detach it with \`hdiutil detach -force ${folder}\`, or restart the Mac if that doesn't remove it. ` +
					`Then run ${remount}${meanwhile}`
				: `Atomic can't read the worktree folder "${mountPoint}" (${shows.message}), so it left the worktree as it is. ` +
					"Make sure your account can open that folder and every folder above it, then run the command again.";
	return new SnapshotError({ code: "io", message, retryable: false });
}

function macOsFoldedKey(path: string): string {
	return path.normalize("NFD").toUpperCase();
}

/**
 * Matches one line of macOS `mount` output (`<device> on <mountpoint> (<options>)`) against exact `target` without a
 * greedy regex, rejecting carriage returns and handling mount paths containing `" on "` or `" ("`.
 */
function matchMacOsMountLineExact(line: string, target: string): string | undefined {
	if (line.includes("\r")) return undefined;
	const optsStart = line.lastIndexOf(" (");
	if (optsStart <= 0 || !line.endsWith(")")) return undefined;
	const head = line.slice(0, optsStart);
	const suffix = ` on ${target}`;
	if (!head.endsWith(suffix) || head.length <= suffix.length) return undefined;
	return head.slice(0, head.length - suffix.length);
}

/**
 * Extracts a case/NFD-similar `(device, mountPoint)` candidate from a macOS `mount` line for filesystem-identity
 * verification when no exact match was found.
 */
function matchMacOsMountLineSimilar(
	line: string,
	normalizedTarget: string,
): { readonly volume: string; readonly mountPoint: string } | undefined {
	if (line.includes("\r")) return undefined;
	const optsStart = line.lastIndexOf(" (");
	if (optsStart <= 0 || !line.endsWith(")")) return undefined;
	const head = line.slice(0, optsStart);
	const suffix = ` ON ${normalizedTarget}`;
	const normalizedHead = macOsFoldedKey(head);
	if (!normalizedHead.endsWith(suffix) || normalizedHead.length <= suffix.length) return undefined;
	for (let pos = head.indexOf(" on "); pos > 0; pos = head.indexOf(" on ", pos + 1)) {
		const candidateMp = head.slice(pos + 4);
		if (macOsFoldedKey(candidateMp) === normalizedTarget) {
			return { volume: head.slice(0, pos), mountPoint: candidateMp };
		}
	}
	return undefined;
}

/**
 * Whether `candidate` and `target` are proven by the filesystem to be the exact same non-symlink directory (`dev` + `ino`).
 * Returns `"same"`, `"different"`, or `"unknown"` when either path cannot be verified cleanly.
 */
async function sameMacOsMountDirectory(candidate: string, target: string): Promise<"same" | "different" | "unknown"> {
	try {
		const [candStat, targetStat] = await Promise.all([
			lstat(candidate, { bigint: true }),
			lstat(target, { bigint: true }),
		]);
		return candStat.isDirectory() &&
			targetStat.isDirectory() &&
			candStat.dev === targetStat.dev &&
			candStat.ino === targetStat.ino
			? "same"
			: "different";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		return code === "ENOENT" ? "different" : "unknown";
	}
}

async function macOsFolderShows(mountPoint: string, signal?: AbortSignal): Promise<MacOsFolderShows> {
	const { target, resolved, reason: resolveReason } = await resolvePosixMountLookupTarget(mountPoint);
	const normalizedTarget = macOsFoldedKey(target);
	const similarHdiutilCandidates: {
		readonly mp: string;
		readonly image: string;
		readonly blockProcess: number | undefined;
	}[] = [];
	try {
		const info = await runCommandAsync("hdiutil", ["info"], signal ? { signal } : {});
		if (info.exitCode === 0) {
			let currentImagePath: string | undefined;
			// The first device of an image's block is its whole disk; detaching it detaches the image.
			// The process `hdiutil info` lists as serving the image of the current block, when it lists one.
			let blockProcess: number | undefined;
			for (const line of info.stdout.split("\n")) {
				if (line.startsWith("image-path")) {
					const colon = line.indexOf(":");
					if (colon >= 0 && line.slice("image-path".length, colon).trim() === "") {
						const value = line.slice(colon + 1).trim();
						if (value.length > 0) currentImagePath = value;
						continue;
					}
				}
				if (line.startsWith("===")) {
					currentImagePath = undefined;
					blockProcess = undefined;
					continue;
				}
				const processId = /^process ID\s*:\s*(\d+)\s*$/u.exec(line)?.[1];
				if (processId !== undefined) {
					blockProcess = Number(processId);
					continue;
				}
				const cols = line.split("\t");
				const mp = cols[cols.length - 1]?.trim();
				if (mp && currentImagePath) {
					if (mp === target) {
						const image = currentImagePath;
						const volume = await realpath(image).catch(() => resolve(image));
						const unreadable = macOsImageServerGone(blockProcess) ?? (await macOsUnreadableRoot(target));
						return unreadable
							? {
									kind: "unreadable",
									volume,
									// Only a hint for the message: failing to find it never changes what the folder shows.
									...(await macOsWorktreeChain(image, target).catch(() => ({}))),
									...unreadable,
								}
							: { kind: "volume", volume };
					}
					if (macOsFoldedKey(mp) === normalizedTarget) {
						similarHdiutilCandidates.push({ mp, image: currentImagePath, blockProcess });
					}
				}
			}
			// Only after checking all exact rows: check any case/NFD-similar row by filesystem directory identity
			// so distinct `work` and `WORK` folders on case-sensitive APFS are never conflated.
			for (const cand of similarHdiutilCandidates) {
				const relation = await sameMacOsMountDirectory(cand.mp, target);
				if (relation === "same") {
					const volume = await realpath(cand.image).catch(() => resolve(cand.image));
					const unreadable = macOsImageServerGone(cand.blockProcess) ?? (await macOsUnreadableRoot(target));
					return unreadable
						? {
								kind: "unreadable",
								volume,
								...(await macOsWorktreeChain(cand.image, target).catch(() => ({}))),
								...unreadable,
							}
						: { kind: "volume", volume };
				}
				if (relation === "unknown") {
					return {
						kind: "unknown",
						reason: `cannot confirm whether "${cand.mp}" and "${target}" are the same folder`,
					};
				}
			}
		}
	} catch (error) {
		// A stop ends the look; any other failure leaves it to the mount table below.
		if (signal?.aborted) throw error;
	}
	let res: CommandResult;
	try {
		res = await runCommandAsync("mount", [], signal ? { signal } : {});
	} catch (error) {
		if (signal?.aborted) throw error;
		return { kind: "unknown", reason: error instanceof Error ? error.message : String(error) };
	}
	if (res.exitCode !== 0) return { kind: "unknown", reason: res.stderr.trim() || `mount exited ${res.exitCode}` };
	const similarMountCandidates: { readonly volume: string; readonly mountPoint: string }[] = [];
	for (const line of res.stdout.split("\n")) {
		const exactVolume = matchMacOsMountLineExact(line, target);
		if (exactVolume !== undefined) return { kind: "volume", volume: exactVolume };
		const similar = matchMacOsMountLineSimilar(line, normalizedTarget);
		if (similar !== undefined) similarMountCandidates.push(similar);
	}
	for (const cand of similarMountCandidates) {
		const relation = await sameMacOsMountDirectory(cand.mountPoint, target);
		if (relation === "same") return { kind: "volume", volume: cand.volume };
		if (relation === "unknown") {
			return {
				kind: "unknown",
				reason: `cannot confirm whether "${cand.mountPoint}" and "${target}" are the same folder`,
			};
		}
	}
	if (!resolved) {
		return { kind: "unknown", reason: resolveReason ?? `cannot resolve canonical path for "${mountPoint}"` };
	}
	return { kind: "nothing" };
}

/**
 * The chain the worktree mounted at `mountPoint` from the image at `imagePath` saves to, from the record beside the
 * image: only a record that names this image, by real path and by the device and file its stamp records, and this
 * folder, with a chain ID that a command line takes. Otherwise none, and the message asks for the chain instead.
 */
async function macOsWorktreeChain(imagePath: string, mountPoint: string): Promise<{ readonly chain?: string }> {
	const marker = await readChainMarkerNoFollow(dirname(imagePath)).catch(() => undefined);
	const stamp: unknown = marker?.imageStamp;
	if (
		marker === undefined ||
		typeof marker.mountPoint !== "string" ||
		typeof stamp !== "object" ||
		stamp === null ||
		typeof (stamp as { dev?: unknown }).dev !== "string" ||
		typeof (stamp as { ino?: unknown }).ino !== "string"
	) {
		return {};
	}
	const { dev, ino } = stamp as { readonly dev: string; readonly ino: string };
	const image = await realpath(imagePath).catch(() => undefined);
	if (image === undefined || (await realpath(marker.imagePath).catch(() => undefined)) !== image) return {};
	const folder = await realFolderPath(mountPoint);
	if (folder === undefined || (await realFolderPath(marker.mountPoint)) !== folder) return {};
	const st = await lstat(image, { bigint: true }).catch(() => undefined);
	if (st === undefined || st.dev.toString() !== dev || st.ino.toString() !== ino) return {};
	// A chain ID that starts with "-" or "." would read as an option or a folder on the command line it is put in.
	return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/u.test(marker.chain) ? { chain: marker.chain } : {};
}

/**
 * The real path of `folder`, found from the folder above it, so a volume mounted there that stopped responding is
 * never read. Undefined when the folder above can't be resolved.
 */
async function realFolderPath(folder: string): Promise<string | undefined> {
	const path = resolve(folder);
	const parent = await realpath(dirname(path)).catch(() => undefined);
	return parent === undefined ? undefined : join(parent, basename(path));
}

/** The refusal of a detach where Atomic can't tell what a macOS folder shows. */
function macOsFolderUnknownError(mountPoint: string, reason: string): SnapshotError {
	return new SnapshotError({
		code: "io",
		message: `Atomic couldn't tell what "${mountPoint}" shows (${reason}), so it didn't detach or save anything there. Run the command again.`,
		retryable: true,
	});
}

/**
 * Refusals of a detach attempt whose check of the folder failed (another volume, or one Atomic can't identify): the
 * attempt ran no detach command, so a save only reports them and never mounts anything over the folder.
 */
const detachIdentityRefusals = new WeakSet<SnapshotError>();

/**
 * Whether `holders` (`name (pid N)` entries, as a detach lists the programs using a worktree) name at least one
 * process and only processes in `pids`. An entry without a process ID never counts as one of them.
 */
export function heldOnlyBy(holders: readonly string[], pids: readonly number[]): boolean {
	return holders.length > 0 && holdersOutside(holders, pids).length === 0;
}

/** The entries of `holders` that are not one of `pids` (an entry without a process ID never is). */
export function holdersOutside(holders: readonly string[], pids: readonly number[]): string[] {
	const allowed = new Set(pids);
	return holders.filter((holder) => {
		const pid = /\(pid (\d+)\)$/u.exec(holder)?.[1];
		return pid === undefined || !allowed.has(Number(pid));
	});
}

/** A listed process: its parent, and on Windows when it started, when the listing says (see readWindowsProcessTable). */
interface ListedProcess {
	readonly parent: number;
	readonly started?: bigint;
}

/** `pid parent [start]` lines, as the process table listings print them, by process ID. */
function parseProcessTable(stdout: string): Map<number, ListedProcess> {
	const listed = new Map<number, ListedProcess>();
	for (const line of stdout.split(/\r?\n/u)) {
		const [pid = "", parent = "", started = ""] = line.trim().split(/\s+/u);
		if (!/^\d+$/u.test(pid) || !/^\d+$/u.test(parent)) continue;
		// Windows' ticks are near 1.3e17, past what a JavaScript number holds exactly: they are compared as bigints.
		listed.set(Number(pid), {
			parent: Number(parent),
			...(/^\d+$/u.test(started) ? { started: BigInt(started) } : {}),
		});
	}
	return listed;
}

/**
 * Windows' process table: each process's parent, and when it started in 100-ns ticks since 1601 UTC as
 * `ToFileTimeUtc` gives it (Windows lists the start to the microsecond). Empty when it can't be read.
 */
async function readWindowsProcessTable(signal?: AbortSignal): Promise<Map<number, ListedProcess>> {
	const listed = await runCommandAsync(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() })" }',
		],
		{ signal },
	).catch((error: unknown) => {
		// A stopped caller stops here too; a listing that fails otherwise is an empty one.
		if (signal?.aborted) throw error;
		return undefined;
	});
	return parseProcessTable(listed?.exitCode === 0 ? listed.stdout : "");
}

/** Every process's parent, from one `ps` listing (empty when it can't be read). */
async function readPosixProcessTable(): Promise<Map<number, ListedProcess>> {
	// An absolute path first: a session can run with a PATH that doesn't list /bin.
	const listed = await runCommandAsync("/bin/ps", ["-A", "-o", "pid=,ppid="])
		.catch(() => runCommandAsync("ps", ["-A", "-o", "pid=,ppid="]))
		.catch(() => undefined);
	return parseProcessTable(listed?.stdout ?? "");
}

/** The processes that started this one, nearest first: its parent, that one's parent, and so on (at most 32). */
export async function ancestorProcessIds(): Promise<number[]> {
	if (process.platform === "win32") return [...windowsAncestorsIn(await readWindowsProcessTable()).keys()];
	return ancestorsIn(await readPosixProcessTable());
}

function ancestorsIn(parentOf: ReadonlyMap<number, ListedProcess>): number[] {
	// Without a listing, only the parent the operating system gave this process is known.
	if (parentOf.size === 0) return process.ppid > 1 ? [process.ppid] : [];
	const ids: number[] = [];
	for (
		let pid = process.ppid;
		pid > 1 && !ids.includes(pid) && ids.length < 32;
		pid = parentOf.get(pid)?.parent ?? 0
	) {
		ids.push(pid);
	}
	return ids;
}

/**
 * The processes that started this one on Windows, nearest first, with when each started (at most 32). Windows keeps a
 * process's parent ID after that parent exits and gives the ID to later processes, so a listed parent counts only when
 * it is listed as starting before its child: the walk stops at a parent listed as starting later or at the same time,
 * or without a start. Without this process in the listing (or without a listing) there are none: then the parent ID
 * this process was given may name a later process too.
 */
function windowsAncestorsIn(listed: ReadonlyMap<number, ListedProcess>): Map<number, bigint> {
	const ancestors = new Map<number, bigint>();
	let child = listed.get(process.pid);
	while (child?.started !== undefined && ancestors.size < 32) {
		const childStarted = child.started;
		const pid = child.parent;
		const parent = listed.get(pid);
		if (pid <= 1 || pid === process.pid || ancestors.has(pid)) break;
		if (parent?.started === undefined || parent.started >= childStarted) break;
		ancestors.set(pid, parent.started);
		child = parent;
	}
	return ancestors;
}

/**
 * Each process that `HOLDER<tab><pid><tab><name><tab><start>` lines name, with when it started (Restart Manager's
 * 100-ns ticks since 1601 UTC); undefined where a line gives no start, or lines naming it give different ones.
 */
function windowsHolderStarts(stdout: string): Map<number, bigint | undefined> {
	const starts = new Map<number, bigint | undefined>();
	for (const line of stdout.split(/\r?\n/u)) {
		if (!line.startsWith("HOLDER\t")) continue;
		const [, pid = "", , start = ""] = line.split("\t");
		if (!/^\d+$/u.test(pid)) continue;
		const started = /^\d+$/u.test(start) ? BigInt(start) : undefined;
		const id = Number(pid);
		starts.set(id, starts.has(id) && starts.get(id) !== started ? undefined : started);
	}
	return starts;
}

/**
 * Whether the processes Restart Manager names in `stdout` include one and are all in `pids`, each still the process the
 * ID named when `pids` was read. Windows gives the ID of a process that exited to later processes, so a process other
 * than this one counts only when it is, in Windows' process table read now, one of the processes that started this
 * one, listed as starting when Restart Manager says the holder started. An ID alone never counts.
 */
async function windowsHeldOnlyBy(stdout: string, pids: readonly number[], signal?: AbortSignal): Promise<boolean> {
	const holders = windowsHolderStarts(stdout);
	if (holders.size === 0 || ![...holders.keys()].every((pid) => pids.includes(pid))) return false;
	if ([...holders.keys()].every((pid) => pid === process.pid)) return true;
	const ancestors = windowsAncestorsIn(await readWindowsProcessTable(signal));
	return [...holders].every(
		([pid, started]) => pid === process.pid || (started !== undefined && sameStart(ancestors.get(pid), started)),
	);
}

/**
 * Whether a start Windows' process table lists (to the microsecond) is the start Restart Manager gives (to the 100 ns):
 * the listed one is the exact one cut to its microsecond.
 */
function sameStart(listed: bigint | undefined, exact: bigint): boolean {
	return listed !== undefined && exact >= listed && exact - listed < 10n;
}

/**
 * This process and the processes that started it (the shell and terminal it runs in, and any launcher between): the
 * ones that may keep a worktree busy without stopping the save that ends a session, because they only have their
 * current folder there. A process this one started (a command a tool ran, a background task) is not one of them: if
 * it still uses the worktree it may be writing there, so it keeps the save from detaching it.
 */
export async function sessionProcessIds(): Promise<number[]> {
	return [process.pid, ...(await ancestorProcessIds())];
}

/**
 * What a save tells Atomic's own mount controllers beyond the public checkpoint context: the device and inode of the
 * image file the worktree was set up with, as its chain record names them, when the record has them.
 */
export interface BuiltInCheckpointContext extends SnapshotCheckpointContext {
	readonly imageIdentity?: FileIdentity;
}

/** The clone a macOS checkpoint made beside the worktree image; `release` deletes it. */
interface MacOsCheckpointHandle {
	readonly clonePath: string;
}

/**
 * Whether process `pid` has its current folder, root, program, an open file or a mapped file on device `dev`
 * (`undefined` when it ended meanwhile). A process that hides its details from this account (`EACCES`, `EPERM`: one
 * of another account, or one that made itself undumpable like `ssh-agent`) can't be judged and isn't counted; any
 * other error reading what it uses counts it in.
 */
async function linuxProcessUsesDevice(pid: string, dev: number, devText: string): Promise<boolean | undefined> {
	const hidden = (error: unknown) => ["EACCES", "EPERM"].includes(errorCodeOf(error) ?? "");
	let unsure = false;
	const on = async (path: string): Promise<boolean> => {
		try {
			return (await stat(path)).dev === dev;
		} catch (error) {
			// A closed file or an entry that points nowhere (a deleted folder, a socket) uses nothing here.
			if (errorCodeOf(error) !== "ENOENT" && !hidden(error)) unsure = true;
			return false;
		}
	};
	for (const entry of ["cwd", "root", "exe"]) if (await on(`/proc/${pid}/${entry}`)) return true;
	let fds: string[];
	let maps: string;
	try {
		fds = await readdir(`/proc/${pid}/fd`);
		for (const fd of fds) if (await on(`/proc/${pid}/fd/${fd}`)) return true;
		maps = await readFile(`/proc/${pid}/maps`, "utf8");
	} catch (error) {
		if (errorCodeOf(error) === "ENOENT") return undefined;
		return !hidden(error);
	}
	return unsure || maps.split("\n").some((line) => line.split(/\s+/u)[3] === devText);
}

function errorCodeOf(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * The programs of this account other than this session (this process and the ones that started it, see
 * `sessionProcessIds`) that use the file system mounted at `mountPoint` on Linux, as `name (pid N)`: their current
 * folder or program is there, or they have a file there open or mapped. Read from `/proc`, so only processes this
 * account may inspect are seen: not other accounts' (root's services, other users; unless this runs as root), nor
 * ones that hide their details (see `linuxProcessUsesDevice`).
 */
export async function programsUsingWorktree(mountPoint: string, heldFiles: readonly string[] = []): Promise<string[]> {
	if (process.platform === "darwin") return await macOsProgramsUsingWorktree(mountPoint);
	if (process.platform === "win32") return await windowsProgramsUsingWorktree(mountPoint, heldFiles);
	return await linuxProgramsUsingWorktree(mountPoint);
}

/**
 * On macOS, from `lsof`: every process with a file of the volume at `mountPoint` open, including its current folder
 * and program. A run that fails is an error, not "no programs".
 */
async function macOsProgramsUsingWorktree(mountPoint: string): Promise<string[]> {
	const lsof = await runCommandAsync("/usr/sbin/lsof", ["-F", "pc", "+f", "--", mountPoint], { cwd: "/" });
	// lsof exits with 1 when nothing has a file there open.
	if (lsof.exitCode !== 0 && !(lsof.exitCode === 1 && lsof.stdout.trim() === "")) {
		throw new Error(
			`lsof couldn't list the programs using "${mountPoint}": ${lsof.stderr.trim() || lsof.stdout.trim()}`,
		);
	}
	return holdersOutside(lsofHolders(lsof.stdout, Number.POSITIVE_INFINITY), await sessionProcessIds());
}

/**
 * On Windows: processes whose program is inside the volume at `mountPoint`, and the ones the Restart Manager finds
 * holding its most recently written files or any of `heldFiles` (the files a restore just moved out of the way).
 * Windows itself refuses to move or remove a file a program opened without sharing deletion.
 */
async function windowsProgramsUsingWorktree(mountPoint: string, heldFiles: readonly string[]): Promise<string[]> {
	const mp = mountPoint.endsWith("\\") ? mountPoint : `${mountPoint}\\`;
	const script = [
		"$ErrorActionPreference = 'Stop'",
		`$mp = ${powershellLiteral(mp)}`,
		`Add-Type -TypeDefinition ${powershellLiteral(WINDOWS_VOLUME_HELPER_SOURCE)}`,
		"$found = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($mp, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { [string]$_.ProcessId + [char]9 + $_.Name })",
		`$files = @([AtomicWorktreeVolume]::RecentFiles($mp.TrimEnd('\\'), 1000)) + @(${heldFiles.length === 0 ? "" : heldFiles.map(powershellLiteral).join(", ")})`,
		"$found += @([AtomicWorktreeVolume]::Holders([string[]]$files))",
		"$found | Select-Object -Unique | ForEach-Object { 'HOLDER' + [char]9 + $_ }",
	].join("; ");
	const result = await runCommandAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
	if (result.exitCode !== 0) {
		throw new Error(
			`Atomic couldn't list the programs using "${mountPoint}": ${result.stderr.trim() || result.stdout.trim()}`,
		);
	}
	return holdersOutside(windowsHolders(result.stdout), await sessionProcessIds());
}

async function linuxProgramsUsingWorktree(mountPoint: string): Promise<string[]> {
	const dev = (await stat(mountPoint)).dev;
	// `/proc/<pid>/maps` names a device as hexadecimal major:minor.
	const major = ((dev >>> 8) & 0xfff) | (Math.floor(dev / 2 ** 32) & ~0xfff);
	const minor = (dev & 0xff) | ((dev >>> 12) & ~0xff);
	const devText = `${major.toString(16).padStart(2, "0")}:${minor.toString(16).padStart(2, "0")}`;
	const own = new Set((await sessionProcessIds()).map(String));
	const found: string[] = [];
	const uid = process.getuid?.();
	for (const pid of await readdir("/proc")) {
		if (!/^\d+$/u.test(pid) || own.has(pid)) continue;
		const owner = await stat(`/proc/${pid}`).catch(() => undefined);
		if (owner === undefined || (uid !== 0 && owner.uid !== uid)) continue;
		if ((await linuxProcessUsesDevice(pid, dev, devText)) !== true) continue;
		const name = await readFile(`/proc/${pid}/comm`, "utf8").catch(() => undefined);
		// A process that ended meanwhile uses nothing any more.
		if (name !== undefined) found.push(`${holderName(name)} (pid ${pid})`);
	}
	return found;
}

function createMacOsMountController(): SnapshotMountController {
	const escapedCwdByMount = new Map<string, string>();
	// The volume `verifyMountIdentity` found at a folder (null: confirmed to show none), for the detach that follows it:
	// each of that detach's attempts first checks that the folder still shows that volume.
	const verifiedVolumeByMount = new Map<string, string | null>();
	return {
		async createImage({ imagePath, sizeBytes, format, signal }) {
			if (format !== "apfs-sparseimage") {
				throw new SnapshotError({
					code: "os-mismatch",
					message: `macOS cannot create image format "${format}" (expected "apfs-sparseimage").`,
					retryable: false,
				});
			}
			await mkdir(dirname(imagePath), { recursive: true, mode: 0o700 });
			// The size goes in 512-byte sectors: hdiutil reads `-size` the way mkfile(8) does, where a `b` suffix means
			// 512-byte blocks, so `-size <bytes>b` made every volume 512 times the configured size.
			const create = (): Promise<CommandResult> =>
				runCommandAsync(
					"hdiutil",
					[
						"create",
						"-type",
						"SPARSE",
						"-sectors",
						String(Math.ceil(sizeBytes / 512)),
						"-fs",
						"Case-sensitive APFS",
						"-volname",
						"AtomicWorktree",
						"-ov",
						imagePath,
					],
					{ signal },
				);
			// hdiutil can report a moment of "Resource busy" while macOS sets up the new disk: try again briefly.
			let res = await create();
			for (const delay of [1_000, 2_000]) {
				if (res.exitCode === 0 || !/resource busy/iu.test(res.stderr + res.stdout)) break;
				await sleepFor(delay, { signal });
				res = await create();
			}
			if (res.exitCode !== 0) {
				throw new SnapshotError({
					code: "io",
					message: `hdiutil create failed for "${imagePath}": ${res.stderr.trim() || res.stdout.trim()}`,
					retryable: false,
				});
			}
		},

		async mount({ imagePath, mountPoint, signal }) {
			await mkdir(mountPoint, { recursive: true });
			const res = await runCommandAsync("hdiutil", ["attach", "-nobrowse", "-mountpoint", mountPoint, imagePath], {
				signal,
			});
			if (res.exitCode !== 0) {
				const detail = res.stderr.trim() || res.stdout.trim();
				if (/permission denied/iu.test(detail)) {
					throw new SnapshotError({
						code: "privileges",
						message: `macOS refused to mount the worktree image at "${mountPoint}" (Permission denied). Move the worktree, snapshots.imageDir, and snapshots.baseCacheDir onto the macOS startup disk and retry. (${detail})`,
						retryable: false,
					});
				}
				throw new SnapshotError({
					code: "io",
					message: `hdiutil attach failed for "${imagePath}": ${detail}`,
					retryable: false,
				});
			}
			await ensureMacOsVolumeHygiene(mountPoint);
			const key = resolve(mountPoint);
			const savedCwd = escapedCwdByMount.get(key);
			if (savedCwd) {
				escapedCwdByMount.delete(key);
				try {
					process.chdir(savedCwd);
				} catch {
					// Best-effort cwd restore after re-attach.
				}
			}
		},

		async unmount({ mountPoint, force, forceWhenOnlyHeldBy, signal }) {
			signal?.throwIfAborted();
			// A detach no save checked first (the release after a mounted save, a forced cleanup) looks once, before its first
			// attempt only: when the program serving the image has ended, macOS's detach commands can't remove it, so none is
			// run. A server that ends while later attempts wait shows as those attempts failing.
			if (!verifiedVolumeByMount.has(resolve(mountPoint))) {
				const shows = await macOsFolderShows(mountPoint, signal);
				if (shows.kind === "unreadable" && shows.reason === "server-ended") {
					throw macOsUnreadableError(mountPoint, shows);
				}
			}
			// If this process's own working directory sits inside `mountPoint`, chdir out first so
			// `hdiutil detach` does not fail with "Resource busy" caused by our own CLI process.
			let resolvedMp: string;
			try {
				resolvedMp = await realpath(mountPoint);
			} catch {
				resolvedMp = resolve(mountPoint);
			}
			let currentCwd: string | undefined;
			try {
				currentCwd = await realpath(process.cwd());
			} catch {
				// On macOS, process.cwd() itself fails (EACCES) when a folder above the working folder can't be entered. The
				// working folder then counts as outside the worktree: if this process does hold it, the detach says `busy`.
				try {
					currentCwd = resolve(process.cwd());
				} catch {
					currentCwd = undefined;
				}
			}
			const mountKey = resolve(mountPoint);
			let escapedFrom: string | undefined;
			if (currentCwd && isSameOrInsidePath(resolvedMp, currentCwd)) {
				const escapeDir = dirname(resolvedMp);
				try {
					process.chdir(escapeDir !== resolvedMp ? escapeDir : tmpdir());
					escapedFrom = currentCwd;
					escapedCwdByMount.set(mountKey, currentCwd);
				} catch {
					try {
						process.chdir(tmpdir());
						escapedFrom = currentCwd;
						escapedCwdByMount.set(mountKey, currentCwd);
					} catch {
						// Best-effort escape.
					}
				}
			}
			const restoreEscapedCwd = (): void => {
				if (!escapedFrom) return;
				const previous = escapedFrom;
				escapedFrom = undefined;
				escapedCwdByMount.delete(mountKey);
				try {
					process.chdir(previous);
				} catch {
					// Best-effort restore.
				}
			};
			// A detach that follows `verifyMountIdentity` (a save's) checks before each attempt, which may come after waiting
			// or after looking for the programs that use the folder, that the folder still shows what that check found: a
			// volume detached meanwhile (or still none) is done, and another volume, or one Atomic can't identify, is left
			// alone.
			const checked = verifiedVolumeByMount.has(mountKey);
			const verified = verifiedVolumeByMount.get(mountKey);
			verifiedVolumeByMount.delete(mountKey);
			const stillShowsVerified = async (): Promise<boolean> => {
				if (!checked) return true;
				const shows = await macOsFolderShows(mountPoint, signal);
				if (shows.kind === "nothing") return false;
				if (shows.kind === "volume" && shows.volume === verified) return true;
				restoreEscapedCwd();
				const refusal =
					shows.kind === "unknown"
						? macOsFolderUnknownError(mountPoint, shows.reason)
						: shows.kind === "unreadable"
							? macOsUnreadableError(mountPoint, shows)
							: new SnapshotError({
									code: "mount-mismatch",
									message:
										`The folder "${mountPoint}" showed ${verified === null || verified === undefined ? "no volume" : `"${verified}"`} when Atomic checked it before detaching, but shows another volume (${shows.volume}) now. ` +
										"Atomic didn't detach it or save anything. Check that volume for edits made in the folder, then run the command again.",
									retryable: false,
								});
				detachIdentityRefusals.add(refusal);
				throw refusal;
			};

			try {
				// Retry transient Spotlight/fseventsd/mds busy holds with backoff (1, 2, 4 s). Only `force` uses -force, after
				// noting which programs it cuts off.
				let res: CommandResult;
				let attempts = 0;
				const isBusy = (detail: string): boolean => /resource busy|couldn't unmount|busy/iu.test(detail);
				for (;;) {
					if (!(await stillShowsVerified())) return;
					res = await runCommandAsync("hdiutil", ["detach", mountPoint], { signal });
					attempts += 1;
					if (res.exitCode === 0 || /no such file|not mounted/iu.test(res.stderr)) {
						return;
					}
					const detail = res.stderr.trim() || res.stdout.trim();
					if (force && isBusy(detail)) {
						const holders = await macOsVolumeHolders(mountPoint);
						if (!(await stillShowsVerified())) return;
						res = await runCommandAsync("hdiutil", ["detach", "-force", mountPoint], { signal });
						if (res.exitCode === 0 || /no such file|not mounted/iu.test(res.stderr)) {
							return holders.length > 0 ? { forcedWhileInUse: holders } : undefined;
						}
						break;
					}
					const delay = MACOS_DETACH_RETRY_DELAYS_MS[attempts - 1];
					if (!isBusy(detail) || delay === undefined) {
						break;
					}
					await sleepFor(delay, { signal });
				}
				// Git's automatic maintenance (`git gc --auto` after a commit) can hold the worktree for a minute or two;
				// while git is all that holds it, keep waiting for it rather than failing the save.
				let summary: string[] = [];
				let gitWaitedMs = 0;
				while (!force && isBusy(res.stderr.trim() || res.stdout.trim())) {
					summary = await macOsVolumeHolders(mountPoint);
					if (summary.length === 0 || !summary.every(isGitProcess) || gitWaitedMs >= MACOS_GIT_WAIT_MS) break;
					await sleepFor(MACOS_GIT_POLL_MS, { signal });
					gitWaitedMs += MACOS_GIT_POLL_MS;
					if (!(await stillShowsVerified())) return;
					res = await runCommandAsync("hdiutil", ["detach", mountPoint], { signal });
					attempts += 1;
					if (res.exitCode === 0 || /no such file|not mounted/iu.test(res.stderr)) return;
				}
				// When only the processes the caller lets go hold the worktree (the shells that started Atomic, which only
				// have their current folder there), detach anyway, as `force` does.
				let otherHolders: readonly string[] = [];
				if (!force && forceWhenOnlyHeldBy?.length && isBusy(res.stderr.trim() || res.stdout.trim())) {
					const everyHolder = await macOsVolumeHolders(mountPoint, Number.POSITIVE_INFINITY);
					if (heldOnlyBy(everyHolder, forceWhenOnlyHeldBy)) {
						if (!(await stillShowsVerified())) return;
						const forced = await runCommandAsync("hdiutil", ["detach", "-force", mountPoint], { signal });
						if (forced.exitCode === 0 || /no such file|not mounted/iu.test(forced.stderr)) {
							return { forcedWhileInUse: everyHolder };
						}
						res = forced;
					}
					otherHolders = holdersOutside(everyHolder, forceWhenOnlyHeldBy);
				}
				const detail = res.stderr.trim() || res.stdout.trim();
				if (isBusy(detail) && summary.length > 0 && summary.every(isGitProcess)) {
					throw new SnapshotError({
						code: "busy",
						message: `Cannot detach macOS worktree image at "${mountPoint}" because Git is still running in it (${summary.join(", ")}), often its automatic maintenance after a commit; Atomic waited ${waitedSeconds(MACOS_DETACH_RETRY_DELAYS_MS.length + 1) + gitWaitedMs / 1000} seconds. Wait for it to finish, then save again. (${detail})`,
						retryable: true,
					});
				}
				if (isBusy(detail)) {
					if (summary.length === 0) summary = await macOsVolumeHolders(mountPoint);
					const holders =
						(summary.length > 0 ? ` Open processes: ${summary.join(", ")}.` : "") +
						(otherHolders.length > 0
							? ` Not Atomic or a shell that started it: ${otherHolders.slice(0, 6).join(", ")}.`
							: "");
					throw new SnapshotError({
						code: "busy",
						message: `Cannot detach macOS worktree image at "${mountPoint}" because it is busy (tried ${attempts} times over ${waitedSeconds(attempts)} seconds).${holders} Close shells or editors inside the worktree or run \`atomic snapshots save --worktree ${quoteShellWord(mountPoint)}\` from outside the worktree and retry; to detach anyway, run \`atomic snapshots save --force\` (those programs then lose their open files). (${detail})`,
						retryable: true,
					});
				}
				throw new SnapshotError({
					code: "io",
					message: `hdiutil detach failed for "${mountPoint}": ${detail}`,
					retryable: false,
				});
			} catch (error) {
				restoreEscapedCwd();
				throw error;
			}
		},

		async attachedDevices(imagePath: string): Promise<readonly string[]> {
			const target = await realpath(imagePath).catch(() => resolve(imagePath));
			const info = await runCommandAsync("hdiutil", ["info"]);
			if (info.exitCode !== 0) throw new Error(info.stderr.trim() || `hdiutil info exited ${info.exitCode}`);
			const devices: string[] = [];
			let imageInBlock: string | undefined;
			let deviceInBlock = false;
			for (const line of info.stdout.split("\n")) {
				if (line.startsWith("===")) {
					imageInBlock = undefined;
					deviceInBlock = false;
					continue;
				}
				const imageLine = /^image-path\s*:\s*(.+)$/u.exec(line);
				if (imageLine) {
					const listed = imageLine[1]!.trim();
					imageInBlock = await realpath(listed).catch(() => resolve(listed));
					continue;
				}
				// The first device of an image's block is its whole disk; detaching it detaches the image.
				const disk = /^(\/dev\/disk\d+)\t/u.exec(line)?.[1];
				if (disk !== undefined && !deviceInBlock && imageInBlock === target) {
					devices.push(disk);
					deviceInBlock = true;
				}
			}
			return devices;
		},

		async checkpoint(context) {
			// Only the image this folder shows is copied, so the volume flushed below is the worktree's own. A folder that shows
			// another image (or none) is refused before anything else, so a save never detaches it either.
			const shown = await this.mountedImagePath!(context.mountPoint);
			const expected = await realpath(context.imagePath).catch(() => resolve(context.imagePath));
			if (shown === undefined || shown !== expected) {
				throw new SnapshotError({
					code: "not-mounted",
					message: worktreeNotMountedMessage(context),
					retryable: false,
				});
			}
			// An image folder that can't clone files has no copy to diff while the worktree stays mounted: the save detaches
			// the worktree, as macOS saves did before clones.
			const quickCopy = await probeQuickImageCopy(dirname(context.imagePath));
			if (!quickCopy.supported) throw noQuickCopyError(quickCopy, "darwin");
			context.signal?.throwIfAborted();
			// The image is copied only as the regular file this worktree was set up with, as its record names it (device and
			// inode). Without that record nothing ties the path to the mounted image, so no copy is made: the save reports
			// `no-quick-copy`, and only a save that may detach the worktree detaches it instead, which records the image. A link, a
			// pipe or another file at the path is refused: the file is opened once without following links or waiting, and
			// checked before it is flushed through that descriptor. The descriptor stays open until the clone is made, so the
			// clone, which opens the file again and refuses one with another device or inode, copies the file flushed here.
			const recorded = (context as BuiltInCheckpointContext).imageIdentity;
			if (recorded === undefined) {
				const refusal = new SnapshotError({
					code: "no-quick-copy",
					message:
						`Can't save while the worktree is mounted: the worktree's record doesn't identify its image "${context.imagePath}", ` +
						`so Atomic can't confirm that file is the one mounted at "${context.mountPoint}" and doesn't copy it. ` +
						"The save when the session sleeps or closes detaches the worktree, saves it and records its image; turn-end saves " +
						`work again after that. To record it now, run \`atomic snapshots save --worktree ${quoteShellWord(context.mountPoint)}\`, ` +
						"which detaches the worktree, saves it and mounts it again.",
					retryable: false,
				});
				refusalsKeepingTheWorktree.add(refusal);
				throw refusal;
			}
			const notTheImage = () =>
				new SnapshotError({
					code: "not-mounted",
					message: `The worktree image "${context.imagePath}" is not the image file this worktree was set up with; nothing was saved.`,
					retryable: false,
				});
			const image = await open(
				context.imagePath,
				fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
			).catch((error: unknown) => {
				if ((error as NodeJS.ErrnoException).code === "ELOOP") throw notTheImage();
				throw flushError(context.imagePath, error);
			});
			let clonePath: string;
			try {
				const st = await image.stat({ bigint: true });
				if (!st.isFile() || st.dev !== recorded.dev || st.ino !== recorded.ino) throw notTheImage();
				// Every write that finished in the worktree reaches the image file, and the file reaches the disk. The clone
				// is then the image at one instant, as a power cut would leave it: APFS mounts it at its last consistent
				// state. Nothing here writes to the image or into the worktree.
				await loadNativeBlockdiff().syncVolume(context.mountPoint);
				await image
					.datasync()
					.catch(() => image.sync())
					.catch((error: unknown) => {
						throw flushError(context.imagePath, error);
					});
				context.signal?.throwIfAborted();
				clonePath = join(
					dirname(context.imagePath),
					`.atomic-checkpoint-${await tempOwnerName()}-${randomUUID()}.sparseimage`,
				);
				await cloneImageReflinkOrCopy(context.imagePath, clonePath, {
					requireReflink: true,
					mode: 0o400,
					expectSource: recorded,
				});
			} finally {
				await image.close();
			}
			return { clonePath, handle: { clonePath } satisfies MacOsCheckpointHandle };
		},

		async release({ handle }) {
			const clonePath = (handle as MacOsCheckpointHandle | undefined)?.clonePath;
			if (clonePath !== undefined) await unlink(clonePath).catch(() => {});
		},

		async isMounted(mountPoint: string): Promise<boolean> {
			return (await this.mountedImagePath!(mountPoint)) !== undefined;
		},

		async verifyMountIdentity({ imagePath, mountPoint }: SnapshotMountContext): Promise<void> {
			// Checked right before a save detaches the worktree: a folder that shows another volume than this worktree's
			// image is never detached, however long ago the save last checked it, and neither is one Atomic can't identify.
			// One confirmed to show no volume (a worktree already detached) is left to the save.
			const shows = await macOsFolderShows(mountPoint);
			if (shows.kind === "nothing") {
				verifiedVolumeByMount.set(resolve(mountPoint), null);
				return;
			}
			if (shows.kind === "unknown") throw macOsFolderUnknownError(mountPoint, shows.reason);
			if (shows.kind === "unreadable") throw macOsUnreadableError(mountPoint, shows);
			const expected = await realpath(imagePath).catch(() => resolve(imagePath));
			if (shows.volume === expected) {
				verifiedVolumeByMount.set(resolve(mountPoint), shows.volume);
				return;
			}
			throw new SnapshotError({
				code: "mount-mismatch",
				message:
					`The folder "${mountPoint}" shows another volume (${shows.volume}), not this worktree's image "${imagePath}". ` +
					`Atomic didn't detach or save anything there. Check that volume for edits made in the folder, detach it (hdiutil detach ${quoteShellWord(mountPoint)}), and try again.`,
				retryable: false,
			});
		},

		async mountedImagePath(mountPoint: string): Promise<string | undefined> {
			const shows = await macOsFolderShows(mountPoint);
			// A worktree whose folder can't be read is reported as it is, never taken for mounted or not mounted.
			if (shows.kind === "unreadable") throw macOsUnreadableError(mountPoint, shows);
			return shows.kind === "volume" ? shows.volume : undefined;
		},
	};
}

export function createDefaultMountController(os: NodeJS.Platform = process.platform): SnapshotMountController {
	const controller =
		os === "linux"
			? createLinuxMountController()
			: os === "win32"
				? createWindowsMountController()
				: os === "darwin"
					? createMacOsMountController()
					: undefined;
	if (controller !== undefined) {
		ownControllers.add(controller);
		if (os === "win32") ownWindowsControllers.add(controller);
		else if (os === "linux") ownLinuxControllers.add(controller);
		else if (os === "darwin") ownMacOsControllers.add(controller);
		return controller;
	}
	throw new SnapshotError({
		code: "os-mismatch",
		message: `No disk-image mount controller available for platform "${os}".`,
		retryable: false,
	});
}

/**
 * Whether `mountPoint` is confirmed mounted, confirmed detached, or unknown on Atomic's built-in mount controller.
 * Unlike `isMounted` (which maps Linux `/proc/self/mountinfo` read errors and macOS `mount` fallback failures to
 * `false`), this preserves `"unknown"` separately so callers never treat a failed probe as confirmed detached.
 */
export async function builtInWorktreeMountState(
	mountPoint: string,
	controller: SnapshotMountController,
	signal?: AbortSignal,
): Promise<BuiltInMountState> {
	if (ownControllers.has(controller)) {
		if (ownWindowsControllers.has(controller)) {
			const { target, resolved } = await resolveWindowsMountLookupTarget(mountPoint);
			if (!resolved) return "unknown";
			try {
				return (await controller.isMounted!(target)) ? "mounted" : "detached";
			} catch {
				return "unknown";
			}
		}
		if (ownMacOsControllers.has(controller)) {
			try {
				const shows = await macOsFolderShows(mountPoint, signal);
				if (shows.kind === "volume") return "mounted";
				if (shows.kind === "nothing") return "detached";
				return "unknown";
			} catch (error) {
				if (signal?.aborted) throw error;
				return "unknown";
			}
		}
		if (ownLinuxControllers.has(controller)) {
			return await readLinuxWorktreeMountState(mountPoint);
		}
	}
	if (typeof controller.isMounted !== "function") return "unknown";
	try {
		return (await controller.isMounted(mountPoint)) ? "mounted" : "detached";
	} catch {
		return "unknown";
	}
}

/** The mount helper folders a resolved configuration names. */
export function mountHelperFoldersOf(config: {
	readonly mountHelperImageDir?: string;
	readonly mountHelperSlotDir?: string;
}): MountHelperFolders {
	return {
		...(config.mountHelperImageDir !== undefined ? { imageDir: config.mountHelperImageDir } : {}),
		...(config.mountHelperSlotDir !== undefined ? { slotDir: config.mountHelperSlotDir } : {}),
	};
}

/** Resolves the active mount controller: explicit SDK hook > configured `mountHelper` socket/pipe > OS default. */
export function resolveMountController(options: {
	readonly mountController?: SnapshotMountController;
	readonly mountHelper?: string;
	readonly mountHelperImageDir?: string;
	readonly mountHelperSlotDir?: string;
	/** With a mount helper: attach images as virtual machines' disks (see `MountHelperControllerOptions`). */
	readonly attachDisk?: (answer: MountHelperAttachedDisk) => void;
	/** With `attachDisk`: where the disks' attachment tokens are kept (see `MountHelperControllerOptions`). */
	readonly diskAttachments?: MountHelperDiskAttachments;
	/** With a mount helper: ask its checkpoints for a sleeping machine's memory (see `MountHelperControllerOptions`). */
	readonly sleepCheckpoint?: (files: readonly MountHelperMemoryFile[]) => void;
	readonly os?: NodeJS.Platform;
}): SnapshotMountController {
	if (options.mountController) return options.mountController;
	if (options.mountHelper) {
		return createSocketMountController(options.mountHelper, mountHelperFoldersOf(options), {
			...(options.attachDisk !== undefined ? { attachDisk: options.attachDisk } : {}),
			...(options.diskAttachments !== undefined ? { diskAttachments: options.diskAttachments } : {}),
			...(options.sleepCheckpoint !== undefined ? { sleepCheckpoint: options.sleepCheckpoint } : {}),
		});
	}
	return createDefaultMountController(options.os);
}

export interface QuiescedImageTarget {
	/** Open read-only fd when obtained via Unix `SCM_RIGHTS` checkpoint (never reopen by path). */
	readonly fd?: number;
	/** File path when obtained via unmount/freeze or Windows read-only `clonePath` checkpoint. */
	readonly path?: string;
	/**
	 * Linux-only open read-only fd pinned by `detachForDiff` after `O_NOFOLLOW | O_NONBLOCK` + `fstat` `(dev, ino)`
	 * verification, so diff/stage/scan/hash consumers read the verified inode directly instead of reopening `path`.
	 */
	readonly verifiedFd?: number;
	/** Verified `(dev, ino)` identity of the detached image file when pinned by `detachForDiff`. */
	readonly expectedIdentity?: FileIdentity;
	/** Optional opaque host attestation returned by `mountController.checkpoint`. */
	readonly attestation?: unknown;
}

/** How a save reads the listing of the content it saved (see withQuiescedImage). */
export interface SavedContentListing {
	/**
	 * The listing of the detached image at `imagePath` while it is still the file the save diffed (`diffed`), unchanged;
	 * `undefined` when it can't be read or isn't; throws only while it may still be attached.
	 */
	readonly detached: (imagePath: string, diffed: BackingFileStatStamp) => Promise<WorktreeListing | undefined>;
}

/** What `withQuiescedImage` hands back besides the diff callback's value. */
export interface QuiescedImageOutcome<T> {
	readonly value: T;
	/** Whether the live worktree is still mounted (a release save detaches it only after publishing). */
	readonly liveStillMounted: boolean;
	/**
	 * Stat stamp of the live image file at the instant the diffed content was fixed (while frozen,
	 * or while detached). A later write changes it. Absent when Atomic could not read the image.
	 */
	readonly cleanImageStamp?: BackingFileStatStamp;
	/** Programs that were using the worktree when a forced detach went ahead anyway. */
	readonly forcedWhileInUse?: readonly string[];
	/** What was written into the worktree's folder while it was detached for the diff (see `mountKeepingDetachedWrites`). */
	readonly writtenWhileDetached?: SnapshotWrittenWhileDetached;
	/**
	 * Whether this call found the worktree mounted and detached it, and left it detached. Only then does a
	 * failure later in the save mount it again: a save never mounts an image that was not mounted when it began.
	 */
	readonly detachedForDiff?: boolean;
	/**
	 * Whether that detach showed the folder under the mount; a later remount (`remountAfterFailedRelease`) passes it
	 * on, so what was written there meanwhile is kept next to the worktree instead of being hidden.
	 */
	readonly bareFolder?: boolean;
	/**
	 * The listing of the content the diff was taken from, read with `listingOf` from the detached image before it is
	 * mounted again, which nothing could write. Absent, or `undefined`, when it couldn't be read that way.
	 */
	readonly listing?: WorktreeListing;
	/**
	 * Whether the diff read a copy of the image and the worktree was mounted before the diff: a copy the controller made
	 * while the worktree stayed mounted (macOS's APFS clone of the mounted image, Windows' shadow copy of the drive
	 * holding the image), or a block clone of the detached image (ReFS, Dev Drive) made before the worktree was mounted
	 * again. No detached image was there to read a listing from.
	 */
	readonly checkpointCopy?: boolean;
	/** The host's content digest of the image, taken right after the save detached it, before the diff read it. */
	readonly detachedDigest?: string;
	/** Verified `(dev, ino)` identity of the Linux image detached by `detachForDiff` (carried into late recovery remounts). */
	readonly verifiedIdentity?: FileIdentity;
	/** Open read-only handle pinning the pre-unmount Linux image inode until release/recovery finishes (caller closes when `keepVerifiedHandle` was set). */
	readonly verifiedHandle?: FileHandle;
	/**
	 * Whether the diff read a frozen reflink copy on a filesystem verified to support `metadata-only` extent-map
	 * measurement (`blockdiffProbe().recommendedEngine === "metadata-only"`, Linux XFS `reflink=1` or btrfs).
	 * Never set for a bounded full byte copy on a non-reflink filesystem or a detached save.
	 */
	readonly reflinkCopyMeasurable?: boolean;
}

/**
 * Acquires an immutable quiesced image target (`fd` or `path`) for `blockdiffCreate`. The worktree
 * is paused only while a point-in-time copy of its image is made, never during the diff, upload
 * or publish:
 * - Host checkpoint (`strictCheckpoint`: a mount helper, or a `mountController` with `checkpoint`):
 *   the host copies the image; its copy is released right after `fn`. The live mount is never
 *   detached here, so callers detach on release only after publication succeeded.
 * - A save that leaves the worktree detached (`releaseMount`, or `keepMountedAfterSave` false) without a
 *   host checkpoint: detaches the image (verified with `isMounted`), syncs it and diffs it in place. If
 *   `fn` fails the image is mounted again; after a successful `fn` the caller remounts with
 *   `remountAfterFailedRelease` when publication fails, if `detachedForDiff` says this call detached it, passing
 *   `bareFolder` on.
 * - A save that keeps the worktree mounted, with `freeze`/`thaw` (the built-in Linux controller, or a
 *   host controller without `checkpoint`): when the image folder can make a quick (reflink) copy,
 *   flushes while writers run, freezes only around `fdatasync` + that copy, and diffs the copy.
 *   Without a quick copy it detaches, diffs and mounts again when `allowDetach` is set (a save at the
 *   end of a session, or one a person runs from outside the worktree), and otherwise fails with
 *   `no-quick-copy` before anything is paused or detached.
 * - A save that keeps the worktree mounted, with the built-in macOS controller's `checkpoint` (a clone, where the
 *   image folder can clone files) or the Windows one's (a shadow copy, where Atomic runs elevated and the Volume Shadow
 *   Copy service is on): diffs that copy and never detaches the worktree. Where the controller can't copy
 *   (`no-quick-copy`), it saves as below. With the macOS clone, when the clone or its diff fails otherwise, or the
 *   worktree's record doesn't identify its image, a save with `allowDetach` detaches, diffs and mounts again; any
 *   other save fails, as a Windows save does whose shadow copy fails for another reason.
 * - Otherwise (Windows without a shadow copy, macOS without clones): detaches, diffs, and mounts again. A VHDX image
 *   on a volume that block-clones (Windows ReFS, Dev Drive) is cloned right after the detach and mounted again before
 *   the diff, which reads the clone; the clone is deleted when `fn` ends or the mount fails. A clone that fails for any
 *   other reason than the volume being unable to clone mounts the worktree again and saves nothing.
 *
 * A save that keeps the worktree mounted and detaches it returns only once the worktree is mounted
 * again; if that fails, it throws a `not-mounted` error that says the folder is not the worktree and
 * how to mount it. It refuses to start when the worktree is not mounted, so it never mounts the image
 * over files written into the bare folder.
 */
export async function withQuiescedImage<T>(
	controller: SnapshotMountController,
	context: BuiltInCheckpointContext,
	options: {
		readonly releaseMount: boolean;
		readonly keepMountedAfterSave: boolean;
		readonly strictCheckpoint?: boolean;
		/** Whether a save that keeps the worktree mounted may detach it when no quick copy is possible. */
		readonly allowDetach?: boolean;
		/** Called as soon as the save has detached the worktree (before it mounts it again, or fails to). */
		readonly onDetached?: () => void;
		/**
		 * Reads the listing of the saved content from the detached image file, which nothing writes (see
		 * image-listing.ts). Given only for macOS and Windows images Atomic mounts itself, so the outcome carries that
		 * listing when the save detached the worktree and mounts it again.
		 */
		readonly listingOf?: SavedContentListing;
		/** Optional post-mount verification run immediately after remounting the worktree image. */
		readonly afterMount?: (mountDelta: WindowsMountAttemptDelta | undefined) => Promise<void>;
		/**
		 * For an image a host owns: its content digest, asked right after a save detached it and before the diff reads it,
		 * so it describes the bytes the save stores (see SnapshotMountController.imageDigest).
		 */
		readonly hostDigestOnDetach?: () => Promise<string | undefined>;
		/** Keep the pre-unmount verified Linux image handle open across upload/marker/recovery; caller closes it in `finally`. */
		readonly keepVerifiedHandle?: boolean;
	},
	fn: (target: QuiescedImageTarget) => Promise<T>,
): Promise<QuiescedImageOutcome<T>> {
	const remountOptions = (bareFolder: boolean, expectedIdentity?: FileIdentity) => ({
		bareFolder,
		...(options.afterMount ? { afterMount: options.afterMount } : {}),
		...(expectedIdentity ? { expectedIdentity } : {}),
	});
	if (options.strictCheckpoint && typeof controller.checkpoint === "function") {
		// The host's copy happens inside `checkpoint`; a stamp read first may only make a later restore
		// treat the image as changed, never as unchanged when it is not.
		const cleanImageStamp = await readBackingFileStamp(context.imagePath).catch(() => undefined);
		const value = await diffCheckpointCopy(controller, context, fn);
		return { value, liveStillMounted: true, ...(cleanImageStamp ? { cleanImageStamp } : {}) };
	}

	if (options.releaseMount || !options.keepMountedAfterSave) {
		await trimLinuxWorktree(context);
		const { cleanImageStamp, forcedWhileInUse, detached, bareFolder, verifiedHandle, verifiedIdentity } =
			await detachForDiff(controller, context, options.onDetached, options.afterMount);
		let transferredHandle = false;
		try {
			const detachedDigest =
				detached && options.hostDigestOnDetach !== undefined ? await options.hostDigestOnDetach() : undefined;
			await checkImageCopy(
				controller,
				context,
				verifiedHandle !== undefined ? { fd: verifiedHandle.fd } : { path: context.imagePath },
			);
			const value = await fn({
				path: context.imagePath,
				...(verifiedHandle !== undefined ? { verifiedFd: verifiedHandle.fd } : {}),
				...(verifiedIdentity ? { expectedIdentity: verifiedIdentity } : {}),
			});
			const keepHandle = options.keepVerifiedHandle === true && verifiedHandle !== undefined;
			transferredHandle = keepHandle;
			return {
				value,
				liveStillMounted: false,
				cleanImageStamp,
				...(forcedWhileInUse ? { forcedWhileInUse } : {}),
				detachedForDiff: detached,
				bareFolder,
				...(detachedDigest !== undefined ? { detachedDigest } : {}),
				...(verifiedIdentity ? { verifiedIdentity } : {}),
				...(keepHandle ? { verifiedHandle } : {}),
			};
		} catch (error) {
			if (
				error instanceof SnapshotError &&
				(imageIdentityChangedErrors.has(error) || unverifiedMountRemainedErrors.has(error))
			) {
				throw error;
			}
			if (!detached) throw toQuiesceError(error);
			throw await remountAfterFailedRelease(
				controller,
				context,
				toQuiesceError(error),
				remountOptions(bareFolder, verifiedIdentity),
			);
		} finally {
			if (!transferredHandle) await verifiedHandle?.close().catch(() => {});
		}
	}

	// A worktree that isn't mounted (released, or the machine restarted) is refused before anything else: the folder
	// isn't the worktree, and mounting the image over it would hide what was written there.
	if (typeof controller.isMounted === "function" && !(await controller.isMounted(context.mountPoint))) {
		throw await worktreeNotMountedError(context);
	}
	// A save that may detach (a release save, such as the one that ends a session) trims the worktree's free space
	// once, also where a quick copy keeps it mounted, so blocks of deleted files stop growing the image.
	if (options.allowDetach) await trimLinuxWorktree(context);
	else await trimLinuxWorktreeIfWasteful(context);
	const hasFreeze = typeof controller.freeze === "function" && typeof controller.thaw === "function";
	let quickCopy: QuickImageCopyProbe | undefined;
	let noCopy: SnapshotError | undefined;
	if (hasFreeze) {
		quickCopy = await probeQuickImageCopy(dirname(context.imagePath));
		if (quickCopy.supported) {
			return await diffFrozenCopy(controller, context, fn, undefined, quickCopy.metadataOnly === true);
		}
		if (!options.allowDetach) throw noQuickCopyError(quickCopy);
	} else if (typeof controller.checkpoint === "function") {
		// The controller makes its own copy and pauses nothing here, so a stamp read first may only make a later
		// restore treat the image as changed. A checkpoint that can't copy here (no-quick-copy) saves by detaching,
		// unless it is one of `refusalsKeepingTheWorktree`. With the macOS controller's clone, a save that may detach the
		// worktree (the one that ends a session) also saves it by detaching when the clone, its checks or its diff fail
		// otherwise, but never a folder that doesn't show the worktree's image. Any other failure fails the save, which
		// publishes nothing.
		const cleanImageStamp = await readBackingFileStamp(context.imagePath).catch(() => undefined);
		let copied = true;
		const value = await diffCheckpointCopy(controller, context, fn).catch((error: unknown) => {
			const refusal = error instanceof SnapshotError ? error : undefined;
			if (refusal?.code !== "no-quick-copy" || refusalsKeepingTheWorktree.has(refusal)) {
				const detachInstead =
					context.format === "apfs-sparseimage" &&
					options.allowDetach === true &&
					refusal?.code !== "not-mounted" &&
					!context.signal?.aborted;
				if (!detachInstead) throw error;
			}
			copied = false;
			// A refused detach says why the save couldn't copy the image instead.
			noCopy = toQuiesceError(error);
			return undefined;
		});
		if (copied) {
			return {
				value: value as T,
				liveStillMounted: true,
				checkpointCopy: true,
				...(cleanImageStamp ? { cleanImageStamp } : {}),
			};
		}
	}

	if (!options.allowDetach) await trimLinuxWorktree(context);
	let detached: Awaited<ReturnType<typeof detachForDiff>>;
	try {
		detached = await detachForDiff(controller, context, options.onDetached, options.afterMount);
	} catch (error) {
		// Only a worktree that is mounted can be paused and copied: a refusal that left it detached stands.
		if (
			hasFreeze &&
			error instanceof SnapshotError &&
			error.code === "busy" &&
			(typeof controller.isMounted !== "function" ||
				(await controller.isMounted(context.mountPoint).catch(() => false)))
		) {
			return await diffBoundedFullCopy(controller, context, fn, error, quickCopy);
		}
		if (!(noCopy && error instanceof SnapshotError && error.code === "busy")) throw error;
		// Say why the save had to detach, next to what stopped the detach.
		const busy = new SnapshotError({
			code: "busy",
			message: `${error.message} (A save without detaching wasn't possible: ${noCopy.message})`,
			retryable: error.retryable,
			...(error.helperCode !== undefined ? { helperCode: error.helperCode } : {}),
			cause: error,
		});
		if (isUnnamedHolderRefusal(error)) unnamedHolderRefusals.add(busy);
		throw busy;
	}
	const { cleanImageStamp, forcedWhileInUse, bareFolder, verifiedHandle, verifiedIdentity } = detached;
	try {
		// Where the image's volume block-clones (Windows ReFS, Dev Drive), the worktree is away only while the save detaches it,
		// clones its image and mounts it again; the clone is diffed after. Elsewhere it stays detached for the whole diff.
		let clonePath: string | undefined;
		try {
			clonePath = await cloneDetachedImage(context);
		} catch (error) {
			throw await remountAfterFailedRelease(
				controller,
				context,
				cloneRefusal(context, error),
				remountOptions(bareFolder, verifiedIdentity),
			);
		}
		if (clonePath !== undefined) {
			let writtenWhileDetached: SnapshotWrittenWhileDetached | undefined;
			try {
				writtenWhileDetached = await mountAgainAfterDetach(
					controller,
					context,
					bareFolder,
					"clone",
					options.afterMount,
					verifiedIdentity,
				);
			} catch (error) {
				await unlink(clonePath).catch(() => {});
				throw error;
			}
			let value: T;
			try {
				await checkImageCopy(controller, context, { path: clonePath });
				value = await fn({ path: clonePath });
			} catch (error) {
				const failure = toQuiesceError(error);
				throw writtenWhileDetached
					? withMoreMessage(failure, writtenWhileDetachedNotice(writtenWhileDetached))
					: failure;
			} finally {
				await unlink(clonePath).catch(() => {});
			}
			return {
				value,
				liveStillMounted: true,
				checkpointCopy: true,
				cleanImageStamp,
				...(forcedWhileInUse ? { forcedWhileInUse } : {}),
				...(writtenWhileDetached ? { writtenWhileDetached } : {}),
			};
		}
		let value: T;
		let listing: WorktreeListing | undefined;
		let detachedDigest: string | undefined;
		try {
			detachedDigest =
				detached.detached && options.hostDigestOnDetach !== undefined
					? await options.hostDigestOnDetach()
					: undefined;
			await checkImageCopy(
				controller,
				context,
				verifiedHandle !== undefined ? { fd: verifiedHandle.fd } : { path: context.imagePath },
			);
			value = await fn({
				path: context.imagePath,
				...(verifiedHandle !== undefined ? { verifiedFd: verifiedHandle.fd } : {}),
				...(verifiedIdentity ? { expectedIdentity: verifiedIdentity } : {}),
			});
			// The saved content's listing, read while the image is still detached: nothing can write it until it is
			// mounted again below.
			if (options.listingOf !== undefined) {
				listing = await options.listingOf.detached(context.imagePath, cleanImageStamp);
			}
		} catch (error) {
			// An image a read-only check may have left attached, or another program has attached, is never mounted again:
			// the error says how to detach it, and how to mount the worktree again then.
			if (error instanceof ReadOnlyCheckLeftAttached || error instanceof ImageAttachedElsewhere) {
				throw withMoreMessage(
					error,
					`The worktree stays detached; once the image is detached, mount it again with ${mountAgainCommand(context)}.`,
					error,
				);
			}
			if (
				error instanceof SnapshotError &&
				(imageIdentityChangedErrors.has(error) || unverifiedMountRemainedErrors.has(error))
			) {
				throw error;
			}
			throw await remountAfterFailedRelease(
				controller,
				context,
				toQuiesceError(error),
				remountOptions(bareFolder, verifiedIdentity),
			);
		}
		const writtenWhileDetached = await mountAgainAfterDetach(
			controller,
			context,
			bareFolder,
			"diff",
			options.afterMount,
			verifiedIdentity,
		);
		return {
			value,
			liveStillMounted: true,
			cleanImageStamp,
			...(forcedWhileInUse ? { forcedWhileInUse } : {}),
			...(writtenWhileDetached ? { writtenWhileDetached } : {}),
			...(listing !== undefined ? { listing } : {}),
			...(detachedDigest !== undefined ? { detachedDigest } : {}),
		};
	} finally {
		await verifiedHandle?.close().catch(() => {});
	}
}

/**
 * Block-clones a VHDX image a save has detached into a new file beside it, where the image's volume shares blocks
 * between files (Windows ReFS and Dev Drive), so the save can mount the worktree again before it diffs the clone, as
 * Hyper-V block-clones VHDX files on ReFS. The clone takes milliseconds: it shares the image's whole clusters, and a
 * VHDX file (a whole number of MiB long) has no partial last cluster to copy. `undefined`, with nothing created, where
 * the volume or its file system can't clone (NTFS): the save then reads the detached image itself, as before. Throws
 * the native error otherwise, such as `IN_USE` while another program has the image open for writing; the save then
 * refuses (see {@link cloneRefusal}), since the image may change while it is read. A save killed before it deletes its
 * clone leaves it under an `.atomic-checkpoint-` name, which the next save or restore removes.
 */
async function cloneDetachedImage(context: SnapshotCheckpointContext): Promise<string | undefined> {
	if (context.format !== "vhdx-ntfs") return undefined;
	const clonePath = join(
		dirname(context.imagePath),
		`.atomic-checkpoint-${await tempOwnerName()}-${randomUUID()}.vhdx`,
	);
	try {
		return (await loadNativeBlockdiff().blockdiffCloneFile(context.imagePath, clonePath)) ? clonePath : undefined;
	} catch (error) {
		// Another operating system has no block clone; the native call removes a clone it created and couldn't finish.
		if ((error as { code?: unknown } | undefined)?.code === "UNSUPPORTED") return undefined;
		throw error;
	}
}

/** The refusal for a save whose block clone of the detached worktree image failed: nothing is saved. */
function cloneRefusal(context: SnapshotCheckpointContext, error: unknown): SnapshotError {
	const detail = error instanceof Error ? error.message : String(error);
	if ((error as { code?: unknown } | undefined)?.code === "IN_USE") {
		return new SnapshotError({
			code: "busy",
			message:
				`Nothing was saved: another program had the worktree image "${context.imagePath}" open for writing while ` +
				"the save had the worktree detached, so the image could change while it was read. Close the program that " +
				"opens the image, such as a backup or sync tool, then save again.",
			retryable: true,
			cause: error,
		});
	}
	return new SnapshotError({
		code: "io",
		message: `Nothing was saved: block-cloning the detached worktree image "${context.imagePath}" failed (${detail}).`,
		retryable: false,
		cause: error,
	});
}

/** The command that mounts the worktree's own image at its folder again. */
function mountAgainCommand(context: {
	readonly chain: string;
	readonly restoreChain?: string;
	readonly mountPoint: string;
}): string {
	return `\`atomic snapshots restore --chain ${quoteShellWord(context.restoreChain ?? context.chain)} --into ${quoteShellWord(context.mountPoint)}\``;
}

/**
 * What to do about the worktree at `mountPoint` when its folder isn't the mounted image: the image, with any unsaved
 * changes, is still there, and a restore into the folder mounts it again.
 */
export function worktreeNotMountedMessage(context: {
	readonly mountPoint: string;
	readonly imagePath: string;
	readonly chain: string;
	readonly restoreChain?: string;
}): string {
	return (
		`The worktree at "${context.mountPoint}" isn't mounted: a save that released it or a session that closed with a save ` +
		`detached its image "${context.imagePath}", a save was stopped while the image was detached, the disk that holds ` +
		"the image filled up, or the machine restarted. That folder is not your worktree, so nothing there can be saved; " +
		"the worktree's files, unsaved changes included, are in its image. Move aside anything written in the folder " +
		`since, then mount the worktree again with ${mountAgainCommand(context)}, which keeps its unsaved changes.`
	);
}

/**
 * How long a save may keep a worktree paused to copy its whole image, when programs keep the worktree too busy to
 * detach and its image folder can't make a quick copy: from the moment it asks for the pause until it asks to resume.
 * The copy gets what is left of it after flushing, less {@link RESUME_RESERVE_MS} for marking the image and resuming.
 */
export const BOUNDED_FULL_COPY_MS = 10_000;

/** The part of {@link BOUNDED_FULL_COPY_MS} kept for marking the image clean and resuming the worktree. */
const RESUME_RESERVE_MS = 1_000;

/** How long trimming a worktree's free space before a save reads or copies its whole image may take. */
const TRIM_TIMEOUT_MS = 30_000;

/**
 * Trims the free space inside a mounted Linux worktree (`fstrim`) before a save detaches it or copies its whole
 * image: the loop device turns each trimmed range into a hole in the image, so blocks of deleted files stop taking
 * room on disk and stop being read, copied and stored with the next save. Online and safe while programs write.
 * Best effort: without it the save only reads more.
 */
async function trimLinuxWorktree(context: SnapshotCheckpointContext): Promise<void> {
	if (process.platform !== "linux" || (await linuxNeedsPrivilegePrefix()) === null) return;
	// Only the worktree's own image is trimmed: through the folder opened and verified here, never another file system
	// that is (or becomes) mounted at the folder.
	const root = await openWorktreeImageRoot(context.mountPoint, context.imagePath);
	if (root === undefined) return;
	try {
		await runLinuxPrivileged(
			"fstrim",
			[`/proc/${process.pid}/fd/${root.fd}`],
			`trim the free space in "${context.mountPoint}"`,
			AbortSignal.timeout(TRIM_TIMEOUT_MS),
		).catch(() => {});
	} finally {
		await root.close().catch(() => {});
	}
}

/** How much more room the image takes than its file system uses before a save that keeps it mounted trims it first. */
const TRIM_WHEN_FREED_BYTES = 256 * 1024 * 1024;

/**
 * Trims a Linux worktree before a save that keeps it mounted when its image holds much more than its file system uses:
 * blocks of files deleted inside it, which would otherwise be read and stored as changed (for example a large file
 * deleted after a save failed for its size). Without that much waste no privileged call runs.
 */
async function trimLinuxWorktreeIfWasteful(context: SnapshotCheckpointContext): Promise<void> {
	if (process.platform !== "linux") return;
	const [image, fileSystem] = await Promise.all([
		lstat(context.imagePath).catch(() => undefined),
		statfs(context.mountPoint).catch(() => undefined),
	]);
	if (image === undefined || fileSystem === undefined) return;
	const used = (fileSystem.blocks - fileSystem.bfree) * fileSystem.bsize;
	if (image.blocks * 512 - used >= TRIM_WHEN_FREED_BYTES) await trimLinuxWorktree(context);
}

/**
 * Saves a worktree that programs keep too busy to detach, where its image folder can't make a quick copy (its free
 * space already trimmed): pauses it only while a full copy of its image is made, within {@link BOUNDED_FULL_COPY_MS},
 * resumes it, and diffs the copy. When there is no room for the copy, or the copy doesn't finish in time, nothing is
 * saved and the busy refusal says why.
 */
async function diffBoundedFullCopy<T>(
	controller: SnapshotMountController,
	context: SnapshotCheckpointContext,
	fn: (target: QuiescedImageTarget) => Promise<T>,
	busy: SnapshotError,
	quickCopy: QuickImageCopyProbe | undefined,
): Promise<QuiescedImageOutcome<T>> {
	const refuse = (why: string, cause?: unknown) =>
		new SnapshotError({
			code: "busy",
			message: `${busy.message} Saving it without detaching it failed too: ${why}`,
			retryable: true,
			...(busy.helperCode !== undefined ? { helperCode: busy.helperCode } : {}),
			cause: cause ?? busy,
		});
	const usedBytes = (await lstat(context.imagePath)).blocks * 512;
	const folder = await statfs(dirname(context.imagePath));
	const freeBytes = folder.bavail * folder.bsize;
	if (freeBytes < usedBytes + IMAGE_HOST_SPARE_BYTES) {
		throw refuse(
			`a copy of its image needs ${formatBytesHuman(usedBytes + IMAGE_HOST_SPARE_BYTES)} free in ${describeImageFolder(quickCopy)}, and ${formatBytesHuman(freeBytes)} is free.`,
		);
	}
	// The copy lands in the image folder's file system; where that is stored in a file on another disk, there too.
	const behind = await measureLoopBackingSpace(dirname(context.imagePath), usedBytes + IMAGE_HOST_SPARE_BYTES);
	if (behind !== undefined && behind.freeBytes < behind.neededBytes) {
		throw refuse(
			`a copy of its image needs ${formatBytesHuman(behind.neededBytes)} free on the disk holding "${behind.loopFile}", the file the image folder is stored in (${behind.dir}), and ${formatBytesHuman(behind.freeBytes)} is free.`,
		);
	}
	try {
		return await diffFrozenCopy(controller, context, fn, BOUNDED_FULL_COPY_MS);
	} catch (error) {
		if (error instanceof Error && error.name === "TimeoutError") {
			throw refuse(
				`copying its ${formatBytesHuman(usedBytes)} image didn't finish within ${BOUNDED_FULL_COPY_MS / 1000} s of pausing the worktree, the longest a save keeps it paused, so the copy was stopped, the worktree resumed, and nothing saved.`,
				error,
			);
		}
		throw error;
	}
}

/** What a person needs to know while the worktree folder is not its mounted image. */
function notMountedAdvice(context: SnapshotCheckpointContext): string {
	return (
		"Until it is mounted, that folder is not your worktree: files written there are not saved, and mounting the image hides them. " +
		`Mount it with ${mountAgainCommand(context)}.`
	);
}

/**
 * The folder where the volume that holds `path` is mounted: a drive root such as `C:\` or `/`, or the folder another
 * volume is mounted at, as Windows' GetVolumePathName finds it. It is the highest folder above `path` on the same
 * device. `undefined` when `path` can't be read.
 */
export async function volumeMountFolder(path: string): Promise<string | undefined> {
	let current = resolve(path);
	let device: bigint;
	try {
		device = (await stat(current, { bigint: true })).dev;
	} catch {
		return undefined;
	}
	for (;;) {
		const parent = dirname(current);
		if (parent === current) return current;
		const parentStats = await stat(parent, { bigint: true }).catch(() => undefined);
		if (parentStats === undefined || parentStats.dev !== device) return current;
		current = parent;
	}
}

/** Free space under which the disk holding a worktree image counts as full: writes to the image fail there. */
export const FULL_IMAGE_DISK_BYTES = 256 * 1024 * 1024;

/**
 * The refusal for a save that keeps the worktree mounted while its folder is not the mounted image. When the disk
 * that holds the image is (nearly) full, that is the likely cause: Windows detaches a disk image it can't write to.
 */
async function worktreeNotMountedError(context: SnapshotCheckpointContext): Promise<SnapshotError> {
	const imageFolder = dirname(context.imagePath);
	const freeBytes = await statfs(imageFolder).then(
		(folder) => folder.bavail * folder.bsize,
		() => undefined,
	);
	if (freeBytes !== undefined && freeBytes < FULL_IMAGE_DISK_BYTES) {
		const volume = await volumeMountFolder(imageFolder);
		const disk =
			volume === undefined
				? `the disk that holds ${imageFolder}`
				: volume === parse(volume).root
					? volume
					: `the volume mounted at ${volume}`;
		return new SnapshotError({
			code: "not-mounted",
			message:
				`The worktree at "${context.mountPoint}" isn't mounted: the disk that holds its image "${context.imagePath}" is ` +
				`full (${formatBytesHuman(freeBytes)} free), so writes to the worktree failed and ` +
				`${process.platform === "win32" ? "Windows detached the image" : "the image was detached"}. Free space on ${disk}, ` +
				`then mount the worktree again from outside it with ${mountAgainCommand(context)}. Until then that folder ` +
				"is not your worktree, so nothing there can be saved.",
			retryable: false,
		});
	}
	return new SnapshotError({ code: "not-mounted", message: worktreeNotMountedMessage(context), retryable: false });
}

/**
 * Mounts the worktree image again after a save detached it to diff it (or to clone it), ignoring the caller's abort
 * signal, and confirms the mount when the controller can tell. Throws `not-mounted` with what to do when it fails;
 * its message says what the save did while the worktree was detached: diffed the image, or cloned it (`after`).
 */
async function mountAgainAfterDetach(
	controller: SnapshotMountController,
	context: SnapshotCheckpointContext,
	bareFolder: boolean,
	after: "diff" | "clone",
	afterMount?: (mountDelta: WindowsMountAttemptDelta | undefined) => Promise<void>,
	expectedIdentity?: FileIdentity,
): Promise<SnapshotWrittenWhileDetached | undefined> {
	let written: SnapshotWrittenWhileDetached | undefined;
	try {
		written = await mountKeepingDetachedWrites(controller, context, bareFolder, afterMount, expectedIdentity);
	} catch (error) {
		if (
			error instanceof SnapshotError &&
			(imageIdentityChangedErrors.has(error) || unverifiedMountRemainedErrors.has(error))
		) {
			throw error;
		}
		if (error instanceof SnapshotError && folderInUseRefusals.has(error)) {
			throw new SnapshotError({
				code: "not-mounted",
				message: `Nothing was saved. ${error.message}`,
				retryable: false,
				cause: error,
			});
		}
		throw new SnapshotError({
			code: "not-mounted",
			message: notMountedAgainMessage(
				context,
				`mounting it failed: ${shortReason(error)}`,
				error instanceof Error ? writtenBeforeFailedMount.get(error) : undefined,
				after,
			),
			retryable: false,
			...(error instanceof SnapshotError && error.helperCode !== undefined ? { helperCode: error.helperCode } : {}),
			cause: error,
		});
	}
	const unconfirmed = await mountUnconfirmed(controller, context.mountPoint);
	if (unconfirmed !== undefined) {
		throw new SnapshotError({
			code: "not-mounted",
			message: notMountedAgainMessage(context, unconfirmed.reason, written, after),
			retryable: false,
			...(unconfirmed.cause !== undefined ? { cause: unconfirmed.cause } : {}),
		});
	}
	return written;
}

/** When a mount that returned without an error is checked again: right away, then until about 2 seconds after it. */
const MOUNT_CONFIRM_DELAYS_MS = [0, 100, 200, 400, 600, 700];

/**
 * Why the worktree at `mountPoint` can't be confirmed as mounted after a mount that returned without an error, or
 * `undefined` once the controller shows it mounted. The system may list a new mount only a moment later (Windows
 * registers the folder of a volume it just attached after a delay), so it checks again for about 2 seconds before
 * deciding. A controller that can't tell what is mounted confirms nothing and is taken at its word.
 */
async function mountUnconfirmed(
	controller: SnapshotMountController,
	mountPoint: string,
): Promise<{ readonly reason: string; readonly cause?: unknown } | undefined> {
	if (typeof controller.isMounted !== "function") return undefined;
	let unconfirmed: { readonly reason: string; readonly cause?: unknown } = {
		reason: "it still didn't show as mounted after 2 seconds",
	};
	for (const delay of MOUNT_CONFIRM_DELAYS_MS) {
		if (delay > 0) await sleepFor(delay);
		try {
			if (await controller.isMounted(mountPoint)) return undefined;
			unconfirmed = { reason: "it still didn't show as mounted after 2 seconds" };
		} catch (error) {
			unconfirmed = { reason: `the mount check couldn't run: ${shortReason(error)}`, cause: error };
		}
	}
	return unconfirmed;
}

function toQuiesceError(error: unknown): SnapshotError {
	if (error instanceof SnapshotError) return error;
	return new SnapshotError({
		code: "io",
		message: error instanceof Error ? error.message : String(error),
		retryable: false,
		cause: error,
	});
}

/** Runs the controller's file-system check on the copy a save is about to diff, when it has one. */
async function checkImageCopy(
	controller: SnapshotMountController,
	context: SnapshotCheckpointContext,
	target: { readonly path?: string; readonly fd?: number },
): Promise<void> {
	if (typeof controller.checkImage !== "function") return;
	await controller.checkImage({
		...target,
		imagePath: context.imagePath,
		format: context.format,
		...(context.signal ? { signal: context.signal } : {}),
	});
}

async function diffCheckpointCopy<T>(
	controller: SnapshotMountController,
	context: SnapshotCheckpointContext,
	fn: (target: QuiescedImageTarget) => Promise<T>,
): Promise<T> {
	const ckpt = await controller.checkpoint!(context);
	try {
		await checkImageCopy(controller, context, {
			...(ckpt.fd !== undefined ? { fd: ckpt.fd } : {}),
			...(ckpt.clonePath !== undefined ? { path: ckpt.clonePath } : {}),
		});
		return await fn({
			...(ckpt.fd !== undefined ? { fd: ckpt.fd } : {}),
			...(ckpt.clonePath !== undefined ? { path: ckpt.clonePath } : {}),
			...(ckpt.attestation !== undefined ? { attestation: ckpt.attestation } : {}),
		});
	} finally {
		if (typeof controller.release === "function") {
			await controller.release({ fd: ckpt.fd, handle: ckpt.handle }).catch(() => {});
		} else if (ckpt.fd !== undefined) {
			try {
				loadNativeBlockdiff().closeNativeFd(ckpt.fd);
			} catch {
				// Best-effort close.
			}
		}
	}
}

async function diffFrozenCopy<T>(
	controller: SnapshotMountController,
	context: SnapshotCheckpointContext,
	fn: (target: QuiescedImageTarget) => Promise<T>,
	/**
	 * Copy the whole image, where the image folder can't make a quick copy, keeping the worktree paused for at most this
	 * long: the copy stops in time to mark the image and resume the worktree within it.
	 */
	fullCopyWithinMs?: number,
	/** Whether the quick-copy probe also verified `metadata-only` extent-map measurement on the image folder's volume. */
	metadataOnly = false,
): Promise<QuiescedImageOutcome<T>> {
	const clonePath = join(
		dirname(context.imagePath),
		`.atomic-checkpoint-${await tempOwnerName()}-${randomUUID()}.img`,
	);
	// Flush while writers still run so the frozen window only covers the last few writes.
	await syncLinuxWorktree(context);
	await fdatasyncFile(context.imagePath);
	context.signal?.throwIfAborted();
	const pausedAt = performance.now();
	await controller.freeze!({ ...context, signal: undefined });
	let copyError: unknown;
	let cleanImageStamp: BackingFileStatStamp | undefined;
	// Only a copy this call published at `clonePath` is ever removed: a refused publish leaves what is there alone.
	let published = false;
	try {
		await fdatasyncFile(context.imagePath);
		const copyBudgetMs =
			fullCopyWithinMs === undefined
				? undefined
				: Math.max(0, Math.floor(pausedAt + fullCopyWithinMs - RESUME_RESERVE_MS - performance.now()));
		const copyDeadline = copyBudgetMs === undefined ? undefined : createTimeoutSignal(copyBudgetMs);
		try {
			await cloneImageReflinkOrCopy(
				context.imagePath,
				clonePath,
				copyDeadline === undefined
					? { requireReflink: true, mode: 0o400 }
					: { mode: 0o600, signal: copyDeadline.signal },
			);
			published = true;
		} finally {
			copyDeadline?.clear();
		}
		cleanImageStamp = await markImageClean(context.imagePath);
	} catch (error) {
		copyError = error ?? new Error("point-in-time copy failed");
	}
	try {
		await controller.thaw!({ ...context, signal: undefined });
	} catch (thawError) {
		if (published) await unlink(clonePath).catch(() => {});
		if (thawError instanceof SnapshotError) throw thawError;
		const detail = thawError instanceof Error ? thawError.message : String(thawError);
		throw new SnapshotError({
			code: "io",
			message: `The worktree at "${context.mountPoint}" may still be paused: the mount controller's thaw failed (${detail}).`,
			retryable: false,
			cause: thawError,
		});
	}
	try {
		if (copyError !== undefined) throw copyError;
		// A copy made while the worktree was paused can still need its XFS log replayed. The file-system check
		// replays a quick copy on a further quick copy; a full copy is this save's own, so it is replayed in place.
		if (
			fullCopyWithinMs !== undefined &&
			process.platform === "linux" &&
			context.format === "xfs-raw" &&
			typeof controller.checkImage === "function"
		) {
			await cleanClonedLinuxXfsLog(clonePath, context.signal);
		}
		await checkImageCopy(controller, context, { path: clonePath });
		const value = await fn({ path: clonePath });
		return {
			value,
			liveStillMounted: true,
			...(cleanImageStamp ? { cleanImageStamp } : {}),
			...(fullCopyWithinMs === undefined && metadataOnly ? { reflinkCopyMeasurable: true } : {}),
		};
	} finally {
		if (published) await unlink(clonePath).catch(() => {});
	}
}

/**
 * While nothing can write the image (frozen or detached), moves its mtime 10 s into the past and
 * returns the resulting stamp. Any later write sets mtime to the current time, so the stamp changes
 * whatever the time granularity of the image's file system (coarse kernel ticks, whole seconds).
 */
export async function markImageClean(imagePath: string): Promise<BackingFileStatStamp> {
	const st = await lstat(imagePath);
	await utimes(imagePath, st.atime, new Date(st.mtimeMs - CLEAN_MTIME_OFFSET_MS));
	return await readBackingFileStamp(imagePath);
}

const CLEAN_MTIME_OFFSET_MS = 10_000;

/** Whether `stamp` was recorded by `markImageClean` (its mtime sits well before its ctime), not read after a write. */
function stampMarkedClean(stamp: BackingFileStatStamp): boolean {
	return BigInt(stamp.ctimeNs) - BigInt(stamp.mtimeNs) >= BigInt(CLEAN_MTIME_OFFSET_MS - 1_000) * 1_000_000n;
}

const imageIdentityChangedErrors = new WeakSet<SnapshotError>();
const unverifiedMountRemainedErrors = new WeakSet<SnapshotError>();

function imageIdentityChangedError(imagePath: string, mountPoint: string): SnapshotError {
	const error = new SnapshotError({
		code: "io",
		message:
			`The worktree image "${imagePath}" changed while detaching "${mountPoint}". ` +
			"Nothing was saved and the worktree was left detached instead of mounting an unverified image. " +
			"Verify the image file, then run the command again.",
		retryable: false,
	});
	imageIdentityChangedErrors.add(error);
	return error;
}

function unverifiedMountRemainedError(
	imagePath: string,
	mountPoint: string,
	detail: string,
	devicePath?: string,
): SnapshotError {
	const deviceNote = devicePath !== undefined ? ` on ${devicePath}` : "";
	const error = new SnapshotError({
		code: "io",
		message:
			`The worktree image "${imagePath}" could not be verified after mounting at "${mountPoint}"${deviceNote}, ` +
			`and Atomic could not confirm unmounting it (${detail}). ` +
			`Do not save from "${mountPoint}": close programs using it, unmount with \`sudo umount ${quoteShellWord(mountPoint)}\` ` +
			"if it is still mounted, and verify the image file before running the command again.",
		retryable: false,
	});
	unverifiedMountRemainedErrors.add(error);
	return error;
}

function unverifiedMountChangedError(
	imagePath: string,
	mountPoint: string,
	detail: string,
	devicePath?: string,
): SnapshotError {
	const deviceNote = devicePath !== undefined ? ` on ${devicePath}` : "";
	const error = new SnapshotError({
		code: "io",
		message:
			`The worktree image "${imagePath}" could not be verified after mounting at "${mountPoint}"${deviceNote} ` +
			`(${detail}). Inspect what is currently mounted at "${mountPoint}" and verify the image file before ` +
			"running the command again.",
		retryable: false,
	});
	unverifiedMountRemainedErrors.add(error);
	return error;
}

async function openVerifiedLinuxImage(
	imagePath: string,
	expected: FileIdentity,
	mountPoint: string,
	accessMode: number = fsConstants.O_RDONLY,
): Promise<FileHandle> {
	// Node's libuv `uv_fs_open` always sets O_CLOEXEC on POSIX; O_NOFOLLOW refuses symlinks and O_NONBLOCK keeps a
	// replaced FIFO or device from blocking before `fstat` verifies S_ISREG and `(dev, ino)`.
	const handle = await open(imagePath, accessMode | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK).catch(
		(error: unknown) => {
			const code = errorCodeOf(error);
			if (
				code === "ELOOP" ||
				code === "ENOENT" ||
				code === "EISDIR" ||
				code === "ENXIO" ||
				code === "EACCES" ||
				code === "EPERM"
			) {
				throw imageIdentityChangedError(imagePath, mountPoint);
			}
			throw error;
		},
	);
	try {
		const st = await handle.stat({ bigint: true });
		if (!st.isFile() || st.dev !== expected.dev || st.ino !== expected.ino) {
			throw imageIdentityChangedError(imagePath, mountPoint);
		}
		return handle;
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

async function detachForDiff(
	controller: SnapshotMountController,
	context: SnapshotCheckpointContext,
	onDetached?: () => void,
	afterMount?: (mountDelta: WindowsMountAttemptDelta | undefined) => Promise<void>,
): Promise<{
	readonly cleanImageStamp: BackingFileStatStamp;
	readonly verifiedHandle?: FileHandle;
	readonly verifiedIdentity?: FileIdentity;
	readonly forcedWhileInUse?: readonly string[];
	/** Whether the worktree was mounted (as far as the controller can tell) and this call detached it. */
	readonly detached: boolean;
	/**
	 * Whether the detach left the folder showing another folder than the mounted worktree did: the one under the
	 * mount, which mounting the image again covers.
	 */
	readonly bareFolder: boolean;
}> {
	if (typeof controller.verifyMountIdentity === "function") await controller.verifyMountIdentity(context);
	const wasMounted =
		typeof controller.isMounted === "function" ? await controller.isMounted(context.mountPoint) : true;
	// Windows' file IDs are 64-bit, past what a JavaScript number holds: read as bigints, two folders never look alike.
	const mountedFolder = await stat(context.mountPoint, { bigint: true }).catch(() => undefined);
	// On Linux, unmounting flushes a file system only when it drops its last mount, and another mount namespace may hold
	// one too: the file system would stay alive with its latest writes in memory, and the save would read an image
	// without them. So the worktree's file system (one, whatever namespaces hold it) is flushed and frozen first, which
	// puts every write made before the save in the image. Any failure refuses the save with the worktree still mounted.
	let flushed: FlushedLinuxWorktree | undefined;
	if (process.platform === "linux" && builtInLinuxControllers.has(controller)) {
		if (await linuxWorktreeMountedForDetach(context.mountPoint)) {
			flushed = await flushLinuxWorktreeBeforeDetach(controller, context);
		} else {
			// Already unmounted here: pin one regular, nonblocking, nofollow handle BEFORE checking kernel loop
			// absence, skip unmount/onDetached/recovery entirely, and refuse if a mount appears on recheck.
			const handle = await open(
				context.imagePath,
				fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
			).catch((error: unknown) => {
				throw toQuiesceError(error);
			});
			let keepDetachedHandle = false;
			try {
				const st = await handle.stat({ bigint: true });
				if (!st.isFile()) {
					throw new SnapshotError({
						code: "io",
						message: `The worktree image "${context.imagePath}" is not a regular file. Nothing was saved.`,
						retryable: false,
					});
				}
				const image: FileIdentity = { dev: st.dev, ino: st.ino };
				if (!(await linuxImageIdentityDetached(image))) {
					throw new SnapshotError({
						code: "busy",
						message:
							`The worktree at "${context.mountPoint}" isn't mounted here, but Atomic can't confirm that no loop device ` +
							`still holds its image "${context.imagePath}": it may still be mounted in another mount namespace, where ` +
							"it can still change. Nothing was saved and nothing was changed. See which loop devices read it with " +
							`\`sudo losetup -j ${quoteShellWord(context.imagePath)}\`, stop the programs that keep it mounted, then ` +
							"run the command again.",
						retryable: true,
					});
				}
				if (await linuxWorktreeMountedForDetach(context.mountPoint)) {
					throw new SnapshotError({
						code: "busy",
						message: `The worktree at "${context.mountPoint}" was mounted while the save was checking its detached image. Nothing was saved. Run the command again.`,
						retryable: true,
					});
				}
				await handle.datasync();
				const statForTimes = await handle.stat();
				await handle.utimes(statForTimes.atime, new Date(statForTimes.mtimeMs - CLEAN_MTIME_OFFSET_MS));
				const cleanImageStamp = await readFdStatStamp(handle.fd);
				keepDetachedHandle = true;
				return {
					cleanImageStamp,
					verifiedHandle: handle,
					verifiedIdentity: image,
					detached: false,
					bareFolder: false,
				};
			} finally {
				if (!keepDetachedHandle) await handle.close().catch(() => {});
			}
		}
	}
	let detached: Awaited<ReturnType<SnapshotMountController["unmount"]>>;
	let keepPinnedHandle = false;
	try {
		try {
			detached = await controller.unmount(context);
		} catch (error) {
			// A detach that refused before running any detach command (the folder showed another volume, or Atomic couldn't
			// tell what it shows) left everything as it was: nothing is mounted over the folder.
			if (error instanceof SnapshotError && detachIdentityRefusals.has(error)) throw error;
			throw await failedDetachError(
				controller,
				context,
				toQuiesceError(error),
				mountedFolder,
				onDetached,
				afterMount,
				flushed?.image,
			);
		}
		onDetached?.();
		let bareFolder = false;
		if (typeof controller.isMounted === "function") {
			if (await controller.isMounted(context.mountPoint)) {
				throw new SnapshotError({
					code: "busy",
					message: `Could not detach the worktree image from "${context.mountPoint}": it is still mounted. Close programs that use the worktree, then save again.`,
					retryable: true,
				});
			}
			const shown = await stat(context.mountPoint, { bigint: true }).catch(() => undefined);
			bareFolder =
				mountedFolder !== undefined &&
				shown !== undefined &&
				(shown.dev !== mountedFolder.dev || shown.ino !== mountedFolder.ino);
			// The folder under the mount shows now: from here on it refuses new files, so nothing lands under the mount.
			if (bareFolder) await keepBareFolderUnwritable(controller, context.mountPoint);
		}
		// Only proof that the file system ended lets the save read the image: one that another mount namespace still holds
		// can still change it. Mounting the worktree again then takes the loop device that still holds the image (`mount -o
		// loop` uses it, not a second one), so the file system is never mounted twice.
		if (flushed !== undefined) {
			const refusal = await confirmLinuxLoopDetachedOrRefusal(
				context.mountPoint,
				flushed.device,
				flushed.image,
				context.imagePath,
			);
			if (refusal !== undefined) {
				throw await remountAfterFailedRelease(controller, context, refusal, {
					bareFolder,
					...(afterMount ? { afterMount } : {}),
					expectedIdentity: flushed.image,
				});
			}
		}
		// From here on the worktree is detached: verify `imagePath` was not replaced right after unmount (including with
		// a FIFO or symlink), then act strictly through the pinned handle.
		let cleanImageStamp: BackingFileStatStamp;
		if (flushed !== undefined) {
			const postDetachCheck = await openVerifiedLinuxImage(context.imagePath, flushed.image, context.mountPoint);
			await postDetachCheck.close().catch(() => {});
			try {
				await flushed.imageHandle.datasync();
				const st = await flushed.imageHandle.stat();
				await flushed.imageHandle.utimes(st.atime, new Date(st.mtimeMs - CLEAN_MTIME_OFFSET_MS));
				cleanImageStamp = await readFdStatStamp(flushed.imageHandle.fd);
			} catch (error) {
				if (!wasMounted) throw toQuiesceError(error);
				throw await remountAfterFailedRelease(controller, context, toQuiesceError(error), {
					bareFolder,
					...(afterMount ? { afterMount } : {}),
					expectedIdentity: flushed.image,
				});
			}
		} else {
			try {
				await fdatasyncFile(context.imagePath);
				cleanImageStamp = await markImageClean(context.imagePath);
			} catch (error) {
				if (!wasMounted) throw toQuiesceError(error);
				throw await remountAfterFailedRelease(controller, context, toQuiesceError(error), {
					bareFolder,
					...(afterMount ? { afterMount } : {}),
				});
			}
		}
		const forcedWhileInUse = detached?.forcedWhileInUse;
		keepPinnedHandle = flushed !== undefined;
		return {
			cleanImageStamp,
			...(flushed !== undefined ? { verifiedHandle: flushed.imageHandle, verifiedIdentity: flushed.image } : {}),
			...(forcedWhileInUse?.length ? { forcedWhileInUse } : {}),
			detached: wasMounted,
			bareFolder,
		};
	} finally {
		if (!keepPinnedHandle) {
			await flushed?.imageHandle.close().catch(() => {});
		}
	}
}

/**
 * The error for a detach that failed: an unmount can fail after the worktree's folder already stopped showing its
 * image (Windows detached it, then another program opened the image file). Unless the controller says the folder is
 * still mounted, the worktree is mounted again; when that fails too, the error names the command that mounts it.
 */
async function failedDetachError(
	controller: SnapshotMountController,
	context: SnapshotCheckpointContext,
	error: SnapshotError,
	mountedFolder: BigIntStats | undefined,
	onDetached?: () => void,
	afterMount?: (mountDelta: WindowsMountAttemptDelta | undefined) => Promise<void>,
	expectedIdentity?: FileIdentity,
): Promise<SnapshotError> {
	if (builtInLinuxControllers.has(controller)) {
		const state = await readLinuxWorktreeMountState(context.mountPoint);
		if (state !== "detached") return error;
	} else {
		if (typeof controller.isMounted !== "function") return error;
		const stillMounted = await controller.isMounted(context.mountPoint).catch(() => undefined);
		if (stillMounted === true) return error;
	}
	onDetached?.();
	const shown = await stat(context.mountPoint, { bigint: true }).catch(() => undefined);
	const bareFolder =
		mountedFolder !== undefined &&
		shown !== undefined &&
		(shown.dev !== mountedFolder.dev || shown.ino !== mountedFolder.ino);
	return await remountAfterFailedRelease(controller, context, error, {
		bareFolder,
		...(afterMount ? { afterMount } : {}),
		...(expectedIdentity ? { expectedIdentity } : {}),
	});
}

/**
 * Whether nothing has reached the mounted worktree's image since `stamp` was recorded as clean, so a
 * save can skip the pause, the diff and the upload. Only for the built-in Linux mount, where syncfs
 * pushes every completed write in the worktree into the image file (changing its mtime) before the
 * stamp is read. Writes still in flight when the check runs belong to the next save. Only a stamp a
 * save marked clean counts: a stamp read right after a write (for example after a restore mounted the
 * image) could share its time with the next write on a coarse-time file system.
 */
export async function linuxImageUnchangedSince(
	context: SnapshotCheckpointContext,
	stamp: BackingFileStatStamp,
): Promise<boolean> {
	if (
		process.platform !== "linux" ||
		!stampMarkedClean(stamp) ||
		!(await isLinuxMountPointMounted(context.mountPoint))
	) {
		return false;
	}
	if (!(await syncLinuxWorktree(context))) return false;
	await fdatasyncFile(context.imagePath);
	return backingFileUnchanged(stamp, await readBackingFileStamp(context.imagePath));
}

/**
 * Mounts the worktree image again after a release save detached it and then failed, so the
 * worktree is left as it was. Ignores the caller's abort signal. The returned error also says what
 * was written into the folder meanwhile (see `mountKeepingDetachedWrites`; `bareFolder` from the detach), or that
 * mounting failed.
 */
export async function remountAfterFailedRelease(
	controller: SnapshotMountController,
	context: SnapshotCheckpointContext,
	error: SnapshotError,
	options: {
		readonly bareFolder?: boolean;
		readonly afterMount?: (mountDelta: WindowsMountAttemptDelta | undefined) => Promise<void>;
		readonly expectedIdentity?: FileIdentity;
	} = {},
): Promise<SnapshotError> {
	try {
		let mounted: boolean;
		if (builtInLinuxControllers.has(controller)) {
			const state = await readLinuxWorktreeMountState(context.mountPoint);
			if (state === "unknown") {
				return withMoreMessage(
					error,
					`Atomic couldn't confirm whether "${context.mountPoint}" is detached, so it did not mount "${context.imagePath}" over it.`,
				);
			}
			mounted = state === "mounted";
		} else {
			mounted = typeof controller.isMounted === "function" ? await controller.isMounted(context.mountPoint) : false;
		}
		const written = mounted
			? undefined
			: await mountKeepingDetachedWrites(
					controller,
					context,
					options.bareFolder === true,
					options.afterMount,
					options.expectedIdentity,
				);
		return written ? withMoreMessage(error, writtenWhileDetachedNotice(written)) : error;
	} catch (mountError) {
		if (mountError instanceof SnapshotError && unverifiedMountRemainedErrors.has(mountError)) {
			const written = writtenBeforeFailedMount.get(mountError);
			return withMoreMessage(
				error,
				`${mountError.message}${written !== undefined ? ` ${writtenWhileDetachedNotice(written)}` : ""}`,
				mountError,
			);
		}
		if (mountError instanceof SnapshotError && imageIdentityChangedErrors.has(mountError)) {
			const written = writtenBeforeFailedMount.get(mountError);
			return withMoreMessage(
				error,
				`The worktree image "${context.imagePath}" changed or could not be verified after detaching "${context.mountPoint}", so Atomic left the worktree detached instead of mounting an unverified image. ${written !== undefined ? `${writtenWhileDetachedNotice(written)} ` : ""}${notMountedAdvice(context)}`,
				mountError,
			);
		}
		if (mountError instanceof SnapshotError && folderInUseRefusals.has(mountError)) {
			return withMoreMessage(error, mountError.message, mountError);
		}
		// The reason ends a sentence here: a period of its own (Windows ends its messages with one) isn't doubled.
		const detail = trimTrailingChar(mountError instanceof Error ? mountError.message : String(mountError), 0x2e);
		const written = mountError instanceof Error ? writtenBeforeFailedMount.get(mountError) : undefined;
		return withMoreMessage(
			error,
			`The worktree image "${context.imagePath}" still holds every change, but mounting it again at "${context.mountPoint}" failed: ${detail}. ${written !== undefined ? `${writtenWhileDetachedNotice(written)} ` : ""}${notMountedAdvice(context)}`,
			mountError,
		);
	}
}

/** `error` with `more` after its message, keeping its code and details. */
function withMoreMessage(error: SnapshotError, more: string, cause: unknown = error.cause): SnapshotError {
	return new SnapshotError({
		code: error.code,
		message: `${error.message} ${more}`,
		retryable: error.retryable,
		...(error.conflict !== undefined ? { conflict: error.conflict } : {}),
		...(error.headGeneration !== undefined ? { headGeneration: error.headGeneration } : {}),
		...(error.expectedGeneration !== undefined ? { expectedGeneration: error.expectedGeneration } : {}),
		...(error.headUpdatedAt !== undefined ? { headUpdatedAt: error.headUpdatedAt } : {}),
		...(error.helperCode !== undefined ? { helperCode: error.helperCode } : {}),
		...(cause !== undefined ? { cause } : {}),
	});
}
