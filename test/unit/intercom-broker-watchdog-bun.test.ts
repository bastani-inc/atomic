import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, test } from "vitest";
import {
	type RecordedProcess,
	recordProcess,
	signalRecordedProcess,
	stillRuns,
	waitUntilGone,
} from "../helpers/recorded-process.js";
import {
	bunExecutable,
	fileExistsSync,
	makeTempDirectory,
	readTextSync,
	removePathSync,
	removeTempDirectory,
	sleep,
	spawnProcess,
	spawnSyncCollect,
	writeTextSync,
} from "../helpers/runtime.js";

const agentDir = makeTempDirectory("ic3862-watch-");
const previousAgentDir = process.env.ATOMIC_CODING_AGENT_DIR;
const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousStorage = process.env.ATOMIC_STORAGE;
process.env.ATOMIC_STORAGE = JSON.stringify({ memory: true });
process.env.ATOMIC_CODING_AGENT_DIR = agentDir;
delete process.env.PI_CODING_AGENT_DIR;
const { IntercomClient } = await import("../../packages/intercom/broker/client.js");
const { getBrokerPidPath, getBrokerWatchdogLogPath, getIntercomDirPath } = await import(
	"../../packages/intercom/broker/paths.js"
);
const { BROKER_READY_TIMEOUT_MS, spawnBrokerIfNeeded } = await import("../../packages/intercom/broker/spawn.js");
const { BROKER_WATCHDOG_INTERVAL_MS, BROKER_WATCHDOG_PROBE_TIMEOUT_MS, BROKER_WATCHDOG_SILENCE_MS } = await import(
	"../../packages/intercom/broker/watchdog.js"
);
const clients: InstanceType<typeof IntercomClient>[] = [];
/** #6125: brokers this suite started, recorded while they run; the cleanup signals only those processes. */
const ownedBrokers = new Map<number, RecordedProcess>();
const STARTUP_BUDGET_MS = 10_000;
const SLOW_PROBE_DELAY_MS = 12_000;
/** Longer than the watchdog's probe interval: a probe the broker answers comes within it. */
const HEALTHY_PROBE_WAIT_MS = BROKER_WATCHDOG_INTERVAL_MS + 500;
/** One probe the watchdog sends a broker that never answers: its interval, then the probe's timeout. */
const UNANSWERED_PROBE_MS = BROKER_WATCHDOG_INTERVAL_MS + BROKER_WATCHDOG_PROBE_TIMEOUT_MS;
/**
 * How long the watchdog may take to end a broker whose main thread blocked. It ends it at the first unanswered probe
 * that finds it silent for its silence period: the probe that ends that period, or the next one when timers that fire
 * a millisecond early leave the silence just short. A loaded machine runs the watchdog's timers late: two more probes'
 * time covers that.
 */
const WATCHDOG_EXIT_BUDGET_MS = BROKER_WATCHDOG_SILENCE_MS + 3 * UNANSWERED_PROBE_MS;
/**
 * Every wait before the replacement starts, at its deadline: the broker's start, the slow probe it survives and the
 * waits for its healthy probes, the stall, the watchdog's exit, and the disconnect that follows.
 */
const REAL_STALLED_BROKER_TIMEOUT_MS =
	4 * STARTUP_BUDGET_MS + SLOW_PROBE_DELAY_MS + 2 * HEALTHY_PROBE_WAIT_MS + WATCHDOG_EXIT_BUDGET_MS;
/**
 * How long the replacement broker gets to start listening: `spawnBrokerIfNeeded`'s own default, sized from how long the
 * broker takes to load jiti and its module graph on a busy host with a cold cache (see `startup-timeout.ts`). This only
 * bounds a replacement that never starts; the watchdog's own exit stays bounded by `WATCHDOG_EXIT_BUDGET_MS`.
 */
const REPLACEMENT_STARTUP_BUDGET_MS = BROKER_READY_TIMEOUT_MS;
const extensionDir = join(process.cwd(), "packages/intercom");

function captureOutput(streams: readonly (ReadableStream<Uint8Array> | null)[]): () => string {
	const limit = 8_192;
	let text = "";
	for (const stream of streams) {
		if (stream === null) continue;
		void (async () => {
			const reader = stream.getReader();
			const decoder = new TextDecoder();
			for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
				if (text.length < limit)
					text += decoder.decode(chunk.value, { stream: true }).slice(0, limit - text.length);
			}
		})().catch(() => {});
	}
	return () => text;
}

/**
 * The processes `broker` started, and theirs, that still run: any of them may hold the broker's output pipes open after
 * it exits. Windows only, where a process keeps its parent's id after the parent exits; a process created before its
 * recorded parent is another one that was given a reused id.
 */
