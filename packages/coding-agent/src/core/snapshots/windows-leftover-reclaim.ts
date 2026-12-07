/**
 * Detects and safely reclaims a Windows VHDX left attached with no access path (for example after an idle release
 * detach was killed between `Remove-PartitionAccessPath` and `Dismount-DiskImage`) before `restore`, `init`, or a wake
 * touches the target folder or attaches another image for the same snapshot chain.
 *
 * Reclaims only when all of the following hold simultaneously:
 * 1. The attached image lives inside a private `wt-<24hex>` state folder under `snapshots.imageDir`, its `chain.json`
 *    records this exact `chain` and `imagePath`, and no interrupted `restore.json` is pending there.
 * 2. No live Atomic holds that worktree's OS advisory lock (`.restore.lock`) or image restore lock — verified by
 *    acquiring and holding both locks across the recheck and dismount.
 * 3. Under the held locks, every partition on that disk has zero non-volume access paths (no drive letters or folder
 *    mount points), and the disk still carries the chain's identity.
 * 4. Every volume on that disk takes a non-forced exclusive volume lock (`FSCTL_LOCK_VOLUME` + `FSCTL_DISMOUNT_VOLUME`)
 *    across `Dismount-DiskImage`, followed by confirming `(Get-DiskImage).Attached` is `False`.
 *
 * Otherwise refuses with `mount-mismatch` before the target folder is created, given an ACL, or written with markers.
 */

import { lstat } from "node:fs/promises";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { createChildProcessEnvironment } from "../../utils/child-process.ts";
import { powershellLiteral } from "../../utils/shell-word.ts";
import {
	quoteShellWord,
	runCommandAsync,
	WINDOWS_ADMINISTRATOR_GUARD,
	WINDOWS_MOUNT_POINT_HELPER_SOURCE,
	WINDOWS_VOLUME_HELPER_SOURCE,
	type WindowsExpectedIdentity,
	type WindowsMountAttemptDelta,
	windowsCommandFailure,
} from "./image-platform.js";
import {
	canonicalWorktreePath,
	readChainMarker,
	readRestoreMarker,
	resolveWorktreeStateDir,
	sweepStalePidTempEntries,
	type WorktreeChainMarker,
} from "./markers.js";
import { lockRestoreSlot, lockWorktree } from "./restore-slot.js";
import { isSnapshotError, SnapshotError } from "./types.js";
import { chainVhdxIdentity } from "./vhdx-identity.js";

const WORKTREE_ID_PATTERN = /^wt-[0-9a-f]{24}$/u;
const CHAIN_PARTITION_SLOTS = [0, 1, 2, 3] as const;

const WINDOWS_RECLAIM_IN_USE = 3;
const WINDOWS_RECLAIM_HAS_PATH = 4;
const WINDOWS_RECLAIM_WRONG_DISK = 5;

/**
 * PowerShell helpers shared by leftover reclaim and receipt rollback to enumerate a disk's complete normalized
 * partition and volume set before locking and verify exact membership equality under the held locks before issuing
 * `FSCTL_DISMOUNT_VOLUME` or `Dismount-DiskImage`.
 */
const WINDOWS_DISK_VOLUME_SET_HELPERS = [
	"function AtomicResolveDiskVolumes($partsList, $diskNum) { $resolved = @(); foreach ($pt in $partsList) { $apVols = @(if ($pt.AccessPaths) { $pt.AccessPaths | Where-Object { $_ -and $_ -like '\\\\?\\Volume{*' } }); if ($apVols.Count -gt 0) { foreach ($vp in $apVols) { $resolved += $vp.TrimEnd('\\') } } elseif ($pt.Type -ne 'Reserved' -and $pt.Size -gt 0) { $vols = @(Get-Volume -Partition $pt); if ($vols.Count -eq 0) { throw ('Could not resolve volume for partition ' + $pt.PartitionNumber + ' on disk ' + $diskNum) }; foreach ($v in $vols) { if (-not $v -or -not $v.Path) { throw ('Could not resolve volume path for partition ' + $pt.PartitionNumber + ' on disk ' + $diskNum) }; $resolved += $v.Path.TrimEnd('\\') } } }; $unique = @($resolved | Sort-Object -Unique); if ($unique.Count -eq 0) { throw ('No volumes found to lock on disk ' + $diskNum) }; return $unique }",
	"function AtomicPartitionSignature($partsList) { $sigs = @(); foreach ($pt in $partsList) { $pg = if ($pt.Guid) { ([string]$pt.Guid).Trim() } else { '' }; $ptType = if ($pt.Type) { ([string]$pt.Type).Trim() } else { '' }; $sigs += ([string]$pt.PartitionNumber + ':' + $pg + ':' + $ptType + ':' + [string]$pt.Size) }; return @($sigs | Sort-Object) }",
	"function AtomicSetsEqual($a, $b) { $aa = @($a); $bb = @($b); if ($aa.Count -ne $bb.Count) { return $false }; for ($i = 0; $i -lt $aa.Count; $i++) { if ($aa[$i] -ine $bb[$i]) { return $false } }; return $true }",
].join("; ");

export interface AttachedWindowsDisk {
	readonly diskNumber: number;
	readonly diskGuid?: string;
	readonly location: string;
	readonly accessPaths: readonly string[];
}

export function chainExpectedWindowsIdentity(chain: string): WindowsExpectedIdentity {
	const own = chainVhdxIdentity(chain);
	return {
		diskGuid: own.diskGuid,
		partitionGuids: CHAIN_PARTITION_SLOTS.map((index) => own.partitionGuid(index)),
	};
}

/**
 * PowerShell that lists every attached Windows disk whose disk GUID or partition GUID matches `expected`, along with
 * each non-volume access path (drive letters and folder mount points) on that disk's partitions.
 */
export function windowsFindAttachedChainImagesScript(expected: WindowsExpectedIdentity): string {
	const guids = expected.partitionGuids.map((g) => powershellLiteral(`{${g}}`)).join(", ");
	return [
		"$ErrorActionPreference = 'Stop'",
		WINDOWS_ADMINISTRATOR_GUARD,
		`$wantDisk = ${powershellLiteral(`{${expected.diskGuid}}`)}`,
		`$wantParts = @(${guids})`,
		"$allDisks = @(Get-Disk)",
		"$allParts = @(Get-Partition)",
		"$partsByDisk = @{}",
		"foreach ($p in $allParts) { if (-not $partsByDisk.ContainsKey($p.DiskNumber)) { $partsByDisk[$p.DiskNumber] = @() }; $partsByDisk[$p.DiskNumber] += $p }",
		"$matched = @{}",
		"foreach ($d in $allDisks) { $pList = if ($partsByDisk.ContainsKey($d.Number)) { @($partsByDisk[$d.Number]) } else { @() }; if ($d.Guid -and $d.Guid -ieq $wantDisk) { $matched[$d.Number] = $d } elseif ($wantParts.Count -gt 0) { foreach ($p in $pList) { if ($p.Guid -and ($wantParts -icontains $p.Guid)) { $matched[$d.Number] = $d; break } } } }",
		"foreach ($num in ($matched.Keys | Sort-Object)) { $d = $matched[$num]; $loc = if ($d.Location) { [string]$d.Location } else { '' }; $dg = if ($d.Guid) { [string]$d.Guid } else { '' }; Write-Output ('DISK' + [char]9 + $num + [char]9 + $loc); if ($dg) { Write-Output ('DISK_GUID' + [char]9 + $num + [char]9 + $dg) }; $dParts = if ($partsByDisk.ContainsKey($num)) { @($partsByDisk[$num]) } else { @() }; foreach ($pt in $dParts) { if ($pt.AccessPaths) { foreach ($ap in @($pt.AccessPaths | Where-Object { $_ -and $_ -notlike '\\\\?\\Volume{*' })) { Write-Output ('ACCESS' + [char]9 + $num + [char]9 + [string]$ap) } } } }",
		"Write-Output 'DONE'",
	].join("; ");
}

