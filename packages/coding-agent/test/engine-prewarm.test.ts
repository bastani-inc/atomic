import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { getDebugLogPath } from "../src/config.js";
import { flushDebugLog } from "../src/core/debug.ts";
import {
	adoptPrewarmedEngine,
	discardPrewarmedEngine,
	type EngineLaunch,
	engineLaunch,
	INTERACTIVE_ENGINE_PREWARM_DEFAULT_MODEL_API_FLAG,
	INTERACTIVE_ENGINE_PREWARM_HANDOFF_FLAG,
	INTERACTIVE_ENGINE_PREWARM_WRITE_CACHE_FLAG,
	PREWARM_HOST_ARGUMENTS_MAX_LENGTH,
	type PrewarmLaunchBasis,
	prewarmHostArguments,
	prewarmInteractiveEngine,
	sameEngineLaunch,
	shouldPrewarmInteractiveEngine,
	waitForPrewarmedEngineReady,
} from "../src/modes/interactive-engine/engine-prewarm.ts";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";
import {
	prepareRpcClientBootstrap,
	removePreparedRpcClientBootstrapAsync,
	spawnRpcClientProcess,
} from "../src/modes/rpc/rpc-client-process.ts";
import { INTERACTIVE_ENGINE_PREWARM_FLAG } from "../src/utils/interactive-engine-bootstrap.ts";

/** How long a stand-in engine may take to start, or to be gone once stopped, on a loaded runner. */
const ENGINE_START_OR_EXIT_WAIT_MS = 30_000;

const tempDirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
	discardPrewarmedEngine();
	for (const child of children.splice(0)) child.kill();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A stand-in engine child: it writes its pid to `pid` beside it, reads its arguments as a prewarmed engine does, then
 * reads stdin with the RPC reader, as the engine does, and reports both on stdout.
 */
function writeEngineScript(buildIdentity?: string, announceDelayMs = 0): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-prewarm-"));
	tempDirs.push(dir);
	const path = join(dir, "engine.mjs");
	const prewarm = new URL("../src/modes/interactive-engine/engine-prewarm.ts", import.meta.url).href;
	const jsonl = new URL("../src/modes/rpc/jsonl.ts", import.meta.url).href;
	const readArgsCall =
		buildIdentity === undefined
			? "readPrewarmedEngineArgs()"
			: `readPrewarmedEngineArgs({ buildIdentity: ${JSON.stringify(buildIdentity)} })`;
	writeFileSync(
		path,
		`import { renameSync, writeFileSync } from "node:fs";\n` +
			`import { dirname, join } from "node:path";\n` +
			`import { fileURLToPath } from "node:url";\n` +
			`const dir = dirname(fileURLToPath(import.meta.url));\n` +
			`const publish = (name, text) => { const target = join(dir, name); writeFileSync(target + ".tmp", text); renameSync(target + ".tmp", target); };\n` +
			`publish("prewarm-argv", JSON.stringify(process.argv.slice(2)));\n` +
			`const hasHandoffFlag = process.argv.slice(2).some((arg) => arg.startsWith("--internal-engine-prewarm-handoff="));\n` +
			`if (hasHandoffFlag && ${JSON.stringify(buildIdentity !== undefined)}) {\n` +
			`  const origWrite = process.stdout.write.bind(process.stdout);\n` +
			`  let readyPublished = false;\n` +
			`  process.stdout.write = (chunk, ...rest) => {\n` +
			`    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");\n` +
			`    if (!readyPublished && text.includes('"prewarm_ready"')) {\n` +
			`      readyPublished = true;\n` +
			`      return origWrite(chunk, () => publish("pid", String(process.pid)));\n` +
			`    }\n` +
			`    return origWrite(chunk, ...rest);\n` +
			`  };\n` +
			`} else {\n` +
			`  publish("pid", String(process.pid));\n` +
			`}\n` +
			`import { readPrewarmedEngineArgs } from ${JSON.stringify(prewarm)};\n` +
			`import { attachJsonlLineReader } from ${JSON.stringify(jsonl)};\n` +
			(announceDelayMs > 0 ? `await new Promise((resolve) => setTimeout(resolve, ${announceDelayMs}));\n` : "") +
			`const args = await ${readArgsCall};\n` +
			'process.stdout.write(JSON.stringify({ args, argv: process.argv.slice(2), env: { ATOMIC_DEBUG_SETTING: process.env.ATOMIC_DEBUG_SETTING ?? null, HTTP_PROXY: process.env.HTTP_PROXY ?? null, HTTPS_PROXY: process.env.HTTPS_PROXY ?? null, OTHER_TEST_VAR: process.env.OTHER_TEST_VAR ?? null } }) + "\\n");\n' +
			'attachJsonlLineReader(process.stdin, (line) => process.stdout.write(JSON.stringify({ line }) + "\\n"));\n',
	);
	return path;
}

function startEngine(script: string): ChildProcess {
	const child = spawn("bun", [script], { stdio: ["pipe", "pipe", "inherit"] });
	children.push(child);
	return child;
}

async function readLines(child: ChildProcess, count: number): Promise<Record<string, unknown>[]> {
	const lines: Record<string, unknown>[] = [];
	let buffered = "";
	return new Promise((resolve, reject) => {
		child.once("exit", (code) => reject(new Error(`engine exited ${code} after ${JSON.stringify(lines)}`)));
		child.stdout!.setEncoding("utf8").on("data", (data: string) => {
			buffered += data;
			for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
				lines.push(JSON.parse(buffered.slice(0, newline)) as Record<string, unknown>);
				buffered = buffered.slice(newline + 1);
				if (lines.length === count) resolve(lines);
			}
		});
	});
}

