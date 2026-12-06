import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { resolveSessionStore } from "../../packages/coding-agent/src/core/session-storage.js";
import type { SqliteDatabase, SqliteRow } from "../../packages/coding-agent/src/core/storage/database.js";
import { StorageSchemaVersionError } from "../../packages/coding-agent/src/core/storage/errors.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import type { ConnectionRequest } from "../../packages/coding-agent/src/core/storage/node-sqlite-thread.js";
import { SessionNotFoundError } from "../../packages/coding-agent/src/core/storage/session/errors.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";
import { interceptConnectionRequests, requestSql } from "../helpers/sqlite-connection-requests.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openStore(): Promise<{ readonly database: SqliteDatabase; readonly store: SqlSessionStore }> {
	const directory = makeTempDirectory("atomic-append-round-trips-");
	const database = await openNodeSqliteDatabase(join(directory, "store.sqlite"));
	const store = await SqlSessionStore.open(database);
	cleanups.push(async () => {
		await store.close();
		await database.close();
		removeTempDirectory(directory);
	});
	return { database, store };
}

/** Counts the waits for a connection's thread: requests sent while none was in flight. */
function countWaits() {
	const sent: ConnectionRequest[] = [];
	let inFlight = 0;
	let waits = 0;
	const interception = interceptConnectionRequests((request, send) => {
		sent.push(request);
		if (inFlight === 0) waits += 1;
		inFlight += 1;
		return send(request).finally(() => {
			inFlight -= 1;
		});
	});
	cleanups.push(() => interception.restore());
	return {
		sent,
		take() {
			const counted = waits;
			waits = 0;
			sent.length = 0;
			return counted;
		},
	};
}

const header = (id: string) => ({ id, version: 4 as const, cwd: "/work", createdAt: "2026-11-22T00:00:00.000Z" });
let nextId = 0;
function message(text: string, parentId: string | null): SessionEntry {
	nextId += 1;
	return {
		type: "message",
		id: `m${nextId}`,
		parentId,
		timestamp: "2026-11-22T00:00:01.000Z",
		message: { role: "user", content: text, timestamp: 1 },
	} as SessionEntry;
}

test("creating a session and appending to it each wait for the connection's thread twice (#6560)", async () => {
	const { store } = await openStore();
	const waits = countWaits();
	const created = await store.create(header("s1"), []);
	// The write lock with the version check and the session's lookup; the session's row with the commit.
	assert.deepEqual(
		waits.sent.map((request) => request.kind),
		["begin", "sequence"],
	);
	assert.equal(waits.take(), 2);
	const first = message("first", null);
	const appended = await store.append("s1", [first], { expectSeq: created.lastSeq, epoch: created.epoch });
	// The write lock with the version check and the session's row; its rows with their search texts and the commit.
	const [begin, rows] = waits.sent;
	assert.deepEqual(
		begin?.kind === "begin" ? begin.statements?.map(({ sql }) => sql.split(" ").slice(0, 2).join(" ")) : begin,
		["SELECT schema_version", "SELECT header_json,"],
	);
	assert.equal(rows?.kind === "sequence" ? rows.statements.at(-1)?.sql : rows, "COMMIT");
	assert.equal(waits.take(), 2);
	await store.append("s1", [message("second", first.id), message("third", first.id)], {
		expectSeq: appended.lastSeq,
		epoch: created.epoch,
	});
	assert.equal(waits.take(), 2);
	const loaded = await store.load("s1");
	assert.deepEqual(
		loaded.entries.map((entry) =>
			entry.type === "message" && "content" in entry.message ? entry.message.content : "",
		),
		["first", "second", "third"],
	);
});

test("an append to a session of the default store waits for the connection's thread as often as on its database alone", async () => {
	const root = makeTempDirectory("atomic-append-round-trips-default-");
	const cwd = join(root, "project");
	mkdirSync(cwd);
	const store = await resolveSessionStore(cwd, { agentDir: join(root, "agent"), settings: {} });
	cleanups.push(async () => {
		await store.close();
		removeTempDirectory(root);
	});
	const created = await store.create(header("s1"), []);
	const waits = countWaits();
	const first = message("first", null);
	await store.append("s1", [first], { expectSeq: created.lastSeq, epoch: created.epoch });
	// The write lock with the version check and the session's row; its rows with their search texts and the commit.
	assert.equal(waits.take(), 2);
	await store.append("s1", [message("second", first.id)], { expectSeq: created.lastSeq + 1 });
	assert.equal(waits.take(), 2);
	assert.deepEqual(
		(await store.load("s1")).entries.map((entry) =>
			entry.type === "message" && "content" in entry.message ? entry.message.content : "",
		),
		["first", "second"],
	);
});

