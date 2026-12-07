import assert from "node:assert/strict";
import { test } from "vitest";
import {
	type CheckName,
	compactionRequired,
	countIntercomLoss,
	countNotices,
	DEFAULT_BOUNDS,
	type Evidence,
	type ExpectedFailures,
	engineThreadShares,
	exitCodeOf,
	heapFromMinuteFor,
	heapTrendLimit,
	judge,
	type NoticeReport,
	outcomeOf,
	renderSummary,
	type StoredEntry,
	slope,
	slopeWithinSegments,
	type ThreadSample,
	verdictOf,
} from "../../scripts/perf/delivery-smoke/checks.js";

const MB = 1048576;
const RUN_END = Date.parse("2026-12-06T10:10:00.000Z");

const passing: Required<Omit<Evidence, "threadSamplerError">> = {
	run: {
		exitedEarly: false,
		exitCode: null,
		importsFailed: 0,
		imported: 60,
		launched: 95,
		finished: 65,
		shells: 896,
		searches: 349,
		broadcasts: 5,
		parentCompactions: 2,
		compactionRequired: true,
		childCompactions: 0,
		parentRequestBytes: { last: 420_000, max: 790_000 },
	},
	children: 20,
	compactionTimes: [],
	heapHistory: [],
	engineStarts: [{ at: "2026-12-06T07:55:00.851Z", pid: 7 }],
	notices: {
		children: 95,
		shells: 896,
		refused: 0,
		noticesTaken: 890,
		missing: 0,
		duplicates: 0,
		inFlight: 6,
		childFinishedFirst: 0,
		unknown: 0,
		inversions: 0,
		intents: 990,
		acks: 990,
		intentsWithoutAck: 0,
		acksWithoutIntent: 0,
		latencyMs: { p50: 40, p99: 120, max: 130 },
	},
	steer: { resultAt: 1_000, order: [1, 2, 3], duplicates: 0, firstSeenAfterToolResultMs: 0 },
	steerPromptSeen: true,
	intercom: {
		parentDuplicates: 0,
		parentOutOfOrder: 0,
		childBroadcastDuplicates: 0,
		childBroadcastOutOfOrder: 0,
		broadcastsSent: 5,
		broadcastsSeen: 144,
		progressNotDelivered: 0,
		broadcastsExpected: 120,
		broadcastsMissing: 0,
		progressExpected: 90,
		progressMissing: 0,
		missingSamples: [],
	},
	heap: [
		{ minute: 3, at: 3 * 60_000, heapUsedBytes: 151 * MB },
		{ minute: 4, at: 4 * 60_000, heapUsedBytes: 149 * MB },
		{ minute: 5, at: 5 * 60_000, heapUsedBytes: 152 * MB },
		{ minute: 6, at: 6 * 60_000, heapUsedBytes: 154 * MB },
	],
	threads: [
		{ atSeconds: 0, pid: 7, cpuSeconds: { MAIN: 0, Worker: 0 } },
		{ atSeconds: 5, pid: 7, cpuSeconds: { MAIN: 1, Worker: 0.5 } },
		{ atSeconds: 10, pid: 7, cpuSeconds: { MAIN: 2, Worker: 1.5 } },
		{ atSeconds: 15, pid: 7, cpuSeconds: { MAIN: 3, Worker: 2.5 } },
	],
	searches: { finished: 344, p50PerMinuteMs: [10_391, 5114] },
};

const evidence = (overrides: Partial<Evidence> = {}): Evidence => ({
	...passing,
	...overrides,
});
const verdicts = (input: Evidence): Record<CheckName, boolean> =>
	Object.fromEntries(judge(input).map((result) => [result.name, result.pass])) as Record<CheckName, boolean>;

test("a run with every guarantee kept passes every check and exits 0", () => {
	const results = judge(evidence());
	assert.deepEqual(
		results.map((result) => [result.name, result.pass]),
		[
			["run", true],
			["engine", true],
			["D1", true],
			["D2", true],
			["D3", true],
			["D4", true],
			["D5", true],
		],
	);
	assert.equal(exitCodeOf(results, {}), 0);
});

