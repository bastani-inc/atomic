/**
 * RPC protocol types for headless operation.
 *
 * Commands are sent as JSON lines on stdin.
 * Responses and events are emitted as JSON lines on stdout.
 */

import type { AgentMessage, ThinkingLevel } from "@bastani/atomic-agent-core";
import type {
	AuthInfoLink,
	ClassifierApi,
	ClassifierModel,
	CompactorModel,
	Credential,
	OAuthAuthInfo,
	OAuthDeviceCodeInfo,
	OAuthPrompt,
	OAuthSelectPrompt,
} from "@bastani/atomic-ai";
import type { Api, ImageContent, Model } from "@bastani/atomic-ai/compat";
import type {
	ClearedQueue,
	CompactionReason,
	PromptDisposition,
	QueuedInputDisposition,
	SessionRecoveryReport,
	SessionStats,
} from "../../core/agent-session.js";
import type { BashResult } from "../../core/bash-executor.ts";
import type { SerializedCompactionError, VerbatimCompactionResult } from "../../core/compaction/index.ts";
import type { SerializedDebugError } from "../../core/debug-errors.ts";
import type { SerializedDecisionError } from "../../core/decision/errors.js";
import type { ResourceOverlap } from "../../core/diagnostics.ts";
import type { SessionRecoveryReason } from "../../core/extensions/index.js";
import type { ModelFallbackReason } from "../../core/model-resolver-types.ts";
import type { CredentialSynchronizationOperation } from "../../core/model-runtime.js";
import type { OAuthProviderMetadata } from "../../core/oauth-login.ts";
import type { SessionTrustDecisions } from "../../core/project-trust-state.ts";
import type { AuthStatus } from "../../core/provider-composer.ts";
import type { SerializedMissingSessionCwdError } from "../../core/session-cwd.ts";
import type {
	BranchSummaryEntry,
	SessionEntry,
	SessionInfo,
	SessionSummaryEntry,
	SessionTreeNode,
} from "../../core/session-manager.ts";
import type { SourceInfo } from "../../core/source-info.ts";
import type {
	SessionDuplicateEntryError,
	SessionImportResult,
	SessionInvalidParentError,
} from "../../core/storage/session/parent-links.js";
import type { OversizedSessionEntry, SessionHistoryPage } from "../../core/storage/session/types.js";
import type { SubagentRequest, SubagentResponse } from "../../core/subagent-client.js";
import type { AccountUsage, UsageRow } from "../../core/subscription-usage.js";
import type { StopAllBackgroundOutcome } from "../../core/tasks/stop-all.ts";
import type { ToolStatusReport } from "../../core/tool-status.js";
import type { QuestionAnswer, QuestionParams } from "../../core/tools/ask-user-question/tool/types.js";
import type { JsonAgentSessionEvent } from "../json-event.ts";
import type { AgentViewRpcCommand, AgentViewRpcResponse } from "./agent-view-rpc-types.ts";

// ============================================================================
// RPC Commands (stdin)
// ============================================================================

/** A line a resume shows the user, carried from the engine that prepared the resume to the host that renders it. */
export interface RpcResumeNotice {
	readonly type: "info" | "warning";
	readonly message: string;
}

export interface RpcModelCatalog {
	models: Model<Api>[];
	modelError?: string;
	scopedModels: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;
	/** Dedicated compactor models registered in the engine (built-in, `models.json`, and extensions). */
	compactorModels?: CompactorModel[];
	/** Registered classifier models in the engine (built-in, `models.json`, and extensions). */
	classifierModels?: ClassifierModel<ClassifierApi>[];
	/** Extension-registered providers that offer API-key login (`login_provider`). */
	customAuthProviders: Array<{ id: string; name: string }>;
	oauthProviders?: OAuthProviderMetadata[];
	apiKeyLoginProviders?: Array<{ id: string; name: string }>;
	/** Non-stored auth for configured login providers and extension registrations. */
	providerAuthStatuses?: Array<{ provider: string; status: AuthStatus }>;
}

export interface RpcModelRefreshResult extends RpcModelCatalog {
	aborted: boolean;
	errors: Array<{ provider: string; message: string }>;
}
/**
 * The host supplied the API key through the login input form, so echoing it
 * back over the stdout pipe would make this response a second credential
 * egress. Only the metadata a caller needs to confirm the login travels.
 */
export type RpcLoginProviderResult =
	| (RpcModelCatalog & {
			provider: string;
			cancelled: false;
			type: "api_key";
	  })
	| { provider: string; cancelled: true };

export type RpcOAuthLoginProviderResult =
	| (RpcModelCatalog & { provider: string; cancelled: false })
	| { provider: string; cancelled: true };

