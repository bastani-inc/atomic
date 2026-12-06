/**
 * `pi mcp`: add, remove, and check MCP servers and sign in to them outside a session. Agents run it
 * through bash to configure servers, verify an `mcp.json` they wrote, and start an OAuth sign-in;
 * the user only approves access in the browser. Running sessions pick up new credentials on their
 * next turn.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { createTimeoutSignal } from "@bastani/atomic-timers";
import chalk from "chalk";
import { APP_NAME, CONFIG_DIR_NAME } from "../../config.js";
import { getBuiltinPackagePaths } from "../../core/builtin-packages.ts";
import { type McpServerContribution, validateMcpServerConfig } from "../../core/mcp-servers.ts";
import { ModelRuntime } from "../../core/model-runtime.js";
import { DefaultPackageManager } from "../../core/package-manager.ts";
import { collectMcpServerContributions } from "../../core/package-manager-mcp-servers.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { ProjectTrustStore } from "../../core/trust-manager.ts";
import { openBrowser } from "../../utils/open-browser.ts";
import { questionTerminal } from "../../utils/terminal-question.js";
import { terminalDisplayText, terminalSafeJson } from "../../utils/terminal-text.ts";
import {
	collectDeclaredDisplaySecrets,
	redactAuthorizationUrlForDisplay,
	redactOAuthErrorText,
	redactUrlForTransportDisplay,
} from "./client/oauth/redact.js";
import {
	addMcpServerConfigAsync,
	contributedMcpServerEntries,
	getMcpToolExposure,
	type LoadedMcpConfig,
	loadMcpConfigAsync,
	type McpServerEntry,
	removeMcpServerConfigAsync,
} from "./config.ts";
import {
	createDefaultTransport,
	describeSignOut,
	McpOAuthCredentialStore,
	McpServerConnection,
	McpServerLog,
	McpSignInCancelledError,
	signInMcpServer,
	signOutMcpServer,
} from "./runtime.ts";

const HELP = `${chalk.bold("Usage:")}
  ${APP_NAME} mcp add <server> [options] -- <command> [args...]
  ${APP_NAME} mcp add <server> [options] --url <url>
  ${APP_NAME} mcp remove <server> [-l]
  ${APP_NAME} mcp list [--json]
  ${APP_NAME} mcp login <server> [-l] [--timeout <seconds>]
  ${APP_NAME} mcp logout <server> [-l]

Configure and check MCP servers and sign in to OAuth servers without starting a session.
Reads ~/${CONFIG_DIR_NAME}/agent/mcp.json and, in trusted projects, ${CONFIG_DIR_NAME}/mcp.json, and the servers
installed packages declare, which list, login, and logout show and use but add and remove don't change.

Commands:
  add <server>            Add or replace a server in mcp.json
  remove <server>         Remove a server from mcp.json
  list                    Show state, tools, and errors (exits 1 on failure)
  login <server>          Sign in through the browser
  logout <server>         Revoke the OAuth sign-in at the server, if it offers that, and delete it

Options for add, remove, login, and logout:
  -l, --local             Use ${CONFIG_DIR_NAME}/mcp.json in the current project instead of the global file

Options for add:
  --url <url>             Streamable HTTP server URL (instead of a command)
  --env <KEY=VALUE>       Environment variable for a stdio server (repeatable)
  --cwd <dir>             Working directory for a stdio server
  --header <KEY=VALUE>    HTTP header (repeatable)
  --bearer-token-env-var <NAME>
                          Send "Authorization: Bearer \${NAME}"
  --oauth-client-id <id>  Pre-registered OAuth client id
  --oauth-client-secret <secret>
                          OAuth client secret (may be \${NAME} or !command)
  --oauth-callback-port <port>
                          Fixed OAuth callback port
  --oauth-client-name <name>
                          Client name sent when registering with the OAuth server
  --oauth-scope <scopes>  OAuth scopes to request at sign-in, separated by spaces
  --exposure <mode>       codemode (default), deferred, direct, or hidden
  --tool-exposure <TOOL=MODE>
                          Exposure of one tool, or of the tools a name with * matches (repeatable)
  --description <text>    What the server offers, shown in the system prompt

Other options:
  --json                  Print the list as JSON
  --timeout <seconds>     How long login may take in total (default: 300)

Examples:
  ${APP_NAME} mcp add docs --url https://mcp.example.com/mcp
  ${APP_NAME} mcp add files -- npx -y @modelcontextprotocol/server-filesystem .
  ${APP_NAME} mcp login docs
  ${APP_NAME} mcp list --json

Exit codes:
  0  The command succeeded.
  1  The command failed: a server didn't connect or sign in, isn't configured, or mcp.json couldn't be written.
  2  The command, an option, or an argument was invalid or missing.`;

const HELP_HINT = chalk.dim(`Use "${APP_NAME} mcp --help" for usage.`);

/** Exit code of a usage mistake: an unknown command or option, a missing or extra argument, or an invalid value. */
const USAGE_EXIT_CODE = 2;

