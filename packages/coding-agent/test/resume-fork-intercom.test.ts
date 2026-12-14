import assert from "node:assert/strict";
import { getCurrentTools, type Message } from "@bastani/atomic-ai";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { onTestFinished, test } from "vitest";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { createHarness } from "./suite/harness.js";
import { createTestResourceLoader } from "./utilities.js";

test.each([true, false])("a resumed fork respects Intercom enabled=%s for supervisor (#8194)", async (enabled) => {
	const harness = await createHarness();
	onTestFinished(harness.cleanup);
	const manager = SessionManager.inMemory(harness.tempDir);
	const parent = manager.getSessionId();
	const legacy = "contact_supervisor";
	const toolsAdded = [
		{
			name: "intercom",
			description: "Old Intercom",
			parameters: Type.Object({ action: Type.String({ enum: ["list", "send"] }) }),
		},
		{ name: legacy, description: legacy, parameters: Type.Object({}) },
		{
			name: "intercom",
			description: "Later schema",
			parameters: Type.Object({ action: Type.String({ enum: ["list"] }) }),
		},
	];
	await manager.appendMessage({ role: "system", content: "parent", toolsAdded, timestamp: 1 });
	await manager.appendMessage(
		fauxAssistantMessage(fauxToolCall(legacy, {}, { id: "old-call" }), { stopReason: "toolUse" }),
	);
	await manager.appendMessage({
		role: "toolResult",
		toolCallId: "old-call",
		toolName: legacy,
		content: [{ type: "text", text: "answered" }],
		isError: false,
		timestamp: 2,
	});
	await manager.createBranchedSession(manager.getLeafId()!);
	const reopened = await SessionManager.open(manager.getSessionStore(), manager.getSessionId(), manager.getCwd());
	const { session } = await createAgentSession({
		cwd: harness.tempDir,
		agentDir: harness.tempDir,
		model: harness.getModel(),
		modelRuntime: harness.session.modelRuntime,
		settingsManager: harness.settingsManager,
		sessionManager: reopened,
		resourceLoader: createTestResourceLoader(),
		builtins: { subagents: false, mcp: false, "web-access": false },
		tools: enabled ? ["intercom"] : ["read"],
		systemPromptTransform: (text) => text,
		systemPromptSections: {
			key: "child",
			transform: (sections) => sections,
			fork: { sessionId: parent, note: () => "fork note" },
		},
	});
	onTestFinished(() => session.dispose());
	let messages: Message[] = [];
	harness.setResponses([
		(context) => {
			messages = context.messages;
			return fauxAssistantMessage("done");
		},
	]);
	await session.prompt("continue");
	assert.equal(session.getCallableToolNames().includes("intercom"), enabled);
	assert.ok(messages.some((message) => message.role === "system" && message.content === "fork note"));
	const call = messages.find((message) => message.role === "assistant");
	assert.ok(call?.content.some((part) => part.type === "toolCall" && part.name === legacy && part.id === "old-call"));
	assert.ok(messages.some((message) => message.role === "toolResult" && message.toolName === legacy));
	const tools = getCurrentTools(messages);
	assert.ok(!tools.some((tool) => tool.name === legacy));
	const intercom = tools.find((tool) => tool.name === "intercom");
	const parameters = intercom?.parameters as { properties: { action: { enum: string[] } } } | undefined;
	assert.equal(parameters?.properties.action.enum.includes("supervisor") ?? false, enabled);
	const original = reopened.getBranch().find((entry) => entry.type === "message");
	assert.ok(original?.type === "message" && original.message.role === "system");
	assert.deepEqual(original.message.toolsAdded, toolsAdded);
});
