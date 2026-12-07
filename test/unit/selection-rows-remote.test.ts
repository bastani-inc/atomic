import assert from "node:assert/strict";
import { type Component, setCapabilities, stripTerminalSequences, type TUI, TuiAltScreen } from "@bastani/atomic-tui";
import { describe, test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.ts";
import type { TaskId } from "../../packages/coding-agent/src/core/tasks/contracts.ts";
import type { TaskViewSource } from "../../packages/coding-agent/src/core/tasks/task-view-source.ts";
import type { AgentViewPort } from "../../packages/coding-agent/src/modes/interactive/agent-view/contracts.ts";
import { AgentTranscriptView } from "../../packages/coding-agent/src/modes/interactive/agent-view/local-port.ts";
import { RemoteAgentTranscript } from "../../packages/coding-agent/src/modes/interactive/agent-view/remote-port.ts";
import { AgentTranscriptSlot } from "../../packages/coding-agent/src/modes/interactive/agent-view/transcript-slot.ts";
import { TaskAgentTranscriptPage } from "../../packages/coding-agent/src/modes/interactive/components/task-transcript-page.ts";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { EngineCustomUiService } from "../../packages/coding-agent/src/modes/interactive-engine/engine-custom-ui.ts";
import {
	type InteractiveEngineCommand,
	type InteractiveEngineMessage,
	parseInteractiveEngineMessage,
	serializeInteractiveEngineFrame,
} from "../../packages/coding-agent/src/modes/interactive-engine/protocol.ts";
import {
	RemoteComponentController,
	type RemoteComponentRuntime,
	type RemoteComponentUI,
	remoteTranscriptMount,
} from "../../packages/coding-agent/src/modes/interactive-engine/remote-component.ts";
import { RecordingTerminal } from "../../packages/coding-agent/test/helpers/interactive-fullscreen-layout.ts";
import { taskTranscriptEnvironment, transcriptOnlySource } from "../helpers/task-transcript-environment.ts";

// A subagent's chat drawn by the engine and shown by the host's fullscreen screen (#7379): a selection made over it
// holds the transcript's rows, whether the host scrolls the chat itself or the engine scrolls it and sends the rows
// in view, so its highlight stays on the selected text and a copy returns it.

const TASK = "task-1" as TaskId;
const COLUMNS = 60;
const ROWS = 16;
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";

const flush = async () => {
	for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

const messages = (from: number, to: number) =>
	Array.from({ length: to - from }, (_, i) => ({ role: "user" as const, content: `M-${from + i}`, timestamp: i }));

interface Screen {
	readonly tui: TuiAltScreen;
	readonly terminal: RecordingTerminal;
	readonly copied: string[];
	readonly commands: InteractiveEngineCommand[];
	/** Paint the host's screen once the engine sent what it was asked for. */
	paint(): Promise<string[]>;
	key(data: string): Promise<void>;
	dispose(): void;
}

async function screen(source: TaskViewSource, hostScroll: boolean): Promise<Screen> {
	initTheme("dark");
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	const listeners: Array<(message: InteractiveEngineMessage) => void> = [];
	const commands: InteractiveEngineCommand[] = [];
	const service = new EngineCustomUiService((line) => {
		const message = parseInteractiveEngineMessage(line);
		assert.ok(message, "the engine sends messages the host can read");
		for (const listener of [...listeners]) listener(message);
	}, new KeybindingsManager());
	const runtime: RemoteComponentRuntime = {
		onGenerationEnded: () => () => {},
		onEngineMessage: (listener) => {
			listeners.push(listener);
			return () => listeners.splice(listeners.indexOf(listener), 1);
		},
		sendEngineCommand: (command) => {
			commands.push(command);
			service.handleLine(serializeInteractiveEngineFrame(command));
		},
	};
	const ui: RemoteComponentUI = {
		custom: () => new Promise(() => {}),
		requestRender: () => {},
		setWidget: () => {},
		onWidgetRelease: () => () => {},
	};
	const controller = new RemoteComponentController(runtime, ui, {
		isFullscreen: () => true,
		onRendererReplaced: () => () => {},
	});
	let engineTui: TUI | undefined;
	// A wheel step moves 3 rows on either side.
	const env = taskTranscriptEnvironment({
		keybindings: new KeybindingsManager(),
		getChatRenderSettings: () => ({ fullscreenWheelScrollLines: 3 }),
	});
	const page = new TaskAgentTranscriptPage(source, TASK, env, () => engineTui?.requestRender(), undefined, {
		keptTasks: "openWaited",
		hostScroll,
	});
	await page.load();
	const view = new AgentTranscriptView(page, env, () => engineTui?.terminal.rows ?? ROWS);
	const mounted = service.mountTranscript("view-1", (tui) => {
		engineTui = tui;
		return view as unknown as Component;
	});
	const mount = remoteTranscriptMount(runtime, "view-1");
	assert.ok(mount, "the host mounted the transcript");
	const transcript = new RemoteAgentTranscript(mount, () => false);
	const slot = new AgentTranscriptSlot(() => ROWS);
	slot.port = { transcript } as unknown as AgentViewPort;
	const terminal = new RecordingTerminal();
	terminal.columns = COLUMNS;
	terminal.rows = ROWS;
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copyOnSelect: false,
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	tui.setLayoutRoot(slot);
	tui.start();
	const paint = async () => {
		for (let round = 0; round < 3; round++) {
			tui.renderNow();
			await flush();
			mounted.paintPendingFrame();
			await flush();
		}
		tui.renderNow();
		return tui.getScreenLines().map((line) => stripTerminalSequences(line).trimEnd());
	};
	await paint();
	return {
		tui,
		terminal,
		copied,
		commands,
		paint,
		key: async (data) => {
			transcript.handleViewKey(data);
			await paint();
		},
		dispose: () => {
			tui.stop();
			mounted.close();
			controller.dispose();
			service.dispose();
			page.dispose();
		},
	};
}

/** The text of each screen row the last frame drew highlighted. */
function highlighted(tui: TuiAltScreen): string[] {
	const rows: string[] = [];
	for (const line of tui.getScreenLines()) {
		const start = line.indexOf("\x1b[7m");
		// The copy notice draws itself in reverse video too.
		if (start < 0 || stripTerminalSequences(line).includes("Copied!")) continue;
		const end = line.indexOf("\x1b[27m", start);
		rows.push(stripTerminalSequences(line.slice(start, end < 0 ? undefined : end)).trim());
	}
	return rows;
}

const rowOf = (lines: readonly string[], text: string) => lines.findIndex((line) => line.includes(text));

describe("a selection over a subagent chat the engine draws (#7379)", () => {
	for (const hostScroll of [true, false]) {
		const who = hostScroll ? "the host" : "the engine";
		test(`stays on its text while ${who} scrolls the chat, and copies it from out of view (#7379)`, async () => {
			const source = transcriptOnlySource({
				readTaskTranscript: () => ({ ok: true, value: { messages: messages(0, 80) } }),
				followTaskTranscript: () => undefined,
			});
			const s = await screen(source, hostScroll);
			try {
				let lines = await s.paint();
				const first = rowOf(lines, "M-77");
				const last = rowOf(lines, "M-78");
				assert.ok(first >= 0 && last > first, JSON.stringify(lines));
				const from = lines[first]!.indexOf("M-77");
				const to = lines[last]!.indexOf("M-78") + "M-78".length - 1;
				s.terminal.input(`\x1b[<0;${from + 1};${first + 1}M`);
				s.terminal.input(`\x1b[<32;${to + 1};${last + 1}M`);
				s.terminal.input(`\x1b[<0;${to + 1};${last + 1}m`);
				lines = await s.paint();
				const selected = highlighted(s.tui);
				assert.equal(selected[0], "M-77");
				assert.equal(selected.at(-1), "M-78");

				s.terminal.input("\x1b[<64;5;3M");
				lines = await s.paint();
				const moved = rowOf(lines, "M-77");
				assert.ok(moved > first, "the selected rows moved down the screen");
				assert.deepEqual(highlighted(s.tui), selected, "the highlight moved with them");

				for (let page = 0; page < 4; page++) await s.key(PAGE_UP);
				lines = await s.paint();
				assert.equal(rowOf(lines, "M-77"), -1, "the selected rows are out of view");
				assert.deepEqual(highlighted(s.tui), [], "nothing else is highlighted");
				assert.equal(await s.tui.copyActiveSelectionToClipboard(), true);
				const words = (text: string | undefined) =>
					(text ?? "")
						.split("\n")
						.map((line) => line.trim())
						.filter(Boolean);
				assert.deepEqual(words(s.copied.at(-1)), ["M-77", "M-78"]);

				for (let page = 0; page < 4; page++) await s.key(PAGE_DOWN);
				lines = await s.paint();
				assert.ok(rowOf(lines, "M-77") >= 0);
				assert.deepEqual(highlighted(s.tui), selected, "back in view, highlighted again");
			} finally {
				s.dispose();
			}
		});
	}

	for (const hostScroll of [true, false]) {
		const who = hostScroll ? "the host" : "the engine";
		test(`ends when the screen changes width and ${who} wraps the chat's rows anew (#7379)`, async () => {
			const source = transcriptOnlySource({
				readTaskTranscript: () => ({ ok: true, value: { messages: messages(0, 80) } }),
				followTaskTranscript: () => undefined,
			});
			const s = await screen(source, hostScroll);
			try {
				const lines = await s.paint();
				const row = rowOf(lines, "M-78");
				const from = lines[row]!.indexOf("M-78");
				s.terminal.input(`\x1b[<0;${from + 1};${row + 1}M`);
				s.terminal.input(`\x1b[<32;${from + 4};${row + 1}M`);
				s.terminal.input(`\x1b[<0;${from + 4};${row + 1}m`);
				await s.paint();
				assert.deepEqual(highlighted(s.tui), ["M-78"]);
				s.terminal.columns = COLUMNS - 20;
				await s.paint();
				assert.equal(s.tui.hasActiveSelection(), false, "rows wrapped for another width are other rows");
				assert.deepEqual(highlighted(s.tui), []);
			} finally {
				s.dispose();
			}
		});
	}
});
