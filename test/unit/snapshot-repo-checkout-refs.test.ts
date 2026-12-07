import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	checkoutBaseRepository,
	volumeRootGitExcludes,
} from "../../packages/coding-agent/src/core/snapshots/repo-checkout.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function gitEnv(root: string): NodeJS.ProcessEnv {
	const globalConfig = join(root, "gitconfig");
	if (!existsSync(globalConfig)) {
		writeFileSync(
			globalConfig,
			'[user]\n\tname = Fixture\n\temail = fixture@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgSign = false\n[protocol "file"]\n\tallow = always\n',
		);
	}
	return { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1", HOME: root };
}

function git(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[], input?: string): string {
	const res = spawnSync("git", args, { cwd, env, encoding: "utf8", input });
	if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
	return res.stdout.trim();
}

interface SourceRepo {
	readonly root: string;
	readonly env: NodeJS.ProcessEnv;
	readonly bare: string;
	readonly url: string;
	readonly firstCommit: string;
}

/** A bare repository with main (default, 2 commits), feature, an annotated tag v1 and a lightweight tag light. */
function makeSourceRepo(): SourceRepo {
	const root = makeTempDir("atomic-checkout-src-");
	const env = gitEnv(root);
	const bare = join(root, "source.git");
	const work = join(root, "work");
	git(root, env, ["init", "-q", "--bare", bare]);
	git(root, env, ["clone", "-q", bare, work]);
	writeFileSync(join(work, "README.md"), "one\n");
	mkdirSync(join(work, "src"));
	writeFileSync(join(work, "src", "index.ts"), "export {};\n");
	git(work, env, ["add", "-A"]);
	git(work, env, ["commit", "-q", "-m", "one"]);
	const firstCommit = git(work, env, ["rev-parse", "HEAD"]);
	git(work, env, ["tag", "-a", "v1", "-m", "v1"]);
	writeFileSync(join(work, "README.md"), "two\n");
	git(work, env, ["commit", "-q", "-am", "two"]);
	git(work, env, ["tag", "light"]);
	git(work, env, ["push", "-q", "origin", "HEAD:main", "--tags"]);
	git(work, env, ["checkout", "-q", "-b", "feature", firstCommit]);
	writeFileSync(join(work, "feature.txt"), "feature\n");
	git(work, env, ["add", "-A"]);
	git(work, env, ["commit", "-q", "-m", "feature"]);
	git(work, env, ["push", "-q", "origin", "feature"]);
	git(bare, env, ["symbolic-ref", "HEAD", "refs/heads/main"]);
	return { root, env, bare, url: pathToFileURL(bare).href, firstCommit };
}

/** A bare repository whose one commit holds exactly `files`, written with plumbing so any host can hold it. */
function makeBareRepoWithFiles(files: readonly string[]): { readonly url: string; readonly env: NodeJS.ProcessEnv } {
	const root = makeTempDir("atomic-checkout-names-");
	const env = gitEnv(root);
	const bare = join(root, "names.git");
	git(root, env, ["init", "-q", "--bare", bare]);
	const blob = git(bare, env, ["hash-object", "-w", "--stdin"], "same content\n");
	const byFolder = new Map<string, string[]>();
	for (const file of files) {
		const slash = file.indexOf("/");
		const folder = slash === -1 ? "" : file.slice(0, slash);
		const name = slash === -1 ? file : file.slice(slash + 1);
		byFolder.set(folder, [...(byFolder.get(folder) ?? []), name]);
	}
	const rootEntries: string[] = [];
	for (const [folder, names] of byFolder) {
		if (folder === "") {
			for (const name of names) rootEntries.push(`100644 blob ${blob}\t${name}`);
		} else {
			const subtree = git(bare, env, ["mktree"], `${names.map((n) => `100644 blob ${blob}\t${n}`).join("\n")}\n`);
			rootEntries.push(`040000 tree ${subtree}\t${folder}`);
		}
	}
	const tree = git(bare, env, ["mktree"], `${rootEntries.join("\n")}\n`);
	const commit = git(bare, env, ["commit-tree", tree, "-m", "names"]);
	git(bare, env, ["update-ref", "refs/heads/main", commit]);
	git(bare, env, ["symbolic-ref", "HEAD", "refs/heads/main"]);
	return { url: pathToFileURL(bare).href, env };
}

