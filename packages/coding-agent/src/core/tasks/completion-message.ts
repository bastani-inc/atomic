import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTaskHost } from "./agent-adapter.js";
import type { TaskCompletionMessage } from "./child-command-owner.js";
import { COMMAND_DETAIL_TAIL_BYTES, type OmissionSpan, readTaskOutputTail } from "./command-output.js";
import {
	completionTitleText,
	formatTaskCompletion,
	TASK_COMPLETION_MESSAGE_TYPE,
	type TaskCompletionEnvelope,
	type TaskCompletionNotice,
	taskCompletionNotice,
	taskNoticeLine,
} from "./completion.js";
import { SPOOL_SUFFIX_PATTERN } from "./completion-spool.js";
import type { TaskRecord } from "./contracts.js";
import { type RestoredCompletionCandidate, restoredBatchCompletionKey } from "./resume-selection.js";
import type { TaskLease } from "./supervisor.js";

export const COMMAND_OUTPUT_UNAVAILABLE = "Output unavailable";

export type CommandOutputExcerpt = { text: string; omissions: OmissionSpan[] };

/** Keep synthetic labels separate from identical text the command might have printed. */
export async function commandOutputExcerpt(
	host: AgentTaskHost,
	lease: TaskLease,
	task: TaskRecord,
): Promise<CommandOutputExcerpt> {
	try {
		const bytes = BigInt(task.output.byteCount);
		const start = bytes > BigInt(COMMAND_DETAIL_TAIL_BYTES) ? bytes - BigInt(COMMAND_DETAIL_TAIL_BYTES) : 0n;
		const prefix = start > 0n ? "[Earlier output omitted]\n" : "";
		const omissions = prefix ? [{ start: 0, end: prefix.length }] : [];
		const page = await readTaskOutputTail(
			host.ownerBinding.supervisor,
			lease,
			{
				start: String(start),
				maximumBytes: COMMAND_DETAIL_TAIL_BYTES,
			},
			(gap) => omissions.push({ start: prefix.length + gap.start, end: prefix.length + gap.end }),
		);
		if (page.ok) return { text: prefix + page.value.text, omissions };
	} catch {
		// A missing output never drops the notice.
	}
	return { text: COMMAND_OUTPUT_UNAVAILABLE, omissions: [] };
}

async function readOwnedSpoolTail(
	path: string,
	owner: number,
	noFollow: number,
	nonBlock: number,
	expectedIdentity: { readonly dev: string; readonly ino: string },
): Promise<CommandOutputExcerpt | undefined> {
	let file: Awaited<ReturnType<typeof open>>;
	try {
		file = await open(path, constants.O_RDONLY | noFollow | nonBlock, 0o600);
	} catch {
		return undefined;
	}
	try {
		const opened = await file.stat({ bigint: true });
		if (!opened.isFile() || opened.uid !== BigInt(owner) || (opened.mode & 0o077n) !== 0n) return undefined;
		if (String(opened.dev) !== expectedIdentity.dev || String(opened.ino) !== expectedIdentity.ino) return undefined;
		const size = Number(opened.size);
		if (!Number.isSafeInteger(size) || size <= 0) return undefined;
		const start = Math.max(0, size - COMMAND_DETAIL_TAIL_BYTES);
		const length = size - start;
		const bytes = Buffer.alloc(length);
		let totalRead = 0;
		while (totalRead < length) {
			const { bytesRead } = await file.read(bytes, totalRead, length - totalRead, start + totalRead);
			if (bytesRead === 0) break;
			totalRead += bytesRead;
		}
		let skip = 0;
		// A tail that starts inside a character starts after it.
		while (start > 0 && skip < Math.min(3, totalRead) && (bytes[skip]! & 0xc0) === 0x80) skip++;
		const text = bytes.toString("utf8", skip, totalRead);
		if (!text.trim()) return undefined;
		const omitted = start > 0 ? "[Earlier output omitted]\n" : "";
		return { text: omitted + text, omissions: omitted ? [{ start: 0, end: omitted.length }] : [] };
	} finally {
		await file.close();
	}
}

/**
 * The end of the output a background command wrote before a restart interrupted it, read ONLY from the exact private
 * spool file recorded with that command's fallback intent on this host (`spoolFile` with its 128-bit random nonce AND
 * exact kernel `(spoolDev, spoolIno)`). Legacy or unbound envelopes lacking full attempt provenance omit output rather
 * than scanning tmpdir by PID+taskId (which can repeat across process generations and leak another session's output).
 * Where file owners or no-follow/non-blocking opens are unavailable, as on Windows, no output is shown.
 */
export async function interruptedCommandOutput(
	envelope: TaskCompletionEnvelope,
): Promise<CommandOutputExcerpt | undefined> {
	const launcher = envelope.launcher;
	const spoolFile = envelope.spoolFile;
	const spoolDev = envelope.spoolDev;
	const spoolIno = envelope.spoolIno;
	if (
		envelope.interruptedByRestart !== true ||
		launcher === undefined ||
		launcher.host !== hostname() ||
		typeof spoolFile !== "string" ||
		spoolFile.length === 0 ||
		typeof spoolDev !== "string" ||
		!/^\d+$/.test(spoolDev) ||
		typeof spoolIno !== "string" ||
		!/^\d+$/.test(spoolIno)
	)
		return undefined;
	const owner = process.geteuid?.() ?? process.getuid?.();
	const noFollow = constants.O_NOFOLLOW;
	const nonBlock = constants.O_NONBLOCK;
	if (owner === undefined || typeof noFollow !== "number" || typeof nonBlock !== "number") return undefined;
	if (!Number.isSafeInteger(launcher.pid) || launcher.pid <= 0) return undefined;
	if (envelope.taskId.includes("/") || envelope.taskId.includes("\\") || envelope.taskId.includes("\0"))
		return undefined;
	if (spoolFile.includes("/") || spoolFile.includes("\\") || spoolFile.includes("\0")) return undefined;
	const prefix = `atomic-command-${launcher.pid}-${envelope.taskId}.`;
	if (!spoolFile.startsWith(prefix) || !SPOOL_SUFFIX_PATTERN.test(spoolFile.slice(prefix.length))) return undefined;
	try {
		return await readOwnedSpoolTail(join(tmpdir(), spoolFile), owner, noFollow, nonBlock, {
			dev: spoolDev,
			ino: spoolIno,
		});
	} catch {
		// A missing output never drops the notice.
		return undefined;
	}
}

