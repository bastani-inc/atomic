#!/usr/bin/env bun
/**
 * Delivery smoke: runs a built Atomic binary under a short load and checks the delivery and memory guarantees
 * (`checks.ts`), on Linux, macOS and Windows. What differs by platform (the environment, the engine's thread sampler,
 * and how the run's processes are stopped) is in `platform.ts`.
 *
 * The binary runs in a pseudo-terminal against a scripted loopback model (`model-server.ts`). The main session keeps
 * `--children` background subagents running, relaunching each one as it finishes. Every subagent runs background
 * shells, sends progress messages, and searches the imported history; the main session broadcasts to every subagent
 * once a minute, and at minute 2 the driver types three steers while a foreground tool call runs.
 *
 *   bun run scripts/perf/delivery-smoke/smoke.ts --bin ATOMIC_BINARY --out OUT_DIR --children 20 --minutes 10
 */
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startPty } from "../view-latency/pty.js";
import { BenchScreen } from "../view-latency/screen.js";
import {
	compactionRequired,
	countIntercomLoss,
	countNotices,
	DEFAULT_BOUNDS,
	type Evidence,
	EXPECTED_FAILURES,
	exitCodeOf,
	type HeapSample,
	heapFromMinuteFor,
	judge,
	type NoticeReport,
	outcomeOf,
	renderSummary,
	type StoredEntry,
	type ThreadSample,
	verdictOf,
} from "./checks.js";
import {
	CHILD_FINISHED,
	CHILD_ROLE,
	CHILD_TASK,
	LAUNCH_PROMPT,
	NUDGE_PROMPT,
	SHELL_DONE,
	SmokeModelServer,
	STEER_PROBE_PROMPT,
	type Window,
} from "./model-server.js";
import {
	atomicEnvironment,
	enginePidFrom,
	loggedStartsFrom,
	runFolderParent,
	runProcesses,
	type SmokePlatform,
	sampleThreads,
	shellClock,
	smokePlatform,
	stopProcesses,
} from "./platform.js";
import { seededRandom, writeSessionStore } from "./session-store.js";

const USAGE = `Usage: bun run scripts/perf/delivery-smoke/smoke.ts --bin ATOMIC_BINARY --out OUT_DIR [options]

Runs a built Atomic binary for --minutes under a load of --children background subagents, then checks that shell
notices, steers and Intercom messages arrive once and in order, that the engine's memory stays flat, and that history
searches stay off the engine's own thread. Runs on Linux, macOS and Windows.

Exits 0 when every check passes, 1 when any check fails or lacks data, and 2 for a usage error.

Options:
  --bin FILE        The Atomic binary to run (required): atomic/atomic from atomic-linux-x64.tar.gz or
                    atomic-darwin-arm64.tar.gz, or atomic.exe from atomic-windows-x64.zip
  --out DIR         Where to write report.json, summary.md and the run's records (required): a new or empty
                    folder, or an earlier smoke's --out, which the smoke empties first
  --children N      Background subagents to keep running, 1-200 (default 20)
  --minutes N       Length of the run in minutes, 6-120 (default 10)
  --context-window N  The scripted model's context window in tokens, 32768-10000000 (default 65536). The model
                    reports about one token per 4 bytes of each request, and Atomic compacts a session's context
                    as it nears the window. With 200000 or fewer, the main session must compact at least once
  --heap-history FILE  JSON lines of earlier nightly runs' D4 growth. Once it holds 7, D4 also fails when this
                    run grows faster than the larger of 150% of the last 7's median and that median plus
                    0.5 MB/min; a run at that limit passes. A run whose D4 passes adds its line
  --block-ms N      Atomic logs each event-loop stall of this many ms or more to event-loop-blocks.jsonl, 10-1000
                    (default 50, as the nightly runs)
  --stacks          Atomic also samples its stacks with its CPU profiler, every 2 ms, which slows it a little, and
                    logs each stall's busiest sampled frames as hotFrames; a stall with few samples lists few or
                    none. Each process's start line says stacks "profiler", or "unavailable" when its runtime has
                    no profiler (default off, as the nightly runs)
  --profile         Also --stacks, and each Atomic process logs a profile line to event-loop-blocks.jsonl for each
                    window of profiler samples, up to 5 s long (a stall can end one sooner): the frames its CPU
                    profiler sampled most, by self time and inclusive, whether or not they stalled the event loop.
                    Needs an Atomic that writes them (ATOMIC_EVENT_LOOP_PROFILE_SUMMARY); an older one writes none
                    (default off)
  --seed N          Seed for the imported history and the model's choices, 0-2147483647 (default 1)
  --keep            Keep the run's temporary folder (the Atomic home and the imported sessions)
  -h, --help        Show this help
`;

