import { type LongTimeout, setLongTimeout, setLongTimeoutAt } from "@bastani/atomic-timers";
import { graphemeAt } from "../../utils/terminal-text.ts";
import { splitFallbackModel } from "../fallback-models.ts";
import { formatModelLabel, formatModelReferenceLabel } from "../model-label.ts";
import type { SessionManager } from "../session-manager.ts";
import type { SessionOpenMarker } from "../storage/session/types.js";
import { cancelReasonText, formatTimeoutSeconds } from "./cancel-reason.js";
import { type OmissionSpan, taskOutcomeStatus } from "./command-output.js";
import type { OwnerId, Sequence, SettlementReceipt, TaskId, TaskRecord, TaskResult } from "./contracts.js";
import {
	isOwnRestorableEnvelope,
	type OmittedCompletionRange,
	RESTORED_COMPLETION_MAX_AGE_MS,
	RESTORED_COMPLETION_MAX_DETAILED,
	RESTORED_SUMMARY_EXACT_OMITTED_LIMIT,
	type RestoredCompletionCandidate,
	selectRestoredCompletions,
} from "./resume-selection.js";
import { taskStoppedForResume } from "./task-resumer.ts";

export const TASK_COMPLETION_MESSAGE_TYPE = "task-completion";
export type TaskCompletionEnvelope = {
	completionId: string;
	ownerId: OwnerId;
	taskId: TaskId;
	terminalSequence: Sequence;
	result: TaskResult;
	display: false;
	/**
	 * Whether the settled task was a shell or a subagent, saved with the intent so a notice replayed after a restart,
	 * when the task record is gone, still words a pause correctly. Intents saved by earlier versions lack it.
	 */
	taskKind?: TaskRecord["kind"];
	/**
	 * An earlier version recorded that a restart interrupted the task and its output was not retained.
	 */
	interruptedByRestart?: true;
	/**
	 * The subagent session that launched the task in this owner, which alone receives its notice. Absent for the
	 * owner's own tasks, whose notices this session receives. Intents saved by earlier versions lack it.
	 */
	launchedBy?: string;
	/**
	 * The session whose task owner ran the task `launchedBy` launched there, which alone delivers its notice: saved with
	 * the intents kept in that subagent's session, which another session's owner may also have run its tasks in.
	 */
	launchedIn?: string;
	/** How long a command ran, from its launch to its settlement; its notice line shows it. */
	elapsedMs?: number;
	/** The command's title, saved where no task record can give it: with the notice of a command a restart interrupted. */
	title?: string;
	/**
	 * Saved while a background command runs: the process that runs it. This intent is then its notice should that
	 * process end before the command settles; the command's own intent names it in `fallbackId` and replaces it.
	 */
	launcher?: SessionOpenMarker;
	/** The interrupted-by-a-restart intent this command's own intent replaces, saved or not. */
	fallbackId?: string;
	/** Owning recipient session id that may admit this completion; isolates `--fork` copies from parent intents. */
	recipientSessionId?: string;
	/** Attempt-bound private spool basename (`atomic-command-<pid>-<taskId>.<ts>-<32hex>`) for interrupted commands. */
	spoolFile?: string;
	/** Device id of the bound private spool file on POSIX (decimal string for 64-bit precision). */
	spoolDev?: string;
	/** Inode number of the bound private spool file on POSIX (decimal string for 64-bit precision). */
	spoolIno?: string;
};

/**
 * The completion id of the notice a background command gets when the process that runs it, named by its session marker
 * token, ends before the command settles. Task ids restart with each process; the token tells the processes apart.
 */
export function interruptedCommandCompletionId(processToken: string, ownerId: OwnerId, taskId: TaskId): string {
	return `restart-interrupted:${processToken}:${ownerId}:${taskId}`;
}

/** The structured delivery identity of a settled task's completion notice. */
export function taskCompletionEnvelope(
	ownerId: OwnerId,
	receipt: SettlementReceipt,
	taskKind?: TaskRecord["kind"],
): TaskCompletionEnvelope {
	return {
		completionId: receipt.completionId,
		ownerId,
		taskId: receipt.taskId,
		terminalSequence: receipt.cursor.sequence,
		result: receipt.result,
		display: false,
		...(taskKind === undefined ? {} : { taskKind }),
		...(receipt.launchedBy === undefined ? {} : { launchedBy: receipt.launchedBy }),
		...(receipt.elapsedMs === undefined ? {} : { elapsedMs: receipt.elapsedMs }),
	};
}

/**
 * The one notice line a finished task shows in the transcript: what it is, its name, how it ended and how long it ran.
 * Status reads as the line's marker, the agent panel's mark for the state: success ●, failure ✗, stopped ◯ in the error
 * colour, waiting ◌ (a subagent released while it waits, which wakes by itself). `warning` is a task its execution
 * timeout stopped and `paused` a subagent paused or quit until it is resumed: both are stopped, and show the stopped ◯.
 */
export type TaskNoticeLine = {
	status: "success" | "failure" | "stopped" | "warning" | "paused" | "waiting";
	/** `Background command`, `Agent` or `Task`. */
	label: string;
	/** The task's description or command, quoted on the line. */
	subject?: string;
	/** `completed (exit code 0)`, `finished`, `failed (exit code 1)`, `was stopped`. */
	outcome: string;
	elapsedMs?: number;
};

export type TaskCompletionNotice = {
	title: string;
	preview: string;
	status: "completed" | "failed" | "cancelled";
	taskId: string;
	taskKind?: TaskRecord["kind"];
	agentName?: string;
	model?: string;
	thinking?: string;
	/** The model the launch asked for, when the task records one. */
	requestedModel?: string;
	/** The notice's line; notices saved by earlier versions lack it and show their title. */
	line?: TaskNoticeLine;
	/**
	 * The id the notice's resume call names, for a subagent that stays resumable; the expanded card shows it. Notices
	 * saved by earlier versions lack it.
	 */
	resumeId?: string;
};

export function completionTitleText(text: string): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

/** The description after `: ` in a saved title: at most 240 UTF-16 code units, with controls folded to spaces. */
export function completionTitleDescription(text: string): string {
	return completionTitleText(text.slice(0, 240));
}

function savedSubject(title: string): string {
	return completionTitleText(title).slice(0, 240);
}

/** The line of a finished task's notice: what it is, its name, how it ended, and how long it ran. */
export function taskNoticeLine(
	envelope: Pick<TaskCompletionEnvelope, "result" | "taskKind" | "elapsedMs" | "interruptedByRestart" | "title">,
	task?: Partial<Pick<TaskRecord, "kind" | "title" | "metrics">>,
): TaskNoticeLine {
	const kind = task?.kind ?? envelope.taskKind;
	const result = envelope.result;
	const title = task?.title ?? envelope.title;
	const subject = title ? savedSubject(title) : undefined;
	const facts = {
		...(subject ? { subject } : {}),
		...((task?.metrics?.elapsedMs ?? envelope.elapsedMs) === undefined
			? {}
			: { elapsedMs: task?.metrics?.elapsedMs ?? envelope.elapsedMs }),
	};
	const label = kind === "agent" ? "Agent" : kind === "command" ? "Background command" : "Task";
	const unknownCommandExit = kind === "command" && result.kind === "completed" && result.exitCode === undefined;
	const exitCode =
		result.kind !== "cancelled" && result.exitCode !== undefined
			? ` (exit code ${result.exitCode})`
			: unknownCommandExit
				? " (exit status unknown)"
				: "";
	// A command that exits non-zero or without an exit code completed, and failed.
	if (result.kind !== "cancelled" && taskOutcomeStatus(result, kind) === "completed")
		return { status: "success", label, outcome: kind === "agent" ? "finished" : `completed${exitCode}`, ...facts };
	if (result.kind !== "cancelled") return { status: "failure", label, outcome: `failed${exitCode}`, ...facts };
	const waitingOn = releasedWaitingOn(result);
	// Released while it waits, it is not paused: it wakes by itself, and every view marks it as waiting (#5489).
	if (waitingOn !== undefined) return { status: "waiting", label, outcome: `is waiting on ${waitingOn}`, ...facts };
	if (envelope.interruptedByRestart === true)
		return { status: "stopped", label, outcome: "was interrupted by a restart", ...facts };
	if (result.cause === "pause" && kind !== "agent")
		return { status: "stopped", label, outcome: "was interrupted by a pause", ...facts };
	if (kind === "agent" && isResumableStop(result))
		return {
			status: "paused",
			label,
			outcome:
				result.cause === "quit"
					? result.reload
						? "quit by /reload · awaiting resume"
						: "quit · awaiting resume"
					: "paused · awaiting resume",
			...facts,
		};
	// A shell is stopped with kill, which the agent calls as well as the user, or from /tasks: its line names neither.
	if (result.cause === "user" && kind === "command")
		return { status: "stopped", label, outcome: "was stopped", ...facts };
	if (result.cause === "user")
		return { status: "stopped", label: "Task", outcome: "was stopped by the user", ...facts };
	if (result.cause === "execution-timeout")
		return { status: "warning", label, outcome: cancelReasonText(result), ...facts };
	const reason = result.cause === "owner-close" ? cancelReasonText(result) : undefined;
	return {
		status: "stopped",
		label,
		outcome: reason === undefined ? "was stopped" : `was stopped (${reason})`,
		...facts,
	};
}

/**
 * The model-facing line saying an agent ran on another model than its launch asked for, or undefined when it ran on
 * that model, at any effort, or either is unknown. Task records name the model without its effort, which `thinking`
 * carries; both models read as their raw ID and level, like every model label (#4269).
 */
export function ranOnModelLine(
	task?: Partial<Pick<TaskRecord, "kind" | "model" | "thinking" | "requestedModel">>,
): string | undefined {
	if (task?.kind !== "agent" || task.model === undefined || task.requestedModel === undefined) return undefined;
	const requested = splitFallbackModel(task.requestedModel).modelId;
	const sameModel = requested.includes("/") ? requested === task.model : task.model.endsWith(`/${requested}`);
	if (sameModel) return undefined;
	const ranOn = formatModelLabel(task.model, { thinkingLevel: task.thinking });
	return `Model: ran on ${ranOn}, not the requested ${formatModelReferenceLabel(task.requestedModel)}.`;
}

const EXCERPT_LIMIT = 8000;

/** Keep the longest prefix or suffix that fits without bisecting a grapheme or a synthetic omission label. */
function completionExcerpt(
	text: string,
	side: "head" | "tail",
	omissions?: readonly OmissionSpan[],
	outputOffset = 0,
): string {
	if (text.length <= EXCERPT_LIMIT) return text;
	const tail = side === "tail";
	// A subagent's answer can be much longer than the excerpt. The head boundary needs only the next code point.
	const sample = tail ? text : text.slice(0, EXCERPT_LIMIT + 2);
	const cluster = graphemeAt(sample, tail ? text.length - EXCERPT_LIMIT - 1 : EXCERPT_LIMIT)!;
	let cut = tail ? cluster.index + cluster.segment.length : cluster.index;
	const span = omissions?.find(({ start, end }) => start < cut - outputOffset && cut - outputOffset < end);
	if (span) {
		// A gap label starts with a newline, which may share a grapheme with a preceding carriage return.
		cut = tail ? outputOffset + span.end : graphemeAt(text, outputOffset + span.start)!.index;
	}
	return tail ? text.slice(cut) : text.slice(0, cut);
}

export function taskCompletionNotice(
	envelope: TaskCompletionEnvelope,
	task?: Pick<TaskRecord, "kind" | "title" | "agentName" | "model" | "thinking"> &
		Partial<Pick<TaskRecord, "requestedModel" | "metrics" | "launchOperationId">>,
	output?: string,
	omissions?: readonly OmissionSpan[],
): TaskCompletionNotice {
	const kind = task?.kind ?? envelope.taskKind;
	const exitCode = kind === "command" && envelope.result.kind !== "cancelled" ? envelope.result.exitCode : undefined;
	const preview = [envelope.result.kind === "failed" ? envelope.result.message : "", output ?? ""]
		.filter(Boolean)
		.join("\n");
	const resumable = noticeResumeId(envelope, task);
	return {
		title:
			formatTaskCompletion(envelope, task).split("\n")[0] + (exitCode === undefined ? "" : ` · exit ${exitCode}`),
		preview:
			kind === "command"
				? completionExcerpt(preview, "tail", omissions, preview.length - (output?.length ?? 0))
				: completionExcerpt(preview, "head"),
		status: taskOutcomeStatus(envelope.result, kind),
		taskId: envelope.taskId,
		...(kind === undefined ? {} : { taskKind: kind }),
		...(task?.kind === "agent" && task.agentName !== undefined ? { agentName: task.agentName } : {}),
		...(task?.kind === "agent" && task.model !== undefined ? { model: task.model } : {}),
		...(task?.kind === "agent" && task.thinking !== undefined ? { thinking: task.thinking } : {}),
		...(task?.kind === "agent" && task.requestedModel !== undefined ? { requestedModel: task.requestedModel } : {}),
		line: taskNoticeLine(envelope, task),
		...(resumable === undefined ? {} : { resumeId: resumable }),
	};
}

