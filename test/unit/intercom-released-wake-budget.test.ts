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
	notHeldAgainReason,
	OWNER_AWAY_MAX_MS,
	RESTORING_RECIPIENT_HOLD_MAX_MS,
	RESTORING_RECIPIENT_HOLD_MS,
	RestoringRecipients,
	type RestoringRecipientWake,
} from "../../packages/intercom/broker/restoring-recipients.js";
import type { SessionInfo } from "../../packages/intercom/types.js";

const OWNER = "owner-1";
const CHILD = "worker-one";
const KEY = releasedReservationKey(CHILD);

let expired: string[];
let wakes: RestoringRecipientWake[];
let answered: Array<{ readonly messageId: string; readonly timeoutMs?: number }>;
let logs: string[];
let budget: EndedChildWakeBudget;

function newRecipients(): RestoringRecipients {
	return new RestoringRecipients((held, reason) => expired.push(`${held.messageId}: ${reason}`), undefined, {
		budget: {
			captureChain: (senderKey) => budget.captureChain(senderKey),
			check: (owner, child, chain) => budget.check(departureKey(owner, child), chain),
			commit: (owner, child, depth) => budget.commit(departureKey(owner, child), depth),
			awoke: (owner, child, depth) => budget.awoke(departureKey(owner, child), depth),
			moved: (from, to, child) => budget.moveKey(departureKey(from, child), departureKey(to, child)),
			chainOfSender: () => budget.captureChain(undefined),
			chainRemainingMs: (chain) => budget.remainingMs(chain),
			chainFrom: (depth, remainingMs) => budget.chainFrom(depth, remainingMs),
		},
		wake: (wake) => wakes.push(wake),
		deferred: (held, timeoutMs) => answered.push({ messageId: held.messageId, timeoutMs }),
		log: (text) => logs.push(text),
	});
}

function sender(id: string): { id: string; info: SessionInfo } {
	return { id, info: { id, cwd: "/repo", model: "m", pid: 1, startedAt: 1, lastActivity: 1, groups: ["default"] } };
}

function send(messageId: string, senderId = "peer"): HeldSend {
	return { socket: {} as net.Socket, senderId, messageId, clientMessage: { type: "send", to: CHILD } };
}

function release(recipients: RestoringRecipients, owner = OWNER, wake = true): void {
	const woken = recipients.reserve(KEY, owner, CHILD, "default", [], { dormant: true, wake });
	if (woken !== undefined) wakes.push(woken);
}

/** A send to the child; a wake it starts at once goes to the owner, as the broker sends it. */
function admit(recipients: RestoringRecipients, messageId: string, chain?: string) {
	const admission = recipients.admit(CHILD, sender("peer"), send(messageId), true, chain);
	if (admission.kind === "held" && admission.wake !== undefined) wakes.push(admission.wake);
	return admission;
}

/** The child comes back for the wake and takes what was held for it. */
function register(recipients: RestoringRecipients, owner = OWNER): string[] {
	return recipients
		.consume(undefined, { childName: CHILD, groups: new Set(["default"]), authorizedBy: owner })
		.map((held) => held.messageId);
}

/** Use up the minute's two wakes of the child. */
function useUpTheMinute(recipients: RestoringRecipients): void {
	for (let round = 0; round < 2; round++) {
		release(recipients);
		admit(recipients, `early-${round}`);
		register(recipients);
	}
}

