#!/usr/bin/env bun
/**
 * Resumes the same session again and again on one machine, in several scenarios, and reports how long each step of
 * every resume took. The first resume of a scenario is reported apart from the later ("warm") ones: a step that takes
 * as long on a warm resume as on the first repeats work nothing changed.
 *
 *   bun run scripts/perf/resume-scenarios/benchmark.ts --atomic packages/coding-agent/dist/cli.js --runs 5
 *   bun run scripts/perf/resume-scenarios/benchmark.ts --atomic <cli.js> --scenario base,missing --out /tmp/resume.md
 *
 * Steps come from `ATOMIC_TIMING=1` records, which `ATOMIC_STARTUP_TRACE` collects from the process and from an
 * interactive start's engine; see README.md for the scenarios and the steps.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createScenarioFixture, type PostgresTarget, type ScenarioFixture } from "./fixtures.ts";

/** How a scenario resumes the session. */
type ResumeKind = "print" | "continue" | "interactive" | "switch" | "fork-child";
/** What happens to the checkouts around the resumes. */
type CheckoutState = "match" | "edited" | "missing" | "pooled";

interface Scenario {
	readonly name: string;
	readonly kind: ResumeKind;
	readonly state: CheckoutState;
	readonly files: number;
	readonly lfsFiles: number;
	readonly checkouts: number;
	readonly entries: number;
	readonly subagents: number;
	readonly blueprint: boolean;
	readonly postgres: boolean;
}

const BASE: Scenario = {
	name: "base",
	kind: "print",
	state: "match",
	files: 300,
	lfsFiles: 0,
	checkouts: 1,
	entries: 60,
	subagents: 0,
	blueprint: false,
	postgres: false,
};

/** The base scenario, then one dimension changed at a time, then the combinations that matter most. */
const SCENARIOS: readonly Scenario[] = [
	BASE,
	{ ...BASE, name: "continue", kind: "continue" },
	{ ...BASE, name: "interactive", kind: "interactive" },
	{ ...BASE, name: "switch", kind: "switch" },
	{ ...BASE, name: "fork-child", kind: "fork-child" },
	{ ...BASE, name: "edited", state: "edited" },
	{ ...BASE, name: "missing", state: "missing" },
	{ ...BASE, name: "pooled", state: "pooled" },
	{ ...BASE, name: "large-repo", files: 50_000 },
	{ ...BASE, name: "lfs", lfsFiles: 200 },
	{ ...BASE, name: "long-history", entries: 50_000 },
	{ ...BASE, name: "4-checkouts", checkouts: 4 },
	{ ...BASE, name: "6-subagents", subagents: 6 },
	{ ...BASE, name: "postgres", postgres: true },
	{ ...BASE, name: "blueprint", blueprint: true },
	{ ...BASE, name: "large-4-checkouts", files: 50_000, checkouts: 4 },
	{ ...BASE, name: "large-missing", files: 50_000, state: "missing" },
	{ ...BASE, name: "blueprint-missing", blueprint: true, state: "missing" },
	{ ...BASE, name: "long-missing", entries: 50_000, state: "missing" },
	{ ...BASE, name: "interactive-missing", kind: "interactive", state: "missing" },
	{ ...BASE, name: "interactive-large-4", kind: "interactive", files: 50_000, checkouts: 4 },
];

interface Options {
	readonly atomic: string;
	/** Another build to measure the same way, each scenario on fixtures of its own, before `atomic`. */
	readonly baseline?: string;
	/** How long to wait between two resumes of a scenario. */
	readonly pauseMs: number;
	readonly runs: number;
	readonly scenarios: readonly Scenario[];
	readonly work: string;
	readonly out?: string;
	readonly postgres?: PostgresTarget;
	readonly keep: boolean;
}

function parseOptions(argv: readonly string[]): Options {
	const value = (name: string): string | undefined => {
		const index = argv.indexOf(`--${name}`);
		return index === -1 ? undefined : argv[index + 1];
	};
	const atomic = value("atomic");
	if (atomic === undefined) throw new Error("--atomic <path to dist/cli.js> is required");
	const names = value("scenario")?.split(",");
	const scenarios = names ? SCENARIOS.filter((scenario) => names.includes(scenario.name)) : SCENARIOS;
	if (names && scenarios.length !== names.length) throw new Error(`unknown scenario in ${names.join(",")}`);
	const postgresUrl = value("postgres-url") ?? process.env.ATOMIC_BENCH_POSTGRES_URL;
	return {
		atomic: resolve(atomic),
		...(value("baseline") === undefined ? {} : { baseline: resolve(value("baseline")!) }),
		runs: Number(value("runs") ?? "5"),
		pauseMs: Number(value("pause-ms") ?? "0"),
		scenarios,
		work: resolve(value("work") ?? join(tmpdir(), `atomic-resume-scenarios-${process.pid}`)),
		...(value("out") === undefined ? {} : { out: resolve(value("out")!) }),
		...(postgresUrl
			? {
					postgres: {
						url: postgresUrl,
						passwordEnv: "ATOMIC_BENCH_POSTGRES_PASSWORD",
						adapter: resolve(import.meta.dirname, "../../../packages/storage-postgres/postgres.js"),
					},
				}
			: {}),
		keep: argv.includes("--keep"),
	};
}

