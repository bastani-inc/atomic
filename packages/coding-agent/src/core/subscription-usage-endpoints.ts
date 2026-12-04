import type { UsageLimitReached } from "./subscription-usage-openai-direct.js";

export type { UsageLimitReached } from "./subscription-usage-openai-direct.js";

// Keep the undocumented provider contracts here; callers only see the normalized fields below.
export type SubscriptionProvider = "codex" | "claude" | "xai" | "copilot" | "kimi" | "zai" | "zai-cn" | "openrouter";

export interface UsageWindow {
	label: string;
	usedPercent: number;
	durationSeconds: number | null;
	resetsAt: string | null;
}

export interface RequestRateLimit {
	kind: "requests" | "tokens";
	limit?: number;
	remaining?: number;
	resetsAt?: string;
}

export interface UsageDetails {
	windows: UsageWindow[];
	rateLimits?: RequestRateLimit[];
	limitReached?: UsageLimitReached;
	plan?: string;
	resetCredits?: number;
	credits?: { available?: boolean; unlimited?: boolean; balance?: number };
	extraUsage?: { enabled: boolean; usedPercent?: number };
	creditCap?: {
		limit?: number | null;
		remaining?: number;
		reset?: "daily" | "weekly" | "monthly";
		dailyUsed?: number;
		weeklyUsed?: number;
		monthlyUsed?: number;
	};
	unlimitedWindows?: string[];
}

export type UsageUnavailable = "no_subscription" | "needs_profile_scope" | "sign_in_again" | "forbidden";
export type UsageFailure = "rate_limited" | "timeout" | "malformed" | "http_error" | "request_failed";
export type UsageIssue = UsageUnavailable | UsageFailure;

export type UsageFetchResult =
	| ({ status: "ready" } & UsageDetails)
	| { status: "unavailable"; reason: UsageUnavailable }
	| { status: "failed"; reason: UsageFailure };

const endpoint: Record<SubscriptionProvider, string> = {
	codex: "https://chatgpt.com/backend-api/wham/usage",
	claude: "https://api.anthropic.com/api/oauth/usage",
	xai: "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
	copilot: "https://api.github.com/copilot_internal/user",
	kimi: "https://api.kimi.com/coding/v1/usages",
	zai: "https://api.z.ai/api/monitor/usage/quota/limit",
	"zai-cn": "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
	openrouter: "https://openrouter.ai/api/v1/key",
};
const HOUR = 3600;
const WEEK = 7 * 24 * HOUR;
const MAX_USAGE_WINDOW_SECONDS = 10 * 365 * 24 * HOUR;

