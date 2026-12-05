/**
 * OS-specific sparse disk-image lifecycle for worktree snapshots:
 * - Linux (`xfs-raw`): sparse raw image formatted with pinned `PINNED_XFS_MKFS_ARGS` and reflink-copied
 *   into place (clearing `mkfs.xfs`'s unwritten log extents), loop-mounted with
 *   `mount -o loop,nouuid,nosuid,nodev`, fast quiesce via `fsfreeze` + `fdatasync` + `FICLONE`
 *   checkpoint returning a read-only fd (never holding a freeze across diffing or network upload),
 *   or `umount` on release.
 * - Windows (`vhdx-ntfs`): dynamic VHDX formatted NTFS, mounted via PowerShell `Mount-VHD` +
 *   `Add-PartitionAccessPath`, dismounted on release/sleep.
 * - macOS (`apfs-sparseimage`): single-file APFS `.sparseimage` via `hdiutil create/attach/detach`
 *   (unprivileged), detached on release/sleep.
 *
 * Hosts that run Atomic unprivileged supply either:
 * - an in-process SDK `SnapshotMountController`, OR
 * - an out-of-process privileged mount helper via `snapshots.mountHelper` / `ATOMIC_SNAPSHOTS_MOUNT_HELPER`
 *   speaking Atomic's generic JSON-line Unix-socket (`SCM_RIGHTS` with `MSG_CMSG_CLOEXEC` on Linux)
 *   or Windows named-pipe (`clonePath`) protocol.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, fstat as fstatCallback } from "node:fs";
import {
	chmod,
	copyFile,
	type FileHandle,
	lstat,
	mkdir,
	open,
	readFile,
	realpath,
	rename,
	unlink,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { loadNativeBlockdiff } from "./native-blockdiff.js";
import {
	type SnapshotCheckpointContext,
	SnapshotError,
	type SnapshotMountController,
	type WorktreeImageFormat,
} from "./types.js";

const fstatAsync = promisify(fstatCallback);

/**
 * Exact pinned `mkfs.xfs` options for Linux standalone worktree and base images so superblock
 * feature flags never drift across `xfsprogs` versions (e.g. 6.6 vs 6.12+ defaults) and match
 * host superblock allowlists:
 * `crc=1, finobt=1, reflink=1, rmapbt=0, bigtime=1, inobtcount=1, sparse=1, nrext64=0, bsize=4096,
 * internal log, no realtime, no quotas`.
 */
