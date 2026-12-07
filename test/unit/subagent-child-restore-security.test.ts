/** Subagent restart recovery never auto-reruns shells/tool calls, enforces owner isolation, and fails closed on incomplete records. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentWakeDispatcher } from "@bastani/atomic";
import { test } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import {
	reportInterruptedStillRunningCalls,
	subagentWakeNamespace,
	wakeReleasedChildrenOfEarlierProcess,
} from "../../packages/subagents/src/runs/foreground/released-children.js";
import {
	SUBAGENT_CHILD_RECORD_TYPE,
	SUBAGENT_CHILD_RELEASED_STATUS,
	type SubagentChildRecord,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import {
	restoreSubagentChildren,
	subagentChildRestoreNotices,
} from "../../packages/subagents/src/runs/foreground/subagent-child-restore.js";
import { reopenChildSession } from "../../packages/subagents/src/runs/foreground/subagent-child-session.js";
import type { RunSyncOptions } from "../../packages/subagents/src/shared/types.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";
import {
	launchInterruptedChild,
	parentSession,
	restoreDeps,
	taskHost,
} from "../integration/subagent-child-restoration-fixtures.js";

test("wakeReleasedChildrenOfEarlierProcess never schedules automatic redispatch wakes and delivers one interrupted result per call", async () => {
	const dispatcher = agentWakeDispatcher();
	const ownerSessionId = "owner-no-auto-rerun";
	const deliveredWakes: Array<{ id: string; kind: string; toolCallId?: string; isError?: boolean; text?: string }> =
		[];

	const stop = dispatcher.handle(subagentWakeNamespace(ownerSessionId), async (_key, wakes) => {
		for (const wake of wakes) {
			const firstBlock = wake.toolResult?.result.content[0];
			deliveredWakes.push({
				id: wake.id,
				kind: wake.kind,
				toolCallId: wake.toolResult?.toolCallId,
				isError: wake.toolResult?.isError,
				text: firstBlock && "text" in firstBlock ? firstBlock.text : undefined,
			});
		}
	});

	try {
		const record: SubagentChildRecord = {
			version: 1,
			childId: "run-shell:0",
			runId: "run-shell",
			index: 0,
			agent: "worker",
			state: "terminal",
			terminalStatus: SUBAGENT_CHILD_RELEASED_STATUS,
			cwd: process.cwd(),
			owner: { kind: "session", sessionId: ownerSessionId },
			ownerGeneration: "earlier-dead-generation",
			waitingOn: [
				{ toolCallId: "call-bash-1", toolName: "bash" },
				{ toolCallId: "call-bash-2", toolName: "bash" },
			],
		};

		wakeReleasedChildrenOfEarlierProcess(dispatcher, ownerSessionId, [record]);
		await dispatcher.whenIdle();

		assert.equal(
			deliveredWakes.some((wake) => wake.id.startsWith("redispatch:")),
			false,
			"resuming must never schedule an automatic redispatch wake to re-run interrupted shells or tools",
		);
		assert.deepEqual(deliveredWakes.map((wake) => wake.toolCallId).sort(), ["call-bash-1", "call-bash-2"]);
		assert.ok(deliveredWakes.every((wake) => wake.isError === true));
		assert.ok(deliveredWakes.every((wake) => typeof wake.text === "string" && /restart/i.test(wake.text)));
	} finally {
		stop();
	}
});

test("reportInterruptedStillRunningCalls suppresses automatic wake when crashLoopTripped is true", async () => {
	const dispatcher = agentWakeDispatcher();
	const ownerSessionId = "owner-still-running-guard";
	const woken: string[] = [];
	const recordedEntries: Array<{ customType: string; data: unknown }> = [];

	const stop = dispatcher.handle(subagentWakeNamespace(ownerSessionId), async (_key, wakes) => {
		for (const wake of wakes) woken.push(wake.id);
	});

	try {
		const record: SubagentChildRecord = {
			version: 1,
			childId: "run-sr:0",
			runId: "run-sr",
			index: 0,
			agent: "worker",
			state: "terminal",
			terminalStatus: "completed",
			cwd: process.cwd(),
			owner: { kind: "session", sessionId: ownerSessionId },
			stillRunning: [{ toolCallId: "call-bg-1", toolName: "bash", ownerGeneration: "old-gen" }],
		};
		const fakeAtomic = {
			appendEntry: (customType: string, data: unknown) => {
				recordedEntries.push({ customType, data });
			},
		};
		reportInterruptedStillRunningCalls(
			fakeAtomic as unknown as Parameters<typeof reportInterruptedStillRunningCalls>[0],
			dispatcher,
			ownerSessionId,
			[record],
			{ crashLoopTripped: true },
		);
		await dispatcher.whenIdle();
		assert.deepEqual(woken, []);
	} finally {
		stop();
	}
});

test("reopenChildSession refuses automatic restore without childSessionId while explicit manual resume remains allowed", async () => {
	const dir = makeTempDirectory("reopen-child-security-");
	try {
		const store = new MemorySessionStore();
		const parent = await SessionManager.create(store, dir, { id: "parent-sec" });
		const childFile = join(dir, "legacy-child.jsonl");
		writeFileSync(
			childFile,
			`${JSON.stringify({ type: "session", version: 3, id: "legacy-child-id", timestamp: new Date().toISOString(), cwd: dir })}\n`,
		);

		const automaticResult = await reopenChildSession(
			{ sessionManager: parent },
			{ childSessionFile: childFile, cwd: dir },
			{ requireChildSessionId: true },
		);
		assert.equal("reason" in automaticResult, true);

		const manualResult = await reopenChildSession(
			{ sessionManager: parent },
			{ childSessionFile: childFile, cwd: dir },
			{ requireChildSessionId: false },
		);
		assert.equal("sessionManager" in manualResult, true);
	} finally {
		removeTempDirectory(dir);
	}
});

test("restoreSubagentChildren ignores foreign-owner records and pauses multiple owned children when crash-loop guard is tripped", async () => {
	const cwd = makeTempDirectory("restore-multi-guard-");
	const resumedHost = taskHost("parent-multi-guard");
	try {
		const parent = parentSession(cwd);
		await launchInterruptedChild(cwd, parent, "owned-a");
		await launchInterruptedChild(cwd, parent, "owned-b");
		// Inject a foreign-owner running record (e.g. copied by a same-store fork).
		await parent.sessionManager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, {
			version: 1,
			childId: "foreign:0",
			runId: "foreign",
			index: 0,
			agent: "worker",
			state: "running",
			cwd,
			owner: { kind: "session", sessionId: "some-other-session" },
		} satisfies SubagentChildRecord);
		// Record an unclean prior recovery attempt for this session.
		await parent.sessionManager.appendCustomEntry("atomic.session-lifecycle", {
			event: "start",
			sessionId: parent.sessionManager.getSessionId(),
			token: "dead-recovery:99",
			attemptKind: "recovery",
		});

		const launched: RunSyncOptions[] = [];
		const deps = restoreDeps(parent, launched);
		const outcomes = await restoreSubagentChildren(deps, parent.ctx(resumedHost));

		assert.equal(launched.length, 0);
		assert.deepEqual(
			outcomes.map((o) => [o.kind, "childId" in o ? o.childId : ""]),
			[
				["crash-loop-paused", "owned-a:0"],
				["crash-loop-paused", "owned-b:0"],
			],
		);
		const notices = subagentChildRestoreNotices(outcomes);
		assert.equal(notices.length, 2);
		for (const notice of notices) {
			assert.match(notice, /paused · awaiting resume/);
			assert.match(notice, /subagent\(\{ action: "resume"/);
		}
	} finally {
		removeTempDirectory(cwd);
	}
});
