import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import pg from "pg";
import { test, vi } from "vitest";
import {
	BROKER_LEASE_STALE_AFTER_MS,
	type IntercomBrokerStateOptions,
	type IntercomDeliveryFrame,
	LOST_SWEEP_MAINTENANCE,
	OUTBOX_BACKUP_POLL_INTERVAL_MS,
	type PendingAsk,
	type ReplyRoute,
	replyClaimValue,
} from "../../packages/intercom/broker/multinode-state-store.js";
import { openIntercomBrokerState } from "../../packages/intercom/broker/open-broker-state.js";
import { openSqlBrokerLeaseStore } from "../../packages/intercom/broker/sql-lease-store.js";
import { openSqlOutboxStore } from "../../packages/intercom/broker/sql-outbox-store.js";
import {
	openSqlPendingAskStore,
	RETIRED_ROUTES_MESSAGE,
} from "../../packages/intercom/broker/sql-pending-ask-store.js";
import {
	type PostgresScope,
	postgresSkipReason,
	postgresTestPassword,
	withPostgresDatabase,
} from "../helpers/postgres-database.js";
import {
	postgresTestUsesTls,
	proxiedUrl,
	startPostgresProxy,
	writeProxyCertificates,
} from "../helpers/postgres-proxy.js";
import { makeTempDirectory, removeTempDirectory, sleep } from "../helpers/runtime.js";
import { CROSS_NODE_WAIT_MS, Node } from "../unit/intercom-multinode-broker-routing-helpers.js";

const BROKERS = 8;

function probeClient(scope: PostgresScope): pg.Client {
	const url = new URL(scope.url);
	// node-postgres uses the connection string's password ahead of a separate `password` option.
	if (postgresTestPassword !== undefined) url.password = postgresTestPassword;
	return new pg.Client({ connectionString: url.href });
}

/** In CI, prefer the transaction pool for the concurrent-broker cases, while isolating databases on the server. */
function withTransactionPool<T>(body: (scope: PostgresScope) => Promise<T>): Promise<T> {
	return withPostgresDatabase((scope) => {
		const pool = process.env.ATOMIC_TEST_PGBOUNCER_URL;
		if (!pool) return body(scope);
		const url = new URL(pool);
		url.pathname = `/${scope.name}`;
		return body({ ...scope, url: url.href, open: (options) => scope.open({ url: url.href, ...options }) });
	});
}

/** Withholds the heartbeat's answers after its UPDATE reached PostgreSQL, without withholding later client writes. */
async function pauseRenewalAnswers() {
	const directory = makeTempDirectory("lease-renew-pause-");
	const certificate = postgresTestUsesTls() ? writeProxyCertificates(directory) : undefined;
	const updated = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const proxy = await startPostgresProxy(certificate, (client, upstream, first) => {
		let held: Buffer[] | undefined;
		upstream.write(first);
		client.on("data", (chunk: Buffer) => {
			if (held === undefined && chunk.includes("SET renewed_at =")) {
				held = [];
				void resume.promise.then(() => {
					for (const answer of held!) client.write(answer);
					held = undefined;
				});
			}
			upstream.write(chunk);
		});
		upstream.on("data", (chunk: Buffer) => {
			if (held === undefined) client.write(chunk);
			else {
				held.push(chunk);
				if (Buffer.concat(held).includes("UPDATE 1\0")) updated.resolve();
			}
		});
	});
	return {
		url: (databaseUrl: string) => proxiedUrl(databaseUrl, proxy.port, certificate?.ca),
		updated: updated.promise,
		resume: resume.resolve,
		async close() {
			await proxy.close();
			removeTempDirectory(directory);
		},
	};
}

