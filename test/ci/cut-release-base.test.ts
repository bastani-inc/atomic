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

/**
 * A checkout of a scratch origin whose `main` holds cut-release.ts and the two modules it imports, and no publish
 * workflow: a run that gets past the base check stops at reading `.github/workflows/publish.yml`, before any worktree
 * or tag.
 */
function scratchRelease(run: (release: ReturnType<typeof setUpScratch>) => void): void {
	const root = makeTempDirectory("atomic-release-base-");
	try {
		run(setUpScratch(root));
	} finally {
		removeTempDirectory(root);
	}
}

function setUpScratch(root: string) {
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
	const cut = (...flags: string[]) => {
		const result = spawnSyncCollect(
			[bunExecutable(), "run", "scripts/cut-release.ts", "1.2.3", "--base", "main", ...flags],
			{
				cwd: repo,
				env,
			},
		);
		return { exitCode: result.exitCode, stderr: result.stderr.toString() };
	};
	/** Nothing a cut makes exists: no extra worktree, no local tag, no remote tag. */
	const assertNothingCut = (worktrees: string) => {
		assert.equal(git("worktree", "list", "--porcelain"), worktrees);
		assert.equal(git("tag", "--list"), "");
		assert.equal(git("ls-remote", "--tags", "origin"), "");
	};
	return { git, cut, checkedBase, assertNothingCut };
}

test("cut-release refuses a changed remote base before making a worktree or tag", () => {
	scratchRelease(({ git, cut, checkedBase, assertNothingCut }) => {
		git("commit", "--no-gpg-sign", "--allow-empty", "-m", "Advance release base");
		const movedBase = git("rev-parse", "HEAD");
		git("push", "origin", "HEAD:refs/heads/main");
		git("switch", "--detach", checkedBase);
		const beforeWorktrees = git("worktree", "list", "--porcelain");

		const result = cut("--base-sha", checkedBase, "--push", "--yes");

		assert.equal(result.exitCode, 1);
		assert.match(result.stderr, /does not match the expected release base/u);
		assert.ok(result.stderr.includes(checkedBase));
		assert.ok(result.stderr.includes(movedBase));
		assertNothingCut(beforeWorktrees);
	});
});

test("cut-release refuses a --base-sha that isn't a full lowercase commit SHA before reading the base", () => {
	scratchRelease(({ git, cut, checkedBase, assertNothingCut }) => {
		const worktrees = git("worktree", "list", "--porcelain");
		for (const value of [
			[],
			[""],
			[checkedBase.slice(0, 39)],
			[checkedBase.toUpperCase()],
			[`${checkedBase}0`],
			["--push"],
		]) {
			const result = cut("--base-sha", ...value);
			assert.equal(result.exitCode, 1, JSON.stringify(value));
			assert.match(result.stderr, /--base-sha requires a full lowercase commit SHA\./u, JSON.stringify(value));
			assertNothingCut(worktrees);
		}
	});
});

test("cut-release prints its usage when no version is given", () => {
	scratchRelease(({ git, assertNothingCut }) => {
		const worktrees = git("worktree", "list", "--porcelain");
		const result = spawnSyncCollect([bunExecutable(), "run", "scripts/cut-release.ts", "--base", "main"], {
			cwd: join(git("rev-parse", "--show-toplevel")),
			env: createGitEnvironment(),
		});
		assert.equal(result.exitCode, 1);
		assert.equal(
			result.stderr.toString().trim(),
			"Error: Usage: bun run scripts/cut-release.ts <version> [--base <ref>] [--base-sha <sha>] [--push] [--yes] [--allow-new]",
		);
		assertNothingCut(worktrees);
	});
});

test("cut-release goes past the base check when the base still matches, or when no --base-sha is given", () => {
	scratchRelease(({ git, cut, checkedBase, assertNothingCut }) => {
		const worktrees = git("worktree", "list", "--porcelain");
		for (const flags of [["--base-sha", checkedBase], []]) {
			const result = cut(...flags);
			assert.equal(result.exitCode, 1, JSON.stringify(flags));
			assert.doesNotMatch(result.stderr, /does not match the expected release base/u, JSON.stringify(flags));
			assert.match(
				result.stderr,
				/Cannot read \.github\/workflows\/publish\.yml from refs\/heads\/main/u,
				JSON.stringify(flags),
			);
			assertNothingCut(worktrees);
		}
	});
});
