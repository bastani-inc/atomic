// One process of a test that runs several processes against one SQLite store, opened the way Atomic opens it. It runs
// under Bun, as Atomic does, with the SQLite library the macOS binary ships when ATOMIC_TEST_SQLITE_BINARY_DIR names a
// directory holding it as `lib/libsqlite3.dylib`, as the binary's own directory does. It is driven over stdin:
//   create <path>: prints "ready", waits for a line, opens the store and, in one write transaction, creates its tables
//     if they are missing (adding a row to `creations` when it does) and adds a row to `items`; then prints "done".
//   reopen <path> open: opens the store and reads it, then opens it again in this process (a reader and a second
//     handle); reopen <path> wrap: reads the store through a connection of its own, then wraps that connection. Either
//     way it then prints "reopened", waits for a line, and closes everything.
//   hold <path>: writes a row to the file in a transaction of a connection of its own, which holds the file's write
//     lock, and starts opening the store meanwhile; prints "opening" once the open has found its file, waits for a
//     line, commits, waits for the open, and prints how many rows `items` has. hold <path> read opens the store
//     read-only instead, prints "opening" once that open has finished, waits for a line, commits and closes.
//   refused-read <path>: opens the store read-only with its first read refused with SQLITE_CANTOPEN, as Apple's SQLite
//     refuses a WAL-mode file without its `-wal`, and prints "opened <rows>" or "failed <SQLite code>".
//   resolve <path>...: prints, as one JSON array, each path's real path as `databaseRealPath` and
//     `databaseRealPathSync` find it under Bun (or the error code), one `[async, sync]` pair per path.
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { useBundledSqlite } from "../../packages/coding-agent/src/bun/bundled-sqlite.js";
import {
	databaseRealPath,
	databaseRealPathSync,
} from "../../packages/coding-agent/src/core/storage/database-real-path.js";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import {
	openNodeSqliteDatabase,
	wrapNodeSqliteDatabase,
} from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { interceptConnectionRequests } from "../helpers/sqlite-connection-requests.js";

const [mode, path, how] = process.argv.slice(2);
if (path === undefined) throw new Error("usage: sqlite-store-open-child.ts create|reopen|hold|resolve <path> [option]");
const binaryDir = process.env.ATOMIC_TEST_SQLITE_BINARY_DIR;
if (binaryDir)
	useBundledSqlite(binaryDir, (message) => {
		throw new Error(message);
	});

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const nextLine = async (): Promise<void> => {
	await lines.next();
};
const say = (text: string): void => {
	process.stdout.write(`${text}\n`);
};
const countItems = async (database: SqliteDatabase): Promise<string> =>
	String((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM items"))?.count);

if (mode === "create") {
	say("ready");
	await nextLine();
	const database = await openNodeSqliteDatabase(path);
	try {
		await database.transaction(async (transaction) => {
			const existing = await transaction.get<{ count: number }>(
				"SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'items'",
			);
			if (Number(existing?.count) === 0) {
				await transaction.exec(
					"CREATE TABLE items (pid INTEGER NOT NULL); CREATE TABLE creations (pid INTEGER NOT NULL)",
				);
				await transaction.run("INSERT INTO creations VALUES (?)", process.pid);
			}
			await transaction.run("INSERT INTO items VALUES (?)", process.pid);
		});
	} finally {
		await database.close();
	}
	say("done");
} else if (mode === "reopen") {
	const handles: SqliteDatabase[] = [];
	let caller: DatabaseSync | undefined;
	try {
		// A read opens the write-ahead log, which the connection then uses until it closes.
		if (how === "wrap") {
			caller = new DatabaseSync(path);
			caller.prepare("SELECT COUNT(*) AS count FROM items").get();
			handles.push(wrapNodeSqliteDatabase(caller));
		} else {
			const database = await openNodeSqliteDatabase(path);
			handles.push(database);
			await countItems(database);
			const reader = await openNodeSqliteDatabase(path, { readOnly: true });
			handles.push(reader);
			await countItems(reader);
			handles.push(await openNodeSqliteDatabase(path));
		}
		say("reopened");
		await nextLine();
	} finally {
		for (const handle of handles.reverse()) await handle.close();
		caller?.close();
	}
} else if (mode === "hold") {
	const connection = new DatabaseSync(path);
	connection.exec("CREATE TABLE IF NOT EXISTS items (pid INTEGER NOT NULL)");
	connection.exec("BEGIN IMMEDIATE; INSERT INTO items VALUES (1)");
	if (how === "read") {
		// A read-only open reads the file, which another connection's write lock allows.
		const reader = await openNodeSqliteDatabase(path, { readOnly: true });
		say("opening");
		await nextLine();
		connection.exec("COMMIT");
		connection.close();
		await reader.close();
	} else {
		// The open waits for the write lock to switch the file to the write-ahead log.
		const opening = openNodeSqliteDatabase(path, { busyTimeoutMs: 20_000 });
		opening.catch(() => {});
		// The open creates its open lock's file once it has found the file it opens.
		while (!existsSync(`${path}-open.lock`)) await new Promise((resolve) => setTimeout(resolve, 5));
		say("opening");
		await nextLine();
		connection.exec("COMMIT");
		connection.close();
		const database = await opening;
		try {
			say(await countItems(database));
		} finally {
			await database.close();
		}
	}
} else if (mode === "refused-read") {
	let refused = false;
	interceptConnectionRequests((request, send) => {
		if (refused || request.kind !== "exec" || !request.sql.includes("FROM sqlite_master")) return send(request);
		refused = true;
		return Promise.reject(
			Object.assign(new Error("unable to open database file"), {
				code: "ERR_SQLITE_ERROR",
				errcode: 14,
				errstr: "unable to open database file",
			}),
		);
	});
	try {
		const reader = await openNodeSqliteDatabase(path, { readOnly: true });
		say(`opened ${await countItems(reader)}`);
		await reader.close();
	} catch (error) {
		say(`failed ${String(((error as { cause?: { errcode?: unknown } }).cause ?? {}).errcode)}`);
	}
} else if (mode === "resolve") {
	const outcome = async (resolve: () => string | Promise<string>) => {
		try {
			return await resolve();
		} catch (error) {
			return (error as NodeJS.ErrnoException).code;
		}
	};
	const results: unknown[] = [];
	for (const each of process.argv.slice(3))
		results.push([await outcome(() => databaseRealPath(each)), await outcome(() => databaseRealPathSync(each))]);
	say(JSON.stringify(results));
} else {
	throw new Error(`unknown mode: ${mode}`);
}
process.exit(0);
