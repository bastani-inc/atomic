import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import {
	readSubagentChildRecords,
	type SubagentChildRecord,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import {
	runControlStopOf,
	SubagentRunControlStop,
} from "../../packages/subagents/src/runs/shared/cancellation-recovery.js";
import { sleep } from "../helpers/runtime.js";
import {
	harness,
	LAUNCH_QUIT_RESUME_TIMEOUT_MS,
	ORIGINAL_TASK,
	RECORD_WAIT_MS,
	runCleanups,
	settled,
	text,
} from "./subagents-run-control-helpers.js";

afterEach(runCleanups);

for (const [action, heading] of [
	["pause", "Paused by parent"],
	["quit", "Quit by parent"],
] as const)
	test(
		`wait on a task ${action === "pause" ? "paused" : "quit"} by run control says so, not that it was cancelled`,
		async () => {
			const h = harness();
			const { record, taskId } = await h.launch(`stopped-${action}`);
			const stopped = await h.call({ action, id: record.childId });
			assert.notEqual(stopped.isError, true, text(stopped));
			await settled(h, taskId);

			const waited = await h.call({ action: "wait", id: taskId, budgetMs: 0 });
			assert.notEqual(waited.isError, true, text(waited));
			assert.match(text(waited), new RegExp(`^${heading}\\.$`, "m"));
			assert.doesNotMatch(text(waited), /Run cancelled by parent/);
		},
		LAUNCH_QUIT_RESUME_TIMEOUT_MS,
	);

for (const [action, heading] of [
	["pause", "Paused by parent"],
	["quit", "Quit by parent"],
] as const)
	test(
		`an SDK session's subagent ${action === "pause" ? "paused" : "quit"} by run control says so in its result`,
		async () => {
			const h = harness({ ownerless: true });
			const launch = h.call({ agent: "worker", task: ORIGINAL_TASK, context: "fresh" });
			const deadline = Date.now() + RECORD_WAIT_MS;
			let running: SubagentChildRecord | undefined;
			while (!running?.childSessionId && Date.now() < deadline) {
				[running] = readSubagentChildRecords(h.sessionManager.getEntries()).values();
				await sleep(10);
			}
			assert.ok(running?.childSessionId, "the child started");

			const stopped = await h.call({ action, id: running.childId });
			assert.notEqual(stopped.isError, true, text(stopped));
			const result = await launch;
			assert.match(text(result), new RegExp(`^${heading}\\.$`, "m"));
			assert.doesNotMatch(text(result), /Run cancelled by parent/);
		},
		LAUNCH_QUIT_RESUME_TIMEOUT_MS,
	);

test('an SDK session\'s subagent its caller cancels with the reason "pause" still says it was cancelled', async () => {
	const h = harness({ ownerless: true });
	const turn = new AbortController();
	const launch = h.call({ agent: "worker", task: ORIGINAL_TASK, context: "fresh" }, turn.signal);
	const deadline = Date.now() + RECORD_WAIT_MS;
	let running: SubagentChildRecord | undefined;
	while (!running?.childSessionId && Date.now() < deadline) {
		[running] = readSubagentChildRecords(h.sessionManager.getEntries()).values();
		await sleep(10);
	}
	assert.ok(running?.childSessionId, "the child started");

	turn.abort("pause");
	const result = await launch;
	assert.match(text(result), /^Run cancelled by parent\.$/m);
	assert.doesNotMatch(text(result), /Paused by parent/);
});

test("only a task host's pause or quit cause, or an SDK session's own stop marker, counts as a run-control stop", () => {
	const cases: Array<[reason: unknown, fromTaskHost: boolean, expected: string | undefined]> = [
		["pause", true, "pause"],
		["quit", true, "quit"],
		["user", true, undefined],
		["owner-close", true, undefined],
		[undefined, true, undefined],
		[new SubagentRunControlStop("pause"), true, undefined],
		[new SubagentRunControlStop("pause"), false, "pause"],
		[new SubagentRunControlStop("quit"), false, "quit"],
		["pause", false, undefined],
		["quit", false, undefined],
		[new DOMException("This operation was aborted", "AbortError"), false, undefined],
		[{ stop: "pause" }, false, undefined],
	];
	for (const [reason, fromTaskHost, expected] of cases)
		assert.equal(
			runControlStopOf(reason, fromTaskHost),
			expected,
			`${String(reason)} from a task host: ${fromTaskHost}`,
		);
});
