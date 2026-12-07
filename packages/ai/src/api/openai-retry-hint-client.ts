import OpenAI, { type APIError } from "openai";
import { hasUnreadErrorBody } from "../utils/provider-waits/timeout.ts";
import { getRetryAfterMs } from "../utils/retry-hints.ts";

/**
 * An OpenAI HTTP 409 that is an Idempotency-Key conflict: its body names `idempotency_conflict`, or the request was sent
 * with a key and its error body came too late for the bounded wait to read, so nothing says otherwise (`inferred`). A
 * 409 whose body was read and names another error, or none, is not one.
 */
export function openAIIdempotencyConflict(
	error: unknown,
	sentIdempotencyKey: boolean,
): { readonly code: "idempotency_conflict"; readonly inferred: boolean } | undefined {
	if (!(error instanceof Error) || !("status" in error) || error.status !== 409) return undefined;
	if ("code" in error && error.code === "idempotency_conflict") return { code: error.code, inferred: false };
	const unread = sentIdempotencyKey && "headers" in error && hasUnreadErrorBody(error.headers);
	return unread ? { code: "idempotency_conflict", inferred: true } : undefined;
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
