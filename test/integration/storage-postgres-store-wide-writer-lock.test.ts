/**
 * A write to the whole PostgreSQL session store, such as detaching a parent's shared-history forks, holds the
 * store-wide lock alone: it waits while a writer of one session holds its share of that lock, and goes ahead once that
 * writer is done. The lock key is the one Atomic 0.10.31 shares, so it is written out here as it is.
 */
import assert from "node:assert/strict";
import pg from "pg";
import { describe, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { completeSessionForkStream } from "../../packages/coding-agent/src/core/storage/session/branch-fork-source.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import {
	type PostgresScope,
	postgresSkipReason,
	postgresTestPassword,
	withPostgresDatabase,
} from "../helpers/postgres-database.js";

/** The schema a store of a new database keeps its tables in. */
const STORE_SCHEMA = "atomic";
const STORE_WIDE_LOCK =
	"hashtextextended((CASE WHEN current_schema() = 'public' THEN '' ELSE current_schema() || ':' END) || 'atomic', 0)";
/** How long PostgreSQL is watched for the detach to start waiting on the lock. */
const WAIT_SEEN_WITHIN_MS = 15_000;

const header = (id: string) => ({ id, version: 4 as const, cwd: "/work", createdAt: "2026-11-25T00:00:00.000Z" });

function entries(id: string, length: number): SessionEntry[] {
	const out: SessionEntry[] = [];
	for (let index = 0; index < length; index++)
		out.push({
			type: "message",
			id: `${id}-${index}`,
			parentId: out.at(-1)?.id ?? null,
			timestamp: "2026-11-25T00:00:01.000Z",
			message: { role: "user", content: `message ${index}`, timestamp: 1 },
		} as SessionEntry);
	return out;
}

/** Parent `p` and two forks of its whole history, each with an entry of its own. */
async function parentWithForks(store: SqlSessionStore): Promise<void> {
	const made = entries("p", 3);
	await store.create(header("p"), made);
	for (const child of ["f1", "f2"]) {
		const head = await store.readEntrySizes("p", 1, 0);
		await store.createFork(header(child), completeSessionForkStream("p", head.epoch, head.lastSeq), {
			store,
			sessionId: "p",
			epoch: head.epoch,
			hashes: [],
			receipts: new Map(),
		});
		await store.append(child, [{ ...entries(`${child}-own`, 1)[0]!, parentId: made.at(-1)!.id } as SessionEntry], {
			expectSeq: 3,
		});
	}
}

function client(scope: PostgresScope): pg.Client {
	const url = new URL(scope.url);
	if (postgresTestPassword !== undefined) url.password = postgresTestPassword;
	return new pg.Client({ connectionString: url.href });
}

/**
 * Whether a transaction waits for the advisory lock `key` exclusively, blocked by the backend `holderPid`, polled until
 * `ms` passes.
 */
async function exclusiveWaitBehind(observer: pg.Client, key: string, holderPid: number, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	for (;;) {
		// A bigint advisory key shows in pg_locks as its high half (classid) and low half (objid), with objsubid 1.
		const { rows } = await observer.query<{ waiting: string }>(
			`SELECT count(*) AS waiting FROM pg_locks
			WHERE locktype = 'advisory' AND NOT granted AND mode = 'ExclusiveLock' AND objsubid = 1
				AND ((classid::bigint << 32) | objid::bigint) = $1::bigint
				AND $2::int = ANY (pg_blocking_pids(pid))`,
			[key, holderPid],
		);
		if (Number(rows[0]?.waiting) > 0) return true;
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

describe.skipIf(postgresSkipReason !== undefined)("a write to the whole PostgreSQL session store", () => {
	test("detaching a parent's forks waits while a writer of one session holds its share of the store", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			const holder = client(scope);
			const observer = client(scope);
			await holder.connect();
			await observer.connect();
			try {
				await parentWithForks(store);
				await holder.query("BEGIN");
				// The store's transactions run in its schema, which the lock key names.
				await holder.query(`SET LOCAL search_path TO "${STORE_SCHEMA}"`);
				const { rows } = await holder.query<{ key: string; pid: number }>(
					`SELECT ${STORE_WIDE_LOCK}::text AS key, pg_backend_pid() AS pid, pg_advisory_xact_lock_shared(${STORE_WIDE_LOCK})`,
				);
				const { key, pid } = rows[0]!;

				let settled = false;
				const detaching = store.detachForks("p").finally(() => {
					settled = true;
				});
				detaching.catch(() => {});
				assert.equal(
					await exclusiveWaitBehind(observer, key, pid, WAIT_SEEN_WITHIN_MS),
					true,
					"PostgreSQL never had the detach waiting for the store-wide lock",
				);
				assert.equal(settled, false, "the detach finished while the writer held its share of the store");
				await holder.query("COMMIT");
				const report = await detaching;
				assert.deepEqual([...report.detached, ...report.reparented].sort(), ["f1", "f2"]);
			} finally {
				await holder.query("ROLLBACK").catch(() => {});
				await holder.end();
				await observer.end();
				await store.close().catch(() => {});
			}
		});
	});
});