interface Options {
	readonly bin: string;
	readonly out: string;
	readonly children: number;
	readonly minutes: number;
	readonly contextWindow: number;
	readonly heapHistory: string | undefined;
	readonly blockMs: number;
	readonly stacks: boolean;
	readonly profile: boolean;
	readonly seed: number;
	readonly keep: boolean;
}

class UsageError extends Error {}

function parseOptions(argv: readonly string[]): Options | "help" {
	if (argv.includes("-h") || argv.includes("--help")) return "help";
	const values = new Map<string, string>();
	let keep = false;
	let stacks = false;
	let profile = false;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		if (arg === "--keep" || arg === "--stacks" || arg === "--profile") {
			if (arg === "--keep") keep = true;
			else if (arg === "--stacks") stacks = true;
			else profile = true;
			continue;
		}
		const valued = [
			"--bin",
			"--out",
			"--children",
			"--minutes",
			"--context-window",
			"--heap-history",
			"--block-ms",
			"--seed",
		];
		if (!valued.includes(arg)) throw new UsageError(`Unknown argument: ${arg}`);
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
		values.set(arg.slice(2), value);
		index++;
	}
	const integer = (name: string, fallback: number, low: number, high: number): number => {
		const raw = values.get(name);
		if (raw === undefined) return fallback;
		if (!/^\d+$/.test(raw) || Number(raw) < low || Number(raw) > high)
			throw new UsageError(`--${name} needs a whole number from ${low} to ${high}, not ${raw}`);
		return Number(raw);
	};
	const bin = values.get("bin");
	const out = values.get("out");
	if (bin === undefined) throw new UsageError("--bin is required: the Atomic binary to run");
	if (out === undefined) throw new UsageError("--out is required: where to write the results");
	return {
		bin: resolve(bin),
		out: resolve(out),
		children: integer("children", 20, 1, 200),
		minutes: integer("minutes", 10, 6, 120),
		contextWindow: integer("context-window", 65_536, 32_768, 10_000_000),
		heapHistory: values.has("heap-history") ? resolve(values.get("heap-history") as string) : undefined,
		blockMs: integer("block-ms", 50, 10, 1000),
		stacks: stacks || profile,
		profile,
		seed: integer("seed", 1, 0, 2 ** 31 - 1),
		keep,
	};
}

let options: Options;
try {
	const parsed = parseOptions(process.argv.slice(2));
	if (parsed === "help") {
		process.stdout.write(USAGE);
		process.exit(0);
	}
	if (smokePlatform(process.platform) === undefined)
		throw new UsageError(`the delivery smoke runs on Linux, macOS and Windows, not ${process.platform}`);
	if (spawnSync(parsed.bin, ["--version"], { encoding: "utf8" }).status !== 0)
		throw new UsageError(
			`--bin ${parsed.bin} is not an Atomic binary that runs here: \`${parsed.bin} --version\` failed`,
		);
	if (existsSync(parsed.out) && readdirSync(parsed.out).length > 0 && !existsSync(join(parsed.out, "smoke.log")))
		throw new UsageError(`--out ${parsed.out} holds other files: choose an empty folder or an earlier smoke's --out`);
	options = parsed;
} catch (error) {
	if (!(error instanceof UsageError)) throw error;
	process.stderr.write(`${error.message}\n\n${USAGE}`);
	process.exit(2);
}

