import type { Component, TuiMouseEvent } from "@bastani/atomic-tui";
import type { MessageRenderer } from "../../../core/extensions/types.ts";
import { CustomMessageComponent } from "./custom-message.ts";
import {
	type NoticeGroupMemberSummary,
	type NoticeGroupState,
	renderNoticeGroupMemberRow,
	renderNoticeGroupSummaryRow,
} from "./notice-group-tracker.ts";
import { disposeRenderer } from "./renderer-disposal.js";
import { blockRows, type ClickExpandableBlock, type RowRange, rowsFrom } from "./transcript-block-clicks.ts";

export interface NoticeGroupMemberInput {
	readonly component: Component;
	readonly summary: NoticeGroupMemberSummary;
}

interface MountedMember {
	readonly component: Component;
	readonly summary: NoticeGroupMemberSummary;
	expanded: boolean;
	expandedEpoch: number;
	syncedExpanded: boolean;
	strippedLeadingBlank: boolean;
}

type ExpandableMember = Partial<{
	setExpanded(expanded: boolean): void;
	setOutputPad(outputPad: number): void;
	setCustomRenderer(renderer: MessageRenderer | undefined): boolean;
	dispose(): void;
}>;

export class NoticeGroupComponent implements ClickExpandableBlock {
	readonly ownsLeadingSpacer = true;
	readonly expandsOnClick = true;
	readonly group: NoticeGroupState;
	private readonly members: MountedMember[] = [];
	private outputPad: number;
	private readonly requestRender: () => void;
	private expandMode: "compact" | "full";
	private disposed = false;
	private memberSpans: Array<{ readonly start: number; readonly end: number }> = [];
	private spansWidth = -1;
	private spansRevision = -1;
	private paintedRows = 0;
	private renderRevision = 0;

	constructor(
		group: NoticeGroupState,
		initialMembers: readonly NoticeGroupMemberInput[],
		outputPad: number,
		requestRender: () => void,
		globalExpanded = false,
	) {
		this.group = group;
		this.outputPad = outputPad;
		this.requestRender = requestRender;
		this.expandMode = globalExpanded ? "full" : "compact";
		for (const item of initialMembers) {
			const startExpanded = this.group.groupExpanded && this.expandMode === "full";
			this.members.push({
				component: item.component,
				summary: item.summary,
				expanded: startExpanded,
				expandedEpoch: this.group.collapseEpoch,
				syncedExpanded: false,
				strippedLeadingBlank: false,
			});
		}
	}

	get memberCount(): number {
		return this.members.length;
	}

	appendMember(component: Component, summary: NoticeGroupMemberSummary): void {
		if (this.disposed) return;
		const startExpanded = this.group.groupExpanded && this.expandMode === "full";
		this.members.push({
			component,
			summary,
			expanded: startExpanded,
			expandedEpoch: this.group.collapseEpoch,
			syncedExpanded: false,
			strippedLeadingBlank: false,
		});
		this.renderRevision += 1;
		this.requestRender();
	}

	prependMember(component: Component, summary: NoticeGroupMemberSummary): void {
		if (this.disposed) return;
		const startExpanded = this.group.groupExpanded && this.expandMode === "full";
		this.members.unshift({
			component,
			summary,
			expanded: startExpanded,
			expandedEpoch: this.group.collapseEpoch,
			syncedExpanded: false,
			strippedLeadingBlank: false,
		});
		this.renderRevision += 1;
	}

	isExpanded(): boolean {
		return this.group.groupExpanded;
	}

	setExpanded(expanded: boolean): void {
		if (this.disposed) return;
		this.expandMode = expanded ? "full" : "compact";
		this.group.groupExpanded = expanded;
		if (!expanded) {
			this.group.collapseEpoch += 1;
			for (const member of this.members) {
				member.expanded = false;
				if (member.syncedExpanded) {
					(member.component as ExpandableMember).setExpanded?.(false);
					member.syncedExpanded = false;
				}
			}
		} else {
			for (const member of this.members) {
				member.expanded = true;
				member.expandedEpoch = this.group.collapseEpoch;
			}
		}
		this.group.version += 1;
		this.renderRevision += 1;
	}

	setOutputPad(outputPad: number): void {
		if (this.disposed || this.outputPad === outputPad) return;
		this.outputPad = outputPad;
		for (const member of this.members) {
			if (member.syncedExpanded) (member.component as ExpandableMember).setOutputPad?.(outputPad);
		}
		this.renderRevision += 1;
	}

	refreshCustomMessageRenderers(
		types: ReadonlySet<string>,
		getRenderer: (customType: string) => MessageRenderer | undefined,
	): boolean {
		if (this.disposed || types.size === 0) return false;
		let changed = false;
		for (const member of this.members) {
			if (member.component instanceof CustomMessageComponent && types.has(member.component.customType)) {
				if (member.component.setCustomRenderer(getRenderer(member.component.customType))) changed = true;
			}
		}
		if (changed) this.renderRevision += 1;
		return changed;
	}

	clickArea(width: number): RowRange | undefined {
		if (this.disposed || width < 1) return undefined;
		if (!this.group.groupExpanded) return rowsFrom(1, 2);
		if (this.spansWidth !== width || this.spansRevision !== this.renderRevision) return rowsFrom(1, 2);
		return rowsFrom(1, this.paintedRows);
	}

