import { type Credential, normalizeProviderId } from "@bastani/atomic-ai";
import { withProviderTimeout } from "@bastani/atomic-ai/utils/provider-waits/timeout";
import { raceWithAbortSignal } from "../utils/abort.js";
import type { ModelRuntime } from "./model-runtime.js";
import { isOfflineModeEnabled } from "./package-manager-env.ts";
import { codexAccountId } from "./provider-account.ts";
import type { AuthStatus } from "./provider-composer-internal.ts";
import { resolveStaticConfigValue } from "./resolve-config-value.ts";
import {
	type StoredUsage,
	type UsageObservationStore,
	usageObservationStore,
} from "./storage/session/usage-observations.js";
import {
	readSubscriptionCredential,
	readSubscriptionUsageContext,
	type SubscriptionUsageContext,
	type UsageAccountKeyMatch,
} from "./subscription-usage-credential.js";
import {
	fetchClaudeAccountIdentity,
	fetchSubscriptionUsage,
	type UsageDetails,
	type UsageFailure,
	type UsageFetchResult,
	type UsageIssue,
	type UsageUnavailable,
} from "./subscription-usage-endpoints.js";
import { sanitizedUnlimitedWindows, sanitizeUsageLabel } from "./subscription-usage-format.js";
import {
	acceptsReportedAccount,
	legacyUsageAccountKey,
	loginUsageAccount,
	needsClaudeAccountIdentity,
	openAiDirectLocalAccountKey,
	openAiDirectOpaqueTokenKey,
	readUsageAccountKey,
	recordUsageAccountIdentity,
	sameMeterUsageAccountKeys,
	sharedUsageAccount,
	type UsageLogin,
	type UsageProvider,
} from "./subscription-usage-identity.js";
import {
	observedOpenAiDirectUsage,
	observedSubscriptionUsage,
	reconcileOpenAiDirectUsage,
	subscriptionBearer,
	subscriptionCredentialKey,
} from "./subscription-usage-observations.js";
import { CHATGPT_USAGE_URL, normalizeOpenAiLimitReached } from "./subscription-usage-openai-direct.js";
import {
	didTokenUsageCredentialSwitch,
	isCopilotOAuthUsageHostAllowed,
	isKimiCodingUsageHostAllowed,
	isStaticStoredApiKey,
	isTokenUsageKind,
	isTokenUsageLocallyUnavailable,
	resolveTokenUsageAuth,
	resolveTokenUsageEndpointKind,
	TOKEN_USAGE_ENV_VARS,
} from "./subscription-usage-token-auth.js";

export const CLAUDE_USAGE_URL = "https://claude.ai/settings/usage";
const USAGE_TIMEOUT_MS = 5_000;
const CACHE_MS = 60_000;
/** Storage-only checks have no live provider call to starve, so they match the 5 s usage timeout. */
const STORAGE_OBSERVATION_WAIT_MS = 5_000;
/** Online checks cap storage lookup and persistence so a hung database always leaves budget for the live request. */
const ONLINE_OBSERVATION_WAIT_MS = 2_000;
const ONLINE_PERSIST_WAIT_MS = 1_000;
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
		| ({ status: "ready"; source: "live"; observedAt?: string; usageUrl?: string } & UsageDetails)
		| ({
				status: "ready";
				source: "recent_response";
				observedAt?: string;
				reason: UsageIssue;
				message: string;
				usageUrl?: string;
		  } & UsageDetails)
		| ({ status: "ready"; source: "last_request"; observedAt: string; usageUrl?: string } & UsageDetails)
		| ({
				status: "ready";
				source: "stored";
				observedAt: string;
				reason?: SubscriptionUsageReason;
				message?: string;
				usageUrl?: string;
		  } & UsageDetails)
		| {
				status: "unavailable";
				reason: UnavailableReason;
				message: string;
				usageUrl?: string;
				observedAt?: string;
		  }
		| { status: "failed"; reason: UsageFailure; message: string }
	);
export type SubscriptionUsageAvailability = "available" | "unavailable";
export type AccountUsage = AccountUsageResult & {
	availability: SubscriptionUsageAvailability;
	/** Shared by every login known to belong to the same subscription account. */
	usageAccount?: string;
	/** Other logins to the same account, folded into this row by {@link mergeSameAccountUsage}. */
	sameAccount?: UsageAccount[];
};
export type UsageRow = AccountUsage | (UsageAccount & { status: "loading" });