export type RpcSessionInfo = Omit<SessionInfo, "created" | "modified"> & {
	created: string;
	modified: string;
};

export type RpcHistoryPage = SessionHistoryPage & {
	privateBytes?: import("../../core/storage/session/memory-session-store.js").PrivateMirrorPage;
};
export interface RpcMirrorPosition {
	epoch?: string;
	lastSeq: number;
	preview?: boolean;
}
export interface RpcContextWindow {
	entries: SessionEntry[];
	leafId: string | null;
	/** Only for an unsaved session with archived rows: the generation-pinned cursor and positions of current rows. */
	privateArchive?: {
		sessionId: string;
		cursor: string;
		seqs: number[];
		epoch?: string;
		lastSeq?: number;
		fromSeq?: number;
		summary?: import("../../core/storage/session/session-summary.js").SessionSummaryState;
		firstPage?: RpcHistoryPage;
		preview?: string[];
		overridesOnly?: boolean;
		completeWindow?: boolean;
	};
}
export interface RpcHistoryChunk {
	readonly data: string;
	readonly nextOffset?: number;
}

export type RpcSessionLoadEvent = import("../../core/session-load-events.js").SessionLoadEvent & {
	/** The request that loaded the session, when the load was requested by a command with an id. */
	readonly id?: string;
};

