import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
} from "@bastani/atomic-ai/compat";
import { afterEach, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.js";
import { CHILD_END_HOLD_TIMEOUT_MS } from "../src/core/agent-session-prompt.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { SubagentChildPolicy } from "../src/core/extensions/index.js";
import { MessageAdmissionBoundary } from "../src/core/message-admission.js";
import { ModelRuntime } from "../src/core/model-runtime.js";
import { InMemoryCodingAgentModelsStore } from "../src/core/models-store.js";
import { createAgentSession } from "../src/core/sdk.js";
import type { CreateAgentSessionOptions } from "../src/core/sdk-types.js";
import { SessionManager } from "../src/core/session-manager.js";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { keptChildNoticeCount } from "../src/core/tasks/child-command-owner.js";
import { TASK_COMPLETION_MESSAGE_TYPE } from "../src/core/tasks/completion.js";
import type { TaskId } from "../src/core/tasks/contracts.js";
import type { BashToolDetails } from "../src/core/tools/bash.js";
import { linkSharedTranspileCache } from "./helpers/shared-transpile-cache.ts";
import { createTestResourceLoader } from "./utilities.js";

const isWin = process.platform === "win32";
const shellTool = isWin ? "powershell" : "bash";

function waitForFileCommand(gatePath: string, marker: string): string {
	const quoted = gatePath.replaceAll("'", isWin ? "''" : "'\\''");
	return isWin
		? `while (-not (Test-Path '${quoted}')) { Start-Sleep -Milliseconds 30 }; Write-Output '${marker}'`
		: `until [ -f '${quoted}' ]; do sleep 0.03; done; printf '${marker}'`;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "atomic-child-shell-end-flush-"));
	linkSharedTranspileCache(root);
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

async function createParent(root: string): Promise<AgentSession> {
	const { session } = await createAgentSession({
		cwd: root,
		agentDir: root,
		sessionManager: SessionManager.inMemory(root),
		settingsManager: SettingsManager.inMemory(),
		resourceLoader: createTestResourceLoader(),
		tools: [shellTool, "kill"],
	});
	session.pauseQueuedMessages();
	cleanups.push(async () => {
		await session.closeSessionTasks();
		await session.dispose();
	});
	return session;
}

async function createChild(
	parent: AgentSession,
	root: string,
	responses: FauxResponseStep[],
	options: {
		sessionManager?: SessionManager;
		taskPending?: () => boolean;
		onTurnDrained?: () => void;
	} = {},
) {
	const faux = registerFauxProvider({ provider: `faux-${randomUUID()}` });
	faux.setResponses(responses);
	cleanups.push(() => faux.unregister());
	const model = faux.getModel();
	assert.ok(model);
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
	const manager =
		options.sessionManager ?? (await SessionManager.create(parent.sessionManager.getSessionStore(), root));
	const executionEnded = new AbortController();
	const inherited = parent.extensionRunner.createContext().getChildSessionOptions!({ cwd: root });
	const policy: SubagentChildPolicy = {
		depth: 1,
		managementActions: "restricted",
		fanoutAuthorized: false,
		inheritProjectContext: false,
		inheritSkills: false,
		executionEnded: executionEnded.signal,
		...(options.taskPending === undefined ? {} : { taskPending: options.taskPending }),
		...(options.onTurnDrained === undefined ? {} : { onTurnDrained: options.onTurnDrained }),
	};
	const sessionOptions: CreateAgentSessionOptions = {
		...inherited,
		cwd: root,
		agentDir: root,
		model,
		authStorage,
		modelRuntime,
		sessionManager: manager,
		settingsManager: SettingsManager.inMemory({ loadShellStartupFiles: false }),
		resourceLoader: createTestResourceLoader(),
		tools: [shellTool, "kill"],
		subagentPolicy: policy,
	};
	const { session: child } = await createAgentSession(sessionOptions);
	cleanups.push(async () => {
		await child.closeSessionTasks();
		await child.dispose();
	});
	return { child, faux, executionEnded, manager };
}

function isRealCompletionIntent(entry: SessionEntry, taskId?: TaskId): boolean {
	if (entry.type !== "custom" || entry.customType !== "task-completion-intent") return false;
	const data = entry.data as { taskId?: string; launcher?: unknown } | undefined;
	if (data?.launcher !== undefined) return false;
	return taskId === undefined || data.taskId === taskId;
}

function completionNoticeIds(session: AgentSession): string[] {
	return session.sessionManager.getEntries().flatMap((entry) => {
		if (entry.type !== "custom_message" || entry.customType !== TASK_COMPLETION_MESSAGE_TYPE) return [];
		const taskId = (entry.details as { taskId?: string } | undefined)?.taskId;
		return typeof taskId === "string" ? [taskId] : [];
	});
}

function acknowledgedTaskIds(session: AgentSession): Set<string> {
	const entries = session.sessionManager.getEntries();
	const completionByTask = new Map<string, string>();
	for (const entry of entries) {
		if (!isRealCompletionIntent(entry)) continue;
		const data = entry.data as { taskId: string; completionId: string };
		completionByTask.set(data.completionId, data.taskId);
	}
	const acked = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== "task-completion-ack") continue;
		const cid = (entry.data as { completionId?: string } | undefined)?.completionId;
		const taskId = cid === undefined ? undefined : completionByTask.get(cid);
		if (taskId !== undefined) acked.add(taskId);
	}
	return acked;
}

function findBackgroundTaskId(session: AgentSession): TaskId {
	for (const entry of session.sessionManager.getEntries()) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const obs = (entry.message.details as BashToolDetails | undefined)?.observation;
		if (obs?.kind === "yielded") return obs.taskId;
	}
	throw new Error("Expected a yielded background shell taskId in child session");
}

