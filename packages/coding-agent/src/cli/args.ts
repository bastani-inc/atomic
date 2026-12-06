/**
 * CLI argument parsing and help display
 */

import type { ThinkingLevel } from "@bastani/atomic-agent-core";
import chalk from "chalk";
import {
	APP_NAME,
	CONFIG_DIR_NAME,
	ENV_AGENT_DIR,
	ENV_DEBUG,
	ENV_OFFLINE,
	ENV_PACKAGE_DIR,
	ENV_SELF_UPDATE_COMMAND,
	ENV_SESSION_DIR,
	ENV_SHARE_VIEWER_URL,
	ENV_TELEMETRY,
} from "../config.js";
import type { ExtensionFlag } from "../core/extensions/types.ts";
import { StorageConfigError, StorageError } from "../core/storage/errors.js";
import { validateStoragePrefix } from "../core/storage/prefix.js";
import type { StorageFlagArgument } from "../core/storage/process-selection.js";
import { isValidThinkingLevel, VALID_THINKING_LEVELS } from "../core/thinking-levels.ts";
import { getToolListError } from "../core/tool-list-entries.js";
import {
	BUILTIN_HELP_TOOL_NAMES,
	type BuiltinHelpToolName,
	DEFAULT_BUILTIN_SELECTION_EXTRA_TOOLS,
	defaultToolNamesFor,
} from "../core/tools/builtin-tool-names.js";

export type Mode = "text" | "json" | "rpc";

export interface Args {
	provider?: string;
	model?: string;
	apiKey?: string;
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	thinking?: ThinkingLevel;
	continue?: boolean;
	resume?: boolean;
	help?: boolean;
	version?: boolean;
	mode?: Mode;
	name?: string;
	noSession?: boolean;
	session?: string;
	import?: string;
	sessionId?: string;
	fork?: string;
	sessionDir?: string;
	sessionStorePath?: string;
	sessionPrefix?: string;
	storage?: StorageFlagArgument;
	snapshotsEnabled?: boolean;
	snapshotsStorage?: string;
	snapshotsCredentialFile?: string;
	snapshotsBaseStorage?: string;
	snapshotsBaseCredentialFile?: string;
	snapshotsChain?: string;
	snapshotsEngine?: string;
	models?: string[];
	/** `--fallback-models`: the only models this run may fall back to, in order. */
	fallbackModels?: string[];
	/** `--no-fallback`: this run never falls back to another model. */
	noFallback?: boolean;
	tools?: string[];
	excludeTools?: string[];
	noTools?: boolean;
	noBuiltinTools?: boolean;
	extensions?: string[];
	noExtensions?: boolean;
	noBuiltinExtensions?: boolean;
	noMcp?: boolean;
	print?: boolean;
	export?: string;
	noSkills?: boolean;
	skills?: string[];
	promptTemplates?: string[];
	noPromptTemplates?: boolean;
	themes?: string[];
	useTheme?: string;
	noThemes?: boolean;
	noContextFiles?: boolean;
	listModels?: string | true;
	offline?: boolean;
	debug?: boolean;
	verbose?: boolean;
	projectTrustOverride?: boolean;
	messages: string[];
	fileArgs: string[];
	/** Unknown flags (potentially extension flags) - map of flag name to value */
	unknownFlags: Map<string, boolean | string>;
	diagnostics: Array<{ type: "warning" | "error"; message: string }>;
}

export { isValidThinkingLevel };

/**
 * Insert forced option arguments (e.g. a dedicated entry point's `--mode rpc`)
 * immediately before the first `--` end-of-options terminator parseArgs reads,
 * or append them when no terminator is present, unless the last argument would
 * read them as its value: then they go before it. Keeps the forced options parsed
 * as options (never literal message text or another option's value) while
 * preserving last-option-wins semantics, since caller options can only appear
 * before the terminator.
 */
export function insertForcedOptionsBeforeTerminator(args: string[], forced: string[]): string[] {
	const starts = argumentStarts(args);
	const terminatorIndex = starts.find((start) => args[start] === "--");
	const appended = argumentStarts([...args, ...forced]).includes(args.length);
	const insertAt = terminatorIndex ?? (appended ? args.length : (starts.at(-1) ?? 0));
	return [...args.slice(0, insertAt), ...forced, ...args.slice(insertAt)];
}

