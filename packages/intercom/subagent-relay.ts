import { reportOwnedIntercomDiagnostic } from "./diagnostics.js";
import { isStaleExtensionContextError, type ExtensionAPI, type ExtensionContext } from "@bastani/atomic";
import { randomUUID } from "crypto";
import type { IntercomClient } from "./broker/client.js";
import type { SessionInfo, Message } from "./types.js";
import {
  SUBAGENT_CONTROL_INTERCOM_EVENT,
  SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT,
  SUBAGENT_RESULT_INTERCOM_EVENT,
  SUBAGENT_TERMINAL_ORDERING_BARRIER_EVENT,
  SUBAGENT_SUPERVISOR_AUTHORIZATION_EVENT,
  getErrorMessage,
  parseSubagentIntercomPayload,
  parseSubagentResultBarrier,
} from "./intercom-utils.js";
import { InMemoryDeliveredMessageCache } from "./broker/delivered-message-cache.js";
import { buildSendSignature } from "./broker/send-signature.js";
import { emitGlobalTerminalOrderingBarrier } from "./terminal-ordering-barrier.js";
import { outcomeUnknownResult, undeliveredText } from "./send-outcome-text.js";

interface SubagentRelayDeps {
  runtimeGeneration(): number;
  runtimeStarted(): boolean;
  runtimeContext(): ExtensionContext | null;
  getLiveContext(ctx?: ExtensionContext | null, generation?: number): ExtensionContext | null;
  currentSessionTargetMatches(to: string, resolvedTo?: string | null, activeClient?: IntercomClient): boolean;
  sendIncomingMessage(entry: { from: SessionInfo; message: Message; bodyText: string }, delivery: "trigger" | "followUp", generation?: number): unknown;
  ensureConnected(reason: "background"): Promise<IntercomClient>;
  /** #6980: `signal` is the launch's own cancellation; it ends the wait for the authorization at once. */
  authorizeSupervisorChild?(
    childName: string,
    signal?: AbortSignal,
  ): Promise<import("./broker/client.js").SupervisorAuthorization>;
  forgetSupervisedChildren?(childNames: readonly string[]): void;
  resolveSessionTarget(activeClient: IntercomClient, nameOrId: string): Promise<string | null>;
  homeGroup?(): string;
  /** Internal test seam for exercising authority pressure and storage failure. */
  localDeliveryAuthority?: Pick<InMemoryDeliveredMessageCache, "reserve" | "accept" | "forget">;
}

async function dispatchRelayFallback(
  atomic: ExtensionAPI,
  prefix: Array<{ customType: string; content: string; display: boolean; details?: unknown }>,
  terminalMessage: { customType: string; content: string; display: boolean; details?: unknown },
  stageAdmissionKey: string,
): Promise<void> {
  let delivered = 0;
  try {
    for (const message of prefix) {
      await atomic.sendMessage(message, { deliverAs: "steer" });
      delivered += 1;
    }
    await atomic.sendMessage(terminalMessage, { triggerTurn: true, stageAdmissionKey });
  } catch (error) {
    const failure = new Error(error instanceof Error ? error.message : String(error), { cause: error });
    Object.assign(failure, { terminalPreludeDelivered: delivered });
    throw failure;
  }
}