export const PINNED_XFS_MKFS_ARGS = [
	"-f",
	"-q",
	"-b",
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

/**
 * Returns whether automatic turn-end snapshots can run without dismounting a live session.
 * Linux supports fast freeze/checkpoint while mounted; Windows and macOS require dismounting
 * the image file and therefore save only at release, close, or explicit manual save.
 */
export function supportsTurnEndSnapshots(
	os: NodeJS.Platform = process.platform,
	controller?: SnapshotMountController,
): { readonly supported: boolean; readonly note?: string } {
	if (controller && (typeof controller.checkpoint === "function" || typeof controller.freeze === "function")) {
		return { supported: true };
	}
	if (os === "linux") {
		return { supported: true };
	}
	return {
		supported: false,
		note: `Turn-end snapshots are skipped on ${os} because quiescing the disk image requires dismounting it; snapshots are saved on release, session close, or manual save.`,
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

export async function runCommandAsync(
	command: string,
	args: readonly string[],
	options: {
		readonly cwd?: string;
		readonly env?: NodeJS.ProcessEnv;
		readonly signal?: AbortSignal;
	} = {},
): Promise<CommandResult> {
	return new Promise((resolvePromise, rejectPromise) => {
		if (options.signal?.aborted) {
			rejectPromise(options.signal.reason ?? new Error("Aborted"));
			return;
		}
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

		const onAbort = (): void => {
			child.kill("SIGTERM");
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		child.once("error", (err) => {
			options.signal?.removeEventListener("abort", onAbort);
			rejectPromise(
				new SnapshotError({
					code: "io",
					message: `Failed to execute "${command}": ${err.message}`,
					retryable: false,
					cause: err,
				}),
			);
		});
		child.once("close", (code) => {
			options.signal?.removeEventListener("abort", onAbort);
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

/** Flushes host page-cache data for `filePath` so FIEMAP / block reads see durable extents. */
export async function fdatasyncFile(filePath: string): Promise<void> {
	const handle = await open(filePath, "r");
	try {
		await handle.datasync().catch(() => handle.sync());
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

export function sameBackingFileStamp(a: BackingFileStatStamp, b: BackingFileStatStamp): boolean {
	return (
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mtimeNs === b.mtimeNs &&
		a.ctimeNs === b.ctimeNs &&
		a.mode === b.mode
	);
}

/**
 * Clones `srcPath` to `destPath` atomically, preferring zero-copy CoW reflink (`COPYFILE_FICLONE`)
 * when supported by the host filesystem so XFS `reflink=1` / btrfs share 100% of extents.
 */
export async function cloneImageReflinkOrCopy(
	srcPath: string,
	destPath: string,
	options: { readonly requireReflink?: boolean; readonly mode?: number } = {},
): Promise<{ readonly usedReflink: boolean }> {
	await mkdir(dirname(destPath), { recursive: true });
	const tmpPath = join(dirname(destPath), `.atomic-clone-${process.pid}-${randomUUID()}.tmp`);
	let usedReflink = false;
	try {
		try {
			await copyFile(srcPath, tmpPath, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE_FORCE);
			usedReflink = true;
		} catch (reflinkErr) {
			if (options.requireReflink) {
				throw reflinkErr;
			}
			await unlink(tmpPath).catch(() => {});
			await copyFile(srcPath, tmpPath, fsConstants.COPYFILE_EXCL);
		}
		if (process.platform !== "win32") {
			await chmod(tmpPath, options.mode ?? 0o600);
		}
		await rename(tmpPath, destPath);
		return { usedReflink };
	} catch (error) {
		await unlink(tmpPath).catch(() => {});
		throw error;
	}
}

interface HelperWireResponse {
	readonly ok?: boolean;
	readonly code?: string;
	readonly message?: string;
	readonly handle?: unknown;
	readonly attestation?: unknown;
	readonly clonePath?: string;
	readonly mounted?: boolean;
}

function mapHelperError(op: string, code: string | undefined, message: string | undefined): SnapshotError {
	const detail = message || `Mount helper "${op}" failed${code ? ` (${code})` : ""}.`;
	if (code === "privileges" || code === "permission-denied" || code === "access-denied") {
		return new SnapshotError({ code: "privileges", message: detail, retryable: false });
	}
	if (code === "digest-mismatch" || code === "corrupt" || code === "dirty-log") {
		return new SnapshotError({ code: "corrupt", message: detail, retryable: false });
	}
	if (code === "not-mounted") {
		return new SnapshotError({ code: "not-mounted", message: detail, retryable: false });
	}
	if (code === "image-too-large" || code === "enospc") {
		return new SnapshotError({ code: "image-too-large", message: detail, retryable: false });
	}
	if (code === "checkpoint-timeout" || code === "busy" || code === "attached") {
		return new SnapshotError({ code: "busy", message: detail, retryable: true });
	}
	return new SnapshotError({ code: "io", message: detail, retryable: false });
}

/**
 * Out-of-process privileged mount helper client (`snapshots.mountHelper` /
 * `ATOMIC_SNAPSHOTS_MOUNT_HELPER`).
 *
 * Speaks one JSON-line request/response per connection over a Unix domain socket (Linux/macOS,
 * receiving read-only checkpoint fds via `SCM_RIGHTS` with `MSG_CMSG_CLOEXEC`) or Windows named
 * pipe (receiving read-only `clonePath` in a SYSTEM-owned folder).
 */
export function createSocketMountController(socketPath: string): SnapshotMountController {
	const callHelper = async (
		payload: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<{ readonly data: HelperWireResponse; readonly fd?: number }> => {
		signal?.throwIfAborted();
		const native = loadNativeBlockdiff();
		let raw: { readonly responseJson: string; readonly fd?: number };
		try {
			raw = await native.mountHelperRequest({
				socketPath,
				requestJson: JSON.stringify(payload),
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
		let parsed: HelperWireResponse;
		try {
			parsed = JSON.parse(raw.responseJson) as HelperWireResponse;
		} catch (error) {
			if (raw.fd !== undefined) {
				native.closeNativeFd(raw.fd);
			}
			throw new SnapshotError({
				code: "corrupt",
				message: `Mount helper "${socketPath}" returned invalid JSON.`,
				retryable: false,
				cause: error,
			});
		}
		if (!parsed.ok) {
			if (raw.fd !== undefined) {
				native.closeNativeFd(raw.fd);
			}
			throw mapHelperError(String(payload.op ?? "request"), parsed.code, parsed.message);
		}
		return { data: parsed, fd: raw.fd };
	};

	return {
		async mount({ imagePath, mountPoint, format, expect, signal }) {
			await callHelper(
				{
					op: "attach",
					imagePath,
					mountPoint,
					format,
					...(expect !== undefined ? { expect } : {}),
				},
				signal,
			);
		},

		async unmount({ imagePath, mountPoint, signal }) {
			await callHelper({ op: "detach", imagePath, mountPoint }, signal);
		},

		async checkpoint({ imagePath, mountPoint, format, chain, generation, baseId, signal }) {
			const { data, fd } = await callHelper(
				{ op: "checkpoint", imagePath, mountPoint, format, chain, generation, baseId },
				signal,
			);
			if (fd === undefined && !data.clonePath) {
				throw new SnapshotError({
					code: "io",
					message: `Mount helper "${socketPath}" checkpoint returned neither a file descriptor nor a clonePath.`,
					retryable: false,
				});
			}
			return {
				...(fd !== undefined ? { fd } : {}),
				...(data.clonePath !== undefined ? { clonePath: data.clonePath } : {}),
				...(data.handle !== undefined ? { handle: data.handle } : {}),
				...(data.attestation !== undefined ? { attestation: data.attestation } : {}),
			};
		},

		async release({ fd, handle, signal }) {
			// Close our local copy of the SCM_RIGHTS fd before asking the helper to delete the clone.
			if (fd !== undefined) {
				try {
					loadNativeBlockdiff().closeNativeFd(fd);
				} catch {
					// Best-effort close before helper release.
				}
			}
			await callHelper({ op: "release", ...(handle !== undefined ? { handle } : {}) }, signal);
		},
	};
}

let cachedLinuxSudoAvailable: boolean | undefined;

async function linuxNeedsPrivilegePrefix(): Promise<readonly string[] | null> {
	if (typeof process.getuid === "function" && process.getuid() === 0) {
		return [];
	}
	if (cachedLinuxSudoAvailable === undefined) {
		try {
			const res = await runCommandAsync("sudo", ["-n", "true"]);
			cachedLinuxSudoAvailable = res.exitCode === 0;
		} catch {
			cachedLinuxSudoAvailable = false;
		}
	}
	return cachedLinuxSudoAvailable ? ["sudo", "-n"] : null;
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

async function runLinuxPrivileged(
	command: string,
	args: readonly string[],
	action: string,
	signal?: AbortSignal,
): Promise<CommandResult> {
	const prefix = await linuxNeedsPrivilegePrefix();
	if (prefix === null) {
		throw linuxPrivilegesError(action);
	}
	const cmd = prefix.length > 0 ? prefix[0]! : command;
	const fullArgs = prefix.length > 0 ? [...prefix.slice(1), command, ...args] : [...args];
	const res = await runCommandAsync(cmd, fullArgs, { signal });
	if (res.exitCode !== 0) {
		const msg = res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`;
		if (/operation not permitted|permission denied|must be superuser|a password is required/iu.test(msg)) {
			throw linuxPrivilegesError(action, msg);
		}
		throw new SnapshotError({
			code: "io",
			message: `Failed to ${action}: ${msg}`,
			retryable: false,
		});
	}
	return res;
}

async function isLinuxMountPointMounted(mountPoint: string): Promise<boolean> {
	let target: string;
	try {
		target = await realpath(mountPoint);
	} catch {
		target = resolve(mountPoint);
	}
	try {
		const mountInfo = await readFile("/proc/self/mountinfo", "utf8");
		for (const line of mountInfo.split("\n")) {
			if (!line) continue;
			const parts = line.split(" ");
			const mp = parts[4]?.replace(/\\040/gu, " ");
			if (mp === target) return true;
		}
	} catch {
		// Fall back to false if /proc/self/mountinfo is unavailable.
	}
	return false;
}

async function assertLinuxMountPointReadyForFreeze(mountPoint: string, imagePath?: string): Promise<void> {
	if (!(await isLinuxMountPointMounted(mountPoint))) {
		throw new SnapshotError({
			code: "not-mounted",
			message: `Refusing to freeze "${mountPoint}": directory is not a mounted disk image.`,
			retryable: false,
		});
	}
	if (imagePath) {
		try {
			const [mpStat, imgParentStat] = await Promise.all([
				lstat(mountPoint, { bigint: true }),
				lstat(dirname(imagePath), { bigint: true }),
			]);
			if (mpStat.dev === imgParentStat.dev) {
				throw new SnapshotError({
					code: "not-mounted",
					message: `Refusing to freeze "${mountPoint}": mount point resides on the same filesystem device as backing image directory "${dirname(imagePath)}".`,
					retryable: false,
				});
			}
		} catch (error) {
			if (error instanceof SnapshotError) throw error;
		}
	}
}

interface LocalLinuxCheckpointHandle {
	readonly fileHandle: FileHandle;
	readonly clonePath: string;
}

function createLinuxMountController(): SnapshotMountController {
	return {
		async createImage({ imagePath, sizeBytes, format, signal }) {
			if (format !== "xfs-raw") {
				throw new SnapshotError({
					code: "os-mismatch",
					message: `Linux cannot create image format "${format}" (expected "xfs-raw").`,
					retryable: false,
				});
			}
			await mkdir(dirname(imagePath), { recursive: true });
			const mkfsTmp = join(dirname(imagePath), `.atomic-mkfs-${process.pid}-${randomUUID()}.img`);
			const cleanTmp = join(dirname(imagePath), `.atomic-clean-${process.pid}-${randomUUID()}.img`);
			try {
				const handle = await open(mkfsTmp, "wx", 0o600);
				try {
					await handle.truncate(sizeBytes);
				} finally {
					await handle.close();
				}
				const mkfs = await runCommandAsync("mkfs.xfs", [...PINNED_XFS_MKFS_ARGS, mkfsTmp], { signal });
				if (mkfs.exitCode !== 0) {
					throw new SnapshotError({
						code: "io",
						message: `mkfs.xfs failed for "${imagePath}": ${mkfs.stderr.trim() || mkfs.stdout.trim()}`,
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

		async mount({ imagePath, mountPoint, signal }) {
			await mkdir(mountPoint, { recursive: true });
			await runLinuxPrivileged(
				"mount",
				["-o", "loop,nouuid,nosuid,nodev", imagePath, mountPoint],
				`mount "${imagePath}" at "${mountPoint}"`,
				signal,
			);
			if (typeof process.getuid === "function" && typeof process.getgid === "function" && process.getuid() !== 0) {
				await runLinuxPrivileged(
					"chown",
					[`${process.getuid()}:${process.getgid()}`, mountPoint],
					`chown "${mountPoint}"`,
					signal,
				).catch(() => {});
			}
		},

		async unmount({ mountPoint, signal }) {
			if (!(await isLinuxMountPointMounted(mountPoint))) return;
			await runLinuxPrivileged("umount", [mountPoint], `unmount "${mountPoint}"`, signal);
		},

		async freeze({ imagePath, mountPoint, signal }) {
			await assertLinuxMountPointReadyForFreeze(mountPoint, imagePath);
			await runLinuxPrivileged("fsfreeze", ["--freeze", mountPoint], `freeze "${mountPoint}"`, signal);
		},

		async thaw({ mountPoint, signal }) {
			if (!(await isLinuxMountPointMounted(mountPoint))) return;
			await runLinuxPrivileged("fsfreeze", ["--unfreeze", mountPoint], `unfreeze "${mountPoint}"`, signal);
		},

		async checkpoint({ imagePath, mountPoint, signal }) {
			// Freeze -> fdatasync backing file -> FICLONE to immutable sibling -> thaw IMMEDIATELY.
			// Open read-only fd so the diff path exercises the exact same fd-based `blockdiffCreate`.
			await assertLinuxMountPointReadyForFreeze(mountPoint, imagePath);
			const clonePath = join(dirname(imagePath), `.atomic-checkpoint-${process.pid}-${randomUUID()}.img`);
			await runLinuxPrivileged("fsfreeze", ["--freeze", mountPoint], `freeze "${mountPoint}"`, signal);
			try {
				await fdatasyncFile(imagePath);
				await cloneImageReflinkOrCopy(imagePath, clonePath, { requireReflink: true, mode: 0o600 });
			} catch (error) {
				await unlink(clonePath).catch(() => {});
				throw error;
			} finally {
				await runLinuxPrivileged("fsfreeze", ["--unfreeze", mountPoint], `unfreeze "${mountPoint}"`).catch(
					() => {},
				);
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
	};
}

function psEscapeSingle(value: string): string {
	return `'${value.replace(/'/gu, "''")}'`;
}

function createWindowsMountController(): SnapshotMountController {
	const runPs = async (script: string, action: string, signal?: AbortSignal): Promise<CommandResult> => {
		const res = await runCommandAsync(
			"powershell.exe",
			["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
			{ signal },
		);
		if (res.exitCode !== 0) {
			const msg = res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`;
			if (/access is denied|requires elevation|administrator|unauthorized/iu.test(msg)) {
				throw windowsPrivilegesError(action, msg);
			}
			throw new SnapshotError({ code: "io", message: `Failed to ${action}: ${msg}`, retryable: false });
		}
		return res;
	};

	return {
		async createImage({ imagePath, sizeBytes, format, signal }) {
			if (format !== "vhdx-ntfs") {
				throw new SnapshotError({
					code: "os-mismatch",
					message: `Windows cannot create image format "${format}" (expected "vhdx-ntfs").`,
					retryable: false,
				});
			}
			await mkdir(dirname(imagePath), { recursive: true });
			const p = psEscapeSingle(imagePath);
			const script = [
				"$ErrorActionPreference = 'Stop'",
				`$vhd = New-VHD -Path ${p} -Dynamic -SizeBytes ${sizeBytes}`,
				`try {`,
				`  $disk = Mount-VHD -Path ${p} -NoDriveLetter -Passthru | Get-Disk`,
				`  Initialize-Disk -Number $disk.Number -PartitionStyle GPT | Out-Null`,
				`  $part = New-Partition -DiskNumber $disk.Number -UseMaximumSize`,
				`  Format-Volume -Partition $part -FileSystem NTFS -NewFileSystemLabel 'AtomicWorktree' -Confirm:$false | Out-Null`,
				`} finally {`,
				`  Dismount-VHD -Path ${p} -ErrorAction SilentlyContinue`,
				`}`,
			].join("; ");
			await runPs(script, `create VHDX "${imagePath}"`, signal);
		},

		async mount({ imagePath, mountPoint, signal }) {
			await mkdir(mountPoint, { recursive: true });
			const p = psEscapeSingle(imagePath);
			const mp = psEscapeSingle(mountPoint);
			const script = [
				"$ErrorActionPreference = 'Stop'",
				`$disk = Mount-VHD -Path ${p} -NoDriveLetter -Passthru | Get-Disk`,
				`$part = Get-Partition -DiskNumber $disk.Number | Where-Object { $_.Type -ne 'Reserved' -and $_.Size -gt 0 } | Select-Object -First 1`,
				`if (-not $part) { throw 'No data partition found in VHDX' }`,
				`Add-PartitionAccessPath -InputObject $part -AccessPath ${mp}`,
			].join("; ");
			await runPs(script, `mount VHDX "${imagePath}" at "${mountPoint}"`, signal);
		},

		async unmount({ imagePath, signal }) {
			const p = psEscapeSingle(imagePath);
			const script = `$ErrorActionPreference = 'Stop'; Dismount-VHD -Path ${p} -ErrorAction SilentlyContinue`;
			await runPs(script, `dismount VHDX "${imagePath}"`, signal);
		},
	};
}

function createMacOsMountController(): SnapshotMountController {
	return {
		async createImage({ imagePath, sizeBytes, format, signal }) {
			if (format !== "apfs-sparseimage") {
				throw new SnapshotError({
					code: "os-mismatch",
					message: `macOS cannot create image format "${format}" (expected "apfs-sparseimage").`,
					retryable: false,
				});
			}
			await mkdir(dirname(imagePath), { recursive: true });
			const res = await runCommandAsync(
				"hdiutil",
				[
					"create",
					"-type",
					"SPARSE",
					"-size",
					`${sizeBytes}b`,
					"-fs",
					"APFS",
					"-volname",
					"AtomicWorktree",
					"-ov",
					imagePath,
				],
				{ signal },
			);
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
				throw new SnapshotError({
					code: "io",
					message: `hdiutil attach failed for "${imagePath}": ${res.stderr.trim() || res.stdout.trim()}`,
					retryable: false,
				});
			}
		},

		async unmount({ mountPoint, signal }) {
			const res = await runCommandAsync("hdiutil", ["detach", mountPoint], { signal });
			if (res.exitCode !== 0 && !/no such file|not mounted/iu.test(res.stderr)) {
				throw new SnapshotError({
					code: "io",
					message: `hdiutil detach failed for "${mountPoint}": ${res.stderr.trim() || res.stdout.trim()}`,
					retryable: false,
				});
			}
		},
	};
}

export function createDefaultMountController(os: NodeJS.Platform = process.platform): SnapshotMountController {
	if (os === "linux") return createLinuxMountController();
	if (os === "win32") return createWindowsMountController();
	if (os === "darwin") return createMacOsMountController();
	throw new SnapshotError({
		code: "os-mismatch",
		message: `No disk-image mount controller available for platform "${os}".`,
		retryable: false,
	});
}

/** Resolves the active mount controller: explicit SDK hook > configured `mountHelper` socket/pipe > OS default. */
export function resolveMountController(options: {
	readonly mountController?: SnapshotMountController;
	readonly mountHelper?: string;
	readonly os?: NodeJS.Platform;
}): SnapshotMountController {
	if (options.mountController) return options.mountController;
	if (options.mountHelper) return createSocketMountController(options.mountHelper);
	return createDefaultMountController(options.os);
}

export interface QuiescedImageTarget {
	/** Open read-only fd when obtained via Unix `SCM_RIGHTS` checkpoint (never reopen by path). */
	readonly fd?: number;
	/** File path when obtained via unmount/freeze or Windows read-only `clonePath` checkpoint. */
	readonly path?: string;
	/** Optional opaque host attestation returned by `mountController.checkpoint`. */
	readonly attestation?: unknown;
}

/**
 * Acquires an immutable quiesced image target (`fd` or `path`) for `blockdiffCreate`:
 * - On release (`releaseMount: true`): if `checkpoint` is provided AND `preferCheckpointOnRelease` is true,
 *   or otherwise unmounts `mountPoint`, syncs backing image, and leaves unmounted.
 * - On continuing session (`releaseMount: false`):
 *   1. Prefers `controller.checkpoint` (freeze -> clone -> immediate thaw -> returns `{ fd?, clonePath?, handle?, attestation? }`),
 *      closing any received `fd` before calling `release`.
 *   2. Falls back to `controller.freeze` -> `fdatasync` -> diff -> `controller.thaw` if `checkpoint` is
 *      absent or fails with a non-privilege/non-helper-fatal error (e.g. non-reflink host FS in standalone mode).
 *   3. Otherwise unmounts, diffs, and remounts in `finally`.
 */
export async function withQuiescedImage<T>(
	controller: SnapshotMountController,
	context: SnapshotCheckpointContext,
	options: {
		readonly releaseMount: boolean;
		readonly keepMountedAfterSave: boolean;
		readonly strictCheckpoint?: boolean;
	},
	fn: (target: QuiescedImageTarget) => Promise<T>,
): Promise<T> {
	if (options.releaseMount && !options.strictCheckpoint) {
		await controller.unmount(context);
		await fdatasyncFile(context.imagePath);
		return fn({ path: context.imagePath });
	}

	if (typeof controller.checkpoint === "function") {
		let ckpt: {
			readonly fd?: number;
			readonly clonePath?: string;
			readonly handle?: unknown;
			readonly attestation?: unknown;
		};
		try {
			ckpt = await controller.checkpoint(context);
		} catch (error) {
			if (
				options.strictCheckpoint ||
				(error instanceof SnapshotError &&
					(error.code === "privileges" || error.code === "busy" || error.code === "corrupt"))
			) {
				throw error;
			}
			// Standalone non-reflink host filesystem (e.g. ext4): fall back to freeze/thaw or unmount below.
			ckpt = undefined as never;
		}

		if (ckpt !== undefined) {
			try {
				const result = await fn({
					...(ckpt.fd !== undefined ? { fd: ckpt.fd } : {}),
					...(ckpt.clonePath !== undefined ? { path: ckpt.clonePath } : {}),
					...(ckpt.attestation !== undefined ? { attestation: ckpt.attestation } : {}),
				});
				return result;
			} finally {
				if (typeof controller.release === "function") {
					await controller.release({ fd: ckpt.fd, handle: ckpt.handle, signal: context.signal }).catch(() => {});
				} else if (ckpt.fd !== undefined) {
					try {
						loadNativeBlockdiff().closeNativeFd(ckpt.fd);
					} catch {
						// Best-effort close.
					}
				}
				if (options.releaseMount) {
					await controller.unmount(context).catch(() => {});
				}
			}
		}
	}

	if (typeof controller.freeze === "function" && typeof controller.thaw === "function") {
		await controller.freeze(context);
		try {
			await fdatasyncFile(context.imagePath);
			return await fn({ path: context.imagePath });
		} finally {
			await controller.thaw({ ...context, signal: undefined }).catch(() => {});
		}
	}

	await controller.unmount(context);
	try {
		await fdatasyncFile(context.imagePath);
		return await fn({ path: context.imagePath });
	} finally {
		if (options.keepMountedAfterSave) {
			await controller.mount({ ...context, signal: undefined });
		}
	}
}
