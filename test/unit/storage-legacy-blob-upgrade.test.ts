import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import type { SqliteDatabase, SqliteRow, SqliteValue } from "../../packages/coding-agent/src/core/storage/database.ts";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.ts";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.ts";
import { closers, createSession } from "./storage-schema-upgrade-fixtures.js";

let directory: string;

/**
 * Tests that fork jiti-loaded openers of the database: each fork loads the storage sources before it opens, and the
 * slowest pass of the SIGKILL resume test, which forks two, took 26.7 s on a loaded Windows runner.
 */
const OPENER_FORKING_TEST_TIMEOUT_MS = 120_000;

function textBlob(text: string): { readonly hash: string; readonly data: Uint8Array } {
	const data = new TextEncoder().encode(text);
	return { hash: createHash("sha256").update(data).digest("hex"), data };
}

/** Real processes are necessary: a synchronous SQLite statement otherwise blocks both openers' event loop. */
function startOpener(adapter: string, hash: string, mode = "open") {
	const child = fork(
		join(import.meta.dirname, "../fixtures/session-blob-migration-opener.ts"),
		[adapter, join(directory, "journal.sqlite"), hash, mode],
		{ execArgv: ["--import", "jiti/register"], stdio: ["ignore", "ignore", "pipe", "ipc"] },
	);
	const messages = new Map<string, unknown>();
	const waiters = new Map<string, (message: unknown) => void>();
	let stderr = "";
	child.stderr?.on("data", (data) => {
		stderr += String(data);
	});
	child.on("message", (message) => {
		const key = typeof message === "string" ? message : (message as { type: string }).type;
		messages.set(key, message);
		waiters.get(key)?.(message);
	});
	const exited = once(child, "exit");
	closers.push(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await exited;
	});
	return {
		child,
		exited,
		wait(key: string) {
			const received = messages.has(key)
				? Promise.resolve(messages.get(key))
				: new Promise<unknown>((resolve) => waiters.set(key, resolve));
			return Promise.race([
				received,
				exited.then(([code, signal]) => {
					throw new Error(`opener exited before ${key}: ${code ?? signal}\n${stderr}`);
				}),
			]);
		},
	};
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "storage-schema-upgrade-"));
});

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
	rmSync(directory, { recursive: true, force: true });
});

