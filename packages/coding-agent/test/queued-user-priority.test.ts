import assert from "node:assert/strict";
import type { AgentTool } from "@bastani/atomic-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, test } from "vitest";
import { createHarness, getMessageText, type Harness } from "./suite/harness.ts";

const BACKGROUND_BACKLOG = 200;

function heldTool(): { tool: AgentTool; entered: Promise<void>; release: () => void } {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		tool: {
			name: "ask",
			label: "Ask",
			description: "Waits for an answer, as ask_user_question does",
			parameters: Type.Object({}),
			execute: async () => {
				entered.resolve();
				await released.promise;
				return { content: [{ type: "text", text: "answered" }], details: {} };
			},
		},
		entered: entered.promise,
		release: () => released.resolve(),
	};
}

const harnesses: Harness[] = [];
afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()?.cleanup();
});

test("the user's queued steer and follow-up go ahead of a backlog of background notices queued while a tool waits", async () => {
	const ask = heldTool();
	const harness = await createHarness({ tools: [ask.tool] });
	harnesses.push(harness);
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("ask", {})], { stopReason: "toolUse" }),
		...Array.from({ length: BACKGROUND_BACKLOG + 2 }, () => fauxAssistantMessage("ok")),
	]);
	const run = harness.session.prompt("start");
	await ask.entered;

	for (let index = 0; index < BACKGROUND_BACKLOG; index++) {
		await harness.session.sendCustomMessage(
			{ customType: "notice", content: `notice ${index}`, display: false },
			{ deliverAs: "steer" },
		);
	}
	await harness.session.prompt("user steer", { streamingBehavior: "steer" });
	await harness.session.prompt("user follow-up", { streamingBehavior: "followUp" });
	ask.release();
	await run;

	const delivered = harness
		.eventsOfType("message_start")
		.map((event) => event.message)
		.filter((message) => message.role === "user" || message.role === "custom")
		.map(getMessageText)
		.filter((text) => text !== "start");
	assert.deepEqual(delivered.slice(0, 3), ["user steer", "user follow-up", "notice 0"]);
	assert.deepEqual(
		delivered,
		["user steer", "user follow-up", ...Array.from({ length: BACKGROUND_BACKLOG }, (_, index) => `notice ${index}`)],
		"every notice is still delivered once, in the order it was sent",
	);
});
