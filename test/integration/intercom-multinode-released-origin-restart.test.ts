import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, test, vi } from "vitest";
import { releasedReservationKey } from "../../packages/intercom/broker/released-children.js";
import { RELEASED_RECIPIENT_TARGET } from "../../packages/intercom/broker/restoring-recipients.js";
import {
	TWO_BROKER_STORAGE_PREFIX,
	type TwoBrokerClient,
	TwoBrokerHarness,
} from "../helpers/intercom-two-broker-harness.js";
import { sleep } from "../helpers/runtime.js";
import { useTemporaryAgentDir } from "../helpers/temporary-agent-dir.js";

useTemporaryAgentDir();

/**
 * With multi-node routing, a send from another host to a released subagent over its wake rate is answered `queued` and
 * held by the sender's own broker (the origin). Killing that broker loses no such message: the next one takes it up
 * again for the same reservation of the same owner, and the subagent gets each once, in order, when it comes back for
 * its owner's wake. One that reservation no longer holds after the restart is never sent to whatever session has the
 * subagent's name now: its sender is told it was not delivered.
 */

/** Spawning two real broker processes, and restarting one, is the structural cost of this suite. */
const REAL_BROKERS_HOOK_TIMEOUT_MS = 60_000;
/** The third wake in a minute waits for the first to be a minute old. */
const DEFERRED_WAKE_WAIT_MS = 90_000;
const WAIT = { timeout: 20_000, interval: 25 } as const;
const SETTLE_MS = 750;
const TEST_TIMEOUT_MS = 240_000;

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
const ENDED_QUEUE_TABLE = `${TWO_BROKER_STORAGE_PREFIX}intercom_ended_child_queue`;

const HELD_SENDS_TABLE = `${TWO_BROKER_STORAGE_PREFIX}intercom_held_sends`;

/** How many of `ids` a broker holds for a reservation, held since `since` (ms since the epoch). */
async function heldSince(ids: readonly string[], since: number): Promise<number> {
	const database = await harness.openSharedStorage("a");
	const row = await database.get<{ rows: number | bigint }>(
		`SELECT count(*) AS rows FROM ${HELD_SENDS_TABLE} WHERE held_at >= ? AND message_id IN (${ids.map(() => "?").join(", ")})`,
		since,
		...ids,
	);
	return Number(row?.rows ?? 0);
}

/** How many of `ids` a broker keeps with the messages for subagents that ended. */
async function keptRows(ids: readonly string[]): Promise<number> {
	const database = await harness.openSharedStorage("a");
	const row = await database.get<{ rows: number | bigint }>(
		`SELECT count(*) AS rows FROM ${ENDED_QUEUE_TABLE} WHERE message_id IN (${ids.map(() => "?").join(", ")})`,
		...ids,
	);
	return Number(row?.rows ?? 0);
}

interface ReleasedChild {
	readonly name: string;
	readonly returnAddress: string;
	readonly sessionId: string;
	/** Another session's id, which the owner lists with the child's: it must never stand for the child. */
	readonly unrelatedId: string;
}

/**
 * The owner reserves its released child by its name and ids, as Subagents does, and both brokers can find the
 * reservation before anything is sent.
 */
async function reserve(owner: TwoBrokerClient, child: ReleasedChild): Promise<void> {
	const childName = child.name;
	await owner.client.reserveReleasedChildren([
		{ childName, aliases: [child.unrelatedId, child.returnAddress, child.sessionId], wake: true },
	]);
	const database = await harness.openSharedStorage("a");
	await vi.waitFor(
		async () =>
			assert.ok(
				await database.get(
					`SELECT 1 FROM ${RESERVATIONS_TABLE} WHERE reservation_key = ? AND end_json IS NULL`,
					releasedReservationKey(childName),
				),
			),
		WAIT,
	);
}

function recordWakes(owner: TwoBrokerClient): string[] {
	const wakes: string[] = [];
	owner.client.on("restoring_recipient_wake", (notice: { readonly childName: string }) =>
		wakes.push(notice.childName),
	);
	return wakes;
}

/** The owner acknowledges the wake and its released child registers again on the owner's node, as the same session. */
async function comeBack(owner: TwoBrokerClient, child: ReleasedChild): Promise<TwoBrokerClient> {
	await owner.client.acknowledgeReleasedChildWake(child.name);
	const { capability, supervisorSessionId } = await owner.client.authorizeSupervisorChild(child.name);
	return harness.connect("a", child.name, {
		returnAddress: child.returnAddress,
		preferredSessionId: child.sessionId,
		supervisor: { capability, supervisorSessionId },
	});
}

interface Scenario {
	readonly owner: TwoBrokerClient;
	readonly sender: TwoBrokerClient;
	readonly child: ReleasedChild;
	readonly wakes: string[];
	/** The sends answered `queued`, in the order they were sent. */
	readonly queued: string[];
}

/**
 * An owner on node a and a sender on node b. Two wakes use up the released child's minute, then the sender's broker
 * holds two more sends for the owner's reservation, answered `queued`, after keeping each.
 */