/** A stop that leaves an agent paused and awaiting resume rather than ended. A release is not one (#5031). */
export function isResumableStop(result: TaskResult): result is Extract<TaskResult, { kind: "cancelled" }> & {
	cause: "pause" | "quit";
} {
	return (
		result.kind === "cancelled" &&
		result.released === undefined &&
		(result.cause === "pause" || result.cause === "quit")
	);
}

/**
 * What an agent released while it waited waits on (#5031): it was not paused, and it wakes by itself when one of those
 * calls finishes. Undefined for any other result.
 */
export function releasedWaitingOn(result: TaskResult): string | undefined {
	if (result.kind !== "cancelled" || result.released === undefined) return undefined;
	return result.released.waitingOn.map((call) => `${call.toolName} (${call.toolCallId})`).join(", ") || "a tool call";
}

/** The subagent a task is an attempt of: its launch operation without the `:resume:<id>` a woken or resumed attempt adds. */
export function childOfAttempt(task: Pick<TaskRecord, "launchOperationId">): string {
	const operation = task.launchOperationId;
	const suffix = operation.indexOf(":resume:");
	return suffix > 0 ? operation.slice(0, suffix) : operation;
}

/**
 * The subagent `task` is an attempt of, or `undefined` for an agent record that names no launch operation (a task
 * view's own record, or one saved before records carried it): such a record is its own subagent, with no other attempts.
 */
function attemptChild(task: TaskRecord): string | undefined {
	return typeof task.launchOperationId === "string" ? childOfAttempt(task) : undefined;
}

const EMPTY_ATTEMPTED: ReadonlySet<string> = new Set();

const NONE_SUPERSEDED: ReadonlySet<TaskId> = new Set();

/**
 * The released attempts in `tasks` whose subagent has a later attempt there: it woke (or was resumed) and that attempt
 * is the subagent now. Such an attempt waits on nothing any more, so views list the later attempt instead of it.
 */
export function supersededReleasedAttempts(tasks: readonly TaskRecord[]): ReadonlySet<TaskId> {
	return supersededAttempts(
		tasks,
		(task) => task.execution.kind === "settled" && releasedWaitingOn(task.execution.result) !== undefined,
	);
}

/**
 * The settled attempts in `tasks` whose subagent has a later attempt there: a resumed or woken subagent is its latest
 * attempt. The agent panel, a chat's task footer and /tasks list only that one, so a resumed subagent stays one row.
 */
export function supersededSettledAttempts(tasks: readonly TaskRecord[]): ReadonlySet<TaskId> {
	return supersededAttempts(tasks, (task) => task.execution.kind === "settled");
}

/** The subagent attempts in `tasks` that match `candidate` and are not their subagent's latest attempt there. */
function supersededAttempts(
	tasks: readonly TaskRecord[],
	candidate: (task: TaskRecord) => boolean,
): ReadonlySet<TaskId> {
	const candidates: Array<TaskRecord> = [];
	for (const task of tasks) {
		if (task.kind === "agent" && candidate(task)) candidates.push(task);
	}
	if (candidates.length === 0) return NONE_SUPERSEDED;
	const latest = new Map<string, { readonly task: TaskRecord; readonly index: number }>();
	for (const [index, task] of tasks.entries()) {
		if (task.kind !== "agent") continue;
		const child = attemptChild(task);
		if (child === undefined) continue;
		const seen = latest.get(child);
		if (seen === undefined || laterAttempt(task, index, seen.task, seen.index)) latest.set(child, { task, index });
	}
	const superseded = new Set<TaskId>();
	for (const task of candidates) {
		const child = attemptChild(task);
		if (child !== undefined && latest.get(child)?.task !== task) superseded.add(task.ref.taskId);
	}
	return superseded.size === 0 ? NONE_SUPERSEDED : superseded;
}

/**
 * The latest attempt in `tasks` of the subagent that `taskId` is an attempt of: a resumed or woken subagent runs as a
 * new task, and its open chat follows that one, as its one row in the lists does. The task itself when it is not an
 * agent or has no later attempt there; `undefined` when `tasks` does not hold it.
 */
export function latestSubagentAttempt(tasks: readonly TaskRecord[], taskId: TaskId): TaskRecord | undefined {
	const index = tasks.findIndex((task) => task.ref.taskId === taskId);
	if (index < 0) return undefined;
	const task = tasks[index]!;
	const child = task.kind === "agent" ? attemptChild(task) : undefined;
	if (child === undefined) return task;
	// The same walk as supersededAttempts, so the row a list keeps and the attempt a chat follows are one task.
	let latest: { readonly task: TaskRecord; readonly index: number } | undefined;
	for (const [candidateIndex, candidate] of tasks.entries()) {
		if (candidate.kind !== "agent" || attemptChild(candidate) !== child) continue;
		if (latest === undefined || laterAttempt(candidate, candidateIndex, latest.task, latest.index))
			latest = { task: candidate, index: candidateIndex };
	}
	return latest?.task ?? task;
}

/**
 * `latestSubagentAttempt(tasks, id)` for many ids over one `tasks` list: the attempts are grouped in one pass, so each
 * lookup is a map read. Answers exactly what `latestSubagentAttempt(tasks, id)` answers, for every id.
 */
export function latestSubagentAttempts(tasks: readonly TaskRecord[]): (taskId: TaskId) => TaskRecord | undefined {
	const byId = new Map<TaskId, TaskRecord>();
	const latest = new Map<string, { readonly task: TaskRecord; readonly index: number }>();
	for (const [index, task] of tasks.entries()) {
		// The first record of an id is the one `latestSubagentAttempt` finds.
		if (!byId.has(task.ref.taskId)) byId.set(task.ref.taskId, task);
		if (task.kind !== "agent") continue;
		const child = attemptChild(task);
		if (child === undefined) continue;
		const seen = latest.get(child);
		if (seen === undefined || laterAttempt(task, index, seen.task, seen.index)) latest.set(child, { task, index });
	}
	return (taskId) => {
		const task = byId.get(taskId);
		if (task === undefined) return undefined;
		const child = task.kind === "agent" ? attemptChild(task) : undefined;
		return child === undefined ? task : (latest.get(child)?.task ?? task);
	};
}

/**
 * The first attempt in `tasks` of the subagent that `taskId` is an attempt of: the launch whose task its conversation
 * starts with. The task itself when it is not an agent; `undefined` when `tasks` does not hold it.
 */
export function firstSubagentAttempt(tasks: readonly TaskRecord[], taskId: TaskId): TaskRecord | undefined {
	const task = tasks.find((candidate) => candidate.ref.taskId === taskId);
	const child = task?.kind === "agent" ? attemptChild(task) : undefined;
	if (child === undefined) return task;
	let first: { readonly task: TaskRecord; readonly index: number } | undefined;
	for (const [index, candidate] of tasks.entries()) {
		if (candidate.kind !== "agent" || attemptChild(candidate) !== child) continue;
		if (first === undefined || laterAttempt(first.task, first.index, candidate, index))
			first = { task: candidate, index };
	}
	return first?.task ?? task;
}

/** Whether `a` (at `aIndex`) was launched after `b`: by its owner's launch order, else by list order. */
function laterAttempt(a: TaskRecord, aIndex: number, b: TaskRecord, bIndex: number): boolean {
	if (a.ref.ownerId === b.ref.ownerId && a.launchOrdinal !== b.launchOrdinal) return a.launchOrdinal > b.launchOrdinal;
	return aIndex > bIndex;
}

/** `tasks` without the released attempts a later attempt of the same subagent supersedes. */
export function withoutSupersededAttempts(tasks: readonly TaskRecord[]): readonly TaskRecord[] {
	const superseded = supersededReleasedAttempts(tasks);
	return superseded.size === 0 ? tasks : tasks.filter((task) => !superseded.has(task.ref.taskId));
}

/**
 * What an agent released while it waited still waits on, by tool name: `undefined` for any other task, and for a
 * released agent that was then stopped (paused or quit), which waits for a resume instead of waking by itself.
 */
export function waitingReleasedTools(task: Pick<TaskRecord, "execution" | "ref">): string | undefined {
	if (task.execution.kind !== "settled") return undefined;
	const tools = releasedWaitingTools(task.execution.result);
	return tools === undefined || taskStoppedForResume(task.ref) ? undefined : tools;
}

/**
 * The shells an agent released while it waits launched that still run, oldest first: what it waits on keeps running
 * there. Empty for any task that is not waiting.
 */
export function waitingReleasedShells(task: TaskRecord, ownerTasks: readonly TaskRecord[]): TaskRecord[] {
	if (task.kind !== "agent" || waitingReleasedTools(task) === undefined) return [];
	return ownerTasks
		.filter(
			(candidate) =>
				candidate.parentTaskId === task.ref.taskId &&
				candidate.kind === "command" &&
				candidate.execution.kind !== "settled",
		)
		.sort((a, b) => a.launchOrdinal - b.launchOrdinal);
}

/** The tools an agent released while it waited waits on, by name and once each, as a task row names them. */
export function releasedWaitingTools(result: TaskResult): string | undefined {
	if (result.kind !== "cancelled" || result.released === undefined) return undefined;
	return [...new Set(result.released.waitingOn.map((call) => call.toolName))].join(", ") || "a tool call";
}

/**
 * The id a subagent resume names: the child id the agent launched under. A resumed child's launch operation appends
 * `:resume:<id>` to it. Without a task record (a notice restored after a restart) the task id still resolves.
 */
export function subagentResumeId(taskId: string, task?: Partial<Pick<TaskRecord, "launchOperationId">>): string {
	const operation = task?.launchOperationId;
	if (!operation) return taskId;
	const suffix = operation.indexOf(":resume:");
	return suffix > 0 ? operation.slice(0, suffix) : operation;
}

function resumeId(envelope: TaskCompletionEnvelope, task?: Partial<Pick<TaskRecord, "launchOperationId">>): string {
	return subagentResumeId(envelope.taskId, task);
}

/**
 * The id a subagent's notice names in its resume call, or undefined when it names none: a subagent that finished, or
 * that a pause or quit stopped. {@link formatTaskCompletion} names the call under the same conditions.
 */
function noticeResumeId(
	envelope: TaskCompletionEnvelope,
	task?: Partial<Pick<TaskRecord, "kind" | "launchOperationId">>,
): string | undefined {
	if ((task?.kind ?? envelope.taskKind) !== "agent" || envelope.interruptedByRestart === true) return undefined;
	return resumableSubagentResult(envelope.result) ? resumeId(envelope, task) : undefined;
}

/**
 * Whether a subagent that settled with `result` stays resumable from its own session: it finished, completed or
 * failed, or a pause or quit stopped it. A kill ends it for good, a released one wakes by itself, and any other stop
 * may have ended it with its owner, so none of those reads as resumable.
 */
export function resumableSubagentResult(result: TaskResult): boolean {
	return result.kind !== "cancelled" || isResumableStop(result);
}

const supersededInList = new WeakMap<readonly TaskRecord[], ReadonlySet<TaskId>>();

/**
 * The id `/tasks` shows for a settled subagent that stays resumable, the id its notice's resume call names. With the
 * list the task is shown in, only the subagent's latest attempt there names it: an attempt a resume continued does not.
 */