beforeEach(() => {
	vi.useFakeTimers();
	expired = [];
	wakes = [];
	answered = [];
	logs = [];
	budget = new EndedChildWakeBudget();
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
		// Neither sender waits for the deferred wake: each is answered at once.
		assert.ok(third.kind === "held" && third.deferred === true);
		assert.ok(fourth.kind === "held" && fourth.deferred === true);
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

	test("a wake deferred after sends were already held extends their holds and answers their senders at once", () => {
		const recipients = newRecipients();
		useUpTheMinute(recipients);
		// The child is parked: sends are held without asking anyone to wake it.
		release(recipients, OWNER, false);
		admit(recipients, "m0");
		admit(recipients, "m1");
		assert.equal(wakes.length, 2);
		// Made wakeable while over the rate: the wake is deferred, and both held sends now wait for it.
		release(recipients);
		assert.equal(wakes.length, 2);
		assert.deepEqual(
			answered.map((entry) => entry.messageId),
			["m0", "m1"],
		);
		assert.ok(answered.every((entry) => (entry.timeoutMs ?? 0) > 20_000));
		vi.advanceTimersByTime(60_000);
		assert.equal(wakes.length, 3);
		assert.deepEqual(register(recipients), ["m0", "m1"]);
		assert.deepEqual(expired, []);
	});

	test("a deferred wake keeps the chain its send was admitted with, whatever its sender does later", () => {
		const recipients = newRecipients();
		const senderKey = departureKey("other-owner", "peer-child");
		useUpTheMinute(recipients);
		release(recipients);
		admit(recipients, "m0", senderKey);
		// The sender is woken far down a chain after its send was admitted: the deferred wake still goes out.
		budget.awoke(senderKey, ENDED_CHILD_WAKE_CHAIN_MAX + 2);
		vi.advanceTimersByTime(60_000);
		assert.equal(wakes.length, 3);
		assert.deepEqual(register(recipients), ["m0"]);
		assert.deepEqual(expired, []);
	});

	test("a wall clock that jumps does not shorten a hold that waits for a deferred wake", () => {
		const recipients = newRecipients();
		useUpTheMinute(recipients);
		release(recipients);
		admit(recipients, "m0");
		vi.setSystemTime(Date.now() + 61_000);
		admit(recipients, "m1");
		vi.advanceTimersByTime(60_000);
		assert.equal(wakes.length, 3);
		assert.deepEqual(register(recipients), ["m0", "m1"]);
		assert.deepEqual(expired, []);
	});

	test("an owner that comes back under a new session id keeps what was counted for its child", () => {
		const recipients = newRecipients();
		useUpTheMinute(recipients);
		release(recipients);
		admit(recipients, "m0");
		// The owner's connection closes, and it comes back under a new session id for the child it kept.
		recipients.dropOwner(OWNER, "host-1");
		recipients.adoptOrphans("owner-2", "host-1");
		release(recipients, "owner-2");
		assert.equal(wakes.length, 2, "the minute's wakes are still used up");
		vi.advanceTimersByTime(60_000);
		assert.equal(wakes.length, 3);
		assert.deepEqual(register(recipients, "owner-2"), ["m0"]);
	});

	test("a sender answered at once for a deferred wake may go: its message still reaches the child, in order", () => {
		const recipients = newRecipients();
		useUpTheMinute(recipients);
		release(recipients);
		admit(recipients, "m0");
		admit(recipients, "m1");
		// The sender's connection closes after it was answered; what it sent was accepted, so it is still delivered.
		recipients.dropSender("peer");
		assert.equal(recipients.heldSendCount, 2);
		vi.advanceTimersByTime(60_000);
		assert.equal(wakes.length, 3);
		assert.deepEqual(register(recipients), ["m0", "m1"]);
		assert.deepEqual(expired, []);
	});

	test("a send within the rate is not answered before its delivery", () => {
		const recipients = newRecipients();
		release(recipients);
		const admitted = admit(recipients, "m0");
		assert.ok(admitted.kind === "held" && admitted.deferred === undefined);
		recipients.dropSender("peer");
		assert.equal(recipients.heldSendCount, 0, "a sender that left drops what waited for it");
	});

	test(`an answer to the child's own ask from a session ${ENDED_CHILD_WAKE_CHAIN_MAX + 1} wakes down a chain wakes nobody; one within it wakes the child`, () => {
		const recipients = newRecipients();
		const replierKey = departureKey("other-owner", "replier");
		budget.awoke(replierKey, ENDED_CHILD_WAKE_CHAIN_MAX);
		release(recipients);
		assert.equal(recipients.wakeForAnswer(OWNER, CHILD, budget.captureChain(replierKey)), undefined);
		assert.equal(wakes.length, 0, "past the chain limit, the answer waits for the child's next wake");
		budget.awoke(replierKey, 1);
		assert.deepEqual(recipients.wakeForAnswer(OWNER, CHILD, budget.captureChain(replierKey)), {
			ownerSessionId: OWNER,
			childName: CHILD,
		});
	});

	test("a child woken for a send on another broker counts as woken that far down the chain when it comes back", () => {
		const recipients = newRecipients();
		release(recipients);
		// The owner's broker woke it for a send from another broker, 3 down a chain.
		recipients.noteWakeSent(OWNER, CHILD, 3);
		register(recipients);
		assert.equal(budget.captureChain(departureKey(OWNER, CHILD)).depth, 4, "its next message wakes 4 down");
	});

	test("an answer asked for again without a chain, as when the owner reserves the child again, is as deep as when it came", () => {
		const recipients = newRecipients();
		const replierKey = departureKey("other-owner", "replier");
		budget.awoke(replierKey, ENDED_CHILD_WAKE_CHAIN_MAX);
		release(recipients);
		assert.equal(recipients.wakeForAnswer(OWNER, CHILD, budget.captureChain(replierKey)), undefined);
		release(recipients);
		assert.equal(recipients.wakeForAnswer(OWNER, CHILD), undefined, "the replay is refused as the answer was");
		assert.equal(wakes.length, 0);
	});

	test("an answer whose replier's chain is not known any more, as after a broker restart, waits for the child's next wake", () => {
		const recipients = newRecipients();
		release(recipients);
		assert.equal(recipients.wakeForAnswer(OWNER, CHILD, "unknown"), undefined);
		assert.equal(wakes.length, 0);
		// Once the chain of an answer is known, an answer asked for again without it wakes the child within it.
		assert.deepEqual(recipients.wakeForAnswer(OWNER, CHILD, budget.captureChain(undefined)), {
			ownerSessionId: OWNER,
			childName: CHILD,
		});
		release(recipients, OWNER, false);
		release(recipients);
		assert.deepEqual(
			recipients.wakeForAnswer(OWNER, CHILD, "unknown"),
			{ ownerSessionId: OWNER, childName: CHILD },
			"asked for again, it wakes the child within the chain kept for it",
		);
	});

	test("an answer held before the owner is back, as after a broker restart, wakes the child within its replier's chain once the owner reserves it", () => {
		const recipients = newRecipients();
		const deepKey = departureKey("other-owner", "deep-replier");
		budget.awoke(deepKey, ENDED_CHILD_WAKE_CHAIN_MAX);
		// No reservation yet: the owner is not back. A reply from a session that starts no chain is kept for it.
		recipients.rememberAnswerChain(OWNER, CHILD, budget.captureChain(undefined));
		release(recipients);
		assert.deepEqual(recipients.wakeForAnswer(OWNER, CHILD, "unknown"), { ownerSessionId: OWNER, childName: CHILD });

		// One from a chain past the limit stays past it when the owner reserves the child.
		const other = "worker-two";
		recipients.rememberAnswerChain(OWNER, other, budget.captureChain(deepKey));
		recipients.reserve(releasedReservationKey(other), OWNER, other, "default", [], { dormant: true, wake: true });
		assert.equal(recipients.wakeForAnswer(OWNER, other, "unknown"), undefined);
	});
});

