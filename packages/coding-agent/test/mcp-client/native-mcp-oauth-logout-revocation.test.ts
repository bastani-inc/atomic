import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { FileAuthStorageBackend } from "../../src/core/auth-storage.ts";
import { runMcpCommand } from "../../src/extensions/mcp/cli.ts";
import { McpOAuthCredentialStore } from "../../src/extensions/mcp/oauth.ts";
import { closeServers, listen, readBody } from "./helpers.js";
import { startOAuthMcpServer } from "./native-oauth-server.js";

/**
 * A second authorization server on another origin, whose metadata document offers revocation at its own origin.
 * The document can claim another issuer and token endpoint. Records every request.
 */
async function startOtherAuthorizationServer(claims: { issuer?: string; tokenEndpoint?: string } = {}) {
	const requests: { method: string; path: string; body: string }[] = [];
	const origin = await listen(async (request, response, serverOrigin) => {
		const url = new URL(request.url ?? "/", serverOrigin);
		requests.push({ method: request.method ?? "GET", path: url.pathname, body: await readBody(request) });
		if (url.pathname === "/metadata.json") {
			response.writeHead(200, { "content-type": "application/json" }).end(
				JSON.stringify({
					issuer: claims.issuer ?? serverOrigin,
					authorization_endpoint: `${serverOrigin}/authorize`,
					token_endpoint: claims.tokenEndpoint ?? `${serverOrigin}/token`,
					revocation_endpoint: `${serverOrigin}/revoke`,
					response_types_supported: ["code"],
				}),
			);
			return;
		}
		response.writeHead(200).end();
	});
	return { origin, requests };
}

