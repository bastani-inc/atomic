import * as path from "node:path";
import { pathExists } from "../../shared/path-exists.js";
import type { ResolvedStepBehavior } from "../../shared/settings.js";
import type { ExtensionConfig, SubagentToolResult } from "../../shared/types.js";
import { resolveChildCwd } from "../../shared/utils.js";
import type {
	NamedWorktree,
	NamedWorktreeOptions,
	NamedWorktreeRepoCache,
	ResolvedNamedWorktreeTarget,
} from "../shared/named-worktree.js";
import * as namedWorktree from "../shared/named-worktree.js";
import { resolveSingleOutputPath } from "../shared/single-output.js";
import {
	createWorktrees,
	findWorktreeTaskCwdConflict,
	formatWorktreeTaskCwdConflict,
	type WorktreeSetup,
} from "../shared/worktree.js";
import { missingCwdMessage, resolveRequestedCwd } from "./subagent-executor-cwd.js";
import { MAX_EAGER_WORKTREE_TASKS } from "./subagent-executor-input.js";
import { NAMED_WORKTREE, type SubagentParamsLike, type TaskParam } from "./subagent-executor-types.js";

export function buildParallelModeError(message: string): SubagentToolResult {
	return {
		content: [{ type: "text", text: message }],
		isError: true,
		details: { mode: "parallel" as const, results: [] },
	};
}

