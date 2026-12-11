import assert from "node:assert/strict";
import {
	type Component,
	getKeybindings,
	resetCapabilitiesCache,
	setCapabilities,
	setKeybindings,
	stripTerminalSequences,
	type TUI,
	TuiAltScreen,
} from "@bastani/atomic-tui";
import { afterEach, beforeEach, describe, test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.ts";
import type { TaskRecord } from "../../packages/coding-agent/src/core/tasks/contracts.ts";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { EngineCustomUiService } from "../../packages/coding-agent/src/modes/interactive-engine/engine-custom-ui.ts";
import {
	moveHostViewport,
	SELECTED_ROW_PREFIX,
	viewDocument,
} from "../../packages/coding-agent/src/modes/interactive-engine/host-viewport.ts";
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
} from "../../packages/coding-agent/src/modes/interactive-engine/remote-component.ts";
import { showTaskInspector } from "../../packages/coding-agent/src/modes/rpc/task-ui-bridge.ts";
import { RecordingTerminal } from "../../packages/coding-agent/test/helpers/interactive-fullscreen-layout.ts";
import { FakeOwnerTaskStore } from "../helpers/fake-owner-task-store.ts";
import { sleep } from "../helpers/runtime.ts";
import { taskRecord } from "../helpers/task-record.ts";

// The `/tasks` list under an engine whose host scrolls it (#7111): the host moves the cursor with the list's own keys,
// with no round trip to the engine, and what the reader sees is what the list draws by itself.

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const HOME = "\x1b[H";
const END = "\x1b[F";
const ENTER = "\r";
/** Wheel steps as the terminal reports them (SGR mouse), over the list. */
const WHEEL_UP = "\x1b[<64;10;5M";
const WHEEL_DOWN = "\x1b[<65;10;5M";
const LEFT = "\x1b[D";
const ESC = "\x1b";
/**
 * Arrows under the kitty keyboard protocol with event types, which Atomic asks for: a press comes as the legacy
 * sequence or with its event type (1), a key held down repeats (2), and letting it go sends its release (3).
 */
const KITTY_DOWN_PRESS = "\x1b[1;1:1B";
const KITTY_DOWN_REPEAT = "\x1b[1;1:2B";
const KITTY_DOWN_RELEASE = "\x1b[1;1:3B";
const KITTY_UP_RELEASE = "\x1b[1;1:3A";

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
});

const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());
/** Rows as the reader reads them, without the running time, which ticks on its own clock in each list. */
const seen = (lines: readonly string[]) => lines.map((line) => line.replace(/\s+(\d+[hms]\s?)+$/, ""));

