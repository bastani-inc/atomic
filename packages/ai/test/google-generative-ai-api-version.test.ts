import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { stream } from "../src/api/google-generative-ai.ts";
import type { FetchFunction, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

it("keeps a Gemini API model without a base URL on v1beta, where the preview models are served", async () => {
	const fetch = vi.fn<FetchFunction>(
		async () =>
			new Response(
				`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "hi" }] }, finishReason: "STOP" }] })}\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			),
	);
	const model: Model<"google-generative-ai"> = {
		id: "gemini-3-pro-preview",
		name: "Gemini 3 Pro Preview",
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 10_000,
		maxTokens: 1_000,
	};

	const result = await stream(
		model,
		normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }),
		{ apiKey: "test-key", fetch },
	).result();

	assert.equal(result.stopReason, "stop");
	assert.equal(
		String(fetch.mock.calls[0]?.[0]),
		"https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-preview:streamGenerateContent?alt=sse",
	);
});
