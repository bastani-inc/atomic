/**
 * Checks, on Linux, that a built `atomic` binary matches a slow history:// search pattern on a pattern worker rather
 * than on the thread that runs the engine. The source build and the compiled binary load the native search engine and
 * the worker script differently, so a test of the source build alone cannot show the binary does the same.
 *
 * The script writes a store of one session whose text keeps the regex engine off its fast path, runs
 * `atomic storage search-session` on it, and reads each thread's CPU time from /proc while the search runs. Matching
 * the whole session takes over a second of CPU; the check passes when the threads named `Worker` used more of it than
 * the main thread did.
 *
 * Usage: bun run scripts/smoke-history-pattern-worker.ts <path-to-atomic-binary>
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ENTRIES = 600;
const LINES_PER_ENTRY = 2_000;
/** Text with a non-ASCII letter: the pattern's word boundary then takes the regex engine's slower path. */
const LINE = "lörem ipsum dolor 12345\n";
const PATTERN = "\\w+\\b \\d{7}q";
const MATCH = `history://sessions/slow:${ENTRIES}: code 1234567q`;
const SAMPLE_MS = 20;
const TIMEOUT_MS = 120_000;

interface ThreadTime {
	readonly name: string;
	readonly ticks: number;
}

/** Each live thread's CPU time in clock ticks (user + system), read from /proc/<pid>/task/<tid>/stat. */
function threadTimes(pid: number): Map<string, ThreadTime> {
	const times = new Map<string, ThreadTime>();
	let tids: string[];
	try {
		tids = readdirSync(`/proc/${pid}/task`);
	} catch {
		return times;
	}
	for (const tid of tids) {
		try {
			const stat = readFileSync(`/proc/${pid}/task/${tid}/stat`, "utf8");
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			const name = readFileSync(`/proc/${pid}/task/${tid}/comm`, "utf8").trim();
			// Fields after the name start at field 3 (state); utime and stime are fields 14 and 15.
			times.set(tid, { name, ticks: Number(fields[11]) + Number(fields[12]) });
		} catch {}
	}
	return times;
}

async function createStore(file: string, cwd: string): Promise<void> {
	const root = resolve(import.meta.dir, "..", "packages/coding-agent/src/core/storage");
	const { openNodeSqliteDatabase } = await import(join(root, "node-sqlite.ts"));
	const { SqlSessionStore } = await import(join(root, "session/sql-session-store.ts"));
	const { SESSION_FORMAT_VERSION } = await import(join(root, "session/types.ts"));
	const base = Date.parse("2026-11-01T00:00:00.000Z");
	const raw = await openNodeSqliteDatabase(file);
	const store = await SqlSessionStore.open(raw);
	try {
		await store.create(
			{ id: "slow", version: SESSION_FORMAT_VERSION, createdAt: new Date(base).toISOString(), cwd },
			Array.from({ length: ENTRIES }, (_, index) => ({
				type: "message",
				id: `e${index + 1}`,
				parentId: null,
				timestamp: new Date(base + (index + 1) * 1000).toISOString(),
				message: {
					role: "user",
					content: `${index + 1 === ENTRIES ? "code 1234567q\n" : ""}${LINE.repeat(LINES_PER_ENTRY)}`,
					timestamp: base + (index + 1) * 1000,
				},
			})),
		);
	} finally {
		await store.close();
		await raw.close();
	}
}

async function main(): Promise<void> {
	const binary = process.argv[2];
	if (!binary || process.argv.length !== 3) {
		throw new Error("Usage: bun run scripts/smoke-history-pattern-worker.ts <path-to-atomic-binary>");
	}
	if (process.platform !== "linux") {
		console.log("Skipped: per-thread CPU times are read from /proc, which only Linux has.");
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "atomic-pattern-worker-smoke-"));
	try {
		const home = join(dir, "home");
		mkdirSync(home);
		const file = join(dir, "sessions.sqlite");
		await createStore(file, dir);
		const child = spawn(resolve(binary), ["storage", "search-session", file, "slow", PATTERN], {
			cwd: dir,
			env: { ...process.env, HOME: home, USERPROFILE: home, ATOMIC_OFFLINE: "1", ATOMIC_TELEMETRY: "0" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
		});
		const last = new Map<string, ThreadTime>();
		const sampler = setInterval(() => {
			if (child.pid === undefined) return;
			for (const [tid, time] of threadTimes(child.pid)) last.set(tid, time);
		}, SAMPLE_MS);
		const timeout = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
		// `close` comes after the process exits and its output streams end; a binary that could not start emits `error`.
		const code = await new Promise<number | null>((done, fail) => {
			child.once("error", fail);
			child.once("close", (exitCode) => done(exitCode));
		}).finally(() => {
			clearInterval(sampler);
			clearTimeout(timeout);
		});
		if (code !== 0 || !output.includes(MATCH)) {
			throw new Error(`The search exited ${code} without the expected match ${JSON.stringify(MATCH)}:\n${output}`);
		}
		const msPerTick = 1000 / 100;
		const mainMs = (last.get(String(child.pid))?.ticks ?? 0) * msPerTick;
		let workerMs = 0;
		for (const { name, ticks } of last.values()) if (name === "Worker") workerMs += ticks * msPerTick;
		console.log(`Main thread ${mainMs} ms, worker threads ${workerMs} ms of CPU.`);
		if (workerMs <= mainMs) {
			throw new Error(
				`The binary matched the slow pattern on its main thread: ${mainMs} ms there, ${workerMs} ms on worker threads.`,
			);
		}
		console.log("The binary matched the slow pattern on a pattern worker.");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

await main();
