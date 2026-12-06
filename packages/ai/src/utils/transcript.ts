import type { JsonSchema } from "@bastani/atomic-schema";
import type {
	Context,
	Message,
	SystemMessage,
	TextContent,
	Tool,
	ToolReference,
	TranscriptContext,
	UserMessage,
} from "../types.ts";
import { contentText, getSystemMessageText, renderSystemMessageUpdate } from "./text.ts";

export type { TranscriptContext } from "../types.ts";

/**
 * Build the leading system message for a prompt and tool set. Returns undefined when
 * both are empty, so an empty transcript stays empty.
 */
export function createInitialSystemMessage(
	systemPrompt: string | undefined,
	tools: Tool[] | undefined,
): SystemMessage | undefined {
	const hasSystemPrompt = systemPrompt !== undefined && systemPrompt.length > 0;
	const hasTools = tools !== undefined && tools.length > 0;
	if (!hasSystemPrompt && !hasTools) return undefined;
	return {
		role: "system",
		content: systemPrompt ?? "",
		...(hasTools ? { toolsAdded: tools } : {}),
		timestamp: 0,
	};
}

/**
 * Fold `Context.systemPrompt` and `Context.tools` into a leading system message.
 * This is the only entry point that produces a {@link TranscriptContext}; every
 * provider-facing function expects the result.
 */
export function normalizeContext(context: Context): TranscriptContext {
	const initialMessage = createInitialSystemMessage(context.systemPrompt, context.tools);
	const messages = initialMessage ? [initialMessage, ...context.messages] : context.messages;
	return { messages } as TranscriptContext;
}

/**
 * Any message list. The replay helpers only read entries whose role is `"system"`, so
 * agent transcripts that carry custom message roles can be passed without filtering.
 */
export type TranscriptMessages = readonly { role: string }[];

function isSystemMessage(message: { role: string }): message is SystemMessage {
	return message.role === "system";
}

/** Return the leading system message, if the transcript starts with one. */
export function getInitialSystemMessage(messages: TranscriptMessages): SystemMessage | undefined {
	const first = messages[0];
	return first && isSystemMessage(first) ? first : undefined;
}

/** Drop the leading system message for APIs that carry the prompt outside the message list. */
export function withoutInitialSystemMessage(messages: Message[]): Message[] {
	return getInitialSystemMessage(messages) ? messages.slice(1) : messages;
}

/** Resolve the tools available after applying every transcript delta in order. */
export function getCurrentTools(messages: TranscriptMessages): Tool[] {
	const tools = new Map<string, Tool>();
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
		for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
	}
	return [...tools.values()];
}

/**
 * Replay every system message into one leading system message holding the current
 * prompt and tools. Later `content` is appended to the base prompt, `sections` are
 * patched by name, and tools are resolved with {@link getCurrentTools}.
 */
export function getCurrentSystemMessage(messages: TranscriptMessages): SystemMessage | undefined {
	const content: string[] = [];
	const sections = new Map<string, string>();
	let timestamp: number | undefined;
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		timestamp ??= message.timestamp;
		const text = contentText(message.content);
		if (text.length > 0) content.push(text);
		for (const [name, value] of Object.entries(message.sections ?? {})) {
			if (value === null) sections.delete(name);
			else sections.set(name, value);
		}
	}
	const tools = getCurrentTools(messages);
	if (timestamp === undefined && tools.length === 0) return undefined;
	return {
		role: "system",
		content: content.join("\n\n"),
		...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}),
		...(tools.length > 0 ? { toolsAdded: tools } : {}),
		timestamp: timestamp ?? 0,
	};
}

/** Render the current system prompt text after replaying every system message. */
export function getCurrentSystemPrompt(messages: TranscriptMessages): string {
	const message = getCurrentSystemMessage(messages);
	return message ? getSystemMessageText(message) : "";
}

/**
 * Rebuild the transcript for APIs without mid-conversation system messages: the replayed
 * system message leads, and every later system message is dropped.
 */
export function collapseSystemMessages(context: TranscriptContext): TranscriptContext {
	const head = getCurrentSystemMessage(context.messages);
	const messages = context.messages.filter((message) => message.role !== "system");
	return { messages: head ? [head, ...messages] : messages } as TranscriptContext;
}

/** Keep later system messages in place when the model accepts them; otherwise collapse them. */
export function resolveTranscript(
	context: TranscriptContext,
	supportsMidConvoSystemMessages: boolean | undefined,
): TranscriptContext {
	return supportsMidConvoSystemMessages ? context : collapseSystemMessages(context);
}

