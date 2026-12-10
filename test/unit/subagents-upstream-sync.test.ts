import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@bastani/atomic-agent-core";
import { Value } from "typebox/value";
import { describe, test } from "vitest";
import { convertToLlm } from "../../packages/coding-agent/src/core/messages.js";
import type { ExtensionContext } from "../../packages/coding-agent/src/index.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.js";
import { SubagentParams } from "../../packages/subagents/src/extension/schemas.js";
import { createSubagentExecutor } from "../../packages/subagents/src/runs/foreground/subagent-executor.js";
import type {
	ExecutorDeps,
	SubagentExecutorRuntimeDeps,
} from "../../packages/subagents/src/runs/foreground/subagent-executor-types.js";
import { stripParentOnlySubagentMessages } from "../../packages/subagents/src/runs/inprocess/prompt-behavior.js";
import type { SingleResult, SubagentAttemptStatus, Usage } from "../../packages/subagents/src/shared/types.js";
import { resolveTopLevelParallelMaxTasks } from "../../packages/subagents/src/shared/types.js";
import {
	PROMPT_TEMPLATE_SUBAGENT_REQUEST_EVENT,
	PROMPT_TEMPLATE_SUBAGENT_RESPONSE_EVENT,
	registerPromptTemplateDelegationBridge,
} from "../../packages/subagents/src/slash/prompt-template-bridge.js";

type Handler = (data: unknown) => void;

class FakeEvents {
	private readonly handlers = new Map<string, Set<Handler>>();

	on(event: string, handler: Handler): () => void {
		const handlers = this.handlers.get(event) ?? new Set<Handler>();
		handlers.add(handler);
		this.handlers.set(event, handlers);
		return () => handlers.delete(handler);
	}

	emit(event: string, data: unknown): void {
		for (const handler of this.handlers.get(event) ?? []) handler(data);
	}
}

function once(events: FakeEvents, event: string): Promise<unknown> {
	return new Promise((resolve) => {
		const unsubscribe = events.on(event, (data) => {
			unsubscribe();
			resolve(data);
		});
	});
}

const usage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	cost: 0,
	turns: 0,
};

function makeAgent(name: string): AgentConfig {
	return {
		name,
		description: `${name} test agent`,
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		systemPrompt: "You are a test agent.",
		source: "project",
		filePath: `/tmp/${name}.md`,
	};
}

function makeState(): ExecutorDeps["state"] {
	return {
		baseCwd: "",
		currentSessionId: null,
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		pendingForegroundControlNotices: new Map(),
		lastUiContext: null,
	};
}

function makeContext(cwd: string): ExtensionContext {
	return {
		cwd,
		mode: "tui",
		hasUI: false,
		ui: { custom: async <T>() => undefined as T },
		model: undefined,
		modelRegistry: { getAvailable: () => [] },
		sessionManager: {
			getSessionFile: () => undefined,
			getSessionId: () => "parent-session",
			getLeafId: () => null,
			getLastSeq: () => 0,
			hasFullHistory: () => true,
			// `status` reads the session's subagent child records for paused and quit children.
			getEntries: () => [],
		},
		isIdle: () => true,
		isProjectTrusted: () => true,
		signal: undefined,
		abort: () => {},
		hasPendingMessages: () => false,
		shutdown: () => {},
		getContextUsage: () => undefined,
		compact: () => {},
		getSystemPrompt: () => "",
	} as unknown as ExtensionContext;
}

function makeExecutor(input: {
	cwd: string;
	agents: AgentConfig[];
	runSync: SubagentExecutorRuntimeDeps["runSync"];
	parallel?: ExecutorDeps["config"]["parallel"];
}): ReturnType<typeof createSubagentExecutor> {
	const deps: ExecutorDeps = {
		pi: {
			events: { on: () => () => {}, emit: () => {} },
			getSessionName: () => "parent-session-name",
		} as unknown as ExecutorDeps["pi"],
		state: makeState(),
		config: { parallel: input.parallel ?? { concurrency: 4, maxTasks: 50 } },
		tempArtifactsDir: join(input.cwd, "artifacts"),
		getSubagentSessionRoot: () => join(input.cwd, "sessions"),
		discoverAgents: () => ({ agents: input.agents }),
		runtime: { runSync: input.runSync },
	};
	return createSubagentExecutor(deps);
}

