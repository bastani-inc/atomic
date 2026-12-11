import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { afterEach, test, vi } from "vitest";
import {
	deliverSubagentAttemptNotice,
	queueSubagentAttemptNotice,
	renderSubagentAttemptNotice,
	SUBAGENT_ATTEMPT_EVENT,
	SUBAGENT_ATTEMPT_NOTICE_TYPE,
	SUBAGENT_ATTEMPT_NOTICE_WINDOW_MS,
	type SubagentAttempt,
	type SubagentAttemptEvent,
} from "../../packages/subagents/src/runs/foreground/attempt-notice.js";
import type { SubagentChildRecord } from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import { subagentChildRestoreNotices } from "../../packages/subagents/src/runs/foreground/subagent-child-restore.js";

afterEach(() => {
	vi.useRealTimers();
});

const builder: SubagentAttempt = {
	childId: "6cdcd805:0",
	agent: "builder",
	taskId: "task-1-0-5",
	previousTaskId: "task-1-0-2",
	previousTaskWaitable: true,
	intercomTarget: "subagent-builder-6cdcd805-1",
	reason: "tool-result",
};
const reviewer: SubagentAttempt = {
	childId: "77aa11bb:0",
	agent: "reviewer",
	taskId: "task-1-0-6",
	previousTaskId: "task-1-0-3",
	intercomTarget: "subagent-reviewer-77aa11bb-1",
	reason: "intercom-message",
};

function bus() {
	const emitted: Array<{ channel: string; data: SubagentAttemptEvent }> = [];
	return {
		emitted,
		emit: (channel: string, data: unknown) => emitted.push({ channel, data: data as SubagentAttemptEvent }),
	};
}

test("attempts of one owner session within the window reach it as one notice, each once, in the order they came", () => {
	vi.useFakeTimers();
	const events = bus();
	queueSubagentAttemptNotice(events, "owner-a", builder);
	queueSubagentAttemptNotice(events, "owner-b", reviewer);
	queueSubagentAttemptNotice(events, "owner-a", reviewer);
	queueSubagentAttemptNotice(events, "owner-a", builder);
	assert.deepEqual(events.emitted, [], "nothing goes out before the window ends");

	vi.advanceTimersByTime(SUBAGENT_ATTEMPT_NOTICE_WINDOW_MS);

	assert.deepEqual(events.emitted, [
		{ channel: SUBAGENT_ATTEMPT_EVENT, data: { ownerSessionId: "owner-a", attempts: [builder, reviewer] } },
		{ channel: SUBAGENT_ATTEMPT_EVENT, data: { ownerSessionId: "owner-b", attempts: [reviewer] } },
	]);
	queueSubagentAttemptNotice(events, "owner-a", { ...builder, taskId: "task-1-0-9", previousTaskId: "task-1-0-5" });
	vi.advanceTimersByTime(SUBAGENT_ATTEMPT_NOTICE_WINDOW_MS);
	assert.equal(events.emitted.length, 3, "a later attempt opens a new window");
});

test("an attempt gathered while an extension reloads goes out through the bus of the latest generation", () => {
	vi.useFakeTimers();
	const older = bus();
	const newer = bus();
	queueSubagentAttemptNotice(older, "owner-reload", builder);
	queueSubagentAttemptNotice(newer, "owner-reload", reviewer);

	vi.advanceTimersByTime(SUBAGENT_ATTEMPT_NOTICE_WINDOW_MS);

	assert.deepEqual(older.emitted, []);
	assert.deepEqual(newer.emitted, [
		{ channel: SUBAGENT_ATTEMPT_EVENT, data: { ownerSessionId: "owner-reload", attempts: [builder, reviewer] } },
	]);
});

function sender() {
	const sent: Array<{ message: unknown; options: unknown }> = [];
	return { sent, sendMessage: (message: unknown, options: unknown) => void sent.push({ message, options }) };
}

test("the owner reads one child's new attempt as a notice that starts no turn: its new task, the one it replaces, why, and how to reach it", () => {
	const pi = sender();

	deliverSubagentAttemptNotice(pi, "owner", { ownerSessionId: "owner", attempts: [builder] });

	assert.deepEqual(pi.sent, [
		{
			message: {
				customType: SUBAGENT_ATTEMPT_NOTICE_TYPE,
				content: [
					"Subagent builder runs again as task-1-0-5, replacing task-1-0-2: a result it was waiting for arrived.",
					"Child ID: 6cdcd805:0 · Intercom target: subagent-builder-6cdcd805-1",
					"Wait on task-1-0-5 for its result; a wait on task-1-0-2 reports only that earlier attempt.",
				].join("\n"),
				display: true,
				details: { attempts: [builder] },
			},
			options: { triggerTurn: false },
		},
	]);
});

