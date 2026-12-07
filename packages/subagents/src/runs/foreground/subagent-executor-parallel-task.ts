import { join } from "node:path";
import type { ExtensionContext, SessionManager, SessionStore } from "@bastani/atomic";
import type { AgentConfig } from "../../agents/agents.js";
import { INTERCOM_BRIDGE_MARKER } from "../../intercom/intercom-bridge.js";
import { requestSupervisorAuthorization } from "../../intercom/supervisor-authorization.js";
import { checkLaunchCwd } from "../../shared/launch-cwd.js";
import type { ModelInfo } from "../../shared/model-info.js";
import type { CandidateModelResolver } from "../../shared/model-resolution.js";
import { buildTaskInstructions, type ResolvedStepBehavior } from "../../shared/settings.js";
import type {
	AgentProgress,
	ArtifactConfig,
	ControlEvent,
	IntercomEventBus,
	MaxOutputConfig,
	RunSyncOptions,
	SingleResult,
	SubagentState,
	SubagentToolResult,
} from "../../shared/types.js";
import { mapConcurrent } from "../../shared/utils.js";
import { inheritedIntercomGroup, resolveChildIntercomGroup } from "../shared/intercom-group.js";
import { currentModelFullId } from "../shared/model-fallback.js";
import {
	composeExecutionSchedulers,
	createExecutionScheduler,
	type ExecutionScheduler,
	type ExecutionTicket,
} from "../shared/parallel-utils.js";
import { injectSingleOutputInstruction, resolveSingleOutputPath } from "../shared/single-output.js";
import { subagentStartHoldMs } from "../shared/start-progress.js";
import { sharedSubagentSlotPool } from "../shared/subagent-slots.js";
import type { WorktreeSetup } from "../shared/worktree.js";
import { runOwnerlessChild } from "./ownerless-children.js";
import { boundedWorktreeReply, type registerRunWorktrees } from "./run-worktrees.js";
import { holdStartingChild, type StartingChildHold } from "./subagent-child-hold.js";
import type { SubagentChildRecordSink } from "./subagent-child-records.js";
import { subagentChildOwner } from "./subagent-child-records.js";
import {
	isScriptSubagentCall,
	NAMED_WORKTREE,
	type SubagentExecutorRuntimeDeps,
	type TaskParam,
} from "./subagent-executor-types.js";
import { resolveParallelTaskCwd } from "./subagent-executor-worktree.js";
import { runAgentTask } from "./task-execution.js";

interface ForegroundParallelRunInput {
	tasks: TaskParam[];
	/** Call-level task heartbeat cadence; a task's own `heartbeatMs` wins. */
	heartbeatMs?: number;
	taskTexts: string[];
	agents: AgentConfig[];
	agentConfigs?: AgentConfig[];
	ctx: ExtensionContext;
	resourceLoaderInheritanceSnapshot?: import("@bastani/atomic").DefaultResourceLoaderInheritanceSnapshot;
	intercomEvents: IntercomEventBus;
	recordChild?: SubagentChildRecordSink;
	signal: AbortSignal;
	runId: string;
	sessionDirForIndex: (idx?: number) => string | undefined;
	sessionStore?: SessionStore;
	sessionManagerForIndex: (idx?: number) => Promise<SessionManager | undefined>;
	shareEnabled: boolean;
	artifactConfig: ArtifactConfig;
	artifactsDir: string;
	maxOutput?: MaxOutputConfig;
	paramsCwd: string;
	parentDepth?: number;
	availableModels: ModelInfo[];
	knownModelProviders: string[];
	allowedModels?: readonly string[];
	resolveCandidateModel: CandidateModelResolver;
	modelOverrides: (string | undefined)[];
	/** Which tasks run `model: "auto"`, whose `modelOverrides` entry is the model it stood for, not one they named. */
	autoModels?: readonly boolean[];
	behaviors: ResolvedStepBehavior[];
	/** Run-scoped directory holding the shared, precreated progress.md; set when any task tracks progress. */
	progressDir?: string;
	controlConfig: import("../../shared/types.js").ResolvedControlConfig;
	onControlEvent?: (event: ControlEvent) => void;
	childIntercomTarget?: (agent: string, index: number) => string | undefined;
	orchestratorIntercomTarget?: string;
	setIntercomGroup?: string | true;
	sharedAutoIntercomGroup?: string;
	foregroundControl?: SubagentState["foregroundControls"] extends Map<string, infer T> ? T : never;
	concurrencyLimit: number;
	runningCapacity?: number;
	forked?: boolean;
	sessionStartTimeoutMs?: number;
	schedule?: ExecutionScheduler;
	liveResults: (SingleResult | undefined)[];
	liveProgress: (AgentProgress | undefined)[];
	onUpdate?: (r: SubagentToolResult) => void;
	onDetachedExit?: (index: number, result: SingleResult) => void;
	onExecution?: (index: number, runtimeCwd: string, options: RunSyncOptions) => void;
	worktreeSetup?: WorktreeSetup;
	runWorktrees?: ReturnType<typeof registerRunWorktrees>;
	runtime: Pick<SubagentExecutorRuntimeDeps, "runSync">;
}

