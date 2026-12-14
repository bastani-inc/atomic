/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * The historical import path is preserved here as a facade. Responsibilities are
 * implemented in sibling modules by lifecycle area so each authored source file
 * stays focused.
 */

import { join } from "node:path";
import type { Agent, AgentMessage, AgentTool, ThinkingLevel } from "@bastani/atomic-agent-core";
import type { Api, AssistantMessage, Model } from "@bastani/atomic-ai/compat";
import { interactiveEngineStartupEnv } from "../utils/interactive-engine-env.ts";
import { isPowerShellAvailable } from "../utils/shell.ts";
import { installAgentSessionAccessors } from "./agent-session-accessors.ts";
import { agentSessionAutoCompactionMethods } from "./agent-session-auto-compaction.ts";
import { agentSessionBashMethods } from "./agent-session-bash.ts";
import { agentSessionBoundaryMethods } from "./agent-session-boundaries.ts";
import { agentSessionCompactionMethods } from "./agent-session-compaction.ts";
import { agentSessionCustomMessageCommitMethods } from "./agent-session-custom-message-commit.ts";
import { agentSessionDetachedToolMethods } from "./agent-session-detached-tools.ts";
import { agentSessionEventsMethods } from "./agent-session-events.ts";
import { agentSessionExportMethods } from "./agent-session-export.ts";
import { agentSessionExtensionBindingsMethods } from "./agent-session-extension-bindings.ts";
import { agentSessionMessageQueueMethods, installQueuedMessageTaking } from "./agent-session-message-queue.ts";
import { waitingMessageYieldReason } from "./agent-session-message-waits.ts";
import type { AgentSessionInternalSurface, AgentSessionPublicSurface, TurnPause } from "./agent-session-methods.ts";
import { agentSessionModelsMethods, bindScopedModels } from "./agent-session-models.ts";
import { agentSessionPersistenceFailureMethods } from "./agent-session-persistence-failures.ts";
import type { PendingPostToolCompactionGuard } from "./agent-session-post-tool-compaction.ts";
import { agentSessionPostToolCompactionMethods } from "./agent-session-post-tool-compaction.ts";
import { agentSessionPromptMethods } from "./agent-session-prompt.ts";
import { agentSessionRecoveryMethods } from "./agent-session-recovery.ts";
import { agentSessionReleaseMethods } from "./agent-session-release.ts";
import { agentSessionRetryMethods } from "./agent-session-retry.ts";
import {
	closeSessionWithSnapshots,
	createSessionSnapshotNotices,
	createSessionSnapshotsHandle,
	reopenedFromSnapshot,
	saveTurnEndSnapshotIfEnabled,
	setRuntimeSnapshotsOverride,
	snapshotsMayBeOnAfterOpen,
} from "./agent-session-snapshots.js";
import { agentSessionStateMethods } from "./agent-session-state.ts";
import { agentSessionSummaryMethods, type SessionSummaryRun } from "./agent-session-summary.ts";
import { agentSessionTaskMethods } from "./agent-session-tasks.js";
import { agentSessionToolHooksMethods } from "./agent-session-tool-hooks.ts";
import { agentSessionToolRegistryMethods } from "./agent-session-tool-registry.ts";
import { agentSessionTreeMethods } from "./agent-session-tree.ts";
import type {
	AgentSessionConfig,
	AgentSessionEventListener,
	InterruptQueueHold,
	ToolDefinitionEntry,
} from "./agent-session-types.js";
import type { VerbatimCompactionResult } from "./compaction/index.ts";
import { DecisionConfigError, DecisionModelUnavailableError } from "./decision/errors.js";
import type {
	AgentActivityOutcome,
	ExtensionCommandContextActions,
	ExtensionErrorListener,
	ExtensionMode,
	ExtensionRunner,
	ExtensionUIContext,
	SessionStartEvent,
	SubagentChildPolicy,
	ToolDefinition,
} from "./extensions/index.js";
import { sessionIntercomFacade } from "./intercom-policy.ts";
import { MessageAdmissionBoundary } from "./message-admission.js";
import { type BashExecutionMessage, type CustomMessage, PerMessageTransformRun, ToolPairing } from "./messages.ts";
import type { ModelRuntime } from "./model-runtime.js";
import { redactSessionErrorText } from "./request-secret-redaction.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { currentWorktreeRestoreNotices, currentWorktreeRootMappings } from "./resume/path-mapping.ts";
import { abortSessionWork, registerSessionWorkOwner, sessionLifetime } from "./session-lifecycle-work.ts";
import type { SessionManager } from "./session-manager.ts";
import { executeSubagentRequest } from "./session-subagents.ts";
import type { SettingsManager } from "./settings-manager.ts";
import { applyToolModifiers } from "./settings-merge.js";
import { splitProviderModelId, validateDecisionModelFormat } from "./structured-output/resolver.js";
import { createSubagentClient, type SubagentClient } from "./subagent-client.js";
import type { NormalizedBuildSystemPromptOptions } from "./system-prompt.ts";
import { ChildTaskWaits } from "./tasks/child-command-owner.js";
import { ForegroundCalls } from "./tasks/foreground-calls.js";
import { createToolNameMatcher } from "./tool-selection.ts";
import type { ToolStatusReport } from "./tool-status.js";
import { defaultToolSelectionFor } from "./tools/index.js";
import { scheduleSessionTempCleanup } from "./tools/session-temp-cleanup.ts";
import { acquireProtectedPaths, type ProtectedPathLease, setActiveSessionTempId } from "./tools/session-temp-dir.ts";
import { ToolExecutionScheduler } from "./tools/tool-concurrency.ts";
import { TOOL_RESULTS_SUBDIR } from "./tools/tool-limits.js";
import { withWindowsDirectorySecurityOwner } from "./tools/windows-directory-security.ts";