export function parseArgs(args: string[]): Args {
	return parseArgumentList(args, []);
}

export function argumentStarts(args: string[]): number[] {
	const starts: number[] = [];
	try {
		parseArgumentList(args, starts);
	} catch (error) {
		if (!(error instanceof StorageError)) throw error;
	}
	return starts;
}

function parseArgumentList(args: string[], starts: number[]): Args {
	const result: Args = {
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		diagnostics: [],
	};
	const setUnknownFlag = (name: string, value: boolean | string): void => {
		result.unknownFlags.delete(name);
		result.unknownFlags.set(name, value);
	};

	for (let i = 0; i < args.length; i++) {
		starts.push(i);
		const arg = args[i];

		if (arg === "--") {
			result.messages.push(...args.slice(i + 1));
			break;
		}

		if (arg === "--help" || arg === "-h") {
			result.help = true;
		} else if (arg === "--version" || arg === "-v") {
			result.version = true;
		} else if (arg === "--mode") {
			const mode = args[i + 1];
			if (mode === undefined || mode.startsWith("-")) {
				result.diagnostics.push({ type: "error", message: "--mode requires text, json, or rpc" });
				continue;
			}
			i++;
			if (mode !== "text" && mode !== "json" && mode !== "rpc") {
				result.diagnostics.push({
					type: "error",
					message: `Invalid mode "${mode}". Valid values: text, json, rpc`,
				});
				continue;
			}
			result.mode = mode;
		} else if (arg === "--continue" || arg === "-c") {
			result.continue = true;
		} else if (arg === "--resume" || arg === "-r") {
			result.resume = true;
		} else if (arg === "--provider" && i + 1 < args.length) {
			result.provider = args[++i];
		} else if (arg === "--model" && i + 1 < args.length) {
			result.model = args[++i];
		} else if (arg === "--api-key" && i + 1 < args.length) {
			result.apiKey = args[++i];
		} else if (arg === "--system-prompt" && i + 1 < args.length) {
			result.systemPrompt = args[++i];
		} else if (arg === "--append-system-prompt" && i + 1 < args.length) {
			result.appendSystemPrompt = result.appendSystemPrompt ?? [];
			result.appendSystemPrompt.push(args[++i]);
		} else if (arg === "--name" || arg === "-n") {
			if (i + 1 < args.length) {
				result.name = args[++i];
			} else {
				result.diagnostics.push({ type: "error", message: "--name requires a value" });
			}
		} else if (arg === "--no-session") {
			result.noSession = true;
		} else if (arg === "--session" && i + 1 < args.length) {
			result.session = args[++i];
		} else if (arg === "--import" && i + 1 < args.length) {
			result.import = args[++i];
		} else if (arg === "--session-id" && i + 1 < args.length) {
			result.sessionId = args[++i];
		} else if (arg === "--fork" && i + 1 < args.length) {
			result.fork = args[++i];
		} else if (arg === "--session-dir") {
			if (i + 1 === args.length) throw new StorageConfigError("cli", "--session-dir", "directory-required");
			result.sessionDir = args[++i];
		} else if (arg === "--session-store") {
			if (i + 1 === args.length) throw new StorageConfigError("cli", arg, "path-required");
			result.sessionStorePath = args[++i];
		} else if (arg === "--session-prefix") {
			if (i + 1 === args.length) throw new StorageConfigError("cli", arg, "prefix-required");
			result.sessionPrefix = args[++i];
		} else if (arg === "--storage" || arg === "--storage-file") {
			if (i + 1 === args.length) {
				throw new StorageConfigError("cli", arg, arg === "--storage" ? "selection-required" : "path-required");
			}
			if (result.storage !== undefined && result.storage.flag !== arg) {
				throw new StorageConfigError("cli", "--storage, --storage-file", "conflicting-flags");
			}
			result.storage = { flag: arg, value: args[++i] };
		} else if (arg === "--snapshots") {
			result.snapshotsEnabled = true;
		} else if (arg === "--no-snapshots") {
			result.snapshotsEnabled = false;
		} else if (arg === "--snapshots-storage") {
			if (i + 1 === args.length || args[i + 1]?.startsWith("-")) {
				result.diagnostics.push({
					type: "error",
					message: "--snapshots-storage requires a storage URL (az://, s3://, gs://, or file://)",
				});
				continue;
			}
			result.snapshotsStorage = args[++i];
		} else if (arg === "--snapshots-credential-file") {
			if (i + 1 === args.length || args[i + 1]?.startsWith("-")) {
				result.diagnostics.push({
					type: "error",
					message: "--snapshots-credential-file requires a path to a JSON credential file",
				});
				continue;
			}
			result.snapshotsCredentialFile = args[++i];
		} else if (arg === "--snapshots-base-storage") {
			if (i + 1 === args.length || args[i + 1]?.startsWith("-")) {
				result.diagnostics.push({
					type: "error",
					message: "--snapshots-base-storage requires a storage URL (az://, s3://, gs://, or file://)",
				});
				continue;
			}
			result.snapshotsBaseStorage = args[++i];
		} else if (arg === "--snapshots-base-credential-file") {
			if (i + 1 === args.length || args[i + 1]?.startsWith("-")) {
				result.diagnostics.push({
					type: "error",
					message: "--snapshots-base-credential-file requires a path to a JSON credential file",
				});
				continue;
			}
			result.snapshotsBaseCredentialFile = args[++i];
		} else if (arg === "--snapshots-chain") {
			if (i + 1 === args.length || args[i + 1]?.startsWith("-")) {
				result.diagnostics.push({
					type: "error",
					message: "--snapshots-chain requires a chain identifier",
				});
				continue;
			}
			result.snapshotsChain = args[++i];
		} else if (arg === "--snapshots-engine") {
			if (i + 1 === args.length || args[i + 1]?.startsWith("-")) {
				result.diagnostics.push({
					type: "error",
					message: "--snapshots-engine requires auto, metadata-only, or content",
				});
				continue;
			}
			result.snapshotsEngine = args[++i];
		} else if (arg === "--models" && i + 1 < args.length) {
			result.models = args[++i]
				.split(",")
				.map((s) => s.trim())
				.filter((pattern) => pattern.length > 0);
		} else if (arg === "--fallback-models") {
			const value = args[i + 1];
			const fallbackModels = value
				?.split(",")
				.map((s) => s.trim())
				.filter((model) => model.length > 0);
			if (fallbackModels === undefined || fallbackModels[0]?.startsWith("-")) {
				result.diagnostics.push({
					type: "error",
					message: "--fallback-models requires a comma-separated list of provider/model IDs",
				});
				continue;
			}
			i++;
			result.fallbackModels = fallbackModels;
		} else if (arg === "--no-fallback") {
			result.noFallback = true;
		} else if (arg === "--no-tools" || arg === "-nt") {
			result.noTools = true;
		} else if (arg === "--no-builtin-tools" || arg === "-nbt") {
			result.noBuiltinTools = true;
		} else if ((arg === "--tools" || arg === "-t") && i + 1 < args.length) {
			const tools = args[++i]
				.split(",")
				.map((s) => s.trim())
				.filter((name) => name.length > 0);
			const error = getToolListError(tools);
			if (error) result.diagnostics.push({ type: "error", message: `${arg}: ${error}` });
			else result.tools = tools;
		} else if ((arg === "--exclude-tools" || arg === "-xt") && i + 1 < args.length) {
			result.excludeTools = args[++i]
				.split(",")
				.map((s) => s.trim())
				.filter((name) => name.length > 0);
		} else if (arg === "--thinking" && i + 1 < args.length) {
			const level = args[++i];
			if (isValidThinkingLevel(level)) {
				result.thinking = level;
			} else {
				result.diagnostics.push({
					type: "warning",
					message: `Invalid thinking level "${level}". Valid values: ${VALID_THINKING_LEVELS.join(", ")}`,
				});
			}
		} else if (arg === "--print" || arg === "-p") {
			result.print = true;
			const next = args[i + 1];
			if (next !== undefined && !next.startsWith("@") && (!next.startsWith("-") || next.startsWith("---"))) {
				result.messages.push(next);
				i++;
			}
		} else if (arg === "--export" && i + 1 < args.length) {
			result.export = args[++i];
		} else if ((arg === "--extension" || arg === "-e") && i + 1 < args.length) {
			result.extensions = result.extensions ?? [];
			result.extensions.push(args[++i]);
		} else if (arg === "--no-extensions" || arg === "-ne") {
			result.noExtensions = true;
		} else if (arg === "--no-builtin-extensions") {
			result.noBuiltinExtensions = true;
		} else if (arg === "--no-mcp") {
			result.noMcp = true;
		} else if (arg === "--skill" && i + 1 < args.length) {
			result.skills = result.skills ?? [];
			result.skills.push(args[++i]);
		} else if (arg === "--prompt-template" && i + 1 < args.length) {
			result.promptTemplates = result.promptTemplates ?? [];
			result.promptTemplates.push(args[++i]);
		} else if (arg === "--theme" && i + 1 < args.length) {
			result.themes = result.themes ?? [];
			result.themes.push(args[++i]);
		} else if (arg === "--use-theme") {
			const themeName = args[i + 1];
			if (themeName === undefined || themeName.startsWith("-")) {
				result.diagnostics.push({ type: "error", message: "--use-theme requires a theme name" });
			} else {
				result.useTheme = themeName;
				i++;
			}
		} else if (arg === "--no-skills" || arg === "-ns") {
			result.noSkills = true;
		} else if (arg === "--no-prompt-templates" || arg === "-np") {
			result.noPromptTemplates = true;
		} else if (arg === "--no-themes") {
			result.noThemes = true;
		} else if (arg === "--no-context-files" || arg === "-nc") {
			result.noContextFiles = true;
		} else if (arg === "--list-models") {
			// Check if next arg is a search pattern (not a flag or file arg)
			if (i + 1 < args.length && !args[i + 1].startsWith("-") && !args[i + 1].startsWith("@")) {
				result.listModels = args[++i];
			} else {
				result.listModels = true;
			}
		} else if (arg === "--verbose") {
			result.verbose = true;
		} else if (arg === "--approve" || arg === "-a") {
			result.projectTrustOverride = true;
		} else if (arg === "--no-approve" || arg === "-na") {
			result.projectTrustOverride = false;
		} else if (arg === "--offline") {
			result.offline = true;
		} else if (arg === "--debug") {
			result.debug = true;
		} else if (arg.startsWith("@")) {
			result.fileArgs.push(arg.slice(1)); // Remove @ prefix
		} else if (arg.startsWith("--")) {
			const eqIndex = arg.indexOf("=");
			if (eqIndex !== -1) {
				setUnknownFlag(arg.slice(2, eqIndex), arg.slice(eqIndex + 1));
			} else {
				const flagName = arg.slice(2);
				const next = args[i + 1];
				if (next !== undefined && !next.startsWith("-") && !next.startsWith("@")) {
					setUnknownFlag(flagName, next);
					i++;
				} else {
					setUnknownFlag(flagName, true);
				}
			}
		} else if (arg.startsWith("-") && !arg.startsWith("--")) {
			result.diagnostics.push({ type: "error", message: `Unknown option: ${arg}` });
		} else if (!arg.startsWith("-")) {
			result.messages.push(arg);
		}
	}

	if (result.noFallback && result.fallbackModels !== undefined) {
		result.diagnostics.push({ type: "error", message: "--no-fallback cannot be combined with --fallback-models" });
	}

	if (result.sessionStorePath !== undefined) {
		const conflict =
			result.sessionDir !== undefined ? "--session-dir" : result.noSession ? "--no-session" : undefined;
		if (conflict) throw new StorageConfigError("cli", `--session-store, ${conflict}`, "conflicting-flags");
	} else if (result.sessionPrefix !== undefined) {
		throw new StorageConfigError("cli", "--session-prefix", "requires --session-store");
	}

	if (result.sessionPrefix !== undefined) validateStoragePrefix(result.sessionPrefix);
	return result;
}

