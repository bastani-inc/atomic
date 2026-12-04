import { replaceControlCharacters, stripTerminalSequences } from "@bastani/atomic-tui";
import type { UsageDetails, UsageWindow } from "./subscription-usage-endpoints.js";
import { limitReachedDescription, normalizeOpenAiLimitReached } from "./subscription-usage-openai-direct.js";

export function sanitizeUsageLabel(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text)).replace(/\s+/g, " ").trim();
}

export function sanitizedUnlimitedWindows(unlimitedWindows: readonly string[] | undefined): string[] {
	if (!Array.isArray(unlimitedWindows)) return [];
	const seen = new Set<string>();
	const labels: string[] = [];
	for (const raw of unlimitedWindows) {
		if (typeof raw !== "string") continue;
		const label = sanitizeUsageLabel(raw);
		if (!label || seen.has(label)) continue;
		seen.add(label);
		labels.push(label);
	}
	return labels;
}

function duration(seconds: number, maxUnits = 2): string {
	let remaining = Math.ceil(seconds);
	const parts: string[] = [];
	for (const [size, unit] of [
		[86400, "d"],
		[3600, "h"],
		[60, "min"],
		[1, "s"],
	] as const) {
		const count = Math.floor(remaining / size);
		remaining %= size;
		if (count) parts.push(`${count} ${unit}`);
	}
	return parts.slice(0, maxUnits).join(" ");
}

export function usageWindowLabel(window: UsageWindow): string {
	return window.durationSeconds ? `${window.label} (${duration(window.durationSeconds, 4)})` : window.label;
}

const localReset = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });

export function usageResetLabel(window: { resetsAt?: string | null }, now: number): string {
	if (!window.resetsAt) return "Reset time not reported";
	const reset = new Date(window.resetsAt);
	if (!Number.isFinite(reset.getTime())) return "Reset time not reported";
	const remaining = reset.getTime() - now;
	const relative =
		remaining <= 0
			? "Reset due"
			: remaining < 60_000
				? "Resets in <1 min"
				: `Resets in ${duration(Math.ceil(remaining / 60_000) * 60)}`;
	return `${relative} · ${localReset.format(reset)}`;
}

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });

export function usageObservationLabel(usage: UsageDetails & { observedAt: string }): string {
	const label = usage.limitReached
		? "Usage limit reached"
		: usage.rateLimits?.length
			? "Rate limit (last request)"
			: "From your last request";
	return `${label} · as of ${localReset.format(new Date(usage.observedAt))}`;
}

export function usageDetailLines(usage: UsageDetails, now: number): string[] {
	const lines: string[] = [];
	const limitReached = normalizeOpenAiLimitReached(usage.limitReached);
	if (limitReached) {
		lines.push(limitReachedDescription(limitReached));
		if (limitReached.actionUrl) {
			lines.push(`${limitReached.actionLabel ?? "Manage usage"}: ${limitReached.actionUrl}`);
		}
	}
	for (const rateLimit of usage.rateLimits ?? []) {
		const { kind, limit, remaining } = rateLimit;
		if (limit === undefined && remaining === undefined) continue;
		const capacity =
			remaining === undefined
				? `${limit?.toLocaleString()} limit`
				: `${remaining.toLocaleString()}${limit === undefined ? "" : ` / ${limit.toLocaleString()}`} remaining`;
		const label = kind === "requests" ? "Requests" : "Tokens";
		lines.push(`${label}: ${capacity} · ${usageResetLabel(rateLimit, now)}`);
	}
	const plan = typeof usage.plan === "string" ? sanitizeUsageLabel(usage.plan.replaceAll("_", " ")) : "";
	if (plan) lines.push(`Plan: ${plan}`);
	if (usage.resetCredits !== undefined) lines.push(`Reset credits: ${usage.resetCredits} available`);
	if (usage.credits) {
		const { available, balance, unlimited } = usage.credits;
		if (unlimited) lines.push("Usage credits: unlimited");
		else if (balance !== undefined) lines.push(`Usage credits: ${balance} remaining`);
		else if (available !== undefined) lines.push(`Usage credits: ${available ? "available" : "none"}`);
	}
	for (const label of sanitizedUnlimitedWindows(usage.unlimitedWindows)) lines.push(`${label}: unlimited`);
	if (usage.creditCap) {
		const { limit, remaining, reset, dailyUsed, weeklyUsed, monthlyUsed } = usage.creditCap;
		if (limit === null) lines.push("Credit cap: none set");
		else if (limit !== undefined) {
			const cap = `${dollars.format(limit)}${reset ? ` · resets ${reset}` : ""}`;
			lines.push(`Credit cap: ${cap}${remaining === undefined ? "" : ` · ${dollars.format(remaining)} left`}`);
		} else if (remaining !== undefined) {
			lines.push(`Credit cap: ${dollars.format(remaining)} left${reset ? ` · resets ${reset}` : ""}`);
		}
		const spending = [
			["today", dailyUsed],
			["this week", weeklyUsed],
			["this month", monthlyUsed],
		] as const;
		const totals = spending.flatMap(([period, used]) =>
			used === undefined ? [] : [`${dollars.format(used)} ${period}`],
		);
		if (totals.length) lines.push(`Credits used: ${totals.join(" · ")}`);
	}
	if (usage.extraUsage) {
		const { enabled, usedPercent } = usage.extraUsage;
		lines.push(`Extra usage: ${!enabled ? "off" : usedPercent === undefined ? "on" : `on · ${usedPercent}% used`}`);
	}
	return lines;
}

export function usageExtras(usage: UsageDetails, now: number): string[] {
	const lines = usageDetailLines(usage, now);
	if (!usage.windows.length && !lines.length) lines.push("No usage windows reported.");
	return lines;
}

const USAGE_SERVICES: Readonly<Record<string, string>> = {
	"chatgpt.com": "ChatGPT",
	"claude.ai": "Claude",
};

/** The service whose own usage page a usage link opens, such as "Claude" for claude.ai. */
export function usageServiceName(url: string): string {
	const host = URL.canParse(url) ? new URL(url).hostname : url;
	return USAGE_SERVICES[host] ?? host;
}
