import {
	type AgentTaskHost,
	type ExtensionContext,
	resumableSubagentResult,
	type TaskId,
	type ToolScriptAccess,
} from "@bastani/atomic";
import type { JsonValue } from "@bastani/atomic-ai";
import { Type } from "@bastani/atomic-ai";
import { modelWaitRegistered } from "../runs/foreground/model-wait-yield.js";
import { admittedSubagentChild } from "../runs/foreground/released-child-resume.js";
import {
	currentChildWorktreeNote,
	finishingWorktreeStatus,
	worktreeWaitDeadline,
} from "../runs/foreground/run-worktrees.js";
import { subagentChildCardRecord } from "../runs/foreground/subagent-child-card-state.js";
import { subagentChildId, subagentChildOwner } from "../runs/foreground/subagent-child-records.js";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor-types.js";
import {
	subagentScriptChildren,
	subagentWaitTaskId,
	unknownSubagentWaitTarget,
} from "../runs/foreground/subagent-run-control.js";
import { readSettledOutput } from "../runs/foreground/task-execution.js";
import type { SubagentToolResult } from "../shared/types.js";

export const SUBAGENT_SCRIPT_ACTIONS: readonly string[] = [
	"list",
	"get",
	"models",
	"status",
	"wait",
	"pause",
	"resume",
	"quit",
];
const string = Type.String();
const optionalString = Type.Optional(string);
const resumeCall = Type.Optional(Type.Object({ action: Type.Literal("resume"), id: string }));
const identity = {
	childId: string,
	agent: string,
	taskId: optionalString,
	intercomTarget: optionalString,
	intercomGroup: optionalString,
};
const summary = {
	name: string,
	description: string,
	scope: string,
	package: optionalString,
	executable: Type.Boolean(),
	model: optionalString,
	defaultContext: optionalString,
};

export const subagentScriptAccess: ToolScriptAccess<{
	action?: string;
	id?: string;
	all?: boolean;
	budgetMs?: number;
}> = {
	description: `Launch specialists with {agent, task?} or {tasks:[{agent,task,count?}, ...], concurrency?}. Launch returns ordered tasks at admission, not completion. Store childId: it names the child for status, wait, pause, quit and resume, also after a restart. taskId names one attempt and a wait by it observes only that attempt; a wait by childId or intercomTarget follows the child's latest attempt. After a settled result, wake, resume or restart, read the current taskId from status with id: childId. Message a child at intercomTarget, never a taskId; intercomGroup is its Intercom group, which you join with a direct intercom call before messaging a group: true child, unless a host-set Intercom reach policy already reaches it. A child keeps running after the script ends. Each session receives status and completion notices in its own chat for runs it starts or resumes. To resume another open chat's stopped subagent in the same workspace, use its exact childId. Both depth limits apply. A child can delegate only with the subagent tool enabled and below subagents.maxDepth (default 3 levels below the root; 1 disables nesting).
Inspect definitions with list/get and the configured model catalog with models. status lists owned children; pass id for one. wait takes a task id, child id or intercomTarget and optional budgetMs (owner budget, default 30000); ending the wait never stops the child. pause/quit take id or all:true for this session; resume takes id and optional message. create/update/delete require a direct tool call from the root session.`,
	outputSchema: Type.Union([
		Type.Object({
			action: Type.Literal("launch"),
			tasks: Type.Array(
				Type.Union([
					Type.Object({
						...identity,
						taskId: string,
						state: Type.Union([Type.Literal("admitted"), Type.Literal("queued")]),
					}),
					Type.Object({ agent: string, state: Type.Literal("refused"), reason: string }),
				]),
			),
		}),
		Type.Object({
			action: Type.Literal("wait"),
			taskId: string,
			outcome: Type.Union([Type.Literal("running"), Type.Literal("settled"), Type.Literal("stopped-waiting")]),
			childId: optionalString,
			currentTaskId: optionalString,
			currentState: optionalString,
			resumeCall,
			worktreeNote: optionalString,
			result: Type.Optional(
				Type.Object({ status: string, output: optionalString, outputPath: optionalString, reason: optionalString }),
			),
		}),
		Type.Object({
			action: Type.Literal("status"),
			children: Type.Array(
				Type.Object({
					...identity,
					state: string,
					resumable: Type.Boolean(),
					worktreeNote: optionalString,
					resumeCall,
				}),
			),
		}),
		Type.Object({
			action: Type.Union([Type.Literal("pause"), Type.Literal("resume"), Type.Literal("quit")]),
			children: Type.Array(Type.Object({ ...identity, state: string })),
			worktreeNotes: Type.Optional(Type.Array(string)),
		}),
		Type.Object({ action: Type.Literal("list"), agents: Type.Array(Type.Object(summary)) }),
		Type.Object({
			action: Type.Literal("get"),
			definitions: Type.Array(
				Type.Object({
					...summary,
					systemPrompt: string,
					systemPromptMode: string,
					inheritProjectContext: Type.Boolean(),
					inheritSkills: Type.Boolean(),
					tools: Type.Optional(Type.Array(string)),
					mcpDirectTools: Type.Optional(Type.Array(string)),
					fallbackModels: Type.Optional(Type.Array(string)),
					skills: Type.Array(string),
				}),
			),
		}),
		Type.Object({
			action: Type.Literal("models"),
			models: Type.Array(
				Type.Object({
					provider: string,
					id: string,
					fullId: string,
					isCurrent: Type.Boolean(),
					availableThinkingLevels: Type.Array(string),
				}),
			),
		}),
	]),
	refuse({ action, id, all }) {
		if (action !== undefined && !SUBAGENT_SCRIPT_ACTIONS.includes(action))
			return `subagent "${action}" is model-only: call the subagent tool directly, not from a script.`;
		if (all && action !== "pause" && action !== "quit") return "Only pause and quit accept all: true.";
		if (
			(action === "wait" || action === "resume" || ((action === "pause" || action === "quit") && !all)) &&
			!id?.trim()
		)
			return `subagent "${action}" requires a child or task id.`;
		return undefined;
	},
};

