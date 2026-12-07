import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "vitest";
import type { ShellDefinitions, ShellFunction } from "../src/core/shell-startup/definitions.ts";
import {
	isPromptingAlias,
	mergePathList,
	renderBashReplay,
	renderZshReplay,
	translateZshAlias,
} from "../src/core/shell-startup/replay.ts";

/**
 * The words a shell lists with `command`, or undefined when that shell isn't installed or doesn't answer in time. The
 * shell reads no startup files, so nothing the machine's own `.zshenv` or `BASH_ENV` prints joins the list.
 */
function shellWords(shell: "bash" | "zsh", command: string): string[] | undefined {
	const env = { ...process.env };
	delete env.BASH_ENV;
	delete env.ENV;
	const args = shell === "zsh" ? ["-f", "-c", command] : ["--noprofile", "--norc", "-c", command];
	const result = spawnSync(shell, args, { encoding: "utf8", env, timeout: 10_000 });
	if (result.error !== undefined || result.status !== 0) return undefined;
	return [...new Set(result.stdout.split("\n").filter((word) => word !== ""))].sort();
}

const bashWords = shellWords("bash", "compgen -b; compgen -k");
// zsh's builtins and reserved words, with the modules that hold `sched`, `zformat`, `zstyle`, `private` and the
// terminal builtins loaded, as they are at a prompt that uses them.
const zshWords = shellWords(
	"zsh",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: zsh's own parameter expansion, run by zsh
	"zmodload zsh/sched zsh/zutil zsh/param/private zsh/terminfo zsh/termcap 2>/dev/null; print -l ${(k)builtins} ${(k)reswords}",
);

const zshFunction: ShellFunction = { name: "zfn", definition: "zfn () {\n\t:\n}" };

describe.runIf(bashWords !== undefined)("a zsh alias named after one of bash's own commands", () => {
	test("is left out when it would run in zsh, for every builtin and reserved word bash has", () => {
		for (const name of bashWords!)
			assert.deepEqual(
				translateZshAlias(name, "zfn", { aliases: [], functions: [zshFunction] }),
				{ kind: "none" },
				name,
			);
	});

	test("an alias with another name still runs the zsh function", () => {
		assert.deepEqual(translateZshAlias("mything", "zfn", { aliases: [], functions: [zshFunction] }), {
			kind: "alias",
			value: "zfn",
		});
	});
});

describe.runIf(bashWords !== undefined && zshWords !== undefined)(
	"a zsh alias that runs a command only zsh has",
	() => {
		/**
		 * zsh words left out on purpose: `which` and `log` name programs bash finds, `nocorrect`, `noglob` and `-` are
		 * precommand modifiers a translation drops, and the completion builtins only work inside a completion function.
		 */
		const notTranslated = new Set(["which", "log", "nocorrect", "noglob", "-"]);

		test("runs through zsh, for every builtin and reserved word bash has no command for", () => {
			const zshOnly = zshWords!.filter(
				(word) => !bashWords!.includes(word) && !notTranslated.has(word) && !/^comp[a-z]+$/.test(word),
			);
			assert.ok(zshOnly.length > 30, zshOnly.join(" "));
			for (const word of zshOnly) assert.deepEqual(translateZshAlias("zz", `${word} x`), { kind: "zsh" }, word);
		});

		test("stays a bash alias when it runs a command bash has", () => {
			assert.deepEqual(translateZshAlias("zz", "echo x"), { kind: "alias", value: "echo x" });
		});
	},
);

