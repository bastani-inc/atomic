import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@bastani/atomic";
import { validateToolArguments } from "@bastani/atomic-ai";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, beforeEach, test, vi } from "vitest";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import type { OperationId, TaskResult } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { completionNoticeFromDetails } from "../../packages/coding-agent/src/modes/interactive/components/task-completion-message.js";
import { createGitEnvironment } from "../../packages/coding-agent/src/utils/git-env.js";
import { createHarness } from "../../packages/coding-agent/test/suite/harness.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.js";
import { prepareSubagentArguments, SubagentParams } from "../../packages/subagents/src/extension/schemas.js";
import { runSync } from "../../packages/subagents/src/runs/foreground/execution.js";
import { createSubagentExecutor } from "../../packages/subagents/src/runs/foreground/subagent-executor.js";
import type {
	ExecutorDeps,
	SubagentExecutorRuntimeDeps,
} from "../../packages/subagents/src/runs/foreground/subagent-executor-types.js";
import {
	clearSubagentControls,
	listSubagentControls,
} from "../../packages/subagents/src/runs/inprocess/control-registry.js";
import type { SingleResult, SubagentState } from "../../packages/subagents/src/shared/types.js";
import { sleep, spawnSyncCollect } from "../helpers/runtime.js";

type EventHandler = (data: unknown) => void;

class TestEvents {
	private readonly handlers = new Map<string, Set<EventHandler>>();

	on(event: string, handler: EventHandler): () => void {
		const handlers = this.handlers.get(event) ?? new Set<EventHandler>();
		handlers.add(handler);
		this.handlers.set(event, handlers);
		return () => handlers.delete(handler);
	}

	emit(event: string, data: unknown): void {
		for (const handler of this.handlers.get(event) ?? []) handler(data);
	}
}

const tempRoots: string[] = [];
const states: SubagentState[] = [];

function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "atomic-subagent-public-contract-"));
	tempRoots.push(root);
	return root;
}

function agent(): AgentConfig {
	return {
		name: "qa-echo",
		description: "test echo agent",
		systemPrompt: "Return the fixture output.",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		source: "project",
		filePath: "/tmp/qa-echo.md",
	};
}

function state(cwd: string): SubagentState {
	const value: SubagentState = {
		baseCwd: cwd,
		currentSessionId: "parent-session",
		subagentInProgress: false,
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		pendingForegroundControlNotices: new Map(),
		lastUiContext: null,
	};
	states.push(value);
	return value;
}

function context(cwd: string): ExtensionContext {
	return {
		cwd,
		mode: "tui",
		hasUI: false,
		ui: {},
		model: undefined,
		modelRegistry: { getAvailable: () => [] },
		sessionManager: {
			getSessionFile: () => join(cwd, "parent-session.jsonl"),
			getSessionId: () => "parent-session",
			getLeafId: () => null,
			getLastSeq: () => 0,
			hasFullHistory: () => true,
			getEntries: () => [],
		},
		isIdle: () => true,
		isProjectTrusted: () => true,
		abort: () => {},
		hasPendingMessages: () => false,
		shutdown: () => {},
		getContextUsage: () => undefined,
		compact: () => {},
		getSystemPrompt: () => "",
	} as unknown as ExtensionContext;
}

function executor(
	cwd: string,
	events: TestEvents,
	runtime: Partial<SubagentExecutorRuntimeDeps> = {},
): { execute: ReturnType<typeof createSubagentExecutor>; state: SubagentState } {
	const currentState = state(cwd);
	const execute = createSubagentExecutor({
		pi: {
			events,
			getSessionName: () => "parent",
		} as unknown as ExecutorDeps["pi"],
		state: currentState,
		config: { parallel: { concurrency: 4, maxTasks: 50, runningCapacity: 4 } },
		tempArtifactsDir: join(cwd, "artifacts"),
		getSubagentSessionRoot: () => join(cwd, "sessions"),
		expandTilde: (value) => value,
		discoverAgents: () => ({ agents: [agent()] }),
		runtime,
	});
	return { execute, state: currentState };
}

function text(result: Awaited<ReturnType<ReturnType<typeof createSubagentExecutor>["execute"]>>): string {
	return result.content
		.filter((item): item is { type: "text"; text: string } => item.type === "text")
		.map((item) => item.text)
		.join("\n");
}

