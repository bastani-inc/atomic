import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { appendFile, mkdir, open, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	type AgentSession,
	type AgentSessionEvent,
	type AgentSessionEventListener,
	AgentTokenMeter,
	applyAssistantMessageDelta,
	beginStreamingAssistantMessage,
	buildSkillCatalogAsync,
	type Cleanup,
	type CreateAgentSessionOptions,
	type CustomMessageEntry,
	createAgentSession,
	DefaultResourceLoader,
	type DetachedToolCall,
	type DetachedToolResult,
	emptySkillCatalog,
	findSessionStartError,
	getAgentDir,
	getBuiltinPackagePaths,
	getSkillCatalog,
	isPathInside,
	isSessionStartTimeoutError,
	type QueuedTaskMessages,
	type SessionEntry,
	type SessionHeader,
	SessionManager,
	type SessionStartError,
	type SessionStats,
	type SessionStore,
	SettingsManager,
	type Skill,
	type SkillCatalog,
	type SubagentIntercomIdentity,
	sliceHead,
	spanElapsedMs,
	type TaskElapsedSpan,
	watchHeldPromptAttention,
	withTaskTranscriptArchive,
} from "@bastani/atomic";
import { readSessionHistory, readSessionHistoryChunks, type SessionHistoryItem } from "@bastani/atomic/storage";
import {
	type Api,
	type AssistantMessage,
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type Model,
} from "@bastani/atomic-ai/compat";
import {
	type ChildIdentity,
	type NativeAdmissionResult,
	type AgentStatus as NativeAgentStatus,
	type NativeExecutionGuardResult,
	type TerminationCause as NativeTerminationCause,
	SubagentControl,
} from "@bastani/atomic-natives";
import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import type {
	ChildCommandTaskOwner,
	ChildTaskCompletionRoute,
} from "../../../../coding-agent/src/core/tasks/child-command-owner.js";
import type { AgentConfig } from "../../agents/agent-types.js";
import {
	buildSkillInjection,
	isSubagentOrchestrationSkillSelector,
	resolveSkillsFromCatalog,
} from "../../agents/skills.js";
import { childAllowsIntercom } from "../../intercom/supervisor-authorization.js";
import { ensureArtifactsDir, writeArtifact, writeMetadata } from "../../shared/artifacts.js";
import { childSessionLocator } from "../../shared/child-session-store.js";
import { DEFAULT_MAX_JSONL_BYTES } from "../../shared/jsonl-writer.js";
import { type CwdVerdict, checkLaunchCwd } from "../../shared/launch-cwd.js";
import {
	resolveEffectiveThinking,
	splitKnownThinkingSuffix,
	splitUnknownThinkingSuffix,
	THINKING_LEVELS,
	type ThinkingLevel,
	taskRecordModel,
} from "../../shared/model-info.js";
import type { CandidateModelResolver } from "../../shared/model-resolution.js";
import { pathExists } from "../../shared/path-exists.js";
import {
	type AgentProgress,
	type ArtifactPaths,
	DEFAULT_MAX_OUTPUT,
	type MaxOutputConfig,
	type RunSyncOptions,
	type TaskExecutionHooks,
	type TestSessionQueue,
	truncateOutput,
} from "../../shared/types.js";
import { DEFAULT_SUBAGENT_MAX_DEPTH } from "../../shared/types-depth.js";
import { issuingCallEntries } from "../foreground/branch-read-back.js";
import {
	issuedCallArguments,
	lateToolResultNotice,
	lateToolResultNoticeKey,
	unreadResumeNoteKinds,
} from "../foreground/late-tool-result-notice.js";
import { releasedChildWaitingCalls } from "../foreground/released-child-replies.js";
import { resumeNoteMessage, type SubagentResumeNote, type SubagentResumeNoteKind } from "../foreground/resume-note.js";
import type { SubagentChildHeldNotice, SubagentChildWaitingCall } from "../foreground/subagent-child-records.js";
import { readPreviousIntercomId } from "../foreground/subagent-child-session.js";
import {
	lastNonEmptyAssistantText,
	PARENT_CANCEL_CAUSE,
	type RunControlStop,
	recoverCancelledChildOutput,
	runControlStopOf,
} from "../shared/cancellation-recovery.js";
import { finishElapsedSpan } from "../shared/elapsed.js";
import { isModelCandidateAllowed, modelOutsideScopeReason } from "../shared/model-scope.js";
import { type ChildModePolicy, resolveChildModePolicy } from "./child-policy.js";
import { childFolderSettings } from "./child-project-trust.js";
import { createInProcessChildPromptBehavior, forkedChildTools, forkedParentSessionId } from "./prompt-behavior.js";
import {
	SessionStartBudget,
	type SessionStartProgress,
	SUBAGENT_SESSION_START_TIMEOUT_MS,
} from "./session-start-budget.js";

export type ChildStatus = NativeAgentStatus | "killed";
export type ContinuationReason = "intercom-coordination";
export type TerminationCauseName = NativeTerminationCause;
export type TerminalStatus = "ok" | "error" | "skipped" | "interrupted" | "killed" | "continued";

export interface ParentContext {
	readonly path: string;
	readonly depth: number;
	readonly maxDepth?: number;
	readonly sessionId?: string;
	readonly intercomGroup?: string;
	readonly getChildSessionOptions?: RunSyncOptions["getChildSessionOptions"];
	readonly resourceLoaderInheritanceSnapshot?: import("@bastani/atomic").DefaultResourceLoaderInheritanceSnapshot;
}

/**
 * What a run's control keeps of the session that launched it: who it is, never the session itself. A control outlives
 * its launching session, so it must not hold the closures and snapshots of
 * {@link ParentContext} that reach that session's history, extensions and tools. Each admission brings its own parent.
 */
export type ParentIdentity = Pick<ParentContext, "path" | "depth" | "maxDepth" | "sessionId" | "intercomGroup">;

function parentIdentity(parent: ParentContext): ParentIdentity {
	return {
		path: parent.path,
		depth: parent.depth,
		...(parent.maxDepth === undefined ? {} : { maxDepth: parent.maxDepth }),
		...(parent.sessionId === undefined ? {} : { sessionId: parent.sessionId }),
		...(parent.intercomGroup === undefined ? {} : { intercomGroup: parent.intercomGroup }),
	};
}

export interface TestSessionOptions {
	readonly output?: string;
	readonly promptLogPath?: string;
	/** The task's prompt fails before its turn starts, as a refused prompt does. */
	readonly promptFailsBeforeTurn?: boolean;
	/** Hold a test prompt open until the caller releases the supplied promise. */
	readonly promptGate?: Promise<void>;
	/** Match AgentSession.abort() settling an active prompt without throwing. */
	readonly abortResolvesPrompt?: boolean;
	/** An abort that settles a prompt ends only that turn: the session takes another prompt, as after Esc. */
	readonly abortEndsTurnOnly?: boolean;
	/** Emit a fallback event for tests that exercise live model metadata. */
	readonly fallbackModel?: string;
	/** Emit the effective thinking level applied to the fallback candidate. */
	readonly fallbackThinkingLevel?: string;
	/** Test-only session model exposed through the AgentSession accessors. */
	readonly sessionModel?: string;
	/** Test-only effective thinking level exposed through the AgentSession accessors. */
	readonly sessionThinkingLevel?: string;
	/** Test-only session events emitted in order after the initial agent_start event. */
	readonly events?: readonly AgentSessionEvent[];
	/** Deterministic events before the held prompt gate, for continuity scenarios. */
	readonly beforeGateEvents?: readonly AgentSessionEvent[];
	/** Seed an earlier assistant message so abort recovery can find real text. */
	readonly seededAssistantText?: string;
	/** After abort, append a thinking-only aborted message with no text. */
	readonly thinkingOnlyOnAbort?: boolean;
	/** Emit the fallback event before the prompt gate so abort can preserve live fallback metadata. */
	readonly fallbackBeforeGate?: boolean;
	/** Test-only disposal barrier/failure injection. */
	readonly dispose?: () => void | Promise<void>;
	/** Receives the stub session, to queue steering and follow-up messages as an SDK caller does. */
	readonly onSession?: (session: TestSessionQueue) => void;
}

export interface ChildSpec {
	readonly taskName: string;
	readonly elapsedSpan?: TaskElapsedSpan;
	readonly onElapsedSpanChanged?: () => void;
	/** The child id (`<runId>:<index>`) run control knows the child by; `status` names the child by it. */
	readonly childId?: string;
	readonly task: string;
	readonly agent: AgentConfig;
	readonly cwd: string;
	readonly tools?: string[];
	readonly excludedTools?: string[];
	readonly mcpDirectTools?: string[];
	readonly skills?: string[];
	readonly customTools?: CreateAgentSessionOptions["customTools"];
	readonly model?: Model<Api>;
	readonly thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"];
	readonly parent?: ParentContext;
	/** Typed identity/capability resolved by the parent before admission. */
	readonly intercom?: SubagentIntercomIdentity;
	readonly sessionManager?: SessionManager;
	/**
	 * Without `sessionManager`, the child's own session is created in this store, its parent's, once it is admitted,
	 * rather than as a file in its session directory. Marked internal, it is left out of session lists, as a file of its
	 * run is.
	 */
	readonly sessionStore?: SessionStore;
	/** The working directory of the session that launched the child, which its history URL is read from. */
	readonly parentCwd?: string;
	readonly worktreeSource?: string;
	/** The child reopens its own interrupted session, so its unreconciled deliveries are recovered before the task. */
	readonly resumeSession?: boolean;
	/**
	 * Follow-ups queued with the task prompt, in order: a resumed child's held messages, then its continuation. They
	 * are delivered as written: never expanded as prompt templates or run as commands.
	 */
	readonly resumeFollowUps?: readonly string[];
	/**
	 * The task is a resume's message or a message the child had already received, not the child's original task, so it
	 * is delivered as written. An original task is prompted as a fresh launch prompts it.
	 */
	readonly resumeTaskLiteral?: boolean;
	/** Told the child's own session, and the model it started on, for a launch no task host records. */
	readonly onChildSession?: TaskExecutionHooks["bindChildSession"];
	readonly onChildLaunch?: TaskExecutionHooks["bindChildLaunch"];
	readonly testSession?: boolean | TestSessionOptions;
	readonly artifactJsonlPath?: string;
	/**
	 * Fallback model candidates (full ids, optional `:thinking` suffix) handed to
	 * the SDK session so child fallback uses the exact classification and
	 * candidate-advancement behavior of a top-level session.
	 */
	readonly fallbackModels?: readonly string[];
	readonly isFallbackModelAllowed?: CreateAgentSessionOptions["isFallbackModelAllowed"];
	/**
	 * When defined, restricts the child's start model and mid-run fallback models to these canonical `provider/id`
	 * entries (enforcing the parent session's `enabledModels` / `--models` scope).
	 */
	readonly allowedModels?: readonly string[];
	/**
	 * The model the launch named, in its call or its agent, as given (`provider/model[:effort]`). The child runs only it
	 * and its own `fallbackModels`, and a model failure that ends the child names it (#4188).
	 */
	readonly namedModel?: string;
	/** The model the launch asked for, reported beside the model the child runs on; see `launchRequestedModel`. */
	readonly requestedModel?: string;
	readonly onProgress?: (progress: AgentProgress) => void;
	/** Run-scoped progress.md path used to recover partial findings after parent abort. */
	readonly progressPath?: string;
	/** Persisted progress.md path to cite after parent cancellation. */
	readonly progressArtifactPath?: string;
	/** Persisted output artifact path to cite after parent cancellation. */
	readonly outputArtifactPath?: string;
	/** How long the child's session may take to start before the attempt fails; {@link SUBAGENT_SESSION_START_TIMEOUT_MS}. */
	readonly sessionStartTimeoutMs?: number;
	/** Hears where the child's start is, step by step, and `undefined` once its first turn starts or the start ends. */
	readonly onStartProgress?: (progress: SessionStartProgress | undefined) => void;
	/**
	 * Messages an earlier start of this child that ran out of its budget had received as context for its first turn:
	 * the retry is given them before its first turn, so none of them is lost with the stalled start.
	 */
	readonly startContext?: readonly StartContextMessage[];
	/**
	 * The thinking level the launch asked for explicitly (a `provider/model:effort` override). The child and every model
	 * in its fallback chain run at it where that model supports it, and at that model's default level where it does not,
	 * as each does for a word that names no level (`provider/model:extreme`).
	 */
	readonly requestedThinking?: string;
	/** Resolves a fallback entry (`provider/model[:thinking]`) to its model, to pick the level it runs at. */
	readonly resolveCandidateModel?: CandidateModelResolver;
	/**
	 * Release the child when it waits (#4326): a call of a `detachable` tool still running after `afterMs` goes on
	 * without the child's run, the run ends, and the attempt ends as released, handing back the calls so their results
	 * can wake the child later. Without it detachable calls run inline.
	 */
	readonly releaseWhenWaiting?: SubagentReleasePolicy;
	readonly onBeforeRelease?: () => Promise<void>;
	/**
	 * Results for the detached calls the reopened transcript ends on, recorded as those calls' results before any
	 * follow-up or prompt; the turn that issued them continues.
	 */
	readonly resumeToolResults?: readonly DetachedToolResult[];
	/**
	 * Results of calls the child was already told are still running, in arrival order. It reads them in one notice
	 * delivered with its next turn (the continued turn, its task's, or, when nothing else starts one, the notice's own),
	 * never as a message from the user.
	 */
	readonly resumeLateToolResults?: readonly DetachedToolResult[];
	/**
	 * By position in `resumeLateToolResults`, the entry that issued each late result's call, as a restore reading the
	 * child's history back found it. Without it, the history is read back to those calls before their notice is saved.
	 */
	readonly resumeLateToolResultCalls?: readonly (string | undefined)[];
	/**
	 * Notices of finished background tasks the child launched, held for it while it could not take them: each is
	 * delivered with its next turn as the notice a running child gets, never as a message from the user.
	 */
	readonly resumeNotices?: readonly SubagentChildHeldNotice[];
	/**
	 * Why the child runs again, when Atomic says so rather than a message: read in the first request of its turn with
	 * whatever else starts it, or starting the turn itself when nothing else does. A wake's note is left out once another
	 * turn started first, and a note of a kind the child has not answered yet is not repeated.
	 */
	readonly resumeNote?: SubagentResumeNote;
	/** The wake only hands back tool results: the continued turn is the whole run, and `task` is not prompted. */
	readonly skipTaskPrompt?: boolean;
	/**
	 * `task` is only a wake's fallback: prompted when no turn runs yet, never queued behind one, and never handed back as
	 * a message the child holds when it stops before it was sent.
	 */
	readonly resumeTaskFallback?: boolean;
	/**
	 * The user had paused the child (Esc in its chat) when Atomic restarted: its reopened session comes back paused, as
	 * it was, with nothing prompted and no turn started, and waits for the user to continue it.
	 */
	readonly resumePaused?: boolean;
	readonly redispatchDetachedCalls?: boolean;
}

/** When a child is released: see {@link ChildSpec.releaseWhenWaiting}. */
export interface SubagentReleasePolicy {
	readonly afterMs: number;
}

/** A detached call a released child waits on. */
export type SubagentWaitingCall = SubagentChildWaitingCall;

/** What a released attempt hands back: the calls the child waits on, still running, and how to name them. */
export interface SubagentReleased {
	readonly waitingOn: readonly SubagentWaitingCall[];
	readonly calls: readonly DetachedToolCall[];
	/** The Intercom session id the child was registered under, when its session recorded one. */
	readonly intercomId?: string;
	/**
	 * Route the completions of shell tasks the child launched and that still run to `route` instead of the session that
	 * launched it. Returns false when none runs. Present when the child ran in its parent's task owner.
	 */
	readonly routeShellCompletions?: (route: ChildTaskCompletionRoute) => boolean;
}

function shellCompletionRouter(
	owner: ChildCommandTaskOwner,
	childSessionId: string,
): (route: ChildTaskCompletionRoute) => boolean {
	return (route) => owner.routeReleased(childSessionId, route);
}

/** The envelope a released child's attempt reports: what it waits on, and what wakes it. */
export function releasedEnvelope(waitingOn: readonly SubagentWaitingCall[]): string {
	const calls = waitingOn.map((call) => `${call.toolName} (${call.toolCallId})`).join(", ");
	return `Released while waiting on ${calls}. It holds nothing while it waits; a tool result, an Intercom message or ask, or resume wakes it from its saved session.`;
}

export { SUBAGENT_SESSION_START_TIMEOUT_MS } from "./session-start-budget.js";

/** An Intercom message a start wrote into its session as context for its first turn. */
export interface StartContextMessage {
	readonly customType: string;
	readonly content: CustomMessageEntry["content"];
	readonly display: boolean;
	readonly details?: unknown;
}

/**
 * The Intercom messages a start that never ran a turn wrote into its session: received before its first turn, or
 * while its task was being dispatched. No model saw them, so a retry carries them.
 */
function startContextMessages(sessionManager: SessionManager | undefined): StartContextMessage[] {
	if (sessionManager === undefined) return [];
	const messages: StartContextMessage[] = [];
	for (const entry of sessionManager.getEntries()) {
		if (entry.type === "message" && entry.message.role === "assistant") break;
		if (entry.type !== "custom_message" || entry.customType !== "intercom_message") continue;
		messages.push({
			customType: entry.customType,
			content: entry.content,
			display: entry.display,
			...(entry.details === undefined ? {} : { details: entry.details }),
		});
	}
	return messages;
}

/** Atomic's thinking level when neither the model nor the settings configure one (the SDK's default). */
const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

/**
 * The level a model runs an explicitly requested effort at: that effort where the model supports it, otherwise the
 * model's default level (its configured thinking level, else the default one), as a launch with no effort would. A
 * word that names no level is an effort no model supports.
 */
function explicitEffortFor(model: Model<Api>, requested: string, settings: SettingsManager): ThinkingLevel {
	const supported = getSupportedThinkingLevels(model).find((level) => level === requested);
	if (supported) return supported;
	return clampThinkingLevel(
		model,
		settings.getModelThinkingLevel(model.provider, model.id) ??
			settings.getDefaultThinkingLevel() ??
			DEFAULT_THINKING_LEVEL,
	);
}

/**
 * A fallback entry pinned to the level its model runs at: the entry's own `:effort`, else the launch's explicit one,
 * where that model supports it, and that model's default level otherwise. Without an explicit launch effort, only an
 * entry whose own `:word` names no level is pinned, to its model's default level. An entry it cannot resolve, or one
 * it need not pin, is kept as is.
 */
function pinFallbackEffort(
	entry: string,
	requested: string | undefined,
	settings: SettingsManager,
	resolve: CandidateModelResolver | undefined,
): string {
	const resolved = resolve?.(entry);
	if (!resolved) return entry;
	const effort =
		requested === undefined
			? resolved.unknownEffort
			: (resolved.thinkingLevel ?? resolved.unknownEffort ?? requested);
	if (effort === undefined) return entry;
	const text = entry.trim();
	const { baseModel } =
		resolved.unknownEffort === undefined
			? splitKnownThinkingSuffix(text)
			: (splitUnknownThinkingSuffix(text) ?? { baseModel: text });
	return `${baseModel}:${explicitEffortFor(resolved.model, effort, settings)}`;
}

export interface ChildPolicy extends ChildModePolicy {
	readonly cwd: string;
	readonly tools?: readonly string[];
	readonly excludedTools?: readonly string[];
	readonly mcpDirectTools?: readonly string[];
	readonly skills: readonly string[];
	readonly customTools?: CreateAgentSessionOptions["customTools"];
	readonly model?: Model<Api>;
	readonly thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"];
	readonly intercomGroup?: string;
	readonly depth: number;
}

export interface ModelCandidate {
	readonly model?: Model<Api>;
	readonly modelId?: string;
	readonly thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"];
}

function modelIdForCandidate(candidate: ModelCandidate, fallbackModel?: Model<Api>): string | undefined {
	return (
		candidate.modelId ??
		(candidate.model ? `${candidate.model.provider}/${candidate.model.id}` : undefined) ??
		(fallbackModel ? `${fallbackModel.provider}/${fallbackModel.id}` : undefined)
	);
}

function modelIdForSession(session: AgentSession | undefined): string | undefined {
	const model = session?.model;
	return model ? `${model.provider}/${model.id}` : undefined;
}

function thinkingLevelForSession(session: AgentSession | undefined): string | undefined {
	const thinking = session?.thinkingLevel;
	return typeof thinking === "string" ? thinking : undefined;
}

/**
 * Settles once the attempt is aborted or interrupted, until `dispose` removes what listens for that: call it once the
 * wait it races is over, so a signal that outlives the attempt keeps nothing of it.
 */
