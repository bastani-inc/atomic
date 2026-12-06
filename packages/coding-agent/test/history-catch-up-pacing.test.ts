import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { CatchUpPacer, catchUpCost } from "../src/core/tools/history-catch-up-pacing.ts";

/**
 * A pacer whose sleeps take `late(planned)` longer than planned, on a machine whose load per CPU is `load()`, for a
 * session that is idle while `idle()`.
 */
function pacer(
	late: (planned: number) => number = () => 0,
	load: () => number = () => 0,
	idle: () => boolean = () => false,
) {
	const sleeps: number[] = [];
	const paced = new CatchUpPacer(
		async (ms) => {
			sleeps.push(ms);
			return ms + late(ms);
		},
		load,
		idle,
	);
	return { paced, sleeps };
}

describe("the history index catch-up's pacing", () => {
	it("costs a write one unit per entry and one per 1,024 characters of search text", () => {
		assert.equal(catchUpCost(256, 12_288), 268);
		assert.equal(catchUpCost(1, 0), 1);
		assert.equal(catchUpCost(0, 512), 0.5);
	});

	it("sleeps 200 ms for each 200 units spent, carrying the rest over to the next write", async () => {
		const { paced, sleeps } = pacer();
		await paced.spend(150);
		assert.deepEqual(sleeps, [], "150 units: no sleep yet");
		await paced.spend(100);
		assert.deepEqual(sleeps, [200], "250 units: one sleep, 50 carried over");
		await paced.spend(400);
		assert.deepEqual(sleeps, [200, 400], "450 units: two limits in one sleep");
		await paced.spend(149);
		assert.deepEqual(sleeps, [200, 400], "50 + 149 units: still under the limit");
		await paced.spend(1);
		assert.deepEqual(sleeps, [200, 400, 200]);
	});

	it("doubles its sleeps while they end 20 ms or more late, up to 32 times, and halves them again once on time", async () => {
		let late = 20;
		const { paced, sleeps } = pacer(() => late);
		for (let i = 0; i < 8; i++) await paced.spend(200);
		assert.deepEqual(sleeps, [200, 400, 800, 1_600, 3_200, 6_400, 6_400, 6_400]);
		late = 19;
		for (let i = 0; i < 7; i++) await paced.spend(200);
		assert.deepEqual(sleeps.slice(8), [6_400, 3_200, 1_600, 800, 400, 200, 200]);
	});

	it("sleeps 200 ms per 200 units when it is not told whether its session is idle", async () => {
		const sleeps: number[] = [];
		const paced = new CatchUpPacer(
			async (ms) => {
				sleeps.push(ms);
				return ms;
			},
			() => 0,
		);
		await paced.spend(200);
		assert.deepEqual(sleeps, [200]);
	});

	it("sleeps 50 ms instead of 200 ms per 200 units while its session is idle, and still backs off", async () => {
		let idle = true;
		let late = 0;
		const { paced, sleeps } = pacer(
			() => late,
			() => 0,
			() => idle,
		);
		await paced.spend(400);
		late = 20;
		await paced.spend(200);
		await paced.spend(200);
		late = 0;
		idle = false;
		await paced.spend(200);
		assert.deepEqual(sleeps, [100, 50, 100, 800]);
	});

	it("backs off on a machine whose load average per CPU is 0.75 or more, however punctual its sleeps", async () => {
		let load = 0.75;
		const { paced, sleeps } = pacer(
			() => 0,
			() => load,
		);
		for (let i = 0; i < 3; i++) await paced.spend(200);
		load = 0.74;
		for (let i = 0; i < 3; i++) await paced.spend(200);
		assert.deepEqual(sleeps, [200, 400, 800, 1_600, 800, 400]);
	});
});
