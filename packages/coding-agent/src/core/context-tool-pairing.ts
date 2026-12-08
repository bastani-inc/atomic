import type { AgentMessage } from "@bastani/atomic-agent-core";

/**
 * Structural tool-pairing guard and repair for provider-bound context.
 *
 * `repairOrphanToolResults` already collapses the recoverable forms of this
 * invariant at conversion time: orphaned or duplicate `tool_result` blocks and
 * tool calls interrupted before their result was persisted. None need to reach
 * the provider.
 *
 * Some models (Kimi numbers calls `bash:0`, `bash:1`, … from zero in every
 * response) or providers (no id at all) reuse a tool call id across separate
 * assistant turns. Each turn's results follow it directly, so pairing by
 * position is unambiguous: `uniquifyToolCallIds` renames the reused ids in
 * derived context and leaves the transcript untouched.
 *
 * The same assistant turn appearing twice is a different problem. The transcript
 * itself is corrupt (#2051), so there is no safe repair — dropping either copy
 * guesses at which tool results belong to it. The provider answers that with an
 * opaque 400 that kills the turn, so fail here instead, naming the ids.
 */

interface ToolCallBlock {
	type: "toolCall";
	id: string;
	name?: unknown;
	arguments?: unknown;
}

function isToolCallBlock(block: unknown): block is ToolCallBlock {
	if (!block || typeof block !== "object") return false;
	const candidate = block as { type?: unknown; id?: unknown };
	return candidate.type === "toolCall" && typeof candidate.id === "string";
}

/** A tool call whose id may be missing; a missing id is treated like an empty one. */
function isToolCallWithOptionalId(block: unknown): block is { type: "toolCall"; id?: string } {
	if (!block || typeof block !== "object") return false;
	const candidate = block as { type?: unknown; id?: unknown };
	return candidate.type === "toolCall" && (candidate.id === undefined || typeof candidate.id === "string");
}

function rawToolCallIds(message: AgentMessage): string[] {
	const content = (message as { content?: unknown }).content;
	return Array.isArray(content) ? content.filter(isToolCallWithOptionalId).map((block) => block.id ?? "") : [];
}

function responseId(message: AgentMessage): string | undefined {
	const id = (message as { responseId?: unknown }).responseId;
	return typeof id === "string" && id !== "" ? id : undefined;
}

function isSameAssistantTurn(first: AgentMessage, second: AgentMessage): boolean {
	if (first === second) return true;
	const firstResponse = responseId(first);
	const secondResponse = responseId(second);
	if (firstResponse !== undefined && secondResponse !== undefined) return firstResponse === secondResponse;
	return first.timestamp === second.timestamp && JSON.stringify(first) === JSON.stringify(second);
}

type AnnouncerEntry = AgentMessage | AgentMessage[];

function hasDuplicateWith(existing: AnnouncerEntry, message: AgentMessage): boolean {
	if (!Array.isArray(existing)) return isSameAssistantTurn(existing, message);
	for (let i = 0; i < existing.length; i++) {
		if (isSameAssistantTurn(existing[i]!, message)) return true;
	}
	return false;
}

function addAnnouncer(announcers: Map<string, AnnouncerEntry>, id: string, message: AgentMessage): void {
	const existing = announcers.get(id);
	if (existing === undefined) {
		announcers.set(id, message);
	} else if (Array.isArray(existing)) {
		existing.push(message);
	} else {
		announcers.set(id, [existing, message]);
	}
}

/** Visit each distinct tool-call id announced by `message`, stopping early if `onId` returns true. */
function visitDistinctAssistantToolCallIds(message: AgentMessage, onId: (id: string) => boolean): boolean {
	if (message.role !== "assistant") return false;
	if ((message as { excludeFromContext?: boolean }).excludeFromContext === true) return false;
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return false;
	let firstId: string | undefined;
	let seen: Set<string> | undefined;
	for (let i = 0; i < content.length; i++) {
		const block = content[i];
		if (!isToolCallBlock(block)) continue;
		const id = block.id;
		if (firstId === undefined) {
			firstId = id;
		} else if (seen === undefined) {
			if (id === firstId) continue;
			seen = new Set([firstId, id]);
		} else {
			if (seen.has(id)) continue;
			seen.add(id);
		}
		if (onId(id)) return true;
	}
	return false;
}

export function findDuplicateToolCallIds(messages: readonly AgentMessage[]): string[] {
	const announcers = new Map<string, AnnouncerEntry>();
	const duplicates = new Set<string>();
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i]!;
		visitDistinctAssistantToolCallIds(message, (id) => {
			const previous = announcers.get(id);
			if (previous === undefined) {
				announcers.set(id, message);
				return false;
			}
			if (hasDuplicateWith(previous, message)) duplicates.add(id);
			addAnnouncer(announcers, id, message);
			return false;
		});
	}
	return [...duplicates];
}