function attemptStopped(signals: AttemptSignals): { readonly stopped: Promise<void>; dispose(): void } {
	let dispose = (): void => {};
	const stopped = new Promise<void>((resolve) => {
		if (signals.abort.aborted || signals.interrupt.aborted) return resolve();
		const stop = () => resolve();
		signals.abort.addEventListener("abort", stop, { once: true });
		signals.interrupt.addEventListener("abort", stop, { once: true });
		dispose = () => {
			signals.abort.removeEventListener("abort", stop);
			signals.interrupt.removeEventListener("abort", stop);
		};
	});
	return { stopped, dispose: () => dispose() };
}

/**
 * Waits for `work` until `signal` aborts: a stopped task, or one whose owner closes, does not wait for its session's
 * history to leave memory, which goes on by itself.
 */
async function untilStopped(work: Promise<void> | undefined, signal: AbortSignal): Promise<void> {
	if (work === undefined) return;
	void work.catch(() => undefined);
	let stop = (): void => {};
	const stopped = new Promise<void>((resolve) => {
		if (signal.aborted) return resolve();
		stop = () => resolve();
		signal.addEventListener("abort", stop, { once: true });
	});
	try {
		await Promise.race([work, stopped]);
	} finally {
		signal.removeEventListener("abort", stop);
	}
}

/** The model and thinking level a child's session records last on its branch. */
function recordedSettings(sessionManager: SessionManager): { model?: string; thinking?: string } {
	if (typeof sessionManager.getLatestBranchSettingsWithProvenance === "function") {
		const { model, thinkingLevel } = sessionManager.getLatestBranchSettingsWithProvenance();
		return {
			...(model.status === "found" ? { model: `${model.entry.provider}/${model.entry.modelId}` } : {}),
			...(thinkingLevel.status === "found" ? { thinking: thinkingLevel.entry.thinkingLevel } : {}),
		};
	}
	if (typeof sessionManager.getLatestBranchSettings === "function") {
		const { model, thinkingLevel } = sessionManager.getLatestBranchSettings();
		return {
			...(model ? { model: `${model.entry.provider}/${model.entry.modelId}` } : {}),
			...(thinkingLevel ? { thinking: thinkingLevel.entry.thinkingLevel } : {}),
		};
	}
	const context = sessionManager.buildSessionContext();
	return {
		...(context.model ? { model: `${context.model.provider}/${context.model.modelId}` } : {}),
		thinking: context.thinkingLevel,
	};
}

/**
 * What writes the model and thinking level `session` starts on into its own session, as `/model` does, where the
 * session records others; undefined when there is nothing to write. A new session recorded them as it started, and
 * one that already runs on them needs nothing.
 */
function launchSettingsWrite(sessionManager: SessionManager, session: AgentSession): (() => Promise<void>) | undefined {
	const model = session.model;
	const thinking = thinkingLevelForSession(session);
	if (model === undefined && thinking === undefined) return undefined;
	const recorded = recordedSettings(sessionManager);
	const writeModel = model !== undefined && recorded.model !== `${model.provider}/${model.id}`;
	const writeThinking = thinking !== undefined && recorded.thinking !== thinking;
	if (!writeModel && !writeThinking) return undefined;
	return async () => {
		if (writeModel) await sessionManager.appendModelChange(model.provider, model.id);
		if (writeThinking) await sessionManager.appendThinkingLevelChange(thinking);
	};
}

function initialThinkingForAttempt(
	model: string | undefined,
	configuredThinking: string | undefined,
): string | undefined {
	return resolveEffectiveThinking(model, configuredThinking) ?? configuredThinking;
}

export interface AttemptSignals {
	readonly abort: AbortSignal;
	readonly interrupt: AbortSignal;
}

export type AttemptStats = SessionStats;
export interface AttemptStartReport {
	readonly skills?: readonly string[];
	readonly skillsWarning?: string;
	readonly projectTrustWarning?: string;
}

export type AttemptOutcome = (
	| {
			readonly status: "ok";
			readonly output: string;
			readonly stats: AttemptStats;
			readonly path: string;
			readonly envelope: string;
			readonly sessionFile?: string;
			readonly model?: string;
			readonly thinking?: string;
			readonly attemptedModels?: readonly string[];
	  }
	| {
			readonly status: "error";
			readonly cause: string;
			/** The typed failure when the child did not start within its start budget; `cause` is its message. */
			readonly startError?: SessionStartError;
			/**
			 * Set with a start that ran out of its budget: settles once that start let go of its session, its late session
			 * disposed, so another start may open the session again.
			 */
			readonly startReleased?: Promise<void>;
			/**
			 * Set with a start that ran out of its budget: once it is released, the messages it had received as context
			 * for its first turn, which a retry in a fresh session carries over.
			 */
			readonly startContext?: Promise<readonly StartContextMessage[]>;
			readonly stats: AttemptStats;
			readonly path: string;
			readonly envelope: string;
			readonly sessionFile?: string;
			readonly fallbackSignal?: string;
			readonly model?: string;
			readonly thinking?: string;
			readonly attemptedModels?: readonly string[];
	  }
	| {
			readonly status: "interrupted" | "killed";
			readonly cause?: string;
			/** The child was released while waiting on these detached calls, not stopped (#4326). */
			readonly released?: SubagentReleased;
			/** Steering then follow-up messages the child had queued but not read when its parent stopped it, in order. */
			readonly pendingMessages?: readonly string[];
			/** The first pending message is the child's original task it never read, prompted as a fresh launch prompts it. */
			readonly pendingTaskExpands?: true;
			readonly stats: AttemptStats;
			readonly path: string;
			readonly envelope: string;
			readonly sessionFile?: string;
			readonly model?: string;
			readonly thinking?: string;
			readonly attemptedModels?: readonly string[];
	  }
	| {
			readonly status: "continued";
			readonly childPath: string;
			readonly stats: AttemptStats;
			readonly path: string;
			readonly envelope: string;
			readonly sessionFile?: string;
			readonly model?: string;
			readonly thinking?: string;
	  }
) &
	AttemptStartReport & {
		readonly cleanupCause?: unknown;
		/** The working directory the child's session records, whose project its history URL is read in. */
		readonly sessionCwd?: string;
		/** When the child's session last recorded a worktree snapshot of a checkout it changed, if it ever did. */
		readonly worktreeCapturedAt?: string;
	};

interface SessionDisposal {
	readonly cleanup: Cleanup;
	readonly error?: unknown;
}

export interface ResultEnvelope {
	readonly path: string;
	readonly status: TerminalStatus;
	readonly cause?: string;
	readonly stats: AttemptStats;
	readonly envelope: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly requestedModel?: string;
	readonly modelAttempts?: readonly {
		readonly model: string;
		readonly status: TerminalStatus;
		readonly cause?: string;
	}[];
	readonly sessionFile?: string;
	/** The child's `history://sessions/<id>` URL, when its session has no file of its own. */
	readonly sessionUrl?: string;
	readonly artifactsDir?: string;
	readonly durationMs?: number;
	readonly timestamp: number;
}

/** What a delivered child's result says once it was delivered: everything but its output. */
export type DeliveredResult = Omit<ResultEnvelope, "envelope">;

export interface DeliverChildResultOptions {
	readonly artifactsDir?: string;
	readonly artifactPaths?: ArtifactPaths;
	readonly artifactsDisabled?: boolean;
	readonly maxOutput?: MaxOutputConfig;
}

export interface AdmittedResult {
	readonly admitted?: AdmittedChild;
	readonly refusal?: AdmissionRefusal;
}

export interface AdmissionRefusal {
	readonly kind: NativeAdmissionResult["refusal"] extends infer R ? (R extends { kind: infer K } ? K : never) : never;
	readonly reason: string;
	readonly maxDepth?: number;
}

const EMPTY_STATS: AttemptStats = {
	sessionFile: undefined,
	sessionId: "",
	userMessages: 0,
	assistantMessages: 0,
	toolCalls: 0,
	toolResults: 0,
	totalMessages: 0,
	tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	cost: 0,
};

const CAPACITY_RETRY_INITIAL_DELAY_MS = 5;
/**
 * Session managers a launcher handed to a child that an attempt already started on. Only the first attempt starts on the
 * handed manager; any later attempt of the child reopens the session from the store (#7133).
 */
const adoptedHandedSessions = new WeakSet<SessionManager>();
const INTERRUPTED_ENVELOPE = "Interrupted";
const CAPACITY_RETRY_MAX_DELAY_MS = 100;

type CapacityWaitResult = "retry" | "abort" | "interrupt";

function waitForExecutionCapacity(
	delayMs: number,
	signals: AttemptSignals,
	onSettled: (result: CapacityWaitResult) => void,
): Promise<CapacityWaitResult> {
	if (signals.interrupt.aborted || signals.abort.aborted) {
		const result = signals.interrupt.aborted ? "interrupt" : "abort";
		onSettled(result);
		return Promise.resolve(result);
	}
	return new Promise((resolveWait) => {
		let settled = false;
		let timer: LongTimeout;
		const settle = (result: CapacityWaitResult) => {
			if (settled) return;
			settled = true;
			timer.clear();
			signals.abort.removeEventListener("abort", onAbort);
			signals.interrupt.removeEventListener("abort", onInterrupt);
			onSettled(result);
			resolveWait(result);
		};
		const onAbort = () => settle("abort");
		const onInterrupt = () => settle("interrupt");
		signals.abort.addEventListener("abort", onAbort, { once: true });
		signals.interrupt.addEventListener("abort", onInterrupt, { once: true });
		timer = setLongTimeout(() => settle("retry"), delayMs);
	});
}

/**
 * Resource-loading options for a real (non-test) in-process child session.
 * Omitting `builtinPackagePaths` leaves a child with no bundled extension at
 * all — no `subagent`, `web_search`, `fetch_content`, or `intercom` — so the
 * bundled roots belong in every child loader.
 */
const dedicatedSessionLoader = Symbol.for("atomic.subagents/dedicated-session-loader@1");
const disposeDedicatedSessionLoader = Symbol.for("atomic.subagents/dispose-dedicated-session-loader@1");

function childDisabledBuiltinExtensions(
	inherited: readonly string[] | undefined,
	builtins: CreateAgentSessionOptions["builtins"],
): string[] | undefined {
	const disabled = new Set(inherited ?? []);
	if (builtins) {
		for (const [name, enabled] of Object.entries(builtins)) {
			if (enabled === false) disabled.add(name);
			else if (enabled === true) disabled.delete(name);
		}
	}
	return disabled.size > 0 ? [...disabled] : undefined;
}

export function inProcessChildResourceLoaderOptions(input: {
	readonly cwd: string;
	readonly agentDir: string;
	readonly settingsManager: SettingsManager;
	readonly agent: Pick<AgentConfig, "systemPrompt" | "systemPromptMode">;
	readonly builtins?: CreateAgentSessionOptions["builtins"];
	readonly resourceLoaderInheritanceSnapshot?: import("@bastani/atomic").DefaultResourceLoaderInheritanceSnapshot;
}): ConstructorParameters<typeof DefaultResourceLoader>[0] {
	const agentPrompt = input.agent.systemPrompt?.trim();
	const disabledBuiltinExtensions = childDisabledBuiltinExtensions(
		input.resourceLoaderInheritanceSnapshot?.disabledBuiltinExtensions,
		input.builtins,
	);
	const options: ConstructorParameters<typeof DefaultResourceLoader>[0] = {
		cwd: input.cwd,
		agentDir: input.agentDir,
		settingsManager: input.settingsManager,
		resourceLoaderInheritanceSnapshot: input.resourceLoaderInheritanceSnapshot,
		builtinPackagePaths: getBuiltinPackagePaths(input.builtins),
		...(disabledBuiltinExtensions !== undefined ? { disabledBuiltinExtensions } : {}),
		...(agentPrompt && input.agent.systemPromptMode === "append"
			? { appendSystemPrompt: [agentPrompt] }
			: agentPrompt
				? { systemPrompt: agentPrompt }
				: {}),
	};
	Object.defineProperty(options, dedicatedSessionLoader, {
		value: true,
		enumerable: false,
		configurable: true,
	});
	return options;
}

/**
 * Resolves when the session can complete or release with no turn running or starting and no interrupt delivery pending,
 * or once a stop fires. Normal completion seals message admission in the same synchronous check; interrupted turns
 * waiting for input and children waiting on detached results keep it open.
 * `subscribeDrained` is told each time the session's count of running turns returns to zero.
 */
export async function sessionDrained(
	session: Pick<
		AgentSession,
		| "subscribe"
		| "isStreaming"
		| "_activePromptCount"
		| "_pendingInterruptDeliveries"
		| "_sealMessageAdmissionIfDrained"
	> & { readonly isRetrying?: boolean },
	stops: readonly AbortSignal[],
	subscribeDrained: (listener: () => void) => () => void,
	waitsForNextTurn: () => boolean = () => false,
): Promise<void> {
	// A session that does not count its turns has none running here.
	const drained = () =>
		(session._activePromptCount ?? 0) === 0 &&
		(session._pendingInterruptDeliveries ?? 0) === 0 &&
		!session.isStreaming &&
		!session.isRetrying &&
		(waitsForNextTurn() || (session._sealMessageAdmissionIfDrained?.() ?? true));
	while (!drained() && !stops.some((stop) => stop.aborted)) {
		await new Promise<void>((resolve) => {
			const unsubscribeDrained = subscribeDrained(() => done());
			const unsubscribe = session.subscribe((event) => {
				if (
					event.type === "agent_end" ||
					event.type === "agent_settled" ||
					event.type === "auto_retry_end" ||
					event.type === "model_fallback_end"
				)
					queueMicrotask(() => done());
			});
			function done(): void {
				unsubscribeDrained();
				unsubscribe();
				for (const stop of stops) stop.removeEventListener("abort", done);
				resolve();
			}
			for (const stop of stops) stop.addEventListener("abort", done, { once: true });
		});
	}
}

/**
 * Resolves once `session` has started another turn and become idle again, as a message delivered to an interrupted
 * child starts one, or once any of `stops` aborts. A child that is never messaged again waits here until it is stopped.
 */
export function nextTurnSettled(
	session: Pick<AgentSession, "subscribe" | "isStreaming"> & { readonly isRetrying?: boolean },
	stops: readonly AbortSignal[],
	options: {
		readonly waitForStart?: boolean;
		readonly skipStarts?: number;
		readonly skipStart?: () => boolean;
		readonly onStart?: () => void;
		readonly subscribeDrained?: (listener: () => void) => () => void;
	} = {},
): Promise<void> {
	return new Promise<void>((resolve) => {
		let started = !options.waitForStart && (session.isStreaming || session.isRetrying === true);
		let startsToSkip = options.skipStarts ?? 0;
		let unsubscribe = () => {};
		let unsubscribeDrained = () => {};
		const finish = () => {
			unsubscribe();
			unsubscribeDrained();
			for (const stop of stops) stop.removeEventListener("abort", finish);
			resolve();
		};
		const finishIfSettled = () => {
			if (started && !session.isStreaming && !session.isRetrying) finish();
		};
		if (stops.some((stop) => stop.aborted)) return resolve();
		for (const stop of stops) stop.addEventListener("abort", finish, { once: true });
		unsubscribe = session.subscribe((event) => {
			if (event.type === "agent_start") {
				if (startsToSkip > 0) startsToSkip -= 1;
				else if (!started && options.skipStart?.() !== true) {
					started = true;
					options.onStart?.();
				}
			} else if (options.subscribeDrained === undefined) {
				if (event.type === "agent_settled") finishIfSettled();
				else if (event.type === "agent_end" && started && !("retryPending" in event && event.retryPending === true))
					queueMicrotask(finishIfSettled);
				else if ((event.type === "auto_retry_end" || event.type === "model_fallback_end") && started)
					queueMicrotask(finishIfSettled);
			}
		});
		unsubscribeDrained = options.subscribeDrained?.(finishIfSettled) ?? (() => {});
	});
}

/** How long a pause waits for its record to be saved before it is shown anyway. */
const PAUSE_RECORD_WAIT_MS = 10_000;

/** Whether a pause's record was saved, within {@link PAUSE_RECORD_WAIT_MS}. */
async function pauseRecordSaved(saved: Promise<boolean>): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), PAUSE_RECORD_WAIT_MS);
		timer.unref?.();
	});
	try {
		return await Promise.race([saved, late]);
	} finally {
		clearTimeout(timer);
	}
}

