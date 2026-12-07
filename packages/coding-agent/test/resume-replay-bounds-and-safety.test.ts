import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, test, vi } from "vitest";
import type { ExtensionFactory } from "../src/core/extensions/index.js";
import { createAgentSession } from "../src/core/sdk.js";
import {
	beginSessionRecoveryLifecycle,
	finishSessionLifecycleCleanClose,
	isCrashLoopFromEntries,
	isSessionCrashLoopTripped,
	SESSION_LIFECYCLE_ENTRY_TYPE,
} from "../src/core/session-crash-loop.ts";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { chunkedResumeProjection } from "../src/core/storage/session/chunked-resume-projection.js";
import { entryProjector } from "../src/core/storage/session/jsonl-entry-projection.js";
import { JsonlSessionStore } from "../src/core/storage/session/jsonl-session-store.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import type { SessionOpenMarker, SessionStore } from "../src/core/storage/session/types.js";
import { RETURNED_SETTLEMENTS } from "../src/core/tasks/agent-adapter.js";
import {
	pendingTaskCompletionIntents,
	TASK_COMPLETION_MESSAGE_TYPE,
	type TaskCompletionEnvelope,
	TaskCompletionOutbox,
} from "../src/core/tasks/completion.js";
import { formatBatchedRestoredCompletionMessage } from "../src/core/tasks/completion-message.js";

const RETURNED_COMPLETIONS_ENTRY_TYPE = "atomic.returned-completions";

import type { Generation, OwnerId, Sequence, TaskId, TaskResult } from "../src/core/tasks/contracts.js";
import {
	RESTORED_COMPLETION_MAX_AGE_MS,
	RESTORED_COMPLETION_MAX_DETAILED,
	type RestoredCompletionCandidate,
	selectRestoredCompletions,
} from "../src/core/tasks/resume-selection.js";
import { createHarness, type Harness } from "./suite/harness.ts";
import { createTestResourceLoader } from "./utilities.ts";

const harnesses: Harness[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.useRealTimers();
	while (harnesses.length > 0) {
		const h = harnesses.pop()!;
		await h.session.closeSessionTasks().catch(() => {});
		await h.cleanup();
	}
	while (cleanups.length > 0) await cleanups.pop()?.();
});

const OWNER = "owner-1-0" as OwnerId;

function makeEnvelope(
	completionId: string,
	taskId: string,
	overrides: Partial<TaskCompletionEnvelope> = {},
): TaskCompletionEnvelope {
	return {
		completionId,
		ownerId: OWNER,
		taskId: taskId as TaskId,
		terminalSequence: "1" as Sequence,
		result: { kind: "completed", exitCode: 0 },
		display: false,
		taskKind: "agent",
		...overrides,
	};
}

