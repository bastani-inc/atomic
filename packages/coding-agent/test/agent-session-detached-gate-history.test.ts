import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";
import { collectGarbage } from "../../../test/helpers/collect-garbage.js";
import type { VerbatimCompactionDetails } from "../src/core/compaction/compaction-types.js";
import { SessionManager } from "../src/core/session-manager.js";
import type { SessionHistoryRevision } from "../src/core/session-manager-types.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { TaskCompletionOutbox } from "../src/core/tasks/completion.js";
import type {
	Generation,
	OwnerId,
	Sequence,
	SettlementReceipt,
	TaskId,
	TaskResult,
} from "../src/core/tasks/contracts.js";
import { detachedResult, waitForCiTurn, waitTool } from "./helpers/detached-tools.js";
import { createHarness, type Harness } from "./suite/harness.js";

/** Random histories the reuse rule is checked on, the operations in each, and the points of each it is checked from. */
const HISTORIES = 30;
const OPERATIONS = 50;
/** Tasks that finish together while the transcript waits on a detached call. */
const FINISHED_TOGETHER = 500;

const harnesses: Harness[] = [];
const finishTools: Array<() => void> = [];

afterEach(async () => {
	for (const finish of finishTools.splice(0)) finish();
	for (const harness of harnesses.splice(0)) await harness.cleanup();
});

const clearDetails: VerbatimCompactionDetails = {
	strategy: "verbatim-lines",
	form: "cleared",
	promptVersion: 7,
	parameters: { query: "clear" },
	stats: {
		linesBefore: 1,
		linesDeleted: 1,
		linesKept: 0,
		rangeCount: 0,
		tokensBefore: 100,
		tokensAfter: 0,
		percentReduction: 100,
	},
};

/** A small seeded generator, so a failing history can be replayed from its seed. */
function random(seed: number): (below: number) => number {
	let state = seed >>> 0;
	return (below) => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) % below;
	};
}

/** The messages the session's projection holds now, as plain data. */
function projectedMessages(manager: SessionManager): string {
	return JSON.stringify(manager.buildSessionProjection().messages);
}

function receipt(index: number): SettlementReceipt {
	const result: TaskResult = { kind: "completed", exitCode: 0 };
	return {
		taskId: `task-1-0-${index}` as TaskId,
		cursor: { generation: "1" as Generation, sequence: String(index) as Sequence },
		result,
		completionId: `completion-${index}`,
	};
}

