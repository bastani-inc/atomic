import type { AssistantMessage, Message, SystemMessage, TranscriptContext } from "../types.ts";
import { appendSystemMessageUpdates } from "../utils/transcript.ts";

/**
 * Internal symbol carried by internal `onPayload` hooks that never mutate `payload.messages` /
 * `payload.input` or their elements in place. Its value is a live predicate checked at request
 * build time so dynamically registered mutating hooks (such as `before_provider_request` extensions)
 * immediately opt out of reusing shared wire message objects.
 */
export const READONLY_PAYLOAD_HOOK = Symbol.for("atomic.ai.readonly-payload-hook@1");

type ReadonlyPayloadHookPredicate = () => boolean;
type MarkedPayloadHook = { [READONLY_PAYLOAD_HOOK]?: ReadonlyPayloadHookPredicate };

/**
 * Whether a provider converter may reuse immutable cached wire message objects for a request with
 * the given `onPayload` hook. Returns `true` ONLY when `hook` carries an explicit internal
 * predicate asserting both that the caller's settled input messages are immutable and that `hook`
 * never mutates the payload in place, and that predicate currently evaluates to `true`.
 *
 * Public callers with no `onPayload` hook (or any unmarked hook) own a mutable `Context`, so they
 * stay uncached and always observe in-place edits to their `Message` objects.
 */
export function isReadonlyPayloadHook(hook: unknown): boolean {
	if (typeof hook !== "function") return false;
	const predicate = (hook as MarkedPayloadHook)[READONLY_PAYLOAD_HOOK];
	return typeof predicate === "function" && predicate() === true;
}

/**
 * Preserve the read-only payload hook marker when wrapping an inner `onPayload` callback in a
 * wrapper that itself never mutates `payload.messages` / `payload.input` or their items in place.
 * Never fabricates a marker when `inner` had none.
 */
export function preserveReadonlyPayloadHook<T extends (...args: never[]) => unknown>(wrapper: T, inner: unknown): T {
	if (typeof inner === "function") {
		const predicate = (inner as MarkedPayloadHook)[READONLY_PAYLOAD_HOOK];
		if (typeof predicate === "function") {
			(wrapper as unknown as MarkedPayloadHook)[READONLY_PAYLOAD_HOOK] = predicate;
		}
	}
	return wrapper;
}

/** Minimum number of raw input messages in a newly frozen conversion chunk. */
export const CONVERSION_CHUNK_MIN_MESSAGES = 32;

/** Maximum distinct settings entries retained on a single anchor message. */
const MAX_CHUNKS_PER_ANCHOR = 2;

/**
 * Maximum newly allocated string bytes allowed inside one cached chunk (e.g. serialized tool-call
 * argument JSON). Chunks above this threshold are not retained, preventing large file-write tool
 * arguments from being duplicated in memory.
 */
export const MAX_CONVERSION_CHUNK_NEW_BYTES = 128 * 1024;

/** Maximum number of messages scanned backward from the last safe anchor to find a cached chunk. */
const DEFAULT_MAX_ANCHOR_SCAN = 256;

export interface ConversionChunk<TOut, TState> {
	readonly settingsKey: string;
	readonly cut: number;
	readonly prev: ConversionChunk<TOut, TState> | undefined;
	readonly startIndex: number;
	readonly endIndex: number;
	readonly inputs: readonly Message[];
	readonly outputs: readonly TOut[];
	/** Total number of wire messages emitted by `prev` chain before this chunk. */
	readonly outputOffset: number;
	readonly state: TState;
	/** Mid-conversation system messages encountered inside `inputs` (almost always empty). */
	readonly systemMessages: readonly SystemMessage[];
	/** Estimated newly allocated string bytes held by `outputs`. */
	readonly newBytes: number;
}

export type ConversionChunkCache<TOut, TState> = WeakMap<Message, ConversionChunk<TOut, TState>[]>;

/**
 * Whether `message` is a valid checkpoint boundary: an assistant turn that `transformMessages`
 * never drops. Cutting strictly before such a turn guarantees that any preceding `toolResult` run,
 * pending `appendSystemMessageUpdates` buffer, and orphan tool-call accounting are closed
 * identically regardless of what follows.
 */
