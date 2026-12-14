import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
	type AgentRehydrateError,
	type AgentWake,
	type AgentWakeDispatcher,
	type AgentWakeSlot,
	agentWakeDispatcher,
	type DetachedToolCall,
	type DetachedToolResult,
	type ExtensionContext,
	type SessionEntry,
	type SessionManager,
} from "@bastani/atomic";
import type { ChildTaskCompletionRoute } from "../../../../coding-agent/src/core/tasks/child-command-owner.js";
import type { SubagentReleased, SubagentReleasePolicy } from "../inprocess/runner.js";
import type { SubagentAttemptReason } from "./attempt-notice.js";
import { issuedCallIds, visitBranchBack } from "./branch-read-back.js";
import { lateToolResultNoticeCalls, legacyLateToolResultMessage } from "./late-tool-result-notice.js";
import { SUBAGENT_OWNER_GENERATION } from "./owner-generation.js";
import { isReleasedChildError, ReleasedChildError } from "./released-child-errors.js";
import { SUBAGENT_QUESTION_TOOLS } from "./released-child-questions.js";
import {
	releasedReplyTimeoutId,
	scheduleReleasedReplyTimeouts,
	withReleasedReplyTimeouts,
} from "./released-child-replies.js";
import {
	type ReleasedChildResumeWake,
	setReleasedChildWakeActive,
	settleResumeWake,
	takeReleasedChildResume,
} from "./released-child-resume.js";
import { isReleasedReplyHandoffResult } from "./released-reply-protocol.js";
import {
	indexSubagentChildOwner,
	keepSubagentChildRecord,
	subagentChildRecordOf,
} from "./subagent-child-card-state.js";
import {
	holdInterruptedStillRunningCalls,
	holdsResultOf,
	holdsToolResultFor,
	observeChildRecordFailure,
	recordSubagentChildHeldToolResults,
	recordSubagentChildStop,
	SUBAGENT_CHILD_GONE_STATUS,
	SUBAGENT_CHILD_RELEASED_STATUS,
	type SubagentChildRecord,
	type SubagentChildRecordSink,
	type SubagentChildStillRunningCall,
	type SubagentChildWaitingCall,
	subagentChildOwner,
	subagentChildRecordsAppended,
} from "./subagent-child-records.js";
import type { SubagentChildRestoreOutcome, SubagentChildResumeRequest } from "./subagent-child-restore.js";

export { SUBAGENT_OWNER_GENERATION } from "./owner-generation.js";

/** How long a background child waits on a detachable tool call inline before it is released (#4326). */
export const SUBAGENT_RELEASE_AFTER_MS = 60_000;

export { SUBAGENT_RELEASED_WAKE_PROMPT } from "./released-wake-prompt.js";

/** The result a still-running detached call gets when its child is woken by something else first. */
export const SUBAGENT_STILL_RUNNING_RESULT =
	"This call is still running in the background. Its result arrives later as a message; do not start it again.";

/**
 * The result a question still waiting for its answer gets when its child is woken by something else first: it names the
 * pending ask, so the child neither asks again nor reads the stand-in as the answer.
 */
export function subagentQuestionPendingResult(askId: string): string {
	return `This question is still waiting for its answer (pending ask ID ${askId}). Do not ask it again: the answer arrives later as a message.`;
}

const [QUESTION_PENDING_HEAD, QUESTION_PENDING_TAIL] = subagentQuestionPendingResult("\u0000").split("\u0000") as [
	string,
	string,
];

/** Whether a call's result is a wake's stand-in for a call still running or a question still pending, not its result. */
function isStillRunningStandIn(text: string): boolean {
	return (
		text === SUBAGENT_STILL_RUNNING_RESULT ||
		(text.startsWith(QUESTION_PENDING_HEAD) &&
			text.endsWith(QUESTION_PENDING_TAIL) &&
			!text.slice(QUESTION_PENDING_HEAD.length, -QUESTION_PENDING_TAIL.length).includes(")"))
	);
}

/** The result a detached call gets when the owner process it ran in has gone, so its result never arrives (#4848). */
export const SUBAGENT_INTERRUPTED_BY_RESTART_RESULT =
	"This call was interrupted when Atomic restarted, so its result will never arrive. Re-run it if you still need it.";

/** The wake namespace of the children one owner session launched: one handler per owner, never one per child. */
export function subagentWakeNamespace(ownerSessionId: string): string {
	return `subagents/${ownerSessionId}`;
}

/** The wake key of one child, `subagents/<owner session id>:<child id>`. */
export function subagentWakeKey(ownerSessionId: string, childId: string): string {
	return `${subagentWakeNamespace(ownerSessionId)}:${childId}`;
}

const REDISPATCH_WAKE_PREFIX = "redispatch:";

function isRedispatchWake(wake: AgentWake): boolean {
	return wake.id.startsWith(REDISPATCH_WAKE_PREFIX);
}

function isResumeWake(wake: AgentWake): wake is ReleasedChildResumeWake {
	return wake.id.startsWith("resume:");
}

function waitsOnHeldResult(record: SubagentChildRecord): boolean {
	return (record.waitingOn ?? []).some((call) => holdsResultOf(record, call));
}

