#!/usr/bin/env bun
/**
 * View-latency benchmark: keystroke-to-paint and stream-chunk-to-paint latency of the main chat, an attached subagent chat (opened from `/tasks` and from the agent panel) and the `/tasks` list,
 * measured on the built CLI in a real pseudo-terminal under the same load.
 *
 * The load: a resumed session of `--entries` entries (10,000 by default) streaming in the main chat, `--subagents` background subagents forked from it streaming,
 * and `--shells` background shells printing a line every 50 ms. Every agent is an endless loop against a loopback
 * `openai-completions` endpoint (`model-server.ts`) that streams a marker in every delta and records when it sent it.
 *
 * Each view records `--keys` input-to-paint samples, separated by `--key-interval-ms`. By default chat probes type
 * into the composer. With `--scroll`, they page through the transcript; the main view keeps its collapsed agent panel
 * and the focused panel is measured separately. Lists measure selection moves across the viewport. A separate count
 * records completed terminal frames and emitted model deltas during input. Stream-to-paint measures the visible chat
 * while it follows the latest text, before the scroll samples.
 * Both are timed by the chunk of terminal output that drew them. The event-loop delay of the host and the engine over
 * each window comes from `loop-monitor.mjs`, preloaded into every Atomic process; `--profile-dir` also writes a CPU
 * profile of each process per window, and `--memory-file` records each process's memory at the end of each window (take
 * latencies from a run without either).
 *
 *   bun run scripts/perf/view-latency/benchmark.ts --scroll --subagents 100 --shells 0 \
 *     --entries 800 --rows 28 --keys 40 --key-interval-ms 35 --delta-interval-ms 120 \
 *     --deltas-per-turn 30 --warmup-ms 3500 --label before --out /tmp/viewlat-before.json
 */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	benchEnvironment,
	createDirectories,
	SUBAGENT_NAME,
	seedSession,
	writeAgentConfiguration,
} from "./fixtures.js";
import { ViewLatencyModelServer } from "./model-server.js";
import { startPty } from "./pty.js";
import { BenchScreen } from "./screen.js";

type ViewName = "main" | "subagent" | "panel" | "panel-list" | "tasks";

interface Options {
	readonly label: string;
	readonly repo: string;
	readonly entries: number;
	readonly subagents: number;
	readonly shells: number;
	readonly keys: number;
	readonly keyIntervalMs: number;
	readonly deltaIntervalMs: number;
	readonly deltasPerTurn: number;
	readonly cols: number;
	readonly rows: number;
	readonly warmupMs: number;
	readonly views: readonly ViewName[];
	readonly out: string | undefined;
	readonly profileDir: string | undefined;
	readonly memoryFile: string | undefined;
	readonly keep: boolean;
	readonly scroll: boolean;
}

interface Stats {
	readonly count: number;
	readonly missed: number;
	readonly p50: number;
	readonly p90: number;
	readonly p95: number;
	readonly p99: number;
	readonly max: number;
}

interface LoopWindow {
	readonly role: string;
	readonly window: string;
	readonly p50: number;
	readonly p99: number;
	readonly max: number;
	readonly mean: number;
	/** The share of the window the process's main thread was busy, 0 to 1. */
	readonly busy: number;
	/** CPU time the whole process used in the window, in milliseconds. */
	readonly cpuMs: number;
}

interface ViewResult {
	readonly keystroke: Stats;
	readonly stream: Stats | undefined;
	readonly loop: readonly LoopWindow[];
	readonly paints: number;
	readonly emittedDeltas: number;
	readonly inputWindowMs: number;
}

const KEY_WORD_LENGTH = 16;
/** Typed-prefix probes start at this length, so a prefix cannot match text that was already on screen. */
const MIN_PROBE_PREFIX = 4;
const PROBE_TIMEOUT_MS = 5_000;
const WORD_ALPHABET = "abcdefghijklmnoprstuvwy";
const ESC = "\x1b";
const KEY = {
	enter: "\r",
	escape: ESC,
	left: `${ESC}[D`,
	up: `${ESC}[A`,
	down: `${ESC}[B`,
	pageUp: `${ESC}[5~`,
	pageDown: `${ESC}[6~`,
	bottom: `${ESC}[1;5F`,
	clearLine: "\x15",
} as const;

