import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, test, vi } from "vitest";
import { EndedQueueMemory } from "../../packages/intercom/broker/client.js";
import { RELEASED_RECIPIENT_TARGET } from "../../packages/intercom/broker/restoring-recipients.js";
import { sleep } from "../helpers/runtime.js";
import {
	again,
	type Client,
	cleanupEndedQueueRestartFixtures,
	connect,
	Host,
	owner,
	resume,
	SETTLE_MS,
	type Session,
	SHARED_PREFIX,
	tempDirs,
	untilGone,
	WAIT,
} from "./intercom-ended-child-queue-restart-helpers.js";

/**
 * Messages a broker answered `queued` for a released subagent, because its wake was over the wake rate, survive the
 * broker being killed: the next broker takes them up again, and the subagent gets each once, in the order they were sent,
 * when it comes back for its owner's next wake.
 */

/** Real broker processes, killed and started again, plus a wake the rate defers by up to a minute. */
const RESTART_TEST_TIMEOUT_MS = 240_000;
/** The third wake in a minute waits for the first to be a minute old, also after a restart: the bounds are kept. */
const DEFERRED_WAKE_WAIT_MS = 90_000;

afterEach(cleanupEndedQueueRestartFixtures);
afterAll(cleanupEndedQueueRestartFixtures);

function recordReleasedWakes(client: Client): string[] {
	const wakes: string[] = [];
	client.on("restoring_recipient_wake", (notice: { readonly childName: string }) => wakes.push(notice.childName));
	return wakes;
}

/** The owner acknowledges the wake and its released child registers again under its authorization. */
async function comeBack(host: Host, ownerSession: Session, childName: string): Promise<Session> {
	await ownerSession.client.acknowledgeReleasedChildWake(childName);
	return resume(host, ownerSession, childName);
}

/** The released child is woken twice for messages, which uses up the wakes one minute allows. */
async function useUpTheMinute(host: Host, ownerSession: Session, sender: Session, childName: string): Promise<void> {
	const wakes = recordReleasedWakes(ownerSession.client);
	for (let round = 0; round < 2; round++) {
		await ownerSession.client.reserveReleasedChildren([{ childName, wake: true }]);
		const sent = sender.client.send(childName, { text: `within the rate ${round}`, wakeEndedRecipient: true });
		await vi.waitFor(() => assert.equal(wakes.length, round + 1), WAIT);
		const child = await comeBack(host, ownerSession, childName);
		assert.equal((await sent).delivered, true);
		const childId = child.client.sessionId;
		await child.client.disconnect();
		await untilGone(ownerSession.client, childId);
	}
}

test(
	"messages queued for a released subagent over its wake rate survive a broker restart and reach it once, in order",
	async () => {
		const host = new Host();
		await host.start();
		const ownerBefore = await owner(host, "released-restart");
		const memory = new EndedQueueMemory();
		const senderBefore = await connect(host, "released-restart-sender", { memory });
		const childName = "subagent-restart-1";
		await useUpTheMinute(host, ownerBefore, senderBefore, childName);

		await ownerBefore.client.reserveReleasedChildren([{ childName, wake: true }]);
		const queued: string[] = [];
		for (const text of ["over the rate 1", "over the rate 2", "over the rate 3"]) {
			const result = await senderBefore.client.send(childName, { text, wakeEndedRecipient: true });
			assert.deepEqual(
				{ queued: result.queued, target: result.target },
				{ queued: true, target: RELEASED_RECIPIENT_TARGET },
				result.reason,
			);
			queued.push(result.id);
		}

		await host.kill();
		await host.start();
		const ownerAfter = await owner(host, "released-restart", ownerBefore);
		const wakes = recordReleasedWakes(ownerAfter.client);
		const senderAfter = await again(host, "released-restart-sender", senderBefore, { memory });
		await ownerAfter.client.reserveReleasedChildren([{ childName, wake: true }]);
		await vi.waitFor(() => assert.deepEqual(wakes, [childName]), { timeout: DEFERRED_WAKE_WAIT_MS, interval: 100 });

		const child = await comeBack(host, ownerAfter, childName);
		const ids = () => child.received.map(({ message }) => message.id);
		await vi.waitFor(() => assert.deepEqual(ids(), queued), WAIT);
		await sleep(SETTLE_MS);
		assert.deepEqual(ids(), queued, "each arrives once, in the order it was sent");
		assert.deepEqual(senderAfter.lost, [], "the next broker kept the messages, so none is reported lost");
		assert.deepEqual(
			senderAfter.received.filter(({ message }) => message.replyError !== undefined),
			[],
			"no message failed",
		);
	},
	RESTART_TEST_TIMEOUT_MS,
);

