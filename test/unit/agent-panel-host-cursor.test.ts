import assert from "node:assert/strict";
import {
	type Component,
	getKeybindings,
	matchesKey,
	resetCapabilitiesCache,
	setCapabilities,
	setKeybindings,
	type TUI,
} from "@bastani/atomic-tui";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.ts";
import {
	type AgentPanelItem,
	AgentPanelSourceHub,
	panelItemStableKey,
	taskPanelItem,
} from "../../packages/coding-agent/src/core/tasks/agent-panel-source.ts";
import type { OperationId } from "../../packages/coding-agent/src/core/tasks/contracts.ts";
import {
	AgentPanelFocus,
	agentPanelLineCache,
	renderAgentPanelDocument,
} from "../../packages/coding-agent/src/modes/interactive/components/agent-panel.ts";
import { initTheme, setTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { EngineCustomUiService } from "../../packages/coding-agent/src/modes/interactive-engine/engine-custom-ui.ts";
import {
	type InteractiveEngineCommand,
	parseInteractiveEngineMessage,
	serializeInteractiveEngineFrame,
} from "../../packages/coding-agent/src/modes/interactive-engine/protocol.ts";
import {
	RemoteComponentController,
	type RemoteComponentRuntime,
	type RemoteComponentUI,
} from "../../packages/coding-agent/src/modes/interactive-engine/remote-component.ts";
import { showAgentPanel, themedAgentPanelStyle } from "../../packages/coding-agent/src/modes/rpc/agent-panel-bridge.ts";
import { sleep } from "../helpers/runtime.js";
import { taskRecord } from "../helpers/task-record.js";
import { stripVTControlCharacters } from "../helpers/visible-text.ts";

// The focused agent panel under an engine: the host holds the whole list and moves the cursor itself, so ↑ ↓ Home End
// never wait for a busy engine; Enter and x act on the row the host showed under the cursor (#7111).

let previousKeys: ReturnType<typeof getKeybindings>;
beforeEach(() => {
	initTheme("dark");
	previousKeys = getKeybindings();
	setKeybindings(new KeybindingsManager());
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
});
afterEach(() => {
	setKeybindings(previousKeys);
	resetCapabilitiesCache();
	vi.useRealTimers();
});

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
/** ↓ let go, as a terminal reports it under the kitty keyboard protocol with event types. */
const KITTY_DOWN_RELEASE = "\x1b[1;1:3B";

function run(id: string, state: AgentPanelItem["state"] = "running"): AgentPanelItem {
	return {
		id,
		kind: "agent",
		state,
		name: id.slice(4),
		task: "stage build",
		elapsedMs: 1000,
		...(state === "done" ? { endedAt: Date.now() } : {}),
	};
}
const runs = (count: number) => Array.from({ length: count }, (_, index) => run(`run:a${index}`));

interface PanelPipe {
	/** How many times the panel read its rows from their source. */
	readonly reads: { count: number };
	/** The size of each frame the engine sent, as sent. */
	readonly frameBytes: number[];
	readonly commands: InteractiveEngineCommand[];
	readonly opened: string[];
	readonly stopped: string[];
	/** Replace the rows the panel lists. */
	set(items: AgentPanelItem[]): void;
	/** What the host paints now, without escape codes, once it has the frames it asked for. */
	paint(): Promise<string[]>;
	key(data: string): Promise<boolean | undefined>;
	/** A single left click on painted row `y` of the host's last paint. */
	click(y: number): void;
	/** Hold the host's commands until released, as an engine busy with other work does. */
	hold(on: boolean): void;
	settle(): Promise<void>;
	readonly closed: Promise<void>;
	dispose(): void;
}

async function panelPipe(initial: AgentPanelItem[]): Promise<PanelPipe> {
	let items = initial;
	const sourceListeners = new Set<() => void>();
	const opened: string[] = [];
	const stopped: string[] = [];
	const hub = new AgentPanelSourceHub();
	const reads = { count: 0 };
	hub.register({
		items: () => {
			reads.count++;
			return items;
		},
		subscribe: (listener) => {
			sourceListeners.add(listener);
			return () => sourceListeners.delete(listener);
		},
		open: (id) => {
			opened.push(id);
			return true;
		},
		stop: async (id) => {
			stopped.push(id);
			return { ok: true };
		},
	});
	const session = { extensionRunner: { getAgentPanelSourceHub: () => hub } };

	const listeners: Array<(line: string) => void> = [];
	const commands: InteractiveEngineCommand[] = [];
	let holding = false;
	const held: InteractiveEngineCommand[] = [];
	const frameBytes: number[] = [];
	const service = new EngineCustomUiService((line) => {
		if (line.includes('"engine_custom_frame"')) frameBytes.push(Buffer.byteLength(line));
		for (const listener of [...listeners]) listener(line);
	}, new KeybindingsManager());
	const runtime: RemoteComponentRuntime = {
		onGenerationEnded: () => () => {},
		onEngineMessage: (listener) => {
			const forward = (line: string) => {
				const message = parseInteractiveEngineMessage(line);
				if (message) listener(message);
			};
			listeners.push(forward);
			return () => listeners.splice(listeners.indexOf(forward), 1);
		},
		sendEngineCommand: (command) => {
			commands.push(command);
			if (holding) held.push(command);
			else service.handleLine(serializeInteractiveEngineFrame(command));
		},
	};
	let host: Component | undefined;
	const ui: RemoteComponentUI = {
		custom: <T>(factory: Parameters<RemoteComponentUI["custom"]>[0]) => {
			const tui = {
				terminal: { rows: 40, columns: 100, colorDepth: 24 },
				requestRender() {},
				requestImmediateRender() {},
			} as unknown as TUI;
			host = factory(tui, {} as never, {} as never, () => {}) as Component;
			return new Promise<T>(() => {});
		},
		requestRender: () => {},
		setWidget: (() => {}) as RemoteComponentUI["setWidget"],
		onWidgetRelease: () => () => {},
	};
	const controller = new RemoteComponentController(runtime, ui, {
		isFullscreen: () => false,
		onRendererReplaced: () => () => {},
	});
	const closed = showAgentPanel(
		session as never,
		{
			custom: (factory: never, options: never) => service.custom(factory, options),
			notify: () => {},
		} as never,
	);
	for (let attempt = 0; attempt < 200 && host === undefined; attempt++) await sleep(5);
	assert.ok(host, "the focused panel opened on the host");
	// Long enough for the open panel's next paced refresh (it refreshes at most once every 50 ms).
	const settle = async () => {
		for (let round = 0; round < 16; round++) {
			host!.render(100);
			await sleep(5);
		}
	};
	return {
		reads,
		frameBytes,
		commands,
		opened,
		stopped,
		set(next) {
			items = next;
			for (const listener of [...sourceListeners]) listener();
		},
		async paint() {
			await settle();
			return host!.render(100).map((line) => stripVTControlCharacters(line).trimEnd());
		},
		key: (data) => (host as unknown as { handleInput(data: string): Promise<boolean | undefined> }).handleInput(data),
		click: (y) =>
			void host!.handleMouse?.({
				type: "click",
				button: "left",
				x: 4,
				y,
				screenX: 4,
				screenY: y,
				width: 100,
				height: 12,
				shift: false,
				alt: false,
				ctrl: false,
				clickCount: 1,
			}),
		hold(on) {
			holding = on;
			if (!on) for (const command of held.splice(0)) service.handleLine(serializeInteractiveEngineFrame(command));
		},
		settle,
		closed,
		dispose() {
			controller.dispose();
			service.dispose();
		},
	};
}

const inputs = (p: PanelPipe) => p.commands.filter((command) => command.type === "engine_custom_input").length;
/** The rows' names as painted, the cursor's marked `>`; the "more" lines as they read, and the hint as `hint`. */
const names = (lines: readonly string[]) =>
	lines.map((line) => {
		const text = line.trim();
		if (/^(↑ \d+|\+\d+) more$/.test(text)) return text;
		if (text.includes("back to prompt")) return "hint";
		const match = /^(∀ | {2})\S+\s+(\S+)/.exec(line);
		return match ? `${match[1] === "∀ " ? ">" : " "}${match[2]}` : `?${text}`;
	});
/** The panel lists the newest run first: the name of the row at `index` of `count` runs. */
const at = (index: number, count = 30) => `a${count - 1 - index}`;
const rowsFrom = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => ` ${at(from + index)}`);

