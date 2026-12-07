/**
 * Canonical session context boundaries.
 *
 * The SessionManager projection is the authoritative model context: every provider
 * request is built from it, recovery paths omit failed attempts through append-only
 * `context_edit` entries instead of slicing agent state, and extensions get two
 * actionable boundaries (`turn_end`, `agent_before_settle`) that may append entries and
 * request one explicit continuation.
 */

import type { AgentMessage } from "@bastani/atomic-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@bastani/atomic-ai/compat";
import { isDetachedToolCall } from "./agent-session-detached-tools.ts";
import { persistenceStopError } from "./agent-session-events.ts";
import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import { flushTurnWriteHold } from "./agent-session-turn-writes.ts";
import {
	autoDetectCompactionQuery,
	estimateProjectedContextTokens,
	serializeConversationForCompaction,
	VERBATIM_COMPACTION_PROMPT_VERSION,
	VERBATIM_COMPACTION_STRATEGY,
	type VerbatimCompactionDetails,
} from "./compaction/index.ts";
import { uniquifyToolCallIds } from "./context-tool-pairing.js";
import type { AgentActivityOutcome, BoundaryContextPreview, SessionBoundaryDraft } from "./extensions/index.js";
import {
	convertToLlm,
	deferMessagesInterleavedWithToolBatch,
	perMessageContextTransform,
	repairOrphanToolResults,
	type ToolPairing,
} from "./messages.ts";
import type { ProjectedSessionEntry, SessionEntry, SessionManager } from "./session-manager.ts";

type BoundaryKind = "turn_end" | "agent_before_settle";

/**
 * Materialize the canonical projection as finalized context. Atomic repairs tool-call
 * pairing in derived context only (a resumed session may end on a tool call whose engine
 * died before recording its result) and applies the session's configured projection
 * transform; the durable transcript is never rewritten.
 */
export function _projectFinalizedMessages(this: AgentSession): AgentMessage[] {
	const reuse =
		reusableWith(this._requestContextProjectionTransform) && reusableWith(this._contextProjectionTransform);
	return finalizeProjectedMessages(
		this,
		projectSessionMessages(this, reuse),
		this._requestContextProjectionTransform,
		reuse ? this._requestToolPairing : undefined,
	);
}

/**
 * Whether the session can reuse its request projection with `transform`: with none, or with one that has a per-message
 * form, which changes no message and is applied to what was appended since the previous call.
 */
function reusableWith(transform: ((messages: AgentMessage[]) => AgentMessage[]) | undefined): boolean {
	return transform === undefined || perMessageContextTransform(transform) !== undefined;
}

/**
 * The session's projected messages. With `reuse`, the request's own projection, whose cards and summaries stay the same
 * objects from one request to the next, read without copying its entries. A session that hands its context to a
 * projection transform it was given (one without a per-message form) reads them anew: such a transform may change the
 * messages it gets, and a change must not carry into the next request.
 */
function projectSessionMessages(session: AgentSession, reuse: boolean): AgentMessage[] {
	const manager = session.sessionManager;
	const held = reuse ? manager.readRequestProjection?.() : undefined;
	const projection =
		held ?? (reuse ? manager.buildRequestProjection?.() : undefined) ?? manager.buildSessionProjection();
	const { entries } = projection;
	// An extended held projection keeps its earlier entries, the same objects: only the entries after them are new.
	const mapped = held ? mappedHeldEntries.get(session) : undefined;
	const from =
		mapped !== undefined && mapped.count <= entries.length && entries[mapped.count - 1] === mapped.last
			? mapped.count
			: 0;
	for (let index = from; index < entries.length; index++) {
		const entry = entries[index]!;
		for (const message of entry.messages) session._entryIdsByMessage.set(message, entry.sourceEntry.id);
	}
	const last = entries.at(-1);
	if (held && last) mappedHeldEntries.set(session, { last, count: entries.length });
	else mappedHeldEntries.delete(session);
	// The held projection's list is the one the next request extends: the context gets a list of its own.
	return held ? held.messages.slice() : projection.messages;
}

/** The last entry of the held projection each session mapped its messages from, and how many entries it had. */
const mappedHeldEntries = new WeakMap<AgentSession, { readonly last: ProjectedSessionEntry; readonly count: number }>();

