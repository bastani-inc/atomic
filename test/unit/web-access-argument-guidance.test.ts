import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ToolDefinition } from "@bastani/atomic";
import { test, vi } from "vitest";
import { createEventBus } from "../../packages/coding-agent/src/core/event-bus.js";
import { createLazyBuiltinFactory } from "../../packages/coding-agent/src/core/extensions/lazy-builtin.js";
import { webAccessLazyBuiltinSpec } from "../../packages/coding-agent/src/core/extensions/lazy-builtins/web-access.js";
import { loadExtensionFromFactory } from "../../packages/coding-agent/src/core/extensions/loader.js";
import { createExtensionRuntime } from "../../packages/coding-agent/src/core/extensions/loader-runtime.js";
import { initTheme, theme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";

interface RegisterModule {
	registerContentTools?(atomic: ExtensionAPI, deps: object): void;
	registerWebSearchTool?(atomic: ExtensionAPI, deps: object): void;
	default?(atomic: ExtensionAPI): void;
}

vi.mock("../../packages/web-access/extract.js", () => ({ fetchAllContent: vi.fn() }));
vi.mock("../../packages/web-access/code-search.js", () => ({ executeCodeSearch: vi.fn() }));

// Keep excluded legacy web-access sources out of the root typecheck, while testing the real modules.
const { registerContentTools } = await vi.importActual<RegisterModule>("../../packages/web-access/content-tools.js");
const { registerWebSearchTool } = await vi.importActual<RegisterModule>("../../packages/web-access/web-search-tool.js");
const { default: registerWebAccess } = await vi.importActual<RegisterModule>("../../packages/web-access/index.js");

function capture(register: (atomic: ExtensionAPI) => void): Map<string, ToolDefinition> {
	const tools = new Map<string, ToolDefinition>();
	const atomic: Pick<ExtensionAPI, "registerTool" | "on" | "registerShortcut" | "registerCommand" | "appendEntry"> = {
		registerTool: (tool) => {
			tools.set(tool.name, tool);
		},
		on: () => () => {},
		registerShortcut: () => {},
		registerCommand: () => {},
		appendEntry: async () => {},
	};
	register(atomic as ExtensionAPI);
	return tools;
}

async function lazyTools(): Promise<Map<string, ToolDefinition>> {
	const dir = mkdtempSync(join(tmpdir(), "atomic-web-access-guidance-"));
	try {
		const factory = createLazyBuiltinFactory(webAccessLazyBuiltinSpec, async () => () => {});
		const extension = await loadExtensionFromFactory(factory, dir, createEventBus(), createExtensionRuntime());
		return new Map([...extension.tools].map(([name, tool]) => [name, tool.definition]));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function description(tool: ToolDefinition | undefined, property: string): string {
	assert.ok(tool && "properties" in tool.parameters);
	const properties = tool.parameters.properties as Record<string, { description?: string }>;
	return properties[property]?.description ?? "";
}

test("every web_search and get_search_content copy gives the same selector guidance (#6971)", async () => {
	assert.ok(registerContentTools && registerWebSearchTool && registerWebAccess);
	const light = capture(registerWebAccess);
	const heavy = new Map([
		...capture((atomic) => registerContentTools(atomic, {})),
		...capture((atomic) => registerWebSearchTool(atomic, {})),
	]);
	const lazy = await lazyTools();

	for (const name of ["web_search", "get_search_content"]) {
		assert.deepEqual(light.get(name)?.parameters, heavy.get(name)?.parameters, `${name}: light vs heavy`);
		assert.deepEqual(lazy.get(name)?.parameters, heavy.get(name)?.parameters, `${name}: lazy vs heavy`);
	}
	const search = heavy.get("web_search");
	assert.match(description(search, "query"), /when queries has any query, query is ignored/);
	const get = heavy.get("get_search_content");
	for (const index of ["queryIndex", "urlIndex"]) assert.match(description(get, index), /0-based/);
	assert.match(description(get, "query"), /^For a web_search responseId/);
	assert.match(description(get, "url"), /^For a fetch_content responseId/);
});

test("web_search falls back to query when queries has no usable query (#6971)", async () => {
	const { resolveQueryList } = await vi.importActual<{
		resolveQueryList(input: { query?: unknown; queries?: unknown }): string[];
	}>("../../packages/web-access/web-search-config.js");
	assert.deepEqual(resolveQueryList({ query: "solo", queries: [] }), ["solo"]);
	assert.deepEqual(resolveQueryList({ query: "solo", queries: [" ", 3] }), ["solo"]);
	assert.deepEqual(resolveQueryList({ query: "solo", queries: [" first ", "second"] }), ["first", "second"]);
	assert.deepEqual(resolveQueryList({ queries: [] }), []);
});

test("every web_search copy shows the query it searches when queries has none (#6971)", async () => {
	assert.ok(registerWebSearchTool && registerWebAccess);
	initTheme("dark", false);
	const copies = [
		capture(registerWebAccess).get("web_search"),
		capture((atomic) => registerWebSearchTool(atomic, {})).get("web_search"),
		(await lazyTools()).get("web_search"),
	];
	const context = {} as Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
	for (const tool of copies) {
		assert.ok(tool?.renderCall);
		const { renderCall } = tool;
		const row = (args: Record<string, unknown>) =>
			stripVTControlCharacters(renderCall(args, theme, context).render(80).join("\n")).trimEnd();
		assert.equal(row({ query: "solo", queries: [] }), "WebSearch(solo)");
		assert.equal(row({ query: "solo", queries: ["a", " b "] }), "WebSearch(a · b)");
	}
});