/**
 * PowerShell that detaches a verified leftover VHDX at `$env:ATOMIC_IMAGE_PATH` only if it is still attached, still
 * matches `expected` and the exact observed disk number and `$env:ATOMIC_DISK_GUID` from inspection, still has zero
 * non-volume access paths, and every volume on it takes a non-forced exclusive volume lock.
 * Fails closed on any CIM/Storage query error or non-boolean/ambiguous `Get-DiskImage` record.
 * Exits 0 (`ALREADY_DETACHED` or `RECLAIMED`), 3 (`IN_USE`), 4 (`HAS_PATH\t<path>`), or 5 (`WRONG_DISK`).
 */
export function windowsReclaimDetachedLeftoverScript(
	imagePath: string,
	expected: WindowsExpectedIdentity,
	observed: { readonly diskNumber: number; readonly diskGuid: string },
): string {
	if (!observed.diskGuid || observed.diskGuid.trim().length === 0) {
		throw new SnapshotError({
			code: "mount-mismatch",
			message: `Refusing to reclaim "${imagePath}": attachment inspection did not report an observed disk GUID.`,
			retryable: false,
		});
	}
	const guids = expected.partitionGuids.map((g) => powershellLiteral(`{${g}}`)).join(", ");
	const observedChecks = [
		`if ($disk.Number -ne ${observed.diskNumber}) { Write-Output 'WRONG_DISK'; exit ${WINDOWS_RECLAIM_WRONG_DISK} }`,
		`if (-not $disk.Guid -or $disk.Guid -ine $wantObservedGuid) { Write-Output 'WRONG_DISK'; exit ${WINDOWS_RECLAIM_WRONG_DISK} }`,
	];
	return [
		"$ErrorActionPreference = 'Stop'",
		WINDOWS_ADMINISTRATOR_GUARD,
		WINDOWS_DISK_VOLUME_SET_HELPERS,
		"$img = $env:ATOMIC_IMAGE_PATH",
		"$wantObservedGuid = $env:ATOMIC_DISK_GUID",
		"if (-not $img -or -not $wantObservedGuid) { throw 'Missing reclaim image path or observed disk GUID' }",
		`$wantDisk = ${powershellLiteral(`{${expected.diskGuid}}`)}`,
		`$wantParts = @(${guids})`,
		"$diRecs = @(Get-DiskImage -ImagePath $img)",
		"if ($diRecs.Count -ne 1) { throw ('Expected one disk image record, got ' + $diRecs.Count + ' for: ' + $img) }",
		"$di = $diRecs[0]",
		"if ($null -eq $di -or -not ($di.Attached -is [bool])) { throw ('Could not determine boolean attach state for: ' + $img) }",
		"if (-not $di.Attached) { Write-Output 'ALREADY_DETACHED'; exit 0 }",
		"$disk = $di | Get-Disk",
		"if (-not $disk -or $disk.NumberOfPartitions -le 0) { Write-Output 'WRONG_DISK'; exit 5 }",
		...observedChecks,
		"$parts = @(Get-Partition -DiskNumber $disk.Number)",
		"if ($parts.Count -eq 0) { throw ('No partitions returned for disk ' + $disk.Number) }",
		"$idMatch = ($disk.Guid -and $disk.Guid -ieq $wantDisk) -or (@($parts | Where-Object { $_.Guid -and ($wantParts -icontains $_.Guid) }).Count -gt 0)",
		"if (-not $idMatch) { Write-Output 'WRONG_DISK'; exit 5 }",
		"$paths = @(); foreach ($pt in $parts) { if ($pt.AccessPaths) { $paths += @($pt.AccessPaths | Where-Object { $_ -and $_ -notlike '\\\\?\\Volume{*' }) } }",
		`if ($paths.Count -gt 0) { Write-Output ('HAS_PATH' + [char]9 + [string]$paths[0]); exit ${WINDOWS_RECLAIM_HAS_PATH} }`,
		"$lockedPartSig = @(AtomicPartitionSignature $parts)",
		"$volPaths = @(AtomicResolveDiskVolumes $parts $disk.Number)",
		`Add-Type -TypeDefinition ${powershellLiteral(WINDOWS_VOLUME_HELPER_SOURCE)}`,
		"$locks = @()",
		`foreach ($volume in $volPaths) { $lock = [AtomicWorktreeVolume]::LockOnly($volume); if (-not $lock) { foreach ($l in $locks) { $l.Dispose() }; Write-Output 'IN_USE'; exit ${WINDOWS_RECLAIM_IN_USE} }; $locks += $lock }`,
		`try { $di2Recs = @(Get-DiskImage -ImagePath $img); if ($di2Recs.Count -ne 1 -or $null -eq $di2Recs[0] -or -not ($di2Recs[0].Attached -is [bool]) -or -not $di2Recs[0].Attached) { throw ('Attachment state changed before reclaim dismount: ' + $img) }; $disk2 = $di2Recs[0] | Get-Disk; if (-not $disk2 -or $disk2.Number -ne ${observed.diskNumber} -or -not $disk2.Guid -or $disk2.Guid -ine $wantObservedGuid -or $disk2.NumberOfPartitions -le 0) { Write-Output 'WRONG_DISK'; exit ${WINDOWS_RECLAIM_WRONG_DISK} }; $parts2 = @(Get-Partition -DiskNumber $disk2.Number); if ($parts2.Count -eq 0) { throw ('No partitions returned for disk ' + $disk2.Number) }; $idMatch2 = ($disk2.Guid -and $disk2.Guid -ieq $wantDisk) -or (@($parts2 | Where-Object { $_.Guid -and ($wantParts -icontains $_.Guid) }).Count -gt 0); if (-not $idMatch2) { Write-Output 'WRONG_DISK'; exit ${WINDOWS_RECLAIM_WRONG_DISK} }; $partSig2 = @(AtomicPartitionSignature $parts2); if (-not (AtomicSetsEqual $lockedPartSig $partSig2)) { Write-Output 'WRONG_DISK'; exit ${WINDOWS_RECLAIM_WRONG_DISK} }; $volPaths2 = @(AtomicResolveDiskVolumes $parts2 $disk2.Number); if (-not (AtomicSetsEqual $volPaths $volPaths2)) { Write-Output 'WRONG_DISK'; exit ${WINDOWS_RECLAIM_WRONG_DISK} }; $paths2 = @(); foreach ($pt in $parts2) { if ($pt.AccessPaths) { $paths2 += @($pt.AccessPaths | Where-Object { $_ -and $_ -notlike '\\\\?\\Volume{*' }) } }; if ($paths2.Count -gt 0) { Write-Output ('HAS_PATH' + [char]9 + [string]$paths2[0]); exit ${WINDOWS_RECLAIM_HAS_PATH} }; foreach ($l in $locks) { [AtomicWorktreeVolume]::DismountLocked($l) }; Dismount-DiskImage -ImagePath $img | Out-Null } finally { foreach ($l in $locks) { $l.Dispose() } }`,
		"$afterRecs = @(Get-DiskImage -ImagePath $img)",
		"if ($afterRecs.Count -ne 1 -or $null -eq $afterRecs[0] -or -not ($afterRecs[0].Attached -is [bool]) -or $afterRecs[0].Attached) { throw ('The leftover image is still attached after Dismount-DiskImage: ' + $img) }",
		"Write-Output 'RECLAIMED'",
	].join("; ");
}

