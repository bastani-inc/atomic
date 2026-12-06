import assert from "node:assert/strict";
import { validateToolArguments } from "@bastani/atomic-ai";
import { describe, test } from "vitest";
import type { ToolDefinition } from "../src/core/extensions/types.js";
import { createBashToolDefinition } from "../src/core/tools/bash.js";
import { HistoryTaskRegistry } from "../src/core/tools/history-tasks.js";
import { createPowerShellToolDefinition } from "../src/core/tools/powershell.js";
import { createReadToolDefinition } from "../src/core/tools/read.js";
import { createSearchToolDefinition } from "../src/core/tools/search.js";
import { prepareWaitAction, showsAsWait, type WaitActionSpec } from "../src/core/tools/wait-args.js";

type Args = Record<string, unknown>;

const cwd = process.cwd();
const search = createSearchToolDefinition(cwd);
const read = createReadToolDefinition(cwd);
const bash = createBashToolDefinition(cwd);
const powershell = createPowerShellToolDefinition(cwd);

function prepare(tool: ToolDefinition, args: Args): Args {
	assert.ok(tool.prepareArguments);
	return validateToolArguments(tool, {
		type: "toolCall",
		id: "call-intent",
		name: tool.name,
		arguments: tool.prepareArguments(structuredClone(args)) as Args,
	});
}