function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function number(value: unknown): number | undefined {
	const parsed = typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : value;
	return typeof parsed === "number" && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function signedNumber(value: unknown): number | undefined {
	const parsed = typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : value;
	return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
}

function parseWindowSeconds(value: unknown, secondsPerUnit = 1): number | undefined {
	const duration = number(value);
	if (duration === undefined) return undefined;
	const seconds = duration * secondsPerUnit;
	return seconds > 0 && seconds <= MAX_USAGE_WINDOW_SECONDS ? seconds : undefined;
}

function isoDate(ms: number): string | undefined {
	const date = new Date(ms);
	return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function epochDate(value: unknown): string | undefined {
	const seconds = number(value);
	return seconds ? isoDate(seconds * 1000) : undefined;
}

function usageWindow(label: string, usedPercent?: number, durationSeconds?: number, resetsAt?: string): UsageWindow[] {
	return usedPercent === undefined
		? []
		: [{ label, usedPercent, durationSeconds: durationSeconds ?? null, resetsAt: resetsAt ?? null }];
}

function date(value: unknown): string | undefined {
	return typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? isoDate(Date.parse(value)) : epochDate(value);
}

function displayName(value: unknown, secrets: readonly string[]): string | undefined {
	if (typeof value !== "string") return undefined;
	const name = value.trim();
	if (!/^[\p{L}\p{N}][\p{L}\p{N} _().+-]{0,47}$/u.test(name)) return undefined;
	const lower = name.toLowerCase();
	const normalized = lower.replaceAll("_", " ");
	for (const secret of secrets) {
		const trimmed = secret.trim();
		if (!trimmed) continue;
		const secretLower = trimmed.toLowerCase();
		const secretNormalized = secretLower.replaceAll("_", " ");
		if (name.includes(trimmed) || lower.includes(secretLower) || normalized.includes(secretNormalized)) {
			return undefined;
		}
	}
	return name;
}

function items(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value)
		? value.flatMap((item) => {
				const entry = object(item);
				return entry ? [entry] : [];
			})
		: [];
}

function codexWindowLabel(key: "primary" | "secondary", seconds: number | undefined): string {
	if (seconds === undefined) return key === "primary" ? "Primary" : "Secondary";
	if (seconds === 5 * HOUR) return "Session";
	if (seconds === WEEK) return "Weekly";
	const days = seconds / (24 * HOUR);
	if (Number.isInteger(days) && days >= 28 && days <= 31) return "Monthly";
	return "Window";
}

function codexWindows(usage: Record<string, unknown> | undefined, name?: string): UsageWindow[] {
	return (["primary", "secondary"] as const).flatMap((key) => {
		const raw = object(usage?.[`${key}_window`]);
		const seconds = parseWindowSeconds(raw?.limit_window_seconds);
		const label = codexWindowLabel(key, seconds);
		const resetIn = number(raw?.reset_after_seconds);
		return usageWindow(
			name ? `${name} · ${label}` : label,
			number(raw?.used_percent),
			seconds,
			epochDate(raw?.reset_at) ?? (resetIn === undefined ? undefined : isoDate(Date.now() + resetIn * 1000)),
		);
	});
}

function fromCodex(payload: Record<string, unknown>, secrets: readonly string[]): UsageDetails {
	const windows = [
		...codexWindows(object(payload.rate_limit)),
		...items(payload.additional_rate_limits).flatMap((limit, i) =>
			codexWindows(object(limit.rate_limit), displayName(limit.limit_name, secrets) ?? `Additional limit ${i + 1}`),
		),
	];
	const plan = displayName(payload.plan_type, secrets);
	const resetCredits = number(object(payload.rate_limit_reset_credits)?.available_count);
	const raw = object(payload.credits);
	const balance = number(raw?.balance);
	const credits = {
		...(typeof raw?.has_credits === "boolean" ? { available: raw.has_credits } : {}),
		...(raw?.unlimited === true ? { unlimited: true } : {}),
		...(balance === undefined ? {} : { balance }),
	};
	return {
		windows,
		...(plan ? { plan } : {}),
		...(resetCredits === undefined ? {} : { resetCredits }),
		...(Object.keys(credits).length ? { credits } : {}),
	};
}

const claudeWindows = [
	["five_hour", "Session", 5 * HOUR],
	["seven_day", "Weekly", WEEK],
	["seven_day_sonnet", "Sonnet weekly", WEEK],
	["seven_day_opus", "Opus weekly", WEEK],
	["seven_day_haiku", "Haiku weekly", WEEK],
	["seven_day_oauth_apps", "OAuth apps weekly", WEEK],
	["seven_day_cowork", "Cowork weekly", WEEK],
] as const;

function fromClaude(payload: Record<string, unknown>, secrets: readonly string[]): UsageDetails {
	const windows = claudeWindows.flatMap(([key, label, seconds]) => {
		const raw = object(payload[key]);
		return usageWindow(label, number(raw?.utilization), seconds, date(raw?.resets_at));
	});
	for (const [key, value] of Object.entries(payload)) {
		if (!key.startsWith("seven_day_") || claudeWindows.some(([known]) => known === key)) continue;
		const model = displayName(key.slice("seven_day_".length).replaceAll("_", " "), secrets);
		const raw = object(value);
		if (model) windows.push(...usageWindow(`${model} weekly`, number(raw?.utilization), WEEK, date(raw?.resets_at)));
	}
	for (const limit of items(payload.limits)) {
		if (limit.kind !== "weekly_scoped") continue;
		const model = displayName(object(object(limit.scope)?.model)?.display_name, secrets);
		const label = `${model ?? "Model"} weekly`;
		if (!windows.some((window) => window.label.toLowerCase() === label.toLowerCase())) {
			windows.push(...usageWindow(label, number(limit.percent), WEEK, date(limit.resets_at)));
		}
	}
	const raw = object(payload.extra_usage);
	const usedPercent = number(raw?.utilization);
	const extraUsage =
		typeof raw?.is_enabled === "boolean"
			? { enabled: raw.is_enabled, ...(usedPercent === undefined ? {} : { usedPercent }) }
			: undefined;
	return { windows, ...(extraUsage ? { extraUsage } : {}) };
}

function periodSeconds(start: string | undefined, end: string | undefined): number | undefined {
	if (!start || !end) return undefined;
	return parseWindowSeconds((Date.parse(end) - Date.parse(start)) / 1000);
}

function finiteNonNegativePercent(raw: number): number | undefined {
	if (!Number.isFinite(raw)) return undefined;
	const clamped = Math.max(0, raw);
	const rounded = Number(clamped.toPrecision(15));
	return Number.isFinite(rounded) ? rounded : undefined;
}

function percent(used: number | undefined, limit: number | undefined): number | undefined {
	if (used === undefined || !limit) return undefined;
	return finiteNonNegativePercent((used / limit) * 100);
}

function fromXaiCredits(payload: Record<string, unknown>, secrets: readonly string[]): UsageWindow[] {
	const config = object(payload.config);
	const period = object(config?.currentPeriod);
	const resetsAt = date(period?.end);
	const seconds = periodSeconds(date(period?.start), resetsAt);
	const weekly = typeof period?.type === "string" && period.type.includes("WEEK");
	const label = weekly ? "Weekly" : "Current period";
	const used =
		number(config?.creditUsagePercent) ??
		(config?.creditUsagePercent === undefined && resetsAt && Date.parse(resetsAt) > Date.now() ? 0 : undefined);
	return [
		...usageWindow(label, used, seconds, resetsAt),
		...items(config?.productUsage).flatMap((product) => {
			const name = displayName(product.product, secrets)
				?.replace(/^PRODUCT_/, "")
				.replaceAll("_", " ");
			return name ? usageWindow(`${label} · ${name}`, number(product.usagePercent), seconds, resetsAt) : [];
		}),
	];
}

function fromXaiMonthly(payload: Record<string, unknown>): UsageWindow[] {
	const config = object(payload.config);
	const resetsAt = date(config?.billingPeriodEnd);
	const used = number(object(config?.used)?.val);
	const limit = number(object(config?.monthlyLimit)?.val);
	return usageWindow(
		"Monthly",
		percent(used, limit),
		periodSeconds(date(config?.billingPeriodStart), resetsAt),
		resetsAt,
	);
}

function fromCopilot(payload: Record<string, unknown>): UsageDetails {
	const buckets = object(payload.quota_snapshots);
	const reset =
		date(payload.quota_reset_date_utc) ?? date(payload.quota_reset_date) ?? date(payload.limited_user_reset_date);
	const unlimitedWindows: string[] = [];
	const windows = (
		[
			["premium_interactions", "Premium requests"],
			["chat", "Chat"],
			["completions", "Completions"],
		] as const
	).flatMap(([key, label]) => {
		const bucket = object(buckets?.[key]);
		if (bucket?.unlimited === true || bucket?.entitlement === -1) {
			unlimitedWindows.push(label);
			return [];
		}
		const percentRemaining = signedNumber(bucket?.percent_remaining);
		const entitlement = number(bucket?.entitlement);
		const rawRemaining = signedNumber(bucket?.remaining) ?? signedNumber(bucket?.quota_remaining);
		const usedPercent =
			percentRemaining !== undefined
				? finiteNonNegativePercent(100 - percentRemaining)
				: rawRemaining !== undefined && entitlement
					? finiteNonNegativePercent(((entitlement - rawRemaining) / entitlement) * 100)
					: undefined;
		return usageWindow(label, usedPercent, undefined, date(bucket?.quota_reset_at) ?? reset);
	});
	if (!windows.length && !unlimitedWindows.length) {
		const limited = object(payload.limited_user_quotas);
		const monthly = object(payload.monthly_quotas);
		for (const [key, label] of [
			["chat", "Chat"],
			["completions", "Completions"],
		] as const) {
			const remaining = signedNumber(limited?.[key]);
			const total = number(monthly?.[key]);
			if (remaining === undefined || !total) continue;
			const usedPercent = finiteNonNegativePercent(((total - remaining) / total) * 100);
			windows.push(...usageWindow(label, usedPercent, undefined, reset));
		}
	}
	return { windows, ...(unlimitedWindows.length ? { unlimitedWindows } : {}) };
}

function kimiWindow(raw: Record<string, unknown> | undefined, label: string, seconds?: number): UsageWindow[] {
	const limit = number(raw?.limit);
	const remaining = number(raw?.remaining);
	const used =
		number(raw?.used) ??
		(limit !== undefined && remaining !== undefined ? Math.max(0, limit - remaining) : undefined);
	const resetIn = number(raw?.reset_in ?? raw?.resetIn ?? raw?.ttl);
	const resetsAt =
		date(raw?.reset_at ?? raw?.resetAt ?? raw?.reset_time ?? raw?.resetTime ?? raw?.resets_at) ??
		(resetIn === undefined ? undefined : isoDate(Date.now() + resetIn * 1000));
	return usageWindow(label, number(raw?.used_percent ?? raw?.utilization) ?? percent(used, limit), seconds, resetsAt);
}

function fromKimi(payload: Record<string, unknown>, secrets: readonly string[]): UsageDetails {
	const data = object(payload.data) ?? payload;
	const named = (
		[
			["usage_five_hour", "Session", 5 * HOUR],
			["usage_monthly", "Monthly", undefined],
			["usage_monthly_code", "Code monthly", undefined],
		] as const
	).flatMap(([key, label, seconds]) => kimiWindow(object(data[key]), label, seconds));
	const summary = object(data.usage);
	const limits = items(data.limits).flatMap((item, i) => {
		const window = object(item.window);
		const detail = object(item.detail) ?? item;
		const rawUnit = window?.timeUnit ?? item.timeUnit ?? detail.timeUnit;
		const unit = typeof rawUnit === "string" ? rawUnit.toUpperCase().replace(/^TIME_UNIT_|S$/g, "") : rawUnit;
		const secondsPerUnit =
			unit === "MINUTE"
				? 60
				: unit === "HOUR"
					? HOUR
					: unit === "DAY"
						? 24 * HOUR
						: unit === "SECOND" || unit === undefined
							? 1
							: undefined;
		const seconds =
			secondsPerUnit === undefined
				? undefined
				: parseWindowSeconds(window?.duration ?? item.duration ?? detail.duration, secondsPerUnit);
		const label =
			seconds === 5 * HOUR
				? "Session"
				: seconds === WEEK
					? "Weekly"
					: (displayName(item.name ?? detail.name ?? item.title ?? detail.title, secrets) ?? `Limit ${i + 1}`);
		return kimiWindow(detail, label, seconds);
	});
	const windows = [...named, ...limits.filter(({ label }) => !named.some((window) => window.label === label))];
	if (!windows.some(({ label }) => label === "Weekly")) {
		windows.unshift(...kimiWindow(summary, "Weekly", WEEK));
	}
	if (!windows.some(({ label }) => label === "Monthly")) {
		windows.push(...kimiWindow(object(data.totalQuota ?? data.total_quota), "Monthly"));
	}
	const rawLevel = object(object(data.user)?.membership)?.level;
	const levelSafe =
		typeof rawLevel === "string" &&
		!secrets.some((secret) => {
			const trimmed = secret.trim();
			return Boolean(trimmed) && rawLevel.toLowerCase().includes(trimmed.toLowerCase());
		});
	const plan =
		typeof rawLevel === "string" && levelSafe
			? displayName(
					rawLevel
						.replace(/^LEVEL_/i, "")
						.replaceAll("_", " ")
						.toLowerCase(),
					secrets,
				)
			: undefined;
	return { windows, ...(plan ? { plan } : {}) };
}

function zaiResetDate(value: unknown): string | undefined {
	if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) return isoDate(Date.parse(value));
	const raw = number(value);
	if (!raw) return undefined;
	return isoDate(raw);
}