const scriptDir = dirname(fileURLToPath(import.meta.url));
const now = (): number => performance.now();
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const VIEW_NAMES: readonly ViewName[] = ["main", "subagent", "panel", "panel-list", "tasks"];
const FLAGS = ["scroll", "keep"] as const;
const VALUES = [
	"label",
	"repo",
	"entries",
	"subagents",
	"shells",
	"keys",
	"key-interval-ms",
	"delta-interval-ms",
	"deltas-per-turn",
	"cols",
	"rows",
	"warmup-ms",
	"views",
	"out",
	"profile-dir",
	"memory-file",
] as const;

const USAGE = `Usage: bun run scripts/perf/view-latency/benchmark.ts [options]

Starts a built Atomic CLI in a pseudo-terminal with a loopback model, launches background subagents and shells, and
measures key-to-paint latency in each view. Prints VIEWLAT-RESULT {...} and exits 0 when every view finished.

Options:
  --repo DIR                Built Atomic checkout to run (default: this checkout); needs packages/coding-agent/dist/cli.js
  --scroll                  Page through chats and move through lists instead of typing into the prompt
  --views LIST              Comma-separated views from ${VIEW_NAMES.join(", ")}
                            (default: main,panel-list,tasks,subagent with --scroll, else main,subagent,panel,tasks)
  --subagents N             Background subagents to launch (default 2)
  --shells N                Background shells to launch (default 2)
  --entries N               Entries in the seeded session (default 10000)
  --keys N                  Samples per view (default 160)
  --key-interval-ms N       Pause between keys (default 60)
  --delta-interval-ms N     Pause between a stream's model deltas (default 30)
  --deltas-per-turn N       Model deltas before each streaming turn's tool call (default 60)
  --cols N, --rows N        Terminal size (default 160 x 48)
  --warmup-ms N             Wait after the load starts before the first view (default 8000)
  --label TEXT              Name of the run in its results (default run)
  --out FILE                Also write the results as JSON to FILE
  --profile-dir DIR         Write a CPU profile of each process per view window to DIR
  --memory-file FILE        Append each process's memory at the end of each window to FILE, before and after a forced
                            full garbage collection
  --keep                    Keep the run's temporary folder
  -h, --help                Show this help
`;

class UsageError extends Error {}

/**
 * Where a path leads on disk: the real path of its deepest folder that exists, then the rest of it. The path is not
 * normalized first, so `..` after a linked folder leads where the disk takes it, and two spellings of one file through
 * a linked folder come out equal before the file exists. The benchmark creates, checks and writes each output at this
 * one path.
 */
function diskPath(path: string): string {
	let existing = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
	const rest: string[] = [];
	while (!existsSync(existing) && dirname(existing) !== existing) {
		rest.unshift(basename(existing));
		existing = dirname(existing);
	}
	return join(realpathSync.native(existing), ...rest);
}

/** Whether two paths name one file: the same place on disk, or, when both exist, the same file under another name. */
function sameFile(a: string, b: string): boolean {
	if (diskPath(a) === diskPath(b)) return true;
	if (!existsSync(a) || !existsSync(b)) return false;
	const [first, second] = [statSync(a), statSync(b)];
	return first.dev === second.dev && first.ino === second.ino;
}