test("child receives an already-exited shell notice even when intent saving finishes after its last turn", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "shell-go");
	const intentStarted = Promise.withResolvers<void>();
	const releaseIntent = Promise.withResolvers<void>();
	const finalTurnStarted = Promise.withResolvers<void>();
	cleanups.push(() => releaseIntent.resolve());

	let sawShellNotice = false;
	let turn = 0;
	const { child, manager } = await createChild(parent, root, [
		() => {
			turn++;
			return fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gatePath, "SHELL_OUTPUT_B1"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			);
		},
		async () => {
			turn++;
			// Release the shell now so it exits and hits the parent's outbox before this final turn answers.
			writeFileSync(gatePath, "go");
			await intentStarted.promise;
			finalTurnStarted.resolve();
			return fauxAssistantMessage("initial final answer");
		},
		(context) => {
			turn++;
			sawShellNotice = context.messages.some((message) => JSON.stringify(message).includes("SHELL_OUTPUT_B1"));
			return fauxAssistantMessage("saw shell output before ending");
		},
	]);

	const origAppend = manager.appendCustomEntries.bind(manager);
	let gated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!gated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			gated = true;
			intentStarted.resolve();
			await releaseIntent.promise;
		}
		return origAppend(entries, holds);
	});

	const promptDone = child.prompt("run a shell and report");
	await finalTurnStarted.promise;
	// Let the final turn complete while the parent's intent write is still delayed, then release the write.
	setTimeout(() => releaseIntent.resolve(), 80);
	await promptDone;

	const taskId = findBackgroundTaskId(child);
	assert.equal(sawShellNotice, true, "child must read the exited shell's notice before ending");
	assert.equal(turn, 3, "child must run a turn to answer the delivered notice");
	assert.deepEqual(completionNoticeIds(child), [taskId]);
	await vi.waitFor(() => assert.ok(acknowledgedTaskIds(child).has(taskId)), { timeout: 10000 });
	assert.equal(keptChildNoticeCount(parent.getAgentTaskHost(), manager.getSessionId()), 0);
});

test("child receives an already-exited shell notice even when intent was saved before its last turn and delivery finishes after", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gateA = join(root, "shell-a-go");
	const gateB = join(root, "shell-b-go");
	const intentAEntered = Promise.withResolvers<void>();
	const releaseIntentA = Promise.withResolvers<void>();
	const intentASaved = Promise.withResolvers<void>();
	const siblingIntentStarted = Promise.withResolvers<void>();
	const releaseSiblingIntent = Promise.withResolvers<void>();
	const finalTurnStarted = Promise.withResolvers<void>();
	cleanups.push(() => {
		releaseIntentA.resolve();
		releaseSiblingIntent.resolve();
	});

	// Sibling child whose slow intent write in pass 1 holds the shared launched-lane round after child A's pass-0 intent save.
	const { child: sibling, manager: siblingManager } = await createChild(parent, root, [
		() =>
			fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gateB, "SIBLING_DONE"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			),
		() => fauxAssistantMessage("sibling done"),
	]);
	const origSiblingAppend = siblingManager.appendCustomEntries.bind(siblingManager);
	let siblingGated = false;
	vi.spyOn(siblingManager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!siblingGated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			siblingGated = true;
			siblingIntentStarted.resolve();
			await releaseSiblingIntent.promise;
		}
		return origSiblingAppend(entries, holds);
	});
	await sibling.prompt("start sibling shell");
	const siblingTaskId = findBackgroundTaskId(sibling);

	let sawShellNotice = false;
	let turn = 0;
	const { child, manager } = await createChild(parent, root, [
		() => {
			turn++;
			return fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gateA, "SHELL_OUTPUT_A2"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			);
		},
		async () => {
			turn++;
			// 1) Exit child A's shell and pause it inside pass 0's intent write.
			writeFileSync(gateA, "go");
			await intentAEntered.promise;
			// 2) While pass 0 is open, exit sibling's shell and wait for the parent owner to record it so pass 1 picks it up.
			writeFileSync(gateB, "go");
			await parent.getAgentTaskHost().waitForTask(siblingTaskId, 10_000);
			parent.getAgentTaskHost().reportSettledTasks();
			// 3) Finish child A's intent write; outbox moves to pass 1 and pauses on sibling's intent write before admitBatch.
			releaseIntentA.resolve();
			await Promise.all([intentASaved.promise, siblingIntentStarted.promise]);
			finalTurnStarted.resolve();
			return fauxAssistantMessage("initial final answer");
		},
		(context) => {
			turn++;
			sawShellNotice = context.messages.some((message) => JSON.stringify(message).includes("SHELL_OUTPUT_A2"));
			return fauxAssistantMessage("saw a2 shell output");
		},
	]);

	const origChildAppend = manager.appendCustomEntries.bind(manager);
	let gatedA = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		const isRealIntent = entries.some(
			(e) =>
				e.customType === "task-completion-intent" &&
				(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
		);
		if (isRealIntent && !gatedA) {
			gatedA = true;
			intentAEntered.resolve();
			await releaseIntentA.promise;
		}
		const res = await origChildAppend(entries, holds);
		if (isRealIntent) intentASaved.resolve();
		return res;
	});

	const promptDone = child.prompt("run a shell and report");
	await finalTurnStarted.promise;
	// Child A's intent is already saved, while admitBatch waits on sibling's pass-1 intent write.
	setTimeout(() => releaseSiblingIntent.resolve(), 80);
	await promptDone;

	const taskId = findBackgroundTaskId(child);
	assert.equal(sawShellNotice, true, "child must receive notice whose intent was saved before its final turn");
	assert.equal(turn, 3);
	assert.deepEqual(completionNoticeIds(child), [taskId]);
	await vi.waitFor(() => assert.ok(acknowledgedTaskIds(child).has(taskId)), { timeout: 10000 });
	assert.equal(keptChildNoticeCount(parent.getAgentTaskHost(), manager.getSessionId()), 0);
});

test("in-process drain path (_sealMessageAdmissionIfDrained) holds until an exited shell notice arrives and runs its turn", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "runner-shell-go");
	const intentStarted = Promise.withResolvers<void>();
	const releaseIntent = Promise.withResolvers<void>();
	cleanups.push(() => releaseIntent.resolve());

	let taskPending = true;
	const drainedListeners = new Set<() => void>();
	let sawShellNotice = false;
	let turn = 0;
	const { child, manager } = await createChild(
		parent,
		root,
		[
			() => {
				turn++;
				return fauxAssistantMessage(
					fauxToolCall(shellTool, {
						command: waitForFileCommand(gatePath, "SHELL_OUTPUT_RUNNER"),
						wait: { kind: "background" },
						timeout: 20,
					}),
					{ stopReason: "toolUse" },
				);
			},
			async () => {
				turn++;
				writeFileSync(gatePath, "go");
				await intentStarted.promise;
				return fauxAssistantMessage("initial final answer");
			},
			(context) => {
				turn++;
				sawShellNotice = context.messages.some((message) =>
					JSON.stringify(message).includes("SHELL_OUTPUT_RUNNER"),
				);
				return fauxAssistantMessage("answered after drain hold");
			},
		],
		{
			taskPending: () => taskPending,
			onTurnDrained: () => {
				for (const listener of drainedListeners) listener();
			},
		},
	);

	const origAppend = manager.appendCustomEntries.bind(manager);
	let gated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!gated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			gated = true;
			intentStarted.resolve();
			await releaseIntent.promise;
		}
		return origAppend(entries, holds);
	});

	await child.prompt("run a shell under taskPending");
	taskPending = false;
	assert.equal(turn, 2, "initial prompt finished before taskPending cleared");
	assert.equal(child._sealMessageAdmissionIfDrained(), false, "drain seal must hold while exited shell flushes");

	setTimeout(() => releaseIntent.resolve(), 60);
	while (!child._sealMessageAdmissionIfDrained()) {
		await new Promise<void>((resolve) => {
			const done = () => {
				drainedListeners.delete(done);
				resolve();
			};
			drainedListeners.add(done);
		});
	}

	const taskId = findBackgroundTaskId(child);
	assert.equal(sawShellNotice, true, "child must read the exited shell's notice before drain seals admission");
	assert.equal(turn, 3);
	assert.deepEqual(completionNoticeIds(child), [taskId]);
	await vi.waitFor(() => assert.ok(acknowledgedTaskIds(child).has(taskId)), { timeout: 10000 });
	assert.equal(keptChildNoticeCount(parent.getAgentTaskHost(), manager.getSessionId()), 0);
});

