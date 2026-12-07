import type { TextContent } from "@bastani/atomic-ai/compat";
import type { Component } from "@bastani/atomic-tui";
import { Box, Container, Markdown, type MarkdownTheme, Spacer, Text } from "@bastani/atomic-tui";
import type { MarkdownTransformer, MessageRenderer } from "../../../core/extensions/types.ts";
import type { CustomMessage } from "../../../core/messages.ts";
import { TASK_COMPLETION_MESSAGE_TYPE } from "../../../core/tasks/completion.js";
import { TASK_HEARTBEAT_MESSAGE_TYPE } from "../../../core/tasks/heartbeat-notice.js";
import { stripTerminalControls } from "../../../utils/ansi.js";
import { getMarkdownTheme, theme } from "../theme/theme.js";
import { renderCoreCustomMessage } from "./core-custom-messages.js";
import { keyHint, keyText } from "./keybinding-hints.js";
import { createMarkdownTransform, hasExtensionMarkdownTransform } from "./markdown-transform.ts";
import {
	isNoticeMemberExpanded,
	type NoticeGroupRole,
	renderNoticeGroupMemberRow,
	renderNoticeGroupSummaryRow,
} from "./notice-group-tracker.ts";
import { declaresHistoryReplayable, disposeRenderer } from "./renderer-disposal.js";
import { TaskCompletionMessage, type TaskCompletionMessageOptions } from "./task-completion-message.js";
import { heartbeatDetailsFrom, TaskHeartbeatMessage } from "./task-heartbeat-message.js";
import { ToolBlock } from "./tool-block.ts";
import { blockRows, type RowRange, rowsFrom, setRendererClickTarget } from "./transcript-block-clicks.ts";

/**
 * Type guard ensuring a value returned by an extension's custom renderer is a
 * real TUI Component (exposes a callable `render`). Extension renderer output is
 * untrusted at runtime: a renderer that returns a string or other non-Component
 * value would otherwise be added as a child and crash `Container.render()` with
 * "child.render is not a function".
 */
function isRenderableComponent(value: unknown): value is Component {
	if (!value || typeof value !== "object") return false;
	return typeof (value as { render?: unknown }).render === "function";
}

/**
 * Component that renders a custom message entry from extensions.
 * Uses distinct styling to differentiate from user messages.
 */
export class CustomMessageComponent extends Container {
	readonly ownsLeadingSpacer = true;
	get historyReplayable(): boolean {
		return !this.selectionTextMayChangeOnReplay || declaresHistoryReplayable(this.customComponent);
	}
	get selectionTextMayChangeOnReplay(): boolean {
		return this.customRenderer !== undefined || hasExtensionMarkdownTransform(this.markdownTransformers);
	}
	private disposed = false;
	private message: CustomMessage<unknown>;
	private customRenderer?: MessageRenderer;
	private box: Box;
	private spacer?: Spacer;
	private customComponent?: Component;
	private markdownTheme: MarkdownTheme;
	private _expanded = false;
	private outputPad: number;
	private renderLatex: boolean;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;
	private completionOptions?: TaskCompletionMessageOptions;
	private noticeGroupRole: NoticeGroupRole = { kind: "standalone" };
	private memberExpanded = false;
	private memberExpandedEpoch = 0;

