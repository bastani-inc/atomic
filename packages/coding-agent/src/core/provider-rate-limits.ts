import { getProviderRetryAfterMs } from "@bastani/atomic-ai/utils/retry-hints";
import { errorMessage, normalizeModelFailureSignal } from "./model-fallback-failures.ts";

export interface ProviderRequestBudget {
	readonly maxRequests: number;
	readonly intervalMs: number;
}

export interface ProviderRateLimitSnapshot {
	readonly provider: string;
	readonly rateLimitCount: number;
	readonly cooldownUntil: number;
}

interface ProviderLimit {
	cooldownUntil: number;
	sharedCooldownUntil?: number;
	serverCooldownUntil?: number;
	modelCooldowns?: Map<string, number>;
	/** Quota exhaustion: the walk skips this account until then, but requests are not held back. */
	unavailableUntil: number;
	rateLimitCount: number;
	consecutiveLimits: number;
	budget?: ProviderRequestBudget;
	requests: number[];
}

/** The limit a failure was recorded against: the whole account or one of its models. */
export interface ProviderLimitScope {
	readonly key: string;
	readonly account?: string;
	readonly origin?: string;
	readonly cause?: "server-error";
}

interface ProviderLimitState {
	readonly providers: Map<string, ProviderLimit>;
	accounts?: Map<string, ProviderLimit & { scope: ProviderLimitScope }>;
	providerAccounts?: Map<string, Set<string>>;
	/** Failures already recorded, with the limit (account or model) they were recorded against. */
	readonly observedFailures: WeakMap<object, ProviderLimitScope>;
	/** Listeners told when this process records or extends a limit; absent on state created by an older copy. */
	observers?: Set<(observation: ProviderRateLimitObservation) => void>;
	/** Waits for a fleet-wide token before each request; absent on state created by an older copy, or when none is set. */
	gate?: ProviderRequestGate;
	/** Pending slot-opening turns, shared by every caller of the same provider budget. */
	openingTurns?: Map<string, { wake: ReturnType<typeof setImmediate>; waiters: Set<() => void> }>;
}

/**
 * Resolves once a request to `provider`'s `model` may start under a limit kept outside this process, such as a worker
 * pool's fleet-wide rate limit (#4768); rejects only when `signal` aborts. Called after this process's own cooldowns
 * and budgets admit the request.
 */
export type ProviderRequestGate = (provider: string, model: string, signal?: AbortSignal) => Promise<void>;

/**
 * A limit one process recorded, in a form other processes on the same host can apply: the provider, the
 * model when the limit covers only that model, and the wall-clock time the limit ends.
 */
export interface ProviderRateLimitObservation {
	readonly provider: string;
	readonly model?: string;
	/** Hash of the endpoint and credential, when known. */
	readonly account?: string;
	/**
	 * For a cooldown of the whole account, the model whose own rate limit set it, when the response did not name a
	 * model. Only requests to that model are refused for it; without an origin it covers every model on the account.
	 */
	readonly origin?: string;
	/**
	 * `server-error` when a server error's retry advice set the cooldown rather than a rate limit. Requests it refuses
	 * fail as the provider being unavailable (HTTP 503) instead of as a rate limit (HTTP 429).
	 */
	readonly cause?: "server-error";
	/** `cooldown` holds requests back; `unavailable` (an exhausted quota) makes the fallback walk skip the account. */
	readonly kind: "cooldown" | "unavailable";
	readonly untilEpochMs: number;
}

const stateKey = Symbol.for("atomic-coding-agent/provider-rate-limits@1");
const globals = globalThis as typeof globalThis & { [stateKey]?: ProviderLimitState };
const state: ProviderLimitState = globals[stateKey] ?? {
	providers: new Map<string, ProviderLimit>(),
	observedFailures: new WeakMap<object, ProviderLimitScope>(),
};
globals[stateKey] = state;

function providerLimit(key: string): ProviderLimit {
	let limit = state.providers.get(key);
	if (!limit) {
		limit = { cooldownUntil: 0, unavailableUntil: 0, rateLimitCount: 0, consecutiveLimits: 0, requests: [] };
		state.providers.set(key, limit);
	}
	return limit;
}

/** Key for limits scoped to one model; provider IDs never contain "/", so it cannot collide with a provider key. */
function modelLimitKey(provider: string, model: string): string {
	return `${provider}/${model}`;
}