/** For each check: evidence it passes on, evidence it fails on, and the same evidence missing. */
const variants: Record<CheckName, readonly [Partial<Evidence>, Partial<Evidence>, Partial<Evidence>]> = {
	run: [{}, { run: { ...passing.run, exitedEarly: true, exitCode: 1 } }, { run: undefined }],
	engine: [
		{},
		{
			engineStarts: [
				{ at: "2026-12-06T07:55:00.851Z", pid: 7 },
				{ at: "2026-12-06T07:58:12.020Z", pid: 9 },
			],
		},
		{ engineStarts: [] },
	],
	D1: [{}, { notices: { ...passing.notices, missing: 1 } as NoticeReport }, { notices: undefined }],
	D2: [{}, { steer: { ...passing.steer, order: [1, 3, 2] } }, { steer: undefined }],
	D3: [{}, { intercom: { ...passing.intercom, childBroadcastDuplicates: 1 } }, { intercom: undefined }],
	D4: [
		{},
		{
			heap: [
				{ minute: 3, at: 3 * 60_000, heapUsedBytes: 163 * MB },
				{ minute: 4, at: 4 * 60_000, heapUsedBytes: 176 * MB },
				{ minute: 5, at: 5 * 60_000, heapUsedBytes: 178 * MB },
				{ minute: 6, at: 6 * 60_000, heapUsedBytes: 184 * MB },
			],
		},
		{ heap: [] },
	],
	D5: [
		{},
		{
			threads: [
				{ atSeconds: 0, pid: 7, cpuSeconds: { MAIN: 0 } },
				{ atSeconds: 5, pid: 7, cpuSeconds: { MAIN: 5 } },
				{ atSeconds: 10, pid: 7, cpuSeconds: { MAIN: 10 } },
				{ atSeconds: 15, pid: 7, cpuSeconds: { MAIN: 15 } },
			],
		},
		{ threads: [] },
	],
};

test("the smoke exits 1 whenever any check fails or has no data to decide, in every combination", () => {
	const names = Object.keys(variants) as CheckName[];
	let combinations = 0;
	for (let code = 0; code < 3 ** names.length; code++) {
		const choice = names.map((_, index) => Math.floor(code / 3 ** index) % 3);
		const input = evidence(Object.assign({}, ...names.map((name, index) => variants[name][choice[index] as number])));
		const results = verdicts(input);
		names.forEach((name, index) => {
			assert.equal(results[name], choice[index] === 0, `${name} with variant ${choice[index]}`);
		});
		assert.equal(exitCodeOf(judge(input), {}), choice.every((value) => value === 0) ? 0 : 1);
		combinations++;
	}
	assert.equal(combinations, 2187);
});

test("a run that did no work fails instead of passing every check on nothing", () => {
	const idle = verdicts(
		evidence({
			run: { ...passing.run, launched: 0, shells: 0 },
			notices: { ...passing.notices, shells: 0, noticesTaken: 0 },
			intercom: { ...passing.intercom, broadcastsSent: 0, broadcastsSeen: 0, broadcastsExpected: 0 },
			searches: { finished: 0, p50PerMinuteMs: [] },
		}),
	);
	assert.deepEqual([idle.run, idle.D1, idle.D3, idle.D5], [false, false, false, false]);
	assert.equal(verdicts(evidence({ notices: { error: "no such table: session_entries" } })).D1, false);
	assert.equal(verdicts(evidence({ run: { ...passing.run, importsFailed: 2 } })).run, false);
	const neverCompacted = evidence({ run: { ...passing.run, parentCompactions: 0, childCompactions: 3 } });
	assert.equal(verdicts(neverCompacted).run, false, "a main session that never released its history is not realistic");
	assert.match(judge(neverCompacted)[0]?.detail ?? "", /the main session never compacted/);
	const shortRun = evidence({ run: { ...passing.run, parentCompactions: 0, compactionRequired: false } });
	assert.equal(verdicts(shortRun).run, true, "a run with too large a window to fill needn't compact");
	assert.equal(
		verdicts(evidence({ run: { ...passing.run, driverError: "timed out waiting for the main chat" } })).run,
		false,
	);
});

