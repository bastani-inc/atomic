/**
 * The delivery smoke's verdict: what each check needs to pass, from the evidence one run collected. Everything here is
 * pure, so the unit tests can feed it any evidence; `smoke.ts` collects the evidence and `judge` decides.
 *
 * A check without the data to decide fails: missing evidence never passes.
 */

/**
 * The guarantees the smoke checks, plus `run` (the run itself got far enough to judge) and `engine` (one engine
 * process served the whole run: a replaced engine restarts every subagent it ran).
 */
export type CheckName = "run" | "engine" | "D1" | "D2" | "D3" | "D4" | "D5";

export interface CheckResult {
	readonly name: CheckName;
	readonly title: string;
	readonly pass: boolean;
	readonly detail: string;
}

export interface Bounds {
	/** D2: the latest STEER-1 may first appear after the foreground tool's result, in ms. */
	readonly steerMs: number;
	/**
	 * D4: the largest growth of the engine's heap after a full collection, in MB per minute for 100 background
	 * subagents, and never less than this for fewer: 3.5 allows 7 MB a minute at 200 subagents and 3.5 at 20.
	 */
	readonly heapMbPerMinutePer100Subagents: number;
	/** D4: the first minute of the run it judges, after the engine has loaded sessions and its code has warmed up. */
	readonly heapFromMinute: number;
	/** D5: the largest share of one core the engine's own thread may use. */
	readonly engineThreadShare: number;
}

/**
 * Calibrated on the CI runner (8 vCPU, 20 subagents, 10 minutes): builds without the heap leak grew 1.4 to 2.1 MB a
 * minute and builds with it 4.8 to 5.3; builds that match history off the engine's thread used 21% to 27% of a core
 * on it, and builds that match on it 80% to 83%. Each bound sits about halfway between the two.
 */
export const DEFAULT_BOUNDS: Bounds = {
	steerMs: 2000,
	heapMbPerMinutePer100Subagents: 3.5,
	heapFromMinute: 3,
	engineThreadShare: 0.5,
};

/** D4's bound for a run with `subagents` background subagents, in MB per minute: never less than for 100. */
export function heapBound(bounds: Bounds, subagents: number): number {
	return bounds.heapMbPerMinutePer100Subagents * Math.max(1, subagents / 100);
}

/** Runs this long judge the heap only from {@link LONG_RUN_HEAP_FROM_MINUTE}, when the engine's code has warmed up. */
export const LONG_RUN_MINUTES = 60;
export const LONG_RUN_HEAP_FROM_MINUTE = 30;

/** The first minute D4 judges in a run of `minutes`: minute 30 for runs of an hour or more, else minute 3. */
export function heapFromMinuteFor(minutes: number): number {
	return minutes >= LONG_RUN_MINUTES ? LONG_RUN_HEAP_FROM_MINUTE : DEFAULT_BOUNDS.heapFromMinute;
}

/** The largest context window, in tokens, at which the main session must compact for the run to count. */
export const COMPACTION_REQUIRED_WINDOW = 200_000;

/**
 * Whether the main session must compact for the run to count: with a window of 200,000 tokens or fewer the smoke's
 * main session fills its context, so a run whose main session never compacted didn't measure it releasing history.
 * A larger window, such as a 1,000,000-token report run, needn't compact.
 */
export function compactionRequired(contextWindow: number): boolean {
	return contextWindow <= COMPACTION_REQUIRED_WINDOW;
}
/** D1: a shell launched this close to the end of the run may still be on its way, so it is not counted missing. */
export const IN_FLIGHT_MS = 120_000;

export interface RunEvidence {
	/** True when the Atomic process exited before the run ended. */
	readonly exitedEarly: boolean;
	readonly exitCode: number | null;
	/** Why the driver stopped early, if it did: the main chat never appeared, for example. */
	readonly driverError?: string;
	readonly importsFailed: number;
	readonly imported: number;
	readonly launched: number;
	readonly finished: number;
	readonly shells: number;
	readonly searches: number;
	readonly broadcasts: number;
	/** Compactions in the main session's store, and whether the run needed at least one (see compactionRequired). */
	readonly parentCompactions: number;
	readonly compactionRequired: boolean;
	readonly childCompactions: number;
	/** Size of the main session's requests to the model, in bytes, last and largest. */
	readonly parentRequestBytes: { readonly last: number; readonly max: number };
}

