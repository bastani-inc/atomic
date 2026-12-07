/**
 * Intercom cards reach a busy session's model once each: every card that arrives during one tool call is read in the
 * next request, and after a compaction none of them is offered to the model again.
 */
import assert from "node:assert/strict";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, test } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/index.js";
import { createHarness, type Harness } from "./suite/harness.js";

const harnesses: Harness[] = [];
afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()?.cleanup();
});

const CARDS = ["CARD-ONE", "CARD-TWO", "CARD-THREE"];

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: { type?: string; text?: string }) => (part.type === "text" ? (part.text ?? "") : ""))
		.join("");
}

/** How many times `card` occurs in the text of the messages a request sends. */
function occurrences(texts: readonly string[], card: string): number {
	return texts.reduce((count, text) => count + text.split(card).length - 1, 0);
}

test("intercom cards that arrive during one tool call each reach the model once, and none again after a compaction", async () => {
	let extension!: ExtensionAPI;
	const toolStarted = Promise.withResolvers<void>();
	const releaseTool = Promise.withResolvers<void>();
	const harness = await createHarness({
		extensionFactories: [
			(atomic) => {
				extension = atomic;
				atomic.registerTool({
					name: "working",
					label: "Working",
					description: "Long work",
					parameters: Type.Object({}),
					async execute() {
						toolStarted.resolve();
						await releaseTool.promise;
						return { content: [{ type: "text", text: "done working" }], details: {} };
					},
				});
			},
		],
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({});
	// Each model request, in order: the prompt that started it and the text of every message it sends.
	const requests: Array<{ readonly prompt: string; readonly texts: string[] }> = [];
	let currentPrompt = "";
	const record: FauxResponseFactory = async (context) => {
		requests.push({
			prompt: currentPrompt,
			texts: context.messages.map((message) => textOf((message as { content?: unknown }).content)),
		});
		return fauxAssistantMessage("noted");
	};
	harness.setResponses([
		async (context) => {
			requests.push({
				prompt: currentPrompt,
				texts: context.messages.map((message) => textOf((message as { content?: unknown }).content)),
			});
			return fauxAssistantMessage([fauxToolCall("working", {})], { stopReason: "toolUse" });
		},
		record,
		record,
	]);

	try {
		currentPrompt = "Do the long work";
		const turn = harness.session.prompt(currentPrompt);
		await toolStarted.promise;
		// The cards arrive the way Intercom delivers a message to a busy session: saved as a card, read at the next step.
		await Promise.all(
			CARDS.map((card) =>
				extension.sendMessage(
					{ customType: "intercom_message", content: card, display: true },
					{ triggerTurn: true, persistWhenStreaming: true, stageAdmissionKey: `intercom:${card}` },
				),
			),
		);
		releaseTool.resolve();
		await turn;

		await harness.session.compact();
		currentPrompt = "Anything new?";
		await harness.session.prompt(currentPrompt);
	} finally {
		releaseTool.resolve();
	}

	assert.equal(harness.faux.state.callCount, 3, "the model is asked three times, no more");
	assert.deepEqual(
		requests.map((request) => request.prompt),
		["Do the long work", "Do the long work", "Anything new?"],
		"one request before the tool call, one after it, and one for the prompt after the compaction",
	);
	assert.equal(
		occurrences(requests[2]!.texts, "Anything new?"),
		1,
		"the last request carries the prompt sent after the compaction",
	);
	for (const card of CARDS) {
		assert.equal(occurrences(requests[0]!.texts, card), 0, `${card} had not arrived before the tool call`);
		assert.equal(
			occurrences(requests[1]!.texts, card),
			1,
			`${card} is read once, in the request after the tool call`,
		);
		assert.equal(occurrences(requests[2]!.texts, card), 0, `${card} is not offered again after the compaction`);
	}
});