function releasedByEarlierProcess(record: SubagentChildRecord): boolean {
	return (
		record.state === "terminal" &&
		record.terminalStatus === SUBAGENT_CHILD_RELEASED_STATUS &&
		record.ownerGeneration !== SUBAGENT_OWNER_GENERATION
	);
}

/**
 * Whether a call a child's transcript ends on died with an earlier owner process (#4848): the child was released by
 * an earlier generation, so nothing in this process forwards the call's result. A question's reply is routed by the
 * broker instead, so it still arrives.
 */
export function interruptedByRestart(
	record: Pick<SubagentChildRecord, "waitingOn" | "ownerGeneration">,
): (toolCallId: string) => boolean {
	// A child waiting on nothing, such as one whose run reset what it waits on, lost nothing to the restart.
	if (!record.waitingOn?.length || record.ownerGeneration === SUBAGENT_OWNER_GENERATION) return () => false;
	const questions = new Set(
		record.waitingOn.flatMap((call) => (call.replyWait === undefined ? [] : [call.toolCallId])),
	);
	return (toolCallId) => !questions.has(toolCallId);
}

/** The pending ask of each call a child waits on that is a question, by call id. */
export function pendingQuestions(record: Pick<SubagentChildRecord, "waitingOn">): Map<string, string> {
	return new Map(
		(record.waitingOn ?? []).flatMap((call) =>
			call.replyWait === undefined ? [] : [[call.toolCallId, call.replyWait.questionId] as const],
		),
	);
}

/** The result a call told "still running" gets once the owner process that ran it is gone (#5014). */
export function interruptedStillRunningResult(call: Pick<SubagentChildStillRunningCall, "toolCallId" | "toolName">) {
	return {
		toolCallId: call.toolCallId,
		toolName: call.toolName,
		result: {
			content: [{ type: "text" as const, text: SUBAGENT_INTERRUPTED_BY_RESTART_RESULT }],
			details: undefined,
		},
		isError: true,
	} satisfies DetachedToolResult;
}

/**
 * Hold the interrupted result of each call a child was told is still running by an earlier owner process (#5014), and
 * wake a child that ended on its own for it; any other child takes it when it is restored, woken or resumed. A question
 * lost with that process is no reason to relaunch a child that already finished (#6168): its next wake or resume tells
 * it once, so a child that ended is woken only when one of those calls was not a question.
 */
export function reportInterruptedStillRunningCalls(
	atomic: Parameters<typeof holdInterruptedStillRunningCalls>[0],
	dispatcher: AgentWakeDispatcher,
	ownerSessionId: string,
	records: readonly SubagentChildRecord[],
	options?: { readonly crashLoopTripped?: boolean },
): void {
	const crashLoopTripped = options?.crashLoopTripped === true;
	for (const record of records) {
		if (!record.stillRunning?.length) continue;
		// Read from the calls the hold actually reports, in its own read of the child's latest record.
		let reportsOtherThanQuestions = false;
		void holdInterruptedStillRunningCalls(
			atomic,
			ownerSessionId,
			record.childId,
			SUBAGENT_OWNER_GENERATION,
			(call) => {
				if (!SUBAGENT_QUESTION_TOOLS.has(call.toolName)) reportsOtherThanQuestions = true;
				return interruptedStillRunningResult(call);
			},
		)
			.then((held) => {
				if (crashLoopTripped) return;
				// A child released by an earlier process is woken as it always is, which hands these over too.
				if (held === undefined || releasedByEarlierProcess(held)) return;
				if (held.state === "terminal" && !reportsOtherThanQuestions) return;
				wakeReleasedChildWithHeldResults(
					dispatcher,
					subagentWakeKey(ownerSessionId, record.childId),
					`interrupted:${SUBAGENT_OWNER_GENERATION}`,
				);
			})
			.catch((error: Error) => observeChildRecordFailure(ownerSessionId, wakeFailureOf(error, record.childId)));
	}
}

export function needsRedispatch(record: SubagentChildRecord): boolean {
	return (
		releasedByEarlierProcess(record) &&
		(record.waitingOn?.length ?? 0) > 0 &&
		!(record.waitingOn ?? []).some((call) => call.replyWait !== undefined) &&
		!waitsOnHeldResult(record)
	);
}