/** An OpenAI-compatible provider that answers every request at once with "ok". */
async function startProvider(): Promise<Server> {
	const server = createServer((request, response) => {
		request.resume();
		request.on("end", () => {
			response.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (body: object) => response.write(`data: ${JSON.stringify(body)}\n\n`);
			const base = { id: "bench", object: "chat.completion.chunk", created: 0, model: "benchmark-model" };
			chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] });
			chunk({
				...base,
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			});
			response.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return server;
}

/** One step's time in one process of one resume. */
type Steps = Map<string, number>;

interface Sample {
	readonly wallMs: number;
	readonly steps: Steps;
}

interface TraceLine {
	readonly label?: string;
	readonly timing?: string;
	readonly namespace?: string;
	readonly ms?: number;
	readonly epochMs: number;
	readonly pid: number;
}

/**
 * The steps of the trace lines between `from` and `to` (epoch ms): `H:` the process that ran `main` first, `E:` an
 * interactive start's engine. A step recorded more than once in a process, as each checkout's comparison is, is summed.
 */
function stepsOf(trace: string, from = 0, to = Number.POSITIVE_INFINITY): Steps {
	const steps: Steps = new Map();
	if (!existsSync(trace)) return steps;
	const lines = readFileSync(trace, "utf8")
		.trim()
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as TraceLine);
	const start = lines[0]?.epochMs ?? 0;
	const mains = [...new Set(lines.filter((line) => line.label === "main-entry").map((line) => line.pid))];
	const role = (pid: number) => (pid === mains[0] ? "H" : pid === mains[1] ? "E" : undefined);
	for (const line of lines) {
		if (line.epochMs < from || line.epochMs > to) continue;
		const who = role(line.pid);
		if (who === undefined) continue;
		if (line.timing !== undefined && line.ms !== undefined) {
			const key = `${who}:${line.namespace}/${line.timing}`;
			steps.set(key, (steps.get(key) ?? 0) + line.ms);
		} else if (line.label !== undefined && !steps.has(`${who}@${line.label}`)) {
			steps.set(`${who}@${line.label}`, line.epochMs - start);
		}
	}
	return steps;
}

