import { spawn } from "node:child_process";
import { Socket } from "node:net";
import { totalmem } from "node:os";
import { getHeapStatistics } from "node:v8";
import { ENV_HEAP_MB, getEnvValue } from "../config.js";
import { commandLineSetsHeapSize, engineHeapRuntimeArgs } from "../modes/interactive-engine/engine-heap.ts";
import { hasInteractiveEngineBootstrapArg } from "./interactive-engine-bootstrap.ts";

const HEAP_RELAUNCHED_ENV = "ATOMIC_INTERNAL_HEAP_RELAUNCHED";
/** Names the relaunched child's file descriptor whose other end only the relaunching parent holds. */
const HEAP_RELAUNCH_LIFELINE_ENV = "ATOMIC_INTERNAL_HEAP_RELAUNCH_LIFELINE";
const LIFELINE_FD = 3;

export interface TerminalState {
	readonly stdinIsTTY: boolean;
	readonly stdoutIsTTY: boolean;
}

/** Mirrors `resolveAppMode`: rpc, json and print modes, including print selected by piped input or output. */
export function isHeadlessInvocation(args: readonly string[], terminal: TerminalState): boolean {
	if (hasInteractiveEngineBootstrapArg(args) || args.includes("--help") || args.includes("-h")) return false;
	const explicit = args.some(
		(arg, index) =>
			arg === "-p" || arg === "--print" || (arg === "--mode" && ["json", "rpc"].includes(args[index + 1] ?? "")),
	);
	return explicit || !terminal.stdinIsTTY || !terminal.stdoutIsTTY;
}

/**
 * Heap flags a headless run on Node should be relaunched with, or none. Interactive sessions size their engine
 * child instead, and a process that was already relaunched or started with an explicit heap size keeps its own.
 * A process that {@link relaunchWithHeap} started also begins to follow its parent here: see
 * {@link endWithRelaunchingParent}.
 */
export function headlessHeapRelaunchArgs(args: readonly string[]): string[] {
	const terminal = { stdinIsTTY: process.stdin.isTTY === true, stdoutIsTTY: process.stdout.isTTY === true };
	if (process.env[HEAP_RELAUNCHED_ENV] !== undefined) {
		delete process.env[HEAP_RELAUNCHED_ENV];
		endWithRelaunchingParent();
		return [];
	}
	if (!isHeadlessInvocation(args, terminal) || commandLineSetsHeapSize(process.execArgv)) return [];
	// Bun gets no heap flags, and reading its heap statistics alone takes about 14 ms.
	if ("bun" in process.versions) return [];
	return engineHeapRuntimeArgs({
		runsOnNode: true,
		totalMemoryBytes: totalmem(),
		constrainedMemoryBytes: process.constrainedMemory(),
		currentHeapLimitBytes: getHeapStatistics().heap_size_limit,
		nodeOptions: process.env.NODE_OPTIONS,
		execArgv: [],
		configuredHeapMb: getEnvValue(ENV_HEAP_MB),
	});
}

/**
 * Runs this CLI again with the heap flags, passing through stdio, termination signals and the exit status.
 *
 * The child also gets a lifeline on file descriptor 3: a pipe whose other end only this process holds and never
 * writes to. However this process ends, even by SIGKILL, the system closes its end, and the child ends itself (see
 * {@link endWithRelaunchingParent}) instead of running on, for example publishing a snapshot after its caller gave up.
 */
export function relaunchWithHeap(heapArgs: readonly string[], args: readonly string[]): void {
	const child = spawn(process.execPath, [...heapArgs, ...process.execArgv, process.argv[1]!, ...args], {
		stdio: ["inherit", "inherit", "inherit", "pipe"],
		env: { ...process.env, [HEAP_RELAUNCHED_ENV]: "1", [HEAP_RELAUNCH_LIFELINE_ENV]: String(LIFELINE_FD) },
	});
	const lifeline = child.stdio[LIFELINE_FD] as Socket | null;
	lifeline?.on("error", () => {});
	lifeline?.unref();
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
	child.on("error", (error) => {
		process.stderr.write(`Failed to start Atomic with a larger heap: ${error.message}\n`);
		process.exit(1);
	});
	child.on("exit", (code, signal) => {
		if (signal) {
			process.removeAllListeners(signal);
			process.kill(process.pid, signal);
			return;
		}
		process.exit(code ?? 1);
	});
}

/**
 * In a child that {@link relaunchWithHeap} started, ends this process as a SIGTERM would once the relaunching parent is
 * gone, so its SIGTERM handlers run (a snapshot save stops before it moves the chain head). Does nothing in any other
 * process. The lifeline never keeps this process running.
 */
function endWithRelaunchingParent(): void {
	if (process.env[HEAP_RELAUNCH_LIFELINE_ENV] !== String(LIFELINE_FD)) return;
	delete process.env[HEAP_RELAUNCH_LIFELINE_ENV];
	let lifeline: Socket;
	try {
		lifeline = new Socket({ fd: LIFELINE_FD, readable: true, writable: false });
	} catch {
		return;
	}
	let ended = false;
	const parentGone = () => {
		if (ended) return;
		ended = true;
		lifeline.destroy();
		endAsTerminated();
	};
	lifeline.on("end", parentGone);
	lifeline.on("close", parentGone);
	lifeline.on("error", parentGone);
	lifeline.resume();
	lifeline.unref();
}

/** Ends this process the way SIGTERM does. Windows can't deliver SIGTERM, so its listeners run directly there. */
function endAsTerminated(): void {
	if (process.platform !== "win32") {
		process.kill(process.pid, "SIGTERM");
		return;
	}
	if (process.listenerCount("SIGTERM") > 0) process.emit("SIGTERM", "SIGTERM");
	else process.exit(1);
}