function rejection(tool: ToolDefinition, args: Args): string {
	try {
		prepare(tool, args);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	assert.fail(`${tool.name} accepted ${JSON.stringify(args)}`);
}

describe('a call with a stray action: "wait" and no task ID runs as the call it names (#7188)', () => {
	// The calls two GPT models sent when their backend required every field: an ordinary history search each time.
	const incidentCalls: Args[] = [
		{
			action: "wait",
			pattern: "keepContext",
			paths: "history://sessions/0f0e0d0c-0b0a-4908-8706-050403020100",
			i: false,
			gitignore: true,
			case: true,
			skip: null,
			wait: { kind: "foreground", budgetMs: 10000 },
			id: "",
			budgetMs: 10000,
		},
		{
			action: "wait",
			pattern: "keepContext",
			paths: "history://sessions/0f0e0d0c-0b0a-4905-8706-050403020100",
			i: false,
			gitignore: true,
			case: true,
			skip: null,
			wait: { kind: "foreground", budgetMs: 1000 },
			id: "",
			budgetMs: 1000,
		},
	];

	test("search runs the exact history searches that failed in a loop", () => {
		assert.deepEqual(prepare(search, incidentCalls[0]!), {
			pattern: "keepContext",
			paths: "history://sessions/0f0e0d0c-0b0a-4908-8706-050403020100",
			i: false,
			gitignore: true,
			wait: { kind: "foreground", budgetMs: 10000 },
		});
		assert.deepEqual(prepare(search, incidentCalls[1]!), {
			pattern: "keepContext",
			paths: "history://sessions/0f0e0d0c-0b0a-4905-8706-050403020100",
			i: false,
			gitignore: true,
			wait: { kind: "foreground", budgetMs: 1000 },
		});
	});

	test("search, read, bash and powershell ignore action, an absent, null, empty, blank or foreign id, and budgetMs", () => {
		const ids: ReadonlyArray<{ id?: unknown }> = [{}, { id: null }, { id: "" }, { id: "   " }];
		const cases: ReadonlyArray<readonly [ToolDefinition, Args, Args]> = [
			[search, { pattern: "TODO", paths: "src" }, { pattern: "TODO", paths: "src" }],
			[read, { path: "src/index.ts:1-5" }, { path: "src/index.ts:1-5" }],
			[bash, { command: "npm test", timeout: 60 }, { command: "npm test", timeout: 60 }],
			[powershell, { command: "Get-ChildItem" }, { command: "Get-ChildItem" }],
		];
		for (const [tool, call, expected] of cases) {
			for (const id of ids) {
				const args = { ...call, action: "wait", ...id, budgetMs: 10000 };
				assert.deepEqual(prepare(tool, args), expected, `${tool.name} ${JSON.stringify(args)}`);
			}
		}
		// read and search wait only for history tasks, so a shell task's ID can't turn their call into a wait.
		assert.deepEqual(prepare(search, { action: "wait", pattern: "TODO", id: "task-1" }), { pattern: "TODO" });
		assert.deepEqual(prepare(read, { action: "wait", path: "notes.txt", id: "task-1-0-2" }), { path: "notes.txt" });
	});

	test("a malformed stray action, id or budget refuses the call and shows the call to send", () => {
		assert.equal(
			rejection(bash, { action: "wait", id: 7, command: "echo fixture" }),
			'Invalid shell command: id must be a task ID string or left out. To run it, leave out action, id and budgetMs: bash({ command: "echo fixture" }).',
		);
		assert.equal(
			rejection(powershell, { action: "stop", command: "Get-ChildItem" }),
			'Invalid shell command: action must be "wait" or left out. To run it, leave out action, id and budgetMs: powershell({ command: "Get-ChildItem" }).',
		);
		assert.match(rejection(search, { pattern: "TODO", budgetMs: -1 }), /^Invalid search call: budgetMs must be /);
		assert.deepEqual(prepare(search, { action: "", pattern: "TODO" }), { pattern: "TODO" });
	});

	test("the call shows as the call, not as a wait, in the transcript", () => {
		for (const args of incidentCalls) assert.equal(showsAsWait(args, "pattern"), false);
		assert.equal(showsAsWait({ action: "wait", command: "npm test", id: "" }, "command"), false);
		assert.equal(showsAsWait({ action: "wait", id: "task-1-0-2" }, "command"), true);
		// A wait that carries a command it doesn't run shows as the wait it is.
		assert.equal(showsAsWait({ action: "wait", id: "task-1-0-2", command: "npm test" }, "command"), true);
		const isHistoryTask = (id: string) => /^history-\d+$/.test(id);
		assert.equal(showsAsWait({ action: "wait", id: "task-1", pattern: "TODO" }, "pattern", isHistoryTask), false);
		assert.equal(showsAsWait({ action: "wait" }, "path"), true);
		// Arguments that haven't parsed into an object yet, as while a call streams, show as the call.
		for (const args of [undefined, null, '{"comm', []]) assert.equal(showsAsWait(args, "command"), false);
	});
});

describe("a task ID with no call field is a wait, whatever else the call carries (#7188)", () => {
	test("the call's own fields are left out of the wait", () => {
		assert.deepEqual(prepare(bash, { action: "wait", id: "task-1-99-13", timeout: 120 }), {
			action: "wait",
			id: "task-1-99-13",
		});
		assert.deepEqual(
			prepare(bash, { action: "wait", id: "task-1-238-2", budgetMs: 1000, cwd: "/tmp", command: "" }),
			{ action: "wait", id: "task-1-238-2", budgetMs: 1000 },
		);
		assert.deepEqual(
			prepare(search, {
				action: "wait",
				id: "history-3",
				pattern: "",
				paths: "history://sessions",
				i: true,
				wait: { kind: "background" },
			}),
			{ action: "wait", id: "history-3" },
		);
		assert.deepEqual(prepare(read, { id: "history-3", budgetMs: "250" }), {
			action: "wait",
			id: "history-3",
			budgetMs: 250,
		});
	});

	test('action: "wait" with a task ID of the tool waits even when the call carries its own fields', () => {
		// A model whose backend requires every field sends a wait with the fields of the search it waits for.
		assert.deepEqual(
			prepare(search, {
				action: "wait",
				pattern: "zebra-quartz-42",
				paths: "history://sessions",
				i: false,
				gitignore: false,
				case: true,
				skip: null,
				wait: { kind: "background", budgetMs: 0 },
				id: "history-1",
				budgetMs: 0,
			}),
			{ action: "wait", id: "history-1", budgetMs: 0 },
		);
		assert.deepEqual(prepare(bash, { action: "wait", id: "task-1-0-2", command: "npm test", timeout: 60 }), {
			action: "wait",
			id: "task-1-0-2",
		});
	});

	test("a background wait with a zero budget is a background wait", () => {
		assert.deepEqual(prepare(search, { pattern: "TODO", wait: { kind: "background", budgetMs: 0 } }), {
			pattern: "TODO",
			wait: { kind: "background" },
		});
		assert.match(
			rejection(search, { pattern: "TODO", wait: { kind: "background", budgetMs: 100 } }),
			/^Invalid wait: /,
		);
	});

	test("a field the tool doesn't take is still refused by name", () => {
		assert.match(rejection(read, { action: "wait", id: "history-3", limit: 5 }), /limit: unknown field/);
	});

	test("a wait on read or search for a task that isn't a history task says where to wait for it", async () => {
		const registry = new HistoryTaskRegistry({ notify: () => {} });
		await assert.rejects(
			registry.wait("task-1-0-2", 0, undefined),
			(error: Error) =>
				error.message ===
				'"task-1-0-2" is not a history task: read and search wait only for history:// reads and searches, whose task IDs start with history-. Wait for a shell command with bash({ action: "wait", id: "task-1-0-2" }) and for a subagent with subagent({ action: "wait", id: "task-1-0-2" }).',
		);
	});
});

describe('a call that names both its work and a task to wait for, without action: "wait", shows both corrected calls (#7188)', () => {
	test("search", () => {
		const message = rejection(search, {
			pattern: "foo",
			paths: "src",
			id: "history-3",
			budgetMs: 5000,
		});
		assert.equal(
			message,
			'Invalid search call: it names both a new call (pattern) and a task to wait for (id "history-3"), so it is unclear which you mean. To run search, leave out action, id and budgetMs: search({ pattern: "foo", paths: "src" }). To wait for "history-3", send only: search({ action: "wait", id: "history-3", budgetMs: 5000 }).',
		);
		assert.deepEqual(prepare(search, { pattern: "foo", paths: "src" }), { pattern: "foo", paths: "src" });
		assert.deepEqual(prepare(search, { action: "wait", id: "history-3", budgetMs: 5000 }), {
			action: "wait",
			id: "history-3",
			budgetMs: 5000,
		});
	});

	test("bash shows a long command as <as before> instead of repeating it", () => {
		const message = rejection(bash, { command: `echo ${"x".repeat(100)}`, id: "task-1-0-2", timeout: 30 });
		assert.equal(
			message,
			'Invalid shell command: it names both a new call (command) and a task to wait for (id "task-1-0-2"), so it is unclear which you mean. To run bash, leave out action, id and budgetMs: bash({ command: <as before>, timeout: 30 }). To wait for "task-1-0-2", send only: bash({ action: "wait", id: "task-1-0-2" }).',
		);
	});
});

describe("a refused call's suggested call is accepted as sent, even with a malformed wait (#7188)", () => {
	test("the suggestion leaves out a malformed wait and the error names it", () => {
		assert.equal(
			rejection(bash, { command: "true", action: "start", wait: "x" }),
			'Invalid shell command: action must be "wait" or left out; wait must be { kind: "background" }, { kind: "foreground" }, or { budgetMs: 50 } or left out. To run it, leave out action, id and budgetMs: bash({ command: "true" }).',
		);
		assert.match(
			rejection(powershell, { command: "true", action: "call", wait: { budgetMs: -5 } }),
			/To run it, leave out action, id and budgetMs: powershell\(\{ command: "true" \}\)\.$/,
		);
		assert.match(
			rejection(bash, { command: "true", id: "task-1-0-2", wait: "x" }),
			/leave out action, id and budgetMs: bash\(\{ command: "true" \}\) \(its wait is left out: wait must be /,
		);
		assert.match(
			rejection(search, { pattern: "TODO", id: "history-3", wait: { kind: "bogus" } }),
			/leave out action, id and budgetMs: search\(\{ pattern: "TODO" \}\) \(its wait is left out/,
		);
		assert.deepEqual(prepare(bash, { command: "true" }), { command: "true" });
		assert.deepEqual(prepare(search, { pattern: "TODO" }), { pattern: "TODO" });
	});
});

describe("a call that names neither its work nor a task says what each needs (#7188)", () => {
	test("a wait without an id", () => {
		const message = rejection(search, { action: "wait", id: "", budgetMs: 1000 });
		assert.match(message, /^Invalid search wait: id is required\. /);
		assert.match(message, /\{ action: "wait", id: "TASK_ID" \}[^\n]*where TASK_ID is the task ID it returned/);
		assert.match(message, /To start a new call instead, leave out action, id and budgetMs and pass pattern\.$/);
	});

	test("a call without its required field", () => {
		assert.match(rejection(read, {}), /^Invalid read call: path is required\. /);
	});
});

describe("a refusal names each real problem once, joined in one sentence (#7188)", () => {
	const shellWaitUsage =
		'Use { action: "wait", id: "TASK_ID" } with an optional budgetMs in milliseconds to wait for a command that continued in the background, where TASK_ID is the task ID it returned. Wait for a subagent with subagent, and for a background history:// read or search with that tool.';

	test("a call with a valid wait and no command says only that the command is missing", () => {
		assert.equal(
			rejection(bash, { wait: { kind: "background" } }),
			`Invalid shell command: command is required. Pass command to start a new call. ${shellWaitUsage}`,
		);
	});

	test("a call with neither a command nor a valid wait names both problems", () => {
		assert.equal(
			rejection(bash, { wait: "soon" }),
			`Invalid shell command: command is required; wait must be { kind: "background" }, { kind: "foreground" }, or { budgetMs: 50 }. Pass command to start a new call. ${shellWaitUsage}`,
		);
	});

	test("a wait with neither an id nor a valid budget names both problems", () => {
		assert.equal(
			rejection(read, { action: "wait", budgetMs: -1 }),
			'Invalid read wait: id is required; budgetMs must be a finite non-negative number or a plain decimal string such as "50". Use { action: "wait", id: "TASK_ID" } with an optional budgetMs in milliseconds to wait for a history:// read or search that continued in the background, where TASK_ID is the task ID it returned. It waits for nothing else: wait for a shell command with bash or powershell, for a subagent with subagent, or end your turn and continue when a completion notice arrives. To start a new call instead, leave out action, id and budgetMs and pass path.',
		);
	});
});

describe("a wait-mode error says how to start new work only for a tool that has some (#7188)", () => {
	const spec: WaitActionSpec = {
		waitLabel: "job wait",
		exampleTaskId: "TASK_ID",
		waitTarget: "a job you started",
		otherWaits: "Wait for anything else with its own tool.",
	};
	const usage =
		'Use { action: "wait", id: "TASK_ID" } with an optional budgetMs in milliseconds to wait for a job you started, where TASK_ID is the task ID it returned. Wait for anything else with its own tool.';
	function message(args: Args, waitSpec: WaitActionSpec): string {
		try {
			prepareWaitAction(args, waitSpec);
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
		assert.fail(`prepareWaitAction accepted ${JSON.stringify(args)}`);
	}

	test("a tool without call fields ends the error with how to wait", () => {
		assert.equal(message({ action: "wait" }, spec), `Invalid job wait: id is required. ${usage}`);
		assert.equal(
			message({ action: "wait" }, { ...spec, toolName: "job" }),
			`Invalid job wait: id is required. ${usage}`,
		);
	});

	test("a tool with nothing else to wait with ends the error where the wait usage ends", () => {
		const withoutOtherWaits =
			'Invalid job wait: id is required. Use { action: "wait", id: "TASK_ID" } with an optional budgetMs in milliseconds to wait for a job you started, where TASK_ID is the task ID it returned.';
		for (const otherWaits of ["", "  "]) {
			assert.equal(message({ action: "wait" }, { ...spec, otherWaits }), withoutOtherWaits);
		}
		assert.equal(
			message({ action: "wait" }, { ...spec, otherWaits: "", callKeys: ["task"] }),
			`${withoutOtherWaits} To start new work instead, leave out action, id and budgetMs and pass task.`,
		);
	});

	test("a tool with call fields names them, whether or not it has a name", () => {
		const start = "To start new work instead, leave out action, id and budgetMs and pass task or tasks.";
		for (const waitSpec of [
			{ ...spec, callKeys: ["task", "tasks"] },
			{ ...spec, callKeys: ["task", "tasks"], toolName: "job" },
		]) {
			assert.equal(message({ action: "wait" }, waitSpec), `Invalid job wait: id is required. ${usage} ${start}`);
		}
	});
});

describe("the schema a model reads says which fields a call needs and which only a wait takes (#7188)", () => {
	type Property = { description?: string; type?: string; properties?: Record<string, Property> };
	const properties = (tool: ToolDefinition) =>
		(tool.parameters as { properties: Record<string, Property> }).properties;

	test("each tool's main field is required to run it, and left out only to wait", () => {
		for (const [tool, key] of [
			[bash, "command"],
			[powershell, "command"],
			[read, "path"],
			[search, "pattern"],
		] as const) {
			const field = properties(tool)[key];
			assert.equal(field?.type, "string", `${tool.name}.${key}`);
			assert.match(
				field?.description ?? "",
				/required (?:to run one|for every (?:read|search))/i,
				`${tool.name}.${key}`,
			);
			assert.match(
				field?.description ?? "",
				/leave it out only to wait for a .* \(action "wait"\)\.$/i,
				`${tool.name}.${key}`,
			);
		}
	});

	test("action, id and budgetMs are for waits only, and a strict provider may send them as null", () => {
		for (const tool of [bash, powershell, read, search]) {
			const fields = properties(tool);
			assert.match(fields.action?.description ?? "", /^Leave out \(or null\) /, `${tool.name}.action`);
			assert.match(
				fields.id?.description ?? "",
				/^Only with action "wait": .* Leave out \(or null\) otherwise\.$/,
				`${tool.name}.id`,
			);
			assert.match(
				fields.budgetMs?.description ?? "",
				/^Only with action "wait"[,;] .*leave out \(or null\) otherwise\. /,
				`${tool.name}.budgetMs`,
			);
			assert.match(
				fields.wait?.properties?.budgetMs?.description ?? "",
				/Only for foreground; with background, leave it out or use 0\.$/,
				`${tool.name}.wait.budgetMs`,
			);
		}
	});
});
