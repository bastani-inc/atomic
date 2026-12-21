import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import { stream as streamAnthropic, streamSimple as streamSimpleAnthropic } from "../src/api/anthropic-messages.ts";
import { transformMessages } from "../src/api/transform-messages.ts";
import { normalizeContext } from "../src/compat.ts";
import type { Api, Context, FetchFunction, Model, ToolCall } from "../src/types.ts";

function createSseResponse(events: Array<{ event: string; data: string }>): Response {
	const body = events.map(({ event, data }) => `event: ${event}\ndata: ${data}\n`).join("\n");
	return new Response(body, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

const minimalAnthropicEvents = [
	{
		event: "message_start",
		data: JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_test",
				usage: {
					input_tokens: 12,
					output_tokens: 0,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			},
		}),
	},
	{
		event: "content_block_start",
		data: JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		}),
	},
	{
		event: "content_block_delta",
		data: JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "Hello" },
		}),
	},
	{
		event: "content_block_stop",
		data: JSON.stringify({ type: "content_block_stop", index: 0 }),
	},
	{
		event: "message_delta",
		data: JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: {
				input_tokens: 12,
				output_tokens: 5,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
			},
		}),
	},
	{
		event: "message_stop",
		data: JSON.stringify({ type: "message_stop" }),
	},
];

function createFakeAnthropicClient(response: Response): Anthropic {
	return {
		beta: {
			messages: {
				create: () => ({
					asResponse: async () => response,
				}),
			},
		},
	} as unknown as Anthropic;
}

async function captureBetaHeader(model: Model<"anthropic-messages">, thinkingEnabled: boolean): Promise<string> {
	let betaHeader = "";
	await streamAnthropic(model, normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }), {
		apiKey: "test-key",
		thinkingEnabled,
		fetch: (async (_input, init) => {
			betaHeader = new Headers(init?.headers).get("anthropic-beta") ?? "";
			return createSseResponse(minimalAnthropicEvents);
		}) as FetchFunction,
	}).result();
	return betaHeader;
}
type ResponseContentBlock = { type: "thinking"; thinking: string; signature: string } | { type: "text"; text: string };

function createResponseModelSseResponse(model: string, contentBlock: ResponseContentBlock): Response {
	return createSseResponse([
		{
			event: "message_start",
			data: JSON.stringify({
				type: "message_start",
				message: { id: "msg_response_model", model, usage: { input_tokens: 100, output_tokens: 0 } },
			}),
		},
		{
			event: "content_block_start",
			data: JSON.stringify({ type: "content_block_start", index: 0, content_block: contentBlock }),
		},
		{ event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 0 }) },
		{
			event: "message_delta",
			data: JSON.stringify({
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: { input_tokens: 100, output_tokens: 20 },
			}),
		},
		{ event: "message_stop", data: JSON.stringify({ type: "message_stop" }) },
	]);
}