const CHILD_NAME = "smoke-child";
const MODEL = "smoke-model";
const scriptDir = dirname(fileURLToPath(import.meta.url));
const platform = smokePlatform(process.platform) as SmokePlatform;
const work = mkdtempSync(join(runFolderParent(platform, tmpdir()), "atomic-delivery-smoke-"));
const home = join(work, "home");
const project = join(work, "project");
const agentDir = join(home, ".atomic", "agent");
const out = options.out;
rmSync(out, { recursive: true, force: true });
for (const dir of [out, project, join(work, "tmp"), join(agentDir, "agents"), join(agentDir, "extensions")])
	mkdirSync(dir, { recursive: true });
const record = (file: string, value: unknown): void => appendFileSync(join(out, file), `${JSON.stringify(value)}\n`);
const log = (text: string): void => {
	const line = `${new Date().toISOString()} ${text}\n`;
	process.stderr.write(line);
	appendFileSync(join(out, "smoke.log"), line);
};
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Atomic gets only what it needs: no provider credential or CI token in this shell reaches the run. */
const atomicEnv = atomicEnvironment(platform, process.env, home, join(work, "tmp"));

const version = spawnSync(options.bin, ["--version"], { encoding: "utf8" }).stdout.trim();
log(
	`delivery smoke: ${options.bin} (${version}), ${options.children} subagents, ${options.minutes} minutes, seed ${options.seed}`,
);