function zaiWindowMeta(
	type: unknown,
	unit: number | undefined,
	count: number | undefined,
): { label: string; kind: "tokens" | "credits" | "mcp"; durationSeconds?: number } | undefined {
	if (type === "TIME_LIMIT") {
		const durationSeconds =
			unit === 3
				? parseWindowSeconds(count ?? 5, HOUR)
				: unit === 6
					? parseWindowSeconds(count ?? 1, WEEK)
					: unit === 1
						? parseWindowSeconds(count ?? 1, 24 * HOUR)
						: undefined;
		return { label: "MCP", kind: "mcp", durationSeconds };
	}
	if (type === "TOKENS_LIMIT" || type === "CREDIT_LIMIT") {
		const kind = type === "CREDIT_LIMIT" ? "credits" : "tokens";
		const generic = kind === "credits" ? "Credits" : "Tokens";
		if (unit === 3) {
			const seconds = parseWindowSeconds(count ?? 5, HOUR);
			return { label: seconds === 5 * HOUR ? "Session" : generic, kind, durationSeconds: seconds };
		}
		if (unit === 6) {
			const seconds = parseWindowSeconds(count ?? 1, WEEK);
			return { label: seconds === WEEK ? "Weekly" : generic, kind, durationSeconds: seconds };
		}
		if (unit === 5) return { label: "Monthly", kind };
		if (unit === 1) {
			const seconds = parseWindowSeconds(count ?? 1, 24 * HOUR);
			return { label: seconds === WEEK ? "Weekly" : generic, kind, durationSeconds: seconds };
		}
		if (unit === undefined && count === 5) return { label: "Session", kind, durationSeconds: 5 * HOUR };
		return { label: generic, kind };
	}
	return undefined;
}

