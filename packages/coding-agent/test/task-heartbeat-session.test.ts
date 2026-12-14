import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
} from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { SubagentChildPolicy, ToolDefinition } from "../src/core/extensions/index.js";
import { ModelRuntime } from "../src/core/model-runtime.js";
import { InMemoryCodingAgentModelsStore } from "../src/core/models-store.js";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { TASK_COMPLETION_MESSAGE_TYPE } from "../src/core/tasks/completion.js";
import type { OperationId, TaskId, TaskResult } from "../src/core/tasks/contracts.js";
import type { TaskHeartbeatDetails } from "../src/core/tasks/heartbeat.js";
import type { BashToolDetails } from "../src/core/tools/bash.js";
import { linkSharedTranspileCache } from "./helpers/shared-transpile-cache.js";
import { type ShellGate, shellGate } from "./helpers/shell-gate.js";
import { createHarness, type Harness } from "./suite/harness.js";
import { createTestResourceLoader } from "./utilities.js";

const MINUTE = 60_000;
const harnesses: Harness[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	for (const harness of harnesses.splice(0)) {
		await harness.session.closeSessionTasks();
		harness.cleanup();
	}
});

async function sessionHarness(settings: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
	const harness = await createHarness({
		initialActiveToolNames: ["bash"],
		...settings,
		settings: { ...settings.settings },
	});
	harnesses.push(harness);
	return harness;
}

function bash(session: AgentSession) {
	const registered = session.agent.state.tools.find((item) => item.name === "bash");
	assert.ok(registered, "bash must be registered on the session");
	return registered;
}

/** Where a launched shell waits until its test releases it. */
const GATE = "<gate>";
/** Each shell's gate, by its task ID: `release` opens it. */
const gates = new Map<TaskId, ShellGate>();

async function launch(session: AgentSession, args: { command: string; heartbeatMs?: number }): Promise<TaskId> {
	const gate = shellGate("bash");
	const command = args.command.replaceAll(GATE, gate.command);
	const result = await bash(session).execute("launch", {
		wait: { kind: "background" },
		timeout: 600,
		...args,
		command,
	});
	const observation = (result.details as BashToolDetails).observation;
	assert.equal(observation?.kind, "yielded");
	gates.set(observation.taskId, gate);
	return observation.taskId;
}

function taskRecord(session: AgentSession, taskId: TaskId) {
	const watched = session.getAgentTaskHost().watchOwnerTasks();
	assert.ok(watched.ok);
	try {
		return watched.value.snapshot.tasks.find((task) => task.ref.taskId === taskId);
	} finally {
		watched.value.dispose();
	}
}

function release(taskId: TaskId): void {
	const gate = gates.get(taskId);
	assert.ok(gate, `${taskId} was launched with a gate`);
	gate.open();
}

function heartbeatCards(session: AgentSession): TaskHeartbeatDetails[] {
	return session.sessionManager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === "task-heartbeat"
				? [entry.details as TaskHeartbeatDetails]
				: [],
		);
}

test.runIf(process.platform !== "win32")(
	"bash heartbeatMs, or the chat default, is recorded on its task, and an out-of-range value is refused before launch",
	async () => {
		const { session } = await sessionHarness({ settings: { tasks: { heartbeatMs: 30 * MINUTE } } });
		session.pauseQueuedMessages();
		const taskId = await launch(session, { command: GATE, heartbeatMs: 2 * MINUTE });
		assert.equal(taskRecord(session, taskId)?.heartbeatMs, 2 * MINUTE);
		const defaulted = await launch(session, { command: GATE });
		assert.equal(taskRecord(session, defaulted)?.heartbeatMs, 30 * MINUTE, "the chat default is fixed at launch");
		const disabled = await launch(session, { command: GATE, heartbeatMs: 0 });
		assert.equal(taskRecord(session, disabled)?.heartbeatMs, 0);
		for (const heartbeatMs of [1000, -1, Number.POSITIVE_INFINITY])
			await assert.rejects(
				bash(session).execute("invalid", {
					command: "echo never",
					wait: { kind: "background" },
					heartbeatMs,
				}),
				/Invalid heartbeatMs .*use 0 to disable task heartbeats, or a finite number of milliseconds of at least 60000/,
			);
		const watched = session.getAgentTaskHost().watchOwnerTasks();
		assert.ok(watched.ok);
		assert.equal(watched.value.snapshot.tasks.length, 3, "a refused call admits no task");
		watched.value.dispose();
		release(taskId);
		release(defaulted);
		release(disabled);
	},
);

