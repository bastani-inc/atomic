import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Worker } from "node:worker_threads";
import { afterEach, test, vi } from "vitest";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import {
	StorageInvalidTextError,
	StorageUnavailableError,
} from "../../packages/coding-agent/src/core/storage/errors.js";
import {
	openNodeSqliteDatabase,
	wrapNodeSqliteDatabase,
} from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import type { ThreadConnection } from "../../packages/coding-agent/src/core/storage/node-sqlite-thread.js";
import { collectEverythingTracked, trackCollection } from "../helpers/collect-garbage.js";
import { makeTempDirectory, removeTempDirectory, sleep } from "../helpers/runtime.js";
import { interceptConnectionRequests } from "../helpers/sqlite-connection-requests.js";
import {
	assertBusy,
	cleanups,
	databasePath,
	HOLD_MS,
	holdLock,
	openWrapped,
	outcome,
	sharedFile,
	values,
	WRAPPED_BUSY_TIMEOUT_MS,
} from "./storage-node-sqlite-wrapped-fixtures.js";

/**
 * The longest the event loop may go without running: half the busy timeout. A statement that waits for the lock on
 * the event loop stops it for the whole busy timeout, and on a loaded Windows runner the event loop went 1.1 s without
 * a turn while a write waited off it.
 */
const MAX_EVENT_LOOP_STALL_MS = WRAPPED_BUSY_TIMEOUT_MS / 2;
/**
 * How many `[` that no `]` closes the statement of unclosed `[` holds, one per two characters. Read once, its text takes
 * milliseconds. Reading on to the end again from each `[` holds the event loop for about 16 s on an idle machine: far
 * past `MAX_EVENT_LOOP_STALL_MS`, and short enough that the test fails in seconds, not minutes.
 */
const UNCLOSED_BRACKETS = 144 * 1024;

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The longest stretch the event loop did not run while `operation` ran, in milliseconds. */
async function longestStall<T>(operation: () => Promise<T>): Promise<{ value: T; stallMs: number }> {
	const tickMs = 10;
	let last = performance.now();
	let stallMs = 0;
	const tick = () => {
		const now = performance.now();
		stallMs = Math.max(stallMs, now - last);
		last = now;
	};
	const timer = setInterval(tick, tickMs);
	try {
		const value = await operation();
		await sleep(2 * tickMs);
		tick();
		return { value, stallMs };
	} finally {
		clearInterval(timer);
	}
}

test("a wrapped write during a threaded transaction on its file waits off the event loop, then runs after it (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped } = await openWrapped(path);
	const { committed } = await holdLock(threaded);
	const { stallMs } = await longestStall(() =>
		Promise.all([wrapped.run("INSERT INTO items VALUES ('c')"), committed]),
	);
	assert.ok(stallMs < MAX_EVENT_LOOP_STALL_MS, `the event loop stalled for ${Math.round(stallMs)} ms`);
	assert.deepEqual(await values(threaded), ["a", "b", "c"]);
});

test("a wrapped script during a threaded transaction runs whole after it (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped } = await openWrapped(path);
	const { committed } = await holdLock(threaded);
	const { stallMs } = await longestStall(() =>
		Promise.all([wrapped.exec("INSERT INTO items VALUES ('c'); INSERT INTO items VALUES ('d')"), committed]),
	);
	assert.ok(stallMs < MAX_EVENT_LOOP_STALL_MS, `the event loop stalled for ${Math.round(stallMs)} ms`);
	assert.deepEqual(await values(threaded), ["a", "b", "c", "d"]);
});

