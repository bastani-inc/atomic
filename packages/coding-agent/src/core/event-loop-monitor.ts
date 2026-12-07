import { appendFileSync, mkdirSync } from "node:fs";
import type { Profiler, Session } from "node:inspector";
import { dirname, join, resolve } from "node:path";
import { type IntervalHistogram, monitorEventLoopDelay } from "node:perf_hooks";
import { getAgentDir, isBunRuntime } from "../config.js";
import { createModuleRequire } from "../utils/module-require.js";
import { DiagnosticWriter } from "./diagnostic-writer.ts";

export const EVENT_LOOP_BLOCK_MS_ENV = "ATOMIC_EVENT_LOOP_BLOCK_MS";
export const EVENT_LOOP_BLOCK_LOG_ENV = "ATOMIC_EVENT_LOOP_BLOCK_LOG";
export const EVENT_LOOP_BLOCK_STACKS_ENV = "ATOMIC_EVENT_LOOP_BLOCK_STACKS";
/**
 * Set to `1`, with stacks on, the log also gets a `profile` record for every few seconds of the thread's time: where all
 * of its samples were, not only those of stalls, so work made of many short tasks shows too (#7111).
 */
export const EVENT_LOOP_PROFILE_SUMMARY_ENV = "ATOMIC_EVENT_LOOP_PROFILE_SUMMARY";
export const EVENT_LOOP_BLOCK_LOG_NAME = "event-loop-blocks.jsonl";

export type EventLoopProcessRole = "host" | "engine";

export type EventLoopStackSource = "debugger" | "profiler" | "unavailable" | "disabled";

export interface EventLoopBlockStack {
	readonly count: number;
	readonly frames: readonly string[];
}

export interface EventLoopHotFrame {
	readonly count: number;
	readonly frame: string;
}

export type EventLoopPhase = "startup" | "session" | "shutdown";

export interface EventLoopDelaySummary {
	readonly durationMs: number;
	readonly ticks: number;
	readonly p50Ms: number;
	readonly p99Ms: number;
	readonly maxMs: number;
}

interface RecordBase {
	readonly at: string;
	readonly role: EventLoopProcessRole;
	readonly pid: number;
}

export type EventLoopRecord =
	| (RecordBase & {
			readonly type: "start";
			readonly runtime: "node" | "bun";
			readonly thresholdMs: number;
			readonly stacks: EventLoopStackSource;
	  })
	| (RecordBase & {
			readonly type: "block";
			readonly durationMs: number;
			readonly thresholdMs: number;
			readonly samples: number;
			readonly hotFrames: readonly EventLoopHotFrame[];
			readonly stacks: readonly EventLoopBlockStack[];
	  })
	| (RecordBase & { readonly type: "delay"; readonly phase: EventLoopPhase } & EventLoopDelaySummary)
	| (RecordBase & {
			readonly type: "profile";
			/** The time the profile covers, from its first sample's start to its last's. */
			readonly durationMs: number;
			readonly samples: number;
			/** Samples of the thread waiting for work. */
			readonly idleSamples: number;
			/** The frames samples were in, most first; a built-in function also names the frame that called it. */
			readonly selfFrames: readonly EventLoopHotFrame[];
			/** The frames samples were in or under, each counted once a sample, most first. */
			readonly totalFrames: readonly EventLoopHotFrame[];
	  });

const HEARTBEAT_MS = 20;
const STACK_END_FRAMES = 12;
const MAX_BLOCK_STACKS = 3;
const MAX_HOT_FRAMES = 10;
const MAX_PROFILE_FRAMES = 40;
const PROFILE_SAMPLING_INTERVAL_US = 2_000;
const PROFILE_WINDOW_MS = 5_000;
const DELAY_RESOLUTION_MS = 10;

export function eventLoopBlockThresholdMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
	const raw = env[EVENT_LOOP_BLOCK_MS_ENV]?.trim();
	if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
	const thresholdMs = Number(raw);
	return thresholdMs > 0 && Number.isSafeInteger(thresholdMs) ? thresholdMs : undefined;
}

export function eventLoopBlockLogPath(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
	const named = env[EVENT_LOOP_BLOCK_LOG_ENV]?.trim();
	return named ? resolve(cwd, named) : join(getAgentDir(), EVENT_LOOP_BLOCK_LOG_NAME);
}

