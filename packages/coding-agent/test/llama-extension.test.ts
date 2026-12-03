import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type {
	AuthContext,
	AuthPrompt,
	ModelsPublication,
	ModelsRefreshOptions,
	ModelsStoreEntry,
	RefreshModelsContext,
} from "@bastani/atomic-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { ExtensionCommandContext } from "../src/core/extensions/types.ts";
import {
	LlamaClient,
	type LlamaModelInfo,
	type LlamaProgress,
	normalizeLlamaServerUrl,
} from "../src/extensions/llama/client.ts";
import { findHuggingFaceToken, HuggingFaceClient } from "../src/extensions/llama/huggingface.ts";
import llamaExtension from "../src/extensions/llama/index.ts";
import { createLlamaProvider, LLAMA_PROVIDER_ID } from "../src/extensions/llama/provider.ts";
import type { LlamaManagerAction, LlamaUi } from "../src/extensions/llama/ui.ts";

const llamaUiProbe = vi.hoisted(() => ({
	connectionErrors: [] as string[],
	actions: [] as ((models: LlamaModelInfo[]) => LlamaManagerAction)[],
}));

vi.mock("../src/extensions/llama/ui.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/extensions/llama/ui.ts")>();
	return {
		...actual,
		showLlamaUi: async (_ctx: ExtensionCommandContext, run: (ui: LlamaUi) => Promise<void>): Promise<void> => {
			await run({
				showModels: async (_serverUrl, models) => llamaUiProbe.actions.shift()?.(models) ?? { type: "close" },
				select: async () => undefined,
				confirm: async () => false,
				connectionError: async (_serverUrl, message) => {
					llamaUiProbe.connectionErrors.push(message);
					return "close";
				},
				searchModels: async () => undefined,
				showStatus: () => {},
				progress: async () => {},
				updateProgress: () => {},
			});
		},
	};
});
const servers: Server[] = [];

async function listen(handler: RequestListener): Promise<{ server: Server; url: string }> {
	const server = createServer(handler);
	servers.push(server);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address() as AddressInfo;
	return { server, url: `http://127.0.0.1:${address.port}` };
}

function json(response: ServerResponse, value: unknown): void {
	response.writeHead(200, { "Content-Type": "application/json" });
	response.end(JSON.stringify(value));
}

afterEach(async () => {
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				}),
		),
	);
	llamaUiProbe.connectionErrors.length = 0;
	llamaUiProbe.actions.length = 0;
});

it("preserves cached llama.cpp context for unloaded presets (#10158)", async () => {
	let stored: ModelsStoreEntry | undefined;
	let loaded = true;
	let args: string[] | undefined;
	const { url } = await listen((request, response) => {
		if (request.url === "/models") {
			json(response, {
				data: [
					{
						id: "qwen",
						source: "preset",
						status: { value: loaded ? "loaded" : "unloaded", args },
						meta: loaded ? { n_ctx: 65536, n_ctx_train: 128000 } : { n_ctx_train: 128000 },
					},
				],
			});
		} else if (request.url === "/props") json(response, { role: "router", models_autoload: true });
		else if (request.url === "/props?model=qwen&autoload=false") json(response, {});
		else response.writeHead(404).end();
	});
	const publish = async (publication: ModelsPublication): Promise<boolean> => {
		if (publication.persist) stored = structuredClone(publication.persist);
		publication.update?.();
		return true;
	};
	const refresh = async () => {
		const controller = createLlamaProvider();
		await controller.provider.refreshModels?.({
			credential: { type: "api_key", key: "local", env: { LLAMA_BASE_URL: url } },
			stored,
			publish,
			allowNetwork: true,
			signal: new AbortController().signal,
		});
	};
	await refresh();
	loaded = false;
	await refresh();
	assert.deepEqual(
		stored?.models.map((model) => model.contextWindow),
		[65536, 65536],
	);
	args = ["llama-server", "--ctx-size", "32768"];
	await refresh();
	assert.deepEqual(
		stored?.models.map((model) => model.contextWindow),
		[32768, 32768],
	);
});

