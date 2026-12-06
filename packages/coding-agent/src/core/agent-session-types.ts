import type { Agent, AgentEvent, AgentMessage, AgentTool, ThinkingLevel } from "@bastani/atomic-agent-core";
import type { Api, AssistantMessage, ImageContent, Model, TextContent, Usage } from "@bastani/atomic-ai/compat";
import type { VerbatimCompactionResult } from "./compaction/index.ts";
import type { UIPromptEndEvent, UIPromptStartEvent } from "./extensions/agent-events.ts";
import type {
	ContextUsage,
	ExtensionCommandContextActions,
	ExtensionErrorListener,
	ExtensionMode,
	ExtensionUIContext,
	InputSource,
	SessionStartEvent,
	ShutdownHandler,
	SubagentChildPolicy,
	ToolDefinition,
} from "./extensions/index.js";
import type { CustomMessage } from "./messages.ts";
import type { ModelRuntime } from "./model-runtime.js";
import type { ResourceLoader } from "./resource-loader.ts";
import type { SessionLoadEvent } from "./session-load-events.js";
import type { SessionManager } from "./session-manager.ts";
import type { SettingsManager } from "./settings-manager.ts";
import type { SourceInfo } from "./source-info.ts";
import type { ResourceFailure, TaskId } from "./tasks/contracts.js";
export type CompactionReason = "manual" | "threshold" | "overflow" | "branchSummary";

export type AgentSessionEvent =
	| SessionLoadEvent
	| ((
			| Exclude<AgentEvent, { type: "agent_start" | "agent_end" }>
			| (Extract<AgentEvent, { type: "agent_start" }> & {
					/** The first request of this turn, even when this event starts a retry. */
					turnStartedAt?: number;
			  })
			| (Extract<AgentEvent, { type: "agent_end" }> & {
					/** The session is still deciding or settling a retry; the end of this attempt is not yet the end of the turn. */
					retryPending?: true;
			  })
	  ) & { parentToolCallId?: string })
	| { type: "agent_settled"; aborted: boolean }
	/** The session let go of its in-memory state; only its stored history remains. Emitted before teardown. */
	| { type: "session_released"; released: import("./agent-session-release.ts").ReleasedAgentSession }
	| { type: "entry_appended"; entry: import("./session-manager.ts").SessionEntry }
	| import("./storage/session/parent-links.js").SessionHistoryWarning
	| {
			type: "session_history_repaired";
			repaired: readonly import("./storage/session/parent-links.js").SessionParentRepair[];
	  }
	/** An ordered session write is waiting for PostgreSQL, or was saved after a reported wait. */
	| ({ type: "session_storage_reconnect" } & import("./session-append-recovery.js").AppendRecoveryNotice)
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow"; midTurn?: boolean }
	| { type: "session_info_changed"; name: string | undefined }
	| {
			type: "model_changed";
			model: Model<Api>;
			previousModel: Model<Api> | undefined;
			source: "set" | "cycle" | "restore" | "fallback";
	  }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: VerbatimCompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			unresolvedOverflow?: boolean;
			errorMessage?: string;
			midTurn?: boolean;
			/** A manual request has claimed ownership and will emit its own completion. */
			manualTakeoverPending?: boolean;
	  }
	| {
			/**
			 * The usage a compactor model's endpoint reported for one compaction run, emitted once when the
			 * request returns usage, so it charges each request exactly once (#5053).
			 */
			type: "compaction_usage";
			reason: "manual" | "threshold" | "overflow";
			usage: Usage;
	  }
	| {
			/**
			 * One model call made by a child session this session created through its child session options, such
			 * as a subagent, or by one of that child's own children. `usage` is that one call's usage (#5053).
			 */
			type: "child_session_usage";
			usage: Usage;
	  }
	| { type: "agent_continue_error"; source: "post_compaction"; errorMessage: string }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "bash_execution_update"; id?: string; channel: "stdout" | "stderr"; delta: string }
	| {
			type: "model_fallback_start";
			/** `provider/id` of the model that failed. */
			from: string;
			/** `provider/id` of the model the turn continues on. */
			to: string;
			/** The level `from` ran at, for a reasoning model. */
			fromThinkingLevel?: ThinkingLevel;
			/** The level `to` runs at, for a reasoning model. */
			toThinkingLevel?: ThinkingLevel;
			reason: string;
			attempt: number;
	  }
	| { type: "model_fallback_end"; success: boolean; from?: string; to?: string; finalError?: string }
	/**
	 * Something sent to a session has waited longer than it should to be delivered, once per item: a task's
	 * completion notice after `NOTICE_OVERDUE_MS` (60 s). `delivery_recovered` follows when it is delivered.
	 */
	| ({ type: "delivery_overdue"; waitedMs: number } & DeliveryReportItem)
	/** An item reported by `delivery_overdue` was delivered; `waitedMs` is how long it waited in all. */
	| ({ type: "delivery_recovered"; waitedMs: number } & DeliveryReportItem)
	/**
	 * A task's result settled before its process cleanup was confirmed. Cleanup continues in the background; the
	 * owner's close fails with a `TaskCleanupError` only if it is never confirmed.
	 */
	| {
			type: "task_cleanup_quarantined";
			taskId: TaskId;
			resources: readonly ResourceFailure[];
	  }
	/**
	 * A worktree snapshot was saved. `notice` is the line to show the user, when there is one: once per session, a
	 * warning that the disk holding the worktree image is running out of room.
	 */
	| {
			type: "snapshot_saved";
			reason: import("./snapshots/types.js").SnapshotSaveReason;
			report: Extract<import("./snapshots/types.js").SnapshotSaveReport, { saved: true }>;
			notice?: string;
	  }
	/**
	 * A worktree snapshot was not saved; the turn itself is unaffected. A turn-end failure is reported once per error
	 * code until a save succeeds. `notice` is the line to show the user, when there is one.
	 */
	| {
			type: "snapshot_save_failed";
			reason: import("./snapshots/types.js").SnapshotSaveReason;
			report: Extract<import("./snapshots/types.js").SnapshotSaveReport, { saved: false }>;
			notice?: string;
	  }
	/**
	 * The outcome of the worktree snapshot restore that ran while the session opened, once per session after a mode
	 * subscribes. `notice` is the line to show the user, when there is one.
	 */
	| {
			type: "snapshot_restored";
			report: import("./snapshots/types.js").SnapshotRestoreReport;
			notice?: string;
	  };