function createTestSession(sessionManager: SessionManager, spec: ChildSpec): AgentSession {
	const listeners = new Set<AgentSessionEventListener>();
	const testOptions = typeof spec.testSession === "object" ? spec.testSession : {};
	const sessionModel = (() => {
		const fullId = testOptions.sessionModel;
		if (!fullId) return undefined;
		const slash = fullId.indexOf("/");
		return {
			provider: slash === -1 ? "" : fullId.slice(0, slash),
			id: slash === -1 ? fullId : fullId.slice(slash + 1),
		};
	})();
	let lastAssistantText = "";
	let aborted = false;
	let streaming = false;
	let settlePromptAbort: (() => void) | undefined;
	let activeTurn: Promise<void> | undefined;
	const messages: Array<{
		role: string;
		content: Array<{ type: "text"; text: string } | { type: "thinking"; thinking: string }>;
		stopReason?: string;
	}> = [];
	let userMessages = 0;
	let assistantMessages = 0;
	const zeroTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const appendAssistant = async (
		content: Array<{ type: "text"; text: string } | { type: "thinking"; thinking: string }>,
		stopReason: "stop" | "aborted",
	): Promise<void> => {
		await sessionManager.appendMessage({
			role: "assistant",
			content,
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.4",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: zeroCost,
			},
			stopReason,
			timestamp: Date.now(),
		});
		messages.push({ role: "assistant", content, stopReason });
		assistantMessages += 1;
	};
	const steering: string[] = [];
	const followUps: string[] = [];
	// Held, queued messages start no turn until released, as a real session's are while it recovers.
	let queuedMessagesPaused = false;
	/** One turn: it saves its input, a prompt's text or the results of the calls it continues, then answers. */
	const runTurn = async (saveInput: () => Promise<void>) => {
		const emitFallback = (): void => {
			if (!testOptions.fallbackModel) return;
			for (const listener of listeners) {
				listener({
					type: "model_fallback_start",
					from: "openai/gpt-5.1-codex",
					to: testOptions.fallbackModel,
					reason: "test fallback",
					attempt: 1,
				} as AgentSessionEvent);
				if (testOptions.fallbackThinkingLevel) {
					listener({
						type: "thinking_level_changed",
						level: testOptions.fallbackThinkingLevel,
					} as AgentSessionEvent);
				}
				listener({
					type: "tool_execution_start",
					toolCallId: "test-fallback-tool",
					toolName: "test-fallback-tool",
					args: {},
				} as AgentSessionEvent);
			}
		};
		for (const listener of listeners) listener({ type: "agent_start" } as AgentSessionEvent);
		if (aborted) throw new Error("aborted");
		const turn = Promise.withResolvers<void>();
		const previousTurn = activeTurn;
		activeTurn = turn.promise;
		streaming = true;
		try {
			await saveInput();
			if (testOptions.seededAssistantText) {
				lastAssistantText = testOptions.seededAssistantText;
				await appendAssistant([{ type: "text", text: lastAssistantText }], "stop");
			}
			if (testOptions.fallbackBeforeGate) emitFallback();
			for (const event of testOptions.beforeGateEvents ?? []) for (const listener of listeners) listener(event);
			if (testOptions.promptGate) {
				const gateResult = await Promise.race([
					testOptions.promptGate.then(() => "released" as const),
					new Promise<"aborted">((resolve, reject) => {
						settlePromptAbort = () => {
							if (testOptions.abortResolvesPrompt) resolve("aborted");
							else reject(new DOMException("aborted", "AbortError"));
						};
						if (aborted) settlePromptAbort();
					}),
				]);
				if (gateResult === "aborted") {
					if (testOptions.thinkingOnlyOnAbort) {
						lastAssistantText = "";
						await appendAssistant([{ type: "thinking", thinking: "aborted mid-thought" }], "aborted");
					}
					for (const event of testOptions.events ?? []) for (const listener of listeners) listener(event);
					if (testOptions.abortEndsTurnOnly) {
						aborted = false;
						settlePromptAbort = undefined;
						await appendAssistant([], "aborted");
					}
					return "";
				}
			}
			for (const event of testOptions.events ?? []) {
				for (const listener of listeners) listener(event);
			}
			if (!testOptions.fallbackBeforeGate) emitFallback();
			lastAssistantText = testOptions.output ?? "done";
			await appendAssistant([{ type: "text", text: lastAssistantText }], "stop");
			const next = queuedMessagesPaused ? undefined : (steering.shift() ?? followUps.shift());
			if (next === undefined) return lastAssistantText;
			streaming = false;
			return await session.prompt(next);
		} finally {
			streaming = false;
			// A turn that can be interrupted alone ends as a real session's does, so a waiting viewer sees it end.
			if (testOptions.abortEndsTurnOnly)
				for (const listener of listeners) listener({ type: "agent_end", messages: [] } as AgentSessionEvent);
			turn.resolve();
			if (activeTurn === turn.promise) activeTurn = previousTurn;
		}
	};
	const session = {
		sessionFile: sessionManager.getSessionFile(),
		model: sessionModel,
		thinkingLevel: testOptions.sessionThinkingLevel,
		getActiveToolNames: () => [],
		getCallableToolNames: () => [],
		messages,
		get isStreaming() {
			return streaming;
		},
		get queuedMessagesPaused() {
			return queuedMessagesPaused;
		},
		abort: async () => {
			aborted = true;
			settlePromptAbort?.();
		},
		interruptTurn: async () => {
			aborted = true;
			settlePromptAbort?.();
			await activeTurn;
		},
		// As a real session's: the queued messages come back, then the turn ends as an interrupt ends it.
		resumeTurn: async () => {},
		pauseTurn: async () => {
			const taken = { steering: steering.splice(0), followUp: followUps.splice(0) };
			if (streaming) {
				aborted = true;
				settlePromptAbort?.();
				await activeTurn;
			}
			return taken;
		},
		subscribe(listener: AgentSessionEventListener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		// An empty prompt stands in for a turn its notices start: it reads what the session saved, and saves no message.
		prompt: (text: string) =>
			testOptions.promptFailsBeforeTurn && text !== ""
				? Promise.reject(new Error("The prompt was refused before its turn started."))
				: runTurn(async () => {
						if (text === "") return;
						if (testOptions.promptLogPath)
							await appendFile(testOptions.promptLogPath, `${text}\n---PROMPT---\n`, "utf8");
						await sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
						userMessages += 1;
					}),
		// As a real session continues the turn that waited on detached calls: it saves their results first, each as its
		// call's result, and reports them saved; then the turn goes on and answers, and its queued messages follow.
		resumeDetachedTurn: async (
			results: readonly DetachedToolResult[],
			onRecorded?: (toolCallIds: readonly string[]) => void,
		): Promise<void> => {
			await runTurn(async () => {
				for (const { toolCallId, toolName, result, isError } of results)
					await sessionManager.appendMessage({
						role: "toolResult",
						toolCallId,
						toolName,
						content: result.content,
						details: result.details,
						isError,
						timestamp: Date.now(),
					});
				onRecorded?.(results.map((result) => result.toolCallId));
			});
		},
		// As a real session saves a card: the notice is in its transcript, and a turn reads it.
		sendCustomMessage: async (
			message: {
				customType: string;
				content: string;
				display: boolean;
				details?: unknown;
			},
			options?: { readonly stageAdmissionKey?: string },
		) => {
			await sessionManager.appendCustomMessageEntry(
				message.customType,
				message.content,
				message.display,
				message.details,
				undefined,
				undefined,
				options?.stageAdmissionKey,
			);
		},
		pauseQueuedMessages: () => {
			queuedMessagesPaused = true;
		},
		resumeQueuedMessages: async () => {
			const released = queuedMessagesPaused && steering.length + followUps.length > 0;
			queuedMessagesPaused = false;
			return released;
		},
		steer: async (text: string) => {
			steering.push(text);
		},
		followUp: async (text: string) => {
			followUps.push(text);
			return "queued";
		},
		getSteeringMessages: () => steering,
		getFollowUpMessages: () => followUps,
		getLastAssistantText: () => {
			const lastAssistant = [...messages].reverse().find((message) => {
				if (message.role !== "assistant") return false;
				if (message.stopReason === "aborted" && message.content.length === 0) return false;
				return true;
			});
			if (!lastAssistant) return lastAssistantText || undefined;
			let text = "";
			for (const content of lastAssistant.content) {
				if (content.type === "text") text += content.text ?? "";
			}
			return text.trim() || undefined;
		},
		getSessionStats: () => ({
			sessionFile: sessionManager.getSessionFile(),
			sessionId: sessionManager.getSessionId(),
			userMessages,
			assistantMessages,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: userMessages + assistantMessages,
			tokens: zeroTokens,
			cost: 0,
		}),
		startPendingRecovery: async () => ({ replayed: 0, dropped: 0, completions: 0, notices: [] }),
		// A scripted session runs no tools, so none of its calls ever detaches.
		setToolDetachment: () => {},
		takeDetachedToolCalls: () => [],
		getPersistenceFailure: () => undefined,
		dispose: testOptions.dispose ?? (() => {}),
	} as unknown as AgentSession;
	testOptions.onSession?.({
		steer: async (text) => {
			await session.steer(text);
		},
		followUp: async (text) => {
			await session.followUp(text);
		},
		prompt: async (text) => {
			await session.prompt(text);
		},
	});
	return session;
}

type TranscriptSource = Parameters<NonNullable<TaskExecutionHooks["bindTranscript"]>>[0];

type TranscriptCommands = ReturnType<NonNullable<TranscriptSource["commands"]>>;

type TranscriptQueueMethods = Required<Pick<TranscriptSource, "queueMessage" | "clearQueue">>;

/** Whether a session refused a prompt because the child's execution had ended or its session closed. */
function executionEnded(error: unknown): boolean {
	const code = typeof error === "object" && error !== null ? (error as { readonly code?: unknown }).code : undefined;
	return code === "SubagentExecutionEnded" || code === "SessionClosed";
}

/**
 * A chat of the child gives typed text to the child's own session, as the main chat gives typed text to its session:
 * a prompt on the lane, which the session queues while it works (listed by a `queue_update`, delivered raw at the
 * lane's boundary) and otherwise answers as its next turn, as an interrupted child does. Resolves once the session
 * accepted the text. A child whose execution ended refuses it, so the chat gives it back to its editor.
 */
function chatMessageQueue(session: AgentSession): TranscriptQueueMethods {
	return {
		queueMessage: (text, lane) =>
			new Promise((resolve) => {
				session
					.prompt(text, {
						streamingBehavior: lane,
						preflightResult: (success, disposition) => {
							// A refusal rejects the prompt with its reason.
							if (success) resolve({ delivered: true, startedTurn: disposition === "started" });
						},
					})
					// A prompt deferred past a settling run reports nothing before it ends; its end accepted it.
					.then(
						() => resolve({ delivered: true }),
						(error: unknown) =>
							resolve({
								delivered: false,
								reason: executionEnded(error) ? "ended" : "refused",
								detail: error instanceof Error ? error.message : String(error),
							}),
					);
			}),
		clearQueue: async () => {
			const cleared = session.clearQueue();
			// Each message goes back as it was typed, as the main chat restores its queue.
			const typed = cleared.typed ?? cleared;
			return { steering: [...typed.steering], followUp: [...typed.followUp] };
		},
	};
}

/**
 * What a chat of the child completes and expands: its cwd, its own skills, prompt templates and extension commands.
 * A test session has no resources.
 */
function sessionCommands(session: AgentSession, cwd: string): TranscriptCommands {
	const loader = session.resourceLoader as AgentSession["resourceLoader"] | undefined;
	const templates = session.promptTemplates as AgentSession["promptTemplates"] | undefined;
	const runner = session.extensionRunner as Partial<AgentSession["extensionRunner"]> | undefined;
	return {
		cwd,
		skills: loader === undefined ? emptySkillCatalog() : getSkillCatalog(loader),
		skillCommandsEnabled: session.settingsManager?.getEnableSkillCommands() ?? false,
		promptTemplates: (Array.isArray(templates) ? templates : []).map(({ name, description, sourceInfo }) => ({
			name,
			description,
			sourceInfo,
		})),
		extensionCommands: (runner?.getRegisteredCommands?.() ?? []).map(
			({ invocationName, description, sourceInfo }) => ({
				name: invocationName,
				description,
				sourceInfo,
			}),
		),
	};
}

/**
 * The entries of a child's own prompt and final answer, after the `inherited` entries its session opened with: what a
 * task view still shows of a finished child whose saved history is gone.
 */
function promptAndAnswer(manager: SessionManager, inheritedThroughId: string | null): SessionEntry[] {
	const entries = manager.getEntries();
	const own =
		inheritedThroughId === null
			? entries
			: entries.slice(entries.findLastIndex((entry) => entry.id === inheritedThroughId) + 1);
	const prompt = own.find((entry) => entry.type === "message" && entry.message.role === "user");
	const answer = own.findLast(
		(entry) =>
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.content.some((block) => block.type === "text" && block.text.trim()),
	);
	return [...(prompt ? [prompt] : []), ...(answer ? [answer] : [])];
}

/**
 * The most of a released run's answer its child keeps: more than a completion notice shows of a result (8,000
 * characters), so the notice still says when it cut it.
 */
const RELEASED_ANSWER_CHARS = 8_192;

/**
 * The answer of the run that released its child, as its notice shows it: the text of its last answer, cut to
 * {@link RELEASED_ANSWER_CHARS}, with none of its tool calls; undefined when the run wrote no text. A released child
 * keeps nothing else of its history in memory: only the prefix it keeps is read, and it is kept as a copy of its own,
 * not a slice or join that would hold on to the answer's whole text.
 */
function releasedAnswer(manager: SessionManager, inheritedThroughId: string | null): SessionEntry | undefined {
	const answer = promptAndAnswer(manager, inheritedThroughId).at(-1);
	if (answer?.type !== "message" || answer.message.role !== "assistant") return undefined;
	let prefix = "";
	let first = true;
	for (const block of answer.message.content) {
		if (block.type !== "text") continue;
		if (!first) prefix += "\n";
		first = false;
		prefix += block.text.slice(0, Math.max(0, RELEASED_ANSWER_CHARS - prefix.length));
		if (prefix.length >= RELEASED_ANSWER_CHARS) break;
	}
	const text = Buffer.from(prefix.slice(0, RELEASED_ANSWER_CHARS), "utf16le").toString("utf16le");
	return { ...answer, message: { ...answer.message, content: [{ type: "text", text }] } };
}

/** Why a finished child's saved history could not be read, as a task view shows it. */
async function historyUnavailable(sessionFile: string | undefined, cause?: unknown): Promise<string> {
	if (sessionFile !== undefined && !(await pathExists(sessionFile)))
		return `History unavailable: the session file was moved or deleted (${sessionFile}).`;
	if (sessionFile === undefined && cause instanceof Error && cause.name === "SessionNotFoundError")
		return "History unavailable: the session was deleted from its session store.";
	return `History unavailable: ${cause instanceof Error ? cause.message : String(cause ?? "its session could not be read")}`;
}

/**
 * The entries of the session file `file` holds for `sessionId`, read without a store: a store takes the lock of the
 * file's directory, which every child of a run saving there shares, so a task view reading a finished child's history
 * would make them wait. The file is append-only JSON lines; a last line its writer has not finished is left out.
 */
async function readSessionFileEntries(
	file: string,
	sessionId: string,
	capture?: (header: SessionHeader, stats: BigIntStats) => void,
): Promise<SessionEntry[]> {
	let text: string;
	let stats: BigIntStats | undefined;
	try {
		if (capture) {
			const handle = await open(file, "r");
			try {
				[text, stats] = await Promise.all([handle.readFile("utf8"), handle.stat({ bigint: true })]);
			} finally {
				await handle.close();
			}
		} else text = await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(await historyUnavailable(file));
		throw error;
	}
	const lines = text.split("\n");
	const header = JSON.parse(lines[0] ?? "") as { type?: string; id?: string };
	if (header.type !== "session" || header.id !== sessionId)
		throw new Error(`History unavailable: its session file now belongs to another session (${file}).`);
	if (stats && capture) capture(header as SessionHeader, stats);
	const entries: SessionEntry[] = [];
	for (const [index, line] of lines.slice(1).entries()) {
		if (!line.trim()) continue;
		try {
			entries.push(JSON.parse(line) as SessionEntry);
		} catch (error) {
			// Only the last line can be one its writer is still writing.
			if (index < lines.length - 2) throw error;
		}
	}
	return entries;
}

/** Only a split failure needs to identify the saved reply from which the page took its blocks. */
function withArchivedPages(
	source: TranscriptSource,
	file: string | undefined,
	sessionId: string,
	store: ReturnType<SessionManager["getSessionStore"]> | undefined,
	unsaved?: SessionEntry,
): TranscriptSource {
	if (store)
		return withTaskTranscriptArchive(
			source,
			async (project, loadSnapshot) => {
				let records: SessionEntry[];
				let entries: SessionEntry[];
				let version: string | undefined;
				try {
					const loaded = await loadSnapshot(store, sessionId);
					records = [...loaded.snapshot.entries];
					entries = withUnsavedAnswer(records, unsaved);
					version = loaded.generation;
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					return {
						ok: false,
						error: {
							message: message.startsWith("History unavailable:")
								? message
								: await historyUnavailable(undefined, error),
						},
					};
				}
				return project(
					entries,
					records.length,
					async () => version && createHash("sha256").update(`store:${version}`).digest("base64url"),
				);
			},
			undefined,
			unsaved,
		);
	if (file === undefined) return source;
	return withTaskTranscriptArchive(
		source,
		async (project, _load, capture) => {
			let records: SessionEntry[];
			let entries: SessionEntry[];
			try {
				// Release the file before projecting the page: a writer may need to rename over it on Windows.
				records = await readSessionFileEntries(
					file,
					sessionId,
					capture ? await capture(file, sessionId) : undefined,
				);
				entries = withUnsavedAnswer(records, unsaved);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					error: {
						message: message.startsWith("History unavailable:") ? message : await historyUnavailable(file, error),
					},
				};
			}
			return project(
				entries,
				records.length,
				// A projector that only understands file generations must not equate two independent reads.
				async () => randomUUID(),
				(_generation, row) => {
					// Identify only the selected, captured row. Reopening its path here can block a rename on Windows.
					try {
						return createHash("sha256").update(JSON.stringify(records[row])).digest("base64url");
					} catch {
						return undefined;
					}
				},
			);
		},
		{ path: file, sessionId, unsaved },
	);
}

/** The entry a task view shows for a final answer its child's session could not save (#5210). */
function unsavedAnswerEntry(manager: SessionManager, answer: AssistantMessage): SessionEntry {
	return {
		type: "message",
		id: `unsaved-${randomUUID()}`,
		parentId: manager.getLeafId(),
		timestamp: new Date(answer.timestamp).toISOString(),
		message: answer,
	};
}

/**
 * `entries` through the last entry a run wrote: a later run of the same session writes after it. All of them when the
 * session no longer holds that entry.
 */
function throughRunEnd(entries: SessionEntry[], runEnd: string | undefined): SessionEntry[] {
	const at = runEnd === undefined ? -1 : entries.findIndex((entry) => entry.id === runEnd);
	return at < 0 ? entries : entries.slice(0, at + 1);
}

/**
 * `entries` with the unsaved final answer after them, unless their last message already is that answer: the write
 * that reported failing landed after all (#5210).
 */
function withUnsavedAnswer(entries: SessionEntry[], unsaved: SessionEntry | undefined): SessionEntry[] {
	if (unsaved?.type !== "message") return entries;
	const last = entries.findLast((entry) => entry.type === "message");
	if (last?.type === "message" && JSON.stringify(last.message) === JSON.stringify(unsaved.message)) return entries;
	return [...entries, unsaved];
}

/**
 * What a settled child keeps for task inspection: its session id, its own prompt and answer, and the commands it had
 * when it settled, with no reference back to the disposed session. The task owner holds the last bound source for as
 * long as the task exists, and keeps up to its finished-task retention of them, so the source keeps none of the rest of
 * the child's history: it reads it from the child's session when asked, and never writes to it (#5186).
 */
function settledTranscript(
	manager: SessionManager,
	commands: TranscriptCommands | undefined,
	inherited: string | null,
	unsaved: SessionEntry | undefined,
): TranscriptSource {
	const sessionId = manager.getSessionId();
	const sessionFile = manager.getSessionFile();
	// #5210: a final answer its session could not save is still shown, after what it saved, unless the session holds it.
	const kept = withUnsavedAnswer(promptAndAnswer(manager, inherited), unsaved);
	const last = kept.at(-1);
	const ownThroughId = manager.getEntries().at(-1)?.id;
	// A child's own session file is read through a store opened for the read, so a finished child keeps no store of its
	// own in memory; a session in a shared store, as a forked or resumed child's, is read from that store.
	const store =
		sessionFile === undefined && typeof manager.getSessionStore === "function"
			? manager.getSessionStore()
			: undefined;
	const fallbackEntries =
		sessionFile === undefined && store === undefined && typeof manager.getEntries === "function"
			? [...manager.getEntries()]
			: undefined;
	const read = async (): Promise<SessionEntry[]> => {
		const entries = store
			? [...(await store.load(sessionId)).entries]
			: sessionFile !== undefined
				? await readSessionFileEntries(sessionFile, sessionId)
				: [...(fallbackEntries ?? [])];
		return withUnsavedAnswer(throughRunEnd(entries, ownThroughId), unsaved);
	};
	const source: TranscriptSource = {
		getSessionId: () => sessionId,
		...(sessionFile === undefined ? {} : { getSessionFile: () => sessionFile }),
		getEntries: () => [],
		...(ownThroughId === undefined ? {} : { ownThroughId }),
		...(store !== undefined
			? {
					readHistory: (options) => readSessionHistory(store, sessionId, options),
					readHistoryChunks: (ref, options) => readSessionHistoryChunks(store, ref, options),
				}
			: {}),
		getFallbackEntries: () => kept,
		...(last?.type === "message" && last.message.role === "assistant" ? { settledReply: last.message } : {}),
		loadHistory: async () => {
			try {
				return { entries: await read() };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					entries: kept,
					unavailable: message.startsWith("History unavailable:")
						? message
						: await historyUnavailable(sessionFile, error),
				};
			}
		},
		...(commands === undefined ? {} : { commands: () => commands }),
	};
	return withArchivedPages(source, sessionFile, sessionId, store, unsaved);
}

/** One copy of each skill every settled child keeps, however many children loaded it, with the number naming it. */
const settledSkills = new Map<string, { readonly skill: Skill; readonly id: number }>();

/**
 * `value` and everything reachable from it, frozen. Settled children share their commands, so a caller that could
 * change one child's would change every child's that has the same ones.
 */
function frozen<T>(value: T): T {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
	Object.freeze(value);
	for (const field of Object.values(value)) frozen(field);
	return value;
}

/**
 * A copy of `skill` no other string pins: a skill's name is a slice of its whole SKILL.md text, so keeping the skill a
 * child loaded would keep the file. The copy is shared by every settled child that loaded the same skill.
 */
function settledSkill(skill: Skill): { readonly skill: Skill; readonly id: number } {
	const key = JSON.stringify(skill);
	let kept = settledSkills.get(key);
	if (kept === undefined) {
		kept = { skill: frozen(JSON.parse(key) as Skill), id: settledSkills.size };
		settledSkills.set(key, kept);
	}
	return kept;
}

/**
 * The commands settled children keep, one object for every child whose commands are the same, for as long as a task
 * still holds it. Children of one session load the same skills, templates and extension commands, and a catalog built
 * for each of them cost a long-running session about 22 KiB a finished child (#5186).
 */
const sharedSettledCommands = new Map<string, WeakRef<TranscriptCommands>>();
const forgetSettledCommands = new FinalizationRegistry<string>((key) => {
	if (sharedSettledCommands.get(key)?.deref() === undefined) sharedSettledCommands.delete(key);
});

/**
 * The commands a settled child keeps: its skills' names, descriptions and sources, copied once for every child. A
 * skill's name is a slice of its whole SKILL.md text, so keeping the catalog itself would keep every skill file the
 * child loaded (#5186). Its prompt templates and extension commands are copied the same way. Children whose commands
 * are the same share one frozen copy.
 *
 * The catalog is built as the child settles, as a catalog built for it then would be: a skill's selector and candidate
 * id depend on where its path resolves, which can change while its record stays the same. So two children share a copy
 * only when their built catalogs name the same skills with the same candidate ids and selectors, the inputs everything
 * else a catalog answers is derived from.
 */
