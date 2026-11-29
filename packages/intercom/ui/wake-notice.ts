import type { MessageRenderer } from "@bastani/atomic";
import * as atomicHost from "@bastani/atomic";

// A process left running by an in-place update may still have the older host. Use its default message rendering.
export const renderIntercomWakeMessage: MessageRenderer = (...args) => atomicHost.renderIntercomWakeMessage?.(...args);

/** #5999: the notice, in the session that launched a subagent, that it is resuming it for another session's message. */
export const ENDED_CHILD_WAKE_MESSAGE_TYPE = "intercom_subagent_wake";
