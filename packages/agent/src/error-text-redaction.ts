import type { AssistantMessage, AssistantMessageDiagnostic, JsonObject, JsonValue } from "@bastani/atomic-ai";
import type { AgentEvent, AgentMessage } from "./types.ts";

/** Turns a failure's text into what observers may see, as {@link Agent.redactErrorText} does. */
export type RedactErrorText = (text: string) => string;

/** The `errorMessage` this module last wrote to each message, so it is not redacted again. */
const writtenErrorMessages = new WeakMap<AssistantMessage, string>();
/** The redacted copy of each diagnostics array; copies of a streaming message share the original array. */
const redactedDiagnostics = new WeakMap<readonly AssistantMessageDiagnostic[], AssistantMessageDiagnostic[]>();
/** Diagnostics arrays this module wrote, which need no redaction. */
const writtenDiagnostics = new WeakSet<readonly AssistantMessageDiagnostic[]>();

function redactJson(value: JsonValue, redact: RedactErrorText): JsonValue {
	if (typeof value === "string") return redact(value);
	if (Array.isArray(value)) return value.map((item: JsonValue) => redactJson(item, redact));
	if (value === null || typeof value !== "object") return value;
	return redactJsonObject(value as JsonObject, redact);
}

function redactJsonObject(value: JsonObject, redact: RedactErrorText): JsonObject {
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactJson(item, redact)]));
}

function redactDiagnostic(diagnostic: AssistantMessageDiagnostic, redact: RedactErrorText): AssistantMessageDiagnostic {
	const { error, details } = diagnostic;
	return {
		...diagnostic,
		...(error === undefined
			? {}
			: {
					error: {
						...error,
						message: redact(error.message),
						...(error.stack === undefined ? {} : { stack: redact(error.stack) }),
					},
				}),
		...(details === undefined ? {} : { details: redactJsonObject(details, redact) }),
	};
}

function redactReply(message: AgentMessage, redact: RedactErrorText): void {
	if (message.role !== "assistant") return;
	const reply = message as AssistantMessage;
	if (reply.errorMessage && writtenErrorMessages.get(reply) !== reply.errorMessage) {
		reply.errorMessage = redact(reply.errorMessage);
		writtenErrorMessages.set(reply, reply.errorMessage);
	}
	const diagnostics = reply.diagnostics;
	if (diagnostics === undefined || diagnostics.length === 0 || writtenDiagnostics.has(diagnostics)) return;
	let redacted = redactedDiagnostics.get(diagnostics);
	if (redacted === undefined) {
		redacted = diagnostics.map((diagnostic) => redactDiagnostic(diagnostic, redact));
		redactedDiagnostics.set(diagnostics, redacted);
		writtenDiagnostics.add(redacted);
	}
	reply.diagnostics = redacted;
}

/** Redact, in place, the error text of every assistant message `event` carries. */
export function redactEventErrorText(event: AgentEvent, redact: RedactErrorText): void {
	switch (event.type) {
		case "message_start":
		case "message_update":
		case "message_end":
		case "turn_end":
			redactReply(event.message, redact);
			return;
		case "agent_end":
			for (const message of event.messages) redactReply(message, redact);
			return;
	}
}