export function registerSubagentRelay(atomic: ExtensionAPI, deps: SubagentRelayDeps): void {
  const { getLiveContext, currentSessionTargetMatches, sendIncomingMessage, ensureConnected, resolveSessionTarget } = deps;
  const localDeliveries = deps.localDeliveryAuthority ?? new InMemoryDeliveredMessageCache();
  function deliverLocalSubagentRelayMessage(
    sender: "subagent-control" | "subagent-result",
    status: string,
    messageText: string,
    terminalBarrier?: { runId: string; terminalId?: string; sourceSessionTargets: string[] },
    requestId?: string,
  ): Promise<void> {
    const now = Date.now();
    const entry = {
      from: {
        id: sender, name: sender, cwd: deps.runtimeContext()?.cwd ?? process.cwd(),
        model: sender, pid: process.pid, startedAt: now, lastActivity: now, status, group: deps.homeGroup?.(),
      },
      message: { id: randomUUID(), timestamp: now, content: { text: messageText } },
      bodyText: messageText,
    };
    let dispatched = false;
    let completion: Promise<void> | undefined;
    if (terminalBarrier) {
      const payload = {
        ...terminalBarrier,
        terminalAt: now,
        source: "result-relay" as const,
        dispatch: (prefix: Array<{ customType: string; content: string; display: boolean; details?: unknown }>) => {
          dispatched = true;
          const terminalMessage = {
            customType: "intercom_message",
            content: `**📨 From ${sender}** (${entry.from.cwd})\n\n${messageText}`,
            display: true,
            details: entry,
          };
          const stageAdmissionKey = `intercom:${requestId ?? entry.message.id}`;
          if (typeof atomic.sendMessages === "function") {
            return atomic.sendMessages([...prefix, terminalMessage], { triggerTurn: true, stageAdmissionKey });
          }
          return dispatchRelayFallback(atomic, prefix, terminalMessage, stageAdmissionKey);
        },
      };
      Object.defineProperty(payload, "terminalOwner", { value: atomic });
      try {
        atomic.events.emit(SUBAGENT_TERMINAL_ORDERING_BARRIER_EVENT, payload);
      } catch (error) {
        if (!isStaleExtensionContextError(error) || dispatched) throw error;
      }
      emitGlobalTerminalOrderingBarrier(payload);
      completion = (payload as typeof payload & { completion?: Promise<void> }).completion;
    }
    if (completion) return completion;
    if (!dispatched) return Promise.resolve(sendIncomingMessage(entry, "trigger")).then(() => {});
    return Promise.resolve();
  }
  async function recordSubagentDeliveryError(
    entryType: string, to: string, message: string, error: Parameters<typeof getErrorMessage>[0],
  ): Promise<void> {
    await atomic.appendEntry(entryType, {
      to,
      message,
      error: getErrorMessage(error),
      timestamp: Date.now(),
    });
  }
  async function recordSubagentDeliveryErrorSafely(
    entryType: string, to: string, message: string, error: Parameters<typeof getErrorMessage>[0],
  ): Promise<void> {
    try {
      await recordSubagentDeliveryError(entryType, to, message, error);
    } catch (recordError) {
      if (!reportOwnedIntercomDiagnostic()) console.error("Failed to record local subagent relay error:", recordError);
    }
  }
  function emitResultDelivery(requestId: string | undefined, delivered: boolean, error?: unknown, unconfirmed = false): void {
    if (!requestId) return;
    try {
      atomic.events.emit(SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT, {
        requestId,
        delivered,
        ...(error ? { error: getErrorMessage(error) } : {}),
        ...(unconfirmed ? { unconfirmed: true } : {}),
      });
    } catch (emitError) {
      if (!isStaleExtensionContextError(emitError)) throw emitError;
      // Delivery acknowledgements are best effort after a runtime replacement.
    }
  }
  /** `unconfirmed` marks a failure after the message may have reached the broker, so it may still arrive. */
  function acknowledgeResult(options: { acknowledge?: boolean }, requestId: string | undefined, delivered: boolean, error?: unknown, unconfirmed = false): void {
    if (options.acknowledge) emitResultDelivery(requestId, delivered, error, unconfirmed);
  }
  async function deliverLocal(
    parsed: ReturnType<typeof parseSubagentIntercomPayload> & {},
    options: { sender: "subagent-control" | "subagent-result"; status: string; errorEntryType: string; acknowledge?: boolean; terminalBarrier?: { runId: string; terminalId?: string; sourceSessionTargets: string[] } },
  ): Promise<void> {
    try {
      const signature = JSON.stringify({
        sender: options.sender,
        send: buildSendSignature(parsed.to, { text: parsed.message }),
      });
      if (!parsed.requestId) {
        await deliverLocalSubagentRelayMessage(
          options.sender,
          options.status,
          parsed.message,
          options.terminalBarrier,
        );
        acknowledgeResult(options, parsed.requestId, true);
        return;
      }

      const reservation = localDeliveries.reserve(parsed.requestId, signature);
      if (reservation === "match") {
        acknowledgeResult(options, parsed.requestId, true);
        return;
      }
      if (reservation !== "recorded") {
        const reason = reservation === "conflict"
          ? `Intercom message ID '${parsed.requestId}' was already delivered with a different sender, target, or payload`
          : reservation === "capacity"
            ? "Local Intercom delivery authority is at capacity; refusing delivery"
            : reservation === "uncertain"
              ? `Intercom message ID '${parsed.requestId}' has uncertain local delivery state; refusing replay`
              : "Local Intercom delivery authority is invalid; refusing delivery";
        throw new Error(reason);
      }
      if (parsed.claimDelivery?.() === false) {
        // The sender already returned this result inline; delivering it too would duplicate it (#5018).
        localDeliveries.forget(parsed.requestId, signature);
        acknowledgeResult(options, parsed.requestId, false);
        return;
      }

      try {
        await deliverLocalSubagentRelayMessage(
          options.sender,
          options.status,
          parsed.message,
          options.terminalBarrier,
          parsed.requestId,
        );
      } catch (error) {
        localDeliveries.forget(parsed.requestId, signature);
        throw error;
      }

      const accepted = localDeliveries.accept(parsed.requestId, signature);
      if (accepted !== "accepted") {
        throw new Error(`Local Intercom delivery authority could not accept message '${parsed.requestId}'; refusing acknowledgement`);
      }
      acknowledgeResult(options, parsed.requestId, true);
    } catch (error) {
      const recorded = recordSubagentDeliveryErrorSafely(options.errorEntryType, parsed.to, parsed.message, error);
      try {
        acknowledgeResult(options, parsed.requestId, false, error);
      } catch (ackError) {
        if (!reportOwnedIntercomDiagnostic()) console.error("Failed to acknowledge local subagent relay error:", ackError);
      }
      await recorded;
    }
  }
  function relaySubagentIntercomPayload(payload: unknown, options: {
    sender: "subagent-control" | "subagent-result";
    status: string;
    errorEntryType: string;
    acknowledge?: boolean;
  }): void {
    const parsed = parseSubagentIntercomPayload(payload);
    if (!parsed) return;
    const terminalBarrier = options.sender === "subagent-result" ? parseSubagentResultBarrier(payload) ?? undefined : undefined;

    const relayGeneration = deps.runtimeGeneration();
    void (async () => {
      const runtimeLive = () => Boolean(getLiveContext(deps.runtimeContext(), relayGeneration));
      const relayStillLive = () => !deps.runtimeStarted() || runtimeLive();
      if (!relayStillLive()) {
        acknowledgeResult(options, parsed.requestId, false);
        return;
      }
      if (currentSessionTargetMatches(parsed.to)) {
        await deliverLocal(parsed, { ...options, terminalBarrier });
        return;
      }
      if (!deps.runtimeStarted()) {
        // The runtime never initialized for this session (no session_start
        // reached the extension and no lifecycle context was available), so a
        // broker connection attempt can only fail. Acknowledge the message as
        // undelivered without recording a misleading connection error entry;
        // callers treat an undelivered ack as their inline-result fallback.
        acknowledgeResult(options, parsed.requestId, false, new Error("Intercom runtime not initialized"));
        return;
      }

      let activeClient: IntercomClient;
      let target: string;
      try {
        activeClient = await ensureConnected("background");
        target = await resolveSessionTarget(activeClient, parsed.to) ?? parsed.to;
      } catch (error) {
        if (!relayStillLive()) {
          acknowledgeResult(options, parsed.requestId, false, error);
          return;
        }
        await recordSubagentDeliveryErrorSafely(options.errorEntryType, parsed.to, parsed.message, error);
        acknowledgeResult(options, parsed.requestId, false, error);
        return;
      }

      if (!relayStillLive()) {
        acknowledgeResult(options, parsed.requestId, false);
        return;
      }
      if (currentSessionTargetMatches(parsed.to, target, activeClient)) {
        await deliverLocal(parsed, { ...options, terminalBarrier });
        return;
      }

      if (parsed.claimDelivery?.() === false) {
        acknowledgeResult(options, parsed.requestId, false);
        return;
      }
      try {
        const result = await activeClient.send(target, {
          text: parsed.message,
          ...(parsed.requestId ? { messageId: parsed.requestId } : {}),
        });
        if (!relayStillLive()) {
          acknowledgeResult(options, parsed.requestId, result.delivered, undefined, outcomeUnknownResult(result));
          return;
        }
        if (!result.delivered) {
          // A send whose outcome is unknown may have reached its recipient: acknowledged unconfirmed, so its caller
          // does not also return the result inline.
          const unknown = outcomeUnknownResult(result);
          const reason = result.reason ?? "Session may not exist or has disconnected.";
          const error = new Error(unknown ? undeliveredText("Message", parsed.to, reason, true) : reason);
          await recordSubagentDeliveryErrorSafely(options.errorEntryType, parsed.to, parsed.message, error);
          acknowledgeResult(options, parsed.requestId, false, error, unknown);
          return;
        }
        acknowledgeResult(options, parsed.requestId, true);
      } catch (error) {
        if (!relayStillLive()) {
          acknowledgeResult(options, parsed.requestId, false, error, true);
          return;
        }
        await recordSubagentDeliveryErrorSafely(options.errorEntryType, parsed.to, parsed.message, error);
        acknowledgeResult(options, parsed.requestId, false, error, true);
      }
    })().catch((error) => {
      if (!isStaleExtensionContextError(error)) {
        if (!reportOwnedIntercomDiagnostic()) console.error("Subagent intercom relay failed:", error);
      }
    });
  }
  atomic.events.on(SUBAGENT_SUPERVISOR_AUTHORIZATION_EVENT, (payload) => {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
    const request = payload as { childName?: unknown; signal?: unknown; completion?: Promise<unknown> };
    const childName = typeof request.childName === "string" ? request.childName.trim() : "";
    if (!childName || request.completion || !deps.authorizeSupervisorChild) return;
    request.completion = deps.authorizeSupervisorChild(
      childName,
      request.signal instanceof AbortSignal ? request.signal : undefined,
    );
  });
  atomic.events.on(SUBAGENT_CONTROL_INTERCOM_EVENT, (payload) => {
    relaySubagentIntercomPayload(payload, {
      sender: "subagent-control",
      status: "needs_attention",
      errorEntryType: "intercom_control_error",
    });
  });
  atomic.events.on(SUBAGENT_RESULT_INTERCOM_EVENT, (payload) => {
    const finished = parseSubagentResultBarrier(payload);
    if (finished) deps.forgetSupervisedChildren?.(finished.sourceSessionTargets);
    relaySubagentIntercomPayload(payload, {
      sender: "subagent-result",
      status: "result",
      errorEntryType: "intercom_result_error",
      acknowledge: true,
    });
  });
}