function parseOptions(argv: readonly string[]): Options | "help" {
	if (argv.includes("-h") || argv.includes("--help")) return "help";
	const values = new Map<string, string>();
	const flags = new Set<string>();
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		const name = arg.startsWith("--") ? arg.slice(2) : undefined;
		if (name !== undefined && (FLAGS as readonly string[]).includes(name)) {
			flags.add(name);
			continue;
		}
		if (name === undefined || !(VALUES as readonly string[]).includes(name))
			throw new UsageError(`Unknown argument: ${arg}`);
		const given = argv[index + 1];
		if (given === undefined || given.startsWith("--")) throw new UsageError(`${arg} needs a value`);
		values.set(name, given);
		index++;
	}
	const number = (name: (typeof VALUES)[number], fallback: number): number => {
		const raw = values.get(name);
		if (raw === undefined) return fallback;
		const parsed = Number(raw);
		if (!Number.isFinite(parsed) || parsed < 0) throw new UsageError(`--${name} needs a non-negative number`);
		return parsed;
	};
	const scroll = flags.has("scroll");
	const given = (name: "out" | "memory-file" | "profile-dir") => {
		const value = values.get(name);
		return value === undefined ? undefined : diskPath(value);
	};
	const out = given("out");
	const memoryFile = given("memory-file");
	if (out !== undefined && memoryFile !== undefined && sameFile(out, memoryFile))
		throw new UsageError("--out and --memory-file need different files");
	const views = (values.get("views") ?? (scroll ? "main,panel-list,tasks,subagent" : "main,subagent,panel,tasks"))
		.split(",")
		.map((view) => {
			if (!(VIEW_NAMES as readonly string[]).includes(view))
				throw new UsageError(`Unknown view: ${view}. Choose from ${VIEW_NAMES.join(", ")}.`);
			return view as ViewName;
		});
	return {
		label: values.get("label") ?? "run",
		repo: resolve(values.get("repo") ?? join(scriptDir, "..", "..", "..")),
		entries: number("entries", 10_000),
		subagents: number("subagents", 2),
		shells: number("shells", 2),
		keys: number("keys", 160),
		keyIntervalMs: number("key-interval-ms", 60),
		deltaIntervalMs: number("delta-interval-ms", 30),
		deltasPerTurn: number("deltas-per-turn", 60),
		cols: number("cols", 160),
		rows: number("rows", 48),
		warmupMs: number("warmup-ms", 8_000),
		views,
		out,
		profileDir: given("profile-dir"),
		memoryFile,
		keep: flags.has("keep"),
		scroll,
	};
}

function stats(samples: readonly number[], missed: number): Stats {
	const sorted = [...samples].sort((a, b) => a - b);
	const at = (q: number): number => {
		if (sorted.length === 0) return Number.NaN;
		return Math.round((sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0) * 10) / 10;
	};
	return {
		count: sorted.length,
		missed,
		p50: at(0.5),
		p90: at(0.9),
		p95: at(0.95),
		p99: at(0.99),
		max: Math.round((sorted.at(-1) ?? Number.NaN) * 10) / 10,
	};
}

function randomWord(): string {
	let word = "vk";
	while (word.length < KEY_WORD_LENGTH) word += WORD_ALPHABET[Math.floor(Math.random() * WORD_ALPHABET.length)];
	return word;
}

const includes =
	(needle: string) =>
	(lines: readonly string[]): boolean =>
		lines.some((line) => line.includes(needle));

const TASK_LIST_HINT = "space peek";
const PANEL_HINT = "back to prompt";

function selectedAgent(lines: readonly string[]): string | undefined {
	for (const line of lines) {
		const match = /^\s*∀ .*\bVL-STREAM (u\d+)\b/.exec(line);
		if (match) return match[1];
	}
	return undefined;
}

function transcriptPosition(lines: readonly string[], stream: string): number | undefined {
	const marker = new RegExp(`\\bZQ${stream}x([0-9a-z]{5})\\b`);
	for (const line of lines) {
		const seed = /\bTurn (\d+)\b/.exec(line);
		if (seed?.[1] !== undefined) return Number(seed[1]);
		const launch = /\bAgent\([^)]*\bVL-STREAM u(\d+)\)/.exec(line);
		if (launch?.[1] !== undefined && stream === "m") return Number(launch[1]) + 36 ** 5;
		const delta = marker.exec(line);
		if (delta?.[1] !== undefined) return Number.parseInt(delta[1], 36) + 2 * 36 ** 5;
	}
	return undefined;
}

class Bench {
	private readonly options: Options;
	private readonly screen: BenchScreen;
	private readonly server: ViewLatencyModelServer;
	readonly writeKey: (data: string) => void;
	private readonly windowFile: string;
	private readonly loopFile: string;

	constructor(
		options: Options,
		screen: BenchScreen,
		server: ViewLatencyModelServer,
		writeKey: (data: string) => void,
		files: { window: string; loop: string },
	) {
		this.options = options;
		this.screen = screen;
		this.server = server;
		this.writeKey = writeKey;
		this.windowFile = files.window;
		this.loopFile = files.loop;
	}

	setWindow(name: string): void {
		writeFileSync(this.windowFile, name);
	}

