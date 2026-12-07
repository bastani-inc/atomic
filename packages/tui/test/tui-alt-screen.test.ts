import assert from "node:assert";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
	AltScreenSearchComponent,
	AltScreenSearchIndex,
	findAltScreenSearchMatches,
} from "../src/alt-screen-search.ts";
import { Box } from "../src/components/box.ts";
import { Editor } from "../src/components/editor.ts";
import { HStack } from "../src/components/h-stack.ts";
import { Image } from "../src/components/image.ts";
import { MouseRegion } from "../src/components/mouse-region.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { SelectList } from "../src/components/select-list.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { WindowedContainer, type WindowRequest } from "../src/components/windowed-container.ts";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "../src/keybindings.ts";
import {
	encodeKitty,
	hyperlink,
	registerKittyImageLines,
	registerKittyImageMetadata,
	resetCapabilitiesCache,
	setCapabilities,
} from "../src/terminal-image.ts";
import {
	type Component,
	CURSOR_MARKER,
	type OverlayOptions,
	renderFakeCursor,
	type TuiMouseEvent,
} from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { stripTerminalSequences, visibleWidth } from "../src/utils.ts";
import { pngHeaderBase64 } from "./kitty-test-images.ts";
import { presentedScreens } from "./presented-screens.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";

class InputOverlay {
	focused = false;
	inputs: string[] = [];

	handleInput(data: string): void {
		this.inputs.push(data);
	}

	render(): string[] {
		return ["overlay"];
	}

	invalidate(): void {}
}

class RecordingTerminal extends VirtualTerminal {
	readonly events: Array<{ type: "write"; data: string } | { type: "start" } | { type: "stop" }> = [];

	override start(onInput: (data: string) => void, onResize: () => void): void {
		this.events.push({ type: "start" });
		super.start(onInput, onResize);
	}

	override write(data: string): void {
		this.events.push({ type: "write", data });
		super.write(data);
	}

	override stop(): void {
		this.events.push({ type: "stop" });
		super.stop();
	}
}

interface KittyPlacementOnScreen {
	imageId: number | undefined;
	row: number;
	rows: number;
}

/** Tracks the Kitty placements a terminal that keeps images on their own layer, like Ghostty, would show. */
class KittyPlacementTerminal extends VirtualTerminal {
	placements: KittyPlacementOnScreen[] = [];
	uploads: (number | undefined)[] = [];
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
			if (action === "T") this.uploads.push(imageId);
			if (action === "T" || action === "p") {
				this.placements.push({ imageId, row: this.cursorRow, rows: Number(controls.get("r")) });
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

function placementsOf(terminal: KittyPlacementTerminal): number[][] {
	return terminal.placements.map((placement) => [placement.row, placement.rows]);
}

describe("TuiAltScreen", () => {
	it("does not leak cursor markers while selecting after the caret", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { copyOnSelect: false });
		// Regression for #9257 and #9332: selection slicing must not duplicate cursor markers.
		tui.addChild({
			render: () => [`ab${CURSOR_MARKER}cdefghij`],
			invalidate() {},
		});

		tui.start();
		await terminal.waitForRender();
		const eventCount = terminal.events.length;

		terminal.sendInput("\x1b[<0;5;1M");
		terminal.sendInput("\x1b[<32;7;1M");
		await terminal.waitForRender();

		const output = terminal.events
			.slice(eventCount)
			.filter((event) => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(output.includes("\x1b[7m"), "dragged text should be highlighted");
		assert.ok(!output.includes(CURSOR_MARKER), "internal cursor markers must not reach the terminal");
		terminal.sendInput("\x1b[<0;7;1m");
		tui.stop();
	});

	it("renders a terminal-height viewport and preserves manual scroll position", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const text = new Text(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		tui.addChild(text);
		tui.start();
		await terminal.waitForRender();

		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 7", "line 8", "line 9", "line 10"],
		);
		assert.strictEqual(tui.isFollowingOutput, true);

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 6", "line 7", "line 8", "line 9"],
		);
		assert.strictEqual(tui.viewportTop, 5);
		assert.strictEqual(tui.isFollowingOutput, false);

		text.setText(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"));
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 6", "line 7", "line 8", "line 9"],
		);

		tui.stop();
	});