function runningDescendants(broker: RecordedProcess): string {
	if (process.platform !== "win32") return "(listed on Windows only)";
	const query =
		"Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | ForEach-Object { '{0} {1} {2} {3}' -f " +
		"$_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToFileTimeUtc(), $(if ($_.CommandLine) { $_.CommandLine } else { $_.Name }) }";
	const result = spawnSyncCollect(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", query], {
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
	});
	if (result.exitCode !== 0) return `(could not list processes: ${result.stderr.toString("utf8").trim()})`;
	const rows = result.stdout
		.toString("utf8")
		.split(/\r?\n/u)
		.map((line) => /^(\d+) (\d+) (\d+) (.*)$/u.exec(line.trim()))
		.filter((match) => match !== null)
		.map(([, pid, parent, created, command]) => ({
			pid: Number(pid),
			parent: Number(parent),
			created: BigInt(created as string),
			command: command as string,
		}));
	const found: string[] = [];
	const parents = [{ pid: broker.pid, created: BigInt(broker.started ?? "0") }];
	for (let parent = parents.shift(); parent !== undefined; parent = parents.shift()) {
		for (const row of rows) {
			if (row.parent !== parent.pid || row.created < parent.created || row.pid === parent.pid) continue;
			found.push(`${row.pid} (started by ${parent.pid}): ${row.command}`);
			parents.push({ pid: row.pid, created: row.created });
		}
	}
	return found.length === 0 ? "none" : found.join("; ");
}

/** On the monotonic clock: a Windows runner's wall clock has been seen to jump ahead mid-test. */
async function waitUntil(condition: () => boolean, budgetMs: number): Promise<void> {
	const deadline = performance.now() + budgetMs;
	while (!condition()) {
		assert.ok(performance.now() < deadline, "condition did not become true before its deadline");
		await sleep(25);
	}
}

