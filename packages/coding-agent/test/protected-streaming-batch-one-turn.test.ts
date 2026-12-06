/**
 * Cards admitted together while a run streams reach the model in one hidden turn, not one each (#7111): every model
 * request costs a full context.
 */
import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import { PROTECTED_RECONCILIATION_CUSTOM_TYPE } from "../src/core/agent-session-persistent-custom-messages.js";
import { createHarness, type Harness } from "./suite/harness.js";

const CARD_TYPE = "streamed-batch-card";
const CONTENTS = ["first finished", "second finished", "third finished"];

const harnesses: Harness[] = [];
afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()!.cleanup();
});

/** The card contents a model request carried, in order. */
function cardsIn(messages: readonly { role: string; content?: unknown }[]): string[] {
	const text = JSON.stringify(messages);
	return CONTENTS.filter((content) => text.includes(content)).sort((a, b) => text.indexOf(a) - text.indexOf(b));
}

test("cards admitted together while the model answers cost one more model request, which reads them in order (#7111)", async () => {
	const harness = await createHarness();
	harnesses.push(harness);
	const answering = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	const later: string[][] = [];
	harness.setResponses([
		async () => {
			answering.resolve();
			await answer.promise;
			return fauxAssistantMessage("Here is my answer.");
		},
		...Array.from({ length: CONTENTS.length }, () => (context: { messages: readonly { role: string }[] }) => {
			later.push(cardsIn(context.messages));
			return fauxAssistantMessage("Noted the finished tasks.");
		}),
	]);

	const turn = harness.session.prompt("answer in text");
	await answering.promise;
	await harness.session.sendCustomMessages(
		CONTENTS.map((content) => ({ customType: CARD_TYPE, content, display: true })),
		{ triggerTurn: true, persistWhenStreaming: true },
	);
	answer.resolve();
	await turn;
	await harness.session.agent.waitForIdle();

	assert.equal(harness.faux.state.callCount, 2, "the answer, then one request for all three cards");
	assert.deepEqual(later, [CONTENTS], "that request carries every card, in the order admitted");
	const entries = harness.sessionManager.getEntries();
	assert.deepEqual(
		entries.flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === CARD_TYPE ? [entry.content] : [],
		),
		CONTENTS,
	);
	assert.equal(
		entries.filter(
			(entry) => entry.type === "custom_message" && entry.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE,
		).length,
		CONTENTS.length,
		"each card keeps its own saved hidden turn, which a resume reads",
	);
});
