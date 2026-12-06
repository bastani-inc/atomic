import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import type { DeliveryReportItem } from "../../core/agent-session-types.js";
import { NOTICE_OVERDUE_MS } from "../../core/tasks/completion.js";

/** The footer status key of the line that says notices are overdue. */
export const DELIVERY_OVERDUE_STATUS_KEY = "atomic.delivery-overdue";

/** The line changes at most this often, so many overdue notices at once do not become noise. */
export const DELIVERY_OVERDUE_STATUS_INTERVAL_MS = 30_000;

interface OverdueItem {
	readonly label: string;
	readonly subagentSessionId: string | undefined;
	/** When the item started to wait, by `performance.now()`. */
	readonly since: number;
}

/**
 * One footer line for every notice reported overdue (`delivery_overdue`): "3 notices for 2 subagents have waited over
 * 60 s; oldest: worker-3, 94 s". It changes at most once per {@link DELIVERY_OVERDUE_STATUS_INTERVAL_MS}, clears once
 * every reported notice was delivered (`delivery_recovered`), and logs each such delivery once.
 */
export class DeliveryOverdueStatus {
	private readonly items = new Map<string, OverdueItem>();
	private shownAt: number | undefined;
	private pending: LongTimeout | undefined;
	private readonly setStatus: (text: string | undefined) => void;
	private readonly log: (message: string) => void;

	constructor(setStatus: (text: string | undefined) => void, log: (message: string) => void) {
		this.setStatus = setStatus;
		this.log = log;
	}

	overdue(item: DeliveryReportItem & { readonly waitedMs: number }): void {
		this.items.set(item.completionId, {
			label: noticeLabel(item),
			subagentSessionId: item.subagentSessionId,
			since: performance.now() - item.waitedMs,
		});
		this.update();
	}

	recovered(item: DeliveryReportItem & { readonly waitedMs: number }): void {
		if (!this.items.delete(item.completionId)) return;
		this.log(`A notice for ${noticeLabel(item)} arrived after ${seconds(item.waitedMs)} s`);
		if (this.items.size > 0) {
			this.update();
			return;
		}
		this.pending?.clear();
		this.pending = undefined;
		this.shownAt = undefined;
		this.setStatus(undefined);
	}

	/** Stop the deferred update; the line stays as it is. */
	dispose(): void {
		this.pending?.clear();
		this.pending = undefined;
	}

	private update(): void {
		if (this.pending !== undefined) return;
		const now = performance.now();
		const due = this.shownAt === undefined ? now : this.shownAt + DELIVERY_OVERDUE_STATUS_INTERVAL_MS;
		if (due <= now) {
			this.show(now);
			return;
		}
		this.pending = setLongTimeout(
			() => {
				this.pending = undefined;
				if (this.items.size > 0) this.show(performance.now());
			},
			due - now,
			{ ref: false },
		);
	}

	private show(now: number): void {
		this.shownAt = now;
		this.setStatus(overdueStatusText([...this.items.values()], now));
	}
}

/** The line for `items`, all overdue, as of `now`. */
export function overdueStatusText(items: readonly OverdueItem[], now: number): string {
	const oldest = items.reduce((first, item) => (item.since < first.since ? item : first));
	const waited = seconds(now - oldest.since);
	if (items.length === 1) return `A notice for ${oldest.label} has waited ${waited} s`;
	const subagents = new Set(
		items.flatMap((item) => (item.subagentSessionId === undefined ? [] : [item.subagentSessionId])),
	);
	const own = items.some((item) => item.subagentSessionId === undefined);
	const subagentText = `${subagents.size} ${subagents.size === 1 ? "subagent" : "subagents"}`;
	const targets = own ? (subagents.size > 0 ? `this session and ${subagentText}` : "this session") : subagentText;
	return `${items.length} notices for ${targets} have waited over ${seconds(NOTICE_OVERDUE_MS)} s; oldest: ${oldest.label}, ${waited} s`;
}

function noticeLabel(item: DeliveryReportItem): string {
	if (item.subagentSessionId === undefined) return "this session";
	return item.agentName ?? "a subagent";
}

function seconds(ms: number): number {
	return Math.round(ms / 1000);
}
