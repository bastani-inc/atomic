import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { FileAuthStorageBackend } from "../../src/core/auth-storage.ts";
import { runMcpCommand } from "../../src/extensions/mcp/cli.ts";
import { McpOAuthCredentialStore } from "../../src/extensions/mcp/oauth.ts";
import { closeServers } from "./helpers.js";
import { type BasicClient, startOAuthMcpServer } from "./native-oauth-server.js";

const basic = (credentials: string) => `Basic ${Buffer.from(credentials).toString("base64")}`;

describe("client_secret_basic credentials are form-encoded as RFC 6749 §2.3.1 says (#7241)", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
		await closeServers();
	});

	/** A server whose token and revocation endpoints take only `client_secret_basic`, with `client` configured. */
	async function configured(client: BasicClient, accepts: BasicClient = client) {
		const server = await startOAuthMcpServer();
		cleanups.push(server.close);
		server.acceptTokenAuth(["client_secret_basic"]);
		server.requireBasicClient(accepts);
		const agentDir = mkdtempSync(join(tmpdir(), "atomic-mcp-basic-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					issues: { url: server.url, oauth: { clientId: client.clientId, clientSecret: client.clientSecret } },
				},
			}),
		);
		const credentials = () =>
			new McpOAuthCredentialStore(new FileAuthStorageBackend(join(agentDir, "mcp-auth.json")), agentDir);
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
		return { server, origin: new URL(server.url).origin, run };
	}

	it("signs in with a client ID and secret that hold reserved characters (#7241)", async () => {
		const { server, run } = await configured({
			clientId: "conf:id +1",
			clientSecret: "s3c:r=t&x+y/z",
			decoding: "rfc6749",
		});

		assert.equal((await run(["login", "issues"])).exitCode, 0);
		assert.deepEqual(server.tokenAuthorizations, [basic("conf%3Aid+%2B1:s3c%3Ar%3Dt%26x%2By%2Fz")]);
	});

	it("refreshes with the form-encoded credentials too (#7241)", async () => {
		const { server, run } = await configured({
			clientId: "conf:id +1",
			clientSecret: "s3c:r=t&x+y/z",
			decoding: "rfc6749",
		});
		assert.equal((await run(["login", "issues"])).exitCode, 0);
		server.expireAccessTokens();

		assert.match((await run(["list"])).stdout, /issues: connected/);
		assert.deepEqual(server.refreshGrants, ["refresh-1"]);
		const encoded = basic("conf%3Aid+%2B1:s3c%3Ar%3Dt%26x%2By%2Fz");
		assert.deepEqual(server.tokenAuthorizations, [encoded, encoded]);
	});

	it("tries the configured values once when a server that compares them as sent answers invalid_client (#7241)", async () => {
		const { server, run } = await configured({
			clientId: "conf+id",
			clientSecret: "s3c:r=t&x+y/z",
			decoding: "as-sent",
		});

		assert.equal((await run(["login", "issues"])).exitCode, 0);
		assert.deepEqual(server.tokenAuthorizations, [
			basic("conf%2Bid:s3c%3Ar%3Dt%26x%2By%2Fz"),
			basic("conf+id:s3c:r=t&x+y/z"),
		]);
		assert.deepEqual(
			server.log.filter((line) => line.startsWith("token")),
			["token code"],
		);

		server.expireAccessTokens();
		assert.match((await run(["list"])).stdout, /issues: connected/);
		assert.deepEqual(server.refreshGrants, ["refresh-1"]);
		assert.deepEqual(server.tokenAuthorizations.slice(2), [
			basic("conf%2Bid:s3c%3Ar%3Dt%26x%2By%2Fz"),
			basic("conf+id:s3c:r=t&x+y/z"),
		]);
	});

	it("doesn't send the configured values after an answer other than invalid_client (#7241)", async () => {
		const { server, run } = await configured({
			clientId: "conf+id",
			clientSecret: "s3c:r=t&x+y/z",
			decoding: "rfc6749",
		});
		assert.equal((await run(["login", "issues"])).exitCode, 0);
		server.expireAccessTokens();
		server.revokeRefreshTokens();

		assert.match((await run(["list"])).stdout, /issues: needs sign-in/);
		const encoded = basic("conf%2Bid:s3c%3Ar%3Dt%26x%2By%2Fz");
		assert.deepEqual(server.tokenAuthorizations, [encoded, encoded]);
	});

	it("revokes at a server that compares the values as sent, trying them once each as configured (#7241)", async () => {
		const { server, origin, run } = await configured({
			clientId: "conf+id",
			clientSecret: "s3c:r=t&x+y/z",
			decoding: "as-sent",
		});
		assert.equal((await run(["login", "issues"])).exitCode, 0);
		server.offerRevocation("ok");

		const result = await run(["logout", "issues"]);
		assert.equal(result.stdout, `Signed out of MCP server "issues" and revoked its sign-in at ${origin}.`);
		const encoded = basic("conf%2Bid:s3c%3Ar%3Dt%26x%2By%2Fz");
		const asConfigured = basic("conf+id:s3c:r=t&x+y/z");
		assert.deepEqual(
			server.revocations.map(({ token, authorization }) => ({ token, authorization })),
			[
				{ token: "refresh-1", authorization: encoded },
				{ token: "refresh-1", authorization: asConfigured },
				{ token: "access-1", authorization: encoded },
				{ token: "access-1", authorization: asConfigured },
			],
		);
		assert.equal(server.refreshTokens.has("refresh-1"), false);
	});

	it("sends values the encoding leaves unchanged once, and doesn't retry their invalid_client (#7241)", async () => {
		const { server, run } = await configured(
			{ clientId: "confidential", clientSecret: "s3cret", decoding: "rfc6749" },
			{ clientId: "confidential", clientSecret: "rotated", decoding: "rfc6749" },
		);

		const result = await run(["login", "issues"]);
		assert.notEqual(result.exitCode, 0);
		assert.match(result.stderr, /invalid_client/);
		assert.deepEqual(server.tokenAuthorizations, [basic("confidential:s3cret")]);
	});

	it("tries the configured values after invalid_client even when the secret is part of that code (#7241)", async () => {
		// Redaction scrubs the secret out of the server's answer, `invalid_client` included.
		const { server, origin, run } = await configured({
			clientId: "conf+id",
			clientSecret: "lid_client",
			decoding: "as-sent",
		});
		const encoded = basic("conf%2Bid:lid_client");
		const asConfigured = basic("conf+id:lid_client");

		assert.equal((await run(["login", "issues"])).exitCode, 0);
		server.expireAccessTokens();
		assert.match((await run(["list"])).stdout, /issues: connected/);
		assert.deepEqual(server.tokenAuthorizations, [encoded, asConfigured, encoded, asConfigured]);

		server.offerRevocation("ok");
		const result = await run(["logout", "issues"]);
		assert.equal(result.stdout, `Signed out of MCP server "issues" and revoked its sign-in at ${origin}.`);
		assert.deepEqual(
			server.revocations.map(({ authorization }) => authorization),
			[encoded, asConfigured, encoded, asConfigured],
		);
	});

	/** Each form of the secret, and the `Basic` credentials of both attempts that carry it. */
	const secretForms = [
		"s3c:r=t&x+y/z",
		"s3c%3Ar%3Dt%26x%2By%2Fz",
		Buffer.from("conf%2Bid:s3c%3Ar%3Dt%26x%2By%2Fz").toString("base64"),
		Buffer.from("conf+id:s3c:r=t&x+y/z").toString("base64"),
	];

	it("keeps both forms of the secret out of a refused sign-in's error (#7241)", async () => {
		const { server, run } = await configured(
			{ clientId: "conf+id", clientSecret: "s3c:r=t&x+y/z", decoding: "as-sent" },
			{ clientId: "conf+id", clientSecret: "rotated", decoding: "as-sent" },
		);
		server.echoRefusedClients();

		const result = await run(["login", "issues"]);
		assert.notEqual(result.exitCode, 0);
		assert.equal(server.tokenAuthorizations.length, 2);
		assert.match(result.stderr, /unknown client/);
		for (const form of secretForms) assert.ok(!result.stderr.includes(form), `stderr shows ${form}`);
	});

	it("keeps both forms of the secret out of a refused revocation's warning (#7241)", async () => {
		const { server, run } = await configured({
			clientId: "conf+id",
			clientSecret: "s3c:r=t&x+y/z",
			decoding: "as-sent",
		});
		assert.equal((await run(["login", "issues"])).exitCode, 0);
		server.offerRevocation("ok");
		server.requireBasicClient({ clientId: "conf+id", clientSecret: "rotated", decoding: "as-sent" });
		server.echoRefusedClients();

		const result = await run(["logout", "issues"]);
		assert.match(result.stderr, /didn't revoke the sign-in \(unknown client/);
		assert.equal(server.revocations.length, 2);
		for (const form of secretForms) assert.ok(!result.stderr.includes(form), `stderr shows ${form}`);
	});
});
