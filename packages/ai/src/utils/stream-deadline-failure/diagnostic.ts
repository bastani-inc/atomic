// Keep this cross-package entry in its own directory: Bun can cache the old contents of dist/utils during an update.
import type { AssistantMessage } from "../../types.ts";
import { appendAssistantMessageDiagnostic } from "../diagnostics.ts";
import { StreamDeadlineError, type StreamDeadlineHandle, streamDeadlineErrorMessage } from "../stream-deadline.ts";

/** Diagnostic type on a failed assistant message whose provider stream went past its idle deadline. */
export const STREAM_DEADLINE_DIAGNOSTIC = "provider_stream_deadline";

/** Error code the diagnostic carries, so classifiers that read error codes see a timeout. */
export const STREAM_DEADLINE_ERROR_CODE = "stream_deadline_exceeded";

const MAX_CAUSE_DEPTH = 5;

function findStreamDeadlineError(error: unknown): StreamDeadlineError | undefined {
	let current = error;
	for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
		if (current instanceof StreamDeadlineError) return current;
		current = current.cause;
	}
	return undefined;
}

/**
 * Record on a failed attempt that its stream deadline ended it. The fact comes from the deadline handle or from a
 * {@link StreamDeadlineError} among the error's causes, never from message text, so retry classification does not
 * depend on how the message is worded.
 */
export function recordStreamDeadlineFailure(
	output: AssistantMessage,
	deadline: Pick<StreamDeadlineHandle, "abortedByDeadline" | "deadlineMs">,
	error: unknown,
): void {
	if (output.stopReason !== "error" || isStreamDeadlineFailure(output)) return;
	const deadlineError = findStreamDeadlineError(error);
	const deadlineMs = deadlineError?.deadlineMs ?? (deadline.abortedByDeadline ? deadline.deadlineMs : undefined);
	if (deadlineMs === undefined) return;
	appendAssistantMessageDiagnostic(output, {
		type: STREAM_DEADLINE_DIAGNOSTIC,
		timestamp: Date.now(),
		error: {
			name: "StreamDeadlineError",
			message: deadlineError?.message ?? streamDeadlineErrorMessage(deadlineMs),
			code: STREAM_DEADLINE_ERROR_CODE,
		},
		details: { deadlineMs },
	});
}

/** Whether a failed assistant message records that its stream deadline ended the attempt. */
export function isStreamDeadlineFailure(message: Pick<AssistantMessage, "diagnostics">): boolean {
	return message.diagnostics?.some((diagnostic) => diagnostic.type === STREAM_DEADLINE_DIAGNOSTIC) === true;
}
