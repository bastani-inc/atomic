import {
	type DetachedToolResult,
	type ExtensionAPI,
	type ExtensionContext,
	reportDebugAsync,
	type SessionEntry,
	sliceHead,
	type TaskElapsedSpan,
} from "@bastani/atomic";
import type { WorktreeRootMapping } from "../../../../coding-agent/src/core/resume/path-mapping.ts";
import type { AgentSource } from "../../agents/agent-types.js";
import type { MaxOutputConfig, OutputMode, RunSyncOptions } from "../../shared/types.js";
import { launchRequestedModel } from "../shared/model-fallback.js";
import {
	isReleasedChildError,
	ReleasedChildError,
	type ReleasedChildErrorCode,
	releasedChildErrorSubject,
} from "./released-child-errors.js";
import { SUBAGENT_RELEASED_WAKE_PROMPT } from "./released-wake-prompt.js";
import { type SubagentChildWorktree, visibleWorktreeRecord } from "./run-worktrees.js";
import {
	findAppendedSubagentChildRecord,
	isSubagentChildRecord,
	isUnsavedSubagentChildRecord,
	loadSubagentChildRecord,
	mergeSubagentChildRecord,
	observeSubagentChildRecord,
	pendingSubagentChildWrites,
	registerSubagentChildRecordReader,
	SUBAGENT_CHILD_RECORD_TYPE,
	SUBAGENT_CHILD_RELEASED_STATUS,
	settleSubagentChildRecord,
	subagentChildRecordNeedsRead,
	subagentChildRecordOf,
	subagentChildRecordsMerging,
	unsavedSubagentChildRecordsOf,
} from "./subagent-child-card-state.js";

import { subagentChildOwnerWriter, subagentChildOwnerWriterSealed } from "./subagent-child-owner.js";

export { isSubagentChildRecord, SUBAGENT_CHILD_RECORD_TYPE, SUBAGENT_CHILD_RELEASED_STATUS };

export interface SubagentChildOwner {
	readonly kind: "session";
	readonly sessionId: string;
}

/**
 * What a stopped child had queued and not read, as a record keeps it. Resume delivers each message as written, except
 * that a first message flagged `taskExpands` is the child's original task it never read, prompted as a fresh launch
 * prompts it (prompt templates expanded, commands run). Records written before Atomic recorded the flag have none;
 * their first held message keeps the handling it had then (see {@link heldTaskExpands}).
 */
export interface SubagentChildHeldMessages {
	/** A transfer carries unread messages into a new owner before its first task is admitted. */
	readonly taskId?: string;
	readonly messages: readonly string[];
	readonly taskExpands?: boolean;
	/**
	 * Every message is one the child was sent: written since a wake's own prompt is never held, so a message with that
	 * prompt's text is delivered like any other. Absent in records written before, which may hold the wake prompt.
	 */
	readonly withoutWakePrompt?: true;
	/**
	 * No message is a copy of a late result: written since a woken child reads those in a notice, never as a message.
	 * Absent in records written before, which may hold one (see `withoutLegacyLateMessages`).
	 */
	readonly withoutLateResults?: true;
	/**
	 * No message is Atomic's own continuation (after a restart, or of a resume): written since a child reads those in its
	 * resume note. Absent in records written before, whose messages with a continuation's text are that continuation.
	 */
	readonly withoutContinuations?: true;
}

/** The held messages a finished child attempt reports, in the form `recordChild` takes them. */
export interface SubagentChildPendingMessages {
	readonly messages: readonly string[];
	readonly taskExpands: boolean;
	readonly withoutWakePrompt?: true;
	readonly withoutLateResults?: true;
	readonly withoutContinuations?: true;
}

/**
 * Whether a record's first held message is the child's original task it never read. A record written before Atomic
 * recorded `taskExpands` keeps the handling resume gave its first held message then: prompted as a task.
 */
export function heldTaskExpands(held: SubagentChildHeldMessages): boolean {
	return held.taskExpands ?? true;
}

/** A child result's unread messages, if it has any. */
export function pendingMessagesOfResult(result: {
	readonly pendingMessages?: readonly string[];
	readonly pendingTaskExpands?: boolean;
}): SubagentChildPendingMessages | undefined {
	if (!result.pendingMessages?.length) return undefined;
	return {
		messages: result.pendingMessages,
		taskExpands: result.pendingTaskExpands === true,
		withoutWakePrompt: true,
		withoutLateResults: true,
		withoutContinuations: true,
	};
}

/**
 * A result held for a child, with the number its record gave it as it was held (`heldToolResultSeq`): what the call it
 * is for is kept under once a wake binds it (`heldToolResultCalls`).
 */
export interface SubagentChildHeldToolResult extends DetachedToolResult {
	readonly heldSeq?: number;
}

/** A detached tool call a released child waits on. */
export interface SubagentChildWaitingCall {
	readonly toolCallId: string;
	readonly toolName: string;
	/**
	 * The entry that issued the call in the child's transcript, as its release found it: it tells the call apart from an
	 * earlier one a provider gave the same id (#3274). Records of earlier versions name none.
	 */
	readonly callEntryId?: string;
	/** Broker-routed reply wait, recorded after the question was delivered. */
	readonly replyWait?: {
		readonly questionId: string;
		readonly deadline: number;
		readonly from: string;
		readonly retryCount?: number;
	};
}

/**
 * A detached call a wake answered "still running" (#5014): its result still comes from the owner process that answered
 * it, so a record from another generation means the call died with that process.
 */
export interface SubagentChildStillRunningCall {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly ownerGeneration: string;
	/** The entry that issued the call, when the wake knew it: it tells the call apart from another with its id (#3274). */
	readonly callEntryId?: string;
}

/**
 * The latest record for a child id is authoritative. Session recovery restores `running` children;
 * explicit `resume` can also reopen a settled child unless its `terminalStatus` is `killed` or `gone`.
 */
