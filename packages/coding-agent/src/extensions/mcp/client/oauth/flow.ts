/*
 * Adapted from modelcontextprotocol/typescript-sdk v1.29.0 src/client/auth.ts.
 * Copyright (c) 2024 Anthropic, PBC. Licensed under MIT; see LICENSES/.
 * Modified to remove SDK/Zod dependencies and use WebCrypto for PKCE.
 */

import type { AuthProvider, McpFetch, UnauthorizedContext } from "../auth-provider.js";
import { isObject } from "../protocol/jsonrpc.js";
import {
	discoverAuthorizationServerMetadata,
	discoverOAuthServerInfo,
	isLoopbackHost,
	parseWwwAuthenticate,
	requireSecureEndpoints,
	secureEndpoint,
	selectResource,
} from "./discovery.js";
import {
	McpOAuthAuthorizationRequiredError,
	OAuthAuthorizationServerChangedError,
	OAuthCredentialsDiscardedError,
	OAuthError,
	OAuthInsecureEndpointError,
	OAuthIssuerMismatchError,
	OAuthRedirectRefusedError,
	OAuthRegistrationError,
	OAuthTemporarilyUnavailableError,
	UNRECORDED_ISSUER_REASON,
} from "./errors.js";
import {
	extractHeaderSecrets,
	isSensitiveKeyNameForMasking,
	redactOAuthErrorText,
	redactUrlForDisplay,
	scrubFetchError,
	stripUrlUserinfoAndHash,
} from "./redact.js";
import {
	type AuthorizationServerMetadata,
	isHttpUrl,
	type OAuthClientInformation,
	type OAuthClientInformationFull,
	type OAuthClientInformationMixed,
	type OAuthClientMetadata,
	type OAuthCredentialBinding,
	type OAuthDiscoveryState,
	type OAuthTokens,
	parseClientInformation,
	parseOAuthTokens,
} from "./types.js";

export type AddClientAuthentication = (
	headers: Headers,
	params: URLSearchParams,
	url: string | URL,
	metadata?: AuthorizationServerMetadata,
) => void | Promise<void>;

/** A Client ID Metadata Document URL and a redirect URI it lists. */
export interface OAuthClientMetadataDocument {
	url: string;
	redirectUrl: string;
}

export interface OAuthClientProvider {
	readonly redirectUrl: string | URL;
	readonly clientMetadata: OAuthClientMetadata;
	/** Called without stored client information. The caller checks server support; the document is not stored. */
	clientMetadataDocument?(metadata: AuthorizationServerMetadata | undefined): OAuthClientMetadataDocument | undefined;
	state?(): string | Promise<string>;
	clientInformation(): OAuthClientInformationMixed | undefined | Promise<OAuthClientInformationMixed | undefined>;
	/** Saves the client with where it was registered, in one write. */
	saveClientInformation?(
		information: OAuthClientInformationMixed,
		binding?: OAuthCredentialBinding,
	): void | Promise<void>;
	tokens(): OAuthTokens | undefined | Promise<OAuthTokens | undefined>;
	/** Saves the tokens with where they were issued, in one write. */
	saveTokens(tokens: OAuthTokens, binding?: OAuthCredentialBinding): void | Promise<void>;
	/** Where the stored client and tokens come from. Without one, they are discarded before any request. */
	credentialBinding?(): OAuthCredentialBinding | undefined | Promise<OAuthCredentialBinding | undefined>;
	redirectToAuthorization(url: URL): void | Promise<void>;
	/** Saves the PKCE verifier with where its authorization request was sent, in one write. */
	saveCodeVerifier(verifier: string, binding?: OAuthCredentialBinding): void | Promise<void>;
	codeVerifier(): string | Promise<string>;
	/**
	 * Where the pending authorization request was sent. Its code is exchanged only there; without one,
	 * no code is exchanged.
	 */
	authorizationBinding?(): OAuthCredentialBinding | undefined | Promise<OAuthCredentialBinding | undefined>;
	addClientAuthentication?: AddClientAuthentication;
	invalidateCredentials?(kind: "all" | "client" | "tokens" | "verifier" | "discovery"): void | Promise<void>;
	saveDiscoveryState?(state: OAuthDiscoveryState): void | Promise<void>;
	discoveryState?(): OAuthDiscoveryState | undefined | Promise<OAuthDiscoveryState | undefined>;
}

export interface OAuthFlowOptions {
	serverUrl: string | URL;
	authorizationCode?: string;
	/** `iss` parameter of the authorization response that delivered `authorizationCode` (RFC 9207). */
	iss?: string;
	scope?: string;
	resourceMetadataUrl?: URL;
	/**
	 * Authorization server metadata document to use instead of discovery, for servers that advertise a
	 * wrong authorization server or none. It is trusted as configured. Must use https, except on loopback.
	 */
	authorizationServerMetadataUrl?: URL;
	fetch?: McpFetch;
	/** Aborts every request of the flow. Requests have no time limit of their own; combine with a timeout as needed. */
	signal?: AbortSignal;
	skipIssuerValidation?: boolean;
	/** Discover the authorization server again instead of using the saved discovery, as a new sign-in does. */
	rediscover?: boolean;
	/**
	 * Go straight to the authorization redirect instead of refreshing stored tokens, for example when the
	 * server asks for scopes the current grant lacks (a refresh keeps the old scope).
	 */
	skipRefresh?: boolean;
}

