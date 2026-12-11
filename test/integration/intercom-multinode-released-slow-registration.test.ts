import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, test, vi } from "vitest";
import { releasedReservationKey } from "../../packages/intercom/broker/released-children.js";
import {
	RELEASED_RECIPIENT_TARGET,
	RESTORING_RECIPIENT_HOLD_MS,
} from "../../packages/intercom/broker/restoring-recipients.js";
import {
	TWO_BROKER_STORAGE_PREFIX,
	type TwoBrokerClient,
	TwoBrokerHarness,
} from "../helpers/intercom-two-broker-harness.js";
import { sleep } from "../helpers/runtime.js";
import { useTemporaryAgentDir } from "../helpers/temporary-agent-dir.js";

useTemporaryAgentDir();

/**
 * With multi-node routing, a send from another host to a released subagent waits at the sender's own broker while the
 * subagent's owner wakes it. Once the wake goes out, its sender is answered `queued` and the send waits for the
 * subagent itself, however long it takes to come back: it is not failed after a fixed hold.
 */

/** Spawning two real broker processes is the structural cost of this suite. */
const REAL_BROKERS_HOOK_TIMEOUT_MS = 60_000;
const WAIT = { timeout: 20_000, interval: 25 } as const;
const SETTLE_MS = 750;
/** The subagent comes back well after the hold a send used to get once its wake went out. */
const SLOW_START_MS = RESTORING_RECIPIENT_HOLD_MS + 10_000;
const TEST_TIMEOUT_MS = 120_000;

let harness: TwoBrokerHarness;

beforeAll(async () => {
	harness = await TwoBrokerHarness.start();
}, REAL_BROKERS_HOOK_TIMEOUT_MS);
afterAll(async () => {
	await harness?.cleanup();
}, REAL_BROKERS_HOOK_TIMEOUT_MS);
beforeEach(() => harness.ensureBrokersRunning(), REAL_BROKERS_HOOK_TIMEOUT_MS);

const unique = (label: string): string => `${label}-${randomUUID().slice(0, 8)}`;

const RESERVATIONS_TABLE = `${TWO_BROKER_STORAGE_PREFIX}intercom_restoring_reservations`;

test(
	"a send from another host to a released subagent whose wake went out waits for it to come back, however slowly",
	async () => {
		const owner = await harness.connect("a", unique("released-owner"), { supervisorOwnerToken: randomUUID() });
		const sender = await harness.connect("b", unique("released-sender"));
		assert.equal(harness.multiNodeRouting, true, "the two brokers route across nodes");
		const child = { name: unique("released-child"), returnAddress: randomUUID(), sessionId: randomUUID() };
		const wakes: string[] = [];
		owner.client.on("restoring_recipient_wake", (notice: { readonly childName: string }) =>
			wakes.push(notice.childName),
		);
		await owner.client.reserveReleasedChildren([
			{ childName: child.name, aliases: [child.returnAddress, child.sessionId], wake: true },
		]);
		const database = await harness.openSharedStorage("a");
		await vi.waitFor(
			async () =>
				assert.ok(
					await database.get(
						`SELECT 1 FROM ${RESERVATIONS_TABLE} WHERE reservation_key = ? AND end_json IS NULL`,
						releasedReservationKey(child.name),
					),
				),
			WAIT,
		);

		const result = await sender.client.send(child.name, { text: "take your time", wakeEndedRecipient: true });
		assert.deepEqual(
			{ queued: result.queued, target: result.target },
			{ queued: true, target: RELEASED_RECIPIENT_TARGET },
			result.reason,
		);
		await vi.waitFor(() => assert.deepEqual(wakes, [child.name]), WAIT);

		// The subagent takes longer to start than any fixed hold would have waited.
		await sleep(SLOW_START_MS);
		await owner.client.acknowledgeReleasedChildWake(child.name);
		const { capability, supervisorSessionId } = await owner.client.authorizeSupervisorChild(child.name);
		const woken: TwoBrokerClient = await harness.connect("a", child.name, {
			returnAddress: child.returnAddress,
			preferredSessionId: child.sessionId,
			supervisor: { capability, supervisorSessionId },
		});
		const received = () => woken.received.filter(({ message }) => message.id === result.id);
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
