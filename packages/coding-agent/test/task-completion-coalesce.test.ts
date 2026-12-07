import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { entryProjector } from "../src/core/storage/session/jsonl-entry-projection.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import {
	pendingTaskCompletionIntents,
	TASK_COMPLETION_MESSAGE_TYPE,
	type TaskCompletionEnvelope,
	TaskCompletionOutbox,
} from "../src/core/tasks/completion.js";
import {
	COALESCED_DETAILED_LIMIT,
	COALESCED_INDEX_LIMIT,
	coalesceTaskCompletionMessages,
	LIVE_NOTICE_COALESCE_THRESHOLD,
} from "../src/core/tasks/completion-coalesce.js";
import { taskCompletionMessage } from "../src/core/tasks/completion-message.js";
import type { OperationId, OwnerId, Sequence, TaskId, TaskResult } from "../src/core/tasks/contracts.js";
import { createHarness, type Harness } from "./suite/harness.js";

const harnesses: Harness[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	while (harnesses.length > 0) {
		const h = harnesses.pop()!;
		await h.session.closeSessionTasks().catch(() => {});
		await h.cleanup();
	}
});

function makeEnvelope(index: number, kind: "completed" | "failed" = "completed"): TaskCompletionEnvelope {
	return {
		completionId: `comp-${index}`,
		ownerId: "owner-1-0" as OwnerId,
		taskId: `task-1-0-${index}` as TaskId,
		terminalSequence: String(index + 1) as Sequence,
		result:
			kind === "completed"
				? {
						kind: "completed",
						output: {
							ownerId: "owner-1-0" as OwnerId,
							taskId: `task-1-0-${index}` as TaskId,
							artifactId: `output:task-1-0-${index}`,
							byteCount: "12",
							omittedRanges: [],
						},
					}
				: { kind: "failed", code: "AgentFailed", message: `boom ${index}` },
		display: false,
		taskKind: "agent",
	};
}

