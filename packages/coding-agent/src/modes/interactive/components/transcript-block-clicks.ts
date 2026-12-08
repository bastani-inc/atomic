import {
	type Component,
	type Container,
	getKeybindings,
	hasHintMarkers,
	type KeyId,
	keyInputData,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	withoutKeyHints,
} from "@bastani/atomic-tui";
import { isSingleLeftClick } from "./single-click.ts";
import type { ToolGroupRole } from "./tool-block.ts";

/** What a container's mouse handler returns: the component that handled the event, and where it is drawn. */
export type ContainerMouseResult = ReturnType<Container["handleMouse"]>;

/** Only local renderer blocks have a mounted TUI container to dispatch into. Engine blocks contain rendered rows. */
interface RendererClickTarget {
	container: Container;
	top: number;
	firstRow: number;
}
let rendererTargets: WeakMap<Component, RendererClickTarget> | undefined;
export function offerBlockRendererClick(
	block: ClickExpandableBlock,
	width: number,
	row: number,
	height: number,
	event: TuiMouseEvent,
): ContainerMouseResult {
	const nestedTarget = block.rendererClickTargetAtRow?.(row, width, height);
	if (nestedTarget === null) return undefined;
	const target = rendererTargets?.get(nestedTarget ? nestedTarget.component : block);
	const targetRow = nestedTarget ? nestedTarget.row : row;
	const targetHeight = nestedTarget ? nestedTarget.height : height;
	if (!target || targetRow < target.firstRow) return undefined;
	return target.container.handleMouse({
		...event,
		y: targetRow - target.top,
		height: targetHeight - target.top,
	});
}

export function setRendererClickTarget(block: Component, target?: RendererClickTarget): void {
	if (target) {
		rendererTargets ??= new WeakMap();
		rendererTargets.set(block, target);
	} else rendererTargets?.delete(block);
}

/** Rows `start` up to, not including, `end` of what a component rendered. */
export interface RowRange {
	readonly start: number;
	readonly end: number;
}

/**
 * A transcript block that Ctrl+O expands and collapses, such as a tool call, a finished-agent card or a message card. A
 * single click anywhere on it expands or collapses it too.
 */
export interface ClickExpandableBlock extends Component {
	/** Whether a click on the block expands it; a wrapper is a block only while it wraps one. */
	readonly expandsOnClick: boolean;
	isExpanded(): boolean;
	setExpanded(expanded: boolean): void;
	/**
	 * The rows of `render(width)` a click toggles the block from: everything the block draws, without the blank rows
	 * that only separate it from the block above. Undefined while it draws nothing.
	 */
	clickArea(width: number): RowRange | undefined;
	/** The block's place in a group of finished calls; blocks that never group omit it. */
	getGroupRole?(): ToolGroupRole;
	/**
	 * Whether a call folded into a group is drawn, and toggled by a click, on its own: a click left it at another
	 * expansion than the group's first call. Blocks that never group omit it.
	 */
	drawsApart?(): boolean;
	/**
	 * Sets the expansion a click asked for on a block whose rows are drawn elsewhere and arrive later, such as one the
	 * isolated engine renders. It calls `changed` once the new rows differ from the old ones, and otherwise goes back
	 * to the expansion it had. Blocks drawn in place omit it: they are drawn in both states at once instead.
	 */
	expandByClick?(expanded: boolean, changed: () => void, width: number, signal?: AbortSignal): void;
	prepareRowClick?(row: number, width: number): (() => boolean | undefined) | null | undefined;
	rendererClickTargetAtRow?(
		row: number,
		width: number,
		height: number,
	): { readonly component: Component; readonly row: number; readonly height: number } | null | undefined;
}

export function isClickExpandableBlock(component: Component | undefined): component is ClickExpandableBlock {
	return component !== undefined && (component as Partial<ClickExpandableBlock>).expandsOnClick === true;
}

/** Whether a hint names a key that expands or collapses every block. */
function expandsEveryBlock(key: KeyId): boolean {
	const data = keyInputData(key);
	return data !== undefined && getKeybindings().matches(data, "app.tools.expand");
}

/**
 * `lines` as a block a click expands draws them. A hint in them for the key that expands every block, such as
 * `(ctrl+o to expand)`, is drawn as the block's own text: a click on it expands or collapses that block, as a click on
 * any other row of it does, rather than pressing the key, which sets every block in the chat and each block after them.
 */