test("a wrapped connection reaching the file through a linked directory waits too (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const linkParent = makeTempDirectory("atomic-wrapped-holds-link-");
	cleanups.push(() => removeTempDirectory(linkParent));
	const link = join(linkParent, "link");
	symlinkSync(join(path, ".."), link, "junction");
	const { wrapped } = await openWrapped(join(link, "shared.sqlite"));
	const { committed } = await holdLock(threaded);
	const { stallMs } = await longestStall(() =>
		Promise.all([wrapped.run("INSERT INTO items VALUES ('c')"), committed]),
	);
	assert.ok(stallMs < MAX_EVENT_LOOP_STALL_MS, `the event loop stalled for ${Math.round(stallMs)} ms`);
	assert.deepEqual(await values(threaded), ["a", "b", "c"]);
});

test("a wrapped write still waiting at its busy timeout fails as SQLite's busy handler does, off the event loop and having run nothing (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	// Long enough that half of it is room for a loaded machine's event loop, which went 0.6 s without a turn.
	const busyTimeoutMs = 3_000;
	const { wrapped } = await openWrapped(path, busyTimeoutMs);
	// What node:sqlite throws for a statement the lock refuses at once.
	const reference = new DatabaseSync(path);
	cleanups.push(() => reference.close());
	reference.exec("PRAGMA busy_timeout=0");
	const { committed, settled } = await holdLock(threaded, 2 * busyTimeoutMs);
	let refused: unknown;
	try {
		reference.prepare("INSERT INTO items VALUES ('r')").run();
	} catch (error) {
		refused = error;
	}
	const started = performance.now();
	const { value: failure, stallMs } = await longestStall(() =>
		wrapped.run("INSERT INTO items VALUES ('c')").then(
			() => undefined,
			(error: unknown) => error,
		),
	);
	const waitedMs = performance.now() - started;
	const settledAtFailure = settled();
	await committed;
	assert.equal(settledAtFailure, false, "it waited for the transaction past its busy timeout");
	assert.ok(stallMs < busyTimeoutMs / 2, `the event loop stalled for ${Math.round(stallMs)} ms`);
	assert.ok(failure instanceof StorageUnavailableError, `expected a storage failure, got ${String(failure)}`);
	assert.ok(refused instanceof Error);
	const cause = failure.cause as Error;
	assert.equal(Object.getPrototypeOf(cause), Object.getPrototypeOf(refused));
	assert.deepEqual(Object.keys(cause), Object.keys(refused));
	assert.deepEqual({ ...cause, message: cause.message }, { ...refused, message: refused.message });
	assert.ok(waitedMs >= busyTimeoutMs - 5, `it failed after ${Math.round(waitedMs)} ms`);
	assert.deepEqual(await values(threaded), ["a", "b"]);
});

test("repeated wrapped reads during a threaded transaction prepare their plan once (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped, prepared } = await openWrapped(path);
	const read = "SELECT value FROM items WHERE value = ?";
	const { committed } = await holdLock(threaded);
	assert.deepEqual(await wrapped.all(read, "x"), []);
	assert.deepEqual(await wrapped.all(read, "y"), []);
	await committed;
	assert.deepEqual(
		prepared.filter((sql) => sql.startsWith("EXPLAIN")),
		[`EXPLAIN ${read}`],
	);
	// Each call prepares its own statement once, as it always has.
	assert.deepEqual(
		prepared.filter((sql) => sql === read),
		[read, read],
	);
});

test("with no threaded transaction open, a wrapped call prepares only its own statement (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped, prepared } = await openWrapped(path);
	await threaded.transaction(async (tx) => {
		await tx.run("INSERT INTO items VALUES ('a')");
	});
	assert.deepEqual(await values(wrapped), ["a"]);
	await wrapped.run("INSERT INTO items VALUES ('c')");
	assert.deepEqual(prepared, ["SELECT value FROM items ORDER BY rowid", "INSERT INTO items VALUES ('c')"]);
});