test.skipIf(postgresSkipReason !== undefined)(
	"a paused renewal client doesn't keep its lease row locked (#6831)",
	async () => {
		await withPostgresDatabase(async (scope) => {
			const paused = await pauseRenewalAnswers();
			try {
				const database = await scope.open({ url: paused.url(scope.url), maxPreparedStatements: 0 });
				const store = await openSqlBrokerLeaseStore({ database, prefix: "" });
				const subject = { kind: "broker", brokerId: "owner", nodeId: "test", startedAt: 1 } as const;
				const acquired = await store.acquire(subject, "owner", 30_000);
				assert.equal(acquired.status, "acquired");
				const observer = await scope.open({ maxConnections: BROKERS });
				const competitor = await openSqlBrokerLeaseStore({ database: observer, prefix: "" });
				const renewal = store.renew(acquired.lease, subject);
				void renewal.catch(() => {});
				try {
					await Promise.race([
						paused.updated,
						renewal.then(() => assert.fail("renewal answered before resuming client")),
					]);
					await sleep(150);
					const idle = await observer.get<{ total: number }>(`SELECT count(*)::int AS total FROM pg_stat_activity
					WHERE datname = current_database() AND state = 'idle in transaction'
					AND clock_timestamp() - state_change > interval '100 ms'`);
					assert.equal(idle?.total, 0, "transactions idle for 100 ms while the renewal client is paused");
					const answers = await Promise.all(
						Array.from({ length: BROKERS }, () => competitor.renew(acquired.lease, subject)),
					);
					assert.deepEqual(
						answers,
						Array.from({ length: BROKERS }, () => ({ status: "renewed" })),
					);
				} finally {
					paused.resume();
					assert.deepEqual(await renewal, { status: "renewed" });
				}
			} finally {
				await paused.close();
			}
		});
	},
);

test.skipIf(postgresSkipReason !== undefined)(
	"a blocked lease in a batch doesn't keep a different lease locked (#6831)",
	async () => {
		await withTransactionPool(async (scope) => {
			const blocker = probeClient(scope);
			await blocker.connect();
			let renewal: Promise<unknown> | undefined;
			try {
				const database = await scope.open();
				const store = await openSqlBrokerLeaseStore({ database, prefix: "" });
				const batch = [];
				for (const brokerId of ["lease-a", "lease-b"]) {
					const subject = { kind: "broker", brokerId, nodeId: "test", startedAt: 1 } as const;
					const acquired = await store.acquire(subject, brokerId, 30_000);
					assert.equal(acquired.status, "acquired");
					batch.push({ lease: acquired.lease, subject });
				}
				await blocker.query("BEGIN");
				await blocker.query(`UPDATE atomic.intercom_leases SET holder_id = 'new-owner', fencing_token = 2, last_token = 2,
					write_mark = CASE WHEN write_mark = 1 THEN 2 ELSE 1 END
				WHERE kind = 'broker' AND key = 'lease-b'`);
				renewal = store.renewMany!(batch);
				void renewal.catch(() => {});
				const deadline = Date.now() + 5_000;
				let waiting = 0;
				do {
					await blocker.query("SELECT pg_stat_clear_snapshot()");
					waiting = (
						await blocker.query<{ total: number }>(`SELECT count(*)::int AS total FROM pg_stat_activity
					WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%intercom_leases%'`)
					).rows[0]!.total;
					if (waiting > 0) break;
					await sleep(10);
				} while (Date.now() < deadline);
				assert.equal(waiting, 1, "only the renewal of lease-b should be waiting");
				await blocker.query(
					`SELECT 1 FROM atomic.intercom_leases WHERE kind = 'broker' AND key = 'lease-a' FOR UPDATE NOWAIT`,
				);
				await blocker.query("COMMIT");
				assert.deepEqual(await renewal, [{ status: "renewed" }, { status: "stale", currentFencingToken: 2 }]);
			} finally {
				await blocker.end();
				await renewal?.catch(() => {});
			}
		});
	},
);