export async function createParallelWorktreeSetup(
	enabled: boolean | undefined,
	cwd: string,
	runId: string,
	tasks: TaskParam[],
	setupHook: ExtensionConfig["worktreeSetupHook"],
	setupHookTimeoutMs: ExtensionConfig["worktreeSetupHookTimeoutMs"],
): Promise<{ setup?: WorktreeSetup; errorResult?: SubagentToolResult }> {
	if (!enabled) return {};
	try {
		return {
			setup: await createWorktrees(cwd, runId, tasks.length, {
				agents: tasks.map((task) => task.agent),
				setupHook: setupHook ? { hookPath: setupHook, timeoutMs: setupHookTimeoutMs } : undefined,
			}),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { errorResult: buildParallelModeError(message) };
	}
}

export async function buildParallelWorktreeTaskCwdError(
	tasks: ReadonlyArray<{ agent: string; cwd?: string }>,
	sharedCwd: string,
): Promise<string | undefined> {
	const conflict = await findWorktreeTaskCwdConflict(tasks, sharedCwd);
	if (!conflict) return undefined;
	return formatWorktreeTaskCwdConflict(conflict, sharedCwd);
}

export function resolveParallelTaskCwd(
	task: TaskParam,
	paramsCwd: string,
	worktreeSetup: WorktreeSetup | undefined,
	index: number,
): string {
	if (worktreeSetup) return worktreeSetup.worktrees[index]!.agentCwd;
	return resolveChildCwd(paramsCwd, task.cwd);
}

/** Where a parallel run saves each `worktree: true` child's edits as a patch: a directory of its own per run. */
export function parallelWorktreeDiffsDir(artifactsDir: string, runId: string): string {
	return path.join(artifactsDir, "worktree-diffs", runId.replaceAll("/", "+"));
}

export function findDuplicateParallelOutputPath(input: {
	tasks: TaskParam[];
	behaviors: ResolvedStepBehavior[];
	paramsCwd: string;
	ctxCwd: string;
	worktreeSetup?: WorktreeSetup;
	unresolvedCwd?: (task: TaskParam) => boolean;
}): string | undefined {
	const seen = new Map<string, { index: number; agent: string }>();
	for (let index = 0; index < input.tasks.length; index++) {
		const behavior = input.behaviors[index];
		if (!behavior?.output) continue;
		const task = input.tasks[index]!;
		// An absolute output is known even if the run failed before making this task's worktree.
		if (input.unresolvedCwd?.(task) && !path.isAbsolute(behavior.output)) continue;
		const taskCwd = resolveParallelTaskCwd(task, input.paramsCwd, input.worktreeSetup, index);
		const outputPath = resolveSingleOutputPath(behavior.output, input.ctxCwd, taskCwd);
		if (!outputPath) continue;
		const previous = seen.get(outputPath);
		if (previous) {
			return `Parallel tasks ${previous.index + 1} (${previous.agent}) and ${index + 1} (${task.agent}) resolve output to the same path: ${outputPath}. Use distinct output paths.`;
		}
		seen.set(outputPath, { index, agent: task.agent });
	}
	return undefined;
}

function launchError(params: SubagentParamsLike, message: string): SubagentToolResult {
	return {
		content: [{ type: "text", text: message }],
		isError: true,
		details: { mode: (params.tasks?.length ?? 0) > 0 ? "parallel" : "single", results: [] },
	};
}

function withNamedWorktree<T extends { cwd?: string; worktree?: SubagentParamsLike["worktree"] }>(
	value: T,
	worktree: NamedWorktree,
): Omit<T, "worktree"> & { cwd: string; [NAMED_WORKTREE]: NamedWorktree } {
	const { worktree: _request, ...rest } = value;
	return { ...rest, cwd: worktree.agentCwd, [NAMED_WORKTREE]: worktree };
}

/**
 * Before any child starts: refuse a launch whose cwd is missing, and check out the named worktree each child asks for
 * (#5202), setting the child's cwd to it. A top-level named worktree applies to the single child, or to each task
 * that names none of its own. `worktree: true` is left as it is.
 */
/** The error a launch fails with before any worktree is made: a working directory that does not exist, or worktree requests that do not go together. */
export async function launchDirectoryError(
	params: SubagentParamsLike,
	runtimeCwd: string,
): Promise<SubagentToolResult | undefined> {
	const callCwd = params.cwd ?? runtimeCwd;
	const tasks = params.tasks ?? [];
	const cwds = [callCwd, ...tasks.map((task) => resolveRequestedCwd(callCwd, task.cwd))];
	for (const cwd of cwds) {
		if (!(await pathExists(cwd))) return launchError(params, missingCwdMessage(cwd));
	}
	if (params.worktree === true && tasks.some((task) => task.worktree !== undefined))
		return launchError(
			params,
			"worktree: true gives each task a new worktree of its own, so it cannot be combined with a task's named worktree. Use one or the other.",
		);
	return undefined;
}

function tooManyNamedWorktreesError(params: SubagentParamsLike): SubagentToolResult {
	return launchError(
		params,
		`Too many distinct named worktrees in a single call (more than ${MAX_EAGER_WORKTREE_TASKS}). Reuse a shared named worktree or split across multiple calls.`,
	);
}

async function resolveTaskNamedWorktreeTargets(
	params: SubagentParamsLike,
	runtimeCwd: string,
	options: { readonly ignoreResolutionErrors?: boolean } = {},
): Promise<
	| { readonly targets: Array<ResolvedNamedWorktreeTarget | undefined>; readonly error?: undefined }
	| { readonly targets?: undefined; readonly error: SubagentToolResult }
> {
	const callCwd = params.cwd ?? runtimeCwd;
	const tasks = params.tasks ?? [];
	const topLevel = typeof params.worktree === "object" && params.worktree !== null ? params.worktree : undefined;
	const repoCache: NamedWorktreeRepoCache = new Map();
	const distinctTargets = new Set<string>();
	const targets: Array<ResolvedNamedWorktreeTarget | undefined> = [];
	for (const task of tasks) {
		const request = task.worktree ?? topLevel;
		if (!request) {
			targets.push(undefined);
			continue;
		}
		const taskCwd = resolveRequestedCwd(callCwd, task.cwd);
		try {
			const target = await namedWorktree.resolveNamedWorktreeTarget(taskCwd, request, repoCache);
			distinctTargets.add(target.key);
			if (distinctTargets.size > MAX_EAGER_WORKTREE_TASKS) {
				return { error: tooManyNamedWorktreesError(params) };
			}
			targets.push(target);
		} catch (error) {
			if (options.ignoreResolutionErrors) {
				targets.push(undefined);
				continue;
			}
			const detail = error instanceof Error ? error.message : String(error);
			return { error: launchError(params, `worktree: could not find the repository of ${taskCwd}: ${detail}`) };
		}
	}
	return { targets };
}

/** Checks whether a launch requests more than {@link MAX_EAGER_WORKTREE_TASKS} distinct named checkouts without creating any. */
export async function checkNamedWorktreeTargetLimit(
	params: SubagentParamsLike,
	runtimeCwd: string,
): Promise<SubagentToolResult | undefined> {
	if (!params.tasks?.length) return undefined;
	const resolved = await resolveTaskNamedWorktreeTargets(params, runtimeCwd, { ignoreResolutionErrors: true });
	return resolved.error;
}

export async function prepareNamedWorktrees(
	params: SubagentParamsLike,
	runtimeCwd: string,
	options: NamedWorktreeOptions = {},
): Promise<{ params: SubagentParamsLike; error?: undefined } | { params?: undefined; error: SubagentToolResult }> {
	const directoryError = await launchDirectoryError(params, runtimeCwd);
	if (directoryError) return { error: directoryError };
	const callCwd = params.cwd ?? runtimeCwd;
	const tasks = params.tasks ?? [];
	const topLevel = typeof params.worktree === "object" && params.worktree !== null ? params.worktree : undefined;
	try {
		if (tasks.length === 0)
			return {
				params: topLevel
					? withNamedWorktree(params, await namedWorktree.ensureNamedWorktree(callCwd, topLevel, options))
					: params,
			};
		// Resolve canonical checkout identities first so calls above the distinct-checkout cap fail
		// before creating any checkout, and reuse the exact same identity key for preparation caching.
		const resolved = await resolveTaskNamedWorktreeTargets(params, runtimeCwd);
		if (resolved.error) return { error: resolved.error };
		const { worktree: _topLevel, ...rest } = params;
		const preparedTasks: TaskParam[] = [];
		const ensured = new Map<string, NamedWorktree>();
		for (let index = 0; index < tasks.length; index++) {
			const task = tasks[index]!;
			const request = task.worktree ?? topLevel;
			const target = resolved.targets[index];
			if (!request || !target) {
				preparedTasks.push(task);
				continue;
			}
			const taskCwd = resolveRequestedCwd(callCwd, task.cwd);
			const existing = ensured.get(target.key);
			let worktree: NamedWorktree;
			if (existing) {
				worktree = await namedWorktree.reusePreparedNamedWorktree(existing, taskCwd, target.cwdRelative);
			} else {
				worktree = await namedWorktree.ensureNamedWorktree(taskCwd, request, options);
				ensured.set(target.key, worktree);
			}
			preparedTasks.push(withNamedWorktree(task, worktree));
		}
		return {
			params: {
				...rest,
				...(topLevel ? {} : { worktree: params.worktree }),
				tasks: preparedTasks,
			},
		};
	} catch (error) {
		return { error: launchError(params, error instanceof Error ? error.message : String(error)) };
	}
}

/** The named worktree each child of a prepared launch runs in, by child index. */
export function namedWorktreesByIndex(params: SubagentParamsLike): Map<number, NamedWorktree> {
	const byIndex = new Map<number, NamedWorktree>();
	if (params.tasks?.length) {
		for (const [index, task] of params.tasks.entries()) {
			const worktree = task[NAMED_WORKTREE];
			if (worktree) byIndex.set(index, worktree);
		}
	} else if (params[NAMED_WORKTREE]) byIndex.set(0, params[NAMED_WORKTREE]);
	return byIndex;
}