// The prewarmed child once left stdin paused after reading its handshake, so the engine never read the host's
// requests and the host's first get_state timed out.
describe("a prewarmed engine child", () => {
	test("runs with the arguments of its handshake and then reads every frame the host sends after it", async () => {
		const child = startEngine(writeEngineScript());
		const output = readLines(child, 3);
		// The handshake and the first frames in one write, the rest later: the engine must see every frame.
		child.stdin!.write(`${JSON.stringify({ args: ["--mode", "rpc", "--session", "é"] })}\n{"id":"1"}\n{"id`);
		await new Promise((resolve) => setTimeout(resolve, 50));
		child.stdin!.write('":"2"}\n');
		const lines = await output;
		assert.deepEqual(
			lines.map((entry) => ("args" in entry ? { args: entry.args, argv: entry.argv } : entry)),
			[
				{ args: ["--mode", "rpc", "--session", "é"], argv: ["--mode", "rpc", "--session", "é"] },
				{ line: '{"id":"1"}' },
				{ line: '{"id":"2"}' },
			],
		);
	});

	test("reads a handshake split anywhere, even inside a character", async () => {
		const child = startEngine(writeEngineScript());
		const output = readLines(child, 2);
		const bytes = Buffer.from(`${JSON.stringify({ args: ["--session", "日本"] })}\n{"id":"3"}\n`, "utf8");
		const cut = bytes.indexOf(Buffer.from("本", "utf8")) + 1;
		child.stdin!.write(bytes.subarray(0, cut));
		await new Promise((resolve) => setTimeout(resolve, 50));
		child.stdin!.write(bytes.subarray(cut));
		const lines = await output;
		assert.deepEqual(
			lines.map((entry) => ("args" in entry ? { args: entry.args, argv: entry.argv } : entry)),
			[{ args: ["--session", "日本"], argv: ["--session", "日本"] }, { line: '{"id":"3"}' }],
		);
	});

	test("reconciles only settings-derived environment keys from the handshake and ignores other keys", async () => {
		const child = startEngine(writeEngineScript());
		const output = readLines(child, 2);
		child.stdin!.write(
			`${JSON.stringify({
				args: ["--mode", "rpc"],
				env: {
					ATOMIC_DEBUG_SETTING: "1",
					HTTP_PROXY: "http://127.0.0.1:8888",
					HTTPS_PROXY: null,
					OTHER_TEST_VAR: "injected",
				},
			})}\n{"id":"4"}\n`,
		);
		const [first, second] = await output;
		assert.deepEqual(first?.args, ["--mode", "rpc"]);
		assert.deepEqual(first?.env, {
			ATOMIC_DEBUG_SETTING: "1",
			HTTP_PROXY: "http://127.0.0.1:8888",
			HTTPS_PROXY: null,
			OTHER_TEST_VAR: null,
		});
		assert.deepEqual(second, { line: '{"id":"4"}' });
	});

	test("exits quietly when its host closes stdin without adopting it", async () => {
		const child = startEngine(writeEngineScript());
		const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
		child.stdin!.end();
		assert.equal(await exited, 0);
	});

	test("writes nothing to stdout before adoption when started without the opt-in handoff flag (older host compatibility)", async () => {
		const child = startEngine(writeEngineScript());
		let leaked = "";
		child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
			leaked += chunk;
		});
		const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(leaked, "", "an older host does not expect prewarm stdout frames");
		child.stdin!.end();
		assert.equal(await exited, 0);
	});
});

