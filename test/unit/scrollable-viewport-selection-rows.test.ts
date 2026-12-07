import assert from "node:assert/strict";
import type { Component, SelectionRows } from "@bastani/atomic-tui";
import { mapSelectionRow } from "@bastani/atomic-tui/dist/selection-rows/index.js";
import { describe, test } from "vitest";
import { ScrollableComponentViewport } from "../../packages/coding-agent/src/modes/interactive/components/index.js";

/** A transcript whose rows belong to entries, as a chat transcript's do: entries keep their identity across pages. */
class EntryRows implements Component {
	readonly supportsRowWindow = true as const;
	entries: Array<{ id: object; rows: string[] }>;

	constructor(entries: Array<{ id: object; rows: string[] }>) {
		this.entries = entries;
	}

	rowCount(): number {
		return this.all().length;
	}

	renderRows(_width: number, startRow: number, endRow: number): string[] {
		return this.all().slice(startRow, endRow);
	}

	rowSegments(): Array<{ id: unknown; rows: number }> {
		return this.entries.map((entry) => ({ id: entry.id, rows: entry.rows.length }));
	}

	render(): string[] {
		return this.all();
	}

	invalidate(): void {}

	private all(): string[] {
		return this.entries.flatMap((entry) => entry.rows);
	}
}

function entry(name: string, count: number): { id: object; rows: string[] } {
	return { id: {}, rows: Array.from({ length: count }, (_, index) => `${name}-${index}`) };
}

/** The text a rendered row shows for stack row `row`, by asking the viewport's selection rows where it is. */
function shownRow(lines: readonly string[], rows: SelectionRows, row: number): string | undefined {
	const at = rows.rows.indexOf(row);
	return at < 0 ? undefined : lines[at];
}

describe("ScrollableComponentViewport selection rows (#7379)", () => {
	test("names the stack row each rendered row draws, and none for the pinned prompt or the jump row", () => {
		const viewport = new ScrollableComponentViewport(undefined, {
			pinnedPrompt: (text) => `PIN ${text}`,
			followIndicator: { render: () => ["↓ jump"] },
		});
		const transcript = new EntryRows([
			{
				id: {},
				rows: ["\x1b]133;A;atomic=user\x07ask", "row-1", "row-2", "row-3", "row-4", "row-5", "row-6", "row-7"],
			},
		]);
		viewport.setComponents([transcript]);
		viewport.setVisibleRows(5);
		viewport.render(30);
		viewport.scrollTo(2);
		const lines = viewport.render(30);
		const rows = viewport.selectionRows();
		assert.ok(rows);
		assert.equal(lines[0], "PIN ask");
		assert.equal(lines.at(-1), "↓ jump");
		assert.deepEqual(rows.rows, [undefined, 2, 3, 4, undefined]);
		assert.deepEqual(
			rows.rows.map((row, at) => (row === undefined ? undefined : lines[at])),
			[undefined, "row-2", "row-3", "row-4", undefined],
		);
		assert.deepEqual(rows.read(5, 7), ["row-5", "row-6", "row-7"]);
	});

	test("maps a selected row through a page of earlier entries read in above it and a reply growing below", () => {
		const viewport = new ScrollableComponentViewport();
		const later = entry("later", 6);
		const streaming = entry("reply", 2);
		const transcript = new EntryRows([later, streaming]);
		viewport.setComponents([transcript]);
		viewport.setVisibleRows(4);
		viewport.render(30);
		viewport.scrollTo(3);
		const before = viewport.render(30);
		const first = viewport.selectionRows();
		assert.ok(first);
		assert.equal(shownRow(before, first, 4), "later-4");

		transcript.entries = [entry("earlier", 5), later, { id: streaming.id, rows: [...streaming.rows, "reply-2"] }];
		const after = viewport.render(30);
		const second = viewport.selectionRows();
		assert.ok(second);
		const steps = second.changes(first.version);
		assert.ok(steps);
		const mapped = mapSelectionRow(4, steps);
		assert.equal(mapped, 9);
		assert.equal(shownRow(after, second, 9), "later-4", "the reader and the selection still see the same row");
		assert.deepEqual(second.read(9, 9), ["later-4"]);
	});

	test("cannot map rows across a width change, and maps rows an entry dropped to nothing", () => {
		const viewport = new ScrollableComponentViewport();
		const kept = entry("kept", 3);
		const dropped = entry("dropped", 3);
		const transcript = new EntryRows([dropped, kept]);
		viewport.setComponents([transcript]);
		viewport.setVisibleRows(4);
		viewport.render(30);
		const first = viewport.selectionRows();
		assert.ok(first);
		transcript.entries = [kept];
		viewport.render(30);
		const steps = viewport.selectionRows()?.changes(first.version);
		assert.ok(steps);
		assert.equal(mapSelectionRow(1, steps), undefined, "a row of the dropped entry");
		assert.equal(mapSelectionRow(4, steps), 1);
		const second = viewport.selectionRows();
		assert.ok(second);
		viewport.render(31);
		assert.equal(viewport.selectionRows()?.changes(second.version), undefined);
	});

	test("keeps rows of output drawn whole where a reload only added to its end", () => {
		const viewport = new ScrollableComponentViewport();
		let output = ["1", "2", "3", "4", "5"];
		const text: Component = { render: () => [...output], invalidate: () => {} };
		viewport.setComponents([text]);
		viewport.setVisibleRows(3);
		viewport.render(20);
		const first = viewport.selectionRows();
		assert.ok(first);
		output = [...output, "6", "7"];
		viewport.setComponents([{ render: () => [...output], invalidate: () => {} }]);
		viewport.render(20);
		const steps = viewport.selectionRows()?.changes(first.version);
		assert.ok(steps);
		assert.equal(mapSelectionRow(2, steps), 2);
		output = ["3", "4", "5", "6", "7", "8"];
		viewport.setComponents([{ render: () => [...output], invalidate: () => {} }]);
		viewport.render(20);
		const slid = viewport.selectionRows()?.changes(first.version);
		assert.ok(slid);
		assert.equal(mapSelectionRow(2, slid), undefined, "the retained tail moved: its rows are not the same rows");
	});

	test("leaves the column an auto scrollbar is drawn over out of the text columns while it shows", () => {
		let now = 0;
		const viewport = new ScrollableComponentViewport(undefined, { scrollbar: () => "auto", now: () => now });
		viewport.setComponents([new EntryRows([entry("row", 30)])]);
		viewport.setVisibleRows(5);
		viewport.render(20);
		assert.equal(viewport.selectionRows()?.width, 20, "no bar before a scroll");
		viewport.scrollBy(-3);
		const lines = viewport.render(20);
		assert.notEqual(lines[0]?.at(-1), " ", "the bar is drawn in the last column");
		assert.equal(viewport.selectionRows()?.width, 19);
		now += 60_000;
		viewport.render(20);
		assert.equal(viewport.selectionRows()?.width, 20, "the bar hid again");
	});
});