/** A result for the nested caller only; direct calls keep their existing text and details. */
export function scriptResult(structuredContent: JsonValue): SubagentToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(structuredContent) }],
		structuredContent,
		details: { mode: "management", results: [] },
	};
}

function childForTask(host: AgentTaskHost, owner: string, taskId: TaskId) {
	const lease = host.resolveTask(taskId);
	return lease.ok ? admittedSubagentChild(lease.value, owner) : undefined;
}

/**
 * The task the child of `taskId` runs as now and its `status` state, when that is a newer task than `taskId` (#7375):
 * a wait on `taskId` still reports only that attempt.
 */
export async function newerSubagentAttempt(
	ctx: ExtensionContext,
	host: AgentTaskHost,
	taskId: TaskId,
): Promise<{ readonly childId: string; readonly currentTaskId: string; readonly currentState: string } | undefined> {
	const owned = childForTask(host, subagentChildOwner(ctx).sessionId, taskId);
	if (owned === undefined) return undefined;
	// Every child, not one by id: a child without saved records (an ownerless one) has no newer attempt, and no error.
	const current = (await subagentScriptChildren(ctx)).find((child) => child.childId === owned.childId);
	return current?.taskId !== undefined && current.taskId !== taskId
		? { childId: owned.childId, currentTaskId: current.taskId, currentState: current.state }
		: undefined;
}

