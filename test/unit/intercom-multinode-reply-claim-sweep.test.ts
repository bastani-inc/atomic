import assert from "node:assert/strict";
import { join } from "node:path";
import { openNodeSqliteDatabase } from "@bastani/atomic/storage";
import { afterEach, test, vi } from "vitest";
import { UNAUTHORIZED_REPLY_REASON } from "../../packages/intercom/broker/delivery-failure-reason.js";
import {
	type IntercomDeliveryFrame,
	OUTBOX_CLAIM_STALE_AFTER_MS,
} from "../../packages/intercom/broker/multinode-state-store.js";
import { openSqlOutboxStore } from "../../packages/intercom/broker/sql-outbox-store.js";
import {
	openSqlPendingAskStore,
	RETIRED_ROUTES_MESSAGE,
} from "../../packages/intercom/broker/sql-pending-ask-store.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";
import {
	CROSS_NODE_WAIT_MS,
	cluster,
	message,
	messageFrames,
	outcomeOf,
	reasonOf,
	runCleanups,
	waitFor,
} from "./intercom-multinode-broker-routing-helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await runCleanups();
});

function replyFrame(id: string, fromId: string, askerId: string, replyTo: string, text: string): IntercomDeliveryFrame {
	return {
		type: "message",
		from: {
			id: fromId,
			name: fromId,
			cwd: "/work",
			model: "test",
			pid: 1,
			startedAt: 1,
			lastActivity: 1,
			status: "idle",
			group: "default",
			groups: ["default"],
		},
		replyClaim: { askerSessionId: askerId },
		message: { id, timestamp: Date.now(), replyTo, content: { text } },
	};
}

async function openStores() {
	const dir = makeTempDirectory("intercom-claim-sweep-");
	cleanups.push(() => removeTempDirectory(dir));
	const db = await openNodeSqliteDatabase(join(dir, "shared.sqlite"));
	cleanups.push(() => db.close());
	const pending = await openSqlPendingAskStore({ database: db, prefix: "mn_" });
	const outbox = await openSqlOutboxStore({ database: db, prefix: "mn_" });
	return { db, pending, outbox };
}

