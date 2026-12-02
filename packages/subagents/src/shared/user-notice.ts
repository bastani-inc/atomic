/** The host's own warning function, when it is loaded: it shows a message the way it shows its own warnings. */
const WARN_KEY = "__atomicWarnDeprecation";

type NoticeRegistry = typeof globalThis & {
	[WARN_KEY]?: (message: string, options?: { level?: "warning" | "error" }) => void;
};

/**
 * Tell the person using Atomic about something they can fix, such as an invalid configuration file, once per process:
 * in the chat while the interactive UI owns the terminal, where console output is kept off the screen, or on stderr
 * otherwise, as the host shows its own warnings.
 */
export function noticeForUser(message: string, level: "warning" | "error"): void {
	const warn = (globalThis as NoticeRegistry)[WARN_KEY];
	if (warn !== undefined) warn(message, { level });
	else console.error(`${level === "error" ? "Error" : "Warning"}: ${message}`);
}
