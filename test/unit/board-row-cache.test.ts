import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "vitest";
import type { TaskRecord } from "../../packages/coding-agent/src/core/tasks/contracts.ts";
import {
	BoardRowCache,
	renderBoardListRow,
	type TaskBoardRow,
} from "../../packages/coding-agent/src/modes/interactive/components/task-board.ts";
import { initTheme, refreshColorEnvironment } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { taskRecord } from "../helpers/task-record.ts";

// A list that draws many rows each frame (the `/tasks` list its host scrolls) draws a row again only when it would draw
// differently: whatever changes, the cached row is the row the list would draw now.

let noColor: string | undefined;
let forceColor: string | undefined;

beforeEach(() => {
	noColor = process.env.NO_COLOR;
	forceColor = process.env.FORCE_COLOR;
	initTheme("dark");
});

afterEach(() => {
	if (noColor === undefined) delete process.env.NO_COLOR;
	else process.env.NO_COLOR = noColor;
	if (forceColor === undefined) delete process.env.FORCE_COLOR;
	else process.env.FORCE_COLOR = forceColor;
	refreshColorEnvironment();
	initTheme("dark");
});

function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
}

const pick = <T>(random: () => number, values: readonly T[]): T => values[Math.floor(random() * values.length)]!;

/** A row of either kind, in any state the board draws, with the fields each state reads. */
function randomRow(random: () => number, id: string): TaskBoardRow {
	if (random() < 0.5) {
		const base = taskRecord(id, random() < 0.5 ? "agent" : "command");
		const task: TaskRecord = {
			...base,
			title: pick(random, ["build the docs", "echo hi", "", "a long title that does not fit the row at all"]),
			execution: pick(random, [
				{ kind: "running" },
				{ kind: "settled", result: { kind: "completed", output: base.output, exitCode: 0 } },
				{ kind: "settled", result: { kind: "cancelled", cause: "user" } },
			] as TaskRecord["execution"][]),
			attention: pick(random, [
				{ kind: "none" },
				{ kind: "input-needed", requestId: "q1", prompt: "Which one?", route: { sessionId: "s", promptId: "p" } },
			] as TaskRecord["attention"][]),
			metrics: {
				elapsedMs: pick(random, [0, 999, 61_000, 3_600_000]),
				tokenCount: pick(random, [0, 1_234, 98_765]),
			},
		};
		return { id, kind: "task", task };
	}
	return {
		id,
		kind: "item",
		item: {
			id,
			kind: pick(random, ["agent", "shell"] as const),
			state: pick(random, [
				"running",
				"queued",
				"input",
				"paused",
				"stopping",
				"waiting",
				"done",
				"failed",
				"stopped",
			] as const),
			name: pick(random, ["reviewer", "worker-with-a-long-name", "sh"]),
			task: pick(random, ["review the diff", "", "run the tests"]),
			question: pick(random, [undefined, "Ship it?"]),
			reason: pick(random, [undefined, "exit 2", "run the tests"]),
			progress: pick(random, [undefined, { done: 1, total: 3 }, { done: 4, total: 3 }]),
			elapsedMs: pick(random, [undefined, 5_000, 125_000]),
			tokens: pick(random, [undefined, 4_321]),
			waitingOn: pick(random, [undefined, "the build"]),
		} as never,
	};
}

test("a cached board row is always the row the list would draw now, whichever one thing changed", () => {
	const random = seeded(2026);
	const cache = new BoardRowCache();
	// One row whose inputs change one at a time, so each change meets a row drawn with everything else the same.
	let row = randomRow(random, "a");
	let selected = false;
	let width = 99;
	let model: { column: number; cell: { text: string; width: number } } | undefined;
	const changes: Array<() => void> = [
		() => {
			row = randomRow(random, "a");
		},
		() => {
			if (row.kind === "task") row = { ...row, task: { ...row.task, title: `${row.task.title}!` } };
			else row = { ...row, item: { ...row.item, task: `${row.item.task}!` } };
		},
		() => {
			if (row.kind === "task")
				row = { ...row, task: { ...row.task, metrics: { elapsedMs: (row.task.metrics?.elapsedMs ?? 0) + 1_000 } } };
			else row = { ...row, item: { ...row.item, tokens: (row.item.tokens ?? 0) + 1_000 } };
		},
		() => {
			if (row.kind === "item") row = { ...row, item: { ...row.item, name: `${row.item.name}x` } };
		},
		() => {
			if (row.kind === "item")
				row = { ...row, item: { ...row.item, kind: row.item.kind === "shell" ? "agent" : "shell" } };
		},
		() => {
			selected = !selected;
		},
		() => {
			width = pick(random, [12, 40, 99, 140]);
		},
		() => {
			model = {
				column: 14,
				cell: pick(random, [
					{ text: "gpt-5 high", width: 10 },
					{ text: "sonnet", width: 6 },
					{ text: "opus-high", width: 9 },
					{ text: "haiku-low", width: 9 },
				]),
			};
		},
		() => {
			model =
				model === undefined ? { column: 14, cell: { text: "gpt-5 high", width: 10 } } : { ...model, column: 12 };
		},
		() => {
			model = undefined;
		},
		() => {
			if (process.env.NO_COLOR === undefined) process.env.NO_COLOR = "1";
			else delete process.env.NO_COLOR;
		},
		() => initTheme(pick(random, ["dark", "light"])),
		// The same theme repaints its palette for another colour environment.
		() => {
			if (process.env.FORCE_COLOR === undefined) process.env.FORCE_COLOR = "1";
			else delete process.env.FORCE_COLOR;
			refreshColorEnvironment();
		},
	];
	for (let step = 0; step < 3_000; step++) {
		pick(random, changes)();
		for (let repeat = 0; repeat < 2; repeat++) {
			assert.equal(
				cache.draw(row, selected, width, model),
				renderBoardListRow(row, selected, width, model),
				`step ${step}: ${JSON.stringify({ row, selected, width, model, noColor: process.env.NO_COLOR })}`,
			);
		}
		if (random() < 0.05) cache.sweep();
	}
});
