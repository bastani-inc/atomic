// Temporary measurement (scratch branch only): preloaded into every Node child process of a test run through
// NODE_OPTIONS by broker-lag-setup.ts. In an Intercom broker process it records, to ATOMIC_BROKER_LAG_DIR:
// - each event-loop stall of 100 ms or more;
// - each synchronous file, SQLite or child-process call of 50 ms or more, and every 5 s the counts and time of all
//   such calls by kind;
// - once a second, how long a 1-byte synced write takes on the broker's disk, measured on a worker thread.
// Records are written asynchronously, so writing them never stalls the broker. Elsewhere it does nothing.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const directory = process.env.ATOMIC_BROKER_LAG_DIR;
const entry = process.argv.slice(1).find((argument) => /[\\/]broker[\\/]broker\.(ts|bundle\.mjs)$/.test(argument));
if (directory && entry) {
	const fs = require("node:fs");
	const file = join(directory, `broker-${process.pid}.jsonl`);
	const out = fs.createWriteStream(file, { flags: "a" });
	out.on("error", () => {});
	const write = (record) => out.write(`${JSON.stringify(record)}\n`);
	const writeNow = fs.writeSync;
	const openNow = fs.openSync;
	write({ type: "start", role: "broker", pid: process.pid, at: Date.now(), label: process.env.ATOMIC_BROKER_LAG_LABEL ?? "", entry });

	const SLOW_CALL_MS = Number(process.env.ATOMIC_BROKER_LAG_SLOW_CALL_MS ?? 50);
	const BUCKETS = [1, 5, 20, 50, 200, 1000, Number.POSITIVE_INFINITY];
	const stats = new Map();
	let depth = 0;
	const timed = (owner, key, describe, kind) => {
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
				let what = "";
				try {
					what = describe(this, args);
				} catch {}
				const statKey = kind(key, what);
				let entry = stats.get(statKey);
				if (entry === undefined) {
					entry = { count: 0, ms: 0, buckets: BUCKETS.map(() => 0) };
					stats.set(statKey, entry);
				}
				entry.count++;
				entry.ms += ms;
				entry.buckets[BUCKETS.findIndex((bound) => ms < bound)]++;
				if (ms >= SLOW_CALL_MS) write({ type: "sync", pid: process.pid, at: Date.now(), ms: Math.round(ms), call: key, what });
			}
		};
		Object.assign(wrapper, original);
		owner[key] = wrapper;
	};
	const pathOf = (_self, args) => String(args[0]).slice(-100);
	const fileKind = (key, what) => `${key} ${what.replace(/.*[\\/]/, "").replace(/[0-9a-f]{6,}|\d+/g, "#").slice(0, 40)}`;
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
		"appendFileSync",
	])
		timed(fs, key, pathOf, fileKind);
	syncBuiltinESMExports();
	const childProcess = require("node:child_process");
	for (const key of ["spawnSync", "execSync", "execFileSync"])
		timed(
			childProcess,
			key,
			(_self, args) => `${String(args[0]).slice(0, 80)} ${JSON.stringify(args[1] ?? "").slice(0, 80)}`,
			(k, what) => `${k} ${what.slice(0, 40)}`,
		);
	syncBuiltinESMExports();
	const sqlKind = (key, what) => `sqlite ${what.replace(/'[^']*'/g, "?").slice(0, 60)}`;
	try {
		const sqlite = require("node:sqlite");
		const sql = (text) => String(text).replace(/\s+/g, " ").trim().slice(0, 100);
		timed(sqlite.DatabaseSync.prototype, "exec", (_self, args) => sql(args[0]), sqlKind);
		timed(sqlite.DatabaseSync.prototype, "prepare", (_self, args) => `prepare ${sql(args[0])}`, sqlKind);
		for (const key of ["run", "get", "all", "iterate"])
			timed(sqlite.StatementSync.prototype, key, (self) => sql(self.sourceSQL ?? ""), sqlKind);
	} catch {}
	const flushStats = () =>
		write({ type: "stats", pid: process.pid, at: Date.now(), buckets: BUCKETS.slice(0, -1), stats: Object.fromEntries(stats) });
	const statsTimer = setInterval(flushStats, 5_000);
	statsTimer.unref();

	try {
		const { Worker } = require("node:worker_threads");
		const canary = new Worker(
			`const { parentPort, workerData } = require("node:worker_threads");
			const fs = require("node:fs");
			const path = workerData.path;
			setInterval(() => {
				const start = performance.now();
				try {
					const fd = fs.openSync(path, "w");
					fs.writeSync(fd, "x");
					fs.fsyncSync(fd);
					fs.closeSync(fd);
				} catch {}
				parentPort.postMessage({ at: Date.now(), ms: Math.round(performance.now() - start) });
			}, 1000);`,
			{ eval: true, workerData: { path: join(directory, `disk-canary-${process.pid}.tmp`) } },
		);
		canary.on("message", (message) => write({ type: "disk", pid: process.pid, ...message }));
		canary.on("error", () => {});
		canary.unref();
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
	process.on("exit", () => {
		try {
			const fd = openNow(file, "a");
			writeNow(
				fd,
				`${JSON.stringify({ type: "stats", pid: process.pid, at: Date.now(), buckets: BUCKETS.slice(0, -1), stats: Object.fromEntries(stats) })}\n${JSON.stringify({ type: "exit", role: "broker", pid: process.pid, at: Date.now(), maxMs: Math.round(max), stalls })}\n`,
			);
		} catch {}
	});
}
