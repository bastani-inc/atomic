import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test } from "vitest";
import type { EventLoopRecord } from "../../packages/coding-agent/src/core/event-loop-monitor.js";
import {
	bunExecutable,
	makeTempDirectory,
	moduleDir,
	readTextSync,
	removeTempDirectory,
	spawnSyncCollect,
} from "../helpers/runtime.js";

const ROOT = resolve(moduleDir(import.meta.url), "../..");
const FIXTURE = join(ROOT, "test/fixtures/event-loop-profile-boundaries.ts");
const ROTATION_PRELOAD = join(ROOT, "test/fixtures/event-loop-profile-rotation-preload.cjs");
const LATE_START_PRELOAD = join(ROOT, "test/fixtures/event-loop-profile-late-start-preload.cjs");
/** Load a real monitor, run both stalls, then allow its summaries to flush. */
const PROFILE_BOUNDARY_CHILD_TIMEOUT_MS = 20_000;
const BLOCK_THRESHOLD_MS = 200;
/** The monitor has no platform branches, so the tests that start Node and Bun on it run on one platform. */
const SPAWNS_RUNTIMES = process.platform === "linux";
const RUNTIMES = [
	{ name: "Node", command: () => [process.execPath, "--import", "jiti/register"] },
	{ name: "Bun", command: () => [bunExecutable()] },
];

function runChild(runtime: (typeof RUNTIMES)[number], mode: string, preload?: string): EventLoopRecord[] {
	const root = makeTempDirectory("event-loop-phase-boundary-");
	const log = join(root, "blocks.jsonl");
	try {
		const command = [
			...runtime.command(),
			...(mode === "rotation" ? ["--require", ROTATION_PRELOAD] : []),
			...(preload === undefined ? [] : ["--require", preload]),
			FIXTURE,
			mode,
		];
		const result = spawnSyncCollect(command, {
			cwd: ROOT,
			timeout: PROFILE_BOUNDARY_CHILD_TIMEOUT_MS,
			env: {
				...process.env,
				ATOMIC_CODING_AGENT_DIR: join(root, "agent"),
				ATOMIC_EVENT_LOOP_BLOCK_MS: String(mode === "rotation" ? 2_000 : BLOCK_THRESHOLD_MS),
				ATOMIC_EVENT_LOOP_BLOCK_STACKS: undefined,
				ATOMIC_EVENT_LOOP_BLOCK_LOG: log,
			},
		});
		assert.equal(result.exitCode, 0, result.stderr.toString());
		return readTextSync(log, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as EventLoopRecord);
	} finally {
		removeTempDirectory(root);
	}
}

for (const runtime of RUNTIMES) {
	for (const mode of ["phase", "microtask", "microtask-shutdown", "coalesced"]) {
		const issue = mode === "microtask-shutdown" ? "#5638" : "#5544";
		test.runIf(SPAWNS_RUNTIMES)(
			`the profiler on ${runtime.name} preserves both stalls across a ${mode} boundary (${issue})`,
			() => {
				const records = runChild(runtime, mode);
				const naming = (name: string) =>
					records.filter(
						(record) =>
							record.type === "block" && record.hotFrames.some((entry) => entry.frame.startsWith(`${name} `)),
					);
				assert.equal(naming("holdStartupPhase").length, 1, JSON.stringify(records));
				assert.equal(naming("holdSessionPhase").length, 1, JSON.stringify(records));
				assert.notEqual(naming("holdStartupPhase")[0], naming("holdSessionPhase")[0]);
				const session = records.find((record) => record.type === "delay" && record.phase === "session");
				assert.ok(session?.type === "delay");
				assert.ok(
					session.maxMs >= BLOCK_THRESHOLD_MS,
					`the session summary must retain its stall: ${JSON.stringify(session)}`,
				);
			},
		);
	}

	if (runtime.name === "Node")
		test.runIf(SPAWNS_RUNTIMES)(
			"the profiler on Node keeps both stalls apart across a phase boundary when the profiler starts late",
			() => {
				const records = runChild(runtime, "phase", LATE_START_PRELOAD);
				const blocks = records.filter((record) => record.type === "block");
				const counting = (name: string) =>
					blocks.map((block) => block.hotFrames.find((entry) => entry.frame.startsWith(`${name} `))?.count ?? 0);
				const startup = counting("holdStartupPhase");
				const session = counting("holdSessionPhase");
				// Each stall's block is the one most of its samples are in.
				const startupBlock = startup.indexOf(Math.max(...startup));
				const sessionBlock = session.indexOf(Math.max(...session));
				assert.notEqual(startupBlock, sessionBlock, JSON.stringify(records));
				assert.equal(
					session[startupBlock],
					0,
					`the startup stall's block holds no session samples: ${JSON.stringify(records)}`,
				);
				assert.equal(
					startup[sessionBlock],
					0,
					`the session stall's block holds no startup samples: ${JSON.stringify(records)}`,
				);
			},
		);

	test.runIf(SPAWNS_RUNTIMES)(
		`the profiler on ${runtime.name} keeps a rotation's unobserved stall samples for the next heartbeat (#5544)`,
		() => {
			const records = runChild(runtime, "rotation");
			assert.ok(
				records.some(
					(record) =>
						record.type === "block" &&
						record.hotFrames.some((entry) => entry.frame.startsWith("holdSessionPhase ")),
				),
				JSON.stringify(records),
			);
		},
	);

	test.runIf(SPAWNS_RUNTIMES)(
		`the profiler on ${runtime.name} keeps different render definitions in the same file distinct (#5544)`,
		() => {
			const records = runChild(runtime, "names");
			// The fixture's stall is the block that sampled a render; a loaded child can stall in its own startup first.
			const block = records.find(
				(record) => record.type === "block" && record.hotFrames.some((entry) => entry.frame.startsWith("render ")),
			);
			assert.ok(block?.type === "block", JSON.stringify(records));
			const renders = block.hotFrames.filter((entry) => entry.frame.startsWith("render "));
			assert.equal(renders.length, 2, JSON.stringify(block));
			assert.notEqual(renders[0]?.frame, renders[1]?.frame);
			assert.ok(renders.every((entry) => entry.count > 1));
			assert.ok(renders.reduce((sum, entry) => sum + entry.count, 0) <= block.samples);
		},
	);
}
