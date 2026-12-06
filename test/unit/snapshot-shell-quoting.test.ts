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
		assert.equal(quoteShellWord("-x", "win32"), "'-x'");
		assert.equal(changeFolderCommand("E:\\my [work]", "win32"), "Set-Location -LiteralPath 'E:\\my [work]'");
		assert.equal(
			commandInFolder("D:\\work", "atomic snapshots save --worktree 'D:\\work\\my repo'", "win32"),
			"Set-Location -LiteralPath D:\\work; atomic snapshots save --worktree 'D:\\work\\my repo'",
		);
	});

	test("elsewhere they are POSIX shell commands", () => {
		assert.equal(quoteShellWord("/home/me/repo", "linux"), "/home/me/repo");
		assert.equal(quoteShellWord("/home/me/my repo", "darwin"), '"/home/me/my repo"');
		assert.equal(quoteShellWord("/home/me/$HOME\\x", "linux"), '"/home/me/\\$HOME\\\\x"');
		assert.equal(changeFolderCommand("/home/me/my repo", "linux"), 'cd "/home/me/my repo"');
		assert.equal(
			commandInFolder("/home/me", "atomic snapshots save --worktree /home/me/repo", "linux"),
			"cd /home/me && atomic snapshots save --worktree /home/me/repo",
		);
	});

	// The folder name has every character that a shell could otherwise read as something other than itself.
	const awkwardName = "a $HOME [x] it's `y`";

	test.skipIf(process.platform !== "win32")(
		"Windows PowerShell 5.1 changes into the exact folder the printed command names, on any drive",
		() => {
			const root = mkdtempSync(join(tmpdir(), "snap-quote-"));
			try {
				const folder = join(root, awkwardName);
				mkdirSync(folder);
				const run = spawnSync(
					"powershell.exe",
					["-NoProfile", "-NonInteractive", "-Command", commandInFolder(folder, "(Get-Location).ProviderPath")],
					{ encoding: "utf8", cwd: "C:\\" },
				);
				assert.equal(run.status, 0, run.stderr);
				assert.equal(run.stdout.trim(), realpathSync.native(folder));
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"a POSIX shell changes into the exact folder the printed command names",
		() => {
			const root = mkdtempSync(join(tmpdir(), "snap-quote-"));
			try {
				const folder = join(root, awkwardName);
				mkdirSync(folder);
				const run = spawnSync("/bin/sh", ["-c", commandInFolder(folder, "pwd -P")], { encoding: "utf8", cwd: "/" });
				assert.equal(run.status, 0, run.stderr);
				assert.equal(run.stdout.trim(), realpathSync(folder));
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
});
