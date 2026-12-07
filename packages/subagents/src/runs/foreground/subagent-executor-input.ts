import type { AgentConfig } from "../../agents/agents.js";
import type { Details, SubagentToolResult } from "../../shared/types.js";
import { resolveRequestedCwd } from "./subagent-executor-cwd.js";
import { BURST_TASK_INPUT_INDEX, type SubagentParamsLike, type TaskParam } from "./subagent-executor-types.js";

export function validateExecutionInput(
	params: SubagentParamsLike,
	agents: AgentConfig[],
	hasTasks: boolean,
	hasSingle: boolean,
	parallelAgentConfigs?: AgentConfig[],
): SubagentToolResult | null {
	if (Number(hasTasks) + Number(hasSingle) !== 1) {
		return {
			content: [
				{
					type: "text",
					text: `Provide exactly one mode: { agent, task } for one child or { tasks: [...] } for parallel children. To observe or control a child you launched, pass action ("wait", "status", "pause", "resume" or "quit") with its id. Agents: ${agents.map((a) => a.name).join(", ") || "none"}`,
				},
			],
			isError: true,
			details: { mode: "single" as const, results: [] },
		};
	}

	if (hasSingle) {
		const reads = params.reads;
		if (
			reads !== undefined &&
			reads !== false &&
			(!Array.isArray(reads) || reads.some((entry) => typeof entry !== "string"))
		) {
			return {
				content: [{ type: "text", text: "reads must be an array of file path strings or false" }],
				isError: true,
				details: { mode: "single", results: [] },
			};
		}
	}

	if (hasSingle && params.agent && !agents.find((agent) => agent.name === params.agent)) {
		return {
			content: [{ type: "text", text: `Unknown agent: ${params.agent}` }],
			isError: true,
			details: { mode: "single" as const, results: [] },
		};
	}

	if (hasTasks && params.tasks) {
		for (let i = 0; i < params.tasks.length; i++) {
			const task = params.tasks[i]!;
			const agent = parallelAgentConfigs?.[i] ?? agents.find((candidate) => candidate.name === task.agent);
			if (!agent || agent.name !== task.agent) {
				return {
					content: [{ type: "text", text: `Unknown agent: ${task.agent} (task ${i + 1})` }],
					isError: true,
					details: { mode: "parallel" as const, results: [] },
				};
			}
		}
	}

	return null;
}

export function getRequestedModeLabel(params: SubagentParamsLike): Details["mode"] {
	if ((params.tasks?.length ?? 0) > 0) return "parallel";
	if (params.agent) return "single";
	return "single";
}

export function applyAgentDefaultContext(params: SubagentParamsLike, agents: AgentConfig[]): SubagentParamsLike {
	if (params.context !== undefined) return params;
	const byName = new Map(agents.map((agent) => [agent.name, agent]));
	const names: string[] = [];
	if (params.agent) names.push(params.agent);
	for (const task of params.tasks ?? []) names.push(task.agent);
	return names.some((name) => byName.get(name)?.defaultContext === "fork") ? { ...params, context: "fork" } : params;
}

function buildRequestedModeError(params: SubagentParamsLike, message: string): SubagentToolResult {
	return withForkContext(
		{
			content: [{ type: "text", text: message }],
			isError: true,
			details: { mode: getRequestedModeLabel(params), results: [] },
		},
		params.context,
	);
}

/**
 * Per-call memory guard on eager task expansion when no explicit `parallel.maxTasks` is configured.
 * A session still has no cap on total subagents across calls; this prevents a single malformed `count`
 * (for example `count: 100000000`) from exhausting engine heap before admission.
 */
export const MAX_EXPANDED_TASKS_PER_CALL = 10_000;

/**
 * Per-call bound on eager `worktree: true` checkouts created on disk before any child starts.
 * Larger isolated swarms should run in batches or omit `worktree: true`.
 */
export const MAX_EAGER_WORKTREE_TASKS = 64;

/**
 * Counts expanded tasks arithmetically in O(tasks.length) time and O(1) memory, checking validity and
 * overflow before allocating any expanded task objects.
 */
export function countExpandedParallelTasks(tasks: TaskParam[]): { total?: number; error?: string } {
	let total = 0;
	for (let taskIndex = 0; taskIndex < tasks.length; taskIndex++) {
		const task = tasks[taskIndex]!;
		const rawCount = (task as TaskParam & { count?: unknown }).count;
		if (rawCount !== undefined && (typeof rawCount !== "number" || !Number.isSafeInteger(rawCount) || rawCount < 1)) {
			return { error: `tasks[${task[BURST_TASK_INPUT_INDEX] ?? taskIndex}].count must be an integer >= 1` };
		}
		const count = rawCount ?? 1;
		if (count > Number.MAX_SAFE_INTEGER - total) {
			return { error: `tasks[${task[BURST_TASK_INPUT_INDEX] ?? taskIndex}].count exceeds maximum safe task count` };
		}
		total += count;
	}
	return { total };
}

