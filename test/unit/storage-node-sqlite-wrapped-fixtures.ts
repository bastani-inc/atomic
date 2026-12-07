import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SqliteDatabase, SqliteExecutor } from "../../packages/coding-agent/src/core/storage/database.js";
import { StorageUnavailableError } from "../../packages/coding-agent/src/core/storage/errors.js";
import {
	openNodeSqliteDatabase,
	wrapNodeSqliteDatabase,
} from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { makeTempDirectory, removeTempDirectory, sleep } from "../helpers/runtime.js";

/**
 * The wrapped connection's busy timeout: how long a statement of 0.10.1 held the event loop for a lock the threaded
 * transaction kept, and how long one waits for the transaction here.
 */
export const WRAPPED_BUSY_TIMEOUT_MS = 6_000;

/** How long the threaded transaction keeps the write lock across a timer, which needs the event loop. */
export const HOLD_MS = 300;

export const cleanups: (() => Promise<void> | void)[] = [];

export function databasePath(): string {
	const directory = makeTempDirectory("atomic-wrapped-holds-");
	cleanups.push(() => removeTempDirectory(directory));
	return join(directory, "shared.sqlite");
}

export async function openThreaded(path: string): Promise<SqliteDatabase> {
	const database = await openNodeSqliteDatabase(path);
	cleanups.push(() => database.close());
	return database;
}

/**
 * A connection of the caller's own on `path`, wrapped, with its busy timeout set through the wrapped handle, and the
 * statements the wrapped handle prepares on it from then on, in order.
 */
export async function openWrapped(
	path: string,
	busyTimeoutMs = WRAPPED_BUSY_TIMEOUT_MS,
	wrap = wrapNodeSqliteDatabase,
): Promise<{ readonly raw: DatabaseSync; readonly wrapped: SqliteDatabase; readonly prepared: string[] }> {
	const raw = new DatabaseSync(path);
	const wrapped = wrap(raw);
	cleanups.push(async () => {
		await wrapped.close();
		raw.close();
	});
	await wrapped.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
	const prepared: string[] = [];
	const prepare = raw.prepare.bind(raw);
	raw.prepare = (sql: string) => {
		prepared.push(sql);
		return prepare(sql);
	};
	return { raw, wrapped, prepared };
}

/**
 * Starts a threaded transaction that writes `first` and lets `inside` run with the write lock held, then keeps the
 * lock across a `holdMs` timer, writes `last` and commits. Resolves once `first` is written, with the transaction, and a
 * flag that turns true once the transaction settled.
 */
export async function holdLock(
	threaded: SqliteDatabase,
	holdMs = HOLD_MS,
	inside: (tx: SqliteExecutor) => Promise<void> = async () => {},
	first = "INSERT INTO items VALUES ('a')",
	last = "INSERT INTO items VALUES ('b')",
): Promise<{ readonly committed: Promise<void>; readonly settled: () => boolean }> {
	let held!: () => void;
	const lockHeld = new Promise<void>((resolve) => {
		held = resolve;
	});
	const committed = threaded.transaction(async (tx) => {
		await tx.run(first);
		held();
		await inside(tx);
		await sleep(holdMs);
		await tx.run(last);
	});
	let settled = false;
	void committed.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	await lockHeld;
	return { committed, settled: () => settled };
}

export async function values(database: SqliteDatabase): Promise<string[]> {
	return (await database.all<{ value: string }>("SELECT value FROM items ORDER BY rowid")).map((row) => row.value);
}

export async function sharedFile(): Promise<{ readonly path: string; readonly threaded: SqliteDatabase }> {
	const path = databasePath();
	const threaded = await openThreaded(path);
	await threaded.exec("CREATE TABLE items (value TEXT)");
	return { path, threaded };
}

/** What a call settled with: its value, or the error it failed with. */
export function outcome<T>(call: Promise<T>): Promise<{ readonly value?: T; readonly error?: unknown }> {
	return call.then(
		(value) => ({ value }),
		(error: unknown) => ({ error }),
	);
}

export function assertBusy(failure: unknown, sql: string): void {
	assert.ok(failure instanceof StorageUnavailableError, `${sql}: expected SQLITE_BUSY, got ${String(failure)}`);
	assert.equal((failure.cause as { errcode?: number }).errcode, 5, sql);
}