export interface SubagentChildRecord {
	readonly version: 1;
	readonly childId: string;
	readonly runId: string;
	readonly index: number;
	readonly agent: string;
	/**
	 * Where the agent definition the launch resolved came from. The same name can be defined by more than one source,
	 * and its definition sets the child's system prompt, skills and inherited project context. Records written before
	 * Atomic recorded it have none, and restore looks the agent up in the default scope.
	 */
	readonly agentSource?: AgentSource;
	/** Whether the child was launched with `context: "fork"`, which shapes its Intercom bridge; absent means fresh. */
	readonly forked?: boolean;
	readonly state: "running" | "terminal";
	/** Time of this execution at the record, retained for launch cards after the task host is gone. */
	readonly elapsedMs?: number;
	/** The span of this launch; null while queued, superseding any earlier launch of the same child. */
	readonly elapsedSpan?: TaskElapsedSpan | null;
	readonly cwd: string;
	readonly owner: SubagentChildOwner;
	readonly depth?: number;
	readonly maxDepth?: number;
	readonly taskId?: string;
	/** Id of the child's own session; with no `childSessionFile` it is reopened by id from the owner's session store. */
	readonly childSessionId?: string;
	/** Present only for file-backed (JSONL) child sessions; database-backed sessions have no session file. */
	readonly childSessionFile?: string;
	/**
	 * When the child's own session last recorded a worktree snapshot a turn captured, as of its latest run: its owner's
	 * resume restores a checkout from it when it is newer than the owner's own snapshot of that checkout.
	 */
	readonly worktreeCapturedAt?: string;
	/** The model (`provider/id`) and thinking level the child actually started on, once its session was created. */
	readonly launchModel?: string;
	readonly launchThinkingLevel?: string;
	readonly launchTools?: readonly string[];
	readonly transferredFrom?: string;
	/** Number of completed handoffs. The original owner is generation zero. */
	readonly transferGeneration?: number;
	readonly transfer?: { readonly to: string; readonly previousStatus: string };
	/**
	 * The leaf entry of the child's own session when its launch model and thinking level were recorded (`null`
	 * for an empty session). Model and thinking changes the child's session records after it are the child's own.
	 */
	readonly launchLeafId?: string | null;
	readonly launchLeafSeq?: number;
	/**
	 * What the launch asked the child to do, as one short line (see {@link summarizeSubagentTask}), so a child that
	 * cannot be restored is still told apart and can be relaunched (#4660). Absent for a resumed child, whose message
	 * is not its task, and in records written before Atomic recorded it.
	 */
	readonly task?: string;
	/**
	 * The label its launch's task had (the task's first line), which every later attempt's task keeps whatever it
	 * resumes or wakes with. Absent for a resumed child's record and in records written before Atomic recorded it.
	 */
	readonly title?: string;
	readonly intercomTarget?: string;
	readonly intercomGroup?: string;
	readonly orchestratorTarget?: string;
	/** The `worktree: true` worktree the child runs in, so resume can recreate it from the run's base. */
	readonly worktree?: SubagentChildWorktree;
	readonly terminalStatus?: string;
	/**
	 * The user paused the running child from its chat (Esc) and its next turn has not started: session recovery restores
	 * it paused, prompted with nothing, until the user continues it. Written `false` once it no longer is; absent in
	 * records of a child never paused and in records written before Atomic recorded it, which restore as before.
	 */
	readonly pausedByUser?: boolean;
	/**
	 * The leaf entry of the child's own session when the user paused it (`null` for an empty session). The pause holds
	 * only while no user message reached that session since: records merge field by field, so a version that does not
	 * record pauses leaves `pausedByUser` as it was when it continues the child. Absent in records without
	 * `pausedByUser`, and in records written before Atomic recorded the entry, whose pause holds as it did then.
	 */
	readonly pausedAtLeafId?: string | null;
	/**
	 * Steering and follow-up messages the child had queued but not read when pause or quit stopped
	 * task `taskId`, in order. Resume delivers them once, before its own message; a later task's record supersedes them.
	 */
	readonly heldMessages?: SubagentChildHeldMessages;
	/** How a child admitted while it waited for a slot in its run was launched, so it can start fresh after a restart. */
	readonly launch?: SubagentChildLaunch;
	/**
	 * What the child inherited from its owner when it was admitted. Restore and resume use it, never the reopened
	 * owner's current model and thinking level, and with it `intercomGroup` is exactly the launch's: absent means none.
	 * Records written before Atomic recorded it have none, and take those from the owner as it is now.
	 */
	readonly inherited?: SubagentChildInheritance;
	/**
	 * The model the launch named, in its call or its agent: the child runs only it and its agent's own fallbackModels.
	 * Absent for a launch on its parent's model or an auto-routed one, and in records written before Atomic recorded
	 * it, which restore with the parent's model and the settings chain as fallbacks (#4188).
	 */
	readonly namedModel?: string;
	/** The model the launch asked for, reported beside the one the child ran on; see `launchRequestedModel` (#4188). */
	readonly requestedModel?: string;
	/**
	 * The concurrency limit of the run that dispatched the child, as plain data: a woken or resumed child waits for a slot
	 * under it when no sibling in this process still holds the run's scheduler (#4856). Absent for a launch outside a run
	 * scheduler.
	 */
	readonly runConcurrency?: number;
	/**
	 * The task heartbeat cadence the launch chose, which every wake, resume and restore launches with again; `0` disables.
	 * Absent when the launch used the owner default (#4856).
	 */
	readonly heartbeatMs?: number;
	/**
	 * The detached tool calls a released child is waiting on (#4326): its run ended with them still running, and their
	 * results wake it. Empty once nothing is outstanding.
	 */
	readonly waitingOn?: readonly SubagentChildWaitingCall[];
	/**
	 * The calls its wakes answered "still running" whose results have not reached it yet (#5014). Kept across its later
	 * runs and releases until a wake delivers the result, or until another owner generation reports the call interrupted.
	 */
	readonly stillRunning?: readonly SubagentChildStillRunningCall[];
	/**
	 * The Intercom session id a released child was registered under. The broker reserves it with the child's name, so a
	 * reply or a send addressed to that id still reaches the hold that wakes the child (#4326).
	 */
	readonly releasedIntercomId?: string;
	/**
	 * Results of its detached calls that arrived while the child could not take them (paused, quit, or live in another
	 * attempt), in arrival order. The next wake or resume delivers them once; empty after that.
	 */
	readonly heldToolResults?: readonly SubagentChildHeldToolResult[];
	/** The last `heldSeq` a held result was given. */
	readonly heldToolResultSeq?: number;
	/**
	 * By `heldSeq`, the entry that issued the call each held result is for, once a wake read the child's transcript back
	 * for it. A later read-back goes back to that call rather than to a newer one a provider gave the same id (#3274), so
	 * a result a run saved, whose release the owner did not record, is still found saved, never taken for the newer
	 * call's; and a result for that newer call is held beside it. Kept apart from the results, so a wake records it in a
	 * record of its own without writing them again.
	 */
	readonly heldToolResultCalls?: Readonly<Record<string, string>>;
	/**
	 * Notices of finished background tasks the child launched that reached it while it could not take them (released,
	 * paused or quit), in arrival order. Its next run that saves them delivers each as the notice a running child gets,
	 * never as a message; empty after that. Records written before Atomic kept them held their text as messages instead.
	 */
	readonly heldNotices?: readonly SubagentChildHeldNotice[];
	readonly ownerGeneration?: string;
	readonly wakeFailure?: SubagentChildWakeFailure;
	/**
	 * The restores of the session the child was launched in, which Atomic before 0.11.0 recorded and the child's file
	 * tools followed: a checkout the session no longer had, restored into a worktree elsewhere. A child no longer follows
	 * them and new records hold none; a resume names each such worktree still on disk.
	 */
	readonly worktreeRootMappings?: readonly WorktreeRootMapping[];
}

/** A finished background task's notice, as its owner hands it to the child that launched the task. */
export interface SubagentChildHeldNotice {
	readonly customType: string;
	readonly content: string;
	readonly details: { readonly completionId: string; readonly [key: string]: unknown };
}

export interface SubagentChildWakeFailure {
	readonly taskId?: string;
	readonly code: ReleasedChildErrorCode;
	readonly reason: string;
	readonly hint: string;
	readonly reported?: true;
}

export function currentWakeFailure(
	record: Pick<SubagentChildRecord, "taskId" | "wakeFailure">,
): SubagentChildWakeFailure | undefined {
	return record.wakeFailure?.taskId === record.taskId ? record.wakeFailure : undefined;
}

/**
 * The owner's model and thinking level when it admitted the child. A child whose agent and launch pin no model runs
 * on them, and every child falls back to that model.
 */
export interface SubagentChildInheritance {
	/** `provider/id`; absent when the owner had no model. */
	readonly model?: string;
	/** The provider bare model names resolve against. */
	readonly modelProvider?: string;
	readonly thinkingLevel?: string;
}

