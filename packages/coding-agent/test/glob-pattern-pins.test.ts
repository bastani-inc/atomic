import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import type { Model } from "@bastani/atomic-ai/compat";
import { describe, it } from "vitest";
import { resolveModelScopeFromModels } from "../src/core/model-resolver.js";
import { applyNamePatterns, applyPatterns } from "../src/core/package-manager-resource-patterns.js";

// Pins the glob semantics of the two minimatch call sites, so a minimatch upgrade that changes them fails here.

const MAX_PATTERN_LENGTH = 64 * 1024;
const WILDCARD_PATTERN_BUDGET_MS = 3_000;
const NAME_BACKSLASH_IS_A_SEPARATOR = process.platform === "win32";

function model(provider: string, id: string): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};
}

describe("model scope globs", () => {
	const models = [
		model("anthropic", "claude-sonnet-4"),
		model("anthropic", "claude-opus-4"),
		model("openai", "gpt-4o-mini"),
		model("openrouter", "meta-llama/llama-3.1-8b-instruct"),
	];
	const scope = (pattern: string) =>
		resolveModelScopeFromModels([pattern], models).scopedModels.map(
			({ model, thinkingLevel }) => `${model.provider}/${model.id}${thinkingLevel ? `:${thinkingLevel}` : ""}`,
		);

	it.each([
		["*sonnet*", ["anthropic/claude-sonnet-4"]],
		["ANTHROPIC/Claude-*", ["anthropic/claude-sonnet-4", "anthropic/claude-opus-4"]],
		["anthropic/claude-{sonnet,opus}-*:high", ["anthropic/claude-sonnet-4:high", "anthropic/claude-opus-4:high"]],
		["anthropic/!(claude-opus-*)", ["anthropic/claude-sonnet-4"]],
		["gpt-4?-mini", ["openai/gpt-4o-mini"]],
		["openrouter/*", []],
		["openrouter/**", ["openrouter/meta-llama/llama-3.1-8b-instruct"]],
		["**/llama-*", ["openrouter/meta-llama/llama-3.1-8b-instruct"]],
	])("%s selects %j", (pattern, expected) => {
		assert.deepEqual(scope(pattern), expected);
	});
});

describe("resource filter globs", () => {
	const base = resolve("/atomic-glob-pins");
	const files = [
		"extensions/a.ts",
		"extensions/sub/b.ts",
		"extensions/c.js",
		"skills/skill-a/SKILL.md",
		"skills/nested/skill-b/SKILL.md",
		"skills/.hidden/skill-c/SKILL.md",
		"themes/dark.json",
	];
	const select = (patterns: string[]) =>
		[
			...applyPatterns(
				files.map((file) => join(base, file)),
				patterns,
				base,
			),
		].map((path) => files.find((file) => join(base, file) === path));

	it.each([
		[["**/*.ts"], ["extensions/a.ts", "extensions/sub/b.ts"]],
		[["extensions/*.ts"], ["extensions/a.ts"]],
		[["extensions/**"], ["extensions/a.ts", "extensions/sub/b.ts", "extensions/c.js"]],
		[["**/*.{ts,js}"], ["extensions/a.ts", "extensions/sub/b.ts", "extensions/c.js"]],
		[["{extensions,themes}/*"], ["extensions/a.ts", "extensions/c.js", "themes/dark.json"]],
		[
			["!**/*.ts"],
			[
				"extensions/c.js",
				"skills/skill-a/SKILL.md",
				"skills/nested/skill-b/SKILL.md",
				"skills/.hidden/skill-c/SKILL.md",
				"themes/dark.json",
			],
		],
		[
			["extensions/**", "!extensions/sub/**"],
			["extensions/a.ts", "extensions/c.js"],
		],
		[["skills/*"], ["skills/skill-a/SKILL.md"]],
		[
			["**/skill-*"],
			["skills/skill-a/SKILL.md", "skills/nested/skill-b/SKILL.md", "skills/.hidden/skill-c/SKILL.md"],
		],
		[
			["skills/**", "!**/.hidden/**"],
			["skills/skill-a/SKILL.md", "skills/nested/skill-b/SKILL.md"],
		],
	])("%j selects %j", (patterns, expected) => {
		assert.deepEqual(select(patterns), expected);
	});

	it.each([
		[["server-*"], ["server-alpha"]],
		[["server{-,.}*"], ["server-alpha", "server.beta"]],
		[["!server-*"], ["server.beta", "other"]],
		[
			["*", "!other"],
			["server-alpha", "server.beta"],
		],
	])("names %j select %j", (patterns, expected) => {
		assert.deepEqual([...applyNamePatterns(["server-alpha", "server.beta", "other"], patterns)], expected);
	});

	it.each([
		["a\\\\{b,c}", ["a\\b", "a\\c"]],
		["{a,b}\\\\c", ["a\\c", "b\\c"]],
		["a\\\\*{,}", ["a\\b", "a\\c", "a\\*", "a\\{b,c}"]],
		["a\\\\\\*{,}", ["a\\*"]],
		["a\\\\\\{b,c\\}", ["a\\{b,c}"]],
	])(
		"an escaped backslash beside a brace group stays a backslash in %j (GHSA-c859-jr93-m5j4)",
		(pattern, expected) => {
			const names = ["ab", "ac", "bc", "a*", "a\\b", "a\\c", "b\\c", "a\\*", "a\\{b,c}", "a{b,c}"];
			assert.deepEqual([...applyNamePatterns(names, [pattern])], NAME_BACKSLASH_IS_A_SEPARATOR ? [] : expected);
		},
	);
});

describe("wildcard-only patterns at minimatch's length limit (GHSA-cf2h-pxjq-68xw)", () => {
	const fill = (part: string, prefix = "") => {
		const count = Math.floor((MAX_PATTERN_LENGTH - prefix.length) / (part.length + 1));
		return prefix + Array.from({ length: count }, () => part).join("/");
	};
	const corpus: Array<[part: string, pattern: string]> = [
		["*", fill("*")],
		["?", fill("?")],
		["*a", fill("*a")],
		["*/a", fill("*/a")],
		["{a,b}/*", fill("*", "{a,b}/")],
	];
	const timed = <T>(run: () => T): { value: T; ms: number } => {
		const started = performance.now();
		const value = run();
		return { value, ms: performance.now() - started };
	};

	it.each(corpus)("a resource filter of %j parts selects nothing within the budget", (_part, pattern) => {
		assert.ok(pattern.length < MAX_PATTERN_LENGTH);
		const base = resolve("/atomic-glob-pins");
		const { value, ms } = timed(() => applyPatterns([join(base, "extensions/a.ts")], [pattern], base));
		assert.deepEqual([...value], []);
		assert.ok(ms < WILDCARD_PATTERN_BUDGET_MS, `${Math.round(ms)} ms`);
	});

	it.each(corpus)("a model scope of %j parts selects nothing within the budget", (_part, pattern) => {
		assert.ok(pattern.length < MAX_PATTERN_LENGTH);
		const { value, ms } = timed(() =>
			resolveModelScopeFromModels([pattern], [model("anthropic", "claude-sonnet-4")]),
		);
		assert.deepEqual(value.scopedModels, []);
		assert.ok(ms < WILDCARD_PATTERN_BUDGET_MS, `${Math.round(ms)} ms`);
	});
});
