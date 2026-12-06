import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { test, vi } from "vitest";
import { createCodemodeExtension } from "../../packages/coding-agent/src/extensions/codemode/index.js";
import { createHarness, getMessageText, type Harness } from "../../packages/coding-agent/test/suite/harness.js";
import registerSubagentExtension from "../../packages/subagents/src/extension/index.js";

// Only the child's model turn is held. Admission, owner records and the status projections run normally.
let release = Promise.withResolvers<void>();
vi.mock("../../packages/subagents/src/runs/foreground/execution.js", async (original) => {
	const api = await original<typeof import("../../packages/subagents/src/runs/foreground/execution.js")>();
	const runSync: typeof api.runSync = (cwd, agents, agent, task, options) =>
		api.runSync(cwd, agents, agent, task, {
			...options,
			testSession: { promptGate: release.promise, output: `completed: ${task}` },
		});
	return { ...api, runSync };
});

async function runScript(h: Harness, code: string) {
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Done"),
	]);
	await h.session.prompt("Run the script");
	const message = h.session.messages.findLast((m) => m.role === "toolResult" && m.toolName === "codemode");
	assert(message?.role === "toolResult" && !message.isError, getMessageText(message));
	return JSON.parse(getMessageText(message).split("\n").at(-1)!);
}

async function callDirect(h: Harness, args: Parameters<typeof fauxToolCall>[1], fails = false) {
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("subagent", args), { stopReason: "toolUse" }),
		fauxAssistantMessage("Done"),
	]);
	await h.session.prompt("Call the subagent tool");
	const message = h.session.messages.findLast((m) => m.role === "toolResult" && m.toolName === "subagent");
	assert(message?.role === "toolResult" && message.isError === fails, getMessageText(message));
	return getMessageText(message);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("a group: true batch reports the one auto-generated group its children joined, at launch and in status", async () => {
	release = Promise.withResolvers<void>();
	const h = await createHarness({
		extensionFactories: [createCodemodeExtension(), registerSubagentExtension],
		initialActiveToolNames: ["codemode", "subagent"],
	});
	try {
		const { tasks } = await runScript(
			h,
			`return await tools.subagent({group:true, context:'fresh', tasks:[{agent:'worker',task:'one',progress:false},{agent:'worker',task:'two',progress:false}]})`,
		);
		const [one, two] = tasks;
		assert.match(one.intercomGroup, UUID, JSON.stringify(tasks));
		assert.equal(two.intercomGroup, one.intercomGroup, "one parallel set shares one auto-generated group");

		const { children } = await runScript(h, `return await tools.subagent({action:'status'})`);
		assert.deepEqual(
			children.map((child: { childId: string; intercomGroup?: string }) => [child.childId, child.intercomGroup]),
			[
				[one.childId, one.intercomGroup],
				[two.childId, one.intercomGroup],
			],
		);

		const direct = await callDirect(h, { action: "status", id: one.taskId });
		assert.ok(direct.includes(`"intercomGroup":"${one.intercomGroup}"`), direct);
	} finally {
		release.resolve();
		await h.cleanup();
	}
});

test("a direct launch names its child id and group, and status by that child id names the task it runs as now", async () => {
	release = Promise.withResolvers<void>();
	const h = await createHarness({
		extensionFactories: [registerSubagentExtension],
		initialActiveToolNames: ["subagent"],
	});
	try {
		const agent = "worker";
		const text = await callDirect(h, {
			agent,
			task: "named group",
			group: "reviewers",
			context: "fresh",
			progress: false,
		});
		const launch = JSON.parse(text);
		assert.equal(launch.kind, "admitted", text);
		assert.match(launch.childId, /^[0-9a-f]{8}:0$/, text);
		const [runId] = launch.childId.split(":");
		assert.equal(launch.intercomTarget, `subagent-${agent}-${runId}-1`, text);
		assert.equal(launch.intercomGroup, "reviewers", text);
		const firstTask: string = launch.observation.taskId;

		const starting = await callDirect(h, { action: "status", id: launch.childId });
		assert.ok(
			starting.includes(
				`- childId ${launch.childId} (worker, running) · taskId ${firstTask} · intercomTarget ${launch.intercomTarget} · intercomGroup reviewers`,
			),
			starting,
		);

		await callDirect(h, { action: "pause", id: launch.childId });
		const resumed = await callDirect(h, { action: "resume", id: launch.childId, message: "continue" });
		const [, secondTask] = /as task (task-[\w-]+)/.exec(resumed) ?? [];
		assert.ok(secondTask && secondTask !== firstTask, resumed);

		const current = await callDirect(h, { action: "status", id: launch.childId });
		assert.ok(
			current.includes(
				`- childId ${launch.childId} (worker, running) · taskId ${secondTask} · intercomTarget ${launch.intercomTarget} · intercomGroup reviewers`,
			),
			current,
		);
		assert.ok(!current.includes(`taskId ${firstTask}`), current);

		const unknown = await callDirect(h, { action: "status", id: "0badc0de:0" }, true);
		assert.equal(unknown, "No in-process child found for '0badc0de:0'.");
	} finally {
		release.resolve();
		await h.cleanup();
	}
});