export function repairUniquifiedMessages(session: AgentSession, messages: AgentMessage[]): AgentMessage[] {
	// While a run is active the loop owns pairing for the in-flight tool batch.
	return repairOrphanToolResults(deferMessagesInterleavedWithToolBatch(messages), {
		repairTrailing: !session.isStreaming,
		inFlightToolCallIds: session._reissuedToolCallIds,
	});
}

export function finalizeProjectedMessages(
	session: AgentSession,
	messages: AgentMessage[],
	requestTransform?: (messages: AgentMessage[]) => AgentMessage[],
	pairing?: ToolPairing,
	settled?: number,
): AgentMessage[] {
	// With a pairing the messages come from the reused projection: a transform with a per-message form is applied to what
	// was appended since its previous call.
	const each = pairing
		? perMessageContextTransform(requestTransform ?? session._contextProjectionTransform)
		: undefined;
	return finalizeMessages(messages, {
		repairTrailing: !session.isStreaming,
		inFlightToolCallIds: session._reissuedToolCallIds,
		transform: each
			? (repaired) =>
					session._contextTransformRun.apply(
						repaired,
						each,
						settled === undefined || settled >= messages.length ? undefined : new Set(messages.slice(settled)),
					)
			: (requestTransform ?? sessionProjectionTransform(session)),
		pairing,
		settled,
	});
}

/** The session's projection transform, called on the session as its method. */
function sessionProjectionTransform(session: AgentSession): ((messages: AgentMessage[]) => AgentMessage[]) | undefined {
	const transform = session._contextProjectionTransform;
	return transform === undefined ? undefined : (messages) => transform.call(session, messages);
}

/** What finalizing projected messages reads from the session. */
interface FinalizeInputs {
	readonly repairTrailing: boolean;
	readonly inFlightToolCallIds: ReadonlySet<string>;
	readonly transform: ((messages: AgentMessage[]) => AgentMessage[]) | undefined;
	/** Resumes the previous call's pairing when the messages extend that call's. */
	readonly pairing?: ToolPairing;
	/** How many of the messages are saved, so not changed in place any more; the rest are paired again every time. */
	readonly settled?: number;
}

function finalizeMessages(messages: AgentMessage[], inputs: FinalizeInputs): AgentMessage[] {
	// Unique ids first: deferral and repair pair results with calls by id (#5056). While a run is active the loop owns
	// pairing for the in-flight tool batch.
	const options = { repairTrailing: inputs.repairTrailing, inFlightToolCallIds: inputs.inFlightToolCallIds };
	const repaired = inputs.pairing
		? inputs.pairing.pair(messages, options, inputs.settled)
		: repairOrphanToolResults(deferMessagesInterleavedWithToolBatch(uniquifyToolCallIds(messages)), options);
	return inputs.transform ? inputs.transform(repaired) : repaired;
}

/** Refresh the public finalized transcript from the canonical session projection. */
export function _refreshFinalizedContext(this: AgentSession): void {
	const unpersisted = this.agent.state.messages.filter((message) => this._messagesAwaitingPersistence.has(message));
	const reuse = reusableWith(this._contextProjectionTransform);
	const projected = projectSessionMessages(this, reuse);
	this.agent.state.messages = finalizeProjectedMessages(
		this,
		unpersisted.length === 0 ? projected : [...projected, ...unpersisted],
		undefined,
		reuse ? this._requestToolPairing : undefined,
		projected.length,
	);
}

/** Refresh the public finalized transcript from the canonical session projection. */
export function refreshContext(this: AgentSession): void {
	this._refreshFinalizedContext();
}

