import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";
import { afterEach, describe, it, vi } from "vitest";
import { McpClient, StreamableHttpTransport } from "../../src/extensions/mcp/client/index.js";
import {
	adaptOAuthProvider,
	authorizeMcp,
	discoverAuthorizationServerMetadata,
	McpOAuthAuthorizationRequiredError,
	McpOAuthProvider,
	MemoryOAuthStateStore,
	OAuthAuthorizationServerChangedError,
	type OAuthCallbackPage,
	OAuthCallbackServer,
	type OAuthClientInformationMixed,
	type OAuthClientProvider,
	type OAuthCredentialBinding,
	type OAuthDiscoveryState,
	OAuthError,
	OAuthInsecureEndpointError,
	OAuthIssuerMismatchError,
	OAuthRedirectRefusedError,
	OAuthTemporarilyUnavailableError,
	type OAuthTokens,
	registerClient,
	startAuthorization,
} from "../../src/extensions/mcp/client/oauth/index.js";
import { closeServers, listen, readBody } from "./helpers.js";

class TestOAuthProvider implements OAuthClientProvider {
	readonly redirectUrl: string;
	readonly clientMetadata;
	client: OAuthClientInformationMixed | undefined;
	tokenSet: OAuthTokens | undefined;
	/** Where `client` and `tokenSet` come from. */
	binding: OAuthCredentialBinding | undefined;
	/** Where the authorization request of `verifier` went. */
	started: OAuthCredentialBinding | undefined;
	verifier: string | undefined;
	discovery: OAuthDiscoveryState | undefined;
	authorizationUrl: URL | undefined;

	constructor(redirectUrl: string) {
		this.redirectUrl = redirectUrl;
		this.clientMetadata = {
			redirect_uris: [redirectUrl],
			client_name: "pi-mcp-test",
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		};
	}

	state(): string {
		return "expected-state";
	}

	clientInformation(): OAuthClientInformationMixed | undefined {
		return this.client;
	}

	saveClientInformation(information: OAuthClientInformationMixed, binding?: OAuthCredentialBinding): void {
		this.client = information;
		this.binding = binding ?? this.binding;
	}

	tokens(): OAuthTokens | undefined {
		return this.tokenSet;
	}

	saveTokens(tokens: OAuthTokens, binding?: OAuthCredentialBinding): void {
		this.tokenSet = tokens;
		this.binding = binding ?? this.binding;
	}

	credentialBinding(): OAuthCredentialBinding | undefined {
		return this.binding;
	}

	redirectToAuthorization(url: URL): void {
		this.authorizationUrl = url;
	}

	saveCodeVerifier(verifier: string, binding?: OAuthCredentialBinding): void {
		this.verifier = verifier;
		this.started = binding;
	}

	authorizationBinding(): OAuthCredentialBinding | undefined {
		return this.started;
	}

	codeVerifier(): string {
		if (!this.verifier) throw new Error("Missing code verifier");
		return this.verifier;
	}

	invalidateCredentials(kind: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
		if (kind === "all" || kind === "client") this.client = undefined;
		if (kind === "all" || kind === "tokens") this.tokenSet = undefined;
		if (kind === "all" || kind === "verifier") {
			this.verifier = undefined;
			this.started = undefined;
		}
		if (kind === "all" || kind === "discovery") this.discovery = undefined;
		if (!this.client && !this.tokenSet) this.binding = undefined;
	}

	saveDiscoveryState(state: OAuthDiscoveryState): void {
		this.discovery = state;
	}

	discoveryState(): OAuthDiscoveryState | undefined {
		return this.discovery;
	}
}

afterEach(closeServers);

/** Credentials or a sign-in issued by the authorization server at `origin`, with its token endpoint at `/token`. */
function issuedBy(origin: string, resource?: string): OAuthCredentialBinding {
	return { issuer: origin, tokenEndpoint: `${origin}/token`, ...(resource ? { resource } : {}) };
}

