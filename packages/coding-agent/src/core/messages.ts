/**
 * Custom message types and transformers for the coding agent.
 *
 * Extends the base AgentMessage type with coding-agent specific message types,
 * and provides a transformer to convert them to LLM-compatible messages.
 */

import type { AgentMessage } from "@bastani/atomic-agent-core";
import type { ImageContent, Message, TextContent, ToolResultMessage } from "@bastani/atomic-ai/compat";
import {
	markUniquifyState,
	newUniquifyState,
	resumeUniquifyState,
	type UniquifyPoint,
	type UniquifyState,
	uniquifyNext,
	uniquifyToolCallIds,
} from "./context-tool-pairing.js";

export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;

export const BRANCH_SUMMARY_SUFFIX = `</summary>`;

/**
 * Message type for bash executions via the ! command.
 */
export interface BashExecutionMessage {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath?: string;
	timestamp: number;
	/** If true, this message is excluded from LLM context (!! prefix) */
	excludeFromContext?: boolean;
}

/**
 * Message type for extension-injected messages via sendMessage().
 * These are custom messages that extensions can inject into the conversation.
 */

export interface CustomMessage<T = unknown> {
	role: "custom";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	timestamp: number;
}

export type StageAdmittedCustomMessage<T = unknown> = CustomMessage<T> & {
	/** Stable producer identity used for exactly-once admission, such as `subagent:<key>` for a completion notice. */
	stageAdmissionKey?: string;
};

export interface BranchSummaryMessage {
	role: "branchSummary";
	summary: string;
	fromId: string | null;
	timestamp: number;
}

// Extend CustomAgentMessages via declaration merging
declare module "@bastani/atomic-agent-core" {
	interface CustomAgentMessages {
		bashExecution: BashExecutionMessage;
		custom: CustomMessage;
		branchSummary: BranchSummaryMessage;
	}
}

/** Normalize lax JavaScript/legacy message input before it reaches history or providers. */
export function normalizeMessageContent<T extends AgentMessage>(message: T): T {
	switch (message.role) {
		case "user":
		case "assistant":
		case "toolResult":
		case "custom":
			return message.content == null ? ({ ...message, content: [] } as T) : message;
		default:
			return message;
	}
}

export function userLikeContentBlockIsLlmVisible(block: unknown): boolean {
	if (!block || typeof block !== "object") return false;
	const candidate = block as { type?: unknown; text?: unknown };
	if (candidate.type === "image") return true;
	if (candidate.type === "text") return typeof candidate.text === "string" && candidate.text.trim().length > 0;
	// Future provider-supported blocks must fail visible; only malformed/untyped blocks fail closed.
	return typeof candidate.type === "string" && candidate.type.trim().length > 0;
}

/** Whether user/custom content survives provider conversion as a visible input. */
export function userLikeContentIsLlmVisible(
	content: unknown,
	deletedBlockIndexes: ReadonlySet<number> = new Set<number>(),
): boolean {
	if (typeof content === "string") return content.trim().length > 0;
	if (!Array.isArray(content)) return false;
	return content.some((block, index) => !deletedBlockIndexes.has(index) && userLikeContentBlockIsLlmVisible(block));
}

/** Whether an Atomic message emits an LLM-visible user-like turn boundary. */
export function messageStartsLlmUserTurn(
	message: AgentMessage,
	deletedBlockIndexes: ReadonlySet<number> = new Set<number>(),
): boolean {
	switch (message.role) {
		case "user":
			return userLikeContentIsLlmVisible(message.content, deletedBlockIndexes);
		case "custom":
			return (
				(message as CustomMessage & { excludeFromContext?: boolean }).excludeFromContext !== true &&
				userLikeContentIsLlmVisible(message.content, deletedBlockIndexes)
			);
		case "branchSummary":
			// Empty summaries are omitted by session reconstruction. Whitespace is
			// visible because the branch-summary wrapper itself is non-whitespace.
			return typeof message.summary === "string" && message.summary.length > 0;
		case "bashExecution":
			return message.excludeFromContext !== true;
		default:
			return false;
	}
}

/** Whether an Atomic message survives conversion into provider-visible context. */
export function messageIsLlmVisible(
	message: AgentMessage,
	deletedBlockIndexes: ReadonlySet<number> = new Set<number>(),
): boolean {
	if (message.role === "system" || message.role === "assistant" || message.role === "toolResult") return true;
	return messageStartsLlmUserTurn(message, deletedBlockIndexes);
}

