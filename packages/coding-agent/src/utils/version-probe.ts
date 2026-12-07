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
try {
  execFile(workerData.file, ["--version"], options, (error, stdout) => {
    parentPort.postMessage({ ok: error === null || error === undefined, stdout: String(stdout ?? "") });
  });
} catch (error) {
  parentPort.postMessage({ refused: { message: String(error?.message ?? error), code: error?.code } });
}
`;

/** What the worker answers: the probe's result, or why it could not start the process. */
type WorkerAnswer = VersionProbeResult | { readonly refused: { readonly message: string; readonly code?: unknown } };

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

/**
 * The probe worker's own environment: the process's, without a compile cache. A worker that inherits
 * `NODE_COMPILE_CACHE` writes that cache as it ends, and a session that leaves a cold cache to its quit must find
 * nothing written before then. The probe's process gets the caller's environment, as before.
 */
function probeWorkerEnvironment(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1" };
	delete env.NODE_COMPILE_CACHE;
	return env;
}

function probeOnWorker(file: string, options: VersionProbeOptions): Promise<VersionProbeResult> {
	return new Promise((resolvePromise, rejectPromise) => {
		let settled = false;
		const settle = (outcome: () => void) => {
			if (settled) return;
			settled = true;
			outcome();
		};
		// A worker that never came online started no process: the probe runs on this thread instead, as before, and its
		// result, or its failure to start the process, is the caller's.
		const probeHere = () => settle(() => resolvePromise(probeOnThisThread(file, options)));
		let worker: Worker;
		try {
			worker = new Worker(PROBE_WORKER_SOURCE, {
				eval: true,
				execArgv: evalWorkerExecArgv(),
				env: probeWorkerEnvironment(),
				workerData: { file, env: { ...options.env }, timeoutMs: options.timeoutMs },
			});
		} catch {
			probeHere();
			return;
		}
		let online = false;
		// Once the worker runs, it may have started the process: a worker that ends without an answer fails the probe
		// rather than starting the process again.
		const ended = (cause: unknown) => {
			if (!online) {
				probeHere();
				return;
			}
			settle(() =>
				rejectPromise(new Error(`The worker running "${file} --version" ended without its result.`, { cause })),
			);
		};
		worker.once("online", () => {
			online = true;
		});
		// Once it answers the worker ends, even when something NODE_OPTIONS preloads into it would keep it running.
		worker.once("message", (answer: WorkerAnswer) => {
			settle(() =>
				"refused" in answer
					? rejectPromise(Object.assign(new Error(answer.refused.message), { code: answer.refused.code }))
					: resolvePromise(answer),
			);
			void worker.terminate();
		});
		worker.once("error", ended);
		worker.once("exit", (code) => ended(new Error(`exit code ${code}`)));
	});
}

/** Runs `<file> --version` (see {@link probeVersionsOffThisThread} for the thread that starts it). */
export function runVersionProbe(file: string, options: VersionProbeOptions): Promise<VersionProbeResult> {
	return offThisThread && process.platform === "win32"
		? probeOnWorker(file, options)
		: probeOnThisThread(file, options);
}
