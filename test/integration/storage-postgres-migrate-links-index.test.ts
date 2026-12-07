import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, test } from "vitest";
import { runStorageCommand } from "../../packages/coding-agent/src/cli/storage-command.js";
import {
	type PostgresScope,
	postgresSkipReason,
	postgresTestPassword,
	withPostgresDatabase,
} from "../helpers/postgres-database.js";
import { makeTempDirectory, moduleDir, removeTempDirectory } from "../helpers/runtime.js";

const postgresPackage = resolve(moduleDir(import.meta.url), "../../packages/storage-postgres");
const REBUILT = "Rebuilt the session entry-links index without stopping writes to it.";

/** Runs `atomic storage migrate --db` on the scope's database and returns what it printed. */
async function migrate(scope: PostgresScope): Promise<string[]> {
	const root = makeTempDirectory("storage-postgres-migrate-links-");
	try {
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [postgresPackage] }));
		const passwordFile = join(root, "password");
		writeFileSync(passwordFile, postgresTestPassword ?? "", { mode: 0o600 });
		const printed: string[] = [];
		const err: string[] = [];
		const code = await runStorageCommand(["migrate", "--db", scope.url, "--password-file", passwordFile], {
			cwd: root,
			agentDir,
			log: (line) => printed.push(line),
			error: (line) => err.push(line),
			loadBrokerState: () => import("../../packages/intercom/broker/open-broker-state.js"),
		});
		assert.equal(code, 0, err.join("\n"));
		return printed;
	} finally {
		removeTempDirectory(root);
	}
}

describe.skipIf(postgresSkipReason !== undefined)("storage migrate on PostgreSQL", () => {
	test("rebuilds the session entry-links index only where the database doesn't record it as built, and says so", async () => {
		await withPostgresDatabase(async (scope) => {
			assert.equal((await migrate(scope)).includes(REBUILT), false, "a new database gets the index as it is set up");
			assert.equal((await migrate(scope)).includes(REBUILT), false, "a database that records the index keeps it");

			// As in a database an earlier Atomic set up, nothing records the index.
			const database = await scope.open();
			await database.run("DELETE FROM atomic.atomic_migrations WHERE domain = ?", "schema:snapshot-links-hot");
			await database.close();
			assert.equal((await migrate(scope)).includes(REBUILT), true);
			assert.equal((await migrate(scope)).includes(REBUILT), false, "once rebuilt, it is recorded");
		});
	});
});
