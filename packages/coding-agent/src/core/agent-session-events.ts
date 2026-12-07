import type { AgentEvent, AgentMessage } from "@bastani/atomic-agent-core";
import type { AssistantMessage, Message, TextContent, ToolResultMessage } from "@bastani/atomic-ai/compat";
import { cleanupSessionResources } from "@bastani/atomic-ai/compat";
import { isPostToolPreflightFailure } from "./agent-session-auto-compaction.ts";
import { abortBash } from "./agent-session-bash.ts";
import { releaseDetachedCallHolds, withoutDetachedPlaceholders } from "./agent-session-detached-tools.ts";
import { heldInputView } from "./agent-session-held-input.ts";
import {
	forgetQueuedMessageReceipt,
	queuedMessageReceiptId,
	queueRunStarted,
	requeueQueuedMessagesNotStarted,
	startQueuedMessage,
} from "./agent-session-message-queue.ts";
import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import { clearNestedToolCalls, recordNestedToolCalls } from "./agent-session-nested-tools.js";
import {
	clearPersistenceFailure,
	noteMessageSaved,
	recordPersistenceFailure,
	repeatsShownUnsavedInput,
} from "./agent-session-persistence-failures.ts";
import {
	isProtectedStreamingCustomMessage,
	markProtectedStreamingCustomMessageConsumed,
	markProtectedStreamingCustomMessagePersistenceFailed,
	persistProtectedStreamingCustomMessage,
	prepareProtectedStreamingCustomMessagesForDisposal,
	retryConsumedProtectedStreamingCustomMessages,
} from "./agent-session-persistent-custom-messages.ts";
import { normalizeQueuedMessageImages } from "./agent-session-prompt.ts";
import { abortCurrentGeneration, pauseQueuedMessages } from "./agent-session-queue-pause.ts";
import { sessionClosing } from "./agent-session-release.ts";
import { ensureRetryPromise, rateLimitGuidance, retryIsCurrent } from "./agent-session-retry.ts";
import { disposeShellStartupFiles } from "./agent-session-shell-startup.ts";
import { recordExplicitToolDeactivations, recordToolOrigins } from "./agent-session-state.ts";
import { deliverHeldOwnTaskCompletions } from "./agent-session-tasks.js";
import { takeReturnedCompletionIds } from "./agent-session-tool-hooks.ts";
import {
	consumeQueuedPreRequestMessage,
	deferTurnPublicNotification,
	ensureTurnWriteHoldForBurst,
	flushTurnWriteHold,
	noteQueuedPreRequestMessage,
	openTurnWriteHold,
	stageTurnSystemMessage,
} from "./agent-session-turn-writes.ts";
import {
	type AgentSessionEvent,
	type AgentSessionEventListener,
	customMessageExcludesContext,
	isSingleGenericAbortTextContent,
	replacementAbortContent,
} from "./agent-session-types.js";
import { recordPromptOrder } from "./chat-admission-order.js";
import { bindChatReceipt } from "./chat-receipts.js";
import { chatRecordSavesSettled, trackChatRecordSave } from "./chat-record-saves.ts";
import { formatCodexProviderError } from "./codex-errors.ts";
import { noteCommandTurnMessage } from "./command-deliveries.ts";
import { assignMissingToolCallIds } from "./context-tool-pairing.js";
import { reportDebugAsync } from "./debug.ts";
import {
	cancelSessionSubscriptions,
	type SessionEventHandler,
	type SessionSubscribeOptions,
	subscribeSession,
} from "./event-subscriptions/session-subscription.js";
import type { EventSource, Subscription } from "./event-subscriptions/types.js";
import { sealBuiltinChildRecordWriter } from "./extensions/builtin-subagent-record-writer.js";
import type {
	MessageEndEvent,
	MessageStartEvent,
	MessageUpdateEvent,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
	ToolExecutionUpdateEvent,
	TurnStartEvent,
} from "./extensions/index.js";
import { emitSessionShutdownEvent } from "./extensions/runner.ts";
import { STALE_EXTENSION_CONTEXT_MESSAGE } from "./extensions/stale-context.ts";
import { TRANSPILE_CACHE_WRITE_WAIT_MS, transpileCacheWritesSettled } from "./extensions/transpile-cache-writes.js";
import type { SessionShutdownEvent } from "./extensions/types.ts";
import { hostNoticeForEvent, isNoticeShownWithoutStoring } from "./host-notices.js";
import type { StageAdmittedCustomMessage } from "./messages.ts";
import { normalizeMessageContent } from "./messages.ts";
import { normalizeModelFailureSignal } from "./model-fallback-failures.ts";
import {
	carryDroppedQueuedMessages,
	endQueuedMessageDelivery,
	noteQueueUpdateDeliveries,
	type QueuedMessageDelivery,
} from "./queued-message-delivery.ts";
import { redactSessionErrorText } from "./request-secret-redaction.ts";
import {
	abortSessionWork,
	drainSessionReload,
	drainSessionWork,
	hasCallingSessionWork,
	ownedSessionPermits,
	ownedSessionStores,
	sessionGenerationClosing,
	sessionLifetime,
	shutdownDeadline,
	untilShutdownHandlerDeadline,
} from "./session-lifecycle-work.ts";
import { isSessionLoadEvent, replaySessionOpen } from "./session-load-events.js";
import { physicalForkHeader } from "./session-manager-core.ts";
import { retryStatusUpdate } from "./session-retry-status.js";
import { assertSettingsWrites, ownedSettingsManagers } from "./settings-write-ownership.ts";
import { cancelPendingLegacySweep } from "./snapshots/legacy-sweep-scheduler.js";
import { saveChatRecord } from "./storage/session/chat-records.js";
import { observeToolExecutionTiming } from "./tool-execution-timing.ts";
import { releaseToolAbortGraceTimers } from "./tools/tool-abort-grace.ts";
import { drainWindowsDirectorySecurityReads } from "./tools/windows-directory-security.ts";

/**
 * Redact, in place, the error text a retry, fallback or compaction event carries: a thrown error's message can hold
 * a credential the provider echoed, and the event reaches listeners, RPC clients and saved notices.
 */