/**
 * The model a launch with these options named, the one it asked for and its own constraints, as a record keeps them
 * (#4188). A restored launch keeps those of its original launch, not the model it continues on.
 */
export function subagentChildModelChoice(
	options: RunSyncOptions,
	agent?: { readonly model?: string },
): Pick<SubagentChildRecord, "namedModel" | "requestedModel"> {
	const named = options.requestedModel ?? options.modelOverride ?? agent?.model;
	const namedModel = options.runsNamedModel === false || named === "auto" ? undefined : named;
	const requestedModel = launchRequestedModel(agent, options);
	return {
		...(namedModel ? { namedModel } : {}),
		...(requestedModel ? { requestedModel } : {}),
	};
}

export const TASK_SUMMARY_LIMIT = 300;

/** A task on one line, cut at {@link TASK_SUMMARY_LIMIT} characters. */
export function summarizeSubagentTask(task: string): string {
	const line = task.replace(/\s+/g, " ").trim();
	return line.length > TASK_SUMMARY_LIMIT ? `${sliceHead(line, TASK_SUMMARY_LIMIT - 1)}…` : line;
}

/** The task a record keeps for a launch with these options; a resumed child keeps none, since its message is not a task. */
export function subagentChildTask(task: string, options: RunSyncOptions): Pick<SubagentChildRecord, "task"> {
	return options.resumeSession === true || task.trim() === "" ? {} : { task: summarizeSubagentTask(task) };
}

/**
 * The label a record keeps for a launch with these options: its task's first line, as its task is labelled. A resumed
 * child keeps none: its message is not its task, and its launch's label stays the record's.
 */
export function subagentChildTitle(task: string, options: RunSyncOptions): Pick<SubagentChildRecord, "title"> {
	const title = options.resumeSession === true ? undefined : firstLine(task);
	if (title === undefined) return {};
	return { title: title.length > TASK_SUMMARY_LIMIT ? `${sliceHead(title, TASK_SUMMARY_LIMIT - 1)}…` : title };
}

/** The first line of `text` with anything other than white space on it, as a task's label is. */
function firstLine(text: string): string | undefined {
	return text
		.split("\n")
		.find((line) => line.trim() !== "")
		?.replace(/\r$/, "");
}

/** What a launch with these options inherits from its owner; see {@link SubagentChildInheritance}. */
export function subagentChildInheritance(options: RunSyncOptions): SubagentChildInheritance {
	return {
		...(options.currentModel ? { model: options.currentModel } : {}),
		...(options.preferredModelProvider ? { modelProvider: options.preferredModelProvider } : {}),
		...(options.currentThinkingLevel ? { thinkingLevel: options.currentThinkingLevel } : {}),
	};
}

/**
 * What a child that has not started yet needs to start as a new launch after Atomic restarts, when nothing of its
 * launch is left in the process: only what its original launch already had, and never a credential or capability.
 * The agent, cwd, worktree, run identity, Intercom identity and held messages are the record's own fields.
 */
export interface SubagentChildLaunch {
	/** The prompt the child runs, with every instruction its launch added. */
	readonly task: string;
	/** The task as the caller gave it, which its task host shows. */
	readonly intentTask?: string;
	/**
	 * The session a `context: "fork"` launch branched from its owner's conversation before admission, which the child
	 * starts on: its id, in the owner's session store, and its file when that store keeps one.
	 */
	readonly forkSession?: { readonly id: string; readonly file?: string };
	/**
	 * A fresh child whose session is created in its owner's session store once it starts, rather than as a file in
	 * `sessionDir`, which is kept for releases that do not read this.
	 */
	readonly ownerStore?: true;
	readonly sessionDir?: string;
	readonly modelOverride?: string;
	readonly skills?: readonly string[];
	readonly outputPath?: string;
	readonly outputMode?: OutputMode;
	readonly maxOutput?: MaxOutputConfig;
}

/** The launch data of a child about to wait for a slot in its run; see {@link SubagentChildLaunch}. */
export function subagentChildLaunch(
	task: string,
	intentTask: string | undefined,
	options: RunSyncOptions,
): SubagentChildLaunch {
	const forkSession = options.resumeSession ? undefined : options.sessionManager;
	const forkSessionFile = forkSession?.getSessionFile();
	return {
		task,
		...(intentTask === undefined ? {} : { intentTask }),
		...(forkSession
			? {
					forkSession: {
						id: forkSession.getSessionId(),
						...(forkSessionFile ? { file: forkSessionFile } : {}),
					},
				}
			: {}),
		...(options.sessionStore && !forkSession ? { ownerStore: true as const } : {}),
		...(options.sessionDir ? { sessionDir: options.sessionDir } : {}),
		...(options.modelOverride ? { modelOverride: options.modelOverride } : {}),
		...(options.skills ? { skills: options.skills } : {}),
		...(options.outputPath ? { outputPath: options.outputPath } : {}),
		...(options.outputMode ? { outputMode: options.outputMode } : {}),
		...(options.maxOutput ? { maxOutput: options.maxOutput } : {}),
	};
}

export type SubagentChildRecordInput = Omit<SubagentChildRecord, "version" | "childId" | "owner">;

export interface SubagentChildRecordSink {
	/** The session that owns the children this sink records; their wake keys are under it (#4326). */
	readonly ownerSessionId?: string;
	record(input: SubagentChildRecordInput): void;
	/** Settles once every record this sink was given has been appended. */
	flushed?(): Promise<void>;
	/** Settles once the latest record this sink was given is appended: `false` when it could not be. */
	saved?(): Promise<boolean>;
	clearHeldToolResults?(
		childId: string,
		toolCallIds: readonly string[],
		given?: readonly SubagentGivenToolResult[],
	): Promise<void>;
	/** Keep notices for a released or stopped child, for its next wake or resume; see {@link holdSubagentChildNotices}. */
	holdNotices?(childId: string, notices: readonly SubagentChildHeldNotice[]): Promise<HeldMessagesOutcome>;
	clearHeldNotices?(childId: string, completionIds: readonly string[]): Promise<void>;
}

/** Session recovery restores children that had not settled. */
export function isRestorableSubagentChild(record: SubagentChildRecord): boolean {
	return record.state === "running";
}

/** `terminalStatus` of a child that could not be restored after a restart and was reported gone to its owner. */
export const SUBAGENT_CHILD_GONE_STATUS = "gone";

export function subagentChildId(runId: string, index: number): string {
	return `${runId}:${index}`;
}

export function subagentChildOwner(ctx: Pick<ExtensionContext, "sessionManager">): SubagentChildOwner {
	return { kind: "session", sessionId: ctx.sessionManager.getSessionId() };
}

// A replacement generation must neither overtake a pending save nor lose a stop requested by its predecessor.
function newRecordState() {
	return {
		appendChains: new Map<string, Promise<void>>(),
		stopRequests: new Map<string, SubagentChildStopStatus>(),
		pendingRecordFailures: new Map<string, ChildRecordFailureNotice>(),
	};
}
const RECORD_STATE = Symbol.for("@bastani/subagents/child-record-writes@1");
const processRecords = globalThis as { [RECORD_STATE]?: ReturnType<typeof newRecordState> };
processRecords[RECORD_STATE] ??= newRecordState();
const { appendChains, stopRequests, pendingRecordFailures } = processRecords[RECORD_STATE];