test("a second copy of the storage module sees the transactions of the first (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	vi.resetModules();
	const copy = await import("../../packages/coding-agent/src/core/storage/node-sqlite.js");
	assert.notEqual(copy.wrapNodeSqliteDatabase, wrapNodeSqliteDatabase);
	const { wrapped } = await openWrapped(path, WRAPPED_BUSY_TIMEOUT_MS, copy.wrapNodeSqliteDatabase);
	let counted: number | undefined;
	const { committed } = await holdLock(threaded, HOLD_MS, async () => {
		// Both made before the write below is queued on the same handle.
		const [, row] = await Promise.all([
			wrapped.exec("SELECT 1"),
			wrapped.get<{ n: number }>("SELECT count(*) AS n FROM items"),
		]);
		counted = Number(row?.n);
	});
	const { stallMs } = await longestStall(() =>
		Promise.all([wrapped.run("INSERT INTO items VALUES ('c')"), committed]),
	);
	assert.ok(stallMs < MAX_EVENT_LOOP_STALL_MS, `the event loop stalled for ${Math.round(stallMs)} ms`);
	assert.equal(counted, 0);
	assert.deepEqual(await values(threaded), ["a", "b", "c"]);
});

test("a wrapped call with a NUL in a text parameter is refused at once during a threaded transaction (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped } = await openWrapped(path, 0);
	const { committed } = await holdLock(threaded);
	const failure = await wrapped.run("INSERT INTO items VALUES (?)", "x\0y").then(
		() => undefined,
		(error: unknown) => error,
	);
	await committed;
	assert.ok(failure instanceof StorageInvalidTextError, `expected the text to be refused, got ${String(failure)}`);
	assert.deepEqual(await values(threaded), ["a", "b"]);
});

test("a threaded handle dropped without closing is not kept by its connection's thread (#6081)", async () => {
	const path = databasePath();
	let thread: ThreadConnection | undefined;
	const interception = interceptConnectionRequests((request, send, connection) => {
		thread ??= connection;
		return send(request);
	});
	cleanups.push(() => interception.restore());
	const handles = trackCollection();
	await (async () => {
		const database = await openNodeSqliteDatabase(path);
		await database.exec("CREATE TABLE items (value TEXT)");
		handles.track(database);
	})();
	// The thread stays until it is closed or collected with its connection.
	cleanups.push(() => (Reflect.get(thread!, "worker") as Worker).terminate().then(() => {}));
	await collectEverythingTracked(handles);
	assert.deepEqual(handles.uncollected(), [], "the connection's thread keeps the handle");
});

test("wrapped writes queued behind a threaded transaction run one per turn of the event loop, in order (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped } = await openWrapped(path);
	// Turns of the event loop, counted by an immediate that schedules itself; calls that complete in one turn share a
	// count.
	let turn = 0;
	let counting = true;
	const count = () => {
		turn++;
		if (counting) setImmediate(count);
	};
	setImmediate(count);
	const { committed } = await holdLock(threaded);
	const completedIn: number[] = [];
	const writes = Array.from({ length: 50 }, (_, index) =>
		wrapped.run("INSERT INTO items VALUES (?)", `w${index}`).then(() => {
			completedIn.push(turn);
		}),
	);
	await Promise.all([committed, ...writes]);
	counting = false;
	const perTurn = new Map<number, number>();
	for (const each of completedIn) perTurn.set(each, (perTurn.get(each) ?? 0) + 1);
	assert.ok(Math.max(...perTurn.values()) <= 2, `${Math.max(...perTurn.values())} writes ran in one turn`);
	assert.deepEqual(await values(threaded), ["a", "b", ...Array.from({ length: 50 }, (_, index) => `w${index}`)]);
});