test.runIf(process.platform !== "win32")(
	"a long background shell heartbeats into the owning chat once per unread notice, then resumes after it is read",
	async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"], shouldAdvanceTime: true });
		// The heartbeat must not start a turn of its own (#4795), so the first card stays unread.
		const harness = await sessionHarness({
			settings: { tasks: { heartbeatMs: MINUTE, heartbeatWakesIdleSession: false } },
		});
		const { session } = harness;
		// Hold model turns so the first card stays unread.
		session.pauseQueuedMessages();
		const taskId = await launch(session, { command: `echo building; ${GATE}` });
		await vi.advanceTimersByTimeAsync(MINUTE + 1000);
		await vi.waitFor(() => assert.equal(heartbeatCards(session).length, 1), { timeout: 5000 });
		const [card] = heartbeatCards(session);
		assert.equal(card?.tasks[0]?.taskId, taskId);
		assert.equal(card?.tasks[0]?.kind, "command");
		assert.deepEqual(card?.tasks[0]?.output?.tail, ["building"]);

		// The owner has not read it: later boundaries do not stack more cards.
		await vi.advanceTimersByTimeAsync(3 * MINUTE);
		assert.equal(heartbeatCards(session).length, 1);

		// Reading the card frees the slot; the owed heartbeat follows on the next check.
		harness.setResponses([fauxAssistantMessage("It is still building; continuing.")]);
		await session.resumeQueuedMessages();
		await session.prompt("Carry on.");
		const read = session.messages.filter(
			(message) =>
				message.role === "custom" &&
				message.customType === "atomic:protected-streaming-reconciliation" &&
				JSON.stringify(message.content).includes(`♥ Task heartbeat (shell ${taskId}: echo building; until [ -e `),
		);
		assert.equal(read.length, 1, "the model context received the heartbeat once");
		harness.setResponses([fauxAssistantMessage("Still fine.")]);
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.waitFor(() => assert.equal(heartbeatCards(session).length, 2), { timeout: 5000 });
		assert.match(
			String(session.messages.findLast((message) => message.role === "custom")?.content),
			/still running after 4m, on a 1-minute cadence/,
		);

		release(taskId);
		await session.getAgentTaskHost().waitForTask(taskId);
		const settled = heartbeatCards(session).length;
		await vi.advanceTimersByTimeAsync(5 * MINUTE);
		assert.equal(heartbeatCards(session).length, settled, "no heartbeat after the command finished");
	},
);

test.runIf(process.platform !== "win32")(
	"a heartbeat releases a tool call stuck waiting on its shell, so the model can act while the command keeps running",
	async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"], shouldAdvanceTime: true });
		const harness = await sessionHarness();
		const { session } = harness;
		const taskId = await launch(session, { command: GATE, heartbeatMs: MINUTE });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { action: "wait", id: taskId, budgetMs: 3_600_000 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("The command is waiting for input; leaving it running."),
		]);
		const toolStarted = new Promise<void>((resolve) => {
			const unsubscribe = session.subscribe((event) => {
				if (event.type === "tool_execution_start") {
					unsubscribe();
					resolve();
				}
			});
		});
		const turn = session.prompt("Wait for the command.");
		await toolStarted;
		await vi.advanceTimersByTimeAsync(MINUTE + 1000);
		await turn;

		const result = session.messages.find((message) => message.role === "toolResult");
		assert.ok(result?.role === "toolResult");
		const observation = (result.details as BashToolDetails).observation;
		assert.equal(observation?.kind, "yielded", "the wait was released, not the command");
		assert.equal(observation.kind === "yielded" && observation.reason, "intercom-coordination");
		assert.equal(taskRecord(session, taskId)?.execution.kind, "running");
		assert.equal(heartbeatCards(session).length, 1);
		release(taskId);
	},
);

