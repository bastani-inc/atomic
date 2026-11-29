import type { Credential } from "@bastani/atomic-ai";
import type { AuthStatus } from "./provider-composer-internal.ts";
import { resolveStaticConfigValue, resolveTemplateConfigValue } from "./resolve-config-value.ts";

export type TokenUsageKind = "copilot" | "kimi" | "zai" | "zai-cn";

export const TOKEN_USAGE_ENV_VARS: Readonly<Record<TokenUsageKind, string>> = {
	copilot: "COPILOT_GITHUB_TOKEN",
	kimi: "KIMI_API_KEY",
	zai: "ZAI_API_KEY",
	"zai-cn": "ZAI_CODING_CN_API_KEY",
};

export type TokenUsageAuth =
	| { kind: "ready"; endpointKind: TokenUsageKind; token: string; identityToken?: string }
	| { kind: "unavailable"; reason: "no_subscription" | "sign_in_again"; suppressStored: boolean };

export function isTokenUsageKind(kind: string | undefined): kind is TokenUsageKind {
	return kind === "copilot" || kind === "kimi" || kind === "zai" || kind === "zai-cn";
}

export function isCopilotRawToken(value: string | undefined): value is string {
	const trimmed = value?.trim();
	return (
		typeof trimmed === "string" &&
		trimmed.length > 0 &&
		!trimmed.split(";").some((segment) => segment.trim().startsWith("tid="))
	);
}

export function isStaticStoredApiKey(key: string | undefined): key is string {
	return typeof key === "string" && resolveStaticConfigValue(key) !== undefined;
}

function parseStrictHttpsUrl(value: string, rootOnly: boolean): URL | undefined {
	if (!/^https:\/\//i.test(value)) return undefined;
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return undefined;
		if (url.search !== "" || url.hash !== "") return undefined;
		if (rootOnly && url.pathname !== "/") return undefined;
		return url;
	} catch {
		return undefined;
	}
}

export function isGitHubComServerUrl(serverUrl: string | undefined): boolean {
	const trimmed = serverUrl?.trim();
	if (!trimmed) return true;
	const url = parseStrictHttpsUrl(trimmed.replace(/\/+$/u, ""), true);
	return url !== undefined && url.hostname.toLowerCase() === "github.com";
}

export function isGitHubComCopilotBaseUrl(baseUrl: string | undefined): boolean {
	const trimmed = baseUrl?.trim();
	if (!trimmed) return true;
	const url = parseStrictHttpsUrl(trimmed.replace(/\/+$/u, ""), true);
	if (!url) return false;
	const host = url.hostname.toLowerCase();
	return (
		host === "api.githubcopilot.com" ||
		(host.endsWith(".githubcopilot.com") && host.length > ".githubcopilot.com".length)
	);
}

export function isCopilotRawTokenUsageHostAllowed(
	baseUrl: string | undefined,
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	return (
		isGitHubComCopilotBaseUrl(env.COPILOT_API_TARGET) &&
		isGitHubComCopilotBaseUrl(env.GITHUB_COPILOT_BASE_URL) &&
		isGitHubComServerUrl(env.GITHUB_SERVER_URL) &&
		isGitHubComCopilotBaseUrl(baseUrl)
	);
}

export function isCopilotOAuthUsageHostAllowed(
	credential: Credential | undefined,
	configuredBaseUrl: string | undefined,
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	if (isCopilotEnterpriseOAuth(credential)) return false;
	return (
		isGitHubComCopilotBaseUrl(env.COPILOT_API_TARGET) &&
		isGitHubComCopilotBaseUrl(env.GITHUB_COPILOT_BASE_URL) &&
		isGitHubComCopilotBaseUrl(configuredBaseUrl)
	);
}

export function isKimiCodingUsageHostAllowed(baseUrl: string | undefined): boolean {
	const trimmed = baseUrl?.trim();
	if (!trimmed) return true;
	const url = parseStrictHttpsUrl(trimmed, false);
	return url !== undefined && url.hostname.toLowerCase() === "api.kimi.com";
}

export function resolveZaiUsageEndpointKind(
	kind: "zai" | "zai-cn",
	baseUrl: string | undefined,
): "zai" | "zai-cn" | undefined {
	const trimmed = baseUrl?.trim();
	if (!trimmed) return kind;
	const url = parseStrictHttpsUrl(trimmed, false);
	if (!url) return undefined;
	const host = url.hostname.toLowerCase();
	if (host === "api.z.ai") return "zai";
	if (host === "open.bigmodel.cn" || host === "bigmodel.cn") return "zai-cn";
	return undefined;
}

export function resolveTokenUsageEndpointKind(
	kind: TokenUsageKind,
	baseUrl: string | undefined,
	env: Readonly<Record<string, string | undefined>> = process.env,
): TokenUsageKind | undefined {
	if (kind === "copilot") return isCopilotRawTokenUsageHostAllowed(baseUrl, env) ? "copilot" : undefined;
	if (kind === "kimi") return isKimiCodingUsageHostAllowed(baseUrl) ? "kimi" : undefined;
	return resolveZaiUsageEndpointKind(kind, baseUrl);
}

export function isCopilotEnterpriseOAuth(credential: Credential | undefined): boolean {
	return (
		credential?.type === "oauth" &&
		typeof credential.enterpriseUrl === "string" &&
		credential.enterpriseUrl.trim().length > 0
	);
}

