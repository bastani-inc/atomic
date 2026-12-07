import type { TaskCompletionMessage } from "./child-command-owner.js";
import { taskOutcomeStatus } from "./command-output.js";
import {
	completionTitleText,
	TASK_COMPLETION_MESSAGE_TYPE,
	type TaskCompletionEnvelope,
	type TaskCompletionNotice,
	type TaskNoticeLine,
} from "./completion.js";

/**
 * Simultaneous own completion notices up to this count stay individual cards.
 * Bursts above it coalesce into one summary notice so large swarms do not flood the transcript or UI.
 */
export const LIVE_NOTICE_COALESCE_THRESHOLD = 5;

/** Maximum entries that include an excerpt inside one coalesced completion message. */
export const COALESCED_DETAILED_LIMIT = 10;

/** Maximum total entries listed by line before collapsing the rest into an omitted count. */
export const COALESCED_INDEX_LIMIT = 50;

/** Maximum characters of preview kept per detailed entry inside a coalesced batch. */
const DETAILED_PREVIEW_CHARS = 400;

export interface CoalesceableTaskCompletion {
	readonly envelope: TaskCompletionEnvelope;
	readonly message: TaskCompletionMessage;
}

function outcomeCounts(notices: readonly CoalesceableTaskCompletion[]): {
	readonly completed: number;
	readonly failed: number;
	readonly stopped: number;
} {
	let completed = 0;
	let failed = 0;
	let stopped = 0;
	for (const { envelope } of notices) {
		const outcome = taskOutcomeStatus(envelope.result, envelope.taskKind);
		if (outcome === "completed") completed += 1;
		else if (outcome === "failed") failed += 1;
		else stopped += 1;
	}
	return { completed, failed, stopped };
}

function breakdownText(counts: {
	readonly completed: number;
	readonly failed: number;
	readonly stopped: number;
}): string {
	const parts: string[] = [];
	if (counts.completed > 0) parts.push(`${counts.completed} completed`);
	if (counts.failed > 0) parts.push(`${counts.failed} failed`);
	if (counts.stopped > 0) parts.push(`${counts.stopped} stopped`);
	return parts.join(", ");
}

function notificationOf(item: CoalesceableTaskCompletion): TaskCompletionNotice | undefined {
	const raw = item.message.details.notification;
	if (raw === null || typeof raw !== "object") return undefined;
	return raw as TaskCompletionNotice;
}

function compactSummaryLine(item: CoalesceableTaskCompletion): string {
	const notice = notificationOf(item);
	const title = completionTitleText(notice?.title.split("\n")[0] ?? `Task ${item.envelope.taskId}`);
	return `- ${title} (Task: ${item.envelope.taskId})`;
}

function detailedSection(item: CoalesceableTaskCompletion): string {
	const notice = notificationOf(item);
	const header = compactSummaryLine(item);
	const rawPreview = notice?.preview.trim() ?? "";
	if (!rawPreview) return header;
	const excerpt =
		rawPreview.length > DETAILED_PREVIEW_CHARS
			? `${rawPreview.slice(0, DETAILED_PREVIEW_CHARS).trimEnd()}…`
			: rawPreview;
	return `${header}\n  ${excerpt.replace(/\r?\n/g, "\n  ")}`;
}

/**
 * Combines a burst of own task completion notices into one `task-completion` custom message carrying every member's
 * `completionId` in `details.completionIds` (for crash/restart idempotency) and bounded transcript and UI summaries.
 */
export function coalesceTaskCompletionMessages(notices: readonly CoalesceableTaskCompletion[]): TaskCompletionMessage {
	if (notices.length === 0) throw new Error("Cannot coalesce an empty completion batch");
	const first = notices[0]!;
	const counts = outcomeCounts(notices);
	const breakdown = breakdownText(counts);
	const heading = `${notices.length} background tasks finished (${breakdown}).`;
	const detailed = notices.slice(0, COALESCED_DETAILED_LIMIT).map(detailedSection);
	const indexed = notices.slice(COALESCED_DETAILED_LIMIT, COALESCED_INDEX_LIMIT).map(compactSummaryLine);
	const omitted = Math.max(0, notices.length - COALESCED_INDEX_LIMIT);

	const contentLines = [heading, "", ...detailed];
	if (indexed.length > 0) contentLines.push("", ...indexed);
	if (omitted > 0) {
		contentLines.push(
			"",
			`... and ${omitted} more completion${omitted === 1 ? "" : "s"} omitted. Inspect retained output with /tasks.`,
		);
	}
	contentLines.push("", "Inspect individual outputs and transcripts with /tasks.");

	const previewLines = notices.slice(0, COALESCED_INDEX_LIMIT).map(compactSummaryLine);
	if (omitted > 0) {
		previewLines.push(
			`... and ${omitted} more completion${omitted === 1 ? "" : "s"} omitted. Open /tasks for the rest.`,
		);
	}

	const status: TaskCompletionNotice["status"] =
		counts.failed > 0 ? "failed" : counts.completed > 0 ? "completed" : "cancelled";
	const lineStatus: TaskNoticeLine["status"] =
		counts.failed > 0 ? "failure" : counts.completed > 0 ? "success" : "stopped";
	const notification: TaskCompletionNotice = {
		title: heading,
		preview: previewLines.join("\n"),
		status,
		taskId: first.envelope.taskId,
		line: {
			status: lineStatus,
			label: `${notices.length} tasks`,
			outcome: `finished (${breakdown})`,
		},
	};
	const completionIds = notices.map((item) => item.envelope.completionId);

	return {
		customType: TASK_COMPLETION_MESSAGE_TYPE,
		content: contentLines.join("\n"),
		details: {
			...first.envelope,
			completionIds,
			batchCount: notices.length,
			notification,
		} as TaskCompletionMessage["details"] & {
			readonly completionIds: readonly string[];
			readonly batchCount: number;
		},
		display: true,
	};
}
