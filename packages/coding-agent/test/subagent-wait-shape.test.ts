import assert from "node:assert/strict";
import { validateToolArguments } from "@bastani/atomic-ai";
import { test } from "vitest";
import subagentEagerFactory from "../../../packages/subagents/src/extension/index.js";
import { createEventBus } from "../src/core/event-bus.js";
import { createLazyBuiltinFactory } from "../src/core/extensions/lazy-builtin.js";
import { subagentsLazyBuiltinSpec } from "../src/core/extensions/lazy-builtins/subagents.js";
import { loadExtensionFromFactory } from "../src/core/extensions/loader.js";
import { createExtensionRuntime } from "../src/core/extensions/loader-runtime.js";
import type { ToolDefinition } from "../src/core/extensions/types.js";

async function subagentTools(): Promise<readonly ToolDefinition[]> {
	const lazy = await loadExtensionFromFactory(
		createLazyBuiltinFactory(subagentsLazyBuiltinSpec, async () => () => {}),
		process.cwd(),
		createEventBus(),
		createExtensionRuntime(),
	);
	const eager = await loadExtensionFromFactory(
		subagentEagerFactory,
		process.cwd(),
		createEventBus(),
		createExtensionRuntime(),
	);
	return [lazy, eager].map((extension) => {
		const tool = extension.tools.get("subagent")?.definition;
		assert.ok(tool?.prepareArguments);
		return tool;
	});
}

function prepare(tool: ToolDefinition, args: Record<string, unknown>) {
	assert.ok(tool.prepareArguments);
	return validateToolArguments(tool, {
		type: "toolCall",
		id: "subagent-wait-shape",
		name: tool.name,
		arguments: tool.prepareArguments(args),
	});
}

function rejection(tool: ToolDefinition, args: Record<string, unknown>): string {
	try {
		prepare(tool, args);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	assert.fail(`${tool.name} accepted ${JSON.stringify(args)}`);
}

test("a subagent wait without an id says the id is missing instead of reporting an unknown task (#6971)", async () => {
	const messages = (await subagentTools()).map((tool) => rejection(tool, { action: "wait" }));
	assert.equal(messages[0], messages[1]);
	assert.match(messages[0]!, /^Invalid subagent wait: id is required\. /);
	assert.match(messages[0]!, /\{ action: "wait", id: "task-1-0-2" \}/);
	assert.match(messages[0]!, /shell command with bash or powershell/);
	assert.doesNotMatch(messages[0]!, /\n/);
});

test("a subagent wait names every field it does not take, including a wait object, instead of ignoring them (#6971)", async () => {
	for (const tool of await subagentTools()) {
		const withWaitObject = rejection(tool, {
			action: "wait",
			id: "task-1-0-2",
			wait: { kind: "foreground", budgetMs: 1000 },
		});
		assert.match(withWaitObject, /^Invalid subagent wait: remove wait\. /);
		assert.match(withWaitObject, /budgetMs sets how long it waits/);
		assert.match(
			rejection(tool, { action: "wait", id: "task-1-0-2", agent: "worker", cwd: "/tmp" }),
			/remove agent and cwd\./,
		);
		assert.match(
			rejection(tool, { action: "wait", budgetMs: -1, task: "x" }),
			/^Invalid subagent wait: id is required; remove task; budgetMs must be /,
		);
	}
});

test("a strict-mode subagent wait with null-filled fields still waits, with a normalized budget (#6971)", async () => {
	const nulls = { agent: null, task: null, tasks: null, wait: null, cwd: null, model: null, context: null };
	for (const tool of await subagentTools()) {
		assert.deepEqual(prepare(tool, { action: "wait", id: "task-1-0-2", budgetMs: null, ...nulls }), {
			action: "wait",
			id: "task-1-0-2",
		});
		assert.deepEqual(prepare(tool, { action: "wait", id: "task-1-0-2", budgetMs: "250", ...nulls }), {
			action: "wait",
			id: "task-1-0-2",
			budgetMs: 250,
		});
	}
});

test("subagent launches still drop the removed foreground wait and routing fields (#6971)", async () => {
	for (const tool of await subagentTools()) {
		assert.deepEqual(prepare(tool, { agent: "worker", task: "hi", wait: { kind: "foreground" }, taskNeeds: ["x"] }), {
			agent: "worker",
			task: "hi",
		});
	}
});
