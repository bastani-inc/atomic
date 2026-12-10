import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getKeybindings, setKeybindings } from "@bastani/atomic-tui";
import { afterEach, beforeEach, test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.js";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import type { OperationId } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { OwnerTaskStore } from "../../packages/coding-agent/src/core/tasks/owner-store.js";
import { ownerTaskViewSource } from "../../packages/coding-agent/src/core/tasks/task-view-source.js";
import { TaskInspector } from "../../packages/coding-agent/src/modes/interactive/components/task-inspector.js";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import { taskTranscriptEnvironment } from "../helpers/task-transcript-environment.js";
import { stripVTControlCharacters } from "../helpers/visible-text.ts";
import { makeTestTui } from "../support/fake-tui.js";

const ENTER = "\r";
const SPACE = " ";
const REASON =
	"1 shell command is starting, the most Atomic starts at once (set by tasks.maxShellCommands). It starts by itself as soon as one of them has started; kill stops it before it starts.";

let previousKeys: ReturnType<typeof getKeybindings>;
beforeEach(() => {
	initTheme("dark");
	previousKeys = getKeybindings();
	setKeybindings(new KeybindingsManager());
});
afterEach(() => setKeybindings(previousKeys));

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** A session that runs one shell command at once, with one running and one waiting for the slot. */
async function queuedShell() {
	const dir = mkdtempSync(join(tmpdir(), "atomic-queued-detail-"));
	const host = new AgentTaskHost({
		scope: { kind: "session", sessionId: crypto.randomUUID() },
		// Its command waits yield late, so the first command, silent, holds the only slot as long as it starts.
		tasks: { wait: { kind: "automatic", commandBudgetMs: 120_000 } },
		authorizeLaunch() {},
		commandSlots: () => ({ maxShellCommands: 1 }),
	});
	const { supervisor, owner } = host.ownerBinding;
	const launch = async (title: string) => {
		const started = await supervisor.startCommandTask(
			owner,
			// Runs until the owner closes, whatever its input does, so the first holds the only slot throughout.
			{ kind: "command", command: "sleep 120", description: title, terminal: { kind: "pipe" } },
			crypto.randomUUID() as OperationId,
		);
		assert.ok(started.ok);
		// In the background, as a shell launched with `wait: { kind: "background" }` is, so /tasks lists it.
		assert.ok((await supervisor.initialObservation(started.value, { kind: "background" })).ok);
		return supervisor.taskReference(started.value).taskId;
	};
	const running = await launch("dev server");
	const waiting = await launch("test suite");
	const store = new OwnerTaskStore(supervisor, owner);
	assert.ok(store.connect().ok);
	return {
		store,
		running,
		waiting,
		async close() {
			store.dispose();
			await host.close("session-close");
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

test.runIf(process.platform !== "win32")(
	"a queued shell's detail says why it waits: the limit, what set it, and what starts it (#7111)",
	async () => {
		const shells = await queuedShell();
		try {
			const source = ownerTaskViewSource(shells.store);
			assert.deepEqual(await source.taskDetailText(shells.waiting), { queued: REASON });
			assert.equal(
				(await source.taskDetailText(shells.running)).queued,
				undefined,
				"a running command waits for nothing",
			);

			const environment = taskTranscriptEnvironment({ tui: makeTestTui(24), keybindings: getKeybindings() });
			const inspector = new TaskInspector(
				source,
				() => {},
				() => {},
				undefined,
				() => environment,
			);
			try {
				// The queued shell by its name, whatever order the list shows the two in.
				for (const key of ["/", ..."test suite", ENTER, SPACE, ENTER]) {
					inspector.handleInput(key);
					await settle();
				}
				const text = inspector
					.renderViewport(200, 40)
					.map((line) => stripVTControlCharacters(line).trimEnd())
					.join("\n");
				assert.match(text, /bash › test suite/, "the queued shell's detail is open");
				assert.match(text, /Waiting for a command slot/);
				assert.match(text, /Why it waits/);
				assert.ok(text.includes(REASON), text);
			} finally {
				inspector.dispose();
			}
		} finally {
			await shells.close();
		}
	},
);