test("settleTerminalClaims resolves delivered, pre-handoff failed, and post-handoff failed claims while outbox.prune retains referenced rows", async () => {
	const { db, pending, outbox } = await openStores();

	// 1. Delivered outbox row whose settleClaim crashed: outbox.prune retains it; sweep settles + tombstones; next prune deletes it.
	const askDel = { senderSessionId: "asker", targetSessionId: "replier", messageId: "q-del" };
	const routeDel = { replySenderSessionId: "replier", replyTargetSessionId: "asker", replyTo: "q-del" };
	await pending.record(askDel);
	const enqDel = await outbox.enqueue({
		targetIdentity: "t-del",
		originBrokerId: "b1",
		digest: "d-del",
		frame: replyFrame("m-del", "replier", "asker", "q-del", "answer"),
		routeClaim: { route: routeDel, kind: "reply" },
	});
	assert.equal(enqDel.status, "inserted");
	const claimDel = await outbox.claim({ claimantId: "b1", targetIdentity: "t-del", staleAfterMs: 60_000 });
	assert.equal(claimDel.status, "claimed");
	assert.deepEqual(
		await pending.beginHandoff({ route: routeDel, sequence: enqDel.row.sequence, delivery: claimDel.rows[0]!.claim }),
		{ status: "handed" },
	);
	assert.equal((await outbox.markDelivered(claimDel.rows[0]!.claim)).status, "delivered");
	await db.run(
		"UPDATE mn_intercom_outbox SET settled_at = settled_at - 100000, write_mark = CASE WHEN write_mark = 1 THEN 2 ELSE 1 END WHERE sequence = ?",
		enqDel.row.sequence,
	);

	assert.equal(await outbox.prune(1_000), 0, "referenced delivered row must not be pruned before sweep");
	assert.deepEqual(await pending.settleTerminalClaims?.(), { status: "settled", settled: 1, reopened: 0 });
	assert.deepEqual(await pending.matchesReply(routeDel), { status: "no-match" });
	assert.equal(await pending.isSettled(routeDel), true);
	assert.equal(await outbox.prune(1_000), 1, "unreferenced delivered row is pruned once settled");

	// 2. Pre-handoff failed row (+C): prune retains it; sweep reopens the route with no tombstone; next prune deletes it.
	const askPre = { senderSessionId: "asker", targetSessionId: "replier", messageId: "q-pre" };
	const routePre = { replySenderSessionId: "replier", replyTargetSessionId: "asker", replyTo: "q-pre" };
	await pending.record(askPre);
	const enqPre = await outbox.enqueue({
		targetIdentity: "t-pre",
		originBrokerId: "b1",
		digest: "d-pre",
		frame: replyFrame("m-pre", "replier", "asker", "q-pre", "pre-fail"),
		routeClaim: { route: routePre, kind: "reply" },
	});
	assert.equal(enqPre.status, "inserted");
	const claimPre = await outbox.claim({ claimantId: "b1", targetIdentity: "t-pre", staleAfterMs: 60_000 });
	assert.equal(claimPre.status, "claimed");
	assert.equal((await outbox.markFailed(claimPre.rows[0]!.claim, "pre-handoff refused")).status, "failed");
	await db.run(
		"UPDATE mn_intercom_outbox SET settled_at = settled_at - 100000, write_mark = CASE WHEN write_mark = 1 THEN 2 ELSE 1 END WHERE sequence = ?",
		enqPre.row.sequence,
	);

	assert.equal(await outbox.prune(1_000), 0, "referenced failed +C row must not be pruned before sweep");
	assert.deepEqual(await pending.settleTerminalClaims?.(), { status: "settled", settled: 0, reopened: 1 });
	assert.deepEqual(await pending.matchesReply(routePre), { status: "match" });
	assert.equal(await pending.isSettled(routePre), false);
	assert.equal(await outbox.prune(1_000), 1, "unreferenced failed row is pruned after reopen");

	// 3. Post-handoff failed row (-C): prune retains it; sweep closes with tombstone (never reopens).
	const askPost = { senderSessionId: "asker", targetSessionId: "replier", messageId: "q-post" };
	const routePost = { replySenderSessionId: "replier", replyTargetSessionId: "asker", replyTo: "q-post" };
	await pending.record(askPost);
	const enqPost = await outbox.enqueue({
		targetIdentity: "t-post",
		originBrokerId: "b1",
		digest: "d-post",
		frame: replyFrame("m-post", "replier", "asker", "q-post", "post-fail"),
		routeClaim: { route: routePost, kind: "reply" },
	});
	assert.equal(enqPost.status, "inserted");
	const claimPost = await outbox.claim({ claimantId: "b1", targetIdentity: "t-post", staleAfterMs: 60_000 });
	assert.equal(claimPost.status, "claimed");
	assert.deepEqual(
		await pending.beginHandoff({
			route: routePost,
			sequence: enqPost.row.sequence,
			delivery: claimPost.rows[0]!.claim,
		}),
		{ status: "handed" },
	);
	assert.equal((await outbox.markFailed(claimPost.rows[0]!.claim, "post-handoff failed")).status, "failed");
	await db.run(
		"UPDATE mn_intercom_outbox SET settled_at = settled_at - 100000, write_mark = CASE WHEN write_mark = 1 THEN 2 ELSE 1 END WHERE sequence = ?",
		enqPost.row.sequence,
	);

	assert.equal(await outbox.prune(1_000), 0, "referenced failed -C row must not be pruned before sweep");
	assert.deepEqual(await pending.settleTerminalClaims?.(), { status: "settled", settled: 1, reopened: 0 });
	assert.deepEqual(await pending.matchesReply(routePost), { status: "no-match" });
	assert.equal(await pending.isSettled(routePost), true);
	assert.equal(await outbox.prune(1_000), 1, "unreferenced failed -C row is pruned after close");
});

