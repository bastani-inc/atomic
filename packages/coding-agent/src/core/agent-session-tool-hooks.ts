import type {
	AfterToolCallResult,
	AgentLoopTurnUpdate,
	AgentMessage,
	AgentToolResult,
	BeforeToolCallContext,
	BeforeToolCallResult,
	PrepareNextTurnContext,
} from "@bastani/atomic-agent-core";
import { getCurrentSystemMessage, type SystemMessage, type Tool, toToolDeclaration } from "@bastani/atomic-ai";
import type { ToolCall } from "@bastani/atomic-ai/compat";
import { normalizeToolResultImages } from "../utils/tool-result-images.js";
import { isDetachedToolCall } from "./agent-session-detached-tools.ts";
import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import { rethrowUnlessReportedPersistenceFailure } from "./agent-session-persistence-failures.ts";
import { joinTurnEndAdmissions, openTurnEndAdmissions } from "./agent-session-persistent-custom-messages.ts";
import { withoutResumeUpdate } from "./agent-session-state.ts";
import {
	assertToolPairingInvariant,
	DuplicateToolCallIdCheck,
	isTrustedContextTransform,
} from "./context-tool-pairing.js";
import { perMessageContextTransform } from "./messages.ts";
import {
	awaitBlueprintReady,
	type BlueprintBuildSubject,
	blueprintBuildPending,
	holdToolsUntilBuilt,
} from "./resume/blueprint/barrier.ts";
import { sessionBlobOutput } from "./session-tool-output.ts";
import { returnedSettlementsOf } from "./tasks/agent-adapter.js";
import { isToolDeclarationHidden, projectToolLoadout } from "./tool-loadout.js";
import { redirectOversizedToolResult } from "./tools/oversized-tool-result.js";
import { projectTransformedPrompt, toolChangeSupport, transformedPromptOwner } from "./transformed-system-prompt.ts";
import { workspaceSandboxDenial } from "./workspace/session.ts";

export function _installAgentToolHooks(this: AgentSession): void {
	this.agent.beforeToolCall = async (context, signal) => {
		const waited: WaitedBuild = {};
		let runs = false;
		try {
			const decision = await checkToolCall.call(this, context, signal, waited);
			runs = decision?.block !== true && signal?.aborted !== true;
			return decision;
		} finally {
			keepBlueprintReport(this, context.toolCall.id, waited.report, runs);
		}
	};

	this.agent.afterToolCall = async ({ toolCall, args, result, isError }) => {
		// A detached call's placeholder is no result: resumeDetachedTurn finalizes its real result when it arrives.
		if (isDetachedToolCall(this, toolCall.id)) return undefined;
		const parentToolCallId = this.extensionRunner.parentToolCallId(toolCall.id);
		const replacement = await finalizeToolResult(this, { toolCall, args, result, isError, parentToolCallId });
		if (parentToolCallId) return replacement;
		if (result.terminate === true) this._terminatingToolCallIds.add(toolCall.id);
		else this._terminatingToolCallIds.delete(toolCall.id);
		return replacement;
	};
}

function hasSupervisorAction(tool: Tool): boolean {
	const parameters = tool.parameters as { properties?: { action?: { enum?: string[] } } };
	const actions = parameters.properties?.action?.enum;
	return Array.isArray(actions) && actions.includes("supervisor");
}

function upgradeForkIntercom(session: AgentSession, messages: AgentMessage[]): AgentMessage[] {
	const active = session.agent.state.tools.find((tool) => tool.name === "intercom");
	if (!active || isToolDeclarationHidden(session, active.name) || !hasSupervisorAction(active)) return messages;
	const stale = (tool: Tool) => tool.name === active.name && !hasSupervisorAction(tool);
	return messages.map((message) => {
		if (message.role !== "system" || !message.toolsAdded?.some(stale)) return message;
		const toolsAdded = message.toolsAdded.map((tool) => (stale(tool) ? toToolDeclaration(active) : tool));
		return { ...message, toolsAdded };
	});
}

function recordsStrictToolsDisabled(message: AgentMessage): boolean {
	return message.role === "system" && message.strictToolsDisabled === true;
}

/**
 * `projected` with the strict-tool fallback record that a system message of `source` carries, such as the one a
 * compaction replays, kept on its first system message: a prompt projection rebuilds the system messages.
 */
