import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, test, vi } from "vitest";
import {
	KNOWN_SESSION_REFRESH_INTERVAL_MS,
	LOCAL_RETRY_LOOKUP_BOUND_MS,
	OFFLINE_SESSION_TARGET,
	PRESENCE_REGISTRATION_BOUND_MS,
} from "../../packages/intercom/broker/multinode-router.js";
import {
	BROKER_LEASE_RENEW_INTERVAL_MS,
	KNOWN_SESSION_RETENTION_MS,
	OUTBOX_CLAIM_STALE_AFTER_MS,
} from "../../packages/intercom/broker/multinode-state-store.js";
import { releasedReservationKey } from "../../packages/intercom/broker/released-children.js";
import { RESTORING_RECIPIENT_HOLD_MS } from "../../packages/intercom/broker/restoring-recipients.js";
import { buildMessageSendSignature } from "../../packages/intercom/broker/send-signature.js";
import type { WakeUpBus } from "../../packages/intercom/broker/wake-up-bus.js";
import { normalizeGroup } from "../../packages/intercom/group.js";
import { NON_AGENT_RECIPIENT_REFUSAL, terminalChildAskRefusal } from "../../packages/intercom/recipient-purpose.js";
import {
	BUS_POLL_INTERVAL_MS,
	CROSS_NODE_WAIT_MS,
	cleanups,
	cluster,
	framesOf,
	message,
	messageFrames,
	outcomeOf,
	reasonOf,
	runCleanups,
	startConnectionTracking,
	stopConnectionTracking,
	waitFor,
	waitOffline,
} from "./intercom-multinode-broker-routing-helpers.js";
import { holdSendForRestoringChild } from "./intercom-multinode-routing-fixtures.js";

/** The refusal an ask to the terminal subagent these tests name "child" gets. */
const TERMINAL_CHILD_REFUSAL = terminalChildAskRefusal("child");

async function heldSendRoundTrip(wrapBus?: (node: number, bus: WakeUpBus) => WakeUpBus) {
	const { b, sender, sent, connectChild } = await holdSendForRestoringChild(wrapBus);
	const heldAt = Date.now();
	const child = await connectChild();
	const frame = await waitFor(() => messageFrames(child, sent.id)[0], RESTORING_RECIPIENT_HOLD_MS);
	assert.deepEqual(frame, { type: "message", from: sender.info, message: sent });
	b.router.received(child, sent.id);
	const outcome = await waitFor(() => outcomeOf(sender, sent.id));
	return { outcome, elapsedMs: Date.now() - heldAt };
}

afterEach(runCleanups);

beforeEach(startConnectionTracking);

afterEach(stopConnectionTracking);

test("a remote send writes the frame a local send writes and reports delivered only after the recipient saves it", async () => {
	const [a, b] = await cluster();
	const sender = await a!.connect("sender");
	const recipient = await b!.connect("recipient");
	const sent = message({ source: { subagentRunId: "run-1", subagentAgent: "worker", subagentIndex: 0 } });
	a!.send(sender, "recipient", sent);

	const [frame] = await waitFor(() =>
		messageFrames(recipient, sent.id).length > 0 ? messageFrames(recipient, sent.id) : undefined,
	);
	assert.deepEqual(frame, { type: "message", from: sender.info, message: sent });
	const row = await a!.opened.state.outbox.read(sent.id);
	assert.equal(row.status, "found");
	if (row.status === "found") {
		assert.equal(row.row.state, "claimed", "written but not yet saved by the recipient");
		const signature = buildMessageSendSignature(
			"recipient",
			sent,
			sender.registrationReturnAddress ?? sender.info.id,
		);
		assert.equal(row.row.digest, createHash("sha256").update(signature).digest("hex"), "unkeyed SHA-256 digest");
	}
	assert.equal(outcomeOf(sender, sent.id), undefined, "no outcome before the recipient's received");

	assert.equal(b!.router.received(recipient, sent.id), true);
	const outcome = await waitFor(() => outcomeOf(sender, sent.id));
	assert.equal(outcome.type, "delivered");
	assert.equal(messageFrames(recipient, sent.id).length, 1);
});

test("an ask routes its reply back on the reverse route, retargets nothing, and a second reply is refused", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker");
	const replier = await b!.connect("replier");
	const ask = message({ expectsReply: true });
	const attemptId = randomUUID();
	a!.dispatch(
		asker.socket,
		{ type: "send", to: "replier", message: ask, attemptId, resolveReplyTarget: true },
		asker.info.id,
	);
	await waitFor(() => messageFrames(replier, ask.id)[0]);
	assert.deepEqual(
		framesOf(asker).find((frame) => frame.type === "question_target"),
		{ type: "question_target", messageId: ask.id, attemptId, sessionId: replier.info.id },
	);
	b!.router.received(replier, ask.id);
	assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "delivered");

	const reply = message({ replyTo: ask.id, content: { text: "all green" } });
	b!.send(replier, asker.info.id, reply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const [replyFrame] = await waitFor(() =>
		messageFrames(asker, reply.id).length > 0 ? messageFrames(asker, reply.id) : undefined,
	);
	assert.deepEqual(replyFrame, { type: "message", from: replier.info, message: reply });
	a!.router.received(asker, reply.id);
	assert.equal((await waitFor(() => outcomeOf(replier, reply.id))).type, "delivered");

	const again = message({ replyTo: ask.id, content: { text: "again" } });
	b!.send(replier, asker.info.id, again, { requirePendingReply: true });
	const refused = await waitFor(() => outcomeOf(replier, again.id));
	assert.equal(refused.type, "delivery_failed");
	assert.equal(
		refused.type === "delivery_failed" && refused.reason,
		"Pending question route does not authorize this public reply",
	);
	assert.deepEqual(messageFrames(asker, again.id), []);
});

test("a supervisor send reaches its supervisor on another node on the supervisor channel", async () => {
	const [a, b] = await cluster();
	const supervisor = await b!.connect("supervisor", { group: "parent" });
	const child = await a!.connect("child", { group: "isolated-child", supervisorId: supervisor.info.id });
	const sent = message();
	a!.dispatch(
		child.socket,
		{ type: "supervisor_send", to: supervisor.info.id, message: sent, attemptId: randomUUID() },
		child.info.id,
	);
	const frame = await waitFor(() => messageFrames(supervisor, sent.id)[0]);
	assert.deepEqual(frame, { type: "message", from: child.info, message: sent, channel: "supervisor" });
	b!.router.received(supervisor, sent.id);
	assert.equal((await waitFor(() => outcomeOf(child, sent.id))).type, "delivered");
});

