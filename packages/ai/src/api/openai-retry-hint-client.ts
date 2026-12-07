import OpenAI, { type APIError } from "openai";
import { getRetryAfterMs } from "../utils/retry-hints.ts";

/**
 * `idempotency_conflict` when an OpenAI HTTP 409 is the conflict of an Idempotency-Key: its body names that code, or,
 * for a request sent with a key, names no error because the body came too late to read or was cut short. A 409 whose
 * body names another error is not one.
 */
export function openAIIdempotencyConflictCode(
	error: unknown,
	sentIdempotencyKey: boolean,
): "idempotency_conflict" | undefined {
	if (!(error instanceof Error) || !("status" in error) || error.status !== 409) return undefined;
	if ("code" in error && error.code === "idempotency_conflict") return error.code;
	const bodyError = "error" in error ? error.error : undefined;
	return sentIdempotencyKey && bodyError === undefined ? "idempotency_conflict" : undefined;
}

/**
 * OpenAI client whose status errors carry `retryAfterMs` from the full response:
 * the SDK keeps only the body's `error` field, which drops a top-level Cloudflare
 * `retry_after` whenever the body also has an `error` member.
 */
export class RetryHintOpenAI extends OpenAI {
	protected override makeStatusError(
		status: number,
		error: object,
		message: string | undefined,
		headers: Headers,
	): APIError {
		const statusError = super.makeStatusError(status, error, message, headers);
		// The SDK passes `undefined` here when the body is not JSON.
		const body: object | undefined = error;
		const retryAfterMs = getRetryAfterMs(headers, body === undefined ? message : JSON.stringify(body));
		return retryAfterMs === undefined ? statusError : Object.assign(statusError, { retryAfterMs });
	}
}
