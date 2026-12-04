import {
	type Component,
	getCapabilities,
	getKeybindings,
	HStack,
	hyperlink,
	matchesKey,
	replaceControlCharacters,
	ScrollView,
	type ScrollViewScrollbar,
	stripTerminalSequences,
	truncateToWidth,
	VStack,
	visibleWidth,
	wrapTextWithAnsi,
} from "@bastani/atomic-tui";
import { renderLayoutFrame } from "@bastani/atomic-tui/dist/layout.js";
import { type AccountUsage, mergeSameAccountUsage, type UsageRow } from "../../../core/subscription-usage.js";
import type { UsageWindow } from "../../../core/subscription-usage-endpoints.js";
import {
	sanitizedUnlimitedWindows,
	sanitizeUsageLabel,
	usageDetailLines,
	usageServiceName,
} from "../../../core/subscription-usage-format.js";
import {
	CHATGPT_MANAGE_USAGE_LABEL,
	limitReachedDescription,
	normalizeOpenAiLimitReached,
} from "../../../core/subscription-usage-openai-direct.js";
import { webUrl } from "../../../utils/web-url.js";
import { theme } from "../theme/theme.js";
import { DynamicBorder } from "./dynamic-border.ts";
import { navActionText, navFirstKeyText } from "./nav-keys.ts";
import { formatWorkingElapsed } from "./working-run-meter.ts";

interface UsageSelectorOptions {
	list(): Promise<UsageRow[]>;
	load(provider: string, refresh: boolean): Promise<AccountUsage>;
	observed?(): Promise<AccountUsage[]>;
	currentProvider?(): string | undefined;
	openUrl?(url: string): void;
	requestRender(): void;
	close(): void;
	terminalRows(): number;
	scrollbar?(): ScrollViewScrollbar;
}

const OBSERVATION_POLL_MS = 1_000;

function fixedLines(lines: string[]): Component {
	return { render: () => lines, invalidate() {} };
}

function hasWindows(row: UsageRow | undefined): row is Extract<AccountUsage, { status: "ready" }> {
	return row?.status === "ready" && row.windows.length > 0;
}

function limitOf(row: UsageRow | undefined) {
	return row?.status === "ready" ? normalizeOpenAiLimitReached(row.limitReached) : undefined;
}

function unlimitedOf(row: UsageRow | undefined): string[] {
	return row?.status === "ready" ? sanitizedUnlimitedWindows(row.unlimitedWindows) : [];
}

function fallbackDetailLines(row: UsageRow | undefined, now: number): string[] {
	if (row?.status !== "ready") return [];
	return usageDetailLines({ ...row, windows: [], limitReached: undefined, unlimitedWindows: undefined }, now)
		.map(sanitizeUsageLabel)
		.filter((line) => line.length > 0);
}

function hasVisibleUsage(row: UsageRow | undefined): row is Extract<AccountUsage, { status: "ready" }> {
	return (
		hasWindows(row) ||
		limitOf(row) !== undefined ||
		unlimitedOf(row).length > 0 ||
		fallbackDetailLines(row, 0).length > 0
	);
}

function rowObservedAt(row: UsageRow | undefined): string | undefined {
	if (!row || row.status === "loading" || row.status === "failed") return undefined;
	return row.observedAt;
}

function rowObservedMs(row: UsageRow | undefined): number | undefined {
	const value = rowObservedAt(row);
	if (!value) return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : undefined;
}

function rowSignature(row: UsageRow): string {
	if (row.status === "ready") {
		return JSON.stringify({
			name: row.name,
			status: row.status,
			windows: row.windows,
			unlimitedWindows: unlimitedOf(row),
			limitReached: limitOf(row),
			rateLimits: row.rateLimits,
			credits: row.credits,
			creditCap: row.creditCap,
			extraUsage: row.extraUsage,
			plan: row.plan,
			resetCredits: row.resetCredits,
			usageUrl: row.usageUrl,
			usageAccount: row.usageAccount,
		});
	}
	if (row.status === "unavailable") {
		return JSON.stringify({
			name: row.name,
			status: row.status,
			reason: row.reason,
			usageUrl: row.usageUrl,
			usageAccount: row.usageAccount,
		});
	}
	return JSON.stringify({ name: row.name, status: row.status });
}

