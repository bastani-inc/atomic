import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { test } from "vitest";
import { markTrustedMandatoryRuntimeExtension } from "../../packages/coding-agent/src/core/mandatory-runtime-tools.js";
import { createCodemodeExtension } from "../../packages/coding-agent/src/extensions/codemode/index.js";
import { createHarness, getMessageText } from "../../packages/coding-agent/test/suite/harness.js";
import { createTestExtensionsResult, createTestResourceLoader } from "../../packages/coding-agent/test/utilities.js";
import intercom from "../../packages/intercom/index.js";
import { INTERCOM_TOOL_DESCRIPTION } from "../../packages/intercom/tool-metadata.js";
import { resolveIntercomBridge } from "../../packages/subagents/src/intercom/intercom-bridge.js";

test("a script that requests a supervisor decision is told to call Intercom directly, as its guidance says", async () => {
	const extensionsResult = await createTestExtensionsResult([createCodemodeExtension(), intercom]);
	markTrustedMandatoryRuntimeExtension(extensionsResult.extensions[1]!);
	const h = await createHarness({
		resourceLoader: createTestResourceLoader({ extensionsResult }),
		initialActiveToolNames: ["codemode", "intercom"],
	});
	try {
		h.setResponses([
			fauxAssistantMessage(
				fauxToolCall("codemode", {
					code: `return await tools.intercom({ action: "supervisor", reason: "need_decision", message: "Which one?" })`,
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Ask the supervisor from a script");
		const result = h.session.messages.findLast((m) => m.role === "toolResult" && m.toolName === "codemode");
		assert(result?.role === "toolResult" && result.isError, getMessageText(result));
		assert.match(getMessageText(result), /intercom "supervisor" is model-only: call the intercom tool directly/);
	} finally {
		await h.cleanup();
	}

	const bridge = await resolveIntercomBridge({
		config: undefined,
		context: "fork",
		orchestratorTarget: "parent",
		cwd: process.cwd(),
	});
	assert.ok(bridge.active);
	assert.match(bridge.instruction, /intercom\(\{ action: "supervisor", reason: "need_decision"/);
	for (const [surface, text] of [
		["intercom description", INTERCOM_TOOL_DESCRIPTION],
		["subagent bridge instruction", bridge.instruction],
	] as const)
		assert.match(text, /directly, never from a codemode script/, surface);
});
