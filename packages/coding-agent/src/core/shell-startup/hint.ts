/**
 * One line of help when a command fails because a name was not found, but the user's interactive shell defines it.
 *
 * Aliases and functions apply where the shell reads a command, not where another program starts one: `sudo python`,
 * `xargs python`, `timeout 5 python` and `bash -c 'python'` all miss `alias python=python3`. The line names what the
 * interactive shell has instead. It never prints a function's body or the PATH list, and shows an alias's value only
 * when the value is plain enough not to carry a credential.
 */
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { ShellAlias, ShellDefinitions } from "./definitions.ts";
import { replayedBashFunctions, translateZshAlias } from "./replay.ts";

/** How each tool and shell reports, on one line, a name it could not run. Each pattern's first group is the name. */
const NOT_FOUND_PATTERNS: readonly RegExp[] = [
	// bash and sudo: `bash: line 2: python: command not found`, `sudo: python: command not found`
	/(?:^|: )([^\s:'`]+): command not found$/,
	// zsh: `zsh: command not found: python`
	/command not found: ([^\s'`]+)$/,
	// Ubuntu's command-not-found handler: `Command 'python' not found, did you mean:`
	/^Command '([^']+)' not found/,
	// timeout, nohup, nice: `timeout: failed to run command 'python': No such file or directory`
	/: failed to run command '([^']+)'/,
	// env: `env: 'python': No such file or directory`
	/^env: '([^']+)': No such file or directory$/,
	// xargs: `xargs: python: No such file or directory`
	/^xargs: ([^\s:]+): No such file or directory$/,
	// dash: `sh: 1: python: not found`
	/: \d+: ([^\s:]+): not found$/,
];

/** PowerShell: `The term 'python' is not recognized as a name of a cmdlet, function, script file, ...`. */
const POWERSHELL_NOT_FOUND = /The term '([^']+)' is not recognized/;

/** Longer lines are output, not a shell's report; skipping them keeps the scan linear in the output's size. */
const MAX_REPORT_LINE_LENGTH = 1000;

/**
 * Programs that start the command named after their options. The shell does not expand an alias or call a function
 * there, so `timeout 5 python` misses `alias python=python3` even when no message names `python` (uutils' `timeout`
 * reports only "failed to execute process").
 */
const LAUNCHERS = new Set([
	"sudo",
	"doas",
	"timeout",
	"xargs",
	"env",
	"nohup",
	"nice",
	"ionice",
	"stdbuf",
	"exec",
	"command",
]);

/** An option's value or a duration such programs take before the command: `timeout 5`, `nice -n 10`. */
const LAUNCHER_ARGUMENT = /^(?:-.*|\d+(?:\.\d+)?[smhd]?|[A-Za-z_][A-Za-z0-9_]*=.*)$/;

