import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { pendingTaskCompletionIntents } from "../../src/core/tasks/completion.ts";
import { cleanups, directory, intent, sqlite } from "./tail-resume-histories.js";

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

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