describe("selectRestoredCompletions pure selection", () => {
	test("partitions candidates, preserves ascending seq order, enforces causal prefix expiry under clock rollback, and bounds detailed count", () => {
		const nowMs = 1_800_000_000_000;
		const h = 60 * 60 * 1000;
		const candidates: RestoredCompletionCandidate[] = [
			// seq 1: old (>24h) -> omitted
			{
				seq: 1,
				completionId: "old-1",
				envelope: makeEnvelope("old-1", "t-1", { recipientSessionId: "s1" }),
				entryTimestampMs: nowMs - 40 * h,
			},
			// seq 2: child-launched -> ignoredForeign
			{
				seq: 2,
				completionId: "child-1",
				envelope: makeEnvelope("child-1", "t-2", { launchedBy: "c1" }),
				entryTimestampMs: nowMs - h,
			},
			// seq 3: foreign recipientSessionId -> ignoredForeign
			{
				seq: 3,
				completionId: "foreign-1",
				envelope: makeEnvelope("foreign-1", "t-3", { recipientSessionId: "s2" }),
				entryTimestampMs: nowMs - h,
			},
			// seq 4: already shown -> silentAck
			{
				seq: 4,
				completionId: "shown-1",
				envelope: makeEnvelope("shown-1", "t-4", { recipientSessionId: "s1" }),
				entryTimestampMs: nowMs - h,
			},
			// seq 5: returned by tool -> silentAck
			{
				seq: 5,
				completionId: "returned-1",
				envelope: makeEnvelope("returned-1", "t-5", { recipientSessionId: "s1" }),
				entryTimestampMs: nowMs - h,
			},
			// seq 6: fresh timestamp
			{
				seq: 6,
				completionId: "fresh-1",
				envelope: makeEnvelope("fresh-1", "t-6", { recipientSessionId: "s1" }),
				entryTimestampMs: nowMs - h,
			},
			// seq 7: wall clock rolled back 48h AFTER fresh-1! Causal prefix expiry MUST keep seq 7 fresh so omittedThroughSeq < every detailed seq.
			{
				seq: 7,
				completionId: "rollback-later",
				envelope: makeEnvelope("rollback-later", "t-7", { recipientSessionId: "s1" }),
				entryTimestampMs: nowMs - 49 * h,
			},
			// seq 8: future timestamp (nowMs < ts) -> never expired
			{
				seq: 8,
				completionId: "future-ts",
				envelope: makeEnvelope("future-ts", "t-8", { recipientSessionId: "s1" }),
				entryTimestampMs: nowMs + 10 * h,
			},
		];

		const res = selectRestoredCompletions({
			ownSessionId: "s1",
			isForkedSession: false,
			candidates: [...candidates].reverse(), // unsorted input still outputs ascending seq
			alreadyShownIds: new Set(["shown-1"]),
			returnedByToolIds: new Set(["returned-1"]),
			replacedIds: new Set(),
			maxDetailed: 10,
			maxAgeMs: RESTORED_COMPLETION_MAX_AGE_MS,
			nowMs,
		});

		assert.deepEqual(res.ignoredForeignIds, ["child-1", "foreign-1"]);
		assert.deepEqual(res.silentAckIds, ["shown-1", "returned-1"]);
		assert.deepEqual(
			res.omitted.map((c) => c.completionId),
			["old-1"],
		);
		assert.equal(res.omittedThroughSeq, 1);
		assert.deepEqual(
			res.detailed.map((c) => c.completionId),
			["fresh-1", "rollback-later", "future-ts"],
		);
		for (const d of res.detailed) assert.ok(d.seq > res.omittedThroughSeq!);
	});

	test("seeded randomized inputs always satisfy disjoint partition, count bound, ascending seq, and omittedThroughSeq < detailed", () => {
		let seed = 0x5eed1234;
		const nextInt = (max: number) => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed % max;
		};
		const nowMs = 1_800_000_000_000;
		for (let trial = 0; trial < 100; trial++) {
			const count = 1 + nextInt(45);
			const isForkedSession = nextInt(2) === 1;
			const maxDetailed = 1 + nextInt(12);
			const alreadyShownIds = new Set<string>();
			const returnedByToolIds = new Set<string>();
			const replacedIds = new Set<string>();
			const candidates: RestoredCompletionCandidate[] = [];
			for (let i = 0; i < count; i++) {
				const id = `c-${i}`;
				const kind = nextInt(5);
				const env = makeEnvelope(id, `t-${i}`, {
					...(kind === 0 ? { launchedBy: "child-x" } : {}),
					...(kind === 1 ? { recipientSessionId: "other-session" } : {}),
					...(kind === 2 ? { recipientSessionId: "own-session" } : {}),
				});
				if (nextInt(6) === 0) alreadyShownIds.add(id);
				if (nextInt(6) === 0) returnedByToolIds.add(id);
				if (nextInt(8) === 0) replacedIds.add(id);
				const deltaHours = nextInt(96) - 24; // includes future and >24h old
				candidates.push({
					seq: i * 3 + nextInt(3),
					completionId: id,
					envelope: env,
					entryTimestampMs: nowMs - deltaHours * 3_600_000,
				});
			}
			const result = selectRestoredCompletions({
				ownSessionId: "own-session",
				isForkedSession,
				candidates,
				alreadyShownIds,
				returnedByToolIds,
				replacedIds,
				maxDetailed,
				maxAgeMs: RESTORED_COMPLETION_MAX_AGE_MS,
				nowMs,
			});
			const allIds = [
				...result.detailed.map((c) => c.completionId),
				...result.omitted.map((c) => c.completionId),
				...result.silentAckIds,
				...result.ignoredForeignIds,
			];
			assert.equal(new Set(allIds).size, candidates.length, `trial ${trial}: complete disjoint partition`);
			assert.equal(allIds.length, candidates.length);
			assert.ok(result.detailed.length <= maxDetailed);
			for (let i = 1; i < result.detailed.length; i++) {
				assert.ok(result.detailed[i]!.seq >= result.detailed[i - 1]!.seq);
			}
			for (let i = 1; i < result.omitted.length; i++) {
				assert.ok(result.omitted[i]!.seq >= result.omitted[i - 1]!.seq);
			}
			if (result.omittedThroughSeq !== undefined) {
				for (const o of result.omitted) assert.ok(o.seq <= result.omittedThroughSeq);
				for (const d of result.detailed) assert.ok(d.seq > result.omittedThroughSeq);
			}
			for (const shown of [...result.detailed, ...result.omitted]) {
				assert.equal(shown.envelope.launchedBy, undefined);
				assert.ok(
					shown.envelope.recipientSessionId === undefined || shown.envelope.recipientSessionId === "own-session",
				);
				if (isForkedSession) assert.equal(shown.envelope.recipientSessionId, "own-session");
				assert.equal(alreadyShownIds.has(shown.completionId), false);
				assert.equal(returnedByToolIds.has(shown.completionId), false);
				assert.equal(replacedIds.has(shown.completionId), false);
			}
		}
	});
});

