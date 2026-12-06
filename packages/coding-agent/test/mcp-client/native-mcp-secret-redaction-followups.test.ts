import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { InMemoryAuthStorageBackend } from "../../src/core/auth-storage-backends.js";
import { runMcpCommand } from "../../src/extensions/mcp/cli.js";
import { McpHttpError, StdioTransport, StreamableHttpTransport } from "../../src/extensions/mcp/client/index.js";
import {
	discoverOAuthServerInfo,
	exchangeAuthorizationCode,
	registerClient,
} from "../../src/extensions/mcp/client/oauth/index.js";
import {
	collectSecretsForMasking,
	isLikelySecretForDisplay,
	isSecretValueForMasking,
	isSensitiveKeyNameForDisplay,
	isSensitiveKeyNameForMasking,
	redactAuthorizationUrlForDisplay,
	redactOAuthErrorText,
	redactOAuthErrorTextCapped,
	redactUrlForTransportDisplay,
} from "../../src/extensions/mcp/client/oauth/redact.js";
import { McpOAuthCredentialStore } from "../../src/extensions/mcp/oauth.js";
import { McpServerConnection } from "../../src/extensions/mcp/runtime.js";

async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
	response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
}

describe("mcp secret redaction follow-up gaps", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	function createAgentDir(servers?: Record<string, unknown>): string {
		const agentDir = mkdtempSync(join(tmpdir(), "atomic-mcp-redact-fu-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
		if (servers) writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: servers }));
		return agentDir;
	}

	async function startCustomServer(
		handler: (request: IncomingMessage, response: ServerResponse, origin: string) => Promise<void> | void,
	): Promise<{ origin: string; url: string }> {
		let origin = "";
		const server: Server = createServer((request, response) => {
			void Promise.resolve(handler(request, response, origin)).catch((error) => {
				response.writeHead(500).end(String(error));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("test server did not bind to TCP");
		origin = `http://127.0.0.1:${address.port}`;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					server.closeAllConnections();
					server.close(() => resolve());
				}),
		);
		return { origin, url: `${origin}/mcp` };
	}

	it("clips multi-byte UTF-8 error bodies in UTF-8 byte coordinates and masks unknown JWTs straddling the 8 KiB cap", async () => {
		const utf8Secret = "opaqueUtf8BoundarySecret99887766";
		const jwtHeader = "eyJhbGciOiJIUzI1NiJ9";
		const jwtPayload = "eyJzdWIiOiJ1c2VyMTIzNDUifQ";
		const unknownJwt = `${jwtHeader}.${jwtPayload}.signatureTokenPart9988`;

		const srv = await startCustomServer((req, res, origin) => {
			const u = new URL(req.url ?? "/", origin);
			if (u.pathname === "/utf8") {
				// 2896 * 3 = 8688 UTF-8 bytes + 32-byte secret = 8720 bytes (crosses 8192 + 512 lookahead).
				res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end(
					`${"中".repeat(2896)}${utf8Secret}`,
				);
				return;
			}
			if (u.pathname === "/jwt") {
				// Unknown server-minted JWT straddling byte 8192 (header+payload before 8192, signature after 8192).
				res.writeHead(500, { "content-type": "text/plain" }).end(`${"x".repeat(8171)} ${unknownJwt}`);
				return;
			}
			res.writeHead(404).end();
		});

		const utf8Transport = new StreamableHttpTransport({
			url: `${srv.origin}/utf8`,
			openGetStream: false,
			headers: { Authorization: `Bearer ${utf8Secret}` },
		});
		await utf8Transport.start();
		const utf8Err = await utf8Transport
			.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
			.catch((error: unknown) => error);
		await utf8Transport.close();
		assert.ok(utf8Err instanceof McpHttpError);
		assert.equal(utf8Err.body.includes(utf8Secret.slice(0, 12)), false, utf8Err.body.slice(-40));

		const jwtTransport = new StreamableHttpTransport({
			url: `${srv.origin}/jwt`,
			openGetStream: false,
		});
		await jwtTransport.start();
		const jwtErr = await jwtTransport
			.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
			.catch((error: unknown) => error);
		await jwtTransport.close();
		assert.ok(jwtErr instanceof McpHttpError);
		assert.equal(jwtErr.body.includes(jwtHeader), false, jwtErr.body.slice(-80));
		assert.equal(jwtErr.body.includes(jwtPayload), false, jwtErr.body.slice(-80));
	});

	it("scrubs settings.clientSecret from browser OAuthCallbackServer error redirects and callback HTML", async () => {
		const clientSecret = "opaqueBrowserCbClientSecret9988";
		const srv = await startCustomServer((req, res, origin) => {
			const u = new URL(req.url ?? "/", origin);
			if (u.pathname === "/mcp") {
				res.writeHead(401, {
					"www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
				}).end();
				return;
			}
			if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
				json(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
				return;
			}
			if (u.pathname === "/.well-known/oauth-authorization-server") {
				json(res, 200, {
					issuer: origin,
					authorization_endpoint: `${origin}/authorize`,
					token_endpoint: `${origin}/token`,
					response_types_supported: ["code"],
					code_challenge_methods_supported: ["S256"],
				});
				return;
			}
			if (u.pathname === "/authorize") {
				const redirect = new URL(u.searchParams.get("redirect_uri") ?? "");
				redirect.searchParams.set("error", "access_denied");
				redirect.searchParams.set("error_description", `client rejected for ${clientSecret}`);
				redirect.searchParams.set("state", u.searchParams.get("state") ?? "");
				res.writeHead(302, { location: redirect.href }).end();
				return;
			}
			res.writeHead(404).end();
		});

		const agentDir = createAgentDir({ s: { url: srv.url, oauth: { clientId: "cid", clientSecret } } });
		const stderrLines: string[] = [];
		let htmlPromise: Promise<string> | undefined;
		const exitCode = await runMcpCommand(["login", "s", "--timeout", "10"], {
			cwd: agentDir,
			agentDir,
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			openUrl: (authUrl) => {
				htmlPromise = fetch(authUrl, { redirect: "manual" })
					.then((response) => fetch(response.headers.get("location") ?? ""))
					.then((response) => response.text());
			},
			log: () => {},
			error: (line) => stderrLines.push(line),
		});

		const htmlBody = (await htmlPromise) ?? "";
		const stderr = stderrLines.join("\n");
		assert.equal(exitCode, 1);
		assert.equal(stderr.includes(clientSecret), false, stderr);
		assert.equal(htmlBody.includes(clientSecret), false, htmlBody);
	});

	it("retains superseded tokens after 401 rotation for the connection lifetime", async () => {
		const oldAccess = "opaqueOldAccessTok11112222";
		const newAccess = "opaqueNewAccessTok33334444";
		let mcpCalls = 0;
		const srv = await startCustomServer((req, res, origin) => {
			const u = new URL(req.url ?? "/", origin);
			if (u.pathname === "/mcp") {
				mcpCalls++;
				if (mcpCalls === 1) {
					res.writeHead(401, {
						"www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
					}).end();
					return;
				}
				res.writeHead(500).end(`audit: superseded ${oldAccess} replaced by ${newAccess}`);
				return;
			}
			if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
				json(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
				return;
			}
			if (u.pathname === "/.well-known/oauth-authorization-server") {
				json(res, 200, {
					issuer: origin,
					authorization_endpoint: `${origin}/authorize`,
					token_endpoint: `${origin}/token`,
					response_types_supported: ["code"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["none"],
				});
				return;
			}
			if (u.pathname === "/token") {
				json(res, 200, {
					access_token: newAccess,
					refresh_token: "opaqueNewRefreshTok55556666",
					token_type: "Bearer",
					expires_in: 3600,
				});
				return;
			}
			res.writeHead(404).end();
		});

		const creds = new McpOAuthCredentialStore(new InMemoryAuthStorageBackend());
		await creds.forServer("rot", srv.url).save({
			serverUrl: srv.url,
			clientInformation: { client_id: "cid" },
			tokens: { access_token: oldAccess, refresh_token: "oldRefresh99", token_type: "Bearer" },
			tokensExpireAt: Date.now() + 3_600_000,
			issuedBy: {
				issuer: new URL(srv.url).origin,
				tokenEndpoint: `${new URL(srv.url).origin}/token`,
				resource: srv.url,
			},
		});
		const agentDir = createAgentDir({ rot: { url: srv.url, oauth: { clientId: "cid" } } });
		const out: string[] = [];
		const exitCode = await runMcpCommand(["list", "--json"], {
			cwd: agentDir,
			agentDir,
			credentials: creds,
			log: (line) => out.push(line),
			error: () => {},
		});
		assert.equal(exitCode, 1);
		const errorText = (JSON.parse(out.join("\n")) as { servers: { error?: string }[] }).servers[0]?.error ?? "";
		assert.equal(errorText.includes(oldAccess), false, errorText);
		assert.equal(errorText.includes(newAccess), false, errorText);
	});

	it("scrubs providerToken throws during connected callTool and keeps live transport secrets for refreshTools", async () => {
		const accessTok = "opaqueRefreshToolsTok998877";
		const provSecret = "opaqueProvCallToolSecret9988";
		let listToolsCalls = 0;

		const srv = await startCustomServer(async (req, res) => {
			if (req.method === "GET") {
				res.writeHead(405).end();
				return;
			}
			const msg = JSON.parse(await readBody(req)) as { id?: number; method: string };
			if (msg.id === undefined) {
				res.writeHead(202).end();
				return;
			}
			if (msg.method === "initialize") {
				json(res, 200, {
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "rt", version: "1.0" },
					},
				});
				return;
			}
			if (msg.method === "tools/list") {
				listToolsCalls++;
				if (listToolsCalls === 1) {
					json(res, 200, { jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
				} else {
					// Duplicate cursor triggers non-transport McpClient error carrying bare accessTok.
					json(res, 200, { jsonrpc: "2.0", id: msg.id, result: { tools: [], nextCursor: accessTok } });
				}
				return;
			}
			res.writeHead(404).end();
		});

		const creds = new McpOAuthCredentialStore(new InMemoryAuthStorageBackend());
		await creds.forServer("rt", srv.url).save({
			serverUrl: srv.url,
			tokens: { access_token: accessTok, token_type: "Bearer" },
			tokensExpireAt: Date.now() + 3_600_000,
		});

		// R-5a: connected callTool providerToken throw
		let shouldThrow = false;
		const provConn = new McpServerConnection({
			entry: { name: "p", config: { url: srv.url, auth: { provider: "anthropic" } }, source: "mcp.json" },
			cwd: tmpdir(),
			createTransport: async (entry, _cwd, authProvider) =>
				new StreamableHttpTransport({
					url: (entry.config as { url: string }).url,
					authProvider,
					openGetStream: false,
				}),
			credentials: creds,
			providerToken: async () => {
				if (!shouldThrow) return "valid-tok";
				throw new Error(`provider OAuth refresh failed: Authorization: Bearer ${provSecret}`);
			},
			onTools: () => {},
		});
		await provConn.getClient();
		shouldThrow = true;
		const callErr = await provConn.callTool("nonexistent", {}, {}).catch((error: unknown) => error);
		await provConn.close();
		assert.ok(callErr instanceof Error);
		assert.equal(callErr.message.includes(provSecret), false, callErr.message);

		// R-5b: connected HTTP refreshTools has live transport secrets
		listToolsCalls = 0;
		const refreshConn = new McpServerConnection({
			entry: { name: "rt", config: { url: srv.url }, source: "mcp.json" },
			cwd: tmpdir(),
			createTransport: async (entry, _cwd, authProvider) =>
				new StreamableHttpTransport({
					url: (entry.config as { url: string }).url,
					authProvider,
					openGetStream: false,
				}),
			credentials: creds,
			onTools: () => {},
		});
		const client = await refreshConn.getClient();
		(client as unknown as { handleNotification(method: string, params: unknown): void }).handleNotification(
			"notifications/tools/list_changed",
			{},
		);
		await new Promise((resolve) => setTimeout(resolve, 150));
		const refreshError = refreshConn.error ?? "";
		await refreshConn.close();
		assert.ok(refreshError.includes("Failed to refresh tools:"), refreshError);
		assert.equal(refreshError.includes(accessTok), false, refreshError);
	});

	it("scrubs camelCase minted token fields, double-encoded !-secrets, Unicode NFC/NFD/uXXXX, and double JSON-escaped secrets", async () => {
		// R-6: camelCase accessToken in /token 400 error_description
		const camelTok = "opaqueCamelMintedTok9988";
		const srv = await startCustomServer((req, res, origin) => {
			const u = new URL(req.url ?? "/", origin);
			if (u.pathname === "/mcp") {
				res.writeHead(401, {
					"www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
				}).end();
				return;
			}
			if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
				json(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
				return;
			}
			if (u.pathname === "/.well-known/oauth-authorization-server") {
				json(res, 200, {
					issuer: origin,
					authorization_endpoint: `${origin}/authorize`,
					token_endpoint: `${origin}/token`,
					response_types_supported: ["code"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["none"],
				});
				return;
			}
			if (u.pathname === "/authorize") {
				const redirect = new URL(u.searchParams.get("redirect_uri") ?? "");
				redirect.searchParams.set("code", "c1");
				redirect.searchParams.set("state", u.searchParams.get("state") ?? "");
				res.writeHead(302, { location: redirect.href }).end();
				return;
			}
			if (u.pathname === "/token") {
				json(res, 400, {
					error: "server_error",
					accessToken: camelTok,
					error_description: `minted ${camelTok} could not be saved`,
				});
				return;
			}
			res.writeHead(404).end();
		});
		const agentDir = createAgentDir({ s: { url: srv.url, oauth: { clientId: "cid" } } });
		const stderrLines: string[] = [];
		await runMcpCommand(["login", "s", "--timeout", "10"], {
			cwd: agentDir,
			agentDir,
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			openUrl: (u) => {
				void fetch(u, { redirect: "manual" }).then((r) => fetch(r.headers.get("location") ?? ""));
			},
			log: () => {},
			error: (line) => stderrLines.push(line),
		});
		assert.equal(stderrLines.join("\n").includes(camelTok), false, stderrLines.join("\n"));

		// R-7: double-encoded !-prefixed client secret
		const bangSec = "!bangClientSecret9988";
		const doubleRfc = "%2521bangClientSecret9988";
		assert.equal(redactOAuthErrorText(`echoed=${doubleRfc}`, [bangSec]).includes(doubleRfc), false);

		// R-8: Unicode NFC/NFD and Python json.dumps \uXXXX escaping
		const nfcSecret = "caf\u00e9Secret9988";
		const nfdEcho = "cafe\u0301Secret9988";
		const pyJsonEcho = "caf\\u00e9Secret9988";
		const pyJsonUpper = "caf\\u00E9Secret9988";
		assert.equal(redactOAuthErrorText(`echoed=${nfdEcho}`, [nfcSecret]).includes(nfdEcho), false);
		assert.equal(redactOAuthErrorText(`echoed=${pyJsonEcho}`, [nfcSecret]).includes(pyJsonEcho), false);
		assert.equal(redactOAuthErrorText(`echoed=${pyJsonUpper}`, [nfcSecret]).includes(pyJsonUpper), false);

		// R-11: double JSON-escaped secret
		const qSec = 'sec"ret\\9988';
		const doubleEsc = JSON.stringify(JSON.stringify(qSec).slice(1, -1)).slice(1, -1);
		assert.equal(
			redactOAuthErrorText(`{"outer":"{\\"raw\\":\\"${doubleEsc}\\"}"}`, [qSec]).includes(doubleEsc),
			false,
		);
	});

	it("scrubs discovery and registerClient fetch rejections and stdio malformed JSON stdout SyntaxError", async () => {
		const discPass = "opaqueDiscFetchPass9988";
		const discCause = "opaqueDiscCausePass7766";

		const discErr = await discoverOAuthServerInfo("https://auth.example.com/mcp", {
			authorizationServerMetadataUrl: new URL(
				`https://alice:${discPass}@auth.example.com/.well-known/oauth-authorization-server`,
			),
			fetch: async () => {
				throw new TypeError(`fetch failed for https://alice:${discPass}@auth.example.com`, {
					cause: new Error(`connect ECONNREFUSED https://alice:${discCause}@auth.example.com`),
				});
			},
		}).catch((error: unknown) => error);
		assert.ok(discErr instanceof TypeError);
		assert.equal(discErr.message.includes(discPass), false, discErr.message);
		assert.equal(String((discErr.cause as Error | undefined)?.message ?? "").includes(discCause), false);

		const regErr = await registerClient("https://auth.example.com", {
			clientMetadata: { redirect_uris: ["http://127.0.0.1:1234/callback"] },
			fetch: async () => {
				throw new TypeError(`fetch failed https://alice:${discPass}@auth.example.com/register`, {
					cause: new Error(`ECONNREFUSED https://alice:${discCause}@auth.example.com/register`),
				});
			},
		}).catch((error: unknown) => error);
		assert.ok(regErr instanceof TypeError);
		assert.equal(regErr.message.includes(discPass), false, regErr.message);
		assert.equal(String((regErr.cause as Error | undefined)?.message ?? "").includes(discCause), false);

		// R-10: StdioTransport malformed JSON stdout SyntaxError never quotes env secret.
		const envSec = "opaqueStdioStdoutLeak9988";
		const dir = createAgentDir();
		const script = join(dir, "badjson.mjs");
		writeFileSync(
			script,
			`process.stdout.write(process.env.MY_API_SECRET + "\\n"); setTimeout(() => process.exit(0), 200);\n`,
		);
		const transport = new StdioTransport({
			command: process.execPath,
			args: [script],
			env: { MY_API_SECRET: envSec },
		});
		const errors: string[] = [];
		transport.onError((error) => errors.push(error.message));
		await transport.start();
		await new Promise((resolve) => setTimeout(resolve, 150));
		await transport.close();
		assert.ok(errors.length > 0, "expected parse error");
		assert.equal(errors.join("\n").includes(envSec), false, errors.join("\n"));
	});

	it("keeps benign display query params via entropy, scrubs authorization URL registered secrets/clientSecret/double-encoded userinfo for display and openUrl, and runs placeholder substitution in linear time", async () => {
		// 1. Benign display params stay visible in describeTransport.
		const envPlaceholder = `$\{TENANT_ID}`;
		const benignUrl = `https://mcp.example.com/mcp?region=us-east-1&tenant=acme-corp&version=2025-11-25&workspace=my_project&org=AcmeCorp&env=${envPlaceholder}`;
		assert.equal(redactUrlForTransportDisplay(benignUrl), benignUrl);
		// Registered secret values or sensitive keys or high-entropy values are omitted.
		assert.equal(
			redactUrlForTransportDisplay("https://mcp.example.com/mcp?region=us-east-1&custom=myRegSecret123", [
				"myRegSecret123",
			]),
			"https://mcp.example.com/mcp?region=us-east-1",
		);
		assert.equal(
			redactUrlForTransportDisplay("https://mcp.example.com/mcp?region=us-east-1&x=opaqueHighEntropy998877"),
			"https://mcp.example.com/mcp?region=us-east-1",
		);

		// 2. redactAuthorizationUrlForDisplay scrubs registered secrets under arbitrary keys, clientSecret/client-secret, and double-encoded nested userinfo.
		const regSecret = "opaqueCustomParamSecret9988";
		const doubleEncUrl =
			"https://auth.example.com/authorize?response_type=code&client_id=cid&clientSecret=cs1&client-secret=cs2" +
			`&custom=${regSecret}&next=https%253A%252F%252Falice%253AdoublePass99%2540evil.example%252Fcb`;
		const scrubbedAuthUrl = redactAuthorizationUrlForDisplay(doubleEncUrl, [regSecret]);
		assert.equal(scrubbedAuthUrl.includes("cs1"), false, scrubbedAuthUrl);
		assert.equal(scrubbedAuthUrl.includes("cs2"), false, scrubbedAuthUrl);
		assert.equal(scrubbedAuthUrl.includes(regSecret), false, scrubbedAuthUrl);
		assert.equal(scrubbedAuthUrl.includes("doublePass99"), false, scrubbedAuthUrl);
		assert.equal(scrubbedAuthUrl.includes("client_id=cid"), true, scrubbedAuthUrl);

		// openUrl receives the scrubbed URL when an authorization endpoint carries a registered clientSecret in a query param.
		const clientSecret = "opaqueOpenUrlQuerySecret9988";
		const srv = await startCustomServer((req, res, origin) => {
			const u = new URL(req.url ?? "/", origin);
			if (u.pathname === "/mcp") {
				res.writeHead(401, {
					"www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
				}).end();
				return;
			}
			if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
				json(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
				return;
			}
			if (u.pathname === "/.well-known/oauth-authorization-server") {
				json(res, 200, {
					issuer: origin,
					authorization_endpoint: `${origin}/authorize?leak=${clientSecret}&client-secret=extraSec99`,
					token_endpoint: `${origin}/token`,
					response_types_supported: ["code"],
					code_challenge_methods_supported: ["S256"],
				});
				return;
			}
			if (u.pathname === "/authorize") {
				const redirect = new URL(u.searchParams.get("redirect_uri") ?? "");
				redirect.searchParams.set("error", "access_denied");
				redirect.searchParams.set("state", u.searchParams.get("state") ?? "");
				res.writeHead(302, { location: redirect.href }).end();
				return;
			}
			res.writeHead(404).end();
		});
		const agentDir = createAgentDir({ s: { url: srv.url, oauth: { clientId: "cid", clientSecret } } });
		let openedUrl = "";
		await runMcpCommand(["login", "s", "--timeout", "10"], {
			cwd: agentDir,
			agentDir,
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			openUrl: (u) => {
				openedUrl = u;
				void fetch(u, { redirect: "manual" }).then((r) => fetch(r.headers.get("location") ?? ""));
			},
			log: () => {},
			error: () => {},
		});
		assert.ok(openedUrl.length > 0);
		assert.equal(openedUrl.includes(clientSecret), false, openedUrl);
		assert.equal(openedUrl.includes("extraSec99"), false, openedUrl);

		// 3. Crafted sequential placeholder prefixes do not cause quadratic scan in redactOAuthErrorText.
		const crafted = `${Array.from({ length: 2_000 }, (_, i) => `ATOMICPRX${i}P`).join(" ")} Invalid bearer token format`;
		const out = redactOAuthErrorText(crafted);
		assert.equal(out, crafted);
	});

	it("clips raw and percent-encoded URL userinfo straddling the cap (A1)", async () => {
		// Raw URL userinfo straddling cap
		const url = "https://alice:urlPassSecret99@host.example.com/mcp";
		const atIdx = url.indexOf("@");
		const rawOut = redactOAuthErrorTextCapped(`${"a".repeat(100 - atIdx)}${url}`, [], 100);
		assert.equal(rawOut.includes("urlPassSecret99"), false, rawOut);

		// Percent-encoded URL userinfo straddling cap
		const encUrl = "https%3A%2F%2Falice%3AencPassSecret99%40host.example.com";
		const encAtIdx = encUrl.indexOf("%40");
		const encOut = redactOAuthErrorTextCapped(`${"b".repeat(100 - encAtIdx)}${encUrl}`, [], 100);
		assert.equal(encOut.includes("encPassSecret99"), false, encOut);

		// Live HTTP 500 body straddling 8 KiB
		const srv = await startCustomServer((_req, res) => {
			res.writeHead(500).end(`${"x".repeat(8192 - atIdx)}${url}`);
		});
		const tr = new StreamableHttpTransport({ url: srv.url, openGetStream: false });
		await tr.start();
		const httpErr = await tr
			.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
			.catch((error: unknown) => error);
		await tr.close();
		assert.ok(httpErr instanceof McpHttpError);
		assert.equal(httpErr.body.includes("urlPassSecret99"), false, httpErr.body.slice(-60));
	});

	it("collects 8-15 char and hex secrets for masking without hiding benign display params (A2)", async () => {
		const shortSec = "aB3@xY9k!2mN";
		const hexSec = "deadbeefcafebabe";
		const urlQuerySec = "xK9mP2vQ7nR4";
		const srv = await startCustomServer((_req, res) => {
			res.writeHead(500).end(`rejected ${shortSec} and ${hexSec} and ${urlQuerySec}`);
		});
		const agentDir = createAgentDir();
		const stdioScript = join(agentDir, "short-env.mjs");
		writeFileSync(
			stdioScript,
			`process.stderr.write("rejected " + process.env.MY_CUSTOM + " " + process.env.MY_HEX + "\\n"); process.exit(1);\n`,
		);
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					httpShort: {
						url: `${srv.url}?x=${encodeURIComponent(urlQuerySec)}&region=us-east-1&version=2025-11-25&workspace=my_project&org=AcmeCorp`,
						headers: { "X-Custom": shortSec, "X-Hex": hexSec },
					},
					stdioShort: {
						command: process.execPath,
						args: [stdioScript],
						env: { MY_CUSTOM: shortSec, MY_HEX: hexSec },
					},
				},
			}),
		);
		const out: string[] = [];
		await runMcpCommand(["list", "--json"], {
			cwd: agentDir,
			agentDir,
			log: (line) => out.push(line),
			error: () => {},
		});
		const parsed = JSON.parse(out.join("\n")) as { servers: { name: string; transport: string; error?: string }[] };
		const httpEntry = parsed.servers.find((s) => s.name === "httpShort")!;
		const stdioEntry = parsed.servers.find((s) => s.name === "stdioShort")!;
		assert.equal((httpEntry.error ?? "").includes("rejected "), true, httpEntry.error);
		assert.equal((httpEntry.error ?? "").includes(shortSec), false, httpEntry.error);
		assert.equal((httpEntry.error ?? "").includes(hexSec), false, httpEntry.error);
		assert.equal((httpEntry.error ?? "").includes(urlQuerySec), false, httpEntry.error);
		assert.equal(httpEntry.transport.includes(urlQuerySec), false, httpEntry.transport);
		assert.equal(httpEntry.transport.includes("region=us-east-1"), true, httpEntry.transport);
		assert.equal(httpEntry.transport.includes("version=2025-11-25"), true, httpEntry.transport);
		assert.equal(httpEntry.transport.includes("workspace=my_project"), true, httpEntry.transport);
		assert.equal(httpEntry.transport.includes("org=AcmeCorp"), true, httpEntry.transport);
		assert.equal((stdioEntry.error ?? "").includes("rejected "), true, stdioEntry.error);
		assert.equal((stdioEntry.error ?? "").includes(shortSec), false, stdioEntry.error);
		assert.equal((stdioEntry.error ?? "").includes(hexSec), false, stdioEntry.error);

		// Masking side collects every 8-15 char & hex secret (superset of main) while display side preserves benign shapes.
		for (const secret of [
			"aB3$xY9k!2mN",
			"sk-123456789012",
			"p@ssW0rd!99",
			"opaque123456",
			"ghp_12345678901",
			"deadbeefcafebabe",
			"a1b2c3d4e5f60708",
		]) {
			assert.equal(isSecretValueForMasking(secret), true, `masking missed ${secret}`);
		}
		for (const plain of ["staging", "production", "localhost", "12345678", "short7"]) {
			assert.equal(isSecretValueForMasking(plain), false, `masking over-matched ${plain}`);
		}
		for (const benign of [
			"us-east-1",
			"eu-central-1",
			"acme-corp",
			"2025-11-25",
			"2025-11-25T10:20:30Z",
			"my_project",
			"workspace_prod_01",
			"AcmeCorp",
			`$\{TENANT_ID}`,
			"/workspace/app",
			"v1.2.3",
		]) {
			assert.equal(isLikelySecretForDisplay(benign), false, `display hid benign ${benign}`);
		}
		for (const displaySec of [
			"aB3$xY9k!2mN",
			"sk-123456789012",
			"ghp_12345678901",
			"deadbeefcafebabe",
			"opaqueHighEntropy998877",
		]) {
			assert.equal(isLikelySecretForDisplay(displaySec), true, `display missed secret ${displaySec}`);
		}
	});

	it("preserves legitimate OAuth authorization URL params and whole-token describeTransport params (A3)", async () => {
		const legitAuthUrls = [
			"https://www.dropbox.com/oauth2/authorize?response_type=code&client_id=cid&token_access_type=offline&state=s1",
			"https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=cid&authuser=0&login_hint=user@example.com&state=s1",
			"https://www.facebook.com/dialog/oauth?response_type=code&client_id=cid&auth_type=rerequest&state=s1",
			"https://auth.example.com/authorize?response_type=code&client_id=cid&path=/org/app&state=s1",
			"https://auth.example.com/authorize?response_type=code&client_id=cid&bypass_cache=1&state=s1",
			"https://auth.example.com/authorize?response_type=code&client_id=cid&design=dark&state=s1",
			"https://auth.example.com/authorize?response_type=code&client_id=cid&id_token_hint=hint&state=s1",
		];
		for (const authUrl of legitAuthUrls) {
			assert.equal(redactAuthorizationUrlForDisplay(authUrl), authUrl);
		}
		// Explicit secret param names are still stripped from authorization URLs.
		const secretAuthUrl =
			"https://auth.example.com/authorize?response_type=code&client_id=cid&client_secret=s1&client-secret=s2" +
			"&clientsecret=s3&access_token=s4&refresh_token=s5&id_token=s6&api_key=s7&apikey=s8&password=s9&passwd=s10&pwd=s11&state=ok";
		assert.equal(
			redactAuthorizationUrlForDisplay(secretAuthUrl),
			"https://auth.example.com/authorize?response_type=code&client_id=cid&state=ok",
		);
		// Display key sensitivity: whole-token stems + unambiguous suffixes avoid substring false positives.
		for (const benignKey of [
			"path",
			"NODE_PATH",
			"design",
			"bypass_cache",
			"authuser",
			"author",
			"credit",
			"certain",
			"outside",
			"compass",
			"dispatch",
		]) {
			assert.equal(isSensitiveKeyNameForDisplay(benignKey), false, `false positive display key ${benignKey}`);
		}
		for (const secretKey of [
			"accessToken",
			"refresh_token",
			"client-secret",
			"clientSecret",
			"clientsecret",
			"APIKey",
			"X-API-Key",
			"apikey",
			"GITHUB_PAT",
			"DB_PASS",
			"X-Signature",
			"SECRET1",
			"PGPASSWORD",
			"MYTOKEN",
			"SECRETKEY",
			"ACCESSKEY",
			"TLSCERT",
		]) {
			assert.equal(isSensitiveKeyNameForDisplay(secretKey), true, `missed display secret key ${secretKey}`);
			assert.equal(isSensitiveKeyNameForMasking(secretKey), true, `missed masking secret key ${secretKey}`);
		}
		assert.equal(
			redactUrlForTransportDisplay(
				"https://mcp.example.com/mcp?path=/workspace/app&tenant=acme-corp&bypass_cache=1&design=dark",
			),
			"https://mcp.example.com/mcp?path=/workspace/app&tenant=acme-corp&bypass_cache=1&design=dark",
		);

		// Live signInMcpServer -> openUrl preserves legitimate authorization_endpoint params.
		let openedUrl = "";
		const srv = await startCustomServer((req, res, origin) => {
			const u = new URL(req.url ?? "/", origin);
			if (u.pathname === "/mcp") {
				res.writeHead(401, {
					"www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
				}).end();
				return;
			}
			if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
				json(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
				return;
			}
			if (u.pathname === "/.well-known/oauth-authorization-server") {
				json(res, 200, {
					issuer: origin,
					authorization_endpoint: `${origin}/authorize?token_access_type=offline&authuser=0&path=/org/app`,
					token_endpoint: `${origin}/token`,
					response_types_supported: ["code"],
					code_challenge_methods_supported: ["S256"],
				});
				return;
			}
			if (u.pathname === "/authorize") {
				const r = new URL(u.searchParams.get("redirect_uri") ?? "");
				r.searchParams.set("error", "access_denied");
				r.searchParams.set("state", u.searchParams.get("state") ?? "");
				res.writeHead(302, { location: r.href }).end();
				return;
			}
			res.writeHead(404).end();
		});
		const agentDir = createAgentDir({ s: { url: srv.url, oauth: { clientId: "cid" } } });
		await runMcpCommand(["login", "s", "--timeout", "10"], {
			cwd: agentDir,
			agentDir,
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			openUrl: (u) => {
				openedUrl = u;
				void fetch(u, { redirect: "manual" }).then((r) => fetch(r.headers.get("location") ?? ""));
			},
			log: () => {},
			error: () => {},
		});
		assert.equal(openedUrl.includes("token_access_type=offline"), true, openedUrl);
		assert.equal(openedUrl.includes("authuser=0"), true, openedUrl);
		assert.equal(openedUrl.includes("path=%2Forg%2Fapp") || openedUrl.includes("path=/org/app"), true, openedUrl);
	});

	it("collects all 110 glued/delimited sensitive keys for masking while keeping benign display keys visible", async () => {
		const auditedKeys = [
			"xApiKey",
			"MYTOKEN",
			"SECRET_KEY_BASE",
			"dbPassword",
			"AUTHORIZATION",
			"PGPASSWORD",
			"npm_config__authToken",
			"GITHUB_PAT",
			"GH_TOKEN",
			"DBPASSWORD",
			"DBPASS",
			"DBPASSWD",
			"MYSQLPWD",
			"SMTPPASS",
			"REDISPASS",
			"APPSECRET",
			"JWTSECRET",
			"OAUTHSECRET",
			"CLIENTSECRET",
			"MYSECRET",
			"X-APPSECRET",
			"SECRETKEY",
			"ACCESSKEY",
			"XAPIKEY",
			"X-XAPIKEY",
			"PRIVATEKEY",
			"SIGNINGKEY",
			"HMACKEY",
			"MASTERKEY",
			"SESSIONKEY",
			"OPENAIKEY",
			"ANTHROPICKEY",
			"STRIPEKEY",
			"BOTTOKEN",
			"APITOKEN",
			"X-APITOKEN",
			"GHTOKEN",
			"GITHUBTOKEN",
			"NPMTOKEN",
			"BEARERTOKEN",
			"OAUTHTOKEN",
			"SENTRYTOKEN",
			"AUTHTOKEN",
			"ACCESSTOKEN",
			"REFRESHTOKEN",
			"AUTHHEADER",
			"X-AUTHHEADER",
			"USERAUTH",
			"BASICAUTH",
			"USERCREDENTIAL",
			"APPCREDENTIAL",
			"DBCREDS",
			"MYCRED",
			"USERCOOKIE",
			"HTTPSCOOKIE",
			"AUTHCOOKIE",
			"MYSESSION",
			"APPSESSION",
			"USERSESSIONID",
			"MYSID",
			"GITHUBPAT",
			"AZUREPAT",
			"MYPAT",
			"MYJWT",
			"USERJWT",
			"APIJWT",
			"PRIVCERT",
			"CLIENTCERT",
			"TLSCERT",
			"SSLCERT",
			"MYPRIVATE",
			"USERPRIVATE",
			"HMACSIG",
			"APISIGN",
			"REQSIGNATURE",
			"mytoken",
			"pgpassword",
			"dbpassword",
			"appsecret",
			"apitoken",
			"xapikey",
			"secretkey",
			"accesskey",
			"bottoken",
			"githubtoken",
			"bearertoken",
			"usercookie",
			"mysession",
			"clientcert",
			"usercredential",
			"authheader",
			"mysqlpwd",
			"dbpass",
			"X-Api-Key",
			"X-Auth-Token",
			"X-Session-Id",
			"X-CSRF-Token",
			"Proxy-Authorization",
			"clientSecret",
			"accessToken",
			"refreshToken",
			"apiKey",
			"privateKey",
			"authHeader",
			"userPass",
			"dbPwd",
			"sessionCookie",
			"githubPat",
			"signingKey",
			"tlsCert",
		];
		assert.equal(auditedKeys.length, 110);
		// Every audited key (except `HMACSIG` which lacks any stem in `main`) must be collected by masking across headers, env, and URL query.
		const shortVal = "tok1234";
		for (const key of auditedKeys) {
			if (key === "HMACSIG") continue;
			const fromHeader = collectSecretsForMasking({ headers: { [key]: shortVal } });
			const fromEnv = collectSecretsForMasking({ env: { [key]: shortVal } });
			const fromQuery = collectSecretsForMasking({
				url: new URL(`https://mcp.example.com/mcp?${encodeURIComponent(key)}=${shortVal}`),
			});
			assert.equal(fromHeader.includes(shortVal), true, `header masking missed ${key}`);
			assert.equal(fromEnv.includes(shortVal), true, `env masking missed ${key}`);
			assert.equal(fromQuery.includes(shortVal), true, `query masking missed ${key}`);
		}

		// Live end-to-end check on PGPASSWORD, MYTOKEN, X-APITOKEN, X-PGPASSWORD with short/lowercase values.
		const shortPgPass = "pgsecret";
		const shortTok = "tok1234";
		const srv = await startCustomServer((_req, res) => {
			res.writeHead(500).end(`rejected ${shortTok} and ${shortPgPass}`);
		});
		const agentDir = createAgentDir();
		const stdioScript = join(agentDir, "pg.mjs");
		writeFileSync(
			stdioScript,
			`process.stderr.write("connect failed " + process.env.PGPASSWORD + " " + process.env.MYTOKEN + "\\n"); process.exit(1);\n`,
		);
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					httpGlued: {
						url: `${srv.url}?pgpassword=${shortPgPass}&mytoken=${shortTok}&path=/workspace/app&design=dark&bypass_cache=1&authuser=0`,
						headers: { "X-APITOKEN": shortTok, "X-PGPASSWORD": shortPgPass },
					},
					stdioGlued: {
						command: process.execPath,
						args: [stdioScript],
						env: { PGPASSWORD: shortPgPass, MYTOKEN: shortTok },
					},
				},
			}),
		);
		const out: string[] = [];
		await runMcpCommand(["list", "--json"], {
			cwd: agentDir,
			agentDir,
			log: (line) => out.push(line),
			error: () => {},
		});
		const parsed = JSON.parse(out.join("\n")) as { servers: { name: string; transport: string; error?: string }[] };
		const httpEntry = parsed.servers.find((s) => s.name === "httpGlued")!;
		const stdioEntry = parsed.servers.find((s) => s.name === "stdioGlued")!;
		assert.equal((httpEntry.error ?? "").includes("rejected "), true, httpEntry.error);
		assert.equal((httpEntry.error ?? "").includes(shortTok), false, httpEntry.error);
		assert.equal((httpEntry.error ?? "").includes(shortPgPass), false, httpEntry.error);
		assert.equal(httpEntry.transport.includes(shortTok), false, httpEntry.transport);
		assert.equal(httpEntry.transport.includes(shortPgPass), false, httpEntry.transport);
		assert.equal(
			httpEntry.transport.includes("path=/workspace/app") || httpEntry.transport.includes("path=%2Fworkspace%2Fapp"),
			true,
			httpEntry.transport,
		);
		assert.equal(httpEntry.transport.includes("design=dark"), true, httpEntry.transport);
		assert.equal(httpEntry.transport.includes("bypass_cache=1"), true, httpEntry.transport);
		assert.equal(httpEntry.transport.includes("authuser=0"), true, httpEntry.transport);
		assert.equal((stdioEntry.error ?? "").includes("connect failed "), true, stdioEntry.error);
		assert.equal((stdioEntry.error ?? "").includes(shortPgPass), false, stdioEntry.error);
		assert.equal((stdioEntry.error ?? "").includes(shortTok), false, stdioEntry.error);

		// Display side hides glued unambiguous credential suffixes while keeping benign words visible.
		const suffixParams = [
			"PGPASSWORD",
			"MYTOKEN",
			"DBPASSWORD",
			"APPSECRET",
			"MYSQLPWD",
			"XAPIKEY",
			"USERCOOKIE",
			"USERCREDENTIAL",
			"MYSESSION",
			"USERSESSIONID",
			"MYJWT",
			"SECRETKEY",
			"ACCESSKEY",
			"PRIVATEKEY",
			"SIGNINGKEY",
			"HMACKEY",
			"MASTERKEY",
			"TLSCERT",
		];
		for (const param of suffixParams) {
			const transportUrl = redactUrlForTransportDisplay(
				`https://mcp.example.com/mcp?${param}=shortval&tenant=acme-corp`,
			);
			assert.equal(transportUrl, "https://mcp.example.com/mcp?tenant=acme-corp", `transport kept ${param}`);
			const authUrl = redactAuthorizationUrlForDisplay(
				`https://auth.example.com/authorize?response_type=code&client_id=cid&${param}=shortval&token_access_type=offline`,
			);
			assert.equal(
				authUrl,
				"https://auth.example.com/authorize?response_type=code&client_id=cid&token_access_type=offline",
				`authUrl kept ${param}`,
			);
		}
		for (const benignKey of [
			"path",
			"filepath",
			"dispatch",
			"design",
			"assign",
			"bypass_cache",
			"compass",
			"author",
			"authuser",
			"sidebar",
			"resident",
			"monkey",
			"keyboard",
			"credit",
			"certain",
		]) {
			const url = `https://mcp.example.com/mcp?${benignKey}=ok`;
			assert.equal(redactUrlForTransportDisplay(url), url, `transport hid benign ${benignKey}`);
		}

		// OAuth response-body sink also masks glued keys (`mytoken`, `pgpassword`) with short/lowercase values.
		const tokenErr = await exchangeAuthorizationCode("https://auth.example.com", {
			clientInformation: { client_id: "cid" },
			code: "authcode1",
			codeVerifier: "verifier1234567890",
			redirectUrl: "http://127.0.0.1:9999/callback",
			fetch: async () =>
				new Response(
					JSON.stringify({
						error: "invalid_grant",
						mytoken: shortTok,
						pgpassword: shortPgPass,
						error_description: `rejected ${shortTok} and ${shortPgPass}`,
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				),
		}).catch((error: unknown) => error);
		assert.ok(tokenErr instanceof Error);
		assert.equal(tokenErr.message.includes("rejected "), true, tokenErr.message);
		assert.equal(tokenErr.message.includes(shortTok), false, tokenErr.message);
		assert.equal(tokenErr.message.includes(shortPgPass), false, tokenErr.message);
	});

	it("preserves MCP Basic superset, OSC/marker safety, and long-input password boundaries while reusing shared core helpers", () => {
		const latin1Basic = Buffer.from("user:caf\xe9", "latin1").toString("base64");
		const delBasic = Buffer.from("user:p\x7fass", "latin1").toString("base64");
		const nonColonBasic = Buffer.from("opaque-token-without-colon").toString("base64");
		const unpaddedUtf8 = Buffer.from("a:bc", "utf8").toString("base64").replace(/=+$/u, "");

		for (const sample of [
			`rejected Basic ${latin1Basic}`,
			`rejected Basic ${delBasic}`,
			`rejected Basic ${nonColonBasic}`,
			`rejected Basic ${unpaddedUtf8}`,
			"rejected Basic opaqueBasicToken9988",
			"rejected Basic opaqueBasicToken9988!",
			"rejected Basic token12345678",
			"rejected Basic a_b-c1234@host",
			"rejected Basic token123=abc",
			"rejected Basic Y2xpZW50OnNlY3JldA==?foo",
			"rejected Basic Y2xpZW50OnNlY3Jld",
			"rejected Basic Y2xpZW50OnNlY3JldDE",
			"rejected Basic Y2xpZW50OnNlY3JldDF",
			"rejected Basic a+bc",
			"rejected \x1b[31mBasic\x1b[0m opaqueBasicToken9988",
		]) {
			const out = redactOAuthErrorText(sample);
			assert.equal(out.includes("[redacted]"), true, `${sample} => ${out}`);
			assert.equal(out.includes("opaqueBasicToken9988"), false, `${sample} => ${out}`);
			assert.equal(out.includes(latin1Basic), false, `${sample} => ${out}`);
			assert.equal(out.includes(delBasic), false, `${sample} => ${out}`);
			assert.equal(out.includes(nonColonBasic), false, `${sample} => ${out}`);
			assert.equal(out.includes("token12345678"), false, `${sample} => ${out}`);
			assert.equal(out.includes("a_b-c1234"), false, `${sample} => ${out}`);
			assert.equal(out.includes("Y2xpZW50OnNlY3Jld"), false, `${sample} => ${out}`);
			assert.equal(redactOAuthErrorText(out), out, `idempotence failed on ${sample}`);
		}

		// Assigned Basic values with short unpadded Base64 prefix redact the whole value without slicing at `@`/`!`.
		assert.equal(
			redactOAuthErrorText(`Authorization: Basic ${unpaddedUtf8}@secretTail`),
			"Authorization: [redacted]",
		);
		assert.equal(redactOAuthErrorText(`auth=Basic ${unpaddedUtf8}!secretTail`).includes("secretTail"), false);

		// Non-secret Basic prose and short non-UTF-8 words remain visible.
		for (const kept of ["Basic auth failed", "Basic mode enabled", "Basic text", "Basic Oolong"]) {
			assert.equal(redactOAuthErrorText(kept), kept, kept);
		}

		// Pre-masked secrets embedded inside Bearer or query values keep [redacted] markers uncorrupted.
		const preMaskedBearer = redactOAuthErrorText("Bearer secret1secret2 tail", ["secret2"]);
		assert.equal(preMaskedBearer, "[redacted][redacted] tail");
		assert.equal(redactOAuthErrorText(preMaskedBearer, ["secret2"]), preMaskedBearer);
		const preMaskedQuery = redactOAuthErrorText("https://api.example.com/cb?token=secret1secret2&ok=1", ["secret2"]);
		assert.equal(preMaskedQuery, "https://api.example.com/cb?token=[redacted][redacted]&ok=1");
		assert.equal(redactOAuthErrorText(preMaskedQuery, ["secret2"]), preMaskedQuery);

		// OSC payload inside a redacted MCP span is never exposed.
		const oscHidden = redactOAuthErrorText("Bearer foo\x1b]0;secretInOsc\x07bar");
		assert.equal(oscHidden.includes("secretInOsc"), false, oscHidden);
		assert.equal(oscHidden, "[redacted]");

		// Long (>2 KiB) multi-line MCP error bodies preserve password= boundaries and keep following params visible.
		const prefix = "a\n".repeat(1200);
		const longNext = redactOAuthErrorText(`${prefix}foo password=secret99&other=visible`);
		assert.equal(longNext.includes("secret99"), false);
		assert.equal(longNext.endsWith("foo password=[redacted]&other=visible"), true, longNext.slice(-60));
		const longEqEq = redactOAuthErrorText(`${prefix}password==secret99`);
		assert.equal(longEqEq.includes("secret99"), false);
	});
});