function redactEventErrorText(session: AgentSession, event: AgentSessionEvent): void {
	const redact = (text: string) => redactSessionErrorText(session, text);
	switch (event.type) {
		case "auto_retry_start":
		case "agent_continue_error":
		case "summarization_retry_scheduled":
			event.errorMessage = redact(event.errorMessage);
			return;
		case "compaction_end":
			if (event.errorMessage !== undefined) event.errorMessage = redact(event.errorMessage);
			return;
		case "auto_retry_end":
		case "model_fallback_end":
			if (event.finalError !== undefined) event.finalError = redact(event.finalError);
			return;
		case "model_fallback_start":
			event.reason = redact(event.reason);
			return;
	}
}

export function _emit(this: AgentSession, event: AgentSessionEvent): void {
	if (isSessionLoadEvent(event)) {
		for (const listener of this._eventListeners) {
			try {
				listener(event);
			} catch {
				/* A loading display cannot interrupt another subscriber. */
			}
		}
		return;
	}
	redactEventErrorText(this, event);
	if (event.type === "agent_start") {
		if (this._retryStatus === undefined || this._turnStartedAt === undefined) this._turnStartedAt = Date.now();
		event = { ...event, turnStartedAt: this._turnStartedAt };
	} else if (event.type === "agent_settled" || event.type === "session_released") this._turnStartedAt = undefined;
	const status = retryStatusUpdate(event);
	if (status !== undefined) this._retryStatus = status ?? undefined;
	observeToolExecutionTiming(this, event);
	const notice = hostNoticeForEvent(event, this._compactionReason);
	if (notice && !this._disposed && !sessionGenerationClosing.has(this) && !isNoticeShownWithoutStoring(event)) {
		// Capture the branch position before listeners run. The event, not this best-effort record,
		// owns the live line; persistence, subsequent prompts and model decisions never await it. Closing does.
		const manager = this.sessionManager;
		const scope = manager.chatRecordScope();
		if (scope) {
			const anchor = manager.getLeafId() ?? "",
				id = crypto.randomUUID();
			const saved = saveChatRecord(scope, anchor, { kind: "line", id, ...notice });
			trackChatRecordSave(this, saved);
			bindChatReceipt(event, { anchor, id }, saved);
		}
	}
	for (const l of this._eventListeners) {
		l(event);
	}
}

export function _emitQueueUpdate(this: AgentSession): void {
	const held = heldInputView(this);
	const event: AgentSessionEvent = {
		type: "queue_update",
		steering: [...this._steeringMessages, ...held.steering],
		followUp: [...this._followUpMessages, ...held.followUp],
	};
	noteQueueUpdateDeliveries(this, event);
	this._emit(event);
}

/** The `message_start` of a queued message the turn took, with its delivery until that event reaches the listeners. */
const consumedQueuedMessageEvents = new WeakMap<object, QueuedMessageDelivery>();
/** Those whose taking was not announced yet: the session announces the queue without them as they start. */
const unannouncedQueuedMessageEvents = new WeakSet<object>();
/** Every user `message_start` of a message that was queued, as its listeners receive it. */
const queuedMessageStarts = new WeakSet<object>();

/** Whether `event`, a session event, is the `message_start` of a message the user had queued. */
export function startsQueuedMessage(event: object): boolean {
	return queuedMessageStarts.has(event);
}
/** Sessions whose run was just stopped at its request boundary, with the reported cause (#4226). */
const pendingPersistenceStops = new WeakMap<object, string>();
/** Agent-core's synthetic failure replies to those stops. */
const persistenceStopReplies = new WeakSet<object>();

/**
 * #4226: once a message of the run could not be saved, the run sends no further provider request. Returns the
 * error to throw from the request boundary; agent-core answers it with a synthetic failure reply, which
 * {@link consumePersistenceStopReply} keeps out of the session.
 */
export function persistenceStopError(session: AgentSession): Error | undefined {
	const failure = session._persistenceFailure;
	if (failure === undefined) return undefined;
	pendingPersistenceStops.set(session, failure);
	return new Error(failure);
}

/**
 * The synthetic reply to a persistence stop is no model reply: it is never saved, shown, retried, or kept in the
 * transcript. Returns true for each of its events.
 */
function consumePersistenceStopReply(session: AgentSession, event: AgentEvent): boolean {
	if (event.type === "message_start") {
		const failure = pendingPersistenceStops.get(session);
		if (failure === undefined || event.message.role !== "assistant") return false;
		pendingPersistenceStops.delete(session);
		// Agent-core gives the reply the failure's text with credentials redacted.
		if ((event.message as AssistantMessage).errorMessage !== redactSessionErrorText(session, failure)) return false;
		persistenceStopReplies.add(event.message);
		return true;
	}
	if (event.type !== "message_update" && event.type !== "message_end" && event.type !== "turn_end") return false;
	if (!persistenceStopReplies.has(event.message)) return false;
	if (event.type === "message_end") {
		// Agent-core appended the reply to its live transcript before notifying listeners.
		const messages = session.agent.state.messages;
		const index = messages.lastIndexOf(event.message);
		if (index >= 0) messages.splice(index, 1);
	}
	return true;
}

/** #5135: a message event of input the session already shows as unsaved; the earlier display stands for it. */
function repeatsShownInput(session: AgentSession, event: AgentEvent): boolean {
	if (event.type !== "message_start" && event.type !== "message_update" && event.type !== "message_end") return false;
	return repeatsShownUnsavedInput(session, event.message);
}

/** Internal handler for agent events - shared by subscribe and reconnect */

