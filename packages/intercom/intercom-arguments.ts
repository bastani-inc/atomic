import { prepareObservationWait } from "@bastani/atomic";

export const INTERCOM_ACTIONS = ["list", "groups", "join", "leave", "send", "ask", "reply", "pending", "cancel", "status", "supervisor"] as const;

const MISPLACED_WAIT_FIELDS = ["budgetMs", "timeout"] as const;
const ASK_WAIT_EXAMPLE = 'wait: { kind: "foreground", budgetMs: 60000 }';

export function unknownIntercomActionMessage(action: unknown): string {
	const hint = action === "wait"
		? ` Intercom has no action "wait": to wait for a reply, call ask directly, not from a codemode script, with ${ASK_WAIT_EXAMPLE}; a reply that misses the wait arrives later as a message.`
		: "";
	return `Unknown action: ${String(action)}. Valid actions: ${INTERCOM_ACTIONS.join(", ")}.${hint}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function prepareIntercomArguments<T>(args: unknown): T {
	if (!isRecord(args)) return prepareObservationWait(args, "intercom wait");
	const { action } = args;
	if (typeof action === "string" && !(INTERCOM_ACTIONS as readonly string[]).includes(action)) {
		throw new Error(unknownIntercomActionMessage(action));
	}
	const misplaced =
		action === "ask" ? MISPLACED_WAIT_FIELDS.filter((key) => args[key] !== undefined && args[key] !== null) : [];
	if (misplaced.length > 0) {
		throw new Error(
			`Invalid intercom ask: remove top-level ${misplaced.join(" and ")}. An ask takes no top-level budgetMs or timeout; set how long it waits for a reply with ${ASK_WAIT_EXAMPLE}.`,
		);
	}
	return prepareObservationWait(args, action === "ask" ? "ask wait" : "intercom wait");
}