/** Legacy callers observe detachment, but execution capacity stays held until exit. */
export function runUnboundParallelTask(
	options: RunSyncOptions,
	agent: string,
	task: string,
	schedule: (dispatch: () => Promise<void>) => void,
	run: (options: RunSyncOptions) => Promise<SingleResult>,
): Promise<SingleResult> {
	const observed = Promise.withResolvers<SingleResult>();
	const finished = Promise.withResolvers<void>();
	let started = false;
	let yielded = false;
	const yieldQueued = () => {
		if (started) return;
		yielded = true;
		observed.resolve({
			agent,
			task,
			status: "continued",
			detached: true,
			detachedReason: "intercom-coordination",
			messages: [],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
		});
	};
	options.intercomDetachSignal?.addEventListener("abort", yieldQueued, { once: true });
	schedule(async () => {
		started = true;
		try {
			const result = await run({
				...options,
				onDetachedExit: (result) => {
					try {
						options.onDetachedExit?.(result);
					} finally {
						finished.resolve();
					}
				},
			});
			observed.resolve(result);
			if (!result.detached) {
				finished.resolve();
				if (yielded) options.onDetachedExit?.(result);
			}
			await finished.promise;
		} catch (error) {
			observed.reject(error);
		}
	});
	if (options.intercomDetachSignal?.aborted) yieldQueued();
	return observed.promise.finally(() => options.intercomDetachSignal?.removeEventListener("abort", yieldQueued));
}

/** A child whose setup failed before it started: its own outcome, so its siblings still run and report (#4697). */
function unstartedChildResult(task: TaskParam, error: unknown): SingleResult {
	const message = error instanceof Error ? error.message : String(error);
	return {
		agent: task.agent,
		task: task.task,
		status: "error",
		error: message,
		messages: [],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
		taskResponse: { kind: "unstarted", reason: { kind: "rejected", error: { code: "SpawnFailed", message } } },
	};
}

/** Maximum concurrent launch admissions in one parallel batch so 1,000-task launches do not flood the event loop or broker. */
const PARALLEL_ADMISSION_CONCURRENCY = 16;

