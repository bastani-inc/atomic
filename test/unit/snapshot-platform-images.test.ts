import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	restoreSnapshot,
	SnapshotError,
	type SnapshotMountController,
	saveSnapshot,
} from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import {
	windowsCreateImageScript,
	windowsUnmountImageScript,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	createDefaultMountController,
	platformImageFormat,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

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

function git(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[], input?: string): string {
	const res = spawnSync("git", args, { cwd, env, encoding: "utf8", input });
	if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
	return res.stdout.trim();
}

/** A bare repository whose one commit holds `files` at the root, written with plumbing so any host can hold it. */
function makeRepo(root: string, files: readonly string[]): { readonly url: string; readonly env: NodeJS.ProcessEnv } {
	const globalConfig = join(root, "gitconfig");
	writeFileSync(
		globalConfig,
		"[user]\n\tname = Fixture\n\temail = fixture@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgSign = false\n",
	);
	const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1", HOME: root };
	const bare = join(root, "repo.git");
	git(root, env, ["init", "-q", "--bare", bare]);
	const entries = files.map((name) => {
		const blob = git(bare, env, ["hash-object", "-w", "--stdin"], `${name}\n`);
		return `100644 blob ${blob}\t${name}`;
	});
	const tree = git(bare, env, ["mktree"], `${entries.join("\n")}\n`);
	const commit = git(bare, env, ["commit-tree", tree, "-m", "files"]);
	git(bare, env, ["update-ref", "refs/heads/main", commit]);
	git(bare, env, ["symbolic-ref", "HEAD", "refs/heads/main"]);
	return { url: pathToFileURL(bare).href, env };
}

function snapshotSettings(root: string, mountController?: SnapshotMountController) {
	const storeDir = join(root, "store");
	mkdirSync(storeDir, { recursive: true });
	return {
		enabled: true,
		storage: pathToFileURL(storeDir).href,
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: 256 * 1024 * 1024,
		...(mountController ? { mountController } : {}),
	};
}

function unmountLater(imagePath: string, mountPoint: string): void {
	cleanups.push(() =>
		createDefaultMountController().unmount({ imagePath, mountPoint, format: platformImageFormat() }),
	);
}

/** Creates a base from a repository, a worktree from it, edits a file, saves, and restores into a second folder. */
async function baseSaveRestoreRoundTrip(root: string, files: readonly string[]): Promise<string> {
	const repo = makeRepo(root, files);
	const snapshots = snapshotSettings(root);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const prepared = await prepareSnapshotBase({ repoUrl: repo.url, snapshots, agentDir, env: repo.env });
	const worktree = join(root, "worktree");
	const init = await initSnapshotWorktree({
		cwd: worktree,
		baseId: prepared.base.baseId,
		snapshots,
		agentDir,
		env: repo.env,
	});
	unmountLater(init.imagePath, worktree);
	assert.equal(git(worktree, repo.env, ["status", "--porcelain", "--untracked-files=all"]), "");
	writeFileSync(join(worktree, "package.json"), '{ "edited": true }\n');

	const saved = await saveSnapshot({
		cwd: worktree,
		chain: init.chain,
		reason: "manual",
		snapshots,
		agentDir,
		env: {},
	});
	assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);

	const restoredDir = join(root, "restored");
	const restored = await restoreSnapshot({ cwd: restoredDir, chain: init.chain, snapshots, agentDir, env: {} });
	assert.equal(restored.status, "restored");
	if (restored.status === "restored") unmountLater(restored.imagePath, restoredDir);
	assert.equal(readFileSync(join(restoredDir, "package.json"), "utf8"), '{ "edited": true }\n');
	assert.equal(git(restoredDir, repo.env, ["status", "--porcelain"]), "M package.json");
	assert.equal(
		realpathSync.native(git(restoredDir, repo.env, ["rev-parse", "--show-toplevel"])),
		realpathSync.native(restoredDir),
	);
	return worktree;
}