export function wakeReleasedChildrenOfEarlierProcess(
	dispatcher: AgentWakeDispatcher,
	ownerSessionId: string,
	records: readonly SubagentChildRecord[],
	options?: {
		readonly atomic?: Parameters<typeof recordSubagentChildHeldToolResults>[0];
		readonly crashLoopTripped?: boolean;
	},
): void {
	const crashLoopTripped = options?.crashLoopTripped === true;
	for (const record of records) {
		const wakeKey = subagentWakeKey(ownerSessionId, record.childId);
		if (!crashLoopTripped) {
			scheduleReleasedReplyTimeouts(
				dispatcher,
				wakeKey,
				(record.waitingOn ?? []).filter((call) => !holdsResultOf(record, call)),
			);
		}
		if (!releasedByEarlierProcess(record)) continue;
		if (needsRedispatch(record)) {
			const interruptedCalls = (record.waitingOn ?? []).filter(
				(call) => call.replyWait === undefined && !holdsResultOf(record, call),
			);
			const results = interruptedCalls.map((call) => interruptedStillRunningResult(call));
			if (crashLoopTripped) {
				if (options?.atomic !== undefined && results.length > 0) {
					void recordSubagentChildHeldToolResults(options.atomic, ownerSessionId, record.childId, results)
						.then(() => recordSubagentChildStop(options.atomic!, record, "paused"))
						.catch((error: Error) =>
							observeChildRecordFailure(ownerSessionId, wakeFailureOf(error, record.childId)),
						);
				}
				continue;
			}
			// Never auto-rerun shells or detached tool calls after a restart: deliver each interrupted call
			// exactly one interrupted-by-restart tool result so the subagent conversation continues cleanly.
			for (const toolResult of results) {
				void dispatcher
					.deliver(wakeKey, {
						id: `interrupted-restart:${SUBAGENT_OWNER_GENERATION}:${toolResult.toolCallId}`,
						kind: "tool-result",
						toolResult,
					})
					.catch((error) => dispatcher.reportUnobservedFailure(error));
			}
			continue;
		}
		if (waitsOnHeldResult(record) && !crashLoopTripped)
			wakeReleasedChildWithHeldResults(dispatcher, wakeKey, SUBAGENT_OWNER_GENERATION);
	}
}

/**
 * The async context of this module's load, outside every task and session. A promise reaction keeps the async context
 * it was created in alive, so a reaction made inside a child's task would keep that task's launch input reachable for
 * as long as the call it waits on runs.
 */
const outsideAnyTask = AsyncLocalStorage.snapshot();

function deliverToolResult(
	dispatcher: AgentWakeDispatcher,
	wakeKey: string,
	toolResult: DetachedToolResult,
): Promise<void> {
	return dispatcher.deliver(wakeKey, { id: `tool-result:${toolResult.toolCallId}`, kind: "tool-result", toolResult });
}

async function deliverDetachedResult(
	dispatcher: AgentWakeDispatcher,
	wakeKey: string,
	replyQuestionId: string | undefined,
	toolResult: DetachedToolResult,
): Promise<void> {
	if (isReleasedReplyHandoffResult(toolResult.result.details)) return;
	if (replyQuestionId !== undefined) dispatcher.cancel(wakeKey, releasedReplyTimeoutId(replyQuestionId));
	await deliverToolResult(dispatcher, wakeKey, toolResult);
}

/**
 * The one reaction a released child keeps on a call it detached. It holds the wake key and the call's reply question,
 * not the call, its controller or the child's waiting records (#4403).
 */
function forwardResult(
	dispatcher: AgentWakeDispatcher,
	wakeKey: string,
	result: Promise<DetachedToolResult>,
	replyQuestionId: string | undefined,
): void {
	const report = (error: AgentRehydrateError) => dispatcher.reportUnobservedFailure(error);
	void result.then(
		(toolResult) => deliverDetachedResult(dispatcher, wakeKey, replyQuestionId, toolResult).catch(report),
		report,
	);
}

function forwardDetachedResult(
	dispatcher: AgentWakeDispatcher,
	wakeKey: string,
	call: DetachedToolCall,
	waitingOn: readonly SubagentChildWaitingCall[],
): void {
	forwardResult(dispatcher, wakeKey, call.result, replyQuestionOf(waitingOn, call.toolCallId));
}

function replyQuestionOf(waitingOn: readonly SubagentChildWaitingCall[], toolCallId: string): string | undefined {
	return waitingOn.find((item) => item.toolCallId === toolCallId)?.replyWait?.questionId;
}

/**
 * Hand each detached call's result to the dispatcher as a `tool-result` wake for the child, once, when it settles.
 * Nothing waits per child: each call's own operation carries its delivery.
 */
export function forwardDetachedResults(
	dispatcher: AgentWakeDispatcher,
	wakeKey: string,
	calls: readonly DetachedToolCall[],
	waitingOn: readonly SubagentChildWaitingCall[] = [],
): void {
	for (const call of calls) outsideAnyTask(forwardDetachedResult, dispatcher, wakeKey, call, waitingOn);
}

function wakeWithHeldResults(dispatcher: AgentWakeDispatcher, wakeKey: string, id: string): void {
	void dispatcher
		.deliver(wakeKey, { id: `held-results:${id}`, kind: "tool-result" })
		.catch((error) => dispatcher.reportUnobservedFailure(error));
}

/**
 * Results that arrived while the child still ran are held in its record. Once its run's terminal or released record
 * is written they have nobody waiting for them, so one wake hands them over: the handler takes every result the
 * record holds. `id` names the run whose end sends the wake, so it is sent once.
 */
export function wakeReleasedChildWithHeldResults(dispatcher: AgentWakeDispatcher, wakeKey: string, id: string): void {
	outsideAnyTask(wakeWithHeldResults, dispatcher, wakeKey, id);
}

/** The release policy of one background child: release after `afterMs` of waiting on a detachable call. */
export function subagentReleasePolicy(afterMs: number = SUBAGENT_RELEASE_AFTER_MS): SubagentReleasePolicy {
	return { afterMs };
}

