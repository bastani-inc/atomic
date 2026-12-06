// Temporary measurement (scratch branch only): preloaded into every Node child process of a test run through
// NODE_OPTIONS by broker-lag-setup.ts. In an Intercom broker process it records each event-loop stall of 100 ms or
// more, and each synchronous file, SQLite or child-process call of 50 ms or more, with the label of the test that
// started the broker, to ATOMIC_BROKER_LAG_DIR. Elsewhere it does nothing.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const directory = process.env.ATOMIC_BROKER_LAG_DIR;
const entry = process.argv.slice(1).find((argument) => /[\\/]broker[\\/]broker\.(ts|bundle\.mjs)$/.test(argument));
if (directory && entry) {
	const fs = require("node:fs");
	const append = fs.appendFileSync;
	const file = join(directory, `broker-${process.pid}.jsonl`);
	const write = (record) => {
		try {
			append(file, `${JSON.stringify(record)}\n`);
		} catch {}
	};
	write({ type: "start", role: "broker", pid: process.pid, at: Date.now(), label: process.env.ATOMIC_BROKER_LAG_LABEL ?? "", entry });

	const SLOW_CALL_MS = Number(process.env.ATOMIC_BROKER_LAG_SLOW_CALL_MS ?? 50);
	let depth = 0;
	const timed = (owner, key, describe) => {
		const original = owner?.[key];
		if (typeof original !== "function") return;
		const wrapper = function (...args) {
			if (depth > 0) return original.apply(this, args);
			depth++;
			const start = performance.now();
			try {
				return original.apply(this, args);
			} finally {
				depth--;
				const ms = performance.now() - start;
				if (ms >= SLOW_CALL_MS) {
					let what = "";
					try {
						what = describe(this, args);
					} catch {}
					write({ type: "sync", pid: process.pid, at: Date.now(), ms: Math.round(ms), call: key, what });
				}
			}
		};
		Object.assign(wrapper, original);
		owner[key] = wrapper;
	};
	const pathOf = (_self, args) => String(args[0]).slice(-100);
	for (const key of [
		"writeFileSync",
		"readFileSync",
		"renameSync",
		"fsyncSync",
		"fdatasyncSync",
		"openSync",
		"closeSync",
		"statSync",
		"lstatSync",
		"mkdirSync",
		"rmSync",
		"rmdirSync",
		"unlinkSync",
		"existsSync",
		"readdirSync",
		"copyFileSync",
		"realpathSync",
		"writeSync",
		"readSync",
		"ftruncateSync",
		"chmodSync",
		"utimesSync",
		"linkSync",
	])
		timed(fs, key, pathOf);
	timed(fs, "appendFileSync", pathOf);
	syncBuiltinESMExports();
	const childProcess = require("node:child_process");
	for (const key of ["spawnSync", "execSync", "execFileSync"])
		timed(childProcess, key, (_self, args) => `${String(args[0]).slice(0, 80)} ${JSON.stringify(args[1] ?? "").slice(0, 80)}`);
	syncBuiltinESMExports();
	try {
		const sqlite = require("node:sqlite");
		timed(sqlite.DatabaseSync.prototype, "exec", (_self, args) => String(args[0]).replace(/\s+/g, " ").slice(0, 100));
		timed(sqlite.DatabaseSync.prototype, "prepare", (_self, args) => `prepare ${String(args[0]).replace(/\s+/g, " ").slice(0, 92)}`);
		for (const key of ["run", "get", "all", "iterate"])
			timed(sqlite.StatementSync.prototype, key, (self) => String(self.sourceSQL ?? "").replace(/\s+/g, " ").slice(0, 100));
	} catch {}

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