export type RpcCommand =
	// Prompting
	| {
			id?: string;
			type: "prompt";
			message: string;
			images?: ImageContent[];
			streamingBehavior?: "steer" | "followUp";
			/** When the message is queued, the id it is queued with, which the client names it by (see `PromptOptions`). */
			queuedMessageId?: string;
			/** Ephemeral host send id echoed back on user `message_start` for exact echo matching (see `PromptOptions`). */
			originSendId?: string;
	  }
	| { id?: string; type: "steer"; message: string; images?: ImageContent[] }
	| { id?: string; type: "follow_up"; message: string; images?: ImageContent[] }
	| { id?: string; type: "abort" }
	| { id?: string; type: "new_session"; parentSession?: string }
	| { id?: string; type: "delete_session"; sessionId?: string }

	// State
	| { id?: string; type: "get_state" }
	| { id?: string; type: "list_usage_accounts"; subscriptionsOnly?: boolean }
	| {
			id?: string;
			type: "get_usage";
			provider?: string;
			refresh?: boolean;
			observedOnly?: boolean;
			subscriptionsOnly?: boolean;
	  }
	| { id?: string; type: "get_session_summary" }
	| { id?: string; type: "list_sessions" }
	/** `waitedShellOf`: open at the output of the newest shell that subagent waits on, as its waited-shell key does. */
	| { id?: string; type: "open_task_inspector"; taskId?: string; waitedShellOf?: string }
	| { id?: string; type: "stop_all_background" }
	| { id?: string; type: "subagent"; request: SubagentRequest }
	| { id?: string; type: "set_stop_all_notice"; text?: string }
	| { id?: string; type: "open_agent_panel" }
	// A subagent shown on the interactive host's main screen
	| AgentViewRpcCommand

	// Model
	| {
			id?: string;
			type: "set_model";
			provider: string;
			modelId: string;
			persist?: boolean;
			thinkingLevel?: ThinkingLevel;
	  }
	| { id?: string; type: "cycle_model"; direction?: "forward" | "backward"; persist?: boolean }
	| {
			id?: string;
			type: "set_scoped_models";
			models: Array<{ provider: string; modelId: string; thinkingLevel?: ThinkingLevel }>;
			enabledModels?: string[] | null;
	  }
	| { id?: string; type: "get_available_models"; allowPartialResources?: boolean }
	| { id?: string; type: "login_provider"; provider: string; authType?: "api_key" | "oauth"; loginId?: string }
	| {
			id?: string;
			type: "save_provider_credential";
			provider: string;
			credential: Credential;
			/** Fetch the remote catalog before publishing the credential. Defaults to true. */
			refreshCatalog?: boolean;
	  }
	| { id?: string; type: "cancel_login_provider"; provider: string; loginId?: string }
	| { id?: string; type: "logout_provider"; provider: string }
	| { id?: string; type: "refresh_models"; timeoutMs?: number; force?: boolean; allowNetwork?: boolean }

	// Thinking
	| { id?: string; type: "set_thinking_level"; level: ThinkingLevel; persist?: boolean }
	| { id?: string; type: "cycle_thinking_level" }
	| { id?: string; type: "get_available_thinking_levels" }

	// Queue modes
	| { id?: string; type: "set_steering_mode"; mode: "all" | "one-at-a-time" }
	| { id?: string; type: "set_follow_up_mode"; mode: "all" | "one-at-a-time" }

	// Compaction
	| { id?: string; type: "compact"; instructions?: string }
	| { id?: string; type: "set_auto_compaction"; enabled: boolean }
	| { id?: string; type: "set_compaction_model"; model: string; scope?: "global" | "project"; persist?: boolean }
	| { id?: string; type: "set_decision_model"; model: string; scope?: "global" | "project"; persist?: boolean }
	| { id?: string; type: "abort_compaction" }
	| { id?: string; type: "abort_branch_summary" }

	// Extension UI
	| { id?: string; type: "set_extension_ui_capabilities"; questionnaire?: boolean }

	// Debug
	| { id?: string; type: "set_debug"; enabled: boolean }

	// Retry
	| { id?: string; type: "set_auto_retry"; enabled: boolean }
	| { id?: string; type: "abort_retry" }
	| { id?: string; type: "clear_queue" }
	| { id?: string; type: "pause_queued_messages" }
	| { id?: string; type: "resume_queued_messages" }

	// Snapshots
	| {
			id?: string;
			type: "set_snapshots";
			on?: boolean;
			storage?: string | null;
			chain?: string | null;
			credential?: import("../../core/snapshot-storage/types.js").SnapshotCredential;
			scope?: "global" | "project";
			persist?: boolean;
	  }
	| {
			id?: string;
			type: "save_snapshot";
			reason?: import("../../core/snapshots/types.js").SnapshotSaveReason;
			stopBackgroundWork?: boolean;
			newChain?: boolean;
			full?: boolean;
	  }
	| {
			id?: string;
			type: "list_snapshots";
			chain?: string;
	  }
	| ({
			id?: string;
			type: "rollback_snapshot";
			chain?: string;
	  } & import("../../core/snapshots/types.js").SnapshotRollbackTarget)
	| { id?: string; type: "get_saved_files"; entryId: string }
	| { id?: string; type: "restore_files"; generation: number }
	| {
			id?: string;
			type: "fork_snapshot";
			fromChain?: string;
			newChain?: boolean;
			generation?: number;
			snapshotId?: string;
			chain?: string;
	  }

	// Bash
	| { id?: string; type: "bash"; command: string; excludeFromContext?: boolean }
	| { id?: string; type: "user_bash"; command: string; excludeFromContext?: boolean }
	| { id?: string; type: "abort_bash"; requestId?: string }

	// Session
	| { id?: string; type: "get_session_stats" }
	| {
			id?: string;
			type: "get_tools";
			/**
			 * Internal to the interactive engine: its host's startup notice reads only `missing`, so it asks for the status
			 * without the Git section, which only running git can fill.
			 */
			withoutGit?: boolean;
	  }
	| { id?: string; type: "export_html"; outputPath?: string }
	| {
			id?: string;
			type: "switch_session";
			sessionId: string;
			cwdOverride?: string;
			sessionDirectory?: string;
			/**
			 * Internal to the interactive engine: its host created the session just before this switch. Any other RPC
			 * peer's value is ignored.
			 */
			startedSession?: boolean;
	  }
	| { id?: string; type: "import_session"; inputPath: string; cwdOverride?: string }
	| { id?: string; type: "fork"; entryId: string; restoreFiles?: boolean }
	| { id?: string; type: "clone" }
	| { id?: string; type: "get_fork_messages" }
	| { id?: string; type: "get_entries"; since?: string }
	| {
			id?: string;
			type: "get_history_page";
			cursor?: string;
			fromSeq?: number;
			toSeq?: number;
			pageEntries?: number;
			privateCut?: import("../../core/storage/session/memory-session-store.js").PrivateMirrorCut;
	  }
	| { id?: string; type: "get_context_window"; mirror?: RpcMirrorPosition }
	| { id?: string; type: "get_history_chunk"; reference: OversizedSessionEntry; offset: number }
	| { id?: string; type: "get_tree" }
	| { id?: string; type: "get_last_assistant_text" }
	| { id?: string; type: "set_session_name"; name: string }
	| {
			id?: string;
			type: "navigate_tree";
			targetId: string;
			options?: {
				summarize?: boolean;
				customInstructions?: string;
				replaceInstructions?: boolean;
				label?: string;
				restoreFiles?: boolean;
			};
	  }
	| { id?: string; type: "set_label"; entryId: string; label?: string }
	| { id?: string; type: "reload" }
	| { id?: string; type: "start_pending_recovery"; reason?: SessionRecoveryReason }
	| { id?: string; type: "start_pending_recovery_restore"; reason?: SessionRecoveryReason }
	| { id?: string; type: "get_shortcuts" }
	| { id?: string; type: "invoke_shortcut"; key: string }

	// Messages
	| { id?: string; type: "get_messages" }
	/**
	 * Which of the queued messages saved with `ids` the session's store holds after its entry `after` (of generation
	 * `epoch`): `saved` holds the ones found, `absent` the ones the store provably does not hold. One in neither is
	 * unknown. A host asks this after it lost an engine that was delivering them. `sessionId` names another session of the
	 * store than the engine's own, such as a subagent's, and `sessionFile` the file it is kept in when it has its own.
	 */
	| {
			id?: string;
			type: "find_queued_messages";
			ids: string[];
			after: number;
			epoch?: string;
			sessionId?: string;
			sessionFile?: string;
	  }

	// Commands and their live argument completions
	| { id?: string; type: "get_commands" }
	| { id?: string; type: "get_command_completions"; commandName: string; argumentPrefix: string };
