import assert from "node:assert/strict";
import type { Profiler } from "node:inspector";
import { join, resolve } from "node:path";
import { test } from "vitest";
import { type EventLoopRecord, profileFrames } from "../../packages/coding-agent/src/core/event-loop-monitor.js";
import {
	bunExecutable,
	makeTempDirectory,
	moduleDir,
	readTextSync,
	removeTempDirectory,
	spawnSyncCollect,
} from "../helpers/runtime.js";

/** A profile of `samples` over nodes made from `[id, functionName, url, parent]`, each a millisecond apart. */
function profile(nodes: readonly (readonly [number, string, string, number | undefined])[], samples: number[]) {
	const made: Profiler.ProfileNode[] = nodes.map(([id, functionName, url]) => ({
		id,
		callFrame: { functionName, url, scriptId: "0", lineNumber: id, columnNumber: 0 },
		children: nodes.filter(([, , , parent]) => parent === id).map(([child]) => child),
	}));
	return {
		nodes: made,
		startTime: 0,
		endTime: samples.length * 1000,
		samples,
		timeDeltas: samples.map(() => 1000),
	} satisfies Profiler.Profile;
}

test("a profile summary counts every sample where it was and under what, idle apart, and names a built-in's caller (#7111)", () => {
	const summary = profileFrames(
		profile(
			[
				[1, "(root)", "", undefined],
				[2, "(idle)", "", 1],
				[3, "drain", "file:///app.js", 1],
				[4, "applyEvents", "file:///app.js", 3],
				[5, "map", "", 4],
				[6, "(garbage collector)", "", 1],
			],
			[2, 2, 3, 4, 4, 5, 5, 5, 6],
		),
	);
	assert.equal(summary.samples, 9);
	assert.equal(summary.idleSamples, 2);
	assert.deepEqual(summary.selfFrames, [
		{ count: 3, frame: "map < applyEvents (file:///app.js:5:1)" },
		{ count: 2, frame: "applyEvents (file:///app.js:5:1)" },
		{ count: 1, frame: "drain (file:///app.js:4:1)" },
		{ count: 1, frame: "(garbage collector)" },
	]);
	assert.deepEqual(summary.totalFrames, [
		{ count: 6, frame: "drain (file:///app.js:4:1)" },
		{ count: 5, frame: "applyEvents (file:///app.js:5:1)" },
		{ count: 3, frame: "map" },
		{ count: 1, frame: "(garbage collector)" },
	]);
});

/**
 * The monitor has no platform branch, so Node's summary run checks it on one platform. Bun's runs on every platform:
 * its profiler on Windows samples about 20 times a second with no idle samples, which only this test feeds a summary.
 */
const runsOnThisPlatform = (runtime: string) => runtime === "Bun" || process.platform === "linux";

const ROOT = resolve(moduleDir(import.meta.url), "../..");
const FIXTURE = join(ROOT, "test/fixtures/event-loop-profile-boundaries.ts");
/** The fixture's short tasks run past one profile window (5 s), then it exits. */
const SHORT_TASKS_CHILD_TIMEOUT_MS = 30_000;

for (const runtime of [
	{ name: "Node", command: () => [process.execPath, "--import", "jiti/register"] },
	{ name: "Bun", command: () => [bunExecutable()] },
])
	test.runIf(runsOnThisPlatform(runtime.name))(
		`a monitor on ${runtime.name} asked for profile summaries logs where short tasks spent the thread, which no stall shows (#7111)`,
		() => {
			const root = makeTempDirectory("event-loop-profile-summary-");
			const log = join(root, "blocks.jsonl");
			try {
				const result = spawnSyncCollect([...runtime.command(), FIXTURE, "short-tasks"], {
					cwd: ROOT,
					timeout: SHORT_TASKS_CHILD_TIMEOUT_MS,
					env: {
						...process.env,
						ATOMIC_CODING_AGENT_DIR: join(root, "agent"),
						ATOMIC_EVENT_LOOP_BLOCK_MS: "200",
						ATOMIC_EVENT_LOOP_BLOCK_STACKS: undefined,
						ATOMIC_EVENT_LOOP_PROFILE_SUMMARY: "1",
						ATOMIC_EVENT_LOOP_BLOCK_LOG: log,
					},
				});
				assert.equal(result.exitCode, 0, result.stderr.toString());
				const records = readTextSync(log, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as EventLoopRecord);
				const profiles = records.filter((record) => record.type === "profile");
				assert.ok(profiles.length > 0, JSON.stringify(records));
				const spun = profiles
					.flatMap((record) => record.totalFrames)
					.filter((entry) => entry.frame.startsWith("spinShortTask "))
					.reduce((sum, entry) => sum + entry.count, 0);
				const busy = profiles.reduce((sum, record) => sum + record.samples - record.idleSamples, 0);
				// The fixture spins about 3 ms of every 5 ms. How many samples that makes depends on the runtime's sampler: Bun
				// on Windows takes about 20 a second, not one every 2 ms, and counts no idle ones. So the tasks must be most of
				// what was sampled while the thread was busy.
				assert.ok(
					spun >= 10 && spun >= busy / 2,
					`the short tasks took ${spun} of ${busy} busy samples: ${JSON.stringify(profiles)}`,
				);
				assert.ok(
					!records.some(
						(record) =>
							record.type === "block" &&
							record.hotFrames.some((entry) => entry.frame.startsWith("spinShortTask ")),
					),
					"no stall shows the short tasks",
				);
			} finally {
				removeTempDirectory(root);
			}
		},
	);