async function settledCommands(commands: TranscriptCommands): Promise<TranscriptCommands> {
	const candidates = commands.skills.candidates.map((candidate) => settledSkill(candidate.skill));
	const winners = commands.skills.commands.flatMap((command) =>
		command.name === command.skill.name ? [settledSkill(command.skill)] : [],
	);
	const built = await buildSkillCatalogAsync(
		candidates.map((kept) => kept.skill),
		winners.map((kept) => kept.skill),
	);
	const skillIds = new Map([...candidates, ...winners].map((kept) => [kept.skill, kept.id]));
	const promptTemplates =
		commands.promptTemplates === undefined ? undefined : JSON.stringify(commands.promptTemplates);
	const extensionCommands =
		commands.extensionCommands === undefined ? undefined : JSON.stringify(commands.extensionCommands);
	const key = JSON.stringify([
		commands.cwd,
		commands.skillCommandsEnabled,
		built.candidates.map((candidate) => [skillIds.get(candidate.skill), candidate.id, candidate.selector]),
		built.commands.map((command) => [command.name, command.candidateId, skillIds.get(command.skill)]),
		promptTemplates ?? null,
		extensionCommands ?? null,
	]);
	const shared = sharedSettledCommands.get(key)?.deref();
	if (shared !== undefined) return shared;
	const skills: SkillCatalog = {
		candidates: built.candidates,
		commands: built.commands,
		// What a selector resolves to is frozen too: it can hold the catalog's own lists of candidates.
		resolve: (selector) => frozen(built.resolve(selector)),
		modelSkills: () => built.modelSkills(),
	};
	const settled: TranscriptCommands = frozen({
		cwd: commands.cwd,
		skills,
		skillCommandsEnabled: commands.skillCommandsEnabled,
		...(promptTemplates === undefined ? {} : { promptTemplates: JSON.parse(promptTemplates) }),
		...(extensionCommands === undefined ? {} : { extensionCommands: JSON.parse(extensionCommands) }),
	});
	sharedSettledCommands.set(key, new WeakRef(settled));
	forgetSettledCommands.register(settled, key);
	return settled;
}

function releasedIntercomId(manager: SessionManager): { intercomId: string } | Record<string, never> {
	const intercomId = readPreviousIntercomId(manager);
	return intercomId === undefined ? {} : { intercomId };
}

/**
 * What a released child keeps for task inspection: its session id and commands, and the text of the answer of the run
 * that released it, as its notice shows it ({@link releasedAnswer}). Its history is in its session store, which a task
 * view reads when asked, the same way it reads a finished child's, without reopening the session: reading it never
 * wakes the child. Read after the child wakes, its session also holds what its next run wrote; this run's own history
 * stops at the last entry it wrote.
 */
function releasedTranscript(
	manager: SessionManager,
	commands: TranscriptCommands | undefined,
	inherited: string | null,
): TranscriptSource {
	const sessionId = manager.getSessionId();
	const sessionFile = manager.getSessionFile();
	const answer = releasedAnswer(manager, inherited);
	const ownThroughId = manager.getEntries().at(-1)?.id;
	const store =
		sessionFile === undefined && typeof manager.getSessionStore === "function"
			? manager.getSessionStore()
			: undefined;
	const source: TranscriptSource = {
		getSessionId: () => sessionId,
		...(sessionFile === undefined ? {} : { getSessionFile: () => sessionFile }),
		getEntries: () => [],
		...(ownThroughId === undefined ? {} : { ownThroughId }),
		getFallbackEntries: () => (answer === undefined ? [] : [answer]),
		...(store !== undefined
			? {
					readHistory: (options) => readSessionHistory(store, sessionId, options),
					readHistoryChunks: (ref, options) => readSessionHistoryChunks(store, ref, options),
				}
			: {}),
		...(store === undefined && sessionFile === undefined
			? {}
			: {
					loadHistory: async () => {
						try {
							return {
								entries: throughRunEnd(
									store
										? [...(await store.load(sessionId)).entries]
										: await readSessionFileEntries(sessionFile as string, sessionId),
									ownThroughId,
								),
							};
						} catch (error) {
							const message = error instanceof Error ? error.message : String(error);
							return {
								entries: [],
								unavailable: message.startsWith("History unavailable:")
									? message
									: await historyUnavailable(sessionFile, error),
							};
						}
					},
				}),
		...(commands === undefined ? {} : { commands: () => commands }),
	};
	return withArchivedPages(source, sessionFile, sessionId, store);
}

function nativeStatus(value: ChildStatus): NativeAgentStatus {
	return value === "killed" ? "interrupted" : value;
}

function nativeCause(value: TerminationCauseName): NativeTerminationCause {
	return value;
}

function refusal(result: NativeAdmissionResult): AdmittedResult {
	if (!result.refusal) return {};
	return {
		refusal: {
			kind: result.refusal.kind,
			reason: result.refusal.reason,
			...(result.refusal.maxDepth === undefined ? {} : { maxDepth: result.refusal.maxDepth }),
		},
	};
}

function statsFor(session: AgentSession | undefined, fallbackSessionId: string): AttemptStats {
	if (!session) return { ...EMPTY_STATS, sessionId: fallbackSessionId };
	try {
		return session.getSessionStats();
	} catch {
		return {
			...EMPTY_STATS,
			sessionId: fallbackSessionId,
			sessionFile: session.sessionFile,
		};
	}
}

type BranchEntry = ReturnType<SessionManager["getBranch"]>[number];
type TranscriptMessage = Extract<BranchEntry, { type: "message" }>["message"];

/** Where an attempt began: its session's leaf when it launched, and that leaf's position in the session. */
interface AttemptLaunch {
	readonly leafId: string | null;
	/** 0 for an empty session; undefined when the session does not say. */
	readonly leafSeq: number | undefined;
}

function attemptLaunch(manager: SessionManager): AttemptLaunch {
	const leafId = manager.getLeafId();
	if (leafId === null) return { leafId, leafSeq: 0 };
	return { leafId, leafSeq: typeof manager.getEntrySeq === "function" ? manager.getEntrySeq(leafId) : undefined };
}

function assistantTurns(entries: readonly BranchEntry[]): AssistantMessage[] {
	return entries.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
	);
}

/** A turn that ended in neither a model error nor an abort. */
function completedTurn(turn: AssistantMessage): boolean {
	return turn.stopReason !== "error" && turn.stopReason !== "aborted";
}

/**
 * The assistant turns this attempt produced: those on the child's branch after its launch leaf. A forked child's
 * session also carries the parent's history up to the fork point, and none of that is the child's output (#3987). A
 * launch leaf missing from the branch yields nothing rather than the whole inherited transcript.
 *
 * A compaction during the attempt releases from the session's memory everything before its window, the launch leaf
 * among it. The attempt's turns are then the ones held from that window on and, read from the session's store, the
 * ones between its launch and the window, newest first and only as far back as its result depends on: until they
 * hold text and either a turn that completed or a last turn that failed. When the store cannot be read, they are the
 * turns read so far with every one the session holds in memory after the launch, including those a compaction kept
 * from before its window. The result is a promise only when a read is needed.
 */
function turnsSinceLaunch(
	manager: SessionManager,
	launch: AttemptLaunch,
): AssistantMessage[] | Promise<AssistantMessage[]> {
	const branch = manager.getBranch();
	const heldFrom = typeof manager.getHeldTail === "function" ? manager.getHeldTail().fromSeq : 1;
	const { leafSeq } = launch;
	if (
		leafSeq === undefined ||
		leafSeq >= heldFrom ||
		(leafSeq === 0 && heldFrom <= 1) ||
		typeof manager.getEntrySeq !== "function" ||
		typeof manager.readHistory !== "function"
	) {
		const launchIndex = launch.leafId === null ? -1 : branch.findIndex((entry) => entry.id === launch.leafId);
		if (launch.leafId !== null && launchIndex === -1) return [];
		return assistantTurns(branch.slice(launchIndex + 1));
	}
	const seqOf = (entry: BranchEntry) => manager.getEntrySeq(entry.id) ?? 0;
	// Entries before the window that a compaction keeps in memory are on the branch too; the store has those.
	const held = assistantTurns(branch.filter((entry) => seqOf(entry) >= Math.max(heldFrom, leafSeq + 1)));
	let hasText = outputFor(held) !== "";
	let decided = held.at(-1)?.stopReason === "error" || held.some(completedTurn);
	const leaf = branch.at(-1);
	if ((hasText && decided) || leaf === undefined) return held;
	const branchLeafSeq = seqOf(leaf);
	// Runs at once up to its first read: the read covers the session as it is now.
	return (async () => {
		const earlier: { readonly seq: number; readonly turn: AssistantMessage }[] = [];
		try {
			const pages = manager.readHistory({
				branchLeafSeq,
				fromSeq: leafSeq + 1,
				toSeq: heldFrom - 1,
				direction: "backward",
			});
			read: for await (const { items } of pages) {
				for (let index = items.length - 1; index >= 0; index -= 1) {
					const entry = await storedEntry(manager, items[index]!);
					if (entry.type !== "message" || entry.message.role !== "assistant") continue;
					const turn = entry.message;
					if (held.length === 0 && earlier.length === 0 && turn.stopReason === "error") decided = true;
					earlier.push({ seq: items[index]!.seq, turn });
					hasText ||= outputFor([turn]) !== "";
					decided ||= completedTurn(turn);
					if (hasText && decided) break read;
				}
			}
		} catch {
			const known = new Map(earlier.map(({ seq, turn }) => [seq, turn]));
			for (const entry of branch) {
				const seq = seqOf(entry);
				if (seq > leafSeq && seq < heldFrom && entry.type === "message" && entry.message.role === "assistant")
					known.set(seq, entry.message);
			}
			return [...[...known].sort(([left], [right]) => left - right).map(([, turn]) => turn), ...held];
		}
		return [...earlier.reverse().map(({ turn }) => turn), ...held];
	})();
}

/** A history item as its entry, reading an entry too large for a history page from its chunks. */
async function storedEntry(manager: SessionManager, item: SessionHistoryItem): Promise<SessionEntry> {
	if ("entry" in item) return item.entry;
	const chunks: Uint8Array[] = [];
	for await (const chunk of manager.readHistoryChunks(item)) chunks.push(chunk);
	return JSON.parse(Buffer.concat(chunks).toString("utf8")) as SessionEntry;
}

function hasPartialHistory(manager: SessionManager): boolean {
	if (typeof manager.hasFullHistory === "function" && !manager.hasFullHistory()) return true;
	if (typeof manager.getHeldTail === "function" && manager.getHeldTail().fromSeq > 1) return true;
	return false;
}

async function sessionLeafSeq(
	manager: SessionManager,
	leafId: string,
	signal: AbortSignal,
): Promise<number | undefined> {
	if (typeof manager.findEntrySeq === "function") return await manager.findEntrySeq(leafId);
	if (hasPartialHistory(manager)) {
		const store = manager.getSessionStore?.();
		if (store?.findEntrySeq) return store.findEntrySeq(manager.getSessionId(), leafId);
		const options = { direction: "backward" as const, signal };
		if (typeof manager.readHistory === "function" && (!store || (store.readEntrySizes && store.readRange))) {
			const { findInSessionHistory } = await import("@bastani/atomic/storage");
			return findInSessionHistory(
				manager.readHistory(options),
				leafId,
				typeof manager.readHistoryChunks === "function"
					? (item) => manager.readHistoryChunks(item, { signal })
					: undefined,
				signal,
			);
		}
		if (store?.readEntrySizes && store.readRange) {
			const { findInSessionHistory, readSessionHistory, readSessionHistoryChunks } = await import(
				"@bastani/atomic/storage"
			);
			return findInSessionHistory(
				readSessionHistory(store, manager.getSessionId(), options),
				leafId,
				store.readEntryChunk ? (item) => readSessionHistoryChunks(store, item, { signal }) : undefined,
				signal,
			);
		}
		return undefined; // Only the ID is known. A sparse window offset is not a sequence in the archive.
	}
	if (typeof manager.getEntries !== "function") return undefined;
	const entries = manager.getEntries();
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		if (entries[index]?.id === leafId) return index + 1;
	}
	return undefined;
}

/**
 * #5210: final answers children's sessions could not save, by child session id, held until the session is opened again
 * to resume and saves them. Only a storage failure adds one, and each child holds at most its last.
 */
const unsavedAnswers = new Map<string, AssistantMessage>();

/**
 * Saves the final answer the session's last run could not, before the resumed child runs, so it continues after its
 * answer, once. A session whose save did land after all already ends with it and gets no second copy.
 */
async function restoreUnsavedAnswer(manager: SessionManager): Promise<void> {
	const sessionId = manager.getSessionId();
	const answer = unsavedAnswers.get(sessionId);
	if (answer === undefined) return;
	const last = manager.getBranch().findLast((entry) => entry.type === "message");
	if (last?.type !== "message" || JSON.stringify(last.message) !== JSON.stringify(answer))
		await manager.appendMessage(answer);
	unsavedAnswers.delete(sessionId);
}

/** The run's final answer among messages its session could not save: an assistant reply that ended its turn. */
function finalAnswerOf(messages: readonly unknown[]): AssistantMessage | undefined {
	const last = (messages as readonly TranscriptMessage[]).findLast((message) => message.role === "assistant") as
		| AssistantMessage
		| undefined;
	return last?.stopReason === "stop" ? last : undefined;
}

/** Why a child whose session could not save its work failed, naming the storage error (#5210). */
function unsavedWorkCause(error: string, keptAnswer: boolean): string {
	return keptAnswer
		? `The child's final answer could not be saved to its session (${error}). Its answer is kept in its result, but its session file does not hold it.`
		: `The child's session could not save its work (${error}).`;
}

function outputFor(ownTurns: readonly AssistantMessage[]): string {
	return lastNonEmptyAssistantText(ownTurns);
}

/**
 * Why an attempt that settled without a stop failed, or undefined when it did not. It failed when its last own turn
 * ended in a model error, so a model that fails partway through the task never reads as a finished child (#4188), or
 * when it completed no successful assistant turn of its own: every own turn failed, or it ran none (#3987). A child
 * whose last turn succeeded, even a tool-only one with no final text, did not fail. `modelError` is the error that
 * ended its last turn, when one did.
 */
function failedChildCause(
	ownTurns: readonly AssistantMessage[],
): { readonly cause: string; readonly modelError?: string } | undefined {
	const lastTurn = ownTurns.at(-1);
	if (lastTurn?.stopReason === "error") {
		const modelError = lastTurn.errorMessage?.trim() || "the model request failed without an error message";
		return { cause: modelError, modelError };
	}
	if (ownTurns.some(completedTurn)) return undefined;
	const errorMessage = ownTurns.findLast((turn) => turn.errorMessage?.trim())?.errorMessage?.trim();
	return { cause: errorMessage || "Child ended without completing an assistant turn of its own." };
}

/** The `provider/model` id the launch's named model resolves to, or its own spelling without an effort when it does not. */
function namedModelId(spec: ChildSpec): string {
	const named = spec.namedModel ?? "";
	const resolved = spec.resolveCandidateModel?.(named)?.model;
	return resolved ? `${resolved.provider}/${resolved.id}` : splitKnownThinkingSuffix(named).baseModel;
}

/** Why no other model ran in place of a named model, as its failures say. */
const NAMED_MODEL_RULE =
	"No other model was used: a subagent launched on a named model runs only that model and its agent's fallbackModels.";

/**
 * Why a child launched on a named model failed when that model, and every fallback it opted into, failed: the models
 * it ran, the error, and that no other model ran in their place (#4188).
 */
function namedModelFailureCause(
	namedModel: string,
	namedId: string,
	ranModels: readonly string[],
	error: string,
): string {
	// A restored child can continue on a fallback rather than on the model its launch named.
	const startedOnNamed = ranModels.length === 0 || splitKnownThinkingSuffix(ranModels[0]!).baseModel === namedId;
	const subject = startedOnNamed
		? `Model ${namedModel} failed${ranModels.length > 1 ? `, and so did its fallbacks ${ranModels.slice(1).join(", ")}` : ""}`
		: `This child continued on ${ranModels[0]} in place of ${namedModel}; ${ranModels.join(", ")} failed`;
	return [
		`${subject}: ${error}${/[.!?]$/.test(error) ? "" : "."}`,
		NAMED_MODEL_RULE,
		"If the failure is temporary, retry the launch; otherwise launch it on another model.",
	].join(" ");
}

/** Fail a child whose session started on another model than the named one it could not resolve itself (#4188). */
function assertStartedOnNamedModel(namedModel: string, started: Model<Api> | undefined): void {
	const named = splitKnownThinkingSuffix(namedModel).baseModel;
	const startedId = started ? `${started.provider}/${started.id}` : undefined;
	if (started && (named.includes("/") ? startedId === named : started.id === named)) return;
	throw new Error(
		`Model ${namedModel} is not available: it did not resolve to a model this session can run${startedId ? `, and the session would have started on ${startedId} instead` : ""}. ${NAMED_MODEL_RULE}`,
	);
}

/**
 * Fail a child before its session starts on a model it may not run (#4188). Every model but the one the launch named
 * must pass `gate`, the child session's fallback gate with its parent's, at the effort it would run at: a fallback
 * promoted in place of an unavailable named model, a model a restored child continues on, or the model a launch that
 * names none starts on.
 */
function assertStartModelAllowed(input: {
	readonly spec: ChildSpec;
	/** The model the child selected itself, before its parent's session options fill one in. */
	readonly ownModel: Model<Api> | undefined;
	readonly gate: CreateAgentSessionOptions["isFallbackModelAllowed"];
	/** The model the child session starts on. */
	readonly model: Model<Api> | undefined;
	readonly effort: string | undefined;
}): void {
	const { spec, gate, model, effort } = input;
	// A named model the launch could not resolve is checked once its session has picked a model.
	if (!gate || !model || (spec.namedModel !== undefined && input.ownModel === undefined)) return;
	const named = spec.namedModel === undefined ? undefined : spec.resolveCandidateModel?.(spec.namedModel)?.model;
	if (named?.provider === model.provider && named.id === model.id) return;
	if (gate(model, effort)) return;
	throw new Error(
		`Model ${model.provider}/${model.id}${effort ? ` at ${effort} effort` : ""} would run${spec.namedModel ? ` in place of ${spec.namedModel}` : ""}, but the session's fallback policy does not allow it. No other model was used.`,
	);
}

/**
 * Fail a child whose start model is outside the session's `enabledModels` / `--models` scope.
 * Enforced even for named models so a disallowed model can never start.
 */
function assertStartModelInScope(input: {
	readonly model: Model<Api> | undefined;
	readonly allowedModels: readonly string[] | undefined;
	readonly scopedModels: CreateAgentSessionOptions["scopedModels"];
}): void {
	const { model, allowedModels, scopedModels } = input;
	if (!model) return;
	const isAllowed =
		allowedModels !== undefined
			? (id: string) => isModelCandidateAllowed(id, allowedModels)
			: (id: string) =>
					!scopedModels?.length ||
					scopedModels.some((entry) => `${entry.model.provider}/${entry.model.id}` === id);
	const fullId = `${model.provider}/${model.id}`;
	if (isAllowed(fullId)) return;
	throw new Error(`${fullId}: ${modelOutsideScopeReason(model, isAllowed)} No other model was used.`);
}

async function cancelledEnvelope(
	session: AgentSession | undefined,
	spec: ChildSpec,
	stats: AttemptStats,
	ownTurns: readonly AssistantMessage[],
	stop: RunControlStop | undefined,
): Promise<string> {
	const sessionFile = session?.sessionFile ?? spec.sessionManager?.getSessionFile();
	// Only a session the child opened is named: a child that never opened one has none to read.
	const sessionUrl =
		sessionFile === undefined
			? childSessionLocator({
					sessionId: session?.sessionId ?? spec.sessionManager?.getSessionId(),
					// The project a history URL reads the session in is the one its header records.
					cwd: session?.sessionManager?.getHeader?.()?.cwd ?? spec.sessionManager?.getHeader?.()?.cwd ?? spec.cwd,
					parentCwd: spec.parentCwd,
				})
			: undefined;
	return (
		await recoverCancelledChildOutput({
			...(stop === undefined ? {} : { stop }),
			progressPath: spec.progressPath,
			assistantText: outputFor(ownTurns),
			toolCount: stats.toolCalls,
			sessionPath: sessionFile ?? sessionUrl,
			...(sessionUrl === undefined ? {} : { sessionUrl }),
			...(spec.progressArtifactPath ? { progressArtifactPath: spec.progressArtifactPath } : {}),
			...(spec.outputArtifactPath ? { outputArtifactPath: spec.outputArtifactPath } : {}),
		})
	).text;
}

/** Text a resumed child receives as written: never expanded as a prompt template or run as a command. */
const LITERAL_TEXT = { expandPromptTemplates: false } as const;

interface UnsentInput {
	task: string | undefined;
	readonly followUps: string[];
}

/** The task a stop before it is sent hands back: none when it is not prompted or is only a wake's fallback. */
function unsentTask(spec: Pick<ChildSpec, "task" | "skipTaskPrompt" | "resumeTaskFallback">): string | undefined {
	// An empty task is no message: a run its notes or results start has nothing of it to hand back.
	return spec.skipTaskPrompt || spec.resumeTaskFallback || spec.task === "" ? undefined : spec.task;
}