function repoState(dir: string, env: NodeJS.ProcessEnv): Record<string, string> {
	const run = (args: readonly string[]): string => {
		const res = spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });
		return res.status === 0 ? res.stdout.trim() : `<exit ${res.status}>`;
	};
	const branch = run(["symbolic-ref", "-q", "--short", "HEAD"]);
	return {
		head: run(["rev-parse", "HEAD"]),
		branch,
		upstreamRemote: run(["config", "--get", `branch.${branch}.remote`]),
		upstreamMerge: run(["config", "--get", `branch.${branch}.merge`]),
		originHead: run(["symbolic-ref", "refs/remotes/origin/HEAD"]),
		refs: run(["for-each-ref", "--format=%(refname) %(objectname)"]),
		status: run(["status", "--porcelain", "--untracked-files=all"]),
	};
}

function emptyMountedVolume(): string {
	const root = makeTempDir("atomic-checkout-dst-");
	const dir = join(root, "mnt");
	mkdirSync(dir);
	return dir;
}

/** `env` with Git settings given the way `git -c` would, so every Git command of the checkout reads them. */
function withGitSettings(env: NodeJS.ProcessEnv, settings: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
	const entries = Object.entries(settings);
	const out: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_COUNT: String(entries.length) };
	entries.forEach(([key, value], index) => {
		out[`GIT_CONFIG_KEY_${index}`] = key;
		out[`GIT_CONFIG_VALUE_${index}`] = value;
	});
	return out;
}

async function refusal(run: Promise<unknown>): Promise<SnapshotError> {
	try {
		await run;
	} catch (error) {
		assert.ok(error instanceof SnapshotError, String(error));
		return error;
	}
	assert.fail("expected the checkout to be refused");
}

describe("which commit a base checkout picks", () => {
	test("a ref that names no branch, tag or commit is refused, naming the repository when it may be shown", async () => {
		const source = makeSourceRepo();
		const named = await refusal(
			checkoutBaseRepository({
				dir: emptyMountedVolume(),
				repoUrl: source.url,
				originUrl: source.url,
				ref: "no-such-ref",
				env: source.env,
			}),
		);
		assert.equal(named.code, "io");
		assert.equal(named.retryable, false);
		assert.equal(named.message, `Base ref "no-such-ref" is not a branch, tag or commit of "${source.url}".`);

		const hidden = await refusal(
			checkoutBaseRepository({
				dir: emptyMountedVolume(),
				repoUrl: source.url,
				originUrl: undefined,
				ref: "no-such-ref",
				env: source.env,
			}),
		);
		assert.equal(hidden.message, 'Base ref "no-such-ref" is not a branch, tag or commit of the base repository.');
	});

	test("a ref only the remote knows, outside its branches and tags, is fetched and checked out detached", async () => {
		const source = makeSourceRepo();
		git(source.bare, source.env, ["update-ref", "refs/review/42", source.firstCommit]);
		const dir = emptyMountedVolume();
		const result = await checkoutBaseRepository({
			dir,
			repoUrl: source.url,
			originUrl: source.url,
			ref: "refs/review/42",
			env: source.env,
		});
		assert.deepEqual(result, { head: source.firstCommit, branch: undefined });
		const state = repoState(dir, source.env);
		assert.equal(state.head, source.firstCommit);
		assert.equal(state.branch, "<exit 1>");
		assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "one\n");
		assert.equal(existsSync(join(dir, ".git", "FETCH_HEAD")), false, "the fetch's scratch record is removed");
	});

	test("a branch is checked out tracking origin, or without an upstream when no origin may be recorded", async () => {
		const source = makeSourceRepo();
		const tracked = emptyMountedVolume();
		assert.deepEqual(
			await checkoutBaseRepository({
				dir: tracked,
				repoUrl: source.url,
				originUrl: source.url,
				ref: "feature",
				env: source.env,
			}),
			{ head: git(source.bare, source.env, ["rev-parse", "feature"]), branch: "feature" },
		);
		assert.equal(repoState(tracked, source.env).upstreamMerge, "refs/heads/feature");

		const untracked = emptyMountedVolume();
		const result = await checkoutBaseRepository({
			dir: untracked,
			repoUrl: source.url,
			originUrl: undefined,
			ref: "feature",
			env: source.env,
		});
		assert.deepEqual(result, { head: git(source.bare, source.env, ["rev-parse", "feature"]), branch: "feature" });
		const state = repoState(untracked, source.env);
		assert.deepEqual([state.branch, state.upstreamRemote, state.upstreamMerge], ["feature", "<exit 1>", "<exit 1>"]);
		assert.equal(git(untracked, source.env, ["remote"]), "", "no origin is recorded");
	});

	test("a remote whose HEAD is a commit, not a branch, is checked out at that commit, detached", async () => {
		const source = makeSourceRepo();
		git(source.bare, source.env, ["update-ref", "--no-deref", "HEAD", source.firstCommit]);
		const dir = emptyMountedVolume();
		const result = await checkoutBaseRepository({ dir, repoUrl: source.url, originUrl: source.url, env: source.env });
		assert.deepEqual(result, { head: source.firstCommit, branch: undefined });
		assert.equal(repoState(dir, source.env).branch, "<exit 1>");
		assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "one\n");
	});

	test("an empty remote leaves an empty repository and no commit", async () => {
		const root = makeTempDir("atomic-checkout-empty-");
		const env = gitEnv(root);
		const bare = join(root, "empty.git");
		git(root, env, ["init", "-q", "--bare", bare]);
		const dir = emptyMountedVolume();
		const result = await checkoutBaseRepository({
			dir,
			repoUrl: pathToFileURL(bare).href,
			originUrl: pathToFileURL(bare).href,
			env,
		});
		assert.deepEqual(result, { head: undefined, branch: undefined });
		assert.deepEqual(readdirSync(dir), [".git"]);
	});
});

