/**
 * A backlog of cards admitted while the model answers reaches it in turns of at most 25 cards, not in one turn as long as
 * all of them: each card a turn takes is saved before the turn's request goes, which a busy store makes slow, so input the
 * user sends meanwhile waits for one of those turns, not for the whole backlog.
 */
import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import { PROTECTED_RECONCILIATION_CUSTOM_TYPE } from "../src/core/agent-session-persistent-custom-messages.js";
import { createHarness, type Harness } from "./suite/harness.js";

const CARD_TYPE = "streamed-backlog-card";
const CARDS = 60;
const FOLLOW_UP = "and when that is done, summarise the finished tasks";

const harnesses: Harness[] = [];
afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()!.cleanup();
});

/** The numbers of the cards a model request carried. */
function cardsIn(messages: readonly unknown[]): Set<number> {
	return new Set([...JSON.stringify(messages).matchAll(/card (\d+) finished/g)].map((match) => Number(match[1])));
}

test("a user follow-up sent while a turn reads a backlog of cards waits for that turn of at most 25 cards, and every card reaches the model once", async () => {
	const harness = await createHarness();
	harnesses.push(harness);
	const answering = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	const requests: { cards: Set<number>; followUp: boolean }[] = [];
	let followUp: Promise<void> | undefined;
	harness.setResponses([
		async () => {
			answering.resolve();
			await answer.promise;
			return fauxAssistantMessage("Here is my answer.");
		},
		...Array.from({ length: 10 }, () => (context: { messages: readonly unknown[] }) => {
			requests.push({
				cards: cardsIn(context.messages),
				followUp: JSON.stringify(context.messages).includes(FOLLOW_UP),
			});
			// The user sends a follow-up while the first turn of cards is under way.
			followUp ??= harness.session.prompt(FOLLOW_UP, { streamingBehavior: "followUp" });
			return fauxAssistantMessage("Noted.");
		}),
	]);

	const turn = harness.session.prompt("answer in text");
	await answering.promise;
	await harness.session.sendCustomMessages(
		Array.from({ length: CARDS }, (_, index) => ({
			customType: CARD_TYPE,
			content: `card ${index + 1} finished`,
			display: true,
		})),
		{ triggerTurn: true, persistWhenStreaming: true },
	);
	answer.resolve();
	await turn;
	await followUp;
	await harness.session.agent.waitForIdle();

	assert.equal(requests[0]?.cards.size, 25, "the first turn of cards takes 25 of them, not all");
	assert.equal(requests[0]?.followUp, false);
	assert.equal(requests[1]?.followUp, true, "the follow-up goes in the next request, after that one turn");
	assert.deepEqual(
		[...requests.at(-1)!.cards].sort((a, b) => a - b),
		Array.from({ length: CARDS }, (_, index) => index + 1),
		"every card reaches the model",
	);
	assert.equal(
		harness.sessionManager
			.getEntries()
			.filter(
				(entry) => entry.type === "custom_message" && entry.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE,
			).length,
		CARDS,
		"each card's hidden turn is saved once",
	);
});
