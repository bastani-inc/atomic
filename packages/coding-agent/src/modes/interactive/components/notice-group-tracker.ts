import { isProxy } from "node:util/types";
import type { TextContent } from "@bastani/atomic-ai/compat";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@bastani/atomic-tui";
import type { CustomMessage } from "../../../core/messages.ts";
import { TASK_COMPLETION_MESSAGE_TYPE } from "../../../core/tasks/completion.js";
import { TASK_HEARTBEAT_MESSAGE_TYPE } from "../../../core/tasks/heartbeat-notice.js";
import { singleLineDisplayText } from "../../../utils/terminal-text.ts";
import { type ThemeColor, theme } from "../theme/theme.js";
import { shortParticipant as formatWakeParticipant } from "./intercom-wake-notice.ts";
import { keyText } from "./keybinding-hints.js";
import { clickableKeyTextHint } from "./nav-keys.ts";
import { DETAIL_FIRST_PREFIX, DETAIL_PREFIX } from "./notice-line.ts";
import { completionNoticeFromDetails, noticeDuration, taskNoticeLineSpec } from "./task-completion-message.js";
import { heartbeatDetailsFrom } from "./task-heartbeat-message.js";
import { TASK_MARKS } from "./task-marks.ts";

export type NoticeGroupCategory = "finished" | "resumed" | "messages" | "heartbeats";

export interface NoticeGroupMemberSummary {
	readonly category: NoticeGroupCategory;
	readonly headline: string;
	readonly glyph: string;
	readonly glyphColor: ThemeColor;
	readonly compactLabel: string;
	readonly compactDetail?: string;
}

export interface NoticeGroupState {
	readonly counts: Record<NoticeGroupCategory, number>;
	total: number;
	latestHeadline: string;
	groupExpanded: boolean;
	collapseEpoch: number;
	version: number;
}

export type NoticeGroupRole =
	| { readonly kind: "standalone" }
	| { readonly kind: "head"; readonly group: NoticeGroupState; readonly member: NoticeGroupMemberSummary }
	| { readonly kind: "hidden"; readonly group: NoticeGroupState; readonly member: NoticeGroupMemberSummary };

export type BurstNoticeClassification =
	| { readonly kind: "groupable"; readonly summary: NoticeGroupMemberSummary }
	| { readonly kind: "attention"; readonly reason: string }
	| { readonly kind: "other" };

export type NoticeGroupRoleSink = (role: NoticeGroupRole, head: object | undefined) => void;

const STANDALONE: NoticeGroupRole = { kind: "standalone" };
const INTERCOM_WAKE_TYPE = "intercom_subagent_wake";
const INTERCOM_MESSAGE_TYPE = "intercom_message";
const SUBAGENT_ATTEMPT_TYPE = "subagent-attempt";
const SUBAGENT_CONTROL_TYPE = "subagent_control_notice";
const MAX_SNIPPET_SCAN = 2048;
const MAX_HEADLINE_CHARS = 180;
const LEGACY_WAKE_RE = /^Resuming subagent `([^`]+)`(?:\s+\(([^)]+)\))?\s+for an Intercom message from ([^.]+)\./;
const BOILERPLATE_RESUME_RE = /^You were resumed because /i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || isProxy(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === null || proto === Object.prototype;
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
	const desc = Object.getOwnPropertyDescriptor(record, key);
	return desc && Object.hasOwn(desc, "value") ? desc.value : undefined;
}

function extractRawText(content: CustomMessage<unknown>["content"]): string {
	if (typeof content === "string") return content.slice(0, MAX_SNIPPET_SCAN);
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const part of content) {
		if (!part || typeof part !== "object" || (part as Partial<TextContent>).type !== "text") continue;
		const text = (part as Partial<TextContent>).text;
		if (typeof text !== "string") continue;
		out += out ? `\n${text}` : text;
		if (out.length >= MAX_SNIPPET_SCAN) break;
	}
	return out.slice(0, MAX_SNIPPET_SCAN);
}

export function sanitizeNoticeInlineText(value: string): string {
	const bounded = value.slice(0, MAX_SNIPPET_SCAN);
	const cleaned = singleLineDisplayText(bounded).trim();
	return cleaned.length > MAX_HEADLINE_CHARS ? `${cleaned.slice(0, MAX_HEADLINE_CHARS - 1)}…` : cleaned;
}

function firstMeaningfulLine(value: string): string {
	const bounded = value.slice(0, MAX_SNIPPET_SCAN);
	for (const rawLine of bounded.split(/\r?\n/)) {
		const cleaned = sanitizeNoticeInlineText(rawLine)
			.replace(/^(?:#{1,6}\s+|[-*•]\s+|\d+[.)]\s+|>\s+)+/, "")
			.replace(/\*\*([^*]+)\*\*/g, "$1")
			.replace(/`([^`]+)`/g, "$1")
			.trim();
		if (cleaned.length > 0) return cleaned;
	}
	return "";
}

