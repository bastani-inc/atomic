import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { test, vi } from "vitest";
import { createIncomingMessageSender } from "../../intercom/incoming-message-delivery.js";
import type { AgentSession } from "../src/core/agent-session.js";
import { yieldModelWaitWhileMessagesWait } from "../src/core/tasks/agent-adapter.js";
import type { OperationId, TaskResult } from "../src/core/tasks/contracts.js";
import type { BashToolDetails } from "../src/core/tools/bash.js";
import { createCodemodeExtension } from "../src/extensions/codemode/index.js";
import { shellGate } from "./helpers/shell-gate.js";
import { createHarness, getMessageText } from "./suite/harness.js";

const shell = process.platform === "win32" ? "powershell" : "bash";
const exitSeven = shell === "powershell" ? "Write-Output 'finished'; exit 7" : "printf 'finished'; exit 7";
const LONG_BUDGET_MS = 120_000;
const PROMPT_YIELD_MS = 15_000;

/** The messages the model reads, without the copies kept only for the transcript. */
function modelMessages(session: AgentSession) {
	return session.messages.filter(
		(message) => !("excludeFromContext" in message && message.excludeFromContext === true),
	);
}

function shellTool(session: AgentSession) {
	const registered = session.agent.state.tools.find((item) => item.name === shell);
	assert.ok(registered, `${shell} must be registered on the session`);
	return registered;
}

async function settled<T>(call: Promise<T>, withinMs: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`the call did not return within ${withinMs} ms`)), withinMs);
	});
	try {
		return await Promise.race([call, late]);
	} finally {
		clearTimeout(timer);
	}
}

test("a foreground command with a long budget goes to the background when the user sends a message", async () => {
	const harness = await createHarness({ settings: {}, initialActiveToolNames: [shell] });
	const { session } = harness;
	session.pauseQueuedMessages();
	try {
		const gate = shellGate(shell, exitSeven);
		const call = shellTool(session).execute("long-foreground", {
			command: gate.command,
			wait: { budgetMs: LONG_BUDGET_MS },
			timeout: 60,
		});
		await new Promise((resolve) => setTimeout(resolve, 500));
		await session.steer("Stop and read this");
		const observation = ((await settled(call, PROMPT_YIELD_MS)).details as BashToolDetails).observation;
		assert.equal(observation?.kind, "yielded");
		if (observation?.kind !== "yielded") return;
		assert.equal(observation.reason, "input-needed");
		gate.open();
		const finished = await shellTool(session).execute("settle", { action: "wait", id: observation.taskId });
		assert.equal((finished.details as BashToolDetails).exitCode, 7);
	} finally {
		await session.closeSessionTasks();
		harness.cleanup();
	}
});

test("a foreground command started while a message waits for the next turn goes to the background at once", async () => {
	const harness = await createHarness({ settings: {}, initialActiveToolNames: [shell] });
	const { session } = harness;
	try {
		session.agent.steer({
			role: "user",
			content: [{ type: "text", text: "Read this first" }],
			timestamp: Date.now(),
		});
		const gate = shellGate(shell, exitSeven);
		const call = shellTool(session).execute("late-foreground", {
			command: gate.command,
			wait: { budgetMs: LONG_BUDGET_MS },
			timeout: 60,
		});
		const observation = ((await settled(call, PROMPT_YIELD_MS)).details as BashToolDetails).observation;
		assert.equal(observation?.kind, "yielded");
		if (observation?.kind !== "yielded") return;
		assert.equal(observation.reason, "input-needed");
		session.agent.clearSteeringQueue();
		gate.open();
		const finished = await shellTool(session).execute("settle", { action: "wait", id: observation.taskId });
		assert.equal((finished.details as BashToolDetails).exitCode, 7);
	} finally {
		await session.closeSessionTasks();
		harness.cleanup();
	}
});

const ARRIVALS = [
	"user message",
	"Intercom message",
	"heartbeat",
	"completion notice",
	"message without a turn",
] as const;

