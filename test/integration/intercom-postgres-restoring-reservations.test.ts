import assert from "node:assert/strict";
import { test } from "vitest";
import { releasedReservationKey } from "../../packages/intercom/broker/released-children.js";
import { openSqlRestoringReservationStore } from "../../packages/intercom/broker/sql-restoring-reservation-store.js";
import { postgresSkipReason, withPostgresDatabase } from "../helpers/postgres-database.js";
import { countRoundTrips } from "../helpers/postgres-round-trips.js";

const base = {
	ownerSessionId: "owner-a",
	ownerBrokerId: "broker-a",
	childName: "child",
	childTarget: "child",
	aliases: [],
	group: "crew",
	dormant: false,
	wake: true,
};

const postgresTest = test.skipIf(postgresSkipReason !== undefined);

postgresTest("concurrent brokers reserve, wake and consume a released child only once per epoch (#7023)", async () => {
	await withPostgresDatabase(async (scope) => {
		const first = await openSqlRestoringReservationStore({ database: await scope.open(), prefix: "" });
		const second = await openSqlRestoringReservationStore({ database: await scope.open(), prefix: "" });
		const reservationKey = releasedReservationKey(base.childTarget);
		const requests = [
			{ ...base, reservationKey },
			{ ...base, reservationKey, ownerBrokerId: "broker-b", ownerSessionId: "owner-b" },
		] as const;
		const outcomes = await Promise.all([first.reserve(requests[0]), second.reserve(requests[1])]);
		const [winner, loser] = outcomes[0].status === "reserved" ? outcomes : [outcomes[1], outcomes[0]];
		assert.equal(winner?.status, "reserved");
		assert.deepEqual(loser, { status: "not-owner", ownerSessionId: winner.lease.ownerSessionId });
		const winnerRequest = requests.find((request) => request.ownerSessionId === winner.lease.ownerSessionId)!;
		const loserRequest = requests.find((request) => request.ownerSessionId !== winner.lease.ownerSessionId)!;
		const claim = { fencingToken: winner.lease.fencingToken, wakeGeneration: 0, messageId: "wake-child" };
		assert.deepEqual(
			(await Promise.all([first.requestWake(reservationKey, claim), second.requestWake(reservationKey, claim)]))
				.map(({ status }) => status)
				.sort(),
			["not-wakeable", "requested"],
		);
		const wakes = await Promise.all([
			first.takeWakeRequests(winnerRequest.ownerBrokerId),
			second.takeWakeRequests(winnerRequest.ownerBrokerId),
		]);
		assert.deepEqual(
			wakes.map(({ status }) => status),
			["taken", "taken"],
		);
		assert.deepEqual(
			wakes
				.flatMap((wake) => (wake.status === "taken" ? wake.requests : []))
				.map(({ reservationKey, ownerSessionId, childName }) => ({ reservationKey, ownerSessionId, childName })),
			[{ reservationKey, ownerSessionId: winnerRequest.ownerSessionId, childName: base.childName }],
		);
		assert.deepEqual(await second.requestWake(reservationKey, claim), { status: "not-wakeable" });

		const registration = {
			childTarget: base.childTarget,
			groups: [base.group],
			authorizedBy: winnerRequest.ownerSessionId,
		};
		const consumed = await Promise.all([
			first.consume(reservationKey, registration),
			second.consume(reservationKey, registration),
		]);
		assert.deepEqual(
			consumed.map(({ status }) => status),
			["consumed", "consumed"],
		);
		assert.deepEqual(
			consumed.flatMap((result) => (result.status === "consumed" ? result.reservationKeys : [])),
			[reservationKey],
		);
		assert.deepEqual(await first.read(reservationKey), { status: "ended", end: { outcome: "consumed" } });
		const replaced = await second.reserve(loserRequest);
		assert.equal(replaced.status, "reserved");
		assert.ok(replaced.lease.fencingToken > winner.lease.fencingToken);
		assert.deepEqual(await first.release(winner.lease), {
			status: "stale",
			currentFencingToken: replaced.lease.fencingToken,
		});
		assert.deepEqual(await first.requestWake(reservationKey, claim), { status: "not-wakeable" });
	});
});

postgresTest(
	"superseding, taking wakes and consuming a batch cost bounded round trips in reservation order (#7023)",
	async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await openSqlRestoringReservationStore({ database: await scope.open(), prefix: "" });
			const rows = Array.from({ length: 16 }, (_, i) => ({
				...base,
				reservationKey: `older-${15 - i}`,
				ownerSessionId: `owner-${i}`,
				childName: `child ${i}`,
				aliases: ["shared-alias", `alias-${i}`],
			}));
			const keys = rows.map(({ reservationKey }) => reservationKey);
			const seed = async () => {
				for (const row of rows) assert.equal((await store.reserve(row)).status, "reserved");
				for (const row of rows) assert.equal((await store.reserve({ ...row, dormant: true })).status, "reserved");
			};
			await seed();
			for (const row of rows) assert.deepEqual(await store.requestWake(row.reservationKey), { status: "requested" });
			const trips = countRoundTrips();
			try {
				const taken = await store.takeWakeRequests(base.ownerBrokerId);
				assert.equal(taken.status, "taken");
				assert.deepEqual(
					taken.status === "taken"
						? taken.requests.map(({ reservationKey, ownerSessionId, childName }) => ({
								reservationKey,
								ownerSessionId,
								childName,
							}))
						: [],
					rows.map(({ reservationKey, ownerSessionId, childName }) => ({
						reservationKey,
						ownerSessionId,
						childName,
					})),
				);
				assert.ok(trips.take() <= 3, "wake takes at most three round trips regardless of batch size");
				assert.deepEqual(await store.takeWakeRequests(base.ownerBrokerId), { status: "taken", requests: [] });

				trips.take();
				const replacement = "replacement";
				const reserved = await store.reserve({
					...base,
					reservationKey: replacement,
					aliases: ["shared-alias", "new-alias"],
				});
				assert.equal(reserved.status, "reserved");
				assert.deepEqual(reserved.superseded, keys);
				assert.ok(trips.take() <= 8, "supersession takes at most eight round trips regardless of batch size");
				const read = await store.read(replacement);
				assert.equal(read.status, "active");
				assert.deepEqual(read.reservation.targets, [
					base.childTarget,
					"shared-alias",
					...rows.map((_, i) => `alias-${i}`),
					"new-alias",
				]);
				for (const key of keys)
					assert.deepEqual(await store.read(key), {
						status: "ended",
						end: { outcome: "superseded", by: replacement },
					});

				await seed();
				trips.take();
				assert.deepEqual(
					await store.consume("unrelated", { childTarget: base.childTarget, groups: [base.group] }),
					{
						status: "consumed",
						reservationKeys: keys,
					},
				);
				assert.ok(trips.take() <= 4, "consumption takes at most four round trips regardless of batch size");
				assert.equal((await store.read(replacement)).status, "active");
				for (const key of keys)
					assert.deepEqual(await store.read(key), { status: "ended", end: { outcome: "consumed" } });
			} finally {
				trips.restore();
			}
		});
	},
);
