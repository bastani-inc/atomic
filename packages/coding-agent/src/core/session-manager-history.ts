import { isProxy } from "node:util/types";
import type { AgentMessage } from "@bastani/atomic-agent-core";
import type { VerbatimCompactionDetails } from "./compaction/compaction-types.js";
import { serializeRetainedTranscript, type TranscriptChunk } from "./compaction/transcript-serialization.js";
import {
	convertToLlm,
	createBranchSummaryMessage,
	createCustomMessage,
	createVerbatimCompactionMessage,
	normalizeMessageContent,
} from "./messages.ts";
import { normalizeDerivedSessionEntries } from "./session-entry-normalization.ts";
import type {
	CompactionEntry,
	ContextEditEntry,
	FileEntry,
	ProjectedSessionEntry,
	SessionContext,
	SessionEntry,
	SessionProjection,
	SessionTreeNode,
} from "./session-manager-types.ts";
import {
	recordedSessionBranch,
	recordedSessionParents,
	sessionEntryPositions,
	walkSessionParents,
} from "./storage/session/parent-links.js";
import type { SessionRecoveryState } from "./storage/session/types.js";
import { legacyCompletionTarget, ReopenedCompletionHeaders } from "./tasks/reopened-completion.js";

/** Build the single context message a durable entry contributes, if any. */
function contextMessageFromEntry(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") return normalizeMessageContent(entry.message);
	if (entry.type === "custom_message") {
		return createCustomMessage(
			entry.customType,
			entry.content,
			entry.display,
			entry.details,
			entry.timestamp,
			entry.excludeFromContext,
			entry.stageAdmissionKey,
		);
	}
	if (entry.type === "branch_summary" && typeof entry.summary === "string" && entry.summary.length > 0) {
		return createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp);
	}
	return undefined;
}

/**
 * Serialize the kept tail into the compaction boundary's transcript grammar.
 *
 * The tail is concatenated onto the end of the boundary string instead of being
 * replayed as structured messages. A tail that starts mid-turn (a tool result whose
 * tool call was compacted away, or a trailing unanswered tool call) would otherwise
 * emit ill-ordered provider blocks and fail the request. Payloads are kept whole:
 * tool results keep their full text and images stay as image blocks, because the tail
 * is exactly the span an older boundary promised to keep. Thinking is omitted, as in
 * the compacted region; the durable entries keep it, and messages after the boundary
 * replay with their thinking blocks.
 */
function serializeKeptTail(entries: SessionEntry[], edits?: Map<string, ContextEditEntry>): TranscriptChunk[] {
	const messages: AgentMessage[] = [];
	for (const entry of entries) {
		const message = contextMessageFromEntry(entry);
		if (!message) continue;
		const edit = edits?.get(entry.id);
		if (edit) messages.push(...applyContextEdit([message], edit));
		else messages.push(message);
	}
	if (messages.length === 0) return [];
	return serializeRetainedTranscript(convertToLlm(messages));
}

/** Index the latest context edit per target among the given entries. */
export function collectContextEdits(entries: readonly SessionEntry[]): Map<string, ContextEditEntry> {
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of entries) {
		if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	}
	return edits;
}

/** Apply one append-only context edit to the messages an entry contributes. */
export function applyContextEdit(messages: AgentMessage[], edit: ContextEditEntry): AgentMessage[] {
	const replacement = edit.replacement;
	if (replacement === null) return [];

	return messages.map((message) => {
		if (
			message.role !== "user" &&
			message.role !== "assistant" &&
			message.role !== "toolResult" &&
			message.role !== "custom"
		) {
			return message;
		}
		const content =
			(message.role === "assistant" || message.role === "toolResult") && typeof replacement.content === "string"
				? [{ type: "text" as const, text: replacement.content }]
				: replacement.content;
		return { ...message, content } as AgentMessage;
	});
}

/** Whether a chat shows this message to its reader: hidden notices and system messages never show. */
function isShownToReader(message: AgentMessage): boolean {
	return message.role === "custom" ? message.display : message.role !== "system";
}