/**
 * Recover what the child's earlier process left unfinished in its session. A child woken onto the turn it was waiting
 * in answers that turn before anything else (#4326), whether it is handed the calls' results or runs the calls again:
 * a delivery its recovery replays waits in its queue for that turn, instead of starting a turn on top of the calls the
 * transcript is still waiting on (#4488).
 */
/** Whether input waits in the session's queue for its next turn, as what its recovery replayed does. */
function hasQueuedInput(session: AgentSession): boolean {
	return (session as { readonly agent?: { hasQueuedMessages?(): boolean } }).agent?.hasQueuedMessages?.() === true;
}

/** The resume note this attempt delivers, if any: see {@link ChildSpec.resumeNote}. */
function resumeNoteToDeliver(
	spec: Pick<ChildSpec, "resumeNote">,
	unreadKinds: ReadonlySet<SubagentResumeNoteKind>,
	stopped: boolean,
	otherInput: boolean,
): SubagentResumeNote | undefined {
	const note = spec.resumeNote;
	if (note === undefined || stopped) return undefined;
	// A wake's note only starts a turn: a turn something else started, or input waiting to start one, such as what its
	// recovery replayed, takes its place (#6161).
	if (note.kind === "wake" && otherInput) return undefined;
	// One its session saved and no turn read yet is read with this turn: another would only repeat it.
	return unreadKinds.has(note.kind) ? undefined : note;
}

async function recoverChildSession(
	session: AgentSession,
	spec: Pick<ChildSpec, "resumeToolResults" | "redispatchDetachedCalls">,
): Promise<void> {
	if (!spec.resumeToolResults?.length && spec.redispatchDetachedCalls !== true) {
		await session.startPendingRecovery("resume");
		return;
	}
	session.pauseQueuedMessages();
	try {
		await session.startPendingRecovery("resume");
	} finally {
		await session.resumeQueuedMessages();
	}
}

/**
 * What a stopped child had queued and not yet read, steering before follow-ups, so its resume delivers it. A child
 * stopped before its prompt ran never read its task either: that comes first, then the follow-ups it was to queue.
 */
function pendingMessagesOf(
	session: AgentSession | undefined,
	unsent: UnsentInput,
	taskLiteral: boolean | undefined,
): { pendingMessages?: readonly string[]; pendingTaskExpands?: true } {
	const queued = session ? [...session.getSteeringMessages(), ...session.getFollowUpMessages()] : [];
	const pending = [...(unsent.task === undefined ? [] : [unsent.task]), ...queued, ...unsent.followUps];
	if (pending.length === 0) return {};
	// Only an original task it never read keeps a fresh launch's handling; everything else is delivered as written.
	return {
		pendingMessages: pending,
		...(unsent.task !== undefined && !taskLiteral ? { pendingTaskExpands: true } : {}),
	};
}

function attemptStatus(termination: TerminationCauseName | undefined): "ok" | "error" | "interrupted" {
	if (termination === "interrupt" || termination === PARENT_CANCEL_CAUSE) return "interrupted";
	if (termination) return "error";
	return "ok";
}

function boundedEnvelope(output: string, artifactPath?: string, maxOutput?: MaxOutputConfig): string {
	const config = { ...DEFAULT_MAX_OUTPUT, ...maxOutput };
	const result = truncateOutput(output, config, artifactPath);
	return result.truncated && artifactPath ? `${result.text}\n\nFull output: ${artifactPath}` : result.text;
}

function canonicalArtifactPaths(artifactsDir: string, childPath: string): ArtifactPaths {
	const prefix = childPath.replaceAll("/", "_");
	return {
		inputPath: join(artifactsDir, `${prefix}_input.md`),
		outputPath: join(artifactsDir, `${prefix}_output.md`),
		jsonlPath: join(artifactsDir, `${prefix}.jsonl`),
		metadataPath: join(artifactsDir, `${prefix}_meta.json`),
	};
}

function validatePath(pathValue: string): void {
	if (
		!pathValue ||
		pathValue.startsWith("/") ||
		pathValue.includes("\\") ||
		pathValue.split("/").some((part) => !part || part === "." || part === "..")
	) {
		throw new Error("child path is outside the trusted session root");
	}
}

function trustedSessionRoot(parent: ParentContext, requestedRoot?: string): string {
	validatePath(parent.path);
	const root = resolve(requestedRoot ?? join(process.cwd(), ".atomic", "subagents"));
	const child = resolve(root, ...parent.path.split("/"));
	if (!isPathInside(root, child)) throw new Error("subagent session root escapes trusted root");
	return root;
}

function sessionDirectory(root: string, pathValue: string): string {
	validatePath(pathValue);
	const directory = resolve(root, ...pathValue.split("/"));
	if (!isPathInside(root, directory)) throw new Error("child session path escapes trusted root");
	return directory;
}

function safeArgsPreview(args: unknown): string {
	if (args === undefined) return "";
	try {
		const text = typeof args === "string" ? args : JSON.stringify(args);
		return text.length > 200 ? `${sliceHead(text, 200)}…` : text;
	} catch {
		return "";
	}
}

/**
 * How a child session event should publish {@link AgentProgress} to the host UI.
 *
 * - `force` — the event changed progress the live widget shows; bypass the throttle.
 * - `throttled` — worth publishing, but subject to the 400 ms throttle.
 * - `none` — carries nothing the widget shows; do not publish.
 *
 * `none` is the important case. Foreground subagent results render into chat
 * scrollback, which can sit above pi-tui's viewport fold. Every publish rewrites
 * `durationMs`/`lastActivityAt` and repaints the widget, and a repaint of a row
 * above the fold makes `TUI.doRender()` take its `firstChanged < viewportTop`
 * branch, which issues a full redraw that writes `\x1b[2J\x1b[H\x1b[3J` — clearing
 * the user's scrollback and snapping the terminal to the bottom. A catch-all
 * publish therefore destroyed the scrollback ~2.5x/s for the whole run, because
 * `AgentSessionEvent` includes high-frequency traffic (`message_update` streaming
 * deltas, `tool_execution_update`, `entry_appended`) that the widget never shows.
 * Keep this table narrow: add an event only when the widget renders something the
 * event changed.
 */
export type ProgressEmission = "force" | "throttled" | "none";

/** A child transcript's compaction status: the session's reason while it compacts, and none otherwise. */
export function compactionReasonReader<Reason>(session: {
	readonly isCompacting: boolean;
	readonly compactionReason?: Reason;
}): () => Reason | undefined {
	return () => (session.isCompacting ? session.compactionReason : undefined);
}

export function progressEmissionFor(eventType: AgentSessionEvent["type"]): ProgressEmission {
	switch (eventType) {
		case "agent_start":
		case "tool_execution_start":
		case "tool_execution_end":
			return "force";
		case "message_end":
			return "throttled";
		default:
			return "none";
	}
}

interface EventLog {
	append(event: AgentSessionEvent): void;
	flush(): Promise<void>;
}

function createEventLog(pathValue: string): EventLog {
	let pending: string[] = [];
	let stopped = false;
	let draining: Promise<void> | undefined;
	const write = async (lines: readonly string[]): Promise<void> => {
		if (!lines.some((line) => Buffer.byteLength(line, "utf8") <= DEFAULT_MAX_JSONL_BYTES)) return;
		await mkdir(dirname(pathValue), { recursive: true });
		const handle = await open(pathValue, "a");
		try {
			let size = (await handle.stat()).size;
			let chunk = "";
			for (const line of lines) {
				const bytes = Buffer.byteLength(line, "utf8");
				if (size + bytes > DEFAULT_MAX_JSONL_BYTES) continue;
				size += bytes;
				chunk += line;
			}
			if (!chunk) return;
			await handle.writeFile(chunk, "utf8");
		} finally {
			await handle.close();
		}
	};
	const drain = async (): Promise<void> => {
		while (pending.length > 0 && !stopped) {
			const lines = pending;
			pending = [];
			try {
				await write(lines);
			} catch {
				stopped = true;
				pending = [];
			}
		}
		draining = undefined;
	};
	return {
		append(event) {
			if (stopped) return;
			try {
				pending.push(`${JSON.stringify(event)}\n`);
			} catch {
				stopped = true;
				return;
			}
			draining ??= drain();
		},
		flush: () => draining ?? Promise.resolve(),
	};
}

const runHistoryAppends = new Map<string, Promise<void>>();

function appendRunHistory(file: string, line: string, ready: Promise<void>): Promise<void> {
	void ready.catch(() => undefined);
	const appended = (runHistoryAppends.get(file) ?? Promise.resolve())
		.then(() => ready)
		.then(() => appendFile(file, line, "utf8"));
	const settled = appended.catch(() => undefined);
	runHistoryAppends.set(file, settled);
	void settled.then(() => {
		if (runHistoryAppends.get(file) === settled) runHistoryAppends.delete(file);
	});
	return appended;
}

interface AdmittedChildInput {
	readonly identity: ChildIdentity;
	readonly spec: ChildSpec;
	readonly policy: ChildPolicy;
	readonly sessionDir: string;
	readonly sessionManager?: SessionManager;
	readonly control: SubagentControlRuntime;
}

export class AdmittedChild {
	readonly identity: ChildIdentity;
	readonly spec: ChildSpec;
	readonly policy: ChildPolicy;
	readonly sessionDir: string;
	readonly sessionManager?: SessionManager;
	readonly control: SubagentControlRuntime;

	private constructor(input: {
		identity: ChildIdentity;
		spec: ChildSpec;
		policy: ChildPolicy;
		sessionDir: string;
		sessionManager?: SessionManager;
		control: SubagentControlRuntime;
	}) {
		this.identity = input.identity;
		this.spec = input.spec;
		this.policy = input.policy;
		this.sessionDir = input.sessionDir;
		this.sessionManager = input.sessionManager;
		this.control = input.control;
	}

	static create(input: AdmittedChildInput): AdmittedChild {
		const limit = input.policy.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH;
		if (input.identity.depth > limit) throw new Error(`child depth exceeds maximum ${limit}`);
		validatePath(input.identity.path);
		return new AdmittedChild(input);
	}
}

export interface ChildRuntimeMetadata {
	model?: string;
	thinking?: string;
	requestedModel?: string;
}

export interface RunningAttempt {
	readonly id: number;
	readonly child: AdmittedChild;
	readonly candidate: ModelCandidate;
	readonly startedAt: number;
	currentModel?: string;
	currentThinking?: string;
	status: "running" | ChildStatus;
	promise: Promise<AttemptOutcome>;
	terminate?: (cause: TerminationCauseName) => Promise<void>;
	attemptToken?: number;
}

export class SubagentControlRuntime {
	readonly native: SubagentControl;
	readonly parent: ParentIdentity;
	readonly sessionRoot: string;
	private readonly runningAttempts = new Map<number, RunningAttempt>();
	private readonly attemptTokens = new Map<string, number>();
	private readonly attemptTerminators = new Map<string, (cause: TerminationCauseName) => Promise<void>>();
	private readonly delivered = new Set<string>();
	/** What each delivered child's result says, without its output: a finished run keeps no child's output (#5186). */
	private readonly deliveredEnvelopes = new Map<string, DeliveredResult>();
	private readonly killedChildren = new Set<string>();
	/** The child id (`<runId>:<index>`) run control knows each admitted child path by. */
	private readonly childIds = new Map<string, string>();
	/**
	 * Admitted paths of starts that ran out of their budget and were retried under a new path: the retry is the child,
	 * and status lists it alone. Mirrors the native registry, which keeps every path for the control's lifetime.
	 */
	private readonly superseded = new Set<string>();
	private nextAttemptId = 1;

	constructor(parent: ParentContext, sessionRoot?: string, runningCapacity?: number) {
		this.parent = parentIdentity(parent);
		this.sessionRoot = trustedSessionRoot(this.parent, sessionRoot);
		this.native = new SubagentControl(this.parent.path, runningCapacity);
	}

	childIdOf(pathValue: string): string | undefined {
		return this.childIds.get(pathValue);
	}

	/** What this control keeps per child, by kind; counted by tests and the benchmark. */
	registrySizes(): Readonly<Record<string, number>> {
		return {
			controlRunning: this.runningAttempts.size,
			controlTokens: this.attemptTokens.size,
			controlTerminators: this.attemptTerminators.size,
			controlDelivered: this.delivered.size,
			controlEnvelopes: this.deliveredEnvelopes.size,
			controlKilled: this.killedChildren.size,
			controlChildIds: this.childIds.size,
		};
	}

	/** The latest admitted path of a child id; a resumed child is admitted again under a new path. */
	pathOfChildId(childId: string): string | undefined {
		let latest: string | undefined;
		for (const [pathValue, id] of this.childIds) if (id === childId) latest = pathValue;
		return latest;
	}

	/** A stalled start of a child is retried under a new path: the stalled one is no longer the child. */
	supersedeStalledStart(pathValue: string): void {
		this.forgetReleasedChild(pathValue);
		this.superseded.add(pathValue);
	}

	forgetReleasedChild(pathValue: string): void {
		this.childIds.delete(pathValue);
		this.delivered.delete(pathValue);
		this.deliveredEnvelopes.delete(pathValue);
		this.killedChildren.delete(pathValue);
	}

	holdsNothing(): boolean {
		return Object.values(this.registrySizes()).every((size) => size === 0);
	}

	/** No attempt of this run is in flight and none of its children is pending, running or continued. */
	isFinished(): boolean {
		if (this.runningAttempts.size > 0 || this.attemptTerminators.size > 0) return false;
		return this.native
			.listChildren()
			.every((child) => child.status !== "pending" && child.status !== "running" && child.status !== "continued");
	}

	registerAgents(agents: readonly AgentConfig[]): void {
		for (const agent of agents) this.native.registerAgent(agent.name);
	}

	async admitChildSession(spec: ChildSpec, parent: ParentContext = this.parent): Promise<AdmittedResult> {
		return this.admitCheckedChildSession(spec, await checkLaunchCwd(spec.cwd), parent);
	}

	admitCheckedChildSession(spec: ChildSpec, cwd: CwdVerdict, parent: ParentContext = this.parent): AdmittedResult {
		if (cwd.state !== "directory") {
			return {
				refusal: {
					kind: "invalidCwd",
					reason: `cwd is not a directory: ${spec.cwd}`,
				},
			};
		}
		const maxDepth = parent.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH;
		const native = this.native.admitChildSession(
			{ taskName: spec.taskName, agentName: spec.agent.name, cwd: spec.cwd },
			{ path: parent.path, depth: parent.depth, maxDepth },
		);
		if (!native.child) return refusal(native);
		const identity = native.child;
		if (spec.childId !== undefined) this.childIds.set(identity.path, spec.childId);
		const childModePolicy = resolveChildModePolicy(spec, identity.depth, maxDepth);
		const sessionDir = spec.sessionManager?.getSessionDir() || sessionDirectory(this.sessionRoot, identity.path);
		return {
			admitted: AdmittedChild.create({
				identity,
				spec,
				policy: {
					...childModePolicy,
					cwd: spec.cwd,
					tools: spec.tools ?? spec.agent.tools,
					excludedTools: spec.excludedTools,
					mcpDirectTools: spec.mcpDirectTools ?? spec.agent.mcpDirectTools,
					skills: [...(spec.skills ?? spec.agent.skills ?? [])],
					customTools: spec.customTools,
					model: spec.model,
					thinkingLevel: spec.thinkingLevel ?? (spec.agent.thinking as ChildPolicy["thinkingLevel"]),
					intercomGroup: parent.intercomGroup,
					intercom: spec.intercom,
					depth: identity.depth,
				},
				sessionDir,
				sessionManager: spec.sessionManager,
				control: this,
			}),
		};
	}

	async runChildAttempt(
		admitted: AdmittedChild,
		candidate: ModelCandidate,
		signals: AttemptSignals,
		onModelChange: ((model: string | undefined, thinking?: string) => void) | undefined,
		taskHooks?: Pick<
			TaskExecutionHooks,
			| "ownerSessionId"
			| "reportActivity"
			| "bindTranscript"
			| "bindChildSession"
			| "bindChildLaunch"
			| "toolResultsSaved"
			| "noticesSaved"
			| "reportTurnPaused"
			| "setExtensionStatus"
			| "clearExtensionStatuses"
		>,
		onCleanup?: (cleanup: Promise<Cleanup>) => void,
	): Promise<AttemptOutcome> {
		let disposal: Promise<SessionDisposal> | undefined;
		let opened: SessionManager | undefined;
		const attempted = await this.attemptChild(
			admitted,
			candidate,
			signals,
			onModelChange,
			taskHooks,
			(disposing) => {
				disposal = disposing;
				onCleanup?.(disposing.then(({ cleanup }) => cleanup));
			},
			(manager) => {
				opened = manager;
			},
		);
		const sessionCwd = opened?.getHeader?.()?.cwd;
		const outcome: AttemptOutcome = {
			...attempted,
			...(sessionCwd === undefined ? {} : { sessionCwd }),
		};
		if (onCleanup || disposal === undefined) return outcome;
		if (outcome.status === "error" && outcome.startError && isSessionStartTimeoutError(outcome.startError)) {
			const timeout: SessionStartError & { cleanupCause?: unknown } = outcome.startError;
			void disposal.then(({ cleanup, error }) => {
				if (cleanup.kind === "failed") timeout.cleanupCause = error;
			});
			return outcome;
		}
		const { cleanup, error } = await disposal;
		return cleanup.kind === "failed" ? { ...outcome, cleanupCause: error } : outcome;
	}