test("a supervisor's reply by name reaches its child in another group on another node, live or offline", async () => {
	const [a, b] = await cluster();
	const supervisor = await b!.connect("supervisor", { group: "parent" });
	const child = await a!.connect("isolated-child", { group: "isolated-child", supervisorId: supervisor.info.id });
	const sent = message();
	a!.dispatch(
		child.socket,
		{ type: "supervisor_send", to: supervisor.info.id, message: sent, attemptId: randomUUID() },
		child.info.id,
	);
	await waitFor(() => messageFrames(supervisor, sent.id)[0]);
	b!.router.received(supervisor, sent.id);

	const reply = message({ replyTo: sent.id, content: { text: "by name" } });
	b!.send(supervisor, "isolated-child", reply);
	await waitFor(() => messageFrames(child, reply.id)[0]);
	a!.router.received(child, reply.id);
	assert.equal((await waitFor(() => outcomeOf(supervisor, reply.id))).type, "delivered");

	a!.leave(child);
	await waitOffline(a!, child);
	const offline = message({ replyTo: sent.id, content: { text: "by name, offline" } });
	b!.send(supervisor, "isolated-child", offline);
	assert.equal((await waitFor(() => outcomeOf(supervisor, offline.id))).type, "queued");

	const unrelated = message({ content: { text: "no reply relationship" } });
	b!.send(supervisor, "isolated-child", unrelated);
	const refused = await waitFor(() => outcomeOf(supervisor, unrelated.id));
	assert.equal(refused.type === "delivery_failed" && refused.reason, "Session not found");
});

test("a remote session in another group is refused exactly as a local one is", async () => {
	const [a, b] = await cluster();
	const sender = await a!.connect("sender", { group: "team" });
	const isolated = await b!.connect("isolated", { group: "elsewhere" });
	const sent = message();
	a!.send(sender, isolated.info.id, sent);
	const refused = await waitFor(() => outcomeOf(sender, sent.id));
	assert.deepEqual(
		{ type: refused.type, reason: refused.type === "delivery_failed" ? refused.reason : undefined },
		{ type: "delivery_failed", reason: "Target session is in a different intercom group" },
	);
	assert.deepEqual(framesOf(isolated), []);
});

test("a session that quit is queued for at once and delivered when it reconnects on any broker, then reported delivered", async () => {
	const [a, b, c] = await cluster(3);
	const sender = await a!.connect("sender");
	const recipient = await b!.connect("recipient");
	const returnAddress = recipient.registrationReturnAddress!;
	b!.leave(recipient);
	const sent = message();
	await vi.waitFor(
		async () => {
			const lease = await a!.opened.state.leases.listLive("presence", 30_000);
			assert.ok(
				!lease.some((entry) => entry.subject.kind === "presence" && entry.subject.session.id === recipient.info.id),
			);
		},
		{ timeout: CROSS_NODE_WAIT_MS },
	);
	a!.send(sender, "recipient", sent);
	const queued = await waitFor(() => outcomeOf(sender, sent.id));
	assert.equal(queued.type, "queued");
	assert.equal(queued.type === "queued" && queued.target, OFFLINE_SESSION_TARGET);
	assert.equal(queued.type === "queued" && queued.position, 1);

	const back = await c!.connect("recipient", { returnAddress, id: recipient.info.id });
	const frame = await waitFor(() => messageFrames(back, sent.id)[0]);
	assert.deepEqual(frame, { type: "message", from: sender.info, message: sent });
	c!.router.received(back, sent.id);
	await waitFor(() => framesOf(sender).find((entry) => entry.type === "delivered" && entry.messageId === sent.id));
});

test("a target no presence lease and no known session names is not found, as on a single node", async () => {
	const [a] = await cluster(1);
	const sender = await a!.connect("sender");
	const plain = message();
	a!.send(sender, randomUUID(), plain);
	const failed = await waitFor(() => outcomeOf(sender, plain.id));
	assert.deepEqual(
		{ type: failed.type, reason: failed.type === "delivery_failed" ? failed.reason : undefined },
		{ type: "delivery_failed", reason: "Session not found" },
	);
});

test("a send held through one broker for a child restored on another gets send_held and is delivered after it registers", async () => {
	const { outcome } = await heldSendRoundTrip();
	assert.equal(outcome.type, "delivered");
});

test("a queued message with an unrelated replyTo is refused when its recipient left the sender's group in transit", async () => {
	const [a, b, c] = await cluster(3);
	const sender = await a!.connect("sender", { group: "team" });
	const recipient = await b!.connect("recipient", { group: "team" });
	b!.leave(recipient);
	await waitOffline(a!, recipient);
	const sent = message({ replyTo: "no-such-question" });
	a!.send(sender, "recipient", sent);
	assert.equal((await waitFor(() => outcomeOf(sender, sent.id))).type, "queued");

	const back = await c!.connect("recipient", {
		group: "team",
		groups: ["elsewhere"],
		returnAddress: recipient.registrationReturnAddress!,
		id: recipient.info.id,
	});
	const refused = await waitFor(() =>
		framesOf(sender).find((frame) => frame.type === "delivery_failed" && frame.messageId === sent.id),
	);
	assert.equal(reasonOf(refused), "Target session is in a different intercom group");
	assert.deepEqual(messageFrames(back, sent.id), []);
});

test("an ask queued for an offline session that reconnects on the asker's broker can be answered there", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker");
	const replier = await b!.connect("replier");
	b!.leave(replier);
	await waitOffline(a!, replier);
	const ask = message({ expectsReply: true });
	a!.send(asker, "replier", ask);
	assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "queued");

	const back = await a!.connect("replier", { returnAddress: replier.registrationReturnAddress!, id: replier.info.id });
	await waitFor(() => messageFrames(back, ask.id)[0]);
	a!.router.received(back, ask.id);
	await waitFor(() => framesOf(asker).find((frame) => frame.type === "delivered" && frame.messageId === ask.id));

	const reply = message({ replyTo: ask.id, content: { text: "answered locally" } });
	a!.send(back, asker.info.id, reply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const frame = await waitFor(() => messageFrames(asker, reply.id)[0] ?? reasonOf(outcomeOf(back, reply.id)));
	assert.deepEqual(frame, { type: "message", from: back.info, message: reply });
});

