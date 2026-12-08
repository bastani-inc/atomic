import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { dialectOf, storageMigrationTable } from "@bastani/atomic/storage";
import { afterEach, test } from "vitest";
import {
	type BrokerLeaseStore,
	type BrokerMembershipSubject,
	type IntercomBrokerStateOptions,
	OUTBOX_CLAIM_STALE_AFTER_MS,
	type OutboxStore,
	type PendingAsk,
	type ReplyRoute,
} from "../../packages/intercom/broker/multinode-state-store.js";
import { openSqlKnownSessionStore } from "../../packages/intercom/broker/sql-known-session-store.js";
import { openSqlBrokerLeaseStore } from "../../packages/intercom/broker/sql-lease-store.js";
import { openSqlOutboxStore } from "../../packages/intercom/broker/sql-outbox-store.js";
import {
	openSqlPendingAskStore,
	RETIRED_ROUTES_MESSAGE,
} from "../../packages/intercom/broker/sql-pending-ask-store.js";
import { type StorageBackend, type StorageBackendScope, storageBackends } from "../helpers/storage-backends.js";
import { useTemporaryAgentDir } from "../helpers/temporary-agent-dir.js";

useTemporaryAgentDir();

const repoRoot = resolve(import.meta.dirname, "../..");

/** The pending-ask store of 0.10.31, as a broker of that release opens it during an upgrade. */
interface LegacyPendingAskStore {
	record(ask: PendingAsk): Promise<{ readonly status: string }>;
	matchesReply(route: ReplyRoute): Promise<{ readonly status: string }>;
	markReplied(route: ReplyRoute): Promise<{ readonly status: string }>;
	clearReply(route: ReplyRoute): Promise<{ readonly status: string }>;
	endForTarget(targetSessionId: string): Promise<{ readonly status: string }>;
	listForTarget(targetSessionId: string): Promise<{ readonly status: string; readonly asks?: readonly PendingAsk[] }>;
}

const legacy = (await import(
	join(repoRoot, "test/fixtures/intercom-broker-state-0.10.31/broker/sql-pending-ask-store.ts")
)) as { openSqlPendingAskStore(options: IntercomBrokerStateOptions): Promise<LegacyPendingAskStore> };

/** The outbox of 0.10.31. */
const legacyOutbox = (await import(
	join(repoRoot, "test/fixtures/intercom-broker-state-0.10.31/broker/sql-outbox-store.ts")
)) as { openSqlOutboxStore(options: IntercomBrokerStateOptions): Promise<OutboxStore> };

/** The lease store of 0.10.31. */
const legacyLeases = (await import(
	join(repoRoot, "test/fixtures/intercom-broker-state-0.10.31/broker/sql-lease-store.ts")
)) as { openSqlBrokerLeaseStore(options: IntercomBrokerStateOptions): Promise<BrokerLeaseStore> };

const scopes: StorageBackendScope[] = [];
afterEach(async () => {
	for (const scope of scopes.splice(0)) await scope.close();
});

const ask = (messageId: string, targetSessionId = "replier"): PendingAsk => ({
	senderSessionId: "asker",
	targetSessionId,
	messageId,
});
const routeOf = (messageId: string, replier = "replier"): ReplyRoute => ({
	replySenderSessionId: replier,
	replyTargetSessionId: "asker",
	replyTo: messageId,
});

async function openScope(backend: StorageBackend) {
	const scope = await backend.openScope();
	scopes.push(scope);
	const options = async () => ({ database: await scope.connect(), prefix: scope.prefix });
	return { options };
}

