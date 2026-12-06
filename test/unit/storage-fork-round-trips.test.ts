import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import type { SqliteDatabase, SqliteRow } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import type { ConnectionRequest } from "../../packages/coding-agent/src/core/storage/node-sqlite-thread.js";
import { SessionNotFoundError } from "../../packages/coding-agent/src/core/storage/session/errors.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";
import { interceptConnectionRequests } from "../helpers/sqlite-connection-requests.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openStore(): Promise<{ readonly database: SqliteDatabase; readonly store: SqlSessionStore }> {
	const directory = makeTempDirectory("atomic-fork-round-trips-");
	const database = await openNodeSqliteDatabase(join(directory, "store.sqlite"));
	const store = await SqlSessionStore.open(database);
	cleanups.push(async () => {
		await store.close();
		await database.close();
		removeTempDirectory(directory);
	});
	return { database, store };
}

const header = (id: string, parentSession?: string) => ({
	id,
	version: 4 as const,
	cwd: "/work",
	createdAt: "2026-12-06T00:00:00.000Z",
	...(parentSession === undefined ? {} : { parentSession }),
});

function message(id: string, parentId: string | null, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-12-06T00:00:01.000Z",
		message: { role: "user", content: text, timestamp: 1 },
	} as SessionEntry;
}

/**
 * A parent of `count` entries in one chain, and what a fork of it stores: every other entry as the parent stores it,
 * and the rest edited, so the fork stores half its rows itself, each between rows it shares.
 */
async function parentAndFork(store: SqlSessionStore, count: number) {
	const parent = Array.from({ length: count }, (_, index) =>
		message(`p${index}`, index === 0 ? null : `p${index - 1}`, `turn ${index}`),
	);
	const created = await store.create(header("parent"), parent);
	const fork = parent.map((entry, index) =>
		index % 2 === 0 ? entry : message(entry.id, entry.parentId, `turn ${index}, as the fork carries it`),
	);
	const source = { store, sessionId: "parent", epoch: created.epoch, receipts: new Map(), hashes: [] };
	return { parent, fork, source };
}

/** The requests sent to connections' threads while `body` runs, and the waits for them: those sent while none was out. */
async function watchRequests<T>(
	body: () => Promise<T>,
): Promise<{ value: T; sent: ConnectionRequest[]; waits: number }> {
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
	try {
		return { value: await body(), sent, waits };
	} finally {
		interception.restore();
	}
}

const texts = (entries: readonly SessionEntry[]) =>
	entries.map((entry) => (entry.type === "message" && "content" in entry.message ? entry.message.content : ""));

test("a fork that stores hundreds of rows of its own waits for the connection's thread twice: its start, then its rows with the commit (#7133)", async () => {
	const { store } = await openStore();
	const { fork, source } = await parentAndFork(store, 600);
	const { value, sent, waits } = await watchRequests(() => store.createFork(header("child", "parent"), fork, source));
	assert.equal(value?.lastSeq, 600);
	// The write lock with the reads that find the parent; every row the fork stores, its segments and links, and the
	// commit, in one request: the lock is never held while the thread waits for the calling thread.
	assert.deepEqual(
		sent.map((request) => request.kind),
		["begin", "sequence"],
	);
	assert.equal(waits, 2);
	const last = sent[1];
	assert.ok(last?.kind === "sequence");
	assert.ok(last.statements.length > 256, `${last.statements.length} statements`);
	assert.equal(last.statements.at(-1)?.sql, "COMMIT");
	assert.deepEqual(texts((await store.load("child")).entries), texts(fork));
	assert.deepEqual(texts((await store.load("parent")).entries).slice(0, 2), ["turn 0", "turn 1"]);
});

test("a fork whose rows fail to write leaves no child behind, and the same fork then succeeds (#7133)", async () => {
	const { database, store } = await openStore();
	const { fork, source } = await parentAndFork(store, 600);
	const interception = interceptConnectionRequests((request, send) => {
		if (request.kind !== "sequence" || request.statements.at(-1)?.sql !== "COMMIT") return send(request);
		// A statement that fails as the thread reaches it, after hundreds of the fork's rows and before the commit.
		const statements = [...request.statements];
		statements.splice(statements.length - 1, 0, { sql: "INSERT INTO absent (value) VALUES (?)", params: [1] });
		return send({ ...request, statements });
	});
	await assert.rejects(store.createFork(header("child", "parent"), fork, source), /absent/);
	interception.restore();
	await assert.rejects(store.load("child"), SessionNotFoundError);
	for (const table of ["session_entries", "session_search_texts", "session_fork_segments", "session_fork_lineage"]) {
		const row = await database.get<SqliteRow & { n: number }>(
			`SELECT count(*) AS n FROM ${table} WHERE session_id = 'child'`,
		);
		assert.equal(row?.n, 0, table);
	}
	await store.createFork(header("child", "parent"), fork, source);
	assert.deepEqual(texts((await store.load("child")).entries), texts(fork));
});
