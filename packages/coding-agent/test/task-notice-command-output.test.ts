import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.js";
import type { AgentSessionInternalSurface } from "../src/core/agent-session-methods.js";
import type { SessionManager } from "../src/core/session-manager.js";
import type { AgentTaskHost } from "../src/core/tasks/agent-adapter.js";
import { pendingTaskCompletionIntents, TASK_COMPLETION_MESSAGE_TYPE } from "../src/core/tasks/completion.js";
import type { TaskId } from "../src/core/tasks/contracts.js";
import {
	type SettledShell,
	SettledShellPool,
	SettledShells,
	SHELL_OUTPUT_NOT_KEPT,
} from "../src/core/tasks/settled-shells.js";
import { TaskSubscription } from "../src/core/tasks/supervisor.js";
import type { BashToolDetails } from "../src/core/tools/bash.js";
import { type ShellGate, shellGate } from "./helpers/shell-gate.js";
import { createHarness, type Harness } from "./suite/harness.js";

const harnesses: Harness[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	while (harnesses.length > 0) {
		const harness = harnesses.pop()!;
		await harness.session.closeSessionTasks().catch(() => {});
		await harness.cleanup();
	}
});

const shellName = process.platform === "win32" ? "powershell" : "bash";
const MARKER = "notice-output-marker-7f3a";
/** Each shell's gate, by its task ID: `finish` opens it. */
const gates = new Map<TaskId, ShellGate>();

async function chat(options?: Parameters<typeof createHarness>[0]): Promise<Harness> {
	const harness = await createHarness(options);
	harnesses.push(harness);
	return harness;
}

async function startBackground(session: AgentSession): Promise<TaskId> {
	const shell = session.agent.state.tools.find((tool) => tool.name === shellName);
	assert.ok(shell, `${shellName} is registered`);
	const gate = shellGate(shellName, process.platform === "win32" ? `Write-Output '${MARKER}'` : `printf '${MARKER}'`);
	const result = await shell.execute("launch", { command: gate.command, wait: { kind: "background" }, timeout: 30 });
	const observation = (result.details as BashToolDetails).observation;
	assert.equal(observation?.kind, "yielded");
	gates.set(observation.taskId, gate);
	return observation.taskId;
}

/** The command a shell ran. */
function commandOf(id: TaskId): string {
	const gate = gates.get(id);
	assert.ok(gate, `${id} was started with a gate`);
	return gate.command;
}

function finish(id: TaskId): void {
	const gate = gates.get(id);
	assert.ok(gate, `${id} was started with a gate`);
	gate.open();
}

/** What the owner shows once it evicts a finished task: no record, and a lookup that refuses with `TaskEvicted`. */
function evict(host: AgentTaskHost, taskId: TaskId): void {
	const { supervisor } = host.ownerBinding;
	const records = supervisor.taskRecords.bind(supervisor);
	vi.spyOn(supervisor, "taskRecords").mockImplementation((owner, ids) =>
		records(owner, ids).filter((record) => record.ref.taskId !== taskId),
	);
	const lookup = supervisor.lookupTask.bind(supervisor);
	vi.spyOn(supervisor, "lookupTask").mockImplementation((owner, id) =>
		id === taskId
			? { ok: false, error: { code: "TaskEvicted", message: `${taskId} was evicted` } }
			: lookup(owner, id),
	);
}

/** Holds the next save of completion intents until `release()`, as a busy engine delays building notices. */
function holdIntentSaves(manager: SessionManager): { saving: Promise<void>; release: () => void } {
	const saving = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const append = manager.appendCustomEntries.bind(manager);
	vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries) => {
		if (entries.some((entry) => entry.customType === "task-completion-intent")) {
			saving.resolve();
			await release.promise;
		}
		return append(entries);
	});
	return { saving: saving.promise, release: () => release.resolve() };
}

function noticeTexts(manager: SessionManager): string[] {
	return manager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === TASK_COMPLETION_MESSAGE_TYPE
				? [JSON.stringify(entry.content)]
				: [],
		);
}

