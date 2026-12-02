import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, test } from "vitest";
import { withDebugLog } from "../../../test/helpers/debug-mode.js";
import { bunExecutable, moduleDir, spawnSyncCollect } from "../../../test/helpers/runtime.js";
import {
	clearKeptOutputForTests,
	recentKeptOutputLines,
	rememberKeptOutput,
} from "../src/core/kept-terminal-output.js";
import { guardInteractiveTerminalOutput } from "../src/modes/interactive/interactive-terminal-output.js";
import { createChildProcessEnvironment } from "../src/utils/child-process.js";

afterEach(() => clearKeptOutputForTests());

/** The origin and text of each remembered record, without its time. */
function remembered(): Array<[string, unknown]> {
	return recentKeptOutputLines().map((line) => {
		const match = /^\S+ (.+?) ("(?:[^"\\]|\\.)*")$/.exec(line);
		assert.ok(match, line);
		return [match[1]!, JSON.parse(match[2]!)];
	});
}

test("remembers the most recent 200 records of output kept off the screen (#6977)", () => {
	for (let index = 0; index < 205; index++) rememberKeptOutput("terminal-output console", `line ${index}\n`);
	const records = remembered();
	assert.equal(records.length, 200);
	assert.deepEqual(records[0], ["terminal-output console", "line 5\n"]);
	assert.deepEqual(records.at(-1), ["terminal-output console", "line 204\n"]);
});

test("shows a remembered record cut to 2,000 characters and with credentials redacted (#6977)", () => {
	rememberKeptOutput("engine-stderr", `token sk-${"a".repeat(40)} and ${"x".repeat(3_000)}`);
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

test("keeps at most 2,000 characters of each record, however much was written (#6977)", () => {
	const isTTY = { stdout: process.stdout.isTTY, stderr: process.stderr.isTTY };
	const originalLog = console.log;
	const originalStderrWrite = process.stderr.write;
	console.log = () => assert.fail("reached the terminal");
	process.stderr.write = () => assert.fail("reached the terminal");
	process.stdout.isTTY = true;
	process.stderr.isTTY = true;
	const remove = guardInteractiveTerminalOutput({ isRunning: true });
	try {
		console.log("x".repeat(1_000_000));
		console.log({ text: "y".repeat(1_000_000) });
		process.stderr.write("z".repeat(1_000_000));
	} finally {
		remove();
		console.log = originalLog;
		process.stderr.write = originalStderrWrite;
		process.stdout.isTTY = isTTY.stdout;
		process.stderr.isTTY = isTTY.stderr;
	}
	const records = remembered() as Array<[string, string]>;
	assert.deepEqual(
		records.map(([origin]) => origin),
		["terminal-output console", "terminal-output console", "terminal-output stderr"],
	);
	for (const [, text] of records) assert.ok(text.length <= 2_001, `${text.length} characters`);
	assert.ok(records[1]![1].startsWith("{ text: 'yyy"), records[1]![1].slice(0, 40));
});

/** A Bun child that loads the interactive output guard, writes 200 MB through it, and measures what stays. */
const MEMORY_CHILD_TIMEOUT_MS = 60_000;
/** What the records may hold after 200 writes of 1 MB: 200 records of at most 2,000 characters, with room for noise. */
const RETAINED_BYTES_LIMIT = 20_000_000;

test(
	"holds on to little of the output it keeps off the screen, however much was written (#6977)",
	() => {
		const guard = pathToFileURL(
			join(moduleDir(import.meta.url), "../src/modes/interactive/interactive-terminal-output.ts"),
		).href;
		const script = `
			import { guardInteractiveTerminalOutput } from ${JSON.stringify(guard)};
			const heapUsed = () => {
				Bun.gc(true);
				return process.memoryUsage().heapUsed;
			};
			process.stdout.isTTY = true;
			process.stderr.isTTY = true;
			const remove = guardInteractiveTerminalOutput({ isRunning: true });
			const before = heapUsed();
			for (let index = 0; index < 100; index++) {
				console.log({ text: String(index).padEnd(1_000_000, "x") });
				process.stderr.write(String(index).padEnd(1_000_000, "y"));
			}
			const retained = heapUsed() - before;
			remove();
			console.log(JSON.stringify({ retained }));
		`;
		const result = spawnSyncCollect([bunExecutable(), "--eval", script], {
			env: createChildProcessEnvironment(undefined, { ...process.env, ATOMIC_DEBUG: undefined }),
			timeout: MEMORY_CHILD_TIMEOUT_MS,
		});
		assert.equal(result.exitCode, 0, result.stderr.toString());
		const { retained } = JSON.parse(result.stdout.toString()) as { retained: number };
		assert.ok(retained < RETAINED_BYTES_LIMIT, `${retained} bytes retained`);
	},
	MEMORY_CHILD_TIMEOUT_MS,
);
