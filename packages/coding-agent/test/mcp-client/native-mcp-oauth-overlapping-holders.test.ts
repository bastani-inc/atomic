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
	type McpOAuthServerStore,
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

	it("a sign-in that only refreshed goes on in the browser when another holder removed the sign-in meanwhile (#7275)", async () => {
		const { server, first, second } = await signedIn({ refreshDelayMs: REFRESH_DELAY_MS });
		const opened: URL[] = [];
		const signingIn = signInMcpServer({
			serverUrl: server.url,
			store: first.forServer("issues", server.url),
			settings: {},
			prompt: {
				showAuthorizationUrl: (url) => {
					opened.push(url);
					void fetch(url);
				},
				promptForRedirectUrl: waitForAbort,
			},
		});
		// While the sign-in refreshes, another holder removes the sign-in, keeping only why.
		await vi.waitFor(() => assert.equal(server.refreshGrants.length, 1));
		await second.forServer("issues", server.url).save({ serverUrl: server.url, signInReason: "removed meanwhile" });
		await signingIn;

		// The refreshed copy wasn't saved; the sign-in finished in the browser and stored its own tokens.
		assert.equal(opened.length, 1);
		const stored = await second.forServer("issues", server.url).load();
		assert.ok(stored?.tokens);
		assert.notEqual(stored.tokens.access_token, "access-2");
		assert.equal(stored.signInReason, undefined);
	});

	it("a sign-in doesn't refresh its copy when another holder changed the refresh token but kept the access token (#7275)", async () => {
		const { server, first, second } = await signedIn();
		const store = first.forServer("issues", server.url);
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
		let signingIn: Promise<void> | undefined;
		await store.withRefreshLock(async () => {
			signingIn = signInMcpServer({
				serverUrl: server.url,
				store: watched,
				settings: {},
				prompt: {
					showAuthorizationUrl: () => {
						throw new Error("the sign-in fell back to the browser");
					},
					promptForRedirectUrl: waitForAbort,
				},
			});
			await copiedState;
			// While the sign-in waits for the lock, another holder saves a new refresh token with the same access token.
			const current = await second.forServer("issues", server.url).load();
			assert.ok(current?.tokens);
			await second
				.forServer("issues", server.url)
				.save({ ...current, tokens: { ...current.tokens, refresh_token: "refresh-newer" } });
		});
		await signingIn;
		assert.deepEqual(server.refreshGrants, []);
		assert.equal((await second.forServer("issues", server.url).load())?.tokens?.refresh_token, "refresh-newer");
	});

	it("a scope sign-in doesn't erase credentials another holder saved after it copied them (#7275)", async () => {
		const { server, first, second, writeLikeEarlierVersion } = await signedIn();
		// The copy can't be used: an earlier version saved it without recording its authorization server.
		writeLikeEarlierVersion((state) => {
			const { issuedBy: _issuedBy, ...rest } = state;
			return rest;
		});
		const store = first.forServer("issues", server.url);
		const other = second.forServer("issues", server.url);
		// Right after the sign-in copies the state, another holder saves new credentials with the same access token.
		const watched: McpOAuthServerStore = {
			...store,
			fenced: () => {
				const fenced = store.fenced();
				let copied = false;
				return {
					load: async () => {
						const state = await fenced.load();
						if (!copied && state?.tokens) {
							copied = true;
							const origin = new URL(server.url).origin;
							await other.save({
								...state,
								tokens: { ...state.tokens, refresh_token: "refresh-newer" },
								issuedBy: { issuer: origin, tokenEndpoint: `${origin}/token` },
							});
						}
						return state;
					},
					save: (state) => fenced.save(state),
					exclusive: () => fenced.exclusive(),
				};
			},
		};
		const controller = new AbortController();
		await assert.rejects(
			signInMcpServer({
				serverUrl: server.url,
				store: watched,
				settings: {},
				challenge: { error: "insufficient_scope", scope: "issues:write" },
				// Stop at the browser: what matters is what the sign-in did to the stored state before it.
				prompt: {
					showAuthorizationUrl: () => setTimeout(() => controller.abort(), 0),
					promptForRedirectUrl: waitForAbort,
				},
				signal: controller.signal,
			}),
		);
		assert.equal((await other.load())?.tokens?.refresh_token, "refresh-newer");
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