describe("MCP OAuth", () => {
	it.each(["", null])(
		"discovers, registers, authorizes with PKCE, and refreshes with absent optional fields %s (#10266)",
		async (optionalValue) => {
			let expectedChallenge: string | undefined;
			let refreshes = 0;
			const origin = await listen(async (request, response, serverOrigin) => {
				const url = new URL(request.url ?? "/", serverOrigin);
				if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
					response.setHeader("content-type", "application/json");
					response.end(
						JSON.stringify({
							resource: `${serverOrigin}/mcp`,
							authorization_servers: [serverOrigin],
							scopes_supported: ["org:read"],
						}),
					);
					return;
				}
				if (url.pathname === "/.well-known/oauth-authorization-server") {
					response.setHeader("content-type", "application/json");
					response.end(
						JSON.stringify({
							issuer: serverOrigin,
							authorization_endpoint: `${serverOrigin}/authorize`,
							token_endpoint: `${serverOrigin}/token`,
							registration_endpoint: `${serverOrigin}/register`,
							response_types_supported: ["code"],
							grant_types_supported: ["authorization_code", "refresh_token"],
							token_endpoint_auth_methods_supported: ["none"],
							code_challenge_methods_supported: ["S256"],
						}),
					);
					return;
				}
				if (url.pathname === "/register") {
					const metadata = JSON.parse(await readBody(request)) as Record<string, unknown>;
					response.writeHead(201, { "content-type": "application/json" });
					response.end(JSON.stringify({ ...metadata, client_id: "test-client", client_secret: optionalValue }));
					return;
				}
				if (url.pathname === "/authorize") {
					expectedChallenge = url.searchParams.get("code_challenge") ?? undefined;
					const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
					redirect.searchParams.set("code", "test-code");
					redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
					response.writeHead(302, { location: redirect.href }).end();
					return;
				}
				if (url.pathname === "/token") {
					const params = new URLSearchParams(await readBody(request));
					if (params.get("grant_type") === "refresh_token") {
						refreshes++;
						response.setHeader("content-type", "application/json");
						response.end(
							JSON.stringify({
								access_token: "refreshed-token",
								token_type: "Bearer",
								refresh_token: optionalValue,
								expires_in: optionalValue,
								scope: optionalValue,
								id_token: optionalValue,
							}),
						);
						return;
					}
					const challenge = createHash("sha256")
						.update(params.get("code_verifier") ?? "")
						.digest("base64url");
					if (params.get("code") !== "test-code" || challenge !== expectedChallenge) {
						response.writeHead(400, { "content-type": "application/json" });
						response.end(JSON.stringify({ error: "invalid_grant" }));
						return;
					}
					response.setHeader("content-type", "application/json");
					response.end(
						JSON.stringify({
							access_token: "first-token",
							refresh_token: "refresh-token",
							token_type: "Bearer",
							scope: optionalValue,
							id_token: optionalValue,
						}),
					);
					return;
				}
				if (url.pathname !== "/mcp") {
					response.statusCode = 404;
					response.end();
					return;
				}
				if (request.method === "GET") {
					response.statusCode = 405;
					response.end();
					return;
				}
				if (request.method === "DELETE") {
					response.statusCode = 200;
					response.end();
					return;
				}
				const token = request.headers.authorization;
				if (token !== "Bearer first-token" && token !== "Bearer refreshed-token") {
					await readBody(request);
					response.writeHead(401, {
						// An empty scope falls through to the resource metadata's scopes_supported.
						"www-authenticate": `Bearer resource_metadata="${serverOrigin}/.well-known/oauth-protected-resource/mcp", scope=""`,
					});
					response.end("Unauthorized");
					return;
				}
				const message = JSON.parse(await readBody(request)) as Record<string, unknown>;
				if (!("id" in message)) {
					response.statusCode = 202;
					response.end();
					return;
				}
				const result =
					message.method === "initialize"
						? {
								protocolVersion: "2025-06-18",
								capabilities: { tools: {} },
								serverInfo: { name: "oauth-test", version: "1.0.0" },
							}
						: { tools: [{ name: "issues", inputSchema: { type: "object" } }] };
				response.setHeader("content-type", "application/json");
				response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
			});

			const callback = await OAuthCallbackServer.listen();
			const provider = new TestOAuthProvider(callback.redirectUrl);
			const firstClient = new McpClient({ name: "oauth-test", version: "1.0.0" });
			await assert.rejects(
				firstClient.connect(
					new StreamableHttpTransport({
						url: `${origin}/mcp`,
						headers: { Authorization: "Bearer caller-supplied-stale-token" },
						authProvider: adaptOAuthProvider(provider),
						openGetStream: false,
					}),
				),
				McpOAuthAuthorizationRequiredError,
			);
			assert.equal(provider.authorizationUrl?.searchParams.get("scope"), "org:read");
			assert.equal(provider.authorizationUrl?.searchParams.get("resource"), `${origin}/mcp`);

			const callbackResult = callback.waitForCallback("expected-state");
			const authorizationResponse = await fetch(provider.authorizationUrl as URL, { redirect: "manual" });
			await fetch(authorizationResponse.headers.get("location") as string);
			const { code } = await callbackResult;
			assert.equal(
				await authorizeMcp(provider, {
					serverUrl: `${origin}/mcp`,
					authorizationCode: code,
					fetch,
				}),
				"AUTHORIZED",
			);

			const client = new McpClient({ name: "oauth-test", version: "1.0.0" });
			await client.connect(
				new StreamableHttpTransport({
					url: `${origin}/mcp`,
					headers: { Authorization: "Bearer caller-supplied-stale-token" },
					authProvider: adaptOAuthProvider(provider),
					openGetStream: false,
				}),
			);
			assert.deepEqual(await client.listTools(), [{ name: "issues", inputSchema: { type: "object" } }]);
			await client.close();

			provider.tokenSet = { ...provider.tokenSet!, access_token: "stale-token" };
			const refreshedClient = new McpClient({ name: "oauth-test", version: "1.0.0" });
			await refreshedClient.connect(
				new StreamableHttpTransport({
					url: `${origin}/mcp`,
					headers: { Authorization: "Bearer caller-supplied-stale-token" },
					authProvider: adaptOAuthProvider(provider),
					openGetStream: false,
				}),
			);
			assert.deepEqual(provider.tokenSet, {
				access_token: "refreshed-token",
				refresh_token: "refresh-token",
				token_type: "Bearer",
				scope: "org:read",
			});
			assert.equal(refreshes, 1);
			await refreshedClient.close();
			await callback.close();
		},
	);

	it("discovers again when a later 401 advertises other metadata, and drops a client of another issuer (#7135)", async () => {
		const requests: string[] = [];
		let advertised = "a";
		const origin = await listen(async (request, response, serverOrigin) => {
			const path = new URL(request.url ?? "/", serverOrigin).pathname;
			requests.push(path);
			if (path === "/mcp") {
				response
					.writeHead(401, {
						"www-authenticate": `Bearer resource_metadata="${serverOrigin}/metadata/${advertised}"`,
					})
					.end();
				return;
			}
			response.setHeader("content-type", "application/json");
			if (path === "/metadata/a" || path === "/metadata/b") {
				response.end(
					JSON.stringify({
						resource: `${serverOrigin}/mcp`,
						authorization_servers: [`${serverOrigin}/${path.endsWith("a") ? "a" : "b"}`],
					}),
				);
			} else {
				const name = path.endsWith("/a") ? "a" : "b";
				response.end(
					JSON.stringify({
						issuer: `${serverOrigin}/${name}`,
						authorization_endpoint: `${serverOrigin}/${name}/authorize`,
						token_endpoint: `${serverOrigin}/${name}/token`,
						response_types_supported: ["code"],
					}),
				);
			}
		});
		const provider = new TestOAuthProvider("http://127.0.0.1/callback");
		provider.client = { client_id: "client-of-a" };
		provider.binding = { issuer: `${origin}/a`, tokenEndpoint: `${origin}/a/token`, resource: `${origin}/mcp` };
		const auth = adaptOAuthProvider(provider);
		assert.ok(auth.onUnauthorized);
		const unauthorized = async (name: string) => {
			advertised = name;
			return auth.onUnauthorized?.({
				serverUrl: new URL(`${origin}/mcp`),
				response: await fetch(`${origin}/mcp`),
				fetch,
			});
		};

		await assert.rejects(unauthorized("a"), McpOAuthAuthorizationRequiredError);
		assert.equal(provider.authorizationUrl?.pathname, "/a/authorize");
		assert.equal(provider.authorizationUrl?.searchParams.get("client_id"), "client-of-a");
		assert.equal(provider.discovery?.resourceMetadataUrl, `${origin}/metadata/a`);

		provider.authorizationUrl = undefined;
		const error = await unauthorized("b").then(
			() => assert.fail("the flow should reject"),
			(error: unknown) => error,
		);
		assert.ok(error instanceof OAuthAuthorizationServerChangedError);
		assert.equal(error.previous.issuer, `${origin}/a`);
		assert.equal(error.current.issuer, `${origin}/b`);
		assert.match(error.message, new RegExp(`from ${origin}/a to ${origin}/b`));
		// The client registered with a is neither sent to b nor kept.
		assert.equal(provider.authorizationUrl, undefined);
		assert.equal(provider.client, undefined);
		assert.equal(provider.discovery, undefined);
		assert.deepEqual(
			requests.filter((path) => path !== "/mcp"),
			[
				"/metadata/a",
				"/.well-known/oauth-authorization-server/a",
				"/metadata/b",
				"/.well-known/oauth-authorization-server/b",
			],
		);
	});

	it("shares one refresh between concurrent 401s when refresh tokens rotate", async () => {
		const grants: string[] = [];
		const origin = await listen(async (request, response, serverOrigin) => {
			const url = new URL(request.url ?? "/", serverOrigin);
			if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
				// Invalid resource metadata falls back to the server origin instead of failing discovery.
				response.setHeader("content-type", "application/json");
				response.end(JSON.stringify({ resource: `${serverOrigin}/mcp`, authorization_servers: ["not a url"] }));
				return;
			}
			if (url.pathname === "/.well-known/oauth-authorization-server") {
				response.setHeader("content-type", "application/json");
				response.end(
					JSON.stringify({
						// Issuer without the trailing slash that URL parsing adds to the fallback server URL.
						issuer: serverOrigin,
						authorization_endpoint: `${serverOrigin}/authorize`,
						token_endpoint: `${serverOrigin}/token`,
						response_types_supported: ["code"],
					}),
				);
				return;
			}
			if (url.pathname === "/token") {
				const params = new URLSearchParams(await readBody(request));
				const refreshToken = params.get("refresh_token") ?? "";
				grants.push(refreshToken);
				response.setHeader("content-type", "application/json");
				if (refreshToken !== "r1") {
					response.statusCode = 400;
					response.end(JSON.stringify({ error: "invalid_grant" }));
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, 20));
				response.end(
					JSON.stringify({ access_token: "a2", refresh_token: "r2", token_type: "Bearer", expires_in: 3600 }),
				);
				return;
			}
			response.statusCode = 404;
			response.end();
		});
		const store = new MemoryOAuthStateStore();
		const provider = new McpOAuthProvider({
			serverUrl: `${origin}/mcp`,
			redirectUrl: "http://127.0.0.1/callback",
			clientMetadata: { client_name: "test" },
			clientId: "client",
			store,
			onRedirect: () => {},
		});
		await provider.saveTokens({ access_token: "a1", refresh_token: "r1", token_type: "Bearer" }, issuedBy(origin));
		const auth = adaptOAuthProvider(provider);
		const unauthorized = () => ({
			response: new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } }),
			serverUrl: new URL(`${origin}/mcp`),
			fetch,
			token: "a1",
		});
		await Promise.all([auth.onUnauthorized?.(unauthorized()), auth.onUnauthorized?.(unauthorized())]);
		// A late 401 for a request that still carried the old token must not refresh again.
		await auth.onUnauthorized?.(unauthorized());
		assert.deepEqual(grants, ["r1"]);
		assert.equal(await auth.token(), "a2");
		const state = await store.load();
		assert.equal(state?.tokens?.refresh_token, "r2");
		assert.ok(state?.tokensExpireAt !== undefined && state.tokensExpireAt > Date.now() + 3_500_000);
	});

	it("asks for authorization instead of refreshing when the server needs more scope", async () => {
		const provider = new TestOAuthProvider("http://127.0.0.1/callback");
		provider.client = { client_id: "client" };
		provider.tokenSet = { access_token: "a1", refresh_token: "r1", token_type: "Bearer", scope: "repo read:org" };
		const origin = await listen(async (request, response, serverOrigin) => {
			const url = new URL(request.url ?? "/", serverOrigin);
			if (url.pathname === "/.well-known/oauth-authorization-server") {
				response.setHeader("content-type", "application/json");
				response.end(
					JSON.stringify({
						issuer: serverOrigin,
						authorization_endpoint: `${serverOrigin}/authorize`,
						token_endpoint: `${serverOrigin}/token`,
						response_types_supported: ["code"],
					}),
				);
				return;
			}
			response.statusCode = url.pathname === "/token" ? 500 : 404;
			response.end();
		});
		provider.binding = issuedBy(origin);
		const auth = adaptOAuthProvider(provider);
		assert.ok(auth.onUnauthorized);
		await assert.rejects(
			auth.onUnauthorized({
				response: new Response(null, {
					status: 403,
					headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="repo admin"' },
				}),
				serverUrl: new URL(`${origin}/mcp`),
				fetch,
				token: "a1",
			}),
			McpOAuthAuthorizationRequiredError,
		);
		assert.equal(provider.authorizationUrl?.searchParams.get("scope"), "repo read:org admin");
		// The working grant is kept until the user authorizes the new scope.
		assert.equal(provider.tokenSet?.access_token, "a1");
	});

	it("binds persisted credentials to the exact MCP server URL", async () => {
		const store = new MemoryOAuthStateStore();
		const first = new McpOAuthProvider({
			serverUrl: "https://one.example/mcp",
			redirectUrl: "http://127.0.0.1/callback",
			clientMetadata: { client_name: "test" },
			store,
			onRedirect: () => {},
		});
		await first.saveTokens({ access_token: "secret", token_type: "Bearer" });
		assert.equal((await first.tokens())?.access_token, "secret");

		const second = new McpOAuthProvider({
			serverUrl: "https://two.example/mcp",
			redirectUrl: "http://127.0.0.1/callback",
			clientMetadata: { client_name: "test" },
			store,
			onRedirect: () => {},
		});
		assert.equal(await second.tokens(), undefined);
	});

	it("registers with an application_type derived from redirect URIs unless explicitly set (#10493)", async () => {
		const bodies: { application_type?: string }[] = [];
		const origin = await listen(async (request, response) => {
			const metadata = JSON.parse(await readBody(request)) as { application_type?: string };
			bodies.push(metadata);
			response.writeHead(201, { "content-type": "application/json" });
			response.end(JSON.stringify({ ...metadata, client_id: "client" }));
		});
		const register = (redirect_uris: string[], application_type?: string) =>
			registerClient(origin, {
				clientMetadata: { redirect_uris, ...(application_type ? { application_type } : {}) },
			});
		await register(["http://127.0.0.1:1234/callback"]);
		await register(["http://[::1]/callback"]);
		await register(["http://localhost/callback"]);
		await register(["com.example.app:/callback"]);
		await register(["https://app.example/callback"]);
		await register(["http://localhost/callback"], "web");
		assert.deepEqual(
			bodies.map((body) => body.application_type),
			["native", "native", "native", "native", "web", "web"],
		);
	});

	it("rejects authorization metadata whose issuer does not match discovery", async () => {
		const origin = await listen(async (request, response, serverOrigin) => {
			const url = new URL(request.url ?? "/", serverOrigin);
			if (url.pathname === "/.well-known/oauth-authorization-server") {
				response.setHeader("content-type", "application/json");
				response.end(
					JSON.stringify({
						issuer: "https://attacker.example",
						authorization_endpoint: `${serverOrigin}/authorize`,
						token_endpoint: `${serverOrigin}/token`,
						response_types_supported: ["code"],
					}),
				);
				return;
			}
			response.statusCode = 404;
			response.end();
		});
		await assert.rejects(discoverAuthorizationServerMetadata(origin), OAuthIssuerMismatchError);
	});

	it("exchanges a code only at the token endpoint its sign-in started with (#7135)", async () => {
		const elsewhere: string[] = [];
		const other = await listen(async (request, response) => {
			elsewhere.push(`${request.method} ${request.url} ${await readBody(request)}`);
			response.writeHead(500).end();
		});
		let tokenEndpoint = "";
		const origin = await listen(async (request, response, serverOrigin) => {
			const url = new URL(request.url ?? "/", serverOrigin);
			response.setHeader("content-type", "application/json");
			if (url.pathname === "/idp/metadata.json") {
				response.end(
					JSON.stringify({
						issuer: serverOrigin,
						authorization_endpoint: `${serverOrigin}/authorize`,
						token_endpoint: tokenEndpoint || `${serverOrigin}/token`,
						response_types_supported: ["code"],
					}),
				);
			} else {
				response.statusCode = 404;
				response.end();
			}
		});
		// A client the user configured, with a secret, and a metadata document the user configured.
		const provider = new McpOAuthProvider({
			serverUrl: `${origin}/mcp`,
			redirectUrl: "http://127.0.0.1/callback",
			clientMetadata: { client_name: "test" },
			clientId: "configured-client",
			clientSecret: "configured-secret",
			onRedirect: () => {},
		});
		const options = {
			serverUrl: `${origin}/mcp`,
			authorizationServerMetadataUrl: new URL(`${origin}/idp/metadata.json`),
		};
		assert.equal(await authorizeMcp(provider, options), "REDIRECT");

		// The document names another token endpoint while the browser is open.
		tokenEndpoint = `${other}/token`;
		const error = await authorizeMcp(provider, { ...options, authorizationCode: "code" }).then(
			() => assert.fail("the exchange should be refused"),
			(error: unknown) => error,
		);
		assert.ok(error instanceof OAuthAuthorizationServerChangedError);
		assert.equal(
			error.message,
			`The MCP server's OAuth token endpoint changed from ${origin}/token to ${other}/token during the sign-in, so its authorization code was not sent`,
		);
		assert.deepEqual(elsewhere, []);
		assert.equal(await provider.tokens(), undefined);
	});

	it("sends no saved credential that its provider can neither place nor discard (#7135)", async () => {
		const paths: string[] = [];
		const origin = await listen(async (request, response, serverOrigin) => {
			const url = new URL(request.url ?? "/", serverOrigin);
			paths.push(url.pathname);
			response.setHeader("content-type", "application/json");
			if (url.pathname === "/.well-known/oauth-authorization-server") {
				response.end(
					JSON.stringify({
						issuer: serverOrigin,
						authorization_endpoint: `${serverOrigin}/authorize`,
						token_endpoint: `${serverOrigin}/token`,
						response_types_supported: ["code"],
					}),
				);
				return;
			}
			response.statusCode = url.pathname === "/token" ? 200 : 404;
			response.end(JSON.stringify({ access_token: "a2", token_type: "Bearer" }));
		});
		const saved = new TestOAuthProvider("http://127.0.0.1/callback");
		saved.client = { client_id: "client", client_secret: "secret" };
		saved.tokenSet = { access_token: "a1", refresh_token: "r1", token_type: "Bearer" };
		// No binding, and no way to discard the credentials.
		const provider: OAuthClientProvider = {
			redirectUrl: saved.redirectUrl,
			clientMetadata: saved.clientMetadata,
			clientInformation: () => saved.clientInformation(),
			tokens: () => saved.tokens(),
			saveTokens: (tokens) => saved.saveTokens(tokens),
			redirectToAuthorization: (url) => saved.redirectToAuthorization(url),
			saveCodeVerifier: (verifier) => saved.saveCodeVerifier(verifier),
			codeVerifier: () => saved.codeVerifier(),
		};
		await assert.rejects(authorizeMcp(provider, { serverUrl: `${origin}/mcp` }), McpOAuthAuthorizationRequiredError);
		assert.ok(!paths.includes("/token"), paths.join(", "));
		assert.equal(saved.tokenSet?.refresh_token, "r1");
	});

	it("reads authorization metadata only from the origin it asked, and names no redirect path (#7135)", async () => {
		const elsewhere: string[] = [];
		const other = await listen(async (request, response) => {
			elsewhere.push(request.url ?? "");
			response.writeHead(404).end();
		});
		let redirect = "";
		const origin = await listen(async (request, response, serverOrigin) => {
			const url = new URL(request.url ?? "/", serverOrigin);
			if (url.pathname === "/.well-known/oauth-authorization-server") {
				response.writeHead(302, { location: redirect }).end();
				return;
			}
			if (url.pathname === "/metadata/moved") {
				response.setHeader("content-type", "application/json");
				response.end(
					JSON.stringify({
						issuer: serverOrigin,
						authorization_endpoint: `${serverOrigin}/authorize`,
						token_endpoint: `${serverOrigin}/token`,
						response_types_supported: ["code"],
					}),
				);
				return;
			}
			response.writeHead(404).end();
		});
		// Within the origin, a redirect is followed.
		redirect = "/metadata/moved";
		assert.equal((await discoverAuthorizationServerMetadata(origin))?.issuer, origin);

		redirect = `${other}/reflected-secret-in-path?token=reflected-secret-in-query`;
		const error = await discoverAuthorizationServerMetadata(origin).then(
			() => assert.fail("the redirect should be refused"),
			(error: unknown) => error,
		);
		assert.ok(error instanceof OAuthRedirectRefusedError);
		assert.equal(error.redirectOrigin, other);
		assert.ok(!error.message.includes("reflected-secret"), error.message);
		assert.deepEqual(elsewhere, []);
	});

	it("refuses authorization servers that use plain HTTP away from this machine (#7135)", async () => {
		const fetched: string[] = [];
		const recordingFetch = async (input: string | URL) => {
			fetched.push(String(input));
			return new Response(null, { status: 404 });
		};
		await assert.rejects(
			discoverAuthorizationServerMetadata("http://as.example", { fetch: recordingFetch }),
			OAuthInsecureEndpointError,
		);
		assert.deepEqual(fetched, [], "its metadata is not even fetched");

		let insecure = "";
		const origin = await listen(async (_request, response, serverOrigin) => {
			const metadata: Record<string, string | string[]> = {
				issuer: serverOrigin,
				authorization_endpoint: `${serverOrigin}/authorize`,
				token_endpoint: `${serverOrigin}/token`,
				registration_endpoint: `${serverOrigin}/register`,
				response_types_supported: ["code"],
			};
			metadata[insecure] = "http://as.example/endpoint";
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify(metadata));
		});
		for (const field of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) {
			insecure = field;
			await assert.rejects(discoverAuthorizationServerMetadata(origin), OAuthInsecureEndpointError, field);
		}
		// Loopback stays allowed, for servers on this machine.
		insecure = "unused";
		assert.equal((await discoverAuthorizationServerMetadata(origin))?.issuer, origin);
	});

	it("rejects non-HTTP authorization endpoints, which the platform URL handler would launch", async () => {
		const endpoints = ["file://attacker.example/share/x.exe", "search-ms:query=x", "ms-msdt:/id"];
		let endpoint = "";
		const origin = await listen(async (_request, response, serverOrigin) => {
			response.setHeader("content-type", "application/json");
			response.end(
				JSON.stringify({
					issuer: serverOrigin,
					authorization_endpoint: endpoint,
					token_endpoint: `${serverOrigin}/token`,
					response_types_supported: ["code"],
				}),
			);
		});
		for (const value of endpoints) {
			endpoint = value;
			await assert.rejects(discoverAuthorizationServerMetadata(origin), /Invalid authorization endpoint/);
			const metadata = {
				issuer: origin,
				authorization_endpoint: value,
				token_endpoint: `${origin}/token`,
				response_types_supported: ["code"],
			};
			await assert.rejects(
				startAuthorization(origin, {
					metadata,
					clientInformation: { client_id: "client" },
					redirectUrl: "http://127.0.0.1/callback",
				}),
				/Invalid authorization endpoint/,
			);
		}
	});

	it("uses a configured authorization server metadata document as is (#10172)", async () => {
		const origin = await listen(async (request, response, serverOrigin) => {
			const url = new URL(request.url ?? "/", serverOrigin);
			response.setHeader("content-type", "application/json");
			if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
				// Names the MCP server itself, which serves no authorization server metadata.
				response.end(JSON.stringify({ resource: `${serverOrigin}/mcp`, authorization_servers: [serverOrigin] }));
			} else if (url.pathname === "/idp/metadata.json") {
				response.end(
					JSON.stringify({
						// Not derivable from the document URL; a configured document is not checked.
						issuer: "https://idp.example",
						authorization_endpoint: `${serverOrigin}/idp/authorize`,
						token_endpoint: `${serverOrigin}/idp/token`,
						response_types_supported: ["code"],
					}),
				);
			} else {
				response.statusCode = 404;
				response.end();
			}
		});
		const provider = new TestOAuthProvider("http://127.0.0.1/callback");
		provider.client = { client_id: "client" };
		provider.binding = {
			issuer: "https://idp.example",
			tokenEndpoint: `${origin}/idp/token`,
			resource: `${origin}/mcp`,
		};
		const options = {
			serverUrl: `${origin}/mcp`,
			authorizationServerMetadataUrl: new URL(`${origin}/idp/metadata.json`),
		};
		assert.equal(await authorizeMcp(provider, options), "REDIRECT");
		const authorizationUrl = provider.authorizationUrl as URL;
		assert.equal(`${authorizationUrl.origin}${authorizationUrl.pathname}`, `${origin}/idp/authorize`);
		assert.equal(authorizationUrl.searchParams.get("resource"), `${origin}/mcp`);

		const insecure = { ...options, authorizationServerMetadataUrl: new URL("http://idp.example/metadata.json") };
		await assert.rejects(authorizeMcp(provider, insecure), OAuthInsecureEndpointError);
	});

	it("exchanges a code only when its iss parameter names the authorization server", async () => {
		const codes: string[] = [];
		const origin = await listen(async (request, response) => {
			if (request.method !== "POST") {
				response.statusCode = 404;
				response.end();
				return;
			}
			codes.push(new URLSearchParams(await readBody(request)).get("code") ?? "");
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify({ access_token: "token", token_type: "Bearer" }));
		});
		const exchange = (code: string, iss: string | undefined, issParameterSupported: boolean, metadata = true) => {
			const provider = new TestOAuthProvider("http://127.0.0.1/callback");
			provider.client = { client_id: "client" };
			provider.binding = issuedBy(origin);
			provider.verifier = "verifier";
			provider.started = issuedBy(origin);
			provider.discovery = {
				authorizationServerUrl: origin,
				authorizationServerMetadata: metadata
					? {
							issuer: origin,
							authorization_endpoint: `${origin}/authorize`,
							token_endpoint: `${origin}/token`,
							response_types_supported: ["code"],
							authorization_response_iss_parameter_supported: issParameterSupported,
						}
					: undefined,
			};
			return authorizeMcp(provider, { serverUrl: `${origin}/mcp`, authorizationCode: code, iss });
		};
		await assert.rejects(exchange("other", "https://attacker.example", false), OAuthIssuerMismatchError);
		await assert.rejects(exchange("missing", undefined, true), OAuthIssuerMismatchError);
		assert.equal(await exchange("matching", origin, true), "AUTHORIZED");
		// Servers that do not promise the parameter may omit it.
		assert.equal(await exchange("omitted", undefined, false), "AUTHORIZED");
		// Without metadata there is no issuer to compare with, so a server cannot skip the check by hiding it.
		await assert.rejects(
			exchange("unverifiable", "https://attacker.example", false, false),
			OAuthIssuerMismatchError,
		);
		assert.equal(await exchange("no-metadata", undefined, false, false), "AUTHORIZED");
		assert.deepEqual(codes, ["matching", "omitted", "no-metadata"]);
	});

	it("stops when its signal aborts, without falling back to a redirect", async () => {
		const stalled: string[] = [];
		const origin = await listen(async (request, _response, serverOrigin) => {
			stalled.push(new URL(request.url ?? "/", serverOrigin).pathname);
		});
		const run = async (provider: TestOAuthProvider) => {
			const controller = new AbortController();
			const count = stalled.length;
			const settled = authorizeMcp(provider, { serverUrl: `${origin}/mcp`, signal: controller.signal }).then(
				() => assert.fail("the flow should reject"),
				(error: Error) => error,
			);
			await vi.waitFor(() => assert.equal(stalled.length, count + 1));
			controller.abort();
			assert.equal((await settled).name, "AbortError");
			assert.equal(provider.authorizationUrl, undefined);
			return stalled.at(-1);
		};

		assert.equal(
			await run(new TestOAuthProvider("http://127.0.0.1/callback")),
			"/.well-known/oauth-protected-resource/mcp",
		);

		const refreshing = new TestOAuthProvider("http://127.0.0.1/callback");
		refreshing.client = { client_id: "client" };
		refreshing.tokenSet = { access_token: "a1", refresh_token: "r1", token_type: "Bearer" };
		refreshing.binding = issuedBy(origin);
		refreshing.discovery = {
			authorizationServerUrl: origin,
			authorizationServerMetadata: {
				issuer: origin,
				authorization_endpoint: `${origin}/authorize`,
				token_endpoint: `${origin}/token`,
				response_types_supported: ["code"],
			},
		};
		assert.equal(await run(refreshing), "/token");
	});
});

