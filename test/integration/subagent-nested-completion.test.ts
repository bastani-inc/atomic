import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { getKeybindings, setKeybindings, stripTerminalSequences } from "@bastani/atomic-tui";
import { test, vi } from "vitest";
import { heldPromptInput, heldPrompts } from "../../packages/coding-agent/src/core/extensions/held-prompts.js";
import { loadExtensionModule } from "../../packages/coding-agent/src/core/extensions/loader-virtual-modules.js";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.js";
import { panelCounts } from "../../packages/coding-agent/src/core/tasks/agent-panel-rules.js";
import { taskPanelItem } from "../../packages/coding-agent/src/core/tasks/agent-panel-source.js";
import { getOwnerTaskStore } from "../../packages/coding-agent/src/core/tasks/owner-store.js";
import { taskTranscriptSource } from "../../packages/coding-agent/src/core/tasks/supervisor.js";
import { ownerTaskViewSource } from "../../packages/coding-agent/src/core/tasks/task-view-source.js";
import { openLocalAgentViewPort } from "../../packages/coding-agent/src/modes/interactive/agent-view/local-port.js";
import { TaskInspector } from "../../packages/coding-agent/src/modes/interactive/components/task-inspector.js";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import { parseAgentViewStatus } from "../../packages/coding-agent/src/modes/interactive-engine/protocol.js";
import { createHarness, getMessageText } from "../../packages/coding-agent/test/suite/harness.js";
import subagents from "../../packages/subagents/src/extension/index.js";
import { writeFileEnsuringDir } from "../helpers/runtime.js";
import { taskTranscriptEnvironment } from "../helpers/task-transcript-environment.js";

const HEARTBEAT_MS = 60_000;
const launch = (agent: string, task: string, heartbeatMs = 0) =>
	fauxAssistantMessage(
		fauxToolCall("subagent", { agent, task, heartbeatMs, context: "fresh", wait: { kind: "background" } }),
		{
			stopReason: "toolUse",
		},
	);

test.each([2, 3])("the root task routes a question to its depth-%i subagent (#8216)", async (depth) => {
	const h = await createHarness({
		extensionFactories: [subagents],
		initialActiveToolNames: ["subagent", "ask_user_question"],
		childSessions: {
			builtins: { subagents: true, intercom: false, mcp: false, "web-access": false },
			extensionBindings: { humanInput: heldPromptInput },
			noTools: undefined,
		},
	});
	initTheme("dark");
	const previousKeys = getKeybindings();
	const keys = new KeybindingsManager();
	setKeybindings(keys);
	let inspector: TaskInspector | undefined;
	const question = "Which path should the reviewer take?";
	let answer = "";
	let askingSession: string | undefined;
	const prompts = heldPrompts();
	const stop = prompts.subscribe((id) => {
		if (prompts.current(id)?.question === question) askingSession = id;
	});
	try {
		await h.sessionManager.pinSubagentMaxDepth(3);
		for (const name of ["boss", "reviewer"]) {
			await writeFileEnsuringDir(
				join(h.tempDir, ".atomic", "agents", `${name}.md`),
				`---\nname: ${name}\ndescription: ${name}\ntools: subagent, ask_user_question\n---\n\nDo the task.\n`,
			);
		}
		await h.session.bindExtensions({ mode: "print" });
		const respond: FauxResponseFactory = ({ messages }) => {
			const first = messages.find((message) => message.role === "user");
			const task = getMessageText(first);
			const last = messages.at(-1);
			if (task.startsWith("Ask")) {
				if (last?.role === "toolResult") {
					answer = getMessageText(last);
					return fauxAssistantMessage("Reviewer done");
				}
				return fauxAssistantMessage(
					fauxToolCall("ask_user_question", {
						questions: [
							{
								question,
								header: "Path",
								options: [
									{ label: "left", description: "the left path" },
									{ label: "right", description: "the right path" },
								],
							},
						],
					}),
					{ stopReason: "toolUse" },
				);
			}
			if (last === first && task.startsWith("Delegate"))
				return depth === 3 && task.startsWith("Delegate first")
					? launch("boss", "Delegate again")
					: launch("reviewer", "Ask");
			return fauxAssistantMessage("Done");
		};
		h.setResponses([launch("boss", "Delegate first"), ...Array.from({ length: 20 }, () => respond)]);
		await h.session.prompt("Start");
		const store = getOwnerTaskStore(h.session);
		assert.ok(store);
		await vi.waitFor(() => assert.ok(askingSession, answer), { timeout: 8000 });
		store.drain();
		const [boss] = store.agentTasks;
		assert.ok(boss);
		const row = taskPanelItem(boss);
		assert.equal(row.question, question);
		assert.equal(panelCounts([row]).needsInput, 1);
		assert.ok(boss.attention.kind === "input-needed");
		const { route } = boss.attention;
		assert.equal(route.sessionId, askingSession);
		inspector = new TaskInspector(
			store,
			() => {},
			() => {},
			undefined,
			() => taskTranscriptEnvironment({ keybindings: keys }),
		);
		const screen = () => stripTerminalSequences(inspector!.renderViewport(100, 32).join("\n"));
		assert.match(screen(), /Needs input/);
		inspector.handleInput("\r");
		assert.match(screen(), /^Transcript/);
		assert.match(screen(), /Which path should the reviewer take\?/);
		inspector.handleInput("\x1b[B");
		inspector.handleInput("\r");
		assert.equal(prompts.isCurrent(route), false);
		await vi.waitFor(() => assert.match(answer, /right/), { timeout: 8000 });
		store.drain();
		assert.equal(store.agentTasks[0]?.attention.kind, "none");
	} finally {
		inspector?.dispose();
		setKeybindings(previousKeys);
		stop();
		await h.cleanup();
	}
});

