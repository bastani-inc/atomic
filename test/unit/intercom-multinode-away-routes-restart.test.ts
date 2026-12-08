import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openNodeSqliteDatabase } from "@bastani/atomic/storage";
import { afterEach, test, vi } from "vitest";
import { DeliveredMessageCache } from "../../packages/intercom/broker/delivered-message-cache.js";
import { UNAUTHORIZED_REPLY_REASON } from "../../packages/intercom/broker/delivery-failure-reason.js";
import { MultiNodeRouter, type PendingRouteSettlement } from "../../packages/intercom/broker/multinode-router.js";
import {
	BROKER_LEASE_RENEW_INTERVAL_MS,
	BROKER_LEASE_STALE_AFTER_MS,
} from "../../packages/intercom/broker/multinode-state-store.js";
import { borrowedDatabase, openIntercomBrokerState } from "../../packages/intercom/broker/open-broker-state.js";
import { PendingQuestionIndex } from "../../packages/intercom/broker/pending-question-index.js";
import type { BrokerConnectedSession } from "../../packages/intercom/broker/send-handler.js";
import { SupervisorChannelCache } from "../../packages/intercom/broker/supervisor-channel.js";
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

test("runtime publishAwayRoutes retries failed shared-route settlement when an ask is answered locally mid-publish (#4997)", async () => {
	const [a, b] = await cluster(2);
	const asker = await a!.connect("asker");
	const replier = await a!.connect("replier");
	const askId = randomUUID();
	const question = { senderSessionId: asker.info.id, targetSessionId: replier.info.id, messageId: askId };
	b!.pendingQuestions.keepDormant([question], asker.registrationReturnAddress, () => true);

	const routes = b!.opened.state.pendingAsks;
	const origRecord = routes.record.bind(routes);
	const origClear = routes.clearReply.bind(routes);
	const origRelease = routes.releaseRoute.bind(routes);
	let failSettlementOnce = true;
	Object.assign(routes, {
		record: async (arg: Parameters<typeof origRecord>[0]) => {
			const res = await origRecord(arg);
			// Ask is answered locally while its shared write was in flight (no longer dormant and no longer live).
			if (arg.messageId === askId) b!.pendingQuestions.forgetDormant(question);
			return res;
		},
		clearReply: async (route: Parameters<typeof origClear>[0]) => {
			if (route.replyTo === askId && failSettlementOnce) {
				failSettlementOnce = false;
				throw new Error("transient clearReply error");
			}
			return origClear(route);
		},
		releaseRoute: async (route: Parameters<typeof origRelease>[0]) => {
			if (route.replyTo === askId && failSettlementOnce) {
				failSettlementOnce = false;
				throw new Error("transient releaseRoute error");
			}
			return origRelease(route);
		},
	});

	await b!.router.publishAwayRoutes([question]);
	assert.equal(failSettlementOnce, false);
	assert.equal(b!.pendingQuestions.isDormant(question), false);

	// Automatic retry clears and settles the leaked shared row so no second reply can be authorized on peer broker a.
	await vi.waitFor(
		async () => {
			const match = await routes.matchesReply({
				replySenderSessionId: replier.info.id,
				replyTargetSessionId: asker.info.id,
				replyTo: askId,
			});
			assert.equal(match.status, "no-match", "failed withdrawal must be retried until shared row is removed");
			const settled = await routes.isSettled({
				replySenderSessionId: replier.info.id,
				replyTargetSessionId: asker.info.id,
				replyTo: askId,
			});
			assert.equal(settled, true, "locally answered ask must be recorded settled in shared state");
		},
		{ timeout: CROSS_NODE_WAIT_MS, interval: 50 },
	);

	const duplicate = message({ replyTo: askId, content: { text: "duplicate-after-local-answer" } });
	a!.send(replier, asker.info.id, duplicate, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const refused = await waitFor(() => outcomeOf(replier, duplicate.id));
	assert.equal(refused.type, "delivery_failed");
	assert.equal(refused.type === "delivery_failed" && refused.routeUnavailable, undefined, reasonOf(refused));
	assert.equal(reasonOf(refused), UNAUTHORIZED_REPLY_REASON);
	assert.deepEqual(messageFrames(asker, duplicate.id), []);
});

test("startup rollback failure after local answer persists across MultiNodeRouter.start retries so no shared route leaks (#4997)", async () => {
	const { a, openedB, asker, recipient, askId, oldBrokerId, pendingQuestionsB, startB } = await setupRestartPair();
	const sharedSettlements = new Map<string, PendingRouteSettlement>();
	const question = { senderSessionId: asker.info.id, targetSessionId: recipient.info.id, messageId: askId };
	const routes = openedB.state.pendingAsks;
	const origRecord = routes.record.bind(routes);
	const origClear = routes.clearReply.bind(routes);
	let clearAttempts = 0;
	Object.assign(routes, {
		record: async (arg: Parameters<typeof origRecord>[0]) => {
			const res = await origRecord(arg);
			if (arg.messageId === askId) pendingQuestionsB.forgetDormant(question);
			return res;
		},
		clearReply: async (route: Parameters<typeof origClear>[0]) => {
			if (route.replyTo === askId && ++clearAttempts === 1) {
				throw new Error("transient startup clearReply failure");
			}
			return origClear(route);
		},
	});

	// First startup attempt records the row, observes the ask already answered locally, fails clearReply,
	// aborts without flipping leases, and keeps the pending settlement in sharedSettlements.
	await assert.rejects(() => startB(sharedSettlements), /transient startup clearReply failure/);
	assert.equal(clearAttempts, 1);
	assert.equal(sharedSettlements.size, 1);
	assert.equal(pendingQuestionsB.isDormant(question), false);
	const leasesDuring = await openedB.state.leases.listLive("broker", Number.MAX_SAFE_INTEGER);
	assert.ok(leasesDuring.some((lease) => lease.holderId === oldBrokerId));

	// Second startup attempt drains sharedSettlements before flipping leases, settling the ask in shared state.
	await startB(sharedSettlements);
	assert.equal(clearAttempts, 2);
	assert.equal(sharedSettlements.size, 0);
	assert.equal(
		(
			await routes.matchesReply({
				replySenderSessionId: recipient.info.id,
				replyTargetSessionId: asker.info.id,
				replyTo: askId,
			})
		).status,
		"no-match",
	);
	assert.equal(
		await routes.isSettled({
			replySenderSessionId: recipient.info.id,
			replyTargetSessionId: asker.info.id,
			replyTo: askId,
		}),
		true,
	);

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
	await routes.record(question);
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
	await writeStarted.promise;

	// While publish is in flight: every local mutation/read path must refuse to restore, answer, drop, or hold it.
	assert.equal(b!.pendingQuestions.forgetDormant(question), false, "forgetDormant refused while publishing");
	assert.equal(b!.pendingQuestions.dormantReply(askId, replierId), undefined, "dormantReply refused while publishing");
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

	// Fail with an unknown write outcome: local fence MUST persist while reconciliation is pending.
	releaseWrite.resolve();
	await publishing;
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

	// Inject a transient outbox enqueue error while the first reply runs: no local route may be installed and the
	// shared route must remain intact for retry.
	const origEnqueue = a!.opened.state.outbox.enqueue.bind(a!.opened.state.outbox);
	let failEnqueueOnce = true;
	Object.assign(a!.opened.state.outbox, {
		enqueue: async (...args: Parameters<typeof origEnqueue>) => {
			if (failEnqueueOnce) {
				failEnqueueOnce = false;
				throw new Error("transient outbox error");
			}
			return origEnqueue(...args);
		},
	});

	const firstReply = message({ replyTo: askId, content: { text: "first-attempt" } });
	a!.send(replier, asker.info.id, firstReply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const firstOutcome = await waitFor(() => outcomeOf(replier, firstReply.id));
	assert.equal(firstOutcome.type, "delivery_failed");
	assert.equal(
		a!.pendingQuestions.matchesReply(replier.info.id, asker.info.id, askId),
		false,
		"no local route installed",
	);
	assert.equal(releaseCalls, 0, "releaseRoute never called to transfer shared route locally");
	assert.equal((await a!.opened.state.pendingAsks.matchesReply(route)).status, "match", "shared route remains intact");

	// Retry delivers on the existing shared route and settles it in settled_asks before reporting delivered.
	const retryReply = message({ replyTo: askId, content: { text: "retry-attempt" } });
	a!.send(replier, asker.info.id, retryReply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	await waitFor(() => messageFrames(asker, retryReply.id)[0]);
	a!.router.received(asker, retryReply.id);
	const delivered = await waitFor(() => outcomeOf(replier, retryReply.id));
	assert.equal(delivered.type, "delivered", reasonOf(delivered));
	assert.equal(releaseCalls, 0);
	assert.equal(await a!.opened.state.pendingAsks.isSettled(route), true);

	// A second reply to the now-answered ask is permanently refused.
	const secondReply = message({ replyTo: askId, content: { text: "second-reply" } });
	a!.send(replier, asker.info.id, secondReply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
	const refused = await waitFor(() => outcomeOf(replier, secondReply.id));
	assert.equal(refused.type, "delivery_failed");
	assert.equal(refused.type === "delivery_failed" && refused.routeUnavailable, undefined, reasonOf(refused));
	assert.equal(reasonOf(refused), UNAUTHORIZED_REPLY_REASON);
	assert.deepEqual(messageFrames(asker, secondReply.id), []);
});
