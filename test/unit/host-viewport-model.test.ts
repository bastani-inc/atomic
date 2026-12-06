import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
	HeldViewport,
	type HostViewportMove,
	moveHostViewport,
	paintHostViewport,
	rebaseHostViewport,
	rowsChangeOf,
	SELECTED_ROW_PREFIX,
	viewDocument,
} from "../../packages/coding-agent/src/modes/interactive-engine/host-viewport.ts";

// A component whose rows the host holds and scrolls itself: a title, the scrolled rows, and hints below them.
function document(body: number, options: { head?: number; foot?: number; selectable?: (row: number) => boolean } = {}) {
	const head = options.head ?? 1;
	const foot = options.foot ?? 1;
	const lines: string[] = Array.from({ length: head }, (_, row) => `title ${row}`);
	const rowKeys: string[] = Array.from({ length: head }, () => "");
	for (let row = 0; row < body; row++) {
		lines.push(`row ${row}`);
		rowKeys.push(`item-${row}`);
		if (!options.selectable?.(row)) continue;
		lines.push(`> row ${row}`);
		rowKeys.push(`${SELECTED_ROW_PREFIX}item-${row}`);
	}
	lines.push(...Array.from({ length: foot }, (_, row) => `hint ${row}`));
	rowKeys.push(...Array.from({ length: foot }, () => ""));
	return viewDocument(lines, rowKeys, { head, foot });
}