/** Throw a descriptive error when context carries the same assistant turn more than once. */
export function assertToolPairingInvariant(messages: readonly AgentMessage[]): void {
	const duplicates = findDuplicateToolCallIds(messages);
	if (duplicates.length === 0) return;
	const plural = duplicates.length > 1;
	throw new Error(
		`Context is structurally invalid for the provider: tool call ${plural ? "ids" : "id"} ` +
			`${duplicates.join(", ")} ${plural ? "appear" : "appears"} in more than one assistant message. ` +
			"The request was not sent.",
	);
}

const trustedContextTransforms = new WeakSet<(...args: never[]) => unknown>();

/** Mark an internal `transformContext` wrapper that does not mutate prior messages in place when no user hooks run. */
export function markTrustedContextTransform<T extends (...args: never[]) => unknown>(fn: T): T {
	trustedContextTransforms.add(fn);
	return fn;
}

export function isTrustedContextTransform(fn: (...args: never[]) => unknown): boolean {
	return trustedContextTransforms.has(fn);
}

function prefixMatches(messages: readonly AgentMessage[], prefix: readonly AgentMessage[]): boolean {
	for (let i = 0; i < prefix.length; i++) {
		if (messages[i] !== prefix[i]) return false;
	}
	return true;
}

/**
 * Incremental form of {@link assertToolPairingInvariant} for an append-only session context whose earlier message
 * objects are not mutated in place. Reuses the verified prefix's announcer map when `messages` starts with the exact
 * same message objects (`===`), and delegates to {@link assertToolPairingInvariant} whenever a duplicate is detected
 * so the thrown error message and id ordering stay identical.
 */
export class DuplicateToolCallIdCheck {
	private prefix: AgentMessage[] = [];
	private announcers = new Map<string, AnnouncerEntry>();

	clear(): void {
		this.prefix = [];
		this.announcers = new Map();
	}

	assert(messages: readonly AgentMessage[]): void {
		const cachedLength = this.prefix.length;
		if (cachedLength > 0 && messages.length >= cachedLength && prefixMatches(messages, this.prefix)) {
			if (messages.length === cachedLength) return;
			const tailAnnouncers = new Map<string, AnnouncerEntry>();
			let duplicate = false;
			for (let i = cachedLength; i < messages.length && !duplicate; i++) {
				const message = messages[i]!;
				duplicate = visitDistinctAssistantToolCallIds(message, (id) => {
					const existing = this.announcers.get(id);
					if (existing !== undefined && hasDuplicateWith(existing, message)) return true;
					const tailExisting = tailAnnouncers.get(id);
					if (tailExisting !== undefined && hasDuplicateWith(tailExisting, message)) return true;
					addAnnouncer(tailAnnouncers, id, message);
					return false;
				});
			}
			if (duplicate) {
				assertToolPairingInvariant(messages);
				return;
			}
			for (const [id, entry] of tailAnnouncers) {
				if (Array.isArray(entry)) {
					for (let i = 0; i < entry.length; i++) addAnnouncer(this.announcers, id, entry[i]!);
				} else {
					addAnnouncer(this.announcers, id, entry);
				}
			}
			for (let i = cachedLength; i < messages.length; i++) this.prefix.push(messages[i]!);
			return;
		}
		const nextAnnouncers = new Map<string, AnnouncerEntry>();
		let duplicate = false;
		for (let i = 0; i < messages.length && !duplicate; i++) {
			const message = messages[i]!;
			duplicate = visitDistinctAssistantToolCallIds(message, (id) => {
				const existing = nextAnnouncers.get(id);
				if (existing !== undefined && hasDuplicateWith(existing, message)) return true;
				addAnnouncer(nextAnnouncers, id, message);
				return false;
			});
		}
		if (duplicate) {
			this.clear();
			assertToolPairingInvariant(messages);
			return;
		}
		this.prefix = messages.slice();
		this.announcers = nextAnnouncers;
	}
}

const EMPTY_TOOL_CALL_ID_BASE = "call";

function uniqueToolCallId(original: string, turn: number, used: ReadonlySet<string>): string {
	const base = `${original || EMPTY_TOOL_CALL_ID_BASE}_${turn}`;
	let candidate = base;
	for (let attempt = 1; used.has(candidate); attempt++) candidate = `${base}_${attempt}`;
	return candidate;
}

function needsToolCallRename(ids: readonly string[], used: ReadonlySet<string>): boolean {
	const seen = new Set<string>();
	for (const id of ids) {
		if (id === "" || used.has(id) || seen.has(id)) return true;
		seen.add(id);
	}
	return false;
}

/**
 * Give every tool call a non-empty id that no earlier call in the context uses.
 *
 * Run this before any id-based pairing or repair: an empty or missing id is
 * otherwise indistinguishable from "no result", and parallel calls sharing it
 * would collapse into one. A missing id is treated as empty.
 *
 * A reused or empty id is renamed after its assistant turn, and the tool results
 * following that turn (up to the next assistant message) are renamed with it in
 * call order. Renaming depends only on earlier messages, so the derived ids stay
 * stable as the conversation grows and do not invalidate provider prompt caches.
 * Messages that need no change are returned as the same objects.
 */
