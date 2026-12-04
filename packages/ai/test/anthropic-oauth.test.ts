import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Server } from "node:net";
import { afterEach, describe, it, vi } from "vitest";
import { anthropicOAuth } from "../src/auth/oauth/anthropic.js";
import type { AuthEvent, AuthPrompt } from "../src/auth/types.js";

const neverAbortedSignal = new AbortController().signal;

function jsonResponse(body: unknown, status: number = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
		},
	});
}

function getUrl(input: unknown): string {
	if (typeof input === "string") {
		return input;
	}
	if (input instanceof URL) {
		return input.toString();
	}
	if (input instanceof Request) {
		return input.url;
	}
	throw new Error(`Unsupported fetch input: ${String(input)}`);
}

function getJsonBody(init?: RequestInit): Record<string, string> {
	if (typeof init?.body !== "string") {
		throw new Error(`Expected string request body, got ${typeof init?.body}`);
	}
	return JSON.parse(init.body) as Record<string, string>;
}

describe("Anthropic OAuth", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("keeps the localhost redirect_uri for manual callback login (#10194)", async () => {
		let authUrl = "";
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
			assert.equal(getUrl(input), "https://platform.claude.com/v1/oauth/token");
			assert.equal(init?.method, "POST");
			const body = getJsonBody(init);
			assert.equal(body.grant_type, "authorization_code");
			assert.equal(body.code, "manual-code");
			const redirectUri = new URL(authUrl).searchParams.get("redirect_uri");
			assert.ok(redirectUri);
			assert.equal(new URL(redirectUri).hostname, "localhost");
			assert.equal(new URL(redirectUri).pathname, "/callback");
			assert.equal(body.redirect_uri, redirectUri);
			return jsonResponse({
				access_token: "access-token",
				refresh_token: "refresh-token",
				expires_in: 3600,
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const credentials = await anthropicOAuth.login({
			signal: neverAbortedSignal,
			notify: (event) => {
				if (event.type === "auth_url") authUrl = event.url;
			},
			prompt: async (prompt) => {
				if (prompt.type === "select") return "browser";
				if (prompt.type !== "manual_code") throw new Error(`Unexpected prompt: ${prompt.type}`);
				const url = new URL(authUrl);
				const state = url.searchParams.get("state");
				const redirectUri = url.searchParams.get("redirect_uri");
				if (!state || !redirectUri) throw new Error("Missing OAuth state or redirect_uri in auth URL");
				return `${redirectUri}?code=manual-code&state=${state}`;
			},
		});

		assert.equal(credentials.access, "access-token");
		assert.equal(credentials.refresh, "refresh-token");
		assert.equal(fetchMock.mock.calls.length, 1);
	});

	it("omits scope from refresh token requests", async () => {
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
			assert.equal(getUrl(input), "https://platform.claude.com/v1/oauth/token");
			assert.equal(init?.method, "POST");
			const body = getJsonBody(init);
			assert.equal(body.grant_type, "refresh_token");
			assert.ok(body.client_id);
			assert.equal(body.refresh_token, "refresh-token");
			assert.equal(Object.hasOwn(body, "scope"), false);
			return jsonResponse({
				access_token: "new-access-token",
				refresh_token: "new-refresh-token",
				expires_in: 3600,
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const credentials = await anthropicOAuth.refresh(
			{
				type: "oauth",
				access: "old-access-token",
				refresh: "refresh-token",
				expires: 0,
			},
			neverAbortedSignal,
		);

		assert.equal(credentials.access, "new-access-token");
		assert.equal(credentials.refresh, "new-refresh-token");
		assert.equal(fetchMock.mock.calls.length, 1);
	});

	it("keeps the Claude account and organization from token responses across refreshes", async () => {
		const account = "11111111-1111-4111-8111-111111111111";
		const organization = "22222222-2222-4222-8222-222222222222";
		const other = "33333333-3333-4333-8333-333333333333";
		const responses = [
			{
				access_token: "access-token",
				refresh_token: "refresh-token",
				expires_in: 3600,
				account: { uuid: account, email_address: "user@example.com" },
				organization: { uuid: organization, name: "Personal" },
			},
			{ access_token: "second-access", refresh_token: "second-refresh", expires_in: 3600 },
			{
				access_token: "third-access",
				expires_in: 3600,
				account: { uuid: other },
				organization: { uuid: organization },
			},
		];
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse(responses.shift())),
		);
		const login = await anthropicOAuth.login({
			signal: neverAbortedSignal,
			notify: () => {},
			prompt: async (prompt) => (prompt.type === "select" ? "copy_code" : "the-code"),
		});
		assert.equal(login.accountUuid, account);
		assert.equal(login.organizationUuid, organization);
		assert.doesNotMatch(JSON.stringify(login), /user@example\.com|Personal/);

		const refreshed = await anthropicOAuth.refresh(login, neverAbortedSignal);
		assert.equal(refreshed.access, "second-access");
		assert.equal(refreshed.accountUuid, account);
		assert.equal(refreshed.organizationUuid, organization);

		const switched = await anthropicOAuth.refresh(refreshed, neverAbortedSignal);
		assert.equal(switched.accountUuid, other);
		assert.equal(switched.organizationUuid, organization);
		assert.equal(switched.refresh, "second-refresh");
	});

	it("does not cut off a refresh token exchange the server may already have processed", async () => {
		const timeout = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation(() => AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError")));
		let exchangeAborted: boolean | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: unknown, init?: RequestInit): Promise<Response> => {
				exchangeAborted = init?.signal?.aborted;
				return jsonResponse({
					access_token: "new-access-token",
					refresh_token: "new-refresh-token",
					expires_in: 3600,
				});
			}),
		);
		try {
			const credentials = await anthropicOAuth.refresh(
				{ type: "oauth", access: "old-access-token", refresh: "refresh-token", expires: 0 },
				neverAbortedSignal,
			);

			assert.equal(exchangeAborted, false);
			assert.equal(credentials.refresh, "new-refresh-token");
		} finally {
			timeout.mockRestore();
		}
	});

	it("manual browser prompt is aborted after settling (#10194)", async () => {
		const fetchMock = vi.fn(async (input: unknown): Promise<Response> => {
			const url = typeof input === "string" ? input : String(input);
			if (url.includes("/oauth/token")) {
				return jsonResponse({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
			}
			throw new Error(`Unexpected fetch: ${url}`);
		});
		vi.stubGlobal("fetch", fetchMock);

		const events: AuthEvent[] = [];
		const prompts: AuthPrompt[] = [];
		let manualSignal: AbortSignal | undefined;

		const credential = await anthropicOAuth.login({
			signal: neverAbortedSignal,
			notify: (event) => events.push(event),
			prompt: async (prompt) => {
				prompts.push(prompt);
				if (prompt.type === "select") return "browser";
				if (prompt.type === "manual_code") {
					manualSignal = prompt.signal;
					return "the-code";
				}
				throw new Error(`Unexpected prompt: ${prompt.type}`);
			},
		});

		assert.equal(credential.type, "oauth");
		assert.equal(credential.access, "access");
		assert.ok(events.some((e) => e.type === "auth_url"));
		assert.ok(prompts.some((p) => p.type === "manual_code"));
		// the prompt's signal is aborted once login settles, so UIs can dismiss it
		assert.equal(manualSignal?.aborted, true);
	});

	it("offers browser first and exchanges the selected copy code redirect (#10194)", async () => {
		let authUrl = "";
		const selections: AuthPrompt[] = [];
		const exchange = vi.fn(async (input: unknown, init?: RequestInit) => {
			assert.equal(getUrl(input), "https://platform.claude.com/v1/oauth/token");
			const body = getJsonBody(init);
			assert.equal(body.grant_type, "authorization_code");
			assert.equal(body.code, "copied-code");
			assert.equal(body.state, new URL(authUrl).searchParams.get("state"));
			assert.equal(body.redirect_uri, "https://platform.claude.com/oauth/code/callback");
			return jsonResponse({ access_token: "access-token", refresh_token: "refresh-token", expires_in: 3600 });
		});
		vi.stubGlobal("fetch", exchange);
		const credential = await anthropicOAuth.login({
			signal: neverAbortedSignal,
			notify: (event) => {
				if (event.type === "auth_url") authUrl = event.url;
			},
			prompt: async (prompt) => {
				if (prompt.type === "select") {
					selections.push(prompt);
					return "copy_code";
				}
				assert.equal(prompt.type, "manual_code");
				return `copied-code#${new URL(authUrl).searchParams.get("state")}`;
			},
		});
		assert.equal(credential.access, "access-token");
		assert.equal(credential.refresh, "refresh-token");
		assert.equal(
			new URL(authUrl).searchParams.get("redirect_uri"),
			"https://platform.claude.com/oauth/code/callback",
		);
		assert.equal(exchange.mock.calls.length, 1);
		assert.deepEqual(selections, [
			{
				type: "select",
				message: "Select Anthropic login method:",
				options: [
					{ id: "browser", label: "Browser login (default)" },
					{ id: "copy_code", label: "Copy code login (headless)" },
				],
			},
		]);
	});

	it("cancels without exchanging tokens when method selection is cancelled (#10194)", async () => {
		const exchange = vi.fn();
		vi.stubGlobal("fetch", exchange);
		await assert.rejects(
			anthropicOAuth.login({
				signal: neverAbortedSignal,
				notify: () => {},
				prompt: async () => {
					throw new Error("Login cancelled");
				},
			}),
			/Login cancelled/,
		);
		assert.equal(exchange.mock.calls.length, 0);
	});

	for (const [input, error] of [
		["copied-code#wrong-state", /OAuth state mismatch/],
		["", /Missing authorization code/],
	] as const) {
		it(`rejects invalid copy code input ${JSON.stringify(input)} (#10194)`, async () => {
			const exchange = vi.fn();
			vi.stubGlobal("fetch", exchange);
			await assert.rejects(
				anthropicOAuth.login({
					signal: neverAbortedSignal,
					notify: () => {},
					prompt: async (prompt) => (prompt.type === "select" ? "copy_code" : input),
				}),
				error,
			);
			assert.equal(exchange.mock.calls.length, 0);
		});
	}

	it("completes browser callback login and shows the sign-in page (#10194)", async () => {
		const nativeFetch = globalThis.fetch;
		let exchangedCode: string | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: unknown, init?: RequestInit) => {
				if (getUrl(input) !== "https://platform.claude.com/v1/oauth/token")
					return nativeFetch(input as string, init);
				exchangedCode = getJsonBody(init).code;
				return jsonResponse({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
			}),
		);
		let callbackPage: Promise<Response> | undefined;
		const credential = await anthropicOAuth.login({
			signal: neverAbortedSignal,
			notify: (event) => {
				if (event.type !== "auth_url") return;
				const params = new URL(event.url).searchParams;
				const callbackUrl = new URL(params.get("redirect_uri")!);
				callbackUrl.hostname = "127.0.0.1";
				callbackUrl.search = new URLSearchParams({
					code: "browser-code",
					state: params.get("state") ?? "",
				}).toString();
				callbackPage = nativeFetch(callbackUrl);
			},
			prompt: (prompt) =>
				prompt.type === "select"
					? Promise.resolve("browser")
					: new Promise((_resolve, reject) => {
							prompt.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
						}),
		});
		assert.equal(credential.access, "access");
		assert.equal(exchangedCode, "browser-code");
		const response = await callbackPage;
		assert.equal(response?.status, 200);
		assert.match(await response!.text(), /Signed in to Anthropic\./);
	});

	/** Complete a browser login and require that its callback did not use the preferred port. */
	async function loginThroughFallbackPort(): Promise<void> {
		const nativeFetch = globalThis.fetch;
		let exchangedRedirectUri: string | undefined;
		vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
			if (getUrl(input) !== "https://platform.claude.com/v1/oauth/token") return nativeFetch(input, init);
			exchangedRedirectUri = getJsonBody(init).redirect_uri;
			return jsonResponse({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
		});
		let redirectUri = "";
		let callbackPage: Promise<Response> | undefined;
		const credential = await anthropicOAuth.login({
			signal: neverAbortedSignal,
			notify: (event) => {
				if (event.type !== "auth_url") return;
				const params = new URL(event.url).searchParams;
				redirectUri = params.get("redirect_uri") ?? "";
				const callbackUrl = new URL(redirectUri);
				assert.equal(callbackUrl.hostname, "localhost");
				assert.equal(callbackUrl.pathname, "/callback");
				assert.notEqual(callbackUrl.port, "53692");
				callbackUrl.hostname = "127.0.0.1";
				callbackUrl.search = new URLSearchParams({
					code: "browser-code",
					state: params.get("state") ?? "",
				}).toString();
				callbackPage = nativeFetch(callbackUrl);
			},
			prompt: (prompt) => {
				if (prompt.type === "select") return Promise.resolve("browser");
				assert.equal(prompt.type, "manual_code");
				assert.equal(prompt.placeholder, redirectUri);
				return new Promise((_resolve, reject) => {
					prompt.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				});
			},
		});
		assert.equal(credential.access, "access");
		assert.equal(exchangedRedirectUri, redirectUri);
		assert.equal((await callbackPage)?.status, 200);
	}

	it("falls back to a free callback port when the preferred port cannot be bound (#10571)", async () => {
		const blocker = createServer();
		await new Promise<void>((resolve, reject) => {
			blocker.once("error", (error: NodeJS.ErrnoException) => {
				// Either another listener holds the port, or the OS refuses it outright:
				// Windows reserves excluded port ranges (`netsh int ipv4 show
				// excludedportrange`) that fail every bind with EACCES. Both leave the
				// preferred port unbindable, which is the precondition under test.
				if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve();
				else reject(error);
			});
			blocker.listen(53692, "127.0.0.1", resolve);
		});
		try {
			await loginThroughFallbackPort();
		} finally {
			await new Promise<void>((resolve) => blocker.close(() => resolve()));
		}
	});

	it("falls back to a free callback port when Windows refuses the preferred port with EACCES", async () => {
		// Model a Windows excluded port range: every bind of the preferred port fails
		// with EACCES rather than EADDRINUSE.
		const listen = Server.prototype.listen;
		const refusePreferredPort = vi
			.spyOn(Server.prototype, "listen")
			.mockImplementation(function (this: Server, ...args: Parameters<Server["listen"]>) {
				if (args[0] !== 53692) return listen.apply(this, args);
				const refusal = Object.assign(new Error("listen EACCES: permission denied 127.0.0.1:53692"), {
					code: "EACCES",
					syscall: "listen",
				});
				process.nextTick(() => this.emit("error", refusal));
				return this;
			});
		try {
			await loginThroughFallbackPort();
			assert.ok(refusePreferredPort.mock.calls.some(([port]) => port === 53692));
		} finally {
			refusePreferredPort.mockRestore();
		}
	});
});
