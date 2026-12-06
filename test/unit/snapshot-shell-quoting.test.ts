import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "vitest";
import {
	changeFolderCommand,
	commandInFolder,
	quoteShellWord,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

describe("the commands snapshot messages print", () => {
	test("on Windows they are PowerShell commands that take every path literally", () => {
		assert.equal(quoteShellWord("D:\\work\\repo", "win32"), "D:\\work\\repo");
		assert.equal(quoteShellWord("D:\\work\\my repo", "win32"), "'D:\\work\\my repo'");
		assert.equal(quoteShellWord("D:\\$env:x\\it's", "win32"), "'D:\\$env:x\\it''s'");
		assert.equal(quoteShellWord("--grace", "win32"), "--grace");
		assert.equal(quoteShellWord("--%", "win32"), "'--%'");
		// PowerShell reads the typographic single quotes as quote marks too.
		assert.equal(
			quoteShellWord("D:\\it\u2019s \u2018x\u2019", "win32"),
			"'D:\\it\u2019\u2019s \u2018\u2018x\u2019\u2019'",
		);
		assert.equal(changeFolderCommand("E:\\my [work]", "win32"), "Set-Location -LiteralPath 'E:\\my [work]'");
		assert.equal(
			commandInFolder("D:\\work", "atomic snapshots save --worktree 'D:\\work\\my repo'", "win32"),
			"Set-Location -LiteralPath D:\\work -ErrorAction Stop; atomic snapshots save --worktree 'D:\\work\\my repo'",
		);
	});

	test("elsewhere they are POSIX shell commands", () => {
		assert.equal(quoteShellWord("/home/me/repo", "linux"), "/home/me/repo");
		assert.equal(quoteShellWord("/home/me/my repo", "darwin"), "'/home/me/my repo'");
		assert.equal(quoteShellWord("/home/me/$HOME\\x", "linux"), "'/home/me/$HOME\\x'");
		// Interactive Bash expands `!` inside double quotes, never inside single quotes.
		assert.equal(quoteShellWord("/home/me/hi!there", "linux"), "'/home/me/hi!there'");
		assert.equal(quoteShellWord("/home/me/it's", "darwin"), "'/home/me/it'\\''s'");
		assert.equal(changeFolderCommand("/home/me/my repo", "linux"), "cd '/home/me/my repo'");
		assert.equal(
			commandInFolder("/home/me", "atomic snapshots save --worktree /home/me/repo", "linux"),
			"cd /home/me && atomic snapshots save --worktree /home/me/repo",
		);
	});

	// The folder name has every character that a shell could otherwise read as something other than itself.
	const awkwardName = "a $HOME [x] it's `y` \u2018z\u2019 !x";

	test.skipIf(process.platform !== "win32")(
		"Windows PowerShell 5.1 runs the command only in the exact folder the printed command names",
		() => {
			const root = mkdtempSync(join(tmpdir(), "snap-quote-"));
			try {
				const folder = join(root, awkwardName);
				mkdirSync(folder);
				const powershell = (command: string) =>
					spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
						encoding: "utf8",
						cwd: "C:\\",
					});
				const run = powershell(commandInFolder(folder, "(Get-Location).ProviderPath"));
				assert.equal(run.status, 0, run.stderr);
				assert.equal(run.stdout.trim(), realpathSync.native(folder));
				// When the folder can't be entered, the command after it doesn't run.
				assert.doesNotMatch(powershell(commandInFolder(join(root, "gone"), "Write-Output RAN")).stdout, /RAN/u);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"a POSIX shell runs the command only in the exact folder the printed command names",
		() => {
			const root = mkdtempSync(join(tmpdir(), "snap-quote-"));
			try {
				const folder = join(root, awkwardName);
				mkdirSync(folder);
				const sh = (command: string) => spawnSync("/bin/sh", ["-c", command], { encoding: "utf8", cwd: "/" });
				const run = sh(commandInFolder(folder, "pwd -P"));
				assert.equal(run.status, 0, run.stderr);
				assert.equal(run.stdout.trim(), realpathSync(folder));
				assert.doesNotMatch(sh(commandInFolder(join(root, "gone"), "echo RAN")).stdout, /RAN/u);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	test.skipIf(process.platform === "win32" || spawnSync("bash", ["-c", "true"]).status !== 0)(
		"interactive Bash, which expands ! in history, runs the command in the exact folder the printed command names",
		() => {
			const root = mkdtempSync(join(tmpdir(), "snap-quote-"));
			try {
				const folder = join(root, awkwardName);
				mkdirSync(folder);
				// An interactive shell reads the line as a person's pasted command, with history expansion on.
				const run = spawnSync("bash", ["--norc", "--noprofile", "-i"], {
					input: `set -H\n${commandInFolder(folder, "pwd -P")}\n`,
					encoding: "utf8",
					cwd: "/",
				});
				assert.equal(run.stdout.trim(), realpathSync(folder), run.stderr);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
});