test(
	"a message still being kept when its send's deadline passes is answered with an unknown outcome, and still reaches the child",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "released-keep-fault-"));
		tempDirs.push(directory);
		const insertGate = join(directory, "insert-gate");
		const host = new Host(join(directory, "shared.db"), undefined, undefined, { insertGate });
		await host.start();
		const ownerSession = await owner(host, "released-keep-fault");
		const sender = await connect(host, "released-keep-fault-sender");
		const childName = "subagent-keep-fault-1";
		await useUpTheMinute(host, ownerSession, sender, childName);
		const wakes = recordReleasedWakes(ownerSession.client);

		await ownerSession.client.reserveReleasedChildren([{ childName, wake: true }]);
		writeFileSync(insertGate, "closed");
		const result = await sender.client.send(childName, { text: "kept late", wakeEndedRecipient: true });
		assert.equal(result.reasonCode, "outcome_unknown", result.reason);
		writeFileSync(insertGate, "open");

		await vi.waitFor(() => assert.deepEqual(wakes, [childName]), { timeout: DEFERRED_WAKE_WAIT_MS, interval: 100 });
		const child = await comeBack(host, ownerSession, childName);
		const ids = () => child.received.map(({ message }) => message.id);
		await vi.waitFor(() => assert.deepEqual(ids(), [result.id]), WAIT);
		await sleep(SETTLE_MS);
		assert.deepEqual(ids(), [result.id], "it arrives once");
	},
	RESTART_TEST_TIMEOUT_MS,
);

test(
	"a message that reaches the child while the store is still counting is answered delivered once, and no row stays behind",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "released-keep-count-"));
		tempDirs.push(directory);
		const shared = join(directory, "shared.db");
		const loadGate = join(directory, "load-gate");
		writeFileSync(loadGate, "closed");
		const host = new Host(shared, undefined, loadGate);
		await host.start();
		const ownerSession = await owner(host, "released-keep-count");
		const sender = await connect(host, "released-keep-count-sender");
		const childName = "subagent-keep-count-1";
		await useUpTheMinute(host, ownerSession, sender, childName);

		await ownerSession.client.reserveReleasedChildren([{ childName, wake: true }]);
		const sending = sender.client.send(childName, { text: "reaches it first", wakeEndedRecipient: true });
		await vi.waitFor(async () => assert.equal((await ownerSession.client.brokerStatus())?.heldSends, 1), WAIT);
		// The child comes back and takes the message while the store has not counted what it keeps.
		const child = await comeBack(host, ownerSession, childName);
		await vi.waitFor(() => assert.equal(child.received.length, 1), WAIT);
		writeFileSync(loadGate, "open");

		const result = await sending;
		assert.equal(result.delivered, true, JSON.stringify(result));
		await sleep(SETTLE_MS);
		const database = new DatabaseSync(shared, { readOnly: true });
		try {
			const kept = database
				.prepare(`SELECT count(*) AS rows FROM ${SHARED_PREFIX}intercom_ended_child_queue WHERE message_id = ?`)
				.get(result.id) as { rows: number };
			assert.equal(kept.rows, 0, "no row is kept for a message that reached its child");
		} finally {
			database.close();
		}
	},
	RESTART_TEST_TIMEOUT_MS,
);
