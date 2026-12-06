// Loaded by every Atomic process of a delivery smoke run as a global extension. Once a minute it appends a JSON line
// to SMOKE_PROBE_FILE with the process's event-loop delay and memory; in the engine it first runs a full garbage
// collection, so `afterGc.heapUsed` is the memory the engine still holds.
import { appendFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";

export default function () {
	const file = process.env.SMOKE_PROBE_FILE;
	if (!file || globalThis.__deliverySmokeProbe) return;
	globalThis.__deliverySmokeProbe = true;
	const role = process.argv.some((arg) => arg.includes("internal-engine")) ? "engine" : "host";
	const histogram = monitorEventLoopDelay({ resolution: 10 });
	histogram.enable();
	const ms = (ns) => Math.round((ns / 1e6) * 10) / 10;
	let minute = 0;
	setInterval(() => {
		minute++;
		const record = {
			t: Date.now(),
			pid: process.pid,
			role,
			minute,
			loopP99Ms: ms(histogram.percentile(99)),
			loopMaxMs: ms(histogram.max),
			rss: process.memoryUsage().rss,
		};
		histogram.reset();
		if (role === "engine" && typeof globalThis.Bun?.gc === "function") {
			const started = Date.now();
			globalThis.Bun.gc(true);
			record.afterGc = { heapUsed: process.memoryUsage().heapUsed };
			record.gcMs = Date.now() - started;
		}
		appendFileSync(file, `${JSON.stringify(record)}\n`);
	}, 60_000).unref();
}
