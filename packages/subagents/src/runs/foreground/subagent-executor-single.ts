import { rm } from "node:fs/promises";
import * as path from "node:path";
import type { AgentConfig } from "../../agents/agents.js";
import { normalizeSkillInput } from "../../agents/skills.js";
import { INTERCOM_BRIDGE_MARKER, resolveSubagentIntercomTarget } from "../../intercom/intercom-bridge.js";
import { requestSupervisorAuthorization } from "../../intercom/supervisor-authorization.js";
import { checkLaunchCwd } from "../../shared/launch-cwd.js";
import { collectKnownModelProviders, type ModelInfo, toModelInfo } from "../../shared/model-info.js";
import { createCandidateModelResolver } from "../../shared/model-resolution.js";
import {
	injectSingleProgressInstruction,
	resolveSingleProgress,
	writeInitialProgressFile,
} from "../../shared/settings.js";
import type {
	AgentProgress,
	ArtifactPaths,
	ParentAskHandoffRequest,
	RunSyncOptions,
	SingleResult,
	SubagentToolResult,
} from "../../shared/types.js";
import { compactForegroundDetails, getSingleResultOutput } from "../../shared/utils.js";
import { resolveSubagentAutoModel } from "../shared/auto-model.js";
import { isParentCancellation } from "../shared/cancellation-recovery.js";
import { inheritedIntercomGroup, resolveChildIntercomGroup } from "../shared/intercom-group.js";
import { currentModelFullId, resultRanOnLine } from "../shared/model-fallback.js";
import { resolveScopedModelCandidate, resolveSessionModelScope } from "../shared/model-scope.js";
import { recordRun } from "../shared/run-history.js";
import {
	finalizeSingleOutput,
	injectSingleOutputInstruction,
	normalizeSingleOutputOverride,
	resolveSingleOutputPath,
	validateFileOnlyOutputMode,
} from "../shared/single-output.js";
import { subagentStartHoldMs } from "../shared/start-progress.js";
import { sharedSubagentSlotPool } from "../shared/subagent-slots.js";
import { runOwnerlessChild } from "./ownerless-children.js";
import { formatParentAskHandoffOutput } from "./parent-ask-output.js";
import { holdStartingChild, type StartingChildHold } from "./subagent-child-hold.js";
import { createSubagentChildRecordSink, subagentChildOwner } from "./subagent-child-records.js";
import {
	createForegroundControlNotifier,
	maybeBuildForegroundIntercomReceipt,
	notifyDetachedForegroundChildExit,
} from "./subagent-executor-status.js";
import {
	type ExecutionContextData,
	type ForegroundControl,
	isScriptSubagentCall,
	NAMED_WORKTREE,
	type ResolvedExecutorDeps,
	type SubagentParamsLike,
} from "./subagent-executor-types.js";
import { runAgentTask, taskToolResultWithOutput } from "./task-execution.js";

function formatFailedSingleRunOutput(result: SingleResult, displayOutput: string): string {
	const error = result.error || "Failed";
	const output = displayOutput.trim();
	const lines = [error];
	if (output && output !== error.trim()) {
		lines.push("", "Output:", output);
	}
	if (result.artifactPaths?.outputPath) {
		lines.push("", `Output artifact: ${result.artifactPaths.outputPath}`);
	}
	return lines.join("\n");
}

async function cleanupTransientProgress(progressDir: string | undefined, artifactsEnabled: boolean): Promise<void> {
	if (!progressDir || artifactsEnabled) return;
	try {
		await rm(progressDir, { recursive: true, force: true });
	} catch {
		// Scratch cleanup must never replace the child run's result or original error.
	}
}

