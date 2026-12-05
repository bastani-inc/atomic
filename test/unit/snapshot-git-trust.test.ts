import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	trustSnapshotWorktreeForGit,
	withSnapshotWorktreeTrustedByGit,
} from "../../packages/coding-agent/src/core/snapshots/git-trust.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function repoOwnedByAnotherAccount(): {
	readonly repo: string;
	readonly env: NodeJS.ProcessEnv;
	readonly globalConfig: string;
} {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-git-trust-")));
	tempDirs.push(root);
	const globalConfig = join(root, "gitconfig");
	writeFileSync(globalConfig, "[user]\n\tname = Fixture\n\temail = fixture@example.com\n");
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: globalConfig,
		GIT_CONFIG_NOSYSTEM: "1",
		HOME: root,
		// Git's own switch for "this repository belongs to another account".
		GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
	};
	const repo = join(root, "worktree");
	spawnSync("git", ["init", "-q", repo], { env: { ...env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "0" } });
	return { repo, env, globalConfig };
}

function gitStatus(repo: string, env: NodeJS.ProcessEnv): { readonly status: number | null; readonly stderr: string } {
	const res = spawnSync("git", ["status", "--porcelain"], { cwd: repo, env, encoding: "utf8" });
	return { status: res.status, stderr: res.stderr };
}

describe("git trusts a restored snapshot worktree for the session's own commands", () => {
	test("git refuses a worktree another account owns, and works there with the session's trust", () => {
		const { repo, env, globalConfig } = repoOwnedByAnotherAccount();
		const before = readFileSync(globalConfig, "utf8");

		const refused = gitStatus(repo, env);
		const trusted = gitStatus(repo, withSnapshotWorktreeTrustedByGit(env, repo));

		assert.notEqual(refused.status, 0);
		assert.match(refused.stderr, /dubious ownership/u);
		assert.equal(trusted.status, 0, trusted.stderr);
		assert.equal(readFileSync(globalConfig, "utf8"), before);
	});

	test("a session trusts the restored worktree in its own environment, through a symlinked path too", async () => {
		const { repo, env, globalConfig } = repoOwnedByAnotherAccount();
		const link = `${repo}-link`;
		symlinkSync(repo, link, "dir");
		const before = readFileSync(globalConfig, "utf8");

		await trustSnapshotWorktreeForGit(link, env);

		assert.equal(gitStatus(repo, env).status, 0, gitStatus(repo, env).stderr);
		assert.equal(gitStatus(link, env).status, 0, gitStatus(link, env).stderr);
		assert.equal(readFileSync(globalConfig, "utf8"), before);
	});

	test("config already in the environment is kept, and the folder is added once", () => {
		const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "false" };

		const once = withSnapshotWorktreeTrustedByGit(env, "C:\\wt\\c3\\");
		const twice = withSnapshotWorktreeTrustedByGit(once, "C:\\wt\\c3");

		assert.deepEqual(twice, {
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: "core.autocrlf",
			GIT_CONFIG_VALUE_0: "false",
			GIT_CONFIG_KEY_1: "safe.directory",
			GIT_CONFIG_VALUE_1: "C:/wt/c3",
		});
	});
});
