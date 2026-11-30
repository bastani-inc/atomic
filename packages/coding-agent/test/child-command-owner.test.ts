import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { AgentSessionInternalSurface } from "../src/core/agent-session-methods.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { AgentTaskHost } from "../src/core/tasks/agent-adapter.ts";
import {
	type ChildCommandTaskOwner,
	ChildTaskWaits,
	childCommandRouteCount,
	childHeartbeatTarget,
	createChildCommandTaskOwner,
	deliverToLaunchingSession,
	keptChildNoticeCount,
} from "../src/core/tasks/child-command-owner.ts";
import type { TaskId } from "../src/core/tasks/contracts.ts";
import { TASK_HEARTBEAT_MESSAGE_TYPE, type TaskHeartbeatMessage } from "../src/core/tasks/heartbeat.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const harnesses: Harness[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	while (cleanups.length > 0) await cleanups.pop()?.();
});

const route = { isOpen: () => true, deliver: async () => {} };

async function parentSession(): Promise<{ session: AgentSession; owner: ChildCommandTaskOwner }> {
	const cwd = mkdtempSync(join(tmpdir(), "atomic-child-command-owner-"));
	const { session } = await createAgentSession({
		cwd,
		agentDir: join(cwd, "agent"),
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager: SettingsManager.inMemory(),
		builtins: { subagents: false, mcp: false, intercom: false, "web-access": false },
	});
	cleanups.push(async () => {
		await session.dispose();
		rmSync(cwd, { recursive: true, force: true });
	});
	const owner = (session as unknown as AgentSessionInternalSurface)._childSessionOptions?.({}).parentCommandTaskOwner;
	assert.ok(owner);
	return { session, owner };
}

describe("a child's completion route in its parent's command owner (#4326)", () => {
	test("is held from bind until unbind, and unbinding a child nobody bound is harmless", () => {
		const host = new AgentTaskHost({ scope: { kind: "session", sessionId: "owner" }, authorizeLaunch() {} });
		const owner = createChildCommandTaskOwner(() => host);
		owner.unbind("before-any-bind");
		assert.equal(childCommandRouteCount(host), 0);
		owner.bind("child-a", route, new ChildTaskWaits());
		owner.bind("child-b", route, new ChildTaskWaits());
		owner.bind("child-a", route, new ChildTaskWaits());
		assert.equal(childCommandRouteCount(host), 2, "a child's second bind replaces its route");
		owner.unbind("child-a");
		owner.unbind("never-bound");
		assert.equal(childCommandRouteCount(host), 1);
		owner.unbind("child-b");
		assert.equal(childCommandRouteCount(host), 0);
	});

	test("a child closing after its parent's session closed has no route to drop and does not fail (#4326)", async () => {
		const { session, owner } = await parentSession();
		owner.bind("child-a", route, new ChildTaskWaits());
		const host = session.getAgentTaskHost();
		assert.equal(childCommandRouteCount(host), 1);
		await session.dispose();

		assert.throws(() => session.getAgentTaskHost());
		assert.doesNotThrow(() => owner.unbind("child-a"));
		assert.equal(childCommandRouteCount(host), 0, "the route left the owner it was bound to");
		assert.throws(() => owner.bind("child-b", route, new ChildTaskWaits()));
	});

	test("a live parent drops the child's route on unbind (#4326)", async () => {
		const { session, owner } = await parentSession();
		owner.bind("child-a", route, new ChildTaskWaits());
		owner.unbind("child-a");
		assert.equal(childCommandRouteCount(session.getAgentTaskHost()), 0);
	});

	test("a child's route follows its parent to a new owner and is dropped from the last one without asking the parent (#4326)", () => {
		const first = new AgentTaskHost({ scope: { kind: "session", sessionId: "owner-1" }, authorizeLaunch() {} });
		const second = new AgentTaskHost({ scope: { kind: "session", sessionId: "owner-2" }, authorizeLaunch() {} });
		cleanups.push(() => void first.close("session-close"));
		cleanups.push(() => void second.close("session-close"));
		let current = first;
		let resolved = 0;
		const owner = createChildCommandTaskOwner(() => {
			resolved += 1;
			return current;
		});
		owner.bind("child-a", route, new ChildTaskWaits());
		current = second;
		owner.bind("child-a", route, new ChildTaskWaits());
		assert.deepEqual([childCommandRouteCount(first), childCommandRouteCount(second)], [0, 1]);

		owner.unbind("child-a");
		owner.unbind("child-a");

		assert.deepEqual([childCommandRouteCount(first), childCommandRouteCount(second)], [0, 0]);
		assert.equal(resolved, 2, "only binding looks the parent's owner up");
	});

	test("is dropped when the child's session closes, so a released child holds nothing in its parent", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const unbound: string[] = [];
		(harness.session as unknown as { _parentCommandTaskOwner: object })._parentCommandTaskOwner = {
			bind() {},
			unbind: (childId: string) => unbound.push(childId),
		};
		await harness.session.dispose();
		assert.deepEqual(unbound, [harness.session.sessionId]);
	});

	test("a released child keeps a route only while a shell task it launched runs, and loses it with the last one (#4326)", async () => {
		const host = new AgentTaskHost({ scope: { kind: "session", sessionId: "owner" }, authorizeLaunch() {} });
		cleanups.push(() => void host.close("session-close"));
		const owner = createChildCommandTaskOwner(() => host);
		const binding = owner.bind("child-a", route, new ChildTaskWaits());
		binding.onCommandStarted?.("t-1" as TaskId);
		binding.onCommandStarted?.("t-2" as TaskId);
		owner.bind("child-b", route, new ChildTaskWaits());
		owner.unbind("child-a");
		owner.unbind("child-b");
		const delivered: string[] = [];
		const released = {
			isOpen: () => true,
			deliver: async (message: { content: string }) => void delivered.push(message.content),
		};

		assert.equal(owner.routeReleased("child-b", released), false, "a child with nothing running keeps nothing");
		assert.equal(owner.routeReleased("child-a", released), true);
		assert.equal(childCommandRouteCount(host), 1);
		await deliverToLaunchingSession(host, "child-a", "t-1" as TaskId, message("first done"));
		assert.equal(childCommandRouteCount(host), 1, "one of its tasks still runs");
		await deliverToLaunchingSession(host, "child-a", "t-2" as TaskId, message("second done"));

		assert.deepEqual(delivered, ["first done", "second done"]);
		assert.equal(childCommandRouteCount(host), 0);
	});
});

