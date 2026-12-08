import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test, vi } from "vitest";
import { type BrokerConnectedSession, deliveryTargetIdentity } from "../../packages/intercom/broker/send-handler.js";
import {
	cluster,
	framesOf,
	message,
	messageFrames,
	type Node,
	outcomeOf,
	reasonOf,
	runCleanups,
	waitFor,
} from "./intercom-multinode-broker-routing-helpers.js";

afterEach(runCleanups);

/** An ask from `asker` on `askerNode` delivered to `replier` on `replierNode`, whose broker records its route. */
async function deliveredAsk(
	askerNode: Node,
	asker: BrokerConnectedSession,
	replierNode: Node,
	replier: BrokerConnectedSession,
) {
	const ask = message({ expectsReply: true });
	askerNode.send(asker, replier.info.id, ask);
	await waitFor(() => messageFrames(replier, ask.id)[0]);
	replierNode.router.received(replier, ask.id);
	assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "delivered");
	return ask;
}

function routeUnavailable(session: BrokerConnectedSession, id: string): boolean {
	const outcome = outcomeOf(session, id);
	return outcome?.type === "delivery_failed" && outcome.routeUnavailable === true;
}

test("a second reply to an ask on another broker is refused while the first is on its way, and never reaches the asker", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker");
	const replier = await b!.connect("replier");
	const ask = await deliveredAsk(a!, asker, b!, replier);

	const first = message({ replyTo: ask.id, content: { text: "first" } });
	b!.send(replier, asker.info.id, first, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	// Handed to the asker, which has not saved it yet.
	await waitFor(() => messageFrames(asker, first.id)[0]);

	const second = message({ replyTo: ask.id, content: { text: "second" } });
	b!.send(replier, asker.info.id, second, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => (routeUnavailable(replier, second.id) ? true : undefined));
	assert.deepEqual(messageFrames(asker, second.id), []);

	a!.router.received(asker, first.id);
	assert.equal((await waitFor(() => outcomeOf(replier, first.id))).type, "delivered");
	assert.equal(
		await a!.opened.state.pendingAsks.isSettled({
			replySenderSessionId: replier.info.id,
			replyTargetSessionId: asker.info.id,
			replyTo: ask.id,
		}),
		true,
	);
	assert.deepEqual(messageFrames(asker, second.id), [], "the refused reply never arrives later");
});

test("a reply sent from the asker's own broker cannot answer an ask whose reply from another broker is on its way", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker");
	const replier = await b!.connect("replier");
	const ask = await deliveredAsk(a!, asker, b!, replier);

	const first = message({ replyTo: ask.id, content: { text: "from b" } });
	b!.send(replier, asker.info.id, first, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => messageFrames(asker, first.id)[0]);

	// The replier moves to the asker's broker while its first reply waits for the asker to save it.
	b!.sessions.delete(replier.info.id);
	b!.router.sessionLeft(replier, undefined, false);
	const moved = await a!.connect("replier", {
		returnAddress: replier.registrationReturnAddress!,
		id: replier.info.id,
	});
	const second = message({ replyTo: ask.id, content: { text: "from a" } });
	a!.send(moved, asker.info.id, second, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const refused = await waitFor(() => outcomeOf(moved, second.id));
	assert.equal(routeUnavailable(moved, second.id), true, JSON.stringify(refused));
	assert.deepEqual(messageFrames(asker, second.id), []);

	a!.router.received(asker, first.id);
	await vi.waitFor(
		async () =>
			assert.equal(
				await a!.opened.state.pendingAsks.isSettled({
					replySenderSessionId: replier.info.id,
					replyTargetSessionId: asker.info.id,
					replyTo: ask.id,
				}),
				true,
			),
		{ timeout: 10_000, interval: 20 },
	);
	assert.deepEqual(messageFrames(asker, second.id), []);
});

test("a reply on the asker's broker answers a shared ask once: a second reply there waits for the first", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker");
	const replier = await b!.connect("replier");
	const ask = await deliveredAsk(a!, asker, b!, replier);
	// Both peers are on one broker now, and the ask's route is in the shared state.
	b!.sessions.delete(replier.info.id);
	b!.router.sessionLeft(replier, undefined, false);
	const moved = await a!.connect("replier", {
		returnAddress: replier.registrationReturnAddress!,
		id: replier.info.id,
	});

	const first = message({ replyTo: ask.id, content: { text: "first" } });
	a!.send(moved, asker.info.id, first, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const frame = await waitFor(() => messageFrames(asker, first.id)[0] ?? reasonOf(outcomeOf(moved, first.id)));
	assert.deepEqual(frame, { type: "message", from: moved.info, message: first });

	const second = message({ replyTo: ask.id, content: { text: "second" } });
	a!.send(moved, asker.info.id, second, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => (routeUnavailable(moved, second.id) ? true : undefined));
	assert.deepEqual(messageFrames(asker, second.id), []);

	a!.router.received(asker, first.id);
	assert.equal((await waitFor(() => outcomeOf(moved, first.id))).type, "delivered");
});