function shortParticipant(name: string): string {
	const cleaned = sanitizeNoticeInlineText(name);
	return cleaned ? formatWakeParticipant(cleaned) : "";
}

function classifyWake(message: CustomMessage<unknown>): BurstNoticeClassification {
	const details = isPlainObject(message.details) ? message.details : undefined;
	const raw = extractRawText(message.content);
	const childNameRaw = details ? ownValue(details, "childName") : undefined;
	const namedChild = typeof childNameRaw === "string" ? sanitizeNoticeInlineText(childNameRaw) : "";
	const legacy = namedChild ? undefined : LEGACY_WAKE_RE.exec(sanitizeNoticeInlineText(raw));
	const child = namedChild || (legacy?.[1] ? sanitizeNoticeInlineText(legacy[1]) : "");
	const fromObj = details ? ownValue(details, "from") : undefined;
	const fromRecord = isPlainObject(fromObj) ? fromObj : undefined;
	const fromNameRaw = fromRecord ? ownValue(fromRecord, "name") : undefined;
	const fromIdRaw = fromRecord ? ownValue(fromRecord, "id") : undefined;
	const sender =
		(typeof fromNameRaw === "string" && sanitizeNoticeInlineText(fromNameRaw)) ||
		(typeof fromIdRaw === "string" && sanitizeNoticeInlineText(fromIdRaw)) ||
		(legacy?.[3] ? sanitizeNoticeInlineText(legacy[3]) : "");
	const shortChild = shortParticipant(child);
	const shortSender = shortParticipant(sender);
	const msgRaw = details ? ownValue(details, "message") : undefined;
	const preview = typeof msgRaw === "string" ? firstMeaningfulLine(msgRaw) : "";
	const label = shortChild
		? shortSender
			? `Woke ${shortChild} for ${shortSender}`
			: `Woke ${shortChild}`
		: "Woke subagent";
	const headline = shortChild && shortSender ? `woke ${shortChild} (from ${shortSender})` : label.toLowerCase();
	return {
		kind: "groupable",
		summary: {
			category: "resumed",
			headline,
			glyph: "↻",
			glyphColor: "accent",
			compactLabel: label,
			...(preview ? { compactDetail: preview } : {}),
		},
	};
}

