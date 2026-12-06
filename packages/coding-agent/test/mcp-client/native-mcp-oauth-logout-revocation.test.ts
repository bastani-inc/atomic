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

/** A second authorization server on another origin, whose metadata document offers revocation. Records every request. */
async function startOtherAuthorizationServer() {
	const requests: { method: string; path: string; body: string }[] = [];
	const origin = await listen(async (request, response, serverOrigin) => {
		const url = new URL(request.url ?? "/", serverOrigin);
		requests.push({ method: request.method ?? "GET", path: url.pathname, body: await readBody(request) });
		if (url.pathname === "/metadata.json") {
			response.writeHead(200, { "content-type": "application/json" }).end(
				JSON.stringify({
					issuer: serverOrigin,
					authorization_endpoint: `${serverOrigin}/authorize`,
					token_endpoint: `${serverOrigin}/token`,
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

	async function signedIn() {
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
		configure();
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
		assert.deepEqual(server.revocations, [
			{ token: "refresh-1", hint: "refresh_token", clientId: "client-1" },
			{ token: "access-1", hint: "access_token", clientId: "client-1" },
		]);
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
			`Signed out of MCP server "issues", but ${origin} didn't revoke the sign-in (HTTP 503: Service Unavailable), so it may stay valid there until it expires. To end it now, revoke Atomic's access in your account settings at ${origin}.`,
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

	it("sends nothing when the configured metadata now names another authorization server", async () => {
		const { server, origin, run, configure, stored } = await signedIn();
		server.offerRevocation("ok");
		const other = await startOtherAuthorizationServer();
		configure({ authServerMetadataUrl: `${other.origin}/metadata.json` });

		const result = await run(["logout", "issues"]);
		assert.equal(result.exitCode, 0);
		assert.equal(
			result.stderr,
			`Signed out of MCP server "issues". Its OAuth authorization server is now ${other.origin}, not ${origin}, which issued the sign-in, so Atomic didn't send the sign-in anywhere to revoke it. To end it now, revoke Atomic's access in your account settings at ${origin}.`,
		);
		// The other server was only asked for its public metadata, and the issuer's endpoint wasn't used either.
		assert.deepEqual(
			other.requests.map(({ method, path }) => `${method} ${path}`),
			["GET /metadata.json"],
		);
		assert.deepEqual(server.revocations, []);
		assert.equal(stored(), undefined);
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
