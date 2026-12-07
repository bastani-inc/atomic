/**
 * A PostgreSQL session write that references snapshot records runs under the snapshot record epoch, which supplies its
 * own fencing; a caller can't bring another, so a fenced transaction is refused before anything is sent.
 */
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import type {
	SqliteDatabase,
	SqliteTransactionOptions,
} from "../../packages/coding-agent/src/core/storage/database.js";
import { fencedPath } from "../../packages/coding-agent/src/core/storage/fenced-paths.js";
import { snapshotReferenceTransaction } from "../../packages/coding-agent/src/core/storage/session/snapshot-epoch.js";

describe("a snapshot-referencing write on PostgreSQL", () => {
	test("is refused when the caller fences it itself, without starting a transaction", () => {
		let transactions = 0;
		const database = {
			dialect: { name: "postgres" },
			transaction: async () => {
				transactions += 1;
			},
		} as unknown as SqliteDatabase;
		const fenced = {
			concurrency: { kind: "fenced", audit: fencedPath("snapshot-epoch"), queueDomain: null },
		} as SqliteTransactionOptions;

		assert.throws(() => snapshotReferenceTransaction(database, "snapshot_blobs", async () => {}, fenced), {
			message: "Snapshot reference writer must declare its serial domain",
		});
		assert.equal(transactions, 0);
	});
});
