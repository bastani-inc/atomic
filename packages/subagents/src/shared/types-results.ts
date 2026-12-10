/**
 * Result, progress, and core subagent public types.
 */

import type { SerializedSessionStartError, SessionStats, TaskElapsedSpan, TaskId } from "@bastani/atomic";
import type { AgentToolResult } from "@bastani/atomic-agent-core";
import type { Message } from "@bastani/atomic-ai/compat";
import type { ChildIdentity } from "@bastani/atomic-natives";

export interface MaxOutputConfig {
	bytes?: number;
	lines?: number;
}

export type OutputMode = "inline" | "file-only";

export interface SavedOutputReference {
	path: string;
	bytes: number;
	lines: number;
	message: string;
}

interface TruncationResult {
	text: string;
	truncated: boolean;
	originalBytes?: number;
	originalLines?: number;
	artifactPath?: string;
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
}

export interface TokenUsage {
	input: number;
	output: number;
	total: number;
}

export type ActivityState = "active_long_running" | "needs_attention";
export type ControlEventType = "active_long_running" | "needs_attention";
export type ControlNotificationChannel = "event" | "intercom";

export interface ControlConfig {
	enabled?: boolean;
	needsAttentionAfterMs?: number;
	activeNoticeAfterMs?: number;
	activeNoticeAfterTurns?: number;
	activeNoticeAfterTokens?: number;
	failedToolAttemptsBeforeAttention?: number;
	progressScores?: number[];
	notifyOn?: ControlEventType[];
	notifyChannels?: ControlNotificationChannel[];
}

export interface ResolvedControlConfig {
	enabled: boolean;
	needsAttentionAfterMs: number;
	activeNoticeAfterMs: number;
	activeNoticeAfterTurns?: number;
	activeNoticeAfterTokens?: number;
	failedToolAttemptsBeforeAttention: number;
	progressScores?: number[];
	notifyOn: ControlEventType[];
	notifyChannels: ControlNotificationChannel[];
}

export interface ControlEvent {
	type: ControlEventType;
	from?: ActivityState;
	to: ActivityState;
	ts: number;
	agent: string;
	index?: number;
	runId: string;
	message: string;
	reason?: "idle" | "active_long_running" | "tool_failures" | "time_threshold" | "turn_threshold" | "token_threshold";
	turns?: number;
	tokens?: number;
	toolCount?: number;
	currentTool?: string;
	currentToolDurationMs?: number;
	currentPath?: string;
	elapsedMs?: number;
	recentFailureSummary?: string;
}

export type SubagentResultStatus = "completed" | "failed" | "interrupted" | "killed" | "detached";
export type SubagentRunMode = "single" | "parallel";

export interface SubagentResultIntercomChild {
	agent: string;
	status: SubagentResultStatus;
	summary: string;
	index?: number;
	cause?: string;
	artifactPath?: string;
	sessionPath?: string;
	/** Set, equal to `sessionPath`, when the child's session has no file and is cited by its history URL. */
	sessionUrl?: string;
	intercomTarget?: string;
}

export interface SubagentResultIntercomPayload {
	to: string;
	message: string;
	requestId?: string;
	runId: string;
	mode: SubagentRunMode;
	status: SubagentResultStatus;
	summary: string;
	children: SubagentResultIntercomChild[];
	agent?: string;
	index?: number;
	artifactPath?: string;
	sessionPath?: string;
}

// ============================================================================
// Progress Tracking
// ============================================================================

export interface AgentProgress {
	index: number;
	agent: string;
	status: "pending" | "running" | "completed" | "failed" | "detached" | "interrupted" | "killed";
	activityState?: ActivityState;
	/** The task's current span, for live cards rendering between progress reports. */
	elapsedSpan?: TaskElapsedSpan;
	taskId?: TaskId;
	task: string;
	/** Effective model for this live attempt, including fallback changes. */
	model?: string;
	/** Effective thinking level for this live attempt. */
	thinking?: string;
	skills?: string[];
	lastActivityAt?: number;
	currentTool?: string;
	currentToolArgs?: string;
	currentToolStartedAt?: number;
	currentPath?: string;
	recentTools: Array<{ tool: string; args: string; endMs: number }>;
	recentOutput: string[];
	toolCount: number;
	turnCount?: number;
	tokens: number;
	durationMs: number;
	error?: string;
	/** Terminal abort cause, when progress is an interrupted parent cancellation. */
	cause?: string;
	failedTool?: string;
}

export interface ToolCallSummary {
	text: string;
	expandedText: string;
}

interface ProgressSummary {
	toolCount: number;
	tokens: number;
	durationMs: number;
}

// ============================================================================
// Results
// ============================================================================

export interface ModelAttempt {
	model: string;
	reasoningLevel?: string;
	success: boolean;
	error?: string;
	usage?: Usage;
}

export type SubagentAttemptStatus = "ok" | "error" | "skipped" | "interrupted" | "killed" | "continued";