export function uniquifyToolCallIds<TMessage extends AgentMessage>(messages: TMessage[]): TMessage[] {
	const state = newUniquifyState();
	const uniquified = messages.map((message) => uniquifyNext(state, message));
	return state.changed ? uniquified : messages;
}

/**
 * The tool call ids taken so far, in the order they were first taken, so they can go back to what they were at an
 * earlier point: a conversation takes ids as it grows, and copying all of them to keep that point grew with it.
 */
export class TakenToolCallIds extends Set<string> {
	private readonly order: string[] = [];

	override add(id: string): this {
		if (!this.has(id)) this.order.push(id);
		return super.add(id);
	}

	/** Leave only the first `count` ids taken. */
	keepFirst(count: number): void {
		while (this.order.length > count) this.delete(this.order.pop()!);
	}
}

/** What {@link uniquifyToolCallIds} knows after some messages: the ids taken, the latest turn's renames and its number. */
export interface UniquifyState {
	readonly used: TakenToolCallIds;
	/** Each renamed id of the latest assistant message, by original id, in call order; its results take them in turn. */
	renamed: Map<string, string[]> | undefined;
	turn: number;
	/** Whether any message so far came out changed. */
	changed: boolean;
}

export function newUniquifyState(): UniquifyState {
	return { used: new TakenToolCallIds(), renamed: undefined, turn: 0, changed: false };
}

/**
 * `state` at this point, sharing its taken ids, which `state` goes on taking: {@link resumeUniquifyState} takes those
 * back. The point can be resumed while `state` is no longer advanced, as a pairing resumes the previous call's.
 */
export interface UniquifyPoint {
	readonly state: UniquifyState;
	readonly taken: number;
}

export function markUniquifyState(state: UniquifyState): UniquifyPoint {
	return { state: { ...state, renamed: copyRenamed(state.renamed) }, taken: state.used.size };
}

/** The state `point` marked, to advance from there; the ids taken since are given back. */
export function resumeUniquifyState(point: UniquifyPoint): UniquifyState {
	point.state.used.keepFirst(point.taken);
	return { ...point.state, renamed: copyRenamed(point.state.renamed) };
}

function copyRenamed(renamed: Map<string, string[]> | undefined): Map<string, string[]> | undefined {
	return renamed && new Map([...renamed].map(([original, ids]) => [original, [...ids]]));
}

/** `message` as {@link uniquifyToolCallIds} returns it after the messages `state` has seen; advances `state`. */
export function uniquifyNext<TMessage extends AgentMessage>(state: UniquifyState, message: TMessage): TMessage {
	const { used } = state;
	if (message.role === "assistant") {
		state.turn++;
		state.renamed = undefined;
		const ids = rawToolCallIds(message);
		if (!needsToolCallRename(ids, used)) {
			for (const id of ids) used.add(id);
			return message;
		}
		const pairing = new Map<string, string[]>();
		const content = (message as { content: unknown[] }).content.map((block) => {
			if (!isToolCallWithOptionalId(block)) return block;
			const original = block.id ?? "";
			const id = original !== "" && !used.has(original) ? original : uniqueToolCallId(original, state.turn, used);
			used.add(id);
			pairing.set(original, [...(pairing.get(original) ?? []), id]);
			return id === block.id ? block : { ...block, id };
		});
		state.renamed = pairing;
		state.changed = true;
		return { ...message, content } as TMessage;
	}
	if (message.role !== "toolResult" || !state.renamed) return message;
	const rawToolCallId = (message as { toolCallId?: unknown }).toolCallId;
	if (rawToolCallId !== undefined && typeof rawToolCallId !== "string") return message;
	const toolCallId = rawToolCallId ?? "";
	const id = state.renamed.get(toolCallId)?.shift();
	if (id === undefined || id === toolCallId) return message;
	return { ...message, toolCallId: id } as TMessage;
}

/**
 * Give each tool call of `message` that has an empty or missing id the id `uniquifyToolCallIds` derives for it when
 * `message` follows `history`, in place. Called as the turn ends, before its calls run, so the calls run, detach, are
 * started again and record their results under that id, and the transcript stores it (#5056).
 */
export function assignMissingToolCallIds(history: readonly AgentMessage[], message: AgentMessage): void {
	if (message.role !== "assistant" || !rawToolCallIds(message).includes("")) return;
	const derived = rawToolCallIds(uniquifyToolCallIds([...history, message]).at(-1)!);
	const blocks = (message as { content: unknown[] }).content.filter(isToolCallWithOptionalId);
	blocks.forEach((block, index) => {
		if ((block.id ?? "") === "") block.id = derived[index];
	});
}