async function createParentAndChildFactory(
	settings: { heartbeatMs?: number; heartbeatWakesIdleSession?: boolean } = {},
) {
	const root = mkdtempSync(join(tmpdir(), "atomic-heartbeat-child-"));
	linkSharedTranspileCache(root);
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));

	const parentFaux = registerFauxProvider();
	const childFaux = registerFauxProvider();
	parentFaux.setResponses([]);
	childFaux.setResponses([]);
	cleanups.push(() => parentFaux.unregister());
	cleanups.push(() => childFaux.unregister());

	const makeRuntime = async (faux: ReturnType<typeof registerFauxProvider>) => {
		const model = faux.getModel();
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({
			credentials: authStorage,
			modelsPath: null,
			modelsStore: new InMemoryCodingAgentModelsStore(),
		});
		modelRuntime.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			models: faux.models.map((registeredModel) => ({
				id: registeredModel.id,
				name: registeredModel.name,
				api: registeredModel.api,
				reasoning: registeredModel.reasoning,
				input: registeredModel.input,
				inputLimits: registeredModel.inputLimits,
				cost: registeredModel.cost,
				contextWindow: registeredModel.contextWindow,
				maxTokens: registeredModel.maxTokens,
				baseUrl: registeredModel.baseUrl,
			})),
		});
		return { model, modelRuntime };
	};

	const parentModel = await makeRuntime(parentFaux);
	const childModel = await makeRuntime(childFaux);

	const { session: parent } = await createAgentSession({
		cwd: root,
		agentDir: root,
		model: parentModel.model,
		modelRuntime: parentModel.modelRuntime,
		sessionManager: SessionManager.inMemory(root),
		settingsManager: SettingsManager.inMemory({ tasks: settings, loadShellStartupFiles: false }),
		resourceLoader: createTestResourceLoader(),
		tools: ["bash", "kill"],
		builtins: { subagents: false, mcp: false, intercom: false, "web-access": false },
	});
	cleanups.push(async () => {
		await parent.closeSessionTasks();
		await parent.dispose();
	});

	const spawnChild = async (
		options: { sessionManager?: SessionManager; customTools?: ToolDefinition[]; responses?: FauxResponseStep[] } = {},
	) => {
		if (options.responses) childFaux.setResponses(options.responses);
		const executionEnded = new AbortController();
		const inherited = parent.extensionRunner.createContext().getChildSessionOptions!({ cwd: root });
		const policy: SubagentChildPolicy = {
			depth: 1,
			managementActions: "restricted",
			fanoutAuthorized: false,
			inheritProjectContext: false,
			inheritSkills: false,
			executionEnded: executionEnded.signal,
		};
		const { session: child } = await createAgentSession({
			...inherited,
			model: childModel.model,
			modelRuntime: childModel.modelRuntime,
			sessionManager: options.sessionManager ?? SessionManager.inMemory(root),
			settingsManager: SettingsManager.inMemory({ tasks: settings, loadShellStartupFiles: false }),
			resourceLoader: createTestResourceLoader(),
			tools: ["bash", "kill", ...(options.customTools?.map((tool) => tool.name) ?? [])],
			customTools: options.customTools,
			builtins: { subagents: false, mcp: false, intercom: false, "web-access": false },
			subagentPolicy: policy,
		});
		cleanups.push(async () => {
			if (!executionEnded.signal.aborted) executionEnded.abort();
			await child.closeSessionTasks();
			await child.dispose();
		});
		return {
			child,
			endExecution: () => executionEnded.abort(),
		};
	};

	return { parent, parentFaux, childFaux, spawnChild };
}

