import { redactOAuthErrorText } from "../extensions/mcp/client/oauth/redact.js";

/** Headers whose value is a credential, kept whatever its length. */
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "x-api-key", "api-key", "x-goog-api-key"]);
/** Other header and environment variable names whose value is likely a credential, such as `AWS_SECRET_ACCESS_KEY`. */
const SENSITIVE_NAME = /auth|key|token|secret|password|passwd|cookie|credential|signature/iu;
/**
 * A value under a name that only looks like a credential's must be this long: shorter ones, such as `true` under
 * `x-use-auth`, are settings, and masking them would hide the same word everywhere in an error.
 */
const MIN_LIKELY_SECRET_LENGTH = 8;
/** Shorter credentials are never masked by value: masking them would also hide status codes and parts of words. */
const MIN_MASKABLE_SECRET_LENGTH = 4;
/** What a request's error says instead of its text when a credential is too short to mask in it. */
export const WITHHELD_ERROR_TEXT = "error text not shown: the request's credential is too short to hide in it";
/** How many credentials of a session's finished requests its errors are still checked for, beyond the running ones. */
const REMEMBERED_FINISHED_SECRETS = 16;
/**
 * How many requests a session counts as running. A request whose setup failed is never reported finished; past this
 * many, the oldest counts as finished. A session runs a few requests at once.
 */
const MAX_RUNNING_REQUESTS = 64;

/** `value` and, for an auth scheme such as `Bearer <token>`, the credentials after the scheme, trimmed. */
function valueAndCredentials(value: string): string[] {
	const trimmed = value.trim();
	const scheme = /^[A-Za-z][\w.-]*[ \t]+(\S.*)$/u.exec(trimmed);
	return scheme?.[1] ? [trimmed, scheme[1].trim()] : [trimmed];
}

/**
 * The credentials one provider request is sent with, trimmed as the request sends them: its API key and the value
 * of each credential header such as `Authorization` (with the credentials after its scheme), whatever their length,
 * and the values of 8 characters or more of other headers and environment variables whose name looks like a
 * credential's. Values shorter than 4 characters are never masked by value (see {@link showsUnmaskableSecret}).
 */
export function requestSecrets(
	apiKey: string | undefined,
	headers?: Readonly<Record<string, string | null | undefined>>,
	env?: Readonly<Record<string, string | undefined>>,
): string[] {
	const secrets: string[] = [];
	if (apiKey?.trim()) secrets.push(apiKey.trim());
	for (const [name, value] of Object.entries(headers ?? {})) {
		if (!value?.trim()) continue;
		if (CREDENTIAL_HEADERS.has(name.toLowerCase())) secrets.push(...valueAndCredentials(value));
		else if (SENSITIVE_NAME.test(name))
			secrets.push(...valueAndCredentials(value).filter((secret) => secret.length >= MIN_LIKELY_SECRET_LENGTH));
	}
	for (const [name, value] of Object.entries(env ?? {})) {
		const trimmed = value?.trim();
		if (trimmed && SENSITIVE_NAME.test(name) && trimmed.length >= MIN_LIKELY_SECRET_LENGTH) secrets.push(trimmed);
	}
	return [...new Set(secrets)];
}

/** Whether `text` holds one of `secrets` that is too short to mask by value, so `text` cannot be shown. */
export function showsUnmaskableSecret(text: string, secrets: readonly string[]): boolean {
	return secrets.some((secret) => secret.length < MIN_MASKABLE_SECRET_LENGTH && text.includes(secret));
}

/**
 * A failed request's error text as its observers may see it: without `secrets`, in any of their common encodings,
 * and without anything else that looks like a credential.
 */
export function redactRequestErrorText(text: string, secrets: readonly string[]): string {
	return redactOAuthErrorText(text, secrets);
}

/** A session's credentials: those of each request still running, and some of its finished requests', newest first. */
interface SessionSecrets {
	readonly running: Set<readonly string[]>;
	finished: readonly string[];
}

const sessionSecrets = new WeakMap<object, SessionSecrets>();

/**
 * Remember the credentials a session's provider request is sent with, so the request's errors never show them.
 * They stay remembered while the request runs; call the returned function when it has finished, after which they
 * are kept among the last {@link REMEMBERED_FINISHED_SECRETS} finished requests' credentials.
 */
export function rememberRequestSecrets(session: object, secrets: readonly string[]): () => void {
	let state = sessionSecrets.get(session);
	if (state === undefined) {
		state = { running: new Set(), finished: [] };
		sessionSecrets.set(session, state);
	}
	const remembered = state;
	const finish = (entry: readonly string[]) => {
		if (!remembered.running.delete(entry)) return;
		const older = remembered.finished.filter((secret) => !entry.includes(secret));
		remembered.finished = [...entry, ...older].slice(0, REMEMBERED_FINISHED_SECRETS);
	};
	const entry = [...secrets];
	remembered.running.add(entry);
	for (const oldest of remembered.running) {
		if (remembered.running.size <= MAX_RUNNING_REQUESTS) break;
		finish(oldest);
	}
	return () => finish(entry);
}

/**
 * The error text of a session's failed request as its observers may see it: without the credentials of the session's
 * running and recent requests, in any of their common encodings, and without anything else that looks like a
 * credential.
 */
export function redactSessionErrorText(session: object, text: string): string {
	const state = sessionSecrets.get(session);
	if (state === undefined) return redactRequestErrorText(text, []);
	const secrets = new Set(state.finished);
	for (const entry of state.running) for (const secret of entry) secrets.add(secret);
	return redactRequestErrorText(text, [...secrets]);
}