function manageUrlForRow(row: UsageRow): string | undefined {
	const limit = limitOf(row);
	if (limit) return limit.actionUrl ? webUrl(limit.actionUrl) : undefined;
	if (row.status === "unavailable" && row.usageUrl) return webUrl(row.usageUrl);
	if (row.status === "ready" && row.usageUrl) return webUrl(row.usageUrl);
	return undefined;
}

function safeLabel(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text)).replace(/\s+/g, " ");
}

function compactDuration(ms: number): string {
	return formatWorkingElapsed(ms).replace(/ 0[smh]$/, "");
}

function windowLabel(window: UsageWindow): string {
	return window.durationSeconds ? `${window.label} (${compactDuration(window.durationSeconds * 1000)})` : window.label;
}

function resetLabel(window: UsageWindow, now: number): string {
	if (!window.resetsAt) return "Reset time not reported";
	const remaining = Date.parse(window.resetsAt) - now;
	return remaining <= 0 ? "Reset due" : `Resets in ${compactDuration(remaining)}`;
}

function windowLines(window: UsageWindow, width: number, labelWidth: number, now: number): string[] {
	const label = windowLabel(window).padEnd(labelWidth);
	const tone = window.usedPercent >= 95 ? "error" : window.usedPercent >= 80 ? "warning" : "text";
	const marker = theme.getStyleLevel() === 0 ? (tone === "error" ? " !!" : tone === "warning" ? " !" : "") : "";
	const percent = theme.fg(tone, `${window.usedPercent}% used${marker}`);
	const reset = theme.fg("muted", resetLabel(window, now));
	const available = width - visibleWidth(`${label}  ${percent}  ${reset}`) - 2;
	const size = Math.min(width, Math.max(4, Math.min(12, available)));
	const fill =
		window.usedPercent >= 100
			? size
			: window.usedPercent === 0
				? 0
				: Math.max(1, Math.floor((window.usedPercent / 100) * size));
	const bar = `${theme.fg(tone, "█".repeat(fill))}${theme.fg("dim", "░".repeat(size - fill))}`;
	const gauge = `${bar}  ${percent}`;
	const summary = `${label}  ${gauge}`;
	const line = `${summary}  ${reset}`;
	if (visibleWidth(line) <= width) return [line];
	return [
		...(visibleWidth(summary) <= width
			? [summary]
			: [...wrapTextWithAnsi(label.trimEnd(), width), ...wrapTextWithAnsi(gauge, width)]),
		...wrapTextWithAnsi(reset, width),
	];
}

function unlimitedLines(label: string, width: number, labelWidth: number): string[] {
	const padded = label.padEnd(labelWidth);
	const status = theme.fg("text", "Unlimited");
	const line = `${padded}  ${status}`;
	if (visibleWidth(line) <= width) return [line];
	return [...wrapTextWithAnsi(label, width), ...wrapTextWithAnsi(status, width)];
}

export class UsageSelector implements Component {
	readonly capturesViewportInput = true;
	private readonly rows = new Map<string, UsageRow>();
	private readonly watermarks = new Map<string, number>();
	private readonly refreshingProviders = new Set<string>();
	private loading = false;
	private checkingRevision: number | undefined;
	private poll?: ReturnType<typeof setInterval>;
	private revision = 0;
	private readonly viewport: ScrollView;
	private readonly border = new DynamicBorder();
	private readonly options: UsageSelectorOptions;

	constructor(options: UsageSelectorOptions) {
		this.options = options;
		this.viewport = new ScrollView(
			{ render: (width) => this.renderBody(width), invalidate() {} },
			{ scrollbarThumbStyle: (text) => theme.bg("scrollbarThumb", text) },
		);
		void this.reload(false);
		if (options.observed) this.poll = setInterval(() => this.checkObservations(), OBSERVATION_POLL_MS).unref();
	}

	dispose(): void {
		clearInterval(this.poll);
		this.viewport.setScrollbar("hidden");
		this.refreshingProviders.clear();
		this.checkingRevision = undefined;
		this.revision++;
	}

	invalidate(): void {}

