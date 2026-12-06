/**
 * The environment variables that hold Atomic's own credentials, which no process Atomic starts gets, Atomic's own
 * processes aside.
 *
 * It imports nothing, so the storage provider can note here the variables a storage selection reads its secrets from:
 * the storage entry's modules stay compiled files of their own, and so does everything they import.
 */

/**
 * Credentials Atomic keeps in its own environment for itself. A command never gets them, whatever the policy or the
 * model's `env` says.
 */
const ATOMIC_CREDENTIAL_VARIABLES: readonly string[] = [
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

/** Whether `name` is one of Atomic's own credentials. Names compare ignoring case, as Windows compares them. */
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