function projectContextEntry(
	entry: SessionEntry,
	edit: ContextEditEntry | undefined,
	purpose: "model" | "transcript",
	onTranscriptEdit?: () => void,
	headers?: ReopenedCompletionHeaders,
): AgentMessage[] {
	const messages = sessionEntryToDisplayMessages(entry, headers);
	// Context edits change what the next request sees, not the rows the reader already saw. A row no reader sees
	// follows the model, so a transcript never carries hidden content the model no longer has.
	if (!edit) return messages;
	if (messages.some(isShownToReader)) {
		onTranscriptEdit?.();
		if (purpose === "transcript") return messages;
	}
	return applyContextEdit(messages, edit);
}

/** Extract the settings (thinking level and model) recorded along a branch path. */
function getSessionContextSettings(path: SessionEntry[]): {
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
} {
	let thinkingLevel = "off";
	let model: { provider: string; modelId: string } | null = null;
	for (const entry of path) {
		if (entry.type === "thinking_level_change") {
			thinkingLevel = entry.thinkingLevel;
		} else if (entry.type === "model_change") {
			model = { provider: entry.provider, modelId: entry.modelId };
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			model = { provider: entry.message.provider, modelId: entry.message.model };
		}
	}
	return { thinkingLevel, model };
}

export function getLatestCompactionBoundaryEntry(
	entries: SessionEntry[],
): CompactionEntry<VerbatimCompactionDetails> | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "compaction") continue;
		const details = (entry as CompactionEntry<{ strategy?: string }>).details;
		if (details?.strategy === "verbatim-lines") return entry as CompactionEntry<VerbatimCompactionDetails>;
	}
	return null;
}

export function sessionEntryToDisplayMessages(
	entry: SessionEntry,
	headers?: ReopenedCompletionHeaders,
): AgentMessage[] {
	const messages = sessionEntryToContextMessages(entry);
	if (entry.type === "custom_message" && entry.customType === "task-completion" && messages[0]?.role === "custom")
		headers?.apply(entry, messages[0]);
	return messages;
}

/** Convert one durable session entry into the messages it contributes to model context. */
export function sessionEntryToContextMessages(entry: SessionEntry): AgentMessage[] {
	if (entry.type === "message") return [normalizeMessageContent(entry.message)];
	if (entry.type === "custom_message") {
		return [
			createCustomMessage(
				entry.customType,
				entry.content,
				entry.display,
				entry.details,
				entry.timestamp,
				entry.excludeFromContext,
				entry.stageAdmissionKey,
			),
		];
	}
	if (entry.type === "branch_summary" && entry.summary.length > 0) {
		return [createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp)];
	}
	if (entry.type === "compaction") {
		const details = (entry as CompactionEntry<{ strategy?: string }>).details;
		if (details?.strategy === "verbatim-lines") {
			return [
				...(entry.systemMessage ? [entry.systemMessage] : []),
				createVerbatimCompactionMessage(
					entry.summary,
					entry.tokensBefore,
					entry.timestamp,
					entry.details as VerbatimCompactionDetails,
				),
			];
		}
	}
	return [];
}

/**
 * Path index of the last entry `boundary` covers: its `coveredThroughEntryId` when that entry precedes
 * it on the path, otherwise every entry before the boundary.
 */
function boundaryCoveredIndex(path: SessionEntry[], boundary: CompactionEntry, boundaryIndex: number): number {
	const covered = path.findIndex(
		(entry, index) => index < boundaryIndex && entry.id === boundary.coveredThroughEntryId,
	);
	return covered >= 0 ? covered : boundaryIndex - 1;
}

function contextEntriesFromPath(path: SessionEntry[]): SessionEntry[] {
	const boundary = getLatestCompactionBoundaryEntry(path);
	if (!boundary) return path;
	const boundaryIndex = path.findIndex((entry) => entry.id === boundary.id);
	const firstKeptIndex = path.findIndex(
		(entry, index) => index < boundaryIndex && entry.id === boundary.firstKeptEntryId,
	);
	const retainedStart = firstKeptIndex >= 0 ? firstKeptIndex : boundaryCoveredIndex(path, boundary, boundaryIndex) + 1;
	return [boundary, ...path.slice(retainedStart, boundaryIndex), ...path.slice(boundaryIndex + 1)];
}

