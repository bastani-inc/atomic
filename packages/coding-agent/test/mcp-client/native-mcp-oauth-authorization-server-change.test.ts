import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { FileAuthStorageBackend } from "../../src/core/auth-storage.ts";
import { runMcpCommand } from "../../src/extensions/mcp/cli.ts";
import { McpClient, StreamableHttpTransport } from "../../src/extensions/mcp/client/index.js";
import {
	OAuthAuthorizationServerChangedError,
	OAuthCredentialsDiscardedError,
	OAuthRedirectRefusedError,
	UNRECORDED_ISSUER_REASON,
} from "../../src/extensions/mcp/client/oauth/index.js";
import {
	createMcpAuthProvider,
	McpOAuthCredentialStore,
	type McpOAuthServerStore,
	signInMcpServer,
} from "../../src/extensions/mcp/oauth.ts";
import { closeServers, listen, readBody } from "./helpers.js";
import { startOAuthMcpServer } from "./native-oauth-server.js";

/**
 * A second authorization server on another origin. It names `resource` as its protected resource, registers
 * any client, and issues `access-b-N` / `refresh-b-N`. Every request it receives is recorded.
 */
async function startSecondAuthorizationServer(resource: string) {
	const requests: { method: string; path: string; body: string }[] = [];
	let issued = 0;
	const refreshTokens = new Set<string>();
	const issue = () => {
		issued++;
		refreshTokens.add(`refresh-b-${issued}`);
		return {
			access_token: `access-b-${issued}`,
			refresh_token: `refresh-b-${issued}`,
			token_type: "Bearer",
			expires_in: 3600,
		};
	};
	const origin = await listen(async (request, response, serverOrigin) => {
		const url = new URL(request.url ?? "/", serverOrigin);
		const body = await readBody(request);
		requests.push({ method: request.method ?? "GET", path: url.pathname, body });
		const json = (status: number, value: unknown) =>
			response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
		switch (url.pathname) {
			case "/resource-metadata":
				return json(200, { resource, authorization_servers: [serverOrigin] });
			case "/.well-known/oauth-authorization-server":
				return json(200, {
					issuer: serverOrigin,
					authorization_endpoint: `${serverOrigin}/authorize`,
					token_endpoint: `${serverOrigin}/token`,
					registration_endpoint: `${serverOrigin}/register`,
					response_types_supported: ["code"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["none"],
				});
			case "/register":
				return json(201, { ...(JSON.parse(body) as object), client_id: "client-of-b" });
			case "/authorize": {
				const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
				redirect.searchParams.set("code", "code-of-b");
				redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
				response.writeHead(302, { location: redirect.href }).end();
				return;
			}
			case "/token": {
				const params = new URLSearchParams(body);
				if (params.get("grant_type") === "authorization_code" && params.get("code") === "code-of-b")
					return json(200, issue());
				if (params.get("grant_type") === "refresh_token" && refreshTokens.delete(params.get("refresh_token") ?? ""))
					return json(200, issue());
				return json(400, { error: "invalid_grant" });
			}
			default:
				response.writeHead(404).end();
		}
	});
	return { origin, requests, resourceMetadataUrl: `${origin}/resource-metadata` };
}

const waitForAbort = (signal: AbortSignal) =>
	new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }));

/** Signs in; the browser follows the authorization redirect to the loopback callback. */
function signIn(store: McpOAuthServerStore, serverUrl: string, opened: URL[] = [], resourceMetadataUrl?: URL) {
	return signInMcpServer({
		serverUrl,
		store,
		settings: {},
		challenge: resourceMetadataUrl ? { resourceMetadataUrl } : undefined,
		prompt: {
			showAuthorizationUrl: (url) => {
				opened.push(url);
				void fetch(url);
			},
			promptForRedirectUrl: waitForAbort,
		},
	});
}

async function connect(serverUrl: string, store: McpOAuthServerStore): Promise<McpClient> {
	const client = new McpClient({ name: "test", version: "1.0.0" });
	await client.connect(
		new StreamableHttpTransport({
			url: serverUrl,
			authProvider: createMcpAuthProvider({ serverUrl, store, settings: () => ({}), onChallenge: () => {} }),
			openGetStream: false,
		}),
	);
	return client;
}

