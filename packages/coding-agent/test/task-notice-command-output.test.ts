import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.js";
import type { AgentSessionInternalSurface } from "../src/core/agent-session-methods.js";
import { SessionManager } from "../src/core/session-manager.js";
import type { AgentTaskHost } from "../src/core/tasks/agent-adapter.js";
import {
	TASK_COMPLETION_MESSAGE_TYPE,
	type TaskCompletionCommand,
	type TaskCompletionEnvelope,
	TaskCompletionOutbox,
} from "../src/core/tasks/completion.js";
import type { Generation, OperationId, OwnerId, Sequence, TaskId } from "../src/core/tasks/contracts.js";
import type { BashToolDetails } from "../src/core/tools/bash.js";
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
const command =
	process.platform === "win32"
		? `$value = [Console]::ReadLine(); Write-Output '${MARKER}'`
		: `read value; printf '${MARKER}'`;

async function chat(options?: Parameters<typeof createHarness>[0]): Promise<Harness> {
	const harness = await createHarness(options);
	harnesses.push(harness);
	return harness;
}

async function startBackground(session: AgentSession): Promise<TaskId> {
	const shell = session.agent.state.tools.find((tool) => tool.name === shellName);
	assert.ok(shell, `${shellName} is registered`);
	const result = await shell.execute("launch", { command, wait: { kind: "background" }, timeout: 30 });
	const observation = (result.details as BashToolDetails).observation;
	assert.equal(observation?.kind, "yielded");
	return observation.taskId;
}

async function finish(session: AgentSession, id: TaskId): Promise<void> {
	const host = session.getAgentTaskHost();
	const task = host.resolveTask(id);
	assert.ok(task.ok);
	const { supervisor } = host.ownerBinding;
	const input = supervisor.taskStdin(task.value);
	assert.ok(input.ok);
	const written = await supervisor.writeTaskInput(input.value, crypto.randomUUID() as OperationId, {
		kind: "bytes",
		bytes: Buffer.from("go\n"),
	});
	assert.ok(written.ok);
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
	const saving = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const append = sessionManager.appendCustomEntries.bind(sessionManager);
	vi.spyOn(sessionManager, "appendCustomEntries").mockImplementation(async (entries) => {
		if (entries.some((entry) => entry.customType === "task-completion-intent")) {
			saving.resolve();
			await release.promise;
		}
		return append(entries);
	});
	await finish(session, id);
	await saving.promise;
	evict(host, id);
	release.resolve();

	await vi.waitFor(() => assert.equal(noticeTexts(sessionManager).length, 1), { timeout: 15_000 });
	await vi.waitFor(() => assert.equal(harness.faux.state.callCount, 1), { timeout: 15_000 });
	await session.agent.waitForIdle();
	const [notice] = noticeTexts(sessionManager);
	assert.ok(notice?.includes(MARKER), `the notice shows the output: ${notice}`);
	assert.ok(notice?.includes(command.slice(0, 20)), `the notice names the command: ${notice}`);
	assert.ok(requests[0]?.includes(MARKER), "the model request carried the output");
});

test("a shell notice replayed after a restart shows the command and output kept when the shell finished", async () => {
	const manager = SessionManager.inMemory();
	await manager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
	const intent: TaskCompletionEnvelope = {
		completionId: "completion-of-an-earlier-process",
		ownerId: "owner-9-9" as OwnerId,
		taskId: "task-9-9-0" as TaskId,
		terminalSequence: "7" as Sequence,
		result: { kind: "completed", exitCode: 0 },
		display: false,
		taskKind: "command",
		command: { title: "npm run build", output: { text: "build finished: 12 files", omissions: [] } },
	};
	await manager.appendCustomEntry("task-completion-intent", intent);
	const harness = await chat({ sessionManager: manager });
	const session = harness.session as unknown as AgentSessionInternalSurface;
	session.getAgentTaskHost();
	await session._taskCompletionOutbox!.flushRestored();

	const [notice] = noticeTexts(manager);
	assert.ok(notice?.includes("build finished: 12 files"), `the notice shows the output: ${notice}`);
	assert.ok(notice?.includes("npm run build"), `the notice names the command: ${notice}`);
	assert.equal(harness.faux.state.callCount, 0, "a restored notice starts no turn");
});

test("shell notices keep the order their shells finished in when their output reads finish in the other order", async () => {
	const manager = SessionManager.inMemory();
	const admitted: TaskCompletionEnvelope[] = [];
	const outbox = new TaskCompletionOutbox(
		manager,
		() => true,
		async (envelope) => {
			admitted.push(envelope);
			return undefined;
		},
	);
	const reads = [Promise.withResolvers<TaskCompletionCommand>(), Promise.withResolvers<TaskCompletionCommand>()];
	for (const [index, read] of reads.entries())
		outbox.record(
			"owner-1-0" as OwnerId,
			{
				taskId: `task-1-0-${index}` as TaskId,
				cursor: { generation: "1" as Generation, sequence: String(index) as Sequence },
				result: { kind: "completed", exitCode: 0 },
				completionId: `completion-${index}`,
			},
			"command",
			false,
			read.promise,
		);
	const delivered = outbox.flush();
	reads[1]!.resolve({ title: "second", output: { text: "second output", omissions: [] } });
	await Promise.resolve();
	reads[0]!.resolve({ title: "first", output: { text: "first output", omissions: [] } });
	await delivered;

	assert.deepEqual(
		admitted.map((envelope) => [envelope.taskId, envelope.command?.output.text]),
		[
			["task-1-0-0", "first output"],
			["task-1-0-1", "second output"],
		],
	);
	const saved = manager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "custom" && entry.customType === "task-completion-intent"
				? [(entry.data as TaskCompletionEnvelope).command?.title]
				: [],
		);
	assert.deepEqual(
		saved,
		["first", "second"],
		"each intent is saved with its command, in the order the shells finished",
	);
});