const roundMs = (ms: number) => Math.round(ms * 10) / 10;

export function formatStackFrame(functionName: string, url: string, lineNumber: number, columnNumber: number): string {
	const name = functionName || "(anonymous)";
	return url ? `${name} (${url}:${lineNumber + 1}:${columnNumber + 1})` : name;
}

export function trimStack(frames: readonly string[]): string[] {
	if (frames.length <= STACK_END_FRAMES * 2) return [...frames];
	const omitted = frames.length - STACK_END_FRAMES * 2;
	return [...frames.slice(0, STACK_END_FRAMES), `… ${omitted} frames …`, ...frames.slice(-STACK_END_FRAMES)];
}

export function summarizeStacks(samples: readonly (readonly string[])[]): EventLoopBlockStack[] {
	const counts = new Map<string, EventLoopBlockStack>();
	for (const frames of samples) {
		const key = frames.join("\n");
		counts.set(key, { count: (counts.get(key)?.count ?? 0) + 1, frames });
	}
	return [...counts.values()].sort((left, right) => right.count - left.count).slice(0, MAX_BLOCK_STACKS);
}

// CPU-profile frames already name the function's definition, not the sampled instruction's location.
const definitionLocatedStacks = new WeakSet<readonly string[]>();

export function hotFrames(samples: readonly (readonly string[])[]): EventLoopHotFrame[] {
	const frames = new Map<string, { frame: string; count: number; depth: number }>();
	for (const stack of samples) {
		const counted = new Set<string>();
		for (const [depth, frame] of stack.entries()) {
			if (frame.startsWith("… ")) continue;
			const key =
				definitionLocatedStacks.has(stack) || frame.startsWith("(anonymous)")
					? frame
					: frame.replace(/:\d+:\d+\)$/, ")");
			if (counted.has(key)) continue;
			counted.add(key);
			const seen = frames.get(key);
			frames.set(key, {
				frame: seen?.frame ?? frame,
				count: (seen?.count ?? 0) + 1,
				depth: (seen?.depth ?? 0) + depth,
			});
		}
	}
	return [...frames.values()]
		.sort((left, right) => right.count - left.count || left.depth / left.count - right.depth / right.count)
		.slice(0, MAX_HOT_FRAMES)
		.map(({ frame, count }) => ({ count, frame }));
}

export function profileStacksBetween(profile: Profiler.Profile, fromUs: number, untilUs: number): string[][] {
	const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
	const parents = new Map<number, number>();
	for (const node of profile.nodes) for (const child of node.children ?? []) parents.set(child, node.id);
	const stacks: string[][] = [];
	const samples = profile.samples ?? [];
	let at = profile.startTime;
	for (let index = 0; index < samples.length; index++) {
		at += profile.timeDeltas?.[index] ?? 0;
		if (at < fromUs || at > untilUs) continue;
		const frames: string[] = [];
		for (let id: number | undefined = samples[index]; id !== undefined; id = parents.get(id)) {
			const node = nodes.get(id);
			if (node === undefined || parents.get(id) === undefined) break;
			const { functionName, url, lineNumber, columnNumber } = node.callFrame;
			frames.push(formatStackFrame(functionName, url, lineNumber, columnNumber));
		}
		const stack = trimStack(frames);
		definitionLocatedStacks.add(stack);
		stacks.push(stack);
	}
	return stacks;
}

/**
 * Where `profile`'s samples were: the frame each was in (`selfFrames`), and every frame each was in or under
 * (`totalFrames`), the `limit` most sampled of each. A built-in function, which has no source location, names the
 * nearest caller that has one. Idle samples count apart.
 */