/** Filter invalid user-like blocks only in transient provider-bound content. */
function filterUserLikeContentBlocks(content: unknown[]): unknown[] {
	return content.filter(userLikeContentBlockIsLlmVisible);
}

/** Normalize raw blocks only in the transient LLM-compatible message returned by convertToLlm. */
function normalizeRawRedactedThinking(message: AgentMessage): AgentMessage {
	if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
	let changed = false;
	const content = message.content.map((block) => {
		if (!block || typeof block !== "object") return block;
		const candidate = block as { type?: unknown; data?: unknown };
		if (candidate.type !== "redacted_thinking" || typeof candidate.data !== "string") return block;
		changed = true;
		return {
			type: "thinking" as const,
			thinking: "",
			thinkingSignature: candidate.data,
			redacted: true,
		};
	});
	return changed ? ({ ...message, content } as AgentMessage) : message;
}

/**
 * Convert a BashExecutionMessage to user message text for LLM context.
 */
export function bashExecutionToText(msg: BashExecutionMessage): string {
	let text = `Ran \`${msg.command}\`\n`;
	if (msg.output) {
		text += `\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(command cancelled)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nCommand exited with code ${msg.exitCode}`;
	}
	if (msg.truncated && msg.fullOutputPath) {
		text += `\n\n[Output truncated. Full output: ${msg.fullOutputPath}]`;
	}
	return text;
}

export const VERBATIM_COMPACTION_PREFIX =
	'The earlier conversation was compacted. Below is the verbatim transcript of the retained lines; elided spans are marked "(filtered N lines)".\n\n';
const VERBATIM_RECALL_HINT_PATTERN =
	/^Removed lines remain in this session's history at history:\/\/sessions\/\S+\. Use `search`[\s\S]*?\n\n/;
export const SUMMARY_COMPACTION_PREFIX = "The following is a summary of the earlier conversation:\n\n";
const verbatimCompactionMessages = new WeakSet<CustomMessage>();

export function verbatimRecallHint(sessionId: string): string {
	const url = `history://sessions/${sessionId}`;
	const lines = [
		`Removed lines remain in this session's history at ${url}. Use \`search\` on that URL to find removed text, including text removed in this session's earlier compaction cycles, then \`read\` with \`:N-M\` to open it.`,
		"You can also recall relevant findings from the project's other sessions (`search history://sessions` or `search history://`). Do this before redoing an investigation, or when a removed decision, error message, file path or result matters.",
		"A search over several records covers the newest ones by default; page on with `?offset=`.",
	];
	return `${lines.join("\n")}\n\n`;
}

/** Drop the verbatim boundary prefix and, when present, the history recall hint that follows it. */
export function stripVerbatimCompactionPrefix(text: string): string {
	if (!text.startsWith(VERBATIM_COMPACTION_PREFIX)) return text;
	return text.slice(VERBATIM_COMPACTION_PREFIX.length).replace(VERBATIM_RECALL_HINT_PATTERN, "");
}

export function isVerbatimCompactionMessage(message: CustomMessage): boolean {
	return verbatimCompactionMessages.has(message);
}

/**
 * Create the visible custom-role boundary used to replay a compaction boundary. A boundary with a `form` holds the
 * whole message; an older verbatim or summary boundary gets its original prefix back.
 *
 * `retainedTail` holds the serialized kept tail. Its text merges into the boundary text and
 * its image blocks stay intact, so preserved content is not reduced to a placeholder.
 * When `sessionId` is given, a verbatim boundary also tells the agent where removed lines can be recalled.
 */