test("an append to a database a newer build upgraded fails as newer before anything is written, whatever else it meets", async () => {
	const { database, store } = await openStore();
	const created = await store.create(header("s1"), []);
	await database.run("UPDATE session_meta SET schema_version = 99");
	const waits = countWaits();
	await assert.rejects(
		store.append("s1", [message("lost", null)], { expectSeq: created.lastSeq, epoch: created.epoch }),
		StorageSchemaVersionError,
	);
	// The session the append names is gone too: still the version is what is reported.
	await database.run("DELETE FROM session_sessions WHERE id = 's1'");
	await assert.rejects(store.append("s1", [message("lost", null)], { expectSeq: 0 }), StorageSchemaVersionError);
	await assert.rejects(store.create(header("s2"), [message("lost", null)]), StorageSchemaVersionError);
	const writes = waits.sent.filter(
		(request) =>
			request.kind === "sequence" ||
			(/^\s*(INSERT|UPDATE|DELETE)/i.test(requestSql(request) ?? "") &&
				requestSql(request) !== "DELETE FROM session_sessions WHERE id = 's1'"),
	);
	assert.deepEqual(writes, [], "nothing was sent to be written once the version was known");
	await database.run("UPDATE session_meta SET schema_version = 1");
	const rows = await database.get<SqliteRow & { n: number }>("SELECT count(*) AS n FROM session_entries");
	assert.equal(rows?.n, 0);
	await assert.rejects(store.append("s1", [message("lost", null)], { expectSeq: 0 }), SessionNotFoundError);
});

/** The bytes a request to the connection's thread carries in its statements' text and parameters. */
function requestBytes(request: ConnectionRequest): number {
	const statements =
		request.kind === "sequence"
			? request.statements
			: request.kind === "run" || request.kind === "get" || request.kind === "all"
				? [request]
				: [];
	let bytes = 0;
	for (const { sql, params } of statements) {
		// A sequence request carries a statement's text once for a run of statements with the same text.
		bytes += sql?.length ?? 0;
		for (const value of params)
			bytes += typeof value === "string" ? value.length : value instanceof Uint8Array ? value.byteLength : 8;
	}
	return bytes;
}

test("a large write sends its entries a few at a time as it makes them, not all in one request", async () => {
	const { store } = await openStore();
	let largest = 0;
	const interception = interceptConnectionRequests((request, send) => {
		largest = Math.max(largest, requestBytes(request));
		return send(request);
	});
	cleanups.push(() => interception.restore());
	const entries: SessionEntry[] = [];
	for (let index = 0; index < 24; index++)
		entries.push(message(`${index}`.padEnd(400 * 1024, "x"), entries.at(-1)?.id ?? null));
	const created = await store.create(header("bulk"), entries);
	assert.equal(created.lastSeq, 24);
	await store.append("bulk", [message("then one more", entries.at(-1)!.id)], {
		expectSeq: created.lastSeq,
		epoch: created.epoch,
	});
	// About 9.6 MiB of entries: no request carries more than one batch's worth and the entry that ended it.
	assert.ok(largest < 2 * 1024 * 1024, `the largest request carried ${largest} bytes`);
	assert.equal((await store.load("bulk")).entries.length, 25);
});

test("a large write makes each entry's statements only when it reaches them", async () => {
	const { store } = await openStore();
	const events: string[] = [];
	const interception = interceptConnectionRequests((request, send) => {
		if (request.kind === "run" || request.kind === "sequence") events.push("request");
		return send(request);
	});
	cleanups.push(() => interception.restore());
	const entries: SessionEntry[] = [];
	for (let index = 0; index < 24; index++) {
		const entry = message(`${index}`.padEnd(400 * 1024, "x"), entries.at(-1)?.id ?? null);
		// Encoding an entry for its row reads its message; the entries before the first request were encoded up front.
		let encoded = false;
		entries.push(
			Object.assign(entry, {
				toJSON() {
					if (!encoded) events.push(`encode ${index}`);
					encoded = true;
					const { toJSON: _ignored, ...plain } = this as typeof entry & { toJSON: unknown };
					return plain;
				},
			}),
		);
	}
	await store.create(header("lazy"), entries);
	const first = events.indexOf("request");
	assert.ok(first >= 0);
	const encodedFirst = events.slice(0, first).filter((event) => event.startsWith("encode")).length;
	assert.ok(encodedFirst <= 4, `${encodedFirst} of 24 entries were encoded before the first statement was sent`);
	assert.equal((await store.load("lazy")).entries.length, 24);
});

test("an append whose session row cannot be saved writes none of its entries", async () => {
	const { database, store } = await openStore();
	const created = await store.create(header("refused"), []);
	const first = message("first", null);
	const saved = await store.append("refused", [first], { expectSeq: created.lastSeq, epoch: created.epoch });
	// The session row's write, the first statement of the append's batch, fails as a constraint refuses it.
	await database.exec(
		"CREATE TRIGGER refuse_row BEFORE UPDATE ON session_sessions BEGIN SELECT RAISE(ABORT, 'row refused'); END",
	);
	await assert.rejects(
		store.append("refused", [message("second", first.id), message("third", first.id)], {
			expectSeq: saved.lastSeq,
			epoch: created.epoch,
		}),
		/row refused/,
	);
	await database.exec("DROP TRIGGER refuse_row");
	const rows = await database.get<SqliteRow & { n: number }>(
		"SELECT count(*) AS n FROM session_entries WHERE session_id = 'refused'",
	);
	assert.equal(rows?.n, 1, "none of the refused append's entries were written");
	const loaded = await store.load("refused");
	assert.deepEqual(
		loaded.entries.map((entry) => entry.id),
		[first.id],
	);
});