export type OAuthFlowResult = "AUTHORIZED" | "REDIRECT";
type ClientAuthMethod = "client_secret_basic" | "client_secret_post" | "none";

export interface TokenRequestOptions {
	metadata?: AuthorizationServerMetadata;
	clientInformation: OAuthClientInformationMixed;
	resource?: string;
	addClientAuthentication?: AddClientAuthentication;
	fetch?: McpFetch;
	signal?: AbortSignal;
}

function applicationType(redirectUris: readonly string[]): "native" | "web" {
	const native = redirectUris.some((uri) => {
		if (!URL.canParse(uri)) return false;
		const url = new URL(uri);
		return (url.protocol !== "http:" && url.protocol !== "https:") || isLoopbackHost(url.hostname);
	});
	return native ? "native" : "web";
}

function selectClientAuthMethod(information: OAuthClientInformationMixed, supported: string[]): ClientAuthMethod {
	const hinted = "token_endpoint_auth_method" in information ? information.token_endpoint_auth_method : undefined;
	if (
		hinted &&
		["client_secret_basic", "client_secret_post", "none"].includes(hinted) &&
		(supported.length === 0 || supported.includes(hinted))
	) {
		return hinted as ClientAuthMethod;
	}
	if (supported.length === 0) return information.client_secret ? "client_secret_basic" : "none";
	if (information.client_secret && supported.includes("client_secret_basic")) return "client_secret_basic";
	if (information.client_secret && supported.includes("client_secret_post")) return "client_secret_post";
	if (supported.includes("none")) return "none";
	return information.client_secret ? "client_secret_post" : "none";
}

function applyClientAuthentication(
	method: ClientAuthMethod,
	information: OAuthClientInformation,
	headers: Headers,
	params: URLSearchParams,
): void {
	if (method === "client_secret_basic") {
		if (!information.client_secret) throw new Error("client_secret_basic requires a client secret");
		headers.set("Authorization", basicAuthorizations(information)[0]);
	} else {
		params.set("client_id", information.client_id);
		if (method === "client_secret_post" && information.client_secret)
			params.set("client_secret", information.client_secret);
	}
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	const verifier = Buffer.from(bytes).toString("base64url");
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return { verifier, challenge: Buffer.from(digest).toString("base64url") };
}

export async function startAuthorization(
	authorizationServerUrl: string | URL,
	options: {
		metadata?: AuthorizationServerMetadata;
		clientInformation: OAuthClientInformationMixed;
		redirectUrl: string | URL;
		scope?: string;
		state?: string;
		resource?: string;
	},
): Promise<{ authorizationUrl: URL; codeVerifier: string }> {
	const metadata = options.metadata;
	if (metadata && !metadata.response_types_supported.includes("code")) {
		throw new Error("Authorization server does not support authorization codes");
	}
	if (metadata?.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes("S256")) {
		throw new Error("Authorization server does not support PKCE S256");
	}
	const url = new URL(metadata?.authorization_endpoint ?? new URL("/authorize", authorizationServerUrl));
	// Callers open this URL with the platform URL handler, which also launches files and custom protocols.
	if (!isHttpUrl(url)) throw new Error(`Invalid authorization endpoint ${redactUrlForDisplay(url.href)}`);
	url.username = "";
	url.password = "";
	const { verifier, challenge } = await pkce();
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", options.clientInformation.client_id);
	url.searchParams.set("code_challenge", challenge);
	url.searchParams.set("code_challenge_method", "S256");
	url.searchParams.set("redirect_uri", String(options.redirectUrl));
	if (options.state) url.searchParams.set("state", options.state);
	if (options.scope) url.searchParams.set("scope", options.scope);
	if (options.scope?.split(/\s+/).includes("offline_access")) url.searchParams.set("prompt", "consent");
	if (options.resource) url.searchParams.set("resource", stripUrlUserinfoAndHash(options.resource));
	return { authorizationUrl: url, codeVerifier: verifier };
}

const NON_SECRET_TOKEN_HEADERS = new Set(["accept", "content-type", "user-agent"]);

const SENSITIVE_BODY_FIELDS = new Set([
	"access_token",
	"refresh_token",
	"id_token",
	"client_secret",
	"code_verifier",
	"code",
	"registration_access_token",
	"client_assertion",
	"token",
	"secret",
	"password",
]);

function tokenRequestSecrets(options: TokenRequestOptions, headers: Headers, params: URLSearchParams): string[] {
	const secrets: (string | undefined)[] = [
		options.clientInformation.client_secret,
		params.get("client_secret") ?? undefined,
		params.get("code_verifier") ?? undefined,
		params.get("refresh_token") ?? undefined,
		params.get("code") ?? undefined,
		params.get("client_assertion") ?? undefined,
	];
	headers.forEach((value, name) => {
		if (!NON_SECRET_TOKEN_HEADERS.has(name.toLowerCase())) {
			secrets.push(...extractHeaderSecrets(name, value));
		}
	});
	return secrets.filter((value): value is string => typeof value === "string" && value.length > 0);
}