	private async attemptChild(
		admitted: AdmittedChild,
		candidate: ModelCandidate,
		signals: AttemptSignals,
		onModelChange: ((model: string | undefined, thinking?: string) => void) | undefined,
		taskHooks:
			| Pick<
					TaskExecutionHooks,
					| "ownerSessionId"
					| "reportActivity"
					| "bindTranscript"
					| "bindChildSession"
					| "bindChildLaunch"
					| "toolResultsSaved"
					| "noticesSaved"
					| "reportTurnPaused"
					| "setExtensionStatus"
					| "clearExtensionStatuses"
			  >
			| undefined,
		onDisposal: (disposal: Promise<SessionDisposal>) => void,
		onSessionOpened?: (manager: SessionManager) => void,
	): Promise<AttemptOutcome> {
		const elapsedSpan = admitted.spec.elapsedSpan ?? { dispatchedAt: Date.now() };
		const candidateModelId = modelIdForCandidate(candidate, admitted.policy.model);
		const configuredThinking = candidate.thinkingLevel ?? admitted.policy.thinkingLevel;
		let effectiveModelId = candidateModelId;
		let effectiveThinking = initialThinkingForAttempt(candidateModelId, configuredThinking);
		let transcriptManager: SessionManager | undefined;
		let finalStats: AttemptStats | undefined;
		let dedicatedLoader: DefaultResourceLoader | undefined;
		let preparingHandle:
			| Promise<{ readonly resourceLoader: DefaultResourceLoader } | { readonly error: unknown }>
			| undefined;

		let openedThroughId: string | null = null;
		let releasedAttempt = false;
		let unsavedAnswer: SessionEntry | undefined;
		// Open while this attempt's session lives: a status a disposed session writes late is not the task's.
		let statusesOpen = true;
		let stopHeldPromptAttention: (() => void) | undefined;
		let attemptedModels: string[] = candidateModelId ? [candidateModelId] : [];
		// Background receipts can precede capacity acquisition and session loading. Publish
		// only the concrete selection handed to createAgentSession, not a requested ID
		// or an arbitrary parent model. Session and fallback reports remain authoritative.
		const selectedModel = candidate.model ?? admitted.policy.model;
		if (selectedModel)
			taskHooks?.reportActivity({
				reportId: `${randomUUID()}:admission-model`,
				change: {
					kind: "model",
					model: `${selectedModel.provider}/${selectedModel.id}`,
					thinking:
						configuredThinking === undefined ? undefined : clampThinkingLevel(selectedModel, configuredThinking),
				},
			});
		let guard: NativeExecutionGuardResult;
		let retryDelayMs = CAPACITY_RETRY_INITIAL_DELAY_MS;
		for (;;) {
			guard = this.native.beginChildAttempt(admitted.identity.path);
			if (guard.token || guard.refusal?.kind !== "capacityExhausted") break;
			let killed = false;
			const waitResult = await waitForExecutionCapacity(retryDelayMs, signals, (result) => {
				// Snapshot at signal delivery, before a later kill or parent abort can change classification.
				killed =
					this.killedChildren.has(admitted.identity.path) ||
					(result === PARENT_CANCEL_CAUSE && !!taskHooks && signals.abort.reason === "user");
			});
			if (waitResult !== "retry") {
				const stats = { ...EMPTY_STATS, sessionId: admitted.identity.path };
				if (waitResult === "interrupt" || waitResult === PARENT_CANCEL_CAUSE) {
					if (killed) this.killedChildren.add(admitted.identity.path);
					else this.killedChildren.delete(admitted.identity.path);
					this.native.publishChildStatus(admitted.identity.path, nativeStatus("interrupted"));
					return {
						status: killed ? "killed" : "interrupted",
						...(waitResult === PARENT_CANCEL_CAUSE && !killed
							? {
									cause: PARENT_CANCEL_CAUSE,
									...pendingMessagesOf(
										undefined,
										{
											task: unsentTask(admitted.spec),
											followUps: [...(admitted.spec.resumeFollowUps ?? [])],
										},
										admitted.spec.resumeTaskLiteral,
									),
								}
							: {}),
						stats,
						path: admitted.identity.path,
						envelope: killed
							? "Killed. This child cannot be resumed."
							: waitResult === PARENT_CANCEL_CAUSE
								? await cancelledEnvelope(
										undefined,
										admitted.spec,
										stats,
										[],
										runControlStopOf(signals.abort.reason, !!taskHooks),
									)
								: INTERRUPTED_ENVELOPE,
						...(effectiveModelId === undefined ? {} : { model: effectiveModelId }),
						...(effectiveThinking === undefined ? {} : { thinking: effectiveThinking }),
					};
				}
				this.native.publishChildStatus(admitted.identity.path, nativeStatus("error"));
				return {
					status: "error",
					cause: waitResult,
					stats,
					path: admitted.identity.path,
					envelope: boundedEnvelope(waitResult),
					...(effectiveModelId === undefined ? {} : { model: effectiveModelId }),
					...(effectiveThinking === undefined ? {} : { thinking: effectiveThinking }),
				};
			}
			retryDelayMs = Math.min(retryDelayMs * 2, CAPACITY_RETRY_MAX_DELAY_MS);
		}
		if (!guard.token) {
			const reason = guard.refusal?.reason ?? "child execution was refused";
			const stats = { ...EMPTY_STATS, sessionId: admitted.identity.path };
			this.native.publishChildStatus(admitted.identity.path, nativeStatus("error"));
			return {
				status: "error",
				cause: reason,
				stats,
				path: admitted.identity.path,
				envelope: boundedEnvelope(reason),
				...(effectiveModelId === undefined ? {} : { model: effectiveModelId }),
				...(effectiveThinking === undefined ? {} : { thinking: effectiveThinking }),
			};
		}
		const token = guard.token;
		this.attemptTokens.set(admitted.identity.path, token);
		let session: AgentSession | undefined;
		/** A child restored paused counts as paused from its start, before its session holds its queue. */
		let restoringPaused = admitted.spec.resumePaused === true;
		let parentCommandTaskOwner: ChildCommandTaskOwner | undefined;
		// Assistant turns this attempt produced; a forked child's inherited history is never among them.
		let ownTurns: () => AssistantMessage[] | Promise<AssistantMessage[]> = () => [];
		const executionEnded = new AbortController();
		const turnDrainedListeners = new Set<() => void>();

		let termination: TerminationCauseName | undefined;
		let interruptedTurnSettlement: Promise<void> | undefined;
		// Until the session has its task, a turn that settles leaves message admission open for it (#5224).
		let taskPending = true;
		// The task and resume follow-ups the session has not been given yet; a stop before then keeps them for resume.
		const unsent: UnsentInput = {
			task: unsentTask(admitted.spec),
			followUps: [...(admitted.spec.resumeFollowUps ?? [])],
		};
		let terminating: Promise<void> | undefined;
		let terminationWasKill = false;
		let unsubscribe: (() => void) | undefined;
		let eventLog: EventLog | undefined;
		let startReport: AttemptStartReport = {};
		let retryableStart = false;
		let finalProgress: AgentProgress | undefined;
		const terminate = async (cause: TerminationCauseName): Promise<void> => {
			if (terminating) {
				if (!terminationWasKill) this.killedChildren.delete(admitted.identity.path);
				return terminating;
			}
			if (taskHooks && cause === "abort" && signals.abort.reason === "user")
				this.killedChildren.add(admitted.identity.path);
			// Preserve the first termination's classification across late kill requests.
			terminationWasKill = this.killedChildren.has(admitted.identity.path);
			termination = cause;
			terminating = (async () => {
				try {
					await session?.abort();
				} finally {
					try {
						await this.native.terminateChildAttempt(token, nativeCause(cause));
					} catch {
						// The attempt may have completed between signal delivery and termination.
					}
				}
			})();
			return terminating;
		};
		this.attemptTerminators.set(admitted.identity.path, terminate);
		const abortListener = () => void terminate("abort");
		const interruptListener = () => void terminate("interrupt");
		signals.abort.addEventListener("abort", abortListener, { once: true });
		signals.interrupt.addEventListener("abort", interruptListener, {
			once: true,
		});
		// A child whose session is not up, and its task dispatched, within its start budget fails, instead of staying
		// running with no session. A resumed child's budget ends once its session is up: its recovery runs turns.
		const startBudget = new SessionStartBudget(
			`subagent ${admitted.identity.path}`,
			admitted.spec.sessionStartTimeoutMs ?? SUBAGENT_SESSION_START_TIMEOUT_MS,
			"opening-session",
			admitted.spec.onStartProgress,
		);
		// What a start that ran out of its budget still holds: work that settles late, and the session it brings up.
		const abandoned: Promise<unknown>[] = [];
		const released = Promise.withResolvers<void>();
		/** Settle with `work`, or fail once the start budget runs out; a result that arrives later is `abandon`ed. */
		const beforeStartDeadline = <T>(work: Promise<T>, abandon?: (late: T) => unknown): Promise<T> =>
			new Promise<T>((resolve, reject) => {
				const expire = () => {
					abandoned.push(
						work.then(
							(late) => abandon?.(late),
							() => undefined,
						),
					);
					reject(startBudget.signal.reason);
				};
				if (startBudget.signal.aborted) return expire();
				startBudget.signal.addEventListener("abort", expire, { once: true });
				work.then(
					(value) => {
						startBudget.signal.removeEventListener("abort", expire);
						resolve(value);
					},
					(error: unknown) => {
						startBudget.signal.removeEventListener("abort", expire);
						reject(error);
					},
				);
			});
		try {
			const canReopenFromStore =
				admitted.sessionManager instanceof SessionManager &&
				typeof admitted.sessionManager.getSessionStore === "function" &&
				typeof admitted.sessionManager.getEntrySeq === typeof SessionManager.prototype.getEntrySeq;
			const openOptions =
				typeof SessionManager.prototype.getEntrySeq === "function" ? ({ history: "tail" } as const) : undefined;
			// The first attempt starts on the session its launcher handed over, a fork it just created or a resumed session
			// it just reopened, instead of reading the same history back from the store (#7133). A later attempt of the
			// child reopens it: the earlier attempt wrote to the session through its own copy.
			const handed = admitted.sessionManager;
			const adoptHanded =
				canReopenFromStore &&
				handed !== undefined &&
				!adoptedHandedSessions.has(handed) &&
				resolve(handed.getCwd()) === resolve(admitted.policy.cwd);
			if (adoptHanded) adoptedHandedSessions.add(handed);
			// A session it opens, or creates in its parent's store, needs no directory; only a session file of its own does.
			const opening = admitted.sessionManager
				? canReopenFromStore && !adoptHanded
					? SessionManager.open(
							admitted.sessionManager.getSessionStore(),
							admitted.sessionManager.getSessionId(),
							admitted.policy.cwd,
							openOptions,
						)
					: Promise.resolve(admitted.sessionManager)
				: admitted.spec.sessionStore
					? SessionManager.create(admitted.spec.sessionStore, admitted.policy.cwd, { internal: true })
					: mkdir(admitted.sessionDir, { recursive: true }).then(() =>
							SessionManager.create(admitted.policy.cwd, admitted.sessionDir),
						);
			// The fallback gate and model scope the child session gets, its own with its parent's, to check the model it starts on.
			let startGate: CreateAgentSessionOptions["isFallbackModelAllowed"];
			let startScopedModels: CreateAgentSessionOptions["scopedModels"];
			const startSignal = AbortSignal.any([signals.abort, signals.interrupt, startBudget.signal]);
			const prepareChildSession = async () => {
				const specAllowedModels = admitted.spec.allowedModels;
				const specScopeGate =
					specAllowedModels === undefined
						? undefined
						: (model: Model<Api>) => isModelCandidateAllowed(`${model.provider}/${model.id}`, specAllowedModels);
				const specGate = admitted.spec.isFallbackModelAllowed;
				const composedSpecGate: CreateAgentSessionOptions["isFallbackModelAllowed"] =
					specGate && specScopeGate
						? (model, effort) => specGate(model, effort) && specScopeGate(model)
						: (specGate ?? specScopeGate);
				const childOptions: CreateAgentSessionOptions = {
					cwd: admitted.policy.cwd,
					...((candidate.model ?? admitted.policy.model)
						? { model: candidate.model ?? admitted.policy.model }
						: {}),
					...((candidate.thinkingLevel ?? admitted.policy.thinkingLevel)
						? { thinkingLevel: candidate.thinkingLevel ?? admitted.policy.thinkingLevel }
						: {}),
					...(admitted.spec.fallbackModels !== undefined
						? { fallbackModels: [...admitted.spec.fallbackModels] }
						: {}),
					isFallbackModelAllowed: composedSpecGate,
					tools: admitted.policy.tools ? [...admitted.policy.tools] : undefined,
					excludedTools: admitted.policy.excludedTools ? [...admitted.policy.excludedTools] : undefined,
				};
				const resolveOptions = admitted.spec.parent?.getChildSessionOptions;
				const inherited =
					(await resolveOptions?.(childOptions, admitted.policy.mcpDirectTools, startSignal)) ?? childOptions;
				parentCommandTaskOwner = inherited.parentCommandTaskOwner;
				// The child has no UI of its own; its extensions' status writes belong to its task's pages,
				// never to the parent's footer.
				const extensionBindings: CreateAgentSessionOptions["extensionBindings"] = taskHooks?.setExtensionStatus
					? {
							...inherited.extensionBindings,
							onStatus: (statusKey, text) => {
								if (statusesOpen) taskHooks.setExtensionStatus?.(statusKey, text);
							},
						}
					: inherited.extensionBindings;
				const agentDir = inherited.agentDir ?? getAgentDir();
				const { settingsManager, projectTrustWarning } = await childFolderSettings({
					parentSettings:
						inherited.settingsManager ?? (await SettingsManager.createAsync(admitted.policy.cwd, agentDir)),
					parentCwd: admitted.spec.parentCwd ?? admitted.policy.cwd,
					cwd: admitted.policy.cwd,
					agentDir,
					worktreeSource: admitted.spec.worktreeSource,
				});
				// An explicit effort runs exactly on each model that supports it, the child's and every one its fallback
				// chain can switch to, and at that model's default level on one that does not; never another level. The
				// model the child starts on keeps its own `:effort`, as when it is a fallback launch moved up to. A
				// fallback's own `:word` that names no level runs that model at its default level either way.
				const requested = admitted.spec.requestedThinking;
				const startSuffix = splitKnownThinkingSuffix(candidate.modelId ?? "").thinkingSuffix.slice(1);
				const startEffort = THINKING_LEVELS.find((level) => level === startSuffix) ?? requested;
				const explicit = requested !== undefined && startEffort !== undefined;
				const fallbackEntries = inherited.fallbackModels ?? settingsManager.getFallbackModels() ?? [];
				const pinnedFallbacks = fallbackEntries.map((entry) =>
					pinFallbackEffort(entry, requested, settingsManager, admitted.spec.resolveCandidateModel),
				);
				const explicitEffort: Pick<CreateAgentSessionOptions, "thinkingLevel" | "fallbackModels"> = {
					...(explicit && inherited.model
						? { thinkingLevel: explicitEffortFor(inherited.model, startEffort, settingsManager) }
						: {}),
					...(explicit || pinnedFallbacks.some((entry, index) => entry !== fallbackEntries[index])
						? { fallbackModels: pinnedFallbacks }
						: {}),
				};
				// Checked against the gate and scope the child session gets, the parent's included, at the effort it starts at;
				// once more after the session picked its default effort, when the launch chose none.
				startGate = inherited.isFallbackModelAllowed;
				startScopedModels = inherited.scopedModels;
				assertStartModelInScope({
					model: inherited.model,
					allowedModels: admitted.spec.allowedModels,
					scopedModels: inherited.scopedModels,
				});
				assertStartModelAllowed({
					spec: admitted.spec,
					ownModel: candidate.model ?? admitted.policy.model,
					gate: inherited.isFallbackModelAllowed,
					model: inherited.model,
					effort: explicitEffort.thinkingLevel ?? inherited.thinkingLevel,
				});
				const resourceLoader = new DefaultResourceLoader(
					inProcessChildResourceLoaderOptions({
						cwd: admitted.policy.cwd,
						agentDir,
						settingsManager,
						agent: admitted.spec.agent,
						builtins: inherited.builtins,
						resourceLoaderInheritanceSnapshot: admitted.spec.parent?.resourceLoaderInheritanceSnapshot,
					}),
				);
				dedicatedLoader = resourceLoader;
				// Its resources load while its session opens: neither waits on the other.
				const reloaded = resourceLoader.reload({ useLoadedSettings: true }).then(
					() => undefined,
					(error: unknown) => ({ error }),
				);
				return {
					inherited,
					extensionBindings,
					settingsManager,
					projectTrustWarning,
					explicitEffort,
					resourceLoader,
					reloaded,
				};
			};
			const preparing:
				| Promise<Awaited<ReturnType<typeof prepareChildSession>> | { readonly error: unknown }>
				| undefined = admitted.spec.testSession
				? undefined
				: prepareChildSession().catch((error: unknown) => ({ error }));
			preparingHandle = preparing;
			const sessionManager = await beforeStartDeadline(opening);
			// #5210: a child resumed in this process continues after the final answer its last run could not save.
			await beforeStartDeadline(restoreUnsavedAnswer(sessionManager));
			transcriptManager = sessionManager;
			onSessionOpened?.(sessionManager);
			openedThroughId = sessionManager.getEntries().at(-1)?.id ?? null;
			taskHooks?.bindTranscript?.(sessionManager);
			const childSession = {
				sessionId: sessionManager.getSessionId(),
				sessionFile: sessionManager.getSessionFile(),
			};
			taskHooks?.bindChildSession?.(childSession);
			admitted.spec.onChildSession?.(childSession);
			if (taskHooks !== undefined)
				stopHeldPromptAttention = watchHeldPromptAttention(
					childSession.sessionId,
					(report) => taskHooks.reportActivity(report),
					taskHooks.ownerSessionId,
				);
			const launch = attemptLaunch(sessionManager);
			ownTurns = () => turnsSinceLaunch(sessionManager, launch);
			let created: { session: AgentSession };
			const prepared = preparing === undefined ? undefined : await beforeStartDeadline(preparing);
			if (prepared === undefined) {
				created = { session: createTestSession(sessionManager, admitted.spec) };
			} else {
				if ("error" in prepared) throw prepared.error;
				const {
					inherited,
					extensionBindings,
					settingsManager,
					projectTrustWarning,
					explicitEffort,
					resourceLoader,
				} = prepared;
				if (projectTrustWarning !== undefined) startReport = { projectTrustWarning };
				startBudget.enter("loading-resources");
				const reloadFailure = await beforeStartDeadline(prepared.reloaded);
				if (reloadFailure) throw reloadFailure.error;
				const selectedSkills = await resolveSkillsFromCatalog(
					[...admitted.policy.skills],
					resourceLoader.getSkillCatalog(),
					admitted.policy.cwd,
				);
				startReport = {
					...startReport,
					...(selectedSkills.resolved.length > 0
						? { skills: selectedSkills.resolved.map((skill) => skill.name) }
						: {}),
					...(selectedSkills.missing.length > 0
						? { skillsWarning: `Skills not found: ${selectedSkills.missing.join(", ")}` }
						: {}),
				};
				if (selectedSkills.missing.some(isSubagentOrchestrationSkillSelector)) {
					throw new Error("Skills not found: subagent");
				}
				const skillInjection = buildSkillInjection(selectedSkills.resolved);
				const parentSessionId = forkedParentSessionId(sessionManager);
				const forked =
					parentSessionId === undefined ? undefined : forkedChildTools(inherited.tools, inherited.parentToolNames);
				// The parent resolves role modifiers against its live tools after admission.
				const childPolicy = resolveChildModePolicy(
					admitted.spec,
					admitted.policy.depth,
					admitted.policy.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH,
					inherited,
				);
				const promptBehavior = createInProcessChildPromptBehavior(
					childPolicy,
					skillInjection,
					parentSessionId === undefined
						? undefined
						: { parentSessionId, parentHiddenTools: inherited.parentHiddenTools },
				);
				startBudget.enter("creating-session");
				const creatingSession = createAgentSession({
					...inherited,
					...(forked ? { tools: forked.tools } : {}),
					...explicitEffort,
					extensionBindings,
					customTools: admitted.policy.customTools ?? inherited.customTools,
					resourceLoader,
					resourceAdmissionSignal: startSignal,
					onResourceAdmissionWait: (waiting) => startBudget.admissionWait(waiting),
					subagentPolicy: {
						...admitted.policy,
						...childPolicy,
						...(forked?.codemodeRoutingOnly ? { codemodeRoutingOnly: true } : {}),
						executionEnded: executionEnded.signal,
						onTurnDrained: () => {
							for (const listener of turnDrainedListeners) listener();
						},
						taskPending: () => taskPending,
						// Intercom acknowledges a message to a paused child as held; a restored one is from its start.
						turnPaused: () => restoringPaused || session?.turnPaused === true,
						// Intercom registers the child before its first turn, inside this start's budget.
						// Keep child-local startBudget.signal (never AbortSignal.any over parent signals) so a finished
						// child's session and timers are never retained by long-lived owner signals (#5186).
						startup: {
							signal: startBudget.signal,
							enterStep: (step) => startBudget.enter(step),
							firstTurnPending: () => startBudget.active && startBudget.currentStep !== "dispatching-task",
						},
						...(!childAllowsIntercom(inherited) ? { intercom: undefined, intercomGroup: undefined } : {}),
					},
					settingsManager,
					sessionManager,
					...promptBehavior,
				});
				// Observe abort/interrupt only while createAgentSession is in flight and remove both listeners on settle
				// so closing the owning session during child startup never stalls shutdown and leaves zero retained listeners.
				const createSessionWithAbort = new Promise<{ session: AgentSession }>((resolve, reject) => {
					const cleanup = () => {
						signals.abort.removeEventListener("abort", onAbort);
						signals.interrupt.removeEventListener("abort", onAbort);
					};
					const onAbort = () => {
						cleanup();
						if (signals.abort.aborted) termination ??= "abort";
						else if (signals.interrupt.aborted) termination ??= "interrupt";
						abandoned.push(
							creatingSession.then(
								(late) => late.session.dispose().catch(() => undefined),
								() => undefined,
							),
						);
						reject(new DOMException("Aborted", "AbortError"));
					};
					if (signals.abort.aborted || signals.interrupt.aborted) {
						onAbort();
						return;
					}
					signals.abort.addEventListener("abort", onAbort, { once: true });
					signals.interrupt.addEventListener("abort", onAbort, { once: true });
					creatingSession.then(
						(value) => {
							cleanup();
							resolve(value);
						},
						(error: unknown) => {
							cleanup();
							reject(error);
						},
					);
				});
				created = await beforeStartDeadline(
					createSessionWithAbort,
					// The attempt already failed; a session that comes up after its deadline is never used.
					(late) => late.session.dispose().catch(() => undefined),
				);
			}
			session = created.session;
			const release = admitted.spec.releaseWhenWaiting;
			if (release !== undefined) session.setToolDetachment({ afterMs: release.afterMs });
			if (!admitted.spec.testSession) {
				const ownModel = candidate.model ?? admitted.policy.model;
				// A named model the launch could not resolve itself, as with a host that supplies no resolver, runs only when
				// the child session started on it; never on the model its parent's options or settings filled in (#4188).
				if (admitted.spec.namedModel !== undefined && !ownModel)
					assertStartedOnNamedModel(admitted.spec.namedModel, session.model);
				// The model and effort the session actually starts on, after its default, restore and clamping rules.
				assertStartModelInScope({
					model: session.model,
					allowedModels: admitted.spec.allowedModels,
					scopedModels: startScopedModels,
				});
				assertStartModelAllowed({
					spec: admitted.spec,
					ownModel,
					gate: startGate,
					model: session.model,
					effort: session.thinkingLevel,
				});
			}
			const transcriptSession = session;
			let refreshElapsed: (() => void) | undefined;
			let interruptGeneration = 0;
			/** Whether the child's record says the user paused it; its next turn clears that. */
			let turnPausedReported = false;
			/**
			 * Whether the current pause was acknowledged: its record saved (or, past the cap or failing, warned about), or
			 * the child restored paused from its record. Views show the child paused only from then on.
			 */
			let pauseAcknowledged = admitted.spec.resumePaused === true;
			/** The save of the pause reported last, while it is the child's state: a later Esc waits for it too. */
			let pauseSave: Promise<boolean> | undefined;
			/**
			 * Reports the pause, or its end. A pause's report settles once its record is saved (`false`: it was not); a pause
			 * already reported answers with that report's save.
			 */
			const reportTurnPaused = (paused: boolean): Promise<boolean> | undefined => {
				if (turnPausedReported === paused) return paused ? pauseSave : undefined;
				turnPausedReported = paused;
				// A pause names the entry its session ends at, so a restart can tell it still ends there.
				const saved = taskHooks?.reportTurnPaused?.(paused, paused ? sessionManager.getLeafId() : undefined);
				pauseSave = paused && saved instanceof Promise ? saved : undefined;
				return pauseSave;
			};
			/** Ends the current turn with `end` and waits for the next one, keeping the child's elapsed span in step. */
			const endTurn = async <T>(end: () => Promise<T>): Promise<T> => {
				const generation = ++interruptGeneration;
				let resumed = false;
				interruptedTurnSettlement = nextTurnSettled(
					transcriptSession,
					[signals.abort, signals.interrupt, executionEnded.signal],
					{
						waitForStart: true,
						skipStarts: transcriptSession._undeliveredAgentStarts ?? 0,
						skipStart: () => transcriptSession._startAbortedForInterrupt === true,
						onStart: () => {
							if (generation !== interruptGeneration) return;
							resumed = true;
							elapsedSpan.dispatchedAt = Date.now();
							delete elapsedSpan.endedAt;
							admitted.spec.onElapsedSpanChanged?.();
							refreshElapsed?.();
						},
						...(prepared === undefined
							? {}
							: {
									subscribeDrained: (listener: () => void) => {
										turnDrainedListeners.add(listener);
										return () => turnDrainedListeners.delete(listener);
									},
								}),
					},
				);
				const ended = await end();
				if (!resumed && generation === interruptGeneration) {
					elapsedSpan.endedAt ??= Date.now();
					admitted.spec.onElapsedSpanChanged?.();
					refreshElapsed?.();
				}
				return ended;
			};
			const interruptTurn = async (): Promise<void> => {
				// A turn is interrupted while it streams, between two attempts of a retry, or while holding for exited child shells.
				if (
					(!transcriptSession.isStreaming &&
						!transcriptSession.isRetrying &&
						!transcriptSession._hasActiveChildShellHold?.()) ||
					termination !== undefined
				)
					return;
				await endTurn(() => transcriptSession.interruptTurn());
			};
			/**
			 * Esc in the child's chat: the typed messages still queued come back for the chat's editor, and an open run ends
			 * as an interrupt ends it; the child waits, paused, for its next message.
			 */
			const pauseTurn = async (): Promise<QueuedTaskMessages & { readonly warning?: string }> => {
				if (termination !== undefined) return { steering: [], followUp: [] };
				pauseAcknowledged = false;
				// Recorded with the hold, before the turn ends: a restart from here on restores the child paused.
				const saved = reportTurnPaused(true);
				const open =
					transcriptSession.isStreaming ||
					transcriptSession.isRetrying ||
					(transcriptSession._activePromptCount ?? 0) > 0;
				const taken = open
					? await endTurn(() => transcriptSession.pauseTurn())
					: await transcriptSession.pauseTurn();
				const queued = taken.typed ?? taken;
				// The pause is shown once a restart would keep it: once its record is saved. One that cannot be saved is
				// shown all the same, with a warning: a restart restores the child as one never paused.
				const unsaved = saved !== undefined && !(await pauseRecordSaved(saved));
				pauseAcknowledged = true;
				if (unsaved)
					return {
						steering: queued.steering,
						followUp: queued.followUp,
						warning: `${admitted.spec.agent.name}'s pause was not saved: if Atomic restarts, it continues instead of staying paused.`,
					};
				return queued;
			};
			const settleInterruptedTurns = async (): Promise<void> => {
				while (interruptedTurnSettlement !== undefined && termination === undefined) {
					const settlement = interruptedTurnSettlement;
					interruptedTurnSettlement = undefined;
					await settlement;
				}
			};
			// Snapshot at the public session-event boundary, never ahead of its queued events.
			let observedStreamingMessage: AssistantMessage | undefined;
			const tokenMeter = new AgentTokenMeter(session.messages);
			taskHooks?.bindTranscript?.({
				getSessionId: () => sessionManager.getSessionId(),
				getEntries: () =>
					withUnsavedAnswer(
						sessionManager.getTaskTranscriptEntries?.() ?? sessionManager.getEntries(),
						unsavedAnswer,
					),
				...(typeof sessionManager.getEntrySeq === "function"
					? { getEntrySeq: (id: string) => sessionManager.getEntrySeq(id) }
					: {}),
				...(typeof transcriptSession.entryReceipt === "function"
					? { entryReceipt: (message) => transcriptSession.entryReceipt(message) }
					: {}),
				...(typeof sessionManager.getSessionFile === "function"
					? { getSessionFile: () => sessionManager.getSessionFile() }
					: {}),
				...(typeof sessionManager.readHistory === "function"
					? {
							getEarlierCursor: () => sessionManager.getEarlierCursor(),
							readHistory: sessionManager.readHistory.bind(sessionManager),
							readHistoryChunks: sessionManager.readHistoryChunks.bind(sessionManager),
						}
					: {}),
				subscribe: (listener) => transcriptSession.subscribe(listener),
				getStreamingMessage: () => observedStreamingMessage,
				getCompactionReason: compactionReasonReader(transcriptSession),
				chatSession: transcriptSession,
				commands: () => sessionCommands(transcriptSession, sessionManager.getCwd()),
				isRunning: () => transcriptSession.isStreaming,
				interruptTurn,
				pauseTurn,
				resumeTurn: () => transcriptSession.resumeTurn(),
				// Paused once the pause was acknowledged, never from the session's hold alone: /tasks, the panel and the chat
				// show a pause only once a restart would keep it, or once its warning says it would not.
				turnPaused: () => pauseAcknowledged && transcriptSession.turnPaused === true,
				getQueuedMessages: () => ({
					steering: transcriptSession.getSteeringMessages(),
					followUp: transcriptSession.getFollowUpMessages(),
				}),
				...chatMessageQueue(transcriptSession),
			});
			const initialModelId = modelIdForSession(session) ?? candidateModelId;
			effectiveModelId = initialModelId;
			effectiveThinking =
				thinkingLevelForSession(session) ?? initialThinkingForAttempt(candidateModelId, configuredThinking);
			attemptedModels = initialModelId ? [initialModelId] : [];
			onModelChange?.(effectiveModelId, effectiveThinking);
			// A restart restores the child on the model and thinking level its own session records. Those a launch applies
			// without an entry (a fork's or a relaunch's own model, a resumed session's other effort) are recorded now,
			// before its first request, so a restart finds them whatever its record in its owner's session says yet.
			const writeLaunchSettings = launchSettingsWrite(sessionManager, session);
			if (writeLaunchSettings !== undefined) {
				// A stop does not wait for that write: the attempt stops before it runs, as below.
				const stop = attemptStopped(signals);
				try {
					await beforeStartDeadline(Promise.race([writeLaunchSettings(), stop.stopped]));
				} finally {
					stop.dispose();
				}
			}
			const currentLeafId = sessionManager.getLeafId();
			const childLaunch = {
				tools: [...new Set([...session.getActiveToolNames(), ...session.getCallableToolNames()])],
				model: effectiveModelId === undefined ? undefined : splitKnownThinkingSuffix(effectiveModelId).baseModel,
				thinking: effectiveThinking,
				leafId: currentLeafId,
				leafSeq:
					currentLeafId === null
						? 0
						: typeof sessionManager.getEntrySeq === "function"
							? sessionManager.getEntrySeq(currentLeafId)
							: await beforeStartDeadline(sessionLeafSeq(sessionManager, currentLeafId, startBudget.signal)),
			};
			taskHooks?.bindChildLaunch?.(childLaunch);
			admitted.spec.onChildLaunch?.(childLaunch);
			if (admitted.spec.resumeSession || admitted.spec.resumeFollowUps?.length) startBudget.end();
			else startBudget.enter("dispatching-task");
			const progressState: AgentProgress = {
				index: 0,
				agent: admitted.spec.agent.name,
				status: "running",
				...(initialModelId === undefined ? {} : { model: initialModelId }),
				...(effectiveThinking === undefined ? {} : { thinking: effectiveThinking }),
				task: admitted.spec.task,
				recentTools: [],
				recentOutput: [],
				toolCount: 0,
				tokens: tokenMeter.total(),
				durationMs: 0,
				lastActivityAt: Date.now(),
			};
			finalProgress = progressState;
			const activityPrefix = randomUUID();
			let lastProgressEmit = 0;
			const reportMetrics = (now: number) => {
				progressState.durationMs = spanElapsedMs(elapsedSpan, now);
				taskHooks?.reportActivity({
					reportId: `${activityPrefix}:metrics-${++activitySequence}`,
					change: {
						kind: "metrics",
						elapsedMs: progressState.durationMs,
						toolCount: progressState.toolCount,
						tokenCount: progressState.tokens,
					},
				});
			};
			const emitProgress = (force: boolean) => {
				const onProgress = admitted.spec.onProgress;
				if (!onProgress && !taskHooks) return;
				const now = Date.now();
				progressState.lastActivityAt = now;
				progressState.status = elapsedSpan.endedAt === undefined ? "running" : "interrupted";
				reportMetrics(now);
				if (!force && now - lastProgressEmit < 400) return;
				lastProgressEmit = now;
				onProgress?.({ ...progressState, recentTools: [...progressState.recentTools] });
			};
			refreshElapsed = () => emitProgress(true);
			let activitySequence = 0;
			const reportModel = () =>
				taskHooks?.reportActivity({
					reportId: `${activityPrefix}:model-${++activitySequence}`,
					// Task records name the model alone; its thinking level is reported beside it (#4009).
					change: { kind: "model", model: taskRecordModel(effectiveModelId), thinking: effectiveThinking },
				});
			reportModel();
			let markTaskDispatched = (): void => undefined;
			const taskDispatched = new Promise<void>((resolve) => {
				markTaskDispatched = () => resolve();
			});
			eventLog = admitted.spec.artifactJsonlPath ? createEventLog(admitted.spec.artifactJsonlPath) : undefined;
			/** Whether a turn of this attempt started before its task was dispatched, such as one its recovery replayed. */
			let turnStartedBeforeTask = false;
			unsubscribe = session.subscribe((event) => {
				eventLog?.append(event);
				if (event.type === "agent_start") turnStartedBeforeTask = true;
				if (event.type === "message_start" && event.message.role === "assistant")
					observedStreamingMessage = beginStreamingAssistantMessage(event.message);
				else if (event.type === "message_update" && observedStreamingMessage)
					applyAssistantMessageDelta(observedStreamingMessage, event.assistantMessageEvent);
				else if (event.type === "message_end" && event.message.role === "assistant") {
					observedStreamingMessage = undefined;
					tokenMeter.settled(event.message);
					progressState.tokens = tokenMeter.total();
				}
				const emission = progressEmissionFor(event.type);
				if (event.type === "tool_execution_start") {
					taskHooks?.reportActivity({
						reportId: `${activityPrefix}:tool-${++activitySequence}`,
						change: { kind: "action", tool: event.toolName, text: safeArgsPreview(event.args) },
					});
				}
				if (event.type === "agent_start") {
					// The user continued it: no longer paused, also for a restart.
					reportTurnPaused(false);
					markTaskDispatched();
					// A turn that starts after its task's prompt settled without one, such as a later message's, runs now.
					startBudget.turnStarted();
					this.native.publishChildStatus(admitted.identity.path, nativeStatus("running"));
				} else if (event.type === "tool_execution_start") {
					progressState.toolCount += 1;
					progressState.currentTool = event.toolName;
					progressState.currentToolArgs = safeArgsPreview(event.args);
					progressState.currentToolStartedAt = Date.now();
				} else if (event.type === "tool_execution_end") {
					if (progressState.currentTool !== undefined) {
						progressState.recentTools.push({
							tool: progressState.currentTool,
							args: progressState.currentToolArgs ?? "",
							endMs: Date.now(),
						});
						if (progressState.recentTools.length > 5) progressState.recentTools.shift();
					}
					progressState.currentTool = undefined;
					progressState.currentToolArgs = undefined;
					progressState.currentToolStartedAt = undefined;
				} else if (event.type === "message_end") {
					if (event.message.role === "assistant") progressState.turnCount = (progressState.turnCount ?? 0) + 1;
				}
				if (emission !== "none") emitProgress(emission === "force");
				if (event.type === "model_fallback_start" && !signals.abort.aborted) {
					if (!attemptedModels.includes(event.to)) attemptedModels.push(event.to);
					effectiveModelId = event.to;
					// The session takes the fallback's level before it says it fell back: report the two together, so no
					// view pairs the new model with the level the old one ran at.
					effectiveThinking = thinkingLevelForSession(session) ?? effectiveThinking;
					progressState.model = event.to;
					if (effectiveThinking !== undefined) progressState.thinking = effectiveThinking;
					onModelChange?.(effectiveModelId, effectiveThinking);
					reportModel();
					emitProgress(true);
				} else if (event.type === "model_changed" && !signals.abort.aborted) {
					// Every switch of its model, also one no fallback announced (a fallback whose retry was superseded, an
					// extension's setModel): its task names the model it runs on now.
					const modelId = `${event.model.provider}/${event.model.id}`;
					const thinking = thinkingLevelForSession(session) ?? effectiveThinking;
					if (modelId !== effectiveModelId || thinking !== effectiveThinking) {
						if (event.source === "fallback" && !attemptedModels.includes(modelId)) attemptedModels.push(modelId);
						effectiveModelId = modelId;
						effectiveThinking = thinking;
						progressState.model = modelId;
						if (thinking !== undefined) progressState.thinking = thinking;
						onModelChange?.(effectiveModelId, effectiveThinking);
						reportModel();
						emitProgress(true);
					}
				} else if (event.type === "thinking_level_changed" && event.level !== effectiveThinking) {
					effectiveThinking = event.level;
					progressState.thinking = effectiveThinking;
					onModelChange?.(effectiveModelId, effectiveThinking);
					reportModel();
					emitProgress(true);
				}
			});
			if (signals.abort.aborted) await terminate("abort");
			if (signals.interrupt.aborted) await terminate("interrupt");
			// What a stalled start of this child had received before its first turn is this start's context too.
			for (const message of admitted.spec.startContext ?? []) {
				if (termination) break;
				await session.sendCustomMessage(message);
			}
			// The user had paused it: it comes back paused, prompted with nothing, and waits for them to continue it. Paused
			// before its recovery replays what an earlier process left unread, so nothing replayed runs a turn meanwhile.
			const resumedPaused = !termination && admitted.spec.resumePaused === true;
			if (resumedPaused) {
				taskPending = false;
				unsent.task = undefined;
				startBudget.end();
				reportTurnPaused(true);
				await endTurn(() => transcriptSession.pauseTurn());
			}
			// A note an earlier run saved and no turn read yet is replayed by recovery, which reads it: read before that.
			const unreadNoteKinds =
				admitted.spec.resumeNote === undefined
					? new Set<SubagentResumeNoteKind>()
					: unreadResumeNoteKinds(sessionManager);
			if (!termination && admitted.spec.resumeSession) {
				await recoverChildSession(session, admitted.spec);
				// A paused child's turn settles once the user continues it, after its dispatch below.
				if (!resumedPaused) await settleInterruptedTurns();
			}
			restoringPaused = false;
			const lateResults = admitted.spec.resumeLateToolResults ?? [];
			const note = resumeNoteToDeliver(
				admitted.spec,
				unreadNoteKinds,
				termination !== undefined || resumedPaused,
				turnStartedBeforeTask || session.isStreaming || session._activePromptCount > 0 || hasQueuedInput(session),
			);
			if (!termination && !resumedPaused && lateResults.length > 0) {
				// Saved as one card before its turn reads it, and read once: a restart before that turn replays it. A resume
				// note of the same turn is read first, in the same notice.
				await session.sendCustomMessage(
					lateToolResultNotice(
						lateResults,
						issuedCallArguments(sessionManager.buildSessionProjection().messages),
						note,
					),
					{
						triggerTurn: true,
						persistWhenStreaming: true,
						stageAdmissionKey: lateToolResultNoticeKey(
							lateResults,
							admitted.spec.resumeLateToolResultCalls ??
								(await issuingCallEntries(
									sessionManager,
									lateResults.map((result) => result.toolCallId),
								).then((issued) => lateResults.map((result) => issued.get(result.toolCallId)))),
						),
					},
				);
				// Its card holds them now: the owner lets them go (#5012).
				taskHooks?.toolResultsSaved?.(
					lateResults.map((result) => result.toolCallId),
					true,
				);
			} else if (note !== undefined)
				// Read with whatever else starts its turn, in its first request, or starting that turn when nothing else does;
				// a restart before then replays it.
				await session.sendCustomMessage(resumeNoteMessage(note), { triggerTurn: true, persistWhenStreaming: true });
			for (const notice of admitted.spec.resumeNotices ?? []) {
				if (termination || resumedPaused) break;
				await session.sendCustomMessage(
					{ ...notice, display: true },
					{ triggerTurn: true, persistWhenStreaming: true, stageAdmissionKey: notice.details.completionId },
				);
				taskHooks?.noticesSaved?.([notice.details.completionId]);
			}
			const redispatched =
				!termination && !resumedPaused && admitted.spec.redispatchDetachedCalls
					? session.redispatchDetachedToolCalls()
					: undefined;
			if (resumedPaused) {
				// Nothing is prompted: what it was held for waits in its paused session.
			} else if (redispatched !== undefined) {
				taskPending = false;
				unsent.task = unsent.followUps.shift();
			} else if (!termination && admitted.spec.resumeToolResults?.length) {
				if (!admitted.spec.skipTaskPrompt) {
					await session.followUp(
						admitted.spec.task,
						undefined,
						admitted.spec.resumeTaskLiteral ? LITERAL_TEXT : undefined,
					);
					unsent.task = undefined;
				}
				for (const followUp of admitted.spec.resumeFollowUps ?? []) {
					if (termination) break;
					await session.followUp(followUp, undefined, LITERAL_TEXT);
					unsent.followUps.shift();
				}
				if (!termination) {
					unsent.task = undefined;
					taskPending = false;
					// Reported as soon as they are saved: the turn they continue may never end in this process (#5012).
					const reported = new Set<string>();
					await session.resumeDetachedTurn(admitted.spec.resumeToolResults, (toolCallIds) => {
						for (const toolCallId of toolCallIds) reported.add(toolCallId);
						taskHooks?.toolResultsSaved?.(toolCallIds, false);
					});
					// The rest the transcript already held, or no longer waited on.
					const rest = admitted.spec.resumeToolResults
						.map((result) => result.toolCallId)
						.filter((toolCallId) => !reported.has(toolCallId));
					if (rest.length > 0) taskHooks?.toolResultsSaved?.(rest, false);
				}
				startBudget.end();
			} else {
				for (const followUp of admitted.spec.resumeFollowUps ?? []) {
					if (termination) break;
					// Held and resume messages are delivered as written, whether or not the child had any held (#4027).
					await session.followUp(followUp, undefined, LITERAL_TEXT);
					unsent.followUps.shift();
				}
				if (!termination) {
					unsent.task = undefined;
					// A wake's fallback prompt only starts a turn: one that already runs (a message that arrived first started
					// it) is never told it was woken by a steering message queued behind it.
					if (
						admitted.spec.skipTaskPrompt ||
						(admitted.spec.resumeTaskFallback &&
							(turnStartedBeforeTask || session.isStreaming || session._activePromptCount > 0))
					) {
						taskPending = false;
						startBudget.end();
						// A real session's notices and note start its turn, which its run drains (below); a scripted session runs
						// that turn as an empty prompt, which saves no message.
						if (
							prepared === undefined &&
							admitted.spec.skipTaskPrompt &&
							(lateResults.length > 0 ||
								(admitted.spec.resumeNotices?.length ?? 0) > 0 ||
								admitted.spec.resumeNote !== undefined)
						)
							await session.prompt("");
					} else {
						const prompting = session.prompt(admitted.spec.task, {
							streamingBehavior: "steer",
							...(admitted.spec.resumeTaskLiteral ? LITERAL_TEXT : {}),
							// A wake's fallback only starts a turn: one that something else starts first takes its place.
							...(admitted.spec.resumeTaskFallback ? { startTurnOnly: true } : {}),
						});
						// Its task is dispatched once its agent starts; a prompt that settles first, refused or handled by an
						// extension, ends dispatch too. Only a turn that started ends its start as running: a prompt that settled
						// without one leaves where its start was until the attempt settles.
						void prompting.then(markTaskDispatched, markTaskDispatched);
						await beforeStartDeadline(taskDispatched);
						if (turnStartedBeforeTask) startBudget.end();
						else startBudget.abandon();
						try {
							await prompting;
						} finally {
							taskPending = false;
						}
					}
				}
			}
			do {
				await settleInterruptedTurns();
				// A turn that settled while the task was pending left message admission open: what it admitted since is
				// answered before the execution ends and seals it.
				if (prepared !== undefined && redispatched === undefined && termination === undefined)
					await sessionDrained(
						session,
						[signals.abort, signals.interrupt],
						(listener) => {
							turnDrainedListeners.add(listener);
							return () => turnDrainedListeners.delete(listener);
						},
						() => interruptedTurnSettlement !== undefined,
					);
			} while (interruptedTurnSettlement !== undefined && termination === undefined);
			await terminating;
			const stats = statsFor(session, admitted.identity.path);
			finalStats = stats;
			const sessionFile = session.sessionFile;
			// Only a session given a release policy detaches calls.
			const detached = redispatched ?? (release === undefined ? [] : session.takeDetachedToolCalls());
			// A stopped child is not waiting on anything: what it detached ends with it.
			if (termination !== undefined) for (const call of detached) call.abort(termination);
			else if (detached.length > 0 || redispatched !== undefined) {
				await admitted.spec.onBeforeRelease?.();
				releasedAttempt = true;
				const waitingOn = releasedChildWaitingCalls(sessionManager, detached);
				this.native.publishChildStatus(admitted.identity.path, nativeStatus("interrupted"));
				this.native.finishChildAttempt(token, nativeStatus("interrupted"));
				return {
					status: "interrupted",
					released: {
						waitingOn,
						calls: detached,
						...releasedIntercomId(sessionManager),
						...(parentCommandTaskOwner === undefined
							? {}
							: {
									routeShellCompletions: shellCompletionRouter(
										parentCommandTaskOwner,
										sessionManager.getSessionId(),
									),
								}),
					},
					...pendingMessagesOf(session, unsent, admitted.spec.resumeTaskLiteral),
					stats,
					path: admitted.identity.path,
					envelope: releasedEnvelope(waitingOn),
					sessionFile,
					...(effectiveModelId === undefined ? {} : { model: effectiveModelId }),
					...(effectiveThinking === undefined ? {} : { thinking: effectiveThinking }),
					...(attemptedModels.length > 1 ? { attemptedModels: [...attemptedModels] } : {}),
					...startReport,
				};
			}
			// A compaction can leave part of the attempt only in the session's store. Everything below reads how the attempt
			// ended after that read: a stop that lands while it runs is one the attempt took, and it settles first, as a stop
			// during the attempt does.
			const turns = ownTurns();
			const producedTurns = turns instanceof Promise ? await turns : turns;
			if (turns instanceof Promise) await terminating;
			// #5210: what the session could not save it still holds in memory; the child's answer is among it.
			const unsaved = termination === undefined ? session.getPersistenceFailure() : undefined;
			const finalAnswer = unsaved === undefined ? undefined : finalAnswerOf(unsaved.unsavedMessages);
			if (finalAnswer !== undefined) {
				unsavedAnswer = unsavedAnswerEntry(sessionManager, finalAnswer);
				unsavedAnswers.set(sessionManager.getSessionId(), finalAnswer);
			}
			const output = outputFor(finalAnswer === undefined ? producedTurns : [...producedTurns, finalAnswer]);
			// A child that settled without a stop failed when its last turn failed or it completed no successful turn of
			// its own (#3987, #4188). A named model's failure says that no other model ran in its place.
			const failure = termination === undefined ? failedChildCause(producedTurns) : undefined;
			const noOutput =
				unsaved !== undefined
					? unsavedWorkCause(unsaved.error, finalAnswer !== undefined)
					: failure?.modelError !== undefined && admitted.spec.namedModel !== undefined
						? namedModelFailureCause(
								admitted.spec.namedModel,
								namedModelId(admitted.spec),
								attemptedModels,
								failure.modelError,
							)
						: failure?.cause;
			const status = noOutput === undefined ? attemptStatus(termination) : "error";
			this.native.publishChildStatus(admitted.identity.path, nativeStatus(status));
			this.native.finishChildAttempt(token, nativeStatus(status));
			const envelope =
				termination === PARENT_CANCEL_CAUSE
					? await cancelledEnvelope(
							session,
							admitted.spec,
							stats,
							producedTurns,
							runControlStopOf(signals.abort.reason, !!taskHooks),
						)
					: status === "interrupted"
						? INTERRUPTED_ENVELOPE
						: boundedEnvelope(output || noOutput || termination || "(no output)", undefined);
			if (status === "ok")
				return {
					status,
					output,
					stats,
					path: admitted.identity.path,
					envelope,
					sessionFile,
					...(effectiveModelId === undefined ? {} : { model: effectiveModelId }),
					...(effectiveThinking === undefined ? {} : { thinking: effectiveThinking }),
					...(attemptedModels.length > 1 ? { attemptedModels: [...attemptedModels] } : {}),
					...startReport,
				};
			if (status === "interrupted")
				return {
					status: this.killedChildren.has(admitted.identity.path) ? "killed" : status,
					...(termination === PARENT_CANCEL_CAUSE && !this.killedChildren.has(admitted.identity.path)
						? {
								cause: PARENT_CANCEL_CAUSE,
								...pendingMessagesOf(session, unsent, admitted.spec.resumeTaskLiteral),
							}
						: {}),
					stats,
					path: admitted.identity.path,
					envelope: this.killedChildren.has(admitted.identity.path)
						? "Killed. This child cannot be resumed."
						: envelope,
					sessionFile,
					...(effectiveModelId === undefined ? {} : { model: effectiveModelId }),
					...(effectiveThinking === undefined ? {} : { thinking: effectiveThinking }),
					...(attemptedModels.length > 1 ? { attemptedModels: [...attemptedModels] } : {}),
					...startReport,
				};
			return {
				status,
				cause: noOutput ?? termination ?? "agent session ended without a successful completion",
				stats,
				path: admitted.identity.path,
				envelope,
				sessionFile,
				...(effectiveModelId === undefined ? {} : { model: effectiveModelId }),
				...(effectiveThinking === undefined ? {} : { thinking: effectiveThinking }),
				...(attemptedModels.length > 1 ? { attemptedModels: [...attemptedModels] } : {}),
				...startReport,
			};
		} catch (error) {
			const stats = statsFor(session, admitted.identity.path);
			finalStats = stats;
			const cause = error instanceof Error ? error.message : String(error);
			const status = attemptStatus(termination) === "interrupted" ? "interrupted" : "error";
			this.native.publishChildStatus(admitted.identity.path, nativeStatus(status));
			try {
				this.native.finishChildAttempt(token, nativeStatus(status));
			} catch {
				// Preserve the original failure when Rust already stamped termination.
			}
			if (status === "interrupted")
				return {
					status: this.killedChildren.has(admitted.identity.path) ? "killed" : status,
					...(termination === PARENT_CANCEL_CAUSE && !this.killedChildren.has(admitted.identity.path)
						? {
								cause: PARENT_CANCEL_CAUSE,
								...pendingMessagesOf(session, unsent, admitted.spec.resumeTaskLiteral),
							}
						: {}),
					stats,
					path: admitted.identity.path,
					envelope:
						termination === PARENT_CANCEL_CAUSE && !this.killedChildren.has(admitted.identity.path)
							? await cancelledEnvelope(
									session,
									admitted.spec,
									stats,
									await ownTurns(),
									runControlStopOf(signals.abort.reason, !!taskHooks),
								)
							: this.killedChildren.has(admitted.identity.path)
								? "Killed. This child cannot be resumed."
								: INTERRUPTED_ENVELOPE,
					sessionFile: session?.sessionFile,
					...(effectiveModelId === undefined ? {} : { model: effectiveModelId }),
					...(effectiveThinking === undefined ? {} : { thinking: effectiveThinking }),
					...(attemptedModels.length > 1 ? { attemptedModels: [...attemptedModels] } : {}),
					...startReport,
				};
			const startError = findSessionStartError(error);
			retryableStart = startError !== undefined && isSessionStartTimeoutError(startError);
			return {
				status,
				cause,
				...(startError === undefined ? {} : { startError }),
				...(startError === undefined
					? {}
					: {
							startReleased: released.promise,
							startContext: released.promise.then(() => startContextMessages(transcriptManager)),
						}),
				stats,
				path: admitted.identity.path,
				envelope: boundedEnvelope(cause),
				sessionFile: session?.sessionFile,
				...(effectiveModelId === undefined ? {} : { model: effectiveModelId }),
				...(effectiveThinking === undefined ? {} : { thinking: effectiveThinking }),
				...(attemptedModels.length > 1 ? { attemptedModels: [...attemptedModels] } : {}),
				...startReport,
			};
		} finally {
			// Release, stop and completion precede session disposal. A stalled start still has a retry to decide.
			if (!retryableStart) {
				finishElapsedSpan(elapsedSpan, taskHooks, finalProgress);
				admitted.spec.onElapsedSpanChanged?.();
			}
			// A start still under way here failed or was stopped before its first turn: it is never reported as running.
			startBudget.abandon();
			// End reply capability before asynchronous cleanup or extension invalidation.
			executionEnded.abort();
			signals.abort.removeEventListener("abort", abortListener);
			signals.interrupt.removeEventListener("abort", interruptListener);
			try {
				unsubscribe?.();
			} catch {
				// Listener teardown must not replace the attempt result.
			}
			// Read before the session is disposed: a settled chat keeps the cwd and skills its child had.
			const keptCommands =
				session === undefined || transcriptManager === undefined
					? undefined
					: settledCommands(sessionCommands(session, transcriptManager.getCwd()));
			const provider = session?.model?.provider;
			const finalUsage =
				finalStats && session
					? {
							stats: finalStats,
							autoCompactEnabled: session.autoCompactionEnabled ?? true,
							usingSubscription:
								provider === "kimi-coding" ||
								(provider !== undefined &&
									session.modelRuntime?.isUsingOAuth(provider, { refresh: false }) === true),
						}
					: undefined;
			const settleTranscript = async (): Promise<void> => {
				statusesOpen = false;
				stopHeldPromptAttention?.();
				taskHooks?.clearExtensionStatuses?.();
				if (transcriptManager === undefined) return;
				const commands = await keptCommands;
				if (!taskHooks?.bindTranscript) return;
				const transcript = releasedAttempt
					? releasedTranscript(transcriptManager, commands, openedThroughId)
					: settledTranscript(transcriptManager, commands, openedThroughId, unsavedAnswer);
				taskHooks.bindTranscript(Object.assign(transcript, { finalUsage }));
			};
			const disposal = (async (): Promise<SessionDisposal> => {
				try {
					await session?.dispose();
					// A released child's history leaves process memory when its store can keep it elsewhere, and so does a finished
					// child's own session in its parent's memory store, created internal for it, also after a resume: a task view
					// reads it back from there.
					if (
						transcriptManager !== undefined &&
						typeof transcriptManager.getSessionStore === "function" &&
						(releasedAttempt ||
							((admitted.spec.sessionStore !== undefined || transcriptManager.getHeader()?.internal === true) &&
								transcriptManager.getSessionStore().descriptor.adapter === "memory"))
					)
						await untilStopped(
							transcriptManager.getSessionStore().releaseSession?.(transcriptManager.getSessionId()),
							signals.abort,
						);
					return { cleanup: { kind: "reaped" } };
				} catch (error) {
					return {
						cleanup: {
							kind: "failed",
							resources: [
								{
									resource: "agent-session",
									code: "CleanupFailed",
									message: error instanceof Error ? error.message : String(error),
								},
							],
						},
						error,
					};
				} finally {
					await settleTranscript();
				}
			})();
			const disposeLoader = (loader: DefaultResourceLoader | undefined) =>
				(loader as { [disposeDedicatedSessionLoader]?: () => Promise<void> } | undefined)?.[
					disposeDedicatedSessionLoader
				]?.();
			if (dedicatedLoader !== undefined) {
				const cleanup = disposeLoader(dedicatedLoader);
				if (cleanup) abandoned.push(cleanup);
			} else if (preparingHandle !== undefined) {
				abandoned.push(
					preparingHandle.then(
						(result) => ("error" in result ? undefined : disposeLoader(result.resourceLoader)),
						() => undefined,
					),
				);
			}
			onDisposal(disposal);
			void Promise.allSettled([disposal, ...abandoned]).then(() => released.resolve());
			if (releasedAttempt) await disposal;
			if (this.attemptTokens.get(admitted.identity.path) === token)
				this.attemptTokens.delete(admitted.identity.path);
			if (this.attemptTerminators.get(admitted.identity.path) === terminate)
				this.attemptTerminators.delete(admitted.identity.path);
			if (eventLog) await eventLog.flush();
		}
	}

