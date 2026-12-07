import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
	parsePosixCapture,
	parsePowerShellCapture,
	ShellCaptureFormatError,
} from "../src/core/shell-startup/definitions.ts";

/** A capture record as the bash and zsh capture scripts write it: three NUL-terminated fields per entry. */
function record(...entries: [kind: string, name: string, value: string][]): string {
	return entries.map((entry) => `${entry.join("\0")}\0`).join("");
}

describe("reading what a bash or zsh capture recorded", () => {
	test("bash's alias listing: quoted values, escapes, values over several lines, and `--` before a name", () => {
		const listing = [
			"alias ll='ls -l'",
			"alias -- -x='echo dash'",
			"alias q='it'\\''s'",
			"alias multi='echo one",
			"echo two'",
			"alias plain=echo\\ hi",
			"",
		].join("\n");
		const parsed = parsePosixCapture("bash", record(["aliases", "", listing]));

		assert.deepEqual(parsed.aliases, [
			{ name: "ll", value: "ls -l" },
			{ name: "-x", value: "echo dash" },
			{ name: "q", value: "it's" },
			{ name: "multi", value: "echo one\necho two" },
			{ name: "plain", value: "echo hi" },
		]);
	});

	test("a listing that ends without a newline, or in a backslash, keeps its last value", () => {
		assert.deepEqual(parsePosixCapture("bash", record(["aliases", "", "alias ll='ls -l'"])).aliases, [
			{ name: "ll", value: "ls -l" },
		]);
		assert.deepEqual(parsePosixCapture("bash", record(["aliases", "", "alias b=x\\"])).aliases, [
			{ name: "b", value: "x\\" },
		]);
	});

	test("an alias listing that isn't one is refused", () => {
		for (const listing of ["ll='ls -l'", "alias ll", "alias ll='ls -l", "unalias ll='ls -l'"])
			assert.throws(
				() => parsePosixCapture("bash", record(["aliases", "", listing])),
				ShellCaptureFormatError,
				listing,
			);
	});

	test("each kind of entry lands in its own place", () => {
		const parsed = parsePosixCapture(
			"zsh",
			record(
				["path", "", "/usr/bin:/bin"],
				["posixpath", "", "/c/bin"],
				["alias", "g", "git"],
				["galias", "L", "| less"],
				["salias", "txt", "viewer"],
				["disabled", "echo", ""],
				["fpath", "", "/usr/share/zsh/functions"],
				["function", "greet", "greet () {\n\techo hi\n}"],
				["completions", "", "complete -F _git git\ncomplete -o default -F _ssh ssh"],
			),
		);

		assert.equal(parsed.family, "zsh");
		assert.equal(parsed.path, "/usr/bin:/bin");
		assert.equal(parsed.posixPath, "/c/bin");
		assert.deepEqual(parsed.aliases, [{ name: "g", value: "git" }]);
		assert.deepEqual(parsed.globalAliases, [{ name: "L", value: "| less" }]);
		assert.deepEqual(parsed.suffixAliases, [{ name: "txt", value: "viewer" }]);
		assert.deepEqual(parsed.disabledBuiltins, ["echo"]);
		assert.deepEqual(parsed.functionPath, ["/usr/share/zsh/functions"]);
		assert.deepEqual(parsed.functions, [{ name: "greet", definition: "greet () {\n\techo hi\n}" }]);
		assert.deepEqual(parsed.completionFunctions, ["_git", "_ssh"]);
	});

	test("bash records each option's state; zsh only the options that differ from zsh's defaults", () => {
		const bash = parsePosixCapture("bash", record(["option", "extglob", "-s"], ["option", "dotglob", "-u"]));
		const zsh = parsePosixCapture(
			"zsh",
			record(
				["option", "extendedglob", "on"],
				["default", "extendedglob", "off"],
				["option", "autocd", "on"],
				["default", "autocd", "on"],
				["option", "nomatch", "off"],
				["default", "nomatch", "on"],
			),
		);

		assert.deepEqual(bash.options, [
			{ name: "extglob", on: true },
			{ name: "dotglob", on: false },
		]);
		assert.deepEqual(zsh.options, [
			{ name: "extendedglob", on: true },
			{ name: "nomatch", on: false },
		]);
	});

	test("the variables the startup files set, changed or removed are the difference from the starting environment", () => {
		const parsed = parsePosixCapture(
			"bash",
			record(["export", "KEPT", "same"], ["export", "CHANGED", "new"], ["export", "ADDED", "1"]),
			{ KEPT: "same", CHANGED: "old", GONE: "x", "NOT-A-NAME": "y" },
		);

		assert.deepEqual(parsed.environment, [
			{ name: "CHANGED", value: "new" },
			{ name: "ADDED", value: "1" },
		]);
		assert.deepEqual(parsed.removedEnvironment, ["GONE"]);
		assert.deepEqual(parsePosixCapture("bash", record(["path", "", "/bin"]), { GONE: "x" }).removedEnvironment, []);
	});

	test("a record with a cut-off entry or an unknown kind is refused", () => {
		for (const text of ["path\0/bin\0", `${record(["path", "", "/bin"])}extra`, record(["nonsense", "a", "b"])])
			assert.throws(() => parsePosixCapture("bash", text), ShellCaptureFormatError, JSON.stringify(text));
	});
});

