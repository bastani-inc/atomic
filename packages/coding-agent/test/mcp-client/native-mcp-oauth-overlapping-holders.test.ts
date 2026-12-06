import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { FileAuthStorageBackend } from "../../src/core/auth-storage.ts";
import {
	createMcpAuthProvider,
	describeSignOut,
	McpOAuthCredentialStore,
	signInMcpServer,
	signOutMcpServer,
} from "../../src/extensions/mcp/oauth.ts";
import { startOAuthMcpServer } from "./native-oauth-server.js";

/** Long enough that a refresh is still waiting for the token endpoint while another holder writes. */
const REFRESH_DELAY_MS = 300;

const waitForAbort = (signal: AbortSignal) =>
	new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }));

describe("MCP OAuth state written by overlapping holders", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function signedIn(options: { refreshDelayMs?: number } = {}) {
		const server = await startOAuthMcpServer(options);
		cleanups.push(server.close);
		const dir = mkdtempSync(join(tmpdir(), "atomic-mcp-holders-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, "mcp-auth.json");
		// Each process has its own lock directory here, so their refresh locks don't exclude each other: the
		// situation after one process took over another's lock as stale while that one was still working.
		const process = (lockDir: string) => new McpOAuthCredentialStore(new FileAuthStorageBackend(path), lockDir);
		const first = process(mkdtempSync(join(dir, "lock-a-")));
		const second = process(mkdtempSync(join(dir, "lock-b-")));
		await signInMcpServer({
			serverUrl: server.url,
			store: first.forServer("issues", server.url),
			settings: {},
			prompt: { showAuthorizationUrl: (url) => void fetch(url), promptForRedirectUrl: waitForAbort },
		});
		/** Writes a server's state the way an earlier version does: whole, keeping fields it doesn't know. */
		const writeLikeEarlierVersion = (edit: (state: Record<string, unknown>) => Record<string, unknown>) => {
			const states = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
			for (const key of Object.keys(states)) states[key] = edit(states[key]);
			writeFileSync(path, JSON.stringify(states));
		};
		return { server, first, second, writeLikeEarlierVersion };
	}

	/** A sign-in with another authorization server, as another process saves it. */
	const otherSignIn = (serverUrl: string) => ({
		serverUrl,
		clientInformation: { client_id: "client-of-b" },
		tokens: { access_token: "access-b", refresh_token: "refresh-b", token_type: "Bearer" },
		issuedBy: { issuer: "https://b.example", tokenEndpoint: "https://b.example/token", clientId: "client-of-b" },
	});

	it("never merges a refresh's tokens into a sign-in another holder saved meanwhile (#7275)", async () => {
		const { server, first, second } = await signedIn({ refreshDelayMs: REFRESH_DELAY_MS });
		server.expireAccessTokens();
		const provider = createMcpAuthProvider({
			serverUrl: server.url,
			store: first.forServer("issues", server.url),
			settings: () => ({}),
			onChallenge: () => {},
		});
		const refresh = provider.onUnauthorized?.({
			response: new Response(null, { status: 401 }),
			serverUrl: new URL(server.url),
			fetch: globalThis.fetch,
			token: "access-1",
		});
		// While the refresh waits for the token endpoint, the other process saves a sign-in with another server.
		await vi.waitFor(() => assert.equal(server.refreshGrants.length, 1));
		const other = {
			serverUrl: server.url,
			clientInformation: { client_id: "client-of-b" },
			tokens: { access_token: "access-b", refresh_token: "refresh-b", token_type: "Bearer" },
			issuedBy: { issuer: "https://b.example", tokenEndpoint: "https://b.example/token", clientId: "client-of-b" },
		};
		await second.forServer("issues", server.url).save(other);
		await refresh;

		// The refresh wrote nothing: the stored sign-in is still all the other server's.
		const stored = await second.forServer("issues", server.url).load();
		assert.deepEqual(
			{ client: stored?.clientInformation, tokens: stored?.tokens, issuedBy: stored?.issuedBy },
			{ client: other.clientInformation, tokens: other.tokens, issuedBy: other.issuedBy },
		);
	});

	it("notices a sign-in an earlier version saved meanwhile, though it keeps the revision (#7275)", async () => {
		const { server, first, second, writeLikeEarlierVersion } = await signedIn({ refreshDelayMs: REFRESH_DELAY_MS });
		server.expireAccessTokens();
		const provider = createMcpAuthProvider({
			serverUrl: server.url,
			store: first.forServer("issues", server.url),
			settings: () => ({}),
			onChallenge: () => {},
		});
		const refresh = provider.onUnauthorized?.({
			response: new Response(null, { status: 401 }),
			serverUrl: new URL(server.url),
			fetch: globalThis.fetch,
			token: "access-1",
		});
		await vi.waitFor(() => assert.equal(server.refreshGrants.length, 1));
		// An earlier version rewrites the whole state and carries the unknown `revision` field over unchanged.
		writeLikeEarlierVersion((state) => ({ ...otherSignIn(server.url), revision: state.revision }));
		await refresh;

		const stored = await second.forServer("issues", server.url).load();
		assert.equal(stored?.clientInformation?.client_id, "client-of-b");
		assert.equal(stored?.tokens?.access_token, "access-b");
		assert.equal(stored?.issuedBy?.issuer, "https://b.example");
	});

	it("a sign-in that only refreshed doesn't replace a sign-in another holder saved meanwhile (#7275)", async () => {
		const { server, first, second } = await signedIn({ refreshDelayMs: REFRESH_DELAY_MS });
		const signingIn = signInMcpServer({
			serverUrl: server.url,
			store: first.forServer("issues", server.url),
			settings: {},
			prompt: {
				showAuthorizationUrl: () => {
					throw new Error("the sign-in fell back to the browser");
				},
				promptForRedirectUrl: waitForAbort,
			},
		});
		// The sign-in refreshes with the stored refresh token; meanwhile the other process saves a newer sign-in.
		await vi.waitFor(() => assert.equal(server.refreshGrants.length, 1));
		await second.forServer("issues", server.url).save(otherSignIn(server.url));
		await signingIn;

		const stored = await second.forServer("issues", server.url).load();
		assert.equal(stored?.clientInformation?.client_id, "client-of-b");
		assert.equal(stored?.tokens?.access_token, "access-b");
	});

	it("deletes the sign-in before revoking it, so a revocation that never answers leaves nothing stored (#7275)", async () => {
		const { server, first } = await signedIn();
		server.offerRevocation("stall");
		const controller = new AbortController();
		const signingOut = signOutMcpServer({
			name: "issues",
			serverUrl: server.url,
			credentials: first,
			settings: () => ({}),
			signal: controller.signal,
		});
		await vi.waitFor(() => assert.equal(server.revocations.length, 1));
		// The revocation request is out, and nothing is stored any more.
		assert.equal(first.tokens("issues", server.url), undefined);
		controller.abort();
		const result = await signingOut;
		assert.equal(result.removed, true);
		assert.equal(result.revocation.outcome, "failed");
		const { message, warning } = describeSignOut("issues", result);
		assert.equal(warning, true);
		assert.match(message, /didn't revoke the sign-in/);
	});
});
