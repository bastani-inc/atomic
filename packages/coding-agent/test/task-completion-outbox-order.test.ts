import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import type { SessionManager } from "../src/core/session-manager.js";
import {
	pendingTaskCompletionIntents,
	TASK_COMPLETION_MESSAGE_TYPE,
	TaskCompletionOutbox,
} from "../src/core/tasks/completion.js";
import { OWNER, receipt, slowSession } from "./task-completion-outbox-sessions.js";

describe("completion notices on a slow store (#7111)", () => {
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
		const [first] = outbox.pending;
		// The subagent's first record is saved already; the write that saves its second one fails.
		await manager.appendCustomEntries([{ customType: "task-completion-intent", data: first }]);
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
});
