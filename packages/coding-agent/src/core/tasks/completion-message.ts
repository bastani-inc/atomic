import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTaskHost } from "./agent-adapter.js";
import type { TaskCompletionMessage } from "./child-command-owner.js";
import { COMMAND_DETAIL_TAIL_BYTES, type OmissionSpan, readTaskOutputTail } from "./command-output.js";
import {
	formatTaskCompletion,
	TASK_COMPLETION_MESSAGE_TYPE,
	type TaskCompletionEnvelope,
	taskCompletionNotice,
} from "./completion.js";
import type { TaskRecord } from "./contracts.js";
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

const SPOOL_SUFFIX_PATTERN = /^\d+-[0-9a-f]+$/u;

async function readOwnedSpoolTail(
	path: string,
	owner: number,
	noFollow: number,
	nonBlock: number,
): Promise<CommandOutputExcerpt | undefined> {
	let file: Awaited<ReturnType<typeof open>>;
	try {
		file = await open(path, constants.O_RDONLY | noFollow | nonBlock, 0o600);
	} catch {
		return undefined;
	}
	try {
		const opened = await file.stat();
		if (!opened.isFile() || opened.uid !== owner || (opened.mode & 0o077) !== 0) return undefined;
		const { size } = opened;
		if (size <= 0) return undefined;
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
 * The end of the output a background command wrote before a restart interrupted it, read from the output file its
 * process left behind on this host; undefined when there is none, as when it never started or its file was cleaned up.
 * The temporary directory is shared: each matching candidate is opened directly without following links or blocking on
 * pipes, and only a private (0600) regular file this user owns is read through that open handle. Where file owners or
 * no-follow/non-blocking opens are unavailable, as on Windows, no output is shown.
 */
export async function interruptedCommandOutput(
	envelope: TaskCompletionEnvelope,
): Promise<CommandOutputExcerpt | undefined> {
	const launcher = envelope.launcher;
	if (envelope.interruptedByRestart !== true || launcher === undefined || launcher.host !== hostname())
		return undefined;
	const owner = process.geteuid?.() ?? process.getuid?.();
	const noFollow = constants.O_NOFOLLOW;
	const nonBlock = constants.O_NONBLOCK;
	if (owner === undefined || typeof noFollow !== "number" || typeof nonBlock !== "number") return undefined;
	if (!Number.isSafeInteger(launcher.pid) || launcher.pid < 0) return undefined;
	if (envelope.taskId.includes("/") || envelope.taskId.includes("\\") || envelope.taskId.includes("\0"))
		return undefined;
	try {
		const directory = tmpdir();
		const prefix = `atomic-command-${launcher.pid}-${envelope.taskId}.`;
		const candidates = (await readdir(directory)).filter(
			(candidate) => candidate.startsWith(prefix) && SPOOL_SUFFIX_PATTERN.test(candidate.slice(prefix.length)),
		);
		for (const name of candidates) {
			const excerpt = await readOwnedSpoolTail(join(directory, name), owner, noFollow, nonBlock);
			if (excerpt !== undefined) return excerpt;
		}
		return undefined;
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
