import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, test } from "vitest";
import { getSupportedThinkingLevels } from "../src/models.ts";
import type { Api, Model } from "../src/types.ts";

/**
 * Claude Opus 5.6 and Claude Sonnet 5.6 take the same thinking, effort and mid-conversation settings as
 * Claude Opus 5.5 and Claude Sonnet 5.5. A models.dev row without effort metadata must still get them.
 * https://platform.claude.com/docs/en/models/opus-5-6/whats-new-opus-5-6
 * https://platform.claude.com/docs/en/models/sonnet-5-6/whats-new-sonnet-5-6
 */

type GeneratedModel = Omit<Model<Api>, "compat"> & { compat?: Record<string, unknown> };

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const temporaryRoots: string[] = [];

afterEach(() => {
	for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function claude(id: string, name: string, cost: { input: number; output: number }) {
	return {
		id,
		name,
		tool_call: true,
		reasoning: true,
		temperature: false,
		modalities: { input: ["text", "image", "pdf"], output: ["text"] },
		cost: { ...cost, cache_read: cost.input / 20, cache_write: cost.input * 1.25 },
		limit: { context: 1_000_000, output: 128_000 },
		provider: { npm: "@ai-sdk/anthropic" },
	};
}

const CATALOG = {
	anthropic: {
		models: {
			"claude-opus-5-6": claude("claude-opus-5-6", "Claude Opus 5.6", { input: 4, output: 20 }),
			"claude-sonnet-5-6": claude("claude-sonnet-5-6", "Claude Sonnet 5.6", { input: 2, output: 10 }),
		},
	},
};

function generateAnthropic(): Record<string, GeneratedModel> {
	const fixtureRoot = mkdtempSync(join(tmpdir(), "pi-generate-claude-5-6-"));
	temporaryRoots.push(fixtureRoot);
	const isolatedPackageRoot = join(fixtureRoot, "package");
	mkdirSync(isolatedPackageRoot);
	for (const entry of ["package.json", "scripts", "src"]) {
		cpSync(join(packageRoot, entry), join(isolatedPackageRoot, entry), { recursive: true });
	}
	const preloadPath = join(fixtureRoot, "mock-model-apis.mjs");
	writeFileSync(
		preloadPath,
		`const catalog = ${JSON.stringify(CATALOG)};\n` +
			`globalThis.fetch = async (input) => {\n` +
			`  const url = String(input);\n` +
			`  if (url === "https://models.dev/api.json") return new Response(JSON.stringify(catalog), { status: 200 });\n` +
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
	return JSON.parse(readFileSync(join(outputPath, "providers/anthropic.json"), "utf8"));
}

test("Claude Opus 5.6 and Sonnet 5.6 get Claude 5.5's effort levels and mid-conversation changes", () => {
	const models = generateAnthropic();
	for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
		const model = models[id];
		assert.ok(model, `expected ${id} to be generated`);
		assert.equal(model.api, "anthropic-messages");
		assert.deepEqual(getSupportedThinkingLevels(model as Model<Api>), ["low", "medium", "high", "xhigh", "max"], id);
		assert.equal(model.thinkingLevelMap?.off, null, id);
		assert.deepEqual(
			{
				forceAdaptiveThinking: model.compat?.forceAdaptiveThinking,
				supportsMidConvoEffort: model.compat?.supportsMidConvoEffort,
				supportsMidConvoSystemMessages: model.compat?.supportsMidConvoSystemMessages,
				supportsMidConvoToolChanges: model.compat?.supportsMidConvoToolChanges,
				supportsTemperature: model.compat?.supportsTemperature,
			},
			{
				forceAdaptiveThinking: true,
				supportsMidConvoEffort: true,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
				supportsTemperature: false,
			},
			id,
		);
	}
});
