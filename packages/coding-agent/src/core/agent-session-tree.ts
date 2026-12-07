import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import { authForStream } from "./agent-session-models.ts";
import { beginSessionRestoreFiles } from "./agent-session-snapshots.js";
import { collectEntriesForBranchSummary, generateBranchSummary } from "./compaction/index.ts";
import type { SessionBeforeTreeResult, TreePreparation } from "./extensions/index.js";
import { redactSessionErrorText } from "./request-secret-redaction.ts";
import { assertSessionOpen } from "./session-lifecycle-work.ts";
import type { BranchSummaryEntry } from "./session-manager.ts";
import { SessionHistoryNotLoadedError } from "./session-manager-errors.js";
import type { SnapshotCallerSurface } from "./snapshot-storage/errors.js";
import {
	type PendingRestoreFiles,
	type RestoreFilesReport,
	type SnapshotErrorCode,
	toSnapshotError,
} from "./snapshots/index.js";
import { createSummarizationRetryCallbacks } from "./summarization-retry.ts";

/**
 * The session manager's save of a changed display name, looked up by its global key rather than imported, so a process
 * updated in place that still runs an older session manager saves every name as before.
 */
const saveSessionNameIfChanged = Symbol.for("@bastani/atomic/session-manager/save-session-name-if-changed@1");

export async function setSessionName(this: AgentSession, name: string): Promise<void> {
	// Naming the session what it is already called saves nothing and changes nothing: a subagent's start names its
	// session from more than one place, and each save waits for the session database (#7133). The manager decides behind
	// the session's earlier writes, so an overlapping rename still ends on the name set last.
	const saveIfChanged = (this.sessionManager as unknown as Record<symbol, unknown>)[saveSessionNameIfChanged] as
		| ((name: string) => Promise<boolean>)
		| undefined;
	if (typeof saveIfChanged === "function") {
		if (!(await saveIfChanged.call(this.sessionManager, name))) return;
	} else await this.sessionManager.appendSessionInfo(name);
	const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
	this._emit(event);
	void this._extensionRunner.emit(event);
}

// =========================================================================
// Tree Navigation
// =========================================================================

/**
 * Navigate to a different node in the session tree.
 * Unlike fork() which creates a new session file, this stays in the same file.
 *
 * @param targetId The entry ID to navigate to
 * @param options.summarize Whether user wants to summarize abandoned branch
 * @param options.customInstructions Custom instructions for summarizer
 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
 * @param options.label Label to attach to the branch summary entry
 * @returns Result with editorText (if user message) and cancelled status
 */

/** Options of `AgentSession.navigateTree`. */
export interface NavigateTreeOptions {
	/** If true, summarizes the branch being left. */
	summarize?: boolean;
	customInstructions?: string;
	/** If true, `customInstructions` replaces the default summary prompt instead of adding to it. */
	replaceInstructions?: boolean;
	/** A label for the branch summary entry. */
	label?: string;
	/**
	 * If true and the point the move lands on has saved files that differ from the current ones
	 * (`session.snapshots.savedFilesAt`), also restores the worktree's files to that point, after saving the current
	 * files where the conversation was. If false or absent, no file changes.
	 */
	restoreFiles?: boolean;
	/**
	 * @internal The surface that asked, when it isn't the SDK: the RPC host passes "rpc", so a refused save before a
	 * restore of files names the options an RPC client sends.
	 */
	surface?: SnapshotCallerSurface;
}

/** Why restoring files with a move failed. */
export interface FilesRestoreError {
	readonly code: SnapshotErrorCode;
	readonly message: string;
	/**
	 * Present when files had started to change before the failure, so some are from the restored version and some from
	 * before: the version that holds the files from before. Restoring files at the same point again finishes it.
	 */
	readonly previousGeneration?: number;
}

/** The result of `AgentSession.navigateTree`. */
export interface NavigateTreeResult {
	editorText?: string;
	cancelled: boolean;
	aborted?: boolean;
	summaryEntry?: BranchSummaryEntry;
	/** Present when `restoreFiles` restored the files. */
	filesRestored?: RestoreFilesReport;
	/**
	 * Present when `restoreFiles` was asked for and the files could not be restored; the conversation still moved.
	 * `previousGeneration` is present when some files had already changed.
	 */
	filesRestoreError?: FilesRestoreError;
}

/**
 * Saves the current files and prepares the restore of `entryId`'s saved files, when `restoreFiles` asks for it and
 * there is something to restore. A refusal (the save failed) comes back as `error`, and nothing changes.
 */
export async function prepareFilesRestore(
	session: AgentSession,
	entryId: string,
	restoreFiles: boolean | undefined,
	surface?: SnapshotCallerSurface,
): Promise<{ readonly pending?: PendingRestoreFiles; readonly error?: FilesRestoreError }> {
	if (restoreFiles !== true) return {};
	try {
		const saved = await session.snapshots.savedFilesAt(entryId);
		if (saved === undefined || saved.isCurrent) return {};
		return {
			pending: await beginSessionRestoreFiles(session, {
				generation: saved.generation,
				...(surface !== undefined ? { surface } : {}),
			}),
		};
	} catch (error) {
		const err = toSnapshotError(error);
		return { error: { code: err.code, message: err.message } };
	}
}

