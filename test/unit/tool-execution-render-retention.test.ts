import assert from "node:assert/strict";
import type { TUI } from "@bastani/atomic-tui";
import { Type } from "typebox";
import { test } from "vitest";
import type { ToolDefinition } from "../../packages/coding-agent/src/core/extensions/types.js";
import { ToolExecutionComponent } from "../../packages/coding-agent/src/modes/interactive/components/tool-execution.js";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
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
