import { setLongTimeout } from "@bastani/atomic-timers";
import { type ScrollView, type TUI, type TuiMouseEvent, WindowedContainer } from "@bastani/atomic-tui";
import type { MessageRenderer } from "../../core/extensions/types.ts";
import { markLifecycleTiming } from "../../core/lifecycle-timings.ts";
import { disposeRemoteRenderers } from "../interactive-engine/remote-renderer.ts";
import { CustomMessageComponent } from "./components/custom-message.ts";
import { NoticeGroupComponent } from "./components/notice-group-component.ts";
import {
	type ContainerMouseResult,
	computeExpandRevealAction,
	handleTranscriptBlockClick,
} from "./components/transcript-block-clicks.ts";
import type { Component, Container } from "./interactive-mode-deps.ts";

/**
 * Holds startup chat output off-screen until the resource disclosure slot has
 * been filled. Terminal scrollback cannot reorder lines that were painted
 * before an earlier container received content.
 */
export class StartupChatContainer extends WindowedContainer {
	private startupOutputReleased = false;
	private abandonPaint?: () => void;
	/**
	 * Renderers have already run; `paint` receives the optional read's answer, or nothing once the read is abandoned.
	 * With `scrollback`, a main-screen renderer may hold one frame that draws this transcript for the answer's rows. It
	 * holds that frame for at most `timeoutMs`; without a held frame, `paint` waits for the answer. Otherwise, `paint` gets
	 * the answer only if it arrives within `timeoutMs`.
	 */
	awaitChatRecords<T>(
		page: Promise<T | undefined>,
		paint: (data?: T) => unknown,
		scrollback: Pick<TUI, "gateScrollbackFrame" | "requestRender"> | false,
		timeoutMs: number,
	): void {
		this.abandonPaint?.();
		const receiver: { done?: (data?: T) => void } = {};
		let answered = false;
		const abandon = () => gate?.release();
		const gate = scrollback
			? scrollback.gateScrollbackFrame?.(this, {
					timeoutMs,
					onRelease: () => {
						delete receiver.done;
						if (this.abandonPaint === abandon) this.abandonPaint = undefined;
						if (!answered) paint();
					},
				})
			: undefined;
		if (gate) {
			receiver.done = (data) => {
				answered = true;
				gate.settle(data === undefined ? undefined : () => void paint(data));
			};
			this.abandonPaint = abandon;
			settlePaint(page, receiver);
			return;
		}
		const finish = (data?: T) => {
			delete receiver.done;
			this.abandonPaint = undefined;
			timer.clear();
			if (paint(data) === true && scrollback) scrollback.requestRender();
		};
		const timer = setLongTimeout(finish, timeoutMs);
		receiver.done = finish;
		this.abandonPaint = () => finish();
		settlePaint(page, receiver);
	}
	cancelChatRecordPaint(): void {
		this.abandonPaint?.();
		this.onVisibleChild = undefined;
	}
	private renderedWidth?: number;
	private counted: { children: Component[]; length: number; count: number } | undefined;
	private readonly customMessagesByType = new Map<string, Set<CustomMessageComponent>>();
	private readonly noticeGroups = new Set<NoticeGroupComponent>();
	private readonly isCounted: (child: Component) => boolean;
	private readonly transcriptView: () => ScrollView | undefined;

	constructor(
		isCounted: (child: Component) => boolean = () => false,
		transcriptView: () => ScrollView | undefined = () => undefined,
	) {
		super();
		this.isCounted = isCounted;
		this.transcriptView = transcriptView;
	}