// ============================================================================
// RPC Argument Completion
// ============================================================================

export interface RpcAutocompleteItem {
	value: string;
	label: string;
	description?: string;
}

// RPC Slash Command (for get_commands response)
// ============================================================================

/** A command available for invocation via prompt */
export interface RpcSlashCommand {
	/** Command name (without leading slash) */
	name: string;
	/** Human-readable description */
	description?: string;
	/** Whether the engine can evaluate argument completions for this command. */
	hasArgumentCompletions?: boolean;
	/** What kind of command this is */
	source: "extension" | "prompt" | "skill";
	/** Source metadata for the owning resource */
	sourceInfo: SourceInfo;
}

// ============================================================================
// RPC State
// ============================================================================

export interface RpcResourceExtension {
	path: string;
	sourceInfo?: SourceInfo;
	hidden: boolean;
}

export interface RpcSnapshotsState {
	/**
	 * Whether snapshots are turned on, as the highest layer that says so asks: RPC or SDK `on`, `--snapshots`,
	 * `ATOMIC_SNAPSHOTS`, or `snapshots.on` in settings.json.
	 */
	readonly on: boolean;
	/** True only when snapshots are turned on AND snapshot storage is valid: snapshots are being saved. */
	readonly active: boolean;
	/** The layer `on` came from. */
	readonly source: import("../../core/snapshot-storage/config.js").SnapshotSettingLayer;
	readonly storage?: string;
	readonly storageType?: import("../../core/snapshot-storage/types.js").SnapshotStorageKind;
	readonly storageSource: import("../../core/snapshot-storage/config.js").SnapshotSettingLayer;
	readonly chain?: string;
	readonly chainSource?: import("../../core/snapshot-storage/config.js").SnapshotSettingLayer;
	readonly credential?: {
		readonly type: string;
		readonly expiresAt?: string;
		readonly source: "file" | "sdk" | "rpc";
	};
	readonly last?: {
		readonly snapshotId: string;
		readonly savedAt: string;
		readonly generation: number;
		readonly baseId?: string;
		readonly engine?: import("../../core/snapshots/types.js").BlockdiffActiveEngine;
	};
	/** Why snapshots are not active although turned on, or why the snapshot settings do not resolve. */
	readonly configError?: {
		readonly code: import("../../core/snapshots/types.js").SnapshotErrorCode;
		readonly message: string;
	};
	/**
	 * The outcome of the session's last storage check (`set_snapshots`) or save, absent until there is one. A failed
	 * one doesn't change `active`; a later successful save or check replaces it with `ok: true`.
	 */
	readonly lastCheck?: import("../../core/agent-session-snapshots.js").SessionSnapshotLastCheck;
}

/**
 * What `set_snapshots` returns: the session's snapshot state, the same as `get_state.snapshots`, and, when snapshots are
 * active, the result of writing and reading back one test object in the storage, as `atomic snapshots status --check`
 * does. A failed check doesn't change `active`: the next save tries the storage again and reports what it finds.
 */
export interface RpcSetSnapshotsResult extends RpcSnapshotsState {
	readonly check?: {
		/** True when the test object was written and read back. */
		readonly ok: boolean;
		/** Why the check failed, such as `credentials-missing`, `access-denied`, `storage-not-found` or `unreachable`. */
		readonly code?: string;
		readonly message: string;
		readonly latencyMs?: number;
	};
}

