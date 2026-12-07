import assert from "node:assert/strict";
import { chmodSync, constants, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import {
	reclaimFreePagesIncrementally,
	sqliteTemporaryDirectory,
} from "../../packages/coding-agent/src/core/storage/storage-cleanup.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const MIB = 1024 * 1024;

let root: string;

beforeEach(() => {
	root = realpathSync(makeTempDirectory("storage-cleanup-tmp-"));
	vi.stubEnv("SQLITE_TMPDIR", "");
	vi.stubEnv("TMPDIR", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	removeTempDirectory(root);
});

function folder(name: string): string {
	const path = join(root, name);
	mkdirSync(path);
	return path;
}

async function writable(directory: string): Promise<boolean> {
	return access(directory, constants.W_OK | constants.X_OK).then(
		() => true,
		() => false,
	);
}

// SQLite's own rule outside Windows; on Windows it uses the system's temporary directory.
describe.skipIf(process.platform === "win32")("the directory SQLite builds a rewrite's new file in", () => {
	test("is SQLITE_TMPDIR when that is a writable folder", async () => {
		const chosen = folder("sqlite-tmp");
		vi.stubEnv("SQLITE_TMPDIR", chosen);
		vi.stubEnv("TMPDIR", folder("tmp"));
		assert.equal(await sqliteTemporaryDirectory(), chosen);
	});

	test("is TMPDIR when SQLITE_TMPDIR is empty, names a file, or names a folder this account can't write", async () => {
		const fallback = folder("tmp");
		vi.stubEnv("TMPDIR", fallback);
		vi.stubEnv("SQLITE_TMPDIR", "");
		assert.equal(await sqliteTemporaryDirectory(), fallback, "an empty SQLITE_TMPDIR");
		const file = join(root, "a-file");
		writeFileSync(file, "");
		vi.stubEnv("SQLITE_TMPDIR", file);
		assert.equal(await sqliteTemporaryDirectory(), fallback, "a file");
		vi.stubEnv("SQLITE_TMPDIR", join(root, "missing"));
		assert.equal(await sqliteTemporaryDirectory(), fallback, "a folder that isn't there");
		const locked = folder("locked");
		chmodSync(locked, 0o500);
		if (!(await writable(locked))) {
			vi.stubEnv("SQLITE_TMPDIR", locked);
			assert.equal(await sqliteTemporaryDirectory(), fallback, "a folder this account can't write");
		}
		chmodSync(locked, 0o700);
	});

	test("resolves a relative SQLITE_TMPDIR from the working folder", async () => {
		const chosen = folder("relative");
		vi.stubEnv("SQLITE_TMPDIR", relative(process.cwd(), chosen));
		assert.equal(await sqliteTemporaryDirectory(), chosen);
	});

	test("is /var/tmp when neither variable names a writable folder", async (context) => {
		if (!existsSync("/var/tmp") || !(await writable("/var/tmp"))) context.skip();
		assert.equal(await sqliteTemporaryDirectory(), "/var/tmp");
	});
});

/** A store in incremental mode with `mebibytes` of deleted rows, opened as Atomic opens it. */
async function incrementalStore(path: string, mebibytes: number): Promise<SqliteDatabase> {
	const raw = new DatabaseSync(path);
	raw.exec("PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; CREATE TABLE filler (data BLOB NOT NULL)");
	const insert = raw.prepare("INSERT INTO filler VALUES (?)");
	for (let row = 0; row < mebibytes; row += 1) insert.run(new Uint8Array(MIB));
	raw.exec("DELETE FROM filler");
	raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	raw.close();
	return openNodeSqliteDatabase(path);
}

async function freePages(database: SqliteDatabase): Promise<number> {
	const row = await database.get<{ freelist_count: number }>("PRAGMA freelist_count");
	return Number(row?.freelist_count);
}

describe("online steps that return free pages", () => {
	test("run in plain transactions on a database that doesn't take turns at maintenance", async () => {
		const database = await incrementalStore(join(root, "store.sqlite"), 2);
		try {
			const total = await freePages(database);
			// The same database, as an adapter without maintenance turns would offer it.
			const plain = new Proxy(database, {
				get: (target, key) => (key === "tryMaintenance" ? undefined : Reflect.get(target, key, target)),
			});
			const reclaim = await reclaimFreePagesIncrementally(plain);
			assert.deepEqual([reclaim.freedPages, reclaim.stopped], [total, undefined]);
			assert.equal(await freePages(database), 0);
		} finally {
			await database.close();
		}
	});

	test("wait out a writer that holds the lock for less than the busy limit, and finish", async () => {
		const path = join(root, "store.sqlite");
		const database = await incrementalStore(path, 2);
		const writer = new DatabaseSync(path);
		let release: ReturnType<typeof setTimeout> | undefined;
		try {
			const total = await freePages(database);
			writer.exec("BEGIN IMMEDIATE");
			release = setTimeout(() => writer.exec("ROLLBACK"), 400);
			const reclaim = await reclaimFreePagesIncrementally(database, { busyLimitMs: 5_000 });
			assert.deepEqual([reclaim.freedPages, reclaim.stopped], [total, undefined]);
		} finally {
			clearTimeout(release);
			if (writer.isTransaction) writer.exec("ROLLBACK");
			writer.close();
			await database.close();
		}
	});
});