	constructor(
		message: CustomMessage<unknown>,
		customRenderer?: MessageRenderer,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		renderLatex = true,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
		completionOptions?: TaskCompletionMessageOptions,
		noticeGroupRole?: NoticeGroupRole,
	) {
		super();
		this.message = message;
		this.customRenderer = customRenderer;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.renderLatex = renderLatex;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		this.completionOptions = completionOptions;
		if (noticeGroupRole) this.noticeGroupRole = noticeGroupRole;

		this.box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));

		if (this.noticeGroupRole.kind === "standalone") {
			this.rebuild();
		}
	}

	get expandsOnClick(): boolean {
		if (this.noticeGroupRole.kind === "head") return true;
		if (this.noticeGroupRole.kind === "hidden") return this.noticeGroupRole.group.groupExpanded;
		return this.spacer !== undefined;
	}

	getNoticeGroupRole(): NoticeGroupRole {
		return this.noticeGroupRole;
	}

	setNoticeGroupRole(role: NoticeGroupRole): void {
		if (this.disposed) return;
		const sameGroup =
			this.noticeGroupRole.kind !== "standalone" &&
			role.kind !== "standalone" &&
			this.noticeGroupRole.group === role.group;
		this.noticeGroupRole = role;
		if (sameGroup) {
			this.completionOptions?.requestRender?.();
			return;
		}
		if (role.kind === "standalone") {
			if (this.spacer === undefined) this.rebuild();
		} else if (!role.group.groupExpanded) {
			this.memberExpanded = false;
		} else {
			this.memberExpanded = this._expanded;
			this.memberExpandedEpoch = role.group.collapseEpoch;
			if (this.memberExpanded && this.spacer === undefined) this.rebuild();
		}
		this.completionOptions?.requestRender?.();
	}

	isExpanded(): boolean {
		if (this.noticeGroupRole.kind === "head") return this.noticeGroupRole.group.groupExpanded;
		if (this.noticeGroupRole.kind === "hidden") {
			return isNoticeMemberExpanded(this.noticeGroupRole, this.memberExpanded, this.memberExpandedEpoch);
		}
		return this._expanded;
	}

	override render(width: number): string[] {
		const role = this.noticeGroupRole;
		if (role.kind === "standalone") {
			return blockRows(super.render(width));
		}
		if (role.kind === "hidden") {
			if (!role.group.groupExpanded) return [];
			if (!isNoticeMemberExpanded(role, this.memberExpanded, this.memberExpandedEpoch)) {
				return blockRows(renderNoticeGroupMemberRow(role.member, width, this.outputPad, false));
			}
			return blockRows(this.renderFullMemberBody(width));
		}
		if (!role.group.groupExpanded) {
			return blockRows(["", ...renderNoticeGroupSummaryRow(role.group, width, this.outputPad, false)]);
		}
		const header = ["", ...renderNoticeGroupSummaryRow(role.group, width, this.outputPad, true)];
		if (!isNoticeMemberExpanded(role, this.memberExpanded, this.memberExpandedEpoch)) {
			return blockRows([...header, ...renderNoticeGroupMemberRow(role.member, width, this.outputPad, true)]);
		}
		return blockRows([...header, ...this.renderFullMemberBody(width)]);
	}

	private renderFullMemberBody(width: number): string[] {
		if (this.spacer === undefined && !this.disposed) this.rebuild();
		const lines = super.render(width);
		return lines.length > 0 && lines[0] === "" ? lines.slice(1) : lines;
	}

	clickArea(width: number): RowRange | undefined {
		const role = this.noticeGroupRole;
		if (role.kind === "head") return rowsFrom(1, this.render(width).length);
		if (role.kind === "hidden") return rowsFrom(0, this.render(width).length);
		if (this.spacer === undefined) return undefined;
		return rowsFrom(this.spacer.render(width).length, this.render(width).length);
	}

	rendererClickTargetAtRow(
		row: number,
		_width: number,
		height: number,
	): { readonly component: Component; readonly row: number; readonly height: number } | null | undefined {
		if (this.disposed) return null;
		const role = this.noticeGroupRole;
		if (role.kind === "standalone") return undefined;
		if (!role.group.groupExpanded || !isNoticeMemberExpanded(role, this.memberExpanded, this.memberExpandedEpoch)) {
			return null;
		}
		if (role.kind === "head") {
			if (row < 2) return null;
			return { component: this, row: row - 1, height: Math.max(1, height - 1) };
		}
		return { component: this, row: row + 1, height: height + 1 };
	}

	prepareRowClick(row: number, width: number): (() => boolean | undefined) | null | undefined {
		if (this.disposed) return null;
		const role = this.noticeGroupRole;
		if (role.kind === "standalone") return undefined;
		const landedVersion = role.group.version;
		const landedExpanded = role.group.groupExpanded;
		return () => {
			if (this.disposed || this.noticeGroupRole !== role) return undefined;
			if (role.group.version !== landedVersion || role.group.groupExpanded !== landedExpanded) return undefined;
			return this.toggleClickAtRow(row, width);
		};
	}

	toggleClickAtRow(row: number, _width: number): boolean | undefined {
		if (this.disposed) return undefined;
		const role = this.noticeGroupRole;
		if (role.kind === "standalone") return undefined;
		if (role.kind === "head") {
			if (!role.group.groupExpanded) {
				role.group.groupExpanded = true;
				role.group.version += 1;
				this.completionOptions?.requestRender?.();
				return true;
			}
			if (row <= 1) {
				role.group.groupExpanded = false;
				role.group.collapseEpoch += 1;
				role.group.version += 1;
				this.memberExpanded = false;
				this.completionOptions?.requestRender?.();
				return false;
			}
			return this.toggleMemberFullBody(role);
		}
		if (!role.group.groupExpanded) return undefined;
		return this.toggleMemberFullBody(role);
	}

	private toggleMemberFullBody(role: Exclude<NoticeGroupRole, { kind: "standalone" }>): boolean {
		const next = !isNoticeMemberExpanded(role, this.memberExpanded, this.memberExpandedEpoch);
		this.memberExpanded = next;
		this.memberExpandedEpoch = role.group.collapseEpoch;
		if (this._expanded !== next) {
			this._expanded = next;
			if (this.customComponent instanceof TaskCompletionMessage) {
				this.customComponent.setExpanded(next);
			} else if (next || this.spacer !== undefined) {
				this.rebuild();
			}
		} else if (next && this.spacer === undefined) {
			this.rebuild();
		}
		this.completionOptions?.requestRender?.();
		return next;
	}

	applyInitialExpanded(expanded: boolean): void {
		if (this.disposed) return;
		const role = this.noticeGroupRole;
		if (role.kind === "standalone") {
			this.setExpanded(expanded);
			return;
		}
		const allowExpand = expanded && role.group.groupExpanded;
		this.memberExpanded = allowExpand;
		this.memberExpandedEpoch = role.group.collapseEpoch;
		this._expanded = allowExpand;
		if (allowExpand && this.spacer === undefined) this.rebuild();
	}

	setExpanded(expanded: boolean): void {
		if (this.disposed) return;
		const role = this.noticeGroupRole;
		if (role.kind === "head") {
			role.group.groupExpanded = expanded;
			if (!expanded) role.group.collapseEpoch += 1;
			role.group.version += 1;
			this.memberExpanded = expanded;
			this.memberExpandedEpoch = role.group.collapseEpoch;
			if (this._expanded !== expanded) {
				this._expanded = expanded;
				if (this.customComponent instanceof TaskCompletionMessage) {
					this.customComponent.setExpanded(expanded);
				} else if (expanded || this.spacer !== undefined) {
					this.rebuild();
				}
			} else if (expanded && this.spacer === undefined) {
				this.rebuild();
			}
			return;
		}
		if (role.kind === "hidden") {
			const allowExpand = expanded && role.group.groupExpanded;
			this.memberExpanded = allowExpand;
			this.memberExpandedEpoch = role.group.collapseEpoch;
			if (this._expanded !== allowExpand) {
				this._expanded = allowExpand;
				if (this.customComponent instanceof TaskCompletionMessage) {
					this.customComponent.setExpanded(allowExpand);
				} else if (allowExpand || this.spacer !== undefined) {
					this.rebuild();
				}
			} else if (allowExpand && this.spacer === undefined) {
				this.rebuild();
			}
			return;
		}
		if (this._expanded !== expanded) {
			this._expanded = expanded;
			if (this.customComponent instanceof TaskCompletionMessage) {
				this.customComponent.setExpanded(expanded);
				return;
			}
			this.rebuild();
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		setRendererClickTarget(this);
		disposeRenderer(this.customComponent);
		this.customComponent = undefined;
		this.completionOptions = undefined;
		this.customRenderer = undefined;
		this.box.clear();
		this.clear();
	}

	get customType(): string {
		return this.message.customType;
	}

	/** Update the message renderer in place when extensions attach or register renderers after mount. */
	setCustomRenderer(renderer: MessageRenderer | undefined): boolean {
		if (this.disposed || this.customRenderer === renderer) return false;
		this.customRenderer = renderer;
		this.rebuild();
		return true;
	}

	setOutputPad(outputPad: number): void {
		if (this.disposed) return;
		if (this.outputPad === outputPad) return;
		this.outputPad = outputPad;
		this.rebuild();
	}

	override invalidate(): void {
		if (this.disposed) return;
		super.invalidate();
		if (this.noticeGroupRole.kind === "standalone" || this.spacer !== undefined) {
			this.rebuild();
		}
	}

	private rebuild(): void {
		if (this.disposed) return;
		const previous = this.customComponent;
		setRendererClickTarget(this);
		this.customComponent = undefined;
		if (previous) this.removeChild(previous);
		try {
			this.buildDisplay(previous);
		} finally {
			if (previous !== this.customComponent) disposeRenderer(previous);
		}
	}

	private buildDisplay(previous?: Component): void {
		if (this.spacer) {
			this.removeChild(this.spacer);
			this.spacer = undefined;
		}
		this.removeChild(this.box);
		if (this.message.customType === TASK_COMPLETION_MESSAGE_TYPE) {
			const card = TaskCompletionMessage.fromMessage(
				this.message,
				this._expanded,
				this.completionOptions,
				TaskCompletionMessage.isCard(previous) ? previous : undefined,
			);
			if (card) {
				this.spacer = new Spacer(1);
				this.customComponent = card;
				this.addChild(this.spacer);
				this.addChild(this.customComponent);
				return;
			}
		}
		if (this.message.customType === TASK_HEARTBEAT_MESSAGE_TYPE) {
			const details = heartbeatDetailsFrom(this.message.details);
			if (details) {
				this.spacer = new Spacer(1);
				this.customComponent = new TaskHeartbeatMessage(details, this._expanded, this.outputPad);
				this.addChild(this.spacer);
				this.addChild(this.customComponent);
				return;
			}
		}

		// Try custom renderer first - it handles its own styling
		if (this.customRenderer) {
			try {
				const component = this.customRenderer(
					this.message,
					{
						expanded: this._expanded,
						outputPad: this.outputPad,
						cwd: this.completionOptions?.cwd,
						keyText,
						keyHint,
					},
					theme,
				);
				// Explicit null = "handled; render nothing". Skip the leading spacer
				// and the default box entirely so the entry occupies zero rows.
				if (component === null) {
					return;
				}
				// Only mount the result if it is a real Component. A non-Component,
				// non-null return (string, number, plain object, …) is ignored so we
				// fall through to the default rendering path instead of crashing
				// Container.render().
				if (isRenderableComponent(component)) {
					// Custom renderer provides its own styled component
					this.spacer = new Spacer(1);
					this.addChild(this.spacer);
					this.customComponent = component;
					this.addChild(component);
					setRendererClickTarget(this, { container: this, top: 0, firstRow: 1 });
					return;
				}
			} catch {
				this.spacer = new Spacer(1);
				this.customComponent = new ToolBlock({
					status: "failure",
					title: "Message renderer failed",
					outputPad: this.outputPad,
				});
				this.addChild(this.spacer);
				this.addChild(this.customComponent);
				return;
			}
		}

		// Built-in core custom messages (session recovery, event reports, oversized history notes).
		const coreComponent = renderCoreCustomMessage(
			this.message,
			{
				expanded: this._expanded,
				outputPad: this.outputPad,
				cwd: this.completionOptions?.cwd,
				keyText,
				keyHint,
			},
			theme,
		);
		if (coreComponent) {
			this.spacer = new Spacer(1);
			this.addChild(this.spacer);
			this.customComponent = coreComponent;
			this.addChild(coreComponent);
			return;
		}

		// Default rendering uses our box, preceded by the standard leading spacer.
		this.spacer = new Spacer(1);
		this.addChild(this.spacer);
		this.addChild(this.box);
		this.box.clear();
		this.box.setPaddingX(this.outputPad);

		// Default rendering: label + content
		const label = theme.fg("customMessageLabel", `\x1b[1m[${this.message.customType}]\x1b[22m`);
		this.box.addChild(new Text(label, 0, 0));
		this.box.addChild(new Spacer(1));

		// Extract text content
		let text: string;
		if (typeof this.message.content === "string") {
			text = this.message.content;
		} else {
			text = this.message.content
				.filter((c): c is TextContent => c.type === "text")
				.map((c) => c.text)
				.join("\n");
		}

		this.box.addChild(
			// Raw terminal sequences in the text must not reach the terminal; Atomic styles after parsing (#4889).
			new Markdown(
				stripTerminalControls(text),
				0,
				0,
				this.markdownTheme,
				{
					color: (text: string) => theme.fg("customMessageText", text),
				},
				{
					transform: createMarkdownTransform(
						"custom",
						() => false,
						this.markdownTransformers,
						this.messageId,
						this.timestamp,
					),
					renderLatex: this.renderLatex,
				},
			),
		);
	}
}