test("the heap growth is the least-squares slope from minute 3 on, and needs 3 samples", () => {
	assert.equal(slope([]), 0);
	assert.equal(slope([[3, 150]]), 0);
	assert.equal(
		slope([
			[3, 150],
			[4, 150],
			[5, 150],
		]),
		0,
	);
	assert.equal(
		slope([
			[3, 151],
			[4, 149],
			[5, 152],
			[6, 154],
		]),
		1.2,
	);
	assert.equal(
		slope([
			[3, 163],
			[4, 176],
			[5, 178],
			[6, 184],
		]),
		6.5,
	);
	const early = evidence({
		heap: [
			{ minute: 1, at: 1 * 60_000, heapUsedBytes: 20 * MB },
			{ minute: 2, at: 2 * 60_000, heapUsedBytes: 120 * MB },
			...passing.heap,
		],
	});
	assert.equal(verdicts(early).D4, true, "the first two minutes, while the engine fills its caches, do not count");
	const short = evidence({ heap: passing.heap.slice(0, 2) });
	assert.equal(verdicts(short).D4, false);
	const oneMinute = evidence({
		heap: [3, 3, 3].map((minute, index) => ({ minute, at: minute * 60_000, heapUsedBytes: (150 + 40 * index) * MB })),
	});
	assert.equal(verdicts(oneMinute).D4, false, "three samples from one minute measure no growth over time");
	const heapDetail = (input: Evidence): string => judge(input).find((result) => result.name === "D4")?.detail ?? "";
	assert.match(heapDetail(short), /in only 2 different minutes/);
	assert.match(heapDetail(oneMinute), /in only 1 different minutes/);
	assert.match(
		heapDetail(evidence()),
		/growth \+1\.2 MB\/min from minute 3 \(bound 3\.5: 3\.5 per 100 subagents, and at least that for fewer\)/,
	);
});

test("the heap bound is 3.5 MB/min per 100 subagents and never less, judged from minute 30 in runs of an hour", () => {
	const leaking = [3, 4, 5, 6].map((minute, index) => ({
		minute,
		at: minute * 60_000,
		heapUsedBytes: [163, 176, 178, 184][index]! * MB,
	}));
	const heapPasses = (input: Evidence, bounds = DEFAULT_BOUNDS): boolean | undefined =>
		judge(input, bounds).find((result) => result.name === "D4")?.pass;
	assert.equal(
		heapPasses(evidence({ heap: leaking, children: 20 })),
		false,
		"+6.5 MB/min is over 3.5 for 20 subagents",
	);
	assert.equal(heapPasses(evidence({ heap: leaking, children: 100 })), false, "and over 3.5 for 100");
	assert.equal(heapPasses(evidence({ heap: leaking, children: 200 })), true, "and under 7 for 200");
	assert.deepEqual(
		[heapFromMinuteFor(10), heapFromMinuteFor(59), heapFromMinuteFor(60), heapFromMinuteFor(90)],
		[3, 3, 30, 30],
	);
	const warmUp = Array.from({ length: 29 }, (_, index) => ({
		minute: index + 1,
		at: (index + 1) * 60_000,
		heapUsedBytes: (100 + 10 * index) * MB,
	}));
	const flat = [30, 31, 32, 33].map((minute) => ({ minute, at: minute * 60_000, heapUsedBytes: 400 * MB }));
	const hourLong = { ...DEFAULT_BOUNDS, heapFromMinute: heapFromMinuteFor(90) };
	assert.equal(
		heapPasses(evidence({ heap: [...warmUp, ...flat] }), hourLong),
		true,
		"warm-up before minute 30 is left out",
	);
	assert.equal(heapPasses(evidence({ heap: [...warmUp, ...flat] })), false, "and counts in a short run's rule");
	assert.deepEqual(
		[compactionRequired(65_536), compactionRequired(200_000), compactionRequired(1_000_000)],
		[true, true, false],
	);
});

