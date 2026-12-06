/*
 * Adapted from modelcontextprotocol/typescript-sdk v1.29.0 src/client/auth.ts.
 * Copyright (c) 2024 Anthropic, PBC. Licensed under MIT; see LICENSES/.
 * Modified to remove Zod/CORS shims and enforce authorization-server issuer validation.
 */

import type { McpFetch } from "../auth-provider.js";
import { LATEST_PROTOCOL_VERSION } from "../protocol/types.js";
import { OAuthInsecureEndpointError, OAuthIssuerMismatchError, OAuthRedirectRefusedError } from "./errors.js";
import { redactUrlForDisplay, scrubFetchError } from "./redact.js";
import {
	type AuthorizationServerMetadata,
	type OAuthChallenge,
	type OAuthProtectedResourceMetadata,
	type OAuthServerInfo,
	parseAuthorizationServerMetadata,
	parseProtectedResourceMetadata,
} from "./types.js";

export function isLoopbackHost(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

/** Authorization server URLs must use https, except on this machine. */
export function secureEndpoint(value: string | URL): URL {
	const url = new URL(value);
	if (url.protocol !== "https:" && !isLoopbackHost(url.hostname)) throw new OAuthInsecureEndpointError(url.href);
	return url;
}

/** Every endpoint of authorization server metadata must use https, except on this machine. */
export function requireSecureEndpoints(metadata: AuthorizationServerMetadata | undefined): void {
	if (!metadata) return;
	for (const endpoint of [
		metadata.issuer,
		metadata.authorization_endpoint,
		metadata.token_endpoint,
		metadata.registration_endpoint,
	]) {
		if (endpoint !== undefined) secureEndpoint(endpoint);
	}
}

function discard(response: Response | undefined): void {
	void response?.body?.cancel().catch(() => {});
}

/** 4xx and 502 mean "not here", so discovery tries the next candidate URL. */
function isDiscoveryMiss(status: number): boolean {
	return (status >= 400 && status < 500) || status === 502;
}

/** Path suffix for `/.well-known/<kind><path>`; empty for the root path. */
function pathSuffix(pathname: string): string {
	return pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

function field(header: string, name: string): string | undefined {
	const match = header.match(new RegExp(String.raw`(?:^|[,\s])${name}=(?:"([^"]*)"|([^\s,]+))`, "i"));
	// An empty value (`scope=""`) carries no information, so it counts as absent.
	return match?.[1] || match?.[2] || undefined;
}

export function parseWwwAuthenticate(header: string | null): OAuthChallenge {
	if (!header) return {};
	const scheme = header.trimStart().split(/\s+/, 1)[0]?.toLowerCase();
	if (scheme !== "bearer" && scheme !== "dpop") return {};
	const resourceMetadata = field(header, "resource_metadata");
	let resourceMetadataUrl: URL | undefined;
	if (resourceMetadata) {
		try {
			resourceMetadataUrl = new URL(resourceMetadata);
		} catch {}
	}
	return {
		resourceMetadataUrl,
		scope: field(header, "scope"),
		error: field(header, "error"),
		errorDescription: field(header, "error_description"),
	};
}

const MAX_METADATA_REDIRECTS = 5;

/**
 * Metadata decides where credentials go, so redirects are followed only within the origin asked, which
 * keeps every hop on its scheme, host, and port.
 */
async function fetchMetadata(
	url: URL,
	fetch: McpFetch,
	protocolVersion: string,
	signal: AbortSignal | undefined,
): Promise<Response> {
	let current = url;
	for (let redirects = 0; ; redirects++) {
		let response: Response;
		try {
			response = await fetch(current, {
				headers: { Accept: "application/json", "MCP-Protocol-Version": protocolVersion },
				redirect: "manual",
				signal,
			});
		} catch (error) {
			throw scrubFetchError(error, [current.password || undefined]);
		}
		const location = response.headers.get("location");
		if (response.status < 300 || response.status >= 400 || !location) return response;
		discard(response);
		const next = URL.canParse(location, current.href) ? new URL(location, current) : undefined;
		if (!next || next.origin !== url.origin || redirects >= MAX_METADATA_REDIRECTS)
			throw new OAuthRedirectRefusedError(current.href, next?.href, "metadata");
		current = next;
	}
}

async function parseJsonBody(response: Response, label: string): Promise<unknown> {
	const text = await response.text();
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`Invalid ${label}`);
	}
}

export async function discoverProtectedResourceMetadata(
	serverUrl: string | URL,
	options: {
		resourceMetadataUrl?: string | URL;
		protocolVersion?: string;
		fetch?: McpFetch;
		signal?: AbortSignal;
	} = {},
): Promise<OAuthProtectedResourceMetadata> {
	const server = new URL(serverUrl);
	const fetch = options.fetch ?? globalThis.fetch;
	const version = options.protocolVersion ?? LATEST_PROTOCOL_VERSION;
	let response = await fetchMetadata(
		options.resourceMetadataUrl
			? new URL(options.resourceMetadataUrl)
			: new URL(`/.well-known/oauth-protected-resource${pathSuffix(server.pathname)}`, server.origin),
		fetch,
		version,
		options.signal,
	);
	if (!options.resourceMetadataUrl && server.pathname !== "/" && isDiscoveryMiss(response.status)) {
		discard(response);
		response = await fetchMetadata(
			new URL("/.well-known/oauth-protected-resource", server.origin),
			fetch,
			version,
			options.signal,
		);
	}
	if (!response.ok) {
		discard(response);
		throw new Error(`HTTP ${response.status} loading OAuth protected resource metadata`);
	}
	return parseProtectedResourceMetadata(await parseJsonBody(response, "OAuth protected resource metadata"));
}