function accountLimitKey(account: string, model?: string): string {
	return model === undefined ? account : modelLimitKey(account, model);
}

function scopedLimits(provider: string, model: string | undefined, account?: string | null): ProviderLimit[] {
	const limits = [state.providers.get(provider)];
	if (model !== undefined) limits.push(state.providers.get(modelLimitKey(provider, model)));
	// An omitted account requests a provider summary. Admission passes null when the account is unknown.
	const accounts = account === undefined ? state.providerAccounts?.get(provider) : account === null ? [] : [account];
	for (const id of accounts ?? []) {
		limits.push(state.accounts?.get(id));
		if (model !== undefined) limits.push(state.accounts?.get(accountLimitKey(id, model)));
	}
	return limits.filter((limit): limit is ProviderLimit => limit !== undefined);
}

function observationScope({
	key,
	account,
}: ProviderLimitScope): Pick<ProviderRateLimitObservation, "provider" | "model" | "account"> {
	const slash = key.indexOf("/");
	return {
		...(slash < 0 ? { provider: key } : { provider: key.slice(0, slash), model: key.slice(slash + 1) }),
		...(account === undefined ? {} : { account }),
	};
}

function limitForScope(scope: ProviderLimitScope): ProviderLimit {
	if (scope.account === undefined) return providerLimit(scope.key);
	const { provider, model } = observationScope(scope);
	const account = scope.account;
	state.providerAccounts ??= new Map();
	let accounts = state.providerAccounts.get(provider);
	if (!accounts) {
		accounts = new Set();
		state.providerAccounts.set(provider, accounts);
	}
	accounts.add(account);
	state.accounts ??= new Map();
	const key = accountLimitKey(account, model);
	let limit = state.accounts.get(key);
	if (!limit) {
		limit = { scope, cooldownUntil: 0, unavailableUntil: 0, rateLimitCount: 0, consecutiveLimits: 0, requests: [] };
		state.accounts.set(key, limit);
	}
	return limit;
}

/** A short cooldown is handled at request admission, not by rejecting a fallback candidate. */
export function hasBlockingAccountLimit(retryCapMs: () => number, now = Date.now()): boolean {
	let maxCooldownMs = 0;
	for (const limit of state.accounts?.values() ?? []) {
		if (limit.unavailableUntil > now) return true;
		maxCooldownMs = Math.max(maxCooldownMs, limit.cooldownUntil - now);
	}
	if (maxCooldownMs === 0) return false;
	const cap = retryCapMs();
	return cap > 0 && maxCooldownMs > cap;
}

export function configureProviderRequestBudget(provider: string, budget: ProviderRequestBudget | undefined): void {
	if (!provider.trim()) throw new Error("Provider request budget requires a provider ID");
	if (
		budget &&
		(!Number.isSafeInteger(budget.maxRequests) ||
			budget.maxRequests <= 0 ||
			!Number.isSafeInteger(budget.intervalMs) ||
			budget.intervalMs <= 0)
	) {
		throw new Error("Provider request budget requires positive integer maxRequests and intervalMs");
	}
	const limit = providerLimit(provider);
	limit.budget = budget ? { ...budget } : undefined;
	if (!budget) limit.requests = [];
}

export function providerRateLimitSnapshot(provider: string): ProviderRateLimitSnapshot | undefined {
	const limit = state.providers.get(provider);
	if (!limit) return undefined;
	const cooldownUntil = Math.max(0, ...scopedLimits(provider, undefined).map((entry) => entry.cooldownUntil));
	return { provider, rateLimitCount: limit.rateLimitCount, cooldownUntil };
}

export function providerIdForModel(model: string | object | undefined): string | undefined {
	if (typeof model === "string") return model.includes("/") ? model.slice(0, model.indexOf("/")) : undefined;
	if (model && "provider" in model && typeof model.provider === "string") return model.provider;
	return undefined;
}

/** Model ID within its provider, from a `provider/model` reference or a model object. */
export function modelIdForModel(model: string | object | undefined): string | undefined {
	if (typeof model === "string") return model.includes("/") ? model.slice(model.indexOf("/") + 1) : undefined;
	if (model && "id" in model && typeof model.id === "string") return model.id;
	return undefined;
}