export interface RpcSessionState {
	model?: Model<Api>;
	modelFallbackMessage?: string;
	modelFallbackReason?: ModelFallbackReason;
	thinkingLevel: ThinkingLevel;
	isStreaming: boolean;
	/** The pending automatic retry or fallback switch, if its next request has not started yet. */
	retryStatus?: import("../../core/session-retry-status.js").SessionRetryStatus;
	turnStartedAt?: number;
	isCompacting: boolean;
	compactionReason?: CompactionReason;
	compactionStartedAt?: number;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	sessionLocation?: string;
	sessionId: string;
	sessionName?: string;
	autoCompactionEnabled: boolean;
	messageCount: number;
	pendingMessageCount: number;
	queuedMessagesPaused: boolean;
	/** Authoritative engine trust state; absent while the engine is still deciding, and on older RPC peers. */
	projectTrusted?: boolean;
	/** Only while startup trust is pending: whether this folder's own resources may load. Absent on older peers. */
	pendingProjectResourcesTrusted?: boolean;
	/**
	 * Internal to the interactive engine child: the trust decisions it made in its session, answers for this session only
	 * included. They are never saved; the interactive host hands them to an engine it starts to replace this one.
	 */
	trustDecisions?: SessionTrustDecisions;
	/** Interactive engine only: number of trusted legacy recipes after discovery, including temporary packages. */
	legacyWorkflowFileCount?: number;
	resourceOverlaps?: ResourceOverlap[];
	resourceExtensions?: RpcResourceExtension[];
	/** Extensions that failed to load in the last (re)load; absent on older RPC peers. */
	resourceErrors?: Array<{ path: string; error: string }>;
	/** Extension load warnings of the last (re)load; absent on older RPC peers. */
	resourceWarnings?: Array<{ path: string; warning: string }>;
	/** Context and system prompt files the last (re)load could not read; absent on older RPC peers. */
	resourceContextWarnings?: string[];
	/** Effective workspace snapshot configuration (credentials are never included). */
	snapshots?: RpcSnapshotsState;
}

export interface RpcLogoutProviderResult {
	provider: string;
	authStatus: AuthStatus;
	models: Model<Api>[];
	scopedModels?: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;
}

// ============================================================================
// RPC Responses (stdout)
// ============================================================================

/**
 * Every RPC command, plus those only the terminal UI's engine sends to the RPC process it runs a session in. The engine's
 * commands are not part of the RPC protocol: the package doesn't export this type, and no other client needs them.
 */
export type EngineRpcCommand =
	| RpcCommand
	/** The engine steps out of its session's worktree for the session's last save, and back. */
	| { id?: string; type: "leave_worktree_folder" }
	/** `detached`: whether the save detached the worktree, so the engine checks it is mounted again before going back. */
	| { id?: string; type: "return_to_worktree_folder"; detached?: boolean };

export interface RpcPersistedModelDefaults {
	provider: string;
	modelId: string;
	thinkingLevel: ThinkingLevel;
	defaultThinkingLevel: ThinkingLevel;
}

