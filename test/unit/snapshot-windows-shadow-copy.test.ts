import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { initSnapshotWorktree, prepareSnapshotBase, type SnapshotMountController, saveSnapshot } from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import {
	windowsCheckpointImageScript,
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
		const { controller, calls } = checkpointingController(async () => {
			throw new SnapshotError({ code: "io", message: "VSS writer failed" });
		});

		await assert.rejects(
			withQuiescedImage(
				controller,
				context(root),
				{ releaseMount: false, keepMountedAfterSave: true },
				async () => 0,
			),
			(error: unknown) => error instanceof SnapshotError && error.code === "io",
		);
		assert.deepEqual(calls, ["checkpoint"]);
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
	});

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
			} finally {
				holder.kill();
			}
		},
	);
});
