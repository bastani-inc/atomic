import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { describe, test, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import {
	NOTICE_OVERDUE_MS,
	pendingTaskCompletionIntents,
	TASK_COMPLETION_MESSAGE_TYPE,
	TaskCompletionOutbox,
} from "../src/core/tasks/completion.js";
import type {
	Generation,
	OwnerId,
	Sequence,
	SettlementReceipt,
	TaskId,
	TaskResult,
} from "../src/core/tasks/contracts.js";

const OWNER = "owner-1-0" as OwnerId;
/** How long each write to the slow store takes, as appends did while many history searches read the same store. */
const WRITE_MS = 100;
/** How many tasks finish, and how often. */
const FINISHED = 30;
const FINISHED_PER_SECOND = 15;
/** How long after the last task finished its notice may still wait. One notice at a time would take 4 s here. */
const LAG_BUDGET_MS = 1_500;
const DELIVERY_TIMEOUT_MS = 20_000;

function receipt(index: number): SettlementReceipt {
	const result: TaskResult = { kind: "completed", exitCode: 0 };
	return {
		taskId: `task-1-0-${index}` as TaskId,
		cursor: { generation: "1" as Generation, sequence: String(index) as Sequence },
		result,
		completionId: `completion-${index}`,
	};
}

/** A session whose store takes `WRITE_MS` for every write, and can be made to refuse its next ones. */
async function slowSession() {
	const store = new MemorySessionStore();
	const manager = await SessionManager.create(store, process.cwd());
	const append = store.append.bind(store);
	const writes = { count: 0, refuse: 0 };
	store.append = (async (...args: Parameters<typeof append>) => {
		writes.count++;
		await delay(WRITE_MS);
		if (writes.refuse > 0) {
			writes.refuse--;
			throw new Error("the store refused the write");
		}
		return append(...args);
	}) as typeof store.append;
	return { manager, writes };
}

describe("completion notices on a slow store (#7111)", () => {
	test("notices of tasks finishing 15 times a second keep up with a store that takes 100 ms per write (#7111)", async () => {
		const { manager, writes } = await slowSession();
		const delivered: { id: string; at: number }[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async () => undefined,
			(envelope) => delivered.push({ id: envelope.completionId, at: performance.now() }),
		);
		writes.count = 0;
		let lastFinishedAt = 0;
		for (let index = 0; index < FINISHED; index++) {
			outbox.record(OWNER, receipt(index), "command");
			void outbox.flush();
			lastFinishedAt = performance.now();
			await delay(1000 / FINISHED_PER_SECOND);
		}
		await vi.waitFor(() => assert.equal(delivered.length, FINISHED), { timeout: DELIVERY_TIMEOUT_MS, interval: 20 });

		assert.deepEqual(
			delivered.map(({ id }) => id),
			Array.from({ length: FINISHED }, (_, index) => `completion-${index}`),
		);
		const lag = delivered.at(-1)!.at - lastFinishedAt;
		assert.ok(lag < LAG_BUDGET_MS, `the last notice was delivered ${Math.round(lag)} ms after its task finished`);
		assert.ok(writes.count < FINISHED, `${writes.count} writes for ${FINISHED} notices, not two per notice`);
		assert.deepEqual(pendingTaskCompletionIntents(manager), []);
	});

	test("a write that fails admits none of its notices, and a later flush delivers each once, in order (#7111)", async () => {
		const { manager, writes } = await slowSession();
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async (envelope) => {
				assert.ok(manager.hasTaskCompletionIntent(envelope.completionId), "a notice is admitted after its intent");
				admitted.push(envelope.completionId);
				return undefined;
			},
		);
		for (let index = 0; index < 3; index++) outbox.record(OWNER, receipt(index), "command");
		writes.refuse = 1;
		await outbox.flush();
		assert.deepEqual(admitted, []);
		assert.equal(outbox.pending.length, 3);

		await outbox.flush();
		await outbox.flush();
		assert.deepEqual(admitted, ["completion-0", "completion-1", "completion-2"]);
		assert.equal(outbox.pending.length, 0);
		assert.deepEqual(pendingTaskCompletionIntents(manager), []);
	});

	test("a notice waits when acknowledging an earlier one gives the transcript a call to wait on (#7111)", async () => {
		const { manager } = await slowSession();
		const gate = { open: true };
		const appendCustomEntries = manager.appendCustomEntries.bind(manager);
		manager.appendCustomEntries = async (entries) => {
			// While the acknowledgement is written, the transcript starts waiting on a detached call.
			if (entries.some(({ customType }) => customType === "task-completion-ack")) gate.open = false;
			return appendCustomEntries(entries);
		};
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async (envelope) => {
				admitted.push(envelope.completionId);
				return undefined;
			},
			() => {},
			() => gate.open,
		);
		outbox.record(OWNER, receipt(0), "command");
		outbox.record(OWNER, receipt(1), "command");
		// The first notice is already in the session, as when an earlier flush saved it but not its acknowledgement.
		await manager.appendCustomMessageEntry(
			TASK_COMPLETION_MESSAGE_TYPE,
			"notice",
			false,
			{ completionId: "completion-0" },
			undefined,
			undefined,
			"completion-0",
		);
		await outbox.flush();
		assert.deepEqual(admitted, [], "the second notice waits for the call");
		assert.deepEqual(
			outbox.pending.map(({ completionId }) => completionId),
			["completion-1"],
		);

		gate.open = true;
		await outbox.flush();
		assert.deepEqual(admitted, ["completion-1"]);
		assert.deepEqual(pendingTaskCompletionIntents(manager), []);
	});

	test("a steady stream of finishing tasks does not hold back the notices already gathered (#7111)", async () => {
		const { manager } = await slowSession();
		const streamed = 40;
		let recorded = 0;
		let recordedAtFirstAdmission: number | undefined;
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async () => {
				recordedAtFirstAdmission ??= recorded;
				return undefined;
			},
		);
		const appendCustomEntries = manager.appendCustomEntries.bind(manager);
		manager.appendCustomEntries = async (entries) => {
			// Another task finishes while each batch of intents is written.
			if (recorded < streamed && entries.some(({ customType }) => customType === "task-completion-intent"))
				outbox.record(OWNER, receipt(recorded++), "command");
			return appendCustomEntries(entries);
		};
		outbox.record(OWNER, receipt(recorded++), "command");
		await vi.waitFor(
			async () => {
				await outbox.flush();
				assert.equal(outbox.pending.length, 0);
			},
			{ timeout: DELIVERY_TIMEOUT_MS, interval: 50 },
		);
		assert.ok(
			recordedAtFirstAdmission !== undefined && recordedAtFirstAdmission < streamed / 4,
			`the first notice was admitted after ${recordedAtFirstAdmission} of ${streamed} tasks finished`,
		);
	});

	test("a subagent's notice waits while an earlier one of its notices could not be saved, so it gets them in order (#7111)", async () => {
		const { manager } = await slowSession();
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async (envelope) => {
				admitted.push(envelope.completionId);
				return undefined;
			},
		);
		const appendCustomEntries = manager.appendCustomEntries.bind(manager);
		let refusals = 1;
		manager.appendCustomEntries = async (entries) => {
			if (refusals > 0 && entries.some(({ customType }) => customType === "task-completion-intent")) {
				refusals--;
				// The subagent's next shell finishes while the store refuses its first notice's intent.
				outbox.record(OWNER, { ...receipt(1), launchedBy: "subagent-1" }, "command");
				throw new Error("the store refused the write");
			}
			return appendCustomEntries(entries);
		};
		outbox.record(OWNER, { ...receipt(0), launchedBy: "subagent-1" }, "command");
		await outbox.flush();
		assert.deepEqual(admitted, [], "the later notice waits for the earlier one");

		await outbox.flush();
		assert.deepEqual(admitted, ["completion-0", "completion-1"]);
		assert.deepEqual(pendingTaskCompletionIntents(manager), []);
	});

	test("a subagent's later notice waits while checking an earlier one fails, and both go in order once it passes (#7111)", async () => {
		const { manager } = await slowSession();
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async (envelope) => {
				admitted.push(envelope.completionId);
				return undefined;
			},
		);
		const hasTaskCompletionNotice = manager.hasTaskCompletionNotice.bind(manager);
		let failures = 1;
		manager.hasTaskCompletionNotice = (completionId) => {
			if (completionId === "completion-0" && failures-- > 0) throw new Error("the session could not be read");
			return hasTaskCompletionNotice(completionId);
		};
		outbox.record(OWNER, { ...receipt(0), launchedBy: "subagent-1" }, "command");
		outbox.record(OWNER, { ...receipt(1), launchedBy: "subagent-1" }, "command");
		await outbox.flush();
		assert.deepEqual(admitted, [], "the later notice waits for the earlier one");

		await outbox.flush();
		assert.deepEqual(admitted, ["completion-0", "completion-1"]);
	});

	test("a subagent's earlier notice goes on while a later one's record cannot be saved (#7111)", async () => {
		const { manager, writes } = await slowSession();
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async (envelope) => {
				admitted.push(envelope.completionId);
				return undefined;
			},
		);
		outbox.record(OWNER, { ...receipt(0), launchedBy: "subagent-1" }, "command");
		// The earlier notice's record is already saved; the later one's cannot be, every time it is tried.
		await manager.appendCustomEntry("task-completion-intent", outbox.pending[0]);
		outbox.record(OWNER, { ...receipt(1), launchedBy: "subagent-1" }, "command");
		const appendCustomEntries = manager.appendCustomEntries.bind(manager);
		manager.appendCustomEntries = async (entries) => {
			if (entries.some(({ customType }) => customType === "task-completion-intent"))
				throw new Error("the store refused the write");
			return appendCustomEntries(entries);
		};
		writes.count = 0;
		await outbox.flush();
		await outbox.flush();
		assert.deepEqual(admitted, ["completion-0"]);
		assert.deepEqual(
			outbox.pending.map(({ completionId }) => completionId),
			["completion-1"],
		);
	});

	test("a notice that waited on the transcript goes once the transcript stops waiting, even while that flush still runs (#7111)", async () => {
		const { manager } = await slowSession();
		const gate = { open: false };
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async (envelope) => {
				admitted.push(envelope.completionId);
				return undefined;
			},
			() => {},
			() => gate.open,
		);
		const appendCustomEntries = manager.appendCustomEntries.bind(manager);
		let intentWrites = 0;
		manager.appendCustomEntries = async (entries) => {
			if (entries.some(({ customType }) => customType === "task-completion-intent")) {
				intentWrites++;
				// A second task finishes while the first notice's record is saved, so the flush goes on after that notice
				// found the transcript waiting on a call.
				if (intentWrites === 1) outbox.record(OWNER, receipt(1), "command");
				// While the flush saves the second record, the call gets its result and the turn resumes: the session asks
				// for a flush, as it does then.
				if (intentWrites === 2) {
					gate.open = true;
					void outbox.flush();
				}
			}
			return appendCustomEntries(entries);
		};
		outbox.record(OWNER, receipt(0), "command");
		await outbox.flush();

		await vi.waitFor(() => assert.deepEqual(admitted, ["completion-0", "completion-1"]), { timeout: 5_000 });
		await vi.waitFor(() => assert.deepEqual(pendingTaskCompletionIntents(manager), []), { timeout: 5_000 });
	});

	test("a notice whose record could not be saved goes later without another flush (#7111)", async () => {
		const { manager, writes } = await slowSession();
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async (envelope) => {
				admitted.push(envelope.completionId);
				return undefined;
			},
		);
		outbox.record(OWNER, receipt(0), "command");
		writes.refuse = 1;
		await outbox.flush();
		assert.deepEqual(admitted, []);

		// Nothing else happens in the session: no task finishes, and no turn resumes.
		await vi.waitFor(() => assert.deepEqual(admitted, ["completion-0"]), { timeout: 5_000, interval: 50 });
		await vi.waitFor(() => assert.deepEqual(pendingTaskCompletionIntents(manager), []), { timeout: 5_000 });
	});

	test("closing the outbox cancels a pending retry, and a write that fails after the close schedules none (#7111)", async () => {
		const { manager, writes } = await slowSession();
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async (envelope) => {
				admitted.push(envelope.completionId);
				return undefined;
			},
		);
		outbox.record(OWNER, receipt(0), "command");
		writes.refuse = 1;
		await outbox.flush();
		outbox.close();
		// A write already under way when the outbox closes fails afterwards.
		outbox.record(OWNER, receipt(1), "command");
		writes.refuse = 1;
		const late = outbox.flush();
		outbox.close();
		await late;
		const attempts = writes.count;
		await delay(2_500);
		assert.equal(writes.count, attempts, "no retry writes once closed");
		assert.deepEqual(admitted, []);
	});

	test("a notice whose acknowledgement could not be saved is acknowledged later without another flush, and shown once (#7111)", async () => {
		const { manager } = await slowSession();
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async (envelope) => {
				admitted.push(envelope.completionId);
				await manager.appendCustomMessageEntry(
					TASK_COMPLETION_MESSAGE_TYPE,
					"notice",
					false,
					{ completionId: envelope.completionId },
					undefined,
					undefined,
					envelope.completionId,
				);
				return undefined;
			},
		);
		const appendCustomEntries = manager.appendCustomEntries.bind(manager);
		let refusals = 1;
		manager.appendCustomEntries = async (entries) => {
			if (refusals > 0 && entries.some(({ customType }) => customType === "task-completion-ack")) {
				refusals--;
				throw new Error("the store refused the write");
			}
			return appendCustomEntries(entries);
		};
		outbox.record(OWNER, receipt(0), "command");
		await outbox.flush();
		assert.deepEqual(admitted, ["completion-0"]);
		assert.equal(pendingTaskCompletionIntents(manager).length, 1);

		await vi.waitFor(() => assert.deepEqual(pendingTaskCompletionIntents(manager), []), {
			timeout: 5_000,
			interval: 50,
		});
		assert.deepEqual(admitted, ["completion-0"], "the notice is not shown again");
		assert.equal(outbox.pending.length, 0);
	});
});