export function _handleAgentEvent(this: AgentSession, received: AgentEvent): Promise<void> | void {
	// #4226: a session that could not save a message stops the run that hit it; the next run tries again.
	if (received.type === "agent_start") clearPersistenceFailure(this);
	if (consumePersistenceStopReply(this, received)) return;
	if (received.type === "message_end") {
		// Before the turn's calls run: they run, detach and are recorded under the id stored here (#5056). Agent-core
		// appended the message to its transcript before notifying listeners.
		const messages = this.agent.state.messages;
		assignMissingToolCallIds(messages.slice(0, messages.lastIndexOf(received.message)), received.message);
	}
	let event = withoutDetachedPlaceholders(this, received);
	if (event === undefined) return;
	if (event.type === "agent_start") {
		queueRunStarted(this);
		this._agentRunRetryGeneration = this._retryGeneration;
		this._undeliveredAgentStarts += 1;
		this._awaitingStartAfterInterrupt = false;
	}
	if (event.type === "agent_end" && event.messages.some((message) => persistenceStopReplies.has(message))) {
		event = { ...event, messages: event.messages.filter((message) => !persistenceStopReplies.has(message)) };
	}
	// Before agent-core's state copies the reply's error at turn_end, which can happen while earlier events still wait
	// in the queue below, so the state shows the same guidance as the events.
	this._applyProviderErrorGuidance(event);
	if (event.type === "message_start" && event.message.role === "toolResult")
		recordNestedToolCalls(this, event.message);
	else if (event.type === "agent_end") clearNestedToolCalls(this);
	// Create retry promise synchronously before queueing async processing.
	// Agent.emit() calls this handler synchronously, and prompt() calls waitForRetry()
	// as soon as agent.prompt() resolves. If _retryPromise is created only inside
	// _processAgentEvent, slow earlier queued events can delay agent_end processing
	// and waitForRetry() can miss the in-flight retry.
	const retryGeneration = this._agentRunRetryGeneration;
	if (event.type === "agent_end" && retryIsCurrent(this, retryGeneration)) this._createRetryPromiseForAgentEnd(event);
	// Agent-core has already consumed this message. Reflect admission before an
	// Escape/abort can restore it from a stale queue while earlier hooks settle.
	let delivery: QueuedMessageDelivery | undefined;
	if (event.type === "message_start" && event.message.role === "user") {
		// Only the queued message itself leaves the queue: a prompt with the same text is another message.
		// Image-only messages have empty text, and still leave the queue (pi #8612).
		const started = startQueuedMessage(this, event.message);
		if (started !== undefined) {
			this._admittedQueuedMessageAwaitingReply = started.text;
			delivery = started.delivery;
			if (delivery !== undefined) {
				consumedQueuedMessageEvents.set(event, delivery);
				queuedMessageStarts.add(event);
			}
			// The queue without it was announced when its run took it; otherwise it is announced as it starts.
			if (delivery !== undefined && !started.announced) unannouncedQueuedMessageEvents.add(event);
		}
	}
	// What the run took from the queue and never started is queued again before anything settles on the queue.
	if (event.type === "agent_end") requeueQueuedMessagesNotStarted(this, event);
	if (event.type === "message_end" && event.message.role === "custom") {
		markProtectedStreamingCustomMessageConsumed(this, event.message);
	}
	if (
		event.type === "message_end" &&
		(event.message.role === "system" || event.message.role === "user" || event.message.role === "custom")
	) {
		noteQueuedPreRequestMessage(this);
	}

	const process = () => {
		// The store can already hold the new row before its append promise returns. Pin the preceding leaf
		// when this serialized save begins, not when it first joins the queue.
		if (event.type === "message_end")
			this._transcriptAppend = {
				message: event.message,
				previousLeaf: this.sessionManager.getLeafId(),
				owner: event.message.role === "user" ? physicalForkHeader(this.sessionManager) : undefined,
			};
		return this._processAgentEvent(event, retryGeneration);
	};
	const processing = this._agentEventQueue.then(process, process);
	this._agentEventQueue = processing;
	if (event.type === "message_end") this._messagesAwaitingPersistence.set(event.message, processing);

	// Keep queue alive if an event handler fails. Per event, agent-core awaits only
	// protected persistence and fallback reconciliation; other listener work is
	// nonblocking for that event. The queue as a whole is still drained before each
	// provider request (`prepareRequest` in agent-session-boundaries.ts): message_end
	// handlers may replace the message that gets persisted, and the request is built
	// from the persisted canonical projection, so every queued handler gates the next
	// request rather than only the persistence step.
	// This observer is registered before the next queued event. Release the pin on either outcome without
	// putting another promise between this event and the next event or provider request.
	const releasePin =
		event.type === "message_end"
			? () => {
					this._transcriptAppend = undefined;
				}
			: undefined;
	processing.then(releasePin, (error) => {
		releasePin?.();
		// A queued message whose processing failed before its message_start went out never reaches the listeners.
		endQueuedMessageDelivery(this, delivery);
		// #3105: callbacks interrupted by terminal disposal remain observable at shutdown.
		if (this._disposed) {
			const failures = shutdownEventFailures.get(this) ?? [];
			failures.push(error instanceof Error ? error : new Error(String(error)));
			shutdownEventFailures.set(this, failures);
		}
	});
	if (
		// #3105: only queued custom input needs this boundary; ordinary turn listeners
		// must remain nonblocking during fallback settlement.
		(event.type === "turn_end" && this._pendingCustomMessages.length > 0) ||
		(event.type === "agent_end" && (this._fallbackModels.length > 0 || this._fallbackOriginModel !== undefined))
	)
		return processing.catch(() => {});
}

export function _createRetryPromiseForAgentEnd(this: AgentSession, event: AgentEvent): void {
	if (
		event.type !== "agent_end" ||
		this._retryPromise ||
		this._agentRunAbortRequested ||
		this._persistenceFailure !== undefined
	) {
		return;
	}

	const settings = this.settingsManager.getRetrySettings();
	if (!settings.enabled && this._fallbackModels.length === 0) {
		return;
	}

	const lastAssistant = this._findLastAssistantInMessages(event.messages);
	if (!lastAssistant) {
		return;
	}

	const fallbackable =
		typeof this._isFallbackableError === "function"
			? this._isFallbackableError(lastAssistant)
			: this._isRetryableError(lastAssistant);
	const retryable = this._isRetryableError(lastAssistant);
	const shouldRetry =
		retryable || fallbackable || this._isEmptyCompletion(lastAssistant) || this._isSafetyRefusal(lastAssistant);
	if (!shouldRetry) {
		return;
	}

	ensureRetryPromise(this);
}

export function _findLastAssistantInMessages(
	this: AgentSession,
	messages: AgentMessage[],
): AssistantMessage | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "assistant") {
			return message as AssistantMessage;
		}
	}
	return undefined;
}

