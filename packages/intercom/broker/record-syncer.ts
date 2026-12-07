import { Worker } from "node:worker_threads";

// Node evaluates this source as an ES module, which has no require, when --input-type=module reaches the worker (from
// NODE_OPTIONS, or the process's flags under the permission model) (#6110); `builtin` loads Node's modules either way.
const SYNCER_SOURCE = `
const builtin = typeof require === "function" ? require : (id) => process.getBuiltinModule(id);
const { parentPort, workerData, receiveMessageOnPort } = builtin("node:worker_threads");
const fs = builtin("node:fs");
process.emitWarning = () => {};
const { DatabaseSync } = builtin("node:sqlite");
const walPath = workerData.path + "-wal";
let wal;
let database;
parentPort.on("message", (first) => {
  // Every request already queued is answered by the same sync: each asks that what was committed before it is durable.
  let through = first.id;
  for (let next = receiveMessageOnPort(parentPort); next !== undefined; next = receiveMessageOnPort(parentPort))
    through = next.message.id;
  try {
    if (workerData.delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.delayMs);
    if (workerData.fails) throw new Error("disk I/O error");
    if (wal === undefined) {
      try {
        wal = fs.openSync(walPath, "r+");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    if (wal !== undefined) {
      fs.fsyncSync(wal);
      // The broker's connection never checkpoints (that would sync on its thread): the log is copied into the database
      // here once it has grown, as SQLite's own automatic checkpoint would.
      if (fs.fstatSync(wal).size > workerData.checkpointBytes) {
        if (database === undefined) {
          database = new DatabaseSync(workerData.path);
          database.exec("PRAGMA busy_timeout = " + workerData.busyTimeoutMs);
        }
        database.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
      }
    }
    parentPort.postMessage({ through, ok: true });
  } catch (error) {
    parentPort.postMessage({ through, ok: false, message: error instanceof Error ? error.message : String(error) });
  }
});
`;

/** The log size past which the syncing thread copies it into the database: SQLite's own default, 1,000 pages. */
const CHECKPOINT_BYTES = 4 * 1024 * 1024;

/**
 * Syncs a SQLite database's write-ahead log on a thread of its own. The connection that writes it commits without
 * syncing (`synchronous = NORMAL`, no automatic checkpoint), so a commit never waits for the disk on that connection's
 * thread; what it committed is durable once a sync it asked for after the commit has resolved.
 */
export interface RecordSyncer {
	/** Resolves once everything committed before this call is durable; rejects when the sync failed. */
	sync(): Promise<void>;
	/** Ends the thread. What it had not answered is left to the caller, which syncs the log itself as it closes. */
	stop(): void;
}

export function startRecordSyncer(
	path: string,
	{ busyTimeoutMs, delayMs = 0, fails = false }: { busyTimeoutMs: number; delayMs?: number; fails?: boolean },
): RecordSyncer {
	const worker = new Worker(SYNCER_SOURCE, {
		eval: true,
		// None of the process's flags: its preloads would run again here, and its `--input-type=module` would make the
		// source a module. Under Node's permission model a worker is restricted only by the flags it starts with, so there
		// it keeps them.
		execArgv: process.permission === undefined ? [] : undefined,
		workerData: { path, busyTimeoutMs, delayMs, fails, checkpointBytes: CHECKPOINT_BYTES },
	});
	// Held open only while a sync is awaited, so an idle syncer never keeps the process alive.
	worker.unref();
	let nextId = 0;
	let stopped = false;
	const waiting = new Map<number, { resolve(): void; reject(error: Error): void }>();
	const settleThrough = (through: number, error?: Error): void => {
		for (const [id, waiter] of waiting) {
			if (id > through) continue;
			waiting.delete(id);
			if (error === undefined) waiter.resolve();
			else waiter.reject(error);
		}
		if (waiting.size === 0) worker.unref();
	};
	const failAll = (error: Error): void => settleThrough(Number.POSITIVE_INFINITY, error);
	worker.on("message", (answer: { through: number; ok: boolean; message?: string }) =>
		settleThrough(answer.through, answer.ok ? undefined : new Error(answer.message ?? "the log could not be synced")),
	);
	worker.on("error", (error) => failAll(error));
	worker.on("exit", (code) => {
		if (!stopped) failAll(new Error(`the thread syncing the log exited with code ${code}`));
	});
	return {
		sync: () => {
			if (stopped) return Promise.reject(new Error("the thread syncing the log has stopped"));
			const id = ++nextId;
			const answered = new Promise<void>((resolve, reject) => waiting.set(id, { resolve, reject }));
			worker.ref();
			worker.postMessage({ id });
			return answered;
		},
		stop: () => {
			stopped = true;
			waiting.clear();
			void worker.terminate();
		},
	};
}