function responseBodySecrets(value: unknown, depth = 0): string[] {
	if (depth > 6 || value === null || value === undefined || typeof value !== "object") return [];
	if (Array.isArray(value)) {
		return value.flatMap((item) => responseBodySecrets(item, depth + 1));
	}
	const secrets: string[] = [];
	for (const [key, entry] of Object.entries(value)) {
		const lowerKey = key.toLowerCase();
		if (lowerKey === "token_type") continue;
		if (
			typeof entry === "string" &&
			entry.length > 0 &&
			(SENSITIVE_BODY_FIELDS.has(lowerKey) || isSensitiveKeyNameForMasking(key))
		) {
			secrets.push(entry);
		} else if (typeof entry === "object" && entry !== null) {
			secrets.push(...responseBodySecrets(entry, depth + 1));
		}
	}
	return secrets;
}

function tokenEndpointUrl(
	authorizationServerUrl: string | URL,
	metadata: AuthorizationServerMetadata | undefined,
): URL {
	return new URL(metadata?.token_endpoint ?? new URL("/token", authorizationServerUrl));
}

/** Where credentials obtained from this authorization server come from. */
function credentialBinding(
	authorizationServerUrl: string | URL,
	metadata: AuthorizationServerMetadata | undefined,
	resource: string | undefined,
): OAuthCredentialBinding {
	return {
		issuer: metadata?.issuer ?? String(authorizationServerUrl),
		tokenEndpoint: tokenEndpointUrl(authorizationServerUrl, metadata).href,
		...(resource === undefined ? {} : { resource }),
		...(metadata?.revocation_endpoint
			? { revocation: { endpoint: metadata.revocation_endpoint, ...revocationAuthMethods(metadata) } }
			: {}),
	};
}

/**
 * The client authentication methods metadata advertises for its revocation endpoint. Absent means the default of
 * RFC 8414 §2, `client_secret_basic`; the token endpoint's methods don't carry over.
 */
function revocationAuthMethods(metadata: AuthorizationServerMetadata): { authMethods?: string[] } {
	const methods = metadata.revocation_endpoint_auth_methods_supported;
	return methods ? { authMethods: methods } : {};
}

/**
 * How a client authenticates at a revocation endpoint that takes `methods` (absent: `client_secret_basic` only).
 * A client without a secret sends its `client_id`. `undefined` when the endpoint takes none of the methods that
 * a client secret can use, so nothing should be sent.
 */
function revocationAuthMethod(
	client: OAuthClientInformationMixed,
	methods: string[] | undefined,
): ClientAuthMethod | undefined {
	if (!client.client_secret) return "none";
	const supported = methods ?? ["client_secret_basic"];
	if (supported.includes("client_secret_basic")) return "client_secret_basic";
	if (supported.includes("client_secret_post")) return "client_secret_post";
	return undefined;
}

/** Says why without quoting the server's method names, which are text the server chose. */
const UNSUPPORTED_REVOCATION_AUTH =
	"the revocation endpoint takes neither client_secret_basic nor client_secret_post, so nothing was sent";

/**
 * The `client_secret_basic` values to send, in order: the fields form-encoded before they are joined, as RFC 6749
 * §2.3.1 specifies, then, only when that encoding changes a field, the fields as configured, for authorization
 * servers that compare them without decoding.
 */
function basicAuthorizations(client: OAuthClientInformation): [string] | [string, string] {
	const encode = (value: string) => new URLSearchParams({ value }).toString().slice("value=".length);
	const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
	const secret = client.client_secret ?? "";
	const encoded = basic(encode(client.client_id), encode(secret));
	const asConfigured = basic(client.client_id, secret);
	return encoded === asConfigured ? [encoded] : [encoded, asConfigured];
}

/**
 * The `client_secret_basic` header a refused request falls back to, if any, and the secrets that every form carries,
 * so the error of either attempt is scrubbed of both.
 */
interface BasicFallback {
	header?: string;
	secrets: string[];
}

function basicFallback(client: OAuthClientInformation): BasicFallback {
	const forms = basicAuthorizations(client);
	return { header: forms[1], secrets: forms.flatMap((form) => extractHeaderSecrets("authorization", form)) };
}

/**
 * The server refused the client: its answer's `error` is exactly `invalid_client`. The decision to send again reads
 * this type, never `code`, which redaction can change when a secret overlaps it.
 */
class ClientRefusedError extends OAuthError {}

/** The error for an OAuth error answer whose `error` field is `rawCode`, before redaction. */
function oauthErrorClass(rawCode: string): typeof OAuthError {
	return rawCode === "invalid_client" ? ClientRefusedError : OAuthError;
}

/** Sends once more with `fallback` as the `Authorization` header when the server refuses the client (`invalid_client`). */
async function withBasicFallback<T>(
	headers: Headers,
	fallback: string | undefined,
	send: () => Promise<T>,
): Promise<T> {
	try {
		return await send();
	} catch (error) {
		if (fallback === undefined || !(error instanceof ClientRefusedError)) throw error;
		headers.set("Authorization", fallback);
		return await send();
	}
}

/**
 * A binding to save. Its recorded parts (revocation endpoint, client) come from issuance and are given here;
 * they are never taken from metadata read later.
 */
function recorded(
	binding: OAuthCredentialBinding,
	revocation: OAuthCredentialBinding["revocation"],
	clientId: string,
): OAuthCredentialBinding {
	const { revocation: _now, clientId: _client, ...compared } = binding;
	return { ...compared, ...(revocation ? { revocation } : {}), clientId };
}