test("a same-id retry of a message delivered across nodes is not delivered again after its recipient moves to the sender's broker", async () => {
	const [a, b] = await cluster();
	const sender = await a!.connect("sender");
	const recipient = await b!.connect("recipient");
	const sent = message();
	a!.send(sender, "recipient", sent);
	await waitFor(() => messageFrames(recipient, sent.id)[0]);
	b!.router.received(recipient, sent.id);
	assert.equal((await waitFor(() => outcomeOf(sender, sent.id))).type, "delivered");

	b!.leave(recipient);
	const back = await a!.connect("recipient", {
		returnAddress: recipient.registrationReturnAddress!,
		id: recipient.info.id,
	});
	a!.send(sender, "recipient", sent);
	const outcomes = await waitFor(() => {
		const all = framesOf(sender).filter(
			(frame) => (frame.type === "delivered" || frame.type === "delivery_failed") && frame.messageId === sent.id,
		);
		return all.length >= 2 ? all : undefined;
	});
	assert.equal(outcomes[1]?.type, "delivered");
	assert.deepEqual(messageFrames(back, sent.id), []);
});

test("a local send is delivered at once when the shared database stops answering its retry lookup, and only once", async () => {
	const [a] = await cluster(1);
	const sender = await a!.connect("sender");
	const recipient = await a!.connect("recipient");
	const outbox = a!.opened.state.outbox;
	let answerLate: (result: Awaited<ReturnType<typeof outbox.read>>) => void = () => {};
	Object.assign(outbox, {
		read: () =>
			new Promise<Awaited<ReturnType<typeof outbox.read>>>((resolve) => {
				answerLate = resolve;
			}),
	});
	const sent = message();
	a!.send(sender, "recipient", sent);
	await waitFor(() => messageFrames(recipient, sent.id)[0], LOCAL_RETRY_LOOKUP_BOUND_MS + 2_000);
	a!.router.received(recipient, sent.id);
	answerLate({ status: "missing" });
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(messageFrames(recipient, sent.id).length, 1);
	const outcomes = framesOf(sender).filter(
		(frame) => (frame.type === "delivered" || frame.type === "delivery_failed") && frame.messageId === sent.id,
	);
	assert.ok(outcomes.length <= 1, JSON.stringify(outcomes));
});

