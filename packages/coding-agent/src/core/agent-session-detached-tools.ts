import { AsyncLocalStorage } from "node:async_hooks";
import type {
	AfterToolCallResult,
	AgentEvent,
	AgentMessage,
	AgentTool,
	AgentToolResult,
} from "@bastani/atomic-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@bastani/atomic-ai/compat";
import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import { deliverHeldTaskCompletions } from "./agent-session-tasks.js";
import { finalizeToolResult } from "./agent-session-tool-hooks.ts";
import { uniquifyToolCallIds } from "./context-tool-pairing.js";
import { reportDebugAsync as reportDebug } from "./debug.ts";
import { readableDetachedOutput } from "./detached-tool-output.ts";
import { type ErrorFieldValue, serializeErrorCause } from "./error-contract.ts";
import type { ExtensionToolContext } from "./extensions/context-types.ts";
import { sessionGenerationClosing, trackSessionWork } from "./session-lifecycle-work.ts";
import type { SessionHistoryRevision } from "./session-manager-types.ts";
import { MAX_TOOL_DETACHMENT_AFTER_MS, ToolDetachmentError } from "./tool-detachment-errors.ts";
import {
	abandonedToolResult,
	armToolAbortGraceTimer,
	clearToolAbortGraceTimer,
	holdToolAbortGraceWhenObserved,
	toolAbortGraceMs,
} from "./tools/tool-abort-grace.ts";
import {
	resolveToolConcurrency,
	type ToolConcurrencyMode,
	type ToolExecutionScheduler,
} from "./tools/tool-concurrency.ts";

/** How long a call of a `detachable` tool runs inline before the session lets it go on without the session. */
export interface ToolDetachmentPolicy {
	/** Milliseconds a detachable call may run inline; a call still running after that detaches. */
	readonly afterMs: number;
}

/** The outcome of a detached tool call, in the shape the agent loop records as that call's result. */
export interface DetachedToolResult {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly result: AgentToolResult;
	readonly isError: boolean;
}

/** A tool call that outlived the run that issued it. */
export interface DetachedToolCall {
	readonly toolCallId: string;
	readonly toolName: string;
	/** Settles once the operation ends. Never rejects: a thrown error becomes an `isError` result. */
	readonly result: Promise<DetachedToolResult>;
	/** Cancel the operation; `reason` reaches the tool through its abort signal. */
	abort(reason?: Error | DOMException | string): void;
}

interface DetachmentState {
	policy: ToolDetachmentPolicy | undefined;
	/** Calls detached by the session's runs and not yet taken by the host. */
	readonly detached: Map<string, DetachedToolCall>;
	/** How each detachable tool's work starts, and the session's context for a call of it, by tool name. */
	readonly executes: Map<string, DetachableWork>;
	readonly concurrency: Map<string, AgentTool["concurrency"]>;
	/** For a tool that detaches only some of its calls, which ones, by tool name. */
	readonly detachesCall: Map<string, DetachesCall>;
	/** What the session's calls still running hold of it: their places in its tool scheduler. */
	readonly holds: Set<CallHold>;
}

/** How a detachable tool's work starts, and the session's tool context for a call of it. */
interface DetachableWork {
	readonly execute: DetachableExecute;
	readonly context: DetachableContext;
}

const states = new WeakMap<object, DetachmentState>();
/** Sessions currently inside a detached-turn handback before the resumed turn settles. */
const resumingDetachedTurns = new WeakSet<AgentSession>();

/** Whether `session` is handing back detached tool results before the continued turn settles. */
export function isResumingDetachedTurn(session: AgentSession): boolean {
	return resumingDetachedTurns.has(session);
}

const DETACHED_PLACEHOLDER_TEXT =
	"This tool call continues after the run ends; its result is recorded when it arrives.";

function detachmentState(session: AgentSession): DetachmentState {
	let state = states.get(session);
	if (state === undefined) {
		state = {
			policy: undefined,
			detached: new Map(),
			executes: new Map(),
			concurrency: new Map(),
			detachesCall: new Map(),
			holds: new Set(),
		};
		states.set(session, state);
	}
	return state;
}

/** Whether the host set a detachment policy on this session, so its detachable calls may outlive its runs. */
export function hasToolDetachment(session: AgentSession): boolean {
	return states.get(session)?.policy !== undefined;
}

export function isDetachedToolCall(session: AgentSession, toolCallId: string): boolean {
	return states.get(session)?.detached.has(toolCallId) === true;
}

/** Whether any tool call in the current run has detached to outlive the session. */
export function hasDetachedToolCalls(session: AgentSession): boolean {
	return (states.get(session)?.detached.size ?? 0) > 0;
}

/** Whether `toolCallId` is a call of the assistant message the loop is executing, not a call nested inside a tool. */
function isTopLevelToolCall(session: AgentSession, toolCallId: string): boolean {
	const messages = session.agent.state.messages;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		return message.content.some((part) => part.type === "toolCall" && part.id === toolCallId);
	}
	return false;
}

function errorToolResult(error: unknown): AgentToolResult {
	try {
		const failure = typedFailure(error);
		return {
			content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }],
			details: failure === undefined ? undefined : { error: failure },
		};
	} catch {
		return { content: [{ type: "text", text: "Tool call failed with an unprintable error" }], details: undefined };
	}
}

/**
 * The typed failure a detached call's error result carries in `details.error`, so a host branches on its `code`
 * instead of its text: the error's own JSON form when it has one, otherwise what its properties give. An error whose
 * `toJSON()` throws gets the latter too, marked `serialization: "fallback"`. Undefined for an error without a string
 * `code`.
 */
function typedFailure(error: unknown): DetachedCallFailure | undefined {
	if (!(error instanceof Error)) return undefined;
	const { code } = error as { readonly code?: unknown };
	if (typeof code !== "string") return undefined;
	const json = (error as { readonly toJSON?: () => DetachedCallFailure }).toJSON;
	if (typeof json !== "function") return failureOf(error, code);
	try {
		return json.call(error);
	} catch {
		return { ...failureOf(error, code), serialization: "fallback" };
	}
}

