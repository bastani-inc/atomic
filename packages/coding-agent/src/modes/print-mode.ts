/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */

import type { AgentMessage } from "@bastani/atomic-agent-core";
import type { AssistantMessage, ImageContent, ToolResultMessage } from "@bastani/atomic-ai/compat";
import { sessionConflictMessage } from "../cli/settings-startup.ts";
import type { AgentSession, AgentSessionEvent } from "../core/agent-session.js";
import type { AgentSessionRuntime } from "../core/agent-session-runtime.ts";
import { announceSessionSnapshots, saveSnapshotAtSessionEnd } from "../core/agent-session-snapshots.js";
import { type CommandAnswer, CommandDeliveries, collectCommandDeliveries } from "../core/command-deliveries.ts";
import type { ExtensionError } from "../core/extensions/index.js";
import type { ToolDefinition } from "../core/extensions/types.ts";
import { enablePrintModelSelection, hasPrintModelSelection } from "../core/first-prompt-model.ts";
import type { CustomMessage } from "../core/messages.ts";
import { formatModelLabel } from "../core/model-label.ts";
import { flushRawStdout, writeRawStdout } from "../core/output-guard.ts";
import {
	type BlueprintBuildFinished,
	type BlueprintBuildWaiting,
	blueprintBuildsSettled,
	onBlueprintBuildFinished,
	onBlueprintBuildWaiting,
} from "../core/resume/blueprint/barrier.ts";
import { serviceTierWarnings } from "../core/service-tier-warnings.ts";
import { formatAppendRecoveryNotice } from "../core/session-append-recovery.js";
import { isSessionLoadEvent, subscribeToLiveSessionLoads } from "../core/session-load-events.js";
import { ranOnModelLine, TASK_COMPLETION_MESSAGE_TYPE } from "../core/tasks/completion.js";
import { reportDiagnostics } from "../main-stdio.ts";
import { stripTerminalControls } from "../utils/ansi.js";
import { startedWithHangupIgnored } from "../utils/inherited-hangup.js";
import { killTrackedDetachedChildren } from "../utils/shell.ts";
import { toJsonEvent } from "./json-event.ts";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
}

/** One stderr line: provider errors can carry line breaks and control characters. */
function singleLine(text: string): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
}

function isCommandExtensionError(error: ExtensionError): boolean {
	return error.event === "command" || error.extensionPath.startsWith("command:");
}

/** A message the run could not save to its session (#4226): the run fails, but its answer still prints. */
function isSessionSaveError(error: ExtensionError): boolean {
	return error.extensionPath === "<session>" && error.event === "message_end";
}

/**
 * The messages that end the run. A compaction that ran after the last turn leaves only its boundary message in
 * context; the turn's answer or failure is then read from the session's branch, where it is kept.
 */
function messagesBeforeTrailingBoundary(session: AgentSession, runStart: number): readonly AgentMessage[] {
	const messages = withoutTrailingNotices(session.state.messages, runStart);
	const last = messages[messages.length - 1];
	if (last?.role !== "custom" || last.customType !== "compaction") return messages;
	return session.sessionManager
		.getBranch()
		.flatMap((entry) => (entry.type === "message" && entry.message.role !== "system" ? [entry.message] : []));
}

/**
 * `messages` without the background task notices after this run's last reply. A notice that arrives after the answer,
 * as when a tool call already returned the task's result, is not the answer: the run prints the reply before it
 * (#7177). Notices with no reply of this run before them stay.
 */
function withoutTrailingNotices(messages: readonly AgentMessage[], runStart: number): readonly AgentMessage[] {
	let end = messages.length;
	while (end > runStart) {
		const message = messages[end - 1]!;
		if (message.role !== "custom" || message.customType !== TASK_COMPLETION_MESSAGE_TYPE) break;
		end--;
	}
	if (end === messages.length || end <= runStart || messages[end - 1]?.role !== "assistant") return messages;
	return messages.slice(0, end);
}

/** Whether `message` is a model reply that failed or was aborted. */
function failedReply(message: AgentMessage | undefined): boolean {
	return message?.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted");
}

function displayableCustomText(message: CustomMessage): string | undefined {
	if (message.display !== true) return undefined;
	if (typeof message.content === "string") return message.content;

	let text = "";
	let hasTextPart = false;
	for (const part of message.content) {
		if (part.type === "text") {
			hasTextPart = true;
			text += part.text;
		}
	}

	return hasTextPart ? text : undefined;
}