test("running background shells never block child end and still deliver on resume", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "still-running-go");
	cleanups.push(() => {
		try {
			writeFileSync(gatePath, "go");
		} catch {
			// tempRoot may already be removed
		}
	});

	const { child, manager } = await createChild(parent, root, [
		() =>
			fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gatePath, "STILL_RUNNING_LATER"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			),
		() => fauxAssistantMessage("done while shell runs"),
	]);

	const startedAt = performance.now();
	await child.prompt("launch a long shell and finish");
	const elapsedMs = performance.now() - startedAt;
	assert.ok(elapsedMs < 5000, `child must not wait on a running shell (took ${Math.round(elapsedMs)}ms)`);

	const taskId = findBackgroundTaskId(child);
	assert.deepEqual(completionNoticeIds(child), []);

	// End first child run and release the shell; a resumed child must still receive the notice once.
	await child.closeSessionTasks();
	await child.dispose();
	writeFileSync(gatePath, "go");
	await vi.waitFor(() => assert.equal(keptChildNoticeCount(parent.getAgentTaskHost(), manager.getSessionId()), 1), {
		timeout: 10000,
	});

	const { child: resumed } = await createChild(parent, root, [() => fauxAssistantMessage("resumed answer")], {
		sessionManager: manager,
	});
	await vi.waitFor(() => assert.deepEqual(completionNoticeIds(resumed), [taskId]), { timeout: 10000 });
	await vi.waitFor(() => assert.ok(acknowledgedTaskIds(resumed).has(taskId)), { timeout: 10000 });
	assert.equal(keptChildNoticeCount(parent.getAgentTaskHost(), manager.getSessionId()), 0);
});

test("multiple already-exited shells reach the child in FIFO order with no duplicates before ending", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gate1 = join(root, "fifo-1");
	const gate2 = join(root, "fifo-2");
	const firstIntentStarted = Promise.withResolvers<void>();
	const releaseFirstIntent = Promise.withResolvers<void>();
	const finalTurnStarted = Promise.withResolvers<void>();
	cleanups.push(() => releaseFirstIntent.resolve());

	let task1: TaskId | undefined;
	let task2: TaskId | undefined;
	let sawBothInOrder = false;
	const { child, manager } = await createChild(parent, root, [
		() =>
			fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gate1, "FIFO_ONE"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			),
		() =>
			fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gate2, "FIFO_TWO"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			),
		async () => {
			const ids = child.sessionManager.getEntries().flatMap((entry) => {
				if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
				const obs = (entry.message.details as BashToolDetails | undefined)?.observation;
				return obs?.kind === "yielded" ? [obs.taskId] : [];
			});
			[task1, task2] = ids;
			assert.ok(task1 && task2);
			// Exit T1 first and pause its intent write, then exit T2 while T1 is held so T2 enters the outbox after T1.
			writeFileSync(gate1, "go");
			await firstIntentStarted.promise;
			writeFileSync(gate2, "go");
			await parent.getAgentTaskHost().waitForTask(task2, 10_000);
			parent.getAgentTaskHost().reportSettledTasks();
			finalTurnStarted.resolve();
			return fauxAssistantMessage("initial final answer");
		},
		(context) => {
			const text = JSON.stringify(context.messages);
			const i1 = text.indexOf("FIFO_ONE");
			const i2 = text.indexOf("FIFO_TWO");
			sawBothInOrder = i1 >= 0 && i2 > i1;
			return fauxAssistantMessage("saw both in order");
		},
	]);

	const origAppend = manager.appendCustomEntries.bind(manager);
	let gated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!gated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			gated = true;
			firstIntentStarted.resolve();
			await releaseFirstIntent.promise;
		}
		return origAppend(entries, holds);
	});

	const promptDone = child.prompt("launch two shells");
	await finalTurnStarted.promise;
	setTimeout(() => releaseFirstIntent.resolve(), 80);
	await promptDone;

	assert.ok(task1 && task2);
	assert.equal(sawBothInOrder, true, "child must observe both exited shells in FIFO order");
	assert.deepEqual(completionNoticeIds(child), [task1, task2]);
	await vi.waitFor(
		() => {
			const acked = acknowledgedTaskIds(child);
			assert.ok(acked.has(task1!) && acked.has(task2!));
		},
		{ timeout: 10000 },
	);
	assert.equal(keptChildNoticeCount(parent.getAgentTaskHost(), manager.getSessionId()), 0);
});

test("aborting a child mid-hold stops waiting immediately and preserves the notice for its next run", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "abort-hold-go");
	const intentStarted = Promise.withResolvers<void>();
	const releaseIntent = Promise.withResolvers<void>();
	const finalTurnStarted = Promise.withResolvers<void>();
	cleanups.push(() => releaseIntent.resolve());

	let turns = 0;
	const { child, manager } = await createChild(parent, root, [
		() => {
			turns++;
			return fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gatePath, "ABORT_RECOVERED"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			);
		},
		async () => {
			turns++;
			writeFileSync(gatePath, "go");
			await intentStarted.promise;
			finalTurnStarted.resolve();
			return fauxAssistantMessage("initial answer");
		},
		() => {
			turns++;
			return fauxAssistantMessage("should not run after abort");
		},
	]);

	const origAppend = manager.appendCustomEntries.bind(manager);
	let gated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!gated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			gated = true;
			intentStarted.resolve();
			await releaseIntent.promise;
		}
		return origAppend(entries, holds);
	});

	const promptDone = child.prompt("run a shell then abort");
	await finalTurnStarted.promise;
	// Give the final turn a moment to enter the hold, then abort the child while the intent write is still stuck.
	await new Promise((resolve) => setTimeout(resolve, 60));
	const abortAt = performance.now();
	await child.abort();
	await promptDone;
	assert.ok(performance.now() - abortAt < 2000, "abort must interrupt the end-path hold promptly");
	assert.equal(turns, 2, "aborted child must not start a new turn");

	const taskId = findBackgroundTaskId(child);
	await child.closeSessionTasks();
	await child.dispose();

	// Release the stuck intent write: the notice stays kept and is delivered on the child's next run (no loss).
	releaseIntent.resolve();
	await vi.waitFor(() => assert.equal(keptChildNoticeCount(parent.getAgentTaskHost(), manager.getSessionId()), 1), {
		timeout: 10000,
	});
	const { child: resumed } = await createChild(parent, root, [() => fauxAssistantMessage("resumed")], {
		sessionManager: manager,
	});
	await vi.waitFor(() => assert.deepEqual(completionNoticeIds(resumed), [taskId]), { timeout: 10000 });
	await vi.waitFor(() => assert.ok(acknowledgedTaskIds(resumed).has(taskId)), { timeout: 10000 });
});

