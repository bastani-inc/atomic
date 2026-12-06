// Temporary measurement (scratch branch only). Every Node child of this test process loads broker-lag-probe.mjs, which
// records the event-loop stalls of Intercom brokers. This file records the test process's own stalls and each test's
// start, end and result, all under .ci-diagnostics/broker-lag/, so a failure can be matched with the stalls around it.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, beforeEach, onTestFinished } from "vitest";

const directory = join(import.meta.dirname, "../../.ci-diagnostics/broker-lag");
mkdirSync(directory, { recursive: true });
const probe = pathToFileURL(join(import.meta.dirname, "broker-lag-probe.mjs")).href;
if (!(process.env.NODE_OPTIONS ?? "").includes("broker-lag-probe")) {
	process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import=${probe}`.trim();
}
process.env.ATOMIC_BROKER_LAG_DIR = directory;
const log = join(directory, `tests-${process.pid}.jsonl`);
const write = (record: Record<string, unknown>) => {
	try {
		appendFileSync(log, `${JSON.stringify(record)}\n`);
	} catch {}
};

const tick = 20;
let last = performance.now();
const timer = setInterval(() => {
	const now = performance.now();
	const late = now - last - tick;
	last = now;
	if (late >= 100) write({ type: "stall", role: "test", pid: process.pid, at: Date.now(), ms: Math.round(late) });
}, tick);
timer.unref();

// biome-ignore lint/correctness/noEmptyPattern: vitest passes the suite second and wants a pattern first
beforeAll(({}, suite) => {
	process.env.ATOMIC_BROKER_LAG_LABEL = `${suite.file?.filepath ?? suite.name}::(beforeAll)`;
});
beforeEach((context) => {
	const file = context.task.file?.filepath ?? "";
	process.env.ATOMIC_BROKER_LAG_LABEL = `${file}::${context.task.name}`;
	const start = Date.now();
	onTestFinished(({ task }) => {
		write({ type: "test", pid: process.pid, file, test: task.name, start, end: Date.now(), state: task.result?.state });
	});
});
