import * as atomicHost from "@bastani/atomic";
import {
	builtinToolBlockPresentation,
	clickableKeyTextHint,
	formatTokenSegment,
	initTheme,
	isTaskTurnInterrupted,
	isToolBlock,
	keyHint,
	keyHintIfBound,
	keyText,
	navEntryKeys,
	slashCommandHint,
	spanElapsedMs,
	TASK_MARKS,
	type TaskId,
	type TaskRecord,
	ToolBlock,
	ToolBlockGroup,
	ToolBlockMarkdown,
	ToolBlockRecords,
	type ToolBlockStatus,
	type ToolRenderContext,
	type ToolRenderers,
	terminalDisplayText,
} from "@bastani/atomic";
import type { AgentToolResult } from "@bastani/atomic-agent-core";
import type { Message } from "@bastani/atomic-ai/compat";
import {
	type Component,
	Container,
	getKeybindings,
	Text,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@bastani/atomic-tui";
import type { TaskResult, WaitOutcome } from "../../../coding-agent/src/core/tasks/contracts.js";
import { movedLaunchState, onMovedLaunchEnd } from "../runs/foreground/moved-launch.js";
import { currentChildWorktreeNote } from "../runs/foreground/run-worktrees.js";
import {
	clearSubagentChildTranscriptCache,
	isTransferredChildCard,
	onSubagentCardDiscard,
	type SubagentChildIndexEntry,
	type SubagentChildToolCallEntry,
	subagentChildCardRecord,
	subagentChildCardTask,
	subagentChildIndexEntry,
	subagentChildTranscriptDetails,
	watchSubagentChildCard,
} from "../runs/foreground/subagent-child-card-state.js";
import {
	SUBAGENT_CHILD_GONE_STATUS,
	SUBAGENT_CHILD_RELEASED_STATUS,
} from "../runs/foreground/subagent-child-records.js";
import { type BurstDisplaySnapshot, getBurstDisplay } from "../runs/foreground/subagent-executor-burst-display.js";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor-types.js";
import { subagentTaskResultLabel } from "../runs/foreground/task-execution.js";
import { retainedTaskOutput } from "../runs/foreground/task-output-retention.js";
import { formatDuration, formatModelThinking } from "../shared/formatters.js";
import { unwrapSubagentPrompt } from "../shared/prompt-text.js";
import type { AgentProgress, Details, SingleResult, ToolCallSummary } from "../shared/types.js";
import { getSingleResultOutput } from "../shared/utils.js";
import { renderLiveSubagentResult } from "../tui/render.js";
import { displayProgressDurationMs, firstOutputLine, statJoin } from "../tui/render-status-progress.js";

type Theme = Parameters<typeof renderLiveSubagentResult>[2];
type RenderContext = Parameters<typeof renderLiveSubagentResult>[3] & {
	toolCallId: string;
	invalidate: () => void;
	isError?: boolean;
	outputPad?: number;
	args?: unknown;
	cwd?: string;
	getTaskRecord?: ToolRenderContext["getTaskRecord"];
	getElapsedMs?: () => number | undefined;
	getToolDefinition?: (toolName: string) => ToolRenderers | undefined;
};

const SHORT_TITLE_CHARS = 60;
const COLLAPSED_TASK_TITLE_ROWS = 3;

const TOOL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
	read: "Read",
	bash: "Bash",
	edit: "Edit",
	write: "Write",
	search: "Search",
	find: "Find",
	ls: "List",
	todo: "Todo",
	web_search: "WebSearch",
	fetch_content: "Fetch",
	subagent: "Agent",
	intercom: "Intercom",
	contact_supervisor: "Supervisor",
};

const renderRequests = new WeakMap<object, SubagentParamsLike>();
const GLOBAL_THEME_KEY = Symbol.for("@bastani/atomic:theme");

interface TaskElapsedBaseline {
	readonly reportedMs: number | undefined;
	readonly baseMs: number;
	readonly sampledAt: number;
}

interface CachedCompletedToolBlock {
	readonly signature: string;
	readonly component: Component;
}

interface CachedExpandedSections {
	readonly key: string;
	readonly hydratedRef: unknown;
	readonly statusLineHolder: { current: string | (() => string) };
	readonly records: ToolBlockRecords;
	readonly completedToolBlocks: Map<string, CachedCompletedToolBlock>;
}

function currentThemeInstance(): unknown {
	return (globalThis as Record<symbol, unknown>)[GLOBAL_THEME_KEY];
}

function noColorEnabled(): boolean {
	return process.env.NO_COLOR !== undefined;
}

function isWorkingComponent(component: Component): boolean {
	return "isWorking" in component && typeof component.isWorking === "function" && component.isWorking() === true;
}

class MemoizedComponent implements Component {
	private cachedWidth: number | undefined;
	private cachedNoColor: boolean | undefined;
	private cachedTheme: unknown;
	private cachedLines: string[] | undefined;

	constructor(private readonly inner: Component) {}

	isWorking(): boolean {
		return isWorkingComponent(this.inner);
	}

	invalidate(): void {
		this.cachedLines = undefined;
		this.cachedWidth = undefined;
		this.inner.invalidate();
	}

	render(width: number): string[] {
		if (this.isWorking()) {
			this.cachedLines = undefined;
			return this.inner.render(width);
		}
		const currentNoColor = noColorEnabled();
		const currentTheme = currentThemeInstance();
		if (
			this.cachedLines !== undefined &&
			this.cachedWidth === width &&
			this.cachedNoColor === currentNoColor &&
			this.cachedTheme === currentTheme
		) {
			return this.cachedLines;
		}
		const lines = this.inner.render(width);
		this.cachedWidth = width;
		this.cachedNoColor = currentNoColor;
		this.cachedTheme = currentTheme;
		this.cachedLines = lines;
		return lines;
	}
}

function completedToolCallSignature(entry: SubagentChildToolCallEntry): string {
	return `${entry.name}\u0000${entry.isError ? "1" : "0"}\u0000${entry.durationMs ?? ""}\u0000${entry.resultText ?? ""}`;
}

const taskElapsedBaselines = new WeakMap<object, Map<string, TaskElapsedBaseline>>();
const expandedSectionCaches = new WeakMap<object, Map<string, CachedExpandedSections>>();
function discardExpandedSections(card: object) {
	expandedSectionCaches.delete(card);
}

function resolveLiveTaskElapsedMs(
	state: object,
	taskId: string,
	task: TaskRecord | undefined,
	running: boolean,
	fallbackElapsedMs?: number,
): number {
	if (task?.elapsedSpan) return spanElapsedMs(task.elapsedSpan);
	if (task?.execution.kind === "queued") return 0;
	const reportedMs = task?.metrics?.elapsedMs;
	if (!running) {
		taskElapsedBaselines.get(state)?.delete(taskId);
		return reportedMs ?? fallbackElapsedMs ?? 0;
	}
	if (reportedMs === undefined && fallbackElapsedMs === undefined && task === undefined) {
		return 0;
	}
	const now = Date.now();
	let map = taskElapsedBaselines.get(state);
	if (!map) {
		map = new Map();
		taskElapsedBaselines.set(state, map);
	}
	const existing = map.get(taskId);
	if (!existing || existing.reportedMs !== reportedMs) {
		const baseMs = reportedMs ?? fallbackElapsedMs ?? 0;
		map.set(taskId, { reportedMs, baseMs, sampledAt: now });
		return Math.max(baseMs, fallbackElapsedMs ?? 0);
	}
	return Math.max(existing.baseMs + Math.max(0, now - existing.sampledAt), fallbackElapsedMs ?? 0);
}

interface DynamicToolBlockState {
	readonly block: ToolBlock;
	readonly working: boolean;
	/** All `block` draws from, when that is plain values: the same key at the same width, theme and colour draws the same rows. */
	readonly rowKey?: string;
}

interface DrawnRows {
	readonly rowKey: string;
	readonly width: number;
	readonly noColor: boolean;
	readonly theme: unknown;
	readonly expandHint: string;
	readonly lines: string[];
}

/** Where one child's row of a card keeps the rows it last drew. */
interface DrawnRowsSlot {
	get(): DrawnRows | undefined;
	set(rows: DrawnRows | undefined): void;
}

/**
 * The rows each child of a card last drew, by its place in the card. Kept with the card's renderer state, not with the
 * card: a new result, such as the one every frame request carries, rebuilds the card, and a child whose row shows the
 * same values keeps its rows instead of drawing them again.
 */
const drawnRowsByCard = new WeakMap<object, Map<number, DrawnRows>>();