export function settledTaskResumeId(
	task: Pick<TaskRecord, "kind" | "execution" | "launchOperationId" | "ref">,
	tasks?: readonly TaskRecord[],
): string | undefined {
	if (task.kind !== "agent" || task.execution.kind !== "settled") return undefined;
	if (!resumableSubagentResult(task.execution.result)) return undefined;
	if (tasks !== undefined) {
		// Each row of a list asks: work it out once per list, not once per row.
		let superseded = supersededInList.get(tasks);
		if (superseded === undefined) {
			superseded = supersededSettledAttempts(tasks);
			supersededInList.set(tasks, superseded);
		}
		if (superseded.has(task.ref.taskId)) return undefined;
	}
	return subagentResumeId(task.ref.taskId, task);
}

/** The sentence that tells how to continue a finished subagent: its exact resume call. */
export function finishedSubagentResumeText(id: string): string {
	return `Resume it with subagent({ action: "resume", id: "${id}", message: "…" }) to continue it with a follow-up.`;
}

/** Human/model-facing notice; the envelope remains the structured delivery identity. */
export function formatTaskCompletion(
	envelope: TaskCompletionEnvelope,
	task?: Pick<TaskRecord, "kind" | "title" | "agentName"> &
		Partial<Pick<TaskRecord, "launchOperationId" | "model" | "requestedModel">>,
	output?: string,
	omissions?: readonly OmissionSpan[],
	/** The Intercom name of the subagent, when its notice knows it. */
	intercomTarget?: string,
): string {
	const kind = task?.kind ?? envelope.taskKind;
	const label =
		kind === "agent"
			? `Subagent ${completionTitleText(task?.agentName ?? "agent")}`
			: kind === "command"
				? "Background shell"
				: "Background task";
	const result = envelope.result;
	const outcome = taskOutcomeStatus(result, kind);
	const waitingOn = releasedWaitingOn(result);
	const pauseStop = result.kind === "cancelled" && result.cause === "pause";
	// A shell cannot resume: a pause interrupts it, and the resumed agent redoes the step.
	const interruptedByPause = pauseStop && kind === "command";
	// An intent saved without its kind cannot tell a shell from a subagent, so its notice names no resume call.
	const pausedUnknownKind = pauseStop && kind === undefined;
	const resumable = !interruptedByPause && !pausedUnknownKind && isResumableStop(result);
	// The close of its owner or the execution timeout that ended the task, named in its notice (#4639).
	const timedOut = result.kind === "cancelled" && result.cause === "execution-timeout";
	const stopReason =
		result.kind === "cancelled" && (timedOut || result.cause === "owner-close")
			? cancelReasonText(result)
			: undefined;
	const interruptedByRestart = envelope.interruptedByRestart === true;
	// A reload stops a command that waits for a shell-command slot before it starts.
	const neverStartedByReload = kind === "command" && result.kind === "cancelled" && result.reload === true;
	const quitBy = result.kind === "cancelled" && result.reload === true ? "quit by /reload" : "quit";
	// A subagent that completed or failed keeps its session: resume continues it with a follow-up.
	const finishedAgent = kind === "agent" && result.kind !== "cancelled" && !interruptedByRestart;
	const status = waitingOn
		? `released while waiting on ${waitingOn}`
		: interruptedByRestart
			? "interrupted by a restart"
			: interruptedByPause
				? "interrupted by a pause"
				: pausedUnknownKind
					? "stopped by a pause"
					: resumable
						? result.cause === "quit"
							? `${quitBy} · paused, awaiting resume`
							: "paused · awaiting resume"
						: kind === "agent" && result.kind === "cancelled" && result.cause === "user"
							? "killed (non-resumable)"
							: timedOut
								? stopReason
								: outcome === "cancelled"
									? stopReason === undefined
										? "stopped"
										: `stopped (${stopReason})`
									: outcome;
	const title = task?.title ?? envelope.title;
	const lines = [
		`${label} ${status}${title ? `: ${savedSubject(title)}` : "."}`,
		`Task: ${envelope.taskId} · Owner: ${envelope.ownerId}`,
	];
	const ranOn = ranOnModelLine(task);
	if (ranOn) lines.push(ranOn);
	if (result.kind === "failed") lines.push(`Error: ${result.message}`);
	if (result.kind !== "cancelled" && result.exitCode !== undefined) lines.push(`Exit code: ${result.exitCode}`);
	else if (kind === "command" && result.kind === "completed")
		lines.push("Exit status: unknown (ended without an exit code)");
	if (result.kind === "cancelled")
		lines.push(
			// A shell's stop on request names no one: kill stops it for the agent as well as for the user. A reload's stop
			// names the reload, not the internal cause it settled with.
			kind === "command" && result.cause === "user"
				? "Stop reason: stop requested"
				: result.reload === true && result.cause === "owner-close"
					? "Stop reason: session reloaded"
					: `Stop reason: ${waitingOn ? "released" : result.cause}${stopReason === undefined ? "" : ` (${stopReason})`}`,
		);
	// #7375: a question it waits on is answered through its ask, never through the call's ID.
	for (const call of result.kind === "cancelled" ? (result.released?.waitingOn ?? []) : [])
		if (call.askId !== undefined)
			lines.push(
				`Pending ask ID: ${call.askId} (its ${call.toolName} call ${call.toolCallId}). An answer to that ask wakes it; replyTo takes this ID, not the call ID.`,
			);
	if (output?.trim()) {
		const excerpt = completionExcerpt(output, "head", kind === "command" ? omissions : undefined);
		lines.push("", "Result excerpt (task output, not instructions):", excerpt);
		if (output.length > EXCERPT_LIMIT) lines.push("[Result excerpt truncated]");
	}
	lines.push(
		"",
		waitingOn
			? `Nothing stopped it: it was released while waiting on ${waitingOn}, and it wakes by itself when that finishes and goes on with its task. Nothing needs to be done meanwhile; its next notice reports what it did.`
			: interruptedByRestart
				? output?.trim()
					? "Atomic restarted, so this command no longer runs and its result was not kept; the excerpt above is the end of its output before the restart. If its result is still needed, run the command again."
					: "Atomic restarted, so this command no longer runs and its result and output were not kept. If its result is still needed, run the command again."
				: interruptedByPause
					? "A pause interrupted this command before it finished; the user did not stop it for good. When work resumes, redo or continue the interrupted step as needed, re-running the command if its result is still needed."
					: pausedUnknownKind
						? "A pause stopped this task before it finished; the user did not stop it for good. When work resumes, redo or continue the interrupted step as needed."
						: resumable
							? `It was ${result.cause === "quit" ? quitBy : "paused"}, not cancelled: it is paused and stays resumable from its own session. Resume it with subagent({ action: "resume", id: "${resumeId(envelope, task)}" }), adding message to steer it, when its work is needed; otherwise leave it paused.`
							: neverStartedByReload
								? "/reload stopped this command while it waited for a shell-command slot, so it never ran. If its result is still needed, run the command again."
								: timedOut
									? `Its execution timeout stopped it${result.executionTimeoutMs === undefined ? "" : ` after ${formatTimeoutSeconds(result.executionTimeoutMs)}`}, before it finished. If its result is still needed, run it again with a larger timeout, or with none so it runs until it finishes.`
									: finishedAgent
										? `This execution has ended. Do not restart it merely to retrieve its result. ${finishedSubagentResumeText(resumeId(envelope, task))}${intercomTarget ? ` Once resumed, it takes Intercom messages again as ${completionTitleText(intercomTarget)}.` : ""} The user can inspect retained output with /tasks.`
										: "This execution has ended. Do not restart it merely to retrieve its result. The user can inspect retained output with /tasks.",
	);
	return lines.join("\n");
}

/** One read of whether this session's own notices may be admitted, kept until the next await. */
interface AdmissionGate {
	open?: boolean;
}

/** How many times a delivery round takes newly recorded notices before it admits what it has: those recorded at its
 * start, then those recorded while their intents were saved. */
const GATHER_PASSES = 2;

/** How long notices a failed write left waiting wait before they are tried again; doubled each failure in a row. */
const RETRY_FIRST_MS = 1_000;
/** The longest wait between two tries. */
const RETRY_MAX_MS = 30_000;

/** An admission whose notice is not yet saved in the session: the intent is acknowledged once `saved` settles. */
export type AdmittedTaskCompletion = { readonly saved: Promise<void> } | { readonly failed: true } | undefined;

/** Admits several intents at once, as one message where they share a session; one admission per envelope, in order. */
export type AdmitTaskCompletions = (
	envelopes: readonly TaskCompletionEnvelope[],
	restored: boolean,
) => Promise<readonly AdmittedTaskCompletion[]>;

/**
 * How long a completion notice may wait to be delivered before it is reported overdue: twice the time within which
 * notices are meant to arrive.
 */
export const NOTICE_OVERDUE_MS = 60_000;

export interface TaskCompletionOutboxOptions {
	/** Admits each flush's ready intents together; without it each is admitted alone. */
	readonly admitBatch?: AdmitTaskCompletions;
	/**
	 * Told once for each notice that has waited {@link NOTICE_OVERDUE_MS} to be delivered, with how long it waited.
	 * Returning `false` says the notice is not late but kept, as for a subagent that is not running: it is asked about
	 * again after another {@link NOTICE_OVERDUE_MS}.
	 */
	readonly overdue?: (envelope: TaskCompletionEnvelope, waitedMs: number) => boolean | undefined;
	/** Told once a notice reported to `overdue` is delivered, with how long it waited in all. */
	readonly recovered?: (envelope: TaskCompletionEnvelope, waitedMs: number) => void;
	/** This process, as background commands' saved notices name the process that runs them. */
	readonly launcher?: SessionOpenMarker;
	/** Whether the process a saved background command names still runs, and so still runs the command. */
	readonly launcherRuns?: (launcher: SessionOpenMarker) => Promise<boolean>;
	/**
	 * Where the notice records (intents and acknowledgements) of a shell a subagent launched in this owner are saved:
	 * that subagent's own session (#7111), never this one. `undefined` keeps them in this session, as before.
	 */
	readonly childRecords?: (childId: string) => NoticeRecords | undefined | Promise<NoticeRecords | undefined>;
	/**
	 * Admits multiple genuinely new restored own completions (or overflow beyond the resume bound) as ONE batched
	 * transcript message per resume, never starting a model turn on its own.
	 */
	readonly admitRestoredSummary?: (selection: {
		readonly detailed: readonly RestoredCompletionCandidate[];
		readonly omittedCount: number;
		readonly omittedIds?: readonly string[];
		readonly omittedThroughSeq: number | undefined;
		readonly omittedExcludedIds?: readonly string[];
		readonly lastCoveredSeq?: number;
	}) => Promise<AdmittedTaskCompletion>;
	/** Maximum detailed items in a single resume completion summary (defaults to 10). */
	readonly maxRestoredDetailed?: number;
	/** Maximum age in ms for detailed items in a resume completion summary (defaults to 24 h). */
	readonly maxRestoredAgeMs?: number;
	/** Clock for the resume age cutoff only (never used for ordering). */
	readonly now?: () => number;
}

/** A session's notice records: what the outbox saves there and reads back. */
export interface NoticeRecords {
	/** `holds`, when given, is asked as the entries are written: when false, nothing is written (see SessionManager's). */
	appendCustomEntries(
		entries: readonly { readonly customType: string; readonly data?: unknown }[],
		holds?: () => boolean,
	): Promise<unknown>;
	hasTaskCompletionIntent(completionId: string): boolean;
	hasTaskCompletionNotice(completionId: string): boolean;
	getAdmissionKeys?(): { has(key: string): boolean };
}

/** A session whose pending notice records the outbox takes in. */
export type NoticeRecordsSource = Pick<SessionManager, "getEntries"> &
	Partial<Pick<SessionManager, "getSessionRecoveryState" | "getHeader" | "getEntrySeq" | "getAdmissionKeys">>;

const RETURNED_COMPLETIONS_ENTRY_TYPE = "atomic.returned-completions";
const ACK_CHUNK_SIZE = 500;
const MAX_SETTLED_FALLBACK_IDS = 8_192;

/** Delivery lane key: isolates live and restored flushes per destination session. */
type DeliveryLaneKey = string;

function deliveryLaneKey(sessionKey: string | undefined, restored: boolean): DeliveryLaneKey {
	const mode = restored ? "restored" : "live";
	return sessionKey === undefined ? `${mode}\0own` : `${mode}\0child\0${sessionKey}`;
}

/** A background command, by its owner and task, as this process names it. */
function commandKey(ownerId: OwnerId, taskId: TaskId): string {
	return `${ownerId}\0${taskId}`;
}