describe("a base checkout that can't fetch", () => {
	test("says which repository it couldn't fetch, or that the URL is not shown, and never prints a credential", async () => {
		const root = makeTempDir("atomic-checkout-missing-");
		const env = gitEnv(root);
		const missing = pathToFileURL(join(root, "missing.git")).href;
		const named = await refusal(
			checkoutBaseRepository({ dir: emptyMountedVolume(), repoUrl: missing, originUrl: missing, env }),
		);
		assert.equal(named.code, "io");
		assert.ok(named.message.startsWith(`Failed to fetch base repository "${missing}": `), named.message);

		// Git repeats a path it can't read word for word: the message shows the URL Atomic may show in its place.
		const secretPath = join(root, "s3cret-token", "missing.git");
		const hidden = await refusal(
			checkoutBaseRepository({ dir: emptyMountedVolume(), repoUrl: secretPath, originUrl: undefined, env }),
		);
		assert.ok(
			hidden.message.startsWith(
				"Failed to fetch base repository (URL not shown): fatal: 'the base repository URL' does not appear to be a git repository fatal: Could not read from remote repository.",
			),
			hidden.message,
		);
		assert.doesNotMatch(hidden.message, /s3cret/u);
		const shown = await refusal(
			checkoutBaseRepository({ dir: emptyMountedVolume(), repoUrl: secretPath, originUrl: missing, env }),
		);
		assert.ok(
			shown.message.startsWith(
				`Failed to fetch base repository "${missing}": fatal: '${missing}' does not appear to be a git repository fatal: Could not read from remote repository.`,
			),
			shown.message,
		);
		assert.doesNotMatch(shown.message, /s3cret/u);
	});
});