test("a wrapped connection opened inside a running threaded transaction's callback behaves as before (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	await threaded.run("INSERT INTO items VALUES ('before')");
	const busyTimeoutMs = 200;
	let read: string[] | undefined;
	let failure: unknown;
	let waitedMs = 0;
	await threaded.transaction(async (tx) => {
		await tx.run("INSERT INTO items VALUES ('a')");
		const { wrapped } = await openWrapped(path, busyTimeoutMs);
		read = await values(wrapped);
		const started = performance.now();
		failure = await wrapped.run("INSERT INTO items VALUES ('c')").then(
			() => undefined,
			(error: unknown) => error,
		);
		waitedMs = performance.now() - started;
	});
	assert.deepEqual(read, ["before"]);
	assert.ok(failure instanceof StorageUnavailableError, `expected SQLITE_BUSY, got ${String(failure)}`);
	assert.equal((failure.cause as { errcode?: number }).errcode, 5);
	assert.ok(waitedMs >= busyTimeoutMs - 5, `it failed after ${Math.round(waitedMs)} ms`);
	assert.deepEqual(await values(threaded), ["before", "a"]);
});

test("wrapped calls made once the queue behind a threaded transaction is empty run without waiting for turns (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped } = await openWrapped(path);
	let turn = 0;
	let counting = true;
	const count = () => {
		turn++;
		if (counting) setImmediate(count);
	};
	setImmediate(count);
	const { committed } = await holdLock(threaded);
	// One call queued behind the transaction; then, as a client that awaits each write, twenty more.
	const turns: number[] = [];
	const writes = wrapped.run("INSERT INTO items VALUES ('queued')").then(async () => {
		for (let index = 0; index < 20; index++) {
			await wrapped.run("INSERT INTO items VALUES (?)", `next${index}`);
			turns.push(turn);
		}
	});
	await Promise.all([committed, writes]);
	counting = false;
	assert.ok(new Set(turns).size <= 2, `the writes made after the queue emptied took ${new Set(turns).size} turns`);
	assert.equal((await values(threaded)).length, 2 + 1 + 20);
});

test("a wrapped call SQLite cannot prepare fails at once with its own error during a threaded transaction, as before (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped } = await openWrapped(path, 150);
	// What node:sqlite reports for each, from a connection of the test's own.
	const reference = new DatabaseSync(path);
	cleanups.push(() => reference.close());
	const calls: readonly [string, (database: SqliteDatabase) => Promise<unknown>][] = [
		["SELECT * FROM nosuch", (database) => database.all("SELECT * FROM nosuch")],
		["SELEC 1", (database) => database.get("SELEC 1")],
		["INSERT INTO nosuch VALUES (1)", (database) => database.run("INSERT INTO nosuch VALUES (1)")],
	];
	const { committed, settled } = await holdLock(threaded, 600);
	for (const [sql, call] of calls) {
		let expected: unknown;
		try {
			reference.exec(sql);
		} catch (error) {
			expected = error;
		}
		const failure = await call(wrapped).then(
			() => undefined,
			(error: unknown) => error,
		);
		assert.ok(
			failure instanceof StorageUnavailableError,
			`${sql}: expected a storage failure, got ${String(failure)}`,
		);
		const cause = failure.cause as Error & { errcode?: number };
		assert.equal(cause.message, (expected as Error).message, sql);
		assert.equal(cause.errcode, (expected as { errcode?: number }).errcode, sql);
		assert.equal(settled(), false, `${sql}: it waited for the transaction`);
	}
	await committed;
	assert.deepEqual(await values(threaded), ["a", "b"]);
});

test("a wrapped statement of many `[` that no `]` closes fails at once with SQLite's own error during a threaded transaction, without stalling the event loop", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped } = await openWrapped(path, 150);
	// Reading each `[` as the start of a name to the end of the text made the decision how to run the statement take
	// time growing with the square of its length.
	const sql = `SELECT ${"[\\".repeat(UNCLOSED_BRACKETS)}`;
	const reference = new DatabaseSync(path);
	cleanups.push(() => reference.close());
	const expected = (() => {
		try {
			reference.prepare(sql);
		} catch (error) {
			return error as Error & { errcode?: number };
		}
		throw new Error("SQLite prepared the unclosed `[`");
	})();
	const { committed, settled } = await holdLock(threaded, 600);
	const { value: failure, stallMs } = await longestStall(() =>
		wrapped.get(sql).then(
			() => undefined,
			(error: unknown) => error,
		),
	);
	assert.ok(failure instanceof StorageUnavailableError, `expected a storage failure, got ${String(failure)}`);
	const cause = failure.cause as Error & { errcode?: number };
	assert.equal(cause.message, expected.message);
	assert.equal(cause.errcode, expected.errcode);
	assert.ok(stallMs < MAX_EVENT_LOOP_STALL_MS, `the event loop stalled for ${Math.round(stallMs)} ms`);
	assert.equal(settled(), false, "it waited for the transaction");
	await committed;
	assert.deepEqual(await values(threaded), ["a", "b"]);
});