test("a reopened subagent reports its own usage across the engine after settlement (#8218)", async () => {
	const h = await createHarness({
		extensionFactories: [subagents],
		initialActiveToolNames: ["subagent"],
		childSessions: {
			builtins: { subagents: true, intercom: false, mcp: false, "web-access": false },
			noTools: undefined,
		},
	});
	const release = Promise.withResolvers<void>();
	initTheme("dark");
	const previousKeys = getKeybindings();
	const keys = new KeybindingsManager();
	setKeybindings(keys);
	try {
		await writeFileEnsuringDir(
			join(h.tempDir, ".atomic", "agents", "inspector.md"),
			"---\nname: inspector\ndescription: inspector\ntools: read\n---\n\nDo the task.\n",
		);
		await h.session.bindExtensions({ mode: "print" });
		let started = false;
		const respond: FauxResponseFactory = async ({ messages }) => {
			if (getMessageText(messages.find((m) => m.role === "user")).startsWith("Inspect usage")) {
				started = true;
				await release.promise;
				return fauxAssistantMessage("Usage recorded");
			}
			return fauxAssistantMessage("Main");
		};
		h.setResponses([launch("inspector", "Inspect usage"), ...Array.from({ length: 8 }, () => respond)]);
		await h.session.prompt("Start");
		await vi.waitFor(() => assert.ok(started), { timeout: 15000 });
		const store = getOwnerTaskStore(h.session);
		assert.ok(store);
		store.drain();
		const taskId = store.agentTasks[0]!.ref.taskId;
		const source = ownerTaskViewSource(store);
		const readUsage = async () => {
			const port = await openLocalAgentViewPort({
				source,
				taskId,
				env: taskTranscriptEnvironment({ keybindings: keys }),
				requestRender: () => {},
			});
			assert.ok(port);
			const close = port.retain();
			try {
				return parseAgentViewStatus(JSON.parse(JSON.stringify(port.status())))?.usage;
			} finally {
				close();
			}
		};
		const live = await readUsage();
		assert.ok(live && live.contextWindow > 0);
		release.resolve();
		await vi.waitFor(
			() => {
				store.drain();
				assert.equal(store.agentTasks[0]?.execution.kind, "settled");
				assert.equal(source.followTaskTranscript(taskId)?.session?.chatSession, undefined);
			},
			{ timeout: 15000 },
		);
		const archived = await readUsage();
		assert.ok(archived);
		assert.equal(archived.contextWindow, live.contextWindow);
		assert.ok(archived.output > live.output);
	} finally {
		release.resolve();
		setKeybindings(previousKeys);
		await h.cleanup();
	}
});