function failureOf(error: Error, code: string): DetachedCallFailure {
	const { hint, retryable, fields } = error as {
		readonly hint?: unknown;
		readonly retryable?: unknown;
		readonly fields?: unknown;
	};
	const cause = serializeErrorCause(error.cause);
	return {
		name: error.name,
		code,
		message: error.message,
		...(typeof hint === "string" ? { hint } : {}),
		...(typeof retryable === "boolean" ? { retryable } : {}),
		...(isErrorFields(fields) ? { fields } : {}),
		...(cause === undefined ? {} : { cause }),
	};
}

function isErrorFields(value: unknown): value is Readonly<Record<string, ErrorFieldValue>> {
	if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype) return false;
	return Object.values(value).every(
		(field) => field === null || ["string", "number", "boolean"].includes(typeof field),
	);
}

/** A cause in a {@link DetachedCallFailure}'s chain, without stack traces. */
export type DetachedCallFailureCause = {
	readonly name: string;
	readonly message: string;
	readonly code?: string;
	readonly cause?: DetachedCallFailureCause;
};

/** A detached call's typed failure, as its error result's `details.error` reports it. */
export type DetachedCallFailure = {
	readonly name: string;
	readonly code: string;
	readonly message: string;
	readonly hint?: string;
	readonly retryable?: boolean;
	readonly fields?: Readonly<Record<string, ErrorFieldValue>>;
	readonly cause?: DetachedCallFailureCause;
	/** The error's own `toJSON()` threw, so this carries only what the error's properties give. */
	readonly serialization?: "fallback";
};

/**
 * Runs a callback in the async context of this module's load, outside every session. A detachable call's work and
 * every reaction waiting on it start here: a promise reaction keeps the async context it was created in alive, so work
 * started inside a session would keep that session reachable for as long as the call runs.
 */
const outsideAnySession = AsyncLocalStorage.snapshot();

type ToolParams = Parameters<AgentTool["execute"]>[1];
type ToolUpdate = Parameters<AgentTool["execute"]>[3];

/**
 * Starts a detachable call's work directly on its tool definition, outside the session's tool wrappers: a wrapper
 * awaiting the work would hold the session's extension runner for as long as the call waits.
 */
export type DetachableExecute = (
	toolCallId: string,
	params: ToolParams,
	signal: AbortSignal,
	onUpdate: ToolUpdate,
	context: ExtensionToolContext,
) => ReturnType<AgentTool["execute"]>;

/** The session's tool context for a call, bound to the call's own abort signal. */
export type DetachableContext = (toolCallId: string, signal: AbortSignal) => ExtensionToolContext;

/** Whether one call of a tool may detach, decided from the call's arguments. */
export type DetachesCall = (params: ToolParams) => boolean;

const readinessCallbacks = new WeakMap<AbortSignal, () => void>();

/** Marks the durable handoff of a call ready for detachment. No-op without a waiting detachment policy. */
export function markToolCallReadyForDetachment(signal: AbortSignal): void {
	readinessCallbacks.get(signal)?.();
}

/** Whether this call must prepare a durable handoff before it can detach. */
export function toolCallNeedsDetachmentHandoff(signal: AbortSignal | undefined): boolean {
	return signal !== undefined && readinessCallbacks.has(signal);
}

/**
 * What a detachable call's work reaches of its session, only while the call runs inline. Detaching clears it, so
 * the work keeps neither the agent loop nor the session's context reachable for as long as it goes on.
 */
interface InlineSession {
	onUpdate: ToolUpdate;
	context: ExtensionToolContext | undefined;
}

/** Session-free facts a detached call's context still answers. */
interface DetachedCallFacts {
	readonly sessionId: string;
	readonly toolCallId: string;
	readonly cwd: string;
}

/** The session's tool context for a call started again, or undefined once the session has closed. */
type StartingContext = (toolCallId: string, signal: AbortSignal) => ExtensionToolContext | undefined;

/** When a detachable call's work starts, and what of the session's context it has. */
interface OperationStart {
	/** The session's context for a call that starts inline: the work keeps it until the call detaches. */
	readonly inlineContext?: DetachableContext;
	/** The session's context for a call started again: the work has it only while it starts, until its first await. */
	readonly startingContext?: StartingContext;
	/** `now` starts the work before returning; a promise starts it once it resolves; absent, on the next tick. */
	readonly when?: "now" | Promise<void>;
}

/*
 * The helpers below are module-level on purpose. A closure keeps every scope it is nested in, so a reaction created
 * inside a function that can see the session would keep the session reachable while the call waits.
 */

/**
 * What a running detachable call holds of its session: its place in the session's tool scheduler, so an exclusive
 * call never overlaps another, and the gate its run waits on while the call runs inline. The call's one reaction to
 * its work settling lets both go; closing the session lets the place go first, since nothing is scheduled there any
 * more, so a call that outlives its session keeps none of the scheduler's state (#4403).
 */
interface CallHold {
	permit: SchedulerPermit | undefined;
	gate: ((value: symbol) => void) | undefined;
	holds: Set<CallHold> | undefined;
}

function holdCall(holds: Set<CallHold>, permit: SchedulerPermit): CallHold {
	const hold: CallHold = { permit, gate: undefined, holds };
	holds.add(hold);
	return hold;
}

/** The call's work settled: give its place in the scheduler back and open the gate of a run waiting inline. */
function letGo(hold: CallHold): void {
	const { permit, gate } = hold;
	hold.permit = undefined;
	hold.gate = undefined;
	hold.holds?.delete(hold);
	hold.holds = undefined;
	permit?.release();
	gate?.(INLINE);
}

/**
 * Give back the scheduler places of the session's calls still running, once the session is closing and nothing new
 * is scheduled on it. While a call still waits for its place behind them, as a reopened session's redispatched calls
 * can, they all keep their places, so that call starts only once the work before it has settled. The calls go on;
 * each still delivers its result when its work settles.
 */