describe("resume replay flood prevention, bounds, and crash-before-ack idempotency", () => {
	test("resuming a session with 5,000 unacked own intents and 2,000 legacy child-launched intents emits exactly one non-turn summary message and zero child notices", async () => {
		const store = new MemorySessionStore();
		const manager = await SessionManager.create(store, process.cwd());
		const ownId = manager.getSessionId();
		await manager.appendMessage({ role: "user", content: "long swarm session", timestamp: Date.now() });

		const entries: Array<{ customType: string; data: TaskCompletionEnvelope }> = [];
		for (let i = 0; i < 2_000; i++) {
			entries.push({
				customType: "task-completion-intent",
				data: makeEnvelope(`child-shell-${i}`, `task-1-0-c${i}`, {
					taskKind: "command",
					launchedBy: `child-${i % 20}`,
					title: `child cmd ${i}`,
				}),
			});
		}
		for (let i = 0; i < 5_000; i++) {
			entries.push({
				customType: "task-completion-intent",
				data: makeEnvelope(`own-agent-${i}`, `task-1-0-a${i}`, {
					taskKind: "agent",
					title: `own task ${i}`,
				}),
			});
		}
		await manager.appendCustomEntries(entries);

		const reopened = await SessionManager.open(store, ownId);
		const harness = await createHarness({ sessionManager: reopened });
		harnesses.push(harness);

		const report = await harness.session.startPendingRecovery("resume");
		assert.equal(report.completions, 5_000);
		assert.equal(harness.faux.state.callCount, 0, "resume summary never starts a model turn");

		const cards = reopened
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === TASK_COMPLETION_MESSAGE_TYPE);
		assert.equal(cards.length, 1, "all 5,000 own completions collapse into ONE resume message");
		const content = String(cards[0]!.content);
		assert.match(content, /Completed before resume \(5000 tasks\):/);
		assert.match(content, /4990 earlier completions omitted.*\/tasks/);
		assert.doesNotMatch(content, /child cmd/);
		const details = cards[0]!.details as { completionIds?: string[]; omittedThroughSeq?: number };
		assert.equal(details.completionIds?.length, RESTORED_COMPLETION_MAX_DETAILED);
		assert.equal(details.completionIds?.[0], "own-agent-4990");
		assert.equal(details.completionIds?.[9], "own-agent-4999");
		assert.equal(typeof details.omittedThroughSeq, "number");

		// Second resume of the same session emits zero additional cards.
		const reopened2 = await SessionManager.open(store, ownId);
		const harness2 = await createHarness({ sessionManager: reopened2 });
		harnesses.push(harness2);
		const report2 = await harness2.session.startPendingRecovery("resume");
		assert.equal(report2.completions, 0);
		const cards2 = reopened2
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === TASK_COMPLETION_MESSAGE_TYPE);
		assert.equal(cards2.length, 1, "no duplicate cards on subsequent resume");
	});

	test("crashing after saving the single summary message and before writing acks emits zero duplicate cards on the next resume", async () => {
		const store = new MemorySessionStore();
		const manager = await SessionManager.create(store, process.cwd());
		const ownId = manager.getSessionId();
		await manager.appendMessage({ role: "user", content: "work", timestamp: Date.now() });
		await manager.appendCustomEntries(
			Array.from({ length: 25 }, (_, i) => ({
				customType: "task-completion-intent",
				data: makeEnvelope(`own-${i}`, `task-1-0-${i}`, { recipientSessionId: ownId }),
			})),
		);

		const firstReopen = await SessionManager.open(store, ownId);
		const origAppend = firstReopen.appendCustomEntries.bind(firstReopen);
		firstReopen.appendCustomEntries = async (batch, holds) => {
			if (batch.some((item) => item.customType === "task-completion-ack")) {
				throw new Error("simulated crash before ack write");
			}
			return origAppend(batch, holds);
		};
		const h1 = await createHarness({ sessionManager: firstReopen });
		harnesses.push(h1);
		await h1.session.startPendingRecovery("resume");
		const cardsAfterCrash = firstReopen
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === TASK_COMPLETION_MESSAGE_TYPE);
		assert.equal(cardsAfterCrash.length, 1, "the one summary card was persisted before crash");
		assert.equal(pendingTaskCompletionIntents(firstReopen).length, 25, "acks were lost in the crash");

		// Second reopen with healthy store: silently acks all 25 without emitting any second card.
		const secondReopen = await SessionManager.open(store, ownId);
		const h2 = await createHarness({ sessionManager: secondReopen });
		harnesses.push(h2);
		await h2.session.startPendingRecovery("resume");
		const cardsAfterSecond = secondReopen
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === TASK_COMPLETION_MESSAGE_TYPE);
		assert.equal(cardsAfterSecond.length, 1, "zero duplicate cards after crash-before-ack");
		assert.deepEqual(pendingTaskCompletionIntents(secondReopen), []);
	});

	test("compacting past an unacked batched summary card then adding one new completion on tail reopen shows only the new completion", async () => {
		const store = new MemorySessionStore();
		const original = await SessionManager.create(store, process.cwd());
		const id = original.getSessionId();
		await original.appendMessage({ role: "user", content: "before crash", timestamp: 1 });
		await original.appendCustomEntries(
			Array.from({ length: 12 }, (_, i) => ({
				customType: "task-completion-intent",
				data: makeEnvelope(`id-${i}`, `task-1-0-${i}`, { recipientSessionId: id }),
			})),
		);

		const first = await SessionManager.open(store, id);
		const origAppend = first.appendCustomEntries.bind(first);
		first.appendCustomEntries = async (batch, options) => {
			if (batch.some((e) => e.customType === "task-completion-ack")) throw new Error("temporary ack failure");
			return origAppend(batch, options);
		};
		const h1 = await createHarness({ sessionManager: first });
		harnesses.push(h1);
		await h1.session.startPendingRecovery("resume");
		const firstCards = first
			.getEntries()
			.filter((e) => e.type === "custom_message" && e.customType === TASK_COMPLETION_MESSAGE_TYPE);
		assert.equal(firstCards.length, 1);

		const keep = await first.appendMessage({ role: "user", content: "new turn kept by compaction", timestamp: 2 });
		await first.appendCompaction("older context compacted", keep, 100, {
			strategy: "verbatim-lines",
			form: "cleared",
			promptVersion: 7,
			parameters: { query: "clear" },
			stats: {
				linesBefore: 1,
				linesDeleted: 1,
				linesKept: 0,
				rangeCount: 1,
				tokensBefore: 100,
				tokensAfter: 0,
				percentReduction: 100,
			},
		});
		// Add 1 brand-new completion after compaction.
		await first.appendCustomEntry(
			"task-completion-intent",
			makeEnvelope("id-12", "task-1-0-12", { recipientSessionId: id }),
		);

		const tail = await SessionManager.open(store, id, undefined, { history: "tail" });
		const tailCardsBefore = tail
			.getEntries()
			.filter((e) => e.type === "custom_message" && e.customType === TASK_COMPLETION_MESSAGE_TYPE);
		assert.equal(tailCardsBefore.length, 0, "old summary is outside tail");

		const h2 = await createHarness({ sessionManager: tail });
		harnesses.push(h2);
		await h2.session.startPendingRecovery("resume");
		const shownIds = tail
			.getEntries()
			.filter((e) => e.type === "custom_message" && e.customType === TASK_COMPLETION_MESSAGE_TYPE)
			.flatMap((e) => {
				const details = e.details as { completionIds?: string[]; completionId?: string } | undefined;
				return details?.completionIds ?? (details?.completionId ? [details.completionId] : []);
			});
		assert.deepEqual(shownIds, ["id-12"], "only the brand-new completion is shown after compaction");
		assert.deepEqual(pendingTaskCompletionIntents(tail), []);
	});

	test("a permanently stalled child session store never blocks the parent's batched resume summary or a healthy sibling child", async () => {
		const store = new MemorySessionStore();
		const parent = await SessionManager.create(store, process.cwd());
		const parentId = parent.getSessionId();
		const stalledChild = await SessionManager.create(store, process.cwd());
		const stalledChildId = stalledChild.getSessionId();
		const healthyChild = await SessionManager.create(store, process.cwd());
		const healthyChildId = healthyChild.getSessionId();

		await parent.appendCustomEntries([
			{
				customType: "task-completion-intent",
				data: makeEnvelope("own-1", "t-o1", { recipientSessionId: parentId }),
			},
			{
				customType: "task-completion-intent",
				data: makeEnvelope("own-2", "t-o2", { recipientSessionId: parentId }),
			},
		]);
		await stalledChild.appendCustomEntry(
			"task-completion-intent",
			makeEnvelope("stalled-shell", "t-s1", {
				taskKind: "command",
				launchedBy: stalledChildId,
				launchedIn: parentId,
			}),
		);
		await healthyChild.appendCustomEntry(
			"task-completion-intent",
			makeEnvelope("healthy-shell", "t-h1", {
				taskKind: "command",
				launchedBy: healthyChildId,
				launchedIn: parentId,
			}),
		);

		const never = new Promise<never>(() => {});
		const admittedSummaries: number[] = [];
		const admittedChildren: string[] = [];
		const outbox = new TaskCompletionOutbox(
			parent,
			() => true,
			async (envelope) => {
				admittedChildren.push(envelope.completionId);
				return undefined;
			},
			() => {},
			() => true,
			() => {},
			{
				childRecords: (childId) =>
					childId === stalledChildId
						? {
								hasTaskCompletionIntent: () => false,
								hasTaskCompletionNotice: () => false,
								appendCustomEntries: () => never,
							}
						: healthyChild,
				admitRestoredSummary: async ({ detailed, omittedCount }) => {
					admittedSummaries.push(detailed.length + omittedCount);
					return undefined;
				},
			},
		);
		outbox.adoptLaunchedIntents(stalledChildId, stalledChild);
		outbox.adoptLaunchedIntents(healthyChildId, healthyChild);

		const resolved = await Promise.race([
			outbox.flushRestored(),
			new Promise<never>((_, reject) =>
				setTimeout(() => reject(new Error("parent blocked on stalled child")), 2_000),
			),
		]);
		assert.equal(resolved, 2, "parent's batched resume summary completed immediately");
		assert.deepEqual(admittedSummaries, [2]);
		await vi.waitFor(() => assert.deepEqual(admittedChildren, ["healthy-shell"]), { timeout: 2_000 });
		outbox.close();
	});
});