/** D1 counts, from the session store: see {@link countNotices}. */
export interface NoticeReport {
	readonly children: number;
	readonly shells: number;
	readonly refused: number;
	readonly noticesTaken: number;
	readonly missing: number;
	readonly duplicates: number;
	readonly inFlight: number;
	readonly childFinishedFirst: number;
	readonly unknown: number;
	readonly inversions: number;
	readonly intents: number;
	readonly acks: number;
	readonly intentsWithoutAck: number;
	readonly acksWithoutIntent: number;
	/** Shell end to notice taken by the subagent, in ms. */
	readonly latencyMs: { readonly p50: number | null; readonly p99: number | null; readonly max: number | null };
}

export interface SteerEvidence {
	readonly resultAt: number | null;
	readonly order: readonly number[];
	readonly duplicates: number;
	readonly firstSeenAfterToolResultMs: number | null;
}

export interface IntercomEvidence extends IntercomLoss {
	readonly parentDuplicates: number;
	readonly parentOutOfOrder: number;
	readonly childBroadcastDuplicates: number;
	readonly childBroadcastOutOfOrder: number;
	readonly broadcastsSent: number;
	readonly broadcastsSeen: number;
	/** Progress messages whose sender was told they were not delivered: allowed, since the sender knows. */
	readonly progressNotDelivered: number;
}

/** D3: how long a message may take to arrive while its recipient keeps working. */
export const DELIVERY_WINDOW_MS = 60_000;
/** D3: a subagent that started this soon before a broadcast may not be one of its recipients yet. */
export const RECIPIENT_MARGIN_MS = 10_000;

/** What the scripted model saw of the Intercom traffic: what was sent, and what each recipient's transcript held. */
export interface IntercomTraffic {
	readonly broadcasts: readonly { readonly seq: number; readonly sentAt: number }[];
	readonly children: readonly {
		readonly key: string;
		readonly firstRequestAt: number;
		readonly lastRequestAt: number;
		readonly broadcastsSeen: ReadonlySet<number>;
	}[];
	readonly progress: readonly {
		readonly id: string;
		readonly sentAt: number;
		readonly reportedNotDelivered: boolean;
	}[];
	readonly parentLastRequestAt: number;
	readonly progressSeenByParent: ReadonlySet<string>;
}

export interface IntercomLoss {
	readonly broadcastsExpected: number;
	readonly broadcastsMissing: number;
	readonly progressExpected: number;
	readonly progressMissing: number;
	/** The first 10 missing messages, such as `broadcast 3 at s2g0` or `progress s1g0:24`. */
	readonly missingSamples: readonly string[];
}

/**
 * Messages that never arrived. A broadcast is expected in a subagent's transcript when the subagent started at least
 * {@link RECIPIENT_MARGIN_MS} before it was sent and still sent a request {@link DELIVERY_WINDOW_MS} or more after.
 * A progress message is expected in the main session's transcript when the main session sent a request
 * {@link DELIVERY_WINDOW_MS} or more after it, unless its sender was told it wasn't delivered.
 */