export function parseAttachedChainImages(stdout: string): readonly AttachedWindowsDisk[] {
	const byNum = new Map<number, { diskGuid?: string; location: string; accessPaths: string[] }>();
	for (const rawLine of stdout.split(/\r?\n/u)) {
		const line = rawLine.trimEnd();
		if (line.startsWith("DISK\t")) {
			const [, numText = "", ...rest] = line.split("\t");
			const num = Number(numText);
			if (!Number.isSafeInteger(num)) continue;
			const location = rest.join("\t").trim();
			if (!byNum.has(num)) byNum.set(num, { location, accessPaths: [] });
		} else if (line.startsWith("DISK_GUID\t")) {
			const [, numText = "", ...rest] = line.split("\t");
			const num = Number(numText);
			const diskGuid = rest.join("\t").trim();
			if (!Number.isSafeInteger(num) || diskGuid.length === 0) continue;
			const entry = byNum.get(num);
			if (entry) entry.diskGuid = diskGuid;
		} else if (line.startsWith("ACCESS\t")) {
			const [, numText = "", ...rest] = line.split("\t");
			const num = Number(numText);
			const accessPath = rest.join("\t").trim();
			if (!Number.isSafeInteger(num) || accessPath.length === 0) continue;
			const entry = byNum.get(num);
			if (entry && !entry.accessPaths.includes(accessPath)) entry.accessPaths.push(accessPath);
		}
	}
	return [...byNum.entries()]
		.sort(([a], [b]) => a - b)
		.map(([diskNumber, value]) => ({
			diskNumber,
			...(value.diskGuid !== undefined ? { diskGuid: value.diskGuid } : {}),
			location: value.location,
			accessPaths: value.accessPaths,
		}));
}

function normalizePathForCompare(filePath: string, windows: boolean): string {
	if (!windows) return resolve(filePath);
	const stripped = filePath.replace(/^\\\\\?\\(?=[A-Za-z]:)/u, "");
	if (/^[A-Za-z]:[\\/]|^[\\/]{2}/u.test(stripped)) {
		return win32.resolve(stripped.replaceAll("/", "\\")).toLowerCase();
	}
	return resolve(stripped).toLowerCase();
}

function samePath(a: string, b: string, windows: boolean): boolean {
	return normalizePathForCompare(a, windows) === normalizePathForCompare(b, windows);
}

function restoreOtherCommand(chain: string, mountPoint: string, platform: NodeJS.Platform): string {
	return `atomic snapshots restore --chain ${quoteShellWord(chain, platform)} --into ${quoteShellWord(mountPoint, platform)}`;
}

function refusalForAttachedDisk(options: {
	readonly chain: string;
	readonly targetImagePath: string;
	readonly targetMountPoint: string;
	readonly clashLocation: string;
	readonly reason: string;
	readonly recordedMountPoint?: string;
	readonly accessPath?: string;
	readonly platform: NodeJS.Platform;
}): SnapshotError {
	const { chain, targetImagePath, clashLocation, reason, recordedMountPoint, accessPath, platform } = options;
	const otherFolder = recordedMountPoint ?? accessPath?.replace(/[\\/]+$/u, "");
	const recovery = otherFolder
		? `Run \`${restoreOtherCommand(chain, otherFolder, platform)}\` to use or close that worktree first, or fork into a new chain with \`atomic snapshots fork\`.`
		: `Detach "${clashLocation || "the other disk"}" (Get-DiskImage, Dismount-DiskImage in an administrator shell) and try again, or fork into a new chain with \`atomic snapshots fork\`.`;
	const what = clashLocation ? `"${clashLocation}"` : "another attached disk";
	return new SnapshotError({
		code: "mount-mismatch",
		message:
			`Can't attach the worktree image "${targetImagePath}" for chain "${chain}": ${what} has the same disk identity and ${reason}, ` +
			`so Atomic left "${options.targetMountPoint}" unchanged. ${recovery}`,
		retryable: false,
	});
}

async function hasNoPendingRestore(stateDir: string): Promise<boolean> {
	try {
		return (await readRestoreMarker(stateDir)) === undefined;
	} catch {
		// Corrupt, unreadable, or non-private restore.json: fail closed (never treat as absent).
		return false;
	}
}

function lastOutputLine(stdout: string): string {
	return stdout.trim().split(/\r?\n/u).at(-1)?.trim() ?? "";
}

async function resolveRecordedOwner(
	imageDir: string,
	clashLocation: string,
	chain: string,
	windows: boolean,
): Promise<{ readonly stateDir: string; readonly marker: WorktreeChainMarker } | undefined> {
	if (clashLocation.trim().length === 0) return undefined;
	const canonImageDir = await canonicalWorktreePath(imageDir).catch(() => resolve(imageDir));
	const canonClash = await canonicalWorktreePath(clashLocation).catch(() => resolve(clashLocation));
	const stateDir = dirname(canonClash);
	const worktreeId = basename(stateDir);
	if (!WORKTREE_ID_PATTERN.test(worktreeId)) return undefined;
	if (!samePath(dirname(stateDir), canonImageDir, windows)) return undefined;
	const [dirStat, imgStat] = await Promise.all([
		lstat(stateDir).catch(() => undefined),
		lstat(canonClash, { bigint: true }).catch(() => undefined),
	]);
	if (!dirStat?.isDirectory() || dirStat.isSymbolicLink() || !imgStat?.isFile() || imgStat.isSymbolicLink()) {
		return undefined;
	}
	const marker = await readChainMarker(stateDir).catch(() => undefined);
	if (
		marker === undefined ||
		marker.chain !== chain ||
		marker.worktreeId !== worktreeId ||
		typeof marker.mountPoint !== "string" ||
		marker.mountPoint.length === 0 ||
		marker.imageStamp === undefined
	) {
		return undefined;
	}
	const canonMarkerImage = await canonicalWorktreePath(marker.imagePath).catch(() => resolve(marker.imagePath));
	if (!samePath(canonMarkerImage, canonClash, windows)) return undefined;
	// Authenticate the backing file itself (device + file ID), not just its pathname: leave stampless or replaced files alone.
	if (imgStat.dev.toString() !== marker.imageStamp.dev || imgStat.ino.toString() !== marker.imageStamp.ino) {
		return undefined;
	}
	// An interrupted or unreadable restore marker owns this state folder; never dismount its image silently.
	if (!(await hasNoPendingRestore(stateDir))) return undefined;
	return { stateDir, marker };
}

/**
 * Checks whether any other attached Windows disk carries `chain`'s disk identity before `restore`, `init`, or a wake
 * touches `targetMountPoint`. Detaches it only when it is confirmed as Atomic's own recorded leftover with no live lock,
 * no access path, and no open volume handles; otherwise refuses with `mount-mismatch` without touching the target.
 */