export function createVerbatimCompactionMessage(
	compactedText: string,
	tokensBefore: number,
	timestamp: string,
	details?: unknown,
	retainedTail?: readonly (TextContent | ImageContent)[],
	sessionId?: string,
): CustomMessage {
	const isSummary =
		typeof details === "object" && details !== null && "backend" in details && details.backend === "summary";
	// A cleared or compacted boundary stores the whole message the model sees, recovery instructions included.
	const isWholeMessage = typeof details === "object" && details !== null && "form" in details;
	const prefix = isWholeMessage
		? ""
		: isSummary
			? SUMMARY_COMPACTION_PREFIX
			: VERBATIM_COMPACTION_PREFIX + (sessionId === undefined ? "" : verbatimRecallHint(sessionId));
	const content: (TextContent | ImageContent)[] = [{ type: "text", text: prefix + compactedText }];
	for (const block of retainedTail ?? []) {
		const last = content[content.length - 1];
		if (block.type === "text" && last.type === "text") last.text += block.text;
		else content.push({ ...block });
	}
	// Ensure the authoritative whole-context count survives on the message details so
	// the boundary renderer can show it even when the caller supplied its own details
	// object. An existing tokensBefore is never overridden (#2052).
	const mergedDetails = (() => {
		if (details === undefined) return { tokensBefore };
		if (typeof details !== "object" || details === null) return details;
		return "tokensBefore" in details ? details : { ...details, tokensBefore };
	})();
	const message = createCustomMessage("compaction", content, true, mergedDetails, timestamp);
	verbatimCompactionMessages.add(message);
	return message;
}

export function createBranchSummaryMessage(summary: string, fromId: string, timestamp: string): BranchSummaryMessage {
	return {
		role: "branchSummary",
		summary,
		fromId,
		timestamp: new Date(timestamp).getTime(),
	};
}

/** Convert CustomMessageEntry to AgentMessage format */
export function createCustomMessage(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: unknown | undefined,
	timestamp: string,
	excludeFromContext?: boolean,
	stageAdmissionKey?: string,
): StageAdmittedCustomMessage {
	const message: StageAdmittedCustomMessage & { excludeFromContext?: boolean } = {
		role: "custom",
		customType,
		content: content ?? [],
		display,
		details,
		...(stageAdmissionKey === undefined ? {} : { stageAdmissionKey }),
		timestamp: new Date(timestamp).getTime(),
	};
	if (excludeFromContext === true) message.excludeFromContext = true;
	return message;
}

interface AssistantToolCallRef {
	id: string;
	name: string;
}

function collectAssistantToolCalls(message: AgentMessage): AssistantToolCallRef[] {
	const content = (message as { content?: unknown }).content;
	const calls: AssistantToolCallRef[] = [];
	if (!Array.isArray(content)) return calls;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const candidate = block as { type?: unknown; id?: unknown; name?: unknown };
		if (candidate.type === "toolCall" && typeof candidate.id === "string" && typeof candidate.name === "string") {
			calls.push({ id: candidate.id, name: candidate.name });
		}
	}
	return calls;
}

function getToolResultCallId(message: AgentMessage): string | undefined {
	if (message.role !== "toolResult") return undefined;
	const toolCallId = (message as { toolCallId?: unknown }).toolCallId;
	return typeof toolCallId === "string" ? toolCallId : undefined;
}

/**
 * Keep every tool result adjacent to the assistant turn that announced it.
 *
 * A message admitted while a tool batch is still running (an Intercom delivery, a
 * subagent completion notice) is persisted between the tool
 * call and its result in raw history. The provider requires the results to follow the
 * call directly, so derived context defers such messages until the batch is answered.
 * The durable transcript keeps its admission order.
 */
export function deferMessagesInterleavedWithToolBatch<TMessage extends AgentMessage>(messages: TMessage[]): TMessage[] {
	const state = newDeferState<TMessage>();
	const ordered: TMessage[] = [];
	const emit = (message: TMessage) => ordered.push(message);
	for (const message of messages) deferNext(state, message, emit);
	deferEnd(state, emit);
	return state.changed ? ordered : messages;
}

/** What {@link deferMessagesInterleavedWithToolBatch} holds after some messages. */
interface DeferState<TMessage> {
	/** The latest tool batch's calls still without a result; undefined once it is answered or closed. */
	pending: Set<string> | undefined;
	/** Messages admitted while that batch ran, waiting for it to be answered. */
	deferred: TMessage[];
	changed: boolean;
}

function newDeferState<TMessage>(): DeferState<TMessage> {
	return { pending: undefined, deferred: [], changed: false };
}

function copyDeferState<TMessage>(state: DeferState<TMessage>): DeferState<TMessage> {
	return { pending: state.pending && new Set(state.pending), deferred: [...state.deferred], changed: state.changed };
}

function flushDeferred<TMessage>(state: DeferState<TMessage>, emit: (message: TMessage) => void): void {
	for (const message of state.deferred) emit(message);
	state.deferred = [];
	state.pending = undefined;
}