/** Return the active branch entries after applying the latest compaction boundary. */
export function buildContextEntries(
	entries: SessionEntry[],
	leafId?: string | null,
	byId = new Map(entries.map((entry) => [entry.id, entry])),
	branch?: readonly SessionEntry[],
): SessionEntry[] {
	if (leafId === null) return [];
	const leaf = leafId ? byId.get(leafId) : entries[entries.length - 1];
	if (!leaf) return [];
	const path =
		branch ?? (byId.size === entries.length ? getBranchPath(leaf.id, byId) : recordedSessionBranch(entries, leaf.id));
	return contextEntriesFromPath(normalizeDerivedSessionEntries(path));
}

/**
 * Build provenance-preserving, compaction-aware model context.
 *
 * Every entry on the active branch after the latest compaction boundary is projected
 * to the messages it contributes after context edits. The latest verbatim compaction
 * boundary is emitted as one custom-role text message: the compacted string with the
 * kept tail (edits applied) serialized and appended to its end, rather than the tail
 * being replayed as separate structured messages. Kept-tail entries therefore project
 * to no standalone messages of their own. Entries a background boundary does not cover
 * (after its `coveredThroughEntryId`) replay unchanged, and older boundaries among them
 * contribute nothing.
 */
export function buildSessionProjection(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
	sessionId?: string,
	branch?: readonly SessionEntry[],
	purpose: "model" | "transcript" = "model",
	onTranscriptEdit?: () => void,
	recovery?: SessionRecoveryState,
): SessionProjection {
	// Build uuid index if not available
	if (!byId) {
		byId = new Map<string, SessionEntry>();
		for (const entry of entries) {
			byId.set(entry.id, entry);
		}
	}

	// Find leaf
	let leaf: SessionEntry | undefined;
	if (leafId === null) {
		// Explicitly null - return no messages (navigated to before first entry)
		return { entries: [], messages: [], thinkingLevel: "off", model: null };
	}
	if (leafId) {
		leaf = byId.get(leafId);
	}
	if (!leaf) {
		// Fallback to last entry (when leafId is undefined)
		leaf = entries[entries.length - 1];
	}

	if (!leaf) {
		return { entries: [], messages: [], thinkingLevel: "off", model: null };
	}

	// Walk from leaf to root, collecting path
	const walked =
		branch ?? (byId.size === entries.length ? getBranchPath(leaf.id, byId) : recordedSessionBranch(entries, leaf.id));
	const path = normalizeDerivedSessionEntries(walked);
	const { thinkingLevel, model } = getSessionContextSettings(path);
	const contextEntries = contextEntriesFromPath(path);
	const edits = collectContextEdits(contextEntries);
	const headers = new ReopenedCompletionHeaders(() => ({ entries: path, recovery }), isProxy);

	const boundary = getLatestCompactionBoundaryEntry(path);
	// A summary boundary from an older release replays with its kept messages as structured messages.
	const legacySummary = (boundary?.details as { backend?: string } | undefined)?.backend === "summary";
	if (!boundary || legacySummary) {
		const projected = contextEntries.map(
			(sourceEntry): ProjectedSessionEntry => ({
				sourceEntry,
				messages:
					boundary && sourceEntry.type === "compaction" && sourceEntry.id !== boundary.id
						? []
						: projectContextEntry(sourceEntry, edits.get(sourceEntry.id), purpose, onTranscriptEdit, headers),
			}),
		);
		return { entries: projected, messages: projected.flatMap((entry) => entry.messages), thinkingLevel, model };
	}

	const boundaryIndex = path.findIndex((entry) => entry.id === boundary.id);
	const firstKeptIndex = path.findIndex(
		(entry, index) => index < boundaryIndex && entry.id === boundary.firstKeptEntryId,
	);
	const coveredIndex = boundaryCoveredIndex(path, boundary, boundaryIndex);
	const keptTailEntries = firstKeptIndex >= 0 ? path.slice(firstKeptIndex, coveredIndex + 1) : [];
	const keptTailIds = new Set(keptTailEntries.map((entry) => entry.id));
	const keptTail = serializeKeptTail(keptTailEntries, edits);
	const separator: TranscriptChunk[] =
		keptTail.length > 0 && boundary.summary.length > 0 ? [{ type: "text", text: "\n\n" }] : [];
	const boundaryMessages: AgentMessage[] = [
		...(boundary.systemMessage ? [boundary.systemMessage] : []),
		createVerbatimCompactionMessage(
			boundary.summary,
			boundary.tokensBefore,
			boundary.timestamp,
			boundary.details,
			[...separator, ...keptTail],
			boundary.recallSessionId ?? sessionId,
		),
	];
	const projected = contextEntries.map(
		(sourceEntry): ProjectedSessionEntry => ({
			sourceEntry,
			messages:
				sourceEntry.id === boundary.id
					? boundaryMessages
					: keptTailIds.has(sourceEntry.id) || sourceEntry.type === "compaction"
						? []
						: projectContextEntry(sourceEntry, edits.get(sourceEntry.id), purpose, onTranscriptEdit, headers),
		}),
	);
	return { entries: projected, messages: projected.flatMap((entry) => entry.messages), thinkingLevel, model };
}