test("failure claims require ended_at NOT NULL and legacy retired tables reject writes", async () => {
	const { db, pending, outbox } = await openStores();

	// Legacy write-reject triggers on retired tables.
	await assert.rejects(
		db.run(
			"INSERT INTO mn_intercom_pending_asks(sender_session_id, target_session_id, message_id) VALUES ('a', 'b', 'q')",
		),
		(error: Error) => error.message.includes(RETIRED_ROUTES_MESSAGE),
	);
	await assert.rejects(
		db.run(
			"INSERT INTO mn_intercom_settled_asks(sender_session_id, target_session_id, message_id, settled_at) VALUES ('a', 'b', 'q', 1)",
		),
		(error: Error) => error.message.includes(RETIRED_ROUTES_MESSAGE),
	);

	// Open (un-ended) ask refuses a failure claim; after endForTarget, failure claim wins and user reply claim fails.
	const ask = { senderSessionId: "asker", targetSessionId: "replier", messageId: "q-end" };
	const route = { replySenderSessionId: "replier", replyTargetSessionId: "asker", replyTo: "q-end" };
	await pending.record(ask);
	const prematureFail = await outbox.enqueue({
		targetIdentity: "t-end",
		originBrokerId: "b1",
		digest: "d-fail-1",
		frame: replyFrame("ended:q-end", "replier", "asker", "q-end", "ended"),
		owed: true,
		routeClaim: { route, kind: "failure" },
	});
	assert.deepEqual(prematureFail, { status: "unclaimable" });

	assert.deepEqual(await pending.endForTarget("replier"), { status: "listed", asks: [ask] });
	// Ended route refuses a user reply claim.
	const lateReply = await outbox.enqueue({
		targetIdentity: "t-end",
		originBrokerId: "b1",
		digest: "d-reply",
		frame: replyFrame("reply:q-end", "replier", "asker", "q-end", "late answer"),
		routeClaim: { route, kind: "reply" },
	});
	assert.deepEqual(lateReply, { status: "unclaimable" });

	// Failure claim wins atomically.
	const failClaim = await outbox.enqueue({
		targetIdentity: "t-end",
		originBrokerId: "b1",
		digest: "d-fail-2",
		frame: replyFrame("ended:q-end", "replier", "asker", "q-end", "ended"),
		owed: true,
		routeClaim: { route, kind: "failure" },
	});
	assert.equal(failClaim.status, "inserted");
	// Second failure claim is rejected (`unclaimable` or `duplicate` for same id).
	const secondFail = await outbox.enqueue({
		targetIdentity: "t-end",
		originBrokerId: "b2",
		digest: "d-fail-3",
		frame: replyFrame("ended-2:q-end", "replier", "asker", "q-end", "ended again"),
		owed: true,
		routeClaim: { route, kind: "failure" },
	});
	assert.deepEqual(secondFail, { status: "unclaimable" });
});

test("standalone outbox.prune and pending.settleTerminalClaims handle missing sibling table cleanly", async () => {
	const dir = makeTempDirectory("intercom-claim-standalone-");
	cleanups.push(() => removeTempDirectory(dir));
	const dbOutboxOnly = await openNodeSqliteDatabase(join(dir, "outbox-only.sqlite"));
	cleanups.push(() => dbOutboxOnly.close());
	const outboxOnly = await openSqlOutboxStore({ database: dbOutboxOnly, prefix: "mn_" });
	assert.equal(await outboxOnly.prune(0), 0);

	const dbRoutesOnly = await openNodeSqliteDatabase(join(dir, "routes-only.sqlite"));
	cleanups.push(() => dbRoutesOnly.close());
	const routesOnly = await openSqlPendingAskStore({ database: dbRoutesOnly, prefix: "mn_" });
	assert.deepEqual(await routesOnly.settleTerminalClaims?.(), { status: "settled", settled: 0, reopened: 0 });
});

