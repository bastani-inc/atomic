/**
 * Which environment variables a shell command gets, as Codex's `shell_environment_policy` decides it.
 *
 * The default changes nothing: a command inherits everything. The `shellEnvironmentPolicy` setting can start from a
 * smaller set, drop names that look like credentials, drop or keep names by pattern, and set values. Whatever the
 * policy says, a command never gets the credentials Atomic keeps in its own environment for itself (its engine, its
 * Intercom broker, its storage, and workload identity it signs in to a provider with).
 */

import { getConfigValueEnvVarNames, isLegacyEnvVarNameConfigValue } from "./resolve-config-value.ts";

/** Where the variables a command gets start from: everything, the platform's core variables, or nothing. */
export type ShellEnvironmentInherit = "all" | "core" | "none";

/** The `shellEnvironmentPolicy` setting. Every field is optional; leaving one out keeps the default. */
export interface ShellEnvironmentPolicy {
	/** Where the variables start from. Default `"all"`. */
	readonly inherit?: ShellEnvironmentInherit;
	/** If false, drop every variable whose name contains `KEY`, `SECRET` or `TOKEN`. Default true (keep them). */
	readonly ignoreDefaultExcludes?: boolean;
	/** Patterns of names to drop, with `*` and `?`, ignoring case, such as `AWS_*`. */
	readonly exclude?: readonly string[];
	/** Values to set, after the drops. */
	readonly set?: Readonly<Record<string, string>>;
	/** If not empty, patterns of the only names to keep, ignoring case. */
	readonly includeOnly?: readonly string[];
}

/** The variables `inherit: "core"` keeps on Linux and macOS. */
const UNIX_CORE_VARIABLES = [
	"PATH",
	"SHELL",
	"TMPDIR",
	"TEMP",
	"TMP",
	"HOME",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"LOGNAME",
	"USER",
];

/** The variables `inherit: "core"` keeps on Windows. */
const WINDOWS_CORE_VARIABLES = [
	"PATH",
	"PATHEXT",
	"SHELL",
	"COMSPEC",
	"SYSTEMROOT",
	"WINDIR",
	"SYSTEMDRIVE",
	"USERNAME",
	"USERDOMAIN",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"PROGRAMFILES",
	"PROGRAMFILES(X86)",
	"PROGRAMW6432",
	"PROGRAMDATA",
	"LOCALAPPDATA",
	"APPDATA",
	"TEMP",
	"TMP",
	"TMPDIR",
	"POWERSHELL",
	"PWSH",
];

/** What `ignoreDefaultExcludes: false` drops. */
const DEFAULT_EXCLUDES = ["*KEY*", "*SECRET*", "*TOKEN*"];

/**
 * Credentials Atomic keeps in its own environment for itself. A command never gets them, whatever the policy or the
 * model's `env` says.
 */
export const ATOMIC_CREDENTIAL_VARIABLES: readonly string[] = [
	// The interactive engine's startup values, scrubbed from Atomic's own environment as well.
	"ATOMIC_INTERACTIVE_ENGINE_API_KEY",
	"ATOMIC_INTERACTIVE_ENGINE_CHILD",
	"ATOMIC_INTERACTIVE_ENGINE_HOST_PID",
	"ATOMIC_INTERACTIVE_ENGINE_GUARD_FILE",
	// The token an Intercom broker announces itself with.
	"ATOMIC_INTERCOM_BROKER_ANNOUNCE_TOKEN",
	// Session and snapshot storage credentials.
	"ATOMIC_TEAM_TOKEN",
	"ATOMIC_TEAM_TOKEN_FILE",
	"ATOMIC_SNAPSHOTS_ENCRYPTION_KEY",
	"ATOMIC_SNAPSHOTS_CREDENTIAL_FILE",
	// Workload identity Atomic exchanges for an Anthropic access token.
	"ANTHROPIC_FEDERATION_RULE_ID",
	"ANTHROPIC_IDENTITY_TOKEN_FILE",
	"ANTHROPIC_SERVICE_ACCOUNT_ID",
];

/**
 * Variables Atomic is configured to read its own credentials from, noted when the configuration is loaded: a storage
 * selection's `secrets` with `{ "env": NAME }`, and an MCP server's `oauth.clientSecret`. Ambient credentials that the
 * user's own tools read as well (`OPENAI_API_KEY`, `AWS_WEB_IDENTITY_TOKEN_FILE`) are left to the policy.
 */