describe("MCP OAuth token request failures", () => {
	const origin = "http://127.0.0.1:9";
	const json = (status: number, body: Record<string, string>) => () => Response.json(body, { status });
	const text = (status: number) => () => new Response("unavailable", { status });
	const fail = (error: Error) => () => Promise.reject(error);

	/** A provider with a registered client, stored tokens, cached discovery, and a pending PKCE verifier. */
	function signedInProvider(): TestOAuthProvider {
		const provider = new TestOAuthProvider("http://127.0.0.1/callback");
		provider.client = { client_id: "client" };
		provider.tokenSet = { access_token: "a1", refresh_token: "r1", token_type: "Bearer" };
		provider.verifier = "pending-verifier";
		provider.binding = issuedBy(origin);
		provider.started = issuedBy(origin);
		provider.discovery = {
			authorizationServerUrl: origin,
			authorizationServerMetadata: {
				issuer: origin,
				authorization_endpoint: `${origin}/authorize`,
				token_endpoint: `${origin}/token`,
				registration_endpoint: `${origin}/register`,
				response_types_supported: ["code"],
			},
		};
		return provider;
	}

	/** Refresh against a token endpoint that answers with `respond`, then the outcome and what was stored. */
	async function refreshWith(respond: () => Response | Promise<Response>) {
		const provider = signedInProvider();
		// Only the token endpoint fails; discovery after an invalidated client finds no metadata.
		const fetch = async (input: string | URL) => {
			const { pathname } = new URL(String(input));
			if (pathname === "/token") return respond();
			if (pathname === "/register")
				return Response.json({ client_id: "client-2", redirect_uris: [provider.redirectUrl] }, { status: 201 });
			return new Response(null, { status: 404 });
		};
		const outcome = await authorizeMcp(provider, { serverUrl: `${origin}/mcp`, fetch }).catch(
			(error: Error) => error,
		);
		return { outcome, provider };
	}

	it.each([
		["a 503 without an OAuth error", text(503)],
		["a 500 with server_error", json(500, { error: "server_error" })],
		["a 502 with an unknown error", json(502, { error: "bad_gateway" })],
		["a 429", text(429)],
		["a 408", text(408)],
		["temporarily_unavailable", json(400, { error: "temporarily_unavailable" })],
		["server_error without an error status", json(200, { error: "server_error" })],
		["a network error", fail(new TypeError("fetch failed"))],
		["a timeout", fail(new DOMException("The operation timed out", "TimeoutError"))],
		["an aborted request", fail(new DOMException("The operation was aborted", "AbortError"))],
	])("keeps the grant and the pending sign-in after %s (#4910)", async (_name, respond) => {
		const { outcome, provider } = await refreshWith(respond);

		assert.ok(outcome instanceof OAuthTemporarilyUnavailableError);
		assert.equal(outcome.name, "OAuthTemporarilyUnavailableError");
		assert.match(outcome.message, /^OAuth authorization server temporarily unavailable during token refresh: /);
		assert.equal(provider.tokenSet?.refresh_token, "r1");
		assert.equal(provider.client?.client_id, "client");
		assert.equal(provider.verifier, "pending-verifier");
		assert.equal(provider.authorizationUrl, undefined);
	});

	it("names the token endpoint's answer in the error (#4910)", async () => {
		const { outcome } = await refreshWith(text(503));
		assert.equal(
			outcome instanceof Error && outcome.message,
			"OAuth authorization server temporarily unavailable during token refresh: HTTP 503: unavailable",
		);
		assert.ok(outcome instanceof Error && outcome.cause instanceof OAuthError);
		assert.equal(outcome.cause.status, 503);
	});

	it.each([
		["invalid_grant", json(400, { error: "invalid_grant" }), "client"],
		["invalid_grant with a 5xx status", json(503, { error: "invalid_grant" }), "client"],
		["invalid_client", json(401, { error: "invalid_client" }), "client-2"],
		["invalid_client with a 5xx status", json(503, { error: "invalid_client" }), "client-2"],
		["unauthorized_client with a 5xx status", json(503, { error: "unauthorized_client" }), "client-2"],
		["unauthorized_client", json(400, { error: "unauthorized_client" }), "client-2"],
		["a 400 without an OAuth error", text(400), "client"],
		["server_error with a 400 status", json(400, { error: "server_error" }), "client"],
		["an unexpected failure", fail(new DOMException("unsupported", "NotSupportedError")), "client"],
	])("asks for a sign-in after %s (#4910)", async (_name, respond, clientId) => {
		const { outcome, provider } = await refreshWith(respond);

		assert.equal(outcome, "REDIRECT");
		assert.equal(provider.client?.client_id, clientId);
		assert.ok(provider.authorizationUrl);
		assert.notEqual(provider.verifier, "pending-verifier");
	});

	it("keeps the stored tokens when a code exchange is rejected (#4916)", async () => {
		for (const error of ["invalid_grant", "invalid_client"]) {
			const provider = signedInProvider();
			let requests = 0;
			const outcome = await authorizeMcp(provider, {
				serverUrl: `${origin}/mcp`,
				authorizationCode: "code",
				fetch: async () => {
					requests++;
					return Response.json({ error }, { status: 400 });
				},
			}).catch((failure: Error) => failure);

			assert.ok(outcome instanceof OAuthError);
			assert.equal(outcome.code, error);
			assert.equal(requests, 1);
			assert.equal(provider.tokenSet?.access_token, "a1");
			assert.equal(provider.client?.client_id, "client");
		}
	});

	it("drops only the rejected grant when a refresh fails with invalid_grant (#4916)", async () => {
		const grants: string[] = [];
		const current = signedInProvider();
		const result = await authorizeMcp(current, {
			serverUrl: `${origin}/mcp`,
			fetch: async (_input, init) => {
				const grant = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
				grants.push(grant);
				if (grant === "r1") {
					// Another sign-in saves new tokens while the old grant is being rejected.
					current.tokenSet = { access_token: "a2", refresh_token: "r2", token_type: "Bearer" };
					return Response.json({ error: "invalid_grant" }, { status: 400 });
				}
				return Response.json({ access_token: "a3", refresh_token: "r3", token_type: "Bearer" });
			},
		});

		assert.equal(result, "AUTHORIZED");
		assert.deepEqual(grants, ["r1", "r2"]);
		assert.equal(current.tokenSet?.refresh_token, "r3");
	});

	it.each([
		["invalid_request", 400],
		["invalid_scope", 200],
	])("reports %s from a refresh as it is (#4910)", async (code, status) => {
		const { outcome, provider } = await refreshWith(json(status, { error: code }));

		assert.ok(outcome instanceof OAuthError);
		assert.equal(outcome.name, "OAuthError");
		assert.equal(outcome.code, code);
		assert.equal(outcome.status, status);
		assert.equal(provider.verifier, "pending-verifier");
	});

	it("asks for a sign-in when the tokens were removed while their refresh was rejected (#4916)", async () => {
		const provider = signedInProvider();
		const outcome = await authorizeMcp(provider, {
			serverUrl: `${origin}/mcp`,
			fetch: async () => {
				provider.tokenSet = undefined;
				return Response.json({ error: "invalid_grant" }, { status: 400 });
			},
		});

		assert.equal(outcome, "REDIRECT");
	});

	it.each(["invalid_grant", "invalid_client"])(
		"reports %s from providers that cannot invalidate credentials (#4916)",
		async (code) => {
			const provider = Object.assign(signedInProvider(), { invalidateCredentials: undefined });
			const outcome = await authorizeMcp(provider, {
				serverUrl: `${origin}/mcp`,
				fetch: async () => Response.json({ error: code }, { status: 400 }),
			}).catch((error: Error) => error);

			assert.ok(outcome instanceof OAuthError);
			assert.equal(outcome.code, code);
		},
	);
});