function classifyAttempt(message: CustomMessage<unknown>): BurstNoticeClassification {
	const details = isPlainObject(message.details) ? message.details : undefined;
	const rawAttempts = details ? ownValue(details, "attempts") : undefined;
	if (Array.isArray(rawAttempts) && rawAttempts.length > 0) {
		const valid = rawAttempts.filter(
			(item): item is Record<string, unknown> =>
				isPlainObject(item) &&
				typeof ownValue(item, "agent") === "string" &&
				typeof ownValue(item, "taskId") === "string",
		);
		if (valid.length === 1) {
			const only = valid[0]!;
			const agent = sanitizeNoticeInlineText(String(ownValue(only, "agent")));
			const taskId = sanitizeNoticeInlineText(String(ownValue(only, "taskId")));
			const prev = ownValue(only, "previousTaskId");
			const detail = typeof prev === "string" ? `replaces ${sanitizeNoticeInlineText(prev)}` : undefined;
			const label = `${agent || "subagent"} runs again as ${taskId}`;
			return {
				kind: "groupable",
				summary: {
					category: "resumed",
					headline: label,
					glyph: TASK_MARKS.running.glyph,
					glyphColor: TASK_MARKS.running.color,
					compactLabel: label,
					...(detail ? { compactDetail: detail } : {}),
				},
			};
		}
		if (valid.length > 1) {
			const firstTask = sanitizeNoticeInlineText(String(ownValue(valid[0]!, "taskId")));
			const label = `${valid.length} subagents run again`;
			return {
				kind: "groupable",
				summary: {
					category: "resumed",
					headline: `${valid.length} subagents running under new tasks`,
					glyph: TASK_MARKS.running.glyph,
					glyphColor: TASK_MARKS.running.color,
					compactLabel: label,
					...(firstTask ? { compactDetail: `${firstTask}, …` } : {}),
				},
			};
		}
	}
	const fallback = firstMeaningfulLine(extractRawText(message.content)) || "Subagent running again";
	return {
		kind: "groupable",
		summary: {
			category: "resumed",
			headline: fallback,
			glyph: TASK_MARKS.running.glyph,
			glyphColor: TASK_MARKS.running.color,
			compactLabel: fallback,
		},
	};
}

function classifyCompletion(message: CustomMessage<unknown>): BurstNoticeClassification {
	const details = message.details;
	if (!isPlainObject(details)) return { kind: "attention", reason: "unstructured-completion" };
	if (ownValue(details, "omittedCount") !== undefined || Array.isArray(ownValue(details, "completionIds"))) {
		return { kind: "attention", reason: "resumed-completion-summary" };
	}
	const rawNotification = ownValue(details, "notification");
	if (!isPlainObject(rawNotification)) return { kind: "attention", reason: "unstructured-completion" };
	if (ownValue(rawNotification, "status") !== "completed") {
		return { kind: "attention", reason: "completion-not-completed" };
	}
	const rawLine = ownValue(rawNotification, "line");
	if (rawLine !== undefined && (!isPlainObject(rawLine) || ownValue(rawLine, "status") !== "success")) {
		return { kind: "attention", reason: "completion-line-not-success" };
	}
	const notice = completionNoticeFromDetails(details);
	if (!notice) return { kind: "attention", reason: "unstructured-completion" };

	if (notice.status !== "completed") {
		return { kind: "attention", reason: `completion-${notice.status}` };
	}
	if (notice.line !== undefined && notice.line.status !== "success") {
		return { kind: "attention", reason: `completion-line-${notice.line.status}` };
	}
	const resultRaw = ownValue(details, "result");
	if (resultRaw !== undefined) {
		if (!isPlainObject(resultRaw)) return { kind: "attention", reason: "unstructured-completion-result" };
		const resultKind = ownValue(resultRaw, "kind");
		const exitCode = ownValue(resultRaw, "exitCode");
		if (resultKind === "failed" || resultKind === "cancelled") {
			return { kind: "attention", reason: `completion-result-${String(resultKind)}` };
		}
		if (typeof exitCode === "number" && exitCode !== 0) {
			return { kind: "attention", reason: "completion-nonzero-exit" };
		}
		if (notice.taskKind === "command" && resultKind === "completed" && exitCode === undefined) {
			return { kind: "attention", reason: "completion-unknown-command-exit" };
		}
	}

	const spec = taskNoticeLineSpec(notice);
	const isCommand = notice.taskKind === "command";
	const previewLine = firstMeaningfulLine(notice.preview);
	const subjectLine = notice.line?.subject ? sanitizeNoticeInlineText(notice.line.subject) : "";
	const usableSubject = subjectLine && !BOILERPLATE_RESUME_RE.test(subjectLine) ? subjectLine : "";
	const label = sanitizeNoticeInlineText(spec.label) || (isCommand ? "Background command" : "worker");
	const outcome = sanitizeNoticeInlineText(spec.outcome) || (isCommand ? "completed" : "finished");
	const duration = notice.line?.elapsedMs !== undefined ? noticeDuration(notice.line.elapsedMs) : undefined;

	let headline: string;
	if (isCommand) {
		headline = usableSubject ? `${usableSubject} ${outcome}` : `${label} ${outcome}`;
	} else if (previewLine) {
		headline = `${label}: ${previewLine}`;
	} else if (usableSubject) {
		headline = `${label} ${outcome}: ${usableSubject}`;
	} else {
		headline = `${label} ${outcome}`;
	}

	const compactLabel = isCommand && usableSubject ? `${label} "${usableSubject}" ${outcome}` : `${label} ${outcome}`;
	const detailParts = [duration, !isCommand ? previewLine || usableSubject : undefined].filter(Boolean);
	return {
		kind: "groupable",
		summary: {
			category: "finished",
			headline,
			glyph: TASK_MARKS.done.glyph,
			glyphColor: TASK_MARKS.done.color,
			compactLabel,
			...(detailParts.length > 0 ? { compactDetail: detailParts.join(" · ") } : {}),
		},
	};
}