describe("Anthropic raw SSE parsing", () => {
	it.each(["claude-opus-5-6", "claude-sonnet-5-6"] as const)("asks %s for progress updates by default", async (id) => {
		const requests: Array<{ display: string; betas: string[] }> = [];
		const fetch: FetchFunction = async (_input, init) => {
			const body = JSON.parse(String(init?.body));
			const betas = new Headers(init?.headers).get("anthropic-beta")?.split(",") ?? [];
			requests.push({ display: body.thinking.display, betas });
			return createSseResponse(minimalAnthropicEvents);
		};
		const messages = [{ role: "user" as const, content: "Keep me posted", timestamp: 1 }];
		await streamAnthropic(getFixtureModel("anthropic", id), normalizeContext({ messages }), {
			apiKey: "test-key",
			fetch,
		}).result();
		expect(requests).toEqual([
			{ display: "updates", betas: expect.arrayContaining(["thinking-display-updates-2026-08-18"]) },
		]);
	});

	it("streams Opus 5.5 progress as text while replaying its signed thinking block (#6776)", async () => {
		const model = getFixtureModel("anthropic", "claude-opus-5-5");
		const messages = [{ role: "user" as const, content: "Keep me posted", timestamp: 1 }];
		function sse(event: string, fields: Record<string, unknown>) {
			return { event, data: JSON.stringify({ type: event, ...fields }) };
		}
		function block(index: number, content_block: object, ...deltas: object[]) {
			return [
				sse("content_block_start", { index, content_block }),
				...deltas.map((delta) => sse("content_block_delta", { index, delta })),
				sse("content_block_stop", { index }),
			];
		}
		const requests: Array<{ display: string; betas: string[]; messages: { role: string; content: unknown }[] }> = [];
		const fetch: FetchFunction = async (_input, init) => {
			const body = JSON.parse(String(init?.body));
			const betas = new Headers(init?.headers).get("anthropic-beta")?.split(",") ?? [];
			requests.push({ display: body.thinking.display, betas, messages: body.messages });
			const updates = body.thinking.display === "updates" && betas.includes("thinking-display-updates-2026-08-18");
			return createSseResponse([
				minimalAnthropicEvents[0],
				...block(
					0,
					{ type: "thinking", thinking: "", signature: "" },
					...(updates ? [] : [{ type: "thinking_delta", thinking: "Private reasoning summary" }]),
					{ type: "signature_delta", signature: "private-signature" },
				),
				...block(1, { type: "text", text: "" }, { type: "text_delta", text: "Two files matched." }),
				...block(2, { type: "text", text: "" }),
				...block(3, { type: "text", text: "" }, { type: "text_delta", text: "Both look relevant." }),
				...block(4, { type: "redacted_thinking", data: "redacted-payload" }),
				...block(
					5,
					{ type: "thinking", thinking: "", signature: "" },
					{ type: "thinking_delta", thinking: "I’ll compare " },
					{ type: "thinking_delta", thinking: "their contents." },
					{ type: "signature_delta", signature: "progress-" },
					{ type: "signature_delta", signature: "signature" },
				),
				...block(6, { type: "tool_use", id: "toolu_compare", name: "compare", input: {} }),
				sse("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } }),
				sse("message_stop", {}),
			]);
		};
		const stream = streamAnthropic(model, normalizeContext({ messages }), { apiKey: "test-key", fetch });
		const deltas: Array<[string, number, string]> = [];
		for await (const event of stream) {
			if (event.type === "text_delta" || event.type === "thinking_delta") {
				deltas.push([event.type, event.contentIndex, event.delta]);
			}
		}
		const result = await stream.result();
		expect(deltas).toEqual([
			["text_delta", 1, "Two files matched."],
			["text_delta", 3, "Both look relevant."],
			["text_delta", 5, "I’ll compare "],
			["text_delta", 5, "their contents."],
		]);
		expect(result.stopReason).toBe("toolUse");
		expect(result.content.map((part) => part.type)).toEqual([
			"thinking",
			"text",
			"text",
			"text",
			"thinking",
			"text",
			"toolCall",
		]);
		expect(result.content[2]).toEqual({ type: "text", text: "" });
		expect(requests[0].display).toBe("updates");
		expect(requests[0].betas).toContain("thinking-display-updates-2026-08-18");
		await streamAnthropic(model, normalizeContext({ messages: [...messages, result] }), {
			apiKey: "test-key",
			fetch,
		}).result();
		expect(requests[1].messages.find((message) => message.role === "assistant")?.content).toEqual([
			{ type: "thinking", thinking: "", signature: "private-signature" },
			{ type: "text", text: "Two files matched." },
			{ type: "text", text: "Both look relevant." },
			{ type: "redacted_thinking", data: "redacted-payload" },
			{ type: "thinking", thinking: "I’ll compare their contents.", signature: "progress-signature" },
			{ type: "tool_use", id: "toolu_compare", name: "compare", input: {} },
		]);

		// Summarized mode does not label progress, so neither thinking block may be exposed as text.
		const summarized = streamSimpleAnthropic(model, normalizeContext({ messages }), {
			apiKey: "test-key",
			fetch,
			reasoning: "high",
			anthropicThinkingDisplay: "summarized",
		});
		const summarizedDeltas: string[] = [];
		for await (const event of summarized) {
			if (event.type === "text_delta") summarizedDeltas.push(event.delta);
		}
		expect(summarizedDeltas).toEqual(["Two files matched.", "Both look relevant."]);
		expect((await summarized.result()).content[5]).toEqual({
			type: "thinking",
			thinking: "I’ll compare their contents.",
			thinkingSignature: "progress-signature",
		});
		expect(requests[2].display).toBe("summarized");
		expect(requests[2].betas).not.toContain("thinking-display-updates-2026-08-18");
	});

	it("forwards parsed provider stream events in order", async () => {
		const model = getFixtureModel("anthropic", "claude-haiku-4-5");
		const providerEvents: unknown[] = [];
		const eventModels: Model<Api>[] = [];
		const result = await streamAnthropic(
			model,
			normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
			{
				client: createFakeAnthropicClient(createSseResponse(minimalAnthropicEvents)),
				onProviderStreamEvent: async (event, eventModel) => {
					await Promise.resolve();
					providerEvents.push(event);
					eventModels.push(eventModel);
				},
			},
		).result();

		expect(result.stopReason).toBe("stop");
		expect(providerEvents.map((event) => (event as { type: string }).type)).toEqual([
			"message_start",
			"content_block_start",
			"content_block_delta",
			"content_block_stop",
			"message_delta",
			"message_stop",
		]);
		expect(eventModels).toEqual([model, model, model, model, model, model]);
	});

	it("uses the total reported by OpenRouter's Anthropic Messages endpoint (pi #9980)", async () => {
		const events = minimalAnthropicEvents.map((event) => ({ ...event }));
		const delta = JSON.parse(events[4].data) as {
			usage: Record<string, unknown>;
		};
		// These fields were captured from a production OpenRouter stream even though its
		// MessagesDeltaEvent OpenAPI schema and the Anthropic SDK omit them.
		delta.usage = {
			...delta.usage,
			cost: 0.004,
			is_byok: false,
			cost_details: { upstream_inference_cost: 0.003 },
		};
		events[4].data = JSON.stringify(delta);

		const model = {
			...getFixtureModel("openrouter", "anthropic/claude-haiku-4.5"),
			provider: "openrouter-work",
		};
		const result = await streamAnthropic(
			model,
			normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
			{ client: createFakeAnthropicClient(createSseResponse(events)) },
		).result();

		assert.equal(result.usage.cost.total, 0.004);
		assert.equal(result.usage.cost.totalFromProvider, true);
		assert.notEqual(
			result.usage.cost.input +
				result.usage.cost.output +
				result.usage.cost.cacheRead +
				result.usage.cost.cacheWrite,
			result.usage.cost.total,
		);
	});

	it("keeps signed thinking replayable when a proxy relabels the model", async () => {
		// Regression test for earendil-works/pi#9188.
		const model = getFixtureModel("anthropic", "claude-opus-5");
		const responseModel = "kimi-for-coding";
		const initialContext = normalizeContext({
			messages: [{ role: "user", content: "Hello", timestamp: 1 }],
		});
		const first = await streamAnthropic(model, initialContext, {
			client: createFakeAnthropicClient(
				createResponseModelSseResponse(responseModel, {
					type: "thinking",
					thinking: "reasoning",
					signature: "signature",
				}),
			),
		}).result();

		expect(first.model).toBe(model.id);
		expect(first.responseModel).toBe(responseModel);

		const transformed = transformMessages([...initialContext.messages, first], model);
		const replayedAssistant = transformed.find((message) => message.role === "assistant");
		expect(replayedAssistant?.content).toEqual([
			{ type: "thinking", thinking: "reasoning", thinkingSignature: "signature" },
		]);
	});

	it("uses a returned fallback model for cost attribution", async () => {
		const fallbackModel = "fallback-model";
		const model: Model<"anthropic-messages"> = {
			...getFixtureModel("anthropic", "claude-opus-5"),
			compat: {
				allowedFallbackModels: [
					{
						provider: "anthropic",
						model: fallbackModel,
						cost: { input: 3, output: 5, cacheRead: 0, cacheWrite: 0 },
					},
				],
			},
		};
		const result = await streamAnthropic(
			model,
			normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
			{
				client: createFakeAnthropicClient(
					createResponseModelSseResponse(fallbackModel, { type: "text", text: "done" }),
				),
			},
		).result();

		expect(result.model).toBe(model.id);
		expect(result.responseModel).toBe(fallbackModel);
		expect(result.usage.cost.input).toBeCloseTo(0.0003, 10);
		expect(result.usage.cost.output).toBeCloseTo(0.0001, 10);
	});

	it("records one redacted diagnostic using the serving model's dropped-thinking report", async () => {
		const events = minimalAnthropicEvents.map((event) => ({ ...event }));
		events[0].data = JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_transformations",
				model: "claude-fable-5-1",
				usage: { input_tokens: 12, output_tokens: 0 },
				input_transformations: [
					{ type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" },
				],
			},
		});
		const delta = JSON.parse(events[4].data) as Record<string, unknown>;
		delta.input_transformations = [
			{ type: "thinking_dropped", path: "messages.3.content.0", reason: "model_binding_mismatch" },
		];
		events[4].data = JSON.stringify(delta);
		const result = await streamAnthropic(
			getFixtureModel("anthropic", "claude-fable-5-1"),
			normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
			{ client: createFakeAnthropicClient(createSseResponse(events)) },
		).result();

		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics?.[0]).toEqual({
			type: "anthropic_input_transformations",
			timestamp: expect.any(Number),
			details: {
				droppedBlockCount: 1,
				reasons: ["model_binding_mismatch"],
				paths: ["messages.3.content.0"],
			},
		});
	});

	it("omits the interleaved-thinking beta when thinking is disabled", async () => {
		const betaHeader = await captureBetaHeader(getFixtureModel("openrouter", "anthropic/claude-haiku-4.5"), false);

		expect(betaHeader).not.toContain("interleaved-thinking-2025-05-14");
	});

	it("sends the interleaved-thinking beta when supported thinking is enabled", async () => {
		const betaHeader = await captureBetaHeader(getFixtureModel("anthropic", "claude-sonnet-4-5"), true);

		expect(betaHeader).toContain("interleaved-thinking-2025-05-14");
	});
	it("repairs malformed SSE JSON and malformed streamed tool JSON", async () => {
		const model = getFixtureModel("anthropic", "claude-haiku-4-5");
		const context = normalizeContext({
			messages: [{ role: "user", content: "Use the edit tool.", timestamp: Date.now() }],
			tools: [
				{
					name: "edit",
					description: "Edit a file.",
					parameters: Type.Object({
						path: Type.String(),
						text: Type.String(),
					}),
				},
			],
		});

		const malformedToolJsonDelta = String.raw`{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"A\H\",\"text\":\"col1	col2\"}"}}`;

		const response = createSseResponse([
			{
				event: "message_start",
				data: JSON.stringify({
					type: "message_start",
					message: {
						id: "msg_test",
						usage: {
							input_tokens: 12,
							output_tokens: 0,
							cache_read_input_tokens: 0,
							cache_creation_input_tokens: 0,
						},
					},
				}),
			},
			{
				event: "content_block_start",
				data: JSON.stringify({
					type: "content_block_start",
					index: 0,
					content_block: {
						type: "tool_use",
						id: "toolu_test",
						name: "edit",
						input: {},
					},
				}),
			},
			{ event: "content_block_delta", data: malformedToolJsonDelta },
			{
				event: "content_block_stop",
				data: JSON.stringify({ type: "content_block_stop", index: 0 }),
			},
			{
				event: "message_delta",
				data: JSON.stringify({
					type: "message_delta",
					delta: { stop_reason: "tool_use" },
					usage: {
						input_tokens: 12,
						output_tokens: 5,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 0,
					},
				}),
			},
			{
				event: "message_stop",
				data: JSON.stringify({ type: "message_stop" }),
			},
		]);

		const stream = streamAnthropic(model, context, {
			client: createFakeAnthropicClient(response),
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("toolUse");
		expect(result.errorMessage).toBeUndefined();

		const toolCall = result.content.find((block): block is ToolCall => block.type === "toolCall");
		expect(toolCall).toBeDefined();
		expect(toolCall?.arguments).toEqual({
			path: "A\\H",
			text: "col1\tcol2",
		});
	});

	it("keeps tool input sent complete in content_block_start when no input_json_delta follows (#4899)", async () => {
		const model = getFixtureModel("anthropic", "claude-haiku-4-5");
		const context = normalizeContext({
			messages: [{ role: "user", content: "Read a.txt.", timestamp: Date.now() }],
			tools: [{ name: "read", description: "Read a file.", parameters: Type.Object({ path: Type.String() }) }],
		});
		const usage = { input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
		const response = createSseResponse([
			{ event: "message_start", data: JSON.stringify({ type: "message_start", message: { id: "msg_1", usage } }) },
			{
				event: "content_block_start",
				data: JSON.stringify({
					type: "content_block_start",
					index: 0,
					content_block: { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a.txt" } },
				}),
			},
			{ event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 0 }) },
			{
				event: "content_block_start",
				data: JSON.stringify({
					type: "content_block_start",
					index: 1,
					content_block: { type: "tool_use", id: "toolu_2", name: "read", input: {} },
				}),
			},
			{
				event: "content_block_delta",
				data: JSON.stringify({
					type: "content_block_delta",
					index: 1,
					delta: { type: "input_json_delta", partial_json: '"not an object"' },
				}),
			},
			{ event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 1 }) },
			{
				event: "message_delta",
				data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage }),
			},
			{ event: "message_stop", data: JSON.stringify({ type: "message_stop" }) },
		]);

		const result = await streamAnthropic(model, context, { client: createFakeAnthropicClient(response) }).result();

		assert.equal(result.stopReason, "toolUse", result.errorMessage);
		const toolCalls = result.content.filter((block): block is ToolCall => block.type === "toolCall");
		const [complete, streamed] = toolCalls.map(({ id, name, arguments: args, argumentsError }) => ({
			id,
			name,
			args,
			argumentsError,
		}));
		assert.equal(toolCalls.length, 2);
		assert.deepEqual(complete, { id: "toolu_1", name: "read", args: { path: "a.txt" }, argumentsError: undefined });
		// Streamed input is still parsed from its deltas, which reports malformed arguments.
		assert.equal(streamed?.id, "toolu_2");
		assert.deepEqual(streamed?.args, {});
		assert.match(streamed?.argumentsError ?? "", /Tool arguments must be a JSON object/);
	});

	it("preserves content from content_block_start events", async () => {
		const model = getFixtureModel("anthropic", "claude-haiku-4-5");
		const context = normalizeContext({
			messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }],
		});
		const response = createSseResponse([
			{
				event: "message_start",
				data: JSON.stringify({
					type: "message_start",
					message: {
						id: "msg_initial_content",
						usage: {
							input_tokens: 12,
							output_tokens: 0,
							cache_read_input_tokens: 0,
							cache_creation_input_tokens: 0,
						},
					},
				}),
			},
			{
				event: "content_block_start",
				data: JSON.stringify({
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "Initial text" },
				}),
			},
			{
				event: "content_block_delta",
				data: JSON.stringify({
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: " plus delta" },
				}),
			},
			{ event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 0 }) },
			{
				event: "content_block_start",
				data: JSON.stringify({
					type: "content_block_start",
					index: 1,
					content_block: {
						type: "thinking",
						thinking: "Initial thinking",
						signature: "initial signature",
					},
				}),
			},
			{
				event: "content_block_delta",
				data: JSON.stringify({
					type: "content_block_delta",
					index: 1,
					delta: { type: "thinking_delta", thinking: " plus delta" },
				}),
			},
			{
				event: "content_block_delta",
				data: JSON.stringify({
					type: "content_block_delta",
					index: 1,
					delta: { type: "signature_delta", signature: " plus delta" },
				}),
			},
			{ event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 1 }) },
			{
				event: "message_delta",
				data: JSON.stringify({
					type: "message_delta",
					delta: { stop_reason: "end_turn" },
					usage: {
						input_tokens: 12,
						output_tokens: 5,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 0,
					},
				}),
			},
			{ event: "message_stop", data: JSON.stringify({ type: "message_stop" }) },
		]);

		const stream = streamAnthropic(model, context, {
			client: createFakeAnthropicClient(response),
		});
		const result = await stream.result();

		expect(result.content).toEqual([
			{ type: "text", text: "Initial text plus delta" },
			{
				type: "thinking",
				thinking: "Initial thinking plus delta",
				thinkingSignature: "initial signature plus delta",
			},
		]);
	});

	it("preserves refusal stop details from message_delta", async () => {
		const model = getFixtureModel("anthropic", "claude-fable-5");
		const context = normalizeContext({
			messages: [{ role: "user", content: "blocked request", timestamp: Date.now() }],
		});
		const explanation =
			"This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy. To learn more, provide feedback, or request an exemption based on how you use Claude, visit our help center: https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude.";
		const response = createSseResponse([
			{
				event: "message_start",
				data: JSON.stringify({
					type: "message_start",
					message: {
						id: "msg_01XFUDYJgAACzvnptvVoYEL",
						usage: {
							input_tokens: 412,
							output_tokens: 0,
							cache_read_input_tokens: 0,
							cache_creation_input_tokens: 0,
						},
					},
				}),
			},
			{
				event: "message_delta",
				data: JSON.stringify({
					type: "message_delta",
					delta: {
						stop_reason: "refusal",
						stop_details: {
							type: "refusal",
							category: "cyber",
							explanation,
						},
					},
					usage: {
						input_tokens: 412,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 0,
					},
				}),
			},
			{
				event: "message_stop",
				data: JSON.stringify({ type: "message_stop" }),
			},
		]);

		const stream = streamAnthropic(model, context, {
			client: createFakeAnthropicClient(response),
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("error");
		expect(result.rawStopReason).toBe("refusal");
		expect(result.errorMessage).toBe(explanation);
	});

	it("preserves sensitive stop reasons with a descriptive error message", async () => {
		const model = getFixtureModel("anthropic", "claude-haiku-4-5");
		const context = normalizeContext({
			messages: [{ role: "user", content: "blocked request", timestamp: Date.now() }],
		});
		const response = createSseResponse([
			{
				event: "message_start",
				data: JSON.stringify({
					type: "message_start",
					message: {
						id: "msg_sensitive",
						usage: {
							input_tokens: 12,
							output_tokens: 0,
							cache_read_input_tokens: 0,
							cache_creation_input_tokens: 0,
						},
					},
				}),
			},
			{
				event: "message_delta",
				data: JSON.stringify({
					type: "message_delta",
					delta: { stop_reason: "sensitive" },
					usage: {
						input_tokens: 12,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 0,
					},
				}),
			},
			{
				event: "message_stop",
				data: JSON.stringify({ type: "message_stop" }),
			},
		]);

		const stream = streamAnthropic(model, context, {
			client: createFakeAnthropicClient(response),
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("error");
		expect(result.rawStopReason).toBe("sensitive");
		expect(result.errorMessage).toBe("Provider stopped with: sensitive");
	});

	it("treats message_delta without usage as a no-op for usage accumulation", async () => {
		const model = getFixtureModel("anthropic", "claude-haiku-4-5");
		const context = normalizeContext({
			messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }],
		});
		const response = createSseResponse(
			minimalAnthropicEvents.map((event) =>
				event.event === "message_delta"
					? {
							event: "message_delta",
							data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
						}
					: event,
			),
		);

		const stream = streamAnthropic(model, context, {
			client: createFakeAnthropicClient(response),
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
		expect(result.usage.input).toBe(12);
		expect(result.usage.totalTokens).toBe(12);
	});

	it("cancels a stalled SSE body when the stream deadline aborts", async () => {
		const model = getFixtureModel("anthropic", "claude-haiku-4-5");
		const context: Context = {
			messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }],
		};
		let cancelled = false;
		const initialEvent = `event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_stalled",
				usage: { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			},
		})}\n\n`;
		const response = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(initialEvent));
				},
				cancel() {
					cancelled = true;
				},
			}),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);

		const result = await streamAnthropic(model, normalizeContext(context), {
			client: createFakeAnthropicClient(response),
			streamDeadlineMs: 25,
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("stream deadline exceeded");
		expect(cancelled).toBe(true);
	});

	it("ignores unknown SSE events after message_stop", async () => {
		const model = getFixtureModel("anthropic", "claude-haiku-4-5");
		const context = normalizeContext({
			messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }],
		});
		const response = createSseResponse([
			...minimalAnthropicEvents,
			{ event: "done", data: "[DONE]" },
			{ event: "proxy.stats", data: "not json" },
		]);

		const stream = streamAnthropic(model, context, {
			client: createFakeAnthropicClient(response),
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
	});
});
