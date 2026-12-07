/**
 * Turn captured shell definitions into the file read before each command, and merge the captured PATH.
 *
 * The rendered file only defines things: options, disabled builtins, functions and aliases (and zsh's `fpath`). It
 * assigns no environment variable, so a command's own variables, Atomic's included, are never changed by it. PATH is
 * merged into the command's environment by {@link mergePathList} instead, where an explicit value still wins. The one
 * exception is Git Bash, where {@link pathOrderLine} only reorders entries the command's PATH already has.
 */
import { createHash } from "node:crypto";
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

/**
 * zsh options that describe how the shell was started or what its prompt does; a command's shell keeps its own. So does
 * `unset`: with the user's `NO_UNSET`, a command reading a variable that only the terminal set (unexported) would stop.
 * And so do `xtrace` and `verbose`, as bash commands never get the startup files' `set -x`: replayed, they would trace
 * the replay itself into every command's output.
 */
const ZSH_KEPT_OPTIONS = new Set([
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
]);

/** A name bash accepts for a function and an alias without quoting surprises. */
const BASH_FUNCTION_NAME = /^[A-Za-z0-9_.:+@%,][A-Za-z0-9_.:+@%,-]*$/;

/** A PowerShell function name usable after `function global:` without quoting. */
const POWERSHELL_FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export interface BashReplayOptions {
	/**
	 * Define each function in its own `eval` and silence each line, so one definition the running shell cannot parse
	 * leaves the rest in place. Slower to read; used when the plain file does not read back cleanly.
	 */
	readonly isolate: boolean;
	/** For definitions captured from zsh: the zsh that runs a zsh function, and its replay file. */
	readonly zsh?: { readonly shell: string; readonly replayFile: string };
	/** The file of the deferred functions (see {@link deferredBashFunctions}), read on the first call of one. */
	readonly deferredFunctionsFile?: string;
}

/**
 * `body` run with bash's xtrace off, then on again if it was. A command's shell traces from its first line when its
 * environment asks for it (`SHELLOPTS=xtrace`), and `BASH_XTRACEFD` can send the trace past the stderr that the loads
 * silence. A traced load would print the whole replay, its aliases and function bodies included
 * (`+ builtin eval $'…'`). Only the `builtin set +x` that turns tracing off is traced. `body` runs only once `$-` shows
 * tracing off: a `set` or `builtin` function, or a disabled `set`, can leave it on, and then nothing is read. `body`
 * defines the startup files' functions, `unset` or `set` among them, so what runs after it goes through `\builtin`.
 * The command's own variables are left alone: which branch runs records whether tracing was on.
 */
export function bashUntraced(body: string): string {
	return `case $- in *x*) \\builtin set +x; case $- in *x*) ;; *) ${body} ;; esac; \\builtin set -x ;; *) ${body} ;; esac`;
}

/**
 * A test, run in the function `caller`, that holds only when `<builtin> eval` runs bash's own `eval`, enabled, in that
 * function's frame. Its text then reaches no function. The evidence is bash's own name for the frame, in `FUNCNAME`:
 * `builtin` replaced by a function that passes its arguments on runs them a frame deeper, where `FUNCNAME` names that
 * function, and one that does nothing or only prints them can't make the first test hold and the second fail. A
 * disabled `eval` fails the first, and so does a `FUNCNAME` that was unset or replaced by a variable, which no longer
 * names the frame.
 */
function bashEvalIsOwn(builtin: "\\builtin" | "builtin", caller: string): string {
	return `${builtin} eval '[[ $\{FUNCNAME-} == ${caller} ]]' 2>/dev/null && ! ${builtin} eval '[[ $\{FUNCNAME-} != ${caller} ]]' 2>/dev/null`;
}

/**
 * The function a command's first line defines to run {@link bashEvalIsOwn} for the replay at `file`; it removes itself as
 * it runs. Its name ends in a hash of the path, so it is no function the command already has from its environment.
 */
function evalCheckName(file: string): string {
	return `__atomic_eval_check_${createHash("sha256").update(file).digest("hex").slice(0, 16)}`;
}

