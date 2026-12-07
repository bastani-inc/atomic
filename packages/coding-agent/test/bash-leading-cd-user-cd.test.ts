import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import type { ShellDefinitions } from "../src/core/shell-startup/definitions.ts";
import { replayDefinesCd } from "../src/core/shell-startup/replay.ts";
import { type CommandShellSetup, ShellStartupFiles } from "../src/core/shell-startup/shell-startup-files.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";

let sandbox: string;
let home: string;
let savedShell: string | undefined;

beforeEach(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "atomic-leading-cd-")));
	home = join(sandbox, "home");
	mkdirSync(home);
	mkdirSync(join(sandbox, "sub"));
	mkdirSync(join(sandbox, "proj20"));
	writeFileSync(join(sandbox, "proj20", ".nvmrc"), "20\n");
	savedShell = process.env.SHELL;
	process.env.SHELL = "/bin/bash";
});

afterEach(() => {
	if (savedShell === undefined) delete process.env.SHELL;
	else process.env.SHELL = savedShell;
	rmSync(sandbox, { recursive: true, force: true });
});

function environment(): NodeJS.ProcessEnv {
	return { HOME: home, PATH: "/usr/bin:/bin", TERM: "dumb", LANG: "C.UTF-8" };
}

/** `~/.bashrc` as the user's terminal reads it, through `~/.profile` on a login shell. */
function bashrc(text: string): void {
	writeFileSync(join(home, ".bashrc"), text);
	writeFileSync(join(home, ".profile"), "[ -f ~/.bashrc ] && . ~/.bashrc\n");
}