/**
 * Time until every cooldown recorded for the provider (and, when given, this model) ends. Pass `now` to compare
 * several limits against one clock reading. Under a retry cap, a request can be admitted sooner when the part of an
 * account-wide wait above the cap came from other models' rate limits.
 */
export function providerCooldownMs(
	provider: string | undefined,
	model?: string,
	now = Date.now(),
	account?: string | null,
): number {
	if (provider === undefined) return 0;
	const until = Math.max(0, ...scopedLimits(provider, model, account).map((limit) => limit.cooldownUntil));
	return Math.max(0, until - now);
}

function explainedCooldownUntil(limit: ProviderLimit): number {
	return Math.max(limit.sharedCooldownUntil ?? 0, ...(limit.modelCooldowns?.values() ?? []));
}

function knownCooldownUntil(limit: ProviderLimit, model: string): number {
	if (limit.modelCooldowns === undefined) return limit.cooldownUntil;
	return Math.max(
		limit.cooldownUntil > explainedCooldownUntil(limit) ? limit.cooldownUntil : (limit.sharedCooldownUntil ?? 0),
		limit.modelCooldowns.get(model) ?? 0,
	);
}

export function providerKnownCooldownMs(
	provider: string | undefined,
	model: string,
	now = Date.now(),
	account?: string | null,
): number {
	if (provider === undefined) return 0;
	const until = Math.max(
		0,
		...scopedLimits(provider, model, account).map((limit) => knownCooldownUntil(limit, model)),
	);
	return Math.max(0, until - now);
}

/** Time until the longest cooldown that a server error's retry advice set for the provider's account ends. */
export function providerServerCooldownMs(provider: string, now = Date.now(), account?: string | null): number {
	const until = Math.max(
		0,
		...scopedLimits(provider, undefined, account).map((limit) => limit.serverCooldownUntil ?? 0),
	);
	return Math.max(0, until - now);
}

/** Time until an exhausted quota on the provider (and, when given, this model) resets. */
export function providerUnavailableMs(
	provider: string | undefined,
	model?: string,
	now = Date.now(),
	account?: string | null,
): number {
	if (provider === undefined) return 0;
	const until = Math.max(0, ...scopedLimits(provider, model, account).map((limit) => limit.unavailableUntil));
	return Math.max(0, until - now);
}

export function providerAdmissionDelayMs(provider: string, model?: string, account?: string, retryCapMs = 0): number {
	const limit = state.providers.get(provider);
	const now = Date.now();
	let cooldown = providerCooldownMs(provider, model, now, account ?? null);
	if (retryCapMs > 0 && cooldown > retryCapMs && model !== undefined)
		cooldown = providerKnownCooldownMs(provider, model, now, account ?? null);
	if (!limit?.budget) return cooldown;
	limit.requests = limit.requests.filter((timestamp) => timestamp > now - limit.budget!.intervalMs);
	const budgetDelay =
		limit.requests.length < limit.budget.maxRequests
			? 0
			: limit.requests[limit.requests.length - limit.budget.maxRequests]! + limit.budget.intervalMs - now;
	return Math.max(cooldown, budgetDelay);
}

export function tryAdmitProviderRequest(provider: string, model?: string, account?: string, retryCapMs = 0): number {
	const delay = providerAdmissionDelayMs(provider, model, account, retryCapMs);
	if (delay === 0) {
		const limit = state.providers.get(provider);
		if (limit?.budget) limit.requests.push(Date.now());
	}
	return delay;
}

/**
 * A queued caller with a signal gives due aborts the rest of the timer pass. Reserve its place before yielding:
 * later arrivals join the same turn, whose waiters try the slot in order. If a caller aborts, the next one gets
 * its chance on that turn without a spent token or an extra budget window.
 */
export function providerAdmissionTurn(
	provider: string,
	model: string,
	queued: boolean,
	signal?: AbortSignal,
): Promise<void> | undefined {
	if (!queued && !state.openingTurns?.size) return undefined;
	// Only a provider budget has slots shared across models. A model's own cooldown must not hold its siblings.
	const key = state.providers.get(provider)?.budget ? provider : modelLimitKey(provider, model);
	let turn = state.openingTurns?.get(key);
	if (!turn) {
		if (!queued || !signal) return undefined;
		state.openingTurns ??= new Map();
		const turns = state.openingTurns;
		const waiters = new Set<() => void>();
		const wake = setImmediate(() => {
			turns.delete(key);
			for (const ready of waiters) ready();
		});
		turn = { wake, waiters };
		turns.set(key, turn);
	}
	const { wake, waiters } = turn;
	return new Promise((resolve, reject) => {
		const ready = () => {
			signal?.removeEventListener("abort", abort);
			resolve();
		};
		const abort = () => {
			waiters.delete(ready);
			if (waiters.size === 0) {
				clearImmediate(wake);
				state.openingTurns?.delete(key);
			}
			reject(signal?.reason ?? new Error("Provider request aborted"));
		};
		waiters.add(ready);
		signal?.addEventListener("abort", abort, { once: true });
	});
}