/** Issuers compare without a trailing slash, as discovery validates them. */
function sameBinding(a: OAuthCredentialBinding, b: OAuthCredentialBinding): boolean {
	const issuer = (value: string) => {
		const href = URL.canParse(value) ? new URL(value).href : value;
		return href.endsWith("/") ? href.slice(0, -1) : href;
	};
	const endpoint = (value: string) => (URL.canParse(value) ? new URL(value).href : value);
	return (
		issuer(a.issuer) === issuer(b.issuer) &&
		endpoint(a.tokenEndpoint) === endpoint(b.tokenEndpoint) &&
		a.resource === b.resource
	);
}

/**
 * Stored credentials go only to the token endpoint that issued them. When the authorization server, its
 * token endpoint, or the protected resource differs, or the credentials don't record where they come from,
 * they are discarded unsent and the user signs in again (OAuth 2.0 Security Best Current Practice, RFC 9700).
 * A provider that can't discard them keeps them, but they are still not sent.
 */
async function checkCredentialBinding(
	provider: OAuthClientProvider,
	current: OAuthCredentialBinding,
): Promise<OAuthCredentialBinding | undefined> {
	const tokens = await provider.tokens();
	const client = await provider.clientInformation();
	if (!tokens && !client) return undefined;
	const bound = await provider.credentialBinding?.();
	if (bound && sameBinding(bound, current)) return bound;
	if (!provider.invalidateCredentials) {
		if (bound) throw new OAuthAuthorizationServerChangedError(bound, current);
		throw new OAuthCredentialsDiscardedError(UNRECORDED_ISSUER_REASON);
	}
	if (bound) {
		await provider.invalidateCredentials("all");
		throw new OAuthAuthorizationServerChangedError(bound, current);
	}
	// The pending sign-in (PKCE verifier and where it started) stays: it has its own check.
	await provider.invalidateCredentials("tokens");
	await provider.invalidateCredentials("client");
	// A client the user configured stays, and goes on to sign in; saved tokens or a registered client don't.
	if (tokens || (await provider.clientInformation())?.client_id !== client?.client_id)
		throw new OAuthCredentialsDiscardedError(UNRECORDED_ISSUER_REASON);
	return undefined;
}

async function tokenRequest(
	authorizationServerUrl: string | URL,
	options: TokenRequestOptions,
	params: URLSearchParams,
): Promise<OAuthTokens> {
	const url = secureEndpoint(tokenEndpointUrl(authorizationServerUrl, options.metadata));
	const headers = new Headers({ Accept: "application/json", "content-type": "application/x-www-form-urlencoded" });
	if (options.resource) params.set("resource", options.resource);
	let basic: BasicFallback = { secrets: [] };
	if (options.addClientAuthentication) {
		await options.addClientAuthentication(headers, params, url, options.metadata);
	} else {
		const method = selectClientAuthMethod(
			options.clientInformation,
			options.metadata?.token_endpoint_auth_methods_supported ?? [],
		);
		applyClientAuthentication(method, options.clientInformation, headers, params);
		if (method === "client_secret_basic") basic = basicFallback(options.clientInformation);
	}
	return withBasicFallback(headers, basic.header, () =>
		sendTokenRequest(url, options, headers, params, basic.secrets),
	);
}

async function sendTokenRequest(
	url: URL,
	options: TokenRequestOptions,
	headers: Headers,
	params: URLSearchParams,
	basicSecrets: string[],
): Promise<OAuthTokens> {
	const requestSecrets = [...tokenRequestSecrets(options, headers, params), ...basicSecrets];
	let response: Response;
	try {
		// A redirect would carry the body (refresh token, code, client secret) to wherever it points.
		response = await (options.fetch ?? globalThis.fetch)(url, {
			method: "POST",
			headers,
			body: params,
			redirect: "manual",
			signal: options.signal,
		});
	} catch (error) {
		throw scrubFetchError(error, requestSecrets);
	}
	if (response.status >= 300 && response.status < 400) {
		void response.body?.cancel().catch(() => {});
		const location = response.headers.get("location");
		throw new OAuthRedirectRefusedError(
			url.href,
			location && URL.canParse(location, url.href) ? new URL(location, url).href : undefined,
		);
	}
	const text = await response.text();
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {}
	// Servers may report OAuth errors with any status, so check the body before the status.
	if (isObject(value) && typeof value.error === "string") {
		const allSecrets = [...requestSecrets, ...responseBodySecrets(value)];
		const safeCode = redactOAuthErrorText(value.error, allSecrets);
		const rawDescription =
			typeof value.error_description === "string" && value.error_description.length > 0
				? value.error_description
				: safeCode;
		const Refusal = oauthErrorClass(value.error);
		throw new Refusal(
			safeCode,
			redactOAuthErrorText(rawDescription, allSecrets),
			typeof value.error_uri === "string" ? redactUrlForDisplay(value.error_uri) : undefined,
			response.status,
		);
	}
	if (!response.ok) {
		const allSecrets = isObject(value) ? [...requestSecrets, ...responseBodySecrets(value)] : requestSecrets;
		throw new OAuthError(
			"server_error",
			`HTTP ${response.status}: ${redactOAuthErrorText(text, allSecrets)}`,
			undefined,
			response.status,
		);
	}
	return parseOAuthTokens(value);
}