describe("foreground shells and durable returned settlements never replay on resume", () => {
	test("a fast foreground shell writes zero task-completion-intent rows and never replays on resume", async () => {
		const root = mkdtempSync(join(tmpdir(), "fg-shell-no-intent-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const store = new MemorySessionStore();
		const manager = await SessionManager.create(store, root);
		const { session } = await createAgentSession({
			cwd: root,
			agentDir: root,
			sessionManager: manager,
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
			tools: ["bash", "powershell"],
		});
		cleanups.push(async () => {
			await session.closeSessionTasks().catch(() => {});
			session.dispose();
		});
		const shell = process.platform === "win32" ? "powershell" : "bash";
		const tool = session.agent.state.tools.find((t) => t.name === shell)!;
		const command = shell === "powershell" ? "Write-Output 'hi'" : "printf 'hi\\n'";
		await tool.execute("fg-1", { command });
		await new Promise((resolve) => setTimeout(resolve, 100));

		const intents = manager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "task-completion-intent");
		assert.equal(intents.length, 0, "foreground shell writes no task-completion-intent");

		// Reopen without closing cleanly: zero cards on resume.
		const reopened = await SessionManager.open(store, manager.getSessionId());
		const h2 = await createHarness({ sessionManager: reopened });
		harnesses.push(h2);
		const report = await h2.session.startPendingRecovery("resume");
		assert.equal(report.completions, 0);
	});

	test("a settlement returned by a wait tool persists atomic.returned-completions and never replays after crash", async () => {
		const store = new MemorySessionStore();
		const manager = await SessionManager.create(store, process.cwd());
		const gate = Promise.withResolvers<TaskResult>();
		let taskId: TaskId | undefined;
		let h1: Harness | undefined;
		const ext: ExtensionFactory = (atomic) => {
			atomic.registerTool({
				name: "wait_inline",
				label: "Wait inline",
				description: "Returns settled result inline",
				parameters: Type.Object({}),
				execute: async () => {
					const host = h1!.session.getAgentTaskHost();
					const wait = host.waitForTask(taskId!);
					gate.resolve({ kind: "failed", code: "fixture", message: "done" });
					await wait;
					return {
						content: [{ type: "text", text: "settled inline result" }],
						details: {},
						[RETURNED_SETTLEMENTS]: [taskId!],
					};
				},
			});
		};
		h1 = await createHarness({ sessionManager: manager, extensionFactories: [ext] });
		harnesses.push(h1);
		const host = h1.session.getAgentTaskHost();
		const started = await host.startAgentTask(
			{ kind: "agent", agent: "worker", task: "do work" },
			"op-1" as never,
			() => ({ result: gate.promise, cleanup: Promise.resolve({ kind: "reaped" as const }) }),
		);
		assert.ok(started.ok);
		taskId = started.value.taskId;
		await host.observeAgentLaunch(taskId, { kind: "background" });

		// Hold intent writes until after the wait tool finishes, and fail ack writes to simulate a crash
		// after toolResult + intent are persisted but before any completion card or ack is saved.
		const waitDone = Promise.withResolvers<void>();
		const intentSaved = Promise.withResolvers<void>();
		const origAppend = manager.appendCustomEntries.bind(manager);
		manager.appendCustomEntries = async (batch, holds) => {
			if (batch.some((item) => item.customType === "task-completion-intent")) {
				await waitDone.promise;
				const result = await origAppend(batch, holds);
				intentSaved.resolve();
				return result;
			}
			if (batch.some((item) => item.customType === "task-completion-ack")) {
				throw new Error("crash before ack");
			}
			return origAppend(batch, holds);
		};
		h1.setResponses([
			fauxAssistantMessage(fauxToolCall("wait_inline", {}), { stopReason: "toolUse" }),
			async () => {
				waitDone.resolve();
				await intentSaved.promise;
				return fauxAssistantMessage("Got the inline result.");
			},
		]);
		await h1.session.prompt("run wait_inline");

		const returnedEntries = manager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "atomic.returned-completions");
		assert.equal(returnedEntries.length, 1, "returned completion IDs persisted atomically with toolResult");

		// Reopen cleanly with a fresh session that has the unacked intent + persisted atomic.returned-completions.
		const reopened = await SessionManager.open(store, manager.getSessionId());
		const h2 = await createHarness({ sessionManager: reopened });
		harnesses.push(h2);
		const beforeCards = reopened
			.getEntries()
			.filter(
				(entry) => entry.type === "custom_message" && entry.customType === TASK_COMPLETION_MESSAGE_TYPE,
			).length;
		await h2.session.startPendingRecovery("resume");
		const afterCards = reopened
			.getEntries()
			.filter(
				(entry) => entry.type === "custom_message" && entry.customType === TASK_COMPLETION_MESSAGE_TYPE,
			).length;
		assert.equal(afterCards, beforeCards, "already-returned settlement never shows a card on resume");
		assert.deepEqual(pendingTaskCompletionIntents(reopened), []);
	});
});