	private async reload(refresh: boolean): Promise<void> {
		const revision = ++this.revision;
		this.loading = true;
		this.refreshingProviders.clear();
		try {
			const rows = await this.options.list();
			if (revision !== this.revision) return;
			const nextProviders = new Set(rows.map((row) => row.provider));
			for (const provider of this.watermarks.keys()) {
				if (!nextProviders.has(provider)) this.watermarks.delete(provider);
			}
			const previous = new Map(this.rows);
			this.rows.clear();
			for (const row of rows) {
				const prior = previous.get(row.provider);
				this.rows.set(
					row.provider,
					!refresh && row.status === "loading" && prior && hasVisibleUsage(prior) ? prior : row,
				);
				if (refresh && row.status === "loading") this.refreshingProviders.add(row.provider);
				const ms = rowObservedMs(row);
				if (ms !== undefined)
					this.watermarks.set(row.provider, Math.max(this.watermarks.get(row.provider) ?? 0, ms));
			}
			this.options.requestRender();
			if (!refresh) this.checkObservations();
			await Promise.all(
				rows.map(async (row) => {
					if (row.status !== "loading") return;
					try {
						const result = await this.options.load(row.provider, refresh).catch(() => undefined);
						if (revision === this.revision && result) this.update(result, false, refresh);
					} finally {
						if (revision === this.revision) this.refreshingProviders.delete(row.provider);
					}
				}),
			);
			if (refresh && revision === this.revision) this.checkObservations();
		} catch {
			// Keep existing rows when an account check fails.
		} finally {
			if (revision === this.revision) {
				this.refreshingProviders.clear();
				this.loading = false;
				this.options.requestRender();
			}
		}
	}

	private update(row: AccountUsage, fromPoll: boolean, explicitRefresh = false): void {
		const current = this.rows.get(row.provider);
		if (!current) return;
		if (fromPoll && this.refreshingProviders.has(row.provider)) return;
		const watermark = this.watermarks.get(row.provider);
		const incomingMs = rowObservedMs(row);
		const incomingVisible = hasVisibleUsage(row);
		const currentVisible = hasVisibleUsage(current);
		const isConfirmedClear =
			incomingMs !== undefined &&
			((row.status === "unavailable" && row.reason === "not_observed") ||
				(row.status === "ready" && !incomingVisible));
		if (explicitRefresh && !fromPoll) {
			this.watermarks.set(row.provider, Math.max(watermark ?? 0, incomingMs ?? Date.now()));
			if (rowSignature(current) === rowSignature(row)) return;
			this.rows.set(row.provider, row);
			this.options.requestRender();
			return;
		}
		if (fromPoll && !incomingVisible && !isConfirmedClear) return;
		if (watermark !== undefined) {
			if (incomingMs === undefined) return;
			if (fromPoll && current.status !== "loading" ? incomingMs <= watermark : incomingMs < watermark) return;
		} else if (currentVisible && !incomingVisible && !isConfirmedClear) {
			return;
		}
		if (incomingMs !== undefined) this.watermarks.set(row.provider, Math.max(watermark ?? 0, incomingMs));
		else if (!fromPoll && incomingVisible) this.watermarks.set(row.provider, Math.max(watermark ?? 0, Date.now()));
		if (rowSignature(current) === rowSignature(row)) return;
		this.rows.set(row.provider, row);
		this.options.requestRender();
	}

	private checkObservations(): void {
		const revision = this.revision;
		if (this.checkingRevision === revision || !this.options.observed || !this.rows.size) return;
		this.checkingRevision = revision;
		void this.options
			.observed()
			.then(
				(rows) => {
					if (revision !== this.revision) return;
					for (const row of rows) this.update(row, true);
				},
				() => {},
			)
			.finally(() => {
				if (this.checkingRevision === revision) this.checkingRevision = undefined;
			});
	}

	private sortedRows(): UsageRow[] {
		const current = this.options.currentProvider?.();
		return mergeSameAccountUsage(Array.from(this.rows.values()))
			.map((row) => {
				const hasFinite = hasWindows(row);
				const tier = limitOf(row) !== undefined ? 3 : hasFinite ? 2 : hasVisibleUsage(row) ? 1 : 0;
				const finitePercents = hasFinite
					? row.windows.map((window) => window.usedPercent).filter((value) => Number.isFinite(value))
					: [];
				const highestFinite = finitePercents.length ? Math.max(...finitePercents) : 0;
				return { row, tier, highestFinite };
			})
			.sort(
				(a, b) =>
					b.tier - a.tier ||
					b.highestFinite - a.highestFinite ||
					Number(b.row.provider === current) - Number(a.row.provider === current) ||
					a.row.name.localeCompare(b.row.name) ||
					a.row.provider.localeCompare(b.row.provider),
			)
			.map(({ row }) => row);
	}