function zaiEnvelopeError(
	payload: Record<string, unknown>,
): Exclude<UsageFetchResult, { status: "ready" }> | undefined {
	const hasEnvelope = payload.success !== undefined || payload.code !== undefined;
	if (!hasEnvelope) return undefined;
	const rawCode = payload.code;
	const code = number(rawCode);
	const codeOk = typeof rawCode === "number" && rawCode === 200;
	if (payload.success === false || !codeOk) {
		if (code === 401 || code === 1000 || code === 1001 || code === 1002) {
			return { status: "unavailable", reason: "sign_in_again" };
		}
		if (code === 403) return { status: "unavailable", reason: "forbidden" };
		if (code === 429) return { status: "failed", reason: "rate_limited" };
		return { status: "failed", reason: "http_error" };
	}
	return undefined;
}

function fromZai(payload: Record<string, unknown>, secrets: readonly string[]): UsageDetails {
	const data = object(payload.data) ?? payload;
	const parsed = items(data.limits).flatMap((limit) => {
		const unit = number(limit.unit);
		const count = number(limit.number);
		const meta = zaiWindowMeta(limit.type, unit, count);
		if (!meta) return [];
		const total = number(limit.usage ?? limit.total ?? limit.limit);
		const remaining = number(limit.remaining);
		const used =
			number(limit.currentValue ?? limit.used) ??
			(total !== undefined && remaining !== undefined ? Math.max(0, total - remaining) : undefined);
		const usedPercent = number(limit.percentage) ?? percent(used, total);
		if (usedPercent === undefined) return [];
		return [
			{
				meta,
				unit,
				count,
				usedPercent,
				resetsAt: zaiResetDate(limit.nextResetTime ?? limit.next_reset_time),
			},
		];
	});
	const baseLabelCounts = new Map<string, number>();
	for (const entry of parsed) {
		baseLabelCounts.set(entry.meta.label, (baseLabelCounts.get(entry.meta.label) ?? 0) + 1);
	}
	const typedLabels = parsed.map((entry) => {
		let label = entry.meta.label;
		if ((baseLabelCounts.get(label) ?? 0) > 1) {
			if (entry.meta.kind === "credits" && label !== "Credits") label = `${label} credits`;
			else if (entry.meta.kind === "tokens" && label !== "Tokens") label = `${label} tokens`;
		}
		return label;
	});
	const typedCounts = new Map<string, number>();
	for (const label of typedLabels) typedCounts.set(label, (typedCounts.get(label) ?? 0) + 1);
	const windows: UsageWindow[] = [];
	const seenLabels = new Set<string>();
	for (const [index, entry] of parsed.entries()) {
		let label = typedLabels[index]!;
		if ((typedCounts.get(label) ?? 0) > 1 && (entry.unit !== undefined || entry.count !== undefined)) {
			label = `${label} (${entry.unit ?? "?"}/${entry.count ?? "?"})`;
		}
		if (seenLabels.has(label)) continue;
		seenLabels.add(label);
		windows.push(...usageWindow(label, entry.usedPercent, entry.meta.durationSeconds, entry.resetsAt));
	}
	const plan = displayName(data.level, secrets);
	return { windows, ...(plan ? { plan } : {}) };
}