function classifyHeartbeat(message: CustomMessage<unknown>): BurstNoticeClassification {
	const details = heartbeatDetailsFrom(message.details);
	if (!details) return { kind: "attention", reason: "unstructured-heartbeat" };
	for (const task of details.tasks) {
		if (typeof task.attention === "string" && task.attention.trim().length > 0) {
			return { kind: "attention", reason: "heartbeat-attention" };
		}
	}
	const total = details.tasks.length + details.moreCount;
	const label = `Task heartbeat · ${total === 1 ? "1 task" : `${total} tasks`} still running`;
	return {
		kind: "groupable",
		summary: {
			category: "heartbeats",
			headline: `${total === 1 ? "1 task" : `${total} tasks`} still running`,
			glyph: "♥",
			glyphColor: "muted",
			compactLabel: label,
		},
	};
}

function classifyIntercom(message: CustomMessage<unknown>): BurstNoticeClassification {
	const details = message.details;
	if (!isPlainObject(details)) return { kind: "attention", reason: "unstructured-intercom" };
	const fromRaw = ownValue(details, "from");
	const msgRaw = ownValue(details, "message");
	if (!isPlainObject(fromRaw) || !isPlainObject(msgRaw)) {
		return { kind: "attention", reason: "unstructured-intercom" };
	}

	if (ownValue(msgRaw, "expectsReply")) {
		return { kind: "attention", reason: "intercom-ask" };
	}
	const replyCommand = ownValue(details, "replyCommand");
	if (typeof replyCommand === "string" && replyCommand.trim().length > 0) {
		return { kind: "attention", reason: "intercom-reply-command" };
	}
	if (ownValue(msgRaw, "replyError") !== undefined) {
		return { kind: "attention", reason: "intercom-delivery-error" };
	}
	if (ownValue(msgRaw, "delivery") === "interrupt") {
		return { kind: "attention", reason: "intercom-interrupt" };
	}

	const fromNameRaw = ownValue(fromRaw, "name");
	const fromIdRaw = ownValue(fromRaw, "id");
	const sender =
		shortParticipant(typeof fromNameRaw === "string" ? fromNameRaw : "") ||
		shortParticipant(typeof fromIdRaw === "string" ? fromIdRaw : "") ||
		"peer";
	const contentObj = ownValue(msgRaw, "content");
	const rawBody =
		isPlainObject(contentObj) && typeof ownValue(contentObj, "text") === "string"
			? String(ownValue(contentObj, "text"))
			: extractRawText(message.content);
	const snippet = firstMeaningfulLine(rawBody);
	const isReply = Boolean(ownValue(msgRaw, "replyTo"));
	const compactLabel = isReply ? `Reply from ${sender}` : `Message from ${sender}`;
	const headline = snippet ? `${sender}: ${snippet}` : compactLabel;

	return {
		kind: "groupable",
		summary: {
			category: "messages",
			headline,
			glyph: "›",
			glyphColor: "muted",
			compactLabel,
			...(snippet ? { compactDetail: snippet } : {}),
		},
	};
}