for (const backend of storageBackends) {
	const run = backend.skipReason === undefined ? test : test.skip;

	run(
		`${backend.name}: an upgraded broker takes over the open routes, and a 0.10.31 broker can no longer use any`,
		async () => {
			const { options } = await openScope(backend);
			const before = await legacy.openSqlPendingAskStore(await options());
			await before.record(ask("open"));
			await before.record(ask("answered"));
			assert.equal((await before.markReplied(routeOf("answered"))).status, "marked");
			await before.record(ask("ended", "ended-replier"));
			await before.endForTarget("ended-replier");
			await before.record(ask("settled"));
			assert.equal((await before.clearReply(routeOf("settled"))).status, "cleared");

			const upgraded = await openSqlPendingAskStore(await options());
			assert.deepEqual(await upgraded.matchesReply(routeOf("open")), { status: "match" }, "an open route moves");
			assert.deepEqual(
				await upgraded.matchesReply(routeOf("answered")),
				{ status: "no-match" },
				"a route a legacy reply answered does not: nothing can claim it",
			);
			assert.deepEqual(
				await upgraded.matchesReply(routeOf("ended", "ended-replier")),
				{ status: "ended" },
				"an ended route moves, still ended",
			);
			assert.equal(await upgraded.isSettled(routeOf("settled")), true, "a settled ask stays settled");

			// A broker of the earlier release, running since before the upgrade, and one started after it.
			const late = await legacy.openSqlPendingAskStore(await options());
			for (const [label, store] of [
				["running", before],
				["started later", late],
			] as const) {
				assert.deepEqual(
					await store.matchesReply(routeOf("open")),
					{ status: "no-match" },
					`${label}: authorizes nothing`,
				);
				assert.deepEqual(
					await store.listForTarget("replier"),
					{ status: "listed", asks: [] },
					`${label}: owes nothing`,
				);
				await assert.rejects(store.record(ask(`new-${label}`)), retired);
				await assert.rejects(store.clearReply(routeOf("open")), retired);
			}
			assert.deepEqual(
				await upgraded.matchesReply(routeOf("open")),
				{ status: "match" },
				"the moved route is untouched",
			);
			assert.deepEqual(await upgraded.record(ask("after")), { status: "recorded" }, "upgraded brokers keep working");
		},
	);

	run(
		`${backend.name}: a 0.10.31 broker can no longer take, renew or release a lease once an upgraded broker opened the database`,
		async () => {
			const { options } = await openScope(backend);
			const membership = (brokerId: string): BrokerMembershipSubject => ({
				kind: "broker",
				brokerId,
				nodeId: "node",
				startedAt: 1_700_000_000_000,
			});
			const before = await legacyLeases.openSqlBrokerLeaseStore(await options());
			const held = await before.acquire(membership("legacy-broker"), "legacy-broker", 30_000);
			assert.equal(held.status, "acquired");

			const upgraded = await openSqlBrokerLeaseStore(await options());
			const late = await legacyLeases.openSqlBrokerLeaseStore(await options());
			if (held.status !== "acquired") return;
			await assert.rejects(before.renew(held.lease), retired, "running across the upgrade: no renewal");
			await assert.rejects(before.release(held.lease), retired, "nor a release");
			await assert.rejects(
				late.acquire(membership("late-broker"), "late-broker", 30_000),
				retired,
				"started later: no lease",
			);
			// An upgraded broker takes the earlier release's lease over once it is stale, and works as before.
			const taken = await upgraded.acquire(membership("legacy-broker"), "upgraded-broker", -1);
			assert.equal(taken.status, "acquired");
			if (taken.status !== "acquired") return;
			assert.deepEqual(await upgraded.renew(taken.lease), { status: "renewed" });
			assert.deepEqual(await upgraded.release(taken.lease), { status: "released" });
		},
	);

	run(
		`${backend.name}: a 0.10.31 broker can no longer enqueue, claim or settle outbox rows once an upgraded broker opened the database`,
		async () => {
			const { options } = await openScope(backend);
			const before = await legacyOutbox.openSqlOutboxStore(await options());
			const msg = (id: string) => ({
				targetIdentity: "target-a",
				originBrokerId: "legacy-broker",
				digest: id,
				frame: {
					type: "message" as const,
					from: {
						id: "replier",
						name: "replier",
						cwd: "/work",
						model: "m",
						pid: 4242,
						startedAt: 1,
						lastActivity: 1,
					},
					message: { id, timestamp: 1, content: { text: id } },
				},
			});
			const legacyQueued = await before.enqueue(msg("legacy-queued"));
			assert.equal(legacyQueued.status, "inserted");
			const legacyClaimed = await before.claim({
				claimantId: "legacy-broker",
				targetIdentity: "target-a",
				staleAfterMs: 30_000,
			});
			assert.ok(legacyClaimed.status === "claimed" && legacyClaimed.rows.length === 1);
			const heldClaim = legacyClaimed.rows[0]!.claim;

			const upgraded = await openSqlOutboxStore(await options());
			const late = await legacyOutbox.openSqlOutboxStore(await options());

			// Running across cutover and started later: enqueue, claim, renew, release, markDelivered are all refused.
			await assert.rejects(before.enqueue(msg("old-after-1")), retired, "running across cutover: no enqueue");
			await assert.rejects(late.enqueue(msg("old-after-2")), retired, "started later: no enqueue");
			await assert.rejects(before.renewClaim(heldClaim), retired, "running across cutover: no renew");
			await assert.rejects(before.releaseClaim(heldClaim), retired, "running across cutover: no release");
			await assert.rejects(before.markDelivered(heldClaim), retired, "running across cutover: no settle");
			// Upgraded broker enqueues a fresh row (write_mark = 1); 0.10.31 broker still cannot claim it.
			const fresh = await upgraded.enqueue({ ...msg("upgraded-msg"), targetIdentity: "target-b" });
			assert.equal(fresh.status, "inserted");
			await assert.rejects(
				before.claim({ claimantId: "legacy-broker", targetIdentity: "target-b", staleAfterMs: 30_000 }),
				retired,
				"running across cutover: cannot claim upgraded row",
			);
			await assert.rejects(
				late.claim({ claimantId: "late-broker", targetIdentity: "target-b", staleAfterMs: 30_000 }),
				retired,
				"started later: cannot claim upgraded row",
			);
			const untouched = await upgraded.read("upgraded-msg");
			assert.ok(untouched.status === "found" && untouched.row.state === "queued");

			// Upgraded broker takes over the stale pre-cutover row and delivers both rows cleanly.
			const takenLegacy = await upgraded.claim({
				claimantId: "upgraded-broker",
				targetIdentity: "target-a",
				staleAfterMs: -1,
			});
			assert.ok(takenLegacy.status === "claimed" && takenLegacy.rows.length === 1);
			assert.equal((await upgraded.markDelivered(takenLegacy.rows[0]!.claim)).status, "delivered");
			const takenFresh = await upgraded.claim({
				claimantId: "upgraded-broker",
				targetIdentity: "target-b",
				staleAfterMs: 30_000,
			});
			assert.ok(takenFresh.status === "claimed" && takenFresh.rows.length === 1);
			assert.equal((await upgraded.renewClaim(takenFresh.rows[0]!.claim)).status, "renewed");
			assert.equal((await upgraded.markDelivered(takenFresh.rows[0]!.claim)).status, "delivered");
		},
	);

	run(
		`${backend.name}: replies a 0.10.31 broker still has keep its asks, one answer each, and an ask it answered stays answered`,
		async () => {
			const { options } = await openScope(backend);
			const before = await legacy.openSqlPendingAskStore(await options());
			const outbox = await legacyOutbox.openSqlOutboxStore(await options());
			const known = await openSqlKnownSessionStore(await options());
			// The asker's address, as its broker recorded it; another session's address, which a reply may also go to.
			await known.record({
				targetIdentity: "asker-identity",
				intercomSessionId: "asker",
				group: "g",
				groups: ["g"],
			});
			await known.record({
				targetIdentity: "other-identity",
				intercomSessionId: "other",
				group: "g",
				groups: ["g"],
			});
			const queueReply = async (id: string, askId: string, targetIdentity = "asker-identity") => {
				const queued = await outbox.enqueue({
					targetIdentity,
					originBrokerId: "legacy-broker",
					digest: id,
					frame: {
						type: "message",
						from: {
							id: "replier",
							name: "replier",
							cwd: "/work",
							model: "m",
							pid: 4242,
							startedAt: 1,
							lastActivity: 1,
						},
						message: { id, timestamp: 1, replyTo: askId, content: { text: id } },
					},
				});
				assert.equal(queued.status, "inserted");
				return queued.status === "inserted" ? queued.row.sequence : 0;
			};
			// Queued, then marked answered; queued, marked not yet; answered with nothing left; queued to another session
			// first, then to the asker; and one a 0.10.31 broker already took for delivery.
			await before.record(ask("marked"));
			const marked = await queueReply("reply-marked", "marked");
			await before.markReplied(routeOf("marked"));
			await before.record(ask("unmarked"));
			const first = await queueReply("reply-first", "unmarked");
			await queueReply("reply-second", "unmarked");
			await before.record(ask("answered"));
			await before.markReplied(routeOf("answered"));
			await before.record(ask("misaddressed"));
			await queueReply("reply-to-other", "misaddressed", "other-identity");
			const right = await queueReply("reply-to-asker", "misaddressed");
			const legacyHost = await legacyOutbox.openSqlOutboxStore(await options());
			const otherOutbox = { targetIdentity: "taken-identity" };
			await known.record({
				targetIdentity: otherOutbox.targetIdentity,
				intercomSessionId: "taker",
				group: "g",
				groups: ["g"],
			});
			const takenAsk = { senderSessionId: "taker", targetSessionId: "replier", messageId: "taken" };
			await before.record(takenAsk);
			const taken = await outbox.enqueue({
				targetIdentity: otherOutbox.targetIdentity,
				originBrokerId: "legacy-broker",
				digest: "reply-taken",
				frame: {
					type: "message",
					from: {
						id: "replier",
						name: "replier",
						cwd: "/work",
						model: "m",
						pid: 4242,
						startedAt: 1,
						lastActivity: 1,
					},
					message: { id: "reply-taken", timestamp: 1, replyTo: "taken", content: { text: "taken" } },
				},
			});
			assert.equal(taken.status, "inserted");
			const claimed = await legacyHost.claim({
				claimantId: "legacy-broker",
				targetIdentity: otherOutbox.targetIdentity,
				staleAfterMs: 30_000,
			});
			assert.equal(claimed.status, "claimed");

			const upgraded = await openSqlPendingAskStore(await options());
			assert.deepEqual(await upgraded.heldClaim(routeOf("marked")), { sequence: marked, replyId: "reply-marked" });
			assert.deepEqual(
				await upgraded.heldClaim(routeOf("unmarked")),
				{ sequence: first, replyId: "reply-first" },
				"the earliest queued reply holds it; the other is refused as a second answer",
			);
			assert.deepEqual(await upgraded.matchesReply(routeOf("unmarked")), { status: "claimed" });
			assert.deepEqual(
				await upgraded.heldClaim(routeOf("misaddressed")),
				{ sequence: right, replyId: "reply-to-asker" },
				"a reply to another session never takes the asker's route",
			);
			const takenRoute = { replySenderSessionId: "replier", replyTargetSessionId: "taker", replyTo: "taken" };
			assert.deepEqual(
				await upgraded.heldClaim(takenRoute),
				{ sequence: taken.status === "inserted" ? taken.row.sequence : 0, replyId: "reply-taken" },
				"a reply already taken for delivery holds its route",
			);
			assert.deepEqual(
				await upgraded.reopenClaim({
					route: takenRoute,
					sequence: taken.status === "inserted" ? taken.row.sequence : 0,
					replyId: "reply-taken",
				}),
				{ status: "no-match" },
				"as handed over: it may already be written, so it never opens again",
			);
			assert.deepEqual(await upgraded.matchesReply(routeOf("answered")), { status: "no-match" });
			assert.equal(await upgraded.isSettled(routeOf("answered")), true, "answered with no reply left: settled");
			assert.deepEqual(
				await upgraded.record(ask("answered")),
				{ status: "settled" },
				"and never recorded open again",
			);
		},
	);

	run(
		`${backend.name}: an ask whose 0.10.31 replies cannot all be told the asker's, or two of which were taken for delivery, stays held by that release`,
		async () => {
			const { options } = await openScope(backend);
			const before = await legacy.openSqlPendingAskStore(await options());
			const outbox = await legacyOutbox.openSqlOutboxStore(await options());
			const known = await openSqlKnownSessionStore(await options());
			await known.record({
				targetIdentity: "asker-identity",
				intercomSessionId: "asker",
				group: "g",
				groups: ["g"],
			});
			const queueReply = async (id: string, askId: string, targetIdentity: string) => {
				const queued = await outbox.enqueue({
					targetIdentity,
					originBrokerId: "legacy-broker",
					digest: id,
					frame: {
						type: "message",
						from: {
							id: "replier",
							name: "replier",
							cwd: "/work",
							model: "m",
							pid: 4242,
							startedAt: 1,
							lastActivity: 1,
						},
						message: { id, timestamp: 1, replyTo: askId, content: { text: id } },
					},
				});
				assert.equal(queued.status, "inserted");
			};
			// Two replies to one ask, both taken for delivery by a broker of that release.
			await before.record(ask("twice"));
			await queueReply("reply-one", "twice", "asker-identity");
			await queueReply("reply-two", "twice", "asker-identity");
			assert.equal(
				(
					await outbox.claim({
						claimantId: "legacy-broker",
						targetIdentity: "asker-identity",
						staleAfterMs: 30_000,
					})
				).status,
				"claimed",
			);
			// A reply to an asker whose address no record names.
			await before.record({ senderSessionId: "stranger", targetSessionId: "replier", messageId: "unknown" });
			await queueReply("reply-unknown", "unknown", "stranger-identity");

			const upgraded = await openSqlPendingAskStore(await options());
			const heldRoutes = [
				routeOf("twice"),
				{ replySenderSessionId: "replier", replyTargetSessionId: "stranger", replyTo: "unknown" },
			];
			for (const route of heldRoutes) {
				assert.deepEqual(await upgraded.matchesReply(route), { status: "claimed" }, "no upgraded reply answers it");
				assert.equal(await upgraded.heldClaim(route), undefined, "and none of those replies is handed over again");
				assert.equal(await upgraded.isSettled(route), false);
			}
			// Before the outbox claim staleness bound elapses since cutover, held routes stay held.
			assert.deepEqual(await upgraded.settleTerminalClaims!(), { status: "settled", settled: 0, reopened: 0 });
			for (const route of heldRoutes) {
				assert.deepEqual(await upgraded.matchesReply(route), { status: "claimed" });
				assert.equal(await upgraded.isSettled(route), false);
			}
			// Once the staleness bound has passed since cutover, no earlier-release consumer can renew a claim;
			// the terminal sweep closes each held route with a tombstone so new replies get a final refusal.
			const admin = await options();
			await admin.database.run(
				`UPDATE ${admin.prefix}intercom_reply_routes SET held_at = held_at - ? WHERE replied = 1`,
				OUTBOX_CLAIM_STALE_AFTER_MS + 1_000,
			);
			assert.deepEqual(await upgraded.settleTerminalClaims!(), { status: "settled", settled: 2, reopened: 0 });
			for (const route of heldRoutes) {
				assert.deepEqual(await upgraded.matchesReply(route), { status: "no-match" });
				assert.equal(await upgraded.isSettled(route), true);
			}
			assert.deepEqual(await upgraded.record(ask("twice")), { status: "settled" });
		},
	);

	run(
		`${backend.name}: a 0.10.31 reply already delivered answers its ask, and one that failed after it was taken leaves the ask to that release`,
		async () => {
			const { options } = await openScope(backend);
			const before = await legacy.openSqlPendingAskStore(await options());
			const outbox = await legacyOutbox.openSqlOutboxStore(await options());
			const known = await openSqlKnownSessionStore(await options());
			await known.record({
				targetIdentity: "asker-identity",
				intercomSessionId: "asker",
				group: "g",
				groups: ["g"],
			});
			const queueReply = async (id: string, askId: string) => {
				const queued = await outbox.enqueue({
					targetIdentity: "asker-identity",
					originBrokerId: "legacy-broker",
					digest: id,
					frame: {
						type: "message",
						from: {
							id: "replier",
							name: "replier",
							cwd: "/work",
							model: "m",
							pid: 4242,
							startedAt: 1,
							lastActivity: 1,
						},
						message: { id, timestamp: 1, replyTo: askId, content: { text: id } },
					},
				});
				assert.equal(queued.status, "inserted");
			};
			const takeAll = async () => {
				const claimed = await outbox.claim({
					claimantId: "legacy-broker",
					targetIdentity: "asker-identity",
					staleAfterMs: 30_000,
				});
				assert.equal(claimed.status, "claimed");
				return claimed.status === "claimed" ? claimed.rows : [];
			};
			// Delivered, and the broker stopped before it cleared the route: the route still reads unanswered.
			await before.record(ask("delivered"));
			await queueReply("reply-delivered", "delivered");
			for (const { claim } of await takeAll()) assert.equal((await outbox.markDelivered(claim)).status, "delivered");
			// Failed after it was taken: it may have been written before it failed.
			await before.record(ask("failed"));
			await queueReply("reply-failed", "failed");
			for (const { claim } of await takeAll())
				assert.equal((await outbox.markFailed(claim, "refused")).status, "failed");
			// A fresh reply queued after it: it must not answer an ask a taken reply may have answered.
			await queueReply("reply-after-failure", "failed");

			const upgraded = await openSqlPendingAskStore(await options());
			assert.equal(await upgraded.isSettled(routeOf("delivered")), true, "answered: settled");
			assert.deepEqual(await upgraded.matchesReply(routeOf("delivered")), { status: "no-match" });
			assert.deepEqual(
				await upgraded.matchesReply(routeOf("failed")),
				{ status: "claimed" },
				"left to that release",
			);
			assert.equal(await upgraded.heldClaim(routeOf("failed")), undefined, "and no later reply takes it");
		},
	);

	run(
		`${backend.name}: an existing intercom_reply_routes table without held_at upgrades cleanly, supports advanceGeneration, and settles pre-existing held rows`,
		async () => {
			const { options } = await openScope(backend);
			const seed = await options();
			const { types, nowMs } = dialectOf(seed.database);
			const routes = `${seed.prefix}intercom_reply_routes`;
			const settled = `${seed.prefix}intercom_reply_settled`;
			const ledger = storageMigrationTable(seed.prefix);
			// Seed the exact #8011 schema (without `held_at`) and stamp its schema domains as current.
			await seed.database.exec(`
				CREATE TABLE ${routes}(
					"order" ${types.serialKey},
					sender_session_id TEXT NOT NULL,
					target_session_id TEXT NOT NULL,
					message_id TEXT NOT NULL,
					park_owner TEXT,
					park_key TEXT,
					replied ${types.int},
					reply_id TEXT,
					ended_at ${types.int},
					UNIQUE(sender_session_id, target_session_id, message_id)
				);
				CREATE TABLE ${settled}(
					sender_session_id TEXT NOT NULL,
					target_session_id TEXT NOT NULL,
					message_id TEXT NOT NULL,
					settled_at ${types.int} NOT NULL,
					PRIMARY KEY(sender_session_id, target_session_id, message_id)
				);
				CREATE TABLE IF NOT EXISTS ${ledger}(
					domain TEXT NOT NULL,
					version ${types.int} NOT NULL,
					applied_at ${types.int} NOT NULL,
					PRIMARY KEY (domain, version)
				);
			`);
			for (const domain of ["intercom-reply-routes", "intercom-reply-routes-cutover"]) {
				await seed.database.run(
					`INSERT INTO ${ledger}(domain, version, applied_at) VALUES (?, 1, ${nowMs}) ON CONFLICT DO NOTHING`,
					domain,
				);
			}
			await seed.database.run(
				`INSERT INTO ${routes}(sender_session_id, target_session_id, message_id, replied, reply_id) VALUES (?, ?, ?, 1, NULL)`,
				"asker",
				"replier",
				"preexisting-held",
			);
			await seed.database.run(
				`INSERT INTO ${routes}(sender_session_id, target_session_id, message_id) VALUES (?, ?, ?)`,
				"asker",
				"replier",
				"preexisting-open",
			);

			const store = await openSqlPendingAskStore(await options());
			const bumped = await store.record(ask("preexisting-open"), { advanceGeneration: true });
			assert.equal(bumped.status, "duplicate");
			assert.equal(typeof bumped.order, "number");
			assert.deepEqual(await store.matchesReply(routeOf("preexisting-held")), { status: "claimed" });
			// Pre-existing held rows have no prior `held_at`: first sweep conservatively stamps `held_at` and keeps them
			// held for the full staleness window, then settles them once that bound elapses.
			assert.deepEqual(await store.settleTerminalClaims!(), { status: "settled", settled: 0, reopened: 0 });
			assert.deepEqual(await store.matchesReply(routeOf("preexisting-held")), { status: "claimed" });
			assert.equal(await store.isSettled(routeOf("preexisting-held")), false);
			await seed.database.run(
				`UPDATE ${routes} SET held_at = held_at - ? WHERE message_id = ?`,
				OUTBOX_CLAIM_STALE_AFTER_MS + 1_000,
				"preexisting-held",
			);
			assert.deepEqual(await store.settleTerminalClaims!(), { status: "settled", settled: 1, reopened: 0 });
			assert.deepEqual(await store.matchesReply(routeOf("preexisting-held")), { status: "no-match" });
			assert.equal(await store.isSettled(routeOf("preexisting-held")), true);
			assert.deepEqual(await store.matchesReply(routeOf("preexisting-open")), { status: "match" });
		},
	);
}

/** The error a write of a retired route ends in, as the store reports it or as its cause, which a broker logs. */
function retired(error: unknown): boolean {
	for (let cause = error; cause instanceof Error; cause = cause.cause) {
		if (cause.message.includes(RETIRED_ROUTES_MESSAGE)) return true;
	}
	return false;
}