function fromOpenRouter(payload: Record<string, unknown>): UsageDetails {
	const data = object(payload.data);
	const limit = data?.limit === null ? null : number(data?.limit);
	const remaining = number(data?.limit_remaining);
	const reset = data?.limit_reset;
	const dailyUsed = number(data?.usage_daily);
	const weeklyUsed = number(data?.usage_weekly);
	const monthlyUsed = number(data?.usage_monthly);
	const creditCap = {
		...(limit === undefined ? {} : { limit }),
		...(remaining === undefined ? {} : { remaining }),
		...(reset === "daily" || reset === "weekly" || reset === "monthly" ? { reset } : {}),
		...(dailyUsed === undefined ? {} : { dailyUsed }),
		...(weeklyUsed === undefined ? {} : { weeklyUsed }),
		...(monthlyUsed === undefined ? {} : { monthlyUsed }),
	} satisfies NonNullable<UsageDetails["creditCap"]>;
	return { windows: [], ...(Object.keys(creditCap).length ? { creditCap } : {}) };
}

function hasNoWindows(provider: SubscriptionProvider, payload: Record<string, unknown>): boolean {
	if (provider === "claude") {
		const keys = Object.keys(payload);
		const limits = keys.filter((key) => key === "five_hour" || key === "seven_day" || key.startsWith("seven_day_"));
		return (
			keys.length === 0 ||
			(limits.length > 0 &&
				limits.every((key) => payload[key] === null || object(payload[key])?.utilization === null))
		);
	}
	if (provider === "codex") {
		const rate = object(payload.rate_limit);
		return (
			Object.keys(payload).length === 0 ||
			payload.rate_limit === null ||
			(rate !== undefined &&
				[rate.primary_window, rate.secondary_window].every(
					(window) => window == null || object(window)?.used_percent === null,
				))
		);
	}
	return false;
}