export async function runForegroundParallelTasks(input: ForegroundParallelRunInput): Promise<SingleResult[]> {
	const intercomDetachController = new AbortController();
	const host = input.ctx.getAgentTaskHost?.();
	// Admit observations independently; only actual execution holds a concurrency slot.
	// When no explicit runningCapacity overrides machine sizing, share the process-wide machine slot pool
	// across all runs and sessions (strict lock order: per-run concurrency -> machine active slots -> startup wave).
	const sessionKey = host ? subagentChildOwner(input.ctx).sessionId : input.runId;
	const machineSchedule =
		input.runningCapacity === undefined ? sharedSubagentSlotPool().forSession(sessionKey) : undefined;
	const perRunSchedule = Number.isFinite(input.concurrencyLimit)
		? createExecutionScheduler(input.concurrencyLimit)
		: undefined;
	const schedule =
		input.schedule ??
		(perRunSchedule && machineSchedule
			? composeExecutionSchedulers(perRunSchedule, machineSchedule)
			: (perRunSchedule ?? machineSchedule ?? createExecutionScheduler(Number.POSITIVE_INFINITY)));
	const tickets = input.tasks.map(() => schedule.reserve?.());
	const taskCwds = input.tasks.map((task, index) =>
		resolveParallelTaskCwd(task, input.paramsCwd, input.worktreeSetup, index),
	);
	const uniqueCwds = [...new Set(taskCwds)];
	const cwdVerdictMap = new Map<string, Awaited<ReturnType<typeof checkLaunchCwd>>>();
	await mapConcurrent(uniqueCwds, PARALLEL_ADMISSION_CONCURRENCY, async (cwd) => {
		cwdVerdictMap.set(cwd, await checkLaunchCwd(cwd));
	}).catch((error: unknown) => {
		for (const ticket of tickets) ticket?.release();
		throw error;
	});
	const cwdVerdicts = taskCwds.map((cwd) => cwdVerdictMap.get(cwd)!);
	// Each child's hold on its Intercom target, until it registers or its start ends.
	const startHolds = new Map<number, StartingChildHold>();
	const runChild = async (
		task: TaskParam,
		index: number,
		ticket: ExecutionTicket | undefined,
	): Promise<SingleResult> => {
		const childSchedule = ticket ?? schedule;
		const behavior = input.behaviors[index];
		const effectiveSkills = behavior?.skills;
		const taskCwd = resolveParallelTaskCwd(task, input.paramsCwd, input.worktreeSetup, index);
		const readInstructions = behavior
			? buildTaskInstructions({ ...behavior, output: false, progress: false }, taskCwd, false)
			: { prefix: "", suffix: "" };
		const progressInstructions =
			behavior && input.progressDir
				? buildTaskInstructions({ ...behavior, output: false, reads: false }, input.progressDir, false)
				: { prefix: "", suffix: "" };
		const outputPath = resolveSingleOutputPath(behavior?.output, input.ctx.cwd, taskCwd);
		const taskText = injectSingleOutputInstruction(
			`${readInstructions.prefix}${input.taskTexts[index]!}${progressInstructions.suffix}`,
			outputPath,
		);
		const childIntercomTarget = input.childIntercomTarget?.(task.agent, index);
		const supervisorAuthorization = await requestSupervisorAuthorization(
			input.intercomEvents,
			childIntercomTarget,
			input.ctx.getChildSessionOptions?.({
				tools: (input.agentConfigs?.[index] ?? input.agents.find((agent) => agent.name === task.agent))?.tools,
			}),
			input.signal,
		);
		const childIntercomGroup = resolveChildIntercomGroup(
			task.group ?? input.setIntercomGroup,
			inheritedIntercomGroup(input.ctx),
			input.sharedAutoIntercomGroup,
			input.ctx.intercomPolicy,
		);
		// Acquire the Intercom starting hold up-front for children within immediate active capacity (and ownerless
		// runs), and defer holds for excess children beyond active capacity until dispatch so 200-1000 task bursts
		// neither flood the broker at launch nor stall `subagents:*` broadcasts while queued.
		let startHold: StartingChildHold = { renew: () => Promise.resolve(), settle() {} };
		let holdAcquired = false;
		let holdPromise: Promise<void> | undefined;
		let settledBeforeHold = false;
		let settledChild: { readonly status: string; readonly error?: string } | undefined;
		const acquireStartHold = () => {
			if (holdAcquired || settledBeforeHold) return Promise.resolve();
			holdAcquired = true;
			const pending = holdStartingChild({
				events: input.intercomEvents,
				intercomTarget: childIntercomTarget,
				authorization: supervisorAuthorization,
				group: childIntercomGroup,
				holdMs: subagentStartHoldMs(input.sessionStartTimeoutMs),
			}).then((held) => {
				startHold = held;
				startHolds.set(index, held);
				if (settledBeforeHold) held.settle(settledChild);
			});
			holdPromise = pending;
			return pending;
		};
		const immediateHoldLimit = sharedSubagentSlotPool().activeLimit;
		if (!host || input.tasks.length <= immediateHoldLimit) {
			await acquireStartHold();
		}
		const interruptController = new AbortController();
		if (input.foregroundControl) {
			input.foregroundControl.currentAgent = task.agent;
			input.foregroundControl.currentIndex = index;
			input.foregroundControl.currentActivityState = undefined;
			input.foregroundControl.updatedAt = Date.now();
			input.foregroundControl.interrupt = () => {
				if (interruptController.signal.aborted) return false;
				interruptController.abort();
				input.foregroundControl!.currentActivityState = undefined;
				input.foregroundControl!.updatedAt = Date.now();
				return true;
			};
		}
		const agentConfig = input.agentConfigs?.[index] ?? input.agents.find((agent) => agent.name === task.agent);
		const taskAgents = input.agentConfigs && agentConfig ? [agentConfig] : input.agents;
		// Only the first progress-enabled child recovers the shared file on cancellation, so siblings do not repeat it.
		const sharedProgress =
			input.progressDir && index === input.behaviors.findIndex((candidate) => candidate.progress)
				? join(input.progressDir, "progress.md")
				: undefined;
		const worktreeSource = (input.worktreeSetup ?? task[NAMED_WORKTREE])?.source;
		const runOptions: RunSyncOptions = {
			runningCapacity: input.runningCapacity,
			sessionStartTimeoutMs: input.sessionStartTimeoutMs,
			onStartRetry: () => startHold.renew(),
			getChildSessionOptions: input.ctx.getChildSessionOptionsResolver?.() ?? input.ctx.getChildSessionOptions,
			resourceLoaderInheritanceSnapshot: input.resourceLoaderInheritanceSnapshot,
			cwd: taskCwd,
			cwdVerdict: cwdVerdicts[index],
			...(worktreeSource === undefined ? {} : { worktreeSource }),
			signal: input.signal,
			interruptSignal: interruptController.signal,
			...(sharedProgress ? { progressPath: sharedProgress, progressArtifactPath: sharedProgress } : {}),
			allowIntercomDetach: agentConfig?.systemPrompt?.includes(INTERCOM_BRIDGE_MARKER) === true,
			intercomEvents: input.intercomEvents,
			runId: input.runId,
			index,
			sessionDir: input.sessionDirForIndex(index),
			...(input.sessionStore ? { sessionStore: input.sessionStore } : {}),
			// For task-hosted children, defer fork SessionManager creation until the child leaves the queue and starts.
			sessionManager: host ? undefined : await input.sessionManagerForIndex(index),
			share: input.shareEnabled,
			artifactsDir: input.artifactConfig.enabled ? input.artifactsDir : undefined,
			artifactConfig: input.artifactConfig,
			maxOutput: input.maxOutput,
			outputPath,
			outputMode: behavior?.outputMode,
			parentDepth: input.parentDepth,
			controlConfig: input.controlConfig,
			onControlEvent: input.onControlEvent,
			intercomSessionName: childIntercomTarget,
			supervisorAuthorization,
			orchestratorIntercomTarget: input.orchestratorIntercomTarget,
			intercomGroup: childIntercomGroup,
			onDetachedExit: (result) => input.onDetachedExit?.(index, result),
			intercomDetachSignal: intercomDetachController.signal,
			onIntercomDetachCommit: () => intercomDetachController.abort(),
			// Parallel requests use Intercom's correlated waiter in the original child.
			// The single-child terminal handoff would cancel unrelated siblings here.
			modelOverride: input.modelOverrides[index],
			...(input.autoModels?.[index] ? { runsNamedModel: false as const } : {}),
			availableModels: input.availableModels,
			knownModelProviders: input.knownModelProviders,
			...(input.allowedModels === undefined ? {} : { allowedModels: input.allowedModels }),
			resolveCandidateModel: input.resolveCandidateModel,
			preferredModelProvider: input.ctx.model?.provider,
			currentModel: currentModelFullId(input.ctx.model),
			currentThinkingLevel: input.ctx.thinkingLevel,
			skills: effectiveSkills === false ? [] : effectiveSkills,
			onUpdate: input.onUpdate
				? (progressUpdate) => {
						const stepResults = progressUpdate.details?.results || [];
						const stepProgress = progressUpdate.details?.progress || [];
						if (input.foregroundControl && stepProgress.length > 0) {
							const current = stepProgress[0];
							input.foregroundControl.currentAgent = task.agent;
							input.foregroundControl.currentIndex = index;
							input.foregroundControl.currentActivityState = current?.activityState;
							input.foregroundControl.lastActivityAt = current?.lastActivityAt;
							input.foregroundControl.currentTool = current?.currentTool;
							input.foregroundControl.currentToolStartedAt = current?.currentToolStartedAt;
							input.foregroundControl.currentPath = current?.currentPath;
							input.foregroundControl.turnCount = current?.turnCount;
							input.foregroundControl.tokens = current?.tokens;
							input.foregroundControl.toolCount = current?.toolCount;
							input.foregroundControl.updatedAt = Date.now();
						}
						if (stepResults.length > 0) input.liveResults[index] = stepResults[0];
						if (stepProgress.length > 0) input.liveProgress[index] = stepProgress[0];
						const indexedResults = input.liveResults.flatMap((result, resultIndex) =>
							result === undefined ? [] : [{ result, index: resultIndex }],
						);
						const mergedResults = indexedResults.map(({ result }) => result);
						const mergedProgress = input.liveProgress.filter(
							(progress): progress is AgentProgress => progress !== undefined,
						);
						const controlEvents = progressUpdate.details?.controlEvents?.map((event) => ({ ...event, index }));
						const artifactDir = progressUpdate.details?.artifacts?.dir;
						const artifactFiles = mergedResults.flatMap((result) =>
							result.artifactPaths ? [result.artifactPaths] : [],
						);
						const aggregateUpdate: SubagentToolResult = {
							content: progressUpdate.content,
							details: {
								mode: "parallel",
								runId: input.runId,
								results: mergedResults,
								resultIndices: indexedResults.map(({ index }) => index),
								progress: mergedProgress,
								...(controlEvents?.length ? { controlEvents } : {}),
								totalSteps: input.tasks.length,
								...(artifactDir && artifactFiles.length
									? { artifacts: { dir: artifactDir, files: artifactFiles } }
									: {}),
							},
						};
						input.onUpdate?.(aggregateUpdate);
					}
				: undefined,
		};
		input.onExecution?.(index, input.ctx.cwd, runOptions);
		if (host) {
			// A task-hosted child runs in the background: no launching call waits on it to release.
			runOptions.intercomDetachSignal = undefined;
			runOptions.onIntercomDetachCommit = undefined;
			let terminalChild: SingleResult | undefined;
			if (isScriptSubagentCall(input.ctx)) input.signal.throwIfAborted();
			const response = await runAgentTask({
				host,
				cwd: input.ctx.cwd,
				agents: taskAgents,
				agent: task.agent,
				task: taskText,
				intentTask: task.task,
				options: runOptions,
				runtime: input.runtime,
				...(input.forked === undefined ? {} : { forked: input.forked }),
				openSessionManager: () => input.sessionManagerForIndex(index),
				onDispatched: (wasQueued) => {
					if (!holdAcquired) void acquireStartHold();
					else if (wasQueued) void startHold.renew();
				},
				...((task.heartbeatMs ?? input.heartbeatMs) === undefined
					? {}
					: { heartbeatMs: task.heartbeatMs ?? input.heartbeatMs }),
				// Dispatch also settles when native cancellation skips a queued runner.
				schedule: childSchedule,
				onTerminal: (child) => {
					terminalChild = child;
					settledBeforeHold = true;
					settledChild = child;
					startHold.settle(child);
				},
				recordChild: input.recordChild,
			});
			if (response.kind === "unstarted") {
				settledBeforeHold = true;
				startHold.settle();
			} else if (holdPromise !== undefined) {
				await holdPromise;
			}
			if (terminalChild) return { ...terminalChild, taskResponse: response };
			return {
				agent: task.agent,
				task: task.task,
				status: "continued",
				messages: [],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
				taskResponse: response,
			};
		}
		// #3981: a queued child starts after its launch; by then model fallback can have retired the launching session, whose
		// context throws on every read. The working directory is fixed at launch.
		const launchCwd = input.ctx.cwd;
		// No task host owns this launch: it is recorded in this session like one, so run control reaches it. Each
		// execution holds the run's worktrees until it exits, detached or not.
		const launched = runOwnerlessChild({
			agent: task.agent,
			...(agentConfig ? { agentSource: agentConfig.source } : {}),
			task: taskText,
			cwd: taskCwd,
			options: runOptions,
			recordChild: input.recordChild ?? { record() {} },
			schedule: childSchedule,
			runSync: (childTask, options) => input.runtime.runSync(launchCwd, taskAgents, task.agent, childTask, options),
		}).result;
		return launched.finally(() => {
			startHold.settle();
			if (input.foregroundControl?.currentIndex === index) {
				input.foregroundControl.interrupt = undefined;
				input.foregroundControl.updatedAt = Date.now();
			}
		});
	};
	input.runWorktrees?.beginLaunches();
	const admissionConcurrency = host
		? Math.min(input.tasks.length, PARALLEL_ADMISSION_CONCURRENCY)
		: input.tasks.length;
	return mapConcurrent(input.tasks, Math.max(1, admissionConcurrency), async (task, index) => {
		const ticket = tickets[index];
		let result: SingleResult;
		try {
			result = await runChild(task, index, ticket);
		} catch (error) {
			// A launch that fails before its child starts ends its hold.
			startHolds.get(index)?.settle();
			// Cancelling the parent cancels the call; any other failure ends only this child.
			if (input.signal.aborted) {
				void input.runWorktrees?.abandonLaunch(index);
				throw error;
			}
			result = unstartedChildResult(task, error);
		} finally {
			ticket?.release();
		}
		const abandoned = input.runWorktrees?.abandonLaunch(index);
		if (abandoned) result.worktreeNote = await boundedWorktreeReply(input.runId, abandoned);
		return result;
	}).finally(() => {
		for (const ticket of tickets) ticket?.release();
	});
}