export function isSafeCheckpointAnchor(message: Message | undefined): message is AssistantMessage {
	return (
		message !== undefined &&
		message.role === "assistant" &&
		message.stopReason !== "error" &&
		message.stopReason !== "aborted"
	);
}

/** Find the index of the last safe checkpoint anchor at or after `cut`, or -1 if none. */
export function findLastSafeCheckpointAnchor(messages: readonly Message[], cut: number): number {
	for (let index = messages.length - 1; index >= cut; index--) {
		if (isSafeCheckpointAnchor(messages[index])) return index;
	}
	return -1;
}

/** Verify that every input message from `cut` through `chunk.endIndex - 1` matches by identity (`===`). */
function verifyChunkChain<TOut, TState>(chunk: ConversionChunk<TOut, TState>, messages: readonly Message[]): boolean {
	let current: ConversionChunk<TOut, TState> | undefined = chunk;
	let expectedEnd = chunk.endIndex;
	while (current !== undefined) {
		if (current.endIndex !== expectedEnd) return false;
		const { startIndex, inputs } = current;
		if (startIndex + inputs.length !== expectedEnd) return false;
		for (let i = 0; i < inputs.length; i++) {
			if (messages[startIndex + i] !== inputs[i]) return false;
		}
		expectedEnd = startIndex;
		current = current.prev;
	}
	return expectedEnd === chunk.cut;
}

/**
 * Look up the newest verified immutable prefix chunk covering `messages[cut..endIndex-1]` for
 * `settingsKey`. Scans backward from the last safe anchor so appends past the latest chunk still
 * hit the previous chunk boundary in O(chunk stride).
 */
export function lookupConversionPrefix<TOut, TState>(
	cache: ConversionChunkCache<TOut, TState>,
	messages: readonly Message[],
	cut: number,
	settingsKey: string,
	maxScan = DEFAULT_MAX_ANCHOR_SCAN,
): ConversionChunk<TOut, TState> | undefined {
	const lastAnchor = findLastSafeCheckpointAnchor(messages, cut);
	if (lastAnchor <= cut) return undefined;
	const stopAt = Math.max(cut + 1, lastAnchor - maxScan);
	for (let index = lastAnchor; index >= stopAt; index--) {
		const candidate = messages[index]!;
		if (!isSafeCheckpointAnchor(candidate)) continue;
		const entries = cache.get(candidate);
		if (!entries) continue;
		for (let e = 0; e < entries.length; e++) {
			const chunk = entries[e]!;
			if (chunk.settingsKey !== settingsKey || chunk.cut !== cut || chunk.endIndex !== index) continue;
			if (verifyChunkChain(chunk, messages)) return chunk;
		}
	}
	return undefined;
}

/**
 * Record an immutable chunk on its anchor message, keeping at most `MAX_CHUNKS_PER_ANCHOR` settings keys.
 * Returns `false` when the chunk exceeds `MAX_CONVERSION_CHUNK_NEW_BYTES` so callers stop chaining
 * later chunks onto it (preventing a later chunk's `prev` pointer from pinning the oversized chunk).
 */
export function recordConversionChunk<TOut, TState>(
	cache: ConversionChunkCache<TOut, TState>,
	anchor: Message,
	chunk: ConversionChunk<TOut, TState>,
): boolean {
	if (chunk.newBytes > MAX_CONVERSION_CHUNK_NEW_BYTES) return false;
	const existing = cache.get(anchor);
	if (!existing) {
		cache.set(anchor, [chunk]);
		return true;
	}
	for (let i = 0; i < existing.length; i++) {
		if (existing[i]!.settingsKey === chunk.settingsKey) {
			existing[i] = chunk;
			return true;
		}
	}
	if (existing.length < MAX_CHUNKS_PER_ANCHOR) {
		existing.push(chunk);
	} else {
		existing[0] = existing[1]!;
		existing[1] = chunk;
	}
	return true;
}

/** Copy all wire outputs from the chunk chain into `target` starting at `headOffset`. */
export function materializeChunkOutputs<TOut, TState>(
	chunk: ConversionChunk<TOut, TState>,
	target: TOut[],
	headOffset: number,
): void {
	const total = chunk.outputOffset + chunk.outputs.length;
	target.length = headOffset + total;
	let current: ConversionChunk<TOut, TState> | undefined = chunk;
	while (current !== undefined) {
		const dst = headOffset + current.outputOffset;
		const src = current.outputs;
		for (let i = 0; i < src.length; i++) {
			target[dst + i] = src[i]!;
		}
		current = current.prev;
	}
}

