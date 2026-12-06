import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { prepareSnapshotBase, type SnapshotMountController } from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import { sanitizeBaseRepoUrl } from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	checkoutBaseRepository,
	findPathCollisions,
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

function filesUnderGitDirContaining(repo: string, needles: readonly string[]): string[] {
	const found: string[] = [];
	const walk = (folder: string): void => {
		for (const name of readdirSync(folder)) {
			const path = join(folder, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (needles.some((needle) => readFileSync(path).includes(needle))) found.push(path);
		}
	};
	walk(join(repo, ".git"));
	return found;
}

function emptyMountedVolume(): string {
	const root = makeTempDir("atomic-checkout-dst-");
	const dir = join(root, "mnt");
	mkdirSync(dir);
	return dir;
}

describe("prepared base repository checkout", () => {
	for (const ref of [undefined, "feature", "v1", "light"]) {
		test(`checks out the same HEAD, branches, tags and upstream as git clone (${ref ?? "default branch"})`, async () => {
			const source = makeSourceRepo();
			const viaClone = join(source.root, "via-clone");
			git(source.root, source.env, ["clone", "-q", ...(ref ? ["--branch", ref] : []), source.url, viaClone]);
			const dir = emptyMountedVolume();

			const result = await checkoutBaseRepository({
				dir,
				repoUrl: source.url,
				originUrl: source.url,
				...(ref ? { ref } : {}),
				env: source.env,
			});

			const expected = repoState(viaClone, source.env);
			assert.deepEqual(repoState(dir, source.env), expected);
			assert.equal(result.head, expected.head);
			assert.equal(git(dir, source.env, ["config", "--get", "remote.origin.url"]), source.url);
		});
	}

	test("starts no Git process that outlives the checkout, even when the user's Git config turns a file system monitor on", async () => {
		// The image is detached right after the checkout; a background Git process working in it keeps it busy, and
		// on Windows the detach then fails. `git fetch` starts a detached `git maintenance run --auto` by default.
		const source = makeSourceRepo();
		const dir = emptyMountedVolume();
		const trace = join(source.root, "git-trace.log");
		writeFileSync(join(source.root, "gitconfig"), "[core]\n\tfsmonitor = true\n", { flag: "a" });

		await checkoutBaseRepository({
			dir,
			repoUrl: source.url,
			originUrl: source.url,
			env: { ...source.env, GIT_TRACE: trace },
		});

		const started = readFileSync(trace, "utf8")
			.split("\n")
			.filter((line) => /trace: (?:run_command|start_command):/u.test(line));
		assert.ok(started.length > 0, "the trace records the commands Git started");
		assert.deepEqual(
			started.filter((line) => /\bmaintenance run\b|\bgc --auto\b|fsmonitor--daemon/u.test(line)),
			[],
		);
		assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "two\n");
	});

	test("checks out a commit that is not a branch or tag name, detached, with the clone's remote refs", async () => {
		const source = makeSourceRepo();
		const dir = emptyMountedVolume();

		const result = await checkoutBaseRepository({
			dir,
			repoUrl: source.url,
			originUrl: source.url,
			ref: source.firstCommit,
			env: source.env,
		});

		assert.equal(result.head, source.firstCommit);
		const state = repoState(dir, source.env);
		assert.equal(state.head, source.firstCommit);
		assert.equal(state.branch, "<exit 1>");
		assert.equal(state.status, "");
		assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "one\n");
		const viaClone = join(source.root, "via-clone");
		git(source.root, source.env, ["clone", "-q", source.url, viaClone]);
		const remoteRefs = (state: Record<string, string>) =>
			state.refs!.split("\n").filter((line) => !line.startsWith("refs/heads/"));
		assert.deepEqual(remoteRefs(state), remoteRefs(repoState(viaClone, source.env)));
	});

	test("checks out into a folder that already holds files the operating system made at the volume root", async () => {
		const source = makeSourceRepo();
		const dir = emptyMountedVolume();
		mkdirSync(join(dir, ".fseventsd"));
		writeFileSync(join(dir, ".fseventsd", "no_log"), "");
		mkdirSync(join(dir, "System Volume Information"));
		writeFileSync(join(dir, "System Volume Information", "IndexerVolumeGuid"), "x");

		const result = await checkoutBaseRepository({ dir, repoUrl: source.url, originUrl: source.url, env: source.env });

		assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "two\n");
		assert.equal(result.head, git(source.bare, source.env, ["rev-parse", "main"]));
	});

	test.skipIf(volumeRootGitExcludes().length === 0)(
		"files the operating system makes at the volume root never show as untracked",
		async () => {
			const source = makeSourceRepo();
			const dir = emptyMountedVolume();

			await checkoutBaseRepository({ dir, repoUrl: source.url, originUrl: source.url, env: source.env });
			for (const entry of volumeRootGitExcludes()) {
				const folder = join(dir, entry.replace(/^\/|\/$/gu, ""));
				mkdirSync(folder, { recursive: true });
				writeFileSync(join(folder, "0000000000416c77"), "x");
			}

			assert.equal(git(dir, source.env, ["status", "--porcelain", "--untracked-files=all"]), "");
			assert.equal(git(dir, source.env, ["ls-files", "--others", "--exclude-standard"]), "");
		},
	);

	test("the checked-out repository keeps working when the image is mounted at another folder", async () => {
		const source = makeSourceRepo();
		const dir = emptyMountedVolume();
		// Git for Windows records the mount folder as core.worktree when it initialises a volume root; a template
		// config makes `git init` do the same on any host.
		const template = join(source.root, "template");
		mkdirSync(template);
		writeFileSync(join(template, "config"), `[core]\n\tworktree = ${dir.replace(/\\/gu, "/")}\n`);

		await checkoutBaseRepository({
			dir,
			repoUrl: source.url,
			originUrl: source.url,
			env: {
				...source.env,
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "init.templateDir",
				GIT_CONFIG_VALUE_0: template,
			},
		});
		const remounted = join(dirname(dir), "remounted");
		renameSync(dir, remounted);

		assert.deepEqual(filesUnderGitDirContaining(remounted, [dir, dir.replace(/\\/gu, "/")]), []);
		assert.equal(git(remounted, source.env, ["status", "--porcelain"]), "");
		assert.equal(realpathSync(git(remounted, source.env, ["rev-parse", "--show-toplevel"])), realpathSync(remounted));
	});

	test("keeps credentials in the fetch URL out of the repository", async () => {
		const source = makeSourceRepo();
		const dir = emptyMountedVolume();
		const secretUrl = "https://user:s3cret-token@example.invalid/team/repo.git?sig=s3cret-sig";
		const originUrl = "https://example.invalid/team/repo.git";
		const env = {
			...source.env,
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: `url.${source.url}.insteadOf`,
			GIT_CONFIG_VALUE_0: secretUrl,
		};

		await checkoutBaseRepository({ dir, repoUrl: secretUrl, originUrl, env });

		assert.equal(git(dir, source.env, ["config", "--get", "remote.origin.url"]), originUrl);
		assert.deepEqual(filesUnderGitDirContaining(dir, ["s3cret"]), []);
	});

	test("refuses a repository URL that would be read as a git option", async () => {
		const source = makeSourceRepo();
		const dir = emptyMountedVolume();
		const marker = join(source.root, "ran");

		await assert.rejects(
			checkoutBaseRepository({
				dir,
				repoUrl: `--upload-pack=touch ${marker}`,
				originUrl: undefined,
				env: source.env,
			}),
			(error: unknown) => error instanceof SnapshotError && error.code === "invalid-setting",
		);
		assert.equal(existsSync(marker), false);
		assert.equal(existsSync(join(dir, ".git")), false);
	});

	test("refuses a ref that would be read as a git option", async () => {
		const source = makeSourceRepo();
		const dir = emptyMountedVolume();

		await assert.rejects(
			checkoutBaseRepository({
				dir,
				repoUrl: source.url,
				originUrl: source.url,
				ref: "--upload-pack=x",
				env: source.env,
			}),
			(error: unknown) => error instanceof SnapshotError && error.code === "invalid-setting",
		);
		assert.equal(existsSync(join(dir, ".git")), false);
	});

	test("refuses before checkout and names both paths when README.md and readme.md would be one file here", async () => {
		const repo = makeBareRepoWithFiles(["README.md", "readme.md", "src/a.ts"]);
		const dir = emptyMountedVolume();
		const probe = emptyMountedVolume();
		git(probe, repo.env, ["init", "-q"]);
		const caseInsensitiveHere =
			spawnSync("git", ["config", "--bool", "core.ignorecase"], {
				cwd: probe,
				env: repo.env,
				encoding: "utf8",
			}).stdout.trim() === "true";

		const run = checkoutBaseRepository({ dir, repoUrl: repo.url, originUrl: repo.url, env: repo.env });

		if (caseInsensitiveHere) {
			await assert.rejects(run, (error: unknown) => {
				assert.ok(error instanceof SnapshotError);
				assert.equal(error.code, "path-collision");
				assert.equal(error.retryable, false);
				assert.match(error.message, /"README\.md" and "readme\.md"/u);
				assert.match(error.message, /letter case/u);
				return true;
			});
			assert.deepEqual(
				readdirSync(dir).filter((name) => name !== ".git"),
				[],
			);
		} else {
			await run;
			assert.deepEqual(
				readdirSync(dir)
					.filter((name) => name !== ".git")
					.sort(),
				["README.md", "readme.md", "src"],
			);
			assert.equal(git(dir, repo.env, ["status", "--porcelain"]), "");
		}
	});
});

