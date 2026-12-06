import assert from "node:assert/strict";
import type { Component, SelectionRows } from "@bastani/atomic-tui";
import {
	lineRowChanges,
	mapSelectionRange,
	SelectionRowVersions,
} from "@bastani/atomic-tui/dist/selection-rows/index.js";
import { beforeAll, describe, test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.ts";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { EngineCustomUiService } from "../../packages/coding-agent/src/modes/interactive-engine/engine-custom-ui.ts";
import {
	type InteractiveEngineMessage,
	MAX_SELECTION_READ_CHARS,
	MAX_SELECTION_READ_ROWS,
	MAX_SELECTION_STEP_CHANGES,
	parseInteractiveEngineCommand,
	parseInteractiveEngineMessage,
	serializeInteractiveEngineFrame,
} from "../../packages/coding-agent/src/modes/interactive-engine/protocol.ts";

// The engine answers the host's read of document rows a selection holds and the host holds no frame of (#7379): only
// rows of the component it names, only while they are the rows the host's version had, within fixed budgets.

beforeAll(() => initTheme("dark"));

/** A component showing three rows of a document it keeps, from `top`. */
class Document implements Component {
	lines = Array.from({ length: 20 }, (_, index) => `row ${index}`);
	top = 10;
	readonly versions = new SelectionRowVersions();

	edit(at: number, remove: number, insert: string[]): void {
		const before = this.lines;
		this.lines = [...before.slice(0, at), ...insert, ...before.slice(at + remove)];
		this.versions.record([{ at, remove, insert: insert.length }]);
	}

	render(): string[] {
		return this.lines.slice(this.top, this.top + 3);
	}

	selectionRows(): SelectionRows {
		const lines = this.lines;
		return {
			version: this.versions.version,
			rows: [this.top, this.top + 1, this.top + 2],
			x: 0,
			width: 40,
			changes: (version) => this.versions.changes(version),
			read: (from, to) => lines.slice(from, to + 1),
		};
	}

	invalidate(): void {}
}

async function engine() {
	const messages: InteractiveEngineMessage[] = [];
	const sent: string[] = [];
	const service = new EngineCustomUiService((line) => {
		sent.push(line);
		const message = parseInteractiveEngineMessage(line);
		if (message) messages.push(message);
	}, new KeybindingsManager());
	const document = new Document();
	void service.custom(() => document);
	for (let attempt = 0; attempt < 50 && !messages.some((m) => m.type === "engine_custom_open"); attempt++)
		await new Promise<void>((resolve) => setImmediate(resolve));
	const open = messages.find((message) => message.type === "engine_custom_open");
	assert.ok(open && open.type === "engine_custom_open");
	const componentId = open.componentId;
	const send = (command: Parameters<typeof serializeInteractiveEngineFrame>[0]) =>
		service.handleLine(serializeInteractiveEngineFrame(command));
	send({ type: "engine_custom_render", componentId, requestId: 1, width: 40, rows: 3 });
	const frame = messages.findLast((message) => message.type === "engine_custom_frame");
	assert.ok(frame && frame.type === "engine_custom_frame");
	const read = async (readId: number, version: number, from: number, to: number, id = componentId) => {
		send({ type: "engine_custom_selection_read", componentId: id, readId, version, from, to });
		await new Promise<void>((resolve) => setImmediate(resolve));
		const reply = messages.findLast(
			(message) => message.type === "engine_custom_selection_rows" && message.readId === readId,
		);
		assert.ok(reply && reply.type === "engine_custom_selection_rows", "every read is answered");
		return reply.lines;
	};
	return { service, document, frame, read, sent };
}

describe("an engine answers a selection's read of document rows (#7379)", () => {
	test("the frame names its document rows, and a read gives the rows of the version it names", async () => {
		const e = await engine();
		try {
			assert.deepEqual(e.frame.selection?.rows, [[0, 10, 3]]);
			const version = e.frame.selection?.version ?? -1;
			assert.deepEqual(await e.read(1, version, 2, 4), ["row 2", "row 3", "row 4"]);
			e.document.edit(0, 0, ["new 0", "new 1"]);
			assert.deepEqual(await e.read(2, version, 2, 4), ["row 2", "row 3", "row 4"], "rows added above move them");
			e.document.edit(8, 0, ["after"]);
			assert.deepEqual(
				await e.read(3, version, 2, 4),
				["row 2", "row 3", "row 4"],
				"rows added below change nothing",
			);
		} finally {
			e.service.dispose();
		}
	});

	test("refuses a read whose rows were replaced inside the range since, even when its length is the same", async () => {
		const e = await engine();
		try {
			const version = e.frame.selection?.version ?? -1;
			e.document.edit(3, 1, ["other"]);
			assert.equal(await e.read(1, version, 2, 4), undefined, "a row inside replaced");
			const next = e.document.versions.version;
			e.document.edit(4, 0, ["between"]);
			assert.equal(await e.read(2, next, 2, 5), undefined, "a row put inside");
			assert.equal(await e.read(3, -5 + next, 0, 1), undefined, "a version the component does not know");
		} finally {
			e.service.dispose();
		}
	});

	test("sends no rows other than those asked for, and none past the text budget", async () => {
		const e = await engine();
		try {
			const version = e.frame.selection?.version ?? -1;
			const read = e.document.selectionRows.bind(e.document);
			e.document.selectionRows = () => ({ ...read(), read: (from, to) => e.document.lines.slice(from, to + 2) });
			assert.equal(await e.read(1, version, 2, 4), undefined, "a row more than asked for");
			e.document.selectionRows = () => ({ ...read(), read: () => ["x".repeat(MAX_SELECTION_READ_CHARS + 1)] });
			assert.equal(await e.read(2, version, 2, 2), undefined, "more text than a host takes");
			assert.ok((e.sent.at(-1)?.length ?? 0) < 1000, "the engine never sends it");
		} finally {
			e.service.dispose();
		}
	});

	test("answers no rows for a component it does not have open", async () => {
		const e = await engine();
		try {
			assert.equal(await e.read(1, e.frame.selection?.version ?? 0, 0, 1, "remote_component_999"), undefined);
		} finally {
			e.service.dispose();
		}
	});
});

describe("selection messages stay within their budgets (#7379)", () => {
	test("a read asks for whole rows, in order, and at most the row budget", () => {
		const read = (from: number, to: number) =>
			parseInteractiveEngineCommand(
				JSON.stringify({ type: "engine_custom_selection_read", componentId: "c", readId: 1, version: 1, from, to }),
			);
		assert.ok(read(0, MAX_SELECTION_READ_ROWS - 1));
		assert.equal(read(0, MAX_SELECTION_READ_ROWS), undefined);
		assert.equal(read(5, 4), undefined);
		assert.equal(read(-1, 4), undefined);
		assert.equal(read(0.5, 4), undefined);
	});

	test("an answer over the text budget, or with anything but text, brings no rows", () => {
		const answer = (lines: unknown) =>
			parseInteractiveEngineMessage(
				JSON.stringify({ type: "engine_custom_selection_rows", componentId: "c", readId: 1, lines }),
			);
		const within = answer(["a", "b"]);
		assert.ok(within && within.type === "engine_custom_selection_rows");
		assert.deepEqual(within.lines, ["a", "b"]);
		const over = answer(["x".repeat(MAX_SELECTION_READ_CHARS), "y"]);
		assert.ok(over && over.type === "engine_custom_selection_rows");
		assert.equal(over.lines, undefined);
		const mixed = answer(["a", 1]);
		assert.ok(mixed && mixed.type === "engine_custom_selection_rows");
		assert.equal(mixed.lines, undefined);
	});

	test("a frame saying more changes than the budget keeps its rows and drops its changes", () => {
		const frame = (count: number) =>
			parseInteractiveEngineMessage(
				JSON.stringify({
					type: "engine_custom_frame",
					componentId: "c",
					requestId: 1,
					lines: ["a"],
					selection: {
						version: 7,
						x: 0,
						width: 10,
						rows: [[0, 3, 1]],
						base: 6,
						steps: [Array.from({ length: count }, (_, index) => [index * 2, 1, 1])],
					},
				}),
			);
		const within = frame(MAX_SELECTION_STEP_CHANGES);
		assert.ok(within && within.type === "engine_custom_frame");
		assert.equal(within.selection?.steps?.[0]?.length, MAX_SELECTION_STEP_CHANGES);
		const over = frame(MAX_SELECTION_STEP_CHANGES + 1);
		assert.ok(over && over.type === "engine_custom_frame");
		assert.deepEqual(over.selection?.rows, [[0, 3, 1]]);
		assert.equal(over.selection?.steps, undefined, "the host starts the rows over");
	});

	test("a frame naming rows past the whole numbers a row can be names none", () => {
		const frame = (rows: unknown) =>
			parseInteractiveEngineMessage(
				JSON.stringify({
					type: "engine_custom_frame",
					componentId: "c",
					requestId: 1,
					lines: ["a"],
					selection: { version: 7, x: 0, width: 10, rows },
				}),
			);
		const safe = frame([[0, 3, 1]]);
		assert.ok(safe && safe.type === "engine_custom_frame" && safe.selection);
		const unsafe = frame([[0, Number.MAX_SAFE_INTEGER, 2]]);
		assert.ok(unsafe && unsafe.type === "engine_custom_frame");
		assert.equal(unsafe.selection, undefined);
		assert.equal(
			mapSelectionRange(Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER - 1, [
				[{ at: 0, remove: 0, insert: 5 }],
			]),
			undefined,
			"no change moves a row past them",
		);
	});

	test("a document's version history keeps a bounded number of changes", () => {
		const versions = new SelectionRowVersions();
		const first = versions.version;
		versions.record(lineRowChanges(["a"], ["a", "b"]));
		assert.ok(versions.changes(first));
		versions.recordSteps([Array.from({ length: 5000 }, (_, index) => ({ at: index * 2, remove: 1, insert: 1 }))]);
		assert.equal(versions.changes(first), undefined, "a version with more changes than kept starts over");
	});
});

describe("a range of rows maps only while every row of it is kept together (#7379)", () => {
	test("rows added or removed outside move it; any row replaced, removed or put inside refuses it", () => {
		assert.deepEqual(mapSelectionRange(2, 4, [[{ at: 0, remove: 0, insert: 2 }]]), { from: 4, to: 6 });
		assert.deepEqual(mapSelectionRange(2, 4, [[{ at: 2, remove: 0, insert: 1 }]]), { from: 3, to: 5 }, "before it");
		assert.deepEqual(mapSelectionRange(2, 4, [[{ at: 5, remove: 0, insert: 3 }]]), { from: 2, to: 4 }, "after it");
		assert.deepEqual(mapSelectionRange(2, 4, [[{ at: 0, remove: 2, insert: 0 }]]), { from: 0, to: 2 });
		assert.equal(mapSelectionRange(2, 4, [[{ at: 3, remove: 1, insert: 1 }]]), undefined, "same length, inside");
		assert.equal(mapSelectionRange(2, 4, [[{ at: 3, remove: 0, insert: 1 }]]), undefined);
		assert.equal(mapSelectionRange(2, 4, [[{ at: 1, remove: 2, insert: 2 }]]), undefined, "its first row");
		assert.equal(mapSelectionRange(2, 4, [[{ at: 4, remove: 1, insert: 0 }]]), undefined, "its last row");
		assert.deepEqual(
			mapSelectionRange(2, 4, [[{ at: 0, remove: 0, insert: 1 }], [{ at: 3, remove: 0, insert: 0 }]]),
			{ from: 3, to: 5 },
		);
	});
});
