import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import type { ShellDefinitions } from "../src/core/shell-startup/definitions.ts";
import { explainMissingCommands } from "../src/core/shell-startup/hint.ts";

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