describe("compacted late-fallback supersession and --fork provenance isolation", () => {
	test("late saveInterruptedFallback after settlement + compaction never emits a spurious restart card on tail reopen", async () => {
		const marker: SessionOpenMarker = { token: "001-test-marker", pid: 1001, host: "synthetic" };
		const store = new MemorySessionStore();
		const s = await SessionManager.create(store, process.cwd());
		await s.appendMessage({ role: "user", content: "first", timestamp: 1 });
		const live = new TaskCompletionOutbox(
			s,
			() => true,
			async () => undefined,
			undefined,
			undefined,
			undefined,
			{
				launcher: marker,
			},
		);
		live.record(
			OWNER,
			{
				taskId: "command" as TaskId,
				cursor: { generation: "1" as Generation, sequence: "1" as Sequence },
				result: { kind: "completed", exitCode: 0 },
				completionId: "settled",
			},
			"command",
		);
		await live.flush();
		await live.saveInterruptedFallback(OWNER, "command" as TaskId, { title: "example" });
		live.close();

		const keep = await s.appendMessage({ role: "user", content: "kept", timestamp: 2 });
		await s.appendCompaction("compacted", keep, 100, {
			strategy: "verbatim-lines",
			form: "cleared",
			promptVersion: 7,
			parameters: { query: "clear" },
			stats: {
				linesBefore: 1,
				linesDeleted: 1,
				linesKept: 0,
				rangeCount: 1,
				tokensBefore: 100,
				tokensAfter: 0,
				percentReduction: 100,
			},
		});

		const tail = await SessionManager.open(store, s.getSessionId(), undefined, { history: "tail" });
		const notices: string[] = [];
		const reopened = new TaskCompletionOutbox(
			tail,
			() => true,
			async (e) => {
				notices.push(e.completionId);
				return undefined;
			},
			undefined,
			undefined,
			undefined,
			{ launcher: { token: "recovery", pid: 1002, host: "synthetic" }, launcherRuns: async () => false },
		);
		await reopened.flushRestored();
		reopened.close();
		assert.deepEqual(notices, []);
	});

	test("same-store forkTo never admits parent intents or parent protected streaming cards on recovery", async () => {
		const store = new MemorySessionStore();
		const parent = await SessionManager.create(store, process.cwd());
		const parentId = parent.getSessionId();
		await parent.appendMessage({ role: "user", content: "parent work", timestamp: 1 });
		// Both an explicit parent intent and a legacy unattributed intent, plus an unreconciled protected card.
		await parent.appendCustomEntries([
			{
				customType: "task-completion-intent",
				data: makeEnvelope("parent-explicit", "task-1-0-1", { recipientSessionId: parentId }),
			},
			{
				customType: "task-completion-intent",
				data: makeEnvelope("parent-legacy", "task-1-0-2"),
			},
		]);
		await parent.appendCustomMessageEntry(
			"intercom_message",
			"parent unread message",
			true,
			{ from: { name: "peer" } },
			true,
			{ delivery: "steer", sessionId: parentId },
			"intercom:parent-1",
		);
		await parent.appendCustomMessageEntry(
			"intercom_message",
			"parent legacy unread message",
			true,
			{ from: { name: "peer" } },
			true,
			{ delivery: "steer" },
			"intercom:parent-legacy",
		);

		const forked = await parent.forkTo(process.cwd(), store);
		const h = await createHarness({ sessionManager: forked });
		harnesses.push(h);

		const report = await h.session.startPendingRecovery("resume");
		assert.equal(report.completions, 0, "fork admits zero parent intents");
		assert.equal(report.replayed, 0, "fork replays zero parent protected cards");
		assert.equal(h.faux.state.callCount, 0);

		// Newly written own intent inside the fork DOES recover normally.
		const forkId = forked.getSessionId();
		await forked.appendCustomEntry(
			"task-completion-intent",
			makeEnvelope("fork-own-1", "task-2-0-1", { recipientSessionId: forkId }),
		);
		const reopenedFork = await SessionManager.open(store, forkId);
		const h2 = await createHarness({ sessionManager: reopenedFork });
		harnesses.push(h2);
		const report2 = await h2.session.startPendingRecovery("resume");
		assert.equal(report2.completions, 1, "fork's own intent recovers normally");
	});
});