export async function reclaimOrRefuseWindowsAttachedChainImage(options: {
	readonly imageDir: string;
	readonly chain: string;
	readonly targetImagePath: string;
	readonly targetMountPoint: string;
	readonly signal?: AbortSignal;
	readonly platform?: NodeJS.Platform;
}): Promise<void> {
	const platform = options.platform ?? process.platform;
	if (platform !== "win32") return;
	const windows = platform === "win32";
	const expected = chainExpectedWindowsIdentity(options.chain);
	const runPsRaw = (script: string, extraEnv?: Readonly<Record<string, string>>) =>
		runCommandAsync(
			"powershell.exe",
			["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `${script}; exit 0`],
			{
				...(extraEnv !== undefined ? { env: { ...createChildProcessEnvironment(), ...extraEnv } } : {}),
				signal: options.signal,
			},
		);

	const inspectRes = await runPsRaw(windowsFindAttachedChainImagesScript(expected));
	if (inspectRes.exitCode !== 0 || lastOutputLine(inspectRes.stdout) !== "DONE") {
		throw windowsCommandFailure(`check attached Windows images for chain "${options.chain}"`, inspectRes);
	}
	const attached = parseAttachedChainImages(inspectRes.stdout);
	if (attached.length === 0) return;

	const canonTarget = await canonicalWorktreePath(options.targetImagePath).catch(() =>
		resolve(options.targetImagePath),
	);
	for (const disk of attached) {
		if (disk.location.length > 0) {
			const canonDisk = await canonicalWorktreePath(disk.location).catch(() => resolve(disk.location));
			if (samePath(canonDisk, canonTarget, windows)) continue;
		}

		const owner = await resolveRecordedOwner(options.imageDir, disk.location, options.chain, windows);
		if (owner === undefined) {
			throw refusalForAttachedDisk({
				chain: options.chain,
				targetImagePath: options.targetImagePath,
				targetMountPoint: options.targetMountPoint,
				clashLocation: disk.location,
				reason: "is not recorded by Atomic as a worktree image for this chain",
				accessPath: disk.accessPaths[0],
				platform,
			});
		}
		if (disk.accessPaths.length > 0) {
			throw refusalForAttachedDisk({
				chain: options.chain,
				targetImagePath: options.targetImagePath,
				targetMountPoint: options.targetMountPoint,
				clashLocation: disk.location,
				reason: `is still mounted at "${disk.accessPaths[0]}"`,
				recordedMountPoint: owner.marker.mountPoint,
				accessPath: disk.accessPaths[0],
				platform,
			});
		}

		if (disk.diskGuid === undefined || disk.diskGuid.trim().length === 0) {
			throw refusalForAttachedDisk({
				chain: options.chain,
				targetImagePath: options.targetImagePath,
				targetMountPoint: options.targetMountPoint,
				clashLocation: disk.location,
				reason: "did not report an attachment disk GUID for verification",
				recordedMountPoint: owner.marker.mountPoint,
				platform,
			});
		}

		let otherWorktreeLock: Awaited<ReturnType<typeof lockWorktree>> | undefined;
		let otherSlotLock: Awaited<ReturnType<typeof lockRestoreSlot>> | undefined;
		try {
			otherWorktreeLock = await lockWorktree(owner.marker.mountPoint, owner.stateDir, "restore");
			otherSlotLock = await lockRestoreSlot(
				owner.marker.mountPoint,
				owner.stateDir,
				disk.location,
				otherWorktreeLock,
			);
		} catch (lockErr) {
			await otherSlotLock?.release();
			await otherWorktreeLock?.release();
			if (isSnapshotError(lockErr) && lockErr.code === "busy") {
				throw refusalForAttachedDisk({
					chain: options.chain,
					targetImagePath: options.targetImagePath,
					targetMountPoint: options.targetMountPoint,
					clashLocation: disk.location,
					reason: `another Atomic command holds the worktree lock for "${owner.marker.mountPoint}"`,
					recordedMountPoint: owner.marker.mountPoint,
					platform,
				});
			}
			throw lockErr;
		}

		try {
			// Re-verify ownership and absence of any restore marker AFTER acquiring both locks.
			const lockedOwner = await resolveRecordedOwner(options.imageDir, disk.location, options.chain, windows);
			if (lockedOwner === undefined || !samePath(lockedOwner.stateDir, owner.stateDir, windows)) {
				throw refusalForAttachedDisk({
					chain: options.chain,
					targetImagePath: options.targetImagePath,
					targetMountPoint: options.targetMountPoint,
					clashLocation: disk.location,
					reason: "changed ownership or gained an unfinished restore while acquiring its lock",
					recordedMountPoint: owner.marker.mountPoint,
					platform,
				});
			}
			const reclaimRes = await runPsRaw(
				windowsReclaimDetachedLeftoverScript(disk.location, expected, {
					diskNumber: disk.diskNumber,
					diskGuid: disk.diskGuid,
				}),
				{ ATOMIC_IMAGE_PATH: disk.location, ATOMIC_DISK_GUID: disk.diskGuid },
			);
			if (reclaimRes.exitCode === 0) {
				const outcome = reclaimRes.stdout.trim().split(/\r?\n/u).at(-1)?.trim() ?? "";
				if (outcome === "RECLAIMED" || outcome === "ALREADY_DETACHED") {
					await sweepStalePidTempEntries(join(owner.stateDir, ".atomic-save-tmp"), "save-").catch(() => {});
					continue;
				}
				throw refusalForAttachedDisk({
					chain: options.chain,
					targetImagePath: options.targetImagePath,
					targetMountPoint: options.targetMountPoint,
					clashLocation: disk.location,
					reason: "could not be confirmed detached",
					recordedMountPoint: owner.marker.mountPoint,
					platform,
				});
			}
			if (reclaimRes.exitCode === WINDOWS_RECLAIM_HAS_PATH) {
				const line = reclaimRes.stdout.split(/\r?\n/u).find((entry) => entry.startsWith("HAS_PATH\t"));
				const path = line?.slice("HAS_PATH\t".length).trim();
				throw refusalForAttachedDisk({
					chain: options.chain,
					targetImagePath: options.targetImagePath,
					targetMountPoint: options.targetMountPoint,
					clashLocation: disk.location,
					reason: path ? `is mounted at "${path}"` : "has an active mount path",
					recordedMountPoint: owner.marker.mountPoint,
					accessPath: path,
					platform,
				});
			}
			if (reclaimRes.exitCode === WINDOWS_RECLAIM_IN_USE) {
				throw refusalForAttachedDisk({
					chain: options.chain,
					targetImagePath: options.targetImagePath,
					targetMountPoint: options.targetMountPoint,
					clashLocation: disk.location,
					reason: "another program still has its volume open",
					recordedMountPoint: owner.marker.mountPoint,
					platform,
				});
			}
			if (reclaimRes.exitCode === WINDOWS_RECLAIM_WRONG_DISK) {
				throw refusalForAttachedDisk({
					chain: options.chain,
					targetImagePath: options.targetImagePath,
					targetMountPoint: options.targetMountPoint,
					clashLocation: disk.location,
					reason: "no longer matched the expected disk identity",
					recordedMountPoint: owner.marker.mountPoint,
					platform,
				});
			}
			throw windowsCommandFailure(`detach leftover Windows image "${disk.location}"`, reclaimRes);
		} finally {
			await otherSlotLock.release();
			await otherWorktreeLock.release();
		}
	}
}

function stripTrailingSeparators(folder: string): string {
	return folder.replace(/(?<=[^:\\/])[\\/]+$/u, "");
}

function windowsFolderWithSlash(folder: string): string {
	const cleaned = stripTrailingSeparators(folder);
	return cleaned.endsWith("\\") ? cleaned : `${cleaned}\\`;
}

function sameFolderPath(a: string, b: string, windows: boolean): boolean {
	return samePath(stripTrailingSeparators(a), stripTrailingSeparators(b), windows);
}

/**
 * PowerShell that lists every non-volume access path (drive letters and folder mount points) on all partitions of the
 * attached VHDX at `$env:ATOMIC_IMAGE_PATH`.
 */
export function windowsReadImageAccessPathsScript(): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		WINDOWS_ADMINISTRATOR_GUARD,
		"$img = $env:ATOMIC_IMAGE_PATH",
		"if (-not $img) { throw 'Missing image path' }",
		"$diRecs = @(Get-DiskImage -ImagePath $img)",
		"if ($diRecs.Count -ne 1) { throw ('Expected one disk image record, got ' + $diRecs.Count + ' for: ' + $img) }",
		"$di = $diRecs[0]",
		"if ($null -eq $di -or -not ($di.Attached -is [bool]) -or -not $di.Attached) { throw ('Image is not attached: ' + $img) }",
		"$disk = $di | Get-Disk",
		"if (-not $disk -or $disk.NumberOfPartitions -le 0) { throw ('Could not resolve attached disk partitions for image: ' + $img) }",
		"$parts = @(Get-Partition -DiskNumber $disk.Number)",
		"if ($parts.Count -eq 0) { throw ('No partitions returned for image disk ' + $disk.Number) }",
		"foreach ($pt in $parts) { if ($pt.AccessPaths) { foreach ($ap in @($pt.AccessPaths | Where-Object { $_ -and $_ -notlike '\\\\?\\Volume{*' })) { Write-Output ('ACCESS' + [char]9 + $pt.PartitionNumber + [char]9 + [string]$ap) } } }",
		"Write-Output 'CHECKED'",
	].join("; ");
}

