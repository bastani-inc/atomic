import assert from "node:assert/strict";
import { setKeybindings } from "@bastani/atomic-tui";
import { afterEach, test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.js";
import type { TaskId, TaskRecord } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import {
	type LocalAgentViewPort,
	openLocalAgentViewPort,
} from "../../packages/coding-agent/src/modes/interactive/agent-view/local-port.js";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import { taskRecord } from "../helpers/task-record.js";
import { taskTranscriptEnvironment, transcriptOnlySource } from "../helpers/task-transcript-environment.js";

// The screen showing one subagent follows the task list, the panel and the page once per event-loop turn (#7120):
// what each kind of change reads again and repaints.

const agent = "agent-1" as TaskId;
const releases: Array<() => void> = [];
afterEach(() => {
	for (const release of releases.splice(0)) release();
});

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function shownSubagent(options: { readonly isDismissed?: (taskId: TaskId) => boolean } = {}) {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
	const tasks: TaskRecord[] = [taskRecord(agent)];
	const listChanges = new Set<() => void>();
	const panelChanges = new Set<() => void>();
	let reads = 0;
	let repaints = 0;
	const source = transcriptOnlySource({
		// The test changes this list in place, as an owner's snapshot of it changes.
		tasks,
		ownerTasks: tasks,
		readTaskTranscript: () => {
			reads++;
			return { ok: true, value: { messages: [{ role: "user" as const, content: "Look into it", timestamp: 1 }] } };
		},
		followTaskTranscript: () => undefined,
		subscribe: (listener) => {
			listChanges.add(listener);
			return () => listChanges.delete(listener);
		},
	});
	const port = await openLocalAgentViewPort({
		source,
		taskId: agent,
		env: taskTranscriptEnvironment({ keybindings: new KeybindingsManager() }),
		requestRender: () => repaints++,
		watch: (listener) => {
			panelChanges.add(listener);
			return () => panelChanges.delete(listener);
		},
		...options,
	});
	assert.ok(port);
	const release = port.retain();
	releases.push(release);
	await turn();
	return {
		port: port as LocalAgentViewPort,
		tasks,
		release,
		reads: () => reads,
		repaints: () => repaints,
		listChanged: () => {
			for (const listener of [...listChanges]) listener();
		},
		panelChanged: () => {
			for (const listener of [...panelChanges]) listener();
		},
	};
}

test("opening the subagent reads its transcript once, and the page's own repaints read nothing more", async () => {
	const view = await shownSubagent();
	view.port.transcript.renderSized(80, 20);
	await turn();
	assert.equal(view.reads(), 1);
});

test("a change to the task list reads the transcript again once that turn and repaints, even with the status unchanged", async () => {
	const view = await shownSubagent();
	const status = view.port.status();
	const [reads, repaints] = [view.reads(), view.repaints()];
	view.listChanged();
	view.listChanged();
	assert.equal(view.reads(), reads, "nothing is read before the turn's other changes are in");
	await turn();
	assert.equal(view.reads(), reads + 1, "one read for the turn's changes");
	assert.ok(view.repaints() > repaints, "the screen repaints");
	assert.deepEqual(view.port.status(), status);
});

test("a panel change after a list change in the same turn still reads the transcript again", async () => {
	const view = await shownSubagent();
	const reads = view.reads();
	view.listChanged();
	view.panelChanged();
	await turn();
	assert.equal(view.reads(), reads + 1);
});

test("a panel change alone reads nothing again, and repaints only when it changed the subagent's status", async () => {
	const view = await shownSubagent();
	const [reads, repaints] = [view.reads(), view.repaints()];
	view.panelChanged();
	await turn();
	assert.equal(view.reads(), reads, "a panel change reads nothing");
	assert.equal(view.repaints(), repaints, "nothing changed, so nothing repaints");

	view.tasks[0] = { ...view.tasks[0]!, execution: { kind: "settled", result: { kind: "completed" } } } as TaskRecord;
	const before = view.port.status();
	view.panelChanged();
	await turn();
	assert.notDeepEqual(view.port.status(), before, "the settled subagent's status shows it");
	assert.equal(view.reads(), reads);
	assert.equal(view.repaints(), repaints + 1, "the changed status repaints");
});

test("a subagent the panel dismisses is gone at once, before the turn ends", async () => {
	let dismissed = false;
	const view = await shownSubagent({ isDismissed: () => dismissed });
	const repaints = view.repaints();
	assert.equal(view.port.status().gone, false);
	dismissed = true;
	view.panelChanged();
	assert.equal(view.port.status().gone, true, "gone without waiting for the turn");
	assert.equal(view.repaints(), repaints + 1, "and repainted at once");
});

test("a view with no dismissal check follows a panel change", async () => {
	const view = await shownSubagent();
	assert.doesNotThrow(() => view.panelChanged());
	await turn();
});

test("a view released before its turn's update reads and repaints nothing", async () => {
	const view = await shownSubagent();
	const reads = view.reads();
	view.listChanged();
	view.release();
	const repaints = view.repaints();
	await turn();
	assert.equal(view.reads(), reads);
	assert.equal(view.repaints(), repaints);
});