test("a shell notice built after its task's record was evicted still shows the command and its output, and starts a turn", async () => {
	const harness = await chat();
	const requests: string[] = [];
	harness.setResponses([
		(context) => {
			requests.push(JSON.stringify(context.messages));
			return fauxAssistantMessage("Noted.");
		},
	]);
	const { session, sessionManager } = harness;
	const host = session.getAgentTaskHost();
	const id = await startBackground(session);

	// Under load the notice is built long after the task settled: hold the intent's save until the record is gone.
	const held = holdIntentSaves(sessionManager);
	finish(id);
	await held.saving;
	evict(host, id);
	held.release();

	await vi.waitFor(() => assert.equal(noticeTexts(sessionManager).length, 1), { timeout: 15_000 });
	await vi.waitFor(() => assert.equal(harness.faux.state.callCount, 1), { timeout: 15_000 });
	await session.agent.waitForIdle();
	const [notice] = noticeTexts(sessionManager);
	assert.ok(notice?.includes(MARKER), `the notice shows the output: ${notice}`);
	assert.ok(notice?.includes(commandOf(id).slice(0, 20)), `the notice names the command: ${notice}`);
	assert.ok(requests[0]?.includes(MARKER), "the model request carried the output");
});

/** Holds `TaskSubscription.drain()` until `release()`, forcing `onTaskSettled` to run after eviction. */
function holdSubscriptionDrains(): { release: () => void } {
	let held = true;
	const deferred = new Set<TaskSubscription>();
	const realDrain = TaskSubscription.prototype.drain;
	const spy = vi.spyOn(TaskSubscription.prototype, "drain").mockImplementation(function (this: TaskSubscription) {
		if (held) {
			deferred.add(this);
			return;
		}
		return realDrain.call(this);
	});
	return {
		release: () => {
			held = false;
			spy.mockRestore();
			for (const subscription of deferred) subscription.drain();
			deferred.clear();
		},
	};
}

test("a foreground shell whose record is evicted before its notice would be built gets no notice", async () => {
	const harness = await chat();
	const { session, sessionManager } = harness;
	const host = session.getAgentTaskHost();
	const shell = session.agent.state.tools.find((tool) => tool.name === shellName);
	assert.ok(shell, `${shellName} is registered`);
	// Force the watcher drain (which calls onTaskSettled) to happen strictly AFTER shell.execute() resolves and evict() runs,
	// reproducing the Windows race deterministically on every platform.
	const drains = holdSubscriptionDrains();
	try {
		await shell.execute("run", {
			command: process.platform === "win32" ? `Write-Output '${MARKER}'` : `printf '${MARKER}'`,
		});
		const [ran] = host.taskRecords().filter((task) => task.kind === "command");
		assert.ok(ran && !ran.wasBackground, "the shell ran in the foreground");
		evict(host, ran.ref.taskId);
	} finally {
		drains.release();
	}
	host.ownerBinding.supervisor.reportSettledTasks(host.ownerBinding.owner);
	await new Promise((resolve) => setTimeout(resolve, 50));

	assert.equal(
		sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "task-completion-intent").length,
		0,
		"a foreground shell writes no completion intent",
	);
	assert.equal(
		sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "task-completion-ack").length,
		0,
		"a foreground shell writes no completion ack",
	);
	assert.deepEqual(noticeTexts(sessionManager), [], "its tool call already returned the result");
});

test("a background shell whose record is evicted before onTaskSettled runs still writes a command intent and delivers its notice", async () => {
	const harness = await chat();
	harness.setResponses([fauxAssistantMessage("Noted.")]);
	const { session, sessionManager } = harness;
	const host = session.getAgentTaskHost();
	const id = await startBackground(session);

	const drains = holdSubscriptionDrains();
	try {
		finish(id);
		await vi.waitFor(
			() => {
				const rec = host.taskRecords(new Set([id]))[0];
				assert.ok(rec?.execution.kind === "settled" && rec.wasBackground === true);
			},
			{ timeout: 15_000 },
		);
		evict(host, id);
	} finally {
		drains.release();
	}
	host.ownerBinding.supervisor.reportSettledTasks(host.ownerBinding.owner);

	await vi.waitFor(() => assert.equal(noticeTexts(sessionManager).length, 1), { timeout: 15_000 });
	await vi.waitFor(() => assert.equal(pendingTaskCompletionIntents(sessionManager).length, 0), { timeout: 15_000 });
	const intents = sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === "task-completion-intent")
		.map((entry) => (entry as { data?: { taskKind?: string; interruptedByRestart?: boolean } }).data);
	const settled = intents.filter((data) => data?.interruptedByRestart !== true);
	assert.equal(settled.length, 1);
	assert.equal(settled[0]?.taskKind, "command");
});

