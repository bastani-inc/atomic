/**
 * Turn captured shell definitions into the file sourced before each command, and merge the captured PATH.
 *
 * The rendered file only defines things: options, disabled builtins, functions and aliases (and zsh's `fpath`). It
 * assigns no environment variable, so a command's own variables, Atomic's included, are never changed by it. PATH is
 * merged into the command's environment by {@link mergePathList} instead, where an explicit value still wins.
 */
import { posixQuote, powerShellQuote, type ShellDefinitions, type ShellFunction } from "./definitions.ts";

/**
 * bash options that change how a command is parsed or expanded, copied from the user's shell. Options that only
 * matter at an interactive prompt (history, completion, prompt, job control, spelling) and read-only ones are left out.
 */
const BASH_REPLAYED_OPTIONS = new Set([
	"array_expand_once",
	"assoc_expand_once",
	"bash_source_fullpath",
	"cdable_vars",
	"checkhash",
	"dotglob",
	"execfail",
	"extglob",
	"extquote",
	"failglob",
	"globasciiranges",
	"globskipdots",
	"globstar",
	"inherit_errexit",
	"interactive_comments",
	"lastpipe",
	"localvar_inherit",
	"localvar_unset",
	"nocaseglob",
	"nocasematch",
	"noexpand_translation",
	"nullglob",
	"patsub_replacement",
	"shift_verbose",
	"sourcepath",
	"varredir_close",
	"xpg_echo",
]);

/** zsh options that describe how the shell was started or what its prompt does; a command's shell keeps its own. */
const ZSH_KEPT_OPTIONS = new Set([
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
]);

/** A name bash accepts for a function and an alias without quoting surprises. */
const BASH_FUNCTION_NAME = /^[A-Za-z0-9_.:+@%,][A-Za-z0-9_.:+@%,-]*$/;

/** A PowerShell function name usable after `function global:` without quoting. */
const POWERSHELL_FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export interface BashReplayOptions {
	/**
	 * Define each function in its own `eval` and silence each line, so one definition the running shell cannot parse
	 * leaves the rest in place. Slower to source; used when the plain file does not source cleanly.
	 */
	readonly isolate: boolean;
	/** For definitions captured from zsh: the zsh that runs a zsh function, and its replay file. */
	readonly zsh?: { readonly shell: string; readonly replayFile: string };
}

function definitionLine(definition: string, isolate: boolean): string {
	return isolate ? `eval ${posixQuote(definition)} 2>/dev/null` : definition;
}

function aliasLine(command: "alias" | "alias -g" | "alias -s", name: string, value: string, isolate: boolean): string {
	return `${command} -- ${posixQuote(`${name}=${value}`)}${isolate ? " 2>/dev/null" : ""}`;
}

/** Whether a zsh function gets a bash function that runs it: completion functions (`_name`) are not commands. */
export function isTrampolinedZshFunction(name: string): boolean {
	return !name.startsWith("_") && BASH_FUNCTION_NAME.test(name);
}

/** The file bash sources before each command. */
export function renderBashReplay(definitions: ShellDefinitions, options: BashReplayOptions): string {
	const lines = ["unalias -a", "shopt -s expand_aliases"];
	if (definitions.family === "bash") {
		const on = definitions.options.filter((option) => option.on && BASH_REPLAYED_OPTIONS.has(option.name));
		const off = definitions.options.filter((option) => !option.on && BASH_REPLAYED_OPTIONS.has(option.name));
		if (on.length > 0) lines.push(`shopt -s ${on.map((option) => option.name).join(" ")} 2>/dev/null`);
		if (off.length > 0) lines.push(`shopt -u ${off.map((option) => option.name).join(" ")} 2>/dev/null`);
		if (definitions.disabledBuiltins.length > 0)
			lines.push(`enable -n ${definitions.disabledBuiltins.map(posixQuote).join(" ")} 2>/dev/null`);
		for (const fn of definitions.functions) lines.push(definitionLine(fn.definition, options.isolate));
	} else if (options.zsh !== undefined) {
		const zsh = posixQuote(options.zsh.shell);
		const replayFile = posixQuote(options.zsh.replayFile);
		for (const fn of definitions.functions) {
			if (!isTrampolinedZshFunction(fn.name)) continue;
			// zsh -c's first argument after the script is $0: the replay file, sourced before the function runs.
			lines.push(
				definitionLine(
					`${fn.name}() { ${zsh} -f -c '. "$0"; "$@"' ${replayFile} ${posixQuote(fn.name)} "$@"; }`,
					options.isolate,
				),
			);
		}
	}
	for (const alias of definitions.aliases) lines.push(aliasLine("alias", alias.name, alias.value, options.isolate));
	return `${lines.join("\n")}\n`;
}