/**
 * Stops the clock for a test that compares the host's panel with the in-process one. They read the rows at different
 * moments, so with the clock running a running row's time can pass a second in one before the other.
 */
function stillClock(): void {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(1_000_000_000_000);
}

/** The same panel drawn in the host's own process, as without an engine: it moves its own cursor. */
async function localPanel(
	initial: AgentPanelItem[],
): Promise<{ paint(): string[]; key(data: string): void; set(items: AgentPanelItem[]): void; close(): void }> {
	let items = initial;
	const listeners = new Set<() => void>();
	const hub = new AgentPanelSourceHub();
	hub.register({
		items: () => items,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	});
	const session = { extensionRunner: { getAgentPanelSourceHub: () => hub } };
	let panel: { handleInput(data: string): void; render(width: number): string[] } | undefined;
	let finish = () => {};
	void showAgentPanel(
		session as never,
		{
			custom: async (factory: never) => {
				const done = new Promise<void>((resolve) => {
					finish = resolve;
				});
				panel = (await (factory as (...args: unknown[]) => unknown)(
					{ requestRender() {} },
					{},
					new KeybindingsManager(),
					() => finish(),
				)) as typeof panel;
				await done;
				return undefined as never;
			},
		} as never,
	);
	for (let attempt = 0; attempt < 200 && panel === undefined; attempt++) await sleep(5);
	assert.ok(panel, "the panel opened in process");
	return {
		paint: () => panel!.render(100).map((line) => stripVTControlCharacters(line).trimEnd()),
		key: (data) => panel!.handleInput(data),
		set(next) {
			items = next;
			for (const listener of [...listeners]) listener();
		},
		close: () => finish(),
	};
}

