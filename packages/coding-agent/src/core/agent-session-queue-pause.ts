import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import { cancelActiveChildShellHolds, hasActiveChildShellHold, hasOpenRun } from "./agent-session-prompt.ts";
import { abortTurnRetries } from "./agent-session-retry.ts";
import { releaseTurnPause, settleTurnPause } from "./agent-session-turn-pause.ts";
import type { ClearedQueue, SessionAbortOptions } from "./agent-session-types.js";
import { cancelFirstPromptModel } from "./first-prompt-model.ts";
import { holdToolAbortGraceWhenObserved } from "./tools/tool-abort-grace.ts";

async function settlePauseAbortBoundaries(boundaries: readonly Promise<void>[]): Promise<void> {
	let throwFirstFailure: (() => never) | undefined;
	await Promise.all(
		boundaries.map(async (boundary) => {
			try {
				await boundary;
			} catch (error) {
				throwFirstFailure ??= () => {
					throw error;
				};
			}
		}),
	);
	throwFirstFailure?.();
}

/** Compose pause settlement without exposing an early rejection from one constituent. */
export function composePauseAbortBoundaries(
	boundaries: readonly (Promise<void> | undefined)[],
): Promise<void> | undefined {
	const pending = boundaries.filter((boundary): boundary is Promise<void> => boundary !== undefined);
	return pending.length === 0 ? undefined : settlePauseAbortBoundaries(pending);
}

/** Synchronously hold raw queue entries before pausing and aborting an active turn. */
export function pauseQueuedMessages(this: AgentSession): void {
	cancelActiveChildShellHolds(this);
	if (this._queuedMessagesPaused) return;
	this._queuedMessagesPaused = true;
	this._queuedMessagesPauseAbortBoundary = undefined;
	this._ensureActiveInterruptQueueHold();
}

/**
 * Pause the queue for good, for a host that takes no more turns, such as a print run whose prompts are done: what
 * arrives later is held for a resume of the session, and no resume of the pause, such as a heartbeat's, releases it.
 */
export function _sealQueuedMessages(this: AgentSession): void {
	this.pauseQueuedMessages();
	this._queuedMessagesSealed = true;
}

/** Release a pause hold without starting a turn; report whether raw work was released. */
export async function resumeQueuedMessages(this: AgentSession, beforeRelease?: () => void): Promise<boolean> {
	if (!this._queuedMessagesPaused || this._queuedMessagesSealed) return false;
	const abortBoundary = this._queuedMessagesPauseAbortBoundary;
	if (abortBoundary !== undefined) {
		try {
			await abortBoundary;
		} catch (error) {
			// Keep the hold closed across a failed abort. The rejecting explicit
			// resume observes that boundary and retires it so a later resume can retry.
			if (this._queuedMessagesPauseAbortBoundary === abortBoundary) {
				this._queuedMessagesPauseAbortBoundary = undefined;
			}
			throw error;
		}
	}
	if (this._pendingInterruptDeliveries > 0) await this._interruptDeliveryQueue;
	// An admitted-message recovery turn is a session-owned turn starter that begins
	// after the abort boundary settles. Releasing while it streams would let the
	// caller's follow-on prompt hit the streaming guard (issue #2362).
	const recoveryTurn = this._admittedRecoveryTurn;
	if (recoveryTurn !== undefined) await recoveryTurn;
	// A seal that came while this resume waited holds as well: nothing releases a sealed queue.
	if (!this._queuedMessagesPaused || this._queuedMessagesSealed) return false;
	beforeRelease?.();
	const hold = this._activeInterruptQueueHold;
	const released = hold !== undefined && (hold.steering.length > 0 || hold.followUp.length > 0);
	this._parentCommandTaskOwner?.clearHeartbeatState?.(this.sessionManager.getSessionId());
	this._queuedMessagesPaused = false;
	this._agentRunAbortRequested = false;
	this._queuedMessagesPauseAbortBoundary = undefined;
	this._restoreAndClearActiveInterruptQueueHold();
	return released;
}

/** Abort an ordinary turn and synchronously publish its pause-associated settlement boundary. */
export function abort(this: AgentSession, options?: SessionAbortOptions): Promise<void> {
	// Establish the hold before aborting, as the TUI does, so dispose can save a queued protected notice (#5166).
	if (options?.pauseQueuedMessages) this.pauseQueuedMessages();
	this._extensionRunner.cancelHostInput();
	return abortCurrentGeneration.call(this);
}

/**
 * Interrupt the current turn the way a user's Esc does in a chat of a subagent: the run ends, but nothing is sealed
 * or held, so the session stays open for its next message, which starts a turn as usual. Between two attempts of a
 * retry nothing streams, and the interrupt cancels the retry, as Esc does in the main chat.
 */
