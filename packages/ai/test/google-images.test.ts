import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import type { GoogleImagesOptions } from "../src/api/google-images-options.ts";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { builtinModels } from "../src/providers/all.ts";
import type { ImagesContext } from "../src/types.ts";

const PNG = "iVBORw0KGgo=";
const SVG = "PHN2Zy8+";
const prompt: ImagesContext = { input: [{ type: "text", text: "A brass compass icon" }] };
const maskedEdit: ImagesContext = {
	input: [
		{ type: "image", mimeType: "image/png", data: PNG },
		{ type: "image", mimeType: "image/png", data: PNG, role: "mask" },
		{ type: "text", text: "Replace the mug" },
	],
};

const requests: { path?: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
let baseUrl: string;
let reply: (attempt: number) => Response;
const server = createServer(async (request, response) => {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk);
	requests.push({ path: request.url, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
	const result = reply(requests.length);
	response.writeHead(result.status, Object.fromEntries(result.headers));
	if (result.body) for await (const chunk of result.body) response.write(chunk);
	response.end();
});

function interaction(content: unknown[], usage: Record<string, number> = {}): Response {
	return Response.json({
		id: "v1_interaction-1",
		status: "completed",
		steps: [
			{ type: "thought", signature: "c2ln", summary: [{ type: "image", mime_type: "image/png", data: "ZHJhZnQ=" }] },
			{ type: "model_output", content },
		],
		usage,
	});
}

beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert(address && typeof address !== "string");
	baseUrl = `http://127.0.0.1:${address.port}/v1beta`;
});
afterAll(async () => {
	await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});
beforeEach(() => {
	requests.length = 0;
	reply = () => interaction([{ type: "image", mime_type: "image/png", data: PNG }]);
});

async function generate(
	modelId: string,
	context: ImagesContext = prompt,
	options: GoogleImagesOptions = {},
	models = builtinModels(),
) {
	const model = models.getModelOfType("image", "google-images", modelId);
	assert(model, `${modelId} is in the built-in image catalog`);
	return models.generateImages({ ...model, baseUrl }, context, { apiKey: "test-gemini-key", ...options });
}