test("published route deletes local dormant copy and settleRestoredRoutes drops any local route that meets a claimed shared row", async () => {
	const [a, b] = await cluster(2);
	const asker = await a!.connect("asker");
	const replier = await a!.connect("replier");
	const ask = { senderSessionId: asker.info.id, targetSessionId: replier.info.id, messageId: message().id };
	const route = {
		replySenderSessionId: replier.info.id,
		replyTargetSessionId: asker.info.id,
		replyTo: ask.messageId,
	};

	// 1. Publishing deletes the local dormant copy so restoreDormant never restores a duplicate local route.
	a!.pendingQuestions.keepDormant([ask], asker.registrationReturnAddress, () => true);
	await a!.router.publishAwayRoutes([ask]);
	assert.equal(a!.pendingQuestions.isDormant(ask), false);
	assert.deepEqual(
		a!.pendingQuestions.restoreDormant(asker.info.id, asker.registrationReturnAddress, () => true),
		[],
		"published route has no dormant local copy left to restore",
	);

	// 2. Peer broker claims the shared route via outbox.enqueue; if broker a's settleRestoredRoutes meets that
	// claimed shared row (releaseRoute returns no-match), broker a drops its local live route so it cannot authorize
	// a second reply locally, while leaving the shared claim untouched.
	const claimed = await b!.opened.state.outbox.enqueue({
		targetIdentity: "peer-asker-identity",
		originBrokerId: b!.router.brokerId,
		digest: "claim-digest",
		frame: replyFrame("peer-reply", replier.info.id, asker.info.id, ask.messageId, "from-peer"),
		routeClaim: { route, kind: "reply" },
	});
	assert.equal(claimed.status, "inserted");
	assert.deepEqual(await b!.opened.state.pendingAsks.matchesReply(route), { status: "claimed" });

	a!.pendingQuestions.record(ask.senderSessionId, ask.targetSessionId, ask.messageId);
	assert.equal(a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, ask.messageId), true);
	a!.router.settleRestoredRoutes([ask]);
	await vi.waitFor(
		() => assert.equal(a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, ask.messageId), false),
		{ timeout: CROSS_NODE_WAIT_MS, interval: 15 },
	);
	assert.deepEqual(await b!.opened.state.pendingAsks.matchesReply(route), { status: "claimed" });
	assert.equal(await b!.opened.state.pendingAsks.isSettled(route), false);

	// 3. When a peer republishes an open route at a newer generation so releaseRoute(oldOrder) returns no-match
	// while the shared route is still open (`match`), settleRestoredRoutes still drops the local live copy so no
	// dual local + shared authorization survives.
	const askGen = { senderSessionId: asker.info.id, targetSessionId: replier.info.id, messageId: message().id };
	const routeGen = {
		replySenderSessionId: replier.info.id,
		replyTargetSessionId: asker.info.id,
		replyTo: askGen.messageId,
	};
	a!.pendingQuestions.keepDormant([askGen], asker.registrationReturnAddress, () => true);
	await a!.router.publishAwayRoutes([askGen]);
	const bumped = await b!.opened.state.pendingAsks.record(askGen, { advanceGeneration: true });
	assert.equal(bumped.status, "duplicate");
	a!.pendingQuestions.record(askGen.senderSessionId, askGen.targetSessionId, askGen.messageId);
	a!.router.settleRestoredRoutes([askGen]);
	await vi.waitFor(
		() => assert.equal(a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, askGen.messageId), false),
		{ timeout: CROSS_NODE_WAIT_MS, interval: 15 },
	);
	assert.deepEqual(await b!.opened.state.pendingAsks.matchesReply(routeGen), { status: "match" });
});

test("restored local route stays fenced until shared promotion resolves and never authorizes beside a shared claim", async () => {
	const [a, b] = await cluster(2);
	const asker = await a!.connect("asker", { group: "askers" });
	const replier = await a!.connect("replier", { group: "repliers" });
	const ask = { senderSessionId: asker.info.id, targetSessionId: replier.info.id, messageId: message().id };
	const route = {
		replySenderSessionId: replier.info.id,
		replyTargetSessionId: asker.info.id,
		replyTo: ask.messageId,
	};

	a!.pendingQuestions.keepDormant([ask], asker.registrationReturnAddress, () => true);
	await a!.router.publishAwayRoutes([ask]);

	const promoteStarted = Promise.withResolvers<void>();
	const allowPromote = Promise.withResolvers<void>();
	const pendingA = a!.opened.state.pendingAsks;
	const origRecord = pendingA.record.bind(pendingA);
	pendingA.record = async (...args) => {
		if (args[0].messageId === ask.messageId) {
			promoteStarted.resolve();
			await allowPromote.promise;
		}
		return origRecord(...args);
	};

	try {
		a!.pendingQuestions.record(ask.senderSessionId, ask.targetSessionId, ask.messageId);
		a!.router.settleRestoredRoutes([ask]);
		// Immediately fenced before shared promotion resolves.
		assert.equal(
			a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, ask.messageId),
			false,
			"restored route must stay fenced while promotion is unresolved",
		);
		await promoteStarted.promise;
		// Peer broker wins the shared claim while broker a's promotion is paused.
		const peerClaim = await b!.opened.state.outbox.enqueue({
			targetIdentity: "peer-asker-identity",
			originBrokerId: b!.router.brokerId,
			digest: "peer-claim-digest",
			frame: replyFrame("peer-reply-wins", replier.info.id, asker.info.id, ask.messageId, "peer"),
			routeClaim: { route, kind: "reply" },
		});
		assert.equal(peerClaim.status, "inserted");

		// A local reply attempted on broker a while promotion is still paused must NOT authorize locally.
		const localAttempt = message({ replyTo: ask.messageId, content: { text: "local-race" } });
		a!.send(replier, asker.info.id, localAttempt, { requirePendingReply: true, expectedRecipientId: asker.info.id });
		allowPromote.resolve();
		const outcome = await waitFor(() => outcomeOf(replier, localAttempt.id));
		assert.equal(outcome.type, "delivery_failed");
		assert.equal(outcome.type === "delivery_failed" && outcome.routeUnavailable, true);
		assert.deepEqual(
			messageFrames(asker, localAttempt.id),
			[],
			"fenced local route never delivered beside shared claim",
		);
		assert.equal(a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, ask.messageId), false);
	} finally {
		allowPromote.resolve();
	}
});

