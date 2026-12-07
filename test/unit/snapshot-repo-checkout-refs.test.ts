import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { createDefaultMountController } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	checkoutBaseRepository,
	findPathCollisions,
	volumeRootGitExcludes,
} from "../../packages/coding-agent/src/core/snapshots/repo-checkout.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

/** This machine's own platform, before a test reports it as win32. */
const host = vi.hoisted(() => ({ platform: process.platform }));

// A test that runs the name check as on Windows (the platform reads win32) still runs this machine's own git, found
// the way this machine finds programs: Windows' rules would take no folder of this machine's PATH.
vi.mock("../../packages/coding-agent/src/core/snapshots/host-tools.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/host-tools.js")>();
	return {
		...real,
		findProgram: (command: string, env?: NodeJS.ProcessEnv) => real.findProgram(command, env, host.platform),
	};
});

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0)
		rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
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

/**
 * `env` with a `git` first on PATH that deletes `ref` from the `bare` repository before it fetches, the way a push
 * between listing the remote and fetching it would, then runs this host's git. The paths reach it as variables.
 */
function withPushBeforeFetch(env: NodeJS.ProcessEnv, bare: string, ref: string): NodeJS.ProcessEnv {
	const folder = makeTempDir("atomic-git-push-between-");
	writeFileSync(
		join(folder, "git"),
		'#!/bin/sh\nfor arg in "$@"; do\n\tif [ "$arg" = fetch ]; then\n\t\t"$STAND_IN_GIT" --git-dir="$STAND_IN_BARE" update-ref -d "$STAND_IN_REF" || exit 1\n\t\tbreak\n\tfi\ndone\nexec "$STAND_IN_GIT" "$@"\n',
		{ mode: 0o755 },
	);
	return {
		...env,
		PATH: `${folder}${delimiter}${env.PATH}`,
		STAND_IN_GIT: spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim(),
		STAND_IN_BARE: bare,
		STAND_IN_REF: ref,
	};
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

	// `git ls-remote` and `git fetch` talk to the remote twice, and a push between them can delete the branch the first
	// named as the default. The branch here is named like another commit, which only HEAD's own line may be read as.
	// The push is a shell script standing in for git on PATH, which Windows wouldn't run.
	test.skipIf(process.platform === "win32")(
		"a default branch deleted between listing the remote and fetching it: the commit HEAD named is checked out detached",
		async () => {
			const source = makeSourceRepo();
			const head = git(source.bare, source.env, ["rev-parse", "main"]);
			const defaultBranch = `refs/heads/${source.firstCommit}`;
			git(source.bare, source.env, ["update-ref", defaultBranch, head]);
			git(source.bare, source.env, ["symbolic-ref", "HEAD", defaultBranch]);
			const dir = emptyMountedVolume();

			const result = await checkoutBaseRepository({
				dir,
				repoUrl: source.url,
				originUrl: source.url,
				env: withPushBeforeFetch(source.env, source.bare, defaultBranch),
			});

			assert.deepEqual(result, { head, branch: undefined });
			const state = repoState(dir, source.env);
			assert.deepEqual([state.head, state.branch, state.originHead], [head, "<exit 1>", "<exit 128>"]);
			assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "two\n");
		},
	);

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

/** Whether this host's temp filesystem, where these tests' volumes are, stores `a` and `b` as one file. */
function oneFileHere(a: string, b: string): boolean {
	const probe = makeTempDir("atomic-name-probe-");
	writeFileSync(join(probe, a), "a");
	writeFileSync(join(probe, b), "b");
	return readdirSync(probe).length === 1;
}

const quotedPairs = (groups: readonly (readonly string[])[]): string =>
	groups.map((group) => group.map((path) => `"${path}"`).join(" and ")).join("; ");

/** The scratch folders a checkout left in its `.git`; it should leave none. */
const scratchLeftIn = (dir: string): string[] =>
	readdirSync(join(dir, ".git")).filter((name) => name.startsWith("atomic-names-"));