/** The calls a reopened transcript ends on without results: the last assistant turn's unanswered tool calls. */
export function pendingToolCalls(sessionManager: Pick<SessionManager, "buildSessionProjection">): Map<string, string> {
	const messages = sessionManager.buildSessionProjection().messages;
	const index = messages.findLastIndex((message) => message.role === "assistant");
	const assistant = messages[index];
	const pending = new Map<string, string>();
	if (assistant?.role !== "assistant" || assistant.stopReason !== "toolUse") return pending;
	const later = messages.slice(index + 1);
	if (later.some((message) => message.role === "user")) return pending;
	const answered = new Set(later.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : [])));
	for (const part of assistant.content)
		if (part.type === "toolCall" && !answered.has(part.id)) pending.set(part.id, part.name);
	return pending;
}

function textOf(content: string | ReadonlyArray<{ readonly type: string; readonly text?: string }>): string {
	return typeof content === "string"
		? content
		: content.map((part) => (part.type === "text" ? (part.text ?? "") : `[${part.type}]`)).join("\n");
}

/** A transcript message as {@link readBack} reads it. */
interface SavedMessage {
	readonly role: string;
	readonly toolCallId?: string;
	readonly content?: Parameters<typeof textOf>[0];
	readonly customType?: string;
	readonly details?: unknown;
	readonly stageAdmissionKey?: unknown;
}

/**
 * The ids of `results` a message shows read: its call's own result (one that is not "still running"), the notice a woken
 * child reads late results in, which names each one's call when it was admitted knowing it, or the message an earlier
 * version built from a late result.
 */
function readsOf(
	message: SavedMessage,
	results: readonly DetachedToolResult[],
): ReadonlyArray<{ readonly toolCallId: string; readonly callEntryId?: string }> {
	if (message.role === "toolResult")
		return message.toolCallId !== undefined && !isStillRunningStandIn(textOf(message.content ?? ""))
			? [{ toolCallId: message.toolCallId }]
			: [];
	if (message.role === "custom") return lateToolResultNoticeCalls(message);
	if (message.role !== "user") return [];
	const text = textOf(message.content ?? "");
	return results.flatMap((result) =>
		legacyLateToolResultMessage(result) === text ? [{ toolCallId: result.toolCallId }] : [],
	);
}

/** A result read back for: as it was held or arrived, and the entry of the call a wake bound it to, if any (#3274). */
export interface ReadBackToolResult extends DetachedToolResult {
	readonly callEntryId?: string;
}

/** What reading back for one result knows until it reaches the call the result is for. */
interface OpenResult {
	/** Its place among the results read back for. */
	readonly index: number;
	/** The entry of that call, when a wake bound the result to it; otherwise it is the newest call with the id. */
	readonly call?: string;
	/** A message read the id since the last call with it passed, which issued the call whose result it read. */
	read: boolean;
	/** For a result not bound to its call: the calls whose results notices since named. */
	readonly noticed: Set<string>;
	/** It passed a newer call with its id on the way to its own. */
	passedNewer: boolean;
}

/** What reading back found of one result. */
export interface ReadBackOfResult {
	/** The child read it. */
	readonly saved: boolean;
	/** For one it has not read, the entry that issued its call, when the read-back found it or a wake bound it there. */
	readonly call?: string;
	/** It is bound to a call older than the newest with its id: never the result of that newer call. */
	readonly older: boolean;
}

/** The results still read back for, by call id, each the first one held or arrived for its call. */
function openResults(results: readonly ReadBackToolResult[]): Map<string, OpenResult[]> {
	const open = new Map<string, OpenResult[]>();
	results.forEach((result, index) => {
		const states = open.get(result.toolCallId) ?? [];
		if (states.some((state) => state.call === result.callEntryId)) return;
		states.push({
			index,
			...(result.callEntryId === undefined ? {} : { call: result.callEntryId }),
			read: false,
			noticed: new Set(),
			passedNewer: false,
		});
		open.set(result.toolCallId, states);
	});
	return open;
}

function close(open: Map<string, OpenResult[]>, id: string, state: OpenResult): void {
	const states = (open.get(id) ?? []).filter((other) => other !== state);
	if (states.length === 0) open.delete(id);
	else open.set(id, states);
}

/**
 * Reads `message`, the entry `entryId` when known, as the next one back from the newest. A result is read only after its
 * call, and a provider can give a later call the id of an earlier one, whose result is not this one (#3274). So a result
 * still `open` is saved when a message read it after the call it is for, and that call closes it: the newest call with
 * its id, or the one a wake bound it to, past newer calls whose results those reads may be. A notice that names the
 * call it read the result of counts for that call only, once entries are known.
 */
