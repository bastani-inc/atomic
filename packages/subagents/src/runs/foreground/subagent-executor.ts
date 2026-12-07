import {
	type ExtensionContext,
	getSupportedThinkingLevels,
	normalizeWaitActionBudget,
	validateTaskHeartbeatMs,
} from "@bastani/atomic";
import { handleManagementAction } from "../../agents/agent-management.js";
import {
	newerSubagentAttempt,
	scriptControlResult,
	scriptLaunchReceipt,
	scriptResult,
	waitForScriptChild,
} from "../../extension/codemode-access.js";
import { clearPendingForegroundControlNotices } from "../../extension/control-notices.js";
import { SUBAGENT_WAIT_ACTION } from "../../extension/schemas.js";
import {
	REMOVED_SUBAGENT_ACTIONS,
	removedSubagentActionMessage,
	resolveTopLevelParallelMaxTasks,
	SUBAGENT_ACTIONS,
	SUBAGENT_RUN_CONTROL_ACTIONS,
	type SubagentRunControlAction,
	type SubagentToolResult,
} from "../../shared/types.js";
import { inspectInProcessChildStatus } from "../inprocess/control-status.js";
import { filterModelsByScope, resolveSessionModelScope } from "../shared/model-scope.js";
import { takeLegacyForegroundWait, withLegacyForegroundWaitNote } from "./legacy-foreground-wait.js";
import { admittedSubagentChild } from "./released-child-resume.js";
import {
	CLEANUP_IN_BACKGROUND,
	finishingWorktreeStatus,
	registerNamedRunWorktrees,
	worktreeWaitDeadline,
} from "./run-worktrees.js";
import { subagentChildCardRecord } from "./subagent-child-card-state.js";
import { subagentChildOwner } from "./subagent-child-records.js";
import { createExecutionBurstDispatcher } from "./subagent-executor-burst.js";
import { prepareExecutionContext, refuseSubagentChildDelegation } from "./subagent-executor-context.js";
import { resolveRequestedCwd } from "./subagent-executor-cwd.js";
import { checkParallelTaskCountLimit, toExecutionErrorResult, withForkContext } from "./subagent-executor-input.js";
import { launchSetupError } from "./subagent-executor-launch-check.js";
import { runParallelPath } from "./subagent-executor-parallel.js";
import { resolveSubagentExecutorRuntimeDeps } from "./subagent-executor-runtime.js";
import { runSinglePath } from "./subagent-executor-single.js";
import { foregroundStatusResult, getForegroundControl } from "./subagent-executor-status.js";
import {
	type ExecutorDeps,
	isManagementActionsRestricted,
	isScriptSubagentCall,
	type ResolvedExecutorDeps,
	type SubagentParamsLike,
} from "./subagent-executor-types.js";
import { namedWorktreesByIndex, prepareNamedWorktrees } from "./subagent-executor-worktree.js";
import {
	controlSubagentChildren,
	subagentChildrenAwaitingResume,
	subagentRunsLaunchedBy,
	subagentScriptChildren,
	subagentStatusChildren,
	subagentWaitTaskId,
	unknownSubagentWaitTarget,
} from "./subagent-run-control.js";
import {
	handingSettlements,
	settledOutputsFromRecords,
	settledTaskOutputText,
	subagentTaskResultLabel,
	subagentTaskStatusRecord,
	taskResponseRecords,
} from "./task-execution.js";

const MUTATING_MANAGEMENT_ACTIONS = new Set(["create", "update", "delete"]);
/** Observing management actions do not start or mutate child execution. */
const READ_ONLY_MANAGEMENT_ACTIONS = new Set(["list", "get", "models", "status", "wait"]);
const FANOUT_REFUSAL_MESSAGE = "Subagent fanout is not authorized for this child.";

export type { SubagentExecutorRuntimeDeps, SubagentParamsLike } from "./subagent-executor-types.js";