/**
 * PowerShell that prints `True` if `$env:ATOMIC_IMAGE_PATH` is currently attached as a disk image, and `False` ONLY
 * when `Get-DiskImage` returns a single record whose `Attached` property is strictly `[bool]` `false` (never inferring
 * detached from file absence or failing open on CIM errors).
 */
export function windowsIsImageAttachedScript(): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		WINDOWS_ADMINISTRATOR_GUARD,
		"$img = $env:ATOMIC_IMAGE_PATH",
		"if (-not $img) { throw 'Missing image path' }",
		"$diRecs = @(Get-DiskImage -ImagePath $img)",
		"if ($diRecs.Count -ne 1) { throw ('Expected one disk image record, got ' + $diRecs.Count + ' for: ' + $img) }",
		"$di = $diRecs[0]",
		"if ($null -eq $di -or -not ($di.Attached -is [bool])) { throw ('Could not determine boolean attach state for: ' + $img) }",
		"if ($di.Attached) { Write-Output 'True' } else { Write-Output 'False' }",
	].join("; ");
}

/**
 * PowerShell that removes one confirmed dangling Atomic mount path (`$env:ATOMIC_EXTRA_PATH`) from the attached VHDX at
 * `$env:ATOMIC_IMAGE_PATH` and confirms both `Get-Partition.AccessPaths` and `GetVolumeNameForVolumeMountPointW` no longer report it.
 */
export function windowsRemoveAndConfirmExtraAccessPathScript(): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		WINDOWS_ADMINISTRATOR_GUARD,
		"$img = $env:ATOMIC_IMAGE_PATH",
		"$extra = $env:ATOMIC_EXTRA_PATH",
		"if (-not $img -or -not $extra) { throw 'Missing image or extra path' }",
		`Add-Type -TypeDefinition ${powershellLiteral(WINDOWS_MOUNT_POINT_HELPER_SOURCE)}`,
		"$diRecs = @(Get-DiskImage -ImagePath $img)",
		"if ($diRecs.Count -ne 1) { throw ('Expected one disk image record, got ' + $diRecs.Count + ' for: ' + $img) }",
		"$di = $diRecs[0]",
		"if ($null -eq $di -or -not ($di.Attached -is [bool]) -or -not $di.Attached) { throw ('Image is not attached: ' + $img) }",
		"$disk = $di | Get-Disk",
		"$parts = @(Get-Partition -DiskNumber $disk.Number)",
		"$ourVols = @($parts | ForEach-Object { @($_.AccessPaths | Where-Object { $_ -and $_ -like '\\\\?\\Volume{*' }) })",
		"foreach ($pt in $parts) { if ($pt.AccessPaths) { foreach ($ap in @($pt.AccessPaths | Where-Object { $_ -and $_.TrimEnd('\\') -ieq $extra.TrimEnd('\\') })) { Remove-PartitionAccessPath -InputObject $pt -AccessPath $ap } } }",
		"$shown = [AtomicMountPoint]::VolumeAt($extra)",
		"if ($shown -and ($ourVols -icontains $shown)) { if (-not [AtomicMountPoint]::Remove($extra)) { throw ('Could not remove mount point: ' + $extra) } }",
		"$after = @(Get-Partition -DiskNumber $disk.Number | ForEach-Object { if ($_.AccessPaths) { @($_.AccessPaths | Where-Object { $_ -and $_.TrimEnd('\\') -ieq $extra.TrimEnd('\\') }) } })",
		"if ($after.Count -gt 0) { throw ('Extra access path still listed after removal: ' + $extra) }",
		"if ([AtomicMountPoint]::VolumeAt($extra)) { throw ('Extra mount point still shows a volume after removal: ' + $extra) }",
		"Write-Output 'REMOVED'",
	].join("; ");
}

/**
 * PowerShell that undoes ONLY the mount changes this attempt made (`delta.addedPath` / `delta.attachedNow`) reading
 * paths and receipt identifiers from environment data (`ATOMIC_IMAGE_PATH`, `ATOMIC_MOUNT_POINT`, `ATOMIC_DISK_GUID`,
 * `ATOMIC_PART_GUID`, `ATOMIC_VOL_PATH`) AFTER:
 * 1. Positive single-record boolean `Get-DiskImage` readback (never treating a missing pathname as confirmed detached);
 * 2. Verifying disk number, disk GUID, receipt partition GUID, and volume path — and verifying the target mount path
 *    belongs to that exact receipt partition;
 * 3. Acquiring non-forced exclusive volume locks across every volume on the disk when detaching;
 * 4. Re-verifying disk, partition, and volume identity AT THE MUTATION POINT while holding those locks, removing the
 *    target mount path ONLY from that verified receipt partition, and confirming positive `Attached -eq $false` readback.
 */