function deferNext<TMessage extends AgentMessage>(
	state: DeferState<TMessage>,
	message: TMessage,
	emit: (message: TMessage) => void,
): void {
	if (message.role === "assistant") {
		flushDeferred(state, emit);
		emit(message);
		const calls = collectAssistantToolCalls(message);
		state.pending =
			message.stopReason === "toolUse" && calls.length > 0 ? new Set(calls.map((call) => call.id)) : undefined;
		return;
	}
	const { pending } = state;
	if (pending) {
		const toolCallId = getToolResultCallId(message);
		if (toolCallId !== undefined && pending.has(toolCallId)) {
			emit(message);
			pending.delete(toolCallId);
			if (pending.size === 0) flushDeferred(state, emit);
			return;
		}
		if (message.role !== "system") {
			state.deferred.push(message);
			state.changed = true;
			return;
		}
	}
	emit(message);
}

function deferEnd<TMessage>(state: DeferState<TMessage>, emit: (message: TMessage) => void): void {
	flushDeferred(state, emit);
}

/**
 * Move a cut back so it never separates a tool call from its results.
 *
 * `cut` is the index of the first kept item. When an item at or after it answers a call
 * that an assistant message before it made (the cut falls after some results, or at a
 * message admitted while the batch was running), the cut moves back to that assistant
 * message so the whole batch stays together. Items before `floor` are never considered.
 */
export function toolBatchCutStart<TItem>(
	items: readonly TItem[],
	cut: number,
	messagesOf: (item: TItem) => readonly AgentMessage[],
	floor = 0,
): number {
	// The calls of the last assistant message before the cut; only a toolUse turn admitted any.
	let owner = cut;
	let calls = new Set<string | undefined>();
	for (let index = floor; index < cut; index++) {
		for (const message of messagesOf(items[index])) {
			if (message.role !== "assistant") continue;
			owner = index;
			calls = new Set(
				message.stopReason === "toolUse" ? collectAssistantToolCalls(message).map((call) => call.id) : [],
			);
		}
	}
	// A result for one of those calls after the cut, before the next assistant message, belongs with them.
	for (let index = cut; index < items.length; index++) {
		for (const message of messagesOf(items[index])) {
			if (message.role === "assistant") return cut;
			if (calls.has(getToolResultCallId(message))) return owner;
		}
	}
	return cut;
}

/**
 * Enforce the provider's tool-pairing invariant on a converted message list.
 *
 * A provider rejects orphaned/duplicate `tool_result` blocks and any later turn
 * that crosses an unanswered `tool_use`. Keep exactly the first result for each
 * announced id. If a persisted session continues after its engine died before
 * recording every result, insert provider-only error results before that later
 * turn. The repair exists only in derived context; the durable transcript stays
 * unchanged, and the text makes no claim about whether admitted work completed
 * or produced side effects.
 */
export interface ToolCallPairRepairOptions {
	/** Close a final unanswered tool call when reopening an inactive session. */
	repairTrailing?: boolean;
	/**
	 * Calls that are running again (an interrupted question asked anew on resume): they are
	 * pending, not interrupted, so no interrupted result is inserted for them.
	 */
	inFlightToolCallIds?: ReadonlySet<string>;
}

export function repairOrphanToolResults<TMessage extends AgentMessage>(
	messages: TMessage[],
	options: ToolCallPairRepairOptions = {},
): (TMessage | ToolResultMessage)[] {
	const state = newRepairState();
	const repaired: (TMessage | ToolResultMessage)[] = [];
	const emit = (message: TMessage | ToolResultMessage) => repaired.push(message);
	for (const message of messages) repairNext(state, message, options, emit);
	repairEnd(state, options, emit);
	return state.changed || state.ids.changed ? repaired : messages;
}

/** What {@link repairOrphanToolResults} holds after some messages. */
interface RepairState {
	/** Pair by id only once every call has a unique, non-empty id (#5056). */
	readonly ids: UniquifyState;
	allowedToolCallIds: Set<string> | undefined;
	answeredToolCallIds: Set<string> | undefined;
	pendingToolCalls: AssistantToolCallRef[];
	pendingTimestamp: number;
	changed: boolean;
}

function newRepairState(): RepairState {
	return {
		ids: newUniquifyState(),
		allowedToolCallIds: undefined,
		answeredToolCallIds: undefined,
		pendingToolCalls: [],
		pendingTimestamp: 0,
		changed: false,
	};
}