async function handleManagementRequest(input: {
	params: SubagentParamsLike;
	paramsWithResolvedCwd: SubagentParamsLike;
	requestCwd: string;
	ctx: ExtensionContext;
	deps: ResolvedExecutorDeps;
	signal: AbortSignal;
}): Promise<SubagentToolResult> {
	const { params, paramsWithResolvedCwd, requestCwd, ctx, deps, signal } = input;
	const action = params.action;
	if (!action) {
		return {
			content: [{ type: "text", text: "Missing action." }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
	if ((REMOVED_SUBAGENT_ACTIONS as readonly string[]).includes(action)) {
		return {
			content: [{ type: "text", text: removedSubagentActionMessage(action) }],
			isError: true,
			details: { mode: "management" as const, results: [] },
		};
	}
	if (!(SUBAGENT_ACTIONS as readonly string[]).includes(action)) {
		return {
			content: [{ type: "text", text: `Unknown action: ${action}. Valid: ${SUBAGENT_ACTIONS.join(", ")}` }],
			isError: true,
			details: { mode: "management" as const, results: [] },
		};
	}
	if (isManagementActionsRestricted(deps) && MUTATING_MANAGEMENT_ACTIONS.has(action)) {
		return {
			content: [{ type: "text", text: `Action '${action}' is not available from child-safe subagent fanout mode.` }],
			isError: true,
			details: { mode: "management" as const, results: [] },
		};
	}
	// Run control (`pause`, `resume`, `quit`) is privileged control over a child, so only the
	// observing actions reach handlers for a child without fanout authorization.
	if (deps.childPolicy && !deps.childPolicy.fanoutAuthorized && !READ_ONLY_MANAGEMENT_ACTIONS.has(action)) {
		return {
			content: [{ type: "text", text: FANOUT_REFUSAL_MESSAGE }],
			isError: true,
			details: { mode: "management" as const, results: [] },
		};
	}
	// Delegation is one level deep: a child may never control another child.
	if (!READ_ONLY_MANAGEMENT_ACTIONS.has(action)) {
		const childRefusal = refuseSubagentChildDelegation(ctx, "management");
		if (childRefusal) return childRefusal;
	}
	if (action === "models") {
		const current = ctx.model;
		const modelScope = resolveSessionModelScope(ctx, deps.pi.getSettings?.());
		const models = filterModelsByScope(ctx.modelRegistry?.getAvailable() ?? [], modelScope).map((model) => ({
			provider: model.provider,
			id: model.id,
			fullId: `${model.provider}/${model.id}`,
			isCurrent: current !== undefined && model.provider === current.provider && model.id === current.id,
			availableThinkingLevels: getSupportedThinkingLevels(model),
		}));
		const structuredContent = { action, models };
		return {
			content: [{ type: "text", text: JSON.stringify(structuredContent) }],
			structuredContent,
			details: { mode: "management", results: [] },
		};
	}
	if (action === "wait") {
		const budgetMs = normalizeWaitActionBudget(
			params.budgetMs,
			SUBAGENT_WAIT_ACTION.waitLabel,
			typeof params.id === "string" ? params.id : SUBAGENT_WAIT_ACTION.exampleTaskId,
		);
		if (isScriptSubagentCall(ctx)) return waitForScriptChild(ctx, { ...params, budgetMs }, signal);
		// A wait takes the ids status and resume take: a child's id or Intercom name waits for the task it runs.
		const target = params.id === undefined ? undefined : subagentWaitTaskId(ctx, params.id);
		if (typeof target === "object")
			return {
				content: [{ type: "text", text: target.error }],
				isError: true,
				details: { mode: "management", results: [], taskError: target.error },
			};
		const tree = target && subagentChildCardRecord(undefined, target);
		const deadline = tree && tree.taskId === target ? worktreeWaitDeadline(tree) : undefined;
		const waitSignal = deadline ? AbortSignal.any([signal, deadline.signal]) : signal;
		const host = ctx.getAgentTaskHost?.();
		const observed =
			host && target !== undefined
				? await host
						.waitForTask(target as import("@bastani/atomic").TaskId, budgetMs, undefined, waitSignal)
						.finally(() => deadline?.dispose())
				: { ok: false as const, error: { code: "UnknownTask", message: "Task not found in this owner" } };
		if (
			tree &&
			finishingWorktreeStatus(tree) &&
			(deadline?.signal.aborted ||
				(signal.aborted && !observed.ok && observed.error.code === "ObserverCancelled") ||
				(observed.ok && observed.value.kind !== "settled"))
		) {
			return {
				content: [{ type: "text", text: `${params.id} is finishing. ${CLEANUP_IN_BACKGROUND}` }],
				details: { mode: "management", results: [] },
			};
		}
		// Esc ends the wait, never the child: it keeps running and reports by its completion notice.
		if (signal.aborted && !observed.ok && observed.error.code === "ObserverCancelled")
			return {
				content: [
					{
						type: "text",
						text: `Stopped waiting for ${params.id}. It keeps running in the background; its completion notice arrives when it finishes.`,
					},
				],
				details: { mode: "management", results: [] },
			};
		if (!observed.ok && observed.error.code === "UnknownTask") {
			const unknown = unknownSubagentWaitTarget(params.id);
			return {
				content: [{ type: "text", text: unknown }],
				isError: true,
				details: { mode: "management", results: [], taskError: unknown },
			};
		}
		const settled =
			observed.ok && observed.value.kind === "settled"
				? [{ taskId: observed.value.taskId, result: observed.value.result }]
				: [];
		const settledOutput =
			settled.length > 0 ? await settledTaskOutputText(ctx.getAgentTaskHost?.(), settled, signal) : "";
		// #7375: the wait reports the attempt it named; a child that runs again names the task it runs as now.
		const newer =
			host && settled.length > 0
				? await newerSubagentAttempt(ctx, host, params.id as import("@bastani/atomic").TaskId)
				: undefined;
		const newerNote =
			newer === undefined
				? ""
				: `\nChild ${newer.childId} now runs as ${newer.currentTaskId} (${newer.currentState}); this result is from ${params.id} only.`;
		return handingSettlements(
			{
				content: [
					{
						type: "text",
						text: `${observed.ok && observed.value.kind === "settled" && subagentTaskResultLabel(observed.value.result) === "killed (non-resumable)" ? "Killed. This child cannot be resumed. Underlying host observation:\n" : ""}${JSON.stringify(observed.ok ? observed.value : observed.error)}${settledOutput}${newerNote}`,
					},
				],
				details: {
					mode: "management",
					results: [],
					...(observed.ok
						? {
								taskResponse: { kind: "admitted", observation: observed.value } as const,
								taskRecords: taskResponseRecords(
									{ kind: "admitted", observation: observed.value },
									ctx.getAgentTaskHost?.(),
								),
							}
						: { taskError: observed.error.message }),
				},
				...(!observed.ok ? { isError: true } : {}),
			},
			settled,
		);
	}
	if ((SUBAGENT_RUN_CONTROL_ACTIONS as readonly string[]).includes(action)) {
		const result = await controlSubagentChildren(
			deps,
			ctx,
			{
				action: action as SubagentRunControlAction,
				...((paramsWithResolvedCwd.id ?? paramsWithResolvedCwd.runId)
					? { id: paramsWithResolvedCwd.id ?? paramsWithResolvedCwd.runId }
					: {}),
				...(params.message !== undefined ? { message: params.message } : {}),
				...(params.all !== undefined ? { all: params.all } : {}),
			},
			signal,
		);
		return isScriptSubagentCall(ctx) ? scriptControlResult(result) : result;
	}
	if (action === "status" && isScriptSubagentCall(ctx))
		return scriptResult({ action, children: await subagentScriptChildren(ctx, params.id) });
	const targetTaskId = paramsWithResolvedCwd.id ?? paramsWithResolvedCwd.runId;
	const host = action === "status" && targetTaskId ? ctx.getAgentTaskHost?.() : undefined;
	const lease = host && targetTaskId ? host.resolveTask(targetTaskId as import("@bastani/atomic").TaskId) : undefined;
	// A task this process runs or ran names its child by its admission, never by a saved record that once had the same
	// task number in an earlier process; a task no child of this session was admitted as names none.
	const admitted = lease?.ok ? admittedSubagentChild(lease.value, subagentChildOwner(ctx).sessionId) : undefined;
	const childOfId = lease?.ok ? admitted?.childId : targetTaskId;
	// A paused or quit child awaits resume; its records outlive its task and a restart.
	const awaitingResume =
		action === "status" && (childOfId !== undefined || targetTaskId === undefined)
			? subagentChildrenAwaitingResume(ctx, childOfId)
			: [];
	// The ids of that child as they stand now, from the same records a script's `status` reads.
	const identity = action === "status" && childOfId ? await childIdentity(ctx, childOfId) : undefined;
	if (host && lease?.ok) {
		const taskId = targetTaskId as import("@bastani/atomic").TaskId;
		const watched = host.watchOwnerTasks();
		if (watched.ok) {
			const records = watched.value.snapshot.tasks.filter((task) => task.ref.taskId === taskId);
			watched.value.dispose();
			const settledOutput = await settledTaskOutputText(host, settledOutputsFromRecords(records), signal);
			const named = identity?.child;
			const shown = records.map((record) =>
				subagentTaskStatusRecord(
					record,
					named && { intercomTarget: named.intercomTarget, intercomGroup: named.intercomGroup },
				),
			);
			const child = subagentChildCardRecord(undefined, taskId);
			const cleanup =
				child && child.taskId === taskId && finishingWorktreeStatus(child)
					? `${taskId} is finishing. ${CLEANUP_IN_BACKGROUND}\n`
					: "";
			const starting = shown.flatMap((record) =>
				record.start === undefined
					? []
					: [
							`${record.ref.taskId}${record.intercomTarget ? ` (${record.intercomTarget})` : ""} is ${record.start.summary}.`,
						],
			);
			return {
				content: [
					{
						type: "text",
						text: `${cleanup}${awaitingResume.length > 0 ? `${awaitingResume.join("\n")}\n` : ""}${starting.length > 0 ? `${starting.join("\n")}\n` : ""}${identity?.text ? `${identity.text}\n` : ""}${records.some((task) => task.execution.kind === "settled" && subagentTaskResultLabel(task.execution.result) === "killed (non-resumable)") ? "Killed. This child cannot be resumed. Underlying host records:\n" : ""}${JSON.stringify(shown)}${settledOutput}`,
					},
				],
				details: { mode: "management", results: [], taskRecords: records },
			};
		}
		return {
			content: [{ type: "text", text: watched.error.message }],
			isError: true,
			details: { mode: "management", results: [], taskError: watched.error.message },
		};
	}
	if (targetTaskId && awaitingResume.length > 0)
		return {
			content: [{ type: "text", text: [awaitingResume.join("\n"), identity?.text].filter(Boolean).join("\n\n") }],
			details: { mode: "management", results: [] },
		};
	if (action === "status") {
		const targetRunId = paramsWithResolvedCwd.id ?? paramsWithResolvedCwd.runId;
		const foreground = getForegroundControl(deps.state, targetRunId);
		// Only runs this session launched: another session's children are not its to pause or quit.
		const launched = await subagentRunsLaunchedBy(ctx);
		const live =
			inspectInProcessChildStatus(targetRunId, (runId) => launched.has(runId)) ??
			(foreground ? foregroundStatusResult(foreground) : undefined);
		if (awaitingResume.length > 0 || identity?.text) {
			const liveText = live?.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
			const text = [
				liveText,
				awaitingResume.length > 0 && `Awaiting resume:\n${awaitingResume.join("\n")}`,
				identity?.text,
			]
				.filter(Boolean)
				.join("\n\n");
			return { details: live?.details ?? { mode: "management", results: [] }, content: [{ type: "text", text }] };
		}
		if (live) return live;
		return {
			content: [
				{
					type: "text",
					text: targetRunId ? `No in-process child found for '${targetRunId}'.` : "No in-process subagent found.",
				},
			],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
	return handleManagementAction(action, paramsWithResolvedCwd, { ...ctx, cwd: requestCwd }, isScriptSubagentCall(ctx));
}

type StatusChild = Extract<Awaited<ReturnType<typeof subagentStatusChildren>>, readonly unknown[]>[number];

/**
 * The children of this session that `id` names, as one line each with the ids a caller keeps: the durable child id,
 * the task it runs or last ran as, and its Intercom target and group; and `child` when `id` names exactly one. Nothing
 * when `id` names none of this session's children; when it names several, or their records cannot be read, says so.
 */
async function childIdentity(
	ctx: ExtensionContext,
	id: string,
): Promise<{ readonly text?: string; readonly child?: StatusChild }> {
	let children: Awaited<ReturnType<typeof subagentStatusChildren>>;
	try {
		children = await subagentStatusChildren(ctx, id);
	} catch (error) {
		return { text: `Children: unavailable (${error instanceof Error ? error.message : String(error)})` };
	}
	if ("reason" in children) return children.ambiguous ? { text: children.reason } : {};
	if (children.length === 0) return {};
	const lines = children.map((child) =>
		[
			`- childId ${child.childId} (${child.agent}, ${child.state})`,
			child.taskId && `taskId ${child.taskId}`,
			child.intercomTarget && `intercomTarget ${child.intercomTarget}`,
			child.intercomGroup && `intercomGroup ${child.intercomGroup}`,
			child.resumeCall && `resume it with { action: "resume", id: "${child.childId}", message? }`,
		]
			.filter(Boolean)
			.join(" · "),
	);
	return { text: `Children:\n${lines.join("\n")}`, ...(children.length === 1 ? { child: children[0] } : {}) };
}

function inferExecutionMode(params: SubagentParamsLike): "single" | "parallel" {
	if ((params.tasks?.length ?? 0) > 0) return "parallel";
	return "single";
}

/** Refuse an out-of-range heartbeat cadence before anything launches. */
function invalidHeartbeatResult(params: SubagentParamsLike): SubagentToolResult | undefined {
	try {
		if (params.heartbeatMs !== undefined) validateTaskHeartbeatMs(params.heartbeatMs);
		for (const [index, task] of (params.tasks ?? []).entries())
			if (task.heartbeatMs !== undefined) validateTaskHeartbeatMs(task.heartbeatMs, `tasks[${index}].heartbeatMs`);
		return undefined;
	} catch (error) {
		return {
			content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
			isError: true,
			details: { mode: inferExecutionMode(params), results: [] },
		};
	}
}

function duplicateSubagentCallResult(params: SubagentParamsLike): SubagentToolResult {
	return {
		content: [
			{
				type: "text",
				text: "Rejected: a subagent call is already in progress. Issue exactly ONE subagent call per turn.",
			},
		],
		isError: true,
		details: { mode: inferExecutionMode(params), results: [] },
	};
}

export function createSubagentExecutor(rawDeps: ExecutorDeps): {
	execute: (
		id: string,
		params: SubagentParamsLike,
		signal: AbortSignal,
		onUpdate: ((r: SubagentToolResult) => void) | undefined,
		ctx: ExtensionContext,
	) => Promise<SubagentToolResult>;
} {
	const deps: ResolvedExecutorDeps = { ...rawDeps, runtime: resolveSubagentExecutorRuntimeDeps(rawDeps.runtime) };
	const execute = async (
		_id: string,
		params: SubagentParamsLike,
		signal: AbortSignal,
		onUpdate: ((r: SubagentToolResult) => void) | undefined,
		ctx: ExtensionContext,
	): Promise<SubagentToolResult> => {
		deps.state.baseCwd = ctx.cwd;
		deps.state.foregroundControls ??= new Map();
		deps.state.lastForegroundControlId ??= null;
		const requestCwd = resolveRequestedCwd(ctx.cwd, params.cwd);
		const paramsWithResolvedCwd = params.cwd === undefined ? params : { ...params, cwd: requestCwd };
		if (params.action) {
			return handleManagementRequest({ params, paramsWithResolvedCwd, requestCwd, ctx, deps, signal });
		}
		// Fanout authorization gates delegation and privileged control, not the read-only actions.
		if (deps.childPolicy && !deps.childPolicy.fanoutAuthorized) {
			return {
				content: [{ type: "text", text: FANOUT_REFUSAL_MESSAGE }],
				isError: true,
				details: { mode: inferExecutionMode(params), results: [] },
			};
		}

		const childRefusal = refuseSubagentChildDelegation(ctx, inferExecutionMode(params));
		if (childRefusal) return childRefusal;

		const preAdmissionLimitError = checkParallelTaskCountLimit(
			paramsWithResolvedCwd,
			resolveTopLevelParallelMaxTasks(deps.config.parallel?.maxTasks),
			ctx.cwd,
		);
		if (preAdmissionLimitError) return preAdmissionLimitError;

		const named = await prepareNamedWorktrees(paramsWithResolvedCwd, ctx.cwd, {
			signal,
			onWaiting: (message) => {
				if (message)
					onUpdate?.({
						content: [{ type: "text", text: message }],
						details: { mode: inferExecutionMode(params), results: [] },
					});
			},
		});
		if (named.error) return named.error;
		const built = await prepareExecutionContext({ params: named.params, ctx, signal, onUpdate, deps });
		if (built.error) return built.error;
		const prepared = built.prepared!;
		// A named worktree is recorded with its child, like a `worktree: true` one, but never removed (#5202).
		const namedWorktrees = registerNamedRunWorktrees(prepared.runId, namedWorktreesByIndex(prepared.effectiveParams));
		try {
			if (prepared.hasTasks || prepared.hasSingle) {
				const run = prepared.hasTasks ? runParallelPath : runSinglePath;
				const result = await run(prepared.execData, deps);
				return isScriptSubagentCall(ctx)
					? scriptLaunchReceipt(prepared.runId, prepared.effectiveParams, result)
					: withForkContext(result, prepared.effectiveParams.context);
			}
		} catch (error) {
			return toExecutionErrorResult(prepared.effectiveParams, error);
		} finally {
			namedWorktrees.release();
			if (prepared.foregroundControl) {
				clearPendingForegroundControlNotices(deps.state, prepared.runId);
				deps.state.foregroundControls.delete(prepared.runId);
				if (deps.state.lastForegroundControlId === prepared.runId) {
					deps.state.lastForegroundControlId = null;
				}
			}
		}

		return withForkContext(
			{
				content: [{ type: "text", text: "Invalid params" }],
				isError: true,
				details: { mode: "single" as const, results: [] },
			},
			prepared.effectiveParams.context,
		);
	};

	const executeWithBurstCollection = createExecutionBurstDispatcher({
		execute,
		isActive: () => deps.state.subagentInProgress === true,
		setActive: (active) => {
			deps.state.subagentInProgress = active;
		},
		duplicateResult: duplicateSubagentCallResult,
		ownError: (params, ctx, preparedTasks) => launchSetupError(params, ctx, deps, preparedTasks),
	});

	return {
		execute: async (id, params, signal, onUpdate, ctx) => {
			if (params.action) return execute(id, params, signal, onUpdate, ctx);
			// Under a task host every launch runs in the background; one that still asks to wait in the foreground is
			// told so. Without one the call still runs its children directly and waits for them, so nothing changed.
			const legacy = takeLegacyForegroundWait(id, params, ctx);
			const result = await (invalidHeartbeatResult(legacy.params) ??
				// Model calls in one assistant message may coalesce. Each nested launch has its own caller and
				// admission signal; never let a sibling's call admit children for a script that has ended.
				(isScriptSubagentCall(ctx)
					? execute(id, legacy.params, signal, onUpdate, ctx)
					: executeWithBurstCollection(id, legacy.params, signal, onUpdate, ctx, legacy.wait)));
			return legacy.foreground && ctx.getAgentTaskHost ? withLegacyForegroundWaitNote(result) : result;
		},
	};
}