const message = (content: string) => ({
	customType: "task_completion",
	content,
	details: { completionId: content },
	display: true as const,
});

describe("a task's notice reaches only the child session that launched it", () => {
	test("retries share one kept delivery and never repeat an already taken completion (#5342)", async () => {
		const host = new AgentTaskHost({
			scope: { kind: "session", sessionId: crypto.randomUUID() },
			authorizeLaunch() {},
		});
		cleanups.push(() => void host.close("session-close"));
		const owner = createChildCommandTaskOwner(() => host);
		const first = deliverToLaunchingSession(host, "child-a", "t-1" as TaskId, message("first done"));
		const retry = deliverToLaunchingSession(host, "child-a", "t-1" as TaskId, message("first done"));
		assert.strictEqual(retry, first);
		assert.equal(keptChildNoticeCount(host, "child-a"), 1);
		const delivered: string[] = [];
		owner.bind(
			"child-a",
			{ isOpen: () => true, deliver: async (notice) => void delivered.push(notice.content) },
			new ChildTaskWaits(),
		);
		await Promise.all([first, retry]);
		await deliverToLaunchingSession(host, "child-a", "t-1" as TaskId, message("first done"));
		await deliverToLaunchingSession(host, "child-a", "t-1" as TaskId, message("resumed task done"));
		assert.deepEqual(delivered, ["first done", "resumed task done"]);
	});

	test("a child that cannot take it keeps it, in order, until it runs again; nothing else receives it", async () => {
		const host = new AgentTaskHost({
			scope: { kind: "session", sessionId: crypto.randomUUID() },
			authorizeLaunch() {},
		});
		cleanups.push(() => void host.close("session-close"));
		const owner = createChildCommandTaskOwner(() => host);
		const other: string[] = [];
		owner.bind(
			"child-b",
			{ isOpen: () => true, deliver: async (m) => void other.push(m.content) },
			new ChildTaskWaits(),
		);
		const taken: string[] = [];
		const first = deliverToLaunchingSession(host, "child-a", "t-1" as TaskId, message("first done"));
		const second = deliverToLaunchingSession(host, "child-a", "t-2" as TaskId, message("second done"));
		first.then(() => taken.push("first"));
		second.then(() => taken.push("second"));
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(keptChildNoticeCount(host, "child-a"), 2, "kept while the child has no route");
		assert.deepEqual(taken, []);

		const refused = { isOpen: () => true, deliver: async () => Promise.reject(new Error("execution ended")) };
		owner.bind("child-a", refused, new ChildTaskWaits());
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(keptChildNoticeCount(host, "child-a"), 2, "a route that refuses leaves them kept");

		const delivered: string[] = [];
		owner.bind(
			"child-a",
			{ isOpen: () => true, deliver: async (m) => void delivered.push(m.content) },
			new ChildTaskWaits(),
		);
		await Promise.all([first, second]);
		assert.deepEqual(delivered, ["first done", "second done"]);
		assert.deepEqual(taken, ["first", "second"]);
		assert.equal(keptChildNoticeCount(host, "child-a"), 0);
		assert.deepEqual(other, [], "another child bound in the same owner never receives it");
	});

	test("a child released with a kept notice and no running shell is routed it, then holds nothing", async () => {
		const host = new AgentTaskHost({
			scope: { kind: "session", sessionId: crypto.randomUUID() },
			authorizeLaunch() {},
		});
		cleanups.push(() => void host.close("session-close"));
		const owner = createChildCommandTaskOwner(() => host);
		const kept = deliverToLaunchingSession(host, "child-a", "t-1" as TaskId, message("done while stopped"));
		const delivered: string[] = [];

		assert.equal(
			owner.routeReleased("child-a", { isOpen: () => true, deliver: async (m) => void delivered.push(m.content) }),
			true,
		);
		await kept;
		assert.deepEqual(delivered, ["done while stopped"]);
		assert.equal(childCommandRouteCount(host), 0, "with nothing running or kept, the released child holds nothing");
	});
});

