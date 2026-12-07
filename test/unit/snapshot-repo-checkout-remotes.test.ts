import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import {
	checkoutBaseRepository,
	findPathCollisions,
} from "../../packages/coding-agent/src/core/snapshots/repo-checkout.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

/** This machine's own platform, before a test reports it as darwin. */
const host = vi.hoisted(() => ({ platform: process.platform }));

// A test that runs the checkout as on macOS (the platform reads darwin) still runs this machine's own git, found the
// way this machine finds programs: on Windows, macOS's rules would take no folder of this machine's PATH.
vi.mock("../../packages/coding-agent/src/core/snapshots/host-tools.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/host-tools.js")>();
	return {
		...real,
		findProgram: (command: string, env?: NodeJS.ProcessEnv) => real.findProgram(command, env, host.platform),
	};
});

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

/** A bare repository with main (default, 2 commits) and a branch feature off its first commit. */
function makeSourceRepo(): SourceRepo {
	const root = makeTempDir("atomic-checkout-remote-");
	const env = gitEnv(root);
	const bare = join(root, "source.git");
	const work = join(root, "work");
	git(root, env, ["init", "-q", "--bare", bare]);
	git(root, env, ["clone", "-q", bare, work]);
	writeFileSync(join(work, "README.md"), "one\n");
	git(work, env, ["add", "-A"]);
	git(work, env, ["commit", "-q", "-m", "one"]);
	const firstCommit = git(work, env, ["rev-parse", "HEAD"]);
	writeFileSync(join(work, "README.md"), "two\n");
	git(work, env, ["commit", "-q", "-am", "two"]);
	git(work, env, ["push", "-q", "origin", "HEAD:main"]);
	git(work, env, ["push", "-q", "origin", `${firstCommit}:refs/heads/feature`]);
	git(bare, env, ["symbolic-ref", "HEAD", "refs/heads/main"]);
	return { root, env, bare, url: pathToFileURL(bare).href, firstCommit };
}

function emptyMountedVolume(): string {
	const dir = join(makeTempDir("atomic-checkout-dst-"), "mnt");
	mkdirSync(dir);
	return dir;
}

/**
 * A bare repository whose one commit holds exactly `files` at its root, written with plumbing, so a host whose own
 * filesystem would store two of the names as one file can still hold them.
 */
function makeBareRepoWithFiles(files: readonly string[]): { readonly url: string; readonly env: NodeJS.ProcessEnv } {
	const root = makeTempDir("atomic-checkout-names-");
	const env = gitEnv(root);
	const bare = join(root, "names.git");
	git(root, env, ["init", "-q", "--bare", bare]);
	const entries = files.map(
		(name) => `100644 blob ${git(bare, env, ["hash-object", "-w", "--stdin"], `${name}\n`)}\t${name}`,
	);
	const tree = git(bare, env, ["mktree"], `${entries.join("\n")}\n`);
	git(bare, env, ["update-ref", "refs/heads/main", git(bare, env, ["commit-tree", tree, "-m", "names"])]);
	git(bare, env, ["symbolic-ref", "HEAD", "refs/heads/main"]);
	return { url: pathToFileURL(bare).href, env };
}

