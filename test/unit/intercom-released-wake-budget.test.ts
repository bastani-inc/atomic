import assert from "node:assert/strict";
import type net from "node:net";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { departureKey } from "../../packages/intercom/broker/departed-children.js";
import {
	ENDED_CHILD_WAKE_CHAIN_MAX,
	ENDED_CHILD_WAKE_WINDOW_MS,
	EndedChildWakeBudget,
} from "../../packages/intercom/broker/ended-child-wakes.js";
import { releasedReservationKey } from "../../packages/intercom/broker/released-children.js";
import {
	type HeldSend,
	RestoringRecipients,
	type RestoringRecipientWake,
} from "../../packages/intercom/broker/restoring-recipients.js";
import type { SessionInfo } from "../../packages/intercom/types.js";

const OWNER = "owner-1";
const CHILD = "worker-one";
const KEY = releasedReservationKey(CHILD);

let expired: string[];
let wakes: RestoringRecipientWake[];
let budget: EndedChildWakeBudget;

function newRecipients(): RestoringRecipients {
	return new RestoringRecipients((held, reason) => expired.push(`${held.messageId}: ${reason}`), undefined, {
		budget: {
			check: (owner, child, chain) => budget.check(departureKey(owner, child), chain),
			commit: (owner, child, depth) => budget.commit(departureKey(owner, child), depth),
			awoke: (owner, child, depth) => budget.awoke(departureKey(owner, child), depth),
		},
		wake: (wake) => wakes.push(wake),
	});
}

function sender(id: string): { id: string; info: SessionInfo } {
	return { id, info: { id, cwd: "/repo", model: "m", pid: 1, startedAt: 1, lastActivity: 1, groups: ["default"] } };
}

function send(messageId: string, senderId = "peer"): HeldSend {
	return { socket: {} as net.Socket, senderId, messageId, clientMessage: { type: "send", to: CHILD } };
}

function release(recipients: RestoringRecipients): void {
	recipients.reserve(KEY, OWNER, CHILD, "default", [], { dormant: true, wake: true });
}

/** A send to the child; a wake it starts at once goes to the owner, as the broker sends it. */
function admit(recipients: RestoringRecipients, messageId: string, chain?: string) {
	const admission = recipients.admit(CHILD, sender("peer"), send(messageId), true, chain);
	if (admission.kind === "held" && admission.wake !== undefined) wakes.push(admission.wake);
	return admission;
}

/** The child comes back for the wake and takes what was held for it. */
function register(recipients: RestoringRecipients): string[] {
	return recipients
		.consume(undefined, { childName: CHILD, groups: new Set(["default"]), authorizedBy: OWNER })
		.map((held) => held.messageId);
}

beforeEach(() => {
	vi.useFakeTimers();
	expired = [];
	wakes = [];
	budget = new EndedChildWakeBudget(() => Date.now());
});

afterEach(() => {
	vi.useRealTimers();
});

describe("wakes of released children share the wake bounds of ended children", () => {
	test("a burst over the wake rate wakes at most the budget, and every message reaches the child later, in order", () => {
		const recipients = newRecipients();
		const delivered: string[] = [];
		let next = 0;
		// Each round releases the child, sends it one message, and lets it come back for it.
		for (let round = 0; round < 2; round++) {
			release(recipients);
			const admitted = admit(recipients, `m${next++}`);
			assert.equal(admitted.kind, "held");
			assert.ok(
				admitted.kind === "held" && admitted.wake !== undefined,
				"within the rate, the send wakes the child",
			);
			delivered.push(...register(recipients));
		}
		assert.equal(wakes.length, 2);

		// A third wake within the minute is over the rate: the sends are held, not failed, and no wake goes out yet.
		release(recipients);
		const third = admit(recipients, `m${next++}`);
		const fourth = admit(recipients, `m${next++}`);
		assert.equal(third.kind, "held");
		assert.equal(fourth.kind, "held");
		assert.ok(third.kind === "held" && third.wake === undefined);
		assert.ok(third.kind === "held" && third.timeoutMs > 20_000, "the hold covers the deferral");
		assert.equal(wakes.length, 2);

		// The wake goes out once the rate allows it, before any held send expires.
		vi.advanceTimersByTime(60_000);
		assert.equal(wakes.length, 3);
		assert.deepEqual(expired, []);
		delivered.push(...register(recipients));

		assert.deepEqual(delivered, ["m0", "m1", "m2", "m3"]);
		assert.deepEqual(expired, []);
	});

	test("wakes keep to two a minute and six in ten minutes, and every message still arrives, in order", () => {
		const recipients = newRecipients();
		const wokenAt: number[] = [];
		const delivered: string[] = [];
		for (let round = 0; round < 10; round++) {
			release(recipients);
			const before = wakes.length;
			admit(recipients, `m${round}`);
			// The child comes back only after its wake goes out, however long the bounds defer it.
			for (let waited = 0; wakes.length === before && waited < 2 * ENDED_CHILD_WAKE_WINDOW_MS; waited += 1_000)
				vi.advanceTimersByTime(1_000);
			assert.equal(wakes.length, before + 1, `round ${round} woke the child`);
			wokenAt.push(Date.now());
			delivered.push(...register(recipients));
		}
		const within = (ms: number, at: number) => wokenAt.filter((other) => other <= at && at - other < ms).length;
		for (const at of wokenAt) {
			assert.ok(within(60_000, at) <= 2, "at most two wakes in a minute");
			assert.ok(within(ENDED_CHILD_WAKE_WINDOW_MS, at) <= 6, "at most six wakes in ten minutes");
		}
		assert.deepEqual(expired, []);
		assert.deepEqual(
			delivered,
			Array.from({ length: 10 }, (_, i) => `m${i}`),
		);
	});

	test(`a send from a chain of ${ENDED_CHILD_WAKE_CHAIN_MAX + 1} wakes is refused with the reason, and wakes nobody`, () => {
		const recipients = newRecipients();
		const senderKey = departureKey("other-owner", "peer-child");
		budget.awoke(senderKey, ENDED_CHILD_WAKE_CHAIN_MAX);
		release(recipients);
		const refused = admit(recipients, "m0", senderKey);
		assert.equal(refused.kind, "refused");
		assert.match(refused.kind === "refused" ? refused.reason : "", /wakes stop at 4 in a row/);
		assert.equal(wakes.length, 0);
		assert.equal(recipients.heldSendCount, 0);
	});

	test("a released child that comes back from a wake is one wake further down the chain", () => {
		const recipients = newRecipients();
		const senderKey = departureKey("other-owner", "peer-child");
		budget.awoke(senderKey, 2);
		release(recipients);
		admit(recipients, "m0", senderKey);
		assert.equal(wakes.length, 1);
		assert.deepEqual(register(recipients), ["m0"]);
		assert.equal(budget.captureChain(departureKey(OWNER, CHILD)).depth, 4);
	});
});
