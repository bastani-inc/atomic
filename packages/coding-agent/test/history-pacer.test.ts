import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { nextHistoryTurn } from "../src/core/tools/history-pacer.js";

function turn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

/** Runs event-loop turns until `done()` or `limit` turns, and returns how many went on in each turn. */
async function goneOnPerTurn(gone: () => number, done: () => boolean, limit = 50): Promise<number[]> {
	const perTurn: number[] = [];
	for (let turns = 0; !done() && turns < limit; turns++) {
		const before = gone();
		await turn();
		perTurn.push(gone() - before);
	}
	return perTurn;
}

describe("the history turn gate (#7111)", () => {
	it("lets one waiting history call go on per event-loop turn, in the order they came", async () => {
		const order: number[] = [];
		for (let index = 0; index < 5; index++) void nextHistoryTurn(undefined).then(() => order.push(index));
		const perTurn = await goneOnPerTurn(
			() => order.length,
			() => order.length === 5,
		);
		assert.deepEqual(order, [0, 1, 2, 3, 4]);
		assert.ok(
			perTurn.every((count) => count <= 1),
			`calls that went on per turn: ${perTurn.join(", ")}`,
		);
	});

	it("takes a waiting call whose signal aborts out of the line at once, with the abort reason", async () => {
		const order: string[] = [];
		const controller = new AbortController();
		const first = nextHistoryTurn(undefined).then(() => order.push("first"));
		const stopped = nextHistoryTurn(controller.signal);
		const last = nextHistoryTurn(undefined).then(() => order.push("last"));
		controller.abort(new Error("stopped by kill"));
		await assert.rejects(stopped, /stopped by kill/);
		const perTurn = await goneOnPerTurn(
			() => order.length,
			() => order.length === 2,
		);
		await Promise.all([first, last]);
		assert.deepEqual(order, ["first", "last"]);
		assert.equal(perTurn.length, 2, "the call after the stopped one went on in the next turn");
	});

	it("refuses a call whose signal already aborted without making it wait", async () => {
		const controller = new AbortController();
		controller.abort(new Error("already stopped"));
		await assert.rejects(nextHistoryTurn(controller.signal), /already stopped/);
	});
});
