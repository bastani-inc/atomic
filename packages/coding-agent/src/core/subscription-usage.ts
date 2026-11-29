import { normalizeProviderId } from "@bastani/atomic-ai";
import { withProviderTimeout } from "@bastani/atomic-ai/utils/provider-waits/timeout";
import { raceWithAbortSignal } from "../utils/abort.js";
import type { ModelRuntime } from "./model-runtime.js";
import { isOfflineModeEnabled } from "./package-manager-env.ts";
import { codexAccountId } from "./provider-account.ts";
import type { AuthStatus } from "./provider-composer-internal.js";
import {
	type StoredUsage,
	type UsageObservationStore,
	usageObservationStore,
} from "./storage/session/usage-observations.js";
import { readSubscriptionCredential } from "./subscription-usage-credential.js";
import {
	fetchSubscriptionUsage,
	type UsageDetails,
	type UsageFailure,
	type UsageFetchResult,
	type UsageIssue,
	type UsageUnavailable,
} from "./subscription-usage-endpoints.js";
import { readUsageAccountKey, type UsageProvider, usageCredentialToken } from "./subscription-usage-identity.js";
import {
	observedOpenAiDirectUsage,
	observedSubscriptionUsage,
	subscriptionBearer,
	subscriptionCredentialKey,
} from "./subscription-usage-observations.js";
import {
	didTokenUsageCredentialSwitch,
	isTokenUsageKind,
	isTokenUsageLocallyUnavailable,
	resolveTokenUsageAuth,
	resolveTokenUsageEndpointKind,
	TOKEN_USAGE_ENV_VARS,
} from "./subscription-usage-token-auth.js";

const USAGE_TIMEOUT_MS = 5_000;
const CACHE_MS = 60_000;
const OBSERVATION_WAIT_MS = 1_000;
const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
const usageProviders: Readonly<Partial<Record<string, UsageProvider>>> = {
	anthropic: "claude",
	openai: "openai-direct",
	"openai-codex": "codex",
	xai: "xai",
	"github-copilot": "copilot",
	"kimi-coding": "kimi",
	zai: "zai",
	"zai-coding-cn": "zai-cn",
	openrouter: "openrouter",
};

type UnavailableReason = UsageUnavailable | "api_key" | "unsupported" | "offline" | "not_signed_in" | "not_observed";
export type SubscriptionUsageReason = UnavailableReason | UsageFailure;

export interface UsageAccount {
	provider: string;
	name: string;
	current: boolean;
}

type AccountUsageResult = UsageAccount &
	(
		| ({ status: "ready"; source: "live"; observedAt?: string } & UsageDetails)
		| ({
				status: "ready";
				source: "recent_response";
				observedAt?: string;
				reason: UsageIssue;
				message: string;
		  } & UsageDetails)
		| ({ status: "ready"; source: "last_request"; observedAt: string } & UsageDetails)
		| ({
				status: "ready";
				source: "stored";
				observedAt: string;
				reason?: SubscriptionUsageReason;
				message?: string;
		  } & UsageDetails)
		| { status: "unavailable"; reason: UnavailableReason; message: string; usageUrl?: string }
		| { status: "failed"; reason: UsageFailure; message: string }
	);
export type SubscriptionUsageAvailability = "available" | "unavailable";
export type AccountUsage = AccountUsageResult & { availability: SubscriptionUsageAvailability };
export type UsageRow = AccountUsage | (UsageAccount & { status: "loading" });

function hasFigures(details: UsageDetails): boolean {
	return Boolean(
		details.windows.length ||
			details.rateLimits?.length ||
			details.resetCredits !== undefined ||
			details.credits ||
			details.extraUsage ||
			details.creditCap ||
			details.unlimitedWindows?.length,
	);
}

function withAvailability(result: AccountUsageResult): AccountUsage {
	const available =
		result.status === "ready" ? hasFigures(result) : result.status === "unavailable" && result.reason === "api_key";
	return { ...result, availability: available ? "available" : "unavailable" };
}

export interface SubscriptionUsageReport {
	accounts: AccountUsage[];
}

export interface SubscriptionUsageOptions {
	/** Provider IDs to check, including aliases registered on the runtime. By default, checks all accounts. */
	accounts?: readonly string[];
	signal?: AbortSignal;
	/** Maximum age of a cached endpoint result. Defaults to 60 seconds; use 0 to force a live request. */
	maxAgeMs?: number;
}

interface AccountUsageOptions {
	signal?: AbortSignal;
	store?: UsageObservationStore;
	observedOnly?: boolean;
	maxAgeMs?: number;
	fetch?: typeof fetch;
	timeoutMs?: number;
}