test("steers pass only once each, in typed order, within 2 seconds of the tool's result", () => {
	const steer = (change: Partial<Evidence["steer"] & object>): boolean =>
		verdicts(evidence({ steer: { ...passing.steer, ...change } })).D2;
	assert.equal(steer({ firstSeenAfterToolResultMs: 2000 }), true);
	assert.equal(steer({ firstSeenAfterToolResultMs: 2001 }), false);
	assert.equal(steer({ firstSeenAfterToolResultMs: -5 }), false);
	assert.equal(steer({ firstSeenAfterToolResultMs: null }), false);
	assert.equal(steer({ duplicates: 1 }), false);
	assert.equal(steer({ order: [1, 2] }), false);
	assert.equal(steer({ resultAt: null }), false);
});

test("intercom passes when a sender was told its message was not delivered, but not on a duplicate or a reorder", () => {
	const intercom = (change: Partial<Evidence["intercom"] & object>): boolean =>
		verdicts(evidence({ intercom: { ...passing.intercom, ...change } })).D3;
	assert.equal(intercom({ progressNotDelivered: 3 }), true);
	assert.equal(intercom({ parentDuplicates: 1 }), false);
	assert.equal(intercom({ parentOutOfOrder: 1 }), false);
	assert.equal(intercom({ childBroadcastOutOfOrder: 1 }), false);
	assert.equal(intercom({ broadcastsMissing: 1 }), false);
	assert.equal(intercom({ progressMissing: 1 }), false);
	assert.equal(intercom({ broadcastsExpected: 0 }), false);
	assert.equal(intercom({ progressExpected: 0 }), false);
});

test("a broadcast or progress message that never arrives while its recipient keeps working is missing", () => {
	const t = 1_000_000;
	const loss = countIntercomLoss({
		broadcasts: [
			{ seq: 1, sentAt: t },
			{ seq: 2, sentAt: t + 60_000 },
		],
		children: [
			// Started well before both broadcasts and kept working: both are due, the second never arrived.
			{ key: "s0g0", firstRequestAt: t - 30_000, lastRequestAt: t + 200_000, broadcastsSeen: new Set([1]) },
			// Started 5 s before the first broadcast: not yet a recipient of it; the second is due and arrived.
			{ key: "s1g0", firstRequestAt: t - 5_000, lastRequestAt: t + 200_000, broadcastsSeen: new Set([2]) },
			// Stopped 30 s after the second broadcast: only the first is due.
			{ key: "s2g0", firstRequestAt: t - 30_000, lastRequestAt: t + 90_000, broadcastsSeen: new Set([1]) },
		],
		progress: [
			{ id: "s0g0:12", sentAt: t, reportedNotDelivered: false },
			{ id: "s1g0:12", sentAt: t, reportedNotDelivered: false },
			{ id: "s2g0:12", sentAt: t, reportedNotDelivered: true },
			{ id: "s3g0:12", sentAt: t + 150_000, reportedNotDelivered: false },
		],
		parentLastRequestAt: t + 180_000,
		progressSeenByParent: new Set(["s0g0:12"]),
	});
	assert.deepEqual(loss, {
		broadcastsExpected: 4,
		broadcastsMissing: 1,
		progressExpected: 2,
		progressMissing: 1,
		missingSamples: ["broadcast 2 at s0g0", "progress s1g0:12"],
	});
	assert.equal(verdicts(evidence({ intercom: { ...passing.intercom, ...loss } })).D3, false);
});

