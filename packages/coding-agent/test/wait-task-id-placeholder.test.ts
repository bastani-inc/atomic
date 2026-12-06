import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { validateToolArguments } from "@bastani/atomic-ai";
import { beforeAll, describe, test } from "vitest";
import subagentEagerFactory from "../../../packages/subagents/src/extension/index.js";
import { createEventBus } from "../src/core/event-bus.js";
import { loadExtensionFromFactory } from "../src/core/extensions/loader.js";
import { createExtensionRuntime } from "../src/core/extensions/loader-runtime.js";
import type { ToolDefinition, ToolRenderContext } from "../src/core/extensions/types.js";
import { createBashToolDefinition } from "../src/core/tools/bash.js";
import { HistoryTaskRegistry } from "../src/core/tools/history-tasks.js";
import { createReadToolDefinition } from "../src/core/tools/read.js";
import { createSearchToolDefinition } from "../src/core/tools/search.js";
import { normalizeWaitActionBudget, prepareWaitAction, showsAsWait } from "../src/core/tools/wait-args.js";
import { keyHint, keyText } from "../src/modes/interactive/components/keybinding-hints.js";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.js";

type Args = Record<string, unknown>;

beforeAll(() => initTheme("dark"));

const cwd = process.cwd();
const search = createSearchToolDefinition(cwd);
const read = createReadToolDefinition(cwd);
const bash = createBashToolDefinition(cwd);

/** A task ID a model could copy from tool text as if it were real, such as `history-3` or `task-1-0-2`. */
const REAL_LOOKING_TASK_ID = /\bhistory-\d|\btask-\d+-\d+-\d/;

async function subagentTool(): Promise<ToolDefinition> {
	const extension = await loadExtensionFromFactory(
		subagentEagerFactory,
		cwd,
		createEventBus(),
		createExtensionRuntime(),
	);
	const tool = extension.tools.get("subagent")?.definition;
	assert.ok(tool);
	return tool;
}