test("write failure during end-path hold exits without spinning and preserves the notice for retry", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "fail-write-go");
	const intentAttempted = Promise.withResolvers<void>();
	const releaseAttempt = Promise.withResolvers<void>();
	const finalTurnStarted = Promise.withResolvers<void>();
	cleanups.push(() => releaseAttempt.resolve());

	let refuseWrites = true;
	let turns = 0;
	const { child, manager } = await createChild(parent, root, [
		() => {
			turns++;
			return fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gatePath, "RECOVERED_AFTER_FAIL"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			);
		},
		async () => {
			turns++;
			writeFileSync(gatePath, "go");
			await intentAttempted.promise;
			finalTurnStarted.resolve();
			return fauxAssistantMessage("initial answer");
		},
	]);

	const origAppend = manager.appendCustomEntries.bind(manager);
	let firstGated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		const isRealIntent = entries.some(
			(e) =>
				e.customType === "task-completion-intent" &&
				(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
		);
		if (isRealIntent && refuseWrites) {
			if (!firstGated) {
				firstGated = true;
				intentAttempted.resolve();
				await releaseAttempt.promise;
			}
			throw new Error("SQLITE_BUSY: database is locked");
		}
		return origAppend(entries, holds);
	});

	const promptDone = child.prompt("run shell with failing store");
	await finalTurnStarted.promise;
	setTimeout(() => releaseAttempt.resolve(), 60);
	const settledAt = performance.now();
	await promptDone;
	assert.ok(performance.now() - settledAt < 3000, "write failure must not spin or wait for the hold timeout");
	assert.equal(turns, 2);

	const taskId = findBackgroundTaskId(child);
	await child.closeSessionTasks();
	await child.dispose();

	// Once the store recovers and the child resumes, the notice is still delivered once.
	refuseWrites = false;
	const { child: resumed } = await createChild(parent, root, [() => fauxAssistantMessage("resumed")], {
		sessionManager: manager,
	});
	const internalParent =
		parent as unknown as import("../src/core/agent-session-methods.ts").AgentSessionInternalSurface;
	await internalParent._taskCompletionOutbox!.flush();
	await vi.waitFor(() => assert.deepEqual(completionNoticeIds(resumed), [taskId]), { timeout: 10000 });
	await vi.waitFor(() => assert.ok(acknowledgedTaskIds(resumed).has(taskId)), { timeout: 10000 });
});

test("end-path hold is bounded by CHILD_END_HOLD_TIMEOUT_MS when parent write hangs", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "timeout-hold-go");
	const intentStarted = Promise.withResolvers<void>();
	const releaseIntent = Promise.withResolvers<void>();
	const turn2Gate = Promise.withResolvers<void>();
	cleanups.push(() => {
		vi.useRealTimers();
		turn2Gate.resolve();
		releaseIntent.resolve();
	});

	const { child, manager } = await createChild(parent, root, [
		() =>
			fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gatePath, "TIMEOUT_LATER"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			),
		async () => {
			writeFileSync(gatePath, "go");
			await intentStarted.promise;
			await turn2Gate.promise;
			return fauxAssistantMessage("initial answer");
		},
	]);

	const origAppend = manager.appendCustomEntries.bind(manager);
	let gated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!gated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			gated = true;
			intentStarted.resolve();
			await releaseIntent.promise;
		}
		return origAppend(entries, holds);
	});

	let promptResolved = false;
	const promptDone = child.prompt("run shell with hung write").then(() => {
		promptResolved = true;
	});
	await intentStarted.promise;

	// Switch timers + performance clock to fake after the real shell process has already exited and entered the hung write.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	turn2Gate.resolve();
	await vi.advanceTimersByTimeAsync(CHILD_END_HOLD_TIMEOUT_MS - 100);
	assert.equal(promptResolved, false, "child must still be holding just before the timeout bound");

	await vi.advanceTimersByTimeAsync(500);
	await promptDone;
	assert.equal(promptResolved, true, "child must exit once the hold timeout expires");
	vi.useRealTimers();

	const taskId = findBackgroundTaskId(child);
	await child.closeSessionTasks();
	await child.dispose();

	// Unblock the hung write and confirm the notice is still delivered on resume.
	releaseIntent.resolve();
	await vi.waitFor(() => assert.equal(keptChildNoticeCount(parent.getAgentTaskHost(), manager.getSessionId()), 1), {
		timeout: 10000,
	});
	const { child: resumed } = await createChild(parent, root, [() => fauxAssistantMessage("resumed")], {
		sessionManager: manager,
	});
	await vi.waitFor(() => assert.deepEqual(completionNoticeIds(resumed), [taskId]), { timeout: 10000 });
	await vi.waitFor(() => assert.ok(acknowledgedTaskIds(resumed).has(taskId)), { timeout: 10000 });
});

test("cross-child isolation: a child never waits for or receives another child's stuck shell notice", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gate1 = join(root, "iso-child1-go");
	const intent1Started = Promise.withResolvers<void>();
	const releaseIntent1 = Promise.withResolvers<void>();
	cleanups.push(() => releaseIntent1.resolve());

	const { child: child1, manager: manager1 } = await createChild(parent, root, [
		() =>
			fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gate1, "CHILD1_ONLY"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			),
		() => fauxAssistantMessage("child1 done"),
	]);
	const origAppend1 = manager1.appendCustomEntries.bind(manager1);
	let gated1 = false;
	vi.spyOn(manager1, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!gated1 &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			gated1 = true;
			intent1Started.resolve();
			await releaseIntent1.promise;
		}
		return origAppend1(entries, holds);
	});
	await child1.prompt("child1 starts shell");
	writeFileSync(gate1, "go");
	await intent1Started.promise;

	// Child 2 has no exited shell of its own; it must end immediately despite child 1's stuck outbox write.
	const { child: child2 } = await createChild(parent, root, [() => fauxAssistantMessage("child2 done")]);
	const startedAt = performance.now();
	await child2.prompt("child2 quick answer");
	assert.ok(performance.now() - startedAt < 2000, "child 2 must not wait on child 1's shell");
	assert.deepEqual(completionNoticeIds(child2), [], "child 2 must never receive child 1's notice");
});

