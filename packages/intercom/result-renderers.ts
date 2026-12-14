import {
	collapseToolBlockLines,
	type MessageRenderer,
	type Theme,
	TOOL_BLOCK_LIMITS,
	ToolBlock,
	ToolBlockMarkdown,
	ToolBlockRecords,
	type ToolDefinition,
} from "@bastani/atomic";
import * as atomicHost from "@bastani/atomic";
import { type Component, Text, truncateToWidth } from "@bastani/atomic-tui";
import type { PatternRecipientOutcome } from "./send-pattern-targets.js";
import { terminalSafeLabel, terminalSafeText } from "./ui/terminal-text.js";

type ToolCallRenderer = NonNullable<ToolDefinition["renderCall"]>;
type ToolResultRenderer = NonNullable<ToolDefinition["renderResult"]>;
type ToolRenderResultArgs = Parameters<ToolResultRenderer>;
type ToolRenderResult = ReturnType<ToolResultRenderer>;
type RenderedResult = ToolRenderResultArgs[0];
type RenderContext = ToolRenderResultArgs[3];
type TextContentBlock = Extract<RenderedResult["content"][number], { type: "text" }>;

interface IntercomCallArgs {
	readonly action?: unknown;
	readonly to?: unknown;
	readonly group?: unknown;
	readonly askId?: unknown;
	readonly replyTo?: unknown;
	readonly message?: unknown;
	readonly delivery?: unknown;
	readonly attachments?: unknown;
}

interface SupervisorCallArgs {
	readonly reason?: unknown;
	readonly message?: unknown;
	readonly interview?: unknown;
}

type IntercomResultDetails = {
	delivered?: boolean | number;
	queued?: boolean;
	error?: boolean;
	pending?: boolean;
	replied?: boolean;
	yielded?: boolean;
	cancelled?: boolean;
	messageId?: string;
	askId?: string;
	reason?: string;
	/** `unknown` when the message may still arrive: its recipient did not confirm it. */
	outcome?: string;
	target?: string;
	group?: string;
	groups?: readonly string[];
	peekGroup?: string;
	recipients?: readonly PatternRecipientOutcome[];
};

type ContactSupervisorResultDetails = IntercomResultDetails & {
	structuredReplyParseError?: string;
};

const STARTED_AT_STATE_KEY = "intercomStartedAtMs";

function isTextContentBlock(block: RenderedResult["content"][number]): block is TextContentBlock {
	return block.type === "text";
}

function firstRawTextContent(result: RenderedResult): string {
	return result.content.find(isTextContentBlock)?.text ?? "";
}

function formatElapsed(durationMs: number | undefined): string | undefined {
	if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 1000) return undefined;
	const totalSeconds = Math.floor(durationMs / 1000);
	if (totalSeconds < 60) return `${totalSeconds}s`;
	if (totalSeconds < 3600) {
		const minutes = Math.floor(totalSeconds / 60);
		const seconds = totalSeconds % 60;
		return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
	}
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

function resolveRunningElapsedMs(context: Partial<RenderContext> | undefined): number | undefined {
	if (typeof context?.durationMs === "number" && Number.isFinite(context.durationMs)) {
		return context.durationMs;
	}
	const state =
		context?.state && typeof context.state === "object"
			? (context.state as Record<string, unknown>)
			: undefined;
	if (!state) return undefined;
	const existing = state[STARTED_AT_STATE_KEY];
	if (typeof existing === "number" && Number.isFinite(existing)) {
		return Math.max(0, Date.now() - existing);
	}
	if (context?.executionStarted || context?.isPartial) {
		state[STARTED_AT_STATE_KEY] = Date.now();
		return 0;
	}
	return undefined;
}

function attachmentCountMeta(attachments: unknown): string | undefined {
	if (!Array.isArray(attachments) || attachments.length === 0) return undefined;
	return `${attachments.length} attachment${attachments.length === 1 ? "" : "s"}`;
}