function outcome(tool: ToolDefinition, args: Args): { ok: true; value: Args } | { ok: false; message: string } {
	try {
		assert.ok(tool.prepareArguments);
		const prepared = tool.prepareArguments(structuredClone(args)) as Args;
		return {
			ok: true,
			value: validateToolArguments(tool, { type: "toolCall", id: "t", name: tool.name, arguments: prepared }),
		};
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

function rejection(tool: ToolDefinition, args: Args): string {
	const result = outcome(tool, args);
	assert.ok(!result.ok, JSON.stringify(args));
	return result.message;
}

/** The calls an error suggests, written as `tool({ key: value, ... })`, read back as arguments. */
function suggestedCalls(message: string, toolName: string): Args[] {
	return [...message.matchAll(new RegExp(`\\b${toolName}\\((\\{.*?\\})\\)`, "g"))].map(
		(match) => JSON.parse(match[1]!.replace(/([{,]\s*)([A-Za-z_$][\w$]*):/g, '$1"$2":')) as Args,
	);
}

function renderedCall(tool: ToolDefinition, args: Args): string {
	const context = {
		args,
		toolCallId: "call",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd,
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: true,
		showImages: false,
		isError: false,
		durationMs: undefined,
		outputPad: 1,
		keyText,
		keyHint,
	} as unknown as ToolRenderContext;
	const component = tool.renderCall?.(args as never, theme, context);
	assert.ok(component);
	return stripVTControlCharacters(component.render(200).join("\n")).trim();
}

describe("tool text and errors show TASK_ID, never a task ID a model could copy (#7188)", () => {
	test("the tool descriptions and parameter text name no real-looking task ID", async () => {
		for (const tool of [search, read, bash, await subagentTool()]) {
			const text = JSON.stringify({ description: tool.description, parameters: tool.parameters });
			assert.doesNotMatch(text, REAL_LOOKING_TASK_ID, tool.name);
		}
	});

	test("an error's example wait uses TASK_ID and says what it stands for, or the call's own task ID", () => {
		for (const [tool, args] of [
			[search, { action: "wait" }],
			[read, { action: "wait", id: "" }],
			[bash, { action: "wait", id: null }],
		] as const) {
			const message = rejection(tool, args);
			assert.match(message, /\{ action: "wait", id: "TASK_ID" \}[^\n]*where TASK_ID is the task ID it returned/);
			assert.doesNotMatch(message, REAL_LOOKING_TASK_ID);
		}
		// A wait whose only problem is its budget is shown with its own task ID.
		assert.match(
			rejection(search, { action: "wait", id: "history-7", budgetMs: -1 }),
			/use \{ action: "wait", id: "history-7", budgetMs: 50 \}/,
		);
	});

	test("an error echoes a task ID with a quote or a line break as a quoted string, on one line", () => {
		const id = 'job"1\nend';
		for (const [tool, args] of [
			[search, { action: "wait", id, budgetMs: -1 }],
			[bash, { action: "wait", id, budgetMs: -1 }],
			[bash, { command: "true", id }],
		] as const) {
			const message = rejection(tool, args);
			assert.doesNotMatch(message, /\n/);
			assert.ok(message.includes(JSON.stringify(id)), message);
		}
		assert.throws(
			() => normalizeWaitActionBudget(-1, "job wait"),
			(error: Error) =>
				error.message.startsWith(
					'Invalid job wait: use { action: "wait", id: "TASK_ID", budgetMs: 50 }, where TASK_ID is the task ID it returned, and pass ',
				),
		);
		const budget = rejection(bash, { action: "wait", id, budgetMs: -1 });
		assert.ok(budget.includes(`use { action: "wait", id: ${JSON.stringify(id)}, budgetMs: 50 }`), budget);
	});

	test("a wait without an id on a call that otherwise waits says how to start a new call instead", () => {
		assert.match(
			rejection(search, { action: "other", id: "history-7" }),
			/^Invalid search wait: action must be "wait"\. [^\n]*To start a new call instead, leave out action, id and budgetMs and pass pattern\.$/,
		);
	});
});

describe("a wait for a history task this session doesn't have lists the session's task IDs (#7188)", () => {
	test("running ones first, then finished ones, and the exact call for the newest", async () => {
		const registry = new HistoryTaskRegistry({ notify: () => {} });
		const finished = await registry.run({
			kind: "search",
			subject: "/a/ in history://sessions",
			wait: { kind: "background" },
			signal: undefined,
			run: async () => ({ content: [{ type: "text", text: "done" }], details: undefined }),
		});
		const finishedId = (finished.details as { historyTask: { taskId: string } }).historyTask.taskId;
		await registry.wait(finishedId, undefined, undefined);
		const running = await registry.run({
			kind: "read",
			subject: "history://sessions",
			wait: { kind: "background" },
			signal: undefined,
			run: (signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))),
		});
		const runningId = (running.details as { historyTask: { taskId: string } }).historyTask.taskId;
		try {
			await assert.rejects(
				registry.wait("history-999999", 0, undefined, "read"),
				(error: Error) =>
					error.message ===
					`Unknown history task "history-999999": it was never started here, or it ended long ago. This session's history tasks: ${runningId} (running), ${finishedId} (finished). For the newest, call read({ action: "wait", id: "${runningId}" }).`,
			);
			await assert.rejects(registry.cancel("history-999999"), (error: Error) =>
				error.message.endsWith(`For the newest, call kill({ id: "${runningId}" }).`),
			);
		} finally {
			await registry.close();
		}
	});

	test("a session with none says how one starts", async () => {
		const registry = new HistoryTaskRegistry({ notify: () => {} });
		await assert.rejects(
			registry.wait("history-999999", 0, undefined),
			(error: Error) =>
				error.message ===
				'Unknown history task "history-999999": it was never started here, or it ended long ago. This session has no history tasks; a history:// read or search that goes on in the background starts one.',
		);
	});
});

describe("the transcript shows each call as what it does (#7188)", () => {
	test("a search, read or command with stray wait fields shows as itself; a wait shows as a wait", () => {
		const strayWait = { action: "wait", id: "", budgetMs: 10000 };
		assert.equal(
			renderedCall(search, { pattern: "keepContext", paths: "src", ...strayWait }),
			"Search(/keepContext/ in src)",
		);
		assert.equal(renderedCall(read, { path: "notes.txt", ...strayWait }), "Read(notes.txt)");
		assert.equal(renderedCall(bash, { command: "npm test", ...strayWait }), "Bash(npm test)");
		assert.equal(renderedCall(search, { action: "wait", id: "history-4", pattern: "x" }), "Wait(history-4)");
		assert.equal(renderedCall(read, { action: "wait", id: "history-4" }), "Wait(history-4)");
		assert.equal(renderedCall(bash, { action: "wait", id: "task-1-0-2", command: "npm test" }), "Wait(task-1-0-2)");
	});
});

describe("intent edge cases: nulls, empty task lists, padded IDs and long values (#7188)", () => {
	test("a streamed call with a null main field and action wait shows as a wait; an empty object or a non-object doesn't", () => {
		assert.equal(showsAsWait({ command: null, action: "wait", id: "" }, "command"), true);
		assert.equal(showsAsWait({}, "command"), false);
		assert.equal(showsAsWait("bash", "command"), false);
	});

	test("an ID padded with spaces still names a history task, so a search with it is unclear", () => {
		assert.match(rejection(search, { pattern: "x", id: " history-3 " }), /it names both a new call \(pattern\)/);
	});

	test("a call value up to 80 characters of JSON is repeated in a suggestion; a longer one is <as before>", () => {
		const fits = "x".repeat(78);
		const tooLong = "x".repeat(79);
		assert.ok(
			rejection(bash, { command: fits, id: "task-1-0-2" }).includes(`bash({ command: ${JSON.stringify(fits)} })`),
		);
		assert.ok(rejection(bash, { command: tooLong, id: "task-1-0-2" }).includes("bash({ command: <as before> })"));
	});
});

describe("subagent's refusals suggest calls it accepts (#7188)", () => {
	test("a malformed stray field names it and suggests the launch with its own fields", async () => {
		const subagent = await subagentTool();
		assert.equal(
			rejection(subagent, { action: "wait", id: 7, agent: "worker", task: "Review the diff" }),
			'Invalid subagent wait: id must be a task ID string or left out. To run it, leave out action, id and budgetMs: subagent({ agent: "worker", task: "Review the diff" }).',
		);
		// An empty task list names no work, so a task ID beside it is a wait.
		assert.deepEqual(outcome(subagent, { id: "task-1-0-2", tasks: [] }), {
			ok: true,
			value: { action: "wait", id: "task-1-0-2" },
		});
		assert.match(
			rejection(subagent, { action: "wait", agent: "worker" }),
			/ To start new work instead, leave out action, id and budgetMs and pass task or tasks\.$/,
		);
	});

	test("each suggested launch or wait is accepted as sent", async () => {
		const subagent = await subagentTool();
		for (const args of [
			{ id: "task-1-0-2", agent: "worker", task: "Review the diff" },
			{ action: "wait", id: 7, agent: "worker", task: "Review the diff" },
			{ action: "wait", agent: "worker", task: "Review the diff", budgetMs: -1 },
		]) {
			const message = rejection(subagent, args);
			const suggestions = suggestedCalls(message, "subagent");
			assert.ok(suggestions.length > 0, message);
			for (const suggestion of suggestions)
				assert.ok(outcome(subagent, suggestion).ok, `${message} -> ${JSON.stringify(suggestion)}`);
		}
	});

	test("prepareWaitAction keeps working for a spec without callKeys or knownKeys, as older callers pass", () => {
		const spec = { waitLabel: "job wait", exampleTaskId: "TASK_ID", waitTarget: "a job", otherWaits: "" };
		assert.deepEqual(prepareWaitAction({ action: "wait", id: "job-1", budgetMs: "5" }, spec), {
			action: "wait",
			id: "job-1",
			budgetMs: 5,
		});
		assert.throws(
			() => prepareWaitAction({ action: "wait", task: "x" }, spec),
			(error: Error) =>
				error.message.startsWith("Invalid job wait: id is required. ") && !error.message.includes("To start"),
		);
	});
});