/** `env` with Git settings given the way `git -c` would, so every Git command of the checkout reads them. */
function withGitSettings(env: NodeJS.ProcessEnv, settings: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_COUNT: String(Object.keys(settings).length) };
	Object.entries(settings).forEach(([key, value], index) => {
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

/**
 * `env` with a `git` first on PATH that fails with `stderr` (exit 128) when its arguments include `failing`, and runs
 * the real Git for every other command.
 */
function gitFailingOn(env: NodeJS.ProcessEnv, failing: string, stderr: string): NodeJS.ProcessEnv {
	const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
	const root = makeTempDir("atomic-git-shim-");
	const bin = join(root, "bin");
	mkdirSync(bin);
	writeFileSync(join(root, "stderr.txt"), stderr);
	writeFileSync(
		join(bin, "git"),
		`#!/bin/sh\nfor arg; do if [ "$arg" = '${failing}' ]; then cat '${join(root, "stderr.txt")}' >&2; exit 128; fi; done\nexec '${realGit}' "$@"\n`,
		{ mode: 0o755 },
	);
	return { ...env, PATH: `${bin}:${env.PATH ?? ""}` };
}

describe("which commit a base checkout takes from the remote", () => {
	test("a remote whose HEAD names a branch it no longer has gets no checkout and no origin/HEAD, as git clone does, even with refs named 'undefined'", async () => {
		const source = makeSourceRepo();
		git(source.bare, source.env, ["update-ref", "refs/heads/undefined", source.firstCommit]);
		git(source.bare, source.env, ["update-ref", "refs/tags/undefined", source.firstCommit]);
		git(source.bare, source.env, ["symbolic-ref", "HEAD", "refs/heads/deleted"]);
		const viaClone = join(source.root, "via-clone");
		spawnSync("git", ["clone", "-q", source.url, viaClone], { env: source.env, encoding: "utf8" });
		const dir = emptyMountedVolume();

		const result = await checkoutBaseRepository({ dir, repoUrl: source.url, originUrl: source.url, env: source.env });

		assert.deepEqual(result, { head: undefined, branch: undefined });
		assert.deepEqual(readdirSync(dir), [".git"]);
		assert.deepEqual(readdirSync(viaClone), [".git"], "git clone checks nothing out either");
		for (const repo of [dir, viaClone]) {
			const originHead = spawnSync("git", ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], {
				cwd: repo,
				env: source.env,
				encoding: "utf8",
			});
			assert.equal(originHead.status, 1, `${repo}: ${originHead.stdout}`);
		}
	});

	test("a commit named by an abbreviated hash is checked out detached", async () => {
		const source = makeSourceRepo();
		const dir = emptyMountedVolume();

		const result = await checkoutBaseRepository({
			dir,
			repoUrl: source.url,
			originUrl: source.url,
			ref: source.firstCommit.slice(0, 10),
			env: source.env,
		});

		assert.deepEqual(result, { head: source.firstCommit, branch: undefined });
		assert.equal(git(dir, source.env, ["rev-parse", "HEAD"]), source.firstCommit);
		assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "one\n");
	});

	test("a tag is taken by its own name, even a name Git also gives one of its own files, as git clone does", async () => {
		const source = makeSourceRepo();
		const tagged = git(source.bare, source.env, ["rev-parse", "main"]);
		git(source.bare, source.env, ["update-ref", "refs/tags/FETCH_HEAD", tagged]);
		const viaClone = join(source.root, "via-clone");
		git(source.root, source.env, ["clone", "-q", "--branch", "FETCH_HEAD", source.url, viaClone]);
		const dir = emptyMountedVolume();

		const result = await checkoutBaseRepository({
			dir,
			repoUrl: source.url,
			originUrl: source.url,
			ref: "FETCH_HEAD",
			env: source.env,
		});

		assert.deepEqual(result, { head: tagged, branch: undefined });
		assert.equal(git(viaClone, source.env, ["rev-parse", "HEAD"]), tagged);
		assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "two\n");
	});

	test("a name that is both a branch and a tag is checked out as the branch, as git clone --branch does", async () => {
		const source = makeSourceRepo();
		const branchTip = git(source.bare, source.env, ["rev-parse", "main"]);
		git(source.bare, source.env, ["update-ref", "refs/heads/shared", branchTip]);
		git(source.bare, source.env, ["update-ref", "refs/tags/shared", source.firstCommit]);
		const viaClone = join(source.root, "via-clone");
		git(source.root, source.env, ["clone", "-q", "--branch", "shared", source.url, viaClone]);
		assert.equal(git(viaClone, source.env, ["rev-parse", "HEAD"]), branchTip);

		for (const originUrl of [source.url, undefined]) {
			const dir = emptyMountedVolume();
			const result = await checkoutBaseRepository({
				dir,
				repoUrl: source.url,
				originUrl,
				ref: "shared",
				env: source.env,
			});

			assert.deepEqual(result, { head: branchTip, branch: "shared" }, String(originUrl));
			assert.equal(git(dir, source.env, ["rev-parse", "HEAD"]), branchTip, String(originUrl));
		}
	});

	test("with no origin to record, the default branch is checked out with its files, at its commit", async () => {
		const source = makeSourceRepo();
		const dir = emptyMountedVolume();

		const result = await checkoutBaseRepository({ dir, repoUrl: source.url, originUrl: undefined, env: source.env });

		const mainTip = git(source.bare, source.env, ["rev-parse", "main"]);
		assert.deepEqual(result, { head: mainTip, branch: "main" });
		assert.equal(git(dir, source.env, ["rev-parse", "HEAD"]), mainTip);
		assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "two\n");
		assert.equal(git(dir, source.env, ["status", "--porcelain"]), "");
	});

	test("the remote-tracking branches' history says they were fetched from origin, without the URL", async () => {
		const source = makeSourceRepo();
		const dir = emptyMountedVolume();

		await checkoutBaseRepository({ dir, repoUrl: source.url, originUrl: source.url, env: source.env });

		for (const branch of ["main", "feature"]) {
			assert.equal(
				git(dir, source.env, ["reflog", "show", "--format=%gs", `refs/remotes/origin/${branch}`]),
				"fetch origin: storing head",
				branch,
			);
		}
	});
});

