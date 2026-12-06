import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, test } from "vitest";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { bunExecutable, spawnSyncCollect } from "../helpers/runtime.js";

const cli = fileURLToPath(new URL("../../packages/coding-agent/dist/cli.js", import.meta.url));
const timestamp = new Date(0).toISOString();

describe.each(["Node", "Bun"])("%s atomic storage index", (runtime) => {
	let root: string;
	let cwd: string;
	let path: string;
	let agentDir: string;
	const run = (...args: string[]) =>
		spawnSyncCollect([runtime === "Node" ? process.execPath : bunExecutable(), cli, "storage", "index", ...args], {
			cwd,
			env: { ...process.env, NODE_NO_WARNINGS: "1", ATOMIC_OFFLINE: "1", ATOMIC_CODING_AGENT_DIR: agentDir },
		});

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "atomic-storage-index-"));
		cwd = join(root, "project");
		agentDir = join(root, "agent");
		await Promise.all([mkdir(cwd), mkdir(agentDir)]);
		path = join(cwd, "sessions.sqlite");
		const database = await openNodeSqliteDatabase(path);
		const store = await SqlSessionStore.open(database);
		await store.create(
			{ id: "indexed", version: 4, cwd, createdAt: timestamp },
			Array.from({ length: 40 }, (_, i) => ({
				type: "message" as const,
				id: `m${i}`,
				parentId: i ? `m${i - 1}` : null,
				timestamp,
				message: { role: "user" as const, timestamp: i, content: `entry ${i} needle` },
			})),
		);
		await store.close();
		await database.close();
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	test("indexes every entry as a process of its own, and stays alive until it has", () => {
		const storage = JSON.stringify({ path });
		const built = run("--storage", storage);
		assert.equal(built.exitCode, 0, built.stderr.toString());
		assert.deepEqual(built.stdout.toString().trim().split("\n"), [
			"Indexed 40 entries in 1 session.",
			"Search index: 1 of 1 sessions complete, 40 of 40 entries indexed (100%).",
		]);
		const status = run("status", "--json", "--storage", storage);
		assert.equal(status.exitCode, 0, status.stderr.toString());
		assert.equal(JSON.parse(status.stdout.toString()).indexedEntries, 40);
	});
});
