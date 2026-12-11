import assert from "node:assert/strict";
import {
	type Component,
	resetCapabilitiesCache,
	runAsHintActivation,
	setCapabilities,
	type TUI,
} from "@bastani/atomic-tui";
import { afterEach, beforeAll, describe, test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.ts";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { EngineCustomUiService } from "../../packages/coding-agent/src/modes/interactive-engine/engine-custom-ui.ts";
import {
	type HostViewportSpec,
	type HostViewportState,
	SELECTED_ROW_PREFIX,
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
import { sleep } from "../helpers/runtime.js";

// A list the engine draws whole and the host scrolls itself (#7111): keys that move the cursor or the rows shown are the
// host's, keys that act go to the engine with the item the host shows under the cursor.

beforeAll(() => {
	initTheme("dark");
});

afterEach(() => {
	resetCapabilitiesCache();
});

const DOWN = "\x1b[B";
const PAGE_DOWN = "\x1b[6~";
const ENTER = "\r";
const ESC = "\x1b";
const UP = "\x1b[A";
/** A key held down and let go, as a terminal reports it under the kitty keyboard protocol with event types. */
const KITTY_UP_RELEASE = "\x1b[1;1:3A";
const KITTY_DOWN_REPEAT = "\x1b[1;1:2B";
const KITTY_DOWN_RELEASE = "\x1b[1;1:3B";

interface Item {
	readonly key: string;
	readonly text: string;
}

/** The engine's list: a title, its items (each drawn selected too), and a hint. */
class ListComponent {
	items: Item[] = [];
	/** False once the component scrolls its rows itself again: hostViewport() then answers nothing. */
	hostScrolls = true;
	/** Whether the component takes a key's release, as a component that tracks keys held down does. */
	wantsKeyRelease = false;
	spec: HostViewportSpec = {
		head: 1,
		foot: 1,
		height: 10,
		keys: { cursorUp: ["up"], cursorDown: ["down"], pageDown: ["pageDown"] },
	};
	/** What the host told of its viewport, in order. */
	readonly told: HostViewportState[] = [];
	/** Keys the component handled, with the item the host had under the cursor when each was typed. */
	readonly handled: { data: string; cursor: string | undefined }[] = [];
	readonly clicks: { y: number; key: string | undefined }[] = [];

	private rows(): { text: string; key: string }[] {
		return [
			{ text: "title", key: "" },
			...this.items.flatMap((item) => [
				{ text: item.text, key: item.key },
				{ text: `> ${item.text}`, key: `${SELECTED_ROW_PREFIX}${item.key}` },
			]),
			{ text: "hint", key: "" },
		];
	}
	render(): string[] {
		return this.rows().map((row) => row.text);
	}
	paintedRowKey(row: number): string | undefined {
		return this.rows()[row]?.key;
	}
	hostViewport(): HostViewportSpec | undefined {
		return this.hostScrolls ? this.spec : undefined;
	}
	onHostViewport(state: HostViewportState): void {
		this.told.push(state);
	}
	handleInput(data: string): boolean {
		this.handled.push({ data, cursor: this.told.at(-1)?.cursorKey });
		return true;
	}
	handleMouse(event: { y: number }) {
		this.clicks.push({ y: event.y, key: this.paintedRowKey(event.y) });
		return { handled: true };
	}
	invalidate(): void {}
}

const items = (count: number, from = 0): Item[] =>
	Array.from({ length: count }, (_, index) => ({ key: `i${from + index}`, text: `item ${from + index}` }));

/** The host's side of the component, as the host's screen uses it. */
interface HostView {
	render(width: number): string[];
	handleInput(data: string): Promise<boolean | undefined>;
	handleMouse: NonNullable<Component["handleMouse"]>;
}

interface Pipe {
	readonly list: ListComponent;
	readonly commands: InteractiveEngineCommand[];
	host(): HostView;
	engine(): TUI;
	/** Hold the host's commands until released, as an engine busy with other work does. */
	holdCommands(hold: boolean): void;
	/** Let the engine take the held commands up to and including the first that `last` picks; the rest stay held. */
	releaseThrough(last: (command: InteractiveEngineCommand) => boolean): void;
	dispose(): void;
}

async function pipe(list = new ListComponent(), as: "custom" | "widget" = "custom"): Promise<Pipe> {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	const listeners: Array<(message: InteractiveEngineMessage) => void> = [];
	const commands: InteractiveEngineCommand[] = [];
	let holding = false;
	const held: InteractiveEngineCommand[] = [];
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
			if (holding) held.push(command);
			else service.handleLine(serializeInteractiveEngineFrame(command));
		},
	};
	let hostComponent: Component | undefined;
	const ui: RemoteComponentUI = {
		custom: <T>(factory: Parameters<RemoteComponentUI["custom"]>[0]) => {
			const tui = {
				terminal: { rows: 40, columns: 100, colorDepth: 24 },
				requestRender() {},
				requestImmediateRender() {},
			} as unknown as TUI;
			hostComponent = factory(tui, {} as never, {} as never, () => {}) as Component;
			return new Promise<T>(() => {});
		},
		requestRender: () => {},
		setWidget: ((_key: string, factory: unknown) => {
			if (typeof factory !== "function") return;
			const tui = {
				terminal: { rows: 40, columns: 100, colorDepth: 24 },
				requestRender() {},
				requestImmediateRender() {},
			} as unknown as TUI;
			hostComponent = (factory as (tui: TUI, theme: unknown) => Component)(tui, {});
		}) as RemoteComponentUI["setWidget"],
		onWidgetRelease: () => () => {},
	};
	const controller = new RemoteComponentController(runtime, ui, {
		isFullscreen: () => false,
		onRendererReplaced: () => () => {},
	});
	let engineTui: TUI | undefined;
	if (as === "widget")
		service.setWidget("list", (tui: TUI) => {
			engineTui = tui;
			return list as unknown as Component;
		});
	else
		void service.custom((tui: TUI) => {
			engineTui = tui;
			return list as unknown as Component;
		});
	for (let attempt = 0; attempt < 200 && hostComponent === undefined; attempt++) await sleep(5);
	assert.ok(hostComponent && engineTui, "the component opened on both sides");
	return {
		list,
		commands,
		host: () => hostComponent as unknown as HostView,
		engine: () => engineTui!,
		holdCommands: (hold) => {
			holding = hold;
			if (!hold) for (const command of held.splice(0)) service.handleLine(serializeInteractiveEngineFrame(command));
		},
		releaseThrough: (last) => {
			const at = held.findIndex(last);
			assert.ok(at >= 0, "the command is held");
			for (const command of held.splice(0, at + 1)) service.handleLine(serializeInteractiveEngineFrame(command));
		},
		dispose: () => {
			controller.dispose();
			service.dispose();
		},
	};
}