test.each(ARRIVALS)("a model's foreground command goes to the background when a %s arrives", async (arrival) => {
	const harness = await createHarness({ settings: {}, initialActiveToolNames: [shell] });
	const { session } = harness;
	const host = session.getAgentTaskHost();
	const long = shellGate(shell, exitSeven);
	const short = shellGate(shell, exitSeven);
	harness.setResponses([
		fauxAssistantMessage(
			fauxToolCall(shell, { command: long.command, wait: { budgetMs: LONG_BUDGET_MS }, timeout: 60 }),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Read the message"),
		fauxAssistantMessage("Read the message"),
	]);
	let earlier: string | undefined;
	if (arrival === "completion notice") {
		const launched = await shellTool(session).execute("earlier", {
			command: short.command,
			wait: { kind: "background" },
		});
		const observation = (launched.details as BashToolDetails).observation;
		assert.equal(observation?.kind, "yielded");
		earlier = observation?.taskId;
	}
	const turn = session.prompt("Run the long command");
	try {
		await vi.waitFor(
			() =>
				assert.ok(
					host
						.taskRecords()
						.some(
							(task) =>
								task.kind === "command" &&
								task.ref.taskId !== earlier &&
								task.execution.kind === "running" &&
								task.observation.kind === "foreground",
						),
				),
			{ timeout: PROMPT_YIELD_MS },
		);
		if (arrival === "user message") await session.steer("Change direction now");
		else if (arrival === "Intercom message") {
			const send = createIncomingMessageSender({
				pi: { sendMessage: (message, options) => session.sendCustomMessage(message, options) },
				currentGeneration: () => 1,
				canDeliver: () => true,
				queueTurnContext() {},
			});
			await send(
				{
					from: { id: "peer", cwd: "/peer", model: "test", pid: 1, startedAt: 1, lastActivity: 1 },
					message: { id: randomUUID(), timestamp: 1, content: { text: "Change direction now" } },
					bodyText: "Change direction now",
				},
				"trigger",
			);
		} else if (arrival === "message without a turn")
			await session.sendCustomMessage(
				{ customType: "test-note", content: "Change direction now", display: true },
				{ triggerTurn: false },
			);
		else if (arrival === "heartbeat")
			await session.sendCustomMessage(
				{ customType: "test-heartbeat", content: "Change direction now", display: true },
				{ triggerTurn: true, deliverAs: "steer", persistWhenStreaming: true },
			);
		else short.open();
		await settled(turn, PROMPT_YIELD_MS);
		const result = session.messages.find((message) => message.role === "toolResult" && message.toolName === shell);
		assert.ok(result && result.role === "toolResult");
		const observation = (result.details as BashToolDetails).observation;
		assert.equal(observation?.kind, "yielded");
		if (observation?.kind !== "yielded") return;
		assert.equal(observation.reason, arrival === "user message" ? "input-needed" : "intercom-coordination");
		if (arrival !== "completion notice")
			assert.equal(
				session.messages.filter(
					(message) =>
						getMessageText(message).includes("Change direction now") &&
						!("excludeFromContext" in message && message.excludeFromContext === true),
				).length,
				1,
			);
		session.pauseQueuedMessages();
		long.open();
		const finished = await shellTool(session).execute("settle", { action: "wait", id: observation.taskId });
		assert.equal((finished.details as BashToolDetails).exitCode, 7);
	} finally {
		session.pauseQueuedMessages();
		long.open();
		short.open();
		await turn.catch(() => {});
		await session.closeSessionTasks();
		harness.cleanup();
	}
});

test("a model's subagent wait started while a message waits for the next turn goes to the background at once; other waits run on", async () => {
	const harness = await createHarness({ settings: {} });
	const { session } = harness;
	const host = session.getAgentTaskHost();
	const result = Promise.withResolvers<TaskResult>();
	try {
		const started = await host.startAgentTask(
			{ kind: "agent", agent: "worker", task: "Keep working" },
			randomUUID() as OperationId,
			() => ({ result: result.promise, cleanup: result.promise.then(() => ({ kind: "reaped" as const })) }),
		);
		assert.ok(started.ok);
		await host.observeAgentLaunch(started.value.taskId, { kind: "background" });
		session.agent.steer({
			role: "user",
			content: [{ type: "text", text: "Read this first" }],
			timestamp: Date.now(),
		});

		const modelWait = await settled(
			host.waitForTask(started.value.taskId, LONG_BUDGET_MS, (wait) => yieldModelWaitWhileMessagesWait(host, wait)),
			PROMPT_YIELD_MS,
		);
		assert.ok(modelWait.ok && modelWait.value.kind === "yielded");
		assert.equal(modelWait.value.reason, "input-needed");

		const SHORT_BUDGET_MS = 300;
		const otherWait = await host.waitForTask(started.value.taskId, SHORT_BUDGET_MS);
		assert.ok(otherWait.ok && otherWait.value.kind === "yielded");
		assert.equal(otherWait.value.reason, "elapsed", "a wait Atomic itself makes is not moved by a waiting message");
	} finally {
		session.agent.clearSteeringQueue();
		result.resolve({ kind: "cancelled", cause: "user" });
		await host.close("session-close");
		harness.cleanup();
	}
});

test("a codemode script goes to the background with the call it awaits when a message arrives, keeps running its calls, and its result arrives once", async () => {
	const harness = await createHarness({
		settings: {},
		extensionFactories: [createCodemodeExtension()],
		initialActiveToolNames: ["codemode", shell],
	});
	const { session } = harness;
	const host = session.getAgentTaskHost();
	const long = shellGate(shell, exitSeven);
	const code = `const run = await tools.${shell}({ command: ${JSON.stringify(long.command)}, wait: { budgetMs: ${LONG_BUDGET_MS} }, timeout: 60 });
const later = await tools.${shell}({ command: ${JSON.stringify(shell === "powershell" ? "Write-Output 'later call ran'" : "printf 'later call ran'")} });
return "script went on: " + JSON.stringify(run) + " then " + JSON.stringify(later);`;
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Read the message"),
		fauxAssistantMessage("Read the notice"),
		fauxAssistantMessage("Read the notice"),
	]);
	const turn = session.prompt("Run the script");
	try {
		await vi.waitFor(
			() =>
				assert.ok(host.taskRecords().some((task) => task.kind === "command" && task.execution.kind === "running")),
			{ timeout: PROMPT_YIELD_MS },
		);
		await session.steer("Change direction now");
		await vi.waitFor(
			() => {
				const result = session.messages.find(
					(message) => message.role === "toolResult" && message.toolName === "codemode",
				);
				assert.ok(result);
				assert.match(getMessageText(result), /continues in the background as codemode-\d+/);
			},
			{ timeout: PROMPT_YIELD_MS },
		);
		const notices = () =>
			modelMessages(session).filter((message) => getMessageText(message).includes("Background codemode script"));
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.equal(notices().length, 0, JSON.stringify(notices().map((m) => getMessageText(m))));
		long.open();
		await vi.waitFor(() => assert.equal(notices().length, 1, JSON.stringify(notices())), {
			timeout: PROMPT_YIELD_MS,
		});
		assert.match(getMessageText(notices()[0]), /script went on: [\s\S]*finished/, "the awaited command's own output");
		assert.match(getMessageText(notices()[0]), /then [\s\S]*later call ran/, "a later call of the script still runs");
		assert.doesNotMatch(getMessageText(notices()[0]), /Script failed|stopped/);
		await settled(turn, PROMPT_YIELD_MS);
	} finally {
		session.pauseQueuedMessages();
		long.open();
		await turn.catch(() => {});
		await session.closeSessionTasks();
		harness.cleanup();
	}
});

