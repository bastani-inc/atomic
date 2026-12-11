import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, test } from "vitest";
import { getSupportedThinkingLevels } from "../src/models.ts";
import type { Api, Model } from "../src/types.ts";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const temporaryRoots: string[] = [];

interface GeneratedModel {
	id: string;
	name: string;
	api: string;
	provider: string;
	reasoning: boolean;
	input: string[];
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		tiers?: Array<{
			inputTokensAbove: number;
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
		}>;
	};
	serviceTiers?: Model<Api>["serviceTiers"];
	contextWindow: number;
	maxTokens: number;
	thinkingLevelMap?: Record<string, string | null>;
	compat?: Record<string, unknown>;
	[key: string]: unknown;
	fastRoute?: unknown;
}

function generate(
	aiGatewayModels: readonly Record<string, unknown>[] = [],
	openRouterModels: readonly Record<string, unknown>[] = [],
	modelsDev: Record<string, { models: Record<string, object> }> = {},
): Record<string, Record<string, GeneratedModel>> {
	const fixtureRoot = mkdtempSync(join(tmpdir(), "pi-generate-gpt-6-astra-"));
	temporaryRoots.push(fixtureRoot);
	const isolatedPackageRoot = join(fixtureRoot, "package");
	mkdirSync(isolatedPackageRoot);
	for (const entry of ["package.json", "scripts", "src"]) {
		cpSync(join(packageRoot, entry), join(isolatedPackageRoot, entry), { recursive: true });
	}

	const preloadPath = join(fixtureRoot, "mock-model-apis.mjs");
	writeFileSync(
		preloadPath,
		`const aiGatewayModels = ${JSON.stringify(aiGatewayModels)};\n` +
			`const openRouterModels = ${JSON.stringify(openRouterModels)};\n` +
			`const modelsDev = ${JSON.stringify(modelsDev)};\n` +
			`globalThis.fetch = async (input) => {\n` +
			`  const url = String(input);\n` +
			`  if (url === "https://models.dev/api.json") return new Response(JSON.stringify(modelsDev), { status: 200 });\n` +
			`  if (url === "https://ai-gateway.vercel.sh/v1/models") return new Response(JSON.stringify({ data: aiGatewayModels }), { status: 200 });\n` +
			`  if (url === "https://openrouter.ai/api/v1/models") return new Response(JSON.stringify({ data: openRouterModels }), { status: 200 });\n` +
			`  return new Response(JSON.stringify({ data: [] }), { status: 200 });\n` +
			`};\n`,
	);

	const outputPath = join(fixtureRoot, "catalog");
	const result = spawnSync(
		process.execPath,
		[
			"--import",
			pathToFileURL(preloadPath).href,
			"scripts/generate-models.ts",
			"--json-only",
			"--json-output",
			outputPath,
		],
		{ cwd: isolatedPackageRoot, encoding: "utf8", timeout: 60_000 },
	);
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

	const read = (provider: string): Record<string, GeneratedModel> => {
		try {
			return JSON.parse(readFileSync(join(outputPath, `providers/${provider}.json`), "utf8"));
		} catch {
			return {};
		}
	};
	return {
		openai: read("openai"),
		"openai-codex": read("openai-codex"),
		"amazon-bedrock": read("amazon-bedrock"),
		azure: read("azure"),
		openrouter: read("openrouter"),
		"vercel-ai-gateway": read("vercel-ai-gateway"),
		"github-copilot": read("github-copilot"),
	};
}

