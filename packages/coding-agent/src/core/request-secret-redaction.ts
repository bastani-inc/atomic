import { redactOAuthErrorText } from "../extensions/mcp/client/oauth/redact.js";

/**
 * Shorter values are not masked: they are not real credentials, and local providers often take a short word such as
 * `ollama` as their key, which would otherwise disappear from every error that names it.
 */
const MIN_MASKED_SECRET_LENGTH = 8;
/** How many of a session's most recently used credentials its errors are checked for. */
const REMEMBERED_SECRETS = 16;
/** Header and environment variable names whose value is a credential, such as `Authorization` or `AWS_SECRET_ACCESS_KEY`. */
const SENSITIVE_NAME = /auth|key|token|secret|password|passwd|cookie|credential|signature/iu;

/**
 * The credentials one provider request is sent with: its API key, the value of each header or environment variable
 * whose name names a credential, and the credentials after an auth scheme such as `Bearer`. Values are trimmed, as
 * a request sends them, and values shorter than eight characters are left out.
 */
export function requestSecrets(
	apiKey: string | undefined,
	headers?: Readonly<Record<string, string | null | undefined>>,
	env?: Readonly<Record<string, string | undefined>>,
): string[] {
	const secrets: string[] = [];
	if (apiKey) secrets.push(apiKey.trim());
	for (const [name, value] of [...Object.entries(headers ?? {}), ...Object.entries(env ?? {})]) {
		if (!value || !SENSITIVE_NAME.test(name)) continue;
		const trimmed = value.trim();
		secrets.push(trimmed);
		// The credentials of an `Authorization` value such as `Bearer <token>` also appear on their own.
		const scheme = /^[A-Za-z][\w.-]*[ \t]+(\S.*)$/u.exec(trimmed);
		if (scheme?.[1]) secrets.push(scheme[1].trim());
	}
	return [...new Set(secrets)].filter((secret) => secret.length >= MIN_MASKED_SECRET_LENGTH);
}

/**
 * A failed request's error text as its observers may see it: without `secrets`, in any of their common encodings,
 * and without anything else that looks like a credential.
 */
export function redactRequestErrorText(text: string, secrets: readonly string[]): string {
	return redactOAuthErrorText(text, secrets);
}

/** Each session's most recently used credentials, most recent first. */
const rememberedSecrets = new WeakMap<object, readonly string[]>();

/** Remember the credentials a session's provider request is sent with, so the request's errors never show them. */
export function rememberRequestSecrets(session: object, secrets: readonly string[]): void {
	if (secrets.length === 0) return;
	const known = rememberedSecrets.get(session) ?? [];
	rememberedSecrets.set(
		session,
		[...secrets, ...known.filter((secret) => !secrets.includes(secret))].slice(0, REMEMBERED_SECRETS),
	);
}

/**
 * The error text of a session's failed request as its observers may see it: without the credentials the session's
 * recent requests used, in any of their common encodings, and without anything else that looks like a credential.
 */
export function redactSessionErrorText(session: object, text: string): string {
	return redactRequestErrorText(text, rememberedSecrets.get(session) ?? []);
}