export function classifyBurstNotice(message: CustomMessage<unknown>): BurstNoticeClassification {
	switch (message.customType) {
		case INTERCOM_WAKE_TYPE:
			return classifyWake(message);
		case SUBAGENT_ATTEMPT_TYPE:
			return classifyAttempt(message);
		case TASK_COMPLETION_MESSAGE_TYPE:
			return classifyCompletion(message);
		case TASK_HEARTBEAT_MESSAGE_TYPE:
			return classifyHeartbeat(message);
		case INTERCOM_MESSAGE_TYPE:
			return classifyIntercom(message);
		case SUBAGENT_CONTROL_TYPE:
			return { kind: "attention", reason: "subagent-control-attention" };
		default:
			return { kind: "other" };
	}
}

export function noticeGroupRoleKey(role: NoticeGroupRole | undefined): string {
	if (role === undefined || role.kind === "standalone") return "standalone";
	const { group } = role;
	return `${role.kind}:${group.version}:${group.groupExpanded ? 1 : 0}:${group.collapseEpoch}`;
}

export function isNoticeMemberExpanded(
	role: NoticeGroupRole | undefined,
	memberExpanded: boolean,
	memberExpandedEpoch: number,
): boolean {
	if (role === undefined || role.kind === "standalone") return memberExpanded;
	return role.group.groupExpanded && memberExpanded && memberExpandedEpoch === role.group.collapseEpoch;
}

const CATEGORY_ORDER: readonly NoticeGroupCategory[] = ["finished", "resumed", "messages", "heartbeats"];

function categoryClauseText(category: NoticeGroupCategory, count: number): string {
	switch (category) {
		case "finished":
			return `${count} finished`;
		case "resumed":
			return `${count} resumed`;
		case "messages":
			return `${count} ${count === 1 ? "message" : "messages"}`;
		case "heartbeats":
			return `${count} ${count === 1 ? "heartbeat" : "heartbeats"}`;
	}
}

function styledCategoryClause(category: NoticeGroupCategory, count: number): string {
	const boldCount = theme.bold(String(count));
	switch (category) {
		case "finished":
			return `${boldCount} ${theme.fg("muted", "finished")}`;
		case "resumed":
			return `${boldCount} ${theme.fg("muted", "resumed")}`;
		case "messages":
			return `${boldCount} ${theme.fg("muted", count === 1 ? "message" : "messages")}`;
		case "heartbeats":
			return `${boldCount} ${theme.fg("muted", count === 1 ? "heartbeat" : "heartbeats")}`;
	}
}