function completionCardIds(session: AgentSession): string[] {
	return session.sessionManager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === TASK_COMPLETION_MESSAGE_TYPE
				? [(entry.details as { taskId?: string } | undefined)?.taskId ?? ""]
				: [],
		);
}

test("resuming a child in another chat keeps each attempt's heartbeats and delayed completion with its launcher", async () => {
	const original = await sessionHarness({
		subagentPolicy: {
			depth: 1,
			managementActions: "full",
			fanoutAuthorized: true,
			inheritProjectContext: false,
			inheritSkills: false,
		},
	});
	const { session: coordinator } = original;
	const { session: caller } = await sessionHarness({ settings: { tasks: { heartbeatWakesIdleSession: false } } });
	coordinator.pauseQueuedMessages();
	caller.pauseQueuedMessages();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"], shouldAdvanceTime: true });
	const preparing = Promise.withResolvers<void>();
	const releaseHistory = Promise.withResolvers<void>();
	const start = async (owner: AgentSession) => {
		const host = owner.getAgentTaskHost();
		const result = Promise.withResolvers<TaskResult>();
		const started = await host.startAgentTask(
			{ kind: "agent", agent: "worker", task: "Inspect leaf", heartbeatMs: MINUTE },
			crypto.randomUUID() as OperationId,
			(context) => {
				context.bindTranscript({
					getSessionId: () => "same-child",
					getEntries: () => [],
					loadHistory: async () => {
						if (owner === coordinator) {
							preparing.resolve();
							await releaseHistory.promise;
						}
						return { entries: [] };
					},
				});
				return { result: result.promise, cleanup: Promise.resolve({ kind: "reaped" as const }) };
			},
		);
		assert.ok(started.ok);
		const { taskId } = started.value;
		await host.observeAgentLaunch(taskId, { kind: "background" });
		const finish = () => result.resolve({ kind: "failed", code: "fixture", message: "done" });
		cleanups.push(finish);
		return { taskId, finish };
	};
	const beats = (session: AgentSession) => heartbeatCards(session).flatMap((card) => card.tasks.map((t) => t.taskId));
	try {
		const first = await start(coordinator);
		await vi.advanceTimersByTimeAsync(2 * MINUTE);
		await vi.waitFor(() => assert.deepEqual(beats(coordinator), [first.taskId]));
		first.finish();
		await preparing.promise;
		const resumed = await start(caller);
		assert.notEqual(resumed.taskId, first.taskId);
		await vi.advanceTimersByTimeAsync(2 * MINUTE);
		await vi.waitFor(() => assert.deepEqual(beats(caller), [resumed.taskId]));
		resumed.finish();
		await vi.waitFor(() => assert.deepEqual(completionCardIds(caller), [resumed.taskId]));
		assert.deepEqual(completionCardIds(coordinator), []);
		releaseHistory.resolve();
		await vi.waitFor(() => assert.deepEqual(completionCardIds(coordinator), [first.taskId]));
		assert.deepEqual(completionCardIds(caller), [resumed.taskId]);
		assert.deepEqual(beats(coordinator), [first.taskId]);

		let received = "";
		original.setResponses([
			({ messages }) => {
				received = JSON.stringify(messages);
				return fauxAssistantMessage("Noted.");
			},
		]);
		await coordinator.resumeQueuedMessages();
		await coordinator.prompt("Review the pending notices.");
		assert.ok(received.includes(`Task heartbeat (subagent ${first.taskId}`));
		assert.ok(received.includes(`Task: ${first.taskId}`));
		assert.ok(!received.includes(resumed.taskId));
	} finally {
		releaseHistory.resolve();
	}
});