/**
 * Whether `result` answers a call whose assistant message could not be saved (#4226). Saved, it would answer a call
 * the session does not hold, a result ahead of its call; the run stops on that turn, and the next run asks again.
 */
function answersUnsavedCall(session: AgentSession, result: ToolResultMessage): boolean {
	if (session._persistenceFailure === undefined) return false;
	const messages = session.agent.state.messages;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		if (!message.content.some((part) => part.type === "toolCall" && part.id === result.toolCallId)) continue;
		return session._messagesWithFailedPersistence.has(message);
	}
	return false;
}

function emitDeferredPublicEvent(session: AgentSession, event: AgentSessionEvent): void {
	try {
		session._emit(event);
	} catch (error) {
		if (session._disposed) {
			const failures = shutdownEventFailures.get(session) ?? [];
			failures.push(error instanceof Error ? error : new Error(String(error)));
			shutdownEventFailures.set(session, failures);
		}
	}
}

export async function _processAgentEvent(
	this: AgentSession,
	event: AgentEvent,
	retryGeneration = this._retryGeneration,
): Promise<void> {
	const protectedMessage =
		event.type === "message_end" &&
		event.message.role === "custom" &&
		isProtectedStreamingCustomMessage(this, event.message)
			? event.message
			: undefined;
	const hasMoreQueuedPreRequest =
		event.type === "message_end" &&
		(event.message.role === "system" || event.message.role === "user" || event.message.role === "custom")
			? consumeQueuedPreRequestMessage(this)
			: false;
	if (event.type === "turn_start") {
		openTurnWriteHold(this);
	} else if (event.type === "turn_end" || event.type === "agent_end") {
		await flushTurnWriteHold(this);
	} else if (protectedMessage !== undefined || (event.type === "message_end" && event.message.role === "system")) {
		ensureTurnWriteHoldForBurst(this, hasMoreQueuedPreRequest);
	}
	// Public notifications remain serialized behind extension events.
	if (event.type === "agent_start") {
		// A caller replacement prepared for a turn that never reached its provider
		// request must not leak into this run's first request. `prepareRequest`
		// awaits this queue, so the reset lands before the run's first projection.
		this._callerReplacedNextRequestContext = false;
	}
	const delivery = consumedQueuedMessageEvents.get(event);
	if (event.type === "message_start" && event.message.role === "user") {
		this._overflowRecoveryAttempted = false;
		this._recoverableLengthRecoveryAttempted = false;
		this._fallbackAttemptedKeys.clear();
		this._fallbackBlockedModels.length = 0;
		this._fallbackBlockedProviders.clear();
		consumedQueuedMessageEvents.delete(event);
		if (unannouncedQueuedMessageEvents.delete(event)) this._emitQueueUpdate();
		await normalizeQueuedMessageImages(this, event.message);
	}

	this._applyInterruptAbortMessage(event);

	let deferredPublicStart = false;
	let deferredPublicEnd = false;
	try {
		await this._emitExtensionEvent(event);
		if (event.type === "agent_start") this._undeliveredAgentStarts -= 1;
		if (event.type === "agent_end" && this.isRetrying) {
			const retrying = { ...event, retryPending: true as const };
			carryDroppedQueuedMessages(event, retrying);
			this._emit(retrying);
		} else if (event.type !== "message_end" && !repeatsShownInput(this, event)) {
			const emitStart = () => {
				// A queued message leaves the queue its chat shows as its own row reaches the listeners.
				endQueuedMessageDelivery(this, delivery);
				if (!repeatsShownInput(this, event)) emitDeferredPublicEvent(this, event);
			};
			if (deferTurnPublicNotification(this, { onCommit: emitStart, onRollback: emitStart })) {
				deferredPublicStart = true;
			} else {
				// A queued message leaves the queue its chat shows as its own row reaches the listeners.
				endQueuedMessageDelivery(this, delivery);
				this._emit(event);
			}
		}
	} finally {
		// Its message_start never reaches the listeners: a hook failed, or the session already shows the input (#5135).
		if (!deferredPublicStart) endQueuedMessageDelivery(this, delivery);
		// Agent-core has consumed this protected input already. Its durability
		// boundary cannot be skipped by a fallible extension or session listener.
		if (protectedMessage !== undefined) {
			try {
				const outcome = await persistProtectedStreamingCustomMessage(this, protectedMessage, () => {
					if (!repeatsShownInput(this, event)) emitDeferredPublicEvent(this, event);
				});
				if (outcome === "staged") deferredPublicEnd = true;
			} catch (error) {
				deferredPublicEnd = true;
				markProtectedStreamingCustomMessagePersistenceFailed(this, protectedMessage);
				// #4254: its durable card keeps it recoverable, but the run stops like on any unsaved message.
				recordPersistenceFailure(this, protectedMessage, error);
			}
			await retryConsumedProtectedStreamingCustomMessages(this);
		}
	}
	if (event.type === "turn_end") {
		this._lastAssistantToolResults = event.toolResults;
		await this._flushPendingCustomMessages(true);
		if (event.toolResults.length > 0) deliverHeldOwnTaskCompletions(this);
	}

	// Handle session persistence
	if (event.type === "message_end") {
		// #6113: in a turn an extension command's message started, this is the latest of the command's answer.
		if (event.message.role !== "user" && event.message.role !== "system") noteCommandTurnMessage(this, event.message);
		let entryId: string | undefined;
		try {
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				const admitted = event.message as StageAdmittedCustomMessage;
				if (protectedMessage === undefined) {
					entryId = await this.sessionManager.appendCustomMessageEntry(
						event.message.customType,
						event.message.content,
						event.message.display,
						event.message.details,
						customMessageExcludesContext(event.message),
						undefined,
						admitted.stageAdmissionKey,
					);
				}
			} else if (
				event.message.role === "system" ||
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				(event.message.role === "toolResult" && !answersUnsavedCall(this, event.message))
			) {
				// Regular LLM message - persist as SessionMessageEntry. A queued message is saved with its receipt id, kept by the
				// message object, which a message_end hook's replacement keeps.
				const queuedMessageId = queuedMessageReceiptId(event.message);
				const messageToSave = event.message;
				if (messageToSave.role === "system") {
					const stagedSystem = await stageTurnSystemMessage(
						this,
						messageToSave,
						queuedMessageId === undefined ? undefined : { queuedMessageId },
						{
							onCommit: (id) => {
								this._entryIdsByMessage.set(messageToSave, id);
								noteMessageSaved(this, messageToSave);
								if (!repeatsShownInput(this, event)) emitDeferredPublicEvent(this, event);
							},
							onRollback: (error) => {
								this._entryIdsByMessage.delete(messageToSave);
								recordPersistenceFailure(this, messageToSave, error);
							},
						},
					);
					await recordExplicitToolDeactivations(this, messageToSave);
					if (stagedSystem.staged) {
						deferredPublicEnd = true;
					} else {
						entryId = stagedSystem.entryId;
					}
				} else {
					if (messageToSave.role === "toolResult") {
						const returnedCompletionIds = takeReturnedCompletionIds(this, messageToSave.toolCallId);
						if (returnedCompletionIds !== undefined && returnedCompletionIds.length > 0) {
							const ownSessionId = this.sessionManager.getSessionId();
							this.sessionManager.appendWithMessage(messageToSave, () => ({
								customType: "atomic.returned-completions",
								data: { sessionId: ownSessionId, completionIds: [...returnedCompletionIds] },
							}));
						}
					}
					entryId = await this.sessionManager.appendMessage(
						messageToSave,
						queuedMessageId === undefined ? undefined : { queuedMessageId },
					);
				}
				if (
					messageToSave.role === "system" ||
					messageToSave.role === "user" ||
					messageToSave.role === "assistant"
				) {
					await recordToolOrigins(this, messageToSave.role === "system" ? messageToSave : undefined);
				}
			}
		} catch (error) {
			recordPersistenceFailure(this, event.message, error);
			throw error;
		} finally {
			// Context refreshes retain an admitted message until its append settles; an unsaved one then leaves.
			this._messagesAwaitingPersistence.delete(event.message);
		}
		if (entryId) {
			if (event.message.role === "user") {
				recordPromptOrder(this, entryId, event);
				forgetQueuedMessageReceipt(event.message);
			}
			this._entryIdsByMessage.set(event.message, entryId);
			noteMessageSaved(this, event.message);
		}
		if (entryId && event.message.role === "custom") {
			const pendingIndex = this._pendingNextTurnMessages.indexOf(event.message);
			if (pendingIndex >= 0) this._pendingNextTurnMessages.splice(pendingIndex, 1);
		}
		if (!deferredPublicEnd && !repeatsShownInput(this, event)) this._emit(event);
		// Other message types (bashExecution, branchSummary) are persisted elsewhere

		// Track assistant message for auto-compaction (checked on agent_end)
		if (event.message.role === "assistant") {
			this._lastAssistantMessage = event.message;

			const assistantMsg = event.message as AssistantMessage;
			// A length stop preserves its one-shot recovery budget. Reset both
			// recovery kinds only once a non-truncated response completes.
			const assistantFailed =
				assistantMsg.stopReason === "error" ||
				this._isEmptyCompletion(assistantMsg) ||
				this._isSafetyRefusal(assistantMsg);
			if (!assistantFailed && assistantMsg.stopReason !== "length") {
				this._overflowRecoveryAttempted = false;
				this._recoverableLengthRecoveryAttempted = false;
			}
			if (!assistantFailed) {
				this._contextOverflowUnresolved = false;
				this._outputBudgetErrorContinuationAttempts = 0;
			}
			if (!assistantFailed && assistantMsg.stopReason === "stop") {
				this._fallbackAttemptedKeys.clear();
				this._fallbackBlockedModels.length = 0;
				this._fallbackBlockedProviders.clear();
			}

			// A non-truncated assistant response means the length-continuation loop
			// made progress (or the turn completed cleanly), so reset the bounded
			// output-cap continuation counter.
			if (assistantMsg.stopReason !== "length") {
				this._lengthContinuationAttempts = 0;
			}

			// Reset retry counter immediately on successful assistant response
			// This prevents accumulation across multiple LLM calls within a turn
			if (!assistantFailed && this._retryAttempt > 0) {
				this._emit({
					type: "auto_retry_end",
					success: true,
					attempt: this._retryAttempt,
				});
				this._retryAttempt = 0;
				this._longStreamCutRetries = 0;
			}
		}
	}

	// A transient hidden-reconciliation write failure retries independently of
	// provider/card delivery and can never create another visible lifecycle card.
	await retryConsumedProtectedStreamingCustomMessages(this);

	// #4226: nothing retries, falls back, compacts, or continues on top of a message that could not be saved.
	if (event.type === "agent_end" && this._persistenceFailure !== undefined) {
		this._lastAssistantMessage = undefined;
		if (this._retryAttempt > 0) {
			const attempt = this._retryAttempt;
			this._retryAttempt = 0;
			this._longStreamCutRetries = 0;
			this._emit({ type: "auto_retry_end", success: false, attempt, finalError: this._persistenceFailure });
		}
		this._resolveRetry();
		return;
	}

	// Check auto-retry and auto-compaction after agent completes
	if (event.type === "agent_end" && this._lastAssistantMessage) {
		const msg = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		if (!retryIsCurrent(this, retryGeneration)) return;
		const postToolPreflightFailed = isPostToolPreflightFailure(this, msg.errorMessage);

		// Check provider/model failures before compaction. Fallback eligibility is
		// broader than same-model retry eligibility: auth and request-incompatible
		// failures advance without re-requesting the failed model.
		const fallbackableError =
			!postToolPreflightFailed &&
			(typeof this._isFallbackableError === "function"
				? this._isFallbackableError(msg)
				: this._isRetryableError(msg));
		const retryableError = !postToolPreflightFailed && this._isRetryableError(msg);
		const emptyCompletion =
			!postToolPreflightFailed && !retryableError && !fallbackableError && this._isEmptyCompletion(msg);
		const safetyRefusal =
			!postToolPreflightFailed &&
			!retryableError &&
			!fallbackableError &&
			!emptyCompletion &&
			this._isSafetyRefusal(msg);
		const modelFailure = retryableError || fallbackableError || emptyCompletion || safetyRefusal;
		let settleAfterTurn = !modelFailure;
		if (modelFailure) {
			if (emptyCompletion && !msg.errorMessage) {
				// Surface a clear reason in the retry banner; empty completions carry no
				// provider error message of their own.
				msg.errorMessage = "Provider returned an empty completion";
			} else if (safetyRefusal && !msg.errorMessage) {
				msg.errorMessage = "Provider returned a canned safety refusal";
			}
			const didRetry = await this._handleRetryableError(msg);
			if (didRetry) return; // Retry was initiated, don't proceed to compaction
			settleAfterTurn = true;
		}
		if (!retryIsCurrent(this, retryGeneration)) return;

		this._resolveRetry();
		this._contextOverflowUnresolved = false;
		await this._checkCompaction(msg);
		if (!retryIsCurrent(this, retryGeneration)) return;

		// Compaction owns context overflow first. Only once it is disabled, fails,
		// or reports the overflow unresolved may the chain spend a candidate on a
		// larger-context model, so a compactable first overflow costs nothing.
		if (this._contextOverflowUnresolved) {
			this._contextOverflowUnresolved = false;
			if (typeof this._trySwitchToFallbackModel === "function" && (await this._trySwitchToFallbackModel(msg)))
				return;
			settleAfterTurn = true;
		}
		// Keep a fallback lifecycle open across the compact-and-continue probe that
		// belongs to this user turn, then settle it without changing the active model.
		if (settleAfterTurn && this._pendingPostCompactionContinuation === undefined) {
			if (typeof this._settleFallbackModelScope === "function") await this._settleFallbackModelScope();
		}
		// Launched last so the fallback lifecycle wins: a switch above returns before
		// this line. Guarded like the fallback methods above because fallback suites
		// drive this function on a synthetic session.
		if (event.type === "agent_end" && typeof this._maybeGenerateSessionSummary === "function")
			void this._maybeGenerateSessionSummary();
	}
}