/**
 * Whether the messages `entry` contributes depend on it alone, never on entries after it or on what it follows. A task
 * completion's intent contributes nothing, and a card names its subagent only from intents saved before it, so neither
 * changes what an earlier entry contributes. Only a card of the old shape (`legacyCompletionTarget`) depends on what
 * it follows: its header comes from those earlier intents.
 */
function projectsAlone(entry: SessionEntry): boolean {
	switch (entry.type) {
		case "message":
		case "thinking_level_change":
		case "model_change":
		case "usage":
		case "label":
		case "session_info":
		case "branch_summary":
		case "custom":
			return true;
		case "custom_message":
			return entry.customType !== "task-completion" || legacyCompletionTarget(entry, isProxy) === undefined;
		default:
			return false;
	}
}

/**
 * The model projection of a branch that continues `projection`'s branch with `appended`, the same as projecting the
 * longer branch again: each appended entry adds its own messages, and the latest model and thinking level it records.
 * Undefined when an appended entry can change what earlier entries contribute, such as a compaction or a context
 * edit, when an appended task-completion card of the old shape reads earlier entries, or when a context edit targets
 * an appended entry (`editedIds`).
 */
export function extendModelProjection(
	projection: SessionProjection,
	appended: readonly SessionEntry[],
	editedIds: ReadonlySet<string>,
): SessionProjection | undefined {
	if (!appended.every(projectsAlone) || appended.some((entry) => editedIds.has(entry.id))) return undefined;
	const entries = projection.entries.slice();
	const messages = projection.messages.slice();
	let { thinkingLevel, model } = projection;
	for (const sourceEntry of normalizeDerivedSessionEntries(appended)) {
		const contributed = projectContextEntry(sourceEntry, undefined, "model");
		entries.push({ sourceEntry, messages: contributed });
		messages.push(...contributed);
		if (sourceEntry.type === "thinking_level_change") {
			thinkingLevel = sourceEntry.thinkingLevel;
		} else if (sourceEntry.type === "model_change") {
			model = { provider: sourceEntry.provider, modelId: sourceEntry.modelId };
		} else if (sourceEntry.type === "message" && sourceEntry.message.role === "assistant") {
			model = { provider: sourceEntry.message.provider, modelId: sourceEntry.message.model };
		}
	}
	return { entries, messages, thinkingLevel, model };
}

/**
 * Build the session context from entries using tree traversal.
 * If leafId is provided, walks from that entry to root.
 * Emits the latest verbatim compaction boundary as one custom-role text message: the
 * compacted string with the kept tail serialized and appended to its end, rather than
 * the tail being replayed as separate structured messages.
 */