test.runIf(process.platform !== "win32")(
	"routes a subagent's background shell heartbeats to the launching subagent chat, yields its wait, and never disrupts main (#6918)",
	async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"], shouldAdvanceTime: true });
		const { parent, parentFaux, childFaux, spawnChild } = await createParentAndChildFactory({
			heartbeatMs: MINUTE,
			heartbeatWakesIdleSession: false,
		});
		parent.pauseQueuedMessages();
		parentFaux.setResponses([fauxAssistantMessage("Main ok.")]);

		const mainShell = await launch(parent, { command: `echo main-work; ${GATE}`, heartbeatMs: MINUTE });
		const { child } = await spawnChild();
		const childShell = await launch(child, { command: `echo sub-work; ${GATE}`, heartbeatMs: MINUTE });

		childFaux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { action: "wait", id: childShell, budgetMs: 3_600_000 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Saw the subagent shell heartbeat; letting it run."),
		]);
		const waitStarted = new Promise<void>((resolve) => {
			const unsubscribe = child.subscribe((event) => {
				if (event.type === "tool_execution_start") {
					unsubscribe();
					resolve();
				}
			});
		});
		const turn = child.prompt("Wait on the subagent shell.");
		await waitStarted;

		await vi.advanceTimersByTimeAsync(MINUTE + 1000);
		await turn;

		const childResult = child.messages.find((message) => message.role === "toolResult");
		assert.ok(childResult?.role === "toolResult");
		const observation = (childResult.details as BashToolDetails).observation;
		assert.equal(observation?.kind, "yielded", "the heartbeat released the subagent's wait, not its shell");
		assert.equal(observation.kind === "yielded" && observation.reason, "intercom-coordination");

		await vi.waitFor(() => assert.equal(heartbeatCards(child).length, 1), { timeout: 5000 });
		await vi.waitFor(() => assert.equal(heartbeatCards(parent).length, 1), { timeout: 5000 });
		assert.deepEqual(
			heartbeatCards(child)[0]?.tasks.map((task) => task.taskId),
			[childShell],
			"subagent receives only its own shell heartbeat",
		);
		assert.deepEqual(
			heartbeatCards(parent)[0]?.tasks.map((task) => task.taskId),
			[mainShell],
			"main receives only its own shell heartbeat, never the subagent's shell",
		);

		release(mainShell);
		release(childShell);
	},
);

test.runIf(process.platform !== "win32")(
	"tracks unread-heartbeat backpressure independently between main and a subagent (#6918)",
	async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"], shouldAdvanceTime: true });
		const { parent, childFaux, spawnChild } = await createParentAndChildFactory({
			heartbeatMs: MINUTE,
			heartbeatWakesIdleSession: false,
		});
		// Hold main turns so main's first heartbeat stays unread throughout the test.
		parent.pauseQueuedMessages();

		let gate!: { started: Promise<void>; release: () => void };
		const nextGate = () => {
			const started = Promise.withResolvers<void>();
			const releaseGate = Promise.withResolvers<void>();
			gate = { started: started.promise, release: releaseGate.resolve };
			return { started, releaseGate };
		};
		let activeGate = nextGate();
		const holdTool: ToolDefinition = {
			name: "hold",
			label: "Hold",
			description: "Blocks until released",
			parameters: Type.Object({}),
			execute: async () => {
				const current = activeGate;
				current.started.resolve();
				await current.releaseGate.promise;
				return { content: [{ type: "text", text: "released" }], details: undefined };
			},
		};

		const mainShell = await launch(parent, { command: GATE, heartbeatMs: MINUTE });
		const { child } = await spawnChild({ customTools: [holdTool] });
		const childShell = await launch(child, { command: GATE, heartbeatMs: MINUTE });

		// Keep the subagent running a blocking tool while heartbeats arrive.
		childFaux.setResponses([
			fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done watching."),
		]);
		const turn = child.prompt("Keep working.");
		await gate.started;

		// At t = 1m: both main and child get 1 unread heartbeat card.
		await vi.advanceTimersByTimeAsync(MINUTE + 1000);
		await vi.waitFor(() => assert.equal(heartbeatCards(parent).length, 1), { timeout: 5000 });
		await vi.waitFor(() => assert.equal(heartbeatCards(child).length, 1), { timeout: 5000 });

		// At t = 2m: both still have unread cards, so neither stacks a second card.
		await vi.advanceTimersByTimeAsync(MINUTE);
		assert.equal(heartbeatCards(parent).length, 1);
		assert.equal(heartbeatCards(child).length, 1);

		// Child finishes its first tool call and reads its heartbeat, then enters the second hold tool.
		// Main remains paused with its unread card!
		const firstRelease = gate.release;
		activeGate = nextGate();
		firstRelease();
		await gate.started;

		// At t = 2m + 30s: child receives its owed 2nd heartbeat while main stays blocked on its unread card.
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.waitFor(() => assert.equal(heartbeatCards(child).length, 2), { timeout: 5000 });
		assert.equal(heartbeatCards(parent).length, 1, "main's unread backpressure remains independent");
		assert.deepEqual(
			heartbeatCards(child)[1]?.tasks.map((task) => task.taskId),
			[childShell],
		);

		gate.release();
		await turn;
		release(mainShell);
		release(childShell);
	},
);

