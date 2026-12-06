/**
 * Messages a busy main session held 30 seconds reach it at its next step, as task completion notices do. A session that
 * keeps taking steering, as one answering notices from many subagents does, never stops: a follow-up would wait for a
 * stop that never comes, and the messages were saved but never read (D3).
 */
import assert from "node:assert/strict";
import type { AgentTool } from "@bastani/atomic-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { test } from "vitest";
import { createHarness } from "../../packages/coding-agent/test/suite/harness.ts";
import { busySessionDeliveryOptions } from "../../packages/intercom/inbound-idle-queue.js";
import { buildIncomingCustomMessage } from "../../packages/intercom/incoming-message-delivery.js";
import type { InboundMessageEntry } from "../../packages/intercom/intercom-utils.js";

const step: AgentTool = {
	name: "step",
	label: "Step",
	description: "One step of the work",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: "stepped" }], details: {} }),
};

const held: InboundMessageEntry = {
	from: {
		id: "child-1",
		name: "subagent-scout-ab12cd34-1",
		cwd: "/repo",
		model: "test",
		pid: 1,
		startedAt: 1,
		lastActivity: 1,
	},
	message: { id: "held-1", timestamp: 1, content: { text: "HELD-PROGRESS-UPDATE" } },
	bodyText: "HELD-PROGRESS-UPDATE",
};

test("a session that keeps taking steering reads a held Intercom batch at its next step, not after it stops (D3)", async () => {
	const harness = await createHarness({ tools: [step] });
	try {
		const steps = 8;
		const heldAt = 2;
		const requests: string[] = [];
		harness.setResponses(
			Array.from({ length: steps + 2 }, (_, index) => async (context: { messages: unknown[] }) => {
				requests.push(JSON.stringify(context.messages));
				if (index >= steps) return fauxAssistantMessage("done");
				// A notice for this session arrives at every step, so it keeps taking steering and never stops.
				await harness.session.steer(`notice ${index}`);
				if (index === heldAt)
					await harness.session.sendCustomMessages(
						[buildIncomingCustomMessage(held)],
						busySessionDeliveryOptions([held]),
					);
				return fauxAssistantMessage([fauxToolCall("step", {})], { stopReason: "toolUse" });
			}),
		);

		await harness.session.prompt("start");

		const readAt = requests.findIndex((request) => request.includes("HELD-PROGRESS-UPDATE"));
		assert.ok(
			readAt > heldAt && readAt <= heldAt + 2,
			`the held batch is read at the next step, not once the session stops: request ${readAt} of ${requests.length}`,
		);
	} finally {
		await harness.cleanup();
	}
});