async function requestUsage(
	url: string,
	provider: SubscriptionProvider,
	headers: Headers,
	signal: AbortSignal,
	fetcher: typeof fetch,
): Promise<{ payload: Record<string, unknown> } | Exclude<UsageFetchResult, { status: "ready" }>> {
	try {
		const response = await fetcher(url, { headers, signal, redirect: "error" });
		if (!response.ok) {
			void response.body?.cancel().catch(() => {});
			if (response.status === 401) return { status: "unavailable", reason: "sign_in_again" };
			if (response.status === 403)
				return { status: "unavailable", reason: provider === "claude" ? "needs_profile_scope" : "forbidden" };
			if (response.status === 404) return { status: "unavailable", reason: "no_subscription" };
			if (response.status === 429) return { status: "failed", reason: "rate_limited" };
			return { status: "failed", reason: "http_error" };
		}
		const payload = object(await response.json());
		return payload ? { payload } : { status: "failed", reason: "malformed" };
	} catch (error) {
		if (signal.aborted) return { status: "failed", reason: "timeout" };
		return { status: "failed", reason: error instanceof SyntaxError ? "malformed" : "request_failed" };
	}
}

const parseUsage: Record<
	Exclude<SubscriptionProvider, "xai">,
	(payload: Record<string, unknown>, secrets: readonly string[]) => UsageDetails