export type { SessionCompactOptions } from "./agent-session-methods.ts";
export type { ParsedSkillBlock } from "./agent-session-skill-block.ts";
export { parseSkillBlock } from "./agent-session-skill-block.ts";
export type {
	AgentSessionConfig,
	AgentSessionEvent,
	AgentSessionEventListener,
	ClearedQueue,
	CompactionReason,
	ExtensionBindings,
	ModelCycleResult,
	PromptDisposition,
	PromptOptions,
	QueuedInputDisposition,
	SessionAbortOptions,
	SessionRecoveryReport,
	SessionStats,
} from "./agent-session-types.js";

class AgentSessionBase {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	protected _scopedModels: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;
	/** The chain the session was created with, or undefined to follow its settings' current `fallbackModels`. */
	protected _configuredFallbackModels: string[] | undefined;
	protected _isFallbackModelAllowed?: (model: Model<Api>, effort: string | undefined) => boolean;
	protected _fallbackAttemptedKeys: Set<string> = new Set();
	/** Models condemned for this turn by a failure retrying them cannot repair. */
	protected _fallbackBlockedModels: Array<Model<Api>> = [];
	/** Rejected account identities, or provider IDs when request auth could not identify the account. */
	protected _fallbackBlockedProviders: Set<string> = new Set();
	protected _fallbackOriginModel: Model<Api> | undefined;
	protected _fallbackOriginThinkingLevel: ThinkingLevel | undefined;
	protected _fallbackScopeGeneration = 0;

	/**
	 * The session's fallback chain. Without one of its own it follows its settings' current `fallbackModels`, so a
	 * project trusted after the session was created applies its list, as an interactive start asks after it (#4223).
	 */
	protected get _fallbackModels(): string[] {
		return this._configuredFallbackModels ?? this.settingsManager.getFallbackModels();
	}

