import { describe, expect, it } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import { getModels, getProviders, getSupportedThinkingLevels } from "../src/compat.ts";
import type { Api, Model } from "../src/types.ts";

describe("retired provider models", () => {
	// Regressions for upstream #9423 and #9394: retired aliases must not remain selectable.
	it("omits retired DeepSeek Flash and Codex GPT-5.4 models", () => {
		const deepseekIds = getModels("deepseek").map((model) => model.id);
		expect(deepseekIds).toContain("deepseek-flash");
		expect(deepseekIds).not.toContain("deepseek-v4-flash");
		expect(deepseekIds).not.toContain("deepseek-v4-flash-vision-exp");
		const codexIds = getModels("openai-codex").map((model) => model.id);
		expect(codexIds).not.toContain("gpt-5.4");
		expect(codexIds).not.toContain("gpt-5.4-mini");
		expect(codexIds).toContain("gpt-6.1-sol");
	});

	it("omits Codex models rejected for ChatGPT accounts", () => {
		const codexIds = getModels("openai-codex").map((model) => model.id);
		expect(codexIds).not.toContain("gpt-5.5");
		expect(codexIds).not.toContain("gpt-5.3-codex-spark");
	});
});

describe("getSupportedThinkingLevels", () => {
	it("includes max but not xhigh for Anthropic Opus 4.6 on anthropic-messages API", () => {
		const model = getFixtureModel("anthropic", "claude-opus-4-6");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toContain("max");
		expect(getSupportedThinkingLevels(model!)).not.toContain("xhigh");
	});

	it("includes xhigh and max for Anthropic Opus 4.8 on anthropic-messages API", () => {
		const model = getFixtureModel("anthropic", "claude-opus-4-8");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toContain("xhigh");
		expect(getSupportedThinkingLevels(model!)).toContain("max");
	});

	it("includes xhigh and max for Anthropic Opus 5 on anthropic-messages API", () => {
		const model = getFixtureModel("anthropic", "claude-opus-5");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toContain("xhigh");
		expect(getSupportedThinkingLevels(model!)).toContain("max");
	});

	it("includes Claude Opus 5.5 with its always-on effort levels and official pricing", () => {
		const model = getFixtureModel("anthropic", "claude-opus-5-5");
		expect(model).toMatchObject({
			cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			compat: {
				forceAdaptiveThinking: true,
				supportsMidConvoEffort: true,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
			},
		});
		expect(getSupportedThinkingLevels(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
	});

	it.each([
		["claude-opus-5-6", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
		["claude-sonnet-5-6", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
	] as const)("includes %s with always-on managed effort levels and official pricing", (id, cost) => {
		const model = getFixtureModel("anthropic", id);
		expect(model).toMatchObject({
			cost,
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			compat: {
				forceAdaptiveThinking: true,
				supportsMidConvoEffort: true,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
				supportsTemperature: false,
			},
		});
		expect(getSupportedThinkingLevels(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
	});

	it("includes Claude Sonnet 5.5 with managed effort levels and official pricing", () => {
		const model = getFixtureModel("anthropic", "claude-sonnet-5-5");
		expect(model).toMatchObject({
			cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			compat: {
				forceAdaptiveThinking: true,
				supportsMidConvoEffort: true,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
				supportsTemperature: false,
			},
		});
		expect(getSupportedThinkingLevels(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
	});

	it("applies Claude Sonnet 5.5 metadata to the OpenRouter dotted id and never offers minimal", () => {
		const openrouter = getFixtureModel("openrouter", "anthropic/claude-sonnet-5.5");
		expect(openrouter.compat).toMatchObject({
			forceAdaptiveThinking: true,
			supportsMidConvoEffort: true,
			supportsTemperature: false,
		});
		expect(getSupportedThinkingLevels(openrouter)).toEqual(["low", "medium", "high", "xhigh", "max"]);

		const sonnet55 = getProviders()
			.flatMap((provider) => getModels(provider) as Model<Api>[])
			.filter((model) => /sonnet-5[.-]5/.test(model.id));
		expect(sonnet55.length).toBeGreaterThan(1);
		for (const model of sonnet55) {
			expect(getSupportedThinkingLevels(model), `${model.provider}/${model.id}`).not.toContain("minimal");
		}
	});

	// OpenAI and Codex reject reasoning.effort "none" for GPT-6.1 Sol and GPT-6.2. Codex keeps its `minimal` UI alias,
	// which sends `low`, for GPT-6.1 Sol only; GPT-6.2, like GPT-6 Astra, offers exactly `low` through `max`.
	it.each([
		["gpt-6.1-sol", 0.1, true],
		["gpt-6.2-astra", 0.4, false],
		["gpt-6.2-sol", 0.1, false],
	] as const)("supports %s efforts without sending none", (modelId, cacheRead, codexMinimalAlias) => {
		for (const provider of ["openai", "azure", "openai-codex"] as const) {
			const model = getFixtureModel(provider, modelId);
			expect(model).toBeDefined();
			expect(getSupportedThinkingLevels(model!)).toEqual(
				provider === "openai-codex" && codexMinimalAlias
					? ["minimal", "low", "medium", "high", "xhigh", "max"]
					: ["low", "medium", "high", "xhigh", "max"],
			);
			expect(model!.thinkingLevelMap?.off).toBeNull();
			expect(model!.cost.cacheRead).toBe(cacheRead);
		}
	});

	// GPT-6.3 Astra takes `low` through `max` on OpenAI and Codex, rejects `none`, and is not on Azure.
	it("supports GPT-6.3 Astra efforts without sending none", () => {
		for (const provider of ["openai", "openai-codex"] as const) {
			const model = getFixtureModel(provider, "gpt-6.3-astra");
			expect(getSupportedThinkingLevels(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
			expect(model.thinkingLevelMap?.off).toBeNull();
		}
	});

	it("includes max but not xhigh for Anthropic Sonnet 4.6 on anthropic-messages API", () => {
		const model = getFixtureModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toContain("max");
		expect(getSupportedThinkingLevels(model!)).not.toContain("xhigh");
	});

	it("includes xhigh and max for Anthropic Sonnet 5 on anthropic-messages API", () => {
		const model = getFixtureModel("anthropic", "claude-sonnet-5");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toContain("xhigh");
		expect(getSupportedThinkingLevels(model!)).toContain("max");
	});

	it("includes xhigh and max but not off for Anthropic Claude Fable 5 on anthropic-messages API", () => {
		const model = getFixtureModel("anthropic", "claude-fable-5");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toContain("xhigh");
		expect(getSupportedThinkingLevels(model!)).toContain("max");
		expect(getSupportedThinkingLevels(model!)).not.toContain("off");
	});

	it("includes low/medium/high/xhigh/max but not off for Anthropic Claude Fable 5.1", () => {
		const model = getFixtureModel("anthropic", "claude-fable-5-1");
		expect(model).toBeDefined();
		const levels = getSupportedThinkingLevels(model!);
		// Anthropic's documented effort set for Claude Fable 5.1 is low/medium/high/xhigh/max.
		expect(levels).toContain("low");
		expect(levels).toContain("medium");
		expect(levels).toContain("high");
		expect(levels).toContain("xhigh");
		expect(levels).toContain("max");
		// Adaptive thinking is always on: `thinking: {"type": "disabled"}` returns a 400.
		expect(levels).not.toContain("off");
	});

	// Every generated `anthropic-messages` mirror of the model, discovered rather than pinned: a
	// third-party mirror can disappear from its provider's catalog (opencode zen dropped this one
	// mid-branch), and that is not a regression in Atomic.
	it("includes low/medium/high/xhigh/max but not off for every Claude Fable 5.1 mirror", () => {
		const mirrors = getProviders()
			.flatMap((provider) => getModels(provider))
			.filter((model) => model.api === "anthropic-messages" && /claude-fable-5[-.]1/.test(model.id));

		expect(mirrors.map((model) => `${model.provider}/${model.id}`)).toContain("anthropic/claude-fable-5-1");
		for (const model of mirrors) {
			const label = `${model.provider}/${model.id}`;
			const levels = getSupportedThinkingLevels(model);
			expect(levels, label).toContain("low");
			expect(levels, label).toContain("medium");
			expect(levels, label).toContain("high");
			expect(levels, label).toContain("xhigh");
			expect(levels, label).toContain("max");
			expect(levels, label).not.toContain("off");
			expect(levels, label).not.toContain("minimal");
		}
	});

	it.each(["gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol"] as const)(
		"uses the Azure Foundry 1.05M context window for %s",
		(modelId) => {
			expect(getFixtureModel("azure", modelId)?.contextWindow).toBe(1050000);
		},
	);

	it("does not include xhigh or max for Claude Sonnet 4.5", () => {
		const model = getFixtureModel("anthropic", "claude-sonnet-4-5");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).not.toContain("xhigh");
		expect(getSupportedThinkingLevels(model!)).not.toContain("max");
	});

	it.each([
		"gpt-5.6-sol",
		"gpt-5.6-terra",
		"gpt-5.6-luna",
		"gpt-6-astra",
		"gpt-6-sol",
		"gpt-6-luna",
		"gpt-6.1-terra",
		"gpt-6.2-astra",
		"gpt-6.2-sol",
		"gpt-6.3-astra",
	] as const)("includes xhigh for openai-codex %s models", (modelId) => {
		const model = getFixtureModel("openai-codex", modelId);
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toContain("xhigh");
	});

	it.each(["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-terra"] as const)(
		"includes xhigh and max for OpenAI %s models",
		(modelId) => {
			const model = getFixtureModel("openai", modelId);
			expect(model).toBeDefined();
			expect(getSupportedThinkingLevels(model!)).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
		},
	);

	// GPT-6.1 Terra accepts reasoning.effort "none" but, like GPT-6.1 Sol, rejects "minimal". Codex keeps its
	// `minimal` UI alias, which sends `low`.
	it("supports off but not minimal for GPT-6.1 Terra", () => {
		for (const provider of ["openai", "azure", "openai-codex"] as const) {
			const model = getFixtureModel(provider, "gpt-6.1-terra");
			expect(model).toBeDefined();
			expect(model!.thinkingLevelMap?.off).toBe("none");
			expect(model!.thinkingLevelMap?.minimal).toBe(provider === "openai-codex" ? "low" : null);
			expect(getSupportedThinkingLevels(model!)).toEqual(
				provider === "openai-codex"
					? ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
					: ["off", "low", "medium", "high", "xhigh", "max"],
			);
		}
	});

	it("includes exactly low through max for every built-in GPT-6-Astra route", () => {
		const models = [
			getFixtureModel("openai", "gpt-6-astra"),
			getFixtureModel("openai-codex", "gpt-6-astra"),
			getFixtureModel("amazon-bedrock", "openai.gpt-6-astra"),
			getFixtureModel("amazon-bedrock", "global.openai.gpt-6-astra"),
			getFixtureModel("amazon-bedrock", "us.openai.gpt-6-astra"),
		];
		for (const model of models) {
			expect(model).toBeDefined();
			expect(getSupportedThinkingLevels(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
		}
	});

	it("matches the direct OpenAI efforts on every built-in Bedrock GPT-6.1 Sol, GPT-6 Sol, and GPT-6 Luna route", () => {
		for (const id of ["openai.gpt-6.1-sol", "global.openai.gpt-6.1-sol", "us.openai.gpt-6.1-sol"] as const) {
			expect(getSupportedThinkingLevels(getFixtureModel("amazon-bedrock", id)), id).toEqual([
				"low",
				"medium",
				"high",
				"xhigh",
				"max",
			]);
		}
		for (const id of [
			"openai.gpt-6-sol",
			"global.openai.gpt-6-sol",
			"us.openai.gpt-6-sol",
			"openai.gpt-6-luna",
			"global.openai.gpt-6-luna",
			"us.openai.gpt-6-luna",
		] as const) {
			expect(getSupportedThinkingLevels(getFixtureModel("amazon-bedrock", id)), id).toEqual([
				"off",
				"low",
				"medium",
				"high",
				"xhigh",
				"max",
			]);
		}
	});

	it.each([
		["gpt-6-sol", { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }, 272000],
		["gpt-6-luna", { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }, 272000],
		// Codex serves GPT-6.1 Terra with a 500K default context window.
		["gpt-6.1-terra", { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 }, 500000],
		// Codex serves GPT-6.2 Astra with its 272K default and GPT-6.2 Sol with 500K.
		["gpt-6.2-astra", { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }, 272000],
		["gpt-6.2-sol", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, 500000],
		// Codex serves GPT-6.3 Astra with its 272K default (openai/codex 219674a394f6, models.json).
		["gpt-6.3-astra", { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }, 272000],
	] as const)("includes official metadata for OpenAI and Codex %s", (modelId, cost, codexContextWindow) => {
		for (const provider of ["openai", "openai-codex"] as const) {
			const model = getFixtureModel(provider, modelId);
			expect(model).toMatchObject({
				input: ["text", "image"],
				cost: {
					...cost,
					tiers: [
						{
							inputTokensAbove: 272000,
							input: cost.input * 2,
							output: cost.output * 1.5,
							cacheRead: cost.cacheRead * 2,
							cacheWrite: cost.cacheWrite * 2,
						},
					],
				},
				contextWindow: provider === "openai-codex" ? codexContextWindow : 272000,
				maxTokens: 128000,
				compat: {
					supportsAdditionalTools: true,
					supportsMidConvoSystemMessages: true,
					supportsOpenAIGrammarTools: true,
					supportsToolSearch: true,
				},
			});
		}
	});

	it("includes only medium/high/xhigh for OpenAI GPT-5.5 Pro", () => {
		const model = getFixtureModel("openai", "gpt-5.5-pro");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toEqual(["medium", "high", "xhigh"]);
	});

	it("includes only medium/high/xhigh for OpenRouter GPT-5.5 Pro", () => {
		const model = getFixtureModel("openrouter", "openai/gpt-5.5-pro");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toEqual(["medium", "high", "xhigh"]);
	});

	it("includes low/high/max plus off for DeepSeek V4.1 Flash on the DeepSeek provider", () => {
		const model = getFixtureModel("deepseek", "deepseek-flash");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toEqual(["off", "low", "high", "max"]);
	});

	it("preserves low/high/max metadata for DeepSeek V4.1 Flash on OpenRouter", () => {
		const model = getFixtureModel("openrouter", "deepseek/deepseek-v4.1-flash");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toEqual(["off", "low", "high", "max"]);
	});

	it("preserves low/high/max metadata for DeepSeek V4.1 Flash on opencode-go", () => {
		const model = getFixtureModel("opencode-go", "deepseek-v4.1-flash");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toEqual(["low", "high", "max"]);
	});

	it("excludes thinking off for Moonshot Kimi K2.7 Code models", () => {
		const cases = [
			getFixtureModel("moonshotai", "kimi-k2.7-code"),
			getFixtureModel("moonshotai-cn", "kimi-k2.7-code"),
		];

		for (const model of cases) {
			expect(model).toBeDefined();
			expect(getSupportedThinkingLevels(model!)).toEqual(["minimal", "low", "medium", "high"]);
		}
	});

	it.each(["moonshotai", "moonshotai-cn"] as const)("uses the verified effort options for %s Kimi K3", (provider) => {
		const model = getFixtureModel(provider, "kimi-k3");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toEqual(["low", "high", "max"]);
	});

	it("includes only low, high, max for Kimi Coding K3", () => {
		const model = getFixtureModel("kimi-coding", "k3");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toEqual(["low", "high", "max"]);
	});

	it("excludes off for always-thinking Kimi Coding Highspeed", () => {
		const model = getFixtureModel("kimi-coding", "kimi-for-coding-highspeed");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).not.toContain("off");
	});

	it("includes only high for OpenCode Grok Build", () => {
		const model = getFixtureModel("opencode", "grok-build-0.1");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toEqual(["high"]);
	});

	it("includes only high/xhigh plus off for DeepSeek V4 Flash on OpenRouter", () => {
		const model = getFixtureModel("openrouter", "deepseek/deepseek-v4-flash");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toEqual(["off", "high", "xhigh"]);
	});

	it("includes max but not xhigh for OpenRouter Opus 4.6 (openai-completions API)", () => {
		const model = getFixtureModel("openrouter", "anthropic/claude-opus-4.6");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toContain("max");
		expect(getSupportedThinkingLevels(model!)).not.toContain("xhigh");
	});

	it("includes xhigh and max for Bedrock Claude Opus 5", () => {
		const model = getFixtureModel("amazon-bedrock", "global.anthropic.claude-opus-5");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toContain("xhigh");
		expect(getSupportedThinkingLevels(model!)).toContain("max");
	});

	it("includes xhigh but not off or max for xAI Grok 4.6", () => {
		const model = getFixtureModel("xai", "grok-4.6");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toEqual(["low", "medium", "high", "xhigh"]);
	});

	it("includes xhigh and max but not off for Bedrock Claude Fable 5", () => {
		const model = getFixtureModel("amazon-bedrock", "global.anthropic.claude-fable-5");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toContain("xhigh");
		expect(getSupportedThinkingLevels(model!)).toContain("max");
		expect(getSupportedThinkingLevels(model!)).not.toContain("off");
	});

	it.each([
		"anthropic.claude-fable-5-1",
		"global.anthropic.claude-fable-5-1",
		"us.anthropic.claude-fable-5-1",
	] as const)("includes xhigh and max but not off for Bedrock %s", (modelId) => {
		const model = getFixtureModel("amazon-bedrock", modelId);
		expect(model).toBeDefined();
		const levels = getSupportedThinkingLevels(model!);
		expect(levels).toContain("low");
		expect(levels).toContain("medium");
		expect(levels).toContain("high");
		expect(levels).toContain("xhigh");
		expect(levels).toContain("max");
		expect(levels).not.toContain("off");
	});
});
