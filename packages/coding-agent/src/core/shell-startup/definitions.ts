/**
 * What a user's interactive shell defines once its startup files have run: the scripts that print it, and the parser
 * that reads what they print.
 *
 * A capture runs the user's shell once per session (`bash -i -l`, `zsh -i -l`, or PowerShell with its profiles
 * dot-sourced in order). The script below runs after the startup files and writes NUL-separated records to a private
 * file, never to stdout: whatever a startup file prints stays out of the record.
 */

/** The shell whose startup files are read. */
export type ShellFamily = "bash" | "zsh" | "powershell";

export interface ShellAlias {
	readonly name: string;
	readonly value: string;
}

export interface ShellFunction {
	readonly name: string;
	/** As the shell prints it: `declare -f`, zsh `functions`, or a PowerShell script block's text. */
	readonly definition: string;
	/** A PowerShell filter rather than a function. */
	readonly filter?: boolean;
}

export interface ShellOption {
	readonly name: string;
	readonly on: boolean;
}

export interface ShellDefinitions {
	readonly family: ShellFamily;
	/** PATH as the shell left it, in the form a child process's environment takes (Windows form under Git Bash). */
	readonly path?: string;
	/** Under Git Bash, PATH as bash spells it (`/c/Users/...`), in the user's order. */
	readonly posixPath?: string;
	/** PowerShell's PSModulePath as the profiles left it. */
	readonly modulePath?: string;
	/** bash `shopt` options, or zsh options that differ from zsh's defaults. */
	readonly options: readonly ShellOption[];
	/** bash builtins turned off with `enable -n`. */
	readonly disabledBuiltins: readonly string[];
	readonly functions: readonly ShellFunction[];
	readonly aliases: readonly ShellAlias[];
	/** zsh `alias -g`. */
	readonly globalAliases: readonly ShellAlias[];
	/** zsh `alias -s`. */
	readonly suffixAliases: readonly ShellAlias[];
	/** zsh `fpath`, for functions marked for autoloading. */
	readonly functionPath: readonly string[];
	/** bash functions that Tab completion calls (`complete -F NAME`). */
	readonly completionFunctions: readonly string[];
	/** PowerShell aliases the profiles removed. */
	readonly removedAliases: readonly string[];
	/** PowerShell functions the profiles removed. */
	readonly removedFunctions: readonly string[];
	/** PowerShell profiles the execution policy refused to run. */
	readonly blockedProfiles?: number;
	/** Environment variables the startup files set or changed, with their new values. */
	readonly environment: readonly ShellVariable[];
	/** Environment variables the startup files removed. */
	readonly removedEnvironment: readonly string[];
}

export interface ShellVariable {
	readonly name: string;
	readonly value: string;
}