export async function registerClient(
	authorizationServerUrl: string | URL,
	options: {
		metadata?: AuthorizationServerMetadata;
		clientMetadata: OAuthClientMetadata;
		scope?: string;
		fetch?: McpFetch;
		signal?: AbortSignal;
	},
): Promise<OAuthClientInformationFull> {
	const endpoint = options.metadata?.registration_endpoint;
	if (options.metadata && !endpoint)
		throw new Error("Authorization server does not support dynamic client registration");
	const endpointUrl = new URL(endpoint ?? new URL("/register", authorizationServerUrl));
	let response: Response;
	try {
		response = await (options.fetch ?? globalThis.fetch)(endpointUrl, {
			method: "POST",
			headers: { Accept: "application/json", "content-type": "application/json" },
			body: JSON.stringify({
				...options.clientMetadata,
				application_type:
					options.clientMetadata.application_type ?? applicationType(options.clientMetadata.redirect_uris),
				...(options.scope ? { scope: options.scope } : {}),
			}),
			redirect: "manual",
			signal: options.signal,
		});
	} catch (error) {
		throw scrubFetchError(error, [endpointUrl.password || undefined]);
	}
	const text = await response.text();
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {}
	if (!response.ok) {
		throw new OAuthRegistrationError(response.status, redactOAuthErrorText(text, responseBodySecrets(parsed)));
	}
	if (parsed === undefined) throw new Error("Invalid OAuth client registration response");
	return parseClientInformation(parsed);
}

export async function exchangeAuthorizationCode(
	authorizationServerUrl: string | URL,
	options: TokenRequestOptions & { code: string; codeVerifier: string; redirectUrl: string | URL },
): Promise<OAuthTokens> {
	return tokenRequest(
		authorizationServerUrl,
		options,
		new URLSearchParams({
			grant_type: "authorization_code",
			code: options.code,
			code_verifier: options.codeVerifier,
			redirect_uri: String(options.redirectUrl),
		}),
	);
}

export async function refreshAuthorization(
	authorizationServerUrl: string | URL,
	options: TokenRequestOptions & { refreshToken: string },
): Promise<OAuthTokens> {
	const tokens = await tokenRequest(
		authorizationServerUrl,
		options,
		new URLSearchParams({ grant_type: "refresh_token", refresh_token: options.refreshToken }),
	);
	return { refresh_token: options.refreshToken, ...tokens };
}

export interface RevocationRequestOptions {
	token: string;
	tokenTypeHint: "refresh_token" | "access_token";
	clientInformation: OAuthClientInformationMixed;
	/**
	 * Client authentication methods the revocation endpoint takes, as its metadata advertises them
	 * (`revocation_endpoint_auth_methods_supported`); absent means `client_secret_basic`.
	 */
	authMethods?: string[];
	fetch?: McpFetch;
	signal?: AbortSignal;
}

/**
 * Revokes one token at a revocation endpoint (RFC 7009), authenticating the client the way the endpoint takes
 * (see `authMethods`). Resolves once the server answers 200; throws otherwise. Never follows a redirect.
 */
export async function revokeToken(endpoint: string | URL, options: RevocationRequestOptions): Promise<void> {
	const url = secureEndpoint(endpoint);
	const headers = new Headers({ Accept: "application/json", "content-type": "application/x-www-form-urlencoded" });
	const params = new URLSearchParams({ token: options.token, token_type_hint: options.tokenTypeHint });
	const method = revocationAuthMethod(options.clientInformation, options.authMethods);
	if (!method) throw new Error(UNSUPPORTED_REVOCATION_AUTH);
	applyClientAuthentication(method, options.clientInformation, headers, params);
	const basic: BasicFallback =
		method === "client_secret_basic" ? basicFallback(options.clientInformation) : { secrets: [] };
	return withBasicFallback(headers, basic.header, () =>
		sendRevocationRequest(url, options, headers, params, basic.secrets),
	);
}

async function sendRevocationRequest(
	url: URL,
	options: RevocationRequestOptions,
	headers: Headers,
	params: URLSearchParams,
	basicSecrets: string[],
): Promise<void> {
	const secrets: string[] = [options.token, ...basicSecrets];
	if (options.clientInformation.client_secret) secrets.push(options.clientInformation.client_secret);
	headers.forEach((value, name) => {
		if (!NON_SECRET_TOKEN_HEADERS.has(name.toLowerCase())) secrets.push(...extractHeaderSecrets(name, value));
	});
	let response: Response;
	try {
		response = await (options.fetch ?? globalThis.fetch)(url, {
			method: "POST",
			headers,
			body: params,
			redirect: "manual",
			signal: options.signal,
		});
	} catch (error) {
		throw scrubFetchError(error, secrets);
	}
	if (response.status >= 300 && response.status < 400) {
		void response.body?.cancel().catch(() => {});
		const location = response.headers.get("location");
		throw new OAuthRedirectRefusedError(
			url.href,
			location && URL.canParse(location, url.href) ? new URL(location, url).href : undefined,
			"revocation",
		);
	}
	const text = await response.text();
	if (response.ok) return;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {}
	const allSecrets = isObject(value) ? [...secrets, ...responseBodySecrets(value)] : secrets;
	if (isObject(value) && typeof value.error === "string") {
		const code = redactOAuthErrorText(value.error, allSecrets);
		const description =
			typeof value.error_description === "string" && value.error_description.length > 0
				? value.error_description
				: code;
		const Refusal = oauthErrorClass(value.error);
		throw new Refusal(code, redactOAuthErrorText(description, allSecrets), undefined, response.status);
	}
	// Only the status code: the body and reason phrase are the server's text, and a body can be a whole page.
	throw new OAuthError("server_error", `HTTP ${response.status}`, undefined, response.status);
}

