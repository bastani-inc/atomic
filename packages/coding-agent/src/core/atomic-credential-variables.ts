/**
 * Atomic's own credentials, which no process Atomic starts gets but Atomic's own. This module imports nothing, so the
 * storage entry's compiled files can note the variables a storage selection reads.
 */

/** The engine's startup values, the Intercom broker's token, storage credentials and Anthropic workload identity. */
const ATOMIC_CREDENTIAL_VARIABLES: readonly string[] = [
	"ATOMIC_INTERACTIVE_ENGINE_API_KEY",
	"ATOMIC_INTERACTIVE_ENGINE_CHILD",
	"ATOMIC_INTERACTIVE_ENGINE_HOST_PID",
	"ATOMIC_INTERACTIVE_ENGINE_GUARD_FILE",
	"ATOMIC_INTERCOM_BROKER_ANNOUNCE_TOKEN",
	"ATOMIC_TEAM_TOKEN",
	"ATOMIC_TEAM_TOKEN_FILE",
	"ATOMIC_SNAPSHOTS_ENCRYPTION_KEY",
	"ATOMIC_SNAPSHOTS_CREDENTIAL_FILE",
	"ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE",
	"ANTHROPIC_FEDERATION_RULE_ID",
	"ANTHROPIC_IDENTITY_TOKEN_FILE",
	"ANTHROPIC_SERVICE_ACCOUNT_ID",
];

/** Variables Atomic's configuration reads its credentials from: storage `secrets` and MCP `oauth.clientSecret`. */
const configuredCredentialVariables = new Set<string>();

/** Note that Atomic reads a credential of its own from the variable `name`. */
export function noteAtomicCredentialVariable(name: string): void {
	configuredCredentialVariables.add(name.toUpperCase());
}

/** Whether `name` is one of Atomic's own credentials, ignoring case as Windows does. */
export function isAtomicCredentialVariable(name: string): boolean {
	const upper = name.toUpperCase();
	return ATOMIC_CREDENTIAL_VARIABLES.includes(upper) || configuredCredentialVariables.has(upper);
}

/** `env` without Atomic's own credentials. */
export function removeAtomicCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const result: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(env)) if (!isAtomicCredentialVariable(name)) result[name] = value;
	return result;
}

/** Atomic's own credentials in `env`, for one of Atomic's own processes, which opens the same storage. */
export function atomicCredentialsIn(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const result: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(env)) if (isAtomicCredentialVariable(name)) result[name] = value;
	return result;
}