describe("host viewport", () => {
	test("paints the head, the scrolled rows from the top row the reader is at, and the foot, in the height given", () => {
		const painted = paintHostViewport(document(20), { top: 5, end: false }, 6);
		assert.deepEqual(painted.lines, ["title 0", "row 5", "row 6", "row 7", "row 8", "hint 0"]);
		assert.deepEqual(painted.rows, [0, 6, 7, 8, 9, 21]);
	});

	test("draws the item under the cursor as the component drew it selected, and never the others' selected rows", () => {
		const list = document(4, { selectable: () => true });
		const painted = paintHostViewport(list, { top: 0, end: false, cursor: "item-2" }, 10);
		assert.deepEqual(painted.lines, ["title 0", "row 0", "row 1", "> row 2", "row 3", "hint 0"]);
		// Each row painted is the frame row it shows, so a click on the cursor's row reaches the row it drew.
		assert.deepEqual(painted.rows, [0, 1, 3, 6, 7, 9]);
	});

	test("scrolls by a line, half a page and a page as the transcript's own viewport does, within the rows it holds", () => {
		const doc = document(40);
		const at = (top: number) => ({ top, end: false });
		// 10 rows: a title, 8 scrolled rows and a hint. A page is the rows shown less two, at least 4; half is 4.
		assert.deepEqual(moveHostViewport(doc, at(5), 10, "lineDown"), at(6));
		assert.deepEqual(moveHostViewport(doc, at(5), 10, "lineUp"), at(4));
		assert.deepEqual(moveHostViewport(doc, at(5), 10, "pageDown"), at(11));
		assert.deepEqual(moveHostViewport(doc, at(15), 10, "pageUp"), at(9));
		assert.deepEqual(moveHostViewport(doc, at(15), 10, "halfPageUp"), at(11));
		assert.deepEqual(moveHostViewport(doc, at(15), 10, "halfPageDown"), at(19));
		assert.deepEqual(moveHostViewport(doc, at(3), 10, "pageUp"), at(0));
		assert.deepEqual(moveHostViewport(doc, at(30), 10, "pageDown"), at(32));
		assert.deepEqual(moveHostViewport(doc, at(30), 10, "top"), at(0));
		assert.deepEqual(moveHostViewport(doc, at(3), 10, "bottom"), at(32));
	});

	test("a reader who reaches the end of a document that follows its end keeps following it", () => {
		const doc = document(40);
		assert.deepEqual(moveHostViewport(doc, { top: 30, end: false }, 10, "pageDown", { follow: true }), {
			top: 32,
			end: true,
		});
		assert.deepEqual(moveHostViewport(doc, { top: 32, end: true }, 10, "lineUp", { follow: true }), {
			top: 31,
			end: false,
		});
	});

	test("a move past the rows the host holds goes to the engine, which has more rows on that side", () => {
		const doc = document(40);
		assert.equal(moveHostViewport(doc, { top: 0, end: false }, 10, "lineUp", { before: true }), undefined);
		assert.equal(moveHostViewport(doc, { top: 2, end: false }, 10, "top", { before: true }), undefined);
		assert.equal(moveHostViewport(doc, { top: 32, end: true }, 10, "pageDown", { after: true }), undefined);
		// Without more rows there, the move stops at the edge and goes nowhere.
		assert.deepEqual(moveHostViewport(doc, { top: 0, end: false }, 10, "lineUp"), { top: 0, end: false });
		// Moves that stay inside are the host's, whatever lies beyond.
		assert.deepEqual(moveHostViewport(doc, { top: 5, end: false }, 10, "lineUp", { before: true }), {
			top: 4,
			end: false,
		});
	});

	test("moves the cursor to the next or previous item it can stand on, and scrolls the least to show it", () => {
		// Every third item is a heading the cursor skips.
		const list = document(30, { selectable: (row) => row % 3 !== 0 });
		const at = (top: number, cursor: string) => ({ top, end: false, cursor });
		assert.deepEqual(moveHostViewport(list, at(0, "item-1"), 10, "cursorDown"), at(0, "item-2"));
		assert.deepEqual(moveHostViewport(list, at(0, "item-2"), 10, "cursorDown"), at(0, "item-4"));
		// 8 scrolled rows from row 0 show items 0-7: item 8 is just below them.
		assert.deepEqual(moveHostViewport(list, at(0, "item-7"), 10, "cursorDown"), at(1, "item-8"));
		assert.deepEqual(moveHostViewport(list, at(10, "item-11"), 10, "cursorUp"), at(10, "item-10"));
		assert.deepEqual(moveHostViewport(list, at(10, "item-10"), 10, "cursorUp"), at(8, "item-8"));
		assert.deepEqual(moveHostViewport(list, at(10, "item-14"), 10, "cursorFirst"), at(1, "item-1"));
		assert.deepEqual(moveHostViewport(list, at(0, "item-1"), 10, "cursorLast"), at(22, "item-29"));
		assert.deepEqual(moveHostViewport(list, at(0, "item-1"), 10, "cursorPageDown"), at(1, "item-8"));
		assert.deepEqual(moveHostViewport(list, at(12, "item-19"), 10, "cursorPageUp"), at(11, "item-11"));
	});

	test("a cursor move off either end of the list goes to the engine, which decides what that does", () => {
		const list = document(6, { selectable: (row) => row > 0 && row < 5 });
		assert.equal(moveHostViewport(list, { top: 0, end: false, cursor: "item-1" }, 10, "cursorUp"), undefined);
		assert.equal(moveHostViewport(list, { top: 0, end: false, cursor: "item-4" }, 10, "cursorDown"), undefined);
		assert.equal(moveHostViewport(list, { top: 0, end: false, cursor: "item-4" }, 10, "cursorPageDown"), undefined);
	});

	test("a cursor move to items the component did not send goes to the engine: first, last, or a page past the edge", () => {
		// 30 items held, with more before and after them.
		const list = document(30, { selectable: () => true });
		const at = (cursor: string) => ({ top: 0, end: false, cursor });
		const both = { before: true, after: true };
		assert.equal(moveHostViewport(list, at("item-5"), 10, "cursorFirst", both), undefined);
		assert.equal(moveHostViewport(list, at("item-5"), 10, "cursorLast", both), undefined);
		// A page that ends inside the held items is the host's; one that would pass an edge with more beyond is not.
		assert.equal(moveHostViewport(list, at("item-5"), 10, "cursorPageDown", both)?.cursor, "item-13");
		assert.equal(moveHostViewport(list, at("item-25"), 10, "cursorPageDown", both), undefined);
		assert.equal(moveHostViewport(list, at("item-20"), 10, "cursorPageUp", both)?.cursor, "item-12");
		assert.equal(moveHostViewport(list, at("item-3"), 10, "cursorPageUp", both), undefined);
		// With nothing beyond, the same moves stop at the held ends.
		assert.equal(moveHostViewport(list, at("item-5"), 10, "cursorLast")?.cursor, "item-29");
		assert.equal(moveHostViewport(list, at("item-25"), 10, "cursorPageDown")?.cursor, "item-29");
		assert.equal(moveHostViewport(list, at("item-3"), 10, "cursorPageUp")?.cursor, "item-0");
	});

	describe("after the component's rows change", () => {
		/** A document from explicit body items: each `[key, rows]`, every item selectable. */
		function items(list: readonly (readonly [string, number])[]) {
			const lines = ["title"];
			const rowKeys = [""];
			for (const [key, rows] of list) {
				for (let row = 0; row < rows; row++) {
					lines.push(`${key}.${row}`);
					rowKeys.push(key);
				}
				for (let row = 0; row < rows; row++) {
					lines.push(`> ${key}.${row}`);
					rowKeys.push(`${SELECTED_ROW_PREFIX}${key}`);
				}
			}
			lines.push("hint");
			rowKeys.push("");
			return viewDocument(lines, rowKeys, { head: 1, foot: 1 });
		}
		/** Where the reader's rows are, leaving the cursor out. */
		const place = ({ top, end }: { top: number; end: boolean }) => ({ top, end });
		const keys = (from: number, to: number) =>
			Array.from({ length: to - from }, (_, index) => [`i${from + index}`, 1] as const);

		test("a reader scrolled up keeps the rows they read; one at the end of a followed document stays at the end", () => {
			const before = items(keys(0, 20));
			const after = items(keys(0, 25));
			assert.deepEqual(place(rebaseHostViewport(before, after, { top: 5, end: false }, 10)), { top: 5, end: false });
			assert.deepEqual(place(rebaseHostViewport(before, after, { top: 12, end: true }, 10, { follow: true })), {
				top: 17,
				end: true,
			});
		});

		test("rows added or removed above the reader move the rows they read, not the reader", () => {
			const before = items(keys(10, 30));
			assert.deepEqual(place(rebaseHostViewport(before, items(keys(7, 30)), { top: 4, end: false }, 10)), {
				top: 7,
				end: false,
			});
			assert.deepEqual(place(rebaseHostViewport(before, items(keys(12, 30)), { top: 4, end: false }, 10)), {
				top: 2,
				end: false,
			});
		});

		test("the reader keeps their row within a taller or shorter item, as a new width wraps it", () => {
			const before = items([...keys(0, 5), ["tall", 6], ...keys(5, 20)]);
			const after = items([...keys(0, 5), ["tall", 3], ...keys(5, 20)]);
			assert.deepEqual(place(rebaseHostViewport(before, after, { top: 7, end: false }, 10)), { top: 7, end: false });
			assert.deepEqual(place(rebaseHostViewport(before, after, { top: 9, end: false }, 10)), { top: 7, end: false });
		});

		test("when the row at the top goes, the row the change put in its place is at the top", () => {
			const before = items(keys(0, 20));
			const after = items([...keys(0, 6), ["new", 2], ...keys(9, 20)]);
			const change = { at: 1 + 6 * 2, remove: 3 * 2, insert: 2 * 2 };
			assert.deepEqual(place(rebaseHostViewport(before, after, { top: 7, end: false }, 10, {}, change)), {
				top: 6,
				end: false,
			});
		});

		test("a change sent as hunks replaces the rows from its first hunk's to its last's, as one splice would", () => {
			const hunks = [
				{ at: 5, remove: 2, count: 2 },
				{ at: 13, remove: 6, count: 4 },
			];
			assert.deepEqual(rowsChangeOf(hunks), { at: 5, remove: 14, insert: 12 });
			assert.deepEqual(rowsChangeOf([{ at: 3, remove: 1, count: 4 }]), { at: 3, remove: 1, insert: 4 });
			assert.deepEqual(rowsChangeOf([]), { at: 0, remove: 0, insert: 0 });
		});

		test("the cursor keeps its item, or takes the item the change put in its place, or the last one", () => {
			const before = items(keys(0, 10));
			const at = (cursor: string) => ({ top: 0, end: false, cursor });
			assert.equal(rebaseHostViewport(before, items(keys(0, 12)), at("i4"), 10).cursor, "i4");
			const removed = { at: 1 + 4 * 2, remove: 2, insert: 0 };
			const without4 = items([...keys(0, 4), ...keys(5, 10)]);
			assert.equal(rebaseHostViewport(before, without4, at("i4"), 10, {}, removed).cursor, "i5");
			assert.equal(rebaseHostViewport(before, items(keys(0, 5)), at("i9"), 10).cursor, "i4");
			assert.equal(rebaseHostViewport(before, items([]), at("i9"), 10).cursor, undefined);
		});

		test("a list that has items the cursor can stand on and no cursor yet puts it on the first", () => {
			assert.equal(rebaseHostViewport(items([]), items(keys(0, 3)), { top: 0, end: false }, 10).cursor, "i0");
		});
	});

	test("random changes and moves: the host paints only the frame's rows, in place, and keeps the reader's row and cursor", () => {
		const moves: HostViewportMove[] = [
			"lineUp",
			"lineDown",
			"halfPageUp",
			"halfPageDown",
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
			type Item = { key: string; rows: number; selectable: boolean };
			const newItem = (): Item => ({
				key: `k${++serial}`,
				rows: 1 + Math.floor(next() * 3),
				selectable: next() < 0.7,
			});
			const build = (list: readonly Item[], width: number) => {
				const lines = ["title"];
				const rowKeys = [""];
				for (const item of list) {
					const rows = Math.max(1, item.rows + width);
					for (let row = 0; row < rows; row++) {
						lines.push(`${item.key}.${row}@${width}`);
						rowKeys.push(item.key);
					}
					if (!item.selectable) continue;
					for (let row = 0; row < rows; row++) {
						lines.push(`>${item.key}.${row}@${width}`);
						rowKeys.push(`${SELECTED_ROW_PREFIX}${item.key}`);
					}
				}
				lines.push("hint", "form");
				rowKeys.push("", "");
				return viewDocument(lines, rowKeys, { head: 1, foot: 2 });
			};
			const follow = next() < 0.5;
			const height = 4 + Math.floor(next() * 12);
			let list: Item[] = Array.from({ length: Math.floor(next() * 30) }, newItem);
			let width = 0;
			let doc = build(list, width);
			let position = rebaseHostViewport(
				viewDocument([], [], { head: 1, foot: 2 }),
				doc,
				{ top: 0, end: false },
				height,
				{
					follow,
				},
			);
			for (let step = 0; step < 150; step++) {
				const roll = next();
				if (roll < 0.5) {
					const before = position;
					const moved = moveHostViewport(doc, position, height, moves[Math.floor(next() * moves.length)]!, {
						follow,
					});
					position = moved ?? before;
				} else {
					const previous = doc;
					const topItem = itemKeyAt(previous, position.top);
					const at = Math.floor(next() * (list.length + 1));
					if (roll < 0.65) list = [...list, newItem()];
					else if (roll < 0.75) list = [...list.slice(0, at), newItem(), ...list.slice(at)];
					else if (roll < 0.85) list = list.filter((_, index) => index !== at);
					else if (roll < 0.95) width = Math.floor(next() * 3) - 1;
					else list = Array.from({ length: Math.floor(next() * 30) }, newItem);
					doc = build(list, width);
					const wasEnd = position.end;
					position = rebaseHostViewport(previous, doc, position, height, { follow });
					// a reader following the end is at the end; anyone else keeps the item at their top if it survived.
					const last = Math.max(0, doc.body.length - Math.max(0, height - 3));
					if (wasEnd && follow) assert.equal(position.top, last, `seed ${seed} step ${step}: follows the end`);
					else if (topItem !== undefined && doc.itemAt.has(topItem) && position.top < last)
						assert.equal(itemKeyAt(doc, position.top), topItem, `seed ${seed} step ${step}: keeps the top row`);
				}
				// head, a run of body rows (the cursor's item drawn selected), foot, in the height.
				const painted = paintHostViewport(doc, position, height);
				assert.ok(painted.lines.length <= Math.max(height, 3), `seed ${seed} step ${step}: fits`);
				assert.deepEqual(painted.rows.slice(0, 1), doc.head);
				assert.deepEqual(painted.rows.slice(-2), doc.foot);
				const body = painted.rows.slice(1, -2);
				// Each painted body row's place among the body's rows: a selected row stands in for its item's row.
				const places = body.map((row) => {
					const key = doc.rowKeys?.[row] ?? "";
					if (!key.startsWith(SELECTED_ROW_PREFIX)) return doc.body.indexOf(row);
					assert.equal(key.slice(1), position.cursor, `seed ${seed} step ${step}: only the cursor is selected`);
					const item = doc.items.find((candidate) => candidate.key === position.cursor)!;
					return item.first + item.selected!.indexOf(row);
				});
				for (const [index, place] of places.entries())
					assert.equal(place, places[0]! + index, `seed ${seed} step ${step}: one run of body rows`);
				// the cursor stands on an item it can stand on whenever there is one.
				const selectable = doc.items.filter((item) => item.selected !== undefined);
				if (selectable.length === 0) assert.equal(position.cursor, undefined);
				else
					assert.ok(
						selectable.some((item) => item.key === position.cursor),
						`seed ${seed} step ${step}: cursor`,
					);
			}
		}
	});

	test("an image whose rows reach past the last scrolled row shown is not drawn, so it never covers the foot", () => {
		const image = "\x1b_Ga=T,f=100,i=7,c=10,r=4;AAAA\x1b\\";
		const lines = ["title", "row 0", `${image}picture`, "", "", "", "row 5", "row 6", "row 7", "hint"];
		const keys = ["", "a", "b", "b", "b", "b", "c", "d", "e", ""];
		const doc = viewDocument(lines, keys, { head: 1, foot: 1 });
		const at = (top: number) => paintHostViewport(doc, { top, end: false }, 6).lines;
		// Rows 1-4 show rows 1-4 of the body: the image's 4 rows fit.
		assert.deepEqual(at(1), ["title", `${image}picture`, "", "", "", "hint"]);
		// From row 0, its last row is cut: the image row shows blank.
		assert.deepEqual(at(0), ["title", "row 0", "", "", "", "hint"]);
	});

	test("a frame's own height places the position it asks for, whatever frame came before it", () => {
		const held = new HeldViewport();
		const lines = ["title", ...Array.from({ length: 30 }, (_, row) => `row ${row}`), "hint"];
		const keys = ["", ...Array.from({ length: 30 }, (_, row) => `item-${row}`), ""];
		// A frame the component drew without a viewport, as while a help overlay covers a list.
		held.frame(lines, keys, undefined, 40);
		held.frame(
			lines,
			keys,
			{ head: 1, foot: 1, height: 10, keys: {}, request: { version: 1, seen: 0, top: "item-5" } },
			40,
		);
		assert.equal(held.state(40).scrollTop, 5, "the request is placed in the frame's 10 rows, not the 40 given");
		assert.deepEqual(held.paint(40).lines.slice(0, 3), ["title", "row 5", "row 6"]);
	});
});

function itemKeyAt(document: ReturnType<typeof viewDocument>, row: number): string | undefined {
	return document.items.find((item) => item.first <= row && row < item.first + item.count)?.key;
}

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
