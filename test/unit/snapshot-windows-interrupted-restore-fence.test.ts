import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	truncateSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import {
	runCommandAsync as actualRunCommandAsync,
	checkWindowsImageAttachmentState,
	readBackingFileStamp,
	windowsImageAttachmentStateScript,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	initSnapshotWorktree,
	isSnapshotError,
	prepareSnapshotBase,
	restoreSnapshot,
	restoreSnapshotInternal,
	rollbackSnapshot,
	SnapshotError,
	type SnapshotMountContext,
	type SnapshotMountController,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	readRestoreMarker,
	resolveWorktreeStateDir,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import {
	readWorktreeListing,
	worktreeMatchesRecordedListing,
} from "../../packages/coding-agent/src/core/snapshots/worktree-changes.js";
import { mountFolderOlderThanRestore } from "../helpers/snapshot-image-fixtures.js";
import {
	createWindowsStorageStandIn,
	emptyModel,
	imageDisk,
	pwshExecutable,
	type WindowsStorageStandIn,
} from "../helpers/windows-storage-stand-in.js";

const mockState = vi.hoisted(() => ({
	win32Mode: false,
	attachmentAnswer: "unknown" as "detached" | "attached" | "unknown",
	mountHook: undefined as ((ctx: SnapshotMountContext) => Promise<void> | void) | undefined,
	unmountHook: undefined as ((ctx: SnapshotMountContext) => Promise<void> | void) | undefined,
	unmountCalls: 0,
	/** When set, the stand-in controller reports what it has mounted, as Windows' does. */
	mounted: undefined as Set<string> | undefined,
	/** When set in win32Mode, stand-in read-only image checks walk this folder's real files. */
	readOnlyRoot: undefined as string | undefined,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/image-platform.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/image-platform.js")>();
	return {
		...actual,
		platformImageFormat: (...args: Parameters<typeof actual.platformImageFormat>) =>
			mockState.win32Mode ? "vhdx-ntfs" : actual.platformImageFormat(...args),
		assignWorktreeImageIdentity: (async (...args: Parameters<typeof actual.assignWorktreeImageIdentity>) =>
			mockState.win32Mode
				? undefined
				: actual.assignWorktreeImageIdentity(...args)) as typeof actual.assignWorktreeImageIdentity,
		builtInImageDetached: (async (...args: Parameters<typeof actual.builtInImageDetached>) =>
			mockState.win32Mode
				? mockState.attachmentAnswer === "detached"
				: await actual.builtInImageDetached(...args)) as typeof actual.builtInImageDetached,
		checkWindowsImageAttachmentState: (async (
			imagePath: string,
			signal?: AbortSignal,
			platform?: NodeJS.Platform,
		) => {
			if (mockState.win32Mode) return mockState.attachmentAnswer;
			return await actual.checkWindowsImageAttachmentState(imagePath, signal, platform);
		}) as typeof actual.checkWindowsImageAttachmentState,
		resolveMountController: (opts: Parameters<typeof actual.resolveMountController>[0]) => {
			if (mockState.win32Mode && opts.mountController === undefined && !opts.mountHelper) {
				return {
					async prepareMountPoint(mountPoint: string) {
						mkdirSync(mountPoint, { recursive: true });
					},
					async mount(ctx: SnapshotMountContext) {
						mkdirSync(ctx.mountPoint, { recursive: true });
						await mockState.mountHook?.(ctx);
						mockState.mounted?.add(ctx.mountPoint);
					},
					async unmount(ctx: SnapshotMountContext) {
						mockState.unmountCalls += 1;
						await mockState.unmountHook?.(ctx);
						mockState.mounted?.delete(ctx.mountPoint);
					},
					async isMounted(mountPoint: string) {
						return mockState.mounted?.has(mountPoint) ?? false;
					},
				} satisfies SnapshotMountController;
			}
			return actual.resolveMountController(opts);
		},
	};
});

// The stand-in images here hold no file system: on Windows, the read-only check of a restored image before its mount
// finds no listing to record, as for an image Windows can't read.
vi.mock("../../packages/coding-agent/src/core/snapshots/detached-image.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/detached-image.js")>();
	return {
		...actual,
		readDetachedImageListing: (async (...args: Parameters<typeof actual.readDetachedImageListing>) =>
			mockState.win32Mode
				? mockState.readOnlyRoot !== undefined
					? await readWorktreeListing(mockState.readOnlyRoot)
					: undefined
				: await actual.readDetachedImageListing(...args)) as typeof actual.readDetachedImageListing,
		detachedImageShowsListing: (async (...args: Parameters<typeof actual.detachedImageShowsListing>) => {
			if (!mockState.win32Mode) return await actual.detachedImageShowsListing(...args);
			if (mockState.readOnlyRoot === undefined) return undefined;
			const [imagePath, _format, expectedListing, expectedFile] = args;
			if (expectedListing === undefined || expectedFile === undefined) return undefined;
			const stamp = await readBackingFileStamp(imagePath).catch(() => undefined);
			if (stamp === undefined || stamp.dev !== expectedFile.dev || stamp.ino !== expectedFile.ino) return undefined;
			return (await worktreeMatchesRecordedListing(mockState.readOnlyRoot, expectedListing)) ? stamp : undefined;
		}) as typeof actual.detachedImageShowsListing,
	};
});