function readBack(
	message: SavedMessage,
	entryId: string | undefined,
	results: readonly DetachedToolResult[],
	open: Map<string, OpenResult[]>,
	found: Map<number, ReadBackOfResult>,
): void {
	for (const id of issuedCallIds(message))
		for (const state of [...(open.get(id) ?? [])]) {
			if (state.call !== undefined && entryId !== undefined && entryId !== state.call) {
				// A newer call with its id: what was read since was that call's result.
				state.read = false;
				state.passedNewer = true;
				continue;
			}
			close(open, id, state);
			const saved = state.read || (entryId !== undefined && state.noticed.has(entryId));
			found.set(state.index, {
				saved,
				...(saved || entryId === undefined ? {} : { call: entryId }),
				older: !saved && state.passedNewer,
			});
		}
	for (const read of readsOf(message, results)) {
		// Without entries, a notice is read by its call's id alone.
		const readCall = entryId === undefined ? undefined : read.callEntryId;
		for (const state of [...(open.get(read.toolCallId) ?? [])]) {
			if (readCall === undefined ? state.call === undefined || entryId === undefined : readCall === state.call) {
				close(open, read.toolCallId, state);
				found.set(state.index, { saved: true, older: false });
			} else if (readCall === undefined) state.read = true;
			else if (state.call === undefined) state.noticed.add(readCall);
		}
	}
}

/** The ids of `results` read, in their order, once each. */
function savedOf(results: readonly DetachedToolResult[], found: ReadonlyMap<number, ReadBackOfResult>): string[] {
	return [...new Set(results.flatMap((result, index) => (found.get(index)?.saved ? [result.toolCallId] : [])))];
}

/**
 * The ids of `results` the child's transcript already holds: recorded as their call's own result (one that is not
 * "still running"), or delivered as a late result, in the notice a woken child reads it in or as the message builds
 * before that notice sent. A run that saved them and then stopped, failed or lost its owner before it reported them
 * leaves them held; they are not delivered again (#5012).
 */
export function savedToolResultIds(
	sessionManager: Pick<SessionManager, "buildSessionProjection">,
	results: readonly DetachedToolResult[],
): string[] {
	if (results.length === 0) return [];
	const messages = sessionManager.buildSessionProjection().messages;
	const open = openResults(results);
	const found = new Map<number, ReadBackOfResult>();
	for (let index = messages.length - 1; index >= 0 && open.size > 0; index--) {
		const message = messages[index];
		if (message !== undefined) readBack(message, undefined, results, open, found);
	}
	return savedOf(results, found);
}

/** The message a session entry holds, as {@link readBack} reads it. */
function savedMessageOf(entry: SessionEntry): SavedMessage | undefined {
	if (entry.type === "message") return entry.message;
	if (entry.type === "custom_message")
		return {
			role: "custom",
			customType: entry.customType,
			details: entry.details,
			...(entry.stageAdmissionKey === undefined ? {} : { stageAdmissionKey: entry.stageAdmissionKey }),
		};
	return undefined;
}

/** What reading a child's branch back found of the results held for it. */
export interface HeldToolResultsReadBack {
	/** The ids of the results the child already read, as {@link savedToolResultIds} gives them. */
	readonly saved: string[];
	/**
	 * By id, for each result the child has not read, the entry that issued its call: the one a wake bound it to, or else
	 * the newest call with that id. The read-back stops there, so this is where a late result's call is (#3274).
	 */
	readonly issuingCalls: ReadonlyMap<string, string>;
	/** For each result read back for, in their order, what was found of it. */
	readonly results: readonly ReadBackOfResult[];
}

/**
 * {@link savedToolResultIds}, read from the child's branch rather than its context, so also where a compaction took
 * them out of it, and the entries that issued the calls of the results not read. Each result is read back only as far
 * as its call.
 */
export async function readHeldToolResultsBack(
	sessionManager: Pick<SessionManager, "getBranch" | "readHistory" | "getLeafId" | "getEntrySeq">,
	results: readonly ReadBackToolResult[],
): Promise<HeldToolResultsReadBack> {
	const open = openResults(results);
	const found = new Map<number, ReadBackOfResult>();
	if (open.size > 0)
		await visitBranchBack(sessionManager, (entry) => {
			const message = savedMessageOf(entry);
			if (message !== undefined) readBack(message, entry.id, results, open, found);
			return open.size === 0;
		});
	// One bound to a call the branch no longer holds keeps that call.
	for (const states of open.values())
		for (const state of states)
			found.set(state.index, {
				saved: false,
				...(state.call === undefined ? {} : { call: state.call }),
				older: state.passedNewer,
			});
	// A result given twice for one call (as held, and as the wake that carried it) is read once.
	const of = results.map((result, index): ReadBackOfResult => {
		const own = found.get(index);
		if (own !== undefined) return own;
		const first = results.findIndex(
			(other) => other.toolCallId === result.toolCallId && other.callEntryId === result.callEntryId,
		);
		return found.get(first) ?? { saved: false, older: false };
	});
	const issuingCalls = new Map<string, string>();
	results.forEach((result, index) => {
		const call = of[index]?.call;
		if (call !== undefined && !of[index]?.saved) issuingCalls.set(result.toolCallId, call);
	});
	return {
		saved: savedOf(results, new Map(of.map((value, index) => [index, value]))),
		issuingCalls,
		results: of,
	};
}

/** The ids of {@link readHeldToolResultsBack}'s results the child already read. */
export async function savedToolResultIdsInHistory(
	sessionManager: Pick<SessionManager, "getBranch" | "readHistory" | "getLeafId" | "getEntrySeq">,
	results: readonly DetachedToolResult[],
): Promise<string[]> {
	return (await readHeldToolResultsBack(sessionManager, results)).saved;
}