export function releaseDetachedCallHolds(session: AgentSession): void {
	const holds = states.get(session)?.holds;
	if (holds === undefined || [...holds].some((hold) => hold.permit?.granted() === false)) return;
	for (const hold of holds) {
		const permit = hold.permit;
		hold.permit = undefined;
		hold.holds = undefined;
		permit?.release();
	}
	holds.clear();
}

function startOperation(
	toolName: string,
	execute: DetachableExecute,
	params: ToolParams,
	inline: InlineSession,
	facts: DetachedCallFacts,
	hold: CallHold,
	start: OperationStart,
): {
	readonly detach: () => DetachedToolCall;
	readonly abort: DetachedToolCall["abort"];
	readonly settled: Promise<AgentToolResult>;
	readonly signal: AbortSignal;
} {
	return outsideAnySession(() => {
		const controller = new AbortController();
		if (start.inlineContext !== undefined) inline.context = start.inlineContext(facts.toolCallId, controller.signal);
		const onUpdate = inline.onUpdate === undefined ? undefined : forwardedUpdate(inline);
		const context = callContext(inline, facts);
		const begin = (): ReturnType<AgentTool["execute"]> =>
			beginWork(execute, facts.toolCallId, params, controller.signal, onUpdate, context, inline, start);
		const settled =
			start.when === "now"
				? new Promise<AgentToolResult>((resolve) => resolve(begin()))
				: (start.when ?? Promise.resolve()).then(begin);
		const handOver = observeWork(toolName, facts.toolCallId, settled, hold);
		const abort = abortWith(controller);
		return {
			settled,
			signal: controller.signal,
			abort,
			detach: () => ({
				toolCallId: facts.toolCallId,
				toolName,
				result: handOver(),
				abort,
			}),
		};
	});
}

function beginWork(
	execute: DetachableExecute,
	toolCallId: string,
	params: ToolParams,
	signal: AbortSignal,
	onUpdate: ToolUpdate,
	context: ExtensionToolContext,
	inline: InlineSession,
	start: OperationStart,
): ReturnType<AgentTool["execute"]> {
	if (start.startingContext === undefined) return execute(toolCallId, params, signal, onUpdate, context);
	inline.context = start.startingContext(toolCallId, signal);
	try {
		return execute(toolCallId, params, signal, onUpdate, context);
	} finally {
		inline.context = undefined;
	}
}

/** Progress a call reports reaches the agent loop while the call runs inline; once it detaches, it is dropped. */
function forwardedUpdate(inline: InlineSession): NonNullable<ToolUpdate> {
	return (partialResult) => inline.onUpdate?.(partialResult);
}

/**
 * The context a detachable call's work receives: the session's tool context while the call runs inline. Once the call
 * detaches it answers only `cwd`, and any other use throws {@link ToolDetachmentError} `context-detached`.
 */
function callContext(inline: InlineSession, facts: DetachedCallFacts): ExtensionToolContext {
	return new Proxy({} as ExtensionToolContext, {
		get(_target, key) {
			const live = inline.context;
			if (live !== undefined) return Reflect.get(live, key);
			if (key === "cwd") return facts.cwd;
			// Not a thenable, and nothing for inspection to find.
			if (key === "then" || typeof key === "symbol") return undefined;
			throw new ToolDetachmentError("context-detached", {
				sessionId: facts.sessionId,
				toolCallId: facts.toolCallId,
			});
		},
		has(_target, key) {
			const live = inline.context;
			return live === undefined ? key === "cwd" : Reflect.has(live, key);
		},
	});
}

type ToolSettlement = { result: AgentToolResult } | { error: unknown };

/** The single settlement reaction both releases the permit and delivers to a host that took the call. */
function observeWork(
	toolName: string,
	toolCallId: string,
	settled: Promise<AgentToolResult>,
	hold: CallHold,
): () => Promise<DetachedToolResult> {
	let handedOver = false;
	let finishedInline: ToolSettlement | undefined;
	const finish = (value: ToolSettlement) => {
		letGo(hold);
		if (handedOver) return detachedResult(toolName, toolCallId, value);
		finishedInline = value;
		return undefined;
	};
	const delivery = settled.then(
		(result) => finish({ result }),
		(error: unknown) => finish({ error }),
	);
	return () => {
		handedOver = true;
		const early = finishedInline;
		if (early !== undefined)
			return outsideAnySession(() => Promise.resolve(detachedResult(toolName, toolCallId, early)));
		// finish has not run, and now sees handedOver: delivery itself is the host's result, not a second .then().
		return delivery as Promise<DetachedToolResult>;
	};
}

function detachedResult(toolName: string, toolCallId: string, value: ToolSettlement): DetachedToolResult {
	if ("error" in value) return { toolCallId, toolName, result: errorToolResult(value.error), isError: true };
	try {
		const result = readableDetachedOutput(value.result);
		return { toolCallId, toolName, result, isError: result.isError === true };
	} catch {
		return { toolCallId, toolName, result: errorToolResult("Could not read this tool result"), isError: true };
	}
}

function abortWith(controller: AbortController): DetachedToolCall["abort"] {
	return (reason) => controller.abort(reason);
}

const INLINE = Symbol("inline");
const DETACH = Symbol("detach");
/** The interrupted turn stopped waiting for the call (#5486). */
const ABANDON = Symbol("abandon");

interface SchedulerPermit {
	readonly grantedLater: Promise<void> | undefined;
	/** Whether the scheduler has given the call its place yet. */
	granted(): boolean;
	release(): void;
}

function takeSchedulerPermit(scheduler: ToolExecutionScheduler, mode: ToolConcurrencyMode): SchedulerPermit {
	return outsideAnySession(() => {
		const granted = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		let grantedNow = false;
		void scheduler.schedule(mode, () => {
			grantedNow = true;
			granted.resolve();
			return held.promise;
		});
		return {
			grantedLater: grantedNow ? undefined : granted.promise,
			granted: () => grantedNow,
			release: () => held.resolve(),
		};
	});
}