test.runIf(process.platform !== "win32")(
	"drops transient heartbeats while a subagent is turn-paused or closed/stopped, without falling back to main or flooding on resume (#6918)",
	async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"], shouldAdvanceTime: true });
		const { parent, childFaux, spawnChild } = await createParentAndChildFactory({
			heartbeatMs: MINUTE,
			heartbeatWakesIdleSession: false,
		});
		const childManager = SessionManager.inMemory(parent.sessionManager.getCwd());
		const { child, endExecution } = await spawnChild({ sessionManager: childManager });
		const childShell = await launch(child, { command: GATE, heartbeatMs: MINUTE });

		// Phase A: Esc turn-pause on the live subagent drops transient heartbeats and never falls back to main.
		await child.pauseTurn();
		await vi.advanceTimersByTimeAsync(2 * MINUTE + 1000);
		assert.equal(heartbeatCards(child).length, 0, "Esc-paused subagent drops transient heartbeats");
		assert.equal(heartbeatCards(parent).length, 0, "Esc-paused subagent heartbeats never fall back to main");
		await child.resumeTurn();
		await vi.advanceTimersByTimeAsync(10_000);
		assert.equal(heartbeatCards(child).length, 0, "resuming a paused turn does not replay dropped heartbeats");

		// Phase B: Subagent stops/closes (run-control pause/quit/finished) while its shell keeps running.
		endExecution();
		await child.closeSessionTasks();
		await child.dispose();
		await vi.advanceTimersByTimeAsync(2 * MINUTE + 1000);
		assert.equal(heartbeatCards(parent).length, 0, "closed/paused subagent shell heartbeats never fall back to main");

		// Phase C: Subagent resumes with the same session while its shell still runs (no new shell call needed).
		const started = Promise.withResolvers<void>();
		const releaseHold = Promise.withResolvers<void>();
		const holdTool: ToolDefinition = {
			name: "hold",
			label: "Hold",
			description: "Blocks until released",
			parameters: Type.Object({}),
			execute: async () => {
				started.resolve();
				await releaseHold.promise;
				return { content: [{ type: "text", text: "done" }], details: undefined };
			},
		};
		const { child: resumed } = await spawnChild({ sessionManager: childManager, customTools: [holdTool] });
		childFaux.setResponses([
			fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Resumed child saw heartbeat."),
		]);
		const resumedTurn = resumed.prompt("Resume work.");
		await started.promise;

		await vi.advanceTimersByTimeAsync(MINUTE);
		await vi.waitFor(() => assert.equal(heartbeatCards(resumed).length, 1), { timeout: 5000 });
		assert.deepEqual(
			heartbeatCards(resumed)[0]?.tasks.map((task) => task.taskId),
			[childShell],
			"resumed subagent receives subsequent heartbeats for its still-running shell",
		);
		assert.equal(heartbeatCards(parent).length, 0, "main still never receives the subagent's shell heartbeats");

		releaseHold.resolve();
		await resumedTurn;
		// Completion notice still delivers separately to the subagent and never to main.
		const { child: finalChild } = await spawnChild({ sessionManager: childManager });
		release(childShell);
		await vi.waitFor(() => assert.ok(completionCardIds(finalChild).includes(childShell)), { timeout: 5000 });
		assert.equal(completionCardIds(parent).includes(childShell), false);
	},
);

