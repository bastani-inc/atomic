import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { getModels, streamSimple } from "../src/compat.ts";
import { containsKnownEnvCredential, findEnvKeys, getEnvApiKey } from "../src/env-api-keys.ts";
import { createModels } from "../src/models.ts";
import { qwenTokenPlanProvider } from "../src/providers/qwen-token-plan.ts";
import { qwenTokenPlanCnProvider } from "../src/providers/qwen-token-plan-cn.ts";
import { qwenTokenPlanIndividualProvider } from "../src/providers/qwen-token-plan-individual.ts";
import { qwenTokenPlanIndividualCnProvider } from "../src/providers/qwen-token-plan-individual-cn.ts";
import {
	buildModelsDevChatModels,
	finalizeChatModels,
	QWEN_TOKEN_PLAN_INDIVIDUAL_MODEL_IDS,
} from "../src/utils/models-dev-catalog.js";
import { qwenTokenPlanReasoningOptions } from "./fixtures/qwen-token-plan-reasoning.js";

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: () => {
					const stream = {
						async *[Symbol.asyncIterator]() {
							yield {
								choices: [{ delta: {}, finish_reason: "stop" }],
								usage: {
									prompt_tokens: 1,
									completion_tokens: 1,
									prompt_tokens_details: { cached_tokens: 0 },
									completion_tokens_details: { reasoning_tokens: 0 },
								},
							};
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{
							data: typeof stream;
							response: { status: number; headers: Headers };
						}>;
					};
					promise.withResponse = async () => ({
						data: stream,
						response: { status: 200, headers: new Headers() },
					});
					return promise;
				},
			},
		};
	}

	return { default: FakeOpenAI };
});

const QWEN_PROVIDERS = {
	"qwen-token-plan": qwenTokenPlanProvider,
	"qwen-token-plan-cn": qwenTokenPlanCnProvider,
	"qwen-token-plan-individual": qwenTokenPlanIndividualProvider,
	"qwen-token-plan-individual-cn": qwenTokenPlanIndividualCnProvider,
};

const INDIVIDUAL_TEXT_MODELS = [...QWEN_TOKEN_PLAN_INDIVIDUAL_MODEL_IDS];

const IMAGE_MODELS = ["qwen-image-2.0", "qwen-image-2.0-pro", "wan2.7-image", "wan2.7-image-pro"];

