import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import type { ShellDefinitions } from "../src/core/shell-startup/definitions.ts";
import { renderZshReplay, translateZshAlias } from "../src/core/shell-startup/replay.ts";
import { type CommandShellSetup, ShellStartupFiles } from "../src/core/shell-startup/shell-startup-files.ts";

/** The zsh on PATH, when there is one: the tests below read a user's `~/.zshrc` with it. */
const zsh = (() => {
	if (process.platform === "win32") return undefined;
	const found = spawnSync("/bin/sh", ["-c", "command -v zsh"], { encoding: "utf8" });
	const path = found.stdout.trim();
	return found.status === 0 && path.startsWith("/") ? path : undefined;
})();

let sandbox: string;
let home: string;
let bin: string;
let sessionTemp: string;
let savedShell: string | undefined;

beforeEach(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "shell-startup-zsh-")));
	home = join(sandbox, "home");
	bin = join(sandbox, "bin");
	sessionTemp = join(sandbox, "session-tmp");
	mkdirSync(home);
	mkdirSync(bin);
	savedShell = process.env.SHELL;
	if (zsh !== undefined) process.env.SHELL = zsh;
});

afterEach(() => {
	if (savedShell === undefined) delete process.env.SHELL;
	else process.env.SHELL = savedShell;
	rmSync(sandbox, { recursive: true, force: true });
});

function executable(path: string, body: string): void {
	writeFileSync(path, body);
	chmodSync(path, 0o755);
}

/** A program that prints its name and each argument in brackets, so a test sees exactly what it was given. */
function argumentPrinter(name: string): void {
	executable(join(bin, name), `#!/bin/sh\nprintf '%s' '${name}'; for a in "$@"; do printf ' [%s]' "$a"; done; echo\n`);
}

function environment(): NodeJS.ProcessEnv {
	return { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TERM: "dumb", LANG: "C.UTF-8" };
}

function zshrc(text: string): void {
	writeFileSync(join(home, ".zshrc"), text);
}

function startupFiles(): ShellStartupFiles {
	return new ShellStartupFiles({
		enabled: () => true,
		tempDir: () => sessionTemp,
		cwd: () => home,
		env: async () => environment(),
	});
}