/**
 * The bash command that runs what `file` holds at a command's top level: `eval` of its text, where `.` would source it.
 * bash starts every error it reports in a non-interactive shell with the file the running function came from, so
 * functions read with `.` would name Atomic's private copy (`/tmp/atomic-1000/…/shell-startup.sh-…: line 6998: cd: …`),
 * a path a reader or a model then goes looking for. Read with `eval` they name no file: their errors start with the
 * shell's path as the command's own do (`/bin/bash: line 7: cd: …`), or with `environment:` in bash 5.1 and 5.2. The
 * deferred loader reads its file with `eval` too.
 *
 * The text is an argument of `builtin`, so it is read only when {@link bashEvalIsOwn} holds in a function of its own,
 * which must also be defined: a function of that name the environment made read-only stays, and fails the read too.
 * Otherwise, as when the environment brings a `builtin` function or BASH_ENV disables `eval`, the file is sourced with
 * `.`, which hands `builtin` only its path, and errors name it again.
 */
export function bashReadFile(file: string): string {
	const path = posixQuote(file);
	const check = evalCheckName(file);
	return `if ${check}() { \\builtin unset -f ${check}; ${bashEvalIsOwn("\\builtin", check)}; } && ${check}; then \\builtin eval "$(< ${path})"; else \\builtin . ${path}; fi`;
}

function definitionLine(definition: string, isolate: boolean): string {
	return isolate ? `eval ${posixQuote(definition)} 2>/dev/null` : definition;
}

function aliasLine(command: "alias" | "alias -g" | "alias -s", name: string, value: string, isolate: boolean): string {
	return `${command} -- ${posixQuote(`${name}=${value}`)}${isolate ? " 2>/dev/null" : ""}`;
}

/**
 * bash's builtins and reserved words. A zsh function with one of these names stays out of bash: run in a child zsh, a
 * `cd` or `export` would change that child instead of the command's own shell, and bash's builtin already does the job.
 */
const BASH_BUILTINS_AND_RESERVED_WORDS = new Set([
	"!",
	".",
	":",
	"[",
	"[[",
	"]]",
	"{",
	"}",
	"alias",
	"bg",
	"bind",
	"break",
	"builtin",
	"caller",
	"case",
	"cd",
	"command",
	"compgen",
	"complete",
	"compopt",
	"continue",
	"coproc",
	"declare",
	"dirs",
	"disown",
	"do",
	"done",
	"echo",
	"elif",
	"else",
	"enable",
	"esac",
	"eval",
	"exec",
	"exit",
	"export",
	"false",
	"fc",
	"fg",
	"fi",
	"for",
	"function",
	"getopts",
	"hash",
	"help",
	"history",
	"if",
	"in",
	"jobs",
	"kill",
	"let",
	"local",
	"logout",
	"mapfile",
	"popd",
	"printf",
	"pushd",
	"pwd",
	"read",
	"readarray",
	"readonly",
	"return",
	"select",
	"set",
	"shift",
	"shopt",
	"source",
	"suspend",
	"test",
	"then",
	"time",
	"times",
	"trap",
	"true",
	"type",
	"typeset",
	"ulimit",
	"umask",
	"unalias",
	"unset",
	"until",
	"wait",
	"while",
]);

/**
 * zsh builtins and reserved words bash has no command for. An alias that runs one of them runs in zsh instead, where
 * it means what it means at the user's prompt. (`which` and `log` are left out: bash finds the programs of those names.)
 */
const ZSH_ONLY_COMMANDS = new Set([
	"autoload",
	"bindkey",
	"bye",
	"chdir",
	"disable",
	"echotc",
	"echoti",
	"emulate",
	"end",
	"float",
	"foreach",
	"functions",
	"getln",
	"integer",
	"limit",
	"print",
	"private",
	"pushln",
	"r",
	"rehash",
	"repeat",
	"sched",
	"setopt",
	"ttyctl",
	"unfunction",
	"unhash",
	"unlimit",
	"unsetopt",
	"vared",
	"whence",
	"where",
	"zcompile",
	"zformat",
	"zle",
	"zmodload",
	"zparseopts",
	"zregexparse",
	"zstyle",
]);

/**
 * zsh's precommand modifiers bash has no word for. `nocorrect` only turns off spelling correction at the prompt and
 * `noglob` only stops filename generation, so the command after them is what runs: `alias cp='nocorrect cp'`.
 */
const ZSH_PRECOMMAND_MODIFIERS = /^\s*(?:(?:nocorrect|noglob|-)\s+)+/;

