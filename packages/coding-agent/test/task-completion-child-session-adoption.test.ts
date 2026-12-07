/**
 * The notice records of a subagent's shells are saved in the subagent's own session (#7111), next to the records of
 * the subagent's own tasks. Each owner takes from that session only the notices it delivers.
 */
import assert from "node:assert/strict";
import { test } from "vitest";
import { SessionManager } from "../src/core/session-manager.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { type TaskCompletionEnvelope, TaskCompletionOutbox } from "../src/core/tasks/completion.js";
import type { Generation, OwnerId, Sequence, TaskId } from "../src/core/tasks/contracts.js";

function intent(
	completionId: string,
	ownerId: string,
	launched?: { readonly by: string; readonly in: string },
): TaskCompletionEnvelope {
	return {
		completionId,
		ownerId: ownerId as OwnerId,
		taskId: `task-${completionId}` as TaskId,
		terminalSequence: "1" as Sequence,
		result: { kind: "completed", exitCode: 0 },
		display: false,
		...(launched === undefined ? {} : { launchedBy: launched.by, launchedIn: launched.in }),
	};
}

function session(store: MemorySessionStore): Promise<SessionManager> {
	return SessionManager.create(store, process.cwd());
}

function outboxOf(session: SessionManager): TaskCompletionOutbox {
	return new TaskCompletionOutbox(
		session,
		() => true,
		async () => undefined,
		() => {},
		() => true,
		() => {},
		{ childRecords: async () => undefined },
	);
}

test("a parent takes from a subagent's session only the notices of the shells that subagent launched in its owner", async () => {
	const store = new MemorySessionStore();
	const parentSession = await session(store);
	const parentId = parentSession.getSessionId();
	const child = await session(store);
	const childId = child.getSessionId();
	for (const saved of [
		intent("childs-own-task", "child-owner"),
		intent("another-subagents-shell", "parent-owner", { by: "other-subagent", in: parentId }),
		intent("its-shell-in-another-session", "other-owner", { by: childId, in: "other-parent" }),
		intent("its-shell-here", "parent-owner", { by: childId, in: parentId }),
	])
		await child.appendCustomEntry("task-completion-intent", saved);
	const parent = outboxOf(parentSession);

	parent.adoptLaunchedIntents(childId, child);

	assert.deepEqual(
		parent.pending.map((envelope) => envelope.completionId),
		["its-shell-here"],
	);
});

test("a subagent's session does not take as its own the notices its parent saved in it for the subagent's shells", async () => {
	const store = new MemorySessionStore();
	const child = await session(store);
	await child.appendCustomEntry("task-completion-intent", intent("own-task", "child-owner"));
	await child.appendCustomEntry(
		"task-completion-intent",
		intent("shell-in-parent", "parent-owner", { by: child.getSessionId(), in: "parent" }),
	);

	const outbox = outboxOf(child);

	assert.deepEqual(
		outbox.pending.map((envelope) => envelope.completionId),
		["own-task"],
	);
});

test("a notice of a subagent's shell names the session whose owner ran it", async () => {
	const store = new MemorySessionStore();
	const parentSession = await session(store);
	const saved: unknown[] = [];
	const outbox = new TaskCompletionOutbox(
		parentSession,
		() => true,
		async () => undefined,
		() => {},
		() => true,
		() => {},
		{
			childRecords: async () => ({
				hasTaskCompletionIntent: () => false,
				hasTaskCompletionNotice: () => false,
				appendCustomEntries: async (entries) => {
					for (const entry of entries) if (entry.customType === "task-completion-intent") saved.push(entry.data);
				},
			}),
		},
	);

	outbox.record("parent-owner" as OwnerId, {
		taskId: "task-1" as TaskId,
		cursor: { generation: "1" as Generation, sequence: "2" as Sequence },
		result: { kind: "completed", exitCode: 0 },
		completionId: "shell-done",
		launchedBy: "subagent",
	});
	await outbox.flush();

	assert.deepEqual(
		saved.map((data) => (data as TaskCompletionEnvelope).launchedIn),
		[parentSession.getSessionId()],
	);
});