function keepStrictToolRecord(source: readonly AgentMessage[], projected: AgentMessage[]): AgentMessage[] {
	if (!source.some(recordsStrictToolsDisabled) || projected.some(recordsStrictToolsDisabled)) return projected;
	const index = projected.findIndex((message) => message.role === "system");
	return projected.map((message, position) =>
		position === index && message.role === "system" ? { ...message, strictToolsDisabled: true } : message,
	);
}

/** The report of the blueprint build a tool call waited for, once the wait is over. */
interface WaitedBuild {
	report?: string;
}

/** Whether a tool call may run: the session's own checks, the blueprint build it waits for, and extensions. */
async function checkToolCall(
	this: AgentSession,
	{ assistantMessage, toolCall, args }: BeforeToolCallContext,
	signal: AbortSignal | undefined,
	waited: WaitedBuild,
): Promise<BeforeToolCallResult | undefined> {
	const runner = this._extensionRunner;
	// #4226: a tool call never runs before its assistant message is saved, or once a save of the run failed.
	// Only that message's own processing is awaited: listeners of later events such as tool_execution_start
	// may wait for this tool to start.
	await this._messagesAwaitingPersistence.get(assistantMessage)?.catch(() => {});
	if (this._persistenceFailure !== undefined) return { block: true, reason: this._persistenceFailure };
	if (this._turnStopReason !== undefined) return { block: true, reason: `Cancelled: ${this._turnStopReason}` };
	const sandboxDenial = workspaceSandboxDenial(this._workspace, toolCall.name);
	if (sandboxDenial !== undefined) return { block: true, reason: sandboxDenial.message };
	const blueprintWait = await waitForBlueprintBuild(this, signal, waited);
	if (blueprintWait !== undefined) return blueprintWait;
	if (!runner.hasHandlers("tool_call")) {
		return undefined;
	}

	await this._agentEventQueue.catch(rethrowUnlessReportedPersistenceFailure);
	if (this._persistenceFailure !== undefined) return { block: true, reason: this._persistenceFailure };

	try {
		const result = await runner.emitToolCall({
			type: "tool_call",
			toolName: toolCall.name,
			toolCallId: toolCall.id,
			parentToolCallId: runner.parentToolCallId(toolCall.id),
			input: args as Record<string, unknown>,
		});
		if (result?.block && result.terminate === true) {
			this._terminatingToolCallIds.add(toolCall.id);
		} else {
			this._terminatingToolCallIds.delete(toolCall.id);
		}
		return result;
	} catch (err) {
		if (err instanceof Error) {
			throw err;
		}
		throw new Error(`Extension failed, blocking execution: ${String(err)}`);
	}
}

/** What each session's agent is told about a blueprint build, by the id of the tool call that waited for it. */
const blueprintReports = new WeakMap<AgentSession, Map<string, string>>();

/**
 * Keeps the build `report` tool call `toolCallId` received for that call's result when the call `runs`. A call that
 * does not run never finalizes a result, so its report goes to the next call of the session that waits.
 */
function keepBlueprintReport(
	session: AgentSession,
	toolCallId: string,
	report: string | undefined,
	runs: boolean,
): void {
	if (report === undefined) return;
	if (runs) {
		const reports = blueprintReports.get(session) ?? new Map<string, string>();
		blueprintReports.set(session, reports.set(toolCallId, report));
		return;
	}
	const sessionId = session.sessionManager.getSessionId();
	if (!blueprintBuildPending(blueprintSubject(session))) holdToolsUntilBuilt(sessionId, Promise.resolve(report));
}

/**
 * The session as a waiter for blueprint builds: by its id, and by the directories it works in, so a session that a new
 * session, fork or switch opened in a worktree that is still being built waits for that build too (#4748).
 */
export function blueprintSubject(session: Pick<AgentSession, "sessionManager">): BlueprintBuildSubject {
	const manager = session.sessionManager;
	return {
		sessionId: manager.getSessionId(),
		roots: [manager.getCwd()],
	};
}

/**
 * With `resume.waitForBlueprint: "tools"`, holds every tool call until the blueprint build of the session's resume has
 * settled, so none runs against a half-built environment, and puts the build's report in `waited`. Returns the block
 * of a call whose turn was aborted during the wait; the build goes on.
 */
async function waitForBlueprintBuild(
	session: AgentSession,
	signal: AbortSignal | undefined,
	waited: WaitedBuild,
): Promise<{ block: true; reason: string } | undefined> {
	const subject = blueprintSubject(session);
	if (!blueprintBuildPending(subject)) return undefined;
	try {
		waited.report = await awaitBlueprintReady(subject, signal);
	} catch {
		return { block: true, reason: "Interrupted while waiting for the environment build of this resumed session." };
	}
	return undefined;
}