function isElevatedWindows(): boolean {
	return process.platform === "win32" && spawnSync("net", ["session"], { stdio: "ignore" }).status === 0;
}

function findPowerShell(): string | undefined {
	for (const candidate of process.platform === "win32" ? ["powershell.exe", "pwsh"] : ["pwsh"]) {
		if (spawnSync(candidate, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status === 0)
			return candidate;
	}
	return undefined;
}

/** A sparse image file with a few non-zero blocks, standing in for a formatted disk image. */
function writeSparseImage(path: string, sizeBytes: number): void {
	const fd = openSync(path, "w");
	try {
		writeSync(fd, Buffer.alloc(4096, 0x11), 0, 4096, 0);
		writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
	} finally {
		closeSync(fd);
	}
}

function writeBlock(path: string, offset: number, fill: number): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(4096, fill), 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
}

describe("worktree images on macOS", () => {
	test.skipIf(process.platform !== "darwin")(
		"a base from a repository with README.md and readme.md keeps both files, saves and restores",
		async () => {
			const root = makeTempDir("atomic-macos-base-");

			const worktree = await baseSaveRestoreRoundTrip(root, ["README.md", "readme.md", "package.json"]);

			const names = readdirSync(worktree).filter((name) => !name.startsWith("."));
			assert.deepEqual(names.sort(), ["README.md", "package.json", "readme.md"]);
		},
		300_000,
	);

	test.skipIf(process.platform === "win32")(
		"a mount that macOS refuses with Permission denied says to keep the folders on the startup disk",
		async () => {
			const root = makeTempDir("atomic-macos-refused-");
			const bin = join(root, "bin");
			mkdirSync(bin);
			writeFileSync(
				join(bin, "hdiutil"),
				'#!/bin/sh\nif [ "$1" = attach ]; then echo "hdiutil: attach failed - Permission denied" >&2; exit 1; fi\nexit 0\n',
			);
			chmodSync(join(bin, "hdiutil"), 0o755);
			const mountPoint = join(root, "worktree");
			const previousPath = process.env.PATH;
			process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
			try {
				await assert.rejects(
					createDefaultMountController("darwin").mount({
						imagePath: join(root, "worktree.sparseimage"),
						mountPoint,
						format: "apfs-sparseimage",
					}),
					(error: unknown) => {
						assert.ok(error instanceof SnapshotError);
						assert.ok(error.message.includes(`"${mountPoint}"`), error.message);
						assert.match(error.message, /startup disk/u);
						assert.match(error.message, /snapshots\.baseCacheDir/u);
						return true;
					},
				);
			} finally {
				process.env.PATH = previousPath;
			}
		},
	);
});

/** Puts executable shell scripts first on PATH for `run`, then restores PATH and the current folder. */
async function withFakeTools(
	root: string,
	tools: Readonly<Record<string, string>>,
	run: () => Promise<void>,
): Promise<void> {
	const bin = join(root, "bin");
	mkdirSync(bin, { recursive: true });
	for (const [name, body] of Object.entries(tools)) {
		writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
		chmodSync(join(bin, name), 0o755);
	}
	const previousPath = process.env.PATH;
	const previousCwd = process.cwd();
	process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
	try {
		await run();
	} finally {
		process.env.PATH = previousPath;
		process.chdir(previousCwd);
	}
}

