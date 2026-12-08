import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type net from "node:net";
import { join } from "node:path";
import { openNodeSqliteDatabase } from "@bastani/atomic/storage";
import { afterEach, test, vi } from "vitest";
import { AwayAsks } from "../../packages/intercom/broker/away-asks.js";
import { DeliveredMessageCache } from "../../packages/intercom/broker/delivered-message-cache.js";
import {
	ROUTE_UNAVAILABLE_REASON,
	UNAUTHORIZED_REPLY_REASON,
} from "../../packages/intercom/broker/delivery-failure-reason.js";
import { MultiNodeRouter, type PendingRouteSettlement } from "../../packages/intercom/broker/multinode-router.js";
import {
	BROKER_LEASE_RENEW_INTERVAL_MS,
	BROKER_LEASE_STALE_AFTER_MS,
} from "../../packages/intercom/broker/multinode-state-store.js";
import { borrowedDatabase, openIntercomBrokerState } from "../../packages/intercom/broker/open-broker-state.js";
import { PendingQuestionIndex } from "../../packages/intercom/broker/pending-question-index.js";
import {
	type BrokerConnectedSession,
	handleBrokerSend,
	ROUTE_RESTORATION_WAIT_MS,
} from "../../packages/intercom/broker/send-handler.js";
import { SupervisorChannelCache } from "../../packages/intercom/broker/supervisor-channel.js";
import type { BrokerMessage } from "../../packages/intercom/types.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";
import {
	BUS_POLL_INTERVAL_MS,
	CROSS_NODE_WAIT_MS,
	cleanups,
	cluster,
	message,
	messageFrames,
	Node,
	outcomeOf,
	reasonOf,
	runCleanups,
	waitFor,
} from "./intercom-multinode-broker-routing-helpers.js";

afterEach(async () => {
	vi.useRealTimers();
	await runCleanups();
});

async function setupRestartPair() {
	const directory = makeTempDirectory("intercom-away-restart-");
	const shared = await openNodeSqliteDatabase(join(directory, "shared.sqlite"));
	const a = await Node.start("a", directory, shared);
	const openedB = await openIntercomBrokerState(
		{ openDatabase: async () => borrowedDatabase(shared), prefix: "mn_" },
		{ pollIntervalMs: BUS_POLL_INTERVAL_MS },
	);
	const routersToClose: MultiNodeRouter[] = [];
	const cachesToClose: DeliveredMessageCache[] = [];
	cleanups.push(async () => {
		for (const router of routersToClose) await router.close().catch(() => {});
		for (const cache of cachesToClose) cache.close();
		await a.close();
		await openedB.bus.close();
		await openedB.state.close();
		await shared.close();
		await removeTempDirectory(directory);
	});

	const asker = await a.connect("asker");
	const recipient = await a.connect("recipient");
	const bystander = await a.connect("bystander");

	const oldBrokerId = randomUUID();
	const homeB = "home-broker-b";
	const instanceKeyB = "sock-b";
	const nodeIdB = "node-b";
	const hostIdB = "host-b";
	await shared.run(
		`INSERT INTO mn_intercom_leases(kind, key, holder_id, fencing_token, last_token, subject_json, renewed_at, first_acquired_order)
		 VALUES ('broker', ?, ?, 1, 1, ?, ?, 1)`,
		oldBrokerId,
		oldBrokerId,
		JSON.stringify({
			kind: "broker",
			brokerId: oldBrokerId,
			nodeId: nodeIdB,
			home: homeB,
			instanceKey: `${nodeIdB}:${hostIdB}:${instanceKeyB}`,
			pid: 999_999,
		}),
		Date.now() - 2 * BROKER_LEASE_RENEW_INTERVAL_MS,
	);

	const askId = randomUUID();
	const pendingQuestionsB = new PendingQuestionIndex();
	pendingQuestionsB.keepDormant(
		[{ senderSessionId: asker.info.id, targetSessionId: recipient.info.id, messageId: askId }],
		asker.registrationReturnAddress,
		() => true,
	);
	const deliveredB = new DeliveredMessageCache(undefined, undefined, join(directory, "b-delivered.sqlite"));
	cachesToClose.push(deliveredB);

	const startB = (pendingRouteSettlements?: Map<string, PendingRouteSettlement>) =>
		MultiNodeRouter.start({
			state: openedB.state,
			bus: openedB.bus,
			home: homeB,
			nodeId: nodeIdB,
			hostIdentity: hostIdB,
			instanceKey: instanceKeyB,
			isProcessAlive: () => false,
			...(pendingRouteSettlements === undefined ? {} : { pendingRouteSettlements }),
			host: {
				sessions: new Map<string, BrokerConnectedSession>(),
				write: () => true,
				writeConfirmed: (_socket, _frame, onSettled) => onSettled(true),
				supervisorCache: new SupervisorChannelCache(),
				pendingQuestions: pendingQuestionsB,
				deliveredMessages: deliveredB,
				dispatch: () => {},
				revokeReleasedReservation: () => {},
				holdsReservation: () => false,
				fence: () => {},
			},
		}).then((router) => {
			routersToClose.push(router);
			return router;
		});

	return { a, openedB, asker, recipient, bystander, askId, oldBrokerId, homeB, pendingQuestionsB, startB };
}