/**
 * The finalized `replacement` of the result of tool call `toolCallId`, with the report of the blueprint build the call
 * waited for in front of its content.
 */
function withBlueprintReport(
	session: AgentSession,
	toolCallId: string,
	result: AgentToolResult<unknown>,
	replacement: AfterToolCallResult | undefined,
): AfterToolCallResult | undefined {
	const reports = blueprintReports.get(session);
	const report = reports?.get(toolCallId);
	reports?.delete(toolCallId);
	if (report === undefined) return replacement;
	return { ...replacement, content: [{ type: "text", text: report }, ...(replacement?.content ?? result.content)] };
}

/** A finished tool call's result as its tool reported it, before the session finalizes it for history. */
export interface ToolResultToFinalize {
	readonly toolCall: Pick<ToolCall, "id" | "name">;
	readonly args: unknown;
	readonly result: AgentToolResult<unknown>;
	readonly isError: boolean;
	/** The tool call this one is nested in, when a tool called it; its output then stays uncapped. */
	readonly parentToolCallId: string | undefined;
	/** The result arrived after the agent was released, so its spill is kept as a blob of the session when it can be. */
	readonly releasedStage?: boolean;
}

const pendingReturnedCompletions = new WeakMap<AgentSession, Map<string, string[]>>();

/**
 * Takes and removes the completion IDs whose settled results were returned to the model by `toolCallId`,
 * so `agent-session-events` can persist them atomically alongside the `toolResult` entry.
 */
export function takeReturnedCompletionIds(session: AgentSession, toolCallId: string): readonly string[] | undefined {
	const map = pendingReturnedCompletions.get(session);
	if (map === undefined) return undefined;
	const ids = map.get(toolCallId);
	if (ids === undefined) return undefined;
	map.delete(toolCallId);
	if (map.size === 0) pendingReturnedCompletions.delete(session);
	return ids;
}

/**
 * What a tool result becomes before it enters history, whether its call ran inline or detached: extension
 * `tool_result` handlers, image normalization, then the oversized-output spill, with the report of a blueprint build
 * the call waited for in front. Returns the replacement for the result, or `undefined` when it enters history as
 * reported.
 */
export async function finalizeToolResult(
	session: AgentSession,
	toFinalize: ToolResultToFinalize,
): Promise<AfterToolCallResult | undefined> {
	const replacement = await finalizeReportedResult(session, toFinalize);
	return withBlueprintReport(session, toFinalize.toolCall.id, toFinalize.result, replacement);
}

async function finalizeReportedResult(
	session: AgentSession,
	{ toolCall, args, result, isError, parentToolCallId, releasedStage }: ToolResultToFinalize,
): Promise<AfterToolCallResult | undefined> {
	const runner = session._extensionRunner;
	const hookResult = runner.hasHandlers("tool_result")
		? await runner.emitToolResult(
				{
					type: "tool_result",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					parentToolCallId,
					input: args as Record<string, unknown>,
					content: result.content,
					details: result.details,
					structuredContent: result.structuredContent,
					usage: result.usage,
					isError,
				},
				true,
			)
		: undefined;

	const hookContent = hookResult?.content ?? result.content;
	// Run after extension hooks so extension-injected images enter history at provider-safe sizes.
	const resizeOptions = session.model?.inputLimits?.images?.resize;
	const normalizedContent = await normalizeToolResultImages(hookContent, {
		autoResizeImages: session.settingsManager.getImageAutoResize(),
		...(resizeOptions ? { resizeOptions } : {}),
	});
	const resultReplacement =
		hookResult || normalizedContent !== hookContent
			? {
					content: normalizedContent,
					details: hookResult?.details,
					isError: hookResult?.isError ?? isError,
					structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
					usage: hookResult?.usage ?? result.usage,
				}
			: undefined;
	const finalResult = {
		content: normalizedContent,
		// Preserve original details when an extension hook rewrites only content;
		// the redirect check only replaces model-visible content blocks.
		details: hookResult?.details ?? result.details,
		structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
		usage: hookResult?.usage ?? result.usage,
	};
	const finalIsError = hookResult?.isError ?? isError;
	// Nested output is script-visible, not model-visible. The orchestrating tool applies its final output cap.
	if (parentToolCallId) return resultReplacement;
	const redirectReplacement = await redirectOversizedToolResult({
		toolName: toolCall.name,
		toolCallId: toolCall.id,
		result: finalResult,
		isError: finalIsError,
		sessionId: session.sessionManager.getSessionId(),
		sessionDir: session.sessionManager.getSessionDir() || undefined,
		persist: releasedStage === true ? sessionBlobOutput(session.sessionManager, toolCall.id) : undefined,
		maxResultSizeChars: session.getToolDefinition(toolCall.name)?.maxResultSizeChars,
	});
	// The model receives the content this call's tool returned, unchanged: a settlement that content hands the model
	// needs no notice turn (#7177), unless its notice reached the session already.
	if (hookContent === result.content && redirectReplacement === undefined) {
		const manager = session.sessionManager;
		const admitted = (completionId: string) =>
			manager.getAdmissionKeys().has(completionId) || manager.hasTaskCompletionNotice(completionId);
		const returnedCompletionIds: string[] = [];
		for (const taskId of returnedSettlementsOf(result)) {
			const completionId = session._agentTaskHost?.noteSettlementReturned(taskId, admitted);
			if (completionId !== undefined) returnedCompletionIds.push(completionId);
		}
		if (returnedCompletionIds.length > 0) {
			let map = pendingReturnedCompletions.get(session);
			if (map === undefined) {
				map = new Map();
				pendingReturnedCompletions.set(session, map);
			}
			map.set(toolCall.id, returnedCompletionIds);
		}
	}
	return redirectReplacement
		? { ...redirectReplacement, structuredContent: finalResult.structuredContent, usage: finalResult.usage }
		: resultReplacement;
}