test("several children that run again together are read in one notice, one line each", () => {
	const pi = sender();
	const restored: SubagentAttempt = {
		childId: "9f00aa11:1",
		agent: "scout",
		taskId: "task-2-0-1",
		previousTaskId: "task-1-0-4",
		reason: "session-restore",
	};

	deliverSubagentAttemptNotice(pi, "owner", { ownerSessionId: "owner", attempts: [builder, reviewer, restored] });

	const [sent, ...more] = pi.sent;
	assert.ok(sent);
	assert.equal(more.length, 0);
	assert.equal(
		(sent.message as { content: string }).content,
		[
			"3 subagents run again under new task IDs:",
			"- builder runs as task-1-0-5, replacing task-1-0-2: a result it was waiting for arrived. Child ID: 6cdcd805:0 · Intercom target: subagent-builder-6cdcd805-1",
			"- reviewer runs as task-1-0-6, replacing task-1-0-3: an Intercom message arrived for it. Child ID: 77aa11bb:0 · Intercom target: subagent-reviewer-77aa11bb-1",
			"- scout runs as task-2-0-1, replacing task-1-0-4: it was restored with this session. Child ID: 9f00aa11:1",
			"Wait on each new task for its result.",
		].join("\n"),
	);
});

test("a wait on the replaced task is said to report that attempt only when this process still keeps it", () => {
	const pi = sender();
	const { previousTaskWaitable: _kept, ...elsewhere } = builder;
	const { previousTaskId: _previous, ...unknown } = elsewhere;

	deliverSubagentAttemptNotice(pi, "owner", { ownerSessionId: "owner", attempts: [elsewhere] });
	deliverSubagentAttemptNotice(pi, "owner", { ownerSessionId: "owner", attempts: [unknown] });

	assert.deepEqual(
		pi.sent.map((sent) => (sent.message as { content: string }).content),
		[
			[
				"Subagent builder runs again as task-1-0-5, replacing task-1-0-2: a result it was waiting for arrived.",
				"Child ID: 6cdcd805:0 · Intercom target: subagent-builder-6cdcd805-1",
				"Wait on task-1-0-5 for its result.",
			].join("\n"),
			[
				"Subagent builder runs again as task-1-0-5: a result it was waiting for arrived.",
				"Child ID: 6cdcd805:0 · Intercom target: subagent-builder-6cdcd805-1",
				"Wait on task-1-0-5 for its result.",
			].join("\n"),
		],
	);
});

test("a notice for another session is not delivered here", () => {
	const pi = sender();

	deliverSubagentAttemptNotice(pi, "this-session", { ownerSessionId: "other-session", attempts: [builder] });

	assert.deepEqual(pi.sent, []);
});

test("the card names each child that runs again and what woke it on one line, and shows its tasks, child ID and Intercom target when expanded", () => {
	const message = {
		customType: SUBAGENT_ATTEMPT_NOTICE_TYPE,
		details: { attempts: [builder, { ...reviewer, reason: "resume" as const }] },
	};
	const collapsed = renderSubagentAttemptNotice(message, { expanded: false });
	const expanded = renderSubagentAttemptNotice(message, { expanded: true });
	assert.ok(collapsed && expanded);
	const lines = (component: typeof collapsed) =>
		component
			.render(120)
			.map((line) => stripVTControlCharacters(line).trimEnd())
			.filter(Boolean);

	assert.deepEqual(lines(collapsed).slice(0, 1), [" ◯ builder-6cdcd805-1 resumed · result arrived"]);
	assert.ok(
		!lines(collapsed).some((line) => line.includes("task-")),
		"the folded card leaves task IDs to the expanded view",
	);
	const text = lines(expanded).join("\n");
	assert.match(text, /reviewer-77aa11bb-1 resumed · resume requested/);
	assert.match(text, /Task: task-1-0-6, replacing task-1-0-3/);
	assert.match(text, /Child ID: 6cdcd805:0 · Intercom target: subagent-builder-6cdcd805-1/);
	assert.equal(renderSubagentAttemptNotice({ customType: "other", details: {} }, { expanded: false }), undefined);
});

test("the session's recovery notice names the task each restored child replaces, beside the one it runs as now", () => {
	const record = {
		version: 1,
		childId: "lane1:0",
		runId: "lane1",
		index: 0,
		agent: "builder",
		state: "running",
		cwd: "/repo",
		owner: { kind: "session", sessionId: "owner" },
		intercomTarget: "subagent-builder-lane1-1",
		taskId: "task-1-0-2",
	} as SubagentChildRecord;

	assert.deepEqual(
		subagentChildRestoreNotices([
			{ kind: "restored", record, taskId: "task-2-0-1", intercomLive: true },
			{
				kind: "restored",
				record: { ...record, childId: "lane2:0", taskId: undefined },
				taskId: "task-2-0-2",
				intercomLive: undefined,
			},
		]),
		[
			"Background subagent `subagent-builder-lane1-1` (builder) was interrupted by the restart and has been relaunched from its own session as task task-2-0-1, replacing task task-1-0-2 from before the restart (child ID lane1:0); it is live on Intercom under the same name.",
			"Background subagent `subagent-builder-lane1-1` (builder) was interrupted by the restart and has been relaunched from its own session as task task-2-0-2 (child ID lane2:0).",
		],
	);
});