export function noticeGroupSummaryParts(group: NoticeGroupState): {
	readonly plainCounts: string;
	readonly styledCounts: string;
	readonly latestHeadline: string;
} {
	const active = CATEGORY_ORDER.filter((category) => group.counts[category] > 0);
	const sepPlain = " · ";
	const sepStyled = theme.fg("dim", " · ");
	if (active.length <= 1) {
		const only = active[0];
		if (!only) {
			const text = `${group.total} agent updates`;
			return {
				plainCounts: text,
				styledCounts: `${theme.bold(String(group.total))} ${theme.fg("text", "agent updates")}`,
				latestHeadline: group.latestHeadline,
			};
		}
		const n = group.counts[only];
		return {
			plainCounts: categoryClauseText(only, n),
			styledCounts: styledCategoryClause(only, n),
			latestHeadline: group.latestHeadline,
		};
	}
	const plainClauses = active.map((category) => categoryClauseText(category, group.counts[category]));
	const styledClauses = active.map((category) => styledCategoryClause(category, group.counts[category]));
	return {
		plainCounts: `${group.total} agent updates${sepPlain}${plainClauses.join(sepPlain)}`,
		styledCounts: `${theme.bold(String(group.total))} ${theme.fg("text", "agent updates")}${sepStyled}${styledClauses.join(sepStyled)}`,
		latestHeadline: group.latestHeadline,
	};
}

function finishRow(row: string, pad: number): string {
	const padded = `${" ".repeat(pad)}${row}`;
	return process.env.NO_COLOR === undefined ? padded : stripTerminalSequences(padded);
}

export function renderNoticeGroupSummaryRow(
	group: NoticeGroupState,
	width: number,
	outputPad = 1,
	expanded = false,
): string[] {
	if (width < 1) return [];
	const pad = Math.max(0, Math.min(Math.floor(outputPad), Math.floor(width) - 1));
	const contentWidth = Math.max(1, Math.floor(width) - pad);
	const glyph = theme.fg("muted", expanded ? "▾" : "▸");
	if (contentWidth < 2) return [finishRow(glyph, pad)];

	const room = contentWidth - 2;
	const { styledCounts, latestHeadline } = noticeGroupSummaryParts(group);
	const keys = keyText("app.tools.expand");
	const fullHint = keys
		? theme.fg("dim", `  (${clickableKeyTextHint(keys, expanded ? " to collapse" : " to expand")})`)
		: "";
	const compactHint = keys ? theme.fg("dim", ` (${clickableKeyTextHint(keys, "")})`) : "";

	const countsWidth = visibleWidth(styledCounts);
	let hint = "";
	if (fullHint && countsWidth + visibleWidth(fullHint) <= room) {
		hint = fullHint;
	} else if (compactHint && countsWidth + visibleWidth(compactHint) <= room) {
		hint = compactHint;
	}

	const remainingForLatest = room - countsWidth - visibleWidth(hint);
	let latestSegment = "";
	if (!expanded && latestHeadline && remainingForLatest >= 14) {
		const prefix = `${theme.fg("dim", " — latest: ")}`;
		const headlineRoom = remainingForLatest - visibleWidth(prefix);
		if (headlineRoom >= 3) {
			const fitted = truncateToWidth(latestHeadline, headlineRoom, "…");
			latestSegment = `${prefix}${theme.fg("muted", fitted)}`;
		}
	}

	const bodyWidth = Math.max(0, room - visibleWidth(hint));
	const core =
		countsWidth > bodyWidth ? truncateToWidth(styledCounts, bodyWidth, "…") : `${styledCounts}${latestSegment}`;
	const line = truncateToWidth(`${glyph} ${core}${hint}`, contentWidth, "…");
	return [finishRow(line, pad)];
}

export function renderNoticeGroupMemberRow(
	member: NoticeGroupMemberSummary,
	width: number,
	outputPad = 1,
	isFirst: boolean,
): string[] {
	if (width < 1) return [];
	const pad = Math.max(0, Math.min(Math.floor(outputPad), Math.floor(width) - 1));
	const contentWidth = Math.max(1, Math.floor(width) - pad);
	const prefix = theme.fg("dim", isFirst ? DETAIL_FIRST_PREFIX : DETAIL_PREFIX);
	const canFitPrefix = contentWidth > DETAIL_PREFIX.length + 2;
	const glyph = theme.fg(member.glyphColor, member.glyph);
	const label = theme.fg("text", member.compactLabel);
	const detail = member.compactDetail ? `${theme.fg("dim", " · ")}${theme.fg("muted", member.compactDetail)}` : "";
	const body = `${glyph} ${label}${detail}`;
	const row = canFitPrefix
		? truncateToWidth(`${prefix}${body}`, contentWidth, "…")
		: truncateToWidth(body, contentWidth, "…");
	return [finishRow(row, pad)];
}

