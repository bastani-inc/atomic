import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import type { ShellDefinitions } from "../src/core/shell-startup/definitions.ts";
import { aliasForDisplay, explainMissingCommands } from "../src/core/shell-startup/hint.ts";

let sandbox: string;

beforeEach(() => {
	sandbox = mkdtempSync(join(tmpdir(), "shell-startup-hint-"));
});

afterEach(() => {
	rmSync(sandbox, { recursive: true, force: true });
});

/** What a user's interactive bash defines, with nothing but what a test gives it. */
function bashDefinitions(defined: Partial<ShellDefinitions>): ShellDefinitions {
	return {
		family: "bash",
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
		...defined,
	};
}

function aliasLine(name: string, value: string): string {
	return `\`${name}\` is an alias for \`${value}\` in your interactive shell; aliases expand only at the start of a command the shell reads, not after \`sudo\`, \`xargs\` or \`timeout\`, or in a new shell, so run \`${value}\` there instead.`;
}

describe("the line a failed command gets about a name the interactive shell defines", () => {
	test("a name on the interactive shell's PATH gets the file it would run there", async () => {
		const notExecutable = join(sandbox, "first");
		const tools = join(sandbox, "tools");
		mkdirSync(notExecutable);
		mkdirSync(tools);
		writeFileSync(join(notExecutable, "mytool"), "not a program\n");
		chmodSync(join(notExecutable, "mytool"), 0o644);
		writeFileSync(join(tools, "mytool"), "#!/bin/sh\n");
		chmodSync(join(tools, "mytool"), 0o755);
		const defined = bashDefinitions({ path: ["", notExecutable, tools].join(delimiter) });

		const lines = await explainMissingCommands(
			defined,
			"sudo mytool",
			"sudo: mytool: command not found\n",
			1,
			"bash",
		);

		// Windows has no execute permission, so the first file of that name counts there.
		const expected = process.platform === "win32" ? join(notExecutable, "mytool") : join(tools, "mytool");
		assert.deepEqual(lines, [`\`mytool\` is \`${expected}\` on the PATH of your interactive shell.`]);
		assert.deepEqual(
			await explainMissingCommands(defined, "sudo ./mytool", "sudo: ./mytool: command not found\n", 1, "bash"),
			[],
		);
	});

	test("a name only on PATH counts when a report names it, not when a launcher was merely handed it", async () => {
		const tools = join(sandbox, "tools");
		mkdirSync(tools);
		writeFileSync(join(tools, "mytool"), "#!/bin/sh\n");
		chmodSync(join(tools, "mytool"), 0o755);
		const defined = bashDefinitions({ path: tools, aliases: [{ name: "pyalias", value: "python3" }] });

		// uutils' timeout says only "failed to execute process": the launched alias still gets its line.
		assert.deepEqual(
			await explainMissingCommands(defined, "timeout 5 mytool; timeout 5 pyalias -V", "", 127, "bash"),
			[aliasLine("pyalias", "python3")],
		);
	});

	test("each shell's and tool's way of reporting a missing command names it", async () => {
		const defined = bashDefinitions({ aliases: [{ name: "pyalias", value: "python3" }] });
		const reports = [
			"bash: line 2: pyalias: command not found",
			"sudo: pyalias: command not found",
			"zsh: command not found: pyalias",
			"Command 'pyalias' not found, did you mean:",
			"timeout: failed to run command 'pyalias': No such file or directory",
			"env: 'pyalias': No such file or directory",
			"xargs: pyalias: No such file or directory",
			"sh: 1: pyalias: not found",
		];

		for (const report of reports)
			assert.deepEqual(
				await explainMissingCommands(defined, "true", `output\n${report}\n`, 127, "bash"),
				[aliasLine("pyalias", "python3")],
				report,
			);
	});

	test("a command that succeeded gets no line, and one that failed gets at most three", async () => {
		const names = ["one", "two", "three", "four"];
		const defined = bashDefinitions({ aliases: names.map((name) => ({ name, value: `${name}-tool` })) });
		const output = names.map((name) => `bash: line 1: ${name}: command not found\n`).join("");

		assert.deepEqual(await explainMissingCommands(defined, "true", output, 0, "bash"), []);
		assert.deepEqual(
			await explainMissingCommands(defined, "true", output, 1, "bash"),
			names.slice(0, 3).map((name) => aliasLine(name, `${name}-tool`)),
		);
	});
});

const START_ONLY =
	"aliases expand only at the start of a command the shell reads, not after `sudo`, `xargs` or `timeout`, or in a new shell";