/** The model-facing completion notice of a settled task, with its structured envelope in the details. */
export function taskCompletionMessage(
	envelope: TaskCompletionEnvelope,
	task:
		| (Pick<TaskRecord, "kind" | "title"> &
				Partial<
					Pick<TaskRecord, "agentName" | "model" | "thinking" | "requestedModel" | "metrics" | "launchOperationId">
				>)
		| undefined,
	output: string | CommandOutputExcerpt | undefined,
	/** The subagent's Intercom name, when its session names one. */
	intercomTarget?: string,
): TaskCompletionMessage {
	const text = typeof output === "object" ? output.text : output;
	const omissions = typeof output === "object" ? output.omissions : undefined;
	return {
		customType: TASK_COMPLETION_MESSAGE_TYPE,
		content: formatTaskCompletion(envelope, task, text, omissions, intercomTarget),
		details: { ...envelope, notification: taskCompletionNotice(envelope, task, text, omissions) },
		display: true,
	};
}

export interface PreparedRestoredSummaryItem {
	readonly candidate: RestoredCompletionCandidate;
	readonly content?: string;
}

/**
 * Formats multiple genuinely new restored completions (or any overflow beyond the resume bound) into ONE transcript
 * message. Carries `completionIds` for detailed items and `omittedThroughSeq` for overflow items so a crash between
 * saving this message and writing acknowledgements never displays it twice.
 */
export function formatBatchedRestoredCompletionMessage(options: {
	readonly ownSessionId: string;
	readonly detailed: readonly PreparedRestoredSummaryItem[];
	readonly omittedCount: number;
	readonly omittedIds?: readonly string[];
	readonly omittedThroughSeq: number | undefined;
	readonly omittedExcludedIds?: readonly string[];
	readonly lastCoveredSeq?: number;
}): TaskCompletionMessage {
	const { ownSessionId, detailed, omittedCount, omittedIds, omittedThroughSeq, omittedExcludedIds } = options;
	const total = detailed.length + omittedCount;
	const maxDetailedSeq = detailed.length > 0 ? detailed[detailed.length - 1]!.candidate.seq : 0;
	const lastCoveredSeq = Math.max(maxDetailedSeq, omittedThroughSeq ?? 0, options.lastCoveredSeq ?? 0);
	const batchKey = restoredBatchCompletionKey(ownSessionId, lastCoveredSeq);
	const completionIds = detailed.map((item) => item.candidate.completionId);

	const header = `Completed before resume (${total} ${total === 1 ? "task" : "tasks"}):`;
	const lines: string[] = [header];
	for (const item of detailed) {
		const summary = item.content ?? formatTaskCompletion(item.candidate.envelope);
		const firstLine = summary.split("\n")[0] ?? summary;
		const lineInfo = taskNoticeLine(item.candidate.envelope);
		const suffix =
			lineInfo.subject !== undefined && !firstLine.includes(lineInfo.subject)
				? ` — ${completionTitleText(lineInfo.subject)}`
				: "";
		lines.push(`- ${firstLine}${suffix} (${item.candidate.envelope.taskId})`);
	}
	if (omittedCount > 0) {
		lines.push(
			`… and ${omittedCount} earlier ${omittedCount === 1 ? "completion" : "completions"} omitted. Inspect retained output with /tasks.`,
		);
	}
	lines.push("", "Inspect retained output with /tasks.");

	const hasFailure = detailed.some((item) => item.candidate.envelope.result.kind === "failed");
	const hasCancelled = detailed.some((item) => item.candidate.envelope.result.kind === "cancelled");
	const status: TaskCompletionNotice["status"] = hasFailure ? "failed" : hasCancelled ? "cancelled" : "completed";
	const preview = lines.slice(1).join("\n").trim();
	const notification: TaskCompletionNotice = {
		title: header,
		preview,
		status,
		taskId: detailed[0]?.candidate.envelope.taskId ?? batchKey,
		line: {
			status: hasFailure ? "failure" : hasCancelled ? "stopped" : "success",
			label: "Resumed completions",
			outcome: `${total} ${total === 1 ? "task" : "tasks"}`,
		},
	};

	return {
		customType: TASK_COMPLETION_MESSAGE_TYPE,
		content: lines.join("\n"),
		details: {
			completionId: batchKey,
			completionIds,
			...(omittedIds !== undefined && omittedIds.length > 0 ? { omittedIds: [...omittedIds] } : {}),
			...(omittedIds === undefined && omittedThroughSeq !== undefined ? { omittedThroughSeq } : {}),
			...(omittedIds === undefined && omittedExcludedIds !== undefined && omittedExcludedIds.length > 0
				? { omittedExcludedIds: [...omittedExcludedIds] }
				: {}),
			recipientSessionId: ownSessionId,
			omittedCount,
			notification,
		},
		display: true,
	};
}
