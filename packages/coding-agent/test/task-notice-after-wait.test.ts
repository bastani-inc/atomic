/** A subagent's completion notice after a tool call already returned its result to the model (#7177). */
import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, test, vi } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import type { ExtensionFactory } from "../src/core/extensions/index.js";
import { RETURNED_SETTLEMENTS, returnedSettlementsOf } from "../src/core/tasks/agent-adapter.js";
import { TASK_COMPLETION_MESSAGE_TYPE } from "../src/core/tasks/completion.js";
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

interface ChatOptions {
	/** What the tool's result says about the task besides its text. */
	readonly result?: "hands-the-result" | "names-nothing" | "colliding-details";
	/** A `tool_result` handler. */
	readonly onToolResult?: Parameters<Parameters<ExtensionFactory>[0]["on"]>[1];
	/** A second background subagent that finishes with the first, whose result no tool hands the model. */
	readonly unwaited?: true;
	/** The tool's result is too large for the model, which gets a pointer to it instead. */
	readonly oversized?: true;
}

/**
 * A session with a background subagent and an extension tool that waits for it and returns its result, as
 * `subagent wait` does. The model calls the tool, then answers; the subagent's notice comes in while the answer streams.
 */
async function waitingChat(options: ChatOptions = {}) {
	let harness: Harness | undefined;
	let taskId: TaskId | undefined;
	const gate = Promise.withResolvers<TaskResult>();
	const unwaitedGate = Promise.withResolvers<TaskResult>();
	const extension: ExtensionFactory = (atomic) => {
		atomic.registerTool({
			name: "wait_for_subagent",
			label: "Wait for subagent",
			description: "Waits for the subagent and returns its result",
			parameters: Type.Object({}),
			...(options.oversized ? { maxResultSizeChars: 10 } : {}),
			execute: async () => {
				const host = harness!.session.getAgentTaskHost();
				const waited = host.waitForTask(taskId!);
				gate.resolve({ kind: "failed", code: "fixture", message: "done" });
				unwaitedGate.resolve({ kind: "failed", code: "fixture", message: "other done" });
				const observed = await waited;
				assert.ok(observed.ok && observed.value.kind === "settled");
				const content = [{ type: "text" as const, text: "The subagent found three color levels." }];
				switch (options.result ?? "hands-the-result") {
					case "hands-the-result":
						return { content, details: {}, [RETURNED_SETTLEMENTS]: [taskId] };
					case "names-nothing":
						return { content, details: {} };
					case "colliding-details":
						// Details that look like a settled subagent response, from a tool that is not the subagent tool.
						return {
							content,
							details: {
								taskResponse: { kind: "admitted", observation: { kind: "settled", taskId } },
								slots: 1,
							},
						};
				}
			},
		});
		if (options.onToolResult) atomic.on("tool_result", options.onToolResult);
	};
	harness = await createHarness({ extensionFactories: [extension] });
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
	if (options.unwaited) {
		const other = await host.startAgentTask(
			{ kind: "agent", agent: "codebase-analyzer", task: "list the terminals" },
			"other" as OperationId,
			() => ({ result: unwaitedGate.promise, cleanup: Promise.resolve({ kind: "reaped" as const }) }),
		);
		assert.ok(other.ok);
		await host.observeAgentLaunch(other.value.taskId, { kind: "background" });
	}
	// The notice is saved only once the answer streams: the wait returned the result first, as it often does.
	const answering = Promise.withResolvers<void>();
	const noticeSaved = Promise.withResolvers<void>();
	const manager = harness.sessionManager;
	const appendCustomEntries = manager.appendCustomEntries.bind(manager);
	admissions.length = 0;
	const session = harness.session;
	const sendCustomMessages = session.sendCustomMessages.bind(session);
	session.sendCustomMessages = (messages, sendOptions) => {
		admissions.push(messages.filter((message) => message.customType === TASK_COMPLETION_MESSAGE_TYPE).length);
		return sendCustomMessages(messages, sendOptions);
	};
	const sendCustomMessage = session.sendCustomMessage.bind(session);
	session.sendCustomMessage = (message, sendOptions) => {
		if (message.customType === TASK_COMPLETION_MESSAGE_TYPE) admissions.push(1);
		return sendCustomMessage(message, sendOptions);
	};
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

/** How many completion notices each admission of the last chat carried, in order. */
const admissions: number[] = [];

/** Ask, then let the notice be delivered; how many model requests the run made. */
async function modelRequests(options: ChatOptions = {}): Promise<number> {
	const harness = await waitingChat(options);
	await harness.session.prompt("How does chalk pick colors?");
	await vi.waitFor(
		() =>
			assert.ok(
				harness.sessionManager
					.getEntries()
					.some((entry) => entry.type === "custom" && entry.customType === "task-completion-ack"),
			),
		{ timeout: 10_000 },
	);
	await harness.session.agent.waitForIdle();
	return harness.faux.state.callCount;
}

describe("a subagent's completion notice after a tool returned its result (#7177)", () => {
	test("does not start another turn when the tool handed the model the result (#7177)", async () => {
		assert.equal(await modelRequests(), 2, "no turn starts for the notice");
	});

	test("does not start another turn when a tool_result handler changed only the details (#7177)", async () => {
		assert.equal(
			await modelRequests({ onToolResult: (event) => ({ details: { ...(event.details as object), seen: true } }) }),
			2,
		);
	});

	test("starts a turn when a notice that comes with it is of a result the model never got (#7177)", async () => {
		// The waited subagent's notice and the other one's are admitted together after the wait returned the first: one
		// write saves both intents, and that one admission starts a turn because of the other subagent's notice.
		const requests = await modelRequests({ unwaited: true });
		assert.deepEqual(admissions, [2], "both notices are admitted together");
		assert.ok(requests > 2, "the other subagent's notice starts a turn");
	});

	test("takes from a tool result only the task ids it names (#7177)", () => {
		assert.deepEqual(returnedSettlementsOf({ [RETURNED_SETTLEMENTS]: ["task-1-0-1", 7, null, "task-1-0-2"] }), [
			"task-1-0-1",
			"task-1-0-2",
		]);
		assert.deepEqual(returnedSettlementsOf({ [RETURNED_SETTLEMENTS]: "task-1-0-1" }), []);
		assert.deepEqual(returnedSettlementsOf({ details: { taskId: "task-1-0-1" } }), []);
	});

	test("forgets the returned settlement once its notice arrived (#7177)", async () => {
		const harness = await waitingChat();
		await harness.session.prompt("How does chalk pick colors?");
		const acknowledged = () =>
			harness.sessionManager
				.getEntries()
				.find((entry) => entry.type === "custom" && entry.customType === "task-completion-ack");
		await vi.waitFor(() => assert.ok(acknowledged()), { timeout: 10_000 });
		await harness.session.agent.waitForIdle();
		const ack = acknowledged();
		const completionId = ack?.type === "custom" ? (ack.data as { completionId: string }).completionId : "";
		assert.equal(harness.session.getAgentTaskHost().settlementReturned(completionId), false);
	});

	test("starts its turn when the model never got the result (#7177)", async () => {
		assert.equal(await modelRequests({ result: "names-nothing" }), 3, "a result that names no settlement");
		assert.equal(
			await modelRequests({ result: "colliding-details" }),
			3,
			"details that only look like a settled subagent response",
		);
		assert.equal(
			await modelRequests({ onToolResult: () => ({ content: [{ type: "text", text: "Hidden." }] }) }),
			3,
			"a tool_result handler replaced what the model receives",
		);
		assert.equal(await modelRequests({ oversized: true }), 3, "the result was too large and the model got a pointer");
	});

	test("print mode prints the answer, not a reply to the notice (#7177)", async () => {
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

	test("a wait that returns a result whose notice the session already has leaves nothing to remember for it (#7177)", async () => {
		let harness: Harness | undefined;
		let taskId: TaskId | undefined;
		const extension: ExtensionFactory = (atomic) => {
			atomic.registerTool({
				name: "wait_for_subagent",
				label: "Wait for subagent",
				description: "Waits for the subagent and returns its result",
				parameters: Type.Object({}),
				execute: async () => {
					const observed = await harness!.session.getAgentTaskHost().waitForTask(taskId!);
					assert.ok(observed.ok && observed.value.kind === "settled");
					const content = [{ type: "text" as const, text: "The subagent found three color levels." }];
					return { content, details: {}, [RETURNED_SETTLEMENTS]: [taskId] };
				},
			});
		};
		harness = await createHarness({ extensionFactories: [extension] });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("The subagent found three color levels.")]);
		const host = harness.session.getAgentTaskHost();
		const started = await host.startAgentTask(
			{ kind: "agent", agent: "codebase-analyzer", task: "explain colors" },
			"analyze" as OperationId,
			() => ({
				result: Promise.resolve({ kind: "failed", code: "fixture", message: "done" } as TaskResult),
				cleanup: Promise.resolve({ kind: "reaped" as const }),
			}),
		);
		assert.ok(started.ok);
		taskId = started.value.taskId;
		await host.observeAgentLaunch(taskId, { kind: "background" });
		// The subagent finishes, and its notice reaches the session, before the model asks for its result.
		const acknowledged = () =>
			harness!.sessionManager
				.getEntries()
				.find((entry) => entry.type === "custom" && entry.customType === "task-completion-ack");
		await vi.waitFor(() => assert.ok(acknowledged()), { timeout: 10_000 });
		await harness.session.agent.waitForIdle();
		const ack = acknowledged();
		const completionId = ack?.type === "custom" ? (ack.data as { completionId: string }).completionId : "";
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait_for_subagent", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("Chalk picks a color level from the terminal."),
		]);
		await harness.session.prompt("How does chalk pick colors?");
		await harness.session.agent.waitForIdle();

		assert.equal(harness.faux.state.callCount, 3, "the notice's turn, then the question's two requests");
		assert.equal(host.settlementReturned(completionId), false);
	});
});