/** A name bash accepts for an alias: no blank, quote, `/`, `$`, backquote, `=` or operator character. */
const BASH_ALIAS_NAME = /^[^\s/$`'"\\;|&()<>=]+$/;

/** The command word an alias value starts with, when it is a plain word. */
const LEADING_COMMAND_WORD = /^\s*([^\s;|&<>()]+)/;

/** Commands whose `-i`, `-I` or `--interactive` asks before each file. */
const ASKING_COMMANDS = new Set(["rm", "cp", "mv", "ln"]);

/** Words that run the command after them, or set its environment, before the command word itself. */
const COMMAND_PREFIX_WORD = /^(?:[A-Za-z_][A-Za-z0-9_]*=.*|command|builtin|exec|nocorrect|noglob|-|sudo|doas|env)$/;

/**
 * The commands of `value` as the shell reads them, each as its words: split at `;`, `&`, `|` and newlines (not the `&`
 * or `|` of a redirection) and at blanks outside quotes, with quotes and backslashes removed as the shell removes them. Inside single quotes a backslash stays;
 * inside double quotes it escapes only `$`, `` ` ``, `"`, `\` and a newline.
 */
function shellCommandWords(value: string): string[][] {
	const commands: string[][] = [];
	let words: string[] = [];
	let word: string | undefined;
	let quote: "'" | '"' | undefined;
	/** Whether the character before this one was an unquoted, unescaped `<` or `>`. */
	let afterRedirect = false;
	const endWord = () => {
		if (word !== undefined) words.push(word);
		word = undefined;
	};
	for (let at = 0; at < value.length; at++) {
		const char = value[at]!;
		const next = value[at + 1];
		const redirecting = afterRedirect;
		afterRedirect = false;
		if (quote === "'") {
			if (char === "'") quote = undefined;
			else word = (word ?? "") + char;
		} else if (quote === '"') {
			if (char === '"') quote = undefined;
			else if (char === "\\" && next !== undefined && '$`"\\\n'.includes(next)) {
				if (next !== "\n") word = (word ?? "") + next;
				at++;
			} else word = (word ?? "") + char;
		} else if (char === "'" || char === '"') {
			quote = char;
			word ??= "";
		} else if (char === "\\" && next !== undefined) {
			if (next !== "\n") word = (word ?? "") + next;
			at++;
		} else if ((char === "&" || char === "|") && (redirecting || (char === "&" && next === ">"))) {
			// Part of a redirection (`2>&1`, `>&file`, `&>file`, `>|file`), not a command separator.
			word = (word ?? "") + char;
		} else if (char === ";" || char === "&" || char === "|" || char === "\n") {
			endWord();
			if (words.length > 0) commands.push(words);
			words = [];
		} else if (/\s/.test(char)) endWord();
		else {
			word = (word ?? "") + char;
			afterRedirect = char === "<" || char === ">";
		}
	}
	endWord();
	if (words.length > 0) commands.push(words);
	return commands;
}

/**
 * Whether an alias would make a command wait for an answer, such as RHEL's `alias rm='rm -i'`. A command has no input,
 * so `rm -i` reads end-of-file as "no": it removes nothing and often exits 0. Such aliases are not replayed. Each word
 * is read as the shell passes it on, so `r'm' -i` and `r\m -i` count as `rm -i`.
 */
export function isPromptingAlias(value: string): boolean {
	for (const words of shellCommandWords(value)) {
		let at = 0;
		while (at < words.length && COMMAND_PREFIX_WORD.test(words[at]!)) at++;
		const command = words[at]?.split("/").pop();
		if (command === undefined) continue;
		if (command === "read") return true;
		if (!ASKING_COMMANDS.has(command)) continue;
		for (const argument of words.slice(at + 1)) {
			if (argument === "--") break;
			if (
				argument === "--interactive" ||
				(argument.startsWith("--interactive=") && argument !== "--interactive=never")
			)
				return true;
			if (/^-[A-Za-z]*[iI]/.test(argument) && !argument.startsWith("--")) return true;
		}
	}
	return false;
}

/**
 * A function zsh has not loaded yet, as `functions` prints it: a stub that autoloads the body on first call. compinit
 * leaves hundreds of these for completion functions (`_git`, `_ls`), which only run at an interactive prompt.
 */
