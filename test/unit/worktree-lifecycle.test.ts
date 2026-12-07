import { test } from "vitest";

// The setup-hook failure contract executes a bash-shebang script directly,
// which Windows cannot spawn; the error-path contract runs on unix jobs.
const unixTest = process.platform === "win32" ? test.skip : test;
// Each launch and its cleanup start about 14 git processes. On loaded Windows CI these tests took 5-8 s at the median
// and up to 11.8 s; the same per-process tail took the ~45-process worktree-release tests past 30 s.
const REPEATED_LAUNCH_TIMEOUT_MS = 60_000;

import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cleanupWorktrees as cleanupSubagentWorktrees,
	createWorktrees as createSubagentWorktrees,
	isSpuriousHookStdinWriteFailure as isSpuriousSubagentStdinWriteFailure,
	runGit,
	runGitChecked,
} from "../../packages/subagents/src/runs/shared/worktree.js";

async function createRepository(ignoreSettings = true): Promise<{ root: string; repo: string }> {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-worktree-lifecycle-")));
	const repo = join(root, "repo");
	mkdirSync(repo);
	await runGitChecked(repo, ["init", "-b", "main"]);
	await runGitChecked(repo, ["config", "user.name", "Atomic Test"]);
	await runGitChecked(repo, ["config", "user.email", "atomic@example.com"]);
	writeFileSync(
		join(repo, ".gitignore"),
		[
			...(ignoreSettings ? [".atomic/settings.local.json", ".atomic/settings.json"] : []),
			"ignored/",
			"deps/",
			"",
		].join("\n"),
	);
	writeFileSync(join(repo, ".worktreeinclude"), "ignored/**/*.txt\n");
	mkdirSync(join(repo, "packages", "api"), { recursive: true });
	writeFileSync(join(repo, "packages", "api", "tracked.txt"), "tracked\n");
	await runGitChecked(repo, ["add", "."]);
	await runGitChecked(repo, ["commit", "--no-gpg-sign", "-m", "initial"]);
	return { root, repo };
}

/** What `work` asked git to do, as git traces each process it runs (GIT_TRACE2_EVENT), its own children included. */
async function gitCommandsDuring<T>(root: string, work: () => Promise<T>): Promise<{ result: T; commands: string[] }> {
	const trace = join(root, `git-trace-${process.pid}-${Date.now()}.jsonl`);
	const previous = process.env.GIT_TRACE2_EVENT;
	process.env.GIT_TRACE2_EVENT = trace;
	let result: T;
	try {
		result = await work();
	} finally {
		if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
		else process.env.GIT_TRACE2_EVENT = previous;
	}
	const events = existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter(Boolean) : [];
	const commands = events
		.map((line) => JSON.parse(line) as { event: string; name?: string })
		.filter((event) => event.event === "cmd_name")
		.map((event) => event.name ?? "");
	return { result, commands };
}

test("worktrees in a repository without an origin remote are created without asking any remote", async () => {
	const { root, repo } = await createRepository();
	let setup: Awaited<ReturnType<typeof createSubagentWorktrees>> | undefined;
	try {
		const created = await gitCommandsDuring(root, () => createSubagentWorktrees(repo, "no-origin/run", 2));
		setup = created.result;
		assert.equal(setup.baseCommit, (await runGitChecked(repo, ["rev-parse", "HEAD"])).trim());
		assert.deepEqual(
			created.commands.filter((name) => name === "upload-pack"),
			[],
			"no remote may be asked for a default branch when there is no origin remote",
		);
	} finally {
		if (setup) await cleanupSubagentWorktrees(setup);
		rmSync(root, { recursive: true, force: true });
	}
});

