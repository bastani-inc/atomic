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

	it("knows each distribution by its own ID, with no ID_LIKE to fall back on", () => {
		for (const [id, command] of [
			["debian", "apt-get update && apt-get install -y xfsprogs"],
			["ubuntu", "apt-get update && apt-get install -y xfsprogs"],
			["fedora", "dnf install -y xfsprogs"],
			["rhel", "dnf install -y xfsprogs"],
			["centos", "dnf install -y xfsprogs"],
			["rocky", "dnf install -y xfsprogs"],
			["almalinux", "dnf install -y xfsprogs"],
			["ol", "dnf install -y xfsprogs"],
			["amzn", "dnf install -y xfsprogs"],
			["alpine", "apk add xfsprogs"],
			["arch", "pacman -S --needed --noconfirm xfsprogs"],
			["opensuse", "zypper install -y xfsprogs"],
			["opensuse-leap", "zypper install -y xfsprogs"],
			["opensuse-tumbleweed", "zypper install -y xfsprogs"],
			["sles", "zypper install -y xfsprogs"],
			["suse", "zypper install -y xfsprogs"],
		] as const) {
			assert.equal(linuxInstallCommand(["xfsprogs"], release(id), true), command, id);
		}
	});

	it("uses yum only on Amazon Linux 2 itself, not on a distribution like it", () => {
		// elementary OS names only ubuntu in ID_LIKE.
		assert.equal(
			linuxInstallCommand(["xfsprogs"], release("elementary", ["ubuntu"]), false),
			"sudo apt-get update && sudo apt-get install -y xfsprogs",
		);
		assert.equal(
			linuxInstallCommand(["xfsprogs"], release("amzn-like", ["amzn"], "2"), false),
			"sudo dnf install -y xfsprogs",
		);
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

	it("doesn't ask for xfs_repair: the built-in Linux controller runs no check of a save's copy", () => {
		assert.equal(createDefaultMountController("linux").checkImage, undefined);
	});

	it("names every missing program in one refusal", async () => {
		refusal(
			await missingToolsError(["mkfs.xfs", "git"]),
			"Atomic needs `mkfs.xfs` (from the xfsprogs package) to make worktree disk images and `git` (from the git package) to check out the repository into a base image, and they aren't installed or on PATH. ",
		);
	});

	it("names three or more programs as a list, each by its file name, and keeps the error that showed it missing", async () => {
		const cause = new Error("spawn /usr/sbin/mkfs.xfs ENOENT");
		const error = await missingToolsError(["/usr/sbin/mkfs.xfs", "git", "/usr/bin/mount"], cause);
		refusal(
			error,
			"Atomic needs `mkfs.xfs` (from the xfsprogs package) to make worktree disk images, `git` (from the git package) to check out the repository into a base image, and `mount` (from the util-linux package) to mount worktree images, and they aren't installed or on PATH. ",
		);
		assert.equal(error.cause, cause);
		assert.equal(Object.hasOwn(await missingToolsError(["git"]), "cause"), false);
	});

	it("gives no install command when it has no package for one of the programs", async () => {
		assert.equal(
			(await missingToolsError(["mkfs.xfs", "no-such-tool-for-atomic"])).message,
			"Atomic needs `mkfs.xfs` (from the xfsprogs package) to make worktree disk images and `no-such-tool-for-atomic` for worktree snapshots, and they aren't installed or on PATH. Install them, or add the folder that holds them to PATH, then run the command again.",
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

	it("doesn't take a folder named like a program for the program", async () => {
		const bin = emptyFolder();
		mkdirSync(join(bin, "mkfs.xfs"), { mode: 0o755 });
		assert.deepEqual(await missingTools(["mkfs.xfs"], { PATH: bin }), ["mkfs.xfs"]);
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
						"Atomic needs `mkfs.xfs` (from the xfsprogs package) to make worktree disk images and `git` (from the git package) to check out the repository into a base image, and they aren't installed or on PATH. ",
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
