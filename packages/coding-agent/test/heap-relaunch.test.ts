import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "vitest";
import { headlessHeapRelaunchArgs, isHeadlessInvocation } from "../src/utils/heap-relaunch.js";
import { INTERACTIVE_ENGINE_BOOTSTRAP_FLAG } from "../src/utils/interactive-engine-bootstrap.js";

const terminal = { stdinIsTTY: true, stdoutIsTTY: true };

describe("headless heap relaunch detection", () => {
	it("treats print, json and rpc runs as headless", () => {
		for (const args of [
			["-p", "hi"],
			["--print", "hi"],
			["--mode", "json", "-p", "hi"],
			["--mode", "rpc"],
		]) {
			assert.equal(isHeadlessInvocation(args, terminal), true, args.join(" "));
		}
	});

	it("treats runs with piped input or output as headless print runs, as resolveAppMode does", () => {
		assert.equal(isHeadlessInvocation([], { stdinIsTTY: false, stdoutIsTTY: true }), true);
		assert.equal(isHeadlessInvocation(["hi"], { stdinIsTTY: true, stdoutIsTTY: false }), true);
	});

	it("leaves interactive sessions, text mode and help alone", () => {
		for (const args of [[], ["--session", "abc"], ["--mode", "text"], ["--mode"]]) {
			assert.equal(isHeadlessInvocation(args, terminal), false, args.join(" "));
		}
		assert.equal(isHeadlessInvocation(["--help"], { stdinIsTTY: true, stdoutIsTTY: false }), false);
	});

	it("never relaunches the interactive engine child, whose host already sized it", () => {
		const engineArgs = ["--mode", "rpc", INTERACTIVE_ENGINE_BOOTSTRAP_FLAG, "/tmp/bootstrap"];
		assert.equal(isHeadlessInvocation(engineArgs, { stdinIsTTY: false, stdoutIsTTY: false }), false);
	});
});

const RELAUNCH_ENV = ["ATOMIC_HEAP_MB", "NODE_OPTIONS", "ATOMIC_INTERNAL_HEAP_RELAUNCHED"];