export function _applyInterruptAbortMessage(this: AgentSession, event: AgentEvent): void {
	const abortMessage = this._activeInterruptAbortMessage;
	if (!abortMessage) return;

	if (event.type === "tool_execution_end" && event.isError && isSingleGenericAbortTextContent(event.result.content)) {
		event.result.content = replacementAbortContent(abortMessage);
		return;
	}

	if (event.type !== "message_start" && event.type !== "message_end") return;

	if (
		event.message.role === "toolResult" &&
		event.message.isError &&
		isSingleGenericAbortTextContent(event.message.content)
	) {
		event.message.content = replacementAbortContent(abortMessage);
		return;
	}

	if (event.message.role === "assistant") {
		const assistantMessage = event.message as AssistantMessage;
		if (assistantMessage.stopReason === "aborted") {
			assistantMessage.errorMessage = abortMessage;
		}
	}
}

export function _applyProviderErrorGuidance(this: AgentSession, event: AgentEvent): void {
	if (event.type !== "message_start" && event.type !== "message_update" && event.type !== "message_end") return;
	if (event.message.role !== "assistant") return;

	const assistantMessage = event.message as AssistantMessage;
	if (assistantMessage.stopReason !== "error" || !assistantMessage.errorMessage) return;
	// A preflight failure stops the run before the next provider request. Leave its identity intact so agent_end
	// does not treat retryable wording from the compactor as a failed main-chat attempt.
	if (isPostToolPreflightFailure(this, assistantMessage.errorMessage)) return;

	const signal = normalizeModelFailureSignal(assistantMessage);
	assistantMessage.errorMessage =
		signal.kind === "rate_limit"
			? rateLimitGuidance(assistantMessage, this.settingsManager.getRetrySettings().maxRetryDelayMs, signal.status)
			: formatCodexProviderError(assistantMessage.provider, assistantMessage.errorMessage);
}

