import assert from "node:assert/strict";
import pg from "pg";
import { test, vi } from "vitest";
import {
	BROKER_LEASE_STALE_AFTER_MS,
	LOST_SWEEP_MAINTENANCE,
	OUTBOX_BACKUP_POLL_INTERVAL_MS,
} from "../../packages/intercom/broker/multinode-state-store.js";
import { openSqlBrokerLeaseStore } from "../../packages/intercom/broker/sql-lease-store.js";
import { openSqlPendingAskStore } from "../../packages/intercom/broker/sql-pending-ask-store.js";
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
				await blocker.query(`UPDATE atomic.intercom_leases SET holder_id = 'new-owner', fencing_token = 2, last_token = 2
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
	"republishing an open ask in place advances generation without erasing a concurrent replied mark (#4997)",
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
					`SELECT "order" FROM atomic.intercom_pending_asks WHERE ${where}`,
				);
				const oldOrder = Number(before.rows[0]!.order);

				// Hold a row lock so record(advanceGeneration) waits, commit replied = 1 concurrently, then let record finish.
				await raw.query("BEGIN");
				await raw.query(`SELECT 1 FROM atomic.intercom_pending_asks WHERE ${where} FOR UPDATE`);
				const republished = pending.record(ask, { advanceGeneration: true });
				await sleep(300);
				await raw.query(`UPDATE atomic.intercom_pending_asks SET replied = 1 WHERE ${where}`);
				await raw.query("COMMIT");

				const result = await republished;
				assert.equal(result.status, "duplicate");
				const after = await raw.query<{ order: string; replied: number | null }>(
					`SELECT "order", replied FROM atomic.intercom_pending_asks WHERE ${where}`,
				);
				const newOrder = Number(after.rows[0]!.order);
				assert.ok(newOrder > oldOrder, `expected bumped order > ${oldOrder}, got ${newOrder}`);
				assert.equal(
					after.rows[0]?.replied == null ? null : Number(after.rows[0].replied),
					1,
					"concurrent replied mark committed before republication must be preserved",
				);
				assert.equal((await pending.releaseRoute(route, oldOrder)).status, "no-match");
				assert.deepEqual(await pending.listForTarget("replier"), { status: "listed", asks: [] });
			} finally {
				await raw.end();
			}
		});
	},
);