export function countIntercomLoss(traffic: IntercomTraffic): IntercomLoss {
	const missingSamples: string[] = [];
	const note = (text: string): void => {
		if (missingSamples.length < 10) missingSamples.push(text);
	};
	let broadcastsExpected = 0;
	let broadcastsMissing = 0;
	for (const broadcast of traffic.broadcasts) {
		for (const child of traffic.children) {
			if (child.firstRequestAt > broadcast.sentAt - RECIPIENT_MARGIN_MS) continue;
			if (child.lastRequestAt < broadcast.sentAt + DELIVERY_WINDOW_MS) continue;
			broadcastsExpected++;
			if (child.broadcastsSeen.has(broadcast.seq)) continue;
			broadcastsMissing++;
			note(`broadcast ${broadcast.seq} at ${child.key}`);
		}
	}
	let progressExpected = 0;
	let progressMissing = 0;
	for (const message of traffic.progress) {
		if (message.reportedNotDelivered || traffic.parentLastRequestAt < message.sentAt + DELIVERY_WINDOW_MS) continue;
		progressExpected++;
		if (traffic.progressSeenByParent.has(message.id)) continue;
		progressMissing++;
		note(`progress ${message.id}`);
	}
	return { broadcastsExpected, broadcastsMissing, progressExpected, progressMissing, missingSamples };
}

export interface HeapSample {
	readonly minute: number;
	readonly heapUsedBytes: number;
}

/**
 * CPU seconds by thread of the engine process at one moment; `MAIN` is the engine's own thread. Linux names the other
 * threads (`Worker` for worker threads); macOS and Windows can't, so their other threads are together under `other`.
 */
export interface ThreadSample {
	readonly atSeconds: number;
	readonly pid: number;
	readonly cpuSeconds: Readonly<Record<string, number>>;
}

export interface SearchEvidence {
	readonly finished: number;
	readonly p50PerMinuteMs: readonly number[];
}

/** One engine process start, from the event-loop log Atomic writes with `ATOMIC_EVENT_LOOP_BLOCK_LOG`. */
export interface EngineStart {
	readonly at: string;
	readonly pid: number;
}

export interface Evidence {
	readonly run?: RunEvidence;
	readonly engineStarts: readonly EngineStart[];
	readonly notices?: NoticeReport | { readonly error: string };
	readonly steer?: SteerEvidence;
	readonly intercom?: IntercomEvidence;
	readonly heap: readonly HeapSample[];
	readonly threads: readonly ThreadSample[];
	/** Why the platform's thread sampler gave no samples, when it failed: shown instead of guessing D5. */
	readonly threadSamplerError?: string;
	/** The background subagents the run kept running: D4's bound scales with them. */
	readonly children: number;
	readonly searches?: SearchEvidence;
}

export function judge(evidence: Evidence, bounds: Bounds = DEFAULT_BOUNDS): CheckResult[] {
	const heap = checkHeap(evidence.heap, bounds, evidence.children);
	return [
		checkRun(evidence.run),
		checkEngine(evidence.engineStarts),
		checkNotices(evidence.notices),
		checkSteers(evidence.steer, bounds),
		checkIntercom(evidence.intercom),
		heap,
		checkEngineThread(evidence.threads, evidence.threadSamplerError, evidence.searches, bounds),
	];
}

/** Checks expected to fail, each with the known bug that breaks it and the change that fixes it. */
export type ExpectedFailures = Readonly<Partial<Record<CheckName, string>>>;

/**
 * The checks that fail on `main` because of a known bug whose fix hasn't merged yet, each as
 * `D3: "<the bug> (fixed by #<pull request>)"`. A run passes when each of them fails and every other check passes. One
 * of them passing fails the run, so the change that fixes the bug also removes its entry here, and a later regression
 * of that guarantee turns the job red again. Empty while every check passes on `main`.
 */
export const EXPECTED_FAILURES: ExpectedFailures = {};

/** How one check's result counts toward the run. */
export type Outcome = "pass" | "fail" | "expected failure" | "unexpected pass";

export function outcomeOf(result: CheckResult, expected: ExpectedFailures): Outcome {
	if (expected[result.name] === undefined) return result.pass ? "pass" : "fail";
	return result.pass ? "unexpected pass" : "expected failure";
}

/** Checks expected to fail that the run didn't report: they count as not failing as expected. */
function unreported(results: readonly CheckResult[], expected: ExpectedFailures): CheckName[] {
	return (Object.keys(expected) as CheckName[]).filter((name) => !results.some((result) => result.name === name));
}

