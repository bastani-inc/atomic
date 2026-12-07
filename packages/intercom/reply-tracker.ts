import type { ExtensionContext, SessionEntry } from "@bastani/atomic";
import { IncrementalBranchState, type TrackedBranchSession } from "./branch-tracker.js";
import { isMessage, isSessionInfo } from "./broker/client-message-validation.js";
import { INTERCOM_SESSION_IDENTITY_ENTRY } from "./session-identity.js";
import type { Message, SessionInfo } from "./types.js";
import { resolveSessionTarget, sessionTargetFailureReason } from "./session-target.js";

/**
 * #6168: custom session entry recording that this session closed an ask it was sent without replying, because no reply
 * could reach its sender any more. Data: {@link ClosedInboundAsk}.
 */
export const INTERCOM_ASK_CLOSED_ENTRY = "intercom_ask_closed";

/** Several asks closed at once, for one reason: one entry instead of one per ask (a restart can close many). */
export interface ClosedInboundAsks {
  readonly messageIds: readonly string[];
  readonly reason: ClosedInboundAsk["reason"];
}

/** The ids an `intercom_ask_closed` entry closes: one ask's, or several asks'. */
export function closedAskIds(data: unknown): string[] {
  const closed = data as { messageId?: unknown; messageIds?: unknown } | undefined;
  return [
    ...(typeof closed?.messageId === "string" ? [closed.messageId] : []),
    ...(Array.isArray(closed?.messageIds) ? closed.messageIds.filter((id): id is string => typeof id === "string") : []),
  ];
}

export interface ClosedInboundAsk {
  readonly messageId: string;
  /**
   * `sender-ended`: its sender, a subagent of this session, has ended; `route-expired`: Intercom refuses every reply to it;
   * `closed`: this session chose to close it without a reply.
   */
  readonly reason: "sender-ended" | "route-expired" | "closed";
}

export interface IntercomContext {
  from: SessionInfo;
  message: Message;
  receivedAt: number;
}

export class ReplyTracker {
  private readonly pendingAsks = new Map<string, IntercomContext>();
  private readonly pendingTurnContexts: IntercomContext[] = [];
  private currentTurnContext: IntercomContext | null = null;
  private turnContextAdmitted = false;

  recordIncomingMessage(from: SessionInfo, message: Message, receivedAt = Date.now()): IntercomContext {
    const context = { from, message, receivedAt };
    if (message.expectsReply) {
      this.pendingAsks.set(message.id, context);
    }
    return context;
  }

  queueTurnContext(context: IntercomContext): void {
    this.pendingTurnContexts.push(context);
  }

  forgetIncomingMessage(context: IntercomContext): void {
    if (this.pendingAsks.get(context.message.id) === context) this.pendingAsks.delete(context.message.id);
    for (let index = this.pendingTurnContexts.length - 1; index >= 0; index -= 1) {
      if (this.pendingTurnContexts[index] === context) this.pendingTurnContexts.splice(index, 1);
    }
    if (this.currentTurnContext === context) this.currentTurnContext = null;
  }

  /**
   * A turn starting binds nothing: a queued context's message may not be visible to the model yet
   * (a followUp waiting behind a tool call, or a continuation with no new input), so only
   * `admitTurnMessage` makes it the reply target.
   */
  beginTurn(): void {
    this.turnContextAdmitted = false;
  }

  /**
   * An inbound message entered this turn's model context, so the model has seen it and it leaves
   * the queue. Steer, followUp, and interrupt deliveries reach turns out of arrival order, so the
   * first admitted message with a queued context becomes the turn's reply target; later messages
   * admitted in the same turn (followUpMode "all") stay eligible for the implicit fallback.
   */
  admitTurnMessage(messageId: string): void {
    if (this.currentTurnContext?.message.id === messageId) {
      this.turnContextAdmitted = true;
      return;
    }
    const index = this.pendingTurnContexts.findIndex((context) => context.message.id === messageId);
    if (index < 0) return;
    const [admitted] = this.pendingTurnContexts.splice(index, 1);
    if (this.turnContextAdmitted) return;
    this.currentTurnContext = admitted!;
    this.turnContextAdmitted = true;
  }

  endTurn(): void {
    this.currentTurnContext = null;
  }

  /**
   * A cancelled turn that produced nothing could not have replied. Its message is already in the
   * model's context and will not be admitted again, so it stays the target for the next turn.
   */
  restoreTurnContext(): void {
    this.turnContextAdmitted = false;
  }