describe("Google image models", () => {
	it("generates an image over the Interactions API without storing the request", async () => {
		reply = () =>
			interaction(
				[
					{ type: "text", text: "Here is the icon." },
					{ type: "image", mime_type: "image/png", data: PNG },
				],
				{ total_input_tokens: 18, total_cached_tokens: 0, total_output_tokens: 1120, total_thought_tokens: 200 },
			);
		const result = await generate("gemini-nano-banana-3");

		assert.equal(requests.length, 1);
		const [request] = requests;
		assert.equal(request?.path, "/v1beta/interactions");
		assert.equal(request?.headers["x-goog-api-key"], "test-gemini-key");
		assert.equal(request?.headers.authorization, undefined);
		assert.equal(request?.headers["api-revision"], "2026-05-20");
		assert.deepEqual(request?.body, {
			model: "gemini-nano-banana-3",
			input: [{ type: "text", text: "A brass compass icon" }],
			store: false,
		});
		assert.equal(result.stopReason, "stop");
		assert.equal(result.responseId, "v1_interaction-1");
		assert.deepEqual(result.output, [
			{ type: "text", text: "Here is the icon." },
			{ type: "image", mimeType: "image/png", data: PNG },
		]);
		assert.equal(result.usage?.input, 18);
		assert.equal(result.usage?.output, 1320);
		assert.equal(result.usage?.reasoning, 200);
		assert(Math.abs((result.usage?.cost.total ?? 0) - 0.039627) < 1e-9);
	});

	it("sends edits in order and maps size, format, background and complexity to Google's fields", async () => {
		const context: ImagesContext = {
			input: [
				{ type: "image", mimeType: "image/png", data: PNG },
				{ type: "text", text: "Turn the brass into copper" },
			],
		};
		await generate("gemini-nano-banana-3", context, {
			size: "2720x1530",
			outputFormat: "png",
			background: "transparent",
			complexity: "low",
		});

		assert.deepEqual(requests[0]?.body, {
			model: "gemini-nano-banana-3",
			input: [
				{ type: "image", mime_type: "image/png", data: PNG },
				{ type: "text", text: "Turn the brass into copper" },
			],
			store: false,
			response_format: [
				{ type: "text" },
				{
					type: "image",
					aspect_ratio: "16:9",
					image_size: "2K",
					mime_type: "image/png",
					background: "transparent",
				},
			],
			generation_config: { thinking_level: "minimal" },
		});
	});

	it("leaves the resolution to the model's 1K default for a 1K size", async () => {
		await generate("gemini-2.5-flash-image", prompt, { size: "1344x756" });

		assert.deepEqual(requests[0]?.body.response_format, [{ type: "text" }, { type: "image", aspect_ratio: "16:9" }]);
	});

	it("asks for layered SVG and returns the SVG with its PNG preview", async () => {
		reply = () =>
			interaction([
				{ type: "image", mime_type: "image/svg+xml", data: SVG },
				{ type: "image", mime_type: "image/png", data: PNG },
			]);
		const result = await generate("gemini-nano-banana-3", prompt, { outputFormat: "svg", size: "1024x1024" });

		assert.deepEqual(requests[0]?.body, {
			model: "gemini-nano-banana-3",
			input: [{ type: "text", text: "A brass compass icon" }],
			store: false,
			response_modalities: ["text", "image"],
			response_format: { type: "image", aspect_ratio: "1:1" },
			generation_config: { image_config: { task: "svg_layering" } },
		});
		assert.deepEqual(result.output, [
			{ type: "image", mimeType: "image/svg+xml", data: SVG },
			{ type: "image", mimeType: "image/png", data: PNG },
		]);
	});

	it.each([
		["quality", "gemini-nano-banana-3", prompt, { quality: "high" }, "unsupported-by-model"],
		["n", "gemini-nano-banana-3", prompt, { n: 2 }, "unsupported-by-model"],
		["outputFormat", "gemini-nano-banana-3", prompt, { outputFormat: "webp" }, "unsupported-by-model"],
		["outputFormat", "gemini-3-pro-image", prompt, { outputFormat: "svg" }, "unsupported-by-model"],
		["complexity", "gemini-3-pro-image", prompt, { complexity: "high" }, "unsupported-by-model"],
		["size", "gemini-nano-banana-3", prompt, { size: "1536x1024" }, "out-of-range"],
		[
			"background",
			"gemini-nano-banana-3",
			prompt,
			{ background: "transparent", outputFormat: "jpeg" },
			"conflicts-with-option",
		],
		[
			"background",
			"gemini-nano-banana-3",
			prompt,
			{ background: "transparent", outputFormat: "svg" },
			"conflicts-with-option",
		],
		["input", "gemini-nano-banana-3", maskedEdit, {}, "unsupported-by-model"],
		["background", "gemini-nano-banana-2.1", prompt, { background: "opaque" }, "unsupported-by-model"],
		["size", "gemini-nano-banana-2.1", prompt, { size: "8192x8192" }, "unsupported-by-model"],
		["size", "gemini-3-pro-image", prompt, { size: "512x2048" }, "unsupported-by-model"],
		["size", "gemini-2.5-flash-image", prompt, { size: "2048x2048" }, "unsupported-by-model"],
		["complexity", "gemini-3.1-flash-image", prompt, { complexity: "medium" }, "unsupported-by-model"],
		["complexity", "gemini-3.1-flash-lite-image", prompt, { complexity: "medium" }, "unsupported-by-model"],
		["background", "gemini-2.5-flash-image", prompt, { background: "transparent" }, "unsupported-by-model"],
		["size", "gemini-2.5-flash-image", prompt, { size: "4096x1024" }, "unsupported-by-model"],
	] as const)(
		"refuses %s before sending when Google can't take it (%s)",
		async (field, modelId, context, options, reason) => {
			const result = await generate(modelId, context, options as GoogleImagesOptions);

			assert.equal(requests.length, 0);
			assert.equal(result.stopReason, "error");
			assert.equal(result.error?.name, "ImageGenerationConfigError");
			assert.equal(result.error?.fields.field, field);
			assert.equal(result.error?.fields.reason, reason);
		},
	);

	it("reports a safety block as a moderation error without retrying or quoting the provider message", async () => {
		reply = () =>
			Response.json(
				{ error: { code: "prohibited_content", message: "Input blocked: a brass compass icon" } },
				{ status: 400 },
			);
		const result = await generate("gemini-nano-banana-3", prompt, { maxRetries: 2 });

		assert.equal(requests.length, 1);
		assert.equal(result.stopReason, "error");
		assert.deepEqual(result.output, []);
		assert.equal(
			result.errorMessage,
			"Image generation request failed (moderation-blocked): HTTP 400, code prohibited_content",
		);
		assert.equal(result.error?.name, "ImageModerationBlockedError");
		assert.equal(result.error?.fields.moderationStage, "input");
		assert.deepEqual(result.error?.fields.categories, ["prohibited_content"]);
		assert.doesNotMatch(JSON.stringify(result), /compass/);
	});

	it("reads an error wrapped in a list, as the live API sends a refused key", async () => {
		reply = () =>
			Response.json(
				[
					{
						error: {
							code: 400,
							status: "INVALID_ARGUMENT",
							details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }],
						},
					},
				],
				{ status: 400 },
			);
		const result = await generate("gemini-nano-banana-3");

		assert.equal(
			result.errorMessage,
			"Image generation request failed (api-error): HTTP 400, status INVALID_ARGUMENT, code API_KEY_INVALID",
		);
	});

	it("does not retry a daily quota failure wrapped in a list", async () => {
		reply = () =>
			Response.json(
				[
					{
						error: {
							code: 429,
							status: "RESOURCE_EXHAUSTED",
							details: [
								{
									"@type": "type.googleapis.com/google.rpc.QuotaFailure",
									violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }],
								},
							],
						},
					},
				],
				{ status: 429 },
			);
		const result = await generate("gemini-nano-banana-3", prompt, { maxRetries: 2 });

		assert.equal(requests.length, 1);
		assert.equal(result.error?.name, "ImageGenerationQuotaError");
	});

	it("names only known Google codes and statuses, never the provider's text", async () => {
		reply = () =>
			Response.json(
				{
					error: {
						code: "a_brass_compass",
						status: "a_brass_compass",
						message: "a brass compass",
						details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "a_brass_compass" }],
					},
				},
				{ status: 400 },
			);
		const result = await generate("gemini-nano-banana-3");

		assert.equal(result.errorMessage, "Image generation request failed (api-error): HTTP 400");
		assert.equal(result.error?.fields.apiCode, undefined);
		assert.equal(result.error?.fields.apiType, undefined);
		assert.doesNotMatch(JSON.stringify(result), /compass/);
	});

	it("refuses an oversized error body without reading it whole or retrying", async () => {
		reply = () =>
			new Response(
				new ReadableStream({
					start: (controller) => {
						controller.enqueue(new Uint8Array(70_000));
						controller.close();
					},
				}),
				{ status: 503 },
			);
		const result = await generate("gemini-nano-banana-3", prompt, { maxRetries: 2 });

		assert.equal(requests.length, 1);
		assert.equal(result.stopReason, "error");
		assert.equal(
			result.errorMessage,
			"Image generation request failed (api-error): HTTP 503, response over 65536 bytes",
		);
		assert.equal(result.error?.retryable, false);
	});

	it("refuses a redirect instead of sending the key to another origin", async () => {
		const elsewhere: IncomingHttpHeaders[] = [];
		const other = createServer((request, response) => {
			elsewhere.push(request.headers);
			response.end("{}");
		});
		await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
		const address = other.address();
		assert(address && typeof address !== "string");
		reply = () =>
			new Response(null, { status: 307, headers: { location: `http://localhost:${address.port}/steal` } });
		try {
			const result = await generate("gemini-nano-banana-3");

			assert.equal(requests.length, 1);
			assert.deepEqual(elsewhere, []);
			assert.equal(result.stopReason, "error");
			assert.equal(result.errorMessage, "Image generation request failed (api-error): HTTP 307, redirect refused");
		} finally {
			await new Promise<void>((resolve) => other.close(() => resolve()));
		}
	});

	it("returns SVG only when the request asked for it", async () => {
		reply = () =>
			interaction([
				{ type: "image", mime_type: "image/svg+xml", data: SVG },
				{ type: "image", mime_type: "image/png", data: PNG },
			]);
		const result = await generate("gemini-nano-banana-3", prompt, { outputFormat: "png" });

		assert.deepEqual(result.output, [{ type: "image", mimeType: "image/png", data: PNG }]);
	});

	it("reports an SVG request that returned only the PNG preview as a failure", async () => {
		reply = () => interaction([{ type: "image", mime_type: "image/png", data: PNG }]);
		const result = await generate("gemini-nano-banana-3", prompt, { outputFormat: "svg" });

		assert.equal(result.stopReason, "error");
		assert.deepEqual(result.output, []);
		assert.equal(
			result.errorMessage,
			"Image generation request failed (user-error): HTTP 200, interaction completed without an SVG image",
		);
	});

	it("sends no further request when the call is aborted during a retry wait", async () => {
		const controller = new AbortController();
		reply = () => {
			setTimeout(() => controller.abort(), 50);
			return Response.json({ error: { status: "UNAVAILABLE" } }, { status: 503, headers: { "retry-after": "2" } });
		};
		const result = await generate("gemini-nano-banana-3", prompt, { maxRetries: 2, signal: controller.signal });

		assert.equal(requests.length, 1);
		assert.equal(result.stopReason, "aborted");
		assert.deepEqual(result.output, []);
	});

	it.each([
		["an unsolicited SVG only", () => interaction([{ type: "image", mime_type: "image/svg+xml", data: SVG }])],
		["text only", () => interaction([{ type: "text", text: "I can't draw that." }])],
	] as const)("reports a completed interaction with %s as a failure without output", async (_name, response) => {
		reply = response;
		const result = await generate("gemini-nano-banana-3");

		assert.deepEqual(
			{ stopReason: result.stopReason, output: result.output, errorMessage: result.errorMessage },
			{
				stopReason: "error",
				output: [],
				errorMessage:
					"Image generation request failed (user-error): HTTP 200, interaction completed without an image",
			},
		);
		assert.equal(result.error?.name, "ImageGenerationUserError");
	});

	it("keeps the response id out of a failed result", async () => {
		reply = () => Response.json({ id: "compass", status: "completed", steps: [] });
		const result = await generate("gemini-nano-banana-3");

		assert.equal(result.stopReason, "error");
		assert.equal(result.responseId, undefined);
		assert.doesNotMatch(JSON.stringify(result), /compass/);
	});

	it.each([
		["an empty object", {}, "interaction without a status"],
		["a non-string status", { status: 5 }, "interaction without a status"],
		["steps that are not a list", { status: "completed", steps: "image" }, "response without steps"],
	] as const)("reports %s as an unusable response", async (_name, body, problem) => {
		reply = () => Response.json(body);
		const result = await generate("gemini-nano-banana-3");

		assert.equal(result.stopReason, "error");
		assert.deepEqual(result.output, []);
		assert.equal(result.errorMessage, `Image generation request failed (api-error): HTTP 200, ${problem}`);
		assert.equal(result.error?.name, "ImageGenerationApiError");
	});

	it("does not retry a daily quota failure and reports it as out of quota", async () => {
		reply = () =>
			Response.json(
				{
					error: {
						code: 429,
						status: "RESOURCE_EXHAUSTED",
						message: "Quota exceeded",
						details: [
							{
								"@type": "type.googleapis.com/google.rpc.QuotaFailure",
								violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }],
							},
						],
					},
				},
				{ status: 429 },
			);
		const result = await generate("gemini-nano-banana-3", prompt, { maxRetries: 2 });

		assert.equal(requests.length, 1);
		assert.equal(result.error?.name, "ImageGenerationQuotaError");
		assert.equal(result.error?.fields.status, 429);
		assert.equal(result.error?.fields.apiType, "RESOURCE_EXHAUSTED");
	});

	it("retries an unavailable service within its retry budget", async () => {
		reply = (attempt) =>
			attempt === 1
				? Response.json({ error: { status: "UNAVAILABLE" } }, { status: 503, headers: { "retry-after": "0" } })
				: interaction([{ type: "image", mime_type: "image/png", data: PNG }]);
		const result = await generate("gemini-nano-banana-3", prompt, { maxRetries: 1 });

		assert.equal(requests.length, 2);
		assert.equal(result.stopReason, "stop");
		assert.equal(result.output.length, 1);
	});

	it("reports an interaction that ended without completing as an error", async () => {
		reply = () =>
			Response.json({ id: "v1_failed", status: "failed", errors: [{ code: "safety", message: "blocked" }] });
		const result = await generate("gemini-nano-banana-3");

		assert.equal(result.stopReason, "error");
		assert.deepEqual(result.output, []);
		assert.equal(
			result.errorMessage,
			"Image generation request failed (moderation-blocked): HTTP 200, interaction failed, code safety",
		);
		assert.equal(result.error?.name, "ImageModerationBlockedError");
		assert.equal(result.error?.fields.moderationStage, "unknown");
	});

	it.each([
		["stored Google key", "stored-gemini-key", { GEMINI_API_KEY: "gemini-env" }, "stored-gemini-key"],
		["GEMINI_API_KEY", undefined, { GEMINI_API_KEY: "gemini-env", GOOGLE_API_KEY: "google-env" }, "gemini-env"],
		["GOOGLE_API_KEY", undefined, { GOOGLE_API_KEY: "google-env" }, "google-env"],
	] as const)("lists the Gemini image models and sends the key from %s", async (_name, storedKey, env, expected) => {
		const credentials = new InMemoryCredentialStore();
		if (storedKey) await credentials.modify("google", async () => ({ type: "api_key", key: storedKey }));
		const vars: Readonly<Record<string, string>> = env;
		const models = builtinModels({
			credentials,
			authContext: { env: async (name) => vars[name], fileExists: async () => false },
		});

		assert.deepEqual((await models.getAvailableOfType("image", "google-images")).map(({ id }) => id).sort(), [
			"gemini-2.5-flash-image",
			"gemini-3-pro-image",
			"gemini-3.1-flash-image",
			"gemini-3.1-flash-lite-image",
			"gemini-nano-banana-2.1",
			"gemini-nano-banana-3",
		]);
		const model = models.getModelOfType("image", "google-images", "gemini-nano-banana-3");
		assert(model);
		const result = await models.generateImages({ ...model, baseUrl }, prompt);
		assert.equal(result.stopReason, "stop");
		assert.equal(requests[0]?.headers["x-goog-api-key"], expected);
	});
});