async function flush(): Promise<void> {
	for (let turn = 0; turn < 8; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Shells `row-0`…: running ones, with every third one finished, so the list has two groups and both stop labels. */
function shells(count: number): TaskRecord[] {
	return Array.from({ length: count }, (_, index) => {
		const base = taskRecord(`shell-${index}`, "command");
		const shell: TaskRecord = { ...base, title: `echo row-${index}`, launchOrdinal: index, wasBackground: true };
		return index % 3 === 2
			? {
					...shell,
					execution: { kind: "settled", result: { kind: "completed", output: shell.output, exitCode: 0 } },
				}
			: shell;
	});
}

const terminal = () =>
	({
		terminal: { rows: 24, columns: 100, colorDepth: 24 },
		requestRender() {},
		requestImmediateRender() {},
	}) as unknown as TUI;

type HostComponent = Component & { handleInput(data: string): Promise<boolean | undefined> | boolean | undefined };

/** `/tasks` under an engine and the real host side, over an in-memory pipe that can hold either direction. */
async function isolated(store: FakeOwnerTaskStore) {
	const toHost: Array<(message: InteractiveEngineMessage) => void> = [];
	const commands: InteractiveEngineCommand[] = [];
	let holdCommands = false;
	let holdFrames = false;
	const heldCommands: InteractiveEngineCommand[] = [];
	const heldFrames: InteractiveEngineMessage[] = [];
	const service = new EngineCustomUiService((line) => {
		const message = parseInteractiveEngineMessage(line);
		if (!message) return;
		if (holdFrames) heldFrames.push(message);
		else for (const listener of [...toHost]) listener(message);
	}, new KeybindingsManager());
	const runtime: RemoteComponentRuntime = {
		onGenerationEnded: () => () => {},
		onEngineMessage: (listener) => {
			toHost.push(listener);
			return () => toHost.splice(toHost.indexOf(listener), 1);
		},
		sendEngineCommand: (command) => {
			commands.push(command);
			if (holdCommands) heldCommands.push(command);
			else service.handleLine(serializeInteractiveEngineFrame(command));
		},
	};
	const mounts: Array<{ readonly overlay: boolean; readonly component: HostComponent }> = [];
	const ui = {
		requestRender: () => {},
		setWidget: () => {},
		onWidgetRelease: () => () => {},
		custom: (
			factory: (tui: TUI, theme: unknown, keys: unknown, done: (result: unknown) => void) => HostComponent,
			options?: { overlay?: boolean },
		) =>
			new Promise((resolve) => {
				mounts.push({ overlay: options?.overlay === true, component: factory(terminal(), {}, {}, resolve) });
			}),
	} as unknown as RemoteComponentUI;
	const controller = new RemoteComponentController(runtime, ui, {
		isFullscreen: () => false,
		onRendererReplaced: () => () => {},
	});
	const run = showTaskInspector({ custom: (factory, options) => service.custom(factory, options) }, store as never);
	for (let attempt = 0; attempt < 200 && mounts.length === 0; attempt++) await sleep(5);
	assert.equal(mounts.length, 1, "/tasks opened on the host");
	/** The mount the host shows now: the list, or a page it opened in its place. */
	const host = () => mounts.at(-1)!.component;
	/** What the host paints once the frames it asked for, and the engine's answers to its reports, have come. */
	const painted = async () => {
		for (let pass = 0; pass < 3; pass++) {
			host().render(100);
			await flush();
			// The engine paints a component it was told to repaint at its paced frame.
			await sleep(20);
		}
		return plain(host().render(100));
	};
	await painted();
	return {
		mounts,
		commands,
		painted,
		inputs: () => commands.filter((command) => command.type === "engine_custom_input").length,
		/** A key, and the paint the host's screen makes after it (which tells the engine where the host is). */
		key: async (data: string) => {
			await host().handleInput(data);
			host().render(100);
			await flush();
		},
		holdCommands: (hold: boolean) => {
			holdCommands = hold;
			if (!hold)
				for (const command of heldCommands.splice(0)) service.handleLine(serializeInteractiveEngineFrame(command));
		},
		holdFrames: (hold: boolean) => {
			holdFrames = hold;
			if (!hold) for (const message of heldFrames.splice(0)) for (const listener of [...toHost]) listener(message);
		},
		dispose: async () => {
			controller.dispose();
			service.dispose();
			await run;
		},
	};
}

/** `/tasks` drawn in the process that runs it, as the list always draws itself. */
async function inProcess(store: FakeOwnerTaskStore) {
	let component: Component | undefined;
	let finish: (() => void) | undefined;
	const run = showTaskInspector(
		{
			// Each view the inspector shows (the list, a page it opens) is a new mount: the latest one is on screen.
			custom: (factory) =>
				new Promise((resolve) => {
					finish = () => resolve(undefined as never);
					component = factory(terminal(), {} as never, {} as never, resolve) as Component;
				}),
		},
		store as never,
	);
	for (let attempt = 0; attempt < 200 && component === undefined; attempt++) await sleep(5);
	assert.ok(component, "/tasks opened in process");
	return {
		component: () => component!,
		painted: () => plain(component!.render(100)),
		/** A key, and the paint the screen makes after it: the list scrolls from where its last paint was. */
		key: async (data: string) => {
			component!.handleInput?.(data);
			// A key that opens or leaves a page mounts the next view on a later turn.
			await flush();
			component!.render(100);
		},
		dispose: async () => {
			component!.handleInput?.("\x03");
			finish?.();
			await run;
		},
	};
}

/** The row the reader's cursor is on, by its title. */
const cursorRow = (lines: readonly string[]) => lines.find((line) => line.startsWith(" ∀"))?.match(/row-\d+/)?.[0];
/** The rows the list shows, top to bottom, by their titles. */
const listedRows = (lines: readonly string[]) => lines.flatMap((line) => line.match(/row-\d+/)?.[0] ?? []);

/** `component` focused on a screen of its own: each key comes from the terminal, and the screen hands it on. */
function focusedOnScreen(component: Component) {
	const terminal = new RecordingTerminal();
	const screen = new TuiAltScreen(terminal);
	screen.addChild(component);
	screen.setFocus(component);
	screen.start();
	return {
		type: async (data: string) => {
			terminal.input(data);
			await flush();
		},
		stop: () => screen.stop(),
	};
}

function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
}

describe("/tasks list a host scrolls", () => {
	test("the host moves the cursor down the list, by key and by wheel, with nothing sent to the engine while it is busy", async () => {
		const tasks = await isolated(new FakeOwnerTaskStore(shells(30)));
		try {
			const first = cursorRow(await tasks.painted());
			assert.ok(first, "the list opens with a row under the cursor");
			const seen = [first];
			tasks.holdCommands(true);
			for (let press = 0; press < 20; press++) {
				await tasks.key(press % 4 === 3 ? WHEEL_DOWN : DOWN);
				seen.push(cursorRow(plain(tasks.mounts[0]!.component.render(100)))!);
			}
			assert.equal(tasks.inputs(), 0, "no key reached the engine");
			assert.equal(new Set(seen).size, 21, `each Down and wheel step moved to another row: ${seen.join(" ")}`);
			tasks.holdCommands(false);
		} finally {
			await tasks.dispose();
		}
	});

	/** Keys the terminal sends, and the row of the list (from the top) the cursor is on after them. */
	const pressesAndReleases: ReadonlyArray<{ readonly keys: readonly string[]; readonly row: number }> = [
		{ keys: [DOWN], row: 1 },
		{ keys: [DOWN, KITTY_DOWN_RELEASE], row: 2 },
		{ keys: [KITTY_DOWN_PRESS, KITTY_DOWN_RELEASE], row: 3 },
		{ keys: [DOWN, KITTY_DOWN_REPEAT, KITTY_DOWN_REPEAT, KITTY_DOWN_RELEASE], row: 6 },
		{ keys: [UP, KITTY_UP_RELEASE], row: 5 },
	];

	test("a key moves the cursor once for its press and once for each repeat, never for its release, in process (#8149)", async () => {
		const local = await inProcess(new FakeOwnerTaskStore(shells(30)));
		const screen = focusedOnScreen(local.component());
		try {
			const rows = listedRows(local.painted());
			assert.equal(cursorRow(local.painted()), rows[0], "the list opens on its first row");
			for (const { keys, row } of pressesAndReleases) {
				for (const key of keys) await screen.type(key);
				assert.equal(cursorRow(local.painted()), rows[row], `after ${JSON.stringify(keys)}`);
			}
		} finally {
			screen.stop();
			await local.dispose();
		}
	});

	test("a key moves the host's cursor once for its press and once for each repeat, never for its release, with the engine busy (#8149)", async () => {
		const tasks = await isolated(new FakeOwnerTaskStore(shells(30)));
		const list = tasks.mounts[0]!.component;
		const screen = focusedOnScreen(list);
		try {
			const opened = await tasks.painted();
			const rows = listedRows(opened);
			assert.equal(cursorRow(opened), rows[0], "the list opens on its first row");
			// The host makes these moves itself: none waits for the engine, which answers nothing now.
			tasks.holdCommands(true);
			for (const { keys, row } of pressesAndReleases) {
				for (const key of keys) await screen.type(key);
				assert.equal(cursorRow(plain(list.render(100))), rows[row], `after ${JSON.stringify(keys)}`);
			}
			assert.equal(tasks.inputs(), 0, "no key or release went to the engine");
			tasks.holdCommands(false);
			assert.equal(cursorRow(await tasks.painted()), rows[5], "and the engine's list agrees");
		} finally {
			screen.stop();
			await tasks.dispose();
		}
	});

	for (const [entries, seed] of [
		[30, 7],
		[600, 11],
	] as const) {
		test(`keys land where the list's own keys land, and the reader sees what it draws (${entries} shells)`, async () => {
			const records = shells(entries);
			const tasks = await isolated(new FakeOwnerTaskStore(records));
			const local = await inProcess(new FakeOwnerTaskStore(records));
			const random = seeded(seed);
			const keys = [
				UP,
				DOWN,
				DOWN,
				DOWN,
				PAGE_UP,
				PAGE_DOWN,
				PAGE_DOWN,
				HOME,
				END,
				WHEEL_UP,
				WHEEL_DOWN,
				WHEEL_DOWN,
			];
			try {
				assert.deepEqual(seen(await tasks.painted()), seen(local.painted()), "the list opens the same");
				for (let press = 0; press < 80; press++) {
					const key = keys[Math.floor(random() * keys.length)]!;
					await tasks.key(key);
					await local.key(key);
					assert.deepEqual(
						seen(await tasks.painted()),
						seen(local.painted()),
						`after key ${press} (${JSON.stringify(key)})`,
					);
				}
			} finally {
				await tasks.dispose();
				await local.dispose();
			}
		});
	}

	test("back from a shell it opened, the list shows the rows and the cursor it showed before", async () => {
		const records = shells(40);
		const tasks = await isolated(new FakeOwnerTaskStore(records));
		const local = await inProcess(new FakeOwnerTaskStore(records));
		try {
			// Scrolled down, then back up a few rows: the cursor is near the top of the rows shown.
			for (const key of [DOWN, DOWN, PAGE_DOWN, DOWN, UP, UP, UP, UP, UP]) {
				await tasks.key(key);
				await local.key(key);
			}
			const before = seen(await tasks.painted());
			assert.deepEqual(before, seen(local.painted()));
			await tasks.key(ENTER);
			await local.key(ENTER);
			for (let attempt = 0; attempt < 100 && tasks.mounts.length < 2; attempt++) await sleep(5);
			assert.equal(tasks.mounts.length, 2, "Enter opened the shell's output");
			await tasks.key(LEFT);
			await local.key(LEFT);
			for (let attempt = 0; attempt < 100 && tasks.mounts.length < 3; attempt++) await sleep(5);
			assert.equal(tasks.mounts.length, 3, "← went back to the list");
			assert.deepEqual(seen(await tasks.painted()), before);
			assert.deepEqual(seen(local.painted()), before);
			await tasks.key(DOWN);
			await local.key(DOWN);
			assert.deepEqual(seen(await tasks.painted()), seen(local.painted()), "and moves on from there");
		} finally {
			await tasks.dispose();
			await local.dispose();
		}
	});

	test("a long list's window follows the cursor, so held keys never wait for the engine", async () => {
		const tasks = await isolated(new FakeOwnerTaskStore(shells(600)));
		try {
			// A key held down repeats about every 30 ms; the engine moves the window between repeats.
			for (let press = 0; press < 120; press++) {
				await tasks.key(DOWN);
				await sleep(30);
			}
			assert.equal(tasks.inputs(), 0, "every Down was the host's");
			// Racing past the window's edge, faster than the engine moves it, still lands on the next row. The Downs come in
			// one turn, as keys that arrive together do: one turn per Down would let the engine's paced paint (16 ms) move
			// the window between them whenever the machine is slow, and no Down would reach the edge.
			const before = tasks.commands.length;
			const list = tasks.mounts.at(-1)!.component;
			const presses = Array.from({ length: 60 }, () => list.handleInput(DOWN));
			await Promise.all(presses);
			assert.ok(tasks.inputs() >= 1, "a Down past the window's edge went to the engine");
			assert.ok(tasks.commands.length > before);
		} finally {
			await tasks.dispose();
		}
	});

	test("PgDn moves ten rows, as the list's own PgDn does", async () => {
		const tasks = await isolated(new FakeOwnerTaskStore(shells(30)));
		const local = await inProcess(new FakeOwnerTaskStore(shells(30)));
		try {
			await tasks.key(PAGE_DOWN);
			await local.key(PAGE_DOWN);
			const shown = cursorRow(await tasks.painted());
			assert.equal(shown, cursorRow(local.painted()));
			assert.equal(tasks.inputs(), 0, "PgDn inside the list stays on the host");
		} finally {
			await tasks.dispose();
			await local.dispose();
		}
	});

	test("a move clears a stop waiting for its second press, as the list's own moves do", async () => {
		const tasks = await isolated(new FakeOwnerTaskStore(shells(5)));
		try {
			await tasks.key("x");
			assert.match((await tasks.painted()).join("\n"), /Press x again/);
			await tasks.key(DOWN);
			assert.equal(tasks.inputs(), 1, "only x went to the engine");
			assert.doesNotMatch((await tasks.painted()).join("\n"), /Press x again/);
		} finally {
			await tasks.dispose();
		}
	});

	test("Esc right after Enter goes to the engine right behind it, before Enter's answer comes back", async () => {
		const tasks = await isolated(new FakeOwnerTaskStore(shells(5)));
		try {
			// The engine has not answered Enter (it opens a page) when Esc comes: Esc must not wait for that answer, or it
			// would land after the page opened instead of cancelling it.
			tasks.holdFrames(true);
			const keys = tasks.mounts[0]!.component;
			void keys.handleInput(ENTER);
			void keys.handleInput(ESC);
			// A move behind them still waits for Enter's answer: it may land where Enter leads.
			void keys.handleInput(DOWN);
			await flush();
			const sent = tasks.commands.flatMap((command) =>
				command.type === "engine_custom_input" ? [command.data] : [],
			);
			assert.deepEqual(sent, [ENTER, ESC]);
			tasks.holdFrames(false);
		} finally {
			await tasks.dispose();
		}
	});

	test("Enter on a row the engine no longer lists opens nothing, and the cursor goes to the engine's row", async () => {
		const records = shells(6);
		const store = new FakeOwnerTaskStore(records);
		const tasks = await isolated(store);
		try {
			await tasks.key(DOWN);
			await tasks.key(DOWN);
			const gone = cursorRow(await tasks.painted());
			assert.ok(gone);
			// The engine drops that row and draws its list without it, while that frame is still on the way: the reader
			// still sees the row.
			tasks.holdFrames(true);
			store.set(records.filter((record) => record.title !== `echo ${gone}`));
			await sleep(30);
			await tasks.key(ENTER);
			tasks.holdFrames(false);
			const after = await tasks.painted();
			assert.equal(tasks.mounts.length, 1, "nothing opened");
			const now = cursorRow(after);
			assert.ok(now !== undefined && now !== gone, `the cursor left the removed row: ${now}`);
			await tasks.key(ENTER);
			for (let attempt = 0; attempt < 100 && tasks.mounts.length < 2; attempt++) await sleep(5);
			assert.equal(tasks.mounts.length, 2, "Enter on the row now shown opens it");
			assert.match(plain(tasks.mounts[1]!.component.render(100)).join("\n"), new RegExp(`echo ${now}\\b`));
		} finally {
			await tasks.dispose();
		}
	});
});

describe("cursor pages of a set number of items", () => {
	// Ten selectable items with a title between the fifth and the sixth.
	function list() {
		const lines = ["head"];
		const rowKeys = [""];
		for (let item = 0; item < 10; item++) {
			if (item === 5) {
				lines.push("title");
				rowKeys.push("title");
			}
			lines.push(`row ${item}`, `> row ${item}`);
			rowKeys.push(`i${item}`, `${SELECTED_ROW_PREFIX}i${item}`);
		}
		lines.push("hint");
		rowKeys.push("");
		return viewDocument(lines, rowKeys, { head: 1, foot: 1 });
	}
	const at = (cursor: string) => ({ top: 0, end: false, cursor });

	test("moves that many items, whatever rows lie between, and stops at the first or last", () => {
		const page = { cursorPage: 3 };
		assert.equal(moveHostViewport(list(), at("i4"), 8, "cursorPageDown", page)?.cursor, "i7");
		assert.equal(moveHostViewport(list(), at("i8"), 8, "cursorPageDown", page)?.cursor, "i9");
		assert.equal(moveHostViewport(list(), at("i9"), 8, "cursorPageDown", page)?.cursor, "i9");
		assert.equal(moveHostViewport(list(), at("i6"), 8, "cursorPageUp", page)?.cursor, "i3");
		assert.equal(moveHostViewport(list(), at("i1"), 8, "cursorPageUp", page)?.cursor, "i0");
	});

	test("a page past the items held goes to the engine when the component has more there", () => {
		assert.equal(moveHostViewport(list(), at("i8"), 8, "cursorPageDown", { cursorPage: 3, after: true }), undefined);
		assert.equal(moveHostViewport(list(), at("i1"), 8, "cursorPageUp", { cursorPage: 3, before: true }), undefined);
		assert.equal(
			moveHostViewport(list(), at("i5"), 8, "cursorPageDown", { cursorPage: 3, after: true })?.cursor,
			"i8",
		);
	});
});