function formatIntercomArgs(args: IntercomCallArgs | undefined, fallbackTarget?: string): string {
	const action = typeof args?.action === "string" && args.action.trim() ? terminalSafeLabel(args.action.trim()) : "";
	const to =
		typeof args?.to === "string" && args.to.trim()
			? terminalSafeLabel(args.to.trim())
			: fallbackTarget
				? terminalSafeLabel(fallbackTarget)
				: undefined;
	const group = typeof args?.group === "string" && args.group.trim() ? terminalSafeLabel(args.group.trim()) : undefined;
	const askId = typeof args?.askId === "string" && args.askId.trim() ? terminalSafeLabel(args.askId.trim()) : undefined;
	if (action === "send" || action === "ask" || action === "reply") {
		return to ? `${action} → ${to}` : action;
	}
	if (action === "join" || action === "leave") {
		return group ? `${action} → ${group}` : action;
	}
	if (action === "cancel") {
		return askId ? `cancel · ${askId}` : "cancel";
	}
	return action;
}

function formatSupervisorArgs(args: SupervisorCallArgs | undefined): string {
	const reason = typeof args?.reason === "string" ? args.reason.trim() : "";
	if (reason === "need_decision") return "need decision";
	if (reason === "progress_update") return "progress update";
	if (reason === "interview_request") return "interview";
	return reason ? terminalSafeLabel(reason.replaceAll("_", " ")) : "contact";
}

function createCollapsibleMarkdownComponent(
	heading: string | undefined,
	bodyText: string,
	expanded: boolean,
	hasMoreDetails = false,
): Component {
	const markdown = new ToolBlockMarkdown(terminalSafeText(bodyText));
	return {
		invalidate(): void {
			markdown.invalidate();
		},
		render(width: number): string[] {
			const rendered = markdown.render(width);
			const truncated = !expanded && rendered.length > TOOL_BLOCK_LIMITS.inbound + 1;
			const bodyLines = truncated ? collapseToolBlockLines(rendered, TOOL_BLOCK_LIMITS.inbound, false, false, width) : rendered;
			const hint = !expanded && !truncated && hasMoreDetails ? atomicHost.toolBlockExpandHint?.() : undefined;
			const lines = heading ? [heading, ...bodyLines] : bodyLines;
			return hint ? [...lines, hint] : lines;
		},
	};
}

function previewRecord(text: string, hasDetails: boolean): Component {
	return {
		invalidate() {},
		render(width) {
			return [
				atomicHost.toolBlockPreviewLine?.(text, width, hasDetails) ??
					truncateToWidth(text.split("\n", 1)[0] ?? "", width, "…"),
			];
		},
	};
}

function extractRefusalReason(rawText: string, details: IntercomResultDetails | undefined): string {
	const prefixMatch = rawText.match(/^(?:Message|Reply) to "[^"]*"(?: was not delivered:|: outcome unknown, it may still arrive\.)\s*([\s\S]+)$/);
	if (prefixMatch?.[1]) {
		return terminalSafeLabel(prefixMatch[1].trim());
	}
	if (typeof details?.reason === "string" && details.reason.trim()) {
		return terminalSafeLabel(details.reason.trim());
	}
	return terminalSafeLabel(rawText.trim() || "not delivered");
}

function formatPatternRecipientsSummary(recipients: readonly PatternRecipientOutcome[]): string {
	const queued = recipients.filter((recipient) => recipient.outcome === "queued").length;
	const delivered = recipients.filter((recipient) => recipient.outcome === "delivered").length;
	const refused = recipients.filter((recipient) => recipient.outcome === "refused").length;
	const unknown = recipients.filter((recipient) => recipient.outcome === "unknown").length;
	const parts: string[] = [];
	if (queued > 0) parts.push(`${parts.length === 0 ? "Queued" : "queued"} for ${queued}`);
	if (delivered > 0) parts.push(`${parts.length === 0 ? "Delivered" : "delivered"} to ${delivered}`);
	if (refused > 0) parts.push(`${parts.length === 0 ? "Refused" : "refused"} by ${refused}`);
	if (unknown > 0) parts.push(`${parts.length === 0 ? "Unknown" : "unknown"} for ${unknown}`);
	return parts.join(" · ") || "Delivered";
}

