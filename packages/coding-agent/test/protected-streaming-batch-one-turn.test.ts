/**
 * Cards admitted while a run streams, together or one by one, reach the model in one hidden turn, not one each (#7111):
 * every model request costs a full context.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import { PROTECTED_RECONCILIATION_CUSTOM_TYPE } from "../src/core/agent-session-persistent-custom-messages.js";
import { SessionManager } from "../src/core/session-manager.js";
import { createHarness, type Harness } from "./suite/harness.js";

const CARD_TYPE = "streamed-batch-card";
/** Queues that take one message per request, where only the batch rule keeps the cards to one request. */
const ONE_AT_A_TIME = { steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" } as const;
const CONTENTS = ["first finished", "second finished", "third finished"];

const harnesses: Harness[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()!.cleanup();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The card contents a model request carried, in order. */
function cardsIn(messages: readonly { role: string; content?: unknown }[]): string[] {
	const text = JSON.stringify(messages);
	return CONTENTS.filter((content) => text.includes(content)).sort((a, b) => text.indexOf(a) - text.indexOf(b));
}

for (const admitted of ["together", "one by one"] as const)
	for (const deliverAs of ["steer", "followUp"] as const)
		test(`cards admitted ${admitted} as ${deliverAs} while the model answers cost one more model request, which reads them in order (#7111)`, async () => {
			const harness = await createHarness({ settings: ONE_AT_A_TIME });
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
			const options = { triggerTurn: true, persistWhenStreaming: true, deliverAs } as const;
			if (admitted === "together")
				await harness.session.sendCustomMessages(
					CONTENTS.map((content) => ({ customType: CARD_TYPE, content, display: true })),
					options,
				);
			else
				for (const content of CONTENTS)
					await harness.session.sendCustomMessage({ customType: CARD_TYPE, content, display: true }, options);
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

test("cards a restart left unread reach the model in one request when the session reopens, in order (#7111)", async () => {
	const root = mkdtempSync(join(tmpdir(), "streamed-batch-restart-"));
	const sessionDir = join(root, "sessions");
	cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	const before = await createHarness({
		sessionManager: await SessionManager.create(root, sessionDir),
		settings: ONE_AT_A_TIME,
	});
	const stopped = Promise.withResolvers<void>();
	cleanups.push(async () => {
		// The first process "died" mid-answer: nothing it still held in memory reaches the reopened session.
		before.session.pauseQueuedMessages();
		stopped.resolve();
		await before.cleanup().catch(() => {});
	});
	const answering = Promise.withResolvers<void>();
	before.setResponses([
		async () => {
			answering.resolve();
			await stopped.promise;
			return fauxAssistantMessage("stopped");
		},
	]);
	void before.session.prompt("answer in text").catch(() => {});
	await answering.promise;
	await before.session.sendCustomMessages(
		CONTENTS.map((content) => ({ customType: CARD_TYPE, content, display: true })),
		{ triggerTurn: true, persistWhenStreaming: true },
	);
	const file = before.sessionManager.getSessionFile();
	assert.ok(file);

	const after = await createHarness({
		sessionManager: await SessionManager.open(file, sessionDir, root),
		settings: ONE_AT_A_TIME,
	});
	harnesses.push(after);
	const read: string[][] = [];
	after.setResponses(
		Array.from({ length: CONTENTS.length }, () => (context: { messages: readonly { role: string }[] }) => {
			read.push(cardsIn(context.messages));
			return fauxAssistantMessage("Noted the finished tasks.");
		}),
	);
	await after.session.startPendingRecovery("resume");
	await after.session.agent.waitForIdle();

	assert.equal(after.faux.state.callCount, 1, "one request for the three cards the restart left unread");
	assert.deepEqual(read, [CONTENTS], "in the order they were admitted");
	assert.equal(
		after.sessionManager
			.getEntries()
			.filter(
				(entry) => entry.type === "custom_message" && entry.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE,
			).length,
		CONTENTS.length,
		"each card's hidden turn is saved once",
	);
});