function accountType(
	runtime: ModelRuntime,
	provider: string,
	refresh = true,
): {
	account: UsageAccount;
	subscription: boolean;
	kind?: UsageProvider;
	reason?: UnavailableReason;
	status: AuthStatus;
	storedType?: "api_key" | "oauth";
} {
	const registered = runtime.getProvider(provider);
	const status = runtime.getProviderAuthStatus(provider, { refresh });
	const source = runtime.getBuiltinAccountProvider(provider);
	const kind = source ? usageProviders[source] : undefined;
	const credential = runtime.getCredentialSnapshot(provider);
	const storedType = credential?.type ?? runtime.getStoredCredentialType(provider);
	const claudeToken =
		kind === "claude" &&
		((status.source === "stored" && credential?.type === "api_key" && credential.key?.startsWith("sk-ant-oat")) ||
			(status.source === "environment" && status.label === "ANTHROPIC_OAUTH_TOKEN"));
	const tokenEnvVar = isTokenUsageKind(kind) ? TOKEN_USAGE_ENV_VARS[kind] : undefined;
	const apiTokenSubscription =
		tokenEnvVar !== undefined &&
		((status.source === "stored" && storedType === "api_key") ||
			status.source === "runtime" ||
			(status.source === "environment" && status.label === tokenEnvVar));
	const oauth = status.source === "stored" && storedType === "oauth";
	const account = { provider, name: registered?.name ?? provider, current: false };
	const subscription =
		status.configured &&
		(claudeToken || apiTokenSubscription || (oauth && registered?.auth.oauth?.isSubscription === true));
	if (status.configured && (oauth || claudeToken || apiTokenSubscription)) {
		if (kind) return { account, subscription, kind, status, storedType };
		return { account, subscription, reason: "unsupported", status, storedType };
	}
	return { account, subscription, reason: status.configured ? "api_key" : "not_signed_in", status, storedType };
}

export async function listUsageAccounts(
	runtime: ModelRuntime,
	current?: string,
	signal?: AbortSignal,
	subscriptionsOnly = false,
): Promise<UsageRow[]> {
	const credentials = await runtime.listCredentials({ signal });
	const catalog = runtime.getProviders();
	// Synchronize the runtime once after reading storage, not once for each provider in the catalog.
	if (catalog[0]) runtime.getProviderAuthStatus(catalog[0].id);
	const providers = new Set([
		...credentials.map(({ providerId }) => providerId),
		...catalog
			.filter(({ id }) => runtime.getProviderAuthStatus(id, { refresh: false }).configured)
			.map(({ id }) => id),
	]);
	return [...providers]
		.flatMap((provider): UsageRow[] => {
			const { account, reason, subscription } = accountType(runtime, provider, false);
			if (subscriptionsOnly && !subscription) return [];
			account.current = !subscriptionsOnly && provider === current;
			return [
				reason
					? withAvailability({ ...account, status: "unavailable", reason, message: usageReason[reason] })
					: { ...account, status: "loading" },
			];
		})
		.sort(
			(a, b) =>
				Number(b.current) - Number(a.current) ||
				a.name.localeCompare(b.name) ||
				a.provider.localeCompare(b.provider),
		);
}

const cache = new Map<string, { observedAt: number; result: UsageFetchResult }>();
const RETAIN_CACHE_MS = 15 * 60_000;

export async function loadAccountUsage(
	runtime: ModelRuntime,
	provider: string,
	current?: string,
	options: AccountUsageOptions = {},
): Promise<AccountUsage> {
	return withAvailability(await resolveAccountUsage(runtime, provider, current, options));
}

