import assert from "node:assert/strict";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, test } from "vitest";
import { startRecordSyncer } from "../../packages/intercom/broker/record-syncer.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const root = makeTempDirectory("ic-record-syncer-");
afterAll(() => removeTempDirectory(root));

test("once a sync of the delivery records failed, no later sync is reported durable", async () => {
	const path = join(root, "records.sqlite");
	const database = new DatabaseSync(path);
	database.exec("PRAGMA journal_mode = WAL");
	database.exec("CREATE TABLE kept (id INTEGER)");
	database.exec("INSERT INTO kept VALUES (1)");
	const wal = openSync(`${path}-wal`, "r+");
	// A descriptor of another file: the syncing thread refuses it, as it refuses a log replaced at its path.
	const other = openSync(join(root, "other"), "w+");
	const syncer = startRecordSyncer(path, { busyTimeoutMs: 1_000 });
	try {
		await assert.rejects(syncer.sync(other), /not the one the database writes/);
		// The log itself syncs fine now, but what the failed sync was to make durable may be lost.
		await assert.rejects(syncer.sync(wal));
	} finally {
		syncer.stop();
		closeSync(wal);
		closeSync(other);
		database.close();
	}
});