/** Resolve the pending retry promise */

export function _resolveRetry(this: AgentSession): void {
	if (this._retryResolve) {
		this._retryResolve();
		this._retryResolve = undefined;
		this._retryPromise = undefined;
	}
}

/** Extract text content from a message */

export function _getUserMessageText(this: AgentSession, message: Message): string {
	if (message.role !== "user") return "";
	const content = message.content;
	if (typeof content === "string") return content;
	const textBlocks = content.filter((c) => c.type === "text");
	return textBlocks.map((c) => (c as TextContent).text).join("");
}

/** Find the last assistant message in agent state (including aborted ones) */

export function _findLastAssistantMessage(this: AgentSession): AssistantMessage | undefined {
	const messages = this.agent.state.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			return msg as AssistantMessage;
		}
	}
	return undefined;
}

export function _replaceMessageInPlace(this: AgentSession, target: AgentMessage, replacement: AgentMessage): void {
	// Agent-core stores the finalized message object in its state before emitting message_end.
	// SessionManager persistence happens later in _processAgentEvent() with event.message.
	// Mutating this object in place keeps agent state, later turn/agent events, listeners,
	// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
	if (target === replacement) {
		return;
	}

	const targetRecord = target as unknown as Record<string, unknown>;
	for (const key of Object.keys(targetRecord)) {
		delete targetRecord[key];
	}
	Object.assign(targetRecord, replacement);
}

/** Emit extension events based on agent events */