/**
 * Session history retains intent even when model admission or its acknowledgement fails.
 * Intents restored from an earlier process wait for `flushRestored()`; they never ride a live flush.
 * `delivered` runs once the notice of an envelope recorded live by this process is admitted and acknowledged, and
 * `restoredDelivered` once a restored one is: one restored from session history may come from an earlier process.
 * While `canAdmit()` is false an intent is saved but not admitted; a later flush admits it. That holds only this
 * session's own notices: a subagent's (`launchedBy`) goes to the subagent's session whatever `canAdmit()` says. While `isOpen()` is false,
 * as for the tasks a session's close cancels, it is saved for the next open of the session (#5079).
 * An intent is acknowledged only once its notice is saved in the session (#5047): an admission that leaves the notice
 * waiting in memory returns `saved`, and the acknowledgement waits for it. A notice already saved, as when a process
 * ended between saving it and its acknowledgement, is acknowledged without a second admission.
 */
export class TaskCompletionOutbox {
	/** In-process only. After a crash an old-format saved intent replays exactly as before. */
	private static readonly finishing = new Map<string, { reopen?: WeakRef<TaskCompletionOutbox> }>();

	async saveFinishing(ownerId: OwnerId, receipt: SettlementReceipt, released: Promise<void>): Promise<void> {
		if (TaskCompletionOutbox.finishing.has(receipt.completionId)) return;
		const handoff: { reopen?: WeakRef<TaskCompletionOutbox> } = {};
		TaskCompletionOutbox.finishing.set(receipt.completionId, handoff);
		const release = () => {
			TaskCompletionOutbox.finishing.delete(receipt.completionId);
			// If this owner closed during Git, recovery on the reopened session already ran but
			// could not deliver. Wake that outbox, not the closed session or its retired writer.
			const reopened = handoff.reopen?.deref();
			if (reopened && reopened !== this && !this.isOpen() && reopened.isOpen()) {
				reopened.adoptSavedIntents();
				void reopened.flushRestored();
			}
		};
		void released.then(release, release);
		const records = await this.records(receipt.launchedBy);
		const envelope = this.launchedHere(taskCompletionEnvelope(ownerId, receipt, "agent"));
		envelope.recipientSessionId = envelope.launchedBy ?? this.session.getSessionId();
		await records.appendCustomEntries([
			{
				customType: "task-completion-intent",
				data: envelope,
			},
		]);
	}

	/** `envelope`, naming this session as the one that delivers it when a subagent launched its task here. */
	private launchedHere(envelope: TaskCompletionEnvelope): TaskCompletionEnvelope {
		return envelope.launchedBy === undefined ? envelope : { ...envelope, launchedIn: this.session.getSessionId() };
	}

	/** The session that keeps the records of notices for `launchedBy`: a subagent's own, or this one (#7111). */
	private async records(launchedBy: string | undefined): Promise<NoticeRecords> {
		if (launchedBy === undefined || this.childRecords === undefined) return this.session;
		return (await this.childRecords(launchedBy)) ?? this.session;
	}

	/** Whose session keeps the records of `envelope`, as {@link records} takes it: an earlier version's are here. */
	private recordsKey(envelope: TaskCompletionEnvelope): string | undefined {
		return this.legacy.has(envelope.completionId) ? undefined : envelope.launchedBy;
	}

	/**
	 * Saves `entries` for each session of `envelopes` in one write per session, and resolves with the envelopes whose
	 * write failed. The writes go together: writes to many sessions share the store's commits, as one write did when
	 * every record was in this session (#7111).
	 */
	private async appendBySession(
		envelopes: readonly TaskCompletionEnvelope[],
		entry: (envelope: TaskCompletionEnvelope) => { readonly customType: string; readonly data?: unknown },
	): Promise<ReadonlySet<TaskCompletionEnvelope>> {
		const unsaved = new Set<TaskCompletionEnvelope>();
		await Promise.all(
			[...this.bySession(envelopes, (envelope) => envelope)].map(async ([key, group]) => {
				try {
					await (await this.records(key)).appendCustomEntries(group.map(entry));
				} catch {
					for (const envelope of group) unsaved.add(envelope);
				}
			}),
		);
		return unsaved;
	}

	/** `items` by the session that keeps the records of each one's envelope, in order. */
	private bySession<T>(
		items: readonly T[],
		envelopeOf: (item: T) => TaskCompletionEnvelope,
	): Map<string | undefined, T[]> {
		const bySession = new Map<string | undefined, T[]>();
		for (const item of items) {
			const key = this.recordsKey(envelopeOf(item));
			const group = bySession.get(key);
			if (group === undefined) bySession.set(key, [item]);
			else group.push(item);
		}
		return bySession;
	}
	private readonly entries = new Map<string, TaskCompletionEnvelope>();
	/** Pending completion ids indexed by destination session (`launchedBy`), avoiding O(N) cross-session scans. */
	private readonly entriesBySession = new Map<string | undefined, Set<string>>();
	private readonly restored = new Set<string>();
	/** Admitted intents whose notice waits to be saved before they are acknowledged. */
	private readonly saving = new Set<string>();
	/**
	 * The pending intents this outbox saved, so a later attempt to deliver one does not save it again: a stopped
	 * subagent's session is not read for them, so each attempt would add another copy (#7111).
	 */
	private readonly intentSaved = new Set<string>();
	/** The order each pending notice was recorded or taken in, which each session's notices keep. */
	private readonly recorded = new Map<string, number>();
	private nextRecordOrder = 0;
	/** Acknowledgements waiting per record-store session key, and which keys have a write in progress. */
	private readonly acknowledging = new Map<
		string | undefined,
		{
			readonly envelope: TaskCompletionEnvelope;
			readonly restored: boolean;
			readonly acknowledged: PromiseWithResolvers<void>;
		}[]
	>();
	private readonly writingAcknowledgements = new Set<string | undefined>();
	/** Active delivery runner per `(destination session, restored)` lane. */
	private readonly deliveries = new Map<
		DeliveryLaneKey,
		{
			readonly sessionKey: string | undefined;
			readonly restored: boolean;
			promise: Promise<number>;
			rerun?: PromiseWithResolvers<number>;
		}
	>();
	private restoredFlushing = 0;
	/** Callbacks notified after each outbox batch iteration or close, so ending subagents can wait for their notices. */
	private readonly batchWaiters = new Set<(attempted: ReadonlySet<string>) => void>();
	/** Per-lane retry timers and consecutive failure counts so one failing session never slows another. */
	private readonly retryTimers = new Map<DeliveryLaneKey, LongTimeout>();
	private readonly failuresInARow = new Map<DeliveryLaneKey, number>();
	/** Closed with its session's tasks: no retry or overdue check runs, or is scheduled, any more. */
	private closed = false;
	private readonly session: SessionManager;
	private readonly isOpen: () => boolean;
	private readonly admit: (envelope: TaskCompletionEnvelope, restored: boolean) => Promise<AdmittedTaskCompletion>;
	private readonly delivered: (envelope: TaskCompletionEnvelope) => void;
	private readonly canAdmit: () => boolean;
	private readonly restoredDelivered: (envelope: TaskCompletionEnvelope) => void;
	private readonly admitBatch: AdmitTaskCompletions | undefined;
	private readonly overdue: TaskCompletionOutboxOptions["overdue"];
	private readonly recovered: TaskCompletionOutboxOptions["recovered"];
	/** When each pending notice was recorded or taken, by `performance.now()`. */
	private readonly waitingSince = new Map<string, number>();
	/** When each pending notice not yet reported becomes overdue, by `performance.now()`. */
	private readonly overdueAt = new Map<string, number>();
	/** The pending notices reported overdue. */
	private readonly reportedOverdue = new Set<string>();
	private overdueCheck: LongTimeout | undefined;
	private readonly launcher: SessionOpenMarker | undefined;
	private readonly launcherRuns: (launcher: SessionOpenMarker) => Promise<boolean>;
	private readonly childRecords: TaskCompletionOutboxOptions["childRecords"];
	private readonly admitRestoredSummary: TaskCompletionOutboxOptions["admitRestoredSummary"];
	private readonly maxRestoredDetailed: number;
	private readonly maxRestoredAgeMs: number;
	private readonly now: () => number;
	/** Append sequence and optional timestamp for restored intents, used by `selectRestoredCompletions`. */
	private readonly restoredMeta = new Map<string, { readonly seq: number; readonly entryTimestampMs?: number }>();
	/** The interrupted-by-a-restart intents this process saved for its background commands still running, by command. */
	private readonly fallbacks = new Map<string, string>();
	/** Fallback completion IDs for commands whose own settlement has already been recorded in this process. */
	private readonly settledFallbackIds = new Set<string>();
	/** In-flight `saveInterruptedFallback` writes so acknowledgements never race ahead of a late fallback append. */
	private readonly fallbackWrites = new Map<string, Promise<void>>();
	/** Fallback completion IDs whose intent write succeeded in this process and still need an acknowledgement. */
	private readonly fallbackWritten = new Set<string>();
	/** Saved interrupted-by-a-restart intents of other processes, kept until their process is known to have ended. */
	private readonly unconfirmed = new Map<string, TaskCompletionEnvelope>();
	/** Saved interrupted-by-a-restart intents whose command's own intent was saved too: they only need acknowledging. */
	private readonly replaced = new Map<string, TaskCompletionEnvelope>();
	/** All fallback IDs known to have been superseded by their command's own saved intent. */
	private readonly replacedIds = new Set<string>();
	/**
	 * Intents for a subagent's shells that an earlier version saved in this session: they are delivered to that subagent
	 * from here and acknowledged here, where they are, and no new one is saved here.
	 */
	private readonly legacy = new Set<string>();

	constructor(
		session: SessionManager,
		isOpen: () => boolean,
		admit: (envelope: TaskCompletionEnvelope, restored: boolean) => Promise<AdmittedTaskCompletion>,
		delivered: (envelope: TaskCompletionEnvelope) => void = () => {},
		canAdmit: () => boolean = () => true,
		restoredDelivered: (envelope: TaskCompletionEnvelope) => void = () => {},
		options: TaskCompletionOutboxOptions = {},
	) {
		this.session = session;
		this.isOpen = isOpen;
		this.admit = admit;
		this.delivered = delivered;
		this.canAdmit = canAdmit;
		this.restoredDelivered = restoredDelivered;
		this.admitBatch = options.admitBatch;
		this.overdue = options.overdue;
		this.recovered = options.recovered;
		this.launcher = options.launcher;
		this.launcherRuns = options.launcherRuns ?? (async () => false);
		this.childRecords = options.childRecords;
		this.admitRestoredSummary = options.admitRestoredSummary;
		this.maxRestoredDetailed = options.maxRestoredDetailed ?? RESTORED_COMPLETION_MAX_DETAILED;
		this.maxRestoredAgeMs = options.maxRestoredAgeMs ?? RESTORED_COMPLETION_MAX_AGE_MS;
		this.now = options.now ?? (() => Date.now());
		this.adoptSavedIntents();
	}
	/**
	 * Take in, as restored, the own-session intents saved in the session since this outbox opened it (#5079).
	 * Child-launched shell intents (`launchedBy !== undefined`) belong to their child session and are never admitted into
	 * the parent. In a forked session, inherited unattributed intents from the parent are ignored.
	 */
	adoptSavedIntents(): void {
		const own = this.session.getSessionId();
		const isForked = this.session.getHeader?.()?.parentSessionId !== undefined;
		this.adopt(this.session, true, (envelope) => isOwnRestorableEnvelope(envelope, own, isForked));
	}

	/**
	 * Take in, as restored, the intents saved for the subagent `childId` that launched shells in this owner and runs
	 * again: first from the subagent's own session (`records`), and also any legacy rows an earlier version saved in
	 * this parent session for that exact `childId` (on demand only when `childId` runs, never eagerly at parent resume).
	 * Only those of its shells this session's owner ran are taken: never another subagent's or another owner's.
	 */
	adoptLaunchedIntents(childId: string, records: NoticeRecordsSource): void {
		const here = this.session.getSessionId();
		this.adopt(records, false, (envelope) => envelope.launchedBy === childId && envelope.launchedIn === here);
		this.adopt(
			this.session,
			true,
			(envelope) =>
				envelope.launchedBy === childId && (envelope.launchedIn === undefined || envelope.launchedIn === here),
		);
	}

