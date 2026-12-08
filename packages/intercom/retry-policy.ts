/** Existing maximum wait for an `ask` reply. */
export const ASK_REPLY_TIMEOUT_MS = 10 * 60 * 1000;
/** Bounded reconnect opportunity after the ask wait. */
export const RETRY_IDENTITY_RETRY_OPPORTUNITY_MS = 60 * 1000;
/** An operation identity covers the full ask wait plus reconnect recovery. */
export const RETRY_IDENTITY_TTL_MS = ASK_REPLY_TIMEOUT_MS + RETRY_IDENTITY_RETRY_OPPORTUNITY_MS;
/** Broker authority outlives client-held identities so a boundary retry cannot lose acceptance proof in transit. */
export const DELIVERED_MESSAGE_TTL_MS = RETRY_IDENTITY_TTL_MS + RETRY_IDENTITY_RETRY_OPPORTUNITY_MS;
/** Three reconnect attempts, used independently before initialization and during delivery. */
export const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000] as const;
/** How long a sender waits for one send's outcome before its client gives up. */
export const SEND_RESPONSE_TIMEOUT_MS = 10_000;
/** How long `IntercomClient.disconnect()` waits for a graceful broker close before destroying the socket. */
export const BROKER_DISCONNECT_TIMEOUT_MS = 2_000;
/** Extra wait past a broker hold, so the broker's own outcome for a held send always arrives first (#3760). */
export const HELD_SEND_GRACE_MS = 5_000;
/**
 * Maximum total extension `send_held` frames may add past `SEND_RESPONSE_TIMEOUT_MS`, measured from when the send
 * started. Accommodates the longest legitimate broker hold (a starting subagent's 60-minute ceiling plus grace) while
 * ensuring delayed, oversized, or repeated `send_held` frames can never extend a client send indefinitely.
 */
export const SEND_HOLD_MAX_EXTENSION_MS = 60 * 60_000 + HELD_SEND_GRACE_MS;
/** The broker answers an unconfirmed save before the sender's own wait ends, so the sender learns the outcome is uncertain. */
export const RECIPIENT_RECEIPT_TIMEOUT_MS = 8_000;
/**
 * #3983: a recipient still saving a message (a journal commit waiting behind other writers) reports
 * progress this often, each report extending the sender's wait by another `RECIPIENT_RECEIPT_TIMEOUT_MS`.
 */
export const RECIPIENT_SAVING_REPORT_INTERVAL_MS = RECIPIENT_RECEIPT_TIMEOUT_MS / 4;
/** No save holds its sender longer than this, however long the recipient keeps reporting progress. */
export const RECIPIENT_SAVE_MAX_WAIT_MS = 120_000;

/** Wording for an operation whose automatic recovery stopped with an unknown outcome. */
export function intercomRecoveryStoppedText(reason: string, retries: number): string {
	return `${reason}\nIntercom recovery stopped after ${retries} automatic retries. Delivery may already have occurred. Do not repeat this operation automatically; check with the recipient before intentionally sending a new message.`;
}
