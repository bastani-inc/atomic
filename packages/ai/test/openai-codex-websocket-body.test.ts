import { afterEach, expect, test, vi } from "vitest";
import { streamSimple as streamOpenAICodexResponses } from "../src/api/openai-codex-responses.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-codex-responses"> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.test/backend-api",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 1_000,
};

const apiKey = `aaa.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc" } })).toString("base64")}.bbb`;

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

test("a Codex request sent over WebSocket does not encode the body that only SSE sends", async () => {
	const frames: Array<Record<string, unknown>> = [];
	class CompletingWebSocket extends EventTarget {
		constructor() {
			super();
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}
		send(data: string): void {
			frames.push(JSON.parse(data) as Record<string, unknown>);
			const completed = {
				type: "response.completed",
				response: {
					id: "resp",
					status: "completed",
					usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
				},
			};
			queueMicrotask(() =>
				this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(completed) })),
			);
		}
		close(): void {}
	}
	vi.stubGlobal("WebSocket", CompletingWebSocket);
	vi.stubGlobal("fetch", vi.fn());
	const stringify = vi.spyOn(JSON, "stringify");
	const result = await streamOpenAICodexResponses(
		model,
		normalizeContext({ systemPrompt: "You help.", messages: [{ role: "user", content: "hello", timestamp: 1 }] }),
		{ apiKey },
	).result();
	const bodiesEncoded = stringify.mock.calls.filter(([value]) => {
		if (typeof value !== "object" || value === null) return false;
		return "input" in value && "model" in value && !("type" in value);
	});
	stringify.mockRestore();
	expect(result.stopReason, result.errorMessage).toBe("stop");
	expect(frames).toHaveLength(1);
	expect(frames[0]).toMatchObject({ type: "response.create", model: "test-model" });
	expect(bodiesEncoded).toHaveLength(0);
});
