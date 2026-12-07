/**
 * A recipient that leaves before it confirms it saved a message tells its sender nothing; the broker answers the sender
 * as soon as the recipient says it is leaving, instead of after the whole wait for a confirmation.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, test, vi } from "vitest";
import { RECIPIENT_RECEIPT_TIMEOUT_MS } from "../../packages/intercom/retry-policy.js";
import {
	BROKER_START_HOOK_TIMEOUT_MS,
	createAskFailureReceiptsHarness,
	idOf,
	REAL_BROKER_TEST_TIMEOUT_MS,
	WAIT,
} from "./intercom-ask-failure-receipts-helpers.js";

const harness = await createAskFailureReceiptsHarness("recipient-leaves-unconfirmed-");
const { connect } = harness;

beforeAll(async () => {
	await harness.startBroker();
}, BROKER_START_HOOK_TIMEOUT_MS);

afterAll(async () => {
	await harness.cleanup();
});

for (const resumable of [true, false]) {
	test(
		`a sender hears at once that the outcome is unknown when its recipient leaves (${resumable ? "to come back" : "for good"}) before confirming the save`,
		async () => {
			const sender = await connect("unconfirmed-sender", { returnAddress: randomUUID() });
			const recipientHome = randomUUID();
			const recipient = await connect("unconfirmed-recipient", { returnAddress: recipientHome, confirms: false });
			const sent = sender.client.send(idOf(recipient.client), { messageId: randomUUID(), text: "are you there?" });
			await vi.waitFor(() => assert.equal(recipient.received.length, 1), WAIT);

			const left = performance.now();
			await recipient.client.disconnect({ resumable });
			const result = await sent;
			const waited = performance.now() - left;

			assert.equal(result.delivered, false);
			assert.equal(result.reasonCode, "outcome_unknown", JSON.stringify(result));
			assert.ok(
				waited < RECIPIENT_RECEIPT_TIMEOUT_MS / 2,
				`the sender waited ${Math.round(waited)} ms after its recipient left`,
			);
			assert.match(result.reason ?? "", /left before it confirmed/);
			if (!resumable) return;
			// Back under the same identity, the recipient still gets the message it never confirmed.
			const back = await connect("unconfirmed-recipient", { returnAddress: recipientHome });
			await vi.waitFor(
				() =>
					assert.deepEqual(
						back.received.map((message) => message.id),
						[result.id],
					),
				WAIT,
			);
		},
		REAL_BROKER_TEST_TIMEOUT_MS,
	);
}

test(
	"a registration of the same identity that can't confirm saves doesn't keep the sender waiting when the recipient leaves",
	async () => {
		const sender = await connect("unconfirmed-sender-mixed", { returnAddress: randomUUID() });
		const recipientHome = randomUUID();
		const recipient = await connect("unconfirmed-recipient-mixed", { returnAddress: recipientHome, confirms: false });
		// A client from before save confirmations, registered under the same identity.
		await connect("unconfirmed-recipient-legacy", { returnAddress: recipientHome, acknowledgesReceipt: false });
		const sent = sender.client.send(idOf(recipient.client), { messageId: randomUUID(), text: "are you there?" });
		await vi.waitFor(() => assert.equal(recipient.received.length, 1), WAIT);

		const left = performance.now();
		await recipient.client.disconnect({ resumable: true });
		const result = await sent;
		const waited = performance.now() - left;

		assert.equal(result.reasonCode, "outcome_unknown", JSON.stringify(result));
		assert.match(result.reason ?? "", /left before it confirmed/);
		assert.ok(
			waited < RECIPIENT_RECEIPT_TIMEOUT_MS / 2,
			`the sender waited ${Math.round(waited)} ms after its recipient left`,
		);
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);

test(
	"a recipient whose session is quitting answers its waiting senders at once, and later ones too, while its connection stays",
	async () => {
		const sender = await connect("leaving-sender", { returnAddress: randomUUID() });
		const recipient = await connect("leaving-recipient", { returnAddress: randomUUID(), confirms: false });
		const first = sender.client.send(idOf(recipient.client), { messageId: randomUUID(), text: "are you there?" });
		await vi.waitFor(() => assert.equal(recipient.received.length, 1), WAIT);

		const leaving = performance.now();
		recipient.client.announceLeaving();
		const answered = await first;
		const second = await sender.client.send(idOf(recipient.client), {
			messageId: randomUUID(),
			text: "still there?",
		});
		const waited = performance.now() - leaving;

		for (const result of [answered, second]) {
			assert.equal(result.reasonCode, "outcome_unknown", JSON.stringify(result));
			assert.match(result.reason ?? "", /shutting down and didn't confirm/);
		}
		assert.ok(waited < RECIPIENT_RECEIPT_TIMEOUT_MS / 2, `the sender waited ${Math.round(waited)} ms in all`);
		// Its connection still works for the session's shutdown work.
		assert.ok((await recipient.client.listSessions()).some((session) => session.id === idOf(sender.client)));
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);
