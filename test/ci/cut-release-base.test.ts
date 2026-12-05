import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { createGitEnvironment } from "../../packages/coding-agent/src/utils/git-env.js";
import {
	bunExecutable,
	copyFileSync,
	makeDirectorySync,
	makeTempDirectory,
	removeTempDirectory,
	spawnSyncCollect,
} from "../helpers/runtime.js";

const scriptsRoot = fileURLToPath(new URL("../../scripts/", import.meta.url));

test("cut-release refuses a changed remote base before making a worktree or tag", () => {
	const root = makeTempDirectory("atomic-release-base-");
	try {
		const repo = join(root, "checkout");
		const scripts = join(repo, "scripts");
		const origin = join(root, "origin.git");
		const hooks = join(root, "hooks");
		makeDirectorySync(scripts, { recursive: true });
		makeDirectorySync(hooks);
		for (const script of ["cut-release.ts", "release-base.ts", "release-npm-preflight.ts"]) {
			copyFileSync(join(scriptsRoot, script), join(scripts, script));
		}
		const env = createGitEnvironment();
		const git = (...args: string[]): string => {
			const result = spawnSyncCollect(["git", ...args], { cwd: repo, env });
			assert.equal(result.exitCode, 0, result.stderr.toString());
			return result.stdout.toString().trim();
		};
		git("init", "--bare", "--initial-branch=main", origin);
		git("init", "--initial-branch=main");
		git("config", "core.hooksPath", hooks);
		git("config", "user.name", "Atomic Test");
		git("config", "user.email", "atomic-test@example.com");
		git("remote", "add", "origin", origin);
		git("add", "--", "scripts");
		git("commit", "--no-gpg-sign", "-m", "Prepare release base");
		const checkedBase = git("rev-parse", "HEAD");
		git("push", "origin", "HEAD:refs/heads/main");
		git("commit", "--no-gpg-sign", "--allow-empty", "-m", "Advance release base");
		const movedBase = git("rev-parse", "HEAD");
		git("push", "origin", "HEAD:refs/heads/main");
		git("switch", "--detach", checkedBase);
		const beforeWorktrees = git("worktree", "list", "--porcelain");
		const result = spawnSyncCollect(
			[
				bunExecutable(),
				"run",
				"scripts/cut-release.ts",
				"1.2.3",
				"--base",
				"main",
				"--base-sha",
				checkedBase,
				"--push",
				"--yes",
			],
			{ cwd: repo, env },
		);

		assert.equal(result.exitCode, 1);
		assert.match(result.stderr.toString(), /does not match the expected release base/u);
		assert.ok(result.stderr.toString().includes(checkedBase));
		assert.ok(result.stderr.toString().includes(movedBase));
		assert.equal(git("worktree", "list", "--porcelain"), beforeWorktrees);
		assert.equal(git("tag", "--list"), "");
		assert.equal(git("ls-remote", "--tags", "origin"), "");
	} finally {
		removeTempDirectory(root);
	}
});
