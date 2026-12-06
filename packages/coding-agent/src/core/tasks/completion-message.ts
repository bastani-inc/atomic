import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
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

/**
 * The end of the output a background command wrote before a restart interrupted it, read from the output file its
 * process left behind on this host; undefined when there is none, as when it never started or its file was cleaned up.
 * The temporary directory is shared: only a regular file this user owns, opened without following a link, is read, so
 * a link, a pipe or another user's file put in its place is never followed, waited on or shown. Where file owners cannot
 * be read, as on Windows, no output is shown.
 */
export async function interruptedCommandOutput(
	envelope: TaskCompletionEnvelope,
): Promise<CommandOutputExcerpt | undefined> {
	const launcher = envelope.launcher;
	if (envelope.interruptedByRestart !== true || launcher === undefined || launcher.host !== hostname())
		return undefined;
	try {
		const directory = tmpdir();
		const prefix = `atomic-command-${launcher.pid}-${envelope.taskId}.`;
		const name = (await readdir(directory)).find((candidate) => candidate.startsWith(prefix));
		if (name === undefined) return undefined;
		const path = join(directory, name);
		const listed = await lstat(path);
		const owner = process.getuid?.();
		if (owner === undefined || !listed.isFile() || listed.uid !== owner) return undefined;
		const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const opened = await file.stat();
			if (!opened.isFile() || opened.dev !== listed.dev || opened.ino !== listed.ino) return undefined;
			const { size } = opened;
			const start = Math.max(0, size - COMMAND_DETAIL_TAIL_BYTES);
			const bytes = Buffer.alloc(size - start);
			const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
			let skip = 0;
			// A tail that starts inside a character starts after it.
			while (start > 0 && skip < Math.min(3, bytesRead) && (bytes[skip]! & 0xc0) === 0x80) skip++;
			const text = bytes.toString("utf8", skip, bytesRead);
			if (!text.trim()) return undefined;
			const omitted = start > 0 ? "[Earlier output omitted]\n" : "";
			return { text: omitted + text, omissions: omitted ? [{ start: 0, end: omitted.length }] : [] };
		} finally {
			await file.close();
		}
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
