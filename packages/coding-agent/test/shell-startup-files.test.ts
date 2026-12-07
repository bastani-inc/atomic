import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { posixQuote } from "../src/core/shell-startup/definitions.ts";
import { renderBashReplay } from "../src/core/shell-startup/replay.ts";
import {
	type CommandShellSetup,
	loadShellStartup,
	replayPrefix,
	SHELL_STARTUP_TIMEOUT_MS,
	ShellStartupFiles,
	type ShellStartupTarget,
} from "../src/core/shell-startup/shell-startup-files.ts";

let sandbox: string;
let home: string;
let bin: string;
let sessionTemp: string;
let savedShell: string | undefined;

beforeEach(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "shell-startup-")));
	home = join(sandbox, "home");
	bin = join(sandbox, "bin");
	sessionTemp = join(sandbox, "session-tmp");
	mkdirSync(home);
	mkdirSync(bin);
	savedShell = process.env.SHELL;
	process.env.SHELL = "/bin/bash";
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

function environment(): NodeJS.ProcessEnv {
	return { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TERM: "dumb", LANG: "C.UTF-8" };
}

/** `~/.bashrc` read by the shell as the user's terminal starts it: through `~/.profile` on a login shell. */
function bashrc(text: string): void {
	writeFileSync(join(home, ".bashrc"), text);
	writeFileSync(join(home, ".profile"), "[ -f ~/.bashrc ] && . ~/.bashrc\n");
}

function startupFiles(enabled = () => true): ShellStartupFiles {
	return new ShellStartupFiles({
		enabled,
		tempDir: () => sessionTemp,
		cwd: () => sandbox,
		env: async () => environment(),
	});
}

