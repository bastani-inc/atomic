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
const { chmodSync } = builtin("node:fs");
process.emitWarning = () => {};
const { DatabaseSync } = builtin("node:sqlite");
try {
  if (workerData.delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.delayMs);
  for (const file of workerData.files) {
    const database = new DatabaseSync(file.path);
    try {
      if (process.platform !== "win32") chmodSync(file.path, 0o600);
      database.exec("PRAGMA busy_timeout = " + file.busyTimeoutMs);
      for (const setting of file.settings) database.exec(setting);
      database.exec("BEGIN");
      try {
        database.exec(file.schema);
        for (const added of file.addedColumns ?? []) {
          const columns = database.prepare("PRAGMA table_info(" + added.table + ")").all();
          if (!columns.some((column) => column.name === added.column))
            database.exec("ALTER TABLE " + added.table + " ADD COLUMN " + added.column + " " + added.definition);
        }
        database.exec("COMMIT");
      } catch (error) {
        try { database.exec("ROLLBACK"); } catch {}
        throw error;
      }
    } finally {
      database.close();
    }
  }
  parentPort.postMessage({ ok: true });
} catch (error) {
  parentPort.postMessage({ ok: false, message: error instanceof Error ? error.message : String(error) });
}
`;

/** Preparation that outlasts this is given up: the files are then opened as before, on the broker's own thread. */
export const STORE_PREPARATION_WAIT_MS = 30_000;

/**
 * Makes `files` ready on a thread of its own, one after another, so the broker's event loop never waits for their
 * schema's synced writes. Resolves once they are ready; rejects with why one could not be made ready, or once
 * `waitMs` passed, ending the thread first so it holds no lock on them. `delayMs`: how long a test makes it take.
 */
export function prepareStoreFiles(
	files: readonly StoreFilePreparation[],
	delayMs = 0,
	waitMs = STORE_PREPARATION_WAIT_MS,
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
				workerData: { files, delayMs },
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
			void worker.terminate().finally(() => finish(new Error(`its files were not ready within ${waitMs} ms`)));
		}, waitMs);
		worker.once("message", (answer: { ok: boolean; message?: string }) =>
			finish(answer.ok ? undefined : new Error(answer.message ?? "its files could not be made ready")),
		);
		worker.once("error", (error) => finish(error));
		worker.once("exit", (code) => finish(new Error(`its preparing thread exited with code ${code}`)));
	});
}