// An Error's stack or cause can reach the entire session that failed to append. Keep the facts, not those frames.
let lastFailure: (Pick<ReleasedChildError, "code" | "fields"> & ErrorOptions) | undefined;

/** Failed appends of child records, counted so a record that could not be saved is not lost silently. */
export const subagentChildRecordFailures = {
	count: 0,
	get last(): ReleasedChildError | undefined {
		if (!lastFailure) return undefined;
		const { code, fields, cause } = lastFailure;
		return new ReleasedChildError(code, fields, { cause: cause instanceof WeakRef ? cause.deref() : cause });
	},
};

interface ChildRecordFailureNotice {
	readonly childId?: string;
	readonly code: string;
	readonly message: string;
	readonly hint: string;
}

function logRecordAfterClose(
	ownerSessionId: string,
	fields: Pick<ReleasedChildError["fields"], "childId" | "state" | "terminalStatus">,
): void {
	void reportDebugAsync("storage", "subagent-child-record-after-close", {
		ownerSessionId,
		childId: fields.childId,
		state: fields.state,
		terminalStatus: fields.terminalStatus,
	});
}

/** Record one owner-scoped notice without retaining the error or its cause. */
export function observeChildRecordFailure(ownerSessionId: string, error: ReleasedChildError): void {
	const { code, fields, cause } = error;
	// The owner drains settlement writes before sealing. A callback after that fence can't save through this owner;
	// don't make the quit noisy or leave a stale failure notice for the session's next open.
	if (code === "record-append-failed" && cause instanceof Error && "code" in cause && cause.code === "SessionClosed") {
		logRecordAfterClose(ownerSessionId, fields);
		return;
	}
	subagentChildRecordFailures.count += 1;
	lastFailure = {
		code,
		fields,
		cause: (typeof cause === "object" && cause !== null) || typeof cause === "function" ? new WeakRef(cause) : cause,
	};
	pendingRecordFailures.set(ownerSessionId, {
		...(error.fields.childId === undefined ? {} : { childId: error.fields.childId }),
		code: error.code,
		message: error.message,
		hint: error.hint,
	});
}

/** Take the owner's latest unreported failure once, leaving other owners' failures untouched. */
export function takeChildRecordFailure(ownerSessionId: string, childId?: string): ChildRecordFailureNotice | undefined {
	const failure = pendingRecordFailures.get(ownerSessionId);
	if (failure === undefined || (childId !== undefined && failure.childId !== childId)) return undefined;
	pendingRecordFailures.delete(ownerSessionId);
	return failure;
}

/**
 * Make a child's latest record readable in this step of its owner's order: one that left its session's window is read
 * from that session, and stays in memory until the child's next observation merges over it. Undefined when there is
 * nothing to read, so the step goes on at once. Read the record right after this, so no observation made while it was
 * read is written over.
 */
function recordReadable(ownerSessionId: string, childId: string): Promise<unknown> | undefined {
	if (!subagentChildRecordNeedsRead(ownerSessionId, childId)) return undefined;
	return loadSubagentChildRecord(ownerSessionId, childId, { keep: true });
}

/** Run `step` after every earlier step of this owner. The result rejects when `step` does; later steps still run. */
function inOrder(ownerSessionId: string, step: () => Promise<void>): Promise<void> {
	// A record observed after this step is written after it, never in a batch queued before it.
	openBatches.delete(ownerSessionId);
	const run = (appendChains.get(ownerSessionId) ?? Promise.resolve()).then(step);
	const settled = run.catch(() => undefined);
	appendChains.set(ownerSessionId, settled);
	void settled.then(() => {
		if (appendChains.get(ownerSessionId) === settled) appendChains.delete(ownerSessionId);
	});
	return run;
}

function recordAppendFailure(record: SubagentChildRecord, error: Error): ReleasedChildError {
	return new ReleasedChildError(
		"record-append-failed",
		{
			ownerSessionId: record.owner.sessionId,
			childId: record.childId,
			state: record.state,
			...(record.terminalStatus === undefined ? {} : { terminalStatus: record.terminalStatus }),
		},
		{ cause: error },
	);
}

function asRecordFailure(record: SubagentChildRecord, error: Error): ReleasedChildError {
	return isReleasedChildError(error) ? error : recordAppendFailure(record, error);
}

/** Append `record`, already observed as its child's full latest record, and point the index at its entry. */
async function appendObserved(atomic: Pick<ExtensionAPI, "appendEntry">, record: SubagentChildRecord): Promise<void> {
	pendingSubagentChildWrites.add(record);
	try {
		await atomic.appendEntry(SUBAGENT_CHILD_RECORD_TYPE, record);
	} catch (error) {
		throw recordAppendFailure(record, error as Error);
	} finally {
		pendingSubagentChildWrites.delete(record);
	}
	settleSubagentChildRecord(record);
}

/** What writes an owner's records: several in one write of its session when it can. */
type RecordWriter = Pick<ExtensionAPI, "appendEntry"> & Partial<Pick<ExtensionAPI, "appendEntries">>;

/**
 * Records of one owner waiting for their turn in its order, written together when it comes: every record observed while
 * the owner's earlier writes run joins the one batch waiting behind them, so a backlog costs one write, not one each,
 * and a child's record is saved within about a write of being observed however many children its owner runs.
 */
interface RecordBatch {
	readonly atomic: RecordWriter;
	readonly records: SubagentChildRecord[];
	/** The records whose write failed, and why. */
	readonly failed: Map<SubagentChildRecord, Error>;
	done?: Promise<void>;
}

/** Per owner, the batch waiting for its turn that records join, until its write starts or another step queues. */
const openBatches = new Map<string, RecordBatch>();

/** Write `records` of one owner in order, in one write when `atomic` can, and point the index at each entry. */
async function appendObservedTogether(atomic: RecordWriter, batch: RecordBatch): Promise<void> {
	const { records } = batch;
	for (const record of records) pendingSubagentChildWrites.add(record);
	try {
		// Read once, as the write starts: a writer that can't write them together now writes each, keeping each one's outcome.
		const appendEntries = atomic.appendEntries;
		if (records.length > 1 && appendEntries !== undefined) {
			try {
				await appendEntries.call(
					atomic,
					records.map((data) => ({ customType: SUBAGENT_CHILD_RECORD_TYPE, data })),
				);
			} catch (error) {
				for (const record of records) batch.failed.set(record, error as Error);
			}
		} else
			for (const record of records)
				try {
					await atomic.appendEntry(SUBAGENT_CHILD_RECORD_TYPE, record);
				} catch (error) {
					batch.failed.set(record, error as Error);
				}
	} finally {
		for (const record of records) pendingSubagentChildWrites.delete(record);
	}
	// Entries a batch wrote may lie that many entries further from the session's leaf.
	for (const record of records) if (!batch.failed.has(record)) settleSubagentChildRecord(record, records.length);
}

/** Queue `record` in its owner's order, joining the batch that waits there for its turn, if any. */
function appendBatched(atomic: RecordWriter, record: SubagentChildRecord): Promise<void> {
	const owner = record.owner.sessionId;
	let batch = openBatches.get(owner);
	if (batch === undefined || batch.atomic !== atomic) {
		const created: RecordBatch = { atomic, records: [], failed: new Map() };
		created.done = inOrder(owner, async () => {
			if (openBatches.get(owner) === created) openBatches.delete(owner);
			await appendObservedTogether(atomic, created);
		});
		openBatches.set(owner, created);
		batch = created;
	}
	batch.records.push(record);
	const joined = batch;
	return joined.done!.then(() => {
		const error = joined.failed.get(record);
		if (error !== undefined) throw recordAppendFailure(record, error);
	});
}

