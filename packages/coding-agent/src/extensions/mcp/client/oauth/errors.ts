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

/** A token endpoint answered with a redirect. Requests that carry credentials never follow one. */
export class OAuthRedirectRefusedError extends Error {
	readonly endpoint: string;
	/** Where the redirect pointed, without query or credentials; `undefined` without a `Location` header. */
	readonly location: string | undefined;

	constructor(endpoint: string, location: string | undefined) {
		const safeEndpoint = redactUrlForDisplay(endpoint);
		const safeLocation = location === undefined ? undefined : redactUrlForDisplay(location);
		super(
			`Refusing to follow a redirect from OAuth token endpoint ${safeEndpoint}${safeLocation ? ` to ${safeLocation}` : ""}: OAuth credentials are sent only to the token endpoint the authorization server names`,
		);
		this.name = "OAuthRedirectRefusedError";
		this.endpoint = safeEndpoint;
		this.location = safeLocation;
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

/**
 * The MCP server now names another authorization server, token endpoint, or protected resource than the
 * one that issued the stored credentials. They were discarded without being sent; the user signs in again.
 */
export class OAuthAuthorizationServerChangedError extends McpOAuthAuthorizationRequiredError {
	/** Where the discarded credentials came from. */
	readonly previous: OAuthCredentialBinding;
	/** What the MCP server names now. */
	readonly current: OAuthCredentialBinding;

	constructor(previous: OAuthCredentialBinding, current: OAuthCredentialBinding) {
		const trim = (url: string) => (url.endsWith("/") ? url.slice(0, -1) : url);
		const show = (url: string | undefined) => (url === undefined ? "none" : trim(redactUrlForDisplay(url)));
		const [what, from, to] =
			trim(previous.issuer) !== trim(current.issuer)
				? ["authorization server", previous.issuer, current.issuer]
				: previous.tokenEndpoint !== current.tokenEndpoint
					? ["token endpoint", previous.tokenEndpoint, current.tokenEndpoint]
					: ["protected resource", previous.resource, current.resource];
		super(
			`The MCP server's OAuth ${what} changed from ${show(from)} to ${show(to)}, so the saved sign-in was removed without being sent to it`,
		);
		this.name = "OAuthAuthorizationServerChangedError";
		this.previous = previous;
		this.current = current;
	}
}
