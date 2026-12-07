import assert from "node:assert/strict";
import {
	type ClassifierApi,
	type ClassifierContext,
	type ClassifierModel,
	type Model,
	REQUEST_AUTH_PREPARATION_TIMEOUT_MS,
} from "@bastani/atomic-ai";
import { afterEach, test, vi } from "vitest";
import { AuthStorage } from "../../packages/coding-agent/src/core/auth-storage.js";
import {
	isDecisionConfigError,
	isDecisionModelUnavailableError,
} from "../../packages/coding-agent/src/core/decision/errors.js";
import { ModelRegistry } from "../../packages/coding-agent/src/core/model-registry.js";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.js";
import { InMemorySettingsStorage, SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";

import type { JsonObject } from "../../packages/coding-agent/src/core/tools/structured-output.js";
import {
	chatDecisionModel,
	classifierResult,
	decisionChatModel,
	decisionMessage,
	decisionRequest,
	messageStream,
	routeModel,
} from "../helpers/structured-output.js";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

function sse(events: object[]) {
	return new Response(
		events
			.map((event) => `${"type" in event ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

for (const api of ["openai-completions", "anthropic-messages"] as const) {
	for (const status of [200, 401, 429, 529]) {
		test(`${api} real serializer makes one HTTP request at status ${status}`, async () => {
			const model: Model<typeof api> = {
				...decisionChatModel,
				api,
				id: api === "anthropic-messages" ? "claude-fable-5-1" : "chat",
				compat:
					api === "anthropic-messages"
						? {
								supportsForcedToolChoice: false,
								allowedFallbackModels: [
									{
										provider: decisionChatModel.provider,
										model: "forbidden-fallback",
										cost: decisionChatModel.cost,
									},
								],
							}
						: {},
			};
			const transport = vi.fn<(...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>>(
				async (input, init) => {
					const request = new Request(input, init);
					assert.equal(
						request.headers.get(api === "anthropic-messages" ? "x-api-key" : "authorization"),
						api === "anthropic-messages" ? "mock-key" : "Bearer mock-key",
					);
					const payload = await request.json();
					assert.equal(payload.model, model.id);
					assert.equal(payload.fallbacks, undefined);
					assert.equal(payload.tools.length, 1);
					assert.equal(payload.tools[0].name ?? payload.tools[0].function.name, "structured_output");
					assert.deepEqual(payload.tool_choice, api === "anthropic-messages" ? { type: "auto" } : "auto");
					if (status !== 200)
						return Response.json({ error: { type: "rate_limit_error", message: "mock failure" } }, { status });
					if (api === "openai-completions")
						return sse([
							{
								id: "response",
								choices: [
									{
										index: 0,
										delta: {
											tool_calls: [
												{
													index: 0,
													id: "choice",
													type: "function",
													function: { name: "structured_output", arguments: '{"route":"none"}' },
												},
											],
										},
										finish_reason: null,
									},
								],
							},
							{
								id: "response",
								choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
								usage: { prompt_tokens: 20, completion_tokens: 10 },
							},
						]);
					return sse([
						{
							type: "message_start",
							message: {
								id: "response",
								type: "message",
								role: "assistant",
								model: model.id,
								content: [],
								stop_reason: null,
								usage: { input_tokens: 20, output_tokens: 0 },
							},
						},
						{
							type: "content_block_start",
							index: 0,
							content_block: { type: "tool_use", id: "choice", name: "structured_output", input: {} },
						},
						{
							type: "content_block_delta",
							index: 0,
							delta: { type: "input_json_delta", partial_json: '{"route":"none"}' },
						},
						{ type: "content_block_stop", index: 0 },
						{
							type: "message_delta",
							delta: { stop_reason: "tool_use", stop_sequence: null },
							usage: { output_tokens: 10 },
						},
						{ type: "message_stop" },
					]);
				},
			);
			vi.stubGlobal("fetch", transport);
			const runtime = await ModelRuntime.create({
				modelsPath: null,
				credentials: AuthStorage.inMemory(),
				refreshOnCreate: false,
			});
			runtime.registerProvider(model.provider, { api, baseUrl: model.baseUrl, apiKey: "mock-key", models: [model] });
			const pending = routeModel(
				{
					...decisionRequest(),
					settings: SettingsManager.inMemory(),
					currentModel: model,
					modelRegistry: new ModelRegistry(runtime),
					// Decision-layer transient retries are covered elsewhere; disable them
					// here to isolate the per-attempt serializer contract (#3206).
					retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
				},
				undefined,
				{ model: chatDecisionModel(model) },
			);
			if (status === 200) assert.deepEqual((await pending).value, { route: "none" });
			else await assert.rejects(pending, /inference ended with error/);
			assert.equal(transport.mock.calls.length, 1);
			assert.equal(
				model.compat && "allowedFallbackModels" in model.compat
					? model.compat.allowedFallbackModels?.length
					: undefined,
				api === "anthropic-messages" ? 1 : undefined,
			);
		});
	}
}

for (const invalid of [null, false, 7, [], {}, " "]) {
	test(`loaded invalid setting ${JSON.stringify(invalid)} rejects before inference`, async () => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () => JSON.stringify({ decisionModel: invalid }));
		const settings = SettingsManager.fromStorage(storage);
		vi.stubEnv("TYPESAFE_API_KEY", "mock-key");
		const transport = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", transport);
		await assert.rejects(routeModel({ ...decisionRequest(), settings }), (error: unknown) => {
			assert.ok(isDecisionConfigError(error));
			assert.equal(error.code, "invalid-setting");
			assert.equal(error.field, "decisionModel");
			return true;
		});
		assert.equal(transport.mock.calls.length, 0);
	});
}

test("global/project settings honor trust, explicit empty override and reload without changing chat defaults", async () => {
	const storage = new InMemorySettingsStorage();
	storage.withLock("global", () =>
		JSON.stringify({
			decisionModel: "decision-test/chat",
			defaultModel: "saved-chat",
			defaultProvider: "saved-provider",
		}),
	);
	storage.withLock("project", () => JSON.stringify({ decisionModel: "typesafe/jev-latest" }));
	const settings = SettingsManager.fromStorage(storage);
	assert.equal(settings.getDecisionModel(), "typesafe/jev-latest");
	const untrusted = SettingsManager.fromStorage(storage, { projectTrusted: false });
	assert.equal(untrusted.getDecisionModel(), "decision-test/chat");
	untrusted.setProjectTrusted(true);
	assert.equal(untrusted.getDecisionModel(), "typesafe/jev-latest");
	storage.withLock("project", () => JSON.stringify({ decisionModel: "" }));
	await settings.reload();
	assert.equal(settings.getDecisionModel(), "");
	assert.equal(settings.getDefaultModel(), "saved-chat");
	assert.equal(settings.getDefaultProvider(), "saved-provider");
});

const invalidStates: JsonObject[] = [{}, { task: Number.NaN }, { task: Number.POSITIVE_INFINITY }];
for (const state of invalidStates) {
	test(`invalid state ${JSON.stringify(state)} is rejected before any provider request`, async () => {
		const request = decisionRequest();
		const dispatch = vi.fn(() => messageStream(decisionMessage()));
		await assert.rejects(
			routeModel(
				{
					...request,
					state,
					modelRegistry: { ...request.modelRegistry, streamSimple: dispatch },
				},
				undefined,
				{ model: chatDecisionModel() },
			),
			/state|JSON data/,
		);
		assert.equal(dispatch.mock.calls.length, 0);
	});
}

for (const maxTokens of [0, -1, 0.5, Infinity, NaN, 2 ** 31]) {
	test(`invalid output token bound ${maxTokens} is rejected`, async () => {
		await assert.rejects(
			routeModel({ ...decisionRequest(), maxTokens }, undefined, { model: chatDecisionModel() }),
			/maxTokens/,
		);
	});
}

const classifierModel: ClassifierModel<ClassifierApi> = {
	...decisionChatModel,
	type: "classifier",
	provider: "fixture",
	id: "intent",
	api: "typesafe-system-one",
	compat: undefined,
};

function classifierRequest(classify?: ModelRegistry["classify"]) {
	const request = decisionRequest();
	return {
		...request,
		settings: SettingsManager.inMemory({ decisionModel: "fixture/intent" }),
		modelRegistry: {
			...request.modelRegistry,
			getClassifierModel: (provider: string, id: string) =>
				provider === "fixture" && id === "intent" ? classifierModel : undefined,
			...(classify ? { classify } : {}),
		},
	};
}

test("decisionModel auto and unset do not silently use the current chat model even with classifier credentials", async () => {
	vi.stubEnv("TYPESAFE_API_KEY", "unused-key");
	const dispatch = vi.fn(() => messageStream(decisionMessage()));
	const request = decisionRequest();
	await assert.rejects(
		routeModel({
			...request,
			settings: SettingsManager.inMemory({ decisionModel: "auto" }),
			modelRegistry: { ...request.modelRegistry, streamSimple: dispatch },
		}),
		(error: unknown) =>
			isDecisionModelUnavailableError(error) && error.reason === "not-in-catalog" && error.model === "auto",
	);
	await assert.rejects(
		routeModel({
			...request,
			settings: SettingsManager.inMemory({ decisionModel: "" }),
			modelRegistry: { ...request.modelRegistry, streamSimple: dispatch },
		}),
		(error: unknown) => isDecisionModelUnavailableError(error) && error.reason === "not-configured",
	);
	assert.equal(dispatch.mock.calls.length, 0);
});

test("a registered classifier with no classify operation fails without chat fallback", async () => {
	await assert.rejects(
		routeModel({ ...classifierRequest(), currentModel: undefined }),
		/Classifier returned no valid decision/,
	);
});

test("classifier provider exceptions never expose the provider response", async () => {
	const classify: ModelRegistry["classify"] = async () => {
		throw new Error("private request body and key");
	};
	await assert.rejects(routeModel({ ...classifierRequest(classify), currentModel: undefined }), (error: Error) => {
		assert.match(error.message, /Classifier returned no valid decision/);
		assert.doesNotMatch(error.message, /private request body|key/);
		return true;
	});
});

test("classifier input is snapshotted across an asynchronous operation", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<ReturnType<typeof classifierResult>>();
	const seen: ClassifierContext[] = [];
	const classify: ModelRegistry["classify"] = async (_model, context) => {
		seen.push(context);
		started.resolve();
		return release.promise;
	};
	const request = classifierRequest(classify);
	const questions = structuredClone(request.classifier.questions);
	const state = { task: "Review the patch" };
	const pending = routeModel({ ...request, state, classifier: { ...request.classifier, questions } });
	await started.promise;
	state.task = "changed after dispatch";
	Reflect.deleteProperty(questions.route.criteria, "review");
	release.resolve(classifierResult());
	assert.equal((await pending).value.route, "review");
	assert.equal(seen.length, 1);
	assert.deepEqual(seen[0]?.state, { task: "Review the patch" });
	const route = seen[0]?.questions.route;
	assert.equal(route?.type, "choice");
	if (route?.type !== "choice") throw new Error("Expected choice question");
	assert.equal("review" in route.criteria, true);
});

test("cancelled classifier inference never accepts a late answer", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<ReturnType<typeof classifierResult>>();
	const classify: ModelRegistry["classify"] = async () => {
		started.resolve();
		return release.promise;
	};
	const controller = new AbortController();
	const request = classifierRequest(classify);
	const decode = vi.fn(request.classifier.decode);
	const pending = routeModel({
		...request,
		classifier: { ...request.classifier, decode },
		signal: controller.signal,
	});
	const rejected = assert.rejects(pending, /cancel|abort/i);
	await started.promise;
	controller.abort();
	await rejected;
	release.resolve(classifierResult());
	await Promise.resolve();
	assert.equal(decode.mock.calls.length, 0);
});
for (const reason of ["cancel", "delayed-cancel"] as const) {
	test(`ordinary ${reason} during credential preparation cannot dispatch after late OAuth refresh`, async () => {
		vi.useFakeTimers();
		const lateAuth = Promise.withResolvers<{ access: string; refresh: string; expires: number }>();
		const entered = Promise.withResolvers<void>();
		const dispatch = vi.fn(() => messageStream(decisionMessage()));
		const runtime = await ModelRuntime.create({
			modelsPath: null,
			refreshOnCreate: false,
			credentials: AuthStorage.inMemory({
				[decisionChatModel.provider]: { type: "oauth", access: "expired", refresh: "mock-refresh", expires: 1 },
			}),
		});
		runtime.registerProvider(decisionChatModel.provider, {
			api: decisionChatModel.api,
			baseUrl: decisionChatModel.baseUrl,
			models: [decisionChatModel],
			streamSimple: dispatch,
			oauth: {
				name: "Decision test",
				login: async () => ({ access: "mock", refresh: "mock", expires: 1 }),
				refreshToken: () => {
					entered.resolve();
					return lateAuth.promise;
				},
				getApiKey: (credential) => credential.access,
			},
		});
		const controller = new AbortController();
		const pending = routeModel(
			{
				...decisionRequest(),
				modelRegistry: new ModelRegistry(runtime),
				signal: controller.signal,
			},
			undefined,
			{ model: chatDecisionModel() },
		);
		const rejected = assert.rejects(pending, /cancelled/);
		await entered.promise;
		assert.equal(dispatch.mock.calls.length, 0);
		if (reason === "delayed-cancel") await vi.advanceTimersByTimeAsync(REQUEST_AUTH_PREPARATION_TIMEOUT_MS - 1);
		controller.abort();
		await rejected;
		lateAuth.resolve({ access: "late-mock-key", refresh: "mock-refresh", expires: Number.MAX_SAFE_INTEGER });
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(dispatch.mock.calls.length, 0);
	});
}
