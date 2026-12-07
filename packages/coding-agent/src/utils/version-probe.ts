import { execFile } from "child_process";
import { Worker } from "worker_threads";
import { EVAL_WORKER_BUILTIN, evalWorkerExecArgv } from "./worker-threads.js";

/** What `<file> --version` printed, and whether it exited with status 0. */
export interface VersionProbeResult {
	readonly ok: boolean;
	readonly stdout: string;
}

export interface VersionProbeOptions {
	readonly env: NodeJS.ProcessEnv;
	readonly timeoutMs?: number;
}

const PROBE_WORKER_SOURCE = `${EVAL_WORKER_BUILTIN}
const { parentPort, workerData } = builtin("node:worker_threads");
const { execFile } = builtin("node:child_process");
const options = workerData.timeoutMs === undefined ? { env: workerData.env } : { env: workerData.env, timeout: workerData.timeoutMs };
execFile(workerData.file, ["--version"], options, (error, stdout) => {
  parentPort.postMessage({ ok: error === null || error === undefined, stdout: String(stdout ?? "") });
});
`;

let offThisThread = false;

/**
 * From now on, on Windows, version probes start their process on a worker thread. Windows creates a process on the
 * thread that asks for it, and on a busy machine that has held the interactive host's event loop for half a second
 * while the user typed, so the host calls this before its tool readiness check. Elsewhere starting a process takes a
 * fraction of a millisecond, and nothing changes.
 */
export function probeVersionsOffThisThread(): void {
	offThisThread = true;
}

function probeOnThisThread(file: string, options: VersionProbeOptions): Promise<VersionProbeResult> {
	return new Promise((resolvePromise) => {
		execFile(
			file,
			["--version"],
			options.timeoutMs === undefined ? { env: options.env } : { env: options.env, timeout: options.timeoutMs },
			(error, stdout) => resolvePromise({ ok: error === null || error === undefined, stdout: String(stdout ?? "") }),
		);
	});
}

function probeOnWorker(file: string, options: VersionProbeOptions): Promise<VersionProbeResult> {
	return new Promise((resolvePromise) => {
		let settled = false;
		const settle = (result: VersionProbeResult) => {
			if (settled) return;
			settled = true;
			resolvePromise(result);
		};
		// A worker that cannot start, or ends without an answer, leaves the probe to this thread, as before.
		let fellBack = false;
		const probeHere = () => {
			if (settled || fellBack) return;
			fellBack = true;
			void probeOnThisThread(file, options).then(settle);
		};
		let worker: Worker;
		try {
			worker = new Worker(PROBE_WORKER_SOURCE, {
				eval: true,
				execArgv: evalWorkerExecArgv(),
				workerData: { file, env: { ...options.env }, timeoutMs: options.timeoutMs },
			});
		} catch {
			probeHere();
			return;
		}
		worker.once("message", (result: VersionProbeResult) => settle(result));
		worker.once("error", probeHere);
		worker.once("exit", probeHere);
	});
}

/** Runs `<file> --version` (see {@link probeVersionsOffThisThread} for the thread that starts it). */
export function runVersionProbe(file: string, options: VersionProbeOptions): Promise<VersionProbeResult> {
	return offThisThread && process.platform === "win32"
		? probeOnWorker(file, options)
		: probeOnThisThread(file, options);
}
