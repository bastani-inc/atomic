import assert from "node:assert/strict";
import { validateToolArguments } from "@bastani/atomic-ai";
import { test } from "vitest";
import { createEventBus } from "../src/core/event-bus.js";
import { createLazyBuiltinFactory, type LazyBuiltinSpec } from "../src/core/extensions/lazy-builtin.js";
import { intercomLazyBuiltinSpec } from "../src/core/extensions/lazy-builtins/intercom.js";
import { subagentsLazyBuiltinSpec } from "../src/core/extensions/lazy-builtins/subagents.js";
import { loadExtensionFromFactory } from "../src/core/extensions/loader.js";
import { createExtensionRuntime } from "../src/core/extensions/loader-runtime.js";
import type { ToolDefinition } from "../src/core/extensions/types.js";
import { createBashToolDefinition } from "../src/core/tools/bash.js";
import { createPowerShellToolDefinition } from "../src/core/tools/powershell.js";
import { createReadToolDefinition } from "../src/core/tools/read.js";
import { createSearchToolDefinition } from "../src/core/tools/search.js";

async function lazyTool(spec: LazyBuiltinSpec, name: string): Promise<ToolDefinition> {
	const factory = createLazyBuiltinFactory(spec, async () => () => {});
	const extension = await loadExtensionFromFactory(factory, process.cwd(), createEventBus(), createExtensionRuntime());
	const tool = extension.tools.get(name)?.definition;
	assert.ok(tool);
	return tool;
}

function prepare(tool: ToolDefinition, args: Record<string, unknown>) {
	assert.ok(tool.prepareArguments);
	return validateToolArguments(tool, {
		type: "toolCall",
		id: "wait-test",
		name: tool.name,
		arguments: tool.prepareArguments(args),
	});
}

const cwd = process.cwd();
const shellAndHistory: ReadonlyArray<readonly [ToolDefinition, Record<string, unknown>]> = [
	[createBashToolDefinition(cwd), { command: "true" }],
	[createPowerShellToolDefinition(cwd), { command: "Write-Output ok" }],
	[createReadToolDefinition(cwd), { path: "history://sessions" }],
	[createSearchToolDefinition(cwd), { pattern: "test", paths: "history://sessions" }],
];
const invalidBudgets = [
	-1,
	NaN,
	Infinity,
	-Infinity,
	true,
	{},
	"",
	"-1",
	"1e3",
	"0x1",
	"abc",
	"1.2.3",
	" 10",
	"9".repeat(400),
];
const budgetCases = [
	[0, 0],
	["0", 0],
	[50, 50],
	["120000", 120000],
	[50.25, 50.25],
	["50.25", 50.25],
] as const;

test("shells, history, and Intercom accept the same observation waits before model validation (#6758)", async () => {
	const intercom = await lazyTool(intercomLazyBuiltinSpec, "intercom");
	const cases = [
		[null, undefined],
		[{ kind: "background" }, { kind: "background" }],
		[{ kind: "background", budgetMs: null }, { kind: "background" }],
		// A zero budget returns at once in the background too, so it doesn't conflict (#7188).
		[{ kind: "background", budgetMs: 0 }, { kind: "background" }],
		[{ kind: "foreground" }, { kind: "foreground" }],
		[{ kind: "foreground", budgetMs: null }, { kind: "foreground" }],
		[{ budgetMs: null }, { kind: "foreground" }],
		[
			{ kind: null, budgetMs: 50 },
			{ kind: "foreground", budgetMs: 50 },
		],
		...budgetCases.flatMap(([raw, budgetMs]) => [
			[{ budgetMs: raw }, { kind: "foreground", budgetMs }],
			[
				{ kind: "foreground", budgetMs: raw },
				{ kind: "foreground", budgetMs },
			],
		]),
	] as const;
	const invalid = [
		{},
		[],
		"background",
		{ kind: null },
		{ kind: "other", budgetMs: 50 },
		{ kind: "background", budgetMs: "50" },
		{ kind: "foreground", extra: null },
		...invalidBudgets.flatMap((budgetMs) => [{ kind: "foreground", budgetMs }, { budgetMs }]),
	];
	for (const [tool, args] of [
		...shellAndHistory,
		[intercom, { action: "ask", to: "peer", message: "Hello" }],
	] as const) {
		assert.deepEqual(prepare(tool, args), args);
		for (const [wait, normalized] of cases) {
			assert.deepEqual(
				prepare(tool, { ...args, wait }),
				normalized === undefined ? args : { ...args, wait: normalized },
				tool.name,
			);
		}
		for (const wait of invalid) {
			assert.throws(
				() => prepare(tool, { ...args, wait }),
				/^Error: Invalid [^:\n]*wait: [^\n]*\{ budgetMs: 50 \}[^\n]*$/,
				tool.name,
			);
		}
	}
});

test("shells, history, and subagent task waits accept the same budgets before model validation (#6758)", async () => {
	const subagent = await lazyTool(subagentsLazyBuiltinSpec, "subagent");
	const args = { action: "wait", id: "task-1" };
	for (const tool of [...shellAndHistory.map(([tool]) => tool), subagent]) {
		assert.deepEqual(prepare(tool, args), args);
		assert.deepEqual(prepare(tool, { ...args, budgetMs: null }), args);
		for (const [raw, budgetMs] of budgetCases) {
			assert.deepEqual(prepare(tool, { ...args, budgetMs: raw }), { ...args, budgetMs }, tool.name);
		}
		for (const budgetMs of invalidBudgets) {
			assert.throws(
				() => prepare(tool, { ...args, budgetMs }),
				/^Error: Invalid [^:\n]*wait: [^\n]*budgetMs: 50[^\n]*$/,
				tool.name,
			);
		}
	}
});