	/** Give the session a chain of its own; it no longer follows its settings. */
	protected set _fallbackModels(models: string[]) {
		this._configuredFallbackModels = models;
	}
	protected _fallbackOriginGeneration: number | undefined;
	protected _fallbackRestoreError: string | undefined;
	protected _unsubscribeAgent?: () => void;
	protected _eventListeners: AgentSessionEventListener[] = [];
	protected _agentEventQueue: Promise<void> = Promise.resolve();
	protected _steeringMessages: string[] = [];
	protected _followUpMessages: string[] = [];
	protected _interruptDeliveryQueue: Promise<void> = Promise.resolve();
	readonly _pendingInterruptDeliveries: number = 0;
	protected _activeInterruptQueueHold: InterruptQueueHold | undefined = undefined;
	protected _queuedMessagesPaused = false;
	/** The session's host takes no more turns: its queue stays paused, and nothing resumes it. */
	protected _queuedMessagesSealed = false;
	protected _queuedMessagesPauseAbortBoundary: Promise<void> | undefined = undefined;
	/**
	 * Text of a queued steering/follow-up message the agent loop already admitted
	 * into the transcript and that has not received an assistant reply yet. The
	 * pause hold cannot reach such a message, so an interrupt would otherwise
	 * strand it (issue #2362).
	 */
	protected _admittedQueuedMessageAwaitingReply: string | undefined = undefined;
	/**
	 * Settlement boundary for the recovery turn that answers an already-admitted
	 * queued message. It starts after the pause abort boundary resolves, so the
	 * resume path must wait for it too or an ordinary submission made while it
	 * streams is rejected by the streaming guard (issue #2362).
	 */
	protected _admittedRecoveryTurn: Promise<void> | undefined = undefined;
	protected _activeInterruptAbortMessage: string | undefined = undefined;
	/** Priority input cancels the native operation, not the host-owned task. */
	protected _priorityInterruptPending = false;
	readonly _activePromptCount: number = 0;
	protected _isPreparingRun: false | "user" | "custom" = false;
	/** Prompts between their start and `_isPreparingRun`, so tree navigation cannot rebuild their context. */
	protected _promptPreflightCount = 0;
	protected _agentRunAbortRequested = false;
	protected _pendingNextTurnMessages: CustomMessage[] = [];
	/** Context-only custom messages queued during a run, flushed after the current turn's tool results. */
	protected _pendingCustomMessages: CustomMessage[] = [];
	protected _protectedStreamingCustomMessages: Array<{
		message: CustomMessage;
		delivery: "steer" | "followUp";
		phase: "queued" | "consumed-unpersisted" | "persistence-failed";
	}> = [];
	protected _compactionAbortController: AbortController | undefined = undefined;
	protected _compactionReason: import("./agent-session-types.js").CompactionReason | undefined = undefined;
	protected _compactionStartedAt: number | undefined = undefined;
	protected _manualCompactionPromise: Promise<VerbatimCompactionResult> | undefined = undefined;
	protected _autoCompactionAbortController: AbortController | undefined = undefined;
	protected _compactorAbortController: AbortController | undefined = undefined;
	/** Resolves when the current automatic compaction has settled. */
	protected _autoCompactionCompletion: Promise<void> | undefined = undefined;
	protected _overflowRecoveryAttempted = false;
	protected _recoverableLengthRecoveryAttempted = false;
	/** Set when compaction cannot recover a context overflow on the current model. */
	protected _contextOverflowUnresolved = false;
	protected _pendingPostCompactionContinuation: Promise<void> | undefined = undefined;
	protected _postCompactionContinuationToken = 0;
	protected _lengthContinuationAttempts = 0;
	protected _outputBudgetErrorContinuationAttempts = 0;
	protected _postToolCompactionPreflightError: string | undefined = undefined;
	protected _pendingPostToolCompactionGuard: PendingPostToolCompactionGuard | undefined = undefined;
	protected _sessionHistoryToolEnabled = false;
	protected _terminatingToolCallIds = new Set<string>();
	/** A positive stop callback keeps queued work pending until an explicit new run. */
	protected _stopAfterTurnBlockedContinuation = false;
	protected _turnInterruptedByUser = false;
	protected _abortPreparedRunAtStart = false;
	readonly _startAbortedForInterrupt: boolean = false;
	protected _awaitingStartAfterInterrupt = false;
	readonly _undeliveredAgentStarts: number = 0;
	protected _awaitingMessageAfterInterrupt = false;
	protected _turnPause: TurnPause | undefined = undefined;
	protected _turnPauseRelease: Promise<void> | undefined = undefined;
	protected _disposed = false;
	protected _branchSummaryAbortController: AbortController | undefined = undefined;
	/** Settles after the currently active branch-summary navigation finishes cleanup. */
	protected _branchSummaryCompletion: Promise<void> | undefined = undefined;
	protected _sessionSummaryAbortController: AbortController | undefined = undefined;
	protected _sessionSummaryToken = 0;
	/** The summary request currently in flight, published so a later launch can join it. */
	protected _sessionSummaryRun: SessionSummaryRun | undefined = undefined;
	protected _lastSummarizedMessageId: string | undefined = undefined;
	protected _retryAbortController: AbortController | undefined = undefined;
	protected _retryAttempt = 0;
	protected _retryStatus?: import("./session-retry-status.js").SessionRetryStatus;
	protected _turnStartedAt?: number;
	/** Retries made after an attempt whose stream was cut after a long run, for the current model and turn. */
	protected _longStreamCutRetries = 0;
	protected _retryPromise: Promise<void> | undefined = undefined;
	protected _retryResolve: (() => void) | undefined = undefined;
	/** Deferred retries capture this generation; an interrupt retires them even if a new turn starts. */
	protected _retryGeneration = 0;
	/** A provider may report a retryable failure after its run was aborted. That failure belongs to the old turn. */
	protected _agentRunRetryGeneration = 0;
	protected _bashAbortControllers = new Map<string | symbol, Set<AbortController>>();
	protected _pendingBashMessages: BashExecutionMessage[] = [];
	protected _runOnlyBashMessages?: WeakSet<object>;
	protected _extensionRunner!: ExtensionRunner;
	protected _turnIndex = 0;
	/** Source entry IDs for projected messages, so boundaries and omissions resolve provenance. */
	protected readonly _entryIdsByMessage = new WeakMap<object, string>();
	/** Tool pairing of the context each turn sends, reusing the previous turn's. */
	protected readonly _requestToolPairing = new ToolPairing();
	/** A per-message context transform applied to the context after each update, reusing what it made before. */
	protected readonly _contextTransformRun = new PerMessageTransformRun();
	/** @internal An in-process UI receives message_end after persistence. An isolated mirror has no local receipt. */
	publishingReplyId(message: AssistantMessage): string | undefined {
		return this._transcriptAppend?.message === message ? this._entryIdsByMessage.get(message) : undefined;
	}
	/** Assistant messages whose actionable turn_end already ran from finishTurn. */
	protected readonly _boundaryDispatchedMessages = new WeakSet<object>();
	/** Messages whose message_end processing, including their save, has not settled yet. */
	protected readonly _messagesAwaitingPersistence = new WeakMap<object, Promise<void>>();
	protected _transcriptAppend: { message: AgentMessage; previousLeaf: string | null; owner?: object } | undefined;
	protected readonly _messagesWithFailedPersistence = new WeakSet<object>();
	/** The reported cause once a message of the current run could not be saved; the run stops (#4226). */
	protected _persistenceFailure: string | undefined = undefined;
	/** Interrupted tool calls recovery is running again; their results are pending, not interrupted. */
	protected readonly _reissuedToolCallIds = new Set<string>();
	protected _lastAssistantToolResults: AgentMessage[] = [];
	protected _lastActivityOutcome: AgentActivityOutcome = "completed";
	protected _isBeforeSettle = false;
	protected _abortDuringBeforeSettle = false;
	protected _isEmittingAgentSettled = false;
	protected readonly _deferredSettledActions: Array<() => Promise<void>> = [];
	/** Set when a caller's prepareNextTurnWithContext replaced the next request's context. */
	protected _callerReplacedNextRequestContext = false;
	protected _resourceLoader: ResourceLoader;
	protected _customTools: ToolDefinition[];
	protected _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	protected _cwd: string;
	protected _extensionRunnerRef?: { current?: ExtensionRunner };
	protected _initialActiveToolNames?: string[];
	protected _pendingToolNames = new Set<string>();
	protected _restoredToolNames = new Set<string>();
	/** Tools `setActiveToolsByName` deactivated whose removal no saved system message has declared yet (#4660). */
	protected _explicitToolDeactivations = new Set<string>();
	protected _toolOriginsChecked = false;
	/**
	 * Tools the selected branch deactivated on purpose and that were not activated since it was restored. They stay off
	 * when they register after the restore, like an MCP tool whose server connects late (#6989).
	 */
	protected _branchToolDeactivations = new Set<string>();
	protected _usesDefaultTools: boolean;
	protected _defaultToolModifiers: string[];
	/** Resolved defaults last applied here, independent of shared settings publication. */
	protected _appliedDefaultTools: Set<string>;
	protected _subagentPolicy?: SubagentChildPolicy;
	protected _intercomPolicy?: import("./intercom-policy.ts").SessionIntercomPolicy;
	/**
	 * the session's Intercom home group and reach. A host that created the session with the `intercom` option
	 * changes the reachable groups with `setReachable`, effective from the session's next Intercom call.
	 */
	readonly intercom: import("./intercom-policy.ts").SessionIntercom;
	readonly subagents: SubagentClient = createSubagentClient((request) =>
		executeSubagentRequest(this as unknown as AgentSession, request),
	);
	protected _allowedToolNames?: Set<string>;
	protected _excludedToolNames?: Set<string>;
	protected _allowedTools?: (name: string) => boolean;
	protected _excludedTools?: (name: string) => boolean;
	protected _childSessionOptions?: import("./child-session-options.ts").ChildSessionOptionsResolver;
	protected _storageAgentDir?: string;
	protected _baseToolsOverride?: Record<string, AgentTool>;
	protected _sessionStartEvent: SessionStartEvent;
	protected _workspace?: import("./workspace/resolve.ts").BoundWorkspace;
	protected _extensionUIContext?: ExtensionUIContext;
	protected _extensionHumanInput?: import("./extensions/host-input.js").HostInput | null;
	protected _extensionDiagnosticListener?: (diagnostic: import("./extensions/host-input.js").HostDiagnostic) => void;
	protected _extensionMode: ExtensionMode = "print";
	protected _extensionCommandContextActions?: ExtensionCommandContextActions;
	protected _extensionShutdownHandler?: () => void;
	protected _extensionErrorListener?: ExtensionErrorListener;
	protected _extensionErrorUnsubscriber?: () => void;
	protected _modelRuntime: ModelRuntime;
	protected _extensionProviderIds = new Set<string>();
	protected _toolRegistry: Map<string, AgentTool> = new Map();
	protected readonly _toolExecutionScheduler = new ToolExecutionScheduler();
	/** The restores of the sessions and runs this session was opened in, which its tools follow before its own. */
	protected readonly _outerWorktreeRootMappings = currentWorktreeRootMappings();
	/** The notices of partly restored or unrestored checkouts of the runs this session was opened in (#4738). */
	protected readonly _worktreeRestoreNotices = currentWorktreeRestoreNotices();
	protected _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	protected _toolPromptSnippets: Map<string, string> = new Map();
	protected _toolPromptGuidelines: Map<string, string[]> = new Map();
	protected _baseSystemPromptOptions!: NormalizedBuildSystemPromptOptions;
	protected _systemPromptTransform?: (prompt: string) => string;
	protected _systemPromptSections?: import("./sdk-types.ts").SystemPromptSectionsTransform;
	/** The transformed prompt `_rebuildSystemPrompt` built and the sections it renders. */
	protected _transformedPromptHead?: import("./transformed-system-prompt.ts").TransformedPrompt;
	protected _contextProjectionTransform?: (messages: AgentMessage[]) => AgentMessage[];
	protected _runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;
	protected _lastAssistantMessage: AssistantMessage | undefined = undefined;
	/** Protection claim on this session's temp tree and tool-results directory. */
	protected _tempStorageLease: ProtectedPathLease | undefined;
	/** Marks the session open in this process, so another process does not delete it (#4971); released on dispose. */
	protected _sessionOpenMarker: (() => Promise<void>) | undefined;
	protected _subagentMessageAdmission: MessageAdmissionBoundary | undefined;
	protected _agentTaskHost: import("./tasks/agent-adapter.js").AgentTaskHost | undefined;
	protected _parentCommandTaskOwner: import("./tasks/child-command-owner.js").ChildCommandTaskOwner | undefined;
	protected _inheritedHistory: import("./tools/history-protocol.ts").ProjectHistory | undefined;
	protected _resourceAdmission: import("./sdk-types.ts").ResourceAdmission | undefined;
	protected _childTaskWaits = new ChildTaskWaits();
	// An inline reader can share the subagents initializer's closure and keep `this` alive through a detached wait.
	protected _foregroundCalls = new ForegroundCalls(
		weakly(this as unknown as AgentSessionInternalSurface, waitingMessageYieldReason),
	);
	protected _taskCompletionOutbox: import("./tasks/completion.js").TaskCompletionOutbox | undefined;
	protected _settledShells: import("./tasks/settled-shells.js").SettledShells | undefined;
	protected _historyTasks: import("./tools/history-tasks.ts").HistoryTaskRegistry | undefined;
	protected _taskAdmission: MessageAdmissionBoundary | undefined;
	protected _cacheWarmer?: import("./cache-warmer.ts").CacheWarmer;
	protected _snapshotsOptions?: import("./snapshots/types.js").SnapshotSdkOptions;
	protected _rpcSnapshotsOverride?: import("./snapshots/types.js").SnapshotSdkOptions;
	protected readonly _snapshotNotices: import("./agent-session-snapshots.js").SessionSnapshotNotices;
	protected _snapshotsMayBeOn: boolean;
	readonly snapshots: import("./snapshots/types.js").AgentSessionSnapshotsHandle;
	get cacheWarmingStatus(): import("./cache-warmer.ts").CacheWarmingStatus | undefined {
		return this._cacheWarmer?.status;
	}
	/** The resolved workspace this session is bound to, when it was created with `workspace`. */
	get workspace(): import("./workspace/resolve.ts").BoundWorkspace | undefined {
		return this._workspace;
	}
	/** Set by `stopTurns`: why the session starts no further model call within a turn. */
	protected _turnStopReason: string | undefined = undefined;
	/**
	 * Stop starting model calls within a turn, or with `undefined` resume normally. While a reason is set, every tool
	 * call is answered as cancelled with that reason without running, and a turn ends without
	 * polling steering or follow-ups, so the current turn ends after the model call in flight. A new prompt still makes
	 * its first model call.
	 */
	stopTurns(reason: string | undefined): void {
		this._turnStopReason = reason;
	}
	setCacheWarmingMode(mode: import("./settings-manager.ts").CacheWarmingMode): void {
		this.settingsManager.setCacheWarmingMode(mode);
		this._cacheWarmer?.onModeChanged();
	}
	setDecisionModel(model: string, scope?: "global" | "project", options?: { persist?: boolean }): void {
		if (scope !== undefined && scope !== "global" && scope !== "project") {
			throw new DecisionConfigError({ code: "invalid-setting", source: "sdk", field: "scope" });
		}
		if (options?.persist !== undefined && typeof options.persist !== "boolean") {
			throw new DecisionConfigError({ code: "invalid-setting", source: "sdk", field: "persist" });
		}
		const validated = validateDecisionModelFormat(model, "sdk", scope);
		if (validated !== "") {
			const parts = splitProviderModelId(validated)!;
			const classifier = this._modelRuntime.getModelOfType("classifier", parts.provider, parts.modelId);
			if (!classifier) {
				throw new DecisionModelUnavailableError({ reason: "not-in-catalog", model: validated });
			}
		}
		this.settingsManager.setDecisionModel(validated, scope, options);
	}
	/**
	 * The save receipt of a message this session emitted: the sequence its entry was stored at, read while the entry is
	 * in the session's memory, as at its `message_end`. Undefined for a message that was not saved.
	 */
	entryReceipt(message: object): { readonly entryId: string; readonly seq: number } | undefined {
		const entryId = this._entryIdsByMessage.get(message);
		const seq = entryId === undefined ? undefined : this.sessionManager.getEntrySeq?.(entryId);
		return seq === undefined ? undefined : { entryId: entryId!, seq };
	}