export function profileFrames(
	profile: Profiler.Profile,
	limit = MAX_PROFILE_FRAMES,
): {
	readonly samples: number;
	readonly idleSamples: number;
	readonly selfFrames: EventLoopHotFrame[];
	readonly totalFrames: EventLoopHotFrame[];
} {
	const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
	const parents = new Map<number, number>();
	for (const node of profile.nodes) for (const child of node.children ?? []) parents.set(child, node.id);
	const frameOf = (id: number) => {
		const { functionName, url, lineNumber, columnNumber } = nodes.get(id)!.callFrame;
		return formatStackFrame(functionName, url, lineNumber, columnNumber);
	};
	const selfKeys = new Map<number, string>();
	const selfKeyOf = (id: number) => {
		let key = selfKeys.get(id);
		if (key !== undefined) return key;
		key = frameOf(id);
		if (nodes.get(id)!.callFrame.url === "") {
			for (let up = parents.get(id); up !== undefined && parents.get(up) !== undefined; up = parents.get(up))
				if (nodes.get(up)!.callFrame.url !== "") {
					key = `${key} < ${frameOf(up)}`;
					break;
				}
		}
		selfKeys.set(id, key);
		return key;
	};
	const self = new Map<string, number>();
	const total = new Map<string, number>();
	let idleSamples = 0;
	const samples = profile.samples ?? [];
	for (const id of samples) {
		const node = nodes.get(id);
		if (node === undefined) continue;
		if (node.callFrame.functionName === "(idle)") {
			idleSamples++;
			continue;
		}
		const key = selfKeyOf(id);
		self.set(key, (self.get(key) ?? 0) + 1);
		const seen = new Set<string>();
		for (let at: number | undefined = id; at !== undefined && parents.get(at) !== undefined; at = parents.get(at)) {
			const frame = frameOf(at);
			if (seen.has(frame)) continue;
			seen.add(frame);
			total.set(frame, (total.get(frame) ?? 0) + 1);
		}
	}
	const top = (counts: Map<string, number>) =>
		[...counts]
			.sort((left, right) => right[1] - left[1])
			.slice(0, limit)
			.map(([frame, count]) => ({ count, frame }));
	return { samples: samples.length, idleSamples, selfFrames: top(self), totalFrames: top(total) };
}

interface StackSampler {
	readonly source: EventLoopStackSource;
	readonly ready?: Promise<void>;
	stacksOf(sinceUs: number, untilUs: number): Promise<readonly (readonly string[])[]>;
	beat(nowUs: number): void;
	exit(): void;
}

class ProfileSampler implements StackSampler {
	readonly source = "profiler";
	/** When the current profile was asked to start, by the epoch clock: just before, and once the request returned. */
	private profileStartedEpochUs = 0;
	private profileStartReturnedEpochUs = 0;
	private observedUs: number;
	private queue: Promise<void> = Promise.resolve();
	private collectionScheduled = false;
	private completed: { readonly profile: Profiler.Profile; readonly epochOffsetUs: number }[] = [];
	private readonly requests: {
		readonly sinceUs: number;
		readonly untilUs: number;
		readonly settle: (stacks: readonly (readonly string[])[]) => void;
	}[] = [];

	private readonly session: Session;
	private readonly onProfile: ((profile: Profiler.Profile) => void) | undefined;

	constructor(session: Session, nowUs: number, onProfile?: (profile: Profiler.Profile) => void) {
		this.session = session;
		this.onProfile = onProfile;
		this.observedUs = nowUs;
		session.post("Profiler.enable");
		session.post("Profiler.setSamplingInterval", { interval: PROFILE_SAMPLING_INTERVAL_US });
		this.restart();
	}

	beat(nowUs: number): void {
		this.observedUs = nowUs;
		if (!this.collectionScheduled && this.requests.length === 0) this.releaseObservedProfiles();
		if (nowUs - this.profileStartedEpochUs >= PROFILE_WINDOW_MS * 1000) this.scheduleCollection();
	}

	stacksOf(sinceUs: number, untilUs: number): Promise<readonly (readonly string[])[]> {
		return new Promise((settle) => {
			this.requests.push({ sinceUs, untilUs, settle });
			this.scheduleCollection();
		});
	}

	exit(): void {
		// Node can tear down tracing while V8's sampler is still streaming into it (#6787).
		// Disconnect synchronously to stop the sampler without serializing its final profile.
		if (!isBunRuntime) this.session.disconnect();
	}