export function didTokenUsageCredentialSwitch(
	initial: Credential | undefined,
	latest: Credential | undefined,
): boolean {
	if (!initial) return false;
	if (!latest || latest.type !== initial.type) return true;
	if (initial.usageObservationId && latest.usageObservationId !== initial.usageObservationId) return true;
	if (initial.type === "api_key" && latest.type === "api_key") {
		if (initial.key === latest.key) return false;
		const initialResolved = initial.key === undefined ? undefined : resolveStaticConfigValue(initial.key);
		if (initialResolved === undefined) return true;
		const latestResolved =
			latest.key === undefined ? undefined : (resolveStaticConfigValue(latest.key) ?? latest.key);
		return initialResolved !== latestResolved;
	}
	if (initial.type === "oauth" && latest.type === "oauth") {
		if (initial.enterpriseUrl !== latest.enterpriseUrl) return true;
		if (initial.refresh !== latest.refresh) return true;
		return false;
	}
	return false;
}

export function isTokenUsageLocallyUnavailable(input: {
	kind: TokenUsageKind;
	credential: Credential | undefined;
	storedType: Credential["type"] | undefined;
	statusSource: AuthStatus["source"];
	statusLabel: string | undefined;
	baseUrl: string | undefined;
	configuredBaseUrl: string | undefined;
	env: Readonly<Record<string, string | undefined>>;
}): boolean {
	const { kind, credential, storedType, statusSource, statusLabel, baseUrl, configuredBaseUrl, env } = input;
	if (credential?.type === "oauth" || (statusSource === "stored" && storedType === "oauth")) {
		if (kind === "copilot") {
			if (!isCopilotOAuthUsageHostAllowed(credential, configuredBaseUrl, env)) return true;
			if (credential?.type === "oauth") {
				const refresh = credential.refresh.trim();
				if (refresh && !isCopilotRawToken(refresh)) return true;
			}
			return false;
		}
		if (kind === "kimi") return !isKimiCodingUsageHostAllowed(baseUrl);
		return resolveZaiUsageEndpointKind(kind, baseUrl) === undefined;
	}
	if (resolveTokenUsageEndpointKind(kind, baseUrl, env) === undefined) return true;
	if (kind === "copilot") {
		if (credential?.type === "api_key" && credential.key !== undefined) {
			const resolved = resolveTemplateConfigValue(credential.key, credential.env)?.trim();
			if (resolved && !isCopilotRawToken(resolved)) return true;
		}
		if (statusSource === "environment" && statusLabel === TOKEN_USAGE_ENV_VARS.copilot) {
			const trimmed = env.COPILOT_GITHUB_TOKEN?.trim();
			if (trimmed && !isCopilotRawToken(trimmed)) return true;
		}
	}
	return false;
}

export function resolveTokenUsageAuth(input: {
	kind: TokenUsageKind;
	credential: Credential | undefined;
	statusSource: AuthStatus["source"];
	statusLabel: string | undefined;
	baseUrl: string | undefined;
	configuredBaseUrl: string | undefined;
	env: Readonly<Record<string, string | undefined>>;
}): TokenUsageAuth {
	const { kind, credential, statusSource, statusLabel, baseUrl, configuredBaseUrl, env } = input;
	if (credential?.type === "oauth") {
		if (kind === "copilot") {
			if (!isCopilotOAuthUsageHostAllowed(credential, configuredBaseUrl, env)) {
				return { kind: "unavailable", reason: "no_subscription", suppressStored: true };
			}
			const refresh = credential.refresh.trim();
			if (!refresh) return { kind: "unavailable", reason: "sign_in_again", suppressStored: false };
			if (!isCopilotRawToken(refresh)) {
				return { kind: "unavailable", reason: "no_subscription", suppressStored: true };
			}
			return { kind: "ready", endpointKind: "copilot", token: refresh, identityToken: credential.access };
		}
		if (kind === "kimi" && !isKimiCodingUsageHostAllowed(baseUrl)) {
			return { kind: "unavailable", reason: "no_subscription", suppressStored: true };
		}
		if (kind === "zai" || kind === "zai-cn") {
			const endpointKind = resolveZaiUsageEndpointKind(kind, baseUrl);
			if (!endpointKind) return { kind: "unavailable", reason: "no_subscription", suppressStored: true };
			const access = credential.access.trim();
			if (!access) return { kind: "unavailable", reason: "sign_in_again", suppressStored: false };
			return { kind: "ready", endpointKind, token: access, identityToken: credential.access };
		}
		const access = credential.access.trim();
		if (!access) return { kind: "unavailable", reason: "sign_in_again", suppressStored: false };
		return { kind: "ready", endpointKind: kind, token: access, identityToken: credential.access };
	}
	const endpointKind = resolveTokenUsageEndpointKind(kind, baseUrl, env);
	if (credential?.type === "api_key") {
		if (!endpointKind) return { kind: "unavailable", reason: "no_subscription", suppressStored: true };
		const raw = credential.key;
		const trimmed = raw?.trim();
		if (!trimmed) return { kind: "unavailable", reason: "sign_in_again", suppressStored: false };
		if (kind === "copilot" && !isCopilotRawToken(trimmed)) {
			return { kind: "unavailable", reason: "no_subscription", suppressStored: true };
		}
		return { kind: "ready", endpointKind, token: trimmed, identityToken: raw };
	}
	const envVar = TOKEN_USAGE_ENV_VARS[kind];
	if (statusSource === "environment" && statusLabel === envVar) {
		if (!endpointKind) return { kind: "unavailable", reason: "no_subscription", suppressStored: true };
		const trimmed = env[envVar]?.trim();
		if (!trimmed) return { kind: "unavailable", reason: "sign_in_again", suppressStored: false };
		if (kind === "copilot" && !isCopilotRawToken(trimmed)) {
			return { kind: "unavailable", reason: "no_subscription", suppressStored: true };
		}
		return { kind: "ready", endpointKind, token: trimmed };
	}
	return { kind: "unavailable", reason: "sign_in_again", suppressStored: false };
}
