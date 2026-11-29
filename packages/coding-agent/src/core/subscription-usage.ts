import { normalizeProviderId } from "@bastani/atomic-ai";
import { withProviderTimeout } from "@bastani/atomic-ai/utils/provider-waits/timeout";
import { raceWithAbortSignal } from "../utils/abort.js";
import type { ModelRuntime } from "./model-runtime.js";
import { isOfflineModeEnabled } from "./package-manager-env.ts";
import { codexAccountId } from "./provider-account.ts";
import { readSubscriptionCredential } from "./subscription-usage-credential.js";
import {
	fetchSubscriptionUsage,
	type SubscriptionProvider,
	type UsageDetails,
	type UsageFailure,
	type UsageFetchResult,
	type UsageIssue,
	type UsageUnavailable,
} from "./subscription-usage-endpoints.js";
import {
	observedOpenAiDirectUsage,
	observedSubscriptionUsage,
	subscriptionBearer,
	subscriptionCredentialKey,
} from "./subscription-usage-observations.js";

const USAGE_TIMEOUT_MS = 5_000;
const CACHE_MS = 60_000;
type UsageProvider = SubscriptionProvider | "openai-direct";
const usageProviders: Readonly<Partial<Record<string, UsageProvider>>> = {
	anthropic: "claude",
	openai: "openai-direct",
	"openai-codex": "codex",
	xai: "xai",
	"github-copilot": "copilot",
	"kimi-coding": "kimi",
	openrouter: "openrouter",
};

type UnavailableReason = UsageUnavailable | "api_key" | "unsupported" | "offline" | "not_signed_in" | "not_observed";
export type SubscriptionUsageReason = UnavailableReason | UsageFailure;

export interface UsageAccount {
	provider: string;
	name: string;
	current: boolean;
}

export type AccountUsage = UsageAccount &
	(
		| ({ status: "ready"; source: "live" } & UsageDetails)
		| ({ status: "ready"; source: "recent_response"; reason: UsageIssue; message: string } & UsageDetails)
		| ({ status: "ready"; source: "last_request"; observedAt: string } & UsageDetails)
		| { status: "unavailable"; reason: UnavailableReason; message: string }
		| { status: "failed"; reason: UsageFailure; message: string }
	);
export type UsageRow = AccountUsage | (UsageAccount & { status: "loading" });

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
	observedOnly?: boolean;
	maxAgeMs?: number;
	fetch?: typeof fetch;
	timeoutMs?: number;
}

function accountType(
	runtime: ModelRuntime,
	provider: string,
	refresh = true,
): { account: UsageAccount; kind?: UsageProvider; reason?: UnavailableReason } {
	const account = { provider, name: runtime.getProvider(provider)?.name ?? provider, current: false };
	const status = runtime.getProviderAuthStatus(provider, { refresh });
	const source = runtime.getBuiltinAccountProvider(provider);
	const kind = source ? usageProviders[source] : undefined;
	const credential = runtime.getCredentialSnapshot(provider);
	const claudeToken =
		kind === "claude" &&
		((status.source === "stored" && credential?.type === "api_key" && credential.key?.startsWith("sk-ant-oat")) ||
			(status.source === "environment" && status.label === "ANTHROPIC_OAUTH_TOKEN"));
	if (
		status.configured &&
		((status.source === "stored" && (credential?.type ?? runtime.getStoredCredentialType(provider)) === "oauth") ||
			claudeToken)
	) {
		if (kind) return { account, kind };
		return { account, reason: "unsupported" };
	}
	return { account, reason: status.configured ? "api_key" : "not_signed_in" };
}