describe("each session's completion notices keep their order (#7111)", () => {
	const admitting = (admitted: string[]) => async (envelope: { completionId: string }) => {
		admitted.push(envelope.completionId);
		return undefined;
	};

	/** Saves the notice of a completion in the session, as a flush whose acknowledgement was then lost had done. */
	const saveNotice = (manager: SessionManager, completionId: string) =>
		manager.appendCustomMessageEntry(
			TASK_COMPLETION_MESSAGE_TYPE,
			"notice",
			false,
			{ completionId },
			undefined,
			undefined,
			completionId,
		);

	test("a subagent's earlier notice goes in the same flush while its later one waits on a failed save (#7111)", async () => {
		const { manager, writes } = await slowSession();
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(manager, () => true, admitting(admitted));
		outbox.record(OWNER, { ...receipt(0), launchedBy: "subagent-1" }, "command");
		outbox.record(OWNER, { ...receipt(1), launchedBy: "subagent-1" }, "command");
		outbox.record(OWNER, receipt(2), "command");
		const [first, , own] = outbox.pending;
		// The subagent's first record is saved already. This session's own notice is saved too, with its notice, so the
		// flush acknowledges it before it admits the subagent's first one.
		await manager.appendCustomEntries([
			{ customType: "task-completion-intent", data: first },
			{ customType: "task-completion-intent", data: own },
		]);
		await saveNotice(manager, "completion-2");
		writes.refuse = 1;
		await outbox.flush();

		assert.deepEqual(admitted, ["completion-0"], "the earlier notice does not wait for the later one");
		await vi.waitFor(() => assert.deepEqual(admitted, ["completion-0", "completion-1"]), { timeout: 5_000 });
	});

	test("this session's notices keep their order when the transcript starts waiting on a call between them (#7111)", async () => {
		const { manager } = await slowSession();
		const gate = { open: true };
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			admitting(admitted),
			() => {},
			() => gate.open,
		);
		outbox.record(OWNER, receipt(0), "command");
		outbox.record(OWNER, receipt(1), "command");
		await manager.appendCustomEntry("task-completion-intent", outbox.pending[0]);
		await saveNotice(manager, "completion-0");
		const appendCustomEntries = manager.appendCustomEntries.bind(manager);
		manager.appendCustomEntries = async (entries) => {
			if (entries.some(({ customType }) => customType === "task-completion-ack") && admitted.length === 0) {
				// While the first notice is acknowledged, the transcript starts waiting on a call, and a third task finishes.
				gate.open = false;
				outbox.record(OWNER, receipt(2), "command");
			} else if (entries.some(({ customType }) => customType === "task-completion-intent") && !gate.open) {
				// While the third one's record is saved, the call gets its result.
				gate.open = true;
			}
			return appendCustomEntries(entries);
		};
		await outbox.flush();
		assert.deepEqual(admitted, [], "the third notice does not go before the second");

		await outbox.flush();
		assert.deepEqual(admitted, ["completion-1", "completion-2"]);
	});

	test("after a restart a subagent's notices keep their saved order when checking the first one fails (#7111)", async () => {
		const { manager } = await slowSession();
		const before = new TaskCompletionOutbox(
			manager,
			() => false,
			async () => undefined,
		);
		before.record(OWNER, { ...receipt(0), launchedBy: "subagent-1" }, "command");
		before.record(OWNER, { ...receipt(1), launchedBy: "subagent-1" }, "command");
		await manager.appendCustomEntries(
			before.pending.map((envelope) => ({ customType: "task-completion-intent", data: envelope })),
		);
		const hasTaskCompletionNotice = manager.hasTaskCompletionNotice.bind(manager);
		let failures = 1;
		manager.hasTaskCompletionNotice = (completionId) => {
			if (completionId === "completion-0" && failures-- > 0) throw new Error("the session could not be read");
			return hasTaskCompletionNotice(completionId);
		};
		const admitted: string[] = [];
		const reopened = new TaskCompletionOutbox(manager, () => true, admitting(admitted));
		await reopened.flushRestored();
		assert.deepEqual(admitted, [], "the second notice waits for the first");

		await vi.waitFor(() => assert.deepEqual(admitted, ["completion-0", "completion-1"]), { timeout: 5_000 });
	});

	test("a notice waits when whether the transcript can take it cannot be read, and goes once it can (#7111)", async () => {
		const { manager } = await slowSession();
		let unreadable = 1;
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			admitting(admitted),
			() => {},
			() => {
				if (unreadable-- > 0) throw new Error("the transcript could not be read");
				return true;
			},
		);
		outbox.record(OWNER, receipt(0), "command");
		await outbox.flush();
		assert.deepEqual(admitted, []);

		await vi.waitFor(() => assert.deepEqual(admitted, ["completion-0"]), { timeout: 5_000 });
	});

	test("a notice that waits past its deadline is reported overdue once, and reported delivered once when it arrives (#7111)", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const manager = await SessionManager.create(new MemorySessionStore(), process.cwd());
			const gate = { open: false };
			const reports: string[] = [];
			const outbox = new TaskCompletionOutbox(
				manager,
				() => true,
				async () => undefined,
				() => {},
				() => gate.open,
				() => {},
				{
					overdue: (envelope, waitedMs) => {
						reports.push(`overdue ${envelope.completionId} ${Math.round(waitedMs / 1000)} s`);
						return true;
					},
					recovered: (envelope, waitedMs) => {
						reports.push(`delivered ${envelope.completionId} ${Math.round(waitedMs / 1000)} s`);
					},
				},
			);
			outbox.record(OWNER, receipt(0), "command");
			await outbox.flush();
			vi.advanceTimersByTime(NOTICE_OVERDUE_MS - 1_000);
			outbox.record(OWNER, receipt(1), "command");
			await outbox.flush();
			assert.deepEqual(reports, [], "nothing is overdue before its deadline");

			vi.advanceTimersByTime(1_000);
			assert.deepEqual(reports, ["overdue completion-0 60 s"]);
			vi.advanceTimersByTime(NOTICE_OVERDUE_MS);
			assert.deepEqual(
				reports,
				["overdue completion-0 60 s", "overdue completion-1 60 s"],
				"each notice is reported once",
			);

			vi.advanceTimersByTime(4_000);
			gate.open = true;
			await outbox.flush();
			assert.deepEqual(reports.slice(2).sort(), ["delivered completion-0 124 s", "delivered completion-1 65 s"]);
			vi.advanceTimersByTime(NOTICE_OVERDUE_MS * 2);
			assert.equal(reports.length, 4, "a delivered notice is not reported again");
		} finally {
			vi.useRealTimers();
		}
	});

	test("closing the outbox stops its overdue checks (#7111)", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const manager = await SessionManager.create(new MemorySessionStore(), process.cwd());
			const asked: string[] = [];
			const outbox = new TaskCompletionOutbox(
				manager,
				() => true,
				async () => ({ saved: new Promise<void>(() => {}) }),
				() => {},
				() => false,
				() => {},
				{
					overdue: (envelope) => {
						asked.push(envelope.completionId);
						return false;
					},
				},
			);
			outbox.record(OWNER, { ...receipt(0), launchedBy: "subagent-1" }, "command");
			await outbox.flush();
			outbox.close();
			vi.advanceTimersByTime(NOTICE_OVERDUE_MS * 3);
			assert.deepEqual(asked, [], "nothing is checked once the outbox closed");
			assert.equal(vi.getTimerCount(), 0, "and no timer holds it");
		} finally {
			vi.useRealTimers();
		}
	});

	test("a notice kept for a subagent that is not running is not reported overdue, and is asked about again later (#7111)", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const manager = await SessionManager.create(new MemorySessionStore(), process.cwd());
			const subagent = { running: false };
			const asked: number[] = [];
			const reported: number[] = [];
			const outbox = new TaskCompletionOutbox(
				manager,
				() => true,
				// The subagent never takes the notice while the test runs.
				async () => ({ saved: new Promise<void>(() => {}) }),
				() => {},
				() => false,
				() => {},
				{
					overdue: (_envelope, waitedMs) => {
						asked.push(Math.round(waitedMs / 1000));
						if (!subagent.running) return false;
						reported.push(Math.round(waitedMs / 1000));
						return true;
					},
				},
			);
			outbox.record(OWNER, { ...receipt(0), launchedBy: "subagent-1" }, "command");
			await outbox.flush();
			vi.advanceTimersByTime(NOTICE_OVERDUE_MS);
			assert.deepEqual(asked, [60]);
			assert.deepEqual(reported, [], "a notice kept for a subagent that is not running is not late");

			subagent.running = true;
			vi.advanceTimersByTime(NOTICE_OVERDUE_MS);
			assert.deepEqual(asked, [60, 120]);
			assert.deepEqual(reported, [120], "once its subagent runs, it is reported with its whole wait");
			vi.advanceTimersByTime(NOTICE_OVERDUE_MS * 3);
			assert.deepEqual(reported, [120], "and only once");
		} finally {
			vi.useRealTimers();
		}
	});
});
