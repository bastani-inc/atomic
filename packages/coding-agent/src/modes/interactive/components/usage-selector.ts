import {
	type Component,
	matchesKey,
	replaceControlCharacters,
	stripTerminalSequences,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@bastani/atomic-tui";
import type { AccountUsage, UsageRow } from "../../../core/subscription-usage.js";
import type { UsageWindow } from "../../../core/subscription-usage-endpoints.js";
import {
	usageExtras,
	usageObservationLabel,
	usageResetLabel,
	usageWindowLabel,
} from "../../../core/subscription-usage-format.js";
import { theme } from "../theme/theme.js";
import { DynamicBorder } from "./dynamic-border.ts";

interface UsageSelectorOptions {
	list(): Promise<UsageRow[]>;
	load(provider: string, refresh: boolean, observedOnly?: boolean): Promise<AccountUsage>;
	requestRender(): void;
	close(): void;
	terminalRows(): number;
}

function hasUsage(row: UsageRow | undefined): row is Extract<AccountUsage, { status: "ready" }> {
	return (
		row?.status === "ready" &&
		Boolean(
			row.windows.length ||
				row.rateLimits?.length ||
				row.resetCredits !== undefined ||
				row.credits ||
				row.extraUsage ||
				row.creditCap ||
				row.unlimitedWindows?.length,
		)
	);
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
	private row: UsageRow | undefined;
	private loading = false;
	private pendingObservation: string | undefined;
	private revision = 0;
	private offset = 0;
	private maxOffset = 0;
	private readonly border = new DynamicBorder();
	private readonly options: UsageSelectorOptions;

	constructor(options: UsageSelectorOptions) {
		this.options = options;
		void this.reload(false);
	}

	dispose(): void {
		this.revision++;
	}

	invalidate(): void {}

	private async reload(refresh: boolean): Promise<void> {
		const revision = ++this.revision;
		this.loading = true;
		this.pendingObservation = undefined;
		this.offset = 0;
		this.row = undefined;
		this.options.requestRender();
		try {
			const row = (await this.options.list()).find((account) => account.current);
			if (revision !== this.revision) return;
			this.row = row;
			const observed = this.pendingObservation;
			this.pendingObservation = undefined;
			if (row && observed) this.observed(observed);
			if (row?.status !== "loading") return;
			this.options.requestRender();
			const result = await this.options.load(row.provider, refresh);
			if (revision === this.revision && (hasUsage(result) || !hasUsage(this.row))) this.row = result;
		} catch {
			// Keep the account visible even if the provider cannot supply usage.
		} finally {
			if (revision === this.revision) {
				this.loading = false;
				this.options.requestRender();
			}
		}
	}

	observed(provider: string): void {
		const row = this.row;
		if (!row) {
			if (this.loading) this.pendingObservation = provider;
			return;
		}
		if (row.provider !== provider || (hasUsage(row) && row.source === "live")) return;
		const revision = this.revision;
		void this.options.load(provider, false, true).then(
			(result) => {
				if (revision !== this.revision || !hasUsage(result) || (hasUsage(this.row) && this.row.source === "live"))
					return;
				this.row = result;
				this.options.requestRender();
			},
			() => {},
		);
	}

	private scroll(delta: number): boolean {
		const before = this.offset;
		this.offset = Math.max(0, Math.min(this.maxOffset, before + delta));
		return this.offset !== before;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return undefined;
		return { handled: true, render: this.scroll(Math.sign(event.wheelDelta)) };
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) this.options.close();
		else if (matchesKey(data, "r") && !this.loading) void this.reload(true);
		else if (matchesKey(data, "up")) this.scroll(-1);
		else if (matchesKey(data, "down")) this.scroll(1);
	}

	render(width: number): string[] {
		const pad = width >= 20 ? "  " : "";
		const inner = Math.max(1, width - 2 * pad.length);
		const body: string[] = [];
		const now = Date.now();
		const add = (value: string) => body.push(...wrapTextWithAnsi(value, inner));
		const row = this.row;
		if (row) {
			const id = row.provider === row.name ? "" : theme.fg("muted", ` · ${safeLabel(row.provider)}`);
			add(`${theme.bold(safeLabel(row.name))}${id}`);
		}
		if (hasUsage(row)) {
			const labelWidth = Math.min(18, Math.max(0, ...row.windows.map((window) => usageWindowLabel(window).length)));
			if (row.source === "last_request" && row.rateLimits?.length)
				add(theme.fg("muted", usageObservationLabel(row)));
			for (const window of row.windows) body.push(...windowLines(window, inner, labelWidth, now));
			for (const extra of usageExtras(row, now)) add(theme.fg("muted", extra));
		} else if (row || !this.loading) add(theme.fg("muted", "Not available"));
		const capacity = Math.max(1, Math.min(18, this.options.terminalRows() - 9));
		this.maxOffset = Math.max(0, body.length - capacity);
		this.offset = Math.min(this.offset, this.maxOffset);
		const keys = `${theme.bold("Esc")} close  ${theme.bold("r")} refresh${this.maxOffset ? `  ${theme.bold("↑ ↓")} scroll` : ""}`;
		const content = [
			theme.bold("Subscription usage"),
			"",
			...body.slice(this.offset, this.offset + capacity),
			"",
			theme.fg("muted", keys),
		];
		return [
			...this.border.render(width),
			...content.map((line) => `${pad}${truncateToWidth(line, inner)}`),
			...this.border.render(width),
		];
	}
}
