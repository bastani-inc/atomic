import type { ExtensionContext } from "@bastani/atomic";

// Private bridge populated by the host's runner-context.ts, as context-owner.ts's is.
const CONTEXT_QUIT_WATCHES_KEY = Symbol.for("atomic-coding-agent/extension-context-quit-watches@1");
type QuitWatch = (watcher: () => void) => (() => void) | undefined;

/**
 * Runs `watcher` once the session that owns `context` starts to quit: before the session closes its tasks and runs
 * `session_shutdown` handlers, and not on a reload, which keeps the registration. Returns the unregistration, or
 * undefined on a host that offers no such watch.
 */
export function watchExtensionContextQuit(context: ExtensionContext, watcher: () => void): (() => void) | undefined {
	const watches = (globalThis as typeof globalThis & { [CONTEXT_QUIT_WATCHES_KEY]?: WeakMap<ExtensionContext, QuitWatch> })[
		CONTEXT_QUIT_WATCHES_KEY
	];
	return watches?.get(context)?.(watcher);
}
