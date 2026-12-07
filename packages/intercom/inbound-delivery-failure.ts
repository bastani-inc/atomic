import type { IntercomClient } from "./broker/client.js";
import type { InboundMessageAdmission, InboundMessageReservation } from "./inbound-message-admission.js";
import type { InboundMessageEntry } from "./intercom-utils.js";
import type { IntercomContext, ReplyTracker } from "./reply-tracker.js";

/** Why a session refused an arriving message, in words that name only the recipient's state, so its sender may read them. */
export class InboundAdmissionRefusal extends Error {
  override readonly name = "InboundAdmissionRefusal";
}

/** What the sender reads for any other failure: its details can name local storage or host state, so they stay here. */
export const UNSPECIFIED_ADMISSION_FAILURE = "the recipient could not take the message";

function senderReason(failure: Error): string {
  return failure instanceof InboundAdmissionRefusal ? failure.message : UNSPECIFIED_ADMISSION_FAILURE;
}

/**
 * Sends an exact-thread tool error when destination-side admission fails, through the client that received the message
 * and only while the session that received it is still current.
 */
export async function sendInboundDeliveryFailure(
  entry: InboundMessageEntry,
  failure: Error,
  tracker: ReplyTracker,
  receivingClient: IntercomClient | null,
  currentClient: () => IntercomClient | null,
  isCurrent: () => boolean,
  prefix: string,
): Promise<boolean> {
  const client = receivingClient;
  if (client === null || currentClient() !== client || !client.isConnected() || !isCurrent()) return false;
  const actionable = `${prefix}: ${senderReason(failure)}`;
  try {
    const result = await client.send(entry.from.id, {
      text: actionable,
      replyTo: entry.message.id,
      replyError: actionable,
    });
    if (!result.delivered) return false;
    tracker.markReplied(entry.message.id);
    return true;
  } catch {
    return false;
  }
}

interface InboundDeliveryFailureInput {
  entry: InboundMessageEntry;
  admission: InboundMessageAdmission;
  reservation: InboundMessageReservation;
  tracker: ReplyTracker;
  replyContext: IntercomContext;
  /** The client the message arrived on; a failure reply goes out on it only. */
  receivingClient: IntercomClient | null;
  currentClient: () => IntercomClient | null;
  /** Whether the session generation that received the message is still the current one. */
  isCurrent: () => boolean;
  commit: () => void;
  failurePrefix?: string;
}

/** Builds the target-side rejection path for an arriving message the session could not admit. */
export function createInboundDeliveryFailureHandler(input: InboundDeliveryFailureInput): (error: unknown) => Promise<void> {
  let settlement: Promise<void> | undefined;
  return (error) => {
    settlement ??= settleInboundDeliveryFailure(input, error);
    return settlement;
  };
}

async function settleInboundDeliveryFailure(input: InboundDeliveryFailureInput, error: unknown): Promise<void> {
  const failure = error instanceof Error ? error : new Error(String(error));
  input.tracker.forgetIncomingMessage(input.replyContext);
  if (input.entry.message.expectsReply !== true) {
    input.admission.release(input.reservation, failure);
    return;
  }
  const delivered = await sendInboundDeliveryFailure(
    input.entry,
    failure,
    input.tracker,
    input.receivingClient,
    input.currentClient,
    input.isCurrent,
    input.failurePrefix ?? "Recipient could not admit intercom ask",
  );
  if (delivered) input.commit();
  else input.admission.release(input.reservation, failure);
}