async function resolveAccountUsage(
	runtime: ModelRuntime,
	provider: string,
	current: string | undefined,
	options: AccountUsageOptions,
): Promise<AccountUsageResult> {
	options.signal?.throwIfAborted();
	const { account, kind, reason, status, storedType } = accountType(runtime, provider);
	account.current = provider === current;
	if (!kind) {
		const unavailable = reason ?? "unsupported";
		return { ...account, status: "unavailable", reason: unavailable, message: usageReason[unavailable] };
	}
	const credential = runtime.getCredentialSnapshot(provider);
	const baseUrl = runtime.getProvider(provider)?.baseUrl;
	if (
		isTokenUsageKind(kind) &&
		isTokenUsageLocallyUnavailable({
			kind,
			credential,
			storedType,
			statusSource: status.source,
			statusLabel: status.label,
			baseUrl,
			env: process.env,
		})
	) {
		return { ...account, status: "unavailable", reason: "no_subscription", message: usageReason.no_subscription };
	}
	const storageKind: UsageProvider =
		isTokenUsageKind(kind) &&
		!(credential?.type === "oauth" || (status.source === "stored" && storedType === "oauth"))
			? (resolveTokenUsageEndpointKind(kind, baseUrl, process.env) ?? kind)
			: kind;
	const store = options.store ?? usageObservationStore(runtime);
	const attempt = <T>(operation: (signal: AbortSignal) => Promise<T>) =>
		withProviderTimeout(OBSERVATION_WAIT_MS, options.signal, operation, "Stored subscription usage").catch(
			() => undefined,
		);
	const fromStorage = store
		? attempt(async (signal) => {
				const key = await runtime[readUsageAccountKey](provider, storageKind, signal);
				return key ? store.read(key) : undefined;
			})
		: undefined;
	let token = credential
		? usageCredentialToken(credential)
		: kind === "claude"
			? process.env.ANTHROPIC_OAUTH_TOKEN
			: undefined;
	if (kind === "openai-direct" && !token) {
		const direct = await attempt((signal) => runtime[readSubscriptionCredential](provider, signal));
		if (direct?.type === "oauth") token = direct.access;
	}
	const offline = isOfflineModeEnabled();
	let suppressStored = false;
	let fetched: { observedAt: number; result: UsageFetchResult } | undefined;
	if (!options.observedOnly && !offline && kind !== "openai-direct") {
		try {
			fetched = await withProviderTimeout(
				options.timeoutMs ?? USAGE_TIMEOUT_MS,
				options.signal,
				async (signal) => {
					let identityToken: string | undefined;
					let fetchKind = kind;
					if (isTokenUsageKind(kind)) {
						const rawCredential = await runtime[readSubscriptionCredential](provider, signal);
						if (didTokenUsageCredentialSwitch(credential, rawCredential)) suppressStored = true;
						if (kind === "kimi" && rawCredential?.type === "oauth") {
							const auth = await runtime.getAuth(provider, { signal });
							token = auth && subscriptionBearer(auth.auth);
							identityToken = token;
						} else {
							const resolved = resolveTokenUsageAuth({
								kind,
								credential: rawCredential,
								statusSource: status.source,
								statusLabel: status.label,
								baseUrl: runtime.getProvider(provider)?.baseUrl,
								env: process.env,
							});
							if (resolved.kind !== "ready") {
								if (resolved.suppressStored) suppressStored = true;
								return {
									observedAt: Date.now(),
									result: { status: "unavailable", reason: resolved.reason },
								};
							}
							fetchKind = resolved.endpointKind;
							token = resolved.token;
							identityToken = resolved.identityToken;
						}
					} else {
						const auth = await runtime.getAuth(provider, { signal });
						token = auth && subscriptionBearer(auth.auth);
						identityToken = token;
					}
					if (!token)
						return { observedAt: Date.now(), result: { status: "unavailable", reason: "sign_in_again" } };
					signal.throwIfAborted();
					const cacheKey = subscriptionCredentialKey(fetchKind, token);
					const cached = cache.get(cacheKey);
					if (cached && Date.now() - cached.observedAt < Math.min(options.maxAgeMs ?? CACHE_MS, RETAIN_CACHE_MS))
						return cached;
					const current = runtime.getCredentialSnapshot(provider);
					if (
						fetchKind === "claude" &&
						current?.type === "oauth" &&
						Array.isArray(current.scopes) &&
						!current.scopes.includes("user:profile")
					) {
						return { observedAt: Date.now(), result: { status: "unavailable", reason: "needs_profile_scope" } };
					}
					const accountId =
						fetchKind === "codex"
							? (codexAccountId(token) ??
								(current?.type === "oauth" && typeof current.accountId === "string"
									? current.accountId
									: undefined))
							: undefined;
					const result = await fetchSubscriptionUsage(fetchKind, token, accountId, signal, options.fetch);
					const observedAt = Date.now();
					if (!signal.aborted) {
						for (const [id, entry] of cache)
							if (observedAt - entry.observedAt >= RETAIN_CACHE_MS) cache.delete(id);
						cache.set(cacheKey, { observedAt, result });
						if (store && identityToken && result.status === "ready" && hasFigures(result)) {
							const { status: _status, ...details } = result;
							await attempt(async (storeSignal) => {
								const key = await runtime[readUsageAccountKey](provider, fetchKind, storeSignal, identityToken);
								if (key) await store.write(key, { observedAt, details });
							});
						}
					}
					return { observedAt, result };
				},
				"Subscription usage",
			);
		} catch (error) {
			options.signal?.throwIfAborted();
			fetched = {
				observedAt: Date.now(),
				result: {
					status: "failed",
					reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "request_failed",
				},
			};
		}
	}
	const shared = suppressStored ? undefined : await fromStorage;
	options.signal?.throwIfAborted();
	const local = !token
		? undefined
		: kind === "openai-direct"
			? observedOpenAiDirectUsage(provider, token)
			: observedSubscriptionUsage(subscriptionCredentialKey(kind, token));
	const result = fetched?.result ?? {
		status: "unavailable" as const,
		reason: kind === "openai-direct" || options.observedOnly ? ("not_observed" as const) : ("offline" as const),
	};
	const fresh = result.status === "ready" && fetched && hasFigures(result) ? fetched.observedAt : -1;
	if (shared && shared.observedAt > fresh && (!local || shared.observedAt > local.observedAt)) {
		const check = fetched?.result;
		return {
			...account,
			...displayObservation(shared),
			status: "ready",
			source: "stored",
			...(check && check.status !== "ready" ? { reason: check.reason, message: usageReason[check.reason] } : {}),
		};
	}
	if (local && local.observedAt > fresh) {
		const details = displayObservation(local);
		if (kind === "openai-direct") return { ...account, ...details, status: "ready", source: "last_request" };
		if (result.status !== "ready" && result.reason !== "offline" && result.reason !== "not_observed") {
			return {
				...account,
				...details,
				status: "ready",
				source: "recent_response",
				reason: result.reason,
				message: usageReason[result.reason],
			};
		}
		return { ...account, ...details, status: "ready", source: "last_request" };
	}
	if (result.status === "ready") {
		const { status, ...details } = result;
		return {
			...account,
			...displayObservation({ observedAt: fetched!.observedAt, details }),
			status,
			source: "live",
		};
	}
	if (kind === "openai-direct") {
		return {
			...account,
			status: "unavailable",
			reason: "not_observed",
			message: `See usage in ChatGPT: ${CHATGPT_USAGE_URL}`,
			usageUrl: CHATGPT_USAGE_URL,
		};
	}
	return { ...account, ...result, message: usageReason[result.reason] };
}

