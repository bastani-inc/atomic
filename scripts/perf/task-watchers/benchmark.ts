#!/usr/bin/env bun
/**
 * Task watcher benchmark (#7133): what idle sessions' task watchers cost while another session keeps the native task
 * supervisor busy, by the number of idle sessions.
 *
 *   bun run scripts/perf/task-watchers/benchmark.ts [--watchers 10,100,400] [--seconds 5] [--events-per-second 2000]
 *
 * For each count it opens that many sessions, each with one task watcher as a session's task host keeps, and none of
 * which has tasks. A busy session then admits tasks at a steady rate, which keeps the supervisor's bounded journal full
 * of events that are not the idle sessions'. Over the measured window it reports the drains the idle watchers ran,
 * the share of the main thread those drains and checks took, and the process's CPU time (all threads, the native wake
 * loops included), each with the busy session's own work measured alone first and taken away.
 */
import { randomUUID } from "node:crypto";
import * as native from "@bastani/atomic-natives";
import { AgentTaskHost } from "../../../packages/coding-agent/src/core/tasks/agent-adapter.js";

const USAGE = `Usage: bun run scripts/perf/task-watchers/benchmark.ts [options]

Measures what idle sessions' task watchers cost while another session keeps the native task supervisor busy.

Options:
  --watchers LIST            Idle sessions to open, one row each (default 10,100,400)
  --seconds N                Length of each measured window, in seconds (default 5)
  --events-per-second N      Tasks the busy session admits per second (default 2000)
  --help                     Show this help

See scripts/perf/task-watchers/README.md.`;
/** Ends the run with `message` and the usage, as a usage error (exit status 2). */
function usageError(message: string): never {
	process.stderr.write(`${message}\n\n${USAGE}\n`);
	process.exit(2);
}
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i++) {
	const name = process.argv[i]!;
	if (name === "--help" || name === "-h") {
		process.stdout.write(`${USAGE}\n`);
		process.exit(0);
	}
	if (!["--watchers", "--seconds", "--events-per-second"].includes(name)) usageError(`Unknown option ${name}.`);
	const value = process.argv[++i];
	if (value === undefined) usageError(`${name} needs a value.`);
	args.set(name.slice(2), value);
}
/** `text` as a whole number of at least 1, or a usage error naming `option`. */
function positive(option: string, text: string): number {
	const value = Number(text);
	if (!Number.isInteger(value) || value < 1) usageError(`${option} takes whole numbers of at least 1, not "${text}".`);
	return value;
}
const counts = (args.get("watchers") ?? "10,100,400").split(",").map((count) => positive("--watchers", count));
const seconds = positive("--seconds", args.get("seconds") ?? "5");
const eventsPerSecond = positive("--events-per-second", args.get("events-per-second") ?? "2000");
const agentIntent = { kind: "agent" as const, agent: "worker", task: "work" };
type NativeResult<T> = { ok: true; value: T } | { ok: false; error: native.TaskFailure };
const ok = <T>(result: NativeResult<T>): T => {
	if (!result.ok) throw new Error(JSON.stringify(result.error));
	return result.value;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Counts the drains and checks that run, and the main thread's time in them. */
const proto = native.TaskSupervisor.prototype as unknown as Record<string, (...rest: unknown[]) => unknown>;
const spent = { drains: 0, checks: 0, ms: 0 };
for (const [name, key] of [
	["drainOwnerTasks", "drains"],
	["ownerTasksChanged", "checks"],
] as const) {
	const original = proto[name];
	if (typeof original !== "function") continue;
	proto[name] = function (this: unknown, ...rest: unknown[]) {
		const start = performance.now();
		try {
			return original.apply(this, rest);
		} finally {
			spent.ms += performance.now() - start;
			spent[key]++;
		}
	};
}

/** One busy session with no watcher of its own, admitting tasks at `eventsPerSecond`. */
const busyActor = new native.TaskSupervisor();
const busyScope: native.OwnerScope = { kind: "session", sessionId: randomUUID() };
const busy = ok(busyActor.openTaskOwner(busyActor.bindHostSession(busyScope), busyScope));
let operation = 0;
async function measure(windowMs: number) {
	const before = { ...spent };
	const cpuBefore = process.cpuUsage();
	const started = performance.now();
	const end = started + windowMs;
	const perTick = Math.max(1, Math.round(eventsPerSecond / 100));
	while (performance.now() < end) {
		for (let index = 0; index < perTick; index++)
			ok(busyActor.startAgentTask(busy, agentIntent, `busy-${operation++}`));
		await sleep(10);
	}
	const wall = performance.now() - started;
	const cpu = process.cpuUsage(cpuBefore);
	return {
		wall,
		cpuMs: (cpu.user + cpu.system) / 1000,
		drains: spent.drains - before.drains,
		checks: spent.checks - before.checks,
		inCallsMs: spent.ms - before.ms,
	};
}

const baseline = await measure(seconds * 1000);
const rows: Record<string, number | string>[] = [];
for (const count of counts) {
	const hosts = Array.from(
		{ length: count },
		() => new AgentTaskHost({ scope: { kind: "session", sessionId: randomUUID() }, authorizeLaunch() {} }),
	);
	const subscriptions = hosts.map((host) => {
		const watched = host.watchOwnerTasks();
		if (!watched.ok) throw new Error("watch refused");
		return watched.value;
	});
	await sleep(500);
	const run = await measure(seconds * 1000);
	rows.push({
		"idle sessions": count,
		"drains/s": Math.round((run.drains / run.wall) * 1000),
		"checks/s": Math.round((run.checks / run.wall) * 1000),
		"main thread in drains and checks": `${((run.inCallsMs / run.wall) * 100).toFixed(1)}%`,
		"CPU over the busy session alone": `${(((run.cpuMs - baseline.cpuMs * (run.wall / baseline.wall)) / run.wall) * 100).toFixed(1)}% of a core`,
	});
	for (const subscription of subscriptions) subscription.dispose();
	for (const host of hosts) await host.close("session-close");
}
console.log(
	`busy session alone: ${((baseline.cpuMs / baseline.wall) * 100).toFixed(1)}% of a core, ${eventsPerSecond} events/s`,
);
console.table(rows);
process.exit(0);