test("the engine thread's share is measured from the second sample of the engine sampled most often", () => {
	const samples: ThreadSample[] = [
		{ atSeconds: 0, pid: 3, cpuSeconds: { MAIN: 90 } },
		{ atSeconds: 0, pid: 7, cpuSeconds: { MAIN: 0, Worker: 0, HeapHelper: 0 } },
		{ atSeconds: 5, pid: 7, cpuSeconds: { MAIN: 4, Worker: 1, HeapHelper: 9 } },
		{ atSeconds: 10, pid: 7, cpuSeconds: { MAIN: 5, Worker: 3, HeapHelper: 9 } },
		{ atSeconds: 15, pid: 7, cpuSeconds: { MAIN: 6, Worker: 5, HeapHelper: 9 } },
	];
	assert.deepEqual(engineThreadShares(samples), { samples: 4, spanSeconds: 10, main: 0.2, workers: 0.4, others: 0.4 });
	assert.equal(verdicts(evidence({ threads: samples })).D5, true);
	const workersOnly = samples.map((sample) => ({ ...sample, cpuSeconds: { Worker: sample.cpuSeconds.Worker ?? 0 } }));
	assert.equal(
		verdicts(evidence({ threads: workersOnly })).D5,
		false,
		"no measurement of the engine thread is not 0%",
	);
	const sameMoment = samples.map((sample) => ({ ...sample, atSeconds: 5 }));
	assert.equal(
		verdicts(evidence({ threads: sameMoment })).D5,
		false,
		"samples with no time between them measure nothing",
	);
	assert.equal(verdicts(evidence({ searches: { finished: 0, p50PerMinuteMs: [] } })).D5, false);
	assert.equal(
		verdicts(evidence({ threads: samples.slice(0, 3) })).D5,
		false,
		"two samples of the engine are too few",
	);
});

