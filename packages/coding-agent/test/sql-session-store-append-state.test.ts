/**
 * #7111: a session's saved row carries its summary state, whose resume index grows with the session: a long-running
 * main session's reached 2.4 MB. Each append read it back from the database, parsed it, and wrote it again. A store
 * keeps the state of the sessions it wrote last, so an append to one of them reads none of it back, unless another
 * writer has changed the row since.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.ts";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.ts";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.ts";
import type { SqliteDatabase } from "../src/core/storage/sqlite.ts";

/** Subagent records appended before the measured append: enough that the saved state is tens of kilobytes. */
const CHILDREN = 400;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "atomic-append-state-"));
	const database = await openNodeSqliteDatabase(join(directory, "sessions.sqlite"));
	const store = await SqlSessionStore.open(database);
	cleanups.push(async () => {
		await store.close();
		await database.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const sessionId = crypto.randomUUID();
	let last: string | null = null;
	let seq = 0;
	let next = 0;
	const at = new Date(0).toISOString();
	const linked = (entry: Omit<SessionEntry, "id" | "parentId" | "timestamp">): SessionEntry => {
		const id = `e${next++}`;
		const linkedEntry = { ...entry, id, parentId: last, timestamp: at } as SessionEntry;
		last = id;
		return linkedEntry;
	};
	const message = (text: string) =>
		linked({ type: "message", message: { role: "user", content: [{ type: "text", text }], timestamp: 0 } } as never);
	const child = (n: number) =>
		linked({
			type: "custom",
			customType: "subagent-child",
			data: {
				version: 1,
				owner: { sessionId },
				childId: `child-${n}`,
				runId: `run-${n}`,
				agent: "worker",
				cwd: "/repo",
				index: n,
				state: "terminal",
				taskId: `task-${n}`,
				terminalStatus: "completed",
			},
		} as never);
	await store.create({ id: sessionId, cwd: directory, version: 4, createdAt: at } as never, [message("start")]);
	seq = 1;
	const append = async (into: SqlSessionStore, entries: SessionEntry[]) => {
		const { lastSeq } = await into.append(sessionId, entries, { expectSeq: seq });
		seq = lastSeq;
	};
	for (let n = 0; n < CHILDREN; n += 50)
		await append(
			store,
			Array.from({ length: 50 }, (_, i) => child(n + i)),
		);
	const savedState = async (from: SqliteDatabase = database) =>
		(
			(await from.get(`SELECT summary_state FROM session_sessions WHERE id = ?`, sessionId)) as {
				summary_state: string;
			}
		).summary_state;
	return { directory, database, store, sessionId, append, message, child, savedState, seq: () => seq };
}

/** How many strings at least `bytes` long `JSON.parse` reads while `run` runs. */
async function largeParses(bytes: number, run: () => Promise<void>): Promise<number> {
	const parse = JSON.parse;
	let count = 0;
	const spy = vi
		.spyOn(JSON, "parse")
		.mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
			if (typeof text === "string" && text.length >= bytes) count++;
			return parse(text, reviver);
		});
	try {
		await run();
	} finally {
		spy.mockRestore();
	}
	return count;
}

test("an append to a session this store wrote last reads none of its saved state back (#7111)", async () => {
	const { store, append, message, savedState } = await fixture();
	const state = await savedState();
	assert.ok(state.length > 20_000, `the saved state is ${state.length} bytes`);
	const parses = await largeParses(state.length / 2, () => append(store, [message("one more")]));
	assert.equal(parses, 0, "the append parsed the session's saved state");
	assert.equal(JSON.parse(await savedState()).messageCount, 2, "the append still counted its message");
});

test("an append after another store's write to the session builds on that write (#7111)", async () => {
	const { database, store, append, message, savedState } = await fixture();
	const other = await SqlSessionStore.open(database);
	cleanups.push(() => other.close());
	await append(other, [message("from the other store")]);
	await append(store, [message("from this store")]);
	assert.equal(JSON.parse(await savedState()).messageCount, 3, "both stores' messages are counted");
});

test("an append after another writer changed the saved state in place builds on the change (#7111)", async () => {
	const { database, store, append, message, savedState } = await fixture();
	// Another process rewrites the state of the same revision in place, as a rebuild of its resume index does.
	await database.run(`UPDATE session_sessions SET summary_state = json_set(summary_state, '$.messageCount', 1000)`);
	await append(store, [message("after the rewrite")]);
	assert.equal(JSON.parse(await savedState()).messageCount, 1001, "the append counted from the rewritten state");
});

test("an append after a resume rebuilt the session's resume index in place builds on the rebuilt index (#7111)", async () => {
	const { database, store, sessionId, append, message, savedState } = await fixture();
	// Another build's index, as an older client leaves one: the same revision, which this build's next resume rebuilds
	// and saves in place.
	await database.run(`UPDATE session_sessions SET summary_state = json_set(summary_state, '$.resume.version', 11)`);
	await store.readResume(sessionId);
	const rebuilt = JSON.parse(await savedState()).resume;
	await append(store, [message("after the rebuild")]);
	const after = JSON.parse(await savedState()).resume;
	assert.deepEqual(after.fields, rebuilt.fields, "the append kept the rebuilt index's records of the subagents");
	assert.equal(after.epoch, rebuilt.epoch);
});
