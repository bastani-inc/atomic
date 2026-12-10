import { type AgentTaskHost, type ExtensionAPI, type ExtensionContext, initTheme, NoticeLine } from "@bastani/atomic";
import type { Component } from "@bastani/atomic-tui";
import type { SubagentToolResult } from "../../shared/types.js";
import { messageForSession } from "./model-wait-yield.js";

type LaunchUpdate = ((result: SubagentToolResult) => void) | undefined;

/** The custom message that gives the outcome of a launch that a message moved to the background. */
export const SUBAGENT_LAUNCH_OUTCOME_TYPE = "subagent_launch_outcome";

interface LaunchOutcomeDetails {
	/** The tasks the launch's subagents run as. */
	readonly taskIds: readonly string[];
	readonly error?: true;
}

/**
 * The launches of this process that a message moved to the background, by their tool call id: null while the launch
 * still prepares, then its result, which their cards show.
 */
const movedLaunches = new Map<string, SubagentToolResult | null>();

/**
 * The launch that a message moved to the background in the tool call `toolCallId`: `preparing` while it prepares, its
 * result once it ended, or undefined when this process did not run it, as in a reopened transcript.
 */
export function movedLaunchState(
	toolCallId: string,
): { readonly kind: "preparing" } | { readonly kind: "ended"; readonly result: SubagentToolResult } | undefined {
	const launch = movedLaunches.get(toolCallId);
	if (launch === undefined) return undefined;
	return launch === null ? { kind: "preparing" } : { kind: "ended", result: launch };
}

/** The text of a launch's result, as the message that reports it gives it. */
function resultText(result: SubagentToolResult): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

/** The tasks the subagents of a launch's result run as. */
function launchedTaskIds(result: SubagentToolResult): string[] {
	const response = result.details?.taskResponse;
	if (response === undefined) return [];
	const outcomes = response.kind === "parallel" ? response.slots.map((slot) => slot.outcome) : [response];
	return outcomes.flatMap((outcome) => (outcome.kind === "admitted" ? [String(outcome.observation.taskId)] : []));
}

/** The message that gives the outcome of a moved launch, once. */
function launchOutcomeMessage(result: SubagentToolResult) {
	const failed = result.isError === true;
	const taskIds = launchedTaskIds(result);
	const started = taskIds.length === 1 ? "1 subagent" : `${taskIds.length} subagents`;
	const details: LaunchOutcomeDetails = failed ? { taskIds, error: true } : { taskIds };
	return {
		customType: SUBAGENT_LAUNCH_OUTCOME_TYPE,
		content: failed
			? `The subagent launch that went on in the background failed: ${resultText(result)}`
			: `The subagent launch that went on in the background started ${started}${taskIds.length > 0 ? ` as ${taskIds.join(", ")}` : ""}:\n${resultText(result)}`,
		display: true,
		details,
	};
}

/** The one line that shows the outcome of a moved launch in the chat; its whole text when expanded. */
export function renderLaunchOutcome(
	message: { readonly content?: unknown; readonly details?: unknown },
	options: { readonly expanded: boolean; readonly outputPad?: number },
): Component | undefined {
	const details = message.details as Partial<LaunchOutcomeDetails> | undefined;
	if (!Array.isArray(details?.taskIds)) return undefined;
	if (!(globalThis as Record<symbol, unknown>)[Symbol.for("@bastani/atomic:theme")]) initTheme("dark", false);
	const count = details.taskIds.length;
	return new NoticeLine(
		{
			status: details.error === true ? "failure" : "success",
			label: "Agent launch",
			outcome:
				details.error === true
					? "failed in the background"
					: `went on in the background · started ${count === 1 ? "1 subagent" : `${count} subagents`}`,
			meta: details.taskIds,
			detail: typeof message.content === "string" ? message.content : "",
			countHiddenDetail: true,
			...(options.outputPad === undefined ? {} : { outputPad: options.outputPad }),
		},
		options.expanded,
	);
}

/**
 * Runs `launch`, the model's subagent launch in the tool call `toolCallId` with all it does before its children are
 * admitted, until a message for the session of `ctx` arrives. Then the call returns at once, and the launch goes on
 * under its own signal, which only the session's end stops. Its result reaches the session once, as a message.
 */
export async function launchUntilMessage(
	pi: Pick<ExtensionAPI, "sendMessage">,
	ctx: ExtensionContext,
	toolCallId: string,
	callSignal: AbortSignal,
	onUpdate: LaunchUpdate,
	mode: "single" | "parallel",
	launch: (signal: AbortSignal, onUpdate: LaunchUpdate) => Promise<SubagentToolResult>,
): Promise<SubagentToolResult> {
	let host: AgentTaskHost | undefined;
	try {
		host = ctx.getAgentTaskHost?.();
	} catch {
		// A session whose task owner is closed has no calls to move: the launch reports that itself.
		host = undefined;
	}
	const own = new AbortController();
	const stopWithCall = () => own.abort(callSignal.reason);
	if (callSignal.aborted) stopWithCall();
	else callSignal.addEventListener("abort", stopWithCall, { once: true });
	let attached = true;
	const arrival = messageForSession(host);
	let run: Promise<SubagentToolResult>;
	try {
		run = launch(own.signal, (result) => {
			if (attached) onUpdate?.(result);
		});
	} catch (error) {
		arrival.stop();
		callSignal.removeEventListener("abort", stopWithCall);
		throw error;
	}
	let first: { readonly kind: "done"; readonly result: SubagentToolResult } | { readonly kind: "moved" };
	try {
		first = await Promise.race([
			run.then((result) => ({ kind: "done" as const, result })),
			arrival.arrived.then(() => ({ kind: "moved" as const })),
		]);
	} catch (error) {
		callSignal.removeEventListener("abort", stopWithCall);
		throw error;
	} finally {
		arrival.stop();
	}
	callSignal.removeEventListener("abort", stopWithCall);
	if (first.kind === "done") return first.result;
	attached = false;
	movedLaunches.set(toolCallId, null);
	const session = ctx.getCurrentSessionSignal?.() ?? ctx.sessionSignal;
	const stopWithSession = () => own.abort(session?.reason);
	if (session?.aborted) stopWithSession();
	else session?.addEventListener("abort", stopWithSession, { once: true });
	void run
		.then(
			(result) => result,
			(error: unknown): SubagentToolResult => ({
				content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
				isError: true,
				details: { mode, results: [] },
			}),
		)
		.then((result) => {
			movedLaunches.set(toolCallId, result);
			if (session?.aborted === true) return;
			// A failure needs the model now; the task IDs of a launch are read at its next step.
			return pi.sendMessage(launchOutcomeMessage(result), { triggerTurn: result.isError === true });
		})
		.catch(() => {})
		.finally(() => session?.removeEventListener("abort", stopWithSession));
	return {
		content: [
			{
				type: "text",
				text: "A message for this session arrived, so the subagent launch goes on in the background. A message gives its task IDs, or why it failed. Do not launch it again.",
			},
		],
		details: { mode, results: [], movedLaunch: true },
	};
}