/**
 * 0 when every check passed, or failed as expected; 1 otherwise, including when an expected failure passed or wasn't
 * reported.
 */
export function exitCodeOf(results: readonly CheckResult[], expected: ExpectedFailures): 0 | 1 {
	if (results.length === 0 || unreported(results, expected).length > 0) return 1;
	return results.every((result) => ["pass", "expected failure"].includes(outcomeOf(result, expected))) ? 0 : 1;
}

/** The run's verdict in one line, such as `PASS, with D3 failing as expected` or `FAIL: D1; D4 passed`. */
export function verdictOf(results: readonly CheckResult[], expected: ExpectedFailures): string {
	const named = (outcome: Outcome): string[] =>
		results.filter((result) => outcomeOf(result, expected) === outcome).map((result) => result.name);
	const failed = named("fail");
	const unexpected = named("unexpected pass");
	const accepted = named("expected failure");
	if (exitCodeOf(results, expected) === 0)
		return accepted.length === 0 ? "PASS" : `PASS, with ${accepted.join(", ")} failing as expected`;
	const parts = [];
	if (failed.length > 0) parts.push(failed.join(", "));
	if (unexpected.length > 0)
		parts.push(`${unexpected.join(", ")} passed but ${unexpected.length === 1 ? "is" : "are"} expected to fail`);
	const missing = unreported(results, expected);
	if (missing.length > 0)
		parts.push(`${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} expected to fail but didn't run`);
	if (results.length === 0) parts.push("no checks ran");
	return `FAIL: ${parts.join("; ")}`;
}

function checkRun(run: RunEvidence | undefined): CheckResult {
	const title = "The run got far enough to judge";
	if (run === undefined) return { name: "run", title, pass: false, detail: "the run recorded no summary" };
	const pass =
		!run.exitedEarly &&
		run.driverError === undefined &&
		run.importsFailed === 0 &&
		run.imported > 0 &&
		run.launched > 0 &&
		run.shells > 0 &&
		(!run.compactionRequired || run.parentCompactions > 0);
	const kb = (bytes: number): string => `${Math.round(bytes / 1024).toLocaleString("en-US")} KB`;
	const parts = [
		run.exitedEarly ? `Atomic exited early with ${run.exitCode}` : "Atomic ran to the end",
		`sessions imported ${run.imported} (failed ${run.importsFailed})`,
		`subagents launched ${run.launched}, finished ${run.finished}`,
		`shells ${run.shells}, searches ${run.searches}, broadcasts ${run.broadcasts}`,
		run.parentCompactions > 0 || !run.compactionRequired
			? `the main session compacted ${run.parentCompactions} times, subagents ${run.childCompactions} times`
			: "the main session never compacted, so the run doesn't show it releasing history: raise --children or --minutes, or lower --context-window",
		`main session requests ${kb(run.parentRequestBytes.last)} at the end, largest ${kb(run.parentRequestBytes.max)}`,
	];
	if (run.driverError !== undefined) parts.push(`driver stopped: ${run.driverError.split("\n")[0]}`);
	return { name: "run", title, pass, detail: parts.join("; ") };
}

function checkEngine(starts: readonly EngineStart[]): CheckResult {
	const title = "One engine process serves the whole run";
	const listed = starts
		.slice(0, 12)
		.map((start) => `${start.at.slice(11, 19)} pid ${start.pid}`)
		.join(", ");
	return {
		name: "engine",
		title,
		pass: starts.length === 1,
		detail: `${starts.length} engine process start${starts.length === 1 ? "" : "s"}${listed ? `: ${listed}` : ""}`,
	};
}