/**
 * Determine the leading system run `0..cut-1` when caching raw transcripts.
 *
 * - With `supportsMidConvoSystemMessages === true`, only `messages[0]` (if system) is the leading
 *   message (`cut = 1`), matching `getInitialSystemMessage`.
 * - With `supportsMidConvoSystemMessages === false`, returns `undefined` (fail closed to uncached)
 *   if a non-system message precedes the first system message (`firstSystem > 0`), because
 *   `appendSystemMessageUpdates` moves that first system run ahead of the earlier input.
 */
export function splitLeadingSystemRun(
	messages: readonly Message[],
	supportsMidConvoSystemMessages: boolean,
): { readonly cut: number } | undefined {
	if (messages.length === 0) return { cut: 0 };
	if (supportsMidConvoSystemMessages) {
		return { cut: messages[0]!.role === "system" ? 1 : 0 };
	}
	if (messages[0]!.role === "system") {
		let cut = 1;
		while (cut < messages.length && messages[cut]!.role === "system") cut++;
		return { cut };
	}
	for (let index = 1; index < messages.length; index++) {
		if (messages[index]!.role === "system") return undefined;
	}
	return { cut: 0 };
}

const DUMMY_HEAD_SYSTEM: SystemMessage = { role: "system", content: "", timestamp: 0 };
const SENTINEL_ASSISTANT: AssistantMessage = {
	role: "assistant",
	content: [],
	api: "openai-completions",
	provider: "__sentinel__",
	model: "__sentinel__",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 0,
};

/**
 * Apply `appendSystemMessageUpdates` semantics to a contiguous body slice `messages[startIndex..endIndex-1]`
 * where `messages[startIndex].role !== "system"`. When `hasAssistantAfter` is true, flushes any
 * trailing system updates as if followed by an assistant message (matching `placeUpdates(assistant)`).
 *
 * Fast path: when the slice contains no `system` messages (the common case), returns the slice
 * directly with zero system-update rewriting.
 */
export function appendSystemUpdatesRange(
	messages: readonly Message[],
	startIndex: number,
	endIndex: number,
	hasAssistantAfter: boolean,
): Message[] {
	let hasSystem = false;
	for (let i = startIndex; i < endIndex; i++) {
		if (messages[i]!.role === "system") {
			hasSystem = true;
			break;
		}
	}
	const slice = messages.slice(startIndex, endIndex);
	if (!hasSystem) return slice;
	const wrapped: Message[] = hasAssistantAfter
		? [DUMMY_HEAD_SYSTEM, ...slice, SENTINEL_ASSISTANT]
		: [DUMMY_HEAD_SYSTEM, ...slice];
	const expanded = appendSystemMessageUpdates({ messages: wrapped } as TranscriptContext).messages;
	return hasAssistantAfter ? expanded.slice(1, -1) : expanded.slice(1);
}

/** Collect any `SystemMessage` entries inside `messages[startIndex..endIndex-1]`. */
export function collectSystemMessagesRange(
	messages: readonly Message[],
	startIndex: number,
	endIndex: number,
): SystemMessage[] {
	const result: SystemMessage[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const msg = messages[i]!;
		if (msg.role === "system") result.push(msg);
	}
	return result;
}

/** Canonical string fingerprint of a `ReadonlyMap<string, string>` for cache keys. */
export function serializeStringMap(map: ReadonlyMap<string, string> | undefined): string {
	if (!map || map.size === 0) return "";
	const entries = [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return JSON.stringify(entries);
}

const cachedOptionsMarker = new WeakSet<object>();

/** Internally opt an adapter's options object into reusing cached wire message chunks. */
export function markUseConversionCache<T extends object>(options: T): T {
	cachedOptionsMarker.add(options);
	return options;
}

/** Whether an internal options object opted into reusing cached wire message chunks. */
export function shouldUseConversionCache(options: object | undefined): boolean {
	return options !== undefined && cachedOptionsMarker.has(options);
}
