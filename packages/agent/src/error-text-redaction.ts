import type {
	AssistantMessage,
	AssistantMessageDiagnostic,
	AssistantMessageEvent,
	JsonObject,
	JsonValue,
} from "@bastani/atomic-ai";
import type { AgentEvent, AgentMessage } from "./types.ts";

/** Turns a failure's text into what observers may see, as {@link Agent.redactErrorText} does. */
export type RedactErrorText = (text: string) => string;

/** What one redactor already wrote, so the same text is not redacted twice. */
interface Written {
	/** The `errorMessage` it last wrote to each message. */
	readonly errorMessages: WeakMap<AssistantMessage, string>;
	/** The redacted copy of each diagnostics array; copies of a streaming message share the original array. */
	readonly diagnostics: WeakMap<readonly AssistantMessageDiagnostic[], AssistantMessageDiagnostic[]>;
	/** The diagnostics arrays it wrote, which need no redaction. */
	readonly redactedDiagnostics: WeakSet<readonly AssistantMessageDiagnostic[]>;
}

const writtenBy = new WeakMap<RedactErrorText, Written>();

function written(redact: RedactErrorText): Written {
	let state = writtenBy.get(redact);
	if (state === undefined) {
		state = { errorMessages: new WeakMap(), diagnostics: new WeakMap(), redactedDiagnostics: new WeakSet() };
		writtenBy.set(redact, state);
	}
	return state;
}

function redactJson(value: JsonValue, redact: RedactErrorText): JsonValue {
	if (typeof value === "string") return redact(value);
	if (Array.isArray(value)) return value.map((item: JsonValue) => redactJson(item, redact));
	if (value === null || typeof value !== "object") return value;
	return redactJsonObject(value as JsonObject, redact);
}

function redactJsonObject(value: JsonObject, redact: RedactErrorText): JsonObject {
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactJson(item, redact)]));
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
						...(error.name === undefined ? {} : { name: redact(error.name) }),
						...(error.stack === undefined ? {} : { stack: redact(error.stack) }),
						...(typeof error.code === "string" ? { code: redact(error.code) } : {}),
					},
				}),
		...(details === undefined ? {} : { details: redactJsonObject(details, redact) }),
	};
}

/**
 * Redact, in place, the error text of `message` when it is an assistant reply: its `errorMessage` and each
 * diagnostic's error name, message, stack, code and detail keys and text. Text `redact` already wrote is left as is.
 */
export function redactReplyErrorText(message: AgentMessage, redact: RedactErrorText): void {
	if (message.role !== "assistant") return;
	const reply = message as AssistantMessage;
	const state = written(redact);
	if (reply.errorMessage && state.errorMessages.get(reply) !== reply.errorMessage) {
		reply.errorMessage = redact(reply.errorMessage);
		state.errorMessages.set(reply, reply.errorMessage);
	}
	const diagnostics = reply.diagnostics;
	if (diagnostics === undefined || diagnostics.length === 0 || state.redactedDiagnostics.has(diagnostics)) return;
	let redacted = state.diagnostics.get(diagnostics);
	if (redacted === undefined) {
		redacted = diagnostics.map((diagnostic) => redactDiagnostic(diagnostic, redact));
		state.diagnostics.set(diagnostics, redacted);
		state.redactedDiagnostics.add(redacted);
	}
	reply.diagnostics = redacted;
}

/** The provider stream event a `message_update` carries holds the reply as the provider last wrote it. */
function redactStreamEvent(event: AssistantMessageEvent, redact: RedactErrorText): void {
	if ("partial" in event) redactReplyErrorText(event.partial, redact);
	if (event.type === "done") redactReplyErrorText(event.message, redact);
	if (event.type === "error") redactReplyErrorText(event.error, redact);
}

/** Redact, in place, the error text of every assistant message `event` carries. */
export function redactEventErrorText(event: AgentEvent, redact: RedactErrorText): void {
	switch (event.type) {
		case "message_update":
			redactStreamEvent(event.assistantMessageEvent, redact);
			redactReplyErrorText(event.message, redact);
			return;
		case "message_start":
		case "message_end":
		case "turn_end":
			redactReplyErrorText(event.message, redact);
			return;
		case "agent_end":
			for (const message of event.messages) redactReplyErrorText(message, redact);
			return;
	}
}