/** Run `command` the way the bash tool does: the setup's prefix on its own line, then the command. */
function runInBash(setup: CommandShellSetup | undefined, command: string): { output: string; status: number | null } {
	const env = environment();
	setup?.applyEnvironment(env);
	const script = setup?.prefix === undefined ? command : `${setup.prefix}\n${command}`;
	const result = spawnSync("/bin/bash", ["-c", script], {
		env,
		cwd: home,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return { output: `${result.stdout}${result.stderr}`, status: result.status };
}

/** Run `command` in the user's own zsh, as their terminal would. */
function runInZsh(command: string): { output: string; status: number | null } {
	const result = spawnSync(zsh!, ["-i", "-l", "-c", command], {
		env: environment(),
		cwd: home,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return { output: `${result.stdout}${result.stderr}`, status: result.status };
}

async function loaded(): Promise<{ files: ShellStartupFiles; setup: CommandShellSetup }> {
	const files = startupFiles();
	const setup = await files.prepare("bash", undefined);
	assert.ok(setup?.prefix !== undefined, `the startup files did not load: ${setup?.notice ?? "no setup"}`);
	return { files, setup };
}

describe.runIf(zsh !== undefined)("zsh startup files, bash commands", () => {
	// Programs named so no system has them: macOS's login zsh puts /usr/bin ahead of the test's PATH directory.
	test("closing the session deletes every file the load wrote, whichever shell runs commands", async () => {
		zshrc("alias hi='echo hi'\n");
		for (const shellPath of [undefined, zsh]) {
			const files = startupFiles();
			assert.ok((await files.prepare("bash", shellPath))?.notice === undefined);

			await files.dispose();

			assert.deepEqual(readdirSync(sessionTemp), [], `shellPath ${shellPath}`);
		}
	});

	test("an alias that would prompt, or any alias when ~/.zshrc turns aliases off, isn't carried to bash commands", async () => {
		writeFileSync(join(home, "scratch"), "");
		zshrc("alias rm='rm -i'\nalias hi='echo hi'\n");
		const prompting = await loaded();

		assert.equal(runInBash(prompting.setup, "rm scratch && [ ! -e scratch ] && hi").output, "hi\n");
		await prompting.files.dispose();
		zshrc("alias hi='echo hi'\nzf() { echo zf ran; }\nunsetopt aliases\n");
		const off = await loaded();

		assert.equal(runInBash(off.setup, "type hi >/dev/null 2>&1 || zf").output, "zf ran\n");
		await off.files.dispose();
	});

	test("variables ~/.zshrc exports or unsets reach bash commands as they would a zsh one", async () => {
		zshrc("export FROM_ZSHRC=yes\nunset DROPPED_BY_ZSHRC\n");
		const started = () => ({ ...environment(), DROPPED_BY_ZSHRC: "1" });
		const files = new ShellStartupFiles({
			enabled: () => true,
			tempDir: () => sessionTemp,
			cwd: () => home,
			env: async () => started(),
		});
		try {
			const setup = await files.prepare("bash", undefined);
			const env = started();
			setup?.applyEnvironment(env);

			// biome-ignore lint/suspicious/noTemplateCurlyInString: bash's own parameter expansion, run by bash
			const result = spawnSync("/bin/bash", ["-c", 'echo "$FROM_ZSHRC ${DROPPED_BY_ZSHRC-unset}"'], {
				env,
				encoding: "utf8",
			});

			assert.equal(result.stdout, "yes unset\n");
		} finally {
			await files.dispose();
		}
	});

	test("the python heredoc runs through an alias in ~/.zshrc", async () => {
		executable(join(bin, "test-python3"), '#!/bin/sh\necho "python3 read:"; cat\n');
		zshrc("alias python=test-python3\n");
		const { files, setup } = await loaded();

		const result = runInBash(setup, "python - <<'PY'\nprint('hi')\nPY");

		assert.equal(result.output, "python3 read:\nprint('hi')\n");
		await files.dispose();
	});

	test("commands the user aliased with zsh's nocorrect or noglob still run", async () => {
		argumentPrinter("test-rake");
		zshrc("alias cp='nocorrect cp'\nalias mkdir='nocorrect mkdir'\nalias test-rake='noglob test-rake'\n");
		const { files, setup } = await loaded();

		const result = runInBash(
			setup,
			"mkdir made && cp .zshrc made/copy && test -f made/copy && test-rake 'db:migrate[1]'",
		);

		assert.equal(result.status, 0, result.output);
		assert.equal(result.output, "test-rake [db:migrate[1]]\n");
		await files.dispose();
	});

	test("a zsh function that wraps cd leaves the command's own cd to change its folder", async () => {
		mkdirSync(join(home, "build"));
		zshrc('cd() { builtin cd "$@" && ls; }\nexport() { builtin export "$@"; }\n');
		const { files, setup } = await loaded();

		const result = runInBash(setup, 'cd build && pwd && export SEEN=yes && echo "$SEEN"');

		assert.equal(result.output, `${join(home, "build")}\nyes\n`);
		await files.dispose();
	});

	test("an alias that sends cd to a zsh function leaves the command's own cd in place", async () => {
		mkdirSync(join(home, "build"));
		// What a directory jumper sets up: `alias cd=z`, where z is a function that changes the zsh's folder.
		zshrc('__jump() { builtin cd "$@"; }\nz() { __jump "$@"; }\nalias cd=z\nalias j=__jump\n');
		const { files, setup } = await loaded();

		const result = runInBash(setup, "cd build && pwd && j / && pwd");

		assert.equal(result.output, `${join(home, "build")}\n${join(home, "build")}\n`);
		await files.dispose();
	});

	test("a zsh function runs in zsh and gets its arguments exactly as given", async () => {
		zshrc('show() { print -rl -- "$# arguments" "$@"; }\n');
		const { files, setup } = await loaded();

		const result = runInBash(setup, `show 'two words' '$(id -u)' "*" $'line\\nbreak' ''`);

		assert.equal(result.output, "5 arguments\ntwo words\n$(id -u)\n*\nline\nbreak\n\n");
		await files.dispose();
	});

	test("an alias for a command only zsh has runs through zsh", async () => {
		argumentPrinter("tool");
		zshrc("alias where-is='whence -p'\nalias say='print -r --'\n");
		const { files, setup } = await loaded();

		const result = runInBash(setup, "where-is tool && say 'a b' c");

		assert.equal(result.output, `${join(bin, "tool")}\na b c\n`);
		await files.dispose();
	});

	test("a PATH directory and an autoloaded function from ~/.zshrc work in commands", async () => {
		mkdirSync(join(home, "tools"));
		mkdirSync(join(home, "functions"));
		executable(join(home, "tools", "from-rc-path"), "#!/bin/sh\necho found on the zsh PATH\n");
		writeFileSync(join(home, "functions", "greet"), 'print -r -- "hello $1"\n');
		zshrc("path=(~/tools $path)\nfpath=(~/functions $fpath)\nautoload -Uz greet\n");
		const { files, setup } = await loaded();

		const result = runInBash(setup, "from-rc-path && greet you");

		assert.equal(result.output, "found on the zsh PATH\nhello you\n");
		await files.dispose();
	});

	test("the user's zsh options apply inside their functions and don't change what is read", async () => {
		zshrc(
			[
				"setopt KSH_ARRAYS SH_WORD_SPLIT NO_UNSET",
				`first() { local -a list; list=($*); print -r -- "\${list[0]}"; }`,
				"alias f=first",
				"",
			].join("\n"),
		);
		const { files, setup } = await loaded();

		const result = runInBash(setup, "f 'a b' c");

		assert.equal(result.output, runInZsh("f 'a b' c").output);
		assert.equal(result.output, "a\n");
		await files.dispose();
	});

	test("names resolve as in the user's zsh: alias before function before PATH, chained aliases too", async () => {
		argumentPrinter("tool");
		zshrc(
			[
				"both() { print -r -- function loses; }",
				"alias both='print -r -- alias wins'",
				'tool() { command tool wrapped "$@"; }',
				"alias chain='tool '",
				"alias next='inner value'",
				"alias ll='tool -l'",
				"",
			].join("\n"),
		);
		const command = "both; tool a; chain next; ll x 'y z'";
		const { files, setup } = await loaded();

		const result = runInBash(setup, command);

		assert.equal(result.output, runInZsh(command).output);
		assert.equal(
			result.output,
			"alias wins\ntool [wrapped] [a]\ntool [wrapped] [inner] [value]\ntool [wrapped] [-l] [x] [y z]\n",
		);
		await files.dispose();
	});

	test("global and suffix aliases stay with zsh, and a name bash can't run says why", async () => {
		argumentPrinter("viewer");
		writeFileSync(join(home, "notes.txt"), "");
		zshrc("alias -g LINES='| wc -l'\nalias -s txt=viewer\nalias cp='nocorrect cp'\n");
		const { files, setup } = await loaded();

		const suffix = runInBash(setup, "notes.txt");
		const suffixLines = await setup.explain("notes.txt", suffix.output, suffix.status ?? 0);
		const global = await setup.explain("LINES", "bash: line 1: LINES: command not found\n", 127);
		const launched = await setup.explain("timeout 5 cp a b", "timeout: failed to run command 'cp'\n", 127);

		assert.equal(suffix.status, 127);
		assert.match(suffixLines[0] ?? "", /^`notes\.txt` opens with `viewer` through a zsh suffix alias/);
		assert.match(suffixLines[0] ?? "", /run `viewer notes\.txt` instead\.$/);
		assert.match(global[0] ?? "", /^`LINES` is a zsh global alias/);
		assert.doesNotMatch(launched.join("\n"), /alias/);
		await files.dispose();
	});
});

describe.runIf(zsh !== undefined)("zsh startup files, commands run by zsh (`shellPath` set to zsh)", () => {
	/** Run `command` the way the bash tool does with a zsh `shellPath`: `zsh -c`, the setup's prefix on its own line. */
	function runInZshTool(setup: CommandShellSetup | undefined, command: string, base = environment()) {
		const env = { ...base };
		setup?.applyEnvironment(env);
		const script = setup?.prefix === undefined ? command : `${setup.prefix}\n${command}`;
		const result = spawnSync(zsh!, ["-c", script], {
			env,
			cwd: home,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { output: `${result.stdout}${result.stderr}`, status: result.status };
	}

	function startupFilesWith(env: NodeJS.ProcessEnv): ShellStartupFiles {
		return new ShellStartupFiles({
			enabled: () => true,
			tempDir: () => sessionTemp,
			cwd: () => home,
			env: async () => env,
		});
	}

	test("aliases, global aliases, functions and PATH from ~/.zshrc work, and the user's .zshenv runs once", async () => {
		mkdirSync(join(home, "zbin"));
		executable(join(home, "zbin", "test-zt"), "#!/bin/sh\necho zt ran\n");
		writeFileSync(join(home, ".zshenv"), "export FROM_ZSHENV=yes\necho run >> ~/zshenv-runs\n");
		zshrc("alias hi='echo hi'\nalias -g UP='| tr a-z A-Z'\ngreet() { echo \"greet $1\"; }\npath=(~/zbin $path)\n");
		const files = startupFiles();
		const setup = await files.prepare("bash", zsh);
		rmSync(join(home, "zshenv-runs"), { force: true });

		const result = runInZshTool(
			setup,
			// biome-ignore lint/suspicious/noTemplateCurlyInString: zsh's own parameter expansion, run by zsh
			'hi; greet x; echo abc UP; test-zt; echo "$FROM_ZSHENV ${ZDOTDIR-unset} $(( $(wc -l < ~/zshenv-runs) ))"',
		);

		assert.equal(result.output, "hi\ngreet x\nABC\nzt ran\nyes unset 1\n");
		await files.dispose();
	});

	test("the user's own ZDOTDIR is where zsh reads from, and commands see it", async () => {
		const zdotdir = join(home, "zdot");
		mkdirSync(zdotdir);
		writeFileSync(join(zdotdir, ".zshenv"), "export FROM_ZSHENV=zdot\n");
		writeFileSync(join(zdotdir, ".zshrc"), "alias hi='echo hi from zdot'\n");
		const env = { ...environment(), ZDOTDIR: zdotdir };
		const files = startupFilesWith(env);
		const setup = await files.prepare("bash", zsh);

		const result = runInZshTool(setup, 'hi; echo "$FROM_ZSHENV $ZDOTDIR"', env);

		assert.equal(result.output, `hi from zdot\nzdot ${zdotdir}\n`);
		await files.dispose();
	});

	test("~/.zshrc applies when the login shell is bash", async () => {
		process.env.SHELL = "/bin/bash";
		writeFileSync(join(home, ".bashrc"), "alias hi='echo hi from bashrc'\n");
		zshrc("alias hi='echo hi from zshrc'\n");
		const files = startupFiles();
		const setup = await files.prepare("bash", zsh);

		assert.equal(runInZshTool(setup, "hi").output, "hi from zshrc\n");
		await files.dispose();
	});

	test("tracing ~/.zshrc turns on (`setopt xtrace`, `setopt verbose`) neither stops the load nor traces commands", async () => {
		for (const option of ["xtrace", "verbose"]) {
			zshrc(`alias hi='echo hi'\nsetopt ${option}\n`);
			const files = startupFiles();
			try {
				const inBash = await files.prepare("bash", undefined);
				const inZsh = await files.prepare("bash", zsh);

				assert.equal(inBash?.notice, undefined, option);
				assert.equal(inZsh?.notice, undefined, option);
				assert.equal(runInBash(inBash, "hi").output, "hi\n", option);
				assert.equal(runInZshTool(inZsh, "hi").output, "hi\n", option);
			} finally {
				await files.dispose();
			}
		}
	});

	test("what ~/.zshrc removed or turned off stays so, and an alias that would prompt is left out", async () => {
		writeFileSync(join(home, ".zshenv"), "alias gone='echo still here'\nalias -g GG=still\nalias -s old=cat\n");
		// Quoted, so zsh doesn't expand the global alias in the line that removes it.
		zshrc("unalias gone 'GG'\nunalias -s old\nunsetopt nomatch\nalias rm='rm -i'\nalias -s txt=cat\n");
		writeFileSync(join(home, "notes.txt"), "notes\n");
		writeFileSync(join(home, "scratch"), "");
		const files = startupFiles();
		const setup = await files.prepare("bash", zsh);

		const result = runInZshTool(
			setup,
			"(( $+aliases[gone] + $+galiases[GG] + $+saliases[old] )) && echo kept; echo *.none; rm scratch && [[ ! -e scratch ]] && echo removed; notes.txt",
		);

		assert.equal(result.output, "*.none\nremoved\nnotes\n");
		await files.dispose();
	});
});

describe("zsh aliases translated for bash", () => {
	test("zsh's precommand modifiers are dropped and the command stays", () => {
		assert.deepEqual(translateZshAlias("cp", "nocorrect cp"), { kind: "alias", value: "cp" });
		assert.deepEqual(translateZshAlias("rake", "noglob nocorrect rake"), { kind: "alias", value: "rake" });
		assert.deepEqual(translateZshAlias("sudo", "nocorrect sudo "), { kind: "alias", value: "sudo " });
	});

	test("an alias named after one of bash's builtins is left out when it leads to a zsh function", () => {
		const context = {
			aliases: [{ name: "go", value: "z" }],
			functions: [{ name: "z", definition: 'z () {\n\tbuiltin cd "$@"\n}' }],
		};
		assert.deepEqual(translateZshAlias("cd", "z", context), { kind: "none" });
		assert.deepEqual(translateZshAlias("cd", "go", context), { kind: "none" });
		assert.deepEqual(translateZshAlias("pushd", "nocorrect z", context), { kind: "none" });
		assert.deepEqual(translateZshAlias("cd", "cd -P", context), { kind: "alias", value: "cd -P" });
		assert.deepEqual(translateZshAlias("jump", "z", context), { kind: "alias", value: "z" });
	});

	test("a command only zsh has runs through zsh, unless the name is one of bash's own", () => {
		assert.deepEqual(translateZshAlias("say", "print -r --"), { kind: "zsh" });
		assert.deepEqual(translateZshAlias("which-command", "whence"), { kind: "zsh" });
		assert.deepEqual(translateZshAlias("echo", "print -r --"), { kind: "none" });
		assert.deepEqual(translateZshAlias("type", "whence -w"), { kind: "none" });
	});

	test("everything else is a bash alias with the same text, and names bash can't take are left out", () => {
		assert.deepEqual(translateZshAlias("ll", "ls -la"), { kind: "alias", value: "ls -la" });
		assert.deepEqual(translateZshAlias("-", "cd -"), { kind: "alias", value: "cd -" });
		assert.deepEqual(translateZshAlias("..", "cd .."), { kind: "alias", value: "cd .." });
		assert.deepEqual(translateZshAlias("a/b", "ls"), { kind: "none" });
		assert.deepEqual(translateZshAlias("x", "nocorrect "), { kind: "none" });
	});
});

test("completion functions zsh hasn't loaded yet stay out of what zsh reads before each command", () => {
	const definitions: ShellDefinitions = {
		family: "zsh",
		options: [],
		disabledBuiltins: [],
		functions: [
			{
				name: "_git",
				definition: "_git () {\n\t# undefined\n\tbuiltin autoload -XUz /usr/share/zsh/functions/Completion/Unix\n}",
			},
			{ name: "_helper", definition: "_helper () {\n\tprint -r -- helper\n}" },
			{ name: "greet", definition: "greet () {\n\t# undefined\n\tbuiltin autoload -XUz\n}" },
		],
		aliases: [],
		globalAliases: [],
		suffixAliases: [],
		functionPath: [],
		completionFunctions: [],
		removedAliases: [],
		removedFunctions: [],
	};

	const replay = renderZshReplay(definitions, { isolate: false });

	assert.doesNotMatch(replay, /_git/);
	assert.match(replay, /_helper \(\) \{/);
	assert.match(replay, /greet \(\) \{/);
});
