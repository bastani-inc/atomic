/** A subagent's completion notice after a tool call already returned its result to the model (#7177). */
import assert from "node:assert/strict";
import type { AgentTool } from "@bastani/atomic-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, test, vi } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import type { OperationId, TaskId, TaskResult } from "../src/core/tasks/contracts.js";
import { runPrintMode } from "../src/modes/print-mode.ts";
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

/**
 * A session with a background subagent and a tool that waits for it and returns its result, as `subagent wait` does.
 * The model calls the tool, then answers; the subagent's notice comes in while the answer streams.
 */
async function waitingChat() {
	let harness: Harness | undefined;
	let taskId: TaskId | undefined;
	const gate = Promise.withResolvers<TaskResult>();
	const tool: AgentTool = {
		name: "wait_for_subagent",
		label: "Wait for subagent",
		description: "Waits for the subagent and returns its result",
		parameters: Type.Object({}),
		execute: async () => {
			const host = harness!.session.getAgentTaskHost();
			const waited = host.waitForTask(taskId!);
			gate.resolve({ kind: "failed", code: "fixture", message: "done" });
			const observed = await waited;
			assert.ok(observed.ok && observed.value.kind === "settled");
			host.noteSettlementReturned?.(taskId!);
			return { content: [{ type: "text", text: "The subagent found three color levels." }], details: {} };
		},
	};
	harness = await createHarness({ tools: [tool] });
	harnesses.push(harness);
	const host = harness.session.getAgentTaskHost();
	const started = await host.startAgentTask(
		{ kind: "agent", agent: "codebase-analyzer", task: "explain colors" },
		"analyze" as OperationId,
		() => ({ result: gate.promise, cleanup: Promise.resolve({ kind: "reaped" as const }) }),
	);
	assert.ok(started.ok);
	taskId = started.value.taskId;
	await host.observeAgentLaunch(taskId, { kind: "background" });
	// The notice is saved only once the answer streams: the wait returned the result first, as it often does.
	const answering = Promise.withResolvers<void>();
	const noticeSaved = Promise.withResolvers<void>();
	const manager = harness.sessionManager;
	const appendCustomEntries = manager.appendCustomEntries.bind(manager);
	manager.appendCustomEntries = async (entries) => {
		if (entries.some(({ customType }) => customType === "task-completion-intent")) {
			await answering.promise;
			const saved = await appendCustomEntries(entries);
			setTimeout(() => noticeSaved.resolve(), 50);
			return saved;
		}
		return appendCustomEntries(entries);
	};
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("wait_for_subagent", {}), { stopReason: "toolUse" }),
		async () => {
			answering.resolve();
			await noticeSaved.promise;
			return fauxAssistantMessage("Chalk picks a color level from the terminal.");
		},
		fauxAssistantMessage("That completion notice repeats the analysis, so there's nothing new to add."),
	]);
	return harness;
}

function acknowledged(harness: Harness): boolean {
	return harness.sessionManager
		.getEntries()
		.some((entry) => entry.type === "custom" && entry.customType === "task-completion-ack");
}

test("a subagent's notice does not start another turn after a wait already returned its result (#7177)", async () => {
	const harness = await waitingChat();
	await harness.session.prompt("How does chalk pick colors?");
	await vi.waitFor(() => assert.ok(acknowledged(harness)), { timeout: 10_000 });
	await harness.session.agent.waitForIdle();

	assert.equal(harness.faux.state.callCount, 2, "no turn starts for the notice");
	const answers = harness.session.agent.state.messages.filter((message) => message.role === "assistant");
	assert.deepEqual(JSON.stringify(answers.at(-1)?.content).includes("Chalk picks a color level"), true);
});

test("print mode prints the answer, not a reply to the notice, after a wait returned the subagent's result (#7177)", async () => {
	const harness = await waitingChat();
	const stdout: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(
		(
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
			callback?: (error?: Error | null) => void,
		): boolean => {
			stdout.push(String(chunk));
			if (typeof encodingOrCallback === "function") encodingOrCallback();
			else callback?.();
			return true;
		},
	);
	vi.spyOn(console, "error").mockImplementation(() => {});
	const runtime = {
		session: harness.session,
		setRebindSession: () => {},
		dispose: () => harness.session.dispose(),
	} as unknown as AgentSessionRuntime;

	const exitCode = await runPrintMode(runtime, { mode: "text", initialMessage: "How does chalk pick colors?" });

	assert.equal(exitCode, 0);
	assert.equal(stdout.join(""), "Chalk picks a color level from the terminal.\n");
});
