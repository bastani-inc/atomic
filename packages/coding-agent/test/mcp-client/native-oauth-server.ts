import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { LATEST_PROTOCOL_VERSION } from "../../src/extensions/mcp/client/index.js";

/** How a revocation endpoint answers. */
export type RevocationMode = "ok" | "503" | "refresh-only" | "stall" | { redirect: string };

/** A 503 answer, a dropped connection, or no answer at all. */
export type RefreshFailure = "503" | "network error" | "stall";

async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}

/**
 * The client a `client_secret_basic` endpoint accepts. `rfc6749` form-decodes each field as RFC 6749 §2.3.1 says;
 * `as-sent` compares the fields as they arrive, as some authorization servers do.
 */
export interface BasicClient {
	clientId: string;
	clientSecret: string;
	decoding: "rfc6749" | "as-sent";
}

function basicClientMatches(header: string | undefined, client: BasicClient): boolean {
	if (!header?.startsWith("Basic ")) return false;
	const credentials = Buffer.from(header.slice("Basic ".length), "base64").toString("utf8");
	const colon = credentials.indexOf(":");
	if (colon < 0) return false;
	const decode = (field: string) =>
		client.decoding === "rfc6749" ? (new URLSearchParams(`field=${field}`).get("field") ?? "") : field;
	return (
		decode(credentials.slice(0, colon)) === client.clientId &&
		decode(credentials.slice(colon + 1)) === client.clientSecret
	);
}

function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
	response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
}

/**
 * MCP server protected by OAuth, with its own authorization server (discovery, DCR, PKCE, refresh).
 * `iss` is sent as the `iss` parameter of authorization responses (RFC 9207).
 * The MCP endpoint assigns a session, so closing a connection sends a DELETE. Paths added to `stall`
 * accept requests and never answer them, like an unresponsive server. `failRefreshes` makes refresh
 * grants fail the way a temporarily unavailable token endpoint does. Refresh tokens rotate; `refreshDelayMs`
 * slows refresh grants down, and `revokeOnReplay` revokes every refresh token when a rotated one is used again
 * (RFC 9700 §4.14.2).
 */