	async waitForRequests(streams: readonly string[], timeoutMs: number, label: string): Promise<void> {
		const deadline = now() + timeoutMs;
		while (!streams.every((stream) => (this.server.requests.get(stream) ?? 0) > 0)) {
			if (now() > deadline) throw new Error(`timed out waiting for ${label}\n${this.screen.text()}`);
			await sleep(100);
		}
	}

	/** Types a slash command or prompt and submits it; a second Enter accepts an open completion first. */
	async submit(text: string): Promise<void> {
		this.writeKey(KEY.clearLine);
		this.writeKey(text);
		await this.screen.waitFor(includes(text), 10_000, `the composer to show ${text}`);
		await sleep(300);
		this.writeKey(KEY.enter);
		await sleep(600);
		if (this.screen.lines().some((line) => line.includes(`❯ ${text}`))) {
			this.writeKey(KEY.enter);
			await sleep(600);
		}
	}

	async typeIntoComposer(keys: number): Promise<{ samples: number[]; missed: number }> {
		const samples: number[] = [];
		let missed = 0;
		let typed = 0;
		while (typed < keys) {
			const word = randomWord();
			const pending = new Set<{ readonly prefix: string; readonly sentAt: number }>();
			const unsubscribe = this.screen.subscribe((lines, atMs) => {
				for (const probe of pending) {
					if (!includes(probe.prefix)(lines)) continue;
					pending.delete(probe);
					samples.push(atMs - probe.sentAt);
				}
			});
			for (let index = 1; index <= word.length; index++) {
				const sentAt = now();
				this.writeKey(word[index - 1] ?? "");
				if (index >= MIN_PROBE_PREFIX) {
					pending.add({ prefix: word.slice(0, index), sentAt });
					typed++;
				}
				await sleep(this.options.keyIntervalMs);
			}
			const deadline = now() + PROBE_TIMEOUT_MS;
			while (pending.size > 0 && now() < deadline) await sleep(20);
			missed += pending.size;
			unsubscribe();
			this.writeKey(KEY.clearLine);
			await this.screen.waitFor((lines) => !includes(word.slice(0, 6))(lines), 5_000, "the composer to clear");
			await sleep(this.options.keyIntervalMs);
		}
		return { samples, missed };
	}

	async moveTaskSelection(keys: number): Promise<{ samples: number[]; missed: number }> {
		let step = 0;
		let down = true;
		return this.repeatMoves(keys, () => {
			if (step === Math.max(1, Math.min(this.options.subagents - 2, 24))) {
				down = !down;
				step = 0;
			}
			step++;
			const before = selectedAgent(this.screen.lines());
			return this.moveToPaint(down ? KEY.down : KEY.up, (lines) => {
				const after = selectedAgent(lines);
				return after !== undefined && after !== before;
			});
		});
	}

	async followStream(stream: string): Promise<void> {
		this.writeKey(KEY.bottom);
		const marker = new RegExp(`\\bZQ${stream}x[0-9a-z]{5}\\b`);
		await this.screen.waitFor(
			(lines) => !includes("jump to bottom")(lines) && lines.some((line) => marker.test(line)),
			15_000,
			`the live stream ${stream} at the bottom`,
		);
	}

	async scrollTranscript(keys: number, stream: string): Promise<{ samples: number[]; missed: number }> {
		const move = (up: boolean) => {
			const before = transcriptPosition(this.screen.lines(), stream);
			return this.moveToPaint(up ? KEY.pageUp : KEY.pageDown, (lines) => {
				const after = transcriptPosition(lines, stream);
				return after !== undefined && (before === undefined ? up : up ? after < before : after > before);
			});
		};
		for (let page = 0; page < 2; page++) {
			if ((await move(true)) === undefined) {
				throw new Error(
					`Could not scroll away from the live stream ${stream} on page ${page + 1}\n${this.screen.text()}`,
				);
			}
		}
		return this.repeatMoves(keys, (index) => move(index % 2 === 0));
	}

	private async repeatMoves(
		keys: number,
		move: (index: number) => Promise<number | undefined>,
	): Promise<{ samples: number[]; missed: number }> {
		const samples: number[] = [];
		let missed = 0;
		for (let index = 0; index < keys; index++) {
			const moved = await move(index);
			if (moved === undefined) missed++;
			else samples.push(moved);
			await sleep(this.options.keyIntervalMs);
		}
		return { samples, missed };
	}