describe("headless heap relaunch", () => {
	function relaunchArgsWith(execArgv: readonly string[]): string[] {
		const savedExecArgv = process.execArgv;
		const savedEnv = Object.fromEntries(
			RELAUNCH_ENV.map((name): [string, string | undefined] => [name, process.env[name]]),
		);
		process.execArgv = [...execArgv];
		// A size of its own makes a run without a heap size on its command line relaunch on any machine, unless
		// NODE_OPTIONS sets one or the run is itself the relaunch.
		process.env.ATOMIC_HEAP_MB = "1234";
		delete process.env.NODE_OPTIONS;
		delete process.env.ATOMIC_INTERNAL_HEAP_RELAUNCHED;
		try {
			return headlessHeapRelaunchArgs(["--print", "hi"]);
		} finally {
			process.execArgv = savedExecArgv;
			for (const [name, value] of Object.entries(savedEnv)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	}

	it("relaunches a run whose command line sets no heap size", () => {
		assert.deepEqual(relaunchArgsWith([]), ["--max-old-space-size=1234"]);
		assert.deepEqual(relaunchArgsWith(["--max-semi-space-size=64"]), ["--max-old-space-size=1234"]);
	});

	it("keeps any heap size the run's command line sets, without starting a second process", () => {
		for (const execArgv of [
			["--max-old-space-size=4096"],
			["--max-old-space-size-percentage=25"],
			["--max_old_space_size_percentage", "25"],
			["--max-heap-size=4096"],
		]) {
			assert.deepEqual(relaunchArgsWith(execArgv), [], execArgv.join(" "));
		}
	});
});

// Atomic's sources import `.js` specifiers that name `.ts` files; Bun resolves them, and so does this hook for Node.
const RESOLVE_TS_SOURCES = `import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
	try { return nextResolve(specifier, context); }
	catch (error) { if (/^\\.\\.?\\//.test(specifier) && specifier.endsWith(".js")) return nextResolve(specifier.slice(0, -3) + ".ts", context); throw error; }
} });`;

/** Two Node processes load the relaunch module from source: structural, not a slow test. */
const PARENT_DEATH_TIMEOUT_MS = 60_000;

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("headless heap relaunch when the parent dies", () => {
	it(
		"ends the relaunched child, as SIGTERM would on Linux and macOS, soon after the parent is killed",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "atomic-heap-relaunch-"));
			const moduleUrl = pathToFileURL(fileURLToPath(new URL("../src/utils/heap-relaunch.ts", import.meta.url))).href;
			const script = join(dir, "relaunch.mjs");
			// The parent relaunches this script; the child waits on a timer, as a save waits on the network.
			writeFileSync(
				script,
				`import { headlessHeapRelaunchArgs, relaunchWithHeap } from ${JSON.stringify(moduleUrl)};
				if (process.env.ATOMIC_INTERNAL_HEAP_RELAUNCHED === undefined) {
					relaunchWithHeap(["--max-old-space-size=256"], []);
				} else {
					headlessHeapRelaunchArgs(["--print", "hi"]);
					process.on("SIGTERM", () => { process.stdout.write("child stopped\\n"); process.exit(0); });
					setInterval(() => {}, 60_000);
					process.stdout.write("child " + process.pid + "\\n");
				}`,
			);
			const parent = spawn(
				process.execPath,
				["--import", `data:text/javascript,${encodeURIComponent(RESOLVE_TS_SOURCES)}`, script],
				{ stdio: ["ignore", "pipe", "inherit"] },
			);
			let output = "";
			const outputMatching = (pattern: RegExp, timeoutMs: number) =>
				new Promise<RegExpMatchArray | null>((resolve) => {
					const check = () => {
						const match = output.match(pattern);
						if (match === null) return false;
						clearTimeout(timer);
						parent.stdout.off("data", onData);
						resolve(match);
						return true;
					};
					const onData = (chunk: Buffer) => {
						output += chunk.toString();
						check();
					};
					const timer = setTimeout(() => {
						parent.stdout.off("data", onData);
						resolve(null);
					}, timeoutMs);
					parent.stdout.on("data", onData);
					check();
				});
			let childPid: number | undefined;
			try {
				const started = await outputMatching(/child (\d+)\n/, 30_000);
				assert.ok(started, `the relaunched child started (output: ${JSON.stringify(output)})`);
				childPid = Number(started[1]);
				parent.kill("SIGKILL");
				// Windows has no SIGTERM: a child Node.js starts there without `detached` ends with its parent.
				if (process.platform !== "win32") {
					const stopped = await outputMatching(/child stopped\n/, 5_000);
					assert.ok(stopped, "the child's SIGTERM handler ran after its parent was killed");
				}
				// It takes milliseconds; the margin is for a loaded test machine.
				const deadline = Date.now() + 5_000;
				while (isRunning(childPid) && Date.now() < deadline)
					await new Promise((resolve) => setTimeout(resolve, 20));
				assert.equal(isRunning(childPid), false, "the child exited");
			} finally {
				parent.kill("SIGKILL");
				if (childPid !== undefined && isRunning(childPid)) process.kill(childPid, "SIGKILL");
				rmSync(dir, { recursive: true, force: true });
			}
		},
		PARENT_DEATH_TIMEOUT_MS,
	);
});

describe("headless heap relaunch and the folder it started in", () => {
	// Linux names a process's current folder under /proc; elsewhere the relaunch moves in the same way.
	it.skipIf(process.platform !== "linux")(
		"the parent leaves its folder once it only waits for the relaunched child, so a save there can detach the worktree",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "atomic-heap-relaunch-folder-"));
			const moduleUrl = pathToFileURL(fileURLToPath(new URL("../src/utils/heap-relaunch.ts", import.meta.url))).href;
			const script = join(dir, "relaunch.mjs");
			writeFileSync(
				script,
				`import { readlinkSync } from "node:fs";
				import { relaunchWithHeap } from ${JSON.stringify(moduleUrl)};
				if (process.env.ATOMIC_INTERNAL_HEAP_RELAUNCHED === undefined) {
					relaunchWithHeap(["--max-old-space-size=256"], []);
				} else {
					process.stdout.write("parent folder " + readlinkSync("/proc/" + process.ppid + "/cwd") + "\\n");
				}`,
			);
			const parent = spawn(
				process.execPath,
				["--import", `data:text/javascript,${encodeURIComponent(RESOLVE_TS_SOURCES)}`, script],
				{ cwd: dir, stdio: ["ignore", "pipe", "inherit"] },
			);
			try {
				let output = "";
				parent.stdout.on("data", (chunk: Buffer) => {
					output += chunk.toString();
				});
				const code = await new Promise<number | null>((resolve) => parent.on("exit", resolve));
				assert.equal(code, 0, output);
				assert.equal(output, "parent folder /\n");
			} finally {
				parent.kill("SIGKILL");
				rmSync(dir, { recursive: true, force: true });
			}
		},
		PARENT_DEATH_TIMEOUT_MS,
	);
});
