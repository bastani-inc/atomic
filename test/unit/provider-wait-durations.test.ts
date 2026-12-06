import assert from "node:assert/strict";
import type { AssistantMessage } from "@bastani/atomic-ai";
import { test } from "vitest";
import { rateLimitGuidance } from "../../packages/coding-agent/src/core/agent-session-retry.js";
import { ProviderCooldownRefusal } from "../../packages/coding-agent/src/core/provider-request-admission.js";

function rateLimited(retryAfterMs: number | undefined, errorMessage = "429 Too Many Requests"): AssistantMessage {
	return { stopReason: "error", errorMessage, retryAfterMs } as AssistantMessage;
}

test("a rate-limit wait over the retry limit reads in days and hours, rounded up (#7467)", () => {
	assert.equal(
		rateLimitGuidance(rateLimited(469_366_000), 60_000),
		"Provider rate limit reached (HTTP 429). The 5d 11h wait exceeds the configured 1 minute retry limit. Switch models or try again after the rate limit resets.",
	);
});

test("a wait just over the retry limit never reads as equal to it (#7467)", () => {
	assert.match(
		rateLimitGuidance(rateLimited(60_001), 60_000),
		/The 1m 1s wait exceeds the configured 1 minute retry limit\./,
	);
});

test("a wait under the retry limit says when to try again, rounded up (#7467)", () => {
	assert.equal(
		rateLimitGuidance(rateLimited(44_200, "Too many requests"), 60_000),
		"Provider rate limit reached. Switch models or try again in 45 seconds.",
	);
	assert.equal(
		rateLimitGuidance(rateLimited(undefined, "Too many requests"), 60_000),
		"Provider rate limit reached. Switch models or try again after the rate limit resets.",
	);
});

test("a cooldown refusal names the remaining wait and the limit in words (#7467)", () => {
	assert.equal(
		new ProviderCooldownRefusal(90_500, true, 60_000).message,
		"503 Service Unavailable: An earlier server error asked to wait 1m 31s more, longer than the configured 1 minute retry limit. Switch models or try again later.",
	);
	assert.equal(
		new ProviderCooldownRefusal(7_200_000, false, 60_000).message,
		"429 Too Many Requests: Rate limited: an earlier response asked to wait 2 hours more.",
	);
});