export function buildSessionContext(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionContext {
	const { messages, thinkingLevel, model } = buildSessionProjection(entries, leafId, byId);
	return { messages, thinkingLevel, model };
}

/**
 * `customType` of the entry that records a leaf move made without a new entry, such as `/tree` without a summary. It is
 * a child of the new leaf and never a leaf itself, so it adds nothing to the context and a reader that takes the last
 * entry as the leaf still follows the selected branch (#3325).
 */
export const LEAF_MOVE_ENTRY_TYPE = "atomic.leaf";

export function isLeafMoveEntry(entry: SessionEntry): boolean {
	return entry.type === "custom" && entry.customType === LEAF_MOVE_ENTRY_TYPE;
}

export interface SessionIndex {
	byId: Map<string, SessionEntry>;
	labelsById: Map<string, string>;
	labelTimestampsById: Map<string, string>;
	leafId: string | null;
	/** How many entries edit the model context, on any branch. */
	contextEdits: number;
}

export function buildSessionIndex(fileEntries: readonly FileEntry[]): SessionIndex {
	const byId = new Map<string, SessionEntry>();
	const labelsById = new Map<string, string>();
	const labelTimestampsById = new Map<string, string>();
	let leafId: string | null = null;
	let previousId: string | null = null;
	let contextEdits = 0;

	for (const entry of fileEntries) {
		if (entry.type === "session") continue;
		byId.set(entry.id, entry);
		previousId = leafId;
		leafId = entry.id;
		if (entry.type === "context_edit") contextEdits++;
		if (entry.type === "label") {
			if (entry.label) {
				labelsById.set(entry.targetId, entry.label);
				labelTimestampsById.set(entry.targetId, entry.timestamp);
			} else {
				labelsById.delete(entry.targetId);
				labelTimestampsById.delete(entry.targetId);
			}
		}
	}

	const last = leafId === null ? undefined : byId.get(leafId);
	if (last && isLeafMoveEntry(last))
		leafId =
			last.parentId == null
				? null
				: last.parentId !== last.id && byId.has(last.parentId)
					? last.parentId
					: previousId;
	return { byId, labelsById, labelTimestampsById, leafId, contextEdits };
}

/**
 * The entry a session continues from when it is opened: its last entry, or the entry a recorded leaf move selected
 * (#3325). `null` when the session continues from before its first entry.
 */
export function getSessionLeafId(entries: readonly SessionEntry[]): string | null {
	return buildSessionIndex(entries).leafId;
}

export function getBranchPath(
	fromId: string | null | undefined,
	byId: ReadonlyMap<string, SessionEntry>,
	links?: ReadonlyMap<string, string>,
	positions?: ReadonlyMap<string, number>,
): SessionEntry[] {
	if (fromId == null) return [];
	const first = byId.get(fromId);
	if (first === undefined) return [];
	if (first.parentId == null && !links?.has(first.id)) return [first];
	const order = positions ?? sessionEntryPositions(byId.values());
	let byPosition: Map<number, SessionEntry> | undefined;
	const entryAt = (seq: number) => {
		if (seq < 1) return undefined;
		if (byPosition === undefined) {
			byPosition = new Map();
			for (const [id, position] of order) {
				const entry = byId.get(id);
				if (entry !== undefined) byPosition.set(position, entry);
			}
		}
		return byPosition.get(seq);
	};
	return [
		...walkSessionParents(
			first,
			(id) => byId.get(id),
			(id) => order.get(id),
			links,
			entryAt,
		),
	].reverse();
}

export function buildSessionTree(
	entries: SessionEntry[],
	labelsById: ReadonlyMap<string, string>,
	labelTimestampsById: ReadonlyMap<string, string>,
): SessionTreeNode[] {
	const roots: SessionTreeNode[] = [];
	const { parents } = recordedSessionParents(entries);
	const visible: (SessionTreeNode | undefined)[] = [];
	const nodes: SessionTreeNode[] = [];
	for (const [index, entry] of entries.entries()) {
		const parent = visible[parents[index]! - 1];
		if (isLeafMoveEntry(entry)) {
			visible.push(parent);
			continue;
		}
		const parentId = parent?.entry.id ?? null;
		const node: SessionTreeNode = {
			entry: entry.parentId === parentId ? entry : { ...entry, parentId },
			children: [],
			label: labelsById.get(entry.id),
			labelTimestamp: labelTimestampsById.get(entry.id),
		};
		visible.push(node);
		nodes.push(node);
		if (parent) parent.children.push(node);
		else roots.push(node);
	}

	for (const node of nodes)
		node.children.sort((a, b) => new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime());

	return roots;
}
