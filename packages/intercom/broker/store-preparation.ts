import { Worker } from "node:worker_threads";

/** A column added to a table after its schema was first written: added when the table lacks it. */
export interface AddedColumn {
	readonly table: string;
	readonly column: string;
	readonly definition: string;
}

/**
 * One SQLite file to make ready on a thread of its own: opened (created when missing), set up, its schema written in one
 * transaction, then closed. A connection the broker opens on the file afterwards finds the schema there and writes
 * nothing to make it, so it never waits for the disk to sync while the broker answers its sessions.
 */
export interface StoreFilePreparation {
	readonly path: string;
	readonly busyTimeoutMs: number;
	/** Statements run before the schema's transaction, such as the journal mode. */
	readonly settings: readonly string[];
	/** The schema: every statement must leave a file that already has it as it is. */
	readonly schema: string;
	readonly addedColumns?: readonly AddedColumn[];
}

// Node evaluates this source as an ES module, which has no require, when --input-type=module reaches the worker (from
// NODE_OPTIONS, or the process's flags under the permission model) (#6110); `builtin` loads Node's modules either way.
const PREPARATION_SOURCE = `
const builtin = typeof require === "function" ? require : (id) => process.getBuiltinModule(id);
const { workerData, parentPort } = builtin("node:worker_threads");
const { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, statSync, unlinkSync } = builtin("node:fs");
process.emitWarning = () => {};
const { DatabaseSync } = builtin("node:sqlite");
const { pathToFileURL } = builtin("node:url");
// SQLite opens the file this thread opened or made, and never makes one itself (mode=rw): a file it would make could land
// in a directory made again at the path, outside what the checks below can remove.
const existingOnly = (path) => {
  const url = pathToFileURL(path);
  url.searchParams.set("mode", "rw");
  return url;
};
const FENCE = "its Intercom directory is no longer this broker's";
// The directory the broker holds, by the identity directory-hold.ts gives it: checked right before each step that can
// create or write a file in it, and again right after, with the file the step used.
const directory = workerData.directory;
const held = () => {
  if (directory === undefined) return true;
  try {
    const stats = statSync(directory.path, { bigint: true });
    if (!stats.isDirectory()) return false;
    const identity = process.platform === "win32"
      ? stats.dev + ":" + stats.ino + ":" + stats.birthtimeNs
      : stats.dev + ":" + stats.ino;
    return identity === directory.identity;
  } catch {
    return false;
  }
};
// What is at path now: a regular file's device and inode, or nothing.
const fileAt = (path) => {
  try {
    const stats = lstatSync(path, { bigint: true });
    return stats.isFile() ? stats.dev + ":" + stats.ino : undefined;
  } catch {
    return undefined;
  }
};
// A test stops the thread at a named step, until it says to go on.
const pause = (step) => {
  const at = workerData.pauseAt;
  if (at === undefined || at.step !== step) return;
  Atomics.store(at.signal, 0, 1);
  Atomics.notify(at.signal, 0);
  Atomics.wait(at.signal, 0, 1);
};
try {
  if (workerData.delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.delayMs);
  for (const file of workerData.files) {
    if (!held()) throw new Error(FENCE);
    pause("create");
    // Opened, or made, here first: the file this thread holds is what the checks below compare the path with. Made
    // exclusively, so the thread knows whether this step made it.
    let created = true;
    let fd;
    try {
      fd = openSync(file.path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      created = false;
      fd = openSync(file.path, constants.O_RDWR);
    }
    let own;
    try {
      const stats = fstatSync(fd, { bigint: true });
      own = stats.dev + ":" + stats.ino;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    // The directory is still the one held, and the file at the path is still this thread's.
    const landed = () => held() && fileAt(file.path) === own;
    let database;
    let open = true;
    // Each closed once: a number closed twice could by then name a file another thread of the broker opened.
    const close = () => {
      try { database?.close(); } catch {}
      database = undefined;
      if (open) {
        open = false;
        try { closeSync(fd); } catch {}
      }
    };
    try {
      if (!landed()) throw new Error(FENCE);
      pause("open");
      try {
        database = new DatabaseSync(existingOnly(file.path));
      } catch (error) {
        if (!landed()) throw new Error(FENCE);
        throw error;
      }
      if (!landed()) throw new Error(FENCE);
      if (process.platform !== "win32") fchmodSync(fd, 0o600);
      database.exec("PRAGMA busy_timeout = " + file.busyTimeoutMs);
      const step = (statement) => {
        if (!landed()) throw new Error(FENCE);
        database.exec(statement);
        if (!landed()) throw new Error(FENCE);
      };
      for (const setting of file.settings) step(setting);
      database.exec("BEGIN");
      try {
        step(file.schema);
        for (const added of file.addedColumns ?? []) {
          const columns = database.prepare("PRAGMA table_info(" + added.table + ")").all();
          if (!columns.some((column) => column.name === added.column))
            step("ALTER TABLE " + added.table + " ADD COLUMN " + added.column + " " + added.definition);
        }
        if (!landed()) throw new Error(FENCE);
        database.exec("COMMIT");
        pause("committed");
        if (!landed()) throw new Error(FENCE);
      } catch (error) {
        try { database.exec("ROLLBACK"); } catch {}
        throw error;
      }
    } catch (error) {
      // A file this step made that ended up outside the held directory is removed, while the path still names it.
      close();
      if (error instanceof Error && error.message === FENCE && created && fileAt(file.path) === own) {
        try { unlinkSync(file.path); } catch {}
      }
      throw error;
    } finally {
      close();
    }
  }
  parentPort.postMessage({ ok: true });
} catch (error) {
  parentPort.postMessage({ ok: false, message: error instanceof Error ? error.message : String(error) });
}
`;

