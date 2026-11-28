import {
	type Component,
	matchesKey,
	replaceControlCharacters,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@bastani/atomic-tui";
import { type AccountUsage, type UsageRow, usageReason } from "../../../core/subscription-usage.js";
import type { UsageWindow } from "../../../core/subscription-usage-endpoints.js";
import {
	usageExtras,
	usageObservationLabel,
	usageResetLabel,
	usageWindowLabel,
} from "../../../core/subscription-usage-format.js";
import { theme } from "../theme/theme.js";
import { DynamicBorder } from "./dynamic-border.js";

interface UsageSelectorOptions {
	list(): Promise<UsageRow[]>;
	load(provider: string, refresh: boolean): Promise<AccountUsage>;
	requestRender(): void;
	close(): void;
	terminalRows(): number;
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
	private rows: UsageRow[] | undefined;
	private loading = false;
	private listFailed = false;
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
		this.listFailed = false;
		this.offset = 0;
		this.rows = undefined;
		this.options.requestRender();
		try {
			const rows = await this.options.list();
			if (revision !== this.revision) return;
			this.rows = rows;
			this.options.requestRender();
			await Promise.all(
				rows.map(async (row, index) => {
					if (row.status !== "loading") return;
					const result = await this.options.load(row.provider, refresh).catch(
						(): AccountUsage => ({
							...row,
							status: "failed",
							reason: "request_failed",
							message: usageReason.request_failed,
						}),
					);
					if (revision !== this.revision) return;
					rows[index] = result;
					this.options.requestRender();
				}),
			);
		} catch {
			if (revision === this.revision) this.listFailed = true;
		} finally {
			if (revision === this.revision) {
				this.loading = false;
				this.options.requestRender();
			}
		}
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) this.options.close();
		else if (matchesKey(data, "r") && !this.loading) void this.reload(true);
		else if (matchesKey(data, "up")) this.offset = Math.max(0, this.offset - 1);
		else if (matchesKey(data, "down")) this.offset = Math.min(this.maxOffset, this.offset + 1);
	}

	render(width: number): string[] {
		const pad = width >= 20 ? "  " : "";
		const inner = Math.max(1, width - 2 * pad.length);
		const body: string[] = [];
		const now = Date.now();
		const add = (value: string) => body.push(...wrapTextWithAnsi(value, inner));
		if (this.listFailed) add(theme.fg("error", "Could not read signed-in accounts."));
		else if (!this.rows) add(theme.fg("muted", "Reading signed-in accounts…"));
		else if (!this.rows.length) add(theme.fg("muted", "No signed-in accounts. Use /login to connect one."));
		else {
			const labelWidth = Math.min(
				18,
				Math.max(
					0,
					...this.rows.flatMap((row) =>
						row.status === "ready" ? row.windows.map((window) => usageWindowLabel(window).length) : [],
					),
				),
			);
			for (const [index, row] of this.rows.entries()) {
				if (index) body.push("");
				const name = safeLabel(row.name);
				const id = row.provider === row.name ? "" : theme.fg("muted", ` · ${safeLabel(row.provider)}`);
				const current = row.current ? theme.fg("accent", " · Current") : "";
				add(`${theme.bold(name)}${current}${id}`);
				if (row.status === "loading") add(theme.fg("muted", "Loading usage…"));
				else if (row.status === "ready") {
					if (row.source === "recent_response") add(theme.fg("muted", `From a recent response. ${row.message}`));
					if (row.source === "last_request") add(theme.fg("muted", usageObservationLabel(row)));
					for (const window of row.windows) body.push(...windowLines(window, inner, labelWidth, now));
					for (const extra of usageExtras(row, now)) add(theme.fg("muted", extra));
				} else add(theme.fg(row.status === "failed" ? "error" : "muted", row.message));
			}
		}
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