export async function _emitExtensionEvent(this: AgentSession, event: AgentEvent): Promise<void> {
	if (event.type === "agent_start") {
		if (this._agentRunAbortRequested && !this._admittedRecoveryTurn) this.agent.abort();
		this._startAbortedForInterrupt = this._abortPreparedRunAtStart;
		if (this._abortPreparedRunAtStart) {
			this._abortPreparedRunAtStart = false;
			this.agent.abort();
		}
		this._turnIndex = 0;
		await this._extensionRunner.emit({ type: "agent_start" }, undefined, true);
	} else if (event.type === "agent_end") {
		await this._extensionRunner.emit({ type: "agent_end", messages: event.messages }, undefined, true);
	} else if (event.type === "turn_start") {
		const extensionEvent: TurnStartEvent = {
			type: "turn_start",
			turnIndex: this._turnIndex,
			timestamp: Date.now(),
		};
		await this._extensionRunner.emit(extensionEvent, undefined, true);
	} else if (event.type === "turn_end") {
		// finishTurn already dispatched the actionable boundary for loop-driven turns.
		// Synthetic turns (for example a run that fails before the loop's finishTurn)
		// still reach extensions here.
		if (event.message.role === "assistant" && !this._boundaryDispatchedMessages.delete(event.message)) {
			await this._dispatchTurnEndBoundary(event.message, event.toolResults);
		}
		this._turnIndex++;
	} else if (event.type === "message_start") {
		const extensionEvent: MessageStartEvent = {
			type: "message_start",
			message: event.message,
		};
		await this._extensionRunner.emit(extensionEvent, undefined, true);
	} else if (event.type === "message_update") {
		const extensionEvent: MessageUpdateEvent = {
			type: "message_update",
			assistantMessageEvent: event.assistantMessageEvent,
		};
		await this._extensionRunner.emit(extensionEvent, undefined, true);
	} else if (event.type === "message_end") {
		const extensionEvent: MessageEndEvent = {
			type: "message_end",
			message: event.message,
		};
		// Agent-core already completed this message; closing must drain its hooks and persistence.
		const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent, true);
		if (replacement) {
			this._replaceMessageInPlace(event.message, normalizeMessageContent(replacement));
		}
	} else if (event.type === "tool_execution_start") {
		const extensionEvent: ToolExecutionStartEvent = {
			type: "tool_execution_start",
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			args: event.args,
		};
		await this._extensionRunner.emit(extensionEvent, undefined, true);
	} else if (event.type === "tool_execution_update") {
		const extensionEvent: ToolExecutionUpdateEvent = {
			type: "tool_execution_update",
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			args: event.args,
			partialResult: event.partialResult,
		};
		await this._extensionRunner.emit(extensionEvent, undefined, true);
	} else if (event.type === "tool_execution_end") {
		const extensionEvent: ToolExecutionEndEvent = {
			type: "tool_execution_end",
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			result: event.result,
			isError: event.isError,
			...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
		};
		await this._extensionRunner.emit(extensionEvent, undefined, true);
	}
}

/**
 * Subscribe to agent events, or to an event stream.
 *
 * With a listener: session persistence is handled internally (saves messages on message_end), multiple listeners
 * can be added, and the result unsubscribes this listener.
 *
 * With an `EventSource` and a handler: each event is handled by `handler(event, child)`, where `child` can run a
 * short-lived child session and report back into this session; see `subscribeSession`.
 */
export function subscribe(
	this: AgentSession,
	source: EventSource,
	handler: SessionEventHandler,
	options?: SessionSubscribeOptions,
): Subscription;
export function subscribe(this: AgentSession, listener: AgentSessionEventListener): () => void;
export function subscribe(
	this: AgentSession,
	listenerOrSource: AgentSessionEventListener | EventSource,
	handler?: SessionEventHandler,
	options?: SessionSubscribeOptions,
): (() => void) | Subscription {
	if (typeof listenerOrSource !== "function") {
		return subscribeSession(this, listenerOrSource, handler, options);
	}
	const listener = listenerOrSource;
	// Keep dispatch's current array stable when a one-shot subscriber removes itself mid-event.
	this._eventListeners = [...this._eventListeners, listener];
	replaySessionOpen(this, listener);
	const warning = this.sessionManager.getHistoryWarning();
	if (warning !== undefined) listener(warning);
	const repaired = this.sessionManager.getImportRepairs();
	if (repaired.length > 0) listener({ type: "session_history_repaired", repaired });

	// Return unsubscribe function for this specific listener
	return () => {
		const index = this._eventListeners.indexOf(listener);
		if (index !== -1) {
			this._eventListeners = this._eventListeners.filter((_, position) => position !== index);
		}
	};
}

/** Disconnect from agent events during disposal. */
export function _disconnectFromAgent(this: AgentSession): void {
	if (this._unsubscribeAgent) {
		this._unsubscribeAgent();
		this._unsubscribeAgent = undefined;
	}
}

/**
 * Remove all listeners and disconnect from agent.
 * Call this when completely done with the session.
 */

const shutdownEventFailures = new WeakMap<AgentSession, Error[]>();
const sessionClosures = new WeakMap<
	object,
	{ promise: Promise<void>; reason: SessionShutdownEvent["reason"]; quitting: boolean }
>();
const sessionRetirements = new WeakMap<AgentSession, Promise<void>>();

/** The original close request, independent of how far its asynchronous cleanup has progressed. */
export function sessionCloseReason(session: object): SessionShutdownEvent["reason"] | undefined {
	return sessionClosures.get(session)?.reason;
}

export function isSessionQuitting(session: object): boolean {
	return sessionClosures.get(session)?.quitting === true;
}

