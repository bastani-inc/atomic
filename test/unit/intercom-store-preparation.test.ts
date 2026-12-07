import assert from "node:assert/strict";
import { mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, test } from "vitest";
import { holdDirectory } from "../../packages/intercom/broker/directory-hold.js";
import { prepareStoreFiles } from "../../packages/intercom/broker/store-preparation.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

/**
 * The broker makes its store files ready on a thread of its own, and gives that up once its wait has passed: the
 * registrations held meanwhile are released then, however long the thread itself takes to end.
 */

const root = makeTempDirectory("ic-store-preparation-");
afterAll(() => removeTempDirectory(root));

/** How long the preparing thread's write waits for another connection's lock: far past the preparation's wait. */
const LOCK_WAIT_MS = 4_000;
const PREPARATION_WAIT_MS = 300;

test("a preparation whose thread waits in a write past the preparation's wait is given up at that wait, not once the thread ends", async () => {
	const path = join(root, "locked.sqlite");
	const other = new DatabaseSync(path);
	other.exec("CREATE TABLE IF NOT EXISTS kept (id INTEGER)");
	// Another connection holds the file, so the thread's schema write waits for it in SQLite, where nothing interrupts it.
	other.exec("BEGIN EXCLUSIVE");
	try {
		const started = performance.now();
		await assert.rejects(
			prepareStoreFiles(
				[
					{
						path,
						busyTimeoutMs: LOCK_WAIT_MS,
						settings: [],
						schema: "CREATE TABLE IF NOT EXISTS made (id INTEGER);",
					},
				],
				{ waitMs: PREPARATION_WAIT_MS },
			),
			/not ready within 300 ms/,
		);
		const tookMs = performance.now() - started;
		assert.ok(tookMs < LOCK_WAIT_MS / 2, `given up after ${Math.round(tookMs)} ms`);
	} finally {
		other.exec("ROLLBACK");
		other.close();
	}
});

/** A preparation of one file in `directory`, which the test holds, stopped at `step` until the test lets it go on. */
function pausedPreparation(directory: string, step: "create" | "open" | "committed") {
	const held = holdDirectory(directory);
	assert.ok(held);
	const signal = new Int32Array(new SharedArrayBuffer(4));
	const prepared = prepareStoreFiles(
		[
			{
				path: join(directory, "kept.sqlite"),
				busyTimeoutMs: 1_000,
				settings: [],
				schema: "CREATE TABLE made (id INTEGER);",
			},
		],
		{ directory: { path: held.path, identity: held.identity }, pauseAt: { step, signal } },
	);
	void prepared.catch(() => undefined);
	return {
		prepared,
		/** Waits until the thread stopped at the step. */
		async stopped(): Promise<void> {
			while (Atomics.load(signal, 0) !== 1) await new Promise((resolveWait) => setTimeout(resolveWait, 5));
		},
		goOn(): void {
			Atomics.store(signal, 0, 2);
			Atomics.notify(signal, 0);
		},
		release: () => held.release(),
	};
}

test("a file made after the held directory was replaced is removed again, and the preparation refuses", async () => {
	const directory = join(root, "replaced-before-create");
	mkdirSync(directory);
	const preparation = pausedPreparation(directory, "create");
	try {
		await preparation.stopped();
		// Between the thread's check and its making the file, a later broker's directory takes the path.
		renameSync(directory, `${directory}-held`);
		mkdirSync(directory);
		preparation.goOn();
		await assert.rejects(preparation.prepared, /no longer this broker's/);
		assert.deepEqual(readdirSync(directory), [], "nothing of this broker's is left in the new directory");
	} finally {
		preparation.release();
	}
});

// Windows refuses to move a directory while a file in it is open, so no swap happens there at this step.
test.skipIf(process.platform === "win32")(
	"a preparation whose held directory is replaced before SQLite opens its file refuses, and SQLite makes no file in the new one",
	async () => {
		const directory = join(root, "replaced-before-open");
		mkdirSync(directory);
		const preparation = pausedPreparation(directory, "open");
		try {
			await preparation.stopped();
			renameSync(directory, `${directory}-held`);
			mkdirSync(directory);
			preparation.goOn();
			await assert.rejects(preparation.prepared, /no longer this broker's/);
			assert.deepEqual(readdirSync(directory), [], "SQLite made no file in the new directory");
			assert.deepEqual(readdirSync(`${directory}-held`), ["kept.sqlite"], "the file stays where it was made");
		} finally {
			preparation.release();
		}
	},
);

// Windows refuses to move a directory while a file in it is open, so no swap happens there at this step.
test.skipIf(process.platform === "win32")(
	"a preparation whose held directory is replaced as its schema commits refuses: the files are not reported ready",
	async () => {
		const directory = join(root, "replaced-at-commit");
		mkdirSync(directory);
		const preparation = pausedPreparation(directory, "committed");
		try {
			await preparation.stopped();
			renameSync(directory, `${directory}-held`);
			mkdirSync(directory);
			preparation.goOn();
			await assert.rejects(preparation.prepared, /no longer this broker's/);
			assert.deepEqual(readdirSync(directory), [], "nothing was written into the new directory");
			assert.deepEqual(readdirSync(`${directory}-held`), ["kept.sqlite"], "the file stays where it was made");
		} finally {
			preparation.release();
		}
	},
);
