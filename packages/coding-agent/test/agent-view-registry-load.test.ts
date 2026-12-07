import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { taskFixture, taskValue } from "../../../test/helpers/task-projection.js";
import type { AgentSession } from "../src/core/agent-session.js";
import type { ExtensionUIContext } from "../src/core/extensions/index.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { OperationId } from "../src/core/tasks/contracts.js";
import { bindOwnerTaskStore } from "../src/core/tasks/owner-store.js";
import { TaskAgentTranscriptPage } from "../src/modes/interactive/components/task-transcript-page.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { EngineCustomUiService } from "../src/modes/interactive-engine/engine-custom-ui.ts";
import { engineAgentViewRegistry } from "../src/modes/rpc/agent-view-engine-registry.ts";
import { bindEngineAgentView } from "../src/modes/rpc/agent-view-rpc.ts";

const flush = async () => {
	for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * The engine side of the subagents a host shows tracks every running subagent. It used to ask the task owner about
 * every subagent, and list all of them once per subagent, on every store change: with 200 subagents reporting
 * progress the engine spent its time there and keys in the agent panel, `/tasks` and a subagent's chat waited.
 */
async function engineWithSubagents(running: number) {
	initTheme("dark");
	const fixture = taskFixture();
	for (let index = 0; index < running; index++) await fixture.start(`Investigate part ${index}`);
	const customUi = new EngineCustomUiService(() => {}, new KeybindingsManager());
	const ownerSession = {} as AgentSession;
	bindOwnerTaskStore(ownerSession, fixture.store);
	const unbind = bindEngineAgentView({
		session: ownerSession,
		send: () => {},
		customUi,
		ui: {
			getChatRenderSettings: () => ({}),
			getFooterDataProvider: () => undefined,
			notify: () => {},
		} as unknown as ExtensionUIContext,
	});
	cleanups.push(async () => {
		unbind();
		customUi.dispose();
		await fixture.dispose();
	});
	await flush();
	assert.equal(fixture.store.tasks.length, running);
	return { fixture, ownerSession };
}

async function lookupsForOneProgressReport(running: number): Promise<{ lookups: number; listings: number }> {
	const { fixture } = await engineWithSubagents(running);
	const lookups = vi.spyOn(fixture.store, "resolveTask");
	const listings = vi.spyOn(fixture.store, "agentTasks", "get");
	taskValue(
		fixture.runners[Math.floor(running / 2)]!.context.reportActivity({
			reportId: `progress-${running}`,
			change: { kind: "metrics", elapsedMs: 1_000, toolCount: 1, tokenCount: 42 },
		}),
	);
	fixture.store.drain();
	await flush();
	return { lookups: lookups.mock.calls.length, listings: listings.mock.calls.length };
}

test("one change to the task list makes the engine check its subagents once", async () => {
	const { fixture } = await engineWithSubagents(3);
	const taskId = fixture.store.tasks[1]!.ref.taskId;
	const listings = vi.spyOn(fixture.store, "agentTasks", "get");
	fixture.store.setTurnInterrupted(taskId, true);
	const checks = listings.mock.calls.length;
	await flush();
	assert.equal(checks, 1, `one change listed the session's tasks ${checks} times`);
});

test("a change to the task list makes the engine check its subagents without going through the shells", async () => {
	const { fixture } = await engineWithSubagents(3);
	for (let index = 0; index < 20; index++) {
		taskValue(
			await fixture.supervisor.startCommandTask(
				fixture.owner,
				{ kind: "command", command: `echo ${index}`, terminal: { kind: "pipe" } },
				`shell-${index}` as OperationId,
			),
		);
	}
	// The shells run real commands, which end in their own time. Wait until each one has ended and been reaped, so
	// that no shell changes the task list while the one change below is counted.
	await vi.waitFor(
		() => {
			fixture.store.drain();
			const ended = fixture.store.tasks.filter(
				(task) => task.kind === "command" && task.execution.kind === "settled" && task.cleanup.kind === "reaped",
			);
			assert.equal(ended.length, 20, "every shell has ended");
		},
		{ timeout: 20_000, interval: 10 },
	);
	await flush();
	assert.equal(fixture.store.tasks.length, 23);
	const shellListings = vi.spyOn(fixture.store, "tasks", "get");
	const ownerListings = vi.spyOn(fixture.store, "ownerTasks", "get");
	const subagentListings = vi.spyOn(fixture.store, "agentTasks", "get");
	fixture.store.setTurnInterrupted(fixture.store.agentTasks[1]!.ref.taskId, true);
	await flush();
	assert.equal(subagentListings.mock.calls.length, 2, "the subagents were checked once (and once by this test)");
	assert.equal(shellListings.mock.calls.length, 0, "the session's whole task list was not listed");
	assert.equal(ownerListings.mock.calls.length, 0, "the owner's whole task list was not listed");
});

test("one subagent's progress costs the engine the same work with 100 subagents running as with 10", async () => {
	const ten = await lookupsForOneProgressReport(10);
	const hundred = await lookupsForOneProgressReport(100);
	assert.ok(ten.lookups > 0, "the changed subagent is looked up");
	assert.deepEqual(
		hundred,
		ten,
		`with 10 subagents: ${JSON.stringify(ten)}; with 100: ${JSON.stringify(hundred)} (task lookups, task listings)`,
	);
});

/**
 * Opens the first subagent's chat, then has every subagent report progress at once. Answers how many times the chat read
 * its status in each event-loop turn that read it.
 */
async function statusReadsPerTurn(running: number): Promise<number[]> {
	const { fixture, ownerSession } = await engineWithSubagents(running);
	const opened = await engineAgentViewRegistry(ownerSession)?.open(fixture.store.tasks[0]!.ref.taskId);
	assert.ok(opened, "the first subagent's chat opens");
	await flush();
	let turn = 0;
	let counting = true;
	const countTurn = () => {
		turn++;
		if (counting) setImmediate(countTurn);
	};
	setImmediate(countTurn);
	const readsByTurn = new Map<number, number>();
	const viewStatus = TaskAgentTranscriptPage.prototype.viewStatus;
	vi.spyOn(TaskAgentTranscriptPage.prototype, "viewStatus").mockImplementation(function (
		this: TaskAgentTranscriptPage,
		key,
	) {
		readsByTurn.set(turn, (readsByTurn.get(turn) ?? 0) + 1);
		return viewStatus.call(this, key);
	});
	try {
		for (const [index, runner] of fixture.runners.entries()) {
			taskValue(
				runner.context.reportActivity({
					reportId: `burst-${index}`,
					change: { kind: "metrics", elapsedMs: 2_000, toolCount: 2, tokenCount: 84 },
				}),
			);
			fixture.store.drain();
		}
		await flush();
	} finally {
		counting = false;
	}
	return [...readsByTurn.values()];
}

test("an open subagent chat reads its status at most once per event-loop turn while 100 subagents report progress", async () => {
	const reads = await statusReadsPerTurn(100);
	assert.ok(reads.length >= 1, "the progress updates the open chat's status");
	assert.ok(
		reads.every((count) => count === 1),
		`status reads in each turn that read it: ${JSON.stringify(reads)}`,
	);
});
