/**
 * The lease that lets one process at a time catch up a PostgreSQL store's search index, where the writes of different
 * processes run at the same time.
 */
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { dialectOf } from "../../packages/coding-agent/src/core/storage/dialect.js";
import { renderStorageIdentifiers } from "../../packages/coding-agent/src/core/storage/prefix.js";
import { SESSION_SEARCH_TABLES } from "../../packages/coding-agent/src/core/storage/session/session-search-index.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { postgresSkipReason, withPostgresDatabase } from "../helpers/postgres-database.js";
import { sleep } from "../helpers/runtime.js";

const LEASE_MS = 60_000;
const LOCK_WAIT_POLL_MS = 20;
const LOCK_WAIT_LIMIT_MS = 10_000;
const TEST_TIMEOUT_MS = 60_000;

/** Resolves once a statement on the database waits for a row lock, or after {@link LOCK_WAIT_LIMIT_MS}. */
async function someoneWaitsForALock(watcher: SqliteDatabase): Promise<void> {
	const until = performance.now() + LOCK_WAIT_LIMIT_MS;
	while (performance.now() < until) {
		const waiting = await watcher.get<{ waiting: number | string }>(
			"SELECT count(*) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
		);
		if (Number(waiting?.waiting ?? 0) > 0) return;
		await sleep(LOCK_WAIT_POLL_MS);
	}
}

describe.skipIf(postgresSkipReason !== undefined)("the search index catch-up lease on PostgreSQL", () => {
	it(
		"keeps the new holder's pause record when the old holder records a pause while the lease passes",
		async () => {
			await withPostgresDatabase(async ({ open }) => {
				const oldStore = await SqlSessionStore.open(await open());
				const newStore = await SqlSessionStore.open(await open());
				const handoff = await open();
				const watcher = await open();
				try {
					const lease = renderStorageIdentifiers("sessions", SESSION_SEARCH_TABLES, undefined).lease;
					const now = dialectOf(handoff).nowMs;
					const oldIndex = oldStore.searchIndex!;
					assert.equal(await oldIndex.claimBackfill!("old", LEASE_MS), true);
					// Another process takes the lease and records that its catch-up is paused, in a transaction that stays
					// open while the old holder records a pause of its own.
					let commit!: () => void;
					const committing = new Promise<void>((resolve) => {
						commit = resolve;
					});
					let begun!: () => void;
					const inside = new Promise<void>((resolve) => {
						begun = resolve;
					});
					const passing = handoff.transaction(
						async (tx) => {
							await tx.run(
								`UPDATE ${lease} SET holder = 'new', expires_at = ${now} + ? WHERE name = 'backfill'`,
								LEASE_MS,
							);
							await tx.run(
								`INSERT INTO ${lease} (name, holder, expires_at) VALUES ('backfill:paused', 'new', ${now} + ?)
								ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at`,
								LEASE_MS,
							);
							begun();
							await committing;
						},
						{ concurrency: { kind: "serial", domain: "lease-handoff" } },
					);
					await inside;
					const late = oldIndex.markBackfillPaused!("old", true, LEASE_MS);
					await Promise.race([late, someoneWaitsForALock(watcher)]);
					commit();
					await passing;
					await late;
					assert.equal(await newStore.searchIndex!.backfillPaused!(), true, "the new holder's pause stands");
					assert.equal(await oldIndex.claimBackfill!("old", LEASE_MS), false, "the lease is the new holder's");
				} finally {
					await oldStore.close();
					await newStore.close();
				}
			});
		},
		TEST_TIMEOUT_MS,
	);
});