/**
 * Validates parallel task counts and pre-admission bounds (`parallel.maxTasks`, independent single-call
 * expansion guard, and eager `worktree: true` / distinct named-worktree checkout bounds) without
 * materializing expanded task objects or creating worktrees.
 */
export function checkParallelTaskCountLimit(
	params: SubagentParamsLike,
	maxParallelTasks: number = Number.POSITIVE_INFINITY,
	runtimeCwd?: string,
): SubagentToolResult | undefined {
	if (!params.tasks) return undefined;
	const counted = countExpandedParallelTasks(params.tasks);
	if (counted.error !== undefined) return buildRequestedModeError(params, counted.error);
	const total = counted.total!;
	if (Number.isFinite(maxParallelTasks) && total > maxParallelTasks) {
		return {
			content: [
				{
					type: "text",
					text: `Too many parallel tasks (${total} after count expansion). Maximum is ${maxParallelTasks} (configure parallel.maxTasks in ~/.atomic/agent/extensions/subagent/config.json).`,
				},
			],
			isError: true,
			details: { mode: "parallel" as const, results: [] },
		};
	}
	if (total > MAX_EXPANDED_TASKS_PER_CALL) {
		return {
			content: [
				{
					type: "text",
					text: `Too many parallel tasks in a single call (${total} after count expansion). Split swarms above ${MAX_EXPANDED_TASKS_PER_CALL} tasks across multiple parallel calls.`,
				},
			],
			isError: true,
			details: { mode: "parallel" as const, results: [] },
		};
	}
	if (params.worktree === true && total > MAX_EAGER_WORKTREE_TASKS) {
		return {
			content: [
				{
					type: "text",
					text: `Too many parallel tasks for worktree: true in a single call (${total} after count expansion). Maximum eager worktrees per call is ${MAX_EAGER_WORKTREE_TASKS}; split isolated worktree runs into smaller batches or omit worktree: true.`,
				},
			],
			isError: true,
			details: { mode: "parallel" as const, results: [] },
		};
	}
	const topLevelNamed = typeof params.worktree === "object" && params.worktree !== null ? params.worktree : undefined;
	const callCwd = params.cwd ?? runtimeCwd ?? "";
	const distinctNamedWorktrees = new Set<string>();
	for (const task of params.tasks) {
		const request = task.worktree ?? topLevelNamed;
		if (!request) continue;
		const taskCwd = callCwd ? resolveRequestedCwd(callCwd, task.cwd) : (task.cwd ?? "");
		distinctNamedWorktrees.add(`${taskCwd}\0${request.branch}\0${request.path ?? ""}`);
		if (distinctNamedWorktrees.size > MAX_EAGER_WORKTREE_TASKS) {
			return {
				content: [
					{
						type: "text",
						text: `Too many distinct named worktrees in a single call (more than ${MAX_EAGER_WORKTREE_TASKS}). Reuse a shared named worktree or split across multiple calls.`,
					},
				],
				isError: true,
				details: { mode: "parallel" as const, results: [] },
			};
		}
	}
	return undefined;
}

export function normalizeRepeatedParallelCounts(
	params: SubagentParamsLike,
	maxParallelTasks: number = Number.POSITIVE_INFINITY,
	runtimeCwd?: string,
): {
	params?: SubagentParamsLike;
	error?: SubagentToolResult;
} {
	if (!params.tasks) return { params };
	const limitError = checkParallelTaskCountLimit(params, maxParallelTasks, runtimeCwd);
	if (limitError) return { error: limitError };
	const expanded: TaskParam[] = [];
	for (const task of params.tasks) {
		const rawCount = (task as TaskParam & { count?: unknown }).count as number | undefined;
		const { count: _count, ...concreteTask } = task;
		for (let repeat = 0; repeat < (rawCount ?? 1); repeat++) expanded.push({ ...concreteTask });
	}
	return { params: { ...params, tasks: expanded } };
}

export function withForkContext(
	result: SubagentToolResult,
	context: SubagentParamsLike["context"],
): SubagentToolResult {
	if (context !== "fork" || !result.details) return result;
	return {
		...result,
		details: {
			...result.details,
			context: "fork",
		},
	};
}

export function toExecutionErrorResult(params: SubagentParamsLike, error: unknown): SubagentToolResult {
	const message = error instanceof Error ? error.message : String(error);
	return withForkContext(
		{
			content: [{ type: "text", text: message }],
			isError: true,
			details: { mode: getRequestedModeLabel(params), results: [] },
		},
		params.context,
	);
}