describe("detaching a macOS worktree image", () => {
	const format = "apfs-sparseimage" as const;

	test.skipIf(process.platform === "win32")(
		"a save run from inside the worktree leaves the folder to detach and comes back once the image is attached again",
		async () => {
			const root = makeTempDir("atomic-macos-cwd-");
			const mountPoint = join(root, "worktree");
			mkdirSync(join(mountPoint, "src"), { recursive: true });
			const imagePath = join(root, "worktree.sparseimage");
			await withFakeTools(root, { hdiutil: "exit 0" }, async () => {
				process.chdir(join(mountPoint, "src"));
				const controller = createDefaultMountController("darwin");

				await controller.unmount({ imagePath, mountPoint, format });
				const whileDetached = process.cwd();
				await controller.mount({ imagePath, mountPoint, format });

				assert.equal(whileDetached, root);
				assert.equal(process.cwd(), join(mountPoint, "src"));
			});
		},
	);

	test.skipIf(process.platform === "win32")(
		"a detach that stays busy names the programs and the exact fix, and keeps the current folder",
		{ timeout: 30_000 },
		async () => {
			const root = makeTempDir("atomic-macos-busy-");
			const mountPoint = join(root, "worktree");
			mkdirSync(mountPoint);
			const calls = join(root, "detach-calls");
			await withFakeTools(
				root,
				{
					hdiutil: `echo "$1" >> "${calls}"; echo 'hdiutil: couldn'"'"'t unmount "disk11" - Resource busy' >&2; exit 16`,
					lsof: 'printf "p4242\\ncnvim\\np4343\\nczsh\\n"',
				},
				async () => {
					process.chdir(mountPoint);

					await assert.rejects(
						createDefaultMountController("darwin").unmount({
							imagePath: join(root, "worktree.sparseimage"),
							mountPoint,
							format,
						}),
						(error: unknown) => {
							assert.ok(error instanceof SnapshotError);
							assert.equal(error.code, "busy");
							assert.equal(error.retryable, true);
							assert.ok(error.message.includes("nvim (pid 4242), zsh (pid 4343)"), error.message);
							assert.ok(error.message.includes("tried 4 times over 7 seconds"), error.message);
							assert.ok(
								error.message.includes(`atomic snapshots save --worktree "${mountPoint}"`),
								error.message,
							);
							return true;
						},
					);
					assert.equal(process.cwd(), mountPoint);
					assert.equal(readFileSync(calls, "utf8"), "detach\ndetach\ndetach\ndetach\n");
				},
			);
		},
	);

	test.skipIf(process.platform === "win32")("a detach that is busy for a moment succeeds on a later try", async () => {
		const root = makeTempDir("atomic-macos-busy-once-");
		const mountPoint = join(root, "worktree");
		mkdirSync(mountPoint);
		const calls = join(root, "detach-calls");
		await withFakeTools(
			root,
			{
				hdiutil: `echo "$1" >> "${calls}"; if [ "$(wc -l < "${calls}")" -lt 2 ]; then echo 'hdiutil: couldn'"'"'t unmount "disk11" - Resource busy' >&2; exit 16; fi; exit 0`,
			},
			async () => {
				await createDefaultMountController("darwin").unmount({
					imagePath: join(root, "worktree.sparseimage"),
					mountPoint,
					format,
				});

				assert.equal(readFileSync(calls, "utf8"), "detach\ndetach\n");
			},
		);
	});
});

