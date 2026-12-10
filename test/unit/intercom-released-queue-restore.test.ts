import assert from "node:assert/strict";
import type net from "node:net";
import { Socket } from "node:net";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { useTemporaryAgentDir } from "../helpers/temporary-agent-dir.js";

useTemporaryAgentDir();

const { EndedQueueMemory, IntercomClient } = await import("../../packages/intercom/broker/client.js");
const { DepartedChildren, departureKey } = await import("../../packages/intercom/broker/departed-children.js");
const {
	ENDED_CHILD_QUEUE_BYTES_MAX,
	ENDED_CHILD_QUEUE_BYTES_TOTAL_MAX,
	EndedChildQueueCommitUncertainError,
	EndedChildQueueDeadlineError,
	EndedChildQueueFullError,
	EndedChildQueuePreWriteError,
	EndedChildWakeBudget,
} = await import("../../packages/intercom/broker/ended-child-wakes.js");
const { addressesRegisteredChild, releasedKeepFailure, releasedQueueFull } = await import(
	"../../packages/intercom/broker/released-queue.js"
);
const { releasedReservationKey } = await import("../../packages/intercom/broker/released-children.js");
const { RELEASED_RECIPIENT_TARGET, RestoringRecipients } = await import(
	"../../packages/intercom/broker/restoring-recipients.js"
);
type HeldSend = import("../../packages/intercom/broker/restoring-recipients.js").HeldSend;
type RestoredEndedQueue = import("../../packages/intercom/broker/departed-children.js").RestoredEndedQueue;
type WakeSender = import("../../packages/intercom/broker/departed-children.js").WakeSender;
type EndedChildWakeFailure = import("../../packages/intercom/broker/ended-child-wakes.js").EndedChildWakeFailure;
type WakeChainEvidence = import("../../packages/intercom/broker/ended-child-wakes.js").WakeChainEvidence;

/**
 * Messages a broker answered `queued` for a released subagent are kept with the messages for subagents that ended. A
 * restarted broker takes them up again, and the owner's next reservation of the child holds them first, in order.
 */

const OWNER = "owner-session";
const HOST = "owner-host";
const CHILD = "subagent-released-1";

function send(messageId: string, senderId = "peer"): HeldSend {
	return {
		socket: {} as net.Socket,
		senderId,
		messageId,
		clientMessage: {
			type: "send",
			to: CHILD,
			wakeEndedRecipient: true,
			message: { id: messageId, timestamp: 1, content: { text: messageId } },
		},
	};
}

function wakeSender(id = "peer"): WakeSender {
	return {
		id,
		info: { id, name: id, cwd: "/repo", model: "m", pid: 1, startedAt: 1, lastActivity: 1, groups: ["default"] },
		waker: { id, name: id },
	};
}

function restoredQueue(ids: readonly string[], released: boolean): RestoredEndedQueue {
	return {
		ownerSessionId: OWNER,
		ownerHost: HOST,
		childName: CHILD,
		group: "default",
		aliases: [],
		outcome: "stopped",
		messages: "wake",
		...(released ? { released: true as const } : {}),
		sends: ids.map((id) => ({ held: send(id), sender: wakeSender() })),
	};
}

function departedChildren() {
	const failed: EndedChildWakeFailure[] = [];
	const departed = new DepartedChildren(() => {}, undefined, undefined, undefined, {
		failed: (failures) => failed.push(...failures),
		budget: new EndedChildWakeBudget(),
		ownerLive: () => true,
		ownerHost: () => HOST,
		journal: { queued: () => undefined, wake: () => {}, ownerAway: () => {}, rekeyOwner: () => {} },
	});
	return { departed, failed };
}

describe("a released child's messages taken up again after a restart", () => {
	test("its owner's reservation takes them over, in order, and none fails", () => {
		const { departed, failed } = departedChildren();
		departed.restore([restoredQueue(["r1", "r2"], true)], () => OWNER);

		assert.deepEqual(
			departed.restoredReleased().map(({ childName }) => childName),
			[CHILD],
		);
		assert.deepEqual(
			departed.takeRestoredReleased(OWNER, CHILD).map((held) => held.messageId),
			["r1", "r2"],
		);
		assert.deepEqual(departed.supersede(OWNER, CHILD), []);
		assert.deepEqual(failed, [], "no message the reservation took over fails");
		assert.deepEqual(departed.restoredReleased(), []);
	});

	test("messages kept for a subagent that ended are not taken as a released child's", () => {
		const { departed } = departedChildren();
		departed.restore([restoredQueue(["e1"], false)], () => OWNER);

		assert.deepEqual(departed.takeRestoredReleased(OWNER, CHILD), []);
		assert.deepEqual(departed.restoredReleased(), []);
	});
});