/**
 * Append records of one owner in order, across every sink of that owner. Each is the child's complete record: what
 * it records merged over its latest one, so the index points at one entry (#4395). A failed append is counted, not
 * lost.
 */
/** Settles once `record` is appended: `true`, or `false` when appending it failed, which is reported as a failure. */
function appendInOrder(atomic: RecordWriter, record: SubagentChildRecord): Promise<boolean> {
	// Do not project an observation that is already too late to save. Otherwise the next open can merge its
	// unsaved fields into a newer record and write them back with the reopened owner's authority.
	if (subagentChildOwnerWriterSealed(atomic)) {
		logRecordAfterClose(record.owner.sessionId, record);
		return Promise.resolve(false);
	}
	const full = observeSubagentChildRecord(record);
	pendingSubagentChildWrites.add(full);
	return appendBatched(atomic, full).then(
		() => true,
		(error: Error) => {
			observeChildRecordFailure(full.owner.sessionId, asRecordFailure(full, error));
			return false;
		},
	);
}

/**
 * Save one complete record of each child of `ownerSessionId` whose latest record is not saved as one entry, as when
 * its session holds only the partial records an older Atomic wrote (#4395). Queued in the owner's append order, which
 * a wake waits for. Settles once each is appended; a failed append is counted, not lost.
 */
export async function saveUnsavedSubagentChildRecords(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
): Promise<void> {
	// Newer records of a child whose earlier ones left the window are saved whole, merged over those.
	const merging = subagentChildRecordsMerging(ownerSessionId);
	if (merging !== undefined) await merging;
	for (const record of unsavedSubagentChildRecordsOf(ownerSessionId)) {
		if (pendingSubagentChildWrites.has(record)) continue;
		void inOrder(ownerSessionId, async () => {
			if (isUnsavedSubagentChildRecord(record)) await appendObserved(atomic, record);
		}).catch((error: Error) => {
			observeChildRecordFailure(ownerSessionId, asRecordFailure(record, error));
		});
	}
	await subagentChildRecordsAppended(ownerSessionId);
}

/** Settles once every record of this owner handed to a sink so far has been appended. */
export function subagentChildRecordsAppended(ownerSessionId: string): Promise<void> {
	return appendChains.get(ownerSessionId) ?? Promise.resolve();
}

export function saveChildTransfer(
	atomic: RecordWriter,
	record: SubagentChildRecord,
	current: () => boolean,
): Promise<void> {
	return inOrder(record.owner.sessionId, async () => {
		if (!current()) throw new Error("Subagent ownership changed before the transfer completed.");
		await atomic.appendEntry(SUBAGENT_CHILD_RECORD_TYPE, record);
		observeSubagentChildRecord(record, false, findAppendedSubagentChildRecord(record));
	});
}

/** Append child records to the owning session in launch order. */
export function createSubagentChildRecordSink(
	atomic: RecordWriter,
	ctx: Pick<ExtensionContext, "sessionManager">,
): SubagentChildRecordSink {
	const owner = subagentChildOwner(ctx);
	atomic = subagentChildOwnerWriter(atomic, ctx.sessionManager);
	registerSubagentChildRecordReader(ctx.sessionManager);
	let appended: Promise<boolean> = Promise.resolve(true);
	return {
		ownerSessionId: owner.sessionId,
		record(input) {
			const record: SubagentChildRecord = {
				version: 1,
				childId: subagentChildId(input.runId, input.index),
				owner,
				...input,
			};
			appended = appendInOrder(atomic, record);
		},
		flushed: () => appended.then(() => undefined),
		saved: () => appended,
		clearHeldToolResults: (childId, toolCallIds, given) =>
			clearSubagentChildHeldToolResults(atomic, owner.sessionId, childId, toolCallIds, given),
		holdNotices: (childId, notices) => holdSubagentChildNotices(atomic, owner.sessionId, childId, notices),
		clearHeldNotices: (childId, completionIds) =>
			clearSubagentChildHeldNotices(atomic, owner.sessionId, childId, completionIds),
	};
}

/** Whether held messages were kept, and for which kind of stopped child: a released one is woken for them. */
export type HeldMessagesOutcome = "released" | "stopped" | "not-held";

const STOPPED_STATUSES: ReadonlySet<string | undefined> = new Set(["paused", "quit"]);

/**
 * Add `messages` after the ones a released or stopped child already holds for its current task, in the owner's
 * append order, so its next wake or resume delivers them once. A child that runs again or has ended holds nothing:
 * the caller delivers the messages some other way.
 */
export async function holdSubagentChildMessages(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
	childId: string,
	messages: readonly string[],
): Promise<HeldMessagesOutcome> {
	let outcome: HeldMessagesOutcome = "not-held";
	await inOrder(ownerSessionId, async () => {
		const reading = recordReadable(ownerSessionId, childId);
		if (reading !== undefined) await reading;
		const latest = subagentChildRecordOf(ownerSessionId, childId);
		if (latest?.state !== "terminal") return;
		const kind =
			latest.terminalStatus === SUBAGENT_CHILD_RELEASED_STATUS
				? "released"
				: STOPPED_STATUSES.has(latest.terminalStatus)
					? "stopped"
					: undefined;
		if (kind === undefined || latest.taskId === undefined) return;
		const held = latest.heldMessages?.taskId === latest.taskId ? latest.heldMessages : undefined;
		await appendObserved(
			atomic,
			observeSubagentChildRecord({
				...latest,
				heldMessages: {
					taskId: latest.taskId,
					messages: [...messagesSent(held), ...messages],
					taskExpands: held?.taskExpands ?? false,
					withoutWakePrompt: true,
					// Messages an earlier build held may include its copies of late results or its continuations: they keep
					// saying so.
					...(held === undefined || held.withoutLateResults === true ? { withoutLateResults: true } : {}),
					...(held === undefined || held.withoutContinuations === true ? { withoutContinuations: true } : {}),
				},
			}),
		);
		outcome = kind;
	});
	return outcome;
}

/**
 * Add `notices` after the ones a released or stopped child already holds, in the owner's append order, each once, so its
 * next run delivers them as notices. A child that runs again or has ended holds none: the caller delivers them some other
 * way.
 */
export async function holdSubagentChildNotices(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
	childId: string,
	notices: readonly SubagentChildHeldNotice[],
): Promise<HeldMessagesOutcome> {
	let outcome: HeldMessagesOutcome = "not-held";
	await inOrder(ownerSessionId, async () => {
		const reading = recordReadable(ownerSessionId, childId);
		if (reading !== undefined) await reading;
		const latest = subagentChildRecordOf(ownerSessionId, childId);
		if (latest?.state !== "terminal") return;
		const kind =
			latest.terminalStatus === SUBAGENT_CHILD_RELEASED_STATUS
				? "released"
				: STOPPED_STATUSES.has(latest.terminalStatus)
					? "stopped"
					: undefined;
		if (kind === undefined) return;
		const held = [...(latest.heldNotices ?? [])];
		for (const notice of notices)
			if (!held.some((kept) => kept.details.completionId === notice.details.completionId)) held.push(notice);
		await appendObserved(atomic, observeSubagentChildRecord({ ...latest, heldNotices: held }));
		outcome = kind;
	});
	return outcome;
}

