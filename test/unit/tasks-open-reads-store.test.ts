import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { getKeybindings, setKeybindings } from "@bastani/atomic-tui";
import { afterEach, beforeEach, test, vi } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.js";
import type { OperationId } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { initTheme, theme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import { showTaskInspector, type TaskInspectorUi } from "../../packages/coding-agent/src/modes/rpc/task-ui-bridge.js";
import { taskFixture, taskValue } from "../helpers/task-projection.js";

const ESC = "\x1b";

let previousKeys: ReturnType<typeof getKeybindings>;
beforeEach(() => {
	initTheme("dark");
	previousKeys = getKeybindings();
	setKeybindings(new KeybindingsManager());
});
afterEach(() => {
	setKeybindings(previousKeys);
});

function firstFrameOf(view: (ui: TaskInspectorUi) => Promise<unknown>): Promise<string[]> {
	let frame: string[] = [];
	const ui: TaskInspectorUi = {
		notify() {},
		async custom(factory) {
			let finish = () => {};
			const finished = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const component = (await factory(
				{ requestRender() {}, terminal: { rows: 24, columns: 100 } } as never,
				theme,
				getKeybindings() as KeybindingsManager,
				finish as never,
			)) as { render(width: number): string[]; handleInput(data: string): boolean; dispose?(): void };
			frame = component.render(100).map((line) => stripVTControlCharacters(line).trimEnd());
			component.handleInput(ESC);
			await finished;
			component.dispose?.();
			return undefined as never;
		},
	};
	return view(ui).then(() => frame);
}

test("/tasks lists, from its first frame, a subagent started after the task store last read the task journal", async () => {
	// A wake within 200 ms of a drain waits for that much time to pass: with the clock stopped, the store reads the
	// journal only when something drains it, as it is a read behind in the instant /tasks opens.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	const fixture = taskFixture();
	try {
		await fixture.start("earlier subagent");
		const lease = taskValue(
			await fixture.supervisor.startAgentTask(
				fixture.owner,
				{ kind: "agent", agent: "worker", task: "newest subagent" },
				randomUUID() as OperationId,
			),
		);
		taskValue(await fixture.supervisor.initialObservation(lease, { kind: "background" }));

		const frame = await firstFrameOf((ui) => showTaskInspector(ui, fixture.store));

		const selected = frame.find((line) => /^\s*(?:❯|∀)\s/.test(line)) ?? "";
		assert.ok(
			frame.some((line) => line.includes("newest subagent")),
			`the first frame lists the newest subagent:\n${frame.join("\n")}`,
		);
		assert.match(selected, /newest subagent/, "and selects it, the first row");
	} finally {
		await fixture.dispose();
		vi.useRealTimers();
	}
});