/** Route every provider request through the canonical session projection. */
export function _installAgentRequestProjection(this: AgentSession): void {
	const previousPrepareRequest = this.agent.prepareRequest;
	/** Whether the request being prepared keeps a caller's complete replacement context. */
	let callerReplaced = false;
	this.agent.prepareRequest = async (request, signal) => {
		// Session listeners persist messages asynchronously; the projection is canonical
		// only once every queued event has been applied to the session manager. The whole
		// queue is the barrier, not just persistence: message_end handlers may replace the
		// message that gets persisted, and extension dispatch is serialized in event order,
		// so the last message_end cannot settle before earlier handlers. A failed listener
		// is reported through the queue's own recovery, never through the request.
		await this._agentEventQueue.catch(() => {});
		await flushTurnWriteHold(this);
		// #4226: a run with a message that could not be saved sends no further request.
		const stop = persistenceStopError(this);
		if (stop) throw stop;
		// Atomic honors a caller's complete replacement context from prepareNextTurnWithContext for exactly the request
		// it prepared, also when steering joins that request and it is prepared again.
		if (request.again !== true) {
			callerReplaced = this._callerReplacedNextRequestContext;
			this._callerReplacedNextRequestContext = false;
		}
		const canonicalContext = {
			...request.context,
			messages: callerReplaced ? request.context.messages : this._projectFinalizedMessages(),
			// Messages declare the provider-visible loadout; context.tools keeps executable implementations.
			tools: this.agent.state.tools.slice(),
		};
		const previous = await previousPrepareRequest?.(
			{
				...request,
				context: canonicalContext,
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			},
			signal,
		);
		return {
			...previous,
			context: previous?.context ?? canonicalContext,
			model: previous?.model ?? this.agent.state.model,
			thinkingLevel: previous?.thinkingLevel ?? this.agent.state.thinkingLevel,
		};
	};
}

const FILE_WRITING_TOOLS: ReadonlySet<string> = new Set(["bash", "edit", "write", "powershell"]);

function callsFileWritingTool(message: AssistantMessage, declaresWrites: (name: string) => boolean): boolean {
	for (const block of message.content) {
		if (block.type !== "toolCall") continue;
		if (FILE_WRITING_TOOLS.has(block.name) || declaresWrites(block.name)) return true;
	}
	return false;
}

/**
 * Whether a turn ends with a worktree snapshot: a turn that called a file-writing tool, or a reply that called no
 * tool at all when no earlier turn since the person's last message wrote files. The reply catches files the person
 * changed from their own shell since the last save; after a turn that saved, it would find nothing new. A model call
 * that failed or was stopped is no reply, so it saves nothing and the run goes on to its queued input at once.
 */
function turnEndSaves(
	message: AssistantMessage,
	transcript: readonly unknown[],
	declaresWrites: (name: string) => boolean,
): boolean {
	if (callsFileWritingTool(message, declaresWrites)) return true;
	// A model call that failed or was stopped is no reply: nothing the person did since needs saving after it.
	if (message.stopReason === "error" || message.stopReason === "aborted") return false;
	if (message.content.some((block) => block.type === "toolCall")) return false;
	for (let index = transcript.lastIndexOf(message) - 1; index >= 0; index -= 1) {
		const earlier = transcript[index] as { readonly role?: string };
		if (earlier.role === "user") return true;
		if (earlier.role === "assistant" && callsFileWritingTool(earlier as AssistantMessage, declaresWrites))
			return false;
	}
	return true;
}

/** Dispatch the actionable `turn_end` boundary from `finishTurn`, before agent-core's own `turn_end`. */
export function _installAgentBoundaryHooks(this: AgentSession): void {
	const previousFinishTurn = this.agent.finishTurn;
	this.agent.finishTurn = async (turn, signal) => {
		this._boundaryDispatchedMessages.add(turn.message);
		const toolResults = turn.toolResults.filter((result) => !isDetachedToolCall(this, result.toolCallId));
		const extensionContinue = await this._dispatchTurnEndBoundary(turn.message, toolResults, true);
		if (
			turnEndSaves(
				turn.message,
				this.agent.state.messages,
				(name) => this._toolDefinitions.get(name)?.definition.writesFiles === true,
			)
		) {
			await this._saveTurnEndSnapshot(turn.message);
		}
		const previousDecision = await previousFinishTurn?.(turn, signal);
		// #4226: end before steering is polled once a message of this run is known to be unsaved.
		if (this._persistenceFailure !== undefined) return { action: "end" };
		// A stopped session starts no further model call in this run, not even for steering or follow-ups (#5053).
		if (this._turnStopReason !== undefined) {
			this._stopAfterTurnBlockedContinuation = true;
			return { action: "end" };
		}
		if (previousDecision?.action === "end") return previousDecision;
		if (extensionContinue || previousDecision?.action === "continue") return { action: "continue" };
		return undefined;
	};
}

