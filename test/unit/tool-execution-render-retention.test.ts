import assert from "node:assert/strict";
import type { TUI } from "@bastani/atomic-tui";
import { Type } from "typebox";
import { test } from "vitest";
import { createToolHtmlRenderer } from "../../packages/coding-agent/src/core/export-html/tool-renderer.js";
import type { ToolDefinition, ToolRenderContext } from "../../packages/coding-agent/src/core/extensions/types.js";
import { ToolExecutionComponent } from "../../packages/coding-agent/src/modes/interactive/components/tool-execution.js";
import { initTheme, type Theme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import { collectGarbage, trackCollection } from "../helpers/collect-garbage.js";

/** Redraws of one tool row, as a subagent launch card gets one with every frame request while its children run. */
const REDRAWS = 200;
/** The row's current component, and one a collection may not have reached yet. */
const KEPT_COMPONENTS = 2;

test("a tool row redrawn many times keeps only its latest components, not every one it drew (#7111)", async () => {
	initTheme("dark");
	const drawn = trackCollection();
	let frame = 0;
	const definition: ToolDefinition = {
		name: "probe",
		label: "Probe",
		description: "A tool whose result card redraws",
		parameters: Type.Object({}),
		execute: async () => {
			throw new Error("Rendering must not execute the tool");
		},
		renderResult: (_result, _options, _theme, context) => {
			const label = `frame ${frame++}`;
			// Rows that read the row's state when drawn keep the render context, as the subagent launch card's do.
			const component = {
				render: () => [`${label} ${context.toolCallId}`],
				invalidate() {},
			};
			drawn.track(component);
			return component;
		},
	};
	const row = new ToolExecutionComponent(
		"probe",
		"call-7111",
		{},
		{},
		definition,
		{ requestRender() {} } as unknown as TUI,
		process.cwd(),
	);
	for (let redraw = 0; redraw < REDRAWS; redraw++) {
		row.updateResult({ content: [{ type: "text", text: `update ${redraw}` }], isError: false }, true);
		row.render(80);
	}
	assert.match(row.render(80).join("\n"), new RegExp(`frame ${frame - 1} call-7111`));
	await collectGarbage();
	const kept = drawn.uncollected().length;
	assert.ok(kept <= KEPT_COMPONENTS, `${kept} of ${drawn.created} result components drawn are still kept`);
});

test("a renderer that freezes its render context still draws, and its context forgets the previous component (#7111)", () => {
	initTheme("dark");
	const contexts: ToolRenderContext[] = [];
	let frame = 0;
	const definition: ToolDefinition = {
		name: "frozen",
		label: "Frozen",
		description: "A tool whose renderer freezes its context",
		parameters: Type.Object({}),
		execute: async () => {
			throw new Error("Rendering must not execute the tool");
		},
		renderResult: (_result, _options, _theme, context) => {
			Object.freeze(context);
			contexts.push(context);
			const label = `frozen ${frame++} ${context.lastComponent === undefined ? "fresh" : "reused"}`;
			return { render: () => [label], invalidate() {} };
		},
	};
	const row = new ToolExecutionComponent(
		"frozen",
		"call-frozen",
		{},
		{},
		definition,
		{ requestRender() {} } as unknown as TUI,
		process.cwd(),
	);
	row.updateResult({ content: [{ type: "text", text: "first" }], isError: false }, true);
	row.updateResult({ content: [{ type: "text", text: "second" }], isError: false }, true);
	assert.match(row.render(80).join("\n"), /frozen 1 reused/);
	assert.deepEqual(
		contexts.map((context) => context.lastComponent),
		[undefined, undefined],
	);
});

test("HTML export's render context forgets the previous component once the render call returns (#7111)", () => {
	const contexts: ToolRenderContext[] = [];
	const reused: boolean[] = [];
	const tool: ToolDefinition = {
		name: "exported",
		label: "Exported",
		description: "A tool rendered into HTML",
		parameters: Type.Object({}),
		execute: async () => {
			throw new Error("Rendering must not execute the tool");
		},
		renderResult: (_result, _options, _theme, context) => {
			contexts.push(context);
			reused.push(context.lastComponent !== undefined);
			return { render: () => [`exported ${context.toolCallId}`], invalidate() {} };
		},
	};
	const renderer = createToolHtmlRenderer({ getToolRenderers: () => tool, theme: {} as Theme, cwd: process.cwd() });
	assert.ok(
		renderer.renderResult("call-html", "exported", [], undefined, false)?.expanded?.includes("exported call-html"),
	);
	assert.deepEqual(reused, [false, true], "the expanded render still reuses the collapsed one during its call");
	assert.deepEqual(
		contexts.map((context) => context.lastComponent),
		[undefined, undefined],
	);
});

test("HTML export calls a tool's renderers on the tool, so a renderer can read the tool's own fields (#7111)", () => {
	const tool: ToolDefinition = {
		name: "labelled",
		label: "Labelled tool",
		description: "A tool whose renderers read its label",
		parameters: Type.Object({}),
		execute: async () => {
			throw new Error("Rendering must not execute the tool");
		},
		renderCall(this: ToolDefinition) {
			const label = this.label;
			return { render: () => [`call of ${label}`], invalidate() {} };
		},
		renderResult(this: ToolDefinition, _result, options) {
			const text = `${options.expanded ? "expanded" : "collapsed"} result of ${this.label}`;
			return { render: () => [text], invalidate() {} };
		},
	};
	const renderer = createToolHtmlRenderer({ getToolRenderers: () => tool, theme: {} as Theme, cwd: process.cwd() });
	assert.ok(renderer.renderCall("call-label", "labelled", {})?.includes("call of Labelled tool"));
	const result = renderer.renderResult("call-label", "labelled", [], undefined, false);
	assert.ok(result?.collapsed?.includes("collapsed result of Labelled tool"), JSON.stringify(result));
	assert.ok(result?.expanded?.includes("expanded result of Labelled tool"), JSON.stringify(result));
});

test("HTML export tells a renderer the state of the row it draws: a finished call, its collapsed and expanded result, and a failure", () => {
	type Seen = Pick<
		ToolRenderContext,
		"executionStarted" | "argsComplete" | "showImages" | "isPartial" | "expanded" | "isError"
	>;
	const seen: Array<{ hook: string; context: Seen; options?: { expanded: boolean; isPartial: boolean } }> = [];
	const record = (context: ToolRenderContext): Seen => ({
		executionStarted: context.executionStarted,
		argsComplete: context.argsComplete,
		showImages: context.showImages,
		isPartial: context.isPartial,
		expanded: context.expanded,
		isError: context.isError,
	});
	const tool: ToolDefinition = {
		name: "recorded",
		label: "Recorded",
		description: "A tool whose renderers record what they are told",
		parameters: Type.Object({}),
		execute: async () => {
			throw new Error("Rendering must not execute the tool");
		},
		renderCall: (_args, _theme, context) => {
			seen.push({ hook: "call", context: record(context) });
			return { render: () => ["call"], invalidate() {} };
		},
		renderResult: (_result, options, _theme, context) => {
			seen.push({ hook: "result", context: record(context), options: { ...options } });
			return { render: () => [options.expanded ? "expanded" : "collapsed"], invalidate() {} };
		},
	};
	const renderer = createToolHtmlRenderer({ getToolRenderers: () => tool, theme: {} as Theme, cwd: process.cwd() });
	renderer.renderCall("call-ok", "recorded", {});
	renderer.renderResult("call-ok", "recorded", [], undefined, false);
	renderer.renderResult("call-failed", "recorded", [], undefined, true);
	const drawn = { executionStarted: true, argsComplete: true, showImages: false };
	assert.deepEqual(seen, [
		{ hook: "call", context: { ...drawn, isPartial: true, expanded: false, isError: false } },
		{
			hook: "result",
			context: { ...drawn, isPartial: false, expanded: false, isError: false },
			options: { expanded: false, isPartial: false },
		},
		{
			hook: "result",
			context: { ...drawn, isPartial: false, expanded: true, isError: false },
			options: { expanded: true, isPartial: false },
		},
		{
			hook: "result",
			context: { ...drawn, isPartial: false, expanded: false, isError: true },
			options: { expanded: false, isPartial: false },
		},
		{
			hook: "result",
			context: { ...drawn, isPartial: false, expanded: true, isError: true },
			options: { expanded: true, isPartial: false },
		},
	]);
});

test("a renderer's invalidate redraws its row until the row is disposed", () => {
	initTheme("dark");
	let invalidate: (() => void) | undefined;
	let requested = 0;
	const tool: ToolDefinition = {
		name: "live",
		label: "Live",
		description: "A tool whose result asks for redraws",
		parameters: Type.Object({}),
		execute: async () => {
			throw new Error("Rendering must not execute the tool");
		},
		renderResult: (_result, _options, _theme, context) => {
			invalidate = context.invalidate;
			return { render: () => ["live"], invalidate() {} };
		},
	};
	const row = new ToolExecutionComponent(
		"live",
		"call-live",
		{},
		{},
		tool,
		{
			requestRender() {
				requested++;
			},
		} as unknown as TUI,
		process.cwd(),
	);
	row.updateResult({ content: [{ type: "text", text: "done" }], isError: false }, false);
	row.render(80);
	assert.ok(invalidate, "the renderer got its context");
	const before = requested;
	invalidate();
	assert.equal(requested, before + 1, "a live row redraws when its renderer asks");
	row.dispose();
	invalidate();
	assert.equal(requested, before + 1, "a disposed row ignores its renderer's requests");
});

test("a renderer's invalidate makes its row draw what the renderer draws now (#7111)", () => {
	initTheme("dark");
	let label = "first";
	let invalidate: (() => void) | undefined;
	const tool: ToolDefinition = {
		name: "relabel",
		label: "Relabel",
		description: "A tool whose result changes what it draws",
		parameters: Type.Object({}),
		execute: async () => {
			throw new Error("Rendering must not execute the tool");
		},
		renderResult: (_result, _options, _theme, context) => {
			invalidate = context.invalidate;
			// The component draws the label it was built with: only a new render call draws a new one.
			const drawn = `label ${label}`;
			return { render: () => [drawn], invalidate() {} };
		},
	};
	const row = new ToolExecutionComponent(
		"relabel",
		"call-relabel",
		{},
		{},
		tool,
		{ requestRender() {} } as unknown as TUI,
		process.cwd(),
	);
	row.updateResult({ content: [{ type: "text", text: "done" }], isError: false }, false);
	assert.match(row.render(80).join("\n"), /label first/);
	label = "second";
	assert.ok(invalidate, "the renderer got its context");
	invalidate();
	assert.match(row.render(80).join("\n"), /label second/);
});

test("a renderer's context says how long the row has run, and a row with no result yet is no error (#7111)", () => {
	initTheme("dark");
	const calls: ToolRenderContext[] = [];
	const results: ToolRenderContext[] = [];
	const tool: ToolDefinition = {
		name: "timed",
		label: "Timed",
		description: "A tool whose renderers read the row's timing",
		parameters: Type.Object({}),
		execute: async () => {
			throw new Error("Rendering must not execute the tool");
		},
		renderCall: (_args, _theme, context) => {
			calls.push(context);
			return { render: () => ["call"], invalidate() {} };
		},
		renderResult: (_result, _options, _theme, context) => {
			results.push(context);
			return { render: () => ["result"], invalidate() {} };
		},
	};
	const row = new ToolExecutionComponent(
		"timed",
		"call-timed",
		{},
		{},
		tool,
		{ requestRender() {} } as unknown as TUI,
		process.cwd(),
	);
	row.markExecutionStarted();
	row.render(80);
	const running = calls.at(-1);
	assert.ok(running, "the call renderer drew the running row");
	assert.equal(running.isError, false, "a row with no result yet is no error");
	assert.equal(typeof running.getElapsedMs?.(), "number", "a running row has run for some time");
	// A result that does not say how long it took: the row's own elapsed time stands in.
	row.updateResult({ content: [{ type: "text", text: "done" }], isError: false }, false);
	row.render(80);
	const finished = results.at(-1);
	assert.ok(finished, "the result renderer drew the finished row");
	assert.equal(typeof finished.durationMs, "number");
});

test("a call renderer's context forgets the previous component once the render call returns (#7111)", () => {
	initTheme("dark");
	const contexts: ToolRenderContext[] = [];
	const reused: boolean[] = [];
	const tool: ToolDefinition = {
		name: "recall",
		label: "Recall",
		description: "A tool whose call renderer keeps its context",
		parameters: Type.Object({}),
		execute: async () => {
			throw new Error("Rendering must not execute the tool");
		},
		renderCall: (_args, _theme, context) => {
			contexts.push(context);
			reused.push(context.lastComponent !== undefined);
			return { render: () => ["call"], invalidate() {} };
		},
	};
	const row = new ToolExecutionComponent(
		"recall",
		"call-recall",
		{},
		{},
		tool,
		{ requestRender() {} } as unknown as TUI,
		process.cwd(),
	);
	row.render(80);
	row.markExecutionStarted();
	row.render(80);
	assert.ok(contexts.length >= 2, "the call renderer drew twice");
	assert.equal(reused.at(-1), true, "the render call itself gets the previous component");
	assert.deepEqual(
		contexts.map((context) => context.lastComponent),
		contexts.map(() => undefined),
		"no context the renderer kept still holds a component once its call returned",
	);
});
