import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";
import { getShellEnv, getShellEnvAsync } from "../../utils/shell.ts";
import { posixQuote, powerShellQuote } from "../shell-startup/definitions.ts";

export interface LeadingCdSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

// Bash splits words on blanks only; a newline ends the `cd` command itself.
function isBlank(char: string | undefined): boolean {
	return char === " " || char === "\t";
}
function isWordEnd(char: string | undefined): boolean {
	return char === undefined || isBlank(char) || char === "&" || char === ";";
}
// Characters bash takes literally in a word, quoted or not: no expansion, globbing, quoting, redirection or control operator.
const PLAIN_PATH = /^[A-Za-z0-9._/+@%,:=\u0080-\uFFFF-]+$/;

function isPlainPath(pathValue: string): boolean {
	return PLAIN_PATH.test(pathValue) && !pathValue.startsWith("-");
}
// `cd` consults CDPATH for a relative directory unless it starts with `.` or `..`.
function searchesCdPath(pathValue: string, env: NodeJS.ProcessEnv): boolean {
	if (!env.CDPATH || pathValue.startsWith("/")) return false;
	return !/^\.\.?(\/|$)/.test(pathValue);
}

interface ParsedLeadingCd {
	readonly nextCommand: string;
	readonly rawPath: string;
	readonly expandsHome: boolean;
}

function parseLeadingCd(command: string): ParsedLeadingCd | undefined {
	let index = 0;
	while (isBlank(command[index])) index++;
	if (command.slice(index, index + 2) !== "cd" || !isBlank(command[index + 2])) return undefined;
	index += 2;
	while (isBlank(command[index])) index++;
	let rawPath: string;
	let expandsHome = false;
	const quote = command[index];
	if (quote === "'" || quote === '"') {
		const pathStart = index + 1;
		index = command.indexOf(quote, pathStart);
		if (index < 0) return undefined;
		rawPath = command.slice(pathStart, index);
		index++;
	} else {
		const pathStart = index;
		while (!isWordEnd(command[index])) index++;
		rawPath = command.slice(pathStart, index);
		if (rawPath === "~" || rawPath.startsWith("~/")) {
			expandsHome = true;
			rawPath = rawPath.slice(1);
		}
	}
	if (!isPlainPath(expandsHome ? `.${rawPath}` : rawPath)) return undefined;
	while (isBlank(command[index])) index++;
	if (command.startsWith("&&", index)) index += 2;
	else if (command[index] === ";") index++;
	else return undefined;
	while (isBlank(command[index]) || command[index] === "\n") index++;
	const nextCommand = command.slice(index);
	if (!nextCommand || /^[;&|)]/.test(nextCommand)) return undefined;
	return { nextCommand, rawPath, expandsHome };
}

function finishLeadingCd(
	parsed: ParsedLeadingCd,
	cwd: string,
	baseEnv: NodeJS.ProcessEnv,
): LeadingCdSpawnContext | undefined {
	const env = { ...baseEnv };
	if (!parsed.expandsHome && searchesCdPath(parsed.rawPath, env)) return undefined;
	const directory = parsed.expandsHome
		? resolvePath(homedir(), `.${parsed.rawPath}`)
		: resolvePath(cwd, parsed.rawPath);
	return { command: parsed.nextCommand, cwd: directory, env };
}

/**
 * Turn `cd <dir> && rest` or `cd <dir>; rest` into `rest` run in `<dir>`, when `<dir>` is one plain word that
 * bash would take literally (optionally wrapped in quotes). Anything else returns undefined, so bash runs the
 * command as written.
 */
export function stripLeadingCdCommand(command: string, cwd: string): LeadingCdSpawnContext | undefined {
	const parsed = parseLeadingCd(command);
	return parsed && finishLeadingCd(parsed, cwd, getShellEnv());
}

export async function stripLeadingCdCommandAsync(
	command: string,
	cwd: string,
): Promise<LeadingCdSpawnContext | undefined> {
	const parsed = parseLeadingCd(command);
	return parsed && finishLeadingCd(parsed, cwd, await getShellEnvAsync());
}

/**
 * `command` as written, run from `cwd`, for startup files that define `cd`: the shell starts in the leading `cd`'s
 * folder, which every check of the command's folder sees, goes back to `cwd` with the builtin, and then runs the
 * command, so the user's `cd` (nvm's `cdnvm`, a `cd` function) gets its own argument from the folder and with the
 * previous folder it would have in a terminal. When `cwd` can't be entered again, the shell exits with that failure
 * before any of the command runs.
 */
export function runFromStartingFolder(cwd: string, command: string, dialect?: "posix" | "powershell"): string {
	// The startup files may define functions or aliases named `cd`, `exit`, `unset`, `Set-Location` or `Write-Error`:
	// `builtin` and module-qualified names reach the shell's own, and a backslash keeps an alias named `builtin` out.
	if (dialect === "powershell")
		return `try { Microsoft.PowerShell.Management\\Set-Location -LiteralPath ${powerShellQuote(cwd)} -ErrorAction Stop } catch { Microsoft.PowerShell.Utility\\Write-Error $_; exit 1 }; ${command}`;
	return `__atomic_oldpwd=\${OLDPWD-}; __atomic_had=\${OLDPWD+1}; \\builtin cd -- ${posixQuote(cwd)} || \\builtin exit; case $__atomic_had in 1) OLDPWD=$__atomic_oldpwd ;; *) \\builtin unset OLDPWD ;; esac; \\builtin unset __atomic_oldpwd __atomic_had; ${command}`;
}