describe("which names a failed command's report or launch gives a line", () => {
	const defined = bashDefinitions({
		aliases: [{ name: "pyalias", value: "python3" }],
		functions: [{ name: "myfn", definition: "myfn () \n{ \n    :\n}" }],
	});
	const explain = (command: string, output: string, exitCode = 127) =>
		explainMissingCommands(defined, command, output, exitCode, "bash");

	test("each program that starts the command after it hands that command over", async () => {
		for (const launcher of [
			"sudo",
			"doas",
			"timeout 5",
			"xargs",
			"env",
			"nohup",
			"nice",
			"ionice",
			"stdbuf -oL",
			"exec",
			"command",
		])
			assert.deepEqual(await explain(`${launcher} pyalias`, ""), [aliasLine("pyalias", "python3")], launcher);
		assert.deepEqual(await explain("notalauncher pyalias", ""), []);
		assert.deepEqual(await explain("timeout 5 myfn", ""), [
			"`myfn` is a function in your interactive shell; functions run only in the shell that defines them, not under `sudo`, `xargs` or `timeout`, or in a new shell.",
		]);
	});

	test("a launcher's options, durations and variable settings are skipped, and nothing else", async () => {
		for (const command of [
			"timeout 10 pyalias",
			"timeout 2.5 pyalias",
			"timeout 5s pyalias",
			"timeout 1h pyalias",
			"nice -n 10 pyalias",
			"sudo --preserve-env pyalias",
			"env LC_ALL=C pyalias",
			"env A1=x pyalias",
			"env A=xyz pyalias",
			"sudo  pyalias",
			"sudo pyalias; sudo pyalias",
		])
			assert.deepEqual(await explain(command, ""), [aliasLine("pyalias", "python3")], command);
		for (const command of ["timeout 5x pyalias", "env a-b pyalias", "env 1A=x pyalias"])
			assert.deepEqual(await explain(command, ""), [], command);
	});

	test("a launched name counts only when the shell itself said it found nothing", async () => {
		assert.deepEqual(await explain("sudo pyalias", "", 1), []);
		assert.deepEqual(await explainMissingCommands(defined, "sudo pyalias", "", 127, "powershell"), []);
	});

	test("each report must match its tool's whole line", async () => {
		for (const report of [
			"pyalias: command not found",
			"sh: 12: pyalias: not found",
			"bash: line 1: pyalias: command not found   ",
		])
			assert.deepEqual(await explain("true", `${report}\n`), [aliasLine("pyalias", "python3")], report);
		for (const report of [
			"bash: pyalias: command not found (and more)",
			"zsh: command not found: pyalias foo",
			"x Command 'pyalias' not found, did you mean:",
			"x env: 'pyalias': No such file or directory",
			"env: 'pyalias': No such file or directory x",
			"x xargs: pyalias: No such file or directory",
			"xargs: pyalias: No such file or directory x",
			"sh: 1: pyalias: not found x",
		])
			assert.deepEqual(await explain("true", `${report}\n`), [], report);
	});

	test("a report longer than 1,000 characters is output, not a report", async () => {
		const report = "bash: line 1: pyalias: command not found";
		assert.deepEqual(await explain("true", `${" ".repeat(1000 - report.length)}${report}\n`), [
			aliasLine("pyalias", "python3"),
		]);
		assert.deepEqual(await explain("true", `${" ".repeat(1001 - report.length)}${report}\n`), []);
	});

	test("a name the interactive shell doesn't define, with no PATH recorded, gets no line", async () => {
		assert.deepEqual(await explain("true", "bash: line 1: nosuch: command not found\n"), []);
	});
});

