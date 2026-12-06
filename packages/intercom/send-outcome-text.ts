import type { SendResult } from "./broker/client.js";

/** What a sender whose message may have arrived is told to do, as for any other outcome Intercom cannot know. */
const CHECK_BEFORE_SENDING_AGAIN = "Check with the recipient before sending it again, because a new send is a new message.";

/**
 * Whether `result` is a send whose message may have reached its recipient: its recipient did not confirm it in time,
 * or an earlier attempt of it may have arrived. Neither delivered nor refused.
 */
export function outcomeUnknownResult(result: Pick<SendResult, "reasonCode">): boolean {
	return result.reasonCode === "outcome_unknown";
}

/**
 * What a tool says of a send that was not delivered. A refused one says so. One whose outcome is unknown says that, and
 * not to send it again blindly: a new send is a new message, so if the first arrived the recipient would get it twice.
 */
export function undeliveredText(subject: "Message" | "Reply", target: string, reason: string, unknown: boolean): string {
	if (!unknown) return `${subject} to "${target}" was not delivered: ${reason}`;
	const advice = reason.includes("before sending it again") ? "" : ` ${CHECK_BEFORE_SENDING_AGAIN}`;
	return `${subject} to "${target}": outcome unknown, it may still arrive. ${reason}${advice}`;
}