function formatListRecord(
	rawText: string,
	details: IntercomResultDetails | undefined,
	theme: Theme,
	expanded: boolean,
): Component | undefined {
	const lines = rawText.split("\n");
	const sessionEntries: { name: string; status: string; isSelf: boolean }[] = [];
	for (const line of lines) {
		const match = line.match(/^- `([^`]+)`(?:\s+\[([^\]]+)\])?/);
		if (!match) continue;
		const named = /\sname:\s+(\S+)$/.exec(line.slice(match[0].length));
		const id = match[1] ?? "";
		const tags = (match[2] ?? "")
			.split(",")
			.map((tag) => tag.trim())
			.filter(Boolean);
		const name = terminalSafeLabel(named?.[1] ?? id.slice(0, 8));
		const isSelf = tags.includes("self");
		const status = tags.some((tag) => tag === "idle")
			? "idle"
			: tags.some((tag) => tag.startsWith("closed"))
				? "closed"
				: "busy";
		sessionEntries.push({ name, status, isSelf });
	}
	if (sessionEntries.length === 0) return undefined;
	const groupName = details?.peekGroup ?? details?.group ?? details?.groups?.at(-1);
	const count = sessionEntries.length;
	const summary = `${theme.bold(String(count))} session${count === 1 ? "" : "s"}${
		groupName ? ` in ${terminalSafeLabel(groupName)}` : ""
	}`;
	const peers = sessionEntries.filter((entry) => !entry.isSelf);
	const rows = (peers.length > 0 ? peers : sessionEntries).map(
		(entry) => `${entry.name} ${theme.fg("dim", `· ${entry.status}`)}`,
	);
	if (!expanded) return previewRecord(summary, rows.length > 0);
	return {
		invalidate() {},
		render: () => [summary, ...rows],
	};
}

class RunningToolBlockComponent implements Component {
	readonly toolBlockKind = "block" as const;
	private readonly title: string;
	private readonly callArgs: string;
	private readonly extraMeta: readonly string[];
	private readonly waitingLabel?: string;
	private readonly context?: Partial<RenderContext>;

	constructor(options: {
		title: string;
		callArgs: string;
		extraMeta: readonly string[];
		waitingLabel?: string;
		context?: Partial<RenderContext>;
	}) {
		this.title = options.title;
		this.callArgs = options.callArgs;
		this.extraMeta = options.extraMeta;
		this.waitingLabel = options.waitingLabel;
		this.context = options.context;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const elapsed = formatElapsed(resolveRunningElapsedMs(this.context));
		const meta = [...(elapsed ? [elapsed] : []), ...this.extraMeta];
		const details =
			this.waitingLabel && (this.context?.executionStarted ?? true)
				? new ToolBlockRecords([`${this.waitingLabel}${elapsed ? ` · ${elapsed}` : ""}`])
				: undefined;
		return new ToolBlock({
			status: "running",
			title: this.title,
			args: this.callArgs || undefined,
			meta,
			details,
			outputPad: this.context?.outputPad ?? 1,
		}).render(width);
	}
}

export const renderIntercomCall: ToolCallRenderer = (args, _theme, context) => {
	const input = (args && typeof args === "object" ? args : {}) as IntercomCallArgs;
	const action = typeof input.action === "string" ? input.action.trim() : "";
	if (action === "supervisor") return renderContactSupervisorCall(args, _theme, context);
	const callArgs = formatIntercomArgs(input);
	const attachmentMeta = attachmentCountMeta(input.attachments);
	const extraMeta = attachmentMeta ? [attachmentMeta] : [];
	return new RunningToolBlockComponent({
		title: "Intercom",
		callArgs,
		extraMeta,
		waitingLabel: action === "ask" ? "Waiting for reply" : undefined,
		context,
	});
};

export const renderContactSupervisorCall: ToolCallRenderer = (args, _theme, context) => {
	const input = (args && typeof args === "object" ? args : {}) as SupervisorCallArgs;
	const reason = typeof input.reason === "string" ? input.reason.trim() : "";
	const callArgs = formatSupervisorArgs(input);
	const waiting = reason !== "progress_update";
	return new RunningToolBlockComponent({
		title: "Supervisor",
		callArgs,
		extraMeta: [],
		waitingLabel: waiting ? "Waiting for supervisor" : undefined,
		context,
	});
};

export const renderIntercomResult: ToolResultRenderer = (result, options, theme, context) => {
	const args = (context?.args && typeof context.args === "object" ? context.args : {}) as IntercomCallArgs;
	if (args.action === "supervisor") return renderContactSupervisorResult(result, options, theme, context);
	const { isPartial, expanded: optExpanded } = options;
	const details = result.details as IntercomResultDetails | undefined;
	const rawText = firstRawTextContent(result);

	if (isPartial) {
		const attachmentMeta = attachmentCountMeta(args.attachments);
		return new RunningToolBlockComponent({
			title: "Intercom",
			callArgs: formatIntercomArgs(args, inferredIntercomTarget(rawText, details)),
			extraMeta: attachmentMeta ? [attachmentMeta] : [],
			waitingLabel: "Waiting for reply",
			context: { ...context, isPartial: true, executionStarted: true },
		});
	}

	return intercomResultBlock(
		{
			args,
			details,
			rawText,
			isError: Boolean(context?.isError),
			expanded: Boolean(context?.expanded ?? optExpanded),
			outputPad: context?.outputPad,
			durationMs: context?.durationMs,
		},
		theme,
	);
};

/** The target a result names when its call's arguments do not. */
function inferredIntercomTarget(rawText: string, details: IntercomResultDetails | undefined): string | undefined {
	return (
		details?.target ??
		rawText.match(/^(?:Message|Reply) (?:sent to|queued for) ([^\n(]+)$/)?.[1]?.trim() ??
		rawText.match(/^(?:Message|Reply) to "([^"]+)"/)?.[1]?.trim()
	);
}

type BlockStatus = ConstructorParameters<typeof ToolBlock>[0]["status"];
type OutcomeColor = Parameters<Theme["fg"]>[0];

/** How a send, ask or reply ended. */
type IntercomOutcome = "delivered" | "queued" | "background" | "unknown" | "refused" | "cancelled" | "failed";

/**
 * Each outcome as every Intercom block shows it: its status word, the word's colour, and the block's mark. An outcome
 * that is not a success also names itself after the call in the header.
 */
const OUTCOME_STYLES: Readonly<
	Record<IntercomOutcome, { readonly word: string; readonly color: OutcomeColor; readonly status: BlockStatus; readonly tagged?: true }>
> = {
	delivered: { word: "Delivered", color: "success", status: "success" },
	queued: { word: "Queued", color: "success", status: "success" },
	background: { word: "In background", color: "muted", status: "waiting" },
	unknown: { word: "Outcome unknown", color: "warning", status: "warning", tagged: true },
	refused: { word: "Refused", color: "error", status: "failure", tagged: true },
	cancelled: { word: "Cancelled", color: "muted", status: "stopped", tagged: true },
	failed: { word: "Failed", color: "error", status: "failure", tagged: true },
};

/**
 * What a queued result adds to its status word: why it waits, after the target the header already names. The call's own
 * target is taken off first, so a name such as `build: it is ready` is never read as a reason; without it, no reason.
 */
function queuedDetail(rawText: string, targets: readonly (string | undefined)[]): string | undefined {
	const text = rawText.trim();
	if (/^Reply delivered \(held for [\s\S]+ until it is back\)$/.test(text)) return "held until it is back";
	if (!/^(?:Message|Reply|Ask) queued for /.test(text)) return terminalSafeText(text) || undefined;
	for (const subject of ["Message", "Reply", "Ask"]) {
		for (const target of targets) {
			if (!target) continue;
			const rest = text.startsWith(`${subject} queued for ${target}`)
				? text.slice(`${subject} queued for ${target}`.length)
				: undefined;
			if (rest === "") return undefined;
			if (rest?.startsWith(": ")) return terminalSafeText(rest.slice(2).trim()) || undefined;
		}
	}
	return undefined;
}

/** How a send, ask or reply result ended, and what its status word needs beside it; undefined for other results. */
function intercomOutcome(
	rawText: string,
	details: IntercomResultDetails | undefined,
	isError: boolean,
	targets: readonly (string | undefined)[],
): { readonly kind: IntercomOutcome; readonly detail?: string } | undefined {
	const text = terminalSafeText(rawText.trim());
	if (details?.queued === true) return { kind: "queued", detail: queuedDetail(rawText, targets) };
	if (details?.outcome === "unknown") return { kind: "unknown", detail: extractRefusalReason(rawText, details) };
	// A message for this session moved the call to the background: a message reports its outcome later.
	if (details?.pending === true && details.delivered === false)
		return { kind: "background", detail: "a message reports its outcome" };
	if (/^(?:(?:Message|Reply) cancelled by user|Cancelled)$/i.test(text)) return { kind: "cancelled" };
	if (isError || details?.error === true || details?.delivered === false) {
		const refused =
			details?.delivered === false ||
			typeof details?.reason === "string" ||
			/^(?:(?:Message|Reply) to "|Cannot message|ask needs one exact target)/i.test(text) ||
			/^"[^"\n]+" matches \d+ sessions\b/i.test(text);
		return refused
			? { kind: "refused", detail: extractRefusalReason(rawText, details) }
			: { kind: "failed", detail: text.replace(/^Failed:\s*/i, "") || undefined };
	}
	if (details?.delivered === true && (/^(?:Message|Reply) sent to /i.test(text) || text === "" || text === "sent"))
		return { kind: "delivered" };
	return undefined;
}

/** `text` up to the end of its first sentence, without its full stop: what a collapsed line has room for. */
function firstSentence(text: string): string {
	const end = text.search(/[.!?](?:\s|$)/);
	return (end < 0 ? text : text.slice(0, end + (text[end] === "." ? 0 : 1))).trim();
}

/** An Intercom result as its block shows it: from the tool, or from a message reporting a call that went on later. */
interface IntercomBlockInput {
	readonly args: IntercomCallArgs;
	readonly details: IntercomResultDetails | undefined;
	readonly rawText: string;
	readonly isError: boolean;
	readonly expanded: boolean;
	readonly outputPad: number | undefined;
	readonly durationMs?: number;
	/** Facts the header shows after the outcome, such as that the call went on in the background. */
	readonly meta?: readonly string[];
}

function intercomResultBlock(input: IntercomBlockInput, theme: Theme): Component {
	const { args, details, rawText, expanded } = input;
	const action = typeof args.action === "string" ? args.action.trim() : "";
	const attachmentMeta = attachmentCountMeta(args.attachments);
	const inferredTarget = inferredIntercomTarget(rawText, details);
	const callArgs = formatIntercomArgs(args, inferredTarget);
	const hasRecipients = Array.isArray(details?.recipients) && details.recipients.length > 0;
	const callTarget = typeof args.to === "string" ? args.to : undefined;
	const outcome = intercomOutcome(rawText, details, input.isError, [callTarget, callTarget?.trim(), details?.target]);
	const style = outcome === undefined ? undefined : OUTCOME_STYLES[outcome.kind];

	const meta: string[] = [];
	if (style?.tagged) meta.push(theme.fg(style.color, style.word.toLowerCase()));
	const elapsed = formatElapsed(input.durationMs);
	if (elapsed) meta.push(elapsed);
	if (hasRecipients) {
		meta.push(`${details?.recipients?.length} recipient${details?.recipients?.length === 1 ? "" : "s"}`);
	}
	if (attachmentMeta) meta.push(attachmentMeta);
	meta.push(...(input.meta ?? []));

	const records: (string | Component)[] = [];
	const message = typeof args.message === "string" ? terminalSafeText(args.message) : "";
	const messagePreview = message.trim().replaceAll("\t", " ");
	const delivery = typeof args.delivery === "string" ? terminalSafeLabel(args.delivery).trim() : "";
	const messageId = typeof details?.messageId === "string" ? terminalSafeLabel(details.messageId).trim() : "";
	const askId = action === "ask" && typeof details?.askId === "string" ? terminalSafeLabel(details.askId).trim() : "";
	const visibleSessionCount = action === "status" ? /^Active visible sessions: (\d+)$/m.exec(rawText)?.[1] : undefined;
	const hasDetails = Boolean(delivery || messageId || askId);
	const previewOutcome = (outcomeText: string, hasMore = false): Component => {
		const text = messagePreview ? `${outcomeText} · ${messagePreview}` : outcomeText;
		const styled = text.split("\n").map((line) => theme.fg("toolOutput", line)).join("\n");
		return previewRecord(styled, hasMore || hasDetails);
	};
	/** The status word in its colour, then what it needs beside it: a collapsed line also previews the message. */
	const statusRecord = (word: string, color: OutcomeColor, detail: string | undefined): string | Component => {
		const shownDetail = detail === undefined ? undefined : expanded ? detail : firstSentence(detail);
		const rest = [shownDetail, expanded ? undefined : messagePreview].filter((part): part is string => Boolean(part));
		const [firstRest = "", ...moreRest] = rest.map((part) => ` · ${part}`).join("").split("\n");
		const line = [
			`${theme.fg(color, word)}${firstRest ? theme.fg("toolOutput", firstRest) : ""}`,
			...moreRest.map((more) => theme.fg("toolOutput", more)),
		].join("\n");
		if (expanded) return line;
		return previewRecord(line, (detail !== undefined && shownDetail !== detail) || hasDetails);
	};

	if (outcome !== undefined && style !== undefined) {
		records.push(statusRecord(style.word, style.color, outcome.detail));
	} else if (hasRecipients && details?.recipients) {
		const summary = formatPatternRecipientsSummary(details.recipients);
		if (expanded) {
			const recipientRows = details.recipients.map(
				(recipient) =>
					`${terminalSafeLabel(recipient.label)} · ${recipient.outcome}${
						recipient.reason ? ` · ${terminalSafeLabel(recipient.reason)}` : ""
					}`,
			);
			records.push(new Text([summary, ...recipientRows].map((line) => theme.fg("toolOutput", line)).join("\n"), 0, 0));
		} else {
			records.push(previewOutcome(summary, true));
		}
	} else if (details?.pending === true) {
		records.push(statusRecord("Asked", "success", "reply will arrive as a message"));
	} else if (details?.replied === true || /^\*\*Reply from ([^\n*]+):\*\*\n/i.test(rawText)) {
		const replyMatch = rawText.match(/^\*\*Reply from ([^\n*]+):\*\*\n([\s\S]*)$/i);
		const peer = terminalSafeLabel(replyMatch?.[1]?.trim() || inferredTarget || "peer");
		const replyBody = replyMatch?.[2] ?? rawText;
		const summary = `Reply from ${peer}`;
		if (expanded || (!messagePreview && !hasDetails)) {
			records.push(createCollapsibleMarkdownComponent(theme.fg("toolOutput", summary), replyBody, expanded));
		} else {
			records.push(previewOutcome(summary, Boolean(replyBody.trim())));
		}
	} else if (action === "list" || (Array.isArray(details?.groups) && rawText.includes("**Current session**"))) {
		const listComponent = formatListRecord(rawText, details, theme, expanded);
		if (listComponent) {
			records.push(listComponent);
		} else if (rawText.trim()) {
			records.push(createCollapsibleMarkdownComponent(undefined, rawText, expanded));
		}
	} else if (visibleSessionCount !== undefined) {
		const sessions = Number(visibleSessionCount);
		const pending = Number(/^Your asks awaiting a reply: (\d+)$/m.exec(rawText)?.[1] ?? 0);
		const summary = `Connected · ${sessions} visible session${sessions === 1 ? "" : "s"} · ${pending} pending ask${pending === 1 ? "" : "s"}`;
		records.push(expanded ? createCollapsibleMarkdownComponent(undefined, rawText, true) : previewRecord(summary, true));
	} else if (action === "pending" && /^- /m.test(rawText)) {
		const count = Array.from(rawText.matchAll(/^- /gm)).length;
		const summary = `${count} pending ask${count === 1 ? "" : "s"}`;
		records.push(expanded ? createCollapsibleMarkdownComponent(undefined, rawText, true) : previewRecord(summary, true));
	} else if (!expanded && (messagePreview || hasDetails)) {
		const firstLine = terminalSafeText(rawText.trim()).split("\n", 1)[0] || "Message";
		records.push(previewOutcome(firstLine, rawText.trim().includes("\n")));
	} else if (rawText.trim()) {
		records.push(createCollapsibleMarkdownComponent(undefined, rawText, expanded));
	} else if (details?.delivered === true) {
		records.push(statusRecord("Delivered", "success", undefined));
	}

	if (expanded && messagePreview) {
		records.push(createCollapsibleMarkdownComponent(theme.bold("Message"), message, true));
	}
	if (expanded && delivery) records.push(`Delivery mode: ${delivery}`);
	if (expanded && messageId) records.push(`Message id ${messageId}`);
	if (expanded && askId) records.push(`Ask id ${askId}`);

	return new ToolBlock({
		status: style?.status ?? "success",
		title: "Intercom",
		args: callArgs || undefined,
		meta,
		details: records.length > 0 ? new ToolBlockRecords(records) : undefined,
		outputPad: input.outputPad ?? 1,
	});
}

/** The message that reports the outcome of a send or ask that went on in the background, once it ended. */
export const INTERCOM_SEND_OUTCOME_MESSAGE_TYPE = "intercom_send_outcome";

/** A send or ask result, as the intercom tool returns it. */
interface IntercomCallResult {
	readonly content: readonly { readonly text: string }[];
	readonly isError: boolean;
	readonly details: Readonly<Record<string, unknown>>;
}

/**
 * The message that reports `result`, the end of a send or ask to `to` that went on in the background. Its details keep
 * what the call's own block shows: the outcome, its ids, and each recipient's outcome for a send to a pattern.
 */
export function sendOutcomeMessage(action: "send" | "ask", to: string, result: IntercomCallResult) {
	const text = result.content.map((part) => part.text).join("\n");
	const { messageId, askId, delivered, queued, outcome, recipients } = result.details;
	return {
		customType: INTERCOM_SEND_OUTCOME_MESSAGE_TYPE,
		content: `Outcome of the ${action} to ${to} that went on in the background: ${text}`,
		display: true,
		details: {
			action,
			to,
			...(typeof messageId === "string" ? { messageId } : {}),
			...(typeof askId === "string" ? { askId } : {}),
			...(typeof delivered === "boolean" ? { delivered } : {}),
			...(queued === true ? { queued } : {}),
			...(outcome === "unknown" ? { outcome } : {}),
			...(Array.isArray(recipients) ? { recipients } : {}),
			...(result.isError ? { error: true } : {}),
		},
	};
}

/** What that message says of the call. */
interface SendOutcomeMessageDetails {
	readonly action?: unknown;
	readonly to?: unknown;
	readonly messageId?: unknown;
	readonly askId?: unknown;
	readonly delivered?: unknown;
	readonly queued?: unknown;
	readonly outcome?: unknown;
	readonly error?: unknown;
	/** Each recipient's outcome, for a send to a pattern. */
	readonly recipients?: unknown;
}

/**
 * The outcome of a send or ask that went on in the background, as the Intercom block of the call itself shows it: the
 * same header, mark and status word, and the fact that it ended in the background.
 */
export const renderIntercomSendOutcomeMessage: MessageRenderer = (message, options, theme) => {
	const details = (message.details && typeof message.details === "object" ? message.details : {}) as SendOutcomeMessageDetails;
	const action = details.action === "ask" ? "ask" : "send";
	const to = typeof details.to === "string" ? details.to : undefined;
	const content =
		typeof message.content === "string"
			? message.content
			: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
	const prefix = `Outcome of the ${action} to ${to ?? ""} that went on in the background: `;
	const rawText = content.startsWith(prefix) ? content.slice(prefix.length) : content;
	const delivered = typeof details.delivered === "boolean" ? details.delivered : undefined;
	const recipients = Array.isArray(details.recipients)
		? details.recipients.filter(
				(recipient): recipient is PatternRecipientOutcome =>
					typeof recipient === "object" &&
					recipient !== null &&
					typeof (recipient as PatternRecipientOutcome).label === "string" &&
					typeof (recipient as PatternRecipientOutcome).outcome === "string",
			)
		: [];
	// An ask its recipient took and has not answered: the reply arrives later as a message.
	const askPending = action === "ask" && delivered === true && !/^\*\*Reply from /i.test(rawText);
	return intercomResultBlock(
		{
			args: { action, ...(to === undefined ? {} : { to }) },
			details: {
				...(typeof details.messageId === "string" ? { messageId: details.messageId } : {}),
				...(typeof details.askId === "string" ? { askId: details.askId } : {}),
				...(delivered === undefined ? {} : { delivered }),
				...(details.queued === true ? { queued: true } : {}),
				...(details.outcome === "unknown" ? { outcome: "unknown" } : {}),
				...(details.error === true ? { error: true } : {}),
				...(askPending ? { pending: true } : {}),
				...(recipients.length > 0 ? { recipients } : {}),
			},
			rawText,
			isError: details.error === true,
			expanded: options.expanded,
			outputPad: options.outputPad,
			meta: [theme.fg("dim", "in background")],
		},
		theme,
	);
};

export const renderContactSupervisorResult: ToolResultRenderer = (
	result,
	{ isPartial, expanded: optExpanded },
	theme,
	context,
) => {
	const input = (context?.args && typeof context.args === "object" ? context.args : {}) as SupervisorCallArgs;
	const callArgs = formatSupervisorArgs(input);
	const details = result.details as ContactSupervisorResultDetails | undefined;
	const expanded = Boolean(context?.expanded ?? optExpanded);
	const rawText = firstRawTextContent(result);

	if (isPartial) {
		return new RunningToolBlockComponent({
			title: "Supervisor",
			callArgs,
			extraMeta: [],
			waitingLabel: "Waiting for supervisor",
			context: { ...context, isPartial: true, executionStarted: true },
		});
	}

	const failed = Boolean(
		context?.isError || details?.error === true || (details?.delivered === false && details?.queued !== true),
	);
	const isRefusal =
		failed && (details?.delivered === false || typeof details?.reason === "string" || /^Message to "/i.test(rawText));

	const meta: string[] = [];
	if (failed) {
		meta.push(theme.fg("error", isRefusal ? "refused" : "failed"));
	}
	const elapsed = formatElapsed(context?.durationMs);
	if (elapsed) meta.push(elapsed);

	const records: (string | Component)[] = [];
	const message = typeof input.message === "string" ? terminalSafeText(input.message) : "";
	const hasMessage = message.trim().length > 0;
	const outcome = (text: string): string | Component => (!expanded && hasMessage ? previewRecord(text, true) : text);
	if (failed) {
		const errorDetail = isRefusal
			? `Refused · ${extractRefusalReason(rawText, details)}`
			: terminalSafeText(rawText.trim() || "Failed").replace(/^Failed:\s*/i, "");
		const styled = theme.fg("error", errorDetail);
		records.push(!expanded && hasMessage ? previewRecord(styled, true) : new Text(styled, 0, 0));
	} else if (details?.queued === true) {
		records.push(outcome("Queued for supervisor"));
	} else if (
		details?.yielded === true ||
		(details?.delivered === true && /^Progress update sent to supervisor/i.test(rawText.trim()))
	) {
		records.push(outcome("Delivered"));
	} else if (/^\*\*Reply from supervisor:\*\*\n/i.test(rawText)) {
		const replyBody = rawText.replace(/^\*\*Reply from supervisor:\*\*\n/i, "");
		records.push(
			createCollapsibleMarkdownComponent(theme.fg("toolOutput", "Reply from supervisor"), replyBody, expanded, hasMessage),
		);
	} else if (rawText.trim()) {
		records.push(
			createCollapsibleMarkdownComponent(theme.fg("toolOutput", "Reply from supervisor"), rawText, expanded, hasMessage),
		);
	} else {
		records.push(outcome("Delivered"));
	}

	const parseError = details?.structuredReplyParseError;
	if (typeof parseError === "string" && parseError.trim()) {
		records.push(
			new Text(
				theme.fg("warning", `! Structured reply could not be parsed · ${terminalSafeLabel(parseError.trim())}`),
				0,
				0,
			),
		);
	}

	if (expanded && hasMessage) {
		records.push(createCollapsibleMarkdownComponent(theme.bold("Message"), message, true));
	}

	return new ToolBlock({
		status: failed ? "failure" : "success",
		title: "Supervisor",
		args: callArgs || undefined,
		meta,
		details: records.length > 0 ? new ToolBlockRecords(records) : undefined,
		outputPad: context?.outputPad ?? 1,
	});
};

export function renderIntercomToolResult(name: string, args: ToolRenderResultArgs): ToolRenderResult {
	switch (name) {
		case "intercom":
			return renderIntercomResult(...args);
		case "contact_supervisor":
			return renderContactSupervisorResult(...args);
		default: {
			const theme = args[2];
			return new Text(theme.fg("error", `Result renderer not found: ${name}`), 0, 0);
		}
	}
}