> = {
	codex: fromCodex,
	claude: fromClaude,
	copilot: fromCopilot,
	kimi: fromKimi,
	zai: fromZai,
	"zai-cn": fromZai,
	openrouter: fromOpenRouter,
};

export async function fetchSubscriptionUsage(
	provider: SubscriptionProvider,
	token: string,
	accountId: string | undefined,
	signal: AbortSignal,
	fetcher = globalThis.fetch,
	extraSecrets: readonly string[] = [],
	onAccount?: (accountId: string) => void,
): Promise<UsageFetchResult> {
	const secrets = [token, ...extraSecrets];
	const headers = new Headers({
		accept: "application/json",
		authorization: provider === "zai" || provider === "zai-cn" ? token : `Bearer ${token}`,
	});
	if (provider === "claude") {
		headers.set("anthropic-beta", "oauth-2025-04-20");
		headers.set("x-app", "cli");
	} else if (provider === "codex") {
		headers.set("originator", "atomic");
		if (accountId) headers.set("chatgpt-account-id", accountId);
	} else if (provider === "xai") {
		headers.set("x-xai-token-auth", "xai-grok-cli");
	} else if (provider === "zai" || provider === "zai-cn") {
		headers.set("accept-language", "en-US,en");
	}
	const reply = await requestUsage(endpoint[provider], provider, headers, signal, fetcher);
	if (provider === "xai") {
		if (!("payload" in reply) && reply.reason !== "no_subscription") return reply;
		const payload = "payload" in reply ? reply.payload : {};
		const windows = fromXaiCredits(payload, secrets);
		if (object(payload.config)?.isUnifiedBillingUser === true || !windows.length) {
			const monthlyReply = await requestUsage(endpoint.xai.split("?")[0]!, provider, headers, signal, fetcher);
			if ("payload" in monthlyReply) windows.push(...fromXaiMonthly(monthlyReply.payload));
			else if (!windows.length) return monthlyReply;
		}
		return windows.length ? { status: "ready", windows } : { status: "failed", reason: "malformed" };
	}
	if (!("payload" in reply)) return reply;
	const { payload } = reply;
	const reportedAccount = provider === "copilot" ? payload.analytics_tracking_id : undefined;
	if (typeof reportedAccount === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(reportedAccount))
		onAccount?.(reportedAccount);
	if (provider === "zai" || provider === "zai-cn") {
		const envelopeError = zaiEnvelopeError(payload);
		if (envelopeError) return envelopeError;
	}
	const details = parseUsage[provider](payload, secrets);
	if (
		details.windows.length ||
		details.plan ||
		hasNoWindows(provider, payload) ||
		details.resetCredits !== undefined ||
		details.extraUsage ||
		details.credits ||
		details.creditCap ||
		details.unlimitedWindows
	) {
		return { status: "ready", ...details };
	}
	const zaiData = provider === "zai" || provider === "zai-cn" ? (object(payload.data) ?? payload) : undefined;
	if (
		(provider === "copilot" && object(payload.quota_snapshots) !== undefined) ||
		(zaiData !== undefined && Array.isArray(zaiData.limits))
	) {
		return { status: "unavailable", reason: "no_subscription" };
	}
	return { status: "failed", reason: "malformed" };
}