	constructor(config: AgentSessionConfig) {
		registerSessionWorkOwner(this);
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.sessionManager.haltAppendsOnConflictWhile(
			() => this._activePromptCount > 0 || this.agent.state.isStreaming || this._isPreparingRun !== false,
		);
		this.sessionManager.bindAppendRecovery({
			lifetime: sessionLifetime(this),
			signal: () => this.agent.signal,
			notify: (notice) =>
				(this as unknown as AgentSessionInternalSurface)._emit({ type: "session_storage_reconnect", ...notice }),
		});
		this.sessionManager.bindHistoryRepairs((repaired) =>
			(this as unknown as AgentSessionInternalSurface)._emit({ type: "session_history_repaired", repaired }),
		);
		this.settingsManager = config.settingsManager;
		this._scopedModels = bindScopedModels(config.modelRuntime, config.scopedModels ?? []);
		this._configuredFallbackModels = config.fallbackModels;
		this._isFallbackModelAllowed = config.isFallbackModelAllowed;
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._snapshotsOptions = config.snapshotsOptions;
		this._snapshotNotices = createSessionSnapshotNotices(config.snapshotOpening);
		this._snapshotsMayBeOn = snapshotsMayBeOnAfterOpen(config.snapshotOpening);
		this.snapshots = createSessionSnapshotsHandle(this as unknown as AgentSessionInternalSurface);
		this._cacheWarmer = config.cacheWarmer;
		if (this._cacheWarmer)
			this._cacheWarmer.onWarmed = (entry) =>
				(this as unknown as import("./agent-session-methods.ts").AgentSessionInternalSurface)._emit({
					type: "entry_appended",
					entry,
				});
		this._extensionProviderIds = new Set(config.resourceLoader.getExtensions().runtime.extensionProviderIds);
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._defaultToolModifiers = config.defaultToolModifiers ?? [];
		const powerShellAvailable = config.powerShellAvailable ?? isPowerShellAvailable();
		const builtinDefaultTools = defaultToolSelectionFor(powerShellAvailable, this._resourceLoader);
		this._appliedDefaultTools = new Set(
			this._usesDefaultTools
				? applyToolModifiers(
						this.settingsManager.getDefaultToolsWith(builtinDefaultTools) ?? builtinDefaultTools,
						this._defaultToolModifiers,
					)
				: [],
		);
		this._allowedToolNames = config.allowedToolNames ? new Set(config.allowedToolNames) : undefined;
		this._excludedToolNames = config.excludedToolNames ? new Set(config.excludedToolNames) : undefined;
		this._allowedTools = config.allowedToolNames ? createToolNameMatcher(config.allowedToolNames) : undefined;
		this._excludedTools = config.excludedToolNames ? createToolNameMatcher(config.excludedToolNames) : undefined;
		this._childSessionOptions = config.childSessionOptions;
		this._storageAgentDir = config.storageAgentDir;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? {
			type: "session_start",
			reason: reopenedFromSnapshot(config.snapshotOpening, config.sessionManager) ? "resume" : "startup",
			...(interactiveEngineStartupEnv().restarted ? { engineRestart: true as const } : {}),
		};
		this._workspace = config.workspace;
		this._subagentPolicy = config.subagentPolicy;
		this._intercomPolicy = config.intercomPolicy;
		this.intercom = sessionIntercomFacade(config.intercomPolicy);
		this._parentCommandTaskOwner = config.parentCommandTaskOwner;
		this._inheritedHistory = config.inheritedHistory;
		this._resourceAdmission = config.resourceAdmission;
		let removeExecutionEndedListener: (() => void) | undefined;
		try {
			if (config.subagentPolicy?.executionEnded !== undefined) {
				const admission = MessageAdmissionBoundary.restore(
					this.sessionManager.getBranch(),
					undefined,
					this.sessionManager.getSessionRecoveryState?.().admissionDigests,
				);
				this._subagentMessageAdmission = admission;
				this._subagentPolicy = {
					...config.subagentPolicy,
					messageAdmission: {
						isOpen: () => admission.isOpen(),
						run: (deliver) =>
							admission.runMessageDelivery(deliver, () => {
								throw new Error("Subagent execution is terminal and cannot accept messages");
							}),
					},
				};
				const ended = config.subagentPolicy.executionEnded;
				if (ended.aborted) admission.seal();
				else {
					const seal = () => admission.seal();
					ended.addEventListener("abort", seal, { once: true });
					removeExecutionEndedListener = () => ended.removeEventListener("abort", seal);
				}
			}
			this._systemPromptTransform = config.systemPromptTransform;
			this._systemPromptSections = config.systemPromptSections;
			// A fork declares the tools of the conversation it continues, so it refuses a call to one it does not have.
			if (config.systemPromptSections?.fork)
				this.agent.unknownToolMessage = (name) =>
					`The ${name} tool is not available to this session. It may call: ${this.agent.state.tools.map((tool) => tool.name).join(", ")}.`;
			this._contextProjectionTransform = config.contextProjectionTransform;
			try {
				// #4971: another process refuses to delete a session this one runs; released in dispose().
				this._sessionOpenMarker = this.sessionManager.holdOpen(config.storageAgentDir);
			} catch {
				// Marking the session open is best effort and never blocks session construction.
			}
			// Claim this session's storage before any tool can spill into it, so the
			// sweeper below never reaps a directory this process is still writing to.
			// The claim is a lease, released in dispose(): a session that is gone must
			// stop protecting a tree the startup sweep exists to collect.
			try {
				const sessionId = this.sessionManager.getSessionId();
				const sessionDir = this.sessionManager.getSessionDir() || undefined;
				this._tempStorageLease = acquireProtectedPaths([
					withWindowsDirectorySecurityOwner(sessionLifetime(this), () => setActiveSessionTempId(sessionId)),
					// A disk-backed session's results are read back by path, and a replayed
					// result reuses an old file without touching its mtime, so age alone
					// cannot keep it alive.
					...(sessionDir ? [join(sessionDir, TOOL_RESULTS_SUBDIR)] : []),
				]);
				// A custom `--session-dir` keeps its tool results directly under that
				// directory, outside the project-nested roots the default sweep walks,
				// so it has to be named as its own target.
				const customSessionDir = this.sessionManager.usesDefaultSessionDir() ? undefined : sessionDir;
				scheduleSessionTempCleanup(customSessionDir ? { sessionDirs: [customSessionDir] } : {});
			} catch {
				// Temp-storage housekeeping must never block session construction.
			}
			const internals = this as unknown as AgentSessionInternalSurface;
			// A failed request's error text loses the credentials it was sent with before the agent's state or any
			// listener holds it.
			this.agent.redactErrorText = (text) => redactSessionErrorText(this, text);
			internals._handleAgentEvent = internals._handleAgentEvent.bind(this);
			this._unsubscribeAgent = this.agent.subscribe(internals._handleAgentEvent);
			internals._installAgentToolHooks();
			internals._installAgentNextTurnRefresh();
			installQueuedMessageTaking(internals);
			internals._installAgentRequestProjection();
			internals._installAgentBoundaryHooks();
			internals._buildRuntime({
				activeToolNames: this._initialActiveToolNames,
				includeAllExtensionTools: true,
				powerShellAvailable,
			});
			internals._restoreToolsFromTranscript({ startup: true });
		} catch (error) {
			// No session escapes a failed constructor to release these acquisitions later.
			const failures: unknown[] = [];
			for (const release of [
				() => abortSessionWork(this, true),
				() => removeExecutionEndedListener?.(),
				() => this._unsubscribeAgent?.(),
				() => this._tempStorageLease?.release(),
				() => void this._sessionOpenMarker?.(),
				() => this._extensionRunner?.invalidate("Session construction failed"),
			]) {
				try {
					release();
				} catch (cause) {
					failures.push(cause);
				}
			}
			if (this._extensionRunnerRef) this._extensionRunnerRef.current = undefined;
			if (failures.length)
				throw Object.assign(new AggregateError([error, ...failures], "Session construction cleanup failed"), {
					code: "ShutdownFailed",
				});
			throw error;
		}
	}
}