	private activeManageUsageUrl(): string | undefined {
		for (const row of this.sortedRows()) {
			const url = manageUrlForRow(row);
			if (url) return url;
		}
		return undefined;
	}

	handleInput(data: string): boolean {
		const keys = getKeybindings();
		if (keys.matches(data, "tui.select.cancel")) this.options.close();
		else if (matchesKey(data, "m") && this.options.openUrl) {
			const target = this.activeManageUsageUrl();
			if (target) {
				try {
					this.options.openUrl(target);
				} catch {
					// Browser launcher failures must not interrupt the usage panel.
				}
			} else return false;
		} else if (matchesKey(data, "r") && !this.loading) void this.reload(true);
		else if (matchesKey(data, "up") || keys.matches(data, "tui.altScreen.lineUp")) this.viewport.scrollBy(-1);
		else if (matchesKey(data, "down") || keys.matches(data, "tui.altScreen.lineDown")) this.viewport.scrollBy(1);
		else if (keys.matches(data, "tui.altScreen.pageUp")) this.viewport.scrollBy(-this.viewport.viewportHeight);
		else if (keys.matches(data, "tui.altScreen.pageDown")) this.viewport.scrollBy(this.viewport.viewportHeight);
		else if (matchesKey(data, "home") || keys.matches(data, "tui.altScreen.top")) this.viewport.scrollToStart();
		else if (matchesKey(data, "end") || keys.matches(data, "tui.altScreen.bottom")) this.viewport.scrollToEnd();
		else return false;
		return true;
	}