test("a reply whose ask's only route is on another broker is refused as retryable even when the shared database is slow to answer its retry lookup (#4997)", async () => {
	const [a, b] = await cluster();
	// The ask is kept by broker b, where both of its peers are present.
	const asker = await b!.connect("asker");
	const recipient = await b!.connect("recipient");
	const ask = message({ expectsReply: true });
	b!.send(asker, "recipient", ask);
	await waitFor(() => messageFrames(recipient, ask.id)[0]);
	// Broker b stops answering: both sessions come back on broker a, whose routes do not have the ask. #5607: their ids
	// are free once b's ownership of them lapsed, as when it is down long enough or restarted.
	await b!.opened.state.knownSessions.owners?.retireBroker(b!.router.brokerId);
	const askerOnA = await a!.connect("asker", { returnAddress: asker.registrationReturnAddress!, id: asker.info.id });
	const recipientOnA = await a!.connect("recipient", {
		returnAddress: recipient.registrationReturnAddress!,
		id: recipient.info.id,
	});
	const bystander = await a!.connect("bystander");
	// The shared outbox never answers whether the reply is a retry of a cross-node send within the local bound.
	const outbox = a!.opened.state.outbox;
	Object.assign(outbox, { read: () => new Promise<Awaited<ReturnType<typeof outbox.read>>>(() => {}) });

	const reply = message({ replyTo: ask.id, content: { text: "answer" } });
	a!.send(recipientOnA, asker.info.id, reply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const refused = await waitFor(() => outcomeOf(recipientOnA, reply.id));
	assert.equal(refused.type, "delivery_failed");
	assert.equal(refused.type === "delivery_failed" && refused.routeUnavailable, true, reasonOf(refused));
	assert.deepEqual(messageFrames(askerOnA, reply.id), []);

	// A session no route could authorize is still refused for good.
	const forged = message({ replyTo: ask.id, content: { text: "forged" } });
	a!.send(bystander, asker.info.id, forged, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const unauthorized = await waitFor(() => outcomeOf(bystander, forged.id));
	assert.equal(unauthorized.type === "delivery_failed" && unauthorized.routeUnavailable, undefined);
	assert.match(reasonOf(unauthorized) ?? "", /does not authorize this public reply/);
	assert.deepEqual(messageFrames(askerOnA, forged.id), []);
});

test(
	"a reply that no local route authorizes is answered once, as retryable, when the shared database stops answering whether its route is elsewhere (#4997)",
	async () => {
		const [a] = await cluster(1);
		const asker = await a!.connect("asker");
		const replier = await a!.connect("replier");
		const { outbox, leases } = a!.opened.state;
		// Both reads stop answering until the end of the test, when they answer, late.
		const stalled: Array<() => void> = [];
		const stall =
			<A extends unknown[], R>(read: (...args: A) => Promise<R>) =>
			(...args: A) =>
				new Promise<R>((resolve, reject) => stalled.push(() => read(...args).then(resolve, reject)));
		const [outboxRead, leasesRead] = [outbox.read.bind(outbox), leases.read.bind(leases)];
		Object.assign(outbox, { read: stall(outboxRead) });
		Object.assign(leases, { read: stall(leasesRead) });
		cleanups.push(async () => {
			Object.assign(outbox, { read: outboxRead });
			Object.assign(leases, { read: leasesRead });
			for (const answer of stalled.splice(0)) answer();
		});

		const reply = message({ replyTo: randomUUID(), content: { text: "answer" } });
		a!.send(replier, asker.info.id, reply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
		const refused = await waitFor(
			() => outcomeOf(replier, reply.id),
			LOCAL_RETRY_LOOKUP_BOUND_MS + 2 * PRESENCE_REGISTRATION_BOUND_MS + 2_000,
		);
		assert.equal(refused.type === "delivery_failed" && refused.routeUnavailable, true, reasonOf(refused));
		// The late answers decide nothing more.
		for (const answer of stalled.splice(0)) answer();
		await new Promise((resolve) => setTimeout(resolve, 200));
		const outcomes = framesOf(replier).filter(
			(frame) => (frame.type === "delivered" || frame.type === "delivery_failed") && frame.messageId === reply.id,
		);
		assert.equal(outcomes.length, 1, JSON.stringify(outcomes));
		assert.deepEqual(messageFrames(asker, reply.id), []);
	},
	LOCAL_RETRY_LOOKUP_BOUND_MS + 2 * PRESENCE_REGISTRATION_BOUND_MS + 10_000,
);

test("a same-id retry of a message delivered locally is not delivered again after its recipient moves to another broker", async () => {
	const [a, b] = await cluster();
	const sender = await a!.connect("sender");
	const recipient = await a!.connect("recipient");
	const sent = message();
	a!.send(sender, "recipient", sent);
	await waitFor(() => messageFrames(recipient, sent.id)[0]);
	assert.equal((await waitFor(() => outcomeOf(sender, sent.id))).type, "delivered");

	a!.leave(recipient);
	const moved = await b!.connect("recipient", {
		returnAddress: recipient.registrationReturnAddress!,
		id: recipient.info.id,
	});
	a!.send(sender, "recipient", sent);
	const outcomes = () =>
		framesOf(sender).filter(
			(frame) => (frame.type === "delivered" || frame.type === "delivery_failed") && frame.messageId === sent.id,
		);
	await waitFor(() => (outcomes().length >= 2 || messageFrames(moved, sent.id).length > 0 ? true : undefined));
	await new Promise((resolve) => setTimeout(resolve, 20 * BUS_POLL_INTERVAL_MS));
	assert.deepEqual(messageFrames(moved, sent.id), [], "one logical message, one recipient frame");
	assert.equal(messageFrames(recipient, sent.id).length, 1);
	assert.equal(outcomes()[1]?.type, "delivered");
});

test("a restoring reservation released while its shared reserve is still being written ends in the shared store", async () => {
	const [a, b] = await cluster();
	const supervisor = await b!.connect("supervisor", { group: "crew" });
	const sender = await a!.connect("sender", { group: "crew" });
	const capability = `${randomUUID()}.capability`;
	b!.router.restoringReserved(capability, supervisor.info.id, "restored-child", normalizeGroup("crew"), [], false);
	b!.router.restoringReleased(capability, supervisor.info.id);
	await vi.waitFor(
		async () => {
			const read = await a!.opened.state.reservations.read(createHash("sha256").update(capability).digest("hex"));
			assert.equal(read.status, "ended", JSON.stringify(read));
		},
		{ timeout: CROSS_NODE_WAIT_MS },
	);
	const lookup = await a!.opened.state.reservations.lookup(
		"restored-child",
		{ sessionId: sender.info.id, groups: [normalizeGroup("crew")] },
		30_000,
	);
	assert.equal(lookup.status, "none");
});

test("a released child reserved through one broker is not taken over through another: the store refuses and that broker revokes its own reservation (#4326)", async () => {
	const [a, b] = await cluster();
	const owner = await b!.connect("owner", { group: "crew" });
	const intruder = await a!.connect("intruder", { group: "crew" });
	const key = releasedReservationKey("released-child");
	const options = { wake: true, replaceAliases: true } as const;
	b!.router.restoringReserved(key, owner.info.id, "released-child", normalizeGroup("crew"), [], true, options);
	await vi.waitFor(
		async () => {
			const read = await a!.opened.state.reservations.read(key);
			assert.equal(read.status === "active" ? read.reservation.ownerSessionId : read.status, owner.info.id);
		},
		{ timeout: CROSS_NODE_WAIT_MS },
	);
	a!.router.restoringReserved(key, intruder.info.id, "released-child", normalizeGroup("crew"), [], true, options);
	await vi.waitFor(() => assert.deepEqual(a!.revoked, [{ key, ownerSessionId: intruder.info.id }]), {
		timeout: CROSS_NODE_WAIT_MS,
	});
	const read = await a!.opened.state.reservations.read(key);
	assert.equal(read.status, "active");
	assert.equal(read.status === "active" ? read.reservation.ownerSessionId : undefined, owner.info.id);
	assert.equal(read.status === "active" ? read.reservation.ownerBrokerId : undefined, b!.router.brokerId);
	assert.deepEqual(b!.revoked, []);
});

test("a restoring reservation whose shared reserve is still being written when its supervisor leaves ends in the shared store", async () => {
	const [a, b] = await cluster();
	const supervisor = await b!.connect("supervisor", { group: "crew" });
	const sender = await a!.connect("sender", { group: "crew" });
	const reservations = b!.opened.state.reservations;
	const reserve = reservations.reserve.bind(reservations);
	let written: () => void = () => {};
	const writing = new Promise<void>((resolve) => {
		written = resolve;
	});
	Object.assign(reservations, {
		reserve: async (...args: Parameters<typeof reserve>) => {
			await writing;
			return reserve(...args);
		},
	});
	const capability = `${randomUUID()}.capability`;
	b!.router.restoringReserved(capability, supervisor.info.id, "restored-child", normalizeGroup("crew"), [], false);
	b!.leave(supervisor);
	await new Promise((resolve) => setTimeout(resolve, 50));
	written();
	await vi.waitFor(
		async () => {
			const read = await a!.opened.state.reservations.read(createHash("sha256").update(capability).digest("hex"));
			assert.equal(read.status, "ended", JSON.stringify(read));
		},
		{ timeout: CROSS_NODE_WAIT_MS },
	);
	const lookup = await a!.opened.state.reservations.lookup(
		"restored-child",
		{ sessionId: sender.info.id, groups: [normalizeGroup("crew")] },
		30_000,
	);
	assert.equal(lookup.status, "none");
});

test(
	"a retried reservation write still running when its child takes the reservation does not leave it in the shared store (#5352)",
	async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const reported = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const [a, b] = await cluster();
			const supervisor = await b!.connect("supervisor", { group: "crew" });
			const sender = await a!.connect("sender", { group: "crew" });
			const reservations = b!.opened.state.reservations;
			const reserve = reservations.reserve.bind(reservations);
			let attempts = 0;
			let retrying: () => void = () => {};
			const retryStarted = new Promise<void>((resolve) => {
				retrying = resolve;
			});
			let written: () => void = () => {};
			const writing = new Promise<void>((resolve) => {
				written = resolve;
			});
			let retried: (status: string) => void = () => {};
			const retryWritten = new Promise<string>((resolve) => {
				retried = resolve;
			});
			Object.assign(reservations, {
				reserve: async (...args: Parameters<typeof reserve>) => {
					if (attempts++ === 0) throw new Error("reserve failed: shared database is busy");
					retrying();
					await writing;
					const result = await reserve(...args);
					retried(result.status);
					return result;
				},
			});
			const capability = `${randomUUID()}.capability`;
			const key = createHash("sha256").update(capability).digest("hex");
			const published = await b!.router.restoringReserved(
				capability,
				supervisor.info.id,
				"restored-child",
				normalizeGroup("crew"),
				[],
				false,
			);
			assert.equal(published, false);

			vi.advanceTimersByTime(BROKER_LEASE_RENEW_INTERVAL_MS);
			await retryStarted;
			// The child takes its reservation, on its own registration's queue, while the retried write runs.
			b!.dropped.add(capability);
			await b!.connect("restored-child", { group: "crew", consumed: { capability } });
			written();
			assert.equal(await retryWritten, "reserved", "the retry wrote the reservation after the child took it");

			await vi.waitFor(
				async () => {
					const read = await a!.opened.state.reservations.read(key);
					assert.equal(read.status, "ended", JSON.stringify(read));
				},
				{ timeout: CROSS_NODE_WAIT_MS },
			);
			const lookup = await a!.opened.state.reservations.lookup(
				"restored-child",
				{ sessionId: sender.info.id, groups: [normalizeGroup("crew")] },
				30_000,
			);
			assert.equal(lookup.status, "none");
		} finally {
			vi.useRealTimers();
			reported.mockRestore();
		}
	},
	2 * CROSS_NODE_WAIT_MS,
);

test("a child that turns terminal fails the asks delivered to it from another node with the terminal error", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker");
	const child = await b!.connect("child");
	const ask = message({ expectsReply: true });
	a!.send(asker, "child", ask);
	await waitFor(() => messageFrames(child, ask.id)[0]);
	b!.router.received(child, ask.id);
	assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "delivered");

	child.info.replyCapability = "terminal";
	b!.router.sessionUpdated(child);
	const terminal = await waitFor(() =>
		framesOf(asker).find((frame) => frame.type === "message" && frame.message.replyTo === ask.id),
	);
	assert.equal(terminal.type === "message" && terminal.message.replyError, TERMINAL_CHILD_REFUSAL);
	assert.ok(terminal.type === "message");
	assert.equal(terminal.message.id, `terminal:${ask.id}`);
	// The route stays claimed by the terminal error until the asker confirms it (no second reply can claim it).
	assert.deepEqual(
		await a!.opened.state.pendingAsks.matchesReply({
			replySenderSessionId: child.info.id,
			replyTargetSessionId: asker.info.id,
			replyTo: ask.id,
		}),
		{ status: "claimed" },
	);
	a!.router.received(asker, terminal.message.id);
	await vi.waitFor(
		async () =>
			assert.deepEqual(
				await a!.opened.state.pendingAsks.matchesReply({
					replySenderSessionId: child.info.id,
					replyTargetSessionId: asker.info.id,
					replyTo: ask.id,
				}),
				{ status: "no-match" },
			),
		{ timeout: CROSS_NODE_WAIT_MS },
	);
});