/** Stop holding the notices of `completionIds`: a run of the child saved them. */
export async function clearSubagentChildHeldNotices(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
	childId: string,
	completionIds: readonly string[],
): Promise<void> {
	await inOrder(ownerSessionId, async () => {
		const reading = recordReadable(ownerSessionId, childId);
		if (reading !== undefined) await reading;
		const latest = subagentChildRecordOf(ownerSessionId, childId);
		const held = latest?.heldNotices ?? [];
		const kept = held.filter((notice) => !completionIds.includes(notice.details.completionId));
		if (latest === undefined || kept.length === held.length) return;
		await appendObserved(atomic, observeSubagentChildRecord({ ...latest, heldNotices: kept }));
	}).catch((error: Error) => {
		observeChildRecordFailure(
			ownerSessionId,
			isReleasedChildError(error)
				? error
				: new ReleasedChildError("record-append-failed", { ownerSessionId, childId }, { cause: error }),
		);
	});
}

/**
 * The messages `held` keeps that the child was sent. A record written before wakes stopped holding their prompt may
 * hold that version's own wake prompt, which its next wake would not have read: it is left out once, here, so the
 * messages held from now on are all read.
 */
function messagesSent(held: SubagentChildHeldMessages | undefined): readonly string[] {
	if (held === undefined) return [];
	return held.withoutWakePrompt
		? held.messages
		: held.messages.filter((message) => message !== SUBAGENT_RELEASED_WAKE_PROMPT);
}

/** `terminalStatus` of a child stopped by `pause` or `quit`; both stay resumable. */
export type SubagentChildStopStatus = "paused" | "quit";

/** Mark the task about to be cancelled so its settlement is recorded as paused or quit, not interrupted. */
export function requestSubagentChildStop(taskId: string, status: SubagentChildStopStatus): void {
	stopRequests.set(taskId, status);
}

export function takeSubagentChildStop(taskId: string): SubagentChildStopStatus | undefined {
	const status = stopRequests.get(taskId);
	stopRequests.delete(taskId);
	return status;
}

/**
 * Append a new latest observation of a child that changes only its state and terminal status. Written in the owner's
 * order over the child's latest record, never over `record`, the caller's earlier copy: that copy would write back
 * what it held then, such as results held or messages queued for the child since (#4845). `record` is used only for a
 * child the index has no record of.
 */
export async function recordSubagentChildStatus(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	record: SubagentChildRecord,
	terminalStatus: string,
): Promise<void> {
	await inOrder(record.owner.sessionId, async () => {
		const reading = recordReadable(record.owner.sessionId, record.childId);
		if (reading !== undefined) await reading;
		const latest = subagentChildRecordOf(record.owner.sessionId, record.childId) ?? record;
		await appendObserved(atomic, observeSubagentChildRecord({ ...latest, state: "terminal", terminalStatus }));
	});
}

/**
 * Record a pause or quit of a child that is not running in this process, in the owner's order, against its latest
 * record (#4845): a released child, or for `quit` a paused one, takes `status`; any other record is left as it is.
 * Returns the child's latest record after it, which tells the caller what the child now is.
 */
export async function recordSubagentChildStop(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	record: SubagentChildRecord,
	status: SubagentChildStopStatus,
): Promise<SubagentChildRecord> {
	let result = record;
	await inOrder(record.owner.sessionId, async () => {
		const reading = recordReadable(record.owner.sessionId, record.childId);
		if (reading !== undefined) await reading;
		const latest = subagentChildRecordOf(record.owner.sessionId, record.childId) ?? record;
		result = latest;
		if (latest.state !== "terminal") return;
		const released = latest.terminalStatus === SUBAGENT_CHILD_RELEASED_STATUS;
		const paused = latest.terminalStatus === "paused";
		if (!released && !(status === "quit" && paused)) return;
		result = observeSubagentChildRecord({ ...latest, terminalStatus: status });
		await appendObserved(atomic, result);
	});
	return result;
}

/**
 * Append a new latest observation of a child that adds tool results to the ones it holds for its next wake. The
 * record is taken from the index when this step's turn comes in the owner's order, never from an earlier snapshot:
 * one made before a later record was written would write that record's state over again. Failing loudly: a result
 * that is not saved must not be dropped.
 */
export async function recordSubagentChildHeldToolResults(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
	childId: string,
	heldToolResults: readonly DetachedToolResult[],
): Promise<SubagentChildRecord> {
	let next: SubagentChildRecord | undefined;
	await inOrder(ownerSessionId, async () => {
		const reading = recordReadable(ownerSessionId, childId);
		if (reading !== undefined) await reading;
		const latest = subagentChildRecordOf(ownerSessionId, childId);
		if (latest === undefined) throw new ReleasedChildError("child-record-missing", { ownerSessionId, childId });
		const held = withHeldToolResults(latest, heldToolResults);
		// Nothing new to hold: nothing is written.
		if (held.heldToolResults?.length === (latest.heldToolResults?.length ?? 0)) {
			next = latest;
			return;
		}
		const record = observeSubagentChildRecord({ ...latest, ...held });
		await appendObserved(atomic, record);
		next = record;
	});
	return next as SubagentChildRecord;
}

/**
 * Let go of the results held for a child with these call ids. With `given`, only the held results a wake gave its run,
 * each by the number it is held under: one held since arrived for a later call a provider gave the same id (#3274). One
 * an earlier version held has no number, and is let go by its id, as before, when the wake gave it.
 */
export async function clearSubagentChildHeldToolResults(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
	childId: string,
	toolCallIds: readonly string[],
	given?: readonly SubagentGivenToolResult[],
): Promise<void> {
	await clearSubagentChildHeldToolResultsWhere(
		atomic,
		ownerSessionId,
		childId,
		(held) =>
			toolCallIds.includes(held.toolCallId) &&
			(given === undefined ||
				given.some((item) => item.toolCallId === held.toolCallId && item.heldSeq === held.heldSeq)),
		toolCallIds,
	);
}

/** A result held for a child, as a wake gives it to its run: by the number it is held under (#3274). */
export interface SubagentGivenToolResult {
	readonly toolCallId: string;
	/** The number it is held under; none for one an earlier version held. */
	readonly heldSeq?: number;
}

/** A result held for a child that a wake gives its run, and how the run reads it. */
export interface SubagentWakeHeldToolResult extends SubagentGivenToolResult {
	/** Read late, in a notice, rather than as its call's own result. */
	readonly late: boolean;
}

/**
 * Let go of the results held for a child that `which` names, and of what their record keeps for them; also of the reply
 * waits of the calls `answered` names, whose results reached the child.
 */
