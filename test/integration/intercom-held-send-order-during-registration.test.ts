import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, test, vi } from "vitest";
import { TwoBrokerHarness } from "../helpers/intercom-two-broker-harness.js";
import { sleep } from "../helpers/runtime.js";

/** Spawning a real broker process is the structural cost of this suite. */
const REAL_BROKERS_HOOK_TIMEOUT_MS = 90_000;
const WAIT = { timeout: 15_000, interval: 20 };
/** Long enough for a send the broker delivers at once to reach a connected recipient. */
const DELIVERY_SETTLE_MS = 500;

let harness: TwoBrokerHarness;

beforeAll(async () => {
	harness = await TwoBrokerHarness.start({ nodes: ["a"], parkableRegistrations: true });
}, REAL_BROKERS_HOOK_TIMEOUT_MS);
afterAll(() => harness?.cleanup(), REAL_BROKERS_HOOK_TIMEOUT_MS);

const unique = (label: string): string => `${label}-${randomUUID().slice(0, 8)}`;

test(
	"a send to a released subagent that is registering again waits behind its sender's send held for it, and another sender's does not (#4326)",
	async () => {
		assert.equal(harness.multiNodeRouting, true);
		const owner = await harness.connect("a", unique("owner"), { supervisorOwnerToken: randomUUID() });
		const sender = await harness.connect("a", unique("sender"));
		const other = await harness.connect("a", unique("other"));
		const childName = unique("subagent-released");
		let woken = 0;
		owner.client.on("restoring_recipient_wake", () => woken++);
		await owner.client.reserveReleasedChildren([{ childName, wake: true }]);

		// The sender's first send finds the subagent away: its broker holds it and asks the owner to wake it.
		const first = randomUUID();
		const firstSent = sender.client.send(childName, { text: "first", messageId: first, wakeEndedRecipient: true });
		await vi.waitFor(() => assert.equal(woken, 1), WAIT);

		// The subagent registers again and is routable, but its registration has not finished, so the send held for it
		// is not handed on yet: the shared-store write that records the registration is parked.
		const authorization = await owner.client.authorizeSupervisorChild(childName);
		harness.holdRegistration(childName);
		const registering = harness.connect("a", childName, {
			supervisor: { capability: authorization.capability, supervisorSessionId: authorization.supervisorSessionId },
		});
		await harness.registrationParked(childName);

		const second = randomUUID();
		const secondSent = sender.client.send(childName, { text: "second", messageId: second, wakeEndedRecipient: true });
		const fromOther = randomUUID();
		const otherSent = other.client.send(childName, { text: "from another sender", messageId: fromOther });
		await sleep(DELIVERY_SETTLE_MS);
		harness.releaseRegistration();
		const child = await registering;
		const results = await Promise.all([firstSent, secondSent, otherSent]);
		for (const result of results) assert.equal(result.delivered, true, JSON.stringify(result));
		await vi.waitFor(() => assert.equal(child.messagesWithId(second).length, 1), WAIT);

		const order = child.received.map((frame) => frame.message.id).filter((id) => id === first || id === second);
		assert.deepEqual(order, [first, second], "the sender's sends arrive in the order it sent them");
		assert.equal(child.messagesWithId(fromOther).length, 1);
		assert.equal(woken, 1, "the second send wakes nobody");
	},
	REAL_BROKERS_HOOK_TIMEOUT_MS,
);