	private scheduleCollection(): void {
		if (this.collectionScheduled) return;
		this.collectionScheduled = true;
		this.queue = this.queue.then(async () => {
			// Requests arriving after this stop may need samples from the newly started profile.
			const batch = this.requests.splice(0);
			const profileStartedEpochUs = this.profileStartedEpochUs;
			const profileStartReturnedEpochUs = this.profileStartReturnedEpochUs;
			const profile = await this.stop();
			if (profile !== undefined) {
				const epochOffsetUs = isBunRuntime
					? 0
					: profileEpochOffsetUs(
							profile.startTime,
							profileStartedEpochUs,
							profileStartReturnedEpochUs,
							hrtimeEpochOffsetUs(),
						);
				this.completed.push({ profile, epochOffsetUs });
				try {
					this.onProfile?.(profile);
				} catch {}
			}
			for (const request of batch) {
				request.settle(
					this.completed.flatMap(({ profile, epochOffsetUs }) =>
						profileStacksBetween(profile, request.sinceUs - epochOffsetUs, request.untilUs - epochOffsetUs),
					),
				);
			}
			this.releaseObservedProfiles();
			this.collectionScheduled = false;
			if (this.requests.length > 0) this.scheduleCollection();
		});
	}

	private releaseObservedProfiles(): void {
		// A phase can end before the next timer discovers a later stall in the same task. Keep that unread tail,
		// including a rotation's tail, until every window through the last observed heartbeat has been served.
		const nextWindowUs = this.requests[0]?.sinceUs ?? this.observedUs + HEARTBEAT_MS * 1000;
		this.completed = this.completed.filter(
			({ profile, epochOffsetUs }) => profile.endTime + epochOffsetUs >= nextWindowUs,
		);
	}

	private restart(): void {
		this.profileStartedEpochUs = epochUs();
		this.session.post("Profiler.start");
		this.profileStartReturnedEpochUs = epochUs();
	}

	private stop(): Promise<Profiler.Profile | undefined> {
		if (isBunRuntime) {
			// Bun's optional callback is deferred even though post returns its result synchronously.
			const stopProfile = this.session.post as unknown as (method: "Profiler.stop") => {
				readonly profile: Profiler.Profile;
			};
			let profile: Profiler.Profile | undefined;
			try {
				profile = stopProfile.call(this.session, "Profiler.stop").profile;
			} catch {}
			this.restart();
			return Promise.resolve(profile);
		}
		return new Promise((settle) =>
			this.session.post("Profiler.stop", (error, result) => {
				// Resume collection before another user microtask can run between stop and result processing.
				this.restart();
				settle(error ? undefined : result.profile);
			}),
		);
	}
}

const noStacks: StackSampler = {
	source: "unavailable",
	stacksOf: () => Promise.resolve([]),
	beat: () => {},
	exit: () => {},
};

const delayOnly: StackSampler = { ...noStacks, source: "disabled" };

function createSampler(nowUs: number, onProfile?: (profile: Profiler.Profile) => void): StackSampler {
	try {
		const { Session: InspectorSession } = createModuleRequire(import.meta.url)("node:inspector") as {
			Session: typeof Session;
		};
		const session = new InspectorSession();
		session.connect();
		return new ProfileSampler(session, nowUs, onProfile);
	} catch {
		return noStacks;
	}
}

const epochUs = () => Math.round((performance.timeOrigin + performance.now()) * 1000);

/** How far apart, in ns, the monotonic clock's reads around one epoch read may be for the pair to count as read together. */
const CLOCK_PAIR_MAX_NS = 100_000n;

/**
 * The epoch clock less the monotonic clock process.hrtime reads, in µs, from an epoch read between two monotonic
 * reads at most `CLOCK_PAIR_MAX_NS` apart; `undefined` when no attempt read them that close, as a paused thread can.
 */
function hrtimeEpochOffsetUs(): number | undefined {
	for (let attempt = 0; attempt < 5; attempt++) {
		const before = process.hrtime.bigint();
		const epoch = epochUs();
		const after = process.hrtime.bigint();
		if (after - before <= CLOCK_PAIR_MAX_NS) return epoch - Number((before + after) / 2_000n);
	}
	return undefined;
}

/**
 * How far, in µs, a profile's start mapped through the monotonic clock may land outside the span from the epoch read
 * before `Profiler.start` to the one after it returned, for the monotonic mapping still to be chosen.
 */
const CLOCK_AGREEMENT_US = 1_000;

