import assert from "node:assert/strict";
import { join } from "node:path";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { test, vi } from "vitest";
import { createHarness, getMessageText } from "../../packages/coding-agent/test/suite/harness.js";
import subagents from "../../packages/subagents/src/extension/index.js";
import { readSubagentChildRecords } from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import { writeFileEnsuringDir } from "../helpers/runtime.js";

const HEARTBEAT_MS = 60_000;
const call = (args: Record<string, string | number>) =>
	fauxAssistantMessage(fauxToolCall("subagent", { ...args, wait: { kind: "background" } }), { stopReason: "toolUse" });

test("a fresh sibling with sub* resumes a child by exact ID and owns the next task and completion (#8196)", async () => {
	const h = await createHarness({
		extensionFactories: [subagents],
		initialActiveToolNames: ["subagent"],
		childSessions: { builtins: { subagents: true, intercom: false, mcp: false, "web-access": false } },
	});
	const notices = () =>
		h.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom_message" && entry.customType === "task-completion" ? [String(entry.content)] : [],
			);
	const records = () => readSubagentChildRecords(h.sessionManager.getEntries(), h.sessionManager.getSessionId());
	let childId = "";
	const results: string[] = [];
	const release = Promise.withResolvers<void>();
	let resumed = false;
	let oldStatus = "";
	let heartbeat = "";
	try {
		for (const [name, tools] of [
			["coordinator", "sub*"],
			["leaf", "read"],
		]) {
			await writeFileEnsuringDir(
				join(h.tempDir, ".atomic", "agents", `${name}.md`),
				`---\nname: ${name}\ndescription: ${name}\ntools: ${tools}\n---\n\nDo the task.\n`,
			);
		}
		await h.sessionManager.pinSubagentMaxDepth(3);
		await h.session.bindExtensions({ mode: "print" });
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"], shouldAdvanceTime: true });
		const respond: FauxResponseFactory = async ({ messages }) => {
			const task = getMessageText(messages.find((message) => message.role === "user"));
			const last = messages.at(-1);
			const text = getMessageText(last);
			if (task.startsWith("First task")) {
				if (!text.includes("Continue leaf")) return fauxAssistantMessage("LEAF-FIRST");
				resumed = true;
				await release.promise;
				return fauxAssistantMessage("LEAF-SECOND");
			}
			if (task.startsWith("Coordinate")) {
				if (text.includes("Task heartbeat")) {
					heartbeat = text;
					return fauxAssistantMessage("Still waiting");
				}
				if (last?.role === "toolResult") {
					results.push(text);
					return fauxAssistantMessage(results.length === 1 ? "Waiting" : "Coordinator done");
				}
				if (text.includes("LEAF-SECOND")) return call({ action: "status", id: childId });
				return call({ action: "resume", id: childId, message: "Continue leaf" });
			}
			if (text === "Check former child") return call({ action: "status", id: childId });
			if (last?.role === "toolResult" && resumed) oldStatus = text;
			if (text.includes("LEAF-FIRST")) {
				childId = [...records().keys()][0]!;
				return call({ agent: "coordinator", task: "Coordinate", context: "fresh", heartbeatMs: 0 });
			}
			return fauxAssistantMessage("Root done");
		};
		h.setResponses([
			call({ agent: "leaf", task: "First task", context: "fresh", heartbeatMs: HEARTBEAT_MS }),
			...Array.from({ length: 20 }, () => respond),
		]);
		await h.session.prompt("Start");
		await vi.waitFor(() => assert.ok(resumed && results.length, JSON.stringify(results)), { timeout: 8000 });
		await h.session.prompt("Check former child");
		assert.match(oldStatus, /transferred/);
		assert.doesNotMatch(oldStatus, /Depth: 2|Status: running/);
		await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
		await vi.waitFor(() => assert.match(heartbeat, /agent leaf/));
		release.resolve();
		await vi.waitFor(() => assert.ok(notices().length >= 2, JSON.stringify({ results, notices: notices() })), {
			timeout: 8000,
		});
		assert.match(notices()[1]!, /Coordinator done/, JSON.stringify(results));
		assert.match(results[1]!, /leaf, completed/);
		assert.doesNotMatch(JSON.stringify(h.session.messages), /LEAF-SECOND|Task heartbeat/);
		assert.equal(h.session.getAgentTaskHost().taskRecords().length, 2);
		assert.equal(records().get(childId)?.terminalStatus, "transferred");
	} finally {
		release.resolve();
		vi.useRealTimers();
		await h.cleanup();
	}
});