const DEFAULT_LOGIN_TIMEOUT_SECONDS = 300;

export interface McpCommandOptions {
	cwd: string;
	agentDir: string;
	/** Defaults to `mcp-auth.json` in the agent directory. */
	credentials?: McpOAuthCredentialStore;
	/** Token of a provider, for servers with `auth.provider`. Defaults to the agent directory's `auth.json`. */
	providerToken?: (provider: string) => Promise<string | undefined>;
	/** Defaults to the platform browser. */
	openUrl?: (url: string) => void;
	/** Defaults to console output. */
	log?: (line: string) => void;
	error?: (line: string) => void;
}

interface ServerReport {
	name: string;
	/** `global` or `project` for an `mcp.json` server, `package` for one a package declares. */
	scope: string;
	/** The `mcp.json` file, or the manifest of the package, that defines the server. */
	source: string;
	/** For a package's server: the package's entry in `packages` of the settings. */
	package?: string;
	/** Project `mcp.json` that overrides `enabled`, `exposure`, or `toolExposure` of this global server. */
	override?: string;
	enabled: boolean;
	exposure: string;
	transport: string;
	/** The provider whose token the server receives, from `auth.provider`. */
	authProvider?: string;
	/** The `packages` entries whose extensions the global mcp.json's `extensionAccess` lets call the server. */
	extensionAccess?: string[];
	state: string;
	tools: string[];
	/** Tools whose exposure differs from the server's, from `toolExposure`. */
	toolExposure?: Record<string, string>;
	resources?: true;
	error?: string;
}

function errorMessage(error: unknown): string {
	return terminalDisplayText(redactOAuthErrorText(error instanceof Error ? error.message : String(error)));
}

function describeTransport(entry: McpServerEntry): string {
	const { config } = entry;
	return "url" in config
		? redactUrlForTransportDisplay(
				config.url,
				collectDeclaredDisplaySecrets(config.headers, config.oauth?.clientSecret),
			)
		: redactOAuthErrorText([config.command, ...(config.args ?? [])].join(" "));
}

function getAuthProvider(entry: McpServerEntry): string | undefined {
	return "url" in entry.config ? entry.config.auth?.provider : undefined;
}

function createConnection(
	entry: McpServerEntry,
	options: McpCommandOptions,
	credentials: McpOAuthCredentialStore,
	providerToken: (provider: string) => Promise<string | undefined>,
	serverLog: McpServerLog,
) {
	return new McpServerConnection({
		entry,
		cwd: options.cwd,
		createTransport: createDefaultTransport,
		credentials,
		providerToken,
		log: serverLog,
		onTools: () => {},
	});
}

/**
 * Reads provider tokens from the agent directory's credentials, refreshing expired OAuth tokens like a
 * session does. The model runtime is created on the first request, so servers without `auth.provider`
 * do not load it.
 */
function createProviderTokenReader(
	agentDir: string,
	log: McpServerLog,
): (provider: string) => Promise<string | undefined> {
	let runtime: Promise<ModelRuntime> | undefined;
	return async (provider) => {
		runtime ??= ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			refreshOnCreate: false,
		});
		try {
			return (await (await runtime).getAuth(provider))?.auth.apiKey;
		} catch (error) {
			// Missing or unrefreshable credentials: the server's 401 then reports that sign-in is needed. The reason
			// goes to mcp.log, so the fallback stays visible.
			log.writeRedacted(provider, {
				level: "warning",
				data: `Could not read the ${provider} credentials: ${errorMessage(error)}`,
			});
			return undefined;
		}
	};
}

/** For each server a package declares, by the server's name: the package's entry in `packages`, and its settings. */
type PackageOfServer = Map<string, { source: string; scope: string }>;

/**
 * The MCP servers installed packages declare, read as a session reads them, but without installing a missing package
 * or running a package's code. Project packages count only in a trusted project.
 */