describe("what a base checkout says when a Git step fails", () => {
	test("names the folder when Git can't create the repository there", async () => {
		const source = makeSourceRepo();
		const dir = emptyMountedVolume();
		writeFileSync(join(dir, ".git"), "not a repository\n");

		const error = await refusal(
			checkoutBaseRepository({ dir, repoUrl: source.url, originUrl: source.url, env: source.env }),
		);

		assert.equal(error.code, "io");
		assert.equal(error.retryable, false);
		assert.ok(
			error.message.startsWith(`Failed to create the base repository in "${dir}": fatal: invalid gitfile format`),
			error.message,
		);
	});

	test.skipIf(process.platform === "win32")("says how Git exited when it failed without a word", async () => {
		const source = makeSourceRepo();

		const error = await refusal(
			checkoutBaseRepository({
				dir: emptyMountedVolume(),
				repoUrl: source.url,
				originUrl: source.url,
				env: gitFailingOn(source.env, "ls-remote", ""),
			}),
		);

		assert.equal(error.message, `Failed to fetch base repository "${source.url}": git exited with 128`);
	});

	test.skipIf(process.platform === "win32")(
		"puts what Git printed on one line, each line without its indentation",
		async () => {
			const source = makeSourceRepo();

			const error = await refusal(
				checkoutBaseRepository({
					dir: emptyMountedVolume(),
					repoUrl: source.url,
					originUrl: source.url,
					env: gitFailingOn(source.env, "ls-remote", "error: the server hung up\n    while sending refs  \n\n"),
				}),
			);

			assert.equal(
				error.message,
				`Failed to fetch base repository "${source.url}": error: the server hung up while sending refs`,
			);
		},
	);

	test.skipIf(process.platform === "win32")(
		"names the ref the user asked for, or the default branch, when Git can't list or check out its files",
		async () => {
			const source = makeSourceRepo();
			for (const [failing, heading] of [
				["ls-tree", "Failed to list the files of base ref"],
				["checkout", "Failed to check out base ref"],
			] as const) {
				// A filesystem that ignores letter case makes the checkout list the tree's paths before checking them out.
				const env = gitFailingOn(
					withGitSettings(source.env, { "core.ignorecase": "true" }),
					failing,
					"fatal: disk full\n",
				);
				for (const [ref, named] of [
					["feature", "feature"],
					[undefined, "main"],
				] as const) {
					const error = await refusal(
						checkoutBaseRepository({
							dir: emptyMountedVolume(),
							repoUrl: source.url,
							originUrl: source.url,
							...(ref ? { ref } : {}),
							env,
						}),
					);
					assert.equal(error.code, "io");
					assert.equal(error.message, `${heading} "${named}": fatal: disk full`, `${failing} ${named}`);
				}
			}
		},
	);
});

describe("what a base checkout refuses before Git runs", () => {
	test("an origin URL Git would read as an option, even when the fetch URL is fine", async () => {
		const source = makeSourceRepo();
		for (const originUrl of ["-x", "--upload-pack=touch ran"]) {
			const dir = emptyMountedVolume();

			const error = await refusal(checkoutBaseRepository({ dir, repoUrl: source.url, originUrl, env: source.env }));

			assert.equal(error.code, "invalid-setting");
			assert.equal(error.retryable, false);
			assert.equal(error.message, 'The base repository URL can\'t start with "-"; Git would read it as an option.');
			assert.equal(existsSync(join(dir, ".git")), false, originUrl);
		}
	});
});

describe("a base checkout with Git's case-insensitive setting", () => {
	test("checks out a tree none of whose paths differ only in letter case", async () => {
		const apart = makeBareRepoWithFiles(["README.md", "notes.md"]);
		const dir = emptyMountedVolume();

		await checkoutBaseRepository({
			dir,
			repoUrl: apart.url,
			originUrl: apart.url,
			env: withGitSettings(apart.env, { "core.ignorecase": "true", "core.precomposeunicode": "false" }),
		});

		assert.deepEqual(
			readdirSync(dir)
				.filter((name) => name !== ".git")
				.sort(),
			["README.md", "notes.md"],
		);
	});
});

