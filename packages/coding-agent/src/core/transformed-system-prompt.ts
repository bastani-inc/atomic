/**
 * The prompt a session with a transformed system prompt (an in-process subagent child) actually sent.
 *
 * Such a session's own system messages record the structured prompt before the transform, which the model never
 * sees. The transformed prompt is recorded beside them. The row that starts it records a digest of each section the
 * model is told and its owner (the session and the transform's key), and either the exact text it leads with or, in
 * a fork, a note: a fork leads with the conversation it continues, sent exactly as that conversation was sent, and
 * adds the note and its own sections after it. A later row records the sections that changed. A session reopened on
 * another day or after an upgrade therefore keeps its cached prefix and is told what changed as section updates, as a
 * session with the structured prompt is. Only the latest recorded prompt is sent, and only by its owner: a session
 * reopened under another key records and sends its current prompt instead.
 */
import { createHash } from "node:crypto";
import type { AgentMessage } from "@bastani/atomic-agent-core";
import { getCurrentTools, type SystemMessage } from "@bastani/atomic-ai";
import type { SystemPromptSectionsTransform } from "./sdk-types.ts";
import type { SystemPromptSections } from "./system-prompt.ts";

export interface TransformedPromptHead {
	/** The exact text the session leads with. */
	readonly content?: string;
	/**
	 * A fork: the conversation before this row is sent as it was, with the tools its requests hid (`hidden`) left
	 * out, and `note` opens what the fork adds.
	 */
	readonly fork?: {
		readonly cacheSessionId?: string;
		readonly note: string;
		readonly hidden?: readonly string[];
		readonly pending?: readonly string[];
	};
	/** A digest of each section the model is told at this row, before its `sections` changes. */
	readonly digests: Record<string, string>;
	readonly owner: string;
	/** The session started as a fork: kept on every later head, also across compactions. */
	readonly forked?: true;
	/** The original conversation's cache key, even after the fork can no longer replay its prefix. */
	readonly cacheSessionId?: string;
}

export interface TransformedPromptRecord {
	/**
	 * On the row that starts the prompt. A head with neither text nor fork (a fork after a compaction) has nothing to
	 * lead with: the next request records the session's current prompt.
	 */
	readonly head?: TransformedPromptHead;
	/** The sections that changed at this row; `null` removes one. */
	readonly sections?: Record<string, string | null>;
}

/** The transformed prompt a session built and the sections it renders. */
export interface TransformedPrompt {
	readonly content: string;
	readonly sections: SystemPromptSections;
}

/** How a fork that continues a conversation adds its own prompt. */
export interface TransformedPromptFork {
	readonly cacheSessionId: string;
	readonly parentSessionId: string;
	/** The sections of the conversation's prompt it continues, as the model was told them. */
	readonly sections: SystemPromptSections;
	readonly note: string;
	/** The tools the conversation's requests declared but hid. */
	readonly hidden?: readonly string[];
	readonly pending?: readonly string[];
}

/** The sections a fork keeps as the conversation it continues was sent: it never changes or removes them. */
const CONVERSATION_SECTIONS = new Set(["project_context", "skills"]);

function forkOwnSections(sections: SystemPromptSections): SystemPromptSections {
	return Object.fromEntries(Object.entries(sections).filter(([name]) => !CONVERSATION_SECTIONS.has(name)));
}

export type SystemMessageWithTransformedPrompt = SystemMessage & { transformedPrompt?: TransformedPromptRecord };

function transformedPromptOf(message: AgentMessage): TransformedPromptRecord | undefined {
	return message.role === "system" ? (message as SystemMessageWithTransformedPrompt).transformedPrompt : undefined;
}

/** The owner a session records its transformed prompt under: the session and the transform's key. */
export function transformedPromptOwner(sessionId: string, key: string): string {
	return JSON.stringify([sessionId, key]);
}

