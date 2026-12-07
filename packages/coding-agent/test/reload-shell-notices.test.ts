/** A shell's notice and `/reload`: none reaches a session while it reloads, and each arrives once afterwards. */
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { ChildTaskWaits, createChildCommandTaskOwner } from "../src/core/tasks/child-command-owner.js";
import type { OperationId } from "../src/core/tasks/contracts.js";
import { chat, disposeHarnesses, finish, gatedShell, notices, settled, startBackground } from "./reload-shells.js";

afterEach(disposeHarnesses);

test("a shell that ends while the session reloads delivers one notice, once the reload is done", async () => {
	const harness = await chat();
	const { session } = harness;
	const id = await startBackground(session);
	let duringReload: string[] | undefined;
	await session.reload({
		async beforeSessionStart() {
			finish(id);
			assert.equal((await settled(session, id)).kind, "completed");
			await session._taskCompletionOutbox?.flush();
			duringReload = notices(harness);
		},
	});
	assert.deepEqual(duringReload, [], "no notice reaches the session while it reloads");
	await vi.waitFor(() => assert.equal(notices(harness).length, 1), { timeout: 10_000 });
	assert.match(notices(harness)[0]!, new RegExp(`Task: ${id}`));
	await session._taskCompletionOutbox?.flush();
	assert.equal(notices(harness).length, 1, "the notice is delivered once");
});

test("a subagent's shell that ends while its parent reloads reaches the subagent once, after the reload", async () => {
	const { session } = await chat();
	session.pauseQueuedMessages();
	const delivered: string[] = [];
	const owner = createChildCommandTaskOwner(() => session.getAgentTaskHost()).bind(
		"child-session",
		{
			isOpen: () => true,
			deliver: async (message) => {
				delivered.push(message.details.completionId);
			},
		},
		new ChildTaskWaits(),
	);
	const shell = gatedShell();
	const started = await owner.supervisor.startCommandTask(
		owner.owner,
		{ kind: "command", command: shell.command, terminal: { kind: "pipe" }, launchedBy: "child-session" },
		crypto.randomUUID() as OperationId,
		undefined,
		"subagent-child",
	);
	assert.ok(started.ok);
	const id = owner.supervisor.taskReference(started.value).taskId;
	shell.track(id);
	owner.onCommandStarted?.(id);
	assert.ok((await owner.supervisor.initialObservation(started.value, { kind: "background" })).ok);
	let duringReload: string[] | undefined;
	await session.reload({
		async beforeSessionStart() {
			finish(id);
			assert.equal((await settled(session, id)).kind, "completed");
			// Its notice is recorded, or already went.
			await vi.waitFor(
				() =>
					assert.ok(
						delivered.length > 0 ||
							session._taskCompletionOutbox?.pending.some((envelope) => envelope.taskId === id),
					),
				{ timeout: 10_000 },
			);
			await session._taskCompletionOutbox?.flush();
			duringReload = [...delivered];
		},
	});
	assert.deepEqual(duringReload, [], "nothing reaches the subagent while its parent reloads");
	await vi.waitFor(() => assert.equal(delivered.length, 1), { timeout: 10_000 });
	await session._taskCompletionOutbox?.flush();
	assert.equal(delivered.length, 1, "it reaches the subagent once");
});