/**
 * Preparation that outlasts this is given up: its thread may still hold the files (a write it waits in cannot be
 * stopped), so the broker keeps those stores in memory rather than open the files beside it.
 */
export const STORE_PREPARATION_WAIT_MS = 30_000;

/** The files were not ready within the wait. The thread making them ready is told to end, and may hold them until it does. */
export class StoreFilesNotReadyInTime extends Error {
	/** Settles once the timed-out worker thread has exited so callers know the files are no longer held by it. */
	readonly settled: Promise<void>;

	constructor(message: string, settled: Promise<void> = Promise.resolve()) {
		super(message);
		this.settled = settled;
	}
}

export interface StorePreparationOptions {
	/** How long a test makes the preparation take. */
	readonly delayMs?: number;
	/** How long to wait for it: {@link STORE_PREPARATION_WAIT_MS} unless a test says otherwise. */
	readonly waitMs?: number;
	/** The directory the broker holds, the files' own: nothing is opened or written once another is at its path. */
	readonly directory?: { readonly path: string; readonly identity: string };
	/**
	 * Tests only: the thread stops at `step` ("create", right before it opens or makes a file; "open", right before
	 * SQLite opens it; "committed", right after its schema committed), sets `signal[0]` to 1, and goes on once the test
	 * sets it to 2 and notifies.
	 */
	readonly pauseAt?: { readonly step: "create" | "open" | "committed"; readonly signal: Int32Array };
}

/**
 * Makes `files` ready on a thread of its own, one after another, so the broker's event loop never waits for their
 * schema's synced writes. Resolves once they are ready; rejects with why one could not be made ready, or, with
 * {@link StoreFilesNotReadyInTime}, once the wait passed: at once, whether or not the thread has ended by then.
 */
export function prepareStoreFiles(
	files: readonly StoreFilePreparation[],
	{ delayMs = 0, waitMs = STORE_PREPARATION_WAIT_MS, directory, pauseAt }: StorePreparationOptions = {},
): Promise<void> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let worker: Worker;
		try {
			worker = new Worker(PREPARATION_SOURCE, {
				eval: true,
				// None of the process's flags: its preloads would run again here, and its `--input-type=module` would make
				// the source a module. Under Node's permission model a worker is restricted only by the flags it starts with,
				// so there it keeps them.
				execArgv: process.permission === undefined ? [] : undefined,
				workerData: { files, delayMs, directory, pauseAt },
			});
		} catch (error) {
			reject(error);
			return;
		}
		const finish = (error?: Error): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (error === undefined) resolve();
			else reject(error);
		};
		const timer = setTimeout(() => {
			// Decided now: a thread held in a native call (a write waiting for another process's lock, a sync on a busy
			// disk) ends only once that call returns.
			const exited = new Promise<void>((done) => {
				let ended = false;
				const settleExit = (): void => {
					if (ended) return;
					ended = true;
					done();
				};
				worker.once("exit", settleExit);
				void worker.terminate().then(settleExit, settleExit);
			});
			finish(new StoreFilesNotReadyInTime(`its files were not ready within ${waitMs} ms`, exited));
		}, waitMs);
		worker.once("message", (answer: { ok: boolean; message?: string }) =>
			finish(answer.ok ? undefined : new Error(answer.message ?? "its files could not be made ready")),
		);
		worker.once("error", (error) => finish(error));
		worker.once("exit", (code) => finish(new Error(`its preparing thread exited with code ${code}`)));
	});
}
