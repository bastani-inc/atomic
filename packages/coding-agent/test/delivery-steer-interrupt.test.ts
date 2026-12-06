import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, test } from "vitest";
import { createHarness, type Harness } from "./suite/harness.js";

/** An interrupt ends the running tool call within this long. */
const INTERRUPT_BOUND_MS = 1_000;

const harnesses: Harness[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
});

/** The text of every user message in a model request, in order. */
function userTexts(messages: readonly { role: string; content?: unknown }[]): string[] {
	return messages.flatMap((message) => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return Array.isArray(message.content)
			? message.content.flatMap((block: { type?: string; text?: string }) =>
					block.type === "text" && block.text !== undefined ? [block.text] : [],
				)
			: [];
	});
}

/** A tool whose call runs until the test releases it or the turn is interrupted. */
function holdTool() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const aborted = { at: undefined as number | undefined };
	return {
		entered: entered.promise,
		release: () => release.resolve(),
		aborted,
		definition: {
			name: "hold",
			label: "Hold",
			description: "Runs until released",
			parameters: Type.Object({}),
			execute: async (_id: string, _params: unknown, signal?: AbortSignal) => {
				entered.resolve();
				await new Promise<void>((resolve) => {
					release.promise.then(resolve);
					signal?.addEventListener(
						"abort",
						() => {
							aborted.at = performance.now();
							resolve();
						},
						{ once: true },
					);
				});
				return { content: [{ type: "text" as const, text: "released" }], details: {} };
			},
		},
	};
}

describe("what a user types into a running session (#7111)", () => {
	test("steers typed while a tool runs reach the model once each, in the order typed, from the next tool boundary on (#7111)", async () => {
		const tool = holdTool();
		const harness = await createHarness({ customTools: [tool.definition] as never });
		harnesses.push(harness);
		const requests: string[][] = [];
		const answer = (text: string) => (context: { messages: readonly { role: string; content?: unknown }[] }) => {
			requests.push(userTexts(context.messages));
			return fauxAssistantMessage(text);
		};
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
			answer("one"),
			answer("two"),
			answer("three"),
		]);
		const turn = harness.session.prompt("start");
		await tool.entered;
		for (const steer of ["steer 1", "steer 2", "steer 3"]) await harness.session.steer(steer);
		tool.release();
		await turn;
		await harness.session.agent.waitForIdle();

		assert.ok(requests.length >= 1, "the model was asked again after the tool call");
		assert.deepEqual(requests[0]?.slice(0, 2), ["start", "steer 1"], "the first steer arrives at the tool boundary");
		assert.deepEqual(requests.at(-1), ["start", "steer 1", "steer 2", "steer 3"], "each once, in the order typed");
	});

	test("an interrupt ends a running tool call within a second, and a steer typed during it is not lost (#7111)", async () => {
		const tool = holdTool();
		const harness = await createHarness({ customTools: [tool.definition] as never });
		harnesses.push(harness);
		const requests: string[][] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
			(context: { messages: readonly { role: string; content?: unknown }[] }) => {
				requests.push(userTexts(context.messages));
				return fauxAssistantMessage("done");
			},
		]);
		const turn = harness.session.prompt("start");
		await tool.entered;
		await harness.session.steer("steer during the call");
		const interruptedAt = performance.now();
		await harness.session.interruptTurn();
		await turn.catch(() => {});
		assert.ok(tool.aborted.at !== undefined, "the tool call was told to stop");
		assert.ok(
			tool.aborted.at - interruptedAt < INTERRUPT_BOUND_MS,
			`the tool call was told to stop after ${Math.round(tool.aborted.at - interruptedAt)} ms`,
		);
		assert.ok(performance.now() - interruptedAt < INTERRUPT_BOUND_MS, "the turn ended within a second");

		await harness.session.prompt("next");
		await harness.session.agent.waitForIdle();
		const delivered = requests.at(-1) ?? [];
		assert.equal(
			delivered.filter((text) => text === "steer during the call").length,
			1,
			`the steer typed during the call arrives once: ${JSON.stringify(delivered)}`,
		);
	});
});