export function windowsDetachOnlyTargetPathScript(delta: WindowsMountAttemptDelta): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		WINDOWS_ADMINISTRATOR_GUARD,
		WINDOWS_DISK_VOLUME_SET_HELPERS,
		"$img = $env:ATOMIC_IMAGE_PATH",
		"$mp = $env:ATOMIC_MOUNT_POINT",
		"$wantDiskGuid = $env:ATOMIC_DISK_GUID",
		"$wantPartGuid = $env:ATOMIC_PART_GUID",
		"$wantVol = $env:ATOMIC_VOL_PATH",
		"if (-not $img -or -not $mp -or -not $wantDiskGuid -or -not $wantPartGuid -or -not $wantVol) { throw 'Missing rollback environment parameters' }",
		`$undoAttach = ${delta.attachedNow ? "$true" : "$false"}`,
		`$undoPath = ${delta.addedPath ? "$true" : "$false"}`,
		`$wantDiskNum = ${delta.diskNumber}`,
		`Add-Type -TypeDefinition ${powershellLiteral(WINDOWS_MOUNT_POINT_HELPER_SOURCE)}`,
		"$removedPath = 0; $detached = 0",
		"$diRecs = @(Get-DiskImage -ImagePath $img)",
		"if ($diRecs.Count -ne 1) { throw ('Expected one disk image record, got ' + $diRecs.Count + ' for: ' + $img) }",
		"$di = $diRecs[0]",
		"if ($null -eq $di -or -not ($di.Attached -is [bool])) { throw ('Could not determine boolean attach state for: ' + $img) }",
		"if (-not $di.Attached) { if ($undoPath) { $shownNow = [AtomicMountPoint]::VolumeAt($mp); if ($shownNow -and $shownNow.TrimEnd('\\') -ieq $wantVol.TrimEnd('\\')) { throw ('Target mount path still shows receipt volume while image reports detached: ' + $mp) }; $removedPath = 1 }; if ($undoAttach) { $detached = 1 }; Write-Output ('ROLLED_BACK' + [char]9 + $detached + [char]9 + $removedPath); exit 0 }",
		"$disk = $di | Get-Disk",
		"if (-not $disk -or $disk.Number -ne $wantDiskNum -or -not $disk.Guid -or $disk.Guid -ine $wantDiskGuid -or $disk.NumberOfPartitions -le 0) { throw ('Attached disk at ' + $img + ' no longer matches the mount receipt identity') }",
		"$parts = @(Get-Partition -DiskNumber $disk.Number)",
		"if ($parts.Count -eq 0) { throw ('No partitions returned for disk ' + $disk.Number) }",
		"$matchPart = @($parts | Where-Object { $_.Guid -and $_.Guid -ieq $wantPartGuid }) | Select-Object -First 1",
		"if (-not $matchPart) { throw ('Partition identity from mount receipt no longer matches disk ' + $disk.Number) }",
		"$volMatch = @(if ($matchPart.AccessPaths) { $matchPart.AccessPaths | Where-Object { $_ -and $_.TrimEnd('\\') -ieq $wantVol.TrimEnd('\\') } })",
		"if ($volMatch.Count -eq 0) { throw ('Volume identity from mount receipt no longer matches disk ' + $disk.Number) }",
		"if ($undoPath) { $onPart = @(if ($matchPart.AccessPaths) { $matchPart.AccessPaths | Where-Object { $_ -and $_.TrimEnd('\\') -ieq $mp.TrimEnd('\\') } }); $shown = [AtomicMountPoint]::VolumeAt($mp); if ($onPart.Count -eq 0 -and $shown -and $shown.TrimEnd('\\') -ine $wantVol.TrimEnd('\\')) { throw ('Target mount path no longer belongs to the receipt partition: ' + $mp) } }",
		"$locks = @(); $lockedPartSig = @(); $volPaths = @()",
		`if ($undoAttach) { $lockedPartSig = @(AtomicPartitionSignature $parts); $volPaths = @(AtomicResolveDiskVolumes $parts $disk.Number); Add-Type -TypeDefinition ${powershellLiteral(WINDOWS_VOLUME_HELPER_SOURCE)}; foreach ($volume in $volPaths) { $lock = [AtomicWorktreeVolume]::LockOnly($volume); if (-not $lock) { foreach ($l in $locks) { $l.Dispose() }; throw ('Volume is in use; refusing to detach during rollback: ' + $img) }; $locks += $lock } }`,
		"try { $di2Recs = @(Get-DiskImage -ImagePath $img); if ($di2Recs.Count -ne 1 -or $null -eq $di2Recs[0] -or -not ($di2Recs[0].Attached -is [bool]) -or -not $di2Recs[0].Attached) { throw ('Attachment state changed before rollback mutation: ' + $img) }; $disk2 = $di2Recs[0] | Get-Disk; if (-not $disk2 -or $disk2.Number -ne $wantDiskNum -or -not $disk2.Guid -or $disk2.Guid -ine $wantDiskGuid -or $disk2.NumberOfPartitions -le 0) { throw ('Disk identity changed before rollback mutation: ' + $img) }; $parts2 = @(Get-Partition -DiskNumber $disk2.Number); if ($parts2.Count -eq 0) { throw ('No partitions returned for disk ' + $disk2.Number) }; if ($undoAttach) { $partSig2 = @(AtomicPartitionSignature $parts2); if (-not (AtomicSetsEqual $lockedPartSig $partSig2)) { throw ('Partition membership changed under lock before rollback mutation: ' + $img) }; $volPaths2 = @(AtomicResolveDiskVolumes $parts2 $disk2.Number); if (-not (AtomicSetsEqual $volPaths $volPaths2)) { throw ('Volume set changed under lock before rollback mutation: ' + $img) } }; $part2 = @($parts2 | Where-Object { $_.Guid -and $_.Guid -ieq $wantPartGuid }) | Select-Object -First 1; if (-not $part2) { throw ('Receipt partition disappeared before rollback mutation: ' + $img) }; $vol2 = @(if ($part2.AccessPaths) { $part2.AccessPaths | Where-Object { $_ -and $_.TrimEnd('\\') -ieq $wantVol.TrimEnd('\\') } }); if ($vol2.Count -eq 0) { throw ('Volume identity changed before rollback mutation: ' + $img) }; if ($undoPath) { $onPart2 = @(if ($part2.AccessPaths) { $part2.AccessPaths | Where-Object { $_ -and $_.TrimEnd('\\') -ieq $mp.TrimEnd('\\') } }); $shown2 = [AtomicMountPoint]::VolumeAt($mp); if ($onPart2.Count -eq 0 -and $shown2 -and $shown2.TrimEnd('\\') -ine $wantVol.TrimEnd('\\')) { throw ('Target mount path no longer belongs to the receipt partition under lock: ' + $mp) } }; if ($undoAttach) { foreach ($l in $locks) { [AtomicWorktreeVolume]::DismountLocked($l) } }; if ($undoPath) { if ($part2.AccessPaths) { foreach ($ap in @($part2.AccessPaths | Where-Object { $_ -and $_.TrimEnd('\\') -ieq $mp.TrimEnd('\\') })) { Remove-PartitionAccessPath -InputObject $part2 -AccessPath $ap } }; $afterPart = Get-Partition -DiskNumber $disk2.Number -PartitionNumber $part2.PartitionNumber; $left = @(if ($afterPart.AccessPaths) { $afterPart.AccessPaths | Where-Object { $_ -and $_.TrimEnd('\\') -ieq $mp.TrimEnd('\\') } }); if ($left.Count -gt 0) { throw ('Target mount path still listed on receipt partition after rollback removal: ' + $mp) }; $shownAfter = [AtomicMountPoint]::VolumeAt($mp); if ($shownAfter -and $shownAfter.TrimEnd('\\') -ieq $wantVol.TrimEnd('\\')) { throw ('Target mount path still shows receipt volume after rollback removal: ' + $mp) }; $removedPath = 1 }; if ($undoAttach) { Dismount-DiskImage -ImagePath $img | Out-Null } } finally { foreach ($l in $locks) { $l.Dispose() } }",
		"if ($undoAttach) { $afterRecs = @(Get-DiskImage -ImagePath $img); if ($afterRecs.Count -ne 1 -or $null -eq $afterRecs[0] -or -not ($afterRecs[0].Attached -is [bool]) -or $afterRecs[0].Attached) { throw ('Target image is still attached after Dismount-DiskImage: ' + $img) }; $detached = 1 }",
		"Write-Output ('ROLLED_BACK' + [char]9 + $detached + [char]9 + $removedPath)",
	].join("; ");
}

export interface WindowsMountRollbackOutcome {
	readonly ok: boolean;
	readonly detached: boolean;
	readonly removedPath: boolean;
	readonly detail?: string;
}

export function formatWindowsMountRollbackClause(options: {
	readonly targetImagePath: string;
	readonly targetMountPoint: string;
	readonly mountDelta?: WindowsMountAttemptDelta;
	readonly rollback: WindowsMountRollbackOutcome;
	readonly badPath?: string;
}): string {
	const { targetImagePath, targetMountPoint, mountDelta, rollback, badPath } = options;
	const quotedImage = quoteShellWord(targetImagePath, "win32");
	const recoveryHint = `Inspect attachment state with \`Get-DiskImage -ImagePath ${quotedImage}\` in an administrator PowerShell and confirm ownership before detaching anything.`;
	const badClause = badPath ? `; "${badPath}" was not changed` : "";
	if (mountDelta === undefined) {
		return `Atomic had no verified mount receipt for this attempt, so it left "${targetImagePath}" unchanged${badClause}. ${recoveryHint}`;
	}
	if (!mountDelta.attachedNow && !mountDelta.addedPath) {
		return `Atomic left the previously attached image "${targetImagePath}" and its mount paths unchanged${badClause}.`;
	}
	// What Windows reported once the rollback ended, not what Atomic did: the rollback finds an image already detached
	// (and so a folder that no longer shows its volume) as it finds one it detaches or a path it removes.
	if (!mountDelta.attachedNow && rollback.ok) {
		return `Windows reports that "${targetMountPoint}" no longer shows the volume of "${targetImagePath}" after the rollback, and Atomic didn't detach that image, which this attempt didn't attach${badClause}.`;
	}
	if (mountDelta.attachedNow && rollback.ok && rollback.detached) {
		return badPath
			? `Windows reports "${targetImagePath}" detached after the rollback; "${badPath}" was not changed.`
			: `Windows reports "${targetImagePath}" detached after the rollback.`;
	}
	return `Atomic could not confirm rollback of "${targetImagePath}" (${rollback.detail ?? "state unknown"})${badClause}. ${recoveryHint}`;
}