/** Imports the saved sessions the subagents search: the first alone, then 8 at a time. */
async function importSessions(files: readonly string[]): Promise<{ imported: number; failed: number }> {
	let next = 0;
	let imported = 0;
	let failed = 0;
	const one = (file: string): Promise<number | null> =>
		new Promise((done) => {
			const child = spawn(options.bin, ["--import", file], {
				cwd: project,
				env: atomicEnv,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let output = "";
			child.stdout.on("data", (chunk) => (output += chunk));
			child.stderr.on("data", (chunk) => (output += chunk));
			child.on("close", (code) => {
				appendFileSync(join(out, "import.log"), `== ${file} exit ${code}\n${output}\n`);
				done(code);
			});
		});
	// The first import creates the session store alone. Eight first opens of a new store at once failed on macOS with a
	// SQLite disk I/O error in binaries before #7391, which a --bin or a dispatched release can still name, and the
	// smoke doesn't measure creating the store.
	const first = files[next++];
	if (first !== undefined) {
		if ((await one(first)) === 0) imported++;
		else failed++;
	}
	await Promise.all(
		Array.from({ length: 8 }, async () => {
			while (next < files.length) {
				const file = files[next++] as string;
				if ((await one(file)) === 0) imported++;
				else failed++;
			}
		}),
	);
	return { imported, failed };
}

const ticksPerSecond = (() => {
	if (platform !== "linux") return 1;
	const value = Number(spawnSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).stdout);
	return Number.isFinite(value) && value > 0 ? value : 100;
})();

/** The lines of Atomic's event-loop log for this run: each of the run's Atomic processes logs its start there. */
function eventLoopLines(): string[] {
	const file = join(out, "event-loop-blocks.jsonl");
	return (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n");
}

/** The engine's CPU by thread, now: the engine is the process that last logged its start as the engine. */
async function sampleEngineThreads(): Promise<ThreadSample | undefined> {
	const engine = enginePidFrom(eventLoopLines());
	if (engine === undefined) return undefined;
	return {
		atSeconds: Date.now() / 1000,
		pid: engine,
		cpuSeconds: await sampleThreads(platform, engine, ticksPerSecond),
	};
}

/** Every entry of each smoke session in the run's session store, in order. */
function readSessionStore(): { children: StoredEntry[][]; parent: StoredEntry[] } {
	const db = new Database(join(home, ".atomic", "workflows", "journal.sqlite"), { readonly: true });
	try {
		const ids = (like: string): string[] =>
			db
				.query<{ id: string }, [string]>("SELECT id FROM session_sessions WHERE first_message LIKE ?")
				.all(`%${like}%`)
				.map((row) => row.id);
		const entries = (session: string): StoredEntry[] =>
			db
				.query<{ seq: number; entry_json: string; chunks: number }, [string]>(
					"SELECT seq, entry_json, chunks FROM session_entries WHERE session_id = ? ORDER BY seq",
				)
				.all(session)
				.map((row) => {
					let json = row.entry_json;
					if (row.chunks > 0)
						json = db
							.query<{ data: string | Uint8Array }, [string, number]>(
								"SELECT data FROM session_entry_chunks WHERE session_id = ? AND seq = ? ORDER BY idx",
							)
							.all(session, row.seq)
							.map((chunk) =>
								typeof chunk.data === "string" ? chunk.data : new TextDecoder().decode(chunk.data),
							)
							.join("");
					return JSON.parse(json) as StoredEntry;
				});
		const parents = ids(LAUNCH_PROMPT);
		if (parents.length !== 1) throw new Error(`expected one main session, found ${parents.length}`);
		return { children: ids(CHILD_TASK).map(entries), parent: entries(parents[0] as string) };
	} finally {
		db.close();
	}
}

function writeAgentConfiguration(port: number): void {
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				smoke: {
					baseUrl: `http://127.0.0.1:${port}/v1`,
					api: "openai-completions",
					apiKey: "smoke",
					models: [
						{
							id: MODEL,
							name: MODEL,
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: options.contextWindow,
							maxTokens: 4096,
							// Each request then names its session, so the model knows a subagent whose context a
							// compaction cleared, task included.
							compat: { promptCacheKeyMode: "enabled" },
						},
					],
				},
			},
		}),
	);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "smoke",
			defaultModel: MODEL,
			lastChangelogVersion: "999.0.0",
			firstRunOnboardingStartedVersion: "0.0.0",
			onboardedVersion: "0.0.0",
			quietStartup: true,
			collapseChangelog: true,
			sessionSummary: { enabled: false },
			enableInstallTelemetry: false,
			cacheWarming: "off",
		}),
	);
	writeFileSync(
		join(agentDir, "agents", `${CHILD_NAME}.md`),
		[
			"---",
			`name: ${CHILD_NAME}`,
			"description: Delivery smoke worker that keeps working through a queue.",
			"systemPromptMode: replace",
			"inheritProjectContext: false",
			"inheritSkills: false",
			"tools: read, bash, search, contact_supervisor, intercom",
			`model: smoke/${MODEL}`,
			"defaultContext: fresh",
			"---",
			"",
			`${CHILD_ROLE} Work through the queue.`,
			"",
		].join("\n"),
	);
	writeFileSync(
		join(agentDir, "extensions", "delivery-smoke-probe.js"),
		readFileSync(join(scriptDir, "probe-extension.js")),
	);
}

function quantile(samples: readonly number[], q: number): number | null {
	const sorted = [...samples].sort((a, b) => a - b);
	return sorted.length === 0
		? null
		: (sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] as number);
}

const random = seededRandom(options.seed);
const store = writeSessionStore({
	dir: join(work, "store"),
	sessions: 60,
	turns: 40,
	cwd: project,
	seed: options.seed,
});
const imports = await importSessions(store.files);
log(`imported ${imports.imported} sessions, ${imports.failed} failed (see import.log)`);

const readPath = join(project, "NOTES.md");
writeFileSync(readPath, "# Notes\n\nA short file the subagents read between turns.\n");
const server = new SmokeModelServer({
	children: options.children,
	childName: CHILD_NAME,
	readPath,
	lifetimeMinMs: 90_000,
	lifetimeMaxMs: 180_000,
	deltas: 5,
	deltaIntervalMs: 1000,
	searchEvery: 6,
	progressEvery: 12,
	broadcastEveryMs: 60_000,
	words: store.words,
	eventsFile: join(out, "events.jsonl"),
	random,
	shellClock: shellClock(platform),
});
writeAgentConfiguration(await server.listen());