test("stalled child card/admission append stops at CHILD_END_HOLD_TIMEOUT_MS without rejoining pending admission", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "stuck-card-go");
	const intentStarted = Promise.withResolvers<void>();
	const releaseIntent = Promise.withResolvers<void>();
	const cardStarted = Promise.withResolvers<void>();
	const failCardWrite = Promise.withResolvers<void>();
	const turn2Gate = Promise.withResolvers<void>();

	let turns = 0;
	const { child, manager } = await createChild(parent, root, [
		() => {
			turns++;
			return fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gatePath, "STUCK_CARD_RECOVERED"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			);
		},
		async () => {
			turns++;
			writeFileSync(gatePath, "go");
			await intentStarted.promise;
			await turn2Gate.promise;
			return fauxAssistantMessage("initial answer");
		},
		() => {
			turns++;
			return fauxAssistantMessage("should not run after hold timeout");
		},
	]);
	// Push gate unblocks after createChild so LIFO afterEach releases them before child.dispose().
	cleanups.push(() => {
		vi.useRealTimers();
		turn2Gate.resolve();
		releaseIntent.resolve();
		failCardWrite.resolve();
	});

	const origAppendEntries = manager.appendCustomEntries.bind(manager);
	let intentGated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!intentGated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			intentGated = true;
			intentStarted.resolve();
			await releaseIntent.promise;
		}
		return origAppendEntries(entries, holds);
	});

	const origAppendMessage = manager.appendCustomMessageEntry.bind(manager);
	let cardGated = false;
	vi.spyOn(manager, "appendCustomMessageEntry").mockImplementation(async (...args) => {
		if (!cardGated && args[0] === TASK_COMPLETION_MESSAGE_TYPE) {
			cardGated = true;
			cardStarted.resolve();
			await failCardWrite.promise;
			throw new Error("SQLITE_BUSY: card write timed out");
		}
		return origAppendMessage(...args);
	});

	let promptResolved = false;
	const promptDone = child.prompt("run shell with stalled child card write").then(() => {
		promptResolved = true;
	});
	await intentStarted.promise;

	// Use fake timers once the shell has already exited and entered the outbox; let Turn 2 enter the end hold, then
	// release the parent intent write so delivery registers in child admission and stalls inside appendCustomMessageEntry.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	turn2Gate.resolve();
	await vi.advanceTimersByTimeAsync(20);
	assert.equal(promptResolved, false, "child must be in the end hold before releasing intent");

	releaseIntent.resolve();
	await cardStarted.promise;

	await vi.advanceTimersByTimeAsync(CHILD_END_HOLD_TIMEOUT_MS - 100);
	assert.equal(promptResolved, false, "child must still be waiting just before the hold timeout");

	await vi.advanceTimersByTimeAsync(500);
	await promptDone;
	assert.equal(promptResolved, true, "child must exit on timeout even when child admission append is stalled");
	assert.equal(turns, 2, "timed-out hold must not start another model turn");
	const internal = child as unknown as import("../src/core/agent-session-methods.ts").AgentSessionInternalSurface;
	assert.equal(internal._subagentMessageAdmission?.isOpen(), false, "admission seals after hold timeout");
	vi.useRealTimers();

	// Unblock the stalled card write (rejecting cleanly) and confirm durable recovery on resume.
	failCardWrite.resolve();
	const taskId = findBackgroundTaskId(child);
	await child.closeSessionTasks();
	await child.dispose();

	await vi.waitFor(() => assert.equal(keptChildNoticeCount(parent.getAgentTaskHost(), manager.getSessionId()), 1), {
		timeout: 10000,
	});
	const { child: resumed } = await createChild(parent, root, [() => fauxAssistantMessage("resumed")], {
		sessionManager: manager,
	});
	await vi.waitFor(() => assert.deepEqual(completionNoticeIds(resumed), [taskId]), { timeout: 10000 });
	await vi.waitFor(() => assert.ok(acknowledgedTaskIds(resumed).has(taskId)), { timeout: 10000 });
});

test("stalled child card/admission append on _sealMessageAdmissionIfDrained expires without starting a continuation", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "stuck-drain-card-go");
	const intentStarted = Promise.withResolvers<void>();
	const releaseIntent = Promise.withResolvers<void>();
	const cardStarted = Promise.withResolvers<void>();
	const failCardWrite = Promise.withResolvers<void>();

	let taskPending = true;
	let drainedEvents = 0;
	let turns = 0;
	const { child, manager } = await createChild(
		parent,
		root,
		[
			() => {
				turns++;
				return fauxAssistantMessage(
					fauxToolCall(shellTool, {
						command: waitForFileCommand(gatePath, "STUCK_DRAIN_CARD"),
						wait: { kind: "background" },
						timeout: 20,
					}),
					{ stopReason: "toolUse" },
				);
			},
			async () => {
				turns++;
				writeFileSync(gatePath, "go");
				await intentStarted.promise;
				return fauxAssistantMessage("initial final answer");
			},
			() => {
				turns++;
				return fauxAssistantMessage("should not start continuation after timeout");
			},
		],
		{
			taskPending: () => taskPending,
			onTurnDrained: () => {
				drainedEvents++;
			},
		},
	);
	cleanups.push(() => {
		vi.useRealTimers();
		releaseIntent.resolve();
		failCardWrite.resolve();
	});

	const origAppendEntries = manager.appendCustomEntries.bind(manager);
	let intentGated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!intentGated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			intentGated = true;
			intentStarted.resolve();
			await releaseIntent.promise;
		}
		return origAppendEntries(entries, holds);
	});

	const origAppendMessage = manager.appendCustomMessageEntry.bind(manager);
	let cardGated = false;
	vi.spyOn(manager, "appendCustomMessageEntry").mockImplementation(async (...args) => {
		if (!cardGated && args[0] === TASK_COMPLETION_MESSAGE_TYPE) {
			cardGated = true;
			cardStarted.resolve();
			await failCardWrite.promise;
			throw new Error("SQLITE_BUSY: card write timed out");
		}
		return origAppendMessage(...args);
	});

	await child.prompt("run shell under taskPending");
	taskPending = false;
	const drainedBefore = drainedEvents;

	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	assert.equal(child._sealMessageAdmissionIfDrained(), false, "must begin end hold");

	releaseIntent.resolve();
	await cardStarted.promise;

	await vi.advanceTimersByTimeAsync(CHILD_END_HOLD_TIMEOUT_MS - 100);
	assert.equal(child._sealMessageAdmissionIfDrained(), false, "must stay held before timeout");

	await vi.advanceTimersByTimeAsync(500);
	assert.equal(child._sealMessageAdmissionIfDrained(), true, "must seal admission once hold times out");
	assert.ok(drainedEvents > drainedBefore, "must notify turnDrained after timed-out hold seals");
	assert.equal(turns, 2, "must not launch a settling continuation turn on timeout");
	vi.useRealTimers();

	failCardWrite.resolve();
});