describe("paths the image's filesystem would store as one name", () => {
	const commitOf = (url: string, env: NodeJS.ProcessEnv): string =>
		git(fileURLToPath(url), env, ["rev-parse", "main"]);

	// Git's settings name the candidates, and the volume decides. These tests' volumes are on this host's temp
	// filesystem, so the expected refusals are the pairs it stores as one file: none on Linux, the letter-case pairs on
	// Windows and macOS, and the normalization pair on macOS too. The macOS and Windows unit jobs run the refusals.
	test("are refused before checkout where the volume stores them as one name, naming every such pair and what they differ in", async () => {
		const caseGroups = [
			["Docs", "docs"],
			["README.md", "readme.md"],
		];
		const caseFiles = ["README.md", "readme.md", "Docs/a.txt", "docs/b.txt"];
		const normalizationGroups = [["cafe\u0301.txt", "caf\u00e9.txt"]];
		const normalizationFiles = ["caf\u00e9.txt", "cafe\u0301.txt"];
		// Each case sets both, because `git init` writes the temp folder's own behaviour into the new repository's config.
		for (const [settings, differ, candidates, files] of [
			[{ "core.ignorecase": "true", "core.precomposeunicode": "false" }, "letter case", caseGroups, caseFiles],
			[
				{ "core.ignorecase": "false", "core.precomposeunicode": "true" },
				"Unicode normalization",
				normalizationGroups,
				normalizationFiles,
			],
			[
				{ "core.ignorecase": "true", "core.precomposeunicode": "true" },
				"letter case or Unicode normalization",
				[...caseGroups, ...normalizationGroups],
				[...caseFiles, ...normalizationFiles],
			],
		] as const) {
			const repo = makeBareRepoWithFiles(files);
			const commit = commitOf(repo.url, repo.env).slice(0, 12);
			const merged = candidates.filter(([a, b]) => oneFileHere(a!, b!));
			const dir = emptyMountedVolume();
			const run = checkoutBaseRepository({
				dir,
				repoUrl: repo.url,
				originUrl: repo.url,
				env: withGitSettings(repo.env, settings),
			});
			if (merged.length === 0) {
				await run;
				assert.deepEqual(
					readdirSync(dir)
						.filter((name) => name !== ".git")
						.sort(),
					[...new Set(files.map((file) => file.split("/")[0]!))].sort(),
					differ,
				);
			} else {
				const error = await refusal(run);
				assert.equal(error.code, "path-collision");
				assert.equal(error.retryable, false);
				assert.equal(
					error.message,
					`The repository at ${commit} has paths that differ only in ${differ}, which this worktree image's filesystem stores as one name: ${quotedPairs(merged)}. Nothing was checked out. Rename one path of each pair in the repository, then run the command again.`,
					differ,
				);
				assert.deepEqual(
					readdirSync(dir).filter((name) => name !== ".git"),
					[],
				);
			}
			assert.deepEqual(scratchLeftIn(dir), [], differ);
		}
	});

	test("a pair in one folder stays a candidate when its folder only folds like another folder", () => {
		assert.deepEqual(
			findPathCollisions(
				[
					"\u03bb\u03cc\u03b3\u03bf\u03c2/README.md",
					"\u03bb\u03cc\u03b3\u03bf\u03c2/readme.md",
					"\u03bb\u03cc\u03b3\u03bf\u03c3/readme.md",
				],
				{
					ignoreCase: true,
					ignoreNormalization: false,
				},
			),
			[
				["\u03bb\u03cc\u03b3\u03bf\u03c2", "\u03bb\u03cc\u03b3\u03bf\u03c3"],
				["\u03bb\u03cc\u03b3\u03bf\u03c2/README.md", "\u03bb\u03cc\u03b3\u03bf\u03c2/readme.md"],
			],
		);
	});

	test("names the first ten pairs and counts the rest, where the volume stores them as one name", async () => {
		const files = Array.from({ length: 12 }, (_, i) => [
			`f${String(i).padStart(2, "0")}.txt`,
			`F${String(i).padStart(2, "0")}.txt`,
		]).flat();
		const repo = makeBareRepoWithFiles(files);
		const dir = emptyMountedVolume();
		const run = checkoutBaseRepository({
			dir,
			repoUrl: repo.url,
			originUrl: repo.url,
			env: withGitSettings(repo.env, { "core.ignorecase": "true" }),
		});
		if (!oneFileHere("f00.txt", "F00.txt")) {
			await run;
			assert.equal(readdirSync(dir).filter((name) => name !== ".git").length, 24);
			return;
		}
		const error = await refusal(run);
		const named = Array.from(
			{ length: 10 },
			(_, i) => `"F${String(i).padStart(2, "0")}.txt" and "f${String(i).padStart(2, "0")}.txt"`,
		);
		assert.ok(
			error.message.includes(`stores as one name: ${named.join("; ")}; and 2 more. Nothing was checked out.`),
			error.message,
		);
	});

	test("a check the volume can't answer refuses with the reason, never as a collision, and leaves nothing behind", async () => {
		const upper = `${"A".repeat(300)}.txt`;
		const lower = `${"a".repeat(300)}.txt`;
		const repo = makeBareRepoWithFiles([upper, lower]);
		const dir = emptyMountedVolume();

		const error = await refusal(
			checkoutBaseRepository({
				dir,
				repoUrl: repo.url,
				originUrl: repo.url,
				env: withGitSettings(repo.env, { "core.ignorecase": "true" }),
			}),
		);

		assert.equal(error.code, "io");
		assert.equal(error.retryable, false);
		assert.ok(
			error.message.startsWith(
				`Atomic couldn't check whether this worktree image's filesystem stores "${upper}" and "${lower}" as one name: `,
			),
			error.message,
		);
		assert.ok(error.message.endsWith(". Nothing was checked out."), error.message);
		assert.deepEqual(
			readdirSync(dir).filter((name) => name !== ".git"),
			[],
		);
		assert.deepEqual(scratchLeftIn(dir), []);
	});

	// The names come from the repository, so on Windows they are refused before the check opens any file with them. The
	// check runs as on Windows here, by reporting the platform as win32, the way other tests in this repository stand in.
	test("names Windows changes or reserves are refused before anything is created, as Git for Windows refuses them", async () => {
		const reason =
			'a name Windows changes or reserves (a "\\", a control character, one of < > : " | ? *, a trailing "." or space, or a device name such as CON or NUL)';
		for (const [first, second] of [
			["..\\..\\ESCAPED.txt", "..\\..\\escaped.txt"],
			["CON.txt", "con.txt"],
			["NUL .txt", "nul .txt"],
			["STREAM:A", "stream:a"],
			["TRAILING.", "trailing."],
			["TAB\tX", "tab\tx"],
		] as const) {
			const repo = makeBareRepoWithFiles([first, second]);
			const dir = emptyMountedVolume();
			const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
			Object.defineProperty(process, "platform", { ...platform, value: "win32" });
			let error: SnapshotError;
			try {
				error = await refusal(
					checkoutBaseRepository({
						dir,
						repoUrl: repo.url,
						originUrl: repo.url,
						env: withGitSettings(repo.env, { "core.ignorecase": "true" }),
					}),
				);
			} finally {
				Object.defineProperty(process, "platform", platform);
			}

			assert.equal(error.code, "io", first);
			assert.equal(
				error.message,
				`Atomic couldn't check whether this worktree image's filesystem stores "${first}" and "${second}" as one name: "${first}" is ${reason}. Nothing was checked out.`,
			);
			assert.deepEqual(
				readdirSync(join(dir, ".git")).filter((name) => name.startsWith("atomic-names-")),
				[],
				first,
			);
		}
	});

	test.skipIf(!isElevatedWindows())(
		"on Atomic's own Windows image, letters NTFS keeps apart are checked out and letter case is refused",
		{ timeout: 300_000 },
		async () => {
			const root = makeTempDir("atomic-ntfs-names-");
			const imagePath = join(root, "worktree.vhdx");
			const mountPoint = join(root, "worktree");
			mkdirSync(mountPoint);
			const controller = createDefaultMountController("win32");
			await controller.createImage!({ imagePath, sizeBytes: 256 * 1024 * 1024, format: "vhdx-ntfs" });
			await controller.mount({ imagePath, mountPoint, format: "vhdx-ntfs" });
			try {
				const pairs: readonly (readonly [string, string, boolean])[] = [
					["\u03bb\u03cc\u03b3\u03bf\u03c2.txt", "\u03bb\u03cc\u03b3\u03bf\u03c3.txt", false],
					["\u0131.txt", "i.txt", false],
					["\u212a.txt", "k.txt", false],
					["README.txt", "readme.txt", true],
				];
				for (const [index, [first, second, oneName]] of pairs.entries()) {
					const repo = makeBareRepoWithFiles([first, second]);
					const dir = join(mountPoint, `checkout-${index}`);
					mkdirSync(dir);
					const run = checkoutBaseRepository({ dir, repoUrl: repo.url, originUrl: repo.url, env: repo.env });
					if (oneName) {
						assert.equal((await refusal(run)).code, "path-collision", first);
					} else {
						await run;
						assert.deepEqual(
							readdirSync(dir)
								.filter((name) => name !== ".git")
								.sort(),
							[first, second].sort(),
							first,
						);
					}
					assert.deepEqual(scratchLeftIn(dir), [], first);
				}
				const nested = makeBareRepoWithFiles([
					"\u03bb\u03cc\u03b3\u03bf\u03c2/README.txt",
					"\u03bb\u03cc\u03b3\u03bf\u03c2/readme.txt",
					"\u03bb\u03cc\u03b3\u03bf\u03c3/x.txt",
				]);
				const dir = join(mountPoint, "checkout-nested");
				mkdirSync(dir);
				const error = await refusal(
					checkoutBaseRepository({ dir, repoUrl: nested.url, originUrl: nested.url, env: nested.env }),
				);
				assert.ok(
					error.message.includes(
						'stores as one name: "\u03bb\u03cc\u03b3\u03bf\u03c2/README.txt" and "\u03bb\u03cc\u03b3\u03bf\u03c2/readme.txt". Nothing was checked out.',
					),
					error.message,
				);
			} finally {
				// What this test checks is the names; a program still reading the files it just wrote mustn't keep the image.
				await controller.unmount({ imagePath, mountPoint, format: "vhdx-ntfs", force: true });
				assert.equal(await controller.isMounted?.(mountPoint, imagePath), false, "the image is detached");
			}
		},
	);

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

function isElevatedWindows(): boolean {
	return process.platform === "win32" && spawnSync("net", ["session"], { stdio: "ignore" }).status === 0;
}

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
