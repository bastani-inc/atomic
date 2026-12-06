import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, test } from "vitest";
import type { SqliteDatabase, SqliteRow, SqliteValue } from "../../packages/coding-agent/src/core/storage/database.ts";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.ts";
import {
	SESSION_BLOB_CHUNK_BYTES,
	SqlSessionStore,
} from "../../packages/coding-agent/src/core/storage/session/sql-session-store.ts";
import { SESSION_FORMAT_VERSION } from "../../packages/coding-agent/src/core/storage/session/types.js";

async function createSession(store: SqlSessionStore, id: string, entries: readonly [] = []): Promise<void> {
	await store.create(
		{ id, version: SESSION_FORMAT_VERSION, createdAt: "2026-11-01T00:00:00.000Z", cwd: "/project" },
		entries,
	);
}

let directory: string;
/** How many times faster than converting the 256 MiB legacy blob its schema-only open must at least be: it measured 5 to 7. */
const SCHEMA_ONLY_OPEN_SPEEDUP = 2;
/**
 * The most blob bytes one write transaction of a 256 MiB legacy session blob's conversion may write: its chunk batch.
 * Bounding the bytes rather than the time keeps the bound where a loaded runner cannot move it: one transaction of a
 * batch stalled for 19 s on a loaded Windows runner. Stamping the legacy snapshot blob's age once rewrote all 256 MiB in
 * one transaction.
 */
const LEGACY_CONVERSION_WRITE_BYTES = 16 * SESSION_BLOB_CHUNK_BYTES;
/**
 * How long one write transaction of a 256 MiB legacy upgrade may hold the writer, not counting time the whole host
 * stood still (see `hostStallClock`). Each writes at most 16 MiB of blob bytes: the longest took 0.11 s at the median on
 * Linux runners, and up to 5.7 s on Windows runners four to a host, the database's own writes waiting on a shared disk.
 */
const LONGEST_WRITE_MS = 15_000;
/**
 * How long one write transaction may hold the writer outside the database's own statements, not counting time the
 * whole host stood still: preparing a batch's bytes, which a loaded disk cannot slow. A stall of the upgrade's own
 * code while it holds the lock, such as a wait between two statements, shows here.
 */
const LONGEST_HOLD_OUTSIDE_STATEMENTS_MS = 2_000;
/** Converting and stamping 256 MiB took up to 134 s together beside other suites on loaded Windows runners. */
const LEGACY_UPGRADE_TEST_TIMEOUT_MS = 300_000;
/**
 * Tests that fork jiti-loaded openers of the database: each fork loads the storage sources before it opens, and the
 * slowest pass of the SIGKILL resume test, which forks two, took 26.7 s on a loaded Windows runner.
 */
const OPENER_FORKING_TEST_TIMEOUT_MS = 120_000;
/** A heartbeat of another thread that comes this much later than its period means the whole host stood still. */
const HOST_STALL_TICK_MS = 10;
const HOST_STALL_MIN_MS = 50;

/**
 * Milliseconds the whole host stood still since it started: a heartbeat on another thread, which keeps running while
 * this one works or waits, counts every tick that came late. A stall inside this process does not stop it.
 */
function hostStallClock(): { stalledMs(): number; stop(): Promise<void> } {
	const stalled = new Float64Array(new SharedArrayBuffer(8));
	const worker = new Worker(
		`const { workerData } = require("node:worker_threads");
const stalled = new Float64Array(workerData);
let last = performance.now();
setInterval(() => {
	const now = performance.now();
	const late = now - last - ${HOST_STALL_TICK_MS};
	if (late > ${HOST_STALL_MIN_MS}) stalled[0] += late;
	last = now;
}, ${HOST_STALL_TICK_MS});`,
		{ eval: true, workerData: stalled.buffer },
	);
	return {
		stalledMs: () => stalled[0]!,
		stop: async () => {
			await worker.terminate();
		},
	};
}

function textBlob(text: string): { readonly hash: string; readonly data: Uint8Array } {
	const data = new TextEncoder().encode(text);
	return { hash: createHash("sha256").update(data).digest("hex"), data };
}

async function writtenSessionBytes(database: SqliteDatabase): Promise<number> {
	const row = await database.get("SELECT coalesce(sum(length(data)), 0) AS bytes FROM session_blob_chunks");
	return Number(row?.bytes);
}