const TEAM_PROVIDERS = ["qwen-token-plan", "qwen-token-plan-cn"] as const;
const ALL_PROVIDERS = [...TEAM_PROVIDERS, "qwen-token-plan-individual", "qwen-token-plan-individual-cn"] as const;
const HIGH_MAX = { minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max" } as const;
const LOW_HIGH_MAX = { ...HIGH_MAX, low: "low" } as const;
const QWEN38 = { ...HIGH_MAX, low: "low", medium: "medium", high: null, xhigh: "xhigh", max: null } as const;
const REASONING_CASES = [
	{ modelIds: ["deepseek-v4-pro", "glm-5.2"], providers: ALL_PROVIDERS, map: HIGH_MAX, effort: "high" },
	{ modelIds: ["glm-5", "glm-5.1"], providers: TEAM_PROVIDERS, map: HIGH_MAX, effort: "high" },
	{
		modelIds: ["deepseek-v4-flash-0731", "deepseek-v4-pro-0813", "glm-5.3"],
		providers: ALL_PROVIDERS,
		map: LOW_HIGH_MAX,
		effort: "low",
	},
	{ modelIds: ["qwen3.8-flash", "qwen3.8-max"], providers: ALL_PROVIDERS, map: QWEN38, effort: "xhigh" },
	{ modelIds: ["kimi-k2.5"], providers: TEAM_PROVIDERS, map: undefined, effort: undefined },
] as const;

const fixtureModels = Object.fromEntries(
	Object.entries(qwenTokenPlanReasoningOptions).map(([id, reasoning_options]) => [
		id,
		{ id, name: id, tool_call: true, reasoning: true, reasoning_options },
	]),
);
const qwenModels = finalizeChatModels(
	buildModelsDevChatModels({
		"alibaba-token-plan": { models: fixtureModels },
		"alibaba-token-plan-cn": { models: fixtureModels },
	}),
);

describe("Qwen Token Plan models", () => {
	// #9021
	it("exposes exactly the documented Individual text models", () => {
		const modelIds = getModels("qwen-token-plan-individual")
			.map((model) => model.id)
			.sort();

		assert.deepEqual(modelIds, [...INDIVIDUAL_TEXT_MODELS].sort());
	});

	it("exposes exactly the documented Individual text models on the China endpoint", () => {
		const modelIds = getModels("qwen-token-plan-individual-cn")
			.map((model) => model.id)
			.sort();

		assert.deepEqual(modelIds, [...INDIVIDUAL_TEXT_MODELS].sort());
	});

	it.each([
		[
			"qwen-token-plan",
			"Qwen Token Plan Team",
			"Qwen Token Plan Team API key",
			"https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
		],
		[
			"qwen-token-plan-cn",
			"Qwen Token Plan Team CN",
			"Qwen Token Plan Team CN API key",
			"https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
		],
		[
			"qwen-token-plan-individual",
			"Qwen Token Plan Individual",
			"Qwen Token Plan Individual API key",
			"https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
		],
		[
			"qwen-token-plan-individual-cn",
			"Qwen Token Plan Individual CN",
			"Qwen Token Plan Individual CN API key",
			"https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
		],
	] as const)(
		"configures current gateway URL and display metadata on %s (#11773)",
		(providerId, expectedName, expectedAuthName, expectedBaseUrl) => {
			const provider = QWEN_PROVIDERS[providerId]();
			assert.equal(provider.name, expectedName);
			assert.equal(provider.baseUrl, expectedBaseUrl);
			assert.equal(provider.auth.apiKey?.name, expectedAuthName);
			for (const model of getModels(providerId)) {
				assert.equal(model.baseUrl, expectedBaseUrl);
			}
		},
	);

	it.each([
		["qwen-token-plan", "QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
		["qwen-token-plan-cn", "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
		["qwen-token-plan-individual", "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
		["qwen-token-plan-individual-cn", "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
	] as const)(
		"prefers the per-plan key on %s and falls back to the shared one (#11773)",
		async (provider, planVar, sharedVar) => {
			const resolve = async (env: Record<string, string>) => {
				const models = createModels({
					authContext: { env: async (name) => env[name], fileExists: async () => false },
				});
				models.setProvider(QWEN_PROVIDERS[provider]());
				return (await models.getAuth(provider))?.auth.apiKey;
			};

			assert.equal(await resolve({ [planVar]: "plan", [sharedVar]: "shared" }), "plan");
			assert.equal(await resolve({ [sharedVar]: "shared" }), "shared");
			assert.equal(getEnvApiKey(provider, { [planVar]: "plan", [sharedVar]: "shared" }), "plan");
			assert.equal(getEnvApiKey(provider, { [sharedVar]: "shared" }), "shared");
		},
	);

	it("keeps a per-plan key away from the other plan (#11773)", () => {
		assert.equal(findEnvKeys("qwen-token-plan", { QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY: "test" }), undefined);
		assert.equal(
			findEnvKeys("qwen-token-plan-individual-cn", { QWEN_TOKEN_PLAN_TEAM_CN_API_KEY: "test" }),
			undefined,
		);
		for (const envVar of [
			"QWEN_TOKEN_PLAN_TEAM_API_KEY",
			"QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
			"QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY",
			"QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
		]) {
			assert.equal(containsKnownEnvCredential("payload sk-sp-secret-123", { [envVar]: "sk-sp-secret-123" }), true);
		}
	});

	it.each([
		["qwen-token-plan", "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1"],
		["qwen-token-plan-cn", "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1"],
	] as const)("exposes non-empty Team text models with Qwen gateway defaults on %s (#11773)", (provider, baseUrl) => {
		const models = getModels(provider);
		assert.ok(models.length > 0, `${provider} should expose Team text models`);
		const modelIds = new Set(models.map((model) => model.id));
		for (const individualId of QWEN_TOKEN_PLAN_INDIVIDUAL_MODEL_IDS) {
			assert.ok(modelIds.has(individualId), `${provider} should include Individual allowlist model ${individualId}`);
		}
		for (const model of models) {
			assert.equal(model.api, "openai-completions");
			assert.equal(model.baseUrl, baseUrl);
			assert.equal(model.compat?.thinkingFormat, "qwen");
			assert.equal(model.compat?.supportsDeveloperRole, false);
			assert.equal(model.compat?.supportsStore, false);
			assert.ok(model.contextWindow > 0);
			assert.ok(model.maxTokens > 0);
		}
	});

	it.each(["qwen-token-plan", "qwen-token-plan-cn"] as const)("omits image models from %s", (provider) => {
		const modelIds = getModels(provider).map((model) => model.id);
		for (const excluded of IMAGE_MODELS) {
			expect(modelIds, `${provider} should not include ${excluded}`).not.toContain(excluded);
		}
	});

	it.for(
		REASONING_CASES.flatMap(({ modelIds, providers, map, effort }) =>
			providers.flatMap((provider) => modelIds.map((modelId) => ({ provider, modelId, map, effort }))),
		),
	)("exposes and sends Qwen reasoning effort for $provider/$modelId", async ({ provider, modelId, map, effort }) => {
		const model = qwenModels.find((candidate) => candidate.provider === provider && candidate.id === modelId);
		assert.ok(model, `Missing fixture model: ${provider}/${modelId}`);
		if (map) expect(model.thinkingLevelMap).toMatchObject(map);
		else expect(model.thinkingLevelMap).toBeUndefined();

		let payload: unknown;
		await streamSimple(
			model,
			{ messages: [{ role: "user", content: "Hi", timestamp: Date.now() }] },
			{
				apiKey: "test",
				reasoning: effort ?? "high",
				onPayload: (params) => {
					payload = params;
				},
			},
		).result();

		expect(payload).toHaveProperty("enable_thinking", true);
		expect(payload).not.toHaveProperty("thinking");
		if (effort) expect(payload).toHaveProperty("reasoning_effort", effort);
		else expect(payload).not.toHaveProperty("reasoning_effort");
	});

	it.each([
		"qwen-token-plan",
		"qwen-token-plan-cn",
		"qwen-token-plan-individual",
		"qwen-token-plan-individual-cn",
	] as const)("omits retired models on %s (#11773)", (provider) => {
		const modelIds = getModels(provider).map((model) => model.id);
		for (const retired of ["qwen3.8-max-preview", "deepseek-v3.2", "deepseek-v4-flash"]) {
			assert.equal(modelIds.includes(retired), false);
		}
	});
});
