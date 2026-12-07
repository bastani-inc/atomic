import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, test } from "vitest";
import { createGitEnvironment } from "../../packages/coding-agent/src/utils/git-env.js";
import {
	currentBranchName,
	extractJsonArray,
	findMissingOrEmptyUpdateArtifacts,
	mergeStaleDocTasksByOwnerDocs,
	mintlifyNodeProblem,
	nextDocsValidationPhase,
	releaseDocsUpdateTaskKey,
	requireNonBaseBranch,
	requireResearchArtifactPath,
	type StaleDocTask,
	type UpdateArtifactStatus,
	verifyReleaseDocsPr,
} from "../../scripts/release/release-docs-lib.js";
import { bunExecutable } from "../helpers/runtime.js";

const task = (id: string, ownerDocs: string[]): StaleDocTask => ({
	id,
	title: `Task ${id}`,
	owner_docs: ownerDocs,
	reason: `Reason ${id}`,
	source_refs: [`src/${id}.ts`],
	update_instructions: `Update ${id}`,
	acceptance_criteria: [`Criteria ${id}`],
});

// Always sanitize the Git environment for fixture repos: under a hook runner
// (e.g. prek) Git exports GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE, which Git
// honors over cwd — an unsanitized `git init` would then re-initialize the
// real repository and persist core.worktree into its shared .git/config
// (see git-env.ts and the regression test below).
const runGit = (cwd: string, args: string[]): void => {
	execFileSync("git", args, { cwd, stdio: "ignore", env: createGitEnvironment() });
};

const commitAll = (repo: string, message: string): void => {
	runGit(repo, [
		"-c",
		"user.name=Atomic Test",
		"-c",
		"user.email=atomic-test@example.com",
		"-c",
		"core.hooksPath=/dev/null",
		"commit",
		"--no-gpg-sign",
		"--message",
		message,
		"--quiet",
	]);
};

