import assert from "node:assert/strict";
import { test } from "vitest";
import { jsonObjectLines } from "../helpers/json-lines.js";

const STARTED = '{"type":"agent_start"}';
const ENDED_HEAD = '{"type":"tool_execution_end","isError":false,"result":{"content":[{"type":"text","text":"';

test("a JSON line a process is still writing is left for a later read", () => {
	const midWrite = `${STARTED}\n${ENDED_HEAD}partial`;
	assert.deepEqual(jsonObjectLines(midWrite), [{ type: "agent_start" }]);
});

test("the line counts once its newline arrives, and other output is skipped", () => {
	const written = `${STARTED}\nnot json\n${ENDED_HEAD}done"}]}}\r\n`;
	assert.deepEqual(jsonObjectLines(written), [
		{ type: "agent_start" },
		{ type: "tool_execution_end", isError: false, result: { content: [{ type: "text", text: "done" }] } },
	]);
});

test("output with no complete line has no JSON lines yet", () => {
	assert.deepEqual(jsonObjectLines(""), []);
	assert.deepEqual(jsonObjectLines(ENDED_HEAD), []);
});
