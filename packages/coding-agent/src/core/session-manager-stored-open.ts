import type { SessionManager } from "./session-manager-core.ts";
import type { SessionOpenOptions } from "./session-manager-types.ts";
import type { SessionStore } from "./storage/session/types.js";

/**
 * {@link SessionManager.open} on a store, without waiting for a write to the session that runs outside the session's
 * managers (see `writeInProcess`): only that write opens it this way. The session manager's module sets it when it
 * loads. It lives in a module of its own so that code calling it needs no new name from the session manager's module,
 * which a process an in-place update caught still holds in an earlier version. Not re-exported by the SDK.
 */
export let openStoredSession: (
	store: SessionStore,
	sessionId: string,
	cwdOverride?: string,
	options?: SessionOpenOptions,
) => Promise<SessionManager>;

/** Called once, by the session manager's module, with the function {@link openStoredSession} runs. */
export function setStoredSessionOpener(open: typeof openStoredSession): void {
	openStoredSession = open;
}