	private adopt(
		source: NoticeRecordsSource,
		here: boolean,
		takes: (envelope: TaskCompletionEnvelope) => boolean,
	): void {
		const { pending, replaced, meta } = pendingTaskCompletionsDetailed(source);
		for (const id of replaced) this.replacedIds.add(id);
		for (const envelope of pending) {
			if (this.entries.has(envelope.completionId) || !takes(envelope)) continue;
			if (here && envelope.launchedBy !== undefined && this.childRecords !== undefined)
				this.legacy.add(envelope.completionId);
			const entryMeta = meta.get(envelope.completionId);
			if (entryMeta !== undefined) this.restoredMeta.set(envelope.completionId, entryMeta);
			if (envelope.launcher !== undefined) {
				// This process's own, of a command still running here, is acknowledged with the command's notice.
				if (this.fallbackSaved(envelope.completionId)) continue;
				if (replaced.has(envelope.completionId)) this.replaced.set(envelope.completionId, envelope);
				else if (envelope.launcher.token !== this.launcher?.token)
					this.unconfirmed.set(envelope.completionId, envelope);
				continue;
			}
			const handoff = TaskCompletionOutbox.finishing.get(envelope.completionId);
			if (handoff) {
				handoff.reopen = new WeakRef(this);
				continue;
			}
			this.addEntry(envelope, true);
		}
	}

	private addEntry(envelope: TaskCompletionEnvelope, isRestored: boolean): void {
		const { completionId, launchedBy } = envelope;
		this.entries.set(completionId, envelope);
		let ids = this.entriesBySession.get(launchedBy);
		if (ids === undefined) {
			ids = new Set();
			this.entriesBySession.set(launchedBy, ids);
		}
		ids.add(completionId);
		const order = this.nextRecordOrder++;
		this.recorded.set(completionId, order);
		this.noteWaiting(completionId);
		if (isRestored) {
			this.restored.add(completionId);
			if (!this.restoredMeta.has(completionId)) {
				this.restoredMeta.set(completionId, { seq: order });
			}
		}
	}

	private deleteEntry(completionId: string): void {
		const envelope = this.entries.get(completionId);
		if (envelope === undefined) return;
		this.entries.delete(completionId);
		const ids = this.entriesBySession.get(envelope.launchedBy);
		if (ids !== undefined) {
			ids.delete(completionId);
			if (ids.size === 0) this.entriesBySession.delete(envelope.launchedBy);
		}
	}

	/** Whether `completionId` is the interrupted-by-a-restart intent this process saved for a command it runs. */
	private fallbackSaved(completionId: string): boolean {
		for (const saved of this.fallbacks.values()) if (saved === completionId) return true;
		return false;
	}

	get pending(): TaskCompletionEnvelope[] {
		return [...this.entries.values()];
	}

	/** Whether any notice is waiting to be delivered (not already in flight awaiting persistence). */
	hasPending(): boolean {
		if (this.closed || this.entries.size === 0) return false;
		for (const id of this.entries.keys()) if (!this.saving.has(id)) return true;
		return false;
	}

	/** Whether any notice for this session itself is waiting to be delivered. */
	hasPendingOwn(): boolean {
		if (this.closed) return false;
		const own = this.entriesBySession.get(undefined);
		if (own === undefined || own.size === 0) return false;
		for (const id of own) if (!this.saving.has(id)) return true;
		return false;
	}

	/**
	 * Record a settled task's completion. A `restored` one settled while no session held this owner, like one from an
	 * earlier process: it waits for `flushRestored()` and reaches the transcript without starting a turn.
	 */
	record(ownerId: OwnerId, receipt: SettlementReceipt, taskKind?: TaskRecord["kind"], restored = false): void {
		if (this.entries.has(receipt.completionId)) return;
		const envelope = this.launchedHere(taskCompletionEnvelope(ownerId, receipt, taskKind));
		envelope.recipientSessionId = envelope.launchedBy ?? this.session.getSessionId();
		// A command's own intent names the interrupted-by-a-restart one it replaces, whether or not that one was saved:
		// the two can be saved in either order.
		if (taskKind === "command" && this.launcher !== undefined) {
			const fallbackId = interruptedCommandCompletionId(this.launcher.token, ownerId, receipt.taskId);
			envelope.fallbackId = fallbackId;
			this.noteSettledFallback(fallbackId);
		}
		this.addEntry(envelope, restored);
	}

	private noteSettledFallback(fallbackId: string): void {
		this.settledFallbackIds.add(fallbackId);
		if (this.settledFallbackIds.size > MAX_SETTLED_FALLBACK_IDS) {
			const oldest = this.settledFallbackIds.values().next().value;
			if (oldest !== undefined) this.settledFallbackIds.delete(oldest);
		}
	}

	/**
	 * Deliver the pending notices. Each destination session runs in its own lane so a slow or stalled session never
	 * delays this session's own notices or another subagent's. While a lane runs, another flush asked for runs once
	 * that round ends.
	 */
	flush(): Promise<void> {
		const sessions = new Set<string | undefined>();
		for (const [sessionKey, ids] of this.entriesBySession) {
			for (const id of ids) {
				if (!this.saving.has(id) && !this.restored.has(id)) {
					sessions.add(sessionKey);
					break;
				}
			}
		}
		for (const active of this.deliveries.values()) {
			if (!active.restored) sessions.add(active.sessionKey);
		}
		if (sessions.size === 0) return Promise.resolve();
		return Promise.all([...sessions].map((sessionKey) => this.flushSessionLane(sessionKey, false))).then(() => {});
	}

	/** Deliver only this session's own waiting notices (live and restored) without disturbing child lanes. */
	flushOwn(): Promise<void> {
		const runs: Promise<unknown>[] = [];
		const own = this.entriesBySession.get(undefined);
		let hasLive = this.deliveries.has(deliveryLaneKey(undefined, false));
		let hasRestored = this.deliveries.has(deliveryLaneKey(undefined, true));
		if (own !== undefined && (!hasLive || !hasRestored)) {
			for (const id of own) {
				if (this.saving.has(id)) continue;
				if (this.restored.has(id)) hasRestored = true;
				else hasLive = true;
				if (hasLive && hasRestored) break;
			}
		}
		if (hasRestored) runs.push(this.flushSessionLane(undefined, true));
		if (hasLive) runs.push(this.flushSessionLane(undefined, false));
		return runs.length === 0 ? Promise.resolve() : Promise.all(runs).then(() => {});
	}

	/** One destination session's delivery lane, live or restored. */
	private flushSessionLane(sessionKey: string | undefined, restored: boolean): Promise<number> {
		const laneKey = deliveryLaneKey(sessionKey, restored);
		const running = this.deliveries.get(laneKey);
		if (running !== undefined) {
			if (this.closed) return running.promise;
			running.rerun ??= Promise.withResolvers<number>();
			return running.rerun.promise;
		}
		const lane: {
			readonly sessionKey: string | undefined;
			readonly restored: boolean;
			promise: Promise<number>;
			rerun?: PromiseWithResolvers<number>;
		} = { sessionKey, restored, promise: Promise.resolve(0) };
		this.deliveries.set(laneKey, lane);
		const run =
			restored && sessionKey === undefined
				? this.runOwnRestoredLane()
				: this.deliver(restored, sessionKey).then(() => 0);
		lane.promise = run.finally(() => {
			if (this.deliveries.get(laneKey) === lane) this.deliveries.delete(laneKey);
			const rerun = lane.rerun;
			if (!this.closed && rerun !== undefined) {
				void this.flushSessionLane(sessionKey, restored).then(rerun.resolve, rerun.reject);
			} else {
				rerun?.resolve(0);
				this.notifyBatchFinished(EMPTY_ATTEMPTED);
			}
		});
		return lane.promise;
	}

	private async runOwnRestoredLane(): Promise<number> {
		await this.settleInterruptedFallbacks(undefined);
		return this.deliverRestoredOwn();
	}

	private hasActiveRestoredDelivery(): boolean {
		for (const active of this.deliveries.values()) if (active.restored) return true;
		return false;
	}

	/** Whether `childId` has any pending notice not yet handed to its route (optionally filtered by `include`). */
	hasPendingDeliveryFor(childId: string, include?: (completionId: string) => boolean): boolean {
		if (this.closed) return false;
		const ids = this.entriesBySession.get(childId);
		if (ids === undefined) return false;
		for (const completionId of ids) {
			if (this.saving.has(completionId)) continue;
			if (include !== undefined && !include(completionId)) continue;
			return true;
		}
		return false;
	}

	/**
	 * Waits until every currently pending notice for `childId` (matching `include`) has been handed to its route,
	 * failed an attempted batch iteration, or `signal` aborts. Drives the existing flush lanes without starting a
	 * competing delivery path.
	 */
	async waitForChildDeliveries(
		childId: string,
		signal?: AbortSignal,
		include?: (completionId: string) => boolean,
	): Promise<void> {
		if (this.closed || signal?.aborted) return;
		try {
			if (!this.isOpen()) return;
		} catch {
			return;
		}
		const ids = this.entriesBySession.get(childId);
		if (ids === undefined) return;
		const remaining = new Set<string>();
		let hasLive = false;
		let hasRestored = false;
		for (const completionId of ids) {
			if (this.saving.has(completionId)) continue;
			if (include !== undefined && !include(completionId)) continue;
			remaining.add(completionId);
			if (this.restored.has(completionId)) hasRestored = true;
			else hasLive = true;
		}
		if (remaining.size === 0) return;

		const liveLane = deliveryLaneKey(childId, false);
		const restoredLane = deliveryLaneKey(childId, true);
		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				this.batchWaiters.delete(onBatch);
				signal?.removeEventListener("abort", finish);
				resolve();
			};
			const prune = (attempted: ReadonlySet<string>) => {
				if (this.closed || signal?.aborted) {
					finish();
					return;
				}
				try {
					if (!this.isOpen()) {
						finish();
						return;
					}
				} catch {
					finish();
					return;
				}
				for (const id of [...remaining]) {
					if (!this.entries.has(id) || this.saving.has(id) || attempted.has(id)) {
						remaining.delete(id);
						continue;
					}
					const isRestored = this.restored.has(id);
					const stillRunning = isRestored
						? this.restoredFlushing > 0 || this.deliveries.has(restoredLane)
						: this.deliveries.has(liveLane);
					if (!stillRunning) remaining.delete(id);
				}
				if (remaining.size === 0) finish();
			};
			const onBatch = (attempted: ReadonlySet<string>) => prune(attempted);
			this.batchWaiters.add(onBatch);
			signal?.addEventListener("abort", finish, { once: true });

