/** Shell launches and `/reload`: none starts while a session reloads, and a shell still waiting for a slot never does. */
import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import type { OperationId } from "../src/core/tasks/contracts.js";
import {
	chat,
	disposeHarnesses,
	finish,
	harnesses,
	lease,
	settled,
	startBackground,
	waitingCommand,
} from "./reload-shells.js";
import { createHarness } from "./suite/harness.js";

afterEach(disposeHarnesses);

test("nothing launches in the owner while the session reloads, not even a subagent's shell; launches work again after", async () => {
	const { session } = await chat();
	session.pauseQueuedMessages();
	// A subagent holds its parent's owner and launches its shells there directly, as an SDK host can.
	const { supervisor, owner } = session.getAgentTaskHost().ownerBinding;
	let refused: unknown;
	await session.reload({
		async beforeSessionStart() {
			refused = await supervisor
				.startCommandTask(
					owner,
					{ kind: "command", command: waitingCommand, terminal: { kind: "pipe" }, launchedBy: "child-session" },
					crypto.randomUUID() as OperationId,
					undefined,
					"subagent-child",
				)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
		},
	});
	assert.match(
		String(refused),
		/SessionReloading: the session is reloading; launch this again once the reload is done/,
	);
	assert.equal((refused as { code?: string }).code, "SessionReloading");
	assert.equal(session.getAgentTaskHost().taskRecords().length, 0, "the refused launch left no task");
	const id = await startBackground(session);
	await finish(session, id);
	assert.equal((await settled(session, id)).kind, "completed");
});

test("a shell still waiting for a slot when /reload runs never starts, and the next launch takes its place", async () => {
	const harness = await createHarness({
		initialActiveToolNames: ["bash", "powershell", "kill"],
		settings: { tasks: { maxShellCommands: 1 } },
	});
	harnesses.push(harness);
	harness.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Noted.")));
	const { session } = harness;
	session.pauseQueuedMessages();
	const running = await startBackground(session);
	const queued = await startBackground(session);
	assert.ok(session.getAgentTaskHost().ownerBinding.supervisor.commandSlotPlace(lease(session, queued)));
	await session.reload();
	assert.deepEqual(await settled(session, queued), { kind: "cancelled", cause: "owner-close", reload: true });
	const next = await startBackground(session);
	await finish(session, running);
	assert.equal((await settled(session, running)).kind, "completed", "the running shell went on");
	await finish(session, next);
	assert.equal((await settled(session, next)).kind, "completed", "the next launch got the freed slot");
});