const ZSH_AUTOLOAD_STUB = /^\S+ \(\) \{\n\t# undefined\n\tbuiltin autoload -X\w*(?: [^\n]*)?\n\}\n?$/;

/** Whether a captured zsh function is a completion function compinit has not loaded, which no command calls. */
function isUnloadedCompletionFunction(name: string, definition: string): boolean {
	return name.startsWith("_") && ZSH_AUTOLOAD_STUB.test(definition);
}

/** Whether bash can have a function by this name that stands for a zsh one: not one of bash's builtins or words. */
function isBashFunctionNameForZsh(name: string): boolean {
	return BASH_FUNCTION_NAME.test(name) && !BASH_BUILTINS_AND_RESERVED_WORDS.has(name);
}

/** Whether a zsh function gets a bash function that runs it in zsh. */
function isTrampolinedZshFunction(fn: ShellFunction): boolean {
	return isBashFunctionNameForZsh(fn.name) && !isUnloadedCompletionFunction(fn.name, fn.definition);
}

/** What a zsh alias becomes for bash: an alias of the same command, a function that expands it in zsh, or nothing. */
export type ZshAliasTranslation =
	| { readonly kind: "alias"; readonly value: string }
	| { readonly kind: "zsh" }
	| { readonly kind: "none" };

/** The other zsh definitions an alias can lead to. */
export type ZshAliasContext = Pick<ShellDefinitions, "aliases" | "functions">;

/** The command an alias finally runs, following aliases that start with another alias the way the shell expands them. */
function finalCommandWord(value: string, context: ZshAliasContext | undefined): string | undefined {
	const seen = new Set<string>();
	let command = LEADING_COMMAND_WORD.exec(value.replace(ZSH_PRECOMMAND_MODIFIERS, ""))?.[1];
	while (command !== undefined && !seen.has(command)) {
		seen.add(command);
		const next = context?.aliases.find((alias) => alias.name === command);
		if (next === undefined) break;
		command = LEADING_COMMAND_WORD.exec(next.value.replace(ZSH_PRECOMMAND_MODIFIERS, ""))?.[1] ?? command;
	}
	return command;
}

/**
 * Translate one zsh alias for bash. Precommand modifiers bash lacks are dropped (`nocorrect cp` runs `cp`); an alias
 * whose command only zsh has (`print`, `whence`) expands in zsh; anything else stays a bash alias with the same text.
 * An alias named after one of bash's builtins or words (`alias cd=z`) is left out when what it runs is a zsh function
 * or a command only zsh has: run in a child zsh, `cd` would change that child's folder, not the command's.
 */
export function translateZshAlias(name: string, value: string, context?: ZshAliasContext): ZshAliasTranslation {
	if (!BASH_ALIAS_NAME.test(name)) return { kind: "none" };
	const stripped = value.replace(ZSH_PRECOMMAND_MODIFIERS, "");
	if (stripped.trim() === "") return { kind: "none" };
	const command = finalCommandWord(stripped, context);
	const runsInZsh =
		command !== undefined &&
		(ZSH_ONLY_COMMANDS.has(command) || context?.functions.some((fn) => fn.name === command) === true);
	if (BASH_BUILTINS_AND_RESERVED_WORDS.has(name) && runsInZsh) return { kind: "none" };
	const leading = LEADING_COMMAND_WORD.exec(stripped)?.[1];
	if (leading !== undefined && ZSH_ONLY_COMMANDS.has(leading))
		return isBashFunctionNameForZsh(name) ? { kind: "zsh" } : { kind: "none" };
	return { kind: "alias", value: stripped };
}

/**
 * Git's `bin\\bash.exe` puts its own `/mingw64/bin` and `/usr/bin` before the PATH it is given, so a tool the user's
 * `~/.bashrc` put first would lose to Git's copy. This line moves each recorded entry the command's PATH has back to
 * the front, in the recorded order; an entry the command's PATH lacks stays out.
 */
function pathOrderLine(posixPath: string): string {
	const entries = posixPath
		.split(":")
		.filter((entry) => entry !== "")
		.reverse()
		.map(posixQuote)
		.join(" ");
	return `__atomic_path=":$PATH:"; for __atomic_entry in ${entries}; do case "$__atomic_path" in *":$__atomic_entry:"*) __atomic_path=":$__atomic_entry\${__atomic_path/":$__atomic_entry:"/:}" ;; esac; done; PATH="\${__atomic_path:1:\${#__atomic_path}-2}"; \\builtin unset __atomic_path __atomic_entry`;
}

/** Words in shell text that could name a function. */
const FUNCTION_NAME_WORD = /[A-Za-z0-9_.:+@%,-]+/g;

/** The words of each function's text that could name a function, read once per set of definitions. */
function functionWords(definitions: ShellDefinitions): Map<ShellFunction, ReadonlySet<string>> {
	return new Map(definitions.functions.map((fn) => [fn, new Set(fn.definition.match(FUNCTION_NAME_WORD) ?? [])]));
}

/** Which bash functions a command gets, and which of those it defines only on first call. */
interface BashFunctionPlan {
	readonly replayed: readonly ShellFunction[];
	readonly deferred: readonly ShellFunction[];
}

/** Each set of definitions' plan, worked out once: a load renders both files from it, and a failed command's hint reads it. */
const bashFunctionPlans = new WeakMap<ShellDefinitions, BashFunctionPlan>();

function bashFunctionPlan(definitions: ShellDefinitions): BashFunctionPlan {
	const known = bashFunctionPlans.get(definitions);
	if (known !== undefined) return known;
	const words = functionWords(definitions);
	const byName = new Map(definitions.functions.map((fn) => [fn.name, fn]));
	const aliasWords = definitions.aliases.flatMap((alias) => alias.value.match(FUNCTION_NAME_WORD) ?? []);

	// Every function but Tab completion's own, and those a kept function or an alias names, found by name in their text.
	const completion = new Set(definitions.completionFunctions);
	const kept = new Set(definitions.functions.filter((fn) => !completion.has(fn.name)).map((fn) => fn.name));
	const pending: Iterable<string>[] = [
		...definitions.functions.filter((fn) => !completion.has(fn.name)).map((fn) => words.get(fn)!),
		aliasWords,
	];
	while (pending.length > 0) {
		for (const word of pending.pop()!) {
			const fn = byName.get(word);
			if (fn === undefined || kept.has(word)) continue;
			kept.add(word);
			pending.push(words.get(fn)!);
		}
	}
	const replayed = definitions.functions.filter((fn) => kept.has(fn.name));

	const named = new Set<string>(aliasWords);
	for (const fn of replayed) if (!fn.name.startsWith("_")) for (const word of words.get(fn)!) named.add(word);
	// A call-stack reader stays defined. So does every function that calls, by name, one that reads past its own
	// caller: deferred, that function's first call would put its stub's frame among the callers the reader reads. A
	// reader of only `$FUNCNAME` or `${FUNCNAME[1]}` sees the same names either way. A computed call isn't seen.
	const callers = new Map<string, ShellFunction[]>();
	for (const fn of replayed)
		for (const word of words.get(fn)!) {
			if (word === fn.name) continue;
			const list = callers.get(word);
			if (list === undefined) callers.set(word, [fn]);
			else list.push(fn);
		}
	const stackBound = new Set<string>();
	const bound = replayed
		.filter((fn) => READS_CALL_STACK.test(fn.definition.replace(OWN_FRAMES, "")))
		.map((fn) => fn.name);
	while (bound.length > 0) {
		const name = bound.pop()!;
		if (stackBound.has(name)) continue;
		stackBound.add(name);
		for (const caller of callers.get(name) ?? []) if (!stackBound.has(caller.name)) bound.push(caller.name);
	}
	const deferred = replayed.filter(
		(fn) =>
			fn.name.startsWith("_") &&
			!named.has(fn.name) &&
			!stackBound.has(fn.name) &&
			!READS_CALL_STACK.test(fn.definition),
	);
	const plan = { replayed, deferred };
	bashFunctionPlans.set(definitions, plan);
	return plan;
}

/**
 * The bash functions a command gets: all of them except Tab completion's own, the functions `complete -F` names, when
 * no other function or alias names them. bash-completion, git and oh-my-bash register many of these, and only an
 * interactive prompt calls them. Every other function stays: a completion function calls the command it completes
 * (nvm's `__nvm` calls `nvm`), and a helper can be called by a computed name, so neither says a function is unused.
 */
export function replayedBashFunctions(definitions: ShellDefinitions): ShellFunction[] {
	return [...bashFunctionPlan(definitions).replayed];
}

/**
 * The replayed bash functions a command defines only when one of them is first called: those whose names start with
 * `_` that no alias and no function without a leading `_` names, and that neither read the call stack nor call a
 * function that does. Tab completion and prompt frameworks define hundreds
 * of these (git's `_git_*`, oh-my-bash's `_omb_*`), which commands rarely call, often by a computed name
 * (`"_git_$command"`). Deferring them keeps each command's start short; any call still runs the function's own body.
 */
export function deferredBashFunctions(definitions: ShellDefinitions): ShellFunction[] {
	return [...bashFunctionPlan(definitions).deferred];
}

/**
 * A function that reads the call stack: its first call runs under its stub, one frame deeper, so `${FUNCNAME[1]}` would
 * name the stub instead of its caller. oh-my-bash's delayed aliases redefine their caller by that name.
 */
const READS_CALL_STACK = /\b(?:FUNCNAME|BASH_SOURCE|BASH_LINENO|caller)\b/;

/** Reads of a function's own name and its caller's, which a deferred caller's stub doesn't change. */
const OWN_FRAMES = /\$\{FUNCNAME(?:\[[01]\])?\}|\$FUNCNAME\b(?!\[)/g;

/**
 * The name of the loader each deferred function's stub calls, which removes itself and then defines every deferred
 * function: `__atomic_load_functions`, lengthened until no function of the startup files has it.
 */
function deferredLoaderName(definitions: ShellDefinitions): string {
	const taken = new Set(definitions.functions.map((fn) => fn.name));
	let name = "__atomic_load_functions";
	while (taken.has(name)) name += "_";
	return name;
}

/**
 * The file a command reads when it first calls a deferred function: their definitions, read with extglob on as the
 * other functions are, which replace the stubs. It runs after the startup files' functions and aliases are defined, so
 * its own commands go through `\builtin`. Its last line sets the loader's guard to 0, which is how the loader learns
 * the whole file ran.
 */
export function renderDeferredBashFunctions(definitions: ShellDefinitions, options: { isolate: boolean }): string {
	return [
		"\\builtin shopt -q extglob || { __atomic_extglob_off=1; \\builtin shopt -s extglob; }",
		...deferredBashFunctions(definitions).map((fn) => definitionLine(fn.definition, options.isolate)),
		`[[ -z $\{__atomic_extglob_off-} ]] || \\builtin shopt -u extglob; \\builtin unset __atomic_extglob_off`,
		`${deferredLoaderName(definitions)}_ran=0`,
		"",
	].join("\n");
}

/** The file bash reads before each command, with {@link bashReadFile}. */
export function renderBashReplay(definitions: ShellDefinitions, options: BashReplayOptions): string {
	const lines = ["unalias -a", "shopt -s expand_aliases"];
	if (definitions.family === "bash") {
		// A function the startup files defined with extglob on can use its patterns even if they turned it off later:
		// extglob matters when bash reads a definition, so it is on while the functions are defined.
		lines.push("shopt -s extglob 2>/dev/null");
		const file = options.deferredFunctionsFile;
		const deferred = new Set(file === undefined ? [] : deferredBashFunctions(definitions).map((fn) => fn.name));
		const loader = deferredLoaderName(definitions);
		for (const fn of replayedBashFunctions(definitions))
			lines.push(
				deferred.has(fn.name)
					? // `${1+"$@"}`: bash before 4.4 calls "$@" without arguments unbound under `set -u`.
						definitionLine(`${fn.name}() { ${loader} && ${fn.name} \${1+"$@"}; }`, options.isolate)
					: definitionLine(fn.definition, options.isolate),
			);
		// The loader runs once and removes itself: a stub its file does not replace then fails, instead of calling itself.
		// It turns tracing off first and reads its file only once tracing is off (see {@link bashUntraced}). A traced
		// command then shows the stub's call, bash's `case` before `builtin set +x` and that command, and after a failed
		// load its final `[[ ]]`; a load that succeeds turns tracing back on as its last step. Which branch of its `case`
		// runs records whether tracing was on. Its state is its guard variable, set only by assignments: 1 while it loads,
		// 0 once its file's last line ran, and 2 once a call has returned that success, so a later call fails. A `builtin`
		// function that passes `set` on would set its own positional parameters, not the loader's, so it keeps none. It
		// reads and evaluates its file only when {@link bashEvalIsOwn} holds where it runs, so no function gets the text;
		// otherwise, as when the startup files or the command disabled `eval`, it sources the file with `.`. Startup files
		// can define `eval`, `.`, `unset` or `set` functions, so it calls those through `builtin`; its status comes from
		// `[[ ]]`, which no function can replace.
		if (file !== undefined && deferred.size > 0) {
			const ran = `${loader}_ran`;
			const path = posixQuote(file);
			const load = `[[ -n $\{${ran}-} ]] || { ${ran}=1; builtin unset -f ${loader}; if ${bashEvalIsOwn("builtin", loader)}; then { builtin eval "$(< ${path})"; } 2>/dev/null; else builtin . ${path} 2>/dev/null; fi; }`;
			lines.push(
				`${loader}() { case $- in *x*) builtin set +x; case $- in *x*) ;; *) ${load} ;; esac; if [[ $\{${ran}-} == 0 ]]; then ${ran}=2; builtin set -x; else builtin set -x; [[ $\{${ran}-} == 0 ]]; fi ;; *) ${load}; [[ $\{${ran}-} == 0 ]] && ${ran}=2 ;; esac; }`,
			);
		}
		// The startup files' functions are defined from here on, so Atomic's own commands go through `\builtin`.
		const on = definitions.options.filter((option) => option.on && BASH_REPLAYED_OPTIONS.has(option.name));
		const off = definitions.options.filter((option) => !option.on && BASH_REPLAYED_OPTIONS.has(option.name));
		if (on.length > 0) lines.push(`\\builtin shopt -s ${on.map((option) => option.name).join(" ")} 2>/dev/null`);
		if (off.length > 0) lines.push(`\\builtin shopt -u ${off.map((option) => option.name).join(" ")} 2>/dev/null`);
		if (definitions.disabledBuiltins.length > 0)
			lines.push(`\\builtin enable -n ${definitions.disabledBuiltins.map(posixQuote).join(" ")} 2>/dev/null`);
		for (const alias of definitions.aliases)
			if (!isPromptingAlias(alias.value)) lines.push(aliasLine("alias", alias.name, alias.value, options.isolate));
		if (definitions.posixPath !== undefined) lines.push(pathOrderLine(definitions.posixPath));
		return `${lines.join("\n")}\n`;
	}
	const zsh = options.zsh;
	// A bash function that runs `script` in zsh after its replay, with the function's name and arguments as "$@".
	const trampoline = (name: string, script: string) =>
		zsh === undefined
			? undefined
			: definitionLine(
					`${name}() { ${posixQuote(zsh.shell)} -f -c ${posixQuote(script)} ${posixQuote(zsh.replayFile)} ${posixQuote(name)} "$@"; }`,
					options.isolate,
				);
	for (const fn of definitions.functions) {
		if (!isTrampolinedZshFunction(fn)) continue;
		// zsh -c's first argument after the script is $0: the replay file, sourced before the function runs.
		const line = trampoline(fn.name, '. "$0"; "$@"');
		if (line !== undefined) lines.push(line);
	}
	// A user who turned off zsh's ALIASES option never has an alias expanded; bash shouldn't either.
	const aliasesOn = !definitions.options.some((option) => option.name === "aliases" && !option.on);
	for (const alias of aliasesOn ? definitions.aliases : []) {
		if (isPromptingAlias(alias.value)) continue;
		const translation = translateZshAlias(alias.name, alias.value, definitions);
		if (translation.kind === "alias") lines.push(aliasLine("alias", alias.name, translation.value, options.isolate));
		else if (translation.kind === "zsh") {
			// zsh expands an alias only in text it parses, so the arguments go through `eval` as "$@", never as text.
			const line = trampoline(alias.name, '. "$0"; __atomic_alias=$1; shift; eval "$__atomic_alias \\"\\$@\\""');
			if (line !== undefined) lines.push(line);
		}
	}
	return `${lines.join("\n")}\n`;
}

/**
 * Whether the replay gives the shell that runs commands a `cd` of the startup files: an alias or a function it defines,
 * left out where the replay leaves it out (a prompting alias, or a zsh `cd` that bash keeps as its own builtin).
 */
export function replayDefinesCd(definitions: ShellDefinitions, runner: "bash" | "zsh" | "powershell"): boolean {
	if (definitions.family === "powershell")
		return [...definitions.aliases, ...definitions.functions].some((item) => item.name.toLowerCase() === "cd");
	const alias = definitions.aliases.find((item) => item.name === "cd" && !isPromptingAlias(item.value));
	if (runner === "zsh")
		return (
			alias !== undefined ||
			definitions.functions.some((fn) => fn.name === "cd" && !isUnloadedCompletionFunction(fn.name, fn.definition))
		);
	if (definitions.family === "bash")
		return alias !== undefined || replayedBashFunctions(definitions).some((fn) => fn.name === "cd");
	const aliasesOn = !definitions.options.some((option) => option.name === "aliases" && !option.on);
	return aliasesOn && alias !== undefined && translateZshAlias("cd", alias.value, definitions).kind === "alias";
}

/** The file zsh sources: before each command when zsh runs commands, and before running one of the user's functions. */
export function renderZshReplay(definitions: ShellDefinitions, options: { isolate: boolean }): string {
	const lines = ["unalias -m '*' 2>/dev/null", "unalias -sm '*' 2>/dev/null"];
	for (const option of definitions.options) {
		if (ZSH_KEPT_OPTIONS.has(option.name)) continue;
		lines.push(`${option.on ? "setopt" : "unsetopt"} ${posixQuote(option.name)} 2>/dev/null`);
	}
	if (definitions.functionPath.length > 0) lines.push(`fpath=(${definitions.functionPath.map(posixQuote).join(" ")})`);
	for (const fn of definitions.functions) {
		// Sourced before every command zsh runs: leaving out the unloaded completion stubs keeps that to a few ms.
		if (isUnloadedCompletionFunction(fn.name, fn.definition)) continue;
		lines.push(definitionLine(fn.definition, options.isolate));
	}
	for (const alias of definitions.aliases)
		if (!isPromptingAlias(alias.value)) lines.push(aliasLine("alias", alias.name, alias.value, options.isolate));
	for (const alias of definitions.globalAliases)
		lines.push(aliasLine("alias -g", alias.name, alias.value, options.isolate));
	for (const alias of definitions.suffixAliases)
		lines.push(aliasLine("alias -s", alias.name, alias.value, options.isolate));
	return `${lines.join("\n")}\n`;
}

/**
 * zsh parses all of a `zsh -c` command before it runs any of it, so aliases a line of the command defines never apply
 * to the rest. When zsh runs commands it is started with `ZDOTDIR` pointing at a private directory holding this
 * `.zshenv`, which zsh reads before parsing: it puts the user's `ZDOTDIR` back, reads their own `.zshenv` as zsh would
 * have, then the replay.
 */
export function renderZshEnvironmentFile(replayFile: string, userZdotdir: string | undefined): string {
	return [
		userZdotdir === undefined ? "unset ZDOTDIR" : `ZDOTDIR=${posixQuote(userZdotdir)}`,
		`if [[ -r "\${ZDOTDIR:-$HOME}/.zshenv" ]]; then . "\${ZDOTDIR:-$HOME}/.zshenv"; fi`,
		`. ${posixQuote(replayFile)} 2>/dev/null`,
		"",
	].join("\n");
}

/**
 * PowerShell provider calls through `$ExecutionContext` rather than `Set-Alias` or `Remove-Item`: a cmdlet loads its
 * module first, which adds about 130 ms to every command. Each call is in its own `try` so a read-only or constant
 * name the profile could not change either stays as it is without an error.
 */
const POWERSHELL_ITEMS = "$ExecutionContext.SessionState.InvokeProvider.Item";

/** A caught error still lands in `$Error`: take it back out, so a command's `$Error` starts as it would without this. */
const POWERSHELL_FORGET_ERROR = "if ($Error.Count) { $Error.RemoveAt(0) }";

function powerShellRemoveLine(drive: "Alias" | "Function", name: string): string {
	const path = powerShellQuote(`${drive}:\\${name}`);
	return `if (${POWERSHELL_ITEMS}.Exists(${path}, $true, $true)) { try { ${POWERSHELL_ITEMS}.Remove(@(${path}), $false, $true, $true) } catch { ${POWERSHELL_FORGET_ERROR} } }`;
}

function powerShellFunctionLine(fn: ShellFunction, isolate: boolean): string {
	const keyword = fn.filter ? "filter" : "function";
	if (POWERSHELL_FUNCTION_NAME.test(fn.name)) {
		const definition = `${keyword} global:${fn.name} {${fn.definition}}`;
		return isolate
			? `try { . ([ScriptBlock]::Create(${powerShellQuote(definition)})) } catch { ${POWERSHELL_FORGET_ERROR} }`
			: definition;
	}
	// A script block's IsFilter can't be set from a script; a `process` block runs once per input as a filter's body does.
	const body = fn.filter ? `process {${fn.definition}}` : fn.definition;
	return `try { $null = ${POWERSHELL_ITEMS}.Set(@(${powerShellQuote(`Function:\\${fn.name}`)}), [ScriptBlock]::Create(${powerShellQuote(body)}), $true, $true) } catch { ${POWERSHELL_FORGET_ERROR} }`;
}

/** The script PowerShell runs before each command. */
export function renderPowerShellReplay(definitions: ShellDefinitions, options: { isolate: boolean }): string {
	const lines: string[] = [];
	for (const name of definitions.removedAliases) lines.push(powerShellRemoveLine("Alias", name));
	for (const name of definitions.removedFunctions) lines.push(powerShellRemoveLine("Function", name));
	for (const fn of definitions.functions) lines.push(powerShellFunctionLine(fn, options.isolate));
	for (const alias of definitions.aliases) {
		// A built-in alias the profile changed can be read-only: remove it first, as the profile had to.
		lines.push(powerShellRemoveLine("Alias", alias.name));
		lines.push(
			`try { $null = ${POWERSHELL_ITEMS}.Set(@(${powerShellQuote(`Alias:\\${alias.name}`)}), ${powerShellQuote(alias.value)}, $true, $true) } catch { ${POWERSHELL_FORGET_ERROR} }`,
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