async function loadPackageMcpServers(
	options: McpCommandOptions,
	projectTrusted: boolean,
): Promise<McpServerContribution[]> {
	const settingsManager = SettingsManager.create(options.cwd, options.agentDir, { projectTrusted });
	const packageManager = new DefaultPackageManager({ cwd: options.cwd, agentDir: options.agentDir, settingsManager });
	const [configured, bundled] = await Promise.all([
		packageManager.resolve(async () => "skip"),
		packageManager.resolveExtensionSources(getBuiltinPackagePaths(), { temporary: true }),
	]);
	return collectMcpServerContributions([configured, bundled]);
}

/**
 * The servers a session starts with: those of `mcp.json`, then those packages declare that `mcp.json` doesn't replace.
 * A package's server can't be read when its package can't, which is reported as a configuration error.
 */
async function loadSessionMcpServers(
	options: McpCommandOptions,
	projectTrusted: boolean,
): Promise<{ loaded: LoadedMcpConfig; packageOf: PackageOfServer; overridden: string[] }> {
	const loaded = await loadMcpConfigAsync({ agentDir: options.agentDir, cwd: options.cwd, projectTrusted });
	let contributions: McpServerContribution[] = [];
	const errors = [...loaded.errors];
	try {
		contributions = await loadPackageMcpServers(options, projectTrusted);
	} catch (packageError) {
		errors.push(`installed packages: ${errorMessage(packageError)}`);
	}
	const contributed = contributedMcpServerEntries(contributions, loaded.servers);
	const packageOf: PackageOfServer = new Map(
		contributed.servers.map(({ entry, contribution: { sourceInfo } }) => [
			entry.name,
			{ source: sourceInfo.source, scope: sourceInfo.scope },
		]),
	);
	return {
		loaded: {
			...loaded,
			servers: [...loaded.servers, ...contributed.servers.map(({ entry }) => entry)],
			errors: [...errors, ...contributed.errors],
		},
		packageOf,
		overridden: contributed.overridden,
	};
}

/** Short spellings of options. `-l`/`--local` match `pi install`. */
const OPTION_ALIASES = new Map([["-l", "--local"]]);

interface ParsedOptions {
	positional: string[];
	values: Map<string, string | true>;
	/** Values of `list` options, in order. */
	lists: Map<string, string[]>;
}

/**
 * Parse `--name value` options; returns undefined and reports unknown ones. `--` ends the options,
 * as does reaching `maxPositionals` positional arguments: the remaining arguments are positional,
 * so a command's own options (`add <server> <command> --flag`) are passed through.
 */
function parseOptions(
	args: string[],
	known: Record<string, "flag" | "value" | "list">,
	error: (line: string) => void,
	maxPositionals = Number.POSITIVE_INFINITY,
): ParsedOptions | undefined {
	const positional: string[] = [];
	const values = new Map<string, string | true>();
	const lists = new Map<string, string[]>();
	for (let index = 0; index < args.length; index++) {
		const typed = args[index];
		const arg = OPTION_ALIASES.get(typed) ?? typed;
		if (arg === "--" || positional.length >= maxPositionals) {
			positional.push(...args.slice(arg === "--" ? index + 1 : index));
			break;
		}
		if (!arg.startsWith("--")) {
			positional.push(arg);
			continue;
		}
		const name = arg.slice(2);
		const kind = known[name];
		if (!kind) {
			const eq = typed.indexOf("=");
			const safeTyped =
				eq > 0 ? `${redactOAuthErrorText(typed.slice(0, eq))}=[redacted]` : redactOAuthErrorText(typed);
			error(`Unknown option ${safeTyped}.\n${HELP_HINT}`);
			return undefined;
		}
		if (kind === "flag") {
			values.set(name, true);
			continue;
		}
		const value = args[++index];
		if (value === undefined) {
			error(`${arg} needs a value.`);
			return undefined;
		}
		if (kind === "list") lists.set(name, [...(lists.get(name) ?? []), value]);
		else values.set(name, value);
	}
	return { positional, values, lists };
}

const MCP_ADD_VALUE_OPTIONS = new Set([
	"--url",
	"--env",
	"--cwd",
	"--header",
	"--bearer-token-env-var",
	"--oauth-client-id",
	"--oauth-client-secret",
	"--oauth-callback-port",
	"--oauth-client-name",
	"--oauth-scope",
	"--exposure",
	"--tool-exposure",
	"--description",
]);