export interface AgentSession extends AgentSessionBase, AgentSessionPublicSurface {
	_hasActiveChildShellHold(): boolean;
	_sealMessageAdmissionIfDrained(): boolean;
	/** The tool status without its Git section, which only running git can fill: the startup notice reads `missing`. */
	_getToolStatusWithoutGit(): ToolStatusReport;
}

export const AgentSession = AgentSessionBase as unknown as {
	new (config: AgentSessionConfig): AgentSession;
	readonly prototype: AgentSession;
};

installAgentSessionAccessors(AgentSession.prototype as unknown as AgentSessionInternalSurface);
Object.assign(
	AgentSession.prototype,
	agentSessionToolHooksMethods,
	agentSessionBoundaryMethods,
	agentSessionEventsMethods,
	agentSessionStateMethods,
	agentSessionPromptMethods,
	agentSessionCustomMessageCommitMethods,
	agentSessionMessageQueueMethods,
	agentSessionModelsMethods,
	agentSessionCompactionMethods,
	agentSessionAutoCompactionMethods,
	agentSessionPostToolCompactionMethods,
	agentSessionExtensionBindingsMethods,
	agentSessionRecoveryMethods,
	agentSessionDetachedToolMethods,
	agentSessionReleaseMethods,
	agentSessionToolRegistryMethods,
	agentSessionRetryMethods,
	agentSessionBashMethods,
	agentSessionTreeMethods,
	agentSessionExportMethods,
	agentSessionSummaryMethods,
	agentSessionTaskMethods,
	agentSessionPersistenceFailureMethods,
	{
		close: closeSessionWithSnapshots,
		_saveTurnEndSnapshot: saveTurnEndSnapshotIfEnabled,
		_setRuntimeSnapshotsOverride: setRuntimeSnapshotsOverride,
	},
);

/**
 * `read` of `target` while it lives. A task owner can outlive the session that bound it, as a released subagent's does
 * while its shell runs, and what the owner keeps must not keep that session reachable.
 */
function weakly<T extends object, R>(target: T, read: (target: T) => R): () => R | undefined {
	const ref = new WeakRef(target);
	return () => {
		const live = ref.deref();
		return live === undefined ? undefined : read(live);
	};
}