const closers: Array<() => Promise<void>> = [];
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "storage-schema-upgrade-"));
});
afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
	rmSync(directory, { recursive: true, force: true });
});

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
		test.each([64, 128, 256])(
			"reads a %i MiB legacy blob byte-exactly in linear time",
			async (mib) => {
				const database = await openDatabase();
				await database.exec(`CREATE TABLE session_blobs (
				session_id TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, data BLOB NOT NULL,
				PRIMARY KEY (session_id, hash)) STRICT`);
				const original = Buffer.alloc(mib * 1024 * 1024).fill(Buffer.from([0, 1, 127, 128, 255]));
				const hash = createHash("sha256").update(original).digest("hex");
				await database.run(
					"INSERT INTO session_blobs VALUES ('session', ?, ?, ?)",
					hash,
					original.length,
					original,
				);
				const sessions = await SqlSessionStore.open(database);
				closers.push(() => sessions.close());
				const started = performance.now();
				const restored = await sessions.getBlob("session", hash);
				const elapsed = performance.now() - started;
				process.stdout.write(`${adapter}: ${mib} MiB legacy read ${elapsed.toFixed(0)} ms\n`);
				assert.ok(restored !== undefined && original.equals(restored), "legacy bytes must match exactly");
				// Allow slow CI and linear copying, but reject repeatedly reading the entire source for every chunk.
				assert.ok(elapsed < 1_500 + mib * 12, `${mib} MiB legacy read took ${elapsed.toFixed(0)} ms`);
			},
			120_000,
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
			"opens a 256 MiB legacy blob without rewriting it and converts only on its next write (#5327)",
			async () => {
				const database = await openDatabase();
				const sessions = await SqlSessionStore.open(database);
				closers.push(() => sessions.close());
				await createSession(sessions, "session", []);
				await database.exec(`DROP TABLE session_blobs; DROP TABLE session_blob_chunks;
				CREATE TABLE session_blobs (session_id TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL,
				data BLOB NOT NULL, PRIMARY KEY (session_id, hash)) STRICT`);
				const bytes = 256 * 1024 * 1024;
				const pattern = Buffer.from(Array.from({ length: 251 }, (_, index) => index));
				const original = Buffer.alloc(bytes).fill(pattern);
				const hash = createHash("sha256").update(original).digest("hex");
				await database.run("INSERT INTO session_blobs VALUES ('session', ?, ?, ?)", hash, bytes, original);
				const hostStalls = hostStallClock();
				closers.push(() => hostStalls.stop());
				const durations: number[] = [];
				const outsideStatements: number[] = [];
				let measuring: (() => Promise<number>) | undefined;
				let written = 0;
				let mostWritten = 0;
				const measured: SqliteDatabase = {
					descriptor: database.descriptor,
					exec: database.exec.bind(database),
					run: database.run.bind(database),
					get: database.get.bind(database),
					all: database.all.bind(database),
					close: database.close.bind(database),
					async transaction(callback, options) {
						let acquired = 0;
						let stalledBefore = 0;
						let inStatementsMs = 0;
						let running = 0;
						let runningSince = 0;
						const timed = <T>(statement: () => Promise<T>): Promise<T> => {
							if (running++ === 0) runningSince = performance.now();
							return statement().finally(() => {
								if (--running === 0) inStatementsMs += performance.now() - runningSince;
							});
						};
						const result = await database.transaction(async (tx) => {
							acquired = performance.now();
							stalledBefore = hostStalls.stalledMs();
							const value = await callback({
								exec: (sql) => timed(() => tx.exec(sql)),
								run: (sql, ...params) => timed(() => tx.run(sql, ...params)),
								get: <R extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) =>
									timed(() => tx.get<R>(sql, ...params)),
								all: <R extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) =>
									timed(() => tx.all<R>(sql, ...params)),
							});
							outsideStatements.push(
								performance.now() - acquired - inStatementsMs - (hostStalls.stalledMs() - stalledBefore),
							);
							return value;
						}, options);
						durations.push(performance.now() - acquired - (hostStalls.stalledMs() - stalledBefore));
						if (measuring !== undefined) {
							const now = await measuring();
							mostWritten = Math.max(mostWritten, now - written);
							written = now;
						}
						return result;
					},
				};
				const started = performance.now();
				const upgraded = await SqlSessionStore.open(measured);
				closers.push(() => upgraded.close());
				const openMs = performance.now() - started;
				const pending = await database.get(
					"SELECT chunks, length(data) AS bytes FROM session_blobs WHERE hash = ?",
					hash,
				);
				assert.equal(Number(pending?.chunks), -1);
				assert.equal(Number(pending?.bytes), bytes);
				assert.equal(Number((await database.get("SELECT count(*) AS chunks FROM session_blob_chunks"))?.chunks), 0);
				durations.length = 0;
				outsideStatements.length = 0;
				written = await writtenSessionBytes(database);
				measuring = () => writtenSessionBytes(database);
				const conversionStarted = performance.now();
				assert.deepEqual(await upgraded.putBlob("session", original), { hash, bytes });
				const elapsed = performance.now() - conversionStarted;
				measuring = undefined;
				const conversionMostWritten = mostWritten;
				mostWritten = 0;
				const longest = Math.max(...durations);
				const longestOutside = Math.max(...outsideStatements);
				process.stdout.write(
					`${adapter}: 256 MiB open ${openMs.toFixed(0)} ms; lazy conversion ${elapsed.toFixed(0)} ms; longest write ${longest.toFixed(0)} ms, ${longestOutside.toFixed(0)} ms of it outside statements; most blob bytes in one write ${conversionMostWritten}\n`,
				);
				// Measured against the conversion on the same machine, so a loaded runner slows both: an open that read or
				// rewrote the blob would cost about as much as converting it.
				assert.ok(
					openMs * SCHEMA_ONLY_OPEN_SPEEDUP < elapsed,
					`schema-only open took ${openMs.toFixed(0)} ms against ${elapsed.toFixed(0)} ms to convert the blob`,
				);
				assert.ok(
					conversionMostWritten > 0 && conversionMostWritten <= LEGACY_CONVERSION_WRITE_BYTES,
					`one conversion write transaction wrote ${conversionMostWritten} bytes of blobs`,
				);
				assert.ok(longest < LONGEST_WRITE_MS, `one write transaction held the lock for ${longest.toFixed(0)} ms`);
				assert.ok(
					longestOutside < LONGEST_HOLD_OUTSIDE_STATEMENTS_MS,
					`one write transaction held the lock for ${longestOutside.toFixed(0)} ms outside its statements`,
				);
				assert.ok(durations.length > 2, "large blobs must commit between chunk batches");
				const restored = await upgraded.getBlob("session", hash);
				assert.equal(restored?.byteLength, bytes);
				assert.equal(createHash("sha256").update(restored!).digest("hex"), hash);
			},
			LEGACY_UPGRADE_TEST_TIMEOUT_MS,
		);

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
