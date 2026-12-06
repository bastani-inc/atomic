import assert from "node:assert";
import { describe, it } from "node:test";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import {
	lineRowChanges,
	mapSelectionRange,
	mapSelectionRow,
	type SelectionRows,
	SelectionRowVersions,
	segmentRowChanges,
} from "../src/selection-rows/index.ts";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { stripTerminalSequences } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const press = (x: number, y: number) => `\x1b[<0;${x + 1};${y + 1}M`;
const drag = (x: number, y: number) => `\x1b[<32;${x + 1};${y + 1}M`;
const release = (x: number, y: number) => `\x1b[<0;${x + 1};${y + 1}m`;
const wheelUp = (x: number, y: number) => `\x1b[<64;${x + 1};${y + 1}M`;
const wheelDown = (x: number, y: number) => `\x1b[<65;${x + 1};${y + 1}M`;

/** The text of each screen row the last frame drew highlighted, by row. */
function highlighted(tui: TuiAltScreen): Map<number, string> {
	const rows = new Map<number, string>();
	tui.getScreenLines().forEach((line, row) => {
		const start = line.indexOf("\x1b[7m");
		// The copy notice draws itself in reverse video too.
		if (start < 0 || stripTerminalSequences(line).includes("Copied!")) return;
		const end = line.indexOf("\x1b[27m", start);
		rows.set(row, stripTerminalSequences(line.slice(start, end < 0 ? undefined : end)));
	});
	return rows;
}