test("a wrapped statement whose text ends inside a quote, a `[` or a comment reads the names in it as before during a threaded transaction", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped, prepared } = await openWrapped(path, 150);
	// Each statement, and whether it names `changes()`, which runs it as before without listing its plan first. A quote
	// or `[` that nothing closes counts as a character of its own and the text after it is read as usual; a quote doubled
	// at the end of the text closes what the quote before it opened; a comment left open runs to the end.
	const statements: readonly (readonly [sql: string, namesChanges: boolean])[] = [
		["SELECT 1, 'changes", true],
		['SELECT 1, "changes', true],
		["SELECT 1, `changes", true],
		["SELECT 1, [changes", true],
		["SELECT [x] [changes", true],
		["SELECT 'x changes''", false],
		['SELECT "x changes""', false],
		["SELECT `x changes``", false],
		["SELECT 1 /* changes", false],
		["SELECT 1 -- changes", false],
	];
	const { committed, settled } = await holdLock(threaded, 600);
	for (const [sql] of statements) await outcome(wrapped.get(sql));
	assert.equal(settled(), false, "a call waited for the transaction");
	await committed;
	assert.deepEqual(
		statements.map(([sql]) => [sql, !prepared.includes(`EXPLAIN ${sql}`)]),
		statements.map(([sql, namesChanges]) => [sql, namesChanges]),
	);
});

test("a read or a call SQLite cannot prepare does not wait behind calls still queued after a threaded transaction (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped: writer } = await openWrapped(path);
	const { wrapped: secondWriter } = await openWrapped(path);
	const { wrapped: other } = await openWrapped(path);
	const { committed } = await holdLock(threaded);
	const perWriter = 6;
	const maxWrites = 500;
	let commitSettled = false;
	void committed.then(
		() => {
			commitSettled = true;
		},
		() => {
			commitSettled = true;
		},
	);
	let queued = 0;
	let written = 0;
	const writes: Promise<void>[] = [];
	const queueOn = (target: SqliteDatabase, prefix: string) => {
		const index = queued++;
		const write = target.run("INSERT INTO items VALUES (?)", `${prefix}${index}`).then(() => {
			written++;
			if (!commitSettled && queued < maxWrites) queueOn(target, prefix);
		});
		writes.push(write);
	};
	for (let index = 0; index < perWriter; index++) {
		queueOn(writer, "a");
		queueOn(secondWriter, "b");
	}
	// The queued writes run one per turn from the moment the transaction lets go of the lock, before its answer reaches
	// this thread, which takes file work on a loaded machine. Calls made once the first of them ran, and again once the
	// transaction's hold has closed while queued writes remain, need no lock and do not wait for them.
	await writes[0];
	const read = await other.get<{ n: number }>("SELECT count(*) AS n FROM items");
	const failure = await other.all("SELECT * FROM nosuch").then(
		() => undefined,
		(error: unknown) => error,
	);
	const writtenMeanwhile = written;
	const queuedMeanwhile = queued;
	assert.ok(writtenMeanwhile < queuedMeanwhile, "the read and the failing call waited for the queued writes");
	assert.ok(Number(read?.n) >= 2 && Number(read?.n) <= 2 + writtenMeanwhile, `it read ${read?.n} rows`);
	assert.ok(failure instanceof StorageUnavailableError);
	assert.match((failure.cause as Error).message, /no such table: nosuch/);

	await committed;
	const afterCommitRead = await other.get<{ n: number }>("SELECT count(*) AS n FROM items");
	const afterCommitFailure = await other.all("SELECT * FROM nosuch").then(
		() => undefined,
		(error: unknown) => error,
	);
	const writtenAfterCommit = written;
	const queuedAfterCommit = queued;
	assert.ok(
		writtenAfterCommit < queuedAfterCommit,
		`the post-commit read and failing call waited for the queued writes (${writtenAfterCommit}/${queuedAfterCommit})`,
	);
	assert.ok(
		Number(afterCommitRead?.n) >= 2 && Number(afterCommitRead?.n) <= 2 + writtenAfterCommit,
		`it read ${afterCommitRead?.n} rows after commit`,
	);
	assert.ok(afterCommitFailure instanceof StorageUnavailableError);
	assert.match((afterCommitFailure.cause as Error).message, /no such table: nosuch/);

	await Promise.all(writes);
});

