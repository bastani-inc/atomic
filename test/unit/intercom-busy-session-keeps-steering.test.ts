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

/** A held Intercom message from a subagent, as a busy main session keeps it. */
function heldMessage(id: string): InboundMessageEntry {
	return {
		from: {
			id: "child-1",
			name: "subagent-scout-ab12cd34-1",
			cwd: "/repo",
			model: "test",
			pid: 1,
			startedAt: 1,
			lastActivity: 1,
		},
		message: { id, timestamp: 1, content: { text: `HELD-${id}` } },
		bodyText: `HELD-${id}`,
	};
}

/** Steps of about 5 s each: 200 s of continuous steering. */
const STEPS = 40;
/** A batch of held messages is sent at every 4th step, as the 30 s bound lets them go: 10 batches of 2. */
const HELD_EVERY = 4;

test("a session that keeps taking steering for 200 s reads every held Intercom batch at its next step (D3)", async () => {
	const harness = await createHarness({ tools: [step] });
	try {
		const requests: string[] = [];
		const sentAt = new Map<string, number>();
		harness.setResponses(
			Array.from({ length: STEPS + 2 }, (_, index) => async (context: { messages: unknown[] }) => {
				requests.push(JSON.stringify(context.messages));
				if (index >= STEPS) return fauxAssistantMessage("done");
				// A notice for this session arrives at every step, so it keeps taking steering and never stops.
				await harness.session.steer(`notice ${index}`);
				if (index % HELD_EVERY === 0) {
					const batch = [heldMessage(`m${index}a`), heldMessage(`m${index}b`)];
					for (const entry of batch) sentAt.set(entry.message.id, index);
					await harness.session.sendCustomMessages(
						batch.map(buildIncomingCustomMessage),
						busySessionDeliveryOptions(batch),
					);
				}
				return fauxAssistantMessage([fauxToolCall("step", {})], { stopReason: "toolUse" });
			}),
		);

		await harness.session.prompt("start");

		assert.equal(sentAt.size, 2 * (STEPS / HELD_EVERY));
		for (const [id, index] of sentAt) {
			const readAt = requests.findIndex((request) => request.includes(`HELD-${id}`));
			assert.ok(
				readAt > index && readAt <= index + 2 && readAt < STEPS,
				`${id}, held at step ${index}, is read at the next step while the session keeps steering: request ${readAt}`,
			);
		}
	} finally {
		await harness.cleanup();
	}
});
