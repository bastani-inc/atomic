import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const MIB = 1024 * 1024;

let root: string;

beforeEach(() => {
	root = makeTempDirectory("legacy-sweep-reclaimable-");
});

afterEach(() => {
	removeTempDirectory(root);
});

/** A SQLite session store at `path` holding `blobs` snapshot blobs written two hours ago by an older version. */
async function storeWithOldBlobs(
	path: string,
	blobs: number,
): Promise<{ database: SqliteDatabase; store: SqlSessionStore }> {
	const database = await openNodeSqliteDatabase(path);
	const store = await SqlSessionStore.open(database);
	if (blobs > 0) {
		await database.exec(
			"CREATE TABLE snapshot_blobs (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL) STRICT",
		);
		const twoHoursAgo = Math.floor(Date.now() / 1000) - 7200;
		for (let blob = 0; blob < blobs; blob += 1)
			await database.run(
				"INSERT INTO snapshot_blobs VALUES (?, ?, ?, ?)",
				blob.toString(16).padStart(64, "0"),
				MIB,
				new Uint8Array(MIB),
				twoHoursAgo,
			);
	}
	return { database, store };
}

describe("what a background pass over old snapshot data says about the free space it leaves", () => {
	test("a pass that deleted blobs, though more remain, says how much space and where", async () => {
		const path = join(root, "sessions.sqlite");
		const { database, store } = await storeWithOldBlobs(path, 8);
		try {
			const result = await store.sweepLegacyBackground!({ maxBlobsPerPass: 3 });
			assert.equal(result.deletedBlobs, 3);
			assert.notEqual(result.done, true);
			assert.equal(result.storeLocation, path);
			assert.ok((result.reclaimableBytes ?? 0) >= 3 * MIB, String(result.reclaimableBytes));
		} finally {
			await store.close();
			await database.close();
		}
	});

	test("a pass that finds nothing old left says so too, with the space there is", async () => {
		const path = join(root, "sessions.sqlite");
		const { database, store } = await storeWithOldBlobs(path, 0);
		try {
			const result = await store.sweepLegacyBackground!({});
			assert.deepEqual([result.deletedBlobs, result.done], [0, true]);
			assert.equal(result.storeLocation, path);
			assert.equal(typeof result.reclaimableBytes, "number");
		} finally {
			await store.close();
			await database.close();
		}
	});

	test("a pass that neither deleted nor finished says nothing about space", async () => {
		const path = join(root, "sessions.sqlite");
		const { database, store } = await storeWithOldBlobs(path, 2);
		try {
			// The blobs are younger than the grace period, so none may go yet.
			const result = await store.sweepLegacyBackground!({ graceSeconds: 10_000 });
			assert.equal(result.deletedBlobs, 0);
			assert.notEqual(result.done, true);
			assert.deepEqual([result.reclaimableBytes, result.storeLocation], [undefined, undefined]);
		} finally {
			await store.close();
			await database.close();
		}
	});
});