export async function clearSubagentChildHeldToolResultsWhere(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
	childId: string,
	which: (held: SubagentChildHeldToolResult, latest: SubagentChildRecord) => boolean,
	answered: readonly string[] = [],
): Promise<void> {
	await inOrder(ownerSessionId, async () => {
		const reading = recordReadable(ownerSessionId, childId);
		if (reading !== undefined) await reading;
		const latest = subagentChildRecordOf(ownerSessionId, childId);
		if (latest === undefined) return;
		const held = latest.heldToolResults ?? [];
		const cleared = held.filter((result) => which(result, latest));
		const kept = held.filter((result) => !cleared.includes(result));
		// A reply wait ends with its call's result, unless a result of its call is still held. A result of an earlier call
		// a provider gave the same id ends no wait of a later one (#3274).
		const resultOf = (results: readonly SubagentChildHeldToolResult[], call: SubagentChildWaitingCall) =>
			holdsResultOf(
				{ heldToolResults: results, heldToolResultCalls: latest.heldToolResultCalls, waitingOn: latest.waitingOn },
				call,
			);
		const waitingOn = latest.waitingOn?.filter(
			(call) =>
				call.replyWait === undefined ||
				!answered.includes(call.toolCallId) ||
				!resultOf(cleared, call) ||
				resultOf(kept, call),
		);
		if (kept.length === held.length && waitingOn?.length === latest.waitingOn?.length) return;
		const seqs = new Set(kept.flatMap((result) => (result.heldSeq === undefined ? [] : [String(result.heldSeq)])));
		const calls =
			latest.heldToolResultCalls === undefined
				? undefined
				: Object.fromEntries(Object.entries(latest.heldToolResultCalls).filter(([seq]) => seqs.has(seq)));
		await appendObserved(
			atomic,
			observeSubagentChildRecord({
				...latest,
				heldToolResults: kept,
				...(waitingOn === undefined ? {} : { waitingOn }),
				...(calls === undefined ? {} : { heldToolResultCalls: calls }),
			}),
		);
	}).catch((error: Error) => {
		// Nothing awaits some of these: a failure that is not a ReleasedChildError, such as a store that fails a read, is
		// counted like any other, never thrown again from here.
		observeChildRecordFailure(
			ownerSessionId,
			isReleasedChildError(error)
				? error
				: new ReleasedChildError("record-append-failed", { ownerSessionId, childId }, { cause: error }),
		);
	});
}

/**
 * Bind results held for a child to the calls they are for, by `heldSeq` (`SubagentChildRecord.heldToolResultCalls`),
 * before a run is given them. Written as a record of its own that names only the bindings, not the results.
 */
export async function bindSubagentChildHeldToolResults(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
	childId: string,
	calls: ReadonlyMap<number, string>,
): Promise<void> {
	if (calls.size === 0) return;
	await inOrder(ownerSessionId, async () => {
		const reading = recordReadable(ownerSessionId, childId);
		if (reading !== undefined) await reading;
		const latest = subagentChildRecordOf(ownerSessionId, childId);
		if (latest === undefined) return;
		const bound = { ...latest.heldToolResultCalls };
		let added = 0;
		for (const result of latest.heldToolResults ?? []) {
			const call = result.heldSeq === undefined ? undefined : calls.get(result.heldSeq);
			if (call === undefined || bound[String(result.heldSeq)] !== undefined) continue;
			bound[String(result.heldSeq)] = call;
			added++;
		}
		if (added === 0) return;
		const { version, childId: id, owner, runId, index, agent, cwd, state } = latest;
		const bindings: SubagentChildRecord = {
			version,
			childId: id,
			owner,
			runId,
			index,
			agent,
			cwd,
			state,
			heldToolResultCalls: bound,
		};
		// Appended first: a write that fails leaves the bindings unrecorded everywhere, for the next wake to write.
		await appendObserved(atomic, bindings);
		observeSubagentChildRecord(bindings);
	});
}

/**
 * Hold `resultOf` for each call the child was told is still running in an owner generation other than `generation`,
 * in the owner's order, and stop tracking those calls (#5014): the call died with that process, so its result never
 * arrives, and the held result tells the child so once. Undefined when there was nothing to report.
 */
export async function holdInterruptedStillRunningCalls(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
	childId: string,
	generation: string,
	resultOf: (call: SubagentChildStillRunningCall) => DetachedToolResult,
): Promise<SubagentChildRecord | undefined> {
	return appendInTurn(atomic, ownerSessionId, childId, (latest) => {
		const tracked = latest.stillRunning ?? [];
		const interrupted = tracked.filter((call) => call.ownerGeneration !== generation);
		if (interrupted.length === 0) return undefined;
		// A result that arrived for the call meanwhile is kept over its interrupted one, also once a wake bound it. The
		// interrupted result of a call known by its entry is bound to that call as it is held: never taken for the result
		// of a later call a provider gave the same id (#3274).
		const kept = [...(latest.heldToolResults ?? [])];
		const calls = { ...latest.heldToolResultCalls };
		let seq = heldToolResultSeqOf(latest);
		for (const call of interrupted) {
			const result = resultOf(call);
			if (holdsResultOf({ heldToolResults: kept, heldToolResultCalls: calls, waitingOn: latest.waitingOn }, call))
				continue;
			seq += 1;
			kept.push({ ...result, heldSeq: seq });
			if (call.callEntryId !== undefined) calls[String(seq)] = call.callEntryId;
		}
		return {
			...latest,
			heldToolResults: kept,
			heldToolResultSeq: seq,
			...(latest.heldToolResultCalls === undefined && Object.keys(calls).length === 0
				? {}
				: { heldToolResultCalls: calls }),
			stillRunning: tracked.filter((call) => call.ownerGeneration === generation),
		};
	});
}

/** The entry of the call `held`, a result held for `record`'s child, is for, once a wake bound it (#3274). */
export function heldToolResultCall(
	record: Pick<SubagentChildRecord, "heldToolResultCalls">,
	held: SubagentChildHeldToolResult,
): string | undefined {
	return held.heldSeq === undefined ? undefined : record.heldToolResultCalls?.[String(held.heldSeq)];
}

/**
 * Whether `record` already holds the result a call with id `toolCallId` gives: one held for that id and not bound to a
 * call. One a wake bound is the result of the call it was given for; a later call a provider gave the same id (#3274)
 * has a result of its own.
 */
export function holdsToolResultFor(
	record: Pick<SubagentChildRecord, "heldToolResults" | "heldToolResultCalls">,
	toolCallId: string,
): boolean {
	return (record.heldToolResults ?? []).some(
		(held) => held.toolCallId === toolCallId && heldToolResultCall(record, held) === undefined,
	);
}

/**
 * Whether `record` holds the result of `call`, a call its child waits on: one held for its id that no wake bound to a
 * call, or one a wake bound to that call. Where the call names no entry, as in records of earlier versions, any result
 * held for its id is its result, as before (#3274).
 */
export function holdsResultOf(
	record: Pick<SubagentChildRecord, "heldToolResults" | "heldToolResultCalls" | "waitingOn">,
	call: Pick<SubagentChildWaitingCall, "toolCallId" | "callEntryId">,
): boolean {
	// One no wake bound yet is the result of the call the child waits on with its id, where that is another call.
	const waited = record.waitingOn?.find((waiting) => waiting.toolCallId === call.toolCallId)?.callEntryId;
	const unboundIsIts = call.callEntryId === undefined || waited === undefined || waited === call.callEntryId;
	return (record.heldToolResults ?? []).some((held) => {
		if (held.toolCallId !== call.toolCallId) return false;
		const bound = heldToolResultCall(record, held);
		return bound === undefined ? unboundIsIts : call.callEntryId === undefined || bound === call.callEntryId;
	});
}

/**
 * Whether `other` is `held`, a result `record` holds: the same held result, by the number it was held under, or, for a
 * result as it arrived, the one held for its call id that no wake bound yet.
 */
export function sameHeldResult(
	record: Pick<SubagentChildRecord, "heldToolResultCalls">,
	held: SubagentChildHeldToolResult,
	other: SubagentChildHeldToolResult,
): boolean {
	if (held.toolCallId !== other.toolCallId) return false;
	if (other.heldSeq !== undefined) return held.heldSeq === other.heldSeq;
	return heldToolResultCall(record, held) === undefined;
}

