import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import { powerShellQuote, type ShellDefinitions } from "../src/core/shell-startup/definitions.ts";
import { explainMissingCommands } from "../src/core/shell-startup/hint.ts";
import { mergePathList, renderPowerShellReplay } from "../src/core/shell-startup/replay.ts";
import {
	type CommandShellSetup,
	loadShellStartup,
	replayPrefix,
	SHELL_STARTUP_TIMEOUT_MS,
	ShellStartupFiles,
	type ShellStartupTarget,
} from "../src/core/shell-startup/shell-startup-files.ts";
import { getPowerShellConfigAsync } from "../src/utils/shell.ts";

const windows = process.platform === "win32";

/** The PowerShell editions installed here: both on Windows, pwsh elsewhere. */
function installedEditions(): string[] {
	const candidates = windows
		? [
				join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
				join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
			]
		: [
				// POSIX opts in with a portable pwsh, as the other PowerShell suites do.
				...(process.env.ATOMIC_TEST_PWSH ? [process.env.ATOMIC_TEST_PWSH] : []),
				...(process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "pwsh")),
			];
	const found = candidates.filter((path) => path !== "pwsh" && existsSync(path));
	return windows ? found : found.slice(0, 1);
}

const editions = installedEditions();
/** One skipped suite stands in when no PowerShell is installed, so the file still reports its tests. */
const suites = editions.length > 0 ? editions : ["pwsh"];
// On Windows a profile lives in the user's Documents folder, which no variable redirects: write it only on CI machines.
const canWriteProfiles = !windows || process.env.CI === "true";

let sandbox: string;
let home: string;
let tools: string;
let sessionTemp: string;
let savedProfiles: Map<string, string | undefined>;

beforeEach(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "shell-startup-ps-")));
	home = join(sandbox, "home");
	tools = join(sandbox, "tools");
	sessionTemp = join(sandbox, "session-tmp");
	mkdirSync(home);
	mkdirSync(tools);
	savedProfiles = new Map();
});

afterEach(() => {
	for (const [path, text] of savedProfiles) {
		if (text === undefined) rmSync(path, { force: true });
		else writeFileSync(path, text);
	}
	rmSync(sandbox, { recursive: true, force: true });
});

function environment(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = windows
		? { ...process.env }
		: { HOME: home, PATH: process.env.PATH, LANG: "C.UTF-8" };
	delete env.PSExecutionPolicyPreference;
	delete env.XDG_CONFIG_HOME;
	env.ATOMIC_SESSION_ID = "session-from-atomic";
	return env;
}

function profilePath(shell: string): string {
	const result = spawnSync(
		shell,
		["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PROFILE.CurrentUserAllHosts"],
		{
			env: environment(),
			encoding: "utf8",
		},
	);
	return result.stdout.trim();
}

/** Write the current user's all-hosts profile, kept aside and put back after the test. */
function writeProfile(shell: string, text: string): void {
	const path = profilePath(shell);
	if (!savedProfiles.has(path)) savedProfiles.set(path, existsSync(path) ? readFileSync(path, "utf8") : undefined);
	mkdirSync(dirname(path), { recursive: true });
	rmSync(path, { force: true });
	writeFileSync(path, text);
}

/** An executable named `name` in the test's tools folder that prints `text`. */
function tool(name: string, text: string): void {
	if (windows) writeFileSync(join(tools, `${name}.cmd`), `@echo ${text}\r\n`);
	else {
		writeFileSync(join(tools, name), `#!/bin/sh\necho ${text}\n`);
		chmodSync(join(tools, name), 0o755);
	}
}

function target(shell: string): ShellStartupTarget {
	return { family: "powershell", source: shell, runner: "powershell", runnerPath: shell };
}

/**
 * What the powershell tool runs first: without it, Windows PowerShell writes "Preparing modules for first use." to
 * redirected stderr as CLIXML when a command such as `Get-Command` first looks through its modules.
 */
const PROGRESS_OFF = "$ProgressPreference = 'SilentlyContinue'\n";