test("restored local route with unknown publish generation defers to the shared claim path instead of dual-authorizing", async () => {
	const [a, b] = await cluster(2);
	const asker = await a!.connect("asker", { group: "askers" });
	const replier = await a!.connect("replier", { group: "repliers" });
	const ask = { senderSessionId: asker.info.id, targetSessionId: replier.info.id, messageId: message().id };
	const route = {
		replySenderSessionId: replier.info.id,
		replyTargetSessionId: asker.info.id,
		replyTo: ask.messageId,
	};

	// Peer broker recorded the shared route, so broker a has no publishedOrders entry for it.
	await b!.opened.state.pendingAsks.record(ask);
	a!.pendingQuestions.record(ask.senderSessionId, ask.targetSessionId, ask.messageId);
	a!.router.settleRestoredRoutes([ask]);

	// Immediately fenced; once settled, broker a drops its local copy and leaves the shared route intact.
	assert.equal(a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, ask.messageId), false);
	await vi.waitFor(
		async () => {
			assert.equal(a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, ask.messageId), false);
			assert.deepEqual(await b!.opened.state.pendingAsks.matchesReply(route), { status: "match" });
		},
		{ timeout: CROSS_NODE_WAIT_MS, interval: 15 },
	);

	// Replying on broker a claims the shared route via the outbox, so a competing reply cannot also claim it.
	const reply = message({ replyTo: ask.messageId, content: { text: "shared-claim-answer" } });
	a!.send(replier, asker.info.id, reply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => messageFrames(asker, reply.id)[0]);
	assert.deepEqual(await b!.opened.state.pendingAsks.matchesReply(route), { status: "claimed" });
	a!.router.received(asker, reply.id);
	assert.equal((await waitFor(() => outcomeOf(replier, reply.id))).type, "delivered");
	assert.equal(await b!.opened.state.pendingAsks.isSettled(route), true);
});

test("restored local route stays fenced across a transient record error until retry promotes it to shared storage", async () => {
	const [a] = await cluster(1);
	const asker = await a!.connect("asker", { group: "askers" });
	const replier = await a!.connect("replier", { group: "repliers" });
	const ask = { senderSessionId: asker.info.id, targetSessionId: replier.info.id, messageId: message().id };
	const route = {
		replySenderSessionId: replier.info.id,
		replyTargetSessionId: asker.info.id,
		replyTo: ask.messageId,
	};

	const pending = a!.opened.state.pendingAsks;
	const origRecord = pending.record.bind(pending);
	let attempts = 0;
	pending.record = async (...args) => {
		if (args[0].messageId === ask.messageId && attempts++ === 0) {
			throw new Error("transient shared DB failure during restore promotion");
		}
		return origRecord(...args);
	};

	a!.pendingQuestions.record(ask.senderSessionId, ask.targetSessionId, ask.messageId);
	a!.router.settleRestoredRoutes([ask]);
	await vi.waitFor(() => assert.equal(attempts, 1), { timeout: CROSS_NODE_WAIT_MS, interval: 10 });
	// Still fenced after the failed attempt — never locally live, and replies stay retryable until shared promotion succeeds.
	assert.equal(a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, ask.messageId), false);
	assert.equal(a!.pendingQuestions.isRestoredFenced(replier.info.id, asker.info.id, ask.messageId), true);
	// Once retry runs and record succeeds, the local copy is dropped and the shared route is the sole authority.
	await vi.waitFor(
		async () => {
			assert.equal(a!.pendingQuestions.isRestoredFenced(replier.info.id, asker.info.id, ask.messageId), false);
			assert.equal(a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, ask.messageId), false);
			assert.deepEqual(await pending.matchesReply(route), { status: "match" });
		},
		{ timeout: CROSS_NODE_WAIT_MS, interval: 25 },
	);
	// Replying now resolves cleanly through the shared claim path.
	const reply = message({ replyTo: ask.messageId, content: { text: "after-retry-promotion" } });
	a!.send(replier, asker.info.id, reply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => messageFrames(asker, reply.id)[0]);
	a!.router.received(asker, reply.id);
	assert.equal((await waitFor(() => outcomeOf(replier, reply.id))).type, "delivered");
	assert.equal(await pending.isSettled(route), true);
});