function hasFigures(details: UsageDetails): boolean {
	return Boolean(
		details.windows.length ||
			details.rateLimits?.some((limit) => limit.limit !== undefined || limit.remaining !== undefined) ||
			normalizeOpenAiLimitReached(details.limitReached) ||
			details.resetCredits !== undefined ||
			(details.credits &&
				(details.credits.unlimited === true ||
					details.credits.balance !== undefined ||
					details.credits.available !== undefined)) ||
			details.extraUsage ||
			(details.creditCap &&
				(details.creditCap.limit !== undefined ||
					details.creditCap.remaining !== undefined ||
					details.creditCap.dailyUsed !== undefined ||
					details.creditCap.weeklyUsed !== undefined ||
					details.creditCap.monthlyUsed !== undefined)) ||
			sanitizedUnlimitedWindows(details.unlimitedWindows).length ||
			(typeof details.plan === "string" && sanitizeUsageLabel(details.plan.replaceAll("_", " ")).length > 0),
	);
}

/** The newer reading that reports figures, else the newer one; a reading without figures never hides one with them. */
function newestWithFigures(own: StoredUsage | undefined, other: StoredUsage | undefined): StoredUsage | undefined {
	if (!other) return own;
	if (!own) return other;
	const ownFigures = hasFigures(own.details);
	const otherFigures = hasFigures(other.details);
	if (ownFigures !== otherFigures) return ownFigures ? own : other;
	return other.observedAt > own.observedAt ? other : own;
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

function effectiveAuthStatus(runtime: ModelRuntime, provider: string, context: SubscriptionUsageContext): AuthStatus {
	if (context.isRuntimeOverride) return { configured: true, source: "runtime" };
	if (context.rawCredential !== undefined) return { configured: true, source: "stored" };
	const status = runtime.getProviderAuthStatus(provider, { refresh: false });
	if (status.source === "stored") return { configured: false };
	return status;
}

function accountTypeFromContext(
	runtime: ModelRuntime,
	provider: string,
	context: SubscriptionUsageContext,
): {
	account: UsageAccount;
	subscription: boolean;
	kind?: UsageProvider;
	reason?: UnavailableReason;
	status: AuthStatus;
} {
	const registered = runtime.getProvider(provider);
	const status = effectiveAuthStatus(runtime, provider, context);
	const source = runtime.getBuiltinAccountProvider(provider);
	const kind = source ? usageProviders[source] : undefined;
	const credential = context.rawCredential;
	const storedType = context.storedType;
	const nativeEnv = status.source === "environment" && !context.hasConfiguredApiKey;
	const claudeToken =
		kind === "claude" &&
		((status.source === "stored" && credential?.type === "api_key" && credential.key?.startsWith("sk-ant-oat")) ||
			(nativeEnv && status.label === "ANTHROPIC_OAUTH_TOKEN"));
	const tokenEnvVar = isTokenUsageKind(kind) ? TOKEN_USAGE_ENV_VARS[kind] : undefined;
	const apiTokenSubscription =
		tokenEnvVar !== undefined &&
		((status.source === "stored" && storedType === "api_key") ||
			status.source === "runtime" ||
			(nativeEnv && status.label === tokenEnvVar));
	const oauth = status.source === "stored" && storedType === "oauth";
	const account = { provider, name: registered?.name ?? provider, current: false };
	const subscription =
		status.configured &&
		(claudeToken ||
			apiTokenSubscription ||
			(oauth && (registered?.auth.oauth?.isSubscription === true || isTokenUsageKind(kind))));
	if (status.configured && (oauth || claudeToken || apiTokenSubscription)) {
		if (kind) return { account, subscription, kind, status };
		return { account, subscription, reason: "unsupported", status };
	}
	return { account, subscription, reason: status.configured ? "api_key" : "not_signed_in", status };
}

function isPersistableLogin(kind: UsageProvider, context: SubscriptionUsageContext): boolean {
	if (context.isRuntimeOverride || !context.rawCredential) return false;
	const credential = context.rawCredential;
	if (credential.type === "oauth") return true;
	if (!isStaticStoredApiKey(credential.key)) return false;
	if (kind === "claude") return resolveStaticConfigValue(credential.key)?.startsWith("sk-ant-oat") === true;
	return isTokenUsageKind(kind);
}

function keyMatchForCredential(kind: UsageProvider, credential: Credential | undefined): UsageAccountKeyMatch {
	if (!credential) return {};
	if (credential.type === "oauth") {
		return {
			token: credential.access,
			...(kind === "copilot" ? { refreshToken: credential.refresh } : {}),
			...(credential.usageObservationId ? { usageObservationId: credential.usageObservationId } : {}),
		};
	}
	const resolved = credential.key === undefined ? undefined : resolveStaticConfigValue(credential.key);
	return {
		...(resolved !== undefined ? { token: resolved } : {}),
		...(credential.usageObservationId ? { usageObservationId: credential.usageObservationId } : {}),
	};
}

function loginSecrets(credential: Credential | undefined, token: string): string[] {
	const secrets: string[] = [token];
	if (credential?.type === "oauth") {
		if (credential.access) secrets.push(credential.access);
		if (credential.refresh) secrets.push(credential.refresh);
	} else if (credential?.type === "api_key" && credential.key) {
		secrets.push(credential.key);
	}
	return secrets;
}

/** Every provider with a login: a stored credential, or auth from the environment or a runtime override. */
async function signedInProviders(runtime: ModelRuntime, signal?: AbortSignal): Promise<Set<string>> {
	const credentials = await runtime.listCredentials({ signal });
	return new Set([
		...credentials.map(({ providerId }) => providerId),
		...runtime
			.getProviders()
			.filter(({ id }) => runtime.getProviderAuthStatus(id, { refresh: false }).configured)
			.map(({ id }) => id),
	]);
}

export async function listUsageAccounts(
	runtime: ModelRuntime,
	current?: string,
	signal?: AbortSignal,
	subscriptionsOnly = false,
): Promise<UsageRow[]> {
	const providers = await signedInProviders(runtime, signal);
	const inspectSignal = signal ?? new AbortController().signal;
	const rows = await Promise.all(
		[...providers].map(async (provider): Promise<UsageRow | undefined> => {
			const context = await runtime[readSubscriptionUsageContext](provider, inspectSignal);
			const { account, reason, subscription } = accountTypeFromContext(runtime, provider, context);
			if (subscriptionsOnly && !subscription) return undefined;
			account.current = !subscriptionsOnly && provider === current;
			return reason
				? withAvailability({ ...account, status: "unavailable", reason, message: usageReason[reason] })
				: { ...account, status: "loading" };
		}),
	);
	return rows
		.filter((row): row is UsageRow => row !== undefined)
		.sort(
			(a, b) =>
				Number(b.current) - Number(a.current) ||
				a.name.localeCompare(b.name) ||
				a.provider.localeCompare(b.provider),
		);
}

interface CacheEntry {
	observedAt: number;
	result: UsageFetchResult;
	persisted: boolean;
}

const runtimeCaches = new WeakMap<ModelRuntime, Map<string, CacheEntry>>();
const RETAIN_CACHE_MS = 15 * 60_000;

function cacheForRuntime(runtime: ModelRuntime): Map<string, CacheEntry> {
	let map = runtimeCaches.get(runtime);
	if (!map) {
		map = new Map<string, CacheEntry>();
		runtimeCaches.set(runtime, map);
	}
	return map;
}

export async function loadAccountUsage(
	runtime: ModelRuntime,
	provider: string,
	current?: string,
	options: AccountUsageOptions = {},
): Promise<AccountUsage> {
	const usage = withAvailability(await resolveAccountUsage(runtime, provider, current, options));
	const usageAccount = await sharedUsageAccountOf(runtime, provider, options.signal);
	return usageAccount ? { ...usage, usageAccount } : usage;
}

/** The credential a login uses: its stored one, or the token from the environment or a runtime override. */
async function effectiveCredential(
	runtime: ModelRuntime,
	provider: string,
	signal: AbortSignal,
): Promise<{ kind: UsageProvider; credential: Credential; stored: boolean } | undefined> {
	const context = await runtime[readSubscriptionUsageContext](provider, signal);
	const { kind, status } = accountTypeFromContext(runtime, provider, context);
	if (!kind) return undefined;
	if (context.rawCredential && !context.isRuntimeOverride)
		return { kind, credential: context.rawCredential, stored: true };
	const credential = await runtime[readSubscriptionCredential](provider, signal);
	let token: string | undefined;
	if (isTokenUsageKind(kind)) {
		const resolved = resolveTokenUsageAuth({
			kind,
			credential,
			statusSource: status.source,
			statusLabel: status.label,
			baseUrl: runtime.getProvider(provider)?.baseUrl,
			configuredBaseUrl: context.configuredBaseUrl,
			env: process.env,
		});
		token = resolved.kind === "ready" ? resolved.token : undefined;
	} else if (credential?.type === "api_key" && credential.key !== undefined) {
		token = resolveStaticConfigValue(credential.key);
	} else if (kind === "claude" && !context.hasConfiguredApiKey) {
		token = process.env.ANTHROPIC_OAUTH_TOKEN;
	}
	return token?.trim() ? { kind, credential: { type: "api_key", key: token.trim() }, stored: false } : undefined;
}

async function sharedUsageAccountOf(
	runtime: ModelRuntime,
	provider: string,
	signal: AbortSignal | undefined,
): Promise<string | undefined> {
	const contextSignal = signal ?? new AbortController().signal;
	const login = await effectiveCredential(runtime, provider, contextSignal);
	if (!login) return undefined;
	if (sharedUsageAccount(login.kind, login.credential)) return sharedUsageAccount(login.kind, login.credential);
	const others: UsageLogin[] = [];
	for (const other of await signedInProviders(runtime, contextSignal)) {
		if (other === provider) continue;
		const used = await effectiveCredential(runtime, other, contextSignal);
		if (used) others.push({ provider: other, kind: used.kind, credential: used.credential });
	}
	return loginUsageAccount({ provider, kind: login.kind, credential: login.credential }, others);
}

function usageRank(row: UsageRow): number {
	if (row.status !== "ready") return 0;
	return (hasFigures(row) ? 2 : 0) + (row.source === "live" ? 1 : 0);
}

function usageUrlOf(row: UsageRow): string | undefined {
	return row.status === "ready" || row.status === "unavailable" ? row.usageUrl : undefined;
}

function observedMs(row: UsageRow): number {
	const at = row.status === "ready" || row.status === "unavailable" ? row.observedAt : undefined;
	const ms = at === undefined ? Number.NaN : Date.parse(at);
	return Number.isFinite(ms) ? ms : 0;
}

/**
 * Fold the rows of logins to the same subscription account into one, placed where the first of them was. The row shown
 * is the login whose usage is best known: figures before none, a live check before a stored one, then the newest. It
 * keeps the account's usage link and a usage limit another login reached since.
 */
export function mergeSameAccountUsage<T extends UsageRow>(rows: readonly T[]): T[] {
	const groups = new Map<string, T[]>();
	for (const row of rows) {
		const key = "usageAccount" in row ? row.usageAccount : undefined;
		if (key) groups.set(key, [...(groups.get(key) ?? []), row]);
	}
	const merged: T[] = [];
	for (const row of rows) {
		const key = "usageAccount" in row ? row.usageAccount : undefined;
		const group = key ? groups.get(key) : undefined;
		if (!group || group.length < 2) {
			merged.push(row);
			continue;
		}
		if (group[0] !== row) continue;
		const shown = group.reduce((best, candidate) =>
			usageRank(candidate) > usageRank(best) ||
			(usageRank(candidate) === usageRank(best) && observedMs(candidate) > observedMs(best))
				? candidate
				: best,
		);
		const others = group.filter((login) => login !== shown);
		const usageUrl = [shown, ...others].map(usageUrlOf).find((url) => url !== undefined);
		const newerLimit =
			shown.status === "ready" && !normalizeOpenAiLimitReached(shown.limitReached)
				? others
						.filter((login) => observedMs(login) >= observedMs(shown))
						.map((login) =>
							login.status === "ready" ? normalizeOpenAiLimitReached(login.limitReached) : undefined,
						)
						.find((limit) => limit !== undefined)
				: undefined;
		merged.push({
			...shown,
			current: group.some((login) => login.current),
			sameAccount: others.map(({ provider, name, current }) => ({ provider, name, current })),
			...(usageUrl && shown.status !== "loading" && shown.status !== "failed" ? { usageUrl } : {}),
			...(newerLimit ? { limitReached: newerLimit } : {}),
		});
	}
	return merged;
}

async function resolveAccountUsage(
	runtime: ModelRuntime,
	provider: string,
	current: string | undefined,
	options: AccountUsageOptions,
): Promise<AccountUsageResult> {
	options.signal?.throwIfAborted();
	const contextSignal = options.signal ?? new AbortController().signal;
	const initialContext = await runtime[readSubscriptionUsageContext](provider, contextSignal);
	const { account, kind, reason, status } = accountTypeFromContext(runtime, provider, initialContext);
	account.current = provider === current;
	if (!kind) {
		const unavailable = reason ?? "unsupported";
		return { ...account, status: "unavailable", reason: unavailable, message: usageReason[unavailable] };
	}
	const credential = initialContext.rawCredential;
	const initialBaseUrl = runtime.getProvider(provider)?.baseUrl;
	if (
		isTokenUsageKind(kind) &&
		isTokenUsageLocallyUnavailable({
			kind,
			credential,
			storedType: initialContext.storedType,
			statusSource: status.source,
			statusLabel: status.label,
			baseUrl: initialBaseUrl,
			configuredBaseUrl: initialContext.configuredBaseUrl,
			env: process.env,
		})
	) {
		return { ...account, status: "unavailable", reason: "no_subscription", message: usageReason.no_subscription };
	}
	const initialIsOAuth =
		credential?.type === "oauth" || (status.source === "stored" && initialContext.storedType === "oauth");
	const storageKind: UsageProvider = isTokenUsageKind(kind)
		? initialIsOAuth
			? kind === "zai" || kind === "zai-cn"
				? (resolveTokenUsageEndpointKind(kind, initialBaseUrl, process.env) ?? kind)
				: kind
			: (resolveTokenUsageEndpointKind(kind, initialBaseUrl, process.env) ?? kind)
		: kind;
	const persistable = isPersistableLogin(storageKind, initialContext);
	const initialKeyMatch = persistable ? keyMatchForCredential(storageKind, credential) : undefined;
	const offline = isOfflineModeEnabled();
	const storageOnly = options.observedOnly === true || offline || kind === "openai-direct";
	const liveBudgetMs = options.timeoutMs ?? USAGE_TIMEOUT_MS;
	const readWaitMs = storageOnly
		? options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
			? Math.min(STORAGE_OBSERVATION_WAIT_MS, options.timeoutMs)
			: STORAGE_OBSERVATION_WAIT_MS
		: Number.isFinite(liveBudgetMs) && liveBudgetMs > 0
			? Math.min(ONLINE_OBSERVATION_WAIT_MS, Math.max(1, Math.floor(liveBudgetMs * 0.4)))
			: liveBudgetMs === Infinity
				? ONLINE_OBSERVATION_WAIT_MS
				: 0;
	const persistWaitMs =
		Number.isFinite(liveBudgetMs) && liveBudgetMs > 0
			? Math.min(ONLINE_PERSIST_WAIT_MS, Math.max(1, Math.floor(liveBudgetMs * 0.2)))
			: liveBudgetMs === Infinity
				? ONLINE_PERSIST_WAIT_MS
				: 0;
	const store = options.store ?? usageObservationStore(runtime);
	const attempt = <T>(
		operation: (signal: AbortSignal) => Promise<T>,
		waitMs = readWaitMs,
		parentSignal = options.signal,
	) => withProviderTimeout(waitMs, parentSignal, operation, "Stored subscription usage").catch(() => undefined);
	const fromStorage =
		store && persistable
			? attempt(async (signal) => {
					const key = await runtime[readUsageAccountKey](provider, storageKind, signal, initialKeyMatch);
					if (!key) return undefined;
					let observation = await store.read(key);
					const latest = (await runtime[readSubscriptionUsageContext](provider, signal)).rawCredential;
					const legacyKey = latest && legacyUsageAccountKey(storageKind, latest);
					const legacy = legacyKey ? await store.read(legacyKey) : undefined;
					if (legacy && (!observation || legacy.observedAt > observation.observedAt)) {
						await store.write(key, legacy);
						observation = legacy;
					}
					for (const sameMeterKey of latest ? sameMeterUsageAccountKeys(storageKind, latest) : []) {
						observation = newestWithFigures(observation, await store.read(sameMeterKey));
					}
					return { key, observation, stamped: latest?.usageObservationId };
				})
			: undefined;
	let token =
		credential?.type === "oauth"
			? credential.access
			: credential?.type === "api_key" && credential.key !== undefined
				? resolveStaticConfigValue(credential.key)
				: kind === "claude" && !initialContext.hasConfiguredApiKey
					? process.env.ANTHROPIC_OAUTH_TOKEN
					: undefined;
	let suppressStored = false;
	let fetched: { observedAt: number; result: UsageFetchResult } | undefined;
	let pinnedObservationId = credential?.usageObservationId;

	const bindingStillValid = async (
		expectedKind: UsageProvider,
		signal: AbortSignal = contextSignal,
	): Promise<{ valid: boolean; refused: boolean }> => {
		const latest = await runtime[readSubscriptionUsageContext](provider, signal);
		const pinnedInitial =
			credential && pinnedObservationId && !credential.usageObservationId
				? { ...credential, usageObservationId: pinnedObservationId }
				: credential;
		if (
			latest.authGeneration !== initialContext.authGeneration ||
			latest.isRuntimeOverride !== initialContext.isRuntimeOverride ||
			didTokenUsageCredentialSwitch(pinnedInitial, latest.rawCredential)
		) {
			return { valid: false, refused: false };
		}
		if (isTokenUsageKind(kind)) {
			const currentBaseUrl = runtime.getProvider(provider)?.baseUrl;
			const isOAuthNow =
				latest.rawCredential?.type === "oauth" || (status.source === "stored" && latest.storedType === "oauth");
			if (isOAuthNow) {
				if (
					kind === "copilot" &&
					!isCopilotOAuthUsageHostAllowed(latest.rawCredential, latest.configuredBaseUrl, process.env)
				) {
					return { valid: false, refused: true };
				}
				if (kind === "kimi" && !isKimiCodingUsageHostAllowed(currentBaseUrl)) {
					return { valid: false, refused: true };
				}
				if (kind === "zai" || kind === "zai-cn") {
					const resolvedKind = resolveTokenUsageEndpointKind(kind, currentBaseUrl, process.env);
					if (!resolvedKind) return { valid: false, refused: true };
					if (resolvedKind !== expectedKind) return { valid: false, refused: false };
				}
			} else {
				const resolvedKind = resolveTokenUsageEndpointKind(kind, currentBaseUrl, process.env);
				if (!resolvedKind) return { valid: false, refused: true };
				if (resolvedKind !== expectedKind) return { valid: false, refused: false };
			}
		}
		return { valid: true, refused: false };
	};

	const cache = cacheForRuntime(runtime);
	if (!options.observedOnly && !offline && kind !== "openai-direct") {
		let postPersist:
			| {
					readonly observedAt: number;
					readonly result: UsageFetchResult;
					readonly cacheKey: string;
					readonly fetchKind: UsageProvider;
					readonly writeMatch: UsageAccountKeyMatch | undefined;
					readonly requestPersistable: boolean;
					readonly cachedEntry?: { observedAt: number; result: UsageFetchResult; persisted: boolean };
			  }
			| undefined;
		const liveDeadline = Number.isFinite(liveBudgetMs) ? performance.now() + liveBudgetMs : Number.POSITIVE_INFINITY;
		try {
			fetched = await withProviderTimeout(
				options.timeoutMs ?? USAGE_TIMEOUT_MS,
				options.signal,
				async (signal) => {
					let writeMatch: UsageAccountKeyMatch | undefined = initialKeyMatch;
					let fetchKind = kind;
					let resolvedCredential: Credential | undefined = credential;
					let requestPersistable = persistable;
					if (isTokenUsageKind(kind)) {
						const currentBaseUrl = runtime.getProvider(provider)?.baseUrl;
						const latestContext = await runtime[readSubscriptionUsageContext](provider, signal);
						const rawCredential = await runtime[readSubscriptionCredential](provider, signal);
						if (
							latestContext.authGeneration !== initialContext.authGeneration ||
							latestContext.isRuntimeOverride !== initialContext.isRuntimeOverride ||
							didTokenUsageCredentialSwitch(credential, rawCredential)
						) {
							suppressStored = true;
							requestPersistable = false;
						}
						resolvedCredential = rawCredential;
						if (kind === "kimi" && rawCredential?.type === "oauth") {
							if (!isKimiCodingUsageHostAllowed(currentBaseUrl)) {
								suppressStored = true;
								return { observedAt: Date.now(), result: { status: "unavailable", reason: "no_subscription" } };
							}
							const auth = await runtime.getAuth(provider, { signal });
							token = auth && subscriptionBearer(auth.auth);
							if (requestPersistable && token) {
								writeMatch = {
									token,
									...(rawCredential.usageObservationId
										? { usageObservationId: rawCredential.usageObservationId }
										: {}),
								};
							}
						} else {
							const resolved = resolveTokenUsageAuth({
								kind,
								credential: rawCredential,
								statusSource: status.source,
								statusLabel: status.label,
								baseUrl: currentBaseUrl,
								configuredBaseUrl: latestContext.configuredBaseUrl,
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
							if (fetchKind !== storageKind) suppressStored = true;
							if (requestPersistable && resolved.identityToken !== undefined) {
								writeMatch = {
									token: resolved.identityToken,
									...(kind === "copilot" && rawCredential?.type === "oauth"
										? { refreshToken: rawCredential.refresh }
										: {}),
									...(rawCredential?.usageObservationId
										? { usageObservationId: rawCredential.usageObservationId }
										: {}),
								};
							} else {
								requestPersistable = false;
							}
						}
					} else {
						const auth = await runtime.getAuth(provider, { signal });
						token = auth && subscriptionBearer(auth.auth);
						if (requestPersistable && token) {
							writeMatch = {
								token,
								...(credential?.usageObservationId
									? { usageObservationId: credential.usageObservationId }
									: {}),
							};
						}
					}
					if (!token)
						return { observedAt: Date.now(), result: { status: "unavailable", reason: "sign_in_again" } };
					signal.throwIfAborted();
					const storageInfo = requestPersistable && fromStorage ? await fromStorage : undefined;
					if (storageInfo?.stamped && !pinnedObservationId) {
						pinnedObservationId = storageInfo.stamped;
						writeMatch = { ...writeMatch, usageObservationId: storageInfo.stamped };
					}
					const preDispatch = await bindingStillValid(fetchKind);
					if (preDispatch.refused) {
						suppressStored = true;
						return { observedAt: Date.now(), result: { status: "unavailable", reason: "no_subscription" } };
					}
					if (!preDispatch.valid) {
						suppressStored = true;
						return { observedAt: Date.now(), result: { status: "unavailable", reason: "sign_in_again" } };
					}
					const storageIdentity = storageInfo?.key ?? pinnedObservationId;
					const loginScope = requestPersistable
						? `stored:${initialContext.authGeneration}:${storageIdentity ?? "unstamped"}`
						: `ephemeral:${status.source ?? "unknown"}:${initialContext.authGeneration}`;
					const cacheKey = subscriptionCredentialKey(fetchKind, `${token}\0${loginScope}`);
					const cached = cache.get(cacheKey);
					if (cached && Date.now() - cached.observedAt < Math.min(options.maxAgeMs ?? CACHE_MS, RETAIN_CACHE_MS)) {
						if (!cached.persisted && store && requestPersistable) {
							postPersist = {
								observedAt: cached.observedAt,
								result: cached.result,
								cacheKey,
								fetchKind,
								writeMatch,
								requestPersistable,
								cachedEntry: cached,
							};
						}
						return { observedAt: cached.observedAt, result: cached.result };
					}
					const currentSnapshot = runtime.getCredentialSnapshot(provider);
					if (
						fetchKind === "claude" &&
						currentSnapshot?.type === "oauth" &&
						Array.isArray(currentSnapshot.scopes) &&
						!currentSnapshot.scopes.includes("user:profile")
					) {
						return { observedAt: Date.now(), result: { status: "unavailable", reason: "needs_profile_scope" } };
					}
					const accountId =
						fetchKind === "codex"
							? (codexAccountId(token) ??
								(currentSnapshot?.type === "oauth" && typeof currentSnapshot.accountId === "string"
									? currentSnapshot.accountId
									: undefined))
							: undefined;
					const secrets = [
						...loginSecrets(resolvedCredential ?? credential, token),
						...loginSecrets(currentSnapshot, token),
					];
					let reportedAccount: string | undefined;
					const result = await fetchSubscriptionUsage(
						fetchKind,
						token,
						accountId,
						signal,
						options.fetch,
						secrets,
						(id) => {
							reportedAccount = id;
						},
					);
					const observedAt = Date.now();
					// Preserve a completed provider result even if optional post-fetch identity recording or persistence runs
					// out of the outer budget.
					postPersist = {
						observedAt,
						result,
						cacheKey,
						fetchKind,
						writeMatch,
						requestPersistable,
					};
					if (reportedAccount && requestPersistable && acceptsReportedAccount(fetchKind, currentSnapshot)) {
						await runtime[recordUsageAccountIdentity](
							provider,
							token,
							{ usageAccountId: reportedAccount },
							signal,
						);
					}
					if (
						result.status === "ready" &&
						requestPersistable &&
						needsClaudeAccountIdentity(fetchKind, currentSnapshot)
					) {
						const identity = await fetchClaudeAccountIdentity(token, signal, options.fetch);
						if (identity) await runtime[recordUsageAccountIdentity](provider, token, identity, signal);
					}
					return { observedAt, result };
				},
				"Subscription usage",
			);
		} catch (error) {
			options.signal?.throwIfAborted();
			if (postPersist && !postPersist.cachedEntry && error instanceof Error && error.name === "TimeoutError") {
				fetched = { observedAt: postPersist.observedAt, result: postPersist.result };
			} else {
				postPersist = undefined;
				fetched = {
					observedAt: Date.now(),
					result: {
						status: "failed",
						reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "request_failed",
					},
				};
			}
		}
		if (postPersist) {
			options.signal?.throwIfAborted();
			const { observedAt, result, cacheKey, fetchKind, writeMatch, requestPersistable, cachedEntry } = postPersist;
			const remainingMs = Number.isFinite(liveDeadline)
				? Math.max(0, Math.floor(liveDeadline - performance.now()))
				: persistWaitMs;
			const postBudget = Math.min(persistWaitMs, remainingMs);
			if (postBudget > 0) {
				await attempt(
					async (postSignal) => {
						let persisted = false;
						if (store && requestPersistable && result.status === "ready" && hasFigures(result)) {
							const check = await bindingStillValid(fetchKind, postSignal);
							if (check.valid) {
								const { status: _status, ...details } = result;
								try {
									const key = await runtime[readUsageAccountKey](provider, fetchKind, postSignal, writeMatch);
									if (key) {
										await store.write(key, { observedAt, details });
										persisted = true;
									}
								} catch {
									postSignal.throwIfAborted();
								}
							}
						}
						if (cachedEntry) {
							if (persisted) cachedEntry.persisted = true;
						} else {
							const postCheck = await bindingStillValid(fetchKind, postSignal);
							if (postCheck.valid) {
								for (const [id, entry] of cache)
									if (observedAt - entry.observedAt >= RETAIN_CACHE_MS) cache.delete(id);
								cache.set(cacheKey, { observedAt, result, persisted });
							}
						}
					},
					postBudget,
					options.signal,
				);
				options.signal?.throwIfAborted();
			}
		}
	}

	const storageRead = suppressStored ? undefined : await fromStorage;
	if (storageRead?.stamped && !pinnedObservationId) pinnedObservationId = storageRead.stamped;
	options.signal?.throwIfAborted();
	const postBinding = await bindingStillValid(storageKind);
	if (postBinding.refused) {
		return { ...account, status: "unavailable", reason: "no_subscription", message: usageReason.no_subscription };
	}
	const shared = postBinding.valid && !suppressStored ? storageRead?.observation : undefined;

	if (kind === "openai-direct") {
		const latestCred =
			credential && pinnedObservationId && !credential.usageObservationId
				? { ...credential, usageObservationId: pinnedObservationId }
				: credential;
		const directKey = token && postBinding.valid ? openAiDirectLocalAccountKey(token, latestCred) : undefined;
		const opaqueFallback = token && postBinding.valid ? openAiDirectOpaqueTokenKey(token) : undefined;
		if (shared && directKey) {
			reconcileOpenAiDirectUsage(directKey, shared);
			if (opaqueFallback && opaqueFallback !== directKey) reconcileOpenAiDirectUsage(opaqueFallback, shared);
		}
		const local = directKey ? observedOpenAiDirectUsage(directKey, opaqueFallback) : undefined;
		const winner =
			shared && (!local || shared.observedAt >= local.observedAt)
				? { source: "stored" as const, data: shared }
				: local
					? { source: "last_request" as const, data: local }
					: undefined;
		if (winner) {
			const normalized = displayObservation(winner.data);
			if (hasFigures(normalized)) {
				const usageUrl = normalized.limitReached?.actionUrl;
				return {
					...account,
					...normalized,
					status: "ready",
					source: winner.source,
					...(usageUrl ? { usageUrl } : {}),
				};
			}
			return {
				...account,
				status: "unavailable",
				reason: "not_observed",
				observedAt: normalized.observedAt,
				message: `See usage in ChatGPT: ${CHATGPT_USAGE_URL}`,
				usageUrl: CHATGPT_USAGE_URL,
			};
		}
		return {
			...account,
			status: "unavailable",
			reason: "not_observed",
			message: `See usage in ChatGPT: ${CHATGPT_USAGE_URL}`,
			usageUrl: CHATGPT_USAGE_URL,
		};
	}

	if (!postBinding.valid) {
		return {
			...account,
			status: "unavailable",
			reason: "not_observed",
			message: usageReason.not_observed,
		};
	}

	const local = !token ? undefined : observedSubscriptionUsage(subscriptionCredentialKey(kind, token));
	const result = fetched?.result ?? {
		status: "unavailable" as const,
		reason: options.observedOnly ? ("not_observed" as const) : ("offline" as const),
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
		const { status: _status, ...details } = result;
		return {
			...account,
			...displayObservation({ observedAt: fetched!.observedAt, details }),
			status: "ready",
			source: "live",
		};
	}
	if (kind === "claude" && result.status === "unavailable" && result.reason === "needs_profile_scope") {
		return { ...account, ...result, message: usageReason[result.reason], usageUrl: CLAUDE_USAGE_URL };
	}
	return { ...account, ...result, message: usageReason[result.reason] };
}

function displayObservation(observation: StoredUsage): UsageDetails & { observedAt: string } {
	const details = structuredClone(observation.details);
	const limitReached = normalizeOpenAiLimitReached(details.limitReached);
	const { limitReached: _rawLimit, ...rest } = details;
	const now = Date.now();
	return {
		...rest,
		...(limitReached ? { limitReached } : {}),
		windows: rest.windows.map((window) =>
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
