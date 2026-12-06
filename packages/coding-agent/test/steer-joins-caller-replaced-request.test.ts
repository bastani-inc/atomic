/**
 * A steer typed while a request is prepared joins that request, and the request is prepared again. When a caller's
 * `prepareNextTurnWithContext` replaced that request's whole context, the replacement holds for the request through
 * that second preparation: the session does not swap it back for what it saved.
 */
import type { AgentMessage, AgentTool } from "@bastani/atomic-agent-core";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { convertToLlm } from "../src/core/messages.ts";
import { createHarnessWithExtensions, type Harness } from "./test-harness.ts";

const noopTool: AgentTool = {
	name: "noop",
	label: "Noop",
	description: "Does nothing",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: "noop result" }], details: {} }),
};

function rewritePrompt(message: AgentMessage): AgentMessage {
	if (message.role !== "user" || !JSON.stringify(message.content).includes("original prompt")) return message;
	return { ...message, content: [{ type: "text", text: "prompt as the caller rewrote it" }] };
}

describe("a steer that joins a request whose context a caller replaced", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	it("goes in that request with the caller's context, not the saved one", async () => {
		const harness = await createHarnessWithExtensions({
			responses: [{ toolCalls: [{ id: "call-1", name: "noop", args: {} }] }, "done"],
			baseToolsOverride: { noop: noopTool },
			configureAgent: (agent) => {
				agent.prepareNextTurnWithContext = (turn) => ({
					context: { ...turn.context, messages: turn.context.messages.map(rewritePrompt) },
				});
			},
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.session.setActiveToolsByName(["noop"]);
		harness.agent.convertToLlm = convertToLlm;
		const prepareRequest = harness.agent.prepareRequest!;
		let preparations = 0;
		harness.agent.prepareRequest = async (request, signal) => {
			const update = await prepareRequest(request, signal);
			// Typed after the second request's context was built, before that request is sent.
			if (++preparations === 2) await harness.session.steer("typed while sending");
			return update;
		};

		await harness.session.prompt("original prompt");

		expect(harness.faux.callCount).toBe(2);
		const sent = JSON.stringify(harness.faux.contexts[1]?.messages);
		expect(sent).toContain("prompt as the caller rewrote it");
		expect(sent).not.toContain("original prompt");
		expect(sent.split("typed while sending")).toHaveLength(2);
		expect(preparations).toBe(3);
	});
});