test("peer publication during restore resolution never leaves dual local and shared authority", async () => {
	const [a, b] = await cluster(2);
	const asker = await a!.connect("asker", { group: "askers" });
	const replier = await a!.connect("replier", { group: "repliers" });
	const ask = { senderSessionId: asker.info.id, targetSessionId: replier.info.id, messageId: message().id };
	const route = {
		replySenderSessionId: replier.info.id,
		replyTargetSessionId: asker.info.id,
		replyTo: ask.messageId,
	};

	// Ask is initially absent from shared storage; pause broker a's restore check right after it observes absence
	// (or during its shared promotion) while peer broker b concurrently publishes and claims the same route.
	const pendingA = a!.opened.state.pendingAsks;
	const origMatches = pendingA.matchesReply.bind(pendingA);
	const origRecord = pendingA.record.bind(pendingA);
	const checked = Promise.withResolvers<void>();
	const allowFinish = Promise.withResolvers<void>();
	let paused = false;
	pendingA.matchesReply = async (r) => {
		const result = await origMatches(r);
		if (r.replyTo === ask.messageId && !paused) {
			paused = true;
			checked.resolve();
			await allowFinish.promise;
		}
		return result;
	};
	pendingA.record = async (recordedAsk, options) => {
		if (recordedAsk.messageId === ask.messageId && !paused) {
			paused = true;
			checked.resolve();
			await allowFinish.promise;
		}
		return origRecord(recordedAsk, options);
	};

	try {
		a!.pendingQuestions.record(ask.senderSessionId, ask.targetSessionId, ask.messageId);
		a!.router.settleRestoredRoutes([ask]);
		await checked.promise;

		// Peer publishes and claims the shared route while broker a's restore decision is in flight.
		assert.deepEqual(await b!.opened.state.pendingAsks.record(ask), { status: "recorded" });
		const peerClaim = await b!.opened.state.outbox.enqueue({
			targetIdentity: "peer-asker-identity",
			originBrokerId: b!.router.brokerId,
			digest: "peer-mid-restore",
			frame: replyFrame("peer-mid-restore", replier.info.id, asker.info.id, ask.messageId, "peer"),
			routeClaim: { route, kind: "reply" },
		});
		assert.equal(peerClaim.status, "inserted");

		allowFinish.resolve();
		await new Promise((resolve) => setTimeout(resolve, 100));

		// Broker a must NEVER unfence a local route beside the peer's shared claim.
		assert.equal(
			a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, ask.messageId),
			false,
			"local route must never unfence when peer published during restore resolution",
		);
		const localAttempt = message({ replyTo: ask.messageId, content: { text: "dual-auth-attempt" } });
		a!.send(replier, asker.info.id, localAttempt, { requirePendingReply: true, expectedRecipientId: asker.info.id });
		const outcome = await waitFor(() => outcomeOf(replier, localAttempt.id));
		assert.equal(outcome.type, "delivery_failed");
		assert.equal(outcome.type === "delivery_failed" && outcome.routeUnavailable, true);
		assert.deepEqual(messageFrames(asker, localAttempt.id), []);
		assert.deepEqual(await b!.opened.state.pendingAsks.matchesReply(route), { status: "claimed" });
	} finally {
		allowFinish.resolve();
	}
});