/**
 * How far a Node CPU profile's timestamps are behind the epoch clock. V8 stamps a profile with a monotonic clock that on
 * Linux and Windows is normally the one process.hrtime reads. When the profile's start, mapped through
 * `hrtimeOffsetUs`, falls in the span from the epoch read just before `Profiler.start` to the one once it returned
 * (give or take `CLOCK_AGREEMENT_US`), the profile is mapped through that clock: exactly, when the two really are one
 * clock, however late in that span V8 read its clock. A different or coarser clock that lands in that span by chance is
 * off by at most the span. Otherwise the profile is aligned to the epoch read just before `Profiler.start`: on macOS,
 * where the two clocks drift apart by the time the machine slept (#6583), and wherever `hrtimeOffsetUs` could not be
 * read with the two clocks close together. That alignment moves every sample later by however late V8 read its clock,
 * which on a busy machine can make a stall's report take in samples of what ran after it.
 */
export function profileEpochOffsetUs(
	startTimeUs: number,
	startRequestedEpochUs: number,
	startReturnedEpochUs: number,
	hrtimeOffsetUs: number | undefined,
): number {
	if (hrtimeOffsetUs === undefined) return startRequestedEpochUs - startTimeUs;
	const startedEpochUs = startTimeUs + hrtimeOffsetUs;
	if (
		startedEpochUs >= startRequestedEpochUs - CLOCK_AGREEMENT_US &&
		startedEpochUs <= startReturnedEpochUs + CLOCK_AGREEMENT_US
	)
		return hrtimeOffsetUs;
	return startRequestedEpochUs - startTimeUs;
}

const PHASES: readonly EventLoopPhase[] = ["startup", "session", "shutdown"];

function startDelayHistogram(): IntervalHistogram {
	const histogram = monitorEventLoopDelay({ resolution: DELAY_RESOLUTION_MS });
	histogram.enable();
	return histogram;
}

class EventLoopMonitor {
	private histogram: IntervalHistogram;
	private readonly writer = new DiagnosticWriter(() => {});
	private readonly sampler: StackSampler;
	private lastBeatUs: number;
	private phase: EventLoopPhase = "startup";
	private phaseStartedUs: number;
	private maxBeatDelayMs = 0;

	private readonly role: EventLoopProcessRole;
	private readonly thresholdMs: number;
	private readonly logPath: string;

	constructor(
		role: EventLoopProcessRole,
		thresholdMs: number,
		logPath: string,
		collectStacks: boolean,
		profileSummary = false,
	) {
		this.role = role;
		this.thresholdMs = thresholdMs;
		this.logPath = logPath;
		this.lastBeatUs = epochUs();
		this.phaseStartedUs = this.lastBeatUs;
		this.histogram = startDelayHistogram();
		this.sampler = collectStacks
			? createSampler(
					this.lastBeatUs,
					profileSummary ? (profile) => this.write(this.profileRecord(profile)) : undefined,
				)
			: delayOnly;
		this.sampler.beat(this.lastBeatUs);
		setInterval(() => this.beat(), HEARTBEAT_MS).unref();
		process.once("exit", () => {
			const lateMs = (epochUs() - this.lastBeatUs) / 1000 - HEARTBEAT_MS;
			this.sampler.exit();
			if (lateMs >= this.thresholdMs) this.writeAtQuit(this.blockRecord(this.lastBeatUs, lateMs, []));
			this.writeAtQuit(this.delayRecord(lateMs));
		});
		this.write({
			type: "start",
			at: new Date(this.lastBeatUs / 1000).toISOString(),
			role,
			pid: process.pid,
			runtime: isBunRuntime ? "bun" : "node",
			thresholdMs,
			stacks: this.sampler.source,
		});
	}

	whenReady(): Promise<void> {
		return this.sampler.ready ?? Promise.resolve();
	}

	enter(next: EventLoopPhase): void {
		if (PHASES.indexOf(next) <= PHASES.indexOf(this.phase)) return;
		const lateMs = this.beat();
		const ended = this.delayRecord(lateMs);
		if (next === "shutdown") this.writeAtQuit(ended);
		else this.write(ended);
		this.histogram.disable();
		this.histogram = startDelayHistogram();
		this.maxBeatDelayMs = 0;
		this.phase = next;
		this.phaseStartedUs = epochUs();
	}

