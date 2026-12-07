import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@bastani/atomic";
import { test, vi } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import type { SessionStore } from "../../packages/coding-agent/src/core/storage/session/types.js";
import type { TaskId } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import registerSubagentExtension from "../../packages/subagents/src/extension/index.js";
import { runSync } from "../../packages/subagents/src/runs/foreground/execution.js";
import {
	EARLY_CHILD_HOLD_MAX_MS,
	holdRunningSubagentChildren,
} from "../../packages/subagents/src/runs/foreground/subagent-child-hold.js";
import {
	createSubagentChildRecordSink,
	readSubagentChildRecords,
	SUBAGENT_CHILD_RECORD_TYPE,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import {
	awaitSubagentChildRestoration,
	recordReportedGoneSubagentChildren,
	restoredChildrenAwaitingIntercom,
	restoreSubagentChild,
	restoreSubagentChildren,
	SUBAGENT_AWAIT_INTERCOM_PEER_EVENT,
	SUBAGENT_RESTORED_INTERCOM_PEERS_EVENT,
	SUBAGENT_RESUME_CONTINUATION_PROMPT,
	type SubagentChildRestoreDeps,
	type SubagentRestoredIntercomPeer,
	type SubagentRestoredIntercomPeersRequest,
} from "../../packages/subagents/src/runs/foreground/subagent-child-restore.js";
import { runAgentTask } from "../../packages/subagents/src/runs/foreground/task-execution.js";
import { createCandidateModelResolver } from "../../packages/subagents/src/shared/model-resolution.js";
import type { RunSyncOptions } from "../../packages/subagents/src/shared/types.js";
import { makeTempDirectory, removeTempDirectory, sleep } from "../helpers/runtime.js";
import {
	agent,
	launchForkedSqliteChild,
	launchInterruptedChild,
	parentSession,
	RECORD_POLL_MS,
	RECORD_WAIT_MS,
	records,
	restoreDeps,
	restoreOnHaiku,
	resumeSqliteParent,
	taskHost,
	waitForRecord,
} from "./subagent-child-restoration-fixtures.js";

/** Long enough that a target matched only at the deadline is plainly late, short enough to stay inside the test budget. */
const UNMATCHED_TARGET_WAIT_MS = 10_000;

/** The boundary a context clear saves, and the one a compaction that rewrites the context saves. */
const CONTEXT_CLEAR = {
	strategy: "verbatim-lines",
	form: "cleared",
	promptVersion: 7,
	parameters: { query: "clear" },
	stats: {
		linesBefore: 4,
		linesDeleted: 4,
		linesKept: 0,
		rangeCount: 0,
		tokensBefore: 300,
		tokensAfter: 20,
		percentReduction: 93,
	},
} as const;

const CONTEXT_COMPACTION = { ...CONTEXT_CLEAR, form: "compacted", parameters: { query: "compact" } } as const;

/** Turns of a child that a later boundary removes from its session's memory. */
async function appendChildTurns(session: SessionManager, label: string): Promise<void> {
	for (let turn = 1; turn <= 3; turn += 1)
		await session.appendMessage({ role: "user", content: `${label} turn ${turn}`, timestamp: Date.now() });
}

/**
 * The child's session as a restore opens it: asserts that each of `switchIds` (entries the child saved after its
 * launch) lies before the window the session holds, where only what the session keeps of its earlier history is.
 */
async function assertBeforeWindow(opened: SessionManager, switchIds: readonly string[]): Promise<void> {
	const heldFrom = opened.getHeldTail().fromSeq;
	for (const id of switchIds) {
		const seq = await opened.findEntrySeq(id);
		assert.ok(seq !== undefined && seq < heldFrom, `entry ${id} at ${seq} lies before the window from ${heldFrom}`);
	}
}

/** A forked SQLite child launched on `sonnet:high` from a parent whose conversation is on `parentModel` at `medium`. */
async function launchForkedSonnetChild(cwd: string, runId: string, parentModel: { provider: string; id: string }) {
	const models = [
		{ provider: "anthropic", id: "claude-sonnet-5-5", reasoning: true },
		{ provider: "anthropic", id: "claude-opus-5", reasoning: true },
	];
	const modelRegistry = {
		getAvailable: () => models,
		getAll: () => models,
		find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
		hasConfiguredAuth: () => true,
	};
	return launchForkedSqliteChild(cwd, runId, {
		parentModel,
		parentThinking: "medium",
		launchOptions: {
			modelOverride: "anthropic/claude-sonnet-5-5:high",
			resolveCandidateModel: createCandidateModelResolver(modelRegistry as never, "anthropic"),
		},
	});
}

test("session recovery leaves a former workflow stage's saved children alone", async () => {
	const cwd = makeTempDirectory("subagent-retired-stage-");
	const parent = parentSession(cwd);
	const host = taskHost("recovery");
	try {
		await parent.sessionManager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, {
			version: 1,
			childId: "previous:0",
			runId: "previous",
			index: 0,
			agent: "worker",
			state: "running",
			cwd,
			owner: {
				kind: "workflow-stage",
				sessionId: parent.sessionManager.getSessionId(),
				workflowRunId: "old",
				workflowStageId: "one",
				workflowStageName: "One",
			},
		});
		assert.deepEqual(await restoreSubagentChildren(restoreDeps(parent, []), parent.ctx(host)), []);
		assert.equal(records(parent).length, 1);
	} finally {
		await host.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a background child is recorded at launch and stays restorable when its owner closes (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-record-");
	try {
		const parent = parentSession(cwd);
		const running = await launchInterruptedChild(cwd, parent, "rec1");
		assert.equal(running.childId, "rec1:0");
		assert.equal(running.agent, "worker");
		assert.equal(running.intercomTarget, "subagent-worker-rec1-1");
		assert.equal(running.intercomGroup, "lane-group");
		assert.equal(running.orchestratorTarget, "parent-session");
		assert.deepEqual(running.owner, { kind: "session", sessionId: parent.sessionManager.getSessionId() });
		assert.ok(running.childSessionFile && existsSync(running.childSessionFile));
		assert.match(readFileSync(running.childSessionFile, "utf8"), /original task/);
		assert.equal(readSubagentChildRecords(parent.sessionManager.getEntries()).get("rec1:0")?.state, "running");
		assert.equal(records(parent).filter((record) => record.state === "terminal").length, 0);
	} finally {
		removeTempDirectory(cwd);
	}
});

test("a settled background child is recorded terminal and is never relaunched (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-terminal-");
	const host = taskHost("parent");
	try {
		const parent = parentSession(cwd);
		const response = await runAgentTask({
			host,
			cwd,
			agents: [agent],
			agent: "worker",
			task: "finish",
			options: { cwd, runId: "done1", index: 0, sessionDir: join(cwd, "children") },
			recordChild: createSubagentChildRecordSink(parent.pi, parent.ctx(host)),
			runtime: {
				runSync: (...args) =>
					runSync(args[0], args[1], args[2], args[3], { ...args[4], testSession: { output: "ok" } }),
			},
		});
		assert.equal(response.kind, "admitted");
		await host.waitForTask(response.observation.taskId as TaskId);
		const terminal = await waitForRecord(parent, "terminal");
		assert.equal(terminal.terminalStatus, "ok");
		const launched: RunSyncOptions[] = [];
		const outcome = await restoreSubagentChild(restoreDeps(parent, launched), parent.ctx(host), "done1:0");
		assert.equal(outcome.kind, "terminal");
		assert.equal(launched.length, 0);
		assert.deepEqual(await restoreSubagentChildren(restoreDeps(parent, launched), parent.ctx(host)), []);
	} finally {
		await host.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a relaunched child that has not re-registered with Intercom is reported as still coming back until it settles (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-pending-peer-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		const original = await launchInterruptedChild(cwd, parent, "pend1");
		const previousIntercomId = randomUUID();
		const childSession = await SessionManager.open(original.childSessionFile!, undefined, cwd);
		await childSession.appendCustomEntry("intercom_session_identity", {
			sessionId: original.childSessionId,
			intercomSessionId: previousIntercomId,
		});
		// Intercom never sees the relaunched child register.
		const emitted = parent.pi.events.emit.bind(parent.pi.events);
		parent.pi.events.emit = (channel: string, data: unknown) => {
			if (channel === SUBAGENT_AWAIT_INTERCOM_PEER_EVENT) {
				(data as { completion?: Promise<boolean> }).completion = Promise.resolve(false);
				return;
			}
			emitted(channel, data);
		};
		const settle = Promise.withResolvers<void>();
		const deps: SubagentChildRestoreDeps = {
			pi: parent.pi,
			config: {},
			discoverAgents: () => ({ agents: [agent] }),
			runtime: {
				runSync: (...args) =>
					runSync(args[0], args[1], args[2], args[3], {
						...args[4],
						testSession: { output: "resumed", promptGate: settle.promise },
					}),
			},
		};
		const ctx = parent.ctx(resumedHost);
		const ownerSessionId = parent.sessionManager.getSessionId();
		assert.deepEqual(restoredChildrenAwaitingIntercom(ownerSessionId), [], "nothing is relaunched yet");

		const outcome = await restoreSubagentChild(deps, ctx, "pend1:0");
		assert.equal(outcome.kind, "restored");
		assert.equal(outcome.kind === "restored" && outcome.intercomLive, false);
		const awaiting: SubagentRestoredIntercomPeer[] = [
			{ name: "subagent-worker-pend1-1", ids: [original.childSessionId!, previousIntercomId] },
		];
		assert.deepEqual(restoredChildrenAwaitingIntercom(ownerSessionId), awaiting);
		assert.deepEqual(
			restoredChildrenAwaitingIntercom("another-session"),
			[],
			"another session's children are not reported",
		);

		// Intercom reaches the same answer through the subagents extension.
		const listeners = new Map<string, Array<(payload: unknown) => void>>();
		registerSubagentExtension({
			registerTool: () => {},
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: () => {},
			on: () => {},
			events: {
				on: (channel: string, listener: (payload: unknown) => void) => {
					listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
					return () => {};
				},
				emit: () => {},
			},
			getSessionName: () => "parent-session",
		} as unknown as ExtensionAPI);
		const request: SubagentRestoredIntercomPeersRequest = { ownerSessionId };
		for (const listener of listeners.get(SUBAGENT_RESTORED_INTERCOM_PEERS_EVENT) ?? []) listener(request);
		assert.deepEqual(await request.completion, awaiting);

		settle.resolve();
		await resumedHost.waitForTask(outcome.kind === "restored" ? (outcome.taskId as TaskId) : ("" as TaskId));
		await vi.waitFor(() => assert.deepEqual(restoredChildrenAwaitingIntercom(ownerSessionId), []), {
			timeout: RECORD_WAIT_MS,
			interval: RECORD_POLL_MS,
		});
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a resumed session holds its interrupted children's targets as soon as it starts, and its recovery takes the hold over under the same capability (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-early-hold-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		const original = await launchInterruptedChild(cwd, parent, "early1");
		// A sibling finished before the restart; only early1 was interrupted.
		await parent.pi.appendEntry(SUBAGENT_CHILD_RECORD_TYPE, {
			...original,
			childId: "early2:0",
			runId: "early2",
			intercomTarget: "subagent-worker-early2-1",
			state: "terminal",
			terminalStatus: "completed",
		});
		parent.holds.length = 0;
		parent.authorizations.length = 0;

		const ctx = parent.ctx(resumedHost);
		await holdRunningSubagentChildren(parent.pi.events as never, ctx);
		assert.deepEqual(parent.authorizations, ["subagent-worker-early1-1"], "only the interrupted child is held");
		assert.deepEqual(parent.holds, [
			{ reserve: "fresh-capability-1", aliases: [original.childSessionId], group: "lane-group" },
		]);
		await holdRunningSubagentChildren(parent.pi.events as never, ctx);
		assert.equal(parent.authorizations.length, 1, "holding again never authorizes the child twice");

		const launched: RunSyncOptions[] = [];
		const outcome = await restoreSubagentChild(restoreDeps(parent, launched), ctx, "early1:0");
		assert.equal(outcome.kind, "restored");
		assert.deepEqual(parent.authorizations, ["subagent-worker-early1-1"], "the restoration reuses the hold it found");
		assert.equal(launched[0]?.supervisorAuthorization?.capability, "fresh-capability-1");
		await resumedHost.waitForTask((outcome as { taskId: string }).taskId as TaskId);
		assert.deepEqual(
			parent.holds,
			[
				{ reserve: "fresh-capability-1", aliases: [original.childSessionId], group: "lane-group" },
				{ reserve: "fresh-capability-1", aliases: [original.childSessionId], group: "lane-group" },
				{ release: "fresh-capability-1" },
			],
			"the hold never lapses between session start and the child's end: the restoration refreshes it, it does not start over",
		);
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("the subagents extension holds interrupted children when a session is opened and ends the holds with the session, but not after a reload or in a child (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-early-extension-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		const original = await launchInterruptedChild(cwd, parent, "early5");
		parent.holds.length = 0;
		parent.authorizations.length = 0;
		const handlers = new Map<string, Array<(event: object, ctx: ExtensionContext) => unknown>>();
		registerSubagentExtension({
			registerTool: () => {},
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: () => {},
			on: (event: string, handler: (event: object, ctx: ExtensionContext) => unknown) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
			events: parent.pi.events,
			getSessionName: () => "parent-session",
		} as unknown as ExtensionAPI);
		const fire = async (event: string, payload: object, ctx: ExtensionContext) => {
			for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
		};
		const ctx = parent.ctx(resumedHost);

		await fire("session_start", { type: "session_start", reason: "reload" }, ctx);
		await sleep(200);
		assert.deepEqual(parent.authorizations, [], "after a reload the running children are alive: nothing is held");
		const child = { ...ctx, subagentPolicy: { depth: 1 } } as ExtensionContext;
		await fire("session_start", { type: "session_start", reason: "resume" }, child);
		await sleep(200);
		assert.deepEqual(parent.authorizations, [], "a subagent child never owns children");

		await fire("session_start", { type: "session_start", reason: "resume" }, ctx);
		await vi.waitFor(() => assert.deepEqual(parent.authorizations, ["subagent-worker-early5-1"]), {
			timeout: RECORD_WAIT_MS,
			interval: RECORD_POLL_MS,
		});
		await vi.waitFor(
			() =>
				assert.deepEqual(parent.holds[0], {
					reserve: "fresh-capability-1",
					aliases: [original.childSessionId],
					group: "lane-group",
				}),
			{ timeout: RECORD_WAIT_MS, interval: RECORD_POLL_MS },
		);

		await fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
		await vi.waitFor(() => assert.deepEqual(parent.holds.at(-1), { release: "fresh-capability-1" }), {
			timeout: RECORD_WAIT_MS,
			interval: RECORD_POLL_MS,
		});
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a hold taken at session start that no recovery takes over ends instead of outliving the session or its host (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-early-expiry-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		await launchInterruptedChild(cwd, parent, "early4");
		parent.holds.length = 0;
		parent.authorizations.length = 0;
		const ctx = parent.ctx(resumedHost);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const held = holdRunningSubagentChildren(parent.pi.events as never, ctx);
			await vi.advanceTimersByTimeAsync(10);
			await held;
			assert.equal(parent.holds.length >= 1, true, "the child is held");
			assert.equal(
				parent.holds.some((hold) => "release" in hold),
				false,
			);
			await vi.advanceTimersByTimeAsync(EARLY_CHILD_HOLD_MAX_MS - 1_000);
			assert.equal(
				parent.holds.some((hold) => "release" in hold),
				false,
				"still held while recovery may yet restore the child",
			);
			await vi.advanceTimersByTimeAsync(1_000);
			assert.deepEqual(parent.holds.at(-1), { release: "fresh-capability-1" });
		} finally {
			vi.useRealTimers();
		}
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a restored child continues on its own session's model and thinking level, not the parent's current ones (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-model-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const sonnet = { provider: "anthropic", id: "claude-sonnet-5-5", reasoning: true };
		const haiku = { provider: "anthropic", id: "claude-haiku-5", reasoning: true };
		const models = [sonnet, haiku];
		const parent = parentSession(cwd);
		const original = await launchInterruptedChild(cwd, parent, "model1");
		// The model and thinking level the child was running on before the restart, persisted in its own session.
		const childSession = await SessionManager.open(original.childSessionFile!, undefined, cwd);
		await childSession.appendModelChange(sonnet.provider, sonnet.id);
		await childSession.appendThinkingLevelChange("high");

		// After the restart the parent runs on a different model and thinking level.
		const resumedCtx = {
			...parent.ctx(resumedHost),
			model: haiku,
			thinkingLevel: "low",
			modelRegistry: {
				getAvailable: () => models,
				getAll: () => models,
				find: (provider: string, id: string) =>
					models.find((model) => model.provider === provider && model.id === id),
				hasConfiguredAuth: () => true,
			},
		} as unknown as ExtensionContext;
		const results: Array<{ model?: string; thinking?: string }> = [];
		const deps: SubagentChildRestoreDeps = {
			...restoreDeps(parent, []),
			runtime: {
				runSync: async (...args) => {
					const result = await runSync(args[0], args[1], args[2], args[3], {
						...args[4],
						testSession: { output: "resumed" },
					});
					results.push({ model: result.model, thinking: result.thinking });
					return result;
				},
			},
		};

		const outcome = await restoreSubagentChild(deps, resumedCtx, "model1:0");
		assert.equal(outcome.kind, "restored");
		assert.ok((await resumedHost.waitForTask(outcome.taskId as TaskId)).ok);
		assert.equal(results.length, 1);
		assert.match(results[0]!.model ?? "", /^anthropic\/claude-sonnet-5-5\b/);
		assert.equal(results[0]!.thinking, "high");
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a forked session never restores or reports the background children of the session it was forked from (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-fork-");
	const resumedHost = taskHost("after-restart");
	try {
		const original = await SessionManager.create(cwd, join(cwd, "sessions"));
		await original.appendMessage({ role: "user", content: "parent request", timestamp: Date.now() });
		const parent = parentSession(cwd, original);
		await launchInterruptedChild(cwd, parent, "fork1");
		const sessionFile = original.getSessionFile();
		assert.ok(sessionFile, "the original session is file-backed");

		// `/fork` and `atomic --fork` copy every entry, the child records included, into a new session. A file forked
		// into its own directory is copied whole, as main copied it; a proven other store gets only the window.
		const forkedFrom = await SessionManager.forkFrom(sessionFile, cwd, join(cwd, "sessions"));
		const branched = await SessionManager.open(sessionFile, undefined, cwd);
		await branched.createBranchedSession(branched.getLeafId()!);
		for (const fork of [forkedFrom, branched]) {
			assert.notEqual(fork.getSessionId(), original.getSessionId());
			assert.equal(
				fork
					.getEntries()
					.filter((entry) => entry.type === "custom" && entry.customType === SUBAGENT_CHILD_RECORD_TYPE).length,
				records(parent).length,
				"the fork carries a copy of the original's child records",
			);
			const forked = parentSession(cwd, fork);
			const launched: RunSyncOptions[] = [];
			assert.deepEqual(await restoreSubagentChildren(restoreDeps(forked, launched), forked.ctx(resumedHost)), []);
			const byId = await restoreSubagentChild(restoreDeps(forked, launched), forked.ctx(resumedHost), "fork1:0");
			assert.equal(byId.kind, "unrestorable");
			assert.equal(launched.length, 0, "a fork must not relaunch the original's child");
			assert.deepEqual(forked.authorizations, [], "a fork must not claim the original child's Intercom name");
		}

		const launched: RunSyncOptions[] = [];
		const [outcome] = await restoreSubagentChildren(restoreDeps(parent, launched), parent.ctx(resumedHost));
		assert.equal(outcome?.kind, "restored", "the session that launched the child still restores it");
		assert.equal(launched.length, 1);
		if (outcome?.kind === "restored") await resumedHost.waitForTask(outcome.taskId as TaskId);
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a restored child's pre-restart Intercom id is matched past a sibling's, and a target that is no child's is answered at once (#5097)", async () => {
	const cwd = makeTempDirectory("subagent-child-two-ids-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		await launchInterruptedChild(cwd, parent, "first1");
		await launchInterruptedChild(cwd, parent, "second1");
		const children = readSubagentChildRecords(parent.sessionManager.getEntries());
		const previousIds = new Map<string, string>();
		for (const childId of ["first1:0", "second1:0"]) {
			const child = children.get(childId)!;
			const previousIntercomId = randomUUID();
			previousIds.set(childId, previousIntercomId);
			const childSession = await SessionManager.open(child.childSessionFile!, undefined, cwd);
			await childSession.appendCustomEntry("intercom_session_identity", {
				sessionId: child.childSessionId,
				intercomSessionId: previousIntercomId,
			});
		}
		const emitted = parent.pi.events.emit.bind(parent.pi.events);
		parent.pi.events.emit = (channel: string, data: unknown) => {
			if (channel === SUBAGENT_AWAIT_INTERCOM_PEER_EVENT) {
				(data as { completion?: Promise<boolean> }).completion = Promise.resolve(false);
				return;
			}
			emitted(channel, data);
		};
		const outcomes = await restoreSubagentChildren(restoreDeps(parent, []), parent.ctx(resumedHost));
		assert.deepEqual(
			outcomes.map((outcome) => outcome.kind),
			["restored", "restored"],
		);
		const owner = parent.sessionManager.getSessionId();
		const entries = parent.sessionManager.getEntries();

		// The relaunched child that has not registered is still starting: its hold keeps the send, which goes out.
		const second = await awaitSubagentChildRestoration(owner, entries, previousIds.get("second1:0")!, RECORD_WAIT_MS);
		assert.equal(second, undefined);

		// Every id is known, so a target that is none of them is not held until the deadline.
		const started = Date.now();
		assert.equal(
			await awaitSubagentChildRestoration(owner, entries, "someone-else", UNMATCHED_TARGET_WAIT_MS),
			undefined,
		);
		assert.equal(
			await awaitSubagentChildRestoration("another-owner", entries, "someone-else", UNMATCHED_TARGET_WAIT_MS),
			undefined,
		);
		assert.ok(Date.now() - started < UNMATCHED_TARGET_WAIT_MS / 2, "an unmatched target waited for the deadline");
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("only the children reported gone are recorded gone; a restored child keeps recording its own progress (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-gone-mixed-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		await launchInterruptedChild(cwd, parent, "keep1");
		await launchInterruptedChild(cwd, parent, "lose1");
		const lost = readSubagentChildRecords(parent.sessionManager.getEntries()).get("lose1:0");
		rmSync(lost!.childSessionFile!, { force: true });

		const outcomes = await restoreSubagentChildren(restoreDeps(parent, []), parent.ctx(resumedHost));
		assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ["restored", "unrestorable"]);
		await recordReportedGoneSubagentChildren(parent.pi, outcomes);

		const settled = outcomes.find((outcome) => outcome.kind === "restored");
		assert.ok(settled?.kind === "restored");
		assert.ok((await resumedHost.waitForTask(settled.taskId as TaskId)).ok);
		const final = readSubagentChildRecords(parent.sessionManager.getEntries());
		assert.equal(final.get("lose1:0")?.terminalStatus, "gone");
		assert.notEqual(final.get("keep1:0")?.terminalStatus, "gone");
		assert.equal(records(parent).filter((record) => record.terminalStatus === "gone").length, 1);
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a background child in the default SQLite session store is restored by its session id on resume (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-sqlite-");
	const resumedHost = taskHost("parent-after-restart");
	let resumedStore: SessionStore | undefined;
	try {
		const { parentId, running } = await launchForkedSqliteChild(cwd, "sql1");
		assert.ok(running.childSessionId);
		assert.equal(running.childSessionFile, undefined);

		const resumed = await resumeSqliteParent(cwd, parentId);
		resumedStore = resumed.store;
		const launched: RunSyncOptions[] = [];
		const outcome = await restoreSubagentChild(
			restoreDeps(resumed.parent, launched),
			resumed.parent.ctx(resumedHost),
			"sql1:0",
		);
		assert.equal(outcome.kind, "restored");
		assert.equal(outcome.intercomLive, true);
		assert.deepEqual(resumed.parent.authorizations, ["subagent-worker-sql1-1"]);
		assert.equal(launched[0]?.resumeSession, true);
		assert.equal(launched[0]?.sessionManager?.getSessionId(), running.childSessionId);

		const settled = await resumedHost.waitForTask(outcome.taskId as TaskId);
		assert.ok(settled.ok);
		const transcript = await SessionManager.open(resumedStore, running.childSessionId, cwd);
		const text = JSON.stringify(transcript.getEntries());
		assert.match(text, /original task/);
		assert.ok(text.includes(SUBAGENT_RESUME_CONTINUATION_PROMPT));
	} finally {
		await resumedHost.close("session-close");
		await resumedStore?.close();
		removeTempDirectory(cwd);
	}
});

test("a forked child launched with a model thinking suffix is restored on that thinking level, not the copied parent's (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-fork-thinking-");
	const resumedHost = taskHost("parent-after-restart");
	let resumedStore: SessionStore | undefined;
	try {
		const sonnet = { provider: "anthropic", id: "claude-sonnet-4-6", reasoning: true };
		const models = [sonnet];
		const modelRegistry = {
			getAvailable: () => models,
			getAll: () => models,
			find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
			hasConfiguredAuth: () => true,
		};
		// The forked child's own session holds only the thinking level and model copied from its parent;
		// `:low` is applied at launch without writing an entry of its own.
		const { parentId, running } = await launchForkedSqliteChild(cwd, "think1", {
			parentModel: sonnet,
			parentThinking: "medium",
			launchOptions: {
				modelOverride: `${sonnet.provider}/${sonnet.id}:low`,
				resolveCandidateModel: createCandidateModelResolver(modelRegistry as never, sonnet.provider),
			},
		});

		const resumed = await resumeSqliteParent(cwd, parentId);
		resumedStore = resumed.store;
		const resumedCtx = {
			...resumed.parent.ctx(resumedHost),
			model: sonnet,
			thinkingLevel: "medium",
			modelRegistry,
		} as unknown as ExtensionContext;
		const results: Array<{ model?: string; thinking?: string }> = [];
		const deps: SubagentChildRestoreDeps = {
			...restoreDeps(resumed.parent, []),
			runtime: {
				runSync: async (...args) => {
					const result = await runSync(args[0], args[1], args[2], args[3], {
						...args[4],
						testSession: { output: "resumed" },
					});
					results.push({ model: result.model, thinking: result.thinking });
					return result;
				},
			},
		};

		const outcome = await restoreSubagentChild(deps, resumedCtx, "think1:0");
		assert.equal(outcome.kind, "restored");
		assert.ok((await resumedHost.waitForTask(outcome.taskId as TaskId)).ok);
		assert.equal(results.length, 1);
		assert.match(results[0]!.model ?? "", /^anthropic\/claude-sonnet-4-6\b/);
		assert.equal(results[0]!.thinking, "low");
		assert.ok(running.childSessionId);
	} finally {
		await resumedHost.close("session-close");
		await resumedStore?.close();
		removeTempDirectory(cwd);
	}
});

test("a restored child that fell back keeps the model its launch asked for beside the one it continues on (#4188)", async () => {
	const cwd = makeTempDirectory("subagent-child-named-fallback-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		const original = await launchInterruptedChild(cwd, parent, "named2", "lane-group", undefined, {
			modelOverride: "anthropic/claude-sonnet-5-5:high",
		});
		assert.equal(original.namedModel, "anthropic/claude-sonnet-5-5:high");
		// The child had moved to a fallback of its own before the restart.
		const childSession = await SessionManager.open(original.childSessionFile!, undefined, cwd);
		await childSession.appendModelChange("anthropic", "claude-haiku-5");

		const results = await restoreOnHaiku(parent, resumedHost, "named2");
		assert.equal(results.length, 1);
		assert.match(results[0]!.model ?? "", /^anthropic\/claude-haiku-5\b/);
		assert.equal(results[0]!.requestedModel, "anthropic/claude-sonnet-5-5:high");
		const restoredRecord = await waitForRecord(
			parent,
			"terminal",
			(record) => record.runId === "named2" && record.taskId !== original.taskId,
		);
		assert.equal(restoredRecord.namedModel, "anthropic/claude-sonnet-5-5:high");
		assert.equal(restoredRecord.requestedModel, "anthropic/claude-sonnet-5-5:high");
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a restored child continues on the fallback model and thinking level it moved to before a context clear (#6116)", async () => {
	const cwd = makeTempDirectory("subagent-child-fallback-cleared-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		const original = await launchInterruptedChild(cwd, parent, "cleared1", "lane-group", undefined, {
			modelOverride: "anthropic/claude-sonnet-5-5:high",
		});
		const childSession = await SessionManager.open(original.childSessionFile!, undefined, cwd);
		await appendChildTurns(childSession, "before the fallback");
		// The launch model failed and the child moved on to its fallback, at the fallback's thinking level.
		const fallback = await childSession.appendModelChange("anthropic", "claude-opus-5", {
			requested: "anthropic/claude-sonnet-5-5",
			from: "anthropic/claude-sonnet-5-5",
			reason: "503 provider unavailable",
		});
		const level = await childSession.appendThinkingLevelChange("medium");
		await appendChildTurns(childSession, "on the fallback");
		await childSession.appendCompaction("The context was cleared.", null, 300, CONTEXT_CLEAR);
		await childSession.appendMessage({ role: "user", content: "after the clear", timestamp: Date.now() });
		const opened = await SessionManager.open(original.childSessionFile!, undefined, cwd);
		await assertBeforeWindow(opened, [fallback, level]);

		const results = await restoreOnHaiku(parent, resumedHost, "cleared1");
		assert.equal(results.length, 1);
		assert.match(results[0]!.model ?? "", /^anthropic\/claude-opus-5\b/);
		assert.equal(results[0]!.thinking, "medium");
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a restored SQLite child continues on the model and thinking level it chose across a clear and a later compaction (#6116)", async () => {
	const cwd = makeTempDirectory("subagent-child-sqlite-compacted-");
	const resumedHost = taskHost("parent-after-restart");
	let resumedStore: SessionStore | undefined;
	try {
		const { parentId, running } = await launchForkedSonnetChild(cwd, "compacted1", {
			provider: "anthropic",
			id: "claude-sonnet-5-5",
		});
		const resumed = await resumeSqliteParent(cwd, parentId);
		resumedStore = resumed.store;
		const childSession = await SessionManager.open(resumedStore, running.childSessionId!, cwd);
		const model = await childSession.appendModelChange("anthropic", "claude-opus-5");
		await appendChildTurns(childSession, "on opus");
		await childSession.appendCompaction("The context was cleared.", null, 300, CONTEXT_CLEAR);
		const level = await childSession.appendThinkingLevelChange("minimal");
		await appendChildTurns(childSession, "at minimal");
		await childSession.appendCompaction("The child moved to opus at minimal.", null, 300, CONTEXT_COMPACTION);
		await childSession.appendMessage({ role: "user", content: "after the compaction", timestamp: Date.now() });
		const opened = await SessionManager.open(resumedStore, running.childSessionId!, cwd);
		await assertBeforeWindow(opened, [model, level]);

		const results = await restoreOnHaiku(resumed.parent, resumedHost, "compacted1");
		assert.equal(results.length, 1);
		assert.match(results[0]!.model ?? "", /^anthropic\/claude-opus-5\b/);
		assert.equal(results[0]!.thinking, "minimal");
	} finally {
		await resumedHost.close("session-close");
		await resumedStore?.close();
		removeTempDirectory(cwd);
	}
});

test("a restored forked child that changed only its thinking level before a clear keeps its launch model, not the parent's copied model (#6116)", async () => {
	const cwd = makeTempDirectory("subagent-child-sqlite-level-cleared-");
	const resumedHost = taskHost("parent-after-restart");
	let resumedStore: SessionStore | undefined;
	try {
		// The child's session starts with the parent's opus; its launch runs sonnet without saving a model change.
		const { parentId, running } = await launchForkedSonnetChild(cwd, "level1", {
			provider: "anthropic",
			id: "claude-opus-5",
		});
		const resumed = await resumeSqliteParent(cwd, parentId);
		resumedStore = resumed.store;
		const childSession = await SessionManager.open(resumedStore, running.childSessionId!, cwd);
		const level = await childSession.appendThinkingLevelChange("minimal");
		await appendChildTurns(childSession, "at minimal");
		await childSession.appendCompaction("The context was cleared.", null, 300, CONTEXT_CLEAR);
		await childSession.appendMessage({ role: "user", content: "after the clear", timestamp: Date.now() });
		const opened = await SessionManager.open(resumedStore, running.childSessionId!, cwd);
		await assertBeforeWindow(opened, [level]);
		assert.equal(opened.buildSessionContext().model?.modelId, "claude-opus-5", "the session still holds the copy");

		const results = await restoreOnHaiku(resumed.parent, resumedHost, "level1");
		assert.equal(results.length, 1);
		assert.match(results[0]!.model ?? "", /^anthropic\/claude-sonnet-5-5\b/);
		assert.equal(results[0]!.thinking, "minimal");
	} finally {
		await resumedHost.close("session-close");
		await resumedStore?.close();
		removeTempDirectory(cwd);
	}
});