test("legacy held route (replied = 1) turns from retryable refusal into permanent refusal once staleness bound passes", async () => {
	const [a, b] = await cluster(2);
	const asker = await a!.connect("asker", { group: "askers" });
	const replier = await b!.connect("replier", { group: "repliers" });
	const askId = message().id;
	const route = {
		replySenderSessionId: replier.info.id,
		replyTargetSessionId: asker.info.id,
		replyTo: askId,
	};
	// Simulate a legacy-held route written by cutover (`replied = 1`, `reply_id IS NULL`, `held_at = now`).
	await a!.database.run(
		"INSERT INTO mn_intercom_reply_routes(sender_session_id, target_session_id, message_id, replied, reply_id, held_at) VALUES (?, ?, ?, 1, NULL, ?)",
		asker.info.id,
		replier.info.id,
		askId,
		Date.now(),
	);
	assert.deepEqual(await a!.opened.state.pendingAsks.matchesReply(route), { status: "claimed" });
	assert.deepEqual(await a!.opened.state.pendingAsks.settleTerminalClaims!(), {
		status: "settled",
		settled: 0,
		reopened: 0,
	});

	// While held within the staleness bound, a new reply gets a retryable refusal (never delivered).
	const early = message({ replyTo: askId, content: { text: "too-soon" } });
	b!.send(replier, asker.info.id, early, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const earlyOutcome = await waitFor(() => outcomeOf(replier, early.id));
	assert.equal(earlyOutcome.type, "delivery_failed");
	assert.equal(earlyOutcome.type === "delivery_failed" && earlyOutcome.routeUnavailable, true);
	assert.deepEqual(messageFrames(asker, early.id), []);

	// Once OUTBOX_CLAIM_STALE_AFTER_MS elapses since cutover, sweep tombstones the held route.
	await a!.database.run(
		"UPDATE mn_intercom_reply_routes SET held_at = held_at - ? WHERE message_id = ?",
		OUTBOX_CLAIM_STALE_AFTER_MS + 1_000,
		askId,
	);
	assert.deepEqual(await a!.opened.state.pendingAsks.settleTerminalClaims!(), {
		status: "settled",
		settled: 1,
		reopened: 0,
	});
	assert.deepEqual(await a!.opened.state.pendingAsks.matchesReply(route), { status: "no-match" });
	assert.equal(await a!.opened.state.pendingAsks.isSettled(route), true);

	// Subsequent replies immediately get a final permanent refusal rather than retrying forever.
	const late = message({ replyTo: askId, content: { text: "after-expiry" } });
	b!.send(replier, asker.info.id, late, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const lateOutcome = await waitFor(() => outcomeOf(replier, late.id));
	assert.equal(lateOutcome.type, "delivery_failed");
	assert.equal(lateOutcome.type === "delivery_failed" && lateOutcome.routeUnavailable, undefined);
	assert.equal(reasonOf(lateOutcome), UNAUTHORIZED_REPLY_REASON);
	assert.deepEqual(messageFrames(asker, late.id), []);
});

test("empty settleTerminalClaims takes no SQLite write lock while another connection holds an open write transaction", async () => {
	const dir = makeTempDirectory("intercom-sweep-readonly-");
	cleanups.push(() => removeTempDirectory(dir));
	const dbPath = join(dir, "shared.sqlite");
	const dbA = await openNodeSqliteDatabase(dbPath, { lockWaitMs: 50 });
	cleanups.push(() => dbA.close());
	const dbB = await openNodeSqliteDatabase(dbPath, { lockWaitMs: 50 });
	cleanups.push(() => dbB.close());
	await openSqlOutboxStore({ database: dbA, prefix: "mn_" });
	const pendingB = await openSqlPendingAskStore({ database: dbB, prefix: "mn_" });

	const writerLocked = Promise.withResolvers<void>();
	const releaseWriter = Promise.withResolvers<void>();
	const heldWrite = dbA.transaction(async (tx) => {
		await tx.run(
			"INSERT INTO mn_intercom_reply_routes(sender_session_id, target_session_id, message_id) VALUES ('a', 'b', 'q-open')",
		);
		writerLocked.resolve();
		await releaseWriter.promise;
	});
	try {
		await writerLocked.promise;
		assert.deepEqual(await pendingB.settleTerminalClaims!(), { status: "settled", settled: 0, reopened: 0 });
	} finally {
		releaseWriter.resolve();
		await heldWrite;
	}
});