test("wrapped writes queued after a threaded transaction commits while earlier writes remain still run one per turn (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped: writer } = await openWrapped(path);
	const { wrapped: secondWriter } = await openWrapped(path);
	const { wrapped: lateWriter } = await openWrapped(path);
	const { committed } = await holdLock(threaded);
	const perWriter = 6;
	const maxWrites = 500;
	let commitSettled = false;
	void committed.then(
		() => {
			commitSettled = true;
		},
		() => {
			commitSettled = true;
		},
	);
	let queued = 0;
	const writes: Promise<void>[] = [];
	const queueOn = (target: SqliteDatabase, prefix: string) => {
		const index = queued++;
		writes.push(
			target.run("INSERT INTO items VALUES (?)", `${prefix}${index}`).then(() => {
				if (!commitSettled && queued < maxWrites) queueOn(target, prefix);
			}),
		);
	};
	for (let index = 0; index < perWriter; index++) {
		queueOn(writer, "a");
		queueOn(secondWriter, "b");
	}
	await committed;
	let turn = 0;
	let counting = true;
	const count = () => {
		turn++;
		if (counting) setImmediate(count);
	};
	setImmediate(count);
	const completedIn: number[] = [];
	let lateWrites: Promise<void>[];
	try {
		// Both earlier writers still have queued writes waiting for their turn after the hold closes; a longer burst
		// queued now stays in the backlog and remains paced even after the earlier writers drain.
		lateWrites = Array.from({ length: 24 }, (_, index) =>
			lateWriter.run("INSERT INTO items VALUES (?)", `late${index}`).then(() => {
				completedIn.push(turn);
			}),
		);
		await Promise.all([...writes, ...lateWrites]);
	} finally {
		counting = false;
	}
	const perTurn = new Map<number, number>();
	for (const each of completedIn) perTurn.set(each, (perTurn.get(each) ?? 0) + 1);
	assert.ok(Math.max(...perTurn.values()) <= 2, `${Math.max(...perTurn.values())} post-commit writes ran in one turn`);
	assert.equal((await values(threaded)).length, 2 + writes.length + lateWrites.length);
});

test("a wrapped call whose statement no longer prepares fails at once with its own error, also after it was planned (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { raw, wrapped } = await openWrapped(path, 150);
	raw.exec("CREATE TEMP TABLE scratch (x)");
	const { committed, settled } = await holdLock(threaded, 1_200);
	// Planned while the file is held: both leave the held file alone, so both run at once.
	assert.deepEqual(await wrapped.all("SELECT x FROM scratch"), []);
	assert.deepEqual(await wrapped.run("INSERT INTO scratch VALUES (1)"), { changes: 1 });
	raw.exec("DROP TABLE temp.scratch");
	for (const call of [
		() => wrapped.all("SELECT x FROM scratch"),
		() => wrapped.run("INSERT INTO scratch VALUES (1)"),
	]) {
		const failure = await call().then(
			() => undefined,
			(error: unknown) => error,
		);
		assert.ok(failure instanceof StorageUnavailableError, `expected a storage failure, got ${String(failure)}`);
		assert.match((failure.cause as Error).message, /no such table: scratch/);
		assert.equal((failure.cause as { errcode?: number }).errcode, 1);
	}
	assert.equal(settled(), false, "a call waited for the transaction");
	await committed;
});

