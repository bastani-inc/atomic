import assert from "node:assert/strict";
import { stripTerminalSequences } from "@bastani/atomic-tui";
import { afterEach, beforeAll, describe, test } from "vitest";
import type { AgentSession } from "../src/core/agent-session.js";
import { setCallbackActivityReporter } from "../src/core/callback-activity.js";
import type { CustomMessage } from "../src/core/messages.js";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.js";
import { type NoticeGroupRole, NoticeGroupTracker } from "../src/modes/interactive/components/notice-group-tracker.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { EngineRenderService } from "../src/modes/interactive-engine/engine-render-service.js";
import type { IsolatedInteractiveRuntime } from "../src/modes/interactive-engine/isolated-runtime.js";
import {
	type InteractiveEngineCommand,
	type InteractiveEngineMessage,
	parseInteractiveEngineMessage,
	serializeInteractiveEngineFrame,
} from "../src/modes/interactive-engine/protocol.js";
import { RemoteCustomMessageComponent } from "../src/modes/interactive-engine/remote-renderer.js";

beforeAll(() => initTheme("dark", false));

const closers: Array<() => void> = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

function completion(title: string, preview: string): CustomMessage {
	return {
		role: "custom",
		customType: "task-completion",
		content: title,
		display: true,
		details: {
			notification: {
				title,
				preview,
				status: "completed",
				taskId: `task-${title}`,
				taskKind: "agent",
				agentName: "worker",
				line: { status: "success", label: "Agent", outcome: "finished", elapsedMs: 3000 },
			},
		},
		timestamp: 1000,
	};
}

function wake(childName: string, fromName: string): CustomMessage {
	return {
		role: "custom",
		customType: "intercom_subagent_wake",
		content: `Resuming subagent \`${childName}\` (c1:0) for an Intercom message from ${fromName}.`,
		display: true,
		details: { childName, childId: "c1:0", from: { id: "f1", name: fromName } },
		timestamp: 1001,
	};
}

function cleanRows(lines: readonly string[]): string[] {
	return lines.map((line) => stripTerminalSequences(line).trimEnd());
}