beforeEach(() => {
	clearSubagentControls();
});

afterEach(() => {
	clearSubagentControls();
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("subagent schema accepts run control and rejects the removed kill and interrupt actions", () => {
	const tool = { name: "subagent", description: "test subagent", parameters: SubagentParams };
	const call = (action: string) => ({
		type: "toolCall" as const,
		id: "schema",
		name: "subagent",
		arguments: { action, id: "raw/child" },
	});
	for (const action of ["pause", "resume", "quit"])
		assert.deepEqual(validateToolArguments(tool, call(action)), { action, id: "raw/child" });
	for (const action of ["kill", "interrupt"]) {
		assert.throws(() => validateToolArguments(tool, call(action)));
		assert.throws(
			() => prepareSubagentArguments({ action, id: "raw/child" }),
			new RegExp(`"${action}" was removed\\. Use \\{ action: "quit"`),
		);
	}
	assert.deepEqual(prepareSubagentArguments({ action: "quit", id: "c" }), { action: "quit", id: "c" });
});

test("kill and interrupt are rejected with an error that names quit as the replacement", async () => {
	const cwd = makeRoot();
	const { execute } = executor(cwd, new TestEvents());
	for (const action of ["kill", "interrupt"]) {
		const result = await execute.execute(
			"command-contract",
			// @ts-expect-error Exercise removed public action input at runtime.
			{ action, id: "child" },
			new AbortController().signal,
			undefined,
			context(cwd),
		);
		assert.equal(result.isError, true);
		assert.match(text(result), new RegExp(`"${action}" was removed\\. Use \\{ action: "quit", id \\}`));
		assert.doesNotMatch(text(result), /Unknown action/);
	}
});

test("public parallel dispatch retries capacity refusals until all six tasks complete", async () => {
	const cwd = makeRoot();
	const { execute } = executor(cwd, new TestEvents(), {
		runSync: (dir, agents, name, task, options) =>
			runSync(dir, agents, name, task, { ...options, testSession: { output: "done" } }),
	});
	const result = await execute.execute(
		"parallel-six",
		{
			tasks: Array.from({ length: 6 }, (_, index) => ({ agent: "qa-echo", task: `echo ${index + 1}` })),
			concurrency: 6,
			artifacts: false,
		},
		new AbortController().signal,
		undefined,
		context(cwd),
	);

	assert.equal(result.details.results.length, 6);
	assert.deepEqual(
		result.details.results.map((child) => child.status),
		["ok", "ok", "ok", "ok", "ok", "ok"],
	);
	assert.ok(result.details.results.every((child) => !child.cause?.includes("capacity")));
	assert.match(text(result), /^6\/6 succeeded/);
});

test("public parallel count expansion preserves task multiplicity and concurrency", async () => {
	const cwd = makeRoot();
	let active = 0;
	let maximumActive = 0;
	const seenTasks: string[] = [];
	const { execute } = executor(cwd, new TestEvents(), {
		runSync: async (_cwd, _agents, agentName, task) => {
			active += 1;
			maximumActive = Math.max(maximumActive, active);
			seenTasks.push(task);
			await sleep(15);
			active -= 1;
			return {
				agent: agentName,
				task,
				status: "ok" as const,
				messages: [],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
				finalOutput: task,
			};
		},
	});
	const result = await execute.execute(
		"parallel-count",
		{
			tasks: [
				{ agent: "qa-echo", task: "repeat", count: 3 },
				{ agent: "qa-echo", task: "once" },
			],
			concurrency: 2,
			artifacts: false,
		},
		new AbortController().signal,
		undefined,
		context(cwd),
	);

	assert.equal(result.details.results.length, 4);
	assert.deepEqual(seenTasks.sort(), ["once", "repeat", "repeat", "repeat"]);
	assert.equal(maximumActive, 2);
	assert.ok(result.details.results.every((child) => child.status === "ok"));
});

test("public parallel worktree mode gives each task an isolated checkout", async () => {
	const cwd = makeRoot();
	const runGit = (args: string[]): string => {
		const result = spawnSyncCollect(["git", ...args], { cwd, env: createGitEnvironment() });
		assert.equal(result.exitCode, 0, result.stderr.toString());
		return result.stdout.toString("utf8");
	};
	runGit(["init", "--quiet"]);
	runGit(["config", "user.name", "Atomic Fixture"]);
	runGit(["config", "user.email", "fixture@example.invalid"]);
	runGit(["config", "commit.gpgSign", "false"]);
	writeFileSync(join(cwd, "seed.txt"), "seed\n");
	runGit(["add", "seed.txt"]);
	runGit(["commit", "--quiet", "-m", "initial"]);

	const childCwds: string[] = [];
	const { execute } = executor(cwd, new TestEvents(), {
		runSync: async (_parentCwd, _agents, agentName, task, options) => {
			const childCwd = options?.cwd ?? "";
			childCwds.push(childCwd);
			assert.notEqual(childCwd, cwd);
			assert.equal(existsSync(join(childCwd, ".git")), true);
			writeFileSync(join(childCwd, `${task}.txt`), `${task}\n`);
			return {
				agent: agentName,
				task,
				status: "ok" as const,
				messages: [],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
				finalOutput: task,
			};
		},
	});
	const result = await execute.execute(
		"parallel-worktree",
		{
			tasks: [
				{ agent: "qa-echo", task: "alpha", progress: false },
				{ agent: "qa-echo", task: "beta", progress: false },
			],
			worktree: true,
			artifacts: false,
		},
		new AbortController().signal,
		undefined,
		context(cwd),
	);

	assert.equal(result.details.results.length, 2, text(result));
	assert.equal(new Set(childCwds).size, 2);
	assert.match(text(result), /=== Worktree Changes ===/);
	const remainingWorktrees = runGit(["worktree", "list", "--porcelain"])
		.split("\n")
		.filter((line) => line.startsWith("worktree "));
	assert.equal(remainingWorktrees.length, 1);
});
test("management status and wait resolve the launch task ID and report an owner cancellation as non-resumable", async () => {
	const cwd = makeRoot();
	const { execute } = executor(cwd, new TestEvents());
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: "management-owner" }, authorizeLaunch() {} });
	const ctx = { ...context(cwd), getAgentTaskHost: () => host };
	try {
		const started = await host.startAgentTask(
			{ kind: "agent", agent: "qa-echo", task: "Pending review" },
			"management-fixture" as OperationId,
			(hooks) => {
				const result = new Promise<TaskResult>((resolve) =>
					hooks.signal.addEventListener("abort", () => resolve({ kind: "cancelled", cause: "user" }), {
						once: true,
					}),
				);
				return { result, cleanup: result.then(() => ({ kind: "reaped" as const })) };
			},
		);
		assert.ok(started.ok);
		await host.observeAgentLaunch(started.value.taskId);
		const call = (action: "status" | "wait") =>
			execute.execute(
				`management-${action}`,
				{ action, id: started.value.taskId, budgetMs: 1 },
				new AbortController().signal,
				undefined,
				ctx,
			);
		const status = await call("status");
		assert.equal(status.details?.taskRecords?.[0].execution.kind, "running");
		const waited = await call("wait");
		assert.equal(waited.details?.taskResponse?.kind, "admitted");
		await host.cancelTask(started.value.taskId, "user");
		await host.waitForTask(started.value.taskId);
		const stopped = await call("status");
		assert.equal(stopped.details?.taskRecords?.[0].execution.kind, "settled");
		assert.equal(stopped.details?.taskRecords?.length, 1);
		assert.match(text(stopped), /Killed.*cannot be resumed/);
		assert.match(text(await call("wait")), /Killed.*cannot be resumed/);
	} finally {
		await host.close("session-close");
	}
});