function text(result: { content: { type: string; text?: string }[] }): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** The bash tool, run from `cwd`, with the startup files loaded, recording what its spawn hook is handed. */
function bashTool(cwd = sandbox) {
	const files = new ShellStartupFiles({
		enabled: () => true,
		tempDir: () => join(sandbox, "session-tmp"),
		cwd: () => sandbox,
		env: async () => environment(),
	});
	const seen = { command: "", cwd: "" };
	let setup: CommandShellSetup | undefined;
	const tool = createBashToolDefinition(cwd, {
		shellStartup: async (signal) => {
			setup = await files.prepare("bash", undefined, signal);
			return setup;
		},
		spawnHook: (context) => {
			seen.command = context.command;
			seen.cwd = context.cwd;
			return context;
		},
	});
	const run = async (command: string) =>
		text(await tool.execute("bash", { command }, undefined, undefined, {} as ExtensionContext));
	/** The text bash prints for `command` as written, from the sandbox, with the same startup files. */
	const asWritten = (command: string, extra: NodeJS.ProcessEnv = {}) => {
		const env = { ...environment(), ...extra };
		setup?.applyEnvironment(env);
		const result = spawnSync("/bin/bash", ["-c", `${setup?.prefix}\n${command}`], {
			env,
			cwd: sandbox,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return `${result.stdout}${result.stderr}`;
	};
	return { run, seen, asWritten, prefix: () => setup?.prefix, dispose: () => files.dispose() };
}

describe.runIf(process.platform !== "win32")("a leading cd when the startup files define cd", () => {
	test("nvm's cdnvm alias picks the version of the folder a command starts by entering", async () => {
		// The shape of nvm's README recipe: cd into the folder, then use the version its .nvmrc names.
		bashrc(
			[
				"cdnvm() {",
				'  command cd "$@" || return $?',
				'  if [ -f .nvmrc ]; then NODE_PICKED=$(cat .nvmrc); export NODE_PICKED; echo "Now using node v$NODE_PICKED"; fi',
				"}",
				"alias cd='cdnvm'",
				"",
			].join("\n"),
		);
		const bash = bashTool();

		const output = await bash.run('cd proj20 && echo "picked $NODE_PICKED"');

		assert.equal(output, "Now using node v20\npicked 20\n");
		await bash.dispose();
	});

	test("a cd function runs, and the command runs in the folder it entered", async () => {
		bashrc('cd() { builtin cd "$@" && echo "entered $PWD"; }\n');
		const bash = bashTool();

		const output = await bash.run("cd sub && pwd");

		assert.equal(output, `entered ${join(sandbox, "sub")}\n${join(sandbox, "sub")}\n`);
		await bash.dispose();
	});

	test("the user's cd gets the argument and the starting folder it gets in a terminal", async () => {
		// A cd that takes only relative folders, and reports where it starts from and the previous folder.
		bashrc(
			[
				"cd() {",
				'  case "$1" in /*) echo "absolute $1 refused"; return 8 ;; esac',
				`  echo "from $PWD, previously \${OLDPWD-unset}, to $1"`,
				'  builtin cd "$@"',
				"}",
				// Atomic's own steps must not call the user's unset either.
				'unset() { echo "user unset $*"; builtin unset "$@"; }',
				"",
			].join("\n"),
		);
		const saved = process.env.OLDPWD;
		process.env.OLDPWD = join(sandbox, "proj20");
		try {
			const bash = bashTool();
			const command = "cd sub && pwd";

			const output = await bash.run(command);

			assert.equal(output, bash.asWritten(command, { OLDPWD: join(sandbox, "proj20") }));
			assert.equal(
				output,
				`from ${sandbox}, previously ${join(sandbox, "proj20")}, to sub\n${join(sandbox, "sub")}\n`,
			);
			assert.equal(bash.seen.cwd, join(sandbox, "sub"));
			await bash.dispose();
		} finally {
			if (saved === undefined) delete process.env.OLDPWD;
			else process.env.OLDPWD = saved;
		}
	});

	test("when the starting folder can't be entered again, none of the command runs", async () => {
		// Startup files can also define functions named after the builtins Atomic uses, such as an `exit` that returns.
		bashrc(
			'cd() { echo "user cd $1"; builtin cd "$@"; }\nexit() { echo "user exit"; }\nunset() { echo "user unset"; }\n',
		);
		const start = join(sandbox, "start");
		mkdirSync(start);
		const bash = bashTool(start);
		// The folder the command was started from is gone; the one its leading cd names is still there.
		rmSync(start, { recursive: true });

		const output = await bash.run("cd ../sub; echo tail");

		assert.doesNotMatch(output, /user cd|user exit|user unset|tail/);
		assert.match(output, /Command exited with code 1$/);
		assert.equal(bash.seen.cwd, join(sandbox, "sub"));
		await bash.dispose();
	});

	test("the spawn hook sees the same folder with or without a cd definition", async () => {
		bashrc('cd() { builtin cd "$@"; }\n');
		const withCd = bashTool();
		await withCd.run("cd sub; pwd");
		await withCd.dispose();
		bashrc("alias ll='ls -l'\n");
		const withoutCd = bashTool();
		await withoutCd.run("cd sub; pwd");
		await withoutCd.dispose();

		assert.equal(withCd.seen.cwd, join(sandbox, "sub"));
		assert.equal(withoutCd.seen.cwd, join(sandbox, "sub"));
		assert.ok(withCd.seen.command.endsWith("; cd sub; pwd"), withCd.seen.command);
	});

	test("without a cd definition, the command and folder are what they were", async () => {
		bashrc("alias ll='ls -l'\n");
		const bash = bashTool();

		const output = await bash.run("cd sub && pwd");

		assert.equal(output, `${join(sandbox, "sub")}\n`);
		// The startup files' line, then the command after its cd: nothing goes back to the starting folder.
		assert.equal(bash.seen.command, `${bash.prefix()}\npwd`);
		assert.equal(bash.seen.cwd, join(sandbox, "sub"));
		await bash.dispose();
	});

	test("a cd to a folder that doesn't exist reports the error it always did", async () => {
		bashrc('cd() { builtin cd "$@" && echo "entered $PWD"; }\n');
		const bash = bashTool();

		const output = await bash.run("cd missing && pwd");

		assert.equal(output, `${bash.asWritten("cd missing && pwd")}\n\nCommand exited with code 1`);
		assert.match(output, /cd: missing: No such file or directory/);
		assert.ok(bash.seen.command.endsWith("\ncd missing && pwd"), bash.seen.command);
		assert.equal(bash.seen.cwd, sandbox);
		await bash.dispose();
	});
});

/** Definitions of `family` with only `aliases` and `functions`. */
function definitions(
	family: ShellDefinitions["family"],
	aliases: { name: string; value: string }[],
	functions: { name: string; definition: string }[] = [],
): ShellDefinitions {
	return {
		family,
		options: [],
		disabledBuiltins: [],
		functions,
		aliases,
		globalAliases: [],
		suffixAliases: [],
		functionPath: [],
		completionFunctions: [],
		removedAliases: [],
		removedFunctions: [],
		environment: [],
		removedEnvironment: [],
	};
}

describe("which startup files give commands their own cd", () => {
	test("a cd the shell that runs commands gets counts, and one the replay leaves out doesn't", () => {
		const zFunction = { name: "z", definition: 'z () {\n\tbuiltin cd "$@"\n}' };

		assert.equal(replayDefinesCd(definitions("bash", [{ name: "cd", value: "cdnvm" }]), "bash"), true);
		assert.equal(
			replayDefinesCd(
				definitions("bash", [], [{ name: "cd", definition: 'cd () \n{ \n    builtin cd "$@"\n}' }]),
				"bash",
			),
			true,
		);
		assert.equal(replayDefinesCd(definitions("bash", [{ name: "ll", value: "ls -l" }]), "bash"), false);
		// bash keeps its own cd for a zsh cd that leads to a zsh function, or that is a zsh function.
		assert.equal(replayDefinesCd(definitions("zsh", [{ name: "cd", value: "z" }], [zFunction]), "bash"), false);
		assert.equal(replayDefinesCd(definitions("zsh", [], [{ ...zFunction, name: "cd" }]), "bash"), false);
		assert.equal(replayDefinesCd(definitions("zsh", [{ name: "cd", value: "cd -P" }]), "bash"), true);
		// zsh running the commands defines them all.
		assert.equal(replayDefinesCd(definitions("zsh", [{ name: "cd", value: "z" }], [zFunction]), "zsh"), true);
		assert.equal(
			replayDefinesCd(definitions("powershell", [{ name: "cd", value: "__zoxide_z" }]), "powershell"),
			true,
		);
		assert.equal(replayDefinesCd(definitions("powershell", []), "powershell"), false);
	});
});
