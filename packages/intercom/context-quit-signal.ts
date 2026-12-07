import type { ExtensionContext } from "@bastani/atomic";

// Private bridge populated by the host's runner-context.ts, as context-owner.ts's is.
const CONTEXT_QUIT_SIGNALS_KEY = Symbol.for("atomic-coding-agent/extension-context-quit-signals@1");

/**
 * The quit signal of the session that owns `context`: it aborts as the session's quit begins, before the session
 * closes its tasks and runs `session_shutdown` handlers, and not on a reload. Undefined on a host that offers none.
 */
export function getExtensionContextQuitSignal(context: ExtensionContext): AbortSignal | undefined {
	const signals = (
		globalThis as typeof globalThis & {
			[CONTEXT_QUIT_SIGNALS_KEY]?: WeakMap<ExtensionContext, () => AbortSignal | undefined>;
		}
	)[CONTEXT_QUIT_SIGNALS_KEY];
	return signals?.get(context)?.();
}