test("a shell notice whose output was dropped past the memory budget, with its task gone, says the output was not kept", async () => {
	const harness = await chat();
	harness.setResponses([fauxAssistantMessage("Noted.")]);
	const { session, sessionManager } = harness;
	const host = session.getAgentTaskHost();
	const id = await startBackground(session);
	const held = holdIntentSaves(sessionManager);
	// Past the budget the store keeps only the command; the owner has removed the task too.
	vi.spyOn(SettledShells.prototype, "read").mockReturnValue(undefined);
	vi.spyOn(SettledShells.prototype, "droppedCommand").mockReturnValue(commandOf(id));
	finish(id);
	await held.saving;
	evict(host, id);
	held.release();

	await vi.waitFor(() => assert.equal(noticeTexts(sessionManager).length, 1), { timeout: 15_000 });
	await vi.waitFor(() => assert.equal(harness.faux.state.callCount, 1), { timeout: 15_000 });
	await session.agent.waitForIdle();
	const [notice] = noticeTexts(sessionManager);
	assert.ok(notice?.includes("Output not kept"), `the notice says its output was not kept: ${notice}`);
	assert.ok(notice?.includes(commandOf(id).slice(0, 20)), `the notice names the command: ${notice}`);
});

test("a shell notice lets go of its kept output once it is handed over, before it is acknowledged", async () => {
	const harness = await chat();
	harness.setResponses([fauxAssistantMessage("Noted.")]);
	const { session, sessionManager } = harness;
	const internal = session as unknown as AgentSessionInternalSurface;
	const acknowledging = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const append = sessionManager.appendCustomEntries.bind(sessionManager);
	vi.spyOn(sessionManager, "appendCustomEntries").mockImplementation(async (entries) => {
		if (entries.some((entry) => entry.customType === "task-completion-ack")) {
			acknowledging.resolve();
			await release.promise;
		}
		return append(entries);
	});
	finish(await startBackground(session));
	await acknowledging.promise;

	assert.equal(noticeTexts(sessionManager).length, 1, "the notice is in the transcript");
	assert.equal(internal._settledShells?.kept, 0, "its output is no longer kept while its acknowledgement waits");
	release.resolve();
	await session.agent.waitForIdle();
});

test("once shell notices are delivered or skipped, nothing is kept for them", async () => {
	const harness = await chat();
	harness.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Noted.")));
	const { session, sessionManager } = harness;
	const internal = session as unknown as AgentSessionInternalSurface;
	const shellTool = session.agent.state.tools.find((tool) => tool.name === shellName);
	assert.ok(shellTool, `${shellName} is registered`);
	for (let index = 0; index < 2; index++)
		await shellTool.execute(`run-${index}`, {
			command: process.platform === "win32" ? `Write-Output 'fg ${index}'` : `printf 'fg ${index}'`,
		});
	for (let index = 0; index < 2; index++) finish(await startBackground(session));

	// Every notice record is acknowledged, whether its notice was delivered or skipped. A background shell may also save
	// a record for a restart to deliver, which its own notice acknowledges, so the acknowledgements are not counted.
	await vi.waitFor(
		() => {
			assert.equal(noticeTexts(sessionManager).length, 2);
			assert.deepEqual(pendingTaskCompletionIntents(sessionManager), []);
		},
		{ timeout: 15_000 },
	);
	await session.agent.waitForIdle();
	assert.equal(noticeTexts(sessionManager).length, 2, "only the background shells have notices");
	assert.equal(internal._settledShells?.size, 0);
});

function shell(title: string, text: string): SettledShell {
	return { title, output: { text, omissions: [] } };
}