function isMcpHelpRequest(args: readonly string[]): boolean {
	const [command, ...rest] = args;
	if (command === undefined || command === "help" || command === "--help" || command === "-h") return true;
	const valueOptions =
		command === "add" ? MCP_ADD_VALUE_OPTIONS : command === "login" ? new Set(["--timeout"]) : undefined;
	const maxPositionals = command === "add" ? 2 : Number.POSITIVE_INFINITY;
	let positionals = 0;
	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index]!;
		if (arg === "--" || positionals >= maxPositionals) return false;
		if (valueOptions?.has(arg)) {
			index++;
			continue;
		}
		if (arg === "--help" || arg === "-h") return true;
		if (!arg.startsWith("-")) positionals++;
	}
	return false;
}

/** Run `pi mcp <args>` and return the exit code. */
export async function runMcpCommand(args: string[], options: McpCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	if (isMcpHelpRequest(args)) {
		log(HELP);
		return 0;
	}
	const [command, ...rest] = args;

	const projectConfig = join(options.cwd, CONFIG_DIR_NAME, "mcp.json");
	if (command === "add" || command === "remove") {
		return command === "add"
			? add(rest, projectConfig, options, log, error)
			: remove(rest, projectConfig, options, log, error);
	}
	if (command !== "list" && command !== "login" && command !== "logout") {
		error(`Unknown mcp command "${redactOAuthErrorText(command)}".\n${HELP_HINT}`);
		return USAGE_EXIT_CODE;
	}
	const projectTrusted = new ProjectTrustStore(options.agentDir).get(options.cwd) === true;
	const { loaded, packageOf, overridden } = await loadSessionMcpServers(options, projectTrusted);
	const untrustedNote =
		!projectTrusted && existsSync(projectConfig)
			? `${projectConfig} is ignored because the project is not trusted. Start ${APP_NAME} in the project to trust it.`
			: undefined;
	const credentials = options.credentials ?? new McpOAuthCredentialStore();
	const serverLog = new McpServerLog(join(options.agentDir, "mcp.log"));
	const providerToken = options.providerToken ?? createProviderTokenReader(options.agentDir, serverLog);
	try {
		return await runServerCommand(command, rest, {
			loaded,
			packageOf,
			overridden,
			untrustedNote,
			options,
			credentials,
			providerToken,
			serverLog,
			log,
			error,
		});
	} finally {
		await serverLog.flush();
	}
}

async function runServerCommand(
	command: string,
	rest: string[],
	context: {
		loaded: LoadedMcpConfig;
		packageOf: PackageOfServer;
		overridden: string[];
		untrustedNote: string | undefined;
		options: McpCommandOptions;
		credentials: McpOAuthCredentialStore;
		providerToken: (provider: string) => Promise<string | undefined>;
		serverLog: McpServerLog;
		log: (line: string) => void;
		error: (line: string) => void;
	},
): Promise<number> {
	const { loaded, packageOf, overridden, untrustedNote, options, credentials, providerToken, serverLog, log, error } =
		context;
	switch (command) {
		case "list": {
			const parsed = parseOptions(rest, { json: "flag" }, error);
			if (!parsed) return USAGE_EXIT_CODE;
			if (parsed.positional.length > 0) {
				error(`Usage: ${APP_NAME} mcp list [--json]\n${HELP_HINT}`);
				return USAGE_EXIT_CODE;
			}
			return list(
				loaded,
				packageOf,
				overridden,
				parsed.values.has("json"),
				untrustedNote,
				options,
				credentials,
				providerToken,
				serverLog,
				log,
			);
		}
		case "login":
		case "logout": {
			const parsed = parseOptions(
				rest,
				command === "login" ? { local: "flag", timeout: "value" } : { local: "flag" },
				error,
			);
			if (!parsed) return USAGE_EXIT_CODE;
			const [name, ...extra] = parsed.positional;
			if (!name || extra.length > 0) {
				error(`Usage: ${APP_NAME} mcp ${command} <server> [-l]\n${HELP_HINT}`);
				return USAGE_EXIT_CODE;
			}
			const timeout = Number(parsed.values.get("timeout") ?? DEFAULT_LOGIN_TIMEOUT_SECONDS);
			if (!Number.isFinite(timeout) || timeout <= 0) {
				error("--timeout must be a positive number of seconds.");
				return USAGE_EXIT_CODE;
			}
			const entry = loaded.servers.find((server) => server.name === name);
			if (!entry) {
				const names = loaded.servers.map((server) => server.name);
				const suggestion = names.find((candidate) => editDistance(candidate, name) <= 2);
				error(
					`No MCP server named "${name}".${suggestion ? ` Did you mean "${suggestion}"?` : ""}${untrustedNote ? ` ${untrustedNote}` : ""} Configured: ${names.join(", ") || "none"}.`,
				);
				return 1;
			}
			const fromPackage = entry.scope === "extension" ? packageOf.get(name) : undefined;
			if (parsed.values.has("local") && entry.scope !== "project") {
				error(
					`MCP server "${name}" is ${fromPackage ? `declared by package ${terminalDisplayText(fromPackage.source)}` : `defined in ${entry.source}`}, not in the project; omit --local.`,
				);
				return USAGE_EXIT_CODE;
			}
			const authProvider = getAuthProvider(entry);
			if (authProvider) {
				error(
					`MCP server "${name}" uses the credentials of provider "${authProvider}". Run "${APP_NAME} auth ${command} ${authProvider}".`,
				);
				return 1;
			}
			const connection = createConnection(entry, options, credentials, providerToken, serverLog);
			const url = connection.oauthUrl;
			if (!url) {
				error(`MCP server "${name}" does not use OAuth. Only HTTP servers without an Authorization header do.`);
				return 1;
			}
			if (command === "logout") {
				// Revokes the grant at the authorization server when it can, then deletes the stored credentials.
				// Exits 0 once they're deleted; a grant that may stay valid at the server is a warning on stderr.
				const result = await signOutMcpServer({
					name,
					serverUrl: url,
					credentials,
					settings: () => connection.oauthSettings(),
				});
				const { message, warning } = describeSignOut(name, result);
				(warning ? error : log)(message);
				return 0;
			}
			try {
				return await login(entry, connection, url, timeout * 1000, options, credentials, log, error);
			} finally {
				await connection.close();
			}
		}
		default:
			error(`Unknown mcp command "${redactOAuthErrorText(command)}".\n${HELP_HINT}`);
			return USAGE_EXIT_CODE;
	}
}