export interface SingleResult {
	taskResponse?: import("../../../coding-agent/src/core/tasks/contracts.js").ModelSingleResponse;
	agent: string;
	task: string;
	/** Typed terminal outcome; this is the only result discriminator. */
	status: SubagentAttemptStatus;
	/** Cleanup is deferred or timed out; accompanies the result without changing its outcome. */
	worktreeNote?: string;
	cause?: string;
	stats?: SessionStats;
	path?: string;
	envelope?: string;
	detached?: boolean;
	detachedReason?: string;
	interrupted?: boolean;
	/** The child was released while waiting on these detached tool calls; a result, message or resume wakes it (#4326). */
	released?: import("../runs/inprocess/runner.js").SubagentReleased;
	/** Messages a child stopped by its parent had queued but not read, in order; its resume delivers them. */
	pendingMessages?: readonly string[];
	/** The first pending message is the child's original task it never read; its resume prompts it as a fresh launch would. */
	pendingTaskExpands?: boolean;
	messages?: Message[];
	usage: Usage;
	/** The model the child ran on last; see `requestedModel` for the one its launch asked for. */
	model?: string;
	thinking?: string;
	/**
	 * The model the launch asked for, as given (`provider/model[:effort]`): the one it named, the one `auto` stood
	 * for, or the parent's when it named none. `model` differs from it when the child ran on a fallback (#4188).
	 */
	requestedModel?: string;
	attemptedModels?: string[];
	modelAttempts?: ModelAttempt[];
	controlEvents?: ControlEvent[];
	error?: string;
	/**
	 * The child did not start within its start budget: a serialized `SessionStartTimeoutError`. Pass it to
	 * `rehydrateSessionStartError` to branch on its `phase`; `error` is its message.
	 */
	startError?: SerializedSessionStartError;
	sessionFile?: string;
	/** Where to read the child's session when it has no file of its own: its `history://sessions/<id>` URL. */
	sessionUrl?: string;
	/** When the child's session last recorded a worktree snapshot of a checkout it changed. */
	worktreeCapturedAt?: string;
	skills?: string[];
	skillsWarning?: string;
	projectTrustWarning?: string;
	progress?: AgentProgress;
	progressSummary?: ProgressSummary;
	toolCalls?: ToolCallSummary[];
	artifactPaths?: ArtifactPaths;
	truncation?: TruncationResult;
	finalOutput?: string;
	outputMode?: OutputMode;
	savedOutputPath?: string;
	outputReference?: SavedOutputReference;
	outputSaveError?: string;
}

/** Read-only control-plane snapshot for status cards; text output stays unchanged. */
export interface SubagentStatusGroup {
	parentPath: string;
	children: Array<
		Omit<ChildIdentity, "status"> & {
			status: ChildIdentity["status"] | "killed";
			/** The child id (`<runId>:<index>`) `pause`, `resume` and `quit` take. */
			childId?: string;
			/** Why a failed or interrupted child ended, as its result says. */
			failure?: string;
			sessionFile?: string;
			/** The child's `history://sessions/<id>` URL, when its session has no file of its own. */
			sessionUrl?: string;
			model?: string;
			thinking?: string;
			/** The model the child's launch asked for, when known; `model` is the one it runs or ran on (#4188). */
			requestedModel?: string;
		}
	>;
}

/** One child a `pause`, `resume`, or `quit` call acted on, identified by its stable child id (`<runId>:<index>`). */
export interface SubagentRunControlChild {
	readonly childId: string;
	readonly runId: string;
	readonly index: number;
	readonly agent: string;
	/** The child's state once the action returned. */
	readonly state: "paused" | "quit" | "running" | "finishing";
	/** The task now running the child (`resume`), or the task that was stopped (`pause`, `quit`). */
	readonly taskId?: string;
	readonly intercomTarget?: string;
	/** The Intercom group the child registers in: sessions outside it reach the child only as `intercom` allows. */
	readonly intercomGroup?: string;
	readonly childSessionId?: string;
	readonly childSessionFile?: string;
}

export interface SubagentRunControlDetails {
	readonly action: "pause" | "resume" | "quit";
	readonly children: readonly SubagentRunControlChild[];
	readonly worktreeNotes?: readonly string[];
	/** The steer `resume` delivered to the child as its next prompt. */
	readonly message?: string;
}

export interface Details {
	taskResponse?:
		| import("../../../coding-agent/src/core/tasks/contracts.js").ModelSingleResponse
		| import("../../../coding-agent/src/core/tasks/contracts.js").ModelParallelResponse;
	taskRecords?: import("../../../coding-agent/src/core/tasks/contracts.js").TaskRecord[];
	/** Rejected slots have no task id. Keep their worktree identities, not a snapshot of a sibling's hold. */
	rejectedWorktrees?: readonly ({ readonly runId: string; readonly index: number } | null)[];
	/** The session that launched these children and holds their records, so a replayed card can find them. */
	ownerSessionId?: string;
	/**
	 * A message moved this launch to the background before its children were admitted, under this key; a message gives
	 * its outcome.
	 */
	movedLaunch?: string;
	taskError?: string;
	statusGroups?: SubagentStatusGroup[];
	mode: SubagentRunMode | "management";
	runId?: string;
	context?: "fresh" | "fork";
	results: SingleResult[];
	/** Slots corresponding to the packed results of a partial parallel update. */
	resultIndices?: readonly number[];
	controlEvents?: ControlEvent[];
	runControl?: SubagentRunControlDetails;
	progress?: AgentProgress[];
	totalSteps?: number;
	/** Parent ask ended the current child and returned a fresh-subagent handoff. */
	parentAskYielded?: boolean;
	progressSummary?: ProgressSummary;
	artifacts?: {
		dir: string;
		files: ArtifactPaths[];
	};
	truncation?: {
		truncated: boolean;
		originalBytes?: number;
		originalLines?: number;
		artifactPath?: string;
	};
}

// Upstream AgentToolResult omits the runtime isError flag that subagent tool results still emit/read.
export type SubagentToolResult = AgentToolResult<Details> & { isError?: boolean };

// ============================================================================
// Artifacts
// ============================================================================

export interface ArtifactPaths {
	inputPath: string;
	outputPath: string;
	jsonlPath: string;
	metadataPath: string;
}

export interface ArtifactConfig {
	enabled: boolean;
	includeInput: boolean;
	includeOutput: boolean;
	includeJsonl: boolean;
	includeMetadata: boolean;
	cleanupDays: number;
}
