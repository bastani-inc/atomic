import Anthropic from "@anthropic-ai/sdk";
import { context as otelContext, propagation as otelPropagation, type TextMapPropagator } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import { stream as streamAnthropic, streamSimple } from "../src/compat.ts";
import type { Context, Model, SimpleStreamOptions } from "../src/types.ts";

interface AnthropicTemperaturePayload {
	temperature?: number;
}

class PayloadCaptured extends Error {
	constructor() {
		super("payload captured");
		this.name = "PayloadCaptured";
	}
}

function makeContext(): Context {
	return {
		messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	};
}

function makeCustomModel(compat?: Model<"anthropic-messages">["compat"]): Model<"anthropic-messages"> {
	return {
		id: "vendor--claude-opus-4-7",
		name: "Vendor Proxy Opus 4.7",
		api: "anthropic-messages",
		provider: "vendor-proxy",
		baseUrl: "http://127.0.0.1:9",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 32000,
		compat,
	};
}

async function capturePayload(
	model: Model<"anthropic-messages">,
	options?: SimpleStreamOptions,
): Promise<AnthropicTemperaturePayload> {
	let capturedPayload: AnthropicTemperaturePayload | undefined;

	const payloadCaptureModel: Model<"anthropic-messages"> = {
		...model,
		baseUrl: "http://127.0.0.1:9",
	};

	const s = streamSimple(payloadCaptureModel, makeContext(), {
		...options,
		apiKey: "fake-key",
		onPayload: (payload) => {
			capturedPayload = payload as AnthropicTemperaturePayload;
			throw new PayloadCaptured();
		},
	});

	await s.result();

	if (!capturedPayload) {
		throw new Error("Expected payload to be captured before request failure");
	}

	return capturedPayload;
}

function sseOkResponse(): Response {
	const sse = [
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: { id: "msg_wire", usage: { input_tokens: 1, output_tokens: 0 } },
		})}\n`,
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 1 },
		})}\n`,
		`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n`,
	].join("\n");
	return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function captureWireRequest(
	model: Model<"anthropic-messages">,
	options?: SimpleStreamOptions,
): Promise<{ headers: Headers; body: Record<string, unknown> }> {
	let capturedHeaders: Headers | undefined;
	let capturedBody: Record<string, unknown> | undefined;

	const s = streamSimple({ ...model, baseUrl: "http://127.0.0.1:9" }, makeContext(), {
		apiKey: "fake-key",
		...options,
		maxRetries: 0,
		fetch: async (input, init) => {
			const request = new Request(input, init);
			capturedHeaders = new Headers(request.headers);
			capturedBody = JSON.parse(await request.text()) as Record<string, unknown>;
			return sseOkResponse();
		},
	});

	const result = await s.result();
	expect(result.stopReason).toBe("stop");
	if (!capturedHeaders || !capturedBody) {
		throw new Error("Expected wire request to be captured");
	}
	return { headers: capturedHeaders, body: capturedBody };
}