	it("shows a clickable jump-to-end indicator on the transcript's last row while scrolled up", async () => {
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => "\x1b[7m ↓ Jump to end \x1b[27m",
		});
		const transcript = new ScrollView(
			new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true },
		);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("editor\nfooter", 0, 0), basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();
		assert.ok(!terminal.getViewport().some((line) => line.includes("Jump to end")));

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);
		assert.strictEqual(terminal.getViewport()[3], "line 7  ↓ Jump to end         ");
		assert.strictEqual(terminal.getViewport()[4]?.trimEnd(), "editor");

		// Pressing next to the label starts a selection instead of jumping.
		terminal.sendInput("\x1b[<0;2;4M");
		terminal.sendInput("\x1b[<0;2;4m");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);

		terminal.sendInput("\x1b[<0;15;4M");
		terminal.sendInput("\x1b[<0;15;4m");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, true);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "editor", "footer"],
		);
		tui.stop();
	});

	it("pins the prompt of the turn at the top while scrolled up, and never hides a line for good (#5224)", async () => {
		const mark = "\x1b]133;A\x07";
		const rows = [`${mark}› first prompt`, "a1", "a2", "a3", `${mark}› second prompt`, "b1", "b2", "b3", "b4", "b5"];
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollPinnedPrompt: { isPrompt: (row) => row.startsWith(mark), render: (row) => `pinned: ${row}` },
		});
		const transcript = new ScrollView(new Text(rows.join("\n"), 0, 0), { follow: "end", primary: true });
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("editor\nfooter", 0, 0), basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();
		const view = () => terminal.getViewport().map((line) => line.trimEnd());
		assert.ok(!view().some((line) => line.startsWith("pinned:")), view().join("\n"));

		transcript.scrollTo(5);
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(view().slice(0, 4), ["pinned: › second prompt", "b2", "b3", "b4"]);

		transcript.scrollTo(4);
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(view().slice(0, 2), ["› second prompt", "b1"]);

		transcript.scrollTo(2);
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(view().slice(0, 2), ["pinned: › first prompt", "a3"]);
		transcript.scrollTo(1);
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(view().slice(0, 2), ["pinned: › first prompt", "a2"]);

		transcript.scrollTo(0);
		tui.requestRender();
		await terminal.waitForRender();
		assert.strictEqual(view()[0], "› first prompt");

		transcript.scrollToEnd();
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(!view().some((line) => line.startsWith("pinned:")));
		tui.stop();
	});

	it("reveals a transcript search match that would otherwise be hidden under the pinned prompt (#5243)", async () => {
		const mark = "\x1b]133;A\x07";
		const rows = [
			`${mark}› fix the parser`,
			"needle on row one",
			"line 2",
			"line 3",
			"second target row",
			"line 5",
			"line 6",
			"line 7",
		];
		const terminal = new VirtualTerminal(60, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollPinnedPrompt: { isPrompt: (row) => row.startsWith(mark), render: (row) => `↑ ${row}` },
		});
		const transcript = new ScrollView(new Text(rows.join("\n"), 0, 0), { follow: "end", primary: true });
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("editor\nfooter", 0, 0), basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		transcript.scrollTo(1);
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(terminal.getViewport()[0]?.startsWith("↑ › fix the parser"));

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("1/1")));
		assert.ok(terminal.getViewport()[0]?.includes("needle on row one"));

		transcript.scrollTo(2);
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(terminal.getViewport()[0]?.startsWith("↑ › fix the parser"));

		transcript.scrollTo(1);
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(terminal.getViewport()[0]?.includes("needle on row one"));
		tui.stop();
	});

	it("keeps the jump-to-end indicator centered as the auto scrollbar hides and reappears", async () => {
		// Regression test for #9136: auto scrollbar visibility must not move the indicator.
		const terminal = new VirtualTerminal(80, 6);
		const label = " ↓ Jump to latest message · End ";
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => label,
		});
		const transcript = new ScrollView(
			new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true, scrollbar: "auto", scrollbarHideDelayMs: 0 },
		);
		tui.setLayoutRoot(transcript);
		tui.start();
		try {
			await terminal.waitForRender();

			// Scrolling over the track keeps the scrollbar visible until the pointer leaves.
			terminal.sendInput("\x1b[<64;80;1M");
			await terminal.waitForRender();
			assert.strictEqual(transcript.isScrollbarVisible, true);
			assert.strictEqual(transcript.isFollowingEnd, false);
			const scrollTop = transcript.scrollTop;
			const visibleColumn = terminal.getViewport()[5].indexOf(label);

			// Leaving the track lets the auto-hide timer expire without changing the content.
			terminal.sendInput("\x1b[<35;79;1M");
			await terminal.waitForRender();
			assert.strictEqual(transcript.isScrollbarVisible, false);
			assert.strictEqual(transcript.scrollTop, scrollTop);
			const hiddenColumn = terminal.getViewport()[5].indexOf(label);

			terminal.sendInput("\x1b[<35;80;1M");
			await terminal.waitForRender();
			assert.strictEqual(transcript.isScrollbarVisible, true);
			assert.strictEqual(transcript.scrollTop, scrollTop);
			const revealedColumn = terminal.getViewport()[5].indexOf(label);

			assert.deepStrictEqual([visibleColumn, hiddenColumn, revealedColumn], [24, 24, 24]);
		} finally {
			tui.stop();
		}
	});

	it("leaves the scrollbar visible and clickable when the jump-to-end indicator spans the transcript", async () => {
		// Regression coverage for #9136: centering must not paint or capture clicks over the scrollbar.
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => "↓".repeat(30),
		});
		const transcript = new ScrollView(
			new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true, scrollbar: "always" },
		);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("editor\nfooter", 0, 0), basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);

		// The indicator must not intercept a press on the scrollbar's last column.
		assert.strictEqual(terminal.getViewport()[3], `${"↓".repeat(29)}┃`);
		terminal.sendInput("\x1b[<0;30;4M");
		terminal.sendInput("\x1b[<0;30;4m");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);
		tui.stop();
	});

	it("never shows the jump-to-end indicator for a primary scroll view without follow-end", async () => {
		const terminal = new VirtualTerminal(30, 3);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => " ↓ Jump to end ",
		});
		const transcript = new ScrollView(new Text("one\ntwo\nthree\nfour\nfive", 0, 0), { primary: true });
		tui.setLayoutRoot(transcript);
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(transcript.isFollowingEnd, false);
		assert.ok(!terminal.getViewport().some((line) => line.includes("Jump to end")));
		tui.stop();
	});

	it("keeps an explicit dock fixed while the transcript scrolls", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const transcriptText = new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		const transcript = new ScrollView(transcriptText, { follow: "end", primary: true });
		const dock = new VStack([new Text("editor", 0, 0), new Text("footer", 0, 0)]);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: dock, basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "editor", "footer"],
		);

		// Wheel over the dock falls back to the primary transcript scroll view.
		terminal.sendInput("\x1b[<64;1;6M");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 4", "line 5", "line 6", "line 7", "editor", "footer"],
		);
		assert.strictEqual(transcript.isFollowingEnd, false);

		transcriptText.setText(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"));
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 4", "line 5", "line 6", "line 7", "editor", "footer"],
		);

		tui.scrollToBottom();
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 7", "line 8", "line 9", "line 10", "editor", "footer"],
		);
		tui.stop();
	});

	it("invalidates overlays with an explicit layout root", () => {
		const tui = new TuiAltScreen(new VirtualTerminal());
		const overlay = new Text("overlay", 0, 0);
		let invalidated = false;
		overlay.invalidate = () => {
			invalidated = true;
		};
		tui.setLayoutRoot(new Text("root", 0, 0));
		tui.showOverlay(overlay);

		tui.invalidate();

		assert.strictEqual(invalidated, true);
		tui.stop();
	});

	it("routes wheel input to the scroll view under the pointer", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const left = new ScrollView(new Text("a1\na2\na3\na4\na5\na6\na7", 0, 0), {
			follow: "end",
			primary: true,
		});
		const right = new ScrollView(new Text("b1\nb2\nb3\nb4\nb5\nb6\nb7", 0, 0), { follow: "end" });
		tui.setLayoutRoot(
			new HStack([
				{ component: left, basis: 10, shrink: 0 },
				{ component: right, basis: 10, shrink: 0 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<64;15;1M");
		await terminal.waitForRender();
		assert.strictEqual(left.scrollTop, 3);
		assert.strictEqual(right.scrollTop, 2);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["a4        b3", "a5        b4", "a6        b5", "a7        b6"],
		);
		tui.stop();
	});

	it("scrolls faster while Alt is held during wheel input", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const text = new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		tui.addChild(text);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 8);

		// Alt modifier sets bit 8 on the wheel button (72 = 64 + 8).
		terminal.sendInput("\x1b[<72;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 3);
		tui.stop();
	});

	it("does not vertically redispatch misses through horizontal layout containers", async () => {
		const terminal = new VirtualTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		let selections = 0;
		const list = new SelectList(
			[
				{ value: "a", label: "A" },
				{ value: "b", label: "B" },
			],
			2,
			{
				selectedPrefix: (text) => text,
				selectedText: (text) => text,
				description: (text) => text,
				scrollInfo: (text) => text,
				noMatch: (text) => text,
			},
		);
		list.onSelect = () => {
			selections += 1;
		};
		tui.setLayoutRoot(
			new HStack([
				{ component: list, basis: 10 },
				{ component: new Text("plain", 0, 0), basis: 10 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;15;1M");
		terminal.sendInput("\x1b[<0;15;1m");
		await terminal.waitForRender();
		assert.strictEqual(selections, 0);
		tui.stop();
	});

	it("uses button-motion tracking inside terminal multiplexers", () => {
		const environmentKeys = ["TMUX", "ZELLIJ", "STY", "TERM"] as const;
		const previousEnvironment = new Map(environmentKeys.map((key) => [key, process.env[key]]));
		try {
			for (const key of environmentKeys) delete process.env[key];
			process.env.TERM = "xterm-256color";
			const directTerminal = new RecordingTerminal();
			const directTui = new TuiAltScreen(directTerminal);
			directTui.start();
			const directWrites = directTerminal.events
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(directWrites.includes("\x1b[?1003h"));
			directTui.stop();

			const multiplexers = [
				{ name: "tmux environment", environment: { TMUX: "/tmp/tmux/default,1,0" } },
				{ name: "tmux TERM", environment: { TERM: "tmux-256color" } },
				{ name: "Zellij environment", environment: { ZELLIJ: "0" } },
				{ name: "Screen environment", environment: { STY: "123.session" } },
				{ name: "Screen TERM", environment: { TERM: "screen-256color" } },
			];
			for (const { name, environment } of multiplexers) {
				for (const key of environmentKeys) delete process.env[key];
				for (const [key, value] of Object.entries(environment)) process.env[key] = value;
				const terminal = new RecordingTerminal();
				const tui = new TuiAltScreen(terminal);
				tui.start();
				const writes = terminal.events
					.filter((event): event is { type: "write"; data: string } => event.type === "write")
					.map((event) => event.data)
					.join("");
				assert.ok(writes.includes("\x1b[?1002h"), `${name} should enable button-motion tracking`);
				assert.ok(!writes.includes("\x1b[?1003h"), `${name} should not enable all-motion tracking`);
				assert.ok(writes.includes("\x1b[?1006h"), `${name} should enable SGR mouse encoding`);
				tui.stop();
			}
		} finally {
			for (const key of environmentKeys) {
				const value = previousEnvironment.get(key);
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("invokes the right-click paste handler only on Windows outside VS Code", () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		const termProgram = process.env.TERM_PROGRAM;
		assert.ok(platformDescriptor);
		const terminal = new VirtualTerminal();
		let pasteCount = 0;
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			onRightClickPaste: () => {
				pasteCount += 1;
			},
		});
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			delete process.env.TERM_PROGRAM;
			tui.start();
			terminal.sendInput("\x1b[<2;1;1M");
			terminal.sendInput("\x1b[<2;1;1m");
			assert.strictEqual(pasteCount, 1);

			process.env.TERM_PROGRAM = "vscode";
			terminal.sendInput("\x1b[<2;1;1M");
			assert.strictEqual(pasteCount, 1);

			Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
			delete process.env.TERM_PROGRAM;
			terminal.sendInput("\x1b[<2;1;1M");
			assert.strictEqual(pasteCount, 1);
		} finally {
			tui.stop();
			Object.defineProperty(process, "platform", platformDescriptor);
			if (termProgram === undefined) delete process.env.TERM_PROGRAM;
			else process.env.TERM_PROGRAM = termProgram;
		}
	});

	it("reveals an auto scrollbar when the pointer enters its hidden track", async () => {
		const terminal = new RecordingTerminal(10, 5);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "auto", scrollbarHideDelayMs: 20 },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(scrollView.isScrollbarVisible, false);

		terminal.sendInput("\x1b[<35;10;3M");
		await terminal.waitForRender();
		assert.strictEqual(scrollView.isScrollbarVisible, true);
		assert.strictEqual(scrollView.isScrollbarActive, true);
		assert.ok(terminal.getViewport().some((line) => /[│█]/.test(line)));

		terminal.sendInput("\x1b[<35;9;3M");
		await new Promise((resolve) => setTimeout(resolve, 40));
		await terminal.waitForRender();
		assert.strictEqual(scrollView.isScrollbarVisible, false);
		tui.stop();
	});

	it("jumps to a scrollbar track position and continues dragging from there", async () => {
		const terminal = new RecordingTerminal(10, 10);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "always" },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(scrollView.scrollTop, 0);

		terminal.sendInput("\x1b[<0;10;6M");
		await terminal.waitForRender();
		assert.strictEqual(scrollView.scrollTop, 20);

		terminal.sendInput("\x1b[<32;10;10M");
		await terminal.waitForRender();
		assert.strictEqual(scrollView.scrollTop, 40);

		terminal.sendInput("\x1b[<0;10;10m");
		await terminal.waitForRender();
		assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")));
		tui.stop();
	});

	// #9758: wheel line counts can change at runtime; Alt keeps its multiplier.
	it("applies runtime wheel line count updates", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { wheelScrollLines: 3 });
		const deltas: Array<number | undefined> = [];
		tui.addChild(
			new MouseRegion(new Text("wheel target", 0, 0), (event) => {
				if (event.type !== "wheel") return undefined;
				deltas.push(event.wheelDelta);
				return { handled: true };
			}),
		);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<64;1;1M");
			tui.setWheelScrollLines(2);
			terminal.sendInput("\x1b[<65;1;1M");
			terminal.sendInput("\x1b[<72;1;1M");
			assert.deepStrictEqual(deltas, [-3, 2, -10]);
		} finally {
			tui.stop();
		}
	});

	it("chains unused wheel delta to an outer scroll view", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { wheelScrollLines: 3 });
		const inner = new ScrollView(new Text("i1\ni2\ni3\ni4\ni5\ni6", 0, 0));
		const outer = new ScrollView(
			new VStack([{ component: inner, basis: 2 }, new Text("tail1\ntail2\ntail3\ntail4\ntail5", 0, 0)]),
			{ primary: true },
		);
		tui.setLayoutRoot(outer);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<65;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(inner.scrollTop, 3);
		assert.strictEqual(outer.scrollTop, 0);

		terminal.sendInput("\x1b[<65;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(inner.scrollTop, 4);
		assert.strictEqual(outer.scrollTop, 2);
		tui.stop();
	});

	it("supports configurable keyboard viewport navigation with four rows of page overlap", async () => {
		const terminal = new VirtualTerminal(20, 8);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[57421u");
		terminal.sendInput("\x1b[57421;1:3u");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8"],
		);

		terminal.sendInput("\x1b[57422u");
		terminal.sendInput("\x1b[57422;1:3u");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "line 9", "line 10", "line 11", "line 12"],
		);

		terminal.sendInput("\x1b[7^");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8"],
		);

		terminal.sendInput("\x1b[8^");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "line 9", "line 10", "line 11", "line 12"],
		);

		tui.stop();
	});

	it("searches normalized rendered transcript text across rows", () => {
		assert.deepStrictEqual(findAltScreenSearchMatches(["alpha QUICK", "brown fox"], "quick brown"), [
			{
				segments: [
					{ row: 0, startCol: 6, endCol: 11 },
					{ row: 1, startCol: 0, endCol: 5 },
				],
			},
		]);
	});

	it("maps normalized ASCII and Unicode search matches back to rendered columns", () => {
		assert.deepStrictEqual(findAltScreenSearchMatches(["\x1b[31mfoo  bar\x1b[0m", "A界🙂éZ"], "oo   bar\nA界🙂é"), [
			{
				segments: [
					{ row: 0, startCol: 1, endCol: 3 },
					{ row: 0, startCol: 5, endCol: 8 },
					{ row: 1, startCol: 0, endCol: 6 },
				],
			},
		]);
	});

	it("reuses indexed transcript matches until the query or rendered lines change", () => {
		const index = new AltScreenSearchIndex();
		const initial = index.search(["alpha needle", "omega"], "needle");
		assert.strictEqual(initial.changed, true);
		assert.strictEqual(initial.matches.length, 1);

		const cached = index.search(["alpha needle", "omega"], "needle");
		assert.strictEqual(cached.changed, false);
		assert.strictEqual(cached.matches, initial.matches);

		const changedQuery = index.search(["alpha needle", "omega"], "omega");
		assert.strictEqual(changedQuery.changed, true);
		assert.notStrictEqual(changedQuery.matches, initial.matches);
		assert.deepStrictEqual(changedQuery.matches[0]?.segments, [{ row: 1, startCol: 0, endCol: 5 }]);

		const changedLines = index.search(["alpha needle", "no match"], "omega");
		assert.strictEqual(changedLines.changed, true);
		assert.deepStrictEqual(changedLines.matches, []);
	});

	it("renders transcript search with a muted placeholder and right-aligned controls", () => {
		const component = new AltScreenSearchComponent(() => {});
		const rendered = component.render(48);
		const lines = rendered.map((line) => stripTerminalSequences(line));

		assert.strictEqual(lines.length, 3);
		assert.ok(lines.every((line) => visibleWidth(line) === 48));
		assert.match(lines[0] ?? "", /^┌─+┐$/);
		assert.match(lines[1] ?? "", /^│ Find in transcript +│$/);
		assert.ok(rendered[1]?.includes("\x1b[2m"));
		assert.match(lines[2] ?? "", /^└─+ ↑ Shift\+Enter · ↓ Enter ─┘$/);
		const controls = lines[2] ?? "";
		assert.strictEqual(component.getNavigationDirectionAt(2, controls.indexOf("↑")), -1);
		assert.strictEqual(component.getNavigationDirectionAt(2, controls.indexOf("Shift+Enter") + 5), -1);
		assert.strictEqual(component.getNavigationDirectionAt(2, controls.indexOf("·")), undefined);
		assert.strictEqual(component.getNavigationDirectionAt(2, controls.indexOf("↓")), 1);
		assert.strictEqual(component.getNavigationDirectionAt(2, controls.lastIndexOf("Enter") + 2), 1);

		component.handleInput("n");
		component.setResult(0, 2);
		const populatedRender = component.render(48);
		const populated = populatedRender.map((line) => stripTerminalSequences(line));
		assert.ok(populated[1]?.includes("n"));
		assert.ok(populated[1]?.includes("1/2"));
		assert.ok(populatedRender[1]?.includes("\x1b[2m 1/2 \x1b[22m"));
		assert.ok(!populated.some((line) => line.includes("Find in transcript")));
	});

	it("navigates transcript search with hoverable arrow buttons and toggles it with its shortcut", async () => {
		const terminal = new RecordingTerminal(120, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			searchNavigationButtonStyle: (text, hovered) => `${hovered ? "\x1b[45m" : "\x1b[44m"}${text}\x1b[49m`,
		});
		tui.addChild(new Text("needle one\nmiddle\nneedle two\nend", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();
		let viewport = terminal.getViewport();
		assert.ok(viewport.some((line) => line.includes("1/2")));
		assert.ok(viewport.some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));

		let arrowRow = viewport.findIndex((line) => line.includes("↑") && line.includes("↓"));
		let arrowColumn = viewport[arrowRow]?.lastIndexOf("Enter") ?? -1;
		assert.ok(arrowRow >= 0 && arrowColumn >= 0);
		const hoverEventCount = terminal.events.length;
		terminal.sendInput(`\x1b[<35;${arrowColumn + 1};${arrowRow + 1}M`);
		await terminal.waitForRender();
		assert.ok(
			terminal.events
				.slice(hoverEventCount)
				.some((event) => event.type === "write" && event.data.includes("\x1b[45m↓ Enter\x1b[49m")),
		);
		terminal.sendInput(`\x1b[<0;${arrowColumn + 1};${arrowRow + 1}M`);
		await terminal.waitForRender();
		viewport = terminal.getViewport();
		assert.ok(viewport.some((line) => line.includes("2/2")));
		assert.ok(viewport.some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));

		arrowRow = viewport.findIndex((line) => line.includes("↑") && line.includes("↓"));
		arrowColumn = (viewport[arrowRow]?.indexOf("Shift+Enter") ?? -3) + 3;
		assert.ok(arrowRow >= 0 && arrowColumn >= 0);
		terminal.sendInput(`\x1b[<0;${arrowColumn + 1};${arrowRow + 1}M`);
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("1/2")));
		assert.ok(terminal.getViewport().some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));

		terminal.sendInput("\x1b[102;6u");
		await terminal.waitForRender();
		assert.ok(!terminal.getViewport().some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));
		tui.stop();
	});

	it("does not treat transcript box drawing as search navigation buttons", async () => {
		const terminal = new VirtualTerminal(80, 10);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(
			new Text(
				[
					"needle one",
					"middle",
					"needle two",
					"filler",
					"┌────────────────────────────────────────┐",
					"│ box                                    │",
					"└────────────────────────────────────────┘",
					"end",
				].join("\n"),
				0,
				0,
			),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();
		let viewport = terminal.getViewport();
		assert.ok(viewport.some((line) => line.includes("1/2")));
		assert.ok(!viewport.some((line) => line.includes("2/2")));

		const boxBottomRow = viewport.findIndex((line) => line.startsWith("└"));
		assert.ok(boxBottomRow >= 0);
		terminal.sendInput(`\x1b[<0;24;${boxBottomRow + 1}M`);
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		assert.ok(viewport.some((line) => line.includes("1/2")));
		assert.ok(!viewport.some((line) => line.includes("2/2")));
		tui.stop();
	});

	it("uses configured styles for current and non-current search matches", async () => {
		const terminal = new RecordingTerminal(60, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			searchMatchStyle: (text) => `\x1b[41m${text}\x1b[49m`,
			searchCurrentMatchStyle: (text) => `\x1b[42m${text}\x1b[49m`,
		});
		tui.addChild(new Text("needle first\nmiddle\nneedle second\nend", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();

		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[42mneedle\x1b[49m")),
		);
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[41mneedle\x1b[49m")),
		);
		tui.stop();
	});

	it("searches the transcript with Ctrl+Shift+F and restores editor focus on close", async () => {
		const terminal = new RecordingTerminal(60, 8);
		const tui = new TuiAltScreen(terminal);
		const transcriptText = new Text(
			Array.from({ length: 12 }, (_, index) => {
				if (index === 4) return "line 5 needle one";
				if (index === 9) return "line 10 needle two";
				return `line ${index + 1}`;
			}).join("\n"),
			0,
			0,
		);
		const transcript = new ScrollView(transcriptText, { follow: "end", primary: true });
		const editorInputs: string[] = [];
		const editor = {
			focused: false,
			render: () => ["editor"],
			invalidate: () => {},
			handleInput: (data: string) => editorInputs.push(data),
		};
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: editor, basis: 1, shrink: 0 },
			]),
		);
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);
		assert.ok(terminal.getViewport().some((line) => line.includes("2/2")));
		assert.ok(terminal.getViewport().some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));
		assert.ok(terminal.getViewport().some((line) => line.includes("line 10 needle two")));
		assert.deepStrictEqual(editorInputs, []);
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[1;7mneedle\x1b[22;27m")),
		);

		for (let index = 0; index < 6; index++) terminal.sendInput("\x1b[<64;1;4M");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 0);
		assert.ok(terminal.getViewport().some((line) => line.includes("needle") && line.includes("2/2")));

		terminal.sendInput("\x07");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("1/2")));
		assert.ok(terminal.getViewport().some((line) => line.includes("line 5 needle one")));

		terminal.sendInput("\x1b[103;6u");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("2/2")));
		assert.ok(terminal.getViewport().some((line) => line.includes("line 10 needle two")));

		terminal.sendInput("\x1b");
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.ok(!terminal.getViewport().some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));
		assert.deepStrictEqual(editorInputs, ["x"]);

		tui.stop();
	});

	it("scrolls the transcript by half a page with custom bindings", async () => {
		const originalKeybindings = getKeybindings();
		const terminal = new VirtualTerminal(20, 10);
		const tui = new TuiAltScreen(terminal);
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, {
				"tui.altScreen.halfPageUp": "ctrl+u",
				"tui.altScreen.halfPageDown": "ctrl+d",
			}),
		);
		try {
			tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
			tui.start();
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);

			terminal.sendInput("\x15");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 15);

			terminal.sendInput("\x04");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);
		} finally {
			tui.stop();
			setKeybindings(originalKeybindings);
		}
	});

	it("scrolls the transcript by one line with custom bindings", async () => {
		const originalKeybindings = getKeybindings();
		const terminal = new VirtualTerminal(20, 10);
		const tui = new TuiAltScreen(terminal);
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, {
				"tui.altScreen.lineUp": "ctrl+y",
				"tui.altScreen.lineDown": "ctrl+e",
			}),
		);
		try {
			tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
			tui.start();
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);

			terminal.sendInput("\x19");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 19);

			terminal.sendInput("\x05");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);
		} finally {
			tui.stop();
			setKeybindings(originalKeybindings);
		}
	});

	it("routes Home and End to the focused component and Ctrl+Home/End to the transcript", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const transcript = new ScrollView(
			new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true },
		);
		const editorInputs: string[] = [];
		const editor = {
			focused: false,
			render: () => ["editor"],
			invalidate: () => {},
			handleInput: (data: string) => editorInputs.push(data),
		};
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: editor, basis: 1, shrink: 0 },
			]),
		);
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender();

		const bottom = transcript.scrollTop;
		assert.ok(bottom > 0);

		// #10314: unmodified Home/End belong to the editor in every UI mode.
		const editorKeys = ["\x1bOH", "\x1b[F", "\x1b[57423u", "\x1b[5;5~", "\x1b[6;5~"];
		for (const input of editorKeys) terminal.sendInput(input);
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, bottom);
		assert.deepStrictEqual(editorInputs, editorKeys);

		terminal.sendInput("\x1b[1;5H");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 0);

		terminal.sendInput("\x1b[1;5F");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, bottom);
		assert.strictEqual(transcript.isFollowingEnd, true);

		terminal.sendInput("\x1b[57423;5u");
		terminal.sendInput("\x1b[57423;5:3u");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 0);

		terminal.sendInput("\x1b[6~");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 1);
		assert.deepStrictEqual(editorInputs, editorKeys);

		tui.stop();
	});

	it("jumps between OSC 133 semantic prompt markers", async () => {
		const terminal = new VirtualTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(
			new Text(
				[1, 2, 3, 4].flatMap((message) => [`${OSC133_ZONE_START}message ${message}`, "detail"]).join("\n"),
				0,
				0,
			),
		);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 5);

		terminal.sendInput("\x1b[57419;6u");
		terminal.sendInput("\x1b[57419;6:3u");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 4);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 3");

		terminal.sendInput("\x1b[1;6A");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 2);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 2");

		terminal.sendInput("\x1b[57420;6u");
		terminal.sendInput("\x1b[57420;6:3u");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 4);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 3");

		terminal.sendInput("\x1b[1;6B");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 5);
		assert.strictEqual(terminal.getViewport()[1]?.trimEnd(), "message 4");
		assert.strictEqual(tui.isFollowingOutput, true);

		tui.stop();
	});

	it("does not emit Kitty graphics commands or OSC 133 zones in iTerm2", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			tui.addChild({
				render: () => ["\x1b]133;B\x07\x1b]133;C\x07\x1b]133;A\x07content"],
				invalidate: () => {},
			});
			tui.addChild(
				new Image(
					"AAAA",
					"image/png",
					{ fallbackColor: (value) => value },
					{ filename: "example.png" },
					{ widthPx: 10, heightPx: 10 },
				),
			);
			tui.start();
			await terminal.waitForRender();
			tui.stop();
			assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b_G")));
			assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]133;")));
			assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]1337;File=")));
			assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("[Image:")));
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("clears stale iTerm2 image placements when they leave the viewport", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			const imageLine = "\x1b]1337;File=inline=1;width=2;height=auto:AAAA\x07";
			tui.addChild({
				render: () => [imageLine, "", "", "after", "more", "end"],
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender();
			tui.scrollToTop();
			await terminal.waitForRender();
			const eventCount = terminal.events.length;

			tui.scrollBy(1);
			await terminal.waitForRender();
			assert.ok(
				terminal.events.slice(eventCount).some((event) => event.type === "write" && event.data.includes("\x1b[2J")),
			);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("crops a Kitty image whose first line is above the viewport", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const imageId = 123;
		const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
		registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
		tui.addChild({
			render: () => ["before", imageLine, "", "", "after", "end"],
			invalidate: () => {},
		});
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(tui.viewportTop, 3);
		assert.ok(
			terminal.events.some(
				(event) => event.type === "write" && event.data.includes("i=123") && event.data.includes("y=66,h=34,r=1"),
			),
		);

		tui.stop();
	});

	it("crops a Kitty image in a padded, colored box whose first line is above the viewport", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const imageId = 11271;
		const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
		registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
		const box = new Box(1, 0, (text: string) => `\x1b[44m${text}\x1b[49m`);
		box.addChild({ render: () => [imageLine, "", ""], invalidate: () => {} });
		tui.addChild({ render: () => ["before"], invalidate: () => {} });
		tui.addChild(box);
		tui.addChild({ render: () => ["after", "end"], invalidate: () => {} });
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(tui.viewportTop, 3);
		assert.ok(
			terminal.events.some(
				(event) => event.type === "write" && event.data.includes("i=11271") && event.data.includes("y=66,h=34,r=1"),
			),
		);

		tui.stop();
	});

	it("crops a Kitty image whose placeholder rows contain text when its first line is above the viewport", async () => {
		// Regression test for #11271: borders or side-by-side text on placeholder rows stopped the search.
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const imageId = 11272;
		const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
		registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
		tui.addChild({ render: () => ["before", imageLine, "   | side", "   | side"], invalidate: () => {} });
		tui.addChild({ render: () => ["after", "end"], invalidate: () => {} });
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(tui.viewportTop, 3);
		assert.ok(
			terminal.events.some(
				(event) => event.type === "write" && event.data.includes("i=11272") && event.data.includes("y=66,h=34,r=1"),
			),
		);

		tui.stop();
	});

	it("uploads an image another process drew once, at any size, and again only when its picture changes", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const imageId = 6_971_900;
			const drawnElsewhere = (payload: string, columns: number, rows: number) => [
				encodeKitty(`${pngHeaderBase64(90, 180)}${payload}`, { columns, rows, imageId, moveCursor: false }),
				...Array.from({ length: rows - 1 }, () => ""),
				"after",
			];
			let content: string[] = [];
			const terminal = new KittyPlacementTerminal(20, 8);
			const tui = new TuiAltScreen(terminal);
			const transcript = new ScrollView({ render: () => content, invalidate: () => {} }, { primary: true });
			tui.setLayoutRoot(
				new VStack([
					{ component: transcript, basis: 0, grow: 1, minSize: 1 },
					{ component: new Text("dock", 0, 0), basis: "auto" },
				]),
			);
			const arrive = (lines: string[]) => {
				registerKittyImageLines(lines);
				content = ["before", ...lines];
				tui.renderNow(true);
			};
			tui.start();

			arrive(drawnElsewhere("A".repeat(9_000), 2, 3));
			arrive(drawnElsewhere("A".repeat(9_000), 2, 3));
			arrive(drawnElsewhere("A".repeat(9_000), 4, 5));
			assert.deepStrictEqual(terminal.uploads, [imageId]);

			arrive(drawnElsewhere("B".repeat(9_000), 4, 5));
			arrive(drawnElsewhere("B".repeat(9_000), 4, 5));
			assert.deepStrictEqual(terminal.uploads, [imageId, imageId]);
			assert.deepStrictEqual(
				terminal.placements.map((placement) => [placement.imageId, placement.row, placement.rows]),
				[[imageId, 1, 5]],
			);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("keeps exactly the visible rows of a Kitty image on screen at every scroll offset, wherever it was rendered", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			let nextImageId = 6_970_500;
			for (const renderedElsewhere of [false, true]) {
				for (const imageRows of [1, 2, 3, 5]) {
					for (const rowsAbove of [0, 2, 5]) {
						for (const height of [3, 4, 7]) {
							for (const dockRows of [1, 2]) {
								const imageId = nextImageId++;
								if (!renderedElsewhere) {
									registerKittyImageMetadata({
										imageId,
										columns: 2,
										rows: imageRows,
										widthPx: 90,
										heightPx: 180,
									});
								}
								const imageLine = encodeKitty(renderedElsewhere ? pngHeaderBase64(90, 180) : "AAAA", {
									columns: 2,
									rows: imageRows,
									imageId,
									moveCursor: false,
								});
								const content = [
									...Array.from({ length: rowsAbove }, (_, index) => `above ${index}`),
									imageLine,
									...Array.from({ length: imageRows - 1 }, () => ""),
									"below 0",
									"below 1",
								];
								const terminal = new KittyPlacementTerminal(20, height);
								const tui = new TuiAltScreen(terminal);
								const transcript = new ScrollView(
									{ render: () => content, invalidate: () => {} },
									{ primary: true },
								);
								const dock = Array.from({ length: dockRows }, (_, index) => `dock ${index}`).join("\n");
								tui.setLayoutRoot(
									new VStack([
										{ component: transcript, basis: 0, grow: 1, minSize: 1 },
										{ component: new Text(dock, 0, 0), basis: "auto" },
									]),
								);
								tui.start();
								tui.renderNow();
								const viewportRows = height - dockRows;
								const maxScrollTop = Math.max(0, content.length - viewportRows);
								const sweep = Array.from({ length: maxScrollTop + 1 }, (_, offset) => offset);
								const jumps = sweep.flatMap((offset) => [maxScrollTop - offset, offset]);
								for (const scrollTop of [...sweep, ...sweep.slice().reverse(), ...jumps]) {
									transcript.scrollTo(scrollTop);
									tui.renderNow();
									const anchor = rowsAbove - scrollTop;
									const firstVisible = Math.max(anchor, 0);
									const endVisible = Math.min(anchor + imageRows, viewportRows);
									assert.deepStrictEqual(
										terminal.placements.map((placement) => [placement.row, placement.rows]),
										endVisible > firstVisible ? [[firstVisible, endVisible - firstVisible]] : [],
										JSON.stringify({ renderedElsewhere, imageRows, rowsAbove, height, dockRows, scrollTop }),
									);
								}
								tui.stop();
							}
						}
					}
				}
			}
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("never shows a Kitty image under an overlay, and places it again once the overlay closes", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const height = 6;
			const overlays: { name: string; options: OverlayOptions; lines: number; rows: number[] }[] = [
				{
					name: "full-screen view",
					options: { anchor: "center", width: "100%", maxHeight: "100%", margin: 0 },
					lines: height,
					rows: [0, 1, 2, 3, 4, 5],
				},
				{ name: "top row", options: { row: 0, col: 0, width: 8 }, lines: 1, rows: [0] },
				{ name: "narrow box", options: { row: 3, col: 10, width: 8 }, lines: 2, rows: [3, 4] },
				{ name: "bottom toast", options: { anchor: "bottom-left", width: "100%" }, lines: 1, rows: [5] },
				{ name: "empty view", options: { row: 1, col: 0, width: 8 }, lines: 0, rows: [] },
			];
			let nextImageId = 7_480_100;
			for (const imageRows of [1, 3]) {
				for (const anchor of [0, 2, 3]) {
					for (const overlay of overlays) {
						const imageId = nextImageId++;
						registerKittyImageMetadata({ imageId, columns: 2, rows: imageRows, widthPx: 90, heightPx: 180 });
						const imageLine = encodeKitty("AAAA", { columns: 2, rows: imageRows, imageId, moveCursor: false });
						const content = Array.from({ length: height }, (_, row) =>
							row === anchor ? imageLine : row > anchor && row < anchor + imageRows ? "" : `chat ${row}`,
						);
						const terminal = new KittyPlacementTerminal(20, height);
						const tui = new TuiAltScreen(terminal);
						tui.setLayoutRoot({ render: () => content, invalidate: () => {} });
						tui.start();
						tui.renderNow();
						const shown = [[anchor, imageRows]];
						const context = JSON.stringify({ imageRows, anchor, overlay: overlay.name });
						assert.deepStrictEqual(placementsOf(terminal), shown, context);

						const overlayLines = Array.from({ length: overlay.lines }, (_, index) => `view ${index}`);
						const handle = tui.showOverlay({ render: () => overlayLines, invalidate: () => {} }, overlay.options);
						tui.renderNow();
						const covered = overlay.rows.some((row) => row >= anchor && row < anchor + imageRows);
						assert.deepStrictEqual(placementsOf(terminal), covered ? [] : shown, context);
						const viewport = await terminal.flushAndGetViewport();
						overlay.rows.forEach((row, index) => {
							assert.ok(viewport[row]?.includes(`view ${index}`), `${context} row ${row}: ${viewport[row]}`);
						});

						handle.hide();
						tui.renderNow();
						assert.deepStrictEqual(placementsOf(terminal), shown, context);
						assert.deepStrictEqual(
							(await terminal.flushAndGetViewport()).map((line) => line.trimEnd()),
							content.map((line) => (line === imageLine ? "" : line)),
							context,
						);
						tui.stop();
					}
				}
			}
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("keeps an image that arrives under a full-screen overlay hidden until the overlay closes", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const imageId = 7_480_200;
			registerKittyImageMetadata({ imageId, columns: 2, rows: 2, widthPx: 90, heightPx: 180 });
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 2, imageId, moveCursor: false });
			let content = ["chat 0", "chat 1", "chat 2", "chat 3"];
			const terminal = new KittyPlacementTerminal(20, 4);
			const tui = new TuiAltScreen(terminal);
			tui.setLayoutRoot({ render: () => content, invalidate: () => {} });
			tui.start();
			tui.renderNow();
			const handle = tui.showOverlay(
				{ render: () => ["view 0", "view 1", "view 2", "view 3"], invalidate: () => {} },
				{ anchor: "center", width: "100%", maxHeight: "100%", margin: 0 },
			);
			tui.renderNow();

			content = ["chat 0", imageLine, "", "chat 3"];
			tui.requestRender();
			tui.renderNow();
			assert.deepStrictEqual(placementsOf(terminal), []);
			assert.deepStrictEqual(
				(await terminal.flushAndGetViewport()).map((line) => line.trimEnd()),
				["view 0", "view 1", "view 2", "view 3"],
			);

			terminal.resize(20, 5);
			tui.renderNow();
			assert.deepStrictEqual(placementsOf(terminal), []);

			handle.hide();
			tui.renderNow();
			assert.deepStrictEqual(placementsOf(terminal), [[1, 2]]);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("does not draw an iTerm2 image over an overlay that covers its rows", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 4);
			const tui = new TuiAltScreen(terminal);
			const imageLine = "\x1b[2A\x1b]1337;File=inline=1;width=2;height=3:AAAA\x07";
			tui.setLayoutRoot({ render: () => ["", "", imageLine, "chat 3"], invalidate: () => {} });
			tui.start();
			tui.renderNow();
			const writes = (from: number) =>
				terminal.events
					.slice(from)
					.map((event) => (event.type === "write" ? event.data : ""))
					.join("");
			assert.ok(writes(0).includes("\x1b]1337;File="));

			const opened = terminal.events.length;
			const handle = tui.showOverlay(
				{ render: () => ["view 0"], invalidate: () => {} },
				{ row: 0, col: 0, width: "100%" },
			);
			tui.renderNow();
			const openWrites = writes(opened);
			assert.ok(!openWrites.includes("\x1b]1337;File="));
			assert.ok(openWrites.includes("\x1b[2J"));
			assert.strictEqual((await terminal.flushAndGetViewport())[0]?.trimEnd(), "view 0");

			const closed = terminal.events.length;
			handle.hide();
			tui.renderNow();
			assert.ok(writes(closed).includes("\x1b]1337;File="));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("hides an image an overlay draws when a higher overlay covers its rows", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const imageId = 7_480_300;
			registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 90, heightPx: 180 });
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
			const terminal = new KittyPlacementTerminal(20, 5);
			const tui = new TuiAltScreen(terminal);
			tui.setLayoutRoot({ render: () => ["chat 0", "chat 1", "chat 2", "chat 3", "chat 4"], invalidate: () => {} });
			tui.start();
			tui.showOverlay(
				{ render: () => [imageLine, "", "", "view 3", "view 4"], invalidate: () => {} },
				{ anchor: "center", width: "100%", maxHeight: "100%", margin: 0 },
			);
			tui.renderNow();
			assert.deepStrictEqual(placementsOf(terminal), [[0, 3]]);

			const dialog = tui.showOverlay(
				{ render: () => ["dialog"], invalidate: () => {} },
				{ row: 2, col: 0, width: 10 },
			);
			tui.renderNow();
			assert.deepStrictEqual(placementsOf(terminal), []);
			assert.strictEqual((await terminal.flushAndGetViewport())[2]?.trimEnd(), "dialog");

			dialog.hide();
			tui.renderNow();
			assert.deepStrictEqual(placementsOf(terminal), [[0, 3]]);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("counts the rows an iTerm2 image covers from the screen's top when its cursor-up move reaches past it", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 6);
			const tui = new TuiAltScreen(terminal);
			const imageLine = "\x1b[4A\x1b]1337;File=inline=1;width=2;height=auto:AAAA\x07";
			const content = ["", "", "", "", imageLine, "after 5", "after 6", "after 7"];
			const transcript = new ScrollView({ render: () => content, invalidate: () => {} }, { primary: true });
			tui.setLayoutRoot(transcript);
			tui.start();
			tui.renderNow();
			transcript.scrollTo(2);
			tui.renderNow();
			assert.strictEqual((await terminal.flushAndGetViewport())[3]?.trimEnd(), "after 5");
			const writes = (from: number) =>
				terminal.events
					.slice(from)
					.map((event) => (event.type === "write" ? event.data : ""))
					.join("");
			assert.ok(writes(0).includes("\x1b]1337;File="));

			const opened = terminal.events.length;
			const handle = tui.showOverlay({ render: () => ["view"], invalidate: () => {} }, { row: 4, col: 0, width: 8 });
			tui.renderNow();
			const openWrites = writes(opened);
			assert.ok(openWrites.includes("\x1b[2J"));
			assert.ok(!openWrites.includes("\x1b]1337;File="));

			const closed = terminal.events.length;
			handle.hide();
			tui.renderNow();
			assert.ok(writes(closed).includes("\x1b]1337;File="));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("keeps the rest of a row when it hides an image that starts there", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const imageId = 7_480_400;
			registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 90, heightPx: 180 });
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });

			const besideText = new KittyPlacementTerminal(20, 4);
			const chat = new TuiAltScreen(besideText);
			chat.setLayoutRoot({ render: () => [`left ${imageLine}`, "", "", "chat 3"], invalidate: () => {} });
			chat.start();
			chat.renderNow();
			chat.showOverlay({ render: () => ["view"], invalidate: () => {} }, { row: 2, col: 0, width: 8 });
			chat.renderNow();
			assert.deepStrictEqual(placementsOf(besideText), []);
			assert.deepStrictEqual(
				(await besideText.flushAndGetViewport()).map((line) => line.trimEnd()),
				["left", "", "view", "chat 3"],
			);
			chat.stop();

			const overLower = new KittyPlacementTerminal(20, 4);
			const stacked = new TuiAltScreen(overLower);
			stacked.setLayoutRoot({ render: () => ["LEFT          RIGHT", "", "", ""], invalidate: () => {} });
			stacked.start();
			stacked.showOverlay({ render: () => [imageLine, "", ""], invalidate: () => {} }, { row: 0, col: 6, width: 6 });
			stacked.renderNow();
			assert.deepStrictEqual(placementsOf(overLower), [[0, 3]]);
			stacked.showOverlay({ render: () => ["dialog"], invalidate: () => {} }, { row: 1, col: 0, width: 10 });
			stacked.renderNow();
			assert.deepStrictEqual(placementsOf(overLower), []);
			const viewport = (await overLower.flushAndGetViewport()).map((line) => line.trimEnd());
			assert.ok(viewport[0]?.startsWith("LEFT") && viewport[0].endsWith("RIGHT"), viewport[0]);
			assert.strictEqual(viewport[1], "dialog");
			stacked.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("draws an overlay on the row of an iTerm2 image command that moved up past the image, and keeps the image under an overlay between them", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 4);
			const tui = new TuiAltScreen(terminal);
			const imageLine = "\x1b[2A\x1b]1337;File=inline=1;width=2;height=1:AAAA\x07";
			tui.setLayoutRoot({ render: () => ["chat 0", "", "", imageLine], invalidate: () => {} });
			tui.start();
			tui.renderNow();
			const opened = terminal.events.length;
			tui.showOverlay({ render: () => ["view"], invalidate: () => {} }, { row: 3, col: 0, width: 8 });
			tui.renderNow();
			const openWrites = terminal.events
				.slice(opened)
				.map((event) => (event.type === "write" ? event.data : ""))
				.join("");
			assert.ok(!openWrites.includes("\x1b]1337;File="));
			assert.strictEqual((await terminal.flushAndGetViewport())[3]?.trimEnd(), "view");
			tui.stop();

			const gap = new RecordingTerminal(20, 4);
			const between = new TuiAltScreen(gap);
			between.setLayoutRoot({ render: () => ["chat 0", "", "", imageLine], invalidate: () => {} });
			between.start();
			between.renderNow();
			const shown = gap.events.length;
			between.showOverlay({ render: () => ["view"], invalidate: () => {} }, { row: 2, col: 0, width: 8 });
			between.renderNow();
			const gapWrites = gap.events
				.slice(shown)
				.map((event) => (event.type === "write" ? event.data : ""))
				.join("");
			assert.ok(!gapWrites.includes("\x1b[2J"));
			assert.strictEqual((await gap.flushAndGetViewport())[2]?.trimEnd(), "view");
			between.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("redraws Kitty images after writes to covered rows", async () => {
		// Regression test for #10319: in WezTerm, a scrollbar update below an unchanged image anchor erased its cells.
		let tui: TuiAltScreen | undefined;
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 4);
			const imageId = 10319;
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
			registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
			let coveredLine = "";
			tui = new TuiAltScreen(terminal);
			tui.setLayoutRoot({
				render: () => [imageLine, coveredLine, "", "after"],
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender();
			const eventCount = terminal.events.length;

			coveredLine = "changed";
			tui.requestRender();
			await terminal.waitForRender();
			const redrawWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			const placementIndex = redrawWrites.indexOf("\x1b_Ga=p,q=2");
			assert.ok(redrawWrites.includes("\x1b_Ga=d,d=a,q=2\x1b\\"));
			assert.ok(placementIndex > redrawWrites.indexOf("changed"));
			assert.ok(!redrawWrites.includes("\x1b_Ga=T"));
		} finally {
			tui?.stop();
			resetCapabilitiesCache();
		}
	});

	it("draws Kitty images after clearing the rows they cover", async () => {
		// Regression test for #11835: Orca's xterm.js image addon stores images in cells, so clearing
		// the covered rows after the placement erased all but the first image row.
		let tui: TuiAltScreen | undefined;
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 5);
			const imageId = 11835;
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
			registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
			tui = new TuiAltScreen(terminal);
			tui.setLayoutRoot({ render: () => ["before", imageLine, "", "", "after"], invalidate: () => {} });
			tui.start();
			await terminal.waitForRender();

			const writes = terminal.events
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			const transmitIndex = writes.indexOf("\x1b_Ga=T");
			assert.ok(transmitIndex > writes.lastIndexOf("\x1b[4;1H\x1b[2K"));
			assert.ok(transmitIndex > writes.indexOf("after"));
		} finally {
			tui?.stop();
			resetCapabilitiesCache();
		}
	});

	it("reuses moved Kitty images without dropping HStack siblings", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 6);
			const tui = new TuiAltScreen(terminal);
			const label = new Text("left", 0, 0);
			const image = new Image(
				"A".repeat(8192),
				"image/png",
				{ fallbackColor: (value) => value },
				{},
				{ widthPx: 100, heightPx: 100 },
			);
			const header = new Text("header", 0, 0);
			const row = new HStack([
				{ component: label, basis: 10 },
				{ component: image, basis: 10 },
			]);
			tui.setLayoutRoot(
				new VStack([
					{ component: header, basis: "auto" },
					{ component: row, basis: 4 },
				]),
			);
			tui.start();
			await terminal.waitForRender();
			assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b_Ga=T")));

			const eventCount = terminal.events.length;
			label.setText("changed");
			header.setText("header\nsecond");
			tui.requestRender();
			await terminal.waitForRender();
			const redrawWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			const placementIndex = redrawWrites.indexOf("\x1b_Ga=p,q=2");
			assert.ok(redrawWrites.includes("\x1b_Ga=d,d=a,q=2\x1b\\"));
			assert.ok(placementIndex > redrawWrites.indexOf("changed"));
			assert.ok(!redrawWrites.includes("\x1b_Ga=T"));
			assert.ok(redrawWrites.length < 2000, `expected placement-only redraw, got ${redrawWrites.length} bytes`);
			assert.ok(terminal.getViewport().some((line) => line.trimEnd() === "changed"));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("retains recently offscreen Kitty images for placement-only reuse", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 1);
			const tui = new TuiAltScreen(terminal);
			const imageId = 321;
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 1, imageId, moveCursor: false });
			registerKittyImageMetadata({ imageId, columns: 2, rows: 1, widthPx: 100, heightPx: 50 });
			tui.setLayoutRoot(
				new ScrollView(
					{
						render: () => [imageLine, "after"],
						invalidate: () => {},
					},
					{ primary: true },
				),
			);
			tui.start();
			await terminal.waitForRender();
			assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b_Ga=T")));

			const eventCount = terminal.events.length;
			tui.scrollBy(1);
			await terminal.waitForRender();
			tui.scrollBy(-1);
			await terminal.waitForRender();
			const reentryWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(reentryWrites.includes("\x1b_Ga=p,q=2"));
			assert.ok(!reentryWrites.includes("\x1b_Ga=T"));
			assert.ok(!reentryWrites.includes(`\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("evicts the least recently visible Kitty image when the cache is full", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 1);
			const tui = new TuiAltScreen(terminal);
			const firstImageId = 500;
			const imageLines = Array.from({ length: 18 }, (_, index) => {
				const imageId = firstImageId + index;
				registerKittyImageMetadata({ imageId, columns: 2, rows: 1, widthPx: 100, heightPx: 50 });
				return encodeKitty("AAAA", { columns: 2, rows: 1, imageId, moveCursor: false });
			});
			tui.setLayoutRoot(
				new ScrollView(
					{
						render: () => imageLines,
						invalidate: () => {},
					},
					{ primary: true },
				),
			);
			tui.start();
			await terminal.waitForRender();
			for (let index = 1; index < imageLines.length; index++) {
				tui.scrollBy(1);
				await terminal.waitForRender();
			}
			assert.ok(
				terminal.events.some(
					(event) => event.type === "write" && event.data.includes(`\x1b_Ga=d,d=I,i=${firstImageId},q=2\x1b\\`),
				),
			);

			const eventCount = terminal.events.length;
			tui.scrollToTop();
			await terminal.waitForRender();
			const reentryWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(reentryWrites.includes("\x1b_Ga=T"));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("evicts offscreen Kitty images when decoded raster memory exceeds the cache quota", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 1);
			const tui = new TuiAltScreen(terminal);
			const firstImageId = 600;
			const imageLines = Array.from({ length: 4 }, (_, index) => {
				const imageId = firstImageId + index;
				registerKittyImageMetadata({ imageId, columns: 2, rows: 1, widthPx: 3840, heightPx: 2160 });
				return encodeKitty("AAAA", { columns: 2, rows: 1, imageId, moveCursor: false });
			});
			tui.setLayoutRoot(
				new ScrollView(
					{
						render: () => imageLines,
						invalidate: () => {},
					},
					{ primary: true },
				),
			);
			tui.start();
			await terminal.waitForRender();
			for (let index = 1; index < imageLines.length; index++) {
				tui.scrollBy(1);
				await terminal.waitForRender();
			}
			assert.ok(
				terminal.events.some(
					(event) => event.type === "write" && event.data.includes(`\x1b_Ga=d,d=I,i=${firstImageId},q=2\x1b\\`),
				),
			);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("opens an OSC 8 hyperlink with specific or generic release codes, but not on drag", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const openedUrls: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			openUrl: (url) => openedUrls.push(url),
		});
		const url = "https://example.com/path?q=1";
		const belUrl = "https://example.com/bel";
		const emojiUrl = "https://example.com/emoji";
		tui.addChild(
			new Text(
				`${hyperlink("link", url)}\n\x1b]8;;${belUrl}\x07link\x1b]8;;\x07\n${hyperlink("🙂", emojiUrl)}`,
				0,
				0,
			),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<3;2;1m");
		await terminal.waitForRender();
		assert.deepStrictEqual(openedUrls, [url]);

		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.deepStrictEqual(openedUrls, [url, belUrl]);

		terminal.sendInput("\x1b[<0;2;3M");
		terminal.sendInput("\x1b[<0;2;3m");
		await terminal.waitForRender();
		assert.deepStrictEqual(openedUrls, [url, belUrl, emojiUrl]);

		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<32;4;1M");
		terminal.sendInput("\x1b[<0;4;1m");
		await terminal.waitForRender();
		assert.deepStrictEqual(openedUrls, [url, belUrl, emojiUrl]);

		tui.stop();
	});

	it("selects visible text with the mouse and copies it with OSC 52 after a generic release", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("\x1b[1mal\x1b[0mpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<3;4;2m");
		await terminal.waitForRender();

		const expectedClipboardSequence = `\x1b]52;c;${Buffer.from("alpha\nbeta").toString("base64")}\x07`;
		const clipboardWrites = terminal.events.filter(
			(event) => event.type === "write" && event.data.includes("\x1b]52;c;"),
		);
		assert.ok(
			clipboardWrites.some((event) => event.type === "write" && event.data.includes(expectedClipboardSequence)),
			JSON.stringify(clipboardWrites),
		);
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[7m")));
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("al\x1b[0m\x1b[7mpha")),
			"selection inverse must be reapplied after a reset inside the selection",
		);
		assert.ok(terminal.getViewport().some((line) => line.includes("Copied!")));

		tui.stop();
	});

	it("keeps the selection highlight after a fake cursor cell", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(`> ${renderFakeCursor("a")}bcd`, 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;6;1M");
		terminal.sendInput("\x1b[<3;6;1m");
		await terminal.waitForRender();

		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[27m\x1b[7mbcd")),
			"selection inverse must be reapplied after the fake cursor ends",
		);

		tui.stop();
	});

	it("uses an injected copySelection handler instead of OSC 52 and reports success", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		assert.ok(
			terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")),
			"must not emit OSC 52 when a copySelection handler is provided",
		);
		assert.ok(terminal.getViewport().some((line) => line.includes("Copied!")));

		tui.stop();
	});

	it("leaves selections visible without copying when copyOnSelect is disabled", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, []);
		assert.strictEqual(tui.hasActiveSelection(), true);
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[7m")));
		assert.ok(terminal.getViewport().every((line) => !line.includes("Copied!")));

		tui.stop();
	});

	it("tells a viewport listener after input and after each painted frame, once per turn (#5693)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async () => true,
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		try {
			await terminal.waitForRender();
			const heard: boolean[] = [];
			const stop = tui.onViewportChange(() => heard.push(tui.isPointerIdle()));
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;4;2M");
			await Promise.resolve();
			assert.deepStrictEqual(heard, [false], "two reports in one turn are heard once");
			tui.resetTextSelection();
			await Promise.resolve();
			assert.deepStrictEqual(heard, [false, true]);
			tui.requestRender(true);
			await terminal.waitForRender();
			await Promise.resolve();
			assert.strictEqual(heard.length, 3, "a painted frame");
			stop();
			terminal.sendInput("\x1b[<0;1;1M");
			await Promise.resolve();
			assert.strictEqual(heard.length, 3);
		} finally {
			tui.stop();
		}
	});

	it("is pointer-idle only while no selection, press or drag depends on where rows are (#5693)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async () => true,
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		try {
			await terminal.waitForRender();
			assert.strictEqual(tui.isPointerIdle(), true);
			terminal.sendInput("\x1b[<0;1;1M");
			assert.strictEqual(tui.isPointerIdle(), false, "a press that can start a selection");
			terminal.sendInput("\x1b[<32;4;2M");
			assert.strictEqual(tui.isPointerIdle(), false, "a drag");
			terminal.sendInput("\x1b[<0;4;2m");
			await terminal.waitForRender();
			assert.strictEqual(tui.hasActiveSelection(), true);
			assert.strictEqual(tui.isPointerIdle(), false, "a released selection that can still be copied");
			tui.resetTextSelection();
			assert.strictEqual(tui.isPointerIdle(), true);
		} finally {
			tui.stop();
		}
	});

	it("checks multi-page selection endpoints without reading the selected transcript before copy (#5593)", async () => {
		const terminal = new RecordingTerminal(30, 4);
		const rows = Array.from({ length: 300 }, (_, i) => `界-${i}-e\u0301`);
		let reads = 0,
			copied = "";
		class SavedRows extends WindowedContainer {
			override layoutWindow(request: WindowRequest) {
				return {
					top: request.top,
					length: rows.length,
					at(index: number) {
						reads++;
						return rows[index];
					},
				};
			}
		}
		const transcript = new ScrollView(new SavedRows(), { primary: true });
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (value) => {
				copied = value;
				return true;
			},
		});
		tui.setLayoutRoot(transcript);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			transcript.scrollTo(200);
			tui.requestRender();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<32;2;2M");
			terminal.sendInput("\x1b[<0;2;2m");
			await terminal.waitForRender();
			const before = reads;
			assert.equal(tui.hasActiveSelection(), true);
			assert.equal(reads, before, "selection presence read every selected row");
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied, [...rows.slice(0, 201), "界"].join("\n"));
		} finally {
			tui.stop();
		}
	});

	it("keeps selected cells on their original chat rows when an earlier page arrives (#5593)", async () => {
		const terminal = new RecordingTerminal(30, 5);
		const document = new WindowedContainer();
		document.addChild(new Text("select this", 0, 0));
		document.addChild(new Text("next line", 0, 0));
		const view = new ScrollView(document, { primary: true });
		view.setHistoryNavigation(() => {});
		let copied = "";
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied = text;
				return true;
			},
		});
		tui.setLayoutRoot(view);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;6;1M");
			terminal.sendInput("\x1b[<0;6;1m");
			await terminal.waitForRender();
			document.children.unshift(new Text("earlier row", 0, 0));
			tui.requestRender();
			await terminal.waitForRender();
			assert.ok(await tui.copyActiveSelectionToClipboard());
			assert.equal(copied, "select");
		} finally {
			tui.stop();
		}
	});

	it("copies mutable archive selections after both sources replace the only saved row, and reset releases the selection (#5593)", async () => {
		for (const word of ["word", "text"]) {
			const terminal = new RecordingTerminal(30, 4);
			const document = new WindowedContainer();
			const row = new Text(word, 0, 0);
			document.addChild(row);
			const source = Symbol("saved source");
			WindowedContainer.markHistoryComponent?.(row, source, 1, 0, 0);
			const view = new ScrollView(document, { primary: true });
			view.setHistoryNavigation(() => {});
			let copied = "";
			const tui = new TuiAltScreen(terminal, undefined, undefined, {
				copyOnSelect: false,
				copySelection: async (text) => {
					copied = text;
					return true;
				},
			});
			tui.setLayoutRoot(view);
			tui.start();
			try {
				await terminal.waitForRender();
				terminal.sendInput("\x1b[<0;1;1M");
				terminal.sendInput("\x1b[<32;4;1M");
				terminal.sendInput("\x1b[<0;4;1m");
				await terminal.waitForRender();
				document.clear();
				const replacement = new Text("else", 0, 0);
				document.addChild(replacement);
				WindowedContainer.markHistoryComponent?.(replacement, source, 1, 0, 0);
				tui.requestRender();
				await terminal.waitForRender();
				assert.ok(await tui.copyActiveSelectionToClipboard());
				assert.equal(copied, word);
				tui.resetTextSelection();
				assert.equal(await tui.copyActiveSelectionToClipboard(), false);
			} finally {
				tui.stop();
			}
		}
	});

	it("captures every selected row of a mutable history range, not just its visible endpoints (#5593)", async () => {
		const terminal = new RecordingTerminal(30, 4);
		const document = new WindowedContainer();
		const source = Symbol();
		const expected: string[] = [];
		for (let i = 0; i < 70; i++) {
			const value = `row ${i}`,
				leaf = new Text(value, 0, 0);
			expected.push(value);
			document.addChild(leaf);
			WindowedContainer.markHistoryComponent(leaf, source, i, 0, 0);
		}
		const view = new ScrollView(document, { primary: true });
		view.setHistoryNavigation(() => {});
		let copied = "";
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied = text;
				return true;
			},
		});
		tui.setLayoutRoot(view);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			view.scrollTo(55);
			tui.requestRender();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<32;6;1M");
			terminal.sendInput("\x1b[<0;6;1m");
			await terminal.waitForRender();
			document.clear();
			tui.requestRender();
			await terminal.waitForRender();
			assert.ok(await tui.copyActiveSelectionToClipboard());
			assert.equal(copied, expected.slice(0, 56).join("\n"));
		} finally {
			tui.stop();
		}
	});

	it("captures selected saved rows the background sweep has not drawn yet before their page is released (#5593)", async () => {
		const terminal = new RecordingTerminal(30, 4);
		const document = new WindowedContainer();
		const source = Symbol();
		const expected: string[] = [];
		for (let i = 0; i < 200; i++) {
			const leaf = new Text(`row ${i}`, 0, 0);
			expected.push(`row ${i}`);
			document.addChild(leaf);
			WindowedContainer.markHistoryComponent(leaf, source, i, 0, 0);
		}
		const view = new ScrollView(document, { primary: true });
		view.setHistoryNavigation(() => {});
		let copied = "";
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied = text;
				return true;
			},
		});
		tui.setLayoutRoot(view);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			view.scrollTo(196);
			tui.requestRender();
			await terminal.waitForRender();
			// A resize or theme change leaves the off-screen rows to be drawn again in the background.
			document.invalidate();
			terminal.sendInput("\x1b[<32;1;4M");
			terminal.sendInput("\x1b[<0;1;4m");
			document.clear();
			tui.requestRender();
			await terminal.waitForRender();
			assert.ok(await tui.copyActiveSelectionToClipboard());
			assert.equal(copied, [...expected.slice(0, 199), "r"].join("\n"));
		} finally {
			tui.stop();
		}
	});

	it("copies selected volatile rows twice after their components change and forgets them on reset (#5593)", async () => {
		const terminal = new RecordingTerminal(30, 4);
		const copied: string[] = [];
		const content = new WindowedContainer();
		const component = (line: string) => ({
			selectionTextMayChangeOnReplay: true,
			render: () => [line],
			invalidate() {},
		});
		const paint = (v: string) => {
			content.clear();
			content.addChild(component(`rendered value ${v}`));
			content.addChild(new Text("stock", 0, 0));
		};
		paint("1");
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.setLayoutRoot(new ScrollView(content, { primary: true }));
		tui.start();
		try {
			await terminal.waitForRender();
			const select = async () => {
				terminal.sendInput("\x1b[<0;1;1M");
				terminal.sendInput("\x1b[<32;5;2M");
				terminal.sendInput("\x1b[<0;5;2m");
				await terminal.waitForRender();
			};
			await select();
			paint("2");
			tui.requestRender();
			await terminal.waitForRender();
			assert.ok(await tui.copyActiveSelectionToClipboard());
			assert.ok(await tui.copyActiveSelectionToClipboard());
			assert.deepEqual(copied, ["rendered value 1\nstock", "rendered value 1\nstock"]);
			tui.resetTextSelection();
			assert.equal(await tui.copyActiveSelectionToClipboard(), false);
			await select();
			assert.ok(await tui.copyActiveSelectionToClipboard());
			assert.equal(copied.at(-1), "rendered value 2\nstock");
		} finally {
			tui.stop();
		}
	});

	it("copies the updated text of a selected live renderer that was not evicted (#5593)", async () => {
		const terminal = new RecordingTerminal(30, 4);
		const copied: string[] = [];
		const content = new WindowedContainer();
		let value = "running";
		content.addChild({
			selectionTextMayChangeOnReplay: true,
			render: () => [value],
			invalidate() {},
		});
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.setLayoutRoot(new ScrollView(content, { primary: true }));
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;7;1M");
			terminal.sendInput("\x1b[<0;7;1m");
			assert.ok(await tui.copyActiveSelectionToClipboard());
			value = "stopped";
			content.invalidate();
			tui.requestRender();
			await terminal.waitForRender();
			assert.ok(await tui.copyActiveSelectionToClipboard());
			assert.deepEqual(copied, ["running", "stopped"]);
		} finally {
			tui.stop();
		}
	});

	/** A main chat with a saved page between the marker and the live rows: 0 marker, 1-6 saved 0-5, 7-12 live 0-5. */
	function pagedChat(
		live: (text: string) => Component = (text) => new Text(text, 0, 0),
		stored?: number,
		/** Saved rows painted as a page edge stands them in, provisionally: `edge N` rather than the saved `saved N`. */
		provisional: readonly number[] = [],
	) {
		const document = new WindowedContainer();
		const source = Symbol("saved chat");
		const saved = Array.from({ length: 6 }, (_, i) => {
			const edge = provisional.includes(i);
			const leaf = new Text(edge ? `edge ${i}` : `saved ${i}`, 0, 0);
			WindowedContainer.markHistoryComponent(leaf, source, i + 1, 0, 0, edge);
			return leaf;
		});
		const marker = new Text("older above", 0, 0);
		/** The saved entries a copy asked to draw, and what was drawn. */
		const reads: Array<[number, number]> = [];
		const drawn: WeakRef<object>[] = [];
		if (stored !== undefined)
			WindowedContainer.markHistoryAnchor?.(marker, source, {
				last: stored,
				read: async (from, to, width) => {
					reads.push([from, to]);
					const blocks = [];
					for (let seq = Math.max(1, from); seq <= Math.min(stored, to); seq++) {
						const block = {
							position: { source, seq, block: 0, part: 0 },
							lines: new Text(`saved ${seq - 1}`, 0, 0).render(width),
						};
						drawn.push(new WeakRef(block));
						blocks.push(block);
					}
					return blocks;
				},
			});
		document.addChild(marker);
		for (const leaf of saved) document.addChild(leaf);
		for (let i = 0; i < 6; i++) document.addChild(live(`live ${i}`));
		const view = new ScrollView(document, { primary: true });
		view.setHistoryNavigation(() => {});
		const copied: string[] = [];
		const terminal = new RecordingTerminal(30, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.setLayoutRoot(view);
		const paint = async (top?: number) => {
			if (top !== undefined) view.scrollTo(top);
			tui.requestRender();
			await terminal.waitForRender();
		};
		const copy = async () => {
			assert.ok(await tui.copyActiveSelectionToClipboard());
			return copied.at(-1);
		};
		/** Jump to the latest rows, as End does: every saved page is released. */
		const dropSavedPage = async () => {
			for (const leaf of saved) document.removeChild(leaf);
			await paint();
		};
		const start = async () => {
			tui.start();
			await terminal.waitForRender();
		};
		return { document, saved, terminal, tui, start, paint, copy, dropSavedPage, reads, drawn };
	}

	it("draws exactly the saved entries a jump released before they were ever selected when the selection is copied (#5593)", async () => {
		const chat = pagedChat(undefined, 6);
		await chat.start();
		try {
			await chat.paint(3);
			chat.terminal.sendInput("\x1b[<0;3;1M");
			await chat.dropSavedPage();
			chat.terminal.sendInput("\x1b[<32;3;2M");
			chat.terminal.sendInput("\x1b[<0;3;2m");
			await chat.paint(3);
			assert.equal(chat.tui.hasActiveSelection(), true);
			assert.deepEqual(chat.reads, [], "a repaint or a selection check read saved history");
			assert.equal(await chat.copy(), "ved 2\nsaved 3\nsaved 4\nsaved 5\nlive 0\nlive 1\nlive 2\nliv");
			assert.deepEqual(chat.reads, [[3, 6]]);
		} finally {
			chat.tui.stop();
		}
	});

	it("draws only the saved entries between the captured rows and the live rows when a copy needs them (#5593)", async () => {
		const chat = pagedChat(undefined, 9);
		await chat.start();
		try {
			await chat.paint(3);
			chat.terminal.sendInput("\x1b[<0;3;1M");
			await chat.paint(9);
			chat.terminal.sendInput("\x1b[<32;3;2M");
			chat.terminal.sendInput("\x1b[<0;3;2m");
			await chat.dropSavedPage();
			const everything = "ved 2\nsaved 3\nsaved 4\nsaved 5\nsaved 6\nsaved 7\nsaved 8\nlive 0\nlive 1\nlive 2\nliv";
			assert.equal(await chat.copy(), everything);
			assert.deepEqual(chat.reads, [[7, 9]]);
		} finally {
			chat.tui.stop();
		}
	});

	it("draws the saved entries below a live start that a jump released before they were selected (#5593)", async () => {
		const chat = pagedChat(undefined, 6);
		await chat.start();
		try {
			chat.terminal.sendInput("\x1b[<0;1;1M");
			await chat.dropSavedPage();
			chat.terminal.sendInput("\x1b[<32;3;4M");
			chat.terminal.sendInput("\x1b[<0;3;4m");
			const saved = ["saved 0", "saved 1", "saved 2", "saved 3", "saved 4", "saved 5"];
			assert.equal(await chat.copy(), ["older above", ...saved, "live 0", "live 1", "liv"].join("\n"));
			assert.deepEqual(chat.reads, [[1, 6]]);
		} finally {
			chat.tui.stop();
		}
	});

	it("draws a provisional saved row for a copy as its entry is saved, even while it is mounted (#5593)", async () => {
		const chat = pagedChat(undefined, 6, [3]);
		await chat.start();
		try {
			await chat.paint(3);
			chat.terminal.sendInput("\x1b[<0;3;1M");
			chat.terminal.sendInput("\x1b[<32;3;4M");
			chat.terminal.sendInput("\x1b[<0;3;4m");
			await chat.paint();
			assert.equal(await chat.copy(), "ved 2\nsaved 3\nsaved 4\nsav");
			assert.deepEqual(chat.reads, [[4, 4]]);
			await chat.dropSavedPage();
			assert.equal(await chat.copy(), "ved 2\nsaved 3\nsaved 4\nsav");
			assert.deepEqual(chat.reads, [
				[4, 4],
				[4, 4],
			]);
		} finally {
			chat.tui.stop();
		}
	});

	it("keeps nothing a copy drew for a released saved page once the selection is reset (#5593)", async () => {
		setFlagsFromString("--expose-gc");
		const gc = runInNewContext("gc") as () => void;
		const chat = pagedChat(undefined, 6);
		await chat.start();
		try {
			await chat.paint(3);
			chat.terminal.sendInput("\x1b[<0;3;1M");
			await chat.dropSavedPage();
			chat.terminal.sendInput("\x1b[<32;3;2M");
			chat.terminal.sendInput("\x1b[<0;3;2m");
			await chat.paint();
			assert.match((await chat.copy()) ?? "", /^ved 2\nsaved 3/);
			assert.equal(chat.drawn.length, 4);
			chat.tui.resetTextSelection();
			for (let i = 0; i < 4; i++) {
				await new Promise((resolve) => setImmediate(resolve));
				gc();
			}
			assert.deepEqual(
				chat.drawn.map((block) => block.deref()),
				chat.drawn.map(() => undefined),
				"the selection kept rows a copy drew",
			);
			assert.equal(await chat.tui.copyActiveSelectionToClipboard(), false);
			assert.deepEqual(chat.reads, [[3, 6]]);
		} finally {
			chat.tui.stop();
		}
	});

	it("copies a selection from a saved page into the live rows after a jump releases the page (#5593)", async () => {
		const chat = pagedChat();
		await chat.start();
		try {
			await chat.paint(3);
			chat.terminal.sendInput("\x1b[<0;3;1M");
			await chat.paint(9);
			chat.terminal.sendInput("\x1b[<32;3;2M");
			chat.terminal.sendInput("\x1b[<0;3;2m");
			await chat.paint();
			const everything = "ved 2\nsaved 3\nsaved 4\nsaved 5\nlive 0\nlive 1\nlive 2\nliv";
			assert.equal(await chat.copy(), everything);
			await chat.dropSavedPage();
			assert.equal(await chat.copy(), everything);
		} finally {
			chat.tui.stop();
		}
	});

	it("keeps highlighting the live rows a selection from a released saved page still holds (#5593)", async () => {
		const chat = pagedChat();
		await chat.start();
		try {
			await chat.paint(3);
			chat.terminal.sendInput("\x1b[<0;3;1M");
			await chat.paint(9);
			chat.terminal.sendInput("\x1b[<32;3;2M");
			chat.terminal.sendInput("\x1b[<0;3;2m");
			const highlighted = async (top: number) => {
				await chat.paint(top);
				return chat.terminal.getInverseViewport().map((row) => row.trimEnd());
			};
			assert.deepEqual(await highlighted(4), ["saved 3", "saved 4", "saved 5", "live 0"]);
			await chat.dropSavedPage();
			assert.deepEqual(await highlighted(0), ["", "live 0", "live 1", "live 2"]);
			// The first saved page is mounted again, as Home does; it is older than the selection.
			chat.document.children.splice(1, 0, ...chat.saved.slice(0, 2));
			assert.deepEqual(await highlighted(0), ["", "", "", "live 0"]);
		} finally {
			chat.tui.stop();
		}
	});

	it("keeps only the selected text of a released saved page, and forgets it when the selection is reset (#5593)", async () => {
		setFlagsFromString("--expose-gc");
		const gc = runInNewContext("gc") as () => void;
		const chat = pagedChat();
		await chat.start();
		try {
			await chat.paint(3);
			chat.terminal.sendInput("\x1b[<0;3;1M");
			await chat.paint(9);
			chat.terminal.sendInput("\x1b[<32;3;2M");
			chat.terminal.sendInput("\x1b[<0;3;2m");
			await chat.paint();
			const released = chat.saved.map((leaf) => new WeakRef(leaf));
			await chat.dropSavedPage();
			chat.saved.length = 0;
			for (let i = 0; i < 4; i++) {
				// A WeakRef keeps its target alive until the current job ends.
				await new Promise((resolve) => setImmediate(resolve));
				gc();
			}
			assert.deepEqual(
				released.map((leaf) => leaf.deref()),
				released.map(() => undefined),
				"the selection kept a released saved row alive",
			);
			assert.equal(await chat.copy(), "ved 2\nsaved 3\nsaved 4\nsaved 5\nlive 0\nlive 1\nlive 2\nliv");
			chat.tui.resetTextSelection();
			assert.equal(await chat.tui.copyActiveSelectionToClipboard(), false);
		} finally {
			chat.tui.stop();
		}
	});

	it("copies a selection dragged from the live rows up into a saved page after the page is released (#5593)", async () => {
		const chat = pagedChat();
		await chat.start();
		try {
			await chat.paint(6);
			chat.terminal.sendInput("\x1b[<0;4;3M");
			await chat.paint(1);
			chat.terminal.sendInput("\x1b[<32;3;2M");
			chat.terminal.sendInput("\x1b[<0;3;2m");
			await chat.paint();
			const everything = "ved 1\nsaved 2\nsaved 3\nsaved 4\nsaved 5\nlive 0\nlive";
			assert.equal(await chat.copy(), everything);
			await chat.dropSavedPage();
			assert.equal(await chat.copy(), everything);
		} finally {
			chat.tui.stop();
		}
	});

	it("keeps the saved rows of a selection between live endpoints after the page is released (#5593)", async () => {
		const chat = pagedChat();
		await chat.start();
		try {
			chat.terminal.sendInput("\x1b[<0;1;1M");
			await chat.paint(9);
			chat.terminal.sendInput("\x1b[<32;3;2M");
			chat.terminal.sendInput("\x1b[<0;3;2m");
			await chat.paint();
			const saved = ["saved 0", "saved 1", "saved 2", "saved 3", "saved 4", "saved 5"];
			const everything = ["older above", ...saved, "live 0", "live 1", "live 2", "liv"].join("\n");
			assert.equal(await chat.copy(), everything);
			await chat.dropSavedPage();
			assert.equal(await chat.copy(), everything);
		} finally {
			chat.tui.stop();
		}
	});

	it("keeps saved rows selected before their page is released in the middle of a drag (#5593)", async () => {
		const chat = pagedChat();
		await chat.start();
		try {
			await chat.paint(3);
			chat.terminal.sendInput("\x1b[<0;3;1M");
			await chat.paint(9);
			chat.terminal.sendInput("\x1b[<32;3;1M");
			await chat.dropSavedPage();
			chat.terminal.sendInput("\x1b[<32;3;2M");
			chat.terminal.sendInput("\x1b[<0;3;2m");
			await chat.paint();
			assert.equal(await chat.copy(), "ved 2\nsaved 3\nsaved 4\nsaved 5\nlive 0\nlive 1\nlive 2\nliv");
		} finally {
			chat.tui.stop();
		}
	});

	it("keeps selected cells of changing live renderers on their rows when an earlier page arrives (#5593)", async () => {
		const chat = pagedChat((text) => {
			const line = `${text.at(-1)} live`;
			return { selectionTextMayChangeOnReplay: true, render: () => [line], invalidate() {} };
		});
		await chat.start();
		try {
			await chat.paint(9);
			chat.terminal.sendInput("\x1b[<0;1;2M");
			chat.terminal.sendInput("\x1b[<32;4;3M");
			chat.terminal.sendInput("\x1b[<0;4;3m");
			await chat.paint();
			assert.equal(await chat.copy(), "3 live\n4 li");
			chat.document.children.splice(1, 0, new Text("earlier row", 0, 0));
			await chat.paint();
			assert.equal(await chat.copy(), "3 live\n4 li");
		} finally {
			chat.tui.stop();
		}
	});

	it("copies an active selection programmatically", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(tui.hasActiveSelection(), false);
		assert.strictEqual(await tui.copyActiveSelectionToClipboard(), false);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		assert.strictEqual(tui.hasActiveSelection(), true);

		copied.length = 0;
		assert.strictEqual(await tui.copyActiveSelectionToClipboard(), true);
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		assert.ok(terminal.getViewport().some((line) => line.includes("Copied!")));

		tui.stop();
	});

	it("flashes an error when the injected copySelection handler fails", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async () => false,
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();

		assert.ok(terminal.getViewport().some((line) => line.includes("Copy failed")));
		assert.ok(
			terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")),
			"must not emit OSC 52 when a copySelection handler is provided",
		);

		tui.stop();
	});

	it("flashes a specific error returned by the injected copySelection handler", async () => {
		// Regression test for #9618.
		const terminal = new RecordingTerminal(80, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async () => "Clipboard unavailable: install wl-clipboard",
		});
		let flashDuration: number | undefined;
		const flash = tui.flash.bind(tui);
		tui.flash = (message, durationMs) => {
			flashDuration = durationMs;
			flash(message, durationMs);
		};
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.strictEqual(await tui.copyActiveSelectionToClipboard(), false);
		await terminal.waitForRender();

		assert.ok(terminal.getViewport().some((line) => line.includes("Clipboard unavailable: install wl-clipboard")));
		assert.ok(terminal.getViewport().every((line) => !line.includes("Copy failed")));
		assert.strictEqual(flashDuration, 5000);
		tui.stop();
	});

	it("does not append whitespace to double-click word highlighting", async () => {
		const terminal = new RecordingTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("foo  bar", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		terminal.sendInput("\x1b[<0;3;1M");
		await terminal.waitForRender();

		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("foo\x1b[27m")));
		tui.stop();
	});

	it("coalesces slash and hyphen separated segments for double-click word selection", async () => {
		for (const { line, needle } of [
			{ line: "extensions/starline/fixed-editor/compositor.ts", needle: "starline" },
			{ line: "earendil-works/pi-tui", needle: "works" },
			{ line: "~/.pi/agent/settings.json", needle: "agent" },
			{ line: "~\\Documents\\pi", needle: "Documents" },
			{ line: "foo+bar", needle: "bar" },
		]) {
			const copied: string[] = [];
			const terminal = new RecordingTerminal(80, 1);
			const tui = new TuiAltScreen(terminal, undefined, undefined, {
				copySelection: async (text) => {
					copied.push(text);
					return true;
				},
			});
			tui.addChild(new Text(line, 0, 0));
			tui.start();
			await terminal.waitForRender();

			const oneBasedClickColumn = line.indexOf(needle) + 1;
			terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1M`);
			terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1m`);
			terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1M`);
			terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1m`);
			await terminal.waitForRender();

			assert.deepStrictEqual(copied, [line]);
			tui.stop();
		}
	});

	it("highlights a complete whitespace segment during a word drag", async () => {
		const terminal = new RecordingTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("foo  bar", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<32;4;1M");
		await terminal.waitForRender();

		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("foo  \x1b[27m")));
		tui.stop();
	});

	it("selects whole words on double click, extends word drags, and selects lines on triple click", async () => {
		const terminal = new RecordingTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("zero alpha beta\ngamma delta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		// The second click lands on a different character in alpha.
		terminal.sendInput("\x1b[<0;6;1M");
		terminal.sendInput("\x1b[<0;6;1m");
		terminal.sendInput("\x1b[<0;10;1M");
		terminal.sendInput("\x1b[<0;10;1m");
		await terminal.waitForRender();
		const alpha = `\x1b]52;c;${Buffer.from("alpha").toString("base64")}\x07`;
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(alpha)));

		// A double-click drag includes each word touched, rather than partial words.
		terminal.sendInput("\x1b[<0;12;1M");
		terminal.sendInput("\x1b[<0;12;1m");
		terminal.sendInput("\x1b[<0;14;1M");
		terminal.sendInput("\x1b[<32;3;2M");
		terminal.sendInput("\x1b[<0;3;2m");
		await terminal.waitForRender();
		const words = `\x1b]52;c;${Buffer.from("beta\ngamma").toString("base64")}\x07`;
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(words)));

		terminal.sendInput("\x1b[<0;7;2M");
		terminal.sendInput("\x1b[<0;7;2m");
		terminal.sendInput("\x1b[<0;9;2M");
		terminal.sendInput("\x1b[<0;9;2m");
		terminal.sendInput("\x1b[<0;11;2M");
		terminal.sendInput("\x1b[<0;11;2m");
		await terminal.waitForRender();
		const line = `\x1b]52;c;${Buffer.from("gamma delta").toString("base64")}\x07`;
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(line)));

		tui.stop();
	});

	it("does not repaint idle or zero-width selections on focus loss", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		const writeCount = () => terminal.events.filter((event) => event.type === "write").length;
		const clipboardWriteCount = () =>
			terminal.events.filter((event) => event.type === "write" && event.data.includes("\x1b]52;c;")).length;

		const idleWriteCount = writeCount();
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender();
		assert.strictEqual(writeCount(), idleWriteCount);

		// A completed click leaves a zero-width anchor, but later orphaned drag/release events must not extend it.
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.strictEqual(clipboardWriteCount(), 0);

		// Losing focus after a press without a drag cancels the press without repainting.
		terminal.sendInput("\x1b[<0;1;3M");
		await terminal.waitForRender();
		const pressedWriteCount = writeCount();
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender();
		assert.strictEqual(writeCount(), pressedWriteCount);
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.strictEqual(clipboardWriteCount(), 0);
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[?1004h")));

		tui.stop();
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[?1004l")));
	});

	it("clears an active visible selection on focus loss and ignores orphan events", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		await terminal.waitForRender();
		const focusLossEventCount = terminal.events.length;
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender();
		const focusLossWrites = terminal.events
			.slice(focusLossEventCount)
			.filter((event): event is { type: "write"; data: string } => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(focusLossWrites.includes("alpha"));
		assert.ok(focusLossWrites.includes("beta"));
		assert.ok(!focusLossWrites.includes("\x1b[7m"));

		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")));
		tui.stop();
	});

	it("retains a completed visible selection across focus changes", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		const completedWriteCount = terminal.events.filter((event) => event.type === "write").length;
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender();
		assert.strictEqual(terminal.events.filter((event) => event.type === "write").length, completedWriteCount);

		const redrawEventCount = terminal.events.length;
		tui.renderNow(true);
		const redrawWrites = terminal.events
			.slice(redrawEventCount)
			.filter((event): event is { type: "write"; data: string } => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(redrawWrites.includes("alpha"));
		assert.ok(redrawWrites.includes("beta"));
		assert.ok(redrawWrites.includes("\x1b[7m"));
		tui.stop();
	});

	it("stacks flash messages and collapses them as they expire", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("one\ntwo\nthree\nfour", 0, 0));
		tui.start();
		await terminal.waitForRender();

		tui.flash("First", 80);
		tui.flash("Second", 500);
		await terminal.waitForRender();
		let viewport = terminal.getViewport();
		assert.ok(viewport[0]?.endsWith(" First "));
		assert.ok(viewport[1]?.endsWith(" Second "));

		await new Promise((resolve) => setTimeout(resolve, 100));
		await terminal.waitForRender();
		viewport = terminal.getViewport();
		assert.ok(viewport[0]?.endsWith(" Second "));
		assert.ok(!viewport.some((line) => line.includes("First")));

		tui.stop();
	});

	it("auto-scrolls and extends a drag selection held at the viewport edge", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 6);

		terminal.sendInput("\x1b[<0;1;3M");
		terminal.sendInput("\x1b[<32;1;1M");
		await new Promise((resolve) => setTimeout(resolve, 130));
		await terminal.waitForRender();

		const selectionTop = tui.viewportTop;
		assert.ok(selectionTop < 6, `expected auto-scroll above row 6, got ${selectionTop}`);
		terminal.sendInput("\x1b[<0;1;1m");
		await terminal.waitForRender();

		const selectedLines = Array.from({ length: 8 - selectionTop }, (_, index) => `line ${selectionTop + index + 1}`);
		selectedLines.push("l");
		const expectedClipboardSequence = `\x1b]52;c;${Buffer.from(selectedLines.join("\n")).toString("base64")}\x07`;
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes(expectedClipboardSequence)),
			JSON.stringify(terminal.events.filter((event) => event.type === "write" && event.data.includes("\x1b]52;c;"))),
		);
		tui.stop();
	});

	it("snaps mouse selection to CJK, emoji, and combining grapheme boundaries", async () => {
		const terminal = new RecordingTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("A界🙂éZ", 0, 0));
		tui.start();
		await terminal.waitForRender();

		const wideSelection = `\x1b]52;c;${Buffer.from("界🙂").toString("base64")}\x07`;
		terminal.sendInput("\x1b[<0;3;1M");
		terminal.sendInput("\x1b[<32;4;1M");
		terminal.sendInput("\x1b[<0;4;1m");
		await terminal.waitForRender();
		assert.strictEqual(
			terminal.events.filter((event) => event.type === "write" && event.data.includes(wideSelection)).length,
			1,
		);

		terminal.sendInput("\x1b[<0;5;1M");
		terminal.sendInput("\x1b[<32;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		await terminal.waitForRender();
		assert.strictEqual(
			terminal.events.filter((event) => event.type === "write" && event.data.includes(wideSelection)).length,
			2,
		);

		const combiningSelection = `\x1b]52;c;${Buffer.from("éZ").toString("base64")}\x07`;
		terminal.sendInput("\x1b[<0;6;1M");
		terminal.sendInput("\x1b[<32;7;1M");
		terminal.sendInput("\x1b[<0;7;1m");
		await terminal.waitForRender();
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(combiningSelection)));

		tui.stop();
	});

	it("ignores horizontal trackpad wheel events", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<66;1;1M");
		terminal.sendInput("\x1b[<67;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 4);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8"],
		);

		tui.stop();
	});

	it("dispatches clicks to nested mouse regions without breaking drag selection", async () => {
		const terminal = new RecordingTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		let clicks = 0;
		tui.addChild(
			new MouseRegion(new Text("clickable\nselectable", 0, 0), (event) => {
				if (event.type !== "click") return undefined;
				clicks += 1;
				return { handled: true };
			}),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		await terminal.waitForRender();
		assert.strictEqual(clicks, 1);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.strictEqual(clicks, 1);
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b]52;c;")));
		tui.stop();
	});

	// #10769
	it("scrolls the transcript on wheel input a focused overlay does not handle", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		const overlay = new InputOverlay();
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;
		tui.showOverlay(overlay, { anchor: "top-left", width: 10 });
		await terminal.waitForRender();
		assert.strictEqual(overlay.focused, true);

		terminal.sendInput("\x1b[<64;3;1M");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topBefore);
		assert.deepStrictEqual(overlay.inputs, []);
		tui.stop();
	});

	it("focuses and captures drag gestures for mouse-aware components", async () => {
		const terminal = new VirtualTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		const events: string[] = [];
		const component = {
			render: () => ["control"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => {
				events.push(event.type);
				return event.type === "press" ? { handled: true, capture: true, focus: true } : { handled: true };
			},
		};
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;5;2M");
		terminal.sendInput("\x1b[<0;5;2m");
		await terminal.waitForRender();

		assert.deepStrictEqual(events, ["press", "drag", "release"]);
		assert.strictEqual(tui.getFocusedComponent(), component);
		tui.stop();
	});

	it("reports consecutive click counts to component-owned controls", async () => {
		const terminal = new VirtualTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		const clickCounts: number[] = [];
		tui.addChild({
			render: () => ["control"],
			invalidate: () => {},
			handleMouse: (event) => {
				if (event.type === "press") return { handled: true };
				if (event.type === "click") {
					clickCounts.push(event.clickCount ?? 0);
					return { handled: true };
				}
				return undefined;
			},
		});
		tui.start();
		await terminal.waitForRender();

		for (let count = 0; count < 3; count++) {
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<0;1;1m");
		}
		await terminal.waitForRender();
		assert.deepStrictEqual(clickCounts, [1, 2, 3]);
		tui.stop();
	});

	it("does not rerender for handled no-op pointer motion", async () => {
		const terminal = new RecordingTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		let renderCount = 0;
		tui.addChild({
			render: () => {
				renderCount += 1;
				return ["hover target"];
			},
			invalidate: () => {},
			handleMouse: (event) => (event.type === "move" ? { handled: true } : undefined),
		});
		tui.start();
		await terminal.waitForRender();
		const renderedBeforeMotion = renderCount;
		const writesBeforeMotion = terminal.events.filter((event) => event.type === "write").length;

		terminal.sendInput("\x1b[<35;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(renderCount, renderedBeforeMotion);
		assert.strictEqual(terminal.events.filter((event) => event.type === "write").length, writesBeforeMotion);
		tui.stop();
	});

	it("lets mouse-aware components consume wheel events before viewport scrolling", async () => {
		const terminal = new VirtualTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		let wheelEvents = 0;
		tui.addChild(
			new MouseRegion(
				new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
				(event) => {
					if (event.type !== "wheel") return undefined;
					wheelEvents += 1;
					return { handled: true };
				},
			),
		);
		tui.start();
		await terminal.waitForRender();
		const viewportTop = tui.viewportTop;

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(wheelEvents, 1);
		assert.strictEqual(tui.viewportTop, viewportTop);
		tui.stop();
	});

	it("restores keyboard state before leaving alt mode and prints the full document", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("first\nsecond\nthird\nfourth\nfifth\nsixth", 0, 0));
		tui.start();
		await terminal.waitForRender();
		tui.stop();

		const startIndex = terminal.events.findIndex((event) => event.type === "start");
		const altScreenEnterIndex = terminal.events.findIndex(
			(event) => event.type === "write" && event.data.includes("\x1b[?1049h"),
		);
		const stopIndex = terminal.events.findIndex((event) => event.type === "stop");
		const mouseDisableIndex = terminal.events.findIndex(
			(event) => event.type === "write" && event.data.includes("\x1b[?1006l"),
		);
		const mainScreenRestoreIndex = terminal.events.findIndex(
			(event) => event.type === "write" && event.data.includes("\x1b[?1049l"),
		);
		assert.ok(altScreenEnterIndex >= 0 && altScreenEnterIndex < startIndex);
		assert.ok(mouseDisableIndex >= 0 && mouseDisableIndex < stopIndex);
		assert.ok(mainScreenRestoreIndex > stopIndex);

		const restoreEvent = terminal.events[mainScreenRestoreIndex];
		assert.strictEqual(restoreEvent?.type, "write");
		if (restoreEvent?.type === "write") {
			assert.ok(restoreEvent.data.includes("first"));
			assert.ok(restoreEvent.data.includes("second"));
			assert.ok(restoreEvent.data.includes("third"));
			assert.ok(restoreEvent.data.includes("fourth"));
			assert.ok(restoreEvent.data.includes("fifth"));
			assert.ok(restoreEvent.data.includes("sixth"));
			assert.ok(restoreEvent.data.indexOf("first") < restoreEvent.data.indexOf("sixth"));
		}
	});

	it("gives viewport keys to a focused overlay", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		const overlay = new InputOverlay();
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;
		const handle = tui.showOverlay(overlay);
		await terminal.waitForRender();
		assert.strictEqual(overlay.focused, true);

		const keys = ["\x1b[5~", "\x1b[6~", "\x1bOH", "\x1bOF"];
		for (const key of keys) terminal.sendInput(key);
		await terminal.waitForRender();

		assert.deepStrictEqual(overlay.inputs, keys);
		assert.strictEqual(tui.viewportTop, topBefore);

		handle.hide();
		await terminal.waitForRender();
		terminal.sendInput("\x1b[5~");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topBefore);
		tui.stop();
	});

	it("keeps viewport scrolling when an overlay is not focused", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const editor = new InputOverlay();
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;

		const hidden = tui.showOverlay(new InputOverlay());
		hidden.setHidden(true);
		const nonCapturing = new InputOverlay();
		tui.showOverlay(nonCapturing, { nonCapturing: true });
		const unfocused = new InputOverlay();
		const unfocusedHandle = tui.showOverlay(unfocused);
		unfocusedHandle.unfocus();
		await terminal.waitForRender();
		assert.strictEqual(nonCapturing.focused, false);
		assert.strictEqual(unfocused.focused, false);

		terminal.sendInput("\x1b[5~");
		terminal.sendInput("\x1b[<64;10;3M");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topBefore);
		assert.deepStrictEqual(nonCapturing.inputs, []);
		assert.deepStrictEqual(unfocused.inputs, []);
		tui.stop();
	});

	it("keeps viewport scrolling while transcript search is focused", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;

		terminal.sendInput("\x1b[102;6u");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("↑ ↓")));

		terminal.sendInput("\x1b[5~");
		terminal.sendInput("\x1b[<64;1;4M");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topBefore);
		assert.ok(terminal.getViewport().some((line) => line.includes("↑ ↓")));
		tui.stop();
	});

	it("defers viewport keys to a focused list instead of scrolling the transcript (#7629)", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const list = new SelectList(
			Array.from({ length: 12 }, (_, index) => ({ value: `item-${index}`, label: `item-${index}` })),
			3,
			{
				selectedPrefix: (text) => text,
				selectedText: (text) => text,
				description: (text) => text,
				scrollInfo: (text) => text,
				noMatch: (text) => text,
			},
		);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.addChild(list);
		tui.setFocus(list);
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;

		terminal.sendInput("\x1b[6~"); // PageDown
		terminal.sendInput("\x1b[1;5H"); // Ctrl+Home
		await terminal.waitForRender();
		assert.strictEqual(list.getSelectedItem()?.value, "item-3");
		assert.strictEqual(tui.viewportTop, topBefore);
		tui.stop();
	});

	it("gives viewport keys back to the transcript when editor autocomplete closes (#7629)", async () => {
		const terminal = new VirtualTerminal(40, 8);
		const tui = new TuiAltScreen(terminal);
		const editor = new Editor(tui, defaultEditorTheme);
		let submitted = "";
		editor.onSubmit = (text) => {
			submitted = text;
		};
		editor.setAutocompleteProvider({
			getSuggestions: async () => ({
				items: Array.from({ length: 12 }, (_, index) => ({
					value: `/command-${index}`,
					label: `command-${index}`,
				})),
				prefix: "/",
			}),
			applyCompletion: (lines, cursorLine, _cursorCol, item) => ({
				lines: lines.map((line, index) => (index === cursorLine ? item.value : line)),
				cursorLine,
				cursorCol: item.value.length,
			}),
		});
		tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.addChild(editor);
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("/");
		await new Promise((resolve) => setImmediate(resolve));
		await terminal.waitForRender();
		assert.strictEqual(editor.isShowingAutocomplete(), true);
		const topWithMenu = tui.viewportTop;
		terminal.sendInput("\x1b[6~"); // PageDown pages the menu
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, topWithMenu);

		terminal.sendInput("\r");
		await terminal.waitForRender();
		assert.strictEqual(submitted, "/command-5");
		assert.strictEqual(editor.isShowingAutocomplete(), false);
		const topWithoutMenu = tui.viewportTop;
		terminal.sendInput("\x1b[5~"); // PageUp scrolls the transcript again
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topWithoutMenu);
		tui.stop();
	});
});

describe("TuiAltScreen fullscreen entry", () => {
	// What a shell shows when the user has just started the program: the cursor waits on the next line.
	const SHELL = "$ ls\r\nnotes.txt\r\n$ atomic\r\n";
	const SHELL_SCREEN = ["$ ls", "notes.txt", "$ atomic", ""];
	const BLANK_SCREEN = ["", "", "", ""];
	const FRAME_SCREEN = ["first frame", "", "", ""];

	function writesOf(terminal: RecordingTerminal): string[] {
		return terminal.events.flatMap((event) => (event.type === "write" ? [event.data] : []));
	}

	// Which terminal the renderer runs in decides whether entering fullscreen holds an update.
	const TERMINAL_ENV = ["TERM", "TERM_PROGRAM", "ALACRITTY_WINDOW_ID"] as const;
	type TerminalEnv = Partial<Record<(typeof TERMINAL_ENV)[number], string>>;
	let savedTerminalEnv: TerminalEnv = {};

	function setTerminalEnv(env: TerminalEnv): void {
		for (const key of TERMINAL_ENV) {
			const value = env[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}

	beforeEach(() => {
		savedTerminalEnv = Object.fromEntries(TERMINAL_ENV.map((key) => [key, process.env[key]]));
		setTerminalEnv({ TERM: "xterm-256color" });
	});

	afterEach(() => {
		setTerminalEnv(savedTerminalEnv);
	});

	/** Stop `performance.now()` at a time the test moves forward itself. */
	function controlClock(t: TestContext): { advance(ms: number): void } {
		let now = 1_000;
		t.mock.method(performance, "now", () => now);
		return {
			advance(ms: number) {
				now += ms;
			},
		};
	}

	async function startFullscreen(t: TestContext, firstFrameAfterMs: number) {
		const clock = controlClock(t);
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("first frame", 0, 0));
		tui.start();
		clock.advance(firstFrameAfterMs);
		await terminal.waitForRender();
		return { clock, terminal, tui };
	}

	it("keeps the shell on screen until the first frame replaces it", async (t) => {
		const { terminal, tui } = await startFullscreen(t, 30);
		const presented = await presentedScreens(writesOf(terminal), 20, 4, SHELL);
		tui.stop({ preserveScreen: true });

		assert.deepStrictEqual(presented.screens, [SHELL_SCREEN, FRAME_SCREEN]);
		assert.strictEqual(presented.held, false);
	});

	it("draws a late first frame in an update of its own after the cleared screen", async (t) => {
		// A terminal ends an update held open too long, and may not restart its clock when one begins again.
		const { terminal, tui } = await startFullscreen(t, 60);
		const writes = writesOf(terminal);
		const presented = await presentedScreens(writes, 20, 4, SHELL);
		tui.stop({ preserveScreen: true });

		assert.deepStrictEqual(presented.screens, [SHELL_SCREEN, BLANK_SCREEN, FRAME_SCREEN]);
		assert.strictEqual(presented.held, false);
		const frame = writes.find((write) => write.includes("first frame"));
		assert.ok(frame?.startsWith("\x1b[?2026l\x1b[?2026h"), JSON.stringify(frame));
		assert.ok(frame.endsWith("\x1b[?2026l"), JSON.stringify(frame));
	});

	it("ends the entry update before a first frame that took longer than the bound to compose", async (t) => {
		const clock = controlClock(t);
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		let renders = 0;
		tui.addChild({
			render: () => {
				// The first layout is slow, as when a large transcript is laid out for the first time.
				if (renders++ === 0) clock.advance(150);
				return ["first frame"];
			},
			invalidate() {},
		});
		tui.start();
		await terminal.waitForRender();
		const writes = writesOf(terminal);
		const presented = await presentedScreens(writes, 20, 4, SHELL);
		tui.stop({ preserveScreen: true });

		assert.deepStrictEqual(presented.screens, [SHELL_SCREEN, BLANK_SCREEN, FRAME_SCREEN]);
		const frame = writes.find((write) => write.includes("first frame"));
		assert.ok(frame?.startsWith("\x1b[?2026l\x1b[?2026h"), JSON.stringify(frame));
	});

	it("shows the cleared screen and then the first frame on a terminal without synchronized output", async (t) => {
		for (const firstFrameAfterMs of [30, 150]) {
			const { terminal, tui } = await startFullscreen(t, firstFrameAfterMs);
			const presented = await presentedScreens(writesOf(terminal), 20, 4, SHELL, { synchronizedOutput: false });
			tui.stop({ preserveScreen: true });

			assert.deepStrictEqual(
				presented.screens,
				[SHELL_SCREEN, BLANK_SCREEN, FRAME_SCREEN],
				`${firstFrameAfterMs} ms`,
			);
		}
	});

	it("keeps the shell on screen each time fullscreen is entered again", async (t) => {
		const { clock, terminal, tui } = await startFullscreen(t, 30);
		tui.stop({ preserveScreen: true });
		// Time spent in an external editor or a subshell does not count against the next entry.
		clock.advance(60_000);
		tui.start();
		clock.advance(30);
		await terminal.waitForRender();
		const presented = await presentedScreens(writesOf(terminal), 20, 4, SHELL);
		tui.stop({ preserveScreen: true });

		assert.deepStrictEqual(presented.screens, [SHELL_SCREEN, FRAME_SCREEN, SHELL_SCREEN, FRAME_SCREEN]);
		assert.strictEqual(presented.held, false);
	});

	it("holds the entry update on a terminal that answers queries while an update is open", async (t) => {
		setTerminalEnv({ TERM: "xterm-256color", TERM_PROGRAM: "other-terminal" });
		const { terminal, tui } = await startFullscreen(t, 30);
		const writes = writesOf(terminal);
		tui.stop({ preserveScreen: true });

		assert.ok(writes[0]?.startsWith("\x1b[?2026h\x1b[?1049h"), JSON.stringify(writes[0]));
	});

	for (const [terminalName, env] of [
		["WezTerm", { TERM: "xterm-256color", TERM_PROGRAM: "WezTerm" }],
		["Alacritty", { TERM: "xterm-256color", ALACRITTY_WINDOW_ID: "94371" }],
		["TERM=alacritty", { TERM: "alacritty" }],
		["TERM=alacritty-direct", { TERM: "alacritty-direct" }],
	] as const) {
		it(`enters fullscreen as before on ${terminalName}, which answers queries only once an update ends`, async (t) => {
			setTerminalEnv(env);
			const { terminal, tui } = await startFullscreen(t, 30);
			const writes = writesOf(terminal);
			const presented = await presentedScreens(writes, 20, 4, SHELL);
			tui.stop({ preserveScreen: true });

			assert.ok(writes[0]?.startsWith("\x1b[?1049h"), JSON.stringify(writes[0]));
			assert.deepStrictEqual(presented.screens, [SHELL_SCREEN, BLANK_SCREEN, FRAME_SCREEN]);
			const frame = writes.find((write) => write.includes("first frame"));
			assert.ok(frame?.startsWith("\x1b[?2026h"), JSON.stringify(frame));

			// Stopping before the first frame leaves through the cleared screen, as before.
			const stoppedEarly = new RecordingTerminal(20, 4);
			const early = new TuiAltScreen(stoppedEarly);
			early.addChild(new Text("first frame", 0, 0));
			early.start();
			early.stop({ preserveScreen: true });
			const presentedEarly = await presentedScreens(writesOf(stoppedEarly), 20, 4, SHELL);
			assert.deepStrictEqual(presentedEarly.screens, [SHELL_SCREEN, BLANK_SCREEN, SHELL_SCREEN]);
			assert.strictEqual(presentedEarly.held, false);
		});
	}

	it("returns to the shell without a blank screen when stopped before the first frame", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("first frame", 0, 0));
		tui.start();
		tui.stop({ preserveScreen: true });
		const presented = await presentedScreens(writesOf(terminal), 20, 4, SHELL);

		assert.deepStrictEqual(presented.screens, [SHELL_SCREEN]);
		assert.strictEqual(presented.held, false);
	});

	it("prints the transcript under the shell without a blank screen when stopped before the first frame", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("first frame", 0, 0));
		tui.start();
		tui.stop();
		const presented = await presentedScreens(writesOf(terminal), 20, 4, SHELL);

		assert.deepStrictEqual(presented.screens, [SHELL_SCREEN, ["notes.txt", "$ atomic", "first frame", ""]]);
		assert.strictEqual(presented.held, false);
	});

	it("ends the entry update when the transcript cannot be drawn on a stop before the first frame", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild({
			render: () => {
				throw new Error("render failed");
			},
			invalidate() {},
		});
		tui.start();
		assert.throws(() => tui.stop(), /render failed/);
		const presented = await presentedScreens(writesOf(terminal), 20, 4, SHELL);

		assert.strictEqual(presented.held, false);
	});

	it("draws every frame, the first one too, as one synchronized update", async (t) => {
		const { terminal, tui } = await startFullscreen(t, 30);
		const text = tui.children[0];
		assert.ok(text instanceof Text);
		text.setText("second frame");
		tui.requestRender();
		await terminal.waitForRender();
		const frames = writesOf(terminal).filter((write) => write.includes("frame"));
		tui.stop({ preserveScreen: true });

		assert.strictEqual(frames.length, 2);
		for (const frame of frames) {
			assert.ok(frame.startsWith("\x1b[?2026h"), JSON.stringify(frame));
			assert.ok(frame.endsWith("\x1b[?2026l"), JSON.stringify(frame));
		}
	});

	it("resets terminal modes as one synchronized update when stopped after a frame", async (t) => {
		const { terminal, tui } = await startFullscreen(t, 30);
		const writesBeforeStop = writesOf(terminal).length;
		tui.stop({ preserveScreen: true });
		const reset = writesOf(terminal)
			.slice(writesBeforeStop)
			.find((write) => write.includes("\x1b[?1006l"));

		assert.ok(reset?.startsWith("\x1b[?2026h") && reset.endsWith("\x1b[?7h\x1b[?2026l"), JSON.stringify(reset));
	});
});
