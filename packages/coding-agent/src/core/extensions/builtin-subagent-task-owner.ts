import { watchForegroundCall, yieldModelWaitWhileMessagesWait } from "../tasks/agent-adapter.js";
import { taskOwnerIdentity } from "../tasks/owner-identity.ts";
import type { ExtensionAPI } from "./types.ts";

const ownerIdentity = Symbol.for("atomic.subagents/task-owner-identity@1");
const modelWaitYield = Symbol.for("atomic.subagents/model-wait-yield@1");
const foregroundCalls = Symbol.for("atomic.subagents/foreground-calls@1");

/**
 * Only the verified shipped subagents extension receives these symbols: how to find the identity of the task owner its
 * context's task host acts for, which it keys the latest task each of its children was admitted as by, and how to move
 * a model's wait to the background as it starts while a message for the session waits for the next turn boundary, and
 * how to move any other call of the model, such as a resume, to the background when a message for the session arrives.
 */
export function installBuiltinTaskOwnerIdentity(api: ExtensionAPI): void {
	Object.defineProperty(api, ownerIdentity, { value: taskOwnerIdentity });
	Object.defineProperty(api, modelWaitYield, { value: yieldModelWaitWhileMessagesWait });
	Object.defineProperty(api, foregroundCalls, { value: watchForegroundCall });
}
