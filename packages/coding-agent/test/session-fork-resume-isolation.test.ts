/** Forked sessions isolate copied source intents, protected streaming cards, and lifecycle state across all stores. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	pendingProtectedStreamingCustomMessages,
	queueProtectedStreamingCustomMessage,
} from "../src/core/agent-session-persistent-custom-messages.js";
import { createAgentSession } from "../src/core/sdk.js";
import { isSessionCrashLoopTripped, SESSION_LIFECYCLE_ENTRY_TYPE } from "../src/core/session-crash-loop.ts";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { JsonlSessionStore } from "../src/core/storage/session/jsonl-session-store.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import type { SessionStore } from "../src/core/storage/session/types.js";
import {
	hasOwnPendingTaskCompletionIntents,
	type TaskCompletionEnvelope,
	TaskCompletionOutbox,
} from "../src/core/tasks/completion.js";
import type { OwnerId, Sequence, TaskId } from "../src/core/tasks/contracts.js";
import { createTestResourceLoader } from "./utilities.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

type StoreKind = "memory" | "jsonl" | "sqlite";

async function openStore(kind: StoreKind): Promise<{ store: SessionStore; cwd: string }> {
	const dir = mkdtempSync(join(tmpdir(), `fork-resume-iso-${kind}-`));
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

function makeEnvelope(
	completionId: string,
	options: { launchedBy?: string; recipientSessionId?: string } = {},
): TaskCompletionEnvelope {
	return {
		completionId,
		ownerId: "owner-1-0" as OwnerId,
		taskId: `task-${completionId}` as TaskId,
		terminalSequence: "1" as Sequence,
		result: { kind: "completed", exitCode: 0 },
		display: false,
		taskKind: "command",
		...(options.launchedBy === undefined ? {} : { launchedBy: options.launchedBy }),
		...(options.recipientSessionId === undefined ? {} : { recipientSessionId: options.recipientSessionId }),
	};
}

describe("forkTo resume isolation across memory, JSONL, and SQLite stores", () => {
	for (const kind of ["memory", "jsonl", "sqlite"] as const) {
		test(`fork ignores copied source intents, legacy cards, and source crash-loop state while recovering its own work (${kind})`, async () => {
			const { store, cwd } = await openStore(kind);
			const source = await SessionManager.create(store, cwd, { id: `src-${kind}` });
			await source.appendMessage({ role: "user", content: "start source", timestamp: 1 });

			// Source session holds: (a) attributed own intent, (b) legacy unattributed own intent,
			// (c) legacy child-launched intent, (d) unstabilized recovery start (crash-loop marker),
			// and (e) an unreconciled legacy protected streaming custom message.
			await source.appendCustomEntries([
				{
					customType: "task-completion-intent",
					data: makeEnvelope("src-attributed", { recipientSessionId: source.getSessionId() }),
				},
				{
					customType: "task-completion-intent",
					data: makeEnvelope("src-legacy-unattributed"),
				},
				{
					customType: "task-completion-intent",
					data: makeEnvelope("src-child-shell", { launchedBy: "child-99" }),
				},
				{
					customType: SESSION_LIFECYCLE_ENTRY_TYPE,
					data: {
						event: "start",
						sessionId: source.getSessionId(),
						token: "dead-proc:1",
						attemptKind: "recovery",
					},
				},
			]);
			await source.appendCustomMessageEntry(
				"intercom_message",
				"copied source streaming notice",
				true,
				{ source: "src" },
				true,
				{ delivery: "steer" },
				"src-card-key",
			);

			// Fork using same-store forkTo (which keeps the source's append log).
			const forked = await source.forkTo(cwd, store, { id: `fork-${kind}` });
			assert.equal(forked.getHeader()?.parentSessionId, source.getSessionId());

			// Fork must see zero own pending intents and must NOT inherit source's crash-loop state.
			assert.equal(hasOwnPendingTaskCompletionIntents(forked), false);
			assert.equal(isSessionCrashLoopTripped(forked), false);

			const admittedOnEmptyFork: string[] = [];
			const emptyOutbox = new TaskCompletionOutbox(
				forked,
				() => true,
				async (env) => {
					admittedOnEmptyFork.push(env.completionId);
					return undefined;
				},
			);
			assert.equal(await emptyOutbox.flushRestored(), 0);
			assert.deepEqual(admittedOnEmptyFork, []);
			emptyOutbox.close();

			// Fork now launches and persists its OWN completion intent and its OWN protected card, then crashes.
			await forked.appendCustomEntries([
				{
					customType: "task-completion-intent",
					data: makeEnvelope("fork-own-1", { recipientSessionId: forked.getSessionId() }),
				},
			]);
			const { session: forkSession } = await createAgentSession({
				cwd,
				agentDir: cwd,
				sessionManager: forked,
				settingsManager: SettingsManager.inMemory(),
				resourceLoader: createTestResourceLoader(),
			});
			// Simulates an unclean crash after queueing a protected reconciliation, so disposal intentionally rejects.
			cleanups.push(() => forkSession.dispose().catch(() => {}));
			// Copied source protected card must NOT be pending in the fork.
			assert.deepEqual(pendingProtectedStreamingCustomMessages(forkSession), []);

			// Queue a protected card belonging to the fork itself.
			await queueProtectedStreamingCustomMessage(
				forkSession,
				{
					role: "custom",
					customType: "intercom_message",
					content: "fork-owned streaming notice",
					display: true,
					details: { source: "fork" },
					timestamp: 2,
				},
				"steer",
			);

			// Reopen the fork from storage via tail resume and verify ONLY fork's own work recovers.
			const reopenedFork = await SessionManager.open(store, forked.getSessionId(), undefined, { history: "tail" });
			assert.equal(hasOwnPendingTaskCompletionIntents(reopenedFork), true);

			const admittedAfterCrash: string[] = [];
			const reopenedOutbox = new TaskCompletionOutbox(
				reopenedFork,
				() => true,
				async (env) => {
					admittedAfterCrash.push(env.completionId);
					return undefined;
				},
			);
			await reopenedOutbox.flushRestored();
			reopenedOutbox.close();
			assert.deepEqual(admittedAfterCrash, ["fork-own-1"]);

			const { session: reopenedSession } = await createAgentSession({
				cwd,
				agentDir: cwd,
				sessionManager: reopenedFork,
				settingsManager: SettingsManager.inMemory(),
				resourceLoader: createTestResourceLoader(),
			});
			cleanups.push(() => reopenedSession.dispose());
			const pendingCards = pendingProtectedStreamingCustomMessages(reopenedSession);
			assert.deepEqual(
				pendingCards.map((entry) => entry.content),
				["fork-owned streaming notice"],
			);
		});
	}
});
