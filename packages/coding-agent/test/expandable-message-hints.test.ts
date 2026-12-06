import { getKeybindings, setKeybindings, type TUI, type TuiMouseEvent } from "@bastani/atomic-tui";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { createTodoToolDefinition } from "../src/core/tools/todos.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { BranchSummaryMessageComponent } from "../src/modes/interactive/components/branch-summary-message.ts";
import { CompactionBoundaryMessageComponent } from "../src/modes/interactive/components/compaction-boundary-message.ts";
import { SkillInvocationMessageComponent } from "../src/modes/interactive/components/skill-invocation-message.ts";
import { StartupChatContainer } from "../src/modes/interactive/interactive-startup-chat-container.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const previousKeybindings = getKeybindings();

function noExpandAffordance(text: string): void {
	expect(text).not.toMatch(/\(\s*(?:(?:Expand|Collapse|to expand)\s*)?\)/);
	expect(text).not.toMatch(/\b(?:Expand|Collapse|to expand)\b/);
}

function bashTui(): TUI {
	return {
		terminal: { columns: 120, rows: 40 },
		addInterval: () => ({ dispose: () => {} }),
		removeInterval: () => {},
		requestRender: () => {},
	} as unknown as TUI;
}

type CollapsibleSummary =
	| SkillInvocationMessageComponent
	| BranchSummaryMessageComponent
	| CompactionBoundaryMessageComponent;

/**
 * A click on `target` where the chat draws it, as the renderer delivers one: to the chat, then, once no second press
 * made it a double-click, its single-click action.
 */
function clickCollapsible(
	target: CollapsibleSummary,
	button: TuiMouseEvent["button"] = "left",
): ReturnType<StartupChatContainer["handleMouse"]> {
	const width = 120;
	const chat = new StartupChatContainer();
	chat.addChild(target);
	const lines = chat.render(width);
	const result = chat.handleMouse({
		type: "click",
		button,
		x: 1,
		y: 1,
		screenX: 1,
		screenY: 1,
		width,
		height: lines.length,
		shift: false,
		alt: false,
		ctrl: false,
		clickCount: 1,
	});
	result?.whenSingleClick?.();
	return result;
}

beforeAll(() => initTheme("dark"));

afterEach(() => {
	setKeybindings(previousKeybindings);
});

describe("unbound expandable message hints", () => {
	test("skill, branch, and compaction headers omit unavailable parentheticals", () => {
		setKeybindings(new KeybindingsManager({ "app.tools.expand": [] }));
		const skill = new SkillInvocationMessageComponent({
			name: "tmux",
			location: "/tmp/tmux/SKILL.md",
			content: "skill body",
		});
		const branch = new BranchSummaryMessageComponent({
			role: "branchSummary",
			summary: "branch body",
			fromId: "entry-1",
		});
		const compaction = new CompactionBoundaryMessageComponent({
			text: "compacted body",
			stats: {
				linesBefore: 10,
				linesDeleted: 5,
				linesKept: 5,
				rangeCount: 1,
				tokensBefore: 100,
				tokensAfter: 50,
				percentReduction: 50,
			},
			rung: "planned",
		});

		for (const target of [skill, branch, compaction]) noExpandAffordance(stripAnsi(target.render(120).join("\n")));
		skill.setExpanded(true);
		branch.setExpanded(true);
		compaction.setExpanded(true);
		expect(stripAnsi(skill.render(120).join("\n"))).toContain("skill body");
		expect(stripAnsi(branch.render(120).join("\n"))).toContain("branch body");
		expect(stripAnsi(compaction.render(120).join("\n"))).toContain("compacted body");
	});

	test("bash and todo collapsed output omit unavailable shortcut rows", () => {
		setKeybindings(new KeybindingsManager({ "app.tools.expand": [] }));
		const bash = new BashExecutionComponent("printf output", bashTui());
		bash.appendOutput(Array.from({ length: 25 }, (_, index) => `line ${index + 1}`).join("\n"));
		bash.setComplete(0, false);
		const collapsedBash = stripAnsi(bash.render(120).join("\n"));
		expect(collapsedBash).toContain("line 25");
		noExpandAffordance(collapsedBash);

		// The todo tool's block, as its shared tool-block renderer draws it in the transcript.
		const todo = createTodoToolDefinition(process.cwd()).renderResult!(
			{
				content: [{ type: "text", text: "todo" }],
				details: {
					action: "get",
					todo: {
						id: "abcdef12",
						title: "Investigate",
						tags: [],
						status: "open",
						created_at: "2026-07-17",
						body: "details",
					},
				},
			},
			{ expanded: false, isPartial: false },
			theme,
			{
				args: {},
				toolCallId: "call",
				invalidate: () => {},
				lastComponent: undefined,
				state: {},
				cwd: process.cwd(),
				executionStarted: true,
				argsComplete: true,
				isPartial: false,
				expanded: false,
				showImages: false,
				isError: false,
				durationMs: 1,
			} as never,
		);
		const collapsedTodo = stripAnsi(todo.render(120).join("\n"));
		expect(collapsedTodo).toContain("TODO-abcdef12");
		noExpandAffordance(collapsedTodo);
	});
});

describe("collapsible summary click toggles", () => {
	test("skill, branch, and compaction summaries expand and collapse on left click", () => {
		const skill = new SkillInvocationMessageComponent({
			name: "tmux",
			location: "/tmp/tmux/SKILL.md",
			content: "skill body",
		});
		const branch = new BranchSummaryMessageComponent({
			role: "branchSummary",
			summary: "branch body",
			fromId: "entry-1",
		});
		const compaction = new CompactionBoundaryMessageComponent({
			text: "compacted body",
			stats: {
				linesBefore: 10,
				linesDeleted: 5,
				linesKept: 5,
				rangeCount: 1,
				tokensBefore: 100,
				tokensAfter: 50,
				percentReduction: 50,
			},
			rung: "planned",
		});

		for (const { target, body } of [
			{ target: skill, body: "skill body" },
			{ target: branch, body: "branch body" },
			{ target: compaction, body: "compacted body" },
		]) {
			expect(stripAnsi(target.render(120).join("\n"))).not.toContain(body);
			expect(clickCollapsible(target, "right")).toBeUndefined();
			expect(stripAnsi(target.render(120).join("\n"))).not.toContain(body);
			expect(clickCollapsible(target)?.handled).toBe(true);
			expect(stripAnsi(target.render(120).join("\n"))).toContain(body);
			expect(clickCollapsible(target)?.handled).toBe(true);
			expect(stripAnsi(target.render(120).join("\n"))).not.toContain(body);
		}
	});
});