/**
 * Settles once the call has its place in the scheduler or its turn is interrupted, whichever comes first (#5486). The
 * wait is set up outside every session, and the reaction an interrupt leaves on `granted` keeps nothing of the turn.
 */
function placeOrInterrupt(granted: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
	if (signal === undefined) return granted;
	if (signal.aborted) return Promise.resolve();
	return outsideAnySession(() => grantedOrInterrupted(granted, signal));
}

function grantedOrInterrupted(granted: Promise<void>, signal: AbortSignal): Promise<void> {
	const settled = Promise.withResolvers<void>();
	let watched: AbortSignal | undefined = signal;
	const settle = (): void => {
		watched?.removeEventListener("abort", settle);
		watched = undefined;
		settled.resolve();
	};
	signal.addEventListener("abort", settle, { once: true });
	void granted.then(settle);
	return settled.promise;
}

/** Forget the session's detachable tools before its tools are registered again, so a removed tool is not one. */
export function forgetDetachableTools(session: AgentSession): void {
	const state = states.get(session);
	state?.executes.clear();
	state?.concurrency.clear();
	state?.detachesCall.clear();
}

/**
 * Run a call of a detachable tool inline until the session's detachment policy elapses, then let it go on without
 * the run. The loop then records a placeholder that never reaches the transcript, listeners, or the provider, and
 * the run ends after its turn so the host can release the session and hand the result back later.
 *
 * The call keeps its declared concurrency: it starts once the calls before it in the session's scheduler allow, and
 * it holds its place there until its work settles, also after it detaches, so an exclusive call never overlaps another
 * call of the session. Closing the session gives the place back. A call whose turn is interrupted before it gets its
 * place throws `abortError` (by default "Operation aborted") at once and never runs.
 */
export function detachableTool(
	session: AgentSession,
	tool: AgentTool,
	execute: DetachableExecute,
	createContext: DetachableContext,
	detachesCall?: DetachesCall,
	requiresReady = false,
	abortError?: () => Error,
): AgentTool {
	const state = detachmentState(session);
	state.executes.set(tool.name, { execute, context: createContext });
	state.concurrency.set(tool.name, tool.concurrency);
	if (detachesCall !== undefined) state.detachesCall.set(tool.name, detachesCall);
	return {
		...tool,
		execute: async (toolCallId, params, signal, onUpdate) => {
			const policy = state.policy;
			if (policy === undefined || !isTopLevelToolCall(session, toolCallId) || detachesCall?.(params) === false)
				return tool.execute(toolCallId, params, signal, onUpdate);
			const permit = takeSchedulerPermit(
				session._toolExecutionScheduler,
				resolveToolConcurrency(tool.concurrency, params as Record<string, unknown>),
			);
			if (permit.grantedLater !== undefined) await placeOrInterrupt(permit.grantedLater, signal);
			if (signal?.aborted) {
				// Interrupted before it got its place: the call gives the place back and never runs, so it holds back neither
				// its turn nor any later call (#5486).
				permit.release();
				throw abortError?.() ?? new Error("Operation aborted");
			}
			const hold = holdCall(state.holds, permit);
			const inline: InlineSession = { onUpdate, context: undefined };
			let operation: ReturnType<typeof startOperation>;
			try {
				operation = startOperation(
					tool.name,
					execute,
					params,
					inline,
					detachedCallFacts(session, toolCallId),
					hold,
					{ inlineContext: createContext },
				);
			} catch (error) {
				letGo(hold);
				throw error;
			}
			const { abort, detach, settled, signal: operationSignal } = operation;
			// The run waits on this gate alone: it settles at the threshold even while the call goes on, so no reaction
			// created in the run's context stays on the call once it detaches.
			let gate = Promise.withResolvers<symbol>();
			const open = (value: symbol): void => gate.resolve(value);
			hold.gate = open;
			// An interrupted turn waits for the call only a grace period, as for any tool call (#5486). From the interrupt
			// on the call no longer detaches: it answers within the grace, or ends aborted and gives its place back.
			let interrupted = false;
			let graceMs: number | undefined;
			let graceTimer: LongTimeout | undefined;
			const forwardAbort = (): void => {
				interrupted = true;
				abort(signal?.reason);
				graceMs = toolAbortGraceMs();
				graceTimer = armToolAbortGraceTimer(session, graceMs, () => open(ABANDON));
			};
			if (signal?.aborted) forwardAbort();
			else signal?.addEventListener("abort", forwardAbort, { once: true });
			let ready = !requiresReady;
			let elapsed = false;
			if (requiresReady)
				readinessCallbacks.set(operationSignal, () => {
					ready = true;
					if (elapsed && !interrupted) open(DETACH);
				});
			const timer = setLongTimeout(() => {
				elapsed = true;
				if (ready && !interrupted) open(DETACH);
			}, policy.afterMs);
			try {
				let opened = await gate.promise;
				if (opened === DETACH && interrupted) {
					// The gate opened to detach the call, but the turn was interrupted before this continuation ran, as when the
					// call marks itself ready and the turn is aborted in the same tick. The call is handed over only here, in the
					// same step that stops the interrupt from reaching it, so the interrupt wins: the call, which has received the
					// abort, waits out its grace like any interrupted call (#5486). If its work already settled (letGo ran), it
					// answers with its own result.
					gate = Promise.withResolvers<symbol>();
					opened = hold.gate === undefined ? INLINE : await gate.promise;
				}
				if (opened === INLINE) return await settled;
				if (opened === ABANDON) {
					const permit = hold.permit;
					hold.permit = undefined;
					permit?.release();
					return abandonedToolResult(tool.name, graceMs ?? toolAbortGraceMs());
				}
			} finally {
				hold.gate = undefined;
				timer.clear();
				clearToolAbortGraceTimer(session, graceTimer);
				readinessCallbacks.delete(operationSignal);
				signal?.removeEventListener("abort", forwardAbort);
			}
			inline.onUpdate = undefined;
			inline.context = undefined;
			state.detached.set(toolCallId, detach());
			return {
				content: [{ type: "text", text: DETACHED_PLACEHOLDER_TEXT }],
				details: undefined,
				terminate: true,
			};
		},
	};
}