/** How a woken child continues: results recorded as its pending calls' results, then its late results and prompt. */
export interface ReleasedChildWakePlan {
	/** Results for the calls its transcript ends on, including a still-running result for each call with none yet. */
	readonly resumeToolResults: readonly DetachedToolResult[];
	/**
	 * Results of calls answered already, in arrival order: the child reads them in one notice delivered with its turn,
	 * which starts that turn when nothing else does.
	 */
	readonly lateResults: readonly DetachedToolResult[];
	/** Nothing but results woke it: the continued turn, or its late results' own turn, is the whole run. */
	readonly skipPrompt: boolean;
}

/**
 * The call a result a wake reads is for: the newest call with its id, or, for one bound to an older call (`older`), that
 * call (#3274). A wake reads one result per call.
 */
export function releasedWakeResultKey(
	result: DetachedToolResult,
	older: ReadonlyMap<DetachedToolResult, string>,
): string {
	const call = older.get(result);
	return call === undefined ? `newest\u0000${result.toolCallId}` : `older\u0000${call}\u0000${result.toolCallId}`;
}

/**
 * Plan a wake from the calls the transcript is waiting on and the results that arrived. When the results answer every
 * pending call and nothing else woke the child, the turn simply continues. Otherwise every pending call is answered
 * first, a call still running with {@link SUBAGENT_STILL_RUNNING_RESULT} and one that died with an earlier owner
 * process with {@link SUBAGENT_INTERRUPTED_BY_RESTART_RESULT}, so the transcript never ends on a call without a result
 * before a new message. A result whose call was answered already is late: it is read in a notice, never as a prompt.
 * So is one for an older call than the pending call with its id (`older`, by the entry of its call: a provider reusing
 * ids, #3274), which is read beside a result for that pending call. Each call's result is read once.
 */
export function planReleasedChildWake(
	pending: ReadonlyMap<string, string>,
	results: readonly DetachedToolResult[],
	hasOtherInput: boolean,
	interrupted: (toolCallId: string) => boolean = () => false,
	older: ReadonlyMap<DetachedToolResult, string> = new Map(),
	/** The pending ask of each call that is a question still waiting for its answer, by call id. */
	questions: ReadonlyMap<string, string> = new Map(),
): ReleasedChildWakePlan {
	const seen = new Set<string>();
	const unique = results.filter((result) => {
		const key = releasedWakeResultKey(result, older);
		return !seen.has(key) && seen.add(key);
	});
	// A result for an older call than the pending one with its id is never that call's: it is late.
	const answers = (result: DetachedToolResult) => pending.has(result.toolCallId) && !older.has(result);
	const onTime = unique.filter(answers);
	const late = unique.filter((result) => !answers(result));
	const stillRunning: DetachedToolResult[] = [...pending]
		.filter(([toolCallId]) => !onTime.some((result) => result.toolCallId === toolCallId))
		.map(([toolCallId, toolName]) => {
			const lost = interrupted(toolCallId);
			const askId = questions.get(toolCallId);
			const text = lost
				? SUBAGENT_INTERRUPTED_BY_RESTART_RESULT
				: askId === undefined
					? SUBAGENT_STILL_RUNNING_RESULT
					: subagentQuestionPendingResult(askId);
			return {
				toolCallId,
				toolName,
				result: { content: [{ type: "text", text }], details: undefined },
				isError: lost,
			};
		});
	return {
		resumeToolResults: [...onTime, ...stillRunning],
		lateResults: late,
		skipPrompt: !hasOtherInput,
	};
}

/** Statuses after which a child takes nothing more. */
const ENDED: ReadonlySet<string | undefined> = new Set(["killed", "transferred", SUBAGENT_CHILD_GONE_STATUS]);
/** Statuses run control set: results wait in the record for `resume`, and messages do not wake the child. */
const STOPPED: ReadonlySet<string | undefined> = new Set(["paused", "quit"]);

/**
 * Whether a wake may still relaunch a child with this latest record: it is released or has ended on its own, and run
 * control has not stopped it, it has not ended for good, and it is not running again (#4845).
 */
export function isRelaunchableChildRecord(record: SubagentChildRecord | undefined): boolean {
	return record?.state === "terminal" && !ENDED.has(record.terminalStatus) && !STOPPED.has(record.terminalStatus);
}

/** What the owner does with a batch of wakes for one child, by the child's latest record. */
export type ReleasedChildWakeDecision =
	| { readonly kind: "ignore" }
	| { readonly kind: "hold"; readonly toolResults: readonly DetachedToolResult[] }
	| { readonly kind: "wake"; readonly toolResults: readonly DetachedToolResult[]; readonly prompt: boolean };

/**
 * Decide a batch of wakes: an ended child or a stopped child with no new result ignores it; a stopped or live child
 * keeps the new results for later; a released child, or a settled one that holds or is reached by a late result, is
 * woken with every result it holds. Messages and asks wake only a released child: a live one already has them.
 */