export function createForwardSingleUpdate(
	onUpdate: ((r: SubagentToolResult) => void) | undefined,
	foregroundControl: ForegroundControl | undefined,
	agent: string,
	index: number,
): ((r: SubagentToolResult) => void) | undefined {
	if (!onUpdate) return undefined;
	return (update: SubagentToolResult) => {
		if (foregroundControl) {
			const firstProgress = update.details?.progress?.[0];
			foregroundControl.currentAgent = agent;
			foregroundControl.currentIndex = firstProgress?.index ?? index;
			foregroundControl.currentActivityState = firstProgress?.activityState;
			foregroundControl.lastActivityAt = firstProgress?.lastActivityAt;
			foregroundControl.currentTool = firstProgress?.currentTool;
			foregroundControl.currentToolStartedAt = firstProgress?.currentToolStartedAt;
			foregroundControl.currentPath = firstProgress?.currentPath;
			foregroundControl.turnCount = firstProgress?.turnCount;
			foregroundControl.tokens = firstProgress?.tokens;
			foregroundControl.toolCount = firstProgress?.toolCount;
			foregroundControl.updatedAt = Date.now();
		}
		onUpdate(update);
	};
}

/** The error a single run fails with for its output settings: a file-only output without a file. */
export function singleOutputSetupError(
	params: SubagentParamsLike,
	agentConfig: AgentConfig,
	ctxCwd: string,
	effectiveCwd: string,
): SubagentToolResult | undefined {
	const rawOutput = params.output !== undefined ? params.output : agentConfig.output;
	const outputPath = resolveSingleOutputPath(
		normalizeSingleOutputOverride(rawOutput, agentConfig.output),
		ctxCwd,
		effectiveCwd,
	);
	const validationError = validateFileOnlyOutputMode(
		params.outputMode ?? "inline",
		outputPath,
		`Single run (${params.agent})`,
	);
	return validationError === undefined
		? undefined
		: { content: [{ type: "text", text: validationError }], isError: true, details: { mode: "single", results: [] } };
}