	private renderBody(inner: number): string[] {
		const body: string[] = [];
		const now = Date.now();
		const add = (value: string) => body.push(...wrapTextWithAnsi(value, inner));
		const rows = this.sortedRows();
		const indent = inner >= 20 ? "  " : "";
		const detailWidth = inner - indent.length;
		const noColorMarker = theme.getStyleLevel() === 0 ? " !!" : "";
		for (const row of rows) {
			if (body.length) body.push("");
			const id = row.provider === row.name ? "" : theme.fg("muted", ` · ${safeLabel(row.provider)}`);
			add(`${theme.bold(safeLabel(row.name))}${id}`);
			const sameAccount = "sameAccount" in row ? row.sameAccount : undefined;
			if (sameAccount?.length) {
				const logins = sameAccount.map((login) =>
					login.provider === login.name
						? safeLabel(login.name)
						: `${safeLabel(login.name)} · ${safeLabel(login.provider)}`,
				);
				for (const line of wrapTextWithAnsi(
					theme.fg("muted", `Same account as ${logins.join(", ")}`),
					detailWidth,
				)) {
					body.push(`${indent}${line}`);
				}
			}
			const limit = limitOf(row);
			const unlimited = unlimitedOf(row);
			const hasFinite = hasWindows(row);
			const fallbackLines = !limit && !hasFinite && !unlimited.length ? fallbackDetailLines(row, now) : [];
			const labelWidth =
				hasFinite || unlimited.length
					? Math.min(
							18,
							Math.max(
								...(hasFinite ? row.windows.map((window) => windowLabel(window).length) : []),
								...unlimited.map((label) => label.length),
							),
						)
					: 0;
			if (limit) {
				for (const line of wrapTextWithAnsi(
					theme.fg("error", `Usage limit reached${noColorMarker}`),
					detailWidth,
				)) {
					body.push(`${indent}${line}`);
				}
				for (const line of wrapTextWithAnsi(theme.fg("muted", limitReachedDescription(limit)), detailWidth)) {
					body.push(`${indent}${line}`);
				}
				const safeUrl = limit.actionUrl ? webUrl(limit.actionUrl) : undefined;
				if (safeUrl) {
					const label = safeUrl.replace(/^https:\/\//, "");
					const link = getCapabilities().hyperlinks ? hyperlink(label, safeUrl) : label;
					const action = `${theme.fg("accent", `${limit.actionLabel ?? CHATGPT_MANAGE_USAGE_LABEL}:`)} ${theme.fg("accent", link)}`;
					for (const line of wrapTextWithAnsi(action, detailWidth)) body.push(`${indent}${line}`);
				}
				if (hasFinite) {
					body.push("");
					for (const [index, window] of row.windows.entries()) {
						if (index > 0) body.push("");
						for (const line of windowLines(window, detailWidth, labelWidth, now)) body.push(`${indent}${line}`);
					}
				}
				if (unlimited.length) {
					body.push("");
					for (const label of unlimited) {
						for (const line of unlimitedLines(label, detailWidth, labelWidth)) body.push(`${indent}${line}`);
					}
				}
			} else if (hasFinite || unlimited.length) {
				if (hasFinite) {
					for (const [index, window] of row.windows.entries()) {
						if (index > 0) body.push("");
						for (const line of windowLines(window, detailWidth, labelWidth, now)) body.push(`${indent}${line}`);
					}
				}
				if (unlimited.length) {
					if (hasFinite) body.push("");
					for (const label of unlimited) {
						for (const line of unlimitedLines(label, detailWidth, labelWidth)) body.push(`${indent}${line}`);
					}
				}
			} else if (fallbackLines.length) {
				for (const line of fallbackLines) {
					for (const wrapped of wrapTextWithAnsi(theme.fg("muted", line), detailWidth)) {
						body.push(`${indent}${wrapped}`);
					}
				}
			} else {
				const usageUrl = "usageUrl" in row && row.usageUrl ? webUrl(row.usageUrl) : undefined;
				const details: string[] = [];
				if (!usageUrl || row.status !== "unavailable" || row.reason !== "not_observed")
					details.push("Not available");
				if (usageUrl) {
					const label = usageUrl.replace(/^https:\/\//, "");
					const link = getCapabilities().hyperlinks ? hyperlink(label, usageUrl) : label;
					details.push(`See usage in ${usageServiceName(usageUrl)}: ${link}`);
				}
				for (const detail of details) {
					for (const line of wrapTextWithAnsi(theme.fg("muted", detail), detailWidth)) {
						body.push(`${indent}${line}`);
					}
				}
			}
		}
		if (!this.rows.size && !this.loading) add(theme.fg("muted", "Not available"));
		return body;
	}

	render(width: number): string[] {
		const pad = width >= 20 ? "  " : "";
		const inner = Math.max(1, width - 2 * pad.length);
		const capacity = Math.max(1, Math.min(18, this.options.terminalRows() - 9));
		this.viewport.setScrollbar(this.options.scrollbar?.() ?? "hidden");
		const rowCount = this.viewport.render(inner).length;
		const bodyHeight = Math.min(rowCount, capacity);
		const bindings = getKeybindings();
		const up = navActionText(bindings, "tui.altScreen.lineUp") || "↑";
		const down = navActionText(bindings, "tui.altScreen.lineDown") || "↓";
		const scroll = up === "↑" && down === "↓" ? "↑↓" : `${up}/${down}`;
		const cancel = navFirstKeyText(bindings, "tui.select.cancel") || "esc";
		const manage = this.options.openUrl && this.activeManageUsageUrl() ? ` · ${theme.bold("m")} manage usage` : "";
		const keys = `${theme.bold(scroll)} scroll${manage} · ${theme.bold("r")} refresh · ${theme.bold(cancel)} cancel`;
		const head = [
			...this.border.render(width),
			`${pad}${truncateToWidth(theme.bold("Subscription usage"), inner)}`,
			"",
		];
		const foot = ["", `${pad}${truncateToWidth(theme.fg("muted", keys), inner)}`, ...this.border.render(width)];
		const body = pad
			? new HStack([
					{ component: fixedLines([pad]), basis: pad.length, shrink: 0 },
					{ component: this.viewport, basis: 0, grow: 1 },
					{ component: fixedLines([pad]), basis: pad.length, shrink: 0 },
				])
			: this.viewport;
		const layout = new VStack([
			{ component: fixedLines(head), basis: head.length, shrink: 0 },
			{ component: body, basis: bodyHeight },
			{ component: fixedLines(foot), basis: foot.length, shrink: 0 },
		]);
		// Render the scrollbar without exposing it to the terminal's mouse routing.
		return renderLayoutFrame(layout, width, head.length + foot.length + bodyHeight, this.options.requestRender).lines;
	}
}