test("a background subagent's saved notice omits an emoji that fits only in its full wait result (#5671)", async () => {
	const cwd = makeRoot();
	const parent = await createHarness({ cwd });
	const prefix = "x".repeat(7999);
	const full = `${prefix}😀${"y".repeat(300)}`;
	const { execute } = executor(cwd, new TestEvents(), {
		runSync: (dir, agents, name, task, options) =>
			runSync(dir, agents, name, task, { ...options, testSession: { output: full } }),
	});
	const ctx = {
		...context(cwd),
		sessionManager: parent.sessionManager,
		getAgentTaskHost: () => parent.session.getAgentTaskHost(),
	};
	const call = (id: string, params: Parameters<typeof execute.execute>[1]) =>
		execute.execute(id, params, new AbortController().signal, undefined, ctx);
	try {
		parent.setResponses([fauxAssistantMessage("Noted.")]);
		const launched = await call("launch", { agent: "qa-echo", task: "Return the result", artifacts: false });
		const response = launched.details.taskResponse;
		assert.ok(response?.kind === "admitted" && response.observation.kind === "yielded");
		const id = response.observation.taskId;
		assert.ok(text(await call("wait", { action: "wait", id })).endsWith(full), "waiting returns the full result");
		const saved = await vi.waitUntil(
			() =>
				parent.sessionManager
					.getEntries()
					.find((entry) => entry.type === "custom_message" && entry.customType === "task-completion"),
			{ timeout: 10_000 },
		);
		assert.ok(saved?.type === "custom_message" && typeof saved.content === "string");
		const notice = completionNoticeFromDetails(saved.details);
		assert.ok(notice && notice.taskId === id);
		assert.deepEqual([notice.preview.isWellFormed(), saved.content.isWellFormed()], [true, true]);
		assert.equal(notice.preview, prefix);
		assert.ok(saved.content.includes(`\n${prefix}\n[Result excerpt truncated]`));
	} finally {
		await parent.cleanup();
	}
});

