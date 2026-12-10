/**
 * Plain-language wording for shell task observations (`wait`) and cancellations (`kill`).
 *
 * One source of truth for two audiences: the model reads compact sentences in the tool result text, and the
 * transcript renders the same facts as a single status line. Structured data stays in the result `details`.
 */

import { TASK_MARKS, type TaskMark } from "../../modes/interactive/components/task-marks.ts";
import { hasErrorIdentity, type SerializedTypedError, serializeErrorCause } from "../error-contract.ts";
import { cancelReasonText } from "../tasks/cancel-reason.js";
import type {
	CancelError,
	CancelReceipt,
	Cleanup,
	Failure,
	OutputError,
	TaskResult,
	WaitError,
	WaitOutcome,
	WatchError,
} from "../tasks/contracts.js";
import { TaskEvictedError } from "../tasks/eviction-error.js";

export type TaskStatusTone = "success" | "error" | "warning" | "dim";

/**
 * One line of task state: `● completed · exit 0`. The mark is the one the agent panel and `/tasks` show the task's
 * state with; the mark and label alone carry the meaning without color, and `tone` colours the label.
 */
export interface TaskStatus {
	mark: TaskMark;
	tone: TaskStatusTone;
	label: string;
	detail?: string;
}

export const EMPTY_OUTPUT_TEXT = "(no output)";

function firstLine(text: string): string {
	return text.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
}

function withoutTrailingPeriods(text: string): string {
	let end = text.length;
	while (end > 0 && (text[end - 1] === "." || /\s/.test(text[end - 1] ?? ""))) end--;
	return text.slice(0, end);
}

/** The message of a failure, unless it only repeats the failure code. */
function informativeMessage(code: string, message: string): string | undefined {
	const line = firstLine(message);
	return line && line !== code ? line : undefined;
}

function withDetail(status: Omit<TaskStatus, "detail">, detail: string | undefined): TaskStatus {
	return detail === undefined ? status : { ...status, detail };
}

export function taskResultStatus(result: TaskResult): TaskStatus {
	switch (result.kind) {
		case "completed":
			if (result.exitCode === 0)
				return { mark: TASK_MARKS.done, tone: "success", label: "completed", detail: "exit 0" };
			if (result.exitCode === undefined)
				return { mark: TASK_MARKS.failed, tone: "error", label: "ended without an exit code" };
			return { mark: TASK_MARKS.failed, tone: "error", label: `exited ${result.exitCode}` };
		case "failed":
			return withDetail(
				{ mark: TASK_MARKS.failed, tone: "error", label: "failed" },
				informativeMessage(result.code, result.message),
			);
		case "cancelled":
			return withDetail(
				{ mark: TASK_MARKS.stopped, tone: "dim", label: "cancelled" },
				result.cause === "user" ? undefined : cancelReasonText(result),
			);
	}
}

/** What happened to a task, as a verb phrase that follows its subject: `exited with code 1`. */
function taskResultPhrase(result: TaskResult): string {
	switch (result.kind) {
		case "completed":
			if (result.exitCode === 0) return "completed with exit code 0";
			if (result.exitCode === undefined) return "ended without an exit code";
			return `exited with code ${result.exitCode}`;
		case "failed": {
			const message = informativeMessage(result.code, result.message);
			const reason = message === undefined ? undefined : withoutTrailingPeriods(message);
			return `failed (${result.code})${reason ? `: ${reason}` : ""}${result.exitCode === undefined ? "" : ` (exit code ${result.exitCode})`}`;
		}
		case "cancelled":
			return `was cancelled (${cancelReasonText(result)})`;
	}
}

/** Status line for a `wait` result. `hasOutput` says whether any output is shown below it. */
export function waitStatus(observation: WaitOutcome, hasOutput: boolean, queued?: CommandQueuedPlace): TaskStatus {
	if (observation.kind === "settled") return taskResultStatus(observation.result);
	if (queued) return { mark: TASK_MARKS.shell, tone: "warning", label: "queued for a command slot" };
	return withDetail(
		{ mark: TASK_MARKS.shell, tone: "warning", label: "still running" },
		hasOutput ? "showing output so far" : undefined,
	);
}