  reset(): void {
    this.pendingAsks.clear();
    this.pendingTurnContexts.length = 0;
    this.currentTurnContext = null;
  }

	/** An ask has no expiry (#4751): it can be answered until it is replied to. */
	resolveReplyTarget(options: { to?: string; replyTo?: string }): IntercomContext {
		if (options.replyTo !== undefined) {
			const contexts = new Map(this.pendingAsks);
			if (this.currentTurnContext && !this.currentTurnContext.message.expectsReply) {
				contexts.set(this.currentTurnContext.message.id, this.currentTurnContext);
			}
			const resolution = resolveSessionTarget(Array.from(contexts.keys(), (id) => ({ id })), options.replyTo);
			if (resolution.kind === "ambiguous_id_prefix" || resolution.kind === "ambiguous_name") {
				throw new Error(sessionTargetFailureReason(options.replyTo, resolution));
			}
			const exact = resolution.kind === "resolved" ? contexts.get(resolution.session.id) : undefined;
			if (!exact) throw new Error(`No reply context for "${options.replyTo}"`);
			if (options.to !== undefined) {
				const resolution = resolveSessionTarget([exact.from], options.to);
				if (resolution.kind !== "resolved") throw new Error(`Reply context "${options.replyTo}" is not from "${options.to}"`);
			}
			return exact;
		}
    if (options.to === undefined && this.currentTurnContext) {
      return this.currentTurnContext;
    }

    const pending = Array.from(this.pendingAsks.values());
    if (options.to !== undefined) {
      const senders = [...new Map(
        pending.map((context) => [context.from.id, context.from] as const),
      ).values()];
      const resolution = resolveSessionTarget(senders, options.to);
      if (resolution.kind !== "resolved") {
        if (resolution.kind === "not_found") {
          throw new Error(`No pending ask from "${options.to}"`);
        }
        throw new Error(sessionTargetFailureReason(options.to, resolution));
      }
      const matches = pending.filter(
        (context) => context.from.id === resolution.session.id,
      );
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) {
        throw new Error(`Multiple pending asks from "${options.to}"`);
      }
      throw new Error(`No pending ask from "${options.to}"`);
    }
    // An implicit reply may only answer an ask the model has seen; a queued context is not yet visible.
    const visible = pending.filter(
      (context) => !this.pendingTurnContexts.some((queued) => queued.message.id === context.message.id),
    );
    if (visible.length === 1) {
      return visible[0]!;
    }

    if (visible.length === 0) {
      throw new Error("No active intercom context to reply to");
    }

    throw new Error("Multiple pending asks — specify `to`");
  }

  markReplied(replyTo: string): void {
    this.pendingAsks.delete(replyTo);
    for (let index = this.pendingTurnContexts.length - 1; index >= 0; index -= 1) {
      if (this.pendingTurnContexts[index]?.message.id === replyTo) this.pendingTurnContexts.splice(index, 1);
    }
    if (this.currentTurnContext?.message.id === replyTo) {
      this.currentTurnContext = null;
    }
  }

  /** Remove every active ask/context whose message id is in `closed`, in time proportional to active items. */
  markRepliedAll(closed: ReadonlySet<string>): void {
    if (closed.size === 0) return;
    if (this.pendingAsks.size > 0) {
      for (const id of this.pendingAsks.keys()) {
        if (closed.has(id)) this.pendingAsks.delete(id);
      }
    }
    for (let index = this.pendingTurnContexts.length - 1; index >= 0; index -= 1) {
      if (closed.has(this.pendingTurnContexts[index]!.message.id)) this.pendingTurnContexts.splice(index, 1);
    }
    if (this.currentTurnContext !== null && closed.has(this.currentTurnContext.message.id)) {
      this.currentTurnContext = null;
    }
  }

  listPending(): IntercomContext[] {
    return Array.from(this.pendingAsks.values()).sort((a, b) => a.receivedAt - b.receivedAt);
  }
}

interface PendingInboundAsksState {
  registered: boolean;
  hasAnyAsk: boolean;
  readonly openAsks: Map<string, IntercomContext>;
  readonly answered: Set<string>;
  readonly closed: Set<string>;
}

function createPendingInboundAsksState(): PendingInboundAsksState {
  return {
    registered: false,
    hasAnyAsk: false,
    openAsks: new Map(),
    answered: new Set(),
    closed: new Set(),
  };
}