/** Levenshtein distance, to suggest a configured server name for a mistyped one. */
function editDistance(a: string, b: string): number {
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++) {
			current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
		}
		previous = current;
	}
	return previous[b.length];
}

/**
 * Parse `KEY=VALUE` pairs of a repeatable option into a record of its own keys, so a key such as `__proto__` is kept
 * and checked like any other; `shape` names the parts in the error.
 */
function parsePairs(option: string, pairs: string[] | undefined, error: (line: string) => void, shape = "KEY=VALUE") {
	const entries: [string, string][] = [];
	for (const pair of pairs ?? []) {
		const separator = pair.indexOf("=");
		if (separator <= 0) {
			error(`--${option} expects ${shape}.`);
			return undefined;
		}
		entries.push([pair.slice(0, separator), pair.slice(separator + 1)]);
	}
	return Object.fromEntries(entries) as Record<string, string>;
}

async function add(
	args: string[],
	projectConfig: string,
	options: McpCommandOptions,
	log: (line: string) => void,
	error: (line: string) => void,
): Promise<number> {
	const usage = `Usage: ${APP_NAME} mcp add <server> [options] (--url <url> | -- <command> [args...])\n${HELP_HINT}`;
	const parsed = parseOptions(
		args,
		{
			local: "flag",
			url: "value",
			env: "list",
			cwd: "value",
			header: "list",
			"bearer-token-env-var": "value",
			"oauth-client-id": "value",
			"oauth-client-secret": "value",
			"oauth-callback-port": "value",
			"oauth-client-name": "value",
			"oauth-scope": "value",
			exposure: "value",
			"tool-exposure": "list",
			description: "value",
		},
		error,
		2,
	);
	if (!parsed) return USAGE_EXIT_CODE;
	const { positional, values, lists } = parsed;
	const [name, ...command] = positional;
	const url = values.get("url");
	if (!name || (url === undefined) === (command.length === 0)) {
		error(usage);
		return USAGE_EXIT_CODE;
	}
	const value = (option: string) => {
		const found = values.get(option);
		return typeof found === "string" ? found : undefined;
	};
	const exposure = value("exposure");
	const httpOnly = [
		"header",
		"bearer-token-env-var",
		"oauth-client-id",
		"oauth-client-secret",
		"oauth-callback-port",
		"oauth-client-name",
		"oauth-scope",
	];
	const stdioOnly = ["env", "cwd"];
	const misplaced = (url === undefined ? httpOnly : stdioOnly).find(
		(option) => values.has(option) || lists.has(option),
	);
	if (misplaced) {
		error(`--${misplaced} only applies to ${url === undefined ? "HTTP servers (--url)" : "stdio servers"}.`);
		return USAGE_EXIT_CODE;
	}

	let config: Record<string, unknown>;
	if (typeof url === "string") {
		const headers = parsePairs("header", lists.get("header"), error);
		if (!headers) return USAGE_EXIT_CODE;
		const bearer = value("bearer-token-env-var");
		if (bearer !== undefined) headers.Authorization = `Bearer \${${bearer}}`;
		const port = value("oauth-callback-port");
		const oauth = {
			...(value("oauth-client-id") === undefined ? {} : { clientId: value("oauth-client-id") }),
			...(value("oauth-client-secret") === undefined ? {} : { clientSecret: value("oauth-client-secret") }),
			...(port === undefined ? {} : { callbackPort: Number(port) }),
			...(value("oauth-client-name") === undefined ? {} : { clientName: value("oauth-client-name") }),
			...(value("oauth-scope") === undefined ? {} : { scope: value("oauth-scope") }),
		};
		config = {
			url,
			...(Object.keys(headers).length > 0 ? { headers } : {}),
			...(Object.keys(oauth).length > 0 ? { oauth } : {}),
		};
	} else {
		const env = parsePairs("env", lists.get("env"), error);
		if (!env) return USAGE_EXIT_CODE;
		const [executable, ...commandArgs] = command;
		config = {
			command: executable,
			...(commandArgs.length > 0 ? { args: commandArgs } : {}),
			...(Object.keys(env).length > 0 ? { env } : {}),
			...(value("cwd") === undefined ? {} : { cwd: value("cwd") }),
		};
	}
	if (exposure !== undefined) config.exposure = exposure;
	const toolExposure = parsePairs("tool-exposure", lists.get("tool-exposure"), error, "TOOL=MODE");
	if (!toolExposure) return USAGE_EXIT_CODE;
	if (Object.keys(toolExposure).length > 0) config.toolExposure = toolExposure;
	const description = value("description");
	if (description !== undefined) config.description = description;
	const validated = validateMcpServerConfig(name, config);
	if (typeof validated === "string") {
		error(validated);
		return USAGE_EXIT_CODE;
	}

	const project = values.has("local");
	const path = project ? projectConfig : join(options.agentDir, "mcp.json");
	const scope = project ? "project" : "global";
	let replaced: boolean;
	try {
		replaced = await addMcpServerConfigAsync(path, name, validated);
	} catch (addError) {
		error(`Could not update ${path}: ${errorMessage(addError)}`);
		return 1;
	}
	log(`${replaced ? "Replaced" : "Added"} ${scope} MCP server "${name}" in ${path}.`);
	if (project && new ProjectTrustStore(options.agentDir).get(options.cwd) !== true) {
		log(`The project is not trusted, so ${path} is ignored until you start ${APP_NAME} in the project and trust it.`);
	}
	// HTTP servers without an Authorization header may use OAuth.
	const mayNeedSignIn =
		"url" in validated &&
		!Object.keys(validated.headers ?? {}).some((header) => header.toLowerCase() === "authorization");
	log(
		`Check it with: ${APP_NAME} mcp list${mayNeedSignIn ? `. If it requires sign-in: ${APP_NAME} mcp login ${name}` : ""}`,
	);
	return 0;
}

