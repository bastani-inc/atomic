import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, it } from "vitest";
import { FileAuthStorageBackend } from "../../src/core/auth-storage.ts";
import { runMcpCommand } from "../../src/extensions/mcp/cli.ts";
import { OAuthError, OAuthTemporarilyUnavailableError } from "../../src/extensions/mcp/client/oauth/errors.ts";
import { McpOAuthCredentialStore } from "../../src/extensions/mcp/oauth.ts";
import { closeServers } from "./helpers.js";
import { startOAuthMcpServer } from "./native-oauth-server.js";

describe("OAuth decisions read the exact error code, not its redacted display (#7504)", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
		await closeServers();
	});

	/**
	 * Signs in with a pre-registered client whose secret overlaps an OAuth error code. Redaction scrubs the secret
	 * out of the server's answers, so the displayed code changes.
	 */
	async function signedInWithSecret(clientSecret: string) {
		const server = await startOAuthMcpServer();
		cleanups.push(server.close);
		server.acceptTokenAuth(["client_secret_basic"]);
		server.requireBasicClient({ clientId: "confidential", clientSecret, decoding: "rfc6749" });
		const agentDir = mkdtempSync(join(tmpdir(), "atomic-mcp-exact-code-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: { issues: { url: server.url, oauth: { clientId: "confidential", clientSecret } } },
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
		assert.equal((await run(["login", "issues"])).exitCode, 0);
		return {
			server,
			origin: new URL(server.url).origin,
			run,
			stored: () => credentials().tokens("issues", server.url),
		};
	}

	it("asks to sign in again after invalid_grant when the client secret is part of that code (#7504)", async () => {
		const { server, run, stored } = await signedInWithSecret("lid_grant");
		server.expireAccessTokens();
		server.revokeRefreshTokens();

		assert.match((await run(["list"])).stdout, /issues: needs sign-in/);
		assert.deepEqual(server.refreshGrants, ["refresh-1"]);
		assert.equal(stored()?.refresh_token, undefined);
	});

	it("says the refresh token was revoked when the secret is part of unsupported_token_type (#7504)", async () => {
		const { server, run } = await signedInWithSecret("token_type");
		server.offerRevocation("refresh-only");

		const result = await run(["logout", "issues"]);
		assert.match(result.stderr, /revoked its refresh token/);
		assert.doesNotMatch(result.stderr, /didn't revoke/);
	});

	it("keeps the exact code out of the error's logged and serialized forms (#7504)", () => {
		const error = new OAuthError("invalid_[redacted]", "invalid_[redacted]", undefined, 400, "invalid_grant");
		assert.equal(error.isProtocolCode("invalid_grant"), true);
		const shown = [
			JSON.stringify(error),
			JSON.stringify({ ...error }),
			inspect(error, { showHidden: true, depth: 5 }),
			inspect(new OAuthTemporarilyUnavailableError(error), { showHidden: true, depth: 5 }),
			JSON.stringify(structuredClone(error)),
		];
		for (const text of shown) assert.ok(!text.includes("invalid_grant"), text);
	});
});