function detachedCallFacts(session: AgentSession, toolCallId: string): DetachedCallFacts {
	return { sessionId: session.sessionManager.getSessionId(), toolCallId, cwd: session._cwd };
}

function isDetachedPlaceholder(detached: ReadonlyMap<string, DetachedToolCall>, message: AgentMessage): boolean {
	return message.role === "toolResult" && detached.has((message as ToolResultMessage).toolCallId);
}

/**
 * The placeholder a detached call leaves in the loop is no tool result: drop its events, take it out of the live
 * transcript, and leave it out of the turn and run summaries. Returns the event to process, or `undefined`.
 */
export function withoutDetachedPlaceholders(session: AgentSession, event: AgentEvent): AgentEvent | undefined {
	const detached = states.get(session)?.detached;
	if (detached === undefined || detached.size === 0) return event;
	switch (event.type) {
		case "tool_execution_end":
			return detached.has(event.toolCallId) ? undefined : event;
		case "message_start":
			return isDetachedPlaceholder(detached, event.message) ? undefined : event;
		case "message_end": {
			if (!isDetachedPlaceholder(detached, event.message)) return event;
			// Agent-core appended the placeholder to its live transcript before notifying listeners.
			const messages = session.agent.state.messages;
			const index = messages.lastIndexOf(event.message);
			if (index >= 0) messages.splice(index, 1);
			return undefined;
		}
		case "turn_end": {
			const toolResults = event.toolResults.filter((result) => !detached.has(result.toolCallId));
			return toolResults.length === event.toolResults.length ? event : { ...event, toolResults };
		}
		case "agent_end": {
			const messages = event.messages.filter((message) => !isDetachedPlaceholder(detached, message));
			return messages.length === event.messages.length ? event : { ...event, messages };
		}
		default:
			return event;
	}
}

export function setToolDetachment(this: AgentSession, policy: ToolDetachmentPolicy | undefined): void {
	if (
		policy !== undefined &&
		!(Number.isFinite(policy.afterMs) && policy.afterMs >= 0 && policy.afterMs <= MAX_TOOL_DETACHMENT_AFTER_MS)
	)
		throw new ToolDetachmentError("invalid-policy", {
			sessionId: this.sessionManager.getSessionId(),
			field: "afterMs",
			value: String(policy.afterMs),
		});
	detachmentState(this).policy = policy === undefined ? undefined : { afterMs: policy.afterMs };
}

export function takeDetachedToolCalls(this: AgentSession): DetachedToolCall[] {
	const detached = states.get(this)?.detached;
	if (detached === undefined) return [];
	const calls = [...detached.values()];
	detached.clear();
	return calls.filter((call) => !settleStaleCall(this, call));
}

/**
 * Settle a parked call whose turn the transcript has moved past: nothing waits on its result any more, so cancel its
 * work and report it, so the host never waits for it. Says whether the call was dropped.
 */
function settleStaleCall(session: AgentSession, call: DetachedToolCall): boolean {
	if (!transcriptMovedPast(session, call.toolCallId)) return false;
	reportStaleDetachedCall(session, call);
	call.abort(new DOMException("The transcript moved past this detached tool call", "AbortError"));
	return true;
}

/** The reasons a detached call is dropped: its turn is no longer the one the transcript ends on. */
type StaleDetachedCallReason = "transcript-moved";

/** The debug record of a detached call the session dropped as stale: no exception, nothing for the host to handle. */
function reportStaleDetachedCall(
	session: AgentSession,
	call: Pick<DetachedToolCall, "toolCallId" | "toolName">,
	reason: StaleDetachedCallReason = "transcript-moved",
): void {
	reportDebug("engine", "stale-detached-call", {
		sessionId: session.sessionManager.getSessionId(),
		toolCallId: call.toolCallId,
		toolName: call.toolName,
		reason,
	});
}

/** Whether an assistant message of the session's history issued `toolCallId`, even one a compaction folded into text. */
function wasIssued(session: AgentSession, toolCallId: string): boolean {
	const messages = session.sessionManager
		.getBranch()
		.flatMap((entry) => (entry.type === "message" ? [entry.message as AgentMessage] : []));
	return uniquifyToolCallIds(messages).some(
		(message) =>
			message.role === "assistant" &&
			message.content.some((block) => block.type === "toolCall" && block.id === toolCallId),
	);
}

/**
 * The session's projected messages with the ids every request sees: a call saved without an id is known by the id
 * `uniquifyToolCallIds` derives for it, so it is started again, held and answered under that id (#5056).
 */
function projectedMessages(projection: { readonly messages: AgentMessage[] }): AgentMessage[] {
	return uniquifyToolCallIds(projection.messages);
}

/**
 * Whether `toolCallId` was issued by a turn the transcript no longer ends on, or already has its result: a call whose
 * result nothing waits for. A call no message of the history issued is not one, so it reaches its host's checks.
 */
function transcriptMovedPast(session: AgentSession, toolCallId: string): boolean {
	return wasIssued(session, toolCallId) && !trailingToolTurn(session).awaiting.has(toolCallId);
}

/** A call of a detachable tool in the transcript, with how its tool's work starts in this session. */
interface DetachableCall {
	readonly toolCall: ToolCall;
	readonly work: DetachableWork;
}

interface TrailingToolTurn {
	readonly assistant: AssistantMessage | undefined;
	readonly awaiting: ReadonlySet<string>;
	readonly entryId?: string;
}