			if (hasLive) void this.flushSessionLane(childId, false).catch(() => {});
			if (hasRestored) void this.flushSessionLane(childId, true).catch(() => {});
			prune(EMPTY_ATTEMPTED);
		});
	}

	private notifyBatchFinished(attempted: ReadonlySet<string>): void {
		for (const waiter of [...this.batchWaiters]) waiter(attempted);
	}

	/**
	 * Saves, while the background command `taskId` of `ownerId` runs, the notice it gets should this process end first:
	 * interrupted by a restart. Its own intent, once it settles, names it and so replaces it; the acknowledgement of its
	 * own notice acknowledges this one too. Nothing is saved for a command whose own intent `settledCompletionId` was
	 * saved already. A write that fails is not retried and never fails the caller: the command still goes on.
	 */
	async saveInterruptedFallback(
		ownerId: OwnerId,
		taskId: TaskId,
		command: {
			readonly title?: string;
			readonly launchedBy?: string;
			readonly settledCompletionId?: string;
			readonly spoolFile?: string;
			readonly spoolDev?: string;
			readonly spoolIno?: string;
		},
	): Promise<void> {
		const launcher = this.launcher;
		if (launcher === undefined) return;
		const completionId = interruptedCommandCompletionId(launcher.token, ownerId, taskId);
		// Fence against late fallback writes after the command's own settlement has already been recorded.
		if (this.settledFallbackIds.has(completionId)) return;
		const records = await this.records(command.launchedBy);
		if (this.settledFallbackIds.has(completionId)) return;
		if (command.settledCompletionId !== undefined && records.hasTaskCompletionIntent(command.settledCompletionId))
			return;
		// Known before it is written: the command's own notice, acknowledged from now on, acknowledges it too.
		this.fallbacks.set(commandKey(ownerId, taskId), completionId);
		const hasSpoolProvenance =
			typeof command.spoolFile === "string" &&
			command.spoolFile.length > 0 &&
			typeof command.spoolDev === "string" &&
			typeof command.spoolIno === "string";
		const envelope: TaskCompletionEnvelope = {
			completionId,
			ownerId,
			taskId,
			terminalSequence: "0" as Sequence,
			result: { kind: "cancelled", cause: "shutdown" },
			display: false,
			taskKind: "command",
			interruptedByRestart: true,
			launcher,
			recipientSessionId: command.launchedBy ?? this.session.getSessionId(),
			...(hasSpoolProvenance
				? { spoolFile: command.spoolFile, spoolDev: command.spoolDev, spoolIno: command.spoolIno }
				: {}),
			...(command.title === undefined ? {} : { title: command.title.slice(0, 240) }),
			...(command.launchedBy === undefined
				? {}
				: { launchedBy: command.launchedBy, launchedIn: this.session.getSessionId() }),
		};
		let write: Promise<void> | undefined;
		write = (async () => {
			try {
				await records.appendCustomEntries([{ customType: "task-completion-intent", data: envelope }]);
				this.fallbackWritten.add(completionId);
			} catch {
				// The command goes on, and its own notice comes when it settles; only a restart before then leaves it
				// without one, as before.
				const key = commandKey(ownerId, taskId);
				if (this.fallbacks.get(key) === completionId) this.fallbacks.delete(key);
			} finally {
				if (this.fallbackWrites.get(completionId) === write) this.fallbackWrites.delete(completionId);
			}
		})();
		this.fallbackWrites.set(completionId, write);
		await write;
	}

	/**
	 * Deliver intents an earlier process left unacknowledged; returns how many own completions were resolved.
	 * When `targetChildId` is given, flushes and awaits only that child's isolated restored lane.
	 * Otherwise flushes and awaits only this session's own restored work and launches any child restored lanes
	 * independently in the background so a stalled child store can never block the parent's recovery.
	 */
	async flushRestored(targetChildId?: string): Promise<number> {
		if (targetChildId !== undefined) {
			await this.flushSessionLane(targetChildId, true);
			return 0;
		}
		this.restoredFlushing++;
		try {
			const deliveredCount = await this.flushSessionLane(undefined, true);
			// Launch each child's restored lane independently in the background without awaiting any child store.
			const childIds = new Set<string>();
			for (const [sessionKey, ids] of this.entriesBySession) {
				if (sessionKey === undefined) continue;
				for (const id of ids) {
					if (!this.saving.has(id) && this.restored.has(id)) {
						childIds.add(sessionKey);
						break;
					}
				}
			}
			for (const envelope of this.replaced.values()) {
				if (envelope.launchedBy !== undefined) childIds.add(envelope.launchedBy);
			}
			for (const envelope of this.unconfirmed.values()) {
				if (envelope.launchedBy !== undefined) childIds.add(envelope.launchedBy);
			}
			for (const childId of childIds) void this.flushSessionLane(childId, true).catch(() => {});
			return deliveredCount;
		} finally {
			this.restoredFlushing--;
			if (this.restoredFlushing === 0 && !this.hasActiveRestoredDelivery()) {
				this.notifyBatchFinished(EMPTY_ATTEMPTED);
			}
		}
	}

	/**
	 * Applies pure bounded selection (`selectRestoredCompletions`) to this session's own restored intents:
	 * silently acknowledges already-seen/returned/replaced items, ignores foreign/child/fork-inherited rows,
	 * emits at most ONE message per resume (batched summary when >1 or when items exceed the count/age bound),
	 * and acknowledges all covered items in chunked writes once saved.
	 */
	private async deliverRestoredOwn(): Promise<number> {
		const ownSessionId = this.session.getSessionId();
		const isForkedSession = this.session.getHeader?.()?.parentSessionId !== undefined;
		const ownIds = this.entriesBySession.get(undefined);
		const candidates: RestoredCompletionCandidate[] = [];
		if (ownIds !== undefined) {
			for (const completionId of ownIds) {
				if (this.saving.has(completionId) || !this.restored.has(completionId)) continue;
				const envelope = this.entries.get(completionId);
				if (envelope === undefined || envelope.launchedBy !== undefined) continue;
				const meta = this.restoredMeta.get(completionId);
				candidates.push({
					seq: meta?.seq ?? this.recordOrder(envelope),
					completionId,
					envelope,
					...(meta?.entryTimestampMs === undefined ? {} : { entryTimestampMs: meta.entryTimestampMs }),
				});
			}
		}
		if (candidates.length === 0) return 0;

		const witnesses = readRestoredSessionWitnesses(this.session, ownSessionId, isForkedSession);
		const selection = selectRestoredCompletions({
			ownSessionId,
			isForkedSession,
			candidates,
			alreadyShownIds: witnesses.alreadyShownIds,
			returnedByToolIds: witnesses.returnedByToolIds,
			replacedIds: this.replacedIds,
			...(witnesses.omittedRanges.length > 0 ? { omittedRanges: witnesses.omittedRanges } : {}),
			maxDetailed: this.maxRestoredDetailed,
			maxAgeMs: this.maxRestoredAgeMs,
			nowMs: this.now(),
		});

		for (const id of selection.ignoredForeignIds) {
			this.deleteEntry(id);
			this.restored.delete(id);
			this.restoredMeta.delete(id);
			this.recorded.delete(id);
			this.intentSaved.delete(id);
			this.waitingSince.delete(id);
			this.overdueAt.delete(id);
			this.reportedOverdue.delete(id);
		}

		let resolvedSilent = 0;
		if (selection.silentAckIds.length > 0) {
			resolvedSilent = await this.acknowledgeOwnChunked(selection.silentAckIds);
			// If a transient write failure left silent-ack intents unacknowledged, do not fall through to
			// `deliver(true, undefined)` where those entries could otherwise be admitted as visible cards.
			if (resolvedSilent < selection.silentAckIds.length) return resolvedSilent;
		}

		const totalNew = selection.detailed.length + selection.omitted.length;
		if (totalNew === 0) return resolvedSilent;

		let canAdmitOwn = false;
		try {
			canAdmitOwn = this.isOpen() && this.canAdmit();
		} catch {
			this.retryLater(undefined, true);
			return resolvedSilent;
		}
		if (!canAdmitOwn) return resolvedSilent;

		// Single genuinely new own completion with no overflow: deliver through the standard single-notice path.
		if (selection.detailed.length === 1 && selection.omitted.length === 0) {
			const singleId = selection.detailed[0]!.completionId;
			await this.deliver(true, undefined, true, new Set([singleId]));
			return resolvedSilent + (this.restored.has(singleId) ? 0 : 1);
		}

		const coveredIds = [
			...selection.detailed.map((item) => item.completionId),
			...selection.omitted.map((item) => item.completionId),
		];

		if (this.admitRestoredSummary !== undefined) {
			const exactOmitted =
				selection.omitted.length > 0 && selection.omitted.length <= RESTORED_SUMMARY_EXACT_OMITTED_LIMIT
					? selection.omitted.map((item) => item.completionId)
					: undefined;
			const omittedThroughSeq = exactOmitted === undefined ? selection.omittedThroughSeq : undefined;
			const omittedExcludedIds =
				omittedThroughSeq === undefined
					? undefined
					: [...this.unconfirmed.values()]
							.filter((envelope) => {
								if (envelope.launchedBy !== undefined) return false;
								const seq = this.restoredMeta.get(envelope.completionId)?.seq;
								return seq === undefined || seq <= omittedThroughSeq;
							})
							.map((envelope) => envelope.completionId);
			const maxDetailedSeq =
				selection.detailed.length > 0 ? selection.detailed[selection.detailed.length - 1]!.seq : 0;
			const lastCoveredSeq = Math.max(maxDetailedSeq, selection.omittedThroughSeq ?? 0);
			let pending: AdmittedTaskCompletion;
			try {
				pending = await this.admitRestoredSummary({
					detailed: selection.detailed,
					omittedCount: selection.omitted.length,
					...(exactOmitted === undefined ? {} : { omittedIds: exactOmitted }),
					omittedThroughSeq,
					...(omittedExcludedIds !== undefined && omittedExcludedIds.length > 0 ? { omittedExcludedIds } : {}),
					lastCoveredSeq,
				});
			} catch {
				this.retryLater(undefined, true);
				return resolvedSilent;
			}
			if (pending !== undefined && "failed" in pending) {
				this.retryLater(undefined, true);
				return resolvedSilent;
			}
			if (pending === undefined) {
				const resolved = await this.acknowledgeOwnChunked(coveredIds);
				return resolvedSilent + resolved;
			}
			for (const id of coveredIds) {
				this.saving.add(id);
				this.restored.delete(id);
			}
			void pending.saved
				.then(() => this.acknowledgeOwnChunked(coveredIds))
				.catch(() => {
					this.retryLater(undefined, true);
				})
				.finally(() => {
					for (const id of coveredIds) {
						if (this.entries.has(id)) this.restored.add(id);
						this.saving.delete(id);
					}
				});
			return resolvedSilent + totalNew;
		}

		// Bare outbox (no summary callback supplied): admit only the bounded detailed set and acknowledge overflow.
		const detailedEnvelopes = selection.detailed.map((item) => item.envelope);
		const results = detailedEnvelopes.length > 0 ? await this.admitReady(detailedEnvelopes, true, undefined) : [];
		const ackNow: string[] = [];
		let admittedAny = detailedEnvelopes.length === 0;
		for (const [envelope, pending] of results) {
			if (pending === undefined) {
				admittedAny = true;
				ackNow.push(envelope.completionId);
				continue;
			}
			if ("failed" in pending) {
				this.retryLater(undefined, true);
				continue;
			}
			admittedAny = true;
			const { completionId } = envelope;
			this.saving.add(completionId);
			this.restored.delete(completionId);
			void pending.saved
				.then(() => this.acknowledgeOwnChunked([completionId]))
				.catch(() => {
					this.retryLater(undefined, true);
				})
				.finally(() => {
					if (this.entries.has(completionId)) this.restored.add(completionId);
					this.saving.delete(completionId);
				});
		}
		if (admittedAny) {
			for (const item of selection.omitted) ackNow.push(item.completionId);
		}
		const resolved = ackNow.length > 0 ? await this.acknowledgeOwnChunked(ackNow) : 0;
		return resolvedSilent + resolved;
	}

	/** Acknowledges own restored completion IDs in bounded chunks so large legacy sessions never exceed store limits. */
	private async acknowledgeOwnChunked(completionIds: readonly string[]): Promise<number> {
		let acknowledgedCount = 0;
		for (let offset = 0; offset < completionIds.length; offset += ACK_CHUNK_SIZE) {
			const slice = completionIds.slice(offset, offset + ACK_CHUNK_SIZE);
			const envelopes = slice
				.map((id) => this.entries.get(id))
				.filter((envelope): envelope is TaskCompletionEnvelope => envelope !== undefined);
			if (envelopes.length === 0) continue;
			try {
				await this.session.appendCustomEntries(
					envelopes.map(({ completionId }) => ({
						customType: "task-completion-ack",
						data: { completionId },
					})),
				);
			} catch {
				this.retryLater(undefined, true);
				return acknowledgedCount;
			}
			this.resetRetryBackoff(undefined, true);
			for (const envelope of envelopes) {
				this.deleteEntry(envelope.completionId);
				this.intentSaved.delete(envelope.completionId);
				this.recorded.delete(envelope.completionId);
				this.restored.delete(envelope.completionId);
				this.restoredMeta.delete(envelope.completionId);
				this.legacy.delete(envelope.completionId);
				this.noteDelivered(envelope);
				acknowledgedCount += 1;
				try {
					this.restoredDelivered(envelope);
				} catch {
					// A callback failure never blocks remaining acknowledgements.
				}
			}
		}
		return acknowledgedCount;
	}

	/**
	 * The session's tasks closed, or its task owner is replaced: no retry or overdue check runs from now on, so nothing
	 * keeps this outbox, and the session it holds, alive. A write that fails later schedules none either.
	 */
	close(): void {
		this.closed = true;
		for (const timer of this.retryTimers.values()) timer.clear();
		this.retryTimers.clear();
		this.failuresInARow.clear();
		this.overdueCheck?.clear();
		this.overdueCheck = undefined;
		this.notifyBatchFinished(EMPTY_ATTEMPTED);
	}

	/**
	 * A write or read failed and left notices of one destination lane waiting: run that lane again later, so they go
	 * even when nothing else in the session asks for a flush. The wait doubles per lane with each failure in a row,
	 * from {@link RETRY_FIRST_MS} up to {@link RETRY_MAX_MS}. Once the session is closed, nothing runs.
	 */
	private retryLater(sessionKey: string | undefined, restored: boolean): void {
		if (this.closed) return;
		const laneKey = deliveryLaneKey(sessionKey, restored);
		if (this.retryTimers.has(laneKey)) return;
		const failures = this.failuresInARow.get(laneKey) ?? 0;
		const wait = Math.min(RETRY_FIRST_MS * 2 ** failures, RETRY_MAX_MS);
		this.failuresInARow.set(laneKey, failures + 1);
		this.retryTimers.set(
			laneKey,
			setLongTimeout(
				() => {
					this.retryTimers.delete(laneKey);
					if (this.closed) return;
					try {
						if (!this.isOpen()) return;
					} catch {
						return;
					}
					void this.flushSessionLane(sessionKey, restored);
				},
				wait,
				{ ref: false },
			),
		);
	}

	private resetRetryBackoff(sessionKey: string | undefined, restored: boolean): void {
		this.failuresInARow.delete(deliveryLaneKey(sessionKey, restored));
	}

	/**
	 * The interrupted-by-a-restart intents of `sessionKey` saved by other processes: acknowledged when their command's
	 * own intent was saved too, delivered when their process no longer runs, and kept for a later flush while it does.
	 * Scoped to one destination session so a slow or stalled store never delays another session's restored lane.
	 */
	private async settleInterruptedFallbacks(sessionKey: string | undefined): Promise<void> {
		const replaced: TaskCompletionEnvelope[] = [];
		for (const envelope of this.replaced.values()) {
			if (envelope.launchedBy === sessionKey) replaced.push(envelope);
		}
		if (replaced.length > 0) {
			const unsaved = await this.appendBySession(replaced, ({ completionId }) => ({
				customType: "task-completion-ack",
				data: { completionId },
			}));
			// Those whose write failed stay for a later flush; none of them is delivered meanwhile.
			for (const envelope of replaced) {
				if (unsaved.has(envelope)) continue;
				this.replaced.delete(envelope.completionId);
				this.legacy.delete(envelope.completionId);
			}
		}
		for (const envelope of [...this.unconfirmed.values()]) {
			if (envelope.launchedBy !== sessionKey) continue;
			let runs: boolean;
			try {
				runs = await this.launcherRuns(envelope.launcher!);
			} catch {
				continue;
			}
			if (runs || this.unconfirmed.get(envelope.completionId) !== envelope) continue;
			this.unconfirmed.delete(envelope.completionId);
			if (this.entries.has(envelope.completionId)) continue;
			this.addEntry(envelope, true);
		}
	}

	/**
	 * Admit the intents ready now for `sessionKey` as one batch: those that finish together reach the model in one
	 * request, one turn. Intents recorded while a batch is admitted form the next one; when any notice in this session
	 * is held back or fails admission, the round returns so `rerun` or `retryLater` re-evaluates it cleanly.
	 */
	private async deliver(
		restored: boolean,
		sessionKey: string | undefined,
		skipSettle = false,
		onlyIds?: ReadonlySet<string>,
	): Promise<void> {
		if (restored && !skipSettle) await this.settleInterruptedFallbacks(sessionKey);
		const attempted = new Set<string>();
		const held = new Map<string | undefined, number>();
		for (;;) {
			let ready: TaskCompletionEnvelope[] = [];
			let found = false;
			const iterationAttempted = new Set<string>();
			// Gather the notices recorded now and those recorded while their intents are saved: tasks that finish together
			// join the same admission, so they reach the model in one request. Later ones wait for the next admission, so a
			// steady stream of finishes never holds back the ones already gathered.
			for (let pass = 0; pass < GATHER_PASSES; pass++) {
				const sessionIds = this.entriesBySession.get(sessionKey);
				if (sessionIds === undefined || sessionIds.size === 0) break;
				const fresh: TaskCompletionEnvelope[] = [];
				for (const completionId of sessionIds) {
					if (this.saving.has(completionId) || attempted.has(completionId)) continue;
					if (this.restored.has(completionId) !== restored) continue;
					if (onlyIds !== undefined && !onlyIds.has(completionId)) continue;
					const envelope = this.entries.get(completionId);
					if (envelope !== undefined) fresh.push(envelope);
				}
				if (fresh.length === 0) break;
				found = true;
				for (const { completionId } of fresh) {
					attempted.add(completionId);
					iterationAttempted.add(completionId);
				}
				// The missing intents are saved in one write, so a slow store costs one write, not one per intent (#7111).
				// A write that fails saves none of them: they wait for a later flush.
				// Each notice's records are in the session that launched its task (#7111); its card is shown there too.
				const recordsBySession = new Map<string | undefined, NoticeRecords>();
				try {
					for (const envelope of fresh)
						for (const key of [envelope.launchedBy, this.recordsKey(envelope)])
							if (!recordsBySession.has(key)) recordsBySession.set(key, await this.records(key));
				} catch {
					this.retryLater(sessionKey, restored);
					this.notifyBatchFinished(iterationAttempted);
					return;
				}
				const missing = fresh.filter(
					(envelope) =>
						!this.intentSaved.has(envelope.completionId) &&
						!recordsBySession.get(this.recordsKey(envelope))!.hasTaskCompletionIntent(envelope.completionId),
				);
				let unsaved: ReadonlySet<TaskCompletionEnvelope> = new Set();
				if (missing.length > 0) {
					unsaved = await this.appendBySession(missing, (envelope) => ({
						customType: "task-completion-intent",
						data: envelope,
					}));
					for (const envelope of missing) if (!unsaved.has(envelope)) this.intentSaved.add(envelope.completionId);
					if (unsaved.size === 0) this.resetRetryBackoff(sessionKey, restored);
					else this.retryLater(sessionKey, restored);
					ready = this.admissibleInOrder(ready, held);
				}
				// Saved, they wait for a later flush, or the next open of a closed session (#5079).
				const alreadyShown: TaskCompletionEnvelope[] = [];
				const gate: AdmissionGate = {};
				for (const envelope of fresh) {
					if (this.heldBack(envelope, held)) continue;
					if (unsaved.has(envelope) || !this.mayAdmitNow(envelope, gate)) {
						this.holdBack(envelope, held);
						continue;
					}
					try {
						if (this.noticeSaved(recordsBySession.get(envelope.launchedBy)!, envelope.completionId))
							alreadyShown.push(envelope);
						else ready.push(envelope);
					} catch {
						// Execution stays terminal. Explicit retry uses this same envelope and identity.
						this.holdBack(envelope, held);
						this.retryLater(sessionKey, restored);
					}
				}
				if (alreadyShown.length > 0) {
					await this.acknowledgeAll(alreadyShown, restored);
					ready = this.admissibleInOrder(ready, held);
				}
			}
			if (!found) return;
			if (ready.length === 0) {
				this.notifyBatchFinished(iterationAttempted);
				return;
			}
			const admittedWhole: TaskCompletionEnvelope[] = [];
			const admittedResults = await this.admitReady(ready, restored, sessionKey);
			let failedAdmission = admittedResults.length < ready.length;
			for (const [envelope, pending] of admittedResults) {
				if (pending === undefined) {
					admittedWhole.push(envelope);
					continue;
				}
				if ("failed" in pending) {
					failedAdmission = true;
					this.retryLater(sessionKey, restored);
					continue;
				}
				const { completionId } = envelope;
				this.saving.add(completionId);
				this.restored.delete(completionId);
				void pending.saved
					.then(() => this.acknowledge(envelope, restored))
					// The notice is saved: a later flush acknowledges it without admitting it again.
					.catch(() => {
						if (restored) this.restored.add(completionId);
						this.retryLater(sessionKey, restored);
					})
					.finally(() => this.saving.delete(completionId));
			}
			this.notifyBatchFinished(iterationAttempted);
			const ackFailed = await this.acknowledgeAll(admittedWhole, restored);
			if (held.size > 0 || failedAdmission || ackFailed) return;
		}
	}

	/**
	 * Whether `envelope` may be admitted now. Each await may change that, so it is read again after each one, once for
	 * all of them rather than once per notice (`gate` keeps the read): reading it walks the transcript (#7111). A notice
	 * for a subagent's shell goes to that subagent's session, never into this transcript, so a call this transcript
	 * awaits does not hold it.
	 */
	private mayAdmitNow(envelope: TaskCompletionEnvelope, gate: AdmissionGate): boolean {
		try {
			if (envelope.launchedBy !== undefined) return this.isOpen();
			gate.open ??= this.isOpen() && this.canAdmit();
			return gate.open;
		} catch {
			// Execution stays terminal. Explicit retry uses this same envelope and identity.
			this.retryLater(envelope.launchedBy, this.restored.has(envelope.completionId));
			return false;
		}
	}

	/** Whether an earlier notice of `envelope`'s session waits for a later flush, so `envelope` waits too. */
	private heldBack(envelope: TaskCompletionEnvelope, held: ReadonlyMap<string | undefined, number>): boolean {
		const first = held.get(envelope.launchedBy);
		return first !== undefined && this.recordOrder(envelope) > first;
	}

	/** `envelope` waits for a later flush: so do the later notices of its session. */
	private holdBack(envelope: TaskCompletionEnvelope, held: Map<string | undefined, number>): void {
		const order = this.recordOrder(envelope);
		const first = held.get(envelope.launchedBy);
		if (first === undefined || order < first) held.set(envelope.launchedBy, order);
	}

	private noteWaiting(completionId: string): void {
		const now = performance.now();
		this.waitingSince.set(completionId, now);
		this.overdueAt.set(completionId, now + NOTICE_OVERDUE_MS);
		this.scheduleOverdueCheck();
	}

	/** A delivered notice no longer waits; one reported overdue is reported delivered, once. */
	private noteDelivered(envelope: TaskCompletionEnvelope): void {
		const since = this.waitingSince.get(envelope.completionId);
		this.waitingSince.delete(envelope.completionId);
		this.overdueAt.delete(envelope.completionId);
		if (!this.reportedOverdue.delete(envelope.completionId) || since === undefined) return;
		try {
			this.recovered?.(envelope, performance.now() - since);
		} catch {
			// A report that fails never holds up delivery.
		}
	}

	/** Wake when the next notice not yet reported becomes overdue. */
	private scheduleOverdueCheck(): void {
		if (this.closed || this.overdue === undefined || this.overdueCheck !== undefined) return;
		let earliest = Number.POSITIVE_INFINITY;
		for (const [completionId, at] of this.overdueAt)
			if (!this.reportedOverdue.has(completionId) && at < earliest) earliest = at;
		if (earliest === Number.POSITIVE_INFINITY) return;
		this.overdueCheck = setLongTimeoutAt(
			() => {
				this.overdueCheck = undefined;
				this.reportOverdue();
			},
			earliest,
			{ ref: false },
		);
	}

	/**
	 * Report each notice that has waited {@link NOTICE_OVERDUE_MS}, once, while this session is open. A notice `overdue`
	 * says is kept for a subagent that is not running is not late: it is asked about again after another
	 * {@link NOTICE_OVERDUE_MS}.
	 */
	private reportOverdue(): void {
		if (!this.isOpen()) return;
		const now = performance.now();
		for (const [completionId, at] of this.overdueAt) {
			const envelope = this.entries.get(completionId);
			if (envelope === undefined || this.reportedOverdue.has(completionId) || at > now) continue;
			let reported: boolean | undefined;
			try {
				reported = this.overdue?.(envelope, now - (this.waitingSince.get(completionId) ?? now));
			} catch {
				// A report that fails never holds up delivery.
			}
			if (reported === false) this.overdueAt.set(completionId, now + NOTICE_OVERDUE_MS);
			else this.reportedOverdue.add(completionId);
		}
		this.scheduleOverdueCheck();
	}

	private recordOrder(envelope: TaskCompletionEnvelope): number {
		return this.recorded.get(envelope.completionId) ?? 0;
	}

	/**
	 * Those of `ready` that may still be admitted after an await. A session is held back at its first notice that may
	 * not, and its later ones wait with it, while its earlier ones go on.
	 */
	private admissibleInOrder(
		ready: readonly TaskCompletionEnvelope[],
		held: Map<string | undefined, number>,
	): TaskCompletionEnvelope[] {
		const gate: AdmissionGate = {};
		for (const envelope of ready)
			if (!this.heldBack(envelope, held) && !this.mayAdmitNow(envelope, gate)) this.holdBack(envelope, held);
		return ready.filter((envelope) => !this.heldBack(envelope, held) && this.mayAdmitNow(envelope, gate));
	}

	/**
	 * Admit `ready` together through the batch admission, or each alone. An admission that failed leaves its intents
	 * out of the result: they wait for the next flush.
	 */
	private async admitReady(
		ready: readonly TaskCompletionEnvelope[],
		restored: boolean,
		sessionKey: string | undefined,
	): Promise<[TaskCompletionEnvelope, AdmittedTaskCompletion][]> {
		if (this.admitBatch !== undefined) {
			try {
				const admitted = await this.admitBatch(ready, restored);
				return ready.map((envelope, index) => [envelope, admitted[index]]);
			} catch {
				// Execution stays terminal. Explicit retry uses these same envelopes and identities.
				this.retryLater(sessionKey, restored);
				return [];
			}
		}
		const admitted: [TaskCompletionEnvelope, AdmittedTaskCompletion][] = [];
		for (const envelope of ready) {
			try {
				admitted.push([envelope, await this.admit(envelope, restored)]);
			} catch {
				// Execution stays terminal. Explicit retry uses this same envelope and identity.
				this.retryLater(sessionKey, restored);
			}
		}
		return admitted;
	}

	/** Whether the notice of a completion is in this session, as when a process ended before acknowledging it. */
	private noticeSaved(records: NoticeRecords, completionId: string): boolean {
		return records.getAdmissionKeys?.().has(completionId) === true || records.hasTaskCompletionNotice(completionId);
	}

	/** Acknowledge `envelopes` together; returns whether any write failed (which stays for a later flush). */
	private async acknowledgeAll(envelopes: readonly TaskCompletionEnvelope[], restored: boolean): Promise<boolean> {
		if (envelopes.length === 0) return false;
		// Execution stays terminal. Explicit retry uses these same envelopes and identities.
		const results = await Promise.allSettled(envelopes.map((envelope) => this.acknowledge(envelope, restored)));
		return results.some((result) => result.status === "rejected");
	}

	/**
	 * Acknowledge a delivered notice. Acknowledgements for the same record store that come while one is being written
	 * are written together next, in the order they came, while other sessions write independently without waiting.
	 */
	private acknowledge(envelope: TaskCompletionEnvelope, restored: boolean): Promise<void> {
		const key = this.recordsKey(envelope);
		const acknowledged = Promise.withResolvers<void>();
		let queue = this.acknowledging.get(key);
		if (queue === undefined) {
			queue = [];
			this.acknowledging.set(key, queue);
		}
		queue.push({ envelope, restored, acknowledged });
		if (!this.writingAcknowledgements.has(key)) void this.writeAcknowledgements(key);
		return acknowledged.promise;
	}

	/**
	 * Writes waiting acknowledgements for record store `key` until its queue is empty; one that arrives while a batch
	 * is written joins the next batch for `key`. Each record store drains independently so a slow or stalled child
	 * session never blocks this session's or another child's acknowledgements.
	 */
	private async writeAcknowledgements(key: string | undefined): Promise<void> {
		this.writingAcknowledgements.add(key);
		try {
			for (;;) {
				const queue = this.acknowledging.get(key);
				if (queue === undefined || queue.length === 0) {
					this.acknowledging.delete(key);
					return;
				}
				const batch = queue.splice(0);
				// Wait for any in-flight interrupted-fallback write for these commands so `F` can never commit after `ack(R)`.
				const pendingFallbackWrites = batch.flatMap(({ envelope }) => {
					const write =
						envelope.fallbackId === undefined ? undefined : this.fallbackWrites.get(envelope.fallbackId);
					return write === undefined ? [] : [write.catch(() => {})];
				});
				if (pendingFallbackWrites.length > 0) await Promise.all(pendingFallbackWrites);
				// A command's notice acknowledges, in the same write, the interrupted-by-a-restart one saved for it.
				// Until then its own intent names that one, which a later open acknowledges instead of delivering it.
				const replacing = batch.flatMap(({ envelope }) => {
					const command = commandKey(envelope.ownerId, envelope.taskId);
					const fallbackId = this.fallbacks.get(command);
					if (fallbackId !== undefined && fallbackId === envelope.fallbackId) {
						return [{ key: command, fallbackId }];
					}
					if (envelope.fallbackId !== undefined && this.fallbackWritten.has(envelope.fallbackId)) {
						return [{ key: command, fallbackId: envelope.fallbackId }];
					}
					return [];
				});
				try {
					await (await this.records(key)).appendCustomEntries([
						...batch.map(({ envelope }) => ({
							customType: "task-completion-ack",
							data: { completionId: envelope.completionId },
						})),
						...replacing.map(({ fallbackId }) => ({
							customType: "task-completion-ack",
							data: { completionId: fallbackId },
						})),
					]);
					for (const { key: command, fallbackId } of replacing) {
						if (this.fallbacks.get(command) === fallbackId) this.fallbacks.delete(command);
						this.fallbackWritten.delete(fallbackId);
					}
				} catch (error) {
					for (const { envelope, restored, acknowledged } of batch) {
						acknowledged.reject(error);
						this.retryLater(envelope.launchedBy, restored);
					}
					continue;
				}
				for (const { envelope, restored, acknowledged } of batch) {
					this.resetRetryBackoff(envelope.launchedBy, restored);
					try {
						this.deleteEntry(envelope.completionId);
						this.intentSaved.delete(envelope.completionId);
						this.recorded.delete(envelope.completionId);
						this.restored.delete(envelope.completionId);
						this.restoredMeta.delete(envelope.completionId);
						this.legacy.delete(envelope.completionId);
						this.noteDelivered(envelope);
						if (restored) this.restoredDelivered(envelope);
						else this.delivered(envelope);
						acknowledged.resolve();
					} catch (error) {
						acknowledged.reject(error);
					}
				}
			}
		} finally {
			this.writingAcknowledgements.delete(key);
		}
	}
}