type MaybeTerminatingToolResult = {
	terminate?: boolean;
};

type ToolExecutionEndSessionEvent = Extract<AgentSessionEvent, { type: "tool_execution_end" }>;

type GetToolDefinition = (name: string) => ToolDefinition | undefined;

function isStructuredOutputTool(getToolDefinition: GetToolDefinition, name: string): boolean {
	return getToolDefinition(name)?.structuredOutput === true;
}

function isTerminatingStructuredOutputEvent(
	event: AgentSessionEvent,
	getToolDefinition: GetToolDefinition,
): event is ToolExecutionEndSessionEvent {
	if (event.type !== "tool_execution_end") return false;
	if (!isStructuredOutputTool(getToolDefinition, event.toolName)) return false;
	if (event.isError) return false;
	const result = event.result as MaybeTerminatingToolResult | undefined;
	return result?.terminate === true;
}

function textFromToolResult(message: ToolResultMessage): string | undefined {
	let text = "";
	let hasTextPart = false;
	for (const part of message.content) {
		if (part.type === "text") {
			hasTextPart = true;
			text += part.text;
		}
	}
	return hasTextPart ? text : undefined;
}

function terminatingStructuredOutputText(
	message: ToolResultMessage,
	terminatingStructuredOutputCallIds: ReadonlySet<string>,
): string | undefined {
	if (!terminatingStructuredOutputCallIds.has(message.toolCallId)) return undefined;
	return textFromToolResult(message);
}

/** Writes a blueprint build event (#4748) as one JSON line on stdout, for `--mode json` and an RPC process's startup. */
export function writeBlueprintBuildEvent(event: BlueprintBuildFinished | BlueprintBuildWaiting): void {
	writeRawStdout(`${JSON.stringify(event)}\n`);
}

/**
 * Tells a run without a UI that a resume waits for another blueprint build of its worktree, as soon as it starts
 * waiting (#4748): JSON modes get the event on stdout, text mode a line on stderr. Returns the unsubscribe.
 */
