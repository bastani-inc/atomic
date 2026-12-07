import assert from "node:assert/strict";
import {
	type Component,
	getKeybindings,
	setKeybindings,
	stripTerminalSequences,
	TuiAltScreen,
} from "@bastani/atomic-tui";
import { mapSelectionRow } from "@bastani/atomic-tui/dist/selection-rows/index.js";
import { afterEach, beforeEach, describe, test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import {
	ownerTaskViewSource,
	type TaskViewSource,
} from "../../packages/coding-agent/src/core/tasks/task-view-source.js";
import { TaskInspector } from "../../packages/coding-agent/src/modes/interactive/components/task-inspector.js";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import { EngineCustomUiService } from "../../packages/coding-agent/src/modes/interactive-engine/engine-custom-ui.js";
import {
	type InteractiveEngineMessage,
	parseInteractiveEngineMessage,
	serializeInteractiveEngineFrame,
} from "../../packages/coding-agent/src/modes/interactive-engine/protocol.js";
import {
	RemoteComponentController,
	type RemoteComponentRuntime,
	type RemoteComponentUI,
} from "../../packages/coding-agent/src/modes/interactive-engine/remote-component.js";
import { showTaskInspector } from "../../packages/coding-agent/src/modes/rpc/task-ui-bridge.js";
import { RecordingTerminal } from "../../packages/coding-agent/test/helpers/interactive-fullscreen-layout.ts";
import { taskFixture } from "../helpers/task-projection.js";
import { taskRecord } from "../helpers/task-record.js";
import { taskTranscriptEnvironment } from "../helpers/task-transcript-environment.js";

// The full-screen /tasks pages scroll rows of their own: a shell's output in its box, a subagent's transcript, and a
// task's detail page. Each says which of its document's rows each row it drew shows, so a text selection over it
// holds those rows (#7379).

const flush = async () => {
	for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const numbered = (count: number) => Array.from({ length: count }, (_, index) => String(index + 1)).join("\n");

let keys: ReturnType<typeof getKeybindings>;
beforeEach(() => {
	initTheme("dark");
	keys = getKeybindings();
	setKeybindings(new KeybindingsManager());
});
afterEach(() => setKeybindings(keys));

function shellSource(owner: TaskViewSource, count: number) {
	const shell = taskRecord("shell", "command");
	const text = `${numbered(count)}\n`;
	shell.output.byteCount = String(text.length);
	shell.execution = { kind: "settled", result: { kind: "completed", exitCode: 0 } } as typeof shell.execution;
	return {
		shell,
		source: {
			...owner,
			tasks: [shell],
			backgroundTasks: [shell],
			subscribe: () => () => {},
			readTaskOutput: async () => ({ ok: true as const, value: { text, omitted: false } }),
		} as TaskViewSource,
	};
}

/** The text of `line` in the columns `x` to `x + width`, as a selection there copies it. */
function textAt(line: string, x: number, width: number): string {
	return stripTerminalSequences(line)
		.slice(x, x + width)
		.trimEnd();
}

describe("full-screen /tasks pages report the document rows they draw (#7379)", () => {
	test("a shell's output names its output rows inside the box, without the border", async () => {
		const fixture = taskFixture();
		const { source, shell } = shellSource(ownerTaskViewSource(fixture.store), 120);
		const inspector = new TaskInspector(
			source,
			() => {},
			() => {},
			undefined,
			() => undefined,
		);
		try {
			inspector.open(shell.ref.taskId);
			inspector.handleInput("\r");
			await flush();
			let lines = inspector.renderViewport(100, 30);
			let rows = inspector.selectionRows();
			assert.ok(rows, "the shell page reports its rows");
			// The box's second row, which a page up moves to its last row.
			const at = rows.rows.findIndex((row) => row !== undefined) + 1;
			const row = rows.rows[at];
			assert.ok(row !== undefined && row > 0, lines.map(stripTerminalSequences).join("\n"));
			assert.match(stripTerminalSequences(lines[at] ?? ""), new RegExp(`│ ${row + 1}\\s`));
			assert.equal(textAt(lines[at]!, rows.x, rows.width), String(row + 1), "the text columns start after `│ `");
			const read = rows.read(0, 2);
			assert.ok(Array.isArray(read));
			assert.deepEqual(
				read.map((line) => stripTerminalSequences(line).trimEnd()),
				["1", "2", "3"],
				"rows out of view, as drawn",
			);
			const version = rows.version;
			inspector.handleInput(PAGE_UP);
			lines = inspector.renderViewport(100, 30);
			rows = inspector.selectionRows();
			assert.ok(rows);
			assert.equal(mapSelectionRow(row, rows.changes(version) ?? []), row, "scrolling renumbers nothing");
			const moved = rows.rows.indexOf(row);
			assert.ok(moved > at, "the row moved down the page");
			assert.equal(textAt(lines[moved]!, rows.x, rows.width), String(row + 1));
		} finally {
			inspector.dispose();
			await fixture.dispose();
		}
	});

	test("a subagent's transcript names its rows below the page's header", async () => {
		const fixture = taskFixture();
		const env = taskTranscriptEnvironment({ keybindings: getKeybindings() as KeybindingsManager });
		const inspector = new TaskInspector(
			ownerTaskViewSource(fixture.store),
			() => {},
			() => {},
			undefined,
			() => env,
		);
		try {
			await fixture.start("Count");
			const session = SessionManager.inMemory();
			for (let index = 1; index <= 40; index++)
				await session.appendMessage({ role: "user", content: `COUNT-${index}`, timestamp: index });
			fixture.runners[0]!.context.bindTranscript(session);
			inspector.handleInput(" ");
			inspector.handleInput("\r");
			await flush();
			inspector.handleInput("\r");
			await flush();
			const lines = inspector.renderViewport(100, 30);
			const rows = inspector.selectionRows();
			assert.ok(rows);
			assert.match(stripTerminalSequences(lines[0] ?? ""), /^Transcript/);
			assert.equal(rows.rows[0], undefined, "the header is no transcript row");
			const at = lines.findIndex((line) => stripTerminalSequences(line).includes("COUNT-38"));
			assert.ok(at > 2);
			const row = rows.rows[at];
			assert.ok(row !== undefined);
			assert.match(rows.read(row, row)?.toString() ?? "", /COUNT-38/);
		} finally {
			inspector.dispose();
			await fixture.dispose();
		}
	});

	test("a task's detail page names its rows inside its frame, and keeps them as rows change below", async () => {
		const fixture = taskFixture();
		const inspector = new TaskInspector(
			ownerTaskViewSource(fixture.store),
			() => {},
			() => {},
			undefined,
			() => undefined,
		);
		try {
			await fixture.start("Detail task");
			for (let i = 0; i < 30; i++)
				fixture.runners[0]!.context.reportActivity({
					reportId: `a-${i}`,
					change: { kind: "action", tool: "read", text: `DETAIL-${i}` },
				});
			fixture.store.drain();
			inspector.handleInput(" ");
			inspector.handleInput("\r");
			await flush();
			const lines = inspector.renderViewport(80, 20);
			const rows = inspector.selectionRows();
			assert.ok(rows);
			assert.deepEqual(rows.rows.slice(0, 2), [undefined, undefined], "the frame's top and summary rows");
			assert.equal(rows.x, 2);
			const at = rows.rows.findIndex((row) => row !== undefined);
			const first = rows.rows[at]!;
			const read = rows.read(first, first);
			assert.ok(Array.isArray(read), "the page draws its own rows at once");
			assert.equal(textAt(lines[at]!, rows.x, rows.width), stripTerminalSequences(read[0] ?? "").trimEnd());
		} finally {
			inspector.dispose();
			await fixture.dispose();
		}
	});
});

describe("a selection in a /tasks shell's output the engine draws (#7379)", () => {
	test("stays on its text through page scrolls, leaves and re-enters the box, and copies from out of view", async () => {
		const fixture = taskFixture();
		const { source, shell } = shellSource(ownerTaskViewSource(fixture.store), 300);
		const listeners: Array<(message: InteractiveEngineMessage) => void> = [];
		const service = new EngineCustomUiService((line) => {
			const message = parseInteractiveEngineMessage(line);
			assert.ok(message);
			for (const listener of [...listeners]) listener(message);
		}, getKeybindings() as KeybindingsManager);
		const runtime: RemoteComponentRuntime = {
			onGenerationEnded: () => () => {},
			onEngineMessage: (listener) => {
				listeners.push(listener);
				return () => listeners.splice(listeners.indexOf(listener), 1);
			},
			sendEngineCommand: (command) => {
				service.handleLine(serializeInteractiveEngineFrame(command));
			},
		};
		const terminal = new RecordingTerminal();
		terminal.columns = 100;
		terminal.rows = 40;
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		const ui: RemoteComponentUI = {
			custom: (factory, options) =>
				new Promise((resolve) => {
					const component = factory(tui, {} as never, {} as never, resolve) as Component;
					tui.showOverlay(component, (options as { overlayOptions?: object } | undefined)?.overlayOptions ?? {});
				}),
			requestRender: () => tui.requestRender(),
			setWidget: () => {},
			onWidgetRelease: () => () => {},
		};
		const controller = new RemoteComponentController(runtime, ui, {
			isFullscreen: () => true,
			onRendererReplaced: () => () => {},
		});
		tui.addChild({ render: () => [], invalidate: () => {} });
		tui.start();
		const paint = async () => {
			for (let round = 0; round < 4; round++) {
				tui.renderNow();
				await flush();
			}
			return tui.getScreenLines().map((line) => stripTerminalSequences(line));
		};
		const highlighted = () =>
			tui
				.getScreenLines()
				.filter((line) => line.includes("\x1b[7m") && !stripTerminalSequences(line).includes("Copied!"))
				.map((line) =>
					stripTerminalSequences(line.slice(line.indexOf("\x1b[7m"), line.indexOf("\x1b[27m"))).trim(),
				);
		const completion = showTaskInspector({ custom: service.custom.bind(service) }, fixture.store, shell.ref.taskId, {
			source,
		});
		try {
			let lines = await paint();
			terminal.input("\r");
			lines = await paint();
			const row = (text: string) => lines.findIndex((line) => new RegExp(`│ ${text}\\s`).test(line));
			// The box's second row: a page up moves it to the box's last row.
			const first = lines.map((line) => /│ (\d+)\s/.exec(line)?.[1]).find((text) => text !== undefined);
			const target = String(Number(first) + 1);
			const start = row(target);
			assert.ok(start >= 0, lines.join("\n"));
			const x = lines[start]!.indexOf(target);
			terminal.input(`\x1b[<0;${x + 1};${start + 1}M`);
			terminal.input(`\x1b[<32;${x + 3};${start + 1}M`);
			terminal.input(`\x1b[<0;${x + 3};${start + 1}m`);
			lines = await paint();
			assert.deepEqual(highlighted(), [target]);

			terminal.input(PAGE_UP);
			lines = await paint();
			const moved = row(target);
			assert.ok(moved > start, `the row moved down the box: ${start} -> ${moved}`);
			assert.deepEqual(highlighted(), [target], "the highlight moved with it");

			terminal.input(PAGE_UP);
			terminal.input(PAGE_UP);
			lines = await paint();
			assert.equal(row(target), -1, "out of view");
			assert.deepEqual(highlighted(), []);
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied.at(-1), target, "the engine draws the row the host holds no frame of");

			terminal.input(PAGE_DOWN);
			terminal.input(PAGE_DOWN);
			terminal.input(PAGE_DOWN);
			lines = await paint();
			assert.ok(row(target) >= 0);
			assert.deepEqual(highlighted(), [target], "back in view, highlighted again");
		} finally {
			terminal.input("\x03");
			await flush();
			tui.stop();
			controller.dispose();
			service.dispose();
			await completion.catch(() => undefined);
			await fixture.dispose();
		}
	});
});