function assertAstraCapabilities(model: GeneratedModel, provider: string): void {
	assert.equal(model.provider, provider);
	assert.equal(model.reasoning, true);
	assert.deepEqual(model.input, ["text", "image"]);
	assert.equal(model.contextWindow, 272_000);
	assert.equal(model.maxTokens, 128_000);
	assert.deepEqual(model.thinkingLevelMap, {
		off: null,
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: "max",
	});
	assert.deepEqual(getSupportedThinkingLevels(model as unknown as Model<Api>), [
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);
}

function astraIds(models: Record<string, GeneratedModel>): string[] {
	return Object.keys(models).filter((id) => id.includes("gpt-6-astra"));
}

afterEach(() => {
	for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

test("falls back to authoritative OpenAI and Codex GPT-6-Astra metadata without internal policy fields", () => {
	const catalogs = generate();
	const openai = catalogs.openai["gpt-6-astra"];
	const codex = catalogs["openai-codex"]["gpt-6-astra"];

	assert.ok(openai);
	assert.ok(codex);
	assertAstraCapabilities(openai, "openai");
	assertAstraCapabilities(codex, "openai-codex");
	assert.equal(openai.api, "openai-responses");
	assert.equal(codex.api, "openai-codex-responses");
	assert.equal(codex.name, "GPT-6-Astra");

	const standardCost = { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 };
	const longContextTier = {
		inputTokensAbove: 272_000,
		input: 20,
		output: 75,
		cacheRead: 2,
		cacheWrite: 25,
	};
	for (const model of [openai, codex]) {
		assert.deepEqual(model.cost, { ...standardCost, tiers: [longContextTier] });
		assert.equal(model.compat?.supportsAdditionalTools, true);
		assert.equal(model.compat?.supportsToolSearch, true);
		assert.equal("model_messages" in model, false);
		assert.equal("persistent_instructions" in model, false);
		assert.equal("tools" in model, false);
	}
	assert.equal(openai.compat?.supportsExplicitPromptCacheMode, true);
});

test("advertises OpenAI and Codex service tiers per model with their published rates (#3529)", () => {
	const catalogs = generate();
	const withLongContext = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
		input,
		output,
		cacheRead,
		cacheWrite,
		tiers: [
			{
				inputTokensAbove: 272_000,
				input: input * 2,
				output: output * 1.5,
				cacheRead: cacheRead * 2,
				cacheWrite: cacheWrite * 2,
			},
		],
	});
	const astraTiers = [
		{ id: "priority", cost: withLongContext(20, 100, 2, 25) },
		{ id: "ultrafast", cost: withLongContext(60, 300, 6, 75) },
	];
	assert.deepEqual(catalogs.openai["gpt-6-astra"]?.serviceTiers, astraTiers);
	assert.deepEqual(catalogs["openai-codex"]["gpt-6-astra"]?.serviceTiers, astraTiers);
	const sol56Priority = { id: "priority", cost: withLongContext(8, 40, 0.8, 10) };
	const sol61Priority = { id: "priority", cost: withLongContext(4, 20, 0.2, 5) };
	assert.deepEqual(catalogs.openai["gpt-5.6-sol"]?.serviceTiers, [
		sol56Priority,
		{ id: "ultrafast", cost: withLongContext(24, 120, 2.4, 30) },
	]);
	const sol61Tiers = [sol61Priority, { id: "ultrafast", cost: withLongContext(12, 60, 0.6, 15) }];
	assert.deepEqual(catalogs.openai["gpt-6.1-sol"]?.serviceTiers, sol61Tiers);
	assert.deepEqual(catalogs["openai-codex"]["gpt-5.6-sol"]?.serviceTiers, [sol56Priority]);
	assert.deepEqual(catalogs["openai-codex"]["gpt-6.1-sol"]?.serviceTiers, [
		{ id: "priority", cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
		{ id: "ultrafast", cost: { input: 12, output: 60, cacheRead: 0.6, cacheWrite: 15 } },
	]);
	// GPT-6.2 Fast is 2x Standard; Ultrafast is 3x Standard until March 1, 2027.
	const astra62Tiers = [
		{ id: "priority", cost: withLongContext(16, 80, 0.8, 20) },
		{ id: "ultrafast", cost: withLongContext(24, 120, 1.2, 30) },
	];
	const sol62Tiers = [
		{ id: "priority", cost: withLongContext(4, 20, 0.2, 5) },
		{ id: "ultrafast", cost: withLongContext(6, 30, 0.3, 7.5) },
	];
	assert.deepEqual(catalogs.openai["gpt-6.2-astra"]?.serviceTiers, astra62Tiers);
	assert.deepEqual(catalogs.openai["gpt-6.2-sol"]?.serviceTiers, sol62Tiers);
	assert.deepEqual(catalogs["openai-codex"]["gpt-6.2-astra"]?.serviceTiers, astra62Tiers);
	assert.deepEqual(catalogs["openai-codex"]["gpt-6.2-sol"]?.serviceTiers, sol62Tiers);
	// GPT-6.3 Astra Fast is 2x Standard, and OpenAI documents no Ultrafast tier for it.
	const astra63Tiers = [{ id: "priority", cost: withLongContext(16, 80, 0.8, 20) }];
	assert.deepEqual(catalogs.openai["gpt-6.3-astra"]?.serviceTiers, astra63Tiers);
	assert.deepEqual(catalogs["openai-codex"]["gpt-6.3-astra"]?.serviceTiers, astra63Tiers);

	const codexTierIds = Object.fromEntries(
		Object.entries(catalogs["openai-codex"]).map(([id, model]) => [
			id,
			(model.serviceTiers ?? []).map((tier) => tier.id),
		]),
	);
	assert.deepEqual(codexTierIds, {
		"gpt-5.6-luna": ["priority"],
		"gpt-5.6-sol": ["priority"],
		"gpt-5.6-terra": ["priority"],
		"gpt-6-astra": ["priority", "ultrafast"],
		"gpt-6-luna": ["priority"],
		"gpt-6-sol": ["priority"],
		"gpt-6.1-sol": ["priority", "ultrafast"],
		"gpt-6.1-terra": [],
		"gpt-6.2-astra": ["priority", "ultrafast"],
		"gpt-6.2-sol": ["priority", "ultrafast"],
		"gpt-6.3-astra": ["priority"],
	});
	// The API publishes GPT-6.1 Terra Fast at 2x Standard; Codex does not list a Terra service tier yet.
	assert.deepEqual(catalogs.openai["gpt-6.1-terra"]?.serviceTiers, [
		{ id: "priority", cost: withLongContext(2, 10, 0.1, 2.5) },
	]);
});

test("gives Codex GPT-6.1 Sol a 500K context without long-context pricing and leaves every other entry alone", () => {
	const catalogs = generate();
	const standardSol61 = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };

	// Codex raised the default context for GPT-6.1 Sol and does not charge long-context fees on the subscription.
	const codexSol = catalogs["openai-codex"]["gpt-6.1-sol"];
	assert.ok(codexSol);
	assert.equal(codexSol.contextWindow, 500_000);
	assert.equal(codexSol.maxTokens, 128_000);
	assert.deepEqual(codexSol.cost, standardSol61);
	assert.equal("tiers" in codexSol.cost, false);
	assert.deepEqual(
		codexSol.serviceTiers?.map((tier) => ({ id: tier.id, tiered: tier.cost.tiers !== undefined })),
		[
			{ id: "priority", tiered: false },
			{ id: "ultrafast", tiered: false },
		],
		"Fast and Ultrafast subscription usage carries no long-context fee either",
	);
	assert.equal(
		catalogs["openai-codex"]["gpt-6-sol"]?.serviceTiers?.every((tier) => tier.cost.tiers !== undefined),
		true,
		"other Codex models keep long-context pricing on their service tiers",
	);

	// The API model stays capped at 272K and keeps the whole-request long-context tier.
	const apiSol = catalogs.openai["gpt-6.1-sol"];
	assert.ok(apiSol);
	assert.equal(apiSol.contextWindow, 272_000);
	assert.deepEqual(apiSol.cost, {
		...standardSol61,
		tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
	});

	// Other Codex models keep their context windows and long-context pricing.
	const otherCodex = Object.fromEntries(
		Object.entries(catalogs["openai-codex"])
			.filter(([id]) => id !== "gpt-6.1-sol")
			.map(([id, model]) => [id, { contextWindow: model.contextWindow, tiered: model.cost.tiers !== undefined }]),
	);
	assert.deepEqual(otherCodex, {
		"gpt-5.6-luna": { contextWindow: 272_000, tiered: true },
		"gpt-5.6-sol": { contextWindow: 272_000, tiered: true },
		"gpt-5.6-terra": { contextWindow: 272_000, tiered: true },
		"gpt-6-astra": { contextWindow: 272_000, tiered: true },
		"gpt-6-luna": { contextWindow: 272_000, tiered: true },
		"gpt-6-sol": { contextWindow: 272_000, tiered: true },
		"gpt-6.1-terra": { contextWindow: 500_000, tiered: true },
		"gpt-6.2-astra": { contextWindow: 272_000, tiered: true },
		"gpt-6.2-sol": { contextWindow: 500_000, tiered: true },
		"gpt-6.3-astra": { contextWindow: 272_000, tiered: true },
	});
});

test("prefers a models.dev OpenAI Astra row over the missing-model fallback", () => {
	const openai = generate([], [], {
		openai: {
			models: {
				"gpt-6-astra": {
					name: "models.dev Astra fixture",
					tool_call: true,
					reasoning: true,
					reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh", "max"] }],
					modalities: { input: ["text", "image"], output: ["text"] },
					limit: { context: 1_050_000, output: 128_000 },
					cost: { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
				},
			},
		},
	}).openai["gpt-6-astra"];

	assert.ok(openai);
	assert.equal(openai.name, "models.dev Astra fixture");
	assertAstraCapabilities(openai, "openai");
	assert.deepEqual(openai.cost, {
		input: 10,
		output: 50,
		cacheRead: 1,
		cacheWrite: 12.5,
		tiers: [{ inputTokensAbove: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }],
	});
	assert.equal(openai.compat?.supportsAdditionalTools, true);
	assert.equal(openai.compat?.supportsToolSearch, true);
	assert.equal(openai.compat?.supportsExplicitPromptCacheMode, true);
});

test("generates only the three Codex-advertised Bedrock IDs with safe zero pricing", () => {
	const bedrock = generate()["amazon-bedrock"];
	assert.deepEqual(astraIds(bedrock), ["global.openai.gpt-6-astra", "openai.gpt-6-astra", "us.openai.gpt-6-astra"]);
	assert.equal(bedrock["eu.openai.gpt-6-astra"], undefined);

	const expectedNames: Record<string, string> = {
		"openai.gpt-6-astra": "GPT-6-Astra",
		"global.openai.gpt-6-astra": "GPT-6-Astra (Global)",
		"us.openai.gpt-6-astra": "GPT-6-Astra (US cross-region)",
	};
	for (const id of astraIds(bedrock)) {
		const model = bedrock[id];
		assertAstraCapabilities(model, "amazon-bedrock");
		assert.equal(model.api, "bedrock-converse-stream");
		assert.equal(model.name, expectedNames[id]);
		assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		assert.equal(model.compat?.supportsToolSearch, undefined);
		assert.equal(model.compat?.supportsAdditionalTools, undefined);
	}
});

test("gives Bedrock GPT-6.1 Sol, GPT-6 Sol, and GPT-6 Luna routes their published reasoning efforts", () => {
	const fixture = {
		name: "fixture",
		reasoning: true,
		tool_call: true,
		limit: { context: 1_050_000, output: 128_000 },
	};
	const solIds = ["openai.gpt-6.1-sol", "us.openai.gpt-6.1-sol", "global.openai.gpt-6.1-sol"];
	const gpt6Ids = ["openai.gpt-6-sol", "global.openai.gpt-6-sol", "us.openai.gpt-6-luna"];
	const bedrock = generate([], [], {
		"amazon-bedrock": { models: Object.fromEntries([...solIds, ...gpt6Ids].map((id) => [id, fixture])) },
	})["amazon-bedrock"];
	const efforts = { minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };

	// OpenAI: GPT-6.1 Sol supports low, medium (default), high, xhigh, and max; not none or minimal.
	for (const id of solIds) assert.deepEqual(bedrock[id]?.thinkingLevelMap, { off: null, ...efforts }, id);
	// AWS model cards: GPT-6 Sol and GPT-6 Luna accept none, low, medium, high, xhigh, or max.
	for (const id of gpt6Ids) assert.deepEqual(bedrock[id]?.thinkingLevelMap, { off: "none", ...efforts }, id);
});

test("keeps models.dev pricing tiers for Amazon Bedrock models", () => {
	const bedrock = generate([], [], {
		"amazon-bedrock": {
			models: {
				"openai.tier-fixture": {
					name: "Bedrock tier fixture",
					tool_call: true,
					modalities: { input: ["text"], output: ["text"] },
					limit: { context: 1_050_000, output: 128_000 },
					cost: {
						input: 5,
						output: 30,
						cache_read: 0.5,
						tiers: [
							{
								tier: { type: "context", size: 272_000 },
								input: 10,
								output: 45,
								cache_read: 1,
							},
						],
					},
				},
				"openai.untiered-fixture": {
					name: "Bedrock untiered fixture",
					tool_call: true,
					modalities: { input: ["text"], output: ["text"] },
					limit: { context: 128_000, output: 8_192 },
					cost: { input: 1, output: 2 },
				},
			},
		},
	})["amazon-bedrock"];

	assert.deepEqual(bedrock["openai.tier-fixture"]?.cost, {
		input: 5,
		output: 30,
		cacheRead: 0.5,
		cacheWrite: 0,
		tiers: [{ inputTokensAbove: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 0 }],
	});
	assert.deepEqual(bedrock["openai.untiered-fixture"]?.cost, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
});

test("does not fabricate Azure, OpenRouter, or Vercel GPT-6-Astra availability", () => {
	const catalogs = generate();
	assert.deepEqual(astraIds(catalogs.azure), []);
	assert.deepEqual(astraIds(catalogs.openrouter), []);
	assert.deepEqual(astraIds(catalogs["vercel-ai-gateway"]), []);
});

test("falls back to OpenAI and Codex GPT-6.3 Astra metadata from OpenAI's docs and Codex's catalog", () => {
	const catalogs = generate();
	const openai = catalogs.openai["gpt-6.3-astra"];
	const codex = catalogs["openai-codex"]["gpt-6.3-astra"];

	assert.ok(openai);
	assert.ok(codex);
	assertAstraCapabilities(openai, "openai");
	assertAstraCapabilities(codex, "openai-codex");
	assert.equal(openai.api, "openai-responses");
	assert.equal(codex.api, "openai-codex-responses");
	assert.equal(openai.name, "GPT-6.3 Astra");
	assert.equal(codex.name, "GPT-6.3 Astra");

	const longContextTier = { inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 };
	for (const model of [openai, codex]) {
		assert.deepEqual(model.cost, { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, tiers: [longContextTier] });
		assert.equal(model.compat?.supportsAdditionalTools, true);
		assert.equal(model.compat?.supportsToolSearch, true);
	}
});

test("generates the Codex-advertised Bedrock GPT-6.3 Astra IDs with safe zero pricing", () => {
	const bedrock = generate()["amazon-bedrock"];
	const expectedNames: Record<string, string> = {
		"global.openai.gpt-6.3-astra": "GPT-6.3 Astra (Global)",
		"openai.gpt-6.3-astra": "GPT-6.3 Astra",
		"us.openai.gpt-6.3-astra": "GPT-6.3 Astra (US cross-region)",
	};
	assert.deepEqual(
		Object.keys(bedrock).filter((id) => id.includes("gpt-6.3-astra")),
		Object.keys(expectedNames),
	);
	for (const [id, name] of Object.entries(expectedNames)) {
		const model = bedrock[id];
		assertAstraCapabilities(model, "amazon-bedrock");
		assert.equal(model.api, "bedrock-converse-stream");
		assert.equal(model.name, name);
		assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	}
});

test("keeps GPT-6.3 Astra off Azure until Microsoft Foundry lists it", () => {
	const catalogs = generate();
	assert.equal(catalogs.azure["gpt-6.3-astra"], undefined);
	assert.equal(catalogs.azure["gpt-6.2-astra"]?.contextWindow, 1_050_000);
});

test("preserves live-provider Astra IDs, long-context prices, and provider-owned fast semantics", () => {
	const catalogs = generate(
		[
			{
				id: "openai/gpt-6-astra",
				name: "GPT-6 Astra",
				context_window: 1_050_000,
				max_tokens: 128_000,
				tags: ["tool-use", "reasoning", "vision", "web-search"],
				pricing: {
					input: "0.00001",
					input_tiers: [
						{ cost: "0.00001", max: 272_001 },
						{ cost: "0.00002", min: 272_001 },
					],
					output: "0.00005",
					output_tiers: [
						{ cost: "0.00005", max: 272_001 },
						{ cost: "0.000075", min: 272_001 },
					],
					input_cache_read: "0.000001",
					input_cache_read_tiers: [
						{ cost: "0.000001", max: 272_001 },
						{ cost: "0.000002", min: 272_001 },
					],
					input_cache_write: "0.0000125",
					input_cache_write_tiers: [
						{ cost: "0.0000125", max: 272_001 },
						{ cost: "0.000025", min: 272_001 },
					],
				},
			},
			{
				id: "openai/gpt-6-astra-fast",
				name: "GPT-6 Astra Fast",
				context_window: 1_050_000,
				max_tokens: 128_000,
				tags: ["tool-use", "reasoning", "vision", "web-search"],
				pricing: {
					input: "0.00002",
					input_tiers: [
						{ cost: "0.00002", max: 272_001 },
						{ cost: "0.00004", min: 272_001 },
					],
					output: "0.0001",
					output_tiers: [
						{ cost: "0.0001", max: 272_001 },
						{ cost: "0.00015", min: 272_001 },
					],
					input_cache_read: "0.000002",
					input_cache_read_tiers: [
						{ cost: "0.000002", max: 272_001 },
						{ cost: "0.000004", min: 272_001 },
					],
					input_cache_write: "0.0000125",
					input_cache_write_tiers: [
						{ cost: "0.0000125", max: 272_001 },
						{ cost: "0.000025", min: 272_001 },
					],
				},
			},
		],
		[
			{
				id: "openai/gpt-6-astra",
				name: "OpenAI: GPT-6 Astra",
				supported_parameters: ["reasoning", "reasoning_effort", "tools"],
				architecture: { modality: "text+image+file->text" },
				pricing: {
					prompt: "0.00001",
					completion: "0.00005",
					input_cache_read: "0.000001",
					input_cache_write: "0.0000125",
					overrides: [
						{
							min_prompt_tokens: 272_000,
							prompt: "0.00002",
							completion: "0.000075",
							input_cache_read: "0.000002",
							input_cache_write: "0.000025",
						},
					],
				},
				top_provider: { context_length: 1_050_000, max_completion_tokens: 128_000 },
				reasoning: { mandatory: true, supported_efforts: ["low", "medium", "high", "xhigh", "max"] },
			},
			{
				id: "openai/gpt-6-astra-pro",
				name: "OpenAI: GPT-6 Astra Pro",
				supported_parameters: ["reasoning", "reasoning_effort", "tools"],
				architecture: { modality: "text+image+file->text" },
				pricing: {
					prompt: "0.00001",
					completion: "0.00005",
					input_cache_read: "0.000001",
					input_cache_write: "0.0000125",
					overrides: [
						{
							min_prompt_tokens: 272_000,
							prompt: "0.00002",
							completion: "0.000075",
							input_cache_read: "0.000002",
							input_cache_write: "0.000025",
						},
					],
				},
				top_provider: { context_length: 1_050_000, max_completion_tokens: 128_000 },
				reasoning: { mandatory: true, supported_efforts: ["low", "medium", "high", "xhigh", "max"] },
			},
		],
	);
	const vercel = catalogs["vercel-ai-gateway"];
	const openrouter = catalogs.openrouter;

	assert.deepEqual(astraIds(vercel), ["openai/gpt-6-astra", "openai/gpt-6-astra-fast"]);
	assert.equal(vercel["openai/gpt-6-astra-fast"].fastRoute, undefined);
	assert.deepEqual(vercel["openai/gpt-6-astra"].cost, {
		input: 10,
		output: 50,
		cacheRead: 1,
		cacheWrite: 12.5,
		tiers: [{ inputTokensAbove: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }],
	});
	assert.deepEqual(vercel["openai/gpt-6-astra-fast"].cost, {
		input: 20,
		output: 100,
		cacheRead: 2,
		cacheWrite: 12.5,
		tiers: [{ inputTokensAbove: 272_000, input: 40, output: 150, cacheRead: 4, cacheWrite: 25 }],
	});
	assert.deepEqual(astraIds(openrouter), ["openai/gpt-6-astra", "openai/gpt-6-astra-pro"]);
	for (const id of astraIds(openrouter)) {
		assert.deepEqual(openrouter[id].cost, {
			input: 10,
			output: 50,
			cacheRead: 1,
			cacheWrite: 12.5,
			tiers: [{ inputTokensAbove: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }],
		});
	}
});

test("adds a Copilot Astra fallback without inventing Copilot pricing or fast entitlement", () => {
	const copilot = generate()["github-copilot"];
	assert.deepEqual(astraIds(copilot), ["gpt-6-astra"]);
	const model = copilot["gpt-6-astra"];
	assertAstraCapabilities(model, "github-copilot");
	assert.equal(model.api, "openai-responses");
	assert.equal(model.baseUrl, "https://api.individual.githubcopilot.com");
	assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	assert.equal(model.fastRoute, undefined);
});

test("prefers Copilot catalog metadata and routes Astra through Responses", () => {
	const copilot = generate([], [], {
		"github-copilot": {
			models: {
				"gpt-6-astra": {
					name: "Copilot Astra fixture",
					provider: { npm: "@ai-sdk/openai" },
					tool_call: true,
					reasoning: true,
					modalities: { input: ["text", "image"], output: ["text"] },
					limit: { context: 1_050_000, output: 128_000 },
					cost: { input: 3, output: 9, cache_read: 0.3 },
				},
			},
		},
	})["github-copilot"];
	assert.deepEqual(astraIds(copilot), ["gpt-6-astra"]);
	const model = copilot["gpt-6-astra"];
	assert.equal(model.name, "Copilot Astra fixture");
	assert.equal(model.api, "openai-responses");
	assert.equal(model.contextWindow, 1_000_000);
	assert.deepEqual(model.cost, { input: 3, output: 9, cacheRead: 0.3, cacheWrite: 0 });
});
