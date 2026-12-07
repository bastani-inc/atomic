import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import type { VerbatimCompactionDetails } from "../../src/core/compaction/compaction-types.js";
import { SessionManager } from "../../src/core/session-manager.ts";
import type { SqliteDatabase } from "../../src/core/storage/database.ts";
import { openNodeSqliteDatabase } from "../../src/core/storage/node-sqlite.ts";
import { JsonlSessionStore } from "../../src/core/storage/session/jsonl-session-store.ts";
import { MemorySessionStore } from "../../src/core/storage/session/memory-session-store.ts";
import { SqlSessionStore } from "../../src/core/storage/session/sql-session-store.ts";
import type { SessionStore } from "../../src/core/storage/session/types.ts";
import {
	pendingTaskCompletionIntents,
	type TaskCompletionEnvelope,
	TaskCompletionOutbox,
} from "../../src/core/tasks/completion.ts";
import type { OwnerId, Sequence, TaskId } from "../../src/core/tasks/contracts.ts";

const details: VerbatimCompactionDetails = {
	strategy: "verbatim-lines",
	promptVersion: 6,
	parameters: { compression_ratio: 0.5, preserve_recent: 2, query: "test" },
	stats: {
		linesBefore: 2,
		linesDeleted: 1,
		linesKept: 1,
		rangeCount: 1,
		tokensBefore: 100,
		tokensAfter: 50,
		percentReduction: 50,
	},
	rung: "planned",
};

function intent(completionId: string, taskId: string): TaskCompletionEnvelope {
	return {
		completionId,
		ownerId: "owner" as OwnerId,
		taskId: taskId as TaskId,
		terminalSequence: "1" as Sequence,
		result: { kind: "failed", code: "fixture", message: "done" },
		display: false,
	};
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function directory(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "tail-completions-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }));
	return dir;
}

async function sqlite(path: string): Promise<{ store: SqlSessionStore; database: SqliteDatabase }> {
	const database = await openNodeSqliteDatabase(path);
	const store = await SqlSessionStore.open(database);
	cleanups.push(async () => {
		await store.close();
		await database.close();
	});
	return { store, database };
}

const backends: Record<string, (dir: string) => Promise<SessionStore>> = {
	memory: async () => new MemorySessionStore(),
	jsonl: async (dir) => {
		const store = await JsonlSessionStore.open(join(dir, "jsonl"), { exactDirectory: true });
		cleanups.push(() => store.close());
		return store;
	},
	sqlite: async (dir) => (await sqlite(join(dir, "sessions.sqlite"))).store,
};

/** A small deterministic generator, so a failing seed replays the same history. */
function generator(seed: number): (below: number) => number {
	let state = seed >>> 0;
	return (below) => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
	};
}

/**
 * A history of messages, completion intents and acknowledgements on several branches: the writer saves an intent or
 * acknowledges a completion at its leaf, continues from an earlier entry, or compacts its branch.
 */
async function randomHistory(manager: SessionManager, seed: number, steps: number): Promise<void> {
	const pick = generator(seed);
	for (let step = 0; step < steps; step++) {
		const roll = pick(100);
		const completion = `c${pick(4)}`;
		if (roll < 30) await manager.appendMessage({ role: "user", content: `m${step}`, timestamp: step });
		else if (roll < 52) await manager.appendCustomEntry("task-completion-intent", intent(completion, `t${step}`));
		else if (roll < 74) await manager.appendCustomEntry("task-completion-ack", { completionId: completion });
		else if (roll < 88) {
			const held = manager.getEntries();
			if (held.length > 0) await manager.recordBranch(held[pick(held.length)]!.id);
		} else {
			const kept = manager.getBranch().filter((entry) => entry.type === "message");
			if (kept.length > 0) await manager.appendCompaction("compacted", kept[pick(kept.length)]!.id, 100, details);
		}
	}
	await manager.appendMessage({ role: "user", content: "last", timestamp: steps });
}

const byCompletion = (envelopes: readonly TaskCompletionEnvelope[]) =>
	[...envelopes].sort((a, b) => a.completionId.localeCompare(b.completionId));

async function restoredAdmissions(manager: SessionManager): Promise<string[]> {
	const admitted: string[] = [];
	const outbox = new TaskCompletionOutbox(
		manager,
		() => true,
		async (envelope) => {
			admitted.push(envelope.completionId);
			return undefined;
		},
	);
	await outbox.flushRestored();
	return admitted.sort();
}

for (const [backendName, backend] of Object.entries(backends)) {
	describe(`${backendName} store: task completions after a tail open`, () => {
		test("are pending exactly as a whole read finds them, across branches and compactions", async () => {
			const store = await backend(await directory());
			for (let seed = 1; seed <= 25; seed++) {
				const writer = await SessionManager.create(store, "/project");
				await randomHistory(writer, seed, 40);
				const id = writer.getSessionId();
				const entries = [...(await store.load(id)).entries];
				const whole = byCompletion(pendingTaskCompletionIntents({ getEntries: () => entries }));
				const tail = await SessionManager.open(store, id, undefined, { history: "tail" });
				assert.deepEqual(byCompletion(pendingTaskCompletionIntents(tail)), whole, `tail, seed ${seed}`);
				assert.deepEqual(byCompletion(pendingTaskCompletionIntents(writer)), whole, `writer, seed ${seed}`);
				assert.deepEqual(
					await restoredAdmissions(tail),
					whole.map(({ completionId }) => completionId),
					`restored delivery, seed ${seed}`,
				);
			}
		}, 120_000);
	});
}

