import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, test, vi } from "vitest";
import type { AgentSessionInternalSurface } from "../src/core/agent-session-methods.ts";
import type { ToolDefinition } from "../src/core/extensions/index.js";
import { SessionManager } from "../src/core/session-manager.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import {
	type NoticeRecords,
	pendingTaskCompletionIntents,
	TASK_COMPLETION_MESSAGE_TYPE,
	TaskCompletionOutbox,
} from "../src/core/tasks/completion.js";
import type { TaskId } from "../src/core/tasks/contracts.js";
import { waitTool } from "./helpers/detached-tools.js";
import { createHarness, type Harness } from "./suite/harness.js";
import { OWNER, receipt } from "./task-completion-outbox-sessions.js";

const harnesses: Harness[] = [];
afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()?.cleanup();
});

describe("task completion live liveness", () => {
	test("continuous arrivals after a transient hold do not trap deliver() in an intent-only livelock", async () => {
		const manager = await SessionManager.create(new MemorySessionStore(), process.cwd());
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

		const STREAM_COUNT = 30;
		let next = 0;
		let recordedAtFirstAdmit: number | undefined;
		const appendCustomEntries = manager.appendCustomEntries.bind(manager);
		manager.appendCustomEntries = async (entries, holds) => {
			if (entries.some(({ customType }) => customType === "task-completion-intent")) {
				// After notice 0 is recorded while the gate is shut, open the gate and keep
				// streaming new completions during every intent write.
				if (next === 2) gate.open = true;
				if (next < STREAM_COUNT) {
					outbox.record(OWNER, receipt(next++), "command");
					void outbox.flush();
				}
			}
			const result = await appendCustomEntries(entries, holds);
			if (admitted.length > 0 && recordedAtFirstAdmit === undefined) recordedAtFirstAdmit = next;
			return result;
		};

		outbox.record(OWNER, receipt(next++), "command");
		await outbox.flush();
		await vi.waitFor(() => assert.equal(admitted.length, STREAM_COUNT), { timeout: 5_000, interval: 20 });
		outbox.close();

		assert.deepEqual(
			admitted,
			Array.from({ length: STREAM_COUNT }, (_, index) => `completion-${index}`),
		);
		assert.deepEqual(pendingTaskCompletionIntents(manager), []);
		// Notices must start admitting well before the arrival stream stops: a livelock
		// saves every intent until next === STREAM_COUNT before admitting the first one.
		assert.ok(
			recordedAtFirstAdmit !== undefined && recordedAtFirstAdmit < STREAM_COUNT / 2,
			`first notice was admitted only after ${recordedAtFirstAdmit} of ${STREAM_COUNT} streamed arrivals`,
		);
	});

	test("a stalled child acknowledgement never blocks parent or sibling child intents, admissions, or acks", async () => {
		const store = new MemorySessionStore();
		const parent = await SessionManager.create(store, process.cwd());
		const child2 = await SessionManager.create(store, process.cwd());
		const child1AckStarted = Promise.withResolvers<void>();
		const child1AckGate = Promise.withResolvers<void>();
		const child1Records: NoticeRecords = {
			hasTaskCompletionIntent: () => false,
			hasTaskCompletionNotice: () => false,
			appendCustomEntries: async (entries) => {
				if (entries.some(({ customType }) => customType === "task-completion-ack")) {
					child1AckStarted.resolve();
					await child1AckGate.promise;
				}
			},
		};
		const delivered: string[] = [];
		const outbox = new TaskCompletionOutbox(
			parent,
			() => true,
			async () => undefined,
			({ completionId }) => delivered.push(completionId),
			() => true,
			() => {},
			{
				childRecords: (childId) =>
					childId === "child-1" ? child1Records : childId === "child-2" ? child2 : undefined,
			},
		);

		outbox.record(OWNER, { ...receipt(1), launchedBy: "child-1" }, "command");
		void outbox.flush();
		await child1AckStarted.promise;

		// While child-1's ack write is hung, parent notices and sibling child-2 notices must complete end-to-end.
		outbox.record(OWNER, receipt(2), "agent");
		outbox.record(OWNER, receipt(3), "agent");
		outbox.record(OWNER, { ...receipt(4), launchedBy: "child-2" }, "command");
		void outbox.flush();

		await vi.waitFor(
			() => {
				assert.ok(delivered.includes("completion-2"), "own-1 delivered while child-1 ack is hung");
				assert.ok(delivered.includes("completion-3"), "own-2 delivered while child-1 ack is hung");
				assert.ok(delivered.includes("completion-4"), "child-2 delivered while child-1 ack is hung");
			},
			{ timeout: 1_500, interval: 20 },
		);
		assert.deepEqual(pendingTaskCompletionIntents(parent), []);
		assert.deepEqual(pendingTaskCompletionIntents(child2), []);

		child1AckGate.resolve();
		await vi.waitFor(() => assert.ok(delivered.includes("completion-1")), { timeout: 1_500, interval: 20 });
		outbox.close();
	});

	test("a stalled child intent write never blocks a sibling child or the parent", async () => {
		const store = new MemorySessionStore();
		const parent = await SessionManager.create(store, process.cwd());
		const child2 = await SessionManager.create(store, process.cwd());
		const child1IntentStarted = Promise.withResolvers<void>();
		const child1IntentGate = Promise.withResolvers<void>();
		const child1Records: NoticeRecords = {
			hasTaskCompletionIntent: () => false,
			hasTaskCompletionNotice: () => false,
			appendCustomEntries: async (entries) => {
				if (entries.some(({ customType }) => customType === "task-completion-intent")) {
					child1IntentStarted.resolve();
					await child1IntentGate.promise;
				}
			},
		};
		const delivered: string[] = [];
		const outbox = new TaskCompletionOutbox(
			parent,
			() => true,
			async () => undefined,
			({ completionId }) => delivered.push(completionId),
			() => true,
			() => {},
			{
				childRecords: (childId) =>
					childId === "child-1" ? child1Records : childId === "child-2" ? child2 : undefined,
			},
		);

		outbox.record(OWNER, { ...receipt(1), launchedBy: "child-1" }, "command");
		void outbox.flush();
		await child1IntentStarted.promise;

		outbox.record(OWNER, { ...receipt(2), launchedBy: "child-2" }, "command");
		outbox.record(OWNER, { ...receipt(3), launchedBy: "own" }, "command");
		outbox.record(OWNER, receipt(4), "agent");
		void outbox.flush();

		await vi.waitFor(
			() => {
				assert.ok(delivered.includes("completion-2"), "child-2 delivered while child-1 intent is hung");
				assert.ok(delivered.includes("completion-3"), "child named 'own' delivered independently");
				assert.ok(delivered.includes("completion-4"), "parent delivered while child-1 intent is hung");
			},
			{ timeout: 1_500, interval: 20 },
		);

		child1IntentGate.resolve();
		await vi.waitFor(() => assert.ok(delivered.includes("completion-1")), { timeout: 1_500, interval: 20 });
		outbox.close();
	});

	test("a stalled child during flushRestored() never blocks parent or sibling restored completions", async () => {
		const store = new MemorySessionStore();
		const parent = await SessionManager.create(store, process.cwd());
		const child2 = await SessionManager.create(store, process.cwd());
		const parentId = parent.getSessionId();
		await parent.appendCustomEntry("task-completion-intent", {
			completionId: "restored-own",
			ownerId: OWNER,
			taskId: "task-1-0-1",
			terminalSequence: "1",
			result: { kind: "completed", exitCode: 0 },
			display: false,
			taskKind: "agent",
		});
		await child2.appendCustomEntry("task-completion-intent", {
			completionId: "restored-child2",
			ownerId: OWNER,
			taskId: "task-1-0-2",
			terminalSequence: "2",
			result: { kind: "completed", exitCode: 0 },
			display: false,
			taskKind: "command",
			launchedBy: "child-2",
			launchedIn: parentId,
		});
		const child1Source = await SessionManager.create(store, process.cwd());
		await child1Source.appendCustomEntry("task-completion-intent", {
			completionId: "restored-child1",
			ownerId: OWNER,
			taskId: "task-1-0-3",
			terminalSequence: "3",
			result: { kind: "completed", exitCode: 0 },
			display: false,
			taskKind: "command",
			launchedBy: "child-1",
			launchedIn: parentId,
		});
		const child1Gate = Promise.withResolvers<void>();
		// Stopped child sessions return false for hasTaskCompletionIntent (matching child-notice-records.ts).
		const child1Records: NoticeRecords = {
			hasTaskCompletionIntent: () => false,
			hasTaskCompletionNotice: () => false,
			appendCustomEntries: async () => {
				await child1Gate.promise;
			},
		};
		const restoredDelivered: string[] = [];
		const outbox = new TaskCompletionOutbox(
			parent,
			() => true,
			async () => undefined,
			() => {},
			() => true,
			({ completionId }) => restoredDelivered.push(completionId),
			{
				childRecords: (childId) =>
					childId === "child-1" ? child1Records : childId === "child-2" ? child2 : undefined,
			},
		);
		outbox.adoptLaunchedIntents("child-1", child1Source);
		outbox.adoptLaunchedIntents("child-2", child2);

		void outbox.flushRestored();
		await vi.waitFor(
			() => {
				assert.ok(
					restoredDelivered.includes("restored-own"),
					"parent restored notice completes despite child-1 stall",
				);
				assert.ok(
					restoredDelivered.includes("restored-child2"),
					"child-2 restored notice completes despite child-1 stall",
				);
			},
			{ timeout: 1_500, interval: 20 },
		);

		child1Gate.resolve();
		await vi.waitFor(() => assert.ok(restoredDelivered.includes("restored-child1")), {
			timeout: 1_500,
			interval: 20,
		});
		outbox.close();
	});

	test("a failing child's retry backoff never delays the parent's own retry", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const parent = await SessionManager.create(new MemorySessionStore(), process.cwd());
			const appendParent = parent.appendCustomEntries.bind(parent);
			let parentFails = 1;
			parent.appendCustomEntries = async (entries, holds) => {
				if (parentFails > 0) {
					parentFails--;
					throw new Error("transient parent write failure");
				}
				return appendParent(entries, holds);
			};
			const failingChild: NoticeRecords = {
				hasTaskCompletionIntent: () => false,
				hasTaskCompletionNotice: () => false,
				appendCustomEntries: async () => {
					throw new Error("child store unavailable");
				},
			};
			const delivered: string[] = [];
			const outbox = new TaskCompletionOutbox(
				parent,
				() => true,
				async () => undefined,
				({ completionId }) => delivered.push(completionId),
				() => true,
				() => {},
				{ childRecords: () => failingChild },
			);

			// Child fails 4 scheduled retries in a row (1s + 2s + 4s + 8s), pushing its backoff to 16s.
			outbox.record(OWNER, { ...receipt(1), launchedBy: "child-failing" }, "command");
			await outbox.flush();
			for (const waitMs of [1_000, 2_000, 4_000, 8_000]) await vi.advanceTimersByTimeAsync(waitMs);

			// Parent hits a single transient write failure and must retry at the initial 1 s backoff,
			// never behind child-failing's 16 s backoff.
			outbox.record(OWNER, receipt(2), "agent");
			await outbox.flush();
			assert.deepEqual(delivered, []);

			await vi.advanceTimersByTimeAsync(1_100);
			assert.deepEqual(delivered, ["completion-2"]);
			outbox.close();
		} finally {
			vi.useRealTimers();
		}
	});

	for (const detachment of [false, true]) {
		test(`a completion settled during an inline detachable tool call is delivered once the tool finishes (detachment=${detachment})`, async () => {
			const toolStarted = Promise.withResolvers<void>();
			const toolRelease = Promise.withResolvers<void>();
			const inlineDetachable: ToolDefinition = {
				name: "inline_wait",
				label: "Inline Wait",
				description: "A detachable tool that completes inline before detaching",
				parameters: Type.Object({}),
				detachable: true,
				execute: async () => {
					toolStarted.resolve();
					await toolRelease.promise;
					return { content: [{ type: "text", text: "inline done" }], details: undefined };
				},
			};
			const harness = await createHarness({ customTools: [inlineDetachable] });
			harnesses.push(harness);
			if (detachment) harness.session.setToolDetachment({ afterMs: 60_000 });
			// Initialize the task host & outbox on the session before prompting.
			harness.session.getAgentTaskHost();
			const internal = harness.session as unknown as AgentSessionInternalSurface;
			const outbox = internal._taskCompletionOutbox!;
			assert.ok(outbox, "session outbox initialized");

			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("inline_wait", {}, { id: "iw-1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("inline turn finished"),
				fauxAssistantMessage("saw completion"),
			]);

			const run = harness.session.prompt("run inline detachable tool");
			await toolStarted.promise;
			assert.equal(harness.session.isWaitingOnDetachedResults(), true);

			// Settle a completion while the inline detachable tool is running.
			outbox.record(OWNER, receipt(77), "agent");
			await outbox.flush();
			assert.deepEqual(
				pendingTaskCompletionIntents(harness.sessionManager).map((e) => e.completionId),
				["completion-77"],
				"intent is saved and held while the inline detachable tool runs",
			);

			// Finish the tool inline (never detaches) and let the turn complete.
			toolRelease.resolve();
			await run;
			assert.equal(harness.session.takeDetachedToolCalls().length, 0);
			assert.equal(harness.session.isWaitingOnDetachedResults(), false);

			// Without another task settling or a restart, the held completion must be admitted and acked.
			await vi.waitFor(
				() => {
					assert.deepEqual(pendingTaskCompletionIntents(harness.sessionManager), []);
					assert.ok(
						harness.sessionManager
							.getEntries()
							.some(
								(entry) =>
									entry.type === "custom_message" &&
									entry.customType === TASK_COMPLETION_MESSAGE_TYPE &&
									(entry.details as { completionId?: string } | undefined)?.completionId === "completion-77",
							),
						"held completion notice card was admitted",
					);
				},
				{ timeout: 1_500, interval: 20 },
			);
		});
	}

	test("compaction flushes a held completion notice once the transcript is no longer waiting", async () => {
		const inlineDetachable: ToolDefinition = {
			name: "inline_wait",
			label: "Inline Wait",
			description: "Detachable tool",
			parameters: Type.Object({}),
			detachable: true,
			execute: async () => ({ content: [{ type: "text", text: "done" }], details: undefined }),
		};
		const harness = await createHarness({ customTools: [inlineDetachable] });
		harnesses.push(harness);
		harness.session.getAgentTaskHost();
		const internal = harness.session as unknown as AgentSessionInternalSurface;
		const outbox = internal._taskCompletionOutbox!;

		await harness.sessionManager.appendMessage({ role: "user", content: "start", timestamp: 1 });
		await harness.sessionManager.appendMessage(
			fauxAssistantMessage([fauxToolCall("inline_wait", {}, { id: "iw-c" })], { stopReason: "toolUse" }),
		);
		assert.equal(harness.session.isWaitingOnDetachedResults(), true);

		outbox.record(OWNER, receipt(88), "agent");
		await outbox.flush();
		assert.deepEqual(
			pendingTaskCompletionIntents(harness.sessionManager).map((e) => e.completionId),
			["completion-88"],
		);

		// Answer the tool call directly in the session manager and compact via session.compact().
		await harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "iw-c",
			toolName: "inline_wait",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 2,
		});
		await harness.sessionManager.appendMessage(fauxAssistantMessage("answered"));
		await harness.session.compact();

		await vi.waitFor(
			() => {
				assert.deepEqual(pendingTaskCompletionIntents(harness.sessionManager), []);
			},
			{ timeout: 1_500, interval: 20 },
		);
	});

	test("thousands of child-launched shell completions, parked stopped children, a stalled child, and compaction on a busy parent never stall live delivery", async () => {
		const store = new MemorySessionStore();
		const parent = await SessionManager.create(store, process.cwd());
		const CHILD_COUNT = 20;
		const COMPLETIONS_PER_CHILD = 100; // 2,000 live child-launched shell completions
		const PARKED_STOPPED = 1_000;
		const OWN_COUNT = 20;

		const childSessions = new Map<string, SessionManager>();
		for (let c = 0; c < CHILD_COUNT; c++) {
			childSessions.set(`child-${c}`, await SessionManager.create(store, process.cwd()));
		}
		const stalledGate = Promise.withResolvers<void>();
		const stalledRecords: NoticeRecords = {
			hasTaskCompletionIntent: () => false,
			hasTaskCompletionNotice: () => false,
			appendCustomEntries: async () => {
				await stalledGate.promise;
			},
		};
		const stoppedRecords: NoticeRecords = {
			hasTaskCompletionIntent: () => false,
			hasTaskCompletionNotice: () => false,
			appendCustomEntries: async () => {},
		};

		const admittedBySession = new Map<string | undefined, string[]>();
		const deliveredBySession = new Map<string | undefined, string[]>();
		const outbox = new TaskCompletionOutbox(
			parent,
			() => true,
			async (envelope) => {
				const list = admittedBySession.get(envelope.launchedBy) ?? [];
				list.push(envelope.completionId);
				admittedBySession.set(envelope.launchedBy, list);
				// Stopped children park their notices in saving (never resolving during the test).
				if (envelope.launchedBy === "child-stopped") return { saved: new Promise<void>(() => {}) };
				return undefined;
			},
			(envelope) => {
				const list = deliveredBySession.get(envelope.launchedBy) ?? [];
				list.push(envelope.completionId);
				deliveredBySession.set(envelope.launchedBy, list);
			},
			() => true,
			() => {},
			{
				childRecords: (childId) => {
					if (childId === "child-stalled") return stalledRecords;
					if (childId === "child-stopped") return stoppedRecords;
					return childSessions.get(childId);
				},
			},
		);

		let seq = 1;
		// 1. Park 1,000 stopped-child notices in saving.
		for (let i = 0; i < PARKED_STOPPED; i++) {
			outbox.record(OWNER, { ...receipt(seq++), launchedBy: "child-stopped" }, "command");
		}
		await outbox.flush();
		assert.equal(admittedBySession.get("child-stopped")?.length, PARKED_STOPPED);

		// 2. Stall one child's store permanently while the burst runs.
		outbox.record(OWNER, { ...receipt(seq++), launchedBy: "child-stalled" }, "command");
		void outbox.flush();

		// 3. Populate busy parent transcript and trigger a compaction mid-burst.
		await parent.appendMessage({ role: "user", content: "busy transcript start", timestamp: 1 });
		const keep = await parent.appendMessage({ role: "user", content: "kept turn", timestamp: 2 });

		const expectedBySession = new Map<string | undefined, string[]>();
		const pushExpected = (key: string | undefined, id: string) => {
			const list = expectedBySession.get(key) ?? [];
			list.push(id);
			expectedBySession.set(key, list);
		};

		// 4. Stream 2,000 child-launched shell completions + 20 parent completions + mid-burst compaction.
		for (let round = 0; round < COMPLETIONS_PER_CHILD; round++) {
			for (let c = 0; c < CHILD_COUNT; c++) {
				const childId = `child-${c}`;
				const r = receipt(seq++);
				pushExpected(childId, r.completionId);
				outbox.record(OWNER, { ...r, launchedBy: childId }, "command");
			}
			if (round < OWN_COUNT) {
				const r = receipt(seq++);
				pushExpected(undefined, r.completionId);
				outbox.record(OWNER, r, "agent");
			}
			if (round === 50) {
				await parent.appendCompaction("compacted", keep, 500, {
					strategy: "verbatim-lines",
					form: "cleared",
					promptVersion: 7,
					parameters: { query: "clear" },
					stats: {
						linesBefore: 1,
						linesDeleted: 1,
						linesKept: 0,
						rangeCount: 0,
						tokensBefore: 500,
						tokensAfter: 0,
						percentReduction: 100,
					},
				});
			}
			if (round % 10 === 0) void outbox.flush();
		}
		void outbox.flush();

		// Every healthy child and the parent must drain completely in strict per-session record order
		// even while child-stalled remains hung and 1,000 stopped-child entries stay parked.
		await vi.waitFor(
			() => {
				assert.equal(deliveredBySession.get(undefined)?.length, OWN_COUNT);
				for (let c = 0; c < CHILD_COUNT; c++) {
					assert.equal(deliveredBySession.get(`child-${c}`)?.length, COMPLETIONS_PER_CHILD);
				}
			},
			{ timeout: 10_000, interval: 20 },
		);

		assert.deepEqual(admittedBySession.get(undefined), expectedBySession.get(undefined));
		assert.deepEqual(deliveredBySession.get(undefined), expectedBySession.get(undefined));
		assert.deepEqual(pendingTaskCompletionIntents(parent), []);
		for (let c = 0; c < CHILD_COUNT; c++) {
			const childId = `child-${c}`;
			assert.deepEqual(admittedBySession.get(childId), expectedBySession.get(childId));
			assert.deepEqual(deliveredBySession.get(childId), expectedBySession.get(childId));
			assert.deepEqual(pendingTaskCompletionIntents(childSessions.get(childId)!), []);
		}

		// Releasing the stalled child lets it finish cleanly too.
		stalledGate.resolve();
		await vi.waitFor(() => assert.equal(deliveredBySession.get("child-stalled")?.length, 1), {
			timeout: 2_000,
			interval: 20,
		});
		outbox.close();
	});

	test("wall-clock jumps backwards between completions never reorder per-session delivery", async () => {
		const manager = await SessionManager.create(new MemorySessionStore(), process.cwd());
		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async (envelope) => {
				admitted.push(envelope.completionId);
				return undefined;
			},
		);
		const nowSpy = vi.spyOn(Date, "now");
		try {
			nowSpy.mockReturnValue(2_000_000_000_000);
			outbox.record(OWNER, receipt(1), "agent");
			nowSpy.mockReturnValue(1_000_000_000_000);
			outbox.record(OWNER, receipt(2), "agent");
			nowSpy.mockReturnValue(500_000_000_000);
			outbox.record(OWNER, receipt(3), "agent");
			await outbox.flush();
		} finally {
			nowSpy.mockRestore();
			outbox.close();
		}
		assert.deepEqual(admitted, ["completion-1", "completion-2", "completion-3"]);
	});

	test("a final flush() waits for intents already recorded before it even when an earlier round exits after GATHER_PASSES", async () => {
		const manager = await SessionManager.create(new MemorySessionStore(), process.cwd());
		const secondStarted = Promise.withResolvers<void>();
		const secondRelease = Promise.withResolvers<void>();
		const thirdStarted = Promise.withResolvers<void>();
		const thirdRelease = Promise.withResolvers<void>();
		const appendCustomEntries = manager.appendCustomEntries.bind(manager);
		manager.appendCustomEntries = async (entries, holds) => {
			const ids = entries
				.filter(({ customType }) => customType === "task-completion-intent")
				.map(({ data }) => (data as { completionId?: string } | undefined)?.completionId);
			if (ids.includes("completion-1")) outbox.record(OWNER, receipt(2), "agent");
			if (ids.includes("completion-2")) {
				secondStarted.resolve();
				await secondRelease.promise;
			}
			if (ids.includes("completion-3")) {
				thirdStarted.resolve();
				await thirdRelease.promise;
			}
			return appendCustomEntries(entries, holds);
		};
		const outbox = new TaskCompletionOutbox(
			manager,
			() => false,
			async () => {
				throw new Error("closed session must not admit");
			},
		);

		outbox.record(OWNER, receipt(1), "agent");
		void outbox.flush();
		await secondStarted.promise;

		outbox.record(OWNER, receipt(3), "agent");
		void outbox.flush();

		let drained = false;
		const finalDrain = outbox.flush().then(() => {
			drained = true;
		});
		secondRelease.resolve();
		await thirdStarted.promise;
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(drained, false, "final flush() must not resolve before completion-3 intent finishes persisting");

		thirdRelease.resolve();
		await finalDrain;
		outbox.close();
		assert.deepEqual(
			pendingTaskCompletionIntents(manager).map((e) => e.completionId),
			["completion-1", "completion-2", "completion-3"],
		);
	});

	test("a restored retry rechecks unconfirmed interrupted-command fallbacks for that session without waiting on stalled child fallbacks", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const manager = await SessionManager.create(new MemorySessionStore(), process.cwd());
			const stalledChild = await SessionManager.create(new MemorySessionStore(), process.cwd());
			const childId = stalledChild.getSessionId();
			const earlier = { token: "101-aaaaaaaaaaaaaaaa", pid: 101, host: "fixture" };
			const first = new TaskCompletionOutbox(
				manager,
				() => true,
				async () => undefined,
				() => {},
				() => true,
				() => {},
				{
					launcher: earlier,
					childRecords: async (id) => (id === childId ? stalledChild : undefined),
				},
			);
			await first.saveInterruptedFallback(OWNER, "task-1-0-2" as TaskId, {});
			await first.saveInterruptedFallback(OWNER, "task-1-0-9" as TaskId, { launchedBy: childId });
			first.close();
			await manager.appendCustomEntry("task-completion-intent", {
				completionId: "ordinary",
				ownerId: OWNER,
				taskId: "task-1-0-3",
				terminalSequence: "3",
				result: { kind: "completed", exitCode: 0 },
				display: false,
				taskKind: "command",
			});
			// Child has a replaced fallback whose ack write hangs forever.
			await stalledChild.appendCustomEntry("task-completion-intent", {
				completionId: "child-settled",
				ownerId: OWNER,
				taskId: "task-1-0-9",
				terminalSequence: "9",
				result: { kind: "completed", exitCode: 0 },
				display: false,
				taskKind: "command",
				launchedBy: childId,
				launchedIn: manager.getSessionId(),
				fallbackId: `restart-interrupted:${earlier.token}:${OWNER}:task-1-0-9`,
			});
			const releaseStalledChild = Promise.withResolvers<void>();
			const childAppend = stalledChild.appendCustomEntries.bind(stalledChild);
			stalledChild.appendCustomEntries = async (entries, holds) => {
				await releaseStalledChild.promise;
				return childAppend(entries, holds);
			};

			let launcherChecks = 0;
			let running = true;
			let refuseOrdinaryAck = true;
			const delivered: string[] = [];
			const appendCustomEntries = manager.appendCustomEntries.bind(manager);
			manager.appendCustomEntries = async (entries, holds) => {
				if (
					refuseOrdinaryAck &&
					entries.some(
						({ customType, data }) =>
							customType === "task-completion-ack" &&
							(data as { completionId?: string } | undefined)?.completionId === "ordinary",
					)
				) {
					refuseOrdinaryAck = false;
					throw new Error("transient ack failure");
				}
				return appendCustomEntries(entries, holds);
			};
			const outbox = new TaskCompletionOutbox(
				manager,
				() => true,
				async () => undefined,
				() => {},
				() => true,
				({ completionId }) => delivered.push(completionId),
				{
					childRecords: async (id) => (id === childId ? stalledChild : undefined),
					launcherRuns: async () => {
						launcherChecks++;
						return running;
					},
				},
			);
			outbox.adoptLaunchedIntents(childId, stalledChild);

			// Start restored flush (child's replaced fallback stalls, own lane runs immediately and schedules retry).
			const restoredFlush = outbox.flushRestored();
			await vi.advanceTimersByTimeAsync(0);
			assert.deepEqual(delivered, []);
			assert.equal(launcherChecks, 1);

			running = false;
			await vi.advanceTimersByTimeAsync(1_100);
			assert.ok(launcherChecks >= 2, "restored retry rechecked unconfirmed fallback launcher");
			assert.ok(
				delivered.some((id) => id.startsWith("restart-interrupted:")),
				"unconfirmed interrupted fallback was promoted and delivered on restored retry",
			);
			assert.ok(delivered.includes("ordinary"));

			releaseStalledChild.resolve();
			await restoredFlush;
			outbox.close();
		} finally {
			vi.useRealTimers();
		}
	});

	test("resumeDetachedTurn under slow appendMessage I/O delivers held own completions only after the detached turn answer", async () => {
		const ci = waitTool();
		const harness = await createHarness({ customTools: [ci.definition] });
		harnesses.push(harness);
		const appendMessage = harness.sessionManager.appendMessage.bind(harness.sessionManager);
		harness.sessionManager.appendMessage = async (...args) => {
			await new Promise((resolve) => setTimeout(resolve, 30));
			return appendMessage(...args);
		};
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"bash",
						{ command: "sleep 0.1; echo built", wait: { kind: "background" } },
						{ id: "bash-1" },
					),
					fauxToolCall("wait_for_ci", { run: "7" }, { id: "ci-1" }),
				],
				{ stopReason: "toolUse" },
			),
		]);
		harness.session.setToolDetachment({ afterMs: 0 });
		await harness.session.prompt("build, then watch ci");
		const [detached] = harness.session.takeDetachedToolCalls();
		assert.ok(detached !== undefined, "the ci call detached");
		const host = harness.session.getAgentTaskHost();
		await vi.waitFor(
			() => {
				const watched = host.watchOwnerTasks();
				assert.ok(watched.ok);
				const { tasks } = watched.value.snapshot;
				watched.value.dispose();
				assert.ok(tasks.length > 0 && tasks.every((task) => task.execution.kind === "settled"));
			},
			{ timeout: 10_000, interval: 20 },
		);
		await vi.waitFor(
			() =>
				assert.ok(
					harness.sessionManager
						.getEntries()
						.some(
							(entry) =>
								entry.type === "custom" &&
								entry.customType === "task-completion-intent" &&
								(entry.data as { interruptedByRestart?: boolean } | undefined)?.interruptedByRestart !== true,
						),
				),
			{ timeout: 5_000, interval: 20 },
		);

		harness.setResponses([fauxAssistantMessage("ci passed"), fauxAssistantMessage("noted the build")]);
		ci.finish(0, "passed");
		await harness.session.resumeDetachedTurn([await detached.result]);

		await vi.waitFor(() => assert.equal(harness.getPendingResponseCount(), 0), { timeout: 5_000, interval: 20 });
		await vi.waitFor(() => assert.equal(harness.session.isStreaming, false), { timeout: 5_000, interval: 20 });
		const after = harness.sessionManager
			.buildSessionProjection()
			.messages.map((message) => (message.role === "custom" ? `custom:${message.customType}` : `${message.role}`));
		const call = after.lastIndexOf("toolResult") - 2;
		assert.deepEqual(after.slice(call, call + 4), ["assistant", "toolResult", "toolResult", "assistant"]);
		assert.ok(after.indexOf(`custom:${TASK_COMPLETION_MESSAGE_TYPE}`) > call + 3, "the notice follows the answer");
		assert.equal(after.at(-1), "assistant");
	});

	test("a completion recorded and flushed during resumeDetachedTurn handback waits until after the resumed assistant answer", async () => {
		const ci = waitTool();
		const harness = await createHarness({ customTools: [ci.definition] });
		harnesses.push(harness);
		harness.session.getAgentTaskHost();
		const internal = harness.session as unknown as AgentSessionInternalSurface;
		const outbox = internal._taskCompletionOutbox!;
		harness.session.setToolDetachment({ afterMs: 0 });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("wait_for_ci", { run: "7" }, { id: "ci-1" })], { stopReason: "toolUse" }),
		]);
		await harness.session.prompt("watch ci");
		const [detached] = harness.session.takeDetachedToolCalls();
		assert.ok(detached !== undefined, "the ci call detached");

		const projection = () =>
			harness.sessionManager
				.buildSessionProjection()
				.messages.map((message) =>
					message.role === "custom" ? `custom:${message.customType}` : `${message.role}`,
				);
		const continued = internal._continueAgentAfterCompactionCheck.bind(internal);
		let duringHandbackFlush: Promise<void> | undefined;
		let rolesBeforeAssistant: string[] = [];
		internal._continueAgentAfterCompactionCheck = async () => {
			await duringHandbackFlush;
			rolesBeforeAssistant = projection();
			return continued();
		};

		harness.setResponses([fauxAssistantMessage("ci passed")]);
		ci.finish(0, "passed");
		await harness.session.resumeDetachedTurn([await detached.result], () => {
			assert.equal(harness.session.isWaitingOnDetachedResults(), false);
			outbox.record(OWNER, receipt(78), "agent");
			duringHandbackFlush = outbox.flush();
		});

		assert.equal(
			rolesBeforeAssistant.includes(`custom:${TASK_COMPLETION_MESSAGE_TYPE}`),
			false,
			"task-initiated flush during handback must not admit before the resumed assistant answer",
		);
		const after = projection();
		assert.ok(
			after.indexOf(`custom:${TASK_COMPLETION_MESSAGE_TYPE}`) > after.lastIndexOf("assistant"),
			"held completion drains after the resumed assistant answer",
		);
	});
});