function lines(count: number, prefix = "line"): string {
	return Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`).join("\n");
}

/**
 * A boxed document that scrolls itself, as a task page's output does: `│ ` before each row, a pinned title row while
 * scrolled down, and a hint row below. It reports which document row each rendered row drew.
 */
class OwnViewport implements Component {
	top = 0;
	private readonly versions = new SelectionRowVersions();
	private drawn: (number | undefined)[] = [];
	private lastWidth = 1;

	doc: string[];
	private readonly height: number;

	constructor(doc: string[], height: number) {
		this.doc = doc;
		this.height = height;
	}

	scroll(delta: number): void {
		this.top = Math.max(0, Math.min(this.doc.length - 1, this.top + delta));
	}

	/** Rows replaced: `remove` rows at `at` give way to `insert`; the reader keeps the rows they read. */
	edit(at: number, remove: number, insert: string[]): void {
		const before = this.doc;
		this.doc = [...before.slice(0, at), ...insert, ...before.slice(at + remove)];
		this.versions.record(lineRowChanges(before, this.doc).length ? [{ at, remove, insert: insert.length }] : []);
		if (at < this.top) this.top = Math.max(0, this.top + insert.length - remove);
	}

	render(width: number): string[] {
		this.lastWidth = width;
		const body = this.top > 0 ? this.height - 2 : this.height - 1;
		this.drawn = [];
		const lines: string[] = [];
		if (this.top > 0) {
			lines.push("PINNED TITLE");
			this.drawn.push(undefined);
		}
		for (let index = 0; index < body; index++) {
			const row = this.top + index;
			lines.push(row < this.doc.length ? `│ ${this.doc[row]}` : "│");
			this.drawn.push(row < this.doc.length ? row : undefined);
		}
		lines.push("hint: wheel scrolls");
		this.drawn.push(undefined);
		return lines;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "wheel") return undefined;
		this.scroll((event.wheelDelta ?? 0) < 0 ? -1 : 1);
		return { handled: true };
	}

	selectionRows(): SelectionRows {
		const doc = this.doc;
		return {
			version: this.versions.version,
			rows: this.drawn,
			x: 2,
			width: Math.max(1, this.lastWidth - 2),
			changes: (version) => this.versions.changes(version),
			read: (from, to) => doc.slice(from, to + 1),
		};
	}

	invalidate(): void {}
}

describe("TuiAltScreen selection over scrolled content (#7379)", () => {
	it("keeps a main-chat selection on its text while an overlay is open elsewhere on the screen (#7379)", async () => {
		const terminal = new VirtualTerminal(30, 6);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text(lines(20), 0, 0));
		tui.start();
		try {
			await terminal.waitForRender();
			tui.showOverlay(new Text("dialog", 0, 0), { anchor: "bottom-right", width: 8 });
			await terminal.waitForRender();
			const screen = tui.getScreenLines().map(stripTerminalSequences);
			const row = screen.findIndex((line) => line.startsWith("line 16"));
			assert.ok(row >= 0, JSON.stringify(screen));
			terminal.sendInput(press(0, row));
			terminal.sendInput(drag(6, row));
			terminal.sendInput(release(6, row));
			await terminal.waitForRender();
			assert.deepStrictEqual([...highlighted(tui).values()], ["line 16"]);

			terminal.sendInput(wheelUp(0, 0));
			terminal.sendInput(wheelUp(0, 0));
			await terminal.waitForRender();
			const after = highlighted(tui);
			assert.deepStrictEqual([...after.values()], ["line 16"], "the highlight follows the selected line");
			assert.notStrictEqual([...after.keys()][0], row, "the content moved under the pointer");
			assert.strictEqual(await tui.copyActiveSelectionToClipboard(), true);
			assert.deepStrictEqual(copied, ["line 16"]);
		} finally {
			tui.stop();
		}
	});

	it("does not draw a transcript selection's highlight over an overlay above it (#7379)", async () => {
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { copyOnSelect: false });
		tui.addChild(new Text(lines(20, "transcript row"), 0, 0));
		tui.start();
		try {
			await terminal.waitForRender();
			tui.showOverlay(new Text("dialog", 0, 0), { anchor: "bottom-right", width: 8 });
			await terminal.waitForRender();
			const screen = tui.getScreenLines().map(stripTerminalSequences);
			const dialogRow = screen.findIndex((line) => line.includes("dialog"));
			assert.ok(dialogRow > 0, JSON.stringify(screen));
			terminal.sendInput(press(0, 0));
			terminal.sendInput(drag(29, dialogRow));
			terminal.sendInput(release(29, dialogRow));
			await terminal.waitForRender();
			const marked = highlighted(tui);
			assert.ok(marked.has(dialogRow), "the transcript cells beside the dialog are highlighted");
			assert.ok(
				[...marked.values()].every((text) => !text.includes("dialog")),
				JSON.stringify([...marked.entries()]),
			);
			assert.ok(stripTerminalSequences(tui.getScreenLines()[dialogRow] ?? "").includes("dialog"));
		} finally {
			tui.stop();
		}
	});

	const numbers = (count: number) => Array.from({ length: count }, (_, index) => String(index + 1));

	async function viewer(height = 8, options: { overlay?: boolean } = {}) {
		const terminal = new VirtualTerminal(30, height);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		const view = new OwnViewport(numbers(120), height);
		if (options.overlay) {
			tui.addChild(new Text(lines(40, "main"), 0, 0));
			tui.start();
			tui.showOverlay(view, { anchor: "top-left", width: "100%" });
		} else {
			tui.setLayoutRoot(view);
			tui.start();
		}
		await terminal.waitForRender();
		const rowOf = (text: string) =>
			tui.getScreenLines().findIndex((line) => stripTerminalSequences(line).trimEnd() === `│ ${text}`);
		const copy = async () => {
			copied.length = 0;
			assert.strictEqual(await tui.copyActiveSelectionToClipboard(), true);
			return copied[0];
		};
		return { terminal, tui, view, rowOf, copy, copied };
	}

	for (const overlay of [false, true]) {
		const where = overlay ? "an overlay" : "a layout component";
		it(`keeps the highlight on the selected rows of ${where} that scrolls itself, and copies them (#7379)`, async () => {
			const { terminal, tui, view, rowOf, copy } = await viewer(8, { overlay });
			try {
				view.top = 85;
				tui.requestRender();
				await terminal.waitForRender();
				const row = rowOf("90");
				assert.ok(row >= 0);
				terminal.sendInput(press(2, row));
				terminal.sendInput(drag(3, row));
				terminal.sendInput(release(3, row));
				await terminal.waitForRender();
				assert.deepStrictEqual([...highlighted(tui).values()], ["90"]);
				for (const delta of [-1, 1, 1, -2]) {
					for (let step = 0; step < Math.abs(delta); step++)
						terminal.sendInput(delta < 0 ? wheelUp(5, 3) : wheelDown(5, 3));
					await terminal.waitForRender();
					const marked = highlighted(tui);
					assert.deepStrictEqual([...marked.values()], ["90"], `after scrolling ${delta}`);
					assert.strictEqual([...marked.keys()][0], rowOf("90"));
				}
				assert.strictEqual(await copy(), "90");
			} finally {
				tui.stop();
			}
		});
	}

	it("lets a selection leave the frame and come back, and copies rows scrolled out of view without the border (#7379)", async () => {
		const { terminal, tui, view, rowOf, copy } = await viewer();
		try {
			view.top = 85;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.sendInput(press(2, rowOf("88")));
			terminal.sendInput(drag(3, rowOf("90")));
			terminal.sendInput(release(3, rowOf("90")));
			await terminal.waitForRender();
			assert.deepStrictEqual([...highlighted(tui).values()], ["88", "89", "90"]);
			view.top = 20;
			tui.requestRender();
			await terminal.waitForRender();
			assert.deepStrictEqual([...highlighted(tui).values()], [], "nothing selected is in view");
			assert.strictEqual(await copy(), "88\n89\n90");
			view.top = 89;
			tui.requestRender();
			await terminal.waitForRender();
			assert.deepStrictEqual([...highlighted(tui).values()], ["90"], "the selected row back in view");
			assert.strictEqual(await copy(), "88\n89\n90");
		} finally {
			tui.stop();
		}
	});

	it("never highlights a pinned row or a hint row drawn among the document rows (#7379)", async () => {
		const { terminal, tui, view, rowOf } = await viewer();
		try {
			view.top = 50;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.sendInput(press(2, rowOf("51")));
			terminal.sendInput(drag(10, 7));
			terminal.sendInput(release(10, 7));
			await terminal.waitForRender();
			const marked = highlighted(tui);
			assert.ok(!marked.has(0), "the pinned title row");
			assert.ok(!marked.has(7), "the hint row");
			assert.deepStrictEqual([...marked.values()], ["51", "52", "53", "54", "55", "56"]);
		} finally {
			tui.stop();
		}
	});

	it("copies the rows the screen showed when the copy began if the component's read fails after a repaint (#7379)", async () => {
		const { terminal, tui, view, rowOf, copied } = await viewer();
		let fail: (lines: undefined) => void = () => {};
		const rowsOf = view.selectionRows.bind(view);
		view.selectionRows = () => ({
			...rowsOf(),
			read: () =>
				new Promise<undefined>((resolve) => {
					fail = resolve;
				}),
		});
		try {
			view.top = 85;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.sendInput(press(2, rowOf("88")));
			terminal.sendInput(drag(3, rowOf("89")));
			terminal.sendInput(release(3, rowOf("89")));
			await terminal.waitForRender();
			const copying = tui.copyActiveSelectionToClipboard();
			view.top = 30;
			tui.showOverlay(new Text("cover", 0, 0), { anchor: "top-left", width: "100%" });
			tui.requestRender();
			await terminal.waitForRender();
			fail(undefined);
			assert.strictEqual(await copying, true);
			assert.deepStrictEqual(copied, ["88\n89"], "the rows drawn when the copy began, not what is drawn there now");
		} finally {
			tui.stop();
		}
	});

	it("fails at once to copy a selection over more rows than a copy holds, whatever rows a component names (#7379)", async () => {
		const { terminal, tui, view, rowOf, copied } = await viewer();
		const rowsOf = view.selectionRows.bind(view);
		let huge = false;
		view.selectionRows = () => {
			const rows = rowsOf();
			// The last rendered rows claim to be the end of an enormous document.
			return huge ? { ...rows, rows: rows.rows.map((row) => (row === 90 ? Number.MAX_SAFE_INTEGER : row)) } : rows;
		};
		try {
			view.top = 85;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.sendInput(press(2, rowOf("88")));
			huge = true;
			terminal.sendInput(drag(3, rowOf("91")));
			terminal.sendInput(release(3, rowOf("91")));
			const started = performance.now();
			assert.strictEqual(await tui.copyActiveSelectionToClipboard(), false);
			assert.ok(performance.now() - started < 1000, "no walk over the rows between");
			assert.deepStrictEqual(copied, []);
			tui.requestRender();
			await terminal.waitForRender();
			assert.ok(stripTerminalSequences(tui.getScreenLines().join("\n")).includes("Copy failed"));
		} finally {
			tui.stop();
		}
	});

	it("reaches the row under a held pointer as the wheel scrolls the component, as the release there copies (#7379)", async () => {
		const { terminal, tui, view, rowOf, copied } = await viewer();
		try {
			view.top = 85;
			tui.requestRender();
			await terminal.waitForRender();
			const row = rowOf("88");
			terminal.sendInput(press(2, row));
			for (let step = 0; step < 3; step++) terminal.sendInput(wheelDown(5, row));
			await terminal.waitForRender();
			assert.strictEqual(rowOf("91"), row, "the text moved three rows under the pointer");
			assert.deepStrictEqual([...highlighted(tui).values()], ["89", "90", "9"], "88 scrolled out above the frame");
			terminal.sendInput(release(2, row));
			await terminal.waitForRender();
			assert.strictEqual(await tui.copyActiveSelectionToClipboard(), true);
			assert.deepStrictEqual(copied.at(-1), "88\n89\n90\n9");
		} finally {
			tui.stop();
		}
	});

	it("extends a held word selection by the words of the frame it paints, as the layout moves the component (#7379)", async () => {
		const terminal = new VirtualTerminal(30, 10);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		// Rows alternate a long word with short ones, so reading a word from the wrong row shows.
		const view = new OwnViewport(
			Array.from({ length: 120 }, (_, index) =>
				(index + 1) % 2 === 0 ? `${index + 1} longerword` : `${index + 1} a b c d e f g h`,
			),
			8,
		);
		const header = new Text("header", 0, 0);
		tui.setLayoutRoot(
			new VStack([
				{ component: header, basis: "auto", minSize: 1 },
				{ component: view, basis: 0, grow: 1, minSize: 1 },
			]),
		);
		tui.start();
		try {
			view.top = 85;
			tui.requestRender();
			await terminal.waitForRender();
			const rowOf = (text: string) =>
				tui.getScreenLines().findIndex((line) => stripTerminalSequences(line).startsWith(`│ ${text} `));
			const row = rowOf("88");
			const x = stripTerminalSequences(tui.getScreenLines()[row] ?? "").indexOf("longerword") + 3;
			terminal.sendInput(press(x, row));
			terminal.sendInput(release(x, row));
			terminal.sendInput(press(x, row));
			await terminal.waitForRender();
			assert.deepStrictEqual([...highlighted(tui).values()], ["longerword"], "a double click selects the word");
			// One paint: the header above gains a row and the wheel scrolls the component up by one row.
			terminal.sendInput(wheelUp(x, row));
			header.setText("header\nmore");
			await terminal.waitForRender();
			const marked = highlighted(tui);
			assert.ok(rowOf("86") === row, "the text moved two rows down under the pointer");
			assert.deepStrictEqual(
				marked.get(row),
				"longerword",
				`the word now under the pointer is selected whole: ${JSON.stringify([...marked.entries()])}`,
			);
			assert.deepStrictEqual(marked.get(row + 1), "87 a b c d e f g h");
			assert.deepStrictEqual(marked.get(row + 2), "88 longerword", "through the word first selected");
			terminal.sendInput(release(x, row));
			await terminal.waitForRender();
			assert.strictEqual(await tui.copyActiveSelectionToClipboard(), true);
			assert.deepStrictEqual(copied.at(-1), "longerword\n87 a b c d e f g h\n88 longerword");
		} finally {
			tui.stop();
		}
	});

	it("extends a held word selection the same way when rows are added above in the paint that scrolls it (#7379)", async () => {
		const { terminal, tui, view, copied } = await viewer();
		view.doc = Array.from({ length: 120 }, (_, index) =>
			(index + 1) % 2 === 0 ? `${index + 1} longerword` : `${index + 1} a b c d e f g h`,
		);
		try {
			view.top = 85;
			tui.requestRender();
			await terminal.waitForRender();
			const rowOf = (text: string) =>
				tui.getScreenLines().findIndex((line) => stripTerminalSequences(line).startsWith(`│ ${text} `));
			const row = rowOf("88");
			const x = stripTerminalSequences(tui.getScreenLines()[row] ?? "").indexOf("longerword") + 3;
			terminal.sendInput(press(x, row));
			terminal.sendInput(release(x, row));
			terminal.sendInput(press(x, row));
			await terminal.waitForRender();
			assert.deepStrictEqual([...highlighted(tui).values()], ["longerword"]);
			// One paint: two rows read in above (the reader stays on the rows they read) and a wheel step up. The row now
			// under the pointer comes before the word first selected, though its number is past that word's old number.
			view.edit(0, 0, ["earlier 1", "earlier 2"]);
			terminal.sendInput(wheelUp(x, row));
			await terminal.waitForRender();
			assert.ok(rowOf("87") === row, "the text moved one row down under the pointer");
			const held = highlighted(tui);
			assert.deepStrictEqual(
				[...held.values()],
				[" c d e f g h", "88 longerword"],
				"from the space under the pointer through the word first selected",
			);
			terminal.sendInput(release(x, row));
			await terminal.waitForRender();
			assert.deepStrictEqual(
				[...highlighted(tui).entries()],
				[...held.entries()],
				"the release keeps what was shown",
			);
			assert.strictEqual(await tui.copyActiveSelectionToClipboard(), true);
			assert.deepStrictEqual(copied.at(-1), " c d e f g h\n88 longerword");
		} finally {
			tui.stop();
		}
	});

	it("follows the selected rows when rows are added above them, and ends when its rows are removed (#7379)", async () => {
		const { terminal, tui, view, rowOf, copy } = await viewer();
		try {
			view.top = 85;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.sendInput(press(2, rowOf("90")));
			terminal.sendInput(drag(3, rowOf("90")));
			terminal.sendInput(release(3, rowOf("90")));
			await terminal.waitForRender();
			view.edit(0, 0, ["e1", "e2", "e3"]);
			tui.requestRender();
			await terminal.waitForRender();
			assert.deepStrictEqual([...highlighted(tui).values()], ["90"]);
			assert.strictEqual(await copy(), "90");
			view.edit(view.doc.indexOf("89"), 3, ["x"]);
			tui.requestRender();
			await terminal.waitForRender();
			assert.deepStrictEqual([...highlighted(tui).values()], []);
			assert.strictEqual(tui.hasActiveSelection(), false);
		} finally {
			tui.stop();
		}
	});
});