test("restarting broker publishes dormant away routes before retiring or acquiring membership lease, keeping in-flight peer replies retryable (#4997)", async () => {
	const { a, openedB, asker, recipient, bystander, askId, oldBrokerId, homeB, pendingQuestionsB, startB } =
		await setupRestartPair();
	const origRecord = openedB.state.pendingAsks.record.bind(openedB.state.pendingAsks);
	const recordStarted = Promise.withResolvers<void>();
	const releaseRecord = Promise.withResolvers<void>();
	Object.assign(openedB.state.pendingAsks, {
		record: async (ask: Parameters<typeof origRecord>[0]) => {
			if (ask.messageId === askId) {
				recordStarted.resolve();
				await releaseRecord.promise;
			}
			return origRecord(ask);
		},
	});

	const starting = startB();
	// Must enter pendingAsks.record before start() completes or flips membership leases.
	await Promise.race([
		recordStarted.promise,
		starting.then(() => {
			throw new Error("MultiNodeRouter.start resolved before publishing dormant away routes");
		}),
	]);

	// While away-route publication is in flight: old stale lease stays in place and no fresh lease for homeB exists.
	const leasesDuring = await openedB.state.leases.listLive("broker", Number.MAX_SAFE_INTEGER);
	assert.ok(
		leasesDuring.some((lease) => lease.holderId === oldBrokerId),
		"crashed broker's lease must not be retired before away routes are published",
	);
	assert.equal(
		leasesDuring.some(
			(lease) => lease.holderId !== oldBrokerId && lease.subject.kind === "broker" && lease.subject.home === homeB,
		),
		false,
		"restarted broker must not advertise its home lease before away routes are published",
	);

	// A reply arriving on peer broker a while b is still publishing gets retryable route_unavailable, never permanent refusal.
	const duringReply = message({ replyTo: askId, content: { text: "during-restart" } });
	a.send(recipient, asker.info.id, duringReply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const duringOutcome = await waitFor(() => outcomeOf(recipient, duringReply.id));
	assert.equal(duringOutcome.type, "delivery_failed");
	assert.equal(
		duringOutcome.type === "delivery_failed" && duringOutcome.routeUnavailable,
		true,
		reasonOf(duringOutcome),
	);
	assert.deepEqual(messageFrames(asker, duringReply.id), []);

	// Let publication finish; start completes, leases flip, and the route is immediately readable for delivery.
	releaseRecord.resolve();
	await starting;

	const leasesAfter = await openedB.state.leases.listLive("broker", BROKER_LEASE_STALE_AFTER_MS);
	assert.equal(
		leasesAfter.some((lease) => lease.holderId === oldBrokerId),
		false,
		"old lease is retired after routes publish",
	);
	assert.ok(
		leasesAfter.some((lease) => lease.subject.kind === "broker" && lease.subject.home === homeB),
		"new home lease is active after routes publish",
	);
	assert.equal(
		pendingQuestionsB.isDormant({
			senderSessionId: asker.info.id,
			targetSessionId: recipient.info.id,
			messageId: askId,
		}),
		false,
	);

	const afterReply = message({ replyTo: askId, content: { text: "after-restart" } });
	a.send(recipient, asker.info.id, afterReply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => messageFrames(asker, afterReply.id)[0]);
	a.router.received(asker, afterReply.id);
	const delivered = await waitFor(() => outcomeOf(recipient, afterReply.id));
	assert.equal(delivered.type, "delivered", reasonOf(delivered));

	// With every broker up, an unauthorized bystander is still refused permanently and never delivered.
	const forged = message({ replyTo: askId, content: { text: "forged" } });
	a.send(bystander, asker.info.id, forged, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const refused = await waitFor(() => outcomeOf(bystander, forged.id));
	assert.equal(refused.type, "delivery_failed");
	assert.equal(refused.type === "delivery_failed" && refused.routeUnavailable, undefined);
	assert.equal(reasonOf(refused), UNAUTHORIZED_REPLY_REASON);
	assert.deepEqual(messageFrames(asker, forged.id), []);
});

test("transient database error during startup away-route publication aborts start without flipping leases, and retry succeeds (#4997)", async () => {
	const { a, openedB, asker, recipient, askId, oldBrokerId, homeB, pendingQuestionsB, startB } =
		await setupRestartPair();
	const origRecord = openedB.state.pendingAsks.record.bind(openedB.state.pendingAsks);
	let attempts = 0;
	Object.assign(openedB.state.pendingAsks, {
		record: async (ask: Parameters<typeof origRecord>[0]) => {
			if (ask.messageId === askId && ++attempts === 1) {
				throw new Error("transient startup database error");
			}
			return origRecord(ask);
		},
	});

	await assert.rejects(() => startB(), /transient startup database error/);
	assert.equal(attempts, 1);

	// Old lease remains intact, new lease was not acquired, and the dormant ask stays kept locally.
	const leasesAfterFail = await openedB.state.leases.listLive("broker", Number.MAX_SAFE_INTEGER);
	assert.ok(leasesAfterFail.some((lease) => lease.holderId === oldBrokerId));
	assert.equal(
		leasesAfterFail.some(
			(lease) => lease.holderId !== oldBrokerId && lease.subject.kind === "broker" && lease.subject.home === homeB,
		),
		false,
	);
	assert.equal(
		pendingQuestionsB.isDormant({
			senderSessionId: asker.info.id,
			targetSessionId: recipient.info.id,
			messageId: askId,
		}),
		true,
	);

	// Peer broker a still refuses replies as retryable route_unavailable rather than permanently.
	const whileFailed = message({ replyTo: askId, content: { text: "while-failed" } });
	a.send(recipient, asker.info.id, whileFailed, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const failedOutcome = await waitFor(() => outcomeOf(recipient, whileFailed.id));
	assert.equal(failedOutcome.type, "delivery_failed");
	assert.equal(
		failedOutcome.type === "delivery_failed" && failedOutcome.routeUnavailable,
		true,
		reasonOf(failedOutcome),
	);

	// Retry once the database recovers: publishes the route, acquires the lease, and delivers immediately.
	await startB();
	assert.equal(attempts, 2);
	const recovered = message({ replyTo: askId, content: { text: "after-retry" } });
	a.send(recipient, asker.info.id, recovered, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => messageFrames(asker, recovered.id)[0]);
	a.router.received(asker, recovered.id);
	assert.equal((await waitFor(() => outcomeOf(recipient, recovered.id))).type, "delivered");
});

test("runtime publishAwayRoutes isolates per-ask transient failures and automatically retries on renewal until published (#4997)", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const [a] = await cluster(1);
	const pendingAsks = a!.opened.state.pendingAsks;
	const origRecord = pendingAsks.record.bind(pendingAsks);
	const q1 = { senderSessionId: randomUUID(), targetSessionId: randomUUID(), messageId: randomUUID() };
	const q2 = { senderSessionId: randomUUID(), targetSessionId: randomUUID(), messageId: randomUUID() };
	let q1Attempts = 0;
	Object.assign(pendingAsks, {
		record: async (ask: Parameters<typeof origRecord>[0]) => {
			if (ask.messageId === q1.messageId && ++q1Attempts === 1) {
				throw new Error("transient runtime database error");
			}
			return origRecord(ask);
		},
	});
	const sharedStatus = async (q: typeof q1) =>
		(
			await pendingAsks.matchesReply({
				replySenderSessionId: q.targetSessionId,
				replyTargetSessionId: q.senderSessionId,
				replyTo: q.messageId,
			})
		).status;

	a!.pendingQuestions.keepDormant([q1, q2], "asker-return-address", () => true);
	await a!.router.publishAwayRoutes([q1, q2]);

	// q2 was not aborted by q1's failure, while q1 stayed dormant locally for retry.
	assert.equal(q1Attempts, 1);
	assert.equal(await sharedStatus(q2), "match", "later asks in the batch still publish");
	assert.equal(a!.pendingQuestions.isDormant(q2), false);
	assert.equal(await sharedStatus(q1), "no-match");
	assert.equal(a!.pendingQuestions.isDormant(q1), true);

	// Advancing to the next renewal automatically retries q1 without any new session registration.
	await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);
	await vi.waitFor(
		async () => {
			assert.equal(await sharedStatus(q1), "match", "failed away route is retried and published on renewal");
			assert.equal(a!.pendingQuestions.isDormant(q1), false);
		},
		{ timeout: CROSS_NODE_WAIT_MS, interval: 10 },
	);
});

test("transient database errors during reply route authorization refuse as retryable route_unavailable, never permanently or authorizing delivery (#4997)", async () => {
	const [a, b] = await cluster(2);
	const localAsker = await a!.connect("local-asker");
	const localReplier = await a!.connect("local-replier");
	const remoteAsker = await b!.connect("remote-asker");
	const bystander = await a!.connect("bystander");

	// Subcase A: local target path, pendingAsks.matchesReply throws transiently.
	const origMatches = a!.opened.state.pendingAsks.matchesReply.bind(a!.opened.state.pendingAsks);
	Object.assign(a!.opened.state.pendingAsks, {
		matchesReply: async () => {
			throw new Error("transient matchesReply error");
		},
	});
	const replyA = message({ replyTo: randomUUID(), content: { text: "a" } });
	a!.send(localReplier, localAsker.info.id, replyA, {
		requirePendingReply: true,
		expectedRecipientId: localAsker.info.id,
	});
	const outA = await waitFor(() => outcomeOf(localReplier, replyA.id));
	assert.equal(outA.type, "delivery_failed");
	assert.equal(outA.type === "delivery_failed" && outA.routeUnavailable, true, reasonOf(outA));
	assert.deepEqual(messageFrames(localAsker, replyA.id), []);
	Object.assign(a!.opened.state.pendingAsks, { matchesReply: origMatches });

	// Subcase B: local target path, matchesReply returns no-match, routeMayBeElsewhere throws in isSettled.
	const origIsSettled = a!.opened.state.pendingAsks.isSettled.bind(a!.opened.state.pendingAsks);
	Object.assign(a!.opened.state.pendingAsks, {
		isSettled: async () => {
			throw new Error("transient isSettled error");
		},
	});
	const replyB = message({ replyTo: randomUUID(), content: { text: "b" } });
	a!.send(localReplier, localAsker.info.id, replyB, {
		requirePendingReply: true,
		expectedRecipientId: localAsker.info.id,
	});
	const outB = await waitFor(() => outcomeOf(localReplier, replyB.id));
	assert.equal(outB.type, "delivery_failed");
	assert.equal(outB.type === "delivery_failed" && outB.routeUnavailable, true, reasonOf(outB));
	assert.deepEqual(messageFrames(localAsker, replyB.id), []);

	// Subcase C: cross-node outbox path (refuseUnauthorizedReply), routeMayBeElsewhere throws in isSettled.
	const replyC = message({ replyTo: randomUUID(), content: { text: "c" } });
	a!.send(localReplier, remoteAsker.info.id, replyC, {
		requirePendingReply: true,
		expectedRecipientId: remoteAsker.info.id,
	});
	const outC = await waitFor(() => outcomeOf(localReplier, replyC.id));
	assert.equal(outC.type, "delivery_failed");
	assert.equal(outC.type === "delivery_failed" && outC.routeUnavailable, true, reasonOf(outC));
	assert.deepEqual(messageFrames(remoteAsker, replyC.id), []);
	Object.assign(a!.opened.state.pendingAsks, { isSettled: origIsSettled });

	// Subcase D: once the database answers cleanly with all brokers up, unauthorized reply is permanently refused.
	const forged = message({ replyTo: randomUUID(), content: { text: "forged" } });
	a!.send(bystander, localAsker.info.id, forged, {
		requirePendingReply: true,
		expectedRecipientId: localAsker.info.id,
	});
	const outD = await waitFor(() => outcomeOf(bystander, forged.id));
	assert.equal(outD.type, "delivery_failed");
	assert.equal(outD.type === "delivery_failed" && outD.routeUnavailable, undefined);
	assert.equal(reasonOf(outD), UNAUTHORIZED_REPLY_REASON);
	assert.deepEqual(messageFrames(localAsker, forged.id), []);
});

test("healthy peer refuses reply as retryable route_unavailable after a one-off runtime away-route write failure, then delivers once automatic retry publishes (#4997)", async () => {
	const [a, b] = await cluster(2);
	const asker = await a!.connect("asker-on-peer");
	const replier = await a!.connect("replier-on-peer");
	const bystander = await a!.connect("bystander-on-peer");
	const ask = message({ content: { text: "legitimate ask originating before the sessions moved" } });
	const question = { senderSessionId: asker.info.id, targetSessionId: replier.info.id, messageId: ask.id };
	b!.pendingQuestions.keepDormant([question], asker.registrationReturnAddress, () => true);

	const routes = b!.opened.state.pendingAsks;
	const origRecord = routes.record.bind(routes);
	let failOnce = true;
	Object.assign(routes, {
		record: async (arg: Parameters<typeof origRecord>[0]) => {
			if (arg.messageId === ask.id && failOnce) {
				failOnce = false;
				throw new Error("one-off away-route write failure");
			}
			return origRecord(arg);
		},
	});

	await b!.router.publishAwayRoutes([question]);
	assert.equal(failOnce, false);
	assert.equal(b!.pendingQuestions.isDormant(question), true);

	// While broker b still holds the unpublished ask, peer broker a must refuse as retryable route_unavailable,
	// never permanent UNAUTHORIZED_REPLY_REASON and never delivering the reply.
	const before = message({ replyTo: ask.id, content: { text: "before-retry" } });
	a!.send(replier, asker.info.id, before, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const failed = await waitFor(() => outcomeOf(replier, before.id));
	assert.equal(failed.type, "delivery_failed");
	assert.equal(failed.type === "delivery_failed" && failed.routeUnavailable, true, reasonOf(failed));
	assert.notEqual(reasonOf(failed), UNAUTHORIZED_REPLY_REASON);
	assert.deepEqual(messageFrames(asker, before.id), []);

	// Automatic bounded backoff retry publishes the ask without any manual re-call or new registration.
	await vi.waitFor(
		async () => {
			assert.equal(b!.pendingQuestions.isDormant(question), false, "automatic retry publishes the ask");
			const match = await routes.matchesReply({
				replySenderSessionId: replier.info.id,
				replyTargetSessionId: asker.info.id,
				replyTo: ask.id,
			});
			assert.equal(match.status, "match");
		},
		{ timeout: CROSS_NODE_WAIT_MS, interval: 50 },
	);

	// Once published, the same reply succeeds and delivers once.
	const after = message({ replyTo: ask.id, content: { text: "after-retry" } });
	a!.send(replier, asker.info.id, after, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => messageFrames(asker, after.id)[0]);
	a!.router.received(asker, after.id);
	const delivered = await waitFor(() => outcomeOf(replier, after.id));
	assert.equal(delivered.type, "delivered", reasonOf(delivered));

	// With broker b's unpublished flag cleared, an unauthorized bystander receives permanent UNAUTHORIZED_REPLY_REASON.
	const forged = message({ replyTo: ask.id, content: { text: "forged" } });
	a!.send(bystander, asker.info.id, forged, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const refused = await waitFor(() => outcomeOf(bystander, forged.id));
	assert.equal(refused.type, "delivery_failed");
	assert.equal(refused.type === "delivery_failed" && refused.routeUnavailable, undefined, reasonOf(refused));
	assert.equal(reasonOf(refused), UNAUTHORIZED_REPLY_REASON);
	assert.deepEqual(messageFrames(asker, forged.id), []);
});

test("runtime local answer of a restored ask retries failed shared-route clearReply until settled in shared state (#4997)", async () => {
	const [a, b] = await cluster(2);
	const asker = await a!.connect("asker");
	const replier = await a!.connect("replier");
	const askId = randomUUID();
	const question = { senderSessionId: asker.info.id, targetSessionId: replier.info.id, messageId: askId };
	const route = {
		replySenderSessionId: replier.info.id,
		replyTargetSessionId: asker.info.id,
		replyTo: askId,
	};
	const routes = b!.opened.state.pendingAsks;
	b!.pendingQuestions.keepDormant([question], asker.registrationReturnAddress, () => true);
	await b!.router.publishAwayRoutes([question]);
	b!.pendingQuestions.record(question.senderSessionId, question.targetSessionId, question.messageId);
	b!.router.settleRestoredRoutes([question]);
	await vi.waitFor(async () => assert.equal((await routes.matchesReply(route)).status, "no-match"), {
		timeout: CROSS_NODE_WAIT_MS,
		interval: 10,
	});

	const origClear = routes.clearReply.bind(routes);
	let clearAttempts = 0;
	const secondAttemptStarted = Promise.withResolvers<void>();
	const releaseSecondAttempt = Promise.withResolvers<void>();
	Object.assign(routes, {
		clearReply: async (r: Parameters<typeof origClear>[0]) => {
			if (r.replyTo === askId) {
				clearAttempts++;
				if (clearAttempts === 1) throw new Error("transient clearReply error");
				if (clearAttempts === 2) {
					secondAttemptStarted.resolve();
					await releaseSecondAttempt.promise;
				}
			}
			return origClear(r);
		},
	});

	try {
		// Answering locally fires answeredHere -> clearReply fails once -> persisted in away store and retried until settled.
		assert.equal(b!.pendingQuestions.clearReply(replier.info.id, asker.info.id, askId), true);
		await vi.waitFor(() => assert.equal(clearAttempts, 1), { timeout: CROSS_NODE_WAIT_MS, interval: 10 });
		assert.equal(b!.pendingQuestions.pendingSharedSettlements().length, 1);

		// While clearReply is still blocked/retrying (before settled_asks commits), peer broker a must NOT authorize a duplicate reply.
		await secondAttemptStarted.promise;
		const dupWhileBlocked = message({ replyTo: askId, content: { text: "duplicate-while-clear-blocked" } });
		a!.send(replier, asker.info.id, dupWhileBlocked, {
			requirePendingReply: true,
			expectedRecipientId: asker.info.id,
		});
		const refusedWhileBlocked = await waitFor(() => outcomeOf(replier, dupWhileBlocked.id));
		assert.equal(refusedWhileBlocked.type, "delivery_failed");
		assert.deepEqual(messageFrames(asker, dupWhileBlocked.id), []);

		releaseSecondAttempt.resolve();
		await vi.waitFor(
			async () => {
				assert.equal(await routes.isSettled(route), true, "failed clearReply must be retried until settled");
				assert.equal(b!.pendingQuestions.pendingSharedSettlements().length, 0);
			},
			{ timeout: CROSS_NODE_WAIT_MS, interval: 50 },
		);

		// A stale copy cannot re-record the settled ask, and a duplicate reply on peer broker a is permanently refused.
		assert.equal((await routes.record(question)).status, "settled");
		const duplicate = message({ replyTo: askId, content: { text: "duplicate-after-local-answer" } });
		a!.send(replier, asker.info.id, duplicate, { requirePendingReply: true, expectedRecipientId: asker.info.id });
		const refused = await waitFor(() => outcomeOf(replier, duplicate.id));
		assert.equal(refused.type, "delivery_failed");
		assert.equal(refused.type === "delivery_failed" && refused.routeUnavailable, undefined, reasonOf(refused));
		assert.equal(reasonOf(refused), UNAUTHORIZED_REPLY_REASON);
		assert.deepEqual(messageFrames(asker, duplicate.id), []);
	} finally {
		releaseSecondAttempt.resolve();
	}
});

test("persisted local clear settlement survives restart and blocks lease advertisement until reconciled in shared state (#4997)", async () => {
	const { a, openedB, asker, recipient, askId, oldBrokerId, pendingQuestionsB, startB } = await setupRestartPair();
	const sharedSettlements = new Map<string, PendingRouteSettlement>();
	const question = { senderSessionId: asker.info.id, targetSessionId: recipient.info.id, messageId: askId };
	const route = {
		replySenderSessionId: recipient.info.id,
		replyTargetSessionId: asker.info.id,
		replyTo: askId,
	};
	const routes = openedB.state.pendingAsks;
	// Remove dormant copy (ask was already answered locally before crash) while a shared copy remained and a local
	// "clear" settlement marker was persisted to away-asks.sqlite.
	pendingQuestionsB.forgetDormant(question);
	await routes.record(question);
	pendingQuestionsB.recordPendingSharedSettlement(question, "clear");

	const origClear = routes.clearReply.bind(routes);
	let clearAttempts = 0;
	Object.assign(routes, {
		clearReply: async (r: Parameters<typeof origClear>[0]) => {
			if (r.replyTo === askId && ++clearAttempts === 1) {
				throw new Error("transient startup clearReply failure");
			}
			return origClear(r);
		},
	});

	// First startup attempt fails clearReply, aborts without flipping leases, and keeps the persisted marker.
	await assert.rejects(() => startB(sharedSettlements), /transient startup clearReply failure/);
	assert.equal(clearAttempts, 1);
	assert.equal(pendingQuestionsB.pendingSharedSettlements().length, 1);
	const leasesDuring = await openedB.state.leases.listLive("broker", Number.MAX_SAFE_INTEGER);
	assert.ok(leasesDuring.some((lease) => lease.holderId === oldBrokerId));

	// Second startup attempt drains the persisted clear settlement before flipping leases.
	await startB(sharedSettlements);
	assert.equal(clearAttempts, 2);
	assert.equal(pendingQuestionsB.pendingSharedSettlements().length, 0);
	assert.equal((await routes.matchesReply(route)).status, "no-match");
	assert.equal(await routes.isSettled(route), true);

	// Peer broker a permanently refuses a duplicate reply to the already-answered ask.
	const duplicate = message({ replyTo: askId, content: { text: "duplicate" } });
	a.send(recipient, asker.info.id, duplicate, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const refused = await waitFor(() => outcomeOf(recipient, duplicate.id));
	assert.equal(refused.type, "delivery_failed");
	assert.equal(refused.type === "delivery_failed" && refused.routeUnavailable, undefined, reasonOf(refused));
	assert.equal(reasonOf(refused), UNAUTHORIZED_REPLY_REASON);
	assert.deepEqual(messageFrames(asker, duplicate.id), []);
});

test("publication finishing between a valid reply's route lookup and lease read does not permanently refuse it on local or remote paths (#4997)", async () => {
	const [a, b] = await cluster(2);
	const asker = await a!.connect("asker-on-peer");
	const replier = await a!.connect("replier-on-peer");
	const ask = message({ content: { text: "legitimate ask originating before the sessions moved" } });
	const question = { senderSessionId: asker.info.id, targetSessionId: replier.info.id, messageId: ask.id };
	b!.pendingQuestions.keepDormant([question], asker.registrationReturnAddress, () => true);

	const writing = Promise.withResolvers<void>();
	const releaseWrite = Promise.withResolvers<void>();
	const snapshotMiss = Promise.withResolvers<void>();
	const releaseRead = Promise.withResolvers<void>();
	const writer = b!.opened.state.pendingAsks;
	const reader = a!.opened.state.pendingAsks;
	const origRecord = writer.record.bind(writer);
	const origMatches = reader.matchesReply.bind(reader);
	let gated = false;
	Object.assign(writer, {
		record: async (...args: Parameters<typeof origRecord>) => {
			if (args[0].messageId === ask.id) {
				writing.resolve();
				await releaseWrite.promise;
			}
			return origRecord(...args);
		},
	});
	Object.assign(reader, {
		matchesReply: async (route: Parameters<typeof origMatches>[0]) => {
			const result = await origMatches(route);
			if (route.replyTo === ask.id && !gated) {
				gated = true;
				assert.notEqual(result.status, "match");
				snapshotMiss.resolve();
				await releaseRead.promise;
			}
			return result;
		},
	});

	const publishing = b!.router.publishAwayRoutes([question]);
	try {
		await writing.promise;
		const reply = message({ replyTo: ask.id, content: { text: "reply-racing-publication" } });
		a!.send(replier, asker.info.id, reply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
		await snapshotMiss.promise;
		releaseWrite.resolve();
		await publishing;
		const visible = await origMatches({
			replyTo: ask.id,
			replySenderSessionId: replier.info.id,
			replyTargetSessionId: asker.info.id,
		});
		assert.equal(visible.status, "match");
		releaseRead.resolve();

		const answer = await waitFor(() => outcomeOf(replier, reply.id) ?? messageFrames(asker, reply.id)[0]);
		if (answer.type === "message") {
			a!.router.received(asker, reply.id);
			assert.equal((await waitFor(() => outcomeOf(replier, reply.id))).type, "delivered");
		} else {
			assert.equal(answer.type, "delivery_failed");
			assert.equal(answer.type === "delivery_failed" && answer.routeUnavailable, true, reasonOf(answer));
		}
	} finally {
		releaseWrite.resolve();
		releaseRead.resolve();
		await publishing;
	}

	// Remote cross-node path (`refuseUnauthorizedReply`): asker is on broker b, replier is on broker a, and broker b
	// finishes publishing between a's initial route miss and its lease check -> must still return retryable
	// `route_unavailable` rather than permanent refusal.
	const remoteAsker = await b!.connect("remote-asker");
	const ask2 = message({ content: { text: "remote-path-ask" } });
	const question2 = { senderSessionId: remoteAsker.info.id, targetSessionId: replier.info.id, messageId: ask2.id };
	b!.pendingQuestions.keepDormant([question2], remoteAsker.registrationReturnAddress, () => true);
	const writing2 = Promise.withResolvers<void>();
	const releaseWrite2 = Promise.withResolvers<void>();
	const snapshotMiss2 = Promise.withResolvers<void>();
	const releaseRead2 = Promise.withResolvers<void>();
	let gated2 = false;
	Object.assign(writer, {
		record: async (...args: Parameters<typeof origRecord>) => {
			if (args[0].messageId === ask2.id) {
				writing2.resolve();
				await releaseWrite2.promise;
			}
			return origRecord(...args);
		},
	});
	Object.assign(reader, {
		matchesReply: async (route: Parameters<typeof origMatches>[0]) => {
			const result = await origMatches(route);
			if (route.replyTo === ask2.id && !gated2) {
				gated2 = true;
				assert.notEqual(result.status, "match");
				snapshotMiss2.resolve();
				await releaseRead2.promise;
			}
			return result;
		},
	});
	const publishing2 = b!.router.publishAwayRoutes([question2]);
	try {
		await writing2.promise;
		const remoteReply = message({ replyTo: ask2.id, content: { text: "remote-reply-racing" } });
		a!.send(replier, remoteAsker.info.id, remoteReply, {
			requirePendingReply: true,
			expectedRecipientId: remoteAsker.info.id,
		});
		await snapshotMiss2.promise;
		releaseWrite2.resolve();
		await publishing2;
		releaseRead2.resolve();
		const remoteOut = await waitFor(() => outcomeOf(replier, remoteReply.id));
		assert.equal(remoteOut.type, "delivery_failed");
		assert.equal(remoteOut.type === "delivery_failed" && remoteOut.routeUnavailable, true, reasonOf(remoteOut));
	} finally {
		releaseWrite2.resolve();
		releaseRead2.resolve();
		await publishing2;
	}
});

test("a failed or delayed withdrawal never deletes a newer republication of the same still-open ask (#4997)", async () => {
	const [a, b] = await cluster(2);
	const asker = await a!.connect("asker-on-peer");
	const replier = await a!.connect("replier-on-peer");
	const ask = message({ content: { text: "legitimate ask now back on its original broker" } });
	const question = { senderSessionId: asker.info.id, targetSessionId: replier.info.id, messageId: ask.id };
	const routes = b!.opened.state.pendingAsks;
	const origRelease = routes.releaseRoute.bind(routes);
	let releaseFailed = false;
	Object.assign(routes, {
		releaseRoute: async (...args: Parameters<typeof origRelease>) => {
			if (args[0].replyTo === ask.id && !releaseFailed) {
				releaseFailed = true;
				throw new Error("one-off withdrawal error");
			}
			return origRelease(...args);
		},
	});
	b!.pendingQuestions.keepDormant([question], asker.registrationReturnAddress, () => true);
	await b!.router.publishAwayRoutes([question]);
	const route = {
		replyTo: ask.id,
		replySenderSessionId: replier.info.id,
		replyTargetSessionId: asker.info.id,
	};
	const firstMatch = await routes.matchesReply(route);
	assert.equal(firstMatch.status, "match");
	b!.pendingQuestions.record(question.senderSessionId, question.targetSessionId, question.messageId);
	b!.router.settleRestoredRoutes([question]);
	await vi.waitFor(() => assert.equal(releaseFailed, true), { timeout: CROSS_NODE_WAIT_MS, interval: 10 });

	// Asker leaves again before the failed withdrawal retries: ask republishes through the conflict path.
	const moved = b!.pendingQuestions.takeForSender(asker.info.id, { keepLiveRecords: true });
	assert.deepEqual(moved, [question]);
	b!.pendingQuestions.keepDormant(moved, asker.registrationReturnAddress, () => true);
	await b!.router.publishAwayRoutes(moved);
	assert.equal(b!.pendingQuestions.isDormant(question), false);
	assert.equal((await routes.matchesReply(route)).status, "match", "route visible after republication");

	// Even after waiting past the bounded retry backoff (1 s), any stale withdrawal must NOT remove the newer row.
	await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_400));
	assert.equal(
		(await routes.matchesReply(route)).status,
		"match",
		"stale withdrawal must not delete the republished route",
	);

	// Also verify cross-broker generation fencing: an older delayed `releaseRoute(route, oldOrder)` from another
	// broker after conflict-republication advanced `"order"` deletes 0 rows (`no-match`) and leaves the route intact.
	const bumped1 = await routes.record(question, { advanceGeneration: true });
	assert.equal(bumped1.status, "duplicate");
	assert.ok(bumped1.order !== undefined, "advanceGeneration reports the current generation");
	const bumped2 = await routes.record(question, { advanceGeneration: true });
	assert.equal(bumped2.status, "duplicate");
	assert.ok(
		bumped2.order !== undefined && bumped2.order > bumped1.order,
		"conflict republication strictly advances generation",
	);
	assert.equal(
		(await routes.releaseRoute(route, bumped1.order)).status,
		"no-match",
		"stale generation delete is rejected",
	);
	assert.equal((await routes.matchesReply(route)).status, "match", "newer publication survives stale delete");
});

test("in-flight and uncertain publish fences all local mutation and authorization boundaries on the dormant ask (#4997)", async () => {
	const [b] = await cluster(1);
	const askerId = randomUUID();
	const replierId = randomUUID();
	const askId = randomUUID();
	const question = { senderSessionId: askerId, targetSessionId: replierId, messageId: askId };
	const askerRet = "asker-ret-fence";
	b!.pendingQuestions.keepDormant([question], askerRet, () => true);

	const routes = b!.opened.state.pendingAsks;
	const origRecord = routes.record.bind(routes);
	const writeStarted = Promise.withResolvers<void>();
	const releaseWrite = Promise.withResolvers<void>();
	let failOnce = true;
	Object.assign(routes, {
		record: async (...args: Parameters<typeof origRecord>) => {
			if (args[0].messageId === askId && failOnce) {
				failOnce = false;
				writeStarted.resolve();
				await releaseWrite.promise;
				throw new Error("uncertain publish failure");
			}
			return origRecord(...args);
		},
	});

	const publishing = b!.router.publishAwayRoutes([question]);
	try {
		await writeStarted.promise;

		// While publish is in flight: every local mutation/read path must refuse to restore, answer, drop, or hold it.
		assert.equal(b!.pendingQuestions.forgetDormant(question), false, "forgetDormant refused while publishing");
		assert.equal(
			b!.pendingQuestions.dormantReply(askId, replierId),
			undefined,
			"dormantReply refused while publishing",
		);
		assert.deepEqual(
			b!.pendingQuestions.restoreDormant(askerId, askerRet, () => true),
			[],
			"restoreDormant skips fenced ask",
		);
		b!.pendingQuestions.holdForAwayAsker(
			{ ...question, senderReturnAddress: askerRet },
			{
				id: replierId,
				name: "replier",
				cwd: "/work",
				model: "test/model",
				pid: 1,
				startedAt: 1,
				lastActivity: 1,
				status: "idle",
				group: "default",
				groups: ["default"],
			},
			message({ replyTo: askId, content: { text: "blocked-hold" } }),
		);
		assert.deepEqual(
			b!.pendingQuestions.heldForAsker(askerRet),
			[],
			"holdForAwayAsker has zero side effects while fenced",
		);
		b!.pendingQuestions.dropAway(askerRet);
		assert.equal(b!.pendingQuestions.isDormant(question), true, "dropAway does not delete fenced ask");
	} finally {
		releaseWrite.resolve();
		await publishing;
	}

	// Fail with an unknown write outcome: local fence MUST persist while reconciliation is pending.
	assert.equal(b!.pendingQuestions.isDormant(question), true, "row remains kept while reconciliation is pending");
	assert.equal(b!.pendingQuestions.forgetDormant(question), false, "still fenced after uncertain write error");
	assert.deepEqual(
		b!.pendingQuestions.restoreDormant(askerId, askerRet, () => true),
		[],
		"still cannot restore locally after uncertain write error",
	);

	// Automatic retry reconciles and completes publication cleanly.
	await vi.waitFor(
		async () => {
			assert.equal(b!.pendingQuestions.isDormant(question), false);
			const match = await routes.matchesReply({
				replyTo: askId,
				replySenderSessionId: replierId,
				replyTargetSessionId: askerId,
			});
			assert.equal(match.status, "match");
		},
		{ timeout: CROSS_NODE_WAIT_MS, interval: 50 },
	);
});

test("answering a shared-route ask for a local target stays on the shared route without installing a local route before settlement (#4997)", async () => {
	const [a] = await cluster(1);
	const asker = await a!.connect("asker");
	const replier = await a!.connect("replier");
	const askId = randomUUID();
	const route = {
		replyTo: askId,
		replySenderSessionId: replier.info.id,
		replyTargetSessionId: asker.info.id,
	};
	await a!.opened.state.pendingAsks.record({
		senderSessionId: asker.info.id,
		targetSessionId: replier.info.id,
		messageId: askId,
	});

	let releaseCalls = 0;
	const origRelease = a!.opened.state.pendingAsks.releaseRoute.bind(a!.opened.state.pendingAsks);
	Object.assign(a!.opened.state.pendingAsks, {
		releaseRoute: async (...args: Parameters<typeof origRelease>) => {
			if (args[0].replyTo === askId) releaseCalls++;
			return origRelease(...args);
		},
	});

	// Inject a transient markReplied error while the first reply runs: no local route may be installed,
	// releaseRoute is never called, and the shared route remains intact for retry.
	const origMarkReplied = a!.opened.state.pendingAsks.markReplied.bind(a!.opened.state.pendingAsks);
	let failMarkOnce = true;
	Object.assign(a!.opened.state.pendingAsks, {
		markReplied: async (...args: Parameters<typeof origMarkReplied>) => {
			if (args[0].replyTo === askId && failMarkOnce) {
				failMarkOnce = false;
				throw new Error("transient markReplied error");
			}
			return origMarkReplied(...args);
		},
	});

	const firstReply = message({ replyTo: askId, content: { text: "first-attempt" } });
	a!.send(replier, asker.info.id, firstReply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const firstOutcome = await waitFor(() => outcomeOf(replier, firstReply.id));
	assert.equal(firstOutcome.type, "delivery_failed");
	assert.equal(firstOutcome.type === "delivery_failed" && firstOutcome.routeUnavailable, true, reasonOf(firstOutcome));
	assert.equal(
		a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, askId),
		false,
		"no local route installed",
	);
	assert.equal(releaseCalls, 0, "releaseRoute never called to transfer shared route locally");
	assert.equal((await a!.opened.state.pendingAsks.matchesReply(route)).status, "match", "shared route remains intact");

	// Retry delivers on the existing shared route and settles it in settled_asks in the background without blocking delivered.
	const retryReply = message({ replyTo: askId, content: { text: "retry-attempt" } });
	a!.send(replier, asker.info.id, retryReply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => messageFrames(asker, retryReply.id)[0]);
	const delivered = await waitFor(() => outcomeOf(replier, retryReply.id));
	assert.equal(delivered.type, "delivered", reasonOf(delivered));
	assert.equal(a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, askId), false);
	assert.equal(releaseCalls, 0);
	await vi.waitFor(async () => assert.equal(await a!.opened.state.pendingAsks.isSettled(route), true), {
		timeout: CROSS_NODE_WAIT_MS,
		interval: 20,
	});

	// A second reply to the now-answered ask is permanently refused.
	const secondReply = message({ replyTo: askId, content: { text: "second-reply" } });
	a!.send(replier, asker.info.id, secondReply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const refused = await waitFor(() => outcomeOf(replier, secondReply.id));
	assert.equal(refused.type, "delivery_failed");
	assert.equal(refused.type === "delivery_failed" && refused.routeUnavailable, undefined, reasonOf(refused));
	assert.equal(reasonOf(refused), UNAUTHORIZED_REPLY_REASON);
	assert.deepEqual(messageFrames(asker, secondReply.id), []);
});

test("a delayed withdrawal cannot lazily read and delete a peer's newer publication (#4997)", async () => {
	const [a, b] = await cluster(2);
	const asker = await b!.connect("asker");
	const recipient = await b!.connect("recipient");
	const ask = { senderSessionId: asker.info.id, targetSessionId: recipient.info.id, messageId: message().id };
	const route = {
		replySenderSessionId: recipient.info.id,
		replyTargetSessionId: asker.info.id,
		replyTo: ask.messageId,
	};
	const writer = b!.opened.state.pendingAsks;
	const reader = a!.opened.state.pendingAsks;

	// Case 1: Broker B owns generation 1; Broker A never published this ask, so A's settleRestoredRoutes must not
	// lazily read or delete B's newer generation 2.
	await writer.record(ask);
	a!.pendingQuestions.record(ask.senderSessionId, ask.targetSessionId, ask.messageId);
	a!.router.settleRestoredRoutes([ask]);
	b!.pendingQuestions.keepDormant([ask], asker.registrationReturnAddress, () => true);
	await b!.router.publishAwayRoutes([ask]);
	await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
	assert.equal(
		(await writer.matchesReply(route)).status,
		"match",
		"peer's newer generation must survive A's withdrawal",
	);

	// Case 2: Broker A published generation 1, queues withdrawal pinned to generation 1, Broker B republishes
	// generation 2 while A's releaseRoute is paused, and A's delayed releaseRoute deletes 0 rows leaving generation 2 intact.
	const ask2 = { senderSessionId: asker.info.id, targetSessionId: recipient.info.id, messageId: message().id };
	const route2 = {
		replySenderSessionId: recipient.info.id,
		replyTargetSessionId: asker.info.id,
		replyTo: ask2.messageId,
	};
	a!.pendingQuestions.keepDormant([ask2], asker.registrationReturnAddress, () => true);
	await a!.router.publishAwayRoutes([ask2]);

	const releaseStarted = Promise.withResolvers<void>();
	const allowRelease = Promise.withResolvers<void>();
	const releaseFinished = Promise.withResolvers<void>();
	const origRelease = reader.releaseRoute.bind(reader);
	Object.assign(reader, {
		releaseRoute: async (...args: Parameters<typeof origRelease>) => {
			if (args[0].replyTo === ask2.messageId) {
				releaseStarted.resolve();
				await allowRelease.promise;
				const result = await origRelease(...args);
				releaseFinished.resolve();
				return result;
			}
			return origRelease(...args);
		},
	});
	a!.pendingQuestions.record(ask2.senderSessionId, ask2.targetSessionId, ask2.messageId);
	a!.router.settleRestoredRoutes([ask2]);
	try {
		await releaseStarted.promise;
		b!.pendingQuestions.keepDormant([ask2], asker.registrationReturnAddress, () => true);
		await b!.router.publishAwayRoutes([ask2]);
		allowRelease.resolve();
		await releaseFinished.promise;
		assert.equal(
			(await writer.matchesReply(route2)).status,
			"match",
			"delayed withdrawal of gen 1 must not delete gen 2",
		);
	} finally {
		allowRelease.resolve();
	}
});

test("a shared-route local reply proven not written unwinds shared replied mark before delivery_failed (#4997)", async () => {
	const [a] = await cluster(1);
	const asker = await a!.connect("asker");
	const recipient = await a!.connect("recipient");
	const ask = { senderSessionId: asker.info.id, targetSessionId: recipient.info.id, messageId: message().id };
	const routes = a!.opened.state.pendingAsks;
	await routes.record(ask);

	const reply = message({ replyTo: ask.messageId, content: { text: "not written to transport" } });
	const write = a!.write.bind(a);
	a!.write = (socket, frame) => {
		if (socket === asker.socket && frame.type === "message" && frame.message.id === reply.id) return false;
		return write(socket, frame);
	};

	a!.send(recipient, asker.info.id, reply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const outcome = await waitFor(() => outcomeOf(recipient, reply.id));
	assert.equal(outcome.type, "delivery_failed");
	assert.equal(outcome.type === "delivery_failed" && outcome.outcomeUnknown, undefined);

	// Immediately after definite delivery_failed, the ask must still be listed as outstanding for recipient end/lost handling.
	const outstanding = await routes.listForTarget(recipient.info.id);
	assert.equal(outstanding.status, "listed");
	assert.deepEqual(outstanding.status === "listed" && outstanding.asks, [ask]);

	// A retry after the transport recovers succeeds and settles the ask.
	const retry = message({ replyTo: ask.messageId, content: { text: "retry succeeds" } });
	a!.send(recipient, asker.info.id, retry, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => messageFrames(asker, retry.id)[0]);
	const delivered = await waitFor(() => outcomeOf(recipient, retry.id));
	assert.equal(delivered.type, "delivered", reasonOf(delivered));

	// Also verify N2: if the adoptSharedRoute bound expires (`late.abandoned = true`) while `markReplied` is still
	// in flight on a slow store, the late completion unwinds `replied` back to open instead of leaving an orphaned mark.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
	const ask2 = { senderSessionId: asker.info.id, targetSessionId: recipient.info.id, messageId: message().id };
	await routes.record(ask2);
	const markStarted = Promise.withResolvers<void>();
	const releaseMark = Promise.withResolvers<void>();
	const origMark = routes.markReplied.bind(routes);
	let slowOnce = true;
	Object.assign(routes, {
		markReplied: async (...args: Parameters<typeof origMark>) => {
			const res = await origMark(...args);
			if (args[0].replyTo === ask2.messageId && slowOnce) {
				slowOnce = false;
				markStarted.resolve();
				await releaseMark.promise;
			}
			return res;
		},
	});
	try {
		const timedOutReply = message({ replyTo: ask2.messageId, content: { text: "bound-expired-mid-mark" } });
		a!.send(recipient, asker.info.id, timedOutReply, {
			requirePendingReply: true,
			expectedRecipientId: asker.info.id,
		});
		await markStarted.promise;
		// Advance past PRESENCE_REGISTRATION_BOUND_MS so adoptSharedRouteWithin marks `late.abandoned = true`.
		await vi.advanceTimersByTimeAsync(11_000);
		const expiredOutcome = await waitFor(() => outcomeOf(recipient, timedOutReply.id));
		assert.equal(expiredOutcome.type, "delivery_failed");
		assert.equal(
			expiredOutcome.type === "delivery_failed" && expiredOutcome.routeUnavailable,
			true,
			reasonOf(expiredOutcome),
		);
		// Now let the slow markReplied return: adoptSharedRoute sees `late.abandoned` and unwinds `replied` -> open.
		releaseMark.resolve();
		await vi.waitFor(
			async () => {
				const listed = await routes.listForTarget(recipient.info.id);
				assert.equal(listed.status, "listed");
				assert.deepEqual(listed.status === "listed" && listed.asks, [ask2]);
			},
			{ timeout: CROSS_NODE_WAIT_MS, interval: 20 },
		);
		vi.useRealTimers();
		// A retry after the unwind succeeds cleanly.
		const afterUnwind = message({ replyTo: ask2.messageId, content: { text: "retry-after-abandoned-unwind" } });
		a!.send(recipient, asker.info.id, afterUnwind, {
			requirePendingReply: true,
			expectedRecipientId: asker.info.id,
		});
		await waitFor(() => messageFrames(asker, afterUnwind.id)[0]);
		const afterUnwindOutcome = await waitFor(() => outcomeOf(recipient, afterUnwind.id));
		assert.equal(afterUnwindOutcome.type, "delivered", reasonOf(afterUnwindOutcome));
	} finally {
		releaseMark.resolve();
		vi.useRealTimers();
	}
});

test("peer broker refuses duplicate reply while confirmed local delivery clearReply is blocked without settling unconfirmed replies (#4997)", async () => {
	const [a, b] = await cluster(2);
	const asker = await a!.connect("asker");
	const replierId = randomUUID();
	const replierReturn = "replier-ret-peer-boundary";
	const replierOnA = await a!.connect("replier", { id: replierId, returnAddress: replierReturn });
	const askId = randomUUID();
	const ask = { senderSessionId: asker.info.id, targetSessionId: replierId, messageId: askId };
	const route = { replySenderSessionId: replierId, replyTargetSessionId: asker.info.id, replyTo: askId };
	await a!.opened.state.pendingAsks.record(ask);

	// Block broker A's clearReply after delivery commits locally.
	const clearStarted = Promise.withResolvers<void>();
	const releaseClear = Promise.withResolvers<void>();
	const origClear = a!.opened.state.pendingAsks.clearReply.bind(a!.opened.state.pendingAsks);
	Object.assign(a!.opened.state.pendingAsks, {
		clearReply: async (r: Parameters<typeof origClear>[0]) => {
			if (r.replyTo === askId) {
				clearStarted.resolve();
				await releaseClear.promise;
			}
			return origClear(r);
		},
	});

	try {
		const firstReply = message({ replyTo: askId, content: { text: "confirmed-on-a" } });
		a!.send(replierOnA, asker.info.id, firstReply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
		await waitFor(() => messageFrames(asker, firstReply.id)[0]);
		await clearStarted.promise;
		// L1: sender receives `delivered` after local durability without blocking behind the slow shared clearReply.
		const firstOutcome = await waitFor(() => outcomeOf(replierOnA, firstReply.id));
		assert.equal(firstOutcome.type, "delivered", reasonOf(firstOutcome));

		// Move replier to peer broker B while A's clearReply is still blocked: B must NOT authorize a duplicate reply,
		// and must keep it retryable (route_unavailable) rather than treating unconfirmed/unsettled rows as settled.
		a!.sessions.delete(replierOnA.info.id);
		a!.router.sessionLeft(replierOnA, undefined, false);
		const replierOnB = await b!.connect("replier", { id: replierId, returnAddress: replierReturn });

		const dupWhileBlocked = message({ replyTo: askId, content: { text: "duplicate-while-clear-blocked" } });
		b!.send(replierOnB, asker.info.id, dupWhileBlocked, {
			requirePendingReply: true,
			expectedRecipientId: asker.info.id,
		});
		const blockedOutcome = await waitFor(() => outcomeOf(replierOnB, dupWhileBlocked.id));
		assert.equal(
			blockedOutcome.type,
			"delivery_failed",
			"peer must not authorize duplicate reply while clearReply is blocked",
		);
		assert.equal(
			blockedOutcome.type === "delivery_failed" && blockedOutcome.routeUnavailable,
			true,
			reasonOf(blockedOutcome),
		);
		assert.deepEqual(messageFrames(asker, dupWhileBlocked.id), []);

		// Contrast: an unconfirmed in-flight mark (`replied = 1`, not settled) keeps peer retries retryable and succeeds
		// once unwound via `unmarkReplied`, so unconfirmed delivery is never treated as permanently settled.
		const askUnconfirmedId = randomUUID();
		const askUnconfirmed = {
			senderSessionId: asker.info.id,
			targetSessionId: replierId,
			messageId: askUnconfirmedId,
		};
		const routeUnconfirmed = {
			replySenderSessionId: replierId,
			replyTargetSessionId: asker.info.id,
			replyTo: askUnconfirmedId,
		};
		await a!.opened.state.pendingAsks.record(askUnconfirmed);
		assert.equal((await a!.opened.state.pendingAsks.markReplied(routeUnconfirmed)).status, "marked");
		const retryDuringInFlight = message({ replyTo: askUnconfirmedId, content: { text: "during-in-flight" } });
		b!.send(replierOnB, asker.info.id, retryDuringInFlight, {
			requirePendingReply: true,
			expectedRecipientId: asker.info.id,
		});
		const inFlightOutcome = await waitFor(() => outcomeOf(replierOnB, retryDuringInFlight.id));
		assert.equal(inFlightOutcome.type, "delivery_failed");
		assert.equal(
			inFlightOutcome.type === "delivery_failed" && inFlightOutcome.routeUnavailable,
			true,
			reasonOf(inFlightOutcome),
		);
		assert.equal((await a!.opened.state.pendingAsks.unmarkReplied?.(routeUnconfirmed))?.status, "marked");
		const retryAfterUnmark = message({ replyTo: askUnconfirmedId, content: { text: "after-unmark" } });
		b!.send(replierOnB, asker.info.id, retryAfterUnmark, {
			requirePendingReply: true,
			expectedRecipientId: asker.info.id,
		});
		await waitFor(() => messageFrames(asker, retryAfterUnmark.id)[0]);
		a!.router.received(asker, retryAfterUnmark.id);
		const afterUnmarkOutcome = await waitFor(() => outcomeOf(replierOnB, retryAfterUnmark.id));
		assert.equal(afterUnmarkOutcome.type, "delivered", reasonOf(afterUnmarkOutcome));

		// Once clearReply completes, settled_asks turns further duplicate replies into permanent UNAUTHORIZED_REPLY_REASON.
		releaseClear.resolve();
		await vi.waitFor(async () => assert.equal(await a!.opened.state.pendingAsks.isSettled(route), true), {
			timeout: CROSS_NODE_WAIT_MS,
			interval: 20,
		});
		const dupAfterSettled = message({ replyTo: askId, content: { text: "duplicate-after-clear" } });
		b!.send(replierOnB, asker.info.id, dupAfterSettled, {
			requirePendingReply: true,
			expectedRecipientId: asker.info.id,
		});
		const settledOutcome = await waitFor(() => outcomeOf(replierOnB, dupAfterSettled.id));
		assert.equal(settledOutcome.type, "delivery_failed");
		assert.equal(
			settledOutcome.type === "delivery_failed" && settledOutcome.routeUnavailable,
			undefined,
			reasonOf(settledOutcome),
		);
		assert.equal(reasonOf(settledOutcome), UNAUTHORIZED_REPLY_REASON);
		assert.deepEqual(messageFrames(asker, dupAfterSettled.id), []);
	} finally {
		releaseClear.resolve();
	}
});

test("whenPublished waiters unregister on timeout or socket close and stay bounded under unavailable store (#4997)", async () => {
	vi.useFakeTimers();
	const directory = makeTempDirectory("intercom-when-published-");
	cleanups.push(async () => removeTempDirectory(directory));
	const awayStore = new AwayAsks(join(directory, "away-asks.sqlite"));
	cleanups.push(async () => awayStore.close());
	const pendingQuestions = new PendingQuestionIndex();
	pendingQuestions.useAwayStore(awayStore);
	const deliveredMessages = new DeliveredMessageCache(60_000, 1_000, join(directory, "delivered.sqlite"));
	cleanups.push(async () => deliveredMessages.close());
	const supervisorCache = new SupervisorChannelCache();

	const askerId = randomUUID();
	const replierId = randomUUID();
	const askId = randomUUID();
	const question = { senderSessionId: askerId, targetSessionId: replierId, messageId: askId };
	pendingQuestions.keepDormant([question], "asker-ret", () => true);
	assert.equal(pendingQuestions.beginPublishingDormant(question), true);

	const makeSocket = () => new EventEmitter() as unknown as net.Socket;
	const askerSocket = makeSocket();
	const replierSocket = makeSocket();
	const sessions = new Map<string, BrokerConnectedSession>([
		[
			askerId,
			{
				socket: askerSocket,
				info: {
					id: askerId,
					name: "asker",
					cwd: "/work",
					model: "test/model",
					pid: 1001,
					startedAt: 1,
					lastActivity: 1,
					status: "idle",
					group: "default",
					groups: ["default"],
				},
			},
		],
		[
			replierId,
			{
				socket: replierSocket,
				info: {
					id: replierId,
					name: "replier",
					cwd: "/work",
					model: "test/model",
					pid: 1002,
					startedAt: 1,
					lastActivity: 1,
					status: "idle",
					group: "default",
					groups: ["default"],
				},
			},
		],
	]);

	// 1. Direct unregister callback prevents invocation on later completion.
	let directCalls = 0;
	const cancelDirect = pendingQuestions.whenPublished(askerId, replierId, askId, () => {
		directCalls++;
	});
	assert.equal(typeof cancelDirect, "function", "whenPublished returns an unregister function while fenced");
	if (typeof cancelDirect === "function") cancelDirect();

	// 2. 64 replies time out after ROUTE_RESTORATION_WAIT_MS and unregister cleanly.
	const frames: BrokerMessage[] = [];
	const write = (_target: net.Socket, frame: BrokerMessage): boolean => {
		frames.push(frame);
		return true;
	};
	for (let i = 0; i < 64; i++) {
		handleBrokerSend(
			replierSocket,
			{
				type: "send",
				to: askerId,
				message: message({ replyTo: askId, content: { text: `timeout-${i}` } }),
				requirePendingReply: true,
				expectedRecipientId: askerId,
			},
			replierId,
			sessions,
			deliveredMessages,
			write,
			supervisorCache,
			pendingQuestions,
		);
	}
	assert.equal(frames.length, 0, "all 64 replies are waiting within cap");
	await vi.advanceTimersByTimeAsync(ROUTE_RESTORATION_WAIT_MS + 10);
	assert.equal(frames.length, 64, "all 64 replies timed out with retryable route_unavailable");
	for (const frame of frames) {
		assert.equal(frame.type, "delivery_failed");
		assert.equal(frame.type === "delivery_failed" && frame.routeUnavailable, true);
		assert.equal(frame.type === "delivery_failed" && frame.reason, ROUTE_UNAVAILABLE_REASON);
	}

	// 3. Because timed-out waiters were unregistered, another 64 live replies fit in the cap while the 65th
	// fails immediately with retryable route_unavailable (never UNAUTHORIZED_REPLY_REASON).
	frames.length = 0;
	const closedSocket = makeSocket();
	sessions.set(replierId, { ...sessions.get(replierId)!, socket: closedSocket });
	for (let i = 0; i < 64; i++) {
		handleBrokerSend(
			closedSocket,
			{
				type: "send",
				to: askerId,
				message: message({ replyTo: askId, content: { text: `close-${i}` } }),
				requirePendingReply: true,
				expectedRecipientId: askerId,
			},
			replierId,
			sessions,
			deliveredMessages,
			write,
			supervisorCache,
			pendingQuestions,
		);
	}
	assert.equal(frames.length, 0, "64 fresh waiters accepted after prior 64 timed out and unregistered");

	// 65th waiter exceeds cap -> immediate retryable route_unavailable.
	handleBrokerSend(
		closedSocket,
		{
			type: "send",
			to: askerId,
			message: message({ replyTo: askId, content: { text: "overflow-65" } }),
			requirePendingReply: true,
			expectedRecipientId: askerId,
		},
		replierId,
		sessions,
		deliveredMessages,
		write,
		supervisorCache,
		pendingQuestions,
	);
	assert.equal(frames.length, 1, "overflow reply refused immediately without retaining waiter");
	assert.equal(frames[0]!.type, "delivery_failed");
	assert.equal(frames[0]!.type === "delivery_failed" && frames[0]!.routeUnavailable, true);
	assert.equal(frames[0]!.type === "delivery_failed" && frames[0]!.reason, ROUTE_UNAVAILABLE_REASON);

	// 4. Closing the waiting socket unregisters all 64 waiters immediately; completing publish triggers 0 stale wakes.
	frames.length = 0;
	closedSocket.emit("close");
	pendingQuestions.completePublishingDormant(question);
	assert.equal(directCalls, 0, "cancelled direct waiter never invoked");
	assert.equal(frames.length, 0, "timed-out and closed-socket waiters never woke on late completion");
});