test("a task-hosted subagent's result says when its folder's project resources were not loaded (#7003)", async () => {
	const cwd = makeRoot();
	const warning = `${join(cwd, "elsewhere")} is not trusted, so its project resources were not loaded`;
	const { execute } = executor(cwd, new TestEvents(), {
		runSync: async (dir, agents, name, task, options) => ({
			...(await runSync(dir, agents, name, task, { ...options, testSession: { output: "Reviewed." } })),
			projectTrustWarning: warning,
		}),
	});
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: "trust-warning" }, authorizeLaunch() {} });
	const ctx = { ...context(cwd), getAgentTaskHost: () => host };
	const call = (id: string, params: Parameters<typeof execute.execute>[1]) =>
		execute.execute(id, params, new AbortController().signal, undefined, ctx);
	try {
		const launched = await call("trust-warning", { agent: "qa-echo", task: "Review", artifacts: false });
		const response = launched.details.taskResponse;
		assert.ok(response?.kind === "admitted" && response.observation.kind === "yielded");
		const waited = text(await call("wait", { action: "wait", id: response.observation.taskId }));
		assert.ok(waited.includes(`\nProject trust: ${warning}\n`), waited);
		assert.ok(waited.endsWith("\nReviewed."), waited);
	} finally {
		await host.close("session-close");
	}
});

test("wait and status report OutputUnavailable for SDK output that never had a private copy (#5703)", async () => {
	const cwd = makeRoot();
	const { execute } = executor(cwd, new TestEvents());
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: cwd }, authorizeLaunch() {} });
	const ctx = { ...context(cwd), getAgentTaskHost: () => host };
	try {
		const started = await host.startAgentTask(
			{ kind: "agent", agent: "worker", task: "SDK job" },
			"sdk-output" as OperationId,
			({ ref, reportActivity }) => {
				const bytes = Buffer.from("SDK result");
				assert.ok(
					reportActivity({
						reportId: "out",
						change: { kind: "output", offset: "0", bytesBase64: bytes.toString("base64") },
					}).ok,
				);
				const [record] = host.taskRecords(new Set([ref.taskId]));
				assert.ok(record);
				return {
					result: Promise.resolve({
						kind: "completed",
						output: { ...record.output, byteCount: String(bytes.length) },
					}),
					cleanup: Promise.resolve({ kind: "reaped" }),
				};
			},
		);
		assert.ok(started.ok);
		const id = started.value.taskId;
		// A completed agent stays resumable: the line also names the call that continues it, under its launch id.
		const expected = `Output of ${id} (completed) is unavailable: OutputUnavailable Resume it with subagent({ action: "resume", id: "sdk-output", message: "…" }) to continue it with a follow-up.`;
		for (const action of ["wait", "status"] as const) {
			const result = await execute.execute(action, { action, id }, new AbortController().signal, undefined, ctx);
			assert.equal(text(result).split("\n\n").at(-1), expected, action);
		}
	} finally {
		await host.close("session-close");
	}
});