test("pressing Esc (pauseTurn) mid-hold cancels the hold immediately without sealing admission", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "pause-hold-go");
	const intentStarted = Promise.withResolvers<void>();
	const releaseIntent = Promise.withResolvers<void>();
	const finalTurnStarted = Promise.withResolvers<void>();
	cleanups.push(() => releaseIntent.resolve());

	let turns = 0;
	const { child, manager } = await createChild(parent, root, [
		() => {
			turns++;
			return fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gatePath, "PAUSED_MID_HOLD"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			);
		},
		async () => {
			turns++;
			writeFileSync(gatePath, "go");
			await intentStarted.promise;
			finalTurnStarted.resolve();
			return fauxAssistantMessage("initial answer");
		},
		() => {
			turns++;
			return fauxAssistantMessage("turn after pause should not auto-start");
		},
	]);

	const origAppend = manager.appendCustomEntries.bind(manager);
	let gated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!gated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			gated = true;
			intentStarted.resolve();
			await releaseIntent.promise;
		}
		return origAppend(entries, holds);
	});

	let promptSettled = false;
	const promptDone = child.prompt("run shell then pause mid-hold").then(() => {
		promptSettled = true;
	});
	await finalTurnStarted.promise;
	// Wait briefly for Turn 2 to finish and enter the active end hold while intent write stays gated.
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.equal(promptSettled, false, "child must be actively holding before pauseTurn");

	const pauseAt = performance.now();
	await child.pauseTurn();
	await promptDone;
	assert.ok(performance.now() - pauseAt < 2000, "pauseTurn must cancel the active end hold immediately");
	assert.equal(promptSettled, true, "original prompt must settle before the gated flush is released");
	assert.equal(child.turnPaused, true, "child remains paused");
	assert.equal(turns, 2, "pausing mid-hold must not start another model turn");

	const internal = child as unknown as import("../src/core/agent-session-methods.ts").AgentSessionInternalSurface;
	assert.equal(internal._subagentMessageAdmission?.isOpen(), true, "Esc pause must keep message admission open");

	// Releasing the gated flush now delivers the durable notice card into the paused child without starting a turn.
	const taskId = findBackgroundTaskId(child);
	releaseIntent.resolve();
	await vi.waitFor(() => assert.deepEqual(completionNoticeIds(child), [taskId]), { timeout: 10000 });
	await vi.waitFor(() => assert.ok(acknowledgedTaskIds(child).has(taskId)), { timeout: 10000 });
	assert.equal(turns, 2, "paused child still does not start a turn automatically");
});

test("pressing Esc (pauseTurn) during _sealMessageAdmissionIfDrained cancels the hold without sealing admission", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "pause-drain-hold-go");
	const intentStarted = Promise.withResolvers<void>();
	const releaseIntent = Promise.withResolvers<void>();
	cleanups.push(() => releaseIntent.resolve());

	let taskPending = true;
	const drained = Promise.withResolvers<void>();
	const { child, manager } = await createChild(
		parent,
		root,
		[
			() =>
				fauxAssistantMessage(
					fauxToolCall(shellTool, {
						command: waitForFileCommand(gatePath, "PAUSED_DRAIN_HOLD"),
						wait: { kind: "background" },
						timeout: 20,
					}),
					{ stopReason: "toolUse" },
				),
			async () => {
				writeFileSync(gatePath, "go");
				await intentStarted.promise;
				return fauxAssistantMessage("initial answer");
			},
		],
		{
			taskPending: () => taskPending,
			onTurnDrained: () => {
				if (!taskPending) drained.resolve();
			},
		},
	);

	const origAppend = manager.appendCustomEntries.bind(manager);
	let gated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!gated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			gated = true;
			intentStarted.resolve();
			await releaseIntent.promise;
		}
		return origAppend(entries, holds);
	});

	await child.prompt("run shell under taskPending");
	taskPending = false;
	assert.equal(child._sealMessageAdmissionIfDrained(), false, "must start end hold");

	const pauseAt = performance.now();
	await child.pauseTurn();
	await drained.promise;
	assert.ok(performance.now() - pauseAt < 2000, "pauseTurn must cancel the drain hold immediately");

	const internal = child as unknown as import("../src/core/agent-session-methods.ts").AgentSessionInternalSurface;
	assert.equal(internal._subagentMessageAdmission?.isOpen(), true, "drain hold pause must keep admission open");
	assert.equal(child._sealMessageAdmissionIfDrained(), true, "drain check sees no active work while paused");
	assert.equal(
		internal._subagentMessageAdmission?.isOpen(),
		true,
		"polling drain while paused must not seal admission",
	);
});