for (const adapter of ["node-sqlite"] as const) {
	describe(adapter, () => {
		async function openDatabase(): Promise<SqliteDatabase> {
			const path = join(directory, "journal.sqlite");
			const database = await openNodeSqliteDatabase(path);
			closers.push(() => database.close());
			return database;
		}

		test.each(["", "custom_"])(
			"upgrades one-row session blobs with prefix '%s' without losing bytes or blocking new inserts (#4532)",
			async (prefix) => {
				const database = await openDatabase();
				const sessions = await SqlSessionStore.open(database, { prefix });
				closers.push(() => sessions.close());
				await createSession(sessions, "session", []);
				const table = `${prefix}session_blobs`;
				await database.exec(`DROP TABLE ${table}; DROP TABLE ${prefix}session_blob_chunks;
					CREATE TABLE ${table} (session_id TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL,
					data BLOB NOT NULL, PRIMARY KEY (session_id, hash)) STRICT`);
				const old = [
					new Uint8Array(),
					Uint8Array.from({ length: 2 * 1024 * 1024 + 17 }, (_, index) => index % 251),
				];
				const hashes: string[] = [];
				for (const data of old) {
					const hash = createHash("sha256").update(data).digest("hex");
					hashes.push(hash);
					await database.run(`INSERT INTO ${table} VALUES ('session', ?, ?, ?)`, hash, data.byteLength, data);
				}

				const upgraded = await SqlSessionStore.open(database, { prefix });
				closers.push(() => upgraded.close());
				for (const [index, hash] of hashes.entries())
					assert.deepEqual(await upgraded.getBlob("session", hash), old[index]);
				assert.equal(
					Number((await database.get(`SELECT count(*) AS rows FROM ${table} WHERE chunks = -1`))?.rows),
					old.length,
					"reading legacy bytes must not convert rows",
				);
				const fresh = textBlob("new session blob after migration");
				const inserted = await upgraded.putBlob("session", fresh.data);
				assert.deepEqual(await upgraded.getBlob("session", inserted.hash), fresh.data);
				const reopened = await SqlSessionStore.open(database, { prefix });
				closers.push(() => reopened.close());
				for (const [index, hash] of hashes.entries())
					assert.deepEqual(await reopened.getBlob("session", hash), old[index]);
				assert.equal(
					Number((await database.get(`SELECT count(*) AS rows FROM ${table} WHERE chunks = -1`))?.rows),
					old.length,
					"writing another hash and reopening must leave legacy rows untouched",
				);
				await reopened.delete("session");
				assert.equal(await reopened.getBlob("session", hashes[1]!), undefined);
			},
		);

		test("reads all bytes when a legacy blob is published as chunks between read statements", async () => {
			const database = await openDatabase();
			await database.exec(`CREATE TABLE session_blobs (
				session_id TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, data BLOB NOT NULL,
				PRIMARY KEY (session_id, hash)) STRICT`);
			const original = Buffer.alloc(2 * 1024 * 1024 + 17).fill(Buffer.from([0, 1, 127, 128, 255]));
			const hash = createHash("sha256").update(original).digest("hex");
			await database.run("INSERT INTO session_blobs VALUES ('session', ?, ?, ?)", hash, original.length, original);
			const writer = await SqlSessionStore.open(database);
			closers.push(() => writer.close());
			await createSession(writer, "session", []);
			let publish = false;
			const interleaved: SqliteDatabase = {
				descriptor: database.descriptor,
				exec: database.exec.bind(database),
				run: database.run.bind(database),
				all: database.all.bind(database),
				transaction: database.transaction.bind(database),
				close: database.close.bind(database),
				async get<T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) {
					const row = await database.get<T>(sql, ...params);
					if (publish && Number(row?.chunks) === -1) {
						publish = false;
						await writer.putBlob("session", original);
					}
					return row;
				},
			};
			const reader = await SqlSessionStore.open(interleaved);
			closers.push(() => reader.close());
			publish = true;
			const restored = await reader.getBlob("session", hash);
			assert.ok(restored !== undefined && original.equals(restored));
			assert.equal(publish, false, "conversion must finish after the reader sees the legacy header");
		});

		test(
			"a concurrent opener succeeds during a lazy 256 MiB conversion while mixed-layout blobs remain readable",
			async () => {
				const database = await openDatabase();
				const sessions = await SqlSessionStore.open(database);
				closers.push(() => sessions.close());
				await createSession(sessions, "session", []);
				await database.exec(`DROP TABLE session_blobs; DROP TABLE session_blob_chunks;
				CREATE TABLE session_blobs (session_id TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL,
				data BLOB NOT NULL, PRIMARY KEY (session_id, hash)) STRICT`);
				const reader = await SqlSessionStore.open(database);
				closers.push(() => reader.close());
				const bytes = 256 * 1024 * 1024;
				const digest = createHash("sha256");
				const block = new Uint8Array(1024 * 1024);
				for (let index = 0; index < 256; index++) digest.update(block);
				const hash = digest.digest("hex");
				await database.run(
					"INSERT INTO session_blobs (session_id, hash, bytes, data) VALUES ('session', ?, ?, zeroblob(?))",
					hash,
					bytes,
					bytes,
				);
				const old = textBlob("still legacy during conversion");
				await database.run(
					"INSERT INTO session_blobs (session_id, hash, bytes, data) VALUES ('session', ?, ?, ?)",
					old.hash,
					old.data.length,
					old.data,
				);
				const fresh = textBlob("already chunked during conversion");
				await reader.putBlob("session", fresh.data);
				const migrator = startOpener(adapter, hash, "pause");
				await migrator.wait("locked");
				const contender = startOpener(adapter, hash);
				await contender.wait("opening");
				assert.deepEqual(await reader.getBlob("session", old.hash), old.data);
				assert.deepEqual(await reader.getBlob("session", fresh.hash), fresh.data);
				migrator.child.send("continue");
				await migrator.wait("batch");
				assert.equal(await contender.wait("opened"), "opened");
				assert.deepEqual(await contender.exited, [0, null]);
				migrator.child.send("continue");
				assert.deepEqual(await migrator.wait("written"), { type: "written", hash });
				assert.deepEqual(await migrator.exited, [0, null]);
				assert.deepEqual(await database.get("PRAGMA integrity_check"), { integrity_check: "ok" });
				assert.deepEqual(await reader.getBlob("session", old.hash), old.data);
				assert.deepEqual(await reader.getBlob("session", fresh.hash), fresh.data);
				const reopened = await SqlSessionStore.open(database);
				closers.push(() => reopened.close());
				assert.equal(
					createHash("sha256")
						.update((await reopened.getBlob("session", hash))!)
						.digest("hex"),
					hash,
				);
			},
			OPENER_FORKING_TEST_TIMEOUT_MS,
		);

		test(
			"resumes after SIGKILL between chunk batches without discarding legacy bytes or duplicating chunks",
			async () => {
				const database = await openDatabase();
				const sessions = await SqlSessionStore.open(database);
				closers.push(() => sessions.close());
				await createSession(sessions, "session", []);
				await database.exec(`DROP TABLE session_blobs; DROP TABLE session_blob_chunks;
				CREATE TABLE session_blobs (session_id TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL,
				data BLOB NOT NULL, PRIMARY KEY (session_id, hash)) STRICT`);
				const original = Buffer.alloc(32 * 1024 * 1024 + 17).fill(Buffer.from([0, 1, 127, 128, 255]));
				const hash = createHash("sha256").update(original).digest("hex");
				await database.run(
					"INSERT INTO session_blobs VALUES ('session', ?, ?, ?)",
					hash,
					original.length,
					original,
				);
				const migrator = startOpener(adapter, hash, "pause-binary");
				await migrator.wait("locked");
				migrator.child.send("continue");
				await migrator.wait("batch");
				migrator.child.kill("SIGKILL");
				await migrator.exited;
				assert.deepEqual(await database.get("PRAGMA integrity_check"), { integrity_check: "ok" });
				const pending = await database.get(
					"SELECT chunks, length(data) AS bytes FROM session_blobs WHERE hash = ?",
					hash,
				);
				assert.equal(Number(pending?.chunks), -1);
				assert.equal(Number(pending?.bytes), original.length);
				const progress = await database.get(
					"SELECT count(*) AS chunks, sum(length(data)) AS bytes FROM session_blob_chunks",
				);
				assert.ok(Number(progress?.chunks) > 0);
				assert.ok(Number(progress?.bytes) < original.length);
				const resumed = startOpener(adapter, hash, "write-binary");
				assert.deepEqual(await resumed.wait("written"), { type: "written", hash });
				assert.deepEqual(await resumed.exited, [0, null]);
				const upgraded = await SqlSessionStore.open(database);
				closers.push(() => upgraded.close());
				assert.deepEqual(await upgraded.getBlob("session", hash), new Uint8Array(original));
				const complete = await database.get(
					"SELECT chunks, length(data) AS bytes FROM session_blobs WHERE hash = ?",
					hash,
				);
				assert.equal(Number(complete?.chunks), 33);
				assert.equal(Number(complete?.bytes), 0);
				assert.equal(
					Number((await database.get("SELECT count(*) AS chunks FROM session_blob_chunks"))?.chunks),
					33,
				);
			},
			OPENER_FORKING_TEST_TIMEOUT_MS,
		);
	});
}
