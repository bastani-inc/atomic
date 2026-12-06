import assert from "node:assert/strict";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { normalizeContext } from "../src/compat.ts";
import type { Model } from "../src/types.ts";

type CapturedHeaders = Headers | string[][] | Record<string, string | readonly string[] | undefined> | undefined;

interface CapturedResponsesPayload {
	prompt_cache_key?: string;
	session_id?: string;
	tools?: Array<{ name?: string; strict?: boolean }>;
}

function getHeader(headers: CapturedHeaders, name: string): string | null {
	if (!headers) return null;
	if (headers instanceof Headers) return headers.get(name);

	const lowerName = name.toLowerCase();
	if (Array.isArray(headers)) {
		const match = headers.find((entry) => Array.isArray(entry) && entry[0]?.toLowerCase() === lowerName);
		if (!match || !Array.isArray(match)) return null;
		return match[1] ?? null;
	}

	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() !== lowerName) continue;
		if (value == null) return null;
		return typeof value === "string" ? value : Array.isArray(value) ? value.join(", ") : String(value);
	}
	return null;
}

async function captureOpenAIResponseHeaders(
	options: Parameters<typeof streamOpenAIResponses>[2],
	model: Model<"openai-responses"> = getFixtureModel("openai", "gpt-5.4"),
): Promise<{
	sessionId: string | null;
	clientRequestId: string | null;
	xSessionId: string | null;
	legacySessionId: string | null;
}> {
	const captured = {
		sessionId: null as string | null,
		clientRequestId: null as string | null,
		xSessionId: null as string | null,
		legacySessionId: null as string | null,
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
		captured.sessionId = getHeader(init?.headers as CapturedHeaders, "session-id");
		captured.legacySessionId = getHeader(init?.headers as CapturedHeaders, "session_id");
		captured.clientRequestId = getHeader(init?.headers as CapturedHeaders, "x-client-request-id");
		captured.xSessionId = getHeader(init?.headers as CapturedHeaders, "x-session-id");
		return new Response("data: [DONE]\n\n", {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	});

	const stream = streamOpenAIResponses(
		model,
		normalizeContext({
			systemPrompt: "sys",
			messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
		}),
		{ apiKey: "sk-test-key", ...options },
	);

	for await (const event of stream) {
		if (event.type === "done" || event.type === "error") break;
	}

	return captured;
}

describe("openai-responses provider defaults", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("omits reasoning for a Copilot model whose thinking map lists no off effort, when no reasoning is requested (earendil-works/pi#2567)", async () => {
		const model: Model<"openai-responses"> = {
			...getFixtureModel("github-copilot", "gpt-6-luna"),
			thinkingLevelMap: undefined,
		};
		let capturedPayload: unknown;

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("data: [DONE]\n\n", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
		);

		const stream = streamOpenAIResponses(
			model,
			normalizeContext({
				systemPrompt: "sys",
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			}),
			{
				apiKey: "sk-test-key",
				onPayload: (payload) => {
					capturedPayload = payload;
				},
			},
		);

		for await (const event of stream) {
			if (event.type === "done" || event.type === "error") break;
		}

		expect(capturedPayload).not.toBeNull();
		expect(capturedPayload).not.toMatchObject({
			reasoning: expect.anything(),
		});
	});

	it("forwards required tool choice", async () => {
		let capturedPayload: unknown;

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("data: [DONE]\n\n", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
		);

		const stream = streamOpenAIResponses(
			getFixtureModel("openai", "gpt-5.6-luna"),
			normalizeContext({
				messages: [
					{
						role: "user",
						content: "Do not call ping. Respond with text instead.",
						timestamp: Date.now(),
					},
				],
				tools: [
					{
						name: "ping",
						description: "Ping",
						parameters: Type.Object({ value: Type.String() }),
					},
				],
			}),
			{
				apiKey: "sk-test-key",
				toolChoice: "required",
				onPayload: (payload) => {
					capturedPayload = payload;
				},
			},
		);

		for await (const event of stream) {
			if (event.type === "done" || event.type === "error") break;
		}

		// gpt-5.6-luna declares its tools in additional_tools items; tool_choice applies to them.
		expect(capturedPayload).toMatchObject({
			tool_choice: "required",
			input: [{ type: "additional_tools", tools: [expect.objectContaining({ name: "ping" })] }, expect.anything()],
		});
	});

	it.each([
		["openai", "gpt-5.4"],
		["openai", "gpt-5.5"],
		["opencode", "gpt-5.5"],
	] as const)("declares %s %s tools at the top level (earendil-works/pi#11415)", async (provider, id) => {
		let capturedPayload: { tools?: Array<{ name?: string }>; input?: Array<{ type?: string }> } | undefined;

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("data: [DONE]\n\n", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
		);

		const stream = streamOpenAIResponses(
			getFixtureModel(provider, id),
			normalizeContext({
				messages: [{ role: "user", content: "Ping.", timestamp: Date.now() }],
				tools: [{ name: "ping", description: "Ping", parameters: Type.Object({ value: Type.String() }) }],
			}),
			{
				apiKey: "sk-test-key",
				onPayload: (payload) => {
					capturedPayload = payload as typeof capturedPayload;
				},
			},
		);

		for await (const event of stream) {
			if (event.type === "done" || event.type === "error") break;
		}

		assert.deepEqual(
			capturedPayload?.tools?.map((tool) => tool.name),
			["ping"],
		);
		assert.equal(
			capturedPayload?.input?.some((item) => item.type === "additional_tools"),
			false,
		);
	});

	it("sets strict mode explicitly for Cloudflare OpenAI Responses tools", async () => {
		const model = getFixtureModel("cloudflare-ai-gateway", "gpt-5.6-sol");
		let capturedPayload: CapturedResponsesPayload | undefined;

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("data: [DONE]\n\n", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
		);

		const stream = streamOpenAIResponses(
			model,
			normalizeContext({
				messages: [{ role: "user", content: "Use a tool.", timestamp: Date.now() }],
				tools: [
					{
						name: "ordinary",
						description: "An ordinary tool",
						parameters: Type.Object({
							path: Type.String(),
							offset: Type.Optional(Type.Number()),
						}),
					},
					{
						name: "constrained",
						description: "A constrained tool",
						parameters: Type.Object({ value: Type.String() }),
						constrainedSampling: { type: "json_schema", strict: "prefer" },
					},
				],
			}),
			{
				apiKey: "sk-test-key",
				onPayload: (payload) => {
					capturedPayload = payload as CapturedResponsesPayload;
				},
			},
		);

		for await (const event of stream) {
			if (event.type === "done" || event.type === "error") break;
		}

		expect(model.compat?.supportsStrictMode).toBe(true);
		expect(capturedPayload?.tools).toEqual([
			expect.objectContaining({ name: "ordinary", strict: false }),
			expect.objectContaining({ name: "constrained", strict: true }),
		]);
	});

	it.each(["gpt-6.2-sol", "gpt-6-luna"] as const)(
		"declares GitHub Copilot %s tools as strict: false, so the backend requires no optional property (#7188)",
		async (id) => {
			const model = getFixtureModel("github-copilot", id);
			let capturedPayload:
				| {
						tools?: Array<{ name?: string; strict?: unknown }>;
						input?: Array<{ type?: string; tools?: unknown[] }>;
				  }
				| undefined;

			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response("data: [DONE]\n\n", {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
			);

			const stream = streamOpenAIResponses(
				model,
				normalizeContext({
					messages: [{ role: "user", content: "Search for TODO.", timestamp: Date.now() }],
					tools: [
						{
							name: "search",
							description: "Search",
							parameters: Type.Object({
								pattern: Type.String(),
								action: Type.Optional(Type.String({ enum: ["wait"] })),
							}),
						},
						{
							name: "read",
							description: "Read",
							parameters: Type.Object({ path: Type.String() }, { additionalProperties: false }),
							constrainedSampling: { type: "json_schema", strict: "prefer" },
						},
					],
				}),
				{
					apiKey: "sk-test-key",
					onPayload: (payload) => {
						capturedPayload = payload as typeof capturedPayload;
					},
				},
			);

			for await (const event of stream) {
				if (event.type === "done" || event.type === "error") break;
			}

			const declared = [
				...(capturedPayload?.tools ?? []),
				...(capturedPayload?.input ?? []).flatMap((item) =>
					item.type === "additional_tools"
						? ((item.tools ?? []) as Array<{ name?: string; strict?: unknown }>)
						: [],
				),
			];
			// These models don't support strict mode, so even the tool that prefers strict sampling is sent strict: false.
			assert.equal(model.compat?.supportsStrictMode, undefined);
			assert.deepEqual(
				declared.map((tool) => [tool.name, tool.strict]),
				[
					["search", false],
					["read", false],
				],
			);
		},
	);

	it.each([
		"gpt-5.1",
		"gpt-5.2",
		"gpt-5.3-codex",
		"gpt-5.4",
		"gpt-5.4-mini",
		"gpt-5.4-nano",
		"gpt-5.5",
		"gpt-5.6-sol",
		"gpt-5.6-terra",
		"gpt-5.6-luna",
		"gpt-6-sol",
		"gpt-6-luna",
	] as const)("sends none reasoning effort for OpenAI %s when no reasoning is requested", async (modelId) => {
		const model = getFixtureModel("openai", modelId);
		let capturedPayload: unknown;

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("data: [DONE]\n\n", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
		);

		const stream = streamOpenAIResponses(
			model,
			normalizeContext({
				systemPrompt: "sys",
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			}),
			{
				apiKey: "sk-test-key",
				onPayload: (payload) => {
					capturedPayload = payload;
				},
			},
		);

		for await (const event of stream) {
			if (event.type === "done" || event.type === "error") break;
		}

		expect(capturedPayload).toMatchObject({
			reasoning: { effort: "none" },
		});
	});

	it.each([
		["gpt-5", "minimal"],
		["gpt-5-mini", "minimal"],
		["gpt-5-nano", "minimal"],
		["gpt-5-pro", "high"],
		["gpt-5.2-pro", "medium"],
		["gpt-5.4-pro", "medium"],
		["gpt-5.5-pro", "medium"],
	] as const)(
		"sends OpenAI %s its lowest effort, %s, when no reasoning is requested and off is unsupported (#4545)",
		async (modelId, effort) => {
			const model = getFixtureModel("openai", modelId);
			let capturedPayload: unknown;

			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response("data: [DONE]\n\n", {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
			);

			const stream = streamOpenAIResponses(
				model,
				normalizeContext({
					systemPrompt: "sys",
					messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
				}),
				{
					apiKey: "sk-test-key",
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				},
			);

			for await (const event of stream) {
				if (event.type === "done" || event.type === "error") break;
			}

			expect(capturedPayload).toMatchObject({
				reasoning: { effort, summary: "auto" },
			});
		},
	);

	it("sets cache-affinity headers for official OpenAI Responses requests with a sessionId", async () => {
		const captured = await captureOpenAIResponseHeaders({ sessionId: "session-123" });

		expect(captured.sessionId).toBe("session-123");
		expect(captured.legacySessionId).toBeNull();
	});

	it("clamps prompt_cache_key to OpenAI's 64-character limit", async () => {
		const sessionId = "x".repeat(67);
		let capturedPayload: Pick<CapturedResponsesPayload, "prompt_cache_key"> | undefined;
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("data: [DONE]\n\n", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
		);

		const stream = streamOpenAIResponses(
			getFixtureModel("openai", "gpt-5.4"),
			normalizeContext({
				systemPrompt: "sys",
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			}),
			{
				apiKey: "sk-test-key",
				sessionId,
				onPayload: (payload) => {
					capturedPayload = payload as Pick<CapturedResponsesPayload, "prompt_cache_key">;
				},
			},
		);

		for await (const event of stream) {
			if (event.type === "done" || event.type === "error") break;
		}

		expect(capturedPayload?.prompt_cache_key).toBe("x".repeat(64));
	});

	it("keeps session affinity without adding request tracing on a proxy Responses endpoint (#6794)", async () => {
		const proxyModel: Model<"openai-responses"> = {
			...getFixtureModel("openai", "gpt-5.4"),
			provider: "opencode",
			baseUrl: "https://proxy.example.com/v1",
		};
		const captured = await captureOpenAIResponseHeaders({ sessionId: "session-123" }, proxyModel);

		expect(captured.sessionId).toBe("session-123");
		expect(captured.clientRequestId).toBeNull();
	});

	it("uses OpenRouter session-affinity header when configured", async () => {
		const proxyModel: Model<"openai-responses"> = {
			...getFixtureModel("openai", "gpt-5.4"),
			provider: "proxy",
			baseUrl: "https://proxy.example.com/v1",
			compat: { sessionAffinityFormat: "openrouter" },
		};
		let capturedPayload: CapturedResponsesPayload | undefined;
		const captured = await captureOpenAIResponseHeaders(
			{
				sessionId: "session-proxy",
				onPayload: (payload) => {
					capturedPayload = payload as CapturedResponsesPayload;
				},
			},
			proxyModel,
		);

		expect(captured.sessionId).toBeNull();
		expect(captured.clientRequestId).toBeNull();
		expect(captured.xSessionId).toBe("session-proxy");
		expect(capturedPayload?.session_id).toBeUndefined();
		expect(capturedPayload?.prompt_cache_key).toBe("session-proxy");
	});

	it("auto-detects OpenRouter session-affinity header for OpenRouter Responses endpoints", async () => {
		const openRouterModel: Model<"openai-responses"> = {
			...getFixtureModel("openai", "gpt-5.4"),
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
		};
		let capturedPayload: CapturedResponsesPayload | undefined;
		const captured = await captureOpenAIResponseHeaders(
			{
				sessionId: "session-openrouter",
				onPayload: (payload) => {
					capturedPayload = payload as CapturedResponsesPayload;
				},
			},
			openRouterModel,
		);

		expect(captured.sessionId).toBeNull();
		expect(captured.clientRequestId).toBeNull();
		expect(captured.xSessionId).toBe("session-openrouter");
		expect(capturedPayload?.session_id).toBeUndefined();
		expect(capturedPayload?.prompt_cache_key).toBe("session-openrouter");
	});

	it("uses OpenAI no-session format when configured", async () => {
		const proxyModel: Model<"openai-responses"> = {
			...getFixtureModel("openai", "gpt-5.4"),
			provider: "proxy",
			baseUrl: "https://proxy.example.com/v1",
			compat: { sessionAffinityFormat: "openai-nosession" },
		};
		let capturedPayload: CapturedResponsesPayload | undefined;
		const captured = await captureOpenAIResponseHeaders(
			{
				sessionId: "session-proxy",
				onPayload: (payload) => {
					capturedPayload = payload as CapturedResponsesPayload;
				},
			},
			proxyModel,
		);

		expect(captured.sessionId).toBeNull();
		expect(captured.clientRequestId).toBe("session-proxy");
		expect(captured.xSessionId).toBeNull();
		expect(capturedPayload?.session_id).toBeUndefined();
		expect(capturedPayload?.prompt_cache_key).toBe("session-proxy");
	});

	it("uses OpenAI no-session format for OpenCode Responses models", async () => {
		const model = getFixtureModel("opencode", "gpt-5.4");
		let capturedPayload: CapturedResponsesPayload | undefined;
		const captured = await captureOpenAIResponseHeaders(
			{
				sessionId: "session-opencode",
				onPayload: (payload) => {
					capturedPayload = payload as CapturedResponsesPayload;
				},
			},
			model,
		);

		expect(model.compat?.sessionAffinityFormat).toBe("openai-nosession");
		expect(captured.sessionId).toBeNull();
		expect(captured.clientRequestId).toBe("session-opencode");
		expect(captured.xSessionId).toBeNull();
		expect(capturedPayload?.prompt_cache_key).toBe("session-opencode");
	});

	it("can omit OpenAI session-id header while preserving other affinity data", async () => {
		const proxyModel: Model<"openai-responses"> = {
			...getFixtureModel("openai", "gpt-5.4"),
			provider: "opencode",
			baseUrl: "https://proxy.example.com/v1",
			compat: { sessionAffinityFormat: "openai-nosession" },
		};
		let capturedPayload: CapturedResponsesPayload | undefined;
		const captured = await captureOpenAIResponseHeaders(
			{
				sessionId: "session-123",
				onPayload: (payload) => {
					capturedPayload = payload as CapturedResponsesPayload;
				},
			},
			proxyModel,
		);

		expect(captured.sessionId).toBeNull();
		expect(captured.clientRequestId).toBe("session-123");
		expect(capturedPayload?.prompt_cache_key).toBe("session-123");
	});

	it("lets explicit headers override the default OpenAI cache-affinity headers", async () => {
		const captured = await captureOpenAIResponseHeaders({
			sessionId: "session-123",
			headers: {
				"session-id": "override-session",
				"x-client-request-id": "override-request",
			},
		});

		expect(captured.sessionId).toBe("override-session");
		expect(captured.clientRequestId).toBe("override-request");
	});

	it("keeps tracing enabled with OpenAI cache affinity disabled (#6794)", async () => {
		const captured = await captureOpenAIResponseHeaders({ cacheRetention: "none", sessionId: "session-123" });

		expect(captured.sessionId).toBeNull();
		expect(captured.clientRequestId).toMatch(/^[\x20-\x7e]{1,512}$/);
	});

	it.each([
		["gpt-5.4", "priority", "priority", 2],
		["gpt-5.5", "priority", "priority", 2.5],
		["gpt-5.5", "flex", "flex", 0.5],
		// GPT-6 models report Fast mode as "fast" even when "priority" is requested (#10034)
		["gpt-6-luna", "priority", "fast", 2],
		["gpt-6-luna", "fast", "fast", 2],
		["gpt-6-luna", "fast", undefined, 2],
	] as const)(
		"applies %s cost multiplier for requested %s and returned %s service tier",
		async (modelId, serviceTier, responseServiceTier, multiplier) => {
			const model = getFixtureModel("openai", modelId);
			const tokenCount = 100_000;
			const tokenScale = tokenCount / 1_000_000;
			const sse = `${[
				`data: ${JSON.stringify({
					type: "response.completed",
					response: {
						status: "completed",
						service_tier: responseServiceTier,
						usage: {
							input_tokens: tokenCount,
							output_tokens: tokenCount,
							total_tokens: tokenCount * 2,
							input_tokens_details: { cached_tokens: 0 },
						},
					},
				})}`,
			].join("\n\n")}\n\n`;

			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(sse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
			);

			const stream = streamOpenAIResponses(
				model,
				normalizeContext({
					systemPrompt: "sys",
					messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
				}),
				{ apiKey: "sk-test-key", serviceTier },
			);

			const result = await stream.result();

			expect(result.usage.cost.input).toBeCloseTo(model.cost.input * multiplier * tokenScale, 12);
			expect(result.usage.cost.output).toBeCloseTo(model.cost.output * multiplier * tokenScale, 12);
			expect(result.usage.cost.total).toBeCloseTo(
				(model.cost.input + model.cost.output) * multiplier * tokenScale,
				12,
			);
		},
	);

	it("routes a fast variant to its base upstream model and prices it against that base", async () => {
		const base = getFixtureModel("openai", "gpt-5.5");
		// A fast variant keeps its canonical `-fast` id; `fastRoute` names the upstream model.
		const fast: Model<"openai-responses"> = {
			...base,
			id: "gpt-5.5-fast",
			fastRoute: { baseModelId: "gpt-5.5", upstreamModelId: "gpt-5.5", serviceTier: "priority" },
		};
		const tokenCount = 100_000;
		const tokenScale = tokenCount / 1_000_000;
		let capturedPayload: { model?: string; service_tier?: string } | undefined;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			capturedPayload = JSON.parse(String(init?.body)) as { model?: string; service_tier?: string };
			const sse = `data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					service_tier: "priority",
					usage: {
						input_tokens: tokenCount,
						output_tokens: tokenCount,
						total_tokens: tokenCount * 2,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}\n\n`;
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});

		// No `serviceTier` option: the tier comes from the model, which is what a standalone
		// `Models`/`ModelRuntime` caller relies on (the `*Simple` whitelist drops the option).
		const stream = streamOpenAIResponses(
			fast,
			normalizeContext({ systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }),
			{ apiKey: "sk-test-key" },
		);
		const result = await stream.result();

		// The wire carries the base upstream model plus the tier.
		expect(capturedPayload?.model).toBe("gpt-5.5");
		expect(capturedPayload?.service_tier).toBe("priority");
		// The recorded assistant message keeps the canonical `-fast` identity.
		expect(result.model).toBe("gpt-5.5-fast");
		// Pricing keys on the base model, so gpt-5.5's 2.5x rate survives the rename.
		expect(result.usage.cost.input).toBe(base.cost.input * 2.5 * tokenScale);
		expect(result.usage.cost.total).toBe((base.cost.input + base.cost.output) * 2.5 * tokenScale);
		expect(result.usage.cost.totalFromProvider).toBe(false);
	});

	it.each(["gpt-6-sol", "gpt-6-luna"] as const)(
		"prices a %s fast variant at 2x when the response reports the fast tier by name",
		async (modelId) => {
			const base = getFixtureModel("openai", modelId);
			const fast: Model<"openai-responses"> = {
				...base,
				id: `${modelId}-fast`,
				fastRoute: { baseModelId: modelId, upstreamModelId: modelId, serviceTier: "priority" },
			};
			const tokenCount = 100_000;
			const tokenScale = tokenCount / 1_000_000;
			let capturedPayload: { model?: string; service_tier?: string } | undefined;
			vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
				capturedPayload = JSON.parse(String(init?.body)) as { model?: string; service_tier?: string };
				const sse = `data: ${JSON.stringify({
					type: "response.completed",
					response: {
						status: "completed",
						service_tier: "fast",
						usage: {
							input_tokens: tokenCount,
							output_tokens: tokenCount,
							total_tokens: tokenCount * 2,
							input_tokens_details: { cached_tokens: 0 },
						},
					},
				})}\n\n`;
				return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
			});

			const result = await streamOpenAIResponses(
				fast,
				normalizeContext({
					systemPrompt: "sys",
					messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
				}),
				{ apiKey: "sk-test-key" },
			).result();

			expect(capturedPayload?.model).toBe(modelId);
			expect(capturedPayload?.service_tier).toBe("priority");
			expect(result.model).toBe(`${modelId}-fast`);
			expect(result.usage.cost.input).toBeCloseTo(base.cost.input * 2 * tokenScale, 12);
			expect(result.usage.cost.total).toBeCloseTo((base.cost.input + base.cost.output) * 2 * tokenScale, 12);
		},
	);

	/**
	 * The route is the authority: a per-request option cannot downgrade a fast variant, because fast
	 * versus normal is model identity and the request is still recorded and billed as the fast one.
	 * A normal model, which declares no tier, keeps honoring the option exactly as before.
	 */
	/**
	 * A GitHub Copilot fast variant declares no tier: it sends its own advertised `-fast` model ID and
	 * must carry no OpenAI service-tier field at all. Route *presence*, not just its declared value,
	 * has to be the discriminator — otherwise a caller's option leaks a tier onto a Copilot request and
	 * the priority cost multiplier with it.
	 */
	it.each([
		["gpt-5.2", "priority"],
		["gpt-5.2", "flex"],
		["gpt-5.2", "default"],
		["gpt-6-astra", "priority"],
	] as const)(
		"emits no service tier for a Copilot %s fast route even when a request asks for %s",
		async (modelId, requested) => {
			const base = getFixtureModel("openai", "gpt-5.5");
			const copilotFast: Model<"openai-responses"> = {
				...base,
				id: `${modelId}-fast`,
				provider: "github-copilot",
				// No `serviceTier`: Copilot routes by its own advertised model ID.
				fastRoute: { baseModelId: modelId, upstreamModelId: `${modelId}-fast` },
			};
			const tokenCount = 100_000;
			const tokenScale = tokenCount / 1_000_000;
			let capturedPayload: { model?: string; service_tier?: string } | undefined;
			vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
				capturedPayload = JSON.parse(String(init?.body)) as { model?: string; service_tier?: string };
				const sse = `data: ${JSON.stringify({
					type: "response.completed",
					response: {
						status: "completed",
						usage: {
							input_tokens: tokenCount,
							output_tokens: tokenCount,
							total_tokens: tokenCount * 2,
							input_tokens_details: { cached_tokens: 0 },
						},
					},
				})}\n\n`;
				return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
			});

			const result = await streamOpenAIResponses(
				copilotFast,
				normalizeContext({
					systemPrompt: "sys",
					messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
				}),
				{ apiKey: "sk-test-key", serviceTier: requested },
			).result();

			expect(capturedPayload?.model).toBe(`${modelId}-fast`);
			expect(capturedPayload?.service_tier).toBeUndefined();
			// No tier means no tier multiplier either.
			expect(result.usage.cost.input).toBe(base.cost.input * tokenScale);
		},
	);

	it.each([
		["null", null],
		["an array", []],
		["a primitive", "invalid"],
	] as const)("rejects %s returned by a payload hook for a fast route", async (_label, replacement) => {
		const base = getFixtureModel("openai", "gpt-5.5");
		const fast: Model<"openai-responses"> = {
			...base,
			id: "gpt-5.5-fast",
			fastRoute: { baseModelId: "gpt-5.5", upstreamModelId: "gpt-5.5", serviceTier: "priority" },
		};
		const fetchMock = vi.spyOn(globalThis, "fetch");

		const result = await streamOpenAIResponses(
			fast,
			normalizeContext({ systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }),
			{ apiKey: "sk-test-key", onPayload: () => replacement as never },
		).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain('A request hook changed payload for fast model "openai/gpt-5.5-fast"');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		["subscription_sharing_usage_limit_exceeded", "Check your ChatGPT usage: https://chatgpt.com/settings/usage"],
		["subscription_sharing_workplace_individual_usage_limit_exceeded", "Ask your workspace admin to increase it"],
	] as const)("explains the ChatGPT usage limit error %s", async (code, hint) => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ error: { code, message: "Usage limit reached." } }), {
					status: 429,
					headers: { "content-type": "application/json" },
				}),
		);

		const result = await streamOpenAIResponses(
			getFixtureModel("openai", "gpt-5.5"),
			normalizeContext({ systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }),
			{ apiKey: "sk-test-key", maxRetries: 2, maxRetryDelayMs: 1 },
		).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(code);
		expect(result.errorMessage).toContain(hint);
	});

	it("does not attach a ChatGPT usage limit hint when another structured error code quotes the name", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						error: {
							code: "server_error",
							message: "Context mentioned subscription_sharing_usage_limit_exceeded in prose.",
						},
					}),
					{
						status: 500,
						headers: { "content-type": "application/json" },
					},
				),
		);

		const result = await streamOpenAIResponses(
			getFixtureModel("openai", "gpt-5.5"),
			normalizeContext({ systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }),
			{ apiKey: "sk-test-key", maxRetries: 0, maxRetryDelayMs: 1 },
		).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).not.toContain("Check your ChatGPT usage");
	});

	it("omits an unadvertised ultrafast tier instead of throwing", async () => {
		const model = getFixtureModel("openai", "gpt-5.5");
		let capturedPayload: { model?: string; service_tier?: string } | undefined;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			capturedPayload = JSON.parse(String(init?.body)) as { model?: string; service_tier?: string };
			const sse = `data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 1,
						output_tokens: 1,
						total_tokens: 2,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}\n\n`;
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});

		const result = await streamOpenAIResponses(
			model,
			normalizeContext({ systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }),
			{ apiKey: "sk-test-key", serviceTier: "ultrafast" },
		).result();

		expect(result.stopReason).toBe("stop");
		expect(capturedPayload?.model).toBe("gpt-5.5");
		expect(capturedPayload?.service_tier).toBeUndefined();
	});

	async function streamAstra(
		model: Model<"openai-responses">,
		options: { serviceTier?: "priority" | "ultrafast" },
		responseServiceTier: string | undefined,
	) {
		let capturedPayload: { model?: string; service_tier?: string } | undefined;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			capturedPayload = JSON.parse(String(init?.body)) as { model?: string; service_tier?: string };
			const sse = `data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					service_tier: responseServiceTier,
					usage: {
						input_tokens: 100_000,
						output_tokens: 10_000,
						total_tokens: 110_000,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}\n\n`;
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});
		const result = await streamOpenAIResponses(
			model,
			normalizeContext({ systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }),
			{ apiKey: "sk-test-key", ...options },
		).result();
		return { result, payload: capturedPayload };
	}

	it("sends GPT-6 Astra's advertised ultrafast tier and prices it at the published Ultrafast rates", async () => {
		const { result, payload } = await streamAstra(
			getFixtureModel("openai", "gpt-6-astra"),
			{ serviceTier: "ultrafast" },
			"ultrafast",
		);

		expect(result.stopReason).toBe("stop");
		expect(payload?.model).toBe("gpt-6-astra");
		expect(payload?.service_tier).toBe("ultrafast");
		expect(result.usage.cost.input).toBeCloseTo(6, 10);
		expect(result.usage.cost.output).toBeCloseTo(3, 10);
	});

	it("omits a Fast tier the OpenAI API model does not advertise", async () => {
		const { payload } = await streamAstra(
			getFixtureModel("openai", "gpt-5-nano"),
			{ serviceTier: "priority" },
			undefined,
		);

		expect(payload?.service_tier).toBeUndefined();
	});

	it("bills a Fast route that OpenAI served at Standard at the base rates", async () => {
		const base = getFixtureModel("openai", "gpt-6-astra");
		const fast: Model<"openai-responses"> = {
			...base,
			id: "gpt-6-astra-fast",
			fastRoute: { baseModelId: "gpt-6-astra", upstreamModelId: "gpt-6-astra", serviceTier: "priority" },
		};
		const { result, payload } = await streamAstra(fast, {}, "default");

		expect(payload?.service_tier).toBe("priority");
		expect(result.usage.cost.input).toBeCloseTo(1, 10);
		expect(result.usage.cost.output).toBeCloseTo(0.5, 10);
	});

	it.each([
		["gpt-5.5-fast", "default", "priority", 2.5],
		["gpt-5.5-fast", "flex", "priority", 2.5],
		["gpt-5.5", "default", "default", 1],
		["gpt-5.5", "flex", "flex", 0.5],
	] as const)("%s asked for %s serializes %s", async (modelId, requested, expectedTier, multiplier) => {
		const base = getFixtureModel("openai", "gpt-5.5");
		const model: Model<"openai-responses"> =
			modelId === "gpt-5.5"
				? base
				: {
						...base,
						id: modelId,
						fastRoute: { baseModelId: "gpt-5.5", upstreamModelId: "gpt-5.5", serviceTier: "priority" },
					};
		const tokenCount = 100_000;
		const tokenScale = tokenCount / 1_000_000;
		let capturedPayload: { service_tier?: string } | undefined;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			capturedPayload = JSON.parse(String(init?.body)) as { service_tier?: string };
			const sse = `data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: tokenCount,
						output_tokens: tokenCount,
						total_tokens: tokenCount * 2,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}\n\n`;
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});

		const result = await streamOpenAIResponses(
			model,
			normalizeContext({ systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }),
			{ apiKey: "sk-test-key", serviceTier: requested },
		).result();

		expect(capturedPayload?.service_tier).toBe(expectedTier);
		// Pricing follows the resolved tier, so a fast variant cannot be billed at the requested rate.
		expect(result.usage.cost.input).toBe(base.cost.input * multiplier * tokenScale);
	});
});

