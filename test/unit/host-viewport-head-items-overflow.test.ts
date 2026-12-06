import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
	HeldViewport,
	type HostViewportMove,
	moveHostViewport,
	OVERFLOW_ABOVE_ROW,
	OVERFLOW_BELOW_ROW,
	OVERFLOW_COUNT,
	paintHostViewport,
	rebaseHostViewport,
	SELECTED_ROW_PREFIX,
	viewDocument,
} from "../../packages/coding-agent/src/modes/interactive-engine/host-viewport.ts";

// A list whose first row stays above the scrolled rows and takes the cursor too (the agent panel's main row), with
// "↑ N more" and "+N more" rows the host shows only while items are hidden there (#7111).

const DIM = (text: string) => `\x1b[2m${text}\x1b[22m`;

interface ListOptions {
	readonly withMain?: boolean;
	readonly overflow?: boolean;
	readonly selectable?: (index: number) => boolean;
}

/** A "main" head item, an overflow row above, `keys` as one-row items, an overflow row below, and a hint. */
function list(keys: readonly string[], options: ListOptions = {}) {
	const lines: string[] = [];
	const rowKeys: string[] = [];
	const row = (line: string, key: string) => {
		lines.push(line);
		rowKeys.push(key);
	};
	if (options.withMain !== false) {
		row("  main", "main");
		row("> main", `${SELECTED_ROW_PREFIX}main`);
	}
	if (options.overflow !== false) row(DIM(`  ↑ ${OVERFLOW_COUNT} more`), OVERFLOW_ABOVE_ROW);
	const head = lines.length;
	keys.forEach((key, index) => {
		row(`  ${key}`, key);
		if (options.selectable?.(index) !== false) row(`> ${key}`, `${SELECTED_ROW_PREFIX}${key}`);
	});
	const footStart = lines.length;
	if (options.overflow !== false) row(DIM(`  +${OVERFLOW_COUNT} more`), OVERFLOW_BELOW_ROW);
	row("hint", "");
	return viewDocument(lines, rowKeys, { head, foot: lines.length - footStart });
}

const keys = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => `a${from + index}`);
/** The panel's height: the main row, 8 scrolled rows and the hint. */
const HEIGHT = 10;