export function buildAuthorizationServerDiscoveryUrls(
	authorizationServerUrl: string | URL,
): { url: URL; type: "oauth" | "oidc" }[] {
	const issuer = new URL(authorizationServerUrl);
	const path = pathSuffix(issuer.pathname);
	const urls: { url: URL; type: "oauth" | "oidc" }[] = [
		{ url: new URL(`/.well-known/oauth-authorization-server${path}`, issuer.origin), type: "oauth" },
		{ url: new URL(`/.well-known/openid-configuration${path}`, issuer.origin), type: "oidc" },
	];
	if (path) urls.push({ url: new URL(`${path}/.well-known/openid-configuration`, issuer.origin), type: "oidc" });
	return urls;
}

export async function discoverAuthorizationServerMetadata(
	authorizationServerUrl: string | URL,
	options: { fetch?: McpFetch; protocolVersion?: string; skipIssuerValidation?: boolean; signal?: AbortSignal } = {},
): Promise<AuthorizationServerMetadata | undefined> {
	const fetch = options.fetch ?? globalThis.fetch;
	secureEndpoint(authorizationServerUrl);
	for (const { url } of buildAuthorizationServerDiscoveryUrls(authorizationServerUrl)) {
		const response = await fetchMetadata(
			url,
			fetch,
			options.protocolVersion ?? LATEST_PROTOCOL_VERSION,
			options.signal,
		);
		if (!response.ok) {
			discard(response);
			if (isDiscoveryMiss(response.status)) continue;
			throw new Error(
				`HTTP ${response.status} loading authorization server metadata from ${redactUrlForDisplay(url.href)}`,
			);
		}
		const metadata = parseAuthorizationServerMetadata(await parseJsonBody(response, "authorization server metadata"));
		if (!options.skipIssuerValidation) {
			const expected = String(authorizationServerUrl);
			// URL parsing adds a trailing slash to bare origins, so compare without one on either side.
			const trim = (value: string) => (value.endsWith("/") ? value.slice(0, -1) : value);
			if (trim(metadata.issuer) !== trim(expected)) throw new OAuthIssuerMismatchError(expected, metadata.issuer);
		}
		requireSecureEndpoints(metadata);
		return metadata;
	}
	return undefined;
}

/** A configured metadata document. It is trusted as configured, so its issuer is not compared with its URL. */
export async function loadAuthorizationServerMetadata(
	url: URL,
	options: { fetch?: McpFetch; signal?: AbortSignal } = {},
): Promise<AuthorizationServerMetadata> {
	const response = await fetchMetadata(
		url,
		options.fetch ?? globalThis.fetch,
		LATEST_PROTOCOL_VERSION,
		options.signal,
	);
	if (!response.ok) {
		discard(response);
		throw new Error(
			`HTTP ${response.status} loading authorization server metadata from ${redactUrlForDisplay(url.href)}`,
		);
	}
	const metadata = parseAuthorizationServerMetadata(await parseJsonBody(response, "authorization server metadata"));
	requireSecureEndpoints(metadata);
	return metadata;
}

export async function discoverOAuthServerInfo(
	serverUrl: string | URL,
	options: {
		resourceMetadataUrl?: URL;
		/** Metadata document to use instead of discovery. It is trusted as configured, so its issuer is not checked. */
		authorizationServerMetadataUrl?: URL;
		fetch?: McpFetch;
		skipIssuerValidation?: boolean;
		signal?: AbortSignal;
	} = {},
): Promise<OAuthServerInfo> {
	let resourceMetadata: OAuthProtectedResourceMetadata | undefined;
	try {
		resourceMetadata = await discoverProtectedResourceMetadata(serverUrl, {
			resourceMetadataUrl: options.resourceMetadataUrl,
			fetch: options.fetch,
			signal: options.signal,
		});
	} catch (error) {
		if (error instanceof TypeError) throw error;
	}
	if (options.authorizationServerMetadataUrl) {
		const metadata = await loadAuthorizationServerMetadata(options.authorizationServerMetadataUrl, options);
		return { authorizationServerUrl: metadata.issuer, authorizationServerMetadata: metadata, resourceMetadata };
	}
	const fallbackOrigin = new URL("/", serverUrl);
	fallbackOrigin.username = "";
	fallbackOrigin.password = "";
	const authorizationServerUrl = resourceMetadata?.authorization_servers?.[0] ?? String(fallbackOrigin);
	return {
		authorizationServerUrl,
		authorizationServerMetadata: await discoverAuthorizationServerMetadata(authorizationServerUrl, {
			fetch: options.fetch,
			skipIssuerValidation: options.skipIssuerValidation,
			signal: options.signal,
		}),
		resourceMetadata,
	};
}

export function resourceUrlFromServerUrl(value: string | URL): URL {
	const url = new URL(value);
	url.username = "";
	url.password = "";
	url.hash = "";
	return url;
}

export function selectResource(serverUrl: string | URL, metadata?: OAuthProtectedResourceMetadata): string | undefined {
	if (!metadata) return undefined;
	const requested = resourceUrlFromServerUrl(serverUrl);
	const configured = new URL(metadata.resource);
	if (requested.origin !== configured.origin) {
		throw new Error(
			`Protected resource ${redactUrlForDisplay(metadata.resource)} does not match MCP server ${redactUrlForDisplay(requested.href)}`,
		);
	}
	const requestedPath = requested.pathname.endsWith("/") ? requested.pathname : `${requested.pathname}/`;
	const configuredPath = configured.pathname.endsWith("/") ? configured.pathname : `${configured.pathname}/`;
	if (!requestedPath.startsWith(configuredPath)) {
		throw new Error(
			`Protected resource ${redactUrlForDisplay(metadata.resource)} does not match MCP server ${redactUrlForDisplay(requested.href)}`,
		);
	}
	return metadata.resource;
}