function checkNotices(notices: Evidence["notices"]): CheckResult {
	const title = "Every shell's completion notice reaches its subagent once, in order";
	if (notices === undefined) return { name: "D1", title, pass: false, detail: "the session store was not read" };
	if ("error" in notices)
		return { name: "D1", title, pass: false, detail: `could not read the session store: ${notices.error}` };
	const pass =
		notices.shells > 0 &&
		notices.missing === 0 &&
		notices.duplicates === 0 &&
		notices.unknown === 0 &&
		notices.inversions === 0 &&
		notices.acksWithoutIntent === 0;
	const latency = notices.latencyMs;
	return {
		name: "D1",
		title,
		pass,
		detail:
			`shells ${notices.shells} in ${notices.children} subagents (launches refused at the command limit ${notices.refused}), ` +
			`notices ${notices.noticesTaken}; missing ${notices.missing}, duplicates ${notices.duplicates}, ` +
			`for unknown shells ${notices.unknown}, out of order ${notices.inversions}, ` +
			`acks without intent ${notices.acksWithoutIntent}; allowed: still on the way at the end ${notices.inFlight}, ` +
			`subagent finished first ${notices.childFinishedFirst}; shell end to notice p50 ${seconds(latency.p50)}, ` +
			`p99 ${seconds(latency.p99)}, max ${seconds(latency.max)}`,
	};
}

function checkSteers(steer: SteerEvidence | undefined, bounds: Bounds): CheckResult {
	const title = "Steers typed during a tool call arrive once, in order, at the next tool boundary";
	if (steer === undefined) return { name: "D2", title, pass: false, detail: "the steer probe never ran" };
	const first = steer.firstSeenAfterToolResultMs;
	const inOrder = steer.order.length === 3 && steer.order.every((n, index) => n === index + 1);
	const pass =
		steer.resultAt !== null &&
		inOrder &&
		steer.duplicates === 0 &&
		first !== null &&
		first >= 0 &&
		first <= bounds.steerMs;
	return {
		name: "D2",
		title,
		pass,
		detail:
			`order [${steer.order.join(", ")}], duplicates ${steer.duplicates}, ` +
			(steer.resultAt === null
				? "the tool's result never arrived"
				: `STEER-1 first seen ${first ?? "never"} ms after the tool's result`) +
			` (bound ${bounds.steerMs} ms)`,
	};
}

function checkIntercom(intercom: IntercomEvidence | undefined): CheckResult {
	const title = "Intercom messages arrive, once each and in order";
	if (intercom === undefined) return { name: "D3", title, pass: false, detail: "no intercom counts were recorded" };
	const faults =
		intercom.parentDuplicates +
		intercom.parentOutOfOrder +
		intercom.childBroadcastDuplicates +
		intercom.childBroadcastOutOfOrder +
		intercom.broadcastsMissing +
		intercom.progressMissing;
	const pass = faults === 0 && intercom.broadcastsExpected > 0 && intercom.progressExpected > 0;
	return {
		name: "D3",
		title,
		pass,
		detail:
			`broadcasts sent ${intercom.broadcastsSent}, due at subagents ${intercom.broadcastsExpected}, ` +
			`missing ${intercom.broadcastsMissing}, duplicated ${intercom.childBroadcastDuplicates}, ` +
			`out of order ${intercom.childBroadcastOutOfOrder}; progress messages due at the main session ` +
			`${intercom.progressExpected}, missing ${intercom.progressMissing}, duplicated ${intercom.parentDuplicates}, ` +
			`out of order ${intercom.parentOutOfOrder}; allowed: sends reported not delivered ${intercom.progressNotDelivered}` +
			(intercom.missingSamples.length > 0 ? `; missing: ${intercom.missingSamples.join(", ")}` : ""),
	};
}

/** Least-squares slope of `y` over `x`; 0 for fewer than two distinct `x`. */
export function slope(points: readonly (readonly [number, number])[]): number {
	const n = points.length;
	if (n < 2) return 0;
	const meanX = points.reduce((sum, [x]) => sum + x, 0) / n;
	const meanY = points.reduce((sum, [, y]) => sum + y, 0) / n;
	const spread = points.reduce((sum, [x]) => sum + (x - meanX) ** 2, 0);
	if (spread === 0) return 0;
	return points.reduce((sum, [x, y]) => sum + (x - meanX) * (y - meanY), 0) / spread;
}