export function usageWindowsFromHeaders(provider: "claude" | "codex", headers: Record<string, string>): UsageWindow[] {
	if (provider === "codex") {
		return (["primary", "secondary"] as const).flatMap((key) => {
			const prefix = `x-codex-${key}`;
			const seconds = parseWindowSeconds(headers[`${prefix}-window-minutes`], 60);
			return usageWindow(
				codexWindowLabel(key, seconds),
				number(headers[`${prefix}-used-percent`]),
				seconds,
				epochDate(headers[`${prefix}-reset-at`]),
			);
		});
	}
	return (["5h", "7d"] as const).flatMap((key, index) => {
		const prefix = `anthropic-ratelimit-unified-${key}`;
		const [, label, duration] = claudeWindows[index]!;
		const fraction = number(headers[`${prefix}-utilization`]);
		const percent = fraction === undefined ? undefined : Number((fraction * 100).toPrecision(15));
		return usageWindow(label, percent, duration, epochDate(headers[`${prefix}-reset`]));
	});
}

export function usageWindowsFromCodexEvent(value: unknown): UsageWindow[] {
	const event = object(value);
	if (event?.type !== "codex.rate_limits") return [];
	const windows = object(event.rate_limits);
	return (["primary", "secondary"] as const).flatMap((key) => {
		const window = object(windows?.[key]);
		const seconds = parseWindowSeconds(window?.window_minutes, 60);
		return usageWindow(
			codexWindowLabel(key, seconds),
			number(window?.used_percent),
			seconds,
			epochDate(window?.reset_at),
		);
	});
}

function requestResetTime(value: string | undefined, now: number): string | undefined {
	if (!value) return undefined;
	const duration = /([0-9]+(?:\.[0-9]+)?)(ms|s|m|h|d)/gy;
	const units: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
	let ms = 0;
	while (duration.lastIndex < value.length) {
		const part = duration.exec(value);
		if (!part) return undefined;
		ms += Number(part[1]) * units[part[2]!]!;
	}
	return isoDate(now + Math.ceil(ms));
}

export function requestRateLimitsFromHeaders(headers: Record<string, string>, now: number): RequestRateLimit[] {
	return (["requests", "tokens"] as const).flatMap((kind) => {
		const limit = number(headers[`x-ratelimit-limit-${kind}`]);
		const remaining = number(headers[`x-ratelimit-remaining-${kind}`]);
		if (limit === undefined && remaining === undefined) return [];
		const resetsAt = requestResetTime(headers[`x-ratelimit-reset-${kind}`], now);
		return [
			{
				kind,
				...(limit === undefined ? {} : { limit }),
				...(remaining === undefined ? {} : { remaining }),
				...(resetsAt === undefined ? {} : { resetsAt }),
			},
		];
	});
}

const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function uuidField(value: unknown): string | undefined {
	const uuid = object(value)?.uuid;
	return typeof uuid === "string" && UUID.test(uuid) ? uuid.toLowerCase() : undefined;
}

/** The Claude account and organization of a token with the user:profile scope, or nothing when the profile is unreadable. */
export async function fetchClaudeAccountIdentity(
	token: string,
	signal: AbortSignal,
	fetcher: typeof fetch = globalThis.fetch,
): Promise<{ accountUuid: string; organizationUuid: string } | undefined> {
	try {
		const response = await fetcher(CLAUDE_PROFILE_URL, {
			headers: {
				accept: "application/json",
				authorization: `Bearer ${token}`,
				"anthropic-beta": "oauth-2025-04-20",
				"x-app": "cli",
			},
			signal,
		});
		if (!response.ok) return undefined;
		const payload = object(await response.json());
		const accountUuid = uuidField(payload?.account);
		const organizationUuid = uuidField(payload?.organization);
		return accountUuid && organizationUuid ? { accountUuid, organizationUuid } : undefined;
	} catch {
		signal.throwIfAborted();
		return undefined;
	}
}
