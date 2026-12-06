import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { type Component, setCapabilities, type TUI } from "@bastani/atomic-tui";
import { describe, test } from "vitest";
import { heldPrompts } from "../../packages/coding-agent/src/core/extensions/held-prompts.ts";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.ts";
import type { TaskId } from "../../packages/coding-agent/src/core/tasks/contracts.ts";
import type {
	TaskTranscriptView,
	TaskViewResult,
	TaskViewSource,
} from "../../packages/coding-agent/src/core/tasks/task-view-source.ts";
import { AgentTranscriptView } from "../../packages/coding-agent/src/modes/interactive/agent-view/local-port.ts";
import { RemoteAgentTranscript } from "../../packages/coding-agent/src/modes/interactive/agent-view/remote-port.ts";
import { ScrollableComponentViewport } from "../../packages/coding-agent/src/modes/interactive/components/chat-transcript.ts";
import { TaskAgentTranscriptPage } from "../../packages/coding-agent/src/modes/interactive/components/task-transcript-page.ts";
import { USER_PROMPT_ZONE_START } from "../../packages/coding-agent/src/modes/interactive/components/user-message.ts";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { EngineCustomUiService } from "../../packages/coding-agent/src/modes/interactive-engine/engine-custom-ui.ts";
import {
	HeldViewport,
	type HostViewportFrame,
	markRowKey,
	moveHostViewport,
	pinnedRowKey,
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
	remoteTranscriptMount,
} from "../../packages/coding-agent/src/modes/interactive-engine/remote-component.ts";
import { taskTranscriptEnvironment, transcriptOnlySource } from "../helpers/task-transcript-environment.ts";

// A subagent's chat that the host scrolls (#7111): the engine sends every row, and the host must draw, from its own
// position, exactly what the chat's own viewport draws there: the rows, a prompt pinned above the top, the jump to
// the latest row, and the scrollbar.

/** A seeded generator (mulberry32), so a failing case names its seed. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
}

/** A stack of rows: plain rows, and prompts whose text is on their first row, a row later, or missing. */
function stack(next: () => number): string[] {
	const rows: string[] = [];
	const count = Math.floor(next() * 50);
	for (let row = 0; rows.length < count; row++) {
		const roll = next();
		if (roll < 0.08) rows.push(`${USER_PROMPT_ZONE_START}prompt ${row}`);
		else if (roll < 0.14) rows.push(`${USER_PROMPT_ZONE_START}`, `  asked ${row}`);
		else if (roll < 0.16) rows.push(`${USER_PROMPT_ZONE_START}`);
		else rows.push(next() < 0.2 ? "" : `row ${row}`);
	}
	return rows;
}

const WIDTH = 30;

function viewport(rows: readonly string[], scrollbar: "always" | "auto" | "hidden", now: () => number) {
	const view = new ScrollableComponentViewport(undefined, {
		scrollbar: () => scrollbar,
		followIndicator: { render: () => ["JUMP"] },
		pinnedPrompt: (text) => `PIN ${text.trim()}`,
		now,
	});
	view.setComponents([{ render: () => [...rows], invalidate() {} }]);
	return view;
}

/** What the chat's own viewport draws `height` rows tall, `fromBottom` rows above its end. */
function drawnByEngine(
	rows: readonly string[],
	height: number,
	fromBottom: number,
	scrollbar: "always" | "auto" | "hidden",
) {
	const view = viewport(rows, scrollbar, () => 5_000);
	view.setVisibleRows(height);
	view.render(WIDTH);
	view.scrollToBottom();
	view.scrollBy(-fromBottom);
	return { lines: view.render(WIDTH), top: view.firstVisibleRow()! };
}