export async function listUsageAccounts(
	runtime: ModelRuntime,
	current?: string,
	signal?: AbortSignal,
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
		.map((provider): UsageRow => {
			const { account, reason } = accountType(runtime, provider, false);
			account.current = provider === current;
			return reason
				? { ...account, status: "unavailable", reason, message: usageReason[reason] }
				: { ...account, status: "loading" };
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
	options.signal?.throwIfAborted();
	const { account, kind, reason } = accountType(runtime, provider);
	account.current = provider === current;
	if (!kind) {
		const unavailable = reason ?? "unsupported";
		return { ...account, status: "unavailable", reason: unavailable, message: usageReason[unavailable] };
	}
	const stored = runtime.getCredentialSnapshot(provider);
	if (kind === "openai-direct") {
		try {
			const credential =
				stored ??
				(await runtime[readSubscriptionCredential](
					provider,
					options.signal ?? AbortSignal.timeout(USAGE_TIMEOUT_MS),
				));
			options.signal?.throwIfAborted();
			const observation =
				credential?.type === "oauth" ? observedOpenAiDirectUsage(provider, credential.access) : undefined;
			return observation
				? { ...account, status: "ready", source: "last_request", ...observation }
				: { ...account, status: "unavailable", reason: "not_observed", message: usageReason.not_observed };
		} catch {
			options.signal?.throwIfAborted();
			return {
				...account,
				status: "failed",
				reason: "request_failed",
				message: "Could not read local account details.",
			};
		}
	}
	if (options.observedOnly && kind !== "claude" && kind !== "codex")
		return { ...account, status: "unavailable", reason: "no_subscription", message: usageReason.no_subscription };
	if (!options.observedOnly && isOfflineModeEnabled())
		return { ...account, status: "unavailable", reason: "offline", message: usageReason.offline };
	let key = stored?.type === "oauth" ? subscriptionCredentialKey(kind, stored.access) : undefined;
	let result: UsageFetchResult;
	try {
		result = await withProviderTimeout(
			options.timeoutMs ?? USAGE_TIMEOUT_MS,
			options.signal,
			async (signal) => {
				let token: string | undefined;
				if (options.observedOnly && stored?.type === "oauth") {
					token = stored.access;
				} else if (kind === "copilot") {
					const github = await runtime[readSubscriptionCredential](provider, signal);
					if (github?.type === "oauth" && github.enterpriseUrl)
						return { status: "unavailable", reason: "no_subscription" };
					token = github?.type === "oauth" ? github.refresh : undefined;
				} else {
					const auth = await runtime.getAuth(provider, { signal });
					token = auth && subscriptionBearer(auth.auth);
				}
				if (!token) return { status: "unavailable", reason: "sign_in_again" };
				signal.throwIfAborted();
				key = subscriptionCredentialKey(kind, token);
				if (options.observedOnly) return { status: "unavailable", reason: "no_subscription" };
				const cached = cache.get(key);
				const maxAge = Math.min(options.maxAgeMs ?? CACHE_MS, RETAIN_CACHE_MS);
				if (cached && Date.now() - cached.observedAt < maxAge) return cached.result;
				const credential = runtime.getCredentialSnapshot(provider);
				if (
					kind === "claude" &&
					credential?.type === "oauth" &&
					Array.isArray(credential.scopes) &&
					!credential.scopes.includes("user:profile")
				) {
					return { status: "unavailable", reason: "needs_profile_scope" };
				}
				const accountId =
					kind === "codex"
						? (codexAccountId(token) ??
							(credential?.type === "oauth" && typeof credential.accountId === "string"
								? credential.accountId
								: undefined))
						: undefined;
				const result = await fetchSubscriptionUsage(kind, token, accountId, signal, options.fetch);
				if (!signal.aborted) {
					const observedAt = Date.now();
					for (const [id, entry] of cache) if (observedAt - entry.observedAt >= RETAIN_CACHE_MS) cache.delete(id);
					cache.set(key, { observedAt, result });
				}
				return result;
			},
			"Subscription usage",
		);
	} catch (error) {
		options.signal?.throwIfAborted();
		result = {
			status: "failed",
			reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "request_failed",
		};
	}
	if (result.status === "ready") return { ...account, ...structuredClone(result), source: "live" };
	const windows = key ? structuredClone(observedSubscriptionUsage(key)) : [];
	const message = usageReason[result.reason];
	return windows.length
		? { ...account, status: "ready", source: "recent_response", windows, reason: result.reason, message }
		: { ...account, ...result, message };
}

export async function loadSubscriptionUsage(
	runtime: ModelRuntime,
	current?: string,
	options: SubscriptionUsageOptions = {},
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
	const listed = listUsageAccounts(runtime, current, signal);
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
