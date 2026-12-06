import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { taskFixture, taskValue } from "../../../test/helpers/task-projection.js";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.js";
import type { ExtensionUIContext } from "../src/core/extensions/index.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import {
	dismissedAgentPanelItems,
	notifyAgentPanelChanged,
	subscribeAgentPanel,
} from "../src/core/tasks/agent-panel-source.ts";
import { bindOwnerTaskStore } from "../src/core/tasks/owner-store.js";
import type { TaskTranscriptSource } from "../src/core/tasks/supervisor.js";
import { bindTaskResumer } from "../src/core/tasks/task-resumer.ts";
import { ownerTaskViewSource } from "../src/core/tasks/task-view-source.js";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { EngineCustomUiService } from "../src/modes/interactive-engine/engine-custom-ui.ts";
import type { InteractiveEngineMessage } from "../src/modes/interactive-engine/protocol.ts";
import { bindEngineAgentView } from "../src/modes/rpc/agent-view-rpc.ts";

const flush = async () => {
	for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

function random(seed: number) {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
	return { next, int: (limit: number) => Math.floor(next() * limit) };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * An engine showing `count` subagents, each with a transcript. With `checkEverySubagent`, every change the engine is
 * told about also adds an unrelated dismissed panel item first, which makes the engine check every subagent again.
 */
async function engineWithSubagents(count: number, checkEverySubagent: boolean) {
	initTheme("dark");
	const fixture = taskFixture();
	const leases = [];
	for (let index = 0; index < count; index++) leases.push(await fixture.start(`Part ${index}`));
	const children = fixture.store.agentTasks.map((task, index) => {
		const sessionManager = SessionManager.inMemory();
		const listeners = new Set<(event: AgentSessionEvent) => void>();
		let running = true;
		// The session the transcript names, which it can change in place.
		const sessionIds = [sessionManager.getSessionId()];
		const transcript: TaskTranscriptSource = Object.assign(sessionManager, {
			getSessionId: () => sessionIds.at(-1)!,
			getSessionFile: () => `/tmp/${sessionIds.at(-1)}.jsonl`,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			isRunning: () => running,
			pauseTurn: async () => {
				running = false;
				return { steering: [], followUp: [] };
			},
		});
		fixture.runners[index]!.context.bindTranscript(transcript);
		return {
			taskId: task.ref.taskId,
			sessionIds,
			renameSession() {
				sessionIds.push(`${sessionIds[0]}-${sessionIds.length}`);
			},
			lease: leases[index]!,
			isRunning: () => running,
			startTurn() {
				running = true;
				for (const listener of [...listeners]) listener({ type: "agent_start" } as AgentSessionEvent);
			},
			intercomMessage() {
				for (const listener of [...listeners])
					listener({
						type: "message_start",
						message: {
							role: "custom",
							customType: "intercom_message",
							content: "hi",
							display: true,
							timestamp: 2,
						},
					} as AgentSessionEvent);
			},
		};
	});
	// A finished subagent stays resumable until its session ends, which tells the store nothing.
	const ended = new Set<string>();
	const stopResumer = bindTaskResumer(fixture.supervisor, {
		readOnlyReason: (taskId) => (ended.has(taskId) ? "Its session ended." : undefined),
		resume: async () => ({ ok: false, reason: "Not in this test." }),
	});
	const ownerSession = {} as AgentSession;
	bindOwnerTaskStore(ownerSession, fixture.store);
	let unrelated = 0;
	const stopForcing = checkEverySubagent
		? subscribeAgentPanel(ownerSession, () => {
				dismissedAgentPanelItems(ownerSession).add(`unrelated-${unrelated++}`);
			})
		: () => {};
	const messages: InteractiveEngineMessage[] = [];
	const customUi = new EngineCustomUiService(() => {}, new KeybindingsManager());
	const unbind = bindEngineAgentView({
		session: ownerSession,
		send: (message) => messages.push(message),
		customUi,
		ui: {
			getChatRenderSettings: () => ({}),
			getFooterDataProvider: () => undefined,
			notify: () => {},
		} as unknown as ExtensionUIContext,
	});
	cleanups.push(async () => {
		unbind();
		stopForcing();
		stopResumer();
		customUi.dispose();
		await fixture.dispose();
	});
	await flush();
	/** What the engine told the host, each notice by the index of the subagent it names. */
	const notices = () =>
		messages.flatMap((message) => {
			if (message.type !== "engine_agent_queue_invalidated") return [];
			const index = children.findIndex((child) => child.sessionIds.includes(message.sessionId));
			const ids = children[index]?.sessionIds ?? [];
			// Which of its child's sessions the notice names, and which session's file.
			const session = ids.indexOf(message.sessionId);
			const file = ids.findIndex((id) => message.sessionFile === `/tmp/${id}.jsonl`);
			return [`${index}.${session}.${file}:${message.reason}`];
		});
	return { fixture, children, ownerSession, notices, ended };
}

/** One random step a host and its subagents take; the same seed takes the same steps on any engine. */
async function step(engine: Awaited<ReturnType<typeof engineWithSubagents>>, rng: ReturnType<typeof random>) {
	const { fixture, children, ownerSession, ended } = engine;
	const index = rng.int(children.length);
	const child = children[index]!;
	const running = fixture.store.taskRecord(child.taskId)?.execution.kind === "running";
	const source = ownerTaskViewSource(fixture.store);
	switch (rng.int(11)) {
		case 0:
		case 1:
			// A report the owner refuses, as for a task that just ended, changes nothing.
			if (running)
				fixture.runners[index]!.context.reportActivity({
					reportId: `action-${rng.int(1e9)}`,
					change: { kind: "action", tool: "bash", text: `step ${rng.int(100)}` },
				});
			break;
		case 2:
			if (running)
				fixture.runners[index]!.context.reportActivity({
					reportId: `metrics-${rng.int(1e9)}`,
					change: { kind: "metrics", elapsedMs: rng.int(10_000), tokenCount: rng.int(10_000) },
				});
			break;
		case 3:
			if (running && child.isRunning()) await source.pauseTask?.(child.taskId);
			break;
		case 4:
			if (running && !child.isRunning()) child.startTurn();
			break;
		case 5:
			dismissedAgentPanelItems(ownerSession).add(`task:${child.taskId}`);
			notifyAgentPanelChanged(ownerSession);
			break;
		case 6:
			if (running) {
				if (rng.next() < 0.5) await fixture.supervisor.cancelTask(child.lease, "user");
				else
					fixture.runners[index]!.result.resolve({
						kind: "completed",
						output: fixture.store.taskRecord(child.taskId)!.output,
					});
			}
			break;
		case 7:
			if (!running) ended.add(child.taskId);
			break;
		case 8:
			// The panel changes without the task list: an extension's row, say.
			notifyAgentPanelChanged(ownerSession);
			break;
		case 9:
			// The transcript names another session in place, with nothing else about its task changing.
			child.renameSession();
			break;
		default:
			child.intercomMessage();
	}
	fixture.store.drain();
	await flush();
}

test("an engine that checks only changed subagents tells the host what one that checks every subagent does", async () => {
	for (let seed = 1; seed <= 6; seed++) {
		const incremental = await engineWithSubagents(6, false);
		const full = await engineWithSubagents(6, true);
		const steps = { incremental: random(seed), full: random(seed) };
		for (let count = 0; count < 40; count++) {
			await step(incremental, steps.incremental);
			await step(full, steps.full);
			// The same notices, by the end of the same step.
			assert.deepEqual(incremental.notices(), full.notices(), `seed ${seed} step ${count}`);
		}
		assert.ok(full.notices().length > 0, `seed ${seed} told the host something`);
		while (cleanups.length > 0) await cleanups.pop()?.();
	}
});

test("activity from running subagents makes the engine check none of them", async () => {
	const engine = await engineWithSubagents(20, false);
	const checks = vi.spyOn(engine.fixture.store, "sessionTask");
	for (const [index] of engine.children.entries())
		taskValue(
			engine.fixture.runners[index]!.context.reportActivity({
				reportId: `burst-${index}`,
				change: { kind: "action", tool: "bash", text: "step" },
			}),
		);
	engine.fixture.store.drain();
	await flush();
	assert.equal(checks.mock.calls.length, 0, `subagents were checked ${checks.mock.calls.length} times`);
});

test("a transcript that names another session in place is followed from the next change on", async () => {
	const engine = await engineWithSubagents(2, false);
	const [child] = engine.children;
	child!.renameSession();
	// Progress from the subagent: a change to the task list that a check of it would come out of the same.
	engine.fixture.runners[0]!.context.reportActivity({
		reportId: "after-rename",
		change: { kind: "metrics", elapsedMs: 1_000, tokenCount: 10 },
	});
	engine.fixture.store.drain();
	await flush();
	child!.intercomMessage();
	await flush();
	assert.deepEqual(engine.notices(), ["0.1.1:sent-elsewhere"]);
});
