// Temporary measurement (scratch branch only): preloaded into every Node child process of a test run through
// NODE_OPTIONS by broker-lag-setup.ts. In an Intercom broker process it records each event-loop stall of 100 ms or
// more, with the label of the test that started the broker, to ATOMIC_BROKER_LAG_DIR. Elsewhere it does nothing.
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const directory = process.env.ATOMIC_BROKER_LAG_DIR;
const entry = process.argv.slice(1).find((argument) => /[\\/]broker[\\/]broker\.(ts|bundle\.mjs)$/.test(argument));
if (directory && entry) {
	const file = join(directory, `broker-${process.pid}.jsonl`);
	const write = (record) => {
		try {
			appendFileSync(file, `${JSON.stringify(record)}\n`);
		} catch {}
	};
	write({ type: "start", role: "broker", pid: process.pid, at: Date.now(), label: process.env.ATOMIC_BROKER_LAG_LABEL ?? "", entry });
	const tick = 20;
	let last = performance.now();
	let max = 0;
	let stalls = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		const late = now - last - tick;
		last = now;
		if (late > max) max = late;
		if (late >= 100) {
			stalls++;
			write({ type: "stall", role: "broker", pid: process.pid, at: Date.now(), ms: Math.round(late) });
		}
	}, tick);
	timer.unref();
	process.on("exit", () =>
		write({ type: "exit", role: "broker", pid: process.pid, at: Date.now(), maxMs: Math.round(max), stalls }),
	);
}