function heartbeatMessage(taskId: string): TaskHeartbeatMessage {
	return {
		customType: TASK_HEARTBEAT_MESSAGE_TYPE,
		content: `♥ Task heartbeat (shell ${taskId})`,
		display: true,
		details: {
			scheduledAt: Date.now(),
			tasks: [{ taskId, kind: "command", title: "sleep", elapsedMs: 60_000, intervalMs: 60_000 }],
			more: [],
			moreCount: 0,
		},
	};
}

describe("a child's live heartbeat route in its parent's command owner (#6918)", () => {
	test("exposes a live heartbeat target only while a child is bound and available, never for released or unbound children (#6918)", async () => {
		const host = new AgentTaskHost({
			scope: { kind: "session", sessionId: crypto.randomUUID() },
			authorizeLaunch() {},
		});
		cleanups.push(() => void host.close("session-close"));
		const owner = createChildCommandTaskOwner(() => host);

		assert.equal(childHeartbeatTarget(host, "never-bound"), undefined);

		let open = true;
		let available = true;
		let unread = false;
		const heartbeats: TaskHeartbeatMessage[] = [];
		const binding = owner.bind(
			"child-a",
			{
				isOpen: () => open,
				deliver: async () => {},
				heartbeat: {
					isAvailable: () => available,
					hasUnreadHeartbeat: () => unread,
					deliver: async (msg) => void heartbeats.push(msg),
				},
			},
			new ChildTaskWaits(),
		);
		binding.onCommandStarted?.("t-1" as TaskId);

		const target = childHeartbeatTarget(host, "child-a");
		assert.ok(target, "bound and available child exposes a live heartbeat target");
		assert.equal(target.hasUnreadHeartbeat(), false);
		unread = true;
		assert.equal(target.hasUnreadHeartbeat(), true);
		unread = false;
		await target.deliver(heartbeatMessage("t-1"));
		assert.equal(heartbeats.length, 1);

		// Pausing (e.g. Esc turn-pause) hides the heartbeat target and drops in-flight delivery.
		available = false;
		assert.equal(childHeartbeatTarget(host, "child-a"), undefined);
		await target.deliver(heartbeatMessage("t-1"));
		assert.equal(heartbeats.length, 1, "unavailable child drops transient heartbeat");
		available = true;

		// Closing admission hides the heartbeat target.
		open = false;
		assert.equal(childHeartbeatTarget(host, "child-a"), undefined);
		open = true;

		// Unbinding clears the heartbeat target; installing a released completion route must NOT restore heartbeats.
		owner.unbind("child-a");
		assert.equal(childHeartbeatTarget(host, "child-a"), undefined);
		const completions: string[] = [];
		assert.equal(
			owner.routeReleased("child-a", {
				isOpen: () => true,
				deliver: async (msg) => void completions.push(msg.content),
			}),
			true,
		);
		assert.equal(
			childHeartbeatTarget(host, "child-a"),
			undefined,
			"a released child keeps only completion routing, never live heartbeats",
		);
		await deliverToLaunchingSession(host, "child-a", "t-1" as TaskId, message("shell done"));
		assert.deepEqual(completions, ["shell done"]);
	});

	test("routeReleased clears per-session heartbeat state even without a prior unbind (#6918)", () => {
		const host = new AgentTaskHost({
			scope: { kind: "session", sessionId: crypto.randomUUID() },
			authorizeLaunch() {},
		});
		cleanups.push(() => void host.close("session-close"));
		const cleared: string[] = [];
		const originalClear = host.clearSessionHeartbeatState.bind(host);
		host.clearSessionHeartbeatState = (sessionId: string) => {
			cleared.push(sessionId);
			originalClear(sessionId);
		};
		const owner = createChildCommandTaskOwner(() => host);
		const binding = owner.bind(
			"child-a",
			{
				isOpen: () => true,
				deliver: async () => {},
				heartbeat: {
					isAvailable: () => true,
					hasUnreadHeartbeat: () => false,
					deliver: async () => {},
				},
			},
			new ChildTaskWaits(),
		);
		binding.onCommandStarted?.("t-1" as TaskId);

		assert.ok(childHeartbeatTarget(host, "child-a"));
		assert.equal(owner.routeReleased("child-a", { isOpen: () => true, deliver: async () => {} }), true);
		assert.equal(childHeartbeatTarget(host, "child-a"), undefined);
		assert.deepEqual(cleared, ["child-a"], "transitioning directly to released clears heartbeat state");
	});
});