	private moveToPaint(key: string, changed: (lines: readonly string[]) => boolean): Promise<number | undefined> {
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				unsubscribe();
				resolve(undefined);
			}, PROBE_TIMEOUT_MS);
			const unsubscribe = this.screen.subscribe((lines, atMs) => {
				if (atMs < sentAt || !changed(lines)) return;
				clearTimeout(timer);
				unsubscribe();
				resolve(atMs - sentAt);
			});
			const sentAt = now();
			this.writeKey(key);
		});
	}

	workCounts(): { paints: number; emittedDeltas: number } {
		return { paints: this.screen.paints, emittedDeltas: this.server.markers.size };
	}

	/** Records the paint of every marker of `stream` sent after the call, until the returned stop function runs. */
	watchStream(stream: string | undefined, graceMs = 2_000): () => { samples: number[]; missed: number } {
		if (stream === undefined) return () => ({ samples: [], missed: 0 });
		const since = now();
		const painted = new Map<string, number>();
		const pattern = new RegExp(`ZQ${stream}x[0-9a-z]{5}`, "g");
		const unsubscribe = this.screen.subscribe((lines, atMs) => {
			for (const line of lines) {
				for (const match of line.matchAll(pattern)) {
					const marker = match[0];
					if (painted.has(marker)) continue;
					const emitted = this.server.markers.get(marker);
					if (emitted === undefined || emitted.atMs < since) continue;
					painted.set(marker, atMs - emitted.atMs);
				}
			}
		});
		return () => {
			unsubscribe();
			const until = now() - graceMs;
			let missed = 0;
			for (const [marker, emitted] of this.server.markers) {
				if (emitted.stream === stream && emitted.atMs >= since && emitted.atMs < until && !painted.has(marker)) {
					missed++;
				}
			}
			return { samples: [...painted.values()], missed };
		};
	}

	loopWindows(window: string): LoopWindow[] {
		let text = "";
		try {
			text = readFileSync(this.loopFile, "utf8");
		} catch {
			return [];
		}
		return text
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as LoopWindow & { window: string })
			.filter((entry) => entry.window === window)
			.map(({ role, window: name, p50, p99, max, mean, busy, cpuMs }) => ({
				role,
				window: name,
				p50,
				p99,
				max,
				mean,
				busy,
				cpuMs,
			}));
	}

	streamOnScreen(): string | undefined {
		const counts = new Map<string, number>();
		for (const line of this.screen.lines()) {
			for (const match of line.matchAll(/ZQ(\w+?)x[0-9a-z]{5}/g)) {
				const stream = match[1] ?? "";
				counts.set(stream, (counts.get(stream) ?? 0) + 1);
			}
		}
		return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
	}
}

async function measureView(bench: Bench, view: ViewName, options: Options, screen: BenchScreen): Promise<ViewResult> {
	await enterView(bench, view, screen);
	await sleep(1_500);
	const list = view === "tasks" || view === "panel-list";
	const stream = list ? undefined : view === "main" ? "m" : bench.streamOnScreen();
	if (!list && stream === undefined) throw new Error(`no stream is painted in the ${view} view`);
	const window = `${options.label}-${view}`;
	bench.setWindow(window);
	await sleep(300);
	if (options.scroll && stream !== undefined) await bench.followStream(stream);
	const stopStream = bench.watchStream(stream, options.scroll ? 500 : undefined);
	if (options.scroll && stream !== undefined) await sleep(2_500);
	const streamedBeforeScroll = options.scroll ? stopStream() : undefined;
	const before = bench.workCounts();
	const startedAt = now();
	const keys = list
		? await bench.moveTaskSelection(options.keys)
		: options.scroll && stream !== undefined
			? await bench.scrollTranscript(options.keys, stream)
			: await bench.typeIntoComposer(options.keys);
	const inputWindowMs = Math.round(now() - startedAt);
	const after = bench.workCounts();
	const streamed = streamedBeforeScroll ?? stopStream();
	bench.setWindow(`${window}-leave`);
	await sleep(400);
	await leaveView(bench, view, screen);
	return {
		keystroke: stats(keys.samples, keys.missed),
		stream: stream === undefined ? undefined : stats(streamed.samples, streamed.missed),
		loop: bench.loopWindows(window),
		paints: after.paints - before.paints,
		emittedDeltas: after.emittedDeltas - before.emittedDeltas,
		inputWindowMs,
	};
}

