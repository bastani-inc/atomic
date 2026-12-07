/**
 * How a PostgreSQL session store's writes take the locks that order them against other writers and against the
 * snapshot cleanup of an Atomic before 0.11.0, which locks the snapshot record epoch of the snapshot blob table while it
 * deletes. The lock keys are the ones those versions share, so they are written out here as they are.
 */
import assert from "node:assert/strict";
import pg from "pg";
import { describe, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import {
	type PostgresScope,
	postgresSkipReason,
	postgresTestPassword,
	withPostgresDatabase,
} from "../helpers/postgres-database.js";

/** The schema a store of a new database keeps its tables in. */
const STORE_SCHEMA = "atomic";
const SCHEMA = "(CASE WHEN current_schema() = 'public' THEN '' ELSE current_schema() || ':' END)";
const EPOCH = "hashtextextended(current_schema() || ':snapshot-record-epoch:' || 'snapshot_blobs', 0)";
const GLOBAL = `hashtextextended(${SCHEMA} || 'atomic', 0)`;
const sessionKey = (id: string) => `hashtextextended(${SCHEMA} || 'session_sessions:${id}', 0)`;
/** Long enough for a write that doesn't wait to finish on a loaded machine. */
const WRITES_IN_MS = 5_000;
/** How long a write that waits is watched still waiting. */
const STILL_WAITING_MS = 500;
const at = "2026-11-01T00:00:00.000Z";

function client(scope: PostgresScope): pg.Client {
	const url = new URL(scope.url);
	if (postgresTestPassword !== undefined) url.password = postgresTestPassword;
	return new pg.Client({ connectionString: url.href });
}

const entry = (id: string, parentId: string | null) =>
	({
		type: "message",
		id,
		parentId,
		timestamp: at,
		message: { role: "user", content: id, timestamp: 1 },
	}) as unknown as SessionEntry;

/** Whether `promise` settles within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const settled = await Promise.race([
		promise.then(
			() => true,
			() => true,
		),
		new Promise<false>((resolve) => {
			timer = setTimeout(() => resolve(false), ms);
		}),
	]);
	clearTimeout(timer);
	return settled;
}

/**
 * Runs `body` with a store holding sessions `s` and `t` (and `old`, with a 0.10.31 snapshot entry), while another
 * connection holds the advisory lock `lock` (an SQL call such as `pg_advisory_xact_lock(KEY)`) in an open transaction;
 * `release` ends that transaction.
 */
async function withHeldLock(
	lock: string,
	body: (store: SqlSessionStore, release: () => Promise<void>) => Promise<void>,
): Promise<void> {
	await withPostgresDatabase(async (scope) => {
		const store = await SqlSessionStore.open(await scope.open());
		try {
			for (const id of ["s", "t"]) {
				await store.create({ id, version: 4, createdAt: at, cwd: "/repo" }, [entry(`${id}1`, null)]);
			}
			await store.create({ id: "old", version: 4, createdAt: at, cwd: "/repo" }, [
				entry("old1", null),
				{
					type: "worktree_snapshot",
					id: "w1",
					parentId: "old1",
					timestamp: at,
					root: "/repo",
				} as unknown as SessionEntry,
			]);
			const holder = client(scope);
			await holder.connect();
			let released = false;
			const release = async () => {
				if (released) return;
				released = true;
				await holder.query("COMMIT");
			};
			try {
				await holder.query("BEGIN");
				// The store's transactions run in its schema, which the lock keys name.
				await holder.query(`SET LOCAL search_path TO "${STORE_SCHEMA}"`);
				await holder.query(`SELECT ${lock}`);
				await body(store, release);
			} finally {
				await release().catch(() => {});
				await holder.end();
			}
		} finally {
			await store.close().catch(() => {});
		}
	});
}

const append = (store: SqlSessionStore, id: string) => store.append(id, [entry(`${id}2`, `${id}1`)], { expectSeq: 1 });

describe.skipIf(postgresSkipReason !== undefined)("the locks a PostgreSQL session write takes", () => {
	test("clearing a session's old snapshot entries waits while the snapshot cleanup of an earlier Atomic holds the snapshot record epoch", async () => {
		await withHeldLock(`pg_advisory_xact_lock(${EPOCH})`, async (store, release) => {
			const clearing = store.sweepLegacySession("old");
			assert.equal(await settlesWithin(clearing, STILL_WAITING_MS), false, "the clearing waits for the cleanup");
			await release();
			assert.equal((await clearing).tombstonedEntries, 1);
		});
	});

	test("waits while the snapshot cleanup of an earlier Atomic holds the snapshot record epoch", async () => {
		await withHeldLock(`pg_advisory_xact_lock(${EPOCH})`, async (store, release) => {
			const write = append(store, "s");
			assert.equal(await settlesWithin(write, STILL_WAITING_MS), false, "the write waits for the cleanup");
			await release();
			assert.deepEqual(await write, { lastSeq: 2 });
		});
	});

	test("a read doesn't wait while the snapshot cleanup of an earlier Atomic holds the snapshot record epoch", async () => {
		await withHeldLock(`pg_advisory_xact_lock(${EPOCH})`, async (store) => {
			assert.equal(await settlesWithin(store.load("s"), WRITES_IN_MS), true);
			// Its first read checks whether forks share history, in a read-only transaction of the store's own.
			assert.equal(await settlesWithin(store.resumeForkDetaches(), WRITES_IN_MS), true);
		});
	});

	test("shares the snapshot record epoch with other writers", async () => {
		await withHeldLock(`pg_advisory_xact_lock_shared(${EPOCH})`, async (store) => {
			assert.equal(await settlesWithin(append(store, "s"), WRITES_IN_MS), true);
		});
	});

	test("shares the store-wide lock with writers of other sessions", async () => {
		await withHeldLock(`pg_advisory_xact_lock_shared(${GLOBAL})`, async (store) => {
			assert.equal(await settlesWithin(append(store, "s"), WRITES_IN_MS), true);
		});
	});

	test("waits while a store-wide writer holds the store", async () => {
		await withHeldLock(`pg_advisory_xact_lock(${GLOBAL})`, async (store, release) => {
			const write = append(store, "s");
			assert.equal(await settlesWithin(write, STILL_WAITING_MS), false);
			await release();
			assert.deepEqual(await write, { lastSeq: 2 });
		});
	});

	test("waits only for another writer of the same session", async () => {
		await withHeldLock(`pg_advisory_xact_lock(${sessionKey("s")})`, async (store, release) => {
			const same = append(store, "s");
			assert.equal(await settlesWithin(append(store, "t"), WRITES_IN_MS), true, "another session writes at once");
			assert.equal(await settlesWithin(same, STILL_WAITING_MS), false, "the same session waits");
			await release();
			assert.deepEqual(await same, { lastSeq: 2 });
		});
	});
});