/** Where a command that waits for a free shell-command slot stands. */
export interface CommandQueuedPlace {
	/** Commands of the same session ahead of it. */
	readonly ahead: number;
	/** Shell commands starting now, across the process: each holds a slot only while it starts. */
	readonly running: number;
	/** Shell commands this session is starting now. */
	readonly sessionRunning: number;
	readonly limits: {
		readonly total: number;
		readonly perSession: number;
		readonly totalSource: "setting" | "machine";
		readonly perSessionSource: "setting" | "default";
	};
}

/** Why a queued command has not started, and what starts it: the end of `Task … is queued: …` and its receipt. */
export function queuedReason(place: CommandQueuedPlace): string {
	const { limits } = place;
	const full =
		place.running >= limits.total
			? `${place.running} shell command${place.running === 1 ? " is" : "s are"} starting, the most Atomic starts at once (${
					limits.totalSource === "setting"
						? "set by tasks.maxShellCommands"
						: "sized for this machine; tasks.maxShellCommands changes it"
				})`
			: `this session is already starting ${place.sessionRunning} shell command${place.sessionRunning === 1 ? "" : "s"}, the most one session starts at once (${
					limits.perSessionSource === "setting"
						? "set by tasks.maxShellCommandsPerSession"
						: `half of the ${limits.total} Atomic starts; tasks.maxShellCommandsPerSession changes it`
				})`;
	const earlier =
		place.ahead === 0 ? "" : `, after ${place.ahead} earlier command${place.ahead === 1 ? "" : "s"} of this session`;
	return `${full}. It starts by itself as soon as one of them has started${earlier}; kill stops it before it starts.`;
}

function waitSentence(observation: WaitOutcome, queued: CommandQueuedPlace | undefined): string {
	if (observation.kind === "yielded" && queued) return `Task ${observation.taskId} is queued: ${queuedReason(queued)}`;
	if (observation.kind === "yielded")
		return `Task ${observation.taskId} is still running (yielded: ${observation.reason}).`;
	return `Task ${observation.taskId} ${taskResultPhrase(observation.result)}.`;
}

export interface WaitResultTail {
	observation: WaitOutcome;
	truncated: boolean;
	fullOutputPath?: string;
	/** The command still waits for a free shell-command slot. */
	queued?: CommandQueuedPlace;
}

/**
 * Everything the model reads after a wait's output: the truncation marker, one sentence with the task's state and
 * exit code, and the path of the full output when it was truncated. The renderer strips the same tail.
 */
export function waitResultTail({ observation, truncated, fullOutputPath, queued }: WaitResultTail): string {
	return `${truncated ? "\n[Output truncated.]" : ""}\n\n${waitSentence(observation, queued)}${fullOutputPath ? `\nFull output: ${fullOutputPath}` : ""}`;
}

function cleanupSentence(cleanup: Cleanup): string {
	if (cleanup.kind !== "failed" && cleanup.kind !== "quarantined") return `Cleanup: ${cleanup.kind}.`;
	const resources = cleanup.resources.map(
		(entry) => `${entry.resource} (${entry.code}): ${withoutTrailingPeriods(firstLine(entry.message))}`,
	);
	return `Cleanup ${cleanup.kind === "failed" ? "failed" : "quarantined, still being confirmed"}: ${resources.join("; ")}.`;
}

/** Model-facing text of a `kill` result. The receipt itself stays in the result details. */
export function cancelReceiptSentence(receipt: CancelReceipt): string {
	const { taskId, execution } = receipt;
	let lead: string;
	if (execution.kind === "settled") {
		const phrase = taskResultPhrase(execution.result);
		lead =
			receipt.decision === "already-settled"
				? `Task ${taskId} had already finished; nothing to stop. It ${phrase}.`
				: `Task ${taskId} ${phrase}.`;
	} else if (execution.kind === "cancelling") {
		lead = `Cancellation requested for task ${taskId}; it has not stopped yet.`;
	} else {
		lead = `Cancellation requested for task ${taskId}; it is still ${execution.kind}.`;
	}
	return `${lead} ${cleanupSentence(receipt.cleanup)}`;
}

