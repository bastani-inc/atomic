import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { CatchUpPacer, machineLoadPerCpu } from "../src/core/tools/history-catch-up-pacing.ts";

/** The load average and CPU count the pacing reads from `node:os`. */
const machine = vi.hoisted(() => ({ loadavg: [0, 0, 0] as number[], cpus: 8 }));

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, loadavg: () => machine.loadavg, availableParallelism: () => machine.cpus };
});

/** The sleeps of a pacer that measures the machine's load itself, after spending 200 units twice. */
async function sleepsAtLoad(loadavg: number[], cpus: number): Promise<number[]> {
	machine.loadavg = loadavg;
	machine.cpus = cpus;
	const sleeps: number[] = [];
	const paced = new CatchUpPacer(async (ms) => {
		sleeps.push(ms);
		return ms;
	});
	await paced.spend(200);
	await paced.spend(200);
	return sleeps;
}

describe("the history index catch-up's machine load", () => {
	it("is the one-minute load average per CPU", () => {
		machine.loadavg = [6, 1, 1];
		machine.cpus = 8;
		assert.equal(machineLoadPerCpu(), 0.75);
	});

	it("is 0 where the platform reports no load average", () => {
		machine.loadavg = [];
		machine.cpus = 8;
		assert.equal(machineLoadPerCpu(), 0);
	});

	it("counts at least one CPU", () => {
		machine.loadavg = [3, 3, 3];
		machine.cpus = 0;
		assert.equal(machineLoadPerCpu(), 3);
	});

	it("makes a pacer that measures it back off at 0.75 per CPU, and not below", async () => {
		assert.deepEqual(await sleepsAtLoad([6, 1, 1], 8), [200, 400]);
		assert.deepEqual(await sleepsAtLoad([5.99, 1, 1], 8), [200, 200]);
	});
});
