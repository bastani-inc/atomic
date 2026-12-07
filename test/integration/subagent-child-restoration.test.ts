import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@bastani/atomic";
import { test, vi } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import type { SessionStore } from "../../packages/coding-agent/src/core/storage/session/types.js";
import type { TaskId } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import registerSubagentExtension from "../../packages/subagents/src/extension/index.js";
import { holdRunningSubagentChildren } from "../../packages/subagents/src/runs/foreground/subagent-child-hold.js";
import { readSubagentChildRecords } from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import {
	awaitSubagentChildRestoration,
	restoreSubagentChild,
	restoreSubagentChildren,
	SUBAGENT_AWAIT_INTERCOM_PEER_EVENT,
	SUBAGENT_RESUME_CONTINUATION_PROMPT,
	subagentChildRestoreNotices,
} from "../../packages/subagents/src/runs/foreground/subagent-child-restore.js";
import type { RunSyncOptions } from "../../packages/subagents/src/shared/types.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";
import {
	launchForkedSqliteChild,
	launchInterruptedChild,
	parentSession,
	RECORD_WAIT_MS,
	restoreDeps,
	restoreOnHaiku,
	resumeSqliteParent,
	taskHost,
	waitForRecord,
} from "./subagent-child-restoration-fixtures.js";

/** A wait that ends while a restoration is still blocked. */
const SHORT_RESTORE_WAIT_MS = 200;

