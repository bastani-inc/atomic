import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { beforeAll, test } from "vitest";
import type { ToolDefinition, ToolRenderContext } from "../src/core/extensions/types.js";
import { createToolDefinitionsFor } from "../src/core/tools/index.js";
import { keyHint, keyText } from "../src/modes/interactive/components/keybinding-hints.js";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.js";

// These cases moved here from tests of the per-tool renderers that withBuiltinToolBlockRenderers replaced, so they
// now check what a transcript shows: the shared tool-block renderers of each tool's own definition.

type Args = Record<string, unknown>;
type Result = { content: Array<{ type: "text"; text: string }>; details?: unknown; isError?: boolean };

beforeAll(() => initTheme("dark"));

const definitions = createToolDefinitionsFor("/work/project", undefined, false) as Record<string, ToolDefinition>;

function context(args: Args, expanded: boolean, isError: boolean): ToolRenderContext {
	return {
		args,
		toolCallId: "call",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: "/work/project",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded,
		showImages: false,
		isError,
		durationMs: 1,
		outputPad: 1,
		keyText,
		keyHint,
	} as unknown as ToolRenderContext;
}

function block(tool: string, args: Args, result?: Result, expanded = false): { call: string[]; result: string[] } {
	const definition = definitions[tool];
	assert.ok(definition?.renderCall && definition.renderResult, tool);
	const ctx = context(args, expanded, result?.isError === true);
	const plain = (lines: string[]) => lines.map((line) => stripVTControlCharacters(line).trimEnd());
	return {
		call: plain(definition.renderCall(args as never, theme, ctx).render(100)),
		result: result
			? plain(definition.renderResult(result as never, { expanded, isPartial: false }, theme, ctx).render(100))
			: [],
	};
}

const text = (value: string) => [{ type: "text" as const, text: value }];

test("edit shows its path, the legacy file_path, and nothing for a missing or malformed one", () => {
	assert.deepEqual(block("edit", { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }).call, ["Edit(a.ts)"]);
	assert.deepEqual(block("edit", { file_path: "legacy.ts", oldText: "a", newText: "b" }).call, ["Edit(legacy.ts)"]);
	assert.deepEqual(block("edit", {}).call, ["Edit()"]);
	assert.deepEqual(block("edit", { path: 5 }).call, ["Edit()"]);
});

test("edit shows a successful diff and an error's text", () => {
	const args = { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] };
	const diff = { content: text("Successfully replaced 1 block(s) in a.ts."), details: { diff: "- 1 a\n+ 1 b" } };
	assert.deepEqual(block("edit", args, diff).result, ["+1 −1", "-1  a", "+1  b"]);
	const failed = { content: text("Could not find the exact text in a.ts"), isError: true };
	assert.deepEqual(block("edit", args, failed).result, ["Could not find the exact text in a.ts"]);
});

test("write shows its path, a line count collapsed and numbered lines expanded, with tabs and carriage returns cleaned", () => {
	const done = { content: text("Successfully wrote to t.txt") };
	assert.deepEqual(block("write", { path: "t.txt", content: "a\tb\r\nc" }, done), {
		call: ["Write(t.txt)"],
		result: ["Wrote 2 lines"],
	});
	assert.deepEqual(block("write", { path: "t.txt", content: "a\tb\r\nc" }, done, true).result, ["1  a   b", "2  c"]);
	assert.deepEqual(block("write", {}).call, ["Write()"]);
	// Content that is not a string is never echoed back.
	assert.deepEqual(block("write", { path: "t.txt", content: 7 }, done, true).result, ["Wrote 0 lines"]);
	const failed = { content: text("EACCES: permission denied"), isError: true };
	assert.deepEqual(block("write", { path: "/root/x", content: "x" }, failed).result, ["EACCES: permission denied"]);
});

test("todo shows a todo assigned to an empty session ID as assigned to the current one", () => {
	const listed = {
		content: text(""),
		details: {
			action: "list",
			currentSessionId: "",
			todos: [
				{
					id: "abcdef12",
					title: "owned by empty ID",
					tags: [],
					status: "open",
					created_at: "x",
					assigned_to_session: "",
				},
			],
		},
	};
	assert.ok(
		block("todo", { action: "list" }, listed, true).result.includes(
			"  TODO-abcdef12  owned by empty ID (assigned: , current)",
		),
	);
});
