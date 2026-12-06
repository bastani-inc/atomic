import assert from "node:assert/strict";
import { type Component, resetCapabilitiesCache, setCapabilities, type TUI } from "@bastani/atomic-tui";
import { afterEach, beforeAll, describe, test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.ts";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { EngineCustomUiService } from "../../packages/coding-agent/src/modes/interactive-engine/engine-custom-ui.ts";
import {
	applyFrameChange,
	frameChange,
} from "../../packages/coding-agent/src/modes/interactive-engine/frame-change.ts";
import {
	type InteractiveEngineCommand,
	type InteractiveEngineMessage,
	parseInteractiveEngineMessage,
	serializeInteractiveEngineFrame,
	serializeInteractiveEngineMessage,
} from "../../packages/coding-agent/src/modes/interactive-engine/protocol.ts";
import {
	RemoteComponentController,
	type RemoteComponentRuntime,
	type RemoteComponentUI,
} from "../../packages/coding-agent/src/modes/interactive-engine/remote-component.ts";
import { sleep } from "../helpers/runtime.js";

// A component the host scrolls itself sends every row it has, and a streamed reply changes a few rows at its end. The
// engine sends such a frame as the rows that changed; these tests check the host always ends up with the engine's rows.

beforeAll(() => {
	initTheme("dark");
});

afterEach(() => {
	resetCapabilitiesCache();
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

interface Row {
	readonly key: string;
	readonly text: string;
}

let rowNumber = 0;
const row = (text = `row ${++rowNumber}`): Row => ({ key: `k${rowNumber}`, text });

/** The rows a component's document holds next: most often a row more at the end, sometimes any other change. */
function nextRows(next: () => number, rows: readonly Row[]): Row[] {
	const roll = next();
	const at = Math.floor(next() * (rows.length + 1));
	if (roll < 0.45) return [...rows, ...Array.from({ length: 1 + Math.floor(next() * 3) }, () => row())];
	if (roll < 0.6 && rows.length > 0) {
		const edited = Math.min(at, rows.length - 1);
		return rows.map((current, index) => (index === edited ? { ...current, text: `${current.text}+` } : current));
	}
	if (roll < 0.7) return [...rows.slice(0, at), row(), ...rows.slice(at)];
	if (roll < 0.8) return [...rows.slice(0, at), ...rows.slice(at + 1 + Math.floor(next() * 3))];
	if (roll < 0.85) return Array.from({ length: Math.floor(next() * 6) }, () => row());
	return rows.slice();
}

describe("a frame sent as a change", () => {
	test("rebuilds the next frame from the one before it, for any change", () => {
		const next = random(7);
		let rows: Row[] = [];
		for (let step = 0; step < 2_000; step++) {
			const after = nextRows(next, rows);
			const named = next() < 0.5;
			const before = { lines: rows.map((r) => r.text), rowKeys: named ? rows.map((r) => r.key) : undefined };
			const wanted = { lines: after.map((r) => r.text), rowKeys: named ? after.map((r) => r.key) : undefined };
			const change = frameChange(before, wanted);
			if (change) {
				assert.deepEqual(applyFrameChange(before, change), wanted, `step ${step}`);
				assert.ok(
					change.lines.length < Math.max(1, wanted.lines.length) || wanted.lines.length === 0,
					`step ${step}`,
				);
			}
			rows = after;
		}
	});

	test("as several hunks rebuilds the next frame from the one before it, for any change in place", () => {
		const next = random(11);
		let rows: Row[] = Array.from({ length: 30 }, () => row());
		for (let step = 0; step < 2_000; step++) {
			const after = rows.map((current) => (next() < 0.1 ? { ...current, text: `${current.text}+` } : current));
			const named = next() < 0.5;
			const before = { lines: rows.map((r) => r.text), rowKeys: named ? rows.map((r) => r.key) : undefined };
			const wanted = { lines: after.map((r) => r.text), rowKeys: named ? after.map((r) => r.key) : undefined };
			const change = frameChange(before, wanted, { hunks: true });
			const changedRows = after.filter((current, index) => current !== rows[index]).length;
			if (change) {
				assert.deepEqual(applyFrameChange(before, change), wanted, `step ${step}`);
				assert.equal(change.lines.length, changedRows, `step ${step}: only the changed rows are sent`);
			}
			rows = after;
		}
	});

	test("as hunks sends only the first and last rows when those are the rows that changed", () => {
		const before = { lines: Array.from({ length: 200 }, (_, index) => `row ${index}`), rowKeys: undefined };
		const lines = before.lines.slice();
		lines[0] = "first, changed";
		lines[199] = "last, changed";
		const change = frameChange(before, { lines, rowKeys: undefined }, { hunks: true });
		assert.deepEqual(change?.hunks, [
			{ at: 0, remove: 1, count: 1 },
			{ at: 199, remove: 1, count: 1 },
		]);
		assert.deepEqual(change?.lines, ["first, changed", "last, changed"]);
		assert.equal(frameChange(before, { lines, rowKeys: undefined }), undefined, "one splice keeps no row: whole");
	});

	test("works on frames with more rows than a call takes arguments", () => {
		const rows = 200_000;
		const held = { lines: Array.from({ length: rows }, (_, index) => `row ${index}`), rowKeys: undefined };
		const lastChanged = applyFrameChange(held, {
			hunks: [{ at: rows - 1, remove: 1, count: 1 }],
			lines: ["last, changed"],
			rowKeys: undefined,
		});
		assert.equal(lastChanged?.lines.length, rows);
		assert.equal(lastChanged?.lines.at(-1), "last, changed");
		// Every row but the first and last changes: the change is long, and both directions handle it.
		const next = {
			lines: held.lines.map((line, index) => (index === 0 || index === rows - 1 ? line : `${line}+`)),
			rowKeys: undefined,
		};
		for (const hunks of [true, false]) {
			const change = frameChange(held, next, { hunks });
			assert.ok(change);
			assert.equal(change.lines.length, rows - 2);
			assert.deepEqual(applyFrameChange(held, change)?.lines, next.lines);
		}
	});

	test("whose hunks overlap or do not account for its rows is dropped", () => {
		const message = (hunks: object[], lines: string[]) =>
			parseInteractiveEngineMessage(
				JSON.stringify({
					type: "engine_custom_frame",
					componentId: "c",
					requestId: 1,
					lines,
					frame: 2,
					base: 1,
					hunks,
				}),
			);
		assert.equal(
			message(
				[
					{ at: 2, remove: 2, count: 1 },
					{ at: 3, remove: 1, count: 1 },
				],
				["a", "b"],
			),
			undefined,
		);
		assert.equal(message([{ at: 0, remove: 1, count: 1 }], ["a", "b"]), undefined);
		assert.equal(message([{ at: 0, remove: 1, count: -1 }], []), undefined);
		assert.deepEqual(
			message(
				[
					{ at: 0, remove: 1, count: 1 },
					{ at: 5, remove: 1, count: 1 },
				],
				["a", "b"],
			),
			{
				type: "engine_custom_frame",
				componentId: "c",
				requestId: 1,
				lines: ["a", "b"],
				frame: 2,
				base: 1,
				hunks: [
					{ at: 0, remove: 1, count: 1 },
					{ at: 5, remove: 1, count: 1 },
				],
			},
		);
	});

	test("whose base or splice cannot be read is dropped, not taken for a whole frame", () => {
		const message = (fields: object) =>
			parseInteractiveEngineMessage(
				JSON.stringify({
					type: "engine_custom_frame",
					componentId: "c",
					requestId: 1,
					lines: ["x"],
					frame: 2,
					...fields,
				}),
			);
		assert.equal(message({ base: 1, splice: { at: 0, remove: -1 } }), undefined);
		assert.equal(message({ base: "1", splice: { at: 0, remove: 0 } }), undefined);
		assert.equal(message({ splice: { at: 0, remove: 0 } }), undefined);
		assert.deepEqual(message({ base: 1, splice: { at: 0, remove: 0 } }), {
			type: "engine_custom_frame",
			componentId: "c",
			requestId: 1,
			lines: ["x"],
			frame: 2,
			base: 1,
			splice: { at: 0, remove: 0 },
		});
		assert.ok(message({}));
	});

	test("does not fit a frame that does not hold the rows it changes", () => {
		const change = frameChange(
			{ lines: ["a", "b", "c"], rowKeys: undefined },
			{ lines: ["a", "b", "x"], rowKeys: undefined },
		);
		assert.ok(change);
		assert.equal(applyFrameChange({ lines: ["a"], rowKeys: undefined }, change), undefined);
		assert.equal(applyFrameChange({ lines: ["a", "b", "c"], rowKeys: ["1", "2", "3"] }, change), undefined);
	});
});

interface Pipe {
	readonly service: EngineCustomUiService;
	readonly engineFrames: InteractiveEngineMessage[];
	host(): Component;
	engine(): { tui: TUI };
	setRows(rows: readonly Row[]): void;
	/**
	 * Frames the host sets aside unseen, as it does a frame under a preview when it has asked for a newer one. The
	 * frame after one always comes: the host sets aside only frames a later one replaces.
	 */
	dropFrames(drop: () => boolean): void;
	/** Whether the latest frame the engine sent was set aside. */
	latestSetAside(): boolean;
	deliver(message: InteractiveEngineMessage): void;
	commands: InteractiveEngineCommand[];
	/** Hold the host's commands until released, as an engine busy with other work does. */
	holdCommands(hold: boolean): void;
	dispose(): void;
}

async function pipe(frameDiffs: boolean | "noHunks" = true, kind: "custom" | "widget" = "custom"): Promise<Pipe> {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	const listeners: Array<(message: InteractiveEngineMessage) => void> = [];
	const engineFrames: InteractiveEngineMessage[] = [];
	const commands: InteractiveEngineCommand[] = [];
	let drop = () => false;
	let setAside = false;
	let holding = false;
	const heldCommands: InteractiveEngineCommand[] = [];
	let rows: readonly Row[] = [];
	const deliver = (message: InteractiveEngineMessage) => {
		for (const listener of [...listeners]) listener(message);
	};
	const service = new EngineCustomUiService((line) => {
		const message = parseInteractiveEngineMessage(line);
		assert.ok(message, "the engine sends messages the host can read");
		if (message.type === "engine_custom_frame") {
			engineFrames.push(message);
			setAside = drop();
			if (setAside) return;
		}
		deliver(message);
	}, new KeybindingsManager());
	const runtime: RemoteComponentRuntime = {
		onGenerationEnded: () => () => {},
		onEngineMessage: (listener) => {
			listeners.push(listener);
			return () => listeners.splice(listeners.indexOf(listener), 1);
		},
		sendEngineCommand: (command) => {
			// An older host's render requests do not say it takes frame changes, or several at once.
			const sent =
				command.type !== "engine_custom_render"
					? command
					: !frameDiffs
						? { ...command, frameDiffs: undefined, frameHunks: undefined, held: undefined }
						: frameDiffs === "noHunks"
							? { ...command, frameHunks: undefined }
							: command;
			commands.push(sent);
			if (holding) heldCommands.push(sent);
			else service.handleLine(serializeInteractiveEngineFrame(sent));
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
		setWidget: (_key, content) => {
			if (typeof content !== "function") return;
			const tui = { terminal: { rows: 40, columns: 100, colorDepth: 24 }, requestRender() {} } as unknown as TUI;
			hostComponent = content(tui, {} as never) as Component;
		},
		onWidgetRelease: () => () => {},
	};
	const controller = new RemoteComponentController(runtime, ui, {
		isFullscreen: () => false,
		onRendererReplaced: () => () => {},
	});
	let engineTui: TUI | undefined;
	const document = (tui: TUI) => {
		engineTui = tui;
		return {
			render: () => rows.map((current) => current.text),
			paintedRowKey: (index: number) => rows[index]?.key,
			invalidate() {},
		} as Component;
	};
	if (kind === "widget") service.setWidget("frame-changes.test", document);
	else void service.custom(document);
	for (let attempt = 0; attempt < 200 && hostComponent === undefined; attempt++) await sleep(5);
	assert.ok(hostComponent && engineTui, "the component opened on both sides");
	return {
		service,
		engineFrames,
		commands,
		host: () => hostComponent!,
		engine: () => ({ tui: engineTui! }),
		setRows: (next) => {
			rows = next;
		},
		dropFrames: (next) => {
			drop = next;
		},
		latestSetAside: () => setAside,
		holdCommands: (hold) => {
			holding = hold;
			if (!hold)
				for (const command of heldCommands.splice(0)) service.handleLine(serializeInteractiveEngineFrame(command));
		},
		deliver,
		dispose: () => {
			controller.dispose();
			service.dispose();
		},
	};
}

/** What the host draws for the component now, after it asked again for anything it found it did not hold. */
function hostLines(p: Pipe): string[] {
	p.host().render(100);
	return p.host().render(100);
}

describe("a component's frames between the engine and the host", () => {
	test("the host draws the engine's rows after every change, though it sets some frames aside", async () => {
		for (let seed = 1; seed <= 20; seed++) {
			const p = await pipe();
			try {
				const next = random(seed);
				let rows: Row[] = Array.from({ length: 5 }, () => row());
				p.setRows(rows);
				assert.deepEqual(
					hostLines(p),
					rows.map((r) => r.text),
				);
				for (let step = 0; step < 60; step++) {
					// The engine may paint several frames before the host draws again; the host may set aside all but the last.
					for (let frame = Math.floor(next() * 3); frame >= 0; frame--) {
						rows = nextRows(next, rows);
						p.setRows(rows);
						const setAside = frame > 0 && next() < 0.3;
						p.dropFrames(() => setAside);
						p.engine().tui.renderNow();
						p.dropFrames(() => false);
					}
					// A frame unchanged from the one before is not sent: the set-aside frame needs a later one.
					if (p.latestSetAside()) {
						rows = [...rows, row()];
						p.setRows(rows);
						p.engine().tui.renderNow();
					}
					assert.deepEqual(
						hostLines(p),
						rows.map((r) => r.text),
						`seed ${seed} step ${step}`,
					);
				}
				const changes = p.engineFrames.filter((m) => m.type === "engine_custom_frame" && m.base !== undefined);
				assert.ok(changes.length > 0, "the engine sent frames as changes");
			} finally {
				p.dispose();
			}
		}
	});

	test("a change from another engine's stream never applies, even to a frame with the same number", async () => {
		const p = await pipe();
		try {
			const rows = Array.from({ length: 3 }, () => row());
			p.setRows(rows);
			assert.deepEqual(
				hostLines(p),
				rows.map((r) => r.text),
			);
			const last = p.engineFrames.at(-1);
			assert.ok(last?.type === "engine_custom_frame" && last.frame !== undefined && last.stream !== undefined);
			const requests = p.commands.filter((c) => c.type === "engine_custom_render").length;
			p.deliver({
				...last,
				lines: ["from another engine"],
				rowKeys: ["other"],
				frame: last.frame + 1,
				stream: `${last.stream}-earlier-engine`,
				base: last.frame,
				splice: { at: 0, remove: 0 },
			});
			p.dropFrames(() => false);
			assert.deepEqual(
				hostLines(p),
				rows.map((r) => r.text),
			);
			assert.ok(
				p.commands.filter((c) => c.type === "engine_custom_render").length > requests,
				"the host asked for the whole frame again",
			);
		} finally {
			p.dispose();
		}
	});

	test("a whole frame the host sets aside does not make its stream the base of later changes", async () => {
		const p = await pipe();
		try {
			const rows = Array.from({ length: 3 }, () => row());
			p.setRows(rows);
			assert.deepEqual(
				hostLines(p),
				rows.map((r) => r.text),
			);
			const held = p.engineFrames.at(-1);
			assert.ok(held?.type === "engine_custom_frame" && held.frame !== undefined && held.stream !== undefined);
			const other = `${held.stream}-other`;
			// The host asks for a frame the engine has not answered yet.
			p.holdCommands(true);
			p.deliver({ type: "engine_custom_invalidate", componentId: held.componentId });
			p.host().render(100);
			// A preview frame the host's gate refuses: whole, of another stream, with the frame number the host holds.
			p.deliver({ ...held, stream: other, lines: ["other 1", "other 2"], rowKeys: ["o1", "o2"], previewSeq: 99 });
			p.deliver({
				...held,
				stream: other,
				frame: held.frame + 1,
				base: held.frame,
				splice: { at: 0, remove: 0 },
				lines: ["other 0"],
				rowKeys: ["o0"],
			});
			// What the host draws before the engine answers: still the frame it holds, never rows of two streams.
			assert.deepEqual(
				p.host().render(100),
				rows.map((r) => r.text),
			);
			p.holdCommands(false);
			assert.deepEqual(
				hostLines(p),
				rows.map((r) => r.text),
			);
		} finally {
			p.dispose();
		}
	});

	test("the frame a host asks for while it holds the engine's last frame comes as a change", async () => {
		const p = await pipe();
		try {
			const rows = Array.from({ length: 2_000 }, () => row());
			p.setRows(rows);
			hostLines(p);
			const held = p.engineFrames.at(-1);
			assert.ok(held?.type === "engine_custom_frame");
			// The document grows, and the host asks for a frame before the engine paints one itself.
			const added = [...rows, row()];
			p.setRows(added);
			p.deliver({ type: "engine_custom_invalidate", componentId: held.componentId });
			assert.deepEqual(
				hostLines(p),
				added.map((r) => r.text),
			);
			const request = p.commands.filter((c) => c.type === "engine_custom_render").at(-1);
			assert.ok(request?.type === "engine_custom_render");
			assert.deepEqual(request.held, { stream: held.stream, frame: held.frame });
			const answer = p.engineFrames.at(-1);
			assert.ok(answer?.type === "engine_custom_frame");
			assert.equal(answer.base, held.frame);
			assert.deepEqual(answer.lines, [added.at(-1)!.text]);
		} finally {
			p.dispose();
		}
	});

	test("the frame a host asks for while it holds an earlier frame than the engine's last comes whole", async () => {
		const p = await pipe();
		try {
			let rows = Array.from({ length: 5 }, () => row());
			p.setRows(rows);
			hostLines(p);
			// The host sets the engine's next frame aside, then asks for one.
			rows = [...rows, row()];
			p.setRows(rows);
			p.dropFrames(() => true);
			p.engine().tui.renderNow();
			p.dropFrames(() => false);
			const setAside = p.engineFrames.at(-1);
			assert.ok(setAside?.type === "engine_custom_frame" && setAside.base !== undefined);
			rows = [...rows, row()];
			p.setRows(rows);
			p.deliver({ type: "engine_custom_invalidate", componentId: setAside.componentId });
			assert.deepEqual(
				hostLines(p),
				rows.map((r) => r.text),
			);
			const answer = p.engineFrames.at(-1);
			assert.ok(answer?.type === "engine_custom_frame");
			assert.equal(answer.base, undefined);
			assert.equal(answer.lines.length, rows.length);
		} finally {
			p.dispose();
		}
	});

	test("a widget's repaint, which the host asks for, comes as a change", async () => {
		const p = await pipe(true, "widget");
		try {
			const rows = Array.from({ length: 300 }, () => row());
			p.setRows(rows);
			p.host().render(100);
			await sleep(20);
			assert.deepEqual(
				p.host().render(100),
				rows.map((r) => r.text),
			);
			const added = [...rows, row()];
			p.setRows(added);
			p.engine().tui.requestRender();
			let drawn: string[] = [];
			for (let attempt = 0; attempt < 100; attempt++) {
				await sleep(5);
				drawn = p.host().render(100);
				if (drawn.length === added.length) break;
			}
			assert.deepEqual(
				drawn,
				added.map((r) => r.text),
			);
			const answer = p.engineFrames.at(-1);
			assert.ok(answer?.type === "engine_custom_frame");
			assert.ok(answer.base !== undefined, "the widget's frame came as a change");
			assert.deepEqual(answer.lines, [added.at(-1)!.text]);
		} finally {
			p.dispose();
		}
	});

	test("rows changed far apart in a long list send those rows only", async () => {
		for (const hunks of [true, false]) {
			const p = await pipe(hunks ? true : "noHunks");
			try {
				const rows = Array.from({ length: 200 }, () => row());
				p.setRows(rows);
				hostLines(p);
				const changed = rows.map((current, index) =>
					index === 7 || index === 190 ? { ...current, text: `${current.text} done` } : current,
				);
				p.setRows(changed);
				p.engine().tui.renderNow();
				const frame = p.engineFrames.at(-1);
				assert.ok(frame?.type === "engine_custom_frame");
				if (hunks) {
					assert.deepEqual(frame.hunks, [
						{ at: 7, remove: 1, count: 1 },
						{ at: 190, remove: 1, count: 1 },
					]);
					assert.deepEqual(frame.lines, [changed[7]!.text, changed[190]!.text]);
				} else {
					// A host that takes one splice only gets the rows from the first change to the last.
					assert.equal(frame.hunks, undefined);
					assert.equal(frame.lines.length, 184);
				}
				assert.deepEqual(
					hostLines(p),
					changed.map((r) => r.text),
				);
			} finally {
				p.dispose();
			}
		}
	});

	test("a streamed row at the end of a long document sends that row only", async () => {
		const p = await pipe();
		try {
			const rows = Array.from({ length: 2_000 }, () => row());
			p.setRows(rows);
			hostLines(p);
			const requests = () => p.commands.filter((command) => command.type === "engine_custom_render").length;
			const asked = requests();
			const added = [...rows, row()];
			p.setRows(added);
			p.engine().tui.renderNow();
			const frame = p.engineFrames.at(-1);
			assert.ok(frame?.type === "engine_custom_frame");
			assert.deepEqual(frame.lines, [added.at(-1)!.text]);
			assert.ok(serializeInteractiveEngineMessage(frame).length < 500);
			assert.deepEqual(
				hostLines(p),
				added.map((r) => r.text),
			);
			assert.equal(requests(), asked, "the host drew the change without asking for the whole frame");
		} finally {
			p.dispose();
		}
	});

	test("a host that does not ask for changes gets whole frames", async () => {
		const p = await pipe(false);
		try {
			let rows = Array.from({ length: 4 }, () => row());
			p.setRows(rows);
			hostLines(p);
			rows = [...rows, row()];
			p.setRows(rows);
			p.engine().tui.renderNow();
			assert.ok(
				p.engineFrames.every(
					(m) => m.type !== "engine_custom_frame" || (m.base === undefined && m.stream === undefined),
				),
			);
			assert.deepEqual(
				hostLines(p),
				rows.map((r) => r.text),
			);
		} finally {
			p.dispose();
		}
	});
});