describe("live completion notice coalescing", () => {
	test("coalesces a large burst into one task-completion card with all completionIds and bounded output", () => {
		const count = COALESCED_INDEX_LIMIT + 15;
		const items = Array.from({ length: count }, (_, i) => {
			const envelope = makeEnvelope(i, i % 10 === 0 ? "failed" : "completed");
			const message = taskCompletionMessage(
				envelope,
				{ kind: "agent", title: `worker-${i}`, agentName: "worker" },
				`result output for job ${i}`,
			);
			return { envelope, message };
		});

		const coalesced = coalesceTaskCompletionMessages(items);
		assert.equal(coalesced.customType, TASK_COMPLETION_MESSAGE_TYPE);
		assert.equal(coalesced.display, true);
		const details = coalesced.details as {
			readonly completionId: string;
			readonly completionIds: readonly string[];
			readonly batchCount: number;
			readonly notification: {
				readonly title: string;
				readonly preview: string;
				readonly line?: { readonly label: string };
			};
		};
		assert.equal(details.batchCount, count);
		assert.equal(details.completionIds.length, count);
		assert.deepEqual(
			details.completionIds,
			items.map((item) => item.envelope.completionId),
		);
		assert.match(details.notification.title, new RegExp(`^${count} background tasks finished`));
		assert.equal(details.notification.line?.label, `${count} tasks`);
		assert.match(coalesced.content, /15 more completions omitted\. Inspect retained output with \/tasks\./);
		// Detailed excerpts are bounded to COALESCED_DETAILED_LIMIT
		assert.ok(coalesced.content.includes(`result output for job ${COALESCED_DETAILED_LIMIT - 1}`));
		assert.equal(coalesced.content.includes(`result output for job ${COALESCED_DETAILED_LIMIT}`), false);
		// Compact lines cover up to COALESCED_INDEX_LIMIT
		assert.ok(coalesced.content.includes(`Task: task-1-0-${COALESCED_INDEX_LIMIT - 1}`));
		assert.equal(coalesced.content.includes(`Task: task-1-0-${COALESCED_INDEX_LIMIT}`), false);
	});

	test("SessionHistoryIndex recognizes every completionId in a coalesced card across crash before ack", async () => {
		const store = new MemorySessionStore();
		const manager = await SessionManager.create(store, process.cwd());
		const count = LIVE_NOTICE_COALESCE_THRESHOLD + 4;
		const items = Array.from({ length: count }, (_, i) => {
			const envelope = makeEnvelope(i);
			return {
				envelope,
				message: taskCompletionMessage(envelope, { kind: "agent", title: `worker-${i}` }, `ok ${i}`),
			};
		});

		// Simulate intents saved + one coalesced card saved, then crash before acks
		await manager.appendCustomEntries(
			items.map(({ envelope }) => ({ customType: "task-completion-intent", data: envelope })),
		);
		const coalesced = coalesceTaskCompletionMessages(items);
		await manager.appendCustomMessageEntry(
			coalesced.customType,
			coalesced.content,
			coalesced.display,
			coalesced.details,
			false,
			undefined,
			items[0]!.envelope.completionId,
		);

		const reopened = await SessionManager.open(store, manager.getSessionId());
		for (const { envelope } of items) {
			assert.equal(
				reopened.hasTaskCompletionNotice(envelope.completionId),
				true,
				`every member ${envelope.completionId} must be recognized as already shown`,
			);
		}

		// Reopening outbox and flushing restored intents acknowledges all without admitting any duplicate card
		let admittedCount = 0;
		const outbox = new TaskCompletionOutbox(
			reopened,
			() => true,
			async () => {
				admittedCount += 1;
				return undefined;
			},
		);
		await outbox.flushRestored();
		outbox.close();
		assert.equal(admittedCount, 0, "no completion in the coalesced card is admitted a second time");
		assert.equal(outbox.pending.length, 0, "all intents are acknowledged after reopen");
	});

	test("admits a live burst of 12 simultaneous task completions as one coalesced card and one turn", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("Noted all 12 tasks.")]);

		const host = harness.session.getAgentTaskHost();
		const count = 12;
		const gates = Array.from({ length: count }, () => Promise.withResolvers<TaskResult>());
		const taskIds: TaskId[] = [];
		for (let i = 0; i < count; i++) {
			const started = await host.startAgentTask(
				{ kind: "agent", agent: "worker", task: `batch-task-${i}` },
				`op-coalesce-${i}` as OperationId,
				() => ({ result: gates[i]!.promise, cleanup: Promise.resolve({ kind: "reaped" as const }) }),
			);
			assert.ok(started.ok);
			taskIds.push(started.value.taskId);
			await host.observeAgentLaunch(started.value.taskId, { kind: "background" });
		}

		// Hold intent writes briefly so all 12 completions settle into the same outbox gather round
		const releaseIntents = Promise.withResolvers<void>();
		let held = false;
		const origAppend = harness.sessionManager.appendCustomEntries.bind(harness.sessionManager);
		harness.sessionManager.appendCustomEntries = async (entries) => {
			if (!held && entries.some((e) => e.customType === "task-completion-intent")) {
				held = true;
				await releaseIntents.promise;
			}
			return origAppend(entries);
		};

		for (let i = 0; i < count; i++) {
			gates[i]!.resolve({
				kind: "completed",
				output: {
					ownerId: "owner-1-0" as OwnerId,
					taskId: taskIds[i]!,
					artifactId: `output:${taskIds[i]}`,
					byteCount: "2",
					omittedRanges: [],
				},
			});
		}
		await new Promise((r) => setTimeout(r, 30));
		releaseIntents.resolve();

		await vi.waitFor(
			() => {
				const acks = harness.sessionManager
					.getEntries()
					.filter((e) => e.type === "custom" && e.customType === "task-completion-ack");
				assert.equal(acks.length, count);
			},
			{ timeout: 10_000 },
		);
		await harness.session.agent.waitForIdle();

		const cards = harness.sessionManager
			.getEntries()
			.filter((e) => e.type === "custom_message" && e.customType === TASK_COMPLETION_MESSAGE_TYPE);
		assert.ok(cards.length <= 2, `expected coalesced burst (<=2 cards), got ${cards.length}`);
		const totalCovered = cards.reduce((sum, entry) => {
			const d = (entry as { details?: { completionIds?: string[] } }).details;
			return sum + (Array.isArray(d?.completionIds) ? d.completionIds.length : 1);
		}, 0);
		assert.equal(totalCovered, count, "all 12 completions are covered by the cards");
	});

	test("partial ack of a coalesced card survives compaction and tail reopen across memory and SQLite stores without resurrecting compacted cards", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-coalesce-sql-"));
		const db = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const sqlStore = await SqlSessionStore.open(db);
		try {
			for (const store of [new MemorySessionStore(), sqlStore]) {
				const original = await SessionManager.create(store, process.cwd());
				const id = original.getSessionId();
				const listCards = (m: SessionManager) =>
					m
						.getEntries()
						.filter((e) => e.type === "custom_message" && e.customType === TASK_COMPLETION_MESSAGE_TYPE);

				await original.appendMessage({ role: "user", content: "before crash", timestamp: 1 });
				const envelopes = Array.from({ length: 12 }, (_, i) => ({
					...makeEnvelope(i),
					completionId: `partial-${i}`,
				}));
				await original.appendCustomEntries(
					envelopes.map((envelope) => ({
						customType: "task-completion-intent",
						data: envelope,
					})),
				);
				// Seed the coalesced card and only the first member's ack, as if the process crashed mid-ack.
				const coalesced = coalesceTaskCompletionMessages(
					envelopes.map((envelope, i) => ({
						envelope,
						message: taskCompletionMessage(envelope, `done ${i}`),
					})),
				);
				await original.appendCustomMessageEntry(
					coalesced.customType,
					coalesced.content,
					coalesced.display,
					coalesced.details,
				);
				await original.appendCustomEntries([
					{ customType: "task-completion-ack", data: { completionId: "partial-0" } },
				]);
				assert.equal(listCards(original).length, 1);
				assert.equal(pendingTaskCompletionIntents(original).length, 11);

				const keep = await original.appendMessage({
					role: "user",
					content: "new turn kept by compaction",
					timestamp: 2,
				});
				await original.appendCompaction("older context compacted", keep, 100, {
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
				// Compacted coalesced card stays out of the tail while every member id is recorded in admission keys.
				assert.equal(listCards(tail).length, 0, "compacted coalesced card is not pulled back into tail");
				for (let i = 0; i < 12; i++) {
					assert.equal(
						tail.getAdmissionKeys().has(`partial-${i}`),
						true,
						`admission key recorded for partial-${i}`,
					);
				}
				const h = await createHarness({ sessionManager: tail });
				harnesses.push(h);
				await h.session.startPendingRecovery("resume");
				assert.equal(listCards(tail).length, 0, "no already-shown member of the coalesced card is re-emitted");
				assert.equal(pendingTaskCompletionIntents(tail).length, 0, "remaining 11 unacked intents are acknowledged");
			}
		} finally {
			await sqlStore.close().catch(() => {});
			await db.close().catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("jsonl entry projection preserves exact details.completionIds on oversized task-completion entries", () => {
		const ids = Array.from({ length: 12 }, (_, i) => `proj-${i}`);
		const entry = {
			type: "custom_message",
			id: "entry-1",
			parentId: null,
			timestamp: "2026-12-07T00:00:00.000Z",
			customType: TASK_COMPLETION_MESSAGE_TYPE,
			content: "x".repeat(16_384),
			display: true,
			details: {
				completionId: ids[0],
				completionIds: ids,
				batchCount: ids.length,
			},
		};
		const projector = entryProjector();
		projector.feed(Buffer.from(JSON.stringify(entry), "utf8"));
		const projected = projector.finish();
		assert.ok(projected);
		assert.equal(projected.entry.type, "custom_message");
		const details = projected.entry.details as { completionId?: unknown; completionIds?: unknown };
		assert.equal(details.completionId, "proj-0");
		assert.deepEqual(details.completionIds, ids);
	});

	test("interleaved agent and command completions preserve exact order without reordering across kinds", async () => {
		const store = new MemorySessionStore();
		const seed = await SessionManager.create(store, process.cwd());
		const id = seed.getSessionId();
		await seed.appendCustomEntries([
			{
				customType: "task-completion-intent",
				data: { ...makeEnvelope(0), completionId: "ord-a0", taskKind: "agent" },
			},
			{
				customType: "task-completion-intent",
				data: { ...makeEnvelope(1), completionId: "ord-c1", taskKind: "command" },
			},
			{
				customType: "task-completion-intent",
				data: { ...makeEnvelope(2), completionId: "ord-a2", taskKind: "agent" },
			},
			{
				customType: "task-completion-intent",
				data: { ...makeEnvelope(3), completionId: "ord-c3", taskKind: "command" },
			},
		]);

		const reopened = await SessionManager.open(store, id);
		const h = await createHarness({ sessionManager: reopened });
		harnesses.push(h);
		await h.session.startPendingRecovery("resume");
		const cards = reopened
			.getEntries()
			.filter((e) => e.type === "custom_message" && e.customType === TASK_COMPLETION_MESSAGE_TYPE);
		assert.deepEqual(
			cards.map((e) => (e.type === "custom_message" ? (e.details as { completionId?: string }).completionId : "")),
			["ord-a0", "ord-c1", "ord-a2", "ord-c3"],
			"below-threshold mixed agent/command notices stay in exact completion order",
		);

		// Also verify an over-threshold contiguous agent burst followed by command + agent never pulls the trailing agent ahead of the command.
		const store2 = new MemorySessionStore();
		const seed2 = await SessionManager.create(store2, process.cwd());
		const id2 = seed2.getSessionId();
		await seed2.appendCustomEntries([
			...Array.from({ length: LIVE_NOTICE_COALESCE_THRESHOLD + 2 }, (_, i) => ({
				customType: "task-completion-intent",
				data: { ...makeEnvelope(i), completionId: `mix-a${i}`, taskKind: "agent" },
			})),
			{
				customType: "task-completion-intent",
				data: { ...makeEnvelope(90), completionId: "mix-cmd", taskKind: "command" },
			},
			{
				customType: "task-completion-intent",
				data: { ...makeEnvelope(91), completionId: "mix-a-tail", taskKind: "agent" },
			},
		]);
		const reopened2 = await SessionManager.open(store2, id2);
		const h2 = await createHarness({ sessionManager: reopened2 });
		harnesses.push(h2);
		await h2.session.startPendingRecovery("resume");
		const cards2 = reopened2
			.getEntries()
			.filter((e) => e.type === "custom_message" && e.customType === TASK_COMPLETION_MESSAGE_TYPE);
		assert.equal(cards2.length, 3, "contiguous agent burst coalesces while trailing command and agent stay in order");
		assert.deepEqual(
			cards2.map((e) => {
				if (e.type !== "custom_message") return [];
				const d = e.details as { completionId?: string; completionIds?: string[] };
				return d.completionIds ?? [d.completionId];
			}),
			[
				Array.from({ length: LIVE_NOTICE_COALESCE_THRESHOLD + 2 }, (_, i) => `mix-a${i}`),
				["mix-cmd"],
				["mix-a-tail"],
			],
		);
	});
});
