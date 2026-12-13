/**
 * Anthropic OAuth flow (Claude Pro/Max)
 *
 * NOTE: This module uses Node.js http.createServer for the OAuth callback server.
 * It is only intended for CLI use, not browser environments.
 */

import { getAtomicEnvValue } from "../../utils/provider-env.ts";
import {
	isPermanentRefreshRejection,
	OAuthRefreshRejectedError,
	parseOAuthErrorBody,
} from "../oauth-refresh-errors.ts";
import type { OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "../types.ts";
import { startOAuthCallbackServer, waitForCallbackOrManualInput } from "./callback-server.ts";
import { generatePKCE } from "./pkce.ts";
import { oauthTokenExpiry, refreshedOAuthCredential } from "./token-response.ts";

const decode = (s: string) => atob(s);
const CLIENT_ID = decode("OWQxYzI1MGEtZTYxYi00NGQ5LTg4ZWQtNTk0NGQxOTYyZjVl");
const AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const CALLBACK_HOST = getAtomicEnvValue("OAUTH_CALLBACK_HOST") || "127.0.0.1";
const CALLBACK_PORT = 53692;
const CALLBACK_PATH = "/callback";
/** Login gives up on a stalled authorization-code exchange; a refresh exchange is never cut off (it may have rotated). */
const AUTHORIZATION_CODE_EXCHANGE_TIMEOUT_MS = 30_000;
const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`;
const COPY_CODE_REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
const ANTHROPIC_BROWSER_LOGIN_METHOD = "browser";
const ANTHROPIC_COPY_CODE_LOGIN_METHOD = "copy_code";
/** Tokens count as expired this long before Anthropic says they do. */
const EXPIRY_SKEW_MS = 5 * 60 * 1000;
const SETUP_TOKEN_SCOPE = "user:inference";
const SETUP_TOKEN_LIFETIME_SECONDS = 31_536_000;
const SCOPES =
	"org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The Claude account a token belongs to, when a token response names it. Usage is shared per account. */
interface ClaudeAccountIdentity {
	accountUuid: string;
	organizationUuid: string;
}

function uuidOf(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || !("uuid" in value)) return undefined;
	return typeof value.uuid === "string" && UUID.test(value.uuid) ? value.uuid.toLowerCase() : undefined;
}

function accountIdentity(response: { account?: unknown; organization?: unknown }): ClaudeAccountIdentity | undefined {
	const accountUuid = uuidOf(response.account);
	const organizationUuid = uuidOf(response.organization);
	return accountUuid && organizationUuid ? { accountUuid, organizationUuid } : undefined;
}

function storedAccountIdentity(credential: OAuthCredential): ClaudeAccountIdentity | undefined {
	const { accountUuid, organizationUuid } = credential;
	return typeof accountUuid === "string" && typeof organizationUuid === "string"
		? { accountUuid, organizationUuid }
		: undefined;
}

function parseAuthorizationInput(input: string): { code?: string; state?: string } {
	const value = input.trim();
	if (!value) return {};

	try {
		const url = new URL(value);
		return {
			code: url.searchParams.get("code") ?? undefined,
			state: url.searchParams.get("state") ?? undefined,
		};
	} catch {
		// not a URL
	}

	if (value.includes("#")) {
		const [code, state] = value.split("#", 2);
		return { code, state };
	}

	if (value.includes("code=")) {
		const params = new URLSearchParams(value);
		return {
			code: params.get("code") ?? undefined,
			state: params.get("state") ?? undefined,
		};
	}

	return { code: value };
}

function parseSetupAuthorizationCode(input: string, redirectUri: string, state: string): string | undefined {
	const value = input.trim();
	const prefix = `${redirectUri}?`;
	let code: string | null;
	if (value.startsWith(prefix)) {
		const query = value.slice(prefix.length);
		if (/[#?\s]/.test(query) || query.split("&").length !== 2) return undefined;
		const params = new URLSearchParams(query);
		if (params.get("state") !== state) return undefined;
		code = params.get("code");
	} else {
		const parts = value.split("#");
		if (parts.length !== 2 || parts[1] !== state) return undefined;
		code = parts[0];
	}
	return code && /^[A-Za-z0-9._~+/-]+=*$/.test(code) ? code : undefined;
}

function formatErrorDetails(error: unknown): string {
	if (error instanceof Error) {
		const details: string[] = [`${error.name}: ${error.message}`];
		const errorWithCode = error as Error & { code?: string; errno?: number | string; cause?: unknown };
		if (errorWithCode.code) details.push(`code=${errorWithCode.code}`);
		if (typeof errorWithCode.errno !== "undefined") details.push(`errno=${String(errorWithCode.errno)}`);
		if (typeof error.cause !== "undefined") {
			details.push(`cause=${formatErrorDetails(error.cause)}`);
		}
		if (error.stack) {
			details.push(`stack=${error.stack}`);
		}
		return details.join("; ");
	}
	return String(error);
}

async function postJson(
	url: string,
	body: Record<string, string | number>,
	signal: AbortSignal,
	redirect: "follow" | "error" = "follow",
): Promise<string> {
	const response = await fetch(url, {
		method: "POST",
		redirect,
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json",
		},
		body: JSON.stringify(body),
		signal,
	});

	const responseBody = await response.text();

	if (!response.ok) {
		if (body.grant_type === "refresh_token" && typeof body.refresh_token === "string") {
			const rejection = { status: response.status, ...parseOAuthErrorBody(responseBody) };
			if (isPermanentRefreshRejection(rejection)) {
				throw new OAuthRefreshRejectedError(`Anthropic token refresh failed (HTTP ${response.status})`, rejection, [
					body.refresh_token,
				]);
			}
		}
		throw new Error(`HTTP request failed. status=${response.status}; url=${url}; body=${responseBody}`);
	}

	return responseBody;
}

interface AuthorizationCode {
	code: string;
	state: string;
	verifier: string;
	redirectUri: string;
}

function postAuthorizationCode(
	auth: AuthorizationCode,
	signal: AbortSignal,
	purpose: "login" | "setup-token",
): Promise<string> {
	return postJson(
		TOKEN_URL,
		{
			grant_type: "authorization_code",
			client_id: CLIENT_ID,
			code: auth.code,
			state: auth.state,
			redirect_uri: auth.redirectUri,
			code_verifier: auth.verifier,
			...(purpose === "setup-token" ? { expires_in: SETUP_TOKEN_LIFETIME_SECONDS } : {}),
		},
		AbortSignal.any([signal, AbortSignal.timeout(AUTHORIZATION_CODE_EXCHANGE_TIMEOUT_MS)]),
		purpose === "setup-token" ? "error" : "follow",
	);
}

async function exchangeAuthorizationCode(auth: AuthorizationCode, signal: AbortSignal): Promise<OAuthCredential> {
	let responseBody: string;
	try {
		responseBody = await postAuthorizationCode(auth, signal, "login");
	} catch (error) {
		throw new Error(
			`Token exchange request failed. url=${TOKEN_URL}; redirect_uri=${auth.redirectUri}; response_type=authorization_code; details=${formatErrorDetails(error)}`,
		);
	}

	let tokenData: {
		access_token: string;
		refresh_token: string;
		expires_in: number;
		account?: unknown;
		organization?: unknown;
	};
	try {
		tokenData = JSON.parse(responseBody) as typeof tokenData;
	} catch (error) {
		throw new Error(
			`Token exchange returned invalid JSON. url=${TOKEN_URL}; body=${responseBody}; details=${formatErrorDetails(error)}`,
		);
	}

	return {
		type: "oauth",
		refresh: tokenData.refresh_token,
		access: tokenData.access_token,
		expires: oauthTokenExpiry(tokenData.access_token, tokenData.expires_in, EXPIRY_SKEW_MS),
		...accountIdentity(tokenData),
	};
}

async function authorizeInBrowser(
	interaction: ProviderAuthInteraction,
	purpose: "login" | "setup-token",
): Promise<AuthorizationCode> {
	const { verifier, challenge } = await generatePKCE();
	const state = purpose === "setup-token" ? crypto.randomUUID() : verifier;
	const startCallbackServer = (port: number) =>
		startOAuthCallbackServer({
			providerName: "Anthropic",
			host: CALLBACK_HOST,
			port,
			path: CALLBACK_PATH,
			redirectHost: "localhost",
			state,
			complete: async (code) => code,
			authorizationOnly: purpose === "setup-token",
			signal: interaction.signal,
		});
	const callback = await startCallbackServer(CALLBACK_PORT)
		.catch(() => startCallbackServer(0))
		.catch(() => undefined);
	const redirectUri = callback?.redirectUri ?? REDIRECT_URI;

	try {
		interaction.signal.throwIfAborted();
		const authParams = new URLSearchParams({
			code: "true",
			client_id: CLIENT_ID,
			response_type: "code",
			redirect_uri: redirectUri,
			scope: purpose === "setup-token" ? SETUP_TOKEN_SCOPE : SCOPES,
			code_challenge: challenge,
			code_challenge_method: "S256",
			state,
		});
		interaction.notify({
			type: "auth_url",
			url: `${AUTHORIZE_URL}?${authParams.toString()}`,
			instructions:
				"Complete login in your browser. If the browser is on another machine, paste the final redirect URL here.",
		});

		const result = await waitForCallbackOrManualInput(interaction, callback, {
			message:
				purpose === "setup-token"
					? "Approve the request in your browser, or paste the final redirect URL or code#state here:"
					: "Complete login in your browser, or paste the authorization code / redirect URL here:",
			placeholder: redirectUri,
		});
		let code: string | undefined;
		if (result.type === "callback") {
			code = result.value;
		} else if (purpose === "setup-token") {
			code = parseSetupAuthorizationCode(result.input, redirectUri, state);
		} else {
			const parsed = parseAuthorizationInput(result.input);
			if (parsed.state && parsed.state !== state) throw new Error("OAuth state mismatch");
			code = parsed.code;
		}

		if (!code) throw new Error("Missing authorization code");
		interaction.notify({ type: "progress", message: "Exchanging authorization code for tokens..." });
		return { code, state, verifier, redirectUri };
	} finally {
		callback?.close();
	}
}

export async function requestAnthropicSetupToken(interaction: ProviderAuthInteraction): Promise<string> {
	const { signal } = interaction;
	let grant: Record<string, unknown> | null;
	try {
		const auth = await authorizeInBrowser(interaction, "setup-token");
		signal.throwIfAborted();
		const response = await postAuthorizationCode(auth, signal, "setup-token");
		signal.throwIfAborted();
		grant = JSON.parse(response);
	} catch {
		if (signal.aborted) throw new Error("Anthropic setup token request cancelled.");
		throw new Error("Anthropic setup token exchange failed.");
	}
	if (
		typeof grant?.access_token !== "string" ||
		!/^[A-Za-z0-9._~+/-]+=*$/.test(grant.access_token) ||
		grant.error !== undefined ||
		(grant.token_type !== undefined &&
			(typeof grant.token_type !== "string" || grant.token_type.toLowerCase() !== "bearer")) ||
		(grant.scope !== undefined && grant.scope !== SETUP_TOKEN_SCOPE) ||
		(grant.expires_in !== undefined && grant.expires_in !== SETUP_TOKEN_LIFETIME_SECONDS)
	) {
		throw new Error("Invalid Anthropic setup token response.");
	}
	return grant.access_token;
}

async function loginAnthropicCopyCode(interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
	const { verifier, challenge } = await generatePKCE();
	const authParams = new URLSearchParams({
		code: "true",
		client_id: CLIENT_ID,
		response_type: "code",
		redirect_uri: COPY_CODE_REDIRECT_URI,
		scope: SCOPES,
		code_challenge: challenge,
		code_challenge_method: "S256",
		state: verifier,
	});
	interaction.notify({
		type: "auth_url",
		url: `${AUTHORIZE_URL}?${authParams.toString()}`,
		instructions: "Complete login in your browser, then copy the code Anthropic shows and paste it here.",
	});

	const input = await interaction.prompt({
		type: "manual_code",
		message: "Paste the code Anthropic shows after you sign in:",
		placeholder: "code#state",
		signal: interaction.signal,
	});
	const parsed = parseAuthorizationInput(input);
	if (parsed.state && parsed.state !== verifier) throw new Error("OAuth state mismatch");
	if (!parsed.code) throw new Error("Missing authorization code");
	interaction.notify({ type: "progress", message: "Exchanging authorization code for tokens..." });
	return exchangeAuthorizationCode(
		{ code: parsed.code, state: parsed.state ?? verifier, verifier, redirectUri: COPY_CODE_REDIRECT_URI },
		interaction.signal,
	);
}

/**
 * Refresh Anthropic OAuth token
 */
async function refreshAnthropicToken(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
	const refreshToken = credential.refresh;
	let responseBody: string;
	try {
		responseBody = await postJson(
			TOKEN_URL,
			{
				grant_type: "refresh_token",
				client_id: CLIENT_ID,
				refresh_token: refreshToken,
			},
			signal,
		);
	} catch (error) {
		if (error instanceof OAuthRefreshRejectedError) throw error;
		throw new Error(`Anthropic token refresh request failed. url=${TOKEN_URL}; details=${formatErrorDetails(error)}`);
	}

	let data: {
		access_token: string;
		refresh_token?: string;
		expires_in?: number;
		scope?: string;
		account?: unknown;
		organization?: unknown;
	};
	try {
		data = JSON.parse(responseBody) as typeof data;
	} catch (error) {
		throw new Error(
			`Anthropic token refresh returned invalid JSON. url=${TOKEN_URL}; body=${responseBody}; details=${formatErrorDetails(error)}`,
		);
	}

	return {
		...refreshedOAuthCredential(data.access_token, data, refreshToken, EXPIRY_SKEW_MS),
		...(accountIdentity(data) ?? storedAccountIdentity(credential)),
	};
}

export const anthropicOAuth: OAuthAuth = {
	name: "Anthropic (Claude Pro/Max)",
	usesCallbackServer: true,
	isSubscription: true,

	async login(interaction) {
		const method = await interaction.prompt({
			type: "select",
			message: "Select Anthropic login method:",
			options: [
				{ id: ANTHROPIC_BROWSER_LOGIN_METHOD, label: "Browser login (default)" },
				{ id: ANTHROPIC_COPY_CODE_LOGIN_METHOD, label: "Copy code login (headless)" },
			],
		});

		if (method === ANTHROPIC_COPY_CODE_LOGIN_METHOD) {
			return loginAnthropicCopyCode(interaction);
		}
		if (method !== ANTHROPIC_BROWSER_LOGIN_METHOD) {
			throw new Error(`Unknown Anthropic login method: ${method}`);
		}

		return exchangeAuthorizationCode(await authorizeInBrowser(interaction, "login"), interaction.signal);
	},

	refresh: (credential, signal) => refreshAnthropicToken(credential, signal),

	async toAuth(credential) {
		return { apiKey: credential.access };
	},
};