/** What {@link RepairState} holds besides its ids, copied: the latest tool batch's calls and answers. */
function copyRepairBatch(state: Omit<RepairState, "ids">): Omit<RepairState, "ids"> {
	return {
		allowedToolCallIds: state.allowedToolCallIds && new Set(state.allowedToolCallIds),
		answeredToolCallIds: state.answeredToolCallIds && new Set(state.answeredToolCallIds),
		pendingToolCalls: [...state.pendingToolCalls],
		pendingTimestamp: state.pendingTimestamp,
		changed: state.changed,
	};
}

function flushUnanswered(
	state: RepairState,
	options: ToolCallPairRepairOptions,
	emit: (message: ToolResultMessage) => void,
): void {
	for (const call of state.pendingToolCalls) {
		if (state.answeredToolCallIds?.has(call.id) || options.inFlightToolCallIds?.has(call.id)) continue;
		const interrupted: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [
				{
					type: "text",
					text: "Tool execution was interrupted after it started; its result is unavailable. Inspect side effects before deciding whether to retry it.",
				},
			],
			isError: true,
			timestamp: state.pendingTimestamp,
		};
		emit(interrupted);
		state.changed = true;
	}
	state.allowedToolCallIds = undefined;
	state.answeredToolCallIds = undefined;
	state.pendingToolCalls = [];
}

function repairNext<TMessage extends AgentMessage>(
	state: RepairState,
	original: TMessage,
	options: ToolCallPairRepairOptions,
	emit: (message: TMessage | ToolResultMessage) => void,
): void {
	const message = uniquifyNext(state.ids, original);
	// Instruction/tool updates never close a pending tool batch.
	if (message.role === "system") {
		emit(message);
		return;
	}
	if (message.role === "assistant") {
		flushUnanswered(state, options, emit);
		const announcedToolCalls = collectAssistantToolCalls(message);
		// Only toolUse turns represent admitted executions. Error, aborted, and
		// length-limited turns may contain partial calls that providers discard.
		state.pendingToolCalls = message.stopReason === "toolUse" ? announcedToolCalls : [];
		state.allowedToolCallIds = new Set(announcedToolCalls.map((call) => call.id));
		state.answeredToolCallIds = new Set<string>();
		state.pendingTimestamp = message.timestamp;
		emit(message);
		return;
	}
	if (message.role === "toolResult") {
		const toolCallId = getToolResultCallId(message);
		const answered = state.answeredToolCallIds;
		if (toolCallId && state.allowedToolCallIds?.has(toolCallId) && answered?.has(toolCallId) === false) {
			answered.add(toolCallId);
			emit(message);
			return;
		}
		state.changed = true;
		return;
	}
	// A context-excluded card admitted while a tool was still running sits between
	// the call and its result in raw history but never reaches the provider, so it
	// cannot close the pending batch.
	if (!messageStartsLlmUserTurn(message)) {
		emit(message);
		return;
	}
	flushUnanswered(state, options, emit);
	emit(message);
}

function repairEnd(
	state: RepairState,
	options: ToolCallPairRepairOptions,
	emit: (message: ToolResultMessage) => void,
): void {
	if (options.repairTrailing) flushUnanswered(state, options, emit);
}

/**
 * The tool pairing every request applies, `repairOrphanToolResults(deferMessagesInterleavedWithToolBatch(
 * uniquifyToolCallIds(messages)), options)`, done again only from where the messages changed.
 *
 * Pairing reads each message in order and decides it from the messages before it, except that the end of the list
 * closes the last tool batch. So a call whose messages begin with the same message objects as the previous call's,
 * up to that call's last assistant message, resumes from the state saved there instead of starting over: a turn that
 * adds messages to a long conversation costs what it adds. A system message may be a new object with other text at
 * the same place, as a request's prompt is projected anew each time: pairing passes system messages through unread,
 * so the result takes the new one. The latest assistant message and everything after it are
 * always read again, since a turn can still change them, and so is every message from `settled` on: the caller names
 * where the messages that can still change in place, such as one whose save is pending, begin. Messages before both
 * are not changed in place.
 */
export class ToolPairing {
	/** The previous call's messages and what pairing them gave before the end of the list closed the last batch. */
	private input: readonly AgentMessage[] = [];
	private output: AgentMessage[] = [];
	private resume:
		| {
				readonly index: number;
				readonly outputLength: number;
				readonly state: PairingPoint;
				readonly inFlightToolCallIds: readonly string[];
				/** Where the system messages before `index` are in the messages, and where pairing put them. */
				readonly systemInputs: readonly number[];
				readonly systemOutputs: readonly number[];
		  }
		| undefined;

