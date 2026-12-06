#!/usr/bin/env bun
/**
 * Subagent start / fork / resume latency under load: the built CLI in RPC mode, a scripted loopback model, `--busy` busy
 * background subagents, and one child with a long history of large tool outputs. Once the load runs, the parent issues
 * probes one at a time: a fresh launch, a fork launch, and a resume of the long child. Each probe is timed from the end
 * of the parent's response that carries the call to the probe's first model request.
 *
 *   bun run scripts/perf/subagent-start/run.ts --bin <atomic> --label <name> --busy 50 --rounds 5 --root <dir> --out <dir>
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { StartModelServer } from "./model-server.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2)
	args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const missing = ["bin", "root", "out"].filter((name) => !args.get(name));
if (missing.length > 0) {
	process.stderr.write(
		`Missing ${missing.map((name) => `--${name}`).join(", ")}. See scripts/perf/subagent-start/README.md, for example:\n` +
			"  bun run scripts/perf/subagent-start/run.ts --bin packages/coding-agent/dist/atomic --busy 100 --root /tmp/subagent-start/run --out /tmp/subagent-start-results/run\n",
	);
	process.exit(2);
}
// The CLI runs in the generated project: a path is taken from where this script was started, a bare name from PATH.
const binArg = args.get("bin")!;
const bin = /[\\/]/.test(binArg) ? resolve(binArg) : binArg;
const label = args.get("label") ?? "run";
const busy = Number(args.get("busy") ?? 0);
const rounds = Number(args.get("rounds") ?? 5);
const bigTurns = Number(args.get("big-turns") ?? 300);
const bigBytes = Number(args.get("big-bytes") ?? 24_000);
const files = Number(args.get("files") ?? 2000);
const worktrees = Number(args.get("worktrees") ?? 0);
const kinds = (args.get("kinds") ?? "new,fork,resume").split(",");
const root = resolve(args.get("root")!);
const out = resolve(args.get("out")!);
const extraEnv = args.get("env") ?? "";
const home = join(root, "home");
const tmp = join(root, "tmp");
const project = join(root, "project");
const agentDir = join(home, ".atomic", "agent");
for (const dir of [join(agentDir, "agents"), tmp, out, project]) mkdirSync(dir, { recursive: true });
const eventsFile = join(out, "events.jsonl");
const log = (text: string): void => {
	process.stderr.write(`${new Date().toISOString()} ${text}\n`);
	appendFileSync(join(out, "driver.log"), `${new Date().toISOString()} ${text}\n`);
};
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// A project with `files` tracked files and `worktrees` linked worktrees.
const sh = (cmd: string, cwd = project) => {
	const result = Bun.spawnSync(["bash", "-c", cmd], { cwd, env: { ...process.env, HOME: home } });
	if (result.exitCode !== 0) throw new Error(`${cmd}: ${result.stderr.toString()}`);
};
sh(`git init -q -b main && git config user.email b@example.com && git config user.name bench`);
for (let index = 0; index < files; index++) {
	const dir = join(project, "src", `m${Math.floor(index / 100)}`);
	if (index % 100 === 0) mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `f${index % 100}.ts`), `export const v${index} = ${index};\n`);
}
writeFileSync(join(project, "NOTES.md"), "# Notes\n\nA short file the agents read between turns.\n");
const line = "the build passed; moving to the next file in the queue and checking the module tests again\n";
writeFileSync(join(project, "big.txt"), line.repeat(Math.ceil(bigBytes / line.length)).slice(0, bigBytes));
sh(`git add -A && git commit -q -m init`);
for (let w = 0; w < worktrees; w++) sh(`git worktree add -q ../wt${w} -b wt${w}`);

const server = new StartModelServer({
	busy,
	bigTurns,
	// One shell word, whatever the path holds.
	bigCommand: `cat '${join(project, "big.txt").replaceAll("'", "'\\''")}'`,
	readPath: join(project, "NOTES.md"),
	deltas: Number(args.get("busy-deltas") ?? 3),
	deltaIntervalMs: Number(args.get("busy-interval") ?? 300),
	msgEvery: 10,
	eventsFile,
});
const port = await server.listen();
const provider = {
	baseUrl: `http://127.0.0.1:${port}/v1`,
	api: "openai-completions",
	apiKey: "ssp",
	models: [
		{
			id: "ssp-model",
			name: "ssp-model",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 20_000_000,
			maxTokens: 4096,
		},
	],
};
writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { ssp: provider } }));
writeFileSync(
	join(agentDir, "settings.json"),
	JSON.stringify({
		defaultProvider: "ssp",
		defaultModel: "ssp-model",
		lastChangelogVersion: "999.0.0",
		firstRunOnboardingStartedVersion: "0.0.0",
		onboardedVersion: "0.0.0",
		quietStartup: true,
		sessionSummary: { enabled: false },
		compaction: { enabled: false },
		enableInstallTelemetry: false,
		cacheWarming: "off",
	}),
);
const agent = (name: string, role: string, tools: string, context = "fresh") =>
	writeFileSync(
		join(agentDir, "agents", `${name}.md`),
		[
			"---",
			`name: ${name}`,
			`description: Benchmark ${role} agent.`,
			"systemPromptMode: replace",
			"inheritProjectContext: false",
			"inheritSkills: false",
			`tools: ${tools}`,
			"model: ssp/ssp-model",
			`defaultContext: ${context}`,
			"---",
			"",
			`SSPROLE=${role} Work through the queue.`,
			"",
		].join("\n"),
	);
agent("ssp-busy", "busy", "read, bash, contact_supervisor, intercom");
agent("ssp-big", "big", "read, bash, contact_supervisor, intercom");
agent("ssp-probe", "probe", "read, bash, contact_supervisor, intercom");

const env: Record<string, string> = {};
for (const [name, value] of Object.entries(process.env)) {
	if (value === undefined || name.startsWith("ATOMIC_") || name === "CI") continue;
	env[name] = value;
}
Object.assign(env, {
	HOME: home,
	TMPDIR: tmp,
	ATOMIC_OFFLINE: "1",
	ATOMIC_SKIP_VERSION_CHECK: "1",
	ATOMIC_TELEMETRY: "0",
	ATOMIC_EVENT_LOOP_BLOCK_MS: "100",
	ATOMIC_EVENT_LOOP_BLOCK_LOG: join(out, "event-loop-blocks.jsonl"),
	CI: "0",
});
for (const pair of extraEnv.split(",").filter(Boolean)) {
	const [name, ...rest] = pair.split("=");
	env[name!] = rest.join("=");
}

const child = spawn(bin, ["--mode", "rpc"], { cwd: project, env, stdio: ["pipe", "pipe", "pipe"] });
let exited: number | null | undefined;
child.on("exit", (code) => {
	exited = code;
	log(`atomic exited with ${code}`);
});
child.on("error", (error) => {
	exited ??= null;
	log(`could not start ${bin}: ${error.message}. Pass --bin the path of an atomic executable.`);
});
let stdoutBuffer = "";
child.stdout.on("data", (chunk: Buffer) => {
	stdoutBuffer += chunk.toString("utf8");
	let newline = stdoutBuffer.indexOf("\n");
	while (newline >= 0) {
		const text = stdoutBuffer.slice(0, newline);
		stdoutBuffer = stdoutBuffer.slice(newline + 1);
		if (/"type":"(response|agent_end|agent_start|extension_error|error)"/.test(text))
			appendFileSync(join(out, "rpc.jsonl"), `${Date.now()} ${text.slice(0, 2000)}\n`);
		newline = stdoutBuffer.indexOf("\n");
	}
});
child.stderr.on("data", (chunk: Buffer) => appendFileSync(join(out, "stderr.log"), chunk));
let nextId = 0;
const prompt = (message: string) =>
	child.stdin.write(
		`${JSON.stringify({ id: `p${++nextId}`, type: "prompt", message, streamingBehavior: "followUp" })}\n`,
	);

const results: object[] = [];
const startedAt = Date.now();
/** Why the run stopped before it took every probe: such a run is no measurement. */
let failure: string | undefined;
/** Stops the run when fewer busy subagents than asked for made a model request in the last 30 seconds. */
function assertLoaded(when: string): void {
	const live = server.liveBusy(30_000);
	if (live < busy)
		throw new Error(
			`the load dropped ${when}: ${live} of ${busy} busy subagents made a model request in the last 30 s`,
		);
}
try {
	await sleep(3000);
	prompt("SSP-LAUNCH");
	const launchDeadline = Date.now() + 15 * 60_000;
	while (
		(server.liveBusy(60_000) < busy || !server.bigDone || server.bigRunId === undefined) &&
		Date.now() < launchDeadline &&
		exited === undefined
	) {
		await sleep(2000);
		if (Math.round((Date.now() - startedAt) / 1000) % 30 < 2)
			log(
				`loading: busy live ${server.liveBusy(60_000)}/${busy}, big turns ${server.bigTurns}, big id ${server.bigRunId}, requests ${JSON.stringify(server.requests)}`,
			);
	}
	if (exited !== undefined) throw new Error("atomic is not running");
	// Probes of a partly loaded engine would not measure the load asked for.
	if (server.liveBusy(60_000) < busy || !server.bigDone || server.bigRunId === undefined)
		throw new Error(
			`the load did not come up within 15 minutes: ${server.liveBusy(60_000)} of ${busy} busy subagents live, ${server.bigTurns} of ${bigTurns} turns of the long-history child`,
		);
	log(
		`load up: busy live ${server.liveBusy(60_000)}/${busy}, big turns ${server.bigTurns}, after ${Math.round((Date.now() - startedAt) / 1000)} s`,
	);
	await sleep(30_000);
	for (let round = 1; round <= rounds; round++) {
		for (const kind of kinds) {
			const key = `${kind}-${round}`;
			const id = kind === "resume" ? (server.bigRunId ?? "") : "";
			assertLoaded(`before probe ${key}`);
			prompt(`SSP-PROBE ${kind} ${round}${id ? ` ${id}` : ""}`);
			const deadline = Date.now() + 15 * 60_000;
			while (!server.probeFirst.has(key) && Date.now() < deadline && exited === undefined) await sleep(250);
			const emitted = server.probeEmitted.get(key);
			const first = server.probeFirst.get(key);
			const toolResult = server.probeToolResult.get(key);
			const record = {
				label,
				busy,
				kind,
				round,
				liveBusy: server.liveBusy(30_000),
				emitToFirstRequestMs: emitted !== undefined && first !== undefined ? first - emitted : null,
				emitToToolResultMs: emitted !== undefined && toolResult !== undefined ? toolResult - emitted : null,
				emittedAt: emitted ?? null,
				firstAt: first ?? null,
			};
			results.push(record);
			appendFileSync(join(out, "probes.jsonl"), `${JSON.stringify(record)}\n`);
			log(`probe ${JSON.stringify(record)}`);
			if (exited !== undefined) throw new Error(`atomic exited during probe ${key}`);
			if (first === undefined) throw new Error(`probe ${key}: the child made no model request within 15 minutes`);
			assertLoaded(`during probe ${key}`);
			await sleep(8000);
		}
	}
} catch (error) {
	failure = String(error);
	log(`driver error: ${failure}`);
} finally {
	const medians: Record<string, number | null> = {};
	for (const kind of kinds) {
		const times = results
			.filter((r) => (r as { kind: string }).kind === kind)
			.map((r) => (r as { emitToFirstRequestMs: number | null }).emitToFirstRequestMs)
			.filter((ms): ms is number => ms !== null)
			.sort((a, b) => a - b);
		// The middle time, or the mean of the two middle times of an even count.
		const middle = Math.floor(times.length / 2);
		medians[kind] =
			times.length === 0
				? null
				: times.length % 2 === 1
					? times[middle]!
					: (times[middle - 1]! + times[middle]!) / 2;
	}
	writeFileSync(
		join(out, "summary.json"),
		JSON.stringify(
			{
				label,
				busy,
				rounds,
				bigTurns,
				bigBytes,
				files,
				worktrees,
				startedAt,
				endedAt: Date.now(),
				requests: server.requests,
				complete: failure === undefined,
				...(failure === undefined ? {} : { failure }),
				medians,
				results,
			},
			null,
			2,
		),
	);
	child.stdin.end();
	child.kill("SIGTERM");
	for (let waited = 0; waited < 60_000 && exited === undefined; waited += 500) await sleep(500);
	if (exited === undefined) child.kill("SIGKILL");
	await server.close();
	// The run's result goes last, after the CLI's exit.
	log(`median ms from the parent's call to the child's first request: ${JSON.stringify(medians)}`);
	if (failure !== undefined) log(`incomplete run: ${failure}`);
	// A run that stopped early, or a kind with no probe that reached its child, measured nothing to compare.
	process.exit(failure !== undefined || Object.values(medians).includes(null) ? 1 : 0);
}
