import type { ExtensionAPI } from "@bastani/atomic";
import { InboundAdmissionRefusal } from "./inbound-delivery-failure.js";
import { type InboundMessageEntry, mayStartTurn, maySupplyReplyContext } from "./intercom-utils.js";
import type { IntercomContext } from "./reply-tracker.js";
import type { Message } from "./types.js";

/**
 * `trigger` steers (or starts a turn when idle); `triggerFollowUp` waits for the agent to stop (or starts a turn when
 * idle); `interrupt` cancels active work; `followUp` and `prelude` never start a turn by themselves.
 */
export type IncomingMessageDelivery = "trigger" | "triggerFollowUp" | "interrupt" | "followUp" | "prelude";
export type IncomingMessageSender = (
  entry: InboundMessageEntry,
  delivery: IncomingMessageDelivery,
  generation?: number,
  trackReplyContext?: boolean,
  turnContext?: IntercomContext,
) => Promise<void>;

/** Creates generation-safe Intercom delivery into the Atomic custom-message API. */
export function createIncomingMessageSender(input: {
  pi: Pick<ExtensionAPI, "sendMessage">;
  currentGeneration: () => number;
  canDeliver: (generation: number) => boolean;
  queueTurnContext: (context: IntercomContext) => void;
}): IncomingMessageSender {
  return (entry, requested, generation = input.currentGeneration(), trackReplyContext = true, turnContext) => {
    if (!input.canDeliver(generation)) {
      return Promise.reject(new InboundAdmissionRefusal("Intercom session retired before inbound delivery"));
    }
    // #3761: a history-only card is written without a turn and never becomes a reply target, whatever was requested.
    const startsTurn = requested === "trigger" || requested === "triggerFollowUp" || requested === "interrupt";
    const delivery = startsTurn && !mayStartTurn(entry) ? "prelude" : requested;
    if ((delivery === "trigger" || delivery === "triggerFollowUp" || delivery === "interrupt") && trackReplyContext && maySupplyReplyContext(entry)) {
      input.queueTurnContext(turnContext ?? { from: entry.from, message: entry.message, receivedAt: Date.now() });
    }
    const baseOptions = {
      stageAdmissionKey: `intercom:${entry.message.id}`,
      persistWhenStreaming: true,
    } as const;
    const options = delivery === "interrupt"
      ? { ...baseOptions, triggerTurn: true, deliverAs: "interrupt" } as const
      : delivery === "trigger"
      ? { ...baseOptions, triggerTurn: true } as const
      : delivery === "triggerFollowUp"
      ? { ...baseOptions, triggerTurn: true, deliverAs: "followUp" } as const
      : delivery === "followUp" ? { ...baseOptions, deliverAs: "followUp" } as const : baseOptions;
    return Promise.resolve(input.pi.sendMessage(buildIncomingCustomMessage(entry), options));
  };
}

export function framePendingStageTimestamp(timestamp: number): string {
	const date = new Date(timestamp);
	return Number.isNaN(date.getTime()) ? String(timestamp) : date.toISOString();
}

export function framePreStartPendingStageMessage(entry: InboundMessageEntry): InboundMessageEntry {
	return {
		...entry,
		receivedBeforeStart: true,
		bodyText: `**Messages received before you started**\n\nSent: ${framePendingStageTimestamp(entry.message.timestamp)}\n\n${entry.bodyText}`,
	};
}

export function isDeliveryFeedback(message: Message): boolean {
  return Boolean(message.replyTo) && message.replyError !== undefined;
}

/** Delivery feedback describes a past send, not the recipient's current activity. */
export function frameDeliveryFeedback(entry: InboundMessageEntry): InboundMessageEntry {
  return {
    ...entry,
    replyCommand: undefined,
    bodyText: `**Intercom delivery failed**\n\nSent: ${framePendingStageTimestamp(entry.message.timestamp)}\n\n${entry.bodyText}`,
  };
}

/** Supervisor notifications are send-time snapshots, even when delivery precedes completion. */
export function frameHistoricalSupervisorUpdate(entry: InboundMessageEntry): InboundMessageEntry {
	if (entry.channel !== "supervisor" || entry.message.expectsReply === true || entry.message.replyTo) return entry;
	return {
		...entry,
		bodyText: `**Historical supervisor update — snapshot at send time**\n\nSent: ${framePendingStageTimestamp(entry.message.timestamp)}\n\nThis is not current task status; a later correction or final result supersedes this update.\n\n${entry.bodyText}`,
	};
}

export function buildIncomingCustomMessage(entry: InboundMessageEntry) {
  const senderDisplay = entry.from.name || entry.from.id;
  // #7375: the hint stays as simple as one pending ask needs; the ask's ID is what replyTo takes when there are more.
  const askId = entry.replyCommand && entry.message.expectsReply
    ? `\nPending ask ID: ${entry.message.id} (pass it as replyTo when more than one ask is pending; to names a session, not an ask).`
    : "";
  const replyInstruction = entry.replyCommand ? `\n\nTo reply, use the intercom tool: ${entry.replyCommand}${askId}` : "";
  const opening = entry.heading ?? `**📨 From ${senderDisplay}** (${entry.from.cwd})`;
  return {
    customType: "intercom_message" as const,
    content: `${opening}${replyInstruction}\n\n${entry.bodyText}`,
    display: true as const,
    details: entry,
  };
}