	pair(messages: AgentMessage[], options: ToolCallPairRepairOptions = {}, settled = messages.length): AgentMessage[] {
		const inFlight = options.inFlightToolCallIds;
		const saved = this.resume;
		let start = 0;
		let state: PairingState;
		let output: AgentMessage[];
		let systemInputs: number[] = [];
		let systemOutputs: number[] = [];
		if (saved && samePrefix(this.input, messages, saved.index) && sameIds(saved.inFlightToolCallIds, inFlight)) {
			start = saved.index;
			state = resumePairingState(saved.state);
			output = this.output.slice(0, saved.outputLength);
			systemInputs = saved.systemInputs.slice();
			systemOutputs = saved.systemOutputs.slice();
			// Each system message passes straight through, so the earlier ones are the new list's.
			for (const [position, at] of systemOutputs.entries()) output[at] = messages[systemInputs[position]!]!;
		} else {
			state = newPairingState();
			output = [];
		}
		let lastAssistant = -1;
		for (let index = Math.min(settled, messages.length) - 1; index >= start; index--) {
			if (messages[index]!.role === "assistant") {
				lastAssistant = index;
				break;
			}
		}
		let resume = lastAssistant < 0 ? (start > 0 ? saved : undefined) : undefined;
		const emit = (message: AgentMessage | ToolResultMessage) => {
			if (message.role === "system") systemOutputs.push(output.length);
			output.push(message as AgentMessage);
		};
		const forward = (message: AgentMessage) => repairNext<AgentMessage>(state.repair, message, options, emit);
		for (let index = start; index < messages.length; index++) {
			if (index === lastAssistant) {
				resume = {
					index,
					outputLength: output.length,
					state: markPairingState(state),
					inFlightToolCallIds: inFlight ? [...inFlight] : [],
					systemInputs: systemInputs.slice(),
					systemOutputs: systemOutputs.slice(),
				};
			}
			const message = messages[index]!;
			if (message.role === "system") systemInputs.push(index);
			deferNext(state.defer, uniquifyNext(state.ids, message), forward);
		}
		deferEnd(state.defer, forward);
		repairEnd(state.repair, options, emit);
		this.input = messages.slice();
		this.output = output;
		this.resume = resume;
		const changed = state.ids.changed || state.defer.changed || state.repair.changed || state.repair.ids.changed;
		return changed ? output.slice() : messages;
	}
}

/**
 * A context transform's per-message form (`Symbol.for` key on the transform): the message it makes of each message alone,
 * or `undefined` to leave the message out. A transform that has one changes no message it is given and depends on
 * nothing but the message, so a session applies it to what was appended since its previous call.
 */
export const PER_MESSAGE_CONTEXT_TRANSFORM = Symbol.for("atomic.context-transform/per-message@1");

export type PerMessageContextTransform = (message: AgentMessage) => AgentMessage | undefined;

/** The per-message form of `transform`, when it has one. */
export function perMessageContextTransform(
	transform: ((messages: AgentMessage[]) => AgentMessage[]) | undefined,
): PerMessageContextTransform | undefined {
	return (transform as { [PER_MESSAGE_CONTEXT_TRANSFORM]?: PerMessageContextTransform } | undefined)?.[
		PER_MESSAGE_CONTEXT_TRANSFORM
	];
}

/**
 * A per-message transform applied to one list after another, reusing what it made of the messages the list shares with
 * the previous one from the start: a session's context grows by appends, and transforming all of it again on every
 * update grew with its history. Each message keeps the same result from one call to the next. Messages in `unsettled`
 * (not saved yet, so they can still change in place) and every message after the first of them are transformed anew on
 * every call and never kept.
 */
export class PerMessageTransformRun {
	private transform: PerMessageContextTransform | undefined;
	private input: AgentMessage[] = [];
	private output: (AgentMessage | undefined)[] = [];