/** What a sign-out's revocation of the stored tokens did. `issuer` is the authorization server that issued them. */
export type OAuthRevocationResult =
	| { outcome: "revoked"; issuer: string }
	/** The refresh token was revoked; the server doesn't revoke access tokens, so the last one may work until it expires. */
	| { outcome: "refresh-revoked"; issuer: string }
	/** The authorization server advertises no revocation endpoint. */
	| { outcome: "not-offered"; issuer: string }
	| { outcome: "failed"; issuer: string; reason: string }
	/** The issuer's metadata now names another token endpoint (`current`), so nothing was sent. */
	| { outcome: "server-changed"; issuer: string; current: string }
	/** Neither the stored nor the configured client is the one the tokens were issued to, so nothing was sent. */
	| { outcome: "client-changed"; issuer: string }
	/** The tokens don't record which authorization server issued them, so nothing was sent. */
	| { outcome: "unrecorded" }
	| { outcome: "nothing-stored" };

/**
 * Revokes stored tokens (RFC 7009) before a sign-out deletes them: the refresh token, then the access token.
 * Only the issuer speaks for where they go: its own metadata, discovered at the issuer and validated against it,
 * which must still name the token endpoint the tokens are bound to, or else the revocation endpoint recorded with
 * them when they were issued. A metadata document configured later is never consulted. Never throws; the result
 * says what happened.
 */
export async function revokeStoredGrant(options: {
	tokens: OAuthTokens | undefined;
	binding: OAuthCredentialBinding | undefined;
	/** The client registration stored with the tokens. */
	storedClient: OAuthClientInformationMixed | undefined;
	/** The client the configuration names now, if any. */
	configuredClient: OAuthClientInformationMixed | undefined;
	fetch?: McpFetch;
	signal?: AbortSignal;
}): Promise<OAuthRevocationResult> {
	const { tokens, binding } = options;
	if (!tokens?.refresh_token && !tokens?.access_token) return { outcome: "nothing-stored" };
	if (!binding) return { outcome: "unrecorded" };
	const issuer = binding.issuer;
	// Only the client the tokens were issued to revokes them; without a record of it, only the stored registration.
	const client =
		binding.clientId === undefined
			? options.storedClient
			: [options.storedClient, options.configuredClient].find((each) => each?.client_id === binding.clientId);
	if (!client) return { outcome: "client-changed", issuer };
	const failed = (error: unknown): OAuthRevocationResult => ({
		outcome: "failed",
		issuer,
		reason: redactOAuthErrorText(error instanceof Error ? error.message : String(error), [
			tokens.refresh_token,
			tokens.access_token,
			client.client_secret,
		]),
	});
	let metadata: AuthorizationServerMetadata | undefined;
	try {
		metadata = await discoverAuthorizationServerMetadata(issuer, { fetch: options.fetch, signal: options.signal });
	} catch (error) {
		return failed(error);
	}
	// The issuer's own metadata decides when it has any, also by leaving revocation out. The endpoint recorded at
	// issuance, with its authentication methods, serves only an issuer that publishes no metadata.
	let revocation = binding.revocation;
	if (metadata) {
		const current = credentialBinding(metadata.issuer, metadata, binding.resource);
		if (!sameBinding(binding, current)) return { outcome: "server-changed", issuer, current: current.tokenEndpoint };
		revocation = current.revocation;
	}
	if (!revocation) return { outcome: "not-offered", issuer };
	// Nothing is sent when the client can't authenticate the way the endpoint takes.
	if (!revocationAuthMethod(client, revocation.authMethods))
		return { outcome: "failed", issuer, reason: UNSUPPORTED_REVOCATION_AUTH };
	const endpoint = revocation.endpoint;
	const request = {
		clientInformation: client,
		authMethods: revocation.authMethods,
		fetch: options.fetch,
		signal: options.signal,
	};
	try {
		if (tokens.refresh_token)
			await revokeToken(endpoint, { ...request, token: tokens.refresh_token, tokenTypeHint: "refresh_token" });
	} catch (error) {
		return failed(error);
	}
	try {
		if (tokens.access_token)
			await revokeToken(endpoint, { ...request, token: tokens.access_token, tokenTypeHint: "access_token" });
	} catch (error) {
		// Some servers revoke only refresh tokens; RFC 7009 doesn't promise that this ends the access tokens.
		if (tokens.refresh_token && error instanceof OAuthError && error.code === "unsupported_token_type")
			return { outcome: "refresh-revoked", issuer };
		return failed(error);
	}
	return { outcome: "revoked", issuer };
}

/** Errors with which the authorization server rejects the grant or the client: only a new sign-in helps. */
const REAUTHORIZATION_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);