describe("a head item and overflow rows", () => {
	test("the main row (a head item) is drawn selected in place under the cursor, and the hidden items are counted", () => {
		const doc = list(keys(0, 30));
		assert.deepEqual(paintHostViewport(doc, { top: 0, end: false, cursor: "main" }, HEIGHT).lines, [
			"> main",
			...keys(0, 8).map((key) => `  ${key}`),
			DIM("  +22 more"),
			"hint",
		]);
		assert.deepEqual(paintHostViewport(doc, { top: 5, end: false, cursor: "a7" }, HEIGHT).lines, [
			"  main",
			DIM("  ↑ 5 more"),
			"  a5",
			"  a6",
			"> a7",
			...keys(8, 13).map((key) => `  ${key}`),
			DIM("  +17 more"),
			"hint",
		]);
		// At the end nothing is hidden below.
		assert.deepEqual(paintHostViewport(doc, { top: 22, end: false, cursor: "a29" }, HEIGHT).lines.slice(-3), [
			"  a28",
			"> a29",
			"hint",
		]);
	});

	test("a count of any width takes the placeholder's place inside the row's styling", () => {
		const doc = list(keys(0, 1_200));
		const painted = paintHostViewport(doc, { top: 1_000, end: false, cursor: "a1000" }, HEIGHT);
		assert.equal(painted.lines[1], DIM("  ↑ 1000 more"));
		assert.equal(painted.lines.at(-2), DIM("  +192 more"));
		// The overflow rows are their own frame rows: a click on one reaches that row, which is no item.
		assert.equal(doc.rowKeys?.[painted.rows[1]!], OVERFLOW_ABOVE_ROW);
	});

	test("the cursor moves between the head item and the list; on the head item the list does not scroll", () => {
		const doc = list(keys(0, 30));
		const at = (top: number, cursor: string) => ({ top, end: false, cursor });
		assert.deepEqual(moveHostViewport(doc, at(0, "a0"), HEIGHT, "cursorUp"), at(0, "main"));
		// Up from a scrolled list's first shown row moves within the list.
		assert.deepEqual(moveHostViewport(doc, at(5, "a5"), HEIGHT, "cursorUp"), at(4, "a4"));
		assert.deepEqual(moveHostViewport(doc, at(5, "a5"), HEIGHT, "cursorFirst"), at(5, "main"));
		assert.deepEqual(moveHostViewport(doc, at(5, "main"), HEIGHT, "cursorDown"), at(0, "a0"));
		assert.deepEqual(moveHostViewport(doc, at(0, "main"), HEIGHT, "cursorLast"), at(22, "a29"));
		// Up on the head item is off the list's top: the engine decides (the panel closes).
		assert.equal(moveHostViewport(doc, at(0, "main"), HEIGHT, "cursorUp"), undefined);
		// A page down from the head item counts from just above the list.
		assert.deepEqual(moveHostViewport(doc, at(0, "main"), HEIGHT, "cursorPageDown"), at(0, "a7"));
		assert.deepEqual(moveHostViewport(doc, at(0, "a3"), HEIGHT, "cursorPageUp"), at(0, "main"));
	});

	test("when the cursor's item goes, the cursor takes the item now at its place, and the head item only when none is left", () => {
		const before = list(keys(0, 30));
		const gone = list(keys(0, 30).filter((key) => key !== "a12"));
		assert.equal(rebaseHostViewport(before, gone, { top: 8, end: false, cursor: "a12" }, HEIGHT).cursor, "a13");
		const lastGone = list(keys(0, 29));
		assert.equal(rebaseHostViewport(before, lastGone, { top: 22, end: false, cursor: "a29" }, HEIGHT).cursor, "a28");
		assert.equal(rebaseHostViewport(before, list([]), { top: 22, end: false, cursor: "a29" }, HEIGHT).cursor, "main");
		// The head item keeps the cursor while the list changes under it, and the reader keeps the rows they read.
		const kept = rebaseHostViewport(before, list(keys(0, 40)), { top: 5, end: false, cursor: "main" }, HEIGHT);
		assert.deepEqual(kept, { top: 5, end: false, cursor: "main" });
	});

	test("an engine request for the head item moves the cursor there and leaves the list where it is", () => {
		const held = new HeldViewport();
		const doc = list(keys(0, 30));
		const spec = { head: 3, foot: 2, keys: {}, height: HEIGHT };
		held.frame(doc.lines, doc.rowKeys, spec, 40);
		assert.ok(held.move("cursorLast", 40));
		const scrolled = held.state(40).scrollTop;
		held.frame(doc.lines, doc.rowKeys, { ...spec, request: { version: 1, seen: 1, cursor: "main" } }, 40);
		assert.equal(scrolled, 22);
		assert.equal(held.state(40).cursorKey, "main");
		assert.equal(held.state(40).scrollTop, scrolled);
	});

	test("a document that fills its height never paints the overflow rows, so it never paints more than its height", () => {
		const held = new HeldViewport();
		const doc = list(keys(0, 30));
		held.frame(doc.lines, doc.rowKeys, { head: 3, foot: 2, keys: {}, fill: true, height: HEIGHT }, 40);
		assert.ok(held.move("cursorLast", 40));
		const painted = held.paint(40);
		assert.equal(painted.lines.length, HEIGHT);
		assert.ok(!painted.lines.some((line) => line.includes("more")));
	});

	test("random lists, moves and changes: the head item, the counts and the cursor stay right", () => {
		const moves: HostViewportMove[] = [
			"lineUp",
			"lineDown",
			"pageUp",
			"pageDown",
			"top",
			"bottom",
			"cursorUp",
			"cursorDown",
			"cursorPageUp",
			"cursorPageDown",
			"cursorFirst",
			"cursorLast",
		];
		for (let seed = 1; seed <= 40; seed++) {
			const next = random(seed);
			let serial = 0;
			const newKey = () => `k${++serial}`;
			let items = Array.from({ length: Math.floor(next() * 40) }, newKey);
			const withMain = next() < 0.8;
			const selectable = new Map<string, boolean>();
			const build = () =>
				list(items, {
					withMain,
					selectable: (index) => {
						const key = items[index]!;
						if (!selectable.has(key)) selectable.set(key, next() < 0.8);
						return selectable.get(key)!;
					},
				});
			const height = 3 + Math.floor(next() * 12);
			let doc = build();
			let position = rebaseHostViewport(
				viewDocument([], [], { head: 0, foot: 0 }),
				doc,
				{ top: 0, end: false },
				height,
			);
			for (let step = 0; step < 150; step++) {
				const roll = next();
				if (roll < 0.5) {
					position =
						moveHostViewport(doc, position, height, moves[Math.floor(next() * moves.length)]!) ?? position;
				} else {
					const previous = doc;
					const at = Math.floor(next() * (items.length + 1));
					if (roll < 0.65) items = [...items, newKey()];
					else if (roll < 0.8) items = [...items.slice(0, at), newKey(), ...items.slice(at)];
					else if (roll < 0.95) items = items.filter((_, index) => index !== at);
					else items = Array.from({ length: Math.floor(next() * 40) }, newKey);
					doc = build();
					const was = position.cursor;
					position = rebaseHostViewport(previous, doc, position, height);
					// A body item that went leaves the cursor in the list while the list has an item it can stand on.
					const bodySelectable = doc.items.filter((item) => item.selected !== undefined);
					if (was !== undefined && was !== "main" && !doc.itemAt.has(was) && bodySelectable.length > 0)
						assert.notEqual(position.cursor, "main", `seed ${seed} step ${step}: stays in the list`);
				}
				const where = `seed ${seed} step ${step}`;
				const painted = paintHostViewport(doc, position, height);
				const shown = Math.max(0, height - doc.head.length - doc.foot.length);
				const top = Math.max(0, Math.min(position.top, doc.body.length - shown));
				const body = doc.body.slice(top, top + shown);
				// Items hidden entirely above and below, counted from the body rows shown.
				const above = doc.items.filter((item) => item.first + item.count <= top).length;
				const below = doc.items.filter((item) => item.first >= top + body.length).length;
				const expected = [
					...(withMain ? [position.cursor === "main" ? "> main" : "  main"] : []),
					...(above > 0 ? [DIM(`  ↑ ${above} more`)] : []),
					...body.map((row) => {
						const line = doc.lines[row]!;
						return doc.rowKeys?.[row] === position.cursor ? `> ${line.slice(2)}` : line;
					}),
					...(below > 0 ? [DIM(`  +${below} more`)] : []),
					"hint",
				];
				assert.deepEqual(painted.lines, expected, where);
				assert.ok(
					painted.lines.length <= Math.max(height, doc.head.length + doc.foot.length) + 2,
					`${where}: fits`,
				);
				// The cursor stands on an item it can stand on whenever there is one, the head item first.
				const can = [
					...(withMain ? ["main"] : []),
					...doc.items.filter((item) => item.selected).map((item) => item.key),
				];
				if (can.length === 0) assert.equal(position.cursor, undefined, where);
				else assert.ok(can.includes(position.cursor ?? ""), `${where}: cursor ${position.cursor}`);
			}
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