describe("a send held for a released child whose wake went out is never failed by its hold running out", () => {
	const DAY_MS = 24 * 60 * 60 * 1000;

	/** The child is released, a send asks to wake it, and the wake is written to the owner. */
	function wokenFor(recipients: RestoringRecipients, messageId: string) {
		release(recipients);
		const admitted = admit(recipients, messageId);
		assert.ok(admitted.kind === "held" && admitted.wake !== undefined, "its sender waits while the child is woken");
		recipients.wakeWentOut(OWNER, CHILD);
	}

	test("its hold running out, it is answered queued and waits for the child with no deadline; the child takes it when it registers", () => {
		const recipients = newRecipients();
		wokenFor(recipients, "first");
		vi.advanceTimersByTime(RESTORING_RECIPIENT_HOLD_MS + 1);
		assert.deepEqual(answered, [{ messageId: "first", timeoutMs: undefined }]);
		assert.deepEqual(recipients.extendHolds(CHILD, OWNER), [], "the owner's confirmation has no deadline to extend");
		vi.advanceTimersByTime(DAY_MS);
		assert.deepEqual(expired, []);
		assert.deepEqual(register(recipients), ["first"]);
		assert.deepEqual(logs, [
			`Intercom: a message queued for released subagent ${JSON.stringify(CHILD)} after its hold ran out is handed on: the subagent registered`,
		]);
	});

	test("with the owner's confirmation of the wake, it waits past the longer hold too", () => {
		const recipients = newRecipients();
		wokenFor(recipients, "first");
		assert.equal(recipients.extendHolds(CHILD, OWNER)?.length, 1);
		vi.advanceTimersByTime(RESTORING_RECIPIENT_HOLD_MAX_MS + 1);
		assert.deepEqual(answered, [{ messageId: "first", timeoutMs: undefined }]);
		assert.deepEqual(recipients.extendHolds(CHILD, OWNER), [], "nothing left to extend");
		vi.advanceTimersByTime(DAY_MS);
		assert.deepEqual(expired, []);
		assert.deepEqual(register(recipients), ["first"]);
	});

	test("a send whose child's wake never went out fails when its hold runs out, as before", () => {
		const recipients = newRecipients();
		release(recipients);
		admit(recipients, "first");
		recipients.wakeWentOut("another-owner", CHILD);
		vi.advanceTimersByTime(RESTORING_RECIPIENT_HOLD_MS + 1);
		assert.deepEqual(answered, []);
		assert.equal(expired.length, 1);
		assert.match(expired[0] ?? "", /^first: /);
	});

	test("its owner ending the reservation while it is queued ends it with the owner's reason", () => {
		const recipients = newRecipients();
		wokenFor(recipients, "first");
		vi.advanceTimersByTime(RESTORING_RECIPIENT_HOLD_MS + 1);
		const ended = recipients.release(KEY, OWNER, "it was stopped");
		assert.deepEqual(
			ended?.held.map((held) => held.messageId),
			["first"],
		);
		assert.ok(ended?.gone !== undefined, "returned with the gone refusal for its sender");
		assert.deepEqual(logs, [
			`Intercom: a message queued for released subagent ${JSON.stringify(CHILD)} after its hold ran out failed: the session that launched it gave it up`,
		]);
	});

	test("its owner away, it waits for the owner as long as an owner may be away, then fails", () => {
		const recipients = newRecipients();
		wokenFor(recipients, "first");
		vi.advanceTimersByTime(RESTORING_RECIPIENT_HOLD_MS + 1);
		assert.deepEqual(recipients.dropOwner(OWNER, "owner-host"), [], "kept for its owner's host session");
		vi.advanceTimersByTime(OWNER_AWAY_MAX_MS - 1_000);
		assert.deepEqual(expired, []);
		vi.advanceTimersByTime(2_000);
		assert.equal(expired.length, 1);
		assert.match(expired[0] ?? "", /^first: /);
		assert.deepEqual(logs, [
			`Intercom: a message queued for released subagent ${JSON.stringify(CHILD)} after its hold ran out failed: the session that launched it was away for 7 days`,
		]);
	});

	test("its owner back, the 7 days count again from its next absence", () => {
		const recipients = newRecipients();
		wokenFor(recipients, "first");
		vi.advanceTimersByTime(RESTORING_RECIPIENT_HOLD_MS + 1);
		recipients.dropOwner(OWNER, "owner-host");
		vi.advanceTimersByTime(OWNER_AWAY_MAX_MS - DAY_MS);
		recipients.adoptOrphans(OWNER, "owner-host");
		vi.advanceTimersByTime(2 * DAY_MS);
		assert.deepEqual(expired, [], "back, its owner is not away");
		recipients.dropOwner(OWNER, "owner-host");
		vi.advanceTimersByTime(OWNER_AWAY_MAX_MS - DAY_MS);
		assert.deepEqual(expired, [], "away again for less than 7 days without a break");
		vi.advanceTimersByTime(DAY_MS + 1_000);
		assert.equal(expired.length, 1);
	});

	test("its owner ending the reservation without the child registering fails it, never routing it again by name", () => {
		const recipients = newRecipients();
		wokenFor(recipients, "first");
		admit(recipients, "second");
		vi.advanceTimersByTime(RESTORING_RECIPIENT_HOLD_MS + 1);
		const ended = recipients.release(KEY, OWNER, undefined);
		assert.deepEqual(ended?.held, [], "nothing accepted is handed back for routing by its name");
		assert.deepEqual(expired, [`first: ${notHeldAgainReason(CHILD)}`, `second: ${notHeldAgainReason(CHILD)}`]);
	});

	test("its owner leaving for good fails it, never routing it again by name", () => {
		const recipients = newRecipients();
		wokenFor(recipients, "first");
		vi.advanceTimersByTime(RESTORING_RECIPIENT_HOLD_MS + 1);
		assert.deepEqual(recipients.dropOwner(OWNER), []);
		assert.deepEqual(expired, [`first: ${notHeldAgainReason(CHILD)}`]);
	});

	test("taken up again after a restart, an accepted send waits for the child with no deadline", () => {
		const recipients = newRecipients();
		release(recipients, OWNER, false);
		// One answered while its wake was deferred, one whose hold ran out after its wake: both accepted, both kept.
		const restored = [send("deferred"), send("past-hold")];
		assert.deepEqual(
			recipients.adoptQueued(
				CHILD,
				OWNER,
				restored.map((held) => ({ held })),
			),
			{},
		);
		vi.advanceTimersByTime(DAY_MS);
		assert.deepEqual(expired, []);
		release(recipients);
		assert.deepEqual(register(recipients), ["deferred", "past-hold"]);
	});

	test("parked again, a send whose hold runs out fails as before, until the next wake goes out", () => {
		const recipients = newRecipients();
		wokenFor(recipients, "first");
		release(recipients, OWNER, false);
		vi.advanceTimersByTime(RESTORING_RECIPIENT_HOLD_MS + 1);
		assert.deepEqual(answered, []);
		assert.equal(expired.length, 1);
	});
});
