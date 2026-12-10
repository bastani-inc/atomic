import assert from "node:assert/strict";
import { afterAll, afterEach, test, vi } from "vitest";
import {
	RELEASED_RECIPIENT_TARGET,
	RESTORING_RECIPIENT_HOLD_MAX_MS,
} from "../../packages/intercom/broker/restoring-recipients.js";
import { sleep } from "../helpers/runtime.js";
import {
	cleanupEndedQueueRestartFixtures,
	connect,
	Host,
	owner,
	resume,
	SETTLE_MS,
	WAIT,
} from "./intercom-ended-child-queue-restart-helpers.js";

/**
 * A send to a released subagent waits while the subagent's owner wakes it. When the subagent comes back within the hold,
 * its sender is told it was delivered, as before. When it takes longer, also past the longer hold its owner's
 * confirmation of the wake gives, its sender is answered `queued` instead of failing, and the subagent gets the message
 * once when it registers.
 */

/** A real broker, and a subagent that takes longer than the longest hold to come back. */
const TEST_TIMEOUT_MS = RESTORING_RECIPIENT_HOLD_MAX_MS + 120_000;

afterEach(cleanupEndedQueueRestartFixtures);
afterAll(cleanupEndedQueueRestartFixtures);

test(
	"a send to a released subagent that comes back after the longest hold is answered queued, and reaches it once",
	async () => {
		const host = new Host();
		await host.start();
		const ownerSession = await owner(host, "released-slow");
		const sender = await connect(host, "released-slow-sender");
		const childName = "subagent-slow-1";
		const wakes: string[] = [];
		ownerSession.client.on("restoring_recipient_wake", (notice: { readonly childName: string }) =>
			wakes.push(notice.childName),
		);
		await ownerSession.client.reserveReleasedChildren([{ childName, wake: true }]);

		const sending = sender.client.send(childName, { text: "take your time", wakeEndedRecipient: true });
		await vi.waitFor(() => assert.deepEqual(wakes, [childName]), WAIT);
		// The owner confirms the wake, which gives the send the longest hold; the subagent takes longer still.
		await ownerSession.client.acknowledgeReleasedChildWake(childName);
		const result = await sending;
		assert.deepEqual(
			{ queued: result.queued, target: result.target },
			{ queued: true, target: RELEASED_RECIPIENT_TARGET },
			result.reason,
		);
		await sleep(10_000);

		const child = await resume(host, ownerSession, childName);
		const received = () => child.received.filter(({ message }) => message.id === result.id);
		await vi.waitFor(() => assert.equal(received().length, 1), WAIT);
		await sleep(SETTLE_MS);
		assert.equal(received().length, 1, "it arrives once");
		assert.deepEqual(
			sender.received.filter(({ message }) => message.replyError !== undefined),
			[],
			"its sender is not told it failed",
		);
	},
	TEST_TIMEOUT_MS,
);