/** What the host draws from every row the engine sends, at the same top row, as a transcript's frame is built. */
function drawnByHost(
	rows: readonly string[],
	height: number,
	top: number,
	following: boolean,
	scrollbar: "always" | "auto" | "hidden",
) {
	const view = viewport(rows, scrollbar, () => 5_000);
	view.setVisibleRows(height);
	view.setHostOwned(true);
	const body = view.render(WIDTH);
	const decorations = view.decorationsForHost();
	const keys = body.map((_, row) => `k${row}`);
	const lines = [
		...body,
		...decorations.pins.map((pin) => pin.line),
		...decorations.marks.map(() => ""),
		...decorations.away,
	];
	const rowKeys = [
		...keys,
		...decorations.pins.map((pin) => pinnedRowKey(keys[pin.row]!, pin.offset)),
		...decorations.marks.map((row) => markRowKey(keys[row]!)),
		...decorations.away.map(() => ""),
	];
	const spec: HostViewportFrame = {
		head: 0,
		foot: 0,
		away: decorations.away.length,
		fill: true,
		follow: true,
		keys: {},
		...(decorations.scrollbar ? { scrollbar: decorations.scrollbar } : {}),
		request: following ? { version: 1, seen: 0, end: true } : { version: 1, seen: 0, top: keys[top]! },
	};
	const held = new HeldViewport(() => 5_000);
	held.frame(lines, rowKeys, spec, height);
	return { lines: held.paint(height, WIDTH).lines, held };
}

const trimmed = (lines: readonly string[]) => lines.map((line) => line.trimEnd());

describe("a subagent chat the host scrolls", () => {
	test("the previous and next prompt keys stop where the chat's own viewport stops, for any rows and position", () => {
		let moved = 0;
		for (let seed = 1; seed <= 300; seed++) {
			const next = random(seed);
			const rows = stack(next).map((row) =>
				// Replies start a message too: a mark the prompt keys stop at that pins nothing.
				row.startsWith("row") && next() < 0.1 ? `\x1b]133;A\x07${row}` : row,
			);
			const height = 3 + Math.floor(next() * 10);
			const fromBottom = Math.floor(next() * (rows.length + 2));
			for (const [key, move] of [
				["\x1b[1;5A", "previousMark"],
				["\x1b[1;5B", "nextMark"],
			] as const) {
				const before = drawnByEngine(rows, height, fromBottom, "hidden");
				const view = viewport(rows, "hidden", () => 5_000);
				view.setVisibleRows(height);
				view.render(WIDTH);
				view.scrollToBottom();
				view.scrollBy(-fromBottom);
				view.render(WIDTH);
				view.handleInput(key);
				const engine = view.render(WIDTH);
				const following = before.top >= Math.max(0, rows.length - height);
				const { held } = drawnByHost(rows, height, before.top, following, "hidden");
				assert.equal(held.move(move, height), true, "the host makes the move");
				assert.deepEqual(
					trimmed(held.paint(height, WIDTH).lines),
					trimmed(engine),
					`seed ${seed}, ${rows.length} rows, height ${height}, top ${before.top}, ${move}`,
				);
				if (view.firstVisibleRow() !== before.top) moved++;
			}
		}
		assert.ok(moved >= 150, `${moved} moves went somewhere`);
	});

	test("the host draws what the chat's own viewport draws at the same row, for any rows, height and position", () => {
		let cases = 0;
		let pinned = 0;
		let away = 0;
		let barred = 0;
		for (let seed = 1; seed <= 300; seed++) {
			const next = random(seed);
			const rows = stack(next);
			const height = 1 + Math.floor(next() * 12);
			const fromBottom = Math.floor(next() * (rows.length + 2));
			for (const scrollbar of ["hidden", "always"] as const) {
				const engine = drawnByEngine(rows, height, fromBottom, scrollbar);
				const following = engine.top >= Math.max(0, rows.length - height);
				const host = drawnByHost(rows, height, engine.top, following, scrollbar).lines;
				assert.deepEqual(
					trimmed(host),
					trimmed(engine.lines),
					`seed ${seed}, ${rows.length} rows, height ${height}, top ${engine.top}, scrollbar ${scrollbar}`,
				);
				cases++;
				if (engine.lines.some((line) => line.startsWith("PIN"))) pinned++;
				if (engine.lines.some((line) => line.startsWith("JUMP"))) away++;
				if (engine.lines.some((line) => line.includes("┃"))) barred++;
			}
		}
		// The cases cover each thing the viewport draws over its rows.
		assert.ok(cases >= 600 && pinned >= 50 && away >= 150 && barred >= 150, `${pinned} ${away} ${barred}`);
	});
});