/** `value` as one word of a POSIX shell command. */
function shellQuoted(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

class ScenarioRun {
	private readonly env: NodeJS.ProcessEnv;
	readonly trace: string;

	constructor(
		private readonly options: Options,
		private readonly fixture: ScenarioFixture,
		private readonly scenario: Scenario,
		private readonly dir: string,
	) {
		this.trace = join(dir, "trace.jsonl");
		this.env = {
			...process.env,
			ATOMIC_CODING_AGENT_DIR: fixture.agentDir,
			ATOMIC_OFFLINE: "1",
			ATOMIC_SKIP_VERSION_CHECK: "1",
			ATOMIC_TELEMETRY: "0",
			ATOMIC_TIMING: "1",
			ATOMIC_STARTUP_TRACE: this.trace,
			NO_COLOR: "1",
			TERM: "xterm-256color",
		};
	}

	/** Where the resume starts: the project, or the fixture's directory once the project is gone. */
	private get cwd(): string {
		return existsSync(this.fixture.project) ? this.fixture.project : this.dir;
	}

	private args(sessionId = this.fixture.sessionId): string[] {
		switch (this.scenario.kind) {
			case "continue":
				return ["--continue", "-p", "hello"];
			case "fork-child":
				return ["--session", this.fixture.forkId, "-p", "hello"];
			case "interactive":
				return ["--session", sessionId];
			default:
				return ["--session", sessionId, "-p", "hello"];
		}
	}

	/** Runs one resume in its own process and reads its steps. The provider answers meanwhile, in this process. */
	async runProcess(sessionId?: string): Promise<Sample> {
		rmSync(this.trace, { force: true });
		const start = performance.now();
		const args = [this.options.atomic, ...this.args(sessionId)];
		const child =
			this.scenario.kind === "interactive"
				? spawn("script", ["-qec", `${["node", ...args].map(shellQuoted).join(" ")} 2>/dev/null`, "/dev/null"], {
						cwd: this.cwd,
						env: { ...this.env, ATOMIC_STARTUP_BENCHMARK: "1" },
						stdio: "ignore",
					})
				: spawn("node", args, { cwd: this.cwd, env: this.env, stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (data: string) => {
			stderr = (stderr + data).slice(-4000);
		});
		const code = await new Promise<number | null>((done) => child.on("close", done));
		const wallMs = performance.now() - start;
		if (code !== 0 || stderr.includes("failed:")) throw new Error(`resume exited ${code}: ${stderr.slice(-2000)}`);
		return { wallMs, steps: stepsOf(this.trace) };
	}

	/** Changes what the state asks for before resume `run` (0 is the first). */
	prepare(run: number): void {
		if (this.scenario.state === "edited" && run > 0) {
			writeFileSync(join(this.fixture.project, "src", "module-0", "file-0.ts"), `export const edited = ${run};\n`);
			writeFileSync(join(this.fixture.project, `untracked-${run}.txt`), `${run}\n`);
		}
	}

	/** The checkouts leave this machine: a resume restores them into worktrees of its own. */
	removeCheckouts(): void {
		for (const checkout of [...this.fixture.checkouts].reverse()) renameSync(checkout, `${checkout}.gone`);
	}
}

/** `runs` switches to the session in one long-running RPC process, each after starting a new session. */
async function runSwitches(run: ScenarioRun, options: Options, cwd: string, env: NodeJS.ProcessEnv, id: string) {
	rmSync(run.trace, { force: true });
	const child = spawn("node", [options.atomic, "--mode", "rpc"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
	let buffer = "";
	const waiting = new Map<string, (value: { success: boolean; error?: string }) => void>();
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (data: string) => {
		buffer += data;
		for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			try {
				const message = JSON.parse(line) as { type?: string; id?: string; success?: boolean; error?: string };
				if (message.type === "response" && message.id !== undefined) waiting.get(message.id)?.(message as never);
			} catch {
				// Not a JSON line.
			}
		}
	});
	let next = 0;
	const send = (command: object) =>
		new Promise<{ success: boolean; error?: string }>((done) => {
			const commandId = `bench-${next++}`;
			waiting.set(commandId, done);
			child.stdin.write(`${JSON.stringify({ ...command, id: commandId })}\n`);
		});
	const samples: Sample[] = [];
	try {
		await send({ type: "get_state" });
		for (let index = 0; index < options.runs; index++) {
			if (index > 0) await new Promise((done) => setTimeout(done, options.pauseMs));
			run.prepare(index);
			await send({ type: "new_session" });
			const from = Date.now();
			const start = performance.now();
			const response = await send({ type: "switch_session", sessionId: id });
			const wallMs = performance.now() - start;
			if (!response.success) throw new Error(`switch_session failed: ${response.error}`);
			await new Promise((done) => setTimeout(done, 300));
			samples.push({ wallMs, steps: stepsOf(run.trace, from, Date.now()) });
		}
	} finally {
		child.kill("SIGTERM");
	}
	return samples;
}

async function runScenario(options: Options, scenario: Scenario, port: number): Promise<Sample[]> {
	const dir = join(options.work, scenario.name);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const fixture = await createScenarioFixture({
		dir,
		files: scenario.files,
		lfsFiles: scenario.lfsFiles,
		checkouts: scenario.checkouts,
		entries: scenario.entries,
		subagents: scenario.subagents,
		blueprint: scenario.blueprint,
		port,
		secondSession: scenario.state === "pooled",
		sharedCache: join(options.work, "cache"),
		...(scenario.postgres && options.postgres ? { postgres: options.postgres } : {}),
	});
	const run = new ScenarioRun(options, fixture, scenario, dir);
	// A checkout a session resumes in has been there a while: the first resume finds it as later ones do.
	await new Promise((done) => setTimeout(done, options.pauseMs));
	if (scenario.state === "missing" || scenario.state === "pooled") run.removeCheckouts();
	// Another session restores the same snapshots first and closes: its worktrees stay in the pool, idle.
	if (scenario.state === "pooled" && fixture.secondSessionId) await run.runProcess(fixture.secondSessionId);
	if (scenario.kind === "switch") {
		const env = {
			...process.env,
			ATOMIC_CODING_AGENT_DIR: fixture.agentDir,
			ATOMIC_OFFLINE: "1",
			ATOMIC_SKIP_VERSION_CHECK: "1",
			ATOMIC_TELEMETRY: "0",
			ATOMIC_TIMING: "1",
			ATOMIC_STARTUP_TRACE: run.trace,
		};
		return runSwitches(run, options, existsSync(fixture.project) ? fixture.project : dir, env, fixture.sessionId);
	}
	const samples: Sample[] = [];
	for (let index = 0; index < options.runs; index++) {
		if (index > 0) await new Promise((done) => setTimeout(done, options.pauseMs));
		run.prepare(index);
		samples.push(await run.runProcess());
	}
	return samples;
}

function percentile(values: readonly number[], p: number): number | undefined {
	if (values.length === 0) return undefined;
	const sorted = [...values].sort((left, right) => left - right);
	return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** The steps every table shows first, in the order a resume runs them; any other step follows. */
const STEP_ORDER = [
	"resume/store",
	"resume/claim",
	"resume/find recent",
	"resume/session read",
	"resume/fork",
	"resume/prepare",
	"resume/hold worktrees",
	"resume/adopt captures",
	"resume/carried work",
	"resume/set aside",
	"resume/snapshot records",
	"resume/compare own checkout",
	"resume/return to checkout",
	"resume/compare others",
	"resume/compare recorded",
	"resume/compare",
	"resume/verify locate",
	"resume/verify tree",
	"resume/verify env",
	"resume/restore",
	"resume/reopen session",
	"resume/blueprints",
	"main/createSessionManager",
	"main/createAgentSessionRuntime",
	"extensions/session_start",
	"resume/subagent restore",
];

function stepRank(key: string): number {
	const step = key.replace(/^[HE][:@]/, "");
	const index = STEP_ORDER.indexOf(step);
	return (key[0] === "E" ? 100 : 0) + (index === -1 ? 50 : index) + (key[1] === "@" ? 200 : 0);
}

function format(ms: number | undefined): string {
	return ms === undefined ? "" : Math.round(ms).toString();
}

/** Points in time the tables show, from process start. */
const MARKS = [
	"session-opened",
	"interactive-engine-spawn",
	"runtime-created",
	"startup-coherent",
	"engine-resources-ready",
	"chat-output-release",
	"before-provider-request",
];

function shown(key: string): boolean {
	const step = key.slice(2);
	return key[1] === "@" ? MARKS.includes(step) : STEP_ORDER.includes(step);
}

function table(scenario: Scenario, samples: readonly Sample[], label = ""): string {
	const keys = [...new Set(samples.flatMap((sample) => [...sample.steps.keys()]))]
		.filter(shown)
		.sort((left, right) => stepRank(left) - stepRank(right));
	const warm = samples.slice(1);
	const describe = (Object.entries(scenario) as [string, unknown][])
		.filter(([key]) => key !== "name")
		.map(([key, value]) => `${key}=${value}`)
		.join(" ");
	const rows = [
		`### ${scenario.name}${label === "" ? "" : ` (${label})`}`,
		"",
		describe,
		"",
		"| step (ms) | 1st | 2nd | 3rd | warm median | warm p90 |",
		"| --- | ---: | ---: | ---: | ---: | ---: |",
	];
	const row = (label: string, pick: (sample: Sample) => number | undefined) => {
		const values = warm.map(pick).filter((value): value is number => value !== undefined);
		rows.push(
			`| ${label} | ${[samples[0], samples[1], samples[2]].map((sample) => format(sample && pick(sample))).join(" | ")} | ${format(percentile(values, 50))} | ${format(percentile(values, 90))} |`,
		);
	};
	row("wall", (sample) => sample.wallMs);
	for (const key of keys) row(key, (sample) => sample.steps.get(key));
	return `${rows.join("\n")}\n`;
}

const options = parseOptions(process.argv.slice(2));
mkdirSync(options.work, { recursive: true });
const provider = await startProvider();
const port = (provider.address() as AddressInfo).port;
const report: string[] = [
	`# Resume scenarios: ${options.runs} resumes each, the first apart from the warm ones`,
	"",
	"`H:` the resuming process, `E:` an interactive start's engine; `@` marks a point in time from process start.",
	"A step recorded several times in one resume (each checkout's comparison) is summed.",
	"",
];
try {
	for (const scenario of options.scenarios) {
		if (scenario.postgres && !options.postgres) {
			report.push(`### ${scenario.name}\n\nskipped: no --postgres-url\n`);
			continue;
		}
		if (scenario.kind === "continue" && (scenario.state === "missing" || scenario.state === "pooled")) continue;
		process.stderr.write(`scenario ${scenario.name}...\n`);
		try {
			const targets: [string, string][] = [
				...(options.baseline === undefined ? [] : [["baseline", options.baseline] as [string, string]]),
				[options.baseline === undefined ? "" : "this build", options.atomic],
			];
			for (const [label, atomic] of targets) {
				const samples = await runScenario({ ...options, atomic }, scenario, port);
				const section = table(scenario, samples, label);
				report.push(section);
				process.stdout.write(`${section}\n`);
			}
		} catch (error) {
			report.push(`### ${scenario.name}\n\nfailed: ${error instanceof Error ? error.message : String(error)}\n`);
			process.stderr.write(`scenario ${scenario.name} failed: ${String(error)}\n`);
		}
		if (!options.keep) rmSync(join(options.work, scenario.name), { recursive: true, force: true });
	}
} finally {
	provider.close();
	if (options.out) writeFileSync(options.out, report.join("\n"));
	if (!options.keep) rmSync(options.work, { recursive: true, force: true });
}