export async function waitForScriptChild(ctx: ExtensionContext, params: SubagentParamsLike, signal: AbortSignal) {
	// A script waits by the ids a direct call takes: a child id or Intercom name waits for the task the child runs now.
	const target = params.id === undefined ? undefined : subagentWaitTaskId(ctx, params.id);
	if (typeof target === "object") throw new Error(target.error);
	const taskId = target as TaskId;
	const host = ctx.getAgentTaskHost?.();
	const owned = host && childForTask(host, subagentChildOwner(ctx).sessionId, taskId);
	if (!host || !owned) {
		// A stable id that named this session's child resolved to its latest task, which the host no longer has: say so.
		const lease = host && taskId !== params.id?.trim() ? host.resolveTask(taskId) : undefined;
		throw new Error(
			lease && !lease.ok && lease.error.code !== "UnknownTask"
				? `Subagent ${JSON.stringify(params.id)} of this session has nothing to wait for: its latest task ${taskId} is no longer in the task host (${lease.error.code}: ${lease.error.message}).`
				: unknownSubagentWaitTarget(params.id),
		);
	}
	const member = subagentChildCardRecord(owned.childId, taskId);
	const tree = member?.taskId === taskId ? member : undefined;
	const deadline = tree && worktreeWaitDeadline(tree);
	const waitSignal = deadline ? AbortSignal.any([signal, deadline.signal]) : signal;
	const observed = await host
		.waitForTask(taskId, params.budgetMs ?? host.boundedAgentWaitBudgetMs, modelWaitRegistered(host), waitSignal)
		.finally(() => deadline?.dispose());
	const note = () => tree && currentChildWorktreeNote(tree.runId, tree.index);
	const observing = (outcome: "running" | "stopped-waiting") => {
		const worktreeNote = tree && finishingWorktreeStatus(tree) && note();
		return scriptResult({ action: "wait", taskId, outcome, ...(worktreeNote ? { worktreeNote } : {}) });
	};
	if (!observed.ok) {
		if (observed.error.code === "ObserverCancelled")
			return observing(!signal.aborted && deadline?.signal.aborted ? "running" : "stopped-waiting");
		throw new Error(observed.error.message);
	}
	if (observed.value.kind === "yielded") return observing("running");
	const { result } = observed.value;
	const output = await readSettledOutput(host, observed.value, host.taskRecords(new Set([taskId]))[0]);
	const worktreeNote = note();
	const newer = await newerSubagentAttempt(ctx, host, taskId);
	return scriptResult({
		action: "wait",
		taskId,
		outcome: "settled",
		// A settled child that stays resumable names the call that continues it, in the shape `status` uses.
		childId: owned.childId,
		...(newer === undefined ? {} : { currentTaskId: newer.currentTaskId, currentState: newer.currentState }),
		...(resumableSubagentResult(result) ? { resumeCall: { action: "resume", id: owned.childId } } : {}),
		...(worktreeNote ? { worktreeNote } : {}),
		result: {
			status:
				result.kind === "cancelled" && (result.cause === "pause" || result.cause === "quit") && !result.released
					? "paused"
					: result.kind,
			...(result.kind === "failed"
				? { reason: result.message }
				: result.kind === "cancelled"
					? { reason: result.cause }
					: {}),
			...(output && "head" in output
				? {
						output: output.head,
						...(output.requestedPath
							? { outputPath: output.requestedPath }
							: output.path && output.shown < output.total
								? { outputPath: output.path }
								: {}),
					}
				: output
					? { reason: output.unavailable }
					: {}),
		},
	});
}

export function scriptControlResult(result: SubagentToolResult): SubagentToolResult {
	const control = result.details?.runControl;
	if (control && !result.isError)
		return scriptResult({
			action: control.action,
			...(control.worktreeNotes?.length ? { worktreeNotes: [...control.worktreeNotes] } : {}),
			children: control.children.map(({ childId, agent, taskId, intercomTarget, intercomGroup, state }) => ({
				childId,
				agent,
				state,
				...(taskId ? { taskId } : {}),
				...(intercomTarget ? { intercomTarget } : {}),
				...(intercomGroup ? { intercomGroup } : {}),
			})),
		});
	return result;
}

/** Project an actual admission from its expanded slots, even if a fast child's task has already been evicted. */
export function scriptLaunchReceipt(
	runId: string,
	params: SubagentParamsLike,
	result: SubagentToolResult,
): SubagentToolResult {
	const response = result.details?.taskResponse;
	if (!response) return result;
	const outcomes = response.kind === "parallel" ? response.slots.map((slot) => slot.outcome) : [response];
	const records = new Map(result.details?.taskRecords?.map((record) => [record.ref.taskId, record]));
	const tasks = outcomes.map((outcome, index): JsonValue => {
		const agent = params.tasks?.[index]?.agent ?? params.agent!;
		if (outcome.kind === "unstarted")
			return {
				agent,
				state: "refused",
				reason: outcome.reason.kind === "rejected" ? outcome.reason.error.message : outcome.reason.cause,
			};
		const { taskId } = outcome.observation;
		return {
			taskId,
			agent,
			childId: subagentChildId(runId, index),
			state: records.get(taskId)?.execution.kind === "queued" ? "queued" : "admitted",
			...("intercomTarget" in outcome && typeof outcome.intercomTarget === "string"
				? { intercomTarget: outcome.intercomTarget }
				: {}),
			...("intercomGroup" in outcome && typeof outcome.intercomGroup === "string"
				? { intercomGroup: outcome.intercomGroup }
				: {}),
		};
	});
	return { ...result, structuredContent: { action: "launch", tasks } };
}