/** What the host paints now, once it has the frames it asked for. */
function painted(p: Pipe): string[] {
	p.host().render(100);
	return p.host().render(100);
}

const sent = (p: Pipe, type: InteractiveEngineCommand["type"]) => p.commands.filter((c) => c.type === type);

describe("a viewport the host owns", () => {
	test("shows the rows that fit, with the cursor's item drawn selected", async () => {
		const list = new ListComponent();
		list.items = items(30);
		const p = await pipe(list);
		try {
			assert.deepEqual(painted(p), [
				"title",
				"> item 0",
				"item 1",
				"item 2",
				"item 3",
				"item 4",
				"item 5",
				"item 6",
				"item 7",
				"hint",
			]);
		} finally {
			p.dispose();
		}
	});

	test("moves the cursor and the rows shown with no message to the engine before it repaints", async () => {
		const list = new ListComponent();
		list.items = items(30);
		const p = await pipe(list);
		try {
			painted(p);
			const before = p.commands.length;
			for (let press = 0; press < 9; press++) assert.equal(await p.host().handleInput(DOWN), true);
			assert.equal(sent(p, "engine_custom_input").length, 0, "no key went to the engine");
			assert.deepEqual(p.host().render(100), [
				"title",
				"item 2",
				"item 3",
				"item 4",
				"item 5",
				"item 6",
				"item 7",
				"item 8",
				"> item 9",
				"hint",
			]);
			// The engine hears where the host is, after the repaint, once per paint.
			const told = p.commands.slice(before).filter((c) => c.type === "engine_custom_scroll");
			assert.ok(told.length >= 1 && told.length <= 10);
			assert.equal(list.told.at(-1)?.cursorKey, "i9");
			assert.equal(list.told.at(-1)?.topKey, "i2");
		} finally {
			p.dispose();
		}
	});

	test("a key's release goes where its press or a repeat went: to a component that takes releases, or nowhere (#8149)", async () => {
		const list = new ListComponent();
		list.wantsKeyRelease = true;
		list.items = items(3);
		const p = await pipe(list);
		try {
			painted(p);
			// ↑ on the first item is the component's: the host holds nothing above it. Its release follows it there.
			await p.host().handleInput(UP);
			await p.host().handleInput(KITTY_UP_RELEASE);
			// ↓ is the host's move, and its release moves nothing more.
			await p.host().handleInput(DOWN);
			await p.host().handleInput(KITTY_DOWN_RELEASE);
			assert.match(painted(p).join("\n"), /> item 1/);
			// ↓ held down on to the last item: the repeat there is the component's, and so is the release.
			await p.host().handleInput(DOWN);
			await p.host().handleInput(KITTY_DOWN_REPEAT);
			await p.host().handleInput(KITTY_DOWN_RELEASE);
			assert.match(painted(p).join("\n"), /> item 2/);
			assert.deepEqual(
				list.handled.map((key) => key.data),
				[UP, KITTY_UP_RELEASE, KITTY_DOWN_REPEAT, KITTY_DOWN_RELEASE],
			);
		} finally {
			p.dispose();
		}
	});

	test("a key the host does not answer goes to the engine with the item the host shows under the cursor", async () => {
		const list = new ListComponent();
		list.items = items(30);
		const p = await pipe(list);
		try {
			painted(p);
			p.holdCommands(true);
			await p.host().handleInput(DOWN);
			await p.host().handleInput(DOWN);
			// Typed before the host painted the moves (and told the engine of them): the key carries where the cursor is.
			const enter = p.host().handleInput(ENTER);
			p.holdCommands(false);
			assert.equal(await enter, true);
			assert.deepEqual(list.handled, [{ data: ENTER, cursor: "i2" }]);
		} finally {
			p.dispose();
		}
	});

	test("keys typed after a forwarded key wait for its frame and act on what it shows", async () => {
		const list = new ListComponent();
		list.items = items(30);
		const p = await pipe(list);
		try {
			painted(p);
			p.holdCommands(true);
			const enter = p.host().handleInput(ENTER);
			const down = p.host().handleInput(DOWN);
			// The engine has not answered the first key: the second is not taken by the host yet.
			assert.match(p.host().render(100).join("\n"), /> item 0/);
			// The key the engine got opened a filter input: it takes the arrows itself from now on.
			list.spec = { ...list.spec, keys: {} };
			p.holdCommands(false);
			assert.equal(await enter, true);
			assert.equal(await down, true);
			assert.deepEqual(
				list.handled.map((key) => key.data),
				[ENTER, DOWN],
				"the arrow went to the engine, after the key before it",
			);
		} finally {
			p.dispose();
		}
	});

	test("a key that is no move goes to the engine right behind a forwarded key, and a move after it still waits", async () => {
		const list = new ListComponent();
		list.items = items(30);
		const p = await pipe(list);
		try {
			painted(p);
			p.holdCommands(true);
			const enter = p.host().handleInput(ENTER);
			const esc = p.host().handleInput(ESC);
			const down = p.host().handleInput(DOWN);
			// The engine has not answered Enter, which may open a page: Esc goes to the engine now, as it would with no
			// viewport on the host, so it can still cancel that. The arrow may land where Enter leads: it waits.
			const keys = () =>
				sent(p, "engine_custom_input").map((command) =>
					command.type === "engine_custom_input" ? command.data : undefined,
				);
			assert.deepEqual(keys(), [ENTER, ESC]);
			p.holdCommands(false);
			assert.equal(await enter, true);
			assert.equal(await esc, true);
			assert.equal(await down, true);
			assert.deepEqual(keys(), [ENTER, ESC], "the frame still lets the host move the cursor itself");
			assert.match(p.host().render(100).join("\n"), /> item 1/);
		} finally {
			p.dispose();
		}
	});

	test("a key typed after a frame gives the viewport back to the component still waits behind the queued keys", async () => {
		const list = new ListComponent();
		list.items = items(30);
		const p = await pipe(list);
		try {
			painted(p);
			p.holdCommands(true);
			const enter = p.host().handleInput(ENTER);
			const esc = p.host().handleInput(ESC);
			// Waits for Enter's frame: it may land where Enter leads.
			const down = p.host().handleInput(DOWN);
			// Enter opened something the component scrolls itself: its frame gives the viewport back.
			list.hostScrolls = false;
			// The engine takes Enter and the frame request sent with it, not Esc yet.
			let enterSent = false;
			p.releaseThrough((command) => {
				if (command.type === "engine_custom_input" && command.data === ENTER) enterSent = true;
				else if (enterSent && command.type === "engine_custom_render") return true;
				return false;
			});
			assert.equal(await enter, true);
			for (let attempt = 0; attempt < 200 && !/item 29/.test(p.host().render(100).join("\n")); attempt++)
				await sleep(5);
			assert.match(p.host().render(100).join("\n"), /item 29/, "the component draws all its rows again");
			// Esc is still unanswered, and the arrow still waits; a key typed now goes after the arrow.
			const x = p.host().handleInput("x");
			p.holdCommands(false);
			await Promise.all([esc, down, x]);
			assert.deepEqual(
				list.handled.map((key) => key.data),
				[ENTER, ESC, DOWN, "x"],
			);
		} finally {
			p.dispose();
		}
	});

	test("a key a clicked hint sent keeps saying so while it waits behind a forwarded key", async () => {
		const list = new ListComponent();
		list.items = items(30);
		const p = await pipe(list);
		try {
			painted(p);
			p.holdCommands(true);
			const enter = p.host().handleInput(ENTER);
			// The arrow waits for Enter's frame, and the clicked hint's key waits behind it.
			const down = p.host().handleInput(DOWN);
			const help = runAsHintActivation(() => p.host().handleInput("?"));
			assert.equal(sent(p, "engine_custom_input").length, 1, "only Enter has gone to the engine");
			p.holdCommands(false);
			await enter;
			await down;
			await help;
			const sentKeys = sent(p, "engine_custom_input").map((command) =>
				command.type === "engine_custom_input" ? { data: command.data, hint: command.hint === true } : undefined,
			);
			assert.deepEqual(sentKeys, [
				{ data: ENTER, hint: false },
				{ data: "?", hint: true },
			]);
		} finally {
			p.dispose();
		}
	});

	test("keys waiting for a forwarded key's frame are released when the engine does not answer in time", async () => {
		const list = new ListComponent();
		list.items = items(30);
		const p = await pipe(list);
		try {
			painted(p);
			p.holdCommands(true);
			void p.host().handleInput(ENTER);
			const down = p.host().handleInput(DOWN);
			assert.equal(await down, true, "the arrow moved the cursor once the wait ended");
			assert.match(p.host().render(100).join("\n"), /> item 1/);
		} finally {
			p.holdCommands(false);
			p.dispose();
		}
	});

	test("a position the engine asks for is taken, unless it was asked before the engine saw the reader's latest move", async () => {
		const list = new ListComponent();
		list.items = items(30);
		const p = await pipe(list);
		try {
			painted(p);
			list.spec = { ...list.spec, request: { version: 1, cursor: "i5" } };
			p.engine().requestRender();
			p.engine().renderNow?.();
			assert.match(painted(p).join("\n"), /> item 5/);
			// The reader moves while the engine, not yet told, asks for another item.
			p.holdCommands(true);
			await p.host().handleInput(DOWN);
			p.host().render(100);
			list.spec = { ...list.spec, request: { version: 2, cursor: "i20" } };
			p.engine().renderNow?.();
			assert.match(p.host().render(100).join("\n"), /> item 6/, "the reader's move stands");
			p.holdCommands(false);
			p.engine().renderNow?.();
			assert.match(painted(p).join("\n"), /> item 6/, "a request the host passed over stays passed over");
		} finally {
			p.dispose();
		}
	});

	test("a request the component made before the engine heard of the reader's move is dropped, though sent after", async () => {
		const list = new ListComponent();
		list.items = items(30);
		const p = await pipe(list);
		try {
			painted(p);
			// The component asks for item 5, and no frame has carried the request yet.
			list.spec = { ...list.spec, request: { version: 1, cursor: "i5" } };
			// The reader moves, and the host tells the engine before the engine paints again.
			await p.host().handleInput(DOWN);
			p.host().render(100);
			assert.equal(list.told.at(-1)?.cursorKey, "i1");
			p.engine().renderNow?.();
			assert.match(painted(p).join("\n"), /> item 1/, "the reader's move stands");
		} finally {
			p.dispose();
		}
	});

	test("a click reaches the document's row the host showed under the pointer", async () => {
		const list = new ListComponent();
		list.items = items(30);
		const p = await pipe(list);
		try {
			painted(p);
			await p.host().handleInput(PAGE_DOWN);
			const rows = p.host().render(100);
			const at = rows.indexOf("item 9");
			assert.ok(at > 0);
			p.host().handleMouse({
				type: "click",
				button: "left",
				x: 2,
				y: at,
				screenX: 2,
				screenY: at,
				width: 100,
				height: rows.length,
				shift: false,
				alt: false,
				ctrl: false,
				clickCount: 1,
			});
			assert.deepEqual(list.clicks, [{ y: 1 + 9 * 2, key: "i9" }]);
		} finally {
			p.dispose();
		}
	});

	test("keys move the cursor at once while the engine is busy, however many there are", async () => {
		const list = new ListComponent();
		list.items = items(2_000);
		const p = await pipe(list);
		try {
			painted(p);
			p.holdCommands(true);
			const started = performance.now();
			for (let press = 0; press < 500; press++) await p.host().handleInput(DOWN);
			const perKey = (performance.now() - started) / 500;
			assert.match(p.host().render(100).join("\n"), /> item 500/);
			assert.equal(sent(p, "engine_custom_input").length, 0);
			assert.ok(perKey < 5, `${perKey.toFixed(3)} ms per key while the engine answers nothing`);
		} finally {
			p.holdCommands(false);
			p.dispose();
		}
	});

	test("random engine changes, busy spells and keys: the host shows a run of the engine's rows, keys act in order", async () => {
		for (let seed = 1; seed <= 12; seed++) {
			const next = random(seed);
			const list = new ListComponent();
			let serial = 0;
			const fresh = (): Item => ({ key: `n${++serial}`, text: `new ${serial}` });
			list.items = Array.from({ length: 5 + Math.floor(next() * 20) }, fresh);
			const p = await pipe(list);
			try {
				painted(p);
				const typed: string[] = [];
				const answers: Promise<boolean | undefined>[] = [];
				let holding = false;
				for (let step = 0; step < 80; step++) {
					const roll = next();
					if (roll < 0.25) {
						const at = Math.floor(next() * (list.items.length + 1));
						const kind = next();
						if (kind < 0.4) list.items = [...list.items, fresh()];
						else if (kind < 0.7) list.items = [...list.items.slice(0, at), fresh(), ...list.items.slice(at)];
						else if (list.items.length > 1) list.items = list.items.filter((_, index) => index !== at);
						p.engine().renderNow?.();
					} else if (roll < 0.35) {
						holding = !holding;
						p.holdCommands(holding);
					} else {
						const key = [DOWN, DOWN, PAGE_DOWN, ENTER][Math.floor(next() * 4)]!;
						typed.push(key);
						answers.push(p.host().handleInput(key));
					}
					if (holding) continue;
					// the title, one run of the engine's items with the cursor's drawn selected, the hint.
					const shown = painted(p);
					assert.equal(shown[0], "title", `seed ${seed} step ${step}`);
					assert.equal(shown.at(-1), "hint", `seed ${seed} step ${step}`);
					const texts = list.items.map((item) => item.text);
					const body = shown.slice(1, -1).map((line) => line.replace(/^> /, ""));
					const start = texts.indexOf(body[0]!);
					assert.ok(start >= 0 || body.length === 0, `seed ${seed} step ${step}: shows the engine's rows`);
					assert.deepEqual(body, texts.slice(start, start + body.length), `seed ${seed} step ${step}: one run`);
					assert.ok(shown.filter((line) => line.startsWith("> ")).length <= 1, `seed ${seed} step ${step}`);
				}
				p.holdCommands(false);
				await Promise.all(answers);
				// the keys the engine got are the typed keys it was sent, in the order typed, every Enter among them.
				const handled = list.handled.map((key) => key.data);
				let at = 0;
				for (const key of typed) if (handled[at] === key) at++;
				assert.equal(at, handled.length, `seed ${seed}: the engine's keys came in the order typed`);
				assert.equal(
					handled.filter((key) => key === ENTER).length,
					typed.filter((key) => key === ENTER).length,
					`seed ${seed}: every Enter reached the engine`,
				);
				assert.ok(
					list.handled.every((key) => key.data !== ENTER || key.cursor !== undefined),
					`seed ${seed}: each Enter named the item under the cursor`,
				);
			} finally {
				p.holdCommands(false);
				p.dispose();
			}
		}
	});

	test("a widget the engine draws whole is scrolled by the host as well", async () => {
		const list = new ListComponent();
		list.items = items(30);
		const p = await pipe(list, "widget");
		try {
			// Widget frames are drawn on the engine's background lane: they come a turn later.
			p.host().render(100);
			for (let attempt = 0; attempt < 100 && !p.host().render(100).includes("hint"); attempt++) await sleep(5);
			assert.match(p.host().render(100).join("\n"), /> item 0/);
			for (let press = 0; press < 3; press++) assert.equal(await p.host().handleInput(DOWN), true);
			assert.match(p.host().render(100).join("\n"), /> item 3/);
			assert.equal(sent(p, "engine_custom_input").length, 0);
		} finally {
			p.dispose();
		}
	});
});

function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