test("overlapping second admission entering during bounded join stays bounded by CHILD_END_HOLD_TIMEOUT_MS", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "overlap-admission-go");
	const intentStarted = Promise.withResolvers<void>();
	const releaseIntent = Promise.withResolvers<void>();
	const firstAdmissionEntered = Promise.withResolvers<void>();
	const releaseFirstAdmission = Promise.withResolvers<void>();
	const secondAdmissionEntered = Promise.withResolvers<void>();
	const releaseSecondAdmission = Promise.withResolvers<void>();
	const turn2Gate = Promise.withResolvers<void>();

	let turns = 0;
	const { child, manager } = await createChild(parent, root, [
		() => {
			turns++;
			return fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gatePath, "OVERLAP_FIRST"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			);
		},
		async () => {
			turns++;
			writeFileSync(gatePath, "go");
			await intentStarted.promise;
			await turn2Gate.promise;
			return fauxAssistantMessage("initial answer");
		},
		() => {
			turns++;
			return fauxAssistantMessage("should not run after timeout");
		},
	]);
	cleanups.push(() => {
		vi.useRealTimers();
		turn2Gate.resolve();
		releaseIntent.resolve();
		releaseFirstAdmission.resolve();
		releaseSecondAdmission.resolve();
	});

	const origAppendEntries = manager.appendCustomEntries.bind(manager);
	let intentGated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!intentGated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			intentGated = true;
			intentStarted.resolve();
			await releaseIntent.promise;
		}
		return origAppendEntries(entries, holds);
	});

	let promptResolved = false;
	const promptDone = child.prompt("run shell with overlapping admission").then(() => {
		promptResolved = true;
	});
	await intentStarted.promise;

	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	turn2Gate.resolve();
	await vi.advanceTimersByTimeAsync(20);
	assert.equal(promptResolved, false, "child must be in end hold");

	// Register admission #1 before flushSettled completes, so waitForPendingDeliveries snapshots { admission #1 }.
	const internal = child as unknown as import("../src/core/agent-session-methods.ts").AgentSessionInternalSurface;
	const firstAdmission = internal._subagentMessageAdmission!.admit(
		undefined,
		async () => {
			firstAdmissionEntered.resolve();
			await releaseFirstAdmission.promise;
		},
		() => {
			throw new Error("closed");
		},
	);
	await firstAdmissionEntered.promise;

	// Complete parent flushSettled cleanly so holdSettledChildShells enters waitForPendingDeliveries({ firstAdmission }).
	releaseIntent.resolve();
	await vi.advanceTimersByTimeAsync(20);
	assert.equal(promptResolved, false, "hold must be awaiting firstAdmission inside waitForPendingDeliveries");

	// Now register admission #2 while waitForPendingDeliveries is awaiting its snapshot of { firstAdmission },
	// then let firstAdmission finish while secondAdmission stalls indefinitely.
	const secondAdmission = internal._subagentMessageAdmission!.admit(
		undefined,
		async () => {
			secondAdmissionEntered.resolve();
			await releaseSecondAdmission.promise;
		},
		() => {
			throw new Error("closed");
		},
	);
	await secondAdmissionEntered.promise;
	releaseFirstAdmission.resolve();
	await firstAdmission;

	await vi.advanceTimersByTimeAsync(CHILD_END_HOLD_TIMEOUT_MS - 100);
	assert.equal(promptResolved, false, "child must stay within the hold deadline while waiting on secondAdmission");

	await vi.advanceTimersByTimeAsync(500);
	await promptDone;
	assert.equal(promptResolved, true, "overlapping stalled admission must not defeat the hold deadline");
	assert.equal(turns, 2, "timed-out overlapping admission must not start another turn");
	assert.equal(internal._subagentMessageAdmission?.isOpen(), false, "admission seals on timeout");
	vi.useRealTimers();

	releaseSecondAdmission.resolve();
	await secondAdmission;
});

test("overlapping second admission on _sealMessageAdmissionIfDrained expires without starting a continuation", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "overlap-drain-admission-go");
	const intentStarted = Promise.withResolvers<void>();
	const releaseIntent = Promise.withResolvers<void>();
	const firstAdmissionEntered = Promise.withResolvers<void>();
	const releaseFirstAdmission = Promise.withResolvers<void>();
	const secondAdmissionEntered = Promise.withResolvers<void>();
	const releaseSecondAdmission = Promise.withResolvers<void>();

	let taskPending = true;
	let drainedEvents = 0;
	let turns = 0;
	const { child, manager } = await createChild(
		parent,
		root,
		[
			() => {
				turns++;
				return fauxAssistantMessage(
					fauxToolCall(shellTool, {
						command: waitForFileCommand(gatePath, "OVERLAP_DRAIN_FIRST"),
						wait: { kind: "background" },
						timeout: 20,
					}),
					{ stopReason: "toolUse" },
				);
			},
			async () => {
				turns++;
				writeFileSync(gatePath, "go");
				await intentStarted.promise;
				return fauxAssistantMessage("initial answer");
			},
			() => {
				turns++;
				return fauxAssistantMessage("should not start continuation after timeout");
			},
		],
		{
			taskPending: () => taskPending,
			onTurnDrained: () => {
				drainedEvents++;
			},
		},
	);
	cleanups.push(() => {
		vi.useRealTimers();
		releaseIntent.resolve();
		releaseFirstAdmission.resolve();
		releaseSecondAdmission.resolve();
	});

	const origAppendEntries = manager.appendCustomEntries.bind(manager);
	let intentGated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!intentGated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			intentGated = true;
			intentStarted.resolve();
			await releaseIntent.promise;
		}
		return origAppendEntries(entries, holds);
	});

	await child.prompt("run shell under taskPending");
	taskPending = false;
	const drainedBefore = drainedEvents;

	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	assert.equal(child._sealMessageAdmissionIfDrained(), false, "must start end hold");

	const internal = child as unknown as import("../src/core/agent-session-methods.ts").AgentSessionInternalSurface;
	const firstAdmission = internal._subagentMessageAdmission!.admit(
		undefined,
		async () => {
			firstAdmissionEntered.resolve();
			await releaseFirstAdmission.promise;
		},
		() => {
			throw new Error("closed");
		},
	);
	await firstAdmissionEntered.promise;

	releaseIntent.resolve();
	await vi.advanceTimersByTimeAsync(20);
	assert.equal(child._sealMessageAdmissionIfDrained(), false, "must be awaiting firstAdmission");

	const secondAdmission = internal._subagentMessageAdmission!.admit(
		undefined,
		async () => {
			secondAdmissionEntered.resolve();
			await releaseSecondAdmission.promise;
		},
		() => {
			throw new Error("closed");
		},
	);
	await secondAdmissionEntered.promise;
	releaseFirstAdmission.resolve();
	await firstAdmission;

	await vi.advanceTimersByTimeAsync(CHILD_END_HOLD_TIMEOUT_MS - 100);
	assert.equal(child._sealMessageAdmissionIfDrained(), false, "must stay held before timeout");

	await vi.advanceTimersByTimeAsync(500);
	assert.equal(child._sealMessageAdmissionIfDrained(), true, "must seal admission once hold times out");
	assert.ok(drainedEvents > drainedBefore, "must notify turnDrained on timeout");
	assert.equal(turns, 2, "must not start a settling continuation on timeout");
	vi.useRealTimers();

	releaseSecondAdmission.resolve();
	await secondAdmission;
});

