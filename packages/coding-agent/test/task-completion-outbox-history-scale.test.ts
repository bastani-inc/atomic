import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import type { VerbatimCompactionDetails } from "../src/core/compaction/compaction-types.js";
import { SessionManager } from "../src/core/session-manager.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { TASK_COMPLETION_MESSAGE_TYPE, TaskCompletionOutbox } from "../src/core/tasks/completion.js";
import type {
	Generation,
	OwnerId,
	Sequence,
	SettlementReceipt,
	TaskId,
	TaskResult,
} from "../src/core/tasks/contracts.js";

const OWNER = "owner-1-0" as OwnerId;
const result: TaskResult = { kind: "completed", exitCode: 0 };
/** Entries already in the session before the notices settle. */
const HISTORY_ENTRIES = 2_000;
/** Notices that settle while they cannot be admitted. */
const WAITING_NOTICES = 200;
/** Random histories the lookups are compared on, and the operations in each. */
const HISTORIES = 40;
const OPERATIONS = 60;

function receipt(index: number): SettlementReceipt {
	return {
		taskId: `task-1-0-${index}` as TaskId,
		cursor: { generation: "1" as Generation, sequence: String(index) as Sequence },
		result,
		completionId: `completion-${index}`,
	};
}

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

/** Whether the session holds the saved intent of `completionId`, read from every held entry. */
function intentInEntries(manager: SessionManager, completionId: string): boolean {
	return manager
		.getEntries()
		.some(
			(entry) =>
				entry.type === "custom" &&
				entry.customType === "task-completion-intent" &&
				(entry.data as { completionId?: unknown } | undefined)?.completionId === completionId,
		);
}

/** Whether the session holds a notice saved for `completionId`, read from every held entry. */
function noticeInEntries(manager: SessionManager, completionId: string): boolean {
	return manager
		.getEntries()
		.some(
			(entry) =>
				entry.type === "custom_message" &&
				(entry.stageAdmissionKey === completionId ||
					(entry.customType === TASK_COMPLETION_MESSAGE_TYPE &&
						(entry.details as { completionId?: unknown } | undefined)?.completionId === completionId)),
		);
}

describe("completion notices in a long session (#7111)", () => {
	test("a custom message with the intent's custom type counts as a notice by its stage-admission key, never as an intent", async () => {
		const manager = await SessionManager.create(new MemorySessionStore(), process.cwd());
		await manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
		await manager.appendCustomMessageEntry(
			"task-completion-intent",
			"an extension's message",
			false,
			{ completionId: "completion-a" },
			undefined,
			undefined,
			"stage-admission",
		);
		assert.equal(manager.hasTaskCompletionNotice("stage-admission"), true);
		assert.equal(manager.hasTaskCompletionIntent("completion-a"), false);
	});
	test("whether a notice's intent and the notice itself are saved reads the same as the whole history, across appends, clears and reopens (#7111)", async () => {
		const ids = ["completion-a", "completion-b", "completion-c"];
		const asked = [...ids, "completion-never-saved"];
		for (let seed = 1; seed <= HISTORIES; seed++) {
			const next = random(seed);
			const store = new MemorySessionStore();
			let manager = await SessionManager.create(store, process.cwd());
			await manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
			for (let step = 0; step < OPERATIONS; step++) {
				const id = ids[next(ids.length)]!;
				switch (next(10)) {
					case 0:
						await manager.appendCustomEntry("task-completion-intent", { completionId: id });
						break;
					case 1:
						await manager.appendCustomEntry("task-completion-ack", { completionId: id });
						break;
					case 2:
						// A notice admitted with others: the batch's key, and its own completion in its details.
						await manager.appendCustomMessageEntry(
							TASK_COMPLETION_MESSAGE_TYPE,
							"notice",
							false,
							{ completionId: id },
							undefined,
							undefined,
							ids[next(ids.length)],
						);
						break;
					case 3:
						await manager.appendCustomMessageEntry(
							"other-notice",
							"other",
							false,
							{ completionId: id },
							undefined,
							undefined,
							id,
						);
						break;
					case 4:
						await manager.appendCustomMessageEntry("other-notice", "other", false, { completionId: id });
						break;
					case 5:
						await manager.appendCustomEntry("other-entry", { completionId: id });
						break;
					case 6:
						await manager.appendMessage({ role: "user", content: `turn ${step}`, timestamp: step + 2 });
						break;
					case 7:
						await manager.appendCompaction("clear", null, 100, clearDetails);
						break;
					case 8:
						// An intent saved without its completion still reads the same either way.
						await manager.appendCustomEntry("task-completion-intent", {});
						break;
					default:
						manager = await SessionManager.open(store, manager.getSessionId());
				}
				for (const completionId of asked) {
					const where = `seed ${seed}, step ${step}, ${completionId}`;
					assert.equal(
						manager.hasTaskCompletionIntent(completionId),
						intentInEntries(manager, completionId),
						where,
					);
					assert.equal(
						manager.hasTaskCompletionNotice(completionId),
						noticeInEntries(manager, completionId),
						where,
					);
				}
			}
		}
	});

	test("a flush with many waiting notices does not copy the history or check the gate per notice, and each is delivered once, in order (#7111)", async () => {
		const manager = await SessionManager.create(new MemorySessionStore(), process.cwd());
		for (let index = 0; index < HISTORY_ENTRIES; index++) await manager.appendCustomEntry("earlier-work", { index });
		const gate = { open: false, reads: 0 };
		const admitted: string[] = [];
		const delivered: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async (envelope) => {
				admitted.push(envelope.completionId);
				return undefined;
			},
			(envelope) => delivered.push(envelope.completionId),
			() => {
				gate.reads++;
				return gate.open;
			},
		);
		for (let index = 0; index < WAITING_NOTICES; index++) outbox.record(OWNER, receipt(index), "command");
		await outbox.flush();
		const expected = Array.from({ length: WAITING_NOTICES }, (_, index) => `completion-${index}`);
		assert.deepEqual(
			pendingIntentIds(manager),
			expected,
			"the first flush saves every intent while the gate is shut",
		);

		gate.reads = 0;
		const historyCopies = vi.spyOn(manager, "getEntries");
		await outbox.flush();
		assert.equal(historyCopies.mock.calls.length, 0, "a flush does not copy the session history");
		assert.equal(gate.reads, 1, "nothing awaited between the notices, so the gate is read once");
		assert.equal(outbox.pending.length, WAITING_NOTICES);

		gate.open = true;
		await outbox.flush();
		await outbox.flush();
		historyCopies.mockRestore();
		assert.deepEqual(admitted, expected);
		assert.deepEqual(delivered, expected);
		assert.equal(outbox.pending.length, 0);
		assert.deepEqual(pendingIntentIds(manager), []);
	});
});

/** The completions whose saved intents have no acknowledgement, in the order they were saved. */
function pendingIntentIds(manager: SessionManager): string[] {
	const pending = new Set<string>();
	for (const entry of manager.getEntries()) {
		if (entry.type !== "custom") continue;
		const completionId = (entry.data as { completionId: string }).completionId;
		if (entry.customType === "task-completion-intent") pending.add(completionId);
		else if (entry.customType === "task-completion-ack") pending.delete(completionId);
	}
	return [...pending];
}