test("a reply queued without a claim, as a broker of an earlier release queues one, never answers an ask that has a shared route", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker", { group: "askers" });
	const replier = await b!.connect("replier", { group: "repliers" });
	const askId = randomUUID();
	await b!.opened.state.pendingAsks.record({
		senderSessionId: asker.info.id,
		targetSessionId: replier.info.id,
		messageId: askId,
	});
	for (const group of ["repliers", "askers"]) {
		const legacy = message({ replyTo: askId, content: { text: `legacy reply from ${group}` } });
		const enqueued = await b!.opened.state.outbox.enqueue({
			targetIdentity: deliveryTargetIdentity(asker),
			originBrokerId: "a-broker-of-an-earlier-release",
			digest: `legacy:${legacy.id}`,
			frame: { type: "message", from: { ...replier.info, group, groups: [group] }, message: legacy },
		});
		assert.equal(enqueued.status, "inserted");
		await b!.opened.bus.publish({
			brokerId: a!.router.brokerId,
			reason: "outbox",
			version: enqueued.status === "inserted" ? enqueued.row.sequence : 0,
			targetIdentity: deliveryTargetIdentity(asker),
		});
		const failed = await vi.waitFor(
			async () => {
				const row = await a!.opened.state.outbox.read(legacy.id);
				assert.ok(row.status === "found" && row.row.state === "failed", "not refused yet");
				return row.row;
			},
			{ timeout: 10_000, interval: 20 },
		);
		assert.ok(failed.failureReason !== undefined);
		assert.deepEqual(messageFrames(asker, legacy.id), [], `${group}: never handed to the asker`);
	}
	assert.equal(framesOf(asker).filter((frame) => frame.type === "message").length, 0);
	assert.deepEqual(
		await a!.opened.state.pendingAsks.matchesReply({
			replySenderSessionId: replier.info.id,
			replyTargetSessionId: asker.info.id,
			replyTo: askId,
		}),
		{ status: "match" },
		"the route stays open for a reply that claims it",
	);
});

test("a claim-less same-group reply queued before settlement is still refused after a claimed reply settles the ask", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker", { group: "team" });
	const replier = await b!.connect("replier", { group: "team" });
	const ask = await deliveredAsk(a!, asker, b!, replier);

	const winning = message({ replyTo: ask.id, content: { text: "winning" } });
	b!.send(replier, asker.info.id, winning, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => messageFrames(asker, winning.id)[0]);
	a!.router.received(asker, winning.id);
	assert.equal((await waitFor(() => outcomeOf(replier, winning.id))).type, "delivered");
	assert.equal(
		await a!.opened.state.pendingAsks.isSettled({
			replySenderSessionId: replier.info.id,
			replyTargetSessionId: asker.info.id,
			replyTo: ask.id,
		}),
		true,
	);

	// A legacy same-group reply without a claim arrives after the winning reply already settled and deleted the route.
	const legacy = message({ replyTo: ask.id, content: { text: "late legacy reply" } });
	const enqueued = await b!.opened.state.outbox.enqueue({
		targetIdentity: deliveryTargetIdentity(asker),
		originBrokerId: "a-broker-of-an-earlier-release",
		digest: `legacy-post-settle:${legacy.id}`,
		frame: { type: "message", from: replier.info, message: legacy },
	});
	assert.equal(enqueued.status, "inserted");
	await b!.opened.bus.publish({
		brokerId: a!.router.brokerId,
		reason: "outbox",
		version: enqueued.row.sequence,
		targetIdentity: deliveryTargetIdentity(asker),
	});
	const failed = await vi.waitFor(
		async () => {
			const row = await a!.opened.state.outbox.read(legacy.id);
			assert.ok(row.status === "found" && row.row.state === "failed", "late legacy reply not refused yet");
			return row.row;
		},
		{ timeout: 10_000, interval: 20 },
	);
	assert.ok(failed.failureReason !== undefined);
	assert.deepEqual(messageFrames(asker, legacy.id), [], "never delivered as a second answer after settlement");
});