describe("paths the image's filesystem would store as one name", () => {
	const commitOf = (url: string, env: NodeJS.ProcessEnv): string =>
		git(fileURLToPath(url), env, ["rev-parse", "main"]);

	test("are refused before checkout, naming every pair and what they differ in", async () => {
		const files = ["README.md", "readme.md", "Docs/a.txt", "docs/b.txt", "caf\u00e9.txt", "cafe\u0301.txt"];
		const repo = makeBareRepoWithFiles(files);
		const commit = commitOf(repo.url, repo.env).slice(0, 12);
		// Each case sets both, because `git init` writes the temp folder's own behaviour into the new repository's config.
		for (const [settings, differ, pairs] of [
			[
				{ "core.ignorecase": "true", "core.precomposeunicode": "false" },
				"letter case",
				'"Docs" and "docs"; "README.md" and "readme.md"',
			],
			[
				{ "core.ignorecase": "false", "core.precomposeunicode": "true" },
				"Unicode normalization",
				'"cafe\u0301.txt" and "caf\u00e9.txt"',
			],
			[
				{ "core.ignorecase": "true", "core.precomposeunicode": "true" },
				"letter case or Unicode normalization",
				'"Docs" and "docs"; "README.md" and "readme.md"; "cafe\u0301.txt" and "caf\u00e9.txt"',
			],
		] as const) {
			const dir = emptyMountedVolume();
			const error = await refusal(
				checkoutBaseRepository({
					dir,
					repoUrl: repo.url,
					originUrl: repo.url,
					env: withGitSettings(repo.env, settings),
				}),
			);
			assert.equal(error.code, "path-collision");
			assert.equal(
				error.message,
				`The repository at ${commit} has paths that differ only in ${differ}, which this worktree image's filesystem stores as one name: ${pairs}. Nothing was checked out. Rename one path of each pair in the repository, then run the command again.`,
				differ,
			);
			assert.deepEqual(
				readdirSync(dir).filter((name) => name !== ".git"),
				[],
			);
		}
	});

	test("names the first ten pairs and counts the rest", async () => {
		const files = Array.from({ length: 12 }, (_, i) => [
			`f${String(i).padStart(2, "0")}.txt`,
			`F${String(i).padStart(2, "0")}.txt`,
		]).flat();
		const repo = makeBareRepoWithFiles(files);
		const error = await refusal(
			checkoutBaseRepository({
				dir: emptyMountedVolume(),
				repoUrl: repo.url,
				originUrl: repo.url,
				env: withGitSettings(repo.env, { "core.ignorecase": "true" }),
			}),
		);
		const named = Array.from(
			{ length: 10 },
			(_, i) => `"F${String(i).padStart(2, "0")}.txt" and "f${String(i).padStart(2, "0")}.txt"`,
		);
		assert.ok(
			error.message.includes(`stores as one name: ${named.join("; ")}; and 2 more. Nothing was checked out.`),
			error.message,
		);
	});

	test.skipIf(!keepsLetterCaseApart(tmpdir()))(
		"are checked out as they are where the filesystem keeps them apart (not on a case-insensitive temp folder)",
		async () => {
			const repo = makeBareRepoWithFiles(["README.md", "readme.md"]);
			const dir = emptyMountedVolume();
			await checkoutBaseRepository({
				dir,
				repoUrl: repo.url,
				originUrl: repo.url,
				env: withGitSettings(repo.env, { "core.ignorecase": "false", "core.precomposeunicode": "false" }),
			});
			assert.deepEqual(
				readdirSync(dir)
					.filter((name) => name !== ".git")
					.sort(),
				["README.md", "readme.md"],
			);
		},
	);
});

function keepsLetterCaseApart(folder: string): boolean {
	const probe = mkdtempSync(join(folder, "atomic-case-probe-"));
	try {
		writeFileSync(join(probe, "name"), "");
		return !existsSync(join(probe, "NAME"));
	} finally {
		rmSync(probe, { recursive: true, force: true });
	}
}

describe("folders an operating system makes at the root of a volume", () => {
	test("are macOS's and Windows' own, and Linux makes none", () => {
		assert.deepEqual(volumeRootGitExcludes("darwin"), [
			"/.fseventsd/",
			"/.Spotlight-V100/",
			"/.Trashes/",
			"/.TemporaryItems/",
		]);
		assert.deepEqual(volumeRootGitExcludes("win32"), ["/System Volume Information/", "/$RECYCLE.BIN/"]);
		assert.deepEqual(volumeRootGitExcludes("linux"), []);
	});
});
