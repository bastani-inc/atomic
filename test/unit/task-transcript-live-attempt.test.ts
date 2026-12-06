import assert from "node:assert/strict";
import { setKeybindings } from "@bastani/atomic-tui";
import { test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.js";
import type { OperationId, TaskId, TaskRecord } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import type { TaskViewSource } from "../../packages/coding-agent/src/core/tasks/task-view-source.js";
import { TaskAgentTranscriptPage } from "../../packages/coding-agent/src/modes/interactive/components/task-transcript-page.js";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import { taskRecord } from "../helpers/task-record.js";
import { taskTranscriptEnvironment, transcriptOnlySource } from "../helpers/task-transcript-environment.js";

// A subagent's chat follows the subagent's newest attempt: a resumed subagent runs as a new task (#7120 reads it once
// per panel revision, by id, instead of walking the task list on every read).

const first = taskRecord("agent-1");
const resumed: TaskRecord = {
	...taskRecord("agent-2"),
	launchOperationId: "agent-1:resume:r1" as OperationId,
	launchOrdinal: 1,
};

async function subagentChat(members: (tasks: () => TaskRecord[]) => Partial<TaskViewSource>) {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
	const state = { tasks: [first], listReads: 0 };
	const tasks = () => state.tasks;
	const source = transcriptOnlySource({
		readTaskTranscript: () => ({ ok: true, value: { messages: [] } }),
		followTaskTranscript: () => undefined,
		...members(tasks),
	});
	Object.defineProperty(source, "tasks", {
		get() {
			state.listReads++;
			return state.tasks;
		},
	});
	const page = new TaskAgentTranscriptPage(
		source,
		first.ref.taskId,
		taskTranscriptEnvironment({ keybindings: new KeybindingsManager() }),
		() => {},
		undefined,
		{ keptTasks: "openWaited" },
	);
	await page.load();
	return { page, state, live: () => page.viewStatus("agent").taskId };
}

const byId = (tasks: () => TaskRecord[]) => (id: TaskId) => tasks().find((task) => task.ref.taskId === id);

test("the chat follows the resumed attempt once the panel revision changes, and reads the list once per revision", async () => {
	let revision = 1;
	const chat = await subagentChat((tasks) => ({ panelRevision: () => revision, taskRecord: byId(tasks) }));
	try {
		assert.equal(chat.live(), first.ref.taskId);
		const reads = chat.state.listReads;
		for (let read = 0; read < 3; read++) assert.equal(chat.live(), first.ref.taskId);
		assert.equal(chat.state.listReads, reads, "the same revision reads the attempt by id, not the list");

		chat.state.tasks = [first, resumed];
		revision++;
		assert.equal(chat.live(), resumed.ref.taskId);
	} finally {
		chat.page.dispose();
	}
});

test("without a panel revision, the chat finds the resumed attempt in the list on every read", async () => {
	const chat = await subagentChat((tasks) => ({ taskRecord: byId(tasks) }));
	try {
		assert.equal(chat.live(), first.ref.taskId);
		chat.state.tasks = [first, resumed];
		assert.equal(chat.live(), resumed.ref.taskId);
	} finally {
		chat.page.dispose();
	}
});

test("with a panel revision but no record lookup, the chat finds the attempt in the list", async () => {
	let revision = 1;
	const chat = await subagentChat(() => ({ panelRevision: () => revision }));
	try {
		assert.equal(chat.live(), first.ref.taskId);
		chat.state.tasks = [first, resumed];
		revision++;
		assert.equal(chat.live(), resumed.ref.taskId);
	} finally {
		chat.page.dispose();
	}
});

test("a subagent the list no longer has leaves the chat on the task it opened", async () => {
	let revision = 1;
	const chat = await subagentChat((tasks) => ({ panelRevision: () => revision, taskRecord: byId(tasks) }));
	try {
		chat.state.tasks = [];
		revision++;
		assert.equal(chat.live(), first.ref.taskId);
	} finally {
		chat.page.dispose();
	}
});