function applyPendingInboundAskEntry(
  state: PendingInboundAsksState,
  entry: SessionEntry,
  sessionId: string | undefined,
): void {
  if (entry.type === "custom" && entry.customType === INTERCOM_ASK_CLOSED_ENTRY) {
    for (const messageId of closedAskIds(entry.data)) {
      state.closed.add(messageId);
      state.openAsks.delete(messageId);
    }
    return;
  }
  if (!state.registered) {
    state.registered = entry.type === "custom" && entry.customType === INTERCOM_SESSION_IDENTITY_ENTRY &&
      (entry.data as { sessionId?: unknown } | undefined)?.sessionId === sessionId;
    return;
  }
  if (entry.type === "custom_message" && entry.customType === "intercom_message") {
    const details = entry.details as { from?: unknown; message?: unknown } | undefined;
    if (!isSessionInfo(details?.from) || !isMessage(details.message) || details.message.expectsReply !== true) return;
    if ((details as { historyOnly?: unknown }).historyOnly === true) return;
    state.hasAnyAsk = true;
    const id = details.message.id;
    if (!state.answered.has(id) && !state.closed.has(id)) {
      state.openAsks.set(id, {
        from: details.from,
        message: details.message,
        receivedAt: Date.parse(entry.timestamp) || Date.now(),
      });
    }
  } else if (entry.type === "custom" && entry.customType === "intercom_sent") {
    const replyTo = (entry.data as { message?: { replyTo?: unknown } } | undefined)?.message?.replyTo;
    if (typeof replyTo === "string") {
      state.answered.add(replyTo);
      state.openAsks.delete(replyTo);
    }
  }
}

/**
 * #4751: after a restart, the asks this session was sent and has not answered can still be answered. Their cards are
 * on the branch; a reply this session sent (`intercom_sent` with `replyTo`) marks one answered. Only cards that arrived
 * after this session first registered with Intercom count: a fork inherits its parent's cards, not its asks.
 * `answeredOutsideWindow` names the asks answered in entries a resumed window left out (#6168); it is read only when
 * the branch holds an ask.
 */
export function restorePendingInboundAsks(
  tracker: ReplyTracker,
  entries: Iterable<SessionEntry>,
  sessionId: string,
  answeredOutsideWindow: () => Iterable<string> | undefined = () => undefined,
): void {
  const state = createPendingInboundAsksState();
  for (const entry of entries) applyPendingInboundAskEntry(state, entry, sessionId);
  if (state.hasAnyAsk) {
    for (const id of answeredOutsideWindow() ?? []) {
      state.answered.add(id);
      state.openAsks.delete(id);
    }
  }
  for (const context of state.openAsks.values()) {
    tracker.recordIncomingMessage(context.from, context.message, context.receivedAt);
  }
  // A tracker that already held an ask this session closed since lets it go.
  tracker.markRepliedAll(state.closed);
}

/** What {@link PendingInboundAsks} reads of a session manager. */
export type PendingInboundAsksSession = TrackedBranchSession &
  Pick<ExtensionContext["sessionManager"], "getSessionId"> &
  Partial<Pick<ExtensionContext["sessionManager"], "getSessionRecoveryState">>;

/**
 * Incremental form of {@link restorePendingInboundAsks} that follows a session's active branch across turns instead
 * of re-scanning the entire branch on every `turn_start`.
 */
export class PendingInboundAsks {
  private readonly branch = new IncrementalBranchState<PendingInboundAsksState>(
    createPendingInboundAsksState,
    applyPendingInboundAskEntry,
  );

  reset(): void {
    this.branch.reset();
  }

  restore(
    tracker: ReplyTracker,
    session: PendingInboundAsksSession,
    answeredOutsideWindow: () => Iterable<string> | undefined = () =>
      session.getSessionRecoveryState?.().answeredInboundIds,
  ): void {
    const state = this.branch.read(session);
    if (state.openAsks.size > 0) {
      const outside = answeredOutsideWindow();
      const outsideAnswered = outside === undefined ? undefined : new Set(outside);
      for (const [id, context] of state.openAsks) {
        if (outsideAnswered?.has(id)) continue;
        tracker.recordIncomingMessage(context.from, context.message, context.receivedAt);
      }
    }
    tracker.markRepliedAll(state.closed);
  }
}