test("an old connection of a session that reconnected to the same broker leaves without taking the live one's presence with it", async () => {
	const [a, b] = await cluster();
	const sender = await a!.connect("sender");
	const returnAddress = randomUUID();
	const old = await b!.connect("recipient", { returnAddress });
	// The session reconnected before this broker noticed its old connection was gone: same identity, a new id.
	const live = await b!.connect("recipient", { returnAddress });
	b!.leave(old);
	// The old connection's departure is done once it recorded the session as it last knew it.
	await vi.waitFor(
		async () => {
			const known = await b!.opened.state.knownSessions.lookup(old.info.id, KNOWN_SESSION_RETENTION_MS);
			assert.equal(known.status, "found");
		},
		{ timeout: CROSS_NODE_WAIT_MS },
	);

	const sent = message();
	a!.send(sender, live.info.id, sent);
	// Well before the presence renewal would take the lease again.
	await waitFor(() => messageFrames(live, sent.id)[0], BROKER_LEASE_RENEW_INTERVAL_MS / 2);
	b!.router.received(live, sent.id);
	assert.equal((await waitFor(() => outcomeOf(sender, sent.id))).type, "delivered");
	const leases = await b!.opened.state.leases.listLive("presence", BROKER_LEASE_RENEW_INTERVAL_MS);
	assert.ok(
		leases.some((lease) => lease.subject.kind === "presence" && lease.subject.session.id === live.info.id),
		"the live session's presence is still held",
	);
});

test(
	"a child that turns terminal while the shared store fails listing its asks once fails them once the store recovers (#5138)",
	async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const reported = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const [a, b] = await cluster();
			const asker = await a!.connect("asker");
			const child = await b!.connect("child");
			const ask = message({ expectsReply: true });
			a!.send(asker, "child", ask);
			await waitFor(() => messageFrames(child, ask.id)[0]);
			b!.router.received(child, ask.id);
			assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "delivered");

			const pendingAsks = b!.opened.state.pendingAsks;
			const listForTarget = pendingAsks.listForTarget.bind(pendingAsks);
			let failures = 0;
			pendingAsks.listForTarget = async (targetSessionId) => {
				if (failures++ === 0) throw new Error("listForTarget failed: shared database is busy");
				return listForTarget(targetSessionId);
			};
			child.info.replyCapability = "terminal";
			b!.router.sessionUpdated(child);
			await vi.waitFor(() => assert.equal(failures, 1), { timeout: CROSS_NODE_WAIT_MS });
			assert.ok(reported.mock.calls.some(([text]) => String(text).includes("listForTarget failed")));
			assert.equal(
				framesOf(asker).find((frame) => frame.type === "message" && frame.message.replyTo === ask.id),
				undefined,
				"nothing is failed while the store fails",
			);

			vi.advanceTimersByTime(BROKER_LEASE_RENEW_INTERVAL_MS);
			const terminal = await waitFor(() =>
				framesOf(asker).find((frame) => frame.type === "message" && frame.message.replyTo === ask.id),
			);
			assert.ok(terminal.type === "message");
			assert.equal(terminal.message.replyError, TERMINAL_CHILD_REFUSAL);
			assert.equal(terminal.message.id, `terminal:${ask.id}`);
			const listed = failures;
			vi.advanceTimersByTime(BROKER_LEASE_RENEW_INTERVAL_MS);
			b!.router.sessionUpdated(child);
			await new Promise((settle) => setTimeout(settle, 50));
			assert.equal(failures, listed, "a terminal child's asks are failed once");
		} finally {
			vi.useRealTimers();
			reported.mockRestore();
		}
	},
	2 * CROSS_NODE_WAIT_MS,
);

test("a terminal child that then ends does not fail an ask from another node a second time (#4842)", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker");
	const child = await b!.connect("child");
	const ask = message({ expectsReply: true });
	a!.send(asker, "child", ask);
	await waitFor(() => messageFrames(child, ask.id)[0]);
	b!.router.received(child, ask.id);
	assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "delivered");
	const failures = () =>
		framesOf(asker).filter((frame) => frame.type === "message" && frame.message.replyTo === ask.id);

	child.info.replyCapability = "terminal";
	b!.router.sessionUpdated(child);
	await waitFor(() => failures()[0]);
	// The asker has not confirmed the terminal error yet when the child ends.
	b!.leave(child);
	// A second failure would cross the nodes as fast as the first did.
	await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));

	assert.equal(failures().length, 1, "the asker is told once");
	assert.ok(
		failures().every((frame) => frame.type === "message" && frame.message.replyError === TERMINAL_CHILD_REFUSAL),
	);
});

