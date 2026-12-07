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
/** How long a write that waits is watched still waiting. */
const STILL_WAITING_MS = 500;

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

describe.skipIf(postgresSkipReason !== undefined)("a write to the whole PostgreSQL session store", () => {
	test("detaching a parent's forks waits while a writer of one session holds its share of the store", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			const holder = client(scope);
			await holder.connect();
			try {
				await parentWithForks(store);
				await holder.query("BEGIN");
				// The store's transactions run in its schema, which the lock key names.
				await holder.query(`SET LOCAL search_path TO "${STORE_SCHEMA}"`);
				await holder.query(`SELECT pg_advisory_xact_lock_shared(${STORE_WIDE_LOCK})`);

				const detaching = store.detachForks("p");
				assert.equal(await settlesWithin(detaching, STILL_WAITING_MS), false, "the detach waits for the writer");
				await holder.query("COMMIT");
				const report = await detaching;
				assert.deepEqual([...report.detached, ...report.reparented].sort(), ["f1", "f2"]);
			} finally {
				await holder.query("ROLLBACK").catch(() => {});
				await holder.end();
				await store.close().catch(() => {});
			}
		});
	});
});