function drawnRowsSlot(state: object, slot: number): DrawnRowsSlot {
	return {
		get: () => drawnRowsByCard.get(state)?.get(slot),
		set: (rows) => {
			let card = drawnRowsByCard.get(state);
			if (rows === undefined) {
				card?.delete(slot);
				return;
			}
			if (card === undefined) {
				card = new Map();
				drawnRowsByCard.set(state, card);
			}
			card.set(slot, rows);
		},
	};
}

class DynamicToolBlock implements Component {
	readonly toolBlockKind = "block" as const;
	private readonly drawn: DrawnRowsSlot;
	constructor(
		private readonly evaluate: () => DynamicToolBlockState,
		private readonly release?: () => void,
		drawn?: DrawnRowsSlot,
	) {
		let own: DrawnRows | undefined;
		this.drawn = drawn ?? {
			get: () => own,
			set: (rows) => {
				own = rows;
			},
		};
	}
	dispose(): void {
		this.release?.();
	}
	isWorking(): boolean {
		return this.evaluate().working;
	}
	invalidate(): void {
		this.drawn.set(undefined);
	}
	render(width: number): string[] {
		const { block, rowKey } = this.evaluate();
		if (rowKey === undefined) {
			this.drawn.set(undefined);
			return block.render(width);
		}
		const noColor = noColorEnabled();
		const theme = currentThemeInstance();
		// A collapsed row ends with the expand key's hint, which a keybinding reload changes in place.
		const expandHint = keyHintIfBound("app.tools.expand", "to expand");
		const drawn = this.drawn.get();
		if (
			drawn !== undefined &&
			drawn.rowKey === rowKey &&
			drawn.width === width &&
			drawn.noColor === noColor &&
			drawn.theme === theme &&
			drawn.expandHint === expandHint
		)
			return drawn.lines;
		const lines = block.render(width);
		this.drawn.set({ rowKey, width, noColor, theme, expandHint, lines });
		return lines;
	}
}

class DynamicToolBlockGroup implements Component {
	readonly toolBlockKind = "group" as const;
	constructor(private readonly blocks: readonly (ToolBlock | DynamicToolBlock)[]) {}
	dispose(): void {
		for (const block of this.blocks) if (block instanceof DynamicToolBlock) block.dispose();
	}
	isWorking(): boolean {
		return this.blocks.some((block) => block.isWorking());
	}
	invalidate(): void {
		for (const block of this.blocks) block.invalidate();
	}
	render(width: number): string[] {
		const rows: string[] = [];
		for (const block of this.blocks) {
			const rendered = block.render(width);
			if (rendered.length === 0) continue;
			if (rows.length > 0) rows.push("");
			rows.push(...rendered);
		}
		return rows;
	}
}

function ensureGlobalTheme(): void {
	if (!(globalThis as Record<symbol, unknown>)[GLOBAL_THEME_KEY]) {
		initTheme("dark", false);
	}
}

class OneLine implements Component {
	constructor(
		private readonly text: string | (() => string),
		private readonly hasHiddenDetails = false,
	) {}
	/** A live line (its text read at each render, such as a running child's elapsed time) keeps the working clock. */
	isWorking(): boolean {
		return typeof this.text === "function";
	}
	invalidate(): void {}
	render(width: number): string[] {
		if (width < 1) return [];
		const text = typeof this.text === "string" ? this.text : this.text();
		const preview = this.hasHiddenDetails ? atomicHost.toolBlockPreviewLine?.(text, width, true) : undefined;
		return [preview ?? truncateToWidth(text, width, "…")];
	}
}

function managementPreview(
	text: string,
	style: (line: string) => string,
	hasDetails?: (width: number) => boolean,
): Component {
	const newline = text.indexOf("\n");
	const first = style(newline === -1 ? text : text.slice(0, newline));
	const preview = newline === -1 ? first : first + text.slice(newline);
	return {
		invalidate() {},
		render: (width) => [
			atomicHost.toolBlockPreviewLine?.(preview, width, hasDetails?.(width)) ?? truncateToWidth(first, width, "…"),
		],
	};
}

const managementText = (text: string) => terminalDisplayText(text).replaceAll("\t", "    ").trim();

/** The first `limit` rows of `text` wrapped to `width`, the last one ending in "…" when rows are left out. */
function previewRows(text: string, width: number, limit: number): string[] {
	const rows = wrapTextWithAnsi(text, Math.max(1, width));
	if (rows.length <= limit) return rows;
	return [...rows.slice(0, limit - 1), truncateToWidth(`${rows[limit - 1]?.trimEnd() ?? ""}…`, width, "…")];
}

const displayText = (text: string) =>
	text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

const firstDisplayLine = (text: string) => displayText(firstOutputLine(text)).trim();

export { unwrapSubagentPrompt };