/** `value` as one single-quoted bash or zsh word. */
export function posixQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** `value` as one single-quoted PowerShell string; PowerShell also ends a string at a typographic single quote. */
export function powerShellQuote(value: string): string {
	return `'${value.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
}

/**
 * Runs in `bash -i -l -c` after the startup files. Every command word is escaped or `builtin` so that an alias or a
 * function the startup files define cannot stand in for it, and the whole record is written before anything else.
 */
export function bashCaptureScript(outFile: string, options: { windows: boolean }): string {
	// Git Bash also records PATH as it spells it, so a command can put the entries back in the user's order after
	// Git's bash.exe launcher puts its own directories first.
	const path = options.windows
		? `\\builtin printf 'path\\0\\0%s\\0' "$(\\builtin command cygpath -wp "$PATH")"; \\builtin printf 'posixpath\\0\\0%s\\0' "$PATH"`
		: `\\builtin printf 'path\\0\\0%s\\0' "$PATH"`;
	return [
		"\\builtin set +eu",
		"\\builtin unset HISTFILE",
		"{",
		path,
		`\\builtin printf 'aliases\\0\\0'; \\builtin alias -p; \\builtin printf '\\0'`,
		`\\builtin shopt -p | while \\builtin read -r _ __atomic_flag __atomic_name; do \\builtin printf 'option\\0%s\\0%s\\0' "$__atomic_name" "$__atomic_flag"; done`,
		`\\builtin enable -n | while \\builtin read -r _ _ __atomic_name; do \\builtin printf 'disabled\\0%s\\0\\0' "$__atomic_name"; done`,
		`\\builtin declare -F | while \\builtin read -r _ _ __atomic_name; do \\builtin printf 'function\\0%s\\0' "$__atomic_name"; \\builtin declare -f -- "$__atomic_name"; \\builtin printf '\\0'; done`,
		`\\builtin printf 'completions\\0\\0'; \\builtin complete -p 2>/dev/null; \\builtin printf '\\0'`,
		// Git Bash rewrites path-like variables for its own programs, so on Windows only PATH (above) is carried.
		...(options.windows
			? []
			: [
					`\\builtin compgen -e | while \\builtin read -r __atomic_name; do \\builtin printf 'export\\0%s\\0%s\\0' "$__atomic_name" "\${!__atomic_name}"; done`,
				]),
		`} >| ${posixQuote(outFile)}`,
	].join("\n");
}

/**
 * Runs in `zsh -i -l -c` after the startup files. Reads the user's options first, then resets to zsh's defaults so the
 * user's own options (`KSH_ARRAYS`, `SH_WORD_SPLIT`, ...) cannot change how the rest of the script runs, and records
 * the options that differ.
 */
export function zshCaptureScript(outFile: string): string {
	return [
		"\\builtin unset HISTFILE",
		// `[@]`: with the user's KSH_ARRAYS on, a bare `${(@kv)options}` is the first value alone.
		`__atomic_user_options=("\${(@kv)options[@]}")`,
		"\\builtin emulate -R zsh",
		`__atomic_default_options=("\${(@kv)options[@]}")`,
		"{",
		`\\builtin print -rn -- path$'\\0'$'\\0'"$PATH"$'\\0'`,
		`for __atomic_name __atomic_value in "\${(@kv)aliases}"; do \\builtin print -rn -- alias$'\\0'"$__atomic_name"$'\\0'"$__atomic_value"$'\\0'; done`,
		`for __atomic_name __atomic_value in "\${(@kv)galiases}"; do \\builtin print -rn -- galias$'\\0'"$__atomic_name"$'\\0'"$__atomic_value"$'\\0'; done`,
		`for __atomic_name __atomic_value in "\${(@kv)saliases}"; do \\builtin print -rn -- salias$'\\0'"$__atomic_name"$'\\0'"$__atomic_value"$'\\0'; done`,
		`for __atomic_name __atomic_value in "\${(@)__atomic_user_options}"; do \\builtin print -rn -- option$'\\0'"$__atomic_name"$'\\0'"$__atomic_value"$'\\0'; done`,
		`for __atomic_name __atomic_value in "\${(@)__atomic_default_options}"; do \\builtin print -rn -- default$'\\0'"$__atomic_name"$'\\0'"$__atomic_value"$'\\0'; done`,
		`for __atomic_name in "\${(@)fpath}"; do \\builtin print -rn -- fpath$'\\0'$'\\0'"$__atomic_name"$'\\0'; done`,
		`for __atomic_name in "\${(@k)functions}"; do \\builtin print -rn -- function$'\\0'"$__atomic_name"$'\\0'; \\builtin functions -- "$__atomic_name"; \\builtin print -rn -- $'\\0'; done`,
		`for __atomic_name in "\${(@k)parameters[(R)*export*]}"; do \\builtin print -rn -- export$'\\0'"$__atomic_name"$'\\0'"\${(P)__atomic_name}"$'\\0'; done`,
		`} >| ${posixQuote(outFile)}`,
	].join("\n");
}

/**
 * Runs in `powershell -NoProfile -NonInteractive -Command`. It records what exists, dot-sources the four profiles in
 * the order PowerShell loads them (subject to the user's own execution policy, as in their terminal), then records
 * what the profiles added, changed or removed. Commands are module-qualified so a profile cannot replace them.
 */
export function powerShellCaptureScript(outFile: string): string {
	return [
		"$__atomicAliases = @{}; foreach ($__atomicItem in (Microsoft.PowerShell.Utility\\Get-Alias)) { $__atomicAliases[$__atomicItem.Name] = $__atomicItem.Definition }",
		"$__atomicFunctions = @{}; foreach ($__atomicItem in (Microsoft.PowerShell.Management\\Get-ChildItem -LiteralPath Function:)) { $__atomicFunctions[$__atomicItem.Name] = $__atomicItem.Definition }",
		"$__atomicEnvironment = @{}; foreach ($__atomicItem in [System.Environment]::GetEnvironmentVariables().GetEnumerator()) { $__atomicEnvironment[[string]$__atomicItem.Key] = [string]$__atomicItem.Value }",
		"$__atomicBlocked = 0",
		"foreach ($__atomicProfile in @($PROFILE.AllUsersAllHosts, $PROFILE.AllUsersCurrentHost, $PROFILE.CurrentUserAllHosts, $PROFILE.CurrentUserCurrentHost)) {",
		// Each profile runs as its own pipeline in this runspace, as the host runs it: a statement that fails (a missing
		// command, Read-Host without a console) goes on to the next statement, and `throw` or `exit` ends only that profile.
		// A profile the execution policy refuses (UnauthorizedAccess) is counted, so the first command can say why.
		'  if ($__atomicProfile -and (Microsoft.PowerShell.Management\\Test-Path -LiteralPath $__atomicProfile)) { $__atomicRun = [PowerShell]::Create([System.Management.Automation.RunspaceMode]::CurrentRunspace); $null = $__atomicRun.AddScript(". \'" + $__atomicProfile.Replace("\'", "\'\'") + "\'", $false); try { $null = $__atomicRun.Invoke() } catch { if ("$($_.FullyQualifiedErrorId)" -like \'UnauthorizedAccess*\' -or "$($_.Exception.ErrorRecord.FullyQualifiedErrorId)" -like \'UnauthorizedAccess*\') { $__atomicBlocked++ } }; foreach ($__atomicError in $__atomicRun.Streams.Error) { if ("$($__atomicError.FullyQualifiedErrorId)" -like \'UnauthorizedAccess*\') { $__atomicBlocked++ } }; $__atomicRun.Dispose() }',
		"}",
		"$ErrorActionPreference = 'Continue'",
		"Microsoft.PowerShell.Core\\Set-StrictMode -Off",
		"$__atomicRecord = [ordered]@{ path = $env:PATH; modulePath = $env:PSModulePath; aliases = @(); removedAliases = @(); functions = @(); removedFunctions = @(); environment = @(); removedEnvironment = @(); blockedProfiles = $__atomicBlocked }",
		"$__atomicNow = @{}",
		"foreach ($__atomicItem in (Microsoft.PowerShell.Utility\\Get-Alias)) { $__atomicNow[$__atomicItem.Name] = 1; if ($__atomicItem.Module) { continue }; if (-not $__atomicAliases.ContainsKey($__atomicItem.Name) -or $__atomicAliases[$__atomicItem.Name] -ne $__atomicItem.Definition) { $__atomicRecord.aliases += ,@($__atomicItem.Name, $__atomicItem.Definition) } }",
		"foreach ($__atomicName in $__atomicAliases.Keys) { if (-not $__atomicNow.ContainsKey($__atomicName)) { $__atomicRecord.removedAliases += ,$__atomicName } }",
		"$__atomicNow = @{}",
		"foreach ($__atomicItem in (Microsoft.PowerShell.Management\\Get-ChildItem -LiteralPath Function:)) { $__atomicNow[$__atomicItem.Name] = 1; if ($__atomicItem.Module) { continue }; if (-not $__atomicFunctions.ContainsKey($__atomicItem.Name) -or $__atomicFunctions[$__atomicItem.Name] -ne $__atomicItem.Definition) { $__atomicRecord.functions += ,@($__atomicItem.Name, $__atomicItem.Definition, [string][bool]$__atomicItem.ScriptBlock.IsFilter) } }",
		"foreach ($__atomicName in $__atomicFunctions.Keys) { if (-not $__atomicNow.ContainsKey($__atomicName)) { $__atomicRecord.removedFunctions += ,$__atomicName } }",
		"$__atomicNow = @{}",
		"foreach ($__atomicItem in [System.Environment]::GetEnvironmentVariables().GetEnumerator()) { $__atomicName = [string]$__atomicItem.Key; $__atomicNow[$__atomicName] = 1; if (-not $__atomicEnvironment.ContainsKey($__atomicName) -or $__atomicEnvironment[$__atomicName] -cne [string]$__atomicItem.Value) { $__atomicRecord.environment += ,@($__atomicName, [string]$__atomicItem.Value) } }",
		"foreach ($__atomicName in $__atomicEnvironment.Keys) { if (-not $__atomicNow.ContainsKey($__atomicName)) { $__atomicRecord.removedEnvironment += ,$__atomicName } }",
		`[System.IO.File]::WriteAllText(${powerShellQuote(outFile)}, (Microsoft.PowerShell.Utility\\ConvertTo-Json -InputObject $__atomicRecord -Depth 5 -Compress))`,
	].join("\n");
}

function emptyDefinitions(family: ShellFamily): {
	family: ShellFamily;
	path?: string;
	posixPath?: string;
	blockedProfiles?: number;
	modulePath?: string;
	options: ShellOption[];
	disabledBuiltins: string[];
	functions: ShellFunction[];
	aliases: ShellAlias[];
	globalAliases: ShellAlias[];
	suffixAliases: ShellAlias[];
	functionPath: string[];
	completionFunctions: string[];
	removedAliases: string[];
	removedFunctions: string[];
	environment: ShellVariable[];
	removedEnvironment: string[];
} {
	return {
		family,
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
}

/** Thrown when a capture's record is not what its script writes. */
export class ShellCaptureFormatError extends Error {}

/**
 * Read `alias -p` output: `alias [-- ]NAME='VALUE'` per alias, where VALUE is single-quoted and a `'` inside it is
 * written `'\''`. A value may span lines.
 */