test("a recipient that ends fails an ask from another node with the reason a local asker gets, and its route ends with it (#4842)", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker");
	const recipient = await b!.connect("recipient");
	const ask = message({ expectsReply: true });
	a!.send(asker, "recipient", ask);
	await waitFor(() => messageFrames(recipient, ask.id)[0]);
	b!.router.received(recipient, ask.id);
	assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "delivered");

	b!.leave(recipient);
	const failure = await waitFor(() =>
		framesOf(asker).find((frame) => frame.type === "message" && frame.message.replyTo === ask.id),
	);
	assert.ok(failure.type === "message");
	assert.equal(failure.message.id, `ended:${ask.id}`);
	assert.equal(failure.message.replyError, 'Session "recipient" ended before replying');
	assert.equal(failure.from.id, recipient.info.id);
	// The failure holds the ended route claim until confirmed (refusing any late reply), then clears it on receipt.
	assert.deepEqual(
		await a!.opened.state.pendingAsks.matchesReply({
			replySenderSessionId: recipient.info.id,
			replyTargetSessionId: asker.info.id,
			replyTo: ask.id,
		}),
		{ status: "ended" },
	);
	a!.router.received(asker, failure.message.id);
	await vi.waitFor(
		async () =>
			assert.deepEqual(
				await a!.opened.state.pendingAsks.matchesReply({
					replySenderSessionId: recipient.info.id,
					replyTargetSessionId: asker.info.id,
					replyTo: ask.id,
				}),
				{ status: "no-match" },
			),
		{ timeout: CROSS_NODE_WAIT_MS },
	);
});

test("an asker that shares only one of its groups with an ended recipient gets its failure without a route reopened for it (#4842)", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker", { groups: ["default", "elsewhere"] });
	const recipient = await b!.connect("recipient");
	const ask = message({ expectsReply: true });
	a!.send(asker, "recipient", ask);
	await waitFor(() => messageFrames(recipient, ask.id)[0]);
	b!.router.received(recipient, ask.id);
	assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "delivered");

	b!.leave(recipient);
	const failure = await waitFor(() =>
		framesOf(asker).find((frame) => frame.type === "message" && frame.message.replyTo === ask.id),
	);
	assert.ok(failure.type === "message");
	assert.equal(failure.message.replyError, 'Session "recipient" ended before replying');
	// One shared group is enough: the failure holds the ended claim (never reopening the route) and clears it on receipt.
	assert.deepEqual(
		await a!.opened.state.pendingAsks.matchesReply({
			replySenderSessionId: recipient.info.id,
			replyTargetSessionId: asker.info.id,
			replyTo: ask.id,
		}),
		{ status: "ended" },
	);
	a!.router.received(asker, failure.message.id);
	await vi.waitFor(
		async () =>
			assert.deepEqual(
				await a!.opened.state.pendingAsks.matchesReply({
					replySenderSessionId: recipient.info.id,
					replyTargetSessionId: asker.info.id,
					replyTo: ask.id,
				}),
				{ status: "no-match" },
			),
		{ timeout: CROSS_NODE_WAIT_MS },
	);
});

test("a recipient that ends still fails a known asker's ask after an ask whose asker is no longer known (#4842)", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker");
	const recipient = await b!.connect("recipient");
	// An older ask whose asker is neither live nor remembered any more: no one can be told about it.
	await b!.opened.state.pendingAsks.record({
		senderSessionId: randomUUID(),
		targetSessionId: recipient.info.id,
		messageId: randomUUID(),
	});
	const ask = message({ expectsReply: true });
	a!.send(asker, "recipient", ask);
	await waitFor(() => messageFrames(recipient, ask.id)[0]);
	b!.router.received(recipient, ask.id);
	assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "delivered");

	b!.leave(recipient);
	const failure = await waitFor(() =>
		framesOf(asker).find((frame) => frame.type === "message" && frame.message.replyTo === ask.id),
	);
	assert.ok(failure.type === "message");
	assert.equal(failure.message.replyError, 'Session "recipient" ended before replying');
});

test("an asker that moved to its recipient's broker while away gets the failure there when the recipient ends (#4842)", async () => {
	const [a, b] = await cluster();
	const returnAddress = randomUUID();
	const asker = await a!.connect("asker", { returnAddress });
	const recipient = await b!.connect("recipient");
	const ask = message({ expectsReply: true });
	a!.send(asker, "recipient", ask);
	await waitFor(() => messageFrames(recipient, ask.id)[0]);
	b!.router.received(recipient, ask.id);
	assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "delivered");
	// The asker is only away, and comes back on the recipient's broker under the same id.
	a!.sessions.delete(asker.info.id);
	a!.router.sessionLeft(asker, undefined, false);
	const back = await b!.connect("asker", { returnAddress, id: asker.info.id });

	b!.leave(recipient);
	const failure = await waitFor(() =>
		framesOf(back).find((frame) => frame.type === "message" && frame.message.replyTo === ask.id),
	);
	assert.ok(failure.type === "message");
	assert.equal(failure.message.replyError, 'Session "recipient" ended before replying');
});

test("an ask whose route write fails is redelivered and keeps its reply route instead of settling without one", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker");
	const replier = await b!.connect("replier");
	const pendingAsks = b!.opened.state.pendingAsks;
	const record = pendingAsks.record.bind(pendingAsks);
	let failures = 1;
	Object.assign(pendingAsks, {
		record: async (...args: Parameters<typeof record>) => {
			if (failures-- > 0) throw new Error("stopped between the route and delivered writes");
			return record(...args);
		},
	});
	const ask = message({ expectsReply: true });
	a!.send(asker, "replier", ask);
	await waitFor(() => messageFrames(replier, ask.id)[0]);
	b!.router.received(replier, ask.id);
	await waitFor(() => (messageFrames(replier, ask.id).length >= 2 ? true : undefined));
	b!.router.received(replier, ask.id);
	assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "delivered");

	const reply = message({ replyTo: ask.id, content: { text: "route kept" } });
	b!.send(replier, asker.info.id, reply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const frame = await waitFor(() => messageFrames(asker, reply.id)[0] ?? reasonOf(outcomeOf(replier, reply.id)));
	assert.deepEqual(frame, { type: "message", from: replier.info, message: reply });
});