/** Each session's last {@link TrailingToolTurn}, with the session manager and the point of its history it was read at. */
const trailingTurns = new WeakMap<
	object,
	{ readonly manager: object; revision: SessionHistoryRevision; readonly turn: TrailingToolTurn }
>();

/**
 * The last assistant message of the transcript when it issued tool calls and nothing but results follows it, and the
 * ids of its calls that have no result yet. Any later user or assistant message means a later turn already moved past
 * the calls: only a transcript that ends on the turn is waiting. Custom entries add no message, so while only they
 * were appended, as when finished tasks save their notices' intents, the last answer still holds (#7111).
 */
function trailingToolTurn(session: AgentSession): TrailingToolTurn {
	const manager = session.sessionManager;
	const cached = trailingTurns.get(session);
	if (cached?.manager === manager && manager.onlyCustomEntriesAppendedSince(cached.revision)) {
		cached.revision = manager.getHistoryRevision();
		return cached.turn;
	}
	const turn = readTrailingToolTurn(session);
	trailingTurns.set(session, { manager, revision: manager.getHistoryRevision(), turn });
	return turn;
}

function readTrailingToolTurn(session: AgentSession): TrailingToolTurn {
	const none = { assistant: undefined, awaiting: new Set<string>() };
	const projection = session.sessionManager.buildSessionProjection();
	const messages = projectedMessages(projection);
	let index = messages.length - 1;
	while (index >= 0 && messages[index]?.role !== "assistant") index--;
	const assistant = messages[index] as AssistantMessage | undefined;
	if (assistant?.stopReason !== "toolUse") return none;
	const later = messages.slice(index + 1);
	if (later.some((message) => message.role === "user" || message.role === "assistant")) return none;
	const answered = new Set(
		later.flatMap((message) => (message.role === "toolResult" ? [(message as ToolResultMessage).toolCallId] : [])),
	);
	const awaiting = new Set(
		assistant.content.flatMap((block) => (block.type === "toolCall" && !answered.has(block.id) ? [block.id] : [])),
	);
	const saved = projection.messages[index];
	const entryId = projection.entries.find((entry) => entry.messages.includes(saved!))?.sourceEntry.id;
	return { assistant, awaiting, ...(entryId === undefined ? {} : { entryId }) };
}

/**
 * The id of the history entry of the turn that still waits for a call's result, or undefined when none does. A
 * compaction keeps this turn out of what it folds into text, whatever entries came after it (#4580).
 */
export function awaitedToolTurnEntryId(session: AgentSession): string | undefined {
	const { awaiting, entryId } = trailingToolTurn(session);
	return awaiting.size > 0 ? entryId : undefined;
}

/**
 * The last assistant message of the transcript, the calls of detachable tools it is still waiting on, and whether that
 * message issued a detachable call at all: a transcript that ends on such a turn has not had the model's answer yet.
 * A tool is detachable in this session when the session registered how its work starts.
 */
function pendingDetachableCalls(session: AgentSession): {
	readonly assistant: AssistantMessage | undefined;
	readonly calls: readonly DetachableCall[];
	readonly endsOnDetachableTurn: boolean;
} {
	const { assistant, awaiting } = trailingToolTurn(session);
	if (assistant === undefined) return { assistant, calls: [], endsOnDetachableTurn: false };
	const state = states.get(session);
	const detachable = assistant.content.flatMap((block): DetachableCall[] => {
		if (block.type !== "toolCall") return [];
		const work = state?.executes.get(block.name);
		if (work === undefined) return [];
		if (state?.detachesCall.get(block.name)?.(block.arguments as ToolParams) === false) return [];
		return [{ toolCall: block as ToolCall, work }];
	});
	return {
		assistant,
		calls: detachable.filter(({ toolCall }) => awaiting.has(toolCall.id)),
		endsOnDetachableTurn: detachable.length > 0,
	};
}

/**
 * Whether the transcript ends on a turn that issued a detachable call and has no answer from the model yet, with or
 * without its results: a session reopened after its process died continues that turn instead of being prompted again.
 */
export function hasPendingDetachedTurn(this: AgentSession): boolean {
	return pendingDetachableCalls(this).endsOnDetachableTurn;
}

/**
 * Whether the transcript ends on a turn still waiting for the result of a call of a detachable tool. Nothing may come
 * between such a call and its result, so input that would land there waits until the turn resumes.
 */
export function waitsOnDetachedResults(session: AgentSession): boolean {
	if (!states.get(session)?.executes.size) return false;
	return pendingDetachableCalls(session).calls.length > 0;
}

/**
 * Whether detached-tool state blocks `session` from accepting a live transient notice (such as a shell heartbeat):
 * true once a call has detached, while idle on a reopened transcript awaiting detached results, or while detachment
 * is enabled and an inline pending detachable call cannot be yielded by the caller.
 */
export function blocksTransientNoticeForDetachment(
	session: AgentSession,
	isYieldable: (toolName: string) => boolean,
): boolean {
	if (hasDetachedToolCalls(session)) return true;
	if (!states.get(session)?.executes.size) return false;
	const pending = pendingDetachableCalls(session).calls;
	if (pending.length === 0) return false;
	if (!session.isStreaming && session._activePromptCount === 0) return true;
	if (!hasToolDetachment(session)) return false;
	return pending.some(({ toolCall }) => !isYieldable(toolCall.name));
}

/**
 * Whether this session must not start a turn of its own: its host set a detachment policy, so it hands back the results
 * of the calls that detached, and its transcript waits on one. A turn that started now would move
 * the transcript past the call; whatever would start it waits, and the turn the hand-back continues takes it up.
 */
export function holdsTurnsForDetachedResults(session: AgentSession): boolean {
	return hasToolDetachment(session) && waitsOnDetachedResults(session);
}

/** Whether the transcript ends on a turn still waiting for the result of a call of a detachable tool. */
export function isWaitingOnDetachedResults(this: AgentSession): boolean {
	return waitsOnDetachedResults(this);
}