export function blockRows(lines: string[]): string[] {
	return lines.some(hasHintMarkers) ? lines.map((line) => withoutKeyHints(line, expandsEveryBlock)) : lines;
}

/** Every row of a block that renders `rendered` rows from row `start` on, or undefined when it draws none there. */
export function rowsFrom(start: number, rendered: number): RowRange | undefined {
	return rendered > start ? { start, end: rendered } : undefined;
}

function roleOf(block: ClickExpandableBlock): ToolGroupRole["kind"] {
	return block.getGroupRole?.().kind ?? "standalone";
}

function drawnApart(block: ClickExpandableBlock): boolean {
	return block.drawsApart?.() === true;
}

/**
 * The blocks a click on `siblings[index]` acts on: a group's summary block with the calls folded into it, or the
 * block alone. Folded calls follow their summary block; rows between them that are not blocks, such as an empty
 * assistant turn, are skipped. A call of the group drawn apart from it is a block of its own: a click on it toggles it
 * alone, and a click on the group leaves it as it is.
 */
export function clickUnit(siblings: readonly Component[], index: number): readonly ClickExpandableBlock[] | undefined {
	const clicked = siblings[index];
	if (!isClickExpandableBlock(clicked)) return undefined;
	if (drawnApart(clicked)) return [clicked];
	let headIndex = index;
	if (roleOf(clicked) === "hidden") {
		headIndex = -1;
		for (let at = index - 1; at >= 0; at -= 1) {
			const sibling = siblings[at];
			if (!isClickExpandableBlock(sibling)) continue;
			const role = roleOf(sibling);
			if (role === "hidden") continue;
			if (role === "head") headIndex = at;
			break;
		}
		if (headIndex === -1) return [clicked];
	}
	const head = siblings[headIndex] as ClickExpandableBlock;
	const blocks: ClickExpandableBlock[] = [head];
	if (roleOf(head) !== "head") return blocks;
	for (let at = headIndex + 1; at < siblings.length; at += 1) {
		const sibling = siblings[at];
		if (!isClickExpandableBlock(sibling)) continue;
		if (roleOf(sibling) !== "hidden") break;
		if (!drawnApart(sibling)) blocks.push(sibling);
	}
	return blocks;
}

/**
 * The blocks a click on row `row` of `siblings[index]` drawn at `width` expands or collapses: the block and, for a
 * group summary or one of its calls, the whole group. Undefined unless the row is one the clicked block draws.
 */
export function clickedBlocks(
	siblings: readonly Component[],
	index: number,
	width: number,
	row: number,
): readonly ClickExpandableBlock[] | undefined {
	const clicked = siblings[index];
	if (!isClickExpandableBlock(clicked)) return undefined;
	const area = clicked.clickArea(width);
	if (area === undefined || row < area.start || row >= area.end) return undefined;
	return clickUnit(siblings, index);
}

/** Whether a click on `unit` folds or shows a group's calls, which always changes what it draws. */
export function isClickedGroup(unit: readonly ClickExpandableBlock[]): boolean {
	const [head] = unit;
	return unit.length > 1 || (head !== undefined && roleOf(head) === "head");
}

let comparisonTime: number | undefined;

/** A tool's elapsed label must read the same clock in both synchronous draws of a click comparison. */
export function blockRenderTime(): number {
	return comparisonTime ?? Date.now();
}

export function withBlockRenderTime<T>(draw: () => T): T {
	const previous = comparisonTime;
	comparisonTime = blockRenderTime();
	try {
		return draw();
	} finally {
		comparisonTime = previous;
	}
}

export function sameRows(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((line, index) => line === right[index]);
}

/**
 * Sets `block` expanded or collapsed and keeps that only when it changes the rows the block draws at `width`. Whether
 * it did: a block with nothing to expand or collapse goes back to how it was.
 */
export function expandIfItChangesRows(block: ClickExpandableBlock, width: number, expanded: boolean): boolean {
	return withBlockRenderTime(() => {
		const before = block.render(width);
		block.setExpanded(expanded);
		if (!sameRows(before, block.render(width))) return true;
		block.setExpanded(!expanded);
		return false;
	});
}

/**
 * Toggles `unit`, the blocks a click landed on, from the expansion they have now, and calls `changed` with the new
 * expansion once that changes what they draw. A group always does, since its summary folds or shows the calls; a lone
 * block with nothing to expand stays as it is.
 */
