import assert from "node:assert/strict";
import { StreamDeadlineError } from "@bastani/atomic-ai";
import {
	STREAM_DEADLINE_DIAGNOSTIC,
	STREAM_DEADLINE_ERROR_CODE,
} from "@bastani/atomic-ai/utils/stream-deadline-failure/diagnostic";
import { describe, test } from "vitest";
import {
	isRetryableModelFailure,
	isRetryableSameModelFailure,
	normalizeModelFailureSignal,
} from "../../packages/coding-agent/src/core/model-fallback-failures.js";

/**
 * Stream decompression failures must advance model fallback (#2553).
 *
 * GitHub Copilot on the default `transport: "auto"` repeatedly reported
 * "Library error: zlib error: incorrect header check". The classifier had no
 * pattern for it, so the failure was not fallbackable and workflow stages stayed
 * `running` forever instead of retrying or failing terminally.
 */
describe("stream decompression fallback (#2553)", () => {
	const decompressionMessages = [
		"Library error: zlib error: incorrect header check",
		"zlib error: incorrect header check",
		"incorrect header check",
		"Library error: failed to decompress response body",
		"decompression failed",
		// The literal text Bun 1.4.0 throws for a lying Content-Encoding, verified
		// against a real server; the shipped Atomic binary runs on Bun.
		'ZlibError fetching "https://api.githubcopilot.com/chat/completions"',
	];

	test("decompression failures classify as transport errors and are fallbackable", () => {
		for (const message of decompressionMessages) {
			assert.equal(
				normalizeModelFailureSignal({ message }).kind,
				"transport_error",
				`expected transport_error for ${JSON.stringify(message)}`,
			);
			assert.equal(isRetryableModelFailure({ message }), true, `expected retryable for ${JSON.stringify(message)}`);
		}
	});

	test("the stream deadline surfaces as a fallbackable transport error", () => {
		const message = "Provider stream timed out after 300000ms without a new event (stream deadline exceeded)";
		assert.equal(normalizeModelFailureSignal({ message }).kind, "transport_error");
		assert.equal(isRetryableModelFailure({ message }), true);
	});

	test("the stream deadline's own message, with the deadline in words, is a fallbackable transport error (#7467)", () => {
		const message = new StreamDeadlineError(300_000).message;
		assert.equal(normalizeModelFailureSignal({ message }).kind, "transport_error");
		assert.equal(isRetryableModelFailure({ message }), true);
	});

	test("a recorded stream deadline is a transport error whatever its message says (#7467)", () => {
		const errorMessage = "The provider went quiet for a while";
		const failure = {
			role: "assistant",
			stopReason: "error",
			errorMessage,
			diagnostics: [
				{
					type: STREAM_DEADLINE_DIAGNOSTIC,
					timestamp: 1,
					error: { name: "StreamDeadlineError", message: errorMessage, code: STREAM_DEADLINE_ERROR_CODE },
					details: { deadlineMs: 300_000 },
				},
			],
		};
		assert.equal(normalizeModelFailureSignal(failure).kind, "transport_error");
		assert.equal(isRetryableModelFailure(failure), true);
		assert.equal(isRetryableSameModelFailure(failure), true);
	});

	test("an assistant error message carrying the zlib text is fallbackable", () => {
		assert.equal(
			isRetryableModelFailure({
				role: "assistant",
				stopReason: "error",
				errorMessage: "Library error: zlib error: incorrect header check",
			}),
			true,
		);
	});

	test("cancellation still wins over the transport classification", () => {
		assert.equal(
			isRetryableModelFailure({
				name: "AbortError",
				message: "Library error: zlib error: incorrect header check",
				stopReason: "aborted",
			}),
			false,
		);
	});
});