/**
 * Rebuild the transcript for APIs without mid-conversation system messages without changing the
 * prompt earlier requests sent, so a prompt change after the first reply extends the cached prefix
 * instead of rewriting it.
 *
 * The system messages that open the conversation, from the first one up to the next message, fold
 * into the leading message, exactly as {@link collapseSystemMessages} folds them, and the leading
 * message holds the current tools. The first request sends them all, so nothing is rewritten.
 *
 * Each later system message's {@link renderSystemMessageUpdate} text is sent as text blocks at its
 * place in the transcript, after any tool results that follow it, so that user and assistant turns
 * still alternate: added after the blocks of the user message before it; after tool results, as a
 * user message of its own marked by {@link followsToolResults}, which user input that follows joins;
 * or else put before the blocks of the user message after it, or else, between two assistant messages
 * or after the last one, as a user message of its own. An update never goes inside a tool result.
 * Blocks are only ever added after what an earlier request sent, so its cached prefix stays the same.
 */
export function appendSystemMessageUpdates(context: TranscriptContext): TranscriptContext {
	const messages = context.messages;
	const firstSystem = messages.findIndex(isSystemMessage);
	const firstInput =
		firstSystem === -1 ? -1 : messages.findIndex((message, index) => index > firstSystem && message.role !== "system");
	const cut = firstInput === -1 ? messages.length : firstInput;
	const folded = getCurrentSystemMessage(messages.slice(0, cut));
	const tools = getCurrentTools(messages);
	const result: Message[] = [];
	if (folded || tools.length > 0) {
		const { toolsAdded: _toolsAdded, ...prompt } = folded ?? { role: "system" as const, content: "", timestamp: 0 };
		result.push({ ...prompt, ...(tools.length > 0 ? { toolsAdded: tools } : {}) });
	}
	let updates: { texts: TextContent[]; timestamp: number } | undefined;
	/** Replaces the last message with `message`, which keeps its place after tool results. */
	const replaceLast = (message: UserMessage): void => {
		if (afterToolResults.has(result[result.length - 1]!)) afterToolResults.add(message);
		result[result.length - 1] = message;
	};
	/** Places the pending updates before `next`, the message about to be added, or at the end; returns `next` to add. */
	const placeUpdates = (next: Message | undefined): Message | undefined => {
		if (!updates) return next;
		const { texts, timestamp } = updates;
		updates = undefined;
		// Appended blocks only ever follow blocks an earlier request already sent, so the cached block prefix stays
		// intact; a leading block goes into a message no request has sent yet.
		const last = result.at(-1);
		if (last?.role === "user") {
			replaceLast({ ...last, content: [...asBlocks(last.content), ...texts] });
			return next;
		}
		// Never inside a tool result, where the model would read it as tool output.
		if (last?.role === "toolResult") {
			const update: UserMessage = { role: "user", content: texts, timestamp };
			afterToolResults.add(update);
			result.push(update);
			return next;
		}
		if (next?.role === "user") return { ...next, content: [...texts, ...asBlocks(next.content)] };
		result.push({ role: "user", content: texts, timestamp });
		return next;
	};
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role === "system") {
			if (index < cut) continue;
			const text = renderSystemMessageUpdate(message);
			if (text.length === 0) continue;
			updates ??= { texts: [], timestamp: message.timestamp };
			updates.texts.push({ type: "text", text });
			continue;
		}
		// A tool call's results must directly follow it, so an update waits until after them.
		if (message.role === "toolResult") {
			result.push(message);
			continue;
		}
		const placed = placeUpdates(message)!;
		const last = result.at(-1);
		// User input after an update that follows tool results joins it, so user messages never sit side by side.
		if (placed.role === "user" && last?.role === "user" && afterToolResults.has(last)) {
			replaceLast({
				...last,
				content: [...asBlocks(last.content), ...asBlocks(placed.content)],
				...(placed.cacheBreakpoint ? { cacheBreakpoint: true } : {}),
			});
			continue;
		}
		result.push(placed);
	}
	placeUpdates(undefined);
	return { messages: result } as TranscriptContext;
}

/** User messages of prompt updates that {@link appendSystemMessageUpdates} placed directly after tool results. */
const afterToolResults = new WeakSet<Message>();

