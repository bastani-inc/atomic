import {
	type SessionStoreBindingState,
	sessionStoreBinding,
	sessionStoreFailureText,
} from "../../core/session-store-binding.ts";
import { terminalDisplayText } from "../../utils/terminal-text.ts";

/** The footer status key of the line that says the session is not saved. */
export const SESSION_NOT_SAVED_STATUS_KEY = "atomic.session-not-saved";

/** What the interactive mode shows for a session whose store failed to open. */
export interface SessionStoreStatusSurface {
	setExtensionStatus(key: string, text: string | undefined): void;
	showError(message: string): void;
}

/** The first line of the store's error: the footer has one line for it. */
function firstLine(error: unknown): string {
	const text = sessionStoreFailureText(error);
	return text.split("\n", 1)[0] ?? text;
}

/**
 * Shows, while a session that started on a provisional store cannot reach the store its settings select, a footer line
 * that says the session is not saved and why, and shows the store's whole error with its fix in the chat each time an
 * open fails, once the chat is ready: `chatReady`, asked only when an open fails, gives what startup still does to the
 * chat before then. The line stays, through any later open, until a store takes the session.
 */
export function showSessionStoreStatus(
	surface: SessionStoreStatusSurface,
	manager: object,
	chatReady: () => Promise<void> | undefined = () => undefined,
): () => void {
	const binding = sessionStoreBinding(manager);
	if (binding === undefined) return () => {};
	const show = (state: SessionStoreBindingState) => {
		if (state.status === "failed") {
			surface.setExtensionStatus(
				SESSION_NOT_SAVED_STATUS_KEY,
				terminalDisplayText(`Session not saved: ${firstLine(state.error)}`),
			);
			const message = terminalDisplayText(`This session is not saved: ${sessionStoreFailureText(state.error)}`);
			// A store that opened, or a move elsewhere, while the chat was rebuilt leaves nothing to report.
			const report = () => {
				if (binding.state === state) surface.showError(message);
			};
			void (chatReady() ?? Promise.resolve()).then(report, report);
		} else if (state.status === "open" || state.status === "retired") {
			surface.setExtensionStatus(SESSION_NOT_SAVED_STATUS_KEY, undefined);
		}
	};
	if (binding.state.status === "failed") show(binding.state);
	return binding.watch(show);
}