test("a wait on a released attempt says why its output was not kept and where its transcript continues", async () => {
	const cwd = makeRoot();
	const { execute } = executor(cwd, new TestEvents());
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: cwd }, authorizeLaunch() {} });
	const ctx = { ...context(cwd), getAgentTaskHost: () => host };
	try {
		const started = await host.startAgentTask(
			{ kind: "agent", agent: "worker", task: "build, then wait for it" },
			"released-output" as OperationId,
			({ ref }) => {
				const [record] = host.taskRecords(new Set([ref.taskId]));
				assert.ok(record);
				return {
					result: Promise.resolve({
						kind: "cancelled",
						cause: "pause",
						released: { waitingOn: [{ toolCallId: "call_5", toolName: "bash" }] },
						output: { ...record.output, byteCount: "159" },
					}),
					cleanup: Promise.resolve({ kind: "reaped" }),
				};
			},
		);
		assert.ok(started.ok);
		const id = started.value.taskId;

		const result = await execute.execute(
			"wait",
			{ action: "wait", id },
			new AbortController().signal,
			undefined,
			ctx,
		);

		assert.equal(
			text(result).split("\n\n").at(-1),
			`Output of ${id} (released · waiting on bash (call_5)) is unavailable: it was released while it waited, so this attempt keeps no output of its own; its session continues in its next attempt. Open /tasks ${id} to read its transcript.`,
		);
	} finally {
		await host.close("session-close");
	}
});

test("owner task cancellation reaches a real child and wait preserves raw cancellation under a killed receipt", async () => {
	{
		const field = "owner";
		const cwd = makeRoot();
		const gate = Promise.withResolvers<void>();
		const promptLogPath = join(cwd, "owner-prompt.log");
		const { execute } = executor(cwd, new TestEvents(), {
			runSync: (parentCwd, agents, agentName, task, options) =>
				runSync(parentCwd, agents, agentName, task, {
					...options,
					testSession: { promptGate: gate.promise, promptLogPath, abortResolvesPrompt: true },
				}),
		});
		const host = new AgentTaskHost({
			scope: { kind: "session", sessionId: `owner-kill-${field}` },
			authorizeLaunch() {},
		});
		const ctx = { ...context(cwd), getAgentTaskHost: () => host };
		try {
			const launched = await execute.execute(
				"launch-owner",
				{ agent: "qa-echo", task: "hold", artifacts: false },
				new AbortController().signal,
				undefined,
				ctx,
			);
			const response = launched.details.taskResponse;
			assert.equal(response?.kind, "admitted");
			assert.ok(response?.kind === "admitted");
			const taskId = response.observation.taskId;
			for (let attempt = 0; attempt < 200 && !existsSync(promptLogPath); attempt++) await sleep(5);
			assert.ok(existsSync(promptLogPath));
			const killed = await host.cancelTask(taskId, "user");
			assert.ok(killed.ok);
			const stopped = await host.waitForTask(taskId);
			assert.ok(stopped.ok && stopped.value.kind === "settled");
			assert.equal(stopped.value.result.kind, "cancelled");
			const waited = await execute.execute(
				"wait-owner",
				{ action: "wait", id: taskId },
				new AbortController().signal,
				undefined,
				ctx,
			);
			assert.match(text(waited), /Killed.*cannot be resumed/);
			const status = await execute.execute(
				"status-child",
				{ action: "status" },
				new AbortController().signal,
				undefined,
				ctx,
			);
			assert.match(text(status), /killed/);
		} finally {
			gate.resolve();
			await host.close("session-close");
		}
	}
});