describe("a base checkout on a filesystem that keeps letter case and normalization apart", () => {
	test.skipIf(process.platform === "win32")("checks out without listing the tree's paths first", async () => {
		const source = makeSourceRepo();
		const dir = emptyMountedVolume();
		const env = gitFailingOn(
			withGitSettings(source.env, { "core.ignorecase": "false", "core.precomposeunicode": "false" }),
			"ls-tree",
			"fatal: listing the tree is not expected here\n",
		);

		const result = await checkoutBaseRepository({ dir, repoUrl: source.url, originUrl: source.url, env });

		assert.equal(result.branch, "main");
		assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "two\n");
	});
});

describe("the folders macOS makes at the root of a volume, in a checkout made there", () => {
	const macFolders = ["/.fseventsd/", "/.Spotlight-V100/", "/.Trashes/", "/.TemporaryItems/"];

	/** Checks `source` out as on macOS, into a repository Git starts from `template`'s files; returns the folder. */
	async function checkoutOnMacos(source: SourceRepo, template?: string): Promise<string> {
		const dir = emptyMountedVolume();
		const env = template ? withGitSettings(source.env, { "init.templateDir": template }) : source.env;
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
		try {
			await checkoutBaseRepository({ dir, repoUrl: source.url, originUrl: source.url, env });
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
		return dir;
	}

	function templateWithExclude(exclude: string | undefined): string {
		const template = makeTempDir("atomic-git-template-");
		if (exclude !== undefined) {
			mkdirSync(join(template, "info"));
			writeFileSync(join(template, "info", "exclude"), exclude);
		}
		return template;
	}

	const excludeOf = (dir: string): string => readFileSync(join(dir, ".git", "info", "exclude"), "utf8");

	test("never show as untracked: they are added after the lines Git's own exclude file starts with", async () => {
		const source = makeSourceRepo();
		const fresh = makeTempDir("atomic-git-fresh-");
		git(fresh, source.env, ["init", "-q"]);
		const gitsOwn = readFileSync(join(fresh, ".git", "info", "exclude"), "utf8");

		const dir = await checkoutOnMacos(source);
		for (const folder of macFolders) {
			mkdirSync(join(dir, folder), { recursive: true });
			writeFileSync(join(dir, folder, "0000000000416c77"), "x");
		}

		assert.equal(excludeOf(dir), `${gitsOwn}${macFolders.join("\n")}\n`);
		assert.equal(git(dir, source.env, ["status", "--porcelain", "--untracked-files=all"]), "");
	});

	test("are the whole exclude file when Git starts the repository without one", async () => {
		const dir = await checkoutOnMacos(makeSourceRepo(), templateWithExclude(undefined));

		assert.equal(excludeOf(dir), `${macFolders.join("\n")}\n`);
	});

	test("are added once, on a line of their own, after an exclude file that already lists one and ends mid-line", async () => {
		const dir = await checkoutOnMacos(makeSourceRepo(), templateWithExclude("build/\n/.Trashes/"));

		assert.equal(excludeOf(dir), "build/\n/.Trashes/\n/.fseventsd/\n/.Spotlight-V100/\n/.TemporaryItems/\n");
	});

	test("leave an exclude file that lists them all as it is", async () => {
		const listed = `# mine\n${macFolders.join("\r\n")}\r\n`;

		const dir = await checkoutOnMacos(makeSourceRepo(), templateWithExclude(listed));

		assert.equal(excludeOf(dir), listed);
	});
});

describe("which repository paths would be one name on a filesystem", () => {
	const caseInsensitive = { ignoreCase: true, ignoreNormalization: false };

	test("two files in one folder that differ only in letter case", () => {
		assert.deepEqual(findPathCollisions(["src/README.md", "src/readme.md", "src/a.ts"], caseInsensitive), [
			["src/README.md", "src/readme.md"],
		]);
	});

	test("never letters NTFS keeps apart even where it ignores case: the Kelvin sign and k, ß and ss", () => {
		assert.deepEqual(findPathCollisions(["\u212a.txt", "k.txt"], caseInsensitive), []);
		assert.deepEqual(findPathCollisions(["straße.txt", "strasse.txt", "STRASSE.txt"], caseInsensitive), [
			["STRASSE.txt", "strasse.txt"],
		]);
	});

	test("come out in path order, whatever order the paths are listed in", () => {
		assert.deepEqual(
			findPathCollisions(["c.txt", "C.txt", "a.txt", "A.txt", "d.txt", "D.txt", "b.txt", "B.txt"], caseInsensitive),
			[
				["A.txt", "a.txt"],
				["B.txt", "b.txt"],
				["C.txt", "c.txt"],
				["D.txt", "d.txt"],
			],
		);
	});
});
