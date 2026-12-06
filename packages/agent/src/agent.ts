import { appendFileSync } from "node:fs";
import {
	type AssistantMessage,
	type ClientIdentity,
	createInitialSystemMessage,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	type ImageContent,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type ThinkingBudgets,
	type Transport,
	toToolDeclaration,
} from "@bastani/atomic-ai";
import { runAgentLoop, runAgentLoopContinue } from "./agent-loop.ts";
import { type RedactErrorText, redactEventErrorText, redactReplyErrorText } from "./error-text-redaction.ts";
import { assistantRequestIds } from "./request-identity.js";
import { getDefaultStreamFn } from "./stream-fn.ts";
import type {
	AfterToolCallContext,
	AfterToolCallResult,
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentLoopTurnUpdate,
	AgentMessage,
	AgentState,
	AgentTool,
	BeforeToolCallContext,
	BeforeToolCallResult,
	FinishTurn,
	PrepareNextTurnContext,
	PrepareRequest,
	QueueMode,
	StreamFn,
	ToolExecutionMode,
} from "./types.ts";

export type { QueueMode } from "./types.ts";

function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	return messages.filter(
		(message) =>
			message.role === "system" ||
			message.role === "user" ||
			message.role === "assistant" ||
			message.role === "toolResult",
	);
}

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const DEFAULT_MODEL = {
	id: "unknown",
	name: "unknown",
	api: "unknown",
	provider: "unknown",
	baseUrl: "",
	reasoning: false,
	input: [],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 0,
	maxTokens: 0,
} satisfies Model<any>;

type MutableAgentState = Omit<AgentState, "isStreaming" | "streamingMessage" | "pendingToolCalls" | "errorMessage"> & {
	isStreaming: boolean;
	streamingMessage?: AgentMessage;
	pendingToolCalls: Set<string>;
	errorMessage?: string;
};

/** Initial state for {@link Agent}. `systemPrompt` and `tools` become the leading system message unless `messages` already starts with one. */
export type AgentInitialState = Partial<
	Omit<AgentState, "pendingToolCalls" | "isStreaming" | "streamingMessage" | "errorMessage">
>;

function createMutableAgentState(initialState?: AgentInitialState): MutableAgentState {
	let tools = initialState?.tools?.slice() ?? [];
	let messages = initialState?.messages?.slice() ?? [];
	const initialMessage = createInitialSystemMessage(initialState?.systemPrompt, tools.map(toToolDeclaration));
	if (messages[0]?.role !== "system" && initialMessage) messages.unshift(initialMessage);

	return {
		get systemPrompt() {
			return getCurrentSystemPrompt(messages);
		},
		model: initialState?.model ?? DEFAULT_MODEL,
		thinkingLevel: initialState?.thinkingLevel ?? "off",
		get tools() {
			return tools;
		},
		set tools(nextTools: AgentTool<any>[]) {
			tools = nextTools.slice();
		},
		get messages() {
			return messages;
		},
		set messages(nextMessages: AgentMessage[]) {
			messages = nextMessages.slice();
		},
		isStreaming: false,
		streamingMessage: undefined,
		pendingToolCalls: new Set<string>(),
		errorMessage: undefined,
	};
}

