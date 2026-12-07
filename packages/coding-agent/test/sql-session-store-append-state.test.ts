/**
 * #7111: a session's saved row carries its summary state and its resume index, which grows with the session: a
 * long-running main session's reached 2.4 MB. Each append read it back from the database, parsed it, and wrote it again.
 * A store keeps the state of the sessions it wrote last, so an append to one of them reads none of it back, unless
 * another writer has changed the row since; and the index sits in the row's `resume_index` column, which an append
 * writes only every few appends, a read folding the entries after it in.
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

async function fixture(children = CHILDREN) {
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
	for (let n = 0; n < children; n += 50)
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
	const savedIndex = async () =>
		(
			(await database.get(`SELECT resume_index FROM session_sessions WHERE id = ?`, sessionId)) as {
				resume_index: string | null;
			}
		).resume_index;
	return {
		directory,
		database,
		store,
		sessionId,
		append,
		message,
		child,
		savedState,
		savedIndex,
		seq: () => seq,
	};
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

test("an append to a session this store wrote last reads none of its saved state or index back, and leaves the index where it is (#7111)", async () => {
	const { store, append, message, savedState, savedIndex } = await fixture();
	const index = (await savedIndex())!;
	assert.ok(index.length > 20_000, `the resume index is ${index.length} bytes`);
	assert.ok((await savedState()).length < 1_000, "the summary state holds no index");
	const parses = await largeParses(index.length / 2, () => append(store, [message("one more")]));
	assert.equal(parses, 0, "the append parsed the session's resume index");
	assert.equal(await savedIndex(), index, "one append leaves the stored index as it was");
	assert.equal(JSON.parse(await savedState()).messageCount, 2, "the append still counted its message");
});

test("an append to a long session reads none of its saved index back after writes to many short sessions in between (#7111)", async () => {
	const { store, append, message, savedIndex } = await fixture(1_500);
	const index = (await savedIndex())!;
	assert.ok(index.length > 64 * 1024, `the resume index is ${index.length} bytes`);
	// A hundred short sessions written in between, as a hundred subagents' own sessions are.
	const at = new Date(0).toISOString();
	for (let n = 0; n < 100; n++)
		await store.create({ id: crypto.randomUUID(), cwd: "/repo", version: 4, createdAt: at } as never, [
			{
				type: "message",
				id: `short-${n}`,
				parentId: null,
				timestamp: at,
				message: { role: "user", content: [{ type: "text", text: "short" }], timestamp: 0 },
			} as never,
		]);
	const parses = await largeParses(index.length / 2, () => append(store, [message("after the short sessions")]));
	assert.equal(parses, 0, "the append parsed the long session's resume index");
}, 60_000);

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
	const { database, store, sessionId, append, message, savedIndex } = await fixture();
	// Another build's index: the same revision, which the next resume by a store that doesn't hold the index rebuilds
	// and saves in place.
	await database.run(`UPDATE session_sessions SET resume_index = json_set(resume_index, '$.version', 11)`);
	const resumer = await SqlSessionStore.open(database);
	cleanups.push(() => resumer.close());
	await resumer.readResume(sessionId);
	const rebuilt = JSON.parse((await savedIndex())!) as { version: number; fields: object };
	assert.notEqual(rebuilt.version, 11, "the resume saved the index it rebuilt");
	await append(store, [message("after the rebuild")]);
	const other = await SqlSessionStore.open(database);
	cleanups.push(() => other.close());
	assert.deepEqual(
		normalizedResume(await store.readResume(sessionId)),
		normalizedResume(await other.readResume(sessionId)),
		"the store that rebuilt the index and a fresh one resume the session alike",
	);
});

/** A resume with its generation, which every store gives its own way, left out. */
function normalizedResume(resume: object): string {
	return JSON.stringify(resume, (key, value) => (key === "epoch" ? "<epoch>" : value));
}

test("a resume of a session whose index is a few appends behind folds them in, and gives what a rebuild gives (#7111)", async () => {
	const { database, store, sessionId, append, message, child, savedState, savedIndex, seq } = await fixture();
	for (let n = 0; n < 5; n++) await append(store, [n % 2 ? child(CHILDREN + n) : message(`behind ${n}`)]);
	const at = JSON.parse(await savedState()).resumeAt as number;
	assert.equal(seq() - at, 5, "the stored index is five appends behind");
	const stored = await savedIndex();
	const reader = await SqlSessionStore.open(database);
	cleanups.push(() => reader.close());
	const folded = await reader.readResume(sessionId);
	assert.equal(await savedIndex(), stored, "the resume folded the entries in without rebuilding the index");
	// The same session with no stored index: the next resume rebuilds it from every entry.
	await database.run(
		`UPDATE session_sessions SET resume_index = NULL, summary_state = json_remove(summary_state, '$.resumeAt', '$.resumeBytes')`,
	);
	const rebuilder = await SqlSessionStore.open(database);
	cleanups.push(() => rebuilder.close());
	assert.equal(normalizedResume(folded), normalizedResume(await rebuilder.readResume(sessionId)));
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
		const { summary_state, resume_index } = (await database.get(
			`SELECT summary_state, resume_index FROM session_sessions WHERE id = ?`,
			sessionId,
		)) as { summary_state: string; resume_index: string | null };
		const { epoch } = JSON.parse(summary_state) as { epoch: string };
		return `${summary_state}\n${resume_index}`.replaceAll(epoch, "<epoch>");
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
	const [state, index] = (await normalized(kept.database)).split("\n") as [string, string];
	const saved = JSON.parse(index) as { seq: number; fields: object };
	assert.equal(saved.seq, JSON.parse(state).resumeAt, "the summary state names the seq of the stored index");
	assert.ok(seq - saved.seq < 16, `the stored index is ${seq - saved.seq} appends behind`);
	assert.ok(Object.keys(saved.fields).length >= 10, "with the subagents' records");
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
