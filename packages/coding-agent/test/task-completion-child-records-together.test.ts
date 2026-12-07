/**
 * The records of notices for many subagents' shells are saved in each subagent's own session: one write per session,
 * and those writes go together, so they share the store's commits as one write did when every record was in the
 * parent's session (#7111).
 */
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { type NoticeRecords, TaskCompletionOutbox } from "../src/core/tasks/completion.js";
import type { Generation, OwnerId, Sequence, SettlementReceipt, TaskId } from "../src/core/tasks/contracts.js";

const OWNER = "owner-1-0" as OwnerId;
const SUBAGENTS = 20;

function receipt(index: number): SettlementReceipt {
	return {
		taskId: `task-1-0-${index}` as TaskId,
		cursor: { generation: "1" as Generation, sequence: String(index) as Sequence },
		result: { kind: "completed", exitCode: 0 },
		completionId: `completion-${index}`,
		launchedBy: `subagent-${index}`,
	};
}

test("the notice records of many subagents' shells are written to their sessions together, not one after another (#7111)", async () => {
	const manager = await SessionManager.create(new MemorySessionStore(), process.cwd());
	const release = Promise.withResolvers<void>();
	let inFlight = 0;
	let mostInFlight = 0;
	const written: string[] = [];
	const records = (childId: string): NoticeRecords => ({
		hasTaskCompletionIntent: () => false,
		hasTaskCompletionNotice: () => false,
		appendCustomEntries: async (entries) => {
			inFlight++;
			mostInFlight = Math.max(mostInFlight, inFlight);
			await release.promise;
			inFlight--;
			for (const { customType } of entries) written.push(`${childId} ${customType}`);
		},
	});
	const outbox = new TaskCompletionOutbox(
		manager,
		() => true,
		async () => undefined,
		() => {},
		() => true,
		() => {},
		{ childRecords: records },
	);
	for (let index = 0; index < SUBAGENTS; index++) outbox.record(OWNER, receipt(index), "command");
	void outbox.flush();

	await vi.waitFor(() => assert.equal(mostInFlight, SUBAGENTS), { timeout: 2000 });
	release.resolve();
	await vi.waitFor(() => assert.deepEqual(outbox.pending, []));
	assert.equal(written.filter((line) => line.endsWith("task-completion-intent")).length, SUBAGENTS);
	assert.equal(written.filter((line) => line.endsWith("task-completion-ack")).length, SUBAGENTS);
});

test("a subagent's shell notice that waits for a later attempt has its intent saved once, not once per attempt (#7111)", async () => {
	const manager = await SessionManager.create(new MemorySessionStore(), process.cwd());
	const written: string[] = [];
	// A stopped subagent's session, which is not read: it never says it holds an intent.
	const stopped: NoticeRecords = {
		hasTaskCompletionIntent: () => false,
		hasTaskCompletionNotice: () => false,
		appendCustomEntries: async (entries) => {
			for (const { customType } of entries) written.push(customType);
		},
	};
	let attempts = 0;
	const outbox = new TaskCompletionOutbox(
		manager,
		() => true,
		async () => (++attempts < 3 ? { failed: true } : undefined),
		() => {},
		() => true,
		() => {},
		{ childRecords: async () => stopped },
	);
	outbox.record(OWNER, receipt(0), "command");

	for (let flush = 0; flush < 3; flush++) await outbox.flush();

	assert.equal(attempts, 3);
	assert.deepEqual(outbox.pending, []);
	assert.deepEqual(written, ["task-completion-intent", "task-completion-ack"]);
});