test("owner cancellation of one parallel child preserves its sibling's execution, and waiting reports each one's end", async () => {
	const cwd = makeRoot();
	const gate = Promise.withResolvers<void>();
	const { execute } = executor(cwd, new TestEvents(), {
		runSync: (parentCwd, agents, agentName, task, options) =>
			runSync(parentCwd, agents, agentName, task, {
				...options,
				testSession: {
					promptGate: gate.promise,
					promptLogPath: join(cwd, `${task}.log`),
					abortResolvesPrompt: true,
				},
			}),
	});
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: "parallel-kill" }, authorizeLaunch() {} });
	const ctx = { ...context(cwd), getAgentTaskHost: () => host };
	const call = (id: string, params: Parameters<typeof execute.execute>[1]) =>
		execute.execute(id, params, new AbortController().signal, undefined, ctx);
	try {
		const launched = await call("parallel-kill", {
			tasks: ["first", "second"].map((task) => ({ agent: "qa-echo", task })),
			artifacts: false,
		});
		const response = launched.details.taskResponse;
		assert.ok(response?.kind === "parallel");
		const ids = response.slots.map(({ outcome }) => {
			assert.ok(outcome.kind === "admitted" && outcome.observation.kind === "yielded");
			return outcome.observation.taskId;
		});
		assert.equal(launched.details.taskRecords?.length, 2);
		await waitUntil(() => ["first", "second"].every((task) => existsSync(join(cwd, `${task}.log`))));
		const killed = await host.cancelTask(ids[0]!, "user");
		assert.ok(killed.ok);
		const stopped = await host.waitForTask(ids[0]!);
		assert.ok(stopped.ok && stopped.value.kind === "settled");
		assert.equal(stopped.value.result.kind, "cancelled");
		assert.ok(stopped.value.result.kind === "cancelled");
		assert.equal(stopped.value.result.cause, "user");
		const sibling = await host.waitForTask(ids[1]!, 0);
		assert.ok(sibling.ok && sibling.value.kind === "yielded");
		gate.resolve();
		const killedWait = text(await call("wait-first", { action: "wait", id: ids[0]! }));
		assert.match(killedWait, /Killed.*cannot be resumed/);
		assert.doesNotMatch(killedWait, /Resume it/);
		const completed = await call("wait-second", { action: "wait", id: ids[1]! });
		// The header names the call that continues the completed child, by its child id; the killed one names none.
		const runId = launched.details.taskRecords?.[1]?.launchOperationId.replace(/:1$/, "");
		assert.match(
			text(completed),
			new RegExp(
				`Output of task-[\\w-]+ \\(completed, \\d+ bytes\\): Resume it with subagent\\(\\{ action: "resume", id: "${runId}:1", message: "…" \\}\\) to continue it with a follow-up\\.\\nFull output: `,
			),
		);
	} finally {
		gate.resolve();
		await host.close("session-close");
	}
});