// The same chat between a real engine and host: the page draws in the engine, the host shows it in its transcript area.

const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const CTRL_END = "\x1b[1;5F";
const CTRL_HOME = "\x1b[1;5H";
const PREVIOUS_PROMPT = "\x1b[1;5A";
const WHEEL_UP = "\x1b[<64;5;3M";
const ALT_WHEEL_UP = "\x1b[<72;5;3M";
const TASK = "task-1" as TaskId;
const ROWS = 20;
const COLUMNS = 80;

const flush = async () => {
	for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

const messages = (from: number, to: number) =>
	Array.from({ length: to - from }, (_, i) => ({ role: "user" as const, content: `M-${from + i}`, timestamp: i }));

interface ChatPipe {
	readonly page: TaskAgentTranscriptPage;
	readonly commands: InteractiveEngineCommand[];
	/** The host's transcript area, `ROWS` tall. */
	paint(): string[];
	key(data: string): Promise<void>;
	/** Let the engine finish what it started (reads, repaints) and send its frames. */
	settle(): Promise<void>;
	/** Hold the host's reports of where its reader is, as a slow link would; turning it off sends the held ones. */
	holdReports(held: boolean): void;
	dispose(): void;
}

/** A chat whose wheel moves a fixed 3 rows a step, so both sides scroll the same rows. */
const fixedWheel = { getChatRenderSettings: () => ({ fullscreenWheelScrollLines: 3 }) };

async function chatPipe(source: TaskViewSource): Promise<ChatPipe> {
	initTheme("dark");
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	const listeners: Array<(message: InteractiveEngineMessage) => void> = [];
	const commands: InteractiveEngineCommand[] = [];
	let heldReports: InteractiveEngineCommand[] | undefined;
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
			if (heldReports !== undefined && command.type === "engine_custom_scroll") heldReports.push(command);
			else service.handleLine(serializeInteractiveEngineFrame(command));
		},
	};
	const ui: RemoteComponentUI = {
		custom: () => new Promise(() => {}),
		requestRender: () => {},
		setWidget: () => {},
		onWidgetRelease: () => () => {},
	};
	const controller = new RemoteComponentController(runtime, ui, {
		isFullscreen: () => false,
		onRendererReplaced: () => () => {},
	});
	let engineTui: TUI | undefined;
	const env = taskTranscriptEnvironment({ keybindings: new KeybindingsManager(), ...fixedWheel });
	const page = new TaskAgentTranscriptPage(source, TASK, env, () => engineTui?.requestRender(), undefined, {
		keptTasks: "openWaited",
		hostScroll: true,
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
	const paint = () => {
		transcript.renderSized(COLUMNS, ROWS);
		return transcript.renderSized(COLUMNS, ROWS).map((line) => stripVTControlCharacters(line).trimEnd());
	};
	// The engine paces its repaints: a test paints what it asked for once the work behind it is done.
	const settle = async () => {
		await flush();
		mounted.paintPendingFrame();
		await flush();
	};
	paint();
	await settle();
	return {
		page,
		commands,
		paint: () => paint(),
		// The host paints after a key it answers, and tells the engine where its reader is then.
		key: async (data) => {
			transcript.handleViewKey(data);
			paint();
			await settle();
		},
		settle,
		holdReports: (held) => {
			const reports = heldReports ?? [];
			heldReports = held ? reports : undefined;
			if (!held) for (const report of reports) service.handleLine(serializeInteractiveEngineFrame(report));
		},
		dispose: () => {
			mounted.close();
			controller.dispose();
			service.dispose();
			page.dispose();
		},
	};
}

/** What the same chat draws when the engine scrolls it, after the same keys. */
async function drawnByEngineAfter(source: TaskViewSource, keys: readonly string[]): Promise<string[]> {
	const page = new TaskAgentTranscriptPage(
		source,
		TASK,
		taskTranscriptEnvironment({ keybindings: new KeybindingsManager(), ...fixedWheel }),
		() => {},
		undefined,
		{ keptTasks: "openWaited" },
	);
	try {
		await page.load();
		page.renderView(COLUMNS, ROWS);
		for (const key of keys) {
			page.handleViewKey(key);
			page.renderView(COLUMNS, ROWS);
		}
		await flush();
		return page.renderView(COLUMNS, ROWS).map((line) => stripVTControlCharacters(line).trimEnd());
	} finally {
		page.dispose();
	}
}

const sentKeys = (p: ChatPipe) => p.commands.filter((command) => command.type === "engine_custom_input");

describe("a subagent chat the host scrolls, between the engine and the host", () => {
	test("page keys are answered on the host, and it shows what the engine would show after the same keys", async () => {
		const source = transcriptOnlySource({
			readTaskTranscript: () => ({ ok: true, value: { messages: messages(0, 200) } }),
			followTaskTranscript: () => undefined,
		});
		const p = await chatPipe(source);
		try {
			assert.deepEqual(p.paint(), await drawnByEngineAfter(source, []), "it opens at the end");
			const keys = [PAGE_UP, PAGE_UP, PAGE_UP, PAGE_DOWN];
			for (const key of keys) await p.key(key);
			assert.equal(sentKeys(p).length, 0, "no key went to the engine");
			assert.deepEqual(p.paint(), await drawnByEngineAfter(source, keys));
			await p.key(CTRL_END);
			assert.equal(sentKeys(p).length, 0);
			assert.deepEqual(p.paint(), await drawnByEngineAfter(source, []));
		} finally {
			p.dispose();
		}
	});

	test("a re-read transcript waits for the reader, and is read again once the host's reader reaches the end", async () => {
		let reads = 0;
		let count = 60;
		const source = transcriptOnlySource({
			readTaskTranscript: () => {
				reads++;
				return { ok: true, value: { messages: messages(0, count) } };
			},
			followTaskTranscript: () => ({
				session: { getSessionId: () => "kept", getEntries: () => [] },
				historyOnly: true,
			}),
		});
		const p = await chatPipe(source);
		try {
			await p.key(PAGE_UP);
			count = 61;
			p.page.refresh();
			await p.settle();
			const before = reads;
			await p.key(PAGE_UP);
			assert.equal(reads, before, "a reader above the end reads nothing");
			await p.key(CTRL_END);
			await p.settle();
			assert.equal(reads, before + 1, "the host's move to the end reads the transcript again");

			assert.equal(sentKeys(p).length, 0, "every key was the host's");
			assert.match(p.paint().join("\n"), /M-60/);
		} finally {
			p.dispose();
		}
	});

	test("older rows are read as the host's reader nears the top, and the rows they read stay where they were", async () => {
		const reads: (string | undefined)[] = [];
		const older = Promise.withResolvers<TaskViewResult<TaskTranscriptView>>();
		const source = transcriptOnlySource({
			readTaskTranscript: (_id, cursor) => {
				reads.push(cursor);
				return cursor === undefined
					? { ok: true, value: { messages: messages(100, 130), nextCursor: "older" } }
					: older.promise;
			},
			followTaskTranscript: () => undefined,
		});
		const p = await chatPipe(source);
		try {
			// The first page reads nothing more until the reader is within a screen of its top.
			let presses = 0;
			for (; presses < 10 && reads.length === 1; presses++) await p.key(PAGE_UP);
			assert.ok(presses > 2, `read after ${presses} pages, not before the reader neared the top`);
			assert.deepEqual(reads, [undefined, "older"], "the older page was read");
			const shown = p.paint();
			older.resolve({ ok: true, value: { messages: messages(70, 100) } });
			await p.settle();
			assert.deepEqual(p.paint(), shown, "reading it moved nothing the reader sees");
			assert.equal(sentKeys(p).length, 0);
			for (let press = 0; press < 12; press++) await p.key(PAGE_UP);
			assert.match(p.paint().join("\n"), /M-70\b/, "the reader scrolls into the rows read");
		} finally {
			p.dispose();
		}
	});

	test("a page the reader moved onto stays when an older page arrives before the host has told the engine of the move", async () => {
		const reads: (string | undefined)[] = [];
		const oldest = Promise.withResolvers<TaskViewResult<TaskTranscriptView>>();
		const source = transcriptOnlySource({
			readTaskTranscript: (_id, cursor) => {
				reads.push(cursor);
				// Pages of a saved transcript, which the chat keeps only around its reader.
				if (cursor === undefined || cursor === "latest")
					return { ok: true, value: { messages: messages(100, 130), nextCursor: "p1", savedWindow: true } };
				if (cursor === "p1")
					return {
						ok: true,
						value: { messages: messages(70, 100), nextCursor: "p0", newerCursor: "latest", savedWindow: true },
					};
				return oldest.promise;
			},
			followTaskTranscript: () => undefined,
		});
		const p = await chatPipe(source);
		try {
			for (let presses = 0; presses < 40 && !reads.includes("p0"); presses++) await p.key(PAGE_UP);
			assert.deepEqual(reads, [undefined, "p1", "p0"], "the reader neared the top of the second page");
			// The reader pages back across the second page to the latest one before the host's reports reach the engine.
			p.holdReports(true);
			const onLatest = () => /M-12\d\b/.test(p.paint().join("\n"));
			for (let press = 0; press < 20 && !onLatest(); press++) await p.key(PAGE_DOWN);
			assert.ok(onLatest(), "the reader is on the latest page");
			const shown = p.paint();
			oldest.resolve({ ok: true, value: { messages: messages(40, 70), newerCursor: "p1", savedWindow: true } });
			await p.settle();
			assert.deepEqual(p.paint(), shown, "the page under the reader stays while the engine reads the oldest one");
			p.holdReports(false);
			await p.settle();
			assert.deepEqual(p.paint(), shown, "and once the engine knows where the reader is");
		} finally {
			p.dispose();
		}
	});

	test("the wheel scrolls on the host, and Alt+wheel moves five steps as the transcript's own viewport does", async () => {
		const source = transcriptOnlySource({
			readTaskTranscript: () => ({ ok: true, value: { messages: messages(0, 200) } }),
			followTaskTranscript: () => undefined,
		});
		const p = await chatPipe(source);
		try {
			await p.key(WHEEL_UP);
			assert.deepEqual(p.paint(), await drawnByEngineAfter(source, [WHEEL_UP]));
			await p.key(ALT_WHEEL_UP);
			assert.deepEqual(p.paint(), await drawnByEngineAfter(source, [WHEEL_UP, ALT_WHEEL_UP]));
			assert.equal(sentKeys(p).length, 0, "the wheel never reached the engine");
		} finally {
			p.dispose();
		}
	});

	test("with a question form open, its selector's page keys reach the engine while the other scroll keys stay on the host", async () => {
		const source = transcriptOnlySource({
			readTaskTranscript: () => ({ ok: true, value: { messages: messages(0, 200) } }),
			followTaskTranscript: () => ({
				session: { getSessionId: () => "held-child", getEntries: () => [] },
				historyOnly: true,
			}),
		});
		const p = await chatPipe(source);
		const controller = new AbortController();
		const held = heldPrompts()
			.hold(
				{
					sessionId: "held-child",
					promptId: "pick-1",
					kind: "select",
					question: "Pick one",
					title: "Pick one",
					choices: Array.from({ length: 12 }, (_, index) => `choice ${index}`),
				},
				controller.signal,
				undefined,
			)
			.catch(() => undefined);
		try {
			await p.settle();
			assert.match(p.paint().join("\n"), /Pick one/);
			await p.key(PAGE_DOWN);
			assert.deepEqual(
				sentKeys(p).map((command) => command.type === "engine_custom_input" && command.data),
				[PAGE_DOWN],
				"the form's long list takes PageDown",
			);
			await p.key(CTRL_HOME);
			assert.equal(sentKeys(p).length, 1, "Ctrl+Home still scrolls the transcript on the host");
			const told = p.commands.filter((command) => command.type === "engine_custom_scroll").at(-1);
			assert.equal(told?.type === "engine_custom_scroll" && told.viewport?.scrollTop, 0, "the engine hears it");
		} finally {
			controller.abort();
			await held;
			p.dispose();
		}
	});

	test("the previous prompt key is answered on the host, at the prompt the engine's viewport would show", async () => {
		const source = transcriptOnlySource({
			readTaskTranscript: () => ({ ok: true, value: { messages: messages(0, 40) } }),
			followTaskTranscript: () => undefined,
		});
		const p = await chatPipe(source);
		try {
			await p.key(PREVIOUS_PROMPT);
			assert.deepEqual(p.paint(), await drawnByEngineAfter(source, [PREVIOUS_PROMPT]));
			await p.key(PREVIOUS_PROMPT);
			await p.key(PAGE_UP);
			assert.equal(sentKeys(p).length, 0, "no key went to the engine");
			assert.deepEqual(p.paint(), await drawnByEngineAfter(source, [PREVIOUS_PROMPT, PREVIOUS_PROMPT, PAGE_UP]));
		} finally {
			p.dispose();
		}
	});
});

describe("the chat's viewport while the host owns its position", () => {
	const owned = (rows: number) => {
		const lines = Array.from({ length: rows }, (_, row) => `row ${row}`);
		const view = new ScrollableComponentViewport(undefined, {});
		view.setComponents([{ render: () => lines, invalidate() {} }]);
		view.setVisibleRows(10);
		return view;
	};

	test("hands the host the position it had when the host takes it, and keeps the host's when it takes it back", () => {
		const view = owned(100);
		view.render(40);
		view.scrollBy(-30);
		view.render(40);
		assert.equal(view.firstVisibleRow(), 60);
		view.setHostOwned(true);
		assert.equal(view.render(40).length, 100, "the host gets every row");
		assert.deepEqual(view.takeHostRequest(), { version: 1, row: 60 }, "the host starts where the reader was");
		assert.equal(view.takeHostRequest(), undefined, "asked once");
		view.hostScrolled(20, true, true);
		assert.equal(view.firstVisibleRow(), 20);
		view.setHostOwned(false);
		assert.deepEqual(
			view.render(40),
			Array.from({ length: 10 }, (_, row) => `row ${20 + row}`),
		);
	});

	test("a scroll asked of the host is withdrawn when the host reports a move made before it was sent", () => {
		const view = owned(100);
		view.setHostOwned(true);
		view.render(40);
		view.takeHostRequest();
		view.scrollTo(5);
		view.hostScrolled(50, true, false);
		assert.deepEqual(view.takeHostRequest(), { version: 2, row: 5 }, "a report without a move keeps it");
		view.scrollTo(7);
		view.hostScrolled(40, true, true);
		assert.equal(view.takeHostRequest(), undefined, "the reader's move wins");
		assert.equal(view.firstVisibleRow(), 40, "and the viewport takes the reader's position, never its own request");
	});

	test("a pinned prompt takes the look of the theme the chat draws after an invalidation", () => {
		let mark = "old";
		const lines = [`${USER_PROMPT_ZONE_START}asked`, ...Array.from({ length: 30 }, (_, row) => `row ${row}`)];
		const view = new ScrollableComponentViewport(undefined, { pinnedPrompt: (text) => `${mark} ${text}` });
		view.setComponents([{ render: () => lines, invalidate() {} }]);
		view.setVisibleRows(10);
		view.setHostOwned(true);
		view.render(40);
		assert.equal(view.decorationsForHost().pins[0]?.line, "old asked");
		mark = "new";
		view.invalidate();
		view.render(40);
		assert.equal(view.decorationsForHost().pins[0]?.line, "new asked");
	});

	test("Ctrl+Home asks for the first row again as earlier rows arrive, until the reader moves", () => {
		let rows = 100;
		const view = new ScrollableComponentViewport(undefined, {});
		view.setComponents([{ render: () => Array.from({ length: rows }, (_, row) => `row ${row}`), invalidate() {} }]);
		view.setVisibleRows(10);
		view.setHostOwned(true);
		view.render(40);
		view.takeHostRequest();
		view.scrollToTop();
		view.render(40);
		assert.equal(view.takeHostRequest()?.row, 0);
		rows = 150;
		view.render(40);
		assert.equal(view.takeHostRequest()?.row, 0, "the earlier rows' first row");
		view.hostScrolled(30, true, true);
		rows = 200;
		view.render(40);
		assert.equal(view.takeHostRequest(), undefined);
	});
});

describe("the host's viewport over rows renamed throughout", () => {
	test("keeps the reader on their rows when every key changes but the rows' text says which rows changed", () => {
		const doc = (expanded: boolean, generation: number) => {
			const lines = [
				...Array.from({ length: 30 }, (_, row) => `before ${row}`),
				...(expanded ? ["block", "block detail 1", "block detail 2"] : ["block"]),
				...Array.from({ length: 30 }, (_, row) => `after ${row}`),
			];
			return { lines, keys: lines.map((_, row) => `${generation}:${row}`) };
		};
		const spec: HostViewportFrame = { head: 0, foot: 0, follow: true, keys: {} };
		const held = new HeldViewport(() => 0);
		const first = doc(false, 1);
		held.frame(first.lines, first.keys, { ...spec, request: { version: 1, seen: 0, top: "1:41" } }, 10);
		assert.equal(held.paint(10).lines[0], "after 10");
		const next = doc(true, 2);
		held.frame(next.lines, next.keys, spec, 10);
		assert.equal(held.paint(10).lines[0], "after 10", "the block above grew; the reader's rows stay");
	});

	test("a move to a mark with none on that side goes to the engine when it has rows there it did not send", () => {
		const lines = Array.from({ length: 40 }, (_, row) => `row ${row}`);
		const keys = lines.map((_, row) => `k${row}`);
		const document = viewDocument([...lines, ""], [...keys, markRowKey("k30")], { head: 0, foot: 0 });
		const at = { top: 20, end: false };
		assert.equal(moveHostViewport(document, at, 10, "previousMark", { before: true }), undefined);
		assert.deepEqual(moveHostViewport(document, at, 10, "previousMark"), at, "with nothing above, no move");
		assert.deepEqual(moveHostViewport(document, at, 10, "nextMark", { before: true }), { top: 30, end: false });
		const below = { top: 30, end: false };
		assert.equal(moveHostViewport(document, below, 10, "nextMark", { after: true }), undefined);
		assert.deepEqual(moveHostViewport(document, below, 10, "nextMark"), below);
	});

	test("keeps the reader's row when every key is renamed and no row's text changed", () => {
		const lines = Array.from({ length: 60 }, (_, row) => `row ${row}`);
		const spec: HostViewportFrame = { head: 0, foot: 0, follow: true, keys: {} };
		const held = new HeldViewport(() => 0);
		held.frame(
			lines,
			lines.map((_, row) => `1:${row}`),
			{ ...spec, request: { version: 1, seen: 0, top: "1:25" } },
			10,
		);
		held.frame(
			lines,
			lines.map((_, row) => `2:${row}`),
			spec,
			10,
		);
		assert.equal(held.paint(10).lines[0], "row 25");
	});

	test("a row whose key only starts like a pinned row's stays a row the reader scrolls", () => {
		const lines = ["row 0", "row 1", "row 2"];
		const held = new HeldViewport(() => 0);
		held.frame(lines, ["a", "\u0003x:a", "\u0003above"], { head: 0, foot: 0, keys: {} }, 10);
		assert.deepEqual(held.paint(10).lines, lines);
	});

	test("an auto scrollbar shows for a second after the reader's position changes, then hides", () => {
		let now = 0;
		const lines = Array.from({ length: 50 }, (_, row) => `row ${row}`);
		const held = new HeldViewport(() => now);
		held.frame(
			lines,
			lines.map((_, row) => `k${row}`),
			{ head: 0, foot: 0, follow: true, keys: {}, scrollbar: { mode: "auto", thumb: "#", track: "|" } },
			10,
		);
		assert.ok(!held.paint(10, 20).lines.some((line) => line.endsWith("#")), "not before a scroll");
		held.move("pageDown", 10);
		now = 400;
		assert.ok(held.paint(10, 20).lines.some((line) => line.endsWith("#")));
		assert.equal(held.scrollbarHidesAt(), 1_000);
		now = 1_000;
		assert.ok(!held.paint(10, 20).lines.some((line) => line.endsWith("#")));
		assert.equal(held.scrollbarHidesAt(), undefined);
	});
});
