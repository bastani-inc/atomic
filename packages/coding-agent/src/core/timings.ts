/**
 * Central timing instrumentation for startup profiling.
 * Enable with the app-specific timing environment variable (for Atomic, ATOMIC_TIMING=1).
 */

import { ENV_TIMING, getEnvValue } from "../config.js";
import { DiagnosticWriter } from "./diagnostic-writer.ts";

const ENABLED = getEnvValue(ENV_TIMING) === "1";
/**
 * The startup trace file (`ATOMIC_STARTUP_TRACE`), which keeps the timings too, with `ATOMIC_TIMING` off as well: an
 * engine child inherits the variable, and its timings land beside its host's while it prints none of its own.
 */
const TRACE_FILE = getEnvValue("ATOMIC_STARTUP_TRACE") || undefined;
let traceWriter: DiagnosticWriter | undefined;

/** Whether timings are taken: to print them, or to keep them in the startup trace. */
const ACTIVE = ENABLED || TRACE_FILE !== undefined;

/** Appends a timing to the startup trace, as one JSON line, when there is one. */
function traceTiming(namespace: string, label: string, ms: number): void {
	if (TRACE_FILE === undefined) return;
	if (traceWriter === undefined) {
		const writer = new DiagnosticWriter(() => {});
		process.once("exit", () => writer.flushSync());
		traceWriter = writer;
	}
	const line = {
		timing: label,
		namespace,
		ms,
		epochMs: performance.timeOrigin + performance.now(),
		pid: process.pid,
		ppid: process.ppid,
	};
	void traceWriter.append(TRACE_FILE, `${JSON.stringify(line)}\n`);
}

interface TimingNamespace {
	timings: Array<{ label: string; ms: number }>;
	/** Lines printed as they are, after the timings. */
	lines: string[];
	lastTime: number;
	resetTime: number;
}

export type TimingLabel = "main" | "extensions" | "resume";

const timingNamespaces = new Map<TimingLabel, TimingNamespace>();

export interface TimingSpan {
	label: string;
	start: number;
	namespace: TimingLabel;
}

export function isTimingEnabled(): boolean {
	return ENABLED;
}

function ensureNamespace(namespace: TimingLabel): TimingNamespace {
	let entry = timingNamespaces.get(namespace);
	if (!entry) {
		const now = Date.now();
		entry = { timings: [], lines: [], lastTime: now, resetTime: now };
		timingNamespaces.set(namespace, entry);
	}
	return entry;
}

export function resetTimings(namespace: TimingLabel = "main"): void {
	if (!ACTIVE) return;
	const now = Date.now();
	timingNamespaces.set(namespace, { timings: [], lines: [], lastTime: now, resetTime: now });
}

export function time(label: string, namespace: TimingLabel = "main"): void {
	if (!ACTIVE) return;
	const now = Date.now();
	const timingNamespace = ensureNamespace(namespace);
	timingNamespace.timings.push({ label, ms: now - timingNamespace.lastTime });
	traceTiming(namespace, label, now - timingNamespace.lastTime);
	timingNamespace.lastTime = now;
}

export function startTimingSpan(label: string, namespace: TimingLabel = "main"): TimingSpan | null {
	if (!ACTIVE) return null;
	return { label, start: Date.now(), namespace };
}

export function endTimingSpan(span: TimingSpan | null): void {
	if (!ACTIVE || !span) return;
	const now = Date.now();
	const timingNamespace = ensureNamespace(span.namespace);
	timingNamespace.timings.push({ label: span.label, ms: now - span.start });
	traceTiming(span.namespace, span.label, now - span.start);
	timingNamespace.lastTime = now;
}

export function recordTiming(label: string, ms: number, namespace: TimingLabel = "main"): void {
	if (!ACTIVE) return;
	const timingNamespace = ensureNamespace(namespace);
	timingNamespace.timings.push({ label, ms });
	traceTiming(namespace, label, ms);
}

/** Records lines that are already formatted, such as where a resume's time went. */
export function recordTimingLines(lines: readonly string[], namespace: TimingLabel): void {
	if (!ENABLED) return;
	ensureNamespace(namespace).lines.push(...lines);
}

export function recordTimeSinceReset(label: string, namespace: TimingLabel = "main"): void {
	if (!ACTIVE) return;
	const timingNamespace = ensureNamespace(namespace);
	timingNamespace.timings.push({ label, ms: Date.now() - timingNamespace.resetTime });
}

function printTimingGroup(title: string, namespace: TimingNamespace): void {
	const printableTimings = namespace.timings.filter((timing) => timing.ms >= 0);
	if (printableTimings.length === 0 && namespace.lines.length === 0) return;
	console.error(`\n--- ${title} ---`);
	for (const t of printableTimings) {
		console.error(`  ${t.label}: ${t.ms}ms`);
	}
	for (const line of namespace.lines) console.error(`  ${line}`);
	if (printableTimings.length > 0) console.error(`  TOTAL initialization time: ${Date.now() - namespace.resetTime}ms`);
	console.error(`${"-".repeat(title.length + 8)}\n`);
}

export function printTimings(): void {
	if (!ENABLED) return;
	for (const [namespace, timingNamespace] of timingNamespaces) {
		printTimingGroup(`Startup Timings: ${namespace}`, timingNamespace);
	}
}

/** Runs `action`, timed as the step `label` of `namespace` when timing is enabled. */
export async function timeStep<T>(label: string, namespace: TimingLabel, action: () => Promise<T>): Promise<T> {
	const span = startTimingSpan(label, namespace);
	try {
		return await action();
	} finally {
		endTimingSpan(span);
	}
}