describe("worktree images on Windows", () => {
	const powershell = findPowerShell();

	const parseErrors = (script: string): string => {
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

	test.skipIf(powershell === undefined)("the PowerShell that creates and detaches a worktree image parses", () => {
		const imagePath = "C:\\Users\\O'Brien\\atomic images\\wt-1.vhdx";
		const createScript = windowsCreateImageScript(imagePath, 20 * 1024 ** 3);

		assert.equal(parseErrors(createScript), "");
		assert.equal(parseErrors(windowsUnmountImageScript(imagePath, "C:\\Users\\O'Brien\\wt")), "");
		assert.match(createScript, /maximum=20480 type=expandable/u);
	});

	test.skipIf(powershell === undefined)(
		"detaching an image that doesn't exist yet succeeds, as a restore on a fresh machine does",
		() => {
			const root = makeTempDir("atomic-windows-fresh-");
			const script = windowsUnmountImageScript(join(root, "never-created.vhdx"), join(root, "wt"));

			const res = spawnSync(powershell!, ["-NoProfile", "-NonInteractive", "-Command", `${script}; exit 0`], {
				encoding: "utf8",
			});

			assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
		},
	);

	test.skipIf(process.platform !== "win32")(
		"the Windows mount controller detaches an image that doesn't exist yet without an error",
		async () => {
			const root = makeTempDir("atomic-windows-fresh-");

			await createDefaultMountController("win32").unmount({
				imagePath: join(root, "never-created.vhdx"),
				mountPoint: join(root, "wt"),
				format: "vhdx-ntfs",
			});
		},
	);

	test.skipIf(!isElevatedWindows())(
		"a base from a repository checks out into the NTFS volume root, saves and restores",
		async () => {
			const root = makeTempDir("atomic-windows-base-");

			const worktree = await baseSaveRestoreRoundTrip(root, ["README.md", "package.json"]);

			const names = readdirSync(worktree).filter((name) => !name.startsWith(".") && !name.startsWith("$"));
			assert.deepEqual(names.filter((name) => name !== "System Volume Information").sort(), [
				"README.md",
				"package.json",
			]);
		},
		300_000,
	);

	test.skipIf(!isElevatedWindows())(
		"a base from a repository with README.md and readme.md is refused, naming both",
		async () => {
			const root = makeTempDir("atomic-windows-case-");
			const repo = makeRepo(root, ["README.md", "readme.md"]);

			await assert.rejects(
				prepareSnapshotBase({ repoUrl: repo.url, snapshots: snapshotSettings(root), env: repo.env }),
				(error: unknown) =>
					error instanceof SnapshotError &&
					error.code === "path-collision" &&
					error.message.includes('"README.md" and "readme.md"'),
			);
		},
		300_000,
	);
});

describe("images that are detached to save (macOS and Windows)", () => {
	test("a base packaged from an existing image file is uploaded and cached", async () => {
		const root = makeTempDir("atomic-source-image-");
		const sourceImagePath = join(root, "source.img");
		writeSparseImage(sourceImagePath, 8 * 1024 * 1024);

		const prepared = await prepareSnapshotBase({ sourceImagePath, snapshots: snapshotSettings(root), env: {} });

		assert.equal(prepared.base.imageBytes, 8 * 1024 * 1024);
		assert.deepEqual(readFileSync(prepared.localBasePath), readFileSync(sourceImagePath));
	});

	test("a manual save detaches the image, saves, re-attaches it, and restores elsewhere byte for byte", async () => {
		const root = makeTempDir("atomic-detach-save-");
		const calls: string[] = [];
		const controller: SnapshotMountController = {
			async mount({ mountPoint }) {
				calls.push("mount");
				mkdirSync(mountPoint, { recursive: true });
			},
			async unmount() {
				calls.push("unmount");
			},
		};
		const snapshots = snapshotSettings(root, controller);
		const sourceImagePath = join(root, "source.img");
		writeSparseImage(sourceImagePath, 8 * 1024 * 1024);
		const prepared = await prepareSnapshotBase({ sourceImagePath, snapshots, env: {} });
		const init = await initSnapshotWorktree({
			cwd: join(root, "a"),
			baseId: prepared.base.baseId,
			snapshots,
			env: {},
		});
		writeBlock(init.imagePath, 4096 * 7, 0xaa);
		calls.length = 0;

		const saved = await saveSnapshot({
			cwd: join(root, "a"),
			chain: init.chain,
			reason: "manual",
			snapshots,
			env: {},
		});

		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assert.deepEqual(calls, ["unmount", "mount"]);
		const restored = await restoreSnapshot({ cwd: join(root, "b"), chain: init.chain, snapshots, env: {} });
		assert.equal(restored.status, "restored");
		if (restored.status !== "restored") return;
		assert.deepEqual(readFileSync(restored.imagePath), readFileSync(init.imagePath));
	});
});
