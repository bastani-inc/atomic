import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { runStorageCommand } from "../../packages/coding-agent/src/cli/storage-command.js";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { POSTGRES_ADAPTER_PACKAGE } from "../../packages/coding-agent/src/core/storage/selection.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { postgresSkipReason, postgresTestPassword, withPostgresDatabase } from "../helpers/postgres-database.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

// The storage-conformance job runs this file against its PostgreSQL server (its name matches `storage-postgres`).

const STORAGE_VARIABLES = [
	"ATOMIC_STORAGE",
	"ATOMIC_SESSIONS_STORAGE",
	"ATOMIC_WORKFLOWS_JOURNAL",
	"ATOMIC_CODING_AGENT_SESSION_DIR",
	"ATOMIC_WORKFLOW_JOURNAL_PATH",
];

let root: string;
let agentDir: string;
let project: string;

beforeEach(() => {
	for (const name of STORAGE_VARIABLES) vi.stubEnv(name, "");
	root = makeTempDirectory("storage-postgres-cleanup-");
	agentDir = join(root, "agent");
	project = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(project, { recursive: true });
});

afterEach(() => {
	vi.unstubAllEnvs();
	removeTempDirectory(root);
});

async function storage(args: string[]): Promise<{ code: number; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runStorageCommand(args, {
		cwd: project,
		agentDir,
		log: (line) => out.push(line),
		error: (line) => err.push(line),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

const at = "2026-11-01T00:00:00.000Z";

describe.skipIf(postgresSkipReason !== undefined)("atomic storage cleanup on PostgreSQL", () => {
	test("vacuums Atomic's tables with plain VACUUM, and a dry run runs nothing", async () => {
		await withPostgresDatabase(async (scope) => {
			const database = await scope.open();
			const store = await SqlSessionStore.open(database);
			for (const id of ["kept", "gone"])
				await store.create({ id, version: 4, createdAt: at, cwd: "/repo" }, [
					{
						type: "message",
						id: `${id}-1`,
						parentId: null,
						timestamp: at,
						message: { role: "user", content: "x".repeat(64 * 1024), timestamp: 1 },
					},
				] as unknown as SessionEntry[]);
			await store.delete("gone");
			await store.close();
			const secrets: Record<string, { file: string }> = {};
			if (postgresTestPassword !== undefined) {
				const file = join(root, "password");
				writeFileSync(file, postgresTestPassword, { mode: 0o600 });
				secrets.password = { file };
			}
			// The adapter loads from the package this checkout builds, as `atomic install` would provide it.
			const adapter = fileURLToPath(new URL("../../packages/storage-postgres", import.meta.url));
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [adapter] }));
			const named = JSON.stringify({ adapter: POSTGRES_ADAPTER_PACKAGE, options: { url: scope.url }, secrets });
			const statistics = await scope.open();
			const vacuums = async () =>
				Number(
					(
						await statistics.get<{ n: number }>(
							`SELECT coalesce(sum(vacuum_count), 0)::bigint AS n FROM pg_stat_all_tables WHERE relname = 'session_entries'`,
						)
					)?.n,
				);
			const before = await vacuums();

			const planned = await storage(["cleanup", "--dry-run", "--json", "--storage", named]);
			assert.equal(planned.code, 0, planned.err);
			const plan = JSON.parse(planned.out) as { kind: string; method: string; tables: { name: string }[] };
			assert.equal(plan.kind, "planned");
			assert.equal(plan.method, "vacuum");
			assert.ok(plan.tables.some((table) => table.name === "session_entries"));
			await new Promise((resolve) => setTimeout(resolve, 1500));
			assert.equal(await vacuums(), before, "a dry run vacuums nothing");

			const cleaned = await storage(["cleanup", "--storage", named]);
			assert.equal(cleaned.code, 0, cleaned.err);
			assert.match(cleaned.out, /^Ran VACUUM \(ANALYZE\) on \d+ atomic tables in .* never runs VACUUM FULL/);
			assert.match(cleaned.out, /This operation has freed approximately .* of disk space\.$/);
			await vi.waitFor(async () => assert.ok((await vacuums()) > before), { timeout: 10_000, interval: 200 });
			const reopened = await scope.open();
			const kept = await SqlSessionStore.open(reopened);
			assert.equal((await kept.load("kept")).entries.length, 1);
			await kept.close();
		});
	});
});