	rendererClickTargetAtRow(
		row: number,
		width: number,
		_height?: number,
	): { readonly component: Component; readonly row: number; readonly height: number } | null {
		if (this.disposed || !this.group.groupExpanded || row <= 1) return null;
		if (this.spansWidth !== width || this.spansRevision !== this.renderRevision) {
			return null;
		}
		const index = this.findMemberAtRow(row);
		if (index < 0) return null;
		const member = this.members[index]!;
		if (!(member.expanded && member.expandedEpoch === this.group.collapseEpoch)) return null;
		const span = this.memberSpans[index]!;
		const bodyHeight = span.end - span.start;
		const localRow = row - span.start;
		const offset = member.strippedLeadingBlank ? 1 : 0;
		return {
			component: member.component,
			row: localRow + offset,
			height: bodyHeight + offset,
		};
	}

	handleMouse(event: TuiMouseEvent) {
		const target = this.rendererClickTargetAtRow(event.y, event.width, event.height);
		if (!target?.component.handleMouse) return undefined;
		return target.component.handleMouse({
			...event,
			y: target.row,
			height: target.height,
		});
	}

	prepareRowClick(row: number, width: number): (() => boolean | undefined) | null {
		if (this.disposed) return null;
		if (!this.group.groupExpanded) {
			return () => {
				if (this.disposed || this.group.groupExpanded) return undefined;
				this.group.groupExpanded = true;
				this.expandMode = "compact";
				this.group.version += 1;
				this.renderRevision += 1;
				this.requestRender();
				return true;
			};
		}
		const sawCollapseEpoch = this.group.collapseEpoch;
		if (row <= 1) {
			return () => {
				if (this.disposed || !this.group.groupExpanded || this.group.collapseEpoch !== sawCollapseEpoch) {
					return undefined;
				}
				this.group.groupExpanded = false;
				this.expandMode = "compact";
				this.group.collapseEpoch += 1;
				this.group.version += 1;
				for (const member of this.members) {
					member.expanded = false;
					if (member.syncedExpanded) {
						(member.component as ExpandableMember).setExpanded?.(false);
						member.syncedExpanded = false;
					}
				}
				this.renderRevision += 1;
				this.requestRender();
				return false;
			};
		}
		if (this.spansWidth !== width || this.spansRevision !== this.renderRevision) {
			return null;
		}
		const index = this.findMemberAtRow(row);
		if (index < 0) return null;
		const member = this.members[index]!;
		const sawMemberExpanded = member.expanded && member.expandedEpoch === sawCollapseEpoch;
		return () => {
			if (
				this.disposed ||
				!this.group.groupExpanded ||
				this.group.collapseEpoch !== sawCollapseEpoch ||
				!this.members.includes(member)
			) {
				return undefined;
			}
			const currently = member.expanded && member.expandedEpoch === this.group.collapseEpoch;
			if (currently !== sawMemberExpanded) return undefined;
			const next = !currently;
			member.expanded = next;
			member.expandedEpoch = this.group.collapseEpoch;
			(member.component as ExpandableMember).setOutputPad?.(this.outputPad);
			(member.component as ExpandableMember).setExpanded?.(next);
			member.syncedExpanded = next;
			this.renderRevision += 1;
			this.requestRender();
			return next;
		};
	}

	toggleClickAtRow(row: number, width: number): boolean | undefined {
		const action = this.prepareRowClick(row, width);
		return action ? action() : undefined;
	}

	private findMemberAtRow(row: number): number {
		let lo = 0;
		let hi = this.memberSpans.length - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			const span = this.memberSpans[mid]!;
			if (row < span.start) hi = mid - 1;
			else if (row >= span.end) lo = mid + 1;
			else return mid;
		}
		return -1;
	}

	render(width: number): string[] {
		if (this.disposed || width < 1) return [];
		if (!this.group.groupExpanded) {
			return blockRows(["", ...renderNoticeGroupSummaryRow(this.group, width, this.outputPad, false)]);
		}
		const rows: string[] = ["", ...renderNoticeGroupSummaryRow(this.group, width, this.outputPad, true)];
		const spans: Array<{ readonly start: number; readonly end: number }> = [];
		for (let index = 0; index < this.members.length; index += 1) {
			const member = this.members[index]!;
			const start = rows.length;
			const expanded = member.expanded && member.expandedEpoch === this.group.collapseEpoch;
			if (expanded) {
				if (!member.syncedExpanded) {
					(member.component as ExpandableMember).setOutputPad?.(this.outputPad);
					(member.component as ExpandableMember).setExpanded?.(true);
					member.syncedExpanded = true;
				}
				const rendered = member.component.render(width);
				const hadBlank = rendered.length > 0 && rendered[0] === "";
				member.strippedLeadingBlank = hadBlank;
				const body = hadBlank ? rendered.slice(1) : rendered;
				if (body.length > 0) {
					for (const line of body) rows.push(line);
				} else {
					member.strippedLeadingBlank = false;
					for (const line of renderNoticeGroupMemberRow(member.summary, width, this.outputPad, index === 0)) {
						rows.push(line);
					}
				}
			} else {
				member.strippedLeadingBlank = false;
				for (const line of renderNoticeGroupMemberRow(member.summary, width, this.outputPad, index === 0)) {
					rows.push(line);
				}
			}
			spans.push({ start, end: rows.length });
		}
		this.memberSpans = spans;
		this.spansWidth = width;
		this.spansRevision = this.renderRevision;
		this.paintedRows = rows.length;
		return blockRows(rows);
	}

	invalidate(): void {
		if (this.disposed) return;
		this.renderRevision += 1;
		if (!this.group.groupExpanded) return;
		for (const member of this.members) {
			if (member.expanded && member.expandedEpoch === this.group.collapseEpoch) {
				member.component.invalidate();
			}
		}
	}

	disposeRemoteChildren(): void {
		this.dispose();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const member of this.members) {
			disposeRenderer(member.component);
		}
		this.members.length = 0;
		this.memberSpans = [];
	}
}