describe("what a base checkout says when it can't fetch", () => {
	/** The message a checkout of `repoUrl`, shown as `originUrl`, is refused with. */
	async function fetchRefusal(
		repoUrl: string,
		originUrl: string | undefined,
		env = gitEnv(makeTempDir("atomic-fetch-")),
	) {
		try {
			await checkoutBaseRepository({ dir: emptyMountedVolume(), repoUrl, originUrl, env });
		} catch (error) {
			assert.ok(error instanceof SnapshotError, String(error));
			assert.equal(error.code, "io");
			return error.message;
		}
		assert.fail("expected the fetch to fail");
	}
	// Nothing listens on port 9 here, so Git fails at once with the URL in its message.
	const unreachable = "https://127.0.0.1:9/team/repo.git";
	const omitted = "git exited with 128; what Git printed isn't shown because the repository URL carries credentials";

	test("from a URL that carries credentials shows none of what Git printed, and the URL without them", async () => {
		for (const credentials of [
			"https://user:s3cret-password@127.0.0.1:9/team/repo.git",
			`${unreachable}?sig=s3cret-sig`,
			`${unreachable}?sig=s3cret%2Fsig%3D%3D&sv=2025`,
			`${unreachable}?code=s3cret-code&ref=main`,
			`${unreachable}#s3cret-fragment`,
		]) {
			assert.equal(
				await fetchRefusal(credentials, `${unreachable}?code=s3cret-code&ref=main`),
				`Failed to fetch base repository "${unreachable}": ${omitted}`,
				credentials,
			);
			assert.equal(
				await fetchRefusal(credentials, undefined),
				`Failed to fetch base repository (URL not shown): ${omitted}`,
				credentials,
			);
		}
	});

	test("preparing a base from that repository through the SDK reports the same refusal, without the token", async () => {
		const root = makeTempDir("atomic-fetch-sdk-");
		const storeDir = join(root, "store");
		mkdirSync(storeDir);
		const controller: SnapshotMountController = {
			async createImage({ imagePath, sizeBytes }) {
				writeFileSync(imagePath, "");
				truncateSync(imagePath, sizeBytes);
			},
			async mount({ mountPoint }) {
				mkdirSync(mountPoint, { recursive: true });
			},
			async unmount() {},
		};
		await assert.rejects(
			prepareSnapshotBase({
				repoUrl: `https://user:s3cret-password@127.0.0.1:9/team/repo.git?sig=s3cret-sig&code=s3cret-code`,
				imageSizeBytes: 4 * 1024 * 1024,
				snapshots: {
					on: true,
					storage: pathToFileURL(storeDir).href,
					baseCacheDir: join(root, "bases"),
					imageDir: join(root, "images"),
					mountController: controller,
				},
				env: gitEnv(root),
			}),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.equal((error as { code?: string }).code, "io");
				assert.equal(error.message, `Failed to fetch base repository "${unreachable}": ${omitted}`);
				assert.doesNotMatch(JSON.stringify(error), /s3cret/u);
				return true;
			},
		);
	});

	/** A Git that fails `ls-remote` with `stderr`, and does everything else without a word. */
	function fakeGitFailingWith(stderr: string): NodeJS.ProcessEnv {
		const root = makeTempDir("atomic-fake-git-");
		const bin = join(root, "bin");
		mkdirSync(bin);
		writeFileSync(join(root, "stderr.txt"), stderr);
		writeFileSync(
			join(bin, "git"),
			`#!/bin/sh\nfor arg; do if [ "$arg" = ls-remote ]; then cat '${join(root, "stderr.txt")}' >&2; exit 128; fi; done\nexit 0\n`,
			{ mode: 0o755 },
		);
		return { ...gitEnv(root), PATH: `${bin}:${process.env.PATH ?? ""}` };
	}

	test.skipIf(process.platform === "win32")(
		"from a URL that carries credentials leaves out even a server's text that names no URL",
		async () => {
			const env = fakeGitFailingWith(
				"fatal: protocol error: bad line length character: s3cr\nremote: token s3cret-remote is not valid\n",
			);
			assert.equal(
				await fetchRefusal(`${unreachable}?sig=s3cret-sig`, unreachable, env),
				`Failed to fetch base repository "${unreachable}": ${omitted}`,
			);
		},
	);

	test.skipIf(process.platform === "win32")(
		"from a URL without credentials shows Git's message, with the repository's URL as recorded",
		async () => {
			const env = fakeGitFailingWith(
				`remote: repository moved\nfatal: unable to access '${unreachable}/': The requested URL returned error: 301\n`,
			);
			assert.equal(
				await fetchRefusal(unreachable, unreachable, env),
				`Failed to fetch base repository "${unreachable}": remote: repository moved fatal: unable to access '${unreachable}': The requested URL returned error: 301`,
			);
		},
	);

	test("treats a remote helper's transport::address spelling, and a query on user@host:path, as carrying credentials", async () => {
		for (const [repoUrl, heading] of [
			["https::https://user:s3cret-password@127.0.0.1:9/team/repo.git?sig=s3cret-sig", "(URL not shown)"],
			["https::https://127.0.0.1:9/team/repo.git?sig=s3cret-sig", "(URL not shown)"],
			["git@127.0.0.1:team/repo.git?token=s3cret-token", '"git@127.0.0.1:team/repo.git"'],
		] as const) {
			// The URL recorded as origin is the one the base records: what sanitizeBaseRepoUrl keeps of it.
			const shown = await fetchRefusal(repoUrl, sanitizeBaseRepoUrl(repoUrl), {
				...gitEnv(makeTempDir("atomic-fetch-helper-")),
				GIT_SSH_COMMAND: "false",
			});
			assert.match(
				shown,
				new RegExp(
					`^Failed to fetch base repository ${heading.replace(/[()]/gu, "\\$&")}: git exited with \\d+; what Git printed isn't shown because the repository URL carries credentials$`,
					"u",
				),
				repoUrl,
			);
			assert.doesNotMatch(shown, /s3cret/u, repoUrl);
		}
	});

	test("refuses a URL or ref with a control character without quoting it, before running Git", async () => {
		for (const [repoUrl, ref, message] of [
			[
				"https://user:s3cret-password@127.0.0.1:9/team/repo.git?sig=s3cret\u0000x",
				undefined,
				"The base repository URL holds a control character, such as a line break, which Git can't take.",
			],
			[
				"https://user:s3cret-password@127.0.0.1:9/team/repo.git\nx",
				undefined,
				"The base repository URL holds a control character, such as a line break, which Git can't take.",
			],
			[
				unreachable,
				"main\u0000s3cret",
				"The base ref holds a control character, such as a line break, which Git can't take.",
			],
		] as const) {
			const dir = emptyMountedVolume();
			try {
				await checkoutBaseRepository({ dir, repoUrl, originUrl: undefined, ...(ref ? { ref } : {}) });
				assert.fail("expected a refusal");
			} catch (error) {
				assert.ok(error instanceof SnapshotError, String(error));
				assert.equal(error.code, "invalid-setting");
				assert.equal(error.message, message);
				assert.equal(error.cause, undefined);
				assert.doesNotMatch(JSON.stringify(error), /s3cret/u);
			}
			assert.equal(existsSync(join(dir, ".git")), false, "Git never ran");
		}
	});

	test("from a URL that carries credentials, says Git isn't installed without the command that holds them", async () => {
		const root = makeTempDir("atomic-fetch-no-git-");
		const env = { ...gitEnv(root), PATH: join(root, "no-such-bin") };
		try {
			await checkoutBaseRepository({
				dir: emptyMountedVolume(),
				repoUrl: `${unreachable}?sig=s3cret-sig`,
				originUrl: unreachable,
				env,
			});
			assert.fail("expected a refusal");
		} catch (error) {
			assert.ok(error instanceof SnapshotError, String(error));
			assert.equal(error.code, "missing-tool");
			assert.match(error.message, /\bgit\b/u);
			assert.equal(error.cause, undefined);
			assert.doesNotMatch(JSON.stringify(error), /s3cret/u);
		}
	});

	test("keeps the first three lines Git printed that hold anything, so its advice is not cut off", async () => {
		const missing = join(makeTempDir("atomic-fetch-missing-"), "missing.git");
		const shown = await fetchRefusal(missing, missing);
		assert.equal(
			shown,
			`Failed to fetch base repository "${missing}": fatal: '${missing}' does not appear to be a git repository fatal: Could not read from remote repository. Please make sure you have the correct access rights`,
		);
	});
});