/**
 * The last number `record` holds a result under: never one a held result or a binding still names, also where an earlier
 * version dropped the count.
 */
function heldToolResultSeqOf(
	record: Pick<SubagentChildRecord, "heldToolResults" | "heldToolResultCalls" | "heldToolResultSeq">,
): number {
	return Math.max(
		record.heldToolResultSeq ?? 0,
		...(record.heldToolResults ?? []).map((held) => held.heldSeq ?? 0),
		...Object.keys(record.heldToolResultCalls ?? {}).map((key) => Number.parseInt(key, 10) || 0),
	);
}

/** `record`'s held results with `added` after them, each numbered; one it already holds is left out. */
function withHeldToolResults(
	record: Pick<SubagentChildRecord, "heldToolResults" | "heldToolResultCalls" | "heldToolResultSeq">,
	added: readonly SubagentChildHeldToolResult[],
): Pick<SubagentChildRecord, "heldToolResults" | "heldToolResultSeq"> {
	const kept = [...(record.heldToolResults ?? [])];
	let seq = heldToolResultSeqOf(record);
	for (const result of added) {
		if (result.heldSeq !== undefined && kept.some((held) => held.heldSeq === result.heldSeq)) continue;
		if (
			holdsToolResultFor(
				{ heldToolResults: kept, heldToolResultCalls: record.heldToolResultCalls },
				result.toolCallId,
			)
		)
			continue;
		seq += 1;
		kept.push({ ...result, heldSeq: seq });
	}
	return { heldToolResults: kept, heldToolResultSeq: seq };
}

/** Record a reply before its broker acknowledges it; a duplicate or expired question is refused. */
export async function recordSubagentChildReply(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
	childId: string,
	questionId: string,
	result: DetachedToolResult,
	arrivedAt: number,
): Promise<boolean> {
	let accepted = false;
	await inOrder(ownerSessionId, async () => {
		const reading = recordReadable(ownerSessionId, childId);
		if (reading !== undefined) await reading;
		const latest = subagentChildRecordOf(ownerSessionId, childId);
		const call = latest?.waitingOn?.find(
			(item) => item.toolCallId === result.toolCallId && item.replyWait?.questionId === questionId,
		);
		if (
			latest === undefined ||
			latest.terminalStatus === "killed" ||
			latest.terminalStatus === SUBAGENT_CHILD_GONE_STATUS ||
			call?.replyWait === undefined ||
			arrivedAt >= call.replyWait.deadline ||
			holdsResultOf(latest, call)
		)
			return;
		const record: SubagentChildRecord = { ...latest, ...withHeldToolResults(latest, [result]) };
		try {
			await atomic.appendEntry(SUBAGENT_CHILD_RECORD_TYPE, record);
		} catch (error) {
			throw recordAppendFailure(record, error as Error);
		}
		observeSubagentChildRecord(record, false, findAppendedSubagentChildRecord(record));
		accepted = true;
	});
	return accepted;
}

async function appendInTurn(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
	childId: string,
	next: (latest: SubagentChildRecord) => SubagentChildRecord | undefined,
): Promise<SubagentChildRecord | undefined> {
	let written: SubagentChildRecord | undefined;
	await inOrder(ownerSessionId, async () => {
		const reading = recordReadable(ownerSessionId, childId);
		if (reading !== undefined) await reading;
		const latest = subagentChildRecordOf(ownerSessionId, childId);
		if (latest === undefined) throw new ReleasedChildError("child-record-missing", { ownerSessionId, childId });
		const update = next(latest);
		if (update === undefined) return;
		const record = observeSubagentChildRecord(update);
		await appendObserved(atomic, record);
		written = record;
	});
	return written;
}

export async function recordSubagentChildWakeFailure(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
	childId: string,
	toolResults: readonly DetachedToolResult[],
	failure: ReleasedChildError,
): Promise<void> {
	await appendInTurn(atomic, ownerSessionId, childId, (latest) => {
		const reported = currentWakeFailure(latest)?.reported;
		return {
			...latest,
			...withHeldToolResults(latest, toolResults),
			wakeFailure: {
				...(latest.taskId === undefined ? {} : { taskId: latest.taskId }),
				code: failure.code,
				// Shown before the code and the hint, so not the message, which ends with them, also for a copy that
				// crossed a JSON boundary (#5551).
				reason: failure.fields?.reason ?? releasedChildErrorSubject(failure),
				hint: failure.hint,
				...(reported ? { reported } : {}),
			},
		};
	});
}

export function reportSubagentChildWakeFailure(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	ownerSessionId: string,
	childId: string,
): Promise<SubagentChildRecord | undefined> {
	return appendInTurn(atomic, ownerSessionId, childId, (latest) => {
		const failure = currentWakeFailure(latest);
		return failure === undefined || failure.reported
			? undefined
			: { ...latest, wakeFailure: { ...failure, reported: true } };
	});
}

/**
 * Append the terminal observation of a child that could not be restored and has been reported
 * gone to its owner, so no later resume retries it or repeats the report (#3760). Append-only,
 * like every other record: the child keeps its identity and only its latest state changes.
 */
export async function recordSubagentChildGone(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	record: SubagentChildRecord,
): Promise<void> {
	await recordSubagentChildStatus(atomic, record, SUBAGENT_CHILD_GONE_STATUS);
}

/**
 * Fold a session's child records into the latest observation per child, in first-launch order.
 * With `ownerSessionId`, only children that session launched are read: `/fork`, `atomic --fork` and
 * branched sessions copy the original's records, but those children belong to the original session.
 */
export function readSubagentChildRecords(
	entries: readonly SessionEntry[],
	ownerSessionId?: string,
): Map<string, SubagentChildRecord> {
	const records = new Map<string, SubagentChildRecord>();
	for (const entry of entries) foldSubagentChildRecord(records, entry, ownerSessionId);
	return records;
}

/** Folds one more entry into `records`, as {@link readSubagentChildRecords} folds each entry in turn. */
export function foldSubagentChildRecord(
	records: Map<string, SubagentChildRecord>,
	entry: SessionEntry,
	ownerSessionId?: string,
): void {
	if (!isSubagentChildRecord(entry)) return;
	const data = entry.data as SubagentChildRecord;
	if (ownerSessionId !== undefined && data.owner?.sessionId !== ownerSessionId) return;
	const previous = records.get(data.childId);
	records.set(data.childId, visibleWorktreeRecord(previous ? mergeSubagentChildRecord(previous, data) : data));
}

/** Resolve a child by its child id (`<runId>:<index>`), launch task id, or original intercom name. */
export function findSubagentChildRecord<T extends Pick<SubagentChildRecord, "taskId" | "intercomTarget">>(
	records: ReadonlyMap<string, T>,
	id: string,
): T | undefined {
	const target = id.trim();
	const direct = records.get(target);
	if (direct) return direct;
	for (const record of records.values()) {
		if (record.taskId === target || record.intercomTarget === target) return record;
	}
	return undefined;
}

/** Owners with appends in flight and stop requests not taken yet; both are empty when nothing is happening. */
export function subagentChildRecordRegistrySizes(): { readonly appendChains: number; readonly stopRequests: number } {
	return { appendChains: appendChains.size, stopRequests: stopRequests.size };
}
