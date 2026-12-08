import { reportOwnedIntercomDiagnostic } from "./diagnostics.js";
import type { ExtensionAPI, ExtensionContext } from "@bastani/atomic";
import type { IntercomClient } from "./broker/client.js";
import type { IntercomConfig } from "./config.js";
import { watchExtensionContextQuit } from "./context-quit.js";
import { buildPresenceIdentity } from "./intercom-utils.js";
import type { InboundIdleQueue } from "./inbound-idle-queue.js";
import type { ReplyTracker } from "./reply-tracker.js";

interface LifecycleDeps {
  config: IntercomConfig;
  /** Whether this session is saved and can be resumed, so its asks stay pending while it is away (#4751). */
  sessionResumable?(): boolean;
  client(): IntercomClient | null;
  setClient(client: IntercomClient | null): void;
  setShuttingDown(value: boolean): void;
  setDisposed(value: boolean): void;
  setRuntimeStarted(value: boolean): void;
  incrementRuntimeGeneration(): number;
  resetReconnectAttempt(): void;
  clearReconnectTimer(): void;
  /**
   * #4727: cancel the broker starts this session began and any it would begin until the next session starts; resolves
   * once those in flight have settled, a launched broker having finished starting or been stopped.
   */
  abortBrokerStarts?(): Promise<void>;
  setRuntimeContext(ctx: ExtensionContext | null): void | Promise<void>;
  setCurrentSessionId(id: string | null): void;
  setCurrentModel(model: string): void;
  setSessionStartedAt(value: number | null): void;
  setAgentRunning(value: boolean): void;
  activeTools: Map<string, string>;
  getLiveContext(ctx?: ExtensionContext | null, generation?: number): ExtensionContext | null;
  rejectReplyWaiter(error: Error): void;
  releaseRunningReplyWaits?(error: Error): void;
  replyTracker: ReplyTracker | (() => ReplyTracker);
  bindReplyTracker?(ctx: ExtensionContext): void;
  pendingIdleMessages: InboundIdleQueue;
  clearInboundFlushTimer(): void;
  scheduleInboundFlush(delayMs?: number): void;
  syncPresenceStatus(): void;
  syncPresenceIdentity(sessionId: string): void;
  currentStatus(): string;
  restoreIntercomSessionIdEnv?(): void;
}