/**
 * Whether a failed token request may succeed when repeated: network errors, timeouts, overloaded or
 * failing servers. A 4xx other than 408 and 429 is an answer, even when reported as `server_error`.
 */
function isTransientTokenFailure(error: unknown): boolean {
	if (error instanceof OAuthError) {
		if (REAUTHORIZATION_ERRORS.has(error.code)) return false;
		const status = error.status ?? 0;
		if (status === 408 || status === 429 || status >= 500) return true;
		if (error.code === "temporarily_unavailable") return true;
		return error.code === "server_error" && status < 400;
	}
	return (
		error instanceof TypeError ||
		(error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError"))
	);
}

function withScope(tokens: OAuthTokens, scope: string | undefined): OAuthTokens {
	return tokens.scope === undefined && scope ? { ...tokens, scope } : tokens;
}

/**
 * Scopes for a step-up authorization: the challenged scopes plus the ones granted so far, since a
 * challenge may list only the missing scopes and a token with just those would lose access the old
 * one had (SEP-2350). Without challenged scopes, `undefined` lets the flow pick its default.
 */
export function stepUpScope(granted: string | undefined, challenged: string | undefined): string | undefined {
	if (!challenged) return undefined;
	const scopes = [granted, challenged].flatMap((scope) => scope?.split(/\s+/).filter(Boolean) ?? []);
	return [...new Set(scopes)].join(" ");
}

async function runFlow(provider: OAuthClientProvider, options: OAuthFlowOptions): Promise<OAuthFlowResult> {
	const metadataUrl = options.authorizationServerMetadataUrl && secureEndpoint(options.authorizationServerMetadataUrl);
	const saved = await provider.discoveryState?.();
	// With a configured metadata URL, discovery is not cached, so changing the URL applies at once.
	let cached = metadataUrl || options.rediscover ? undefined : saved;
	if (options.resourceMetadataUrl && options.resourceMetadataUrl.href !== cached?.resourceMetadataUrl)
		cached = undefined;
	const discovered = cached?.authorizationServerUrl
		? {
				authorizationServerUrl: cached.authorizationServerUrl,
				authorizationServerMetadata:
					cached.authorizationServerMetadata ??
					(await discoverAuthorizationServerMetadata(cached.authorizationServerUrl, {
						fetch: options.fetch,
						skipIssuerValidation: options.skipIssuerValidation,
						signal: options.signal,
					})),
				resourceMetadata: cached.resourceMetadata,
			}
		: await discoverOAuthServerInfo(options.serverUrl, {
				resourceMetadataUrl: options.resourceMetadataUrl,
				authorizationServerMetadataUrl: metadataUrl,
				fetch: options.fetch,
				skipIssuerValidation: options.skipIssuerValidation,
				signal: options.signal,
			});
	const metadata = discovered.authorizationServerMetadata;
	// Discovery checks these too; a discovery saved by an earlier version may not have been.
	secureEndpoint(discovered.authorizationServerUrl);
	requireSecureEndpoints(metadata);
	const resource = selectResource(options.serverUrl, discovered.resourceMetadata);
	const binding = credentialBinding(discovered.authorizationServerUrl, metadata, resource);
	let started: OAuthCredentialBinding | undefined;
	if (options.authorizationCode) {
		// A code goes only to the token endpoint of the authorization request that produced it, even when
		// discovery or a configured metadata document changed while the browser was open.
		started = await provider.authorizationBinding?.();
		if (!started) throw new Error("This sign-in did not record where it started; sign in again");
		if (!sameBinding(started, binding)) throw new OAuthAuthorizationServerChangedError(started, binding, "sign-in");
	}
	const bound = await checkCredentialBinding(provider, binding);
	if (!metadataUrl) {
		await provider.saveDiscoveryState?.({
			...discovered,
			...(options.resourceMetadataUrl || cached?.resourceMetadataUrl
				? { resourceMetadataUrl: options.resourceMetadataUrl?.href ?? cached?.resourceMetadataUrl }
				: {}),
		});
	}
	// `||`, not `??`: an empty scope (for example from `scopes_supported: []`) falls through to the next source.
	const scope =
		options.scope || discovered.resourceMetadata?.scopes_supported?.join(" ") || provider.clientMetadata.scope;
	const stored = await provider.clientInformation();
	const clientDocument = stored ? undefined : provider.clientMetadataDocument?.(metadata);
	if (clientDocument) {
		const url = new URL(clientDocument.url);
		if (url.protocol !== "https:" || url.pathname === "/") throw new Error("Invalid OAuth client metadata URL");
	}
	let client = stored ?? (clientDocument && { client_id: clientDocument.url });
	if (!client) {
		if (options.authorizationCode) throw new Error("OAuth client information is missing during code exchange");
		if (!provider.saveClientInformation) throw new Error("OAuth client information cannot be persisted");
		client = await registerClient(discovered.authorizationServerUrl, {
			metadata,
			clientMetadata: provider.clientMetadata,
			scope,
			fetch: options.fetch,
			signal: options.signal,
		});
		await provider.saveClientInformation(client, recorded(binding, binding.revocation, client.client_id));
	}
	const redirectUrl = clientDocument?.redirectUrl ?? provider.redirectUrl;
	const tokenOptions: TokenRequestOptions = {
		metadata,
		clientInformation: client,
		resource,
		addClientAuthentication: provider.addClientAuthentication,
		fetch: options.fetch,
		signal: options.signal,
	};
	if (options.authorizationCode) {
		// RFC 9207: never send a code from another authorization server to this one. Without metadata there
		// is no issuer to compare with, so any `iss` is rejected.
		const iss = options.iss;
		if (iss !== undefined || metadata?.authorization_response_iss_parameter_supported) {
			if (iss !== metadata?.issuer) throw new OAuthIssuerMismatchError(metadata?.issuer, iss);
		}
		const tokens = await exchangeAuthorizationCode(discovered.authorizationServerUrl, {
			...tokenOptions,
			code: options.authorizationCode,
			codeVerifier: await provider.codeVerifier(),
			redirectUrl,
		});
		// A response without `scope` grants the requested scope (RFC 6749 §5.1). Recorded so a step-up can
		// keep it. Callers pass the options of the authorization request, so `scope` is what was requested.
		// A new grant: recorded with where its authorization request went.
		await provider.saveTokens(withScope(tokens, scope), recorded(binding, started?.revocation, client.client_id));
		return "AUTHORIZED";
	}
	const existing = options.skipRefresh ? undefined : await provider.tokens();
	if (existing?.refresh_token) {
		try {
			const tokens = await refreshAuthorization(discovered.authorizationServerUrl, {
				...tokenOptions,
				refreshToken: existing.refresh_token,
			});
			// A refresh without `scope` keeps the scope of the grant (RFC 6749 §6).
			// The same grant: what was recorded at issuance stays, whatever the metadata says now.
			await provider.saveTokens(
				withScope(tokens, existing.scope),
				recorded(binding, bound?.revocation, bound?.clientId ?? client.client_id),
			);
			return "AUTHORIZED";
		} catch (error) {
			if (
				options.signal?.aborted ||
				error instanceof OAuthInsecureEndpointError ||
				error instanceof OAuthRedirectRefusedError
			)
				throw error;
			// The grant may still be valid: keep it, and the pending PKCE state, for another attempt.
			if (isTransientTokenFailure(error)) throw new OAuthTemporarilyUnavailableError(error);
			if (error instanceof OAuthError && error.code !== "server_error") throw error;
		}
	}
	const state = await provider.state?.();
	const authorization = await startAuthorization(discovered.authorizationServerUrl, {
		metadata,
		clientInformation: client,
		redirectUrl,
		scope,
		state,
		resource,
	});
	await provider.saveCodeVerifier(authorization.codeVerifier, binding);
	await provider.redirectToAuthorization(authorization.authorizationUrl);
	return "REDIRECT";
}

export async function authorizeMcp(provider: OAuthClientProvider, options: OAuthFlowOptions): Promise<OAuthFlowResult> {
	// A failed code exchange says nothing about the stored credentials, which may belong to another sign-in.
	const refreshing = !options.authorizationCode && !options.skipRefresh;
	const refreshToken = refreshing ? (await provider.tokens())?.refresh_token : undefined;
	try {
		return await runFlow(provider, options);
	} catch (error) {
		if (!refreshing || !(error instanceof OAuthError)) throw error;
		if (["invalid_client", "unauthorized_client"].includes(error.code)) {
			await provider.invalidateCredentials?.("all");
			return runFlow(provider, options);
		}
		if (error.code === "invalid_grant") {
			// Only the rejected grant is dropped: tokens saved meanwhile (another sign-in or refresh) are tried instead.
			if ((await provider.tokens())?.refresh_token === refreshToken)
				await provider.invalidateCredentials?.("tokens");
			return runFlow(provider, options);
		}
		throw error;
	}
}

/**
 * Auth provider for `StreamableHttpTransport`. After a 401 it refreshes the tokens, or throws
 * `McpOAuthAuthorizationRequiredError` when the user has to authorize (again). Concurrent 401s share
 * one refresh, and a request whose token was already replaced is just retried: with rotating refresh
 * tokens, a second refresh with the old refresh token would fail and discard the new grant.
 */
export function adaptOAuthProvider(provider: OAuthClientProvider): AuthProvider {
	let inFlight: Promise<void> | undefined;
	return {
		token: async () => (await provider.tokens())?.access_token,
		onUnauthorized: async (context: UnauthorizedContext) => {
			const challenge = parseWwwAuthenticate(context.response.headers.get("www-authenticate"));
			const insufficientScope = challenge.error === "insufficient_scope";
			if (!insufficientScope && !inFlight && context.token !== undefined) {
				const current = (await provider.tokens())?.access_token;
				if (current !== undefined && current !== context.token) return;
			}
			inFlight ??= Promise.resolve(insufficientScope ? provider.tokens() : undefined)
				.then((granted) =>
					authorizeMcp(provider, {
						serverUrl: context.serverUrl,
						resourceMetadataUrl: challenge.resourceMetadataUrl,
						scope: insufficientScope ? stepUpScope(granted?.scope, challenge.scope) : challenge.scope,
						fetch: context.fetch,
						skipRefresh: insufficientScope,
					}),
				)
				.then((result) => {
					if (result === "REDIRECT") throw new McpOAuthAuthorizationRequiredError();
				})
				.finally(() => {
					inFlight = undefined;
				});
			await inFlight;
		},
	};
}