export type RpcResponse =
	// Prompting
	| { id?: string; type: "response"; command: "prompt"; success: true; data: { disposition: PromptDisposition } }
	| { id?: string; type: "response"; command: "steer"; success: true; data: { disposition: QueuedInputDisposition } }
	| {
			id?: string;
			type: "response";
			command: "follow_up";
			success: true;
			data: { disposition: QueuedInputDisposition };
	  }
	| { id?: string; type: "response"; command: "abort"; success: true }
	| { id?: string; type: "response"; command: "new_session"; success: true; data: { cancelled: boolean } }
	| { id?: string; type: "response"; command: "delete_session"; success: true }

	// State
	| { id?: string; type: "response"; command: "get_state"; success: true; data: RpcSessionState }
	| { id?: string; type: "response"; command: "list_usage_accounts"; success: true; data: { accounts: UsageRow[] } }
	| { id?: string; type: "response"; command: "get_usage"; success: true; data: { accounts: AccountUsage[] } }
	| {
			id?: string;
			type: "response";
			command: "get_session_summary";
			success: true;
			data: { summary: SessionSummaryEntry | null };
	  }
	| { id?: string; type: "response"; command: "list_sessions"; success: true; data: { sessions: RpcSessionInfo[] } }
	| { id?: string; type: "response"; command: "open_task_inspector"; success: true }
	| { id?: string; type: "response"; command: "open_agent_panel"; success: true }
	| { id?: string; type: "response"; command: "subagent"; success: true; data: SubagentResponse }
	| AgentViewRpcResponse
	| { id?: string; type: "response"; command: "set_stop_all_notice"; success: true }
	| {
			id?: string;
			type: "response";
			command: "stop_all_background";
			success: true;
			data: StopAllBackgroundOutcome;
	  }

	// Model
	| {
			id?: string;
			type: "response";
			command: "set_model";
			success: true;
			data: Model<Api> & { persistedDefaults?: RpcPersistedModelDefaults };
	  }
	| {
			id?: string;
			type: "response";
			command: "cycle_model";
			success: true;
			data: {
				model: Model<Api>;
				thinkingLevel: ThinkingLevel;
				isScoped: boolean;
				persistedDefaults?: RpcPersistedModelDefaults;
			} | null;
	  }
	| {
			id?: string;
			type: "response";
			command: "set_scoped_models";
			success: true;
			data: RpcModelCatalog;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_available_models";
			success: true;
			data: RpcModelCatalog;
	  }
	| {
			id?: string;
			type: "response";
			command: "refresh_models";
			success: true;
			data: RpcModelRefreshResult;
	  }
	| {
			id?: string;
			type: "response";
			command: "login_provider";
			success: true;
			data: RpcLoginProviderResult | RpcOAuthLoginProviderResult;
	  }
	| {
			id?: string;
			type: "response";
			command: "save_provider_credential";
			success: true;
			data: RpcModelCatalog;
	  }
	| { id?: string; type: "response"; command: "cancel_login_provider"; success: true }
	| {
			id?: string;
			type: "response";
			command: "logout_provider";
			success: true;
			data: RpcLogoutProviderResult;
	  }

	// Thinking — data-less success remains valid for older clients; isolated persist
	// reads the optional ACK when present.
	| { id?: string; type: "response"; command: "set_thinking_level"; success: true }
	| {
			id?: string;
			type: "response";
			command: "set_thinking_level";
			success: true;
			data: { level: ThinkingLevel; provider?: string; modelId?: string };
	  }
	| {
			id?: string;
			type: "response";
			command: "cycle_thinking_level";
			success: true;
			data: { level: ThinkingLevel } | null;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_available_thinking_levels";
			success: true;
			data: { levels: ThinkingLevel[] };
	  }

	// Queue modes
	| { id?: string; type: "response"; command: "set_steering_mode"; success: true }
	| { id?: string; type: "response"; command: "set_follow_up_mode"; success: true }

	// Compaction
	| { id?: string; type: "response"; command: "compact"; success: true; data: VerbatimCompactionResult }
	| { id?: string; type: "response"; command: "set_auto_compaction"; success: true }
	| { id?: string; type: "response"; command: "set_compaction_model"; success: true }
	| { id?: string; type: "response"; command: "set_decision_model"; success: true }
	| { id?: string; type: "response"; command: "abort_compaction"; success: true }
	| { id?: string; type: "response"; command: "abort_branch_summary"; success: true }

	// Extension UI
	| { id?: string; type: "response"; command: "set_extension_ui_capabilities"; success: true }

	// Debug
	| { id?: string; type: "response"; command: "set_debug"; success: true }

	// Retry
	| { id?: string; type: "response"; command: "set_auto_retry"; success: true }
	| { id?: string; type: "response"; command: "abort_retry"; success: true }
	| { id?: string; type: "response"; command: "set_snapshots"; success: true; data: RpcSetSnapshotsResult }
	| {
			id?: string;
			type: "response";
			command: "save_snapshot";
			success: true;
			data: import("../../core/snapshots/types.js").SnapshotSaveReport;
	  }
	| {
			id?: string;
			type: "response";
			command: "list_snapshots";
			success: true;
			data: {
				readonly chain: string;
				readonly head?: import("../../core/snapshots/types.js").SnapshotHeadSummary;
				readonly generations: readonly import("../../core/snapshots/types.js").SnapshotGenerationRecord[];
			};
	  }
	| {
			id?: string;
			type: "response";
			command: "rollback_snapshot";
			success: true;
			data: import("../../core/snapshots/types.js").SnapshotRestoreReport;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_saved_files";
			success: true;
			data: { saved: import("../../core/snapshots/types.js").SavedFilesAtEntry | null };
	  }
	| {
			id?: string;
			type: "response";
			command: "restore_files";
			success: true;
			data: import("../../core/snapshots/types.js").RestoreFilesReport;
	  }
	| {
			id?: string;
			type: "response";
			command: "fork_snapshot";
			success: true;
			data: import("../../core/snapshots/types.js").ForkSnapshotReport;
	  }
	| {
			id?: string;
			type: "response";
			command: "clear_queue";
			success: true;
			data: ClearedQueue;
	  }
	| { id?: string; type: "response"; command: "pause_queued_messages"; success: true }
	| { id?: string; type: "response"; command: "resume_queued_messages"; success: true; data: { released: boolean } }

	// Bash
	| { id?: string; type: "response"; command: "bash"; success: true; data: BashResult }
	| { id?: string; type: "response"; command: "user_bash"; success: true; data: BashResult }
	| { id?: string; type: "response"; command: "abort_bash"; success: true }

	// Session
	| { id?: string; type: "response"; command: "get_session_stats"; success: true; data: SessionStats }
	| { id?: string; type: "response"; command: "get_tools"; success: true; data: ToolStatusReport }
	| {
			id?: string;
			type: "response";
			command: "import_session";
			success: true;
			data: SessionImportResult & { notices?: readonly RpcResumeNotice[] };
	  }
	| { id?: string; type: "response"; command: "export_html"; success: true; data: { path: string } }
	| {
			id?: string;
			type: "response";
			command: "switch_session";
			success: true;
			data: { cancelled: boolean; notices?: readonly RpcResumeNotice[] };
	  }
	| {
			id?: string;
			type: "response";
			command: "fork";
			success: true;
			data: { text: string; cancelled: boolean } & RpcFilesRestoreOutcome;
	  }
	| { id?: string; type: "response"; command: "clone"; success: true; data: { cancelled: boolean } }
	| {
			id?: string;
			type: "response";
			command: "get_fork_messages";
			success: true;
			data: { messages: Array<{ entryId: string; text: string }> };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_entries";
			success: true;
			data: { entries: SessionEntry[]; leafId: string | null };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_history_page";
			success: true;
			data: RpcHistoryPage;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_tree";
			success: true;
			data: { tree: SessionTreeNode[]; leafId: string | null };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_context_window";
			success: true;
			data: RpcContextWindow;
	  }
	| { id?: string; type: "response"; command: "get_history_chunk"; success: true; data: RpcHistoryChunk }
	| {
			id?: string;
			type: "response";
			command: "get_last_assistant_text";
			success: true;
			data: { text: string | null };
	  }
	| { id?: string; type: "response"; command: "set_session_name"; success: true }
	| {
			id?: string;
			type: "response";
			command: "navigate_tree";
			success: true;
			data: {
				cancelled: boolean;
				aborted?: boolean;
				editorText?: string;
				summaryEntry?: BranchSummaryEntry;
			} & RpcFilesRestoreOutcome;
	  }
	| { id?: string; type: "response"; command: "set_label"; success: true; data: { entryId: string } }
	| { id?: string; type: "response"; command: "reload"; success: true }
	| { id?: string; type: "response"; command: "start_pending_recovery"; success: true; data: SessionRecoveryReport }
	| {
			id?: string;
			type: "response";
			command: "start_pending_recovery_restore";
			success: true;
			data: SessionRecoveryReport;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_shortcuts";
			success: true;
			data: { shortcuts: Array<{ key: string; description?: string }> };
	  }
	| { id?: string; type: "response"; command: "invoke_shortcut"; success: true }

	// Messages
	| { id?: string; type: "response"; command: "get_messages"; success: true; data: { messages: AgentMessage[] } }
	| {
			id?: string;
			type: "response";
			command: "find_queued_messages";
			success: true;
			data: { saved: string[]; absent: string[] };
	  }

	// Commands
	| {
			id?: string;
			type: "response";
			command: "get_commands";
			success: true;
			data: { commands: RpcSlashCommand[] };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_command_completions";
			success: true;
			data: { completions: RpcAutocompleteItem[] | null };
	  }

	// Error response (any command can fail)
	| ({
			id?: string;
			type: "response";
			command: string;
			success: false;
			error: string;
	  } & RpcErrorDetails);