test("a wrapped PRAGMA during a threaded transaction gives what it gave before: one of the busy timeout, also under EXPLAIN or behind empty statements, runs at once, and one that writes the file waits for the lock (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { raw, wrapped } = await openWrapped(path, 2);
	const timeout = () => Number(raw.prepare("PRAGMA busy_timeout").get()?.timeout);
	// What SQLite does with each on a connection of the test's own.
	const reference = new DatabaseSync(":memory:");
	cleanups.push(() => reference.close());
	reference.exec("PRAGMA busy_timeout=2");
	const { committed, settled } = await holdLock(threaded, 600);
	assert.deepEqual(await wrapped.get("; PRAGMA busy_timeout"), { timeout: 2 });
	assert.deepEqual(await wrapped.get("; PRAGMA busy_timeout=7"), { timeout: 7 });
	assert.equal(timeout(), 7);
	await wrapped.all(" ;; /* x */ EXPLAIN PRAGMA busy_timeout=9");
	reference.prepare("EXPLAIN PRAGMA busy_timeout=9").all();
	assert.equal(timeout(), Number(reference.prepare("PRAGMA busy_timeout").get()?.timeout));
	assert.deepEqual(await wrapped.get("; -- before\n SELECT count(*) AS n FROM items"), { n: 0 });
	assert.equal(settled(), false, "a call waited for the transaction");
	await wrapped.exec(`PRAGMA busy_timeout=${WRAPPED_BUSY_TIMEOUT_MS}`);
	const { stallMs } = await longestStall(() => wrapped.exec("PRAGMA user_version=5"));
	assert.equal(settled(), true, "the PRAGMA that writes the file ran before the transaction ended");
	assert.ok(stallMs < MAX_EVENT_LOOP_STALL_MS, `the event loop stalled for ${Math.round(stallMs)} ms`);
	await committed;
	assert.deepEqual(await wrapped.get("PRAGMA user_version"), { user_version: 5 });
});

test("a wrapped write that reads the change counters during a threaded transaction runs once, as before (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { raw, wrapped, prepared } = await openWrapped(path, 150);
	raw.exec("CREATE TEMP TABLE scratch (x)");
	await wrapped.run("INSERT INTO scratch VALUES (1), (2), (3)");
	const { committed, settled } = await holdLock(threaded, 2_000);
	for (const sql of [
		"INSERT INTO items VALUES (changes())",
		"INSERT INTO items VALUES (total_changes())",
		"INSERT INTO items VALUES (last_insert_rowid())",
	]) {
		const { error } = await outcome(wrapped.run(sql));
		assertBusy(error, sql);
		assert.equal(prepared.filter((prepared) => prepared === sql).length, 1, `${sql} ran more than once`);
	}
	assert.equal(settled(), false, "a call waited for the transaction");
	await committed;
	assert.deepEqual(await values(threaded), ["a", "b"]);
});