/**
 * Rolls back ONLY the mount mutations authorized by `mountDelta` after rechecking the observed disk/partition/volume
 * identity and holding non-forced exclusive volume locks before detaching. Never inherits a cancelled caller signal.
 */
export async function rollbackWindowsMountReceipt(options: {
	readonly targetImagePath: string;
	readonly targetMountPoint: string;
	readonly mountDelta?: WindowsMountAttemptDelta;
}): Promise<WindowsMountRollbackOutcome> {
	const { targetImagePath, targetMountPoint, mountDelta } = options;
	if (mountDelta === undefined || (!mountDelta.attachedNow && !mountDelta.addedPath)) {
		return { ok: mountDelta !== undefined, detached: false, removedPath: false };
	}
	if (
		!Number.isSafeInteger(mountDelta.diskNumber) ||
		mountDelta.diskNumber < 0 ||
		!mountDelta.diskGuid ||
		!mountDelta.partitionGuid ||
		!mountDelta.volumePath.startsWith("\\\\?\\Volume{")
	) {
		return {
			ok: false,
			detached: false,
			removedPath: false,
			detail: "mount receipt is missing observed attachment identity",
		};
	}
	// Never let this process's own CWD inside the mount folder block rollback dismount.
	try {
		const cur = resolve(process.cwd());
		const mp = resolve(targetMountPoint);
		const sameOrInside =
			cur.toLowerCase() === mp.toLowerCase() || cur.toLowerCase().startsWith(`${mp.toLowerCase()}\\`);
		if (sameOrInside) process.chdir(dirname(mp));
	} catch {
		// Best effort: rollback script reports if the volume is still busy.
	}
	try {
		const res = await runCommandAsync(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-Command",
				`${windowsDetachOnlyTargetPathScript(mountDelta)}; exit 0`,
			],
			{
				env: {
					...createChildProcessEnvironment(),
					ATOMIC_IMAGE_PATH: targetImagePath,
					ATOMIC_MOUNT_POINT: windowsFolderWithSlash(targetMountPoint),
					ATOMIC_DISK_GUID: mountDelta.diskGuid,
					ATOMIC_PART_GUID: mountDelta.partitionGuid,
					ATOMIC_VOL_PATH: mountDelta.volumePath,
				},
			},
		);
		const line = lastOutputLine(res.stdout);
		if (res.exitCode === 0 && line.startsWith("ROLLED_BACK\t")) {
			const [, detachedFlag, removedFlag] = line.split("\t");
			const detached = detachedFlag === "1";
			const removedPath = removedFlag === "1";
			if ((!mountDelta.attachedNow || detached) && (!mountDelta.addedPath || removedPath)) {
				return { ok: true, detached, removedPath };
			}
		}
		const detail = res.stderr.trim() || res.stdout.trim() || `PowerShell exited ${res.exitCode}`;
		return { ok: false, detached: false, removedPath: false, detail };
	} catch (rollbackErr) {
		return {
			ok: false,
			detached: false,
			removedPath: false,
			detail: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
		};
	}
}

export function parseImageAccessPaths(stdout: string): readonly string[] {
	const out: string[] = [];
	for (const rawLine of stdout.split(/\r?\n/u)) {
		const line = rawLine.trimEnd();
		if (!line.startsWith("ACCESS\t")) continue;
		const [, , ...rest] = line.split("\t");
		const accessPath = rest.join("\t").trim();
		if (accessPath.length > 0 && !out.includes(accessPath)) out.push(accessPath);
	}
	return out;
}

/**
 * After attaching a Windows VHDX at `targetMountPoint` and before reporting `restore` or `init` done, reads all
 * non-volume access paths Windows bound to that volume (Windows Mount Manager can re-apply a dangling mount point
 * from another detached worktree of the same chain because both carry the same disk identity):
 * - Every extra path is classified before any path is removed.
 * - If every extra path is an Atomic worktree folder whose `chain.json` names `chain` and whose own image isn't
 *   attached (and whose worktree lock is free), each extra path is removed and confirmed gone.
 * - If ANY extra path is anything else (unknown folder, drive letter, another chain, attached image, or busy lock),
 *   Atomic leaves the unknown path alone, refuses with `mount-mismatch` naming it, and only attempts to undo an
 *   attachment or mount path it can prove this attempt created (via `mountDelta`).
 */
