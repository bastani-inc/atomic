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

test("a store that keeps the state its appends left saves the same state as one that reads it back each time (#7111)", async () => {
	const at = new Date(0).toISOString();
	const sessionId = crypto.randomUUID();
	const owner = crypto.randomUUID();
	const stores = async () => {
		const directory = mkdtempSync(join(tmpdir(), "atomic-append-state-differential-"));
		const database = await openNodeSqliteDatabase(join(directory, "sessions.sqlite"));
		cleanups.push(async () => {
			await database.close();
			rmSync(directory, { recursive: true, force: true });
		});
		return { directory, database };
	};
	const kept = await stores();
	const fresh = await stores();
	const keeping = await SqlSessionStore.open(kept.database);
	cleanups.push(() => keeping.close());
	// Entries of every kind an append folds into the saved state: messages, a model change, subagent records that run
	// and end, completion intents and their acknowledgements, a compaction and a move of the leaf back to an earlier
	// entry.
	let last: string | null = null;
	let next = 0;
	const ids: string[] = [];
	const linked = (entry: object, parentId: string | null = last): SessionEntry => {
		const id = `e${next++}`;
		ids.push(id);
		last = id;
		return { ...entry, id, parentId, timestamp: at } as SessionEntry;
	};
	const user = (text: string) =>
		linked({ type: "message", message: { role: "user", content: [{ type: "text", text }], timestamp: next } });
	const assistant = (text: string) =>
		linked({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text }],
				provider: "faux",
				model: "faux-1",
				api: "faux",
				stopReason: "stop",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: next,
			},
		});
	const child = (n: number, state: "running" | "terminal") =>
		linked({
			type: "custom",
			customType: "subagent-child",
			data: {
				version: 1,
				owner: { sessionId: owner },
				childId: `child-${n}`,
				runId: `run-${n}`,
				agent: "worker",
				cwd: "/repo",
				index: n,
				state,
				...(state === "terminal" ? { taskId: `task-${n}`, terminalStatus: "completed" } : {}),
			},
		});
	const intent = (n: number) =>
		linked({ type: "custom", customType: "task-completion-intent", data: { completionId: `completion-${n}` } });
	const ack = (n: number) =>
		linked({ type: "custom", customType: "task-completion-ack", data: { completionId: `completion-${n}` } });
	const header = { id: sessionId, cwd: "/repo", version: 4, createdAt: at };
	const first = [user("start")];
	await keeping.create(header as never, first);
	{
		const store = await SqlSessionStore.open(fresh.database);
		await store.create(header as never, first);
		await store.close();
	}
	const batches: (() => SessionEntry[])[] = [];
	for (let n = 0; n < 40; n++) {
		batches.push(() => [assistant(`reply ${n}`)]);
		batches.push(() => [child(n, "running")]);
		batches.push(() => [intent(n), child(n, "terminal")]);
		if (n % 3 === 0) batches.push(() => [ack(n)]);
		if (n === 10) batches.push(() => [linked({ type: "model_change", provider: "faux", modelId: "faux-2" })]);
		if (n === 20)
			batches.push(() => [
				linked({ type: "compaction", summary: "earlier work", firstKeptEntryId: ids.at(-4)!, tokensBefore: 1000 }),
			]);
		batches.push(() => [user(`message ${n}`)]);
	}
	// A move of the leaf back to an earlier entry, from which the conversation goes on: the appends drop the resume
	// index at the branch, the next resume rebuilds it, and the appends after that keep it again.
	const branched = batches.length;
	batches.push(() => {
		const target = ids.at(-6)!;
		const move = linked({ type: "custom", customType: "atomic.leaf", data: {} }, target);
		last = target;
		return [move];
	});
	for (let n = 40; n < 50; n++) {
		batches.push(() => [assistant(`reply ${n}`)]);
		batches.push(() => [child(n, "running")]);
		batches.push(() => [intent(n), child(n, "terminal"), ack(n)]);
	}
	const normalized = async (database: SqliteDatabase) => {
		const { summary_state } = (await database.get(
			`SELECT summary_state FROM session_sessions WHERE id = ?`,
			sessionId,
		)) as { summary_state: string };
		const { epoch } = JSON.parse(summary_state) as { epoch: string };
		return summary_state.replaceAll(epoch, "<epoch>");
	};
	let seq = 1;
	for (const [step, batch] of batches.entries()) {
		const entries = batch();
		await keeping.append(sessionId, entries, { expectSeq: seq });
		const store = await SqlSessionStore.open(fresh.database);
		await store.append(sessionId, entries, { expectSeq: seq });
		seq += entries.length;
		if (step === branched + 1) {
			await keeping.readResume(sessionId);
			await store.readResume(sessionId);
		}
		await store.close();
		assert.equal(
			await normalized(kept.database),
			await normalized(fresh.database),
			`the saved states after step ${step}`,
		);
	}
	const saved = JSON.parse(await normalized(kept.database)) as { resume?: { seq: number; fields: object } };
	assert.equal(saved.resume?.seq, seq, "the saved state holds a current resume index");
	assert.ok(Object.keys(saved.resume.fields).length >= 10, "with the subagents' records");
}, 60_000);

test("an append that expects the session's generation is refused once another writer changed it in place (#7111)", async () => {
	const { database, store, sessionId, message, savedState, seq } = await fixture();
	const { epoch } = JSON.parse(await savedState()) as { epoch: string };
	const other = crypto.randomUUID();
	assert.equal(other.length, epoch.length);
	// Another process starts a new generation of the session in place: the same revision, seq and length.
	await database.run(`UPDATE session_sessions SET summary_state = json_set(summary_state, '$.epoch', ?)`, other);
	await assert.rejects(
		store.append(sessionId, [message("from the old generation")], { expectSeq: seq(), epoch }),
		(error: Error) => error.name === "SessionConflictError",
	);
	assert.equal(JSON.parse(await savedState()).epoch, other, "the new generation stands");
});
