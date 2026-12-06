import { redactOAuthErrorText, redactUrlForDisplay } from "./redact.js";
import type { OAuthCredentialBinding } from "./types.js";

export class OAuthError extends Error {
	readonly code: string;
	readonly errorUri: string | undefined;
	/** HTTP status of the response that reported the error. */
	readonly status: number | undefined;

	constructor(code: string, message: string, errorUri?: string, status?: number) {
		const safeCode = redactOAuthErrorText(code);
		const safeMessage = message ? redactOAuthErrorText(message) : safeCode;
		super(safeMessage);
		this.name = "OAuthError";
		this.code = safeCode;
		this.errorUri = errorUri === undefined ? undefined : redactUrlForDisplay(errorUri);
		this.status = status;
	}
}

/**
 * A token refresh failed for a reason that may pass (a 5xx or 429 answer, `server_error`,
 * `temporarily_unavailable`, a network error, or a timeout). The stored grant is still valid.
 */
export class OAuthTemporarilyUnavailableError extends Error {
	constructor(cause: unknown) {
		const reason = redactOAuthErrorText(cause instanceof Error ? cause.message : String(cause));
		const safeCause = cause instanceof OAuthError ? cause : new Error(reason);
		super(`OAuth authorization server temporarily unavailable during token refresh: ${reason}`, { cause: safeCause });
		this.name = "OAuthTemporarilyUnavailableError";
	}
}

export class OAuthIssuerMismatchError extends Error {
	/** `undefined` when no authorization server metadata was discovered. */
	readonly expected: string | undefined;
	/** `undefined` when an authorization response lacks the `iss` parameter its server promised (RFC 9207). */
	readonly received: string | undefined;

	constructor(expected: string | undefined, received: string | undefined) {
		const safeExpected = expected === undefined ? undefined : redactUrlForDisplay(expected);
		const safeReceived = received === undefined ? undefined : redactUrlForDisplay(received);
		const format = (issuer: string | undefined) => (issuer === undefined ? "none" : JSON.stringify(issuer));
		super(`OAuth issuer mismatch: expected ${format(safeExpected)}, received ${format(safeReceived)}`);
		this.name = "OAuthIssuerMismatchError";
		this.expected = safeExpected;
		this.received = safeReceived;
	}
}

export class OAuthInsecureEndpointError extends Error {
	readonly endpoint: string;

	constructor(endpoint: string) {
		const safeEndpoint = redactUrlForDisplay(endpoint);
		super(
			`Refusing to use OAuth endpoint ${safeEndpoint}: authorization servers must use HTTPS unless they run on this machine (localhost, 127.0.0.1, or [::1])`,
		);
		this.name = "OAuthInsecureEndpointError";
		this.endpoint = safeEndpoint;
	}
}

/**
 * An OAuth endpoint answered with a redirect that is not followed: any redirect of a token or revocation
 * request, which carries credentials, or a redirect of authorization metadata to another origin.
 */
export class OAuthRedirectRefusedError extends Error {
	readonly endpoint: string;
	/** The origin the redirect pointed to; its path and query may echo secrets, so they are left out. */
	readonly redirectOrigin: string | undefined;

	constructor(endpoint: string, location: string | undefined, kind: "token" | "revocation" | "metadata" = "token") {
		const safeEndpoint = redactUrlForDisplay(endpoint);
		const origin = location && URL.canParse(location) ? new URL(location).origin : undefined;
		const redirectOrigin = origin && origin !== "null" ? origin : undefined;
		super(
			kind !== "metadata"
				? `Refusing to follow a redirect from OAuth ${kind} endpoint ${safeEndpoint}${redirectOrigin ? ` to ${redirectOrigin}` : ""}: OAuth credentials are sent only to the ${kind} endpoint the authorization server names`
				: `Refusing to follow a redirect of OAuth metadata from ${safeEndpoint}${redirectOrigin ? ` to ${redirectOrigin}` : ""}: metadata is read only from the origin it was requested from`,
		);
		this.name = "OAuthRedirectRefusedError";
		this.endpoint = safeEndpoint;
		this.redirectOrigin = redirectOrigin;
	}
}

export class OAuthRegistrationError extends Error {
	readonly status: number;
	readonly body: string;

	constructor(status: number, body: string) {
		const safeBody = redactOAuthErrorText(body);
		super(`OAuth dynamic client registration failed with status ${status}: ${safeBody}`);
		this.name = "OAuthRegistrationError";
		this.status = status;
		this.body = safeBody;
	}
}

export class McpOAuthAuthorizationRequiredError extends Error {
	constructor(message = "MCP OAuth authorization requires user interaction") {
		super(message);
		this.name = "McpOAuthAuthorizationRequiredError";
	}
}

/** Stored credentials were discarded without being sent; the user signs in again. */
export class OAuthCredentialsDiscardedError extends McpOAuthAuthorizationRequiredError {
	/** Why, worded to end a sentence such as `Sign in to MCP server "NAME" again: REASON`. */
	readonly reason: string;

	constructor(reason: string, message = reason.charAt(0).toUpperCase() + reason.slice(1)) {
		super(message);
		this.name = "OAuthCredentialsDiscardedError";
		this.reason = reason;
	}
}

/** Saved credentials that don't record which authorization server issued them, as older versions saved them. */
export const UNRECORDED_ISSUER_REASON =
	"Atomic now remembers which authorization server issued each sign-in, and this one was saved by an older version";

/**
 * The MCP server now names another authorization server, token endpoint, or protected resource than the
 * one that issued the stored credentials, or than the one a sign-in in progress started with. Nothing was
 * sent there; the user signs in again.
 */
export class OAuthAuthorizationServerChangedError extends OAuthCredentialsDiscardedError {
	/** Where the discarded credentials, or the sign-in in progress, came from. */
	readonly previous: OAuthCredentialBinding;
	/** What the MCP server names now. */
	readonly current: OAuthCredentialBinding;

	/** `withheld`: what was not sent, the saved sign-in or the authorization code of a sign-in in progress. */
	constructor(
		previous: OAuthCredentialBinding,
		current: OAuthCredentialBinding,
		withheld: "saved" | "sign-in" = "saved",
	) {
		const trim = (url: string) => (url.endsWith("/") ? url.slice(0, -1) : url);
		const show = (url: string | undefined) => (url === undefined ? "none" : trim(redactUrlForDisplay(url)));
		const [what, from, to] =
			trim(previous.issuer) !== trim(current.issuer)
				? ["authorization server", previous.issuer, current.issuer]
				: previous.tokenEndpoint !== current.tokenEndpoint
					? ["token endpoint", previous.tokenEndpoint, current.tokenEndpoint]
					: ["protected resource", previous.resource, current.resource];
		const change = `OAuth ${what} changed from ${show(from)} to ${show(to)}`;
		super(
			withheld === "saved"
				? `its ${change}, and Atomic removed the saved sign-in without sending it there`
				: `its ${change} during the sign-in, and Atomic didn't send the authorization code there`,
			withheld === "saved"
				? `The MCP server's ${change}, so the saved sign-in was removed without being sent to it`
				: `The MCP server's ${change} during the sign-in, so its authorization code was not sent`,
		);
		this.name = "OAuthAuthorizationServerChangedError";
		this.previous = previous;
		this.current = current;
	}
}