test.each([
	["in the order they settled", [0, 1, 2]],
	["in the reverse order", [2, 1, 0]],
	["out of order", [1, 2, 0]],
] as const)(
	"past the memory budget, the shells that settled last keep nothing when their reads finish %s",
	async (_order, resolveOrder) => {
		const shells = new SettledShells(20);
		const reads = [0, 1, 2].map(() => Promise.withResolvers<SettledShell>());
		for (const [index, read] of reads.entries()) shells.keep(`settled-${index}`, read.promise);
		for (const index of resolveOrder) {
			reads[index]!.resolve(shell(`t${index}`, "12345678"));
			await reads[index]!.promise;
			await Promise.resolve();
		}
		await vi.waitFor(() => assert.equal(shells.droppedCommand("settled-2"), "t2"));

		assert.deepEqual(await shells.read("settled-0"), shell("t0", "12345678"));
		assert.deepEqual(await shells.read("settled-1"), shell("t1", "12345678"));
		assert.equal(shells.read("settled-2"), undefined);
	},
);

test("the shell output kept across every session of a process stays within the process budget", async () => {
	const pool = new SettledShellPool(20);
	const first = new SettledShells(100, pool);
	const second = new SettledShells(100, pool);
	first.keep("first-0", Promise.resolve(shell("t0", "12345678")));
	await first.read("first-0");
	second.keep("second-0", Promise.resolve(shell("t1", "12345678")));
	await second.read("second-0");
	second.keep("second-1", Promise.resolve(shell("t2", "12345678")));
	await vi.waitFor(() => assert.equal(second.read("second-1"), undefined));

	assert.equal(pool.used, 20);
	assert.deepEqual(await first.read("first-0"), shell("t0", "12345678"));
	assert.deepEqual(await second.read("second-0"), shell("t1", "12345678"));
	assert.equal(second.droppedCommand("second-1"), "t2", "the dropped shell keeps its command for its notice");
	second.forget("second-1");
	assert.equal(second.droppedCommand("second-1"), undefined);
	assert.ok(SHELL_OUTPUT_NOT_KEPT.startsWith("Output not kept"));
});

test("a handed-over notice lets go of its output only once nothing can build it again", async () => {
	const shells = new SettledShells();
	const kept = shell("t", "output");
	for (const id of ["own-saving", "own-rejected", "own-saved", "subagent", "failed"])
		shells.keep(id, Promise.resolve(kept));
	await shells.read("failed");
	const saving = Promise.withResolvers<void>();
	const rejected = Promise.withResolvers<void>();
	shells.handedOver("own-saving", { saved: saving.promise }, false);
	shells.handedOver("own-rejected", { saved: rejected.promise }, false);
	shells.handedOver("own-saved", undefined, false);
	shells.handedOver("subagent", { saved: new Promise<void>(() => {}) }, true);
	shells.handedOver("failed", { failed: true }, false);
	rejected.reject(new Error("the save failed"));
	await rejected.promise.catch(() => {});

	assert.equal(shells.read("own-saved"), undefined, "saved in this session");
	assert.equal(shells.read("subagent"), undefined, "held, built, for the subagent that takes it");
	assert.deepEqual(await shells.read("own-saving"), kept, "kept until its save finishes");
	assert.deepEqual(await shells.read("own-rejected"), kept, "kept for the retry that builds it again");
	assert.deepEqual(await shells.read("failed"), kept, "kept for the retry that builds it again");
	saving.resolve();
	await vi.waitFor(() => assert.equal(shells.read("own-saving"), undefined));
});

test("a delivered shell notice lets go of its output, and a failed read keeps nothing", async () => {
	const shells = new SettledShells();
	shells.keep("delivered", Promise.resolve(shell("a", "output")));
	shells.keepForeground("foreground");
	shells.forget("delivered");
	shells.forget("foreground");
	assert.equal(shells.read("delivered"), undefined);
	assert.equal(shells.ranInForeground("foreground"), false);

	shells.keep("failed", Promise.reject(new Error("read failed")));
	assert.equal(await shells.read("failed"), undefined);
	await vi.waitFor(() => assert.equal(shells.read("failed"), undefined));
});