export async function runSinglePath(
	data: ExecutionContextData,
	deps: ResolvedExecutorDeps,
): Promise<SubagentToolResult> {
	const {
		params,
		effectiveCwd,
		agents,
		ctx,
		signal,
		runId,
		sessionDirForIndex,
		sessionManagerForIndex,
		artifactConfig,
		artifactsDir,
		onUpdate,
		controlConfig,
	} = data;
	const onControlEvent = createForegroundControlNotifier(data, deps);
	const childIntercomTarget = data.intercomBridge.active
		? resolveSubagentIntercomTarget(runId, params.agent!, 0)
		: undefined;
	const allProgress: AgentProgress[] = [];
	const allArtifactPaths: ArtifactPaths[] = [];
	const agentConfig = agents.find((a) => a.name === params.agent);
	if (!agentConfig) {
		return {
			content: [{ type: "text", text: `Unknown agent: ${params.agent}` }],
			isError: true,
			details: { mode: "single", results: [] },
		};
	}

	const currentProvider = ctx.model?.provider;
	const availableModels: ModelInfo[] = ctx.modelRegistry.getAvailable().map(toModelInfo);
	const knownModelProviders = collectKnownModelProviders(ctx.modelRegistry);
	const settings = deps.pi.getSettings?.();
	const modelScope = resolveSessionModelScope(ctx, settings);
	const handoffTaskContext = params.task ?? "";
	let task = handoffTaskContext;
	const effectiveModel = params.model ?? agentConfig.model;
	const runsAutoModel = effectiveModel === "auto";
	const modelOverride = runsAutoModel
		? resolveSubagentAutoModel(ctx, settings, agentConfig, modelScope)
		: resolveScopedModelCandidate(effectiveModel, availableModels, modelScope, currentProvider);
	const skillOverride: string[] | false | undefined = normalizeSkillInput(params.skill);
	const rawOutput = params.output !== undefined ? params.output : agentConfig.output;
	const effectiveOutput = normalizeSingleOutputOverride(rawOutput, agentConfig.output);
	const effectiveOutputMode = params.outputMode ?? "inline";
	const progress = resolveSingleProgress(agentConfig, params.progress, task);

	const cleanTask = task;
	const outputPath = resolveSingleOutputPath(effectiveOutput, ctx.cwd, effectiveCwd);
	const outputError = singleOutputSetupError(params, agentConfig, ctx.cwd, effectiveCwd);
	if (outputError) return outputError;
	// Single-agent progress is isolated by run so the injected contract cannot
	// overwrite a project's own progress.md or collide with another child.
	const progressDir = progress ? path.join(artifactsDir, "progress", runId) : undefined;
	if (progressDir) {
		await writeInitialProgressFile(progressDir);
		task = injectSingleProgressInstruction(task, progressDir);
	}
	task = injectSingleOutputInstruction(task, outputPath);

	let effectiveSkills: string[] | undefined;
	if (skillOverride === false) {
		effectiveSkills = [];
	} else {
		effectiveSkills = skillOverride;
	}
	const interruptController = new AbortController();
	let parentAsk: ParentAskHandoffRequest | undefined;
	const foregroundControl = deps.state.foregroundControls.get(runId);
	if (foregroundControl) {
		foregroundControl.currentAgent = params.agent;
		foregroundControl.currentIndex = 0;
		foregroundControl.currentActivityState = undefined;
		foregroundControl.updatedAt = Date.now();
		foregroundControl.interrupt = () => {
			if (interruptController.signal.aborted) return false;
			interruptController.abort();
			foregroundControl.currentActivityState = undefined;
			foregroundControl.updatedAt = Date.now();
			return true;
		};
	}

	const forwardSingleUpdate = createForwardSingleUpdate(onUpdate, foregroundControl, params.agent!, 0);

	let r: SingleResult;
	// Ended by the child's terminal result, or here when the launch fails before it starts.
	let startHold: StartingChildHold | undefined;
	try {
		const supervisorAuthorization = await requestSupervisorAuthorization(
			deps.pi.events,
			childIntercomTarget,
			ctx.getChildSessionOptions?.({ tools: agentConfig.tools }),
			signal,
		);
		const cwdVerdict = await checkLaunchCwd(effectiveCwd);
		const childIntercomGroup = resolveChildIntercomGroup(
			params.group,
			inheritedIntercomGroup(ctx),
			undefined,
			ctx.intercomPolicy,
		);
		// Sends to the child wait for it to register, before its first turn, instead of finding no session.
		startHold = await holdStartingChild({
			events: deps.pi.events,
			intercomTarget: childIntercomTarget,
			authorization: supervisorAuthorization,
			group: childIntercomGroup,
			holdMs: subagentStartHoldMs(deps.config.sessionStartTimeoutMs),
		});
		const runOptions: RunSyncOptions = {
			runningCapacity: deps.config.parallel?.runningCapacity,
			sessionStartTimeoutMs: deps.config.sessionStartTimeoutMs,
			onStartRetry: () => startHold?.renew(),
			getChildSessionOptions: ctx.getChildSessionOptionsResolver?.() ?? ctx.getChildSessionOptions,
			resourceLoaderInheritanceSnapshot: deps.pi.getResourceLoaderInheritanceSnapshot?.(),
			cwd: effectiveCwd,
			cwdVerdict,
			...(params[NAMED_WORKTREE] ? { worktreeSource: params[NAMED_WORKTREE].source } : {}),
			signal,
			interruptSignal: interruptController.signal,
			...(progressDir ? { progressPath: path.join(progressDir, "progress.md") } : {}),
			allowIntercomDetach: agentConfig.systemPrompt?.includes(INTERCOM_BRIDGE_MARKER) === true,
			intercomEvents: deps.pi.events,
			runId,
			sessionDir: sessionDirForIndex(0),
			...(data.sessionStore ? { sessionStore: data.sessionStore } : {}),
			sessionManager: ctx.getAgentTaskHost ? undefined : await sessionManagerForIndex(0),
			artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
			artifactConfig,
			maxOutput: params.maxOutput,
			outputPath,
			outputMode: effectiveOutputMode,
			parentDepth: data.parentDepth,
			maxDepth: data.maxDepth,
			onUpdate: forwardSingleUpdate,
			controlConfig,
			onControlEvent,
			intercomSessionName: childIntercomTarget,
			supervisorAuthorization,
			orchestratorIntercomTarget: data.intercomBridge.active ? data.intercomBridge.orchestratorTarget : undefined,
			intercomGroup: childIntercomGroup,
			onParentAskHandoff: (request) => {
				if (parentAsk) return;
				request.taskContext = handoffTaskContext;
				parentAsk = request;
				interruptController.abort();
			},
			onDetachedExit: (result) => {
				void cleanupTransientProgress(progressDir, artifactConfig.enabled);
				if (result) {
					notifyDetachedForegroundChildExit({ pi: deps.pi, runId, mode: "single", index: 0, result });
				}
			},
			index: 0,
			modelOverride,
			...(runsAutoModel ? { runsNamedModel: false as const } : {}),
			availableModels,
			knownModelProviders,
			...(modelScope === undefined ? {} : { allowedModels: modelScope.allowedFullIds }),
			resolveCandidateModel: createCandidateModelResolver(ctx.modelRegistry, currentProvider),
			preferredModelProvider: currentProvider,
			currentModel: currentModelFullId(ctx.model),
			currentThinkingLevel: ctx.thinkingLevel,
			skills: effectiveSkills,
		};
		if (ctx.getAgentTaskHost) {
			// A task-hosted child runs in the background: the launch returns once it is admitted, and the child reports
			// by its completion notice. Single calls share the process-wide start batches with parallel launches.
			let progressCleanup: Promise<void> | undefined;
			if (isScriptSubagentCall(ctx)) signal.throwIfAborted();
			const machineSchedule = sharedSubagentSlotPool().forSession(subagentChildOwner(ctx).sessionId);
			const ticket = machineSchedule.reserve?.();
			let response: Awaited<ReturnType<typeof runAgentTask>>;
			try {
				response = await runAgentTask({
					host: ctx.getAgentTaskHost(),
					cwd: ctx.cwd,
					agents,
					agent: params.agent!,
					task,
					intentTask: handoffTaskContext,
					options: runOptions,
					...(params.heartbeatMs === undefined ? {} : { heartbeatMs: params.heartbeatMs }),
					...(params.context === "fork" ? { forked: true } : {}),
					openSessionManager: () => sessionManagerForIndex(0),
					onDispatched: (wasQueued) => {
						if (wasQueued) void startHold?.renew();
					},
					schedule: ticket ?? machineSchedule,
					awaitTicketAdmission: false,
					runtime: deps.runtime,
					recordChild: createSubagentChildRecordSink(deps.pi, ctx),
					onTerminal: (child) => {
						startHold?.settle(child);
						progressCleanup = cleanupTransientProgress(progressDir, artifactConfig.enabled);
					},
				});
			} finally {
				ticket?.release();
			}
			if (response.kind === "unstarted") startHold?.settle();
			await progressCleanup;
			return await taskToolResultWithOutput(response, ctx.getAgentTaskHost());
		} else {
			// #3981: model fallback can retire the launching session while the child runs, and its context then throws on
			// every read. The working directory is fixed at launch.
			const launchCwd = ctx.cwd;
			// No task host owns this launch: it is recorded in this session like one, so run control reaches it. It starts
			// in the same process-wide start batches as every other launch.
			r = await runOwnerlessChild({
				agent: params.agent!,
				agentSource: agentConfig.source,
				task,
				cwd: effectiveCwd,
				options: runOptions,
				schedule: sharedSubagentSlotPool().forSession(
					ctx.sessionManager ? subagentChildOwner(ctx).sessionId : runId,
				),
				recordChild: createSubagentChildRecordSink(deps.pi, ctx),
				runSync: (childTask, options) => deps.runtime.runSync(launchCwd, agents, params.agent!, childTask, options),
			}).result.finally(() => startHold?.settle());
		}
	} catch (error) {
		startHold?.settle();
		await cleanupTransientProgress(progressDir, artifactConfig.enabled);
		throw error;
	}
	// Detached children still own this storage until their process closes.
	if (!r.detached) await cleanupTransientProgress(progressDir, artifactConfig.enabled);
	if (foregroundControl?.currentIndex === 0) {
		foregroundControl.interrupt = undefined;
		foregroundControl.currentActivityState = r.progress?.activityState;
		foregroundControl.lastActivityAt = r.progress?.lastActivityAt;
		foregroundControl.currentTool = r.progress?.currentTool;
		foregroundControl.currentToolStartedAt = r.progress?.currentToolStartedAt;
		foregroundControl.currentPath = r.progress?.currentPath;
		foregroundControl.turnCount = r.progress?.turnCount;
		foregroundControl.tokens = r.progress?.tokens;
		foregroundControl.toolCount = r.progress?.toolCount;
		foregroundControl.updatedAt = Date.now();
	}
	recordRun(params.agent!, cleanTask, r.status, r.progressSummary?.durationMs ?? 0);

	if (r.progress) allProgress.push(r.progress);
	if (r.artifactPaths) allArtifactPaths.push(r.artifactPaths);

	const fullOutput = getSingleResultOutput(r);
	const finalizedOutput = finalizeSingleOutput({
		fullOutput,
		truncatedOutput: r.truncation?.text,
		outputPath,
		outputMode: r.outputMode,
		status: r.status,
		savedPath: r.savedOutputPath,
		outputReference: r.outputReference,
		saveError: r.outputSaveError,
	});
	const details = compactForegroundDetails({
		mode: "single",
		runId,
		results: [r],
		parentAskYielded: parentAsk !== undefined && r.interrupted,
		progress: params.includeProgress ? allProgress : undefined,
		artifacts: allArtifactPaths.length ? { dir: artifactsDir, files: allArtifactPaths } : undefined,
		truncation: r.truncation,
	});

	if (!r.detached && !(r.interrupted && !isParentCancellation(r.cause))) {
		const intercomReceipt = await maybeBuildForegroundIntercomReceipt({
			pi: deps.pi,
			intercomBridge: data.intercomBridge,
			runId,
			mode: "single",
			details,
		});
		if (intercomReceipt) {
			return {
				content: [{ type: "text", text: intercomReceipt.text }],
				details: intercomReceipt.details,
				...(r.status === "error" ? { isError: true } : {}),
			};
		}
	}

	if (r.detached) {
		return {
			content: [
				{
					type: "text",
					text: `Detached for intercom coordination: ${params.agent}. Reply to the supervisor request first. After the child exits, launch a fresh follow-up if needed.`,
				},
			],
			details,
		};
	}

	if (parentAsk && r.interrupted) {
		return {
			content: [
				{
					type: "text",
					text: formatParentAskHandoffOutput({
						askingChildIndex: 0,
						releasedChildIndices: [0],
						unlaunchedChildIndices: [],
						request: parentAsk,
					}),
				},
			],
			details,
		};
	}

	if (r.interrupted && isParentCancellation(r.cause)) {
		return {
			content: [{ type: "text", text: finalizedOutput.displayOutput || r.envelope || "Run cancelled by parent." }],
			details,
		};
	}

	if (r.status === "killed") {
		return {
			content: [
				{
					type: "text",
					text: `Killed (${params.agent}). This child cannot be resumed. Launch a fresh subagent for any follow-up.`,
				},
			],
			details,
		};
	}

	if (r.interrupted) {
		return {
			content: [
				{
					type: "text",
					text: `Run ended before completion (${params.agent}). Launch a fresh subagent for any follow-up.`,
				},
			],
			details,
		};
	}

	// A child that ran on another model than its launch asked for says so (#4188).
	const ranOn = resultRanOnLine(r);
	const withRanOn = (text: string) => (ranOn ? `${ranOn}\n${text}` : text);
	if (r.status === "error")
		return {
			content: [{ type: "text", text: withRanOn(formatFailedSingleRunOutput(r, finalizedOutput.displayOutput)) }],
			details,
			isError: true,
		};
	return {
		content: [{ type: "text", text: withRanOn(finalizedOutput.displayOutput || "(no output)") }],
		details,
	};
}
