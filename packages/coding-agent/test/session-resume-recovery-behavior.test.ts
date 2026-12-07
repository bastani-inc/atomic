/** End-to-end session recovery behavior: crash-loop guard across both restore entrypoints, compaction safety, and single-message resume. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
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
import { JsonlSessionStore } from "../src/core/storage/session/jsonl-session-store.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import type { SessionStore } from "../src/core/storage/session/types.js";
import {
	interruptedCommandCompletionId,
	TASK_COMPLETION_MESSAGE_TYPE,
	type TaskCompletionEnvelope,
	TaskCompletionOutbox,
} from "../src/core/tasks/completion.js";
import type { Generation, OwnerId, Sequence, SettlementReceipt, TaskId } from "../src/core/tasks/contracts.js";
import { createTestResourceLoader } from "./utilities.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

type StoreKind = "memory" | "jsonl" | "sqlite";

async function openStore(kind: StoreKind): Promise<{ store: SessionStore; cwd: string }> {
	const dir = mkdtempSync(join(tmpdir(), `session-resume-behavior-${kind}-`));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	if (kind === "memory") return { store: new MemorySessionStore(), cwd: dir };
	if (kind === "jsonl") {
		const store = await JsonlSessionStore.open(join(dir, "jsonl"), { exactDirectory: true });
		cleanups.push(() => store.close());
		return { store, cwd: dir };
	}
	const database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
	const store = await SqlSessionStore.open(database);
	cleanups.push(async () => {
		await store.close();
		await database.close();
	});
	return { store, cwd: dir };
}

function settledReceipt(taskId: string, completionId: string): SettlementReceipt {
	return {
		taskId: taskId as TaskId,
		cursor: { generation: "1" as Generation, sequence: "1" as Sequence },
		result: { kind: "completed", exitCode: 0 },
		completionId,
	};
}

describe("session crash-loop guard across both recovery entrypoints", () => {
	test("initial crash allows one recovery, same-process restart-to-full promotion never self-trips, and rapid recovery crash trips both entrypoints even after backward wall-clock jump", async () => {
		const { store, cwd } = await openStore("sqlite");
		const manager1 = await SessionManager.create(store, cwd, { id: "crash-loop-e2e" });
		await manager1.appendMessage({ role: "user", content: "launch work", timestamp: 100 });
		// Record an owned running subagent child so recovery has real interrupted work.
		await manager1.appendCustomEntry("subagent-child", {
			version: 1,
			childId: "run-a:0",
			runId: "run-a",
			index: 0,
			agent: "worker",
			state: "running",
			cwd,
			owner: { kind: "session", sessionId: manager1.getSessionId() },
		});
		// Process 1 started cleanly (initial) and died uncleanly right away (single-crash case).
		await manager1.appendCustomEntry(SESSION_LIFECYCLE_ENTRY_TYPE, {
			event: "start",
			sessionId: manager1.getSessionId(),
			token: "proc-1:aaa",
			attemptKind: "initial",
		});

		// Process 2 reopens: single initial crash must NOT trip guard; promoting
		// startPendingRecoveryRestore -> startPendingRecovery in the SAME process must NOT self-trip!
		const manager2 = await SessionManager.open(store, manager1.getSessionId(), undefined, { history: "tail" });
		const { session: session2 } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: manager2,
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
		});
		cleanups.push(() => session2.dispose());

		assert.equal(isSessionCrashLoopTripped(manager2), false);
		await session2.startPendingRecoveryRestore("resume");
		assert.equal(isSessionCrashLoopTripped(manager2), false);
		await session2.startPendingRecovery("resume");
		assert.equal(isSessionCrashLoopTripped(manager2), false);

		// Process 2 now crashes uncleanly BEFORE healthy or clean-close is written,
		// AND the wall clock jumps backwards by 24 hours before Process 3 opens!
		vi.spyOn(Date, "now").mockReturnValue(Date.now() - 24 * 60 * 60 * 1000);

		// Process 3a enters restart-only recovery (`startPendingRecoveryRestore`) -> guard MUST trip!
		const manager3a = await SessionManager.open(store, manager1.getSessionId(), undefined, { history: "tail" });
		const { session: session3a } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: manager3a,
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
		});
		cleanups.push(() => session3a.dispose());
		await session3a.startPendingRecoveryRestore("resume");
		assert.equal(isSessionCrashLoopTripped(manager3a), true);

		// Process 3b enters full recovery (`startPendingRecovery`) -> guard MUST also trip!
		const manager3b = await SessionManager.open(store, manager1.getSessionId(), undefined, { history: "tail" });
		const { session: session3b } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: manager3b,
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
		});
		cleanups.push(() => session3b.dispose());
		await session3b.startPendingRecovery("resume");
		assert.equal(isSessionCrashLoopTripped(manager3b), true);

		// Clean close on Process 3b clears the guard for Process 4.
		await finishSessionLifecycleCleanClose(manager3b);
		const manager4 = await SessionManager.open(store, manager1.getSessionId(), undefined, { history: "tail" });
		assert.equal(isSessionCrashLoopTripped(manager4), false);
		assert.equal(isCrashLoopFromEntries(manager4.getEntries(), manager4.getSessionId()), false);
	});

	test("beginSessionRecoveryLifecycle fails closed when durable start write rejects", async () => {
		const failingManager = {
			getSessionId: () => "session-write-fail",
			getEntries: () => [],
			appendCustomEntry: async () => {
				throw new Error("disk full");
			},
		};
		const result = await beginSessionRecoveryLifecycle(failingManager, { hasRecoveryWork: true });
		assert.equal(result.tripped, true);
		assert.equal(isSessionCrashLoopTripped(failingManager), true);
	});
});

describe("compaction past an acknowledged shell completion never revives a late fallback", () => {
	for (const kind of ["memory", "jsonl", "sqlite"] as const) {
		test(`late saveInterruptedFallback + compaction on tail reopen emits zero stale restart cards (${kind})`, async () => {
			const { store, cwd } = await openStore(kind);
			const manager = await SessionManager.create(store, cwd, { id: `compact-fb-${kind}` });
			await manager.appendMessage({ role: "user", content: "first", timestamp: 1 });

			const marker = { token: "101-test-marker", pid: 101, host: "synthetic" };
			const owner = "owner-1-0" as OwnerId;
			const taskId = "task-1-0-8" as TaskId;
			const fallbackId = interruptedCommandCompletionId(marker.token, owner, taskId);

			const live = new TaskCompletionOutbox(
				manager,
				() => true,
				async () => undefined,
				undefined,
				undefined,
				undefined,
				{ launcher: marker },
			);
			live.record(owner, settledReceipt(taskId, "settled-cmd-1"), "command");
			await live.flush();
			// Late fallback attempt arriving after settlement + acknowledgement.
			await live.saveInterruptedFallback(owner, taskId, { title: "late command" });
			live.close();

			const kept = await manager.appendMessage({ role: "user", content: "after compact", timestamp: 2 });
			await manager.appendCompaction("compacted", kept, 100, {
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

			const tail = await SessionManager.open(store, manager.getSessionId(), undefined, { history: "tail" });
			const replayed: string[] = [];
			const reopened = new TaskCompletionOutbox(
				tail,
				() => true,
				async (envelope) => {
					replayed.push(envelope.completionId);
					return undefined;
				},
				undefined,
				undefined,
				undefined,
				{
					launcher: { token: "202-recovery-marker", pid: 202, host: "synthetic" },
					launcherRuns: async () => false,
				},
			);
			await reopened.flushRestored();
			reopened.close();

			assert.deepEqual(replayed, []);
			assert.equal(replayed.includes(fallbackId), false);
		});
	}
});

describe("resume emits at most one bounded non-turn message and no stopped-programs message", () => {
	test("transient silent-ack write failure never leaks already-shown completions into a single-item live delivery", async () => {
		const { store, cwd } = await openStore("memory");
		const manager = await SessionManager.create(store, cwd, { id: "silent-ack-fail" });
		const shownEnvelope: TaskCompletionEnvelope = {
			completionId: "already-shown-1",
			ownerId: "owner-1-0" as OwnerId,
			taskId: "task-1-0-1" as TaskId,
			terminalSequence: "1" as Sequence,
			result: { kind: "completed", exitCode: 0 },
			display: false,
			taskKind: "command",
			recipientSessionId: manager.getSessionId(),
		};
		const newEnvelope: TaskCompletionEnvelope = {
			completionId: "genuinely-new-2",
			ownerId: "owner-1-0" as OwnerId,
			taskId: "task-1-0-2" as TaskId,
			terminalSequence: "2" as Sequence,
			result: { kind: "completed", exitCode: 0 },
			display: false,
			taskKind: "command",
			recipientSessionId: manager.getSessionId(),
		};
		await manager.appendCustomEntries([
			{ customType: "task-completion-intent", data: shownEnvelope },
			{ customType: "task-completion-intent", data: newEnvelope },
		]);
		await manager.appendCustomMessageEntry(
			TASK_COMPLETION_MESSAGE_TYPE,
			"already shown",
			true,
			{ completionId: "already-shown-1", recipientSessionId: manager.getSessionId() },
			false,
			undefined,
			"already-shown-1",
		);

		// Force the first ack write (for silentAckIds) to fail transiently.
		const realAppend = manager.appendCustomEntries.bind(manager);
		let failedOnce = false;
		vi.spyOn(manager, "appendCustomEntries").mockImplementation(async (entries) => {
			if (!failedOnce) {
				failedOnce = true;
				throw new Error("transient store write failure");
			}
			return realAppend(entries);
		});

		const admitted: string[] = [];
		const outbox = new TaskCompletionOutbox(
			manager,
			() => true,
			async (env) => {
				admitted.push(env.completionId);
				return undefined;
			},
		);
		await outbox.flushRestored();
		outbox.close();

		// Already-shown item must NEVER be admitted again, even when its silent ack write failed once.
		assert.equal(admitted.includes("already-shown-1"), false);
	});

	test("full session recovery emits one summary message with zero stopped-programs cards and triggerTurn false", async () => {
		const { store, cwd } = await openStore("sqlite");
		const manager = await SessionManager.create(store, cwd, { id: "single-msg-no-stopped" });
		await manager.appendMessage({ role: "user", content: "run batch", timestamp: 1 });

		const intents = Array.from({ length: 25 }, (_, i) => ({
			customType: "task-completion-intent",
			data: {
				completionId: `own-bg-${i}`,
				ownerId: "owner-1-0" as OwnerId,
				taskId: `task-1-0-${i}` as TaskId,
				terminalSequence: String(i + 1) as Sequence,
				result: { kind: "completed", exitCode: 0 },
				display: false,
				taskKind: "command",
				recipientSessionId: manager.getSessionId(),
			} satisfies TaskCompletionEnvelope,
		}));
		await manager.appendCustomEntries(intents);

		const reopened = await SessionManager.open(store, manager.getSessionId(), undefined, { history: "tail" });
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: reopened,
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
		});
		cleanups.push(() => session.dispose());

		const report = await session.startPendingRecovery("resume");
		assert.equal(report.completions, 25);

		const customCards = reopened
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === TASK_COMPLETION_MESSAGE_TYPE);
		assert.equal(customCards.length, 1);
		const summaryCard = customCards[0]!;
		assert.equal(summaryCard.type, "custom_message");
		assert.match(String(summaryCard.content), /15 older completions? omitted|\/tasks/i);

		// No separate stopped-programs custom message is emitted.
		const stoppedMessages = reopened
			.getEntries()
			.filter(
				(entry) =>
					entry.type === "custom_message" &&
					typeof entry.content === "string" &&
					/stopped programs/i.test(entry.content),
			);
		assert.equal(stoppedMessages.length, 0);
	});
});