function interruptTurnInternal(this: AgentSession): Promise<void> {
	const holding = hasActiveChildShellHold(this);
	if (!this.isStreaming && !this.isRetrying) {
		if (!holding) return Promise.resolve();
		this._turnInterruptedByUser = true;
		this._awaitingMessageAfterInterrupt = false;
		cancelActiveChildShellHolds(this);
		return Promise.resolve();
	}
	this._turnInterruptedByUser = true;
	this._awaitingMessageAfterInterrupt = false;
	cancelActiveChildShellHolds(this);
	this._extensionRunner.cancelHostInput();
	abortTurnRetries.call(this);
	if (this._isPreparingRun === "custom" && !this.agent.state.isStreaming) this._abortPreparedRunAtStart = true;
	this.sessionManager.cancelAppendRecovery();
	this.agent.abort();
	return (async () => {
		await this.agent.waitForIdle();
		await this._agentEventQueue;
	})();
}

export function interruptTurn(this: AgentSession): Promise<void> {
	return holdToolAbortGraceWhenObserved(this, interruptTurnInternal.call(this));
}

/**
 * Pause the current turn the way Esc does in a chat of a subagent, as Esc pauses the main chat: the messages the user
 * typed that are still queued come back (for the chat's editor), the turn ends as {@link interruptTurn} ends it, and the
 * session waits. What else is queued or arrives, such as another agent's message, is held, as the main chat holds it
 * after Esc, so nothing restarts the paused turn. The user's next message releases the hold and starts the next turn,
 * with that message first.
 */
export function pauseTurn(this: AgentSession): Promise<ClearedQueue> {
	// A run is open while its turn streams, waits to retry, holds for exited child shells, or settles after it.
	const open = this.isStreaming || this.isRetrying || hasOpenRun(this) || hasActiveChildShellHold(this);
	cancelActiveChildShellHolds(this);
	const holds = !this._queuedMessagesPaused;
	// The hold comes first, as in the main chat, so a message the ending run would deliver stays queued.
	if (holds) this.pauseQueuedMessages();
	const taken = this.clearQueue({ preserveUnprotectedCustomMessages: true });
	if (!holds) {
		// Already held, by an earlier pause or a stop: that hold's release stands; only a running turn still ends.
		if (!this.isStreaming && !this.isRetrying) return Promise.resolve(taken);
		return holdToolAbortGraceWhenObserved(
			this,
			(async () => {
				await interruptTurnInternal.call(this);
				return taken;
			})(),
		);
	}
	const settled = Promise.withResolvers<void>();
	this._turnPause = settled;
	// A release waits until the ended run has stopped reading the queue, as a resume waits for an abort to settle.
	this._queuedMessagesPauseAbortBoundary = settled.promise;
	if (!open) {
		// No run to end: the session is paused as it stands, and the hold waits for the user's next message.
		settled.resolve();
		return Promise.resolve(taken);
	}
	this._turnInterruptedByUser = true;
	return holdToolAbortGraceWhenObserved(
		this,
		(async () => {
			await interruptTurnInternal.call(this);
			// A child's run settles in `settleSubagentMessages`; any other session's has once its turn ended.
			if (this._subagentMessageAdmission === undefined) settled.resolve();
			return taken;
		})(),
	);
}

/**
 * Continue a session {@link pauseTurn} paused, as the user's send does after Esc in the main chat: once the paused run has
 * settled, the hold is released without starting a turn, so the user's message sent next starts it and what was held
 * follows. Anything else, a plain `prompt()` included, waits in the hold while the session is paused.
 */
export async function resumeTurn(this: AgentSession): Promise<void> {
	await releaseTurnPause(this);
}

/** Internal teardown never redirects cancellation into a replacement generation. */
export function abortCurrentGeneration(this: AgentSession): Promise<void> {
	cancelFirstPromptModel(this);
	this._extensionRunner.cancelHostInput();
	// A stop outlasts a pause: the next message no longer releases what the pause held.
	settleTurnPause(this);
	this._turnPause = undefined;
	this._agentRunAbortRequested = true;
	this._cacheWarmer?.cancel();
	this._postCompactionContinuationToken += 1;
	if (this._subagentMessageAdmission) {
		// Cancellation is terminal for a child. Hold even deliveries whose
		// protocol-safe persistence is still pending so they cannot restart it.
		this._subagentMessageAdmission.seal();
		// Unlike a priority interrupt's native abort, an explicit stop must also
		// block deferred input from starting a turn after preflight or settlement.
		this.pauseQueuedMessages();
	}
	abortTurnRetries.call(this);
	this._compactionAbortController?.abort();
	this._autoCompactionAbortController?.abort();
	this._branchSummaryAbortController?.abort();
	this.sessionManager.cancelAppendRecovery();
	this.agent.abort();
	const manualCompaction = this._manualCompactionPromise;
	const automaticCompaction = this._autoCompactionCompletion;
	const branchSummary = this._branchSummaryCompletion;
	const boundary = (async () => {
		await this.agent.waitForIdle();
		await Promise.allSettled(
			[manualCompaction, automaticCompaction, branchSummary].filter((value) => value !== undefined),
		);
		await this._agentEventQueue;
	})();
	if (this._queuedMessagesPaused) {
		const tracked = composePauseAbortBoundaries([this._queuedMessagesPauseAbortBoundary, boundary]);
		if (tracked === undefined) return holdToolAbortGraceWhenObserved(this, boundary);
		this._queuedMessagesPauseAbortBoundary = tracked;
		void tracked.catch(() => {});
	}
	return holdToolAbortGraceWhenObserved(this, boundary);
}