export async function _dispatchTurnEndBoundary(
	this: AgentSession,
	message: AssistantMessage,
	toolResults: ToolResultMessage[],
	awaitPersistence = false,
): Promise<boolean> {
	this._lastActivityOutcome =
		message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
	if (!this._extensionRunner.hasHandlers("turn_end")) return false;
	// The boundary resolves persisted entry IDs. From finishTurn, session listeners may
	// still be persisting this turn; from the serialized event queue they already have.
	if (awaitPersistence) await this._agentEventQueue.catch(() => {});
	if (this._messagesWithFailedPersistence.has(message) || this._persistenceFailure !== undefined) return false;
	const messageEntryId = this._findPersistedMessageEntryId(message);
	if (!messageEntryId) {
		this._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event: "turn_end",
			error: "turn_end could not resolve the persisted assistant entry ID",
		});
		return false;
	}
	const toolResultEntryIds = toolResults.flatMap((result) => {
		const entryId = this._findPersistedMessageEntryId(result);
		return entryId ? [entryId] : [];
	});
	const boundary = await this._extensionRunner.emitBoundary(
		{
			type: "turn_end",
			turnIndex: this._turnIndex,
			message,
			toolResults,
			messageEntryId,
			toolResultEntryIds,
			outcome: this._lastActivityOutcome,
		},
		async (entries) => await this._buildBoundaryContext(entries, "turn_end"),
		() => this._sessionBoundaryContextOnDemand("turn_end"),
	);
	await this._commitBoundaryDrafts(boundary.entries);
	if (boundary.continue && !(await this._buildBoundaryContext([], "turn_end")).canContinue) {
		this._reportInvalidBoundaryContinuation("turn_end");
		return false;
	}
	return boundary.continue;
}

function extensionCompactionDetails(
	manager: SessionManager,
	summary: string,
	tokensBefore: number,
): VerbatimCompactionDetails {
	const linesBefore = serializeConversationForCompaction(
		convertToLlm(manager.buildSessionProjection().messages),
	).split("\n").length;
	const linesKept = summary.split("\n").length;
	const tokensAfter = Math.ceil(summary.length / 4);
	return {
		strategy: VERBATIM_COMPACTION_STRATEGY,
		promptVersion: VERBATIM_COMPACTION_PROMPT_VERSION,
		parameters: { query: autoDetectCompactionQuery(manager.getBranch()) },
		stats: {
			linesBefore,
			linesDeleted: Math.max(0, linesBefore - linesKept),
			linesKept,
			rangeCount: 0,
			tokensBefore,
			tokensAfter,
			percentReduction: tokensBefore === 0 ? 0 : Math.round((1 - tokensAfter / tokensBefore) * 1000) / 10,
		},
		form: "compacted",
		backend: "extension",
	};
}

export async function _applyBoundaryDrafts(
	this: AgentSession,
	manager: SessionManager,
	drafts: SessionBoundaryDraft[],
): Promise<SessionEntry[]> {
	const appended: SessionEntry[] = [];
	for (const draft of drafts) {
		let entryId: string;
		switch (draft.type) {
			case "custom":
				entryId = await manager.appendCustomEntry(draft.customType, draft.data);
				break;
			case "custom_message":
				entryId = await manager.appendCustomMessageEntry(
					draft.customType,
					draft.content,
					draft.display,
					draft.details,
				);
				break;
			case "context_edit":
				entryId = await manager.appendContextEdit(draft.targetId, draft.replacement);
				break;
			case "compaction": {
				if (draft.summary.trim().length === 0) throw new Error("Compaction draft summary must not be empty");
				const tokensBefore = estimateProjectedContextTokens(
					manager.buildSessionProjection(),
					manager.getBranch(),
				).tokens;
				entryId = await manager.appendCompaction(
					draft.summary,
					draft.firstKeptEntryId,
					tokensBefore,
					extensionCompactionDetails(manager, draft.summary, tokensBefore),
					draft.usage,
				);
				break;
			}
		}
		const entry = manager.getEntry(entryId);
		if (entry) appended.push(entry);
	}
	return appended;
}

export async function _createBoundaryPreviewManager(
	this: AgentSession,
	drafts: SessionBoundaryDraft[],
): Promise<SessionManager> {
	const manager = await this.sessionManager.inMemoryBranch(this._cwd);
	await this._applyBoundaryDrafts(manager, drafts);
	return manager;
}

