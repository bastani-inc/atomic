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
	assert.match(messages[0]!, /\{ action: "wait", id: "TASK_ID" \}[^\n]*where TASK_ID is the task ID it returned/);
	assert.match(messages[0]!, /shell command with bash or powershell/);
	assert.doesNotMatch(messages[0]!, /\n/);
});

test("a subagent wait leaves out the fields a wait doesn't use, a launch with a stray wait action and no id launches (#6971, #7188)", async () => {
	for (const tool of await subagentTools()) {
		assert.deepEqual(
			prepare(tool, { action: "wait", id: "task-1-0-2", wait: { kind: "foreground", budgetMs: 1000 } }),
			{ action: "wait", id: "task-1-0-2" },
		);
		// `agent` alone may name the child to wait for, so it never turns a wait into a launch.
		assert.deepEqual(prepare(tool, { action: "wait", id: "task-1-0-2", agent: "worker", cwd: "/tmp" }), {
			action: "wait",
			id: "task-1-0-2",
		});
		assert.deepEqual(
			prepare(tool, { action: "wait", agent: "worker", task: "Review the diff", id: "", budgetMs: 1000 }),
			{ agent: "worker", task: "Review the diff" },
		);
		assert.deepEqual(
			prepare(tool, { action: "wait", tasks: [{ agent: "worker", task: "Review the diff" }], id: "" }),
			{ tasks: [{ agent: "worker", task: "Review the diff" }] },
		);
		assert.match(rejection(tool, { action: "wait", agent: "worker" }), /^Invalid subagent wait: id is required\. /);
		// action: "wait" and a task ID both ask for the wait; the launch fields beside them are left out.
		assert.deepEqual(
			prepare(tool, { action: "wait", id: "task-1-0-2", agent: "worker", task: "Review the diff", budgetMs: 0 }),
			{ action: "wait", id: "task-1-0-2", budgetMs: 0 },
		);
	}
});

test("a subagent call with a task ID and no action waits, or is refused when it also names a task (#7188)", async () => {
	for (const tool of await subagentTools()) {
		assert.deepEqual(prepare(tool, { id: "task-1-0-2", budgetMs: 0 }), {
			action: "wait",
			id: "task-1-0-2",
			budgetMs: 0,
		});
		assert.deepEqual(prepare(tool, { action: null, id: "task-1-0-2", cwd: "/tmp" }), {
			action: "wait",
			id: "task-1-0-2",
		});
		assert.equal(
			rejection(tool, { id: "task-1-0-2", agent: "worker", task: "Review the diff" }),
			'Invalid subagent wait: it names both new work and a task to wait for (id "task-1-0-2"), so it is unclear which you mean. To run subagent, leave out action, id and budgetMs: subagent({ agent: "worker", task: "Review the diff" }). To wait for "task-1-0-2", send only: subagent({ action: "wait", id: "task-1-0-2" }).',
		);
		// An explicit management action keeps its own meaning, and a launch with a blank id launches.
		assert.deepEqual(prepare(tool, { action: "status", id: "task-1-0-2" }), { action: "status", id: "task-1-0-2" });
		for (const id of ["", "   "]) {
			assert.deepEqual(prepare(tool, { agent: "worker", task: "Review the diff", id }), {
				agent: "worker",
				task: "Review the diff",
				id,
			});
		}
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

test("subagent launches still drop the removed foreground wait (#6971) and refuse the removed routing fields", async () => {
	for (const tool of await subagentTools()) {
		assert.deepEqual(prepare(tool, { agent: "worker", task: "hi", wait: { kind: "foreground" } }), {
			agent: "worker",
			task: "hi",
		});
		for (const field of ["taskNeeds", "modelConstraints"]) {
			assert.throws(
				() => prepare(tool, { agent: "worker", task: "hi", [field]: ["x"] }),
				new RegExp(`unknown field "${field}"`),
			);
		}
	}
});