function checkHeap(samples: readonly HeapSample[], bounds: Bounds, subagents: number): CheckResult {
	const title = "The engine's memory does not grow with time or finished work";
	const points = samples
		.filter((sample) => sample.minute >= bounds.heapFromMinute)
		.map((sample) => [sample.minute, sample.heapUsedBytes / 1048576] as const);
	const minutes = new Set(points.map(([minute]) => minute)).size;
	if (minutes < 3)
		return {
			name: "D4",
			title,
			pass: false,
			detail: `heap samples after a full collection in only ${minutes} different minutes from minute ${bounds.heapFromMinute} on; 3 are needed`,
		};
	const growth = slope(points);
	const bound = heapBound(bounds, subagents);
	const shown = points.length <= 12 ? points : [...points.slice(0, 4), undefined, ...points.slice(-4)];
	const signed = (value: number): string => `${value >= 0 ? "+" : ""}${value.toFixed(1)}`;
	return {
		name: "D4",
		title,
		pass: growth <= bound,
		detail:
			`heap after a full collection ${shown.map((point) => (point === undefined ? "…" : `m${point[0]} ${point[1].toFixed(0)} MB`)).join(", ")}; ` +
			`growth ${signed(growth)} MB/min from minute ${bounds.heapFromMinute} ` +
			`(bound ${bound.toFixed(1)}: ${bounds.heapMbPerMinutePer100Subagents} per 100 subagents, and at least that for fewer)`,
	};
}

export interface ThreadShares {
	/** Samples of the engine process sampled most often. */
	readonly samples: number;
	/** Seconds between the second and the last of those samples. */
	readonly spanSeconds: number;
	/** The engine's own thread (`MAIN`), as a share of one core; undefined unless both ends measured it. */
	readonly main: number | undefined;
	/** The worker threads (named `Worker`, on Linux only), as a share of one core. */
	readonly workers: number | undefined;
	/** Every other thread, as a share of one core. */
	readonly others: number;
}

/**
 * The CPU of the engine's own thread and of its worker threads between the second and the last sample of the engine
 * process sampled most often.
 */
export function engineThreadShares(samples: readonly ThreadSample[]): ThreadShares {
	const perPid = new Map<number, ThreadSample[]>();
	for (const sample of samples) perPid.set(sample.pid, [...(perPid.get(sample.pid) ?? []), sample]);
	const engine = [...perPid.values()].reduce<ThreadSample[]>(
		(most, next) => (next.length > most.length ? next : most),
		[],
	);
	if (engine.length < 3)
		return { samples: engine.length, spanSeconds: 0, main: undefined, workers: undefined, others: 0 };
	const from = engine[1] as ThreadSample;
	const to = engine[engine.length - 1] as ThreadSample;
	const spanSeconds = to.atSeconds - from.atSeconds;
	const used = (name: string): number | undefined => {
		const start = from.cpuSeconds[name];
		const end = to.cpuSeconds[name];
		return start === undefined || end === undefined || spanSeconds <= 0 ? undefined : (end - start) / spanSeconds;
	};
	const total = (sample: ThreadSample): number =>
		Object.entries(sample.cpuSeconds).reduce((sum, [name, value]) => (name === "MAIN" ? sum : sum + value), 0);
	return {
		samples: engine.length,
		spanSeconds,
		main: used("MAIN"),
		workers: used("Worker"),
		others: spanSeconds > 0 ? (total(to) - total(from)) / spanSeconds : 0,
	};
}