describe("adopting a prewarmed engine child", () => {
	const launch = (overrides: Partial<EngineLaunch> = {}): EngineLaunch => ({
		...engineLaunch({ runtimeExecutable: "bun", cliPath: "cli.js", cwd: tmpdir(), interactiveEngine: true }),
		...overrides,
	});

	test("is refused, and nothing is adopted, when no child was prewarmed", () => {
		assert.equal(adoptPrewarmedEngine(launch(), ["--mode", "rpc"]), undefined);
	});

	const terminal = { stdinIsTTY: true, stdoutIsTTY: true, cpus: 8 };
	/** Prewarms the stand-in engine as `launch` starts it, and returns its pid once it runs. */
	async function prewarm(
		script: string,
		launch: EngineLaunch,
		basis?: PrewarmLaunchBasis,
		buildIdentity?: string,
	): Promise<number> {
		prewarmInteractiveEngine([], { host: terminal, launch, basis, buildIdentity });
		const pidFile = join(script, "..", "pid");
		await vi.waitFor(() => assert.ok(existsSync(pidFile) && readFileSync(pidFile, "utf8")), {
			timeout: ENGINE_START_OR_EXIT_WAIT_MS,
		});
		// Let the parent's I/O poll ingest any already-flushed readiness line from the child's stdout pipe.
		await new Promise((resolve) => setTimeout(resolve, 50));
		return Number(readFileSync(pidFile, "utf8"));
	}
	function running(pid: number): boolean {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	}
	const standIn = (script: string): EngineLaunch => ({
		command: "bun",
		args: [script],
		cwd: tmpdir(),
		env: Object.fromEntries(
			Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
		),
		detached: false,
	});

	test("tells a child prewarmed for a --no-session host, at its start, that it opens no session database, and gives it its host's arguments", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-prewarm-"));
		tempDirs.push(dir);
		const script = join(dir, "engine.mjs");
		writeFileSync(
			script,
			`import { renameSync, writeFileSync } from "node:fs";\n` +
				`import { dirname, join } from "node:path";\n` +
				`import { fileURLToPath } from "node:url";\n` +
				`const target = join(dirname(fileURLToPath(import.meta.url)), "argv");\n` +
				`writeFileSync(target + ".tmp", JSON.stringify(process.argv.slice(2)));\n` +
				`renameSync(target + ".tmp", target);\n` +
				`process.stdin.resume();\n`,
		);
		const argvFile = join(dir, "argv");
		/** The flags a child was started with, the one that carries the host's arguments by its name. */
		const flagsOf = (argv: string[]) => argv.map((arg) => arg.replace(/=.*$/s, ""));
		const startedArgv = async (
			hostArgs: string[],
			basis?: PrewarmLaunchBasis,
			buildIdentity?: string,
		): Promise<string[]> => {
			prewarmInteractiveEngine(hostArgs, { host: terminal, launch: standIn(script), basis, buildIdentity });
			await vi.waitFor(() => assert.ok(existsSync(argvFile)), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
			const argv = JSON.parse(readFileSync(argvFile, "utf8")) as string[];
			discardPrewarmedEngine();
			rmSync(argvFile);
			return argv;
		};
		const DEFAULT_MODEL_API = INTERACTIVE_ENGINE_PREWARM_DEFAULT_MODEL_API_FLAG;
		const HANDOFF = INTERACTIVE_ENGINE_PREWARM_HANDOFF_FLAG;
		// Unstamped runs (no buildIdentity) omit the handoff flag and keep exact main launch flags.
		assert.deepEqual(flagsOf(await startedArgv(["--no-session"])), [
			"--internal-engine-prewarm",
			"--internal-engine-prewarm-no-database",
			DEFAULT_MODEL_API,
		]);
		assert.deepEqual(flagsOf(await startedArgv([])), ["--internal-engine-prewarm", DEFAULT_MODEL_API]);
		// Stamped runs append the per-spawn handoff nonce flag after the existing flags.
		assert.deepEqual(flagsOf(await startedArgv(["--no-session"], undefined, "v1:0.0.0:stamp")), [
			"--internal-engine-prewarm",
			"--internal-engine-prewarm-no-database",
			DEFAULT_MODEL_API,
			HANDOFF,
		]);
		// The engine reads the no-database marker as its second argument; the other flags come after it.
		assert.deepEqual(
			flagsOf(await startedArgv(["--no-session"], "derived", "v1:0.0.0:stamp")),
			process.platform === "win32"
				? ["--internal-engine-prewarm", "--internal-engine-prewarm-no-database", DEFAULT_MODEL_API, HANDOFF]
				: [
						"--internal-engine-prewarm",
						"--internal-engine-prewarm-no-database",
						"--internal-engine-prewarm-write-cache",
						DEFAULT_MODEL_API,
						HANDOFF,
					],
		);
		// The child is given the host's arguments, whatever they are, to read as the command line reads them.
		for (const hostArgs of [
			[],
			["--model", "gpt-5"],
			["--approve", "--", "- summarize this", "--model"],
			["--approve", "-n", "review", 'fix the failing test with "quotes", ünïcödé and \\ back\\slashes', "@src/a.ts"],
		])
			assert.deepEqual(prewarmHostArguments(await startedArgv(hostArgs)), hostArgs, hostArgs.join(" "));
		// Not arguments too long to pass on: that child loads nothing before its host takes it over.
		const longMessage = "x".repeat(PREWARM_HOST_ARGUMENTS_MAX_LENGTH);
		const argv = await startedArgv(["--approve", longMessage]);
		assert.deepEqual(argv, ["--internal-engine-prewarm"]);
		assert.equal(prewarmHostArguments(argv), undefined);
		const stampedLongArgv = await startedArgv(["--approve", longMessage], undefined, "v1:0.0.0:stamp");
		assert.deepEqual(flagsOf(stampedLongArgv), ["--internal-engine-prewarm", HANDOFF]);
	});

	test("adopts the child prewarmed with the very launch the host would start, and runs it as the host's engine", async () => {
		const buildId = "v1:0.0.0:same-build";
		const script = writeEngineScript(buildId);
		const prewarmed = standIn(script);
		const pid = await prewarm(script, prewarmed, undefined, buildId);
		const bases: PrewarmLaunchBasis[] = [];
		const child = adoptPrewarmedEngine({ ...prewarmed, env: { ...prewarmed.env } }, ["--mode", "rpc"], (basis) =>
			bases.push(basis),
		);
		assert.ok(child, "the prewarmed child is adopted");
		children.push(child);
		assert.deepEqual(bases, ["unchanged"]);
		const argv = JSON.parse(readFileSync(join(script, "..", "prewarm-argv"), "utf8")) as string[];
		assert.deepEqual(
			argv.map((arg) => arg.replace(/=.*$/s, "")),
			[
				INTERACTIVE_ENGINE_PREWARM_FLAG,
				INTERACTIVE_ENGINE_PREWARM_DEFAULT_MODEL_API_FLAG,
				INTERACTIVE_ENGINE_PREWARM_HANDOFF_FLAG,
			],
		);
		assert.deepEqual(prewarmHostArguments(argv), []);
		assert.equal(child.pid, pid);
		const output = readLines(child, 2);
		child.stdin!.write('{"id":"1"}\n');
		const lines = await output;
		assert.deepEqual(
			lines.map((entry) => ("args" in entry ? { args: entry.args, argv: entry.argv } : entry)),
			[{ args: ["--mode", "rpc"], argv: ["--mode", "rpc"] }, { line: '{"id":"1"}' }],
		);
	});

	test("adopts a stamped prewarmed child across a settings-derived environment edit and reconciles its env on handshake", async () => {
		const buildId = "v1:0.0.0:same-build";
		const script = writeEngineScript(buildId);
		const baseEnv = { ...standIn(script).env };
		delete baseEnv.HTTP_PROXY;
		delete baseEnv.HTTPS_PROXY;
		const prewarmed: EngineLaunch = {
			...standIn(script),
			env: {
				...baseEnv,
				ATOMIC_DEBUG_SETTING: "0",
				HTTP_PROXY: "http://127.0.0.1:9",
				HTTPS_PROXY: "http://127.0.0.1:9",
			},
		};
		const pid = await prewarm(script, prewarmed, "unchanged", buildId);
		const settledEnv = { ...baseEnv, ATOMIC_DEBUG_SETTING: "1", HTTPS_PROXY: "http://127.0.0.1:10" };
		const bases: PrewarmLaunchBasis[] = [];
		const child = adoptPrewarmedEngine({ ...prewarmed, env: settledEnv }, ["--mode", "rpc"], (basis) =>
			bases.push(basis),
		);
		assert.ok(child, "the prewarmed child is adopted despite settings-env changes");
		children.push(child);
		assert.equal(child.pid, pid);
		assert.deepEqual(bases, ["derived"]);
		const output = readLines(child, 2);
		child.stdin!.write('{"id":"1"}\n');
		const [first, second] = await output;
		assert.deepEqual(first?.args, ["--mode", "rpc"]);
		assert.deepEqual(first?.env, {
			ATOMIC_DEBUG_SETTING: "1",
			HTTP_PROXY: null,
			HTTPS_PROXY: "http://127.0.0.1:10",
			OTHER_TEST_VAR: null,
		});
		assert.deepEqual(second, { line: '{"id":"1"}' });
	});

	test("when unstamped, keeps exact-launch adoption and discards across any settings-derived environment edit", async () => {
		const exactScript = writeEngineScript();
		const exactLaunch = standIn(exactScript);
		const exactPid = await prewarm(exactScript, exactLaunch, "unchanged");
		const exactAdopted = adoptPrewarmedEngine({ ...exactLaunch, env: { ...exactLaunch.env } }, ["--mode", "rpc"]);
		assert.ok(exactAdopted, "unstamped build keeps exact-launch adoption");
		children.push(exactAdopted);
		assert.equal(exactAdopted.pid, exactPid);
		const exactOut = readLines(exactAdopted, 1);
		exactAdopted.stdin!.write('{"id":"exact"}\n');
		assert.deepEqual((await exactOut)[0]?.args, ["--mode", "rpc"]);

		const editScript = writeEngineScript();
		const baseEnv = { ...standIn(editScript).env };
		delete baseEnv.HTTP_PROXY;
		delete baseEnv.HTTPS_PROXY;
		const prewarmed: EngineLaunch = {
			...standIn(editScript),
			env: { ...baseEnv, ATOMIC_DEBUG_SETTING: "0", HTTP_PROXY: "http://127.0.0.1:9" },
		};
		const editPid = await prewarm(editScript, prewarmed, "unchanged");
		const settledEnv = { ...baseEnv, ATOMIC_DEBUG_SETTING: "1" };
		assert.equal(
			adoptPrewarmedEngine({ ...prewarmed, env: settledEnv }, ["--mode", "rpc"]),
			undefined,
			"unstamped build must never adopt across a settings-derived env edit",
		);
		await vi.waitFor(() => assert.equal(running(editPid), false), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
	});

	test("tells its host that the prewarm carried environment the arguments or settings add", async () => {
		const buildId = "v1:0.0.0:same-build";
		const script = writeEngineScript(buildId);
		const prewarmed = standIn(script);
		await prewarm(script, prewarmed, "derived", buildId);
		const bases: PrewarmLaunchBasis[] = [];
		const child = adoptPrewarmedEngine(prewarmed, ["--mode", "rpc"], (basis) => bases.push(basis));
		assert.ok(child, "the prewarmed child is adopted");
		children.push(child);
		assert.deepEqual(bases, ["derived"]);
		// Off Windows its host waits for its exit, so it writes its compile cache before that if it can.
		assert.deepEqual(
			(JSON.parse(readFileSync(join(script, "..", "prewarm-argv"), "utf8")) as string[]).map((arg) =>
				arg.replace(/=.*$/s, ""),
			),
			process.platform === "win32"
				? [
						INTERACTIVE_ENGINE_PREWARM_FLAG,
						INTERACTIVE_ENGINE_PREWARM_DEFAULT_MODEL_API_FLAG,
						INTERACTIVE_ENGINE_PREWARM_HANDOFF_FLAG,
					]
				: [
						INTERACTIVE_ENGINE_PREWARM_FLAG,
						INTERACTIVE_ENGINE_PREWARM_WRITE_CACHE_FLAG,
						INTERACTIVE_ENGINE_PREWARM_DEFAULT_MODEL_API_FLAG,
						INTERACTIVE_ENGINE_PREWARM_HANDOFF_FLAG,
					],
		);
	});

	test("discards a prewarmed child from a different build even when launch and environment are identical", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-prewarm-diffbuild-"));
		tempDirs.push(dir);
		const script = join(dir, "diff-build.mjs");
		const pidFile = join(dir, "pid");
		writeFileSync(
			script,
			`import { renameSync, writeFileSync } from "node:fs";\n` +
				`const flag = process.argv.slice(2).find((a) => a.startsWith("${INTERACTIVE_ENGINE_PREWARM_HANDOFF_FLAG}="));\n` +
				`const nonce = flag ? flag.slice(flag.indexOf("=") + 1) : "";\n` +
				`process.stdout.write(JSON.stringify({ type: "prewarm_ready", nonce, build: "v1:9.9.9:other-build", envHandoff: true }) + "\\n", () => {\n` +
				`  writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid));\n` +
				`  renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});\n` +
				`});\n` +
				`process.stdin.resume();\n`,
		);
		const prewarmed = standIn(script);
		prewarmInteractiveEngine([], { host: terminal, launch: prewarmed, buildIdentity: "v1:0.0.0:host-build" });
		await vi.waitFor(() => assert.ok(existsSync(pidFile)), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
		await new Promise((resolve) => setTimeout(resolve, 50));
		const pid = Number(readFileSync(pidFile, "utf8"));
		assert.equal(adoptPrewarmedEngine({ ...prewarmed, env: { ...prewarmed.env } }, ["--mode", "rpc"]), undefined);
		await vi.waitFor(() => assert.equal(running(pid), false), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
	});

	test("discards a prewarmed child that never advertises readiness (older release or slow start)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-prewarm-oldchild-"));
		tempDirs.push(dir);
		const script = join(dir, "silent-child.mjs");
		const pidFile = join(dir, "pid");
		writeFileSync(
			script,
			`import { renameSync, writeFileSync } from "node:fs";\n` +
				`writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid));\n` +
				`renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});\n` +
				`process.stdin.resume();\n`,
		);
		const prewarmed = standIn(script);
		prewarmInteractiveEngine([], { host: terminal, launch: prewarmed, buildIdentity: "v1:0.0.0:host-build" });
		await vi.waitFor(() => assert.ok(existsSync(pidFile)), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
		const pid = Number(readFileSync(pidFile, "utf8"));
		assert.equal(adoptPrewarmedEngine({ ...prewarmed, env: { ...prewarmed.env } }, ["--mode", "rpc"]), undefined);
		await vi.waitFor(() => assert.equal(running(pid), false), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
	});

	test.each([
		{
			name: "wrong nonce",
			line: 'JSON.stringify({ type: "prewarm_ready", nonce: "wrong", build: "v1:0.0.0:host-build", envHandoff: true }) + "\\n"',
		},
		{
			name: "envHandoff false",
			line: 'JSON.stringify({ type: "prewarm_ready", nonce, build: "v1:0.0.0:host-build", envHandoff: false }) + "\\n"',
		},
		{
			name: "wrong type",
			line: 'JSON.stringify({ type: "other", nonce, build: "v1:0.0.0:host-build", envHandoff: true }) + "\\n"',
		},
		{ name: "malformed JSON", line: '"not-json\\n"' },
		{ name: "oversized line without newline", line: '"x".repeat(5000)' },
	])("discards a prewarmed child whose readiness output has $name", async ({ line }) => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-prewarm-badready-"));
		tempDirs.push(dir);
		const script = join(dir, "bad-ready.mjs");
		const pidFile = join(dir, "pid");
		writeFileSync(
			script,
			`import { renameSync, writeFileSync } from "node:fs";\n` +
				`const flag = process.argv.slice(2).find((a) => a.startsWith("${INTERACTIVE_ENGINE_PREWARM_HANDOFF_FLAG}="));\n` +
				`const nonce = flag ? flag.slice(flag.indexOf("=") + 1) : "";\n` +
				`process.stdout.write(${line}, () => {\n` +
				`  writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid));\n` +
				`  renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});\n` +
				`});\n` +
				`process.stdin.resume();\n`,
		);
		const prewarmed = standIn(script);
		prewarmInteractiveEngine([], { host: terminal, launch: prewarmed, buildIdentity: "v1:0.0.0:host-build" });
		await vi.waitFor(() => assert.ok(existsSync(pidFile)), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
		await new Promise((resolve) => setTimeout(resolve, 50));
		const pid = Number(readFileSync(pidFile, "utf8"));
		assert.equal(adoptPrewarmedEngine({ ...prewarmed, env: { ...prewarmed.env } }, ["--mode", "rpc"]), undefined);
		await vi.waitFor(() => assert.equal(running(pid), false), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
	});

	test("adopts a child whose CRLF readiness line arrives split across chunks and preserves trailing stdout bytes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-prewarm-splitready-"));
		tempDirs.push(dir);
		const script = join(dir, "split-ready.mjs");
		const pidFile = join(dir, "pid");
		writeFileSync(
			script,
			`import { renameSync, writeFileSync } from "node:fs";\n` +
				`const flag = process.argv.slice(2).find((a) => a.startsWith("${INTERACTIVE_ENGINE_PREWARM_HANDOFF_FLAG}="));\n` +
				`const nonce = flag ? flag.slice(flag.indexOf("=") + 1) : "";\n` +
				`const build = "v1:0.0.0:日本語-build";\n` +
				`const frame = Buffer.from(JSON.stringify({ type: "prewarm_ready", nonce, build, envHandoff: true }) + "\\r\\n" + JSON.stringify({ after: "kept" }) + "\\n", "utf8");\n` +
				`const cut = frame.indexOf(Buffer.from("本", "utf8")) + 1;\n` +
				`process.stdout.write(frame.subarray(0, cut));\n` +
				`setTimeout(() => {\n` +
				`  process.stdout.write(frame.subarray(cut), () => {\n` +
				`    writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid));\n` +
				`    renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});\n` +
				`  });\n` +
				`}, 20);\n` +
				`process.stdin.resume();\n`,
		);
		const prewarmed = standIn(script);
		prewarmInteractiveEngine([], { host: terminal, launch: prewarmed, buildIdentity: "v1:0.0.0:日本語-build" });
		await vi.waitFor(() => assert.ok(existsSync(pidFile)), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
		await new Promise((resolve) => setTimeout(resolve, 50));
		const child = adoptPrewarmedEngine({ ...prewarmed, env: { ...prewarmed.env } }, ["--mode", "rpc"]);
		assert.ok(child, "the split CRLF ready frame was accepted");
		children.push(child);
		const [trailing] = await readLines(child, 1);
		assert.deepEqual(trailing, { after: "kept" });
	});

	test("waitForPrewarmedEngineReady wakes as soon as a delayed child announces and stays bounded for a silent child", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-prewarm-waitready-"));
		tempDirs.push(dir);
		const delayedScript = join(dir, "delayed.mjs");
		writeFileSync(
			delayedScript,
			`const flag = process.argv.slice(2).find((a) => a.startsWith("${INTERACTIVE_ENGINE_PREWARM_HANDOFF_FLAG}="));\n` +
				`const nonce = flag ? flag.slice(flag.indexOf("=") + 1) : "";\n` +
				`setTimeout(() => {\n` +
				`  process.stdout.write(JSON.stringify({ type: "prewarm_ready", nonce, build: "v1:0.0.0:delayed", envHandoff: true }) + "\\n");\n` +
				`}, 40);\n` +
				`process.stdin.resume();\n`,
		);
		const delayedLaunch = standIn(delayedScript);
		prewarmInteractiveEngine([], { host: terminal, launch: delayedLaunch, buildIdentity: "v1:0.0.0:delayed" });
		await waitForPrewarmedEngineReady(ENGINE_START_OR_EXIT_WAIT_MS);
		const adopted = adoptPrewarmedEngine({ ...delayedLaunch, env: { ...delayedLaunch.env } }, ["--mode", "rpc"]);
		assert.ok(adopted, "delayed child adopted after waiting for readiness");
		children.push(adopted);

		const silentScript = join(dir, "silent.mjs");
		writeFileSync(silentScript, "process.stdin.resume();\n");
		const silentLaunch = standIn(silentScript);
		prewarmInteractiveEngine([], { host: terminal, launch: silentLaunch, buildIdentity: "v1:0.0.0:host" });
		const t0 = performance.now();
		await waitForPrewarmedEngineReady(60);
		assert.ok(performance.now() - t0 < 2_000, "bounded wait returned without stalling");
		assert.equal(
			adoptPrewarmedEngine({ ...silentLaunch, env: { ...silentLaunch.env } }, ["--mode", "rpc"]),
			undefined,
		);
	});

	// The host's startup runs long synchronous stretches (module evaluation) while the child announces. A readiness line
	// that reached the pipe while the host was busy past its whole wait was left unread: the expired wait settled before
	// the host read its child's stdout, and the host discarded a ready child and started a second engine.
	test("waitForPrewarmedEngineReady counts a readiness line that arrived while the host was busy past its wait", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-prewarm-busyhost-"));
		tempDirs.push(dir);
		const script = join(dir, "announces.mjs");
		const announced = join(dir, "announced");
		writeFileSync(
			script,
			`import { renameSync, writeFileSync } from "node:fs";\n` +
				`const flag = process.argv.slice(2).find((a) => a.startsWith("${INTERACTIVE_ENGINE_PREWARM_HANDOFF_FLAG}="));\n` +
				`const nonce = flag ? flag.slice(flag.indexOf("=") + 1) : "";\n` +
				`process.stdout.write(JSON.stringify({ type: "prewarm_ready", nonce, build: "v1:0.0.0:busy-host", envHandoff: true }) + "\\n", () => {\n` +
				`  writeFileSync(${JSON.stringify(`${announced}.tmp`)}, String(process.pid));\n` +
				`  renameSync(${JSON.stringify(`${announced}.tmp`)}, ${JSON.stringify(announced)});\n` +
				`});\n` +
				`process.stdin.resume();\n`,
		);
		const prewarmed = standIn(script);
		prewarmInteractiveEngine([], { host: terminal, launch: prewarmed, buildIdentity: "v1:0.0.0:busy-host" });
		// Go on from an immediate callback: after one, Node runs the timers that are due before it next reads I/O, as it
		// does at the start of its event loop. From a timer callback the next poll would come first.
		await new Promise<void>((resolve) => setImmediate(resolve));
		// Busy without turning the event loop, as a host evaluating its modules is, until the child has announced.
		const deadline = performance.now() + ENGINE_START_OR_EXIT_WAIT_MS;
		while (!existsSync(announced)) assert.ok(performance.now() < deadline, "the child never announced");
		const waited = waitForPrewarmedEngineReady(10);
		// Still busy when the wait runs out.
		const busyUntil = performance.now() + 50;
		while (performance.now() < busyUntil);
		await waited;
		const child = adoptPrewarmedEngine({ ...prewarmed, env: { ...prewarmed.env } }, ["--mode", "rpc"]);
		assert.ok(child, "the host adopted the child that announced while it was busy");
		children.push(child);
	});

	/** A stand-in for the engine's script that behaves as `prewarmBody` while prewarmed and stays running when started fresh. */
	function writeTwoRoleScript(prewarmBody: string): { script: string; dir: string } {
		const dir = mkdtempSync(join(tmpdir(), "atomic-prewarm-roles-"));
		tempDirs.push(dir);
		const script = join(dir, "engine.mjs");
		writeFileSync(
			script,
			`import { closeSync, renameSync, writeFileSync } from "node:fs";\n` +
				`import { join } from "node:path";\n` +
				`const publish = (name) => { const target = join(${JSON.stringify(dir)}, name); writeFileSync(target + ".tmp", String(process.pid)); renameSync(target + ".tmp", target); };\n` +
				`if (process.argv.includes(${JSON.stringify(INTERACTIVE_ENGINE_PREWARM_FLAG)})) {\n` +
				`  publish("prewarmed-pid");\n` +
				`  ${prewarmBody}\n` +
				`} else {\n` +
				`  publish("fresh-pid");\n` +
				`  process.stdin.resume();\n` +
				`}\n`,
		);
		return { script, dir };
	}

	// Run by Node from a directory the test does not remove (Windows keeps a process's working directory in use).
	const twoRoleLaunch = (script: string) =>
		engineLaunch({ runtimeExecutable: process.execPath, cliPath: script, cwd: tmpdir(), interactiveEngine: true });

	/** Prewarms `script` as `spawnRpcClientProcess` would start it fresh, and returns the prewarmed child's pid. */
	async function prewarmTwoRole(script: string, dir: string): Promise<number> {
		prewarmInteractiveEngine([], {
			host: terminal,
			launch: twoRoleLaunch(script),
			buildIdentity: "v1:0.0.0:host-build",
		});
		const pidFile = join(dir, "prewarmed-pid");
		await vi.waitFor(() => assert.ok(existsSync(pidFile)), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
		return Number(readFileSync(pidFile, "utf8"));
	}

	/** Starts the host's engine as the host does after its wait, and returns the child it runs. */
	function startEngineAfterWait(script: string): ChildProcess {
		const child = spawnRpcClientProcess({
			cliPath: script,
			cliArgs: ["--mode", "rpc"],
			cwd: tmpdir(),
			runtimeExecutable: process.execPath,
			interactiveEngine: true,
		});
		children.push(child);
		return child;
	}

	// The host's own wait, before it starts its engine, outlasts a prewarmed child that announces late, and a settings edit
	// made meanwhile still reaches that child.
	test("a host waits for a prewarmed child that announces late, and the settings edited meanwhile reach it", async () => {
		const buildId = "v1:0.0.0:same-build";
		const script = writeEngineScript(buildId, 1_000);
		const baseEnv = { ...standIn(script).env };
		delete baseEnv.HTTP_PROXY;
		delete baseEnv.HTTPS_PROXY;
		const prewarmed: EngineLaunch = { ...standIn(script), env: { ...baseEnv, ATOMIC_DEBUG_SETTING: "0" } };
		prewarmInteractiveEngine([], { host: terminal, launch: prewarmed, buildIdentity: buildId });
		const prepared = await prepareRpcClientBootstrap();
		try {
			const child = adoptPrewarmedEngine({ ...prewarmed, env: { ...baseEnv, ATOMIC_DEBUG_SETTING: "1" } }, [
				"--mode",
				"rpc",
			]);
			assert.ok(child, "the host adopted the child that announced late");
			children.push(child);
			const [first] = await readLines(child, 1);
			assert.equal((first?.env as Record<string, unknown> | undefined)?.ATOMIC_DEBUG_SETTING, "1");
		} finally {
			await removePreparedRpcClientBootstrapAsync(prepared);
		}
	});

	test.each([
		{ how: "exits", body: "process.exit(0);" },
		// A Node or Bun process on Windows can't close the stdout pipe it was started with while it keeps running:
		// closing file descriptor 1, the stream, or its handle leaves the pipe open, so its parent sees no end there.
		...(process.platform === "win32"
			? []
			: [{ how: "closes its stdout", body: "closeSync(1); process.stdin.resume();" }]),
	])(
		"a prewarmed child that $how without announcing ends the host's wait at once, and exactly one fresh engine starts",
		async ({ body }) => {
			const { script, dir } = writeTwoRoleScript(body);
			const prewarmedPid = await prewarmTwoRole(script, dir);
			const startedAt = performance.now();
			const prepared = await prepareRpcClientBootstrap();
			const waitedMs = performance.now() - startedAt;
			try {
				assert.ok(waitedMs < ENGINE_START_OR_EXIT_WAIT_MS / 3, `the host waited ${Math.round(waitedMs)} ms`);
				const child = startEngineAfterWait(script);
				await vi.waitFor(() => assert.ok(existsSync(join(dir, "fresh-pid"))), {
					timeout: ENGINE_START_OR_EXIT_WAIT_MS,
				});
				assert.equal(Number(readFileSync(join(dir, "fresh-pid"), "utf8")), child.pid);
				assert.notEqual(child.pid, prewarmedPid);
				await vi.waitFor(() => assert.equal(running(prewarmedPid), false), {
					timeout: ENGINE_START_OR_EXIT_WAIT_MS,
				});
				assert.equal(adoptPrewarmedEngine(twoRoleLaunch(script), []), undefined);
			} finally {
				await removePreparedRpcClientBootstrapAsync(prepared);
			}
		},
	);

	test("a prewarmed child that never announces is stopped when the host's wait runs out, which the debug log records, and exactly one fresh engine starts", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "atomic-prewarm-debug-"));
		tempDirs.push(agentDir);
		vi.stubEnv("ATOMIC_CODING_AGENT_DIR", agentDir);
		vi.stubEnv("ATOMIC_DEBUG", "1");
		const { script, dir } = writeTwoRoleScript("process.stdin.resume();");
		const prewarmedPid = await prewarmTwoRole(script, dir);
		const prepared = await prepareRpcClientBootstrap(
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			300,
		);
		try {
			await flushDebugLog();
			const records = readFileSync(getDebugLogPath(), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { event: string; data: { childPid?: number; waitedMs?: number } });
			const silent = records.filter((record) => record.event === "prewarm-not-announced");
			assert.equal(silent.length, 1, JSON.stringify(records));
			assert.equal(silent[0]!.data.childPid, prewarmedPid);
			assert.ok((silent[0]!.data.waitedMs ?? 0) >= 290, JSON.stringify(silent[0]));
			const child = startEngineAfterWait(script);
			await vi.waitFor(() => assert.ok(existsSync(join(dir, "fresh-pid"))), {
				timeout: ENGINE_START_OR_EXIT_WAIT_MS,
			});
			assert.equal(Number(readFileSync(join(dir, "fresh-pid"), "utf8")), child.pid);
			await vi.waitFor(() => assert.equal(running(prewarmedPid), false), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
		} finally {
			vi.unstubAllEnvs();
			await removePreparedRpcClientBootstrapAsync(prepared);
		}
	});

	// A host can give up on its engine before the engine starts, as one whose own runtime failed to start does: the wait
	// for a silent prewarmed child must not hold that up, and the child must not outlive it.
	test("an explicit stop while the host waits for a silent prewarmed child ends the start at once and stops the child", async () => {
		const { script, dir } = writeTwoRoleScript("process.stdin.resume();");
		const prewarmedPid = await prewarmTwoRole(script, dir);
		const client = new RpcClient({
			cliPath: script,
			runtimeExecutable: process.execPath,
			cwd: tmpdir(),
			interactiveEngine: { onDiagnostic: () => {} },
		});
		const startedAt = performance.now();
		const started = client.start();
		started.catch(() => {});
		// The start is waiting for the prewarmed child, which never announces itself.
		await new Promise((resolve) => setTimeout(resolve, 200));
		await client.stop();
		await assert.rejects(started, /Agent process stopped/);
		const endedAfterMs = performance.now() - startedAt;
		assert.ok(
			endedAfterMs < ENGINE_START_OR_EXIT_WAIT_MS / 3,
			`the start ended after ${Math.round(endedAfterMs)} ms`,
		);
		await vi.waitFor(() => assert.equal(running(prewarmedPid), false), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
		assert.equal(existsSync(join(dir, "fresh-pid")), false, "no engine was started");
	});

	// A host that ends while it waits leaves no prewarmed child behind: its exit stops the child, and a host killed outright
	// closes the child's stdin, on which a prewarmed engine exits.
	test.each([
		{
			ending: "exits",
			// A child that never reads its stdin: only the host's exit can stop it.
			childBody: "setInterval(() => {}, 1000);",
		},
		{
			ending: "is killed",
			childBody: `await (await import(${JSON.stringify(new URL("../src/modes/interactive-engine/engine-prewarm.ts", import.meta.url).href)})).readPrewarmedEngineArgs();`,
		},
	])(
		"a host that $ending while it waits for its prewarmed child leaves no child running",
		async ({ ending, childBody }) => {
			const { script, dir } = writeTwoRoleScript(childBody);
			const host = join(dir, "host.mjs");
			const exitFile = join(dir, "exit-host");
			const prewarmModule = new URL("../src/modes/interactive-engine/engine-prewarm.ts", import.meta.url).href;
			writeFileSync(
				host,
				`import { existsSync } from "node:fs";\n` +
					`import { prewarmInteractiveEngine, waitForPrewarmedEngineReady } from ${JSON.stringify(prewarmModule)};\n` +
					`prewarmInteractiveEngine([], { host: { stdinIsTTY: true, stdoutIsTTY: true, cpus: 8 }, launch: { command: "bun", args: [${JSON.stringify(script)}], cwd: ${JSON.stringify(tmpdir())}, env: { ...process.env }, detached: ${JSON.stringify(process.platform !== "win32")} }, buildIdentity: "v1:0.0.0:host-build" });\n` +
					`void waitForPrewarmedEngineReady(${ENGINE_START_OR_EXIT_WAIT_MS});\n` +
					(ending === "exits"
						? `setInterval(() => { if (existsSync(${JSON.stringify(exitFile)})) process.exit(0); }, 20);\n`
						: `setInterval(() => {}, 1000);\n`),
			);
			const hostProcess = spawn("bun", [host], { stdio: ["ignore", "ignore", "inherit"] });
			children.push(hostProcess);
			const pidFile = join(dir, "prewarmed-pid");
			await vi.waitFor(() => assert.ok(existsSync(pidFile)), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
			const prewarmedPid = Number(readFileSync(pidFile, "utf8"));
			assert.ok(Number.isInteger(prewarmedPid) && prewarmedPid > 1);
			if (ending === "exits") writeFileSync(exitFile, "");
			else hostProcess.kill("SIGKILL");
			await vi.waitFor(() => assert.equal(running(hostProcess.pid!), false), {
				timeout: ENGINE_START_OR_EXIT_WAIT_MS,
			});
			await vi.waitFor(() => assert.equal(running(prewarmedPid), false), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
		},
	);

	// The host's environment may change between the prewarm at its first line and the engine it settles on. A child
	// started with any other value of any variable must not run as its engine.
	test("stops, and adopts nothing, a child prewarmed with another value of one environment variable", async () => {
		const script = writeEngineScript();
		const prewarmed = standIn(script);
		const pid = await prewarm(script, prewarmed);
		const name = Object.keys(prewarmed.env).find(
			(key) => key !== "ATOMIC_DEBUG_SETTING" && key !== "HTTP_PROXY" && key !== "HTTPS_PROXY",
		);
		assert.ok(name);
		const settled = { ...prewarmed, env: { ...prewarmed.env, [name]: `${prewarmed.env[name]}-changed` } };
		assert.equal(adoptPrewarmedEngine(settled, ["--mode", "rpc"]), undefined);
		assert.equal(adoptPrewarmedEngine(prewarmed, ["--mode", "rpc"]), undefined, "the prewarmed child was discarded");
		await vi.waitFor(() => assert.equal(running(pid), false), { timeout: ENGINE_START_OR_EXIT_WAIT_MS });
	});

	test("a launch differs from another in any of its executable, arguments, directory, environment or group", () => {
		const base = launch();
		assert.equal(sameEngineLaunch(base, launch()), true);
		for (const changed of [
			launch({ command: "node" }),
			launch({ args: [...base.args, "--max-old-space-size=8192"] }),
			launch({ cwd: join(tmpdir(), "elsewhere") }),
			launch({ env: { ...base.env, ATOMIC_OFFLINE: "1" } }),
			launch({ env: { ...base.env, AI_AGENT: `${base.env.AI_AGENT}-changed` } }),
			launch({ env: Object.fromEntries(Object.entries(base.env).slice(1)) }),
			launch({ detached: !base.detached }),
		]) {
			assert.equal(sameEngineLaunch(base, changed), false);
		}
	});
});

describe("whether an interactive host prewarms its engine", () => {
	test("only an options-only invocation on a terminal, with a second CPU to load it on, is prewarmed", () => {
		const terminal = { stdinIsTTY: true, stdoutIsTTY: true, cpus: 8 };
		for (const args of [[], ["--model", "gpt"], ["--continue"]]) {
			assert.equal(shouldPrewarmInteractiveEngine(args, terminal), true, JSON.stringify(args));
		}
		for (const args of [
			["install", "npm:pkg"],
			["fix the bug"],
			["-p", "hi"],
			["--mode", "rpc"],
			["--help"],
			["--version"],
			["--internal-engine-bootstrap", "x"],
		]) {
			assert.equal(shouldPrewarmInteractiveEngine(args, terminal), false, JSON.stringify(args));
		}
		assert.equal(shouldPrewarmInteractiveEngine([], { ...terminal, stdinIsTTY: false }), false);
		assert.equal(shouldPrewarmInteractiveEngine([], { ...terminal, stdoutIsTTY: false }), false);
		assert.equal(shouldPrewarmInteractiveEngine([], { ...terminal, cpus: 1 }), false);
	});
});