/** Run `command` as the powershell tool does: the replay first, with the recorded PATH merged in. */
function run(
	shell: string,
	command: string,
	loaded?: { replayFile: string; definitions: ShellDefinitions },
): { output: string; status: number | null } {
	const env = environment();
	let script = `${PROGRESS_OFF}${command}`;
	if (loaded !== undefined) {
		script = `${PROGRESS_OFF}${replayPrefix("powershell", loaded.replayFile)}\n${command}`;
		const key = Object.keys(env).find((name) => name.toLowerCase() === "path") ?? "PATH";
		env[key] = mergePathList(loaded.definitions.path, env[key], delimiter, windows);
	}
	const result = spawnSync(
		shell,
		[
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-EncodedCommand",
			Buffer.from(script, "utf16le").toString("base64"),
		],
		{ env, cwd: sandbox, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	return { output: `${result.stdout}${result.stderr}`.replaceAll("\r\n", "\n"), status: result.status };
}

/** Run `command` with what a session's `prepare` gave it, as the powershell tool does. */
function runWithSetup(shell: string, setup: CommandShellSetup | undefined, command: string): string {
	const env = environment();
	setup?.applyEnvironment(env);
	const script = `${PROGRESS_OFF}${setup?.prefix === undefined ? command : `${setup.prefix}\n${command}`}`;
	const result = spawnSync(
		shell,
		[
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Buffer.from(script, "utf16le").toString("base64"),
		],
		{ env, cwd: sandbox, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	return `${result.stdout}${result.stderr}`.replaceAll("\r\n", "\n");
}

function sessionFiles(): ShellStartupFiles {
	return new ShellStartupFiles({
		enabled: () => true,
		tempDir: () => sessionTemp,
		cwd: () => sandbox,
		env: async () => environment(),
	});
}

function load(shell: string, env = environment()) {
	return loadShellStartup(target(shell), { dir: sessionTemp, cwd: sandbox, env });
}

const toolsOnPath = () => `$env:PATH = ${powerShellQuote(tools)} + [IO.Path]::PathSeparator + $env:PATH`;

describe.runIf(editions.length > 0 && canWriteProfiles).each(suites)("PowerShell profile (%s)", (shell) => {
	test("aliases, functions, filters and PATH entries from the profile work in commands", async () => {
		tool("from-profile-path", "found on the profile PATH");
		writeProfile(
			shell,
			[
				"function Get-Greeting { param([string]$Name = 'world') \"hello $Name\" }",
				"filter Add-One { $_ + 1 }",
				"Set-Alias greet Get-Greeting",
				toolsOnPath(),
				"",
			].join("\n"),
		);

		const result = run(shell, "greet you; 1, 2 | Add-One; from-profile-path", await load(shell));

		assert.equal(result.output, "hello you\n2\n3\nfound on the profile PATH\n");
	});

	test("an alias for a profile function that a new shell can't find says what works", async () => {
		writeProfile(shell, "function Get-Greeting { 'hello' }\nSet-Alias gg Get-Greeting\n");
		const loaded = await load(shell);
		const nested = `& ${powerShellQuote(shell)} -NoProfile -Command gg`;
		const failed = run(shell, nested, loaded);

		const lines = await explainMissingCommands(
			loaded.definitions,
			nested,
			failed.output,
			failed.status ?? 0,
			"powershell",
		);

		assert.notEqual(failed.status, 0);
		assert.deepEqual(lines, [
			"`gg` is an alias for `Get-Greeting`, which is also defined only in your PowerShell profile; aliases apply only to commands PowerShell runs itself, and the shell that couldn't find `gg` doesn't have `Get-Greeting` either. Run `gg` as its own command, where Atomic loads your PowerShell profile.",
		]);
		assert.equal(run(shell, "gg", loaded).output, "hello\n");
	});

	test("a built-in alias the profile removes stays removed, so the profile's function of that name runs", async () => {
		writeProfile(shell, "Remove-Item Alias:\\gci -Force\nfunction gci { 'my gci' }\n");

		const result = run(shell, "gci", await load(shell));

		assert.equal(result.output, "my gci\n");
	});

	test("what the profile prints and the variables it sets never reach a command", async () => {
		writeProfile(
			shell,
			[
				"Write-Host 'profile says hello'",
				"Write-Output 'profile output'",
				"$env:ATOMIC_SESSION_ID = 'set-by-profile'",
				"function zq { 'zq runs' }",
				"",
			].join("\n"),
		);

		const result = run(shell, "zq; $env:ATOMIC_SESSION_ID", await load(shell));

		assert.equal(result.output, "zq runs\nsession-from-atomic\n");
	});

	test("loading leaves $Error empty for the command, as it is without loading", async () => {
		writeProfile(shell, "Set-Alias brand-new-alias Get-Location\nfunction zq { 'zq' }\n");

		const result = run(shell, "$Error.Count", await load(shell));

		assert.equal(result.output, "0\n");
	});

	test("a profile that throws keeps what it defined before the error, as a console does", async () => {
		writeProfile(
			shell,
			"function before-error { 'before' }\nthrow 'profile failed'\nfunction after-error { 'after' }\n",
		);

		const result = run(
			shell,
			"before-error; if (Get-Command after-error -ErrorAction Ignore) { 'after is defined' } else { 'after is not defined' }",
			await load(shell),
		);

		assert.equal(result.output, "before\nafter is not defined\n");
	});

	test.runIf(windows)("a profile the execution policy refuses defines nothing, as in a console", async () => {
		writeProfile(shell, "function zq { 'zq runs' }\n");
		const env = { ...environment(), PSExecutionPolicyPreference: "Restricted" };

		const loaded = await load(shell, env);
		const result = run(
			shell,
			"if (Get-Command zq -ErrorAction Ignore) { 'zq is defined' } else { 'zq is not defined' }",
			loaded,
		);

		assert.equal(result.output, "zq is not defined\n");
		// The first command's note says why and how to allow it.
		assert.equal(loaded.definitions.blockedProfiles, 1);
	});
});

describe.runIf(editions.length > 0).each(suites)("PowerShell replay (%s)", (shell) => {
	test("a definition PowerShell can't read is skipped, filters keep running per input, and $Error stays empty", async () => {
		const definitions: ShellDefinitions = {
			family: "powershell",
			options: [],
			disabledBuiltins: [],
			functions: [
				{ name: "broken", definition: "if (" },
				{ name: "works", definition: "'works runs'" },
				{ name: "Add-One", definition: "$_ + 1", filter: true },
				{ name: "add!ten", definition: "$_ + 10", filter: true },
			],
			aliases: [{ name: "w", value: "works" }],
			globalAliases: [],
			suffixAliases: [],
			functionPath: [],
			completionFunctions: [],
			removedAliases: ["no-such-alias"],
			removedFunctions: ["no-such-function"],
		};
		mkdirSync(sessionTemp);
		const replayFile = join(sessionTemp, "replay.ps1");
		writeFileSync(replayFile, renderPowerShellReplay(definitions, { isolate: true }));

		const result = run(shell, "w; 1, 2 | Add-One; 1, 2 | & 'add!ten'; $Error.Count", { replayFile, definitions });

		assert.equal(result.output, "works runs\n2\n3\n11\n12\n0\n");
	});

	test("what the profile removed is removed, and a built-in alias it changed runs the new command", async () => {
		const definitions: ShellDefinitions = {
			family: "powershell",
			options: [],
			disabledBuiltins: [],
			functions: [{ name: "works", definition: "'works runs'" }],
			aliases: [{ name: "sl", value: "works" }],
			globalAliases: [],
			suffixAliases: [],
			functionPath: [],
			completionFunctions: [],
			removedAliases: ["gci"],
			removedFunctions: ["Clear-Host"],
		};
		mkdirSync(sessionTemp);
		const replayFile = join(sessionTemp, "replay.ps1");
		writeFileSync(replayFile, renderPowerShellReplay(definitions, { isolate: false }));

		const result = run(
			shell,
			"@(Get-Alias gci -ErrorAction Ignore).Count; @(Get-Command Clear-Host -ErrorAction Ignore).Count; sl; $Error.Count",
			{ replayFile, definitions },
		);

		assert.equal(result.output, "0\n0\nworks runs\n0\n");
	});
});

describe.runIf(windows && canWriteProfiles)("PowerShell profile through a session", () => {
	test("the first command loads the profile and later commands reuse it", async () => {
		const { shell } = await getPowerShellConfigAsync();
		writeProfile(shell, "Set-Alias greet Write-Output\n");
		const files = sessionFiles();

		const first = runWithSetup(shell, await files.prepare("powershell", undefined), "greet first");
		const second = runWithSetup(shell, await files.prepare("powershell", undefined), "greet second");
		await files.dispose();

		assert.equal(`${first}${second}`, "first\nsecond\n");
	});

	test(
		"a profile that doesn't finish loading leaves commands as they were, with one notice",
		async () => {
			const { shell } = await getPowerShellConfigAsync();
			writeProfile(shell, "function zq { 'zq' }\nStart-Sleep -Seconds 120\n");
			const files = sessionFiles();
			const started = Date.now();

			const first = await files.prepare("powershell", undefined);
			const second = await files.prepare("powershell", undefined);
			await files.dispose();

			assert.ok(Date.now() - started < SHELL_STARTUP_TIMEOUT_MS + 10_000);
			assert.equal(first?.prefix, undefined);
			assert.match(first?.notice ?? "", /PowerShell profile/);
			assert.equal(second, undefined);
			assert.equal(runWithSetup(shell, first, "'plain command runs'"), "plain command runs\n");
		},
		SHELL_STARTUP_TIMEOUT_MS + 30_000,
	);
});