	startAttempt(
		admitted: AdmittedChild,
		candidate: ModelCandidate,
		signals: AttemptSignals,
		taskHooks?: TaskExecutionHooks,
	): RunningAttempt {
		const initialModel = modelIdForCandidate(candidate, admitted.policy.model);
		const initialThinking = initialThinkingForAttempt(
			initialModel,
			candidate.thinkingLevel ?? admitted.policy.thinkingLevel,
		);
		const running: RunningAttempt = {
			id: this.nextAttemptId++,
			child: admitted,
			candidate,
			status: "running",
			startedAt: Date.now(),
			...(initialModel === undefined ? {} : { currentModel: initialModel }),
			currentThinking: initialThinking,
			promise: Promise.resolve({
				status: "error",
				cause: "uninitialized",
				stats: { ...EMPTY_STATS, sessionId: admitted.identity.path },
				path: admitted.identity.path,
				envelope: "uninitialized",
			}),
		};
		let cleanup: Promise<Cleanup> = Promise.resolve({ kind: "reaped" });
		running.promise = this.runChildAttempt(
			admitted,
			candidate,
			signals,
			(model, thinking) => {
				running.currentModel = model;
				running.currentThinking = thinking;
			},
			taskHooks,
			taskHooks
				? (result) => {
						cleanup = result;
					}
				: undefined,
		).then((result) => {
			running.status = result.status;
			this.runningAttempts.delete(running.id);
			return result;
		});
		running.terminate = (cause) => this.terminateRunningAttempt(running, cause);
		running.promise.catch(() => undefined);
		this.runningAttempts.set(running.id, running);
		taskHooks?.onExecution({
			result: running.promise,
			cleanup: running.promise.then(
				() => cleanup,
				() => cleanup,
			),
		});
		return running;
	}

