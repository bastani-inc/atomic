import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { getKeybindings, setKeybindings } from "@bastani/atomic-tui";
import { afterEach, beforeEach, test, vi } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.js";
import type {
	ModelParallelResponse,
	TaskId,
	TaskRecord,
	WaitId,
} from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { ToolBlock } from "../../packages/coding-agent/src/modes/interactive/components/tool-block.js";
import { initTheme, setTheme, theme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import { renderSubagentToolResult } from "../../packages/subagents/src/extension/tool-rendering.js";
import { taskRecord } from "../helpers/task-record.js";

// A launch card keeps the rows each background child last drew while the child's row shows the same values (#7120).
// What draws the row again: an invalidation, and anything the row looks different under that its values do not name.

const savedKeys = getKeybindings();
const savedNoColor = process.env.NO_COLOR;
let draws: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	// Colour on, whatever the run was started with: the NO_COLOR case turns it off itself.
	delete process.env.NO_COLOR;
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
	vi.useFakeTimers({ toFake: ["Date"] });
	draws = vi.spyOn(ToolBlock.prototype, "render");
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	setKeybindings(savedKeys);
	setTheme("dark", false);
	if (savedNoColor === undefined) delete process.env.NO_COLOR;
	else process.env.NO_COLOR = savedNoColor;
});

/** A collapsed launch card of one background child, built as the engine builds it for each frame. */
function launchCard() {
	const record = { ...taskRecord("child-1"), title: "Read the module", metrics: { tokenCount: 123 } };
	const response: ModelParallelResponse = {
		kind: "parallel",
		slots: [
			{
				ordinal: 0,
				outcome: {
					kind: "admitted",
					observation: {
						kind: "yielded",
						taskId: record.ref.taskId,
						waitId: "wait-0" as WaitId,
						reason: "explicit",
					},
				},
			},
		],
	};
	const card = renderSubagentToolResult(
		{ content: [], details: { mode: "parallel", results: [], taskResponse: response } },
		{ expanded: false, isPartial: false },
		theme,
		{ state: {}, toolCallId: "parallel-1", invalidate() {}, getTaskRecord: () => record },
	);
	const text = () => stripVTControlCharacters(card.render(120).join("\n"));
	text();
	draws.mockClear();
	return { card, text };
}

test("the row keeps what it drew while nothing changed, and draws again once the card is invalidated", () => {
	const { card, text } = launchCard();
	const shown = text();
	assert.equal(draws.mock.calls.length, 0, "unchanged values draw nothing");
	card.invalidate();
	assert.equal(text(), shown);
	assert.ok(draws.mock.calls.length > 0, "an invalidated card draws its rows again");
});

test("a new theme or NO_COLOR draws the row again", () => {
	const { text } = launchCard();
	setTheme("light", false);
	text();
	assert.ok(draws.mock.calls.length > 0, "a new theme draws the row");
	draws.mockClear();
	process.env.NO_COLOR = "1";
	text();
	assert.ok(draws.mock.calls.length > 0, "NO_COLOR draws the row");
});

test("a new key for expanding tools shows in the row at once", () => {
	setKeybindings(new KeybindingsManager({ "app.tools.expand": "ctrl+o" }));
	const { text } = launchCard();
	assert.match(text(), /ctrl\+o to expand/);
	setKeybindings(new KeybindingsManager({ "app.tools.expand": "ctrl+x" }));
	assert.match(text(), /ctrl\+x to expand/);
});

/** A collapsed launch card of `count` background children read from the result's saved records, as a restored chat has them. */
function savedLaunchCard(
	count: number,
	options: { readonly records?: readonly TaskRecord[]; readonly outputPad?: number; readonly state?: object } = {},
) {
	const ids = Array.from({ length: count }, (_, index) => `saved-${index}` as TaskId);
	const response: ModelParallelResponse = {
		kind: "parallel",
		slots: ids.map((taskId, ordinal) => ({
			ordinal,
			outcome: {
				kind: "admitted",
				observation: { kind: "yielded", taskId, waitId: `wait-${ordinal}` as WaitId, reason: "explicit" },
			},
		})),
	};
	const card = renderSubagentToolResult(
		{
			content: [],
			details: {
				mode: "parallel",
				results: [],
				taskResponse: response,
				...(options.records === undefined ? {} : { taskRecords: options.records as TaskRecord[] }),
			},
		},
		{ expanded: false, isPartial: false },
		theme,
		{
			state: options.state ?? {},
			toolCallId: `saved-${count}`,
			invalidate() {},
			...(options.outputPad === undefined ? {} : { outputPad: options.outputPad }),
		},
	);
	return { card, text: () => stripVTControlCharacters(card.render(120).join("\n")) };
}

test("a launched child with nothing more to show offers no key to expand it; one with its task does", () => {
	assert.doesNotMatch(savedLaunchCard(1).text(), /to expand/);
	const record = { ...taskRecord("saved-0"), title: "Read the module" };
	assert.match(savedLaunchCard(1, { records: [record] }).text(), /to expand/);
});

test("a row drawn with another padding is drawn again, not taken from the rows kept for the card", () => {
	const state = {};
	const narrow = savedLaunchCard(1, { state, outputPad: 1 }).text();
	const wide = savedLaunchCard(1, { state, outputPad: 3 }).text();
	assert.notEqual(wide, narrow);
	assert.equal(wide, savedLaunchCard(1, { outputPad: 3 }).text(), "as a card of its own draws it");
});

test("a child's saved record is the first the result keeps for its task", () => {
	const first = { ...taskRecord("saved-0"), title: "First record", metrics: { tokenCount: 111 } };
	const later = { ...taskRecord("saved-0"), title: "Later record", metrics: { tokenCount: 222 } };
	const shown = savedLaunchCard(1, { records: [first, later] }).text();
	assert.match(shown, /First record/);
	assert.doesNotMatch(shown, /Later record/);
});

test("a card of many children walks the result's saved records once, not once per child", () => {
	const records = Array.from({ length: 20 }, (_, index) => ({
		...taskRecord(`saved-${index}`),
		title: `Child ${index}`,
	}));
	let walks = 0;
	const counted = new Proxy(records, {
		get(target, key, receiver) {
			if (key === Symbol.iterator) walks++;
			return Reflect.get(target, key, receiver);
		},
	});
	const shown = savedLaunchCard(20, { records: counted }).text();
	assert.match(shown, /Child 19/);
	assert.equal(walks, 1);
});