interface PendingFirst {
	readonly summary: NoticeGroupMemberSummary;
	readonly sink: NoticeGroupRoleSink;
	readonly handle: object | undefined;
}

interface ActiveHead {
	readonly group: NoticeGroupState;
	readonly member: NoticeGroupMemberSummary;
	sink: NoticeGroupRoleSink;
	handle: object | undefined;
}

export class NoticeGroupTracker {
	private pendingFirst: PendingFirst | undefined;
	private activeHead: ActiveHead | undefined;
	private defaultExpanded: boolean;

	constructor(options: { readonly defaultExpanded?: boolean } = {}) {
		this.defaultExpanded = options.defaultExpanded ?? false;
	}

	setDefaultExpanded(expanded: boolean): void {
		this.defaultExpanded = expanded;
	}

	append(
		message: CustomMessage<unknown>,
		sink: NoticeGroupRoleSink,
		handle?: object,
		initialExpanded?: boolean,
	): BurstNoticeClassification {
		if (!message.display) return { kind: "other" };
		const classification = classifyBurstNotice(message);
		if (classification.kind !== "groupable") {
			this.break();
			sink(STANDALONE, undefined);
			return classification;
		}

		const { summary } = classification;
		if (this.pendingFirst === undefined && this.activeHead === undefined) {
			this.pendingFirst = { summary, sink, handle };
			sink(STANDALONE, undefined);
			return classification;
		}

		if (this.pendingFirst !== undefined) {
			const first = this.pendingFirst;
			this.pendingFirst = undefined;
			const counts: Record<NoticeGroupCategory, number> = {
				finished: 0,
				resumed: 0,
				messages: 0,
				heartbeats: 0,
			};
			counts[first.summary.category] += 1;
			counts[summary.category] += 1;
			const group: NoticeGroupState = {
				counts,
				total: 2,
				latestHeadline: summary.headline,
				groupExpanded: initialExpanded ?? this.defaultExpanded,
				collapseEpoch: 0,
				version: 1,
			};
			const headRole: NoticeGroupRole = { kind: "head", group, member: first.summary };
			const hiddenRole: NoticeGroupRole = { kind: "hidden", group, member: summary };
			first.sink(headRole, first.handle);
			sink(hiddenRole, first.handle);
			this.activeHead = { group, member: first.summary, sink: first.sink, handle: first.handle };
			return classification;
		}

		const active = this.activeHead!;
		active.group.counts[summary.category] += 1;
		active.group.total += 1;
		active.group.latestHeadline = summary.headline;
		active.group.version += 1;
		active.sink({ kind: "head", group: active.group, member: active.member }, active.handle);
		sink({ kind: "hidden", group: active.group, member: summary }, active.handle);
		return classification;
	}

	rebindActiveHead(group: NoticeGroupState, sink: NoticeGroupRoleSink, handle: object | undefined): void {
		if (this.activeHead && this.activeHead.group === group) {
			this.activeHead.sink = sink;
			this.activeHead.handle = handle;
		}
	}

	rebindPendingFirst(sink: NoticeGroupRoleSink, handle: object | undefined): void {
		if (this.pendingFirst) {
			this.pendingFirst = { summary: this.pendingFirst.summary, sink, handle };
		}
	}

	break(): void {
		this.pendingFirst = undefined;
		this.activeHead = undefined;
	}

	reset(): void {
		this.pendingFirst = undefined;
		this.activeHead = undefined;
	}
}