describe("snapshots base create --repo", () => {
	test("checks the repository out even when the freshly mounted volume already holds files", async () => {
		const source = makeSourceRepo();
		const root = makeTempDir("atomic-base-create-");
		const storeDir = join(root, "store");
		mkdirSync(storeDir);
		const seenAtSetup: string[] = [];
		const controller: SnapshotMountController = {
			async createImage({ imagePath, sizeBytes }) {
				writeFileSync(imagePath, "");
				truncateSync(imagePath, sizeBytes);
			},
			async mount({ mountPoint }) {
				mkdirSync(join(mountPoint, ".fseventsd"), { recursive: true });
				writeFileSync(join(mountPoint, ".fseventsd", "no_log"), "");
			},
			async unmount() {},
		};

		const prepared = await prepareSnapshotBase({
			repoUrl: source.url,
			ref: "feature",
			imageSizeBytes: 4 * 1024 * 1024,
			setup: (mountPoint) => {
				seenAtSetup.push(...readdirSync(mountPoint).sort());
			},
			snapshots: {
				on: true,
				storage: pathToFileURL(storeDir).href,
				baseCacheDir: join(root, "bases"),
				imageDir: join(root, "images"),
				mountController: controller,
			},
			env: source.env,
		});

		assert.deepEqual(seenAtSetup, [".fseventsd", ".git", "README.md", "feature.txt", "src"]);
		assert.equal(prepared.base.commit, git(source.bare, source.env, ["rev-parse", "feature"]));
	});
});