export function _getPendingBoundaryMessages(this: AgentSession): AgentMessage[] {
	return [...this.agent.peekQueuedMessages(), ...this._pendingCustomMessages];
}

export async function _buildBoundaryContext(
	this: AgentSession,
	drafts: SessionBoundaryDraft[],
	boundary: BoundaryKind,
): Promise<BoundaryContextPreview> {
	// With no drafts to preview the session is its own preview: copying its whole branch for every handler of every
	// turn cost a supervisor time in proportion to all it had done, not to the turn (#5186).
	if (drafts.length === 0) return this._sessionBoundaryContextOnDemand(boundary)();
	const projection = (await this._createBoundaryPreviewManager(drafts)).buildSessionProjection();
	return boundaryPreview(projection, boundaryPreviewInputs(this), boundary);
}

/**
 * The preview of the session as it is now, without drafts, built when first asked for. Everything it shows besides the
 * transcript is read now, and the transcript's branch is kept as it is now, so a later first read shows the session as
 * it was here, also after a compaction: a handler's preview is the one its event started with, whenever it reads it.
 */
export function _sessionBoundaryContextOnDemand(
	this: AgentSession,
	boundary: BoundaryKind,
): () => BoundaryContextPreview {
	const project = this.sessionManager.deferBranchProjection();
	const inputs = boundaryPreviewInputs(this);
	let built: BoundaryContextPreview | undefined;
	return () => {
		built ??= boundaryPreview(project(), inputs, boundary);
		return built;
	};
}

/** What a boundary preview reads from the session besides its transcript. */
interface BoundaryPreviewInputs extends FinalizeInputs {
	readonly pendingMessages: AgentMessage[];
	readonly pendingCustomContext: boolean;
	readonly hasQueuedMessages: boolean;
}

function boundaryPreviewInputs(session: AgentSession): BoundaryPreviewInputs {
	return {
		pendingMessages: session._getPendingBoundaryMessages(),
		pendingCustomContext: session._pendingCustomMessages.length > 0,
		hasQueuedMessages: session.agent.hasQueuedMessages(),
		repairTrailing: !session.isStreaming,
		inFlightToolCallIds: new Set(session._reissuedToolCallIds),
		transform: sessionProjectionTransform(session),
	};
}

function boundaryPreview(
	projection: ReturnType<SessionManager["buildSessionProjection"]>,
	inputs: BoundaryPreviewInputs,
	boundary: BoundaryKind,
): BoundaryContextPreview {
	const contextMessages = finalizeMessages(projection.messages, inputs);
	const llmMessages = convertToLlm(contextMessages);
	const finalRole = llmMessages[llmMessages.length - 1]?.role;
	const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
	const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
	return {
		contextEntries: projection.entries,
		contextMessages,
		llmMessages,
		pendingMessages: inputs.pendingMessages,
		canContinue:
			contextCanContinue ||
			inputs.pendingCustomContext ||
			(boundary === "turn_end" ? inputs.hasQueuedMessages : finalRole === "assistant" && inputs.hasQueuedMessages),
	};
}

export async function _commitBoundaryDrafts(this: AgentSession, drafts: SessionBoundaryDraft[]): Promise<void> {
	const appended = await this._applyBoundaryDrafts(this.sessionManager, drafts);
	this._refreshFinalizedContext();
	for (const entry of appended) this._emit({ type: "entry_appended", entry });
}

export function _reportInvalidBoundaryContinuation(this: AgentSession, event: BoundaryKind): void {
	this._extensionRunner.emitError({
		extensionPath: "<boundary>",
		event,
		error: `${event} requested continuation without runnable model context`,
	});
}

export function _findPersistedMessageEntryId(this: AgentSession, message: AgentMessage): string | undefined {
	const mapped = this._entryIdsByMessage.get(message);
	if (mapped) return mapped;
	for (const entry of [...this.sessionManager.getBranch()].reverse()) {
		if (entry.type === "message" && entry.message === message) return entry.id;
	}

	const messageIndex = this.agent.state.messages.indexOf(message);
	if (messageIndex < 0) return undefined;
	const projection = this.sessionManager.buildSessionProjection();
	let projectedIndex = 0;
	for (const entry of projection.entries) {
		for (let i = 0; i < entry.messages.length; i++) {
			if (projectedIndex === messageIndex) {
				this._entryIdsByMessage.set(message, entry.sourceEntry.id);
				return entry.sourceEntry.id;
			}
			projectedIndex++;
		}
	}
	return undefined;
}

