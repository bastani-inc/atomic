import type { TextContent } from "@bastani/atomic-ai";
import type { AgentMessage, AgentToolCall, AgentToolCallOutcome } from "./types.ts";

/** A call that fails this many times the same way (same tool, arguments and error) gets a note on its result. */
export const REPEATED_FAILURE_NOTE_AFTER = 2;

/** Past this many identical failures, a call whose arguments were rejected is reported as not run. */
export const REPEATED_FAILURE_BLOCK_AFTER = 4;

/** How many of the transcript's latest tool results are compared with a failed call. */
export const REPEATED_FAILURE_WINDOW = 64;

/** After this many identical failures in a row, the loop stops the run once the response's tool calls finish. */
export const REPEATED_FAILURE_STOP_AFTER = 25;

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

/** The note that ends the run after `count` identical failures in a row. */
export function repeatedFailureStopNote(count: number, cause: ToolFailureCause): string {
	if (cause === "arguments") {
		return `${NOTE_PREFIX}${count} times in a row and was not run, so the agent stopped after the tool calls of this response. The error above says what to change; change the call before trying it again.`;
	}
	return `${NOTE_PREFIX}${count} times in a row, so the agent stopped after the tool calls of this response. The error above says what to change. To wait for something to become ready, run one command that retries with a pause.`;
}

function failureText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(part): part is TextContent =>
				part?.type === "text" && typeof part.text === "string" && !NOTE_PATTERN.test(part.text),
		)
		.map((part) => part.text)
		.join("\n");
}

function sortedKeys(value: unknown): unknown {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
	return Object.fromEntries(
		Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
	);
}

/** The arguments as sorted-key JSON, or `undefined` when they can't be serialized (a BigInt, a cycle, a throwing getter). */
function canonicalArguments(args: unknown): string | undefined {
	try {
		return JSON.stringify(args, (_key, value) => sortedKeys(value)) ?? "";
	} catch {
		return undefined;
	}
}

/**
 * How many times this failure has now happened: 1 for this call, plus each earlier failed tool result, among the
 * transcript's latest `window` tool results, from the same tool with the same arguments and the same error text.
 * Each earlier result is compared with the call that issued it: the nearest earlier assistant message holding its
 * call ID, so an ID a provider reuses in a later message never borrows the other call's arguments. Arguments that
 * can't be serialized match nothing.
 */
export function countRepeatedFailures(
	messages: readonly AgentMessage[],
	toolCall: AgentToolCall,
	errorText: string,
	window = REPEATED_FAILURE_WINDOW,
): number {
	const callArguments = canonicalArguments(toolCall.arguments);
	if (callArguments === undefined) return 1;
	const resultsAwaitingTheirCall = new Map<string, number>();
	let count = 1;
	let toolResultsSeen = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		if (toolResultsSeen >= window && resultsAwaitingTheirCall.size === 0) break;
		const message = messages[index];
		if (message.role === "toolResult") {
			if (toolResultsSeen >= window) continue;
			toolResultsSeen++;
			if (message.isError && message.toolName === toolCall.name && failureText(message.content) === errorText) {
				resultsAwaitingTheirCall.set(
					message.toolCallId,
					(resultsAwaitingTheirCall.get(message.toolCallId) ?? 0) + 1,
				);
			}
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content) {
				if (part?.type !== "toolCall") continue;
				const awaiting = resultsAwaitingTheirCall.get(part.id);
				if (awaiting === undefined) continue;
				resultsAwaitingTheirCall.delete(part.id);
				if (part.name === toolCall.name && canonicalArguments(part.arguments) === callArguments) count += awaiting;
			}
		}
	}
	return count;
}

/**
 * How many times in a row this failure has now happened: 1 for this call, plus each tool result right before it that
 * failed the same way (same tool, same arguments, paired with the call that issued them, and the same error text).
 * Any other tool result, or a user message, ends the run of failures. Counting stops at `limit`.
 */
export function countFailuresInARow(
	messages: readonly AgentMessage[],
	toolCall: AgentToolCall,
	errorText: string,
	limit = REPEATED_FAILURE_STOP_AFTER,
): number {
	const callArguments = canonicalArguments(toolCall.arguments);
	if (callArguments === undefined) return 1;
	const sameErrorsNewestFirst: Array<boolean | undefined> = [];
	const positionsAwaitingTheirCall = new Map<string, number[]>();
	let collecting = true;
	for (let index = messages.length - 1; index >= 0; index--) {
		if (!collecting && positionsAwaitingTheirCall.size === 0) break;
		const message = messages[index];
		if (message.role === "toolResult") {
			if (!collecting) continue;
			const sameError =
				message.isError && message.toolName === toolCall.name && failureText(message.content) === errorText;
			if (!sameError || sameErrorsNewestFirst.length >= limit - 1) {
				collecting = false;
				continue;
			}
			const positions = positionsAwaitingTheirCall.get(message.toolCallId) ?? [];
			positions.push(sameErrorsNewestFirst.length);
			positionsAwaitingTheirCall.set(message.toolCallId, positions);
			sameErrorsNewestFirst.push(undefined);
		} else if (message.role === "user") {
			collecting = false;
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content) {
				if (part?.type !== "toolCall") continue;
				const positions = positionsAwaitingTheirCall.get(part.id);
				if (positions === undefined) continue;
				positionsAwaitingTheirCall.delete(part.id);
				const sameCall = part.name === toolCall.name && canonicalArguments(part.arguments) === callArguments;
				for (const position of positions) sameErrorsNewestFirst[position] = sameCall;
			}
		}
	}
	const firstDifferent = sameErrorsNewestFirst.indexOf(false);
	const firstUnpaired = sameErrorsNewestFirst.indexOf(undefined);
	const streak = Math.min(
		firstDifferent === -1 ? sameErrorsNewestFirst.length : firstDifferent,
		firstUnpaired === -1 ? sameErrorsNewestFirst.length : firstUnpaired,
	);
	return 1 + streak;
}

/**
 * Appends the repeated-failure note to a failed outcome when the transcript holds identical earlier failures.
 * `stopsRun` is true after `REPEATED_FAILURE_STOP_AFTER` identical failures in a row: the note then says the agent
 * stopped, and the caller must end the run once the response's tool calls finish. Successful outcomes come back
 * unchanged. The note holds only the count and fixed text.
 */
export function withRepeatedFailureNote<T extends AgentToolCallOutcome>(
	messages: readonly AgentMessage[],
	outcome: T,
	cause: ToolFailureCause,
): { outcome: T; stopsRun: boolean } {
	if (!outcome.isError) return { outcome, stopsRun: false };
	const content = outcome.result.content ?? [];
	if (!Array.isArray(content)) return { outcome, stopsRun: false };
	const errorText = failureText(content);
	const inARow = countFailuresInARow(messages, outcome.toolCall, errorText);
	const stopsRun = inARow >= REPEATED_FAILURE_STOP_AFTER;
	const note = stopsRun
		? repeatedFailureStopNote(inARow, cause)
		: repeatedFailureNote(countRepeatedFailures(messages, outcome.toolCall, errorText), cause);
	if (!note) return { outcome, stopsRun };
	return {
		outcome: { ...outcome, result: { ...outcome.result, content: [...content, { type: "text", text: note }] } },
		stopsRun,
	};
}