	continueDetached(running: RunningAttempt, _reason: ContinuationReason): string {
		if (running.status !== "running") throw new Error("continue_detached requires a running attempt");
		this.native.publishChildStatus(running.child.identity.path, nativeStatus("continued"));
		running.status = "continued";
		running.promise.catch(() => undefined);
		return running.child.identity.path;
	}

	getChildMetadata(pathValue: string): ChildRuntimeMetadata | undefined {
		const running = [...this.runningAttempts.values()].find(
			(attempt) =>
				attempt.child.identity.path === pathValue &&
				(attempt.status === "running" || attempt.status === "continued"),
		);
		if (!running) return undefined;
		const model = running.currentModel;
		const thinking = running.currentThinking;
		if (model === undefined && thinking === undefined) return undefined;
		const requestedModel = running.child.spec.requestedModel;
		return {
			...(model === undefined ? {} : { model }),
			...(thinking === undefined ? {} : { thinking }),
			...(requestedModel === undefined ? {} : { requestedModel }),
		};
	}

	async terminateChildAttempt(running: RunningAttempt, cause: TerminationCauseName): Promise<void> {
		if (running.status !== "running" && running.status !== "continued") return;
		await running.terminate?.(cause);
		await running.promise;
	}

	/** Delivers a child's result once, resolving with its output as delivered: bounded, with where its full text is. */
	async deliverChildResult(
		envelope: ResultEnvelope,
		options?: DeliverChildResultOptions,
	): Promise<string | undefined> {
		if (this.delivered.has(envelope.path)) return undefined;
		this.delivered.add(envelope.path);
		const artifactDir = options?.artifactsDir ?? envelope.artifactsDir;
		const paths =
			options?.artifactPaths ?? (artifactDir ? canonicalArtifactPaths(artifactDir, envelope.path) : undefined);
		const bounded = boundedEnvelope(envelope.envelope, paths?.outputPath, options?.maxOutput);
		const deliveredEnvelope = { ...envelope, envelope: bounded };
		const { envelope: _output, ...delivered } = deliveredEnvelope;
		this.deliveredEnvelopes.set(envelope.path, delivered);
		if (options?.artifactsDisabled) return bounded;
		if (!artifactDir || !paths)
			throw new Error(`Artifact persistence paths are unresolved for child ${envelope.path}`);
		const persisted = (async () => {
			await ensureArtifactsDir(artifactDir);
			await writeArtifact(paths.outputPath, envelope.envelope);
			await writeMetadata(paths.metadataPath, {
				...deliveredEnvelope,
				outputPath: paths.outputPath,
			});
		})();
		await appendRunHistory(
			join(artifactDir, "run-history.jsonl"),
			`${JSON.stringify(deliveredEnvelope)}\n`,
			persisted,
		);
		return bounded;
	}

	getDeliveredResult(pathValue: string): DeliveredResult | undefined {
		return this.deliveredEnvelopes.get(pathValue);
	}
	findChild(pathValue: string): (Omit<ChildIdentity, "status"> & { status: ChildStatus }) | undefined {
		return this.listChildren().find((child) => child.path === pathValue);
	}

	listChildren(): readonly (Omit<ChildIdentity, "status"> & { status: ChildStatus })[] {
		return this.native
			.listChildren()
			.filter((child) => !this.superseded.has(child.path))
			.map((child) => ({
				...child,
				status: child.status === "interrupted" && this.killedChildren.has(child.path) ? "killed" : child.status,
			}));
	}

	subscribe(pathValue: string, callback: (status: ChildStatus) => void): void {
		this.native.subscribeChildStatus(pathValue, (status) =>
			callback(status === "interrupted" && this.killedChildren.has(pathValue) ? "killed" : status),
		);
	}

	private async terminateRunningAttempt(running: RunningAttempt, cause: TerminationCauseName): Promise<void> {
		const terminate = this.attemptTerminators.get(running.child.identity.path);
		if (terminate) {
			await terminate(cause);
			return;
		}
		const token = running.attemptToken ?? this.attemptTokens.get(running.child.identity.path);
		if (token === undefined) {
			await running.promise;
			return;
		}
		try {
			await this.native.terminateChildAttempt(token, nativeCause(cause));
		} catch {
			// The runner's signal path owns the race with terminal completion.
		}
	}
}

export function createSubagentControl(
	parent: ParentContext,
	sessionRoot?: string,
	runningCapacity?: number,
): SubagentControlRuntime {
	return new SubagentControlRuntime(parent, sessionRoot, runningCapacity);
}

export function admit_child_session(
	control: SubagentControlRuntime,
	spec: ChildSpec,
	parent: ParentContext,
): Promise<AdmittedResult> {
	return control.admitChildSession(spec, parent);
}

export function run_child_attempt(
	control: SubagentControlRuntime,
	admitted: AdmittedChild,
	candidate: ModelCandidate,
	signals: AttemptSignals,
): Promise<AttemptOutcome> {
	return control.runChildAttempt(admitted, candidate, signals, undefined);
}

export function continue_detached(
	control: SubagentControlRuntime,
	running: RunningAttempt,
	reason: ContinuationReason,
): string {
	return control.continueDetached(running, reason);
}

export function terminate_child_attempt(
	control: SubagentControlRuntime,
	running: RunningAttempt,
	cause: TerminationCauseName,
): Promise<void> {
	return control.terminateChildAttempt(running, cause);
}

export function deliver_child_result(
	control: SubagentControlRuntime,
	envelope: ResultEnvelope,
	options?: DeliverChildResultOptions,
): Promise<string | undefined> {
	return control.deliverChildResult(envelope, options);
}