test.skipIf(postgresSkipReason !== undefined)(
	"a recipient who returns after the sweep's scan keeps its pending ask (#6831)",
	async () => {
		await withTransactionPool(async (scope) => {
			const database = await scope.open();
			const leases = await openSqlBrokerLeaseStore({ database, prefix: "" });
			const pending = await openSqlPendingAskStore({ database, prefix: "" });
			const sweep = await leases.acquire({ kind: "maintenance", task: "lost-recipients" }, "sweeper", 60_000);
			assert.equal(sweep.status, "acquired");
			const ask = { senderSessionId: "sender", targetSessionId: "lost", messageId: "ask" };
			assert.deepEqual(await pending.record(ask), { status: "recorded" });
			const target = { kind: "presence", targetIdentity: "old-target" } as const;
			assert.deepEqual(await leases.read(target), { status: "missing" });
			const returned = await leases.acquire(
				{
					...target,
					targetIdentity: "returned-under-another-target",
					session: { id: "lost", name: "returned", cwd: "/", model: "m", pid: 1, startedAt: 1, lastActivity: 1 },
				},
				"returning-broker",
				BROKER_LEASE_STALE_AFTER_MS,
			);
			assert.equal(returned.status, "acquired");
			assert.deepEqual(
				await pending.endLost("lost", { targetIdentity: target.targetIdentity, sweeper: sweep.lease }),
				{
					status: "listed",
					asks: [],
				},
			);
			assert.deepEqual(await pending.listEnded(0), { status: "listed", asks: [] });

			assert.equal((await leases.release(returned.lease)).status, "released");
			const nextSweep = await leases.acquire({ kind: "maintenance", task: "lost-recipients" }, "next-sweeper", -1);
			assert.equal(nextSweep.status, "acquired");
			assert.deepEqual(
				await pending.endLost("lost", { targetIdentity: target.targetIdentity, sweeper: sweep.lease }),
				{
					status: "listed",
					asks: [],
				},
			);
			assert.deepEqual(
				await pending.endLost("lost", { targetIdentity: target.targetIdentity, sweeper: nextSweep.lease }),
				{
					status: "listed",
					asks: [ask],
				},
			);
		});
	},
);

test.skipIf(postgresSkipReason !== undefined)(
	"just one broker scans for lost recipients and closing hands the sweep off (#6831)",
	async () => {
		await withTransactionPool(async (scope) => {
			const directory = makeTempDirectory("lost-recipient-leader-");
			const nodes: Node[] = [];
			vi.useFakeTimers({ toFake: ["setInterval"] });
			try {
				for (let i = 0; i < 3; i++) nodes.push(await Node.start(`broker-${i}`, directory, await scope.open()));
				const reader = nodes[0]!.opened.state.leases;
				const holder = await vi.waitFor(
					async () => {
						const current = await reader.read(LOST_SWEEP_MAINTENANCE);
						assert.equal(current.status, "found");
						return current.lease.holderId;
					},
					{ timeout: CROSS_NODE_WAIT_MS },
				);
				const leader = nodes.find(({ router }) => router.brokerId === holder)!;
				const readers = nodes.map(({ opened }) => vi.spyOn(opened.state.knownSessions, "listLost"));
				vi.advanceTimersByTime(OUTBOX_BACKUP_POLL_INTERVAL_MS);
				await vi.waitFor(() => assert.equal(readers[nodes.indexOf(leader)]!.mock.calls.length, 1), {
					timeout: CROSS_NODE_WAIT_MS,
				});
				assert.equal(
					readers.reduce((count, readLost) => count + readLost.mock.calls.length, 0),
					1,
				);
				await leader.router.close();
				vi.advanceTimersByTime(OUTBOX_BACKUP_POLL_INTERVAL_MS);
				await vi.waitFor(
					async () => {
						const current = await nodes
							.find((node) => node !== leader)!
							.opened.state.leases.read(LOST_SWEEP_MAINTENANCE);
						assert.equal(current.status, "found");
						assert.notEqual(current.lease.holderId, holder);
					},
					{ timeout: CROSS_NODE_WAIT_MS },
				);
			} finally {
				vi.useRealTimers();
				for (const node of nodes) await node.close();
				removeTempDirectory(directory);
			}
		});
	},
);

