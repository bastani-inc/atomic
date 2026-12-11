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
import { noticeDuration } from "./task-completion-message.js";
import { TASK_MARKS } from "./task-marks.ts";

export type NoticeGroupCategory = "finished" | "resumed" | "messages" | "heartbeats";

/**
 * One subagent that runs again. A wake notice and the attempt notice of the same resume share its key (the child id),
 * so a group counts the subagent once and keeps the more telling of the two triggers.
 */
export interface ResumedSubagent {
	readonly key: string;
	/** Its short name, as Intercom names it: `builder-6cdcd805-1`. */
	readonly name: string;
	/** What woke it: `message from build-bot`, `message arrived`, `result arrived`, `resume requested`. */
	readonly trigger: string;
	/** Who sent the Intercom message that woke it, when a wake notice named them. */
	readonly sender?: string;
	/** Set by a wake notice: the attempt notice of that same resume follows it, and keeps its sender. */
	readonly awaitsAttempt?: true;
}

export interface NoticeGroupMemberSummary {
	readonly category: NoticeGroupCategory;
	readonly headline: string;
	readonly glyph: string;
	readonly glyphColor: ThemeColor;
	readonly compactLabel: string;
	readonly compactDetail?: string;
	/** The subagents a `resumed` notice reports; absent when the notice could not name them. */
	readonly resumed?: readonly ResumedSubagent[];
}

export interface NoticeGroupState {
	readonly counts: Record<NoticeGroupCategory, number>;
	total: number;
	latestHeadline: string;
	groupExpanded: boolean;
	collapseEpoch: number;
	version: number;
	/** The subagents the group's `resumed` notices named, newest first, each once. */
	resumed?: ResumedSubagent[];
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

type OwnDataResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false };
type OwnArrayResult = { readonly ok: true; readonly items: readonly unknown[] } | { readonly ok: false };