test("restoring a child reopens its own session under its original Intercom name with fresh authorization (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-restore-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		const original = await launchInterruptedChild(cwd, parent, "lane1");
		assert.ok(original.childSessionFile);
		const launched: RunSyncOptions[] = [];
		const deps = restoreDeps(parent, launched);

		const [outcome, concurrent] = await Promise.all([
			restoreSubagentChild(deps, parent.ctx(resumedHost), "subagent-worker-lane1-1"),
			restoreSubagentChild(deps, parent.ctx(resumedHost), "lane1:0"),
		]);
		assert.equal(concurrent, outcome);
		assert.equal(outcome.kind, "restored");
		assert.equal(outcome.intercomLive, true);
		assert.deepEqual(parent.authorizations, ["subagent-worker-lane1-1"]);
		assert.deepEqual(parent.awaitedPeers, [{ name: "subagent-worker-lane1-1", group: "lane-group" }]);

		assert.equal(launched.length, 1);
		const relaunch = launched[0]!;
		assert.equal(relaunch.runId, "lane1");
		assert.equal(relaunch.index, 0);
		assert.equal(relaunch.resumeSession, true);
		assert.equal(relaunch.intercomSessionName, "subagent-worker-lane1-1");
		assert.equal(relaunch.intercomGroup, "lane-group");
		assert.equal(relaunch.supervisorAuthorization?.capability, "fresh-capability-1");
		assert.equal(relaunch.sessionManager?.getSessionId(), original.childSessionId);

		const settled = await resumedHost.waitForTask(outcome.taskId as TaskId);
		assert.ok(settled.ok);
		assert.deepEqual(
			parent.holds,
			[
				{ reserve: "fresh-capability-1", aliases: [original.childSessionId], group: "lane-group" },
				{ release: "fresh-capability-1" },
			],
			"sends to the child are held under its fresh capability until it settles, and it is never called gone",
		);
		const transcript = readFileSync(original.childSessionFile, "utf8");
		assert.match(transcript, /original task/);
		assert.ok(transcript.includes(SUBAGENT_RESUME_CONTINUATION_PROMPT));
		assert.match(
			SUBAGENT_RESUME_CONTINUATION_PROMPT,
			/redo or continue that step as needed/,
			"the restored child is told to redo a step the restart interrupted",
		);
		const final = await waitForRecord(parent, "terminal");
		assert.equal(final.childId, "lane1:0");
		assert.equal(final.childSessionId, original.childSessionId);
		assert.equal(readSubagentChildRecords(parent.sessionManager.getEntries()).get("lane1:0")?.state, "terminal");

		const [notice] = subagentChildRestoreNotices([outcome]);
		assert.match(notice!, /`subagent-worker-lane1-1`.*relaunched from its own session.*live on Intercom/);
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a child that cannot be restored is told gone under the capability its hold was taken with at session start (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-early-gone-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		const original = await launchInterruptedChild(cwd, parent, "early3");
		rmSync(original.childSessionFile!, { force: true });
		parent.holds.length = 0;
		parent.authorizations.length = 0;
		const ctx = parent.ctx(resumedHost);
		await holdRunningSubagentChildren(parent.pi.events as never, ctx);
		const outcome = await restoreSubagentChild(restoreDeps(parent, []), ctx, "early3:0");
		assert.equal(outcome.kind, "unrestorable");
		assert.deepEqual(parent.authorizations, ["subagent-worker-early3-1"]);
		assert.deepEqual(parent.holds.at(-1), {
			release: "fresh-capability-1",
			gone: `its session file is missing: ${original.childSessionFile}`,
		});
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a child whose session is gone is reported gone to the resumed agent instead of relaunched (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-gone-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		const original = await launchInterruptedChild(cwd, parent, "gone1");
		rmSync(original.childSessionFile!, { force: true });
		const launched: RunSyncOptions[] = [];
		const outcomes = await restoreSubagentChildren(restoreDeps(parent, launched), parent.ctx(resumedHost));
		assert.equal(outcomes.length, 1);
		assert.equal(outcomes[0]?.kind, "unrestorable");
		assert.equal(launched.length, 0);
		// The parent authorizes itself only to hold, then mark gone, the child's targets for every sender (#3760).
		assert.deepEqual(parent.authorizations, ["subagent-worker-gone1-1"]);
		assert.deepEqual(parent.holds, [
			{ reserve: "fresh-capability-1", aliases: [original.childSessionId], group: "lane-group" },
			{ release: "fresh-capability-1", gone: `its session file is missing: ${original.childSessionFile}` },
		]);
		const [notice] = subagentChildRestoreNotices(outcomes);
		assert.match(notice!, /`subagent-worker-gone1-1` \(worker\) did not survive the restart/);
		assert.match(notice!, /It is gone: do not send it Intercom messages/);
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("the subagents extension restores children when the resumed session runs recovery (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-extension-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		const original = await launchInterruptedChild(cwd, parent, "ext1");
		rmSync(original.childSessionFile!, { force: true });
		const handlers = new Map<
			string,
			(event: object, ctx: ExtensionContext) => Promise<{ notices?: string[] } | undefined>
		>();
		registerSubagentExtension({
			registerTool: () => {},
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: () => {},
			on: (
				event: string,
				handler: (event: object, ctx: ExtensionContext) => Promise<{ notices?: string[] } | undefined>,
			) => handlers.set(event, handler),
			events: { on: () => () => {}, emit: () => {} },
			getSessionName: () => "parent-session",
		} as unknown as ExtensionAPI);
		const restore = handlers.get("session_recovery_restore");
		assert.ok(restore, "the subagents extension must take part in session recovery");
		const result = await restore({ type: "session_recovery_restore", reason: "resume" }, parent.ctx(resumedHost));
		assert.equal(result?.notices?.length, 1);
		assert.match(result!.notices![0]!, /`subagent-worker-ext1-1` \(worker\) did not survive the restart/);
		const child = { ...parent.ctx(resumedHost), subagentPolicy: { depth: 1 } } as ExtensionContext;
		assert.equal(await restore({ type: "session_recovery_restore", reason: "resume" }, child), undefined);
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a child reported gone on one resume is neither retried nor reported again on the next (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-gone-once-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		const original = await launchInterruptedChild(cwd, parent, "once1");
		rmSync(original.childSessionFile!, { force: true });
		const handlers = new Map<
			string,
			(event: object, ctx: ExtensionContext) => Promise<{ notices?: string[] } | undefined>
		>();
		registerSubagentExtension({
			registerTool: () => {},
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: () => {},
			appendEntry: parent.pi.appendEntry,
			on: (
				event: string,
				handler: (event: object, ctx: ExtensionContext) => Promise<{ notices?: string[] } | undefined>,
			) => handlers.set(event, handler),
			events: { on: () => () => {}, emit: () => {} },
			getSessionName: () => "parent-session",
		} as unknown as ExtensionAPI);
		const restore = handlers.get("session_recovery_restore");
		assert.ok(restore, "the subagents extension must take part in session recovery");
		// Restoration begins by asking the resumed session for its task host, so reads count attempts.
		let attempts = 0;
		const resumed = Object.defineProperty({ ...parent.ctx(resumedHost) }, "getAgentTaskHost", {
			get() {
				attempts += 1;
				return () => resumedHost;
			},
		}) as ExtensionContext;

		const first = await restore({ type: "session_recovery_restore", reason: "resume" }, resumed);
		assert.equal(first?.notices?.length, 1);
		assert.match(first!.notices![0]!, /`subagent-worker-once1-1` \(worker\) did not survive the restart/);
		assert.equal(attempts, 1, "the first resume attempts the restoration");

		const entriesAfterFirst = parent.sessionManager.getEntries().length;
		const second = await restore({ type: "session_recovery_restore", reason: "resume" }, resumed);
		assert.deepEqual(second?.notices ?? [], [], "the second resume must not repeat the notice");
		assert.equal(attempts, 1, "the second resume must not attempt the restoration again");
		assert.equal(parent.sessionManager.getEntries().length, entriesAfterFirst);
		const gone = readSubagentChildRecords(parent.sessionManager.getEntries()).get("once1:0");
		assert.equal(gone?.state, "terminal");
		assert.equal(gone?.terminalStatus, "gone");
		assert.equal(gone?.childSessionId, original.childSessionId, "the gone record keeps the child's identity");
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a restored child's pre-restart Intercom id is recognized while a sibling is still being restored (#5097)", async () => {
	const cwd = makeTempDirectory("subagent-child-sibling-id-");
	const resumedHost = taskHost("parent-after-restart");
	const open = SessionManager.open.bind(SessionManager);
	const slowSibling = Promise.withResolvers<SessionManager>();
	try {
		const parent = parentSession(cwd);
		await launchInterruptedChild(cwd, parent, "known1");
		await launchInterruptedChild(cwd, parent, "slow1");
		const children = readSubagentChildRecords(parent.sessionManager.getEntries());
		const known = children.get("known1:0")!;
		const slow = children.get("slow1:0")!;
		const previousIntercomId = randomUUID();
		const childSession = await SessionManager.open(known.childSessionFile!, undefined, cwd);
		await childSession.appendCustomEntry("intercom_session_identity", {
			sessionId: known.childSessionId,
			intercomSessionId: previousIntercomId,
		});
		// The known child never re-registers with Intercom, so its restoration settles with a refusal to send.
		const emitted = parent.pi.events.emit.bind(parent.pi.events);
		parent.pi.events.emit = (channel: string, data: unknown) => {
			if (channel === SUBAGENT_AWAIT_INTERCOM_PEER_EVENT) {
				(data as { completion?: Promise<boolean> }).completion = Promise.resolve(false);
				return;
			}
			emitted(channel, data);
		};
		// The sibling's session does not reopen until the end of the test.
		vi.spyOn(SessionManager, "open").mockImplementation(((...args: Parameters<typeof open>) =>
			args[0] === (slow.childSessionFile as unknown) ? slowSibling.promise : open(...args)) as typeof open);

		const restoring = restoreSubagentChildren(restoreDeps(parent, []), parent.ctx(resumedHost));
		const refusal = await awaitSubagentChildRestoration(
			parent.sessionManager.getSessionId(),
			parent.sessionManager.getEntries(),
			previousIntercomId,
			RECORD_WAIT_MS,
		);
		// The sibling, named, is found at once and is still being restored when the short wait ends.
		const slowRefusal = await awaitSubagentChildRestoration(
			parent.sessionManager.getSessionId(),
			parent.sessionManager.getEntries(),
			slow.intercomTarget!,
			SHORT_RESTORE_WAIT_MS,
		);

		slowSibling.reject(new Error("the sibling's session is gone"));
		await restoring;
		// The relaunched child that has not registered is still starting: its hold keeps the send, which goes out.
		assert.equal(refusal, undefined);
		assert.match(slowRefusal ?? "", /subagent-worker-slow1-1.*is still being restored/);
	} finally {
		slowSibling.reject(new Error("the sibling's session is gone"));
		vi.restoreAllMocks();
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});

test("a SQLite child whose session was deleted from its store is reported gone (#3760)", async () => {
	const cwd = makeTempDirectory("subagent-child-sqlite-gone-");
	const resumedHost = taskHost("parent-after-restart");
	let resumedStore: SessionStore | undefined;
	try {
		const { parentId, running } = await launchForkedSqliteChild(cwd, "sql2");
		const resumed = await resumeSqliteParent(cwd, parentId);
		resumedStore = resumed.store;
		await resumedStore.delete(running.childSessionId!);
		const launched: RunSyncOptions[] = [];
		const outcomes = await restoreSubagentChildren(
			restoreDeps(resumed.parent, launched),
			resumed.parent.ctx(resumedHost),
		);
		assert.equal(outcomes[0]?.kind, "unrestorable");
		assert.equal(launched.length, 0);
		assert.deepEqual(resumed.parent.authorizations, ["subagent-worker-sql2-1"]);
		assert.deepEqual(resumed.parent.holds.at(-1), {
			release: "fresh-capability-1",
			gone: "its session no longer exists in the session store",
		});
		assert.match(subagentChildRestoreNotices(outcomes)[0]!, /It is gone/);
	} finally {
		await resumedHost.close("session-close");
		await resumedStore?.close();
		removeTempDirectory(cwd);
	}
});

test("a restored child launched on a named model that is gone fails naming it instead of running the parent's model (#4188)", async () => {
	const cwd = makeTempDirectory("subagent-child-named-gone-");
	const resumedHost = taskHost("parent-after-restart");
	try {
		const parent = parentSession(cwd);
		await launchInterruptedChild(cwd, parent, "named1", "lane-group", undefined, {
			modelOverride: "anthropic/claude-retired:high",
			currentModel: "anthropic/claude-haiku-5",
		});

		const results = await restoreOnHaiku(parent, resumedHost, "named1");
		assert.equal(results.length, 1);
		assert.equal(results[0]!.status, "error", JSON.stringify(results[0]));
		assert.match(results[0]!.error ?? "", /Model anthropic\/claude-retired:high is not available/);
		assert.doesNotMatch(results[0]!.model ?? "", /haiku/);
	} finally {
		await resumedHost.close("session-close");
		removeTempDirectory(cwd);
	}
});
