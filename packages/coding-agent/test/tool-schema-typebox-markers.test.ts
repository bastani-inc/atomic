import assert from "node:assert/strict";
import { test } from "vitest";
import subagentEagerFactory from "../../../packages/subagents/src/extension/index.js";
import { askWaitSchema } from "../../intercom/ask-wait.js";
import { createEventBus } from "../src/core/event-bus.js";
import { createLazyBuiltinFactory, type LazyBuiltinSpec } from "../src/core/extensions/lazy-builtin.js";
import { intercomLazyBuiltinSpec } from "../src/core/extensions/lazy-builtins/intercom.js";
import { subagentsLazyBuiltinSpec } from "../src/core/extensions/lazy-builtins/subagents.js";
import { type ExtensionFactory, loadExtensionFromFactory } from "../src/core/extensions/loader.js";
import { createExtensionRuntime } from "../src/core/extensions/loader-runtime.js";
import type { ToolDefinition } from "../src/core/extensions/types.js";
import { createToolDefinitionsFor } from "../src/core/tools/index.js";

/** A TypeBox modifier such as `~optional` or `~kind` that leaked into a schema's JSON. */
const TYPEBOX_MARKER = /"~[A-Za-z]+"/;

async function extensionTools(factory: ExtensionFactory): Promise<ToolDefinition[]> {
	const extension = await loadExtensionFromFactory(factory, process.cwd(), createEventBus(), createExtensionRuntime());
	return [...extension.tools.values()].map((entry) => entry.definition);
}

function lazy(spec: LazyBuiltinSpec): ExtensionFactory {
	return createLazyBuiltinFactory(spec, async () => () => {});
}

test("built-in tool schemas send providers no TypeBox marker such as ~optional (#7188)", async () => {
	const tools = [
		...Object.values(createToolDefinitionsFor(process.cwd(), undefined, true)),
		...(await extensionTools(lazy(subagentsLazyBuiltinSpec))),
		...(await extensionTools(lazy(intercomLazyBuiltinSpec))),
		...(await extensionTools(subagentEagerFactory)),
	];
	assert.ok(tools.some((tool) => tool.name === "subagent"));
	assert.ok(tools.some((tool) => tool.name === "intercom"));
	const leaks = tools
		.filter((tool) => TYPEBOX_MARKER.test(JSON.stringify(tool.parameters)))
		.map((tool) => `${tool.name}: ${TYPEBOX_MARKER.exec(JSON.stringify(tool.parameters))?.[0]}`);
	assert.deepEqual(leaks, []);
	assert.doesNotMatch(JSON.stringify(askWaitSchema), TYPEBOX_MARKER);
});
