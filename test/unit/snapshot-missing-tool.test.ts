import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import {
	createDefaultMountController,
	runCommandAsync,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import { checkoutBaseRepository } from "../../packages/coding-agent/src/core/snapshots/repo-checkout.ts";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.ts";

/** How a Linux machine installs a package, as the refusal gives it. */
const installLine = (pkg: string) =>
	process.platform === "linux"
		? `Install it with \`sudo apt-get install -y ${pkg}\` (Debian, Ubuntu) or \`sudo dnf install -y ${pkg}\` (Fedora, RHEL), then run the command again.`
		: "Install it, or add the folder that holds it to PATH, then run the command again.";

describe.skipIf(process.platform === "win32")("a tool that snapshots need and that isn't installed", () => {
	const dirs: string[] = [];
	const emptyPath = () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-no-tools-"));
		dirs.push(dir);
		return dir;
	};
	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});

	it("is a missing-tool refusal that names the tool, its package and how to install it", async () => {
		await assert.rejects(runCommandAsync("mkfs.xfs", ["-V"], { env: { PATH: emptyPath() } }), (error: unknown) => {
			assert.ok(isSnapshotError(error));
			assert.equal(error.code, "missing-tool");
			assert.equal(
				error.message,
				`Atomic needs \`mkfs.xfs\` (from the xfsprogs package) to make worktree disk images, and it isn't installed or isn't on PATH. ${installLine("xfsprogs")}`,
			);
			return true;
		});
	});

	it("names git when a base checkout can't run it", async () => {
		await assert.rejects(
			checkoutBaseRepository({
				dir: emptyPath(),
				repoUrl: "https://example.com/repo.git",
				originUrl: "https://example.com/repo.git",
				env: { PATH: emptyPath() },
			}),
			(error: unknown) =>
				isSnapshotError(error) &&
				error.code === "missing-tool" &&
				error.message ===
					`Atomic needs \`git\` (from the git package) to check out the repository into a base image, and it isn't installed or isn't on PATH. ${installLine("git")}`,
		);
	});

	it("names xfs_repair when the check before a save can't run it, instead of wrapping it in an io error", async () => {
		const dir = emptyPath();
		const imagePath = join(dir, "worktree.img");
		writeFileSync(imagePath, Buffer.alloc(4096));
		const savedPath = process.env.PATH;
		process.env.PATH = emptyPath();
		try {
			await assert.rejects(
				createDefaultMountController("linux").checkImage!({ path: imagePath, imagePath, format: "xfs-raw" }),
				(error: unknown) =>
					isSnapshotError(error) &&
					error.code === "missing-tool" &&
					error.message ===
						`Atomic needs \`xfs_repair\` (from the xfsprogs package) to check a worktree image before it is saved, and it isn't installed or isn't on PATH. ${installLine("xfsprogs")}`,
			);
		} finally {
			process.env.PATH = savedPath;
		}
	});

	it("names a tool it has no package for, and says to install it or put it on PATH", async () => {
		await assert.rejects(
			runCommandAsync("no-such-tool-for-atomic", [], { env: { PATH: emptyPath() } }),
			(error: unknown) => {
				assert.ok(isSnapshotError(error));
				assert.equal(error.code, "missing-tool");
				assert.equal(
					error.message,
					"Atomic needs `no-such-tool-for-atomic` for worktree snapshots, and it isn't installed or isn't on PATH. Install it, or add the folder that holds it to PATH, then run the command again.",
				);
				return true;
			},
		);
	});
});
