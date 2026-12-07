import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { describe, test, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { NOTICE_OVERDUE_MS, pendingTaskCompletionIntents, TaskCompletionOutbox } from "../src/core/tasks/completion.js";
import { OWNER, receipt, slowSession } from "./task-completion-outbox-sessions.js";

/** How many tasks finish, and how often. */
const FINISHED = 30;
const FINISHED_PER_SECOND = 15;
/** How long after the last task finished its notice may still wait. One notice at a time would take 4 s here. */
const LAG_BUDGET_MS = 1_500;
const DELIVERY_TIMEOUT_MS = 20_000;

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
});

describe("each session's completion notices keep their order (#7111)", () => {
	const admitting = (admitted: string[]) => async (envelope: { completionId: string }) => {
		admitted.push(envelope.completionId);
		return undefined;
	};

	test("after a restart a subagent's notices keep their saved order when checking the first one fails (#7111)", async () => {
		const { manager } = await slowSession();
		const child = await SessionManager.create(manager.getSessionStore(), process.cwd());
		const childId = child.getSessionId();
		const before = new TaskCompletionOutbox(
			manager,
			() => false,
			async () => undefined,
			() => {},
			() => true,
			() => {},
			{ childRecords: () => child },
		);
		before.record(OWNER, { ...receipt(0), launchedBy: childId }, "command");
		before.record(OWNER, { ...receipt(1), launchedBy: childId }, "command");
		await child.appendCustomEntries(
			before.pending.map((envelope) => ({ customType: "task-completion-intent", data: envelope })),
		);
		const hasTaskCompletionNotice = child.hasTaskCompletionNotice.bind(child);
		let failures = 1;
		child.hasTaskCompletionNotice = (completionId) => {
			if (completionId === "completion-0" && failures-- > 0) throw new Error("the session could not be read");
			return hasTaskCompletionNotice(completionId);
		};
		const admitted: string[] = [];
		const reopened = new TaskCompletionOutbox(
			manager,
			() => true,
			admitting(admitted),
			() => {},
			() => true,
			() => {},
			{
				childRecords: () => child,
			},
		);
		reopened.adoptLaunchedIntents(childId, child);
		await reopened.flushRestored(childId);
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
