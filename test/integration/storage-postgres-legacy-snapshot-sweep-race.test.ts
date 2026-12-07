/**
 * On PostgreSQL another process can replace an old snapshot entry, as its own clearing of the session does, between a
 * background pass reading the entry and replacing it. The pass then replaces nothing there, counts no session as
 * cleared, counts that entry as left in place, and leaves its walk unfinished, so a later walk looks at that session
 * again before old blobs may go.
 */
import assert from "node:assert/strict";
import pg from "pg";
import { describe, test } from "vitest";
import { sweepLegacySnapshotsBackgroundInSql } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import { createLegacySqlSweepAdapter } from "../../packages/coding-agent/src/core/snapshots/legacy-sql-adapter.js";
import type { SqliteRow } from "../../packages/coding-agent/src/core/storage/database.js";
import {
	HOUR_MS,
	iso,
	LegacyStoreFixture,
	legacySnapshot,
	message,
	tombstone,
} from "../helpers/legacy-snapshot-fixture.js";
import {
	type PostgresScope,
	postgresSkipReason,
	postgresTestPassword,
	withPostgresDatabase,
} from "../helpers/postgres-database.js";

const T = "2026-11-01T00:00:00.000Z";
/** How long PostgreSQL is watched for the pass to start waiting on the other process's row lock. */
const WAIT_SEEN_WITHIN_MS = 15_000;

function client(scope: PostgresScope): pg.Client {
	const url = new URL(scope.url);
	if (postgresTestPassword !== undefined) url.password = postgresTestPassword;
	return new pg.Client({ connectionString: url.href });
}

/** Whether a statement of another backend waits behind backend `holderPid`, polled until `ms` passes. */
async function waitingBehind(observer: pg.Client, holderPid: number, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	for (;;) {
		const { rows } = await observer.query<{ waiting: string }>(
			"SELECT count(*) AS waiting FROM pg_locks WHERE NOT granted AND $1::int = ANY (pg_blocking_pids(pid))",
			[holderPid],
		);
		if (Number(rows[0]?.waiting) > 0) return true;
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

/** Session `id`: a message and `old` old snapshot entries after it. */
async function seed(store: LegacyStoreFixture, id: string, old = 1): Promise<void> {
	await store.session(id, iso(Date.now() - 72 * HOUR_MS));
	await store.entry(id, 1, message(`${id}-m1`, null, T));
	for (let seq = 2; seq < old + 2; seq += 1) {
		await store.entry(id, seq, legacySnapshot(`${id}-w${seq}`, seq === 2 ? `${id}-m1` : `${id}-w${seq - 1}`, T));
	}
}

/**
 * Runs `work` while another backend holds its own replacement of session `raced`'s entry at seq 2, uncommitted; commits
 * it once PostgreSQL shows `work` waiting behind it, and returns what `work` returned and the entry it wrote.
 */
async function racing<T>(
	scope: PostgresScope,
	store: LegacyStoreFixture,
	work: () => Promise<T>,
): Promise<{ readonly result: T; readonly replaced: string }> {
	const schema = (await store.db.get<SqliteRow & { name: string }>("SELECT current_schema() AS name"))!.name;
	const other = client(scope);
	const observer = client(scope);
	await other.connect();
	await observer.connect();
	try {
		await other.query("BEGIN");
		await other.query(`SET LOCAL search_path TO "${schema}"`);
		const replaced = JSON.stringify(tombstone("raced-w2", "raced-m1", T));
		await other.query(`UPDATE ${store.table("entries")} SET entry_json = $1 WHERE session_id = 'raced' AND seq = 2`, [
			replaced,
		]);
		const { rows } = await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

		const working = work();
		working.catch(() => {});
		assert.equal(
			await waitingBehind(observer, rows[0]!.pid, WAIT_SEEN_WITHIN_MS),
			true,
			"the sweep never waited to replace the entry the other process holds",
		);
		await other.query("COMMIT");
		return { result: await working, replaced };
	} finally {
		await other.query("ROLLBACK").catch(() => {});
		await other.end();
		await observer.end();
	}
}

/** A store with the old schema under its own prefix, and its sweep adapter. */
async function openRacedStore(scope: PostgresScope) {
	const store = await LegacyStoreFixture.create(await scope.open(), { prefix: "r_" });
	return { store, adapter: createLegacySqlSweepAdapter(store.db, { prefix: "r_" }) };
}

// PostgreSQL measures the quiet window on the server's clock: with none, a session is quiet once a later look finds it
// unchanged.
const QUIET_AT_THE_NEXT_LOOK = { quietWindowMs: 0, pauseFactor: 0 } as const;

describe.skipIf(postgresSkipReason !== undefined)("PostgreSQL: a background pass over pre-0.11 snapshot data", () => {
	for (const beside of [false, true]) {
		test(`that finds an old entry replaced by another process after reading it leaves its walk unfinished${
			beside ? ", beside a session it sees for the first time" : ""
		}`, async () => {
			await withPostgresDatabase(async (scope) => {
				const { store, adapter } = await openRacedStore(scope);
				const pass = () => sweepLegacySnapshotsBackgroundInSql(adapter, QUIET_AT_THE_NEXT_LOOK);
				await seed(store, "raced");
				await pass();
				// A session first seen by the next pass, so that pass leaves its old entry in place too.
				if (beside) await seed(store, "fresh");

				const { result, replaced } = await racing(scope, store, pass);

				assert.deepEqual([result.tombstonedEntries, result.sessionsTouched, result.done], [0, 0, false]);
				assert.deepEqual(await store.entryAt("raced", 2), JSON.parse(replaced));
			});
		}, 90_000);
	}

	test("counts as left in place exactly the entries another process replaced after its page read them", async () => {
		await withPostgresDatabase(async (scope) => {
			const { store, adapter } = await openRacedStore(scope);
			await seed(store, "raced", 2);
			await sweepLegacySnapshotsBackgroundInSql(adapter, QUIET_AT_THE_NEXT_LOOK);

			const { result: page } = await racing(scope, store, () =>
				adapter.scanCyclePage({
					pageSize: 64,
					quietWindowSeconds: 0,
					nowMs: Date.now(),
					lookIntervalMs: 0,
					maxEntries: 32,
				}),
			);

			assert.deepEqual([page.tombstonedEntries, page.skippedEntries], [1, 1]);
		});
	}, 90_000);
});
