import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "vitest";
import {
	changeFolderCommand,
	commandInFolder,
	quoteShellWord,
	removeLinkCommand,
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

	test("the command that removes a link names exactly that link, whatever its name holds", () => {
		// Windows PowerShell 5.1's Remove-Item asks about a junction's "children" and can delete them, so the link is
		// deleted as an item: a junction or symbolic link goes, and the folder it points to stays as it is.
		assert.equal(
			removeLinkCommand("D:\\work\\repo", "win32"),
			"(Get-Item -LiteralPath D:\\work\\repo -Force).Delete()",
		);
		assert.equal(
			removeLinkCommand("D:\\work\\my link", "win32"),
			"(Get-Item -LiteralPath 'D:\\work\\my link' -Force).Delete()",
		);
		assert.equal(
			removeLinkCommand("D:\\work\\it's", "win32"),
			"(Get-Item -LiteralPath 'D:\\work\\it''s' -Force).Delete()",
		);
		assert.equal(
			removeLinkCommand("D:\\work\\a&b", "win32"),
			"(Get-Item -LiteralPath 'D:\\work\\a&b' -Force).Delete()",
		);
		assert.equal(
			removeLinkCommand("D:\\work\\a;b", "win32"),
			"(Get-Item -LiteralPath 'D:\\work\\a;b' -Force).Delete()",
		);
		assert.equal(
			removeLinkCommand("D:\\work\\$env:x", "win32"),
			"(Get-Item -LiteralPath 'D:\\work\\$env:x' -Force).Delete()",
		);
		// A bare word starting with `-` would be read as a parameter's name.
		assert.equal(removeLinkCommand("-w", "win32"), "(Get-Item -LiteralPath '-w' -Force).Delete()");

		assert.equal(removeLinkCommand("/home/me/repo", "linux"), "rm -- /home/me/repo");
		assert.equal(removeLinkCommand("/home/me/my link", "linux"), "rm -- '/home/me/my link'");
		assert.equal(removeLinkCommand("/home/me/it's", "darwin"), "rm -- '/home/me/it'\\''s'");
		assert.equal(removeLinkCommand("/home/me/a&b", "linux"), "rm -- '/home/me/a&b'");
		assert.equal(removeLinkCommand("/home/me/a;b", "linux"), "rm -- '/home/me/a;b'");
		assert.equal(removeLinkCommand("/home/me/$HOME", "linux"), "rm -- '/home/me/$HOME'");
		assert.equal(removeLinkCommand("-w", "linux"), "rm -- -w");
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

describe("running the printed command that removes a link", () => {
	// Each name is one a shell could otherwise split, run, expand or take as an option. The decoys are what a command
	// that misread one of them would remove instead.
	const awkwardNames = ["my link", "it's", "a&b", "a;b", "$HOME", "x $(touch made) `touch made`"];
	const decoys = ["my", "link", "it", "a", "b", "made"];

	/** A folder holding `target/keep.txt`, the decoys, and a link to `target` under each name and under `-w`. */
	const makeLinks = (root: string, kind: "dir" | "junction") => {
		const target = join(root, "target");
		mkdirSync(target);
		writeFileSync(join(target, "keep.txt"), "kept");
		for (const decoy of decoys.filter((name) => name !== "made")) writeFileSync(join(root, decoy), "decoy");
		for (const name of [...awkwardNames, "-w"]) symlinkSync(target, join(root, name), kind);
		return target;
	};

	/** What is left: every link gone, `target` with its file, and only the decoys made before. */
	const assertOnlyTheLinksWent = (root: string, target: string) => {
		assert.deepEqual(readdirSync(target), ["keep.txt"]);
		assert.deepEqual(readdirSync(root).sort(), [...decoys.filter((name) => name !== "made"), "target"].sort());
	};

	test.skipIf(process.platform === "win32")("a POSIX shell removes only the link each printed command names", () => {
		const root = mkdtempSync(join(tmpdir(), "snap-unlink-"));
		try {
			const target = makeLinks(root, "dir");
			const sh = (command: string) => spawnSync("/bin/sh", ["-c", command], { encoding: "utf8", cwd: root });
			for (const name of awkwardNames) {
				const run = sh(removeLinkCommand(join(root, name), "linux"));
				assert.equal(run.status, 0, `${name}: ${run.stderr}`);
			}
			const dash = sh(removeLinkCommand("-w", "linux"));
			assert.equal(dash.status, 0, dash.stderr);
			assertOnlyTheLinksWent(root, target);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	const bash = spawnSync("bash", ["--norc", "-c", "exit 0"], { stdio: "ignore" }).status === 0;

	test.skipIf(process.platform === "win32" || !bash)(
		"an interactive bash, which expands `!` from its history, removes only the link the printed command names",
		() => {
			const root = mkdtempSync(join(tmpdir(), "snap-unlink-"));
			try {
				const target = join(root, "target");
				mkdirSync(target);
				const link = join(root, "it's a!!b");
				symlinkSync(target, link, "dir");
				// `!!` would become the line before it, naming another path.
				const run = spawnSync("bash", ["--norc", "--noprofile", "-i"], {
					input: `true ${join(root, "decoy")}\n${removeLinkCommand(link, "linux")}\nexit $?\n`,
					encoding: "utf8",
					cwd: root,
					env: { ...process.env, HISTFILE: join(root, ".history") },
				});
				assert.equal(run.status, 0, run.stderr);
				assert.deepEqual(
					readdirSync(root).filter((name) => name !== ".history"),
					["target"],
				);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	/** Windows PowerShell 5.1 on Windows, else `pwsh` where it is installed. */
	const powershell = (() => {
		for (const candidate of process.platform === "win32" ? ["powershell.exe"] : ["pwsh"]) {
			if (spawnSync(candidate, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status === 0)
				return candidate;
		}
		return undefined;
	})();

	test.skipIf(powershell === undefined)(
		"PowerShell removes only the link (on Windows a junction) each printed command names",
		() => {
			const root = mkdtempSync(join(tmpdir(), "snap-unlink-"));
			try {
				const target = makeLinks(root, process.platform === "win32" ? "junction" : "dir");
				const run = (command: string) =>
					spawnSync(powershell!, ["-NoProfile", "-NonInteractive", "-Command", command], {
						encoding: "utf8",
						cwd: root,
					});
				for (const name of awkwardNames) {
					const result = run(removeLinkCommand(join(root, name), "win32"));
					assert.equal(result.status, 0, `${name}: ${result.stderr}`);
				}
				const dash = run(removeLinkCommand("-w", "win32"));
				assert.equal(dash.status, 0, dash.stderr);
				assertOnlyTheLinksWent(root, target);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
});