const configuredCredentialVariables = new Set<string>();

/** Note that Atomic read a credential of its own from the variable `name`, so commands never get it. */
export function noteAtomicCredentialVariable(name: string): void {
	configuredCredentialVariables.add(name.toUpperCase());
}

/**
 * Note every variable a credential setting reads (`${NAME}`, `$NAME`, or a legacy bare `NAME`), as Atomic loads the
 * setting, so shell commands never get it.
 */
export function noteConfiguredCredential(value: string): void {
	for (const name of getConfigValueEnvVarNames(value)) noteAtomicCredentialVariable(name);
	if (isLegacyEnvVarNameConfigValue(value)) noteAtomicCredentialVariable(value);
}

/** Whether `name` is one of Atomic's own credentials. Names compare ignoring case, as Windows compares them. */
export function isAtomicCredentialVariable(name: string): boolean {
	const upper = name.toUpperCase();
	return ATOMIC_CREDENTIAL_VARIABLES.includes(upper) || configuredCredentialVariables.has(upper);
}

/** A `*` and `?` pattern as a test of a whole name, ignoring case. */
function patternTest(pattern: string): (name: string) => boolean {
	const source = [...pattern]
		.map((character) =>
			character === "*" ? ".*" : character === "?" ? "." : character.replace(/[\\^$.|+()[\]{}]/g, "\\$&"),
		)
		.join("");
	const expression = new RegExp(`^${source}$`, "is");
	return (name) => expression.test(name);
}

function matchesAny(name: string, tests: readonly ((name: string) => boolean)[]): boolean {
	return tests.some((test) => test(name));
}

/** Windows' default program extensions, given to a command whose environment has none. */
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/**
 * Remove Atomic's own credentials, and on Windows give a command without `PATHEXT` the default one. Every shell
 * command's environment passes through this last, after the policy, the model's `env` and Atomic's own variables.
 */
export function withoutAtomicCredentials(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const result: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(env)) if (!isAtomicCredentialVariable(name)) result[name] = value;
	if (platform === "win32" && !Object.keys(result).some((name) => name.toUpperCase() === "PATHEXT"))
		result.PATHEXT = DEFAULT_PATHEXT;
	return result;
}

/**
 * The variables a command gets from `env` under `policy`, in Codex's order: start from `inherit`, drop the default
 * excludes unless `ignoreDefaultExcludes`, drop `exclude`, insert `set`, keep only `includeOnly` when it has patterns,
 * and always drop Atomic's own credentials.
 */
export function applyShellEnvironmentPolicy(
	env: NodeJS.ProcessEnv,
	policy: ShellEnvironmentPolicy | undefined,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	let result: NodeJS.ProcessEnv;
	switch (policy?.inherit ?? "all") {
		case "all":
			result = { ...env };
			break;
		case "none":
			result = {};
			break;
		case "core": {
			const core = platform === "win32" ? WINDOWS_CORE_VARIABLES : UNIX_CORE_VARIABLES;
			result = {};
			for (const [name, value] of Object.entries(env)) if (core.includes(name.toUpperCase())) result[name] = value;
			break;
		}
	}
	if (policy?.ignoreDefaultExcludes === false) {
		const tests = DEFAULT_EXCLUDES.map(patternTest);
		for (const name of Object.keys(result)) if (matchesAny(name, tests)) delete result[name];
	}
	if (policy?.exclude !== undefined && policy.exclude.length > 0) {
		const tests = policy.exclude.map(patternTest);
		for (const name of Object.keys(result)) if (matchesAny(name, tests)) delete result[name];
	}
	for (const [name, value] of Object.entries(policy?.set ?? {})) {
		if (platform === "win32")
			for (const existing of Object.keys(result))
				if (existing.toUpperCase() === name.toUpperCase()) delete result[existing];
		result[name] = value;
	}
	if (policy?.includeOnly !== undefined && policy.includeOnly.length > 0) {
		const tests = policy.includeOnly.map(patternTest);
		for (const name of Object.keys(result)) if (!matchesAny(name, tests)) delete result[name];
	}
	return withoutAtomicCredentials(result, platform);
}
