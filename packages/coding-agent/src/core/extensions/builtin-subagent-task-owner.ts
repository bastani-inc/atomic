import { taskOwnerIdentity } from "../tasks/owner-identity.ts";
import type { ExtensionAPI } from "./types.ts";

const ownerIdentity = Symbol.for("atomic.subagents/task-owner-identity@1");

/**
 * Only the verified shipped subagents extension receives this symbol: how to find the identity of the task owner its
 * context's task host acts for, which it keys the latest task each of its children was admitted as by.
 */
export function installBuiltinTaskOwnerIdentity(api: ExtensionAPI): void {
	Object.defineProperty(api, ownerIdentity, { value: taskOwnerIdentity });
}
