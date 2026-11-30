import assert from "node:assert/strict";
import { isModelType } from "@bastani/atomic-ai";
import { afterEach, test, vi } from "vitest";
import { AuthStorage } from "../../packages/coding-agent/src/core/auth-storage.js";
import { isDecisionModelUnavailableError } from "../../packages/coding-agent/src/core/decision/errors.js";
import { ModelRegistry } from "../../packages/coding-agent/src/core/model-registry.js";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import {
	generateStructuredOutput,
	resolveDecisionModel,
} from "../../packages/coding-agent/src/core/structured-output/index.js";
import {
	decisionChatModel,
	decisionClassifier,
	decisionMessage,
	decisionRequest,
	messageStream,
	routeModel,
	structuredOutputRequest,
} from "../helpers/structured-output.js";

function classifierWireResponse(body: string) {
	const request = JSON.parse(body) as { questions: Record<string, { criteria: Record<string, string> }> };
	return {
		model: "jev-latest",
		usage: { input_tokens: 20, output_tokens: 10 },
		answers: Object.fromEntries(
			Object.entries(request.questions).map(([id, question]) => {
				const keys = Object.keys(question.criteria);
				const choice = keys.find((key) => key === "review" || key === '"review"' || key === "exact") ?? keys[0]!;
				return [id, { type: "choice", choice, probabilities: { [choice]: 1 }, confidence: 1 }];
			}),
		),
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

async function storedRuntime(key = "mock-stored-jev-key") {
	const runtime = await ModelRuntime.create({
		modelsPath: null,
		credentials: AuthStorage.inMemory({ typesafe: { type: "api_key", key } }),
		allowModelNetwork: false,
	});
	return { runtime, registry: new ModelRegistry(runtime) };
}

for (const environmentKey of ["", "mock-env-jev-key"]) {
	test(`explicit classifier uses saved /login credentials through the registry, env=${Boolean(environmentKey)}`, async () => {
		vi.stubEnv("TYPESAFE_API_KEY", environmentKey);
		const { registry } = await storedRuntime();
		const transport = vi.fn(async (_url: string | URL | Request, options?: RequestInit) => {
			assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer mock-stored-jev-key");
			assert.doesNotMatch(String(options?.body), /mock-stored-jev-key|mock-env-jev-key/);
			return Response.json(classifierWireResponse(String(options?.body)));
		});
		vi.stubGlobal("fetch", transport);
		const request = {
			...decisionRequest(),
			settings: SettingsManager.inMemory({ decisionModel: "typesafe/jev-latest" }),
			modelRegistry: registry,
		};
		assert.equal(resolveDecisionModel(request).kind, "classifier");
		assert.equal((await routeModel(request)).model, "typesafe/jev-latest");
		const direct = await generateStructuredOutput({
			...structuredOutputRequest(),
			modelRegistry: registry,
			model: "typesafe/jev-latest",
		});
		assert.equal(direct.model, "typesafe/jev-latest");
		assert.deepEqual(direct.value, { route: "review" });
		assert.equal(transport.mock.calls.length, 2);
		assert.equal(
			registry.getAll().some((model) => model.provider === "typesafe"),
			false,
		);
	});
}

test("saved and ambient classifier credentials do not auto-select a router", async () => {
	vi.stubEnv("TYPESAFE_API_KEY", "mock-env-key");
	const { runtime, registry } = await storedRuntime();
	const request = { ...decisionRequest(), settings: SettingsManager.inMemory(), modelRegistry: registry };
	assert.throws(
		() => resolveDecisionModel(request),
		(error: unknown) => isDecisionModelUnavailableError(error) && error.reason === "not-configured",
	);
	await runtime.logout("typesafe");
	assert.throws(
		() => resolveDecisionModel(request),
		(error: unknown) => isDecisionModelUnavailableError(error) && error.reason === "not-configured",
	);
	assert.equal((await registry.getProviderAuth("typesafe"))?.auth.apiKey, "mock-env-key");
	assert.throws(
		() => resolveDecisionModel({ ...request, settings: SettingsManager.inMemory({ decisionModel: "auto" }) }),
		(error: unknown) =>
			isDecisionModelUnavailableError(error) && error.reason === "not-in-catalog" && error.model === "auto",
	);
});

test("classifier runtime failure does not leak private auth diagnostics across fallback", async () => {
	const chat = vi.fn(() => messageStream(decisionMessage({ route: "review" })));
	const result = await generateStructuredOutput({
		...structuredOutputRequest(),
		model: "decision-test/classifier",
		modelRegistry: {
			getAll: () => [decisionChatModel],
			streamSimple: chat,
			getClassifierModel: () => decisionClassifier,
			classify: async () => {
				throw new Error("private-key-material");
			},
		},
	});
	assert.equal(result.model, "decision-test/chat");
	assert.equal(chat.mock.calls.length, 1);
	assert.doesNotMatch(JSON.stringify(result), /private-key-material/);
});

test("classifier cancellation prevents fallback", async () => {
	const controller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const chat = vi.fn(() => messageStream(decisionMessage({ route: "review" })));
	const pending = generateStructuredOutput({
		...structuredOutputRequest(),
		model: "decision-test/classifier",
		signal: controller.signal,
		modelRegistry: {
			getAll: () => [decisionChatModel],
			streamSimple: chat,
			getClassifierModel: () => decisionClassifier,
			classify: async (_model, _context, options) => {
				assert.equal(options?.signal?.aborted, false);
				entered.resolve();
				return new Promise(() => {});
			},
		},
	});
	await entered.promise;
	controller.abort();
	await assert.rejects(pending, /cancelled/);
	assert.equal(chat.mock.calls.length, 0);
});

test("only registered classifiers can be selected as decisionModel, and structured output never selects image generation", async () => {
	const { runtime, registry } = await storedRuntime();
	const image = runtime.getAllModels("openrouter").find((model) => model.type === "image");
	assert.ok(image);
	const chat = runtime.getAllModels().find((model) => isModelType(model, "chat"));
	assert.ok(chat);
	const classifier = registry.getClassifierModel("typesafe", "jev-latest");
	assert.ok(classifier);
	const router = { ...decisionRequest(), modelRegistry: registry };
	assert.deepEqual(
		resolveDecisionModel({ ...router, settings: SettingsManager.inMemory({ decisionModel: "typesafe/jev-latest" }) }),
		{ kind: "classifier", fullId: "typesafe/jev-latest", model: classifier },
	);
	assert.throws(
		() => resolveDecisionModel({ ...router, settings: SettingsManager.inMemory() }),
		(error: unknown) => isDecisionModelUnavailableError(error) && error.reason === "not-configured",
	);
	assert.throws(
		() =>
			resolveDecisionModel({
				...router,
				settings: SettingsManager.inMemory({ decisionModel: `${chat.provider}/${chat.id}` }),
			}),
		(error: unknown) =>
			isDecisionModelUnavailableError(error) &&
			error.reason === "not-in-catalog" &&
			error.model === `${chat.provider}/${chat.id}`,
	);
	assert.throws(
		() =>
			resolveDecisionModel({
				...router,
				settings: SettingsManager.inMemory({ decisionModel: `${image.provider}/${image.id}` }),
			}),
		(error: unknown) =>
			isDecisionModelUnavailableError(error) &&
			error.reason === "not-in-catalog" &&
			error.model === `${image.provider}/${image.id}`,
	);
	await assert.rejects(
		generateStructuredOutput({
			...structuredOutputRequest(),
			currentModel: undefined,
			model: `${image.provider}/${image.id}`,
			modelRegistry: registry,
		}),
		/not a chat or classifier model/,
	);
});
