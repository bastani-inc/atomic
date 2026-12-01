import assert from "node:assert/strict";
import {
	type Component,
	encodeKitty,
	resetCapabilitiesCache,
	ScrollView,
	setCapabilities,
	Text,
	TuiAltScreen,
	VStack,
} from "@bastani/atomic-tui";
import { afterEach, beforeEach, test } from "vitest";
import { pngHeaderBase64 } from "../../tui/test/kitty-test-images.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { IsolatedInteractiveRuntime } from "../src/modes/interactive-engine/isolated-runtime.js";
import type { InteractiveEngineCommand, InteractiveEngineMessage } from "../src/modes/interactive-engine/protocol.js";
import {
	RemoteComponentController,
	type RemoteComponentRuntime,
	type RemoteComponentUI,
} from "../src/modes/interactive-engine/remote-component.js";
import { RemoteToolExecutionComponent } from "../src/modes/interactive-engine/remote-renderer.js";

const IMAGE_WIDTH_PX = 90;
const IMAGE_HEIGHT_PX = 180;
const COLUMNS = 30;
const TERMINAL_ROWS = 8;
const VIEWPORT_ROWS = TERMINAL_ROWS - 1;
const ROWS_ABOVE_TOOL = 3;
const ROWS_BELOW_TOOL = 40;

let tallestImageRows = 2;
let nextImageId = 6_971_000;

beforeEach(() => setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true }));
afterEach(() => resetCapabilitiesCache());

interface Placement {
	imageId: number | undefined;
	row: number;
	rows: number;
	sourceY: number | undefined;
}

/** Shows the Kitty placements a terminal that keeps images on their own layer, like Ghostty, would show. */
class KittyPlacementTerminal extends VirtualTerminal {
	placements: Placement[] = [];
	transmissions = new Map<number | undefined, number>();
	private cursorRow = 0;