/** Status line for a `kill` result, describing the task rather than the request. */
export function cancelReceiptStatus(receipt: CancelReceipt): TaskStatus {
	const { execution } = receipt;
	if (execution.kind === "settled") {
		const status = taskResultStatus(execution.result);
		return receipt.decision === "already-settled" ? { ...status, label: `already ${status.label}` } : status;
	}
	return {
		mark:
			execution.kind === "cancelling"
				? TASK_MARKS.stopping
				: execution.kind === "queued"
					? TASK_MARKS.queued
					: TASK_MARKS.shell,
		tone: "warning",
		label: execution.kind === "cancelling" ? "stopping" : `still ${execution.kind}`,
		detail: "cancellation requested",
	};
}

/** The first resource that could not be cleaned up, for a status line; undefined when cleanup did not fail. */
export function cleanupFailureSummary(cleanup: Cleanup): string | undefined {
	if (cleanup.kind !== "failed") return undefined;
	const [first, ...rest] = cleanup.resources;
	if (!first) return undefined;
	const message = informativeMessage(first.code, first.message);
	return `${first.resource}${message ? `: ${message}` : ""}${rest.length ? ` (+${rest.length} more)` : ""}`;
}

export type TaskToolFailureCode = WaitError["code"] | CancelError["code"] | OutputError["code"] | WatchError["code"];

interface TaskErrorCopy {
	/** Names the id and what went wrong; `detail` is the supervisor's message when it says more than the code. */
	headline: (taskId: string, detail: string | undefined) => string;
	/** The next step. Shown in the transcript only, not sent to the model. */
	hint?: string;
}

const TASKS_HINT = "Run /tasks to check on it.";

const TASK_ERROR_COPY: Record<TaskToolFailureCode, TaskErrorCopy> = {
	UnknownTask: {
		headline: (taskId) => `No background task "${taskId}" in this session`,
		hint: "It may have finished and been cleaned up, or belong to another session. Run /tasks to see current tasks.",
	},
	ScopeMismatch: {
		headline: (taskId) => `Task "${taskId}" belongs to another session`,
		hint: "Run /tasks to see the tasks in this session.",
	},
	TaskEvicted: {
		headline: (taskId) => `Task "${taskId}" finished and is no longer kept in this session`,
		hint: "Only the most recently finished tasks are kept. Its result is where the conversation reported it.",
	},
	OwnerClosed: {
		headline: () => "This session's background tasks are closed",
		hint: "Run the command again to start a new task.",
	},
	EnvironmentClosing: { headline: () => "Atomic is shutting down" },
	ObserverCancelled: { headline: (taskId) => `Stopped waiting for task "${taskId}"`, hint: TASKS_HINT },
	OutputUnavailable: {
		headline: (taskId) => `Output for task "${taskId}" is no longer available`,
		hint: "Run /tasks to check on the task.",
	},
	CleanupFailed: {
		headline: (taskId, detail) => `Could not stop task "${taskId}"${detail ? `: ${detail}` : ""}`,
		hint: "Run /tasks to check whether it is still running.",
	},
	StaleGeneration: { headline: () => "The task list changed while it was being read", hint: "Try again." },
};

function isTaskToolFailureCode(code: string): code is TaskToolFailureCode {
	return Object.hasOwn(TASK_ERROR_COPY, code);
}

const TASK_TOOL_ERROR_NAME = "TaskToolError";
const TASK_TOOL_ERROR_NAMES: ReadonlySet<string> = new Set([TASK_TOOL_ERROR_NAME]);
const TASK_TOOL_FAILURE_CODES: ReadonlySet<string> = new Set(Object.keys(TASK_ERROR_COPY));