/** Sets the gate every request of this process waits on after its own limits, or removes it. */
export function setProviderRequestGate(gate: ProviderRequestGate | undefined): void {
	state.gate = gate;
}

/** The gate set with {@link setProviderRequestGate}, if any. */
export function providerRequestGate(): ProviderRequestGate | undefined {
	return state.gate;
}

export function isProviderRateLimit(error: unknown): boolean {
	return normalizeModelFailureSignal(error)?.kind === "rate_limit";
}

/** A rate limit or an exhausted quota: either makes the account unusable until the server's reset. */
export function isProviderLimitFailure(error: unknown): boolean {
	const kind = normalizeModelFailureSignal(error)?.kind;
	return kind === "rate_limit" || kind === "quota_exhausted";
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether the failure names the model that hit the limit. Providers that limit per model say so in the
 * error ("rate limit reached for <model>"); without that, the limit may cover the whole account.
 */
function failureNamesModel(error: unknown, model: string): boolean {
	if (!model.trim()) return false;
	const text = failureObjects(error)
		.map((value) => errorMessage(value))
		.join("\n");
	return new RegExp(`(?<![\\w.-])${escapeRegExp(model)}(?![\\w-]|\\.\\w)`, "i").test(text);
}

function failureObjects(error: unknown): object[] {
	const seen = new Set<object>();
	let current = error;
	while (current !== null && typeof current === "object" && !seen.has(current)) {
		seen.add(current);
		current = "cause" in current ? current.cause : undefined;
	}
	return [...seen];
}

export function markProviderRateLimitObserved(error: object, scope: ProviderLimitScope): void {
	state.observedFailures.set(error, scope);
}

/**
 * Record a rate limit or exhausted quota and return how long the account stays limited. The limit covers
 * only `model` when the failure names that model, and the whole provider otherwise.
 */
export function recordProviderRateLimit(
	provider: string | undefined,
	error: unknown,
	model?: string,
	account?: string,
): number | undefined {
	if (provider === undefined) return undefined;
	const kind = normalizeModelFailureSignal(error)?.kind;
	if (kind !== "rate_limit" && kind !== "quota_exhausted") return undefined;
	const remaining = (identity?: string) =>
		(kind === "quota_exhausted" ? providerUnavailableMs : providerCooldownMs)(
			provider,
			model,
			Date.now(),
			identity ?? null,
		);
	for (const value of failureObjects(error)) {
		const scope = state.observedFailures.get(value);
		if (scope !== undefined) {
			state.observedFailures.delete(value);
			// Already counted; a server hint on this later view of the failure can still extend the limit.
			recordProviderRetryHint(provider, error, scope);
			return remaining(scope.account);
		}
	}
	const providerEntry = providerLimit(provider);
	const scope = providerLimitScope(provider, error, model, account);
	const limit = limitForScope(scope);
	providerEntry.rateLimitCount += 1;
	limit.consecutiveLimits += 1;
	const backoff = Math.min(60_000, 1000 * 2 ** Math.min(limit.consecutiveLimits - 1, 6));
	extendLimit(
		scope,
		kind === "quota_exhausted" ? "unavailable" : "cooldown",
		providerRetryHint(error).retryAfterMs ?? backoff * (0.5 + Math.random() * 0.5),
	);
	return remaining(account);
}

/** The limit a failure belongs to: its model when the failure names that model, else the whole account. */
export function providerLimitScope(
	provider: string,
	error: unknown,
	model?: string,
	account?: string,
): ProviderLimitScope {
	const accountScope = account === undefined ? {} : { account };
	// An account quota can name the model that encountered it without limiting the quota to that model.
	if (model !== undefined && isProviderRateLimit(error) && failureNamesModel(error, model))
		return { key: modelLimitKey(provider, model), ...accountScope };
	return { key: provider, ...accountScope, ...(model === undefined ? {} : { origin: model }) };
}

/** Hold requests for an explicit wait after a server error, without counting the error as throttling. */
export function recordProviderServerRetryHint(
	provider: string,
	error: unknown,
	account?: string,
	status = normalizeModelFailureSignal(error).status,
): boolean {
	if (status === undefined || status < 500 || status >= 600) return false;
	const hint = providerRetryHint(error).retryAfterMs;
	if (hint === undefined || hint <= 0) return false;
	extendLimit({ key: provider, account, cause: "server-error" }, "cooldown", hint);
	return true;
}

function extendLimit(scope: ProviderLimitScope, kind: ProviderRateLimitObservation["kind"], delay: number): void {
	const until = Math.ceil(Date.now() + Math.max(1, delay));
	const observation = raiseLimit(scope, kind, until);
	if (observation === undefined || state.observers === undefined) return;
	for (const observer of state.observers) {
		// An observer must never change how the request that hit the limit is handled, nor starve the others.
		try {
			observer(observation);
		} catch (error) {
			if (!observerFailureReported) {
				observerFailureReported = true;
				console.debug("Provider rate-limit observer failed", error);
			}
		}
	}
}

/** Observer failures are reported once per process. */
let observerFailureReported = false;

/** Raise one limit to `until`; returns the limit as an observation when it grew, and nothing otherwise. */
function raiseLimit(
	scope: ProviderLimitScope,
	kind: ProviderRateLimitObservation["kind"],
	until: number,
): ProviderRateLimitObservation | undefined {
	const limit = limitForScope(scope);
	const field = kind === "unavailable" ? "unavailableUntil" : "cooldownUntil";
	const attributed = kind === "cooldown" && !scope.key.includes("/");
	const grew = attributed ? attributeCooldown(limit, scope, until) : until > limit[field];
	limit[field] = Math.max(limit[field], until);
	if (!grew) return undefined;
	const origin = attributed && scope.origin !== undefined ? { origin: scope.origin } : {};
	const cause = attributed && scope.cause !== undefined ? { cause: scope.cause } : {};
	return { ...observationScope(scope), ...origin, ...cause, kind, untilEpochMs: until };
}

function attributeCooldown(limit: ProviderLimit, { origin, cause }: ProviderLimitScope, until: number): boolean {
	if (limit.cooldownUntil > explainedCooldownUntil(limit)) limit.sharedCooldownUntil = limit.cooldownUntil;
	const shared = limit.sharedCooldownUntil ?? 0;
	if (cause === "server-error") {
		const server = limit.serverCooldownUntil ?? 0;
		limit.serverCooldownUntil = Math.max(server, until);
		limit.sharedCooldownUntil = Math.max(shared, until);
		return until > server;
	}
	if (origin === undefined) {
		if (until <= shared) return false;
		limit.sharedCooldownUntil = until;
		return true;
	}
	limit.modelCooldowns ??= new Map();
	if (until <= Math.max(shared, limit.modelCooldowns.get(origin) ?? 0)) return false;
	limit.modelCooldowns.set(origin, until);
	return true;
}

/**
 * Merge a limit another process observed. It only ever extends the limit of the same provider or model
 * scope, ignores limits that already ended, and counts no failure here. A cooldown with an origin covers only that
 * model; one without an origin, including an invalid one, covers every model on the account. Returns whether the
 * limit grew. Observers are not told: the observation came from elsewhere, so sending it on would echo it back.
 */
export function applyProviderRateLimitObservation(observation: ProviderRateLimitObservation): boolean {
	const { provider, model, account, kind, untilEpochMs } = observation;
	if (!provider || provider.includes("/") || (kind !== "cooldown" && kind !== "unavailable")) return false;
	if (account !== undefined && !/^[a-f0-9]{64}$/.test(account)) return false;
	if (!Number.isFinite(untilEpochMs) || untilEpochMs <= Date.now()) return false;
	const accountWide = model === undefined && kind === "cooldown";
	const cause = accountWide && observation.cause === "server-error" ? { cause: observation.cause } : {};
	const origin =
		accountWide && cause.cause === undefined && typeof observation.origin === "string" && observation.origin
			? { origin: observation.origin }
			: {};
	const scope = { key: model === undefined ? provider : modelLimitKey(provider, model), account, ...origin, ...cause };
	return raiseLimit(scope, kind, Math.ceil(untilEpochMs)) !== undefined;
}

/** Every limit of this process that has not ended yet, as observations another process can apply. */
export function providerRateLimitObservations(): ProviderRateLimitObservation[] {
	const now = Date.now();
	const observations: ProviderRateLimitObservation[] = [];
	const collect = (scope: ProviderLimitScope, limit: ProviderLimit) => {
		if (limit.cooldownUntil <= now && limit.unavailableUntil <= now) return;
		const fields = observationScope(scope);
		const cooldown = (untilEpochMs: number, attribution: Pick<ProviderRateLimitObservation, "origin" | "cause">) => {
			if (untilEpochMs > now) observations.push({ ...fields, ...attribution, kind: "cooldown", untilEpochMs });
		};
		const server = limit.serverCooldownUntil ?? 0;
		cooldown(server, { cause: "server-error" });
		if (limit.modelCooldowns === undefined || limit.cooldownUntil > explainedCooldownUntil(limit)) {
			if (limit.cooldownUntil > server) cooldown(limit.cooldownUntil, {});
		} else {
			const shared = limit.sharedCooldownUntil ?? 0;
			if (shared > server) cooldown(shared, {});
			for (const [origin, until] of limit.modelCooldowns) if (until > shared) cooldown(until, { origin });
		}
		if (limit.unavailableUntil > now)
			observations.push({ ...fields, kind: "unavailable", untilEpochMs: limit.unavailableUntil });
	};
	for (const [key, limit] of state.providers) collect({ key }, limit);
	for (const limit of state.accounts?.values() ?? []) collect(limit.scope, limit);
	return observations;
}

/**
 * Be told each time this process records or extends a limit, but not when it applies another process's
 * observation. Rate limits, exhausted quotas and server errors with retry advice notify, not ordinary requests.
 */
export function observeProviderRateLimits(observer: (observation: ProviderRateLimitObservation) => void): () => void {
	state.observers ??= new Set();
	const observers = state.observers;
	observers.add(observer);
	return () => {
		observers.delete(observer);
	};
}

/**
 * Apply the server retry hint of a failure that was already recorded against `scope`, without counting it
 * again. A limit only ever grows, so a guess made before the hint was known cannot shorten it.
 */
export function recordProviderRetryHint(provider: string | undefined, error: unknown, scope: ProviderLimitScope): void {
	if (provider === undefined) return;
	const kind = normalizeModelFailureSignal(error)?.kind;
	if (kind !== "rate_limit" && kind !== "quota_exhausted") return;
	const retryAfterMs = providerRetryHint(error).retryAfterMs;
	if (retryAfterMs !== undefined)
		extendLimit(scope, kind === "quota_exhausted" ? "unavailable" : "cooldown", retryAfterMs);
}

/**
 * Forget every cooldown and exhausted quota recorded for `provider`, its models and its accounts, so the next
 * request asks the server again. Configured request budgets stay in force.
 */
export function clearProviderRateLimits(provider: string): void {
	const entry = state.providers.get(provider);
	if (entry) {
		entry.cooldownUntil = 0;
		entry.unavailableUntil = 0;
		entry.consecutiveLimits = 0;
		entry.sharedCooldownUntil = undefined;
		entry.serverCooldownUntil = undefined;
		entry.modelCooldowns = undefined;
	}
	const modelPrefix = modelLimitKey(provider, "");
	for (const key of state.providers.keys()) if (key.startsWith(modelPrefix)) state.providers.delete(key);
	for (const account of state.providerAccounts?.get(provider) ?? []) {
		const accountPrefix = accountLimitKey(account, "");
		for (const key of state.accounts?.keys() ?? [])
			if (key === account || key.startsWith(accountPrefix)) state.accounts?.delete(key);
	}
	state.providerAccounts?.delete(provider);
}

export function recordProviderSuccess(provider: string, model?: string, account?: string): void {
	for (const limit of scopedLimits(provider, model, account ?? null)) limit.consecutiveLimits = 0;
}

export function providerRetryHint(error: unknown): { retryAfterMs?: number } {
	for (const value of failureObjects(error)) {
		const retryAfterMs = getProviderRetryAfterMs(value);
		if (retryAfterMs !== undefined) return { retryAfterMs };
	}
	return {};
}