async function overTheRate(): Promise<Scenario> {
	const owner = await harness.connect("a", unique("released-owner"), { supervisorOwnerToken: randomUUID() });
	const sender = await harness.connect("b", unique("released-sender"));
	assert.equal(harness.multiNodeRouting, true, "the two brokers route across nodes");
	const child = {
		name: unique("released-child"),
		returnAddress: randomUUID(),
		sessionId: randomUUID(),
		unrelatedId: randomUUID(),
	};
	const wakes = recordWakes(owner);

	// Each wake releases the child, sends it one message, and lets it come back for it.
	for (let round = 0; round < 2; round++) {
		await reserve(owner, child);
		// Its wake goes out, and its sender is answered `queued`: it reaches the child once the child is back.
		const sent = await sender.client.send(child.name, { text: `within the rate ${round}`, wakeEndedRecipient: true });
		assert.equal(sent.queued, true, sent.reason);
		await vi.waitFor(() => assert.equal(wakes.length, round + 1), WAIT);
		const back = await comeBack(owner, child);
		await vi.waitFor(() => assert.ok(back.received.some(({ message }) => message.id === sent.id)), WAIT);
		await harness.disconnect(back);
		await vi.waitFor(
			async () =>
				assert.equal(
					(await owner.client.listSessions()).some((session) => session.id === child.sessionId),
					false,
				),
			WAIT,
		);
	}

	await reserve(owner, child);
	const queued: string[] = [];
	for (const text of ["over the rate 1", "over the rate 2"]) {
		const result = await sender.client.send(child.name, { text, wakeEndedRecipient: true });
		assert.deepEqual(
			{ queued: result.queued, target: result.target },
			{ queued: true, target: RELEASED_RECIPIENT_TARGET },
			result.reason,
		);
		queued.push(result.id);
	}
	assert.equal(await keptRows(queued), queued.length, "the sender's broker kept each before it answered");
	return { owner, sender, child, wakes, queued };
}

/** The sender comes back to its restarted broker as the same session. */
function senderBack(sender: TwoBrokerClient, sessionId: string): Promise<TwoBrokerClient> {
	return harness.connect("b", sender.name, { returnAddress: sender.returnAddress, preferredSessionId: sessionId });
}

/** The child saved each queued send once, in order; none failed; and nothing stays kept for them. */
async function assertArrivedOnceInOrder(
	woken: TwoBrokerClient,
	sender: TwoBrokerClient,
	queued: readonly string[],
): Promise<void> {
	const ids = () => woken.received.map(({ message }) => message.id).filter((id) => queued.includes(id));
	await vi.waitFor(() => assert.deepEqual(ids(), queued), WAIT);
	await sleep(SETTLE_MS);
	assert.deepEqual(ids(), queued, "each arrives once, in the order it was sent");
	assert.deepEqual(
		sender.received.filter(({ message }) => message.replyError !== undefined),
		[],
		"no message failed",
	);
	await vi.waitFor(async () => assert.equal(await keptRows(queued), 0, "nothing stays kept once they arrived"), WAIT);
}

test(
	"sends held at the sender's broker for a released subagent over its wake rate survive that broker being killed",
	async () => {
		const { owner, sender, child, wakes, queued } = await overTheRate();
		const senderSessionId = sender.sessionId;
		await harness.stopBroker("b", "SIGKILL");
		const restartedAt = Date.now();
		await harness.startBroker("b");
		const senderAgain = await senderBack(sender, senderSessionId);
		// Held again for the owner's reservation; then another session takes the subagent's name, and the session whose id
		// the owner listed with the child's registers.
		await vi.waitFor(async () => assert.equal(await heldSince(queued, restartedAt), queued.length), WAIT);
		const impostor = await harness.connect("a", child.name);
		const unrelated = await harness.connect("a", unique("unrelated"), { preferredSessionId: child.unrelatedId });
		assert.equal(unrelated.sessionId, child.unrelatedId);

		await vi.waitFor(() => assert.equal(wakes.length, 3), { timeout: DEFERRED_WAKE_WAIT_MS, interval: 100 });
		const woken = await comeBack(owner, child);
		await assertArrivedOnceInOrder(woken, senderAgain, queued);
		assert.deepEqual(
			[...impostor.received, ...unrelated.received].filter(({ message }) => queued.includes(message.id)),
			[],
			"neither the session that took the name nor the one at a listed id gets any of them",
		);
	},
	TEST_TIMEOUT_MS,
);

test(
	"sends kept by a killed sender's broker never reach another session of the subagent's name: their sender is told they were not delivered",
	async () => {
		const { owner, sender, child, wakes, queued } = await overTheRate();
		const senderSessionId = sender.sessionId;
		await harness.stopBroker("b", "SIGKILL");
		// While that broker is down, the subagent comes back for its wake and leaves, and another session takes its name.
		await vi.waitFor(() => assert.equal(wakes.length, 3), { timeout: DEFERRED_WAKE_WAIT_MS, interval: 100 });
		await harness.disconnect(await comeBack(owner, child));
		const impostor = await harness.connect("a", child.name);

		await harness.startBroker("b");
		const senderAgain = await senderBack(sender, senderSessionId);
		// Told as messages, each once; a failure told while the sender registers can overtake one kept for it.
		const failed = () =>
			senderAgain.received
				.filter(({ message }) => message.replyError !== undefined && queued.includes(message.replyTo ?? ""))
				.map(({ message }) => ({ id: message.replyTo, reason: message.replyError }))
				.sort((left, right) => queued.indexOf(left.id ?? "") - queued.indexOf(right.id ?? ""));
		const reason = `Subagent ${JSON.stringify(child.name)} this message was queued for no longer waits for it: the session that launched it gave it up, or another session took its place. The message was not delivered.`;
		await vi.waitFor(
			() =>
				assert.deepEqual(
					failed(),
					queued.map((id) => ({ id, reason })),
				),
			WAIT,
		);
		await sleep(SETTLE_MS);
		assert.equal(failed().length, queued.length, "each is told once");
		assert.deepEqual(
			impostor.received.filter(({ message }) => queued.includes(message.id)),
			[],
			"the session that took the name gets none of them",
		);
		await vi.waitFor(
			async () => assert.equal(await keptRows(queued), 0, "nothing stays kept once they were told"),
			WAIT,
		);
	},
	TEST_TIMEOUT_MS,
);