const threadSamples: ThreadSample[] = [];
let threadSamplerError: string | undefined;
let sampling = false;
const sampler = setInterval(() => {
	if (sampling) return;
	sampling = true;
	sampleEngineThreads()
		.then((sample) => {
			if (sample === undefined || Object.keys(sample.cpuSeconds).length === 0) return;
			threadSamples.push(sample);
			record("threads.jsonl", sample);
		})
		.catch((error: unknown) => {
			threadSamplerError = String(error).split("\n")[0]?.slice(0, 300);
		})
		.finally(() => {
			sampling = false;
		});
}, 5000);

const screen = new BenchScreen(160, 40);
const pty = startPty({
	argv: [options.bin],
	cwd: project,
	env: {
		...atomicEnv,
		SMOKE_PROBE_FILE: join(out, "probe.jsonl"),
		// Each Atomic process writes a "start" record here: the engine check counts the engine's.
		ATOMIC_EVENT_LOOP_BLOCK_MS: String(options.blockMs),
		ATOMIC_EVENT_LOOP_BLOCK_STACKS: options.stacks ? "1" : "0",
		...(options.profile ? { ATOMIC_EVENT_LOOP_PROFILE_SUMMARY: "1" } : {}),
		ATOMIC_EVENT_LOOP_BLOCK_LOG: join(out, "event-loop-blocks.jsonl"),
		TERM: "xterm-256color",
		COLORTERM: "truecolor",
	},
	cols: 160,
	rows: 40,
	now: () => performance.now(),
	onData: (chunk, atMs) => screen.feed(chunk, atMs),
});
screen.onReply((data) => pty.write(data));
let exited: { code: number | null } | undefined;
let stopping = false;
void pty.exited.then((code) => {
	exited = { code };
	if (!stopping) log(`atomic exited early with status ${code}`);
});

const KEY = { enter: "\r", clearLine: "\x15" } as const;
const shows = (needle: string) => (lines: readonly string[]) => lines.some((line) => line.includes(needle));
const dumpScreen = (tag: string): void =>
	appendFileSync(join(out, "screens.txt"), `\n===== ${new Date().toISOString()} ${tag}\n${screen.text()}\n`);

async function submit(text: string): Promise<void> {
	pty.write(KEY.clearLine);
	pty.write(text);
	await screen.waitFor(shows(text), 15_000, `the prompt to show ${text}`);
	await sleep(300);
	pty.write(KEY.enter);
	await sleep(600);
	if (screen.lines().some((line) => line.includes(`❯ ${text}`))) {
		pty.write(KEY.enter);
		await sleep(600);
	}
}

/** D2: start a turn that runs a foreground `sleep 8`, and type STEER-1..3 into the main chat while it runs. */
async function steerProbe(): Promise<void> {
	pty.write(KEY.clearLine);
	pty.write(STEER_PROBE_PROMPT);
	await sleep(300);
	pty.write(KEY.enter);
	const deadline = Date.now() + 60_000;
	while (!server.steerProbeRunning() && Date.now() < deadline) await sleep(200);
	if (!server.steerProbeRunning()) {
		log(
			server.steerPromptSeen()
				? "steer probe: the main session's model got the prompt, but its foreground tool call never started"
				: "steer probe: the prompt never reached the main session's model within 60 s",
		);
		return;
	}
	await sleep(2000);
	for (const n of [1, 2, 3]) {
		pty.write(KEY.clearLine);
		pty.write(`STEER-${n}`);
		await sleep(300);
		pty.write(KEY.enter);
		server.noteSteerTyped(n);
		await sleep(500);
	}
	log("steer probe: typed STEER-1..3");
	dumpScreen("steers typed");
}