	override write(data: string): void {
		for (const match of data.matchAll(/\x1b\[(\d+);\d+H|\x1b\[H|\x1b_G([^;\x1b]*)(?:;[^\x1b]*)?\x1b\\/g)) {
			if (match[2] === undefined) {
				this.cursorRow = match[1] === undefined ? 0 : Number(match[1]) - 1;
				continue;
			}
			const controls = new Map(match[2].split(",").map((control) => control.split("=", 2) as [string, string]));
			const imageId = controls.has("i") ? Number(controls.get("i")) : undefined;
			const action = controls.get("a");
			if (action === "T") this.transmissions.set(imageId, (this.transmissions.get(imageId) ?? 0) + 1);
			if (action === "T" || action === "p") {
				const sourceY = controls.has("y") ? Number(controls.get("y")) : undefined;
				this.placements.push({ imageId, row: this.cursorRow, rows: Number(controls.get("r")), sourceY });
			} else if (action === "d") {
				const target = controls.get("d");
				this.placements =
					target === "a" || target === "A"
						? []
						: this.placements.filter((placement) => placement.imageId !== imageId);
			}
		}
		super.write(data);
	}
}

/**
 * A PNG the engine drew as a Kitty line; long enough to be sent in several chunks, as real screenshots are. Scrolled
 * `hiddenRows` past its top, it starts further above the viewport than any image this process painted before reaches.
 */
function engineImage() {
	const hiddenRows = tallestImageRows + 1;
	tallestImageRows = 2 * tallestImageRows + 2;
	const imageId = nextImageId++;
	const rows = tallestImageRows;
	const line = encodeKitty(`${pngHeaderBase64(IMAGE_WIDTH_PX, IMAGE_HEIGHT_PX)}${"A".repeat(9_000)}`, {
		columns: 4,
		rows,
		imageId,
		moveCursor: false,
	});
	return { imageId, rows, hiddenRows, line };
}

function engineAnsweringRows() {
	const listeners = new Set<(message: InteractiveEngineMessage) => void>();
	const commands: InteractiveEngineCommand[] = [];
	const runtime = {
		onEngineMessage(listener: (message: InteractiveEngineMessage) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		sendEngineCommand(command: InteractiveEngineCommand) {
			commands.push(command);
		},
	} as unknown as IsolatedInteractiveRuntime;
	const answer = (lines: string[]) => {
		for (const command of commands.splice(0)) {
			if (command.type !== "engine_tool_render") continue;
			const message: InteractiveEngineMessage = {
				type: "engine_custom_frame",
				componentId: command.componentId,
				requestId: command.requestId,
				lines,
			};
			for (const listener of [...listeners]) listener(message);
		}
	};
	return { runtime, answer };
}

function chatAround(row: Component) {
	const terminal = new KittyPlacementTerminal(COLUMNS, TERMINAL_ROWS);
	const tui = new TuiAltScreen(terminal);
	const transcript = new ScrollView(
		{
			render: (width: number) => [
				...Array.from({ length: ROWS_ABOVE_TOOL }, (_, index) => `above ${index}`),
				...row.render(width),
				...Array.from({ length: ROWS_BELOW_TOOL }, (_, index) => `below ${index}`),
			],
			invalidate: () => {},
		},
		{ primary: true },
	);
	tui.setLayoutRoot(
		new VStack([
			{ component: transcript, basis: 0, grow: 1, minSize: 1 },
			{ component: new Text("editor", 0, 0), basis: "auto" },
		]),
	);
	tui.start();
	tui.renderNow();
	return { terminal, tui, transcript };
}

const shownRows = (terminal: KittyPlacementTerminal) =>
	terminal.placements.map((placement) => [placement.row, placement.rows, placement.sourceY]);

const visibleBand = (image: { rows: number; hiddenRows: number }) => [
	0,
	Math.min(VIEWPORT_ROWS, image.rows - image.hiddenRows),
	Math.floor((IMAGE_HEIGHT_PX * image.hiddenRows) / image.rows),
];

test("an engine-drawn image whose top the host never painted shows its visible rows as it scrolls in from above", () => {
	const image = engineImage();
	const { runtime, answer } = engineAnsweringRows();
	const tool = new RemoteToolExecutionComponent("read", "shot", { path: "shot.png" }, {}, runtime, () => {});
	const { terminal, tui, transcript } = chatAround(tool);
	answer(["read shot.png", image.line, ...Array.from({ length: image.rows - 1 }, () => ""), "done"]);

	const anchorRow = ROWS_ABOVE_TOOL + 1;
	transcript.scrollTo(anchorRow + image.hiddenRows);
	tui.renderNow();

	assert.deepEqual(shownRows(terminal), [visibleBand(image)]);
	tui.stop();
});

test("the host uploads an engine-drawn image once and only re-places it while the chat scrolls", () => {
	const image = engineImage();
	const { runtime, answer } = engineAnsweringRows();
	const tool = new RemoteToolExecutionComponent("read", "shot", { path: "shot.png" }, {}, runtime, () => {});
	const { terminal, tui, transcript } = chatAround(tool);
	answer(["read shot.png", image.line, ...Array.from({ length: image.rows - 1 }, () => ""), "done"]);

	const anchorRow = ROWS_ABOVE_TOOL + 1;
	const offsets = Array.from({ length: anchorRow + image.rows }, (_, offset) => offset);
	for (const scrollTop of [...offsets, ...offsets.slice().reverse(), 0, anchorRow + 2, 1]) {
		transcript.scrollTo(scrollTop);
		tui.renderNow();
		const anchor = anchorRow - scrollTop;
		const firstVisible = Math.max(anchor, 0);
		const endVisible = Math.min(anchor + image.rows, VIEWPORT_ROWS);
		assert.deepEqual(
			terminal.placements.map((placement) => [placement.row, placement.rows]),
			endVisible > firstVisible ? [[firstVisible, endVisible - firstVisible]] : [],
			`scrollTop ${scrollTop}`,
		);
	}
	terminal.resize(COLUMNS, TERMINAL_ROWS + 1);
	tui.renderNow();

	assert.equal(terminal.transmissions.get(image.imageId), 1);
	tui.stop();
});

test("an image in an engine-painted view shows its visible rows as it scrolls in from above", () => {
	const image = engineImage();
	const listeners: Array<(message: InteractiveEngineMessage) => void> = [];
	const runtime: RemoteComponentRuntime = {
		onGenerationEnded: () => () => {},
		onEngineMessage: (listener) => {
			listeners.push(listener);
			return () => {};
		},
		sendEngineCommand: () => {},
	};
	let view: Component | undefined;
	const ui: RemoteComponentUI = {
		requestRender: () => {},
		setWidget: (_key, factory) => {
			view = factory({
				terminal: { rows: TERMINAL_ROWS, columns: COLUMNS },
				requestImmediateRender: () => {},
			} as never) as Component;
		},
		custom: () => new Promise(() => {}),
	};
	new RemoteComponentController(runtime, ui, { isFullscreen: () => true, onRendererReplaced: () => () => {} });
	const send = (message: InteractiveEngineMessage) => {
		for (const listener of [...listeners]) listener(message);
	};
	send({ type: "engine_custom_open", componentId: "subagent-view", overlay: false, widgetKey: "subagent-view" });
	assert.ok(view, "the engine-painted view was not mounted");
	const { terminal, tui, transcript } = chatAround(view);
	send({
		type: "engine_custom_frame",
		componentId: "subagent-view",
		requestId: 1,
		lines: ["subagent read shot.png", image.line, ...Array.from({ length: image.rows - 1 }, () => ""), "done"],
	});

	const anchorRow = ROWS_ABOVE_TOOL + 1;
	transcript.scrollTo(anchorRow + image.hiddenRows);
	tui.renderNow();

	assert.deepEqual(shownRows(terminal), [visibleBand(image)]);
	tui.stop();
});