test("a claimed reply whose askerSessionId no longer matches the connected recipient is refused before handoff and reopens the route", async () => {
	const [a, b] = await cluster();
	const returnAddress = randomUUID();
	const oldAskerId = randomUUID();
	const newAskerId = randomUUID();
	// Recipient reconnected on the same return address under a fresh session id.
	const reconnectedAsker = await a!.connect("asker", { group: "askers", returnAddress, id: newAskerId });
	const replier = await b!.connect("replier", { group: "repliers" });
	const askId = randomUUID();
	const route = {
		replySenderSessionId: replier.info.id,
		replyTargetSessionId: oldAskerId,
		replyTo: askId,
	};
	await b!.opened.state.pendingAsks.record({
		senderSessionId: oldAskerId,
		targetSessionId: replier.info.id,
		messageId: askId,
	});
	const reply = message({ replyTo: askId, content: { text: "cross-group answer for old asker" } });
	const enqueued = await b!.opened.state.outbox.enqueue({
		targetIdentity: deliveryTargetIdentity(reconnectedAsker),
		originBrokerId: b!.router.brokerId,
		digest: `mismatch:${reply.id}`,
		frame: {
			type: "message",
			from: replier.info,
			replyClaim: { askerSessionId: oldAskerId },
			message: reply,
		},
		routeClaim: { route, kind: "reply" },
	});
	assert.equal(enqueued.status, "inserted");
	await b!.opened.bus.publish({
		brokerId: a!.router.brokerId,
		reason: "outbox",
		version: enqueued.row.sequence,
		targetIdentity: deliveryTargetIdentity(reconnectedAsker),
	});
	const failed = await vi.waitFor(
		async () => {
			const row = await a!.opened.state.outbox.read(reply.id);
			assert.ok(row.status === "found" && row.row.state === "failed", "mismatched recipient not refused yet");
			return row.row;
		},
		{ timeout: 10_000, interval: 20 },
	);
	assert.ok(failed.failureReason !== undefined);
	assert.deepEqual(messageFrames(reconnectedAsker, reply.id), [], "never handed over to a different session id");
	// Refused before beginHandoff (+C), so the claim reopened cleanly without tombstoning.
	await vi.waitFor(
		async () => assert.deepEqual(await a!.opened.state.pendingAsks.matchesReply(route), { status: "match" }),
		{ timeout: 10_000, interval: 20 },
	);
	assert.equal(await a!.opened.state.pendingAsks.isSettled(route), false);
});

test("a reply an earlier release queued, which the upgrade gave its ask's route to, is handed over once under that claim", async () => {
	const [a, b] = await cluster();
	const asker = await a!.connect("asker", { group: "askers" });
	const replier = await b!.connect("replier", { group: "repliers" });
	const askId = randomUUID();
	await b!.opened.state.pendingAsks.record({
		senderSessionId: asker.info.id,
		targetSessionId: replier.info.id,
		messageId: askId,
	});
	const legacy = message({ replyTo: askId, content: { text: "the answer an earlier release queued" } });
	const enqueued = await b!.opened.state.outbox.enqueue({
		targetIdentity: deliveryTargetIdentity(asker),
		originBrokerId: "a-broker-of-an-earlier-release",
		digest: `legacy:${legacy.id}`,
		frame: { type: "message", from: replier.info, message: legacy },
	});
	assert.equal(enqueued.status, "inserted");
	if (enqueued.status !== "inserted") return;
	// As the upgrade moves the route: claimed by the reply that release queued for it (`retireLegacyRoutes`).
	await b!.database.run(
		"UPDATE mn_intercom_reply_routes SET replied = ?, reply_id = ? WHERE message_id = ?",
		enqueued.row.sequence + 1,
		legacy.id,
		askId,
	);
	await b!.opened.bus.publish({
		brokerId: a!.router.brokerId,
		reason: "outbox",
		version: enqueued.row.sequence,
		targetIdentity: deliveryTargetIdentity(asker),
	});
	const frame = await waitFor(() => messageFrames(asker, legacy.id)[0]);
	assert.equal(frame.type === "message" && frame.message.content.text, "the answer an earlier release queued");
	a!.router.received(asker, legacy.id);
	const route = { replySenderSessionId: replier.info.id, replyTargetSessionId: asker.info.id, replyTo: askId };
	await vi.waitFor(async () => assert.equal(await a!.opened.state.pendingAsks.isSettled(route), true), {
		timeout: 10_000,
		interval: 20,
	});
	assert.deepEqual(await a!.opened.state.pendingAsks.matchesReply(route), { status: "no-match" });
});

test("a released asker's open asks move to its owner in one write: if keeping them fails, they stay where they were", async () => {
	const [a] = await cluster(1);
	const state = a!.opened.state;
	assert.ok(state.moveOpenAsksToOwner !== undefined);
	const ask = (messageId: string) => ({ senderSessionId: "child", targetSessionId: "replier", messageId });
	await state.pendingAsks.record(ask("q-open"));
	await state.pendingAsks.record(ask("q-kept"));
	const route = (messageId: string) => ({
		replySenderSessionId: "replier",
		replyTargetSessionId: "child",
		replyTo: messageId,
	});
	const owner = { childName: "worker", ownerSessionId: "owner" };
	// The owner's released asks refuse every write: the move fails as a whole.
	await a!.database.exec(
		`CREATE TRIGGER refuse_released BEFORE INSERT ON mn_intercom_released_asks BEGIN SELECT RAISE(ABORT, 'refused'); END`,
	);
	await assert.rejects(state.moveOpenAsksToOwner(ask("q-open").senderSessionId, owner, 60_000));
	assert.deepEqual(await state.pendingAsks.matchesReply(route("q-open")), { status: "match" }, "still its route");
	await a!.database.exec("DROP TRIGGER refuse_released");
	assert.deepEqual(await state.moveOpenAsksToOwner("child", owner, 60_000), {
		status: "taken",
		asks: [ask("q-open"), ask("q-kept")],
	});
	assert.deepEqual(await state.pendingAsks.matchesReply(route("q-open")), { status: "no-match" });
	const kept = await state.releasedAsks.lookup({ questionId: "q-open", replierSessionId: "replier" });
	assert.equal(kept.status === "found" && kept.ask.ownerSessionId, "owner");
});