export async function startOAuthMcpServer(
	options: { iss?: string; refreshDelayMs?: number; revokeOnReplay?: boolean } = {},
) {
	const log: string[] = [];
	const registrations: Record<string, unknown>[] = [];
	const deletes: (string | undefined)[] = [];
	const stall = new Set<string>();
	const stalled: { path: string; request: IncomingMessage }[] = [];
	const validTokens = new Set<string>();
	const refreshTokens = new Set<string>();
	const rotatedRefreshTokens = new Set<string>();
	const refreshGrants: string[] = [];
	const challenges = new Map<string, string>();
	let issued = 0;
	let origin = "";
	let refreshFailure: { mode: RefreshFailure; remaining: number } | undefined;
	let challengeMetadataUrl: string | undefined;
	let authorizationServers: string[] | undefined;
	let tokenRedirect: string | undefined;
	/** How the revocation endpoint answers; without one, the metadata advertises none. */
	let revocation: RevocationMode | undefined;
	let tokenEndpointPath = "/token";
	let metadataHidden = false;
	const revocations: {
		token: string;
		hint: string | null;
		clientId: string | null;
		clientSecret: string | null;
		authorization: string | null;
	}[] = [];
	let revocationAuthMethods: string[] | undefined;
	let tokenAuthMethods = ["none"];
	let acceptOther: ((token: string) => boolean) | undefined;
	let basicClient: BasicClient | undefined;
	const tokenAuthorizations: (string | null)[] = [];
	/** The Basic credentials of refused requests, which `invalid_client` answers quote when `echoRefusedClients` is on. */
	const refusedCredentials: string[] = [];
	let echoRefused = false;
	const rejectsClient = (request: IncomingMessage, response: ServerResponse): boolean => {
		if (!basicClient || basicClientMatches(request.headers.authorization, basicClient)) return false;
		refusedCredentials.push((request.headers.authorization ?? "").replace(/^Basic /, ""));
		json(
			response,
			401,
			{
				error: "invalid_client",
				...(echoRefused ? { error_description: `unknown client: ${refusedCredentials.join(", ")}` } : {}),
			},
			{ "www-authenticate": 'Basic realm="oauth"' },
		);
		return true;
	};

	const issueTokens = () => {
		issued++;
		const tokens = { access_token: `access-${issued}`, refresh_token: `refresh-${issued}` };
		validTokens.add(tokens.access_token);
		refreshTokens.add(tokens.refresh_token);
		return { ...tokens, token_type: "Bearer", expires_in: 3600 };
	};

	const handleMcp = async (request: IncomingMessage, response: ServerResponse) => {
		const token = request.headers.authorization?.replace(/^Bearer /, "");
		if (request.method === "DELETE") deletes.push(token);
		if (request.method !== "POST") {
			response.writeHead(request.method === "GET" ? 405 : 200).end();
			return;
		}
		if (!token || !(validTokens.has(token) || acceptOther?.(token))) {
			log.push(`401 ${token ?? "none"}`);
			response
				.writeHead(401, {
					"www-authenticate": `Bearer resource_metadata="${challengeMetadataUrl ?? `${origin}/.well-known/oauth-protected-resource/mcp`}"`,
				})
				.end();
			return;
		}
		const message = JSON.parse(await readBody(request)) as { id?: number; method: string; params?: unknown };
		if (message.id === undefined) {
			response.writeHead(202).end();
			return;
		}
		let result: unknown;
		if (message.method === "initialize") {
			result = {
				protocolVersion: LATEST_PROTOCOL_VERSION,
				capabilities: { tools: {} },
				serverInfo: { name: "issues", version: "1.0.0" },
			};
		} else if (message.method === "tools/list") {
			result = { tools: [{ name: "whoami", inputSchema: { type: "object", properties: {} } }] };
		} else if (message.method === "tools/call") {
			log.push(`call ${token}`);
			result = { content: [{ type: "text", text: `token ${token}` }] };
		} else {
			result = {};
		}
		json(response, 200, { jsonrpc: "2.0", id: message.id, result }, { "mcp-session-id": "session-1" });
	};

	const handle = async (request: IncomingMessage, response: ServerResponse) => {
		const url = new URL(request.url ?? "/", origin);
		if (stall.has(url.pathname)) {
			stalled.push({ path: url.pathname, request });
			return;
		}
		switch (url.pathname) {
			case "/mcp":
				return handleMcp(request, response);
			case "/.well-known/oauth-protected-resource/mcp":
				return json(response, 200, {
					resource: `${origin}/mcp`,
					authorization_servers: authorizationServers ?? [origin],
				});
			case "/.well-known/oauth-authorization-server":
			// The same document, for `oauth.authServerMetadataUrl`; it stays when the well-known one is hidden.
			case "/custom-metadata.json":
				if (metadataHidden && url.pathname !== "/custom-metadata.json") break;
				return json(response, 200, {
					issuer: origin,
					authorization_endpoint: `${origin}/authorize`,
					token_endpoint: `${origin}${tokenEndpointPath}`,
					registration_endpoint: `${origin}/register`,
					response_types_supported: ["code"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: tokenAuthMethods,
					...(revocation ? { revocation_endpoint: `${origin}/revoke` } : {}),
					...(revocationAuthMethods ? { revocation_endpoint_auth_methods_supported: revocationAuthMethods } : {}),
				});
			case "/register": {
				const metadata = JSON.parse(await readBody(request)) as Record<string, unknown>;
				log.push("register");
				registrations.push(metadata);
				return json(response, 201, { ...metadata, client_id: "client-1" });
			}
			case "/authorize": {
				const code = `code-${challenges.size + 1}`;
				challenges.set(code, url.searchParams.get("code_challenge") ?? "");
				const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
				redirect.searchParams.set("code", code);
				redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
				if (options.iss) redirect.searchParams.set("iss", options.iss);
				response.writeHead(302, { location: redirect.href }).end();
				return;
			}
			case "/revoke": {
				const params = new URLSearchParams(await readBody(request));
				const token = params.get("token") ?? "";
				revocations.push({
					token,
					hint: params.get("token_type_hint"),
					clientId: params.get("client_id"),
					clientSecret: params.get("client_secret"),
					authorization: request.headers.authorization ?? null,
				});
				if (rejectsClient(request, response)) return;
				if (typeof revocation === "object") {
					response.writeHead(307, { location: revocation.redirect }).end();
					return;
				}
				// Accepts the request and never answers, like an unresponsive server.
				if (revocation === "stall") return;
				if (revocation === "503") {
					response.writeHead(503, { "content-type": "text/plain" }).end("Service Unavailable");
					return;
				}
				if (revocation === "refresh-only" && params.get("token_type_hint") === "access_token") {
					return json(response, 400, { error: "unsupported_token_type" });
				}
				refreshTokens.delete(token);
				validTokens.delete(token);
				response.writeHead(200).end();
				return;
			}
			case "/token": {
				if (tokenRedirect) {
					await readBody(request);
					response.writeHead(307, { location: tokenRedirect }).end();
					return;
				}
				const params = new URLSearchParams(await readBody(request));
				tokenAuthorizations.push(request.headers.authorization ?? null);
				if (rejectsClient(request, response)) return;
				if (params.get("grant_type") === "authorization_code") {
					const challenge = challenges.get(params.get("code") ?? "");
					const verifier = createHash("sha256")
						.update(params.get("code_verifier") ?? "")
						.digest("base64url");
					if (!challenge || challenge !== verifier) return json(response, 400, { error: "invalid_grant" });
					challenges.delete(params.get("code") ?? "");
					log.push("token code");
					return json(response, 200, issueTokens());
				}
				if (refreshFailure && refreshFailure.remaining > 0) {
					refreshFailure.remaining--;
					log.push(`token refresh ${refreshFailure.mode}`);
					if (refreshFailure.mode === "network error") request.socket.destroy();
					else if (refreshFailure.mode === "stall") stalled.push({ path: url.pathname, request });
					else response.writeHead(503, { "content-type": "text/plain" }).end("Service Unavailable");
					return;
				}
				const refresh = params.get("refresh_token") ?? "";
				refreshGrants.push(refresh);
				if (options.refreshDelayMs) await new Promise((resolve) => setTimeout(resolve, options.refreshDelayMs));
				if (!refreshTokens.delete(refresh)) {
					if (options.revokeOnReplay && rotatedRefreshTokens.has(refresh)) refreshTokens.clear();
					return json(response, 400, { error: "invalid_grant" });
				}
				rotatedRefreshTokens.add(refresh);
				log.push("token refresh");
				return json(response, 200, issueTokens());
			}
		}
		response.writeHead(404).end();
	};

	const server: Server = createServer((request, response) => {
		void handle(request, response).catch((error) => {
			response.writeHead(500).end(String(error));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("test server did not bind to TCP");
	origin = `http://127.0.0.1:${address.port}`;
	return {
		url: `${origin}/mcp`,
		log,
		/** Client metadata of dynamic client registrations. */
		registrations,
		/** Refresh tokens of refresh grants, in the order they arrived. */
		refreshGrants,
		/** Refresh tokens the server still accepts. */
		refreshTokens,
		/** Access tokens of session DELETE requests. */
		deletes,
		stall,
		/** Requests to stalled paths, still open unless the client gave up. */
		stalled,
		/** Simulates access token expiry. */
		/** A valid access token issued without a sign-in, like one of a provider login. */
		issueAccessToken: () => issueTokens().access_token,
		expireAccessTokens: () => validTokens.clear(),
		/** Simulates a revoked grant: refreshes fail with `invalid_grant`. */
		revokeRefreshTokens: () => refreshTokens.clear(),
		/** The `resource_metadata` URL that 401 challenges name; the server's own by default. */
		challengeWith: (url: string | undefined) => {
			challengeMetadataUrl = url;
		},
		/** The authorization servers the server's own resource metadata names; itself by default. */
		nameAuthorizationServers: (servers: string[] | undefined) => {
			authorizationServers = servers;
		},
		/** The MCP endpoint also accepts access tokens `accept` approves, such as ones another server issued. */
		acceptTokens: (accept: ((token: string) => boolean) | undefined) => {
			acceptOther = accept;
		},
		/**
		 * Advertise a revocation endpoint (RFC 7009) that revokes, fails with 503, redirects, or revokes only refresh
		 * tokens; `undefined` advertises none.
		 */
		offerRevocation: (mode: RevocationMode | undefined) => {
			revocation = mode;
		},
		/** The client authentication methods the metadata advertises for its token endpoint (`none` by default). */
		acceptTokenAuth: (methods: string[]) => {
			tokenAuthMethods = methods;
		},
		/**
		 * The token and revocation endpoints answer `invalid_client` unless a request authenticates as `client` with
		 * `client_secret_basic`; `undefined` accepts every request.
		 */
		requireBasicClient: (client: BasicClient | undefined) => {
			basicClient = client;
		},
		/** `invalid_client` answers quote the Base64 Basic credentials of every request refused so far. */
		echoRefusedClients: () => {
			echoRefused = true;
		},
		/** The `Authorization` header of each token request, in the order they arrived. */
		tokenAuthorizations,
		/** The client authentication methods the metadata advertises for its revocation endpoint. */
		acceptRevocationAuth: (methods: string[] | undefined) => {
			revocationAuthMethods = methods;
		},
		/** The metadata names `path` as the token endpoint from now on. */
		moveTokenEndpoint: (path: string) => {
			tokenEndpointPath = path;
		},
		/** The well-known metadata answers 404 from now on, as for a server that publishes none. */
		hideMetadata: () => {
			metadataHidden = true;
		},
		/** Revocation requests, in the order they arrived. */
		revocations,
		/** Token requests are answered with a 307 redirect to `url`. */
		redirectTokenRequests: (url: string | undefined) => {
			tokenRedirect = url;
		},
		/** The next `times` refresh grants fail with `mode`; refresh tokens stay valid. */
		failRefreshes: (mode: RefreshFailure, times = Number.POSITIVE_INFINITY) => {
			refreshFailure = { mode, remaining: times };
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
