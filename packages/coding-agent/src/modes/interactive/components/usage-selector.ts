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
import type { AccountUsage, UsageRow } from "../../../core/subscription-usage.js";
import type { UsageWindow } from "../../../core/subscription-usage-endpoints.js";
import { theme } from "../theme/theme.js";
import { DynamicBorder } from "./dynamic-border.ts";
import { navActionText, navFirstKeyText } from "./nav-keys.ts";
import { formatWorkingElapsed } from "./working-run-meter.ts";

interface UsageSelectorOptions {
	list(): Promise<UsageRow[]>;
	load(provider: string, refresh: boolean): Promise<AccountUsage>;
	observed?(): Promise<AccountUsage[]>;
	currentProvider?(): string | undefined;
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

export class UsageSelector implements Component {
	readonly capturesViewportInput = true;
	private readonly rows = new Map<string, UsageRow>();
	private loading = false;
	private checking = false;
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
		this.revision++;
	}

	invalidate(): void {}

	private async reload(refresh: boolean): Promise<void> {
		const revision = ++this.revision;
		this.loading = true;
		try {
			const rows = await this.options.list();
			if (revision !== this.revision) return;
			this.rows.clear();
			for (const row of rows) this.rows.set(row.provider, row);
			this.options.requestRender();
			this.checkObservations();
			await Promise.all(
				rows.map(async (row) => {
					if (row.status !== "loading") return;
					const result = await this.options.load(row.provider, refresh).catch(() => undefined);
					if (revision === this.revision && result) this.update(result);
				}),
			);
		} catch {
			// Keep existing rows when an account check fails.
		} finally {
			if (revision === this.revision) {
				this.loading = false;
				this.options.requestRender();
			}
		}
	}

	private update(row: AccountUsage): void {
		const current = this.rows.get(row.provider);
		if (
			!current ||
			(hasWindows(current) && (!hasWindows(row) || (current.observedAt ?? "") > (row.observedAt ?? "")))
		)
			return;
		if (hasWindows(current) && hasWindows(row) && JSON.stringify(current.windows) === JSON.stringify(row.windows))
			return;
		this.rows.set(row.provider, row);
		this.options.requestRender();
	}

	private checkObservations(): void {
		if (this.checking || !this.options.observed || !this.rows.size) return;
		this.checking = true;
		const revision = this.revision;
		void this.options
			.observed()
			.then(
				(rows) => {
					if (revision !== this.revision) return;
					for (const row of rows) if (hasWindows(row)) this.update(row);
				},
				() => {},
			)
			.finally(() => {
				this.checking = false;
			});
	}

	handleInput(data: string): boolean {
		const keys = getKeybindings();
		if (keys.matches(data, "tui.select.cancel")) this.options.close();
		else if (matchesKey(data, "r") && !this.loading) void this.reload(true);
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
		const current = this.options.currentProvider?.();
		const rows = Array.from(this.rows.values(), (row) => ({
			row,
			// Accounts without figures sort below even a window with 0% used.
			highest: hasWindows(row) ? Math.max(...row.windows.map((window) => window.usedPercent)) : -1,
		}));
		rows.sort(
			(a, b) =>
				b.highest - a.highest ||
				Number(b.row.provider === current) - Number(a.row.provider === current) ||
				a.row.name.localeCompare(b.row.name) ||
				a.row.provider.localeCompare(b.row.provider),
		);
		const indent = inner >= 20 ? "  " : "";
		const detailWidth = inner - indent.length;
		for (const { row } of rows) {
			if (body.length) body.push("");
			const id = row.provider === row.name ? "" : theme.fg("muted", ` · ${safeLabel(row.provider)}`);
			add(`${theme.bold(safeLabel(row.name))}${id}`);
			if (hasWindows(row)) {
				const labelWidth = Math.min(18, Math.max(...row.windows.map((window) => windowLabel(window).length)));
				for (const [index, window] of row.windows.entries()) {
					if (index > 0) body.push("");
					for (const line of windowLines(window, detailWidth, labelWidth, now)) body.push(`${indent}${line}`);
				}
			} else {
				const usageUrl = row.status === "unavailable" ? row.usageUrl : undefined;
				let detail = "Not available";
				if (usageUrl) {
					const label = usageUrl.replace(/^https:\/\//, "");
					const link = getCapabilities().hyperlinks ? hyperlink(label, usageUrl) : label;
					detail = `See usage in ChatGPT: ${link}`;
				}
				for (const line of wrapTextWithAnsi(theme.fg("muted", detail), detailWidth)) {
					body.push(`${indent}${line}`);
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
		const keys = `${theme.bold(scroll)} scroll · ${theme.bold("r")} refresh · ${theme.bold(cancel)} cancel`;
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