describe("translating a zsh alias for bash", () => {
	test("drops zsh's precommand modifiers only at the start, however many blanks follow them", () => {
		assert.deepEqual(translateZshAlias("cp", "nocorrect  cp"), { kind: "alias", value: "cp" });
		assert.deepEqual(translateZshAlias("gs", "noglob nocorrect git status"), { kind: "alias", value: "git status" });
		assert.deepEqual(translateZshAlias("e", "echo nocorrect x"), { kind: "alias", value: "echo nocorrect x" });
		assert.deepEqual(translateZshAlias("n", "xnocorrect cp"), { kind: "alias", value: "xnocorrect cp" });
	});

	test("leaves out an alias for a command only zsh has when its name starts or ends with a character bash functions avoid", () => {
		for (const name of ["p!", "!p", "-p"])
			assert.deepEqual(translateZshAlias(name, "print x"), { kind: "none" }, name);
		for (const name of ["p", "p-q", "p.q:r", "_p"])
			assert.deepEqual(translateZshAlias(name, "print x"), { kind: "zsh" }, name);
	});

	test("reads the command from the alias's first word only", () => {
		assert.deepEqual(translateZshAlias("p", ";print x"), { kind: "alias", value: ";print x" });
		assert.deepEqual(translateZshAlias("p", "  print x"), { kind: "zsh" });
	});
});

describe("an alias that would make a command wait for an answer", () => {
	const prompting = [
		"rm -i",
		"cp -i",
		"mv -i",
		"ln -i",
		"rm -I",
		"rm -fi",
		"rm --interactive",
		"rm --interactive=always",
		"rm --interactive=once",
		"\\rm -i",
		"'rm' -i",
		'"cp" -i',
		"/bin/rm -i",
		"r'm' -i",
		'"r"m -i',
		"r\\m -i",
		"rm -'i'",
		"cp '--interactive'",
		String.raw`rm '\-\-' -i`,
		'A="x y" rm -i',
		'echo "a;b" && rm -i',
		"rm 2>&1 -i scratch",
		"rm &>/dev/null -i",
		"rm >|out -i",
		"echo a & rm -i",
		"echo 'answer>'|rm -i scratch",
		String.raw`echo answer\>|rm -i scratch`,
		'echo ">"&& rm -i',
		"echo <in 2>&1 | rm -i",
		"sudo rm -i",
		"doas mv -i",
		"env rm -i",
		"command cp -i",
		"builtin rm -i",
		"exec rm -i",
		"nocorrect rm -i",
		"noglob cp -i",
		"- cp -i",
		"A=1 rm -i",
		"LC_ALL=C rm -i",
		"A=xyz rm -i",
		"A1_b=2 rm -i",
		"  rm   -i  ",
		"echo a; rm -i",
		"echo a && cp -i",
		"false || mv -i",
		"ls | ln -i",
		"echo a\nrm -i",
		"read -r answer",
		"echo x; read",
	];
	const notPrompting = [
		"",
		"rm",
		"rm -rf",
		"rm -f --",
		"rm -- -i",
		"rm --interactive=never",
		"ls -i",
		"grep -i x",
		"A=1",
		"1A=b rm -i",
		"A-b=c rm -i",
		"xsudo rm -i",
		"sudox rm -i",
		"echo rm -i",
		String.raw`printf '%s\n' 'Example; r"m" -i'`,
		"echo 'a && rm -i'",
		String.raw`echo a\; rm -i`,
		"echo >&rm -i",
		"echo 2>&1 rm -i",
	];

	test("is one whose command is rm, cp, mv or ln with -i, -I or --interactive, or read", () => {
		for (const value of prompting) assert.equal(isPromptingAlias(value), true, value);
	});

	test("is not one that only looks similar", () => {
		for (const value of notPrompting) assert.equal(isPromptingAlias(value), false, value);
	});
});

describe("the search path a command gets", () => {
	test("is the recorded entries in order, then the entries only the command's own list has, each once", () => {
		assert.equal(
			mergePathList("/home/me/bin:/usr/bin", "/usr/bin:/atomic/bin", ":", false),
			"/home/me/bin:/usr/bin:/atomic/bin",
		);
		assert.equal(mergePathList("/a:/b:/a", "/b:/c:/c", ":", false), "/a:/b:/c");
		assert.equal(mergePathList("/a", undefined, ":", false), "/a");
	});

	test("is the command's own list when nothing was recorded, so no empty entry adds the current folder", () => {
		assert.equal(mergePathList("", "/usr/bin", ":", false), "/usr/bin");
		assert.equal(mergePathList(undefined, "/usr/bin", ":", false), "/usr/bin");
		assert.equal(mergePathList(undefined, undefined, ":", false), undefined);
	});

	test("matches Windows entries whatever their case, keeping the first spelling", () => {
		assert.equal(
			mergePathList("C:\\Tools;c:\\bin", "c:\\tools;C:\\Windows", ";", true),
			"C:\\Tools;c:\\bin;C:\\Windows",
		);
		assert.equal(mergePathList("/A", "/a", ":", false), "/A:/a");
	});
});

