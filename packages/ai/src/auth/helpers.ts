import { memoizeAsync } from "../utils/memoize-async.js";
import type { ApiKeyAuth, OAuthAuth, OAuthCredential } from "./types.ts";

function resolveStoredKeyOrEnv(envVars: readonly string[]): ApiKeyAuth["resolve"] {
	return async ({ ctx, credential, signal }) => {
		signal.throwIfAborted();
		if (credential?.key) {
			return { auth: { apiKey: credential.key }, env: credential.env, source: "stored credential" };
		}
		for (const envVar of envVars) {
			const value = await ctx.env(envVar);
			signal.throwIfAborted();
			if (value) return { auth: { apiKey: value }, source: envVar };
		}
		return undefined;
	};
}

/**
 * Standard api-key auth: a stored credential key wins, otherwise the first
 * set env var resolves. Includes a `login` that prompts for the key.
 * Providers with non-standard resolution (provider env, ambient files, IAM)
 * write their own `ApiKeyAuth`.
 */
export function envApiKeyAuth(name: string, envVars: readonly string[]): ApiKeyAuth {
	return {
		name,
		login: async (interaction) => {
			interaction.signal.throwIfAborted();
			const key = await interaction.prompt({ type: "secret", message: `Enter ${name}` });
			interaction.signal.throwIfAborted();
			return { type: "api_key", key };
		},
		resolve: resolveStoredKeyOrEnv(envVars),
	};
}

/**
 * Api-key auth without a `login` of its own. It reuses the stored api key of
 * the first provider in `borrowCredentialsFrom` that has one, then falls back
 * to the first set env var.
 */
export function sharedApiKeyAuth(
	name: string,
	envVars: readonly string[],
	borrowCredentialsFrom: readonly string[],
): ApiKeyAuth {
	return { name, borrowCredentialsFrom, resolve: resolveStoredKeyOrEnv(envVars) };
}

/**
 * Wraps a dynamically imported `OAuthAuth` so provider definitions can
 * advertise OAuth without importing the implementation. The flow loads on
 * first `login`/`refresh`/`toAuth` call; callers keep Node-only flow code out
 * of bundles by loading through a bundler-opaque dynamic import (variable
 * specifier, see the bedrock lazy wrapper).
 */
export function lazyOAuth(input: {
	name: string;
	isSubscription?: boolean;
	loginLabel?: string;
	signedInLabel?: string;
	usesCallbackServer?: boolean;
	needsRefresh?: (credential: OAuthCredential) => boolean;
	load: () => Promise<OAuthAuth>;
}): OAuthAuth {
	const loaded = memoizeAsync(input.load);
	return {
		name: input.name,
		isSubscription: input.isSubscription,
		loginLabel: input.loginLabel,
		signedInLabel: input.signedInLabel,
		usesCallbackServer: input.usesCallbackServer,
		...(input.needsRefresh ? { needsRefresh: input.needsRefresh } : {}),
		login: async (interaction, options) => (await loaded()).login(interaction, options),
		refresh: async (credential, signal) => (await loaded()).refresh(credential, signal),
		toAuth: async (credential) => (await loaded()).toAuth(credential),
	};
}