async function enterView(bench: Bench, view: ViewName, screen: BenchScreen): Promise<void> {
	switch (view) {
		case "main":
			return;
		case "subagent":
			await bench.submit("/tasks");
			await screen.waitFor(includes(TASK_LIST_HINT), 15_000, "the task list");
			await sleep(500);
			bench.writeKey(KEY.enter);
			await screen.waitFor(includes("← main chat"), 15_000, "the subagent chat");
			return;
		case "panel":
		case "panel-list":
			bench.writeKey(KEY.down);
			await screen.waitFor(includes(PANEL_HINT), 15_000, "the agent panel");
			for (let row = 0; row < 8 && selectedAgent(screen.lines()) === undefined; row++) {
				bench.writeKey(KEY.down);
				await sleep(300);
			}
			if (selectedAgent(screen.lines()) === undefined) throw new Error("no subagent row in the agent panel");
			if (view === "panel") {
				bench.writeKey(KEY.enter);
				await screen.waitFor(includes("← main chat"), 15_000, "the subagent chat opened from the agent panel");
			}
			return;
		case "tasks":
			await bench.submit("/tasks");
			await screen.waitFor(includes(TASK_LIST_HINT), 15_000, "the task list");
			return;
	}
}

async function leaveView(bench: Bench, view: ViewName, screen: BenchScreen): Promise<void> {
	switch (view) {
		case "main":
			return;
		case "subagent":
			bench.writeKey(KEY.left);
			await screen.waitFor((lines) => !includes("← main chat")(lines), 15_000, "leaving the subagent chat");
			if (!includes(TASK_LIST_HINT)(screen.lines())) return;
			bench.writeKey(KEY.escape);
			await screen.waitFor((lines) => !includes(TASK_LIST_HINT)(lines), 15_000, "the main chat");
			return;
		case "panel":
			bench.writeKey(KEY.left);
			await screen.waitFor((lines) => !includes("← main chat")(lines), 15_000, "leaving the subagent chat");
			if (includes(PANEL_HINT)(screen.lines())) {
				bench.writeKey(KEY.escape);
				await screen.waitFor((lines) => !includes(PANEL_HINT)(lines), 15_000, "the main chat");
			}
			return;
		case "panel-list":
			bench.writeKey(KEY.escape);
			await screen.waitFor((lines) => !includes(PANEL_HINT)(lines), 15_000, "the main chat");
			return;
		case "tasks":
			bench.writeKey(KEY.escape);
			await screen.waitFor((lines) => !includes(TASK_LIST_HINT)(lines), 15_000, "the main chat");
			return;
	}
}

/** The options, or none after printing help or a usage error. */
function optionsOrUsage(argv: readonly string[]): Options | undefined {
	let parsed: Options | "help";
	try {
		parsed = parseOptions(argv);
	} catch (error) {
		if (!(error instanceof UsageError)) throw error;
		process.stderr.write(`${error.message}\n\n${USAGE}`);
		process.exitCode = 2;
		return undefined;
	}
	if (parsed === "help") {
		process.stdout.write(USAGE);
		return undefined;
	}
	if (!existsSync(join(parsed.repo, "packages", "coding-agent", "dist", "cli.js"))) {
		process.stderr.write(
			`No built CLI in ${parsed.repo}: run \`npm ci --ignore-scripts && npm run build\` there, or pass --repo DIR.\n\n${USAGE}`,
		);
		process.exitCode = 2;
		return undefined;
	}
	return parsed;
}