describe("the transcript's waiting tool turn in a long session (#7111)", () => {
	test("while only custom entries were appended along the leaf, the projection's messages are what they were (#7111)", async () => {
		let reused = 0;
		for (let seed = 1; seed <= HISTORIES; seed++) {
			const next = random(seed);
			const store = new MemorySessionStore();
			let manager = await SessionManager.create(store, process.cwd());
			const calls: string[] = [];
			const marks: { revision: SessionHistoryRevision; messages: string; length: number }[] = [];
			for (let step = 0; step < OPERATIONS; step++) {
				switch (next(10)) {
					case 0:
						await manager.appendMessage({ role: "user", content: `turn ${step}`, timestamp: step });
						break;
					case 1: {
						const call = fauxToolCall("wait_for_ci", { run: `ci-${step}` }, { id: `call-${seed}-${step}` });
						calls.push(call.id);
						await manager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
						break;
					}
					case 2:
						await manager.appendMessage({
							role: "toolResult",
							toolCallId: calls[next(Math.max(calls.length, 1))] ?? "call-none",
							toolName: "wait_for_ci",
							content: [{ type: "text", text: "passed" }],
							isError: false,
							timestamp: step,
						});
						break;
					case 3:
					case 4:
						await manager.appendCustomEntry(
							["task-completion-intent", "task-completion-ack", "subagent-child", "other"][next(4)]!,
							{ completionId: `completion-${next(3)}` },
						);
						break;
					case 5:
						await manager.appendCustomMessageEntry("task-completion", "notice", false, {
							completionId: `completion-${next(3)}`,
						});
						break;
					case 6:
						await manager.appendCompaction("clear", null, 100, clearDetails);
						break;
					case 7: {
						const entries = manager.getEntries();
						const target = entries[next(Math.max(entries.length, 1))];
						if (target) manager.branch(target.id);
						break;
					}
					case 8:
						manager = await SessionManager.open(store, manager.getSessionId());
						break;
					default:
						await manager.appendMessage(fauxAssistantMessage(`answer ${step}`));
				}
				marks.push({
					revision: manager.getHistoryRevision(),
					messages: projectedMessages(manager),
					length: manager.getEntries().length,
				});
				const now = projectedMessages(manager);
				for (const [index, mark] of marks.entries()) {
					if (!manager.onlyCustomEntriesAppendedSince(mark.revision)) continue;
					assert.equal(now, mark.messages, `seed ${seed}, step ${step}, since mark ${index}`);
					if (manager.getEntries().length > mark.length) reused++;
				}
			}
		}
		assert.ok(reused > 0, "some histories gained only custom entries after a mark");
	});

	test("reading whether the transcript waits on a call keeps nothing of the history a compaction released (#7111)", async () => {
		const tool = waitTool();
		const harness = await createHarness({ customTools: [tool.definition] });
		harnesses.push(harness);
		finishTools.push(() => tool.finish(0, "green"));
		await harness.sessionManager.appendMessage({ role: "user", content: "earlier work", timestamp: 1 });
		const released = new WeakRef(harness.sessionManager.getEntries()[0]!);
		harness.session.setToolDetachment({ afterMs: 0 });
		harness.setResponses([waitForCiTurn("ci-1")]);
		await harness.session.prompt("watch CI");
		assert.equal(harness.session.isWaitingOnDetachedResults(), true);

		await harness.sessionManager.appendCompaction("clear", null, 100, clearDetails);
		assert.ok(
			harness.sessionManager.getEntries().every((entry) => entry !== released.deref()),
			"the clear released the earlier entry from the session's window",
		);
		await collectGarbage();
		assert.equal(released.deref(), undefined, "the earlier entry is collected");
	});

	test("tasks that finish together while the transcript waits on a detached call read the transcript once, and their notices wait until the result is handed back (#7111)", async () => {
		const tool = waitTool();
		const harness = await createHarness({ customTools: [tool.definition] });
		harnesses.push(harness);
		finishTools.push(() => tool.finish(0, "green"));
		harness.session.setToolDetachment({ afterMs: 0 });
		harness.setResponses([waitForCiTurn("ci-1"), fauxAssistantMessage("ci passed")]);
		await harness.session.prompt("watch CI");
		assert.equal(harness.session.takeDetachedToolCalls().length, 1);
		assert.equal(harness.session.isWaitingOnDetachedResults(), true);

		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			harness.sessionManager,
			() => true,
			async (envelope) => {
				admitted.push(envelope.completionId);
				return undefined;
			},
			() => {},
			() => !harness.session.isWaitingOnDetachedResults(),
		);
		for (let index = 0; index < FINISHED_TOGETHER; index++)
			outbox.record("owner-1-0" as OwnerId, receipt(index), "command");
		const projections = vi.spyOn(harness.sessionManager, "buildSessionProjection");
		await outbox.flush();
		assert.ok(
			projections.mock.calls.length <= 1,
			`the flush read the transcript ${projections.mock.calls.length} times, not at most once`,
		);
		projections.mockRestore();
		assert.deepEqual(admitted, [], "nothing is admitted while the transcript waits on the call");
		assert.equal(outbox.pending.length, FINISHED_TOGETHER);
		assert.equal(harness.session.isWaitingOnDetachedResults(), true);

		await harness.session.resumeDetachedTurn([detachedResult("ci-1", "passed")]);
		assert.equal(harness.session.isWaitingOnDetachedResults(), false);
		await outbox.flush();
		assert.deepEqual(
			admitted,
			Array.from({ length: FINISHED_TOGETHER }, (_, index) => `completion-${index}`),
		);
	});
});