	apply(
		messages: readonly AgentMessage[],
		transform: PerMessageContextTransform,
		unsettled?: ReadonlySet<AgentMessage>,
	): AgentMessage[] {
		if (transform !== this.transform) {
			this.transform = transform;
			this.input = [];
			this.output = [];
		}
		const shared = Math.min(this.input.length, messages.length);
		let kept = 0;
		// A message kept while it was saved and now not saved again (a call that says less is settled) is made anew too.
		while (kept < shared && this.input[kept] === messages[kept] && !unsettled?.has(messages[kept]!)) kept++;
		this.input.length = kept;
		this.output.length = kept;
		let index = kept;
		for (; index < messages.length; index++) {
			const message = messages[index]!;
			if (unsettled?.has(message)) break;
			// Kept only once the transform made it: one that throws leaves nothing behind for the next call to trust.
			const made = transform(message);
			this.input.push(message);
			this.output.push(made);
		}
		const result: AgentMessage[] = [];
		for (const message of this.output) if (message !== undefined) result.push(message);
		for (; index < messages.length; index++) {
			const made = transform(messages[index]!);
			if (made !== undefined) result.push(made);
		}
		return result;
	}
}

/** Each stage's state in {@link ToolPairing}: unique ids, then deferral, then repair. */
interface PairingState {
	readonly ids: UniquifyState;
	readonly defer: DeferState<AgentMessage>;
	readonly repair: RepairState;
}

function newPairingState(): PairingState {
	return { ids: newUniquifyState(), defer: newDeferState(), repair: newRepairState() };
}

/**
 * A point of a {@link PairingState} that pairing resumes from. Its ids are shared with the state it marks, which goes
 * on taking ids; resuming gives those back (see {@link markUniquifyState}), so keeping the point copies no ids.
 */
interface PairingPoint {
	readonly ids: UniquifyPoint;
	readonly defer: DeferState<AgentMessage>;
	readonly repairIds: UniquifyPoint;
	readonly repair: Omit<RepairState, "ids">;
}

function markPairingState(state: PairingState): PairingPoint {
	return {
		ids: markUniquifyState(state.ids),
		defer: copyDeferState(state.defer),
		repairIds: markUniquifyState(state.repair.ids),
		repair: copyRepairBatch(state.repair),
	};
}

function resumePairingState(point: PairingPoint): PairingState {
	return {
		ids: resumeUniquifyState(point.ids),
		defer: copyDeferState(point.defer),
		repair: { ...copyRepairBatch(point.repair), ids: resumeUniquifyState(point.repairIds) },
	};
}

/** Whether `next` begins with the first `length` message objects of `previous`, or with system messages in their place. */
function samePrefix(previous: readonly AgentMessage[], next: readonly AgentMessage[], length: number): boolean {
	if (previous.length < length || next.length < length) return false;
	for (let index = 0; index < length; index++) {
		const before = previous[index]!;
		const now = next[index]!;
		if (before !== now && (before.role !== "system" || now.role !== "system")) return false;
	}
	return true;
}

function sameIds(saved: readonly string[], current: ReadonlySet<string> | undefined): boolean {
	if ((current?.size ?? 0) !== saved.length) return false;
	return saved.every((id) => current!.has(id));
}

const LEGACY_COMPACTION_SUMMARY_ROLE = "compactionSummary";

/**
 * Transform AgentMessages (including custom types) to LLM-compatible Messages.
 *
 * This is used by:
 * - Agent's transormToLlm option (for prompt calls and queued messages)
 * - Branch summarization (for summarizing abandoned branches)
 * - Custom extensions and tools
 */
export function convertToLlm(messages: AgentMessage[]): Message[] {
	return convertToLlmWithForkBoundaries(messages);
}

/**
 * `messages` as a request sends them while image reading is disabled: each image in a user message or tool result is
 * the text "Image reading is disabled.", once for a run of images.
 */
export function withImagesBlocked(messages: Message[]): Message[] {
	return messages.map((msg): Message => {
		if (msg.role === "user" || msg.role === "toolResult") {
			const content = msg.content;
			if (Array.isArray(content)) {
				const hasImages = content.some((c) => c.type === "image");
				if (hasImages) {
					const filteredContent = content
						.map((c) =>
							c.type === "image"
								? {
										type: "text" as const,
										text: "Image reading is disabled.",
									}
								: c,
						)
						.filter(
							(c, i, arr) =>
								// Dedupe consecutive "Image reading is disabled." texts
								!(
									c.type === "text" &&
									c.text === "Image reading is disabled." &&
									i > 0 &&
									arr[i - 1].type === "text" &&
									(arr[i - 1] as { type: "text"; text: string }).text === "Image reading is disabled."
								),
						);
					// `user` and `toolResult` carry different content unions, and mapping them in one
					// branch widens both to their union. Only image blocks are rewritten here, so each
					// message keeps its own shape at runtime.
					return { ...msg, content: filteredContent } as Message;
				}
			}
		}
		return msg;
	});
}