describe("selection row changes (#7379)", () => {
	/** Every ordered pick of items from `ids`, each with 0 to 2 rows. */
	function layouts(ids: readonly string[]): Array<Array<{ id: string; rows: number }>> {
		const result: Array<Array<{ id: string; rows: number }>> = [[]];
		for (const id of ids) {
			const grown: Array<Array<{ id: string; rows: number }>> = [];
			for (const layout of result) {
				grown.push(layout);
				for (let rows = 0; rows <= 2; rows++) grown.push([...layout, { id, rows }]);
			}
			result.splice(0, result.length, ...grown);
		}
		return result;
	}

	it("maps every row of an item both layouts keep to the same row of that item, and no other row anywhere", () => {
		const all = layouts(["a", "b", "c"]);
		let checked = 0;
		for (const previous of all) {
			for (const next of all) {
				const changes = segmentRowChanges(previous, next);
				assert.ok(changes !== undefined, "items in the same order always map");
				const nextStart = new Map<string, number>();
				let row = 0;
				for (const segment of next) {
					nextStart.set(segment.id, row);
					row += segment.rows;
				}
				row = 0;
				for (const segment of previous) {
					const kept = next.find((candidate) => candidate.id === segment.id);
					for (let offset = 0; offset < segment.rows; offset++, row++) {
						const expected =
							kept !== undefined && offset < kept.rows ? (nextStart.get(segment.id) ?? 0) + offset : undefined;
						assert.strictEqual(
							mapSelectionRow(row, [changes]),
							expected,
							JSON.stringify({ previous, next, row }),
						);
						checked++;
					}
				}
			}
		}
		assert.ok(checked > 1000);
	});

	it("maps a range only when the same rows stay together, for every change to a short document", () => {
		let checked = 0;
		let mapped = 0;
		for (let length = 0; length <= 6; length++) {
			const before = Array.from({ length }, (_, index) => `r${index}`);
			for (let at = 0; at <= length; at++)
				for (let remove = 0; at + remove <= length; remove++)
					for (let insert = 0; insert <= 2; insert++) {
						const after = [
							...before.slice(0, at),
							...Array.from({ length: insert }, (_, index) => `new${index}`),
							...before.slice(at + remove),
						];
						for (let from = 0; from < length; from++)
							for (let to = from; to < length; to++) {
								const range = mapSelectionRange(from, to, [[{ at, remove, insert }]]);
								const selected = before.slice(from, to + 1);
								const start = after.indexOf(selected[0] ?? "");
								const together = start >= 0 && selected.every((row, offset) => after[start + offset] === row);
								checked++;
								if (range === undefined) {
									assert.ok(!together, JSON.stringify({ before, at, remove, insert, from, to }));
									continue;
								}
								mapped++;
								assert.deepStrictEqual(after.slice(range.from, range.to + 1), selected);
							}
					}
		}
		assert.ok(checked > 2000 && mapped > 500, `${checked} ranges, ${mapped} mapped`);
	});

	it("maps nothing when items change order", () => {
		assert.strictEqual(
			segmentRowChanges(
				[
					{ id: "a", rows: 1 },
					{ id: "b", rows: 1 },
				],
				[
					{ id: "b", rows: 1 },
					{ id: "a", rows: 1 },
				],
			),
			undefined,
		);
	});

	it("remembers a bounded run of versions and forgets them all on a reset", () => {
		const versions = new SelectionRowVersions();
		const first = versions.version;
		versions.record([{ at: 0, remove: 0, insert: 2 }]);
		versions.record([]);
		assert.strictEqual(versions.version !== first, true);
		const second = versions.version;
		versions.record([{ at: 5, remove: 1, insert: 0 }]);
		assert.strictEqual(mapSelectionRow(4, versions.changes(first) ?? []), 5, "row 4 became 6, then 5");
		assert.strictEqual(mapSelectionRow(3, versions.changes(first) ?? []), undefined, "row 3 became 5, then went");
		assert.strictEqual(mapSelectionRow(6, versions.changes(second) ?? []), 5);
		assert.deepStrictEqual(versions.changes(versions.version), []);
		assert.strictEqual(new SelectionRowVersions().changes(first), undefined, "another document's version");
		const kept: number[] = [];
		for (let index = 0; index < 100; index++) {
			kept.push(versions.version);
			versions.record([{ at: 0, remove: 0, insert: 1 }]);
		}
		assert.strictEqual(versions.changes(first), undefined, "too old to map");
		assert.strictEqual(mapSelectionRow(0, versions.changes(kept.at(-3) ?? 0) ?? []), 3);
		const last = versions.version;
		versions.reset();
		assert.strictEqual(versions.changes(last), undefined);
	});
});