const windows: Window[] = [];
let driverError: string | undefined;
const startedAt = Date.now();
try {
	await screen.waitFor(shows(MODEL), 180_000, "the main chat");
	// The engine samples its heap once a minute from its own start: 15 s more than --minutes after the chat is ready
	// lets the last minute's sample land before the run ends.
	const endAt = Date.now() + options.minutes * 60_000 + 15_000;
	log("main chat ready");
	await sleep(3000);
	await submit(LAUNCH_PROMPT);
	const launchDeadline = Date.now() + 300_000;
	while (server.liveChildren(120_000) < options.children && Date.now() < launchDeadline && exited === undefined)
		await sleep(2000);
	log(`subagents live: ${server.liveChildren(120_000)} after ${Math.round((Date.now() - startedAt) / 1000)} s`);
	dumpScreen("launched");
	let minute = 0;
	let nextMinute = Date.now() + 60_000;
	let steerProbed = false;
	while (Date.now() < endAt && exited === undefined) {
		await sleep(Math.max(0, Math.min(nextMinute, endAt) - Date.now()));
		if (Date.now() < nextMinute) continue;
		minute++;
		nextMinute += 60_000;
		const window = server.takeWindow();
		windows.push(window);
		const relaunch = server.pendingRelaunch();
		record("minutes.jsonl", {
			t: Date.now(),
			minute,
			live: server.liveChildren(60_000),
			pendingRelaunch: relaunch.count,
			requests: window.requests,
			shellsLaunched: window.shellsLaunched,
			launchRefused: window.launchRefused,
			noticeMs: { p50: quantile(window.noticeLatency, 0.5), p99: quantile(window.noticeLatency, 0.99) },
			progressMs: { p50: quantile(window.progressLatency, 0.5), p99: quantile(window.progressLatency, 0.99) },
			broadcastsSeen: window.broadcastLatency.length,
			searchesFinished: window.searchDone.length,
			searchMs: { p50: quantile(window.searchDone, 0.5) },
			launched: window.launched,
			finished: window.finished,
			errors: window.errors,
			errorSamples: window.errorSamples,
			progressNotDelivered: window.progressNotDelivered,
			progressNotDeliveredSamples: window.progressNotDeliveredSamples,
			intercomFaults: server.faults,
			mainSessionRequestKB: {
				last: Math.round(server.parentRequestBytes.last / 1024),
				max: Math.round(server.parentRequestBytes.max / 1024),
			},
			totals: server.totals,
		});
		const live = server.liveChildren(60_000);
		const searchesFinished = windows.reduce((sum, w) => sum + w.searchDone.length, 0);
		log(
			`minute ${minute}/${options.minutes}: ${live} subagent${live === 1 ? "" : "s"} live, ` +
				`${server.totals.shells} shells, ${searchesFinished} searches finished`,
		);
		if (relaunch.count > 0 && relaunch.oldestMs > 120_000) {
			pty.write(KEY.clearLine);
			pty.write(NUDGE_PROMPT);
			await sleep(300);
			pty.write(KEY.enter);
		}
		if (minute >= 2 && !steerProbed && exited === undefined) {
			steerProbed = true;
			await steerProbe();
		}
	}
	dumpScreen("end");
} catch (error) {
	driverError = String(error).slice(0, 4000);
	log(`driver stopped: ${driverError}`);
	dumpScreen("driver stopped");
}
const endedAt = Date.now();
const exitedEarly = exited;