/** A fork may identify its two opening messages in the already-normalized rows before filtering. */
export function convertToLlmWithForkBoundaries(
	messages: AgentMessage[],
	onNormalized?: (normalized: (Message | undefined)[]) => void,
): Message[] {
	const normalized = messages.map(toLlmMessage);
	onNormalized?.(normalized);
	const converted = normalized.filter((m) => m !== undefined);
	// The same ordering as the live request path: a message admitted while a tool batch
	// was running follows the batch, so it never turns a later real result into an orphan.
	return repairOrphanToolResults(deferMessagesInterleavedWithToolBatch(uniquifyToolCallIds(converted)));
}

/** The message a request sends for `rawMessage`, or undefined when it sends none. */
function toLlmMessage(rawMessage: AgentMessage): Message | undefined {
	const m = normalizeRawRedactedThinking(normalizeMessageContent(rawMessage));
	const role: string = m.role;
	if (role === LEGACY_COMPACTION_SUMMARY_ROLE) return undefined;
	switch (m.role) {
		case "bashExecution":
			if (!messageStartsLlmUserTurn(m)) return undefined;
			return {
				role: "user",
				content: [{ type: "text", text: bashExecutionToText(m) }],
				timestamp: m.timestamp,
			};
		case "custom": {
			if (!messageStartsLlmUserTurn(m)) return undefined;
			const content =
				typeof m.content === "string"
					? [{ type: "text" as const, text: m.content }]
					: (filterUserLikeContentBlocks(m.content) as Message["content"]);
			return { role: "user", content, timestamp: m.timestamp } as Message;
		}
		case "branchSummary":
			if (!messageStartsLlmUserTurn(m)) return undefined;
			return {
				role: "user",
				content: [{ type: "text" as const, text: BRANCH_SUMMARY_PREFIX + m.summary + BRANCH_SUMMARY_SUFFIX }],
				timestamp: m.timestamp,
			};
		case "user": {
			if (!messageStartsLlmUserTurn(m)) return undefined;
			if (!Array.isArray(m.content)) return m;
			return { ...m, content: filterUserLikeContentBlocks(m.content) } as Message;
		}
		case "system":
			return m;
		case "assistant":
		case "toolResult":
			return m;
		default: {
			// Exhaustiveness guard: new AgentMessage roles must define provider conversion explicitly.
			const _exhaustiveCheck: never = m;
			void _exhaustiveCheck;
			return undefined;
		}
	}
}

/**
 * {@link convertToLlmWithForkBoundaries} for the requests of one conversation, converting again only what changed.
 *
 * A message converts the same way wherever it is, and the tool pairing that follows resumes as {@link ToolPairing}
 * does. So each call reuses the previous call's conversion of the messages it begins with, up to that call's last
 * assistant message, and converts the rest.
 */
export class LlmConversion {
	private input: readonly AgentMessage[] = [];
	private normalized: readonly (Message | undefined)[] = [];
	/** How many of `input` are before its last assistant message, so not changed in place any more. */
	private settled = 0;
	private readonly pairing = new ToolPairing();

	convert(messages: AgentMessage[], onNormalized?: (normalized: (Message | undefined)[]) => void): Message[] {
		const normalized: (Message | undefined)[] = [];
		const reusable = Math.min(this.settled, messages.length);
		for (let index = 0; index < reusable; index++) {
			const message = messages[index]!;
			if (this.input[index] === message) normalized.push(this.normalized[index]);
			// A system message projected anew at the same place converts on its own.
			else if (message.role === "system" && this.input[index]!.role === "system")
				normalized.push(toLlmMessage(message));
			else break;
		}
		for (let index = normalized.length; index < messages.length; index++)
			normalized.push(toLlmMessage(messages[index]!));
		let settled = 0;
		for (let index = messages.length - 1; index >= 0; index--) {
			if (messages[index]!.role === "assistant") {
				settled = index;
				break;
			}
		}
		this.input = messages.slice();
		this.normalized = normalized;
		this.settled = settled;
		onNormalized?.(normalized.slice());
		const converted = normalized.filter((m) => m !== undefined);
		return this.pairing.pair(converted) as Message[];
	}
}