/** Shared terminal boundary for direct SDK disposal and runtime replacement. */
export function closeAgentSession(
	session: AgentSession,
	request?: SessionShutdownEvent,
	beforeInvalidate?: () => void,
): Promise<void> {
	const event: SessionShutdownEvent = request ?? { type: "session_shutdown", reason: "quit" };
	const reason = event.reason;
	const handoff = reason !== "quit" && hasCallingSessionWork(session);
	const existing = sessionClosures.get(session);
	if (existing) return (handoff && sessionRetirements.get(session)) || existing.promise;
	let resolveRetired!: () => void;
	let rejectRetired!: (error: Error) => void;
	const retirement = new Promise<void>((resolve, reject) => {
		resolveRetired = resolve;
		rejectRetired = reject;
	});
	session._disposed = true;
	session._cacheWarmer?.cancel();
	sessionClosing(session);
	const closing = Promise.resolve().then(async () => {
		const errors: Error[] = [];
		// Bounds the whole shutdown, its waits for the event queue and the aborted turn included.
		const deadline = shutdownDeadline(session);
		const attempt = async (component: string, cleanup: () => void | Promise<void>) => {
			try {
				const unsettled = await deadline.run(component, cleanup);
				if (unsettled) errors.push(new Error(component, { cause: unsettled }));
			} catch (cause) {
				if (cause instanceof AggregateError)
					errors.push(...cause.errors.map((error) => new Error(component, { cause: error })));
				else errors.push(new Error(component, { cause }));
			}
		};
		await attempt("lifetime", () => {
			// Record this session's own terminal request before notifying its subscribers.
			closure.quitting = event.reason === "quit";
			abortSessionWork(session, closure.quitting);
		});
		await attempt("event subscriptions", () => cancelSessionSubscriptions(session));
		await attempt("shell abort", () => abortBash.call(session));
		await attempt("abort", () => {
			// A host quitting on the user's behalf must hold queued notices before aborting so they can be saved.
			// A direct SDK dispose still leaves the caller's abort policy alone.
			if (request?.reason === "quit") pauseQueuedMessages.call(session);
			return abortCurrentGeneration.call(session);
		});
		// Once disposal moves past the abort step (including when the shutdown deadline expires before a long abort
		// grace, or when nested/codemode tools armed grace timers under custom signals), unref every grace timer owned
		// by this session so dispose() never leaves a timer holding the process open.
		releaseToolAbortGraceTimers(session);
		await attempt("reload rollback", () => drainSessionReload(session));
		await attempt("tasks", () => session.closeSessionTasks());
		await attempt("summary", () => session.abortSessionSummary());
		if (handoff) {
			await attempt("peer work", () => drainSessionWork(session, true, true));
			await attempt("retired authority", () => session._extensionRunner.revokeAuthority());
			await attempt("retired presentation", () => session._extensionRunner.detachPresentation());
			// The successor binds as soon as retirement resolves, so host UI owned by this
			// session must be reset now; a later reset would clear the successor's UI.
			await attempt("host subscriptions", () => beforeInvalidate?.());
			if (errors.length)
				rejectRetired(
					Object.assign(new AggregateError(errors, "Session retirement failed"), { code: "ShutdownFailed" }),
				);
			else resolveRetired();
		}
		await attempt("active work", () => drainSessionWork(session));
		await attempt("detached calls", () => releaseDetachedCallHolds(session));
		await attempt("events", async () => {
			await session._agentEventQueue.catch(() => {});
			await flushTurnWriteHold(session);
			const failures = shutdownEventFailures.get(session);
			if (failures?.length) throw new AggregateError(failures, "Session event callbacks failed");
		});
		await attempt("extensions", () =>
			untilShutdownHandlerDeadline(
				session,
				event.reason === "quit",
				emitSessionShutdownEvent(session._extensionRunner, event),
			),
		);
		await attempt("directory checks", () => drainWindowsDirectorySecurityReads(sessionLifetime(session)));
		await attempt("messages", () => prepareProtectedStreamingCustomMessagesForDisposal(session));
		await attempt("shell persistence", async () => await session._flushPendingBashMessages());
		await attempt("shell startup files", () => disposeShellStartupFiles(session));
		await attempt("settings", async () => {
			await session.settingsManager.flush();
			assertSettingsWrites(session);
		});
		// A module an extension imported after it started stores its transform after the import settled. The writes
		// this session's work started finish before dispose() resolves; one still running after a few seconds is left
		// to finish on its own, as other sessions' writes always are.
		await attempt("extension transpile cache", async () => {
			const unfinished = await transpileCacheWritesSettled(session, TRANSPILE_CACHE_WRITE_WAIT_MS);
			if (unfinished > 0) await reportDebugAsync("engine", "transpile-cache-writes-unfinished", { unfinished });
		});
		if (ownedSettingsManagers.get(session.settingsManager) === session)
			ownedSettingsManagers.delete(session.settingsManager);
		if (!handoff) await attempt("host subscriptions", () => beforeInvalidate?.());
		await attempt("generation", () => session._extensionRunner.invalidate(STALE_EXTENSION_CONTEXT_MESSAGE));
		await attempt("subscriptions", async () => {
			session._disconnectFromAgent();
			session._eventListeners = [];
		});
		// Empty stored IDs have no provider cache key; empty-key cleanup would close other sessions' caches.
		if (session.sessionId !== "") await attempt("provider", () => cleanupSessionResources(session.sessionId));
		// #6128: a closed session no longer saves display records, and the ones it started finish while it is still
		// marked open, so nothing it began writes to a store its caller may remove once dispose() resolves.
		await attempt("notice lines", () => chatRecordSavesSettled(session));
		// The pre-0.11 snapshot cleanup writes to the session store, so it stops before the store closes.
		await attempt("legacy snapshot sweep", () => cancelPendingLegacySweep(session));
		await attempt("subagent child records", () => sealBuiltinChildRecordWriter(session));
		await attempt("storage", async () => {
			session._tempStorageLease?.release();
			session._tempStorageLease = undefined;
			const releaseOpenMarker = session._sessionOpenMarker;
			session._sessionOpenMarker = undefined;
			// Before the session store closes: a store keeps the mark in its own tables (#4971).
			await releaseOpenMarker?.();
		});
		await attempt("session store", async () => {
			const store = ownedSessionStores.get(session);
			ownedSessionStores.delete(session);
			await store?.close();
		});
		const permit = ownedSessionPermits.get(session);
		ownedSessionPermits.delete(session);
		if (!errors.length) await attempt("admission", () => permit?.());
		deadline.clear();
		if (errors.length)
			throw Object.assign(new AggregateError(errors, "Session shutdown failed"), { code: "ShutdownFailed" });
	});
	const closure = { promise: closing, reason, quitting: false };
	sessionClosures.set(session, closure);
	if (handoff) {
		sessionRetirements.set(session, retirement);
		void closing.catch(() => {});
	}
	session._extensionRunner.sealHostInput();
	return handoff ? retirement : closing;
}

export function dispose(this: AgentSession): Promise<void> {
	return closeAgentSession(this);
}

// =========================================================================
// Read-only State Access
// =========================================================================

/** Full agent state */

export const agentSessionEventsMethods = {
	_close(this: AgentSession, event: SessionShutdownEvent, beforeInvalidate?: () => void) {
		return closeAgentSession(this, event, beforeInvalidate);
	},
	_emit,
	_emitQueueUpdate,
	_handleAgentEvent,
	_createRetryPromiseForAgentEnd,
	_findLastAssistantInMessages,
	_processAgentEvent,
	_applyInterruptAbortMessage,
	_applyProviderErrorGuidance,
	_resolveRetry,
	_getUserMessageText,
	_findLastAssistantMessage,
	_replaceMessageInPlace,
	_emitExtensionEvent,
	subscribe,
	_disconnectFromAgent,
	dispose,
};