function parseBashAliasListing(text: string): ShellAlias[] {
	const aliases: ShellAlias[] = [];
	let at = 0;
	while (at < text.length) {
		if (text[at] === "\n") {
			at++;
			continue;
		}
		if (!text.startsWith("alias ", at)) throw new ShellCaptureFormatError("alias listing");
		at += "alias ".length;
		if (text.startsWith("-- ", at)) at += 3;
		const equals = text.indexOf("=", at);
		if (equals < 0) throw new ShellCaptureFormatError("alias listing");
		const name = text.slice(at, equals);
		at = equals + 1;
		let value = "";
		while (at < text.length && text[at] !== "\n") {
			if (text[at] === "'") {
				const close = text.indexOf("'", at + 1);
				if (close < 0) throw new ShellCaptureFormatError("alias listing");
				value += text.slice(at + 1, close);
				at = close + 1;
			} else if (text[at] === "\\" && at + 1 < text.length) {
				value += text[at + 1];
				at += 2;
			} else {
				value += text[at];
				at++;
			}
		}
		aliases.push({ name, value });
	}
	return aliases;
}

const BASH_ON = "-s";

/** A name a POSIX shell can export; other entries of a process's environment pass through untouched. */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse what {@link bashCaptureScript} or {@link zshCaptureScript} wrote. `started` is the environment the shell
 * started with: the variables the startup files set, changed or removed are the difference.
 */
