import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { SessionManager } from "../src/core/session-manager.js";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { JsonlSessionStore } from "../src/core/storage/session/jsonl-session-store.js";
import { SessionKeyDigests } from "../src/core/storage/session/key-digests.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { sessionResumeOf } from "../src/core/storage/session/session-resume.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionRecordHeader,
	type SessionStore,
} from "../src/core/storage/session/types.js";
import {
	pendingTaskCompletionIntents,
	TASK_COMPLETION_MESSAGE_TYPE,
	type TaskCompletionEnvelope,
	TaskCompletionOutbox,
} from "../src/core/tasks/completion.js";
import { formatBatchedRestoredCompletionMessage } from "../src/core/tasks/completion-message.js";
import type { OwnerId, Sequence, TaskId } from "../src/core/tasks/contracts.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

const COMPACT_DETAILS = {
	strategy: "verbatim-lines" as const,
	form: "cleared" as const,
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
};

function makeIntent(
	sessionId: string,
	completionId: string,
	taskId: string,
	terminalSequence: string,
): TaskCompletionEnvelope {
	return {
		completionId,
		ownerId: "owner-1-0" as OwnerId,
		taskId: taskId as TaskId,
		terminalSequence: terminalSequence as Sequence,
		result: { kind: "completed", exitCode: 0 },
		display: false,
		taskKind: "command",
		recipientSessionId: sessionId,
	};
}

