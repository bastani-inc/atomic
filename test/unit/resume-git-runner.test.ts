import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	gitText,
	NON_INTERACTIVE_SSH_CONNECT_TIMEOUT_SECONDS,
	nulFields,
	runGit,
	setWorktreeSnapshotGit,
} from "../../packages/coding-agent/src/core/resume/git.js";
import {
	GitUnavailableError,
	WorkspaceGitError,
	WorkspaceSnapshotError,
} from "../../packages/coding-agent/src/core/workspace/errors.js";

const tempDirs: string[] = [];
const restores: (() => void)[] = [];

afterEach(() => {
	while (restores.length > 0) restores.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-resume-git-"));
	tempDirs.push(dir);
	return dir;
}

/**
 * A stand-in Git: a shell script that runs `body` with the arguments it got, and answers `config --get
 * core.sshCommand` as `sshCommand` says. Snapshot Git commands run it in place of the real Git.
 */
function useFakeGit(body: string, sshCommand: string | undefined = undefined): string {
	const dir = tempDir();
	const path = join(dir, "git");
	writeFileSync(
		path,
		`#!/bin/sh
for last; do :; done
if [ "$last" = core.sshCommand ]; then
	${sshCommand === undefined ? "exit 1" : `printf '%s\\n' '${sshCommand}'; exit 0`}
fi
${body}
`,
	);
	chmodSync(path, 0o755);
	const previous = setWorktreeSnapshotGit(async () => ({ path, env: {} }));
	restores.push(() => setWorktreeSnapshotGit(previous));
	return path;
}

async function rejection(run: Promise<unknown>): Promise<unknown> {
	try {
		await run;
	} catch (error) {
		return error;
	}
	assert.fail("expected the Git command to fail");
}

describe.skipIf(process.platform === "win32")("snapshot Git commands", () => {
	test("run Git with settings that keep hooks, daemons, maintenance and signing out, and with neutral line endings when asked", async () => {
		useFakeGit('printf "%s\\n" "$@"');
		const cwd = tempDir();
		const plain = (await gitText(["status"], { cwd })).split("\n");
		assert.deepEqual(plain, [
			"-c",
			"core.longpaths=true",
			"-c",
			"core.hooksPath=/dev/null",
			"-c",
			"core.fsmonitor=false",
			"-c",
			"gc.auto=0",
			"-c",
			"maintenance.auto=false",
			"-c",
			"commit.gpgSign=false",
			"status",
		]);
		const neutral = (await gitText(["status"], { cwd, neutral: true })).split("\n");
		assert.deepEqual(neutral.slice(12), [
			"-c",
			"core.autocrlf=false",
			"-c",
			"core.eol=lf",
			"-c",
			"core.safecrlf=false",
			"status",
		]);
	});

	test("run with no terminal prompt, no optional locks and no credential manager prompt, plus the command's own variables", async () => {
		useFakeGit('printf "%s|%s|%s|%s" "$GIT_TERMINAL_PROMPT" "$GIT_OPTIONAL_LOCKS" "$GCM_INTERACTIVE" "$EXTRA"');
		assert.equal(await gitText(["status"], { cwd: tempDir(), env: { EXTRA: "mine" } }), "0|0|never|mine");
	});

	test("that talk to a remote use ssh in batch mode with a bounded connect time, unless the user chose an ssh command", async () => {
		useFakeGit('printf "%s" "$GIT_SSH_COMMAND"');
		const cwd = tempDir();
		assert.equal(
			await gitText(["fetch"], { cwd, nonInteractive: true }),
			`ssh -o BatchMode=yes -o ConnectTimeout=${NON_INTERACTIVE_SSH_CONNECT_TIMEOUT_SECONDS}`,
		);
		assert.equal(NON_INTERACTIVE_SSH_CONNECT_TIMEOUT_SECONDS, 15);
		assert.equal(await gitText(["fetch"], { cwd }), "", "a local command gets no ssh setting");
		assert.equal(
			await gitText(["fetch"], { cwd, nonInteractive: true, env: { GIT_SSH_COMMAND: "my-ssh" } }),
			"my-ssh",
		);
		assert.equal(await gitText(["fetch"], { cwd, nonInteractive: true, env: { GIT_SSH: "my-ssh-program" } }), "");

		useFakeGit('printf "%s" "$GIT_SSH_COMMAND"', "ssh -i key");
		assert.equal(await gitText(["fetch"], { cwd, nonInteractive: true }), "", "the user's core.sshCommand is kept");
	});

	test("that fail name the Git operation, the folder and the first line Git printed, without credentials", async () => {
		useFakeGit(
			"printf 'fatal: could not read from https://user:s3cret@example.invalid/repo.git\\nsecond line\\n' >&2; exit 128",
		);
		const cwd = tempDir();
		const error = await rejection(runGit(["-c", "a.b=c", "--no-pager", "fetch", "origin"], { cwd }));
		assert.ok(error instanceof WorkspaceGitError, String(error));
		assert.equal(error.operation, "fetch");
		assert.equal(error.cwd, cwd);
		assert.equal(error.exitCode, 128);
		assert.doesNotMatch(error.detail, /s3cret|second line/u);
		assert.match(error.detail, /^fatal: could not read from https:\/\/.*example\.invalid\/repo\.git$/u);
		assert.ok(error.message.startsWith(`Git fetch failed in ${cwd}: fatal: could not read from `), error.message);

		const onlyOptions = await rejection(runGit(["-c", "a.b=c", "--version"], { cwd }));
		assert.ok(onlyOptions instanceof WorkspaceGitError);
		assert.equal(onlyOptions.operation, "");
	});

	test("keep at most 300 characters of what Git printed", async () => {
		useFakeGit(`printf '%s\\n' '${"x".repeat(400)}' >&2; exit 2`);
		const error = await rejection(runGit(["status"], { cwd: tempDir() }));
		assert.ok(error instanceof WorkspaceGitError);
		assert.equal(error.detail, "x".repeat(300));
	});

	test("return exit codes the caller expects as results", async () => {
		useFakeGit("printf out; printf err >&2; exit 1");
		const result = await runGit(["cat-file", "-e", "abc"], { cwd: tempDir(), allowExitCodes: [1] });
		assert.deepEqual([result.stdout.toString("utf8"), result.stderr, result.exitCode], ["out", "err", 1]);
		const other = await rejection(runGit(["cat-file", "-e", "abc"], { cwd: tempDir(), allowExitCodes: [2] }));
		assert.ok(other instanceof WorkspaceGitError);
		assert.equal(other.exitCode, 1);
	});

	test("pass their input to Git", async () => {
		useFakeGit("cat");
		assert.equal(await gitText(["hash-object", "--stdin"], { cwd: tempDir(), input: "from stdin\n" }), "from stdin");
	});

	test("tell a missing Git, a missing folder and an unreadable folder apart", async () => {
		const missingGit = join(tempDir(), "no-such-git");
		const previous = setWorktreeSnapshotGit(async () => ({ path: missingGit, env: {} }));
		restores.push(() => setWorktreeSnapshotGit(previous));
		const noGit = await rejection(runGit(["status"], { cwd: tempDir() }));
		assert.ok(noGit instanceof GitUnavailableError, String(noGit));
		assert.equal(noGit.code, "not-installed");

		useFakeGit("exit 0");
		const gone = join(tempDir(), "gone");
		const noFolder = await rejection(runGit(["status"], { cwd: gone }));
		assert.ok(noFolder instanceof WorkspaceGitError, String(noFolder));
		assert.deepEqual(
			[noFolder.operation, noFolder.cwd, noFolder.exitCode, noFolder.detail],
			["status", gone, null, "the working directory does not exist"],
		);

		if (process.getuid?.() !== 0) {
			const locked = join(tempDir(), "locked");
			mkdirSync(locked);
			chmodSync(locked, 0o000);
			restores.push(() => chmodSync(locked, 0o700));
			const unreadable = await rejection(runGit(["status"], { cwd: locked }));
			assert.ok(unreadable instanceof WorkspaceSnapshotError, String(unreadable));
			assert.equal(unreadable.code, "unreadable-path");
		}
	});

	test("stop at once when cancelled, before or while Git runs", async () => {
		useFakeGit("exec sleep 30");
		const before = new AbortController();
		before.abort(new Error("cancelled first"));
		assert.equal(
			((await rejection(runGit(["status"], { cwd: tempDir(), signal: before.signal }))) as Error).message,
			"cancelled first",
		);

		const during = new AbortController();
		const started = Date.now();
		const running = runGit(["status"], { cwd: tempDir(), signal: during.signal });
		setTimeout(() => during.abort(new Error("cancelled while running")), 100);
		assert.equal(((await rejection(running)) as Error).message, "cancelled while running");
		assert.ok(Date.now() - started < 10_000, "the command was ended, not waited for");
	});
});

describe("NUL-separated Git output", () => {
	test("splits into its fields, with or without a final NUL", () => {
		assert.deepEqual(nulFields("a\0b c\0"), ["a", "b c"]);
		assert.deepEqual(nulFields("a\0b"), ["a", "b"]);
		assert.deepEqual(nulFields(Buffer.from("x\0\0y\0")), ["x", "", "y"]);
		assert.deepEqual(nulFields(""), []);
	});
});
