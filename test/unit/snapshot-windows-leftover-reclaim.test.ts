import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { resolveSnapshotStorageConfig } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { windowsPowerShell } from "../../packages/coding-agent/src/core/snapshots/host-tools.js";
import {
	runCommandAsync as actualRunCommandAsync,
	type CommandResult,
	imageExtensionForFormat,
	ReadOnlyCheckLeftAttached,
	readBackingFileStamp,
	remountAfterFailedRelease,
	type WindowsMountAttemptDelta,
	windowsMountImageScript,
	withQuiescedImage,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	hostForkSnapshot,
	initSnapshotWorktree,
	prepareSnapshotBase,
	restoreSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	readChainMarker,
	readRestoreMarker,
	resolveWorktreeStateDir,
	writeChainMarker,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { ensurePrivateStateFolder } from "../../packages/coding-agent/src/core/snapshots/private-state.js";
import { recoveryForceCommand } from "../../packages/coding-agent/src/core/snapshots/restore.js";
import { lockWorktree } from "../../packages/coding-agent/src/core/snapshots/restore-slot.js";
import {
	isSnapshotError,
	SnapshotError,
	type SnapshotMountContext,
	type SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/types.js";
import {
	chainExpectedWindowsIdentity,
	parseAttachedChainImages,
	parseImageAccessPaths,
	reclaimOrRefuseWindowsAttachedChainImage,
	verifyAndCleanWindowsAttachedAccessPaths,
	windowsDetachOnlyTargetPathScript,
	windowsFindAttachedChainImagesScript,
	windowsIsImageAttachedScript,
	windowsReadImageAccessPathsScript,
	windowsReclaimDetachedLeftoverScript,
	windowsRemoveAndConfirmExtraAccessPathScript,
} from "../../packages/coding-agent/src/core/snapshots/windows-leftover-reclaim.js";
import { mountFolderOlderThanRestore, sha256OfFile } from "../helpers/snapshot-image-fixtures.js";
import { pwshExecutable } from "../helpers/windows-storage-stand-in.js";

const SAMPLE_RECEIPT: WindowsMountAttemptDelta = {
	attachedNow: true,
	addedPath: true,
	diskNumber: 3,
	diskGuid: "{D3}",
	partitionGuid: "{P3}",
	volumePath: "\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\",
};

const INHERITED_RECEIPT: WindowsMountAttemptDelta = {
	attachedNow: false,
	addedPath: false,
	diskNumber: 3,
	diskGuid: "{D3}",
	partitionGuid: "{P3}",
	volumePath: "\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\",
};

const psMock = vi.hoisted(() => ({
	handler: undefined as
		| ((
				script: string,
				options?: { readonly signal?: AbortSignal; readonly env?: NodeJS.ProcessEnv },
		  ) => Promise<CommandResult> | CommandResult)
		| undefined,
	scripts: [] as string[],
	/** When set, routes restore.ts through the built-in Windows VHDX path (mount + receipt + audit + rollback). */
	win32Restore: undefined as
		| {
				mountStdout: (ctx: SnapshotMountContext) => string;
				unmountCalls: number;
				onMounted?: (ctx: SnapshotMountContext) => void;
				readOnlyAttachError?: (imagePath: string, folder: string) => Error;
				/** Set once the restore mounted the image. */
				mounted?: boolean;
				/** What the read-only check before the mount shows: the files of the image the restore placed. */
				placedImageFiles?: string;
		  }
		| undefined,
	win32Receipts: new WeakMap<SnapshotMountContext, WindowsMountAttemptDelta>(),
	win32Controllers: new WeakSet<SnapshotMountController>(),
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/image-platform.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/image-platform.js")>();
	return {
		...actual,
		isBuiltInWindowsController: (controller: SnapshotMountController) =>
			psMock.win32Controllers.has(controller) || actual.isBuiltInWindowsController(controller),
		platformImageFormat: (...args: Parameters<typeof actual.platformImageFormat>) =>
			psMock.win32Restore !== undefined ? "vhdx-ntfs" : actual.platformImageFormat(...args),
		attachesReadOnly: (format: Parameters<typeof actual.attachesReadOnly>[0]) =>
			psMock.win32Restore?.readOnlyAttachError !== undefined || psMock.win32Restore?.placedImageFiles !== undefined
				? true
				: actual.attachesReadOnly(format),
		reclaimStaleReadOnlyChecks: (async (...args: Parameters<typeof actual.reclaimStaleReadOnlyChecks>) =>
			psMock.win32Restore?.readOnlyAttachError !== undefined || psMock.win32Restore?.placedImageFiles !== undefined
				? undefined
				: await actual.reclaimStaleReadOnlyChecks(...args)) as typeof actual.reclaimStaleReadOnlyChecks,
		attachImageReadOnly: (async (
			imagePath: string,
			format: Parameters<typeof actual.attachImageReadOnly>[1],
			folder: string,
			signal?: AbortSignal,
			expectedFile?: Parameters<typeof actual.attachImageReadOnly>[4],
			windowsSession?: Parameters<typeof actual.attachImageReadOnly>[5],
		) => {
			const sim = psMock.win32Restore;
			if (sim !== undefined) {
				// The stand-in images hold no file system, and a read-only check never reaches Windows (where it would find
				// none and refuse). Before the mount it shows the placed image's files where a case names them, which the
				// restore records; after the mount it throws `readOnlyAttachError` if set, or else shows `placedImageFiles`
				// when provided so rollback verifies real file content instead of timestamps.
				if (sim.mounted !== true && sim.placedImageFiles !== undefined) {
					return { root: sim.placedImageFiles, detach: async () => {} };
				}
				if (sim.readOnlyAttachError !== undefined) {
					throw sim.readOnlyAttachError(imagePath, folder);
				}
				if (sim.placedImageFiles !== undefined) {
					return { root: sim.placedImageFiles, detach: async () => {} };
				}
				throw new Error("the stand-in image holds no file system");
			}
			return await actual.attachImageReadOnly(imagePath, format, folder, signal, expectedFile, windowsSession);
		}) as typeof actual.attachImageReadOnly,
		assignWorktreeImageIdentity: (async (...args: Parameters<typeof actual.assignWorktreeImageIdentity>) =>
			psMock.win32Restore !== undefined
				? undefined
				: actual.assignWorktreeImageIdentity(...args)) as typeof actual.assignWorktreeImageIdentity,
		checkWindowsImageAttachmentState: (async (
			imagePath: string,
			signal?: AbortSignal,
			platform?: NodeJS.Platform,
		) => {
			if (psMock.handler !== undefined) {
				const res = await psMock.handler(actual.windowsImageAttachmentStateScript(), { signal });
				if (res.exitCode !== 0) return "unknown";
				const line = res.stdout.trim().split(/\r?\n/u).at(-1)?.trim() ?? "";
				if (line === "DETACHED") return "detached";
				if (line === "ATTACHED") return "attached";
				return "unknown";
			}
			return await actual.checkWindowsImageAttachmentState(imagePath, signal, platform);
		}) as typeof actual.checkWindowsImageAttachmentState,
		getWindowsMountReceipt: (ctx: SnapshotMountContext) =>
			psMock.win32Restore !== undefined ? psMock.win32Receipts.get(ctx) : actual.getWindowsMountReceipt(ctx),
		resolveMountController: (opts: Parameters<typeof actual.resolveMountController>[0]) => {
			if (psMock.win32Restore !== undefined && opts.mountController === undefined && !opts.mountHelper) {
				const sim = psMock.win32Restore;
				const controller: SnapshotMountController = {
					async prepareMountPoint(mountPoint: string) {
						mkdirSync(mountPoint, { recursive: true });
					},
					async mount(mountContext: SnapshotMountContext) {
						mkdirSync(mountContext.mountPoint, { recursive: true });
						// Only count unmount calls AFTER mount runs (restore calls pre-install unmount before mount).
						sim.unmountCalls = 0;
						sim.mounted = true;
						const stdout = sim.mountStdout(mountContext);
						const delta = actual.parseWindowsMountAttemptDelta(stdout);
						if (delta === undefined) {
							throw new SnapshotError({
								code: "io",
								message: `Mounting VHDX "${mountContext.imagePath}" at "${mountContext.mountPoint}" succeeded without reporting its mount receipt; refusing to proceed with unknown attachment ownership.`,
								retryable: false,
							});
						}
						psMock.win32Receipts.set(mountContext, delta);
						sim.onMounted?.(mountContext);
					},
					async unmount() {
						sim.unmountCalls += 1;
					},
					async isMounted() {
						return false;
					},
				};
				psMock.win32Controllers.add(controller);
				return controller;
			}
			return actual.resolveMountController(opts);
		},
		runCommandAsync: (async (command: string, args: readonly string[], options?: unknown) => {
			if (psMock.handler !== undefined && command.toLowerCase().endsWith("powershell.exe")) {
				const cmdIdx = args.indexOf("-Command");
				const script = cmdIdx >= 0 ? (args[cmdIdx + 1] ?? "") : "";
				psMock.scripts.push(script);
				return await psMock.handler(
					script,
					options as { readonly signal?: AbortSignal; readonly env?: NodeJS.ProcessEnv } | undefined,
				);
			}
			return await actual.runCommandAsync(command, args, options as Parameters<typeof actual.runCommandAsync>[2]);
		}) as typeof actual.runCommandAsync,
	};
});

const elevatedWindows = process.platform === "win32" && spawnSync("net", ["session"], { stdio: "ignore" }).status === 0;
const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	psMock.handler = undefined;
	psMock.scripts.length = 0;
	psMock.win32Restore = undefined;
	while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function makeRecordedWorktree(
	root: string,
	chain: string,
	folderName: string,
	options: { readonly omitImageStamp?: boolean } = {},
) {
	const imageDir = join(root, "images");
	await ensurePrivateStateFolder(imageDir);
	const mountPoint = join(root, folderName);
	const { worktreeId, stateDir } = await resolveWorktreeStateDir(imageDir, mountPoint);
	await ensurePrivateStateFolder(stateDir);
	const imagePath = join(stateDir, "worktree.vhdx");
	writeFileSync(imagePath, Buffer.alloc(4096, 1));
	const imageStamp = options.omitImageStamp ? undefined : await readBackingFileStamp(imagePath);
	await writeChainMarker(stateDir, {
		version: 2,
		worktreeId,
		chain,
		generation: 1,
		snapshotId: "snap-1",
		manifestSha256: "a".repeat(64),
		baseId: "base-1",
		baseRawSha256: "b".repeat(64),
		imagePath,
		mountPoint,
		imageFormat: "vhdx-ntfs",
		imageBytes: 4096,
		...(imageStamp ? { imageStamp } : {}),
		engine: "content",
		lastRawBdiffSha256: "c".repeat(64),
		updatedAt: new Date().toISOString(),
	});
	return { imageDir, mountPoint, worktreeId, stateDir, imagePath };
}

describe("Windows leftover attached chain-image reclaim", () => {
	test("parses attached disks and non-volume access paths and scripts spawn no external executables", () => {
		const parsed = parseAttachedChainImages(
			[
				"DISK\t4\tF:\\images\\wt-1\\worktree.vhdx",
				"DISK_GUID\t4\t{D4}",
				"ACCESS\t4\tC:\\work\\wt1\\",
				"DISK\t2\tF:\\images\\wt-2\\worktree.vhdx",
				"ACCESS\t4\tC:\\work\\wt1\\",
			].join("\r\n"),
		);
		assert.deepEqual(parsed, [
			{ diskNumber: 2, location: "F:\\images\\wt-2\\worktree.vhdx", accessPaths: [] },
			{
				diskNumber: 4,
				diskGuid: "{D4}",
				location: "F:\\images\\wt-1\\worktree.vhdx",
				accessPaths: ["C:\\work\\wt1\\"],
			},
		]);

		const id = chainExpectedWindowsIdentity("chain-alpha");
		const findScript = windowsFindAttachedChainImagesScript(id);
		const reclaimScript = windowsReclaimDetachedLeftoverScript("F:\\images\\wt-1\\worktree.vhdx", id, {
			diskNumber: 4,
			diskGuid: `{${id.diskGuid}}`,
		});
		for (const script of [findScript, reclaimScript]) {
			assert.ok(script.includes("NOTADMIN"));
			assert.ok(script.includes(`{${id.diskGuid}}`));
			assert.ok(!/\.exe\b/iu.test(script), "PowerShell scripts invoke cmdlets/P/Invoke only, never bare .exe names");
			assert.ok(
				!/SilentlyContinue/iu.test(script),
				"Storage/CIM queries must never suppress errors into empty lists or false negatives",
			);
		}
		assert.ok(reclaimScript.includes("$env:ATOMIC_IMAGE_PATH"), "reclaim passes image path via env data");
		assert.ok(reclaimScript.includes("$env:ATOMIC_DISK_GUID"), "reclaim passes observed disk GUID via env data");
		assert.ok(!reclaimScript.includes("wt-1"), "image path is never interpolated into PowerShell source");
		assert.ok(!reclaimScript.includes("Test-Path"), "reclaim never treats missing pathname as confirmed detached");
		assert.ok(reclaimScript.includes("$diRecs.Count -ne 1"), "reclaim requires single Get-DiskImage record");
		assert.ok(reclaimScript.includes("$di.Attached -is [bool]"), "reclaim requires strict boolean attach state");
		assert.ok(reclaimScript.includes("$disk.Number -ne 4"));
		assert.ok(reclaimScript.includes("$disk.Guid -ine $wantObservedGuid"));
		assert.ok(reclaimScript.includes("HAS_PATH"));
		assert.ok(
			reclaimScript.includes("[AtomicWorktreeVolume]::LockOnly("),
			"reclaim acquires locks without dismounting first",
		);
		assert.ok(
			reclaimScript.includes("AtomicSetsEqual $volPaths $volPaths2"),
			"reclaim verifies locked volume set equals current volume set under held locks",
		);
		assert.ok(
			reclaimScript.includes("AtomicSetsEqual $lockedPartSig $partSig2"),
			"reclaim verifies partition membership under held locks",
		);
		assert.ok(
			reclaimScript.indexOf("AtomicSetsEqual $volPaths $volPaths2") <
				reclaimScript.indexOf("[AtomicWorktreeVolume]::DismountLocked("),
			"reclaim compares volume sets under held locks before issuing FSCTL_DISMOUNT_VOLUME",
		);
		assert.ok(
			reclaimScript.indexOf("$paths2.Count -gt 0") <
				reclaimScript.indexOf("[AtomicWorktreeVolume]::DismountLocked("),
			"reclaim verifies identity and zero access paths under held locks before issuing FSCTL_DISMOUNT_VOLUME",
		);
		assert.ok(
			!reclaimScript.includes("[AtomicWorktreeVolume]::LockAndDismount("),
			"reclaim never dismounts before under-lock checks",
		);
		assert.ok(reclaimScript.includes("AtomicResolveDiskVolumes"));
		assert.ok(reclaimScript.includes("Dismount-DiskImage"));
		assert.ok(reclaimScript.includes("$afterRecs[0].Attached -is [bool]"));
		assert.ok(reclaimScript.includes("RECLAIMED"));
	});

	test("reclaims a recorded leftover with no access path while holding the other worktree's lock", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-reclaim-ok-"));
		tempDirs.push(root);
		const w = await makeRecordedWorktree(root, "chain-reclaim", "wt1");
		const w2 = join(root, "wt2");
		const { stateDir: w2State } = await resolveWorktreeStateDir(w.imageDir, w2);
		const w2Image = join(w2State, "worktree.vhdx");

		let lockHeldDuringReclaim = false;
		psMock.handler = async (script) => {
			if (script.includes("Dismount-DiskImage")) {
				// Confirm W's advisory lock is actively held while dismount runs.
				await assert.rejects(
					lockWorktree(w.mountPoint, w.stateDir, "save"),
					(err: unknown) => isSnapshotError(err) && err.code === "busy",
				);
				lockHeldDuringReclaim = true;
				return { exitCode: 0, stdout: "RECLAIMED\n", stderr: "" };
			}
			return {
				exitCode: 0,
				stdout: `DISK\t3\t${w.imagePath}\nDISK_GUID\t3\t{${chainExpectedWindowsIdentity("chain-reclaim").diskGuid}}\nDONE\n`,
				stderr: "",
			};
		};

		await reclaimOrRefuseWindowsAttachedChainImage({
			imageDir: w.imageDir,
			chain: "chain-reclaim",
			targetImagePath: w2Image,
			targetMountPoint: w2,
			platform: "win32",
		});

		assert.equal(lockHeldDuringReclaim, true);
		assert.equal(psMock.scripts.length, 2);
		// Lock must be released after reclaim finishes.
		const afterLock = await lockWorktree(w.mountPoint, w.stateDir, "save");
		await afterLock.release();
		assert.equal(existsSync(w2), false, "reclaim never creates target folder W2");
	});

	test("refuses and never dismounts when a live Atomic command holds the other worktree's lock", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-reclaim-locked-"));
		tempDirs.push(root);
		const w = await makeRecordedWorktree(root, "chain-live", "wt1");
		const w2 = join(root, "wt2");
		const { stateDir: w2State } = await resolveWorktreeStateDir(w.imageDir, w2);
		const w2Image = join(w2State, "worktree.vhdx");

		const liveLock = await lockWorktree(w.mountPoint, w.stateDir, "save");
		cleanups.push(() => liveLock.release());

		psMock.handler = (script) => {
			if (script.includes("Dismount-DiskImage")) assert.fail("must not dismount while live lock is held");
			return {
				exitCode: 0,
				stdout: `DISK\t3\t${w.imagePath}\nDISK_GUID\t3\t{${chainExpectedWindowsIdentity("chain-live").diskGuid}}\nDONE\n`,
				stderr: "",
			};
		};

		const err = await reclaimOrRefuseWindowsAttachedChainImage({
			imageDir: w.imageDir,
			chain: "chain-live",
			targetImagePath: w2Image,
			targetMountPoint: w2,
			platform: "win32",
		}).then(
			() => assert.fail("expected refusal"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(err));
		assert.equal(err.code, "mount-mismatch");
		assert.match(err.message, /holds the worktree lock/u);
		assert.match(err.message, /atomic snapshots restore --chain chain-live --into/u);
		assert.equal(psMock.scripts.length, 1);
		assert.equal(existsSync(w2), false);
	});

	test("refuses and never dismounts when the clashing image still has an access path, is unrecorded, or has a pending restore", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-reclaim-refuse-"));
		tempDirs.push(root);
		const w = await makeRecordedWorktree(root, "chain-refuse", "wt1");
		const w2 = join(root, "wt2");
		const { stateDir: w2State } = await resolveWorktreeStateDir(w.imageDir, w2);
		const w2Image = join(w2State, "worktree.vhdx");

		// 1. Mounted at an access path.
		psMock.handler = (script) => {
			if (script.includes("Dismount-DiskImage")) assert.fail("must not dismount mounted disk");
			return {
				exitCode: 0,
				stdout: `DISK\t3\t${w.imagePath}\nACCESS\t3\t${w.mountPoint}\\\nDONE\n`,
				stderr: "",
			};
		};
		const mountedErr = await reclaimOrRefuseWindowsAttachedChainImage({
			imageDir: w.imageDir,
			chain: "chain-refuse",
			targetImagePath: w2Image,
			targetMountPoint: w2,
			platform: "win32",
		}).then(
			() => assert.fail("expected refusal"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(mountedErr) && mountedErr.code === "mount-mismatch");
		assert.match(mountedErr.message, /still mounted/u);
		assert.match(mountedErr.message, /atomic snapshots restore --chain chain-refuse --into/u);

		// 2. Unrecorded foreign image outside imageDir.
		const foreignImg = join(root, "foreign.vhdx");
		writeFileSync(foreignImg, Buffer.alloc(4096, 2));
		psMock.handler = (script) => {
			if (script.includes("Dismount-DiskImage")) assert.fail("must not dismount foreign disk");
			return { exitCode: 0, stdout: `DISK\t7\t${foreignImg}\nDONE\n`, stderr: "" };
		};
		const foreignErr = await reclaimOrRefuseWindowsAttachedChainImage({
			imageDir: w.imageDir,
			chain: "chain-refuse",
			targetImagePath: w2Image,
			targetMountPoint: w2,
			platform: "win32",
		}).then(
			() => assert.fail("expected refusal"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(foreignErr) && foreignErr.code === "mount-mismatch");
		assert.match(foreignErr.message, /not recorded by Atomic/u);

		// 3. Recorded image with pending restore.json in its state folder.
		await writeRestoreMarker(w.stateDir, {
			version: 2,
			chain: "chain-refuse",
			snapshotId: "snap-2",
			generation: 2,
			targetImagePath: w.imagePath,
			phase: "staged",
			startedAt: new Date().toISOString(),
		});
		psMock.handler = (script) => {
			if (script.includes("Dismount-DiskImage")) assert.fail("must not dismount while restore.json pending");
			return { exitCode: 0, stdout: `DISK\t3\t${w.imagePath}\nDONE\n`, stderr: "" };
		};
		const pendingErr = await reclaimOrRefuseWindowsAttachedChainImage({
			imageDir: w.imageDir,
			chain: "chain-refuse",
			targetImagePath: w2Image,
			targetMountPoint: w2,
			platform: "win32",
		}).then(
			() => assert.fail("expected refusal"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(pendingErr) && pendingErr.code === "mount-mismatch");

		// 4. Corrupt (unparseable) restore.json fails closed: never treated as absent.
		writeFileSync(join(w.stateDir, "restore.json"), "{not valid json");
		const corruptErr = await reclaimOrRefuseWindowsAttachedChainImage({
			imageDir: w.imageDir,
			chain: "chain-refuse",
			targetImagePath: w2Image,
			targetMountPoint: w2,
			platform: "win32",
		}).then(
			() => assert.fail("expected refusal"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(corruptErr) && corruptErr.code === "mount-mismatch");

		// 5. Truncated PowerShell stdout (missing DONE sentinel) fails closed.
		psMock.handler = () => ({ exitCode: 0, stdout: "", stderr: "" });
		await assert.rejects(
			reclaimOrRefuseWindowsAttachedChainImage({
				imageDir: w.imageDir,
				chain: "chain-refuse",
				targetImagePath: w2Image,
				targetMountPoint: w2,
				platform: "win32",
			}),
			(e: unknown) => isSnapshotError(e) && e.code === "io",
		);

		// 6. Stampless chain.json (no recorded imageStamp) is never reclaimed.
		const wStampless = await makeRecordedWorktree(root, "chain-refuse", "wt-stampless", { omitImageStamp: true });
		psMock.handler = (script) => {
			if (script.includes("Dismount-DiskImage")) assert.fail("must not dismount stampless worktree record");
			return { exitCode: 0, stdout: `DISK\t3\t${wStampless.imagePath}\nDONE\n`, stderr: "" };
		};
		await assert.rejects(
			reclaimOrRefuseWindowsAttachedChainImage({
				imageDir: wStampless.imageDir,
				chain: "chain-refuse",
				targetImagePath: w2Image,
				targetMountPoint: w2,
				platform: "win32",
			}),
			(e: unknown) => isSnapshotError(e) && e.code === "mount-mismatch" && /not recorded by Atomic/u.test(e.message),
		);

		// 7. Replaced backing file at the old recorded pathname (different inode) is never reclaimed.
		const wReplaced = await makeRecordedWorktree(root, "chain-refuse", "wt-replaced");
		const swapFile = join(root, "replacement-vhdx.tmp");
		writeFileSync(swapFile, Buffer.alloc(4096, 7));
		renameSync(swapFile, wReplaced.imagePath);
		psMock.handler = (script) => {
			if (script.includes("Dismount-DiskImage")) assert.fail("must not dismount replaced backing file");
			return { exitCode: 0, stdout: `DISK\t3\t${wReplaced.imagePath}\nDONE\n`, stderr: "" };
		};
		await assert.rejects(
			reclaimOrRefuseWindowsAttachedChainImage({
				imageDir: wReplaced.imageDir,
				chain: "chain-refuse",
				targetImagePath: w2Image,
				targetMountPoint: w2,
				platform: "win32",
			}),
			(e: unknown) => isSnapshotError(e) && e.code === "mount-mismatch" && /not recorded by Atomic/u.test(e.message),
		);
		assert.equal(existsSync(w2), false);

		// 8. Missing observed DISK_GUID from inspection refuses reclaim rather than weakening the identity check.
		const wNoGuid = await makeRecordedWorktree(root, "chain-refuse", "wt-noguid");
		psMock.handler = (script) => {
			if (script.includes("Dismount-DiskImage")) assert.fail("must not dismount when observed DISK_GUID is missing");
			return { exitCode: 0, stdout: `DISK\t3\t${wNoGuid.imagePath}\nDONE\n`, stderr: "" };
		};
		await assert.rejects(
			reclaimOrRefuseWindowsAttachedChainImage({
				imageDir: wNoGuid.imageDir,
				chain: "chain-refuse",
				targetImagePath: w2Image,
				targetMountPoint: w2,
				platform: "win32",
			}),
			(e: unknown) => isSnapshotError(e) && e.code === "mount-mismatch" && /disk GUID/u.test(e.message),
		);
	});

	test("refuses when access path appears or volume is in use during reclaim under lock, and skips own target image", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-reclaim-race-"));
		tempDirs.push(root);
		const w = await makeRecordedWorktree(root, "chain-race", "wt1");
		const w2 = join(root, "wt2");
		const { stateDir: w2State } = await resolveWorktreeStateDir(w.imageDir, w2);
		const w2Image = join(w2State, "worktree.vhdx");

		// 1. Target image itself (remounting W into W) -> skipped with zero reclaim calls.
		psMock.handler = (script) => {
			if (script.includes("Dismount-DiskImage")) assert.fail("must not reclaim own target image");
			return { exitCode: 0, stdout: `DISK\t3\t${w.imagePath}\nDONE\n`, stderr: "" };
		};
		await reclaimOrRefuseWindowsAttachedChainImage({
			imageDir: w.imageDir,
			chain: "chain-race",
			targetImagePath: w.imagePath,
			targetMountPoint: w.mountPoint,
			platform: "win32",
		});
		assert.equal(psMock.scripts.length, 1);

		// 2. Access path appeared between inspect and reclaim.
		const raceGuid = `{${chainExpectedWindowsIdentity("chain-race").diskGuid}}`;
		psMock.scripts.length = 0;
		psMock.handler = (script) =>
			script.includes("Dismount-DiskImage")
				? { exitCode: 4, stdout: `HAS_PATH\t${w.mountPoint}\\\n`, stderr: "" }
				: { exitCode: 0, stdout: `DISK\t3\t${w.imagePath}\nDISK_GUID\t3\t${raceGuid}\nDONE\n`, stderr: "" };
		await assert.rejects(
			reclaimOrRefuseWindowsAttachedChainImage({
				imageDir: w.imageDir,
				chain: "chain-race",
				targetImagePath: w2Image,
				targetMountPoint: w2,
				platform: "win32",
			}),
			(e: unknown) => isSnapshotError(e) && e.code === "mount-mismatch" && /mounted at/u.test(e.message),
		);

		// 3. Volume in use (LockAndDismount refused).
		psMock.scripts.length = 0;
		psMock.handler = (script) =>
			script.includes("Dismount-DiskImage")
				? { exitCode: 3, stdout: "IN_USE\n", stderr: "" }
				: { exitCode: 0, stdout: `DISK\t3\t${w.imagePath}\nDISK_GUID\t3\t${raceGuid}\nDONE\n`, stderr: "" };
		await assert.rejects(
			reclaimOrRefuseWindowsAttachedChainImage({
				imageDir: w.imageDir,
				chain: "chain-race",
				targetImagePath: w2Image,
				targetMountPoint: w2,
				platform: "win32",
			}),
			(e: unknown) => isSnapshotError(e) && e.code === "mount-mismatch" && /volume open/u.test(e.message),
		);
		assert.equal(existsSync(w2), false);
	});

	test("a failed fresh restore clears restore.json and removes the empty folder it created", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-fresh-rollback-"));
		tempDirs.push(root);
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const imageSizeBytes = 16 * 1024 * 1024;
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).href,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes,
		};
		const mounted = new Set<string>();
		let failNextMount = false;
		const controller: SnapshotMountController = {
			async createImage({ imagePath, sizeBytes }) {
				writeFileSync(imagePath, Buffer.alloc(4096, 1));
				truncateSync(imagePath, sizeBytes);
			},
			async mount({ mountPoint }) {
				if (failNextMount) {
					throw new SnapshotError({
						code: "mount-mismatch",
						message: "simulated clash during mount",
						retryable: false,
					});
				}
				mkdirSync(mountPoint, { recursive: true });
				mounted.add(mountPoint);
			},
			async unmount({ mountPoint }) {
				mounted.delete(mountPoint);
			},
			async isMounted(mountPoint) {
				return mounted.has(mountPoint);
			},
			async imageDigest({ imagePath }) {
				return mounted.size > 0 ? undefined : sha256OfFile(imagePath);
			},
		};
		const common = { snapshots, agentDir, env: {}, mountController: controller };
		const prepared = await prepareSnapshotBase({
			imageSizeBytes,
			setup: (mp) => writeFileSync(join(mp, "a.txt"), "hello\n"),
			...common,
		});
		const wt1 = join(root, "wt1");
		await initSnapshotWorktree({ cwd: wt1, baseId: prepared.base.baseId, chain: "c1", ...common });
		const saved = await saveSnapshot({ cwd: wt1, chain: "c1", reason: "release", ...common });
		assert.equal(saved.saved, true);

		const wt2 = join(root, "wt2");
		failNextMount = true;
		await assert.rejects(
			restoreSnapshot({ cwd: wt2, chain: "c1", ...common }),
			(err: unknown) => isSnapshotError(err) && err.code === "mount-mismatch",
		);
		const { stateDir: wt2State } = await resolveWorktreeStateDir(snapshots.imageDir, wt2);
		assert.equal(await readRestoreMarker(wt2State), undefined, "restore.json is cleared on fresh restore rollback");
		assert.equal(existsSync(wt2), false, "empty target folder created by failed fresh restore is removed");
	});

	test("post-attach check removes a dangling Atomic worktree path for the same chain and keeps the target mounted", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-extra-own-"));
		tempDirs.push(root);
		const w = await makeRecordedWorktree(root, "chain-dangling", "wt");
		const f3 = join(root, "f3");
		const { stateDir: f3State } = await resolveWorktreeStateDir(w.imageDir, f3);
		const f3Image = join(f3State, "worktree.vhdx");

		// Confirm post-attach scripts spawn zero external .exe programs, check NOTADMIN, pass paths via env data, and never suppress CIM errors.
		const rollbackScript = windowsDetachOnlyTargetPathScript(SAMPLE_RECEIPT);
		for (const script of [
			windowsReadImageAccessPathsScript(),
			windowsIsImageAttachedScript(),
			windowsRemoveAndConfirmExtraAccessPathScript(),
			rollbackScript,
		]) {
			assert.ok(script.includes("NOTADMIN"));
			assert.ok(script.includes("$env:ATOMIC_IMAGE_PATH"), "image path is passed as env data");
			assert.ok(script.includes("$diRecs.Count -ne 1"), "requires single Get-DiskImage record");
			assert.ok(script.includes("$di.Attached -is [bool]"), "requires strict boolean attach state");
			assert.ok(!/\.exe\b/iu.test(script), "PowerShell scripts invoke cmdlets/P/Invoke only, never bare .exe names");
			assert.ok(!/SilentlyContinue/iu.test(script), "PowerShell scripts must fail closed on Storage/CIM errors");
		}
		assert.ok(
			!windowsIsImageAttachedScript().includes("Test-Path"),
			"extra-path attach probe never infers detached from Test-Path",
		);
		assert.ok(rollbackScript.includes("$disk.Number -ne $wantDiskNum"), "rollback verifies disk number");
		assert.ok(rollbackScript.includes("$disk.Guid -ine $wantDiskGuid"), "rollback verifies disk GUID");
		assert.ok(rollbackScript.includes("$_.Guid -ieq $wantPartGuid"), "rollback verifies partition GUID");
		assert.ok(rollbackScript.includes("$wantVol.TrimEnd('\\')"), "rollback verifies volume path");
		assert.ok(!rollbackScript.includes("Test-Path"), "rollback never treats missing pathname as confirmed detached");
		assert.ok(rollbackScript.includes("$di.Attached -is [bool]"), "rollback requires strict boolean attach state");
		assert.ok(
			rollbackScript.includes("Remove-PartitionAccessPath -InputObject $part2"),
			"rollback removes target path only from the verified receipt partition after rechecking under locks",
		);
		assert.ok(
			rollbackScript.includes("[AtomicWorktreeVolume]::LockOnly("),
			"rollback acquires locks without dismounting first",
		);
		assert.ok(
			rollbackScript.includes("AtomicSetsEqual $volPaths $volPaths2"),
			"rollback verifies full locked volume set under held locks before whole-image dismount",
		);
		assert.ok(
			rollbackScript.includes("AtomicSetsEqual $lockedPartSig $partSig2"),
			"rollback verifies full partition membership under held locks before whole-image dismount",
		);
		assert.ok(
			rollbackScript.indexOf("AtomicSetsEqual $volPaths $volPaths2") <
				rollbackScript.indexOf("[AtomicWorktreeVolume]::DismountLocked("),
			"rollback verifies full volume set under held locks before issuing FSCTL_DISMOUNT_VOLUME",
		);
		assert.ok(
			rollbackScript.indexOf("$vol2.Count -eq 0") <
				rollbackScript.indexOf("[AtomicWorktreeVolume]::DismountLocked("),
			"rollback verifies receipt identity under held locks before issuing FSCTL_DISMOUNT_VOLUME",
		);
		assert.ok(
			!rollbackScript.includes("[AtomicWorktreeVolume]::LockAndDismount("),
			"rollback never dismounts before under-lock checks",
		);
		assert.deepEqual(parseImageAccessPaths(`ACCESS\t2\t${w.mountPoint}\\\r\nACCESS\t2\t${f3}\\\r\n`), [
			`${w.mountPoint}\\`,
			`${f3}\\`,
		]);

		let lockHeldDuringRemove = false;
		let removedPath: string | undefined;
		let removedExtraEnv: string | undefined;
		psMock.handler = async (script, options) => {
			if (script.includes("Write-Output ('ACCESS'")) {
				return { exitCode: 0, stdout: `ACCESS\t2\t${w.mountPoint}\\\nACCESS\t2\t${f3}\\\nCHECKED\n`, stderr: "" };
			}
			if (script.includes("Write-Output 'True'")) {
				// W's own image is NOT attached (it was detached without a release).
				return { exitCode: 0, stdout: "False\n", stderr: "" };
			}
			if (script.includes("Write-Output 'REMOVED'")) {
				await assert.rejects(
					lockWorktree(w.mountPoint, w.stateDir, "save"),
					(err: unknown) => isSnapshotError(err) && err.code === "busy",
				);
				lockHeldDuringRemove = true;
				removedPath = script;
				removedExtraEnv = options?.env?.ATOMIC_EXTRA_PATH;
				return { exitCode: 0, stdout: "REMOVED\n", stderr: "" };
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};

		await verifyAndCleanWindowsAttachedAccessPaths({
			imageDir: w.imageDir,
			chain: "chain-dangling",
			targetImagePath: f3Image,
			targetMountPoint: f3,
			platform: "win32",
		});

		assert.equal(lockHeldDuringRemove, true);
		assert.ok(removedPath?.includes("Remove-PartitionAccessPath"));
		assert.equal(removedExtraEnv, `${w.mountPoint}\\`);
		const afterLock = await lockWorktree(w.mountPoint, w.stateDir, "save");
		await afterLock.release();
	});

	test("a rollback of a mount path this attempt added says what Windows showed after it, not that Atomic removed the path", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-extra-path-only-"));
		tempDirs.push(root);
		const w = await makeRecordedWorktree(root, "chain-path-only", "wt");
		const f3 = join(root, "f3");
		const { stateDir: f3State } = await resolveWorktreeStateDir(w.imageDir, f3);
		const f3Image = join(f3State, "worktree.vhdx");
		const unknownPath = join(root, "someone-else-mount");
		// The image was attached before this attempt, which only added the target's mount path. The rollback's first read
		// can find the image detached by then, and answers as it does after removing the path itself.
		psMock.handler = (script) => {
			if (script.includes("Write-Output ('ACCESS'")) {
				return { exitCode: 0, stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${f3}\\\nCHECKED\n`, stderr: "" };
			}
			if (script.includes("ROLLED_BACK")) return { exitCode: 0, stdout: "ROLLED_BACK\t0\t1\n", stderr: "" };
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		const err = await verifyAndCleanWindowsAttachedAccessPaths({
			imageDir: w.imageDir,
			chain: "chain-path-only",
			targetImagePath: f3Image,
			targetMountPoint: f3,
			mountDelta: { ...SAMPLE_RECEIPT, attachedNow: false, addedPath: true },
			platform: "win32",
		}).then(
			() => assert.fail("expected refusal"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(err) && err.code === "mount-mismatch", String(err));
		assert.ok(
			err.message.includes(
				`Windows reports that "${f3}" no longer shows the volume of "${f3Image}" after the rollback, and Atomic didn't ` +
					`detach that image, which this attempt didn't attach; "${unknownPath}\\" was not changed.`,
			),
			err.message,
		);
		for (const claim of ["Atomic removed", "Atomic detached", "left the previously attached image"]) {
			assert.ok(!err.message.includes(claim), `the message says what Windows showed: ${err.message}`);
		}
	});

	test("post-attach check refuses on an unknown extra path, removes nothing there, and detaches the target image", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-extra-unknown-"));
		tempDirs.push(root);
		const w = await makeRecordedWorktree(root, "chain-dangling", "wt");
		const f3 = join(root, "f3");
		const { stateDir: f3State } = await resolveWorktreeStateDir(w.imageDir, f3);
		const f3Image = join(f3State, "worktree.vhdx");
		const unknownPath = join(root, "someone-else-mount");

		// Even when W (own dangling) AND an unknown path appear together, NOTHING is removed from either path.
		let detachedTarget = false;
		psMock.handler = (script, options) => {
			if (script.includes("Write-Output ('ACCESS'")) {
				return {
					exitCode: 0,
					stdout: `ACCESS\t2\t${w.mountPoint}\\\nACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${f3}\\\nCHECKED\n`,
					stderr: "",
				};
			}
			if (script.includes("Write-Output 'True'")) {
				return { exitCode: 0, stdout: "False\n", stderr: "" };
			}
			if (script.includes("Write-Output 'REMOVED'")) {
				assert.fail("must not remove any extra access path when an unknown path is present");
			}
			if (script.includes("Dismount-DiskImage")) {
				assert.equal(options?.env?.ATOMIC_IMAGE_PATH, f3Image, "detaches target image");
				assert.equal(options?.env?.ATOMIC_MOUNT_POINT, `${f3}\\`, "never strips the unknown path");
				assert.ok(!script.includes(unknownPath), "never interpolates unknown path");
				detachedTarget = true;
				return { exitCode: 0, stdout: "ROLLED_BACK\t1\t1\n", stderr: "" };
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};

		const err = await verifyAndCleanWindowsAttachedAccessPaths({
			imageDir: w.imageDir,
			chain: "chain-dangling",
			targetImagePath: f3Image,
			targetMountPoint: f3,
			mountDelta: SAMPLE_RECEIPT,
			platform: "win32",
		}).then(
			() => assert.fail("expected refusal"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(err) && err.code === "mount-mismatch");
		assert.ok(err.message.includes(unknownPath), err.message);
		assert.ok(err.message.includes(`Windows reports "${f3Image}" detached after the rollback`), err.message);
		assert.equal(detachedTarget, true);

		// Also refuses if W's own image is still attached.
		detachedTarget = false;
		psMock.handler = (script) => {
			if (script.includes("Write-Output ('ACCESS'")) {
				return { exitCode: 0, stdout: `ACCESS\t2\t${w.mountPoint}\\\nACCESS\t2\t${f3}\\\nCHECKED\n`, stderr: "" };
			}
			if (script.includes("Write-Output 'True'")) {
				return { exitCode: 0, stdout: "True\n", stderr: "" };
			}
			if (script.includes("Write-Output 'REMOVED'")) {
				assert.fail("must not remove W's path while W's own image is still attached");
			}
			if (script.includes("Dismount-DiskImage")) {
				detachedTarget = true;
				return { exitCode: 0, stdout: "ROLLED_BACK\t1\t1\n", stderr: "" };
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		await assert.rejects(
			verifyAndCleanWindowsAttachedAccessPaths({
				imageDir: w.imageDir,
				chain: "chain-dangling",
				targetImagePath: f3Image,
				targetMountPoint: f3,
				mountDelta: SAMPLE_RECEIPT,
				platform: "win32",
			}),
			(e: unknown) => isSnapshotError(e) && e.code === "mount-mismatch" && /still attached/u.test(e.message),
		);
		assert.equal(detachedTarget, true);

		// When two owned extra paths exist and the second worktree's lock is busy, NEITHER path is removed.
		const w2 = await makeRecordedWorktree(root, "chain-dangling", "wt-busy");
		const busyLock = await lockWorktree(w2.mountPoint, w2.stateDir, "save");
		cleanups.push(() => busyLock.release());
		detachedTarget = false;
		psMock.handler = (script) => {
			if (script.includes("Write-Output ('ACCESS'")) {
				return {
					exitCode: 0,
					stdout: `ACCESS\t2\t${w.mountPoint}\\\nACCESS\t2\t${w2.mountPoint}\\\nACCESS\t2\t${f3}\\\nCHECKED\n`,
					stderr: "",
				};
			}
			if (script.includes("Write-Output 'True'")) {
				return { exitCode: 0, stdout: "False\n", stderr: "" };
			}
			if (script.includes("Write-Output 'REMOVED'")) {
				assert.fail("must not remove any extra path when another extra path's worktree lock is busy");
			}
			if (script.includes("Dismount-DiskImage")) {
				detachedTarget = true;
				return { exitCode: 0, stdout: "ROLLED_BACK\t1\t1\n", stderr: "" };
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		await assert.rejects(
			verifyAndCleanWindowsAttachedAccessPaths({
				imageDir: w.imageDir,
				chain: "chain-dangling",
				targetImagePath: f3Image,
				targetMountPoint: f3,
				mountDelta: SAMPLE_RECEIPT,
				platform: "win32",
			}),
			(e: unknown) => isSnapshotError(e) && e.code === "mount-mismatch" && /holds the lock/u.test(e.message),
		);
		assert.equal(detachedTarget, true);

		// Truncated PowerShell stdout (missing CHECKED sentinel) detaches, fails closed, and reports rollback outcome.
		detachedTarget = false;
		psMock.handler = (script) => {
			if (script.includes("Write-Output ('ACCESS'")) {
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			if (script.includes("Dismount-DiskImage")) {
				detachedTarget = true;
				return { exitCode: 0, stdout: "ROLLED_BACK\t1\t1\n", stderr: "" };
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		await assert.rejects(
			verifyAndCleanWindowsAttachedAccessPaths({
				imageDir: w.imageDir,
				chain: "chain-dangling",
				targetImagePath: f3Image,
				targetMountPoint: f3,
				mountDelta: SAMPLE_RECEIPT,
				platform: "win32",
			}),
			(e: unknown) => isSnapshotError(e) && e.code === "io" && /detached after the rollback/u.test(e.message),
		);
		assert.equal(detachedTarget, true);

		// Refusal rollback never reports the image detached when detach fails or read-back is missing,
		// and cleanup runs without the caller's cancelled AbortSignal even if an audit call throws.
		const abort = new AbortController();
		let cleanupSawSignal: AbortSignal | undefined;
		psMock.handler = (script, opts) => {
			if (script.includes("Write-Output ('ACCESS'")) {
				abort.abort(new Error("caller cancelled"));
				return {
					exitCode: 0,
					stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${f3}\\\nCHECKED\n`,
					stderr: "",
				};
			}
			if (script.includes("Dismount-DiskImage")) {
				cleanupSawSignal = opts?.signal;
				return { exitCode: 1, stdout: "", stderr: "dismount failed" };
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		const failedDetachErr = await verifyAndCleanWindowsAttachedAccessPaths({
			imageDir: w.imageDir,
			chain: "chain-dangling",
			targetImagePath: f3Image,
			targetMountPoint: f3,
			mountDelta: SAMPLE_RECEIPT,
			signal: abort.signal,
			platform: "win32",
		}).then(
			() => assert.fail("expected refusal"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(failedDetachErr) && failedDetachErr.code === "mount-mismatch");
		assert.equal(cleanupSawSignal, undefined, "rollback cleanup must not inherit cancelled caller signal");
		assert.ok(!failedDetachErr.message.includes("detached after the rollback"), failedDetachErr.message);
		assert.ok(failedDetachErr.message.includes("could not confirm rollback"), failedDetachErr.message);
		assert.ok(failedDetachErr.message.includes("Get-DiskImage"), failedDetachErr.message);
		assert.ok(!failedDetachErr.message.includes("Dismount-DiskImage"), failedDetachErr.message);

		// Throwing audit call still triggers mount rollback and reports unconfirmed rollback + recovery when cleanup fails.
		detachedTarget = false;
		psMock.handler = (script) => {
			if (script.includes("Write-Output ('ACCESS'")) {
				throw new Error("simulated audit transport failure");
			}
			if (script.includes("Dismount-DiskImage")) {
				detachedTarget = true;
				return { exitCode: 1, stdout: "", stderr: "cleanup failed" };
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		const auditThrowErr = await verifyAndCleanWindowsAttachedAccessPaths({
			imageDir: w.imageDir,
			chain: "chain-dangling",
			targetImagePath: f3Image,
			targetMountPoint: f3,
			mountDelta: SAMPLE_RECEIPT,
			platform: "win32",
		}).then(
			() => assert.fail("expected audit error"),
			(e: unknown) => e,
		);
		assert.equal(detachedTarget, true, "throwing audit call still attempts mount rollback");
		assert.ok(isSnapshotError(auditThrowErr) && auditThrowErr.code === "io");
		assert.match(auditThrowErr.message, /simulated audit transport failure/u);
		assert.match(auditThrowErr.message, /could not confirm rollback/u);
		assert.match(auditThrowErr.message, /Get-DiskImage/u);
		assert.ok(!/Dismount-DiskImage/u.test(auditThrowErr.message), auditThrowErr.message);

		// Absent mount receipt authorizes ZERO detach or path-removal mutations and reports missing receipt + recovery.
		psMock.handler = (script) => {
			if (script.includes("Write-Output ('ACCESS'")) {
				return {
					exitCode: 0,
					stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${f3}\\\nCHECKED\n`,
					stderr: "",
				};
			}
			if (script.includes("Dismount-DiskImage") || script.includes("Remove-PartitionAccessPath")) {
				assert.fail("absent mount receipt must never authorize dismount or path removal");
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		const noReceiptErr = await verifyAndCleanWindowsAttachedAccessPaths({
			imageDir: w.imageDir,
			chain: "chain-dangling",
			targetImagePath: f3Image,
			targetMountPoint: f3,
			platform: "win32",
		}).then(
			() => assert.fail("expected refusal"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(noReceiptErr) && noReceiptErr.code === "mount-mismatch");
		assert.match(noReceiptErr.message, /no verified mount receipt/u);
		assert.match(noReceiptErr.message, /Get-DiskImage/u);
		assert.ok(!/Dismount-DiskImage/u.test(noReceiptErr.message), noReceiptErr.message);

		// Pre-attach Get-DiskImage in windowsMountImageScript fails closed with single-record bool check and sets attachedNow only after Mount-DiskImage.
		const mountScript = windowsMountImageScript(f3Image, f3);
		assert.ok(
			mountScript.includes(
				"$preRecs = @(Get-DiskImage -ImagePath $img); if ($preRecs.Count -ne 1 -or $null -eq $preRecs[0] -or -not ($preRecs[0].Attached -is [bool]))",
			),
			"pre-attach Get-DiskImage fails closed with single-record bool check without SilentlyContinue",
		);
		assert.ok(
			mountScript.includes("Mount-DiskImage -ImagePath $img -NoDriveLetter | Out-Null; $attachedNow = $true"),
			"attachedNow is set only after Mount-DiskImage succeeds",
		);

		// Inherited attachment (attachedNow: false, addedPath: false) is NEVER detached on refusal.
		psMock.handler = (script) => {
			if (script.includes("Write-Output ('ACCESS'")) {
				return {
					exitCode: 0,
					stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${f3}\\\nCHECKED\n`,
					stderr: "",
				};
			}
			if (script.includes("Dismount-DiskImage")) {
				assert.fail("must not detach an inherited attachment");
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		const inheritedErr = await verifyAndCleanWindowsAttachedAccessPaths({
			imageDir: w.imageDir,
			chain: "chain-dangling",
			targetImagePath: f3Image,
			targetMountPoint: f3,
			mountDelta: INHERITED_RECEIPT,
			platform: "win32",
		}).then(
			() => assert.fail("expected refusal"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(inheritedErr) && inheritedErr.code === "mount-mismatch");
		assert.ok(inheritedErr.message.includes("left the previously attached image"), inheritedErr.message);
	});

	test("save remount and failed-release remount invoke afterMount verification, and fresh post-attach mismatch names kept image when stamp moved", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-remount-hook-"));
		tempDirs.push(root);
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		const img = join(root, "worktree.vhdx");
		writeFileSync(img, Buffer.alloc(4096, 1));
		let isMounted = true;
		const controller: SnapshotMountController = {
			async mount() {
				isMounted = true;
			},
			async unmount() {
				isMounted = false;
			},
			async isMounted() {
				return isMounted;
			},
		};
		const ctx = {
			imagePath: img,
			mountPoint: wt,
			format: "vhdx-ntfs" as const,
			chain: "c-remount",
			generation: 1,
			baseId: "base-1",
		};

		// 1. Successful detach -> diff -> remount invokes afterMount.
		let diffRemountVerified = 0;
		await withQuiescedImage(
			controller,
			ctx,
			{
				releaseMount: false,
				keepMountedAfterSave: true,
				allowDetach: true,
				afterMount: async () => {
					diffRemountVerified += 1;
				},
			},
			async () => "ok",
		);
		assert.equal(diffRemountVerified, 1, "afterMount runs after diff remount");

		// 2. Failed-release remount invokes afterMount.
		isMounted = false;
		let failedReleaseVerified = 0;
		await remountAfterFailedRelease(
			controller,
			ctx,
			new SnapshotError({ code: "io", message: "upload failed", retryable: false }),
			{
				bareFolder: false,
				afterMount: async () => {
					failedReleaseVerified += 1;
				},
			},
		);
		assert.equal(failedReleaseVerified, 1, "afterMount runs on failed-release remount");

		// 3. Fresh restore post-attach mount-mismatch where the backing image changed keeps restore.json and names recovery.
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const imageSizeBytes = 16 * 1024 * 1024;
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).href,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes,
		};
		const mounted = new Set<string>();
		let mutateAndFailNextMount = false;
		const restoreController: SnapshotMountController = {
			async createImage({ imagePath, sizeBytes }) {
				writeFileSync(imagePath, Buffer.alloc(4096, 1));
				truncateSync(imagePath, sizeBytes);
			},
			async mount({ imagePath, mountPoint }) {
				if (mutateAndFailNextMount) {
					// Simulate Windows rewriting VHDX bookkeeping before post-attach refusal throws.
					writeFileSync(imagePath, Buffer.alloc(4096, 9));
					throw new SnapshotError({
						code: "mount-mismatch",
						message: "post-attach extra path refusal",
						retryable: false,
					});
				}
				mkdirSync(mountPoint, { recursive: true });
				mounted.add(mountPoint);
			},
			async unmount({ mountPoint }) {
				mounted.delete(mountPoint);
			},
			async isMounted(mountPoint) {
				return mounted.has(mountPoint);
			},
		};
		const common = { snapshots, agentDir, env: {}, mountController: restoreController };
		const prepared = await prepareSnapshotBase({
			imageSizeBytes,
			setup: (mp) => writeFileSync(join(mp, "a.txt"), "hello\n"),
			...common,
		});
		const wt1 = join(root, "wt1");
		await initSnapshotWorktree({ cwd: wt1, baseId: prepared.base.baseId, chain: "c2", ...common });
		const saved = await saveSnapshot({ cwd: wt1, chain: "c2", reason: "release", ...common });
		assert.equal(saved.saved, true);

		const wt2 = join(root, "wt2");
		mutateAndFailNextMount = true;
		const postAttachErr = await restoreSnapshot({ cwd: wt2, chain: "c2", generation: 1, ...common }).then(
			() => assert.fail("expected mount-mismatch"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(postAttachErr) && postAttachErr.code === "mount-mismatch");
		const { stateDir: wt2State } = await resolveWorktreeStateDir(snapshots.imageDir, wt2);
		const wt2Img = join(wt2State, `worktree${imageExtensionForFormat(prepared.base.imageFormat)}`);
		assert.ok(await readRestoreMarker(wt2State), "restore.json is preserved when image may have changed");
		assert.ok(postAttachErr.message.includes(wt2Img), postAttachErr.message);
		assert.ok(postAttachErr.message.includes("--generation 1"), postAttachErr.message);
		assert.ok(postAttachErr.message.includes("copy"), postAttachErr.message);
		assert.ok(postAttachErr.message.includes("replaces that kept image"), postAttachErr.message);
	});

	test("outer restore caller enforces mount receipt fence across missing receipt, inherited attachment, unconfirmed rollback, confirmed rollback, and post-audit CAS failure", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-outer-restore-"));
		tempDirs.push(root);
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const imageSizeBytes = 16 * 1024 * 1024;
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).href,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes,
		};

		// Set up a VHDX chain (gen 1 and gen 2) using a simple in-memory mount controller while platformImageFormat is vhdx-ntfs.
		const mounted = new Set<string>();
		const setupController: SnapshotMountController = {
			async createImage({ imagePath, sizeBytes }) {
				writeFileSync(imagePath, Buffer.alloc(4096, 1));
				truncateSync(imagePath, sizeBytes);
			},
			async mount({ mountPoint }) {
				mkdirSync(mountPoint, { recursive: true });
				mounted.add(mountPoint);
			},
			async unmount({ mountPoint }) {
				mounted.delete(mountPoint);
			},
			async isMounted(mountPoint) {
				return mounted.has(mountPoint);
			},
		};

		const ownedReceiptLine = "MOUNTED\t1\t1\t3\t{D3}\t{P3}\t\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\\n";
		const inheritedReceiptLine =
			"MOUNTED\t0\t0\t3\t{D3}\t{P3}\t\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\\n";

		psMock.win32Restore = {
			mountStdout: () => ownedReceiptLine,
			unmountCalls: 0,
		};
		const setupCommon = { snapshots, agentDir, env: {}, mountController: setupController };
		const prepared = await prepareSnapshotBase({
			imageSizeBytes,
			setup: (mp) => writeFileSync(join(mp, "a.txt"), "base\n"),
			...setupCommon,
		});
		const wt1 = join(root, "wt1");
		await initSnapshotWorktree({ cwd: wt1, baseId: prepared.base.baseId, chain: "c-outer", ...setupCommon });
		const gen1 = await saveSnapshot({ cwd: wt1, chain: "c-outer", reason: "release", ...setupCommon });
		assert.equal(gen1.saved, true);

		// Bump head to generation 2 so rollback --generation 1 triggers a real CAS publish.
		const { stateDir: wt1State } = await resolveWorktreeStateDir(snapshots.imageDir, wt1);
		const wt1Img = join(wt1State, "worktree.vhdx");
		writeFileSync(wt1Img, Buffer.alloc(4096, 2));
		truncateSync(wt1Img, imageSizeBytes);
		await setupController.mount({ imagePath: wt1Img, mountPoint: wt1, format: "vhdx-ntfs" });
		const gen2 = await saveSnapshot({ cwd: wt1, chain: "c-outer", reason: "release", ...setupCommon });
		assert.equal(gen2.saved, true);

		const unknownPath = join(root, "foreign-alias");
		const winCommon = { snapshots, agentDir, env: {} };

		// Case A: controller.mount() exits 0 with NO MOUNTED receipt -> outer restore never unmounts and preserves image + restore.json.
		const wtA = join(root, "wt-a");
		psMock.win32Restore = { mountStdout: () => "", unmountCalls: 0 };
		psMock.handler = (script) => {
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Dismount-DiskImage")) assert.fail("must not dismount when mount receipt is missing");
			assert.fail(`unexpected script in Case A: ${script.slice(0, 120)}`);
		};
		const resA = await restoreSnapshot({ cwd: wtA, chain: "c-outer", ...winCommon });
		assert.equal(resA.status, "conversation-only");
		assert.equal(resA.why, "error");
		assert.ok(isSnapshotError(resA.error) && resA.error.code === "io" && /mount receipt/u.test(resA.error.message));
		assert.equal(psMock.win32Restore.unmountCalls, 0, "outer rollbackLocalSwap must not call controller.unmount");
		const { stateDir: stateA } = await resolveWorktreeStateDir(snapshots.imageDir, wtA);
		assert.ok(await readRestoreMarker(stateA), "restore.json preserved on missing mount receipt");
		assert.equal(existsSync(join(stateA, "worktree.vhdx")), true, "installed image preserved on missing receipt");
		assert.ok(
			!/running `atomic snapshots .*--force`/u.test(resA.error.message),
			"no --force shortcut on unknown attachment",
		);

		// Case A retry: next restore (even with --force) refuses while Windows reports ATTACHED or unknown, never unmounts.
		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		psMock.handler = (script) => {
			if (script.includes("Write-Output 'ATTACHED'")) return { exitCode: 0, stdout: "ATTACHED\n", stderr: "" };
			if (script.includes("Dismount-DiskImage")) assert.fail("retry must not dismount unconfirmed attachment");
			assert.fail(`unexpected script in Case A retry: ${script.slice(0, 120)}`);
		};
		const retryErrA = await restoreSnapshot({ cwd: wtA, chain: "c-outer", force: true, ...winCommon }).then(
			() => assert.fail("expected chain-conflict on retry while attached"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(retryErrA) && retryErrA.code === "chain-conflict");
		assert.equal(psMock.win32Restore.unmountCalls, 0, "retry never calls controller.unmount");
		assert.ok(await readRestoreMarker(stateA), "restore.json preserved on retry while attached");
		assert.equal(existsSync(join(stateA, "worktree.vhdx")), true);

		// Also refuses on unknown readback (CIM failure) even with --force, with no detach/delete shortcut.
		psMock.handler = (script) => {
			if (script.includes("Write-Output 'ATTACHED'")) return { exitCode: 1, stdout: "", stderr: "CIM error" };
			assert.fail(`unexpected script in Case A unknown retry: ${script.slice(0, 120)}`);
		};
		const retryUnknownA = await restoreSnapshot({ cwd: wtA, chain: "c-outer", force: true, ...winCommon }).then(
			() => assert.fail("expected chain-conflict on unknown attachment state"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(retryUnknownA) && retryUnknownA.code === "chain-conflict");
		assert.ok(!/Dismount-DiskImage/u.test(retryUnknownA.message), "no detach shortcut on unknown state");
		assert.equal(psMock.win32Restore.unmountCalls, 0);
		assert.ok(await readRestoreMarker(stateA));

		// Case B: inherited attachment (MOUNTED\t0\t0) + unknown extra path -> audit refuses without detaching, outer restore never unmounts.
		const wtB = join(root, "wt-b");
		psMock.win32Restore = { mountStdout: () => inheritedReceiptLine, unmountCalls: 0 };
		psMock.handler = (script) => {
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				return { exitCode: 0, stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${wtB}\\\nCHECKED\n`, stderr: "" };
			}
			if (script.includes("Dismount-DiskImage")) assert.fail("must not dismount inherited attachment");
			assert.fail(`unexpected script in Case B: ${script.slice(0, 120)}`);
		};
		const errB = await restoreSnapshot({ cwd: wtB, chain: "c-outer", ...winCommon }).then(
			() => assert.fail("expected mount-mismatch"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(errB) && errB.code === "mount-mismatch");
		assert.match(errB.message, /left the previously attached image/u);
		assert.equal(
			psMock.win32Restore.unmountCalls,
			0,
			"outer rollbackLocalSwap must not unmount inherited attachment",
		);
		const { stateDir: stateB } = await resolveWorktreeStateDir(snapshots.imageDir, wtB);
		assert.ok(await readRestoreMarker(stateB), "restore.json preserved when inherited attachment kept");

		// Case C: owned attachment + unknown extra path + unconfirmed audit rollback -> outer restore does NOT unmount again.
		const wtC = join(root, "wt-c");
		let rollbackAttemptsC = 0;
		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		psMock.handler = (script) => {
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				return { exitCode: 0, stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${wtC}\\\nCHECKED\n`, stderr: "" };
			}
			if (script.includes("Dismount-DiskImage")) {
				rollbackAttemptsC += 1;
				return { exitCode: 1, stdout: "", stderr: "Volume is in use; refusing to detach during rollback" };
			}
			assert.fail(`unexpected script in Case C: ${script.slice(0, 120)}`);
		};
		const errC = await restoreSnapshot({ cwd: wtC, chain: "c-outer", ...winCommon }).then(
			() => assert.fail("expected mount-mismatch"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(errC) && errC.code === "mount-mismatch");
		assert.equal(rollbackAttemptsC, 1, "rollback attempted once inside audit; never retried on unconfirmed failure");
		assert.equal(psMock.win32Restore.unmountCalls, 0, "outer rollbackLocalSwap never calls controller.unmount");
		const { stateDir: stateC } = await resolveWorktreeStateDir(snapshots.imageDir, wtC);
		assert.ok(await readRestoreMarker(stateC), "restore.json preserved on unconfirmed rollback");

		// Case D: owned attachment + unknown extra path + CONFIRMED audit rollback -> no duplicate detach; fresh untouched state cleaned.
		const wtD = join(root, "wt-d");
		const placedFilesD = join(root, "placed-files-d");
		mkdirSync(placedFilesD, { recursive: true });
		await mountFolderOlderThanRestore(placedFilesD);
		let rollbackAttemptsD = 0;
		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0, placedImageFiles: placedFilesD };
		psMock.handler = (script) => {
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				return { exitCode: 0, stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${wtD}\\\nCHECKED\n`, stderr: "" };
			}
			if (script.includes("Dismount-DiskImage")) {
				rollbackAttemptsD += 1;
				return { exitCode: 0, stdout: "ROLLED_BACK\t1\t1\n", stderr: "" };
			}
			assert.fail(`unexpected script in Case D: ${script.slice(0, 120)}`);
		};
		await assert.rejects(
			restoreSnapshot({ cwd: wtD, chain: "c-outer", ...winCommon }),
			(e: unknown) => isSnapshotError(e) && e.code === "mount-mismatch",
		);
		assert.equal(rollbackAttemptsD, 1, "detached exactly once by audit rollback");
		assert.equal(psMock.win32Restore.unmountCalls, 0, "outer rollbackLocalSwap skips duplicate unmount");
		const { stateDir: stateD } = await resolveWorktreeStateDir(snapshots.imageDir, wtD);
		assert.equal(
			await readRestoreMarker(stateD),
			undefined,
			"confirmed detach + untouched fresh restore clears restore.json",
		);
		assert.equal(existsSync(wtD), false, "empty fresh folder removed after confirmed detach");

		// Case E: inherited attachment passes audit, THEN rollback CAS fails (concurrent head advance) -> never detaches inherited attachment!
		const wtE = join(root, "wt-e");
		let advancedDuringMount = false;
		psMock.win32Restore = {
			mountStdout: () => inheritedReceiptLine,
			unmountCalls: 0,
			onMounted: () => {
				if (advancedDuringMount) return;
				advancedDuringMount = true;
			},
		};
		psMock.handler = async (script) => {
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				// Advance chain head to generation 3 during audit so rollback CAS fails with chain-conflict!
				writeFileSync(wt1Img, Buffer.alloc(4096, 3));
				truncateSync(wt1Img, imageSizeBytes);
				await setupController.mount({ imagePath: wt1Img, mountPoint: wt1, format: "vhdx-ntfs" });
				const gen3 = await saveSnapshot({ cwd: wt1, chain: "c-outer", reason: "release", ...setupCommon });
				assert.equal(gen3.saved, true);
				return { exitCode: 0, stdout: `ACCESS\t2\t${wtE}\\\nCHECKED\n`, stderr: "" };
			}
			if (script.includes("Dismount-DiskImage")) {
				assert.fail("must never dismount inherited attachment when post-audit CAS fails");
			}
			assert.fail(`unexpected script in Case E: ${script.slice(0, 120)}`);
		};
		const errE = await restoreSnapshot({ cwd: wtE, chain: "c-outer", generation: 1, ...winCommon }).then(
			() => assert.fail("expected chain-conflict"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(errE) && errE.code === "chain-conflict", String(errE));
		assert.match(errE.message, /left the previously attached image/u);
		assert.equal(
			psMock.win32Restore.unmountCalls,
			0,
			"outer rollbackLocalSwap never unmounts inherited attachment after CAS failure",
		);
		const { stateDir: stateE } = await resolveWorktreeStateDir(snapshots.imageDir, wtE);
		assert.ok(await readRestoreMarker(stateE), "restore.json preserved after inherited-attachment CAS failure");

		// Case F: owned mount succeeds and passes audit, then CAS fails and mount rollback confirms detach,
		// but the moved stamp triggers detachedImageShowsListing whose private read-only check leaves the image attached
		// (ReadOnlyCheckLeftAttached) -> recovery text gives Get-DiskImage inspection guidance and does NOT suggest `--force`.
		const wtF = join(root, "wt-f");
		await mountFolderOlderThanRestore(wtF);
		psMock.win32Restore = {
			mountStdout: () => ownedReceiptLine,
			unmountCalls: 0,
			// The empty folder the worktree mounts at, older than the restore: the restore records its listing.
			placedImageFiles: wtF,
			onMounted: (ctx) => {
				writeFileSync(ctx.imagePath, Buffer.alloc(4096, 5));
				truncateSync(ctx.imagePath, imageSizeBytes);
			},
			readOnlyAttachError: (imagePath, folder) =>
				new ReadOnlyCheckLeftAttached(
					imagePath,
					"vhdx-ntfs",
					folder,
					"simulated read-only check left attached",
					"unknown",
				),
		};
		psMock.handler = async (script) => {
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				// Advance chain head to generation 4 during audit so rollback CAS fails with chain-conflict!
				writeFileSync(wt1Img, Buffer.alloc(4096, 4));
				truncateSync(wt1Img, imageSizeBytes);
				await setupController.mount({ imagePath: wt1Img, mountPoint: wt1, format: "vhdx-ntfs" });
				const gen4 = await saveSnapshot({ cwd: wt1, chain: "c-outer", reason: "release", ...setupCommon });
				assert.equal(gen4.saved, true);
				return { exitCode: 0, stdout: `ACCESS\t2\t${wtF}\\\nCHECKED\n`, stderr: "" };
			}
			if (script.includes("Dismount-DiskImage")) {
				return { exitCode: 0, stdout: "ROLLED_BACK\t1\t1\n", stderr: "" };
			}
			assert.fail(`unexpected script in Case F: ${script.slice(0, 120)}`);
		};
		const errF = await restoreSnapshot({ cwd: wtF, chain: "c-outer", generation: 1, ...winCommon }).then(
			() => assert.fail("expected chain-conflict in Case F"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(errF) && errF.code === "chain-conflict", String(errF));
		assert.match(errF.message, /Get-DiskImage/u, errF.message);
		assert.ok(
			!/--force/u.test(errF.message),
			`must not suggest --force when read-only check left image attached: ${errF.message}`,
		);
		const { stateDir: stateF } = await resolveWorktreeStateDir(snapshots.imageDir, wtF);
		assert.ok(await readRestoreMarker(stateF), "restore.json preserved when read-only check left image attached");
	});

	test("fresh restore rollback keeps the image and restore record when no file list proves the image untouched", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-fresh-no-list-"));
		tempDirs.push(root);
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const imageSizeBytes = 16 * 1024 * 1024;
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).href,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes,
		};
		const mounted = new Set<string>();
		const setupController: SnapshotMountController = {
			async createImage({ imagePath, sizeBytes }) {
				writeFileSync(imagePath, Buffer.alloc(4096, 1));
				truncateSync(imagePath, sizeBytes);
			},
			async mount({ mountPoint }) {
				mkdirSync(mountPoint, { recursive: true });
				mounted.add(mountPoint);
			},
			async unmount({ mountPoint }) {
				mounted.delete(mountPoint);
			},
			async isMounted(mountPoint) {
				return mounted.has(mountPoint);
			},
		};
		const ownedReceiptLine = "MOUNTED\t1\t1\t3\t{D3}\t{P3}\t\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\\n";
		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		const setupCommon = { snapshots, agentDir, env: {}, mountController: setupController };
		const prepared = await prepareSnapshotBase({
			imageSizeBytes,
			setup: (mp) => writeFileSync(join(mp, "a.txt"), "hello\n"),
			...setupCommon,
		});
		const wt1 = join(root, "wt1");
		await initSnapshotWorktree({ cwd: wt1, baseId: prepared.base.baseId, chain: "c-nolist", ...setupCommon });
		const saved = await saveSnapshot({ cwd: wt1, chain: "c-nolist", reason: "release", ...setupCommon });
		assert.equal(saved.saved, true);

		// Case D setup WITHOUT placedImageFiles (no pre-mount listing): audit refuses and confirms detach,
		// so rollbackLocalSwap has no file list to prove the placed VHDX untouched and must keep both image & marker.
		const wtNoList = join(root, "wt-no-list");
		const unknownPath = join(root, "mystery-path");
		let rollbackAttempts = 0;
		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		psMock.handler = (script) => {
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				return {
					exitCode: 0,
					stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${wtNoList}\\\nCHECKED\n`,
					stderr: "",
				};
			}
			if (script.includes("Dismount-DiskImage")) {
				rollbackAttempts += 1;
				return { exitCode: 0, stdout: "ROLLED_BACK\t1\t1\n", stderr: "" };
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		const err = await restoreSnapshot({ cwd: wtNoList, chain: "c-nolist", snapshots, agentDir, env: {} }).then(
			() => assert.fail("expected mount-mismatch"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(err) && err.code === "mount-mismatch", String(err));
		assert.equal(rollbackAttempts, 1, "audit rollback detached once");
		assert.equal(psMock.win32Restore.unmountCalls, 0, "outer rollbackLocalSwap did not call unmount again");
		const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, wtNoList);
		const placedImage = join(stateDir, "worktree.vhdx");
		const marker = await readRestoreMarker(stateDir);
		assert.equal(marker?.phase, "installed", "restore.json stays when no file list proves the image untouched");
		assert.equal(existsSync(placedImage), true, "placed image stays at its path");
		assert.match(err.message, /may have been written to while attached/u);
		assert.match(err.message, /copy .* aside first/u);
	});

	test("outside-folder CLI rollback recovery preserves rollback operation, selected generation, and typed store/credential overrides and executes cleanly", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-cli-rollback-"));
		tempDirs.push(root);
		const storeDir = join(root, "typed-store");
		const baseStoreDir = join(root, "typed-base-store");
		const bogusDefaultStoreDir = join(root, "wrong-default-store");
		const agentDir = join(root, "agent");
		const callerCwd = join(root, "outside-caller");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(baseStoreDir, { recursive: true });
		mkdirSync(bogusDefaultStoreDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(callerCwd, { recursive: true });
		const imageSizeBytes = 16 * 1024 * 1024;
		const storeUrl = pathToFileURL(storeDir).href;
		const baseStoreUrl = pathToFileURL(baseStoreDir).href;
		const credFile = join(root, "store-cred.json");
		const baseCredFile = join(root, "base-cred.json");
		writeFileSync(credFile, "{}");
		writeFileSync(baseCredFile, "{}");

		// Configure a DIFFERENT default storage in agentDir/settings.json so any hint that drops --storage fails!
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				snapshots: {
					on: false,
					storage: pathToFileURL(bogusDefaultStoreDir).href,
					baseCacheDir: join(root, "bases"),
					imageDir: join(root, "images"),
					imageSizeBytes,
				},
			}),
		);

		const mounted = new Set<string>();
		const setupController: SnapshotMountController = {
			async createImage({ imagePath, sizeBytes }) {
				writeFileSync(imagePath, Buffer.alloc(4096, 1));
				truncateSync(imagePath, sizeBytes);
			},
			async mount({ mountPoint }) {
				mkdirSync(mountPoint, { recursive: true });
				mounted.add(mountPoint);
			},
			async unmount({ mountPoint }) {
				mounted.delete(mountPoint);
			},
			async isMounted(mountPoint) {
				return mounted.has(mountPoint);
			},
		};
		const ownedReceiptLine = "MOUNTED\t1\t1\t3\t{D3}\t{P3}\t\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\\n";

		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		const setupSnapshots = {
			on: true,
			storage: storeUrl,
			baseStorage: baseStoreUrl,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes,
		};
		const setupCommon = { snapshots: setupSnapshots, agentDir, env: {}, mountController: setupController };
		const prepared = await prepareSnapshotBase({
			imageSizeBytes,
			setup: (mp) => writeFileSync(join(mp, "a.txt"), "base\n"),
			...setupCommon,
		});
		const wt1 = join(root, "wt1");
		await initSnapshotWorktree({ cwd: wt1, baseId: prepared.base.baseId, chain: "c-cli", ...setupCommon });
		const gen1 = await saveSnapshot({ cwd: wt1, chain: "c-cli", reason: "release", ...setupCommon });
		assert.equal(gen1.saved, true);
		const { stateDir: wt1State } = await resolveWorktreeStateDir(setupSnapshots.imageDir, wt1);
		const wt1Img = join(wt1State, "worktree.vhdx");
		writeFileSync(wt1Img, Buffer.alloc(4096, 5));
		truncateSync(wt1Img, imageSizeBytes);
		await setupController.mount({ imagePath: wt1Img, mountPoint: wt1, format: "vhdx-ntfs" });
		const gen2 = await saveSnapshot({ cwd: wt1, chain: "c-cli", reason: "release", ...setupCommon });
		assert.equal(gen2.saved, true);

		// Run outside-folder CLI `rollback --generation 1`: post-mount audit fails with CONFIRMED detach while the
		// mounted VHDX stamp moved (so the detached image + restore.json are preserved and a runnable --force hint is printed).
		const targetFolder = join(root, "rollback-target");
		const unknownPath = join(root, "foreign-alias");
		psMock.win32Restore = {
			mountStdout: () => ownedReceiptLine,
			unmountCalls: 0,
			onMounted: (ctx) => {
				writeFileSync(ctx.imagePath, Buffer.alloc(4096, 9));
				truncateSync(ctx.imagePath, imageSizeBytes);
			},
		};
		psMock.handler = (script) => {
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				return {
					exitCode: 0,
					stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${targetFolder}\\\nCHECKED\n`,
					stderr: "",
				};
			}
			if (script.includes("Dismount-DiskImage")) {
				return { exitCode: 0, stdout: "ROLLED_BACK\t1\t1\n", stderr: "" };
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		const errLines: string[] = [];
		const outLines: string[] = [];
		const rc1 = await runSnapshotsCommand(
			[
				"rollback",
				"--chain",
				"c-cli",
				"--generation",
				"1",
				"--into",
				targetFolder,
				"--storage",
				storeUrl,
				"--credential-file",
				credFile,
				"--base-storage",
				baseStoreUrl,
				"--base-credential-file",
				baseCredFile,
				"--snapshots",
			],
			{
				cwd: callerCwd,
				agentDir,
				env: {},
				stdout: (line) => outLines.push(line),
				stderr: (line) => errLines.push(line),
			},
		);
		assert.notEqual(rc1, 0, "expected mount-mismatch refusal");
		const errText = errLines.join("\n");
		const cmdMatch = /running `(atomic snapshots [^`]+)` replaces that kept image/u.exec(errText);
		assert.ok(cmdMatch, `expected printed recovery command in stderr:\n${errText}`);
		const printedCmd = cmdMatch[1]!;
		assert.ok(
			printedCmd.startsWith("atomic snapshots rollback "),
			`recovery command must preserve rollback (not restore): ${printedCmd}`,
		);
		assert.ok(printedCmd.includes("--chain c-cli"), printedCmd);
		assert.ok(printedCmd.includes("--generation 1"), printedCmd);
		assert.ok(printedCmd.includes("--into "), printedCmd);
		assert.ok(printedCmd.includes("--storage "), printedCmd);
		assert.ok(printedCmd.includes("--credential-file "), printedCmd);
		assert.ok(printedCmd.includes("--base-storage "), printedCmd);
		assert.ok(printedCmd.includes("--base-credential-file "), printedCmd);
		assert.ok(printedCmd.includes("--snapshots"), printedCmd);
		assert.ok(printedCmd.includes("--force"), printedCmd);

		// Parse the printed command and actually execute it through runSnapshotsCommand once the conflict clears:
		// proves the printed rollback command works end-to-end (does not fail with generation-not-head or wrong store).
		const tokenizeShell = (cmd: string): string[] => {
			const tokens: string[] = [];
			for (const match of cmd.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/gu)) {
				tokens.push(match[1] ?? match[2] ?? match[3]!);
			}
			return tokens;
		};
		const retryTokens = tokenizeShell(printedCmd);
		assert.deepEqual(retryTokens.slice(0, 2), ["atomic", "snapshots"]);
		const retryArgs = retryTokens.slice(2);

		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		psMock.handler = (script) => {
			if (script.includes("Write-Output 'ATTACHED'")) return { exitCode: 0, stdout: "DETACHED\n", stderr: "" };
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				return { exitCode: 0, stdout: `ACCESS\t2\t${targetFolder}\\\nCHECKED\n`, stderr: "" };
			}
			assert.fail(`unexpected script on retry: ${script.slice(0, 120)}`);
		};
		const retryOut: string[] = [];
		const retryErr: string[] = [];
		const rc2 = await runSnapshotsCommand(retryArgs, {
			cwd: callerCwd,
			agentDir,
			env: {},
			stdout: (line) => retryOut.push(line),
			stderr: (line) => retryErr.push(line),
		});
		assert.equal(rc2, 0, `printed recovery command must succeed:\n${retryErr.join("\n")}`);
		const { stateDir: targetState } = await resolveWorktreeStateDir(setupSnapshots.imageDir, targetFolder);
		const marker = await readChainMarker(targetState);
		assert.equal(marker?.chain, "c-cli");
		assert.equal(marker?.generation, 3, "rolling back head gen 2 to gen 1 publishes gen 3");

		// 2. Host surface regression: `host restore --generation 1` with NO host-only flags must print
		// `atomic snapshots host restore` (not `atomic snapshots restore`, which fails generation-not-head) AND
		// preserve a supplied `--expect <file>` path without expanding its contents.
		const hostFolder = join(root, "host-restore-target");
		const expectFile = join(root, "host-expect.json");
		writeFileSync(expectFile, JSON.stringify({ generation: 1 }));
		psMock.win32Restore = {
			mountStdout: () => ownedReceiptLine,
			unmountCalls: 0,
			onMounted: (ctx) => {
				writeFileSync(ctx.imagePath, Buffer.alloc(4096, 8));
				truncateSync(ctx.imagePath, imageSizeBytes);
			},
		};
		psMock.handler = (script) => {
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				return {
					exitCode: 0,
					stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${hostFolder}\\\nCHECKED\n`,
					stderr: "",
				};
			}
			if (script.includes("Dismount-DiskImage")) return { exitCode: 0, stdout: "ROLLED_BACK\t1\t1\n", stderr: "" };
			assert.fail(`unexpected script in host restore: ${script.slice(0, 120)}`);
		};
		const hostErr1: string[] = [];
		const hostRc1 = await runSnapshotsCommand(
			[
				"host",
				"restore",
				"--chain",
				"c-cli",
				"--generation",
				"1",
				"--into",
				hostFolder,
				"--expect",
				expectFile,
				"--storage",
				storeUrl,
				"--base-storage",
				baseStoreUrl,
				"--snapshots",
			],
			{
				cwd: callerCwd,
				agentDir,
				env: {},
				stdout: () => {},
				stderr: (line) => hostErr1.push(line),
			},
		);
		assert.notEqual(hostRc1, 0);
		const hostMatch = /running `(atomic snapshots [^`]+)` replaces that kept image/u.exec(hostErr1.join("\n"));
		assert.ok(hostMatch, `expected host recovery command in stderr:\n${hostErr1.join("\n")}`);
		const hostCmd = hostMatch[1]!;
		assert.ok(hostCmd.startsWith("atomic snapshots host restore "), `must preserve host verb: ${hostCmd}`);
		assert.ok(hostCmd.includes("--expect "), `must preserve --expect file path: ${hostCmd}`);
		assert.ok(hostCmd.includes(expectFile), `must reference expect file path, not expanded JSON: ${hostCmd}`);

		// Execute the printed host recovery command once the conflict clears -> publishes generation 4!
		const hostRetryArgs = tokenizeShell(hostCmd).slice(2);
		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		psMock.handler = (script) => {
			if (script.includes("Write-Output 'ATTACHED'")) return { exitCode: 0, stdout: "DETACHED\n", stderr: "" };
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				return { exitCode: 0, stdout: `ACCESS\t2\t${hostFolder}\\\nCHECKED\n`, stderr: "" };
			}
			assert.fail(`unexpected script in host retry: ${script.slice(0, 120)}`);
		};
		const hostErr2: string[] = [];
		const hostRc2 = await runSnapshotsCommand(hostRetryArgs, {
			cwd: callerCwd,
			agentDir,
			env: {},
			stdout: () => {},
			stderr: (line) => hostErr2.push(line),
		});
		assert.equal(hostRc2, 0, `printed host restore command must succeed:\n${hostErr2.join("\n")}`);

		// 3. Settings-sources filter: when ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=global excludes "cli",
		// ignored CLI --storage / --credential-file overrides are NOT echoed in the recovery command.
		const globalOnlyAgentDir = join(root, "global-only-agent");
		mkdirSync(globalOnlyAgentDir, { recursive: true });
		writeFileSync(
			join(globalOnlyAgentDir, "settings.json"),
			JSON.stringify({
				snapshots: {
					on: true,
					chain: "c-cli",
					storage: storeUrl,
					baseStorage: baseStoreUrl,
					baseCacheDir: join(root, "bases"),
					imageDir: join(root, "images"),
					imageSizeBytes,
				},
			}),
		);
		const filteredFolder = join(root, "filtered-cli-target");
		psMock.win32Restore = {
			mountStdout: () => ownedReceiptLine,
			unmountCalls: 0,
			onMounted: (ctx) => {
				writeFileSync(ctx.imagePath, Buffer.alloc(4096, 7));
				truncateSync(ctx.imagePath, imageSizeBytes);
			},
		};
		psMock.handler = (script) => {
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				return {
					exitCode: 0,
					stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${filteredFolder}\\\nCHECKED\n`,
					stderr: "",
				};
			}
			if (script.includes("Dismount-DiskImage")) return { exitCode: 0, stdout: "ROLLED_BACK\t1\t1\n", stderr: "" };
			assert.fail(`unexpected script in settings-sources test: ${script.slice(0, 120)}`);
		};
		const filteredErr: string[] = [];
		await runSnapshotsCommand(
			[
				"rollback",
				"--chain",
				"c-cli",
				"--generation",
				"1",
				"--into",
				filteredFolder,
				"--storage",
				"file:///ignored-cli-store",
				"--credential-file",
				credFile,
			],
			{
				cwd: callerCwd,
				agentDir: globalOnlyAgentDir,
				env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "global" },
				stdout: () => {},
				stderr: (line) => filteredErr.push(line),
			},
		);
		const filteredMatch = /running `(atomic snapshots [^`]+)` replaces that kept image/u.exec(filteredErr.join("\n"));
		assert.ok(filteredMatch, `expected recovery command:\n${filteredErr.join("\n")}`);
		assert.ok(!filteredMatch[1]!.includes("--storage"), `must omit ignored CLI --storage: ${filteredMatch[1]}`);
		assert.ok(
			!filteredMatch[1]!.includes("--credential-file"),
			`must omit ignored CLI --credential-file: ${filteredMatch[1]}`,
		);

		// 4. Secret-bearing storage URLs (userinfo + ?sig=) NEVER appear in recovery commands:
		//    (a) Direct recoveryForceCommand omits invalid/credential-bearing URLs and prints only canonicalUrl for valid URLs.
		const secretUrl = "https://alice:s3cr3t@acct.blob.core.windows.net/snap?sig=topsecret";
		const secretBaseUrl = "https://bob:p4ss@acct.blob.core.windows.net/bases?sig=basesecret";
		const resolvedBase = resolveSnapshotStorageConfig({
			cwd: callerCwd,
			agentDir: globalOnlyAgentDir,
			env: {},
			cli: { on: true, storage: storeUrl, baseStorage: baseStoreUrl },
		});
		const cmdFromSecretConfig = recoveryForceCommand(
			"c-cli",
			filteredFolder,
			{ cwd: callerCwd, chain: "c-cli", generation: 1, rollback: true, into: filteredFolder, env: {} },
			{
				...resolvedBase,
				storage: secretUrl,
				storageSource: "cli",
				baseStorage: secretBaseUrl,
				baseStorageSource: "cli",
			},
		);
		for (const leaked of [
			"alice",
			"s3cr3t",
			"topsecret",
			"bob",
			"p4ss",
			"basesecret",
			"--storage",
			"--base-storage",
		]) {
			assert.ok(
				!cmdFromSecretConfig.includes(leaked),
				`recoveryForceCommand leaked ${leaked}: ${cmdFromSecretConfig}`,
			);
		}
		const cmdFromCanonicalizableConfig = recoveryForceCommand(
			"c-cli",
			filteredFolder,
			{ cwd: callerCwd, chain: "c-cli", generation: 1, rollback: true, into: filteredFolder, env: {} },
			{
				...resolvedBase,
				storage: "AZ://MyAcct/MyContainer/",
				storageSource: "cli",
				baseStorage: "AZ://BaseAcct/BaseContainer/",
				baseStorageSource: "cli",
			},
		);
		assert.ok(
			cmdFromCanonicalizableConfig.includes("--storage az://myacct/mycontainer"),
			`expected canonical --storage: ${cmdFromCanonicalizableConfig}`,
		);
		assert.ok(
			cmdFromCanonicalizableConfig.includes("--base-storage az://baseacct/basecontainer"),
			`expected canonical --base-storage: ${cmdFromCanonicalizableConfig}`,
		);

		//    (b) CLI text AND --json recovery commands never echo typed userinfo or ?sig= from --storage / --base-storage.
		const secretTextFolder = join(root, "secret-url-text");
		const secretJsonFolder = join(root, "secret-url-json");
		for (const [folder, asJson] of [
			[secretTextFolder, false],
			[secretJsonFolder, true],
		] as const) {
			psMock.win32Restore = {
				mountStdout: () => ownedReceiptLine,
				unmountCalls: 0,
				onMounted: (ctx) => {
					writeFileSync(ctx.imagePath, Buffer.alloc(4096, 6));
					truncateSync(ctx.imagePath, imageSizeBytes);
				},
			};
			psMock.handler = (script) => {
				if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
				if (script.includes("Write-Output ('ACCESS'")) {
					return {
						exitCode: 0,
						stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${folder}\\\nCHECKED\n`,
						stderr: "",
					};
				}
				if (script.includes("Dismount-DiskImage"))
					return { exitCode: 0, stdout: "ROLLED_BACK\t1\t1\n", stderr: "" };
				assert.fail(`unexpected script in secret-url test: ${script.slice(0, 120)}`);
			};
			const outBuf: string[] = [];
			const errBuf: string[] = [];
			const rcSecret = await runSnapshotsCommand(
				[
					"rollback",
					"--chain",
					"c-cli",
					"--generation",
					"1",
					"--into",
					folder,
					"--storage",
					secretUrl,
					"--base-storage",
					secretBaseUrl,
					...(asJson ? ["--json"] : []),
				],
				{
					cwd: callerCwd,
					agentDir: globalOnlyAgentDir,
					env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "global" },
					stdout: (line) => outBuf.push(line),
					stderr: (line) => errBuf.push(line),
				},
			);
			assert.notEqual(rcSecret, 0);
			const rendered = asJson
				? (JSON.parse(outBuf.join("\n")) as { error: { message: string } }).error.message
				: errBuf.join("\n");
			assert.match(rendered, /running `atomic snapshots rollback /u, rendered);
			for (const leaked of [
				"alice",
				"s3cr3t",
				"topsecret",
				"bob",
				"p4ss",
				"basesecret",
				"--storage",
				"--base-storage",
			]) {
				assert.ok(!rendered.includes(leaked), `CLI ${asJson ? "--json" : "text"} leaked ${leaked}: ${rendered}`);
			}
		}
	});
});

describe("a host fork into a folder Atomic mounts itself on Windows", () => {
	const ownedReceiptLine = "MOUNTED\t1\t1\t3\t{D3}\t{P3}\t\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\\n";

	/** Generation 1 of chain "src" in a store, saved with a stand-in mount, and the settings a fork into chain "dest" uses. */
	async function forkSource() {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-host-fork-"));
		tempDirs.push(root);
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const imageSizeBytes = 16 * 1024 * 1024;
		const snapshots = {
			on: true,
			storage: pathToFileURL(join(root, "store")).href,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes,
		};
		const mounted = new Set<string>();
		const setupController: SnapshotMountController = {
			async createImage({ imagePath, sizeBytes }) {
				writeFileSync(imagePath, Buffer.alloc(4096, 1));
				truncateSync(imagePath, sizeBytes);
			},
			async mount({ mountPoint }) {
				mkdirSync(mountPoint, { recursive: true });
				mounted.add(mountPoint);
			},
			async unmount({ mountPoint }) {
				mounted.delete(mountPoint);
			},
			async isMounted(mountPoint) {
				return mounted.has(mountPoint);
			},
		};
		// Saved as a Windows image, through the stand-in mount.
		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		const setupCommon = { snapshots, agentDir, env: {}, mountController: setupController };
		const prepared = await prepareSnapshotBase({
			imageSizeBytes,
			setup: (mp) => writeFileSync(join(mp, "a.txt"), "base\n"),
			...setupCommon,
		});
		const source = join(root, "source");
		await initSnapshotWorktree({ cwd: source, baseId: prepared.base.baseId, chain: "src", ...setupCommon });
		const saved = await saveSnapshot({ cwd: source, chain: "src", reason: "release", ...setupCommon });
		assert.equal(saved.saved, true);
		const fork = (into: string, settings: { readonly storage?: string } = {}) =>
			hostForkSnapshot({
				into,
				fromChain: "src",
				from: { storage: snapshots.storage },
				snapshots: { ...snapshots, chain: "dest", ...settings },
				agentDir,
				env: {},
			});
		/** The worktree's image path and record after a fork into `into`. */
		const state = async (into: string) => {
			const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, into);
			return { image: join(stateDir, "worktree.vhdx"), record: await readChainMarker(stateDir) };
		};
		return { root, imageDir: snapshots.imageDir, fork, state };
	}

	test("removes a dangling mount point of another worktree of its chain once it mounts, and records the fork", async () => {
		const t = await forkSource();
		// A worktree of chain "dest" whose image was detached without a release: its folder is still a mount point, which
		// Windows binds to the fork's volume too, since the two images share the chain's disk identity.
		const dangling = await makeRecordedWorktree(t.root, "dest", "wt-old");
		const into = join(t.root, "wt-fork");
		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		let removed: string | undefined;
		psMock.handler = (script, options) => {
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				return {
					exitCode: 0,
					stdout: `ACCESS\t2\t${dangling.mountPoint}\\\nACCESS\t2\t${into}\\\nCHECKED\n`,
					stderr: "",
				};
			}
			if (script.includes("Write-Output 'True'")) return { exitCode: 0, stdout: "False\n", stderr: "" };
			if (script.includes("Write-Output 'REMOVED'")) {
				removed = options?.env?.ATOMIC_EXTRA_PATH;
				return { exitCode: 0, stdout: "REMOVED\n", stderr: "" };
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		const forked = await t.fork(into);
		assert.equal(forked.chain, "dest");
		assert.equal(forked.generation, 0);
		assert.equal(
			removed,
			`${dangling.mountPoint}\\`,
			"the dangling mount point of the chain's other worktree is removed",
		);
		assert.equal((await t.state(into)).record?.chain, "dest", "the fork is recorded");
	});

	test("refuses, keeping its image and writing no record, when its volume shows a folder it can't account for", async () => {
		const t = await forkSource();
		const unknownPath = join(t.root, "someone-else");
		const volumeShows = (into: string) => (script: string) => {
			if (script.includes("Write-Output 'DONE'")) return { exitCode: 0, stdout: "DONE\n", stderr: "" };
			if (script.includes("Write-Output ('ACCESS'")) {
				return {
					exitCode: 0,
					stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${into}\\\nCHECKED\n`,
					stderr: "",
				};
			}
			return undefined;
		};

		// The check undoes the fork's own attach, and Windows confirms the image detached.
		const confirmed = join(t.root, "wt-confirmed");
		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		psMock.handler = (script) => {
			const answer = volumeShows(confirmed)(script);
			if (answer !== undefined) return answer;
			if (script.includes("Dismount-DiskImage")) return { exitCode: 0, stdout: "ROLLED_BACK\t1\t1\n", stderr: "" };
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		const detached = await t.fork(confirmed).then(
			() => assert.fail("expected the fork to refuse"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(detached) && detached.code === "mount-mismatch", String(detached));
		const confirmedState = await t.state(confirmed);
		assert.ok(
			detached.message.endsWith(
				"Windows confirmed that the image was detached when the fork rolled back its attach, which shows only that this " +
					"fork doesn't hold it: Atomic left " +
					`it at "${confirmedState.image}" and wrote no record of the worktree. Check that nothing else holds it before you ` +
					"delete it and fork again, or fork to another image path.",
			),
			detached.message,
		);
		assert.ok(
			detached.message.includes(`Windows reports "${confirmedState.image}" detached after the rollback`),
			detached.message,
		);
		for (const actor of ["Atomic detached", "fork detached", "the fork detaches"]) {
			assert.ok(
				!detached.message.includes(actor),
				`the message says what Windows reported, not who detached it: ${detached.message}`,
			);
		}
		assert.ok(existsSync(confirmedState.image), "the fork's image stays");
		assert.equal(confirmedState.record, undefined, "no record of the worktree");

		// Windows can't confirm the image detached: it may be attached all the same.
		const unconfirmed = join(t.root, "wt-unconfirmed");
		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		psMock.handler = (script) => {
			const answer = volumeShows(unconfirmed)(script);
			if (answer !== undefined) return answer;
			if (script.includes("Dismount-DiskImage")) return { exitCode: 1, stdout: "", stderr: "Volume is in use" };
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		const kept = await t.fork(unconfirmed).then(
			() => assert.fail("expected the fork to refuse"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(kept) && kept.code === "mount-mismatch", String(kept));
		const unconfirmedState = await t.state(unconfirmed);
		assert.match(
			kept.message,
			/The fork's image may be attached all the same, so Atomic left it at .* and wrote no record of the worktree\./u,
		);
		assert.ok(!kept.message.includes("mount helper"), "a fork that attached the image itself names no mount helper");
		assert.ok(existsSync(unconfirmedState.image), "the fork's image stays");
		assert.equal(unconfirmedState.record, undefined, "no record of the worktree");
		assert.equal(psMock.win32Restore.unmountCalls, 0, "the fork never unmounts on top of the check's own undo");
	});

	test("doesn't look for attached images of its chain before its base and generation check out", async () => {
		const t = await forkSource();
		// The worktree's base store doesn't hold the generation's base: the fork fails on its own, and a leftover image of
		// the chain that Windows still has attached is no business of a fork that can't go on.
		const emptyStore = join(t.root, "empty-store");
		mkdirSync(emptyStore);
		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		psMock.handler = (script) => assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		const refused = await t.fork(join(t.root, "wt-fork"), { storage: pathToFileURL(emptyStore).href }).then(
			() => assert.fail("expected the fork to refuse"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(refused) && refused.code === "base-unavailable", String(refused));
		assert.deepEqual(psMock.scripts, [], "no Windows command ran");
	});

	test("refuses before it places its image while an image of its chain is attached that Atomic can't reclaim", async () => {
		const t = await forkSource();
		const foreignImage = join(t.root, "foreign.vhdx");
		writeFileSync(foreignImage, Buffer.alloc(4096, 2));
		const into = join(t.root, "wt-fork");
		psMock.win32Restore = { mountStdout: () => ownedReceiptLine, unmountCalls: 0 };
		psMock.handler = (script) => {
			if (script.includes("Dismount-DiskImage")) assert.fail("must not dismount an image Atomic didn't record");
			if (script.includes("Write-Output 'DONE'")) {
				return { exitCode: 0, stdout: `DISK\t7\t${foreignImage}\nDONE\n`, stderr: "" };
			}
			assert.fail(`unexpected script: ${script.slice(0, 120)}`);
		};
		await assert.rejects(
			t.fork(into),
			(e: unknown) => isSnapshotError(e) && e.code === "mount-mismatch" && /not recorded by Atomic/u.test(e.message),
		);
		const after = await t.state(into);
		assert.equal(existsSync(after.image), false, "no image placed");
		assert.equal(after.record, undefined, "no record");
		assert.equal(psMock.win32Restore.mounted, undefined, "nothing mounted");
		assert.equal(existsSync(into), false, "the folder to mount at isn't made");
	});
});

const fixturePsBin = process.platform === "win32" ? windowsPowerShell() : pwshExecutable;

describe.runIf(fixturePsBin !== undefined)("PowerShell under-lock volume/partition verification fixtures", () => {
	const runUnderLockFixture = (options: {
		readonly script: string;
		readonly env: Readonly<Record<string, string>>;
		readonly prelude: string;
	}) => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-ps-lock-fixture-"));
		tempDirs.push(dir);
		const logFile = join(dir, "events.log");
		const scriptFile = join(dir, "run.ps1");
		const adminCheck =
			"([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)";
		const rewritten = options.script.replaceAll(adminCheck, "$true");
		writeFileSync(
			scriptFile,
			[
				"$ErrorActionPreference = 'Stop'",
				"$global:EventLog = $env:ATOMIC_FIXTURE_EVENT_LOG",
				"if (-not $global:EventLog) { throw 'Missing ATOMIC_FIXTURE_EVENT_LOG' }",
				"function Log-Event([string]$ev) { Add-Content -LiteralPath $global:EventLog -Value $ev }",
				"function Add-Type { param([Parameter(ValueFromRemainingArguments=$true)]$Rest) }",
				"class FakeVolHandle {",
				"  [string]$Vol",
				"  FakeVolHandle([string]$v) { $this.Vol = $v }",
				"  [void] Dispose() { Log-Event ('DISPOSE:' + $this.Vol) }",
				"}",
				"class AtomicWorktreeVolume {",
				"  static [FakeVolHandle] LockOnly([string]$v) {",
				"    Log-Event ('LOCK_ONLY:' + $v)",
				"    if ($global:RefuseLockVol -and $v -ieq $global:RefuseLockVol) { return $null }",
				"    if ($global:OnLockOnly) { & $global:OnLockOnly $v }",
				"    return [FakeVolHandle]::new($v)",
				"  }",
				"  static [void] DismountLocked([FakeVolHandle]$h) { Log-Event ('DISMOUNT_LOCKED:' + $h.Vol) }",
				"  static [FakeVolHandle] LockAndDismount([string]$v) { Log-Event ('LOCK_AND_DISMOUNT:' + $v); return [FakeVolHandle]::new($v) }",
				"}",
				"class AtomicMountPoint {",
				"  static [string] VolumeAt([string]$mp) {",
				"    if ($global:MountPointVolume) { return $global:MountPointVolume }",
				"    return $null",
				"  }",
				"  static [bool] Remove([string]$mp) { Log-Event ('MOUNT_REMOVE:' + $mp); $global:MountPointVolume = $null; return $true }",
				"}",
				options.prelude,
				rewritten,
				"",
			].join("\n"),
		);
		const psArgs =
			process.platform === "win32"
				? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptFile]
				: ["-NoProfile", "-NonInteractive", "-File", scriptFile];
		const res = spawnSync(fixturePsBin!, psArgs, {
			encoding: "utf8",
			env: { ...process.env, ...options.env, ATOMIC_FIXTURE_EVENT_LOG: logFile },
			timeout: 60_000,
		});
		const events = existsSync(logFile)
			? readFileSync(logFile, "utf8")
					.split(/\r?\n/u)
					.filter((l) => l.length > 0)
			: [];
		return { exitCode: res.status ?? -1, stdout: res.stdout, stderr: res.stderr, events };
	};

	test("reclaim refuses without DismountLocked or Dismount-DiskImage when volume set changes or becomes unknown under held locks, or when a later lock fails", () => {
		const id = chainExpectedWindowsIdentity("chain-ps-reclaim");
		const diskGuid = `{${id.diskGuid}}`;
		const partGuid1 = `{${id.partitionGuids[0]}}`;
		const partGuid2 = `{${id.partitionGuids[1]}}`;
		const vol1 = "\\\\?\\Volume{11111111-1111-1111-1111-111111111111}\\";
		const vol2 = "\\\\?\\Volume{22222222-2222-2222-2222-222222222222}\\";
		const script = windowsReclaimDetachedLeftoverScript("C:\\images\\wt-1\\worktree.vhdx", id, {
			diskNumber: 4,
			diskGuid,
		});

		// 1. Volume/partition membership changes after LockOnly(vol1) succeeds: second partition+volume appears under lock.
		const changed = runUnderLockFixture({
			script,
			env: { ATOMIC_IMAGE_PATH: "C:\\images\\wt-1\\worktree.vhdx", ATOMIC_DISK_GUID: diskGuid },
			prelude: [
				"$global:Attached = $true",
				`$global:Parts = @([pscustomobject]@{ PartitionNumber = 1; Guid = '${partGuid1}'; Type = 'Basic'; Size = 1048576; AccessPaths = @('${vol1}') })`,
				`$global:OnLockOnly = { param($v) $global:Parts = @([pscustomobject]@{ PartitionNumber = 1; Guid = '${partGuid1}'; Type = 'Basic'; Size = 1048576; AccessPaths = @('${vol1}') }, [pscustomobject]@{ PartitionNumber = 2; Guid = '${partGuid2}'; Type = 'Basic'; Size = 1048576; AccessPaths = @('${vol2}') }) }`,
				"function Get-DiskImage { param($ImagePath) [pscustomobject]@{ ImagePath = $ImagePath; Attached = $global:Attached } }",
				`function Get-Disk { param([Parameter(ValueFromPipeline=$true)]$InputObject) [pscustomobject]@{ Number = 4; Guid = '${diskGuid}'; NumberOfPartitions = $global:Parts.Count } }`,
				"function Get-Partition { param($DiskNumber) $global:Parts }",
				"function Dismount-DiskImage { param($ImagePath) Log-Event ('DISMOUNT_IMAGE:' + $ImagePath); $global:Attached = $false }",
			].join("\n"),
		});
		assert.equal(changed.exitCode, 5, `expected WRONG_DISK (5), got ${changed.exitCode}: ${changed.stderr}`);
		assert.equal(changed.stdout.trim(), "WRONG_DISK");
		assert.ok(changed.events.includes(`LOCK_ONLY:${vol1.slice(0, -1)}`), JSON.stringify(changed.events));
		assert.ok(changed.events.includes(`DISPOSE:${vol1.slice(0, -1)}`), JSON.stringify(changed.events));
		assert.ok(
			!changed.events.some((e) => e.startsWith("DISMOUNT_LOCKED:") || e.startsWith("DISMOUNT_IMAGE:")),
			`changed volume under lock must never dismount: ${JSON.stringify(changed.events)}`,
		);

		// 2. Volume identity becomes unresolvable/unknown under held lock (partition drops AccessPaths and Get-Volume returns nothing).
		const unknownVol = runUnderLockFixture({
			script,
			env: { ATOMIC_IMAGE_PATH: "C:\\images\\wt-1\\worktree.vhdx", ATOMIC_DISK_GUID: diskGuid },
			prelude: [
				"$global:Attached = $true",
				`$global:Parts = @([pscustomobject]@{ PartitionNumber = 1; Guid = '${partGuid1}'; Type = 'Basic'; Size = 1048576; AccessPaths = @('${vol1}') })`,
				`$global:OnLockOnly = { param($v) $global:Parts = @([pscustomobject]@{ PartitionNumber = 1; Guid = '${partGuid1}'; Type = 'Basic'; Size = 1048576; AccessPaths = @() }) }`,
				"function Get-DiskImage { param($ImagePath) [pscustomobject]@{ ImagePath = $ImagePath; Attached = $global:Attached } }",
				`function Get-Disk { param([Parameter(ValueFromPipeline=$true)]$InputObject) [pscustomobject]@{ Number = 4; Guid = '${diskGuid}'; NumberOfPartitions = $global:Parts.Count } }`,
				"function Get-Partition { param($DiskNumber) $global:Parts }",
				"function Get-Volume { param($Partition) @() }",
				"function Dismount-DiskImage { param($ImagePath) Log-Event ('DISMOUNT_IMAGE:' + $ImagePath); $global:Attached = $false }",
			].join("\n"),
		});
		assert.notEqual(unknownVol.exitCode, 0, "unknown volume under lock must refuse");
		assert.ok(unknownVol.events.includes(`DISPOSE:${vol1.slice(0, -1)}`), JSON.stringify(unknownVol.events));
		assert.ok(
			!unknownVol.events.some((e) => e.startsWith("DISMOUNT_LOCKED:") || e.startsWith("DISMOUNT_IMAGE:")),
			`unknown volume under lock must never dismount: ${JSON.stringify(unknownVol.events)}`,
		);

		// 3. Multi-volume disk where LockOnly fails on the second volume: first handle is disposed with zero dismounts.
		const busySecond = runUnderLockFixture({
			script,
			env: { ATOMIC_IMAGE_PATH: "C:\\images\\wt-1\\worktree.vhdx", ATOMIC_DISK_GUID: diskGuid },
			prelude: [
				"$global:Attached = $true",
				`$global:RefuseLockVol = '${vol2.slice(0, -1)}'`,
				`$global:Parts = @([pscustomobject]@{ PartitionNumber = 1; Guid = '${partGuid1}'; Type = 'Basic'; Size = 1048576; AccessPaths = @('${vol1}') }, [pscustomobject]@{ PartitionNumber = 2; Guid = '${partGuid2}'; Type = 'Basic'; Size = 1048576; AccessPaths = @('${vol2}') })`,
				"function Get-DiskImage { param($ImagePath) [pscustomobject]@{ ImagePath = $ImagePath; Attached = $global:Attached } }",
				`function Get-Disk { param([Parameter(ValueFromPipeline=$true)]$InputObject) [pscustomobject]@{ Number = 4; Guid = '${diskGuid}'; NumberOfPartitions = $global:Parts.Count } }`,
				"function Get-Partition { param($DiskNumber) $global:Parts }",
				"function Dismount-DiskImage { param($ImagePath) Log-Event ('DISMOUNT_IMAGE:' + $ImagePath); $global:Attached = $false }",
			].join("\n"),
		});
		assert.equal(busySecond.exitCode, 3, `expected IN_USE (3), got ${busySecond.exitCode}: ${busySecond.stderr}`);
		assert.equal(busySecond.stdout.trim(), "IN_USE");
		assert.ok(busySecond.events.includes(`LOCK_ONLY:${vol1.slice(0, -1)}`), JSON.stringify(busySecond.events));
		assert.ok(busySecond.events.includes(`LOCK_ONLY:${vol2.slice(0, -1)}`), JSON.stringify(busySecond.events));
		assert.ok(busySecond.events.includes(`DISPOSE:${vol1.slice(0, -1)}`), JSON.stringify(busySecond.events));
		assert.ok(
			!busySecond.events.some((e) => e.startsWith("DISMOUNT_LOCKED:") || e.startsWith("DISMOUNT_IMAGE:")),
			`failed second lock must never dismount prior volume: ${JSON.stringify(busySecond.events)}`,
		);
	});

	test("receipt rollback refuses without DismountLocked, Remove-PartitionAccessPath, or Dismount-DiskImage when disk volume membership changes under lock, and succeeds when unchanged", () => {
		const vol1 = SAMPLE_RECEIPT.volumePath;
		const vol2 = "\\\\?\\Volume{22222222-aaaa-bbbb-cccc-000000000002}\\";
		const mp = "C:\\work\\wt-rb\\";
		const script = windowsDetachOnlyTargetPathScript(SAMPLE_RECEIPT);
		const baseEnv = {
			ATOMIC_IMAGE_PATH: "C:\\images\\wt-rb\\worktree.vhdx",
			ATOMIC_MOUNT_POINT: mp,
			ATOMIC_DISK_GUID: SAMPLE_RECEIPT.diskGuid,
			ATOMIC_PART_GUID: SAMPLE_RECEIPT.partitionGuid,
			ATOMIC_VOL_PATH: vol1,
		};

		// 1. Receipt partition & volume stay intact, but an extra volume appears on the disk after LockOnly(vol1).
		const changed = runUnderLockFixture({
			script,
			env: baseEnv,
			prelude: [
				"$global:Attached = $true",
				`$global:MountPointVolume = '${vol1}'`,
				`$global:Parts = @([pscustomobject]@{ PartitionNumber = 1; Guid = '${SAMPLE_RECEIPT.partitionGuid}'; Type = 'Basic'; Size = 1048576; AccessPaths = @('${vol1}', '${mp}') })`,
				`$global:OnLockOnly = { param($v) $global:Parts = @([pscustomobject]@{ PartitionNumber = 1; Guid = '${SAMPLE_RECEIPT.partitionGuid}'; Type = 'Basic'; Size = 1048576; AccessPaths = @('${vol1}', '${mp}') }, [pscustomobject]@{ PartitionNumber = 2; Guid = '{P-NEW}'; Type = 'Basic'; Size = 1048576; AccessPaths = @('${vol2}') }) }`,
				"function Get-DiskImage { param($ImagePath) [pscustomobject]@{ ImagePath = $ImagePath; Attached = $global:Attached } }",
				`function Get-Disk { param([Parameter(ValueFromPipeline=$true)]$InputObject) [pscustomobject]@{ Number = 3; Guid = '${SAMPLE_RECEIPT.diskGuid}'; NumberOfPartitions = $global:Parts.Count } }`,
				"function Get-Partition { param($DiskNumber, $PartitionNumber) if ($PartitionNumber) { @($global:Parts | Where-Object { $_.PartitionNumber -eq $PartitionNumber }) } else { $global:Parts } }",
				"function Remove-PartitionAccessPath { param($InputObject, $AccessPath) Log-Event ('REMOVE_PATH:' + $AccessPath) }",
				"function Dismount-DiskImage { param($ImagePath) Log-Event ('DISMOUNT_IMAGE:' + $ImagePath); $global:Attached = $false }",
			].join("\n"),
		});
		assert.notEqual(changed.exitCode, 0, `expected refusal on changed volume set under lock: ${changed.stdout}`);
		assert.ok(changed.events.includes(`LOCK_ONLY:${vol1.slice(0, -1)}`), JSON.stringify(changed.events));
		assert.ok(changed.events.includes(`DISPOSE:${vol1.slice(0, -1)}`), JSON.stringify(changed.events));
		assert.ok(
			!changed.events.some(
				(e) => e.startsWith("DISMOUNT_LOCKED:") || e.startsWith("REMOVE_PATH:") || e.startsWith("DISMOUNT_IMAGE:"),
			),
			`changed volume set under lock must perform zero mutations: ${JSON.stringify(changed.events)}`,
		);

		// 2. Unchanged volume/partition set under lock succeeds in strict order: LockOnly -> DismountLocked -> Remove -> Dismount -> Dispose.
		const okRun = runUnderLockFixture({
			script,
			env: baseEnv,
			prelude: [
				"$global:Attached = $true",
				`$global:MountPointVolume = '${vol1}'`,
				`$global:Parts = @([pscustomobject]@{ PartitionNumber = 1; Guid = '${SAMPLE_RECEIPT.partitionGuid}'; Type = 'Basic'; Size = 1048576; AccessPaths = @('${vol1}', '${mp}') })`,
				"function Get-DiskImage { param($ImagePath) [pscustomobject]@{ ImagePath = $ImagePath; Attached = $global:Attached } }",
				`function Get-Disk { param([Parameter(ValueFromPipeline=$true)]$InputObject) [pscustomobject]@{ Number = 3; Guid = '${SAMPLE_RECEIPT.diskGuid}'; NumberOfPartitions = $global:Parts.Count } }`,
				"function Get-Partition { param($DiskNumber, $PartitionNumber) if ($PartitionNumber) { @($global:Parts | Where-Object { $_.PartitionNumber -eq $PartitionNumber }) } else { $global:Parts } }",
				`function Remove-PartitionAccessPath { param($InputObject, $AccessPath) Log-Event ('REMOVE_PATH:' + $AccessPath); $global:MountPointVolume = $null; $global:Parts = @([pscustomobject]@{ PartitionNumber = 1; Guid = '${SAMPLE_RECEIPT.partitionGuid}'; Type = 'Basic'; Size = 1048576; AccessPaths = @('${vol1}') }) }`,
				"function Dismount-DiskImage { param($ImagePath) Log-Event ('DISMOUNT_IMAGE:' + $ImagePath); $global:Attached = $false }",
			].join("\n"),
		});
		assert.equal(okRun.exitCode, 0, `expected happy rollback to succeed: ${okRun.stderr}\n${okRun.stdout}`);
		assert.equal(okRun.stdout.trim(), "ROLLED_BACK\t1\t1");
		assert.deepEqual(okRun.events, [
			`LOCK_ONLY:${vol1.slice(0, -1)}`,
			`DISMOUNT_LOCKED:${vol1.slice(0, -1)}`,
			`REMOVE_PATH:${mp}`,
			"DISMOUNT_IMAGE:C:\\images\\wt-rb\\worktree.vhdx",
			`DISPOSE:${vol1.slice(0, -1)}`,
		]);

		// 3. Missing/zero Get-DiskImage records fail closed on windowsIsImageAttachedScript.
		const missingAttach = runUnderLockFixture({
			script: windowsIsImageAttachedScript(),
			env: { ATOMIC_IMAGE_PATH: "C:\\images\\missing\\worktree.vhdx" },
			prelude: "function Get-DiskImage { param($ImagePath) @() }",
		});
		assert.notEqual(missingAttach.exitCode, 0, "zero Get-DiskImage records must never return False");
		assert.ok(!missingAttach.stdout.includes("False"), missingAttach.stdout);
	});
});