{
	const field = "owner";
	test(`${field} cancellation during native capacity wait is killed, cold and terminal`, async () => {
		const cwd = makeRoot();
		const gate = Promise.withResolvers<void>();
		const terminal: SingleResult[] = [];
		const { execute } = executor(cwd, new TestEvents(), {
			runSync: async (parentCwd, agents, agentName, task, options) => {
				const result = await runSync(parentCwd, agents, agentName, task, {
					...options,
					testSession: { promptGate: gate.promise, abortResolvesPrompt: true },
				});
				terminal.push(result);
				return result;
			},
		});
		const host = new AgentTaskHost({
			scope: { kind: "session", sessionId: `capacity-${field}` },
			authorizeLaunch() {},
		});
		const ctx = { ...context(cwd), getAgentTaskHost: () => host };
		const call = (params: Parameters<typeof execute.execute>[1]) =>
			execute.execute("capacity-kill", params, new AbortController().signal, undefined, ctx);
		try {
			const launched = await call({
				tasks: Array.from({ length: 5 }, (_, index) => ({ agent: "qa-echo", task: `hold ${index}` })),
				concurrency: 5,
				artifacts: false,
			});
			const response = launched.details.taskResponse;
			assert.ok(response?.kind === "parallel");
			const ids = response.slots.map(({ outcome }) => {
				assert.ok(outcome.kind === "admitted");
				return outcome.observation.taskId;
			});
			await waitUntil(() => listSubagentControls().some((control) => control.listChildren().length === 5));
			const control = listSubagentControls().find((control) => control.listChildren().length === 5)!;
			const children = control.listChildren();
			assert.deepEqual(
				children.map(({ status, loaded }) => ({ status, loaded })),
				[
					...Array.from({ length: 4 }, () => ({ status: "running", loaded: true })),
					{ status: "pending", loaded: false },
				],
			);
			const path = children[4]!.path;
			const watched: string[] = [];
			control.subscribe(path, (status) => watched.push(status));
			const killed = await host.cancelTask(ids[4]!, "user");
			assert.ok(killed.ok);
			const stopped = await host.waitForTask(ids[4]!);
			assert.ok(stopped.ok && stopped.value.kind === "settled");
			assert.equal(stopped.value.result.kind, "cancelled");
			assert.ok(stopped.value.result.kind === "cancelled");
			assert.equal(stopped.value.result.cause, "user");
			assert.equal(terminal.length, 1);
			assert.equal(terminal[0]!.status, "killed");
			assert.equal(terminal[0]!.cause, undefined);
			assert.equal(terminal[0]!.progress?.status, "killed");
			assert.match(terminal[0]!.envelope!, /Killed.*cannot be resumed/);
			assert.doesNotMatch(terminal[0]!.envelope!, /cancelled by parent/);
			assert.match(text(await call({ action: "status" })), /qa-echo_5 — killed \(cold\)/);
			assert.equal(control.native.listChildren().find((child) => child.path === path)?.status, "interrupted");
			await waitUntil(() => watched.includes("killed"));
			assert.ok(
				control
					.listChildren()
					.slice(0, 4)
					.every((child) => child.status === "running"),
			);
			gate.resolve();
			await Promise.all(ids.map((id) => host.waitForTask(id)));
			assert.deepEqual(
				terminal.map((result) => result.status),
				["killed", "ok", "ok", "ok", "ok"],
			);
			assert.equal(control.findChild(path)?.status, "killed");
		} finally {
			gate.resolve();
			await host.close("session-close");
		}
	});
}

for (const cause of ["parent-default", "parent-user", "owner-close"] as const) {
	test(`${cause} at capacity preserves abort`, async () => {
		const cwd = makeRoot();
		const gate = Promise.withResolvers<void>();
		const abort = new AbortController();
		const terminal: SingleResult[] = [];
		const { execute } = executor(cwd, new TestEvents(), {
			runSync: async (parentCwd, agents, agentName, task, options) => {
				const result = await runSync(parentCwd, agents, agentName, task, {
					...options,
					testSession: { promptGate: gate.promise, abortResolvesPrompt: true },
				});
				terminal.push(result);
				return result;
			},
		});
		const host = new AgentTaskHost({ scope: { kind: "session", sessionId: cwd }, authorizeLaunch() {} });
		const ctx = cause === "owner-close" ? { ...context(cwd), getAgentTaskHost: () => host } : context(cwd);
		const launch = execute.execute(
			cause,
			{
				tasks: Array.from({ length: 5 }, (_, index) => ({ agent: "qa-echo", task: `hold ${index}` })),
				concurrency: 5,
				artifacts: false,
			},
			abort.signal,
			undefined,
			ctx,
		);
		try {
			await waitUntil(() => listSubagentControls().some((control) => control.listChildren().length === 5));
			const control = listSubagentControls().find((control) => control.listChildren().length === 5)!;
			const waiting = control.listChildren()[4]!;
			assert.equal(waiting.status, "pending");
			assert.equal(waiting.loaded, false);
			const closing = cause === "owner-close" ? host.close("session-close") : undefined;
			if (cause === "parent-user") abort.abort("user");
			else if (cause === "parent-default") abort.abort();
			await closing;
			await launch;
			await waitUntil(() => terminal.length === 5);
			for (const result of terminal) {
				assert.equal(result.status, "interrupted");
				assert.equal(result.cause, "abort");
				assert.match(result.envelope!, /Run cancelled by parent/);
				assert.doesNotMatch(result.envelope!, /killed/i);
			}
			assert.equal(control.findChild(waiting.path)?.status, "interrupted");
			assert.equal(control.findChild(waiting.path)?.loaded, false);
		} finally {
			gate.resolve();
			await host.close("session-close");
			await launch;
		}
	});
}

async function waitUntil(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 2_400; attempt++) {
		if (predicate()) return;
		await sleep(5);
	}
	assert.ok(predicate(), "expected child execution state before management action");
}