/** Options for constructing an {@link Agent}. */
export interface AgentOptions {
	initialState?: AgentInitialState;
	convertToLlm?: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	streamFn: StreamFn;
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	onPayload?: SimpleStreamOptions["onPayload"];
	onResponse?: SimpleStreamOptions["onResponse"];
	onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
	beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;
	afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>;
	unknownToolMessage?: (toolName: string) => string | undefined;
	finishTurn?: FinishTurn;
	prepareRequest?: PrepareRequest;
	prepareNextTurn?: (
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	prepareNextTurnWithContext?: (
		context: PrepareNextTurnContext,
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	steeringMode?: QueueMode;
	followUpMode?: QueueMode;
	/**
	 * Messages it returns true for are delivered ahead of every other queued message: first in their own lane, and a
	 * queued priority follow-up holds other steering until it is delivered. Without it, both lanes are first in, first out.
	 */
	prioritizeQueuedMessage?: (message: AgentMessage) => boolean;
	/**
	 * The batch a queued message belongs to, if any. A one-at-a-time queue delivers the message at its head together
	 * with the queued messages right after it of the same batch, so a batch queued at once costs one turn.
	 */
	queuedMessageBatch?: (message: AgentMessage) => object | undefined;
	sessionId?: string;
	thinkingBudgets?: ThinkingBudgets;
	transport?: Transport;
	maxRetryDelayMs?: number;
	toolExecution?: ToolExecutionMode;
	/**
	 * How requests identify the app to providers, merged field by field over `DEFAULT_AGENT_IDENTITY`
	 * (`{ attribution: ATOMIC_ATTRIBUTION }`). Pass `{ attribution: null }` to send no attribution headers.
	 */
	identity?: ClientIdentity;
	/**
	 * Rewrites the error text of an assistant message (`errorMessage`, and each diagnostic's error message, stack and
	 * text details) before the agent's state takes the message and before any listener sees it, for example to remove
	 * credentials a provider echoed. Called once per text a message gets; without it, the text is kept as written.
	 */
	redactErrorText?: RedactErrorText;
}


// D3 probe (not for merge): what happens to each queued message that carries a smoke progress update.
const D3_PROBE_FILE = typeof process === "undefined" ? undefined : process.env.ATOMIC_D3_PROBE;
export function d3Probe(event: string, messages: readonly unknown[], extra: Record<string, unknown> = {}): void {
	if (!D3_PROBE_FILE) return;
	for (const message of messages) {
		const record = message as { role?: string; customType?: string; content?: unknown };
		const text = JSON.stringify(record?.content ?? "");
		const progress = /SMOKE-PROGRESS (s\d+g\d+) (\d+)/.exec(text);
		const broadcast = /SMOKE-BROADCAST (\d+) \d{13}/.exec(text);
		const match = progress ?? (broadcast ? [broadcast[0], "b", broadcast[1]] : null);
		if (!match) continue;
		try {
			appendFileSync(
				D3_PROBE_FILE,
				`${JSON.stringify({ at: Date.now(), event, id: `${match[1]}:${match[2]}`, role: record.role, customType: record.customType, ...extra })}\n`,
			);
		} catch {}
	}
}

class PendingMessageQueue {
	private messages: AgentMessage[] = [];
	public mode: QueueMode;
	private readonly isPriority: (message: AgentMessage) => boolean;
	private readonly batchOf: (message: AgentMessage) => object | undefined;

	constructor(
		mode: QueueMode,
		isPriority: (message: AgentMessage) => boolean,
		batchOf: (message: AgentMessage) => object | undefined = () => undefined,
	) {
		this.mode = mode;
		this.isPriority = isPriority;
		this.batchOf = batchOf;
	}

	enqueue(message: AgentMessage): void {
		if (!this.isPriority(message)) {
			this.messages.push(message);
			return;
		}
		const firstOther = this.messages.findIndex((queued) => !this.isPriority(queued));
		if (firstOther === -1) this.messages.push(message);
		else this.messages.splice(firstOther, 0, message);
	}

	hasItems(): boolean {
		return this.messages.length > 0;
	}

	hasPriorityItems(): boolean {
		const first = this.messages[0];
		return first !== undefined && this.isPriority(first);
	}

	peek(): AgentMessage[] {
		if (this.mode === "all") return this.messages.slice();
		return this.messages.slice(0, this.headBatchLength(this.messages.length));
	}

	peekPriority(): AgentMessage[] {
		const priorityCount = this.messages.findIndex((queued) => !this.isPriority(queued));
		const available = priorityCount === -1 ? this.messages.length : priorityCount;
		return this.messages.slice(0, this.mode === "all" ? available : this.headBatchLength(available));
	}

	/**
	 * How many of the first `available` messages one-at-a-time delivery takes: the head and the rest of its batch, which
	 * never reaches across from prioritized messages to the others.
	 */
	private headBatchLength(available: number): number {
		if (available === 0) return 0;
		const head = this.messages[0]!;
		const batch = this.batchOf(head);
		const priority = this.isPriority(head);
		let length = 1;
		if (batch !== undefined)
			while (
				length < available &&
				this.batchOf(this.messages[length]!) === batch &&
				this.isPriority(this.messages[length]!) === priority
			)
				length++;
		return length;
	}

	drain(): AgentMessage[] {
		return this.take(this.peek());
	}

	drainPriority(): AgentMessage[] {
		return this.take(this.peekPriority());
	}

	clear(): void {
		this.messages = [];
	}

	private take(messages: AgentMessage[]): AgentMessage[] {
		this.messages = this.messages.slice(messages.length);
		return messages;
	}
}

interface QueuedSelection {
	readonly queue: PendingMessageQueue;
	readonly priorityOnly: boolean;
	readonly lane: "steering" | "followUp";
}

type ActiveRun = {
	promise: Promise<void>;
	resolve: () => void;
	abortController: AbortController;
};

/**
 * Stateful wrapper around the low-level agent loop.
 *
 * `Agent` owns the current transcript, emits lifecycle events, executes tools,
 * and exposes queueing APIs for steering and follow-up messages.
 */
export class Agent {
	private _state: MutableAgentState;
	private readonly listeners = new Set<(event: AgentEvent, signal: AbortSignal) => Promise<void> | void>();
	private readonly steeringQueue: PendingMessageQueue;
	private readonly followUpQueue: PendingMessageQueue;

	public convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	public transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	public streamFunction: StreamFn;
	public getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	public onPayload?: SimpleStreamOptions["onPayload"];
	public onResponse?: SimpleStreamOptions["onResponse"];
	public onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
	public beforeToolCall?: (
		context: BeforeToolCallContext,
		signal?: AbortSignal,
	) => Promise<BeforeToolCallResult | undefined>;
	public afterToolCall?: (
		context: AfterToolCallContext,
		signal?: AbortSignal,
	) => Promise<AfterToolCallResult | undefined>;
	public unknownToolMessage?: (toolName: string) => string | undefined;
	public finishTurn?: FinishTurn;
	public prepareRequest?: PrepareRequest;
	public prepareNextTurn?: (
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	public prepareNextTurnWithContext?: (
		context: PrepareNextTurnContext,
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	/**
	 * Called with the messages a run takes out of the steering or follow-up queue, as it takes them: before their
	 * `message_start`, which may come after an awaited turn preparation, or never when the run fails first.
	 */
	public onQueuedMessagesTaken?: (messages: readonly AgentMessage[]) => void;
	/** See {@link AgentOptions.prioritizeQueuedMessage}. */
	public prioritizeQueuedMessage?: (message: AgentMessage) => boolean;
	/** See {@link AgentOptions.queuedMessageBatch}. */
	public queuedMessageBatch?: (message: AgentMessage) => object | undefined;
	private activeRun?: ActiveRun;
	/** Session identifier forwarded to providers for cache-aware backends. */
	public sessionId?: string;
	/** Optional per-level thinking token budgets forwarded to the stream function. */
	public thinkingBudgets?: ThinkingBudgets;
	/** Preferred transport forwarded to the stream function. */
	public transport: Transport;
	/** Optional cap for provider-requested retry delays. */
	public maxRetryDelayMs?: number;
	/** Tool execution strategy for assistant messages that contain multiple tool calls. */
	public toolExecution: ToolExecutionMode;
	/** Request identity forwarded to the stream function, over `DEFAULT_AGENT_IDENTITY`. */
	public identity?: ClientIdentity;
	/** See {@link AgentOptions.redactErrorText}. */
	public redactErrorText?: RedactErrorText;

	constructor(options: AgentOptions) {
		// Older compiled consumers may omit options or streamFn even though the current API requires them.
		const runtimeOptions: Partial<AgentOptions> = options ?? {};
		this._state = createMutableAgentState(runtimeOptions.initialState);
		this.convertToLlm = runtimeOptions.convertToLlm ?? defaultConvertToLlm;
		this.transformContext = runtimeOptions.transformContext;
		this.streamFunction = runtimeOptions.streamFn ?? getDefaultStreamFn();
		this.getApiKey = runtimeOptions.getApiKey;
		this.onPayload = runtimeOptions.onPayload;
		this.onResponse = runtimeOptions.onResponse;
		this.onProviderStreamEvent = runtimeOptions.onProviderStreamEvent;
		this.beforeToolCall = runtimeOptions.beforeToolCall;
		this.afterToolCall = runtimeOptions.afterToolCall;
		this.unknownToolMessage = runtimeOptions.unknownToolMessage;
		this.finishTurn = runtimeOptions.finishTurn;
		this.prepareRequest = runtimeOptions.prepareRequest;
		this.prepareNextTurn = runtimeOptions.prepareNextTurn;
		this.prepareNextTurnWithContext = runtimeOptions.prepareNextTurnWithContext;
		const isPriority = (message: AgentMessage) => this.prioritizeQueuedMessage?.(message) === true;
		const batchOf = (message: AgentMessage) => this.queuedMessageBatch?.(message);
		this.steeringQueue = new PendingMessageQueue(runtimeOptions.steeringMode ?? "one-at-a-time", isPriority, batchOf);
		this.followUpQueue = new PendingMessageQueue(runtimeOptions.followUpMode ?? "one-at-a-time", isPriority, batchOf);
		this.prioritizeQueuedMessage = runtimeOptions.prioritizeQueuedMessage;
		this.queuedMessageBatch = runtimeOptions.queuedMessageBatch;
		this.sessionId = runtimeOptions.sessionId;
		this.thinkingBudgets = runtimeOptions.thinkingBudgets;
		this.transport = runtimeOptions.transport ?? "auto";
		this.maxRetryDelayMs = runtimeOptions.maxRetryDelayMs;
		this.toolExecution = runtimeOptions.toolExecution ?? "parallel";
		this.identity = runtimeOptions.identity;
		this.redactErrorText = runtimeOptions.redactErrorText;
	}

	/**
	 * Redact, in place, the error text of `message` with {@link redactErrorText}, as the agent does before its state or
	 * a listener sees a reply. Without `redactErrorText`, nothing changes.
	 */
	redactReplyErrorText(message: AgentMessage): void {
		if (this.redactErrorText) redactReplyErrorText(message, this.redactErrorText);
	}

	/**
	 * Subscribe to agent lifecycle events.
	 *
	 * Listener promises are awaited in subscription order and are included in
	 * the current run's settlement. Listeners also receive the active abort
	 * signal for the current run.
	 *
	 * `agent_end` is the final emitted event for a run, but the agent does not
	 * become idle until all awaited listeners for that event have settled.
	 */
	subscribe(listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Current agent state.
	 *
	 * Assigning `state.tools` or `state.messages` copies the provided top-level array.
	 */
	get state(): AgentState {
		return this._state;
	}

	/** Controls how queued steering messages are drained. */
	set steeringMode(mode: QueueMode) {
		this.steeringQueue.mode = mode;
	}

	get steeringMode(): QueueMode {
		return this.steeringQueue.mode;
	}

	/** Controls how queued follow-up messages are drained. */
	set followUpMode(mode: QueueMode) {
		this.followUpQueue.mode = mode;
	}

	get followUpMode(): QueueMode {
		return this.followUpQueue.mode;
	}

	/** Queue a message to be injected after the current assistant turn finishes. */
	steer(message: AgentMessage): void {
		d3Probe("agent.steer", [message], { sid: this.sessionId });
		this.steeringQueue.enqueue(message);
	}

	/** Queue a message to run only after the agent would otherwise stop. */
	followUp(message: AgentMessage): void {
		d3Probe("agent.followUp", [message], { sid: this.sessionId });
		this.followUpQueue.enqueue(message);
	}

	/** Remove all queued steering messages. */
	clearSteeringQueue(): void {
		d3Probe("agent.clearSteering", this.steeringQueue.peek(), { sid: this.sessionId });
		this.steeringQueue.clear();
	}

	/** Remove all queued follow-up messages. */
	clearFollowUpQueue(): void {
		d3Probe("agent.clearFollowUp", this.followUpQueue.peek(), { sid: this.sessionId });
		this.followUpQueue.clear();
	}

	/** Remove all queued steering and follow-up messages. */
	clearAllQueues(): void {
		this.clearSteeringQueue();
		this.clearFollowUpQueue();
	}

	/** Returns true when either queue still contains pending messages. */
	hasQueuedMessages(): boolean {
		return this.steeringQueue.hasItems() || this.followUpQueue.hasItems();
	}

	/** Preview the messages selected for the next turn without consuming them. */
	peekQueuedMessages(): AgentMessage[] {
		const selection = this.nextTurnSelection();
		return selection === undefined ? [] : this.peekSelection(selection);
	}

	/** Preview the messages a run's next steering poll takes, without consuming them. */
	peekSteeringMessages(): AgentMessage[] {
		return this.peekSelection(this.steeringSelection());
	}

	/** Active abort signal for the current run, if any. */
	get signal(): AbortSignal | undefined {
		return this.activeRun?.abortController.signal;
	}

	/** Abort the current run, if one is active. */
	abort(): void {
		this.activeRun?.abortController.abort();
	}

	/**
	 * Resolve when the current run and all awaited event listeners have finished.
	 *
	 * This resolves after `agent_end` listeners settle.
	 */
	waitForIdle(): Promise<void> {
		return this.activeRun?.promise ?? Promise.resolve();
	}

	/** Clear conversation state and queues while retaining the replayed prompt/tool baseline. */
	reset(): void {
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before resetting.");
		}

		const baseline = getCurrentSystemMessage(this._state.messages);
		this._state.messages = baseline ? [baseline] : [];
		this._state.isStreaming = false;
		this._state.streamingMessage = undefined;
		this._state.pendingToolCalls = new Set<string>();
		this._state.errorMessage = undefined;
		this.clearFollowUpQueue();
		this.clearSteeringQueue();
	}

	/** Start a new prompt from text, a single message, or a batch of messages. */
	async prompt(message: AgentMessage | AgentMessage[]): Promise<void>;
	async prompt(input: string, images?: ImageContent[]): Promise<void>;
	async prompt(input: string | AgentMessage | AgentMessage[], images?: ImageContent[]): Promise<void> {
		if (this.activeRun) {
			throw new Error(
				"Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
			);
		}
		const messages = this.normalizePromptInput(input, images);
		await this.runPromptMessages(messages);
	}

	/** Continue from the current transcript. Pass the omitted assistant reply as `retryOf` to retry its request. */
	async continue(options?: { retryOf: AssistantMessage }): Promise<void> {
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before continuing.");
		}

		const lastMessage = this._state.messages[this._state.messages.length - 1];
		if (!lastMessage || this._state.messages.every((message) => message.role === "system")) {
			throw new Error("No messages to continue from");
		}

		if (lastMessage.role === "assistant") {
			if (await this.promptQueuedMessages()) return;
			throw new Error("Cannot continue from message role: assistant");
		}

		await this.runContinuation(options && assistantRequestIds.get(options.retryOf));
	}

	/**
	 * Start a turn from the queued messages, as `continue()` does after an assistant reply: queued steering first,
	 * otherwise follow-ups, whatever the transcript ends with. Resolves `false` without starting a run when nothing is
	 * queued.
	 */
	async promptQueuedMessages(): Promise<boolean> {
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before continuing.");
		}

		const selection = this.nextTurnSelection();
		if (selection === undefined) return false;
		const queued = this.takeQueued(selection);
		if (queued.length === 0) return false;
		await this.runPromptMessages(queued, { skipInitialSteeringPoll: selection.lane === "steering" });
		return true;
	}

	private normalizePromptInput(
		input: string | AgentMessage | AgentMessage[],
		images?: ImageContent[],
	): AgentMessage[] {
		if (Array.isArray(input)) {
			return input;
		}

		if (typeof input !== "string") {
			return [input];
		}

		const content: Array<TextContent | ImageContent> = [{ type: "text", text: input }];
		if (images && images.length > 0) {
			content.push(...images);
		}
		return [{ role: "user", content, timestamp: Date.now() }];
	}

	private async runPromptMessages(
		messages: AgentMessage[],
		options: { skipInitialSteeringPoll?: boolean } = {},
	): Promise<void> {
		await this.runWithLifecycle(async (signal) => {
			await runAgentLoop(
				messages,
				this.createContextSnapshot(),
				this.createLoopConfig(options),
				(event) => this.processEvents(event),
				signal,
				this.streamFunction,
			);
		});
	}

	private async runContinuation(logicalRequestId?: string): Promise<void> {
		await this.runWithLifecycle(async (signal) => {
			await runAgentLoopContinue(
				this.createContextSnapshot(),
				{ ...this.createLoopConfig(), logicalRequestId },
				(event) => this.processEvents(event),
				signal,
				this.streamFunction,
			);
		});
	}

	private createContextSnapshot(): AgentContext {
		return {
			messages: this._state.messages.slice(),
			tools: this._state.tools.slice(),
		};
	}

	private createLoopConfig(options: { skipInitialSteeringPoll?: boolean } = {}): AgentLoopConfig {
		let skipInitialSteeringPoll = options.skipInitialSteeringPoll === true;
		return {
			model: this._state.model,
			reasoning: this._state.thinkingLevel === "off" ? undefined : this._state.thinkingLevel,
			sessionId: this.sessionId,
			onPayload: this.onPayload,
			onResponse: this.onResponse,
			onProviderStreamEvent: this.onProviderStreamEvent,
			transport: this.transport,
			thinkingBudgets: this.thinkingBudgets,
			maxRetryDelayMs: this.maxRetryDelayMs,
			identity: this.identity,
			toolExecution: this.toolExecution,
			beforeToolCall: this.beforeToolCall,
			afterToolCall: this.afterToolCall,
			unknownToolMessage: this.unknownToolMessage,
			finishTurn: this.finishTurn,
			prepareRequest: this.prepareRequest,
			prepareNextTurn:
				this.prepareNextTurnWithContext || this.prepareNextTurn
					? async (context) => {
							if (this.prepareNextTurnWithContext) {
								return await this.prepareNextTurnWithContext(context, this.signal);
							}
							return await this.prepareNextTurn?.(this.signal);
						}
					: undefined,
			convertToLlm: this.convertToLlm,
			transformContext: this.transformContext,
			getApiKey: this.getApiKey,
			getSteeringMessages: async () => {
				if (skipInitialSteeringPoll) {
					skipInitialSteeringPoll = false;
					return [];
				}
				return this.takeQueued(this.steeringSelection());
			},
			getFollowUpMessages: async () => this.takeQueued(this.followUpPollSelection()),
		};
	}

	private steeringSelection(): QueuedSelection {
		return { queue: this.steeringQueue, priorityOnly: this.followUpQueue.hasPriorityItems(), lane: "steering" };
	}

	private followUpPollSelection(): QueuedSelection {
		const followUps: QueuedSelection = { queue: this.followUpQueue, priorityOnly: false, lane: "followUp" };
		return this.prioritizeQueuedMessage === undefined ? followUps : (this.nextTurnSelection() ?? followUps);
	}

	private nextTurnSelection(): QueuedSelection | undefined {
		if (this.steeringQueue.hasPriorityItems())
			return { queue: this.steeringQueue, priorityOnly: true, lane: "steering" };
		if (this.followUpQueue.hasPriorityItems())
			return { queue: this.followUpQueue, priorityOnly: true, lane: "followUp" };
		if (this.steeringQueue.hasItems()) return { queue: this.steeringQueue, priorityOnly: false, lane: "steering" };
		if (this.followUpQueue.hasItems()) return { queue: this.followUpQueue, priorityOnly: false, lane: "followUp" };
		return undefined;
	}

	private peekSelection(selection: QueuedSelection): AgentMessage[] {
		return selection.priorityOnly ? selection.queue.peekPriority() : selection.queue.peek();
	}

	/** Take the messages a run delivers next out of the selected queue, and say so. */
	private takeQueued(selection: QueuedSelection): AgentMessage[] {
		const taken = selection.priorityOnly ? selection.queue.drainPriority() : selection.queue.drain();
		d3Probe("agent.take", taken, { lane: selection.lane, sid: this.sessionId });
		if (taken.length > 0) this.onQueuedMessagesTaken?.(taken);
		return taken;
	}

	private async runWithLifecycle(executor: (signal: AbortSignal) => Promise<void>): Promise<void> {
		if (this.activeRun) {
			throw new Error("Agent is already processing.");
		}

		const abortController = new AbortController();
		let resolvePromise = () => {};
		const promise = new Promise<void>((resolve) => {
			resolvePromise = resolve;
		});
		this.activeRun = { promise, resolve: resolvePromise, abortController };

		this._state.isStreaming = true;
		this._state.streamingMessage = undefined;
		this._state.errorMessage = undefined;

		try {
			await executor(abortController.signal);
		} catch (error) {
			await this.handleRunFailure(error, abortController.signal.aborted);
		} finally {
			this.finishRun();
		}
	}

	private async handleRunFailure(error: unknown, aborted: boolean): Promise<void> {
		const failureMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: this._state.model.api,
			provider: this._state.model.provider,
			model: this._state.model.id,
			usage: EMPTY_USAGE,
			stopReason: aborted ? "aborted" : "error",
			errorMessage: error instanceof Error ? error.message : String(error),
			timestamp: Date.now(),
		} satisfies AgentMessage;
		await this.processEvents({ type: "message_start", message: failureMessage });
		await this.processEvents({ type: "message_end", message: failureMessage });
		await this.processEvents({ type: "turn_end", message: failureMessage, toolResults: [] });
		await this.processEvents({ type: "agent_end", messages: [failureMessage] });
	}

	private finishRun(): void {
		this._state.isStreaming = false;
		this._state.streamingMessage = undefined;
		this._state.pendingToolCalls = new Set<string>();
		this.activeRun?.resolve();
		this.activeRun = undefined;
	}

	/**
	 * Reduce internal state for a loop event, then await listeners.
	 *
	 * `agent_end` only means no further loop events will be emitted. The run is
	 * considered idle later, after all awaited listeners for `agent_end` finish
	 * and `finishRun()` clears runtime-owned state.
	 */
	private async processEvents(event: AgentEvent): Promise<void> {
		if (this.redactErrorText) redactEventErrorText(event, this.redactErrorText);
		switch (event.type) {
			case "message_start":
				this._state.streamingMessage = event.message;
				break;

			case "message_update":
				this._state.streamingMessage = event.message;
				break;

			case "message_end":
				this._state.streamingMessage = undefined;
				this._state.messages.push(event.message);
				break;

			case "tool_execution_start": {
				const pendingToolCalls = new Set(this._state.pendingToolCalls);
				pendingToolCalls.add(event.toolCallId);
				this._state.pendingToolCalls = pendingToolCalls;
				break;
			}

			case "tool_execution_end": {
				const pendingToolCalls = new Set(this._state.pendingToolCalls);
				pendingToolCalls.delete(event.toolCallId);
				this._state.pendingToolCalls = pendingToolCalls;
				break;
			}

			case "turn_end":
				if (event.message.role === "assistant" && event.message.errorMessage) {
					this._state.errorMessage = event.message.errorMessage;
				}
				break;

			case "agent_end":
				this._state.streamingMessage = undefined;
				break;
		}

		const signal = this.activeRun?.abortController.signal;
		if (!signal) {
			throw new Error("Agent listener invoked outside active run");
		}
		for (const listener of this.listeners) {
			await listener(event, signal);
		}
	}
}