test("a late received after a broker reclaims a stale claim settles the current claim token (#6712)", async () => {
	const [a, b] = await cluster();
	const sender = await a!.connect("sender");
	const recipient = await b!.connect("recipient");
	const sent = message({ content: { text: "slow save across reclaim" } });
	a!.send(sender, "recipient", sent);

	await waitFor(() => messageFrames(recipient, sent.id)[0]);
	const firstRow = await a!.opened.state.outbox.read(sent.id);
	assert.equal(firstRow.status, "found");
	if (firstRow.status === "found") assert.equal(firstRow.row.claimAttempts, 1);

	// Age the claim past staleness and nudge broker b to reclaim under a new token (T2) while the recipient is still
	// saving frame 1, producing a duplicate frame on the wire.
	await b!.database.run(
		"UPDATE mn_intercom_outbox SET claim_renewed_at = claim_renewed_at - ?, write_mark = CASE WHEN write_mark = 1 THEN 2 ELSE 1 END WHERE message_id = ?",
		OUTBOX_CLAIM_STALE_AFTER_MS + 5_000,
		sent.id,
	);
	await a!.opened.bus.publish({
		brokerId: b!.router.brokerId,
		reason: "outbox",
		version: firstRow.status === "found" ? firstRow.row.sequence : 1,
	});
	await waitFor(() => (messageFrames(recipient, sent.id).length >= 2 ? true : undefined));
	const reclaimedRow = await a!.opened.state.outbox.read(sent.id);
	assert.equal(reclaimedRow.status, "found");
	if (reclaimedRow.status === "found") {
		assert.equal(reclaimedRow.row.state, "claimed");
		assert.equal(reclaimedRow.row.claimAttempts, 2);
	}

	// A single received confirmation (without re-confirming the duplicate frame) settles broker b's current claim (T2).
	assert.equal(b!.router.received(recipient, sent.id), true);
	assert.equal((await waitFor(() => outcomeOf(sender, sent.id))).type, "delivered");
	const settled = await a!.opened.state.outbox.read(sent.id);
	assert.equal(settled.status, "found");
	if (settled.status === "found") assert.equal(settled.row.state, "delivered");
});

test("an away session's asks move to the shared state only once it has them, and stay here otherwise (#4997)", async () => {
	const [a] = await cluster(1);
	const pendingAsks = a!.opened.state.pendingAsks;
	const record = pendingAsks.record.bind(pendingAsks);
	const question = () => ({ senderSessionId: randomUUID(), targetSessionId: randomUUID(), messageId: randomUUID() });
	const [moved, refused, takenUp, failed] = [question(), question(), question(), question()];
	let failedAttempted = false;
	let forgetBlockedWhilePublishing: boolean | undefined;
	Object.assign(pendingAsks, {
		record: async (ask: Parameters<typeof record>[0], options?: Parameters<typeof record>[1]) => {
			if (ask.messageId === refused.messageId) return { status: "invalid", reason: "empty-target-identity" };
			if (ask.messageId === failed.messageId) {
				failedAttempted = true;
				throw new Error("shared database stopped answering");
			}
			const recorded = await record(ask, options);
			// #4997: local removal is fenced (`publishing = 1`) while the shared route write is in flight.
			if (ask.messageId === takenUp.messageId)
				forgetBlockedWhilePublishing = a!.pendingQuestions.forgetDormant(takenUp);
			return recorded;
		},
	});
	const shared = async (route: typeof moved) =>
		(
			await pendingAsks.matchesReply({
				replySenderSessionId: route.targetSessionId,
				replyTargetSessionId: route.senderSessionId,
				replyTo: route.messageId,
			})
		).status;
	const kept = [moved, refused, takenUp, failed];
	a!.pendingQuestions.keepDormant(kept, "asker-return-address");
	void a!.router.publishAwayRoutes(kept);

	await vi.waitFor(() => assert.equal(failedAttempted, true), { timeout: CROSS_NODE_WAIT_MS, interval: 10 });
	// Fenced while publishing, so local forget was refused and ownership transferred cleanly to shared state.
	assert.equal(forgetBlockedWhilePublishing, false, "fenced row cannot be dropped locally mid-publish");
	assert.equal(await shared(takenUp), "match", "fenced ask transfers cleanly to shared state");
	assert.equal(await shared(moved), "match", "the shared state has the moved ask");
	assert.equal(a!.pendingQuestions.isDormant(refused), true, "a refused ask stays kept here");
	assert.equal(a!.pendingQuestions.isDormant(failed), true, "an ask the shared state failed to take stays kept here");
	assert.equal(await shared(refused), "no-match");
	assert.equal(await shared(failed), "no-match");
	assert.equal(a!.pendingQuestions.isDormant(takenUp), false);

	// Both peers are back on this broker: restored routes stay fenced and promote to shared storage as the sole authority.
	a!.pendingQuestions.record(moved.senderSessionId, moved.targetSessionId, moved.messageId);
	a!.pendingQuestions.record(takenUp.senderSessionId, takenUp.targetSessionId, takenUp.messageId);
	a!.router.settleRestoredRoutes([moved, takenUp]);
	await vi.waitFor(
		async () => {
			assert.equal(
				a!.pendingQuestions.matchesReply(moved.targetSessionId, moved.senderSessionId, moved.messageId),
				false,
			);
			assert.equal(
				a!.pendingQuestions.matchesReply(takenUp.targetSessionId, takenUp.senderSessionId, takenUp.messageId),
				false,
			);
			assert.equal(await shared(moved), "match");
			assert.equal(await shared(takenUp), "match");
		},
		{ timeout: CROSS_NODE_WAIT_MS },
	);
});

test(
	"a session that stays connected past the known-session retention is still known after its broker stops",
	async () => {
		const [a] = await cluster(1);
		const session = await a!.connect("long-lived");
		const shared = a!.opened.state.knownSessions;
		const aged = KNOWN_SESSION_RETENTION_MS + 60_000;
		const lookup = async () => {
			const found = await shared.lookup(session.info.id, KNOWN_SESSION_RETENTION_MS);
			return found.status === "found" && found.sessions.length > 0;
		};
		// Its record was written when it registered, longer ago than the retention.
		await a!.database.run("UPDATE mn_intercom_known_sessions SET recorded_at = recorded_at - ?", aged);
		assert.equal(await lookup(), false, "the aged record is past the retention");
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(Date.now() + KNOWN_SESSION_REFRESH_INTERVAL_MS);
			const deadline = performance.now() + BROKER_LEASE_RENEW_INTERVAL_MS + CROSS_NODE_WAIT_MS;
			while (!(await lookup()) && performance.now() < deadline)
				await new Promise((resolve) => setTimeout(resolve, 50));
		} finally {
			vi.useRealTimers();
		}
		assert.equal(await lookup(), true, "renewal refreshed the record of the live session");
	},
	BROKER_LEASE_RENEW_INTERVAL_MS + 2 * CROSS_NODE_WAIT_MS,
);

