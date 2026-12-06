#!/usr/bin/env bun
/**
 * Delivery smoke: runs a built Atomic binary under a short load and checks the delivery and memory guarantees
 * (`checks.ts`). Linux only: it samples the engine's threads from /proc.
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
import { seededRandom, writeSessionStore } from "./session-store.js";

const USAGE = `Usage: bun run scripts/perf/delivery-smoke/smoke.ts --bin ATOMIC_BINARY --out OUT_DIR [options]

Runs a built Atomic binary for --minutes under a load of --children background subagents, then checks that shell
notices, steers and Intercom messages arrive once and in order, that the engine's memory stays flat, and that history
searches stay off the engine's own thread. Linux only.

Exits 0 when every check passes, 1 when any check fails or lacks data, and 2 for a usage error.

Options:
  --bin FILE        The Atomic binary to run, such as atomic/atomic from atomic-linux-x64.tar.gz (required)
  --out DIR         Where to write report.json, summary.md and the run's records (required): a new or empty
                    folder, or an earlier smoke's --out, which the smoke empties first
  --children N      Background subagents to keep running, 1-200 (default 20)
  --minutes N       Length of the run in minutes, 6-120 (default 10)
  --context-window N  The scripted model's context window in tokens, 32768-10000000 (default 65536). The model
                    reports about one token per 4 bytes of each request, and Atomic compacts a session's context
                    as it nears the window. With 200000 or fewer, the main session must compact at least once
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
	readonly seed: number;
	readonly keep: boolean;
}

class UsageError extends Error {}

function parseOptions(argv: readonly string[]): Options | "help" {
	if (argv.includes("-h") || argv.includes("--help")) return "help";
	const values = new Map<string, string>();
	let keep = false;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		if (arg === "--keep") {
			keep = true;
			continue;
		}
		if (!["--bin", "--out", "--children", "--minutes", "--context-window", "--seed"].includes(arg))
			throw new UsageError(`Unknown argument: ${arg}`);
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
	if (process.platform !== "linux") throw new UsageError("the delivery smoke runs on Linux only");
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
const work = mkdtempSync(join(tmpdir(), "atomic-delivery-smoke-"));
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
const atomicEnv: Record<string, string> = {
	PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
	SHELL: process.env.SHELL ?? "/bin/bash",
	LANG: process.env.LANG ?? "C.UTF-8",
	...(process.env.USER ? { USER: process.env.USER } : {}),
	...(process.env.LOGNAME ? { LOGNAME: process.env.LOGNAME } : {}),
	HOME: home,
	TMPDIR: join(work, "tmp"),
	ATOMIC_OFFLINE: "1",
	ATOMIC_SKIP_VERSION_CHECK: "1",
	ATOMIC_TELEMETRY: "0",
};

const version = spawnSync(options.bin, ["--version"], { encoding: "utf8" }).stdout.trim();
log(
	`delivery smoke: ${options.bin} (${version}), ${options.children} subagents, ${options.minutes} minutes, seed ${options.seed}`,
);

/** Imports the saved sessions the subagents search, 8 at a time. */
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

/** Processes of this run: the ones whose HOME is this run's home. A developer's own Atomic is never one of them. */
function runProcesses(): number[] {
	const pids: number[] = [];
	for (const name of readdirSync("/proc")) {
		if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
		try {
			if (readFileSync(`/proc/${name}/environ`, "latin1").split("\0").includes(`HOME=${home}`))
				pids.push(Number(name));
		} catch {
			// The process ended or belongs to another user.
		}
	}
	return pids;
}

/** CPU ticks per thread name of this run's engine; its own thread is `MAIN`. */
function sampleEngineThreads(): ThreadSample | undefined {
	const engine = runProcesses().find((pid) => {
		try {
			return readFileSync(`/proc/${pid}/cmdline`, "latin1").includes("--internal-engine");
		} catch {
			return false;
		}
	});
	if (engine === undefined) return undefined;
	const ticks: Record<string, number> = {};
	try {
		for (const tid of readdirSync(`/proc/${engine}/task`)) {
			try {
				const stat = readFileSync(`/proc/${engine}/task/${tid}/stat`, "latin1");
				const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
				const name =
					Number(tid) === engine ? "MAIN" : readFileSync(`/proc/${engine}/task/${tid}/comm`, "latin1").trim();
				ticks[name] = (ticks[name] ?? 0) + Number(fields[11]) + Number(fields[12]);
			} catch {
				// The thread ended between the listing and the read.
			}
		}
	} catch {
		return undefined;
	}
	return { atSeconds: Math.round(Date.now() / 1000), pid: engine, ticks };
}