export function parsePosixCapture(
	family: "bash" | "zsh",
	record: string,
	started: NodeJS.ProcessEnv = {},
): ShellDefinitions {
	const fields = record.split("\0");
	// Every record is three NUL-terminated fields, so the text ends with a NUL and splits to one empty tail.
	if (fields.length % 3 !== 1 || fields[fields.length - 1] !== "") throw new ShellCaptureFormatError("record");
	const definitions = emptyDefinitions(family);
	const userOptions = new Map<string, boolean>();
	const defaultOptions = new Map<string, boolean>();
	const exported = new Map<string, string>();
	let sawExports = false;
	for (let index = 0; index + 2 < fields.length; index += 3) {
		if (fields[index] === "export") sawExports = true;
		const kind = fields[index]!;
		const name = fields[index + 1]!;
		const value = fields[index + 2]!;
		switch (kind) {
			case "path":
				definitions.path = value;
				break;
			case "posixpath":
				definitions.posixPath = value;
				break;
			case "aliases":
				definitions.aliases.push(...parseBashAliasListing(value));
				break;
			case "alias":
				definitions.aliases.push({ name, value });
				break;
			case "galias":
				definitions.globalAliases.push({ name, value });
				break;
			case "salias":
				definitions.suffixAliases.push({ name, value });
				break;
			case "option":
				if (family === "bash") definitions.options.push({ name, on: value === BASH_ON });
				else userOptions.set(name, value === "on");
				break;
			case "default":
				defaultOptions.set(name, value === "on");
				break;
			case "disabled":
				definitions.disabledBuiltins.push(name);
				break;
			case "fpath":
				definitions.functionPath.push(value);
				break;
			case "function":
				definitions.functions.push({ name, definition: value });
				break;
			case "completions":
				for (const match of value.matchAll(/(?:^|\s)-F\s+(\S+)/g)) definitions.completionFunctions.push(match[1]!);
				break;
			case "export":
				exported.set(name, value);
				break;
			default:
				throw new ShellCaptureFormatError(`record kind ${kind}`);
		}
	}
	for (const [name, on] of userOptions) {
		if (defaultOptions.get(name) !== on) definitions.options.push({ name, on });
	}
	for (const [name, value] of exported) {
		if (started[name] !== value) definitions.environment.push({ name, value });
	}
	// A record without exports (Git Bash) says nothing about removals.
	if (sawExports)
		for (const name of Object.keys(started)) {
			if (VARIABLE_NAME.test(name) && !exported.has(name)) definitions.removedEnvironment.push(name);
		}
	return definitions;
}