/** Every RPC response, plus the answers to {@link EngineRpcCommand}'s engine-only commands. */
export type EngineRpcResponse =
	| RpcResponse
	| { id?: string; type: "response"; command: "leave_worktree_folder"; success: true; data: { left: boolean } }
	| {
			id?: string;
			type: "response";
			command: "return_to_worktree_folder";
			success: true;
			data: { returned: boolean };
	  };

/** Typed failure details an error response may carry, rehydrated by the RPC client. */
export type RpcErrorDetails =
	| { errorCode?: undefined; errorDetails?: undefined }
	| {
			errorCode: "credential_synchronization";
			errorDetails: { providerId: string; operation: CredentialSynchronizationOperation };
	  }
	| { errorCode: "compaction_error"; errorDetails: SerializedCompactionError }
	| { errorCode: "decision_error"; errorDetails: SerializedDecisionError }
	| { errorCode: "debug_error"; errorDetails: SerializedDebugError }
	| {
			errorCode: "damaged_parent_link";
			errorDetails: Pick<SessionInvalidParentError, "entryId" | "parentId" | "reason">;
	  }
	| { errorCode: "duplicate_history_entry"; errorDetails: Pick<SessionDuplicateEntryError, "entryId"> }
	| {
			errorCode: "session_already_open";
			errorDetails: { sessionId: string; pid: number; host: string; exitCode: number };
	  }
	// A resume or import whose session's working directory is gone keeps its typed error, so the host can offer
	// to continue or fork instead of reporting a failure
	| { errorCode: "missing_session_cwd"; errorDetails: SerializedMissingSessionCwdError }
	| {
			errorCode: "snapshot_error";
			errorDetails: {
				code: import("../../core/snapshots/types.js").SnapshotErrorCode;
				retryable: boolean;
				conflict?: import("../../core/snapshots/types.js").SnapshotChainConflictDetail;
				headGeneration?: number;
				expectedGeneration?: number;
				headUpdatedAt?: string;
			};
	  };