test.runIf(process.platform !== "win32")(
	"delivers heartbeats to yield a live budgetless bash wait (with or without detachment) while dropping during non-yieldable detachable calls (#6918)",
	async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"], shouldAdvanceTime: true });
		const { parent, childFaux, spawnChild } = await createParentAndChildFactory({
			heartbeatMs: MINUTE,
			heartbeatWakesIdleSession: false,
		});

		// Subcase 1 & 2: budgetless bash action:"wait" both without and with setToolDetachment (inline before detach).
		for (const detachAfterMs of [undefined, 2 * MINUTE]) {
			const { child } = await spawnChild();
			if (detachAfterMs !== undefined) child.setToolDetachment({ afterMs: detachAfterMs });
			const childShell = await launch(child, { command: `echo waiting; ${GATE}`, heartbeatMs: MINUTE });
			// Advance close to the 1m boundary before starting the wait so the heartbeat fires well inside the 10s native wait budget.
			await vi.advanceTimersByTimeAsync(55_000);

			childFaux.setResponses([
				fauxAssistantMessage([fauxToolCall("bash", { action: "wait", id: childShell })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Budgetless wait yielded on heartbeat."),
			]);
			const waitStarted = new Promise<void>((resolve) => {
				const unsubscribe = child.subscribe((event) => {
					if (event.type === "tool_execution_start") {
						unsubscribe();
						resolve();
					}
				});
			});
			const turn = child.prompt("Wait on shell without budgetMs.");
			await waitStarted;

			await vi.advanceTimersByTimeAsync(6_000);
			await turn;

			const toolResult = child.messages.find((message) => message.role === "toolResult");
			assert.ok(toolResult?.role === "toolResult");
			const observation = (toolResult.details as BashToolDetails).observation;
			assert.equal(observation?.kind, "yielded", "budgetless wait must yield on heartbeat, not drop it");
			assert.equal(observation.kind === "yielded" && observation.reason, "intercom-coordination");
			assert.equal(heartbeatCards(child).length, 1);
			assert.deepEqual(
				heartbeatCards(child)[0]?.tasks.map((task) => task.taskId),
				[childShell],
			);
			assert.equal(heartbeatCards(parent).length, 0);
			release(childShell);
			await parent.getAgentTaskHost().waitForTask(childShell);
		}

		// Subcase 3: non-yieldable detachable call with detachment enabled drops transient heartbeats inline.
		const started = Promise.withResolvers<void>();
		const releaseExternal = Promise.withResolvers<void>();
		const waitExternalTool: ToolDefinition = {
			name: "wait_external",
			label: "Wait External",
			description: "Non-yieldable detachable wait",
			parameters: Type.Object({}),
			detachable: true,
			execute: async () => {
				started.resolve();
				await releaseExternal.promise;
				return { content: [{ type: "text", text: "external done" }], details: undefined };
			},
		};
		const { child: detachingChild } = await spawnChild({ customTools: [waitExternalTool] });
		detachingChild.setToolDetachment({ afterMs: 2 * MINUTE });
		const shellForDetaching = await launch(detachingChild, { command: GATE, heartbeatMs: MINUTE });
		childFaux.setResponses([
			fauxAssistantMessage([fauxToolCall("wait_external", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("External finished."),
		]);
		const externalTurn = detachingChild.prompt("Wait on external detachable call.");
		await started.promise;

		await vi.advanceTimersByTimeAsync(MINUTE + 1000);
		assert.equal(
			heartbeatCards(detachingChild).length,
			0,
			"non-yieldable detachable call drops transient heartbeats while detachment is enabled",
		);
		assert.equal(heartbeatCards(parent).length, 0, "dropped heartbeat never falls back to main");

		releaseExternal.resolve();
		await externalTurn;
		release(shellForDetaching);
		await parent.getAgentTaskHost().waitForTask(shellForDetaching);

		// Subcase 4 & 5: once a call detaches, and while a reopened child sits idle awaiting detached results, heartbeats drop.
		const detachedRelease = Promise.withResolvers<void>();
		const detachTool: ToolDefinition = {
			name: "wait_detach",
			label: "Wait Detach",
			description: "Detaches quickly",
			parameters: Type.Object({}),
			detachable: true,
			execute: async () => {
				await detachedRelease.promise;
				return { content: [{ type: "text", text: "late" }], details: undefined };
			},
		};
		const detachedManager = SessionManager.inMemory(parent.sessionManager.getCwd());
		const { child: releasingChild, endExecution: endReleasing } = await spawnChild({
			sessionManager: detachedManager,
			customTools: [detachTool],
		});
		releasingChild.setToolDetachment({ afterMs: 50 });
		const detachedShell = await launch(releasingChild, { command: GATE, heartbeatMs: MINUTE });
		childFaux.setResponses([fauxAssistantMessage([fauxToolCall("wait_detach", {})], { stopReason: "toolUse" })]);
		const releasingTurn = releasingChild.prompt("Detach a call.");
		await vi.advanceTimersByTimeAsync(100);
		await releasingTurn;
		const detachedCalls = releasingChild.takeDetachedToolCalls();
		assert.equal(detachedCalls.length, 1, "tool call detached");
		endReleasing();
		await releasingChild.closeSessionTasks();
		await releasingChild.dispose();

		// Reopen the released child idle (before resumeDetachedTurn) without setToolDetachment: heartbeats must still drop.
		const { child: reopenedIdle } = await spawnChild({
			sessionManager: detachedManager,
			customTools: [detachTool],
		});
		await vi.advanceTimersByTimeAsync(MINUTE + 1000);
		assert.equal(
			heartbeatCards(reopenedIdle).length,
			0,
			"reopened idle child awaiting detached results drops transient heartbeats",
		);
		assert.equal(heartbeatCards(parent).length, 0);

		detachedRelease.resolve();
		for (const call of detachedCalls) call.abort("cleanup");
		release(detachedShell);
		await parent.getAgentTaskHost().waitForTask(detachedShell);
	},
);

test.runIf(process.platform !== "win32")(
	"resuming a paused subagent never replays a heartbeat boundary skipped while output sampling lagged (#6918)",
	async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"], shouldAdvanceTime: true });
		const { parent, spawnChild } = await createParentAndChildFactory({
			heartbeatMs: MINUTE,
			heartbeatWakesIdleSession: false,
		});
		const { child } = await spawnChild();
		const childShell = await launch(child, { command: GATE, heartbeatMs: MINUTE });

		const supervisor = parent.getAgentTaskHost().ownerBinding.supervisor;
		const originalRead = supervisor.readTaskOutput.bind(supervisor);
		const sampleStarted = Promise.withResolvers<void>();
		const releaseSample = Promise.withResolvers<void>();
		let stallNext = true;
		vi.spyOn(supervisor, "readTaskOutput").mockImplementation(async (lease, options) => {
			if (stallNext) {
				stallNext = false;
				sampleStarted.resolve();
				await releaseSample.promise;
			}
			return originalRead(lease, options);
		});

		await child.pauseTurn();
		await vi.advanceTimersByTimeAsync(30_000);
		await sampleStarted.promise;
		await vi.advanceTimersByTimeAsync(MINUTE + 31_000);
		await child.resumeTurn();
		releaseSample.resolve();
		await vi.advanceTimersByTimeAsync(10_000);

		assert.equal(heartbeatCards(child).length, 0, "resuming must not replay boundaries that passed while paused");
		assert.equal(heartbeatCards(parent).length, 0);

		release(childShell);
	},
);