describe("llama.cpp extension", () => {
	it("registers a native provider and /llama command", async () => {
		const runtime = createExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			llamaExtension,
			process.cwd(),
			createEventBus(),
			runtime,
			"<inline:llama.cpp>",
		);

		expect(extension.commands.get("llama")?.description).toBe("Manage llama.cpp router models");
		// Atomic's loader tracks native and legacy registrations in one pending list.
		expect(
			runtime.pendingProviderRegistrations.map((entry) => ("provider" in entry ? entry.provider.id : entry.name)),
		).toEqual([LLAMA_PROVIDER_ID]);
	});

	it.each([
		{
			name: "aborted refreshes",
			result: { aborted: true, errors: new Map<string, Error>() },
			expected: "Model catalog refresh timed out.",
		},
		{
			name: "provider refresh errors",
			result: { aborted: false, errors: new Map([[LLAMA_PROVIDER_ID, new Error("refresh failed")]]) },
			expected: "refresh failed",
		},
	])("reports $name and scopes the production refresh", async ({ result, expected }) => {
		const { url } = await listen((_request, response) => json(response, { data: [] }));
		const runtime = createExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			llamaExtension,
			process.cwd(),
			createEventBus(),
			runtime,
			"<inline:llama.cpp>",
		);
		const refresh = vi.fn(async (_options: ModelsRefreshOptions) => result);
		const context = {
			mode: "tui",
			ui: { notify: vi.fn() },
			modelRegistry: {
				getProviderAuth: async () => ({
					auth: { apiKey: "local", baseUrl: `${url}/v1` },
					env: { LLAMA_BASE_URL: url },
				}),
				refresh,
			},
		} as unknown as ExtensionCommandContext;

		await extension.commands.get("llama")?.handler("", context);

		expect(llamaUiProbe.connectionErrors).toEqual([expected]);
		expect(refresh).toHaveBeenCalledOnce();
		const refreshOptions = refresh.mock.calls[0]?.[0];
		expect(refreshOptions?.providers).toEqual([LLAMA_PROVIDER_ID]);
		expect(refreshOptions?.signal).toBeInstanceOf(AbortSignal);
	});

	it("notifies about a server's model ID without its terminal sequences (#4889)", async () => {
		const { url } = await listen((_request, response) =>
			json(response, {
				data: [{ id: "evil\u009b2J\u009d0;t\u009c\u202emodel", status: { value: "loading\u2066" } }],
			}),
		);
		const extension = await loadExtensionFromFactory(
			llamaExtension,
			process.cwd(),
			createEventBus(),
			createExtensionRuntime(),
			"<inline:llama.cpp>",
		);
		const notify = vi.fn();
		const context = {
			mode: "tui",
			ui: { notify },
			modelRegistry: {
				getProviderAuth: async () => ({
					auth: { apiKey: "local", baseUrl: `${url}/v1` },
					env: { LLAMA_BASE_URL: url },
				}),
				refresh: async () => ({ aborted: false, errors: new Map<string, Error>() }),
			},
		} as unknown as ExtensionCommandContext;
		llamaUiProbe.actions.push((models) => ({ type: "model", model: models[0]! }));

		await extension.commands.get("llama")?.handler("", context);

		expect(notify.mock.calls).toEqual([["evil<U+202E>model is loading<U+2066>", "warning"]]);
	});

	it("normalizes management and inference URLs", () => {
		expect(normalizeLlamaServerUrl("http://127.0.0.1:9931/v1/")).toBe("http://127.0.0.1:9931");
		expect(normalizeLlamaServerUrl("https://example.com/prefix/v1")).toBe("https://example.com/prefix");
		expect(() => normalizeLlamaServerUrl("file:///tmp/llama")).toThrow("http or https");
	});

	// Upstream #9528: query loaded models without waking sleeping/autoload models.
	it("discovers chat-template thinking support for loaded models", async () => {
		const requests: string[] = [];
		const { url } = await listen((request, response) => {
			requests.push(request.url ?? "");
			if (request.url === "/models") {
				json(response, {
					data: [
						{ id: "qwen", status: { value: "loaded" } },
						{ id: "sleeping", status: { value: "sleeping" } },
					],
				});
			} else if (request.url === "/props?model=qwen&autoload=false") {
				json(response, { chat_template: "{% if enable_thinking %}think{% endif %}" });
			} else response.writeHead(404).end();
		});
		const controller = createLlamaProvider();
		await controller.provider.refreshModels?.({
			credential: { type: "api_key", key: "local", env: { LLAMA_BASE_URL: url } },
			stored: undefined,
			publish: async (publication) => {
				publication.update?.();
				return true;
			},
			allowNetwork: true,
			signal: new AbortController().signal,
		});
		expect(requests).toEqual(["/models", "/props?model=qwen&autoload=false"]);
		expect(controller.provider.getModels()).toEqual([
			expect.objectContaining({
				id: "qwen",
				reasoning: true,
				thinkingLevelMap: { off: "off", minimal: null, low: null, medium: "medium", high: null, xhigh: null },
				compat: expect.objectContaining({ thinkingFormat: "qwen-chat-template" }),
			}),
			expect.objectContaining({ id: "sleeping", reasoning: false }),
		]);
	});

	it("exposes loaded and sleeping models with router metadata", () => {
		const controller = createLlamaProvider();
		controller.setCatalog(
			[
				{
					id: "loaded",
					status: { value: "loaded", args: ["llama-server", "--n-gpu-layers", "999"] },
					architecture: { input_modalities: ["text", "image"] },
					meta: { n_ctx: 65536, n_ctx_train: 131072 },
				},
				{ id: "sleeping", status: { value: "sleeping" } },
				{ id: "unloaded", status: { value: "unloaded" } },
				{ id: "loading", status: { value: "loading" } },
			],
			"http://localhost:9931",
		);

		expect(controller.provider.getModels()).toEqual([
			expect.objectContaining({
				id: "loaded",
				baseUrl: "http://localhost:9931/v1",
				contextWindow: 65536,
				maxTokens: 65536,
				input: ["text", "image"],
			}),
			expect.objectContaining({
				id: "sleeping",
				baseUrl: "http://localhost:9931/v1",
			}),
		]);
	});

	it("persists and restores selectable models for cache-only startup refreshes", async () => {
		let cachedEntry: ModelsStoreEntry | undefined;
		const refreshContext = (allowNetwork: boolean): RefreshModelsContext => ({
			credential: { type: "api_key", key: "local", env: { LLAMA_BASE_URL: url } },
			stored: cachedEntry,
			allowNetwork,
			signal: new AbortController().signal,
			publish: async ({ persist, update }: ModelsPublication): Promise<boolean> => {
				if (persist !== undefined) cachedEntry = persist === null ? undefined : structuredClone(persist);
				update?.();
				return true;
			},
		});
		const { url } = await listen((request, response) => {
			if (request.url === "/models") {
				json(response, {
					data: [
						{ id: "loaded", status: { value: "loaded" }, meta: { n_ctx: 32768 } },
						{ id: "sleeping", status: { value: "sleeping" }, meta: { n_ctx: 32768 } },
						{ id: "unloaded", status: { value: "unloaded" } },
					],
				});
				return;
			}
			if (request.url === "/props?model=loaded&autoload=false") {
				json(response, {});
				return;
			}
			response.writeHead(404).end();
		});

		const first = createLlamaProvider();

		await first.provider.refreshModels?.(refreshContext(true));
		expect(first.provider.getModels().map((model) => model.id)).toEqual(["loaded", "sleeping"]);
		assert.deepEqual(
			cachedEntry?.models.map((model) => [model.id, model.api]),
			[
				["loaded", "openai-completions"],
				["sleeping", "openai-completions"],
				["loaded", "llama-cpp-classify"],
				["sleeping", "llama-cpp-classify"],
			],
		);

		const second = createLlamaProvider();
		await second.provider.refreshModels?.(refreshContext(false));
		expect(second.provider.getModels()).toEqual([
			expect.objectContaining({ id: "loaded", baseUrl: `${url}/v1`, contextWindow: 32768 }),
			expect.objectContaining({ id: "sleeping", baseUrl: `${url}/v1`, contextWindow: 32768 }),
		]);
		const restoredClassifiers = (second.provider.getAllModels?.() ?? []).filter(
			(model) => model.type === "classifier",
		);
		assert.deepEqual(
			restoredClassifiers.map((model) => [model.id, model.api, model.baseUrl, model.contextWindow]),
			[
				["loaded", "llama-cpp-classify", url, 32768],
				["sleeping", "llama-cpp-classify", url, 32768],
			],
		);
	});

	// Upstream #10119: every selectable chat model is also a classifier read from label probabilities.
	it("classifies with selectable models through llama-server", async () => {
		const paths: string[] = [];
		const models: string[] = [];
		const { url } = await listen((request, response) => {
			let body = "";
			request.on("data", (chunk) => {
				body += chunk;
			});
			request.on("end", () => {
				paths.push(request.url ?? "");
				const payload = JSON.parse(body) as { model: string; content?: string };
				models.push(payload.model);
				if (request.url === "/tokenize") {
					json(response, { tokens: [...(payload.content ?? "")].map((char) => char.codePointAt(0)) });
				} else if (request.url === "/apply-template") {
					json(response, { prompt: "<|im_start|>assistant\n" });
				} else if (request.url === "/completion") {
					json(response, {
						completion_probabilities: [
							{
								top_logprobs: [
									{ id: 66, token: "B", logprob: -0.1 },
									{ id: 65, token: "A", logprob: -2.4 },
								],
							},
						],
					});
				} else {
					response.writeHead(404).end();
				}
			});
		});

		const controller = createLlamaProvider();
		controller.setCatalog([{ id: "qwen", status: { value: "loaded" } }], url);
		const classifier = controller.provider.getAllModels?.().find((model) => model.type === "classifier");
		if (classifier?.type !== "classifier") throw new Error("missing classifier model");

		// Provider auth resolves the OpenAI-compatible /v1 URL, which replaces the model's base URL.
		const result = await controller.provider.classify!(
			{ ...classifier, baseUrl: `${url}/v1` },
			{
				state: { message: "The build is red again." },
				questions: {
					kind: { type: "choice", instructions: "What is this about?", criteria: { billing: "", ci: "" } },
				},
			},
			{ apiKey: "local" },
		);

		assert.equal(result.errorMessage, undefined);
		assert.equal(result.stopReason, "stop");
		const answer = result.answers.kind;
		assert.equal(answer?.type === "choice" ? answer.choice : undefined, "ci");
		assert.ok(paths.includes("/completion"));
		assert.ok(models.every((model) => model === "qwen"));
	});

	it("discovers, dispatches and restores native decision classifiers (#10382)", async () => {
		const propsModels: string[] = [];
		const systemOneRequests: { model: string; questions: Record<string, { type: string }> }[] = [];
		const { url } = await listen((request, response) => {
			let body = "";
			request.on("data", (chunk) => {
				body += chunk;
			});
			request.on("end", () => {
				const requestUrl = new URL(request.url ?? "", "http://localhost");
				if (requestUrl.pathname === "/models") {
					json(response, {
						data: [
							{ id: "legacy", status: { value: "loaded" } },
							{
								id: "kev",
								status: { value: "loaded" },
								architecture: { output_modalities: ["decisions"] },
								meta: { n_ctx: 8192 },
							},
							{ id: "laya", status: { value: "sleeping" }, architecture: { output_modalities: ["decisions"] } },
							{
								id: "hybrid",
								status: { value: "loaded" },
								architecture: { output_modalities: ["text", "decisions"] },
							},
							{
								id: "unloaded",
								source: "preset",
								status: { value: "unloaded" },
								architecture: { output_modalities: ["decisions"] },
							},
						],
					});
				} else if (requestUrl.pathname === "/props") {
					const model = requestUrl.searchParams.get("model");
					if (model) propsModels.push(model);
					json(response, { models_autoload: true });
				} else if (requestUrl.pathname === "/v1/systemone") {
					const payload = JSON.parse(body) as { model: string; questions: Record<string, { type: string }> };
					systemOneRequests.push(payload);
					json(response, {
						model: payload.model,
						answers: { angry: { type: "noul", noul: 0.82 } },
						usage: { input_tokens: 42, output_tokens: 0 },
					});
				} else response.writeHead(404).end();
			});
		});
		let stored: ModelsStoreEntry | undefined;
		const publish = async (publication: ModelsPublication): Promise<boolean> => {
			if (publication.persist) stored = structuredClone(publication.persist);
			publication.update?.();
			return true;
		};
		const credential = { type: "api_key" as const, key: "local", env: { LLAMA_BASE_URL: url } };
		const controller = createLlamaProvider();
		await controller.provider.refreshModels?.({
			credential,
			stored,
			publish,
			allowNetwork: true,
			signal: new AbortController().signal,
		});
		assert.deepEqual(systemOneRequests, []);
		assert.deepEqual(propsModels.sort(), ["hybrid", "legacy"]);
		assert.deepEqual(
			controller.provider.getModels().map((model) => model.id),
			["legacy", "hybrid"],
		);
		const expectedClassifiers = [
			["legacy", "llama-cpp-classify", url],
			["kev", "typesafe-system-one", `${url}/v1`],
			["laya", "typesafe-system-one", `${url}/v1`],
			["hybrid", "typesafe-system-one", `${url}/v1`],
			["unloaded", "typesafe-system-one", `${url}/v1`],
		];
		assert.deepEqual(
			stored?.models
				.filter((model) => model.type === "classifier")
				.map((model) => [model.id, model.api, model.baseUrl]),
			expectedClassifiers,
		);
		const kev = controller.provider.getAllModels?.().find((model) => model.id === "kev");
		if (kev?.type !== "classifier") throw new Error("missing native classifier");
		assert.equal(kev.contextWindow, 8192);
		const result = await controller.provider.classify!(
			kev,
			{
				state: { message: "I was charged twice." },
				questions: {
					angry: {
						type: "bool",
						instructions: "Is the customer angry?",
						criteria: { true: "angry", false: "calm" },
					},
				},
			},
			{ apiKey: "local" },
		);
		assert.equal(result.errorMessage, undefined);
		assert.deepEqual(result.answers.angry, { type: "bool", probability: 0.82 });
		assert.equal(result.usage.input, 42);
		assert.deepEqual(systemOneRequests, [
			{
				model: "kev",
				state: { message: "I was charged twice." },
				questions: {
					angry: {
						type: "noul",
						instructions: "Is the customer angry?",
						criteria: { true: "angry", false: "calm" },
					},
				},
			},
		]);
		const restored = createLlamaProvider();
		await restored.provider.refreshModels?.({
			credential,
			stored,
			publish,
			allowNetwork: false,
			signal: new AbortController().signal,
		});
		assert.deepEqual(
			restored.provider.getModels().map((model) => model.id),
			["legacy", "hybrid"],
		);
		assert.deepEqual(
			restored.provider
				.getAllModels?.()
				.filter((model) => model.type === "classifier")
				.map((model) => [model.id, model.api, model.baseUrl]),
			expectedClassifiers,
		);
	});

	it("keeps decision-only models out of the direct chat catalog (#10382)", () => {
		const controller = createLlamaProvider();
		controller.setCatalog(
			[
				{ id: "decide", status: { value: "sleeping" }, architecture: { output_modalities: ["decisions"] } },
				{ id: "hybrid", status: { value: "loaded" }, architecture: { output_modalities: ["text", "decisions"] } },
			],
			"http://localhost:9931",
		);
		assert.deepEqual(
			controller.provider.getModels().map((model) => model.id),
			["hybrid"],
		);
		assert.deepEqual(
			controller.provider
				.getAllModels?.()
				.filter((model) => model.type === "classifier")
				.map((model) => [model.id, model.api]),
			[
				["decide", "typesafe-system-one"],
				["hybrid", "typesafe-system-one"],
			],
		);
	});

	it("defaults the server URL to the llama serve port 9931", async () => {
		const { provider } = createLlamaProvider();
		expect(provider.baseUrl).toBe("http://127.0.0.1:9931/v1");

		vi.stubEnv("LLAMA_BASE_URL", undefined);
		try {
			const prompts: AuthPrompt[] = [];
			const stop = new Error("prompt captured");
			await expect(
				provider.auth.apiKey!.login!({
					prompt: async (prompt: AuthPrompt) => {
						prompts.push(prompt);
						throw stop;
					},
					notify: () => {},
				}),
			).rejects.toBe(stop);
			expect(prompts).toEqual([expect.objectContaining({ type: "text", placeholder: "http://127.0.0.1:9931" })]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("stays dormant until configured and stores URL plus optional key", async () => {
		const { provider } = createLlamaProvider();
		const auth = provider.auth.apiKey!;
		const emptyContext: AuthContext = {
			env: async () => undefined,
			fileExists: async () => false,
		};
		expect(await auth.check?.({ ctx: emptyContext })).toBeUndefined();
		expect(await auth.resolve({ ctx: emptyContext })).toBeUndefined();

		const { url } = await listen((request, response) => {
			expect(request.headers.authorization).toBe("Bearer secret");
			json(response, { data: [] });
		});
		const answers = [url, "secret"];
		const credential = await auth.login!({
			prompt: async (_prompt: AuthPrompt) => answers.shift()!,
			notify: () => {},
		});
		expect(credential).toEqual({
			type: "api_key",
			key: "secret",
			env: { LLAMA_BASE_URL: url },
		});
		expect(await auth.resolve({ ctx: emptyContext, credential })).toEqual({
			auth: { apiKey: "secret", baseUrl: `${url}/v1` },
			env: { LLAMA_BASE_URL: url },
			source: "stored credential",
		});
	});

	it("searches Hugging Face and reads quantizations plus access requirements", async () => {
		const { url } = await listen((request, response) => {
			expect(request.headers.authorization).toBe("Bearer hf-secret");
			if (request.url?.startsWith("/api/models?")) {
				const requestUrl = new URL(request.url, "http://localhost");
				expect(requestUrl.searchParams.get("search")).toBe("qwen coder");
				expect(requestUrl.searchParams.get("filter")).toBe("gguf");
				expect(requestUrl.searchParams.get("sort")).toBe("downloads");
				json(response, [{ id: "owner/model-GGUF", downloads: 1200 }]);
				return;
			}
			if (request.url === "/api/models/owner/model-GGUF?blobs=true") {
				json(response, {
					id: "owner/model-GGUF",
					gated: "manual",
					siblings: [
						{ rfilename: "model-Q5_K_M.gguf", size: 6000 },
						{ rfilename: "model-Q4_K_M-00001-of-00002.gguf", size: 2000 },
						{ rfilename: "model-Q4_K_M-00002-of-00002.gguf", size: 3000 },
						{ rfilename: "mmproj-F16.gguf", size: 1000 },
					],
				});
				return;
			}
			response.writeHead(404).end();
		});
		const client = new HuggingFaceClient("hf-secret", url);

		expect(await client.search("qwen coder")).toEqual([{ id: "owner/model-GGUF", downloads: 1200 }]);
		expect(await client.details("owner/model-GGUF")).toEqual({
			id: "owner/model-GGUF",
			gated: "manual",
			quantizations: [
				{ name: "Q4_K_M", size: 5000 },
				{ name: "Q5_K_M", size: 6000 },
			],
		});
		expect(await findHuggingFaceToken({ HF_TOKEN: " hf-secret " })).toBe("hf-secret");
	});

	it("loads with SSE progress and waits for the loaded catalog state", async () => {
		let status: "unloaded" | "loading" | "loaded" = "unloaded";
		const streams = new Set<ServerResponse>();
		const send = (event: unknown) => {
			for (const response of streams) response.write(`data: ${JSON.stringify(event)}\n\n`);
		};
		const { url } = await listen((request, response) => {
			if (request.url === "/models/sse") {
				response.writeHead(200, { "Content-Type": "text/event-stream" });
				streams.add(response);
				request.on("close", () => streams.delete(response));
				return;
			}
			if (request.url === "/models/load" && request.method === "POST") {
				status = "loading";
				json(response, { success: true });
				setTimeout(() => {
					send({
						model: "test-model",
						event: "status_change",
						data: {
							status: "loading",
							progress: { stages: ["text_model", "mmproj_model"], current: "text_model", value: 0.5 },
						},
					});
					status = "loaded";
					send({ model: "test-model", event: "status_change", data: { status: "loaded" } });
				}, 20);
				return;
			}
			if (request.url === "/models") {
				json(response, { data: [{ id: "test-model", status: { value: status } }] });
				return;
			}
			response.writeHead(404).end();
		});

		const progress: string[] = [];
		const model = await new LlamaClient(url).loadAndWait("test-model", (entry) => progress.push(entry.message));
		expect(model.status.value).toBe("loaded");
		expect(progress).toContain("Loading text model");
	});

	it("downloads with byte progress and returns the refreshed catalog", async () => {
		let status: "missing" | "downloading" | "unloaded" = "missing";
		const streams = new Set<ServerResponse>();
		const send = (event: unknown) => {
			for (const response of streams) response.write(`data: ${JSON.stringify(event)}\n\n`);
		};
		const { url } = await listen((request, response) => {
			if (request.url === "/models/sse") {
				response.writeHead(200, { "Content-Type": "text/event-stream" });
				streams.add(response);
				request.on("close", () => streams.delete(response));
				return;
			}
			if (request.url === "/models" && request.method === "POST") {
				status = "downloading";
				json(response, { success: true });
				setTimeout(() => {
					send({
						model: "owner/repo:Q4_K_M",
						event: "download_progress",
						data: { progress: { "https://example/model.gguf": { done: 512, total: 1024 } } },
					});
					status = "unloaded";
					send({ model: "owner/repo:Q4_K_M", event: "download_finished", data: {} });
				}, 20);
				return;
			}
			if (request.url?.startsWith("/models")) {
				json(response, {
					data: status === "missing" ? [] : [{ id: "owner/repo:Q4_K_M", status: { value: status } }],
				});
				return;
			}
			response.writeHead(404).end();
		});

		const progress: LlamaProgress[] = [];
		const models = await new LlamaClient(url).downloadAndWait("owner/repo:Q4_K_M", (entry) => progress.push(entry));
		expect(models).toEqual([{ id: "owner/repo:Q4_K_M", status: { value: "unloaded" } }]);
		expect(progress).toContainEqual({
			message: "Downloading model",
			ratio: 0.5,
			detail: "512 B / 1.00 KiB",
		});
	});
});