/** The facts a {@link TaskToolError} carries. */
export interface TaskToolErrorFields {
	/** The id the call named. */
	readonly taskId: string;
}

/** A {@link TaskToolError} as it crosses a process boundary or a detached `wait` reports it in `details.error`. */
export interface SerializedTaskToolError extends SerializedTypedError {
	code: TaskToolFailureCode;
	fields: { taskId: string };
}

/**
 * A task failure on the `wait`/`kill` path. The message is `<Code>: <plain-language headline naming the task>`;
 * callers that branch on the failure read `code` instead of parsing it. An evicted task's failure has a
 * {@link TaskEvictedError} as its `cause`. Only `StaleGeneration` is retryable.
 */
export class TaskToolError extends Error {
	override readonly name = TASK_TOOL_ERROR_NAME;
	readonly code: TaskToolFailureCode;
	readonly hint?: string;
	readonly retryable: boolean;
	readonly fields: TaskToolErrorFields;
	readonly taskId: string;

	constructor(failure: Failure<TaskToolFailureCode>, taskId: string) {
		const copy = TASK_ERROR_COPY[failure.code];
		super(
			`${failure.code}: ${copy.headline(taskId, informativeMessage(failure.code, failure.message))}`,
			failure.code === "TaskEvicted" ? { cause: new TaskEvictedError({ taskId }) } : undefined,
		);
		this.code = failure.code;
		this.hint = copy.hint;
		this.retryable = failure.code === "StaleGeneration";
		this.fields = { taskId };
		this.taskId = taskId;
	}

	/** The failure as data, for a result that reports it: a detached `wait` of a task that is gone carries it. */
	toJSON(): SerializedTaskToolError {
		const cause = serializeErrorCause(this.cause);
		return {
			name: this.name,
			code: this.code,
			message: this.message,
			...(this.hint === undefined ? {} : { hint: this.hint }),
			retryable: this.retryable,
			fields: { taskId: this.taskId },
			...(cause === undefined ? {} : { cause }),
		};
	}
}

/** True for a {@link TaskToolError}, also one from another realm or process that kept its `name` and `code`. */
export function isTaskToolError(error: unknown): error is TaskToolError {
	return error instanceof TaskToolError || hasErrorIdentity(error, TASK_TOOL_ERROR_NAMES, TASK_TOOL_FAILURE_CODES);
}

/**
 * Rebuilds a {@link TaskToolError} from its serialized form, such as a detached `wait`'s `details.error` read back
 * from a saved session. An evicted task's error gets its {@link TaskEvictedError} cause back. A copy without a known
 * `code` or a string `fields.taskId` gives undefined.
 */
export function rehydrateTaskToolError(value: unknown): TaskToolError | undefined {
	if (!isTaskToolError(value)) return undefined;
	const { fields, message } = value as { readonly fields?: { readonly taskId?: unknown }; readonly message?: unknown };
	const taskId = fields?.taskId;
	if (typeof taskId !== "string") return undefined;
	const error = new TaskToolError({ code: value.code, message: "" }, taskId);
	if (typeof message === "string") Object.defineProperty(error, "message", { value: message });
	return error;
}

export interface TaskErrorPresentation {
	headline: string;
	hint?: string;
}

/** How the transcript presents the text of a thrown {@link TaskToolError}; undefined for any other error text. */
export function presentTaskError(text: string, taskId: string | undefined): TaskErrorPresentation | undefined {
	const match = /^(\w+): ([^\n]*)$/.exec(text.trim());
	if (!match) return undefined;
	const [, code, rest] = match;
	if (code === undefined || rest === undefined || !isTaskToolFailureCode(code)) return undefined;
	const copy = TASK_ERROR_COPY[code];
	// Sessions saved before the message was plain language hold only the code, repeated as the message.
	const headline = rest === code && taskId ? copy.headline(taskId, undefined) : rest;
	return copy.hint ? { headline, hint: copy.hint } : { headline };
}