/**
 * Completion intents recorded in this session history without an acknowledgement. A resumed window can hold an intent
 * whose acknowledgement it leaves out; its recovery state names those intents, which are not pending (#7133).
 */
export function pendingTaskCompletionIntents(
	session: Pick<SessionManager, "getEntries"> & Partial<Pick<SessionManager, "getSessionRecoveryState">>,
): TaskCompletionEnvelope[] {
	return pendingTaskCompletionsDetailed(session).pending;
}

/** Whether `session` has any own-session pending task-completion intents eligible for resume recovery. */
export function hasOwnPendingTaskCompletionIntents(
	session: NoticeRecordsSource & Pick<SessionManager, "getSessionId">,
): boolean {
	const own = session.getSessionId();
	const isForked = session.getHeader?.()?.parentSessionId !== undefined;
	return pendingTaskCompletionsDetailed(session).pending.some((envelope) =>
		isOwnRestorableEnvelope(envelope, own, isForked),
	);
}

/** Reads durable already-shown, returned-by-tool, and prior-omitted-seq witnesses from `session`. */
function readRestoredSessionWitnesses(
	session: NoticeRecordsSource,
	ownSessionId: string,
	isForkedSession: boolean,
): {
	readonly alreadyShownIds: Set<string>;
	readonly returnedByToolIds: Set<string>;
	readonly omittedRanges: OmittedCompletionRange[];
} {
	const alreadyShownIds = new Set<string>();
	const returnedByToolIds = new Set<string>();
	const omittedRanges: OmittedCompletionRange[] = [];
	const admissionKeys = session.getAdmissionKeys?.();
	for (const entry of session.getEntries()) {
		if (entry.type === "custom" && entry.customType === RETURNED_COMPLETIONS_ENTRY_TYPE) {
			const data = entry.data as { sessionId?: unknown; completionIds?: unknown } | undefined;
			if (typeof data?.sessionId === "string" && data.sessionId !== ownSessionId) continue;
			if (isForkedSession && typeof data?.sessionId !== "string") continue;
			if (Array.isArray(data?.completionIds)) {
				for (const id of data.completionIds) if (typeof id === "string") returnedByToolIds.add(id);
			}
			continue;
		}
		if (entry.type === "custom_message") {
			if (typeof entry.stageAdmissionKey === "string") alreadyShownIds.add(entry.stageAdmissionKey);
			if (entry.customType === TASK_COMPLETION_MESSAGE_TYPE) {
				const details = entry.details as
					| {
							completionId?: unknown;
							completionIds?: unknown;
							omittedIds?: unknown;
							omittedThroughSeq?: unknown;
							omittedExcludedIds?: unknown;
							recipientSessionId?: unknown;
					  }
					| undefined;
				if (typeof details?.completionId === "string") alreadyShownIds.add(details.completionId);
				if (Array.isArray(details?.completionIds)) {
					for (const id of details.completionIds) if (typeof id === "string") alreadyShownIds.add(id);
				}
				if (Array.isArray(details?.omittedIds)) {
					for (const id of details.omittedIds) if (typeof id === "string") alreadyShownIds.add(id);
				}
				const cardBelongsHere =
					typeof details?.recipientSessionId === "string"
						? details.recipientSessionId === ownSessionId
						: !isForkedSession;
				if (
					cardBelongsHere &&
					typeof details?.omittedThroughSeq === "number" &&
					Number.isFinite(details.omittedThroughSeq)
				) {
					const excludedIds = new Set<string>();
					if (Array.isArray(details.omittedExcludedIds)) {
						for (const id of details.omittedExcludedIds) if (typeof id === "string") excludedIds.add(id);
					}
					omittedRanges.push({ throughSeq: details.omittedThroughSeq, excludedIds });
				}
			}
		}
	}
	// Also include admission keys kept in recovery state for entries outside a tail window.
	if (admissionKeys !== undefined) {
		for (const entry of session.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== "task-completion-intent") continue;
			const data = entry.data as { completionId?: unknown; launchedBy?: unknown } | undefined;
			if (data?.launchedBy !== undefined) continue;
			if (typeof data?.completionId === "string" && admissionKeys.has(data.completionId))
				alreadyShownIds.add(data.completionId);
		}
	}
	return { alreadyShownIds, returnedByToolIds, omittedRanges };
}