/** Finishes a prepared restore of files, turning a failure into the error a result carries. */
export async function finishFilesRestore(
	pending: PendingRestoreFiles | undefined,
	saveResult?: () => Promise<number | undefined>,
): Promise<Pick<NavigateTreeResult, "filesRestored" | "filesRestoreError">> {
	if (pending === undefined) return {};
	try {
		return { filesRestored: await pending.finish(saveResult !== undefined ? { saveResult } : {}) };
	} catch (error) {
		const err = toSnapshotError(error);
		return {
			filesRestoreError: {
				code: err.code,
				message: err.message,
				...(pending.changedFiles ? { previousGeneration: pending.previousGeneration } : {}),
			},
		};
	}
}

export async function navigateTree(
	this: AgentSession,
	targetId: string,
	options: NavigateTreeOptions = {},
): Promise<NavigateTreeResult> {
	assertSessionOpen(this);
	// Navigating away mid-response would strand the in-flight turn's tool calls on
	// the abandoned branch. Callers abort first, then navigate.
	if (this.isStreaming || this._isPreparingRun === "user" || this._promptPreflightCount > 0) {
		throw new Error("Wait for the current response to finish before navigating the session tree.");
	}
	if (this.isCompacting) {
		throw new Error(
			"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
		);
	}

	// The current files are saved where the conversation is now, before it moves.
	const filesRestore = await prepareFilesRestore(this, targetId, options.restoreFiles, options.surface);
	const oldLeafId = this.sessionManager.getLeafId();

	// Already at the target: only the files can change (a restore that stopped part way here is finished).
	if (targetId === oldLeafId) {
		return {
			cancelled: false,
			...(filesRestore.error !== undefined
				? { filesRestoreError: filesRestore.error }
				: await finishFilesRestore(filesRestore.pending)),
		};
	}
	// Model required for summarization
	if (options.summarize && !this.model) {
		throw new Error("No model available for summarization");
	}

	// Reserve navigation before a tail-resumed session reads from storage: prompts must wait for the selected
	// context, and another tree move must not take ownership while this one is loading it.
	const abortController = new AbortController();
	this._branchSummaryAbortController = abortController;
	if (this._compactionReason === undefined) this._compactionReason = "branchSummary";
	let finishBranchSummary = (): void => {};
	const branchSummaryCompletion = new Promise<void>((resolve) => {
		finishBranchSummary = resolve;
	});
	this._branchSummaryCompletion = branchSummaryCompletion;
	const releaseNavigation = () => {
		// A new navigation started from session_tree owns the slots now.
		if (this._branchSummaryCompletion !== branchSummaryCompletion) return;
		this._branchSummaryCompletion = undefined;
		if (this._branchSummaryAbortController === abortController) this._branchSummaryAbortController = undefined;
		if (this._compactionReason === "branchSummary" && this._branchSummaryAbortController === undefined)
			this._compactionReason = undefined;
		finishBranchSummary();
	};

	try {
		const targetEntry =
			this.sessionManager.getEntry(targetId) ?? (await this.sessionManager.readSelectedEntry(targetId));
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}

		// Collect entries to summarize (from old leaf to common ancestor)
		const beforeTree = this._extensionRunner.hasHandlers("session_before_tree");
		const { entries: entriesToSummarize, commonAncestorId } =
			!beforeTree && !options.summarize
				? { entries: [], commonAncestorId: null }
				: this.sessionManager.hasFullHistory()
					? collectEntriesForBranchSummary(this.sessionManager, oldLeafId, targetId)
					: await this.sessionManager.readAbandonedSegment(oldLeafId, targetId);

		assertSessionOpen(this);
		if (abortController.signal.aborted) return { cancelled: true, aborted: true };

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// The last conversation message can survive a move, so invalidate the old session summary even when its
		// anchor would still match after navigating.
		this.abortSessionSummary();

		let extensionSummary: { summary: string; details?: unknown } | undefined;
		let fromExtension = false;

		// Emit session_before_tree event
		if (beforeTree) {
			const result = (await this._extensionRunner.emit({
				type: "session_before_tree",
				preparation,
				signal: abortController.signal,
			})) as SessionBeforeTreeResult | undefined;

			assertSessionOpen(this);
			if (abortController.signal.aborted) return { cancelled: true, aborted: true };
			if (result?.cancel) {
				return { cancelled: true };
			}

			if (result?.summary && options.summarize) {
				extensionSummary = result.summary;
				fromExtension = true;
			}

			// Allow extensions to override instructions and label
			if (result?.customInstructions !== undefined) {
				customInstructions = result.customInstructions;
			}
			if (result?.replaceInstructions !== undefined) {
				replaceInstructions = result.replaceInstructions;
			}
			if (result?.label !== undefined) {
				label = result.label;
			}
		}

		// Run default summarizer if needed
		let summaryText: string | undefined;
		let summaryDetails: unknown;
		let summaryUsage: import("@bastani/atomic-ai/compat").Usage | undefined;
		if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
			const model = this.model!;
			const { apiKey, headers, baseUrl } = authForStream(this, await this._getRequiredRequestAuth(model));
			assertSessionOpen(this);
			if (abortController.signal.aborted) return { cancelled: true, aborted: true };
			const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
			const result = await generateBranchSummary(entriesToSummarize, {
				cwd: this._cwd,
				model,
				apiKey,
				headers,
				baseUrl,
				signal: abortController.signal,
				customInstructions,
				replaceInstructions,
				reserveTokens: branchSummarySettings.reserveTokens,
				thinkingLevel: this.thinkingLevel,
				streamFn: this.agent.streamFunction,
				retry: this.settingsManager.getRetrySettings(),
				callbacks: createSummarizationRetryCallbacks(this, { source: "branchSummary" }),
			});
			if (result.aborted || abortController.signal.aborted) {
				return { cancelled: true, aborted: true };
			}
			if (result.error) {
				throw new Error(redactSessionErrorText(this, result.error));
			}
			summaryText = result.summary;
			summaryUsage = result.usage;
			summaryDetails = {
				readFiles: result.readFiles || [],
				modifiedFiles: result.modifiedFiles || [],
			};
		} else if (extensionSummary) {
			summaryText = extensionSummary.summary;
			summaryDetails = extensionSummary.details;
		}

		assertSessionOpen(this);
		// Determine the new leaf position based on target type
		let newLeafId: string | null;
		let editorText: string | undefined;

		if (targetEntry.type === "message" && targetEntry.message.role === "user") {
			// User message: leaf = parent (null if root), text goes to editor
			newLeafId = await this.sessionManager.readParentId(targetEntry);
			editorText = this._extractUserMessageText(targetEntry.message.content);
		} else if (targetEntry.type === "custom_message") {
			// Custom message: leaf = parent (null if root), text goes to editor
			newLeafId = await this.sessionManager.readParentId(targetEntry);
			editorText =
				typeof targetEntry.content === "string"
					? targetEntry.content
					: targetEntry.content
							.filter((c): c is { type: "text"; text: string } => c.type === "text")
							.map((c) => c.text)
							.join("");
		} else {
			// Non-user message: leaf = selected node
			newLeafId = targetId;
		}

		assertSessionOpen(this);
		if (abortController.signal.aborted) return { cancelled: true, aborted: true };
		// Switch leaf (with or without summary)
		// Summary is attached at the navigation target position (newLeafId), not the old branch
		let summaryEntry: BranchSummaryEntry | undefined;
		if (summaryText) {
			// Create summary at target position (can be null for root)
			const summaryId = await this.sessionManager.branchWithSummary(
				newLeafId,
				summaryText,
				summaryDetails,
				fromExtension,
				summaryUsage,
				oldLeafId ?? "root",
			);
			summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

			// Attach label to the summary entry
			if (label) {
				await this.sessionManager.appendLabelChange(summaryId, label);
			}
		} else {
			// No summary: move the leaf (null resets it to the root) and record the move, so reopening the session does
			// not bring the abandoned branch back into context (#3325).
			await this.sessionManager.recordBranch(newLeafId);
		}

		// Attach label to target entry when not summarizing (no summary entry to label)
		if (label && !summaryText) {
			await this.sessionManager.appendLabelChange(targetId, label);
		}

		// Update finalized context from the canonical session projection.
		this._refreshFinalizedContext();
		this._restoreToolsFromTranscript();

		// The selected context is ready. Release held prompts before a session_tree handler can submit and
		// await a prompt behind them; waiting for the handler first would make it wait on itself.
		releaseNavigation();
		await this._extensionRunner.emit({
			type: "session_tree",
			newLeafId: this.sessionManager.getLeafId(),
			oldLeafId,
			summaryEntry,
			fromExtension: summaryText ? fromExtension : undefined,
		});

		const restored =
			filesRestore.error !== undefined
				? { filesRestoreError: filesRestore.error }
				: await finishFilesRestore(filesRestore.pending);
		return { editorText, cancelled: false, summaryEntry, ...restored };
	} finally {
		releaseNavigation();
	}
}

/**
 * Get all user messages from session for fork selector.
 */

export function getUserMessagesForForking(this: AgentSession): Array<{ entryId: string; text: string }> {
	if (!this.sessionManager.hasFullHistory())
		throw new SessionHistoryNotLoadedError(this.sessionManager.getSessionId());
	const entries = this.sessionManager.getEntries();
	const result: Array<{ entryId: string; text: string }> = [];

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		if (entry.message.role !== "user") continue;

		const text = this._extractUserMessageText(entry.message.content);
		if (text) {
			result.push({ entryId: entry.id, text });
		}
	}

	return result;
}

export function _extractUserMessageText(
	this: AgentSession,
	content: string | Array<{ type: string; text?: string }>,
): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map((c) => c.text)
			.join("");
	}
	return "";
}

/**
 * Get session statistics.
 */

export const agentSessionTreeMethods = {
	setSessionName,
	navigateTree,
	getUserMessagesForForking,
	_extractUserMessageText,
};
