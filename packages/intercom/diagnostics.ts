import type { AsyncLocalStorage } from "node:async_hooks";
import type { HostDiagnostic } from "@bastani/atomic";

const contextKey = Symbol.for("atomic.builtin-diagnostic-context.v1");
type Reporter = (diagnostic: Omit<HostDiagnostic, "sessionId">) => void;
const host = globalThis as typeof globalThis & { [contextKey]?: AsyncLocalStorage<Reporter> };

/** The host's own warning function, when it is loaded: it shows a message the way it shows its own warnings. */
const WARN_KEY = "__atomicWarnDeprecation";
const registry = globalThis as typeof globalThis & {
	[WARN_KEY]?: (message: string, options?: { level?: "warning" | "error" }) => void;
};

/**
 * Why a configuration file was ignored, without quoting it: a JSON syntax error can quote the file, and with it
 * capabilities, so only Intercom's own validation messages and file system error codes are named.
 */
function ignoredConfigReason(error: unknown): string {
	if (error instanceof SyntaxError) return "it is not valid JSON";
	const code = (error as { code?: unknown } | undefined)?.code;
	if (typeof code === "string") return `it could not be read (${code})`;
	return error instanceof Error ? error.message : "it could not be read";
}

/**
 * Tell the person using Atomic that Intercom ignored its configuration file, once per process: in the chat while the
 * interactive UI owns the terminal, or on stderr otherwise.
 */
export function reportIgnoredIntercomConfig(configPath: string, error: unknown): void {
	const message = `Intercom ignored its config at ${configPath} and uses its default settings: ${ignoredConfigReason(error)}. Fix or remove the file.`;
	const warn = registry[WARN_KEY];
	if (warn !== undefined) warn(message, { level: "error" });
	else console.error(`Error: ${message}`);
}

/** Relay/config errors may carry capabilities; emit only a fixed owner diagnostic. */
export function reportOwnedIntercomDiagnostic(): boolean {
	const report = host[contextKey]?.getStore();
	if (!report) return false;
	report({ level: "error", source: "intercom", message: "Intercom operation failed" });
	return true;
}
