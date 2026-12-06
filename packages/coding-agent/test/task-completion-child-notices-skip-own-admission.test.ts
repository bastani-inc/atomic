/**
 * A subagent's shell notice goes to that subagent's session, never into this one: it does not wait while this session
 * admits its own notices, which can take as long as its busy chat keeps them waiting. Otherwise a subagent that ends
 * meanwhile misses the notice of a shell that finished while it still ran, and gets it only on its next run (#7111).
 */
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { type AdmittedTaskCompletion, TaskCompletionOutbox } from "../src/core/tasks/completion.js";
import type { Generation, OwnerId, Sequence, SettlementReceipt, TaskId } from "../src/core/tasks/contracts.js";

const OWNER = "owner-1-0" as OwnerId;

function receipt(index: number, launchedBy?: string): SettlementReceipt {
	return {
		taskId: `task-1-0-${index}` as TaskId,
		cursor: { generation: "1" as Generation, sequence: String(index) as Sequence },
		result: { kind: "completed", exitCode: 0 },
		completionId: `completion-${index}`,
		...(launchedBy === undefined ? {} : { launchedBy }),
	};
}

test("a subagent's shell notice is handed over while this session's own notice still waits to be admitted (#7111)", async () => {
	const manager = await SessionManager.create(new MemorySessionStore(), process.cwd());
	const ownAdmission = Promise.withResolvers<void>();
	const admitted: string[][] = [];
	const outbox = new TaskCompletionOutbox(
		manager,
		() => true,
		async () => undefined,
		() => {},
		() => true,
		() => {},
		{
			admitBatch: async (envelopes): Promise<AdmittedTaskCompletion[]> => {
				admitted.push(envelopes.map(({ completionId }) => completionId));
				// This session's own notice waits for its busy chat; a subagent's is taken by the subagent at once.
				if (envelopes.some(({ launchedBy }) => launchedBy === undefined)) await ownAdmission.promise;
				return envelopes.map(() => undefined);
			},
		},
	);

	outbox.record(OWNER, receipt(1), "command");
	void outbox.flush();
	await vi.waitFor(() => assert.deepEqual(admitted, [["completion-1"]]));
	outbox.record(OWNER, receipt(2, "child-session"), "command");
	void outbox.flush();

	await vi.waitFor(() => assert.deepEqual(admitted, [["completion-1"], ["completion-2"]]), { timeout: 2000 });
	await vi.waitFor(() =>
		assert.deepEqual(
			outbox.pending.map(({ completionId }) => completionId),
			["completion-1"],
		),
	);
	ownAdmission.resolve();
	await vi.waitFor(() => assert.deepEqual(outbox.pending, []));
});