async function remove(
	args: string[],
	projectConfig: string,
	options: McpCommandOptions,
	log: (line: string) => void,
	error: (line: string) => void,
): Promise<number> {
	const parsed = parseOptions(args, { local: "flag" }, error);
	if (!parsed) return USAGE_EXIT_CODE;
	const [name, ...extra] = parsed.positional;
	if (!name || extra.length > 0) {
		error(`Usage: ${APP_NAME} mcp remove <server> [-l]\n${HELP_HINT}`);
		return USAGE_EXIT_CODE;
	}
	const project = parsed.values.has("local");
	const globalConfig = join(options.agentDir, "mcp.json");
	const path = project ? projectConfig : globalConfig;
	const scope = project ? "project" : "global";
	let removed: boolean;
	try {
		removed = await removeMcpServerConfigAsync(path, name);
	} catch (removeError) {
		error(`Could not update ${path}: ${errorMessage(removeError)}`);
		return 1;
	}
	if (removed) {
		log(`Removed ${scope} MCP server "${name}" from ${path}.`);
		return 0;
	}
	const other = (
		await loadMcpConfigAsync({ agentDir: options.agentDir, cwd: options.cwd, projectTrusted: true })
	).servers.find((server) => server.name === name && server.scope !== scope);
	if (other) {
		error(
			`No ${scope} MCP server named "${name}" in ${path}. It is defined in ${other.source}${other.scope === "project" ? "; use --local" : "; omit --local"}.`,
		);
		return USAGE_EXIT_CODE;
	}
	const projectTrusted = new ProjectTrustStore(options.agentDir).get(options.cwd) === true;
	const declared = (await loadPackageMcpServers(options, projectTrusted).catch(() => [])).find(
		(server) => server.name === name,
	);
	if (declared) {
		const { scope: packageScope } = declared.sourceInfo;
		const source = terminalDisplayText(declared.sourceInfo.source);
		error(
			`MCP server "${name}" is declared by package ${source}, not by mcp.json, so there is nothing to remove. To stop using it, remove the package with "${APP_NAME} remove${packageScope === "project" ? " -l" : ""} ${source}", or add your own "${name}" to mcp.json with "${APP_NAME} mcp add ${name}", which takes its place.`,
		);
		return 1;
	}
	error(`No ${scope} MCP server named "${name}" in ${path}.`);
	return 1;
}