/** What a `delivery_overdue` or `delivery_recovered` event is about. */
export interface DeliveryReportItem {
	/** A background task's completion notice. */
	readonly kind: "notice";
	readonly taskId: TaskId;
	readonly completionId: string;
	/** The subagent session the notice is for; absent when it is for this session. */
	readonly subagentSessionId?: string;
	/** That subagent's agent name, while it runs. */
	readonly agentName?: string;
}

export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

export interface PendingAgentMessageQueue {
	hasItems(): boolean;
	/** The messages `drain()` would take, left queued. */
	peek(): AgentMessage[];
	drain(): AgentMessage[];
}

export interface AgentQueueAccess {
	readonly steeringQueue?: PendingAgentMessageQueue;
	readonly followUpQueue?: PendingAgentMessageQueue;
}

export interface DrainedAgentQueues {
	readonly steering: AgentMessage[];
	readonly followUp: AgentMessage[];
}

export interface InterruptQueueHold {
	readonly steering: AgentMessage[];
	readonly followUp: AgentMessage[];
}

/** Insertion boundary after already admitted priority input in a queue hold. */
export const priorityHoldCounts = new WeakMap<InterruptQueueHold, number>();

export interface ClearQueueOptions {
	preserveUnprotectedCustomMessages?: boolean;
}

export interface SessionAbortOptions {
	/**
	 * Hold queued messages before aborting, as `pauseQueuedMessages()` does. A protected notice still queued, such as a
	 * background task's completion, is then saved by `dispose()` for the next session instead of failing it.
	 */
	pauseQueuedMessages?: boolean;
}

/** Text of queued messages, per lane, in queue order. */
export interface QueuedTexts {
	steering: string[];
	followUp: string[];
}

/** Images of queued messages, per lane, aligned with the text arrays: `undefined` for a message without images. */
export interface QueuedImages {
	steering: (ImageContent[] | undefined)[];
	followUp: (ImageContent[] | undefined)[];
}