/** The file zsh sources: before each command when zsh runs commands, and before running one of the user's functions. */
export function renderZshReplay(definitions: ShellDefinitions, options: { isolate: boolean }): string {
	const lines = ["unalias -m '*' 2>/dev/null", "unalias -gm '*' 2>/dev/null", "unalias -sm '*' 2>/dev/null"];
	for (const option of definitions.options) {
		if (ZSH_KEPT_OPTIONS.has(option.name)) continue;
		lines.push(`${option.on ? "setopt" : "unsetopt"} ${posixQuote(option.name)} 2>/dev/null`);
	}
	if (definitions.functionPath.length > 0) lines.push(`fpath=(${definitions.functionPath.map(posixQuote).join(" ")})`);
	for (const fn of definitions.functions) lines.push(definitionLine(fn.definition, options.isolate));
	for (const alias of definitions.aliases) lines.push(aliasLine("alias", alias.name, alias.value, options.isolate));
	for (const alias of definitions.globalAliases)
		lines.push(aliasLine("alias -g", alias.name, alias.value, options.isolate));
	for (const alias of definitions.suffixAliases)
		lines.push(aliasLine("alias -s", alias.name, alias.value, options.isolate));
	return `${lines.join("\n")}\n`;
}

function powerShellFunctionLine(fn: ShellFunction, isolate: boolean): string {
	const keyword = fn.filter ? "filter" : "function";
	const definition = POWERSHELL_FUNCTION_NAME.test(fn.name)
		? `${keyword} global:${fn.name} {${fn.definition}}`
		: `Microsoft.PowerShell.Management\\Set-Item -LiteralPath ${powerShellQuote(`Function:\\${fn.name}`)} -Value ([ScriptBlock]::Create(${powerShellQuote(fn.definition)})) -Force -ErrorAction SilentlyContinue`;
	return isolate ? `try { . ([ScriptBlock]::Create(${powerShellQuote(definition)})) } catch { }` : definition;
}

/** The script PowerShell runs before each command. */
export function renderPowerShellReplay(definitions: ShellDefinitions, options: { isolate: boolean }): string {
	const lines: string[] = [];
	for (const name of definitions.removedAliases)
		lines.push(
			`Microsoft.PowerShell.Management\\Remove-Item -LiteralPath ${powerShellQuote(`Alias:\\${name}`)} -Force -ErrorAction SilentlyContinue`,
		);
	for (const name of definitions.removedFunctions)
		lines.push(
			`Microsoft.PowerShell.Management\\Remove-Item -LiteralPath ${powerShellQuote(`Function:\\${name}`)} -Force -ErrorAction SilentlyContinue`,
		);
	for (const fn of definitions.functions) lines.push(powerShellFunctionLine(fn, options.isolate));
	for (const alias of definitions.aliases) {
		const name = powerShellQuote(alias.name);
		lines.push(
			`Microsoft.PowerShell.Management\\Remove-Item -LiteralPath ${powerShellQuote(`Alias:\\${alias.name}`)} -Force -ErrorAction SilentlyContinue; Microsoft.PowerShell.Utility\\Set-Alias -Name ${name} -Value ${powerShellQuote(alias.value)} -Scope Global -Force -ErrorAction SilentlyContinue`,
		);
	}
	return `${lines.join("\n")}\n`;
}

/**
 * The search path a command gets: the captured entries in their order, then every entry of `base` the captured list
 * lacks, so directories Atomic adds for its own tools stay reachable. Repeated entries keep their first position.
 */
export function mergePathList(
	captured: string | undefined,
	base: string | undefined,
	delimiter: string,
	caseInsensitive: boolean,
): string | undefined {
	if (captured === undefined || captured === "") return base;
	const key = (entry: string) => (caseInsensitive ? entry.toLowerCase() : entry);
	const seen = new Set<string>();
	const merged: string[] = [];
	for (const entry of [...captured.split(delimiter), ...(base === undefined ? [] : base.split(delimiter))]) {
		if (seen.has(key(entry))) continue;
		seen.add(key(entry));
		merged.push(entry);
	}
	return merged.join(delimiter);
}
