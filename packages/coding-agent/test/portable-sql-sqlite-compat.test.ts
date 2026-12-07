import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase, SqliteRow } from "../src/core/storage/database.js";
import { sqliteDialect } from "../src/core/storage/dialect.js";
import { StorageSchemaVersionError } from "../src/core/storage/errors.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { LegacySessionStore } from "../src/core/storage/session/legacy-session-store.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION } from "../src/core/storage/session/types.js";

/**
 * The SQLite schema and index rows the session store and the snapshot blob store wrote before their SQL went through
 * the storage dialect (#4793). An older and a newer Atomic share one SQLite database, so what lands in
 * `sqlite_schema` and in the reference index must not change.
 */
const GOLDEN_PATH = join(import.meta.dirname, "fixtures", "portable-sql-sqlite-golden.json");
const GOLDEN = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, unknown>;

function assertGolden(key: string, actual: unknown): void {
	assert.deepEqual(JSON.parse(JSON.stringify(actual)), GOLDEN[key]);
}

let directory: string;
const databases: SqliteDatabase[] = [];
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "atomic-portable-sql-"));
});
afterEach(async () => {
	for (const database of databases.splice(0)) await database.close();
	rmSync(directory, { recursive: true, force: true });
});

async function open(name: string): Promise<SqliteDatabase> {
	const database = await openNodeSqliteDatabase(join(directory, name));
	databases.push(database);
	return database;
}

async function schemaOf(database: SqliteDatabase, prefix = ""): Promise<SqliteRow[]> {
	const stubs = ["runs", "events", "runs_work", "runs_pool_root_snapshot"].flatMap((name) => [
		`wf_${name}`,
		`${prefix}wf_${name}`,
	]);
	return database.all(
		`SELECT type, name, tbl_name, sql FROM sqlite_schema
		WHERE name NOT LIKE 'sqlite_%' AND NOT (type = 'table' AND name IN (${stubs.map(() => "?").join(", ")}))
		ORDER BY type, name`,
		...stubs,
	);
}

const header = (id: string) => ({
	id,
	version: SESSION_FORMAT_VERSION,
	cwd: "/project",
	createdAt: "2026-11-14T00:00:00Z",
});
const message = (id: string, parentId: string | null): SessionEntry => ({
	type: "message",
	id,
	parentId,
	timestamp: "2026-11-14T00:00:00Z",
	message: { role: "user", content: id, timestamp: 0 },
});

test("session rows, blobs and legacy deletions read and write as before (#4793)", async () => {
	const database = await open("sessions.sqlite");
	const store = await SqlSessionStore.open(database);
	await store.create(header("a"), [message("a1", null)]);
	await store.create({ ...header("b"), internal: true }, [message("b1", null)]);
	const blob = await store.putBlob("a", new TextEncoder().encode("blob"));
	assert.equal(new TextDecoder().decode(await store.getBlob("a", blob.hash)), "blob");
	const rows = await database.all<SqliteRow & { revision: string }>("SELECT * FROM session_sessions ORDER BY id");
	for (const row of rows) assert.match(row.revision, /^[0-9a-f]{32}$/);
	assertGolden("sessions", {
		// The resume index, in the summary state or in its own column with the seq the state names (#7111), is left out.
		sessions: rows.map(({ revision: _revision, resume_index: _index, ...row }) => {
			const {
				resume: _resume,
				resumeAt: _resumeAt,
				resumeBytes: _resumeBytes,
				epoch: _epoch,
				parentLinksCheckedThrough: _parentLinksCheckedThrough,
				...summary
			} = JSON.parse(String(row.summary_state)) as Record<string, unknown>;
			return { ...row, summary_state: JSON.stringify(summary) };
		}),
		blobs: await database.all("SELECT * FROM session_blobs"),
		listed: (await Array.fromAsync(store.list({ includeInternal: true }))).map((summary) => summary.id).sort(),
	});
	const project = join(directory, "legacy", "--project--");
	mkdirSync(project, { recursive: true });
	writeFileSync(
		join(project, "2026-11-14T00-00-00-000Z_old.jsonl"),
		`${[header("old"), message("o1", null)].map((line) => JSON.stringify(line.id === "old" ? { type: "session", ...line } : line)).join("\n")}\n`,
	);
	const legacy = new LegacySessionStore(store, {
		legacyDirectory: join(directory, "legacy"),
		databasePath: join(directory, "deleted.sqlite"),
	});
	assert.equal((await legacy.readHeader("old"))?.id, "old");
	await legacy.delete("old");
	assert.equal(await legacy.readHeader("old"), undefined);
	await legacy.close();
	const deletions = await open("deleted.sqlite");
	assertGolden("legacyDeletionSchema", await schemaOf(deletions));
	assert.deepEqual(
		(await deletions.all("SELECT id FROM session_legacy_deleted")).map((row) => row.id),
		["old"],
	);
});

/**
 * The database `inner` is, speaking a dialect that records migrations in a ledger and aggregates in its own order, as
 * Postgres does.
 */
function versioned(inner: SqliteDatabase): SqliteDatabase {
	return {
		descriptor: inner.descriptor,
		dialect: {
			...sqliteDialect,
			versionedMigrations: true,
			orderedConcat: (expression, separator, orderBy) =>
				`group_concat(${expression}, ${separator} ORDER BY ${orderBy})`,
		},
		exec: (sql) => inner.exec(sql),
		run: (sql, ...params) => inner.run(sql, ...params),
		get: (sql, ...params) => inner.get(sql, ...params),
		all: (sql, ...params) => inner.all(sql, ...params),
		transaction: (callback, options) => inner.transaction(callback, options),
		close: () => inner.close(),
	};
}

test("a store with a migration ledger records each step of the session domains once (#4793)", async () => {
	const database = versioned(await open("ledger.sqlite"));
	await SqlSessionStore.open(database, { prefix: "team_" });
	const store = await SqlSessionStore.open(database, { prefix: "team_" });
	assert.deepEqual(await database.all("SELECT domain, version FROM team_atomic_migrations ORDER BY domain, version"), [
		{ domain: "session-presence", version: 1 },
		{ domain: "session-presence", version: 2 },
		{ domain: "session-presence", version: 3 },
		{ domain: "session-search", version: 1 },
		{ domain: "sessions", version: 1 },
		{ domain: "sessions", version: 2 },
		{ domain: "sessions", version: 3 },
	]);
	await store.create(header("a"), [message("a1", null), message("a2", "a1")]);
	// Open-session markers stay under their prefix too (#4971).
	await store.openMarkers.put("a", { token: "t", pid: 1, host: "h" });
	const unprefixed = await SqlSessionStore.open(database);
	assert.deepEqual(await unprefixed.openMarkers.list("a"), []);
	assert.deepEqual(
		(await store.openMarkers.list("a")).map((marker) => marker.token),
		["t"],
	);
	const blob = await store.putBlob("a", new TextEncoder().encode("blob"));
	assert.equal(new TextDecoder().decode(await store.getBlob("a", blob.hash)), "blob");
	const [listed] = await Array.fromAsync(store.list({}));
	assert.equal(listed?.searchText, "a1 a2");
	// A newer schema keeps every table this build knows, and is still refused.
	await database.run("INSERT INTO team_atomic_migrations VALUES ('sessions', 99, 0)");
	await assert.rejects(SqlSessionStore.open(database, { prefix: "team_" }), StorageSchemaVersionError);
});