export function toggleClickedBlocks(
	unit: readonly ClickExpandableBlock[],
	width: number,
	changed: (expanded: boolean) => void,
	signal?: AbortSignal,
): void {
	const [head] = unit;
	if (head === undefined) return;
	const chosen = (expanded: boolean): void => {
		for (const block of unit) clickExpansionObservers.get(block)?.(expanded);
		changed(expanded);
	};
	// Read when the click settles, not when it landed: another click on the block may have settled in between.
	const expanded = !head.isExpanded();
	if (isClickedGroup(unit)) {
		for (const block of unit) block.setExpanded(expanded);
		chosen(expanded);
		return;
	}
	if (head.expandByClick) {
		head.expandByClick(expanded, () => chosen(expanded), width, signal);
		return;
	}
	if (expandIfItChangesRows(head, width, expanded)) chosen(expanded);
}

const clickExpansionObservers = new WeakMap<Component, (expanded: boolean) => void>();

/**
 * Tells `observer` each expansion a click sets on `block`, for a view that releases the block and draws its row again
 * later, such as a saved page of the main chat.
 */
export function observeClickExpansion(block: Component, observer: (expanded: boolean) => void): void {
	clickExpansionObservers.set(block, observer);
}

/**
 * The blocks a click on row `row` of `container`, drawn at `width`, expands or collapses: among its children or, for a
 * child that is a plain container of blocks, among that child's children.
 */
export interface ExpandRevealInput {
	readonly viewportHeight: number;
	readonly scrollTop: number;
	readonly anchorRow: number;
	readonly beforeBodyRows: number;
	readonly growth: number;
	readonly wasFollowingEnd: boolean;
	/**
	 * True for viewports where the pinned prompt and jump indicator consume viewport rows (shrinking painted content
	 * rows) rather than overlaying the first and last stack rows.
	 */
	readonly insetOverlays?: boolean;
	/** Painted content row count if `scrollTop` is held away from the bottom (for `insetOverlays` viewports). */
	readonly heldContentRows?: number;
	/** Painted content row count after scrolling down toward `anchorRow` (for `insetOverlays` viewports). */
	readonly scrolledContentRows?: number;
}

export type ExpandRevealAction =
	| { readonly kind: "none" }
	| { readonly kind: "follow-end" }
	| { readonly kind: "hold"; readonly targetTop: number }
	| { readonly kind: "scroll"; readonly targetTop: number; readonly disableFollow: boolean };

/**
 * Decide how a transcript viewport should adjust after clicking to expand a block or group.
 *
 * Mid-viewport headers stay directly under the pointer. When the clicked header sits at the bottom edge of the
 * unobstructed content region, holding `scrollTop` would hide revealed rows off-screen or place the jump indicator
 * over the header: keep following the end when the expanded content fits, or scroll the header up so both the toggle
 * and revealed rows remain visible and clickable.
 */
export function computeExpandRevealAction(input: ExpandRevealInput): ExpandRevealAction {
	const {
		viewportHeight,
		scrollTop,
		anchorRow,
		beforeBodyRows,
		growth,
		wasFollowingEnd,
		insetOverlays = false,
		heldContentRows,
		scrolledContentRows,
	} = input;
	if (viewportHeight <= 0) {
		return wasFollowingEnd ? { kind: "hold", targetTop: scrollTop } : { kind: "none" };
	}
	const indicatorRows = viewportHeight > 1 ? 1 : 0;
	const defaultScrolledInset = Math.max(1, viewportHeight - indicatorRows - (viewportHeight > 3 ? 1 : 0));
	const effectiveHeldInset = Math.max(1, heldContentRows ?? defaultScrolledInset);
	const rowsBelowIfHeld = insetOverlays
		? scrollTop + effectiveHeldInset - 1 - anchorRow
		: scrollTop + viewportHeight - 2 - anchorRow;
	if (rowsBelowIfHeld >= 1) {
		return wasFollowingEnd ? { kind: "hold", targetTop: scrollTop } : { kind: "none" };
	}
	const topReserve = insetOverlays ? 0 : viewportHeight >= 4 ? 1 : 0;
	const safeGrowth = Math.max(0, growth);
	if (wasFollowingEnd) {
		if (scrollTop + viewportHeight - anchorRow + safeGrowth <= viewportHeight) return { kind: "follow-end" };
		return {
			kind: "scroll",
			targetTop: Math.max(scrollTop, anchorRow - topReserve),
			disableFollow: true,
		};
	}
	const revealedEnd = anchorRow + Math.max(1, beforeBodyRows) + safeGrowth;
	const visibleSpan = insetOverlays ? Math.max(1, scrolledContentRows ?? effectiveHeldInset) : viewportHeight - 1;
	const targetTop = Math.max(scrollTop, Math.min(revealedEnd - visibleSpan, anchorRow - topReserve));
	return targetTop > scrollTop ? { kind: "scroll", targetTop, disableFollow: false } : { kind: "none" };
}