test("an idle subagent receives its own child's completion, checks status and resumes it without notifying the root", async () => {
	const h = await createHarness({
		extensionFactories: [subagents],
		initialActiveToolNames: ["subagent"],
		childSessions: { builtins: { subagents: true, intercom: false, mcp: false, "web-access": false } },
	});
	const release = Promise.withResolvers<void>();
	const middleResults: string[] = [];
	let heartbeat = "";
	let leafStarted = false;
	const rootNotices = () =>
		h.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom_message" && entry.customType === "task-completion" ? [String(entry.content)] : [],
			);
	try {
		await h.sessionManager.pinSubagentMaxDepth(3);
		for (const [name, tools] of [
			["coordinator", "subagent"],
			["leaf", "read"],
		]) {
			await writeFileEnsuringDir(
				join(h.tempDir, ".atomic", "agents", `${name}.md`),
				`---\nname: ${name}\ndescription: ${name}\ntools: ${tools}\n---\n\nDo the task.\n`,
			);
		}
		// Warm the coordinator's transpile cache before the idle wait races its first tool call.
		await loadExtensionModule(fileURLToPath(import.meta.resolve("@bastani/subagents")), undefined, h.tempDir);
		await h.session.bindExtensions({ mode: "print" });
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"], shouldAdvanceTime: true });
		const respond: FauxResponseFactory = async ({ messages }) => {
			const task = getMessageText(messages.find((message) => message.role === "user"));
			const last = messages.at(-1);
			const text = getMessageText(last);
			if (task.startsWith("Inspect leaf")) {
				leafStarted = true;
				await release.promise;
				return fauxAssistantMessage(text.includes("Continue leaf") ? "LEAF-SECOND" : "LEAF-FIRST");
			}
			if (!task.startsWith("Coordinate")) return fauxAssistantMessage("Root done");
			if (text.includes("Task heartbeat")) {
				heartbeat = text;
				return fauxAssistantMessage("Still waiting");
			}
			if (last?.role === "toolResult") {
				middleResults.push(text);
				const child = /resume it with .*id: "([^"]+)"/.exec(text)?.[1];
				if (child)
					return fauxAssistantMessage(
						fauxToolCall("subagent", {
							action: "resume",
							id: child,
							message: "Continue leaf",
							wait: { kind: "background" },
						}),
						{ stopReason: "toolUse" },
					);
				return fauxAssistantMessage("Waiting for leaf");
			}
			if (text.includes("LEAF-SECOND")) return fauxAssistantMessage("Coordinator done");
			if (text.includes("LEAF-FIRST")) {
				const taskId = /Task: (\S+)/.exec(text)?.[1];
				assert.ok(taskId, text);
				return fauxAssistantMessage(fauxToolCall("subagent", { action: "status", id: taskId }), {
					stopReason: "toolUse",
				});
			}
			return launch("leaf", "Inspect leaf", HEARTBEAT_MS);
		};
		h.setResponses([launch("coordinator", "Coordinate"), ...Array.from({ length: 20 }, () => respond)]);
		await h.session.prompt("Start");
		const host = h.session.getAgentTaskHost();
		const task = host.taskRecords()[0];
		assert.ok(task, JSON.stringify(h.session.messages));
		const lease = host.resolveTask(task.ref.taskId);
		assert.ok(lease.ok);
		await vi.waitFor(
			() => {
				const source = taskTranscriptSource(lease.value);
				assert.ok(
					source.ok && leafStarted && middleResults.length && source.value.session.isRunning?.() === false,
					JSON.stringify({ middleResults, notices: rootNotices() }),
				);
			},
			{ timeout: 8000 },
		);
		assert.match(middleResults[0]!, /admitted/);
		await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
		await vi.waitFor(() => assert.match(heartbeat, /Inspect leaf/));
		release.resolve();
		await vi.waitFor(() => assert.ok(rootNotices().length, JSON.stringify(middleResults)), { timeout: 8000 });
		assert.match(rootNotices()[0]!, /Coordinator done/, JSON.stringify(middleResults));
		assert.equal(rootNotices().length, 1);
		assert.doesNotMatch(JSON.stringify(h.session.messages), /LEAF-FIRST|LEAF-SECOND|Task heartbeat/);
		assert.equal(host.taskRecords().length, 1);
	} finally {
		release.resolve();
		vi.useRealTimers();
		await h.cleanup();
	}
});
