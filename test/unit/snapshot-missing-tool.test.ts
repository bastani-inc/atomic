import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it } from "vitest";
import { prepareSnapshotBase } from "../../packages/coding-agent/src/core/snapshots/capture.ts";
import {
	linuxInstallCommand,
	missingTools,
	missingToolsError,
} from "../../packages/coding-agent/src/core/snapshots/host-tools.ts";
import {
	createDefaultMountController,
	runCommandAsync,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import { checkoutBaseRepository } from "../../packages/coding-agent/src/core/snapshots/repo-checkout.ts";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.ts";

/** The sentence that ends every missing-tool refusal: how to install, then run the command again. */
const INSTALL_SENTENCE =
	/^Install (it|them)( with `[^`]+`|, or add the folder that holds (it|them) to PATH| the .+ with your distribution's package manager), then run the command again\.$/u;

function refusal(error: unknown, prefix: string): boolean {
	assert.ok(isSnapshotError(error), String(error));
	assert.equal(error.code, "missing-tool");
	assert.ok(error.message.startsWith(prefix), error.message);
	assert.match(error.message.slice(prefix.length), INSTALL_SENTENCE);
	return true;
}

describe("the command that installs a missing package", () => {
	const release = (id: string, idLike: string[] = [], versionId?: string) => ({
		id,
		idLike,
		...(versionId ? { versionId } : {}),
	});

	it("uses the distribution's package manager, with sudo unless it runs as root", () => {
		assert.equal(
			linuxInstallCommand(["xfsprogs"], release("ubuntu", ["debian"]), false),
			"sudo apt-get update && sudo apt-get install -y xfsprogs",
		);
		assert.equal(
			linuxInstallCommand(["xfsprogs", "git"], release("debian"), true),
			"apt-get update && apt-get install -y xfsprogs git",
		);
		assert.equal(linuxInstallCommand(["xfsprogs"], release("fedora"), false), "sudo dnf install -y xfsprogs");
		assert.equal(linuxInstallCommand(["xfsprogs"], release("alpine"), true), "apk add xfsprogs");
		assert.equal(
			linuxInstallCommand(["xfsprogs"], release("opensuse-leap", ["suse", "opensuse"]), false),
			"sudo zypper install -y xfsprogs",
		);
		assert.equal(
			linuxInstallCommand(["xfsprogs"], release("amzn", ["centos", "rhel", "fedora"], "2"), true),
			"yum install -y xfsprogs",
		);
		assert.equal(
			linuxInstallCommand(["xfsprogs"], release("amzn", ["fedora"], "2023"), true),
			"dnf install -y xfsprogs",
		);
	});

	it("follows ID_LIKE for a derivative, and gives no command for a distribution it doesn't know", () => {
		assert.equal(
			linuxInstallCommand(["xfsprogs"], release("linuxmint", ["ubuntu", "debian"]), false),
			"sudo apt-get update && sudo apt-get install -y xfsprogs",
		);
		assert.equal(
			linuxInstallCommand(["xfsprogs"], release("rocky", ["rhel", "centos", "fedora"]), true),
			"dnf install -y xfsprogs",
		);
		assert.equal(linuxInstallCommand(["xfsprogs"], release("gentoo"), false), undefined);
		assert.equal(linuxInstallCommand(["xfsprogs"], undefined, false), undefined);
	});
});

describe.skipIf(process.platform === "win32")("a program that snapshots need and that isn't installed", () => {
	const dirs: string[] = [];
	const emptyFolder = () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-no-tools-"));
		dirs.push(dir);
		return dir;
	};
	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});

	it("is a missing-tool refusal that names the program, its package, what it's for, and how to install it", async () => {
		await assert.rejects(runCommandAsync("mkfs.xfs", ["-V"], { env: { PATH: emptyFolder() } }), (error: unknown) =>
			refusal(
				error,
				"Atomic needs `mkfs.xfs` (from the xfsprogs package) to make worktree disk images, and it isn't installed or on PATH. ",
			),
		);
	});

	it("names git when a base checkout can't run it", async () => {
		await assert.rejects(
			checkoutBaseRepository({
				dir: emptyFolder(),
				repoUrl: "https://example.com/repo.git",
				originUrl: "https://example.com/repo.git",
				env: { PATH: emptyFolder() },
			}),
			(error: unknown) =>
				refusal(
					error,
					"Atomic needs `git` (from the git package) to check out the repository into a base image, and it isn't installed or on PATH. ",
				),
		);
	});

	it("names xfs_repair when the check before a save can't run it, instead of wrapping it in an io error", async () => {
		const imagePath = join(emptyFolder(), "worktree.img");
		writeFileSync(imagePath, Buffer.alloc(4096));
		const savedPath = process.env.PATH;
		process.env.PATH = emptyFolder();
		try {
			await assert.rejects(
				createDefaultMountController("linux").checkImage!({ path: imagePath, imagePath, format: "xfs-raw" }),
				(error: unknown) =>
					refusal(
						error,
						"Atomic needs `xfs_repair` (from the xfsprogs package) to check a worktree image before it is saved, and it isn't installed or on PATH. ",
					),
			);
		} finally {
			process.env.PATH = savedPath;
		}
	});

	it("names every missing program in one refusal", async () => {
		refusal(
			await missingToolsError(["mkfs.xfs", "xfs_repair", "git"]),
			"Atomic needs `mkfs.xfs` (from the xfsprogs package) to make worktree disk images, `xfs_repair` (from the xfsprogs package) to check a worktree image before it is saved, and `git` (from the git package) to check out the repository into a base image, and they aren't installed or on PATH. ",
		);
	});

	it("names a program it has no package for, and says to install it or put it on PATH", async () => {
		await assert.rejects(
			runCommandAsync("no-such-tool-for-atomic", [], { env: { PATH: emptyFolder() } }),
			(error: unknown) => {
				assert.ok(isSnapshotError(error));
				assert.equal(error.code, "missing-tool");
				assert.equal(
					error.message,
					"Atomic needs `no-such-tool-for-atomic` for worktree snapshots, and it isn't installed or on PATH. Install it, or add the folder that holds it to PATH, then run the command again.",
				);
				return true;
			},
		);
	});

	it("finds a program only as an executable file on the search path", async () => {
		const bin = emptyFolder();
		writeFileSync(join(bin, "mkfs.xfs"), "#!/bin/sh\n");
		chmodSync(join(bin, "mkfs.xfs"), 0o755);
		writeFileSync(join(bin, "xfs_repair"), "#!/bin/sh\n");
		chmodSync(join(bin, "xfs_repair"), 0o644);
		assert.deepEqual(await missingTools(["mkfs.xfs", "xfs_repair", "git"], { PATH: `${emptyFolder()}:${bin}` }), [
			"xfs_repair",
			"git",
		]);
	});
});

describe.skipIf(process.platform !== "linux")("base create on a Linux machine that lacks the programs it needs", () => {
	it("names every missing program before it makes an image or contacts the repository", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-base-tools-"));
		const noTools = join(root, "empty-bin");
		const store = join(root, "store");
		mkdirSync(noTools);
		mkdirSync(store);
		const steps: string[] = [];
		const savedPath = process.env.PATH;
		process.env.PATH = noTools;
		try {
			await assert.rejects(
				prepareSnapshotBase({
					repoUrl: "https://example.invalid/repo.git",
					imageSizeBytes: 512 * 1024 * 1024,
					agentDir: join(root, "agent"),
					env: { PATH: noTools },
					snapshots: {
						storage: pathToFileURL(store).toString(),
						baseCacheDir: join(root, "bases"),
						imageDir: join(root, "images"),
					},
					onProgress: (progress) => steps.push(progress.phase),
				}),
				(error: unknown) =>
					refusal(
						error,
						"Atomic needs `mkfs.xfs` (from the xfsprogs package) to make worktree disk images, `xfs_repair` (from the xfsprogs package) to check a worktree image before it is saved, and `git` (from the git package) to check out the repository into a base image, and they aren't installed or on PATH. ",
					),
			);
			assert.deepEqual(steps, [], "no step started");
			assert.deepEqual(readdirSync(store), [], "nothing stored");
		} finally {
			process.env.PATH = savedPath;
			rmSync(root, { recursive: true, force: true });
		}
	});
});