describe("releaseEarlierWindow DB sequence comparison for omittedThroughSeq", () => {
	test("compacting before recovery after a prior compaction preserves newer completion intents across Memory, SQLite, and JSONL stores", async () => {
		const dir = mkdtempSync(join(tmpdir(), "release-earlier-window-seq-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

		const stores: Array<{
			readonly name: string;
			open(): Promise<{ store: SessionStore; close(): Promise<void> }>;
		}> = [
			{
				name: "MemorySessionStore",
				open: async () => ({ store: new MemorySessionStore(), close: async () => {} }),
			},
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
				const sessionId = `compact-seq-${backend.name.toLowerCase()}`;
				const s = await SessionManager.create(store, dir, { id: sessionId });
				for (let i = 0; i < 200; i++) {
					await s.appendMessage({ role: "user", content: `pad ${i}`, timestamp: i + 1 });
				}
				const k1 = await s.appendMessage({ role: "user", content: "keep1", timestamp: 300 });
				await s.appendCompaction("c1", k1, 100, COMPACT_DETAILS);

				// Tail-opened session: DB seq starts past 200 while local array index starts at 1.
				const t1 = await SessionManager.open(store, sessionId, undefined, { history: "tail" });
				await t1.appendCustomEntry("task-completion-intent", makeIntent(sessionId, "SKIPPED_LIVE", "t-skip", "0"));
				await t1.appendCustomEntries(
					Array.from({ length: 520 }, (_, i) => ({
						customType: "task-completion-intent",
						data: makeIntent(sessionId, `old-${i}`, `t-${i}`, String(i + 1)),
					})),
				);
				const omittedThroughSeq = t1.getEntrySeq(t1.getEntries().at(-1)!.id)!;
				assert.ok(omittedThroughSeq > 700, `${backend.name}: DB seq is shifted past 700`);

				await t1.appendCustomEntry("task-completion-intent", makeIntent(sessionId, "LIVE_NEW", "t-live", "999"));
				const liveNewDbSeq = t1.getEntrySeq(t1.getEntries().at(-1)!.id)!;
				assert.equal(liveNewDbSeq, omittedThroughSeq + 1);

				const summary = formatBatchedRestoredCompletionMessage({
					ownSessionId: sessionId,
					detailed: [],
					omittedCount: 520,
					omittedThroughSeq,
					omittedExcludedIds: ["SKIPPED_LIVE"],
					lastCoveredSeq: omittedThroughSeq,
				});
				await t1.appendCustomMessageEntry(
					summary.customType,
					summary.content,
					summary.display,
					summary.details,
					false,
					undefined,
					summary.details.completionId,
				);

				// Reopen tail and compact BEFORE recovery runs (triggers releaseEarlierWindow on shifted window).
				const t2 = await SessionManager.open(store, sessionId, undefined, { history: "tail" });
				const k2 = await t2.appendMessage({ role: "user", content: "keep2", timestamp: 400 });
				await t2.appendCompaction("c2", k2, 100, COMPACT_DETAILS);

				const admitted = t2.getAdmissionKeys();
				assert.equal(admitted.has("old-0"), true, `${backend.name}: covered old-0 stays admitted`);
				assert.equal(admitted.has("old-519"), true, `${backend.name}: covered old-519 stays admitted`);
				assert.equal(admitted.has("SKIPPED_LIVE"), false, `${backend.name}: excluded intent is not admitted`);
				assert.equal(
					admitted.has("LIVE_NEW"),
					false,
					`${backend.name}: newer intent (DB seq ${liveNewDbSeq} > ${omittedThroughSeq}) is not falsely admitted`,
				);

				const shown: string[] = [];
				const outbox = new TaskCompletionOutbox(
					t2,
					() => true,
					async (envelope) => {
						shown.push(envelope.completionId);
						return undefined;
					},
				);
				await outbox.flushRestored();
				outbox.close();

				assert.deepEqual(
					shown,
					["SKIPPED_LIVE", "LIVE_NEW"],
					`${backend.name}: excluded and newer intents are shown once, old summary items never replay`,
				);
				assert.deepEqual(pendingTaskCompletionIntents(t2), []);
			} finally {
				await close();
			}
		}
	});

	test("sessionResumeOf preserves dbSeqOf on non-leaf branch refold and fails safe when dbSeqOf omits an entry", () => {
		const header: SessionRecordHeader = {
			type: "session",
			id: "branch-seq-test",
			version: SESSION_FORMAT_VERSION,
			timestamp: "2026-12-07T00:00:00.000Z",
			cwd: "/repo",
		};
		const entries: SessionEntry[] = [
			{
				type: "custom",
				id: "e1",
				parentId: null,
				timestamp: "2026-12-07T00:00:01.000Z",
				customType: "task-completion-intent",
				data: makeIntent("branch-seq-test", "covered-old", "t-1", "1"),
			},
			{
				type: "custom",
				id: "e2",
				parentId: "e1",
				timestamp: "2026-12-07T00:00:02.000Z",
				customType: "task-completion-intent",
				data: makeIntent("branch-seq-test", "newer-live", "t-2", "2"),
			},
			{
				type: "custom",
				id: "e3",
				parentId: "e2",
				timestamp: "2026-12-07T00:00:03.000Z",
				customType: "task-completion-intent",
				data: makeIntent("branch-seq-test", "unknown-seq", "t-3", "3"),
			},
			{
				type: "custom_message",
				id: "e4",
				parentId: "e3",
				timestamp: "2026-12-07T00:00:04.000Z",
				customType: TASK_COMPLETION_MESSAGE_TYPE,
				content: "summary",
				display: false,
				stageAdmissionKey: "restored-completions:branch-seq-test:500",
				details: {
					completionId: "restored-completions:branch-seq-test:500",
					completionIds: [],
					omittedThroughSeq: 500,
					recipientSessionId: "branch-seq-test",
					omittedCount: 1,
				},
			},
			{
				type: "message",
				id: "e5",
				parentId: "e4",
				timestamp: "2026-12-07T00:00:05.000Z",
				message: { role: "user", content: "branch-a", timestamp: 5 },
			},
			{
				type: "message",
				id: "e6",
				parentId: "e4",
				timestamp: "2026-12-07T00:00:06.000Z",
				message: { role: "user", content: "branch-b", timestamp: 6 },
			},
		];
		const dbSeqs = new Map<string, number>([
			["e1", 500],
			["e2", 501],
			// e3 intentionally omitted to test fail-safe behavior when DB seq is unavailable.
			["e4", 503],
			["e5", 504],
			["e6", 505],
		]);

		// Select non-tail leaf "e5" so sessionResumeOf runs its branch refold path (leafSeq !== index.leafSeq).
		const resume = sessionResumeOf(header, entries, "e5", undefined, undefined, (entry) => dbSeqs.get(entry.id));
		const keys = new SessionKeyDigests(resume.recovery.admissionDigests);
		assert.equal(keys.has("covered-old"), true, "DB seq 500 <= 500 is admitted");
		assert.equal(keys.has("newer-live"), false, "DB seq 501 > 500 is preserved across non-leaf refold");
		assert.equal(keys.has("unknown-seq"), false, "missing DB seq fails safe and is not falsely admitted");
	});
});