/**
 * What `clearQueue()` removed. `steering` and `followUp` hold each message as queued, after `input` hooks, skills and
 * prompt templates. `typed` holds the same messages as they were submitted, in the same order, for a caller that gives
 * them back to the user to send again: sending the queued text would run those steps a second time (#4284). It is
 * left out when every message was queued as submitted, and by sessions from before it was added. `images` holds each
 * message's images at the same index, so a caller that queues the messages again sends them whole (#4309). It is left
 * out when no cleared message has images.
 */
export interface ClearedQueue extends QueuedTexts {
	typed?: QueuedTexts;
	images?: QueuedImages;
}

export type UserMessageWithRawText = Extract<AgentMessage, { role: "user" }> & {
	rawText?: string;
};

export function drainAgentMessageQueue(queue: PendingAgentMessageQueue | undefined): AgentMessage[] {
	if (!queue) return [];
	const drained: AgentMessage[] = [];
	while (queue.hasItems()) {
		drained.push(...queue.drain());
	}
	return drained;
}

export function normalizeInterruptAbortMessage(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function isGenericAbortText(value: string): boolean {
	const normalized = value
		.trim()
		.toLowerCase()
		.replace(/[.!]+$/, "");
	return (
		normalized === "operation aborted" ||
		normalized === "the operation was aborted" ||
		normalized === "request was aborted" ||
		normalized === "this operation was aborted" ||
		normalized === "extension custom ui aborted"
	);
}

export function isSingleGenericAbortTextContent(content: unknown): boolean {
	return (
		Array.isArray(content) &&
		content.length === 1 &&
		typeof content[0] === "object" &&
		content[0] !== null &&
		(content[0] as { type?: unknown }).type === "text" &&
		typeof (content[0] as { text?: unknown }).text === "string" &&
		isGenericAbortText((content[0] as { text: string }).text)
	);
}

export function replacementAbortContent(text: string): TextContent[] {
	return [{ type: "text", text }];
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	scopedModels?: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;
	fallbackModels?: string[];
	isFallbackModelAllowed?: (model: Model<Api>, effort: string | undefined) => boolean;
	resourceLoader: ResourceLoader;
	customTools?: ToolDefinition[];
	modelRuntime: ModelRuntime;
	cacheWarmer?: import("./cache-warmer.ts").CacheWarmer;
	childSessionOptions?: import("./child-session-options.ts").ChildSessionOptionsResolver;
	/** The agent directory the session store resolved its storage against. */
	storageAgentDir?: string;
	/**
	 * Whether PowerShell is available for the `powershell` tool, as `isPowerShellAvailableAsync()` reports. When omitted
	 * the session looks for it on `PATH` synchronously while it is constructed; `createAgentSession` passes it.
	 */
	powerShellAvailable?: boolean;
	initialActiveToolNames?: string[];
	usesDefaultTools?: boolean;
	defaultToolModifiers?: string[];
	allowedToolNames?: string[];
	excludedToolNames?: string[];
	baseToolsOverride?: Record<string, AgentTool>;
	extensionRunnerRef?: { current?: import("./extensions/index.js").ExtensionRunner };
	sessionStartEvent?: SessionStartEvent;
	subagentPolicy?: SubagentChildPolicy;
	/** Parent-issued shell task owner for an in-process subagent child. */
	parentCommandTaskOwner?: import("./tasks/child-command-owner.js").ChildCommandTaskOwner;
	/** The launching session's project history, read by history:// in a subagent. */
	inheritedHistory?: import("./tools/history-protocol.ts").ProjectHistory;
	resourceAdmission?: import("./sdk-types.ts").ResourceAdmission;
	/** Resolved workspace binding; a read-only binding refuses file-writing tools. */
	workspace?: import("./workspace/resolve.ts").BoundWorkspace;
	systemPromptTransform?: (prompt: string) => string;
	/** The section-by-section form of `systemPromptTransform`; see `CreateAgentSessionOptions`. */
	systemPromptSections?: import("./sdk-types.ts").SystemPromptSectionsTransform;
	/**
	 * Transform the canonical session projection whenever it becomes the finalized
	 * context (session construction, provider requests, boundaries, recovery). The
	 * durable transcript stays unchanged; only derived context is filtered.
	 */
	contextProjectionTransform?: (messages: AgentMessage[]) => AgentMessage[];
	intercomPolicy?: import("./intercom-policy.ts").SessionIntercomPolicy;
	/** SDK-level blockdiff snapshot options overriding settings.json and env vars for this session. */
	snapshotsOptions?: import("./snapshots/types.js").SnapshotSdkOptions;
	/** The outcome of the worktree snapshot restore that ran while the session opened, and the line to show about it. */
	snapshotOpening?: import("./agent-session-snapshots.js").SessionSnapshotsOpening;
}

export interface ExtensionBindings {
	humanInput?: import("./extensions/host-input.js").HostInput | null;
	onDiagnostic?: (diagnostic: import("./extensions/host-input.js").HostDiagnostic) => void;
	onUIPrompt?: (event: UIPromptStartEvent | UIPromptEndEvent) => void;
	uiContext?: ExtensionUIContext;
	/**
	 * Receives the extension `setStatus` writes of a session that is bound no `uiContext`, so a host
	 * that presents the session elsewhere (a task's detail page) can show them. It does not make the
	 * session report a UI.
	 */
	onStatus?: (statusKey: string, text: string | undefined) => void;
	isPresentationOnly?: boolean;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
	/**
	 * Report a `session_start` or `resources_discover` handler that throws through `onError` and keep the session, as
	 * for any other handler. Without it a failed start rolls the session back and rejects with `ExtensionStartupError`.
	 * The interactive terminal sets it, so an extension that fails to start never closes the session a user works in.
	 */
	reportStartupErrors?: boolean;
}

export interface AgentSessionReloadOptions {
	reason?: "startup" | "reload";
	/** Runs after resources and the extension runtime are rebuilt, immediately before session_start. */
	beforeSessionStart?: () => void | Promise<void>;
	/** Leave the existing extension runner active unless every extension factory loaded successfully. */
	failOnExtensionErrors?: boolean;
}

/** What `AgentSession.startPendingRecovery()` did for interrupted work from an earlier process. */
export interface SessionRecoveryReport {
	/** Interrupted delivery cards replayed to the model. */
	replayed: number;
	/** Interrupted delivery cards an extension declined to replay. */
	dropped: number;
	/** Background task results delivered as visible cards without starting a turn. */
	completions: number;
	/** Notices shown to the user and the agent in one recovery message. */
	notices: string[];
}

export type QueuedInputDisposition = "handled" | "queued";
export type PromptDisposition = QueuedInputDisposition | "started";

export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	images?: ImageContent[];
	streamingBehavior?: "steer" | "followUp";
	/**
	 * Only start a turn with this input: when a turn runs or is about to, or queued input is paused, nothing is sent or
	 * queued, and the prompt resolves as handled.
	 */
	startTurnOnly?: boolean;
	source?: InputSource;
	/** Called once when preflight accepts (`true`, with how the prompt was dispatched) or rejects (`false`) the prompt. */
	preflightResult?: (success: boolean, disposition?: PromptDisposition) => void;
	/**
	 * @internal When the input is queued, the id it is queued and saved with (by default a new one): the sender knows its
	 * message by it when the session reports taking it from the queue.
	 */
	queuedMessageId?: string;
	/**
	 * @internal Ephemeral send id linking a host prompt submission to its relayed user `message_start` so the host
	 * consumes or replaces that exact submission's echo even when an input hook rewrites it to match another send.
	 */
	originSendId?: string;
}

export interface ModelMutationOptions {
	persist?: boolean;
}

export interface ModelSelectionOptions extends ModelMutationOptions {
	thinkingLevel?: ThinkingLevel;
	/** The user chose this model: forget stored rate limits for its provider so the next request asks the server. */
	recheckRateLimits?: boolean;
}

export interface ModelCycleResult {
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
	isScoped: boolean;
}

export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
	/** Usage of the newest assistant message, which the footer's cache-hit rate reads. */
	latestAssistantUsage?: Usage;
}

export interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

export const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function customMessageExcludesContext(message: CustomMessage): boolean {
	return (message as CustomMessage & { excludeFromContext?: boolean }).excludeFromContext === true;
}

export type AssistantMessageWithError = AssistantMessage;