test.skipIf(postgresSkipReason !== undefined)(
	"lost-recipient sweeps mark an ask once without queuing for advisory locks (#6831)",
	async () => {
		await withTransactionPool(async (scope) => {
			const observer = probeClient(scope);
			await observer.connect();
			let attempts: Promise<void>[] = [];
			try {
				const brokers = [];
				for (let i = 0; i < BROKERS; i++) {
					const database = await scope.open({ maxConnections: BROKERS });
					brokers.push(await openSqlPendingAskStore({ database, prefix: "" }));
				}
				const ask = { senderSessionId: "sender", targetSessionId: "lost", messageId: "ask" };
				assert.deepEqual(await brokers[0]!.record(ask), { status: "recorded" });

				await observer.query("BEGIN");
				// An older broker still taking the broad lock must not hold up this operation on a newer broker.
				await observer.query("SELECT pg_advisory_xact_lock(hashtextextended('atomic:intercom_pending_asks', 0))");
				const answers: Array<Awaited<ReturnType<(typeof brokers)[number]["endLost"]>>> = [];
				attempts = brokers.map(async (broker) => {
					answers.push(await broker.endLost("lost"));
				});
				void Promise.allSettled(attempts);
				let waiting = 0;
				const deadline = Date.now() + 5_000;
				do {
					waiting = (
						await observer.query<{ total: number }>(`SELECT count(*)::int AS total FROM pg_locks
					WHERE locktype = 'advisory' AND NOT granted
					AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)
					).rows[0]!.total;
					if (answers.length + waiting === BROKERS) break;
					await sleep(10);
				} while (Date.now() < deadline);
				assert.equal(waiting, 0, "sweeps blocked on the advisory lock");
				assert.equal(answers.length, BROKERS, "every sweep answered while the advisory lock was held");
				assert.ok(answers.every((answer) => answer.status === "listed"));
				assert.deepEqual(
					answers.flatMap((answer) => (answer.status === "listed" ? answer.asks : [])),
					[ask],
				);
			} finally {
				await observer.end();
				await Promise.allSettled(attempts);
			}
		});
	},
);

test.skipIf(postgresSkipReason !== undefined)(
	"republishing an open ask in place advances generation without erasing a concurrent reply claim (#4997)",
	async () => {
		await withTransactionPool(async (scope) => {
			const database = await scope.open({ maxConnections: 2 });
			const pending = await openSqlPendingAskStore({ database, prefix: "" });
			const raw = probeClient(scope);
			await raw.connect();
			try {
				const ask = { senderSessionId: "asker", targetSessionId: "replier", messageId: "question-pg-gen" };
				const route = {
					replySenderSessionId: ask.targetSessionId,
					replyTargetSessionId: ask.senderSessionId,
					replyTo: ask.messageId,
				};
				const initial = await pending.record(ask, { advanceGeneration: true });
				assert.equal(initial.status, "recorded");
				const where = `sender_session_id = 'asker' AND target_session_id = 'replier' AND message_id = 'question-pg-gen'`;
				const before = await raw.query<{ order: string }>(
					`SELECT "order" FROM atomic.intercom_reply_routes WHERE ${where}`,
				);
				const oldOrder = Number(before.rows[0]!.order);

				// Hold a row lock so record(advanceGeneration) waits, commit a reply claim concurrently, then let record finish.
				await raw.query("BEGIN");
				await raw.query(`SELECT 1 FROM atomic.intercom_reply_routes WHERE ${where} FOR UPDATE`);
				const republished = pending.record(ask, { advanceGeneration: true });
				await sleep(300);
				await raw.query(
					`UPDATE atomic.intercom_reply_routes SET replied = 42, reply_id = 'reply-pg-gen' WHERE ${where}`,
				);
				await raw.query("COMMIT");

				const result = await republished;
				assert.equal(result.status, "duplicate");
				const after = await raw.query<{ order: string; replied: string | null; reply_id: string | null }>(
					`SELECT "order", replied, reply_id FROM atomic.intercom_reply_routes WHERE ${where}`,
				);
				const newOrder = Number(after.rows[0]!.order);
				assert.ok(newOrder > oldOrder, `expected bumped order > ${oldOrder}, got ${newOrder}`);
				assert.equal(
					after.rows[0]?.replied == null ? null : Number(after.rows[0].replied),
					42,
					"concurrent reply claim committed before republication must be preserved",
				);
				assert.equal(after.rows[0]?.reply_id, "reply-pg-gen");
				assert.equal((await pending.releaseRoute(route, oldOrder)).status, "no-match");
				assert.deepEqual(await pending.listForTarget("replier"), { status: "listed", asks: [] });
			} finally {
				await raw.end();
			}
		});
	},
);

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

test.skipIf(postgresSkipReason !== undefined)(
	"competing PostgreSQL brokers admit at most one reply claim per route and fence handoff, clear, take, and retention",
	async () => {
		await withTransactionPool(async (scope) => {
			const dbA = await scope.open({ maxConnections: 2 });
			const dbB = await scope.open({ maxConnections: 2 });
			const pendingA = await openSqlPendingAskStore({ database: dbA, prefix: "" });
			const outboxA = await openSqlOutboxStore({ database: dbA, prefix: "" });
			const pendingB = await openSqlPendingAskStore({ database: dbB, prefix: "" });
			const outboxB = await openSqlOutboxStore({ database: dbB, prefix: "" });
			const raw = probeClient(scope);
			await raw.connect();
			try {
				// 1. Legacy cutover triggers reject writes to retired intercom_pending_asks and intercom_settled_asks.
				await assert.rejects(
					raw.query(
						`INSERT INTO atomic.intercom_pending_asks(sender_session_id, target_session_id, message_id)
						 VALUES ('legacy-a', 'legacy-b', 'legacy-q')`,
					),
					retiredRouteWrite,
				);
				await assert.rejects(
					raw.query(
						`INSERT INTO atomic.intercom_settled_asks(sender_session_id, target_session_id, message_id, settled_at)
						 VALUES ('legacy-a', 'legacy-b', 'legacy-q', 1)`,
					),
					retiredRouteWrite,
				);

				// 2. Competing reply claims on two brokers: exactly one wins, loser gets `unclaimable` with no outbox row.
				const ask = { senderSessionId: "asker-pg", targetSessionId: "replier-pg", messageId: "q-race" };
				const route = {
					replySenderSessionId: ask.targetSessionId,
					replyTargetSessionId: ask.senderSessionId,
					replyTo: ask.messageId,
				};
				assert.deepEqual(await pendingA.record(ask), { status: "recorded" });
				const f1 = replyFrame("reply-1", ask.targetSessionId, ask.senderSessionId, ask.messageId, "one");
				const f2 = replyFrame("reply-2", ask.targetSessionId, ask.senderSessionId, ask.messageId, "two");
				const [r1, r2] = await Promise.all([
					outboxA.enqueue({
						targetIdentity: "target-asker-pg",
						originBrokerId: "broker-a",
						digest: "d1",
						frame: f1,
						routeClaim: { route, kind: "reply" },
					}),
					outboxB.enqueue({
						targetIdentity: "target-asker-pg",
						originBrokerId: "broker-b",
						digest: "d2",
						frame: f2,
						routeClaim: { route, kind: "reply" },
					}),
				]);
				const statuses = [r1.status, r2.status].sort();
				assert.deepEqual(statuses, ["inserted", "unclaimable"]);
				const winner = r1.status === "inserted" ? r1 : r2.status === "inserted" ? r2 : undefined;
				const loserId = r1.status === "unclaimable" ? f1.message.id : f2.message.id;
				assert.ok(winner !== undefined);
				assert.deepEqual(await outboxA.read(loserId), { status: "missing" });

				// Claimed route refuses unclaimed clearReply (with no tombstone!), releaseRoute, takeForTarget, listForSender.
				assert.deepEqual(await pendingB.clearReply(route), { status: "no-match" });
				assert.equal(await pendingB.isSettled(route), false);
				assert.deepEqual(await pendingB.releaseRoute(route), { status: "no-match" });
				assert.deepEqual(await pendingB.takeForTarget(ask.targetSessionId), { status: "taken", asks: [] });
				assert.deepEqual(await pendingB.listForSender(ask.senderSessionId), { status: "listed", asks: [] });

				// 3. Stale outbox delivery claim cannot pass `beginHandoff` after expiry/takeover by broker B.
				const c1 = await outboxA.claim({
					claimantId: "broker-a",
					targetIdentity: "target-asker-pg",
					staleAfterMs: 60_000,
				});
				assert.equal(c1.status, "claimed");
				assert.equal(c1.rows.length, 1);
				const staleDelivery = c1.rows[0]!.claim;
				const c2 = await outboxB.claim({
					claimantId: "broker-b",
					targetIdentity: "target-asker-pg",
					staleAfterMs: 0,
				});
				assert.equal(c2.status, "claimed");
				const liveDelivery = c2.rows[0]!.claim;
				assert.deepEqual(
					await pendingA.beginHandoff({ route, sequence: winner.row.sequence, delivery: staleDelivery }),
					{ status: "refused" },
				);
				assert.deepEqual(
					await pendingB.beginHandoff({ route, sequence: winner.row.sequence, delivery: liveDelivery }),
					{ status: "handed" },
				);

				// Once handed off (-C), reopenClaim is impossible.
				assert.deepEqual(
					await pendingB.reopenClaim({ route, sequence: winner.row.sequence, replyId: winner.row.messageId }),
					{ status: "no-match" },
				);

				// 4. Crash between outbox.markDelivered and settleClaim: outbox.prune keeps row; settleTerminalClaims settles it.
				assert.equal((await outboxB.markDelivered(liveDelivery)).status, "delivered");
				await raw.query(
					`UPDATE atomic.intercom_outbox SET settled_at = settled_at - 100000, write_mark = CASE WHEN write_mark = 1 THEN 2 ELSE 1 END WHERE sequence = $1`,
					[winner.row.sequence],
				);
				assert.equal(
					await outboxA.prune(1_000),
					0,
					"outbox.prune must not delete row referenced by unsettled claim",
				);
				assert.deepEqual(await pendingA.settleTerminalClaims?.(), {
					status: "settled",
					settled: 1,
					reopened: 0,
				});
				assert.equal(await pendingA.isSettled(route), true);
				assert.equal(await outboxA.prune(1_000), 1, "unreferenced settled outbox row is pruned after sweep");

				// 5. Pre-handoff failure (+C) reopens on sweep; post-handoff failure (-C) closes with tombstone on sweep.
				const askPre = { senderSessionId: "asker-pg", targetSessionId: "replier-pg", messageId: "q-pre-fail" };
				const routePre = {
					replySenderSessionId: askPre.targetSessionId,
					replyTargetSessionId: askPre.senderSessionId,
					replyTo: askPre.messageId,
				};
				await pendingA.record(askPre);
				const enqPre = await outboxA.enqueue({
					targetIdentity: "target-pre",
					originBrokerId: "broker-a",
					digest: "d-pre",
					frame: replyFrame("r-pre", askPre.targetSessionId, askPre.senderSessionId, askPre.messageId, "pre"),
					routeClaim: { route: routePre, kind: "reply" },
				});
				assert.equal(enqPre.status, "inserted");
				const claimPre = await outboxA.claim({
					claimantId: "broker-a",
					targetIdentity: "target-pre",
					staleAfterMs: 60_000,
				});
				assert.equal(claimPre.status, "claimed");
				assert.equal((await outboxA.markFailed(claimPre.rows[0]!.claim, "pre-handoff refusal")).status, "failed");
				assert.deepEqual(await pendingB.settleTerminalClaims?.(), { status: "settled", settled: 0, reopened: 1 });
				assert.deepEqual(await pendingB.matchesReply(routePre), { status: "match" });
				assert.equal(await pendingB.isSettled(routePre), false);

				const askPost = { senderSessionId: "asker-pg", targetSessionId: "replier-pg", messageId: "q-post-fail" };
				const routePost = {
					replySenderSessionId: askPost.targetSessionId,
					replyTargetSessionId: askPost.senderSessionId,
					replyTo: askPost.messageId,
				};
				await pendingA.record(askPost);
				const enqPost = await outboxA.enqueue({
					targetIdentity: "target-post",
					originBrokerId: "broker-a",
					digest: "d-post",
					frame: replyFrame("r-post", askPost.targetSessionId, askPost.senderSessionId, askPost.messageId, "post"),
					routeClaim: { route: routePost, kind: "reply" },
				});
				assert.equal(enqPost.status, "inserted");
				const claimPost = await outboxA.claim({
					claimantId: "broker-a",
					targetIdentity: "target-post",
					staleAfterMs: 60_000,
				});
				assert.equal(claimPost.status, "claimed");
				assert.deepEqual(
					await pendingA.beginHandoff({
						route: routePost,
						sequence: enqPost.row.sequence,
						delivery: claimPost.rows[0]!.claim,
					}),
					{ status: "handed" },
				);
				assert.equal((await outboxA.markFailed(claimPost.rows[0]!.claim, "post-handoff failure")).status, "failed");
				assert.deepEqual(await pendingB.settleTerminalClaims?.(), { status: "settled", settled: 1, reopened: 0 });
				assert.deepEqual(await pendingB.matchesReply(routePost), { status: "no-match" });
				assert.equal(await pendingB.isSettled(routePost), true);

				// Verify replyClaimValue encoding stays exact on Postgres BIGINT.
				assert.equal(replyClaimValue(enqPost.row.sequence, true), -(enqPost.row.sequence + 1));
			} finally {
				await raw.end();
			}
		});
	},
);

test.skipIf(postgresSkipReason !== undefined)(
	"a 0.10.31 legacy markReplied racing the PostgreSQL cutover is neither lost nor moved with stale open flags",
	async () => {
		const repoRoot = resolve(import.meta.dirname, "../..");
		const legacy = (await import(
			join(repoRoot, "test/fixtures/intercom-broker-state-0.10.31/broker/sql-pending-ask-store.ts")
		)) as {
			openSqlPendingAskStore(options: IntercomBrokerStateOptions): Promise<{
				record(ask: PendingAsk): Promise<{ readonly status: string }>;
				markReplied(route: ReplyRoute): Promise<{ readonly status: string }>;
				matchesReply(route: ReplyRoute): Promise<{ readonly status: string }>;
			}>;
		};
		await withTransactionPool(async (scope) => {
			const legacyDb = await scope.open({ maxConnections: 2 });
			const newDb = await scope.open({ maxConnections: 2 });
			const before = await legacy.openSqlPendingAskStore({ database: legacyDb, prefix: "" });
			const racedAsk: PendingAsk = { senderSessionId: "asker", targetSessionId: "replier", messageId: "q-raced" };
			const openAsk: PendingAsk = { senderSessionId: "asker", targetSessionId: "replier", messageId: "q-open" };
			const racedRoute: ReplyRoute = {
				replySenderSessionId: "replier",
				replyTargetSessionId: "asker",
				replyTo: "q-raced",
			};
			const openRoute: ReplyRoute = {
				replySenderSessionId: "replier",
				replyTargetSessionId: "asker",
				replyTo: "q-open",
			};
			assert.equal((await before.record(racedAsk)).status, "recorded");
			assert.equal((await before.record(openAsk)).status, "recorded");

			// Hold a row lock on the legacy table while the upgraded broker starts its cutover transaction
			// (`LOCK TABLE intercom_pending_asks, intercom_settled_asks IN EXCLUSIVE MODE`), commit `replied = 1` on
			// `q-raced`, then release: the cutover must see `replied = 1` and NOT import `q-raced` as open.
			const raw = probeClient(scope);
			await raw.connect();
			try {
				await raw.query("BEGIN");
				await raw.query(`SELECT 1 FROM atomic.intercom_pending_asks WHERE message_id = 'q-raced' FOR UPDATE`);
				const upgrading = openSqlPendingAskStore({ database: newDb, prefix: "" });
				await sleep(300);
				await raw.query(`UPDATE atomic.intercom_pending_asks SET replied = 1 WHERE message_id = 'q-raced'`);
				await raw.query("COMMIT");

				const upgraded = await upgrading;
				assert.deepEqual(
					await upgraded.matchesReply(racedRoute),
					{ status: "no-match" },
					"legacy reply committed before cutover lock must not be imported as open",
				);
				assert.deepEqual(
					await upgraded.matchesReply(openRoute),
					{ status: "match" },
					"unanswered legacy route moves cleanly to intercom_reply_routes",
				);
				// Any later legacy write after cutover is rejected by the triggers or finds the retired table empty.
				assert.deepEqual(await before.matchesReply(openRoute), { status: "no-match" });
				await assert.rejects(
					before.record({ senderSessionId: "asker", targetSessionId: "replier", messageId: "q-late" }),
					retiredRouteWrite,
				);
			} finally {
				await raw.end();
			}
		});
	},
);

test.skipIf(postgresSkipReason !== undefined)(
	"moveOpenAsksToOwner acquires the released-asks serial domain lock after the routes lock on PostgreSQL",
	async () => {
		await withTransactionPool(async (scope) => {
			const openedA = await openIntercomBrokerState({
				openDatabase: () => scope.open({ maxConnections: 2 }),
			});
			const openedB = await openIntercomBrokerState({
				openDatabase: () => scope.open({ maxConnections: 2 }),
			});
			const raw = probeClient(scope);
			await raw.connect();
			try {
				const ask: PendingAsk = {
					senderSessionId: "sub-lock-asker",
					targetSessionId: "replier-lock",
					messageId: "q-move-lock",
				};
				assert.deepEqual(await openedA.state.pendingAsks.record(ask), { status: "recorded" });

				// Hold the exact schema-scoped advisory lock that SqlReleasedAskStore takes for intercom_released_asks.
				await raw.query("BEGIN");
				await raw.query(
					`SELECT pg_advisory_xact_lock(hashtextextended('atomic:intercom_released_asks', 0)) AS locked`,
				);

				let moveFinished = false;
				const moving = openedA.state.moveOpenAsksToOwner!(
					"sub-lock-asker",
					{ ownerSessionId: "owner-lock", childName: "worker" },
					60_000,
				).then((result) => {
					moveFinished = true;
					return result;
				});
				let keepFinished = false;
				const keeping = openedB.state.releasedAsks
					.keep(
						[
							{
								questionId: "q-other-lock",
								askerSessionId: "other-sub",
								replierSessionId: "replier-lock",
								childName: "other",
								ownerSessionId: "owner-lock",
							},
						],
						60_000,
					)
					.then((result) => {
						keepFinished = true;
						return result;
					});

				await sleep(250);
				assert.equal(moveFinished, false, "moveOpenAsksToOwner must wait for the released-asks serial domain lock");
				assert.equal(keepFinished, false, "releasedAsks.keep waits on the same serial domain lock");

				await raw.query("COMMIT");
				const [moveResult, keepResult] = await Promise.all([moving, keeping]);
				assert.deepEqual(moveResult, { status: "taken", asks: [ask] });
				assert.deepEqual(keepResult, { status: "kept", kept: 1 });
				const moved = await openedB.state.releasedAsks.lookup({
					questionId: "q-move-lock",
					replierSessionId: "replier-lock",
				});
				assert.equal(moved.status, "found");
				assert.deepEqual(
					await openedB.state.pendingAsks.matchesReply({
						replySenderSessionId: "replier-lock",
						replyTargetSessionId: "sub-lock-asker",
						replyTo: "q-move-lock",
					}),
					{ status: "no-match" },
				);
			} finally {
				await raw.query("ROLLBACK").catch(() => {});
				await raw.end();
				await openedA.bus.close();
				await openedA.state.close();
				await openedB.bus.close();
				await openedB.state.close();
			}
		});
	},
);

/**
 * Whether `error` is a write a retired route table refused: the database's refusal itself, or, as a store reports it,
 * the cause of the store's error, which the broker logs.
 */
function retiredRouteWrite(error: unknown): boolean {
	for (let cause = error; cause instanceof Error; cause = cause.cause)
		if (cause.message.includes(RETIRED_ROUTES_MESSAGE)) return true;
	return false;
}