// ============================================================================
// RPC Events (stdout)
// ============================================================================

/** Events streamed by RPC mode as session activity occurs. */
export type RpcEvent = Exclude<JsonAgentSessionEvent, { loadId: string }> | RpcSessionLoadEvent;

/** Exit code of an RPC process whose shutdown failed after a clean stdin close or shutdown request. */
export const RPC_SHUTDOWN_FAILED_EXIT_CODE = 1;

/** The last line an RPC process writes when disposing its session failed; the process then exits with `exitCode`. */
export interface RpcShutdownErrorEvent {
	type: "shutdown_error";
	/** The failure's message. */
	error: string;
	/** The failure's code, such as `ShutdownFailed`, when it has one. */
	code?: string;
	/** Messages of the cleanup steps that failed, when the failure aggregates several. */
	errors?: string[];
	exitCode: number;
}

// ============================================================================
// Extension UI Events (stdout)
// ============================================================================
type RpcOAuthUIEnvelope = { type: "extension_ui_request"; id: string; provider: string; loginId: string };

export type RpcExtensionUIRequest =
	| { type: "extension_ui_request"; id: string; method: "select"; title: string; options: string[]; timeout?: number }
	| { type: "extension_ui_request"; id: string; method: "confirm"; title: string; message: string; timeout?: number }
	| {
			type: "extension_ui_request";
			id: string;
			method: "input";
			title: string;
			placeholder?: string;
			timeout?: number;
	  }
	| { type: "extension_ui_request"; id: string; method: "editor"; title: string; prefill?: string }
	| { type: "extension_ui_request"; id: string; method: "cancel" }
	| {
			type: "extension_ui_request";
			id: string;
			method: "questionnaire";
			questions: QuestionParams["questions"];
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "notify";
			message: string;
			notifyType?: "info" | "warning" | "error";
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setStatus";
			statusKey: string;
			statusText: string | undefined;
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setWidget";
			widgetKey: string;
			widgetLines: string[] | undefined;
			widgetPlacement?: "aboveEditor" | "belowEditor";
			widgetScroll?: { maxHeight: number; maxHeightFraction?: number };
	  }
	| { type: "extension_ui_request"; id: string; method: "setTitle"; title: string }
	| { type: "extension_ui_request"; id: string; method: "set_editor_text"; text: string }
	| (RpcOAuthUIEnvelope & { method: "oauth_auth"; info: OAuthAuthInfo })
	| (RpcOAuthUIEnvelope & { method: "oauth_device_code"; info: OAuthDeviceCodeInfo })
	| (RpcOAuthUIEnvelope & { method: "oauth_progress"; message: string })
	| (RpcOAuthUIEnvelope & { method: "oauth_info"; message: string; links: AuthInfoLink[] })
	| (RpcOAuthUIEnvelope & { method: "oauth_prompt"; prompt: OAuthPrompt })
	| (RpcOAuthUIEnvelope & { method: "oauth_select"; prompt: OAuthSelectPrompt })
	| (RpcOAuthUIEnvelope & { method: "oauth_manual_code" })
	| (RpcOAuthUIEnvelope & { method: "oauth_manual_code_cancel" });

// ============================================================================
// Extension UI Commands (stdin)
// ============================================================================

/** Response to an extension UI request */
export type RpcExtensionUIResponse =
	| { type: "extension_ui_response"; id: string; value: string }
	| { type: "extension_ui_response"; id: string; confirmed: boolean }
	| { type: "extension_ui_response"; id: string; answers: QuestionAnswer[] }
	| { type: "extension_ui_response"; id: string; cancelled: true };

// ============================================================================
// Helper type for extracting command types
// ============================================================================

export type RpcCommandType = RpcCommand["type"];

/** What `restoreFiles` did on `navigate_tree` or `fork`: one of these when it was asked for and there was something to restore. */
export interface RpcFilesRestoreOutcome {
	filesRestored?: import("../../core/snapshots/types.js").RestoreFilesReport;
	filesRestoreError?: import("../../core/agent-session-tree.ts").FilesRestoreError;
}