describe("a released child's reservation holding messages taken up again", () => {
	let wakes: string[];
	let expired: string[];
	let budget: InstanceType<typeof EndedChildWakeBudget>;

	beforeEach(() => {
		vi.useFakeTimers();
		wakes = [];
		expired = [];
		budget = new EndedChildWakeBudget(() => Date.now());
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	function recipients() {
		const recipients = new RestoringRecipients((held) => expired.push(held.messageId), undefined, {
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
			wake: (wake) => wakes.push(wake.childName),
			deferred: () => {},
		});
		recipients.reserve(releasedReservationKey(CHILD), OWNER, CHILD, "default", [], { dormant: true, wake: true });
		return recipients;
	}

	const sender = { id: "peer", info: wakeSender().info };
	const chain = (): WakeChainEvidence => budget.captureChain(undefined) as WakeChainEvidence;
	const register = (held: InstanceType<typeof RestoringRecipients>) =>
		held
			.consume(undefined, { childName: CHILD, groups: new Set(["default"]), authorizedBy: OWNER })
			.map((send) => send.messageId);

	test("they go first, in order, ahead of a send held since, and the child is asked to wake once", () => {
		const held = recipients();
		const fresh = held.admit(CHILD, sender, send("fresh"), true);
		assert.equal(fresh.kind, "held");
		assert.equal(fresh.kind === "held" ? fresh.wake?.childName : undefined, CHILD);

		const adopted = held.adoptQueued(CHILD, OWNER, [
			{ held: send("r1"), chain: chain() },
			{ held: send("r2"), chain: chain() },
		]);
		assert.deepEqual(adopted, {}, "the wake already asked for covers them");
		assert.deepEqual(register(held), ["r1", "r2", "fresh"]);
	});

	test("taken up on an empty reservation, they ask the owner to wake the child", () => {
		const held = recipients();
		const adopted = held.adoptQueued(CHILD, OWNER, [{ held: send("r1"), chain: chain() }]);
		assert.equal(adopted?.wake?.childName, CHILD);
	});

	test("one without its sender's wake chain waits for the child but never wakes it", () => {
		const held = recipients();
		assert.deepEqual(held.adoptQueued(CHILD, OWNER, [{ held: send("r1") }]), {});
		assert.deepEqual(register(held), ["r1"]);
	});

	test("a new send wakes the child although an earlier message without its sender's chain is held, and both arrive in order", () => {
		const held = recipients();
		assert.deepEqual(held.adoptQueued(CHILD, OWNER, [{ held: send("r1") }]), {});
		const fresh = held.admit(CHILD, sender, send("fresh"), true);
		assert.equal(fresh.kind === "held" ? fresh.wake?.childName : undefined, CHILD, "the new send wakes the child");
		assert.deepEqual(register(held), ["r1", "fresh"]);
	});

	test("their senders were answered, so a sender leaving does not drop them", () => {
		const held = recipients();
		held.adoptQueued(CHILD, OWNER, [{ held: send("r1", "gone-sender"), chain: chain() }]);
		held.dropSender("gone-sender");
		assert.deepEqual(register(held), ["r1"]);
	});

	test("another owner's reservation does not take them", () => {
		const held = recipients();
		assert.equal(held.adoptQueued(CHILD, "someone-else", [{ held: send("r1"), chain: chain() }]), undefined);
		assert.equal(held.heldSendCount, 0);
	});

	test("one dropped after its row could not be kept is no longer held", () => {
		const held = recipients();
		const message = send("m1");
		held.admit(CHILD, sender, message, true);
		assert.equal(held.drop(message), true);
		assert.equal(held.drop(message), false);
		assert.deepEqual(register(held), []);
		assert.deepEqual(expired, []);
	});
});

test("a message queued for a released subagent fails here when the broker that kept it is gone", async () => {
	const memory = new EndedQueueMemory();
	const connected = () => {
		const client = new IntercomClient(undefined, { endedQueue: memory });
		const frames: Array<Record<string, unknown> & { attemptId: string }> = [];
		const socket = new Socket();
		vi.spyOn(socket, "write").mockImplementation((data) => {
			assert.ok(Buffer.isBuffer(data));
			frames.push(JSON.parse(data.subarray(4).toString("utf8")));
			return true;
		});
		client["socket"] = socket;
		client["_sessionId"] = null;
		const receive = (message: object) => client["handleBrokerMessage"](message as never);
		return { client, frames, receive };
	};
	const first = connected();
	first.receive({ type: "registered", sessionId: "sender", instanceId: "broker-a" });
	const sent = first.client.send(CHILD, { text: "hello", messageId: "m1", wakeEndedRecipient: true });
	first.receive({
		type: "queued",
		messageId: "m1",
		attemptId: first.frames[0]!.attemptId,
		target: RELEASED_RECIPIENT_TARGET,
		position: 1,
		timeoutMs: 60_000,
	});
	await sent;

	const next = connected();
	const lost: unknown[] = [];
	next.client.on("ended_queue_lost", (messages: unknown[]) => lost.push(...messages));
	next.receive({ type: "registered", sessionId: "sender", instanceId: "broker-b" });
	assert.deepEqual(lost, [
		{ messageId: "m1", to: CHILD, logicalTarget: CHILD, expectsReply: false, queue: "released" },
	]);
});

describe("keeping a released child's message", () => {
	const MIB = 1024 * 1024;

	test("fits within the bounds of messages kept for subagents, per child and in all", () => {
		assert.equal(releasedQueueFull(MIB, { child: 0, total: 0 }), undefined);
		assert.match(
			releasedQueueFull(ENDED_CHILD_QUEUE_BYTES_MAX + 1, { child: 0, total: 0 }) ?? "",
			/more than the 32 MiB/,
		);
		assert.equal(
			releasedQueueFull(MIB, { child: ENDED_CHILD_QUEUE_BYTES_MAX - MIB, total: 0 }),
			undefined,
			"exactly at the per-child bound it still fits",
		);
		assert.match(
			releasedQueueFull(MIB, { child: ENDED_CHILD_QUEUE_BYTES_MAX - MIB + 1, total: 0 }) ?? "",
			/32 MiB of messages already wait for it/,
		);
		assert.match(
			releasedQueueFull(MIB, { child: 0, total: ENDED_CHILD_QUEUE_BYTES_TOTAL_MAX - MIB + 1 }) ?? "",
			/Intercom already keeps 256 MiB/,
		);
	});

	test("is refused only when nothing was written; any other failure leaves its outcome unknown", () => {
		const target = CHILD;
		assert.equal(releasedKeepFailure(new EndedChildQueueDeadlineError(), target).kind, "refused");
		assert.equal(releasedKeepFailure(new EndedChildQueuePreWriteError(new Error("locked")), target).kind, "refused");
		assert.deepEqual(releasedKeepFailure(new EndedChildQueueFullError(new Error("full"), "no room"), target), {
			kind: "refused",
			reason: "no room",
		});
		assert.deepEqual(releasedKeepFailure(new EndedChildQueueCommitUncertainError(new Error("lost")), target), {
			kind: "unknown",
		});
		assert.deepEqual(releasedKeepFailure(new Error("disk went away after the insert"), target), { kind: "unknown" });
	});

	test("goes to the child that registered only through a name or id it registered with", () => {
		const child = { name: CHILD, id: "b1c2d3e4-0000-4000-8000-000000000001", returnAddress: "child-host" };
		assert.equal(addressesRegisteredChild(CHILD.toUpperCase(), child), true);
		assert.equal(addressesRegisteredChild(child.id, child), true);
		assert.equal(addressesRegisteredChild("child-host", child), true);
		assert.equal(
			addressesRegisteredChild("b1c2d3e4-0000-4000-8000-000000000002", child),
			false,
			"another id its owner kept for it may now be a different live session",
		);
	});
});