describe("reading what the PowerShell capture recorded", () => {
	test("each field lands in its place, with a byte order mark or without", () => {
		const fields = {
			path: "C:\\bin",
			modulePath: "C:\\Modules",
			aliases: [
				["gs", "git status"],
				["ll", "Get-ChildItem"],
			],
			functions: [
				["Get-Greeting", "'hello'", "False"],
				["Add-One", "$_ + 1", "True"],
			],
			removedAliases: ["gci", "dir"],
			removedFunctions: "prompt",
			blockedProfiles: 2,
			environment: [["EDITOR", "code"]],
			removedEnvironment: ["OLD"],
		};
		for (const text of [JSON.stringify(fields), `\uFEFF${JSON.stringify(fields)}`]) {
			const parsed = parsePowerShellCapture(text);

			assert.equal(parsed.family, "powershell");
			assert.equal(parsed.path, "C:\\bin");
			assert.equal(parsed.modulePath, "C:\\Modules");
			assert.deepEqual(parsed.aliases, [
				{ name: "gs", value: "git status" },
				{ name: "ll", value: "Get-ChildItem" },
			]);
			assert.deepEqual(parsed.functions, [
				{ name: "Get-Greeting", definition: "'hello'", filter: false },
				{ name: "Add-One", definition: "$_ + 1", filter: true },
			]);
			assert.deepEqual(parsed.removedAliases, ["gci", "dir"]);
			assert.deepEqual(parsed.removedFunctions, ["prompt"]);
			assert.equal(parsed.blockedProfiles, 2);
			assert.deepEqual(parsed.environment, [{ name: "EDITOR", value: "code" }]);
			assert.deepEqual(parsed.removedEnvironment, ["OLD"]);
		}
	});

	test("a list of one row, written as the row itself, is still one row", () => {
		const parsed = parsePowerShellCapture(
			JSON.stringify({ aliases: ["gs", "git status"], functions: ["f", "body", "False"], environment: ["A", "1"] }),
		);

		assert.deepEqual(parsed.aliases, [{ name: "gs", value: "git status" }]);
		assert.deepEqual(parsed.functions, [{ name: "f", definition: "body", filter: false }]);
		assert.deepEqual(parsed.environment, [{ name: "A", value: "1" }]);
	});

	test("empty and missing fields record nothing, and incomplete rows are skipped", () => {
		const parsed = parsePowerShellCapture(
			JSON.stringify({ aliases: [], functions: null, environment: [["ONLY_NAME"]], blockedProfiles: 0 }),
		);

		assert.equal(parsed.path, undefined);
		assert.equal(parsed.modulePath, undefined);
		assert.deepEqual(parsed.aliases, []);
		assert.deepEqual(parsed.functions, []);
		assert.deepEqual(parsed.environment, []);
		assert.deepEqual(parsed.removedAliases, []);
		assert.equal(parsed.blockedProfiles, undefined);
	});

	test("a record with nothing in it, or with null lists, defines nothing", () => {
		const nothing = {
			family: "powershell",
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
		};
		assert.deepEqual(parsePowerShellCapture("{}"), nothing);
		assert.deepEqual(
			parsePowerShellCapture(
				JSON.stringify({
					aliases: null,
					removedAliases: null,
					removedFunctions: null,
					modulePath: 1,
					blockedProfiles: "2",
				}),
			),
			nothing,
		);
	});

	test("rows without a name and a value are skipped in every list", () => {
		const parsed = parsePowerShellCapture(
			JSON.stringify({
				aliases: [["gs"], ["ll", "Get-ChildItem"]],
				functions: [["f"]],
				environment: [[], ["A", "1"]],
			}),
		);

		assert.deepEqual(parsed.aliases, [{ name: "ll", value: "Get-ChildItem" }]);
		assert.deepEqual(parsed.functions, []);
		assert.deepEqual(parsed.environment, [{ name: "A", value: "1" }]);
	});

	test("a record that isn't the capture's object is refused", () => {
		for (const text of [
			"not json",
			"[]",
			"null",
			'"text"',
			JSON.stringify({ aliases: "x" }),
			JSON.stringify({ aliases: [[1, 2]] }),
			JSON.stringify({ removedAliases: [1] }),
			JSON.stringify({ removedAliases: 5 }),
		])
			assert.throws(() => parsePowerShellCapture(text), ShellCaptureFormatError, text);
	});
});
