import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { test } from "vitest";
import { createCodemodeExtension } from "../../packages/coding-agent/src/extensions/codemode/index.js";
import { createHarness, getMessageText } from "../../packages/coding-agent/test/suite/harness.js";
import { CONTACT_SUPERVISOR_TOOL_DESCRIPTION } from "../../packages/intercom/tool-metadata.js";
import { resolveIntercomBridge } from "../../packages/subagents/src/intercom/intercom-bridge.js";

// The fix the error names, which the guidance must name too.
const DIRECT_CALL = "call it directly as a tool";

test("a script that calls contact_supervisor is told to call it directly as a tool, as its guidance says", async () => {
	const h = await createHarness({
		extensionFactories: [
			createCodemodeExtension(),
			(atomic) => {
				atomic.registerTool({
					name: "contact_supervisor",
					label: "Contact supervisor",
					exposure: "model-only",
					description: CONTACT_SUPERVISOR_TOOL_DESCRIPTION,
					parameters: Type.Object({ reason: Type.String(), message: Type.String() }),
					async execute() {
						return { content: [{ type: "text", text: "answered" }], details: {} };
					},
				});
			},
		],
		initialActiveToolNames: ["codemode", "contact_supervisor"],
	});
	try {
		h.setResponses([
			fauxAssistantMessage(
				fauxToolCall("codemode", {
					code: `return await tools.contact_supervisor({ reason: "need_decision", message: "Which one?" })`,
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Ask the supervisor from a script");
		const result = h.session.messages.findLast((m) => m.role === "toolResult" && m.toolName === "codemode");
		assert(result?.role === "toolResult" && result.isError, getMessageText(result));
		assert.ok(
			getMessageText(result).includes(`contact_supervisor can't be called from a script; ${DIRECT_CALL}.`),
			getMessageText(result),
		);
	} finally {
		await h.cleanup();
	}

	const bridge = await resolveIntercomBridge({
		config: undefined,
		context: "fresh",
		orchestratorTarget: "parent",
		cwd: process.cwd(),
	});
	for (const [surface, text] of [
		["contact_supervisor description", CONTACT_SUPERVISOR_TOOL_DESCRIPTION],
		["subagent bridge instruction", bridge.instruction],
	] as const)
		assert.ok(text.includes(DIRECT_CALL) && text.includes("never from a codemode script"), `${surface}: ${text}`);
});
