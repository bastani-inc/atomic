import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, test } from "vitest";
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