function result(
	agent: string,
	task: string,
	status: SubagentAttemptStatus = "ok",
	finalOutput = "ok",
	error?: string,
): SingleResult {
	return {
		agent,
		task,
		status,
		messages: [],
		usage,
		finalOutput,
		...(error ? { error } : {}),
		artifactPaths: {
			inputPath: "/tmp/in.md",
			outputPath: "/tmp/out.md",
			jsonlPath: "/tmp/run.jsonl",
			metadataPath: "/tmp/meta.json",
		},
	};
}

describe("recent upstream subagent syncs", () => {
	test("rebuilds compact delegated tool-call summaries into response messages", async () => {
		const events = new FakeEvents();
		const bridge = registerPromptTemplateDelegationBridge({
			events,
			getContext: () => ({ cwd: "/repo" }),
			execute: async () => ({
				details: {
					results: [
						{
							finalOutput: "finished",
							toolCalls: [
								{ text: "write src/output.md", expandedText: "write src/output.md" },
								{ text: "$ bun test", expandedText: "$ bun test" },
							],
						},
					],
				},
			}),
		});

		const responsePromise = once(events, PROMPT_TEMPLATE_SUBAGENT_RESPONSE_EVENT);
		events.emit(PROMPT_TEMPLATE_SUBAGENT_REQUEST_EVENT, {
			requestId: "r-compact-tools",
			agent: "worker",
			task: "do work",
			context: "fresh",
			model: "openai/gpt-5",
			cwd: "/repo",
		});

		const response = (await responsePromise) as {
			messages: Array<{ role?: string; content?: Array<{ type?: string; text?: string }> }>;
		};
		const content = response.messages[0]?.content ?? [];
		const text = content.find((part) => part.type === "text")?.text ?? "";
		assert.equal(
			content.some((part) => part.type === "toolCall"),
			false,
		);
		assert.match(text, /Tool calls:\n- write src\/output\.md\n- \$ bun test/);
		assert.match(text, /finished/);
		assert.equal(
			convertToLlm(response.messages as AgentMessage[]).some(
				(message) => message.role === "assistant" && message.content.some((part) => part.type === "toolCall"),
			),
			false,
		);
		bridge.dispose();
	});

	test("preserves live nested subagent history in fanout child context", () => {
		const user = { role: "user", content: "Task" };
		const subagentCall = {
			role: "assistant",
			content: [{ type: "toolCall", name: "subagent", input: { agent: "delegate" } }],
		};
		const subagentResult = { role: "toolResult", toolName: "subagent", content: "OK" };
		const slashTextResult = {
			role: "custom",
			customType: "subagent-slash-text-result",
			content: "Subagent profiles",
		};

		assert.deepEqual(stripParentOnlySubagentMessages([user, subagentCall, subagentResult, slashTextResult], true), [
			user,
			subagentCall,
			subagentResult,
		]);
	});

	test("omits provider-rejected schema keywords", () => {
		const serialized = JSON.stringify(SubagentParams);
		for (const keyword of ["allOf", "const", "if", "then", "not"]) {
			assert.equal(serialized.includes(`"${keyword}"`), false, `schema should omit ${keyword}`);
		}
	});

	test("leaves top-level parallel task count unbounded by default and honors configured limits", () => {
		assert.equal(resolveTopLevelParallelMaxTasks(undefined), Number.POSITIVE_INFINITY);
		assert.equal(resolveTopLevelParallelMaxTasks(12), 12);
		assert.equal(resolveTopLevelParallelMaxTasks(100), 100);
		assert.equal(resolveTopLevelParallelMaxTasks("100"), 100);
		for (const invalid of [0, -1, 1.5, NaN, "abc", null]) {
			assert.equal(resolveTopLevelParallelMaxTasks(invalid), Number.POSITIVE_INFINITY);
		}
	});

	test("accepts top-level parallel task arrays above the default limit in the tool schema", () => {
		const makeTasks = (count: number) =>
			Array.from({ length: count }, (_, index) => ({
				agent: "worker",
				task: `Task ${index + 1}`,
			}));

		assert.equal(Value.Check(SubagentParams, { tasks: makeTasks(50) }), true);
		assert.equal(Value.Check(SubagentParams, { tasks: makeTasks(51) }), true);
		assert.equal(Value.Check(SubagentParams, { tasks: makeTasks(100) }), true);
	});

	test("rejects expanded parallel tasks above the configured maximum before launching children", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-subagent-parallel-limit-"));
		try {
			let runCount = 0;
			const executor = makeExecutor({
				cwd,
				parallel: { maxTasks: 100 },
				agents: [makeAgent("worker")],
				runSync: async (_parentCwd, _agents, agentName, task) => {
					runCount += 1;
					return result(agentName, task);
				},
			});

			const output = await executor.execute(
				"parallel-limit",
				{
					tasks: [{ agent: "worker", task: "Repeated task", count: 101 }],
				},
				new AbortController().signal,
				undefined,
				makeContext(cwd),
			);
			const text = output.content[0]?.type === "text" ? output.content[0].text : "";

			assert.equal(output.isError, true);
			assert.equal(
				text,
				"Too many parallel tasks (101 after count expansion). Maximum is 100 (configure parallel.maxTasks in ~/.atomic/agent/extensions/subagent/config.json).",
			);
			assert.equal(runCount, 0);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("runs more than 50 expanded tasks in explicit and collected parallel calls when configured", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-subagent-raised-limit-"));
		try {
			let runCount = 0;
			let active = 0;
			let peak = 0;
			// Every child begins its first turn, then runs until all the children of its phase run at once.
			let allRunning = Promise.withResolvers<void>();
			let phaseSize = 100;
			const executor = makeExecutor({
				cwd,
				parallel: { maxTasks: 100, concurrency: 100, runningCapacity: 100 },
				agents: [makeAgent("worker")],
				runSync: async (_parentCwd, _agents, agentName, task, options) => {
					assert.equal(options?.runningCapacity, 100);
					options?.onFirstTurn?.();
					options?.taskExecution?.reportStart?.(undefined);
					runCount += 1;
					active += 1;
					peak = Math.max(peak, active);
					if (active === phaseSize) allRunning.resolve();
					await allRunning.promise;
					active -= 1;
					return result(agentName, task);
				},
			});
			const execute = (id: string, count: number) =>
				executor.execute(
					id,
					{ tasks: [{ agent: "worker", task: "Repeated task", count }] },
					new AbortController().signal,
					undefined,
					makeContext(cwd),
				);
			const explicit = await execute("explicit", 100);
			assert.equal(explicit.isError, undefined);
			assert.equal(explicit.details?.results.length, 100);
			assert.equal(peak, 100);
			allRunning = Promise.withResolvers<void>();
			phaseSize = 60;
			const siblings = await Promise.all([execute("sibling-one", 30), execute("sibling-two", 30)]);
			for (const sibling of siblings) {
				assert.equal(sibling.isError, undefined);
				assert.equal(sibling.details?.results.length, 30);
			}
			assert.equal(runCount, 160);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("rejects execution overlap after child launch but allows management", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-subagent-upstream-sync-"));
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			const calls: string[] = [];
			const executor = makeExecutor({
				cwd,
				agents: [makeAgent("echo")],
				runSync: async (_parentCwd, _agents, agentName, task) => {
					calls.push(agentName);
					started.resolve();
					await release.promise;
					return result(agentName, task);
				},
			});
			const ctx = makeContext(cwd);

			const first = executor.execute(
				"first",
				{ agent: "echo", task: "First" },
				new AbortController().signal,
				undefined,
				ctx,
			);
			await started.promise;
			const second = await executor.execute(
				"second",
				{ agent: "echo", task: "Duplicate" },
				new AbortController().signal,
				undefined,
				ctx,
			);
			const status = await executor.execute(
				"status",
				{ action: "status" },
				new AbortController().signal,
				undefined,
				ctx,
			);
			release.resolve();
			const firstResult = await first;

			assert.equal(firstResult.isError, undefined);
			assert.equal(second.isError, true);
			assert.match(
				second.content[0]?.type === "text" ? second.content[0].text : "",
				/Issue exactly ONE subagent call per turn/,
			);
			assert.equal(status.isError, undefined);
			assert.equal(calls.length, 1);
		} finally {
			release.resolve();
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("includes captured output when a foreground single run fails", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-subagent-failed-output-"));
		try {
			const executor = makeExecutor({
				cwd,
				agents: [makeAgent("oracle")],
				runSync: async (_parentCwd, _agents, agentName, task) =>
					result(
						agentName,
						task,
						"error",
						"Oracle review:\n- finding one\n- finding two",
						"completed without making edits",
					),
			});

			const output = await executor.execute(
				"failed",
				{ agent: "oracle", task: "Implement" },
				new AbortController().signal,
				undefined,
				makeContext(cwd),
			);
			const text = output.content[0]?.type === "text" ? output.content[0].text : "";

			assert.equal(output.isError, true);
			assert.match(text, /completed without making edits/);
			assert.match(text, /Output:\nOracle review:\n- finding one\n- finding two/);
			assert.match(text, /Output artifact: \/tmp\/out\.md/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
