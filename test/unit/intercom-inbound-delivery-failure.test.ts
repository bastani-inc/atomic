import assert from "node:assert/strict";
import { test } from "vitest";
import {
	createInboundDeliveryFailureHandler,
	InboundAdmissionRefusal,
	sendInboundDeliveryFailure,
} from "../../packages/intercom/inbound-delivery-failure.js";
import { InboundMessageAdmission } from "../../packages/intercom/inbound-message-admission.js";
import { routeIncomingReply } from "../../packages/intercom/reply-routing.js";
import { ReplyTracker } from "../../packages/intercom/reply-tracker.js";
import { ReplyWaiterRegistry } from "../../packages/intercom/reply-waiter.js";
import type { Message, SessionInfo } from "../../packages/intercom/types.js";
import { sleep } from "../helpers/runtime.js";

const asker: SessionInfo = {
	id: "asking-session",
	name: "asking-session",
	cwd: "/repo",
	model: "test",
	pid: 1,
	startedAt: 1,
	lastActivity: 1,
};
const target: SessionInfo = {
	...asker,
	id: "target-session",
	name: "target-session",
};
const ask: Message = {
	id: "mid-turn-ask",
	timestamp: 1,
	expectsReply: true,
	content: { text: "Can you review this?" },
};

test("a destination-side admission failure rejects the exact ask without its long timeout", async () => {
	const waiter = new ReplyWaiterRegistry();
	const admission = waiter.begin(target.id, ask.id);
	assert.equal(admission.ok, true);
	if (!admission.ok) throw new Error("reply waiter admission failed");
	const pending = admission.wait.promise;
	const tracker = new ReplyTracker();
	tracker.recordIncomingMessage(asker, ask);
	const started = performance.now();
	const client = {
		isConnected: () => true,
		async send(to: string, options: { text: string; replyTo?: string; replyError?: string }) {
			assert.equal(to, asker.id);
			const routed = routeIncomingReply(waiter.pending(), target, {
				id: "delivery-failure",
				timestamp: Date.now(),
				replyTo: options.replyTo,
				replyError: options.replyError,
				content: { text: options.text },
			});
			assert.equal(routed, true);
			return { id: "delivery-failure", delivered: true };
		},
	} as never;
	const sent = await sendInboundDeliveryFailure(
		{ from: asker, message: ask, bodyText: ask.content.text },
		new InboundAdmissionRefusal("Intercom session retired before inbound delivery"),
		tracker,
		client,
		() => client,
		() => true,
		"Subagent could not admit intercom ask",
	);

	assert.equal(sent, true);
	const reply = await pending;
	assert.equal(
		reply.replyError,
		"Subagent could not admit intercom ask: Intercom session retired before inbound delivery",
	);
	assert.ok(performance.now() - started < 1_000);
	assert.equal(waiter.has(), false);
	assert.equal(tracker.listPending().length, 0);
});

test("failure settlement is awaited and sends one correlated error across duplicate callbacks", async () => {
	const inbound = new InboundMessageAdmission();
	const reserved = inbound.admit(asker, ask);
	assert.equal(reserved.kind, "reserved");
	if (reserved.kind !== "reserved") throw new Error("inbound admission failed");
	const tracker = new ReplyTracker();
	const replyContext = tracker.recordIncomingMessage(asker, ask);
	let sends = 0;
	const client = {
		isConnected: () => true,
		async send() {
			sends += 1;
			await sleep(10);
			return { id: "failure", delivered: true };
		},
	} as never;
	const finish = createInboundDeliveryFailureHandler({
		entry: { from: asker, message: ask, bodyText: ask.content.text },
		admission: inbound,
		reservation: reserved.reservation,
		tracker,
		replyContext,
		receivingClient: client,
		currentClient: () => client,
		isCurrent: () => true,
		commit: () => inbound.commit(reserved.reservation),
	});

	await Promise.all([finish(new Error("retired")), finish(new Error("duplicate callback"))]);
	assert.equal(sends, 1);
	assert.equal(inbound.admit(asker, ask).kind, "duplicate");
	assert.deepEqual(tracker.listPending(), []);
});

/** A client that records what it sends and reports it delivered. */
function recordingClient(sent: string[]) {
	return {
		isConnected: () => true,
		async send(_to: string, options: { text: string }) {
			sent.push(options.text);
			return { id: "failure", delivered: true };
		},
	} as never;
}

test("an admission failure's own details stay with the recipient; its sender reads a fixed reason", async () => {
	const tracker = new ReplyTracker();
	tracker.recordIncomingMessage(asker, ask);
	const sent: string[] = [];
	const client = recordingClient(sent);

	const replied = await sendInboundDeliveryFailure(
		{ from: asker, message: ask, bodyText: ask.content.text },
		new Error("EACCES: permission denied, open '/home/alice/.atomic/agent/sessions/private.jsonl'"),
		tracker,
		client,
		() => client,
		() => true,
		"Recipient could not admit intercom ask",
	);

	assert.equal(replied, true);
	assert.deepEqual(sent, ["Recipient could not admit intercom ask: the recipient could not take the message"]);
});

test("no failure reply goes out once the receiving client or session is no longer current", async () => {
	const sent: string[] = [];
	const received = recordingClient(sent);
	const reconnected = recordingClient(sent);
	const failure = new InboundAdmissionRefusal("Intercom session retired before inbound delivery");
	const reply = (currentClient: never, isCurrent: boolean) =>
		sendInboundDeliveryFailure(
			{ from: asker, message: ask, bodyText: ask.content.text },
			failure,
			new ReplyTracker(),
			received,
			() => currentClient,
			() => isCurrent,
			"Recipient could not admit intercom ask",
		);

	assert.equal(await reply(reconnected, true), false, "the client the message arrived on was replaced");
	assert.equal(await reply(received, false), false, "the session that received it has ended");
	assert.deepEqual(sent, []);
	assert.equal(await reply(received, true), true);
	assert.equal(sent.length, 1);
});