export function registerIntercomLifecycle(atomic: ExtensionAPI, deps: LifecycleDeps): void {
  const activeReplyTracker = (): ReplyTracker =>
    typeof deps.replyTracker === "function" ? deps.replyTracker() : deps.replyTracker;
  let hasActiveSession = false;
  /** Stops listening for the session's quit; set while a session is active. */
  let stopWatchingQuit: (() => void) | undefined;

  async function cleanupRuntime(reason: string): Promise<void> {
    deps.setRuntimeStarted(false);
    deps.setShuttingDown(true);
    deps.setDisposed(true);
    deps.incrementRuntimeGeneration();
    deps.clearReconnectTimer();
    const brokerStarts = deps.abortBrokerStarts?.();
    if (deps.releaseRunningReplyWaits !== undefined) deps.releaseRunningReplyWaits(new Error(reason));
    else deps.rejectReplyWaiter(new Error(reason));
    activeReplyTracker().reset();
    deps.pendingIdleMessages.clear();
    deps.clearInboundFlushTimer();
    deps.setAgentRunning(false);
    deps.activeTools.clear();
    const activeClient = deps.client();
    deps.setClient(null);
    if (activeClient) {
      try {
        await activeClient.disconnect({ resumable: deps.sessionResumable?.() === true });
      } catch (error) {
        if (!reportOwnedIntercomDiagnostic()) console.error(`Intercom failed to disconnect during ${reason.toLowerCase()}; continuing cleanup:`, error);
      }
    }
    // A broker this session already launched is waited for, so it never writes into the agent directory afterwards.
    await brokerStarts;
    deps.restoreIntercomSessionIdEnv?.();
    await deps.setRuntimeContext(null);
    deps.setCurrentSessionId(null);
    deps.setSessionStartedAt(null);
  }

  /**
   * As the session's quit begins, before it closes its tasks, the broker hears that the session confirms no more saves:
   * a sender waiting on one, such as the session's own subagent asking it something, hears at once instead of after the
   * whole wait. The connection stays for the session's shutdown handlers.
   */
  function announceLeavingWhenSessionQuits(ctx: ExtensionContext): void {
    stopWatchingQuit?.();
    stopWatchingQuit = undefined;
    let watching = true;
    const stop = watchExtensionContextQuit(ctx, () => {
      watching = false;
      stopWatchingQuit = undefined;
      if (hasActiveSession) deps.client()?.announceLeaving?.();
    });
    // A host from before this watch doesn't offer it: its senders keep the whole wait, as before.
    if (watching) stopWatchingQuit = stop;
  }

  atomic.on("session_start", async (_event, ctx) => {
    if (hasActiveSession) await cleanupRuntime("Session replaced");
    hasActiveSession = true;
    deps.setShuttingDown(false);
    deps.setDisposed(false);
    deps.setRuntimeStarted(true);
    deps.incrementRuntimeGeneration();
    deps.resetReconnectAttempt();
    deps.clearReconnectTimer();
    deps.setCurrentSessionId(ctx.sessionManager.getSessionId());
    deps.setCurrentModel(ctx.model?.id ?? "unknown");
    deps.setSessionStartedAt(Date.now());
    deps.setAgentRunning(false);
    deps.activeTools.clear();
    await deps.setRuntimeContext(ctx);
    deps.bindReplyTracker?.(ctx);
    announceLeavingWhenSessionQuits(ctx);
  });

  atomic.on("session_shutdown", async () => {
    stopWatchingQuit?.();
    stopWatchingQuit = undefined;
    if (!hasActiveSession) return;
    hasActiveSession = false;
    await cleanupRuntime("Session shutting down");
  });

  atomic.on("turn_end", (event) => {
    if (!deps.getLiveContext()) return;
    const message = (event as { message?: { role?: string; stopReason?: string; content?: unknown[] } }).message;
    const cancelledBeforeReply = message?.role === "assistant" && message.stopReason === "aborted" && message.content?.length === 0;
    if (cancelledBeforeReply) activeReplyTracker().restoreTurnContext();
    else activeReplyTracker().endTurn();
    // Preserve the normal grace period so a same-tick terminal barrier can
    // claim accepted child messages before idle delivery releases ownership.
    deps.scheduleInboundFlush();
  });
  atomic.on("agent_start", () => {
    if (!deps.getLiveContext()) return;
    deps.setAgentRunning(true);
    deps.activeTools.clear();
    deps.syncPresenceStatus();
  });
  atomic.on("tool_execution_start", (event) => {
    if (!deps.getLiveContext()) return;
    deps.activeTools.set(event.toolCallId, event.toolName);
    deps.syncPresenceStatus();
  });
  atomic.on("tool_execution_end", (event) => {
    if (!deps.getLiveContext()) return;
    deps.activeTools.delete(event.toolCallId);
    deps.syncPresenceStatus();
  });
  atomic.on("agent_end", () => {
    if (!deps.getLiveContext()) return;
    deps.setAgentRunning(false);
    deps.activeTools.clear();
    deps.syncPresenceStatus();
    deps.scheduleInboundFlush();
  });
  atomic.on("turn_start", (_event, ctx) => {
    if (!deps.getLiveContext(ctx)) return;
    deps.bindReplyTracker?.(ctx);
    deps.setCurrentSessionId(ctx.sessionManager.getSessionId());
    deps.syncPresenceIdentity(ctx.sessionManager.getSessionId());
    activeReplyTracker().beginTurn();
  });
  // Bind the reply target when an inbound message enters the model's context, not when it
  // arrived: steer, followUp, and interrupt deliveries reach turns out of arrival order (#3921).
  // While the agent streams, the host shows the intercom card at admission and feeds the model
  // a hidden reconciliation that points back at that card's entry.
  atomic.on("message_start", (event, ctx) => {
    if (!deps.getLiveContext(ctx)) return;
    const id = admittedIntercomMessageId(event.message, ctx);
    if (id !== undefined) activeReplyTracker().admitTurnMessage(id);
  });
  atomic.on("model_select", (event, ctx) => {
    if (!deps.getLiveContext(ctx)) return;
    deps.setCurrentModel(event.model.id);
    const activeClient = deps.client();
    if (activeClient) {
      activeClient.updatePresence({
        ...buildPresenceIdentity(atomic, ctx.sessionManager.getSessionId()),
        model: event.model.id,
        status: deps.currentStatus(),
      });
    }
  });
}

const PROTECTED_RECONCILIATION_CUSTOM_TYPE = "atomic:protected-streaming-reconciliation";

function intercomMessageId(customType: unknown, details: unknown): string | undefined {
  if (customType !== "intercom_message" || details === null || typeof details !== "object") return undefined;
  const id = (details as { message?: { id?: unknown } }).message?.id;
  return typeof id === "string" ? id : undefined;
}

/** The intercom message a model-context message admits: the message itself, or the card a protected reconciliation points at. */
export function admittedIntercomMessageId(message: unknown, ctx: Pick<ExtensionContext, "sessionManager">): string | undefined {
  const custom = message as { role?: unknown; customType?: unknown; details?: { protectedReconciliationOf?: unknown } };
  if (custom?.role !== "custom") return undefined;
  if (custom.customType !== PROTECTED_RECONCILIATION_CUSTOM_TYPE) return intercomMessageId(custom.customType, custom.details);
  const intentEntryId = custom.details?.protectedReconciliationOf;
  if (typeof intentEntryId !== "string") return undefined;
  const session = ctx.sessionManager as Partial<Pick<ExtensionContext["sessionManager"], "getEntry" | "getEntries">> & {
    getHistoryWarning?: () => unknown;
  };
  const damaged = typeof session.getHistoryWarning === "function" && session.getHistoryWarning() !== undefined;
  const intent =
    !damaged && typeof session.getEntry === "function"
      ? session.getEntry(intentEntryId)
      : session.getEntries?.().find((entry) => entry.id === intentEntryId);
  return intent?.type === "custom_message" ? intercomMessageId(intent.customType, intent.details) : undefined;
}