export function decideReleasedChildWake(
	record: Pick<SubagentChildRecord, "state" | "terminalStatus" | "heldToolResults" | "heldToolResultCalls">,
	wakes: readonly AgentWake[],
): ReleasedChildWakeDecision {
	const status = record.terminalStatus;
	const held = record.heldToolResults ?? [];
	const arrived = wakes.flatMap((wake) => (wake.toolResult === undefined ? [] : [wake.toolResult]));
	const fresh = arrived.filter(
		(result, index) =>
			!holdsToolResultFor(record, result.toolCallId) &&
			arrived.findIndex((other) => other.toolCallId === result.toolCallId) === index,
	);
	const toolResults = [...held, ...fresh];
	if (ENDED.has(status)) return { kind: "ignore" };
	if (record.state === "running" || STOPPED.has(status))
		return fresh.length === 0 ? { kind: "ignore" } : { kind: "hold", toolResults: fresh };
	const prompt = wakes.some((wake) => wake.kind !== "tool-result");
	if (status === SUBAGENT_CHILD_RELEASED_STATUS) return { kind: "wake", toolResults, prompt };
	return toolResults.length === 0 ? { kind: "ignore" } : { kind: "wake", toolResults, prompt: false };
}

export interface ReleasedChildWakeActions {
	readonly wake: (
		record: SubagentChildRecord,
		decision: Extract<ReleasedChildWakeDecision, { kind: "wake" }>,
		slot?: AgentWakeSlot,
		reason?: SubagentAttemptReason,
	) => Promise<void>;
	readonly hold: (record: SubagentChildRecord, toolResults: readonly DetachedToolResult[]) => Promise<void>;
	readonly resume?: (
		record: SubagentChildRecord,
		request: SubagentChildResumeRequest,
		onAdmitted: (outcome: SubagentChildRestoreOutcome) => void,
	) => Promise<SubagentChildRestoreOutcome>;
	readonly redispatch?: (record: SubagentChildRecord, slot?: AgentWakeSlot) => Promise<void>;
	readonly fail?: (
		record: SubagentChildRecord,
		toolResults: readonly DetachedToolResult[],
		failure: ReleasedChildError,
	) => Promise<void>;
}

/** `error` as the failure of a wake of `childId`, as its owner is told of it. */
export function wakeFailureOf(error: Error, childId: string): ReleasedChildError {
	return isReleasedChildError(error)
		? error
		: new ReleasedChildError("wake-failed", { childId, reason: error.message }, { cause: error });
}

/**
 * Wakes this owner's children through `actions`; returns the function that stops handling them. A wake that fails
 * hands the batch's results and the failure to `actions.fail` before it fails, so nothing it carried is lost.
 */
export function handleReleasedChildWakes(
	ctx: Pick<ExtensionContext, "sessionManager">,
	actions: ReleasedChildWakeActions,
	dispatcher: AgentWakeDispatcher = agentWakeDispatcher(),
	maxConcurrent?: number,
): () => void {
	const ownerSessionId = subagentChildOwner(ctx).sessionId;
	const namespace = subagentWakeNamespace(ownerSessionId);
	const latest = async (childId: string): Promise<SubagentChildRecord> => {
		await subagentChildRecordsAppended(ownerSessionId);
		indexSubagentChildOwner(ctx);
		// A child whose records left the owner's window is read from it first, and kept for the wake's later reads: also
		// one an action read and holds, which lets it go when it is done.
		const reading = keepSubagentChildRecord(ownerSessionId, childId);
		if (reading !== undefined) await reading;
		const record = subagentChildRecordOf(ownerSessionId, childId);
		if (record === undefined) throw new ReleasedChildError("child-record-missing", { ownerSessionId, childId });
		return record;
	};
	// A reload's newer extension generation takes the owner's children over before the older one shuts down.
	return dispatcher.handle(
		namespace,
		async (wakeKey, wakes, slot) => {
			const childId = wakeKey.slice(namespace.length + 1);
			// Active from the moment this handler holds the batch, before any await: a resume arriving meanwhile then waits for
			// this wake's relaunch decision instead of queuing behind the run it starts (#5485).
			setReleasedChildWakeActive(wakeKey, true);
			let record: SubagentChildRecord;
			// The results this batch carries, once read, and the ones its action holds: the others repeat ones held already.
			let carried: readonly DetachedToolResult[] | undefined;
			let handed: readonly DetachedToolResult[] | undefined;
			try {
				record = await latest(childId);
			} catch (error) {
				setReleasedChildWakeActive(wakeKey, false);
				throw error;
			}
			try {
				const redispatch =
					actions.redispatch !== undefined && wakes.some(isRedispatchWake) && needsRedispatch(record);
				if (redispatch) await actions.redispatch?.(record, slot);
				const current = redispatch ? await latest(childId) : record;
				// A resume its caller withdrew before this handler took it is left out, as if it never arrived (#5485).
				const others = withReleasedReplyTimeouts(
					current,
					wakes.filter(
						(wake) => !isRedispatchWake(wake) && (!isResumeWake(wake) || takeReleasedChildResume(wake.id)),
					),
				);
				carried = others.flatMap((wake) => (wake.toolResult === undefined ? [] : [wake.toolResult]));
				if (others.length === 0) return;
				const resumes = others.filter(isResumeWake);
				if (resumes.length > 0 && actions.resume !== undefined) {
					const first = resumes[0];
					if (first === undefined) return;
					const extraMessages = resumes
						.slice(1)
						.flatMap((wake) => (wake.resume.message ? [wake.resume.message] : []));
					const toolResults = others.flatMap((wake) => (wake.toolResult === undefined ? [] : [wake.toolResult]));
					handed = toolResults;
					const settle = (outcome: SubagentChildRestoreOutcome) => {
						for (const wake of resumes) settleResumeWake(wake.id, outcome);
					};
					// A resume whose caller reads the new task in its own result tells the owner; the others need no notice then.
					const reason = resumes.every((wake) => wake.resume.reason !== undefined)
						? first.resume.reason
						: undefined;
					const outcome = await actions.resume(
						current,
						{ ...first.resume, toolResults, followUps: extraMessages, reason },
						settle,
					);
					settle(outcome);
					return;
				}
				const decision = decideReleasedChildWake(current, others);
				if (decision.kind !== "ignore") handed = decision.toolResults;
				if (decision.kind === "hold") await actions.hold(current, decision.toolResults);
				else if (decision.kind === "wake")
					await actions.wake(
						current,
						decision,
						slot,
						others.some((wake) => wake.kind === "intercom") ? "intercom-message" : "tool-result",
					);
			} catch (error) {
				// What an action held already is held once: its record has it, and may have bound it to its call (#3274). Once
				// it held all it was handed, the batch's other results repeated results held before.
				const results =
					handed?.every((result) => heldByWake.has(result)) === true
						? []
						: (
								carried ??
								withReleasedReplyTimeouts(record, wakes).flatMap((wake) =>
									wake.toolResult === undefined ? [] : [wake.toolResult],
								)
							).filter((result) => !heldByWake.has(result));
				await actions.fail?.(record, results, wakeFailureOf(error as Error, childId)).catch((secondary: Error) => {
					observeChildRecordFailure(ownerSessionId, wakeFailureOf(secondary, childId));
				});
				throw error;
			} finally {
				setReleasedChildWakeActive(wakeKey, false);
			}
		},
		{ replace: true, ...(maxConcurrent === undefined ? {} : { maxConcurrent }) },
	);
}