const BUILTIN_TOOL_HELP_DESCRIPTIONS: Record<BuiltinHelpToolName, string> = {
	read: "Read path selectors (files, dirs, archives, URLs) (default)",
	bash: "Run shell commands (default)",
	powershell: "Run PowerShell commands on Windows (default on Windows when PowerShell is installed)",
	kill: "Stop a background shell or history task by its task ID (default)",
	edit: "Edit files with find/replace (default)",
	write: "Create or overwrite writable path selectors (default)",
	find: "Find filesystem paths by glob pattern (default)",
	search: "Search file contents with regex (default)",
	ask_user_question: "Ask structured questions in the TUI (default)",
	todo: "Manage file-based todos (default)",
	codemode: "Run JavaScript to call tools and combine results in one step (default)",
	ls: "Legacy directory listing helper (read-only, off by default)",
};

function formatBuiltinToolHelpLines(): string {
	const width = Math.max(...BUILTIN_HELP_TOOL_NAMES.map((name) => name.length));
	return BUILTIN_HELP_TOOL_NAMES.map(
		(name) => `  ${name.padEnd(width)} - ${BUILTIN_TOOL_HELP_DESCRIPTIONS[name]}`,
	).join("\n");
}

export function printHelp(extensionFlags?: ExtensionFlag[]): void {
	const extensionFlagsText =
		extensionFlags && extensionFlags.length > 0
			? `\n${chalk.bold("Extension CLI Flags:")}\n${extensionFlags
					.map((flag) => {
						const value = flag.type === "string" ? " <value>" : "";
						const description = flag.description ?? `Registered by ${flag.extensionPath}`;
						return `  --${flag.name}${value}`.padEnd(30) + description;
					})
					.join("\n")}\n`
			: "";
	console.log(`${chalk.bold(APP_NAME)} - AI coding assistant with ${[...defaultToolNamesFor(false), ...DEFAULT_BUILTIN_SELECTION_EXTRA_TOOLS].join(", ")} tools

${chalk.bold("Usage:")}
  ${APP_NAME} [options] [--] [@files...] [messages...]

${chalk.bold("Commands:")}
  ${APP_NAME} install <source> [-l]     Install a package (-l: this project only)
  ${APP_NAME} remove <source> [-l]      Remove a package (uninstall is an alias)
  ${APP_NAME} update [source] [--all]   Update the CLI, a package, or everything (--all)
  ${APP_NAME} list                      List installed packages
  ${APP_NAME} config [-l]               Turn extensions, skills, prompts, and themes on or off
  ${APP_NAME} auth <command>            Sign in or out, check a provider, or print a credential
  ${APP_NAME} usage [--json]            Show usage for signed-in accounts
  ${APP_NAME} mcp <command>             Configure MCP servers, check connections, and sign in
  ${APP_NAME} storage <command>         Check and set up session storage; export and import sessions
  ${APP_NAME} team status [--json]      Show the storage layout in effect (individual, team, ci, or custom)
  ${APP_NAME} intercom <command>        Show, restart, or upgrade this machine's Intercom broker
  ${APP_NAME} blueprint cache-key       Print cache keys and paths for a runner's cache action (actions/cache)
  ${APP_NAME} blockdiff <command>       Create, apply, inspect, or probe block-level file diffs (.bdiff)
  ${APP_NAME} <command> --help          Show help for a command

${chalk.bold("Options:")}
  --provider <name>              Provider to search for --model (requires --model)
  --model <pattern>              Model pattern or ID (supports "provider/id" and optional ":<thinking>")
  --api-key <key>                API key (defaults to env vars)
  --system-prompt <text>         System prompt (default: coding assistant prompt)
  --append-system-prompt <text>  Append text or file contents to the system prompt (can be used multiple times)
  --mode <mode>                  Output mode: text (default), json, or rpc
  --print, -p                    Non-interactive mode: process prompt and exit
  --continue, -c                 Continue the most recent session for the current directory
  --resume, -r                   Select a session to resume
  --session <id|prefix>          Use exact ID or unique 8-hex UUID prefix
  --import <file>                Import a format-4 JSONL export into session storage
  --session-id <id>              Use exact project session ID, creating it if missing
  --fork <id|prefix>             Fork exact ID or unique 8-hex UUID prefix into a new session in the current directory
  --session-dir <dir>            Select JSONL session storage and lookup directory
  --session-store <path>         Select a SQLite session database
  --session-prefix <prefix>      Table prefix for --session-store (default: empty)
  --no-session                   Don't save session (ephemeral)
  --storage <json>               Shared session storage selection for this process,
                                 in the same JSON form as the "storage" setting; never saved
  --storage-file <path>          Read the --storage selection from a JSON file
  --snapshots                    Turn worktree snapshots on for this run (nothing is saved without snapshot storage)
  --no-snapshots                 Turn worktree snapshots off for this run
  --snapshots-storage <url>      Snapshot storage URL (az://, abfss://, https://<acct>.blob.core.windows.net/..., s3://, gs://, file://)
  --snapshots-credential-file <path>
                                 Host-rotated JSON credential file for prefix-scoped snapshot storage access
  --snapshots-base-storage <url> Separate snapshot storage URL for shared prepared bases
  --snapshots-base-credential-file <path>
                                 Credential file for --snapshots-base-storage
  --snapshots-chain <chain-id>   Snapshot chain ID for worktrees shared across multiple sessions
  --snapshots-engine <engine>    Snapshot engine (auto, metadata-only, content)
  --name, -n <name>              Set session display name
  --models <patterns>            Comma-separated model patterns for ctrl+p cycling
                                 Supports globs (anthropic/*, *sonnet*) and fuzzy matching
  --fallback-models <models>     Comma-separated provider/model[:thinking] IDs this run may fall back to,
                                 in order. Replaces the fallbackModels setting for this run
  --no-fallback                  Never fall back to another model in this run. A run with --model
                                 falls back only to --fallback-models
  --no-tools, -nt                Disable every tool, including Intercom, even with --tools
  --no-builtin-tools, -nbt       Disable built-in tools by default but keep extension/custom tools enabled (selects
                                 tools only; compare --no-builtin-extensions)
  --tools, -t <tools>            Comma-separated allowlist of tool names or patterns (*)
                                 Keeps MCP tools unless an entry starts with mcp__
                                 Only +name/-name entries change the default selection
  --exclude-tools, -xt <tools>   Comma-separated denylist of tool names or patterns (*), including MCP tools
                                 Intercom follows the allowlist and exclusions
  --thinking <level>             Set thinking level: off, minimal, low, medium, high, xhigh, max
  --extension, -e <path>         Load an extension file, or a built-in as builtin:<name> (can be used multiple times)
  --no-extensions, -ne           Load no extensions from settings, packages or extensions folders; built-ins and -e
                                 still load
  --no-builtin-extensions        Load none of Atomic's optional built-in extensions (subagents, MCP, web access,
                                 codemode, tool search, llama.cpp); mandatory Intercom and -e builtin:<name> still load
  --no-mcp                       Disable built-in MCP support for this run
  --skill <path>                 Load a skill file or directory (can be used multiple times)
  --no-skills, -ns               Disable skills discovery and loading
  --prompt-template <path>       Load a prompt template file or directory (can be used multiple times)
  --no-prompt-templates, -np     Disable prompt template discovery and loading
  --theme <path>                 Load a theme file or directory (can be used multiple times)
  --use-theme <name[/name]>      Set the interactive theme for this run without saving it
  --no-themes                    Disable theme discovery and loading
  --no-context-files, -nc        Disable context-file discovery and loading
  --export <file> [output]       Export session file to HTML and exit
  --list-models [search]         List available models (with optional fuzzy search)
  --verbose                      Force verbose startup (overrides quietStartup setting)
  --approve, -a                  Trust project-local files for this run
  --no-approve, -na              Ignore project-local files for this run
  --offline                      Disable startup network operations (same as ${ENV_OFFLINE}=1)
  --debug                        Turn on debug mode for this run (same as ${ENV_DEBUG}=1)
  --                             End option parsing; treat remaining arguments as message text
  --help, -h                     Show this help
  --version, -v                  Show version number

Extensions can register additional flags (e.g., --plan from plan-mode extension).${extensionFlagsText}

${chalk.bold("Examples:")}
  # Print a provider API key for an external client
  ${APP_NAME} auth print-api-key --model gpt-5.5 --provider openai

  # Check configured provider readiness before starting a session
  ${APP_NAME} auth check --provider openai

  # Print an OAuth bearer token, refreshing it when under the minimum expiry
  ${APP_NAME} auth print-bearer-token --model gpt-6.1-sol --provider openai-codex --min-expiry 30m

  # Interactive mode
  ${APP_NAME}

  # Interactive mode with initial prompt
  ${APP_NAME} "List all .ts files in src/"

  # Include files in initial message
  ${APP_NAME} @prompt.md @image.png "What color is the sky?"

  # Non-interactive mode (process and exit)
  ${APP_NAME} -p "List all .ts files in src/"

  # Prompt beginning with a dash
  ${APP_NAME} -p -- "- Summarize these points"

  # Multiple messages (interactive)
  ${APP_NAME} "Read package.json" "What dependencies do we have?"

  # Continue previous session
  ${APP_NAME} --continue "What did we discuss?"

  # Start a named session
  ${APP_NAME} --name "Refactor auth module"

  # Use different model
  ${APP_NAME} --provider openai --model gpt-4o-mini "Help me refactor this code"

  # Use model with provider prefix (no --provider needed)
  ${APP_NAME} --model openai/gpt-4o "Help me refactor this code"

  # Use model with thinking level shorthand
  ${APP_NAME} --model sonnet:high "Solve this complex problem"

  # Limit model cycling to specific models
  ${APP_NAME} --models claude-sonnet,claude-haiku,gpt-4o

  # Limit to a specific provider with glob pattern
  ${APP_NAME} --models "github-copilot/*"

  # Cycle models with fixed thinking levels
  ${APP_NAME} --models sonnet:high,haiku:low

  # Start with a specific thinking level
  ${APP_NAME} --thinking high "Solve this complex problem"

  # Read-only mode (no file modifications possible)
  ${APP_NAME} --tools read,search,find,ls -p "Review the code in src/"

  # Codemode with only one MCP server's tools
  ${APP_NAME} --tools read,codemode,'mcp__docs__*'

  # Disable one tool while keeping the rest available
  ${APP_NAME} --exclude-tools ask_user_question

  # Export a session file to HTML
  ${APP_NAME} --export ~/${CONFIG_DIR_NAME}/agent/sessions/--path--1a2b3c4d5e6f/session.jsonl
  ${APP_NAME} --export session.jsonl output.html

${chalk.bold("Environment Variables:")}
  ANTHROPIC_AUTH_TOKEN             - Anthropic bearer auth token
  ANTHROPIC_API_KEY                - Anthropic Claude API key
  ANTHROPIC_OAUTH_TOKEN            - Anthropic OAuth token (alternative to API key)
  OPENAI_API_KEY                   - OpenAI GPT API key
  AZURE_OPENAI_API_KEY             - Azure OpenAI API key
  AZURE_OPENAI_BASE_URL            - Azure OpenAI/Cognitive Services base URL (e.g. https://{resource}.openai.azure.com)
  AZURE_OPENAI_RESOURCE_NAME       - Azure OpenAI resource name (alternative to base URL)
  AZURE_OPENAI_API_VERSION         - Azure OpenAI API version (default: v1)
  AZURE_OPENAI_DEPLOYMENT_NAME_MAP - Azure OpenAI model=deployment map (comma-separated)
  DEEPSEEK_API_KEY                 - DeepSeek API key
  GEMINI_API_KEY                   - Google Gemini API key
  GROQ_API_KEY                     - Groq API key
  CEREBRAS_API_KEY                 - Cerebras API key
  XAI_API_KEY                      - xAI Grok API key
  FIREWORKS_API_KEY                - Fireworks API key
  TOGETHER_API_KEY                 - Together AI API key
  BASETEN_API_KEY                  - Baseten API key
  OPENROUTER_API_KEY               - OpenRouter API key
  AI_GATEWAY_API_KEY               - Vercel AI Gateway API key
  ZAI_API_KEY                      - ZAI API key
  MISTRAL_API_KEY                  - Mistral API key
  MINIMAX_API_KEY                  - MiniMax API key
  MOONSHOT_API_KEY                 - Moonshot AI API key
  OPENCODE_API_KEY                 - OpenCode Zen/OpenCode Go API key
  KIMI_API_KEY                     - Kimi For Coding API key
  META_API_KEY                     - Meta Model API key
  CLOUDFLARE_API_KEY               - Cloudflare API token (Workers AI and AI Gateway)
  CLOUDFLARE_ACCOUNT_ID            - Cloudflare account id (required for both)
  CLOUDFLARE_GATEWAY_ID            - Cloudflare AI Gateway slug (required for AI Gateway)
  QWEN_TOKEN_PLAN_TEAM_API_KEY     - Qwen Token Plan Team API key (international region)
  QWEN_TOKEN_PLAN_TEAM_CN_API_KEY  - Qwen Token Plan Team API key (China region)
  QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY - Qwen Token Plan Individual API key (international region)
  QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY - Qwen Token Plan Individual API key (China region)
  XIAOMI_API_KEY                   - Xiaomi MiMo API key (api.xiaomimimo.com billing)
  XIAOMI_TOKEN_PLAN_CN_API_KEY     - Xiaomi MiMo Token Plan API key (China region)
  XIAOMI_TOKEN_PLAN_AMS_API_KEY    - Xiaomi MiMo Token Plan API key (Amsterdam region)
  XIAOMI_TOKEN_PLAN_SGP_API_KEY    - Xiaomi MiMo Token Plan API key (Singapore region)
  AWS_PROFILE                      - AWS profile for Amazon Bedrock
  AWS_ACCESS_KEY_ID                - AWS access key for Amazon Bedrock
  AWS_SECRET_ACCESS_KEY            - AWS secret key for Amazon Bedrock
  AWS_BEARER_TOKEN_BEDROCK         - Bedrock API key (bearer token)
  AWS_REGION                       - AWS region for Amazon Bedrock (e.g., us-east-1)
  ${ENV_AGENT_DIR.padEnd(32)} - Config directory (default: ~/${CONFIG_DIR_NAME}/agent)
  ${ENV_SESSION_DIR.padEnd(32)} - Select JSONL session directory (overridden by --session-dir)
  ${ENV_PACKAGE_DIR.padEnd(32)} - Override package directory (for Nix/Guix store paths)
  ${ENV_OFFLINE.padEnd(32)} - Disable startup network operations when set to 1/true/yes
  ${ENV_DEBUG.padEnd(32)} - Turn on debug mode when set to 1 (writes debug output to ~/${CONFIG_DIR_NAME}/agent/atomic-debug.log, where /debug writes its render and message dump)
  ${ENV_SELF_UPDATE_COMMAND.padEnd(32)} - Command ${APP_NAME} update runs to update ${APP_NAME} itself ({packageName}, {version}, {installSpec})
  ${ENV_TELEMETRY.padEnd(32)} - Override install telemetry when set to 1/true/yes or 0/false/no
  ${ENV_SHARE_VIEWER_URL.padEnd(32)} - Base URL for /share command (default: https://bastani.ai/session/)
  PI_* aliases are also supported for app-specific variables above.
  ATOMIC_STORAGE                   - Shared session storage selection JSON for sessions and Intercom (overridden by --storage)
  ATOMIC_SESSIONS_STORAGE          - Session-only storage selection JSON (cannot be combined with ${ENV_SESSION_DIR})
  ATOMIC_SNAPSHOTS                 - Turn worktree snapshots on (1) or off (0) (default off; nothing is saved without storage)
  ATOMIC_SNAPSHOTS_STORAGE         - Snapshot storage URL (az://, abfss://, https://<acct>.blob.core.windows.net/..., s3://, gs://, file://)
  ATOMIC_SNAPSHOTS_CREDENTIAL_FILE - Host-rotated JSON credential file for prefix-scoped snapshot storage access
  ATOMIC_SNAPSHOTS_BASE_STORAGE    - Separate snapshot storage URL for shared prepared bases
  ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE
                                   - Credential file for ATOMIC_SNAPSHOTS_BASE_STORAGE
  ATOMIC_SNAPSHOTS_CHAIN           - Snapshot chain ID for worktrees shared across multiple sessions
  ATOMIC_SNAPSHOTS_ENGINE          - Snapshot engine (auto, metadata-only, content)
  ATOMIC_SNAPSHOTS_COMPRESSION     - Compression of stored snapshot data (zstd or none)
  ATOMIC_SNAPSHOTS_IMAGE_DIR       - Folder for worktree disk images (default ~/.atomic/agent/snapshot-images)
  ATOMIC_SNAPSHOTS_BASE_CACHE_DIR  - Folder for verified prepared base images (default ~/.atomic/agent/snapshot-bases)
  ATOMIC_SNAPSHOTS_MOUNT_HELPER    - Mount helper socket (Unix) or named pipe (Windows) a host provides
  ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR
                                   - The mount helper's images folder (images are <folder>/<imageId>.img)
  ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR
                                   - The mount helper's slots folder (worktrees mount at <folder>/<slot>.root)
  ATOMIC_SNAPSHOTS_EXPECT          - Expected attestation a mount helper checks before mounting a restored image
  ATOMIC_SNAPSHOTS_SETTINGS_SOURCES
                                   - Comma-separated snapshot setting layers to read, e.g. env,flags to ignore
                                     project and user settings.json for snapshots
  ATOMIC_SNAPSHOTS_ENCRYPTION_KEY  - Base64 or hex 32-byte key for optional client-side AES-256-GCM snapshot encryption

${chalk.bold("Built-in Tool Names:")}
${formatBuiltinToolHelpLines()}
`);
}