async function acknowledgeCompletions(manager: SessionManager, from: number, count: number): Promise<void> {
	for (let n = from; n < from + count; n++) {
		const completionId = `completion-${n}`;
		await manager.appendCustomEntry("task-completion-intent", intent(completionId, `task-${n}`));
		await manager.appendCustomEntry("task-completion-ack", { completionId });
	}
}

describe("a session's saved row", () => {
	test("stays the same size as task completions are acknowledged (#7133)", async () => {
		const { store, database } = await sqlite(join(await directory(), "sessions.sqlite"));
		const manager = await SessionManager.create(store, "/project");
		await manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
		const size = async () =>
			(await database.get<{ bytes: number }>(
				"SELECT length(summary_state) AS bytes FROM session_sessions WHERE id = ?",
				manager.getSessionId(),
			))!.bytes;
		await acknowledgeCompletions(manager, 0, 10);
		const after10 = await size();
		await acknowledgeCompletions(manager, 10, 400);
		// Only the numbers that count entries grow by a digit or two.
		assert.ok((await size()) - after10 < 32, `grew from ${after10} to ${await size()} bytes`);
	});

	test("an earlier release's row with intent/ack pairs opens as it is and drops them on the next append (#7133)", async () => {
		const path = join(await directory(), "sessions.sqlite");
		const { store, database } = await sqlite(path);
		const manager = await SessionManager.create(store, "/project");
		const root = await manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		await acknowledgeCompletions(manager, 0, 50);
		await manager.appendCustomEntry("task-completion-intent", intent("open", "task-open"));
		// Acknowledged only on a sibling branch: the open branch must not report it pending.
		await manager.appendCustomEntry("task-completion-intent", intent("sibling", "task-sibling"));
		const a1 = await manager.appendMessage({ role: "user", content: "a1", timestamp: 2 });
		await manager.recordBranch(root);
		await manager.appendCustomEntry("task-completion-ack", { completionId: "sibling" });
		await manager.recordBranch(a1);
		await manager.appendMessage({ role: "user", content: "a2", timestamp: 3 });
		const id = manager.getSessionId();
		const row = async () =>
			(await database.get<{ summary_state: string }>("SELECT summary_state FROM session_sessions WHERE id = ?", id))!
				.summary_state;
		// The saved index: in the row's `resume_index` column where the state names its seq (#7111), else in the state.
		const savedIndex = async () => {
			const saved = (await database.get<{ summary_state: string; resume_index: string | null }>(
				"SELECT summary_state, resume_index FROM session_sessions WHERE id = ?",
				id,
			))!;
			const state = JSON.parse(saved.summary_state) as { resume?: Record<string, unknown>; resumeAt?: number };
			return (
				state.resumeAt !== undefined && saved.resume_index !== null ? JSON.parse(saved.resume_index) : state.resume
			) as Record<string, unknown>;
		};
		// A tail open saves the index the branch move left to rebuild.
		await SessionManager.open(store, id, undefined, { history: "tail" });
		// The pairs an earlier release kept: intent seq, acknowledgement seq. An earlier release keeps its index in the
		// summary state.
		const index = await savedIndex();
		assert.equal(typeof index.intents, "object");
		const { resumeAt: _at, resumeBytes: _bytes, ...state } = JSON.parse(await row()) as Record<string, unknown>;
		const earlier = JSON.stringify({
			...state,
			resume: {
				...index,
				version: 11,
				acks: Array.from({ length: 50 }, (_, n) => [2 + 2 * n, 3 + 2 * n]),
			},
		});
		await database.run("UPDATE session_sessions SET summary_state = ? WHERE id = ?", earlier, id);

		const entries = [...(await store.load(id)).entries];
		const whole = pendingTaskCompletionIntents({ getEntries: () => entries });
		assert.deepEqual(
			whole.map(({ completionId }) => completionId),
			["open"],
		);
		const tail = await SessionManager.open(store, id, undefined, { history: "tail" });
		assert.deepEqual(pendingTaskCompletionIntents(tail), whole);
		assert.equal(await row(), earlier, "the open rewrote the row");
		await tail.appendMessage({ role: "user", content: "after", timestamp: 4 });
		const saved = await row();
		assert.ok(saved.length < earlier.length);
		assert.equal("acks" in (await savedIndex()), false);
		const reopened = await SessionManager.open(store, id, undefined, { history: "tail" });
		assert.deepEqual(pendingTaskCompletionIntents(reopened), whole);
	});
});