/**
 * Whether `message` is a user message of prompt updates, possibly followed by user input, that
 * {@link appendSystemMessageUpdates} placed directly after tool results. Providers whose tool results are user content
 * send its blocks after the tool results in the same user message, so user turns never sit side by side; others send
 * it as the user message after the tool messages, with a fixed assistant message between them where the endpoint
 * rejects a user message directly after a tool message.
 */
export function followsToolResults(message: Message): boolean {
	return afterToolResults.has(message);
}

function asBlocks(content: UserMessage["content"]): Exclude<UserMessage["content"], string> {
	return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/**
 * Keep later system messages in place when the model accepts them; otherwise append each prompt
 * change after the history earlier requests sent ({@link appendSystemMessageUpdates}).
 */
export function resolveRequestTranscript(
	context: TranscriptContext,
	supportsMidConvoSystemMessages: boolean | undefined,
): TranscriptContext {
	return supportsMidConvoSystemMessages ? context : appendSystemMessageUpdates(context);
}

/** Strip executable and display-only fields from a tool before transcript comparison or persistence. */
export function toToolDeclaration(tool: Tool): Tool {
	return {
		name: tool.name,
		description: tool.description,
		parameters: JSON.parse(JSON.stringify(tool.parameters)) as Tool["parameters"],
		...(tool.constrainedSampling === undefined ? {} : { constrainedSampling: tool.constrainedSampling }),
	};
}

/** Code point order, the same on every host and locale. */
function compareCodePoints(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

/** Serializes the entries of an object in code point order of their keys, each value with `serialize`. */
function canonicalObject(value: object, serialize: (key: string, item: unknown) => string): string {
	const entries = Object.entries(value)
		.filter(([, item]) => item !== undefined)
		.sort(([left], [right]) => compareCodePoints(left, right));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${serialize(key, item)}`).join(",")}}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `value` serialized with every object's keys in code point order; array order is kept. */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (!isPlainObject(value)) return JSON.stringify(value);
	return canonicalObject(value, (_key, item) => canonicalJson(item));
}

/** JSON Schema keywords whose value is a schema, or for `items` an ordered list of schemas (a tuple). */
const SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
	"additionalItems",
	"additionalProperties",
	"contains",
	"contentSchema",
	"else",
	"if",
	"items",
	"not",
	"propertyNames",
	"then",
	"unevaluatedItems",
	"unevaluatedProperties",
]);
/** JSON Schema keywords whose value is an ordered list of schemas. */
const SUBSCHEMA_LIST_KEYWORDS: ReadonlySet<string> = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
/** JSON Schema keywords whose value maps names to schemas. `dependencies` also maps names to lists of names. */
const SUBSCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
	"$defs",
	"definitions",
	"dependentSchemas",
	"patternProperties",
	"properties",
]);
/** JSON Schema keywords whose value is a list of names (or of type names, for `type`) that form a set. */
const NAME_SET_KEYWORDS: ReadonlySet<string> = new Set(["required", "type"]);

function canonicalSchemaList(value: unknown): string {
	return Array.isArray(value) ? `[${value.map(canonicalSchema).join(",")}]` : canonicalJson(value);
}

/** A list of names serialized in code point order, since the names it holds form a set; anything else as JSON. */
function canonicalNameSet(value: unknown): string {
	if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) return canonicalJson(value);
	return canonicalJson([...value].sort(compareCodePoints));
}

/**
 * A JSON Schema serialized like {@link canonicalJson}, except that lists of names that form a set are sorted, so a
 * schema that lists them in another order means the same: `required`, a list of `type`s, the names of
 * `dependentRequired`, and the names a property of `dependencies` requires. Only these keywords where a schema is
 * expected count; values (`enum`, `const`, `default`, `examples`), property names, tuples and lists of alternatives keep
 * their order.
 */
function canonicalSchema(schema: unknown): string {
	if (!isPlainObject(schema)) return canonicalJson(schema);
	return canonicalObject(schema, (key, item) => {
		if (NAME_SET_KEYWORDS.has(key)) return canonicalNameSet(item);
		if (key === "dependentRequired" && isPlainObject(item)) {
			return canonicalObject(item, (_name, names) => canonicalNameSet(names));
		}
		if (SUBSCHEMA_KEYWORDS.has(key)) return Array.isArray(item) ? canonicalSchemaList(item) : canonicalSchema(item);
		if (SUBSCHEMA_LIST_KEYWORDS.has(key)) return canonicalSchemaList(item);
		if (key === "dependencies" && isPlainObject(item)) {
			return canonicalObject(item, (_name, dependency) =>
				Array.isArray(dependency) ? canonicalNameSet(dependency) : canonicalSchema(dependency),
			);
		}
		if (SUBSCHEMA_MAP_KEYWORDS.has(key) && isPlainObject(item)) {
			return canonicalObject(item, (_name, subschema) => canonicalSchema(subschema));
		}
		return canonicalJson(item);
	});
}

/** A tool declaration serialized canonically: its parameters as a JSON Schema, every other field as JSON. */
function canonicalDeclaration(declaration: Tool): string {
	return canonicalObject(declaration, (key, item) =>
		key === "parameters" ? canonicalSchema(item) : canonicalJson(item),
	);
}

/**
 * Whether two JSON Schemas describe the same values, as {@link declarationsEqual} compares tool parameters: object keys
 * in any order, and the names a `required`, `type` or `dependentRequired` list holds in any order.
 */
export function jsonSchemasEqual(left: JsonSchema | undefined, right: JsonSchema | undefined): boolean {
	return canonicalSchema(left) === canonicalSchema(right);
}

/** The JSON text of a parameter schema, and its canonical form once a comparison needs it. */
interface SchemaForms {
	json: string;
	canonical?: string;
}

/**
 * The serialized forms of each parameter schema object compared so far. A schema is serialized once for its
 * lifetime instead of on every comparison, which runs for every active tool on every turn. Schemas are treated
 * as immutable: a tool whose parameters change gets a new schema object, so a stale entry is never consulted.
 */
const schemaForms = new WeakMap<object, SchemaForms>();

function formsOf(schema: object): SchemaForms {
	let forms = schemaForms.get(schema);
	if (forms === undefined) {
		forms = { json: JSON.stringify(schema) };
		schemaForms.set(schema, forms);
	}
	return forms;
}

/** The canonical form of the schema's JSON round trip, the same value {@link toToolDeclaration} would carry. */
function canonicalFormOf(schema: object): string {
	const forms = formsOf(schema);
	forms.canonical ??= canonicalSchema(JSON.parse(forms.json));
	return forms.canonical;
}

function parametersEqual(left: object, right: object): boolean {
	return (
		left === right ||
		formsOf(left).json === formsOf(right).json ||
		canonicalFormOf(left) === canonicalFormOf(right)
	);
}

function sameJsonValue(left: unknown, right: unknown): boolean {
	return left === right || canonicalJson(left) === canonicalJson(right);
}

/**
 * Whether two tools declare the same interface to the model.
 *
 * Both sides compare as their {@link toToolDeclaration} forms would: the JSON round-trip drops the schema metadata
 * keys (TypeBox's non-enumerable kind marks) and `undefined` fields that a structural comparison would see.
 * Object keys are compared in a canonical order, so a schema rebuilt with its keys in another order, as a server may
 * send it after reconnecting, is not a new definition. A schema's `required` names, its list of `type`s and the names
 * `dependentRequired` or `dependencies` lists form sets and may come in any order; other arrays, such as `enum` values
 * or tuple items, keep their order. This avoids a deep-equal dependency in a browser-safe package. Each parameter
 * schema object is serialized once and its forms are reused by later comparisons.
 */
export function declarationsEqual(left: Tool, right: Tool): boolean {
	if (!isSchemaObject(left.parameters) || !isSchemaObject(right.parameters)) {
		return declarationsEqualBySerializing(left, right);
	}
	return (
		left.name === right.name &&
		sameJsonValue(left.description, right.description) &&
		sameJsonValue(left.constrainedSampling, right.constrainedSampling) &&
		parametersEqual(left.parameters, right.parameters)
	);
}

function isSchemaObject(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

function declarationsEqualBySerializing(left: Tool, right: Tool): boolean {
	const leftDeclaration = toToolDeclaration(left);
	const rightDeclaration = toToolDeclaration(right);
	return (
		JSON.stringify(leftDeclaration) === JSON.stringify(rightDeclaration) ||
		canonicalDeclaration(leftDeclaration) === canonicalDeclaration(rightDeclaration)
	);
}

export interface ToolStateChanges {
	toolsAdded: Tool[];
	toolsRemoved: ToolReference[];
}

/** Compare two complete tool states. A changed definition is a removal followed by an addition. */
export function getToolStateChanges(previous: readonly Tool[], current: readonly Tool[]): ToolStateChanges {
	const previousTools = new Map(previous.map((tool) => [tool.name, tool]));
	const currentTools = new Map(current.map((tool) => [tool.name, tool]));
	return {
		toolsAdded: current
			.filter((tool) => {
				const previousTool = previousTools.get(tool.name);
				return previousTool === undefined || !declarationsEqual(previousTool, tool);
			})
			.map(toToolDeclaration),
		toolsRemoved: previous
			.filter((tool) => {
				const currentTool = currentTools.get(tool.name);
				return currentTool === undefined || !declarationsEqual(tool, currentTool);
			})
			.map((tool) => ({ name: tool.name })),
	};
}

/** Every definition referenced by transcript tool state, in first-declaration order. */
export function getDeclaredTools(messages: TranscriptMessages): Tool[] {
	const definitions = new Map<string, Tool>();
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		for (const tool of message.toolsAdded ?? []) definitions.set(tool.name, tool);
	}
	return [...definitions.values()];
}

/**
 * Whether a tool name was declared twice with different definitions. A transport that can
 * only reference previously declared tools by name cannot replay such a history.
 *
 * @deprecated No built-in transport needs this anymore: Anthropic expresses redefinitions with
 * inline `tool_definition` blocks. Kept for API compatibility and will be removed in a future release.
 */
export function hasToolRedefinitions(messages: TranscriptMessages): boolean {
	const declared = new Map<string, Tool>();
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		for (const tool of message.toolsAdded ?? []) {
			const previous = declared.get(tool.name);
			if (previous !== undefined && !declarationsEqual(previous, tool)) return true;
			declared.set(tool.name, tool);
		}
	}
	return false;
}

/** Whether tool history contains a removal or same-name redeclaration that an addition-only transport cannot replay. */
export function hasNonAdditiveToolChanges(messages: TranscriptMessages): boolean {
	return findLastNonAdditiveToolChange(messages.filter(isSystemMessage)) >= 0;
}

/** Index of the last system message with a removal or same-name redeclaration, or -1. */
function findLastNonAdditiveToolChange(systemMessages: readonly SystemMessage[]): number {
	// A name declared before counts as a redeclaration even after its removal: Kimi K3 ignores a
	// removed tool that a later tool message declares again (verified October 2026).
	const declared = new Set<string>();
	let last = -1;
	for (let index = 0; index < systemMessages.length; index++) {
		const message = systemMessages[index];
		if ((message.toolsRemoved?.length ?? 0) > 0) last = index;
		for (const tool of message.toolsAdded ?? []) {
			if (declared.has(tool.name)) last = index;
			declared.add(tool.name);
		}
	}
	return last;
}

/**
 * How a transport can express tool changes after the first request.
 *
 * - `"none"`: only the top-level tool list exists; it always holds the current tools.
 * - `"additions"`: tools can be added at a later message, but not removed or redefined.
 * - `"changes"`: every tool, including the initial ones, is declared in place, and a later
 *   declaration under the same name replaces the earlier one. Removals are not expressible on
 *   the wire, so the transport announces them as text and the removed tools stay declared.
 */
export type TranscriptToolSupport = "none" | "additions" | "changes";

export interface TranscriptTools {
	/** Tools sent in the top-level request field. */
	requestTools: Tool[];
	/**
	 * Number of leading system messages whose tool changes `requestTools` already holds. Every
	 * later system message carries its own tool changes in place.
	 */
	foldedSystemMessages: number;
}

/**
 * Split tool declarations between the top-level request field and in-place changes.
 *
 * With `"changes"`, the top-level list stays empty and every system message, including the
 * leading one, declares its tools in place: an in-place declaration can replace an earlier
 * in-place one, but not a top-level one. With `"additions"`, a removal or redefinition cannot be
 * expressed in place, so the top-level list becomes the tool state after the last such change;
 * later additions stay anchored, and the cached prefix is invalidated once per removal instead
 * of on every later addition. With `"none"`, the top-level list is the current tool set.
 */
export function resolveTranscriptTools(messages: TranscriptMessages, support: TranscriptToolSupport): TranscriptTools {
	const systemMessages = messages.filter(isSystemMessage);
	if (support === "none") {
		return { requestTools: getCurrentTools(systemMessages), foldedSystemMessages: systemMessages.length };
	}
	if (support === "changes") return { requestTools: [], foldedSystemMessages: 0 };
	const folded = Math.max(
		getInitialSystemMessage(messages) ? 1 : 0,
		findLastNonAdditiveToolChange(systemMessages) + 1,
	);
	return { requestTools: getCurrentTools(systemMessages.slice(0, folded)), foldedSystemMessages: folded };
}