/** The words a command line hands to one of {@link LAUNCHERS} as the program to run. */
function launchedCommandNames(command: string): string[] {
	const words = command.split(/[\s;|&()]+/).map((word) => word.replace(/^['"]|['"]$/g, ""));
	const names: string[] = [];
	for (let index = 0; index < words.length; index++) {
		if (!LAUNCHERS.has(words[index]!)) continue;
		let next = index + 1;
		while (next < words.length && LAUNCHER_ARGUMENT.test(words[next]!)) next++;
		const name = words[next];
		if (name !== undefined && name !== "" && !LAUNCHERS.has(name) && !names.includes(name)) names.push(name);
	}
	return names;
}

/** At most this many names get a line, so a script full of missing commands does not flood the result. */
const MAX_EXPLAINED_NAMES = 3;

/** An alias value shown in full: one plain command word, such as `python3`; anything longer might carry a credential. */
const SHOWABLE_ALIAS_VALUE = /^[A-Za-z0-9._+-]{1,40}$/;

/** An alias value shown in the note about skipped prompting aliases: short words of letters, digits and `-` only. */
const SHOWABLE_SKIPPED_ALIAS_VALUE = /^(?:[A-Za-z0-9._+-]{1,16}(?: |$)){1,4}$/;

/** An alias as `name='value'`, or only its name when its value could carry a credential. */
export function aliasForDisplay(alias: { readonly name: string; readonly value: string }): string {
	return SHOWABLE_SKIPPED_ALIAS_VALUE.test(alias.value) ? `${alias.name}='${alias.value}'` : alias.name;
}

/** The names a failed command's output says could not be found, in order, without repeats. */
function missingCommandNames(output: string, powershell: boolean): string[] {
	const names: string[] = [];
	const patterns = powershell ? [POWERSHELL_NOT_FOUND] : NOT_FOUND_PATTERNS;
	for (const rawLine of output.split("\n")) {
		if (rawLine.length > MAX_REPORT_LINE_LENGTH) continue;
		const line = rawLine.trimEnd();
		for (const pattern of patterns) {
			const name = pattern.exec(line)?.[1];
			if (name !== undefined && name !== "" && !names.includes(name)) names.push(name);
		}
	}
	return names;
}

async function isExecutableFile(path: string): Promise<boolean> {
	try {
		await access(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function findOnPath(name: string, path: string): Promise<string | undefined> {
	if (name.includes("/") || name.includes("\\")) return undefined;
	const extensions =
		process.platform === "win32"
			? ["", ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((extension) => extension !== "")]
			: [""];
	for (const directory of path.split(delimiter)) {
		if (directory === "") continue;
		for (const extension of extensions) {
			const candidate = join(directory, `${name}${extension}`);
			if (await isExecutableFile(candidate)) return candidate;
		}
	}
	return undefined;
}

function shellLabel(definitions: ShellDefinitions): string {
	return definitions.family === "powershell" ? "your PowerShell profile" : "your interactive shell";
}

/** `alias cp='nocorrect cp'` from zsh runs `cp` itself in bash: the alias is not why a name was missed. */
function aliasRunsItself(
	definitions: ShellDefinitions,
	alias: ShellAlias,
	commandShell: "bash" | "zsh" | "powershell",
): boolean {
	if (definitions.family !== "zsh" || commandShell !== "bash") return false;
	const translation = translateZshAlias(alias.name, alias.value, definitions);
	return translation.kind === "alias" && translation.value.trim() === alias.name;
}

/** One line about `name`, or undefined when the interactive shell does not define it. */
async function describeName(
	definitions: ShellDefinitions,
	name: string,
	commandShell: "bash" | "zsh" | "powershell",
): Promise<string | undefined> {
	const where = shellLabel(definitions);
	const alias = definitions.aliases.find((candidate) => candidate.name === name);
	// What bash runs for a zsh alias: its command without zsh's `nocorrect` or `noglob`, or zsh itself.
	const translation =
		alias !== undefined && definitions.family === "zsh" && commandShell === "bash"
			? translateZshAlias(name, alias.value, definitions)
			: undefined;
	if (alias !== undefined && !aliasRunsItself(definitions, alias, commandShell)) {
		const startOnly =
			commandShell === "powershell"
				? "aliases apply only to commands PowerShell runs itself"
				: "aliases expand only at the start of a command the shell reads, not after `sudo`, `xargs` or `timeout`, or in a new shell";
		if (translation?.kind === "zsh")
			return `\`${name}\` is an alias in ${where} for a command only zsh has; Atomic runs it through zsh, and ${startOnly}.`;
		const value = translation?.kind === "alias" ? translation.value.trim() : alias.value;
		// An alias for another of the startup files' functions or aliases leads nowhere in that new shell either.
		const target = value.split(/\s+/)[0] ?? "";
		const definedHere =
			target !== name &&
			(definitions.functions.some((candidate) => candidate.name === target) ||
				definitions.aliases.some((candidate) => candidate.name === target));
		if (definedHere && SHOWABLE_ALIAS_VALUE.test(target))
			return `\`${name}\` is an alias for \`${target}\`, which is also defined only in ${where}; ${startOnly}, and the shell that couldn't find \`${name}\` doesn't have \`${target}\` either. Run \`${name}\` as its own command, where Atomic loads ${definitions.family === "powershell" ? "your PowerShell profile" : "your startup files"}.`;
		if (definedHere)
			return `\`${name}\` is an alias in ${where} for something else defined only there; ${startOnly}. Run \`alias ${name}\` to see what it runs.`;
		return SHOWABLE_ALIAS_VALUE.test(value)
			? `\`${name}\` is an alias for \`${value}\` in ${where}; ${startOnly}, so run \`${value}\` there instead.`
			: `\`${name}\` is an alias in ${where}; ${startOnly}. Run \`alias ${name}\` to see what it runs.`;
	}
	if (definitions.functions.some((candidate) => candidate.name === name)) {
		if (definitions.family === "bash" && !replayedBashFunctions(definitions).some((fn) => fn.name === name))
			return `\`${name}\` is a completion function in ${where}; commands don't get completion functions that no other function or alias uses.`;
		return `\`${name}\` is a function in ${where}; functions run only in the shell that defines them, not under \`sudo\`, \`xargs\` or \`timeout\`, or in a new shell.`;
	}
	if (definitions.globalAliases.some((candidate) => candidate.name === name))
		return `\`${name}\` is a zsh global alias in ${where}; bash commands can't use zsh global aliases.`;
	const dot = name.lastIndexOf(".");
	const suffix =
		dot > 0 ? definitions.suffixAliases.find((candidate) => candidate.name === name.slice(dot + 1)) : undefined;
	if (suffix !== undefined)
		return SHOWABLE_ALIAS_VALUE.test(suffix.value)
			? `\`${name}\` opens with \`${suffix.value}\` through a zsh suffix alias in ${where}; bash commands can't use suffix aliases, so run \`${suffix.value} ${name}\` instead.`
			: `\`${name}\` opens through a zsh suffix alias for \`.${suffix.name}\` files in ${where}; bash commands can't use suffix aliases. Run \`alias -s\` in zsh to see what it runs.`;
	if (definitions.path !== undefined) {
		const found = await findOnPath(name, definitions.path);
		if (found !== undefined) return `\`${name}\` is \`${found}\` on the PATH of ${where}.`;
	}
	return undefined;
}

/**
 * The lines to add to a failed command's result: one per missing name the interactive shell defines (at most three),
 * or none. Names come from a shell's or a program's report of a name it could not run, on any failing exit, and on
 * exit code 127 also from what `command` hands to `sudo`, `timeout`, `xargs` and the like.
 */
export async function explainMissingCommands(
	definitions: ShellDefinitions,
	command: string,
	output: string,
	exitCode: number,
	commandShell: "bash" | "zsh" | "powershell",
): Promise<string[]> {
	const powershell = commandShell === "powershell";
	if (exitCode === 0) return [];
	// Any failure can carry a report: `sudo: python: command not found` exits with 1.
	const reported = missingCommandNames(output, powershell);
	// A launched name counts only as an alias or function: as a file on PATH it would have been found. Only a shell's
	// own "not found" status (127) says the launch itself failed.
	const launched =
		powershell || exitCode !== 127
			? []
			: launchedCommandNames(command).filter(
					(name) =>
						!reported.includes(name) &&
						(definitions.aliases.some(
							(alias) => alias.name === name && !aliasRunsItself(definitions, alias, commandShell),
						) ||
							definitions.functions.some((fn) => fn.name === name)),
				);
	const lines: string[] = [];
	for (const name of [...reported, ...launched]) {
		if (lines.length === MAX_EXPLAINED_NAMES) break;
		const line = await describeName(definitions, name, commandShell);
		if (line !== undefined) lines.push(line);
	}
	return lines;
}
