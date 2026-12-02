import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { withDebugLog } from "../../../test/helpers/debug-mode.js";
import {
	clearKeptOutputForTests,
	recentKeptOutputLines,
	rememberKeptOutput,
} from "../src/core/kept-terminal-output.js";
import { guardInteractiveTerminalOutput } from "../src/modes/interactive/interactive-terminal-output.js";

afterEach(() => clearKeptOutputForTests());

/** The origin and text of each remembered record, without its time. */
function remembered(): Array<[string, unknown]> {
	return recentKeptOutputLines().map((line) => {
		const match = /^\S+ (.+?) ("(?:[^"\\]|\\.)*")$/.exec(line);
		assert.ok(match, line);
		return [match[1]!, JSON.parse(match[2]!)];
	});
}

test("remembers the most recent 200 records of output kept off the screen, formatting each only when shown (#6977)", () => {
	let formatted = 0;
	for (let index = 0; index < 205; index++)
		rememberKeptOutput("terminal-output console", () => {
			formatted++;
			return `line ${index}\n`;
		});
	assert.equal(formatted, 0);
	const records = remembered();
	assert.equal(records.length, 200);
	assert.deepEqual(records[0], ["terminal-output console", "line 5\n"]);
	assert.deepEqual(records.at(-1), ["terminal-output console", "line 204\n"]);
	assert.equal(formatted, 200);
});

test("shows a remembered record cut to 2,000 characters and with credentials redacted (#6977)", () => {
	rememberKeptOutput("engine-stderr", () => `token sk-${"a".repeat(40)} and ${"x".repeat(3_000)}`);
	const [[origin, text]] = remembered() as [[string, string]];
	assert.equal(origin, "engine-stderr");
	assert.doesNotMatch(text, /sk-a{40}/);
	assert.equal(text.length, 2_001);
	assert.ok(text.endsWith("…"));
});

test("remembers what it keeps off the screen with debug mode off, and writes no debug log (#6977)", async () => {
	await withDebugLog("off", async (log) => {
		const stdoutTTY = process.stdout.isTTY;
		const originalLog = console.log;
		console.log = () => assert.fail("reached the terminal");
		process.stdout.isTTY = true;
		const remove = guardInteractiveTerminalOutput({ isRunning: true });
		try {
			console.log("kept", 1);
		} finally {
			remove();
			console.log = originalLog;
			process.stdout.isTTY = stdoutTTY;
		}
		assert.deepEqual(remembered(), [["terminal-output console", "kept 1\n"]]);
		assert.equal(await log.exists(), false);
	});
});