export function announceBlueprintBuildWaits(json: boolean): () => void {
	return onBlueprintBuildWaiting((waiting) => {
		if (json) writeBlueprintBuildEvent(waiting);
		else reportDiagnostics([{ type: "info", message: waiting.message }]);
	});
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(runtimeHost: AgentSessionRuntime, options: PrintModeOptions): Promise<number> {
	const { mode, messages = [], initialMessage, initialImages } = options;
	let exitCode = 0;
	/** Whether a model fallback ran during this invocation; only then can its answer come from another model (#4223). */
	let fellBack = false;
	/** The model the latest fallback continued on and its level, shown beside it in the ran-on line (#4269). */
	let fallbackTarget: { model: string; thinkingLevel?: string } | undefined;
	let suppressFinalOutput = false;
	let activePromptHadCommandError = false;
	let stoppedByWriterConflict = false;
	/** Whether the last prompt's extension commands answered with messages they queued (#6113). */
	let commandAnswered = false;
	/**
	 * The last prompt's extension commands' own answer in each session: what the run prints for the session it ends in,
	 * whatever another sender saved after it.
	 */
	let commandAnswers: WeakMap<object, CommandAnswer> | undefined;
	/** Whether a model reply ended during this run: the session's last reply is then possibly this run's own. */
	let repliedThisRun = false;
	let session = runtimeHost.session;
	let unsubscribe: (() => void) | undefined;
	const stopSessionLoads =
		mode === "json"
			? subscribeToLiveSessionLoads(runtimeHost, (event) => writeRawStdout(`${JSON.stringify(event)}\n`))
			: undefined;
	const terminatingStructuredOutputCallIds = new Set<string>();
	let disposing: Promise<void> | undefined;
	// SIGTERM/SIGHUP received so far. Only a repeated signal forces exit during disposal.
	let signalCount = 0;
	const signalCleanupHandlers: Array<() => void> = [];

	// Callers share one disposal, so a signal during the final disposal waits for it to finish.
	const disposeRuntime = (): Promise<void> => {
		disposing ??= (async () => {
			unsubscribe?.();
			await runtimeHost.dispose().finally(() => stopSessionLoads?.());
		})();
		return disposing;
	};

	const registerSignalHandlers = (): void => {
		// SIGINT (Ctrl-C) ends the run the same way (#4748): a blueprint build still running behind the first turn is
		// stopped with its process tree instead of being left in its own process group.
		const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT"];
		if (process.platform !== "win32") {
			// A run started with SIGHUP ignored, as under `nohup`, goes on when its terminal closes.
			if (!startedWithHangupIgnored()) signals.push("SIGHUP");
		}

		for (const signal of signals) {
			const exitCode = signal === "SIGHUP" ? 129 : signal === "SIGINT" ? 130 : 143;
			const handler = () => {
				signalCount++;
				killTrackedDetachedChildren();
				if (signalCount > 1) process.exit(exitCode);
				void disposeRuntime().finally(() => {
					process.exit(exitCode);
				});
			};
			process.on(signal, handler);
			signalCleanupHandlers.push(() => process.off(signal, handler));
		}
	};

	registerSignalHandlers();
	// A resumed session's blueprint build may run behind its first turn (#4748): its warnings reach the user once it
	// ends, as a resume that waits shows them, and a JSON run emits the build's end as an event.
	// A resume that waits for another build of its worktree says so at once, not only in the warning after the wait.
	const stopAnnouncingFinished = onBlueprintBuildFinished((finished) => {
		if (mode === "json") writeBlueprintBuildEvent(finished);
		else reportDiagnostics(finished.notices);
	});
	const stopAnnouncingWaits = announceBlueprintBuildWaits(mode === "json");
	const stopAnnouncing = () => {
		stopAnnouncingFinished();
		stopAnnouncingWaits();
	};

	const promptWithScopedCommandSuppression = async (
		text: string,
		promptOptions?: { images?: ImageContent[] },
	): Promise<void> => {
		activePromptHadCommandError = false;
		try {
			const deliveries = new CommandDeliveries();
			const promptSession = session;
			await collectCommandDeliveries(deliveries, promptSession, () =>
				promptOptions === undefined ? promptSession.prompt(text) : promptSession.prompt(text, promptOptions),
			).catch((error: unknown) => {
				deliveries.close();
				throw error;
			});
			// #6113: an extension command can answer with a message it queues (`atomic.sendMessage`) and return before it is
			// delivered. Its answer, and the reply of a turn that message starts, come before the result and before the
			// next prompt; the session is closed only after them.
			const queued = await deliveries.settle();
			for (const error of queued.unreported) console.error(error instanceof Error ? error.message : String(error));
			commandAnswered = queued.answered;
			commandAnswers = queued.answered ? queued.answers : undefined;
			if (queued.lost) {
				// The command's answer was lost: an earlier reply must not stand in for it, so text output prints nothing
				// and fails. Its sender reported why. The JSON event stream never printed a reply in its place and keeps
				// its exit status.
				if (mode === "text") exitCode = 1;
				activePromptHadCommandError = true;
			}
			const conflict = session.getPersistenceFailure()?.conflict;
			if (conflict !== undefined) {
				stoppedByWriterConflict = true;
				exitCode = 1;
				console.error(sessionConflictMessage(conflict));
			}
		} finally {
			// Final-output suppression is scoped to the most recent prompt so a
			// later successful prompt in the same invocation can still print its
			// result. The non-zero exit code remains sticky across prompts.
			suppressFinalOutput = activePromptHadCommandError;
		}
	};

	const rebindSession = async (): Promise<void> => {
		session = runtimeHost.session;
		await session.bindExtensions({
			mode: mode === "json" ? "json" : "print",
			commandContextActions: {
				waitForIdle: () => session.agent.waitForIdle(),
				newSession: async (newSessionOptions) => runtimeHost.newSession(newSessionOptions),
				fork: async (entryId, forkOptions) => {
					const result = await runtimeHost.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, navigateOptions) => {
					const result = await session.navigateTree(targetId, {
						summarize: navigateOptions?.summarize,
						customInstructions: navigateOptions?.customInstructions,
						replaceInstructions: navigateOptions?.replaceInstructions,
						label: navigateOptions?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, switchOptions) => {
					return runtimeHost.switchSession(sessionPath, { ...switchOptions, history: "tail" });
				},
				reload: async () => {
					await session.reload();
				},
			},
			onError: (err) => {
				const isCommandError = isCommandExtensionError(err);
				if (isCommandError || isSessionSaveError(err)) exitCode = 1;
				activePromptHadCommandError = activePromptHadCommandError || isCommandError;
				if (isSessionSaveError(err) && session.getPersistenceFailure()?.conflict !== undefined) return;
				console.error(`Extension error (${err.extensionPath}): ${err.error}`);
			},
		});
		enablePrintModelSelection(session);

		unsubscribe?.();
		unsubscribe = session.subscribe((event) => {
			if (isSessionLoadEvent(event)) return;
			if (isTerminatingStructuredOutputEvent(event, (name) => session.getToolDefinition(name))) {
				terminatingStructuredOutputCallIds.add(event.toolCallId);
			}
			if (event.type === "message_end" && event.message.role === "assistant") repliedThisRun = true;
			if (event.type === "session_storage_reconnect") {
				reportDiagnostics([
					{ type: event.state === "waiting" ? "warning" : "info", message: formatAppendRecoveryNotice(event) },
				]);
			}
			if (
				mode !== "json" &&
				(event.type === "snapshot_restored" || event.type === "snapshot_save_failed") &&
				event.notice !== undefined
			) {
				console.error(`Warning: ${event.notice}`);
			}
			if (mode === "json") {
				writeRawStdout(`${JSON.stringify(toJsonEvent(event))}\n`);
			} else if (event.type === "message_end" && event.message.role === "assistant") {
				// Print mode keeps stdout for the final answer; show live tool progress separately.
				if (event.message.stopReason === "toolUse") {
					for (const part of event.message.content) {
						if (part.type === "text" && part.anthropicProgressSignature !== undefined) {
							const text = stripTerminalControls(part.text).trim();
							if (text) console.error(text);
						}
					}
				}
				for (const warning of serviceTierWarnings(event.message)) console.error(`Warning: ${warning}`);
			} else if (event.type === "auto_retry_start" && event.delayMs >= 24 * 60 * 60 * 1000) {
				const days = Math.ceil(event.delayMs / (24 * 60 * 60 * 1000));
				console.error(
					`Waiting about ${days} ${days === 1 ? "day" : "days"} before retrying the request. Press Ctrl+C to cancel.`,
				);
			} else if (event.type === "model_fallback_start") {
				fellBack = true;
				fallbackTarget = { model: event.to, thinkingLevel: event.toThinkingLevel };
				// A fallback is never silent: the answer that follows comes from another model (#4223). Each model reads
				// as its raw ID and level (#4269).
				const from = formatModelLabel(event.from, { thinkingLevel: event.fromThinkingLevel });
				const to = formatModelLabel(event.to, { thinkingLevel: event.toThinkingLevel });
				console.error(`Model fallback: ${from} failed, continuing on ${to}: ${singleLine(event.reason)}`);
			}
		});
		announceSessionSnapshots(session);
	};

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
	});

	try {
		if (
			runtimeHost.modelFallbackReason === "configured-provider-unsupported" &&
			(!(initialMessage || messages.length) || !hasPrintModelSelection(session))
		) {
			if (runtimeHost.modelFallbackMessage) console.error(runtimeHost.modelFallbackMessage);
			return 1;
		}
		if (mode === "json") {
			const header = session.sessionManager.getHeader();
			if (header) {
				writeRawStdout(`${JSON.stringify(header)}\n`);
			}
		}

		await rebindSession();
		// The model this run was asked to use, reported beside the one it ran on after a fallback (#4223), and where this
		// run's messages start, so an answer from an earlier run in a continued session is never judged.
		const requestedLevel = session.model?.reasoning ? session.thinkingLevel : undefined;
		const requestedModel = session.model
			? `${session.model.provider}/${session.model.id}${requestedLevel ? `:${requestedLevel}` : ""}`
			: undefined;
		const runSession = session;
		const runStart = session.state.messages.length;

		if (initialMessage) {
			await promptWithScopedCommandSuppression(initialMessage, { images: initialImages });
		}

		for (const message of messages) {
			// A newer writer owns the saved turn; unattended prompts must not continue past it.
			if (stoppedByWriterConflict) break;
			await promptWithScopedCommandSuppression(message);
		}

		const state = session.state;
		const finalMessages = messagesBeforeTrailingBoundary(session, runStart);
		const sessionLast = finalMessages[finalMessages.length - 1];
		// A command's own answer in the session the run ends in is what its messages and their turns saved there, not a
		// message another sender saved after it.
		const commandAnswer = commandAnswers?.get(session);
		const ownAnswer = commandAnswer !== undefined;
		const lastMessage = commandAnswer?.answer ?? sessionLast;
		const lastAssistantMessage = (
			ownAnswer ? commandAnswer.reply : [...finalMessages].reverse().find((message) => message.role === "assistant")
		) as AssistantMessage | undefined;
		const runAnswer =
			fellBack && session === runSession
				? ([...state.messages.slice(runStart)].reverse().find((message) => message.role === "assistant") as
						| AssistantMessage
						| undefined)
				: undefined;
		const answerModel = runAnswer === undefined ? undefined : `${runAnswer.provider}/${runAnswer.model}`;
		const ranOn =
			answerModel === undefined
				? undefined
				: ranOnModelLine({
						kind: "agent",
						model: answerModel,
						thinking: fallbackTarget?.model === answerModel ? fallbackTarget.thinkingLevel : undefined,
						requestedModel,
					});
		if (ranOn && mode === "text" && !suppressFinalOutput) console.error(ranOn);
		// A command that answered with a message, in a run where no model replied, is not cut by an earlier run's reply
		// that reached the output limit.
		const answeredByCommand = !ownAnswer && commandAnswered && !repliedThisRun && lastMessage?.role !== "assistant";
		if (
			!answeredByCommand &&
			lastAssistantMessage?.stopReason === "length" &&
			mode === "text" &&
			!suppressFinalOutput
		) {
			console.error("Response was truncated: the model reached its output token limit.");
			exitCode = 1;
		}

		// The JSON event stream showed the session's final message as it is: a failed reply there still fails the run.
		if (mode === "json" && ownAnswer && failedReply(sessionLast)) exitCode = 1;
		if (lastMessage?.role === "assistant") {
			const assistantMsg = lastMessage as AssistantMessage;
			if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
				if (mode === "text" && !suppressFinalOutput) {
					console.error(
						assistantMsg.stopReason === "error"
							? `Model ${assistantMsg.provider}/${assistantMsg.model} failed: ${assistantMsg.errorMessage || "Request error"}`
							: assistantMsg.errorMessage || `Request ${assistantMsg.stopReason}`,
					);
				}
				exitCode = 1;
			} else if (mode === "text" && !suppressFinalOutput) {
				for (const content of assistantMsg.content) {
					if (content.type === "text") {
						writeRawStdout(`${content.text}\n`);
					}
				}
			}
		} else if (mode === "text" && !suppressFinalOutput) {
			if (lastMessage?.role === "custom") {
				const text = displayableCustomText(lastMessage as CustomMessage);
				if (text !== undefined) {
					writeRawStdout(`${text}\n`);
				}
			} else if (lastMessage?.role === "toolResult") {
				const text = terminatingStructuredOutputText(
					lastMessage as ToolResultMessage,
					terminatingStructuredOutputCallIds,
				);
				if (text !== undefined) {
					writeRawStdout(`${text}\n`);
				}
			}
		}

		return exitCode;
	} catch (error: unknown) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		// A blueprint build may still run behind the first turn (#4748), also for a session opened since in its worktree:
		// the run ends once every build it started has settled, so it never leaves a restored worktree half built.
		await blueprintBuildsSettled();
		// The run is over: save the worktree snapshot while the session's listeners still report a failure.
		const ended = await saveSnapshotAtSessionEnd(runtimeHost.session).catch((error: unknown) => {
			console.error(
				`Warning: The worktree snapshot was not saved when the session ended: ${error instanceof Error ? error.message : String(error)}`,
			);
			return undefined;
		});
		// A failure's notice reaches the session's listeners; a saved worktree's note (the shell must `cd` back into
		// it) goes to stderr here, as does the line saying a worktree that isn't mounted after the save kept the shutdown
		// hooks of extensions the person added from running.
		if (ended?.shutdownHooksSkipped !== undefined) console.error(`Warning: ${ended.shutdownHooksSkipped}`);
		else if (ended?.report.saved && ended.notice !== undefined) console.error(ended.notice);
		stopAnnouncing();
		// Keep the signal handlers until disposal is done: without one, a signal would kill the
		// process mid-dispose.
		await disposeRuntime();
		for (const cleanup of signalCleanupHandlers) {
			cleanup();
		}
		await flushRawStdout();
	}
}