	/**
	 * A click anywhere on a block Ctrl+O expands, such as a tool call, a grouped-call summary or a message card, expands
	 * or collapses it once the click cannot become a double-click.
	 */
	override handleMouse(event: TuiMouseEvent): ContainerMouseResult {
		if (event.type === "press" || event.type === "click") {
			let offered = false;
			const handled = handleTranscriptBlockClick(
				this,
				this,
				event,
				() => this.windowLayoutWidth ?? this.renderedWidth,
				(expanded, context) => {
					const view = this.transcriptView();
					if (!expanded || !view) return;
					const span = context ? this.windowRowSpan(context.anchorComponent) : undefined;
					if (!context || !span || view.viewportHeight <= 0) {
						if (view.isFollowingEnd) view.scrollTo(view.scrollTop, { disableFollow: true });
						return;
					}
					const anchorRow = span.top + context.anchorLocalRow;
					const rowsBelowAnchor = view.scrollTop + view.viewportHeight - 1 - anchorRow;
					if (rowsBelowAnchor >= 2) {
						// The reader opened a mid-viewport block: hold the view instead of following the end past its header.
						if (view.isFollowingEnd) view.scrollTo(view.scrollTop, { disableFollow: true });
						return;
					}
					const action = computeExpandRevealAction({
						viewportHeight: view.viewportHeight,
						scrollTop: view.scrollTop,
						anchorRow,
						beforeBodyRows: context.beforeBodyRows,
						growth: context.growth(),
						wasFollowingEnd: view.isFollowingEnd,
					});
					if (action.kind === "hold") {
						view.scrollTo(action.targetTop, { disableFollow: true });
					} else if (action.kind === "scroll") {
						view.scrollTo(action.targetTop, { disableFollow: action.disableFollow, exact: true });
					}
				},
				(target, click) => {
					offered = true;
					return target.handleMouse(click);
				},
			);
			// An extension can decline and remove its row. Don't offer it the same click again via super.
			if (handled || offered) return handled;
		}
		return super.handleMouse(event);
	}

	countedChildren(): number {
		const counted = this.counted;
		if (counted?.children === this.children && counted.length === this.children.length) return counted.count;
		let count = 0;
		for (const child of this.children) if (this.isCounted(child)) count += 1;
		this.counted = { children: this.children, length: this.children.length, count };
		return count;
	}

	private indexCustomMessage(component: Component): void {
		if (component instanceof NoticeGroupComponent) {
			this.noticeGroups.add(component);
			return;
		}
		if (!(component instanceof CustomMessageComponent)) return;
		let bucket = this.customMessagesByType.get(component.customType);
		if (!bucket) {
			bucket = new Set();
			this.customMessagesByType.set(component.customType, bucket);
		}
		bucket.add(component);
	}

	private unindexCustomMessage(component: Component): void {
		if (component instanceof NoticeGroupComponent) {
			this.noticeGroups.delete(component);
			return;
		}
		if (!(component instanceof CustomMessageComponent)) return;
		const bucket = this.customMessagesByType.get(component.customType);
		if (!bucket) return;
		bucket.delete(component);
		if (bucket.size === 0) this.customMessagesByType.delete(component.customType);
	}

	refreshCustomMessageRenderers(
		types: ReadonlySet<string>,
		getRenderer: (customType: string) => MessageRenderer | undefined,
	): boolean {
		if (types.size === 0 || (this.customMessagesByType.size === 0 && this.noticeGroups.size === 0)) return false;
		let changed = false;
		for (const customType of types) {
			const bucket = this.customMessagesByType.get(customType);
			if (!bucket || bucket.size === 0) continue;
			const renderer = getRenderer(customType);
			for (const component of bucket) {
				if (component.setCustomRenderer(renderer)) changed = true;
			}
		}
		for (const group of this.noticeGroups) {
			if (group.refreshCustomMessageRenderers(types, getRenderer)) changed = true;
		}
		return changed;
	}

	replaceChild(previous: Component, next: Component): boolean {
		const index = this.children.lastIndexOf(previous);
		if (index === -1) return false;
		const counted = this.current();
		this.children[index] = next;
		this.unindexCustomMessage(previous);
		this.indexCustomMessage(next);
		if (counted) {
			const delta = (this.isCounted(next) ? 1 : 0) - (this.isCounted(previous) ? 1 : 0);
			this.recount(counted, delta);
		}
		return true;
	}