	private beat(): number {
		const nowUs = epochUs();
		const sinceUs = this.lastBeatUs;
		this.lastBeatUs = nowUs;
		const durationMs = (nowUs - sinceUs) / 1000 - HEARTBEAT_MS;
		this.maxBeatDelayMs = Math.max(this.maxBeatDelayMs, durationMs);
		if (durationMs >= this.thresholdMs) {
			void this.sampler
				.stacksOf(sinceUs + HEARTBEAT_MS * 1000, nowUs)
				.then((samples) => this.write(this.blockRecord(sinceUs, durationMs, samples)));
		}
		this.sampler.beat(nowUs);
		return durationMs;
	}

	private blockRecord(sinceUs: number, durationMs: number, samples: readonly (readonly string[])[]): EventLoopRecord {
		return {
			type: "block",
			at: new Date(sinceUs / 1000 + HEARTBEAT_MS).toISOString(),
			role: this.role,
			pid: process.pid,
			durationMs: roundMs(durationMs),
			thresholdMs: this.thresholdMs,
			samples: samples.length,
			hotFrames: hotFrames(samples),
			stacks: summarizeStacks(samples),
		};
	}

	private profileRecord(profile: Profiler.Profile): EventLoopRecord {
		return {
			type: "profile",
			at: new Date().toISOString(),
			role: this.role,
			pid: process.pid,
			durationMs: roundMs((profile.endTime - profile.startTime) / 1000),
			...profileFrames(profile),
		};
	}

	private delayRecord(lateMs = 0): EventLoopRecord {
		const lagMs = (nanoseconds: number) =>
			roundMs(Math.max(0, nanoseconds / 1e6 - (isBunRuntime ? 0 : DELAY_RESOLUTION_MS)));
		const ticks = this.histogram.count;
		return {
			type: "delay",
			at: new Date(this.phaseStartedUs / 1000).toISOString(),
			role: this.role,
			pid: process.pid,
			phase: this.phase,
			durationMs: roundMs((epochUs() - this.phaseStartedUs) / 1000),
			ticks,
			p50Ms: ticks === 0 ? 0 : lagMs(this.histogram.percentile(50)),
			p99Ms: ticks === 0 ? 0 : lagMs(this.histogram.percentile(99)),
			maxMs: Math.max(ticks === 0 ? 0 : lagMs(this.histogram.max), roundMs(this.maxBeatDelayMs), roundMs(lateMs)),
		};
	}

	private write(record: EventLoopRecord): void {
		void this.writer.append(this.logPath, `${JSON.stringify(record)}\n`);
	}

	private writeAtQuit(record: EventLoopRecord): void {
		this.writer.flushSync();
		try {
			appendFileSync(this.logPath, `${JSON.stringify(record)}\n`);
		} catch {}
	}
}

let monitor: EventLoopMonitor | undefined;

export function startEventLoopMonitor(role: EventLoopProcessRole, env: NodeJS.ProcessEnv = process.env): boolean {
	if (monitor !== undefined) return true;
	const thresholdMs = eventLoopBlockThresholdMs(env);
	if (thresholdMs === undefined) return false;
	const logPath = eventLoopBlockLogPath(env);
	try {
		mkdirSync(dirname(logPath), { recursive: true });
		appendFileSync(logPath, "");
	} catch (error) {
		console.warn(
			`The event-loop block log ${logPath} cannot be written, so blocks are not recorded: ${String(error)}`,
		);
		return false;
	}
	if (env[EVENT_LOOP_BLOCK_LOG_ENV]?.trim()) env[EVENT_LOOP_BLOCK_LOG_ENV] = logPath;
	const collectStacks = env[EVENT_LOOP_BLOCK_STACKS_ENV]?.trim() !== "0";
	const profileSummary = env[EVENT_LOOP_PROFILE_SUMMARY_ENV]?.trim() === "1";
	monitor = new EventLoopMonitor(role, thresholdMs, logPath, collectStacks, profileSummary);
	return true;
}

/** Finish opt-in diagnostic setup before the CLI exposes its interactive input surface. */
export function waitForEventLoopMonitorReady(): Promise<void> {
	return monitor?.whenReady() ?? Promise.resolve();
}

export function markEventLoopStartupComplete(): void {
	monitor?.enter("session");
}

export function markEventLoopShutdown(): void {
	monitor?.enter("shutdown");
}