describe("the line for each kind of definition", () => {
	const where = "your interactive shell";
	const explain = (defined: ShellDefinitions, name: string, shell: "bash" | "zsh" | "powershell" = "bash") =>
		explainMissingCommands(defined, "true", `bash: line 1: ${name}: command not found\n`, 127, shell);

	test("an alias for another of the startup files' aliases says the new shell lacks both", async () => {
		const defined = bashDefinitions({
			aliases: [
				{ name: "a1", value: "a2 x" },
				{ name: "a2", value: "echo" },
			],
		});
		assert.deepEqual(await explain(defined, "a1"), [
			`\`a1\` is an alias for \`a2\`, which is also defined only in ${where}; ${START_ONLY}, and the shell that couldn't find \`a1\` doesn't have \`a2\` either. Run \`a1\` as its own command, where Atomic loads your startup files.`,
		]);
	});

	test("an alias for one of their functions with an unusual name doesn't show the name", async () => {
		const defined = bashDefinitions({
			aliases: [{ name: "m", value: "my:fn arg" }],
			functions: [{ name: "my:fn", definition: "my:fn () \n{ \n    :\n}" }],
		});
		assert.deepEqual(await explain(defined, "m"), [
			`\`m\` is an alias in ${where} for something else defined only there; ${START_ONLY}. Run \`alias m\` to see what it runs.`,
		]);
	});

	test("an alias that runs the command of its own name is not an alias for another definition", async () => {
		const defined = bashDefinitions({ aliases: [{ name: "ls", value: "ls --color" }] });
		assert.deepEqual(await explain(defined, "ls"), [
			`\`ls\` is an alias in ${where}; ${START_ONLY}. Run \`alias ls\` to see what it runs.`,
		]);
	});

	test("zsh's aliases: a precommand modifier is dropped, one only zsh can run says so, and `cp` for `nocorrect cp` is no alias at all", async () => {
		const defined: ShellDefinitions = {
			...bashDefinitions({
				aliases: [
					{ name: "gs", value: "nocorrect git " },
					{ name: "ll", value: "print -l" },
					{ name: "cp", value: "nocorrect cp " },
				],
			}),
			family: "zsh",
		};
		assert.deepEqual(await explain(defined, "gs"), [aliasLine("gs", "git")]);
		assert.deepEqual(await explain(defined, "ll"), [
			`\`ll\` is an alias in ${where} for a command only zsh has; Atomic runs it through zsh, and ${START_ONLY}.`,
		]);
		assert.deepEqual(await explain(defined, "cp"), []);
		assert.deepEqual(await explain(defined, "cp", "zsh"), [
			`\`cp\` is an alias in ${where}; ${START_ONLY}. Run \`alias cp\` to see what it runs.`,
		]);
	});

	test("a zsh suffix alias needs a name with an extension, and the extension it handles", async () => {
		const defined: ShellDefinitions = {
			...bashDefinitions({ suffixAliases: [{ name: "txt", value: "viewer --wrap" }] }),
			family: "zsh",
		};
		assert.deepEqual(await explain(defined, "notes.txt"), [
			`\`notes.txt\` opens through a zsh suffix alias for \`.txt\` files in ${where}; bash commands can't use suffix aliases. Run \`alias -s\` in zsh to see what it runs.`,
		]);
		assert.deepEqual(await explain(defined, ".txt"), []);
		assert.deepEqual(await explain(defined, "notes.md"), []);
	});

	test("a PowerShell profile's alias is described with PowerShell's rule", async () => {
		const defined: ShellDefinitions = {
			...bashDefinitions({ aliases: [{ name: "gci2", value: "Get-ChildItem" }] }),
			family: "powershell",
		};
		const lines = await explainMissingCommands(
			defined,
			"gci2",
			"The term 'gci2' is not recognized as a name of a cmdlet, function, script file, or executable program.\n",
			1,
			"powershell",
		);
		assert.deepEqual(lines, [
			"`gci2` is an alias for `Get-ChildItem` in your PowerShell profile; aliases apply only to commands PowerShell runs itself, so run `Get-ChildItem` there instead.",
		]);
		assert.deepEqual(
			await explainMissingCommands(defined, "gci2", "bash: line 1: gci2: command not found\n", 1, "powershell"),
			[],
		);
	});
});

describe("names that get no line, or the plain line, though they look like others that do", () => {
	const missing = (name: string) => `bash: line 1: ${name}: command not found\n`;

	test("a program on PATH that sudo couldn't start gets no line, whatever functions the shell has", async () => {
		writeFileSync(join(sandbox, "mytool"), "#!/bin/sh\n");
		chmodSync(join(sandbox, "mytool"), 0o755);
		const defined = bashDefinitions({
			path: sandbox,
			functions: [{ name: "myfn", definition: "myfn () \n{ \n    :\n}" }],
		});

		assert.deepEqual(await explainMissingCommands(defined, "sudo mytool", "", 127, "bash"), []);
	});

	test("an alias launched in quotes gets its line", async () => {
		const defined = bashDefinitions({ aliases: [{ name: "pyalias", value: "python3" }] });

		for (const command of ["sudo 'pyalias'", 'timeout 5 "pyalias"'])
			assert.deepEqual(
				await explainMissingCommands(defined, command, "", 127, "bash"),
				[aliasLine("pyalias", "python3")],
				command,
			);
	});

	test("a bash alias for a word only zsh has, or for its own name, gets the plain alias line", async () => {
		const defined = bashDefinitions({
			aliases: [
				{ name: "p", value: "print" },
				{ name: "mytool", value: "mytool " },
			],
		});

		assert.deepEqual(await explainMissingCommands(defined, "true", missing("p"), 127, "bash"), [
			aliasLine("p", "print"),
		]);
		assert.deepEqual(await explainMissingCommands(defined, "true", missing("mytool"), 127, "bash"), [
			`\`mytool\` is an alias in your interactive shell; ${START_ONLY}. Run \`alias mytool\` to see what it runs.`,
		]);
	});
});

describe("an alias shown in the note about skipped aliases", () => {
	test("shows its value only when the whole value is a few plain words", () => {
		assert.equal(aliasForDisplay({ name: "rm", value: "rm -i" }), "rm='rm -i'");
		assert.equal(aliasForDisplay({ name: "rm", value: "echo $SECRET; rm -i" }), "rm");
		assert.equal(aliasForDisplay({ name: "rm", value: "rm -i --token=$(cat ~/.token)" }), "rm");
		assert.equal(aliasForDisplay({ name: "rm", value: "rm -i x y z" }), "rm");
	});
});
