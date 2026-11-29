import {
	type Component,
	HStack,
	matchesKey,
	replaceControlCharacters,
	ScrollView,
	type ScrollViewScrollbar,
	stripTerminalSequences,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	VStack,
	visibleWidth,
	wrapTextWithAnsi,
} from "@bastani/atomic-tui";
import { renderLayoutFrame } from "@bastani/atomic-tui/dist/layout.js";
import { LAYOUT_NODE, type StackLayoutNode } from "@bastani/atomic-tui/dist/layout-node.js";
import type { AccountUsage, UsageRow } from "../../../core/subscription-usage.js";
import type { UsageWindow } from "../../../core/subscription-usage-endpoints.js";
import { usageResetLabel, usageWindowLabel } from "../../../core/subscription-usage-format.js";
import { theme } from "../theme/theme.js";
import { DynamicBorder } from "./dynamic-border.ts";

interface UsageSelectorOptions {
	list(): Promise<UsageRow[]>;
	load(provider: string, refresh: boolean): Promise<AccountUsage>;
	observed?(): Promise<AccountUsage[]>;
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

function windowLines(window: UsageWindow, width: number, labelWidth: number, now: number): string[] {
	const label = usageWindowLabel(window);
	const percent = `${window.usedPercent}% used`;
	const reset = usageResetLabel(window, now);
	const size = width >= 36 ? 12 : 8;
	const fill =
		window.usedPercent >= 100
			? size
			: window.usedPercent === 0
				? 0
				: Math.max(1, Math.floor((window.usedPercent / 100) * size));
	const tone = window.usedPercent >= 100 ? "error" : window.usedPercent >= 80 ? "warning" : "text";
	const bar = `${theme.fg(tone, "█".repeat(fill))}${theme.fg("dim", "░".repeat(size - fill))}`;
	const aligned = `${label.padEnd(labelWidth)}  ${bar}  ${theme.fg(tone, percent.padStart(11))}  ${theme.fg("muted", reset)}`;
	if (visibleWidth(aligned) <= width) return [aligned];
	const gauge = `${bar}  ${theme.fg(tone, percent)}`;
	const time = theme.fg("muted", reset);
	return [
		...wrapTextWithAnsi(label, width),
		...(visibleWidth(`${gauge}  ${time}`) <= width
			? [`${gauge}  ${time}`]
			: [...wrapTextWithAnsi(gauge, width), ...wrapTextWithAnsi(time, width)]),
	];
}

export class UsageSelector implements Component {
	private readonly rows = new Map<string, UsageRow>();
	private loading = false;
	private checking = false;
	private poll?: ReturnType<typeof setInterval>;
	private revision = 0;
	private readonly viewport: ScrollView;
	private layout?: VStack;
	private readonly border = new DynamicBorder();
	private readonly options: UsageSelectorOptions;

	constructor(options: UsageSelectorOptions) {
		this.options = options;
		this.viewport = new ScrollView(
			{ render: (width) => this.renderBody(width), invalidate() {} },
			{ overscroll: "contain", scrollbarThumbStyle: (text) => theme.bg("scrollbarThumb", text) },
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

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return undefined;
		const remaining = this.viewport.scrollBy(event.wheelDelta);
		return { handled: true, render: remaining !== event.wheelDelta };
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) this.options.close();
		else if (matchesKey(data, "r") && !this.loading) void this.reload(true);
		else if (matchesKey(data, "up")) this.viewport.scrollBy(-1);
		else if (matchesKey(data, "down")) this.viewport.scrollBy(1);
	}

	private renderBody(inner: number): string[] {
		const body: string[] = [];
		const now = Date.now();
		const add = (value: string) => body.push(...wrapTextWithAnsi(value, inner));
		for (const row of this.rows.values()) {
			if (body.length) body.push("");
			const id = row.provider === row.name ? "" : theme.fg("muted", ` · ${safeLabel(row.provider)}`);
			add(`${theme.bold(safeLabel(row.name))}${id}`);
			if (hasWindows(row)) {
				const labelWidth = Math.min(
					18,
					Math.max(0, ...row.windows.map((window) => usageWindowLabel(window).length)),
				);
				for (const window of row.windows) body.push(...windowLines(window, inner, labelWidth, now));
			} else add(theme.fg("muted", "Not available"));
		}
		if (!this.rows.size && !this.loading) add(theme.fg("muted", "Not available"));
		return body;
	}

	[LAYOUT_NODE](): StackLayoutNode | undefined {
		return this.layout?.[LAYOUT_NODE]();
	}

	render(width: number): string[] {
		const pad = width >= 20 ? "  " : "";
		const inner = Math.max(1, width - 2 * pad.length);
		const capacity = Math.max(1, Math.min(18, this.options.terminalRows() - 9));
		this.viewport.setScrollbar(this.options.scrollbar?.() ?? "hidden");
		const rowCount = this.viewport.render(inner).length;
		const bodyHeight = Math.min(rowCount, capacity);
		const keys = `${theme.bold("Esc")} close  ${theme.bold("r")} refresh${rowCount > capacity ? `  ${theme.bold("↑ ↓")} scroll` : ""}`;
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
		this.layout = new VStack([
			{ component: fixedLines(head), basis: head.length, shrink: 0 },
			{ component: body, basis: bodyHeight },
			{ component: fixedLines(foot), basis: foot.length, shrink: 0 },
		]);
		return renderLayoutFrame(this, width, head.length + foot.length + bodyHeight, this.options.requestRender).lines;
	}
}
