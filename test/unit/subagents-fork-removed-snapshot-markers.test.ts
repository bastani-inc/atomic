import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { LEGACY_SNAPSHOT_TOMBSTONE_TYPE } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { createForkContextResolver } from "../../packages/subagents/src/shared/fork-context.js";

const cleared = {
	strategy: "verbatim-lines",
	form: "cleared",
	promptVersion: 7,
	parameters: { query: "clear" },
	stats: {
		linesBefore: 1,
		linesDeleted: 1,
		linesKept: 0,
		rangeCount: 0,
		tokensBefore: 300,
		tokensAfter: 20,
		percentReduction: 93,
	},
} as const;

for (const backend of ["memory", "sqlite", "jsonl"] as const)
	test(`a ${backend} subagent fork copies the state extensions saved, not the markers of removed old snapshots`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "fork-removed-snapshots-"));
		const db = backend === "sqlite" ? await openNodeSqliteDatabase(join(dir, "test.db")) : undefined;
		const store =
			backend === "memory"
				? new MemorySessionStore()
				: db
					? await SqlSessionStore.open(db)
					: await JsonlSessionStore.open(dir, { exactDirectory: true });
		try {
			const parent = await SessionManager.create(store, process.cwd());
			// Where an old snapshot record was, its removal leaves this marker in place.
			await parent.appendCustomEntry(LEGACY_SNAPSHOT_TOMBSTONE_TYPE);
			await parent.appendCustomEntry("todo-extension", { todos: ["first"] });
			await parent.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
			await parent.appendCustomEntry(LEGACY_SNAPSHOT_TOMBSTONE_TYPE);
			await parent.appendCompaction("cleared", null, 300, cleared);
			await parent.appendMessage({ role: "user", content: "the current request", timestamp: 2 });

			const child = await createForkContextResolver(parent, "fork").sessionManagerForIndex(0);
			assert.ok(child);

			for (const manager of [child, await SessionManager.open(store, child.getSessionId())]) {
				const customTypes = manager
					.getEntries()
					.flatMap((entry) => (entry.type === "custom" ? [entry.customType] : []));
				assert.ok(customTypes.includes("todo-extension"), customTypes.join());
				assert.ok(!customTypes.includes(LEGACY_SNAPSHOT_TOMBSTONE_TYPE), customTypes.join());
			}
		} finally {
			await store.close();
			await db?.close();
			await rm(dir, { recursive: true, force: true, maxRetries: 10 });
		}
	});