describe("the focused agent panel the host moves the cursor in", () => {
	test("shows main above 8 rows and counts the rest; ↓ moves and scrolls with no message to the engine", async () => {
		const p = await panelPipe(runs(30));
		try {
			assert.deepEqual(names(await p.paint()), [" main", `>${at(0)}`, ...rowsFrom(1, 8), "+22 more", "hint"]);
			const before = inputs(p);
			for (let press = 0; press < 9; press++) assert.equal(await p.key(DOWN), true);
			assert.equal(inputs(p), before, "no key went to the engine");
			assert.deepEqual(names(await p.paint()), [
				" main",
				"↑ 2 more",
				...rowsFrom(2, 9),
				`>${at(9)}`,
				"+20 more",
				"hint",
			]);
			// Up to the first row and on to main: still the host's.
			for (let press = 0; press < 10; press++) await p.key(UP);
			assert.equal(inputs(p), before);
			assert.deepEqual(names(await p.paint()).slice(0, 2), [">main", ` ${at(0)}`]);
		} finally {
			p.dispose();
		}
	});

	test("Enter typed while the engine is busy opens the row the host showed under the cursor", async () => {
		const p = await panelPipe(runs(30));
		try {
			await p.paint();
			p.hold(true);
			for (let press = 0; press < 3; press++) await p.key(DOWN);
			const enter = p.key(ENTER);
			p.hold(false);
			await enter;
			await p.closed;
			assert.deepEqual(p.opened, [`run:${at(3)}`]);
		} finally {
			p.dispose();
		}
	});

	test("each ↓ moves one row when the terminal also reports letting it go, and neither reaches the engine (#8149)", async () => {
		const p = await panelPipe(runs(30));
		try {
			await p.paint();
			const before = inputs(p);
			for (let press = 0; press < 3; press++) {
				await p.key(DOWN);
				await p.key(KITTY_DOWN_RELEASE);
			}
			assert.equal(inputs(p), before, "no key or release went to the engine");
			assert.deepEqual(names(await p.paint()).slice(0, 5), [
				" main",
				` ${at(0)}`,
				` ${at(1)}`,
				` ${at(2)}`,
				`>${at(3)}`,
			]);
		} finally {
			p.dispose();
		}
	});

	test("x arms the row under the cursor; after a move there, x arms the new row and stops neither", async () => {
		const p = await panelPipe(runs(5));
		try {
			await p.paint();
			await p.key("x");
			assert.ok((await p.paint()).at(-1)!.includes(`stop ${at(0, 5)}`), "the first x armed the first row");
			// The move is the host's; the second x goes with the row it moved to, before any repaint.
			await p.key(DOWN);
			await p.key("x");
			const hint = (await p.paint()).at(-1)!;
			assert.match(hint, new RegExp(`Press x again within 3s to stop ${at(1, 5)}$`));
			assert.deepEqual(p.stopped, []);
			await p.key("x");
			await p.settle();
			assert.deepEqual(p.stopped, [`run:${at(1, 5)}`]);
		} finally {
			p.dispose();
		}
	});

	test("a move on the host disarms a stop as an arrow key did, even when the cursor comes back", async () => {
		const p = await panelPipe(runs(5));
		try {
			await p.paint();
			await p.key("x");
			await p.paint();
			await p.key(DOWN);
			await p.key(UP);
			await p.key("x");
			await p.settle();
			assert.deepEqual(p.stopped, [], "x, ↓, ↑, x stopped the row");
			assert.match((await p.paint()).at(-1)!, new RegExp(`Press x again within 3s to stop ${at(0, 5)}$`));
		} finally {
			p.dispose();
		}
	});

	test("Enter for a row the engine no longer lists opens nothing", async () => {
		const rows = runs(6);
		const p = await panelPipe(rows);
		try {
			await p.paint();
			await p.key(DOWN);
			const target = `run:${at(1, 6)}`;
			p.hold(true);
			const enter = p.key(ENTER);
			// The row goes before the engine reads the key the reader aimed at it.
			p.set(rows.filter((row) => row.id !== target));
			p.hold(false);
			await enter;
			await p.settle();
			assert.deepEqual(p.opened, []);
			// The host's cursor took the row now in its place, and Enter opens that one.
			await p.key(ENTER);
			await p.closed;
			assert.deepEqual(p.opened, [`run:${at(2, 6)}`]);
		} finally {
			p.dispose();
		}
	});

	test("↓ on the last row goes round to main, as the engine moves it there", async () => {
		const p = await panelPipe(runs(12));
		try {
			await p.paint();
			await p.key("\x1b[F");
			assert.deepEqual(names(await p.paint()).slice(-2), [`>${at(11, 12)}`, "hint"]);
			const before = inputs(p);
			await p.key(DOWN);
			assert.equal(inputs(p), before + 1, "the wrap is the engine's");
			const painted = names(await p.paint());
			assert.equal(painted[0], ">main");
			assert.equal(painted.filter((line) => line.startsWith(">")).length, 1);
		} finally {
			p.dispose();
		}
	});

	test("↑ on main closes the panel", async () => {
		const p = await panelPipe(runs(3));
		try {
			await p.paint();
			await p.key(UP);
			await p.key(UP);
			await p.closed;
		} finally {
			p.dispose();
		}
	});

	test("the keys overlay takes the keys; closing it puts the cursor and the rows back", async () => {
		const p = await panelPipe(runs(30));
		try {
			await p.paint();
			for (let press = 0; press < 12; press++) await p.key(DOWN);
			// The cursor away from the edge it scrolled to: the rows shown are where the reader left them.
			for (let press = 0; press < 3; press++) await p.key(UP);
			const shown = names(await p.paint());
			assert.equal(shown[1], "↑ 5 more");
			await p.key("?");
			assert.ok(
				(await p.paint()).some((line) => line.includes("keys · agents")),
				"the overlay is open",
			);
			await p.key("\x1b");
			assert.deepEqual(names(await p.paint()), shown);
		} finally {
			p.dispose();
		}
	});

	test("a list that fits looks exactly as the panel drawn in the host's own process, at every cursor position", async () => {
		stillClock();
		const rows = [
			run("run:build"),
			run("run:lint", "input"),
			run("run:tests", "done"),
			{ ...run("run:docs"), queued: 2 },
			run("run:deploy", "failed"),
		];
		const p = await panelPipe(rows);
		const local = await localPanel(rows);
		try {
			for (let press = 0; press <= rows.length + 1; press++) {
				assert.deepEqual(await p.paint(), local.paint(), `after ${press} ↓`);
				await p.key(DOWN);
				local.key(DOWN);
			}
		} finally {
			p.dispose();
			local.close();
		}
	});

	test("at 200 rows, a change sends the rows that changed", async () => {
		const many = runs(200);
		const p = await panelPipe(many);
		try {
			await p.paint();
			const sizes = (from: number) => p.frameBytes.slice(from).reduce((sum, bytes) => sum + bytes, 0);
			const whole = sizes(0);
			let mark = p.frameBytes.length;
			p.set(many.map((row) => ({ ...row, elapsedMs: (row.elapsedMs ?? 0) + 1_000 })));
			await p.paint();
			const tick = sizes(mark);
			mark = p.frameBytes.length;
			p.set(many.map((row, index) => (index === 7 ? { ...row, elapsedMs: 9_000 } : { ...row, elapsedMs: 2_000 })));
			await p.paint();
			const oneRow = sizes(mark);
			mark = p.frameBytes.length;
			p.set(
				many.map((row, index) =>
					index === 7 || index === 190 ? { ...row, elapsedMs: 19_000 } : { ...row, elapsedMs: 2_000 },
				),
			);
			await p.paint();
			const twoRows = sizes(mark);
			if (process.env.PANEL_FRAME_BYTES) console.log(JSON.stringify({ whole, tick, oneRow, twoRows }));
			// Every row's time changed: about the whole list once, not more.
			assert.ok(tick <= whole * 1.1, `a tick sent ${tick} bytes; the whole list is ${whole}`);
			// One row's time: that row and its selected copy.
			assert.ok(oneRow < 2_000, `one row's change sent ${oneRow} bytes`);
		} finally {
			p.dispose();
		}
	});

	test("the hint follows the row the host moved to: stop on a running row, dismiss on a finished one", async () => {
		const p = await panelPipe([...runs(3), run("run:shipped", "stopped")]);
		try {
			assert.match((await p.paint()).at(-1)!, /x stop/);
			await p.key("\x1b[F");
			const painted = await p.paint();
			assert.equal(names(painted).at(-2), ">shipped");
			assert.match(painted.at(-1)!, /x dismiss/);
		} finally {
			p.dispose();
		}
	});

	test("a move the reader makes while the engine moves the selection is not undone", async () => {
		const rows = runs(5);
		const p = await panelPipe(rows);
		try {
			await p.paint();
			await p.key(DOWN);
			await p.key(DOWN);
			await p.paint();
			// The engine follows the reader to the third row. Then the reader moves up while the engine is busy,
			// and the engine sees the third row leave before it hears of that move.
			p.hold(true);
			await p.key(UP);
			await p.paint();
			p.set(rows.filter((row) => row.id !== `run:${at(2, 5)}`));
			await Promise.resolve();
			p.hold(false);
			const painted = names(await p.paint());
			assert.equal(painted.filter((line) => line.startsWith(">")).join(), `>${at(1, 5)}`);
		} finally {
			p.dispose();
		}
	});

	test("a row whose state, time, tokens or task change is drawn anew, as the in-process panel draws it", async () => {
		stillClock();
		let rows: AgentPanelItem[] = [run("run:build"), run("run:lint"), run("run:tests"), run("run:docs")];
		const p = await panelPipe(rows);
		const local = await localPanel(rows);
		const steps: ((row: AgentPanelItem) => AgentPanelItem)[] = [
			(row) => (row.id === "run:build" ? { ...row, state: "input" } : row),
			(row) => (row.id === "run:lint" ? { ...row, tokens: 12_345 } : row),
			(row) => (row.id === "run:tests" ? { ...row, state: "stopped" } : row),
			(row) => (row.id === "run:docs" ? { ...row, elapsedMs: 75_000 } : row),
			(row) => (row.id === "run:docs" ? { ...row, task: "write the release notes", queued: 3 } : row),
			(row) => (row.id === "run:build" ? { ...row, state: "waiting", waitingOn: "lint" } : row),
		];
		try {
			await p.key(DOWN);
			local.key(DOWN);
			for (const [index, step] of steps.entries()) {
				rows = rows.map(step);
				p.set(rows);
				local.set(rows);
				await sleep(5);
				assert.deepEqual(await p.paint(), local.paint(), `after change ${index + 1}`);
			}
		} finally {
			p.dispose();
			local.close();
		}
	});

	test("an Enter the host sent for a row that left never opens another row that went by a like key", () => {
		// A subagent's row goes by its run's key; an extension's row may carry that same text as its id.
		const native = taskPanelItem({
			...taskRecord("native"),
			agentName: "worker",
			title: "fix the lock",
			wasBackground: true,
			launchOperationId: "op-repro" as OperationId,
		});
		const extension: AgentPanelItem = {
			id: panelItemStableKey(native),
			kind: "agent",
			state: "running",
			name: "ext",
			task: "x",
		};
		assert.notEqual(native.id, extension.id);
		const opened: string[] = [];
		const keys = new KeybindingsManager();
		const focus = new AgentPanelFocus(keys, {
			open: (row) => opened.push(row.id),
			stop: () => {},
			dismiss: () => {},
			close: () => {},
		});
		const is = (data: string, key: string) => matchesKey(data, key as Parameters<typeof matchesKey>[1]);
		focus.update([native, extension]);
		focus.setHostMoves(true);
		const nativeKey = focus.itemKey(native.id)!;
		const extensionKey = focus.itemKey(extension.id)!;
		assert.notEqual(nativeKey, extensionKey);
		// The subagent's row leaves; the host still shows it under the cursor when the reader presses Enter.
		focus.update([extension]);
		assert.equal(focus.itemKey(extension.id), extensionKey, "a row keeps its key when another row leaves");
		focus.followHost(nativeKey, 0, 0);
		focus.handleInput(ENTER, is);
		assert.deepEqual(opened, []);
	});

	test("lines drawn in one theme are drawn anew in another", () => {
		const style = themedAgentPanelStyle();
		const rows = runs(3);
		const cache = agentPanelLineCache();
		const draw = (lineCache = cache) =>
			renderAgentPanelDocument(rows, 100, style, { moreCount: "#", showMain: true, lineCache }).lines;
		const dark = draw();
		try {
			setTheme("light");
			const light = draw(agentPanelLineCache());
			assert.notDeepEqual(light, dark, "the two themes draw the rows in other colours");
			assert.deepEqual(draw(), light);
		} finally {
			setTheme("dark");
		}
	});

	test("a burst of row changes while the host moves the cursor reads the rows at most once per 50 ms, and ends on the last change", async () => {
		let rows = runs(50);
		const p = await panelPipe(rows);
		try {
			await p.paint();
			const before = p.reads.count;
			const started = performance.now();
			for (let change = 0; change < 40; change++) {
				rows = rows.map((row) => (row.id === `run:${at(3, 50)}` ? { ...row, tokens: 1_000 + change * 100 } : row));
				p.set(rows);
				await sleep(2);
			}
			const burst = performance.now() - started;
			const painted = await p.paint();
			const reads = p.reads.count - before;
			// One read leads, one more each 50 ms, one trails; the 8-row panel read them on every change.
			assert.ok(reads <= Math.ceil(burst / 50) + 2, `${reads} reads in ${Math.round(burst)} ms`);
			assert.ok(
				painted.some((line) => line.includes(`${at(3, 50)} `) && line.includes("↓ 4.9k tokens")),
				painted.join("\n"),
			);
		} finally {
			p.dispose();
		}
	});

	test("a click on a row that left while the panel waits for its next refresh opens nothing", async () => {
		const rows = runs(6);
		const p = await panelPipe(rows);
		try {
			const painted = await p.paint();
			const target = at(2, 6);
			const y = painted.findIndex((line) => line.includes(` ${target} `));
			assert.ok(y > 0);
			// A change right after a refresh waits for the next one; the row leaves in that wait.
			p.set(rows.map((row) => ({ ...row })));
			await sleep(5);
			p.set(rows.filter((row) => row.id !== `run:${target}`));
			let closed = false;
			void p.closed.then(() => {
				closed = true;
			});
			p.click(y);
			// Opening a row closes the panel first, and then opens the row.
			await Promise.race([p.closed, sleep(200)]);
			assert.equal(closed, false, "the click acted on a row that had left");
			assert.deepEqual(p.opened, []);
		} finally {
			p.dispose();
		}
	});

	test("a cursor move that keeps the hint costs the engine no repaint", async () => {
		// Queued rows show no running time, so nothing else repaints the panel meanwhile.
		const p = await panelPipe(Array.from({ length: 30 }, (_, index) => run(`run:q${index}`, "queued")));
		try {
			await p.paint();
			await p.paint();
			const before = p.frameBytes.length;
			await p.key(DOWN);
			await p.paint();
			// The engine heard of the move; the hint names the same keys for the next queued row.
			assert.deepEqual(p.frameBytes.slice(before), []);
			assert.ok(
				p.commands.some((command) => command.type === "engine_custom_scroll"),
				"the host told the engine of the move",
			);
		} finally {
			p.dispose();
		}
	});
});