test("a later call of the same message runs at once after a codemode script moves to the background, and the script's result arrives once", async () => {
	const harness = await createHarness({
		settings: {},
		extensionFactories: [createCodemodeExtension()],
		initialActiveToolNames: ["codemode", shell],
	});
	const { session } = harness;
	const host = session.getAgentTaskHost();
	const long = shellGate(shell, exitSeven);
	const code = `return "script: " + JSON.stringify(await tools.${shell}({ command: ${JSON.stringify(long.command)}, wait: { budgetMs: ${LONG_BUDGET_MS} }, timeout: 60 }));`;
	const quick = shell === "powershell" ? "Write-Output 'later call ran'" : "printf 'later call ran'";
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("codemode", { code }), fauxToolCall(shell, { command: quick })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("Read the message"),
		fauxAssistantMessage("Read the notice"),
		fauxAssistantMessage("Read the notice"),
	]);
	const turn = session.prompt("Run the script and the command");
	const scriptNotices = () =>
		modelMessages(session).filter((message) => getMessageText(message).includes("Background codemode script"));
	try {
		await vi.waitFor(
			() =>
				assert.ok(host.taskRecords().some((task) => task.kind === "command" && task.execution.kind === "running")),
			{ timeout: PROMPT_YIELD_MS },
		);
		await session.steer("Change direction now");
		await vi.waitFor(
			() =>
				assert.ok(
					modelMessages(session).some((message) => getMessageText(message).includes("later call ran")),
					"the later command ran while the script still runs",
				),
			{ timeout: PROMPT_YIELD_MS },
		);
		assert.equal(scriptNotices().length, 0, "the script still runs");
		long.open();
		await vi.waitFor(() => assert.equal(scriptNotices().length, 1, JSON.stringify(scriptNotices())), {
			timeout: PROMPT_YIELD_MS,
		});
		assert.match(getMessageText(scriptNotices()[0]), /script: [\s\S]*finished/);
		await settled(turn, PROMPT_YIELD_MS);
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.equal(scriptNotices().length, 1, "the script's result arrives once");
	} finally {
		session.pauseQueuedMessages();
		long.open();
		await turn.catch(() => {});
		await session.closeSessionTasks();
		harness.cleanup();
	}
});