function checkEngineThread(
	samples: readonly ThreadSample[],
	samplerError: string | undefined,
	searches: SearchEvidence | undefined,
	bounds: Bounds,
): CheckResult {
	const title = "History searches leave the engine's own thread mostly free in the built binary";
	const shares = engineThreadShares(samples);
	if (shares.samples < 3)
		return {
			name: "D5",
			title,
			pass: false,
			detail:
				`only ${shares.samples} engine thread samples; 3 are needed` +
				(samplerError === undefined ? "" : `: this platform's thread sampler failed: ${samplerError}`),
		};
	if (shares.main === undefined)
		return {
			name: "D5",
			title,
			pass: false,
			detail: `no measurement of the engine's own thread over ${shares.spanSeconds} s between its samples`,
		};
	const finished = searches?.finished ?? 0;
	return {
		name: "D5",
		title,
		pass: shares.main <= bounds.engineThreadShare && finished > 0,
		detail:
			`engine thread ${(100 * shares.main).toFixed(0)}% of a core (bound ${(100 * bounds.engineThreadShare).toFixed(0)}%), ` +
			(shares.workers === undefined
				? `other threads ${(100 * shares.others).toFixed(0)}%, `
				: `worker threads ${(100 * shares.workers).toFixed(0)}%, `) +
			`searches finished ${finished}, ` +
			`p50 per minute ${(searches?.p50PerMinuteMs ?? []).map((ms) => seconds(ms)).join(", ") || "none"}`,
	};
}

function seconds(ms: number | null): string {
	return ms === null ? "n/a" : `${(ms / 1000).toFixed(1)} s`;
}

/** The smallest shape of a stored session entry that D1 reads. */
export interface StoredEntry {
	readonly type?: string;
	readonly timestamp?: string;
	readonly customType?: string;
	readonly content?: unknown;
	readonly data?: { readonly completionId?: string };
	readonly message?: {
		readonly role?: string;
		readonly toolCallId?: string;
		readonly content?: unknown;
	};
}

interface ContentBlock {
	readonly type?: string;
	readonly id?: string;
	readonly name?: string;
	readonly text?: string;
	readonly arguments?: unknown;
}

/**
 * D1 from the session store. In each subagent session: the background shells it launched (`echo <marker> <key>
 * <seq>`), launches the command limit refused, its finish, and the task-completion notices it took. In the main
 * session: the notice intents and acknowledgements it recorded.
 *
 * A launched shell with no notice is missing, unless it was launched within {@link IN_FLIGHT_MS} of `runEndMs` (still
 * on the way) or its subagent finished first. Two notices for one shell are a duplicate; a notice for a shell no
 * subagent launched is unknown; a notice whose shell ended before an earlier notice's shell is out of order.
 */