/** Run `command` the way the bash tool does: the setup's prefix on its own line, then the command. */
function runWith(
	setup: CommandShellSetup | undefined,
	command: string,
	extra: NodeJS.ProcessEnv = {},
): { output: string; status: number | null } {
	const env = environment();
	setup?.applyEnvironment(env);
	Object.assign(env, extra);
	const script = setup?.prefix === undefined ? command : `${setup.prefix}\n${command}`;
	// Input from /dev/null as the tool gives it: bash reads ~/.bashrc itself when its input is a socket, as Node's pipes are.
	const result = spawnSync("/bin/bash", ["-c", script], {
		env,
		cwd: sandbox,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return { output: `${result.stdout}${result.stderr}`, status: result.status };
}

/** What `bash -i` prints for `probe`, after whatever the system's own startup files print (such as Ubuntu's sudo hint). */
function interactiveOutput(probe: string): string {
	const result = spawnSync("/bin/bash", ["-i", "-c", `builtin printf '%s\\n' __probe_start__; ${probe}`], {
		env: environment(),
		cwd: sandbox,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return result.stdout.slice(result.stdout.indexOf("__probe_start__\n") + "__probe_start__\n".length);
}

const bash: ShellStartupTarget = { family: "bash", source: "/bin/bash", runner: "bash", runnerPath: "/bin/bash" };

describe.runIf(process.platform !== "win32")("bash startup files", () => {
	test("the python heredoc from the report runs through the alias in ~/.bash_aliases", async () => {
		executable(join(bin, "python3"), '#!/bin/sh\necho "python3 read:"; cat\n');
		writeFileSync(join(home, ".bash_aliases"), "alias python=python3\n");
		bashrc("[ -f ~/.bash_aliases ] && . ~/.bash_aliases\n");
		const command = "python - <<'PY'\nprint('hi')\nPY";

		const loaded = await loadShellStartup(bash, { dir: sessionTemp, cwd: sandbox, env: environment() });
		const env = environment();
		const result = spawnSync("/bin/bash", ["-c", `${replayPrefix("bash", loaded.replayFile)}\n${command}`], {
			env,
			cwd: sandbox,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});

		assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
		assert.equal(`${result.stdout}${result.stderr}`, "python3 read:\nprint('hi')\n");
	});

	test("a function, a PATH directory and an extglob option from ~/.bashrc work in commands", async () => {
		mkdirSync(join(home, "tools"));
		executable(join(home, "tools", "from-rc-path"), "#!/bin/sh\necho found on the rc PATH\n");
		bashrc(
			[
				"shopt -s extglob",
				'greet() { echo "hello $1"; }',
				"is_number() { [[ $1 == +([0-9]) ]]; }",
				'export PATH="$HOME/tools:$PATH"',
				"",
			].join("\n"),
		);
		const files = startupFiles();

		const setup = await files.prepare("bash", undefined);
		const result = runWith(setup, "greet you && from-rc-path && is_number 42 && echo 42 is a number");

		assert.equal(result.output, "hello you\nfound on the rc PATH\n42 is a number\n");
		await files.dispose();
	});

	test("names resolve as in the interactive shell: alias before function before builtin before PATH", async () => {
		executable(join(bin, "tool"), "#!/bin/sh\necho tool on PATH\n");
		bashrc(
			[
				"both() { echo function loses; }",
				"alias both='echo alias wins'",
				"tool() { echo function before PATH; }",
				"alias chain='greet '",
				"greet() { echo hello; }",
				"enable -n echo",
				"",
			].join("\n"),
		);
		const names = ["both", "tool", "chain", "greet", "echo", "printf"];
		const interactive = interactiveOutput(names.map((name) => `type ${name}`).join("; "));
		assert.match(interactive, /chain is aliased to `greet '/);
		const files = startupFiles();

		const replayed = runWith(await files.prepare("bash", undefined), names.map((name) => `type ${name}`).join("; "));

		assert.equal(replayed.output, interactive);
		await files.dispose();
	});

	test("variables the startup files export reach commands, so functions that need them work", async () => {
		mkdirSync(join(home, "t", "bin"), { recursive: true });
		executable(join(home, "t", "bin", "tool"), '#!/bin/sh\necho "tool ran in $(basename "$PWD")"\n');
		mkdirSync(join(sandbox, "project"));
		bashrc(
			[
				'export TOOL_HOME="$HOME/t"',
				'tool() { "$TOOL_HOME/bin/tool" "$@"; }',
				// Like fnm's `cd` wrapper: it fails when the variable its setup exported is missing.
				'tool_cd() { builtin cd "$@" && [ -n "$TOOL_HOME" ]; }',
				"alias cd=tool_cd",
				"export ATOMIC_SESSION_ID=from-rc",
				"export OPENAI_API_KEY=from-rc",
				"unset DROPPED_BY_RC",
				"",
			].join("\n"),
		);
		const started = () => ({ ...environment(), ATOMIC_SESSION_ID: "session", DROPPED_BY_RC: "1" });
		const files = new ShellStartupFiles({
			enabled: () => true,
			tempDir: () => sessionTemp,
			cwd: () => sandbox,
			env: async () => started(),
		});
		const setup = await files.prepare("bash", undefined);
		const env = started();
		setup?.applyEnvironment(env);

		const result = spawnSync(
			"/bin/bash",
			[
				"-c",
				`${setup?.prefix}\ncd project && tool && echo "$ATOMIC_SESSION_ID \${DROPPED_BY_RC-unset} \${OPENAI_API_KEY-none}"`,
			],
			{ env, cwd: sandbox, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);

		assert.equal(`${result.stdout}${result.stderr}`, "tool ran in project\nsession unset none\n");
		await files.dispose();
	});

	test("variables that describe the terminal's own shell, Atomic's own and providers' credentials keep the command's values", async () => {
		const kept = [
			"PSModulePath",
			"OLDPWD",
			"SHLVL",
			"PS1",
			"PS2",
			"PS3",
			"PS4",
			"PROMPT",
			"RPROMPT",
			"PROMPT_COMMAND",
			"HISTFILE",
			"HISTSIZE",
			"HISTFILESIZE",
			"HISTCONTROL",
			"HISTIGNORE",
			"HISTTIMEFORMAT",
			"SAVEHIST",
			"COLUMNS",
			"LINES",
			"TERM",
			"ZDOTDIR",
			"BASH_ENV",
			"ENV",
			"ATOMIC_EXAMPLE",
			"PI_EXAMPLE",
			"OPENAI_API_KEY",
			"openai_api_key",
			"ANTHROPIC_AUTH_TOKEN",
			"EXAMPLE_OAUTH_TOKEN",
			"AWS_WEB_IDENTITY_TOKEN_FILE",
			"EXAMPLE_AUTHORIZATION_TOKEN",
			"HF_TOKEN",
			"COPILOT_GITHUB_TOKEN",
			"GOOGLE_APPLICATION_CREDENTIALS",
			"AWS_ACCESS_KEY_ID",
			"AWS_SECRET_ACCESS_KEY",
			"AWS_SESSION_TOKEN",
			"AWS_BEARER_TOKEN_BEDROCK",
		];
		const carried = ["EXAMPLE_SETTING", "EXAMPLE_API_KEYS", "HF_TOKEN_CACHE", "MY_HF_TOKEN", "ATOMICITY", "PIPELINE"];
		bashrc(`${[...kept, ...carried].map((name) => `export ${name}=from-rc`).join("\n")}\n`);
		const started = () => ({
			...environment(),
			...Object.fromEntries([...kept, ...carried].map((name) => [name, "from-atomic"])),
		});
		const files = new ShellStartupFiles({
			enabled: () => true,
			tempDir: () => sessionTemp,
			cwd: () => sandbox,
			env: async () => started(),
		});
		const setup = await files.prepare("bash", undefined);
		const env: NodeJS.ProcessEnv = started();
		setup?.applyEnvironment(env);

		for (const name of kept) assert.equal(env[name], "from-atomic", name);
		for (const name of carried) assert.equal(env[name], "from-rc", name);
		await files.dispose();
	});

	test("shell options a startup file exports don't turn on tracing in commands", async () => {
		bashrc("set -x\nshopt -s nullglob\nexport SHELLOPTS BASHOPTS\nalias hi='echo hi'\n");
		const files = startupFiles();

		const result = runWith(await files.prepare("bash", undefined), "hi; echo *.none");

		assert.equal(result.output, "hi\n\n");
		await files.dispose();
	});

	test("an alias for another startup-file function says that function is missing there too, and what works", async () => {
		bashrc("greet() { echo hi; }\nalias gg=greet\n");
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const lines = await setup!.explain("timeout 5 gg", "timeout: failed to execute process\n", 127);

		assert.equal(
			lines[0],
			"`gg` is an alias for `greet`, which is also defined only in your interactive shell; aliases expand only at the start of a command the shell reads, not after `sudo`, `xargs` or `timeout`, or in a new shell, and the shell that couldn't find `gg` doesn't have `greet` either. Run `gg` as its own command, where Atomic loads your startup files.",
		);
		await files.dispose();
	});

	test("an alias value that could carry a credential stays out of the line that explains it", async () => {
		const fakeToken = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
		bashrc(`alias deploy='curl -H X-Token:${fakeToken}'\n`);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const result = runWith(setup, "timeout 2 deploy");
		const lines = await setup!.explain("timeout 2 deploy", result.output, result.status ?? 0);

		assert.match(lines[0] ?? "", /^`deploy` is an alias in your interactive shell;.*Run `alias deploy`/);
		assert.doesNotMatch(lines.join("\n"), /ghp_|X-Token/);
		await files.dispose();
	});

	test("a function defined while extglob was on exists after the startup files turn extglob off, as in the terminal", async () => {
		bashrc("shopt -s extglob\nx() { case $1 in @(a|b)) echo ab;; esac; }\nshopt -u extglob\n");
		const probe = "x a; type -t x; shopt -q extglob && echo on || echo off";
		const interactive = interactiveOutput(probe);
		const files = startupFiles();

		const result = runWith(await files.prepare("bash", undefined), probe);

		assert.equal(result.output, "function\noff\n");
		assert.equal(result.output, interactive);
		await files.dispose();
	});

	test("functions only complete -F names are left out of commands, and every other function stays", async () => {
		bashrc(
			[
				"_comp_helper() { echo helper; }",
				"_mycomp() { _comp_helper; }",
				"complete -F _mycomp mytool",
				"_used_helper() { echo used; }",
				"wrapper() { _used_helper; }",
				// An ordinary helper called by a computed name: no completion reaches it, so it stays.
				"_x_helper() { echo computed; }",
				`pick() { "_$\{1}_helper"; }`,
				"",
			].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const result = runWith(setup, "wrapper; pick x; type -t _comp_helper; type -t _mycomp || echo left-out");
		const lines = await setup!.explain("timeout 2 _mycomp", "bash: _mycomp: command not found\n", 127);

		assert.equal(result.output, "used\ncomputed\nfunction\nleft-out\n");
		assert.match(lines[0] ?? "", /^`_mycomp` is a completion function in your interactive shell;/);
		await files.dispose();
	});

	test("a command whose Tab completion calls it stays, and only the completion function is left out", async () => {
		// As nvm's and pyenv's completions do: `__nvm` calls `nvm`, `_pyenv` calls `pyenv`.
		bashrc(
			["mytool() { echo mytool-ran; }", "_mytool() { mytool list; }", "complete -F _mytool mytool", ""].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const result = runWith(setup, "mytool; type -t _mytool || echo left-out");
		const lines = await setup!.explain(
			"timeout 2 mytool",
			"timeout: failed to run command 'mytool': No such file or directory\n",
			127,
		);

		assert.equal(result.output, "mytool-ran\nleft-out\n");
		assert.match(lines[0] ?? "", /^`mytool` is a function in your interactive shell;/);
		await files.dispose();
	});

	test("a helper called by a computed name loads on its first call, with the output and exit code of its own body", async () => {
		bashrc(['_x_helper() { echo computed "$@"; return 3; }', `pick() { "_$\{1}_helper" "$\{@:2}"; }`, ""].join("\n"));
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);
		const probe = 'pick x a b; echo "status $?"';

		const result = runWith(setup, probe);

		assert.equal(result.output, "computed a b\nstatus 3\n");
		assert.equal(result.output, interactiveOutput(probe));
		await files.dispose();
	});

	test("the first call of a helper defines every deferred helper, once, and nothing an alias or a command names is deferred", async () => {
		bashrc(
			[
				"_a() { echo a; }",
				"_b() { echo b; }",
				'run() { "_$1"; }',
				"_named() { echo named; }",
				"uses() { _named; }",
				"_aliased() { echo aliased; }",
				"alias al=_aliased",
				"",
			].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);
		const deferred = (name: string) => `declare -f ${name} | grep -c __atomic_load_functions`;

		const result = runWith(
			setup,
			[
				deferred("_b"),
				deferred("_named"),
				deferred("_aliased"),
				"run a",
				deferred("_b"),
				"declare -F __atomic_load_functions || echo loader-gone",
				"run b",
			].join("; "),
		);

		assert.equal(result.output, "1\n0\n0\na\n0\nloader-gone\nb\n");
		await files.dispose();
	});

	test("a deferred helper loads under set -u with extglob already on, and a startup function named like the loader changes nothing", async () => {
		bashrc(
			[
				"shopt -s extglob",
				"_a() { echo a; }",
				'run() { "_$1"; }',
				"__atomic_load_functions() { echo not-atomic; }",
				"",
			].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const result = runWith(setup, 'FUNCNEST=20; set -u; run a; echo "status $?"');
		const probe = "__atomic_load_functions; run a; __atomic_load_functions";
		const theirs = runWith(setup, probe);

		assert.equal(result.output, "a\nstatus 0\n");
		assert.equal(theirs.output, "not-atomic\na\nnot-atomic\n");
		assert.equal(theirs.output, interactiveOutput(probe));
		await files.dispose();
	});

	test("a helper that reads its caller's name from FUNCNAME is defined up front, as oh-my-bash's delayed aliases need", async () => {
		bashrc(
			[
				// As oh-my-bash's _omb_util_alias_delayed__init: it redefines the function that called it.
				`_delayed() { local name=$\{FUNCNAME[1]}; eval "function $name { echo \\"$name ran\\"; }"; "$name"; }`,
				"_init_a() { _delayed; }",
				"_init_b() { _delayed; }",
				"alias a=_init_a",
				"alias b=_init_b",
				"",
			].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const result = runWith(setup, "a; b");

		assert.equal(result.output, "_init_a ran\n_init_b ran\n");
		assert.equal(result.output, interactiveOutput("a; b"));
		await files.dispose();
	});

	test("a helper that calls a call-stack reader by name is defined up front too, so the reader sees its real callers", async () => {
		bashrc(
			[`_leaf() { echo "$\{FUNCNAME[2]}"; }`, "_outer() { _leaf; }", "_top() { _outer; }", "alias t=_top", ""].join(
				"\n",
			),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const result = runWith(setup, "t");

		assert.equal(result.output, "_top\n");
		assert.equal(result.output, interactiveOutput("t"));
		await files.dispose();
	});

	test("an error bash reports inside a startup-file function names none of Atomic's files", async () => {
		// nvm's README recipe for `cd`: every failing `cd` in a command runs the user's function.
		bashrc(
			[
				'cdnvm() { builtin cd "$@" || return $?; }',
				"alias cd=cdnvm",
				"_open_helper() { builtin cd /nonexistent-from-helper; }",
				`open() { "_$\{1}_helper"; }`,
				"",
			].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const result = runWith(setup, "cd /nonexistent-dir; open open; builtin cd /nonexistent-plain");

		// bash starts each message with the file the running function came from, or with its own name (`/bin/bash`, or
		// `environment` in bash 5.1 and 5.2) for a function that came from no file.
		assert.ok(!result.output.includes(sessionTemp), result.output);
		assert.equal(
			result.output.replace(/^[^\n]*?: line \d+: /gm, ""),
			[
				"cd: /nonexistent-dir: No such file or directory",
				"cd: /nonexistent-from-helper: No such file or directory",
				"cd: /nonexistent-plain: No such file or directory",
				"",
			].join("\n"),
		);
		await files.dispose();
	});

	test("a deferred helper whose definitions are gone fails once, without calling itself again", async () => {
		// Without the system's own handler (Ubuntu's /etc/bash.bashrc defines one), so bash's message is the same everywhere.
		bashrc(["unset -f command_not_found_handle", "_a() { echo a; }", 'run() { "_$1"; }', ""].join("\n"));
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);
		for (const name of readdirSync(sessionTemp))
			if (name.startsWith("shell-startup-functions.sh")) rmSync(join(sessionTemp, name));

		const result = runWith(setup, 'run a; echo "status $?"; run a; echo "status $?"');

		assert.match(result.output, /^status 1\nstatus 127\n.+: line \d+: __atomic_load_functions: command not found\n$/);
		assert.ok(!result.output.includes(sessionTemp), result.output);
		await files.dispose();
	});

	// root reads a file whatever its mode.
	test.skipIf(process.getuid?.() === 0)(
		"a deferred helper whose definitions can't be read fails once, without calling itself again",
		async () => {
			bashrc(["unset -f command_not_found_handle", "_a() { echo a; }", 'run() { "_$1"; }', ""].join("\n"));
			const files = startupFiles();
			const setup = await files.prepare("bash", undefined);
			for (const name of readdirSync(sessionTemp))
				if (name.startsWith("shell-startup-functions.sh")) chmodSync(join(sessionTemp, name), 0o000);

			const result = runWith(setup, 'run a; echo "status $?"; run a; echo "status $?"');

			assert.match(
				result.output,
				/^status 1\nstatus 127\n.+: line \d+: __atomic_load_functions: command not found\n$/,
			);
			await files.dispose();
		},
	);

	test("startup files' own shopt, unset and . functions don't stop their definitions from loading or print into commands", async () => {
		bashrc(
			[
				"shopt -s nullglob",
				"shopt() { echo USER-SHOPT; }",
				"unset() { echo USER-UNSET; }",
				".() { echo USER-DOT; }",
				"alias hi='echo hi'",
				'_h_helper() { echo "deferred ran"; }',
				'run() { "_$1_helper"; }',
				"",
			].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const result = runWith(setup, "hi; run h");

		assert.equal(setup?.notice, undefined);
		assert.equal(result.output, "hi\ndeferred ran\n");
		await files.dispose();
	});

	test("a command traced from its first line traces none of the definitions it loads, and stays traced", async () => {
		bashrc(
			[
				"unset -f command_not_found_handle",
				"alias quiet='echo ALIAS-MARKER'",
				"never() { echo TOP-MARKER; }",
				'_h_helper() { echo "deferred ran"; }',
				"_unused_helper() { echo DEFERRED-MARKER; }",
				'run() { "_$1_helper"; }',
				"",
			].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);
		const env = environment();
		setup?.applyEnvironment(env);
		// The trace goes to stdout, past the stderr each load silences.
		Object.assign(env, { SHELLOPTS: "xtrace", BASH_XTRACEFD: "1" });

		const result = spawnSync("/bin/bash", ["-c", `${setup?.prefix}\ntrue; run h`], {
			env,
			cwd: sandbox,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});

		assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
		for (const marker of ["ALIAS-MARKER", "TOP-MARKER", "DEFERRED-MARKER"])
			assert.ok(!result.stdout.includes(marker), `${marker} traced:\n${result.stdout}`);
		assert.match(result.stdout, /^\+ true$/m);
		assert.match(result.stdout, /^deferred ran$/m);
		assert.match(result.stdout, /^\++ echo 'deferred ran'$/m);
		// The loader's own steps stay out of the trace too: only the stub's call, the test and `set +x` that stop tracing.
		for (const step of ["_ran=1", "unset -f", "builtin eval", "[[ 0 == 0 ]]"])
			assert.ok(!result.stdout.includes(step), `${step} traced:\n${result.stdout}`);
		await files.dispose();
	});

	test("a `set` function of the startup files doesn't keep a traced command tracing what it loads", async () => {
		bashrc(
			[
				"set() { :; }",
				'_h_helper() { echo "deferred ran"; }',
				"_unused_helper() { echo DEFERRED-MARKER; }",
				'run() { "_$1_helper"; }',
				"",
			].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);
		const env = environment();
		setup?.applyEnvironment(env);
		Object.assign(env, { SHELLOPTS: "xtrace", BASH_XTRACEFD: "1" });

		const result = spawnSync("/bin/bash", ["-c", `${setup?.prefix}\nrun h`], {
			env,
			cwd: sandbox,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});

		assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
		assert.ok(!result.stdout.includes("DEFERRED-MARKER"), result.stdout);
		assert.match(result.stdout, /^deferred ran$/m);
		await files.dispose();
	});

	test("a traced command whose `builtin` can't stop tracing loads no deferred definitions", async () => {
		bashrc(
			[
				'_h_helper() { echo "deferred ran"; }',
				"_unused_helper() { echo DEFERRED-MARKER; }",
				'run() { "_$1_helper"; }',
				"",
			].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);
		const env = environment();
		setup?.applyEnvironment(env);
		// The trace goes to stdout, past the stderr each load silences.
		env.BASH_XTRACEFD = "1";

		const result = spawnSync(
			"/bin/bash",
			["-c", `${setup?.prefix}\nbuiltin() { :; }; set -x; run h; echo "status $?"`],
			{ env, cwd: sandbox, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);

		assert.ok(!`${result.stdout}${result.stderr}`.includes("DEFERRED-MARKER"), result.stderr);
		assert.ok(!result.stdout.includes("deferred ran"), result.stdout);
		assert.match(result.stdout, /^status 1$/m);
		await files.dispose();
	});

	test("a command under set -u whose `builtin` does nothing gets a failed helper call, not a stopped shell", async () => {
		bashrc(['_h_helper() { echo "deferred ran"; }', 'run() { "_$1_helper"; }', ""].join("\n"));
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const result = runWith(setup, 'set -u; builtin() { :; }; run h; echo "status $?"');

		assert.equal(result.output, "status 1\n");
		await files.dispose();
	});

	test("a `builtin` function that passes its arguments on still runs a helper on its first call", async () => {
		const wrapper = 'builtin() { command builtin "$@"; }';
		const helpers = ['_h_helper() { echo "deferred ran"; }', 'run() { "_$1_helper"; }', ""];
		bashrc(helpers.join("\n"));
		const plain = startupFiles();
		const plainSetup = await plain.prepare("bash", undefined);
		bashrc([wrapper, ...helpers].join("\n"));
		const wrapped = startupFiles();
		const wrappedSetup = await wrapped.prepare("bash", undefined);

		const fromCommand = runWith(plainSetup, `${wrapper}; run h; echo "status $?"`);
		const fromStartupFiles = runWith(wrappedSetup, 'run h; echo "status $?"');

		assert.equal(fromCommand.output, "deferred ran\nstatus 0\n");
		assert.equal(fromStartupFiles.output, "deferred ran\nstatus 0\n");
		await plain.dispose();
		await wrapped.dispose();
	});

	test("a command whose `builtin` only prints its arguments never gets the text of the deferred definitions", async () => {
		bashrc(
			[
				'_h_helper() { echo "deferred ran"; }',
				"_unused_helper() { echo DEFERRED-MARKER; }",
				'run() { "_$1_helper"; }',
				"",
			].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const result = runWith(setup, 'builtin() { echo "builtin $*"; }; run h; echo "status $?"');

		assert.ok(!result.output.includes("DEFERRED-MARKER"), result.output);
		assert.match(result.output, /^status 1$/m);
		await files.dispose();
	});

	test("a `builtin` function from the environment that prints its arguments never gets the text of the replay", async () => {
		bashrc(["alias quiet='echo ALIAS-MARKER'", "never() { echo TOP-MARKER; }", ""].join("\n"));
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);
		const env = environment();
		setup?.applyEnvironment(env);
		env["BASH_FUNC_builtin%%"] = '() { echo "builtin $*"; }';

		const result = spawnSync("/bin/bash", ["-c", `${setup?.prefix}\necho done`], {
			env,
			cwd: sandbox,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});

		const output = `${result.stdout}${result.stderr}`;
		for (const marker of ["ALIAS-MARKER", "TOP-MARKER"]) assert.ok(!output.includes(marker), output);
		assert.match(result.stdout, /^done$/m);
		await files.dispose();
	});

	test("startup files that disable eval keep it disabled, and their helpers still load on first call", async () => {
		bashrc(['_h_helper() { echo "deferred ran"; }', 'run() { "_$1_helper"; }', "enable -n eval", ""].join("\n"));
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const result = runWith(setup, "run h; enable -n");

		assert.equal(setup?.notice, undefined);
		assert.equal(result.output, "deferred ran\nenable -n eval\n");
		await files.dispose();
	});

	test("a command whose shell has eval disabled, by BASH_ENV or by the command itself, still gets every definition", async () => {
		bashrc(
			[
				"alias hi='echo hi'",
				'own() { echo "own ran"; }',
				'_h_helper() { echo "deferred ran"; }',
				'run() { "_$1_helper"; }',
				"",
			].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);
		const bashEnv = join(sandbox, "bash-env.sh");
		writeFileSync(bashEnv, "enable -n eval\n");

		const fromBashEnv = runWith(setup, "hi; own; run h", { BASH_ENV: bashEnv });
		const fromCommand = runWith(setup, "enable -n eval; run h");

		assert.equal(fromBashEnv.output, "hi\nown ran\ndeferred ran\n");
		assert.equal(fromCommand.output, "deferred ran\n");
		await files.dispose();
	});

	test("a `builtin` function that passes its arguments on never gets the text, even with `declare` disabled, FUNCNAME unset or a read-only check", async () => {
		bashrc(
			[
				"alias hi='echo hi'",
				"never() { echo TOP-MARKER; }",
				'_h_helper() { echo "deferred ran"; }',
				"_unused_helper() { echo DEFERRED-MARKER; }",
				'run() { "_$1_helper"; }',
				"",
			].join("\n"),
		);
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);
		const noDeclare = join(sandbox, "no-declare.sh");
		writeFileSync(noDeclare, "enable -n declare\n");
		const noFuncname = join(sandbox, "no-funcname.sh");
		writeFileSync(noFuncname, "unset FUNCNAME\n");
		const forward = '() { echo "builtin $*"; command builtin "$@"; }';
		// A read-only function with the check's name, which says yes without checking anything.
		const check = setup?.prefix?.match(/__atomic_eval_check_[0-9a-f]+/)?.[0];
		assert.ok(check !== undefined, setup?.prefix);
		const fakeCheck = join(sandbox, "fake-check.sh");
		writeFileSync(fakeCheck, `${check}() { return 0; }; readonly -f ${check}\n`);

		const results = [
			runWith(setup, "hi", { BASH_ENV: noDeclare, "BASH_FUNC_builtin%%": forward }),
			runWith(setup, "hi", { BASH_ENV: noFuncname, "BASH_FUNC_builtin%%": forward }),
			runWith(setup, "hi", { BASH_ENV: fakeCheck, "BASH_FUNC_builtin%%": forward }),
			runWith(setup, `enable -n declare; builtin${forward}; run h`),
			runWith(setup, `unset FUNCNAME; builtin${forward}; run h`),
		];

		for (const result of results)
			for (const marker of ["TOP-MARKER", "DEFERRED-MARKER"])
				assert.ok(!result.output.includes(marker), result.output);
		assert.match(results[0].output, /^hi$/m);
		assert.match(results[1].output, /^hi$/m);
		assert.match(results[2].output, /^hi$/m);
		await files.dispose();
	});

	test("a command keeps its own variables, and its own functions, that share a name with what the load uses", async () => {
		bashrc("alias hi='echo hi'\n");
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);
		const bashEnv = join(sandbox, "bash-env.sh");
		writeFileSync(bashEnv, "__atomic_eval_check() { echo own-check; }\n");

		const result = runWith(setup, 'hi; echo "$__atomic_read $__atomic_trace"; __atomic_eval_check', {
			__atomic_read: "kept-read",
			__atomic_trace: "kept-trace",
			BASH_ENV: bashEnv,
		});

		assert.equal(result.output, "hi\nkept-read kept-trace\nown-check\n");
		await files.dispose();
	});

	test("what startup files print never reaches a command's output", async () => {
		bashrc('echo "rc stdout SECRET-MARKER"\necho "rc stderr SECRET-MARKER" >&2\nalias hi="echo hi"\n');
		const files = startupFiles();

		const result = runWith(await files.prepare("bash", undefined), "hi");

		assert.equal(result.output, "hi\n");
		await files.dispose();
	});

	test("startup files that read input, the terminal or write history neither wait nor change history", async () => {
		writeFileSync(join(home, ".bash_history"), "earlier command\n");
		bashrc(
			[
				"HISTFILE=~/.bash_history",
				"read -r answer",
				"read -r password < /dev/tty",
				'alias after="echo still loaded"',
				"",
			].join("\n"),
		);
		const files = startupFiles();

		const result = runWith(await files.prepare("bash", undefined), "after");

		assert.equal(result.output, "still loaded\n");
		assert.equal(readFileSync(join(home, ".bash_history"), "utf8"), "earlier command\n");
		await files.dispose();
	});

	test(
		"startup files that never finish leave commands as they were, with one notice",
		async () => {
			bashrc("alias late='echo late'\nsleep 600\n");
			const files = startupFiles();
			const started = Date.now();

			const first = await files.prepare("bash", undefined);
			const second = await files.prepare("bash", undefined);

			assert.ok(Date.now() - started < SHELL_STARTUP_TIMEOUT_MS + 5_000);
			assert.equal(first?.prefix, undefined);
			assert.match(
				first?.notice ?? "",
				/^Note: commands run without the aliases, functions and PATH from your bash startup files because bash took longer than 10 seconds to start\. To fix this, see https:\/\/docs\.bastani\.ai\/shell-aliases#troubleshooting\.$/,
			);
			assert.equal(second, undefined);
			assert.equal(runWith(first, "echo plain").output, "plain\n");
			await files.dispose();
		},
		SHELL_STARTUP_TIMEOUT_MS * 3,
	);

	test("with the setting off nothing is read and commands run as before", async () => {
		bashrc("alias hi='echo hi'\n");
		const files = startupFiles(() => false);

		assert.equal(await files.prepare("bash", undefined), undefined);
		assert.equal(existsSync(sessionTemp), false);
		await files.dispose();
	});

	test("a command that runs without the startup files while loading is on gets one note saying why", async () => {
		bashrc("alias hi='echo hi'\n");
		const withSh = startupFiles();
		const missingShell = startupFiles();
		const closed = startupFiles();
		await closed.dispose();

		const reasons = [
			await withSh.prepare("bash", "/bin/sh"),
			await missingShell.prepare("bash", join(sandbox, "no-such-bash")),
			await closed.prepare("bash", undefined),
		].map((setup) => setup?.notice);
		const again = [
			await withSh.prepare("bash", "/bin/sh"),
			await missingShell.prepare("bash", join(sandbox, "no-such-bash")),
			await closed.prepare("bash", undefined),
		];

		assert.deepEqual(reasons, [
			"Note: commands run without the aliases, functions and PATH from your shell's startup files because they run in sh, and Atomic loads startup files only for bash and zsh. To fix this, see https://docs.bastani.ai/shell-aliases#troubleshooting.",
			"Note: commands run without the aliases, functions and PATH from your shell's startup files because Atomic couldn't find the shell that runs commands. To fix this, see https://docs.bastani.ai/shell-aliases#troubleshooting.",
			"Note: commands run without the aliases, functions and PATH from your shell's startup files because this session has closed. To fix this, see https://docs.bastani.ai/shell-aliases#troubleshooting.",
		]);
		assert.deepEqual(again, [undefined, undefined, undefined]);
		// Once per shell, as for a load that fails: the PowerShell tool's first command gets its own note.
		assert.match(
			(await closed.prepare("powershell", undefined))?.notice ?? "",
			/your PowerShell profile because this session has closed\./,
		);
		assert.equal(await closed.prepare("powershell", undefined), undefined);
		await withSh.dispose();
		await missingShell.dispose();
	});

	test("the files are owner-only and the session's close deletes them", async () => {
		bashrc("alias hi='echo hi'\n");
		const files = startupFiles();
		await files.prepare("bash", undefined);
		const written = readdirSync(sessionTemp);

		assert.ok(written.length > 0);
		for (const name of written) assert.equal(statSync(join(sessionTemp, name)).mode & 0o777, 0o600);
		await files.dispose();
		assert.deepEqual(readdirSync(sessionTemp), []);
	});

	test("a name used where aliases don't apply gets a line saying what it stands for", async () => {
		executable(join(bin, "test-python3"), "#!/bin/sh\necho test-python3\n");
		// A name no system has, so the timeout fails here as it would on a machine without python.
		bashrc('alias testpy=test-python3\nmkcd() { mkdir -p "$1" && cd "$1"; }\nalias deploy=\'TOKEN=abc ./deploy\'\n');
		const files = startupFiles();
		const setup = await files.prepare("bash", undefined);

		const result = runWith(setup, "timeout 5 testpy -V");
		const lines = await setup!.explain("timeout 5 testpy -V", result.output, result.status ?? 0);
		const functionLines = await setup!.explain(
			"echo x | xargs mkcd",
			"xargs: mkcd: No such file or directory\n",
			127,
		);
		const hidden = await setup!.explain("sudo deploy", "sudo: deploy: command not found\n", 127);
		const viaSudo = await setup!.explain("sudo -n testpy --version", "sudo: testpy: command not found\n", 1);

		assert.equal(result.status, 127);
		assert.match(
			lines[0] ?? "",
			/^`testpy` is an alias for `test-python3` in your interactive shell; .* run `test-python3` there instead\.$/,
		);
		assert.deepEqual(viaSudo, lines);
		assert.match(functionLines[0] ?? "", /^`mkcd` is a function in your interactive shell;/);
		assert.doesNotMatch(hidden.join("\n"), /TOKEN|abc/);
		assert.match(hidden[0] ?? "", /^`deploy` is an alias in your interactive shell;.*Run `alias deploy`/);
		assert.deepEqual(await setup!.explain("nosuch", "bash: line 1: nosuch: command not found\n", 127), []);
		await files.dispose();
	});

	test("RHEL's prompting aliases are left out with one note, and other aliases stay", async () => {
		bashrc(
			[
				// root's ~/.bashrc on RHEL, Rocky and Fedora
				"alias rm='rm -i'",
				"alias cp='cp -i'",
				"alias mv='mv -i'",
				"alias ln='ln -i'",
				"alias ll='ls -l'",
				"alias del='rm -I --'",
				"",
			].join("\n"),
		);
		writeFileSync(join(sandbox, "a.txt"), "a");
		writeFileSync(join(sandbox, "b.txt"), "b");
		const files = startupFiles();

		const first = await files.prepare("bash", undefined);
		const second = await files.prepare("bash", undefined);
		const result = runWith(first, "cp a.txt b.txt && rm a.txt && type -t ll && type -t rm");

		assert.equal(
			first?.notice,
			"Note: Atomic skipped these aliases from your bash startup files because they would prompt and commands can't answer: cp='cp -i', del='rm -I --', ln='ln -i', mv='mv -i', rm='rm -i'.",
		);
		assert.equal(second?.notice, undefined);
		assert.equal(result.output, "alias\nfile\n");
		assert.equal(existsSync(join(sandbox, "a.txt")), false);
		assert.equal(readFileSync(join(sandbox, "b.txt"), "utf8"), "a");
		await files.dispose();
	});

	test("functions from version managers find the variables their setup exported", async () => {
		mkdirSync(join(home, "conda", "bin"), { recursive: true });
		executable(join(home, "conda", "bin", "conda"), '#!/bin/sh\necho "conda $*"\n');
		mkdirSync(join(sandbox, "jsproject"));
		bashrc(
			[
				// The shapes `fnm env --use-on-cd`, nvm.sh, `conda init` and `mise activate` leave behind.
				'export FNM_MULTISHELL_PATH="$HOME/fnm_multishells/1"',
				'__fnm_use_if_file_found() { [ -n "$FNM_MULTISHELL_PATH" ] || { echo "fnm env missing" >&2; return 1; }; }',
				'__fnmcd() { \\cd "$@" || return $?; __fnm_use_if_file_found; }',
				"alias cd=__fnmcd",
				'export NVM_DIR="$HOME/.nvm"',
				`nvm() { [ -n "$NVM_DIR" ] && echo "nvm in \${NVM_DIR##*/}"; }`,
				'export CONDA_EXE="$HOME/conda/bin/conda"',
				'conda() { "$CONDA_EXE" "$@"; }',
				'export __MISE_ORIG_PATH="$PATH"',
				'mise() { [ -n "$__MISE_ORIG_PATH" ] && echo mise ready; }',
				"",
			].join("\n"),
		);
		const files = startupFiles();

		const result = runWith(
			await files.prepare("bash", undefined),
			"cd jsproject && echo in-project && nvm && conda list && mise",
		);

		assert.equal(result.output, "in-project\nnvm in .nvm\nconda list\nmise ready\n");
		await files.dispose();
	});

	test("closing the session stops a load still reading startup files, before or after its shell starts", async () => {
		bashrc('sleep 1\ntouch "$HOME/still-ran"\n');
		const closedEarly = startupFiles();
		const early = closedEarly.prepare("bash", undefined);
		await closedEarly.dispose();
		const closedLate = startupFiles();
		const late = closedLate.prepare("bash", undefined);
		await new Promise((resolve) => setTimeout(resolve, 300));
		const closing = Date.now();
		await closedLate.dispose();

		assert.match((await early)?.notice ?? "", /because this session has closed\./);
		assert.match((await late)?.notice ?? "", /because this session has closed\./);
		assert.equal((await early)?.prefix, undefined);
		assert.equal((await late)?.prefix, undefined);
		assert.ok(Date.now() - closing < 900);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.equal(existsSync(join(home, "still-ran")), false);
		assert.deepEqual(existsSync(sessionTemp) ? readdirSync(sessionTemp) : [], []);
	});

	test("once closing the session finishes, the shell reading the startup files has stopped and its files are gone", async () => {
		bashrc('echo $$ > "$HOME/rc-pid"\nsleep 8\n');
		const files = startupFiles();
		try {
			const pending = files.prepare("bash", undefined);
			const pid = await vi.waitFor(
				() => {
					const written = Number(readFileSync(join(home, "rc-pid"), "utf8"));
					assert.ok(Number.isInteger(written) && written > 0);
					return written;
				},
				{ timeout: 5000, interval: 20 },
			);

			const closing = Date.now();
			await files.dispose();

			assert.ok(Date.now() - closing < 4000, `closing took ${Date.now() - closing} ms`);
			assert.deepEqual(readdirSync(sessionTemp), []);
			assert.throws(() => process.kill(pid, 0));
			assert.match((await pending)?.notice ?? "", /because this session has closed\./);
		} finally {
			await files.dispose();
		}
	});

	test("a program the startup files start in the background is stopped once they have been read", async () => {
		bashrc('sleep 30 &\necho $! > "$HOME/background-pid"\nalias hi="echo hi"\n');
		const files = startupFiles();
		try {
			const result = runWith(await files.prepare("bash", undefined), "hi");

			assert.equal(result.output, "hi\n");
			const pid = Number(readFileSync(join(home, "background-pid"), "utf8"));
			assert.throws(() => process.kill(pid, 0));
		} finally {
			await files.dispose();
		}
	});

	test("a command cancelled while the startup files load gets nothing at once, and the next command gets them", async () => {
		bashrc('while [ ! -e "$HOME/go" ]; do sleep 0.05; done\nalias hi="echo hi"\n');
		const files = startupFiles();
		try {
			const stillWaiting = () => new Promise((resolve) => setTimeout(() => resolve("still waiting"), 3000));
			const cancelled = new AbortController();
			const first = files.prepare("bash", undefined, cancelled.signal);
			await new Promise((resolve) => setTimeout(resolve, 200));
			cancelled.abort();
			const alreadyCancelled = new AbortController();
			alreadyCancelled.abort();

			assert.equal(await Promise.race([first, stillWaiting()]), undefined);
			assert.equal(
				await Promise.race([files.prepare("bash", undefined, alreadyCancelled.signal), stillWaiting()]),
				undefined,
			);
			writeFileSync(join(home, "go"), "");
			assert.equal(
				runWith(await files.prepare("bash", undefined, new AbortController().signal), "hi").output,
				"hi\n",
			);
		} finally {
			await files.dispose();
		}
	});

	test("commands read the startup files of the login shell in SHELL when it is bash or zsh, and the running bash's otherwise", async () => {
		bashrc(
			'if [ -n "$FROM_LOGIN_SHELL" ]; then alias which-bash="echo login"; else alias which-bash="echo own"; fi\n',
		);
		mkdirSync(join(sandbox, "login"));
		executable(join(sandbox, "login", "bash"), '#!/bin/sh\nFROM_LOGIN_SHELL=1 exec /bin/bash "$@"\n');
		const shells: [string | undefined, string][] = [
			[join(sandbox, "login", "bash"), "login"],
			[undefined, "own"],
			["bash", "own"],
			["/bin/sh", "own"],
			[join(sandbox, "missing", "bash"), "own"],
		];
		for (const [shell, expected] of shells) {
			if (shell === undefined) delete process.env.SHELL;
			else process.env.SHELL = shell;
			const files = startupFiles();
			const result = runWith(await files.prepare("bash", undefined), "which-bash");
			await files.dispose();

			assert.equal(result.output, `${expected}\n`, `SHELL=${shell}`);
		}
	});

	test("startup files that print without end still load", async () => {
		bashrc("head -c 20000000 /dev/zero\nhead -c 20000000 /dev/zero >&2\nalias hi='echo hi'\n");
		const files = startupFiles();

		const result = runWith(await files.prepare("bash", undefined), "hi");

		assert.equal(result.output, "hi\n");
		await files.dispose();
	});
});

test.runIf(process.platform !== "win32")(
	"under Git Bash the recorded PATH order comes back in front of the launcher's directories",
	() => {
		const replay = renderBashReplay(
			{
				family: "bash",
				posixPath: "/c/Users/me/bin:/usr/bin:/c/tools",
				options: [],
				disabledBuiltins: [],
				functions: [],
				aliases: [],
				globalAliases: [],
				suffixAliases: [],
				functionPath: [],
				completionFunctions: [],
				removedAliases: [],
				removedFunctions: [],
				environment: [],
				removedEnvironment: [],
			},
			{ isolate: false },
		);
		// What Git's bin\bash.exe hands bash: its own directories first, then the merged PATH.
		const result = spawnSync("/bin/bash", ["-c", `${replay}\nprintf %s "$PATH"`], {
			env: { PATH: "/mingw64/bin:/usr/bin:/c/Users/me/bin:/c/model/bin" },
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});

		assert.equal(result.stdout, "/c/Users/me/bin:/usr/bin:/mingw64/bin:/c/model/bin");
	},
);

// Git Bash's quoting goes through the replay itself in the Windows session tests.
test.runIf(process.platform !== "win32")("posixQuote keeps every byte of a value", () => {
	for (const value of ["", "plain", "it's", "'", "a\nb", "$HOME `x` \\"]) {
		const result = spawnSync("/bin/sh", ["-c", `printf %s ${posixQuote(value)}`], { encoding: "utf8" });
		assert.equal(result.stdout, value);
	}
});
