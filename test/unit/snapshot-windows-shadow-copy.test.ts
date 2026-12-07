import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { initSnapshotWorktree, prepareSnapshotBase, type SnapshotMountController, saveSnapshot } from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import {
	windowsCheckpointImageScript,
	windowsLeftoverShadowCleanupScript,
	windowsReleaseCheckpointScript,
	windowsShadowCopyProbeScript,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	createDefaultMountController,
	platformImageFormat,
	SnapshotError,
	withQuiescedImage,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { turnEndSupportForWorktree } from "../../packages/coding-agent/src/core/snapshots/turn-end.js";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

function findPowerShell(): string | undefined {
	for (const candidate of process.platform === "win32" ? ["powershell.exe", "pwsh"] : ["pwsh"]) {
		if (spawnSync(candidate, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status === 0)
			return candidate;
	}
	return undefined;
}

function isElevatedWindows(): boolean {
	return process.platform === "win32" && spawnSync("net", ["session"], { stdio: "ignore" }).status === 0;
}

/** A mounted-image stand-in: a file, and a controller that records what the save asked of it. */
function checkpointingController(checkpoint: SnapshotMountController["checkpoint"]): {
	readonly controller: SnapshotMountController;
	readonly calls: string[];
} {
	const calls: string[] = [];
	return {
		calls,
		controller: {
			async mount() {
				calls.push("mount");
			},
			async unmount() {
				calls.push("unmount");
			},
			checkpoint: async (context) => {
				calls.push("checkpoint");
				return checkpoint!(context);
			},
			async release() {
				calls.push("release");
			},
		},
	};
}

describe("saving a mounted Windows worktree through a shadow copy", () => {
	const context = (root: string) => {
		const imagePath = join(root, "worktree.vhdx");
		writeFileSync(imagePath, "live image");
		return {
			imagePath,
			mountPoint: join(root, "wt"),
			format: "vhdx-ntfs" as const,
			chain: "c1",
			generation: 2,
			baseId: "base-1",
		};
	};

	test("a controller copy is diffed while the worktree stays mounted, and released afterwards", async () => {
		const root = makeTempDir("atomic-vss-copy-");
		const copy = join(root, "shadow-copy.vhdx");
		writeFileSync(copy, "point-in-time copy");
		const { controller, calls } = checkpointingController(async () => ({
			clonePath: copy,
			handle: { shadowId: "{1}" },
		}));

		const outcome = await withQuiescedImage(
			controller,
			context(root),
			{ releaseMount: false, keepMountedAfterSave: true },
			async (target) => readFileSync(target.path!, "utf8"),
		);

		assert.equal(outcome.value, "point-in-time copy");
		assert.equal(outcome.liveStillMounted, true);
		assert.deepEqual(calls, ["checkpoint", "release"]);
	});

	test("where no shadow copy can be made, the save detaches, diffs the image and mounts it again", async () => {
		const root = makeTempDir("atomic-vss-fallback-");
		const { controller, calls } = checkpointingController(async () => {
			throw new SnapshotError({ code: "no-quick-copy", message: "Atomic is not running elevated" });
		});

		const outcome = await withQuiescedImage(
			controller,
			context(root),
			{ releaseMount: false, keepMountedAfterSave: true },
			async (target) => readFileSync(target.path!, "utf8"),
		);

		assert.equal(outcome.value, "live image");
		assert.deepEqual(calls, ["checkpoint", "unmount", "mount"]);
	});

	test("a shadow copy that fails for another reason fails the save without detaching", async () => {
		const root = makeTempDir("atomic-vss-error-");
		for (const allowDetach of [false, true]) {
			const { controller, calls } = checkpointingController(async () => {
				throw new SnapshotError({ code: "io", message: "VSS writer failed" });
			});

			// Even the save that ends a session fails rather than detach the worktree.
			await assert.rejects(
				withQuiescedImage(
					controller,
					context(root),
					{ releaseMount: false, keepMountedAfterSave: true, allowDetach },
					async () => 0,
				),
				(error: unknown) => error instanceof SnapshotError && error.code === "io",
			);
			assert.deepEqual(calls, ["checkpoint"]);
		}
	});

	test("a save that has to detach says why it couldn't copy the image when the detach is refused", async () => {
		const root = makeTempDir("atomic-vss-busy-");
		const calls: string[] = [];
		const controller: SnapshotMountController = {
			async mount() {
				calls.push("mount");
			},
			async unmount() {
				calls.push("unmount");
				throw new SnapshotError({
					code: "busy",
					message: "Programs are using the folder: vim (pid 7).",
					retryable: true,
				});
			},
			async checkpoint() {
				calls.push("checkpoint");
				throw new SnapshotError({
					code: "no-quick-copy",
					message:
						"Windows can't make a shadow copy of the worktree image here: the Volume Shadow Copy service is disabled.",
				});
			},
		};

		await assert.rejects(
			withQuiescedImage(
				controller,
				context(root),
				{ releaseMount: false, keepMountedAfterSave: true },
				async () => 0,
			),
			(error: unknown) => {
				assert.ok(error instanceof SnapshotError);
				assert.equal(error.code, "busy");
				assert.equal(error.retryable, true);
				assert.match(error.message, /vim \(pid 7\)/u);
				assert.match(error.message, /the Volume Shadow Copy service is disabled/u);
				return true;
			},
		);
		assert.deepEqual(calls, ["checkpoint", "unmount"]);
	});

	const powershell = findPowerShell();

	test.skipIf(powershell === undefined)("the PowerShell for shadow copies parses", () => {
		const parse = (script: string): string => {
			const res = spawnSync(
				powershell!,
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					"$errors = $null; $null = [System.Management.Automation.Language.Parser]::ParseInput($env:ATOMIC_TEST_SCRIPT, [ref]$null, [ref]$errors); $errors | ForEach-Object { $_.Message }",
				],
				{ encoding: "utf8", env: { ...process.env, ATOMIC_TEST_SCRIPT: script } },
			);
			assert.equal(res.status, 0, res.stderr);
			return res.stdout.trim();
		};

		assert.equal(
			parse(windowsCheckpointImageScript("C:\\Users\\O'Brien\\images\\wt.vhdx", "C:\\Users\\O'Brien\\wt")),
			"",
		);
		assert.equal(parse(windowsReleaseCheckpointScript("{6E1E8B6A-2D4C-4C59-9B87-6E0D4F1B3A11}")), "");
		assert.equal(parse(windowsShadowCopyProbeScript("C:\\Users\\O'Brien\\images")), "");
		assert.equal(
			parse(
				windowsLeftoverShadowCleanupScript(
					"C:\\Users\\O'Brien\\images\\wt.vhdx",
					"{6E1E8B6A-2D4C-4C59-9B87-6E0D4F1B3A11}",
				),
			),
			"",
		);
		assert.equal(
			parse(
				windowsCheckpointImageScript("C:\\images\\wt.vhdx", "C:\\wt", {
					markerPath: "C:\\images\\.wt.vhdx.shadow.4242-x.json",
					owner: { pid: 4242, started: "w:133800000000000000" },
				}),
			),
			"",
		);
	});

	test.skipIf(process.platform !== "win32" || powershell === undefined)(
		"a shadow copy left for an image on a volume mounted in a folder is judged by that volume, not the drive around it",
		() => {
			const root = makeTempDir("atomic-vss-nested-");
			const volumeFolder = join(root, "vol");
			mkdirSync(join(volumeFolder, "images"), { recursive: true });
			const imagePath = join(volumeFolder, "images", "wt.vhdx");
			writeFileSync(imagePath, "image");
			const id = "{6E1E8B6A-2D4C-4C59-9B87-6E0D4F1B3A11}";
			/** Runs the cleanup with stand-ins for Windows' storage and shadow copy commands. */
			const cleanup = (shadowVolume: string): string => {
				const standIns = [
					`function Get-CimInstance { param($Namespace, $ClassName, $Filter) if ($ClassName -eq 'MSFT_Partition') { @([pscustomobject]@{ Name = 'outer'; AccessPaths = @('${root.slice(0, 3)}', '\\\\?\\Volume{outer}\\') }, [pscustomobject]@{ Name = 'nested'; AccessPaths = @('${volumeFolder}\\', '\\\\?\\Volume{nested}\\') }) } else { [pscustomobject]@{ ID = '${id}'; VolumeName = '${shadowVolume}'; ClientAccessible = $true; NoWriters = $true } } }`,
					"function Get-CimAssociatedInstance { param($InputObject, $ResultClassName) [pscustomobject]@{ Path = ('\\\\?\\Volume{' + $InputObject.Name + '}\\'); DriveType = 3; FileSystem = 'NTFS' } }",
					"function Remove-CimInstance { process { } }",
				].join("; ");
				const res = spawnSync(
					powershell!,
					["-NoProfile", "-NonInteractive", "-Command", "Invoke-Expression $env:ATOMIC_TEST_SCRIPT"],
					{
						encoding: "utf8",
						env: {
							...process.env,
							ATOMIC_TEST_SCRIPT: `${standIns}; ${windowsLeftoverShadowCleanupScript(imagePath, id)}`,
						},
					},
				);
				assert.equal(res.status, 0, res.stderr);
				return res.stdout.trim();
			};
			assert.equal(cleanup("\\\\?\\Volume{nested}\\"), "DELETED");
			assert.equal(
				cleanup("\\\\?\\Volume{outer}\\"),
				"KEPT",
				"a shadow copy of the drive around it isn't the image's",
			);

			// An image path that is itself a link is never followed.
			rmSync(imagePath);
			writeFileSync(join(volumeFolder, "images", "elsewhere.vhdx"), "image");
			symlinkSync(join(volumeFolder, "images", "elsewhere.vhdx"), imagePath, "file");
			assert.equal(cleanup("\\\\?\\Volume{nested}\\"), "KEPT");
		},
	);

	test.skipIf(!isElevatedWindows())(
		"on elevated Windows, a worktree a program is running from saves without being detached",
		{ timeout: 300_000 },
		async () => {
			const root = makeTempDir("atomic-vss-real-");
			const storeDir = join(root, "store");
			mkdirSync(storeDir);
			const snapshots = {
				on: true,
				storage: pathToFileURL(storeDir).href,
				baseCacheDir: join(root, "bases"),
				imageDir: join(root, "images"),
				imageSizeBytes: 256 * 1024 * 1024,
			};
			const prepared = await prepareSnapshotBase({ snapshots, env: {} });
			const worktree = join(root, "worktree");
			const init = await initSnapshotWorktree({ cwd: worktree, baseId: prepared.base.baseId, snapshots, env: {} });
			cleanups.push(async () => {
				await createDefaultMountController().unmount({
					imagePath: init.imagePath,
					mountPoint: worktree,
					format: platformImageFormat(),
					force: true,
				});
			});
			assert.deepEqual(await turnEndSupportForWorktree({ cwd: worktree, imageDir: snapshots.imageDir }), {
				supported: true,
			});
			mkdirSync(join(worktree, "bin"));
			copyFileSync(
				join(process.env.SystemRoot ?? "C:\\Windows", "System32", "PING.EXE"),
				join(worktree, "bin", "ping.exe"),
			);
			const holder = spawn(join(worktree, "bin", "ping.exe"), ["-n", "120", "127.0.0.1"], {
				cwd: join(worktree, "bin"),
				stdio: "ignore",
			});
			try {
				await new Promise((resolve) => setTimeout(resolve, 1_000));
				writeFileSync(join(worktree, "notes.txt"), "saved while in use\n");

				const saved = await saveSnapshot({
					cwd: worktree,
					chain: init.chain,
					reason: "turn-end",
					snapshots,
					env: {},
				});

				assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
				assert.equal(holder.exitCode, null);
				assert.equal(readFileSync(join(worktree, "notes.txt"), "utf8"), "saved while in use\n");

				// A shadow copy a crashed save left behind is deleted by the next copy of the same image.
				const controller = createDefaultMountController("win32");
				const copyContext = {
					imagePath: init.imagePath,
					mountPoint: worktree,
					format: "vhdx-ntfs" as const,
					chain: init.chain,
					generation: 2,
					baseId: prepared.base.baseId,
				};
				const leftover = await controller.checkpoint!(copyContext);
				// As if the save that made it had been killed: its record names a process that ended.
				const ended = spawnSync(process.execPath, ["-e", "0"]).pid;
				const leftoverHandle = leftover.handle as { readonly shadowId: string; readonly marker: string };
				writeFileSync(
					leftoverHandle.marker,
					JSON.stringify({ pid: ended, started: "w:1", shadowId: leftoverHandle.shadowId }),
				);
				const next = await controller.checkpoint!(copyContext);
				await controller.release!({ handle: next.handle });
				const leftoverId = (leftover.handle as { readonly shadowId: string }).shadowId;
				const remaining = spawnSync(
					"powershell.exe",
					[
						"-NoProfile",
						"-Command",
						"@(Get-CimInstance -ClassName Win32_ShadowCopy | Where-Object { $_.ID -eq $env:ATOMIC_TEST_SHADOW }).Count",
					],
					{ encoding: "utf8", env: { ...process.env, ATOMIC_TEST_SHADOW: leftoverId } },
				);
				assert.equal(remaining.stdout.trim(), "0", remaining.stderr);
			} finally {
				holder.kill();
			}
		},
	);
});