const STANDALONE: NoticeGroupRole = { kind: "standalone" };
const MESSAGE_ARRIVED = "message arrived";
const INTERCOM_WAKE_TYPE = "intercom_subagent_wake";
const INTERCOM_MESSAGE_TYPE = "intercom_message";
const SUBAGENT_ATTEMPT_TYPE = "subagent-attempt";
const SUBAGENT_CONTROL_TYPE = "subagent_control_notice";
const MAX_SNIPPET_SCAN = 2048;
const MAX_HEADLINE_CHARS = 180;
const LEGACY_WAKE_RE = /^Resuming subagent `([^`]+)`(?:\s+\(([^)]+)\))?\s+for an Intercom message from ([^.]+)\./;
const BOILERPLATE_RESUME_RE = /^You were resumed because /i;
const ALL_BIDI_CONTROLS_RE = /\p{Bidi_Control}/gu;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || isProxy(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === null || proto === Object.prototype;
}

function readOwnData(record: Record<string, unknown>, key: string): OwnDataResult {
	if (!Object.hasOwn(record, key)) return { ok: true, value: undefined };
	const desc = Object.getOwnPropertyDescriptor(record, key);
	if (!desc || !Object.hasOwn(desc, "value")) return { ok: false };
	return { ok: true, value: desc.value };
}

function readOwnArrayElements(value: unknown): OwnArrayResult {
	if (isProxy(value) || !Array.isArray(value)) return { ok: false };
	if (Object.getPrototypeOf(value) !== Array.prototype) return { ok: false };
	const lengthDesc = Object.getOwnPropertyDescriptor(value, "length");
	if (!lengthDesc || !Object.hasOwn(lengthDesc, "value") || typeof lengthDesc.value !== "number") {
		return { ok: false };
	}
	const length = lengthDesc.value;
	const items: unknown[] = [];
	for (let index = 0; index < length; index += 1) {
		const desc = Object.getOwnPropertyDescriptor(value, index);
		if (!desc || !Object.hasOwn(desc, "value")) return { ok: false };
		items.push(desc.value);
	}
	return { ok: true, items };
}

function extractRawText(content: unknown): string {
	if (typeof content === "string") return content.slice(0, MAX_SNIPPET_SCAN);
	const parts = readOwnArrayElements(content);
	if (!parts.ok) return "";
	let out = "";
	for (const part of parts.items) {
		if (!isPlainObject(part)) continue;
		const typeRes = readOwnData(part, "type");
		const textRes = readOwnData(part, "text");
		if (!typeRes.ok || !textRes.ok || typeRes.value !== "text" || typeof textRes.value !== "string") continue;
		out += out ? `\n${textRes.value}` : (textRes.value as TextContent["text"]);
		if (out.length >= MAX_SNIPPET_SCAN) break;
	}
	return out.slice(0, MAX_SNIPPET_SCAN);
}

function escapeAllBidiControls(value: string): string {
	return value.replace(
		ALL_BIDI_CONTROLS_RE,
		(char) => `<U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`,
	);
}

export function sanitizeNoticeInlineText(value: string): string {
	const bounded = value.slice(0, MAX_SNIPPET_SCAN);
	const cleaned = escapeAllBidiControls(singleLineDisplayText(bounded)).trim();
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
	return cleaned ? stripTerminalSequences(formatWakeParticipant(cleaned)) : "";
}

function classifyWake(content: unknown, detailsValue: unknown): BurstNoticeClassification {
	if (detailsValue !== undefined && !isPlainObject(detailsValue)) {
		return { kind: "attention", reason: "unstructured-wake" };
	}
	const details = detailsValue;
	const raw = extractRawText(content);
	let namedChild = "";
	let sender = "";
	let preview = "";
	if (details) {
		const childNameRes = readOwnData(details, "childName");
		const fromRes = readOwnData(details, "from");
		const msgRes = readOwnData(details, "message");
		if (!childNameRes.ok || !fromRes.ok || !msgRes.ok) {
			return { kind: "attention", reason: "uncertain-wake" };
		}
		if (typeof childNameRes.value === "string") namedChild = sanitizeNoticeInlineText(childNameRes.value);
		if (fromRes.value !== undefined && fromRes.value !== null) {
			if (!isPlainObject(fromRes.value)) return { kind: "attention", reason: "uncertain-wake-from" };
			const fromNameRes = readOwnData(fromRes.value, "name");
			const fromIdRes = readOwnData(fromRes.value, "id");
			if (!fromNameRes.ok || !fromIdRes.ok) return { kind: "attention", reason: "uncertain-wake-from" };
			sender =
				(typeof fromNameRes.value === "string" && sanitizeNoticeInlineText(fromNameRes.value)) ||
				(typeof fromIdRes.value === "string" && sanitizeNoticeInlineText(fromIdRes.value)) ||
				"";
		}
		if (typeof msgRes.value === "string") preview = firstMeaningfulLine(msgRes.value);
	}
	const legacy = namedChild ? undefined : LEGACY_WAKE_RE.exec(sanitizeNoticeInlineText(raw));
	const child = namedChild || (legacy?.[1] ? sanitizeNoticeInlineText(legacy[1]) : "");
	const resolvedSender = sender || (legacy?.[3] ? sanitizeNoticeInlineText(legacy[3]) : "");
	const shortChild = shortParticipant(child);
	const shortSender = shortParticipant(resolvedSender);
	const label = shortChild
		? shortSender
			? `Woke ${shortChild} for ${shortSender}`
			: `Woke ${shortChild}`
		: "Woke subagent";
	const trigger = shortSender ? `message from ${shortSender}` : MESSAGE_ARRIVED;
	const headline = shortChild ? `${shortChild} resumed · ${trigger}` : label.toLowerCase();
	let childId = "";
	if (details) {
		const childIdRes = readOwnData(details, "childId");
		if (childIdRes.ok && typeof childIdRes.value === "string") childId = sanitizeNoticeInlineText(childIdRes.value);
	}
	const key = childId || (legacy?.[2] ? sanitizeNoticeInlineText(legacy[2]) : "") || child;
	return {
		kind: "groupable",
		summary: {
			category: "resumed",
			headline,
			glyph: "↻",
			glyphColor: "accent",
			compactLabel: label,
			...(preview ? { compactDetail: preview } : {}),
			...(shortChild && key
				? {
						resumed: [
							{
								key,
								name: shortChild,
								trigger,
								...(shortSender ? { sender: shortSender } : {}),
								awaitsAttempt: true,
							},
						],
					}
				: {}),
		},
	};
}

/** What woke a subagent, as an attempt notice's reason names it. */
const ATTEMPT_TRIGGERS: Readonly<Record<string, string>> = {
	"intercom-message": MESSAGE_ARRIVED,
	"tool-result": "result arrived",
	resume: "resume requested",
	"session-restore": "session restored",
};

interface ReadAttempt {
	readonly key: string;
	readonly name: string;
	readonly taskId: string;
	readonly previousTaskId?: string;
	readonly trigger: string;
}

function readAttempt(item: Record<string, unknown>): ReadAttempt | "uncertain" | undefined {
	const agentRes = readOwnData(item, "agent");
	const taskIdRes = readOwnData(item, "taskId");
	const prevRes = readOwnData(item, "previousTaskId");
	const childIdRes = readOwnData(item, "childId");
	const targetRes = readOwnData(item, "intercomTarget");
	const reasonRes = readOwnData(item, "reason");
	if (!agentRes.ok || !taskIdRes.ok || !prevRes.ok || !childIdRes.ok || !targetRes.ok || !reasonRes.ok) {
		return "uncertain";
	}
	if (typeof agentRes.value !== "string" || typeof taskIdRes.value !== "string") return undefined;
	const agent = sanitizeNoticeInlineText(agentRes.value) || "subagent";
	const childId = typeof childIdRes.value === "string" ? sanitizeNoticeInlineText(childIdRes.value) : "";
	const target = typeof targetRes.value === "string" ? sanitizeNoticeInlineText(targetRes.value) : "";
	const name = (target && shortParticipant(target)) || (childId ? `${agent} ${childId}` : agent);
	return {
		key: childId || target || name,
		name,
		taskId: sanitizeNoticeInlineText(taskIdRes.value),
		...(typeof prevRes.value === "string" ? { previousTaskId: sanitizeNoticeInlineText(prevRes.value) } : {}),
		trigger:
			typeof reasonRes.value === "string" && Object.hasOwn(ATTEMPT_TRIGGERS, reasonRes.value)
				? ATTEMPT_TRIGGERS[reasonRes.value]!
				: "running again",
	};
}

function classifyAttempt(content: unknown, detailsValue: unknown): BurstNoticeClassification {
	if (detailsValue !== undefined && !isPlainObject(detailsValue)) {
		return { kind: "attention", reason: "unstructured-attempt" };
	}
	if (detailsValue) {
		const attemptsRes = readOwnData(detailsValue, "attempts");
		if (!attemptsRes.ok) return { kind: "attention", reason: "uncertain-attempt" };
		if (attemptsRes.value !== undefined) {
			const attemptsArr = readOwnArrayElements(attemptsRes.value);
			if (!attemptsArr.ok) return { kind: "attention", reason: "uncertain-attempt" };
			const valid: ReadAttempt[] = [];
			for (const item of attemptsArr.items) {
				if (!isPlainObject(item)) return { kind: "attention", reason: "uncertain-attempt" };
				const attempt = readAttempt(item);
				if (attempt === "uncertain") return { kind: "attention", reason: "uncertain-attempt" };
				if (attempt) valid.push(attempt);
			}
			const resumed = valid.map(({ key, name, trigger }) => ({ key, name, trigger }));
			if (valid.length === 1) {
				const only = valid[0]!;
				const detail = [only.trigger, only.previousTaskId ? `replaces ${only.previousTaskId}` : ""]
					.filter(Boolean)
					.join(" · ");
				return {
					kind: "groupable",
					summary: {
						category: "resumed",
						headline: `${only.name} resumed · ${only.trigger}`,
						glyph: TASK_MARKS.running.glyph,
						glyphColor: TASK_MARKS.running.color,
						compactLabel: `${only.name} runs as ${only.taskId}`,
						compactDetail: detail,
						resumed,
					},
				};
			}
			if (valid.length > 1) {
				return {
					kind: "groupable",
					summary: {
						category: "resumed",
						headline: `${valid.length} subagents resumed`,
						glyph: TASK_MARKS.running.glyph,
						glyphColor: TASK_MARKS.running.color,
						compactLabel: `${valid.length} subagents run as new tasks`,
						compactDetail: valid.map(({ name, taskId }) => `${name} as ${taskId}`).join(", "),
						resumed,
					},
				};
			}
		}
	}
	const fallback = firstMeaningfulLine(extractRawText(content)) || "Subagent running again";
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

function inferAgentLabel(agentName: string | undefined, title: string, lineSubject: string | undefined): string {
	if (agentName?.trim()) return sanitizeNoticeInlineText(agentName);
	if (title.startsWith("Subagent ")) {
		const rest = title.slice("Subagent ".length).trim();
		const matched =
			/^(\S+?)(?:\s+(?:completed|failed|stopped|killed|paused|quit|released|timed\s+out|interrupted)\b|:|$)/i.exec(
				rest,
			)?.[1] ?? rest.split(/[\s:]+/)[0];
		if (matched === "agent" && lineSubject && !/\s/.test(lineSubject.trim())) {
			return sanitizeNoticeInlineText(lineSubject);
		}
		if (matched) return sanitizeNoticeInlineText(matched);
	}
	return lineSubject?.trim() ? sanitizeNoticeInlineText(lineSubject) : "agent";
}

function classifyCompletion(details: unknown): BurstNoticeClassification {
	if (!isPlainObject(details)) return { kind: "attention", reason: "unstructured-completion" };

	const omittedRes = readOwnData(details, "omittedCount");
	const idsRes = readOwnData(details, "completionIds");
	if (!omittedRes.ok || !idsRes.ok) return { kind: "attention", reason: "uncertain-completion-summary" };
	if (omittedRes.value !== undefined || idsRes.value !== undefined) {
		return { kind: "attention", reason: "resumed-completion-summary" };
	}

	const notificationRes = readOwnData(details, "notification");
	if (!notificationRes.ok || !isPlainObject(notificationRes.value)) {
		return { kind: "attention", reason: "unstructured-completion" };
	}
	const notification = notificationRes.value;

	const titleRes = readOwnData(notification, "title");
	const previewRes = readOwnData(notification, "preview");
	const taskIdRes = readOwnData(notification, "taskId");
	const statusRes = readOwnData(notification, "status");
	const taskKindRes = readOwnData(notification, "taskKind");
	const agentNameRes = readOwnData(notification, "agentName");
	const modelRes = readOwnData(notification, "model");
	const thinkingRes = readOwnData(notification, "thinking");
	const lineRes = readOwnData(notification, "line");
	if (
		!titleRes.ok ||
		!previewRes.ok ||
		!taskIdRes.ok ||
		!statusRes.ok ||
		!taskKindRes.ok ||
		!agentNameRes.ok ||
		!modelRes.ok ||
		!thinkingRes.ok ||
		!lineRes.ok
	) {
		return { kind: "attention", reason: "uncertain-completion-notification" };
	}
	if (
		typeof titleRes.value !== "string" ||
		typeof previewRes.value !== "string" ||
		typeof taskIdRes.value !== "string"
	) {
		return { kind: "attention", reason: "unstructured-completion" };
	}
	if (statusRes.value !== "completed") {
		return { kind: "attention", reason: "completion-not-completed" };
	}
	if (taskKindRes.value !== undefined && taskKindRes.value !== "agent" && taskKindRes.value !== "command") {
		return { kind: "attention", reason: "invalid-completion-kind" };
	}
	if (agentNameRes.value !== undefined && typeof agentNameRes.value !== "string") {
		return { kind: "attention", reason: "invalid-completion-agent" };
	}
	if (
		(modelRes.value !== undefined && typeof modelRes.value !== "string") ||
		(thinkingRes.value !== undefined && typeof thinkingRes.value !== "string")
	) {
		return { kind: "attention", reason: "invalid-completion-model" };
	}

	let lineLabel: string | undefined;
	let lineOutcome: string | undefined;
	let lineSubject: string | undefined;
	let lineElapsedMs: number | undefined;
	if (lineRes.value !== undefined) {
		if (!isPlainObject(lineRes.value)) return { kind: "attention", reason: "invalid-completion-line" };
		const lineStatusRes = readOwnData(lineRes.value, "status");
		const lineLabelRes = readOwnData(lineRes.value, "label");
		const lineOutcomeRes = readOwnData(lineRes.value, "outcome");
		const lineSubjectRes = readOwnData(lineRes.value, "subject");
		const lineElapsedRes = readOwnData(lineRes.value, "elapsedMs");
		if (!lineStatusRes.ok || !lineLabelRes.ok || !lineOutcomeRes.ok || !lineSubjectRes.ok || !lineElapsedRes.ok) {
			return { kind: "attention", reason: "uncertain-completion-line" };
		}
		if (lineStatusRes.value !== "success") {
			return { kind: "attention", reason: "completion-line-not-success" };
		}
		if (typeof lineLabelRes.value !== "string" || typeof lineOutcomeRes.value !== "string") {
			return { kind: "attention", reason: "invalid-completion-line" };
		}
		if (lineSubjectRes.value !== undefined && typeof lineSubjectRes.value !== "string") {
			return { kind: "attention", reason: "invalid-completion-line" };
		}
		if (
			lineElapsedRes.value !== undefined &&
			(typeof lineElapsedRes.value !== "number" || !Number.isFinite(lineElapsedRes.value))
		) {
			return { kind: "attention", reason: "invalid-completion-line" };
		}
		lineLabel = lineLabelRes.value;
		lineOutcome = lineOutcomeRes.value;
		lineSubject = lineSubjectRes.value;
		lineElapsedMs = lineElapsedRes.value;
	}

	const taskKind = taskKindRes.value;
	const resultRes = readOwnData(details, "result");
	if (!resultRes.ok) return { kind: "attention", reason: "uncertain-completion-result" };
	if (resultRes.value !== undefined) {
		if (!isPlainObject(resultRes.value)) return { kind: "attention", reason: "unstructured-completion-result" };
		const resultKindRes = readOwnData(resultRes.value, "kind");
		const exitCodeRes = readOwnData(resultRes.value, "exitCode");
		const errorRes = readOwnData(resultRes.value, "error");
		const signalRes = readOwnData(resultRes.value, "signal");
		if (!resultKindRes.ok || !exitCodeRes.ok || !errorRes.ok || !signalRes.ok) {
			return { kind: "attention", reason: "uncertain-completion-result" };
		}
		if (resultKindRes.value !== "completed") {
			return { kind: "attention", reason: "completion-result-not-completed" };
		}
		if (errorRes.value !== undefined || signalRes.value !== undefined) {
			return { kind: "attention", reason: "completion-result-error" };
		}
		if (exitCodeRes.value !== undefined) {
			if (typeof exitCodeRes.value !== "number" || !Number.isFinite(exitCodeRes.value) || exitCodeRes.value !== 0) {
				return { kind: "attention", reason: "completion-invalid-or-nonzero-exit" };
			}
		} else if (taskKind === "command") {
			return { kind: "attention", reason: "completion-unknown-command-exit" };
		}
	} else if (taskKind === "command" && lineRes.value === undefined) {
		return { kind: "attention", reason: "completion-unverified-command-exit" };
	}

	const title = titleRes.value;
	const preview = previewRes.value;
	const isCommand = taskKind === "command";
	const isAgent =
		taskKind === "agent" ||
		(taskKind === undefined &&
			(agentNameRes.value !== undefined ||
				modelRes.value !== undefined ||
				thinkingRes.value !== undefined ||
				title.startsWith("Subagent ")));

	const previewLine = firstMeaningfulLine(preview);
	const subjectLine = lineSubject ? sanitizeNoticeInlineText(lineSubject) : "";
	const usableSubject = subjectLine && !BOILERPLATE_RESUME_RE.test(subjectLine) ? subjectLine : "";
	const label = isAgent
		? inferAgentLabel(agentNameRes.value, title, lineSubject)
		: lineLabel !== undefined
			? sanitizeNoticeInlineText(lineLabel) || "Background command"
			: sanitizeNoticeInlineText(title.split("\n")[0] ?? "") || "Background command";
	const outcome = isAgent
		? "finished"
		: lineOutcome !== undefined
			? sanitizeNoticeInlineText(lineOutcome) || "completed"
			: "completed";
	const duration = lineElapsedMs !== undefined ? noticeDuration(lineElapsedMs) : undefined;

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

function classifyHeartbeat(details: unknown): BurstNoticeClassification {
	if (!isPlainObject(details)) return { kind: "attention", reason: "unstructured-heartbeat" };
	const tasksRes = readOwnData(details, "tasks");
	const moreRes = readOwnData(details, "more");
	const moreCountRes = readOwnData(details, "moreCount");
	if (!tasksRes.ok || !moreRes.ok || !moreCountRes.ok) {
		return { kind: "attention", reason: "uncertain-heartbeat" };
	}
	const tasksArr = readOwnArrayElements(tasksRes.value);
	if (!tasksArr.ok) return { kind: "attention", reason: "unstructured-heartbeat" };
	if (moreRes.value !== undefined) {
		const moreArr = readOwnArrayElements(moreRes.value);
		if (!moreArr.ok) return { kind: "attention", reason: "unstructured-heartbeat-more" };
	}
	let moreCount = 0;
	if (moreCountRes.value !== undefined) {
		if (typeof moreCountRes.value !== "number" || !Number.isFinite(moreCountRes.value) || moreCountRes.value < 0) {
			return { kind: "attention", reason: "invalid-heartbeat-count" };
		}
		moreCount = Math.floor(moreCountRes.value);
	}
	for (const task of tasksArr.items) {
		if (!isPlainObject(task)) return { kind: "attention", reason: "unstructured-heartbeat-task" };
		const taskIdRes = readOwnData(task, "taskId");
		const kindRes = readOwnData(task, "kind");
		const titleRes = readOwnData(task, "title");
		const elapsedRes = readOwnData(task, "elapsedMs");
		const intervalRes = readOwnData(task, "intervalMs");
		const attentionRes = readOwnData(task, "attention");
		if (!taskIdRes.ok || !kindRes.ok || !titleRes.ok || !elapsedRes.ok || !intervalRes.ok || !attentionRes.ok) {
			return { kind: "attention", reason: "uncertain-heartbeat-task" };
		}
		if (
			typeof taskIdRes.value !== "string" ||
			(kindRes.value !== "agent" && kindRes.value !== "command") ||
			typeof titleRes.value !== "string" ||
			typeof elapsedRes.value !== "number" ||
			!Number.isFinite(elapsedRes.value) ||
			typeof intervalRes.value !== "number" ||
			!Number.isFinite(intervalRes.value)
		) {
			return { kind: "attention", reason: "invalid-heartbeat-task" };
		}
		if (attentionRes.value !== undefined) {
			if (typeof attentionRes.value !== "string" || attentionRes.value.trim().length > 0) {
				return { kind: "attention", reason: "heartbeat-attention" };
			}
		}
	}
	const total = tasksArr.items.length + moreCount;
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

function classifyIntercom(content: unknown, details: unknown): BurstNoticeClassification {
	if (!isPlainObject(details)) return { kind: "attention", reason: "unstructured-intercom" };
	const fromRes = readOwnData(details, "from");
	const msgRes = readOwnData(details, "message");
	const replyCommandRes = readOwnData(details, "replyCommand");
	if (!fromRes.ok || !msgRes.ok || !replyCommandRes.ok) {
		return { kind: "attention", reason: "uncertain-intercom" };
	}
	if (!isPlainObject(fromRes.value) || !isPlainObject(msgRes.value)) {
		return { kind: "attention", reason: "unstructured-intercom" };
	}
	const fromRaw = fromRes.value;
	const msgRaw = msgRes.value;

	const expectsReplyRes = readOwnData(msgRaw, "expectsReply");
	const replyErrorRes = readOwnData(msgRaw, "replyError");
	const deliveryRes = readOwnData(msgRaw, "delivery");
	const replyToRes = readOwnData(msgRaw, "replyTo");
	const msgContentRes = readOwnData(msgRaw, "content");
	const fromNameRes = readOwnData(fromRaw, "name");
	const fromIdRes = readOwnData(fromRaw, "id");
	if (
		!expectsReplyRes.ok ||
		!replyErrorRes.ok ||
		!deliveryRes.ok ||
		!replyToRes.ok ||
		!msgContentRes.ok ||
		!fromNameRes.ok ||
		!fromIdRes.ok
	) {
		return { kind: "attention", reason: "uncertain-intercom-fields" };
	}

	if (expectsReplyRes.value !== undefined && expectsReplyRes.value !== false) {
		return { kind: "attention", reason: "intercom-ask" };
	}
	if (
		replyCommandRes.value !== undefined &&
		(typeof replyCommandRes.value !== "string" || replyCommandRes.value.trim().length > 0)
	) {
		return { kind: "attention", reason: "intercom-reply-command" };
	}
	if (replyErrorRes.value !== undefined) {
		return { kind: "attention", reason: "intercom-delivery-error" };
	}
	if (deliveryRes.value !== undefined && deliveryRes.value !== "steer" && deliveryRes.value !== "followUp") {
		return { kind: "attention", reason: "intercom-interrupt-or-unknown-delivery" };
	}

	const sender =
		shortParticipant(typeof fromNameRes.value === "string" ? fromNameRes.value : "") ||
		shortParticipant(typeof fromIdRes.value === "string" ? fromIdRes.value : "") ||
		"peer";
	let rawBody = "";
	if (isPlainObject(msgContentRes.value)) {
		const bodyTextRes = readOwnData(msgContentRes.value, "text");
		if (!bodyTextRes.ok) return { kind: "attention", reason: "uncertain-intercom-content" };
		rawBody = typeof bodyTextRes.value === "string" ? bodyTextRes.value : extractRawText(content);
	} else {
		rawBody = extractRawText(content);
	}
	const snippet = firstMeaningfulLine(rawBody);
	const isReply = Boolean(replyToRes.value);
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
	try {
		if (!isPlainObject(message)) return { kind: "other" };
		const typeRes = readOwnData(message, "customType");
		const detailsRes = readOwnData(message, "details");
		const contentRes = readOwnData(message, "content");
		if (!typeRes.ok || typeof typeRes.value !== "string") return { kind: "other" };
		const customType = typeRes.value;
		if (!detailsRes.ok || !contentRes.ok) {
			switch (customType) {
				case INTERCOM_WAKE_TYPE:
				case SUBAGENT_ATTEMPT_TYPE:
				case TASK_COMPLETION_MESSAGE_TYPE:
				case TASK_HEARTBEAT_MESSAGE_TYPE:
				case INTERCOM_MESSAGE_TYPE:
				case SUBAGENT_CONTROL_TYPE:
					return { kind: "attention", reason: "uncertain-message-accessor" };
				default:
					return { kind: "other" };
			}
		}
		switch (customType) {
			case INTERCOM_WAKE_TYPE:
				return classifyWake(contentRes.value, detailsRes.value);
			case SUBAGENT_ATTEMPT_TYPE:
				return classifyAttempt(contentRes.value, detailsRes.value);
			case TASK_COMPLETION_MESSAGE_TYPE:
				return classifyCompletion(detailsRes.value);
			case TASK_HEARTBEAT_MESSAGE_TYPE:
				return classifyHeartbeat(detailsRes.value);
			case INTERCOM_MESSAGE_TYPE:
				return classifyIntercom(contentRes.value, detailsRes.value);
			case SUBAGENT_CONTROL_TYPE:
				return { kind: "attention", reason: "subagent-control-attention" };
			default:
				return { kind: "other" };
		}
	} catch {
		return { kind: "attention", reason: "classification-error" };
	}
}

export function noticeGroupRoleKey(role: NoticeGroupRole | undefined): string {
	if (role === undefined || role.kind === "standalone") return "standalone";
	const { group } = role;
	if (role.kind === "hidden") return `hidden:${group.groupExpanded ? 1 : 0}:${group.collapseEpoch}`;
	return `head:${group.version}:${group.groupExpanded ? 1 : 0}:${group.collapseEpoch}`;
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

/**
 * Count one member into its group and return the group's new latest headline. Each subagent counts once and moves to
 * the front. The attempt notice that follows a wake notice reports the same resume, so the subagent keeps the sender the
 * wake named; any later resume says what woke it that time.
 */
function countMember(group: NoticeGroupState, summary: NoticeGroupMemberSummary): string {
	if (summary.category !== "resumed" || !summary.resumed?.length) {
		group.counts[summary.category] += 1;
		return summary.headline;
	}
	group.resumed ??= [];
	const list = group.resumed;
	let kept: ResumedSubagent | undefined;
	for (const subject of summary.resumed) {
		const at = list.findIndex((known) => known.key === subject.key);
		const previous = at === -1 ? undefined : list.splice(at, 1)[0];
		if (previous === undefined) group.counts.resumed += 1;
		const sameResume = previous?.awaitsAttempt && !subject.awaitsAttempt && subject.trigger === MESSAGE_ARRIVED;
		kept = sameResume
			? {
					key: previous.key,
					name: previous.name,
					trigger: previous.trigger,
					...(previous.sender === undefined ? {} : { sender: previous.sender }),
				}
			: subject;
		list.unshift(kept);
	}
	return summary.resumed.length === 1 && kept ? `${kept.name} resumed · ${kept.trigger}` : summary.headline;
}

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
	const [number, ...words] = categoryClauseText(category, count).split(" ");
	return `${theme.bold(number ?? "")} ${theme.fg("muted", words.join(" "))}`;
}

/** How a resumed subagent reads in a list: its name, then who woke it or why; just its name where room is short. */
function resumedItem(subject: ResumedSubagent): ResumedItem {
	return { full: `${subject.name} (${subject.sender ?? subject.trigger})`, name: subject.name };
}

export interface ResumedItem {
	readonly full: string;
	readonly name: string;
}

export function noticeGroupSummaryParts(group: NoticeGroupState): {
	readonly plainCounts: string;
	readonly styledCounts: string;
	readonly latestHeadline: string;
	/** The subagents a resumed-only group lists after its count, newest first; the row fits as many as it can. */
	readonly resumedItems?: readonly ResumedItem[];
} {
	const active = CATEGORY_ORDER.filter((category) => group.counts[category] > 0);
	if (active.length === 0) {
		return {
			plainCounts: `${group.total} agent updates`,
			styledCounts: `${theme.bold(String(group.total))} ${theme.fg("muted", "agent updates")}`,
			latestHeadline: group.latestHeadline,
		};
	}
	if (active.length === 1 && active[0] === "resumed") {
		const n = group.counts.resumed;
		const named = group.resumed ?? [];
		if (n === 1 && named.length === 1) {
			const only = named[0]!;
			return {
				plainCounts: `${only.name} resumed`,
				styledCounts: `${theme.bold(only.name)} ${theme.fg("muted", "resumed")}`,
				latestHeadline: only.sender ? `message from ${only.sender}` : only.trigger,
			};
		}
		const noun = n === 1 ? "subagent" : "subagents";
		return {
			plainCounts: `${n} ${noun} resumed`,
			styledCounts: `${theme.bold(String(n))} ${theme.fg("muted", `${noun} resumed`)}`,
			...(named.length > 0
				? {
						latestHeadline: named.map((subject) => resumedItem(subject).full).join(", "),
						resumedItems: named.map(resumedItem),
					}
				: { latestHeadline: group.latestHeadline }),
		};
	}
	return {
		plainCounts: active.map((category) => categoryClauseText(category, group.counts[category])).join(" · "),
		styledCounts: active
			.map((category) => styledCategoryClause(category, group.counts[category]))
			.join(theme.fg("dim", " · ")),
		latestHeadline: group.latestHeadline,
	};
}

/** `shown` items joined, then `+N` for the rest. */
function listText(items: readonly string[], shown: number, unnamed: number): string {
	const rest = items.length - shown + unnamed;
	return `${items.slice(0, shown).join(", ")}${rest > 0 ? `, +${rest}` : ""}`;
}

/** How many of `items` fit in `room` columns with `+N` for the rest. */
function fittingCount(items: readonly string[], unnamed: number, room: number): number {
	for (let shown = items.length; shown >= 1; shown -= 1) {
		if (visibleWidth(listText(items, shown, unnamed)) <= room) return shown;
	}
	return 0;
}

/**
 * The resumed subagents that fit in `room` columns: names with who woke them while one of those fits whole, then bare
 * names, then the first name shortened. The rest count as `+N`. `whole` says whether one name kept who woke it.
 */
function fitResumedItems(
	items: readonly ResumedItem[],
	unnamed: number,
	room: number,
): { readonly text: string; readonly whole: boolean } {
	const full = items.map((item) => item.full);
	const fullCount = fittingCount(full, unnamed, room);
	if (fullCount > 0) return { text: listText(full, fullCount, unnamed), whole: true };
	const names = items.map((item) => item.name);
	const nameCount = fittingCount(names, unnamed, room);
	if (nameCount > 0) return { text: listText(names, nameCount, unnamed), whole: false };
	const rest = items.length - 1 + unnamed;
	const suffix = rest > 0 ? `, +${rest}` : "";
	return {
		text: `${truncateToWidth(names[0] ?? "", Math.max(1, room - visibleWidth(suffix)), "…")}${suffix}`,
		whole: false,
	};
}

function finishRow(row: string, pad: number): string {
	const padded = `${" ".repeat(pad)}${row}`;
	return process.env.NO_COLOR === undefined ? padded : stripTerminalSequences(padded);
}

/**
 * The one line a folded group of notices shows: what happened, counted (`2 subagents resumed`, `2 finished · 1 resumed`),
 * then, while folded, a dim ` — ` and the newest notice, and the expand key at the end when it fits. A resumed-only group
 * names its subagents and who woke each instead of the newest notice, and never prints task IDs: those are on the member
 * lines it expands to. Where the row is short, the detail is shortened first, then the expand key, then the count.
 */
export function renderNoticeGroupSummaryRow(
	group: NoticeGroupState,
	width: number,
	outputPad = 1,
	expanded = false,
): string[] {
	if (width < 1) return [];
	const pad = Math.max(0, Math.min(Math.floor(outputPad), Math.floor(width) - 1));
	const rightMargin = Math.floor(width) - pad > 10 ? 1 : 0;
	const contentWidth = Math.max(1, Math.floor(width) - pad - rightMargin);
	const glyph = theme.fg("muted", expanded ? "▾" : "▸");
	if (contentWidth < 2) return [finishRow(glyph, pad)];

	const room = contentWidth - 2;
	const { styledCounts, latestHeadline, resumedItems } = noticeGroupSummaryParts(group);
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

	const separator = theme.fg("dim", " — ");
	const detailRoom = (withHint: string) => room - countsWidth - visibleWidth(withHint) - visibleWidth(separator);
	let detail = "";
	if (!expanded && latestHeadline && detailRoom(hint) >= 8) {
		let fitted = truncateToWidth(latestHeadline, detailRoom(hint), "…");
		if (resumedItems?.length) {
			const unnamed = Math.max(0, group.counts.resumed - resumedItems.length);
			let list = fitResumedItems(resumedItems, unnamed, detailRoom(hint));
			// Who woke a subagent says more than the words of the expand key: give them its room first.
			if (!list.whole && hint === fullHint && compactHint) {
				const compact = fitResumedItems(resumedItems, unnamed, detailRoom(compactHint));
				if (compact.whole) {
					hint = compactHint;
					list = compact;
				}
			}
			fitted = list.text;
		}
		detail = `${separator}${theme.fg("muted", fitted)}`;
	}

	const bodyWidth = Math.max(0, room - visibleWidth(hint));
	const core = countsWidth > bodyWidth ? truncateToWidth(styledCounts, bodyWidth, "…") : `${styledCounts}${detail}`;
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
	private readonly getDefaultExpanded: (() => boolean) | undefined;

	constructor(options: { readonly defaultExpanded?: boolean; readonly getDefaultExpanded?: () => boolean } = {}) {
		this.defaultExpanded = options.defaultExpanded ?? false;
		this.getDefaultExpanded = options.getDefaultExpanded;
	}

	setDefaultExpanded(expanded: boolean): void {
		this.defaultExpanded = expanded;
	}

	private resolveDefaultExpanded(): boolean {
		return this.getDefaultExpanded ? this.getDefaultExpanded() : this.defaultExpanded;
	}

	append(
		message: CustomMessage<unknown>,
		sink: NoticeGroupRoleSink,
		handle?: object,
		initialExpanded?: boolean,
	): BurstNoticeClassification {
		let display = false;
		try {
			display = Boolean(message.display);
		} catch {
			this.break();
			sink(STANDALONE, undefined);
			return { kind: "attention", reason: "classification-error" };
		}
		if (!display) return { kind: "other" };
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
			const group: NoticeGroupState = {
				counts,
				total: 2,
				latestHeadline: summary.headline,
				groupExpanded: initialExpanded ?? this.resolveDefaultExpanded(),
				collapseEpoch: 0,
				version: 1,
			};
			countMember(group, first.summary);
			group.latestHeadline = countMember(group, summary);
			const headRole: NoticeGroupRole = { kind: "head", group, member: first.summary };
			const hiddenRole: NoticeGroupRole = { kind: "hidden", group, member: summary };
			first.sink(headRole, first.handle);
			sink(hiddenRole, first.handle);
			this.activeHead = { group, member: first.summary, sink: first.sink, handle: first.handle };
			return classification;
		}

		const active = this.activeHead!;
		active.group.total += 1;
		active.group.latestHeadline = countMember(active.group, summary);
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