async function list(
	loaded: LoadedMcpConfig,
	packageOf: PackageOfServer,
	overridden: string[],
	json: boolean,
	untrustedNote: string | undefined,
	options: McpCommandOptions,
	credentials: McpOAuthCredentialStore,
	providerToken: (provider: string) => Promise<string | undefined>,
	serverLog: McpServerLog,
	log: (line: string) => void,
): Promise<number> {
	const reports = await Promise.all(
		loaded.servers.map(async (entry): Promise<ServerReport> => {
			const authProvider = getAuthProvider(entry);
			// A grant reaches only the global file's own entry, not one the project's file defines in its place.
			const extensionAccess =
				(entry.scope ?? "global") === "global"
					? Object.entries(loaded.extensionAccess ?? {}).flatMap(([pkg, servers]) =>
							servers.includes(entry.name) ? [pkg] : [],
						)
					: [];
			const fromPackage = entry.scope === "extension" ? packageOf.get(entry.name) : undefined;
			const report: ServerReport = {
				name: entry.name,
				scope: fromPackage ? "package" : (entry.scope ?? "global"),
				source: entry.source,
				...(fromPackage ? { package: fromPackage.source } : {}),
				...(entry.override ? { override: entry.override } : {}),
				enabled: entry.config.enabled !== false,
				exposure: entry.config.exposure ?? "codemode",
				transport: describeTransport(entry),
				...(authProvider ? { authProvider } : {}),
				...(extensionAccess.length > 0 ? { extensionAccess } : {}),
				state: "disabled",
				tools: [],
			};
			if (!report.enabled) return report;
			const connection = createConnection(entry, options, credentials, providerToken, serverLog);
			try {
				await connection.getClient();
			} catch {
				// The connection records the state and error.
			}
			report.state = connection.state;
			report.tools = connection.tools.map((tool) => tool.name);
			const overrides = connection.tools.flatMap((tool) => {
				const exposure = getMcpToolExposure(entry.config, tool.name);
				return exposure === report.exposure ? [] : [[tool.name, exposure] as const];
			});
			if (overrides.length > 0) report.toolExposure = Object.fromEntries(overrides);
			if (connection.hasResources) report.resources = true;
			if (connection.state !== "connected" && connection.error) report.error = connection.error;
			await connection.close();
			return report;
		}),
	);
	const failed = loaded.errors.length > 0 || reports.some((report) => report.enabled && report.state !== "connected");

	if (json) {
		log(
			terminalSafeJson(
				{
					servers: reports,
					errors: loaded.errors,
					...(overridden.length > 0 ? { overridden } : {}),
					...(untrustedNote ? { note: untrustedNote } : {}),
				},
				2,
			),
		);
		return failed ? 1 : 0;
	}
	if (reports.length === 0 && loaded.errors.length === 0) {
		log(
			`No MCP servers configured. Add them to ${join(options.agentDir, "mcp.json")} or ${CONFIG_DIR_NAME}/mcp.json.`,
		);
	}
	for (const report of reports) {
		const state =
			report.state === "connected"
				? `connected, ${report.tools.length} tool${report.tools.length === 1 ? "" : "s"}`
				: report.state === "needs-auth"
					? "needs sign-in"
					: report.state;
		log(`${report.name}: ${state} (${report.exposure}, ${report.scope})`);
		log(`  ${terminalDisplayText(report.transport)}`);
		if (report.package) log(`  from package ${terminalDisplayText(report.package)}`);
		if (report.override) log(`  project override: ${report.override}`);
		if (report.extensionAccess)
			log(`  extension access: ${report.extensionAccess.map(terminalDisplayText).join(", ")}`);
		if (report.state === "needs-auth") {
			log(
				report.authProvider
					? `  sign in with: /login ${report.authProvider} in ${APP_NAME}`
					: `  sign in with: ${APP_NAME} mcp login ${report.name}`,
			);
		}
		if (report.tools.length > 0) {
			const tools = report.tools.map((tool) => {
				const exposure = report.toolExposure?.[tool];
				return exposure ? `${terminalDisplayText(tool)} [${exposure}]` : terminalDisplayText(tool);
			});
			log(`  tools: ${tools.join(", ")}`);
		}
		if (report.resources) log("  offers resources");
		if (report.error) log(`  ${terminalDisplayText(report.error).split("\n").join("\n  ")}`);
	}
	for (const configError of loaded.errors) log(`config error: ${terminalDisplayText(configError)}`);
	for (const note of overridden) log(`note: ${terminalDisplayText(note)}`);
	if (untrustedNote) log(untrustedNote);
	return failed ? 1 : 0;
}