/**
 * Start again every call of a detachable tool that the transcript ends on without a result: the process that ran
 * them is gone. Each runs with its original id and arguments, so a call may run more than once. Hosts see each call
 * start again, and its result is recorded as that call's once it is handed back. The work has the session's tool
 * context only while it starts, up to its first `await`; from then on its context answers only `cwd`, and it reports
 * no progress. A call the session's scheduler queues behind another gets that context when it starts, if the session
 * is still open then.
 */
export function redispatchDetachedToolCalls(this: AgentSession): DetachedToolCall[] {
	const pending = pendingDetachableCalls(this).calls;
	if (pending.length === 0) return [];
	const state = detachmentState(this);
	for (const { toolCall } of pending) this._reissuedToolCallIds.add(toolCall.id);
	this._refreshFinalizedContext();
	return pending.map(({ toolCall, work }) => {
		announceRestartedCall(this, toolCall);
		const inline: InlineSession = { onUpdate: undefined, context: undefined };
		const facts = detachedCallFacts(this, toolCall.id);
		const params = toolCall.arguments as ToolParams;
		const permit = takeSchedulerPermit(
			this._toolExecutionScheduler,
			resolveToolConcurrency(state.concurrency.get(toolCall.name), params as Record<string, unknown>),
		);
		return startOperation(toolCall.name, work.execute, params, inline, facts, holdCall(state.holds, permit), {
			startingContext: whileOpen(this, work.context),
			when: permit.grantedLater ?? "now",
		}).detach();
	});
}

/** The session's tool context, only while the session is open; a closed session's call has none. */
function whileOpen(session: AgentSession, createContext: DetachableContext): StartingContext {
	return (toolCallId, signal) =>
		session._disposed || sessionGenerationClosing.has(session) ? undefined : createContext(toolCallId, signal);
}

/**
 * Hosts see a call started again start, as they see the agent loop start one. Session listeners hear it at once, so a
 * host that releases the session right after starting its calls again has seen them start; extensions hear it through
 * the session's event queue, in order with its other events.
 */
function announceRestartedCall(session: AgentSession, toolCall: ToolCall): void {
	const event: AgentEvent = {
		type: "tool_execution_start",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		args: toolCall.arguments,
	};
	session._emit(event);
	session._agentEventQueue = Promise.allSettled([session._agentEventQueue]).then(() =>
		session._emitExtensionEvent(event),
	);
}

function resultMessage(result: DetachedToolResult): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: result.toolCallId,
		toolName: result.toolName,
		content: result.result.content,
		details: result.result.details,
		...(result.result.usage === undefined ? {} : { usage: result.result.usage }),
		isError: result.isError,
		timestamp: Date.now(),
	};
}

/** A result with what the session's finalization replaced, merged the way the agent loop merges an inline call's. */
function withReplacement(
	detached: DetachedToolResult,
	replacement: AfterToolCallResult | undefined,
): DetachedToolResult {
	if (replacement === undefined) return detached;
	const { structuredContent: reported, ...rest } = detached.result;
	// Structured content not replaced along with the content may no longer match it.
	const structuredContent = replacement.structuredContent ?? (replacement.content ? undefined : reported);
	return {
		...detached,
		result: {
			...rest,
			content: replacement.content ?? rest.content,
			details: (replacement.details ?? rest.details) as AgentToolResult["details"],
			usage: replacement.usage ?? rest.usage,
			...(structuredContent === undefined ? {} : { structuredContent }),
		},
		isError: replacement.isError ?? detached.isError,
	};
}

/** A detached call's result as it enters history: finalized exactly as the result of an inline call is. */
async function finalizedResult(
	session: AgentSession,
	toolCall: ToolCall,
	reported: DetachedToolResult,
): Promise<DetachedToolResult> {
	try {
		// SDK hosts can hand back their own values, including one without content from a process boundary.
		const output = readableDetachedOutput(reported.result);
		const detached = {
			toolCallId: reported.toolCallId,
			toolName: reported.toolName,
			isError: reported.isError,
			result: output.content == null ? { ...output, content: [] } : output,
		};
		const replacement = await finalizeToolResult(session, {
			toolCall,
			args: toolCall.arguments,
			result: detached.result,
			isError: detached.isError,
			parentToolCallId: undefined,
			releasedStage: true,
		});
		return withReplacement(detached, replacement);
	} catch (error) {
		// As the agent loop does when an inline call's finalization throws: the call fails with that error.
		return { toolCallId: toolCall.id, toolName: toolCall.name, result: errorToolResult(error), isError: true };
	}
}

/** Prepare the wire message before emitting or appending it. A bad payload fails the call, not the store or turn. */
function prepareRecordedAnswer(result: DetachedToolResult): { result: DetachedToolResult; message: ToolResultMessage } {
	try {
		// The host keeps its original result (including non-wire extension markers); the store gets only its JSON.
		const message: ToolResultMessage = JSON.parse(JSON.stringify(resultMessage(result)));
		return { result, message };
	} catch {
		const failed = {
			toolCallId: result.toolCallId,
			toolName: result.toolName,
			isError: true,
			result: {
				content: [{ type: "text" as const, text: "Could not record this tool result" }],
				details: undefined,
			},
		};
		return { result: failed, message: resultMessage(failed) };
	}
}

/**
 * Wait for the save of a result the session just recorded. A save that failed fails the continuation, which rejects
 * with it; the session's event queue goes on past it, as it does past a failed save inside the agent loop, so the
 * session's later barriers and its disposal do not report the same failure again.
 */
async function resultSaved(session: AgentSession): Promise<void> {
	const queue = session._agentEventQueue;
	try {
		await queue;
	} catch (error) {
		if (session._agentEventQueue === queue) session._agentEventQueue = queue.catch(() => {});
		throw error;
	}
}

/** A new result and the call of the pending turn it answers. */
interface Answer {
	readonly toolCall: ToolCall;
	readonly result: DetachedToolResult;
}