async function main(): Promise<void> {
	const options = optionsOrUsage(process.argv.slice(2));
	if (options === undefined) return;
	const root = mkdtempSync(join(tmpdir(), "atomic-viewlat-"));
	const dirs = createDirectories(root);
	const distIndex = join(options.repo, "packages", "coding-agent", "dist", "index.js");
	const cli = join(options.repo, "packages", "coding-agent", "dist", "cli.js");
	const shellCommand = "while :; do echo shell-line-$RANDOM; sleep 0.05; done";
	const server = new ViewLatencyModelServer({
		deltaIntervalMs: options.deltaIntervalMs,
		deltasPerTurn: options.deltasPerTurn,
		subagents: options.subagents,
		shells: options.shells,
		shellCommand,
		subagentName: SUBAGENT_NAME,
		readPath: dirs.readPath,
		now,
	});
	const port = await server.listen();
	writeAgentConfiguration(dirs, port);
	const seedStarted = now();
	const sessionId = seedSession(dirs, distIndex, options.entries, join(scriptDir, "seed-session.mjs"));
	process.stderr.write(`seeded ${options.entries} entries in ${Math.round(now() - seedStarted)} ms\n`);

	const windowFile = join(root, "window");
	const loopFile = join(root, "loop.jsonl");
	if (options.profileDir) mkdirSync(options.profileDir, { recursive: true });
	if (options.memoryFile) {
		mkdirSync(dirname(options.memoryFile), { recursive: true });
		writeFileSync(options.memoryFile, "");
	}
	const env = benchEnvironment(dirs, {
		NODE_OPTIONS: `--import=${pathToFileURL(join(scriptDir, "loop-monitor.mjs")).href}`,
		VIEWLAT_WINDOW_FILE: windowFile,
		VIEWLAT_LOOP_FILE: loopFile,
		// Empty when off, so a value inherited from the benchmark's own environment can't turn either on.
		VIEWLAT_PROFILE_DIR: options.profileDir ?? "",
		VIEWLAT_MEMORY_FILE: options.memoryFile ?? "",
	});
	const screen = new BenchScreen(options.cols, options.rows);
	const pty = startPty({
		argv: ["node", cli, "--session", sessionId],
		cwd: dirs.project,
		env,
		cols: options.cols,
		rows: options.rows,
		now,
		onData: (chunk, atMs) => screen.feed(chunk, atMs),
	});
	// Windows' pseudo-console answers the application's terminal queries itself; a second answer would arrive as typing.
	if (process.platform !== "win32") screen.onReply((data) => pty.write(data));
	const bench = new Bench(options, screen, server, (data) => pty.write(data), { window: windowFile, loop: loopFile });
	const results: Partial<Record<ViewName, ViewResult>> = {};
	try {
		await screen.waitFor(includes("viewlat-model"), 120_000, "the main chat");
		await sleep(2_000);
		await bench.submit("VL-LAUNCH");
		const subagentStreams = Array.from({ length: options.subagents }, (_, index) => `u${index}`);
		await bench.waitForRequests(subagentStreams, 120_000, "every subagent to stream");
		await screen.waitFor(includes("Load launched."), 60_000, "the launch turn to end");
		await bench.submit("VL-STREAM m");
		await bench.waitForRequests(["m"], 60_000, "the main chat to stream");
		await sleep(options.warmupMs);
		for (const view of options.views) {
			results[view] = await measureView(bench, view, options, screen);
			process.stderr.write(`${view}: ${JSON.stringify(results[view])}\n`);
		}
		bench.setWindow("end");
		await sleep(500);
	} finally {
		pty.kill();
		await Promise.race([pty.exited, sleep(5_000)]);
		await server.close();
		if (!options.keep) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
	const summary = {
		label: options.label,
		platform: process.platform,
		entries: options.entries,

		subagents: options.subagents,
		shells: options.shells,
		keys: options.keys,
		interaction: options.scroll ? "scroll" : "typing",
		keyIntervalMs: options.keyIntervalMs,
		deltaIntervalMs: options.deltaIntervalMs,
		deltasPerTurn: options.deltasPerTurn,
		cols: options.cols,
		rows: options.rows,
		results,
	};
	const text = `${JSON.stringify(summary, null, 2)}\n`;
	process.stdout.write(`VIEWLAT-RESULT ${JSON.stringify(summary)}\n`);
	// Checked again now that the memory file exists: another letter case on a case-insensitive disk only shows here.
	if (options.out && options.memoryFile && sameFile(options.out, options.memoryFile)) {
		process.stderr.write(
			`--out ${options.out} is the --memory-file, so the summary was not written to it; it is in the VIEWLAT-RESULT line. Give --out a file of its own.\n`,
		);
		process.exit(1);
	}
	if (options.out) writeFileSync(options.out, text);
	process.exit(0);
}

await main();