const MARKER = "SMOKE-DONE";
const FINISHED = "SMOKE-FINISHED";
const at = (minute: number, second = 0): string =>
	`2026-12-06T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;

function launch(key: string, seq: number, when: string, callId = `${key}-${seq}`): StoredEntry {
	return {
		type: "message",
		timestamp: when,
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: "checking" },
				{
					type: "toolCall",
					id: callId,
					name: "bash",
					arguments: {
						command: `sleep 2; echo ${MARKER} ${key} ${seq} $(date +%s%3N)`,
						wait: { kind: "background" },
					},
				},
			],
		},
	} as StoredEntry;
}

function notice(key: string, seq: number, endedAt: string, takenAt: string): StoredEntry {
	return {
		type: "custom_message",
		customType: "task-completion",
		timestamp: takenAt,
		content: `Background command finished.\nOutput:\n${MARKER} ${key} ${seq} ${Date.parse(endedAt)}\n`,
	};
}

function finished(key: string, when: string): StoredEntry {
	return {
		type: "message",
		timestamp: when,
		message: { role: "assistant", content: [{ type: "text", text: `${FINISHED} ${key} after 9 turns.` }] },
	} as StoredEntry;
}

const intent = (id: string): StoredEntry => ({
	type: "custom",
	customType: "task-completion-intent",
	data: { completionId: id },
});
const ack = (id: string): StoredEntry => ({
	type: "custom",
	customType: "task-completion-ack",
	data: { completionId: id },
});

test("every launched shell's notice is counted once, and a lost one is missing", () => {
	const child = [
		launch("s0g0", 1, at(1)),
		notice("s0g0", 1, at(1, 3), at(1, 4)),
		launch("s0g0", 2, at(2)),
		launch("s0g0", 3, at(3)),
		notice("s0g0", 3, at(3, 2), at(3, 3)),
	];
	const report = countNotices([child], [intent("a"), ack("a")], RUN_END, MARKER, FINISHED);
	assert.equal(report.shells, 3);
	assert.equal(report.noticesTaken, 2);
	assert.equal(report.missing, 1);
	assert.equal(report.duplicates, 0);
	assert.deepEqual(report.latencyMs, { p50: 1000, p99: 1000, max: 1000 });
	assert.equal(verdicts(evidence({ notices: report })).D1, false);
});

test("a shell launched in the last 2 minutes, or whose subagent finished first, is reported but not missing", () => {
	const child = [
		launch("s1g0", 1, at(8, 30)),
		launch("s2g0", 1, at(2)),
		finished("s2g0", at(2, 10)),
		launch("s3g0", 1, at(3)),
		notice("s3g0", 1, at(3, 1), at(3, 2)),
	];
	const report = countNotices([child], [], RUN_END, MARKER, FINISHED);
	assert.deepEqual([report.missing, report.inFlight, report.childFinishedFirst], [0, 1, 1]);
	assert.equal(verdicts(evidence({ notices: report })).D1, true);
});

test("a duplicate, an out-of-order notice, a notice for no launched shell, or an ack with no intent fails", () => {
	const duplicate = countNotices(
		[[launch("s0g0", 1, at(1)), notice("s0g0", 1, at(1, 2), at(1, 3)), notice("s0g0", 1, at(1, 2), at(1, 9))]],
		[],
		RUN_END,
		MARKER,
		FINISHED,
	);
	assert.deepEqual([duplicate.duplicates, duplicate.missing], [1, 0]);
	const reordered = countNotices(
		[
			[
				launch("s0g0", 1, at(1)),
				launch("s0g0", 2, at(1, 1)),
				notice("s0g0", 2, at(1, 5), at(1, 6)),
				notice("s0g0", 1, at(1, 3), at(1, 7)),
			],
		],
		[],
		RUN_END,
		MARKER,
		FINISHED,
	);
	assert.equal(reordered.inversions, 1);
	const phantom = countNotices(
		[[launch("s0g0", 1, at(1)), notice("s0g0", 1, at(1, 2), at(1, 3)), notice("s0g0", 7, at(1, 4), at(1, 5))]],
		[],
		RUN_END,
		MARKER,
		FINISHED,
	);
	assert.deepEqual([phantom.shells, phantom.unknown, phantom.missing], [1, 1, 0]);
	const orphanAck = countNotices(
		[[launch("s0g0", 1, at(1)), notice("s0g0", 1, at(1, 2), at(1, 3))]],
		[intent("a"), ack("a"), ack("b"), intent("c")],
		RUN_END,
		MARKER,
		FINISHED,
	);
	assert.deepEqual([orphanAck.acksWithoutIntent, orphanAck.intentsWithoutAck], [1, 1]);
	for (const report of [duplicate, reordered, phantom, orphanAck])
		assert.equal(verdicts(evidence({ notices: report })).D1, false);
});

test("a launch the command limit refused is left out, so its missing notice is not a loss", () => {
	const refusal: StoredEntry = {
		type: "message",
		timestamp: at(1, 1),
		message: {
			role: "toolResult",
			toolCallId: "s0g0-1",
			content: [{ type: "text", text: "64 commands are already running in this session" }],
		},
	};
	const report = countNotices([[launch("s0g0", 1, at(1)), refusal]], [], RUN_END, MARKER, FINISHED);
	assert.deepEqual([report.shells, report.refused, report.missing], [0, 1, 0]);
});

test("the job summary has one row per check with its verdict and numbers", () => {
	const results = judge(evidence({ steer: { ...passing.steer, order: [2, 1, 3] } }));
	const summary = renderSummary(
		results,
		{},
		{
			heading: "Delivery smoke",
			lines: ["Atomic 0.0.0, 20 background subagents."],
		},
	);
	const lines = summary.split("\n");
	assert.equal(lines[0], "## Delivery smoke: FAIL: D2");
	assert.equal(lines.filter((line) => /^\| (run|engine|D[1-5]) \|/.test(line)).length, 7);
	assert.match(summary, /\| D2 \| .* \| ❌ FAIL \| order \[2, 1, 3\]/);
	assert.match(summary, /\| D4 \| .* \| ✅ PASS \| heap after a full collection m3 151 MB/);
	assert.ok(lines.includes("Atomic 0.0.0, 20 background subagents."));
});

const KNOWN_BUGS: ExpectedFailures = { D3: "lost progress updates (fixed by #1)", D4: "heap leak (fixed by #2)" };

test("a run passes when exactly the checks expected to fail fail, in every combination", () => {
	const names = Object.keys(variants) as CheckName[];
	let passingRuns = 0;
	for (let code = 0; code < 2 ** names.length; code++) {
		const failing = names.filter((_, index) => Math.floor(code / 2 ** index) % 2 === 1);
		const input = evidence(Object.assign({}, ...failing.map((name) => variants[name][1])));
		const shouldPass = names.every((name) => failing.includes(name) === (KNOWN_BUGS[name] !== undefined));
		assert.equal(
			exitCodeOf(judge(input), KNOWN_BUGS),
			shouldPass ? 0 : 1,
			`failing: ${failing.join(", ") || "none"}`,
		);
		if (shouldPass) passingRuns++;
	}
	assert.equal(passingRuns, 1, "only the run where D3 and D4 alone fail passes");
});

test("a check expected to fail that passes fails the run and says to remove its entry", () => {
	const leakOnly = judge(evidence({ heap: variants.D4[1].heap }));
	assert.deepEqual(
		leakOnly.map((result) => outcomeOf(result, KNOWN_BUGS)),
		["pass", "pass", "pass", "pass", "unexpected pass", "expected failure", "pass"],
	);
	const summary = renderSummary(leakOnly, KNOWN_BUGS, { heading: "Delivery smoke", lines: [] });
	const lines = summary.split("\n");
	assert.equal(lines[0], "## Delivery smoke: FAIL: D3 passed but is expected to fail");
	assert.match(
		summary,
		/\| D3 \| .* \| ❌ PASS, but expected to fail: remove D3 from EXPECTED_FAILURES in checks\.ts \|/,
	);
	assert.match(summary, /\| D4 \| .* \| 🟡 FAIL, expected: heap leak \(fixed by #2\) \| heap after a full collection/);

	const bothKnown = judge(
		evidence({ heap: variants.D4[1].heap, intercom: { ...passing.intercom, progressMissing: 3 } }),
	);
	const passed = renderSummary(bothKnown, KNOWN_BUGS, { heading: "Delivery smoke", lines: [] }).split("\n")[0];
	assert.equal(passed, "## Delivery smoke: PASS, with D3, D4 failing as expected");
	assert.equal(exitCodeOf(bothKnown, KNOWN_BUGS), 0);

	const withoutD3 = bothKnown.filter((result) => result.name !== "D3");
	assert.equal(exitCodeOf(withoutD3, KNOWN_BUGS), 1, "a check expected to fail must run and fail");
	assert.equal(verdictOf(withoutD3, KNOWN_BUGS), "FAIL: D3 is expected to fail but didn't run");

	const alsoBroken = judge(evidence({ heap: variants.D4[1].heap, steer: undefined }));
	const failed = renderSummary(alsoBroken, KNOWN_BUGS, { heading: "Delivery smoke", lines: [] }).split("\n")[0];
	assert.equal(failed, "## Delivery smoke: FAIL: D2; D3 passed but is expected to fail");
});

test("D2 says why a steer probe never ran", () => {
	const detail = (steerPromptSeen: boolean) =>
		judge(evidence({ steer: undefined, steerPromptSeen })).find((check) => check.name === "D2")?.detail;
	assert.equal(detail(false), "the steer probe never ran: its prompt never reached the main session's model");
	assert.equal(
		detail(true),
		"the steer probe never ran: the main session's model got its prompt but never started the foreground tool call",
	);
});

test("a compaction's drop in the heap doesn't hide growth: D4 fits it between the main session's compactions", () => {
	// The heap grows 5 MB a minute, and each compaction, every 4 minutes, frees 18 MB of it.
	const minutes = Array.from({ length: 12 }, (_, index) => index + 3);
	const compactionTimes = [6.5, 10.5, 14.5].map((minute) => minute * 60_000);
	const sawtooth = minutes.map((minute) => ({
		minute,
		at: minute * 60_000,
		heapUsedBytes: (150 + 5 * (minute - 3) - 18 * compactionTimes.filter((at) => at <= minute * 60_000).length) * MB,
	}));
	const overall = slope(sawtooth.map((sample) => [sample.minute, sample.heapUsedBytes / MB] as const));
	assert.ok(overall < 3.5, `fitted across the drops, growth looks like ${overall.toFixed(2)} MB/min and would pass`);
	const fitted = judge(evidence({ heap: sawtooth, compactionTimes })).find((result) => result.name === "D4");
	assert.equal(fitted?.pass, false);
	assert.equal(fitted?.heapGrowth, 5);
	assert.match(
		fitted?.detail ?? "",
		/growth \+5\.0 MB\/min from minute 3, fitted between the main session's 2 compactions in these minutes/,
	);

	// Two compactions between the same two samples are two compactions, though they make one step between segments.
	const twoAtOnce = [6.3, 6.6].map((minute) => minute * 60_000);
	const twoAtOnceHeap = minutes.map((minute) => ({
		minute,
		at: minute * 60_000,
		heapUsedBytes: (150 - 18 * twoAtOnce.filter((at) => at <= minute * 60_000).length) * MB,
	}));
	const both = judge(evidence({ heap: twoAtOnceHeap, compactionTimes: twoAtOnce })).find((r) => r.name === "D4");
	assert.match(both?.detail ?? "", /fitted between the main session's 2 compactions in these minutes/);

	// The same compactions without growth: each segment is flat, and the drops don't make it negative or failing.
	const flat = minutes.map((minute) => ({
		minute,
		at: minute * 60_000,
		heapUsedBytes: (150 - 18 * compactionTimes.filter((at) => at <= minute * 60_000).length) * MB,
	}));
	const flatFit = judge(evidence({ heap: flat, compactionTimes })).find((result) => result.name === "D4");
	assert.deepEqual([flatFit?.pass, flatFit?.heapGrowth], [true, 0]);

	assert.equal(
		slopeWithinSegments([
			{ x: 3, y: 100, segment: 0 },
			{ x: 4, y: 90, segment: 1 },
			{ x: 5, y: 80, segment: 2 },
		]),
		undefined,
		"no two samples between the same compactions: nothing to fit",
	);
	const everyMinute = judge(
		evidence({
			heap: minutes.slice(0, 3).map((minute, index) => ({ ...flat[index]!, minute, at: minute * 60_000 })),
			compactionTimes: [3.5, 4.5].map((m) => m * 60_000),
		}),
	).find((result) => result.name === "D4");
	assert.equal(everyMinute?.pass, false);
	assert.match(everyMinute?.detail ?? "", /compacted between every two heap samples/);
	assert.match(
		everyMinute?.detail ?? "",
		/run with a larger --context-window, such as the release gate's 200000, so it compacts less often/,
		"says how to get a run D4 can judge",
	);
});

test("the nightly fails when its heap growth is above the larger of 150% of the last 7 nights' median and that median plus 0.5", () => {
	const growthOf = (perMinute: number) =>
		[3, 4, 5, 6, 7, 8, 9, 10].map((minute) => ({
			minute,
			at: minute * 60_000,
			heapUsedBytes: (130 + perMinute * minute) * MB,
		}));
	const nights = [1.4, 1.6, 1.5, 1.7, 1.3, 1.5, 1.6];
	const d4 = (perMinute: number, heapHistory: readonly number[]) =>
		judge(evidence({ heap: growthOf(perMinute), heapHistory })).find((result) => result.name === "D4");

	assert.deepEqual(heapTrendLimit(nights), { median: 1.5, limit: 2.25 });
	assert.equal(heapTrendLimit(nights.slice(0, 6)), undefined, "fewer than 7 nights set no trend");
	assert.equal(d4(2.5, nights.slice(0, 6))?.pass, true, "2.5 is under the 3.5 bound, and 6 nights judge no trend");
	assert.match(d4(2.5, nights.slice(0, 6))?.detail ?? "", /6 of 7 nights recorded for the trend/);

	const rising = d4(2.5, nights);
	assert.equal(rising?.pass, false);
	assert.match(
		rising?.detail ?? "",
		/\+2\.5 MB\/min is above the limit the last 7 nights set, \+2\.3 MB\/min: the larger of 150% of their median, \+1\.5 MB\/min, and that median plus 0\.5/,
	);
	assert.equal(d4(2.2, nights)?.pass, true);

	// With a median of 0.5, the limit is 0.5 + 0.5 = 1 (more than 150% of it), and a night at the limit passes.
	const halves = [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5];
	assert.deepEqual(heapTrendLimit(halves), { median: 0.5, limit: 1 });
	assert.equal(d4(1, halves)?.pass, true);
	assert.equal(d4(1.25, halves)?.pass, false);

	// Only the last 7 nights count, and a median near zero still allows 0.5 MB a minute of noise.
	assert.deepEqual(heapTrendLimit([0, 0, 0, 0, ...nights]), { median: 1.5, limit: 2.25 });
	assert.deepEqual(heapTrendLimit([0.1, 0.2, 0.1, 0.2, 0.1, 0.2, 0.2]), { median: 0.2, limit: 0.7 });
});
