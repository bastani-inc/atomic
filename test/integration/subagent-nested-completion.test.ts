import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { test, vi } from "vitest";
import { loadExtensionModule } from "../../packages/coding-agent/src/core/extensions/loader-virtual-modules.js";
import { taskTranscriptSource } from "../../packages/coding-agent/src/core/tasks/supervisor.js";
import { createHarness, getMessageText } from "../../packages/coding-agent/test/suite/harness.js";
import subagents from "../../packages/subagents/src/extension/index.js";
import { writeFileEnsuringDir } from "../helpers/runtime.js";

const HEARTBEAT_MS = 60_000;
const launch = (agent: string, task: string, heartbeatMs = 0) =>
	fauxAssistantMessage(
		fauxToolCall("subagent", { agent, task, heartbeatMs, context: "fresh", wait: { kind: "background" } }),
		{
			stopReason: "toolUse",
		},
	);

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