test(
	"a repository whose origin/HEAD is not set asks its remote for the default branch once per session",
	async () => {
		const { root, repo } = await createRepository();
		const remote = join(root, "origin.git");
		const setups: Awaited<ReturnType<typeof createSubagentWorktrees>>[] = [];
		try {
			await runGitChecked(root, ["init", "--bare", "-b", "main", remote]);
			await runGitChecked(repo, ["remote", "add", "origin", remote]);
			// A remote added to an existing repository has no origin/HEAD: only a clone, or a fetch that is allowed to, sets it.
			await runGitChecked(repo, ["config", "remote.origin.followRemoteHEAD", "never"]);
			await runGitChecked(repo, ["push", "-q", "origin", "main"]);
			await runGitChecked(repo, ["fetch", "-q", "origin"]);
			const defaultBranchCommit = (await runGitChecked(repo, ["rev-parse", "origin/main"])).trim();
			// The checkout moves past the remote's default branch, so a base taken from HEAD would differ.
			await runGitChecked(repo, ["commit", "--no-gpg-sign", "--allow-empty", "-m", "local"]);
			assert.equal((await runGit(repo, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])).status, 1);

			const first = await gitCommandsDuring(root, () => createSubagentWorktrees(repo, "origin/first", 1));
			setups.push(first.result);
			const second = await gitCommandsDuring(root, () => createSubagentWorktrees(repo, "origin/second", 1));
			setups.push(second.result);

			assert.equal(first.result.baseCommit, defaultBranchCommit);
			assert.equal(second.result.baseCommit, defaultBranchCommit);
			assert.equal(first.commands.filter((name) => name === "upload-pack").length, 1);
			assert.deepEqual(
				second.commands.filter((name) => name === "upload-pack"),
				[],
				"the remote's answer is kept for the repository, not asked again for every run",
			);
		} finally {
			for (const setup of setups) await cleanupSubagentWorktrees(setup);
			rmSync(root, { recursive: true, force: true });
		}
	},
	REPEATED_LAUNCH_TIMEOUT_MS,
);

test(
	"a remote that gave no default branch is asked again by the next run",
	async () => {
		const { root, repo } = await createRepository();
		const remote = join(root, "origin.git");
		const setups: Awaited<ReturnType<typeof createSubagentWorktrees>>[] = [];
		const head = async () => (await runGitChecked(repo, ["rev-parse", "HEAD"])).trim();
		try {
			await runGitChecked(repo, ["remote", "add", "origin", remote]);
			await runGitChecked(repo, ["config", "remote.origin.followRemoteHEAD", "never"]);
			// The remote does not exist yet: the query fails.
			const unreachable = await createSubagentWorktrees(repo, "retry/unreachable", 1);
			setups.push(unreachable);
			assert.equal(unreachable.baseCommit, await head());

			// An empty remote answers, but names no default branch ("HEAD branch: (unknown)").
			await runGitChecked(root, ["init", "--bare", "-b", "main", remote]);
			const empty = await createSubagentWorktrees(repo, "retry/empty", 1);
			setups.push(empty);
			assert.equal(empty.baseCommit, await head());

			await runGitChecked(repo, ["push", "-q", "origin", "main"]);
			const defaultBranchCommit = (await runGitChecked(repo, ["rev-parse", "origin/main"])).trim();
			await runGitChecked(repo, ["commit", "--no-gpg-sign", "--allow-empty", "-m", "local"]);
			const reachable = await createSubagentWorktrees(repo, "retry/reachable", 1);
			setups.push(reachable);
			assert.equal(reachable.baseCommit, defaultBranchCommit);
		} finally {
			for (const setup of setups) await cleanupSubagentWorktrees(setup);
			rmSync(root, { recursive: true, force: true });
		}
	},
	REPEATED_LAUNCH_TIMEOUT_MS,
);