function clockTicksPerSecond(): number {
	const value = Number(spawnSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).stdout);
	return Number.isFinite(value) && value > 0 ? value : 100;
}

/** Every entry of each smoke session in the run's session store, in order. */
function readSessionStore(): { children: StoredEntry[][]; childIds: string[]; parent: StoredEntry[] } {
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
		const childIds = ids(CHILD_TASK);
		return { children: childIds.map(entries), childIds, parent: entries(parents[0] as string) };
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
});
writeAgentConfiguration(await server.listen());

const threadSamples: ThreadSample[] = [];
const sampler = setInterval(() => {
	const sample = sampleEngineThreads();
	if (sample === undefined) return;
	threadSamples.push(sample);
	record("threads.jsonl", sample);
}, 5000);

const screen = new BenchScreen(160, 40);
const pty = startPty({
	argv: [options.bin],
	cwd: project,
	env: {
		...atomicEnv,
		SMOKE_PROBE_FILE: join(out, "probe.jsonl"),
		ATOMIC_D3_PROBE: join(out, "d3-queue.jsonl"),
		// Each Atomic process writes a "start" record here: the engine check counts the engine's.
		ATOMIC_EVENT_LOOP_BLOCK_MS: "50",
		ATOMIC_EVENT_LOOP_BLOCK_STACKS: "0",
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
		log("steer probe: the foreground tool call never started");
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
for (let round = 0; round < 3; round++) {
	for (const pid of runProcesses()) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
	await sleep(1000);
}

let notices: NoticeReport | { error: string };
let compactions: { parent: number; children: number } | undefined;
try {
	const sessions = readSessionStore();
	notices = countNotices(sessions.children, sessions.parent, endedAt, SHELL_DONE, CHILD_FINISHED);
	const count = (entries: readonly StoredEntry[]): number =>
		entries.filter((entry) => entry.type === "compaction").length;
	compactions = {
		parent: count(sessions.parent),
		children: sessions.children.reduce((sum, entries) => sum + count(entries), 0),
	};
	// D3 tail probe (not for merge): where each missing progress message is in the stored sessions.
	try {
		const traffic = server.intercomTraffic();
		const missing = traffic.progress.filter(
			(message) =>
				!message.reportedNotDelivered &&
				traffic.parentLastRequestAt >= message.sentAt + 60_000 &&
				!traffic.progressSeenByParent.has(message.id),
		);
		const describe = (entry: StoredEntry | undefined) => {
			if (entry === undefined) return undefined;
			const record = entry as unknown as Record<string, unknown>;
			const message = record.message as Record<string, unknown> | undefined;
			return {
				type: record.type,
				customType: record.customType ?? message?.customType,
				role: message?.role,
				display: record.display,
				excludeFromContext: record.excludeFromContext,
				timestamp: record.timestamp,
			};
		};
		// Which entries the main session's final leaf reaches: the transcript the model is sent.
		type Node = { id?: string; parentId?: string | null; type?: string; customType?: string; timestamp?: string };
		const nodes = sessions.parent as unknown as Node[];
		const byId = new Map(nodes.filter((node) => node.id).map((node) => [node.id as string, node]));
		const onPath = new Set<string>();
		for (let node = nodes.at(-1); node?.id !== undefined && !onPath.has(node.id); node = byId.get(node.parentId ?? "")) onPath.add(node.id);
		const childrenOf = new Map<string, Node[]>();
		for (const node of nodes) {
			const parent = node.parentId ?? "";
			childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), node]);
		}
		const rows = missing.map((message) => {
			const [key, turn] = message.id.split(":");
			const needle = `SMOKE-PROGRESS ${key} ${turn}`;
			const parentIndex = sessions.parent.findIndex((entry) => JSON.stringify(entry).includes(needle));
			const child = sessions.children.find((entries) =>
				entries.some((entry) => JSON.stringify(entry).includes(`SMOKE-CHILD ${key?.replace(/g/, " g")}`)),
			);
			const childTexts = child?.map((entry) => JSON.stringify(entry)) ?? [];
			const callAt = childTexts.findIndex((text) => text.includes(needle));
			const childAnswer =
				callAt < 0
					? undefined
					: childTexts
							.slice(callAt + 1)
							.find((text) => text.includes('"toolResult"') && text.includes("contact_supervisor"));
			const childLast = child?.at(-1) as unknown as { timestamp?: string } | undefined;
			return {
				id: message.id,
				sentAt: message.sentAt,
				inParent: describe(sessions.parent[parentIndex]),
				parentIndexFromEnd: parentIndex < 0 ? undefined : sessions.parent.length - parentIndex,
				childFound: child !== undefined,
				childLastAt: childLast?.timestamp,
				childEntriesAfterCall: callAt < 0 ? undefined : childTexts.length - callAt - 1,
				childTail: childTexts.slice(-3).map((text) => text.slice(0, 300)),
				childAnswer: childAnswer?.slice(0, 600),
				cards: nodes
					.filter((node) => node.type === "custom_message" && JSON.stringify(node).includes(needle))
					.map((node) => ({
						id: node.id,
						parentId: node.parentId,
						onFinalPath: node.id !== undefined && onPath.has(node.id),
						parentOnFinalPath: node.parentId != null && onPath.has(node.parentId),
						siblings: (childrenOf.get(node.parentId ?? "") ?? []).map((sibling) => ({
							id: sibling.id,
							type: sibling.type,
							customType: sibling.customType,
							onFinalPath: sibling.id !== undefined && onPath.has(sibling.id),
							timestamp: sibling.timestamp,
						})),
						children: (childrenOf.get(node.id ?? "") ?? []).length,
						excludeFromContext: (node as Record<string, unknown>).excludeFromContext,
						timestamp: node.timestamp,
					})),
				parentTexts: sessions.parent
					.map((entry) => JSON.stringify(entry))
					.filter((text) => text.includes(needle))
					.map((text) => text.slice(0, 400)),
			};
		});
		// Missing broadcasts: each child key's session id, to join with the queue log by session.
		const childSessions: Record<string, string> = {};
		sessions.children.forEach((entries, index) => {
			const match = /SMOKE-CHILD s(\d+) g(\d+)/.exec(JSON.stringify(entries.slice(0, 4)));
			if (match) childSessions[`s${match[1]}g${match[2]}`] = sessions.childIds[index] ?? "";
		});
		const lossOfBroadcasts = countIntercomLoss(traffic);
		writeFileSync(join(out, "d3-broadcast-probe.json"), JSON.stringify({ childSessions, samples: lossOfBroadcasts.missingSamples, traffic: { broadcasts: traffic.broadcasts, children: traffic.children.map((child) => ({ key: child.key, firstRequestAt: child.firstRequestAt, lastRequestAt: child.lastRequestAt, seen: [...child.broadcastsSeen] })) } }));
		writeFileSync(
			join(out, "d3-tail-probe.json"),
			JSON.stringify(
				{
					missing: rows.length,
					inParent: rows.filter((row) => row.inParent).length,
					cardsOffPath: rows.filter((row) => row.cards.some((card) => !card.onFinalPath)).length,
					pathLength: onPath.size,
					entries: nodes.length,
					rows,
				},
				null,
				1,
			),
		);
	} catch (error) {
		writeFileSync(join(out, "d3-tail-probe.json"), JSON.stringify({ error: String(error) }));
	}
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
const probes = jsonLines<{ pid: number; role: string; minute: number; afterGc?: { heapUsed: number } }>("probe.jsonl");
const engineStarts = jsonLines<{ type: string; role: string; at: string; pid: number }>("event-loop-blocks.jsonl")
	.filter((line) => line.type === "start" && line.role === "engine")
	.map((line) => ({ at: line.at, pid: line.pid }));
const engineProbes = probes.filter((probe) => probe.role === "engine" && probe.afterGc !== undefined);
const heapPids = new Map<number, number>();
for (const probe of engineProbes) heapPids.set(probe.pid, (heapPids.get(probe.pid) ?? 0) + 1);
const heapPid = [...heapPids].sort((a, b) => b[1] - a[1])[0]?.[0];
const heap: HeapSample[] = engineProbes
	.filter((probe) => probe.pid === heapPid)
	.map((probe) => ({ minute: probe.minute, heapUsedBytes: probe.afterGc?.heapUsed ?? 0 }));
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
	engineStarts,
	notices,
	steer,
	intercom: {
		...server.faults,
		...countIntercomLoss(server.intercomTraffic()),
		broadcastsSent: server.totals.broadcasts,
		broadcastsSeen: windows.reduce((sum, window) => sum + window.broadcastLatency.length, 0),
		progressNotDelivered: windows.reduce((sum, window) => sum + window.progressNotDelivered, 0),
	},
	heap,
	threads: threadSamples,
	clockTicksPerSecond: clockTicksPerSecond(),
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
const code = exitCodeOf(results, EXPECTED_FAILURES);
log(`delivery smoke ${verdictOf(results, EXPECTED_FAILURES)}`);
if (!options.keep) rmSync(work, { recursive: true, force: true });
else log(`kept the run's folder: ${work}`);
process.exit(code);