/**
 * Install a prepareNextTurnWithContext hook so that extension tool changes
 * (e.g. setActiveTools) and before_agent_start systemPrompt overrides are
 * applied to the next provider request within the same run.
 */
export function _installAgentNextTurnRefresh(this: AgentSession): void {
	const previousPrepareNextTurnWithContext =
		this.agent.prepareNextTurnWithContext ??
		(this.agent.prepareNextTurn
			? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
			: undefined);

	const previousFinishTurn = this.agent.finishTurn;
	this.agent.finishTurn = async (turn, signal) => {
		openTurnEndAdmissions(this);
		// shouldStopAfterTurn previously ran only for normal responses. finishTurn
		// also fires for error/aborted turns, but those stay hard exits whose
		// decisions agent-core ignores, so skip the side effects there too.
		if (turn.message.stopReason === "error" || turn.message.stopReason === "aborted") return undefined;
		const toolCallIds = turn.message.content.filter((part) => part.type === "toolCall").map((part) => part.id);
		const terminatingBatch =
			toolCallIds.length > 0 && toolCallIds.every((id) => this._terminatingToolCallIds.has(id));
		for (const id of toolCallIds) this._terminatingToolCallIds.delete(id);
		// A turn waiting on a detached call ends the run: nothing may continue past a call that has no result yet.
		const detachedTurn = toolCallIds.some((id) => isDetachedToolCall(this, id));

		const previousDecision = (await previousFinishTurn?.(turn, signal)) ?? undefined;
		this._stopAfterTurnBlockedContinuation = previousDecision?.action === "end" || detachedTurn;
		await settleFallbackAfterTurn(this, turn, terminatingBatch || detachedTurn);
		if (this._subagentMessageAdmission) await this._subagentMessageAdmission.waitForPendingDeliveries();
		return detachedTurn ? { action: "end" } : previousDecision;
	};

	const previousTransformContext = this.agent.transformContext;
	const duplicateToolCallCheck = new DuplicateToolCallIdCheck();
	const isReusableProjectionTransform = (
		transform: ((messages: AgentMessage[]) => AgentMessage[]) | undefined,
	): boolean => transform === undefined || perMessageContextTransform(transform) !== undefined;
	const canReuseToolPairingCheck = (): boolean =>
		(previousTransformContext === undefined || isTrustedContextTransform(previousTransformContext)) &&
		!this._extensionRunner?.hasHandlers("context") &&
		!this._extensionRunner?.hasHandlers("context_with_system") &&
		isReusableProjectionTransform(this._requestContextProjectionTransform) &&
		isReusableProjectionTransform(this._contextProjectionTransform);
	this.agent.transformContext = async (messages, signal) => {
		const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
		const guarded = this._finishPostToolCompactionPreflight(transformed);
		// Last checkpoint before provider conversion: a structurally invalid context
		// here becomes an unrecoverable provider 400, so surface it as an Atomic error.
		if (canReuseToolPairingCheck()) {
			duplicateToolCallCheck.assert(guarded);
		} else {
			duplicateToolCallCheck.clear();
			assertToolPairingInvariant(guarded);
		}
		const forced = this._runSystemPromptOptions?.forceSystemPrompt ?? this._baseSystemPromptOptions.forceSystemPrompt;
		if (forced === undefined) return projectToolLoadout(this, guarded);
		// The session's own transformed prompt leads with the text it first sent; a prompt a handler forced replaces it.
		const sections = this._systemPromptSections;
		const recorded =
			sections && forced === this._baseSystemPromptOptions.forceSystemPrompt
				? projectTransformedPrompt(
						guarded,
						transformedPromptOwner(this.sessionManager.getSessionId(), sections.key),
						toolChangeSupport(this.model?.compat),
						this.getActiveToolNames(),
						(name) => isToolDeclarationHidden(this, name),
					)
				: undefined;
		if (recorded) {
			const projected = sections?.fork ? upgradeForkIntercom(this, recorded) : recorded;
			return keepStrictToolRecord(guarded, projected);
		}
		const current = getCurrentSystemMessage(guarded);
		const head: SystemMessage = {
			role: "system",
			content: forced,
			...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
			timestamp: current?.timestamp ?? Date.now(),
		};
		return projectToolLoadout(
			this,
			keepStrictToolRecord(guarded, [head, ...guarded.filter((message) => message.role !== "system")]),
		);
	};

	const prepareTurn = async (turn: PrepareNextTurnContext, signal?: AbortSignal): Promise<AgentLoopTurnUpdate> => {
		const compactedMessages =
			turn.toolResults.length > 0
				? await this._preflightPostToolContext(turn.context.messages, signal)
				: turn.context.messages;
		const compactedContext =
			compactedMessages === turn.context.messages ? turn.context : { ...turn.context, messages: compactedMessages };
		const preparedTurn = compactedContext === turn.context ? turn : { ...turn, context: compactedContext };
		const previousSnapshot = await previousPrepareNextTurnWithContext?.(preparedTurn, signal);
		// A caller-supplied replacement is the complete context for the next request; the
		// canonical projection must not overwrite it at the request boundary.
		this._callerReplacedNextRequestContext = previousSnapshot?.context !== undefined;
		const previousContext = previousSnapshot?.context ?? compactedContext;
		const options = this._currentRunSystemPromptOptions();
		// While the resume's budget check is pending, a run that started without the session's prompt (an interrupt,
		// queued input) holds back what the resume's update adds; everything else goes out as it would.
		const updateMessage = withoutResumeUpdate(
			this,
			this._preparePromptAndToolLoadout(options, previousContext.messages),
		);
		this._runSystemPromptOptions = options;
		await joinTurnEndAdmissions(this, signal);

		return {
			...previousSnapshot,
			context: {
				...previousContext,
				messages: previousContext.messages,
				tools: this.agent.state.tools.slice(),
			},
			messages: updateMessage ? [...(previousSnapshot?.messages ?? []), updateMessage] : previousSnapshot?.messages,
			model: this.agent.state.model,
			thinkingLevel: this.agent.state.thinkingLevel,
		};
	};

	// pi-agent-core 0.85.0 runs the stop hook before queue polling and invokes
	// preparation only after that polling establishes that another turn will run.
	this.agent.prepareNextTurnWithContext = prepareTurn;
}

async function settleFallbackAfterTurn(
	session: AgentSession,
	turn: PrepareNextTurnContext,
	terminatingBatch: boolean,
): Promise<void> {
	// Settle before queued follow-up messages are polled, but keep the fallback
	// lifecycle open for deceptive completions that event processing must retry
	// on the same model (safety refusal, empty completion, or length truncation).
	const preserveFallbackForFailure =
		turn.message.role === "assistant" &&
		!session.agent.hasQueuedMessages() &&
		(turn.message.stopReason === "length" ||
			session._isEmptyCompletion?.(turn.message) === true ||
			session._isSafetyRefusal?.(turn.message) === true);
	if (!preserveFallbackForFailure && (turn.toolResults.length === 0 || terminatingBatch)) {
		// A message that could not be saved was already reported where its append failed (#4226);
		// any other listener failure still fails the turn.
		await session._agentEventQueue.catch(rethrowUnlessReportedPersistenceFailure);
		await session._settleFallbackModelScope();
	}
}

export const agentSessionToolHooksMethods = {
	_installAgentToolHooks,
	_installAgentNextTurnRefresh,
};