test("a call on another wrapped handle of the same connection waits behind its write that waits for the lock, and sees what the write did (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { raw, wrapped } = await openWrapped(path);
	const second = wrapNodeSqliteDatabase(raw);
	cleanups.push(() => second.close());
	const { committed, settled } = await holdLock(threaded);
	const written = wrapped.run("INSERT INTO items VALUES ('c')");
	await sleep(0);
	const { value: counted, stallMs } = await longestStall(() =>
		second.get<{ n: number; total: number }>("SELECT changes() AS n, total_changes() AS total"),
	);
	assert.equal(settled(), true, "the count ran before the write it queued behind");
	assert.ok(stallMs < MAX_EVENT_LOOP_STALL_MS, `the event loop stalled for ${Math.round(stallMs)} ms`);
	assert.deepEqual(counted, { n: 1, total: 1 });
	assert.deepEqual(await written, { changes: 1 });
	await committed;
	assert.deepEqual(await values(threaded), ["a", "b", "c"]);
});

test("a wrapped statement that reads the change counters during a threaded transaction reads what it read before (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { raw, wrapped } = await openWrapped(path);
	raw.exec("CREATE TEMP TABLE scratch (x)");
	// A function of yours that reads the counters through the connection.
	raw.function("read_prior", () => Number(raw.prepare("SELECT changes() AS n").get()?.n));
	const { committed, settled } = await holdLock(threaded);
	// SQLite reads a function's name in any case, quoted or not.
	const calls = [
		"changes()",
		'"changes"()',
		"[changes]()",
		"`changes`()",
		"CHANGES()",
		"Changes()",
		'"CHANGES"()',
		"[Changes]()",
		"read_prior()",
		'"read_prior"()',
		"READ_PRIOR()",
	];
	for (const call of calls) {
		await wrapped.run("INSERT INTO scratch VALUES (1), (2), (3)");
		assert.deepEqual(await wrapped.get(`INSERT INTO scratch VALUES (${call}) RETURNING x`), { x: 3 }, call);
	}
	assert.deepEqual(await wrapped.get("SELECT changes() AS n, total_changes() AS total"), { n: 1, total: 44 });
	assert.equal(settled(), false, "a call waited for the transaction");
	await committed;
});

test("a wrapped write whose parameters SQLite cannot bind during a threaded transaction fails as before, leaving the change counters alone (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { raw, wrapped } = await openWrapped(path);
	raw.exec("CREATE TEMP TABLE scratch (x)");
	// What node:sqlite reports for the parameter, from a connection of the test's own.
	const reference = new DatabaseSync(":memory:");
	cleanups.push(() => reference.close());
	let expected: unknown;
	try {
		reference.prepare("SELECT ?").get(2n ** 80n);
	} catch (error) {
		expected = error;
	}
	const { committed, settled } = await holdLock(threaded);
	await wrapped.run("INSERT INTO scratch VALUES (1), (2), (3)");
	const { error } = await outcome(wrapped.run("INSERT INTO scratch VALUES (?)", 2n ** 80n));
	assert.ok(error instanceof StorageUnavailableError, `expected a storage failure, got ${String(error)}`);
	assert.equal((error.cause as Error).message, (expected as Error).message);
	assert.deepEqual(await wrapped.get("SELECT changes() AS n"), { n: 3 });
	assert.equal(settled(), false, "a call waited for the transaction");
	await committed;
});

test("a wrapped exec of one statement SQLite reads to the end of the text runs as that statement during a threaded transaction (#6081)", async () => {
	const { path, threaded } = await sharedFile();
	const { wrapped } = await openWrapped(path, 150);
	// What node:sqlite reports, from a connection of the test's own.
	const reference = new DatabaseSync(":memory:");
	cleanups.push(() => reference.close());
	let expected: unknown;
	try {
		reference.exec("SELECT 'unterminated");
	} catch (error) {
		expected = error;
	}
	const { committed, settled } = await holdLock(threaded, 600);
	await wrapped.exec("SELECT 1 /* unterminated");
	const { error } = await outcome(wrapped.exec("SELECT 'unterminated"));
	assert.ok(error instanceof StorageUnavailableError, `expected a storage failure, got ${String(error)}`);
	assert.equal((error.cause as Error).message, (expected as Error).message);
	assert.equal(settled(), false, "a call waited for the transaction");
	await committed;
});