test("an offline workflow control connection is refused like a live one, by id and by name, and never queued", async () => {
	const [a, b] = await cluster();
	const sender = await a!.connect("sender");
	const control = await b!.connect("workflow-control", { recipientPurpose: "control" });
	const refusals = async () => {
		const reasons: (string | undefined)[] = [];
		for (const target of [control.info.id, "workflow-control"]) {
			const sent = message();
			a!.send(sender, target, sent);
			const outcome = await waitFor(() => outcomeOf(sender, sent.id));
			reasons.push(outcome.type === "delivery_failed" ? outcome.reason : outcome.type);
		}
		return reasons;
	};
	assert.deepEqual(await refusals(), [NON_AGENT_RECIPIENT_REFUSAL, NON_AGENT_RECIPIENT_REFUSAL], "live");

	b!.leave(control);
	await waitOffline(a!, control);
	assert.deepEqual(await refusals(), [NON_AGENT_RECIPIENT_REFUSAL, NON_AGENT_RECIPIENT_REFUSAL], "offline");
	const back = await b!.connect("workflow-control", {
		recipientPurpose: "control",
		returnAddress: control.registrationReturnAddress!,
		id: control.info.id,
	});
	await new Promise((resolve) => setTimeout(resolve, 10 * BUS_POLL_INTERVAL_MS));
	assert.deepEqual(
		framesOf(back).filter((frame) => frame.type === "message"),
		[],
	);
});

test("an outbox row for a workflow control connection is refused when it is claimed, not written to it", async () => {
	const [a, b] = await cluster();
	const sender = await a!.connect("sender");
	const returnAddress = randomUUID();
	const sent = message();
	// A row a broker wrote for this identity before it registered as a control connection.
	const enqueued = await a!.opened.state.outbox.enqueue({
		targetIdentity: JSON.stringify(["return", returnAddress, normalizeGroup("default")]),
		originBrokerId: a!.router.brokerId,
		digest: "digest",
		frame: { type: "message", from: sender.info, message: sent },
	});
	assert.equal(enqueued.status, "inserted");
	const control = await b!.connect("workflow-control", { recipientPurpose: "control", returnAddress });
	await vi.waitFor(
		async () => {
			const read = await a!.opened.state.outbox.read(sent.id);
			assert.ok(read.status === "found" && read.row.state === "failed", JSON.stringify(read));
			assert.equal(read.row.failureReason, NON_AGENT_RECIPIENT_REFUSAL);
		},
		{ timeout: CROSS_NODE_WAIT_MS },
	);
	assert.deepEqual(messageFrames(control, sent.id), []);
});

test("an ask to an offline terminal child is refused like an ask to a live one", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker");
	const child = await b!.connect("child", { replyCapability: "terminal" });
	const live = message({ expectsReply: true });
	a!.send(asker, "child", live);
	assert.equal(reasonOf(await waitFor(() => outcomeOf(asker, live.id))), TERMINAL_CHILD_REFUSAL);
	// Asked by its session id, the refusal still names the child by its Intercom name, which resume takes.
	const byId = message({ expectsReply: true });
	a!.send(asker, child.info.id, byId);
	assert.equal(reasonOf(await waitFor(() => outcomeOf(asker, byId.id))), TERMINAL_CHILD_REFUSAL);

	b!.leave(child);
	await waitOffline(a!, child);
	const offline = message({ expectsReply: true });
	a!.send(asker, "child", offline);
	assert.equal(reasonOf(await waitFor(() => outcomeOf(asker, offline.id))), TERMINAL_CHILD_REFUSAL);
	const offlineById = message({ expectsReply: true });
	a!.send(asker, child.info.id, offlineById);
	assert.equal(reasonOf(await waitFor(() => outcomeOf(asker, offlineById.id))), TERMINAL_CHILD_REFUSAL);
	const plain = message();
	a!.send(asker, "child", plain);
	assert.equal((await waitFor(() => outcomeOf(asker, plain.id))).type, "queued", "a plain send is still queued");
});

test("settleDelivered wakes the origin inside markDelivered for non-replies and waits for clearReply on replies (#6715)", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker", { group: "team-a" });
	const replier = await b!.connect("replier", { group: "team-a" });

	// Spy on broker b's bus.publish to verify a plain/ask settlement needs no separate outcome publish.
	const bPublishes: { brokerId: string; reason: string }[] = [];
	const origBPublish = b!.opened.bus.publish.bind(b!.opened.bus);
	b!.opened.bus.publish = async (hint) => {
		bPublishes.push({ brokerId: hint.brokerId, reason: hint.reason });
		return origBPublish(hint);
	};

	const ask = message({ expectsReply: true, content: { text: "status?" } });
	a!.send(asker, replier.info.id, ask);
	await waitFor(() => messageFrames(replier, ask.id)[0]);
	b!.router.received(replier, ask.id);
	assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "delivered");
	assert.deepEqual(
		bPublishes.filter((p) => p.reason === "outcome"),
		[],
		"settling an ask writes its outcome hint inside markDelivered without an extra bus.publish",
	);

	// For a reply, delay broker a's pendingAsks.settleClaim and confirm broker b does NOT receive an outcome hint
	// before settleClaim commits, so a second reply sent right after `delivered` is always refused.
	const clearStarted = Promise.withResolvers<void>();
	const releaseClear = Promise.withResolvers<void>();
	const origSettle = a!.opened.state.pendingAsks.settleClaim.bind(a!.opened.state.pendingAsks);
	a!.opened.state.pendingAsks.settleClaim = async (claim) => {
		clearStarted.resolve();
		await releaseClear.promise;
		return origSettle(claim);
	};

	const reply = message({ replyTo: ask.id, content: { text: "green" } });
	b!.send(replier, asker.info.id, reply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => messageFrames(asker, reply.id)[0]);
	a!.router.received(asker, reply.id);
	await clearStarted.promise;
	// While settleClaim is still in flight, replier must not have been woken by an inline outcome hint.
	await new Promise((resolve) => setTimeout(resolve, BUS_POLL_INTERVAL_MS * 4));
	assert.equal(outcomeOf(replier, reply.id), undefined, "reply outcome waits until settleClaim commits");

	releaseClear.resolve();
	assert.equal((await waitFor(() => outcomeOf(replier, reply.id))).type, "delivered");

	const again = message({ replyTo: ask.id, content: { text: "second" } });
	b!.send(replier, asker.info.id, again, { requirePendingReply: true });
	const refused = await waitFor(() => outcomeOf(replier, again.id));
	assert.equal(refused.type, "delivery_failed");
	assert.equal(
		refused.type === "delivery_failed" && refused.reason,
		"Pending question route does not authorize this public reply",
	);
});