test("interruptTurn mid-hold cancels the hold immediately without sealing admission and allows a next prompt", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "interrupt-hold-go");
	const intentStarted = Promise.withResolvers<void>();
	const releaseIntent = Promise.withResolvers<void>();
	const finalTurnStarted = Promise.withResolvers<void>();

	let turns = 0;
	const { child, manager } = await createChild(parent, root, [
		() => {
			turns++;
			return fauxAssistantMessage(
				fauxToolCall(shellTool, {
					command: waitForFileCommand(gatePath, "INTERRUPTED_MID_HOLD"),
					wait: { kind: "background" },
					timeout: 20,
				}),
				{ stopReason: "toolUse" },
			);
		},
		async () => {
			turns++;
			writeFileSync(gatePath, "go");
			await intentStarted.promise;
			finalTurnStarted.resolve();
			return fauxAssistantMessage("initial answer");
		},
		() => {
			turns++;
			return fauxAssistantMessage("follow-up answer after interrupt");
		},
	]);
	cleanups.push(() => releaseIntent.resolve());

	const origAppend = manager.appendCustomEntries.bind(manager);
	let gated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!gated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			gated = true;
			intentStarted.resolve();
			await releaseIntent.promise;
		}
		return origAppend(entries, holds);
	});

	let promptSettled = false;
	const promptDone = child.prompt("run shell then interrupt mid-hold").then(() => {
		promptSettled = true;
	});
	await finalTurnStarted.promise;
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.equal(promptSettled, false, "child must be actively holding before interruptTurn");
	assert.equal(child._hasActiveChildShellHold(), true, "active hold must be observable for interruptTurn");

	const interruptAt = performance.now();
	await child.interruptTurn();
	await promptDone;
	assert.ok(performance.now() - interruptAt < 2000, "interruptTurn must cancel the active end hold immediately");
	assert.equal(child._hasActiveChildShellHold(), false, "hold clears once interruptTurn cancels it");
	assert.equal(promptSettled, true, "original prompt must settle before the gated flush is released");
	assert.equal(turns, 2, "interruptTurn mid-hold must not start a turn immediately");

	const internal = child as unknown as import("../src/core/agent-session-methods.ts").AgentSessionInternalSurface;
	assert.equal(
		internal._subagentMessageAdmission?.isOpen(),
		true,
		"nonterminal interruptTurn must keep message admission open",
	);

	// Release the gated flush and verify the child accepts its next prompt instead of failing with SubagentExecutionEnded.
	releaseIntent.resolve();
	await child.prompt("continue after interrupt");
	assert.equal(turns, 3, "interrupted child must run its next prompt cleanly");
	const taskId = findBackgroundTaskId(child);
	await vi.waitFor(() => assert.deepEqual(completionNoticeIds(child), [taskId]), { timeout: 10000 });
	await vi.waitFor(() => assert.ok(acknowledgedTaskIds(child).has(taskId)), { timeout: 10000 });
});

test("interruptTurn during _sealMessageAdmissionIfDrained cancels the hold without sealing admission", async () => {
	const root = tempRoot();
	const parent = await createParent(root);
	const gatePath = join(root, "interrupt-drain-hold-go");
	const intentStarted = Promise.withResolvers<void>();
	const releaseIntent = Promise.withResolvers<void>();

	let taskPending = true;
	const drained = Promise.withResolvers<void>();
	const { child, manager } = await createChild(
		parent,
		root,
		[
			() =>
				fauxAssistantMessage(
					fauxToolCall(shellTool, {
						command: waitForFileCommand(gatePath, "INTERRUPTED_DRAIN_HOLD"),
						wait: { kind: "background" },
						timeout: 20,
					}),
					{ stopReason: "toolUse" },
				),
			async () => {
				writeFileSync(gatePath, "go");
				await intentStarted.promise;
				return fauxAssistantMessage("initial answer");
			},
		],
		{
			taskPending: () => taskPending,
			onTurnDrained: () => {
				if (!taskPending) drained.resolve();
			},
		},
	);
	cleanups.push(() => releaseIntent.resolve());

	const origAppend = manager.appendCustomEntries.bind(manager);
	let gated = false;
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries, holds) => {
		if (
			!gated &&
			entries.some(
				(e) =>
					e.customType === "task-completion-intent" &&
					(e.data as { launcher?: unknown } | undefined)?.launcher === undefined,
			)
		) {
			gated = true;
			intentStarted.resolve();
			await releaseIntent.promise;
		}
		return origAppend(entries, holds);
	});

	await child.prompt("run shell under taskPending");
	taskPending = false;
	assert.equal(child._sealMessageAdmissionIfDrained(), false, "must start end hold");
	assert.equal(child._hasActiveChildShellHold(), true, "drain hold must report active");

	const interruptAt = performance.now();
	await child.interruptTurn();
	await drained.promise;
	assert.ok(performance.now() - interruptAt < 2000, "interruptTurn must cancel the drain hold immediately");
	assert.equal(child._hasActiveChildShellHold(), false, "drain hold clears after interruptTurn");

	const internal = child as unknown as import("../src/core/agent-session-methods.ts").AgentSessionInternalSurface;
	assert.equal(internal._subagentMessageAdmission?.isOpen(), true, "drain hold interrupt must keep admission open");
	assert.equal(child._sealMessageAdmissionIfDrained(), true, "drain check sees no active work after interrupt");
	assert.equal(
		internal._subagentMessageAdmission?.isOpen(),
		true,
		"polling drain after interrupt must not seal admission",
	);
});

test("MessageAdmissionBoundary.waitForPendingDeliveries without a signal joins only the initial snapshot while signal-bounded waits drain overlapping arrivals", async () => {
	const boundary = MessageAdmissionBoundary.restore([]);
	const firstEntered = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();
	const secondEntered = Promise.withResolvers<void>();
	const releaseSecond = Promise.withResolvers<void>();
	cleanups.push(() => {
		releaseFirst.resolve();
		releaseSecond.resolve();
	});

	const first = boundary.admit(
		undefined,
		async () => {
			firstEntered.resolve();
			await releaseFirst.promise;
		},
		() => {
			throw new Error("closed");
		},
	);
	await firstEntered.promise;

	// Ordinary no-signal join snapshots only { first }.
	let ordinaryDone = false;
	const ordinaryJoin = boundary.waitForPendingDeliveries().then(() => {
		ordinaryDone = true;
	});

	// Signal-bounded join also starts while { first } is pending, then second arrives mid-join.
	const controller = new AbortController();
	let boundedDone = false;
	const boundedJoin = boundary.waitForPendingDeliveries(controller.signal).then(() => {
		boundedDone = true;
	});

	const second = boundary.admit(
		undefined,
		async () => {
			secondEntered.resolve();
			await releaseSecond.promise;
		},
		() => {
			throw new Error("closed");
		},
	);
	await secondEntered.promise;

	// Once first completes, ordinary no-signal join must resolve immediately even though second is still pending,
	// whereas the signal-bounded join keeps waiting until second settles or the signal aborts.
	releaseFirst.resolve();
	await first;
	await ordinaryJoin;
	assert.equal(ordinaryDone, true, "no-signal waitForPendingDeliveries must release after its original snapshot");
	assert.equal(boundedDone, false, "signal-bounded waitForPendingDeliveries must keep waiting on overlapping arrival");

	controller.abort();
	await boundedJoin;
	assert.equal(boundedDone, true, "signal-bounded waitForPendingDeliveries must stop promptly on abort");

	releaseSecond.resolve();
	await second;
});
