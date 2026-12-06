import type { AgentMessage } from "@bastani/atomic-agent-core";
import type {
	AssistantMessage,
	ImageContent,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@bastani/atomic-ai/compat";
import type { CustomMessage } from "./messages.ts";
import type { SessionManager } from "./session-manager-core.ts";
import { SESSION_FORMAT_VERSION, type SessionRecordHeader } from "./storage/session/types.js";
import type {
	WorktreeRestoreWarning,
	WorktreeRootMapping,
	WorktreeSnapshot,
	WorktreeUnrestored,
} from "./worktree-snapshot/types.ts";

/** A restore warning that depends on the host and the moment of the restore rather than on the snapshot. */
export type WorktreeRestoreHostWarning = Extract<
	WorktreeRestoreWarning,
	{ readonly code: "lfs-objects-unavailable" | "stale-restore-retained" }
>;

export const CURRENT_SESSION_VERSION = SESSION_FORMAT_VERSION;

/**
 * Legacy linkage in stored session headers. Kept for storage compatibility; new sessions do not write it.
 */
export interface SessionWorkflowMetadata {
	runId: string;
	stageId: string;
	stageName: string;
}

export interface SessionHeader extends SessionRecordHeader {
	type: "session";
}

export interface NewSessionOptions {
	id?: string;
	parentSession?: string;
	/**
	 * Mark the new session internal: `/resume`, `atomic -r`, `-c` and `history://sessions` leave it out, and it can still
	 * be opened by its ID. A subagent's own session is created this way in its parent's store.
	 */
	internal?: boolean;
}

export interface SessionOpenOptions {
	/**
	 * `"tail"`, the default, opens the session at its current context window; read older entries with `readHistory()`
	 * or `readEntry(id)`. `"full"` loads every stored entry into the manager and keeps it there; use it only when
	 * every entry must stay in memory.
	 */
	readonly history?: "tail" | "full";
	/** The entry to resume from instead of the current leaf. */
	readonly leafId?: string;
}

export interface SessionEntryBase {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
}

export interface SessionMessageEntry extends SessionEntryBase {
	type: "message";
	message: AgentMessage;
	/**
	 * For a user message that was queued (steering or follow-up), the id it was queued with: after an engine that was
	 * delivering it is lost, its replacement finds whether it was saved by this id.
	 */
	queuedMessageId?: string;
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
	type: "thinking_level_change";
	thinkingLevel: string;
}

/** Why a model fallback moved a session off the model its turn asked for. */
export interface ModelFallbackRecord {
	/** The model the turn was asked to run on, as `provider/model`. */
	requested: string;
	/** The model that failed, as `provider/model`. */
	from: string;
	/** The failure that moved the session on. */
	reason: string;
	skipped?: {
		model: string;
		provider: string;
		reason: "no-credentials" | "auth-failed" | "rate-limited" | "quota-exhausted";
	}[];
}

export interface ModelChangeEntry extends SessionEntryBase {
	type: "model_change";
	provider: string;
	modelId: string;
	/** Present when a model fallback made this change. */
	fallback?: ModelFallbackRecord;
}

/**
 * Per-axis lookup result for the active branch's latest setting change after a given sequence position:
 * - `"found"`: the latest active-branch change after `afterSeq` is held in memory at `seq`.
 * - `"none"`: the manager vouches that no active-branch change of this axis exists after `afterSeq`.
 * - `"not-held"`: partial history or an unvouched resume plan omitted entries that could carry a change after `afterSeq`.
 */
export type LatestBranchSetting<T extends SessionEntry> =
	| { readonly status: "found"; readonly entry: T; readonly seq: number }
	| { readonly status: "none" }
	| { readonly status: "not-held" };

/** Per-axis result of `SessionManager.getLatestBranchSettingsWithProvenance(afterSeq)`. */
export interface LatestBranchSettings {
	readonly model: LatestBranchSetting<ModelChangeEntry>;
	readonly thinkingLevel: LatestBranchSetting<ThinkingLevelChangeEntry>;
}

export interface UsageEntry extends SessionEntryBase {
	type: "usage";
	kind: string;
	provider: string;
	model: string;
	usage: Usage;
	note?: string;
}

/** Durable compaction boundary. Active entries carry `details.strategy === "verbatim-lines"`. */
export interface CompactionEntry<T = unknown> extends SessionEntryBase {
	type: "compaction";
	summary: string;
	/** First context-visible tail entry, or null when the durable summary replaces the entire pre-boundary transcript. */
	firstKeptEntryId: string | null;
	/** Source of the history link a legacy boundary synthesizes when replayed in a fork. */
	recallSessionId?: string;
	tokensBefore: number;
	/**
	 * Last entry the boundary covers, when it was placed before a turn that still waited on a tool result (or, in an
	 * older session, when a background compaction committed it after more entries were appended). Entries after it
	 * and before the boundary replay unchanged. Absent: the boundary covers every entry before it.
	 */
	coveredThroughEntryId?: string;
	details?: T;
	/** Aggregate usage from model calls that produced this boundary. */
	usage?: Usage;
	/** True when the compacted text was supplied by an extension hook. */
	fromHook?: boolean;
	/** Replayed system instructions and tool state at this boundary. */
	systemMessage?: SystemMessage;
}

/** @deprecated Legacy archival statistics; never produced or applied. */
export interface ContextCompactionStats {
	objectsBefore: number;
	objectsAfter: number;
	objectsDeleted: number;
	tokensBefore: number;
	tokensAfter: number;
	percentReduction: number;
}

/** @deprecated Legacy archival record; never produced or applied. */
export interface ContextCompactionEntry extends SessionEntryBase {
	type: "context_compaction";
	promptVersion: 1;
	deletedTargets: Array<
		{ kind: "entry"; entryId: string } | { kind: "content_block"; entryId: string; blockIndex: number }
	>;
	protectedEntryIds: string[];
	stats: ContextCompactionStats;
	backupPath?: string;
}

export interface BranchSummaryEntry<T = unknown> extends SessionEntryBase {
	type: "branch_summary";
	fromId: string;
	summary: string;
	/** Extension-specific data (not sent to LLM) */
	details?: T;
	/** Usage from the model call that generated this summary. */
	usage?: Usage;
	/** True if generated by an extension, false if generated by Atomic. */
	fromHook?: boolean;
}

/**
 * Custom entry for extensions to store extension-specific data in the session.
 * Use customType to identify your extension's entries.
 *
 * Purpose: Persist extension state across session reloads. On reload, extensions can
 * scan entries for their customType and reconstruct internal state.
 *
 * Does NOT participate in LLM context (ignored by buildSessionContext).
 * For injecting content into context, see CustomMessageEntry.
 */
export interface CustomEntry<T = unknown> extends SessionEntryBase {
	type: "custom";
	customType: string;
	data?: T;
}

/** Label entry for user-defined bookmarks/markers on entries. */
export interface LabelEntry extends SessionEntryBase {
	type: "label";
	targetId: string;
	label: string | undefined;
}

/** Session metadata entry (e.g., user-defined display name). */
export interface SessionInfoEntry extends SessionEntryBase {
	type: "session_info";
	name?: string;
}

/**
 * Session name read state, mirroring pi's has_session_name / session_name pair
 * (upstream 7bdb16c2): the fact that a session was ever named is separate from the
 * name it currently holds. The distinction is already durable in the JSONL — a clear
 * appends a `session_info` entry with an empty name, a never-named session has none —
 * so this is a read-side shape, not a storage change.
 *
 * - `{ hasName: false }` — no `session_info` entry exists; the session was never named.
 * - `{ hasName: true }` — the latest `session_info` entry has an empty name; the session
 *   was named and then cleared.
 * - `{ hasName: true, name: "…" }` — the session currently holds this name.
 */
export interface SessionNameState {
	/** True when a `session_info` entry exists, even if its latest name is empty (cleared). */
	hasName: boolean;
	/** Current name. Undefined for both a cleared and a never-named session. */
	name?: string;
}

/** Session summary metadata entry. */
export interface SessionSummaryEntry extends SessionEntryBase {
	type: "session_summary";
	summary: string;
	summarizedThroughId: string;
	usage?: Usage;
}

/**
 * Custom message entry for extensions to inject messages into LLM context.
 * Use customType to identify your extension's entries.
 *
 * Unlike CustomEntry, this usually participates in LLM context.
 * The content is converted to a user message in buildSessionContext() unless
 * excludeFromContext is true. Use details for extension-specific metadata (not sent to LLM).
 *
 * display controls TUI rendering:
 * - false: hidden entirely
 * - true: rendered with distinct styling (different from user messages)
 */
export interface ProtectedReconciliationMarker {
	delivery: "steer" | "followUp";
}

export interface CustomMessageEntry<T = unknown> extends SessionEntryBase {
	type: "custom_message";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	details?: T;
	display: boolean;
	excludeFromContext?: boolean;
	/** Stable producer identity for idempotent delivery of external messages. */
	stageAdmissionKey?: string;
	/** Internal crash-recovery marker for a model-facing protected turn. */
	protectedReconciliation?: ProtectedReconciliationMarker;
}

/** Content that an append-only context edit may replace without changing message metadata. */
export type ContextEditableContent =
	| UserMessage["content"]
	| AssistantMessage["content"]
	| ToolResultMessage["content"]
	| CustomMessage["content"];

/** Append-only change to one earlier entry's contribution to model context. */
export interface ContextEditEntry extends SessionEntryBase {
	type: "context_edit";
	targetId: string;
	/** Null omits the target from model context. A value replaces only its content. */
	replacement: { content: ContextEditableContent } | null;
}

/**
 * The repository state of one checkout at the end of a turn that ran a file-writing tool. `snapshot` is present when
 * the state changed; an entry without it refers to the earlier entry whose snapshot has the same `snapshotId`.
 * `restore` marks the entry written when that snapshot was restored on this host into `root`.
 */
export interface WorktreeSnapshotEntry extends SessionEntryBase {
	type: "worktree_snapshot";
	root: string;
	snapshotId: string;
	snapshot?: WorktreeSnapshot;
	restore?: WorktreeRootMapping;
	/** What the restore in `restore` reported that its snapshot record cannot reproduce: LFS objects it could not fetch, and leftovers of interrupted restores on this host. */
	restoreWarnings?: WorktreeRestoreHostWarning[];
	/** Present on the entry written when a resume continued without restoring this checkout (#4733). */
	unrestored?: WorktreeUnrestored;
	/** How long the turn's capture of this checkout took, in milliseconds; present on entries a turn's capture wrote. */
	captureMs?: number;
	/**
	 * Present on an entry a resume wrote to take a capture one of the session's subagents recorded of this checkout:
	 * when the subagent's session recorded it. A later resume compares the session's captures and its subagents' by it.
	 */
	capturedAt?: string;
	/**
	 * The snapshot a resume could restore only partly into this checkout (#4922): this entry records the partly restored
	 * worktree as it is now, and `degradedFrom` stays the checkout's restore target, kept by collection, until a resume
	 * restores it fully, `discardDegradedRestore` releases it, or 30 days have passed since the partial restore. On the
	 * entry of a full restore that carried that worktree's work over (`restore.degradedWork`), it names the snapshot of
	 * that work, which collection keeps until the merged worktree is recorded or, when the work conflicted, until
	 * `discardDegradedRestore` releases it (#5009).
	 */
	degradedFrom?: string;
	/**
	 * Base64 patch and bundle content by SHA-256, carried by exported session files so a moved file is complete.
	 * Import verifies each hash and moves the content into the store's blob table.
	 */
	blobs?: Record<string, string>;
}

/** Session entry - has id/parentId for tree structure (returned by "read" methods in SessionManager) */
export type SessionEntry =
	| SessionMessageEntry
	| ThinkingLevelChangeEntry
	| ModelChangeEntry
	| UsageEntry
	| CompactionEntry
	| ContextCompactionEntry
	| BranchSummaryEntry
	| CustomEntry
	| CustomMessageEntry
	| ContextEditEntry
	| LabelEntry
	| SessionInfoEntry
	| SessionSummaryEntry
	| WorktreeSnapshotEntry;

/** Raw file entry (includes header) */
export type FileEntry = SessionHeader | SessionEntry;

/** Tree node for getTree() - defensive copy of session structure */
export interface SessionTreeNode {
	entry: SessionEntry;
	children: SessionTreeNode[];
	/** Resolved label for this entry, if any */
	label?: string;
	/** Timestamp of the latest label change for this entry, if any */
	labelTimestamp?: string;
}

export interface ProjectedSessionEntry {
	/** Raw append-only entry that owns this projected contribution. */
	sourceEntry: SessionEntry;
	/** Model-visible messages after context edits. Empty for state-only entries and omissions. */
	messages: AgentMessage[];
}

export interface SessionProjection {
	entries: ProjectedSessionEntry[];
	messages: AgentMessage[];
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
}

export interface SessionContext {
	messages: AgentMessage[];
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
}

export interface SessionInfo {
	path: string;
	id: string;
	/** Working directory where the session was started. Empty string for old sessions. */
	cwd: string;
	/**
	 * User-defined display name from session_info entries. Undefined both for a
	 * never-named session and for one whose name was cleared; `hasName` separates them.
	 */
	name?: string;
	/** True when a session_info entry exists, even if the name was later cleared. */
	hasName?: boolean;
	/** Path to the parent session (if this session was forked). */
	parentSessionPath?: string;
	/** True when this session was created by automated machinery. */
	internal?: boolean;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
	/** Latest stored generated resume summary. */
	summary?: string;
	summarizedThroughId?: string;
	allMessagesText: string;
	/** Optional semantic color for synthetic selector rows. */
	messageColor?: "success" | "warning" | "accent" | "error";
	/** Synthetic selector rows: the row's first line, in place of the name or first message. */
	title?: string;
	/** Synthetic selector rows: the row's dim second line, in place of age · messages · summary. */
	detail?: string;
	canDelete?: boolean;
}

export type SessionListProgress = (loaded: number, total: number, partialSessions?: readonly SessionInfo[]) => void;

/**
 * @internal Where a session's held history stood: see `SessionManager.getHistoryRevision()`. It refers to the held
 * entries weakly, so it never keeps a window a compaction or reopen released.
 */
export interface SessionHistoryRevision {
	readonly entries: WeakRef<readonly FileEntry[]>;
	readonly length: number;
	readonly leafId: string | null;
}

export type ReadonlySessionManager = Pick<
	SessionManager,
	| "getCwd"
	| "getSessionDir"
	| "usesDefaultSessionDir"
	| "getSessionId"
	| "getSessionStore"
	| "getSessionFile"
	| "getLeafId"
	| "getLeafEntry"
	| "getEntry"
	| "getLabel"
	| "getBranch"
	| "captureFork"
	| "buildContextEntries"
	| "buildSessionProjection"
	| "getHeader"
	| "getEntries"
	| "getTree"
	| "getSessionName"
	| "getSessionNameState"
	| "getWorktreeRootMappings"
	| "getWorktreePathContinuations"
	| "hasFullHistory"
	| "loadFullHistory"
	| "getOmittedHistoryTotals"
	| "getEntrySeq"
	| "findEntrySeq"
	| "readEntry"
	| "readHistory"
	| "readHistoryChunks"
	| "getLastSeq"
	| "getSessionRecoveryState"
	| "getArchivedChildCatalog"
	| "readArchivedChildRecord"
	| "getAdmissionKeys"
	| "readOpenWorkflowIds"
>;
