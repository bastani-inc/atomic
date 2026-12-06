import type net from "node:net";
import { terminalChildAskRefusal } from "../recipient-purpose.js";
import type { BrokerMessage } from "../types.js";
import { deliverAskFailure } from "./ask-failures.js";
import type { PendingQuestionIndex } from "./pending-question-index.js";
import type { BrokerConnectedSession } from "./send-handler.js";

/** Settle only questions already admitted to this exact execution's registration. */
export function failTerminalQuestions(
  target: BrokerConnectedSession,
  sessions: Map<string, BrokerConnectedSession>,
  pending: PendingQuestionIndex,
  write: (socket: net.Socket, message: BrokerMessage) => void,
): void {
  // #4751: an away asker's ask to it fails too, with a message held until the asker is back.
  const reason = terminalChildAskRefusal(target.info.name ?? target.info.id, target.terminalAt);
  pending.failDormantForTarget(target.info, reason, "terminal", target.registrationReturnAddress);
  for (const question of pending.takeForTarget(target.info.id)) {
    const asker = sessions.get(question.senderSessionId);
    if (!asker) continue;
    // #5004: held until the asker saved it, like a reply.
    deliverAskFailure({
      asker,
      question,
      from: target.info,
      id: `terminal:${question.messageId}`,
      reason,
      pending,
      write,
    });
  }
}
