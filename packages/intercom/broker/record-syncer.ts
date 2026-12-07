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
let database;
let commitsSinceCheckpoint = 0;
// The log the writing connection holds open, as its owner opened it once: synced only while its path still names that
// file. A log moved or replaced at its path is not the one recovery would read after a crash, so nothing synced in it
// is known to be durable, and nothing is synced in a file that only took its name.
function heldLog(wal) {
  const held = fs.fstatSync(wal);
  const atPath = fs.statSync(walPath);
  if (held.ino !== atPath.ino || held.dev !== atPath.dev) throw new Error("the log at " + walPath + " is not the one the database writes");
  return wal;
}
parentPort.on("message", (first) => {
  // Every request already queued is answered by the same sync: each asks that what was committed before it is durable.
  let through = first.id;
  let commits = first.commits;
  const wal = first.wal;
  for (let next = receiveMessageOnPort(parentPort); next !== undefined; next = receiveMessageOnPort(parentPort)) {
    through = next.message.id;
    commits += next.message.commits;
  }
  try {
    if (workerData.delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.delayMs);
    if (workerData.fails) throw new Error("disk I/O error");
    fs.fsyncSync(heldLog(wal));
    // The writing connection never checkpoints (that would sync on its thread): the log is copied into the database
    // here once about as much was committed as SQLite's own automatic checkpoint waits for. Counted in commits, not in
    // the log's size: a log that was copied keeps its size as it is written over again.
    commitsSinceCheckpoint += commits;
    if (commitsSinceCheckpoint >= workerData.checkpointCommits) {
      if (database === undefined) {
        database = new DatabaseSync(workerData.path);
        database.exec("PRAGMA busy_timeout = " + workerData.busyTimeoutMs);
      }
      const progress = database.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
      // Copied in full, the log starts over; a reader that kept part of it back has the rest copied next time.
      if (progress !== undefined && progress.busy === 0 && progress.log === progress.checkpointed) commitsSinceCheckpoint = 0;
    }
    parentPort.postMessage({ through, ok: true });
  } catch (error) {
    parentPort.postMessage({ through, ok: false, message: error instanceof Error ? error.message : String(error) });
  }
});
`;

/**
 * How many commits the syncing thread lets pass between copies of the log into the database: about SQLite's own
 * automatic checkpoint of 1,000 pages, with a few pages per commit. Each copy lets the log start over, and the writing
 * connection syncs the log's header then, once.
 */
const CHECKPOINT_COMMITS = 250;

/**
 * Syncs a SQLite database's write-ahead log on a thread of its own. The connection that writes it commits without
 * syncing (`synchronous = NORMAL`, no automatic checkpoint), so a commit does not wait for the disk on that connection's
 * thread; what it committed is durable once a sync it asked for after the commit has resolved.
 */
export interface RecordSyncer {
	/**
	 * Resolves once everything committed before this call is durable; rejects when the sync failed or cannot run, and
	 * after any sync failed, as nothing committed since that failure is known to be durable. `wal`:
	 * the descriptor of the log, opened once by the cache that writes it (worker threads share the process's
	 * descriptors), so the sync never takes a file that only has the log's name.
	 */
	sync(wal: number): Promise<void>;
	/**
	 * Ends the thread. Every sync still waiting, and every later one, is rejected: the caller syncs the log itself as it
	 * closes, and settles what waited on those syncs from that.
	 */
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
		workerData: { path, busyTimeoutMs, delayMs, fails, checkpointCommits: CHECKPOINT_COMMITS },
	});
	// Held open only while a sync is awaited, so an idle syncer never keeps the process alive.
	worker.unref();
	let nextId = 0;
	/** Set once the thread can sync no more (it failed, exited or was stopped): every sync from then on is refused. */
	let ended: Error | undefined;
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
	const end = (error: Error): void => {
		ended ??= error;
		settleThrough(Number.POSITIVE_INFINITY, ended);
	};
	worker.on("message", (answer: { through: number; ok: boolean; message?: string }) => {
		if (answer.ok) {
			settleThrough(answer.through);
			return;
		}
		// A sync that failed may have lost what it was to make durable, and a later sync that succeeds does not show it was
		// written (a failed write-back is not retried): every sync from here on is refused, as when the thread ended.
		end(new Error(answer.message ?? "the log could not be synced"));
		void worker.terminate();
	});
	worker.on("error", (error) => end(error));
	worker.on("exit", (code) => end(new Error(`the thread syncing the log exited with code ${code}`)));
	return {
		sync: (wal) => {
			if (ended !== undefined) return Promise.reject(ended);
			const id = ++nextId;
			const answered = new Promise<void>((resolve, reject) => waiting.set(id, { resolve, reject }));
			worker.ref();
			// One request per commit: the thread counts them toward its next copy of the log into the database.
			worker.postMessage({ id, commits: 1, wal });
			return answered;
		},
		stop: () => {
			end(new Error("the thread syncing the log has stopped"));
			void worker.terminate();
		},
	};
}
