import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentWakeDispatcher, createEventBus, type ExtensionAPI, type ExtensionContext } from "@bastani/atomic";
import { test } from "vitest";
import { SESSION_LIFECYCLE_ENTRY_TYPE } from "../../packages/coding-agent/src/core/session-crash-loop.ts";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import registerSubagentsExtension from "../../packages/subagents/src/extension/index.js";
import { SUBAGENT_ENDED_CHILD_WAKE_EVENT } from "../../packages/subagents/src/runs/foreground/ended-child-wakes.js";
import { SUBAGENT_RELEASED_CHILD_WAKE_EVENT } from "../../packages/subagents/src/runs/foreground/released-child-wakes.js";
import {
	interruptedStillRunningResult,
	reportInterruptedStillRunningCalls,
	wakeReleasedChildrenOfEarlierProcess,
} from "../../packages/subagents/src/runs/foreground/released-children.js";
import {
	readSubagentChildRecords,
	SUBAGENT_CHILD_RECORD_TYPE,
	SUBAGENT_CHILD_RELEASED_STATUS,
	type SubagentChildRecord,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import {
	restoreSubagentChild,
	restoreSubagentChildren,
	subagentChildRestoreNotices,
} from "../../packages/subagents/src/runs/foreground/subagent-child-restore.js";
import { reopenChildSession } from "../../packages/subagents/src/runs/foreground/subagent-child-session.js";
import { resumeAwaitingSubagentChildren } from "../../packages/subagents/src/runs/foreground/subagent-run-control.js";
import type { RunSyncOptions } from "../../packages/subagents/src/shared/types.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";
import {
	launchInterruptedChild,
	parentSession,
	restoreDeps,
	taskHost,
} from "../integration/subagent-child-restoration-fixtures.js";

test("crash-loop guard stops restoreSubagentChildren from auto-relaunching running children and marks them paused · awaiting resume", async () => {
	const cwd = makeTempDirectory("subagent-crash-loop-guard-");
	const resumedHost = taskHost("parent-after-crash-loop");
	try {
		const parent = parentSession(cwd);
		await launchInterruptedChild(cwd, parent, "loop1");
		// Simulate previous recovery attempt ending uncleanly (no healthy / clean-close entry).
		await parent.sessionManager.appendCustomEntry(SESSION_LIFECYCLE_ENTRY_TYPE, {
			event: "start",
			sessionId: parent.sessionManager.getSessionId(),
			token: "earlier-proc:111",
			attemptKind: "recovery",
		});

		const launched: RunSyncOptions[] = [];
		const deps = restoreDeps(parent, launched);
		const outcomes = await restoreSubagentChildren(deps, parent.ctx(resumedHost));

		assert.equal(launched.length, 0, "crash-loop guard never auto-restarts children");
		assert.equal(outcomes.length, 1);
		assert.equal(outcomes[0]?.kind, "crash-loop-paused");
		const notices = subagentChildRestoreNotices(outcomes);
		assert.equal(notices.length, 1);
		assert.match(notices[0]!, /paused · awaiting resume/);
		assert.match(notices[0]!, /subagent\(\{ action: "resume", id: "loop1:0"/);
		const latest = readSubagentChildRecords(
			parent.sessionManager.getEntries(),
			parent.sessionManager.getSessionId(),
		).get("loop1:0");
		assert.equal(latest?.state, "terminal");
		assert.equal(latest?.terminalStatus, "paused");
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("reopenChildSession fails closed on automatic resume when a legacy record has childSessionFile without childSessionId", async () => {
	const cwd = makeTempDirectory("subagent-path-only-refusal-");
	try {
		const store = new MemorySessionStore();
		const manager = await SessionManager.create(store, cwd);
		const dummyFile = join(cwd, "legacy-child.jsonl");
		writeFileSync(
			dummyFile,
			'{"type":"session","version":3,"id":"other-session","timestamp":"2026-01-01T00:00:00Z","cwd":"."}\n',
		);

		const result = await reopenChildSession(
			{ sessionManager: manager },
			{ cwd, childSessionFile: dummyFile },
			{ requireChildSessionId: true },
		);
		assert.ok("reason" in result, "legacy path-only record must be refused for automatic resume");
		assert.match(result.reason, /session id was not recorded/);
	} finally {
		removeTempDirectory(cwd);
	}
});

test("crash-loop guard suppresses resumeAwaitingSubagentChildren even when resumeInFlight is auto", async () => {
	const cwd = makeTempDirectory("subagent-crash-loop-awaiting-");
	const resumedHost = taskHost("parent-after-crash-loop-awaiting");
	try {
		const parent = parentSession(cwd);
		const ownerId = parent.sessionManager.getSessionId();
		await parent.sessionManager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, {
			version: 1,
			childId: "paused1:0",
			runId: "paused1",
			index: 0,
			agent: "worker",
			state: "terminal",
			terminalStatus: "paused",
			cwd,
			owner: { kind: "session", sessionId: ownerId },
		} satisfies SubagentChildRecord);
		await parent.sessionManager.appendCustomEntry(SESSION_LIFECYCLE_ENTRY_TYPE, {
			event: "start",
			sessionId: ownerId,
			token: "earlier-proc:222",
			attemptKind: "recovery",
		});

		const launched: RunSyncOptions[] = [];
		await resumeAwaitingSubagentChildren(restoreDeps(parent, launched), parent.ctx(resumedHost), "auto", () => true);
		assert.equal(launched.length, 0, "resumeAwaitingSubagentChildren does not auto-resume during crash loop");
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("crash-loop guard holds interrupted tool results for released children without waking or redispatching them", async () => {
	const dispatcher = agentWakeDispatcher();
	const woken: string[] = [];
	const stop = dispatcher.handle("subagents/owner-1", async (key) => {
		woken.push(key);
	});
	try {
		const appended: Array<{ type: string; data: unknown }> = [];
		const atomic = {
			appendEntry: async (type: string, data?: unknown) => {
				appended.push({ type, data });
			},
		};
		const record: SubagentChildRecord = {
			version: 1,
			childId: "rel1:0",
			runId: "rel1",
			index: 0,
			agent: "worker",
			state: "terminal",
			terminalStatus: SUBAGENT_CHILD_RELEASED_STATUS,
			ownerGeneration: "earlier-process",
			cwd: process.cwd(),
			owner: { kind: "session", sessionId: "owner-1" },
			waitingOn: [{ toolCallId: "bash-1", toolName: "bash" }],
			stillRunning: [{ toolCallId: "bash-2", toolName: "bash", ownerGeneration: "earlier-process" }],
		};

		wakeReleasedChildrenOfEarlierProcess(dispatcher, "owner-1", [record], {
			atomic,
			crashLoopTripped: true,
		});
		reportInterruptedStillRunningCalls(atomic, dispatcher, "owner-1", [record], {
			crashLoopTripped: true,
		});
		await dispatcher.whenIdle();
		assert.deepEqual(woken, [], "no released child is auto-woken when crash-loop guard tripped");
		assert.equal(interruptedStillRunningResult({ toolCallId: "bash-1", toolName: "bash" }).isError, true);
	} finally {
		stop();
	}
});

test("forkTo copying source subagent-child records never restores source children in the fork", async () => {
	const cwd = makeTempDirectory("subagent-fork-isolation-");
	const resumedHost = taskHost("fork-host");
	try {
		const store = new MemorySessionStore();
		const source = await SessionManager.create(store, cwd);
		await source.appendMessage({ role: "user", content: "source", timestamp: 1 });
		await source.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, {
			version: 1,
			childId: "src1:0",
			runId: "src1",
			index: 0,
			agent: "worker",
			state: "running",
			cwd,
			owner: { kind: "session", sessionId: source.getSessionId() },
		} satisfies SubagentChildRecord);

		const forked = await source.forkTo(cwd, store);
		const parent = parentSession(cwd);
		const launched: RunSyncOptions[] = [];
		const ctx = {
			...parent.ctx(resumedHost),
			sessionManager: forked,
		};
		const outcomes = await restoreSubagentChildren(restoreDeps(parent, launched), ctx);
		assert.deepEqual(outcomes, []);
		assert.equal(launched.length, 0, "source subagent records copied into a fork are never restored");
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("automatic restore refuses path-only records and pauses queued-unstarted records BEFORE worktree setup hooks run", async () => {
	const cwd = makeTempDirectory("subagent-pre-worktree-guard-");
	const resumedHost = taskHost("pre-worktree-host");
	try {
		const parent = parentSession(cwd);
		const ownerId = parent.sessionManager.getSessionId();
		const dummyFile = join(cwd, "legacy-only.jsonl");
		writeFileSync(
			dummyFile,
			'{"type":"session","version":3,"id":"legacy-only","timestamp":"2026-01-01T00:00:00Z","cwd":"."}\n',
		);
		// Poison worktreeSetupHook with a path that would throw/fail if resumeRunWorktree ever executed it.
		const launched: RunSyncOptions[] = [];
		const deps = restoreDeps(parent, launched);
		deps.config.worktreeSetupHook = join(cwd, "nonexistent-hook-that-must-not-run.sh");

		// 1) Legacy path-only record (childSessionFile without childSessionId) with a named worktree.
		await parent.sessionManager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, {
			version: 1,
			childId: "pathonly:0",
			runId: "pathonly",
			index: 0,
			agent: "worker",
			state: "running",
			cwd,
			childSessionFile: dummyFile,
			owner: { kind: "session", sessionId: ownerId },
		} satisfies SubagentChildRecord);
		// 2) Queued-unstarted record (state: running + launch, no childSessionId/childSessionFile).
		await parent.sessionManager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, {
			version: 1,
			childId: "queuedonly:0",
			runId: "queuedonly",
			index: 0,
			agent: "worker",
			state: "running",
			cwd,
			launch: { task: "queued task" },
			owner: { kind: "session", sessionId: ownerId },
		} satisfies SubagentChildRecord);

		const ctx = parent.ctx(resumedHost);
		const pathOnlyOutcome = await restoreSubagentChild(deps, ctx, "pathonly:0", {
			prompt: "wake",
			reason: "session-restore",
		});
		assert.equal(pathOnlyOutcome.kind, "unrestorable", "automatic non-user resume still refuses path-only record");
		assert.match(pathOnlyOutcome.reason, /session id was not recorded/);

		const queuedOutcome = await restoreSubagentChild(deps, ctx, "queuedonly:0");
		assert.equal(queuedOutcome.kind, "crash-loop-paused");
		assert.equal(queuedOutcome.pauseReason, "never-started");
		assert.equal(launched.length, 0, "neither path-only nor queued-unstarted child launched");
		const latestQueued = readSubagentChildRecords(parent.sessionManager.getEntries(), ownerId).get("queuedonly:0");
		assert.equal(latestQueued?.state, "terminal");
		assert.equal(latestQueued?.terminalStatus, "paused");
		assert.ok(latestQueued?.launch, "launch metadata preserved for explicit user resume");
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("live wake events arriving during session_start before durable recovery-start commits block on the startup gate and fail closed on write failure or reload", async () => {
	const cwd = makeTempDirectory("subagent-live-wake-gate-");
	const resumedHost = taskHost("parent-live-wake-gate");
	try {
		const parent = parentSession(cwd);
		const ownerId = parent.sessionManager.getSessionId();
		await launchInterruptedChild(cwd, parent, "livewake");
		await launchInterruptedChild(cwd, parent, "endedwake");
		const records = readSubagentChildRecords(parent.sessionManager.getEntries(), ownerId);
		const running = records.get("livewake:0")!;
		const endedChild = records.get("endedwake:0")!;
		// Record one child as released and one as ended from an earlier process so both live wake routes target them.
		await parent.sessionManager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, {
			...running,
			state: "terminal",
			terminalStatus: SUBAGENT_CHILD_RELEASED_STATUS,
			ownerGeneration: "earlier-generation",
			waitingOn: [
				{
					toolCallId: "ask-1",
					toolName: "intercom",
					replyWait: { questionId: "q-1", deadline: Date.now() + 60_000, from: "peer" },
				},
			],
		} satisfies SubagentChildRecord);
		await parent.sessionManager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, {
			...endedChild,
			state: "terminal",
			terminalStatus: "ok",
			ownerGeneration: "earlier-generation",
		} satisfies SubagentChildRecord);

		// Gate the durable recovery-start write so it stays pending while live wakes fire after commit.
		const writeGate = Promise.withResolvers<void>();
		let lifecycleWrites = 0;
		const origAppendCustom = parent.sessionManager.appendCustomEntry.bind(parent.sessionManager);
		parent.sessionManager.appendCustomEntry = async (customType, data) => {
			if (customType === SESSION_LIFECYCLE_ENTRY_TYPE) {
				lifecycleWrites += 1;
				await writeGate.promise;
				throw new Error("simulated durable write failure");
			}
			return origAppendCustom(customType, data);
		};

		const events = createEventBus();
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown>();
		const atomic = {
			registerTool: () => {},
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: () => {},
			appendEntry: async (customType: string, data: unknown) =>
				void (await parent.sessionManager.appendCustomEntry(customType, data)),
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown) =>
				handlers.set(event, handler),
			events,
			getSessionName: () => "parent-session",
		} as unknown as ExtensionAPI;

		registerSubagentsExtension(atomic);
		const onSessionStart = handlers.get("session_start");
		assert.ok(onSessionStart, "session_start handler registered");

		const ctx = parent.ctx(resumedHost);
		const startPromise = Promise.resolve(onSessionStart({ type: "session_start", reason: "resume" }, ctx));

		// Yield one macrotask so commit binds live wake routes while durable recovery-start is still awaiting writeGate.
		await new Promise((resolve) => setTimeout(resolve, 25));
		assert.equal(lifecycleWrites, 1, "durable start write is in flight");

		// Fire BOTH a released-child wake and an ended-child broker wake while the durable write is still pending.
		events.emit(SUBAGENT_RELEASED_CHILD_WAKE_EVENT, { childName: running.intercomTarget! });
		const endedAnswer = Promise.withResolvers<{ accepted: boolean; reason?: string }>();
		events.emit(SUBAGENT_ENDED_CHILD_WAKE_EVENT, {
			childName: endedChild.intercomTarget!,
			from: { id: "peer-1", name: "peer" },
			answer: (accepted: boolean, reason?: string) => endedAnswer.resolve({ accepted, reason }),
		});

		// Neither wake may answer or relaunch before writeGate settles.
		let endedSettledEarly = false;
		void endedAnswer.promise.then(() => {
			endedSettledEarly = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(endedSettledEarly, false, "ended-child wake stays blocked while startup gate is pending");

		// Now fail the durable write -> gate fails closed (tripped=true) -> both wakes refuse cleanly.
		writeGate.resolve();
		await startPromise;
		const endedResult = await endedAnswer.promise;
		assert.equal(endedResult.accepted, false, "ended-child wake refused after fail-closed startup gate");
		assert.match(endedResult.reason ?? "", /paused · awaiting resume/);

		// A subsequent reload (non-open event) must retain the tripped refusal and NOT re-trigger automatic wakes.
		await onSessionStart({ type: "session_start", reason: "reload" }, ctx);
		const afterReloadAnswer = Promise.withResolvers<{ accepted: boolean; reason?: string }>();
		events.emit(SUBAGENT_ENDED_CHILD_WAKE_EVENT, {
			childName: endedChild.intercomTarget!,
			from: { id: "peer-2", name: "peer2" },
			answer: (accepted: boolean, reason?: string) => afterReloadAnswer.resolve({ accepted, reason }),
		});
		const reloadResult = await afterReloadAnswer.promise;
		assert.equal(reloadResult.accepted, false, "reload retains fail-closed crash-loop refusal");
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a second crash outside the crash-loop stabilization window (after healthy) auto-recovers running subagents as before", async () => {
	const cwd = makeTempDirectory("subagent-crash-after-healthy-");
	const resumedHost = taskHost("parent-after-healthy");
	try {
		const parent = parentSession(cwd);
		await launchInterruptedChild(cwd, parent, "healthy1");
		const sessionId = parent.sessionManager.getSessionId();
		// Previous recovery started and stabilized past the crash-loop window (wrote `healthy`), then crashed later.
		await parent.sessionManager.appendCustomEntry(SESSION_LIFECYCLE_ENTRY_TYPE, {
			event: "start",
			sessionId,
			token: "earlier-proc:222",
			attemptKind: "recovery",
		});
		await parent.sessionManager.appendCustomEntry(SESSION_LIFECYCLE_ENTRY_TYPE, {
			event: "healthy",
			sessionId,
			token: "earlier-proc:222",
		});

		const launched: RunSyncOptions[] = [];
		const deps = restoreDeps(parent, launched);
		const outcomes = await restoreSubagentChildren(deps, parent.ctx(resumedHost));

		assert.equal(launched.length, 1, "child auto-recovers normally when previous recovery stabilized");
		assert.equal(outcomes.length, 1);
		assert.equal(outcomes[0]?.kind, "restored");
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});