test(
	"a default branch the origin remote gave is kept only while that remote is the origin",
	async () => {
		const { root, repo } = await createRepository();
		const first = join(root, "first.git");
		const second = join(root, "second.git");
		const setups: Awaited<ReturnType<typeof createSubagentWorktrees>>[] = [];
		try {
			await runGitChecked(root, ["init", "--bare", "-b", "main", first]);
			await runGitChecked(repo, ["remote", "add", "origin", first]);
			await runGitChecked(repo, ["config", "remote.origin.followRemoteHEAD", "never"]);
			await runGitChecked(repo, ["push", "-q", "origin", "main"]);
			const firstDefault = (await runGitChecked(repo, ["rev-parse", "origin/main"])).trim();
			// The second remote's default branch is `trunk`, one commit past the first's.
			await runGitChecked(repo, ["commit", "--no-gpg-sign", "--allow-empty", "-m", "trunk"]);
			const secondDefault = (await runGitChecked(repo, ["rev-parse", "HEAD"])).trim();
			await runGitChecked(root, ["init", "--bare", "-b", "trunk", second]);
			await runGitChecked(repo, ["push", "-q", second, "HEAD:refs/heads/trunk"]);
			await runGitChecked(repo, ["commit", "--no-gpg-sign", "--allow-empty", "-m", "local"]);
			const head = (await runGitChecked(repo, ["rev-parse", "HEAD"])).trim();

			const fromFirst = await createSubagentWorktrees(repo, "origin/first", 1);
			setups.push(fromFirst);
			assert.equal(fromFirst.baseCommit, firstDefault);

			await runGitChecked(repo, ["remote", "set-url", "origin", second]);
			const fromSecond = await createSubagentWorktrees(repo, "origin/second", 1);
			setups.push(fromSecond);
			assert.equal(fromSecond.baseCommit, secondDefault, "a new origin URL is asked for its own default branch");

			await runGitChecked(repo, ["remote", "remove", "origin"]);
			const withoutOrigin = await gitCommandsDuring(root, () => createSubagentWorktrees(repo, "origin/removed", 1));
			setups.push(withoutOrigin.result);
			assert.equal(withoutOrigin.result.baseCommit, head);
			assert.deepEqual(
				withoutOrigin.commands.filter((name) => name === "fetch" || name === "upload-pack"),
				[],
				"a removed origin is neither asked nor fetched from: Git would read `origin` as a path",
			);
		} finally {
			for (const setup of setups) await cleanupSubagentWorktrees(setup);
			rmSync(root, { recursive: true, force: true });
		}
	},
	REPEATED_LAUNCH_TIMEOUT_MS,
);

test(
	"a launch still creates its worktrees after the remote's default branch changed under a stale origin/HEAD",
	async () => {
		const { root, repo } = await createRepository();
		const remote = join(root, "origin.git");
		const setups: Awaited<ReturnType<typeof createSubagentWorktrees>>[] = [];
		try {
			await runGitChecked(root, ["init", "--bare", "-b", "master", remote]);
			await runGitChecked(repo, ["remote", "add", "origin", remote]);
			await runGitChecked(repo, ["push", "-q", "origin", "main:master"]);
			await runGitChecked(repo, ["remote", "set-head", "origin", "master"]);
			const oldDefault = (await runGitChecked(repo, ["rev-parse", "origin/master"])).trim();
			await runGitChecked(repo, ["commit", "--no-gpg-sign", "--allow-empty", "-m", "local"]);
			const head = (await runGitChecked(repo, ["rev-parse", "HEAD"])).trim();
			// The remote renames its default branch; a fetch keeps the existing origin/HEAD.
			await runGitChecked(remote, ["branch", "-m", "master", "main"]);
			await runGitChecked(repo, ["fetch", "-q", "origin"]);
			assert.equal(
				(await runGitChecked(repo, ["symbolic-ref", "refs/remotes/origin/HEAD"])).trim(),
				"refs/remotes/origin/master",
			);

			const stale = await createSubagentWorktrees(repo, "stale/kept", 1);
			setups.push(stale);
			assert.equal(stale.baseCommit, oldDefault, "origin/HEAD still names origin/master, which is still there");

			// Pruning removes origin/master and leaves origin/HEAD pointing at nothing.
			await runGitChecked(repo, ["fetch", "-q", "--prune", "origin"]);
			assert.equal((await runGit(repo, ["rev-parse", "-q", "--verify", "refs/remotes/origin/master"])).status, 1);
			const dangling = await createSubagentWorktrees(repo, "stale/dangling", 1);
			setups.push(dangling);
			assert.equal(dangling.baseCommit, head);
		} finally {
			for (const setup of setups) await cleanupSubagentWorktrees(setup);
			rmSync(root, { recursive: true, force: true });
		}
	},
	REPEATED_LAUNCH_TIMEOUT_MS,
);

