import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { parseArgs } from "../../packages/coding-agent/src/cli/args.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { buildInteractiveEngineArgs } from "../../packages/coding-agent/src/modes/interactive-engine/engine-args.js";

describe("atomic's snapshot flags", () => {
	test("--snapshots and --no-snapshots turn snapshots on or off for the run, the last one winning", () => {
		assert.equal(parseArgs(["--snapshots"]).snapshotsEnabled, true);
		assert.equal(parseArgs(["--no-snapshots"]).snapshotsEnabled, false);
		assert.equal(parseArgs(["--snapshots", "--no-snapshots"]).snapshotsEnabled, false);
		assert.equal(parseArgs([]).snapshotsEnabled, undefined);
	});
});

describe("the interactive engine gets the run's snapshot flags", () => {
	const engineArgs = (args: string[]) => buildInteractiveEngineArgs(parseArgs(args), SessionManager.inMemory(), {});

	test("turned on when the run turned them on", () => {
		const on = engineArgs(["--snapshots"]);
		assert.deepEqual(
			on.filter((arg) => arg.startsWith("--snapshots") || arg === "--no-snapshots"),
			["--snapshots"],
		);
	});

	test("turned off when the run turned them off, and not mentioned when the run didn't", () => {
		const off = engineArgs(["--no-snapshots"]);
		assert.ok(off.includes("--no-snapshots"), off.join(" "));
		assert.ok(!off.includes("--snapshots"), off.join(" "));
		const unset = engineArgs([]);
		assert.deepEqual(
			unset.filter((arg) => arg.startsWith("--snapshots") || arg === "--no-snapshots"),
			[],
		);
	});

	test("that the engine reads back as the same settings", () => {
		for (const [flag, on] of [
			["--snapshots", true],
			["--no-snapshots", false],
		] as const) {
			const child = parseArgs(buildInteractiveEngineArgs(parseArgs([flag]), SessionManager.inMemory(), {}));
			assert.equal(child.snapshotsEnabled, on, flag);
			assert.deepEqual(child.diagnostics, [], flag);
		}
	});
});