const elevatedWindows = process.platform === "win32" && spawnSync("net", ["session"], { stdio: "ignore" }).status === 0;
const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
const standIns: WindowsStorageStandIn[] = [];

afterEach(async () => {
	mockState.win32Mode = false;
	mockState.attachmentAnswer = "unknown";
	mockState.mountHook = undefined;
	mockState.unmountHook = undefined;
	mockState.unmountCalls = 0;
	mockState.mounted = undefined;
	mockState.readOnlyRoot = undefined;
	vi.useRealTimers();
	vi.restoreAllMocks();
	while (standIns.length > 0) standIns.pop()!.dispose();
	while (cleanups.length > 0) await Promise.resolve(cleanups.pop()!()).catch(() => {});
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Windows interrupted-restore attachment ownership fence", () => {
	test("shipped checkWindowsImageAttachmentState passes path via ATOMIC_CHECK_IMAGE env and fails closed at the spawn boundary", async (context) => {
		const script = windowsImageAttachmentStateScript();
		assert.ok(script.includes("NOTADMIN"), "requires administrator check");
		assert.ok(script.includes("$img = $env:ATOMIC_CHECK_IMAGE"), "passes path as env data, never interpolated");
		assert.ok(script.includes("$records = @(Get-DiskImage -ImagePath $img)"), "collects Get-DiskImage records");
		assert.ok(script.includes("$records.Count -ne 1"), "requires exactly one Get-DiskImage record");
		assert.ok(script.includes("$di.Attached -is [bool]"), "requires strict boolean Attached property");
		assert.ok(!/SilentlyContinue/iu.test(script), "never suppresses CIM/Storage errors");
		assert.ok(!/Test-Path/iu.test(script), "never infers detached from file absence");
		assert.ok(!/\.exe\b/iu.test(script), "spawns no bare executables");

		if (process.platform === "win32") {
			// On Windows, the real PowerShell script execution tests below exercise the real host/stand-in directly.
			context.skip("POSIX spawn-boundary stand-in test");
		}

		// Install a real executable fake `powershell.exe` on PATH to exercise the shipped
		// `checkWindowsImageAttachmentState` -> `runCommandAsync` -> `spawn` path with zero mocks.
		const fakeBin = mkdtempSync(join(tmpdir(), "atomic-fake-ps-fence-"));
		tempDirs.push(fakeBin);
		const recordFile = join(fakeBin, "captured.txt");
		const outFile = join(fakeBin, "reply.out");
		const codeFile = join(fakeBin, "reply.code");
		const fakePs = join(fakeBin, "powershell.exe");
		writeFileSync(
			fakePs,
			[
				"#!/bin/sh",
				'd=$(dirname "$0")',
				'printf \'%s\\0%s\' "$ATOMIC_CHECK_IMAGE" "$6" > "$d/captured.txt"',
				'if [ -f "$d/reply.out" ]; then cat "$d/reply.out"; fi',
				'if [ -f "$d/reply.code" ]; then exit "$(cat "$d/reply.code")"; fi',
				"exit 0",
			].join("\n"),
		);
		chmodSync(fakePs, 0o755);
		const savedPath = process.env.PATH;
		process.env.PATH = `${fakeBin}${delimiter}${savedPath ?? ""}`;
		cleanups.push(() => {
			process.env.PATH = savedPath;
		});

		const setReply = (stdout: string, code: number): void => {
			writeFileSync(outFile, stdout);
			writeFileSync(codeFile, String(code));
		};

		// Positive DETACHED readback, verifying typographic quotes arrive intact in ATOMIC_CHECK_IMAGE
		// and the exact windowsImageAttachmentStateScript() is passed via -Command.
		const typographicPath = "C:\\work\u2018quote\u2019\\worktree.vhdx";
		setReply("DETACHED\n", 0);
		assert.equal(await checkWindowsImageAttachmentState(typographicPath, undefined, "win32"), "detached");
		const [capturedEnvPath, capturedScript] = readFileSync(recordFile, "utf8").split("\0");
		assert.equal(capturedEnvPath, typographicPath, "shipped helper hands imagePath via ATOMIC_CHECK_IMAGE");
		assert.equal(capturedScript, `${script}; exit 0`, "shipped helper passes windowsImageAttachmentStateScript");

		setReply("ATTACHED\n", 0);
		assert.equal(await checkWindowsImageAttachmentState("C:\\img.vhdx", undefined, "win32"), "attached");

		// Non-admin, CIM failure, empty stdout, or unexpected output all map to unknown.
		for (const [stdout, code] of [
			["NOTADMIN\n", 9],
			["", 1],
			["", 0],
			["False\n", 0],
		] as const) {
			setReply(stdout, code);
			assert.equal(await checkWindowsImageAttachmentState("C:\\img.vhdx", undefined, "win32"), "unknown");
		}

		// Missing powershell.exe on PATH fails closed as unknown rather than throwing or reporting detached.
		process.env.PATH = mkdtempSync(join(tmpdir(), "atomic-empty-path-"));
		tempDirs.push(process.env.PATH);
		assert.equal(await checkWindowsImageAttachmentState("C:\\img.vhdx", undefined, "win32"), "unknown");
	});

	test.skipIf(pwshExecutable === undefined)(
		"windowsImageAttachmentStateScript runs cleanly in PowerShell 7 and enforces single boolean record and admin guard",
		() => {
			const img = "C:\\atomic\\images\\wt\u2018quote\u2019.vhdx";
			const vol = "\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\";
			const runWith = (configure: (model: ReturnType<typeof emptyModel>) => void) => {
				const model = emptyModel();
				model.images[img] = 3;
				model.disks.push(imageDisk(3, img, "{P3}", vol));
				configure(model);
				const standIn = createWindowsStorageStandIn(model);
				standIns.push(standIn);
				return standIn.run(windowsImageAttachmentStateScript(), { ATOMIC_CHECK_IMAGE: img });
			};

			const detachedRes = runWith(() => {});
			assert.equal(detachedRes.exitCode, 0, detachedRes.stderr);
			assert.equal(detachedRes.stdout.trim(), "DETACHED");

			const attachedRes = runWith((m) => m.attached.push(img));
			assert.equal(attachedRes.exitCode, 0, attachedRes.stderr);
			assert.equal(attachedRes.stdout.trim(), "ATTACHED");

			const nonAdminRes = runWith((m) => {
				m.admin = false;
			});
			assert.equal(nonAdminRes.exitCode, 9);
			assert.equal(nonAdminRes.stdout.trim(), "NOTADMIN");

			const noRecordRes = runWith((m) => m.diskImageSilent.push(img));
			assert.notEqual(noRecordRes.exitCode, 0, "0 Get-DiskImage records must fail closed");

			const nonBoolRes = runWith((m) => m.diskImageWithoutAttached.push(img));
			assert.notEqual(nonBoolRes.exitCode, 0, "missing/non-boolean Attached property must fail closed");
		},
	);

	test("retry after a failed restore preserves image and marker when attached or unknown (even with --force), and recovers only after positive detached readback", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-interrupted-fence-"));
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

		// Set up a VHDX chain (gen 1) using an in-memory controller.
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
		mockState.win32Mode = true;
		const setupCommon = { snapshots, agentDir, env: {}, mountController: setupController };
		const prepared = await prepareSnapshotBase({
			imageSizeBytes,
			setup: (mp) => writeFileSync(join(mp, "hello.txt"), "gen1\n"),
			...setupCommon,
		});
		const wt1 = join(root, "wt1");
		await initSnapshotWorktree({ cwd: wt1, baseId: prepared.base.baseId, chain: "c-fence", ...setupCommon });
		const saved = await saveSnapshot({ cwd: wt1, chain: "c-fence", reason: "release", ...setupCommon });
		assert.equal(saved.saved, true);

		// First restore into wt2: installs worktree.vhdx and writes installed restore.json, then mount fails and
		// rollback unmount fails (simulating an unconfirmed/busy attachment where installedStamp remains unchanged).
		const wt2 = join(root, "wt2");
		const { stateDir: wt2State } = await resolveWorktreeStateDir(snapshots.imageDir, wt2);
		const wt2Image = join(wt2State, "worktree.vhdx");
		let preInstallUnmounted = false;
		mockState.mountHook = () => {
			throw new SnapshotError({ code: "mount-mismatch", message: "simulated mount failure", retryable: false });
		};
		mockState.unmountHook = () => {
			if (!preInstallUnmounted) {
				preInstallUnmounted = true;
				return;
			}
			throw new Error("rollback unmount busy");
		};
		const winCommon = { snapshots, agentDir, env: {} };
		const firstErr = await restoreSnapshot({ cwd: wt2, chain: "c-fence", ...winCommon }).then(
			() => assert.fail("expected mount-mismatch refusal"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(firstErr) && firstErr.code === "mount-mismatch");
		const preservedMarker = await readRestoreMarker(wt2State);
		assert.equal(preservedMarker?.phase, "installed", "first call preserves installed restore.json");
		assert.equal(existsSync(wt2Image), true, "first call preserves installed image");
		const imageStampAfterFirst = await readBackingFileStamp(wt2Image);
		assert.equal(
			imageStampAfterFirst.ino,
			preservedMarker?.installedStamp?.ino,
			"backing stamp matches installedStamp (the exact condition main treated as permission to unmount+unlink)",
		);

		// Retry 1 (without --force, Windows reports ATTACHED): refuses without unmounting or deleting.
		mockState.mountHook = undefined;
		mockState.unmountHook = undefined;
		mockState.unmountCalls = 0;
		mockState.attachmentAnswer = "attached";
		const retryAttached = await restoreSnapshot({ cwd: wt2, chain: "c-fence", ...winCommon }).then(
			() => assert.fail("expected chain-conflict refusal when attached"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(retryAttached) && retryAttached.code === "chain-conflict");
		assert.match(retryAttached.message, /still attached/u);
		assert.match(retryAttached.message, /Get-DiskImage/u);
		assert.ok(!/Dismount-DiskImage/u.test(retryAttached.message), "no detach shortcut in refusal text");
		assert.equal(mockState.unmountCalls, 0, "retry never calls controller.unmount while attached");
		assert.equal(existsSync(wt2Image), true, "image preserved");
		assert.ok(await readRestoreMarker(wt2State), "restore.json preserved");

		// Retry 2 (WITH --force, Windows reports ATTACHED): STILL refuses without unmounting or deleting.
		mockState.unmountCalls = 0;
		const retryAttachedForce = await restoreSnapshot({
			cwd: wt2,
			chain: "c-fence",
			force: true,
			...winCommon,
		}).then(
			() => assert.fail("expected refusal even with --force when attached"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(retryAttachedForce) && retryAttachedForce.code === "chain-conflict");
		assert.equal(mockState.unmountCalls, 0, "retry never calls controller.unmount even with --force");
		assert.equal(existsSync(wt2Image), true);
		assert.ok(await readRestoreMarker(wt2State));

		// Retry 3 (WITH --force, Windows reports unknown / CIM failure): STILL refuses, no detach or delete shortcut.
		mockState.unmountCalls = 0;
		mockState.attachmentAnswer = "unknown";
		const retryUnknownForce = await restoreSnapshot({
			cwd: wt2,
			chain: "c-fence",
			force: true,
			...winCommon,
		}).then(
			() => assert.fail("expected refusal even with --force when unknown"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(retryUnknownForce) && retryUnknownForce.code === "chain-conflict");
		assert.match(retryUnknownForce.message, /unknown attachment state/u);
		assert.match(retryUnknownForce.message, /Get-DiskImage/u);
		assert.ok(!/Dismount-DiskImage/u.test(retryUnknownForce.message), "no detach shortcut on unknown state");
		assert.ok(!/running `atomic snapshots .*--force`/u.test(retryUnknownForce.message), "no --force delete shortcut");
		assert.equal(mockState.unmountCalls, 0);
		assert.equal(existsSync(wt2Image), true);
		assert.ok(await readRestoreMarker(wt2State));

		// Retry 4 (session auto-open allowOverwrite: false with unknown state): returns kept without touching anything.
		mockState.unmountCalls = 0;
		const autoOpen = await restoreSnapshotInternal({
			cwd: wt2,
			chain: "c-fence",
			allowOverwrite: false,
			...winCommon,
		});
		assert.equal(autoOpen.status, "conversation-only");
		assert.equal(autoOpen.why, "kept");
		assert.equal(mockState.unmountCalls, 0);
		assert.equal(existsSync(wt2Image), true);
		assert.ok(await readRestoreMarker(wt2State));

		// Retry 5a (positive DETACHED readback, WITHOUT --force): positive detachment says where the VHDX is, not
		// whether it was edited, so without detached content evidence an unforced retry still refuses and preserves
		// both the installed image and restore.json without calling controller.unmount.
		mockState.unmountCalls = 0;
		mockState.attachmentAnswer = "detached";
		const retryDetachedUnforced = await restoreSnapshot({ cwd: wt2, chain: "c-fence", ...winCommon }).then(
			() => assert.fail("expected refusal without --force when detached without content proof"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(retryDetachedUnforced) && retryDetachedUnforced.code === "chain-conflict");
		assert.equal(mockState.unmountCalls, 0);
		assert.equal(existsSync(wt2Image), true, "image preserved without --force");
		assert.ok(await readRestoreMarker(wt2State), "restore.json preserved without --force");

		// Retry 5b (positive DETACHED readback WITH --force): restores cleanly without calling controller.unmount
		// during interrupted-restore cleanup!
		mockState.unmountCalls = 0;
		const recovered = await restoreSnapshot({ cwd: wt2, chain: "c-fence", force: true, ...winCommon });
		assert.equal(recovered.status, "restored");
		assert.equal(await readRestoreMarker(wt2State), undefined, "restore.json cleared once recovered");
	});
});

describe("a Windows rollback whose publish fails after its mount", () => {
	/**
	 * Worktree wt2 holding generation 2 of a chain of two, mounted through the Windows stand-in controller; generation g
	 * writes byte 0x10 + g at offset 4096 * g of the image.
	 */
	async function rolledForward() {
		const root = mkdtempSync(join(tmpdir(), "atomic-win-rollback-publish-"));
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
		const setupMounted = new Set<string>();
		const setupController: SnapshotMountController = {
			async createImage({ imagePath, sizeBytes }) {
				writeFileSync(imagePath, Buffer.alloc(4096, 1));
				truncateSync(imagePath, sizeBytes);
			},
			async mount({ mountPoint }) {
				mkdirSync(mountPoint, { recursive: true });
				setupMounted.add(mountPoint);
			},
			async unmount({ mountPoint }) {
				setupMounted.delete(mountPoint);
			},
			async isMounted(mountPoint) {
				return setupMounted.has(mountPoint);
			},
		};
		mockState.win32Mode = true;
		const setupCommon = { snapshots, agentDir, env: {}, mountController: setupController };
		const prepared = await prepareSnapshotBase({ imageSizeBytes, ...setupCommon });
		const wt1 = join(root, "wt1");
		const init = await initSnapshotWorktree({
			cwd: wt1,
			baseId: prepared.base.baseId,
			chain: "c-roll",
			...setupCommon,
		});
		for (let generation = 1; generation <= 2; generation += 1) {
			const fd = openSync(init.imagePath, "r+");
			writeSync(fd, Buffer.alloc(4096, 0x10 + generation), 0, 4096, 4096 * generation);
			closeSync(fd);
			const saved = await saveSnapshot({ cwd: wt1, chain: "c-roll", reason: "release", ...setupCommon });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		}
		mockState.mounted = new Set();
		const common = { snapshots, agentDir, env: {} };
		const wt2 = join(root, "wt2");
		const current = await restoreSnapshot({ cwd: wt2, chain: "c-roll", ...common });
		assert.equal(current.status, "restored");
		const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, wt2);
		return { common, wt2, stateDir, image: join(stateDir, "worktree.vhdx") };
	}

	/** The byte generation g wrote in `imagePath`, for g = 1 and 2. */
	function generationBytes(imagePath: string): number[] {
		const fd = openSync(imagePath, "r");
		try {
			return [1, 2].map((generation) => {
				const byte = Buffer.alloc(1);
				readSync(fd, byte, 0, 1, 4096 * generation);
				return byte[0]!;
			});
		} finally {
			closeSync(fd);
		}
	}

	/**
	 * As Windows' attach does, rewrites the image's own bookkeeping; and a file is written in the worktree right after the
	 * mount, so the listing read then can't show the image untouched on any host.
	 */
	function rewriteAndWrite(ctx: SnapshotMountContext): void {
		const later = new Date(Date.now() + 60_000);
		utimesSync(ctx.imagePath, later, later);
		writeFileSync(join(ctx.mountPoint, "written-while-mounted.txt"), "new\n");
	}

	/** The store refuses the rollback's new manifest with `error`. */
	function manifestRefused(error: Error): void {
		const put = LocalSnapshotObjectStore.prototype.putIfAbsent;
		vi.spyOn(LocalSnapshotObjectStore.prototype, "putIfAbsent").mockImplementation(async function (
			this: LocalSnapshotObjectStore,
			...args
		) {
			if (args[0].startsWith("manifests/")) throw error;
			return await put.apply(this, args);
		});
	}

	test("with the clock stepped back, mounts the previous image again and keeps the rolled-back one aside, named", async () => {
		const { common, wt2, stateDir, image } = await rolledForward();
		// The worktree's files, written before the clock is stepped back: later than anything the stepped clock reads.
		writeFileSync(join(wt2, "notes.txt"), "written before the step\n");
		await new Promise((resolve) => setTimeout(resolve, 200));
		const mounts: string[] = [];
		mockState.mountHook = (ctx) => {
			mounts.push(ctx.imagePath);
			if (mounts.length > 1) return;
			// Windows' attach rewrites the image's own bookkeeping.
			const later = new Date(Date.now() + 60_000);
			utimesSync(ctx.imagePath, later, later);
		};
		manifestRefused(new Error("RequestTimeTooSkewed"));
		mockState.attachmentAnswer = "detached";
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() - 2 * 60 * 60 * 1000);

		const outcome = await rollbackSnapshot({ cwd: wt2, chain: "c-roll", generation: 1, force: true, ...common });

		vi.useRealTimers();
		assert.equal(outcome.status, "conversation-only");
		if (outcome.status !== "conversation-only") throw new Error("unreachable");
		const kept = readdirSync(stateDir)
			.filter((name) => name.startsWith(".atomic-restore-kept-"))
			.map((name) => join(stateDir, name));
		assert.equal(kept.length, 1, outcome.message);
		assert.equal(
			outcome.message,
			`RequestTimeTooSkewed Your previous image is back at "${image}"; the rolled-back image may have been written to ` +
				`while mounted, so it is kept at "${kept[0]}" for you to delete once you don't need it.`,
		);
		assert.deepEqual(generationBytes(image), [0x11, 0x12]);
		assert.deepEqual(generationBytes(kept[0]!), [0x11, 0]);
		assert.deepEqual(mounts, [image, image], "the previous image is mounted again");
		assert.equal(mockState.mounted?.has(wt2), true);
		assert.deepEqual(
			readdirSync(stateDir).filter((name) => name.startsWith(".atomic-restore-prev-")),
			[],
		);
		assert.equal(await readRestoreMarker(stateDir), undefined);
	});

	test("says when the previous image is back but couldn't be mounted again, and keeps the record of the kept image", async () => {
		const { common, wt2, stateDir, image } = await rolledForward();
		let mounts = 0;
		mockState.mountHook = (ctx) => {
			mounts += 1;
			if (mounts === 1) {
				rewriteAndWrite(ctx);
				return;
			}
			throw new Error("The volume couldn't be mounted.");
		};
		manifestRefused(new Error("RequestTimeTooSkewed"));
		mockState.attachmentAnswer = "detached";

		const outcome = await rollbackSnapshot({ cwd: wt2, chain: "c-roll", generation: 1, force: true, ...common });

		assert.equal(outcome.status, "conversation-only");
		if (outcome.status !== "conversation-only") throw new Error("unreachable");
		const [kept] = readdirSync(stateDir)
			.filter((name) => name.startsWith(".atomic-restore-kept-"))
			.map((name) => join(stateDir, name));
		assert.ok(kept, outcome.message);
		assert.equal(
			outcome.message,
			`RequestTimeTooSkewed Your previous image is back at "${image}" but couldn't be mounted at "${wt2}" again; the ` +
				`rolled-back image may have been written to while mounted, so it is kept at "${kept}". Delete it once you don't ` +
				"need it, then run the command again.",
		);
		assert.deepEqual(generationBytes(image), [0x11, 0x12]);
		assert.equal((await readRestoreMarker(stateDir))?.keptImagePath, kept);
	});

	test("keeps both images in place when Windows can't say the rolled-back image is detached", async () => {
		const { common, wt2, stateDir, image } = await rolledForward();
		mockState.mountHook = rewriteAndWrite;
		manifestRefused(new Error("RequestTimeTooSkewed"));
		mockState.attachmentAnswer = "unknown";

		const outcome = await rollbackSnapshot({ cwd: wt2, chain: "c-roll", generation: 1, force: true, ...common });

		assert.equal(outcome.status, "conversation-only");
		if (outcome.status !== "conversation-only") throw new Error("unreachable");
		const [prev] = readdirSync(stateDir).filter((name) => name.startsWith(".atomic-restore-prev-"));
		assert.ok(prev, outcome.message);
		assert.ok(
			outcome.message.endsWith(
				`The restored image stays at "${image}" because it may have been written to while mounted; your previous ` +
					`image is kept at "${join(stateDir, prev)}". Keep the one you want at "${image}", delete the other, then retry.`,
			),
			outcome.message,
		);
		assert.deepEqual(generationBytes(image), [0x11, 0]);
		assert.deepEqual(
			readdirSync(stateDir).filter((name) => name.startsWith(".atomic-restore-kept-")),
			[],
		);
		assert.equal((await readRestoreMarker(stateDir))?.keptImagePath, undefined);
	});

	test("a rollback after one that stopped between moving its image aside and putting the previous one back names the kept file and moves nothing", async () => {
		const { common, wt2, stateDir, image } = await rolledForward();
		// As left by a stop between the two moves: the previous image under its backup name, the restored one kept aside.
		const backup = join(stateDir, ".atomic-restore-prev-1-stopped.vhdx");
		const kept = join(stateDir, ".atomic-restore-kept-1-stopped.vhdx");
		const previous = readFileSync(image);
		renameSync(image, backup);
		writeFileSync(kept, "rolled back\n");
		await writeRestoreMarker(stateDir, {
			version: 2,
			chain: "c-roll",
			snapshotId: "snap-stopped",
			generation: 3,
			targetImagePath: image,
			backupImagePath: backup,
			phase: "installed",
			installedStamp: await readBackingFileStamp(kept),
			keptImagePath: kept,
			startedAt: new Date().toISOString(),
		});

		const error = await rollbackSnapshot({ cwd: wt2, chain: "c-roll", generation: 1, force: true, ...common }).then(
			(outcome) => (outcome.status === "conversation-only" ? outcome.error : outcome),
			(caught: unknown) => caught,
		);

		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "chain-conflict");
		assert.equal(
			error.message,
			`An earlier rollback into "${image}" stopped after it moved the image it restored to "${kept}", which may have ` +
				"been written to while mounted. Delete that file once you don't need it, then run the command again.",
		);
		assert.equal(existsSync(image), false);
		assert.ok(readFileSync(backup).equals(previous));
		assert.equal(readFileSync(kept, "utf8"), "rolled back\n");
		assert.equal((await readRestoreMarker(stateDir))?.keptImagePath, kept);
	});

	test("a restore record naming a kept image that isn't the file there refuses with nothing to delete, and moves nothing", async () => {
		const { common, wt2, stateDir, image } = await rolledForward();
		const kept = join(stateDir, ".atomic-restore-kept-1-stopped.vhdx");
		writeFileSync(kept, "another file\n");
		const recorded = join(stateDir, "recorded.vhdx");
		writeFileSync(recorded, "the image it moved\n");
		await writeRestoreMarker(stateDir, {
			version: 2,
			chain: "c-roll",
			snapshotId: "snap-stopped",
			generation: 3,
			targetImagePath: image,
			phase: "installed",
			installedStamp: await readBackingFileStamp(recorded),
			keptImagePath: kept,
			startedAt: new Date().toISOString(),
		});
		const before = readFileSync(image);

		const error = await rollbackSnapshot({ cwd: wt2, chain: "c-roll", generation: 1, force: true, ...common }).then(
			(outcome) => (outcome.status === "conversation-only" ? outcome.error : outcome),
			(caught: unknown) => caught,
		);

		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "chain-conflict");
		const record = join(stateDir, "restore.json");
		assert.equal(
			error.message,
			`"${record}" names "${kept}" as the image an earlier rollback into "${image}" moved aside, but the file there ` +
				`isn't the image it moved. Nothing was moved or deleted; check that file and "${record}" before you change either.`,
		);
		assert.ok(readFileSync(image).equals(before));
		assert.equal(readFileSync(kept, "utf8"), "another file\n");
	});

	test("with the store unreachable, mounts the previous image again and deletes the rolled-back one it shows untouched", async () => {
		const { common, wt2, stateDir, image } = await rolledForward();
		await mountFolderOlderThanRestore(wt2);
		mockState.readOnlyRoot = wt2;
		const mounts: string[] = [];
		mockState.mountHook = (ctx) => {
			mounts.push(ctx.imagePath);
			// Even when Windows' attach moves the image file's times, genuine read-only file listing verification
			// proves the rolled-back image is untouched.
			const later = new Date(Date.now() + 60_000);
			utimesSync(ctx.imagePath, later, later);
		};
		manifestRefused(new Error("connect ECONNREFUSED 127.0.0.1:9000"));

		const outcome = await rollbackSnapshot({ cwd: wt2, chain: "c-roll", generation: 1, force: true, ...common });

		assert.equal(outcome.status, "conversation-only");
		if (outcome.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(outcome.message, "connect ECONNREFUSED 127.0.0.1:9000");
		assert.deepEqual(generationBytes(image), [0x11, 0x12]);
		assert.deepEqual(mounts, [image, image], "the previous image is mounted again");
		assert.equal(mockState.mounted?.has(wt2), true);
		assert.deepEqual(
			readdirSync(stateDir).filter((name) => /^\.atomic-restore-(kept|prev|discard)-/u.test(name)),
			[],
		);
		assert.equal(await readRestoreMarker(stateDir), undefined);
	});
});

describe.runIf(elevatedWindows)("Windows real VHDX interrupted-restore attachment fence", () => {
	test("preserves an installed VHDX attached read-only (unchanged stamp) even with --force, and recovers once detached", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-win-real-fence-")));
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
		cleanups.push(async () => {
			await saveSnapshot({ cwd: wt2, chain: "real-fence", reason: "release", ...common }).catch(() => undefined);
			await saveSnapshot({ cwd: wt1, chain: "real-fence", reason: "release", ...common }).catch(() => undefined);
		});

		await initSnapshotWorktree({ cwd: wt1, baseId: prepared.base.baseId, chain: "real-fence", ...common });
		writeFileSync(join(wt1, "file.txt"), "saved-from-wt1\n");
		const saved = await saveSnapshot({ cwd: wt1, chain: "real-fence", reason: "release", ...common });
		assert.equal(saved.saved, true);

		// Restore wt2 once, then detach it to simulate an interrupted installed restore at wt2's image path.
		const first = await restoreSnapshot({ cwd: wt2, chain: "real-fence", ...common });
		assert.equal(first.status, "restored");
		const rel = await saveSnapshot({ cwd: wt2, chain: "real-fence", reason: "release", ...common });
		assert.equal(rel.saved, true);

		const { stateDir: wt2State } = await resolveWorktreeStateDir(snapshots.imageDir, wt2);
		const wt2Image = join(wt2State, "worktree.vhdx");
		const installedStamp = await readBackingFileStamp(wt2Image);
		// Remove chain.json so finishedButNotCleaned is false, and plant installed restore.json with exact installedStamp.
		rmSync(join(wt2State, "chain.json"), { force: true });
		await writeRestoreMarker(wt2State, {
			version: 2,
			chain: "real-fence",
			snapshotId: saved.snapshotId,
			generation: 1,
			targetImagePath: wt2Image,
			installedStamp,
			phase: "installed",
			startedAt: new Date().toISOString(),
		});

		// Attach wt2Image READ-ONLY: the file's backing stamp stays 100% identical to installedStamp!
		const attachRo = await actualRunCommandAsync("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			`Mount-DiskImage -ImagePath '${wt2Image.replace(/'/gu, "''")}' -Access ReadOnly -NoDriveLetter | Out-Null; (Get-DiskImage -ImagePath '${wt2Image.replace(/'/gu, "''")}').Attached`,
		]);
		assert.equal(attachRo.exitCode, 0, attachRo.stderr);
		assert.equal(attachRo.stdout.trim(), "True");
		cleanups.push(async () => {
			await actualRunCommandAsync("powershell.exe", [
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-Command",
				`Dismount-DiskImage -ImagePath '${wt2Image.replace(/'/gu, "''")}' -ErrorAction SilentlyContinue | Out-Null`,
			]);
		});

		// Even with force: true, positive Get-DiskImage readback sees ATTACHED and preserves both VHDX and restore.json.
		await assert.rejects(
			restoreSnapshot({ cwd: wt2, chain: "real-fence", force: true, ...common }),
			(e: unknown) => isSnapshotError(e) && e.code === "chain-conflict" && /still attached/u.test(e.message),
		);
		assert.equal(existsSync(wt2Image), true, "attached VHDX was never unlinked");
		assert.ok(await readRestoreMarker(wt2State), "restore.json was preserved");
		const stillAttached = await actualRunCommandAsync("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			`(Get-DiskImage -ImagePath '${wt2Image.replace(/'/gu, "''")}').Attached`,
		]);
		assert.equal(stillAttached.stdout.trim(), "True", "live attachment was never detached");

		// Now detach wt2Image; retry sees positive DETACHED readback and restores wt2 cleanly.
		const detach = await actualRunCommandAsync("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			`Dismount-DiskImage -ImagePath '${wt2Image.replace(/'/gu, "''")}' | Out-Null; (Get-DiskImage -ImagePath '${wt2Image.replace(/'/gu, "''")}').Attached`,
		]);
		assert.equal(detach.exitCode, 0, detach.stderr);
		assert.equal(detach.stdout.trim(), "False");

		// Positive DETACHED readback without --force still preserves the installed VHDX and restore.json
		// because detachment alone is not detached content evidence; --force then recovers wt2 cleanly.
		await assert.rejects(
			restoreSnapshot({ cwd: wt2, chain: "real-fence", ...common }),
			(e: unknown) => isSnapshotError(e) && e.code === "chain-conflict",
		);
		assert.equal(existsSync(wt2Image), true);
		assert.ok(await readRestoreMarker(wt2State));

		const recovered = await restoreSnapshot({ cwd: wt2, chain: "real-fence", force: true, ...common });
		assert.equal(recovered.status, "restored");
		assert.equal(readFileSync(join(wt2, "file.txt"), "utf8"), "saved-from-wt1\n");
		assert.equal(await readRestoreMarker(wt2State), undefined);
	}, 600_000);
});