test("subagent worktrees use the same linked-invocation lifecycle", async () => {
	const { root, repo } = await createRepository();
	const linked = join(root, "subagent-linked");
	let setup: Awaited<ReturnType<typeof createSubagentWorktrees>> | undefined;
	try {
		await runGitChecked(repo, ["worktree", "add", "--detach", linked]);
		setup = await createSubagentWorktrees(linked, "subagent/nested", 1);
		assert.equal(setup.worktrees[0]!.path, join(repo, ".atomic", "worktrees", "subagent+nested-0"));
		assert.equal(setup.worktrees[0]!.branch, "worktree-subagent+nested-0");
	} finally {
		if (setup) await cleanupSubagentWorktrees(setup);
		assert.equal((await runGitChecked(repo, ["branch", "--list", "worktree-subagent+nested-0"])).trim(), "");
		rmSync(root, { recursive: true, force: true });
	}
});

test("a subagent hook that ignored stdin stays authoritative through its exit status", () => {
	// The hook ran to completion; only the parent's unread write failed.
	assert.equal(isSpuriousSubagentStdinWriteFailure("EPIPE", 0), true);
	assert.equal(
		isSpuriousSubagentStdinWriteFailure("EPIPE", 1),
		true,
		"a real non-zero exit must still reach the exit-code branch",
	);
	// No status means the child never ran, so EPIPE is all the evidence there is.
	assert.equal(isSpuriousSubagentStdinWriteFailure("EPIPE", null), false);
	// Every other spawn failure stays fatal.
	assert.equal(isSpuriousSubagentStdinWriteFailure("ENOENT", null), false);
	assert.equal(isSpuriousSubagentStdinWriteFailure("EACCES", 0), false);
	assert.equal(isSpuriousSubagentStdinWriteFailure(undefined, 0), false);
});

unixTest("subagent setup hooks receive Atomic attribution in a real child", async () => {
	const { root, repo } = await createRepository();
	const hook = join(root, "subagent-env-hook.sh");
	const output = join(root, "subagent-env.txt");
	writeFileSync(
		hook,
		`#!/bin/sh
cat >/dev/null
printf '%s' "$AI_AGENT" > '${output.replaceAll("'", "'\\''")}'
printf '{}'
`,
	);
	chmodSync(hook, 0o755);
	let setup: Awaited<ReturnType<typeof createSubagentWorktrees>> | undefined;
	const previousAiAgent = process.env.AI_AGENT;
	process.env.AI_AGENT = "caller";
	try {
		setup = await createSubagentWorktrees(repo, "env/subagent-hook", 1, { setupHook: { hookPath: hook } });
		assert.equal(readFileSync(output, "utf8"), "atomic");
	} finally {
		if (setup) await cleanupSubagentWorktrees(setup);
		if (previousAiAgent === undefined) delete process.env.AI_AGENT;
		else process.env.AI_AGENT = previousAiAgent;
		rmSync(root, { recursive: true, force: true });
	}
});

unixTest("worktree setup hooks settle on timeout when a background grandchild holds stdio (#5377)", async () => {
	const { root, repo } = await createRepository();
	const hook = join(root, "grandchild-hook.sh");
	const pidFile = join(root, "grandchild.pid");
	writeFileSync(
		hook,
		`#!/bin/sh\ntrap '' TERM\n(trap '' TERM; sleep 30) &\necho $! > '${pidFile.replaceAll("'", "'\\''")}'\nsleep 30\n`,
	);
	chmodSync(hook, 0o755);
	const within = async <T>(promise: Promise<T>, ms: number): Promise<T> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				promise,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("setup hook hung on grandchild pipe")), ms);
				}),
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};
	const waitForProcessExit = async (pid: number): Promise<void> => {
		for (let i = 0; i < 50; i++) {
			try {
				process.kill(pid, 0);
			} catch {
				return;
			}
			await new Promise<void>((resolve) => setTimeout(resolve, 10));
		}
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	};
	try {
		await assert.rejects(
			() =>
				within(
					createSubagentWorktrees(repo, "timeout/subagent-hook", 1, {
						setupHook: { hookPath: hook, timeoutMs: 150 },
					}),
					2_000,
				),
			/worktree setup hook timed out after 150 milliseconds/,
		);
		await waitForProcessExit(Number(readFileSync(pidFile, "utf8").trim()));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