export function countNotices(
	childSessions: readonly (readonly StoredEntry[])[],
	parentSession: readonly StoredEntry[],
	runEndMs: number,
	marker: string,
	finishedMarker: string,
): NoticeReport {
	const launchPattern = new RegExp(`echo ${marker} (s\\d+g\\d+) (\\d+)`);
	const donePattern = new RegExp(`${marker} (s\\d+g\\d+) (\\d+) (\\d{13})`, "g");
	const finishedPattern = new RegExp(`${finishedMarker} (s\\d+g\\d+)`);
	const launched = new Map<string, number | undefined>();
	const childFinished = new Set<string>();
	const refused = new Set<string>();
	const notices = new Map<string, { index: number; endMs: number; takenMs: number | undefined; id: string }[]>();
	for (const entries of childSessions) {
		const callIds = new Map<string, string>();
		entries.forEach((entry, index) => {
			const at = entry.timestamp ? Date.parse(entry.timestamp) : undefined;
			const message = entry.message;
			if (entry.type === "message" && message?.role === "assistant" && Array.isArray(message.content)) {
				for (const block of message.content as ContentBlock[]) {
					if (block.type === "toolCall" && block.name === "bash") {
						const match = launchPattern.exec(JSON.stringify(block.arguments ?? null));
						if (match) {
							const id = `${match[1]}:${match[2]}`;
							launched.set(id, at);
							if (block.id) callIds.set(block.id, id);
						}
					}
					if (block.type === "text" && typeof block.text === "string") {
						const finished = finishedPattern.exec(block.text);
						if (finished?.[1]) childFinished.add(finished[1]);
					}
				}
			}
			if (entry.type === "message" && message?.role === "toolResult" && message.toolCallId !== undefined) {
				const id = callIds.get(message.toolCallId);
				if (id !== undefined && JSON.stringify(message.content ?? null).includes("already running in this session"))
					refused.add(id);
			}
			if (entry.type === "custom_message" && entry.customType === "task-completion") {
				for (const match of JSON.stringify(entry.content ?? "").matchAll(donePattern)) {
					const key = match[1] as string;
					const list = notices.get(key) ?? [];
					list.push({ index, endMs: Number(match[3]), takenMs: at, id: `${key}:${match[2]}` });
					notices.set(key, list);
				}
			}
		});
	}
	for (const id of refused) launched.delete(id);
	const seen = new Map<string, number>();
	for (const list of notices.values()) for (const notice of list) seen.set(notice.id, (seen.get(notice.id) ?? 0) + 1);
	let missing = 0;
	let duplicates = 0;
	let inFlight = 0;
	let childFinishedFirst = 0;
	for (const [id, launchedAt] of launched) {
		const count = seen.get(id) ?? 0;
		if (count > 1) duplicates++;
		if (count > 0) continue;
		if (launchedAt !== undefined && runEndMs - launchedAt < IN_FLIGHT_MS) inFlight++;
		else if (childFinished.has(id.split(":")[0] as string)) childFinishedFirst++;
		else missing++;
	}
	const unknown = [...seen.keys()].filter((id) => !launched.has(id)).length;
	let inversions = 0;
	const latencies: number[] = [];
	for (const list of notices.values()) {
		list.sort((a, b) => a.index - b.index);
		let highest = 0;
		for (const notice of list) {
			if (notice.endMs < highest) inversions++;
			highest = Math.max(highest, notice.endMs);
			if (notice.takenMs !== undefined) latencies.push(notice.takenMs - notice.endMs);
		}
	}
	const intents = new Set<string>();
	const acks = new Set<string>();
	for (const entry of parentSession) {
		const id = entry.data?.completionId;
		if (entry.type !== "custom" || !id) continue;
		if (entry.customType === "task-completion-intent") intents.add(id);
		if (entry.customType === "task-completion-ack") acks.add(id);
	}
	latencies.sort((a, b) => a - b);
	const quantile = (q: number): number | null =>
		latencies.length === 0
			? null
			: (latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))] as number);
	return {
		children: childSessions.length,
		shells: launched.size,
		refused: refused.size,
		noticesTaken: [...seen.values()].reduce((sum, count) => sum + count, 0),
		missing,
		duplicates,
		inFlight,
		childFinishedFirst,
		unknown,
		inversions,
		intents: intents.size,
		acks: acks.size,
		intentsWithoutAck: [...intents].filter((id) => !acks.has(id)).length,
		acksWithoutIntent: [...acks].filter((id) => !intents.has(id)).length,
		latencyMs: { p50: quantile(0.5), p99: quantile(0.99), max: latencies.at(-1) ?? null },
	};
}

/** The job summary: one row per check, then how the run was set up. */
export function renderSummary(
	results: readonly CheckResult[],
	expected: ExpectedFailures,
	context: { readonly heading: string; readonly lines: readonly string[] },
): string {
	const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
	const verdict = (result: CheckResult): string => {
		switch (outcomeOf(result, expected)) {
			case "pass":
				return "✅ PASS";
			case "fail":
				return "❌ FAIL";
			case "expected failure":
				return `🟡 FAIL, expected: ${expected[result.name]}`;
			case "unexpected pass":
				return `❌ PASS, but expected to fail: remove ${result.name} from EXPECTED_FAILURES in checks.ts`;
		}
	};
	return [
		`## ${context.heading}: ${verdictOf(results, expected)}`,
		"",
		"| Check | What it checks | Verdict | Numbers |",
		"| --- | --- | --- | --- |",
		...results.map((r) => `| ${r.name} | ${cell(r.title)} | ${cell(verdict(r))} | ${cell(r.detail)} |`),
		"",
		...context.lines,
		"",
	].join("\n");
}