test("two codemode scripts with the same call id each move on their own and keep the calls they await", async () => {
	const harness = await createHarness({
		settings: {},
		extensionFactories: [createCodemodeExtension()],
		initialActiveToolNames: ["codemode", shell],
	});
	const { session } = harness;
	const host = session.getAgentTaskHost();
	const [first, second, third] = [
		shellGate(shell, exitSeven),
		shellGate(shell, exitSeven),
		shellGate(shell, exitSeven),
	];
	const awaited = (gate: { command: string }) =>
		`await tools.${shell}({ command: ${JSON.stringify(gate.command)}, wait: { budgetMs: ${LONG_BUDGET_MS} }, timeout: 60 })`;
	const callId = "reused-call-id";
	harness.setResponses([
		fauxAssistantMessage(
			fauxToolCall("codemode", { code: `return "first: " + JSON.stringify(${awaited(first)});` }, { id: callId }),
			{
				stopReason: "toolUse",
			},
		),
		fauxAssistantMessage(
			fauxToolCall(
				"codemode",
				{
					code: `const a = ${awaited(second)};\nconst b = ${awaited(third)};\nreturn "second: " + JSON.stringify(a) + " then " + JSON.stringify(b);`,
				},
				{ id: callId },
			),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Read the message"),
		fauxAssistantMessage("Read the notice"),
		fauxAssistantMessage("Read the notice"),
		fauxAssistantMessage("Read the notice"),
	]);
	const running = () =>
		host.taskRecords().filter((task) => task.kind === "command" && task.execution.kind === "running").length;
	const moved = () =>
		session.messages.filter(
			(message) =>
				message.role === "toolResult" &&
				message.toolName === "codemode" &&
				/continues in the background as codemode-\d+/.test(getMessageText(message)),
		).length;
	const scriptNotices = () =>
		modelMessages(session).filter((message) => getMessageText(message).includes("Background codemode script"));
	const nestedIds: string[] = [];
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "tool_execution_start" && "parentToolCallId" in event && event.parentToolCallId === callId)
			nestedIds.push(event.toolCallId);
	});
	const turn = session.prompt("Run the scripts");
	try {
		await vi.waitFor(() => assert.equal(running(), 1), { timeout: PROMPT_YIELD_MS });
		await session.steer("Change direction now");
		await vi.waitFor(() => assert.equal(moved(), 1), { timeout: PROMPT_YIELD_MS });
		await vi.waitFor(() => assert.equal(running(), 2, "the second script awaits its first command"), {
			timeout: PROMPT_YIELD_MS,
		});
		// The first script ends; its notice moves the second script, whose calls stay its own.
		first.open();
		await vi.waitFor(() => assert.equal(moved(), 2), { timeout: PROMPT_YIELD_MS });
		second.open();
		await vi.waitFor(() => assert.equal(running(), 1, "the second script awaits its next command"), {
			timeout: PROMPT_YIELD_MS,
		});
		await session.steer("Another message");
		await new Promise((resolve) => setTimeout(resolve, 500));
		third.open();
		await vi.waitFor(() => assert.equal(scriptNotices().length, 2, JSON.stringify(scriptNotices())), {
			timeout: PROMPT_YIELD_MS,
		});
		const texts = scriptNotices().map(getMessageText);
		assert.ok(texts.some((text) => /first: [\s\S]*finished/.test(text)));
		assert.ok(
			texts.some((text) => /second: [\s\S]*finished[\s\S]* then [\s\S]*finished/.test(text)),
			`the second script got both of its commands' own output: ${JSON.stringify(texts)}`,
		);
		await settled(turn, PROMPT_YIELD_MS);
		assert.equal(nestedIds.length, 3, JSON.stringify(nestedIds));
		assert.equal(new Set(nestedIds).size, 3, `each nested call has its own id: ${JSON.stringify(nestedIds)}`);
		const records = session.messages.flatMap((message) =>
			message.role === "toolResult" && message.toolName === "codemode"
				? [(message.nestedCalls?.calls ?? []).map((call) => call.id)]
				: [],
		);
		assert.deepEqual(records, [[nestedIds[0]], [nestedIds[1]]], "each result records the calls its own script made");
	} finally {
		unsubscribe();
		session.pauseQueuedMessages();
		for (const gate of [first, second, third]) gate.open();
		await turn.catch(() => {});
		await session.closeSessionTasks();
		harness.cleanup();
	}
});