	override addChild(component: Component): void {
		const counted = this.current();
		super.addChild(component);
		this.indexCustomMessage(component);
		if (counted) this.recount(counted, this.isCounted(component) ? 1 : 0);
	}

	insertChildren(index: number, components: readonly Component[]): void {
		const counted = this.current();
		this.children.splice(index, 0, ...components);
		for (const component of components) this.indexCustomMessage(component);
		if (counted) {
			let change = 0;
			for (const component of components) if (this.isCounted(component)) change += 1;
			this.recount(counted, change);
		}
	}

	override removeChild(component: Component): void {
		const index = this.children.lastIndexOf(component);
		if (index === -1) return;
		const counted = this.current();
		this.children.splice(index, 1);
		this.unindexCustomMessage(component);
		if (counted) this.recount(counted, this.isCounted(component) ? -1 : 0);
	}

	private current(): { children: Component[]; length: number; count: number } | undefined {
		const counted = this.counted;
		if (counted?.children === this.children && counted.length === this.children.length) return counted;
		this.counted = undefined;
		return undefined;
	}

	private recount(counted: { count: number }, change: number): void {
		this.counted = { children: this.children, length: this.children.length, count: counted.count + change };
	}

	releaseStartupOutput(): void {
		this.startupOutputReleased = true;
		this.invalidate();
	}

	override render(width: number): string[] {
		this.renderedWidth = width;
		if (!this.startupOutputReleased) return [];
		// render() requests the entire scrollback; a row window instead observes just the children it returned.
		if (this.onVisibleChild) for (const child of this.children) this.onVisibleChild(child);
		return super.render(width);
	}

	protected override windowChildren(): readonly Component[] {
		return this.startupOutputReleased ? this.children : [];
	}

	/** A cleared transcript is rebuilt from new rows; the engine-rendered rows it drops are disposed. */
	override clear(): void {
		this.cancelChatRecordPaint();
		disposeRemoteRenderers(this.children);
		this.customMessagesByType.clear();
		this.noticeGroups.clear();
		super.clear();
		this.counted = { children: this.children, length: 0, count: 0 };
	}
}

// A never-answering third-party read retains only its empty receiver after the deadline, not the view or its rows.
function settlePaint<T>(page: Promise<T | undefined>, receiver: { done?: (data?: T) => void }): void {
	void page.then(
		(data) => receiver.done?.(data),
		() => receiver.done?.(),
	);
}

interface ChatHistoryBuild {
	readonly built: Promise<void>;
	readonly finish: () => void;
}

const chatHistoryBuilds = new WeakMap<Container, ChatHistoryBuild>();

export function trackChatHistoryBuild(chat: Container, finish: () => void): { done(): void } {
	let settle = (): void => {};
	const build: ChatHistoryBuild = { built: new Promise<void>((resolve) => (settle = resolve)), finish };
	chatHistoryBuilds.set(chat, build);
	return {
		done() {
			if (chatHistoryBuilds.get(chat) === build) chatHistoryBuilds.delete(chat);
			settle();
		},
	};
}

export function chatHistoryBuilt(chat: Container | undefined): Promise<void> {
	return (chat && chatHistoryBuilds.get(chat)?.built) ?? Promise.resolve();
}

export function finishChatHistory(chat: Container | undefined): void {
	if (chat) chatHistoryBuilds.get(chat)?.finish();
}

interface StartupChatOutputHost {
	chatContainer: Container;
	ui: { requestRender(): void };
}

export function releaseStartupChatOutput(host: StartupChatOutputHost): void {
	if (host.chatContainer instanceof StartupChatContainer) {
		host.chatContainer.releaseStartupOutput();
		markLifecycleTiming("chat-output-release");
		host.ui.requestRender();
	}
}
