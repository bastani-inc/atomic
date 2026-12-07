import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { describePostgresCleanup } from "../../packages/coding-agent/src/cli/storage-command.js";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { postgresDialect } from "../../packages/coding-agent/src/core/storage/dialect.js";
import { POSTGRES_STORAGE_IDENTIFIER_SUFFIXES } from "../../packages/coding-agent/src/core/storage/prefix.js";
import {
	cleanUpPostgresStore,
	type PostgresTableSpace,
	readPostgresTables,
	type StorageCleanupContext,
} from "../../packages/coding-agent/src/core/storage/storage-cleanup.js";

/** A catalog row as PostgreSQL returns it for one table. */
interface CatalogRow {
	readonly name: string;
	readonly bytes: number | string;
	readonly dead: number | string;
	readonly live: number | string;
	readonly may: unknown;
}

/** A database that answers the catalog query with `reads` in turn, and records every other statement it runs. */
function fakeDatabase(reads: CatalogRow[][]): { database: SqliteDatabase; statements: string[] } {
	const statements: string[] = [];
	const queue = [...reads];
	const database = {
		async all() {
			return queue.length > 1 ? queue.shift() : queue[0];
		},
		async exec(sql: string) {
			statements.push(sql);
		},
	} as unknown as SqliteDatabase;
	return { database, statements };
}

const [first, second, third] = POSTGRES_STORAGE_IDENTIFIER_SUFFIXES.map((suffix) =>
	postgresDialect.identifier(`team_${suffix}`),
) as [string, string, string];

describe("the tables a PostgreSQL cleanup reads", () => {
	test("are Atomic's under the prefix, with numbers as numbers and VACUUM allowed only when the catalog says so", async () => {
		const { database } = fakeDatabase([
			[
				{ name: first, bytes: "8192", dead: "3", live: "5", may: true },
				{ name: second, bytes: 4096, dead: 0, live: 1, may: "t" },
				{ name: third, bytes: 100, dead: 0, live: 0, may: 1 },
				{
					name: postgresDialect.identifier(`other_${POSTGRES_STORAGE_IDENTIFIER_SUFFIXES[0]}`),
					bytes: 1,
					dead: 0,
					live: 0,
					may: true,
				},
				{ name: "unrelated", bytes: 1, dead: 0, live: 0, may: true },
			],
		]);
		assert.deepEqual(await readPostgresTables(database, "team_"), [
			{ name: first, bytes: 8192, deadRows: 3, liveRows: 5, mayVacuum: true },
			{ name: second, bytes: 4096, deadRows: 0, liveRows: 1, mayVacuum: true },
			{ name: third, bytes: 100, deadRows: 0, liveRows: 0, mayVacuum: true },
		]);
		for (const may of [false, "f", 0, null, "true"]) {
			const { database: refusing } = fakeDatabase([[{ name: first, bytes: 1, dead: 0, live: 0, may }]]);
			assert.equal((await readPostgresTables(refusing, "team_"))[0]?.mayVacuum, false, JSON.stringify(may));
		}
	});
});

describe("a PostgreSQL cleanup", () => {
	const before: CatalogRow[] = [
		{ name: first, bytes: 10_000, dead: 4, live: 6, may: true },
		{ name: second, bytes: 5_000, dead: 1, live: 1, may: false },
	];
	const after: CatalogRow[] = [
		{ name: first, bytes: 7_000, dead: 0, live: 6, may: true },
		{ name: second, bytes: 5_000, dead: 1, live: 1, may: false },
	];

	test("vacuums only the tables this role may, and reports their bytes before and after", async () => {
		const { database, statements } = fakeDatabase([before, after]);
		const seen: { database: SqliteDatabase; prefix: string }[] = [];
		const result = await cleanUpPostgresStore(database, {
			prefix: "team_",
			steps: [
				{
					label: "nothing",
					async plan() {
						return { count: 0 };
					},
					async run(context: StorageCleanupContext) {
						seen.push({ database: context.database, prefix: context.prefix });
						return { count: 0 };
					},
				},
			],
		});
		assert.deepEqual(statements, [`VACUUM (ANALYZE, SKIP_LOCKED) "${first}"`]);
		assert.deepEqual(seen, [{ database, prefix: "team_" }]);
		assert.deepEqual([result.beforeBytes, result.afterBytes], [15_000, 12_000]);
		assert.equal(result.tables.length, 2);
	});

	test("in a dry run runs nothing and reports the same bytes before and after", async () => {
		const { database, statements } = fakeDatabase([before, after]);
		const result = await cleanUpPostgresStore(database, { prefix: "team_", steps: [], dryRun: true });
		assert.deepEqual(statements, []);
		assert.deepEqual([result.beforeBytes, result.afterBytes], [15_000, 15_000]);
	});
});

describe("what a PostgreSQL cleanup says", () => {
	const table = (
		name: string,
		bytes: number,
		deadRows: number,
		liveRows: number,
		mayVacuum = true,
	): PostgresTableSpace => ({
		name,
		bytes,
		deadRows,
		liveRows,
		mayVacuum,
	});

	test("the deleted rows' share of each table it may vacuum, an empty table counting as none", () => {
		const described = describePostgresCleanup(
			{
				steps: [],
				tables: [table("t1", 1024 * 1024, 1, 3), table("t2", 4096, 0, 0)],
				beforeBytes: 1024 * 1024,
				afterBytes: 1024 * 1024,
			},
			"PostgreSQL at db.example.com/atomic",
			true,
		);
		assert.deepEqual(described.diagnostics, []);
		assert.deepEqual(described.report, [
			"Would run VACUUM (ANALYZE) on 2 atomic tables in PostgreSQL at db.example.com/atomic: 1 MB in all, with about 256 KB in deleted rows. Plain VACUUM makes that space reusable while other sessions keep reading and writing; it returns to the disk only the empty pages at the end of a table. atomic never runs VACUUM FULL, which locks each table while it rewrites it: that is the database operator's call.",
		]);
	});

	test("the tables it skipped, and what a real run freed", () => {
		const described = describePostgresCleanup(
			{
				steps: [],
				tables: [table("t1", 2 * 1024 * 1024, 1, 1), table("s1", 10, 0, 1, false), table("s2", 10, 0, 1, false)],
				beforeBytes: 3 * 1024 * 1024,
				afterBytes: 2 * 1024 * 1024,
			},
			"PostgreSQL at db.example.com/atomic",
			false,
		);
		assert.deepEqual(described.report.slice(1), [
			"Skipped 2 tables this role may not VACUUM (its owner, the database's owner and a superuser may, and from PostgreSQL 17 a role with MAINTAIN): s1, s2.",
			"This operation has freed approximately 1 MB of disk space.",
		]);
		assert.equal(described.exitCode, 0);
	});
});