/** Context about a toggled block/group so its scroll container can keep revealed rows visible. */
export interface BlockToggleContext {
	readonly anchorComponent: Component;
	readonly anchorLocalRow: number;
	readonly beforeBodyRows: number;
	growth(): number;
}

interface ResolvedClickUnit {
	readonly blocks: () => readonly ClickExpandableBlock[] | undefined;
	readonly clickedComponent: ClickExpandableBlock;
	readonly clickedRow: number;
	readonly areaStart: number;
	readonly rowAction?: () => boolean | undefined;
}

function isResolvedClickUnit(value: ResolvedClickUnit | ContainerMouseResult): value is ResolvedClickUnit {
	return value !== undefined && "blocks" in value && typeof value.blocks === "function";
}

function clickUnitAt(
	container: Container,
	width: number,
	row: number,
	event: TuiMouseEvent,
	offer?: (container: Container, event: TuiMouseEvent) => ContainerMouseResult,
): ResolvedClickUnit | ContainerMouseResult {
	const hit = container.childAtRow(width, row);
	if (!hit || !container.children.includes(hit.component)) return undefined;
	if (isClickExpandableBlock(hit.component)) {
		let area: RowRange | undefined;
		const nestedTarget = offer ? hit.component.rendererClickTargetAtRow?.(hit.row, width, hit.height) : undefined;
		const target =
			offer && nestedTarget !== null
				? rendererTargets?.get(nestedTarget ? nestedTarget.component : hit.component)
				: undefined;
		const targetRow = nestedTarget ? nestedTarget.row : hit.row;
		const targetHeight = nestedTarget ? nestedTarget.height : hit.height;
		if (offer && target && targetRow >= target.firstRow) {
			if (!nestedTarget && target.top > 0) {
				area = hit.component.clickArea(width);
				if (!area || hit.row < area.start || hit.row >= area.end) return undefined;
			}
			const result = offer(target.container, {
				...event,
				y: targetRow - target.top,
				height: targetHeight - target.top,
			});
			if (result) return result;
		}
		area ??= hit.component.clickArea(width);
		if (!area || hit.row < area.start || hit.row >= area.end) return undefined;
		const clickedComponent = hit.component;
		const clickedRow = hit.row;
		const prepared = clickedComponent.prepareRowClick?.(clickedRow, width);
		if (prepared === null) return undefined;
		return {
			blocks: () => clickUnit(container.children, container.children.indexOf(clickedComponent)),
			clickedComponent,
			clickedRow,
			areaStart: area.start,
			...(prepared !== undefined
				? {
						rowAction: () => {
							if (!container.children.includes(clickedComponent)) return undefined;
							const result = prepared();
							if (result !== undefined) clickExpansionObservers.get(clickedComponent)?.(result);
							return result;
						},
					}
				: {}),
		};
	}
	const nested = hit.component as Container;
	if (!nested.children || !nested.childAtRow) return undefined;
	const unit = clickUnitAt(nested, width, hit.row, event, offer);
	if (!isResolvedClickUnit(unit)) return unit;
	return {
		blocks: () => (container.children.includes(nested) ? unit.blocks() : undefined),
		clickedComponent: unit.clickedComponent,
		clickedRow: unit.clickedRow,
		areaStart: unit.areaStart,
		...(unit.rowAction !== undefined
			? {
					rowAction: () => (container.children.includes(nested) ? unit.rowAction?.() : undefined),
				}
			: {}),
	};
}

// A global expansion supersedes only transcript toggles, not other controls' single-click actions.
const clickScopes = new WeakMap<Container, AbortController>();
const pressedScopes = new WeakMap<Container, AbortSignal>();

export function supersedeBlockClicks(container: Container): void {
	clickScopes.get(container)?.abort();
	clickScopes.delete(container);
}