describe.runIf(elevatedWindows)("Windows real VHDX leftover reclaim after killed detach", () => {
	test("reclaims a leftover attached image with no access path so restore --into W2 succeeds with W's files", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-win-v3-reclaim-")));
		tempDirs.push(root);
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).href,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes: 256 * 1024 * 1024,
		};
		const common = { snapshots, agentDir, env: {} };
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: 256 * 1024 * 1024,
			setup: (mp) => writeFileSync(join(mp, "README.md"), "base\n"),
			...common,
		});
		const wt1 = join(root, "wt1");
		const wt2 = join(root, "wt2");
		const wt3 = join(root, "wt3");
		cleanups.push(async () => {
			await saveSnapshot({ cwd: wt3, chain: "v3", reason: "release", ...common }).catch(() => undefined);
			await saveSnapshot({ cwd: wt2, chain: "v3", reason: "release", ...common }).catch(() => undefined);
			await saveSnapshot({ cwd: wt1, chain: "v3", reason: "release", ...common }).catch(() => undefined);
		});

		await initSnapshotWorktree({ cwd: wt1, baseId: prepared.base.baseId, chain: "v3", ...common });
		writeFileSync(join(wt1, "hello.txt"), "from-wt1\n");
		const gen1 = await saveSnapshot({ cwd: wt1, chain: "v3", reason: "release", ...common });
		assert.equal(gen1.saved, true);
		await restoreSnapshot({ cwd: wt1, chain: "v3", ...common });

		// 1. While wt1 is still mounted, restoring into wt3 must refuse BEFORE touching wt3.
		await assert.rejects(
			restoreSnapshot({ cwd: wt3, chain: "v3", ...common }),
			(err: unknown) => isSnapshotError(err) && err.code === "mount-mismatch" && /still mounted/u.test(err.message),
		);
		assert.equal(existsSync(wt3), false, "wt3 was never created on refusal");
		const { stateDir: wt3State } = await resolveWorktreeStateDir(snapshots.imageDir, wt3);
		assert.equal(await readRestoreMarker(wt3State), undefined, "wt3 has no restore.json on refusal");

		// 2. Simulate killed idle release: remove wt1's access path WITHOUT dismounting the VHDX.
		const { stateDir: wt1State } = await resolveWorktreeStateDir(snapshots.imageDir, wt1);
		const wt1Image = join(wt1State, "worktree.vhdx");
		const stripPath = await actualRunCommandAsync("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			`$img = '${wt1Image.replace(/'/gu, "''")}'; $mp = '${wt1.replace(/'/gu, "''")}\\'; $disk = Get-DiskImage -ImagePath $img | Get-Disk; foreach ($pt in @(Get-Partition -DiskNumber $disk.Number)) { if ($pt.AccessPaths -and ($pt.AccessPaths | Where-Object { $_.TrimEnd('\\') -ieq $mp.TrimEnd('\\') })) { Remove-PartitionAccessPath -InputObject $pt -AccessPath $mp } }; (Get-DiskImage -ImagePath $img).Attached`,
		]);
		assert.equal(stripPath.exitCode, 0, stripPath.stderr);
		assert.equal(stripPath.stdout.trim(), "True", "wt1 image stays attached with no access path");

		// 3. Restoring chain v3 into wt2 must reclaim wt1's leftover and succeed with wt1's saved files.
		const restored = await restoreSnapshot({ cwd: wt2, chain: "v3", ...common });
		assert.equal(restored.status, "restored");
		assert.equal(readFileSync(join(wt2, "hello.txt"), "utf8"), "from-wt1\n");
		writeFileSync(join(wt2, "after.txt"), "writable\n");
		assert.equal(readFileSync(join(wt2, "after.txt"), "utf8"), "writable\n");

		const checkDetached = await actualRunCommandAsync("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			`(Get-DiskImage -ImagePath '${wt1Image.replace(/'/gu, "''")}').Attached`,
		]);
		assert.equal(checkDetached.stdout.trim(), "False", "wt1 leftover image was dismounted");
	}, 600_000);

	test("removes a dangling mount point from a detached worktree of the same chain so F3 is the sole mount", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-win-h553-")));
		tempDirs.push(root);
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).href,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes: 256 * 1024 * 1024,
		};
		const common = { snapshots, agentDir, env: {} };
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: 256 * 1024 * 1024,
			setup: (mp) => writeFileSync(join(mp, "README.md"), "base\n"),
			...common,
		});
		const wt = join(root, "wt");
		const f3 = join(root, "f3");
		cleanups.push(async () => {
			await saveSnapshot({ cwd: f3, chain: "h553", reason: "release", ...common }).catch(() => undefined);
			await saveSnapshot({ cwd: wt, chain: "h553", reason: "release", ...common }).catch(() => undefined);
		});

		await initSnapshotWorktree({ cwd: wt, baseId: prepared.base.baseId, chain: "h553", ...common });
		writeFileSync(join(wt, "a.txt"), "turn 1\n");
		const gen1 = await saveSnapshot({ cwd: wt, chain: "h553", reason: "release", ...common });
		assert.equal(gen1.saved, true);
		await restoreSnapshot({ cwd: wt, chain: "h553", ...common });

		// Detach wt's VHDX directly without removing wt's folder mount point (simulating reboot / killed detach).
		const { stateDir: wtState } = await resolveWorktreeStateDir(snapshots.imageDir, wt);
		const wtImage = join(wtState, "worktree.vhdx");
		const dismountOnly = await actualRunCommandAsync("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			`Dismount-DiskImage -ImagePath '${wtImage.replace(/'/gu, "''")}' | Out-Null; (Get-DiskImage -ImagePath '${wtImage.replace(/'/gu, "''")}').Attached`,
		]);
		assert.equal(dismountOnly.exitCode, 0, dismountOnly.stderr);
		assert.equal(dismountOnly.stdout.trim(), "False");

		// Restore chain h553 into F3: F3 must be the ONLY mount point of F3's volume (wt must not stay bound to F3).
		const restored = await restoreSnapshot({ cwd: f3, chain: "h553", ...common });
		assert.equal(restored.status, "restored");
		assert.equal(readFileSync(join(f3, "a.txt"), "utf8"), "turn 1\n");
		writeFileSync(join(f3, "only-in-f3.txt"), "f3\n");

		const { stateDir: f3State } = await resolveWorktreeStateDir(snapshots.imageDir, f3);
		const f3Image = join(f3State, "worktree.vhdx");
		const checkPaths = await actualRunCommandAsync(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-Command",
				windowsReadImageAccessPathsScript(),
			],
			{ env: { ...process.env, ATOMIC_IMAGE_PATH: f3Image } },
		);
		assert.equal(checkPaths.exitCode, 0, checkPaths.stderr);
		const mountedPaths = parseImageAccessPaths(checkPaths.stdout);
		assert.equal(mountedPaths.length, 1, `expected only F3 mounted, got: ${JSON.stringify(mountedPaths)}`);
		assert.equal(mountedPaths[0]!.replace(/[\\/]+$/u, "").toLowerCase(), f3.toLowerCase());
		assert.equal(existsSync(join(wt, "only-in-f3.txt")), false, "wt must not show F3's volume");

		// Release F3, then restore back into wt (which had a dangling mount point): target dangling mount point clears cleanly.
		const relF3 = await saveSnapshot({ cwd: f3, chain: "h553", reason: "release", ...common });
		assert.equal(relF3.saved, true);
		const restoredWt = await restoreSnapshot({ cwd: wt, chain: "h553", force: true, ...common });
		assert.equal(restoredWt.status, "restored");
		assert.equal(readFileSync(join(wt, "only-in-f3.txt"), "utf8"), "f3\n");
	}, 600_000);
});
