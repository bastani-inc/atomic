import type { AssistantMessage } from "@bastani/atomic-ai/compat";
import { createAssistantMessageEventStream } from "@bastani/atomic-ai/compat";
import { describe, expect, it } from "vitest";
import { Agent, type AgentEvent, type StreamFn } from "../src/index.ts";

const KEY = "sk-live-KEYKEYKEYKEY";
const TOKEN = "gho_TOKENTOKENTOKEN";

function redactErrorText(text: string): string {
	return text.replaceAll(KEY, "[redacted]").replaceAll(TOKEN, "[redacted]");
}

function failedMessage(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "example",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: `401 Incorrect API key provided: ${KEY} (Authorization: Bearer ${TOKEN})`,
		diagnostics: [
			{
				type: "provider_response_failure",
				timestamp: 1,
				error: {
					name: "Error",
					message: `bad key ${KEY}`,
					stack: `Error: bad key ${KEY}\n    at request`,
					code: 401,
				},
				details: { status: 401, body: { message: `echo ${TOKEN}`, echoes: [KEY, "invalid_api_key"] } },
			},
		],
		timestamp: 1,
	};
}

/** What every listener and the agent's state show at each event, as text. */
function recordObservations(agent: Agent): string[] {
	const seen: string[] = [];
	agent.subscribe((event: AgentEvent) => {
		const { errorMessage, messages, streamingMessage } = agent.state;
		seen.push(JSON.stringify({ event, errorMessage, messages, streamingMessage }));
	});
	return seen;
}

describe("Agent redactErrorText (#7062)", () => {
	it("redacts a failed reply's error text before agent state or any listener sees it", async () => {
		const streamFn: StreamFn = () => {
			const stream = createAssistantMessageEventStream();
			// The usual 401: the error arrives before any `start` event, so message_start carries a copy.
			queueMicrotask(() => stream.push({ type: "error", reason: "error", error: failedMessage() }));
			return stream;
		};
		const agent = new Agent({ streamFn, redactErrorText });
		const seen = recordObservations(agent);

		await agent.prompt("hello");

		const assistantEvents = seen.filter((text) => text.includes('"provider_response_failure"'));
		expect(assistantEvents.length).toBeGreaterThanOrEqual(4);
		for (const text of seen) {
			expect(text).not.toContain(KEY);
			expect(text).not.toContain(TOKEN);
		}
		const last = agent.state.messages.at(-1) as AssistantMessage;
		expect(last.errorMessage).toBe("401 Incorrect API key provided: [redacted] (Authorization: Bearer [redacted])");
		expect(agent.state.errorMessage).toBe(last.errorMessage);
		expect(last.diagnostics).toEqual([
			{
				type: "provider_response_failure",
				timestamp: 1,
				error: {
					name: "Error",
					message: "bad key [redacted]",
					stack: "Error: bad key [redacted]\n    at request",
					code: 401,
				},
				details: { status: 401, body: { message: "echo [redacted]", echoes: ["[redacted]", "invalid_api_key"] } },
			},
		]);
	});

	it("redacts the error text of a stream function that throws", async () => {
		const agent = new Agent({
			streamFn: () => {
				throw new Error(`fetch failed for http://alice:${KEY}@127.0.0.1:9/v1`);
			},
			redactErrorText,
		});
		const seen = recordObservations(agent);

		await agent.prompt("hello");

		for (const text of seen) expect(text).not.toContain(KEY);
		expect(agent.state.errorMessage).toBe("fetch failed for http://alice:[redacted]@127.0.0.1:9/v1");
	});

	it("leaves error text as the provider wrote it without a redactor", async () => {
		const streamFn: StreamFn = () => {
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => stream.push({ type: "error", reason: "error", error: failedMessage() }));
			return stream;
		};
		const agent = new Agent({ streamFn });

		await agent.prompt("hello");

		expect(agent.state.errorMessage).toBe(failedMessage().errorMessage);
	});
});
