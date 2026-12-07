/**
 * Clearing pre-0.11 snapshot entries from a SQL store asks the database which of the old tables and columns exist: an
 * older or partial install lacks some of them. One transaction asks about each table or column once, however many
 * sessions it clears, and the next transaction asks again, since another build can create or drop a table between
 * transactions.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { createLegacySqlSweepAdapter } from "../../packages/coding-agent/src/core/snapshots/legacy-sql-adapter.js";
import type {
	SqliteDatabase,
	SqliteExecutor,
	SqliteValue,
} from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { iso, LegacyStoreFixture, legacySnapshot, message } from "../helpers/legacy-snapshot-fixture.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const T = "2026-11-01T00:00:00.000Z";
const databases: SqliteDatabase[] = [];
const directories: string[] = [];

afterEach(async () => {
	for (const database of databases.splice(0)) await database.close();
	for (const directory of directories.splice(0)) removeTempDirectory(directory);
});

/** SQLite's questions about the schema: whether a table exists, and whether a table has a column. */
const SCHEMA_QUESTION = /\bsqlite_master\b|\bpragma_table_info\b/u;

/**
 * `database`, with each schema question its transactions ask recorded as the question's parameters: the table, or the
 * table and column.
 */
function recordingSchemaQuestions(database: SqliteDatabase): {
	readonly db: SqliteDatabase;
	readonly asked: string[][];
} {
	const asked: string[][] = [];
	const note = (sql: string, params: readonly SqliteValue[]) => {
		if (SCHEMA_QUESTION.test(sql)) asked.at(-1)?.push(params.join("."));
	};
	// One recording executor per executor the database hands out, so a transaction that gets the same executor as an
	// earlier one is seen as the store sees it.
	const wrappers = new WeakMap<SqliteExecutor, SqliteExecutor>();
	const recording = (tx: SqliteExecutor): SqliteExecutor => {
		let wrapper = wrappers.get(tx);
		if (wrapper === undefined) {
			wrapper = {
				exec: (sql) => tx.exec(sql),
				run: (sql, ...params) => tx.run(sql, ...params),
				get: (sql, ...params) => {
					note(sql, params);
					return tx.get(sql, ...params);
				},
				all: (sql, ...params) => {
					note(sql, params);
					return tx.all(sql, ...params);
				},
			};
			wrappers.set(tx, wrapper);
		}
		return wrapper;
	};
	const db = new Proxy(database, {
		get(target, property) {
			if (property === "transaction") {
				return (fn: (tx: SqliteExecutor) => Promise<unknown>, ...rest: unknown[]) =>
					(target.transaction as (...args: unknown[]) => Promise<unknown>)(
						async (tx: SqliteExecutor) => {
							asked.push([]);
							return fn(recording(tx));
						},
						...rest,
					);
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { db, asked };
}

async function storeWithOldEntries(sessions: readonly string[]): Promise<LegacyStoreFixture> {
	const directory = makeTempDirectory("atomic-legacy-schema-probes-");
	directories.push(directory);
	const database = await openNodeSqliteDatabase(join(directory, "sessions.sqlite"));
	databases.push(database);
	const store = await LegacyStoreFixture.create(database);
	for (const id of sessions) {
		await store.session(id, iso(Date.now()));
		await store.entry(id, 1, message(`${id}-m1`, null, T));
		await store.entry(id, 2, legacySnapshot(`${id}-w2`, `${id}-m1`, T));
	}
	return store;
}

describe("clearing old snapshot entries from a SQL store", () => {
	test("asks about each table or column once in a transaction, and again in the next", async () => {
		const store = await storeWithOldEntries(["a", "b"]);
		const { db, asked } = recordingSchemaQuestions(store.db);
		const adapter = createLegacySqlSweepAdapter(db, {});
		const clearBoth = () =>
			adapter.transaction(async (tx) => {
				let replaced = 0;
				for (const id of ["a", "b"]) {
					const page = await tx.selectLegacyEntriesAfter(id, -1, 10);
					replaced += (await tx.tombstoneEntries(id, page.entries)).replaced;
				}
				return replaced;
			});

		assert.equal(await clearBoth(), 2);
		assert.equal(await clearBoth(), 0);

		assert.equal(asked.length, 2, "two transactions");
		const [first, second] = asked as [string[], string[]];
		assert.ok(first.includes("session_entries"), "the transaction asked whether the entries table exists");
		assert.deepEqual(first, [...new Set(first)], "no question asked twice in one transaction");
		assert.deepEqual(second, [...new Set(second)]);
		assert.ok(second.includes("session_entries"), "the next transaction asks again");
	});
});