function recordedTransformKey(owner: string): string | undefined {
	try {
		const pair = JSON.parse(owner);
		if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string") {
			return pair[1];
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function recordedCacheSessionId(head: TransformedPromptHead | undefined): string | undefined {
	return head?.cacheSessionId ?? head?.fork?.cacheSessionId;
}

function isReplayable(head: TransformedPromptHead): boolean {
	return head.content !== undefined || head.fork !== undefined;
}

function latestHeadIndex(messages: readonly AgentMessage[]): number {
	return messages.findLastIndex((message) => transformedPromptOf(message)?.head !== undefined);
}

/**
 * The row of the latest recorded prompt when `owner` recorded it and it has something to lead with, or -1: a prompt
 * recorded before another owner's, and the changes recorded after it, are never sent again.
 */
function headIndex(messages: readonly AgentMessage[], owner: string): number {
	const index = latestHeadIndex(messages);
	const head = index < 0 ? undefined : transformedPromptOf(messages[index])?.head;
	return head?.owner === owner && isReplayable(head) ? index : -1;
}

function digest(text: string): string {
	return createHash("sha256").update(text).digest("base64url");
}

function digestsOf(sections: SystemPromptSections): Record<string, string> {
	return Object.fromEntries(Object.entries(sections).map(([name, text]) => [name, digest(text)]));
}

interface TransformedPromptState {
	readonly head: TransformedPromptHead;
	/** The digest of each section the model was last told. */
	readonly digests: Map<string, string>;
	/** The text of each section changed since the head, or null for one removed since. */
	readonly changed: Map<string, string | null>;
}

/** The transformed prompt of `owner` as the model was last told it, or undefined when it has none to lead with. */
function transformedPromptState(messages: readonly AgentMessage[], owner: string): TransformedPromptState | undefined {
	const index = headIndex(messages, owner);
	return index < 0 ? undefined : stateFrom(messages, index);
}

function stateFrom(messages: readonly AgentMessage[], index: number): TransformedPromptState | undefined {
	const head = transformedPromptOf(messages[index])?.head;
	if (head === undefined) return undefined;
	const digests = new Map(Object.entries(head.digests));
	const changed = new Map<string, string | null>();
	for (const message of messages.slice(index)) {
		for (const [name, text] of Object.entries(transformedPromptOf(message)?.sections ?? {})) {
			if (text === null) digests.delete(name);
			else digests.set(name, digest(text));
			changed.set(name, text);
		}
	}
	return { head, digests, changed };
}

/** The sections of `desired` the model was not told; a section it was told and `removable` allows that is gone. */
function changedSections(
	told: ReadonlyMap<string, string>,
	desired: SystemPromptSections,
	removable: (name: string) => boolean,
): Record<string, string | null> | undefined {
	const changes: Record<string, string | null> = {};
	for (const [name, text] of Object.entries(desired)) if (told.get(name) !== digest(text)) changes[name] = text;
	for (const name of told.keys()) if (desired[name] === undefined && removable(name)) changes[name] = null;
	return Object.keys(changes).length > 0 ? changes : undefined;
}

/** Whether any row of `messages` recorded a transformed prompt, under any owner. */
export function hasRecordedTransformedPrompt(messages: readonly AgentMessage[]): boolean {
	return messages.some((message) => transformedPromptOf(message) !== undefined);
}

/** Whether `messages` record that their session started as a fork that continues another session's conversation. */
export function startedAsFork(messages: readonly AgentMessage[]): boolean {
	return messages.some((message) => {
		const head = transformedPromptOf(message)?.head;
		return head?.fork !== undefined || head?.forked === true;
	});
}

/** Whether `owner` recorded the transformed prompt the next request leads with. */
export function hasTransformedPrompt(messages: readonly AgentMessage[], owner: string): boolean {
	return headIndex(messages, owner) >= 0;
}

/**
 * The record for the next request: a new head when `owner` has no prompt to lead with, otherwise the sections of
 * `desired` that changed since the model was last told them, or undefined when nothing changed. A fork whose
 * conversation never recorded a prompt continues it: its head keeps the conversation's prompt and adds `desired` after
 * it, and its own sections are the only ones it ever changes or removes. Any other session leads with `prompt`.
 */
export function nextTransformedPromptRecord(
	messages: readonly AgentMessage[],
	owner: string,
	prompt: TransformedPrompt,
	desired: SystemPromptSections,
	fork?: TransformedPromptFork,
): TransformedPromptRecord | undefined {
	const state = transformedPromptState(messages, owner);
	if (state !== undefined) {
		const forked = state.head.fork !== undefined;
		const own = (name: string) => !forked || typeof state.changed.get(name) === "string";
		const sections = changedSections(state.digests, forked ? forkOwnSections(desired) : desired, own);
		return sections ? { sections } : undefined;
	}
	const previous = latestHeadIndex(messages);
	const prior = previous < 0 ? undefined : stateFrom(messages, previous);
	if (
		fork &&
		(!prior || (isReplayable(prior.head) && prior.head.owner.startsWith(`[${JSON.stringify(fork.parentSessionId)},`)))
	) {
		const digests = prior ? Object.fromEntries(prior.digests) : digestsOf(fork.sections);
		const sections = changedSections(new Map(Object.entries(digests)), forkOwnSections(desired), () => false);
		const forked = {
			note: fork.note,
			...(fork.hidden?.length ? { hidden: [...fork.hidden] } : {}),
			...(fork.pending?.length ? { pending: fork.pending } : {}),
		};
		const head = { fork: forked, cacheSessionId: fork.cacheSessionId, digests, owner };
		return { head, ...(sections ? { sections } : {}) };
	}
	const digests = digestsOf(prompt.sections);
	const sections = changedSections(new Map(Object.entries(digests)), desired, () => true);
	const forked = startedAsFork(messages)
		? ({ forked: true, cacheSessionId: recordedCacheSessionId(prior?.head) ?? fork?.cacheSessionId } as const)
		: {};
	return { head: { content: prompt.content, digests, owner, ...forked }, ...(sections ? { sections } : {}) };
}

/**
 * Carry the transformed prompt into a compaction's system message: the same leading text, with every change made
 * since as one update, so the prompt stays what the model was told. A fork's prompt is the conversation the
 * compaction replaces, so it carries only its owner and cache identity: the next request records the current prompt.
 */
export function carriedTransformedPrompt(messages: readonly AgentMessage[]): TransformedPromptRecord | undefined {
	const index = latestHeadIndex(messages);
	const state = index < 0 ? undefined : stateFrom(messages, index);
	if (state === undefined) return undefined;
	if (state.head.content === undefined) {
		const cacheSessionId = recordedCacheSessionId(state.head);
		return { head: { digests: {}, owner: state.head.owner, forked: true, cacheSessionId } };
	}
	const sections: Record<string, string | null> = {};
	for (const [name, text] of state.changed) {
		if (text === null ? name in state.head.digests : state.head.digests[name] !== digest(text)) sections[name] = text;
	}
	return { head: state.head, ...(Object.keys(sections).length > 0 ? { sections } : {}) };
}

export function forkCacheSessionId(messages: readonly AgentMessage[], parentSessionId: string): string {
	const index = latestHeadIndex(messages);
	const head = index < 0 ? undefined : transformedPromptOf(messages[index])?.head;
	return recordedCacheSessionId(head) ?? parentSessionId;
}

type ProjectParentContext = NonNullable<SystemPromptSectionsTransform["fork"]>["projectParentContext"];

export function projectForkParent(
	messages: readonly AgentMessage[],
	hidden: ReadonlySet<string>,
	projectParentContext?: ProjectParentContext,
): AgentMessage[] {
	const index = latestHeadIndex(messages);
	const head = index < 0 ? undefined : transformedPromptOf(messages[index])?.head;
	if (head) {
		const projected = projectTransformedPrompt(
			messages,
			head.owner,
			(name) => hidden.has(name),
			projectParentContext,
		);
		if (projected && projectParentContext && !head.fork && !head.forked) {
			const key = recordedTransformKey(head.owner);
			if (key !== undefined) return projectParentContext(projected, key);
		}
		if (projected) return projected;
	}
	return messages.map((message) =>
		message.role === "system" && hidden.size ? withoutHidden(message, (name) => hidden.has(name)) : message,
	);
}

/** A system message as a request that hides `hidden` declarations sends it (as `projectToolLoadout` does). */
function withoutHidden(message: SystemMessage, hidden: (name: string) => boolean): SystemMessage {
	if (!message.toolsAdded && !message.toolsRemoved) return message;
	const { toolsAdded, toolsRemoved, ...rest } = message;
	const added = toolsAdded?.filter((tool) => !hidden(tool.name)) ?? [];
	const removed = toolsRemoved?.filter((tool) => !hidden(tool.name)) ?? [];
	if (added.length === (toolsAdded?.length ?? 0) && removed.length === (toolsRemoved?.length ?? 0)) return message;
	return {
		...rest,
		...(added.length ? { toolsAdded: added } : {}),
		...(removed.length ? { toolsRemoved: removed } : {}),
	};
}

/**
 * The request projection of a transcript whose transformed prompt `owner` recorded, or undefined when `owner` has
 * none to lead with. A recorded text leads with the tools declared up to its row, and earlier system messages fold
 * into it. A fork sends the conversation before its row as it was, then its note. After the head, a system message
 * carries its tool changes and its transformed section changes in place; the untransformed sections are never sent.
 * `isHidden` names the session's own tools whose declarations its requests leave out; a fork leaves out the tools
 * the conversation it continues hid before its row.
 */
export function projectTransformedPrompt(
	messages: readonly AgentMessage[],
	owner: string,
	isHidden: (name: string) => boolean,
	projectParentContext?: ProjectParentContext,
): AgentMessage[] | undefined {
	const index = headIndex(messages, owner);
	const head = index < 0 ? undefined : transformedPromptOf(messages[index])?.head;
	if (head === undefined) return undefined;
	const shown = (hidden: (name: string) => boolean) => (tool: { readonly name: string }) => !hidden(tool.name);
	const projected: AgentMessage[] = [];
	if (!head.fork) {
		const tools = getCurrentTools(messages.slice(0, index + 1)).filter(shown(isHidden));
		projected.push({
			role: "system",
			content: head.content ?? "",
			...(tools.length > 0 ? { toolsAdded: tools } : {}),
			timestamp: messages.find((message) => message.role === "system")?.timestamp ?? Date.now(),
		});
	}
	// A policy change replaces the fork's system prompt, not its parent's view of the inherited turns.
	const boundary = head.fork
		? index
		: head.forked && projectParentContext
			? messages.findLastIndex((message) => transformedPromptOf(message)?.head?.fork !== undefined)
			: -1;
	if (boundary >= 0) {
		const hidden = new Set(transformedPromptOf(messages[boundary])?.head?.fork?.hidden ?? []);
		const parent = projectForkParent(messages.slice(0, boundary), hidden, projectParentContext);
		for (const message of parent) if (head.fork || message.role !== "system") projected.push(message);
	}
	for (let position = Math.max(0, boundary); position < messages.length; position++) {
		const message = messages[position];
		if (message.role !== "system") {
			projected.push(message);
			continue;
		}
		if (position < index) continue;
		const sections = transformedPromptOf(message)?.sections;
		const content = position === index ? (head.fork?.note ?? "") : "";
		const toolsAdded = message.toolsAdded?.filter(
			(tool) => (position > index || head.fork?.pending?.includes(tool.name)) && !isHidden(tool.name),
		);
		const toolsRemoved = position > index ? message.toolsRemoved?.filter(shown(isHidden)) : undefined;
		if (!content && !sections && !toolsAdded?.length && !toolsRemoved?.length) continue;
		projected.push({
			role: "system",
			content,
			...(sections ? { sections } : {}),
			...(toolsAdded?.length ? { toolsAdded } : {}),
			...(toolsRemoved?.length ? { toolsRemoved } : {}),
			timestamp: message.timestamp,
		});
	}
	return projected;
}
