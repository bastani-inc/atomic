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
/** How many credentials of a session's earlier requests its errors are still checked for, beyond the latest request's. */
const REMEMBERED_EARLIER_SECRETS = 16;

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

/** Each session's credentials: all of its latest request's, then some of its earlier requests', most recent first. */
const rememberedSecrets = new WeakMap<object, readonly string[]>();

/** Remember the credentials a session's provider request is sent with, so the request's errors never show them. */
export function rememberRequestSecrets(session: object, secrets: readonly string[]): void {
	if (secrets.length === 0) return;
	const earlier = (rememberedSecrets.get(session) ?? []).filter((secret) => !secrets.includes(secret));
	rememberedSecrets.set(session, [...secrets, ...earlier.slice(0, REMEMBERED_EARLIER_SECRETS)]);
}

/**
 * The error text of a session's failed request as its observers may see it: without the credentials the session's
 * recent requests used, in any of their common encodings, and without anything else that looks like a credential.
 */
export function redactSessionErrorText(session: object, text: string): string {
	return redactRequestErrorText(text, rememberedSecrets.get(session) ?? []);
}