/** Results a wake's action held in its child's record: a wake that then fails does not hold them again. */
const heldByWake = new WeakSet<DetachedToolResult>();

/** Note that `results`, handed to a wake's action, are held in the child's record now. */
export function heldForWake(results: readonly DetachedToolResult[]): void {
	for (const result of results) heldByWake.add(result);
}

/** Keep new results for a child that cannot take them now, durably, beside those it holds, for its next wake or resume. */
export function holdToolResultsInRecord(
	atomic: Parameters<typeof recordSubagentChildHeldToolResults>[0],
): (record: SubagentChildRecord, toolResults: readonly DetachedToolResult[]) => Promise<void> {
	return async (record, toolResults) => {
		await recordSubagentChildHeldToolResults(atomic, record.owner.sessionId, record.childId, toolResults);
	};
}

function wakeForTaskCompletion(dispatcher: AgentWakeDispatcher, wakeKey: string, completionId: string): void {
	void dispatcher
		.deliver(wakeKey, { id: `task-completion:${completionId}`, kind: "task-completion" })
		.catch((error) => dispatcher.reportUnobservedFailure(error));
}

function completionIdOf(details: object): string {
	const completionId = (details as { readonly completionId?: string }).completionId;
	return typeof completionId === "string" ? completionId : randomUUID();
}

/**
 * The route the completions of shell tasks a released child launched take to that child: each notice is held in its
 * record and wakes it, or waits for its resume when it is stopped, and reaches it as the notice a running child gets,
 * never as a message. A child that runs again or has ended holds none: the route refuses it, and the parent's task owner
 * keeps it for the child's next run. The session that launched it never gets it.
 */
export function releasedChildShellRoute(
	holdNotices: NonNullable<SubagentChildRecordSink["holdNotices"]>,
	ownerSessionId: string,
	childId: string,
	dispatcher: AgentWakeDispatcher,
): ChildTaskCompletionRoute {
	return {
		isOpen: () => true,
		deliver: async (message) => {
			const outcome = await holdNotices(childId, [
				{ customType: message.customType, content: message.content, details: message.details },
			]);
			if (outcome === "not-held") throw new ReleasedChildError("completion-not-held", { ownerSessionId, childId });
			if (outcome === "released")
				outsideAnyTask(
					wakeForTaskCompletion,
					dispatcher,
					subagentWakeKey(ownerSessionId, childId),
					completionIdOf(message.details),
				);
		},
	};
}

/**
 * Route the completions of shell tasks a just-released child launched and that still run to that child, so they
 * wake it instead of reaching the session that launched it. A child with no such task keeps nothing here.
 */
export function routeReleasedChildShellCompletions(
	released: Pick<SubagentReleased, "routeShellCompletions">,
	holdNotices: NonNullable<SubagentChildRecordSink["holdNotices"]>,
	ownerSessionId: string,
	childId: string,
	dispatcher: AgentWakeDispatcher,
): void {
	try {
		released.routeShellCompletions?.(releasedChildShellRoute(holdNotices, ownerSessionId, childId, dispatcher));
	} catch (error) {
		observeChildRecordFailure(
			ownerSessionId,
			new ReleasedChildError("completion-not-held", { ownerSessionId, childId }, { cause: error as Error }),
		);
	}
}