clearInterval(sampler);
stopping = true;
if (exitedEarly === undefined) log("stopping Atomic: the run has ended");
pty.kill();
await Promise.race([pty.exited, sleep(5000)]);
await server.close();
// The run's processes end once Atomic is gone, its engine with it. Those still running are stopped on Linux and
// Windows, and on macOS, where a process can't be stopped only while it is still the one found, left to end on their
// own. Any still running after 30 seconds are reported, not stopped.
const runIdentity = { home, executable: options.bin, starts: loggedStartsFrom(eventLoopLines()) };
const stopStarted = performance.now();
let stoppedByTheSmoke = 0;
let firstFound: number | undefined;
for (;;) {
	try {
		const found = await runProcesses(platform, runIdentity, process.pid);
		firstFound ??= found.length;
		if (found.length === 0) {
			log(
				`the run's ${firstFound} remaining processes ended within ${Math.ceil((performance.now() - stopStarted) / 1000)} s` +
					(stoppedByTheSmoke > 0 ? `; the smoke stopped ${stoppedByTheSmoke} of them` : ""),
			);
			break;
		}
		if (performance.now() - stopStarted >= 30_000) {
			const pids = found.map((one) => one.pid);
			const inspect =
				platform === "win32"
					? `Get-Process -Id ${pids.join(",")} | Format-Table Id, StartTime, Path`
					: `ps -o pid,lstart,command -p ${pids.join(",")}`;
			log(
				`${found.length} of the run's processes still run 30 s after Atomic was stopped, and the smoke leaves them: ` +
					`${pids.join(" ")}. Check them with \`${inspect}\` before you stop them`,
			);
			break;
		}
		stoppedByTheSmoke += await stopProcesses(platform, home, found);
	} catch (error) {
		log(`stopping the run's processes: ${String(error).split("\n")[0]}`);
		break;
	}
	await sleep(1000);
}

let notices: NoticeReport | { error: string };
let compactions: { parent: number; children: number; parentTimes: number[] } | undefined;
try {
	const sessions = readSessionStore();
	notices = countNotices(sessions.children, sessions.parent, endedAt, SHELL_DONE, CHILD_FINISHED);
	const count = (entries: readonly StoredEntry[]): number =>
		entries.filter((entry) => entry.type === "compaction").length;
	compactions = {
		parentTimes: sessions.parent
			.filter((entry) => entry.type === "compaction" && entry.timestamp !== undefined)
			.map((entry) => Date.parse(entry.timestamp as string)),
		parent: count(sessions.parent),
		children: sessions.children.reduce((sum, entries) => sum + count(entries), 0),
	};
} catch (error) {
	notices = { error: String(error).slice(0, 500) };
}

const jsonLines = <T>(file: string): T[] =>
	(existsSync(join(out, file)) ? readFileSync(join(out, file), "utf8") : "")
		.split("\n")
		.filter(Boolean)
		.flatMap((line) => {
			try {
				return [JSON.parse(line) as T];
			} catch {
				// A process killed at the end can leave its last line half written.
				return [];
			}
		});
const probes = jsonLines<{ t: number; pid: number; role: string; minute: number; afterGc?: { heapUsed: number } }>(
	"probe.jsonl",
);
const engineStarts = jsonLines<{ type: string; role: string; at: string; pid: number }>("event-loop-blocks.jsonl")
	.filter((line) => line.type === "start" && line.role === "engine")
	.map((line) => ({ at: line.at, pid: line.pid }));
const engineProbes = probes.filter((probe) => probe.role === "engine" && probe.afterGc !== undefined);
const heapPids = new Map<number, number>();
for (const probe of engineProbes) heapPids.set(probe.pid, (heapPids.get(probe.pid) ?? 0) + 1);
const heapPid = [...heapPids].sort((a, b) => b[1] - a[1])[0]?.[0];
const heap: HeapSample[] = engineProbes
	.filter((probe) => probe.pid === heapPid)
	.map((probe) => ({ minute: probe.minute, at: probe.t, heapUsedBytes: probe.afterGc?.heapUsed ?? 0 }));
/** Earlier nightly runs' D4 growth, oldest first: one JSON line each, `{ "at": ..., "growth": ... }`. */
const heapHistory = (
	options.heapHistory !== undefined && existsSync(options.heapHistory) ? readFileSync(options.heapHistory, "utf8") : ""
)
	.split("\n")
	.filter(Boolean)
	.flatMap((line) => {
		try {
			const growth = (JSON.parse(line) as { growth?: unknown }).growth;
			return typeof growth === "number" && Number.isFinite(growth) ? [growth] : [];
		} catch {
			return [];
		}
	});