async function login(
	entry: McpServerEntry,
	connection: McpServerConnection,
	url: string,
	timeoutMs: number,
	options: McpCommandOptions,
	credentials: McpOAuthCredentialStore,
	log: (line: string) => void,
	error: (line: string) => void,
): Promise<number> {
	const { name } = entry;
	// Connecting first answers whether a sign-in is needed and records the server's challenge.
	try {
		await connection.getClient();
		log(`Already signed in to MCP server "${name}" (${connection.tools.length} tools).`);
		return 0;
	} catch {
		if (connection.state !== "needs-auth") {
			error(`MCP server "${name}" failed to connect: ${errorMessage(connection.error ?? "unknown error")}`);
			return 1;
		}
		// Why the saved sign-in stopped working, such as a new authorization server.
		if (connection.error) error(connection.error);
	}

	const openUrl = options.openUrl ?? openBrowser;
	const interactive = process.stdin.isTTY === true && options.openUrl === undefined;
	const deadline = createTimeoutSignal(timeoutMs);
	try {
		await signInMcpServer({
			serverUrl: url,
			store: credentials.forServer(name, url),
			settings: await connection.oauthSettings(),
			challenge: connection.challenge,
			prompt: {
				showAuthorizationUrl: (authorizationUrl) => {
					const displayUrl = redactAuthorizationUrlForDisplay(authorizationUrl);
					log(`Sign in to MCP server "${name}" in your browser:\n${displayUrl}`);
					openUrl(displayUrl);
				},
				promptForRedirectUrl: (signal) => waitForRedirectUrl(signal, interactive),
			},
			signal: deadline.signal,
		});
	} catch (signInError) {
		error(
			signInError instanceof McpSignInCancelledError
				? `Sign-in to MCP server "${name}" was cancelled or not completed within ${Math.round(timeoutMs / 1000)} seconds.`
				: `Sign-in to MCP server "${name}" failed: ${errorMessage(signInError)}`,
		);
		return 1;
	} finally {
		deadline.clear();
	}
	connection.challenge = undefined;
	try {
		await connection.reconnect();
	} catch (connectError) {
		error(`Signed in, but ${errorMessage(connectError)}`);
		return 1;
	}
	log(`Signed in to MCP server "${name}" (${connection.tools.length} tools).`);
	return 0;
}

/**
 * The pasted redirect URL in a terminal; otherwise only the browser callback can finish the sign-in.
 * Resolves to undefined on cancellation or EOF, or when the callback arrives or the sign-in times out.
 */
async function waitForRedirectUrl(signal: AbortSignal, interactive: boolean): Promise<string | undefined> {
	if (!interactive) {
		if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
		return undefined;
	}
	let interrupted = false;
	try {
		return await questionTerminal("If the browser cannot reach this machine, paste the URL it was redirected to: ", {
			signal,
			output: process.stderr,
			onInterrupt: () => {
				interrupted = true;
			},
		});
	} catch (error) {
		if (signal.aborted || interrupted) return undefined;
		throw error;
	}
}