export async function verifyAndCleanWindowsAttachedAccessPaths(options: {
	readonly imageDir: string;
	readonly chain: string;
	readonly targetImagePath: string;
	readonly targetMountPoint: string;
	readonly signal?: AbortSignal;
	readonly platform?: NodeJS.Platform;
	/** Per-call mount receipt from the controller; an absent receipt authorizes zero rollback mutations. */
	readonly mountDelta?: WindowsMountAttemptDelta;
	/** Optional callback invoked with the exact rollback outcome if post-mount verification fails. */
	readonly onRollbackOutcome?: (outcome: WindowsMountRollbackOutcome) => void;
}): Promise<void> {
	const platform = options.platform ?? process.platform;
	if (platform !== "win32") return;
	const windows = platform === "win32";
	const runPsRaw = (script: string, extraEnv?: Readonly<Record<string, string>>) =>
		runCommandAsync(
			"powershell.exe",
			["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `${script}; exit 0`],
			{
				...(extraEnv !== undefined ? { env: { ...createChildProcessEnvironment(), ...extraEnv } } : {}),
				signal: options.signal,
			},
		);

	let rolledBackMount = false;
	const rollbackMountAndConfirm = async (): Promise<WindowsMountRollbackOutcome> => {
		rolledBackMount = true;
		const outcome = await rollbackWindowsMountReceipt({
			targetImagePath: options.targetImagePath,
			targetMountPoint: options.targetMountPoint,
			mountDelta: options.mountDelta,
		});
		options.onRollbackOutcome?.(outcome);
		return outcome;
	};

	const formatRollbackClause = (rollback: WindowsMountRollbackOutcome, badPath?: string): string =>
		formatWindowsMountRollbackClause({
			targetImagePath: options.targetImagePath,
			targetMountPoint: options.targetMountPoint,
			mountDelta: options.mountDelta,
			rollback,
			badPath,
		});

	const withRollbackContext = (error: unknown, rollback: WindowsMountRollbackOutcome): Error => {
		const clause = formatRollbackClause(rollback);
		if (isSnapshotError(error)) {
			return new SnapshotError({
				code: error.code,
				...(error.conflict !== undefined ? { conflict: error.conflict } : {}),
				...(error.headGeneration !== undefined ? { headGeneration: error.headGeneration } : {}),
				...(error.expectedGeneration !== undefined ? { expectedGeneration: error.expectedGeneration } : {}),
				...(error.headUpdatedAt !== undefined ? { headUpdatedAt: error.headUpdatedAt } : {}),
				...(error.helperCode !== undefined ? { helperCode: error.helperCode } : {}),
				message: `${error.message} ${clause}`,
				retryable: error.retryable,
				cause: error,
			});
		}
		const base = error instanceof Error ? error.message : String(error);
		return new SnapshotError({
			code: "io",
			message: `Failed to verify Windows mount paths for "${options.targetImagePath}": ${base}. ${clause}`,
			retryable: false,
			cause: error,
		});
	};

	const detachAndRefuse = async (badPath: string, reason: string): Promise<never> => {
		const rollback = await rollbackMountAndConfirm();
		const rollbackClause = formatRollbackClause(rollback, badPath);
		throw new SnapshotError({
			code: "mount-mismatch",
			message:
				`Can't keep worktree "${options.targetMountPoint}" mounted for chain "${options.chain}": Windows also mounted its volume at "${badPath}" (${reason}). ` +
				`${rollbackClause} ` +
				`Remove the extra mount point at "${badPath}" or fork into a new chain with \`atomic snapshots fork\`.`,
			retryable: false,
		});
	};

	const acquiredLocks: Awaited<ReturnType<typeof lockWorktree>>[] = [];
	const releaseAllLocks = async (): Promise<void> => {
		while (acquiredLocks.length > 0) {
			await acquiredLocks.pop()!.release();
		}
	};

	try {
		const readRes = await runPsRaw(windowsReadImageAccessPathsScript(), {
			ATOMIC_IMAGE_PATH: options.targetImagePath,
		});
		if (readRes.exitCode !== 0 || lastOutputLine(readRes.stdout) !== "CHECKED") {
			const rollback = await rollbackMountAndConfirm();
			throw withRollbackContext(
				windowsCommandFailure(`read Windows mount paths for "${options.targetImagePath}"`, readRes),
				rollback,
			);
		}
		const extraPaths = parseImageAccessPaths(readRes.stdout).filter(
			(ap) => !sameFolderPath(ap, options.targetMountPoint, windows),
		);
		if (extraPaths.length === 0) return;

		const canonImageDir = await canonicalWorktreePath(options.imageDir).catch(() => resolve(options.imageDir));
		const canonTargetImage = await canonicalWorktreePath(options.targetImagePath).catch(() =>
			resolve(options.targetImagePath),
		);

		const verifyOwnedExtraPath = async (
			extraPath: string,
		): Promise<
			| { readonly ok: true; readonly stateDir: string; readonly marker: WorktreeChainMarker }
			| { readonly ok: false; readonly reason: string }
		> => {
			const folder = stripTrailingSeparators(extraPath);
			if (/^[A-Za-z]:$/u.test(folder)) {
				return { ok: false, reason: "it is a drive letter, not an Atomic worktree folder" };
			}
			const { worktreeId, stateDir } = await resolveWorktreeStateDir(options.imageDir, folder);
			if (!WORKTREE_ID_PATTERN.test(worktreeId)) {
				return { ok: false, reason: "it does not resolve to an Atomic worktree state folder" };
			}
			const canonStateDir = await canonicalWorktreePath(stateDir).catch(() => resolve(stateDir));
			if (!samePath(dirname(canonStateDir), canonImageDir, windows)) {
				return { ok: false, reason: "its state folder is outside snapshots.imageDir" };
			}
			const dirStat = await lstat(canonStateDir).catch(() => undefined);
			if (!dirStat?.isDirectory() || dirStat.isSymbolicLink()) {
				return { ok: false, reason: "it is not recorded as an Atomic worktree for this chain" };
			}
			const marker = await readChainMarker(canonStateDir).catch(() => undefined);
			if (
				marker === undefined ||
				marker.chain !== options.chain ||
				marker.worktreeId !== worktreeId ||
				typeof marker.mountPoint !== "string" ||
				!sameFolderPath(marker.mountPoint, folder, windows)
			) {
				return { ok: false, reason: "it is not recorded as an Atomic worktree for this chain" };
			}
			const canonMarkerImage = await canonicalWorktreePath(marker.imagePath).catch(() => resolve(marker.imagePath));
			if (!samePath(dirname(canonMarkerImage), canonStateDir, windows)) {
				return { ok: false, reason: `its recorded image "${marker.imagePath}" is outside its state folder` };
			}
			if (samePath(canonMarkerImage, canonTargetImage, windows)) {
				return { ok: false, reason: "it names the same image file as the target" };
			}
			if (!(await hasNoPendingRestore(canonStateDir))) {
				return { ok: false, reason: "that worktree has an unfinished or unreadable restore marker" };
			}
			const attachedRes = await runPsRaw(windowsIsImageAttachedScript(), {
				ATOMIC_IMAGE_PATH: marker.imagePath,
			});
			if (attachedRes.exitCode !== 0 || attachedRes.stdout.trim() !== "False") {
				return {
					ok: false,
					reason: `its own worktree image "${marker.imagePath}" is still attached or unreadable`,
				};
			}
			return { ok: true, stateDir: canonStateDir, marker };
		};

		const confirmedOwned: {
			readonly extraPath: string;
			readonly stateDir: string;
			readonly marker: WorktreeChainMarker;
		}[] = [];

		// Classify every extra path BEFORE locking or removing any path, so an unknown extra path never triggers partial removals.
		for (const extraPath of extraPaths) {
			const check = await verifyOwnedExtraPath(extraPath);
			if (!check.ok) return await detachAndRefuse(extraPath, check.reason);
			confirmedOwned.push({ extraPath, stateDir: check.stateDir, marker: check.marker });
		}

		// Acquire ALL worktree locks (sorted by stateDir to avoid lock-order deadlocks) before removing any path,
		// then re-verify every entry under the held locks so a concurrent command cannot race between check and removal.
		const sortedEntries = [...confirmedOwned].sort((a, b) => a.stateDir.localeCompare(b.stateDir));
		for (const entry of sortedEntries) {
			try {
				acquiredLocks.push(await lockWorktree(entry.marker.mountPoint, entry.stateDir, "restore"));
			} catch (lockErr) {
				await releaseAllLocks();
				if (isSnapshotError(lockErr) && lockErr.code === "busy") {
					return await detachAndRefuse(
						entry.extraPath,
						`another Atomic command holds the lock for "${entry.marker.mountPoint}"`,
					);
				}
				const rollback = await rollbackMountAndConfirm();
				throw withRollbackContext(lockErr, rollback);
			}
		}

		for (const entry of sortedEntries) {
			const recheck = await verifyOwnedExtraPath(entry.extraPath);
			if (!recheck.ok) {
				await releaseAllLocks();
				return await detachAndRefuse(entry.extraPath, recheck.reason);
			}
		}

		for (const entry of sortedEntries) {
			const rmRes = await runPsRaw(windowsRemoveAndConfirmExtraAccessPathScript(), {
				ATOMIC_IMAGE_PATH: options.targetImagePath,
				ATOMIC_EXTRA_PATH: windowsFolderWithSlash(entry.extraPath),
			});
			const outcome = lastOutputLine(rmRes.stdout);
			if (rmRes.exitCode !== 0 || outcome !== "REMOVED") {
				await releaseAllLocks();
				return await detachAndRefuse(
					entry.extraPath,
					`removing the stale mount point failed (${rmRes.stderr.trim() || rmRes.stdout.trim() || `exit ${rmRes.exitCode}`})`,
				);
			}
		}
	} catch (error) {
		await releaseAllLocks();
		if (!rolledBackMount) {
			const rollback = await rollbackMountAndConfirm();
			throw withRollbackContext(error, rollback);
		}
		throw error;
	} finally {
		await releaseAllLocks();
	}
}
