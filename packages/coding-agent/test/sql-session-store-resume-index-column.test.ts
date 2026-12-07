/**
 * #7111: a session's resume index sits in its row's `resume_index` column, which an append writes only every few
 * appends; the summary state names the seq it was folded through, and a read folds the entries after it in. These tests
 * check that whatever an append leaves, a reader that starts from the stored row resumes the session as a replay of all
 * its entries does, and that forks of it read the same windows and take the same paths as with a current index.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.ts";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.ts";
import { completeSessionForkStream } from "../src/core/storage/session/branch-fork-source.ts";
import { sessionResumeOf } from "../src/core/storage/session/session-resume.ts";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.ts";
import type { SessionRecordHeader } from "../src/core/storage/session/types.ts";

/** The most appends an index of a few kilobytes falls behind before an append writes it again. */
const SMALL_INDEX_LAG = 16;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

/** A deterministic sequence of numbers in [0, 1). */
function random(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A resume or fork window with its generation, which every store gives its own way, left out. */
function normalized(value: unknown): string {
	return JSON.stringify(value, (key, field) => (key === "epoch" ? "<epoch>" : field));
}

async function session() {
	const directory = mkdtempSync(join(tmpdir(), "atomic-resume-index-column-"));
	const database = await openNodeSqliteDatabase(join(directory, "sessions.sqlite"));
	const store = await SqlSessionStore.open(database);
	cleanups.push(async () => {
		await store.close();
		await database.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const at = new Date(0).toISOString();
	const header = { id: crypto.randomUUID(), cwd: "/repo", version: 4, createdAt: at } as SessionRecordHeader;
	const entries: SessionEntry[] = [];
	let last: string | null = null;
	let made = 0;
	const linked = (entry: object, parentId: string | null = last): SessionEntry => {
		const id = `e${++made}`;
		last = id;
		return { ...entry, id, parentId, timestamp: at } as SessionEntry;
	};
	const kinds = {
		user: (n: number) =>
			linked({
				type: "message",
				message: { role: "user", content: [{ type: "text", text: `ask ${n}` }], timestamp: n },
			}),
		assistant: (n: number) =>
			linked({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: `reply ${n}` }],
					provider: "faux",
					model: "faux-1",
					api: "faux",
					stopReason: "stop",
					usage: {
						input: n,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: n + 1,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: n,
				},
			}),
		child: (n: number, state: "running" | "terminal") =>
			linked({
				type: "custom",
				customType: "subagent-child",
				data: {
					version: 1,
					owner: { sessionId: header.id },
					childId: `child-${n}`,
					runId: `run-${n}`,
					agent: "worker",
					cwd: "/repo",
					index: n,
					state,
					...(state === "terminal" ? { taskId: `task-${n}`, terminalStatus: "completed" } : {}),
				},
			}),
		intent: (n: number) =>
			linked({ type: "custom", customType: "task-completion-intent", data: { completionId: `completion-${n}` } }),
		ack: (n: number) =>
			linked({ type: "custom", customType: "task-completion-ack", data: { completionId: `completion-${n}` } }),
		model: (n: number) => linked({ type: "model_change", provider: "faux", modelId: `faux-${n % 3}` }),
		compaction: () =>
			linked({
				type: "compaction",
				summary: "earlier work",
				firstKeptEntryId: entries.at(-3)?.id ?? entries[0]!.id,
				tokensBefore: 1000,
			}),
		/** A move of the leaf back to an earlier entry, from which the conversation goes on. */
		branch: () => {
			const target = entries.at(-5)?.id ?? entries[0]!.id;
			const move = linked({ type: "custom", customType: "atomic.leaf", data: {} }, target);
			last = target;
			return move;
		},
	};
	const first = kinds.user(0);
	await store.create(header, [first]);
	entries.push(first);
	const append = async (batch: SessionEntry[]) => {
		await store.append(header.id, batch, { expectSeq: entries.length });
		entries.push(...batch);
	};
	const row = async () => {
		const found = (await database.get(
			"SELECT summary_state, resume_index FROM session_sessions WHERE id = ?",
			header.id,
		)) as { summary_state: string; resume_index: string | null };
		return { state: JSON.parse(found.summary_state) as Record<string, unknown>, column: found.resume_index };
	};
	const reader = async () => {
		const opened = await SqlSessionStore.open(database);
		cleanups.push(() => opened.close());
		return opened;
	};
	/** Drops the stored index, so the next resume rebuilds it from every entry. */
	const dropIndex = () =>
		database.run(
			"UPDATE session_sessions SET resume_index = NULL, summary_state = json_remove(summary_state, '$.resumeAt', '$.resumeBytes') WHERE id = ?",
			header.id,
		);
	return { database, store, header, entries, kinds, append, row, reader, dropIndex };
}

/** Appends `steps` random batches of every kind of entry the resume index folds, calling `check` after each. */
async function randomAppends(
	fixture: Awaited<ReturnType<typeof session>>,
	seed: number,
	steps: number,
	check: (step: number, batch: readonly SessionEntry[]) => Promise<void>,
) {
	const next = random(seed);
	const { kinds } = fixture;
	let child = 0;
	const running: number[] = [];
	for (let step = 0; step < steps; step++) {
		const roll = next();
		const batch: SessionEntry[] = [];
		if (roll < 0.25) batch.push(kinds.assistant(step), kinds.user(step));
		else if (roll < 0.45) {
			running.push(child);
			batch.push(kinds.child(child++, "running"));
		} else if (roll < 0.65 && running.length > 0) {
			const n = running.shift()!;
			batch.push(kinds.intent(n), kinds.child(n, "terminal"));
		} else if (roll < 0.75) batch.push(kinds.ack(Math.floor(next() * Math.max(child, 1))));
		else if (roll < 0.82) batch.push(kinds.model(step));
		else if (roll < 0.87) batch.push(kinds.compaction());
		else if (roll < 0.9) batch.push(kinds.branch());
		else batch.push(...Array.from({ length: 1 + Math.floor(next() * 20) }, (_, i) => kinds.user(step * 100 + i)));
		await fixture.append(batch);
		await check(step, batch);
	}
}

test("a reader that starts from the stored row resumes the session as a replay of all its entries does, after any append (#7111)", async () => {
	const fixture = await session();
	const { header, entries, row, reader } = fixture;
	let lagged = 0;
	await randomAppends(fixture, 7111, 160, async (step) => {
		const { state, column } = await row();
		if (state.resumeAt !== undefined) {
			const at = state.resumeAt as number;
			assert.ok(column !== null, `step ${step}: the state names an index the column doesn't hold`);
			assert.equal(
				JSON.parse(column).seq,
				at,
				`step ${step}: the column holds the index of the seq the state names`,
			);
			assert.ok(
				entries.length - at < SMALL_INDEX_LAG,
				`step ${step}: the stored index is ${entries.length - at} appends behind`,
			);
			if (entries.length > at) lagged++;
		}
		if (step % 4 !== 0) return;
		const resumed = await (await reader()).readResume(header.id);
		assert.equal(
			normalized(resumed),
			normalized(sessionResumeOf(header, entries)),
			`step ${step}: the resume differs from a replay of every entry`,
		);
		// A move of the leaf to an earlier entry has every resume rebuild the index from the entries, as before.
		const moved = entries
			.slice((state.resumeAt as number | undefined) ?? 0)
			.some((entry) => (entry as { customType?: string }).customType === "atomic.leaf");
		if (state.resumeAt !== undefined && !moved && JSON.parse(column!).needsBranchRebuild !== true)
			assert.equal((await row()).column, column, `step ${step}: the resume rebuilt the index rather than fold`);
	});
	assert.ok(lagged > 50, `the stored index was behind after ${lagged} appends only`);
}, 120_000);

test("a fork window read from a stored index a few appends behind is the one a current index gives (#7111)", async () => {
	const fixture = await session();
	const { header, entries, row, reader, dropIndex } = fixture;
	await randomAppends(fixture, 7112, 60, async () => {});
	const { store, kinds, append } = fixture;
	// A resume saves an index of every entry where the appends left none, as after a move of the leaf.
	await store.readResume(header.id);
	for (let n = 0; n < 5; n++) await append([kinds.user(1000 + n)]);
	const { state } = await row();
	assert.ok(entries.length - (state.resumeAt as number) >= 5, "the stored index is behind");
	const points = [entries.at(-1)!.id, entries.at(-4)!.id, entries[Math.floor(entries.length / 2)]!.id];
	const lagging = await reader();
	const windows = [];
	for (const point of points) windows.push(normalized(await lagging.readForkWindow(header.id, point)));
	await dropIndex();
	const rebuilding = await reader();
	for (const [i, point] of points.entries())
		assert.equal(normalized(await rebuilding.readForkWindow(header.id, point)), windows[i], `the window at ${point}`);
}, 60_000);

test("a fork of the whole session shares its history without reading a row while the stored index is behind (#7111)", async () => {
	const fixture = await session();
	const { database, store, header, entries, kinds, append, row, reader } = fixture;
	for (let n = 0; n < 40; n++) await append([kinds.user(n), kinds.assistant(n)]);
	for (let n = 0; n < 5; n++) await append([kinds.user(100 + n)]);
	const { state } = await row();
	assert.ok(entries.length - (state.resumeAt as number) >= 5, "the stored index is behind");
	const epoch = state.epoch as string;
	const stream = completeSessionForkStream(header.id, epoch, entries.length);
	let streamed = false;
	const child = { ...header, id: crypto.randomUUID() };
	await store.createFork(
		child,
		{
			...stream,
			read(...args) {
				streamed = true;
				return stream.read(...args);
			},
		},
		{ store, sessionId: header.id, epoch, hashes: [], receipts: new Map() },
	);
	assert.equal(streamed, false, "the fork read the session's rows");
	const own = (await database.get("SELECT count(*) AS n FROM session_entries WHERE session_id = ?", child.id)) as {
		n: number;
	};
	assert.equal(own.n, 0, "the fork copied rows");
	const fresh = await reader();
	assert.deepEqual(
		(await fresh.load(child.id)).entries.map((entry) => entry.id),
		entries.map((entry) => entry.id),
	);
	assert.equal((await fresh.readResume(child.id)).leafId, entries.at(-1)!.id);
}, 60_000);

test("a row whose summary state names no seq for the column is read without the column's index (#7111)", async () => {
	const fixture = await session();
	const { database, header, entries, kinds, append, row, reader } = fixture;
	for (let n = 0; n < 20; n++) await append([kinds.user(n), kinds.child(n, "running")]);
	for (let n = 0; n < 5; n++) await append([kinds.child(n, "terminal")]);
	// As an older build leaves the row once it appended: its own summary state, without the seq, and the column as it
	// was, which a write of a build without the column never changes. Here the column claims to be current, as an
	// index it doesn't fold the latest entries into would.
	assert.notEqual((await row()).state.resumeAt, entries.length);
	await database.run(
		"UPDATE session_sessions SET summary_state = json_remove(summary_state, '$.resumeAt', '$.resumeBytes'), resume_index = json_set(resume_index, '$.seq', last_seq) WHERE id = ?",
		header.id,
	);
	assert.equal(normalized(await (await reader()).readResume(header.id)), normalized(sessionResumeOf(header, entries)));
}, 60_000);