describe("crash-loop guard lifecycle", () => {
	test("trips after an unclean recovery exit, ignores same-process self-start, fails closed on write failure, and resets after monotonic healthy or clean-close", async () => {
		vi.useFakeTimers();
		const store = new MemorySessionStore();
		const s1 = await SessionManager.create(store, process.cwd());
		const id = s1.getSessionId();
		await s1.appendMessage({ role: "user", content: "start", timestamp: 1 });

		// First recovery on clean history does not trip, and records recovery start.
		const first = await beginSessionRecoveryLifecycle(s1, { hasRecoveryWork: true, windowMs: 120_000 });
		assert.equal(first.tripped, false);
		assert.equal(isSessionCrashLoopTripped(s1), false, "same process never self-trips on its own start");
		// Calling beginSessionRecoveryLifecycle a second time on the same open session (e.g. restart -> full) keeps tripped=false.
		const firstAgain = await beginSessionRecoveryLifecycle(s1, { hasRecoveryWork: true, windowMs: 120_000 });
		assert.equal(firstAgain.tripped, false);

		// Simulate unclean kill before 120s (no clean-close, no healthy): reopen in a new SessionManager.
		const s2 = await SessionManager.open(store, id);
		assert.equal(isSessionCrashLoopTripped(s2), true, "next resume trips after unclean recovery exit");
		const second = await beginSessionRecoveryLifecycle(s2, { hasRecoveryWork: true, windowMs: 120_000 });
		assert.equal(second.tripped, true);

		// Advance monotonic timer past 120s -> writes healthy entry -> next open clears the guard!
		await vi.advanceTimersByTimeAsync(120_001);
		const s3 = await SessionManager.open(store, id);
		assert.equal(isSessionCrashLoopTripped(s3), false, "guard clears once previous process reached healthy");

		// Clean close also clears the guard immediately, even within 1 second.
		await beginSessionRecoveryLifecycle(s3, { hasRecoveryWork: true, windowMs: 120_000 });
		await finishSessionLifecycleCleanClose(s3);
		const s4 = await SessionManager.open(store, id);
		assert.equal(isSessionCrashLoopTripped(s4), false, "clean close resets the guard");

		// Failing the durable start write fails closed (tripped = true), and overlapping callers await the same write.
		const s5 = await SessionManager.open(store, id);
		const gate = Promise.withResolvers<void>();
		let appendCalls = 0;
		s5.appendCustomEntry = async () => {
			appendCalls += 1;
			await gate.promise;
			throw new Error("disk full");
		};
		const p1 = beginSessionRecoveryLifecycle(s5, { hasRecoveryWork: true, windowMs: 120_000 });
		const p2 = beginSessionRecoveryLifecycle(s5, { hasRecoveryWork: true, windowMs: 120_000 });
		gate.resolve();
		const [r1, r2] = await Promise.all([p1, p2]);
		assert.equal(appendCalls, 1, "overlapping callers share one durable start write");
		assert.equal(r1.tripped, true, "first caller fails closed on write failure");
		assert.equal(r2.tripped, true, "overlapping caller also sees fail-closed result after write settles");
		assert.equal(isSessionCrashLoopTripped(s5), true);
	});

	test("compaction retains latest atomic.session-lifecycle on tail reopen and isCrashLoopFromEntries ignores foreign sessionId", async () => {
		const store = new MemorySessionStore();
		const s = await SessionManager.create(store, process.cwd());
		const id = s.getSessionId();
		await s.appendMessage({ role: "user", content: "m1", timestamp: 1 });
		await s.appendCustomEntry(SESSION_LIFECYCLE_ENTRY_TYPE, {
			event: "start",
			sessionId: id,
			token: "proc-1:aaa",
			attemptKind: "recovery",
		});
		// Foreign session's clean-close must not clear own crash-loop state.
		await s.appendCustomEntry(SESSION_LIFECYCLE_ENTRY_TYPE, {
			event: "clean-close",
			sessionId: "other-session",
			token: "proc-2:bbb",
		});
		const keep = await s.appendMessage({ role: "user", content: "m2", timestamp: 2 });
		await s.appendCompaction("compacted", keep, 100, {
			strategy: "verbatim-lines",
			form: "cleared",
			promptVersion: 7,
			parameters: { query: "clear" },
			stats: {
				linesBefore: 1,
				linesDeleted: 1,
				linesKept: 0,
				rangeCount: 1,
				tokensBefore: 100,
				tokensAfter: 0,
				percentReduction: 100,
			},
		});

		const tail = await SessionManager.open(store, id, undefined, { history: "tail" });
		assert.equal(isCrashLoopFromEntries(tail.getEntries(), id), true);
		assert.equal(isSessionCrashLoopTripped(tail), true);
	});

	test("earlier still-live command fallback skipped by an omitted summary stays deliverable after compaction (exact omittedIds and >512 omittedExcludedIds)", async () => {
		for (const newerCount of [2, 520]) {
			const store = new MemorySessionStore();
			const original = await SessionManager.create(store, process.cwd());
			const id = original.getSessionId();
			const earlier: SessionOpenMarker = { token: "earlier-instance", pid: 9999999, host: "test-host" };
			const pass: SessionOpenMarker = { token: "later-instance", pid: 9999998, host: "test-host" };
			const notices: string[] = [];
			const make = (manager: SessionManager, launcher: SessionOpenMarker, stillRunning: boolean) =>
				new TaskCompletionOutbox(
					manager,
					() => true,
					async (envelope) => {
						notices.push(envelope.completionId);
						return undefined;
					},
					() => {},
					() => true,
					() => {},
					{
						launcher,
						launcherRuns: async (marker) => stillRunning && marker.token === earlier.token,
						maxRestoredDetailed: 1,
						admitRestoredSummary: async (opt) => {
							const message = formatBatchedRestoredCompletionMessage({
								ownSessionId: id,
								detailed: opt.detailed.map((candidate) => ({ candidate })),
								omittedCount: opt.omittedCount,
								...(opt.omittedIds === undefined ? {} : { omittedIds: opt.omittedIds }),
								omittedThroughSeq: opt.omittedThroughSeq,
								...(opt.omittedExcludedIds === undefined ? {} : { omittedExcludedIds: opt.omittedExcludedIds }),
								...(opt.lastCoveredSeq === undefined ? {} : { lastCoveredSeq: opt.lastCoveredSeq }),
							});
							await manager.appendCustomMessageEntry(
								message.customType,
								message.content,
								message.display,
								message.details,
								true,
								undefined,
								message.details.completionId,
							);
							return undefined;
						},
					},
				);

			await original.appendMessage({ role: "user", content: "initial", timestamp: 1 });
			await make(original, earlier, false).saveInterruptedFallback(OWNER, "task-1-0-1" as TaskId, {
				title: "still-running command",
			});
			const skippedId = pendingTaskCompletionIntents(original)[0]!.completionId;
			await original.appendCustomEntries(
				Array.from({ length: newerCount }, (_, idx) => ({
					customType: "task-completion-intent",
					data: makeEnvelope(`completed-${idx + 2}`, `task-1-0-${idx + 2}`, { recipientSessionId: id }),
				})),
			);

			const m1 = await SessionManager.open(store, id);
			await make(m1, pass, true).flushRestored();
			assert.deepEqual(
				pendingTaskCompletionIntents(m1).map((x) => x.completionId),
				[skippedId],
				`newerCount=${newerCount}: still-running command stays pending`,
			);
			const summary = m1
				.getEntries()
				.find((e) => e.type === "custom_message" && e.customType === TASK_COMPLETION_MESSAGE_TYPE);
			assert.ok(summary && summary.type === "custom_message");
			const details = summary.details as {
				omittedIds?: string[];
				omittedThroughSeq?: number;
				omittedExcludedIds?: string[];
			};
			if (newerCount <= 512) {
				assert.ok(Array.isArray(details.omittedIds), "small backlog uses exact omittedIds");
				assert.equal(details.omittedThroughSeq, undefined);
			} else {
				assert.equal(typeof details.omittedThroughSeq, "number", "large backlog uses watermark + exclusions");
				assert.ok(details.omittedExcludedIds?.includes(skippedId), "skipped live fallback is excluded");
			}

			const keep = await m1.appendMessage({ role: "user", content: "retained turn", timestamp: 2 });
			await m1.appendCompaction("compacted", keep, 100, {
				strategy: "verbatim-lines",
				form: "cleared",
				promptVersion: 7,
				parameters: { query: "clear" },
				stats: {
					linesBefore: 1,
					linesDeleted: 1,
					linesKept: 0,
					rangeCount: 1,
					tokensBefore: 100,
					tokensAfter: 0,
					percentReduction: 100,
				},
			});

			const m2 = await SessionManager.open(store, id, undefined, { history: "tail" });
			assert.equal(
				m2.getAdmissionKeys().has(skippedId),
				false,
				`newerCount=${newerCount}: skipped fallback must not be marked admitted after compaction`,
			);
			await make(m2, pass, false).flushRestored();
			assert.deepEqual(notices, [skippedId], `newerCount=${newerCount}: skipped fallback delivers once host dies`);
			assert.deepEqual(pendingTaskCompletionIntents(m2), []);
		}
	});

	test("SqlSessionStore, JsonlSessionStore, chunkedResumeProjection, and entryProjector preserve completion summary, returned-completions, and session-lifecycle fields across tail reopen", async () => {
		const dir = mkdtempSync(join(tmpdir(), "resume-storage-projections-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

		const stores: Array<{ readonly name: string; open(): Promise<{ store: SessionStore; close(): Promise<void> }> }> =
			[
				{
					name: "SqlSessionStore",
					open: async () => {
						const db = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
						const store = await SqlSessionStore.open(db);
						return {
							store,
							close: async () => {
								await store.close();
								await db.close();
							},
						};
					},
				},
				{
					name: "JsonlSessionStore",
					open: async () => {
						const store = await JsonlSessionStore.open(join(dir, "jsonl"), { exactDirectory: true });
						return { store, close: () => store.close() };
					},
				},
			];

		for (const backend of stores) {
			const { store, close } = await backend.open();
			try {
				const original = await SessionManager.create(store, dir);
				const id = original.getSessionId();
				await original.appendMessage({ role: "user", content: "start", timestamp: 1 });
				// 1. Returned completion witness before compaction
				await original.appendCustomEntries([
					{
						customType: "task-completion-intent",
						data: makeEnvelope("ret-1", "t-ret-1", { recipientSessionId: id }),
					},
					{
						customType: RETURNED_COMPLETIONS_ENTRY_TYPE,
						data: { sessionId: id, completionIds: ["ret-1"] },
					},
				]);
				// 2. Unacked batched summary (with omittedIds + completionIds) before compaction
				await original.appendCustomEntries(
					Array.from({ length: 12 }, (_, i) => ({
						customType: "task-completion-intent",
						data: makeEnvelope(`sum-${i}`, `t-sum-${i}`, { recipientSessionId: id }),
					})),
				);
				await original.appendCustomMessageEntry(
					TASK_COMPLETION_MESSAGE_TYPE,
					"batched summary",
					false,
					{
						completionId: `restored-completions:${id}:20`,
						completionIds: Array.from({ length: 10 }, (_, i) => `sum-${i + 2}`),
						omittedIds: ["sum-0", "sum-1"],
						recipientSessionId: id,
						omittedCount: 2,
					},
					true,
					undefined,
					`restored-completions:${id}:20`,
				);
				// 3. Recovery-start lifecycle entry before compaction
				await original.appendCustomEntry(SESSION_LIFECYCLE_ENTRY_TYPE, {
					event: "start",
					sessionId: id,
					token: "crashed-proc:999",
					attemptKind: "recovery",
				});
				const keep = await original.appendMessage({ role: "user", content: "after", timestamp: 2 });
				await original.appendCompaction("compacted", keep, 100, {
					strategy: "verbatim-lines",
					form: "cleared",
					promptVersion: 7,
					parameters: { query: "clear" },
					stats: {
						linesBefore: 1,
						linesDeleted: 1,
						linesKept: 0,
						rangeCount: 1,
						tokensBefore: 100,
						tokensAfter: 0,
						percentReduction: 100,
					},
				});

				const tail = await SessionManager.open(store, id, undefined, { history: "tail" });
				assert.equal(
					isCrashLoopFromEntries(tail.getEntries(), id),
					true,
					`${backend.name}: session-lifecycle survives tail reopen`,
				);
				assert.equal(
					isSessionCrashLoopTripped(tail),
					true,
					`${backend.name}: crash-loop verdict tripped after tail reopen`,
				);
				const admitted = tail.getAdmissionKeys();
				assert.equal(admitted.has("ret-1"), true, `${backend.name}: returned completion stays admitted`);
				for (let i = 0; i < 12; i++) {
					assert.equal(admitted.has(`sum-${i}`), true, `${backend.name}: summary item sum-${i} stays admitted`);
				}
			} finally {
				await close();
			}
		}

		// Direct projector probes for oversized JSONL and chunked SQLite rows.
		const encoder = new TextEncoder();
		const toChunks = (entry: object) => {
			const bytes = encoder.encode(JSON.stringify(entry));
			return async function* () {
				yield bytes.subarray(0, Math.floor(bytes.length / 2));
				yield bytes.subarray(Math.floor(bytes.length / 2));
			};
		};
		const cardEntry = {
			type: "custom_message",
			id: "m1",
			parentId: null,
			timestamp: "2026-12-07T00:00:00.000Z",
			customType: TASK_COMPLETION_MESSAGE_TYPE,
			content: "x".repeat(8192),
			display: false,
			stageAdmissionKey: "restored-completions:s1:99",
			details: {
				completionId: "restored-completions:s1:99",
				completionIds: ["c-10", "c-11"],
				omittedIds: ["c-1"],
				omittedThroughSeq: 50,
				omittedExcludedIds: ["c-live"],
				recipientSessionId: "s1",
			},
		};
		const returnedEntry = {
			type: "custom",
			id: "r1",
			parentId: "m1",
			timestamp: "2026-12-07T00:00:01.000Z",
			customType: RETURNED_COMPLETIONS_ENTRY_TYPE,
			data: { sessionId: "s1", completionIds: ["ret-a", "ret-b"] },
		};
		const lifecycleEntry = {
			type: "custom",
			id: "l1",
			parentId: "r1",
			timestamp: "2026-12-07T00:00:02.000Z",
			customType: SESSION_LIFECYCLE_ENTRY_TYPE,
			data: { sessionId: "s1", token: "tok-1", event: "start", attemptKind: "recovery" },
		};

		for (const sample of [cardEntry, returnedEntry, lifecycleEntry]) {
			const proj = entryProjector();
			proj.feed(encoder.encode(JSON.stringify(sample)));
			const jsonlOut = proj.finish()?.entry as Record<string, unknown>;
			assert.ok(jsonlOut);
			const chunkedOut = (await chunkedResumeProjection(
				{
					seq: 1,
					resume_id: sample.id,
					resume_type: sample.type,
					resume_customtype: sample.customType,
					resume_data: JSON.stringify({
						sessionId: null,
						completionIds: null,
						token: null,
						event: null,
						attemptKind: null,
					}),
					resume_details: JSON.stringify({
						completionId: null,
						completionIds: null,
						omittedIds: null,
						omittedThroughSeq: null,
						omittedExcludedIds: null,
						recipientSessionId: null,
					}),
				},
				false,
				toChunks(sample),
			)) as Record<string, unknown>;
			if (sample.type === "custom_message") {
				const jd = jsonlOut.details as Record<string, unknown>;
				const cd = JSON.parse(String(chunkedOut.resume_details)) as Record<string, unknown>;
				assert.deepEqual(jd.completionIds, ["c-10", "c-11"]);
				assert.deepEqual(jd.omittedIds, ["c-1"]);
				assert.equal(jd.omittedThroughSeq, 50);
				assert.deepEqual(jd.omittedExcludedIds, ["c-live"]);
				assert.equal(jd.recipientSessionId, "s1");
				assert.deepEqual(cd.completionIds, ["c-10", "c-11"]);
				assert.deepEqual(cd.omittedIds, ["c-1"]);
				assert.equal(cd.omittedThroughSeq, 50);
				assert.deepEqual(cd.omittedExcludedIds, ["c-live"]);
				assert.equal(cd.recipientSessionId, "s1");
			} else if (sample.customType === RETURNED_COMPLETIONS_ENTRY_TYPE) {
				const jd = jsonlOut.data as Record<string, unknown>;
				const cd = JSON.parse(String(chunkedOut.resume_data)) as Record<string, unknown>;
				assert.deepEqual(jd.completionIds, ["ret-a", "ret-b"]);
				assert.deepEqual(cd.completionIds, ["ret-a", "ret-b"]);
			} else {
				const jd = jsonlOut.data as Record<string, unknown>;
				const cd = JSON.parse(String(chunkedOut.resume_data)) as Record<string, unknown>;
				assert.equal(jd.token, "tok-1");
				assert.equal(jd.event, "start");
				assert.equal(jd.attemptKind, "recovery");
				assert.equal(cd.token, "tok-1");
				assert.equal(cd.event, "start");
				assert.equal(cd.attemptKind, "recovery");
			}
		}
	});
});
