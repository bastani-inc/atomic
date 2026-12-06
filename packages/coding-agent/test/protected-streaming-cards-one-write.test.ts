/**
 * Cards admitted together while a run streams are saved in one store write, not one each (#7111): under load each write
 * of a busy session waits its turn in the store, so a batch of a parent's own completion notices took one wait per card
 * and held up every other notice behind it.
 */
import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import { SessionManager } from "../src/core/session-manager.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { createHarness, type Harness } from "./suite/harness.js";

const CARD_TYPE = "streamed-card";
const CONTENTS = ["first finished", "second finished", "third finished"];

const harnesses: Harness[] = [];
afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()!.cleanup();
});

/** A session on a memory store that records, for each store write, the custom message cards of `CARD_TYPE` it carried. */
async function countingSession() {
	const store = new MemorySessionStore();
	const append = store.append.bind(store);
	const cardWrites: string[][] = [];
	store.append = ((...args: Parameters<typeof append>) => {
		const cards = args[1].flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === CARD_TYPE && typeof entry.content === "string"
				? [entry.content]
				: [],
		);
		if (cards.length > 0) cardWrites.push(cards);
		return append(...args);
	}) as typeof store.append;
	return { sessionManager: await SessionManager.create(store, process.cwd()), cardWrites };
}

test("cards admitted together while the model answers are saved in one store write, in order (#7111)", async () => {
	const { sessionManager, cardWrites } = await countingSession();
	const harness = await createHarness({ sessionManager });
	harnesses.push(harness);
	const answering = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	harness.setResponses([
		async () => {
			answering.resolve();
			await answer.promise;
			return fauxAssistantMessage("Here is my answer.");
		},
		...CONTENTS.map(() => fauxAssistantMessage("Noted the finished tasks.")),
	]);

	const turn = harness.session.prompt("answer in text");
	await answering.promise;
	await harness.session.sendCustomMessages(
		CONTENTS.map((content) => ({ customType: CARD_TYPE, content, display: true })),
		{ triggerTurn: true, persistWhenStreaming: true },
	);

	const writesWhileAnswering = cardWrites.map((cards) => [...cards]);
	answer.resolve();
	await turn;
	await harness.session.agent.waitForIdle();

	assert.deepEqual(writesWhileAnswering, [CONTENTS], "one write carries the three cards, in the order admitted");
	assert.deepEqual(
		harness.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom_message" && entry.customType === CARD_TYPE ? [entry.content] : [],
			),
		CONTENTS,
		"each card keeps its own entry",
	);
});