/** A click names the block it landed on. It toggles that block in its current group at the current width. */
export function handleTranscriptBlockClick(
	owner: Component,
	container: Container,
	event: TuiMouseEvent,
	currentWidth: () => number | undefined,
	onToggled?: (expanded: boolean, context?: BlockToggleContext) => void,
	offerRendererClick?: (container: Container, event: TuiMouseEvent) => ContainerMouseResult,
): ContainerMouseResult {
	if (event.type !== "press" && !isSingleLeftClick(event)) return undefined;
	let scope = clickScopes.get(container);
	if (!scope) {
		scope = new AbortController();
		clickScopes.set(container, scope);
	}
	if (event.type === "press") {
		pressedScopes.set(container, scope.signal);
		return undefined;
	}
	const signal = pressedScopes.get(container) ?? scope.signal;
	pressedScopes.delete(container);
	if (signal.aborted) return undefined;
	// The click names its blocks where it lands; it toggles them once it settles, so each single click toggles once.
	const unit = clickUnitAt(container, event.width, event.y, event, offerRendererClick);
	if (!isResolvedClickUnit(unit)) return unit;
	const rowSpanOf = (component: Component): number | undefined => {
		const host = owner as Partial<{ windowRowSpan(c: Component): { top: number; bottom: number } | undefined }>;
		const span = host.windowRowSpan?.(component);
		return span === undefined ? undefined : span.bottom - span.top;
	};
	return {
		handled: true,
		whenSingleClick: () => {
			if (signal.aborted) return;
			const width = currentWidth();
			if (unit.rowAction !== undefined) {
				const beforeRows =
					rowSpanOf(unit.clickedComponent) ??
					(width !== undefined ? unit.clickedComponent.render(width).length : 0);
				const toggled = unit.rowAction();
				if (toggled !== undefined) {
					onToggled?.(toggled, {
						anchorComponent: unit.clickedComponent,
						anchorLocalRow: unit.clickedRow,
						beforeBodyRows: 1,
						growth: () =>
							width === undefined ? 0 : Math.max(0, unit.clickedComponent.render(width).length - beforeRows),
					});
				}
				return;
			}
			if (width === undefined) return;
			const blocks = unit.blocks();
			if (!blocks) return;
			const anchorComponent = blocks[0] ?? unit.clickedComponent;
			const anchorLocalRow = anchorComponent.clickArea(width)?.start ?? unit.areaStart;
			const beforeRows = blocks.reduce((sum, block) => sum + (rowSpanOf(block) ?? block.render(width).length), 0);
			const beforeBodyRows = Math.max(1, beforeRows - anchorLocalRow);
			toggleClickedBlocks(
				blocks,
				width,
				(expanded) =>
					onToggled?.(expanded, {
						anchorComponent,
						anchorLocalRow,
						beforeBodyRows,
						growth: () =>
							Math.max(0, blocks.reduce((sum, block) => sum + block.render(width).length, 0) - beforeRows),
					}),
				signal,
			);
		},
		target: {
			component: owner,
			originX: event.screenX - event.x,
			originY: event.screenY - event.y,
			width: event.width,
			height: event.height,
		},
	};
}

/** `result`, with `repaint` run once its single-click action has run, for a view that draws what the action changed. */
export function repaintAfterSingleClick(
	result: TuiMouseEventResult | undefined,
	repaint: () => void,
): TuiMouseEventResult | undefined {
	const action = result?.whenSingleClick;
	if (result === undefined || action === undefined) return result;
	return {
		...result,
		whenSingleClick: () => {
			action();
			repaint();
		},
	};
}

/**
 * `container` drawn outside the transcript, such as the pending area below it, while `hidden` is false. Its blocks
 * take clicks as the transcript's do.
 */
export function clickableBlocksView(container: Container, hidden: () => boolean): Component {
	let paintedWidth: number | undefined;
	const view: Component & Pick<Container, "childAtRow"> = {
		childAtRow: (width, row) => (paintedWidth === width ? container.childAtRow(width, row) : undefined),
		render: (width) => {
			paintedWidth = hidden() ? undefined : width;
			return paintedWidth === undefined ? [] : container.render(width);
		},
		invalidate: () => container.invalidate(),
		handleMouse: (event) => handleTranscriptBlockClick(view, container, event, () => paintedWidth),
	};
	return view;
}