function isolatedEngine() {
	const listeners = new Set<(message: InteractiveEngineMessage) => void>();
	const sent: InteractiveEngineCommand[] = [];
	setCallbackActivityReporter({ started() {}, finished() {} });
	const service = new EngineRenderService((line) => {
		const message = parseInteractiveEngineMessage(line.trim());
		if (message) for (const listener of [...listeners]) listener(message);
	});
	service.bindSession({
		extensionRunner: {
			resolveToolRenderers: () => undefined,
			getMessageRenderer: () => undefined,
		},
		getToolDefinition: () => undefined,
		sessionManager: { getCwd: () => "/workspace" },
	} as unknown as AgentSession);
	const runtime = {
		session: { sessionManager: { getSessionId: () => "sess-1" } },
		onEngineMessage(listener: (message: InteractiveEngineMessage) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		sendEngineCommand(command: InteractiveEngineCommand) {
			sent.push(command);
			service.handleLine(serializeInteractiveEngineFrame(command).trim());
		},
	} as unknown as IsolatedInteractiveRuntime;
	closers.push(() => {
		service.dispose();
		setCallbackActivityReporter(undefined);
	});
	return { runtime, sent };
}

async function waitForFrame(
	component: RemoteCustomMessageComponent,
	width: number,
	pattern: RegExp,
): Promise<string[]> {
	const deadline = Date.now() + 5_000;
	for (;;) {
		const lines = cleanRows(component.render(width));
		if (lines.some((line) => pattern.test(line))) return lines;
		if (Date.now() > deadline) throw new Error(`no frame matching ${pattern}:\n${lines.join("\n")}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("CustomMessageComponent notice group disclosure", () => {
	test("folds consecutive notices to 1 summary line, expands on click to 1 line per member, and reaches full body on member click or Ctrl+O", () => {
		const tracker = new NoticeGroupTracker();
		const m1 = completion("t1", "First line\nSecond detailed line of first worker");
		const m2 = wake("subagent-scout-12345678-1", "build-runner");
		const m3 = completion("t3", "build-runner merged #1803\nFull body line two");

		const c1 = new CustomMessageComponent(m1);
		const c2 = new CustomMessageComponent(m2);
		const c3 = new CustomMessageComponent(m3);

		tracker.append(m1, (role) => c1.setNoticeGroupRole(role), c1);
		tracker.append(m2, (role) => c2.setNoticeGroupRole(role), c2);
		tracker.append(m3, (role) => c3.setNoticeGroupRole(role), c3);

		// Collapsed state: head draws blank spacer + 1 summary line; hidden members draw 0 lines.
		const r1 = cleanRows(c1.render(120));
		assert.equal(r1.length, 2, r1.join("\n"));
		assert.equal(r1[0], "");
		assert.match(
			r1[1] ?? "",
			/▸ 3 agent updates · 2 finished · 1 resumed — latest: worker: build-runner merged #1803/,
		);
		assert.deepEqual(c2.render(120), []);
		assert.deepEqual(c3.render(120), []);

		// Click collapsed summary -> expands to header + 1 compact line per member in arrival order.
		assert.equal(c1.toggleClickAtRow(1, 120), true);
		const expHead = cleanRows(c1.render(120));
		const expSecond = cleanRows(c2.render(120));
		const expThird = cleanRows(c3.render(120));
		assert.equal(expHead.length, 3, expHead.join("\n"));
		assert.equal(expHead[0], "");
		assert.match(expHead[1] ?? "", /▾ 3 agent updates · 2 finished · 1 resumed/);
		assert.match(expHead[2] ?? "", /⎿.*worker finished.*First line/);
		assert.equal(expSecond.length, 1);
		assert.match(expSecond[0] ?? "", /Woke subagent-scout-…-1 for build-runner/);
		assert.equal(expThird.length, 1);
		assert.match(expThird[0] ?? "", /worker finished.*build-runner merged #1803/);

		// Click member 3 -> expands member 3's full body while keeping members 1 & 2 compact.
		assert.equal(c3.toggleClickAtRow(0, 120), true);
		const fullThird = cleanRows(c3.render(120));
		assert.ok(
			fullThird.some((line) => line.includes("Full body line two")),
			fullThird.join("\n"),
		);
		assert.equal(cleanRows(c2.render(120)).length, 1);

		// Click expanded header row (row 1 of head) -> collapses entire group and resets member 3 expansion.
		assert.equal(c1.toggleClickAtRow(1, 120), false);
		assert.equal(cleanRows(c1.render(120)).length, 2);
		assert.deepEqual(c2.render(120), []);
		assert.deepEqual(c3.render(120), []);
		// Re-opening via click shows member 3 compact again (no stale member expansion).
		assert.equal(c1.toggleClickAtRow(1, 120), true);
		assert.equal(cleanRows(c3.render(120)).length, 1);

		// Expand member 0 to full body, collapse via header, reopen (member 0 compact), then append member 4:
		// member 0 must remain compact and NOT reopen its full body.
		assert.equal(c1.toggleClickAtRow(2, 120), true);
		assert.ok(cleanRows(c1.render(120)).some((line) => line.includes("Second detailed line of first worker")));
		assert.equal(c1.toggleClickAtRow(1, 120), false);
		assert.equal(c1.toggleClickAtRow(1, 120), true);
		assert.ok(!cleanRows(c1.render(120)).some((line) => line.includes("Second detailed line of first worker")));
		const m4 = completion("t4", "Fourth done");
		const c4 = new CustomMessageComponent(m4);
		tracker.append(m4, (role) => c4.setNoticeGroupRole(role), c4);
		assert.ok(
			!cleanRows(c1.render(120)).some((line) => line.includes("Second detailed line of first worker")),
			"appending a new notice must not reopen a previously collapsed head member",
		);

		// Ctrl+O (setExpanded(true)) expands full bodies of every member.
		c1.setExpanded(true);
		c2.setExpanded(true);
		c3.setExpanded(true);
		c4.setExpanded(true);
		assert.ok(cleanRows(c1.render(120)).some((line) => line.includes("Second detailed line of first worker")));
		assert.ok(cleanRows(c3.render(120)).some((line) => line.includes("Full body line two")));

		// Ctrl+O off collapses everything back to 1 summary line.
		c1.setExpanded(false);
		c2.setExpanded(false);
		c3.setExpanded(false);
		c4.setExpanded(false);
		assert.equal(cleanRows(c1.render(120)).length, 2);
		assert.deepEqual(c2.render(120), []);
		assert.deepEqual(c3.render(120), []);
		assert.deepEqual(c4.render(120), []);
	});

	test("a new member joining a group collapsed by click while global expand is active stays collapsed", () => {
		const tracker = new NoticeGroupTracker({ defaultExpanded: true });
		const m1 = completion("t1", "First");
		const m2 = completion("t2", "Second");
		const m3 = completion("t3", "Third");
		const c1 = new CustomMessageComponent(m1);
		const c2 = new CustomMessageComponent(m2);
		const c3 = new CustomMessageComponent(m3);
		c1.setExpanded(true);
		c2.setExpanded(true);
		tracker.append(m1, (role) => c1.setNoticeGroupRole(role), c1);
		tracker.append(m2, (role) => c2.setNoticeGroupRole(role), c2);

		// User collapses this specific group via header click while Ctrl+O remains on.
		assert.equal(c1.toggleClickAtRow(1, 120), false);
		assert.deepEqual(c2.render(120), []);

		// New notice arrives while global toolOutputExpanded is still true.
		c3.setExpanded(true);
		tracker.append(m3, (role) => c3.setNoticeGroupRole(role), c3);
		assert.deepEqual(c3.render(120), [], "newly joined member of a collapsed group must render 0 rows");
		const headRows = cleanRows(c1.render(120));
		assert.match(headRows[1] ?? "", /▸ 3 finished — latest: worker: Third/);
	});
});

describe("RemoteCustomMessageComponent notice group rendering", () => {
	test("renders collapsed summary and expanded 1-line member rows on host with 0 engine IPC until a member full body is expanded", async () => {
		const { runtime, sent } = isolatedEngine();
		const tracker = new NoticeGroupTracker();
		const m1 = completion("r1", "Remote first\nRemote body 1");
		const m2 = completion("r2", "Remote second\nRemote body 2");
		const r1 = new RemoteCustomMessageComponent(m1, runtime, () => {}, 1);
		const r2 = new RemoteCustomMessageComponent(m2, runtime, () => {}, 1);
		closers.push(
			() => r1.dispose(),
			() => r2.dispose(),
		);

		tracker.append(m1, (role: NoticeGroupRole) => r1.setNoticeGroupRole(role), r1);
		tracker.append(m2, (role: NoticeGroupRole) => r2.setNoticeGroupRole(role), r2);

		// Collapsed: rendered synchronously on host, 0 IPC.
		const headCollapsed = cleanRows(r1.render(120));
		assert.equal(headCollapsed.length, 2);
		assert.match(headCollapsed[1] ?? "", /▸ 2 finished — latest: worker: Remote second/);
		assert.deepEqual(r2.render(120), []);
		assert.equal(
			sent.filter((cmd) => cmd.type === "engine_message_render").length,
			0,
			"collapsed burst notices must send zero engine_message_render commands",
		);

		// Expand group to 1-line member list: still 0 IPC.
		assert.equal(r1.toggleClickAtRow(1, 120), true);
		assert.equal(cleanRows(r1.render(120)).length, 3);
		assert.equal(cleanRows(r2.render(120)).length, 1);
		assert.equal(sent.filter((cmd) => cmd.type === "engine_message_render").length, 0);

		// Expand member 2 full body: fetches ONLY member 2 from the isolated engine.
		assert.equal(r2.toggleClickAtRow(0, 120), true);
		const fullBody = await waitForFrame(r2, 120, /Remote body 2/);
		assert.ok(fullBody.some((line) => line.includes("Remote body 2")));
		const renderedMessages = sent.filter((cmd) => cmd.type === "engine_message_render");
		const componentIds = new Set(renderedMessages.map((cmd) => cmd.componentId));
		assert.equal(componentIds.size, 1, "only the single expanded member should ever request engine rendering");
		assert.ok(renderedMessages.every((cmd) => (cmd.message as { content?: unknown }).content === "r2"));
	});
});