afterEach(async () => {
	for (const client of clients.splice(0)) await client.disconnect();
	for (const broker of ownedBrokers.values()) {
		await signalRecordedProcess(broker);
		assert.equal(await waitUntilGone(broker, STARTUP_BUDGET_MS), true, `broker ${broker.pid} outlived its test`);
	}
	ownedBrokers.clear();
	removePathSync(getIntercomDirPath(), { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

afterAll(() => {
	if (previousAgentDir === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
	else process.env.ATOMIC_CODING_AGENT_DIR = previousAgentDir;
	if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
	if (previousStorage === undefined) delete process.env.ATOMIC_STORAGE;
	else process.env.ATOMIC_STORAGE = previousStorage;
	removeTempDirectory(agentDir);
});

async function connect(name: string) {
	const client = new IntercomClient();
	clients.push(client);
	client.on("error", () => {});
	await client.connect({
		name,
		group: "workflow:watchdog-run",
		cwd: agentDir,
		model: "test",
		pid: process.pid,
		startedAt: 1,
		lastActivity: 1,
	});
	return client;
}

test.each([{ name: "Bun", command: bunExecutable(), args: ["--preload"], loader: [], preloadAsPath: true }])(
	"a $name broker with a blocked main thread exits and concurrent reconnects share one replacement (#3862)",
	async (runtime) => {
		const gate = join(agentDir, `stall-${runtime.name}`);
		const blocked = join(agentDir, `blocked-${runtime.name}`);
		const recovered = join(agentDir, `recovered-${runtime.name}`);
		const preload = join(agentDir, `stall-main-${runtime.name}.mjs`);
		writeTextSync(
			preload,
			`
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
setInterval(() => {
  if (!existsSync(${JSON.stringify(gate)})) return;
  // The test creates the gate before it writes the instruction, which ends with a newline: wait for all of it.
  const instruction = readFileSync(${JSON.stringify(gate)}, "utf8");
  if (!instruction.endsWith("\\n")) return;
  writeFileSync(${JSON.stringify(blocked)}, "blocked");
  const duration = Number(instruction);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number.isFinite(duration) ? duration : undefined);
  unlinkSync(${JSON.stringify(gate)});
  writeFileSync(${JSON.stringify(recovered)}, "recovered");
}, 25).unref();
`,
		);
		const child = spawnProcess(
			[
				runtime.command,
				...runtime.args,
				runtime.preloadAsPath ? preload : pathToFileURL(preload).href,
				...runtime.loader,
				join(extensionDir, "broker/broker.ts"),
			],
			{ env: { ...process.env, ATOMIC_CODING_AGENT_DIR: agentDir }, stdout: "pipe", stderr: "pipe" },
		);
		assert.ok(child.pid !== undefined);
		ownedBrokers.set(child.pid, await recordProcess(child.pid));
		const output = captureOutput([child.stdout, child.stderr]);
		let earlyExit: number | undefined;
		void child.exited.then((code) => {
			earlyExit = code;
		});
		try {
			// It writes its pid file before it listens (#4409); the start-up log line comes once it does.
			await waitUntil(
				() => output().includes("Intercom broker started") || earlyExit !== undefined,
				STARTUP_BUDGET_MS,
			);
		} catch (error) {
			throw new Error(
				`${runtime.name} broker did not start listening within ${STARTUP_BUDGET_MS}ms (exit: ${earlyExit ?? "still running"}); output:\n${output()}`,
				{ cause: error },
			);
		}
		assert.equal(
			earlyExit,
			undefined,
			`${runtime.name} broker exited during startup with ${earlyExit}; output:\n${output()}`,
		);
		const before = await connect("before-stall");
		assert.equal((await before.listSessions()).length, 1);
		await sleep(HEALTHY_PROBE_WAIT_MS);
		writeTextSync(gate, `${SLOW_PROBE_DELAY_MS}\n`);
		await waitUntil(() => fileExistsSync(recovered), SLOW_PROBE_DELAY_MS + STARTUP_BUDGET_MS);
		await sleep(HEALTHY_PROBE_WAIT_MS);
		removePathSync(blocked, { force: true });
		assert.equal((await before.listSessions()).length, 1);
		writeTextSync(gate, "stall\n");
		await waitUntil(() => fileExistsSync(blocked), STARTUP_BUDGET_MS);
		const blockedAt = performance.now();
		let exitedAt: number | undefined;
		void child.exited.then(() => {
			exitedAt = performance.now();
		});
		try {
			await waitUntil(() => exitedAt !== undefined, WATCHDOG_EXIT_BUDGET_MS);
		} catch (error) {
			// Which of the two failed: the watchdog did not end the broker, or the broker ended and its pipes did not close
			// (a process it started holds them). Its log says whether the watchdog fired; its output whether it started.
			// `child.exited` waits for the pipes too, so a broker that ended shows as gone here while something it started
			// still runs and holds them: that is listed.
			const recorded = ownedBrokers.get(child.pid);
			const running = recorded === undefined ? "unknown" : (await stillRuns(recorded)) ? "still running" : "gone";
			const descendants = recorded === undefined ? "unknown" : runningDescendants(recorded);
			const watchdogLog = fileExistsSync(getBrokerWatchdogLogPath())
				? readTextSync(getBrokerWatchdogLogPath(), "utf8")
				: "(no watchdog log: it never fired)";
			throw new Error(
				`${runtime.name} broker ${child.pid} not seen exiting ${WATCHDOG_EXIT_BUDGET_MS} ms after its main thread blocked; ` +
					`process ${running}; processes it started that still run: ${descendants}; watchdog log: ${watchdogLog.trim()}; ` +
					`output:\n${output()}`,
				{ cause: error },
			);
		}
		await waitUntil(() => !before.isConnected(), STARTUP_BUDGET_MS);
		assert.notEqual(await child.exited, 0);
		const diagnostic = readTextSync(getBrokerWatchdogLogPath(), "utf8");
		assert.match(diagnostic, /stopped answering health requests/u);
		const record = JSON.parse(diagnostic) as { pid: number; consecutiveFailures: number; silentForMs: number };
		assert.equal(record.pid, child.pid);
		console.info(
			`The watchdog ended the ${runtime.name} broker ${Math.round((exitedAt ?? blockedAt) - blockedAt)} ms after its main thread blocked, after ${record.consecutiveFailures} unanswered probes and ${record.silentForMs} ms of silence.`,
		);
		assert.ok(Buffer.byteLength(diagnostic) < 1024);
		ownedBrokers.delete(child.pid);
		removePathSync(gate, { force: true });
		await Promise.all(Array.from({ length: 8 }, () => spawnBrokerIfNeeded("npx", ["--no-install", "tsx"])));
		const replacementPid = Number(readTextSync(getBrokerPidPath(), "utf8"));
		ownedBrokers.set(replacementPid, await recordProcess(replacementPid));
		assert.notEqual(replacementPid, child.pid);
		const after = await connect("after-stall");
		assert.deepEqual(
			(await after.listSessions()).map(({ name }) => name),
			["after-stall"],
		);
		assert.equal(Number(readTextSync(getBrokerPidPath(), "utf8")), replacementPid);
		assert.equal(readTextSync(getBrokerWatchdogLogPath(), "utf8"), diagnostic);
	},
	REAL_STALLED_BROKER_TIMEOUT_MS + REPLACEMENT_STARTUP_BUDGET_MS,
);
