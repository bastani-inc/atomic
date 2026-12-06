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
/** What a request's error says instead of its text when one of its credentials is too short to mask. */
export const WITHHELD_ERROR_TEXT = "error text not shown: the request's credential is too short to hide in it";
/** How many finished requests' credentials a session's errors are still checked for, beyond the running ones'. */
const REMEMBERED_FINISHED_REQUESTS = 16;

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
 * credential's. Values shorter than 4 characters are never masked by value (see {@link hasUnmaskableSecret}).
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

/** A credential shorter than this is never masked by value: masking it would also hide status codes and words. */
const MIN_MASKED_SECRET_LENGTH = 4;
/** A credential shorter than this is masked only where it stands alone, so a key such as `test` keeps `claude-latest`. */
const MIN_ANYWHERE_SECRET_LENGTH = 8;
/** Characters that join a short credential to the text around it: letters, digits, `_` and `-`. */
const JOINING = "A-Za-z0-9_-";

/**
 * `secret` and its JSON-escaped and URL-encoded forms. A form `secret` cannot take, such as the URL encoding of a lone
 * surrogate, is left out.
 */
function secretForms(secret: string): string[] {
	const forms = [secret, JSON.stringify(secret).slice(1, -1), secret.replaceAll("/", "\\/")];
	try {
		forms.push(encodeURIComponent(secret));
	} catch {
		// Not well-formed UTF-16, so no request could have sent it URL-encoded.
	}
	return [...new Set(forms)];
}

/**
 * `text` with each of `secrets` replaced by `[redacted]` where it stands alone: not joined to a letter, digit, `_`
 * or `-` on either side, nor to a `.` that continues a word.
 */
function maskStandalone(text: string, secrets: readonly string[]): string {
	let masked = text;
	for (const secret of secrets) {
		for (const form of secretForms(secret)) {
			const literal = form.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
			const pattern = new RegExp(`(?<![.${JOINING}])${literal}(?![${JOINING}]|\\.[${JOINING}])`, "gu");
			masked = masked.replace(pattern, "[redacted]");
		}
	}
	return masked;
}

/**
 * Whether `secrets` holds a credential too short to mask by value. Such a credential could appear in an error in any
 * encoding, so the error's text cannot be shown at all.
 */
export function hasUnmaskableSecret(secrets: readonly string[]): boolean {
	return secrets.some((secret) => secret.length < MIN_MASKED_SECRET_LENGTH);
}

/**
 * A failed request's error text as its observers may see it: without `secrets`, in any of their common encodings,
 * and without anything else that looks like a credential. A credential of 8 characters or more is masked anywhere;
 * a shorter one only where it stands alone, so it does not cut words such as `claude-latest` apart.
 */
export function redactRequestErrorText(text: string, secrets: readonly string[]): string {
	const short = secrets.filter(
		(secret) => secret.length >= MIN_MASKED_SECRET_LENGTH && secret.length < MIN_ANYWHERE_SECRET_LENGTH,
	);
	const long = secrets.filter((secret) => secret.length >= MIN_ANYWHERE_SECRET_LENGTH);
	return redactOAuthErrorText(maskStandalone(text, short), long);
}

/** A session's credentials: those of each request still running, and those of its last finished requests. */
interface SessionSecrets {
	readonly running: Set<readonly string[]>;
	/** Each finished request's credentials, all of them, newest request first. */
	finished: ReadonlyArray<readonly string[]>;
}

const sessionSecrets = new WeakMap<object, SessionSecrets>();

/**
 * Remember the credentials a session's provider request is sent with, so the request's errors never show them.
 * They stay remembered while the request runs; call the returned function once its stream's final reply has been
 * redacted, after which they are kept as long as the request is among the session's last
 * {@link REMEMBERED_FINISHED_REQUESTS} finished requests.
 */
export function rememberRequestSecrets(session: object, secrets: readonly string[]): () => void {
	if (secrets.length === 0) return () => {};
	let state = sessionSecrets.get(session);
	if (state === undefined) {
		state = { running: new Set(), finished: [] };
		sessionSecrets.set(session, state);
	}
	const remembered = state;
	const entry = [...secrets];
	remembered.running.add(entry);
	return () => {
		if (!remembered.running.delete(entry)) return;
		remembered.finished = [entry, ...remembered.finished].slice(0, REMEMBERED_FINISHED_REQUESTS);
	};
}

/**
 * The error text of a session's failed request as its observers may see it: without the credentials of the session's
 * running and recent requests, in any of their common encodings, and without anything else that looks like a
 * credential.
 */
export function redactSessionErrorText(session: object, text: string): string {
	const state = sessionSecrets.get(session);
	if (state === undefined) return redactRequestErrorText(text, []);
	const secrets = new Set<string>();
	for (const entry of [...state.running, ...state.finished]) for (const secret of entry) secrets.add(secret);
	return redactRequestErrorText(text, [...secrets]);
}
