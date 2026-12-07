/**
 * A SQL session store on a database whose schema catalog can't be read, as on a SQLite too old for the catalog query
 * or after a failed PostgreSQL catalog read: the store checks its schema with plain probes instead, and opens, writes
 * and reads as usual.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";

const at = "2026-11-01T00:00:00.000Z";
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const message = (id: string, parentId: string | null, content: string): SessionEntry =>
	({
		type: "message",
		id,
		parentId,
		timestamp: at,
		message: { role: "user", content, timestamp: 1 },
	}) as unknown as SessionEntry;

/** A database on which the query that reads SQLite's schema catalog fails, as on a SQLite too old for it. */
async function databaseWithoutCatalog(): Promise<{ readonly db: SqliteDatabase; readonly refused: () => number }> {
	const folder = mkdtempSync(join(tmpdir(), "atomic-session-store-no-catalog-"));
	const db = await openNodeSqliteDatabase(join(folder, "sessions.sqlite"));
	cleanups.push(async () => {
		await db.close().catch(() => {});
		rmSync(folder, { recursive: true, force: true });
	});
	let refused = 0;
	const all = db.all.bind(db);
	Object.defineProperty(db, "all", {
		value: (sql: string, ...params: unknown[]) => {
			if (sql.includes("pragma_table_xinfo")) {
				refused += 1;
				return Promise.reject(new Error("no such table-valued function: pragma_table_xinfo"));
			}
			return all(sql, ...(params as []));
		},
	});
	return { db, refused: () => refused };
}

describe("a SQL session store whose database's schema catalog can't be read", () => {
	test("opens, writes and reads sessions, checking its schema without the catalog", async () => {
		const { db, refused } = await databaseWithoutCatalog();
		const store = await SqlSessionStore.open(db);
		cleanups.push(() => store.close());
		assert.ok(refused() > 0, "the store asked for the catalog");

		const created = await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, [
			message("m1", null, "first"),
		]);
		const loaded = await store.load("s");
		await store.append("s", [message("m2", "m1", "second")], { epoch: loaded.epoch, expectSeq: created.lastSeq });
		assert.deepEqual(
			(await store.load("s")).entries.map((entry) => entry.id),
			["m1", "m2"],
		);
	});
});