describe("release-docs guards", () => {
	test("CLI preflight blocks untracked changes on a docs branch even when status normally hides them", () => {
		const repo = mkdtempSync(join(tmpdir(), "release-docs-dirty-"));
		try {
			runGit(repo, ["init", "--quiet", "-b", "feature/docs"]);
			runGit(repo, ["config", "status.showUntrackedFiles", "no"]);
			writeFileSync(join(repo, "notes.txt"), "not part of the docs change");
			const result = spawnSync(
				bunExecutable(),
				[join(process.cwd(), "scripts/release/release-docs.ts"), "require-non-base-branch", "--dry-run"],
				{ cwd: repo, env: createGitEnvironment(), encoding: "utf8" },
			);
			assert.equal(result.status, 2);
			assert.match(JSON.parse(result.stdout).summary, /dirty working tree[\s\S]*notes\.txt/u);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
	test("refuses to resolve a current branch from detached HEAD", () => {
		const repo = mkdtempSync(join(tmpdir(), "release-docs-detached-"));
		try {
			runGit(repo, ["init", "--quiet"]);
			writeFileSync(join(repo, "README.md"), "# test\n");
			runGit(repo, ["add", "README.md"]);
			commitAll(repo, "initial");
			runGit(repo, ["checkout", "--detach", "HEAD", "--quiet"]);

			assert.throws(
				() => currentBranchName(repo),
				/release-docs must run from a local branch, but HEAD is detached/,
			);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	test("resolves branch state from the target repo despite ambient Git hook environment", () => {
		const repo = mkdtempSync(join(tmpdir(), "release-docs-target-"));
		const ambientRepo = mkdtempSync(join(tmpdir(), "release-docs-ambient-"));
		const scriptPath = join(tmpdir(), `release-docs-current-branch-${process.pid}-${Date.now()}.ts`);
		try {
			// Target repo sits on a branch.
			runGit(repo, ["init", "--quiet"]);
			runGit(repo, ["checkout", "-b", "feature/docs", "--quiet"]);
			writeFileSync(join(repo, "README.md"), "# target\n");
			runGit(repo, ["add", "README.md"]);
			commitAll(repo, "initial");

			// Decoy repo is detached; a hook runner (e.g. prek) exports
			// repository-local Git env vars pointing at the invoking repo.
			runGit(ambientRepo, ["init", "--quiet"]);
			writeFileSync(join(ambientRepo, "README.md"), "# ambient\n");
			runGit(ambientRepo, ["add", "README.md"]);
			commitAll(ambientRepo, "initial");
			runGit(ambientRepo, ["checkout", "--detach", "HEAD", "--quiet"]);

			const moduleUrl = pathToFileURL(join(process.cwd(), "scripts/release/release-docs-lib.ts")).href;
			writeFileSync(
				scriptPath,
				[
					`import { currentBranchName } from ${JSON.stringify(moduleUrl)};`,
					`console.log(currentBranchName(${JSON.stringify(repo)}));`,
				].join("\n"),
			);

			// The ambient Git env must be present at child-process startup to
			// match hook runners. The repo mandates Bun, so process.execPath is
			// intentionally the Bun runtime for this child TypeScript script.
			// Without release-docs' sanitizer, nested Git commands would read
			// the detached decoy repo instead of `repo`.
			const output = execFileSync(bunExecutable(), [scriptPath], {
				encoding: "utf8",
				env: {
					...process.env,
					GIT_DIR: join(ambientRepo, ".git"),
					GIT_WORK_TREE: ambientRepo,
					GIT_INDEX_FILE: join(ambientRepo, ".git", "index"),
				},
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();

			assert.equal(output, "feature/docs");
		} finally {
			rmSync(scriptPath, { force: true });
			rmSync(repo, { recursive: true, force: true });
			rmSync(ambientRepo, { recursive: true, force: true });
		}
	});

	test("allows release-docs from a non-base branch", () => {
		assert.equal(requireNonBaseBranch("feature/docs", "main"), "feature/docs");
	});

	test("refuses to run release-docs on the base branch", () => {
		assert.throws(() => requireNonBaseBranch("main", "main"), /refuses to run directly on the PR base branch 'main'/);
	});

	test("trims and validates branch names for the base branch guard", () => {
		assert.equal(requireNonBaseBranch(" feature/docs ", " main "), "feature/docs");
		assert.throws(() => requireNonBaseBranch("   ", "main"), /non-empty current branch/);
		assert.throws(() => requireNonBaseBranch("feature/docs", "   "), /non-empty PR base branch/);
	});

	test("requires a concrete repository research artifact path", () => {
		assert.equal(requireResearchArtifactPath("research/report.md"), "research/report.md");
		assert.throws(() => requireResearchArtifactPath(undefined), /without a repository research artifact path/);
		assert.throws(() => requireResearchArtifactPath("   "), /without a repository research artifact path/);
	});

	test("reports malformed stale-doc detector JSON with a descriptive error", () => {
		assert.throws(() => extractJsonArray("not valid json"), /stale-doc detector returned invalid JSON/);
	});
});

describe("release-docs update artifact validation", () => {
	test("detects missing update artifacts", () => {
		const artifacts: UpdateArtifactStatus[] = [
			{ path: "a.md", exists: true, empty: false },
			{ path: "b.md", exists: false, empty: true },
		];

		assert.deepEqual(findMissingOrEmptyUpdateArtifacts(artifacts), [{ path: "b.md", exists: false, empty: true }]);
	});

	test("detects empty update artifacts", () => {
		const artifacts: UpdateArtifactStatus[] = [
			{ path: "a.md", exists: true, empty: true },
			{ path: "b.md", exists: true, empty: false },
		];

		assert.deepEqual(findMissingOrEmptyUpdateArtifacts(artifacts), [{ path: "a.md", exists: true, empty: true }]);
	});

	test("accepts present non-empty update artifacts", () => {
		assert.deepEqual(findMissingOrEmptyUpdateArtifacts([{ path: "a.md", exists: true, empty: false }]), []);
	});
});

describe("release-docs PR verification", () => {
	const head = "0123456789abcdef0123456789abcdef01234567";
	const pullRequest = {
		url: "https://github.com/bastani-inc/atomic/pull/1",
		headRefName: "feature/docs",
		headRefOid: head,
		headRepository: { nameWithOwner: "bastani-inc/atomic" },
		baseRefName: "main",
		state: "OPEN",
	};
	const fork = {
		...pullRequest,
		url: "https://github.com/bastani-inc/atomic/pull/2",
		headRepository: { nameWithOwner: "contributor/atomic" },
	};
	const newerHead = "0123456789abcdef0123456789abcdef01234568";
	const verify = (prs: (typeof pullRequest)[], ghOk = true, localHead = head) =>
		verifyReleaseDocsPr("feature/docs", head, "main", "/repo", (command) => ({
			command,
			ok: command === "git" || ghOk,
			output: command === "git" ? localHead : JSON.stringify(prs),
		}));

	test("rejects a same-name docs PR from a fork", () => {
		const result = verify([fork]);
		assert.equal(result.ok, false);
		assert.equal(result.url, undefined);
	});

	test("verifies the exact open Atomic PR even when a same-name fork appears first", () => {
		const result = verify([fork, pullRequest]);
		assert.equal(result.ok, true);
		assert.equal(result.url, pullRequest.url);
	});

	test("rejects a stale head in the right repository and branch", () => {
		const result = verify([{ ...pullRequest, headRefOid: newerHead }]);
		assert.equal(result.ok, false);
		assert.equal(result.url, undefined);
		assert.match(result.summary, /found 0/);
	});

	test("rejects a local change after the push even when the PR head changed with it", () => {
		const result = verify([{ ...pullRequest, headRefOid: newerHead }], true, newerHead);
		assert.equal(result.ok, false);
		assert.equal(result.url, undefined);
		assert.match(result.summary, /not the pushed docs commit/);
	});

	test("rejects more than one exact open PR", () => {
		const result = verify([pullRequest, { ...pullRequest, url: "https://github.com/bastani-inc/atomic/pull/3" }]);
		assert.equal(result.ok, false);
		assert.equal(result.url, undefined);
		assert.match(result.summary, /found 2/);
	});

	test("rejects a gh PR result with the wrong base branch", () => {
		const result = verify([{ ...pullRequest, baseRefName: "develop" }]);
		assert.equal(result.ok, false);
		assert.match(result.summary, /found 0/);
	});

	test("reports gh command failure during PR verification", () => {
		const result = verify([], false);
		assert.equal(result.ok, false);
		assert.match(result.summary, /Unable to verify release docs PR with gh/);
	});

	test("refuses a pushed head that isn't a full lowercase commit SHA before asking git or gh", () => {
		for (const expected of [head.slice(0, 39), `${head}0`, `x${head}`, `${head}\n`, head.toUpperCase(), "", "HEAD"]) {
			const calls: string[] = [];
			const result = verifyReleaseDocsPr("feature/docs", expected, "main", "/repo", (command) => {
				calls.push(command);
				return { command, ok: true, output: head };
			});
			assert.deepEqual(
				{ ok: result.ok, error: result.error, calls },
				{ ok: false, error: true, calls: [] },
				JSON.stringify(expected),
			);
			assert.equal(result.summary, "Expected a full lowercase SHA for the commit pushed for this PR.");
		}
	});

	test("refuses when the local HEAD can't be read as a full commit SHA", () => {
		for (const [ok, output] of [
			[false, head],
			[true, "fatal: not a git repository"],
			[true, `${head}0`],
			[true, `x${head}`],
		] as const) {
			const result = verifyReleaseDocsPr("feature/docs", head, "main", "/repo", (command) =>
				command === "git" ? { command, ok, output } : assert.fail("gh must not run when HEAD is unreadable"),
			);
			assert.equal(result.ok, false);
			assert.equal(result.error, true);
			assert.equal(result.summary, `Unable to read the local HEAD to verify the docs PR: ${output}`);
		}
	});

	test("asks git for HEAD and gh for the open PRs of that branch in bastani-inc/atomic", () => {
		const calls: Array<[string, readonly string[], string | undefined]> = [];
		const result = verifyReleaseDocsPr("feature/docs", head, "main", "/repo", (command, args, cwd) => {
			calls.push([command, args, cwd]);
			return { command, ok: true, output: command === "git" ? head : JSON.stringify([pullRequest]) };
		});
		assert.equal(result.ok, true);
		assert.equal(result.summary, `Verified open PR ${pullRequest.url} from feature/docs to main.`);
		assert.deepEqual(calls, [
			["git", ["rev-parse", "HEAD"], "/repo"],
			[
				"gh",
				[
					"pr",
					"list",
					"--repo",
					"bastani-inc/atomic",
					"--head",
					"feature/docs",
					"--base",
					"main",
					"--state",
					"open",
					"--json",
					"url,headRefName,headRefOid,headRepository,baseRefName,state",
					"--limit",
					"100",
				],
				"/repo",
			],
		]);
	});

	test("matches no PR that differs in branch, state or URL, or lacks a field", () => {
		const { headRepository: _repository, ...noRepository } = pullRequest;
		for (const pr of [
			{ ...pullRequest, headRefName: "feature/other" },
			{ ...pullRequest, state: "CLOSED" },
			{ ...pullRequest, url: "" },
			{ ...pullRequest, url: 7 },
			{ ...pullRequest, url: [pullRequest.url] },
			noRepository,
			null,
		]) {
			const result = verify([pr as typeof pullRequest]);
			assert.equal(result.ok, false, JSON.stringify(pr));
			assert.equal(result.error, undefined);
			assert.match(result.summary, /found 0\.$/u);
		}
	});

	test("reports gh output that isn't a list of pull requests", () => {
		for (const output of ['{"url":"x"}', "not json"]) {
			const result = verifyReleaseDocsPr("feature/docs", head, "main", "/repo", (command) => ({
				command,
				ok: true,
				output: command === "git" ? head : output,
			}));
			assert.equal(result.ok, false);
			assert.equal(result.error, true);
			assert.match(result.summary, /^Unable to parse gh PR verification output\./u);
			if (output.startsWith("{")) assert.match(result.summary, /Parse error: Expected a list of pull requests\./u);
		}
	});

	test("the verify-pr command takes exactly the branch and the pushed commit", () => {
		const repo = mkdtempSync(join(tmpdir(), "release-docs-verify-args-"));
		try {
			runGit(repo, ["init", "--quiet", "-b", "feature/docs"]);
			writeFileSync(join(repo, "README.md"), "# test\n");
			runGit(repo, ["add", "README.md"]);
			commitAll(repo, "initial");
			const run = (command: string, ...args: string[]) => {
				const result = spawnSync(
					bunExecutable(),
					[join(process.cwd(), "scripts/release/release-docs.ts"), command, ...args],
					{
						cwd: repo,
						env: createGitEnvironment(),
						encoding: "utf8",
					},
				);
				return { status: result.status, summary: JSON.parse(result.stdout).summary as string };
			};
			const cli = (...args: string[]) => run("verify-pr", ...args);
			const usage = "Usage: verify-pr <original-branch> <pushed-head-sha>";
			// Another command given two arguments it doesn't take prints its own usage, not verify-pr's checks.
			assert.deepEqual(run("docs-check", "feature/other", head), { status: 1, summary: "Usage: docs-check " });
			assert.deepEqual(cli("feature/docs"), { status: 1, summary: usage });
			assert.deepEqual(cli("feature/docs", head, "extra"), { status: 1, summary: usage });
			assert.deepEqual(cli("feature/other", head), {
				status: 2,
				summary: "Current branch drifted from feature/other to feature/docs.",
			});
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
});

describe("release-docs validation flow", () => {
	test("skips model repair when initial deterministic validation passes", () => {
		assert.equal(nextDocsValidationPhase(true), "skip_repair");
	});

	test("repairs and revalidates when initial deterministic validation fails", () => {
		assert.equal(nextDocsValidationPhase(false), "repair_then_revalidate");
	});

	test("runs Mintlify only on a Node 24 that CI's range allows, and names the fix otherwise", () => {
		for (const version of ["v24.20.0", "v24.22.0\n", "24.99.1"]) {
			assert.equal(mintlifyNodeProblem(version), undefined, version);
		}
		for (const version of ["v24.19.9", "v25.0.0", "v26.3.0", "v22.23.3", "", "node: not found"]) {
			assert.match(
				mintlifyNodeProblem(version) ?? "",
				/^Mintlify runs on Node >=24\.20\.0 <25, as CI's static-checks runs it, but `node` on PATH is /u,
				version,
			);
		}
		assert.match(
			mintlifyNodeProblem("v26.3.0") ?? "",
			/is v26\.3\.0\. Put Node 24 first on PATH, for example with `mise exec node@24 -- bun run scripts\/release\/release-docs\.ts docs-check`/u,
		);
		assert.match(mintlifyNodeProblem("") ?? "", /is missing or unreadable\./u);
	});
});

describe("release-docs stale-doc task merging", () => {
	test("merges tasks that share owner docs before fan-out", () => {
		const merged = mergeStaleDocTasksByOwnerDocs([
			task("cli-flags", ["packages/coding-agent/docs/cli.mdx"]),
			task("workflows", ["packages/coding-agent/docs/workflows.mdx"]),
			task("cli-examples", ["./packages/coding-agent/docs/cli.mdx"]),
		]);

		assert.equal(merged.length, 2);
		assert.deepEqual(merged[0]?.owner_docs, ["packages/coding-agent/docs/cli.mdx"]);
		assert.match(merged[0]?.update_instructions ?? "", /cli-flags/);
		assert.match(merged[0]?.update_instructions ?? "", /cli-examples/);
		assert.deepEqual(merged[1]?.owner_docs, ["packages/coding-agent/docs/workflows.mdx"]);
	});

	test("merges transitive owner-doc overlaps into one component", () => {
		const merged = mergeStaleDocTasksByOwnerDocs([
			task("a", ["packages/coding-agent/docs/a.mdx"]),
			task("b", ["packages/coding-agent/docs/a.mdx", "packages/coding-agent/docs/b.mdx"]),
			task("c", ["packages/coding-agent/docs/b.mdx"]),
			task("d", ["packages/coding-agent/docs/d.mdx"]),
		]);

		assert.equal(merged.length, 2);
		assert.deepEqual(merged[0]?.owner_docs, ["packages/coding-agent/docs/a.mdx", "packages/coding-agent/docs/b.mdx"]);
		assert.match(merged[0]?.id ?? "", /^merged-/);
		assert.deepEqual(merged[1]?.owner_docs, ["packages/coding-agent/docs/d.mdx"]);
	});

	test("deduplicates owner docs on standalone tasks", () => {
		const [deduped] = mergeStaleDocTasksByOwnerDocs([
			task("a", ["packages/coding-agent/docs/a.mdx", "./packages/coding-agent/docs/a.mdx"]),
		]);

		assert.deepEqual(deduped?.owner_docs, ["packages/coding-agent/docs/a.mdx"]);
	});

	test("builds unique update task keys even when model ids repeat", () => {
		const tasks = [
			task("same-id", ["packages/coding-agent/docs/a.mdx"]),
			task("same-id", ["packages/coding-agent/docs/b.mdx"]),
		];

		assert.deepEqual(tasks.map(releaseDocsUpdateTaskKey), ["001-same-id", "002-same-id"]);
	});
});