function stringList(value: unknown): string[] {
	if (value === undefined || value === null) return [];
	if (typeof value === "string") return [value];
	if (!Array.isArray(value)) throw new ShellCaptureFormatError("PowerShell record list");
	return value.map((item) => {
		if (typeof item !== "string") throw new ShellCaptureFormatError("PowerShell record item");
		return item;
	});
}

/** Rows of a PowerShell record list; ConvertTo-Json writes a list of one row as the row itself. */
function rows(value: unknown): string[][] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw new ShellCaptureFormatError("PowerShell record rows");
	if (value.every((item) => typeof item === "string")) return value.length === 0 ? [] : [stringList(value)];
	return value.map((row) => stringList(row));
}

/** Parse what {@link powerShellCaptureScript} wrote (UTF-8, with or without a byte order mark). */
export function parsePowerShellCapture(record: string): ShellDefinitions {
	let parsed: unknown;
	try {
		parsed = JSON.parse(record.replace(/^\uFEFF/, ""));
	} catch {
		throw new ShellCaptureFormatError("PowerShell record");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw new ShellCaptureFormatError("PowerShell record");
	const fields = parsed as Record<string, unknown>;
	const definitions = emptyDefinitions("powershell");
	if (typeof fields.path === "string") definitions.path = fields.path;
	if (typeof fields.modulePath === "string") definitions.modulePath = fields.modulePath;
	for (const row of rows(fields.aliases)) {
		const [name, value] = row;
		if (name !== undefined && value !== undefined) definitions.aliases.push({ name, value });
	}
	for (const row of rows(fields.functions)) {
		const [name, definition, filter] = row;
		if (name !== undefined && definition !== undefined)
			definitions.functions.push({ name, definition, filter: filter === "True" });
	}
	definitions.removedAliases.push(...stringList(fields.removedAliases));
	definitions.removedFunctions.push(...stringList(fields.removedFunctions));
	if (typeof fields.blockedProfiles === "number" && fields.blockedProfiles > 0)
		definitions.blockedProfiles = fields.blockedProfiles;
	for (const row of rows(fields.environment)) {
		const [name, value] = row;
		if (name !== undefined && value !== undefined) definitions.environment.push({ name, value });
	}
	definitions.removedEnvironment.push(...stringList(fields.removedEnvironment));
	return definitions;
}