/** Keep a failed attempt in raw history while durably omitting it from model projection. */
export async function _omitRecoveryAttempt(
	this: AgentSession,
	message: AssistantMessage,
	toolResults: AgentMessage[] = [],
): Promise<void> {
	const targets = [message, ...toolResults];
	const targetIds = targets.map((target) => this._findPersistedMessageEntryId(target));
	const unresolvedProjectedTarget = targets.some(
		(target, index) => targetIds[index] === undefined && this.agent.state.messages.includes(target),
	);
	if (unresolvedProjectedTarget) {
		throw new Error("Cannot persist recovery omission because a projected message has no source entry");
	}
	for (const targetId of targetIds) {
		if (!targetId) continue;
		const editId = await this.sessionManager.appendContextEdit(targetId, null);
		const entry = this.sessionManager.getEntry(editId);
		if (entry) this._emit({ type: "entry_appended", entry });
	}
	this._refreshFinalizedContext();
}

/**
 * Omit the trailing assistant attempt (and any tool results it produced) from model
 * projection when the loop must resume from the preceding input. Returns true when an
 * assistant attempt was omitted.
 */
export async function _omitTrailingAssistantAttempt(
	this: AgentSession,
	accept: (message: AssistantMessage) => boolean = () => true,
): Promise<boolean> {
	const messages = this.agent.state.messages;
	let index = messages.length - 1;
	const trailingToolResults: AgentMessage[] = [];
	while (index >= 0 && messages[index]?.role === "toolResult") {
		trailingToolResults.unshift(messages[index]);
		index--;
	}
	const candidate = messages[index];
	if (candidate?.role !== "assistant") return false;
	const assistant = candidate as AssistantMessage;
	if (!accept(assistant)) return false;
	await this._omitRecoveryAttempt(assistant, trailingToolResults);
	return true;
}

/** Run the pre-settlement boundary. Returns true when the run must continue once more. */
export async function _runBeforeSettleBoundary(this: AgentSession): Promise<boolean> {
	if (!this._extensionRunner.hasHandlers("agent_before_settle")) return false;
	this._isBeforeSettle = true;
	this._abortDuringBeforeSettle = false;
	try {
		const result = await this._extensionRunner.emitBoundary(
			{ type: "agent_before_settle", outcome: this._lastActivityOutcome },
			async (entries) => await this._buildBoundaryContext(entries, "agent_before_settle"),
			() => this._sessionBoundaryContextOnDemand("agent_before_settle"),
		);
		await this._commitBoundaryDrafts(result.entries);
		await this._flushPendingCustomMessages(true);
		// #4254: a buffered custom message that could not be saved ends the run here.
		if (this._persistenceFailure !== undefined) return false;
		const finalContext = await this._buildBoundaryContext([], "agent_before_settle");
		if (this._abortDuringBeforeSettle) return false;
		const shouldContinue = result.continue || this.agent.hasQueuedMessages();
		if (shouldContinue && !finalContext.canContinue) {
			if (result.continue) this._reportInvalidBoundaryContinuation("agent_before_settle");
			return false;
		}
		return shouldContinue;
	} finally {
		this._isBeforeSettle = false;
	}
}

export const agentSessionBoundaryMethods = {
	_refreshFinalizedContext,
	_projectFinalizedMessages,
	refreshContext,
	_installAgentRequestProjection,
	_installAgentBoundaryHooks,
	_dispatchTurnEndBoundary,
	_applyBoundaryDrafts,
	_createBoundaryPreviewManager,
	_getPendingBoundaryMessages,
	_buildBoundaryContext,
	_sessionBoundaryContextOnDemand,
	_commitBoundaryDrafts,
	_reportInvalidBoundaryContinuation,
	_findPersistedMessageEntryId,
	_omitRecoveryAttempt,
	_omitTrailingAssistantAttempt,
	_runBeforeSettleBoundary,
};

export type { AgentActivityOutcome };
