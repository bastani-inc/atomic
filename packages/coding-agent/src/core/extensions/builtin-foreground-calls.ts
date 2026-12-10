import { watchForegroundCall } from "../tasks/agent-adapter.js";
import type { ExtensionAPI } from "./types.ts";

const foregroundCalls = Symbol.for("atomic.intercom/foreground-calls@1");

/**
 * Only the verified shipped Intercom extension receives this symbol: how to move a model's foreground call, such as an
 * `ask` waiting for its reply, to the background when a message for the session arrives.
 */
export function installBuiltinForegroundCalls(api: ExtensionAPI): void {
	Object.defineProperty(api, foregroundCalls, { value: watchForegroundCall });
}