function displayObservation(observation: StoredUsage): UsageDetails & { observedAt: string } {
	const details = structuredClone(observation.details);
	const now = Date.now();
	return {
		...details,
		windows: details.windows.map((window) =>
			window.resetsAt && Date.parse(window.resetsAt) <= now ? { ...window, usedPercent: 0, resetsAt: null } : window,
		),
		observedAt: new Date(observation.observedAt).toISOString(),
	};
}

export async function loadSubscriptionUsage(
	runtime: ModelRuntime,
	current?: string,
	options: SubscriptionUsageOptions &
		Pick<AccountUsageOptions, "store" | "observedOnly"> & { subscriptionsOnly?: boolean } = {},
): Promise<SubscriptionUsageReport> {
	const { accounts, signal } = options;
	signal?.throwIfAborted();
	if (accounts) {
		const providers = [...new Set(accounts.map(normalizeProviderId))];
		return {
			accounts: await Promise.all(
				providers.map((provider) => loadAccountUsage(runtime, provider, current, options)),
			),
		};
	}
	const listed = listUsageAccounts(runtime, current, signal, options.subscriptionsOnly);
	const rows = signal ? await raceWithAbortSignal(listed, signal) : await listed;
	return {
		accounts: await Promise.all(
			rows.map((row) =>
				row.status === "loading" ? loadAccountUsage(runtime, row.provider, current, options) : row,
			),
		),
	};
}

export const usageReason: Record<SubscriptionUsageReason, string> = {
	api_key: "API key: billed per token.",
	unsupported: "This provider does not report subscription usage.",
	not_signed_in: "No account is signed in for this provider.",
	not_observed: "No usage observed yet; usage appears after the next request.",
	offline: "Usage checks are off in offline mode.",
	no_subscription: "This account does not report subscription usage.",
	needs_profile_scope: "This login lacks usage access (user:profile). Sign in to Claude again without a setup token.",
	sign_in_again: "The provider rejected this login. Sign in again.",
	forbidden: "This login does not have access to subscription usage.",
	rate_limited: "The provider is limiting usage checks. Try again later.",
	http_error: "The provider’s usage service returned an error. Try again later.",
	timeout: "The usage request timed out.",
	malformed: "The provider returned usage data Atomic could not read.",
	request_failed: "Could not reach the provider’s usage service.",
};