describe("path collisions on the image's filesystem", () => {
	const caseInsensitive = { ignoreCase: true, ignoreNormalization: false };
	const normalizationInsensitive = { ignoreCase: false, ignoreNormalization: true };

	test("names that differ only in letter case collide where case is ignored", () => {
		assert.deepEqual(findPathCollisions(["README.md", "Readme.md", "readme.md", "src/x.ts"], caseInsensitive), [
			["README.md", "Readme.md", "readme.md"],
		]);
	});

	test("a folder that differs only in case is reported once, not for every file under it", () => {
		assert.deepEqual(findPathCollisions(["Docs/a.txt", "docs/a.txt", "docs/b.txt"], caseInsensitive), [
			["Docs", "docs"],
		]);
	});

	test("names that differ only in Unicode normalization collide where normalization is ignored", () => {
		const composed = "caf\u00e9.txt";
		const decomposed = "cafe\u0301.txt";
		assert.deepEqual(findPathCollisions([composed, decomposed], normalizationInsensitive), [
			[composed, decomposed].sort(),
		]);
		assert.deepEqual(findPathCollisions([composed, decomposed], caseInsensitive), []);
	});

	test("nothing collides on a filesystem that keeps case and normalization, or across different folders", () => {
		assert.deepEqual(
			findPathCollisions(["README.md", "readme.md"], { ignoreCase: false, ignoreNormalization: false }),
			[],
		);
		assert.deepEqual(findPathCollisions(["a/README.md", "b/readme.md"], caseInsensitive), []);
	});
});
