import type { ImageContent, TextContent, ToolResultMessage } from "@bastani/atomic-ai";
import type { AgentMessage, AgentToolCall, AgentToolCallOutcome } from "./types.ts";

/** A call that fails this many times the same way (same tool, arguments and error) gets a note on its result. */
export const REPEATED_FAILURE_NOTE_AFTER = 2;

/** Past this many identical failures, a call whose arguments were rejected is reported as not run. */
export const REPEATED_FAILURE_BLOCK_AFTER = 4;

/** How many of the transcript's latest tool results are compared with a failed call. */
export const REPEATED_FAILURE_WINDOW = 64;

/**
 * Why a call failed. `arguments`: argument preparation or schema validation rejected them, which depends only on the
 * call, so an identical retry fails again. `environment`: anything else (an unknown tool, a `beforeToolCall` block,
 * the tool's own run, `afterToolCall`), which an identical retry can pass once what the call depends on changes.
 */
export type ToolFailureCause = "arguments" | "environment";

const NOTE_PREFIX = "This exact call failed the same way ";
const NOTE_PATTERN = /^This exact call failed the same way \d+ times\b/;

/** The note a failed call's result gets after `count` identical failures, or `undefined` below the threshold. */
export function repeatedFailureNote(count: number, cause: ToolFailureCause): string | undefined {
	if (count < REPEATED_FAILURE_NOTE_AFTER) return undefined;
	if (cause === "environment") {
		return `${NOTE_PREFIX}${count} times. The error above says what to change; repeat it unchanged only if something it depends on has changed.`;
	}
	const notRun = count > REPEATED_FAILURE_BLOCK_AFTER ? " and was not run" : "";
	return `${NOTE_PREFIX}${count} times${notRun}. The error above says what to change; don't repeat the call unchanged.`;
}

function failureText(content: readonly (TextContent | ImageContent)[] | undefined): string {
	return (content ?? [])
		.filter((part): part is TextContent => part.type === "text" && !NOTE_PATTERN.test(part.text))
		.map((part) => part.text)
		.join("\n");
}

function sortedKeys(value: unknown): unknown {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
	return Object.fromEntries(
		Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
	);
}

function canonicalArguments(toolCall: AgentToolCall): string {
	return JSON.stringify(toolCall.arguments, (_key, value) => sortedKeys(value)) ?? "";
}

/**
 * How many times this failure has now happened: 1 for this call, plus each earlier failed tool result, among the
 * transcript's latest `window` tool results, from the same tool with the same arguments and the same error text.
 */
export function countRepeatedFailures(
	messages: readonly AgentMessage[],
	toolCall: AgentToolCall,
	errorText: string,
	window = REPEATED_FAILURE_WINDOW,
): number {
	const issuedCalls = new Map<string, AgentToolCall>();
	const sameErrors: ToolResultMessage[] = [];
	const unresolvedCallIds = new Set<string>();
	let toolResultsSeen = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		if (toolResultsSeen >= window && unresolvedCallIds.size === 0) break;
		const message = messages[index];
		if (message.role === "toolResult") {
			if (toolResultsSeen >= window) continue;
			toolResultsSeen++;
			if (message.isError && message.toolName === toolCall.name && failureText(message.content) === errorText) {
				sameErrors.push(message);
				unresolvedCallIds.add(message.toolCallId);
			}
		} else if (message.role === "assistant") {
			for (const part of message.content) {
				if (part.type !== "toolCall" || !unresolvedCallIds.delete(part.id)) continue;
				issuedCalls.set(part.id, part);
			}
		}
	}
	if (sameErrors.length === 0) return 1;
	const callArguments = canonicalArguments(toolCall);
	let count = 1;
	for (const result of sameErrors) {
		const issued = issuedCalls.get(result.toolCallId);
		if (issued?.name === toolCall.name && canonicalArguments(issued) === callArguments) count++;
	}
	return count;
}

/**
 * Appends the repeated-failure note to a failed outcome when the transcript holds identical earlier failures.
 * Successful outcomes come back unchanged. The note holds only the count and fixed text.
 */
export function withRepeatedFailureNote<T extends AgentToolCallOutcome>(
	messages: readonly AgentMessage[],
	outcome: T,
	cause: ToolFailureCause,
): T {
	if (!outcome.isError) return outcome;
	const content = outcome.result.content ?? [];
	const note = repeatedFailureNote(countRepeatedFailures(messages, outcome.toolCall, failureText(content)), cause);
	if (!note) return outcome;
	return { ...outcome, result: { ...outcome.result, content: [...content, { type: "text", text: note }] } };
}