describe("openai-responses max_output_tokens compat", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("sends max_output_tokens by default", async () => {
		let capturedPayload: { max_output_tokens?: number } | undefined;

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("data: [DONE]\n\n", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
		);

		const stream = streamOpenAIResponses(
			getFixtureModel("openai", "gpt-5.4"),
			normalizeContext({
				systemPrompt: "sys",
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			}),
			{
				apiKey: "sk-test-key",
				maxTokens: 1024,
				onPayload: (payload) => {
					capturedPayload = payload as { max_output_tokens?: number };
				},
			},
		);

		for await (const event of stream) {
			if (event.type === "done" || event.type === "error") break;
		}

		expect(capturedPayload?.max_output_tokens).toBe(1024);
	});

	it("omits max_output_tokens when supportsMaxOutputTokens is false", async () => {
		const baseModel = getFixtureModel("openai", "gpt-5.4");
		const model: Model<"openai-responses"> = {
			...baseModel,
			compat: { ...baseModel.compat, supportsMaxOutputTokens: false },
		};
		let capturedPayload: { max_output_tokens?: number } | undefined;

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("data: [DONE]\n\n", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
		);

		const stream = streamOpenAIResponses(
			model,
			normalizeContext({
				systemPrompt: "sys",
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			}),
			{
				apiKey: "sk-test-key",
				maxTokens: 1024,
				onPayload: (payload) => {
					capturedPayload = payload as { max_output_tokens?: number };
				},
			},
		);

		for await (const event of stream) {
			if (event.type === "done" || event.type === "error") break;
		}

		expect(capturedPayload?.max_output_tokens).toBeUndefined();
	});
});