describe("OAuthCallbackServer pages", () => {
	it("renders plain text by default", async () => {
		const callback = await OAuthCallbackServer.listen();
		try {
			const pending = callback.waitForCallback("s1");
			const response = await fetch(`${callback.redirectUrl}?code=abc&state=s1`);
			assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
			assert.equal(await response.text(), "Authorization complete. You may close this window.");
			assert.equal((await pending).code, "abc");
		} finally {
			await callback.close();
		}
	});

	it("closes while the browser keeps an unused connection open (earendil-works/pi#11311)", async () => {
		const callback = await OAuthCallbackServer.listen();
		const url = new URL(callback.redirectUrl);
		const spare = createConnection({ host: url.hostname, port: Number(url.port) });
		try {
			await once(spare, "connect");
			const pending = callback.waitForCallback("s1");
			const response = await fetch(`${callback.redirectUrl}?code=abc&state=s1`);
			assert.equal(await response.text(), "Authorization complete. You may close this window.");
			assert.equal((await pending).code, "abc");
			const closed = callback.close().then(() => "closed");
			const timeout = new Promise((resolve) => setTimeout(() => resolve("timed out"), 2000));
			assert.equal(await Promise.race([closed, timeout]), "closed");
		} finally {
			spare.destroy();
		}
	});

	it("renders pages through renderPage", async () => {
		const pages: OAuthCallbackPage[] = [];
		const callback = await OAuthCallbackServer.listen({
			renderPage: (page) => {
				pages.push(page);
				return page.ok ? "<p>ok</p>" : `<p>${page.message}</p>`;
			},
		});
		try {
			const denied = callback.waitForCallback("s1");
			denied.catch(() => undefined);
			const failure = await fetch(`${callback.redirectUrl}?error=access_denied&error_description=Denied&state=s1`);
			assert.equal(failure.headers.get("content-type"), "text/html; charset=utf-8");
			await assert.rejects(denied, /Denied/);
			assert.deepEqual(pages.at(-1), {
				ok: false,
				message: "Authorization failed. You may close this window.",
				details: "Denied",
			});

			const pending = callback.waitForCallback("s2");
			const success = await fetch(`${callback.redirectUrl}?code=abc&state=s2`);
			assert.equal(await success.text(), "<p>ok</p>");
			assert.equal((await pending).code, "abc");
		} finally {
			await callback.close();
		}
	});
});