export function shortSubagentTaskTitle(title: string): string {
	const unwrapped = unwrapSubagentPrompt(title);
	const rawLine = unwrapped.split("\n").find((part) => displayText(part).trim().length > 0) ?? "";
	const line = displayText(rawLine).trim();
	const sentence = /^(.{12,}?[.!?])(\s|$)/.exec(line)?.[1];
	if (sentence !== undefined && sentence.length <= SHORT_TITLE_CHARS) return sentence;
	if (line.length <= SHORT_TITLE_CHARS) return line;
	const cut = line.slice(0, SHORT_TITLE_CHARS);
	const space = cut.lastIndexOf(" ");
	return `${(space > SHORT_TITLE_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function formatAgentBlockArgs(agent: string | undefined, task: string | undefined): string {
	const cleanAgent = displayText(agent || "?").trim() || "?";
	const shortTitle = shortSubagentTaskTitle(task ?? "");
	return shortTitle && shortTitle !== cleanAgent ? `${cleanAgent} · ${shortTitle}` : cleanAgent;
}

/** Maximum per-task cards expanded in one tool-call or tool-result UI block; larger batches summarize the tail. */
const MAX_RENDERED_PARALLEL_TASKS = 200;

function expandParallelTasksBounded(
	args: SubagentParamsLike | undefined,
	burstCount?: number,
	maxItems = MAX_RENDERED_PARALLEL_TASKS,
): { readonly items: Array<{ agent: string; task: string }>; readonly total: number } {
	const cap = Math.max(0, maxItems);
	if (!args) {
		const total = Math.max(1, burstCount ?? 1);
		return {
			items: Array.from({ length: Math.min(total, cap) }, () => ({ agent: "agent", task: "" })),
			total,
		};
	}
	if ((args.tasks?.length ?? 0) > 0) {
		const items: Array<{ agent: string; task: string }> = [];
		let total = 0;
		for (const task of args.tasks ?? []) {
			const count =
				typeof task.count === "number" && Number.isSafeInteger(task.count) && task.count >= 1 ? task.count : 1;
			total = count > Number.MAX_SAFE_INTEGER - total ? Number.MAX_SAFE_INTEGER : total + count;
			const take = Math.min(count, Math.max(0, cap - items.length));
			for (let i = 0; i < take; i++) items.push({ agent: task.agent || "agent", task: task.task ?? "" });
		}
		return { items, total };
	}
	if (burstCount !== undefined && burstCount > 1) {
		const total = Number.isSafeInteger(burstCount) ? burstCount : MAX_RENDERED_PARALLEL_TASKS;
		return {
			items: Array.from({ length: Math.min(total, cap) }, (_, index) =>
				index === 0
					? { agent: args.agent || "agent", task: args.task ?? "" }
					: { agent: args.agent || "agent", task: "" },
			),
			total,
		};
	}
	if (args.agent) return { items: cap > 0 ? [{ agent: args.agent, task: args.task ?? "" }] : [], total: 1 };
	return { items: [], total: 0 };
}

function hasPanelRow(task: TaskRecord | undefined, observation?: Pick<WaitOutcome, "kind">): boolean {
	if (task !== undefined) {
		if (task.execution.kind === "settled") return false;
		if (task.wasBackground === true) return true;
		return task.observation.kind === "background" && task.observation.reason !== "not-observed";
	}
	return observation === undefined || observation.kind === "yielded";
}

function toolDisplayName(name: string): string {
	return TOOL_DISPLAY_NAMES[name] ?? name;
}

function summarizeToolArgs(name: string, args: Record<string, unknown>): string {
	if (name === "bash" && typeof args.command === "string") {
		const lines = args.command.split("\n");
		return lines.length > 1 ? `${lines[0] ?? ""}…` : (lines[0] ?? "");
	}
	if ((name === "read" || name === "write" || name === "edit") && typeof (args.path ?? args.file_path) === "string") {
		const target = String(args.path ?? args.file_path);
		const offset = typeof args.offset === "number" ? args.offset : undefined;
		const limit = typeof args.limit === "number" ? args.limit : undefined;
		if (name === "read" && offset !== undefined && limit !== undefined) {
			return `${target}:${offset}-${offset + limit - 1}`;
		}
		return target;
	}
	if (name === "search" && typeof args.pattern === "string") {
		const paths = typeof args.paths === "string" ? args.paths : undefined;
		return paths ? `/${args.pattern}/ in ${paths}` : `/${args.pattern}/`;
	}
	if ((name === "find" || name === "ls") && typeof (args.path ?? args.paths) === "string") {
		return String(args.path ?? args.paths);
	}
	for (const value of Object.values(args)) {
		if (typeof value === "string" && value.trim()) return value.trim().split("\n")[0] ?? "";
	}
	return "";
}

class ComponentList implements Component {
	constructor(private readonly items: readonly Component[]) {}
	isWorking(): boolean {
		return this.items.some((item) => isWorkingComponent(item));
	}
	invalidate(): void {
		for (const item of this.items) item.invalidate();
	}
	render(width: number): string[] {
		const rows: string[] = [];
		for (const item of this.items) {
			const rendered = item.render(width);
			if (rendered.length === 0) continue;
			if (rows.length > 0) rows.push("");
			rows.push(...rendered);
		}
		return rows;
	}
}

class UnpaddedBlockComponent implements Component {
	constructor(private readonly inner: Component) {}
	invalidate(): void {
		this.inner.invalidate();
	}
	render(width: number): string[] {
		if (width < 1) return [];
		const lines = this.inner.render(width + 1);
		if (lines.length > 0 && lines.every((line) => line.startsWith(" "))) {
			return lines.map((line) => truncateToWidth(line.slice(1), width, "…"));
		}
		return this.inner.render(width);
	}
}

function innerToolBlockFromEntry(
	entry: SubagentChildToolCallEntry,
	parentRunning: boolean,
	theme: Theme,
	context?: Pick<RenderContext, "cwd" | "getToolDefinition">,
): Component {
	const isPartial = !entry.completed && parentRunning;
	const isError = entry.isError === true;
	const status: ToolBlockStatus = entry.completed
		? entry.isError
			? "failure"
			: "success"
		: parentRunning
			? "running"
			: "stopped";
	const meta =
		entry.durationMs !== undefined && entry.durationMs >= 1000 ? [formatDuration(entry.durationMs)] : undefined;
	const cwd = context?.cwd ?? process.cwd();
	const resultContent =
		entry.resultContent ?? (entry.resultText !== undefined ? [{ type: "text", text: entry.resultText }] : []);
	const presentation = builtinToolBlockPresentation({
		toolName: entry.name,
		args: entry.args,
		result: entry.completed
			? {
					content: resultContent,
					details: entry.resultDetails,
					isError,
					durationMs: entry.durationMs,
				}
			: undefined,
		expanded: false,
		isPartial,
		cwd,
		executionStarted: true,
		argsComplete: true,
		elapsedMs: entry.durationMs,
	});
	const toolDef = context?.getToolDefinition?.(entry.name);
	if (presentation !== undefined && !toolDef?.renderCall && !toolDef?.renderResult) {
		return new ToolBlock({
			status: presentation.status ?? status,
			title: presentation.title,
			args: presentation.args,
			meta: presentation.meta,
			details: presentation.details,
			outputPad: 0,
		});
	}
	if (toolDef?.renderCall || toolDef?.renderResult) {
		const innerContext: ToolRenderContext = {
			args: entry.args,
			toolCallId: entry.id || entry.name,
			invalidate: () => {},
			lastComponent: undefined,
			state: {},
			cwd,
			executionStarted: true,
			argsComplete: true,
			isPartial,
			expanded: false,
			showImages: false,
			isError,
			durationMs: isPartial ? undefined : entry.durationMs,
			outputPad: 0,
			getToolDefinition: context?.getToolDefinition,
			keyText,
			keyHint,
		};
		let callComp: Component | undefined;
		if (toolDef.renderCall) {
			try {
				callComp = toolDef.renderCall(entry.args, theme, innerContext);
			} catch {
				callComp = new Text(theme.fg("toolTitle", theme.bold(entry.name)), 0, 0);
			}
		}
		let resultComp: Component | undefined;
		if (entry.completed && toolDef.renderResult) {
			try {
				resultComp = toolDef.renderResult(
					{
						content: resultContent as AgentToolResult<unknown>["content"],
						details: entry.resultDetails,
					},
					{ expanded: false, isPartial },
					theme,
					innerContext,
				);
			} catch {
				const firstResult = entry.resultText ? firstDisplayLine(entry.resultText) : "";
				if (firstResult) {
					resultComp = new Text(theme.fg(isError ? "error" : "toolOutput", firstResult), 0, 0);
				}
			}
		} else if (presentation?.details) {
			resultComp = presentation.details;
		} else if (entry.resultText) {
			const firstResult = firstDisplayLine(entry.resultText);
			if (firstResult) {
				resultComp = new Text(theme.fg(isError ? "error" : "toolOutput", firstResult), 0, 0);
			}
		}
		if (resultComp && isToolBlock(resultComp)) return new UnpaddedBlockComponent(resultComp);
		if (callComp && isToolBlock(callComp)) return new UnpaddedBlockComponent(callComp);
		return new ToolBlock({
			status,
			title: callComp ?? (presentation ? presentation.title : toolDisplayName(entry.name)),
			args: callComp ? undefined : presentation ? presentation.args : summarizeToolArgs(entry.name, entry.args),
			...(presentation?.meta ? { meta: presentation.meta } : meta ? { meta } : {}),
			...(resultComp ? { details: resultComp } : {}),
			outputPad: 0,
		});
	}
	if (presentation !== undefined) {
		return new ToolBlock({
			status: presentation.status ?? status,
			title: presentation.title,
			args: presentation.args,
			meta: presentation.meta,
			details: presentation.details,
			outputPad: 0,
		});
	}
	const firstResult = entry.resultText ? firstDisplayLine(entry.resultText) : "";
	return new ToolBlock({
		status,
		title: toolDisplayName(entry.name),
		args: summarizeToolArgs(entry.name, entry.args),
		...(meta ? { meta } : {}),
		...(firstResult
			? { details: new Text(theme.fg(entry.isError ? "error" : "toolOutput", firstResult), 0, 0) }
			: {}),
		outputPad: 0,
	});
}

function toolEntriesFromMessages(messages: readonly Message[] | undefined): SubagentChildToolCallEntry[] {
	if (!messages || messages.length === 0) return [];
	const resultsById = new Map<
		string,
		{
			content: readonly { type: string; text?: string; data?: string; mimeType?: string }[];
			details?: unknown;
			text: string;
			isError: boolean;
		}
	>();
	for (const msg of messages) {
		if (msg.role !== "toolResult") continue;
		const id = "toolCallId" in msg && typeof msg.toolCallId === "string" ? msg.toolCallId : "";
		if (!id) continue;
		const content = Array.isArray(msg.content)
			? (msg.content as readonly { type: string; text?: string; data?: string; mimeType?: string }[])
			: [];
		const text = content
			.filter(
				(part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string",
			)
			.map((part) => part.text)
			.join("\n");
		resultsById.set(id, {
			content,
			...("details" in msg && msg.details !== undefined ? { details: msg.details } : {}),
			text,
			isError: msg.isError === true,
		});
	}
	const entries: SubagentChildToolCallEntry[] = [];
	for (const msg of messages) {
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const part of msg.content) {
			if (part.type !== "toolCall") continue;
			const id = typeof part.id === "string" ? part.id : "";
			const args =
				typeof part.arguments === "object" && part.arguments !== null && !Array.isArray(part.arguments)
					? (part.arguments as Record<string, unknown>)
					: {};
			const matched = id ? resultsById.get(id) : undefined;
			entries.push({
				id,
				name: part.name,
				args,
				...(matched
					? {
							resultContent: matched.content,
							...(matched.details !== undefined ? { resultDetails: matched.details } : {}),
							resultText: matched.text,
							isError: matched.isError,
							completed: true,
						}
					: { completed: false }),
			});
		}
	}
	return entries;
}

function toolBlocksFromSummaries(
	summaries: readonly ToolCallSummary[] | undefined,
	progress: AgentProgress | undefined,
): ToolBlock[] {
	if (summaries && summaries.length > 0) {
		return summaries.map((summary) => {
			const raw = displayText(summary.expandedText || summary.text).trim();
			if (raw.startsWith("$ ")) {
				return new ToolBlock({
					status: "success",
					title: "Bash",
					args: raw.slice(2).trim(),
					outputPad: 0,
				});
			}
			const space = raw.indexOf(" ");
			const name = space > 0 ? raw.slice(0, space) : raw;
			const argText = space > 0 ? raw.slice(space + 1).trim() : "";
			return new ToolBlock({
				status: "success",
				title: toolDisplayName(name),
				args: argText,
				outputPad: 0,
			});
		});
	}
	if (!progress) return [];
	const blocks = progress.recentTools.map(
		(tool) =>
			new ToolBlock({
				status: "success",
				title: toolDisplayName(tool.tool),
				args: displayText(tool.args),
				outputPad: 0,
			}),
	);
	if (progress.currentTool) {
		blocks.push(
			new ToolBlock({
				status: progress.status === "running" ? "running" : "stopped",
				title: toolDisplayName(progress.currentTool),
				args: displayText(progress.currentToolArgs ?? ""),
				outputPad: 0,
			}),
		);
	}
	return blocks;
}

class SectionRecord implements Component {
	constructor(
		private readonly heading: string,
		private readonly content: Component,
	) {}
	isWorking(): boolean {
		return isWorkingComponent(this.content);
	}
	invalidate(): void {
		this.content.invalidate();
	}
	render(width: number): string[] {
		return [this.heading, ...this.content.render(width)];
	}
}

function extractInlineSettledOutput(result: AgentToolResult<Details>, taskId: string): string | undefined {
	const textPart = result.content.find((part) => part.type === "text");
	if (textPart?.type !== "text") return undefined;
	const prefix = `Output of ${taskId} (`;
	const start = textPart.text.indexOf(prefix);
	if (start < 0) return undefined;
	const afterStart = textPart.text.slice(start);
	const nextOutput = afterStart.indexOf("\n\nOutput of ", prefix.length);
	const section = nextOutput >= 0 ? afterStart.slice(0, nextOutput) : afterStart;
	const lines = section.split("\n").slice(1);
	while (
		lines.length > 0 &&
		/^(?:Model: ran on |Project trust: |Requested output: |Output file error: |Full output: )/.test(lines[0] ?? "")
	) {
		lines.shift();
	}
	const body = lines.join("\n").trim();
	return body || undefined;
}

function buildExpandedDetails(input: {
	readonly state?: object;
	readonly cacheId?: string;
	readonly hydratedRef?: unknown;
	readonly statusLine: string | (() => string);
	/** The child is running: its unfinished tool calls are still working, and an empty result reads `Running…`. */
	readonly running: boolean;
	readonly promptText: string;
	readonly buildToolBlocks: (
		previousCompleted?: ReadonlyMap<string, CachedCompletedToolBlock>,
		nextCompleted?: Map<string, CachedCompletedToolBlock>,
	) => readonly Component[];
	readonly toolCallsUnavailable?: string;
	readonly resultText?: string;
	readonly failureText?: string;
	readonly theme: Theme;
}): ToolBlockRecords {
	const {
		state,
		cacheId,
		hydratedRef,
		statusLine,
		running,
		promptText,
		buildToolBlocks,
		toolCallsUnavailable,
		resultText,
		failureText,
		theme,
	} = input;
	const cleanPrompt = unwrapSubagentPrompt(promptText);
	const runningKey = running ? "1" : "0";
	const key = `${runningKey}\u0000${cleanPrompt}\u0000${toolCallsUnavailable ?? ""}\u0000${resultText ?? ""}\u0000${failureText ?? ""}`;
	const makeSections = (toolBlocks: readonly Component[]): readonly Component[] => [
		new MemoizedComponent(
			new SectionRecord(
				theme.bold("Prompt"),
				cleanPrompt ? new ToolBlockMarkdown(cleanPrompt) : new Text(theme.fg("dim", "(none)"), 0, 0),
			),
		),
		new MemoizedComponent(
			new SectionRecord(
				theme.bold("Tool calls"),
				toolBlocks.length > 0
					? new ComponentList(toolBlocks)
					: new Text(theme.fg("dim", toolCallsUnavailable || "(none)"), 0, 0),
			),
		),
		new MemoizedComponent(
			new SectionRecord(
				theme.bold("Result"),
				resultText
					? new ToolBlockMarkdown(resultText)
					: failureText
						? new Text(theme.fg("error", displayText(failureText)), 0, 0)
						: new Text(theme.fg("dim", running ? "Running…" : "(no output)"), 0, 0),
			),
		),
	];
	if (state && cacheId) {
		let cache = expandedSectionCaches.get(state);
		if (!cache) {
			cache = new Map();
			expandedSectionCaches.set(state, cache);
		}
		const existing = cache.get(cacheId);
		if (existing && existing.key === key && existing.hydratedRef === hydratedRef) {
			existing.statusLineHolder.current = statusLine;
			return existing.records;
		}
		const nextCompleted = new Map<string, CachedCompletedToolBlock>();
		const toolBlocks = buildToolBlocks(existing?.completedToolBlocks, nextCompleted);
		const statusLineHolder = { current: statusLine };
		const statusComponent = new OneLine(() =>
			typeof statusLineHolder.current === "function" ? statusLineHolder.current() : statusLineHolder.current,
		);
		const records = new ToolBlockRecords([statusComponent, ...makeSections(toolBlocks)]);
		cache.set(cacheId, { key, hydratedRef, statusLineHolder, records, completedToolBlocks: nextCompleted });
		return records;
	}
	const toolBlocks = buildToolBlocks();
	return new ToolBlockRecords([new OneLine(statusLine), ...makeSections(toolBlocks)]);
}

/** A released child's status words: what it waits on, by tool name, as `/tasks` and the agent panel name it. */
function waitingText(tools: string | undefined): string {
	return `Waiting on ${displayText(tools ?? "a tool call")}`;
}

/** The tools a released child waits on, by name and once each; undefined for any other result. */
function releasedWaitingTools(result: TaskResult): string | undefined {
	if (result.kind !== "cancelled" || result.released === undefined) return undefined;
	return [...new Set(result.released.waitingOn.map((call) => call.toolName))].join(", ") || undefined;
}

/**
 * A launched subagent waiting for its turn to run, or being stopped: the agent panel's `queued` and `stopping`. The live
 * task says so, or, with no live task, the child's own record of this task while it waits to be dispatched (its span is
 * null until then). A saved receipt can predate dispatch, and a settled result or a record of its end outranks both.
 */
function waitingState(input: {
	readonly freshTask: TaskRecord | undefined;
	readonly record: Pick<SubagentChildIndexEntry, "state" | "elapsedSpan" | "taskId"> | undefined;
	readonly settled: TaskResult | undefined;
	readonly observation: { readonly kind: WaitOutcome["kind"]; readonly taskId: string };
	readonly activeTaskId: string;
}): "queued" | "stopping" | undefined {
	const { freshTask, record, settled, observation, activeTaskId } = input;
	if (settled !== undefined || record?.state === "terminal") return undefined;
	if (observation.kind === "settled" && observation.taskId === activeTaskId) return undefined;
	const kind = freshTask?.execution.kind;
	if (kind === "cancelling") return "stopping";
	if (kind === "queued") return "queued";
	if (kind === undefined && record?.elapsedSpan === null && record.taskId === activeTaskId) return "queued";
	return undefined;
}

/** The saved records of a result, by task: each child of a card of 100 children looks its own up. */
const savedTaskRecordIndex = new WeakMap<readonly TaskRecord[], ReadonlyMap<string, TaskRecord>>();

function savedTaskRecord(records: readonly TaskRecord[] | undefined, taskId: string): TaskRecord | undefined {
	if (records === undefined) return undefined;
	let index = savedTaskRecordIndex.get(records);
	if (index === undefined) {
		const byTask = new Map<string, TaskRecord>();
		for (const record of records) if (!byTask.has(record.ref.taskId)) byTask.set(record.ref.taskId, record);
		index = byTask;
		savedTaskRecordIndex.set(records, index);
	}
	return index.get(taskId);
}

function buildOutcomeToolBlock(input: {
	readonly slot: number;
	readonly outcome:
		| { readonly kind: "sdk-handoff"; readonly childId: string; readonly taskId: string }
		| Extract<NonNullable<Details["taskResponse"]>, { kind: "admitted" | "unstarted" }>
		| NonNullable<Extract<NonNullable<Details["taskResponse"]>, { kind: "parallel" }>["slots"][number]["outcome"]>;
	readonly identity?: { readonly agent: string; readonly task: string };
	readonly result: AgentToolResult<Details>;
	readonly expanded: boolean;
	readonly theme: Theme;
	readonly context: RenderContext;
}): DynamicToolBlock {
	const { outcome, identity, result, expanded, theme, context } = input;
	if (outcome.kind === "unstarted") {
		const agentName = identity?.agent || "agent";
		const promptText = identity?.task || "";
		const args = formatAgentBlockArgs(agentName, promptText);
		if (outcome.reason.kind === "rejected") {
			const reason = firstDisplayLine(outcome.reason.error.message || "Not started");
			const statusLine = theme.fg("error", ["Failed", reason].filter(Boolean).join(" · "));
			const tree = result.details?.rejectedWorktrees?.[input.slot];
			const block = new ToolBlock({
				status: "failure",
				title: "Agent",
				args,
				body: tree
					? {
							invalidate() {},
							render(width) {
								const note = currentChildWorktreeNote(tree.runId, tree.index);
								return note ? new Text(theme.fg("dim", note), 0, 0).render(width) : [];
							},
						}
					: undefined,
				details: expanded
					? buildExpandedDetails({
							statusLine,
							running: false,
							promptText,
							buildToolBlocks: () => [],
							failureText: outcome.reason.error.message,
							theme,
						})
					: new OneLine(statusLine, Boolean(promptText || outcome.reason.error.message.includes("\n"))),
				outputPad: context.outputPad,
			});
			return new DynamicToolBlock(() => ({ block, working: false }));
		}
		const statusLine = statJoin(theme, ["Stopped"]);
		const block = new ToolBlock({
			status: "task-stopped",
			title: "Agent",
			args,
			details: expanded
				? buildExpandedDetails({
						statusLine,
						running: false,
						promptText,
						buildToolBlocks: () => [],
						theme,
					})
				: new OneLine(statusLine, Boolean(promptText)),
			outputPad: context.outputPad,
		});
		return new DynamicToolBlock(() => ({ block, working: false }));
	}

	const observation =
		outcome.kind === "sdk-handoff" ? { kind: "yielded" as const, taskId: outcome.taskId } : outcome.observation;
	const savedTask = savedTaskRecord(result.details?.taskRecords, observation.taskId);
	const childId = outcome.kind === "sdk-handoff" ? outcome.childId : savedTask?.launchOperationId;
	const initialRecord = subagentChildCardRecord(childId, observation.taskId);
	watchSubagentChildCard(
		context.state,
		context.invalidate,
		initialRecord?.childId ?? childId ?? observation.taskId,
		result.details?.ownerSessionId,
	);

	const evaluate = (): DynamicToolBlockState => {
		const record = subagentChildCardRecord(childId, observation.taskId);
		if (record && isTransferredChildCard(record, result.details?.ownerSessionId)) {
			return {
				block: new ToolBlock({
					status: "task-stopped",
					title: "Agent",
					args: formatAgentBlockArgs(identity?.agent ?? savedTask?.agentName, savedTask?.title ?? identity?.task),
					details: new OneLine(statJoin(theme, ["Transferred"])),
					outputPad: context.outputPad,
				}),
				working: false,
			};
		}
		const activeTaskId = record?.taskId ?? observation.taskId;
		const freshTask = context.getTaskRecord?.(activeTaskId as TaskId);
		const task = freshTask ?? (savedTask?.ref.taskId === activeTaskId ? savedTask : undefined);
		const hydrated = expanded && record ? subagentChildTranscriptDetails(context.state, record) : undefined;
		const recordTask = record ? subagentChildCardTask(record) : undefined;
		const agentName = identity?.agent || task?.agentName || record?.agent || "agent";
		const headerTask = task?.title || recordTask || identity?.task || hydrated?.prompt || "";
		const promptText = hydrated?.prompt || identity?.task || recordTask || task?.title || "";
		const args = formatAgentBlockArgs(agentName, headerTask);
		const taskSettled = task?.execution.kind === "settled" ? task.execution.result : undefined;
		const failure =
			taskSettled?.kind === "failed"
				? taskSettled.message
				: observation.kind === "settled" && observation.result.kind === "failed"
					? observation.result.message
					: undefined;

		// A saved receipt can predate dispatch, or belong to an earlier run of this child.
		const span = freshTask?.elapsedSpan ?? record?.elapsedSpan;
		const turnInterrupted =
			(task !== undefined && isTaskTurnInterrupted(task)) ||
			(record?.state === "running" && !taskSettled && span?.endedAt !== undefined);
		const isRunningNow =
			task?.attention.kind === "input-needed" || turnInterrupted
				? false
				: taskSettled !== undefined
					? false
					: record
						? record.state === "running"
						: observation.kind === "yielded" ||
							task?.execution.kind === "running" ||
							task?.execution.kind === "queued";

		const elapsedMs =
			record?.state === "terminal" && record.elapsedMs !== undefined
				? record.elapsedMs
				: span !== undefined
					? span === null
						? 0
						: spanElapsedMs(span)
					: resolveLiveTaskElapsedMs(
							context.state,
							activeTaskId,
							task,
							isRunningNow,
							record?.taskId !== observation.taskId && record !== undefined
								? record.elapsedMs
								: context.getElapsedMs?.(),
						);
		const tokens = task?.metrics?.tokenCount ?? 0;
		const elapsedText = elapsedMs > 0 ? formatDuration(elapsedMs) : "";
		const runningElapsedText = elapsedMs >= 1000 ? formatDuration(elapsedMs) : "";
		const tokenText = formatTokenSegment({ mode: "receiving", count: tokens });
		const waiting = waitingState({ freshTask, record, settled: taskSettled, observation, activeTaskId });

		let status: ToolBlockStatus;
		let statusLine: string;

		if (waiting === "stopping") {
			// Being stopped, as the agent panel shows it, whatever it was doing.
			status = "task-stopping";
			statusLine = statJoin(theme, ["Stopping", elapsedText]);
		} else if (waiting === "queued") {
			status = "task-queued";
			statusLine = statJoin(theme, ["Queued"]);
		} else if (task?.attention.kind === "input-needed") {
			status = "input";
			const questionFirstLine = firstDisplayLine(task.attention.prompt || "");
			const answerKey = navEntryKeys(getKeybindings(), { action: "app.agents.focus", label: "to answer" });
			statusLine = statJoin(theme, [
				"Needs input",
				questionFirstLine,
				answerKey ? clickableKeyTextHint(answerKey, " to answer") : "",
			]);
		} else if (turnInterrupted) {
			// Esc in its chat paused it: it is still running, and a message continues it.
			status = "paused";
			statusLine = statJoin(theme, ["Paused", elapsedText]);
		} else if (taskSettled !== undefined && (!record || record.state === "running")) {
			if (taskSettled.kind === "completed") {
				status = "success";
				statusLine = statJoin(theme, ["Done", elapsedText, tokenText]);
			} else if (taskSettled.kind === "failed") {
				status = "failure";
				const reason = firstDisplayLine(taskSettled.message || "");
				statusLine = theme.fg("error", ["Failed", elapsedText, reason].filter(Boolean).join(" · "));
			} else if (taskSettled.released) {
				status = "waiting";
				statusLine = statJoin(theme, [waitingText(releasedWaitingTools(taskSettled)), elapsedText]);
			} else if (subagentTaskResultLabel(taskSettled) === "paused · awaiting resume") {
				// Paused or quit until it is resumed: stopped, as the agent panel and /tasks show it.
				status = "task-stopped";
				statusLine = statJoin(theme, ["Paused · awaiting resume", elapsedText]);
			} else {
				status = "task-stopped";
				statusLine = statJoin(theme, ["Stopped", elapsedText]);
			}
		} else if (record) {
			if (record.state === "running") {
				status = "agent-running";
				const manageKey =
					outcome.kind !== "sdk-handoff" && hasPanelRow(task, observation)
						? navEntryKeys(getKeybindings(), { action: "app.agents.focus", label: "to manage" })
						: "";
				statusLine = statJoin(theme, [
					"Running",
					runningElapsedText,
					tokenText,
					manageKey ? clickableKeyTextHint(manageKey, " to manage") : "",
				]);
			} else {
				const terminal = record.terminalStatus ?? "";
				if (terminal === "ok") {
					status = "success";
					statusLine = statJoin(theme, ["Done", elapsedText, tokenText]);
				} else if (terminal === "error" || terminal === SUBAGENT_CHILD_GONE_STATUS) {
					status = "failure";
					const reason = firstDisplayLine(
						failure ?? (terminal === SUBAGENT_CHILD_GONE_STATUS ? "gone after a restart" : ""),
					);
					statusLine = theme.fg("error", ["Failed", elapsedText, reason].filter(Boolean).join(" · "));
				} else if (terminal === "paused" || terminal === "quit") {
					status = "task-stopped";
					const label = terminal === "quit" ? "Quit · paused · awaiting resume" : "Paused · awaiting resume";
					statusLine = statJoin(theme, [label, elapsedText]);
				} else if (terminal === SUBAGENT_CHILD_RELEASED_STATUS) {
					status = "waiting";
					statusLine = statJoin(theme, [
						waitingText(taskSettled === undefined ? undefined : releasedWaitingTools(taskSettled)),
						elapsedText,
					]);
				} else {
					status = "task-stopped";
					statusLine = statJoin(theme, ["Stopped", elapsedText]);
				}
			}
		} else if (observation.kind === "yielded") {
			status = "agent-running";
			const manageKey = hasPanelRow(task, observation)
				? navEntryKeys(getKeybindings(), { action: "app.agents.focus", label: "to manage" })
				: "";
			statusLine = statJoin(theme, [
				"Running",
				runningElapsedText,
				tokenText,
				manageKey ? clickableKeyTextHint(manageKey, " to manage") : "",
			]);
		} else if (observation.result.kind === "completed") {
			status = "success";
			statusLine = statJoin(theme, ["Done", elapsedText, tokenText]);
		} else if (observation.result.kind === "failed") {
			status = "failure";
			const reason = firstDisplayLine(observation.result.message || "");
			statusLine = theme.fg("error", ["Failed", elapsedText, reason].filter(Boolean).join(" · "));
		} else if (observation.result.released) {
			status = "waiting";
			statusLine = statJoin(theme, [waitingText(releasedWaitingTools(observation.result)), elapsedText]);
		} else if (subagentTaskResultLabel(observation.result) === "paused · awaiting resume") {
			status = "task-stopped";
			statusLine = statJoin(theme, ["Paused · awaiting resume", elapsedText]);
		} else {
			status = "task-stopped";
			statusLine = statJoin(theme, ["Stopped", elapsedText]);
		}

		const working = status === "agent-running";

		if (!expanded) {
			const hiddenDetails = Boolean(
				promptText || record || failure || extractInlineSettledOutput(result, activeTaskId),
			);
			return {
				block: new ToolBlock({
					status,
					title: "Agent",
					args,
					details: new OneLine(statusLine, hiddenDetails),
					outputPad: context.outputPad,
				}),
				working,
				rowKey: JSON.stringify([status, args, statusLine, hiddenDetails, context.outputPad ?? null]),
			};
		}

		const ownerId =
			task?.ref.ownerId ?? (observation.kind === "settled" ? observation.result.output?.ownerId : undefined);
		const kept = ownerId ? retainedTaskOutput(ownerId, activeTaskId) : undefined;
		const answer = hydrated?.result ?? (kept?.head.trim() || extractInlineSettledOutput(result, activeTaskId));
		const tree = kept?.worktree ?? record;
		const note = !isRunningNow && tree ? currentChildWorktreeNote(tree.runId, tree.index) : undefined;
		const resultText = note ? [note, answer].filter(Boolean).join("\n\n") : answer;
		const toolCallsUnavailable =
			hydrated?.unavailable ??
			((task?.metrics?.toolCount ?? 0) > 0 && (!hydrated || hydrated.toolCalls.length === 0)
				? "Transcript unavailable"
				: undefined);

		return {
			block: new ToolBlock({
				status,
				title: "Agent",
				args,
				details: buildExpandedDetails({
					state: context.state,
					cacheId: activeTaskId,
					hydratedRef: hydrated?.toolCalls,
					statusLine,
					running: working,
					promptText,
					buildToolBlocks: (previousCompleted, nextCompleted) =>
						(hydrated?.toolCalls ?? []).map((entry) => {
							if (entry.completed && entry.id) {
								const signature = completedToolCallSignature(entry);
								const cached = previousCompleted?.get(entry.id);
								if (cached && cached.signature === signature) {
									nextCompleted?.set(entry.id, cached);
									return cached.component;
								}
								const component = new MemoizedComponent(
									innerToolBlockFromEntry(entry, working, theme, context),
								);
								nextCompleted?.set(entry.id, { signature, component });
								return component;
							}
							const block = innerToolBlockFromEntry(entry, working, theme, context);
							return entry.completed ? new MemoizedComponent(block) : block;
						}),
					toolCallsUnavailable,
					resultText,
					failureText: failure,
					theme,
				}),
				outputPad: context.outputPad,
			}),
			working,
		};
	};

	if (expanded) onSubagentCardDiscard(context.state, discardExpandedSections);
	return new DynamicToolBlock(
		evaluate,
		expanded ? () => clearSubagentChildTranscriptCache(context.state) : undefined,
		drawnRowsSlot(context.state, input.slot),
	);
}

function buildForegroundChildToolBlock(input: {
	readonly child: SingleResult | undefined;
	readonly progress: AgentProgress | undefined;
	readonly identity?: { readonly agent: string; readonly task: string };
	readonly taskRecord?: TaskRecord;
	readonly childId?: string;
	readonly expanded: boolean;
	readonly now?: number;
	readonly theme: Theme;
	readonly outputPad?: number;
	readonly context?: Pick<RenderContext, "cwd" | "getToolDefinition" | "getTaskRecord">;
}): ToolBlock {
	const { child, progress, identity, taskRecord, expanded, now, theme, outputPad, context } = input;
	const activeProgress = child?.progress ?? progress;
	const summary = activeProgress ?? child?.progressSummary;
	const turnInterrupted = taskRecord !== undefined && isTaskTurnInterrupted(taskRecord);
	const isRunning =
		!turnInterrupted && (activeProgress?.status === "running" || (!child && activeProgress?.status === "pending"));
	const agentName = child?.agent || activeProgress?.agent || identity?.agent || taskRecord?.agentName || "agent";
	const headerTask = taskRecord?.title || activeProgress?.task || child?.task || identity?.task || "";
	const rawTask = identity?.task || child?.task || activeProgress?.task || taskRecord?.title || "";
	const args = formatAgentBlockArgs(agentName, headerTask);
	const span = activeProgress?.elapsedSpan ?? taskRecord?.elapsedSpan;
	const elapsedMs = span
		? spanElapsedMs(span, now)
		: summary
			? displayProgressDurationMs(summary, now)
			: (taskRecord?.metrics?.elapsedMs ?? 0);
	const tokens = summary?.tokens ?? taskRecord?.metrics?.tokenCount ?? 0;
	const elapsedText = elapsedMs > 0 ? formatDuration(elapsedMs) : "";
	const tokenText = formatTokenSegment({ mode: "receiving", count: tokens });
	const output = child ? child.truncation?.text || getSingleResultOutput(child) : "";

	let status: ToolBlockStatus;
	let statusLine: string | (() => string);
	/** The child is running here: its live status line and its unfinished tool calls keep working. */
	let live = false;

	if (taskRecord?.attention.kind === "input-needed") {
		status = "input";
		const questionFirstLine = firstDisplayLine(taskRecord.attention.prompt || "");
		const answerKey = navEntryKeys(getKeybindings(), { action: "app.agents.focus", label: "to answer" });
		statusLine = statJoin(theme, [
			"Needs input",
			questionFirstLine,
			answerKey ? clickableKeyTextHint(answerKey, " to answer") : "",
		]);
	} else if (turnInterrupted) {
		status = "paused";
		statusLine = statJoin(theme, ["Paused", elapsedText]);
	} else if (isRunning) {
		status = "agent-running";
		live = true;
		const manageKey = hasPanelRow(taskRecord)
			? navEntryKeys(getKeybindings(), { action: "app.agents.focus", label: "to manage" })
			: "";
		statusLine = () => {
			// Progress may have crossed the engine boundary before the child stopped or started another turn.
			const id = activeProgress?.taskId;
			const current =
				(id ? context?.getTaskRecord?.(id)?.elapsedSpan : undefined) ??
				(input.childId ? subagentChildIndexEntry(input.childId)?.elapsedSpan : undefined) ??
				span;
			const ms = current ? spanElapsedMs(current) : elapsedMs;
			return statJoin(theme, [
				"Running",
				ms >= 1000 ? formatDuration(ms) : "",
				tokenText,
				manageKey ? clickableKeyTextHint(manageKey, " to manage") : "",
			]);
		};
	} else if (!child) {
		status = "task-stopped";
		statusLine = statJoin(theme, ["Stopped", elapsedText]);
	} else if (child.status === "error") {
		status = "failure";
		const reason = firstDisplayLine(child.error ?? (firstOutputLine(output) || "failed"));
		statusLine = theme.fg("error", ["Failed", elapsedText, reason].filter(Boolean).join(" · "));
	} else if (child.detached || child.status === "continued") {
		// It continued on its own and still runs; its own card and the agent panel follow it.
		status = "agent-running";
		statusLine = statJoin(theme, ["Continued", elapsedText]);
	} else if (
		child.interrupted ||
		child.status === "killed" ||
		child.status === "interrupted" ||
		child.status === "skipped"
	) {
		status = "task-stopped";
		statusLine = statJoin(theme, ["Stopped", elapsedText]);
	} else {
		status = "success";
		statusLine = statJoin(theme, ["Done", elapsedText, tokenText]);
	}

	if (!expanded) {
		return new ToolBlock({
			status,
			title: "Agent",
			args,
			details: new OneLine(
				statusLine,
				Boolean(rawTask || output || child?.error || child?.toolCalls?.length || child?.messages?.length || live),
			),
			outputPad,
		});
	}

	const messageEntries = toolEntriesFromMessages(child?.messages);
	const toolBlocks: readonly Component[] =
		messageEntries.length > 0
			? messageEntries.map((entry) => {
					const block = innerToolBlockFromEntry(entry, live, theme, context);
					return entry.completed ? new MemoizedComponent(block) : block;
				})
			: toolBlocksFromSummaries(child?.toolCalls, activeProgress).map((block) =>
					block.isWorking() ? block : new MemoizedComponent(block),
				);

	return new ToolBlock({
		status,
		title: "Agent",
		args,
		details: buildExpandedDetails({
			statusLine,
			running: live,
			promptText: rawTask,
			buildToolBlocks: () => toolBlocks,
			resultText: output || undefined,
			failureText: child?.status === "error" ? child.error : undefined,
			theme,
		}),
		outputPad,
	});
}

export function renderSubagentToolCall(args: SubagentParamsLike, theme: Theme, context: RenderContext): Component {
	ensureGlobalTheme();
	renderRequests.set(context.state, args);
	const burst = getBurstDisplay(context.toolCallId);
	if (burst && !burst.owner) return new ToolBlockGroup([]);
	if (args.action) {
		const target = args.agent || args.id || (args.all ? "all" : "");
		return new Text(
			`${theme.fg("toolTitle", theme.bold("Agent"))}${theme.fg("text", `(${firstDisplayLine(args.action)}${target ? ` · ${firstDisplayLine(target)}` : ""})`)}`,
			0,
			0,
		);
	}
	const { items: tasks, total } = expandParallelTasksBounded(args, burst?.taskCount);
	if (total > 1 || (args.tasks?.length ?? 0) > 0 || burst) {
		const blocks = tasks.map(
			(task) =>
				new ToolBlock({
					status: "running",
					title: "Agent",
					args: formatAgentBlockArgs(task.agent, task.task),
					outputPad: context.outputPad,
				}),
		);
		if (total > tasks.length) {
			blocks.push(
				new ToolBlock({
					status: "running",
					title: "Agent",
					args: `+${total - tasks.length} more queued (${total} total)`,
					outputPad: context.outputPad,
				}),
			);
		}
		return new ToolBlockGroup(blocks);
	}
	return new ToolBlock({
		status: "running",
		title: "Agent",
		args: formatAgentBlockArgs(args.agent, args.task),
		outputPad: context.outputPad,
	});
}

/**
 * The card of a launch that a message moved to the background under the key `key`: preparing while it prepares, then
 * the card of its own result, whose subagents it shows as they run. A reopened transcript, whose launch this process
 * does not keep, says where its outcome is.
 */
function renderMovedLaunch(
	key: string,
	options: { expanded: boolean; isPartial: boolean },
	theme: Theme,
	context: RenderContext,
): Component {
	const request = renderRequests.get(context.state) ?? (context.args as SubagentParamsLike | undefined);
	const labels = expandParallelTasksBounded(request).items;
	let ended: Component | undefined;
	let stopRedraw: (() => void) | undefined;
	return {
		invalidate() {
			ended?.invalidate();
		},
		render(width) {
			const launch = movedLaunchState(key);
			if (launch?.kind === "ended") {
				stopRedraw?.();
				// Its own result, never a burst that another call with the same call id shows.
				ended ??= renderResultBody(launch.result, undefined, options, theme, context);
				return ended.render(width);
			}
			// Once the launch ends, the card draws again with its result.
			if (launch?.kind === "preparing") stopRedraw ??= onMovedLaunchEnd(key, () => context.invalidate());
			const line =
				launch === undefined
					? "Went on in the background · a later message gives its outcome"
					: "Preparing · continues in the background";
			const blocks = (
				labels.length > 0 ? labels : [{ agent: request?.agent ?? "agent", task: request?.task ?? "" }]
			).map(
				(label) =>
					new ToolBlock({
						status: launch === undefined ? "info" : "running",
						title: "Agent",
						args: formatAgentBlockArgs(label.agent, label.task),
						details: new OneLine(theme.fg("muted", line)),
						outputPad: context.outputPad,
					}),
			);
			return (blocks.length === 1 ? blocks[0]! : new ToolBlockGroup(blocks)).render(width);
		},
	};
}

export function renderSubagentToolResult(
	result: AgentToolResult<Details>,
	options: { expanded: boolean; isPartial: boolean },
	theme: Theme,
	context: RenderContext,
): Component {
	ensureGlobalTheme();
	if (!options.expanded) {
		clearSubagentChildTranscriptCache(context.state);
		expandedSectionCaches.delete(context.state);
	}
	if (result.details?.movedLaunch !== undefined)
		return renderMovedLaunch(result.details.movedLaunch, options, theme, context);
	const burst = getBurstDisplay(context.toolCallId);
	if (burst && !burst.owner) return new ToolBlockGroup([]);
	return renderResultBody(burst?.result ?? result, burst, options, theme, context);
}

/** The card of `result`, as the call shows it; `burst` is the launch burst that the call owns, if any. */
function renderResultBody(
	result: AgentToolResult<Details>,
	burst: BurstDisplaySnapshot | undefined,
	options: { expanded: boolean; isPartial: boolean },
	theme: Theme,
	context: RenderContext,
): Component {
	const request = renderRequests.get(context.state) ?? (context.args as SubagentParamsLike | undefined);
	if (result.details?.taskError) {
		if (request?.action || result.details?.mode === "management") {
			return new Text(theme.fg("error", `✗ ${displayText(result.details.taskError)}`), 0, 0);
		}
		const reason = firstDisplayLine(result.details.taskError);
		return new ToolBlock({
			status: "failure",
			title: "Agent",
			args: formatAgentBlockArgs(request?.agent, request?.task),
			details: new OneLine(theme.fg("error", ["Failed", reason].filter(Boolean).join(" · "))),
			outputPad: context.outputPad,
		});
	}
	const runControl = result.details?.runControl;
	if (runControl) {
		const outcome = managementText(result.content.find((part) => part.type === "text")?.text ?? "");
		const message = managementText(runControl.message ?? "");
		const failed = context.isError === true || (result as { isError?: boolean }).isError === true;
		const output = new Container();
		const structured = !failed && runControl.children.length > 0;
		const lines = (structured ? runControl.children : []).map((child) => {
			// Running again or still finishing its worktree, it runs; paused or quit until it is resumed, it is stopped.
			const mark =
				child.state === "running" || child.state === "finishing" ? TASK_MARKS.running : TASK_MARKS.stopped;
			const words =
				child.state === "running"
					? theme.fg("success", `Resumed · ${displayText(child.agent)}`)
					: theme.fg(
							"muted",
							`${child.state === "finishing" ? "Finishing worktree cleanup" : child.state === "paused" ? "Paused" : "Quit (resumable)"} · ${displayText(child.agent)}`,
						);
			const state = `${theme.fg(mark.color, mark.glyph)} ${words}`;
			const identity = theme.fg(
				"dim",
				`\n   ${displayText(child.childId)}${child.intercomTarget ? ` · ${displayText(child.intercomTarget)}` : ""}${options.expanded && child.taskId ? ` · ${displayText(child.taskId)}` : ""}`,
			);
			return `${state}${identity}${child.state === "running" ? theme.fg("dim", "\n   continues in its original launch card") : ""}`;
		});
		if (lines.length > 0) output.addChild(new Text(lines.join("\n"), 0, 0));
		const status = `${failed ? "✗ " : ""}${outcome}`;
		const style = (line: string) => theme.fg(failed ? "error" : "dim", line);
		if (options.expanded) {
			if (status) output.addChild(new Text(style(status), 0, 0));
			if (message) output.addChild(new Text(`${theme.bold("Message")}\n${theme.fg("muted", message)}`, 0, 0));
		} else {
			if (!structured && status) {
				if (message) output.addChild(new OneLine(style(status.split("\n", 1)[0] ?? "")));
				else output.addChild(managementPreview(status, style));
			}
			const hidesOutcome = structured && Boolean(outcome || runControl.children.some((child) => child.taskId));
			if (message) {
				const hidesStatus = (width: number) =>
					hidesOutcome || (!structured && (status.includes("\n") || visibleWidth(status) > width));
				output.addChild(managementPreview(`Message · ${message}`, (line) => theme.fg("muted", line), hidesStatus));
			} else if (hidesOutcome) {
				const hint = atomicHost.toolBlockExpandHint?.();
				if (hint) output.addChild(new Text(hint, 0, 0));
			}
		}
		return output;
	}
	if (result.details?.taskRecords && !result.details.taskResponse) {
		const records = result.details.taskRecords;
		const lines = (titleRows: (title: string) => string[]) =>
			records.flatMap((task) => {
				const state =
					task.execution.kind === "settled" ? subagentTaskResultLabel(task.execution.result) : task.execution.kind;
				return [
					theme.bold(`${displayText(task.agentName ?? "bash")} · ${state}`),
					...(task.kind === "agent"
						? [
								theme.fg(
									"dim",
									displayText(
										formatModelThinking(task.model, task.thinking) || "model / thinking unavailable",
									),
								),
							]
						: []),
					...titleRows(displayText(task.title)).map((row) => theme.fg("muted", row)),
					...(options.expanded ? [theme.fg("dim", task.ref.taskId)] : []),
					...(task.execution.kind === "settled" && task.execution.result.kind === "failed"
						? [theme.fg("error", displayText(task.execution.result.message))]
						: []),
				];
			});
		if (options.expanded) return new Text(lines((title) => [title]).join("\n"), 0, 0);
		const hint = records.length > 0 ? atomicHost.toolBlockExpandHint?.() : undefined;
		return {
			invalidate() {},
			render: (width) =>
				new Text(
					[
						...lines((title) => previewRows(title, width, COLLAPSED_TASK_TITLE_ROWS)),
						...(hint ? [hint] : []),
					].join("\n"),
					0,
					0,
				).render(width),
		};
	}
	const response = result.details?.taskResponse;
	if (response) {
		if (request?.action === "wait" && response.kind !== "parallel" && response.kind === "admitted") {
			const observation = response.observation;
			const state =
				observation.kind === "yielded"
					? "Still running in background"
					: observation.result.kind === "completed"
						? "Completed"
						: observation.result.kind === "failed"
							? `Failed · ${firstDisplayLine(observation.result.message)}`
							: subagentTaskResultLabel(observation.result);
			const color =
				observation.kind === "yielded"
					? "accent"
					: observation.result.kind === "failed"
						? "error"
						: observation.result.kind === "completed"
							? "success"
							: "warning";
			const text = result.content.find((part) => part.type === "text")?.text ?? "";
			// The first paragraph is the model-facing JSON receipt; later paragraphs carry human-readable output.
			const bodyStart = text.indexOf("\n\n");
			const failure =
				observation.kind === "settled" && observation.result.kind === "failed"
					? managementText(observation.result.message)
					: "";
			const detail = [
				failure.includes("\n") ? failure : "",
				bodyStart === -1 ? "" : managementText(text.slice(bodyStart + 2)),
			]
				.filter(Boolean)
				.join("\n\n");
			const summary = new Text(theme.fg(color, state), 0, 0);
			if (!detail) return summary;
			const output = new Container();
			output.addChild(summary);
			const style = (line: string) => theme.fg("muted", line);
			output.addChild(options.expanded ? new Text(style(detail), 0, 0) : managementPreview(detail, style));
			return output;
		}
		const outcomes = response.kind === "parallel" ? response.slots.map((slot) => slot.outcome) : [response];
		const shownCount = Math.min(outcomes.length, MAX_RENDERED_PARALLEL_TASKS);
		const labels = request && !burst ? expandParallelTasksBounded(request, undefined, shownCount).items : [];
		const blocks: Array<ToolBlock | DynamicToolBlock> = outcomes.slice(0, shownCount).map((outcome, index) =>
			buildOutcomeToolBlock({
				slot: index,
				outcome,
				identity: labels[index],
				result,
				expanded: options.expanded,
				theme,
				context,
			}),
		);
		if (outcomes.length > shownCount) {
			blocks.push(
				new ToolBlock({
					status: "running",
					title: "Agent",
					args: `+${outcomes.length - shownCount} more tasks (${outcomes.length} total; inspect with /tasks)`,
					outputPad: context.outputPad,
				}),
			);
		}
		return blocks.length === 1 ? blocks[0]! : new DynamicToolBlockGroup(blocks);
	}
	const text = result.content.find((part) => part.type === "text");
	if (request?.action === "wait" && result.details?.mode === "management" && text) {
		const outcome = managementText(text.text);
		return options.expanded ? new Text(outcome, 0, 0) : managementPreview(outcome, (line) => line);
	}
	if (text?.type === "text" && text.text.startsWith("Executable agents:")) {
		const count = text.text.split("\n").filter((line) => line.startsWith("- ") && line !== "- (none)").length;
		return new Text(
			options.expanded
				? text.text
				: `${theme.bold(`${count} available agents`)}\n${theme.fg(
						"dim",
						[slashCommandHint("/agents to browse"), keyHintIfBound("app.tools.expand", "Expand")]
							.filter(Boolean)
							.map((hint, index) => (index ? `(${hint})` : hint))
							.join(" · "),
					)}`,
			0,
			0,
		);
	}
	const d = result.details;
	if (!request?.action && (d?.mode === "single" || d?.mode === "parallel") && !d.statusGroups) {
		const expandedLabels = request && !burst ? expandParallelTasksBounded(request) : { items: [], total: 0 };
		const labels = expandedLabels.items;
		const totalCount = Math.max(
			d.results.length,
			d.progress?.length ? Math.max(...d.progress.map((p) => p.index + 1)) : 0,
			d.mode === "parallel" ? (d.totalSteps ?? expandedLabels.total) : 0,
		);
		const count = Math.min(totalCount, MAX_RENDERED_PARALLEL_TASKS);
		// A call that failed before any child started has only its error to show, not a card per requested task.
		const failedBeforeStart =
			(context.isError || (result as { isError?: boolean }).isError) &&
			d.results.length === 0 &&
			!d.progress?.length;
		if (count > 0 && !failedBeforeStart) {
			const children = new Map(d.results.map((child, i) => [d.resultIndices?.[i] ?? i, child]));
			const progressBySlot = new Map(d.progress?.map((p) => [p.index, p]));
			const blocks: Array<ToolBlock | DynamicToolBlock> = Array.from({ length: count }, (_, index) => {
				const child = children.get(index);
				const progress = progressBySlot.get(index);
				if (d.rejectedWorktrees?.[index] && child?.taskResponse?.kind === "unstarted") {
					return buildOutcomeToolBlock({
						slot: index,
						outcome: child.taskResponse,
						identity: child,
						result,
						expanded: options.expanded,
						theme,
						context,
					});
				}
				if (child?.detached && d.runId) {
					const record = subagentChildIndexEntry(`${d.runId}:${child.progress?.index ?? index}`);
					if (record?.taskId)
						return buildOutcomeToolBlock({
							slot: index,
							outcome: { kind: "sdk-handoff", childId: record.childId, taskId: record.taskId },
							identity: child,
							result,
							expanded: options.expanded,
							theme,
							context,
						});
				}
				return buildForegroundChildToolBlock({
					child,
					progress,
					identity: labels[index],
					taskRecord: d.taskRecords?.[index],
					childId: d.runId ? `${d.runId}:${child?.progress?.index ?? index}` : undefined,
					expanded: options.expanded,
					now: context.state.subagentResultSnapshotNow,
					theme,
					outputPad: context.outputPad,
					context,
				});
			});
			if (totalCount > count) {
				blocks.push(
					new ToolBlock({
						status: "running",
						title: "Agent",
						args: `+${totalCount - count} more tasks (${totalCount} total; inspect with /tasks)`,
						outputPad: context.outputPad,
					}),
				);
			}
			return blocks.length === 1 ? blocks[0]! : new DynamicToolBlockGroup(blocks);
		}
		if (context.isError || (result as { isError?: boolean }).isError) {
			const reason = firstDisplayLine(text?.type === "text" ? text.text : "failed");
			return new ToolBlock({
				status: "failure",
				title: "Agent",
				args: formatAgentBlockArgs(request?.agent, request?.task),
				details: new OneLine(theme.fg("error", ["Failed", reason].filter(Boolean).join(" · "))),
				outputPad: context.outputPad,
			});
		}
	}
	if (
		context.isError &&
		text?.type === "text" &&
		!result.details?.results?.length &&
		!result.details?.progress?.length
	)
		return new Text(theme.fg("error", `✗ ${displayText(text.text)}`), 0, 0);
	return renderLiveSubagentResult(result, options, theme, context);
}