const steer = server.steerReport();
const evidence: Evidence = {
	run: {
		exitedEarly: exitedEarly !== undefined,
		exitCode: exitedEarly?.code ?? null,
		driverError,
		importsFailed: imports.failed,
		imported: imports.imported,
		launched: server.totals.launched,
		finished: server.totals.finished,
		shells: server.totals.shells,
		searches: server.totals.searches,
		broadcasts: server.totals.broadcasts,
		parentCompactions: compactions?.parent ?? 0,
		compactionRequired: compactionRequired(options.contextWindow),
		childCompactions: compactions?.children ?? 0,
		parentRequestBytes: { ...server.parentRequestBytes },
	},
	children: options.children,
	compactionTimes: compactions?.parentTimes ?? [],
	heapHistory,
	engineStarts,
	notices,
	steer,
	steerPromptSeen: server.steerPromptSeen(),
	intercom: {
		...server.faults,
		...countIntercomLoss(server.intercomTraffic()),
		broadcastsSent: server.totals.broadcasts,
		broadcastsSeen: windows.reduce((sum, window) => sum + window.broadcastLatency.length, 0),
		progressNotDelivered: windows.reduce((sum, window) => sum + window.progressNotDelivered, 0),
	},
	heap,
	threads: threadSamples,
	...(threadSamples.length < 3 && threadSamplerError !== undefined ? { threadSamplerError } : {}),
	searches: {
		finished: windows.reduce((sum, window) => sum + window.searchDone.length, 0),
		p50PerMinuteMs: windows
			.map((window) => quantile(window.searchDone, 0.5))
			.filter((ms): ms is number => ms !== null),
	},
};
const heapFromMinute = heapFromMinuteFor(options.minutes);
const results = judge(evidence, { ...DEFAULT_BOUNDS, heapFromMinute });
writeFileSync(
	join(out, "report.json"),
	`${JSON.stringify(
		{
			version,
			options,
			startedAt,
			endedAt,
			verdict: verdictOf(results, EXPECTED_FAILURES),
			results: results.map((result) => ({ ...result, outcome: outcomeOf(result, EXPECTED_FAILURES) })),
			expectedFailures: EXPECTED_FAILURES,
			evidence,
		},
		null,
		2,
	)}\n`,
);
writeFileSync(
	join(out, "summary.md"),
	renderSummary(results, EXPECTED_FAILURES, {
		heading: "Delivery smoke",
		lines: [
			`Atomic ${version}, ${options.children} background subagents, ${options.minutes} minutes, a ${options.contextWindow.toLocaleString("en-US")}-token context window, heap judged from minute ${heapFromMinute}, seed ${options.seed}.`,
			"Each check's bounds and what it measures: scripts/perf/delivery-smoke/README.md.",
		],
	}),
);
for (const result of results) {
	const outcome = outcomeOf(result, EXPECTED_FAILURES);
	const note =
		outcome === "expected failure"
			? " (expected)"
			: outcome === "unexpected pass"
				? " (expected to fail: remove it from EXPECTED_FAILURES in checks.ts)"
				: "";
	log(`${result.name}: ${result.pass ? "PASS" : "FAIL"}${note}  ${result.detail}`);
}
// A night whose D4 passed joins the trend; a failing one doesn't, so a leak can't raise the median it is judged by.
const heapCheck = results.find((result) => result.name === "D4");
if (options.heapHistory !== undefined && heapCheck?.pass && heapCheck.heapGrowth !== undefined) {
	appendFileSync(options.heapHistory, `${JSON.stringify({ at: endedAt, version, growth: heapCheck.heapGrowth })}\n`);
	log(`recorded D4 growth ${heapCheck.heapGrowth.toFixed(2)} MB/min in ${options.heapHistory}`);
}
const code = exitCodeOf(results, EXPECTED_FAILURES);
log(`delivery smoke ${verdictOf(results, EXPECTED_FAILURES)}`);
if (!options.keep) {
	try {
		rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 });
	} catch (error) {
		// Windows keeps a file open a moment after its process ends; the folder is in the temp folder either way.
		log(`could not remove the run's folder ${work}: ${String(error).split("\n")[0]}`);
	}
} else log(`kept the run's folder: ${work}`);
process.exit(code);
