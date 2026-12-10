import type { AgentTaskHost, ExtensionAPI, ExtensionContext } from "@bastani/atomic";
import type { SubagentToolResult } from "../../shared/types.js";
import { messageForSession } from "./model-wait-yield.js";

type LaunchUpdate = ((result: SubagentToolResult) => void) | undefined;

/** The text of a launch's result, as the message that reports it gives it. */
function resultText(result: SubagentToolResult): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

/**
 * Runs `launch`, a model's subagent launch with all it does before its children are admitted, until a message for the
 * session of `ctx` arrives. Then the call returns at once, and the launch goes on under its own signal, which only the
 * session's end stops. Its result reaches the session once, as a message.
 */
export async function launchUntilMessage(
	pi: Pick<ExtensionAPI, "sendMessage">,
	ctx: ExtensionContext,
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
		.then((result) =>
			session?.aborted === true
				? undefined
				: pi.sendMessage(
						{
							customType: "subagent_launch_outcome",
							content: `Outcome of the subagent launch that went on in the background: ${resultText(result)}`,
							display: true,
							details: result.isError === true ? { error: true } : {},
						},
						// A failure needs the model now; the task IDs of a launch are read at its next step.
						{ triggerTurn: result.isError === true },
					),
		)
		.catch(() => {})
		.finally(() => session?.removeEventListener("abort", stopWithSession));
	return {
		content: [
			{
				type: "text",
				text: "A message for this session arrived, so the subagent launch goes on in the background. A message gives its task IDs, or why it failed. Do not launch it again.",
			},
		],
		details: { mode, results: [] },
	};
}