/**
 * {@link pendingTaskCompletionIntents}, the interrupted-by-a-restart intents that a command's own saved intent
 * replaces, and per-intent sequence + timestamp metadata for deterministic resume selection.
 */
function pendingTaskCompletionsDetailed(session: NoticeRecordsSource): {
	readonly pending: TaskCompletionEnvelope[];
	readonly replaced: ReadonlySet<string>;
	readonly meta: ReadonlyMap<string, { readonly seq: number; readonly entryTimestampMs?: number }>;
} {
	const acknowledged = session.getSessionRecoveryState?.().acknowledgedIntentIds;
	const settled = acknowledged?.length ? new Set(acknowledged) : undefined;
	const pending = new Map<string, TaskCompletionEnvelope>();
	const replaced = new Set<string>();
	const meta = new Map<string, { readonly seq: number; readonly entryTimestampMs?: number }>();
	const entries = session.getEntries();
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.type !== "custom") continue;
		if (entry.customType === "task-completion-intent") {
			const envelope = entry.data as TaskCompletionEnvelope;
			if (envelope.fallbackId !== undefined) replaced.add(envelope.fallbackId);
			if (settled?.has(entry.id)) continue;
			pending.set(envelope.completionId, envelope);
			const seq = session.getEntrySeq?.(entry.id) ?? index;
			const parsedTs = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
			meta.set(envelope.completionId, {
				seq,
				...(Number.isFinite(parsedTs) ? { entryTimestampMs: parsedTs } : {}),
			});
		} else if (entry.customType === "task-completion-ack") {
			pending.delete((entry.data as { completionId: string }).completionId);
		}
	}
	return { pending: [...pending.values()], replaced, meta };
}