describe("MCP OAuth credentials stay with the authorization server that issued them (#7135)", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
		await closeServers();
	});

	async function signedIn() {
		const first = await startOAuthMcpServer();
		cleanups.push(first.close);
		const second = await startSecondAuthorizationServer(first.url);
		const dir = mkdtempSync(join(tmpdir(), "atomic-mcp-issuer-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, "mcp-auth.json");
		const credentials = new McpOAuthCredentialStore(new FileAuthStorageBackend(path), dir);
		const store = credentials.forServer("issues", first.url);
		await signIn(store, first.url);
		assert.equal(credentials.tokens("issues", first.url)?.refresh_token, "refresh-1");
		/** Edits the stored state of the server, like a file written by an earlier version. */
		const editStored = (edit: (state: Record<string, unknown>) => void) => {
			const states = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
			for (const state of Object.values(states)) edit(state);
			writeFileSync(path, JSON.stringify(states));
		};
		const leaked = () =>
			second.requests.filter(
				({ body }) => body.includes("refresh-1") || body.includes("access-1") || body.includes("client-1"),
			);
		return { first, second, credentials, store, path, editStored, leaked };
	}

	it("never sends a stored refresh token or client to a second authorization server on another origin", async () => {
		const { first, second, credentials, store, leaked } = await signedIn();
		first.expireAccessTokens();
		first.challengeWith(second.resourceMetadataUrl);

		const error = await connect(first.url, store).then(
			() => assert.fail("the connection should need a new sign-in"),
			(error: unknown) => error,
		);
		assert.ok(error instanceof OAuthAuthorizationServerChangedError);
		assert.equal(
			error.message,
			`The MCP server's OAuth authorization server changed from ${new URL(first.url).origin} to ${second.origin}, so the saved sign-in was removed without being sent to it`,
		);
		// The second server was only asked for its public metadata.
		assert.deepEqual(
			second.requests.map(({ method, path }) => `${method} ${path}`),
			["GET /resource-metadata", "GET /.well-known/oauth-authorization-server"],
		);
		assert.deepEqual(leaked(), []);
		// Nor was the refresh token tried at the first server, and nothing of it is kept.
		assert.deepEqual(first.refreshGrants, []);
		assert.equal(credentials.tokens("issues", first.url), undefined);
		const stored = await store.load();
		assert.equal(stored?.tokens, undefined);
		assert.equal(stored?.clientInformation, undefined);
		assert.equal(stored?.issuedBy, undefined);

		// Every later connection reports the change instead of trying again.
		const later = await connect(first.url, store).then(
			() => assert.fail("the connection should still need a new sign-in"),
			(error: unknown) => error,
		);
		assert.ok(later instanceof OAuthCredentialsDiscardedError);
		assert.equal(later.reason, error.reason);
		assert.equal(second.requests.length, 2);
	});

	it("signs in with the new authorization server, then refreshes there without asking again", async () => {
		const { first, second, credentials, store, leaked } = await signedIn();
		first.expireAccessTokens();
		first.challengeWith(second.resourceMetadataUrl);
		await assert.rejects(connect(first.url, store), OAuthAuthorizationServerChangedError);

		const opened: URL[] = [];
		await signIn(store, first.url, opened, new URL(second.resourceMetadataUrl));
		assert.deepEqual(
			opened.map((url) => url.origin),
			[second.origin],
		);
		assert.equal(opened[0].searchParams.get("client_id"), "client-of-b");
		assert.deepEqual(leaked(), []);
		assert.equal(credentials.tokens("issues", first.url)?.refresh_token, "refresh-b-1");

		// The MCP server takes only a refreshed token of the second server, so the connection refreshes there.
		first.acceptTokens((token) => token === "access-b-2");
		await (await connect(first.url, store)).close();
		const refreshes = second.requests.filter(({ body }) => body.includes("grant_type=refresh_token"));
		assert.equal(refreshes.length, 1);
		assert.match(refreshes[0].body, /refresh_token=refresh-b-1/);
		assert.equal(credentials.tokens("issues", first.url)?.access_token, "access-b-2");
	});

	it("does not follow a token endpoint's redirect to another origin, and keeps the stored tokens", async () => {
		const { first, second, credentials, store, leaked } = await signedIn();
		first.expireAccessTokens();
		first.redirectTokenRequests(`${second.origin}/token`);

		const error = await connect(first.url, store).then(
			() => assert.fail("the refresh should fail"),
			(error: unknown) => error,
		);
		assert.ok(error instanceof OAuthRedirectRefusedError);
		assert.equal(error.redirectOrigin, second.origin);
		assert.deepEqual(second.requests, []);
		assert.deepEqual(leaked(), []);
		assert.equal(credentials.tokens("issues", first.url)?.refresh_token, "refresh-1");
	});

	it("sends a sign-in saved by an earlier version to no authorization server, even its own (#7135)", async () => {
		const { first, credentials, store, editStored, leaked } = await signedIn();
		// What 0.10.31 saved: no record of the issuer, and a discovery that may be newer than the tokens.
		editStored((state) => delete state.issuedBy);
		first.expireAccessTokens();

		const error = await connect(first.url, store).then(
			() => assert.fail("the connection should need a new sign-in"),
			(error: unknown) => error,
		);
		assert.ok(error instanceof OAuthCredentialsDiscardedError);
		assert.ok(!(error instanceof OAuthAuthorizationServerChangedError));
		assert.equal(error.reason, UNRECORDED_ISSUER_REASON);
		assert.deepEqual(first.refreshGrants, []);
		assert.deepEqual(leaked(), []);
		assert.equal(credentials.tokens("issues", first.url), undefined);
	});

	it("signs in where the MCP server points now, even when its metadata URL stayed the same", async () => {
		const { first, second, credentials, store, leaked } = await signedIn();
		// The server's own resource metadata now names the second server.
		first.nameAuthorizationServers([second.origin]);

		const opened: URL[] = [];
		await signIn(store, first.url, opened);
		assert.deepEqual(
			opened.map((url) => url.origin),
			[second.origin],
		);
		assert.deepEqual(first.refreshGrants, []);
		assert.deepEqual(leaked(), []);
		assert.equal(credentials.tokens("issues", first.url)?.refresh_token, "refresh-b-1");
		assert.equal((await store.load())?.issuedBy?.issuer, second.origin);
	});

	it("signs in through the browser when the saved tokens were removed while the sign-in started", async () => {
		const { first, credentials, store } = await signedIn();
		let copied!: () => void;
		const copiedState = new Promise<void>((resolve) => {
			copied = resolve;
		});
		// The sign-in's first read is the copy it works on.
		const watched: McpOAuthServerStore = {
			...store,
			fenced: () => {
				const fenced = store.fenced();
				return {
					load: async () => {
						const state = await fenced.load();
						copied();
						return state;
					},
					save: (state) => fenced.save(state),
					exclusive: () => fenced.exclusive(),
				};
			},
		};
		const opened: URL[] = [];
		let signingIn: Promise<void> | undefined;
		await store.withRefreshLock(async () => {
			signingIn = signIn(watched, first.url, opened);
			await copiedState;
			// Meanwhile a connection removed the tokens, for example because the server named another issuer.
			await store.save({ serverUrl: first.url });
		});
		await signingIn;
		assert.equal(opened.length, 1, "the sign-in opened the browser instead of reporting success");
		assert.deepEqual(first.refreshGrants, []);
		assert.equal(credentials.tokens("issues", first.url)?.refresh_token, "refresh-2");
	});

	it("asks once to sign in again to a server signed in with 0.10.31, then refreshes as before (#7135)", async () => {
		const server = await startOAuthMcpServer();
		cleanups.push(server.close);
		const agentDir = mkdtempSync(join(tmpdir(), "atomic-mcp-upgrade-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { issues: { url: server.url } } }));
		const authFile = join(agentDir, "mcp-auth.json");
		const run = async (args: string[]) => {
			const output: string[] = [];
			const exitCode = await runMcpCommand(args, {
				cwd: agentDir,
				agentDir,
				credentials: new McpOAuthCredentialStore(new FileAuthStorageBackend(authFile), agentDir),
				openUrl: (url) => void fetch(url),
				log: (line) => output.push(line),
				error: (line) => output.push(line),
			});
			return { exitCode, output: output.join("\n") };
		};
		assert.equal((await run(["login", "issues"])).exitCode, 0);
		// Rewrite the saved sign-in as 0.10.31 wrote it: the same fields, without `issuedBy`.
		const states = JSON.parse(readFileSync(authFile, "utf8")) as Record<string, Record<string, unknown>>;
		for (const state of Object.values(states)) {
			delete state.issuedBy;
			delete state.revision;
		}
		writeFileSync(authFile, JSON.stringify(states));
		assert.deepEqual(Object.keys(Object.values(states)[0]).sort(), [
			"clientInformation",
			"discovery",
			"serverUrl",
			"tokens",
			"tokensExpireAt",
		]);

		// The saved access token keeps working until it needs a refresh.
		assert.match((await run(["list"])).output, /issues: connected, 1 tool/);
		server.expireAccessTokens();
		const message = `Sign in to MCP server "issues" again: ${UNRECORDED_ISSUER_REASON}.`;
		for (let attempt = 0; attempt < 2; attempt++) {
			const list = await run(["list"]);
			assert.equal(list.exitCode, 1);
			assert.match(list.output, /issues: needs sign-in/);
			assert.ok(list.output.includes(message), list.output);
		}
		// The old refresh token went nowhere, and asking again didn't retry it.
		assert.deepEqual(server.refreshGrants, []);

		const login = await run(["login", "issues"]);
		assert.ok(login.output.includes(message), login.output);
		assert.match(login.output, /Signed in to MCP server "issues" \(1 tools\)\.$/);
		const origin = new URL(server.url).origin;
		const saved = JSON.parse(readFileSync(authFile, "utf8")) as Record<string, { issuedBy?: unknown }>;
		assert.deepEqual(Object.values(saved)[0].issuedBy, {
			issuer: origin,
			tokenEndpoint: `${origin}/token`,
			resource: server.url,
			clientId: "client-1",
		});

		// From now on a refresh needs no sign-in.
		server.expireAccessTokens();
		const list = await run(["list"]);
		assert.match(list.output, /issues: connected, 1 tool/);
		assert.deepEqual(server.refreshGrants, ["refresh-2"]);
	});

	it("names the old and new authorization servers in atomic mcp list and login", async () => {
		const first = await startOAuthMcpServer();
		cleanups.push(first.close);
		const second = await startSecondAuthorizationServer(first.url);
		const agentDir = mkdtempSync(join(tmpdir(), "atomic-mcp-issuer-cli-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { issues: { url: first.url } } }));
		const backend = new FileAuthStorageBackend(join(agentDir, "mcp-auth.json"));
		const run = async (args: string[]) => {
			const output: string[] = [];
			const exitCode = await runMcpCommand(args, {
				cwd: agentDir,
				agentDir,
				credentials: new McpOAuthCredentialStore(backend, agentDir),
				openUrl: (url) => void fetch(url),
				log: (line) => output.push(line),
				error: (line) => output.push(line),
			});
			return { exitCode, output: output.join("\n") };
		};
		assert.equal((await run(["login", "issues"])).exitCode, 0);
		first.expireAccessTokens();
		first.challengeWith(second.resourceMetadataUrl);
		const change = `changed from ${new URL(first.url).origin} to ${second.origin}`;

		const list = await run(["list"]);
		assert.equal(list.exitCode, 1);
		assert.match(list.output, /issues: needs sign-in/);
		assert.ok(list.output.includes(change), list.output);

		first.acceptTokens((token) => token.startsWith("access-b-"));
		const login = await run(["login", "issues"]);
		assert.ok(login.output.includes(change), login.output);
		assert.match(login.output, /Signed in to MCP server "issues" \(1 tools\)\.$/);
		assert.ok(!second.requests.some(({ body }) => body.includes("refresh-1")));
	});
});