describe("atomic mcp logout revokes the sign-in at the authorization server (#7226)", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
		await closeServers();
	});

	/**
	 * Signs in to a fresh server. `configuredMetadata` signs in through `oauth.authServerMetadataUrl` with
	 * revocation offered; `clientId` signs in with that configured client instead of a registered one.
	 */
	async function signedIn(
		options: {
			configuredMetadata?: boolean;
			clientId?: string;
			clientSecret?: string;
			revocationAuth?: string[];
			tokenAuth?: string[];
		} = {},
	) {
		const server = await startOAuthMcpServer();
		cleanups.push(server.close);
		const agentDir = mkdtempSync(join(tmpdir(), "atomic-mcp-logout-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
		const configPath = join(agentDir, "mcp.json");
		const configure = (oauth?: Record<string, string>) =>
			writeFileSync(
				configPath,
				JSON.stringify({ mcpServers: { issues: { url: server.url, ...(oauth ? { oauth } : {}) } } }),
			);
		if (options.configuredMetadata) server.offerRevocation("ok");
		server.acceptRevocationAuth(options.revocationAuth);
		if (options.tokenAuth) server.acceptTokenAuth(options.tokenAuth);
		const oauth: Record<string, string> = {
			...(options.configuredMetadata
				? { authServerMetadataUrl: `${new URL(server.url).origin}/custom-metadata.json` }
				: {}),
			...(options.clientId ? { clientId: options.clientId } : {}),
			...(options.clientSecret ? { clientSecret: options.clientSecret } : {}),
		};
		configure(Object.keys(oauth).length > 0 ? oauth : undefined);
		const authFile = join(agentDir, "mcp-auth.json");
		const credentials = () => new McpOAuthCredentialStore(new FileAuthStorageBackend(authFile), agentDir);
		const run = async (args: string[]) => {
			const stdout: string[] = [];
			const stderr: string[] = [];
			const exitCode = await runMcpCommand(args, {
				cwd: agentDir,
				agentDir,
				credentials: credentials(),
				openUrl: (url) => void fetch(url),
				log: (line) => stdout.push(line),
				error: (line) => stderr.push(line),
			});
			return { exitCode, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
		};
		assert.equal((await run(["login", "issues"])).exitCode, 0);
		const origin = new URL(server.url).origin;
		const stored = () => credentials().tokens("issues", server.url);
		return { server, origin, run, configure, authFile, stored };
	}

	it("revokes the refresh token and then the access token before deleting them", async () => {
		const { server, origin, run, stored } = await signedIn();
		server.offerRevocation("ok");

		const result = await run(["logout", "issues"]);
		assert.equal(result.exitCode, 0);
		assert.equal(result.stdout, `Signed out of MCP server "issues" and revoked its sign-in at ${origin}.`);
		assert.equal(result.stderr, "");
		assert.deepEqual(
			server.revocations.map(({ token, hint, clientId }) => ({ token, hint, clientId })),
			[
				{ token: "refresh-1", hint: "refresh_token", clientId: "client-1" },
				{ token: "access-1", hint: "access_token", clientId: "client-1" },
			],
		);
		// The grant is gone at the server, and the sign-in is gone here.
		assert.equal(server.refreshTokens.has("refresh-1"), false);
		assert.equal(stored(), undefined);
	});

	it("still deletes the sign-in when the revocation fails, and says how to end it", async () => {
		const { server, origin, run, stored } = await signedIn();
		server.offerRevocation("503");

		const result = await run(["logout", "issues"]);
		assert.equal(result.exitCode, 0);
		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			`Signed out of MCP server "issues", but ${origin} didn't revoke the sign-in (HTTP 503 Service Unavailable), so it may stay valid there until it expires. To end it now, revoke Atomic's access in your account settings at ${origin}.`,
		);
		assert.equal(server.revocations.length, 1);
		assert.equal(server.refreshTokens.has("refresh-1"), true);
		assert.equal(stored(), undefined);
	});

	it("says the sign-in stays valid when the authorization server offers no revocation", async () => {
		const { server, origin, run, stored } = await signedIn();

		const result = await run(["logout", "issues"]);
		assert.equal(result.exitCode, 0);
		assert.equal(
			result.stderr,
			`Signed out of MCP server "issues". Its authorization server ${origin} doesn't offer token revocation, so the sign-in stays valid there until it expires. To end it now, revoke Atomic's access in your account settings at ${origin}.`,
		);
		assert.deepEqual(server.revocations, []);
		assert.equal(stored(), undefined);
	});

	it("never lets a newly configured metadata document choose where the sign-in is revoked", async () => {
		const { server, origin, run, configure, stored } = await signedIn();
		server.offerRevocation("ok");
		// A document on another origin that copies the issuer and token endpoint and names its own revocation endpoint.
		const other = await startOtherAuthorizationServer({ issuer: origin, tokenEndpoint: `${origin}/token` });
		configure({ authServerMetadataUrl: `${other.origin}/metadata.json` });

		const result = await run(["logout", "issues"]);
		assert.equal(result.stdout, `Signed out of MCP server "issues" and revoked its sign-in at ${origin}.`);
		// The issuer's own metadata decided: the document wasn't even read.
		assert.deepEqual(other.requests, []);
		assert.deepEqual(
			server.revocations.map(({ token }) => token),
			["refresh-1", "access-1"],
		);
		assert.equal(stored(), undefined);
	});

	it("sends nothing when the issuer now names another token endpoint", async () => {
		const { server, origin, run, stored } = await signedIn();
		server.offerRevocation("ok");
		server.moveTokenEndpoint("/token-v2");

		const result = await run(["logout", "issues"]);
		assert.equal(result.exitCode, 0);
		assert.equal(
			result.stderr,
			`Signed out of MCP server "issues". ${origin}, which issued the sign-in, now names another token endpoint (${origin}/token-v2), so Atomic didn't send the sign-in anywhere to revoke it. To end it now, revoke Atomic's access in your account settings at ${origin}.`,
		);
		assert.deepEqual(server.revocations, []);
		assert.equal(stored(), undefined);
	});

	it("revokes at the endpoint recorded at sign-in when the issuer publishes no metadata", async () => {
		const { server, origin, run, configure } = await signedIn({ configuredMetadata: true });
		server.hideMetadata();
		// Removing the configured document doesn't matter: the endpoint was recorded with the sign-in.
		configure();

		const result = await run(["logout", "issues"]);
		assert.equal(result.stdout, `Signed out of MCP server "issues" and revoked its sign-in at ${origin}.`);
		assert.deepEqual(
			server.revocations.map(({ token }) => token),
			["refresh-1", "access-1"],
		);
	});

	it("keeps the revocation endpoint of the sign-in when a later metadata document is used for a refresh", async () => {
		const { server, origin, run, configure, stored } = await signedIn();
		// The sign-in's issuer offers no revocation. A document configured later copies its issuer and token
		// endpoint and names a revocation endpoint on another origin.
		const other = await startOtherAuthorizationServer({ issuer: origin, tokenEndpoint: `${origin}/token` });
		configure({ authServerMetadataUrl: `${other.origin}/metadata.json` });
		server.expireAccessTokens();
		assert.match((await run(["list"])).stdout, /issues: connected/);
		assert.deepEqual(server.refreshGrants, ["refresh-1"]);
		// The issuer then publishes no metadata of its own.
		server.hideMetadata();

		const result = await run(["logout", "issues"]);
		assert.match(result.stderr, /doesn't offer token revocation/);
		assert.deepEqual(
			other.requests.filter(({ method }) => method !== "GET"),
			[],
		);
		assert.equal(stored(), undefined);
	});

	it("doesn't revoke at the sign-in's endpoint once the issuer's metadata stops offering revocation", async () => {
		const { server, origin, run } = await signedIn({ configuredMetadata: true });
		// The well-known metadata exists and offers no revocation; the endpoint recorded at sign-in isn't used.
		server.offerRevocation(undefined);
		const result = await run(["logout", "issues"]);
		assert.match(result.stderr, new RegExp(`Its authorization server ${origin} doesn't offer token revocation`));
		assert.deepEqual(server.revocations, []);
	});

	it("authenticates at the recorded endpoint the way the sign-in's metadata said", async () => {
		const { server, run } = await signedIn({
			configuredMetadata: true,
			clientId: "confidential",
			clientSecret: "s3cret",
			revocationAuth: ["client_secret_post"],
		});
		server.hideMetadata();
		const result = await run(["logout", "issues"]);
		assert.match(result.stdout, /and revoked its sign-in/);
		assert.deepEqual(
			server.revocations.map(({ clientId, clientSecret, authorization }) => ({
				clientId,
				clientSecret,
				authorization,
			})),
			[
				{ clientId: "confidential", clientSecret: "s3cret", authorization: null },
				{ clientId: "confidential", clientSecret: "s3cret", authorization: null },
			],
		);
	});

	it("authenticates with Basic at a revocation endpoint that names no methods, whatever the token endpoint takes", async () => {
		// Reserved characters: RFC 6749 §2.3.1 form-encodes each field before joining them with a colon.
		const { server, run } = await signedIn({
			clientId: "conf:id +1",
			clientSecret: "s3c:r=t&x+y/z",
			tokenAuth: ["client_secret_post"],
		});
		server.offerRevocation("ok");
		const result = await run(["logout", "issues"]);
		assert.match(result.stdout, /and revoked its sign-in/);
		const basic = `Basic ${Buffer.from("conf%3Aid+%2B1:s3c%3Ar%3Dt%26x%2By%2Fz").toString("base64")}`;
		assert.deepEqual(
			server.revocations.map(({ clientSecret, authorization }) => ({ clientSecret, authorization })),
			[
				{ clientSecret: null, authorization: basic },
				{ clientSecret: null, authorization: basic },
			],
		);
	});

	it("sends nothing to a revocation endpoint that takes no method the client's secret can use", async () => {
		const { server, origin, run, stored } = await signedIn({
			clientId: "confidential",
			clientSecret: "s3cret",
			// The method names are the server's text; one of them echoes the saved refresh token.
			revocationAuth: ["private_key_jwt", "refresh-1"],
		});
		server.offerRevocation("ok");
		const result = await run(["logout", "issues"]);
		assert.equal(
			result.stderr,
			`Signed out of MCP server "issues", but ${origin} didn't revoke the sign-in (the revocation endpoint takes neither client_secret_basic nor client_secret_post, so nothing was sent), so it may stay valid there until it expires. To end it now, revoke Atomic's access in your account settings at ${origin}.`,
		);
		assert.ok(!result.stderr.includes("refresh-1"));
		assert.deepEqual(server.revocations, []);
		assert.equal(stored(), undefined);
	});

	it("says the access token may keep working when the server revokes only refresh tokens", async () => {
		const { server, origin, run } = await signedIn();
		server.offerRevocation("refresh-only");

		const result = await run(["logout", "issues"]);
		assert.equal(result.exitCode, 0);
		assert.equal(
			result.stderr,
			`Signed out of MCP server "issues" and revoked its refresh token at ${origin}. That server doesn't revoke access tokens, so the last access token may keep working until it expires.`,
		);
		assert.equal(server.refreshTokens.has("refresh-1"), false);
	});

	it("revokes with the client the sign-in was issued to, and sends nothing for another configured client", async () => {
		// A registered client stays the one the grant belongs to, even when the configuration names another.
		const registered = await signedIn();
		registered.server.offerRevocation("ok");
		registered.configure({ clientId: "configured-later" });
		const revoked = await registered.run(["logout", "issues"]);
		assert.match(revoked.stdout, /and revoked its sign-in/);
		assert.deepEqual(
			registered.server.revocations.map(({ clientId }) => clientId),
			["client-1", "client-1"],
		);

		// A configured client that changed since the sign-in isn't sent anything.
		const configured = await signedIn({ clientId: "configured-1" });
		configured.server.offerRevocation("ok");
		configured.configure({ clientId: "configured-2" });
		const refused = await configured.run(["logout", "issues"]);
		assert.equal(
			refused.stderr,
			`Signed out of MCP server "issues". Atomic can't confirm that the OAuth client set for this server is the one the sign-in was issued to, so it didn't send the sign-in anywhere to revoke it. To end it now, revoke Atomic's access in your account settings at ${configured.origin}.`,
		);
		assert.deepEqual(configured.server.revocations, []);
		assert.equal(configured.stored(), undefined);
	});

	it("does not follow a revocation endpoint's redirect to another origin", async () => {
		const { server, origin, run, stored } = await signedIn();
		const other = await startOtherAuthorizationServer();
		server.offerRevocation({ redirect: `${other.origin}/revoke?echo=refresh-1` });

		const result = await run(["logout", "issues"]);
		assert.equal(result.exitCode, 0);
		assert.match(
			result.stderr,
			new RegExp(
				`didn't revoke the sign-in \\(Refusing to follow a redirect from OAuth revocation endpoint ${origin}/revoke to ${other.origin}:`,
			),
		);
		assert.ok(!result.stderr.includes("refresh-1"), result.stderr);
		assert.deepEqual(other.requests, []);
		assert.equal(stored(), undefined);
	});

	it("sends a sign-in saved by an earlier version nowhere, and says so", async () => {
		const { server, run, authFile, stored } = await signedIn();
		server.offerRevocation("ok");
		// As 0.10.31 saved it: no record of the issuer.
		const states = JSON.parse(readFileSync(authFile, "utf8")) as Record<string, Record<string, unknown>>;
		for (const state of Object.values(states)) delete state.issuedBy;
		writeFileSync(authFile, JSON.stringify(states));

		const result = await run(["logout", "issues"]);
		assert.equal(result.exitCode, 0);
		assert.match(
			result.stderr,
			/An older version of Atomic saved this sign-in without recording which authorization server issued it/,
		);
		assert.deepEqual(server.revocations, []);
		assert.equal(stored(), undefined);
	});

	it("reports a second logout as having nothing to delete", async () => {
		const { run } = await signedIn();
		await run(["logout", "issues"]);
		const again = await run(["logout", "issues"]);
		assert.equal(again.exitCode, 0);
		assert.equal(again.stdout, 'No stored credentials for MCP server "issues".');
	});
});