describe("Anthropic API version and auth headers (@anthropic-ai/sdk v1)", () => {
	it("uses anthropic-version 2026-10-21 and preserves x-api-key for plain API keys when no sampling parameter is sent", async () => {
		const { headers, body } = await captureWireRequest(getFixtureModel("anthropic", "claude-opus-4-7"), {
			temperature: 0,
		});

		expect(body.temperature).toBeUndefined();
		expect(headers.get("anthropic-version")).toBe("2026-10-21");
		expect(headers.get("x-api-key")).toBe("fake-key");
		expect(headers.has("authorization")).toBe(false);
	});

	it("preserves Bearer Authorization without x-api-key for OAuth tokens and explicit Authorization headers", async () => {
		const oauth = await captureWireRequest(getFixtureModel("anthropic", "claude-sonnet-4-6"), {
			apiKey: "sk-ant-oat01-fixture-token",
		});
		expect(oauth.headers.get("authorization")).toBe("Bearer sk-ant-oat01-fixture-token");
		expect(oauth.headers.has("x-api-key")).toBe(false);

		const headerAuth = await captureWireRequest(getFixtureModel("anthropic", "claude-sonnet-4-6"), {
			apiKey: undefined,
			headers: { Authorization: "Bearer explicit-gateway-token" },
		});
		expect(headerAuth.headers.get("authorization")).toBe("Bearer explicit-gateway-token");
		expect(headerAuth.headers.has("x-api-key")).toBe(false);
	});

	it("falls back to anthropic-version 2023-06-01 when temperature is sent on a supported model", async () => {
		const { headers, body } = await captureWireRequest(getFixtureModel("anthropic", "claude-sonnet-4-6"), {
			temperature: 0,
		});

		expect(body.temperature).toBe(0);
		expect(headers.get("anthropic-version")).toBe("2023-06-01");
	});

	it("uses anthropic-version 2026-10-21 on a temperature-capable model when temperature is omitted", async () => {
		const { headers, body } = await captureWireRequest(getFixtureModel("anthropic", "claude-sonnet-4-6"));

		expect(body.temperature).toBeUndefined();
		expect(headers.get("anthropic-version")).toBe("2026-10-21");
	});

	it("respects an explicit caller anthropic-version header even when temperature is set", async () => {
		const fromOptions = await captureWireRequest(getFixtureModel("anthropic", "claude-sonnet-4-6"), {
			temperature: 0,
			headers: { "anthropic-version": "2026-10-21" },
		});
		expect(fromOptions.headers.get("anthropic-version")).toBe("2026-10-21");

		const fromModel = await captureWireRequest(
			{
				...getFixtureModel("anthropic", "claude-sonnet-4-6"),
				headers: { "Anthropic-Version": "2025-01-01" },
			},
			{ temperature: 0 },
		);
		expect(fromModel.headers.get("anthropic-version")).toBe("2025-01-01");
	});

	it("respects explicit anthropic-version null override without re-injecting 2023-06-01", async () => {
		const { headers } = await captureWireRequest(
			{
				...getFixtureModel("anthropic", "claude-sonnet-4-6"),
				headers: { "Anthropic-Version": "2025-01-01" },
			},
			{
				temperature: 0,
				headers: { "anthropic-version": null },
			},
		);

		expect(headers.has("anthropic-version")).toBe(false);
	});

	it("respects anthropic-version defaultHeaders on a caller-supplied SDK client", async () => {
		const model = { ...getFixtureModel("anthropic", "claude-sonnet-4-6"), baseUrl: "http://127.0.0.1:9" };
		const runWithClient = async (defaultHeaders?: Record<string, string | null>) => {
			let captured: Headers | undefined;
			const client = new Anthropic({
				apiKey: "fake-key",
				baseURL: "http://127.0.0.1:9",
				defaultHeaders,
				maxRetries: 0,
				fetch: async (input, init) => {
					captured = new Headers(new Request(input, init).headers);
					return sseOkResponse();
				},
			});
			const result = await streamAnthropic(model, makeContext(), { client, temperature: 0, maxRetries: 0 }).result();
			expect(result.stopReason).toBe("stop");
			if (!captured) throw new Error("Expected request headers to be captured");
			return captured;
		};

		const pinned = await runWithClient({ "anthropic-version": "2025-01-01" });
		expect(pinned.get("anthropic-version")).toBe("2025-01-01");

		const nulled = await runWithClient({ "anthropic-version": null });
		expect(nulled.has("anthropic-version")).toBe(false);

		const unpinned = await runWithClient();
		expect(unpinned.get("anthropic-version")).toBe("2023-06-01");
	});

	it("switches to 2023-06-01 when onPayload adds top_p or top_k", async () => {
		const { headers, body } = await captureWireRequest(getFixtureModel("anthropic", "claude-sonnet-4-6"), {
			onPayload: (payload) => ({ ...(payload as Record<string, unknown>), top_p: 0.9 }),
		});

		expect(body.top_p).toBe(0.9);
		expect(headers.get("anthropic-version")).toBe("2023-06-01");
	});

	it("keeps header-owned Cloudflare gateway auth without sending Authorization or x-api-key", async () => {
		const { headers } = await captureWireRequest(getFixtureModel("anthropic", "claude-sonnet-4-6"), {
			apiKey: undefined,
			headers: {
				"cf-aig-authorization": "Bearer gateway-token",
				Authorization: null,
				"x-api-key": null,
			},
		});

		expect(headers.get("cf-aig-authorization")).toBe("Bearer gateway-token");
		expect(headers.has("authorization")).toBe(false);
		expect(headers.has("x-api-key")).toBe(false);
	});

	it("disables ambient SDK OpenTelemetry tracing and propagation even when env vars and a global propagator are active", async () => {
		const prevOtel = process.env.ANTHROPIC_OPEN_TELEMETRY;
		const prevProp = process.env.ANTHROPIC_OPEN_TELEMETRY_PROPAGATION;
		const prevMode = process.env.ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE;
		let injected = false;
		const testPropagator: TextMapPropagator = {
			inject(_ctx, carrier, setter) {
				injected = true;
				setter.set(carrier, "traceparent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
			},
			extract: (ctx) => ctx,
			fields: () => ["traceparent"],
		};
		process.env.ANTHROPIC_OPEN_TELEMETRY = "true";
		process.env.ANTHROPIC_OPEN_TELEMETRY_PROPAGATION = "true";
		process.env.ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE = "content";
		otelPropagation.setGlobalPropagator(testPropagator);
		try {
			const { headers } = await otelContext.with(otelContext.active(), () =>
				captureWireRequest(getFixtureModel("anthropic", "claude-sonnet-4-6")),
			);
			expect(injected).toBe(false);
			expect(headers.has("traceparent")).toBe(false);
		} finally {
			otelPropagation.disable();
			if (prevOtel === undefined) delete process.env.ANTHROPIC_OPEN_TELEMETRY;
			else process.env.ANTHROPIC_OPEN_TELEMETRY = prevOtel;
			if (prevProp === undefined) delete process.env.ANTHROPIC_OPEN_TELEMETRY_PROPAGATION;
			else process.env.ANTHROPIC_OPEN_TELEMETRY_PROPAGATION = prevProp;
			if (prevMode === undefined) delete process.env.ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE;
			else process.env.ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE = prevMode;
		}
	});
});

describe("Anthropic temperature compatibility", () => {
	it("omits temperature for Claude Opus 4.7", async () => {
		const payload = await capturePayload(getFixtureModel("anthropic", "claude-opus-4-7"), { temperature: 0 });

		expect(payload.temperature).toBeUndefined();
	});

	it("omits temperature for Claude Opus 4.8", async () => {
		const payload = await capturePayload(getFixtureModel("anthropic", "claude-opus-4-8"), { temperature: 0 });

		expect(payload.temperature).toBeUndefined();
	});

	it("omits default temperature for Claude Opus 4.7", async () => {
		const payload = await capturePayload(getFixtureModel("anthropic", "claude-opus-4-7"), { temperature: 1 });

		expect(payload.temperature).toBeUndefined();
	});

	it("omits temperature for Claude Sonnet 5", async () => {
		const payload = await capturePayload(getFixtureModel("anthropic", "claude-sonnet-5"), { temperature: 0 });

		expect(payload.temperature).toBeUndefined();
	});

	it("keeps temperature for Claude Opus 4.6", async () => {
		const payload = await capturePayload(getFixtureModel("anthropic", "claude-opus-4-6"), { temperature: 0 });

		expect(payload.temperature).toBe(0);
	});

	// "On Claude Fable 5.1, Claude Mythos 5.1, Claude Fable 5, ... non-default `temperature`,
	// `top_p`, or `top_k` values return a 400 error on every request, regardless of whether
	// thinking is used." https://platform.claude.com/docs/en/build-with-claude/thinking
	it("omits temperature for Claude Fable 5.1", async () => {
		const payload = await capturePayload(getFixtureModel("anthropic", "claude-fable-5-1"), { temperature: 0 });

		expect(payload.temperature).toBeUndefined();
	});

	it("omits default temperature for Claude Fable 5.1", async () => {
		const payload = await capturePayload(getFixtureModel("anthropic", "claude-fable-5-1"), { temperature: 1 });

		expect(payload.temperature).toBeUndefined();
	});

	it("omits temperature for Claude Fable 5", async () => {
		const payload = await capturePayload(getFixtureModel("anthropic", "claude-fable-5"), { temperature: 0 });

		expect(payload.temperature).toBeUndefined();
	});

	it("keeps temperature for Claude Sonnet 4.6", async () => {
		const payload = await capturePayload(getFixtureModel("anthropic", "claude-sonnet-4-6"), { temperature: 0 });

		expect(payload.temperature).toBe(0);
	});

	it("omits temperature for custom models with supportsTemperature disabled", async () => {
		const payload = await capturePayload(makeCustomModel({ supportsTemperature: false }), { temperature: 0 });

		expect(payload.temperature).toBeUndefined();
	});
});
