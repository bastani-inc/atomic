/**
 * The background clearing of an earlier Atomic's snapshot blobs on PostgreSQL, against writers in other connections:
 * a blob an older build pins again after the clearing picked it stays, with its chunks.
 */
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { createLegacySqlSweepAdapter } from "../../packages/coding-agent/src/core/snapshots/legacy-sql-adapter.js";
import type { SqliteDatabase, SqliteExecutor } from "../../packages/coding-agent/src/core/storage/database.js";
import { postgresSkipReason, withPostgresDatabase } from "../helpers/postgres-database.js";

const count = async (db: SqliteDatabase, table: string) =>
	Number((await db.get<{ n: number | string }>(`SELECT COUNT(*) AS n FROM ${table}`))?.n);

/** `database`, with `beforeDelete` run once just before a transaction deletes a snapshot blob row. */
function deletingAfter(database: SqliteDatabase, beforeDelete: (hash: string) => Promise<void>): SqliteDatabase {
	let ran = false;
	const watched = (tx: SqliteExecutor): SqliteExecutor =>
		new Proxy(tx, {
			get(target, property) {
				if (property === "run") {
					return async (sql: string, ...params: unknown[]) => {
						if (!ran && /^DELETE FROM \S*snapshot_blobs WHERE hash = \?/u.test(sql)) {
							ran = true;
							await beforeDelete(String(params[0]));
						}
						return (target.run as (sql: string, ...params: unknown[]) => Promise<unknown>)(sql, ...params);
					};
				}
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	return new Proxy(database, {
		get(target, property) {
			if (property === "transaction") {
				return (body: (tx: SqliteExecutor) => Promise<unknown>, options?: object) =>
					target.transaction((tx) => body(watched(tx)), options);
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe.skipIf(postgresSkipReason !== undefined)(
	"deleting an earlier Atomic's unreferenced snapshot blobs on PostgreSQL",
	() => {
		test("a blob another writer names again after the clearing picked it is kept, with its chunks", async () => {
			await withPostgresDatabase(async (scope) => {
				const db = await scope.open();
				const other = await scope.open();
				await db.exec(`
				CREATE TABLE snapshot_blobs (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BYTEA NOT NULL, created_at BIGINT NOT NULL);
				CREATE TABLE snapshot_blob_chunks (hash TEXT NOT NULL, idx INTEGER NOT NULL, data BYTEA NOT NULL, PRIMARY KEY (hash, idx));
				CREATE TABLE snapshot_session_records (session_id TEXT NOT NULL, seq INTEGER NOT NULL, snapshot_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (session_id, seq, hash));
				INSERT INTO snapshot_blobs VALUES ('h1', 1, '\\x00', 1);
				INSERT INTO snapshot_blob_chunks VALUES ('h1', 0, '\\x00');
			`);
				const pinnedMeanwhile = deletingAfter(db, async (hash) => {
					await other.run("INSERT INTO snapshot_session_records VALUES ('s', 1, 'snap-1', ?)", hash);
				});

				const deleted = await createLegacySqlSweepAdapter(pinnedMeanwhile).deleteUnreferencedBlobs({
					cutoffSeconds: 100,
					limit: 10,
				});

				assert.equal(deleted, 0);
				assert.deepEqual([await count(db, "snapshot_blobs"), await count(db, "snapshot_blob_chunks")], [1, 1]);
			});
		});
	},
);
