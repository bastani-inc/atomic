import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { loadAgentsFromDirWithDiagnostics } from "../../packages/subagents/src/agents/agent-loaders.js";
import { readMergedSubagentSettings } from "../../packages/subagents/src/agents/agent-overrides.js";

const directories: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-fallback-thinking-levels-"));
	directories.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the removed fallbackThinkingLevels field", () => {
	test("an agent file that still has it fails to load, and the diagnostic names the replacement", async () => {
		const dir = tempDir();
		const file = join(dir, "reviewer.md");
		writeFileSync(
			file,
			[
				"---",
				"name: reviewer",
				"description: Reviews diffs",
				"model: anthropic/claude-sonnet-4-6:high",
				"fallbackModels: openai/gpt-5",
				"fallbackThinkingLevels: medium",
				"---",
				"Review the diff.",
			].join("\n"),
		);
		const { agents, diagnostics } = await loadAgentsFromDirWithDiagnostics(dir, "user");
		assert.deepEqual(agents, []);
		assert.equal(diagnostics.length, 1);
		assert.equal(diagnostics[0]!.path, file);
		assert.match(diagnostics[0]!.message, /'fallbackThinkingLevels' was removed in Atomic 0\.12\.0/);
		assert.match(diagnostics[0]!.message, /fallbackModels: openai\/gpt-5:high/);
	});

	test("the same agent with the level on its fallback model loads and keeps that level", async () => {
		const dir = tempDir();
		writeFileSync(
			join(dir, "reviewer.md"),
			[
				"---",
				"name: reviewer",
				"description: Reviews diffs",
				"model: anthropic/claude-sonnet-4-6:high",
				"fallbackModels: openai/gpt-5:medium",
				"---",
				"Review the diff.",
			].join("\n"),
		);
		const { agents, diagnostics } = await loadAgentsFromDirWithDiagnostics(dir, "user");
		assert.deepEqual(diagnostics, []);
		assert.deepEqual(agents[0]?.fallbackModels, ["openai/gpt-5:medium"]);
	});

	test("a built-in override that still has it fails to load, and the error names the replacement", async () => {
		const file = join(tempDir(), "settings.json");
		writeFileSync(
			file,
			JSON.stringify({
				subagents: {
					agentOverrides: { worker: { fallbackModels: ["openai/gpt-5"], fallbackThinkingLevels: ["low"] } },
				},
			}),
		);
		await assert.rejects(readMergedSubagentSettings([file]), (error: Error) => {
			assert.match(error.message, /Builtin override 'worker' in '.*settings\.json' has 'fallbackThinkingLevels'/);
			assert.match(error.message, /Atomic 0\.12\.0 removed/);
			assert.match(error.message, /fallbackModels: openai\/gpt-5:high/);
			return true;
		});
	});
});