/** Record each answer as its call's result, in the order given, and refresh the session's context from them. */
async function recordAnswers(session: AgentSession, answers: readonly Answer[]): Promise<void> {
	for (const answer of answers) session._reissuedToolCallIds.add(answer.result.toolCallId);
	try {
		for (const answer of answers) {
			const { result, message } = prepareRecordedAnswer(
				await finalizedResult(session, answer.toolCall, answer.result),
			);
			// Through the session's event pipeline, as the agent loop records a result: hosts see the call end,
			// and the result is persisted as that call's result.
			session._handleAgentEvent({
				type: "tool_execution_end",
				toolCallId: result.toolCallId,
				toolName: result.toolName,
				result: result.result,
				isError: result.isError,
			});
			session._handleAgentEvent({ type: "message_start", message });
			session._handleAgentEvent({ type: "message_end", message });
			await resultSaved(session);
		}
	} finally {
		for (const answer of answers) session._reissuedToolCallIds.delete(answer.result.toolCallId);
		session._refreshFinalizedContext();
	}
}

/**
 * Record answers of a turn that still waits on other calls, without continuing it. The session counts as running
 * meanwhile, as it does while a continuation records its results, so a second resume is refused as busy instead of
 * recording beside this one, where neither would see the turn complete and continue it.
 */
function recordWithoutContinuing(session: AgentSession, answers: readonly Answer[]): Promise<void> {
	return trackSessionWork(session, async () => {
		session._activePromptCount += 1;
		try {
			await recordAnswers(session, answers);
		} finally {
			session._activePromptCount -= 1;
		}
	});
}

/**
 * Record the results of detached calls the transcript is waiting on, each as its own call's result right after its
 * call, then continue the turn that issued them once every detachable call of that turn has its result. Results may
 * arrive together or across several calls: until the last one arrives, the session records what it is given and
 * resolves without continuing. A result for a call that already has one, repeated in `results`, or issued by a turn
 * the transcript has moved past is ignored (the last one is reported in the debug log); a result for a call no
 * message of the transcript issued throws `unknown-tool-call`. With no new result, a transcript that ends on a
 * detachable turn whose every call has its result continues that turn (its process stopped before the model
 * answered), and a turn still waiting on a call is left as it is. Each result is finalized as an inline call's is:
 * extension `tool_result` handlers, image normalization and the oversized-output spill.
 * `onRecorded` is told the ids of the results it recorded as soon as they are saved, before the turn continues, so a
 * caller that holds them elsewhere can let them go even if the continued turn never ends.
 */
export function resumeDetachedTurn(
	this: AgentSession,
	results: readonly DetachedToolResult[],
	onRecorded?: (toolCallIds: readonly string[]) => void,
): Promise<void> {
	return holdToolAbortGraceWhenObserved(this, runResumeDetachedTurn.call(this, results, onRecorded));
}

async function runResumeDetachedTurn(
	this: AgentSession,
	results: readonly DetachedToolResult[],
	onRecorded?: (toolCallIds: readonly string[]) => void,
): Promise<void> {
	const sessionId = this.sessionManager.getSessionId();
	// A closed session records nothing: the results stay with the caller for the session reopened from the store.
	if (this._disposed || sessionGenerationClosing.has(this))
		throw new ToolDetachmentError("session-closed", { sessionId });
	if (this.isStreaming || this._activePromptCount > 0) throw new ToolDetachmentError("session-busy", { sessionId });
	const { assistant, calls, endsOnDetachableTurn } = pendingDetachableCalls(this);
	const issued = new Map(
		assistant?.content.flatMap((block) => (block.type === "toolCall" ? [[block.id, block] as const] : [])) ?? [],
	);
	const recorded = new Set(
		projectedMessages(this.sessionManager.buildSessionProjection()).flatMap((message) =>
			message.role === "toolResult" ? [message.toolCallId] : [],
		),
	);
	const given = results.filter((result) => {
		if (recorded.has(result.toolCallId)) return false;
		recorded.add(result.toolCallId);
		return true;
	});
	// A result for a turn the transcript moved past answers nothing: it is dropped, not refused, so a host that
	// handed it back late goes on; only a call no message issued is refused.
	const stale = given.filter((result) => !issued.has(result.toolCallId) && wasIssued(this, result.toolCallId));
	const unknown = given.find((result) => !issued.has(result.toolCallId) && !stale.includes(result));
	if (unknown !== undefined)
		throw new ToolDetachmentError("unknown-tool-call", { sessionId, toolCallId: unknown.toolCallId });
	const detached = states.get(this)?.detached;
	for (const result of stale) {
		detached?.delete(result.toolCallId);
		reportStaleDetachedCall(this, result);
	}
	const pending = given.filter((result) => !stale.includes(result));
	const answers = pending.map((result) => ({ toolCall: issued.get(result.toolCallId)!, result }));
	if (pending.length === 0 && !(endsOnDetachableTurn && [...issued.keys()].every((id) => recorded.has(id)))) return;
	for (const result of pending) detached?.delete(result.toolCallId);
	// The turn continues only once every detachable call it issued has a result; until then the results wait for it.
	const recordedIds = pending.map((result) => result.toolCallId);
	if (calls.some(({ toolCall }) => !recorded.has(toolCall.id))) {
		await recordWithoutContinuing(this, answers);
		onRecorded?.(recordedIds);
		return;
	}
	resumingDetachedTurns.add(this);
	let continued = false;
	try {
		await this._runAgentContinuation(async () => {
			await recordAnswers(this, answers);
			onRecorded?.(recordedIds);
		});
		continued = true;
	} finally {
		resumingDetachedTurns.delete(this);
		if (!continued) void deliverHeldTaskCompletions(this);
	}
	await deliverHeldTaskCompletions(this);
}

export const agentSessionDetachedToolMethods = {
	setToolDetachment,
	hasPendingDetachedTurn,
	takeDetachedToolCalls,
	isWaitingOnDetachedResults,
	redispatchDetachedToolCalls,
	resumeDetachedTurn,
};