/** Definitions with nothing in them but `options`, as a capture from `family` records them. */
function withOptions(family: "bash" | "zsh", options: ShellDefinitions["options"]): ShellDefinitions {
	return {
		family,
		options,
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
	};
}

const bashOptions = shellWords("bash", 'shopt | while read -r name _; do echo "$name"; done');
// biome-ignore lint/suspicious/noTemplateCurlyInString: zsh's own parameter expansion, run by zsh
const zshOptions = shellWords("zsh", "print -l ${(k)options}");

// Git Bash adds options of its own, such as `completion_strip_exe`, to those bash has elsewhere.
describe.runIf(bashOptions !== undefined && process.platform !== "win32")(
	"the user's bash options a command gets",
	() => {
		/**
		 * Left out on purpose: options for the prompt, history, completion, job control and spelling, which a command never
		 * uses; read-only ones; compatibility levels, which change many things at once; and `expand_aliases`, which the
		 * replay always turns on itself.
		 */
		const leftOut = new Set([
			"autocd",
			"cdspell",
			"checkjobs",
			"checkwinsize",
			"cmdhist",
			"compat31",
			"compat32",
			"compat40",
			"compat41",
			"compat42",
			"compat43",
			"compat44",
			"complete_fullquote",
			"direxpand",
			"dirspell",
			"expand_aliases",
			"extdebug",
			"force_fignore",
			"gnu_errfmt",
			"histappend",
			"histreedit",
			"histverify",
			"hostcomplete",
			"huponexit",
			"lithist",
			"login_shell",
			"mailwarn",
			"no_empty_cmd_completion",
			"progcomp",
			"progcomp_alias",
			"promptvars",
			"restricted_shell",
		]);

		test("are every option bash has, except those left out on purpose, both on and off", () => {
			const replayed = (on: boolean) => {
				const replay = renderBashReplay(
					withOptions(
						"bash",
						bashOptions!.map((name) => ({ name, on })),
					),
					{
						isolate: false,
					},
				);
				const line = replay.split("\n").find((text) => text.startsWith(`\\builtin shopt -${on ? "s" : "u"} `));
				return (line ?? "")
					.replace(/^\\builtin shopt -[su] /, "")
					.replace(/ 2>\/dev\/null$/, "")
					.split(" ");
			};
			const expected = bashOptions!.filter((name) => !leftOut.has(name));

			assert.deepEqual(replayed(true), expected);
			assert.deepEqual(replayed(false), expected);
		});
	},
);

describe.runIf(zshOptions !== undefined)("the user's zsh options a command gets", () => {
	/**
	 * Kept as the command's own zsh has them: how the shell was started and what its prompt does; `unset`, since a
	 * command reading a variable only the terminal set would stop with the user's `NO_UNSET`; and tracing, which would
	 * trace the replay into every command's output.
	 */
	const kept = [
		"unset",
		"xtrace",
		"verbose",
		"interactive",
		"login",
		"monitor",
		"zle",
		"shinstdin",
		"singlecommand",
		"privileged",
		"restricted",
		"rcs",
		"globalrcs",
	];

	test("are every option zsh has that differs from its default, except those that describe the shell itself", () => {
		const replay = renderZshReplay(
			withOptions(
				"zsh",
				zshOptions!.map((name) => ({ name, on: true })),
			),
			{
				isolate: false,
			},
		);

		for (const name of zshOptions!) {
			const line = `setopt '${name}' 2>/dev/null`;
			if (kept.includes(name)) assert.ok(!replay.includes(line), name);
			else assert.ok(replay.includes(line), name);
		}
		assert.ok(kept.every((name) => zshOptions!.includes(name)));
	});
});
